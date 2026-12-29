#![cfg_attr(not(test), allow(dead_code))]

use super::{codex_visible_without_scene_for, NODE_AI_VISIBLE};
use anyhow::Result;
use grimodex_core::authorship_count::{try_count_json_or_plain, AuthorshipCounts};
use grimodex_core::authorship_count_html::try_count_json_html_or_plain;
use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::BTreeMap;

const NOTE: &str = "Counts come from authorship marks in the saved text, in UTF-16 code units. v1 summed stored span ranges, so figures can differ. Unreadable values are excluded from the totals and counted in uncountedRows.";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AttributionReportV2 {
    schema_version: u32,
    basis: &'static str,
    unit: &'static str,
    scope: &'static str,
    totals: TotalsV2,
    /// 読めない値の数。Codex と Phase の本文・概要は別々に数え、同じ行の読めた値は合計に含める。
    uncounted_rows: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    by_kind: Option<ByKindV2>,
    by_scene: Vec<SceneRowV2>,
    by_model: Vec<ModelRowV2>,
    note: &'static str,
}

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TotalsV2 {
    chars: u64,
    human: u64,
    ai: u64,
    unknown: u64,
    unmarked: u64,
    ai_ratio: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ByKindV2 {
    scene: TotalsV2,
    note: TotalsV2,
    codex_content: TotalsV2,
    codex_summary: TotalsV2,
    snippet: TotalsV2,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SceneRowV2 {
    scene_id: String,
    scene_title: String,
    /// 本文が読めない場面は true で、文字数は null（0 にしない）。
    uncounted: bool,
    human: Option<u64>,
    ai: Option<u64>,
    unknown: Option<u64>,
    unmarked: Option<u64>,
    total: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelRowV2 {
    model: String,
    chars: u64,
}

impl TotalsV2 {
    fn add(&mut self, counts: &AuthorshipCounts) {
        self.human += counts.human;
        self.ai += counts.ai;
        self.unknown += counts.unknown;
        self.unmarked += counts.unmarked;
        self.chars += counts.total();
        self.ai_ratio = if self.chars == 0 {
            0.0
        } else {
            self.ai as f64 / self.chars as f64
        };
    }
}

/// 本文の件数。`{}` は空の本文として数える。読めない値は None（数えない）。
fn body_counts(value: Option<String>) -> Option<AuthorshipCounts> {
    match value.filter(|text| text != "{}") {
        Some(text) => try_count_json_or_plain(&text),
        None => Some(AuthorshipCounts::default()),
    }
}

/// 読めた値の件数を、種類ごとの合計・全体・モデル別へ足す。
fn add_counts(
    kind: &mut TotalsV2,
    totals: &mut TotalsV2,
    models: &mut BTreeMap<String, u64>,
    counts: &AuthorshipCounts,
) {
    kind.add(counts);
    totals.add(counts);
    for (model, chars) in &counts.ai_by_model {
        *models.entry(model.clone()).or_default() += *chars;
    }
}

pub(crate) fn attribution_report_v2(
    conn: &Connection,
    project_id: &str,
    scene_id: Option<&str>,
) -> Result<AttributionReportV2> {
    let _snapshot = if conn.is_autocommit() {
        Some(conn.unchecked_transaction()?)
    } else {
        None
    };
    let mut by_kind = ByKindV2 {
        scene: TotalsV2::default(),
        note: TotalsV2::default(),
        codex_content: TotalsV2::default(),
        codex_summary: TotalsV2::default(),
        snippet: TotalsV2::default(),
    };
    let mut by_scene = Vec::new();
    let mut totals = TotalsV2::default();
    let mut models = BTreeMap::<String, u64>::new();
    let mut uncounted_rows = 0_u64;

    let node_sql = format!(
        "SELECT tn.id, tn.title, tn.node_type, tn.content FROM tree_nodes tn
         WHERE tn.project_id = ?1 AND tn.node_type IN ('scene','note')
           AND (?2 IS NULL OR tn.id = ?2) AND {NODE_AI_VISIBLE}
         ORDER BY tn.sort_order, tn.id"
    );
    let mut stmt = conn.prepare(&node_sql)?;
    let rows = stmt.query_map(params![project_id, scene_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;
    for row in rows {
        let (id, title, kind, content) = row?;
        let Some(counts) = body_counts(content) else {
            uncounted_rows += 1;
            if scene_id.is_none() {
                by_scene.push(SceneRowV2 {
                    scene_id: id,
                    scene_title: title,
                    uncounted: true,
                    human: None,
                    ai: None,
                    unknown: None,
                    unmarked: None,
                    total: None,
                });
            }
            continue;
        };
        if scene_id.is_none() {
            let kind_total = if kind == "scene" {
                &mut by_kind.scene
            } else {
                &mut by_kind.note
            };
            kind_total.add(&counts);
            if counts.total() > 0 {
                by_scene.push(SceneRowV2 {
                    scene_id: id,
                    scene_title: title,
                    uncounted: false,
                    human: Some(counts.human),
                    ai: Some(counts.ai),
                    unknown: Some(counts.unknown),
                    unmarked: Some(counts.unmarked),
                    total: Some(counts.total()),
                });
            }
        }
        totals.add(&counts);
        for (model, chars) in counts.ai_by_model {
            *models.entry(model).or_default() += chars;
        }
    }

    if scene_id.is_none() {
        let visible = codex_visible_without_scene_for("ce");
        let codex_sql = format!("SELECT ce.summary, ce.content FROM codex_entries ce WHERE ce.project_id = ?1 AND {visible}");
        let mut stmt = conn.prepare(&codex_sql)?;
        for row in stmt.query_map([project_id], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
            ))
        })? {
            let (summary, content) = row?;
            match body_counts(content) {
                Some(counts) => add_counts(
                    &mut by_kind.codex_content,
                    &mut totals,
                    &mut models,
                    &counts,
                ),
                None => uncounted_rows += 1,
            }
            if let Some(text) = summary {
                match try_count_json_or_plain(&text) {
                    Some(counts) => add_counts(
                        &mut by_kind.codex_summary,
                        &mut totals,
                        &mut models,
                        &counts,
                    ),
                    None => uncounted_rows += 1,
                }
            }
        }
        let phase_sql = format!("SELECT ph.content_override, ph.summary_override FROM codex_entry_phases ph JOIN codex_entries ce ON ce.id = ph.entry_id WHERE ce.project_id = ?1 AND {visible} AND ph.context_mode_override IS NOT 'hidden'");
        let mut stmt = conn.prepare(&phase_sql)?;
        for row in stmt.query_map([project_id], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
            ))
        })? {
            let (content, summary) = row?;
            match body_counts(content) {
                Some(counts) => add_counts(
                    &mut by_kind.codex_content,
                    &mut totals,
                    &mut models,
                    &counts,
                ),
                None => uncounted_rows += 1,
            }
            if let Some(text) = summary {
                match try_count_json_or_plain(&text) {
                    Some(counts) => add_counts(
                        &mut by_kind.codex_summary,
                        &mut totals,
                        &mut models,
                        &counts,
                    ),
                    None => uncounted_rows += 1,
                }
            }
        }
        let mut stmt = conn.prepare("SELECT content FROM snippets WHERE project_id = ?1")?;
        for row in stmt.query_map([project_id], |row| row.get::<_, Option<String>>(0))? {
            if let Some(text) = row? {
                let counts = if text == "{}" {
                    Some(AuthorshipCounts::default())
                } else {
                    try_count_json_html_or_plain(&text)
                };
                match counts {
                    Some(counts) => {
                        add_counts(&mut by_kind.snippet, &mut totals, &mut models, &counts)
                    }
                    None => uncounted_rows += 1,
                }
            }
        }
    }

    let mut by_model: Vec<_> = models
        .into_iter()
        .map(|(model, chars)| ModelRowV2 { model, chars })
        .collect();
    by_model.sort_by(|a, b| b.chars.cmp(&a.chars).then_with(|| a.model.cmp(&b.model)));
    Ok(AttributionReportV2 {
        schema_version: 2,
        basis: "authorship-mark",
        unit: "utf16-code-unit",
        scope: if scene_id.is_some() {
            "scene"
        } else {
            "project"
        },
        totals,
        uncounted_rows,
        by_kind: scene_id.is_none().then_some(by_kind),
        by_scene,
        by_model,
        note: NOTE,
    })
}
