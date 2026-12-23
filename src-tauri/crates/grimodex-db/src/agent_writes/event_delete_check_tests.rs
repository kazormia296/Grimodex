use super::event_delete_check::agent_event_delete_check_impl as check;
use super::*;

const PROJECT: &str = "delete-check-project";

#[derive(Clone, Copy, Debug)]
enum Case {
    Scene,
    Manual,
    Legacy,
    Locked,
    Agent,
    Cleared,
}

fn human_context(request: &str) -> RendererCanonicalWriteContext {
    serde_json::from_value(json!({
        "requestId": request, "eventUid": format!("{request}-event"),
        "origin": "human", "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": HUMAN_DIRECT_CONTROLS,
    }))
    .unwrap()
}

fn delete_fixture(case: Case) -> (Database, AgentEventIdPayload) {
    let db = crate::test_support::current_schema_memory().unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES (?1, 'Project')",
            [PROJECT],
        )?;
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content, sort_order)
             VALUES ('scene', ?1, 'scene', 'Scene', '{}', 'a0')",
            [PROJECT],
        )?;
        Ok(())
    })
    .unwrap();
    let created = agent_event_create_with_authority_impl(
        &db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "sessionId": "session", "requestId": "create",
            "surface": "in-app-agent", "eventId": "event", "title": "Event", "startTime": 10,
        }))
        .unwrap(),
        Some(tests::renderer_agent_context("create", "create-event")),
    )
    .unwrap();
    let mut version = created["version"].as_i64().unwrap();
    let mut edit = |request, mut body: Value| {
        body["projectId"] = json!(PROJECT);
        body["sessionId"] = json!("manual-session");
        body["eventId"] = json!("event");
        body["baseVersion"] = json!(version);
        body["surface"] = json!("manual");
        let updated = agent_event_update_with_authority_impl(
            &db,
            serde_json::from_value(body).unwrap(),
            human_context(request),
        )
        .unwrap();
        version = updated["version"].as_i64().unwrap();
    };
    match case {
        Case::Scene | Case::Cleared => {
            edit("set", json!({"authorRevealSceneId": "scene"}));
            let snapshot = || {
                db.with_conn(|conn| collect_event_snapshot(conn, "event"))
                    .unwrap()
            };
            assert_eq!(snapshot()["eventData"]["authorRevealSceneId"], "scene");
            if matches!(case, Case::Cleared) {
                edit("clear", json!({"authorRevealSceneId": ""}));
                assert!(snapshot()["eventData"]["authorRevealSceneId"].is_null());
            }
        }
        Case::Manual => edit("edit", json!({"title": "Edited"})),
        Case::Legacy | Case::Locked => {
            let sql = if matches!(case, Case::Legacy) {
                "DELETE FROM narrative_field_authority WHERE entity_id = 'event'"
            } else {
                "UPDATE narrative_field_authority SET explicit_lock = 1
                 WHERE entity_id = 'event' AND field_path = '/title'"
            };
            assert!(db.with_conn(|conn| Ok(conn.execute(sql, [])?)).unwrap() > 0);
        }
        Case::Agent => {
            let (total, ai): (i64, i64) = db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*), COUNT(*) FILTER (WHERE owner_kind = 'ai' AND explicit_lock = 0)
                     FROM narrative_field_authority WHERE entity_id = 'event'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            }).unwrap();
            assert!(total > 0 && total == ai);
        }
    }
    let delete = serde_json::from_value(json!({
        "projectId": PROJECT, "sessionId": "session", "surface": "in-app-agent",
        "eventId": "event", "baseVersion": version,
    }))
    .unwrap();
    (db, delete)
}

fn interactive_delete(db: &Database, delete: AgentEventIdPayload) -> anyhow::Result<Value> {
    agent_event_delete_with_authority_impl(
        db,
        delete,
        tests::renderer_agent_context("delete", "delete-event"),
    )
}

fn verdict(case: Case) -> &'static str {
    let (db, _) = delete_fixture(case);
    check(&db, PROJECT, "event")
}

#[test]
fn refuses_author_scene() {
    assert_eq!(verdict(Case::Scene), "refused");
}

#[test]
fn refuses_manual_edit() {
    assert_eq!(verdict(Case::Manual), "refused");
}

#[test]
fn accepts_agent_event() {
    assert_eq!(verdict(Case::Agent), "deletable");
}

#[test]
fn accepts_cleared_scene() {
    assert_eq!(verdict(Case::Cleared), "deletable");
}

#[test]
fn refuses_missing_targets_and_database_errors() {
    let (db, _) = delete_fixture(Case::Agent);
    for (project, event) in [
        (PROJECT, ""),
        ("", "event"),
        (PROJECT, "missing"),
        ("other", "event"),
    ] {
        assert_eq!(check(&db, project, event), "refused");
    }
    db.with_conn(|conn| Ok(conn.execute_batch("DROP TABLE narrative_field_authority")?))
        .unwrap();
    assert_eq!(check(&db, PROJECT, "event"), "refused");
}

#[test]
fn read_does_not_write() {
    for case in [Case::Agent, Case::Manual, Case::Scene] {
        let (db, _) = delete_fixture(case);
        let counts = || {
            db.with_conn(|conn| {
                let rows: (i64, i64) = conn.query_row(
                    "SELECT (SELECT COUNT(*) FROM events), (SELECT COUNT(*) FROM narrative_field_authority)",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                Ok((conn.total_changes(), rows))
            }).unwrap()
        };
        let before = counts();
        check(&db, PROJECT, "event");
        assert_eq!(counts(), before);
    }
}

#[test]
fn interactive_delete_checks_manual_edit_at_current_version() {
    let (db, delete) = delete_fixture(Case::Manual);
    let error = interactive_delete(&db, delete).unwrap_err();
    assert!(error.to_string().starts_with("NEX_FIELD_AUTHORITY_DENIED:"));
    assert!(db
        .with_conn(|conn| Ok(collect_event_snapshot_optional(conn, PROJECT, "event")?.is_some()))
        .unwrap());
}

#[test]
fn read_and_interactive_delete_refuse_each_human_or_locked_field() {
    let mut checked = 0;
    for &path in EVENT_AUTHORITY_FIELDS {
        for (owner, lock) in [("human", 0), ("ai", 1)] {
            let (db, delete) = delete_fixture(Case::Agent);
            let changed = db
                .with_conn(|conn| {
                    Ok(conn.execute(
                        "UPDATE narrative_field_authority SET owner_kind = ?1, explicit_lock = ?2
                         WHERE entity_kind = 'event' AND entity_id = 'event' AND field_path = ?3",
                        rusqlite::params![owner, lock, path],
                    )?)
                })
                .unwrap();
            assert_eq!(changed, 1, "{path}");
            let read = check(&db, PROJECT, "event");
            let write = interactive_delete(&db, delete);
            assert_eq!(read, "refused", "{path} {owner} lock={lock}");
            assert_eq!(
                read == "deletable",
                write.is_ok(),
                "{path} {owner} lock={lock}"
            );
            let error = write.unwrap_err();
            assert!(
                error.to_string().starts_with("NEX_FIELD_AUTHORITY_DENIED:"),
                "{path}: {error}"
            );
            checked += 1;
        }
    }
    assert!(checked > 0);
}

#[test]
fn read_matches_interactive_delete() {
    let cases = [
        (Case::Scene, "refused"),
        (Case::Manual, "refused"),
        (Case::Legacy, "refused"),
        (Case::Locked, "refused"),
        (Case::Agent, "deletable"),
        (Case::Cleared, "deletable"),
    ];
    let observed = cases.map(|(case, expected)| {
        let (db, delete) = delete_fixture(case);
        let read = check(&db, PROJECT, "event");
        let write = interactive_delete(&db, delete);
        assert_eq!(write.is_ok(), expected == "deletable", "{case:?}");
        if let Err(error) = write {
            let code = if matches!(case, Case::Scene) {
                "EVENT_AUTHOR_REVEAL_DELETE_DENIED:"
            } else {
                "NEX_FIELD_AUTHORITY_DENIED:"
            };
            assert!(error.to_string().starts_with(code), "{case:?}");
        }
        read
    });
    assert_eq!(observed, cases.map(|(_, expected)| expected));
}

/// 権限の欄の一覧（EVENT_AUTHORITY_FIELDS）を、削除の検査の試験側で固定して持つ。
/// 欄が増えたり減ったりしたら、この一覧も合わせて直すまで赤になる。
const PINNED_EVENT_AUTHORITY_FIELDS: &[&str] = &[
    "/title",
    "/note",
    "/detail",
    "/ordinal",
    "/primaryCodexId",
    "/laneGroup",
    "/locationCodexId",
    "/startTime",
    "/endTime",
    "/startMinute",
    "/endMinute",
    "/startGranularity",
    "/endGranularity",
    "/precision",
    "/kind",
    "/secret",
    "/revealSceneId",
    "/participants",
    "/sceneIds",
    "/relations",
];

#[test]
fn delete_check_pins_the_event_authority_fields() {
    assert_eq!(EVENT_AUTHORITY_FIELDS, PINNED_EVENT_AUTHORITY_FIELDS);
}
