//! 抽出の参照は追記のみ。送った文とその指紋は欄単位で消去する。

use super::execution_state::next_run_lifecycle_timestamp_in_tx;
use super::models::ArtifactInput;
use super::repository::{
    current_chronicle_run_spec_for_run, ensure_run_project, insert_artifacts_for_attempt,
    maybe_complete_run, validate_current_chronicle_live_catalog, CHRONICLE_RUN_SPEC_V3_KIND,
    CODEX_CONTEXT_RECORD, RESOLVE_PARTICIPANTS,
};
use super::task_leases::{verify_task_lease, with_immediate_transaction};
use crate::Database;
use anyhow::{ensure, Result};
use grimodex_core::{canonical_json_digest, now_rfc3339_millis};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};

const EXTRACTION_KIND: &str = "chronicle";
const TEXT_KIND: &str = "codex-setting";
const FIELDS: [&str; 3] = ["name", "summary", "content"];

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Record {
    pub kind: String,
    pub extraction_kind: String,
    pub project_id: String,
    pub run_id: String,
    pub task_id: String,
    pub calls: Vec<Call>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Call {
    pub call_ordinal: u32,
    pub items: Vec<Item>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Item {
    pub item_ordinal: u32,
    pub codex_entry_id: String,
    pub entry_version: u64,
    pub mode: String,
    pub applied_phase_ids: Vec<String>,
    #[serde(default)]
    pub anchor_scene_ids: Vec<String>,
}

pub(crate) struct Field<'a> {
    pub call: u32,
    pub item: u32,
    pub name: &'a str,
    pub text: &'a str,
}

pub(crate) struct StoredField {
    pub call: u32,
    pub item: u32,
    pub name: String,
    pub text: Option<String>,
    pub cleared_at: Option<String>,
}

#[derive(Clone)]
pub(crate) struct Attempt {
    pub project_id: String,
    pub run_id: String,
    pub task_id: String,
    pub attempt_id: String,
    pub attempt_number: i64,
    pub lease_owner: String,
}

pub(crate) struct SendTicket {
    attempt_id: String,
    seq: i64,
}

fn digest(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn verify_attempt(conn: &Connection, a: &Attempt) -> Result<i64> {
    verify_task_lease(conn, &a.task_id, &a.run_id, &a.lease_owner)?;
    let number: i64 = conn.query_row(
        "SELECT a.attempt_number FROM narrative_extraction_attempts a
         JOIN narrative_extraction_tasks t ON t.id=a.task_id
         JOIN narrative_extraction_runs r ON r.id=t.run_id
         WHERE r.project_id=?1 AND r.id=?2 AND t.id=?3 AND a.id=?4
           AND a.attempt_number=?5 AND a.attempt_number=t.attempt_count
           AND r.status='running' AND t.status='running' AND a.status='running'
           AND julianday(t.lease_expires_at) IS NOT NULL
           AND t.task_kind=?6 AND json_extract(r.spec_json,'$.kind')=?7
           AND r.surface_path_id='chronicle.extract' AND r.run_kind='interpretation'",
        params![
            a.project_id,
            a.run_id,
            a.task_id,
            a.attempt_id,
            a.attempt_number,
            RESOLVE_PARTICIPANTS,
            CHRONICLE_RUN_SPEC_V3_KIND
        ],
        |row| row.get(0),
    )?;
    Ok(number)
}

fn max_seq(conn: &Connection, project: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COALESCE(MAX(clear_seq), 0) FROM narrative_codex_context_clear_marks
          WHERE project_id=?1",
        [project],
        |r| r.get(0),
    )?)
}

/// 試行ごとに最初の組み立てより前に一度だけ取得し、全呼び出しで共用する。
pub(crate) fn read_codex_context_send_ticket(db: &Database, a: &Attempt) -> Result<SendTicket> {
    db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            verify_attempt(conn, a)?;
            validate_current_chronicle_live_catalog(conn, &a.project_id, &a.run_id)?;
            Ok(SendTicket {
                attempt_id: a.attempt_id.clone(),
                seq: max_seq(conn, &a.project_id)?,
            })
        })
    })
}

fn secure_write(
    db: &Database,
    operation: impl FnOnce(&mut Connection) -> Result<()>,
) -> Result<()> {
    db.with_conn_mut(|conn| {
        let previous: i64 = conn.pragma_query_value(None, "secure_delete", |r| r.get(0))?;
        conn.pragma_update(None, "secure_delete", "ON")?;
        let result = catch_unwind(AssertUnwindSafe(|| {
            with_immediate_transaction(conn, operation)
        }));
        let restore = conn.pragma_update(
            None,
            "secure_delete",
            match previous {
                0 => "OFF",
                2 => "FAST",
                _ => "ON",
            },
        );
        let result = result.unwrap_or_else(|panic| resume_unwind(panic));
        restore?;
        result
    })
}

fn verify_item(conn: &Connection, project: &str, item: &Item) -> Result<()> {
    ensure!(
        matches!(item.mode.as_str(), "always" | "mentioned"),
        "invalid context mode"
    );
    let exists = |sql: &str, parent: &str, id: &str| -> rusqlite::Result<bool> {
        conn.query_row(sql, [parent, id], |r| r.get(0))
    };
    ensure!(
        exists(
            "SELECT EXISTS(SELECT 1 FROM codex_entries WHERE project_id=?1 AND id=?2)",
            project,
            &item.codex_entry_id
        )?,
        "invalid context entry"
    );
    for id in &item.anchor_scene_ids {
        ensure!(
            exists(
                "SELECT EXISTS(SELECT 1 FROM tree_nodes WHERE project_id=?1 AND id=?2)",
                project,
                id
            )?,
            "invalid context anchor"
        );
    }
    for id in &item.applied_phase_ids {
        ensure!(
            exists(
                "SELECT EXISTS(SELECT 1 FROM codex_entry_phases WHERE entry_id=?1 AND id=?2)",
                &item.codex_entry_id,
                id
            )?,
            "invalid context phase"
        );
    }
    Ok(())
}

fn insert_fields(
    conn: &Connection,
    record: &Record,
    fields: &[Field<'_>],
    seq: i64,
    retry: bool,
    now: &str,
) -> Result<()> {
    let mut grouped: HashMap<_, BTreeMap<_, _>> = HashMap::new();
    for f in fields {
        let group = grouped.entry((f.call, f.item)).or_default();
        ensure!(
            FIELDS.contains(&f.name) && group.insert(f.name, f.text).is_none(),
            "invalid context field"
        );
    }
    let mut calls = HashSet::new();
    for call in &record.calls {
        ensure!(calls.insert(call.call_ordinal), "duplicate context call");
        for item in &call.items {
            verify_item(conn, &record.project_id, item)?;
            let key = (call.call_ordinal, item.item_ordinal);
            let group = grouped
                .remove(&key)
                .ok_or_else(|| anyhow::anyhow!("missing context fields"))?;
            ensure!(group.contains_key("name"), "missing context name");
            // 再試行では以前の試行で組み立てた文も渡り得るため、番号を問わず印を優先する。
            let cleared: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM narrative_codex_context_clear_marks
                 WHERE project_id=?1 AND ((scope_kind='entry' AND scope_id=?2) OR (scope_kind='run' AND scope_id=?3))
                   AND (?4 OR clear_seq > ?5))",
                params![record.project_id, item.codex_entry_id, record.run_id, retry, seq],
                |r| r.get(0),
            )?;
            for (&name, &text) in &group {
                let value = (!cleared).then_some(text);
                conn.execute(
                    "INSERT INTO narrative_codex_context_texts
                        (project_id, run_id, task_id, call_ordinal, item_ordinal, field_name,
                         extraction_kind, text_kind, codex_entry_id, field_text, field_digest,
                         cleared_at, created_at)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                    params![
                        record.project_id,
                        record.run_id,
                        record.task_id,
                        key.0,
                        key.1,
                        name,
                        EXTRACTION_KIND,
                        TEXT_KIND,
                        item.codex_entry_id,
                        value,
                        value.map(digest),
                        cleared.then_some(now),
                        now
                    ],
                )?;
            }
        }
    }
    ensure!(grouped.is_empty(), "unbound context fields");

    // 最後の INSERT の後に、先に書いた項目も含めて全欄の鍵を照合する。
    let mut expected: HashSet<_> = fields
        .iter()
        .map(|f| (f.call, f.item, f.name.to_owned()))
        .collect();
    let mut stmt = conn.prepare(
        "SELECT call_ordinal, item_ordinal, field_name FROM narrative_codex_context_texts
          WHERE project_id=?1 AND run_id=?2 AND task_id=?3",
    )?;
    let mut rows = stmt.query(params![record.project_id, record.run_id, record.task_id])?;
    while let Some(row) = rows.next()? {
        ensure!(
            expected.remove(&(row.get(0)?, row.get(1)?, row.get(2)?)),
            "unexpected context field"
        );
    }
    ensure!(expected.is_empty(), "missing context field");
    Ok(())
}

pub(crate) fn complete_resolve_participants_with_records(
    db: &Database,
    a: &Attempt,
    ticket: Option<&SendTicket>,
    record: &Record,
    fields: &[Field<'_>],
) -> Result<()> {
    secure_write(db, |conn| {
        let number = verify_attempt(conn, a)?;
        validate_current_chronicle_live_catalog(conn, &a.project_id, &a.run_id)?;
        let ticket = ticket.ok_or_else(|| anyhow::anyhow!("missing context ticket"))?;
        ensure!(
            ticket.attempt_id == a.attempt_id
                && (0..=max_seq(conn, &a.project_id)?).contains(&ticket.seq),
            "invalid context ticket"
        );
        ensure!(
            record.kind == CODEX_CONTEXT_RECORD
                && record.extraction_kind == EXTRACTION_KIND
                && record.project_id == a.project_id
                && record.run_id == a.run_id
                && record.task_id == a.task_id,
            "invalid context record"
        );
        let now = now_rfc3339_millis();
        insert_fields(conn, record, fields, ticket.seq, number >= 2, &now)?;
        let payload = serde_json::to_value(record)?;
        insert_artifacts_for_attempt(
            conn,
            &a.run_id,
            &a.task_id,
            &a.attempt_id,
            &[ArtifactInput {
                artifact_id: None,
                artifact_kind: CODEX_CONTEXT_RECORD.into(),
                payload_storage: None,
                payload_digest: Some(canonical_json_digest(&payload)?),
                payload_json: Some(payload),
                payload_ref: None,
            }],
        )?;
        let updated = conn.execute(
            "UPDATE narrative_extraction_tasks
                SET status='completed', output_json='{}', error_message=NULL, lease_owner=NULL,
                    lease_expires_at=NULL, heartbeat_at=NULL, completed_at=?1, version=version+1
              WHERE id=?2 AND status='running'",
            params![now, a.task_id],
        )?;
        ensure!(updated == 1, "task completion failed");
        let updated = conn.execute(
            "UPDATE narrative_extraction_attempts
                SET status='completed', output_json='{}', completed_at=?1
              WHERE id=?2 AND status='running'",
            params![now, a.attempt_id],
        )?;
        ensure!(updated == 1, "attempt completion failed");
        maybe_complete_run(conn, &a.run_id)
    })
}

#[derive(Clone, Copy)]
pub(crate) enum Failure {
    InputRejected,
    LeaseLost,
    StorageFailed,
    AiFailed,
    PlaintextFailed,
    Unknown,
}

pub(crate) fn fail_resolve_participants(
    db: &Database,
    a: &Attempt,
    requeue: bool,
    reason: Failure,
) -> Result<()> {
    let code = match reason {
        Failure::InputRejected => "input-rejected",
        Failure::LeaseLost => "lease-lost",
        Failure::StorageFailed => "storage-failed",
        Failure::AiFailed => "ai-failed",
        Failure::PlaintextFailed => "plaintext-failed",
        Failure::Unknown => "unknown",
    };
    db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            verify_attempt(conn, a)?;
            ensure!(
                current_chronicle_run_spec_for_run(conn, &a.project_id, &a.run_id)?,
                "invalid context run"
            );
            let now = now_rfc3339_millis();
            let status = if requeue { "queued" } else { "failed" };
            let updated = conn.execute(
                "UPDATE narrative_extraction_tasks
                    SET status=?1, error_message=?2, lease_owner=NULL, lease_expires_at=NULL,
                        heartbeat_at=NULL, completed_at=?3, version=version+1
                  WHERE id=?4 AND status='running'",
                params![status, code, (!requeue).then_some(&now), a.task_id],
            )?;
            ensure!(updated == 1, "task failure update rejected");
            let updated = conn.execute(
                "UPDATE narrative_extraction_attempts SET status='failed', error_message=?1, completed_at=?2
                  WHERE id=?3 AND status='running'",
                params![code, now, a.attempt_id],
            )?;
            ensure!(updated == 1, "attempt failure update rejected");
            if requeue {
                return maybe_complete_run(conn, &a.run_id);
            }
            let completed = next_run_lifecycle_timestamp_in_tx(conn, &a.project_id)?;
            let updated = conn.execute(
                "UPDATE narrative_extraction_runs
                    SET status='failed', completed_at=?1, outcome_summary_json=?2, version=version+1
                  WHERE id=?3 AND status='running'",
                params![completed, json!({"failedTaskId": a.task_id}).to_string(), a.run_id],
            )?;
            ensure!(updated == 1, "run failure update rejected");
            Ok(())
        })
    })
}

#[derive(Clone, Copy)]
pub(crate) enum Scope<'a> {
    Entry(&'a str),
    Run(&'a str),
}

impl<'a> Scope<'a> {
    fn parts(self) -> (&'static str, &'static str, &'a str) {
        match self {
            Self::Entry(id) => ("entry", "codex_entry_id", id),
            Self::Run(id) => ("run", "run_id", id),
        }
    }
}

fn clear(db: &Database, project: &str, scope: Scope<'_>) -> Result<()> {
    secure_write(db, |conn| {
        let (kind, column, id) = scope.parts();
        if let Scope::Run(run) = scope {
            ensure_run_project(conn, run, project)?;
        }
        let now = now_rfc3339_millis();
        let next = max_seq(conn, project)?
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("context sequence exhausted"))?;
        conn.execute(
            &format!("UPDATE narrative_codex_context_texts SET field_text=NULL, field_digest=NULL, cleared_at=?1
                       WHERE project_id=?2 AND {column}=?3 AND cleared_at IS NULL"),
            params![now, project, id],
        )?;
        conn.execute(
            "INSERT INTO narrative_codex_context_clear_marks (project_id, scope_kind, scope_id, clear_seq, cleared_at)
             VALUES (?1,?2,?3,?4,?5) ON CONFLICT(project_id, scope_kind, scope_id)
             DO UPDATE SET clear_seq=excluded.clear_seq, cleared_at=excluded.cleared_at",
            params![project, kind, id, next, now],
        )?;
        Ok(())
    })
}

/// 作者の操作で、指定した設定項目の送信文と指紋を作品内の全抽出から消す。
pub fn clear_codex_context_for_entry(db: &Database, project: &str, entry: &str) -> Result<()> {
    clear(db, project, Scope::Entry(entry))
}

/// 作者の操作で、指定した抽出に送った全設定項目の文と指紋を消す。
pub fn clear_codex_context_for_run(db: &Database, project: &str, run: &str) -> Result<()> {
    clear(db, project, Scope::Run(run))
}

#[allow(dead_code)] // 抽出画面の件数表示にはまだ接続しない。
pub(crate) fn count_codex_context_items(
    db: &Database,
    project: &str,
    scope: Scope<'_>,
) -> Result<(i64, i64)> {
    let (_, column, id) = scope.parts();
    db.with_conn(|conn| {
        Ok(conn.query_row(
            &format!(
                "SELECT count(*) FILTER (WHERE active), count(*) FILTER (WHERE NOT active)
                   FROM (SELECT max(cleared_at IS NULL) AS active FROM narrative_codex_context_texts
                          WHERE project_id=?1 AND {column}=?2
                          GROUP BY run_id, task_id, call_ordinal, item_ordinal)"
            ),
            [project, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    })
}

pub(crate) fn read_codex_context_records_for_run(
    db: &Database,
    project: &str,
    run: &str,
) -> Result<Vec<(Record, Vec<StoredField>)>> {
    db.with_read_transaction(|conn| {
        ensure_run_project(conn, run, project)?;
        let mut artifacts = conn.prepare(
            "SELECT ar.task_id, ar.payload_json, ar.payload_digest
               FROM narrative_extraction_artifacts ar
               JOIN narrative_extraction_tasks t ON t.id=ar.task_id AND t.run_id=ar.run_id
               JOIN narrative_extraction_attempts a ON a.id=ar.attempt_id AND a.task_id=t.id
                AND a.attempt_number=t.attempt_count
              WHERE ar.run_id=?1 AND ar.artifact_kind=?2 AND t.task_kind=?3
                AND t.status='completed' AND a.status='completed'",
        )?;
        let mut rows = artifacts.query(params![run, CODEX_CONTEXT_RECORD, RESOLVE_PARTICIPANTS])?;
        let mut records = Vec::new();
        while let Some(row) = rows.next()? {
            let task: String = row.get(0)?;
            let payload = serde_json::from_str(&row.get::<_, String>(1)?)?;
            ensure!(
                canonical_json_digest(&payload)? == row.get::<_, String>(2)?,
                "invalid context payload digest"
            );
            let record: Record = serde_json::from_value(payload)?;
            ensure!(
                record.kind == CODEX_CONTEXT_RECORD && record.extraction_kind == EXTRACTION_KIND
                    && record.project_id == project && record.run_id == run && record.task_id == task,
                "invalid context reference"
            );
            let mut stmt = conn.prepare(
                "SELECT call_ordinal, item_ordinal, field_name, field_text, field_digest, cleared_at,
                        codex_entry_id, extraction_kind, text_kind
                   FROM narrative_codex_context_texts
                  WHERE project_id=?1 AND run_id=?2 AND task_id=?3
                  ORDER BY call_ordinal, item_ordinal, field_name",
            )?;
            let mut values = stmt.query(params![project, run, task])?;
            let mut entries = HashMap::new();
            for call in &record.calls {
                for item in &call.items {
                    entries.insert((call.call_ordinal, item.item_ordinal), item.codex_entry_id.as_str());
                }
            }
            let mut fields = Vec::new();
            while let Some(r) = values.next()? {
                let field = StoredField {
                    call: r.get(0)?,
                    item: r.get(1)?,
                    name: r.get(2)?,
                    text: r.get(3)?,
                    cleared_at: r.get(5)?,
                };
                let fingerprint: Option<String> = r.get(4)?;
                let entry: String = r.get(6)?;
                ensure!(
                    entries.get(&(field.call, field.item)).copied() == Some(entry.as_str())
                        && r.get::<_, String>(7)? == EXTRACTION_KIND && r.get::<_, String>(8)? == TEXT_KIND
                        && FIELDS.contains(&field.name.as_str())
                        && field.text.is_none() == field.cleared_at.is_some()
                        && field.text.as_deref().map(digest) == fingerprint,
                    "invalid context field"
                );
                fields.push(field);
            }
            for field in fields.iter().filter(|field| field.name == "name") {
                entries.remove(&(field.call, field.item));
            }
            ensure!(entries.is_empty(), "missing context name");
            records.push((record, fields));
        }
        Ok(records)
    })
}

#[cfg(test)]
mod backup_tests;
#[cfg(test)]
pub(crate) mod tests;
