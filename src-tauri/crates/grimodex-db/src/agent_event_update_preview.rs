//! Read-only planned event updates for the author's approval card.
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::agent_event_write_probe::{
    event_snapshot_fingerprint, event_write_approval_fields, parse_effective_payload,
    AgentEventWriteDenial, AgentEventWriteProbeField, ProbeRequest, Tool,
};
use crate::agent_writes::{
    collect_event_snapshot_optional, derive_event_update_preview, AgentEventUpdatePayload,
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
pub enum AgentEventUpdatePreviewClassification {
    /// 承認なしで書ける（approval_fields が空）。
    Allow,
    /// approval_fields が非空。将来、人の承認（humanApproval）を付ければ書ける。
    NeedsApproval,
    /// probe の Denied{Locked}（event_write_approval_fields が None）と同じ判定。
    /// 承認しても書込みは拒否される。
    Locked,
}

#[derive(Debug, Serialize)]
pub struct AgentEventUpdatePlannedState {
    pub fields: Vec<AgentEventUpdatePlannedField>,
}

#[derive(Debug, Serialize)]
pub struct AgentEventUpdatePlannedField {
    pub path: String,
    pub before: Value,
    pub after: Value,
    pub derived: bool,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum AgentEventUpdatePreviewResult {
    Preview {
        classification: AgentEventUpdatePreviewClassification,
        #[serde(skip_serializing_if = "Option::is_none")]
        update_approval_enabled: Option<bool>,
        approval_fields: Vec<AgentEventWriteProbeField>,
        touched_fields: Vec<AgentEventWriteProbeField>,
        event_version: i64,
        event_fingerprint: String,
        /// The stored title, for the card's target label (the plan only lists changed fields).
        event_title: Option<String>,
        planned_state: AgentEventUpdatePlannedState,
    },
    NoChange,
    NotFound,
    Denied {
        reason: AgentEventWriteDenial,
    },
}

use AgentEventUpdatePreviewClassification::{Allow, Locked, NeedsApproval};
use AgentEventUpdatePreviewResult::{Denied, NoChange, NotFound, Preview};

pub fn agent_event_update_preview(db: &Database, request: Value) -> AgentEventUpdatePreviewResult {
    agent_event_update_preview_gated(
        db,
        request,
        crate::agent_writes::AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED,
    )
}

fn agent_event_update_preview_gated(
    db: &Database,
    request: Value,
    approval_enabled: bool,
) -> AgentEventUpdatePreviewResult {
    let result = (|| {
        let request: PreviewRequest = serde_json::from_value(request)?;
        let request = ProbeRequest {
            tool: Tool::UpdateEvent,
            project_id: request.project_id,
            event_id: request.event_id,
            payload: request.payload,
        };
        let patch = parse_effective_payload(&request)?;
        db.with_read_transaction(|conn| {
            preview_in_snapshot(conn, &request, &patch, approval_enabled)
        })
    })();
    result.unwrap_or(Denied {
        reason: AgentEventWriteDenial::InvalidInput,
    })
}

fn preview_in_snapshot(
    conn: &Connection,
    request: &ProbeRequest,
    patch: &AgentEventUpdatePayload,
    approval_enabled: bool,
) -> anyhow::Result<AgentEventUpdatePreviewResult> {
    let project_id = &request.project_id;
    let event_id = &request.event_id;
    let Some(snapshot) = collect_event_snapshot_optional(conn, project_id, event_id)? else {
        return Ok(NotFound);
    };
    let event = &snapshot["eventData"];
    let derived = derive_event_update_preview(conn, patch, event)?;
    if derived.planned.is_empty() {
        return Ok(NoChange);
    }

    let touched_fields: Vec<_> = derived
        .authority_changes
        .into_iter()
        .map(|(path, _)| AgentEventWriteProbeField {
            event_id: event_id.clone(),
            path,
        })
        .collect();
    let (classification, approval_fields) =
        match event_write_approval_fields(conn, project_id, event_id, &touched_fields, true)? {
            Some((fields, _)) if fields.is_empty() => (Allow, fields),
            Some((fields, _)) => (NeedsApproval, fields),
            None => (Locked, Vec::new()),
        };
    let fields = derived
        .planned
        .into_iter()
        .map(|(path, after)| {
            let key = &path[1..];
            let requested = match (key, request.payload.get(key)) {
                (
                    "primaryCodexId" | "laneGroup" | "locationCodexId" | "revealSceneId",
                    Some(Value::String(value)),
                ) if value.is_empty() => Some(&Value::Null),
                // JSON null deserializes to None, so the writer ignores it like an absent key.
                (_, Some(Value::Null)) => None,
                (_, value) => value,
            };
            // Repair fields are system-owned even when the payload explicitly sends null.
            let derived =
                requested != Some(&after) || !touched_fields.iter().any(|field| field.path == path);
            AgentEventUpdatePlannedField {
                before: event[key].clone(),
                path,
                after,
                derived,
            }
        })
        .collect();
    Ok(Preview {
        update_approval_enabled: (approval_enabled && classification == NeedsApproval)
            .then_some(true),
        classification,
        approval_fields,
        touched_fields,
        event_version: serde_json::from_value(event["version"].clone())?,
        event_fingerprint: event_snapshot_fingerprint(&snapshot)?,
        event_title: event["title"].as_str().map(str::to_owned),
        planned_state: AgentEventUpdatePlannedState { fields },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_writes::{
        collect_event_snapshot,
        tests::{event_update_state, write_event_update_for_preview_test},
        AgentEventUpdateApproval, EVENT_AUTHORITY_FIELDS,
    };
    use rusqlite::params;
    use serde_json::json;

    fn fixture() -> Database {
        let db = crate::test_support::current_schema_memory().expect("schema");
        seed(
            &db,
            "INSERT INTO projects (id, title) VALUES ('p', 'Story'), ('other', 'Other');
             INSERT INTO events (id, project_id, title, note, start_time, start_granularity, version)
             VALUES ('author', 'p', 'Departure', 'Original note', 10, 'day', 7),
                    ('ai', 'p', 'AI event', NULL, 10, 'day', 3),
                    ('legacy', 'p', 'Undated', NULL, NULL, 'none', 1);
             INSERT INTO narrative_field_authority
                 (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
             VALUES ('p', 'event', 'author', '/note', 'ai', 'fixture'),
                    ('p', 'event', 'legacy', '/precision', 'human', 'fixture');
             INSERT INTO codex_entries (id, project_id, name, context_mode)
             VALUES ('local', 'p', 'Local', 'mentioned'),
                    ('hidden', 'p', 'Hidden', 'hidden'),
                    ('foreign', 'other', 'Foreign', 'mentioned');
             INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
             VALUES ('scene', 'p', 'scene', 'Scene', 'a0');",
        );
        db.with_conn(|conn| {
            for path in EVENT_AUTHORITY_FIELDS {
                conn.execute(
                    "INSERT INTO narrative_field_authority
                         (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
                     VALUES ('p', 'event', 'ai', ?1, 'ai', 'fixture')",
                    params![path],
                )?;
            }
            Ok(())
        })
        .expect("seed AI ownership");
        db
    }

    fn seed(db: &Database, sql: &str) {
        db.with_conn(|conn| Ok(conn.execute_batch(sql)?))
            .expect("seed fixture");
    }

    fn preview(db: &Database, event: &str, payload: &Value) -> Value {
        wire_preview(
            db,
            json!({"projectId": "p", "eventId": event, "payload": payload}),
        )
    }

    fn wire_preview(db: &Database, request: Value) -> Value {
        serde_json::to_value(agent_event_update_preview(db, request)).expect("wire result")
    }

    fn writer_payload(event: &str, version: i64, mut payload: Value) -> AgentEventUpdatePayload {
        payload["projectId"] = json!("p");
        payload["eventId"] = json!(event);
        payload["baseVersion"] = json!(version);
        payload["sessionId"] = json!("preview-test");
        serde_json::from_value(payload).expect("writer payload")
    }

    fn approval(event: &str, preview: &Value) -> AgentEventUpdateApproval {
        serde_json::from_value(json!({
            "approvalId": "preview-test-approval",
            "operation": "event.update",
            "projectId": "p",
            "eventId": event,
            "approvedPaths": preview["approvalFields"],
            "eventVersion": preview["eventVersion"],
            "eventFingerprint": preview["eventFingerprint"],
            "toolCallId": "preview-test:tool",
            "approvedAt": 42,
        }))
        .expect("approval from preview")
    }

    fn fixed_previews(approval_enabled: bool) -> [AgentEventUpdatePreviewResult; 3] {
        let db = fixture();
        seed(
            &db,
            "UPDATE events SET created_at='2026-01-01 00:00:00', updated_at='2026-01-01 00:00:00'",
        );
        seed(
            &db,
            "UPDATE narrative_field_authority SET explicit_lock = 1
             WHERE entity_id = 'author' AND field_path = '/note'",
        );
        [
            ("ai", json!({"title": "New"})),
            ("author", json!({"title": "New"})),
            ("author", json!({"note": "New"})),
        ]
        .map(|(event, patch)| {
            agent_event_update_preview_gated(
                &db,
                json!({"projectId": "p", "eventId": event, "payload": patch}),
                approval_enabled,
            )
        })
    }

    #[test]
    fn update_approval_item_is_added_only_for_needs_approval_when_gate_is_open() {
        for (result, classification) in fixed_previews(true)
            .into_iter()
            .zip(["allow", "needs-approval", "locked"])
        {
            let wire = serde_json::to_value(result).expect("preview");
            assert_eq!(wire["classification"], classification);
            assert_eq!(
                wire.get("updateApprovalEnabled"),
                (classification == "needs-approval").then_some(&Value::Bool(true))
            );
        }
    }

    #[test]
    fn update_approval_item_is_absent_when_gate_is_closed() {
        let expected = [
            r#"{"status":"preview","classification":"allow","approvalFields":[],"touchedFields":[{"eventId":"ai","path":"/title"}],"eventVersion":3,"eventFingerprint":"sha256:55367fe6f8bab982631889e4375d4b29414c34632231a5eb6fc7004a95863fd2","eventTitle":"AI event","plannedState":{"fields":[{"path":"/title","before":"AI event","after":"New","derived":false}]}}"#,
            r#"{"status":"preview","classification":"needs-approval","approvalFields":[{"eventId":"author","path":"/title"}],"touchedFields":[{"eventId":"author","path":"/title"}],"eventVersion":7,"eventFingerprint":"sha256:314027368e34f511e55a17aed8e20c1d76fb32d215674ba6a1fe5bae8ad1207f","eventTitle":"Departure","plannedState":{"fields":[{"path":"/title","before":"Departure","after":"New","derived":false}]}}"#,
            r#"{"status":"preview","classification":"locked","approvalFields":[],"touchedFields":[{"eventId":"author","path":"/note"}],"eventVersion":7,"eventFingerprint":"sha256:314027368e34f511e55a17aed8e20c1d76fb32d215674ba6a1fe5bae8ad1207f","eventTitle":"Departure","plannedState":{"fields":[{"path":"/note","before":"Original note","after":"New","derived":false}]}}"#,
        ];
        for (result, wire) in fixed_previews(false).into_iter().zip(expected) {
            assert_eq!(serde_json::to_string(&result).expect("preview"), wire);
        }
    }

    #[test]
    fn update_approval_item_and_write_gate_read_the_same_constant() {
        use crate::agent_writes::{
            agent_event_update_with_authority_impl, agent_event_update_with_request_impl,
            tests::renderer_agent_context, AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED,
        };

        let db = fixture();
        let before = event_update_state(&db, "author");
        let patch = json!({"title": "New"});
        let result = preview(&db, "author", &patch);
        assert_eq!(result["classification"], "needs-approval");
        let mut payload = writer_payload("author", 7, patch);
        payload.human_approval = Some(approval("author", &result));
        let closed = "event update approval is closed";
        let internal = agent_event_update_with_request_impl(&db, payload.clone(), None, None)
            .expect_err("approval requires an interactive context");
        assert_eq!(event_update_state(&db, "author"), before);
        let write = agent_event_update_with_authority_impl(
            &db,
            payload.clone(),
            renderer_agent_context("preview-test", "preview-test:event"),
        );
        if AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED {
            assert_eq!(result["updateApprovalEnabled"], true);
            assert!(!internal.to_string().contains(closed));
            write.expect("interactive approval accepted");
        } else {
            assert!(result.get("updateApprovalEnabled").is_none());
            assert!(internal.to_string().contains(closed));
            assert!(write.expect_err("closed gate").to_string().contains(closed));
            assert_eq!(event_update_state(&db, "author"), before);
            let denied =
                write_event_update_for_preview_test(&db, payload.clone(), "preview-test", false)
                    .expect_err("closed gate");
            assert!(denied.to_string().contains(closed));
            assert_eq!(event_update_state(&db, "author"), before);
            write_event_update_for_preview_test(&db, payload, "preview-test", true)
                .expect("interactive approval accepted");
        }
    }

    #[test]
    fn open_gate_refuses_author_title_update_without_human_approval() {
        let db = fixture();
        let before = event_update_state(&db, "author");
        let payload = writer_payload("author", 7, json!({"title": "New"}));
        let error = write_event_update_for_preview_test(&db, payload, "preview-test", true)
            .expect_err("the author's title needs a human approval");
        assert!(
            error
                .to_string()
                .contains("NEX_FIELD_AUTHORITY_DENIED: event update touches a human-owned field"),
            "{error}"
        );
        assert_eq!(event_update_state(&db, "author"), before);
    }

    fn mixed_update() -> (Database, AgentEventUpdatePayload, AgentEventUpdateApproval) {
        let db = fixture();
        seed(
            &db,
            "UPDATE narrative_field_authority SET owner_kind = 'human'
             WHERE entity_id = 'ai' AND field_path = '/title'",
        );
        let before = event_update_state(&db, "ai");
        let patch = json!({"title": "New title", "note": "New note", "baseVersion": 3});
        let result = agent_event_update_preview_gated(
            &db,
            json!({"projectId": "p", "eventId": "ai", "payload": patch}),
            true,
        );
        let preview = serde_json::to_value(result).expect("preview");
        assert_eq!(preview["updateApprovalEnabled"], true);
        assert_eq!(preview["approvalFields"], fields_for("ai", &["/title"]));
        assert_eq!(event_update_state(&db, "ai"), before);
        (db, writer_payload("ai", 3, patch), approval("ai", &preview))
    }

    #[test]
    fn open_gate_mixed_update_changes_neither_field_nor_version_without_approval() {
        let (db, mut payload, approved) = mixed_update();
        let before = event_update_state(&db, "ai");
        let error = write_event_update_for_preview_test(&db, payload.clone(), "preview-test", true)
            .expect_err("the author's title requires approval");
        assert!(error.to_string().contains("touches a human-owned field"));
        assert_eq!(event_update_state(&db, "ai"), before);

        payload.human_approval = Some(approved);
        write_event_update_for_preview_test(&db, payload, "preview-test", true)
            .expect("approve both changes together");
        let after = event_update_state(&db, "ai").0;
        assert_eq!(after["eventData"]["title"], "New title");
        assert_eq!(after["eventData"]["note"], "New note");
        assert_eq!(after["eventData"]["version"], 4);
    }

    #[test]
    fn open_gate_mixed_update_preserves_author_edits_after_approval() {
        for edit in [
            "UPDATE events SET title = 'Edited', version = version + 1 WHERE id = 'ai'",
            "UPDATE events SET title = 'Edited' WHERE id = 'ai'",
        ] {
            let (db, mut payload, approved) = mixed_update();
            payload.human_approval = Some(approved);
            seed(&db, edit);
            let edited = event_update_state(&db, "ai");
            let error = write_event_update_for_preview_test(&db, payload, "preview-test", true)
                .expect_err("approval predates the author's edit");
            assert!(error.to_string().contains("NEX_APPROVAL_STALE"), "{error}");
            assert_eq!(event_update_state(&db, "ai"), edited);
        }
    }

    fn fields_for(event: &str, paths: &[&str]) -> Value {
        json!(paths
            .iter()
            .map(|path| json!({"eventId": event, "path": path}))
            .collect::<Vec<_>>())
    }

    fn assert_writer_matches_preview(
        db: &Database,
        event: &str,
        patch: Value,
        required_paths: &[&str],
        expected_plan: &[(&str, bool)],
    ) -> Value {
        let before = event_update_state(db, event);
        let result = preview(db, event, &patch);
        assert_eq!(event_update_state(db, event), before, "preview of {patch}");

        let version = before.0["eventData"]["version"].as_i64().unwrap();
        let needs_approval = !required_paths.is_empty();
        assert_eq!(result["status"], "preview", "{patch}: {result}");
        assert_eq!(
            result["classification"],
            if needs_approval {
                "needs-approval"
            } else {
                "allow"
            },
            "{patch}"
        );
        assert_eq!(result["eventVersion"], version);
        assert_eq!(result["eventTitle"], before.0["eventData"]["title"]);
        assert_eq!(
            result["eventFingerprint"],
            event_snapshot_fingerprint(&before.0).expect("snapshot fingerprint")
        );
        assert_eq!(result["approvalFields"], fields_for(event, required_paths));

        let planned = result["plannedState"]["fields"].as_array().unwrap();
        let paths_and_flags: Vec<_> = planned
            .iter()
            .map(|field| {
                (
                    field["path"].as_str().unwrap(),
                    field["derived"].as_bool().unwrap(),
                )
            })
            .collect();
        assert_eq!(paths_and_flags, expected_plan, "{patch}");

        let mut payload = writer_payload(event, version, patch);
        if needs_approval {
            let approved = approval(event, &result);
            let mut incomplete = approved.clone();
            incomplete.approved_paths.pop().expect("required path");
            let mut excessive = approved.clone();
            let unrelated = AgentEventWriteProbeField {
                event_id: event.into(),
                path: "/participants".into(),
            };
            assert!(!result["touchedFields"]
                .as_array()
                .unwrap()
                .contains(&serde_json::to_value(&unrelated).unwrap()));
            excessive.approved_paths.push(unrelated);
            for invalid in [incomplete, excessive] {
                payload.human_approval = Some(invalid);
                let error =
                    write_event_update_for_preview_test(db, payload.clone(), "preview-test", true)
                        .expect_err("writer must reject incomplete and excessive approvals");
                assert!(
                    error
                        .to_string()
                        .contains("does not cover the required fields"),
                    "{error}"
                );
                assert_eq!(event_update_state(db, event), before);
            }
            payload.human_approval = Some(approved);
        }
        write_event_update_for_preview_test(db, payload, "preview-test", true)
            .expect("real interactive writer accepts the preview's update");
        let audit = db
            .with_conn(|conn| {
                let payload: String = conn.query_row(
                    "SELECT payload FROM change_events WHERE event_uid = 'preview-test:event'",
                    [],
                    |row| row.get(0),
                )?;
                Ok(serde_json::from_str::<Value>(&payload)?)
            })
            .expect("audit after write");
        let evidence = audit["authorityEvidence"]
            .as_object()
            .expect("authority evidence");
        if needs_approval {
            assert_eq!(
                evidence.get("humanApproval"),
                Some(&json!({
                    "approvalId": "preview-test-approval",
                    "approvedPaths": result["approvalFields"],
                    "approvedAt": 42,
                    "eventFingerprint": result["eventFingerprint"],
                    "eventVersion": version,
                }))
            );
        } else {
            assert!(!evidence.contains_key("humanApproval"), "{audit}");
        }
        let after = db
            .with_conn(|conn| collect_event_snapshot(conn, event))
            .expect("snapshot after write");
        let before = before.0["eventData"].as_object().unwrap();
        let after = after["eventData"].as_object().unwrap();
        // The plan excludes only the writer bookkeeping columns version and updatedAt.
        // The snapshot omits NULL columns, so a key missing on either side counts as null.
        let value_of = |map: &serde_json::Map<String, Value>, key: &str| {
            map.get(key).cloned().unwrap_or(Value::Null)
        };
        let keys: std::collections::BTreeSet<&String> = before.keys().chain(after.keys()).collect();
        let changed_keys: Vec<&String> = keys
            .into_iter()
            .filter(|key| {
                !matches!(key.as_str(), "version" | "updatedAt")
                    && value_of(before, key) != value_of(after, key)
            })
            .collect();
        assert_eq!(
            planned.len(),
            changed_keys.len(),
            "changed keys: {changed_keys:?}, planned: {planned:?}"
        );
        for field in planned {
            let key = &field["path"].as_str().unwrap()[1..];
            assert_eq!(field["before"], value_of(before, key), "{key}");
            assert_eq!(field["after"], value_of(after, key), "{key}");
            assert_ne!(value_of(before, key), value_of(after, key), "{key}");
        }
        result
    }

    #[test]
    fn plans_human_ai_and_mixed_updates() {
        let db = fixture();
        let result = assert_writer_matches_preview(
            &db,
            "author",
            json!({"title": "Setting out"}),
            &["/title"],
            &[("/title", false)],
        );
        assert_eq!(result["touchedFields"], fields_for("author", &["/title"]));
        assert_eq!(
            result["plannedState"],
            json!({"fields": [
                {"path": "/title", "before": "Departure", "after": "Setting out", "derived": false}
            ]})
        );

        let result = assert_writer_matches_preview(
            &fixture(),
            "ai",
            json!({"title": "AI edit", "surface": "in-app-agent"}),
            &[],
            &[("/title", false)],
        );
        assert_eq!(result["touchedFields"], fields_for("ai", &["/title"]));

        let result = assert_writer_matches_preview(
            &fixture(),
            "author",
            json!({"title": "Setting out", "note": "AI note", "revealSceneId": "scene"}),
            &["/title", "/revealSceneId"],
            &[
                ("/title", false),
                ("/note", false),
                ("/revealSceneId", false),
            ],
        );
        assert_eq!(
            result["touchedFields"],
            fields_for("author", &["/title", "/note", "/revealSceneId"])
        );
    }

    #[test]
    fn locked_plan_cannot_be_approved() {
        let db = fixture();
        seed(
            &db,
            "UPDATE narrative_field_authority SET explicit_lock = 1
                   WHERE entity_id = 'author' AND field_path = '/note'",
        );
        let before = event_update_state(&db, "author");
        let patch = json!({"title": "Setting out", "note": "Locked edit"});
        let result = preview(&db, "author", &patch);
        assert_eq!(result["status"], "preview");
        assert_eq!(result["classification"], "locked");
        assert_eq!(result["approvalFields"], json!([]));
        assert_eq!(
            result["touchedFields"],
            fields_for("author", &["/title", "/note"])
        );
        assert_eq!(
            result["plannedState"]["fields"],
            json!([
                {"path": "/title", "before": "Departure", "after": "Setting out", "derived": false},
                {"path": "/note", "before": "Original note", "after": "Locked edit", "derived": false}
            ])
        );
        assert_eq!(event_update_state(&db, "author"), before);

        let mut approval = approval("author", &result);
        approval.approved_paths = serde_json::from_value(result["touchedFields"].clone()).unwrap();
        let mut payload = writer_payload("author", approval.event_version, patch);
        payload.human_approval = Some(approval);
        let error = write_event_update_for_preview_test(&db, payload, "preview-test", true)
            .expect_err("approval cannot override an explicit lock");
        assert!(
            error.to_string().contains("touches a locked field"),
            "{error}"
        );
        assert_eq!(event_update_state(&db, "author"), before);
    }

    #[test]
    fn no_change_not_found_and_invalid_requests_do_not_write() {
        let db = fixture();
        let state = || ["author", "ai", "legacy"].map(|event| event_update_state(&db, event));
        let before = state();
        for (event, patch) in [
            ("author", json!({"title": "Departure"})),
            ("legacy", json!({})),
            ("legacy", json!({"title": "Undated", "startTime": null})),
        ] {
            assert_eq!(preview(&db, event, &patch), json!({"status": "no-change"}));
            let version = event_update_state(&db, event).0["eventData"]["version"]
                .as_i64()
                .unwrap();
            let error = write_event_update_for_preview_test(
                &db,
                writer_payload(event, version, patch),
                "preview-test",
                false,
            )
            .expect_err("the real writer rejects a no-op");
            assert!(
                error.to_string().contains("NEX_EVENT_UPDATE_NO_CHANGE"),
                "{error}"
            );
            assert_eq!(state(), before);
        }
        assert_eq!(
            preview(&db, "missing", &json!({"title": "After"})),
            json!({"status": "not-found"})
        );
        assert_eq!(
            wire_preview(
                &db,
                json!({"projectId": "other", "eventId": "author", "payload": {}})
            ),
            json!({"status": "not-found"})
        );

        let denied = json!({"status": "denied", "reason": "invalid-input"});
        for patch in [
            json!({"participants": []}),
            json!({"sceneIds": []}),
            json!({"relations": []}),
            json!({"unknown": 1}),
            json!({"surface": "mcp"}),
            json!({"secret": true}),
            json!({"secret": false}),
            json!({"projectId": "other"}),
            json!({"eventId": "ai"}),
        ] {
            assert_eq!(preview(&db, "author", &patch), denied, "{patch}");
        }
        for request in [
            json!({"projectId": "p", "eventId": "author", "payload": {}, "tool": "update_event"}),
            json!({"projectId": "p", "eventId": "author", "payload": []}),
            json!({"projectId": "", "eventId": "author", "payload": {}}),
        ] {
            assert_eq!(wire_preview(&db, request.clone()), denied, "{request}");
        }
        assert_eq!(state(), before);
    }

    #[test]
    fn date_origin_row_is_planned_only_when_the_mark_changes() {
        // A title-only edit leaves the date mark alone, so no date-origin row is planned.
        let db = fixture();
        assert_writer_matches_preview(
            &db,
            "author",
            json!({"title": "Renamed"}),
            &["/title"],
            &[("/title", false)],
        );

        // Clearing the date of an app-provisional date removes the mark; the row shows the cleared value.
        let db = fixture();
        seed(
            &db,
            "UPDATE events SET date_origin = 'app-provisional' WHERE id = 'author'",
        );
        let result = assert_writer_matches_preview(
            &db,
            "author",
            json!({"startTime": 40}),
            &["/startTime"],
            &[
                ("/startTime", false),
                ("/dateOrigin", true),
            ],
        );
        let fields = &result["plannedState"]["fields"];
        assert_eq!(fields[1]["before"], "app-provisional");
        assert!(fields[1]["after"].is_null());
    }

    #[test]
    fn previews_date_inference_clearing_and_preserved_minutes() {
        let db = fixture();
        seed(
            &db,
            "UPDATE events SET start_time = NULL, start_granularity = 'none' WHERE id = 'author'",
        );
        let result = assert_writer_matches_preview(
            &db,
            "author",
            json!({"startTime": 12}),
            &["/startGranularity"],
            &[("/startTime", false), ("/startGranularity", true)],
        );
        assert_eq!(result["plannedState"]["fields"][1]["after"], "day");
        assert_eq!(
            result["touchedFields"],
            fields_for("author", &["/startTime", "/startGranularity"])
        );

        let db = fixture();
        seed(
            &db,
            "UPDATE events SET end_time = 15, end_minute = 30 WHERE id = 'author'",
        );
        let paths = ["/startTime", "/endTime", "/endMinute"];
        let result = assert_writer_matches_preview(
            &db,
            "author",
            json!({"startTime": 11}),
            &paths,
            &[
                ("/startTime", false),
                ("/endTime", true),
                ("/endMinute", true),
            ],
        );
        assert_eq!(result["touchedFields"], fields_for("author", &paths));
        assert!(result["plannedState"]["fields"][1]["after"].is_null());
        assert!(result["plannedState"]["fields"][2]["after"].is_null());

        // An explicit JSON null is ignored by the writer, so the cleared end side stays derived.
        let db = fixture();
        seed(
            &db,
            "UPDATE events SET end_time = 15, end_minute = 30 WHERE id = 'author'",
        );
        assert_writer_matches_preview(
            &db,
            "author",
            json!({"startTime": 11, "endTime": null, "endMinute": null}),
            &paths,
            &[
                ("/startTime", false),
                ("/endTime", true),
                ("/endMinute", true),
            ],
        );

        let db = fixture();
        seed(
            &db,
            "UPDATE events SET end_time = 15, end_minute = 30, end_granularity = 'time'
                   WHERE id = 'author'",
        );
        let paths = ["/endTime", "/endMinute", "/endGranularity"];
        let result = assert_writer_matches_preview(
            &db,
            "author",
            json!({"endGranularity": "none"}),
            &paths,
            &[
                ("/endTime", true),
                ("/endMinute", true),
                ("/endGranularity", false),
            ],
        );
        assert_eq!(result["touchedFields"], fields_for("author", &paths));

        let db = fixture();
        seed(
            &db,
            "UPDATE events SET start_minute = 30, end_minute = 40, end_time = 15,
                       end_granularity = 'day' WHERE id = 'author'",
        );
        assert_writer_matches_preview(
            &db,
            "author",
            json!({"startTime": 10, "title": "New title"}),
            &["/title"],
            &[("/title", false)],
        );
    }

    #[test]
    fn includes_granularity_and_provisional_repairs_without_authority_paths() {
        let db = fixture();
        seed(
            &db,
            "UPDATE events SET start_minute = 30, start_granularity = 'none' WHERE id = 'author'",
        );
        let result = assert_writer_matches_preview(
            &db,
            "author",
            json!({"title": "New title"}),
            &["/title"],
            &[
                ("/title", false),
                ("/startGranularity", true),
            ],
        );
        assert_eq!(result["touchedFields"], fields_for("author", &["/title"]));
        assert_eq!(result["plannedState"]["fields"][1]["after"], "time");

        for patch in [
            json!({"title": "Dated"}),
            json!({"title": "Dated", "endTime": null}),
        ] {
            let db = fixture();
            seed(
                &db,
                "UPDATE events SET start_minute = 30, end_time = 15, end_minute = 40,
                           end_granularity = 'time' WHERE id = 'legacy'",
            );
            let expected_plan: &[(&str, bool)] = &[
                ("/title", false),
                ("/startTime", true),
                ("/endTime", true),
                ("/startMinute", true),
                ("/endMinute", true),
                ("/startGranularity", true),
                ("/endGranularity", true),
                ("/precision", true),
                ("/dateOrigin", true),
            ];
            let result =
                assert_writer_matches_preview(&db, "legacy", patch, &["/title"], expected_plan);
            assert_eq!(result["touchedFields"], fields_for("legacy", &["/title"]));
            let fields = &result["plannedState"]["fields"];
            assert!(fields[1]["before"].is_null());
            assert!(fields[1]["after"].is_i64());
            assert_eq!(fields[7]["before"], "exact");
            assert_eq!(fields[7]["after"], "unknown");
        }

        let db = fixture();
        seed(
            &db,
            "INSERT INTO narrative_field_authority
                       (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
                   VALUES ('p', 'event', 'legacy', '/title', 'ai', 'fixture')",
        );
        let result = assert_writer_matches_preview(
            &db,
            "legacy",
            json!({"title": "Dated"}),
            &[],
            &[
                ("/title", false),
                ("/startTime", true),
                ("/startGranularity", true),
                ("/precision", true),
                ("/dateOrigin", true),
            ],
        );
        assert_eq!(result["touchedFields"], fields_for("legacy", &["/title"]));
    }

    #[test]
    fn normalizes_explicit_clear_to_null_without_marking_it_derived() {
        let db = fixture();
        seed(
            &db,
            "UPDATE events SET primary_codex_id = 'local', location_codex_id = 'local',
                    lane_group = 'lane', reveal_scene_id = 'scene' WHERE id = 'ai'",
        );
        let expected = [
            ("/primaryCodexId", false),
            ("/laneGroup", false),
            ("/locationCodexId", false),
            ("/revealSceneId", false),
        ];
        let result = assert_writer_matches_preview(
            &db,
            "ai",
            json!({"primaryCodexId": "", "laneGroup": "", "locationCodexId": "", "revealSceneId": ""}),
            &[],
            &expected,
        );
        assert!(result["plannedState"]["fields"]
            .as_array()
            .unwrap()
            .iter()
            .all(|field| field["after"].is_null()));
    }

    #[test]
    fn rejects_invalid_values_and_references() {
        let db = fixture();
        seed(
            &db,
            "UPDATE events SET location_codex_id = 'hidden' WHERE id = 'ai'",
        );
        let before = event_update_state(&db, "ai");
        let denied = json!({"status": "denied", "reason": "invalid-input"});
        for (patch, message) in [
            (json!({"kind": "invalid"}), "CHECK constraint failed"),
            (json!({"precision": "invalid"}), "CHECK constraint failed"),
            (
                json!({"startGranularity": "none"}),
                grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (json!({"primaryCodexId": "missing"}), "not found in project"),
            (json!({"primaryCodexId": "foreign"}), "not found in project"),
            (
                json!({"locationCodexId": "missing"}),
                "not found in project",
            ),
            (
                json!({"locationCodexId": "foreign"}),
                "not found in project",
            ),
            (
                json!({"locationCodexId": "local", "surface": "in-app-agent"}),
                "locationCodexId cannot be changed on this event",
            ),
        ] {
            assert_eq!(preview(&db, "ai", &patch), denied, "{patch}");
            let payload = writer_payload("ai", 3, patch);
            let error = write_event_update_for_preview_test(&db, payload, "preview-test", false)
                .expect_err("writer must reject the invalid update");
            assert!(
                error.to_string().contains(message),
                "{error}, expected {message}"
            );
            assert_eq!(event_update_state(&db, "ai"), before);
        }
        // The effective payload parser rejects empty titles; the raw writer allows them.
        assert_eq!(preview(&db, "ai", &json!({"title": ""})), denied);
        assert_eq!(event_update_state(&db, "ai"), before);
    }
}
