//! Read-only planned event creation for the author's approval card.
use std::collections::HashSet;

use grimodex_core::chronicle_time::{
    validate_event_create_dates, ChronicleDateRange, ChronicleTimestamp,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::agent_event_write_probe::AgentEventWriteDenial;
use crate::agent_writes::{
    ensure_codex_referenceable, ensure_scene_in_project, normalize_event_create_range,
    resolve_event_create_defaults, validate_event_create_request, AgentEventCreatePayload,
};
use crate::Database;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewRequest {
    project_id: String,
    payload: PreviewPayload,
}

#[derive(Deserialize)]
struct PreviewPayload {
    #[serde(flatten)]
    writer: AgentEventCreatePayload,
    #[serde(flatten)]
    unknown: Map<String, Value>,
}

#[derive(Debug, Serialize)]
pub struct AgentEventCreatePlannedField {
    pub path: &'static str,
    pub after: Value,
}

#[derive(Debug, Serialize)]
pub struct AgentEventCreatePlannedState {
    pub fields: Vec<AgentEventCreatePlannedField>,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum AgentEventCreatePreviewResult {
    Preview {
        planned_state: AgentEventCreatePlannedState,
    },
    Denied {
        reason: AgentEventWriteDenial,
    },
}

use AgentEventCreatePreviewResult::{Denied, Preview};

pub fn agent_event_create_preview(db: &Database, request: Value) -> AgentEventCreatePreviewResult {
    let result = (|| {
        let request: PreviewRequest = serde_json::from_value(request)?;
        let payload = request.payload.writer;
        anyhow::ensure!(request.payload.unknown.is_empty());
        anyhow::ensure!(request.project_id == payload.project_id);
        anyhow::ensure!(matches!(
            payload.surface.as_deref(),
            None | Some("in-app-agent")
        ));
        db.with_read_transaction(|conn| preview_in_snapshot(conn, &payload))
    })();
    result.unwrap_or(Denied {
        reason: AgentEventWriteDenial::InvalidInput,
    })
}

fn preview_in_snapshot(
    conn: &Connection,
    payload: &AgentEventCreatePayload,
) -> anyhow::Result<AgentEventCreatePreviewResult> {
    validate_event_create_request(payload)?;
    let defaults = resolve_event_create_defaults(payload);
    validate_event_create_dates(
        payload.start_time,
        payload.start_minute,
        &defaults.start_granularity,
        payload.end_time,
        payload.end_minute,
        &defaults.end_granularity,
    )?;
    let (start, end) = normalize_event_create_range(ChronicleDateRange {
        start: ChronicleTimestamp {
            day: payload.start_time,
            minute: payload.start_minute,
            granularity: &defaults.start_granularity,
        },
        end: ChronicleTimestamp {
            day: payload.end_time,
            minute: payload.end_minute,
            granularity: &defaults.end_granularity,
        },
    })?;

    let project_id = &payload.project_id;
    let surface = payload.surface.as_deref();
    for codex_id in [&payload.primary_codex_id, &payload.location_codex_id]
        .into_iter()
        .flatten()
    {
        ensure_codex_referenceable(conn, project_id, codex_id, surface)?;
    }
    if let Some(scene_id) = &defaults.reveal_scene_id {
        ensure_scene_in_project(conn, project_id, scene_id)?;
    }
    // Check the project FK and enum values before planning an INSERT.
    let project_exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
        [project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(project_exists);
    anyhow::ensure!(matches!(
        defaults.precision.as_str(),
        "exact" | "approx" | "unknown"
    ));
    anyhow::ensure!(matches!(
        defaults.kind.as_str(),
        "generic" | "birth" | "death"
    ));
    for codex_id in &defaults.participants {
        ensure_codex_referenceable(conn, project_id, codex_id, surface)?;
    }
    for scene_id in &defaults.scene_ids {
        ensure_scene_in_project(conn, project_id, scene_id)?;
    }

    let fields = [
        ("/title", json!(defaults.title)),
        ("/note", json!(payload.note)),
        ("/kind", json!(defaults.kind)),
        ("/precision", json!(defaults.precision)),
        ("/startGranularity", json!(start.granularity)),
        ("/endGranularity", json!(end.granularity)),
        ("/startTime", json!(start.day)),
        ("/endTime", json!(end.day)),
        ("/startMinute", json!(start.minute)),
        ("/endMinute", json!(end.minute)),
        ("/primaryCodexId", json!(payload.primary_codex_id)),
        ("/locationCodexId", json!(payload.location_codex_id)),
        ("/revealSceneId", json!(defaults.reveal_scene_id)),
        (
            "/participantCodexIds",
            json!(first_occurrences(&defaults.participants)),
        ),
        ("/sceneIds", json!(first_occurrences(&defaults.scene_ids))),
    ]
    .into_iter()
    .map(|(path, after)| AgentEventCreatePlannedField { path, after })
    .collect();
    Ok(Preview {
        planned_state: AgentEventCreatePlannedState { fields },
    })
}

fn first_occurrences(ids: &[String]) -> Vec<&str> {
    let mut seen = HashSet::new();
    ids.iter()
        .map(String::as_str)
        .filter(|id| seen.insert(*id))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_writes::{
        agent_event_create_with_authority_impl, collect_event_snapshot,
        tests::renderer_agent_context,
    };
    use grimodex_core::chronicle_time::{ChronicleDateRangeError, CHRONICLE_EVENT_DATE_REQUIRED};
    use rusqlite::types::Value as SqlValue;

    fn fixture() -> Database {
        let db = crate::test_support::current_schema_memory().expect("schema");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p', 'Story'), ('other', 'Other');
                 INSERT INTO codex_entries (id, project_id, name)
                 VALUES ('c1', 'p', 'First'), ('c2', 'p', 'Second'), ('foreign-codex', 'other', 'Other');
                 INSERT INTO tree_nodes (id, project_id, node_type)
                 VALUES ('s1', 'p', 'scene'), ('s2', 'p', 'scene'),
                        ('folder', 'p', 'folder'), ('foreign-scene', 'other', 'scene');",
            )?;
            Ok(())
        })
        .expect("seed references");
        write(
            &db,
            payload(
                "fixture",
                json!({"participantCodexIds": ["c1"], "sceneIds": ["s1"]}),
            ),
        )
        .expect("seed event, associations and journal");
        db
    }

    fn payload(request_id: &str, overrides: Value) -> Value {
        let mut input = json!({
            "projectId": "p", "requestId": request_id, "sessionId": "preview-test", "startTime": 12,
        });
        input
            .as_object_mut()
            .unwrap()
            .extend(overrides.as_object().unwrap().clone());
        input
    }

    fn request(payload: &Value) -> Value {
        json!({ "projectId": payload["projectId"], "payload": payload })
    }

    fn state(db: &Database) -> [Vec<Vec<SqlValue>>; 5] {
        db.with_conn(|conn| {
            Ok([
                "events",
                "event_participants",
                "scene_events",
                "undo_journal",
                "change_events",
            ]
            .map(|table| {
                let mut stmt = conn
                    .prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))
                    .unwrap();
                let columns = stmt.column_count();
                stmt.query_map([], |row| (0..columns).map(|i| row.get(i)).collect())
                    .unwrap()
                    .collect::<rusqlite::Result<_>>()
                    .unwrap()
            }))
        })
        .unwrap()
    }

    fn preview(db: &Database, request: Value) -> Value {
        let before = state(db);
        let result = serde_json::to_value(agent_event_create_preview(db, request)).unwrap();
        assert_eq!(state(db), before);
        result
    }

    fn write(db: &Database, input: Value) -> anyhow::Result<Value> {
        let payload: AgentEventCreatePayload = serde_json::from_value(input)?;
        let context = renderer_agent_context(
            &payload.request_id,
            &format!("{}:event", payload.request_id),
        );
        agent_event_create_with_authority_impl(db, payload, Some(context))
    }

    fn assert_writer_matches_preview(
        input: Value,
        participants: &[&str],
        scenes: &[&str],
    ) -> Value {
        let db = fixture();
        db.with_conn(|conn| Ok(conn.pragma_update(None, "query_only", true)?))
            .unwrap();
        let result = preview(&db, request(&input));
        db.with_conn(|conn| Ok(conn.pragma_update(None, "query_only", false)?))
            .unwrap();
        let written = write(&db, input).expect("writer must accept the previewed request");
        let snapshot = db
            .with_conn(|conn| collect_event_snapshot(conn, written["entityId"].as_str().unwrap()))
            .unwrap();
        let mut expected = [
            "title",
            "note",
            "kind",
            "precision",
            "startGranularity",
            "endGranularity",
            "startTime",
            "endTime",
            "startMinute",
            "endMinute",
            "primaryCodexId",
            "locationCodexId",
            "revealSceneId",
        ]
        .map(|key| json!({"path": format!("/{key}"), "after": snapshot["eventData"][key]}))
        .to_vec();
        for (path, rows, key, ids) in [
            (
                "/participantCodexIds",
                "participants",
                "codexEntryId",
                participants,
            ),
            ("/sceneIds", "sceneLinks", "sceneId", scenes),
        ] {
            let stored: Vec<_> = snapshot[rows]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| &row[key])
                .collect();
            // Association tables store membership, while the card keeps the request's order.
            let mut sorted = ids.to_vec();
            sorted.sort_unstable();
            assert_eq!(json!(stored), json!(sorted), "stored membership for {path}");
            expected.push(json!({"path": path, "after": ids}));
        }
        assert_eq!(
            result,
            json!({"status": "preview", "plannedState": {"fields": expected}})
        );
        Value::Object(
            expected
                .into_iter()
                .map(|field| {
                    (
                        field["path"].as_str().unwrap().to_owned(),
                        field["after"].clone(),
                    )
                })
                .collect(),
        )
    }

    #[test]
    fn infers_time_and_preserves_first_occurrence_order() {
        let after = assert_writer_matches_preview(
            payload(
                "time",
                json!({
                    "surface": "in-app-agent", "title": "Arrival", "note": "At the gate",
                    "kind": "birth", "precision": "approx", "endTime": 13,
                    "startMinute": 42, "endMinute": 121, "secret": false,
                    "primaryCodexId": "c2", "locationCodexId": "c1", "revealSceneId": "s2",
                    "participantCodexIds": ["c2", "c1", "c2"], "sceneIds": ["s2", "s1", "s2"],
                }),
            ),
            &["c2", "c1"],
            &["s2", "s1"],
        );
        assert_eq!(after["/startGranularity"], "time");
        assert_eq!(after["/endGranularity"], "time");
        assert_eq!(after["/startMinute"], 42);
        assert_eq!(after["/endMinute"], 121);
        assert_eq!(after["/kind"], "birth");
        assert_eq!(after["/precision"], "approx");
        assert_eq!(after["/revealSceneId"], "s2");
    }

    #[test]
    fn infers_days_and_applies_missing_defaults() {
        let after = assert_writer_matches_preview(payload("day", json!({"endTime": 15})), &[], &[]);
        assert_eq!(after["/title"], "");
        assert_eq!(after["/note"], Value::Null);
        assert_eq!(after["/precision"], "exact");
        assert_eq!(after["/kind"], "generic");
        assert_eq!(after["/startGranularity"], "day");
        assert_eq!(after["/endGranularity"], "day");
        assert_eq!(after["/startTime"], 12);
        assert_eq!(after["/endTime"], 15);
    }

    #[test]
    fn undated_preview_matches_saved_event() {
        let after = assert_writer_matches_preview(
            payload(
                "undated",
                json!({"startTime": null, "startGranularity": "none", "endGranularity": "none"}),
            ),
            &[],
            &[],
        );
        assert_eq!(after["/startTime"], Value::Null);
        assert_eq!(after["/endTime"], Value::Null);
        assert_eq!(after["/startGranularity"], "none");
        assert_eq!(after["/endGranularity"], "none");
        assert_eq!(after["/precision"], "unknown");

        let explicit = assert_writer_matches_preview(
            payload("explicit", json!({"startTime": null, "precision": "exact"})),
            &[],
            &[],
        );
        assert_eq!(explicit["/precision"], "exact");
    }

    #[test]
    fn normalizes_coarse_minutes_and_none_endpoint() {
        let after = assert_writer_matches_preview(
            payload(
                "coarse",
                json!({
                    "startGranularity": "month", "startMinute": 42, "endGranularity": "day",
                    "endTime": 15, "endMinute": 121,
                }),
            ),
            &[],
            &[],
        );
        assert_eq!(after["/startMinute"], Value::Null);
        assert_eq!(after["/endMinute"], Value::Null);
        assert_eq!(after["/startTime"], 12);
        assert_eq!(after["/endTime"], 15);

        let after = assert_writer_matches_preview(
            payload(
                "none",
                json!({
                    "endGranularity": "none", "endTime": 11, "endMinute": 121, "revealSceneId": "",
                }),
            ),
            &[],
            &[],
        );
        assert_eq!(after["/endGranularity"], "none");
        assert_eq!(after["/endTime"], Value::Null);
        assert_eq!(after["/endMinute"], Value::Null);
        assert_eq!(after["/revealSceneId"], Value::Null);
    }

    #[test]
    fn writer_and_preview_reject_the_same_invalid_creates() {
        let db = fixture();
        for (overrides, message) in [
            (json!({"secret": true}), "secret is no longer supported"),
            (json!({"requestId": "  "}), "requestId must not be empty"),
            (
                json!({"startTime": null, "startGranularity": "day"}),
                CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                json!({"startGranularity": "none", "startMinute": 42}),
                CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                json!({"startTime": null, "endTime": 11}),
                CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                json!({"startTime": null, "startMinute": 0}),
                CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                json!({"startTime": null, "endMinute": 0}),
                CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                json!({"endGranularity": "none", "endMinute": 121}),
                CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (json!({"endTime": 11}), "must not precede start timestamp"),
            (
                json!({"startMinute": 1440}),
                "minute must be between 0 and 1439",
            ),
            (json!({"primaryCodexId": "foreign-codex"}), "foreign-codex"),
            (json!({"locationCodexId": "missing-codex"}), "missing-codex"),
            (
                json!({"participantCodexIds": ["c1", "foreign-codex"]}),
                "foreign-codex",
            ),
            (json!({"revealSceneId": "foreign-scene"}), "foreign-scene"),
            (json!({"sceneIds": ["folder"]}), "folder"),
            (
                json!({"sceneIds": ["s1", "missing-scene"]}),
                "missing-scene",
            ),
            (
                json!({"projectId": "missing-project"}),
                "FOREIGN KEY constraint failed",
            ),
            (
                // 開始側の不正な粒度は、正規化前に拒む。
                json!({"startGranularity": "week"}),
                CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                json!({"endTime": 13, "endGranularity": "week"}),
                "granularity 'week' is not supported",
            ),
            (json!({"precision": "invalid"}), "CHECK constraint failed"),
            (json!({"kind": "invalid"}), "CHECK constraint failed"),
        ] {
            let input = payload("denied", overrides);
            assert_eq!(
                preview(&db, request(&input)),
                json!({"status": "denied", "reason": "invalid-input"}),
                "{input}"
            );
            let before = state(&db);
            let error = write(&db, input.clone()).expect_err("writer must reject the input");
            assert!(error.to_string().contains(message), "{input}: {error:#}");
            assert_eq!(state(&db), before, "writer rolled back {input}");
        }
    }

    #[test]
    fn rejects_invalid_preview_envelopes_and_surfaces() {
        let db = fixture();
        let valid = payload("envelope", json!({}));
        for input in [
            json!({"projectId": "p", "payload": valid, "unknown": true}),
            json!({"projectId": "other", "payload": valid}),
            request(&payload("envelope", json!({"unknown": true}))),
            request(&payload("envelope", json!({"requestId": null}))),
            request(&payload("envelope", json!({"surface": "mcp"}))),
            request(&payload("envelope", json!({"surface": "manual"}))),
        ] {
            assert_eq!(
                preview(&db, input.clone()),
                json!({"status": "denied", "reason": "invalid-input"}),
                "{input}"
            );
        }
        let malformed = payload("envelope", json!({"requestId": null}));
        let before = state(&db);
        assert!(write(&db, malformed).is_err());
        assert_eq!(state(&db), before);
    }

    #[test]
    fn database_error_is_denied() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch("BEGIN")?;
            Ok(())
        })
        .unwrap();
        let result = preview(&db, request(&payload("nested-transaction", json!({}))));
        db.with_conn(|conn| {
            conn.execute_batch("ROLLBACK")?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            result,
            json!({"status": "denied", "reason": "invalid-input"})
        );
    }

    #[test]
    fn shared_request_validation_checks_secret_before_request_id() {
        let mut input = serde_json::from_value(payload("", json!({"secret": true}))).unwrap();
        assert_eq!(
            validate_event_create_request(&input)
                .unwrap_err()
                .to_string(),
            "secret is no longer supported: events cannot be hidden from the AI"
        );
        input.secret = Some(false);
        assert_eq!(
            validate_event_create_request(&input)
                .unwrap_err()
                .to_string(),
            "requestId must not be empty"
        );
    }

    #[test]
    fn shared_defaults_resolve_create_granularities_and_reveal() {
        let input = serde_json::from_value(payload(
            "defaults",
            json!({"startMinute": 1, "revealSceneId": ""}),
        ))
        .unwrap();
        let defaults = resolve_event_create_defaults(&input);
        assert_eq!(defaults.title, "");
        assert_eq!(defaults.precision, "exact");
        assert_eq!(defaults.kind, "generic");
        assert_eq!(defaults.start_granularity, "time");
        assert_eq!(defaults.end_granularity, "none");
        assert_eq!(defaults.reveal_scene_id, None);
    }

    #[test]
    fn shared_range_normalizes_before_validating() {
        let start = ChronicleTimestamp {
            day: Some(12),
            minute: Some(90),
            granularity: "month",
        };
        let end = ChronicleTimestamp {
            day: Some(11),
            minute: Some(121),
            granularity: "none",
        };
        let (canonical_start, canonical_end) =
            normalize_event_create_range(ChronicleDateRange { start, end }).unwrap();
        assert_eq!(
            canonical_start,
            ChronicleTimestamp {
                minute: None,
                ..start
            }
        );
        assert_eq!(
            canonical_end,
            ChronicleTimestamp {
                day: None,
                minute: None,
                ..end
            }
        );
        assert_eq!(
            normalize_event_create_range(ChronicleDateRange { start: end, end }).unwrap(),
            (canonical_end, canonical_end)
        );

        let error = normalize_event_create_range(ChronicleDateRange {
            start,
            end: ChronicleTimestamp {
                granularity: "time",
                ..end
            },
        })
        .unwrap_err();
        assert!(matches!(
            error.downcast_ref(),
            Some(ChronicleDateRangeError::EndBeforeStart { .. })
        ));
    }
}
