//! Project audit and per-generation usage for the main-owned memory model calls.

use super::{
    ai_audit_scope_id, append_ai_audit_events_in_transaction, external_dispatch_commit_durability,
    finish_durable_commit, guard_for_durability, run_ai_audit_immediate_transaction,
    AiAuditAppendResult, AppendAiAuditEvent, BUSY_TIMEOUT,
};
use crate::Database;
use grimodex_core::policy::{load_policy, AiPolicyState};
use rusqlite::{params, Connection};
use serde_json::Value;

impl Database {
    /// Called by the workspace-pinned Native background audit entry, after it checks
    /// that the selection and the events describe the same memory role.
    pub fn append_mastra_background_audit_events(
        &self,
        project_id: &str,
        events: &[AppendAiAuditEvent],
    ) -> anyhow::Result<AiAuditAppendResult> {
        crate::nir1_local_audit::reject_reserved_events(events)?;
        let role = events.first().map(|event| event.path_id.as_str());
        anyhow::ensure!(
            matches!(role, Some("memory_observer" | "memory_reflector"))
                && events
                    .iter()
                    .all(|event| Some(event.path_id.as_str()) == role),
            "MASTRA_BACKGROUND_AUDIT_ROLE_INVALID"
        );
        let result = self.with_conn(|conn| {
            conn.busy_timeout(BUSY_TIMEOUT)?;
            let guard = guard_for_durability(conn, external_dispatch_commit_durability(events))?;
            let result = run_ai_audit_immediate_transaction(conn, || {
                if events.iter().any(|event| {
                    matches!(
                        event.event_type.as_str(),
                        "execution.started" | "request.dispatched"
                    )
                }) {
                    let policy = load_policy(conn, project_id)?;
                    anyhow::ensure!(
                        policy.state != AiPolicyState::Invalid && policy.toggles.chat,
                        "MASTRA_BACKGROUND_PROJECT_POLICY_DENIED"
                    );
                }
                let receipt =
                    append_ai_audit_events_in_transaction(conn, Some(project_id), events)?;
                for terminal in events
                    .iter()
                    .filter(|event| event.event_type == "execution.succeeded")
                {
                    // Analytics is best effort. A replay of the exact terminal can repair
                    // the usage row after an unavailable table, without a second model call.
                    if record_usage(conn, project_id, terminal).is_err() {
                        tracing::warn!("Could not record Mastra background model usage");
                    }
                }
                Ok(receipt)
            });
            finish_durable_commit(guard, result)
        });
        self.quarantine_on_durability_restore_failure(result)
    }
}

fn record_usage(
    conn: &Connection,
    project_id: &str,
    terminal: &AppendAiAuditEvent,
) -> anyhow::Result<()> {
    // The project length separates arbitrary project and execution IDs unambiguously.
    let id = format!(
        "mastra-memory:{}:{project_id}:{}",
        project_id.len(),
        terminal.execution_id
    );
    let usage = &terminal.payload["usage"];
    let tokens = |key: &str| usage.get(key).and_then(Value::as_i64).filter(|&n| n >= 0);
    let cost = usage
        .get("cost")
        .and_then(Value::as_f64)
        .filter(|&n| n >= 0.0);
    // The first prepared event belongs to the main adapter's pre-dispatch request.
    // Effective transport receipts may also append prepared events after dispatch.
    conn.execute(
        "INSERT INTO ai_usage
         (id, project_id, surface, model, provider, tokens_in, tokens_out, cache_read_tokens,
          cache_write_tokens, cost_usd, trace_id, created_at)
         SELECT ?1, ?2, ?3, json_extract(payload, '$.request.model'), json_extract(payload, '$.request.provider'),
                ?4, ?5, ?6, ?7, ?8, ?9, strftime('%Y-%m-%dT%H:%M:%fZ', ?10 / 1000.0, 'unixepoch')
           FROM ai_audit_events
          WHERE scope_id = ?11 AND execution_id = ?9 AND path_id = ?3 AND event_type = 'request.prepared'
          ORDER BY sequence LIMIT 1
         ON CONFLICT(id) DO NOTHING",
        params![
            id, project_id, terminal.path_id, tokens("inputTokens"), tokens("outputTokens"),
            tokens("cacheReadTokens"), tokens("cacheWriteTokens"), cost, terminal.execution_id,
            terminal.timestamp, ai_audit_scope_id(Some(project_id))?,
        ],
    )?;
    Ok(())
}
