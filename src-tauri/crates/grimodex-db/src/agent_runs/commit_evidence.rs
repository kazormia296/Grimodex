use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{CapabilityState, LedgerEntry};
use crate::undo_journal::UNDO_JOURNAL_RETENTION_DAYS;
use crate::Database;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ToolCommitEvidence {
    Committed,
    NotFound,
    Unknown,
}

impl ToolCommitEvidence {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Committed => "committed",
            Self::NotFound => "not_found",
            Self::Unknown => "unknown",
        }
    }
}

enum Receipt {
    Idempotency(&'static str),
    Journal,
}

use Receipt::{Idempotency, Journal};

fn writer(tool: &str) -> Option<(Receipt, &'static str, &'static [&'static str])> {
    Some(match tool {
        "create_codex_entry" => (
            Idempotency("renderer_agent_codex_create"),
            "codex",
            &["entry.create"],
        ),
        "update_codex_entry" => (
            Idempotency("agent_codex_update"),
            "codex",
            &["entry.update"],
        ),
        "create_foreshadow" => (Journal, "foreshadow", &["foreshadow.create"]),
        "update_foreshadow" => (Journal, "foreshadow", &["foreshadow.update"]),
        "create_snippet" => (Journal, "snippet", &["snippet.create"]),
        "create_event" => (Journal, "event", &["event.create"]),
        "update_event" => (
            Idempotency("agent_event_update"),
            "event",
            &["event.update"],
        ),
        "delete_event" => (
            Idempotency("agent_event_delete"),
            "event",
            &["event.delete"],
        ),
        "set_event_participants" => (
            Idempotency("agent_event_participants"),
            "event",
            &["event.participants"],
        ),
        "stamp_scene_event" => (Journal, "event", &["event.stamp"]),
        "unstamp_scene_event" => (Journal, "event", &["event.unstamp"]),
        "add_event_relation" => (Journal, "event", &["event.relation_add"]),
        "remove_event_relation" => (Journal, "event", &["event.relation_remove"]),
        "apply_ai_tree_plan" => (
            Idempotency("ai_tree_plan_apply"),
            "grid",
            &["tree.aiScaffold", "tree.aiReorganize"],
        ),
        _ => return None,
    })
}

fn is_id(value: &str) -> bool {
    !value.is_empty() && value == value.trim() && !value.contains('\0')
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// 書き込みの `requestId`。入力は `electron/shared/agentToolRequestId.ts` と同じ並びで、
/// 提供元が決める `tool_call_id` を最後に置く（DR-A3-32）。
fn tool_request_id(tool: &str, project: &str, execution_id: &str, tool_call_id: &str) -> String {
    format!(
        "agent-tool:{}",
        hex::encode(Sha256::digest(format!(
            "{tool}\0{project}\0{execution_id}\0{tool_call_id}"
        )))
    )
}

/// 書込み経路の終了後に呼ぶ。台帳と証跡は同じ SQLite スナップショットから読む。
pub fn read_tool_commit_evidence(
    db: &Database,
    owner: &str,
    run_id: &str,
    execution_id: &str,
    tool_call_id: &str,
) -> ToolCommitEvidence {
    db.with_read_transaction(|conn| read_evidence(conn, owner, run_id, execution_id, tool_call_id))
        .unwrap_or(ToolCommitEvidence::Unknown)
}

fn read_evidence(
    conn: &Connection,
    owner: &str,
    run_id: &str,
    execution_id: &str,
    tool_call_id: &str,
) -> Result<ToolCommitEvidence> {
    ensure!([owner, run_id, execution_id, tool_call_id]
        .into_iter()
        .all(is_id));
    let (project, ledger, within_retention): (String, String, Option<bool>) = conn.query_row(
        "SELECT r.project_id, r.tool_call_ledger,
                r.created_at = datetime(r.created_at)
                AND r.created_at > datetime('now', '-' || ?3 || ' days')
                AND r.created_at <= datetime('now')
           FROM agent_runs r
           JOIN chat_sessions s ON s.id = r.chat_session_id AND s.project_id = r.project_id
          WHERE r.run_id = ?1 AND r.execution_owner = ?2 AND r.route = 'legacy'",
        params![run_id, owner, UNDO_JOURNAL_RETENTION_DAYS],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let ledger: Vec<LedgerEntry> = serde_json::from_str(&ledger)?;
    let mut matches = ledger
        .iter()
        .filter(|entry| entry.execution_id == execution_id && entry.tool_call_id == tool_call_id);
    let entry = matches.next().context("台帳の呼出しがありません")?;
    ensure!(matches.next().is_none());
    let (receipt, domain, operations) = writer(&entry.name).context("照会対象外の道具です")?;
    ensure!(matches!(entry.capability_state, CapabilityState::Consumed));
    let grant = entry.main_owned_provenance_id.as_str();
    let message = entry.chat_message_id.as_str();
    ensure!([project.as_str(), message, grant].into_iter().all(is_id));
    // argsDigest はモデル入力用で、実効 DTO のハッシュと対象が異なるため照合に使わない。
    ensure!(is_sha256(&entry.args_digest));

    let request = tool_request_id(&entry.name, &project, execution_id, tool_call_id);
    let Some(event_uid) = receipt.event_uid(conn, &project, &request)? else {
        // 回の作成が保持期間内と確かめられない場合は、記録が整理された可能性がある。
        if within_retention != Some(true) {
            return Ok(ToolCommitEvidence::Unknown);
        }
        // 領域や形式が異なる証跡も探す。読めない変更履歴があれば不在を確定できない。
        let possible_write: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM undo_journal WHERE id = ?2
                UNION ALL
                SELECT 1 FROM idempotency_requests WHERE request_id = ?2
                UNION ALL
                SELECT 1 FROM narrative_change_transactions WHERE project_id = ?1 AND request_id = ?2
                UNION ALL
                SELECT 1 FROM change_events
                 WHERE project_id = ?1
                   AND (event_uid = ?2 OR CASE WHEN json_valid(payload) THEN
                       json_extract(payload, '$.authorityEvidence.provenance.requestId') = ?2
                       OR json_extract(payload, '$.requestId') = ?2
                       ELSE 1 END)
            )",
            params![project, request],
            |row| row.get(0),
        )?;
        if possible_write {
            return Ok(ToolCommitEvidence::Unknown);
        }
        // 許可表の writer は本体と証跡を同じトランザクションで保存する。
        return Ok(ToolCommitEvidence::NotFound);
    };

    let (event_domain, operation, payload): (String, String, String) = conn.query_row(
        "SELECT domain, op_type, payload FROM change_events WHERE project_id = ?1 AND event_uid = ?2",
        params![project, event_uid],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    ensure!(event_domain == domain && operations.contains(&operation.as_str()));
    let payload: Value = serde_json::from_str(&payload)?;
    if let Journal = receipt {
        ensure!(payload["requestHash"].as_str().is_some_and(is_sha256));
    }
    let authority = &payload["authorityEvidence"];
    ensure!(authority["validated"].as_bool() == Some(true));
    ensure!(authority["authorityRoute"].as_str() == Some("interactive-agent-command"));
    let provenance = &authority["provenance"];
    for (field, expected) in [
        ("requestId", request.as_str()),
        ("mainOwnedProvenanceId", grant),
        ("traceId", grant),
        ("executionId", execution_id),
        ("toolCallId", tool_call_id),
        ("chatMessageId", message),
    ] {
        ensure!(provenance[field].as_str() == Some(expected));
    }
    Ok(ToolCommitEvidence::Committed)
}

impl Receipt {
    fn event_uid(&self, conn: &Connection, project: &str, request: &str) -> Result<Option<String>> {
        match self {
            Idempotency(domain) => {
                let row: Option<(String, String, String)> = conn
                    .query_row(
                        "SELECT project_id, payload_hash, tombstone_json
                       FROM idempotency_requests WHERE domain = ?1 AND request_id = ?2",
                        params![domain, request],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()?;
                let Some((stored_project, hash, tombstone)) = row else {
                    return Ok(None);
                };
                ensure!(stored_project == project && is_sha256(&hash));
                let tombstone: Value = serde_json::from_str(&tombstone)?;
                let uid = tombstone["changeEventUid"]
                    .as_str()
                    .context("変更イベント ID がありません")?;
                ensure!(is_id(uid) && (*domain != "ai_tree_plan_apply" || uid == request));
                Ok(Some(uid.to_owned()))
            }
            Journal => {
                let row: Option<(String, Option<String>)> = conn
                    .query_row(
                        "SELECT project_id, change_event_uid FROM undo_journal WHERE id = ?1",
                        [request],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                let Some((stored_project, uid)) = row else {
                    return Ok(None);
                };
                ensure!(stored_project == project && uid.as_deref().is_some_and(is_id));
                Ok(uid)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    /// main と画面の試験も同じ値を固定する。式をそろえて変える時は 3 か所を直す。
    #[test]
    fn request_id_matches_the_shared_test_vector() {
        assert_eq!(
            super::tool_request_id("update_codex_entry", "project-1", "execution-1", "call_0"),
            "agent-tool:763406301eddfbfe121db81bb17b852e35295620f01e8d785c0e4a9c40c7fe40"
        );
    }
}
