//! Read-only AWA/1 classification for in-app Chronicle event writes.
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::agent_writes::{
    agent_field_access, collect_event_snapshot_optional, derive_changed_event_update_fields,
    event_snapshot_related_ids, AgentEventUpdatePayload, AgentFieldAccess, EVENT_AUTHORITY_FIELDS,
};
use crate::Database;

const AI_AUTHOR_EVENT_DELETE_ENABLED: bool = false;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Tool {
    UpdateEvent,
    DeleteEvent,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProbeRequest {
    pub(crate) project_id: String,
    pub(crate) tool: Tool,
    pub(crate) event_id: String,
    pub(crate) payload: Map<String, Value>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentEventWriteDenial {
    Locked,
    DeleteClosed,
    InvalidInput,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventWriteProbeField {
    pub event_id: String,
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum AgentEventWriteProbeResult {
    Allow,
    NeedsApproval {
        approval_fields: Vec<AgentEventWriteProbeField>,
        touched_fields: Vec<AgentEventWriteProbeField>,
        event_version: i64,
        event_fingerprint: String,
        card: Value,
    },
    Denied {
        reason: AgentEventWriteDenial,
    },
    NoChange,
    NotFound,
}

use AgentEventWriteDenial::{DeleteClosed, InvalidInput, Locked};
use AgentEventWriteProbeResult::{Allow, Denied, NeedsApproval, NoChange, NotFound};

/// The request carries projectId, tool, eventId, and the effective writer payload.
/// Reads, including the field authority and card material, share one DB snapshot.
pub fn agent_event_write_probe(db: &Database, request: Value) -> AgentEventWriteProbeResult {
    let result = (|| {
        let request: ProbeRequest = serde_json::from_value(request)?;
        let patch = parse_effective_payload(&request)?;
        db.with_read_transaction(|conn| probe_in_snapshot(conn, &request, &patch))
    })();
    result.unwrap_or(Denied {
        reason: InvalidInput,
    })
}

pub(crate) fn parse_effective_payload(
    request: &ProbeRequest,
) -> anyhow::Result<AgentEventUpdatePayload> {
    let mut payload = request.payload.clone();
    for (key, id) in [
        ("projectId", &request.project_id),
        ("eventId", &request.event_id),
    ] {
        anyhow::ensure!(!id.trim().is_empty());
        let supplied = payload.entry(key).or_insert_with(|| json!(id));
        anyhow::ensure!(supplied.as_str() == Some(id.as_str()));
    }
    // These writer metadata fields have no bearing on the probe.
    payload.entry("sessionId").or_insert_with(|| json!(""));
    payload.entry("baseVersion").or_insert_with(|| json!(0));
    anyhow::ensure!(payload.keys().all(|key| {
        matches!(
            key.as_str(),
            "projectId" | "eventId" | "sessionId" | "baseVersion" | "surface"
        ) || (matches!(request.tool, Tool::UpdateEvent)
            && !matches!(key.as_str(), "participants" | "sceneIds" | "relations")
            && EVENT_AUTHORITY_FIELDS
                .iter()
                .any(|path| &path[1..] == key.as_str()))
    }));
    let patch: AgentEventUpdatePayload = serde_json::from_value(Value::Object(payload))?;
    // Chat omits surface, and main binds it to in-app-agent before the write.
    anyhow::ensure!(matches!(
        patch.surface.as_deref(),
        None | Some("in-app-agent")
    ));
    // CSR/1 drops false before constructing the effective payload. Native rejects
    // either boolean if it reaches this boundary, just like the update writer.
    anyhow::ensure!(patch.secret.is_none());
    anyhow::ensure!(patch.title.as_deref() != Some(""));
    anyhow::ensure!(patch.start_granularity.as_deref() != Some("none"));
    anyhow::ensure!(matches!(
        patch.kind.as_deref(),
        None | Some("generic" | "birth" | "death")
    ));
    anyhow::ensure!(matches!(
        patch.precision.as_deref(),
        None | Some("exact" | "approx" | "unknown")
    ));
    Ok(patch)
}

fn probe_in_snapshot(
    conn: &Connection,
    request: &ProbeRequest,
    patch: &AgentEventUpdatePayload,
) -> anyhow::Result<AgentEventWriteProbeResult> {
    let project_id = &request.project_id;
    let event_id = &request.event_id;
    let Some(snapshot) = collect_event_snapshot_optional(conn, project_id, event_id)? else {
        return Ok(NotFound);
    };
    let event = &snapshot["eventData"];
    let mut changes = Vec::new();
    let mut related = Vec::new();
    let mut touched_fields = Vec::new();
    match request.tool {
        Tool::UpdateEvent => {
            changes = derive_changed_event_update_fields(conn, patch, event)?;
            if changes.is_empty() {
                return Ok(NoChange);
            }
            touched_fields.extend(changes.iter().map(|(path, _)| AgentEventWriteProbeField {
                event_id: event_id.clone(),
                path: path.clone(),
            }));
        }
        Tool::DeleteEvent => {
            touched_fields.extend(EVENT_AUTHORITY_FIELDS.iter().map(|path| {
                AgentEventWriteProbeField {
                    event_id: event_id.clone(),
                    path: (*path).to_owned(),
                }
            }));
            for side in ["asCause", "asEffect"] {
                let links = snapshot["relations"][side]
                    .as_array()
                    .ok_or_else(|| anyhow::anyhow!("event snapshot lacks causal links"))?;
                anyhow::ensure!(links
                    .iter()
                    .all(|link| link["projectId"].as_str() == Some(project_id.as_str())));
            }
            for id in event_snapshot_related_ids(&snapshot)
                .into_iter()
                .filter(|id| id != event_id)
            {
                let title: String = conn.query_row(
                    "SELECT title FROM events WHERE id = ?1 AND project_id = ?2",
                    params![id, project_id],
                    |row| row.get(0),
                )?;
                if related.len() < 5 {
                    related.push(json!({"eventId": id, "title": title}));
                }
                touched_fields.push(AgentEventWriteProbeField {
                    event_id: id,
                    path: "/relations".to_owned(),
                });
            }
        }
    }

    let Some((approval_fields, author_event)) = event_write_approval_fields(
        conn,
        project_id,
        event_id,
        &touched_fields,
        matches!(request.tool, Tool::UpdateEvent),
    )?
    else {
        return Ok(Denied { reason: Locked });
    };

    if approval_fields.is_empty() {
        return Ok(Allow);
    }
    if matches!(request.tool, Tool::DeleteEvent) && !AI_AUTHOR_EVENT_DELETE_ENABLED {
        return Ok(Denied {
            reason: DeleteClosed,
        });
    }

    let event_version = serde_json::from_value(event["version"].clone())?;
    let event_fingerprint = event_snapshot_fingerprint(&snapshot)?;
    let target = json!({
        "eventId": event_id,
        "title": event["title"],
        "source": event_source(conn, project_id, event_id, author_event)?,
    });
    let card = match request.tool {
        Tool::UpdateEvent => {
            let mut fields = Vec::new();
            for (path, after) in changes {
                let before = &event[&path[1..]];
                let protected = approval_fields.iter().any(|field| field.path == path);
                let mut field = json!({
                    "path": path, "before": before, "after": after, "protected": protected,
                });
                if path == "/revealSceneId" {
                    let scenes = crate::chronicle_read::live_scenes(conn, project_id)?;
                    let old = reveal_anchor(&scenes, before);
                    let new = reveal_anchor(&scenes, &after);
                    let old_position = old["readingPos"].as_u64();
                    let new_position = new["readingPos"].as_u64();
                    field["reveal"] = json!({
                        "before": old,
                        "after": new,
                        "markEndsEarlier": old_position.is_some_and(|old| new_position.is_none_or(|new| new < old)),
                    });
                }
                fields.push(field);
            }
            json!({"operation": "update", "target": target, "fields": fields})
        }
        Tool::DeleteEvent => {
            let scenes = crate::chronicle_read::live_scenes(conn, project_id)?;
            let relation_count = ["asCause", "asEffect"]
                .into_iter()
                .filter_map(|side| snapshot["relations"][side].as_array())
                .map(Vec::len)
                .sum::<usize>();
            json!({
                "operation": "delete",
                "target": target,
                "participantCount": snapshot["participants"].as_array().map(Vec::len),
                "sceneLinkCount": snapshot["sceneLinks"].as_array().map(Vec::len),
                "relationCount": relation_count,
                "relatedEvents": related,
                "reveal": reveal_anchor(&scenes, &event["revealSceneId"]),
            })
        }
    };
    Ok(NeedsApproval {
        approval_fields,
        touched_fields,
        event_version,
        event_fingerprint,
        card,
    })
}

pub(crate) fn event_snapshot_fingerprint(snapshot: &Value) -> anyhow::Result<String> {
    Ok(grimodex_core::canonical_json_digest(snapshot)?)
}

/// A locked field prevents approval of the entire write.
pub(crate) fn event_write_approval_fields(
    conn: &Connection,
    project_id: &str,
    event_id: &str,
    touched_fields: &[AgentEventWriteProbeField],
    is_update: bool,
) -> anyhow::Result<Option<(Vec<AgentEventWriteProbeField>, bool)>> {
    let access_for =
        |id: &str, path: &str| agent_field_access(conn, project_id, "event", id, path, true);
    let mut approval_fields = Vec::new();
    for field in touched_fields {
        match access_for(&field.event_id, &field.path)? {
            AgentFieldAccess::Locked => return Ok(None),
            AgentFieldAccess::Human => approval_fields.push(field.clone()),
            AgentFieldAccess::Unprotected => {}
        }
    }

    let mut author_event = approval_fields
        .iter()
        .any(|field| field.event_id == event_id);
    // F1 protects disclosure on author events even if this field is empty or AI-owned.
    if let Some(reveal) = touched_fields
        .iter()
        .find(|field| field.path == "/revealSceneId")
    {
        if !author_event && is_update {
            for path in EVENT_AUTHORITY_FIELDS {
                if access_for(event_id, path)? != AgentFieldAccess::Unprotected {
                    author_event = true;
                    break;
                }
            }
        }
        if author_event && !approval_fields.contains(reveal) {
            approval_fields.push(reveal.clone());
        }
    }
    Ok(Some((approval_fields, author_event)))
}

fn reveal_anchor(scenes: &[crate::chronicle_read::ChronicleScene], value: &Value) -> Value {
    let Some(id) = value.as_str().filter(|id| !id.is_empty()) else {
        return json!({"kind": "automatic"});
    };
    match scenes.iter().enumerate().find(|(_, scene)| scene.id == id) {
        Some((position, scene)) => {
            json!({"kind": "before-scene", "sceneId": id, "title": scene.title, "readingPos": position})
        }
        None => json!({"kind": "outside-reading-order", "sceneId": id}),
    }
}

fn event_source(
    conn: &Connection,
    project_id: &str,
    event_id: &str,
    author_event: bool,
) -> anyhow::Result<&'static str> {
    let has_application: bool = conn.query_row(
        "SELECT EXISTS (
             SELECT 1 FROM narrative_proposal_applications a
             JOIN narrative_apply_commits c ON c.id = a.commit_id
             WHERE c.project_id = ?1 AND a.applied_entity_kind = 'event'
               AND a.applied_entity_id = ?2 AND a.application_kind = 'normal'
         )",
        params![project_id, event_id],
        |row| row.get(0),
    )?;
    if has_application {
        return Ok("applied");
    }

    // The creation journal retains provenance when later edits change ownership.
    let surface: Option<String> = conn
        .query_row(
            "SELECT surface FROM undo_journal
         WHERE project_id = ?1 AND entity_kind = 'event' AND entity_id = ?2 AND op_kind = 'create'
         ORDER BY rowid DESC LIMIT 1",
            params![project_id, event_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(match surface.as_deref() {
        Some("in-app-agent" | "mcp") => "ai",
        Some("manual") => "manual",
        _ if author_event => "manual",
        _ => "ai",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_writes::collect_event_snapshot;

    fn fixture() -> Database {
        let db = crate::test_support::current_schema_memory().expect("schema");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p', 'Story'), ('other', 'Other');
                 INSERT INTO events (id, project_id, title, note, start_time, start_granularity, version)
                 VALUES ('author', 'p', 'Departure', 'Original note', 10, 'day', 7),
                        ('ai', 'p', 'AI event', NULL, 10, 'day', 3),
                        ('neighbor', 'p', 'AI neighbor', NULL, 10, 'day', 2),
                        ('legacy', 'p', 'Undated', NULL, NULL, 'none', 1);
                 INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('s1', 'p', 'scene', 'First scene', 'a0'),
                        ('s2', 'p', 'scene', 'Second scene', 'a1');",
            )?;
            for id in ["ai", "neighbor"] {
                for path in EVENT_AUTHORITY_FIELDS {
                    conn.execute(
                        "INSERT INTO narrative_field_authority
                            (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
                         VALUES ('p', 'event', ?1, ?2, 'ai', 'fixture')",
                        params![id, path],
                    )?;
                }
            }
            Ok(())
        })
        .expect("seed events");
        db
    }

    fn probe(db: &Database, tool: &str, event: &str, payload: Value) -> Value {
        serde_json::to_value(agent_event_write_probe(
            db,
            json!({"projectId": "p", "tool": tool, "eventId": event, "payload": payload}),
        ))
        .expect("wire result")
    }

    fn observed_state(db: &Database) -> (Vec<Value>, Vec<i64>) {
        db.with_conn(|conn| {
            let events = ["author", "ai", "neighbor", "legacy"]
                .iter()
                .map(|id| collect_event_snapshot(conn, id))
                .collect::<anyhow::Result<_>>()?;
            let counts = [
                "events",
                "event_relations",
                "narrative_field_authority",
                "narrative_proposal_applications",
                "undo_journal",
                "change_events",
                "narrative_change_events",
            ]
            .iter()
            .map(|table| {
                conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
            })
            .collect::<rusqlite::Result<_>>()?;
            Ok((events, counts))
        })
        .expect("observe rows, versions and journals")
    }

    #[test]
    fn update_probe_reports_normalized_changes_and_legacy_authority_without_writing() {
        let db = fixture();
        let before = observed_state(&db);
        let result = probe(
            &db,
            "update_event",
            "author",
            json!({
                "eventId": "author", "title": "Setting out", "note": "Original note",
                "startTime": null, "startGranularity": "day", "revealSceneId": "",
                "locationCodexId": ""
            }),
        );
        assert_eq!(result["status"], "needs-approval");
        assert_eq!(result["eventVersion"], 7);
        assert_eq!(
            result["eventFingerprint"],
            grimodex_core::canonical_json_digest(&before.0[0]).expect("snapshot digest")
        );
        let title = json!([{"eventId": "author", "path": "/title"}]);
        assert_eq!(result["approvalFields"], title);
        assert_eq!(result["touchedFields"], title);
        assert_eq!(
            result["card"]["target"],
            json!({
                "eventId": "author", "title": "Departure", "source": "manual"
            })
        );
        assert_eq!(
            result["card"]["fields"],
            json!([
                {"path": "/title", "before": "Departure", "after": "Setting out", "protected": true}
            ])
        );

        assert_eq!(
            probe(&db, "update_event", "ai", json!({"title": "AI edit"})),
            json!({"status": "allow"})
        );
        assert_eq!(
            probe(&db, "update_event", "author", json!({"title": "Departure"})),
            json!({"status": "no-change"})
        );
        for patch in [json!({}), json!({"startTime": null})] {
            assert_eq!(
                probe(&db, "update_event", "legacy", patch),
                json!({"status": "no-change"})
            );
        }
        assert_eq!(
            probe(
                &db,
                "update_event",
                "missing",
                json!({"title": "Setting out"})
            ),
            json!({"status": "not-found"})
        );
        assert!(matches!(
            agent_event_write_probe(
                &db,
                json!({
                    "projectId": "other", "tool": "delete_event", "eventId": "author", "payload": {}
                })
            ),
            NotFound
        ));
        assert_eq!(observed_state(&db), before);
    }

    #[test]
    fn probe_accepts_omitted_and_explicit_in_app_agent_surface() {
        let db = fixture();
        for (tool, mut payload) in [
            ("update_event", json!({"title": "AI edit"})),
            ("delete_event", json!({})),
        ] {
            let allow = json!({"status": "allow"});
            assert_eq!(probe(&db, tool, "ai", payload.clone()), allow);

            payload["surface"] = json!("in-app-agent");
            assert_eq!(probe(&db, tool, "ai", payload.clone()), allow);

            payload["surface"] = json!("manual");
            assert_eq!(
                probe(&db, tool, "ai", payload),
                json!({"status": "denied", "reason": "invalid-input"})
            );
        }
    }

    #[test]
    fn update_probe_prioritizes_touched_locks_and_rejects_unsupported_inputs() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_field_authority
                    (project_id, entity_kind, entity_id, field_path, owner_kind, explicit_lock, updated_at)
                 VALUES ('p', 'event', 'author', '/note', 'ai', 1, 'fixture')",
                [],
            )?;
            Ok(())
        })
        .expect("lock note");
        let before = observed_state(&db);
        assert_eq!(
            probe(
                &db,
                "update_event",
                "author",
                json!({"title": "Change", "note": ""})
            ),
            json!({"status": "denied", "reason": "locked"})
        );
        assert_eq!(
            probe(
                &db,
                "update_event",
                "author",
                json!({"note": "Original note"})
            ),
            json!({"status": "no-change"})
        );
        for patch in [
            json!({"secret": false}),
            json!({"secret": true}),
            json!({"eventId": "ai", "title": "Change"}),
            json!({"kind": "invalid"}),
            json!({"title": ""}),
            json!({"startTime": "tomorrow"}),
            json!({"primaryCodexId": "missing"}),
        ] {
            assert_eq!(
                probe(&db, "update_event", "author", patch),
                json!({"status": "denied", "reason": "invalid-input"})
            );
        }
        assert_eq!(observed_state(&db), before);
    }

    #[test]
    fn update_probe_returns_derived_date_and_disclosure_card_material() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "UPDATE events SET reveal_scene_id = 's2' WHERE id = 'author';
                 INSERT INTO narrative_field_authority
                    (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
                 VALUES ('p', 'event', 'author', '/revealSceneId', 'ai', 'fixture');",
            )?;
            Ok(())
        })
        .expect("set old disclosure anchor");
        let before = observed_state(&db);
        let result = probe(
            &db,
            "update_event",
            "author",
            json!({"startMinute": 60, "revealSceneId": "s1"}),
        );
        assert_eq!(result["status"], "needs-approval");
        assert_eq!(
            result["touchedFields"],
            json!([
                {"eventId": "author", "path": "/startMinute"},
                {"eventId": "author", "path": "/startGranularity"},
                {"eventId": "author", "path": "/revealSceneId"}
            ])
        );
        assert_eq!(
            result["approvalFields"],
            json!([
                {"eventId": "author", "path": "/startGranularity"},
                {"eventId": "author", "path": "/revealSceneId"}
            ])
        );
        assert_eq!(
            result["card"]["fields"][0],
            json!({
                "path": "/startMinute", "before": null, "after": 60, "protected": false
            })
        );
        assert_eq!(
            result["card"]["fields"][2]["reveal"],
            json!({
                "before": {"kind": "before-scene", "sceneId": "s2", "title": "Second scene", "readingPos": 1},
                "after": {"kind": "before-scene", "sceneId": "s1", "title": "First scene", "readingPos": 0},
                "markEndsEarlier": true
            })
        );
        let result = probe(&db, "update_event", "author", json!({"revealSceneId": ""}));
        assert!(result["card"]["fields"][0]["after"].is_null());
        assert_eq!(
            result["card"]["fields"][0]["reveal"]["after"]["kind"],
            "automatic"
        );
        assert_eq!(
            result["card"]["fields"][0]["reveal"]["markEndsEarlier"],
            true
        );
        assert_eq!(
            probe(
                &db,
                "update_event",
                "legacy",
                json!({"revealSceneId": "s1"})
            )["status"],
            "needs-approval"
        );
        assert_eq!(observed_state(&db), before);

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET archived_at = 'fixture' WHERE id = 's2'",
                [],
            )?;
            Ok(())
        })
        .expect("archive old disclosure anchor");
        let result = probe(
            &db,
            "update_event",
            "author",
            json!({"revealSceneId": "s1"}),
        );
        assert_eq!(
            result["card"]["fields"][0]["reveal"]["before"],
            json!({"kind": "outside-reading-order", "sceneId": "s2"})
        );
        assert_eq!(
            result["card"]["fields"][0]["reveal"]["markEndsEarlier"],
            false
        );
    }

    #[test]
    fn delete_probe_checks_both_sides_of_causal_links_and_keeps_rows() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO narrative_apply_commits
                    (id, project_id, request_id, plan_digest, status, created_at)
                 VALUES ('commit', 'p', 'request', 'digest', 'applied', 'fixture');
                 INSERT INTO narrative_proposal_applications
                    (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id, created_at)
                 VALUES ('application', 'commit', 'proposal', 'revision', 'event', 'author', 'fixture');",
            )?;
            Ok(())
        }).expect("seed applied event provenance");
        let check = |event| probe(&db, "delete_event", event, json!({}));
        let before = observed_state(&db);
        let update = probe(
            &db,
            "update_event",
            "author",
            json!({"title": "Setting out"}),
        );
        assert_eq!(update["card"]["target"]["source"], "applied");
        assert_eq!(check("ai"), json!({"status": "allow"}));
        assert_eq!(
            check("author"),
            json!({"status": "denied", "reason": "delete-closed"})
        );
        assert_eq!(observed_state(&db), before);

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO event_relations VALUES ('p', 'ai', 'neighbor')",
                [],
            )?;
            Ok(())
        })
        .expect("add AI-to-AI link");
        let before = observed_state(&db);
        assert_eq!(check("ai"), json!({"status": "allow"}));
        assert_eq!(check("neighbor"), json!({"status": "allow"}));
        assert_eq!(observed_state(&db), before);

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO event_relations VALUES ('p', 'author', 'ai'), ('p', 'ai', 'author')",
                [],
            )?;
            Ok(())
        })
        .expect("add author links");
        let before = observed_state(&db);
        assert_eq!(
            check("ai"),
            json!({"status": "denied", "reason": "delete-closed"})
        );
        assert_eq!(observed_state(&db), before);

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_field_authority SET explicit_lock = 1
                 WHERE entity_id = 'neighbor' AND field_path = '/relations'",
                [],
            )?;
            Ok(())
        })
        .expect("lock related field");
        let before = observed_state(&db);
        assert_eq!(check("ai"), json!({"status": "denied", "reason": "locked"}));
        assert_eq!(observed_state(&db), before);
    }

    #[test]
    fn probe_denies_when_authority_cannot_be_read() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute_batch(
                "ALTER TABLE narrative_field_authority RENAME TO unavailable_authority",
            )?;
            Ok(())
        })
        .expect("simulate unavailable authority");
        assert_eq!(
            probe(&db, "update_event", "author", json!({"title": "Change"})),
            json!({"status": "denied", "reason": "invalid-input"})
        );
    }
}
