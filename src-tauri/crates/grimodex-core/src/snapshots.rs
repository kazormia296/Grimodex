//! Entity snapshots for undo-journal (entry fields + authorship spans).

mod recovery;
pub use recovery::restore_deleted_codex_spans;

use anyhow::Context;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::pm_text::{pm_doc_text_len, utf16_text_len};
use crate::writes::{LANE_CONTENT_MODEL, LANE_SUMMARY_MODEL};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct AuthorshipSpanSnap {
    pub from_pos: i64,
    pub to_pos: i64,
    pub source: String,
    pub model: Option<String>,
    pub chat_msg_id: Option<String>,
    pub trace_id: Option<String>,
    // 外側の None は旧記録の欠落、内側の None は記録された SQL NULL。
    #[serde(default, deserialize_with = "recorded_time", skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<Option<String>>,
}

fn recorded_time<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

impl AuthorshipSpanSnap {
    fn is_summary(&self) -> bool {
        self.model.as_deref() == Some(LANE_SUMMARY_MODEL)
    }
}

pub fn load_codex_authorship_spans(
    conn: &Connection,
    entry_id: &str,
) -> anyhow::Result<Vec<AuthorshipSpanSnap>> {
    load_codex_spans(conn, entry_id, false)
}

fn load_codex_spans(
    conn: &Connection,
    entry_id: &str,
    summary_only: bool,
) -> anyhow::Result<Vec<AuthorshipSpanSnap>> {
    let mut stmt = conn.prepare(
        "SELECT from_pos, to_pos, source, model, chat_msg_id, trace_id, timestamp
         FROM authorship_spans WHERE codex_entry_id = ?1 AND phase_id IS NULL
         AND detail_value_id IS NULL AND (NOT ?2 OR model = ?3)",
    )?;
    let rows = stmt.query_map(params![entry_id, summary_only, LANE_SUMMARY_MODEL], |row| {
        let model: Option<String> = row.get(3)?;
        Ok(AuthorshipSpanSnap {
            from_pos: row.get(0)?,
            to_pos: row.get(1)?,
            source: row.get(2)?,
            timestamp: (model.as_deref() == Some(LANE_SUMMARY_MODEL)).then(|| row.get(6)).transpose()?,
            model,
            chat_msg_id: row.get(4)?,
            trace_id: row.get(5)?,
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("load codex authorship spans")
}

pub fn load_snippet_authorship_spans(
    conn: &Connection,
    snippet_id: &str,
) -> anyhow::Result<Vec<AuthorshipSpanSnap>> {
    let mut stmt = conn.prepare(
        "SELECT from_pos, to_pos, source, model, chat_msg_id, trace_id
         FROM authorship_spans WHERE snippet_id = ?1",
    )?;
    let rows = stmt.query_map(params![snippet_id], |row| {
        Ok(AuthorshipSpanSnap {
            timestamp: None,
            from_pos: row.get(0)?,
            to_pos: row.get(1)?,
            source: row.get(2)?,
            model: row.get(3)?,
            chat_msg_id: row.get(4)?,
            trace_id: row.get(5)?,
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("load snippet authorship spans")
}

/// Merge `authorshipSpans` array into an entry-only snapshot JSON string.
pub fn attach_codex_spans(
    conn: &Connection,
    entry_id: &str,
    base_json: &str,
    record_summary_time: bool,
) -> anyhow::Result<String> {
    let mut snap: Value = serde_json::from_str(base_json).context("parse codex snapshot")?;
    snap["authorshipSpans"] = codex_span_items(conn, entry_id, false, record_summary_time)?;
    Ok(serde_json::to_string(&snap)?)
}

pub fn codex_span_items(
    conn: &Connection,
    entry_id: &str,
    summary_only: bool,
    record_summary_time: bool,
) -> anyhow::Result<Value> {
    let mut spans = load_codex_spans(conn, entry_id, summary_only)?;
    if !record_summary_time {
        for span in &mut spans {
            span.timestamp = None;
        }
    }
    let mut items = json!(spans);
    // Mark each row rather than the snapshot: the change feed digest drops
    // `authorshipSpans` as a whole, but not other new top-level keys.
    for item in items.as_array_mut().into_iter().flatten() {
        item["scope"] = json!(CODEX_SPAN_SCOPE_BASE);
    }
    Ok(items)
}

const CODEX_SPAN_SCOPE_BASE: &str = "base";

/// Whether a snapshot's `authorshipSpans` can be restored onto the entry body.
///
/// Rows written without the scope marker may come from Phases without their
/// owner, so they are not trusted once the entry has Phases.
pub(crate) fn codex_snapshot_spans_usable(
    conn: &Connection,
    entry_id: &str,
    snap: &Value,
) -> anyhow::Result<bool> {
    let Some(spans) = snap.get("authorshipSpans") else {
        return Ok(false);
    };
    let all_base = spans.as_array().is_some_and(|items| {
        items
            .iter()
            .all(|item| item["scope"] == CODEX_SPAN_SCOPE_BASE)
    });
    if all_base {
        return Ok(true);
    }
    let has_phases: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM codex_entry_phases WHERE entry_id = ?1)",
        params![entry_id],
        |row| row.get(0),
    )?;
    Ok(!has_phases)
}

pub fn attach_snippet_spans(
    conn: &Connection,
    snippet_id: &str,
    base_json: &str,
) -> anyhow::Result<String> {
    let mut snap: Value = serde_json::from_str(base_json).context("parse snippet snapshot")?;
    let spans = load_snippet_authorship_spans(conn, snippet_id)?;
    snap["authorshipSpans"] = json!(spans);
    Ok(serde_json::to_string(&snap)?)
}

pub fn restore_codex_authorship_spans(
    conn: &Connection,
    entry_id: &str,
    snap: &Value,
    restore_sequence: Option<i64>,
) -> anyhow::Result<()> {
    restore_codex_span_changes(conn, entry_id, None, snap, false, restore_sequence)
}

fn recorded_spans(snap: &Value) -> anyhow::Result<Vec<AuthorshipSpanSnap>> {
    serde_json::from_value(snap["authorshipSpans"].clone()).context(
        "parse authorship spans from snapshot (refusing to wipe spans on malformed JSON)",
    )
}

pub fn codex_summary(snap: &Value) -> Option<&str> {
    snap.get("summary").map(Value::as_str).unwrap_or(Some(""))
}

pub fn check_codex_summary(
    conn: &Connection,
    entry_id: &str,
    project_id: &str,
    version: i64,
    expected: &Value,
) -> anyhow::Result<()> {
    let summary = codex_summary(expected);
    let matches: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM codex_entries WHERE id=?1 AND project_id=?2
         AND version=?3 AND summary IS ?4)",
        params![entry_id, project_id, version, summary],
        |row| row.get(0),
    )?;
    let conflict = || anyhow::anyhow!("Codex entry '{entry_id}' version conflict during journal restore");
    anyhow::ensure!(matches, conflict());
    if codex_snapshot_spans_usable(conn, entry_id, expected)? {
        let mut saved = recorded_spans(expected)?;
        saved.retain(AuthorshipSpanSnap::is_summary);
        let mut live = load_codex_spans(conn, entry_id, true)?;
        saved.sort_unstable();
        live.sort_unstable();
        // 時刻は最後のソートキー。記録された時刻を重複分まで先に照合し、残りは時刻以外で比べる。
        if saved.iter().any(|s| s.timestamp.is_none()) {
            let mut rest = live.iter();
            let times_match = saved.iter().filter(|s| s.timestamp.is_some())
                .all(|s| rest.any(|candidate| candidate == s));
            anyhow::ensure!(times_match, conflict());
            for span in saved.iter_mut().chain(&mut live) {
                span.timestamp = None;
            }
        }
        anyhow::ensure!(saved == live, conflict());
    }
    Ok(())
}

pub fn restore_codex_span_changes(
    conn: &Connection,
    entry_id: &str,
    source: Option<&Value>,
    target: &Value,
    summary_only: bool,
    restore_sequence: Option<i64>,
) -> anyhow::Result<()> {
    if !codex_snapshot_spans_usable(conn, entry_id, target)? {
        let summary = codex_summary(target);
        if source.is_some_and(|from| codex_summary(from) != summary) {
            restore_unknown_codex_authorship_spans(
                conn, entry_id, summary, None, true, false, restore_sequence,
            )?;
        }
        return Ok(());
    }
    let spans = recorded_spans(target)?;
    let mut summary = true;
    let mut body = !summary_only;
    if let Some(from) = source {
        if codex_snapshot_spans_usable(conn, entry_id, from)? {
            let mut previous = recorded_spans(from)?;
            previous.sort_unstable();
            let mut sorted: Vec<_> = spans.iter().collect();
            sorted.sort_unstable();
            let changed = |lane| {
                let in_lane = |s: &&AuthorshipSpanSnap| s.is_summary() == lane;
                previous.iter().filter(in_lane).ne(sorted.iter().copied().filter(in_lane))
            };
            // 生値だけを書いた操作では、時刻を控えていない同じ行を作り直さない。
            summary = changed(true);
            body &= from["content"] != target["content"] || changed(false);
        } else {
            // 再生元の行を照合できないときは、同じ概要に後から付いた出典を残す。
            summary = codex_summary(from) != codex_summary(target);
        }
    }
    replace_codex_authorship_spans(conn, entry_id, spans, summary, body, restore_sequence)
}

pub(crate) fn restore_unknown_codex_authorship_spans(
    conn: &Connection,
    entry_id: &str,
    summary: Option<&str>,
    content: Option<&str>,
    summary_changed: bool,
    body_changed: bool,
    restore_sequence: Option<i64>,
) -> anyhow::Result<()> {
    let plain = summary.filter(|s| summary_changed && !crate::summary_document::is_summary_document(s));
    let spans = [
        (LANE_SUMMARY_MODEL, plain.map_or(0, utf16_text_len)),
        (LANE_CONTENT_MODEL, content.map_or(0, pm_doc_text_len)),
    ]
    .into_iter()
    .filter(|&(_, len)| len > 0)
    .map(|(model, len)| AuthorshipSpanSnap {
        from_pos: 0,
        to_pos: len,
        source: "unknown".to_string(),
        model: Some(model.to_string()),
        timestamp: None,
        chat_msg_id: None,
        trace_id: None,
    })
    .collect();
    replace_codex_authorship_spans(conn, entry_id, spans, summary_changed, body_changed, restore_sequence)
}

fn replace_codex_authorship_spans(
    conn: &Connection,
    entry_id: &str,
    mut spans: Vec<AuthorshipSpanSnap>,
    summary: bool,
    body: bool,
    restore_sequence: Option<i64>,
) -> anyhow::Result<()> {
    if !summary && !body {
        return Ok(());
    }
    if summary && spans.iter().any(|s| s.is_summary() && s.timestamp.is_none()) {
        recovery::recover_summary_times(conn, entry_id, &mut spans, restore_sequence)?;
    }
    conn.execute(
        "DELETE FROM authorship_spans WHERE codex_entry_id = ?1 AND phase_id IS NULL
         AND detail_value_id IS NULL AND CASE WHEN model = ?2 THEN ?3 ELSE ?4 END",
        params![entry_id, LANE_SUMMARY_MODEL, summary, body],
    )?;
    let now = chrono::Utc::now().to_rfc3339();
    for span in spans.into_iter().filter(|s| if s.is_summary() { summary } else { body }) {
        let span_id = uuid::Uuid::new_v4().to_string();
        let time = span.timestamp.unwrap_or_else(|| Some(now.clone()));
        conn.execute(
            "INSERT INTO authorship_spans
             (id, codex_entry_id, from_pos, to_pos, source, model, chat_msg_id, trace_id, timestamp)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                span_id,
                entry_id,
                span.from_pos,
                span.to_pos,
                span.source,
                span.model,
                span.chat_msg_id,
                span.trace_id,
                time,
            ],
        )?;
    }
    Ok(())
}

pub fn restore_snippet_authorship_spans(
    conn: &Connection,
    snippet_id: &str,
    snap: &Value,
) -> anyhow::Result<()> {
    conn.execute(
        "DELETE FROM authorship_spans WHERE snippet_id = ?1",
        params![snippet_id],
    )?;
    let Some(spans_val) = snap.get("authorshipSpans") else {
        return Ok(());
    };
    let spans: Vec<AuthorshipSpanSnap> = serde_json::from_value(spans_val.clone()).context(
        "parse authorship spans from snapshot (refusing to wipe spans on malformed JSON)",
    )?;
    let now = chrono::Utc::now().to_rfc3339();
    for span in spans {
        let span_id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO authorship_spans
             (id, snippet_id, from_pos, to_pos, source, model, chat_msg_id, trace_id, timestamp)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                span_id,
                snippet_id,
                span.from_pos,
                span.to_pos,
                span.source,
                span.model,
                span.chat_msg_id,
                span.trace_id,
                now,
            ],
        )?;
    }
    Ok(())
}
