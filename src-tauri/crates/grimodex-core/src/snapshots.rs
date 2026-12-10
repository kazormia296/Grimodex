//! Entity snapshots for undo-journal (entry fields + authorship spans).

use anyhow::Context;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::pm_text::{pm_doc_text_len, utf16_text_len};
use crate::summary_document::{is_summary_document, summary_plain};
use crate::writes::{LANE_CONTENT_MODEL, LANE_SUMMARY_MODEL};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorshipSpanSnap {
    pub from_pos: i64,
    pub to_pos: i64,
    pub source: String,
    pub model: Option<String>,
    pub chat_msg_id: Option<String>,
    pub trace_id: Option<String>,
}

pub fn load_codex_authorship_spans(
    conn: &Connection,
    entry_id: &str,
) -> anyhow::Result<Vec<AuthorshipSpanSnap>> {
    let mut stmt = conn.prepare(
        "SELECT from_pos, to_pos, source, model, chat_msg_id, trace_id
         FROM authorship_spans WHERE codex_entry_id = ?1 AND phase_id IS NULL",
    )?;
    let rows = stmt.query_map(params![entry_id], |row| {
        Ok(AuthorshipSpanSnap {
            from_pos: row.get(0)?,
            to_pos: row.get(1)?,
            source: row.get(2)?,
            model: row.get(3)?,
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
) -> anyhow::Result<String> {
    let mut snap: Value = serde_json::from_str(base_json).context("parse codex snapshot")?;
    let spans = load_codex_authorship_spans(conn, entry_id)?;
    let mut items = json!(spans);
    // Mark each row rather than the snapshot: the change feed digest drops
    // `authorshipSpans` as a whole, but not other new top-level keys.
    for item in items.as_array_mut().into_iter().flatten() {
        item["scope"] = json!(CODEX_SPAN_SCOPE_BASE);
    }
    snap["authorshipSpans"] = items;
    Ok(serde_json::to_string(&snap)?)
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
) -> anyhow::Result<()> {
    let Some(spans_val) = snap.get("authorshipSpans") else {
        return Ok(());
    };
    let spans: Vec<AuthorshipSpanSnap> = serde_json::from_value(spans_val.clone()).context(
        "parse authorship spans from snapshot (refusing to wipe spans on malformed JSON)",
    )?;
    replace_codex_authorship_spans(conn, entry_id, spans)
}

/// Restore just the base summary lane; a patch replay does not own the body or phases.
pub fn restore_codex_summary_lane(
    conn: &Connection,
    entry_id: &str,
    snap: &Value,
) -> anyhow::Result<()> {
    let spans = if codex_snapshot_spans_usable(conn, entry_id, snap)? {
        serde_json::from_value::<Vec<AuthorshipSpanSnap>>(snap["authorshipSpans"].clone())?
            .into_iter()
            .filter(|s| s.model.as_deref() == Some(LANE_SUMMARY_MODEL))
            .collect()
    } else {
        let len = legacy_summary_len(snap["summary"].as_str());
        (len > 0)
            .then(|| AuthorshipSpanSnap {
                from_pos: 0,
                to_pos: len,
                source: "unknown".into(),
                model: Some(LANE_SUMMARY_MODEL.into()),
                chat_msg_id: None,
                trace_id: None,
            })
            .into_iter()
            .collect()
    };
    conn.execute("DELETE FROM authorship_spans WHERE codex_entry_id = ?1 AND phase_id IS NULL AND model = ?2", params![entry_id, LANE_SUMMARY_MODEL])?;
    insert_codex_authorship_spans(conn, entry_id, spans)
}

fn legacy_summary_len(summary: Option<&str>) -> i64 {
    summary
        .filter(|value| !is_summary_document(value))
        .map_or(0, |value| utf16_text_len(&summary_plain(value)))
}

pub(crate) fn restore_unknown_codex_authorship_spans(
    conn: &Connection,
    entry_id: &str,
    summary: Option<&str>,
    content: Option<&str>,
) -> anyhow::Result<()> {
    let summary_len = legacy_summary_len(summary);
    let spans = [
        (LANE_SUMMARY_MODEL, summary_len),
        (LANE_CONTENT_MODEL, content.map_or(0, pm_doc_text_len)),
    ]
    .into_iter()
    .filter(|&(_, len)| len > 0)
    .map(|(model, len)| AuthorshipSpanSnap {
        from_pos: 0,
        to_pos: len,
        source: "unknown".to_string(),
        model: Some(model.to_string()),
        chat_msg_id: None,
        trace_id: None,
    })
    .collect();
    replace_codex_authorship_spans(conn, entry_id, spans)
}

fn replace_codex_authorship_spans(
    conn: &Connection,
    entry_id: &str,
    spans: Vec<AuthorshipSpanSnap>,
) -> anyhow::Result<()> {
    conn.execute(
        "DELETE FROM authorship_spans WHERE codex_entry_id = ?1 AND phase_id IS NULL",
        params![entry_id],
    )?;
    insert_codex_authorship_spans(conn, entry_id, spans)
}

fn insert_codex_authorship_spans(
    conn: &Connection,
    entry_id: &str,
    spans: Vec<AuthorshipSpanSnap>,
) -> anyhow::Result<()> {
    let now = chrono::Utc::now().to_rfc3339();
    for span in spans {
        let span_id = uuid::Uuid::new_v4().to_string();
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
                now,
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
