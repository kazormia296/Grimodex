use super::{codex_snapshot_spans_usable, replace_codex_authorship_spans, AuthorshipSpanSnap};
use rusqlite::{params, Connection};
use serde_json::Value;

// 同じ項目の写しを順に調べ、一致する候補が割れたら補わない。
fn unique_journal_spans<T: PartialEq>(
    conn: &Connection,
    entry_id: &str,
    version: Option<i64>,
    restore_sequence: Option<i64>,
    select: impl Fn(&Value, Vec<AuthorshipSpanSnap>) -> Option<T>,
) -> anyhow::Result<Option<T>> {
    let (project, summary): (String, Option<String>) = conn.query_row(
        "SELECT project_id, summary FROM codex_entries WHERE id = ?1",
        [entry_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let summary = serde_json::json!(summary);
    // 削除の写し自体は本文行を持たない。時刻だけを探す場合はその概要も使える。
    // 再生や旧記録の後付け取引ではなく、journal 自身が指す元の書込みだけで比べる。
    let mut stmt = conn.prepare(
        "WITH eligible AS NOT MATERIALIZED (
             SELECT * FROM undo_journal j
              WHERE j.project_id = ?1 AND j.entity_kind = 'codex_entry' AND j.entity_id = ?2
                AND (?4 IS NULL OR EXISTS (
                    SELECT 1 FROM narrative_change_transactions t
                     WHERE t.project_id = j.project_id AND t.undo_journal_id = j.id
                       AND t.source_change_event_uid = j.change_event_uid
                       AND t.cause_kind = 'forward' AND t.source_change_event_sequence > ?4))
         )
         SELECT before_json FROM eligible
          WHERE before_json IS NOT NULL AND (?3 IS NULL OR (base_version = ?3 AND op_kind != 'delete'))
         UNION ALL
         SELECT after_json FROM eligible
          WHERE after_json IS NOT NULL AND (?3 IS NULL OR result_version = ?3)",
    )?;
    let mut rows = stmt.query(params![project, entry_id, version, restore_sequence])?;
    let mut found = None;
    while let Some(row) = rows.next()? {
        let Ok(raw) = serde_json::from_str::<Value>(&row.get::<_, String>(0)?) else {
            continue;
        };
        let snap = raw.get("entry").unwrap_or(&raw);
        if snap["id"] != entry_id
            || snap["projectId"] != project
            || snap.get("summary") != Some(&summary)
            || !codex_snapshot_spans_usable(conn, entry_id, snap)?
        {
            continue;
        }
        let Ok(spans) = serde_json::from_value(snap["authorshipSpans"].clone()) else {
            continue;
        };
        if let Some(candidate) = select(snap, spans) {
            if found.as_ref().is_some_and(|saved| saved != &candidate) {
                return Ok(None);
            }
            found = Some(candidate);
        }
    }
    Ok(found)
}

pub(super) fn recover_summary_times(
    conn: &Connection,
    entry_id: &str,
    spans: &mut [AuthorshipSpanSnap],
    restore_sequence: Option<i64>,
) -> anyhow::Result<()> {
    let mut expected: Vec<_> = spans.iter().filter(|s| s.is_summary()).cloned().collect();
    for row in &mut expected {
        row.timestamp = None;
    }
    // 本文だけの更新を挟むと元時刻は別の版にしか残らない。行順も含めて照合する。
    let times = unique_journal_spans(conn, entry_id, None, restore_sequence, |_, mut rows| {
        rows.retain(AuthorshipSpanSnap::is_summary);
        let times = rows.iter_mut().map(|row| row.timestamp.take()).collect::<Option<Vec<_>>>()?;
        (rows == expected).then_some(times)
    })?;
    if let Some(times) = times {
        for (row, time) in spans.iter_mut().filter(|s| s.is_summary()).zip(times) {
            row.timestamp.get_or_insert(time);
        }
    }
    Ok(())
}

pub fn restore_deleted_codex_spans(
    conn: &Connection,
    entry_id: &str,
    entry: &Value,
    base_version: i64,
    restore_sequence: Option<i64>,
) -> anyhow::Result<()> {
    let recorded = entry.get("authorshipSpans");
    let mut spans: Vec<AuthorshipSpanSnap> = match recorded {
        Some(_) if !codex_snapshot_spans_usable(conn, entry_id, entry)? => Vec::new(),
        Some(items) => serde_json::from_value(items.clone())?,
        None => Vec::new(),
    };
    spans.retain(AuthorshipSpanSnap::is_summary);
    let extra = unique_journal_spans(conn, entry_id, Some(base_version), restore_sequence, |snap, mut rows| {
        if snap.get("content")? != entry.get("content")?
            || snap.get("summary") != entry.get("summary")
        {
            return None;
        }
        if recorded.is_some() {
            rows.retain(|row| !row.is_summary());
        }
        Some(rows)
    })?;
    if let Some(extra) = extra {
        spans.extend(extra);
    }
    if !spans.is_empty() {
        replace_codex_authorship_spans(conn, entry_id, spans, true, true, restore_sequence)?;
    }
    Ok(())
}
