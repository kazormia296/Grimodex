//! Completed Mastra tool batches. The dedicated rows never become general chat
//! history. Only the live A3 owner can publish or read an unfinished step.
use super::{
    immediate, require_nonterminal_state, AnalysisReadBasisEntryV1, AnalysisReadBasisRevision,
};
use crate::mastra_tool_result::digest_value;
use crate::Database;
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MastraStepRead {
    pub run_id: String,
    pub project_id: String,
    pub chat_session_id: String,
    pub turn_id: String,
    pub step_number: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MastraStepCall {
    pub tool_call_id: String,
    pub tool_name: String,
    pub args: Map<String, Value>,
    pub result: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_basis: Option<Vec<AnalysisReadBasisEntryV1>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MastraStepWrite {
    pub run_id: String,
    pub project_id: String,
    pub chat_session_id: String,
    pub turn_id: String,
    pub step_number: i64,
    pub sdk_message_id: String,
    pub calls: Vec<MastraStepCall>,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MastraStepReceipt {
    pub run_id: String,
    pub step_number: i64,
    pub sdk_message_id: String,
}

#[derive(Serialize, Deserialize)]
struct StoredParts {
    format: u8,
    parts: Vec<StoredPart>,
}

#[derive(Serialize, Deserialize)]
struct StoredPart {
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "toolInvocation")]
    invocation: StoredInvocation,
}

#[derive(Serialize, Deserialize)]
struct StoredInvocation {
    state: String,
    #[serde(flatten)]
    call: MastraStepCall,
}

impl StoredPart {
    fn terminal_digest(self) -> Value {
        let StoredInvocation { state, call } = self.invocation;
        let mut invocation = json!({
            "state": state,
            "toolCallId": call.tool_call_id,
            "toolName": call.tool_name,
            "args": digest_value(&Value::Object(call.args)),
            "result": digest_value(&call.result),
        });
        if let Some(basis) = call.source_basis {
            invocation["sourceBasis"] = json!(basis);
        }
        json!({"type": self.kind, "toolInvocation": invocation})
    }
}

fn require_scope(conn: &Connection, owner: &str, scope: &MastraStepRead) -> Result<i64> {
    let state = require_nonterminal_state(conn, &scope.run_id, owner)?;
    ensure!(
        state.status == "running",
        "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
    );
    ensure!(scope.step_number > 0, "MASTRA_STEP_NUMBER_INVALID");
    conn.query_row(
        "SELECT r.checkpoint_step FROM agent_runs r
           JOIN chat_sessions s ON s.id=r.chat_session_id AND s.project_id=r.project_id
          WHERE r.run_id=?1 AND r.project_id=?2 AND r.chat_session_id=?3
            AND r.turn_id=?4 AND r.route='mastra' AND r.mastra_memory_turn=1
            AND s.id NOT LIKE 'nir1-local-%'",
        params![
            scope.run_id,
            scope.project_id,
            scope.chat_session_id,
            scope.turn_id
        ],
        |row| row.get(0),
    )
    .optional()?
    .context("MASTRA_STEP_SCOPE_MISMATCH")
}

fn parts_for_calls(calls: Vec<MastraStepCall>) -> Result<String> {
    ensure!(!calls.is_empty(), "MASTRA_STEP_CALLS_INVALID");
    let mut ids = HashSet::new();
    for call in &calls {
        ensure!(
            !call.tool_call_id.trim().is_empty()
                && !call.tool_name.trim().is_empty()
                && ids.insert(&call.tool_call_id),
            "MASTRA_STEP_CALLS_INVALID"
        );
        for source in call.source_basis.iter().flatten() {
            let revision = match &source.revision {
                AnalysisReadBasisRevision::Version(v)
                | AnalysisReadBasisRevision::ContentHash(v) => v,
            };
            ensure!(
                !source.source_id.trim().is_empty()
                    && !source.source_kind.trim().is_empty()
                    && !revision.trim().is_empty(),
                "MASTRA_STEP_SOURCE_BASIS_INVALID"
            );
        }
    }
    let parts = calls
        .into_iter()
        .map(|call| StoredPart {
            kind: "tool-invocation".into(),
            invocation: StoredInvocation {
                state: "result".into(),
                call,
            },
        })
        .collect();
    Ok(serde_json::to_string(&StoredParts { format: 2, parts })?)
}

fn existing_step(conn: &Connection, scope: &MastraStepRead) -> Result<Option<(String, String)>> {
    Ok(conn
        .query_row(
            "SELECT sdk_message_id, parts_json FROM mastra_message_parts
          WHERE run_id=?1 AND project_id=?2 AND chat_session_id=?3 AND step_number=?4",
            params![
                scope.run_id,
                scope.project_id,
                scope.chat_session_id,
                scope.step_number
            ],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

pub fn persist_mastra_step(
    db: &Database,
    owner: &str,
    step: MastraStepWrite,
) -> Result<MastraStepReceipt> {
    let MastraStepWrite {
        run_id,
        project_id,
        chat_session_id,
        turn_id,
        step_number,
        sdk_message_id,
        calls,
    } = step;
    let scope = MastraStepRead {
        run_id,
        project_id,
        chat_session_id,
        turn_id,
        step_number,
    };
    ensure!(
        !sdk_message_id.trim().is_empty(),
        "MASTRA_STEP_MESSAGE_ID_INVALID"
    );
    let encoded = parts_for_calls(calls)?;
    immediate(db, |tx| {
        let current = require_scope(tx, owner, &scope)?;
        if let Some((id, parts)) = existing_step(tx, &scope)? {
            ensure!(
                current == step_number && id == sdk_message_id && parts == encoded,
                "MASTRA_STEP_REPLAY_MISMATCH"
            );
        } else {
            ensure!(
                current.checked_add(1) == Some(step_number),
                "MASTRA_STEP_NUMBER_MISMATCH"
            );
            let conflict: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM mastra_message_parts WHERE sdk_message_id=?1 AND run_id<>?2)
                     OR EXISTS(SELECT 1 FROM agent_runs WHERE run_id=?2 AND origin_user_message_id=?1)
                     OR EXISTS(SELECT 1 FROM chat_messages m
                        WHERE m.id=?1 AND (m.role<>'assistant' OR m.session_id<>?3 OR (
                          NOT EXISTS(SELECT 1 FROM mastra_message_parts WHERE sdk_message_id=?1 AND run_id=?2)
                          AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE run_id=?2 AND origin_assistant_message_id=?1))))",
                params![sdk_message_id,scope.run_id,scope.chat_session_id], |r| r.get(0),
            )?;
            ensure!(!conflict, "MASTRA_STEP_MESSAGE_SCOPE_MISMATCH");
            tx.execute(
                "INSERT INTO mastra_message_parts (run_id,project_id,chat_session_id,step_number,sdk_message_id,parts_json)
                 VALUES (?1,?2,?3,?4,?5,?6)",
                params![scope.run_id,scope.project_id,scope.chat_session_id,step_number,sdk_message_id,encoded],
            )?;
            let checkpoint = json!({"turnId": scope.turn_id, "lastStep": step_number});
            tx.execute(
                "UPDATE agent_runs SET checkpoint=?1,checkpoint_digest=?2,checkpoint_step=?3,activity_at=datetime('now')
                  WHERE run_id=?4",
                params![serde_json::to_string(&checkpoint)?,digest_value(&checkpoint),step_number,scope.run_id],
            )?;
        }
        Ok(MastraStepReceipt {
            run_id: scope.run_id,
            step_number,
            sdk_message_id,
        })
    })
}

pub fn read_mastra_step(
    db: &Database,
    owner: &str,
    scope: MastraStepRead,
) -> Result<Option<MastraStepWrite>> {
    db.with_conn_mut(|conn| {
        let tx = conn.transaction()?;
        require_scope(&tx, owner, &scope)?;
        let row = existing_step(&tx, &scope)?;
        tx.commit()?;
        row.map(|(sdk_message_id, encoded)| {
            let stored: StoredParts = serde_json::from_str(&encoded)?;
            let calls = stored
                .parts
                .into_iter()
                .map(|p| p.invocation.call)
                .collect();
            Ok(MastraStepWrite {
                run_id: scope.run_id,
                project_id: scope.project_id,
                chat_session_id: scope.chat_session_id,
                turn_id: scope.turn_id,
                step_number: scope.step_number,
                sdk_message_id,
                calls,
            })
        })
        .transpose()
    })
}

pub(super) fn digest_finished_steps(tx: &Transaction<'_>, run_id: &str) -> Result<()> {
    // Keyset iteration keeps at most one batch of plaintext in memory, and
    // each update leaves the cursor key unchanged.
    let mut next = tx.prepare(
        "SELECT step_number, parts_json FROM mastra_message_parts
        WHERE run_id=?1 AND step_number>?2 ORDER BY step_number LIMIT 1",
    )?;
    let mut update = tx.prepare(
        "UPDATE mastra_message_parts SET parts_json=?1 WHERE run_id=?2 AND step_number=?3",
    )?;
    let mut last = 0_i64;
    while let Some((step, body)) = next
        .query_row(params![run_id, last], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .optional()?
    {
        let stored: StoredParts = serde_json::from_str(&body)?;
        let parts: Vec<_> = stored
            .parts
            .into_iter()
            .map(StoredPart::terminal_digest)
            .collect();
        let content = json!({"format": stored.format, "parts": parts});
        update.execute(params![serde_json::to_string(&content)?, run_id, step])?;
        last = step;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
