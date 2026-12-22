//! Read-only participant replacement preview for the author's approval card.
use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::agent_event_write_probe::{
    parse_effective_payload, AgentEventWriteDenial, ProbeRequest, Tool,
};
use crate::agent_writes::{
    agent_field_access, codex_entry_hidden_for_surface_sql, final_event_participant_rows,
    read_retained_hidden_event_participants, validate_event_participants_references,
    AgentEventParticipantsPayload, AgentFieldAccess,
};
use crate::Database;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewRequest {
    project_id: String,
    event_id: String,
    payload: Map<String, Value>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentEventParticipantsPreviewClassification {
    Allow,
    /// 承認しても書込みは拒否される。
    Locked,
}

/// 作者のカード専用。hidden の Codex 名を含む。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventParticipantPreviewRow {
    pub codex_entry_id: String,
    pub name: Option<String>,
    pub role: Option<String>,
    pub hidden: bool,
}

/// 作者のカード専用。置き換え後の参加者と hidden 保持の有無。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventParticipantPreviewAfterRow {
    #[serde(flatten)]
    pub participant: AgentEventParticipantPreviewRow,
    pub retained: bool,
}

/// 作者のカード専用。hidden の Codex 名を含む。
#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum AgentEventParticipantsPreviewResult {
    Preview {
        classification: AgentEventParticipantsPreviewClassification,
        event_version: i64,
        event_title: Option<String>,
        before: Vec<AgentEventParticipantPreviewRow>,
        after: Vec<AgentEventParticipantPreviewAfterRow>,
    },
    NotFound,
    Denied {
        reason: AgentEventWriteDenial,
    },
}

use AgentEventParticipantsPreviewClassification::{Allow, Locked};
use AgentEventParticipantsPreviewResult::{Denied, NotFound, Preview};

pub fn agent_event_participants_preview(
    db: &Database,
    request: Value,
) -> AgentEventParticipantsPreviewResult {
    let result = (|| {
        let payload = parse_participants_payload(serde_json::from_value(request)?)?;
        db.with_read_transaction(|conn| preview_in_snapshot(conn, &payload))
    })();
    result.unwrap_or(Denied {
        reason: AgentEventWriteDenial::InvalidInput,
    })
}

fn parse_participants_payload(
    request: PreviewRequest,
) -> anyhow::Result<AgentEventParticipantsPayload> {
    let PreviewRequest {
        project_id,
        event_id,
        mut payload,
    } = request;
    let codex_entry_ids =
        serde_json::from_value(payload.remove("codexEntryIds").unwrap_or_default())?;
    let participant_roles =
        serde_json::from_value(payload.remove("participantRoles").unwrap_or_default())?;
    payload.remove("baseVersion");
    payload.remove("sessionId");
    anyhow::ensure!(payload.keys().all(|key| key == "surface"));
    // The delete probe parses the shared envelope without accepting update fields.
    let common = parse_effective_payload(&ProbeRequest {
        tool: Tool::DeleteEvent,
        project_id,
        event_id,
        payload,
    })?;
    Ok(AgentEventParticipantsPayload {
        project_id: common.project_id,
        event_id: common.event_id,
        session_id: common.session_id,
        base_version: common.base_version,
        surface: common.surface,
        codex_entry_ids,
        participant_roles,
    })
}

fn preview_in_snapshot(
    conn: &Connection,
    payload: &AgentEventParticipantsPayload,
) -> anyhow::Result<AgentEventParticipantsPreviewResult> {
    let project_id = &payload.project_id;
    let event_id = &payload.event_id;
    let Some((event_version, event_title)) = conn
        .query_row(
            "SELECT version, title FROM events WHERE id = ?1 AND project_id = ?2",
            params![event_id, project_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
    else {
        return Ok(NotFound);
    };

    validate_event_participants_references(conn, payload)?;
    let classification =
        match agent_field_access(conn, project_id, "event", event_id, "/participants", true)? {
            AgentFieldAccess::Unprotected => Allow,
            AgentFieldAccess::Human | AgentFieldAccess::Locked => Locked,
        };

    let hidden_sql = codex_entry_hidden_for_surface_sql(payload.surface.as_deref());
    let mut current = conn.prepare(&format!(
        "SELECT ep.codex_entry_id, c.name, ep.role, COALESCE(({hidden_sql}), 0)
         FROM event_participants ep
         LEFT JOIN codex_entries c ON c.id = ep.codex_entry_id AND c.project_id = ?2
         WHERE ep.event_id = ?1 ORDER BY ep.codex_entry_id"
    ))?;
    let before = current
        .query_map(params![event_id, project_id], |row| {
            Ok(AgentEventParticipantPreviewRow {
                codex_entry_id: row.get(0)?,
                name: row.get(1)?,
                role: row.get(2)?,
                hidden: row.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    let hidden = read_retained_hidden_event_participants(conn, payload)?;
    let requested_ids: HashSet<_> = payload.codex_entry_ids.iter().map(String::as_str).collect();
    let mut codex = conn.prepare(&format!(
        "SELECT c.name, ({hidden_sql}) FROM codex_entries c WHERE c.id = ?1 AND c.project_id = ?2"
    ))?;
    let after = final_event_participant_rows(payload, &hidden)
        .into_iter()
        .map(|(id, role)| {
            let (name, hidden) = codex.query_row(params![id, project_id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
            Ok(AgentEventParticipantPreviewAfterRow {
                participant: AgentEventParticipantPreviewRow {
                    codex_entry_id: id.to_owned(),
                    name,
                    role: role.map(str::to_owned),
                    hidden,
                },
                retained: !requested_ids.contains(id),
            })
        })
        .collect::<rusqlite::Result<_>>()?;

    Ok(Preview {
        classification,
        event_version,
        event_title,
        before,
        after,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_writes::{
        agent_event_set_participants_with_authority_impl, tests::renderer_agent_context,
    };
    use rusqlite::types::Value as SqlValue;
    use serde_json::json;

    fn fixture() -> Database {
        let db = crate::test_support::current_schema_memory().expect("schema");
        seed(
            &db,
            "INSERT INTO projects (id, title) VALUES ('p', 'Story'), ('other', 'Other');
             INSERT INTO events (id, project_id, title, version)
             VALUES ('ai', 'p', 'AI event', 7), ('human', 'p', 'Author event', 7),
                    ('locked', 'p', 'Locked event', 7), ('legacy', 'p', 'Legacy event', 7),
                    ('empty', 'p', 'Empty event', 7), ('foreign-event', 'other', 'Other event', 7);
             INSERT INTO codex_entries (id, project_id, name, context_mode)
             VALUES ('a-new', 'p', 'New', 'mentioned'), ('old', 'p', 'Old', 'mentioned'),
                    ('secret-a', 'p', 'Secret A', 'hidden'), ('secret-b', 'p', 'Secret B', 'hidden'),
                    ('foreign-codex', 'other', 'Other Codex', 'mentioned');
             INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
             VALUES ('old-phase', 'old', 'Hidden phase', 'hidden');
             INSERT INTO event_participants (event_id, codex_entry_id, role)
             SELECT id, 'secret-b', 'guard' FROM events WHERE id IN ('ai', 'human', 'locked', 'legacy')
             UNION ALL SELECT id, 'old', 'guest' FROM events WHERE id IN ('ai', 'human', 'locked', 'legacy')
             UNION ALL SELECT id, 'secret-a', 'witness' FROM events WHERE id IN ('ai', 'human', 'locked', 'legacy');
             INSERT INTO narrative_field_authority
                 (project_id, entity_kind, entity_id, field_path, owner_kind, explicit_lock, updated_at)
             VALUES ('p', 'event', 'ai', '/participants', 'ai', 0, 'fixture'),
                    ('p', 'event', 'human', '/participants', 'human', 0, 'fixture'),
                    ('p', 'event', 'locked', '/participants', 'ai', 1, 'fixture');",
        );
        db
    }

    fn seed(db: &Database, sql: &str) {
        db.with_conn(|conn| Ok(conn.execute_batch(sql)?))
            .expect("seed fixture");
    }

    fn state(db: &Database) -> [Vec<Vec<SqlValue>>; 5] {
        db.with_conn(|conn| {
            Ok([
                "events",
                "event_participants",
                "undo_journal",
                "change_events",
                "narrative_field_authority",
            ]
            .map(|table| {
                let mut stmt = conn
                    .prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))
                    .expect("prepare state snapshot");
                let column_count = stmt.column_count();
                stmt.query_map([], |row| {
                    (0..column_count).map(|column| row.get(column)).collect()
                })
                .expect("query state")
                .collect::<rusqlite::Result<_>>()
                .expect("read state")
            }))
        })
        .expect("snapshot state")
    }

    fn preview(db: &Database, request: Value) -> Value {
        let before = state(db);
        let result = serde_json::to_value(agent_event_participants_preview(db, request))
            .expect("wire result");
        assert_eq!(
            state(db),
            before,
            "preview must leave all tracked rows intact"
        );
        result
    }

    fn request(event: &str, payload: &Value) -> Value {
        json!({"projectId": "p", "eventId": event, "payload": payload})
    }

    fn writer_payload(
        event: &str,
        version: i64,
        mut payload: Value,
    ) -> AgentEventParticipantsPayload {
        payload["projectId"] = json!("p");
        payload["eventId"] = json!(event);
        payload["baseVersion"] = json!(version);
        payload["sessionId"] = json!("preview-test");
        serde_json::from_value(payload).expect("writer payload")
    }

    fn assert_writer_matches_preview(
        db: &Database,
        event: &str,
        payload: Value,
        classification: &str,
    ) -> Value {
        let result = preview(db, request(event, &payload));
        assert_eq!(result["status"], "preview", "{result}");
        assert_eq!(result["classification"], classification, "{result}");
        let version = result["eventVersion"].as_i64().expect("preview version");
        let written = agent_event_set_participants_with_authority_impl(
            db,
            writer_payload(event, version, payload),
            renderer_agent_context(
                &format!("{event}-{version}"),
                &format!("{event}-{version}:event"),
            ),
        );
        if classification == "locked" {
            let error = written.expect_err("locked preview must match a writer refusal");
            assert!(
                error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"),
                "{error:#}"
            );
        } else {
            assert_eq!(
                written.expect("allowed by interactive writer")["version"],
                version + 1
            );
            let stored = db
                .with_conn(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT codex_entry_id, role FROM event_participants
                     WHERE event_id = ?1 ORDER BY codex_entry_id",
                    )?;
                    let rows = stmt.query_map([event], |row| Ok((row.get(0)?, row.get(1)?)))?;
                    Ok(rows.collect::<rusqlite::Result<Vec<(String, Option<String>)>>>()?)
                })
                .expect("read stored participants");
            let mut planned: Vec<(String, Option<String>)> = result["after"]
                .as_array()
                .expect("preview after")
                .iter()
                .map(|row| {
                    (
                        serde_json::from_value(row["codexEntryId"].clone()).expect("id"),
                        serde_json::from_value(row["role"].clone()).expect("role"),
                    )
                })
                .collect();
            planned.sort_unstable();
            assert_eq!(
                stored, planned,
                "the stored set must equal the preview in both directions"
            );
        }
        result
    }

    fn row(id: &str, name: &str, role: Option<&str>, hidden: bool) -> Value {
        json!({"codexEntryId": id, "name": name, "role": role, "hidden": hidden})
    }

    fn after_row(mut row: Value, retained: bool) -> Value {
        row["retained"] = json!(retained);
        row
    }

    #[test]
    fn preview_matches_writer_for_order_duplicates_and_hidden_roles() {
        let db = fixture();
        let result = assert_writer_matches_preview(
            &db,
            "ai",
            json!({
                "codexEntryIds": ["secret-b", "a-new", "secret-b", "a-new"],
                "participantRoles": ["guide", null, "ignored", "also ignored"],
                "surface": "in-app-agent",
                "baseVersion": {"ignored": true},
                "sessionId": false,
            }),
            "allow",
        );
        assert_eq!(
            result,
            json!({
                "status": "preview",
                "classification": "allow",
                "eventVersion": 7,
                "eventTitle": "AI event",
                "before": [
                    row("old", "Old", Some("guest"), false),
                    row("secret-a", "Secret A", Some("witness"), true),
                    row("secret-b", "Secret B", Some("guard"), true),
                ],
                "after": [
                    after_row(row("secret-b", "Secret B", Some("guide"), true), false),
                    after_row(row("a-new", "New", None, false), false),
                    after_row(row("secret-a", "Secret A", Some("witness"), true), true),
                ],
            })
        );
    }

    #[test]
    fn preview_matches_writer_for_empty_and_roleless_requests() {
        let db = fixture();
        let empty = assert_writer_matches_preview(&db, "ai", json!({"codexEntryIds": []}), "allow");
        // 保持される hidden の並びは writer の SELECT（ORDER BY なし）に従うので、順序に頼らず比べる。
        let mut retained = empty["after"].as_array().unwrap().clone();
        retained.sort_by_key(|row| row["codexEntryId"].as_str().unwrap().to_owned());
        assert_eq!(
            Value::Array(retained),
            json!([
                after_row(row("secret-a", "Secret A", Some("witness"), true), true),
                after_row(row("secret-b", "Secret B", Some("guard"), true), true),
            ])
        );
        let roleless = assert_writer_matches_preview(
            &db,
            "ai",
            json!({"codexEntryIds": ["secret-a", "a-new"]}),
            "allow",
        );
        assert_eq!(
            roleless["after"],
            json!([
                after_row(row("secret-a", "Secret A", None, true), false),
                after_row(row("a-new", "New", None, false), false),
                after_row(row("secret-b", "Secret B", Some("guard"), true), true),
            ])
        );
    }

    #[test]
    fn preview_matches_writer_without_an_authority_row_or_hidden_participants() {
        let db = fixture();
        let no_change =
            assert_writer_matches_preview(&db, "empty", json!({"codexEntryIds": []}), "allow");
        assert_eq!(no_change["before"], json!([]));
        assert_eq!(no_change["after"], json!([]));
        let new = assert_writer_matches_preview(
            &db,
            "empty",
            json!({"codexEntryIds": ["a-new"], "surface": "in-app-agent"}),
            "allow",
        );
        assert_eq!(
            new["after"],
            json!([after_row(row("a-new", "New", None, false), false)])
        );
    }

    #[test]
    fn locked_plans_match_writer_refusal_and_preserve_all_rows() {
        let db = fixture();
        let payload = json!({"codexEntryIds": ["a-new", "secret-b"]});
        let allow = assert_writer_matches_preview(&db, "ai", payload.clone(), "allow");
        let before = state(&db);
        for event in ["human", "locked", "legacy"] {
            let locked = assert_writer_matches_preview(&db, event, payload.clone(), "locked");
            assert_eq!(locked["before"], allow["before"], "{event}");
            assert_eq!(locked["after"], allow["after"], "{event}");
            assert_eq!(state(&db), before, "refused write for {event}");
        }
    }

    #[test]
    fn not_found_and_invalid_writer_inputs_preserve_all_rows() {
        let db = fixture();
        let before = state(&db);
        for (event, payload, wire, error_text) in [
            (
                "missing-event",
                json!({"codexEntryIds": []}),
                json!({"status": "not-found"}),
                "not found",
            ),
            (
                "foreign-event",
                json!({"codexEntryIds": []}),
                json!({"status": "not-found"}),
                "not found",
            ),
            (
                "ai",
                json!({"codexEntryIds": ["old"], "participantRoles": []}),
                invalid_input(),
                "participantRoles must align",
            ),
            (
                "ai",
                json!({"codexEntryIds": ["foreign-codex"]}),
                invalid_input(),
                "not found",
            ),
            (
                "ai",
                json!({"codexEntryIds": ["missing-codex"]}),
                invalid_input(),
                "not found",
            ),
        ] {
            assert_eq!(preview(&db, request(event, &payload)), wire);
            let error = agent_event_set_participants_with_authority_impl(
                &db,
                writer_payload(event, 7, payload),
                renderer_agent_context("invalid", "invalid:event"),
            )
            .expect_err("invalid write");
            assert!(error.to_string().contains(error_text), "{error:#}");
            assert_eq!(state(&db), before);
        }
    }

    fn invalid_input() -> Value {
        json!({"status": "denied", "reason": "invalid-input"})
    }

    #[test]
    fn invalid_envelopes_and_database_errors_are_denied() {
        let db = fixture();
        for input in [
            json!({"projectId": "p", "eventId": "ai", "payload": {"codexEntryIds":[]}, "unknown": true}),
            json!({"projectId": " ", "eventId": "ai", "payload": {"codexEntryIds":[]}}),
            request("ai", &json!({"codexEntryIds": [], "unknown": true})),
            request("ai", &json!({"codexEntryIds": [], "projectId": "p"})),
            request("ai", &json!({"codexEntryIds": [], "surface": "mcp"})),
            request("ai", &json!({"codexEntryIds": [], "surface": "manual"})),
            request("ai", &json!({"codexEntryIds": [], "surface": "import"})),
            request(
                "ai",
                &json!({"codexEntryIds": [], "surface": "unknown-surface"}),
            ),
            request("ai", &json!({"participantRoles": []})),
            request("ai", &json!({"codexEntryIds": [false]})),
        ] {
            assert_eq!(preview(&db, input), invalid_input());
        }
        seed(
            &db,
            "ALTER TABLE codex_entries RENAME TO unavailable_codex_entries",
        );
        assert_eq!(
            preview(&db, request("ai", &json!({"codexEntryIds": []}))),
            invalid_input()
        );
    }

    #[test]
    fn shared_participant_helpers_keep_first_roles_and_retained_order() {
        let db = fixture();
        let payload = writer_payload(
            "ai",
            7,
            json!({"codexEntryIds": ["secret-b", "a-new", "secret-b"], "participantRoles": [null, "new", "later"]}),
        );
        db.with_conn(|conn| {
            validate_event_participants_references(conn, &payload)?;
            let hidden = read_retained_hidden_event_participants(conn, &payload)?;
            assert_eq!(
                final_event_participant_rows(&payload, &hidden),
                [
                    ("secret-b", None),
                    ("a-new", Some("new")),
                    ("secret-a", Some("witness"))
                ]
            );
            Ok(())
        })
        .expect("shared participant helpers");
    }
}
