use crate::{
    agent_writes::RendererCanonicalWriteContext,
    author_orders::{cancel, create, list},
    Database,
};
use serde_json::{json, Value};

fn axis() -> Value {
    json!({
        "timeline": {"kind":"exact", "ref":"timeline:main"},
        "worldline": {"kind":"exact", "ref":"worldline:prime"},
        "narrativeLayer": {"kind":"exact", "ref":"layer:manuscript"}
    })
}

fn setup() -> anyhow::Result<Database> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id) VALUES ('p'),('q');
             INSERT INTO tree_nodes(id,project_id,node_type,version) VALUES
                ('s','p','scene',2),('folder','p','folder',2),('t','q','scene',2),('u','p','scene',2);
             UPDATE tree_nodes SET story_time_order='a1', chronicle_start_time=40,
                chronicle_start_granularity='day', title='private title', content='private body';
             INSERT INTO events(id,project_id,title,start_time,start_granularity,precision,version)
                VALUES ('e','p','E',42,'day','unknown',3),('f','q','F',42,'day','unknown',3),
                       ('g','p','G',43,'day','unknown',3);
             INSERT INTO scene_events(scene_id,event_id) VALUES ('s','e');",
        )?;
        crate::narrative_extraction::recreate_scene_scope_binding_in_tx(conn, "p", "s", "now", 1)?;
        conn.execute(
            "UPDATE narrative_scene_scope_bindings SET query_identity_json=?1 WHERE scene_id='s'",
            [axis().to_string()],
        )?;
        Ok(())
    })?;
    Ok(db)
}

fn human(request: &str) -> RendererCanonicalWriteContext {
    serde_json::from_value(json!({
        "requestId": request, "eventUid": format!("event-{request}"), "origin": "human",
        "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": ["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
    })).unwrap()
}

fn pair(project: &str, scene: &str, event: &str) -> Value {
    json!({
        "projectId": project, "sessionId": "session",
        "before": {"kind": "scene", "sceneId": scene},
        "after": {"kind": "event", "eventId": event},
        "seen": {"before": {
            "version": 2, "storyTimeOrder": "a1", "queryIdentity": (scene == "s").then(axis),
            "chronicleStartTime": 40, "chronicleStartMinute": null, "chronicleStartGranularity": "day",
            "chronicleEndTime": null, "chronicleEndMinute": null, "chronicleEndGranularity": "none",
            "chroniclePrecision": "exact"
        }, "after": 3}
    })
}

fn add(db: &Database, input: Value, request: &str) -> anyhow::Result<Value> {
    create(db, serde_json::from_value(input)?, human(request))
}

fn cancellation(project: &str, row: &Value, seen: i64) -> Value {
    json!({
        "projectId": project, "sessionId": "session", "orderId": row["orderId"],
        "rowVersion": seen, "seen": row["seen"]
    })
}

fn remove(db: &Database, project: &str, row: &Value, seen: i64) -> anyhow::Result<Value> {
    cancel(
        db,
        serde_json::from_value(cancellation(project, row, seen))?,
        human("cancel"),
    )
}

#[test]
fn author_orders_reject_agent_create_and_cancel() -> anyhow::Result<()> {
    let db = setup()?;
    let agent: RendererCanonicalWriteContext = serde_json::from_value(json!({
        "requestId":"agent", "eventUid":"agent-event", "origin":"ai-apply",
        "authorityRoute":"interactive-agent-command", "caller":"chat-tool-executor",
        "controls":["knowledge-write-policy","stable-request-id","agent-provenance","field-authority",
                    "typed-writer","occ","undo-journal","change-event","change-feed"],
        "provenance":{"requestId":"agent","traceId":"trace"}
    }))?;
    let denied = "Authority route 'interactive-agent-command' is not allowed for this writer";
    let input = serde_json::from_value(pair("p", "s", "e"))?;
    assert_eq!(
        create(&db, input, agent.clone()).unwrap_err().to_string(),
        denied
    );
    assert_eq!(list(&db, "p")?, json!([]));

    let row = add(&db, pair("p", "s", "e"), "create")?;
    let input = serde_json::from_value(cancellation("p", &row, 0))?;
    assert_eq!(cancel(&db, input, agent).unwrap_err().to_string(), denied);
    assert_eq!(list(&db, "p")?, json!([row]));
    Ok(())
}

#[test]
fn author_orders_reject_archived_scene_or_parent() -> anyhow::Result<()> {
    for archived in ["s", "folder"] {
        let db = setup()?;
        db.with_conn(|conn| {
            conn.execute("UPDATE tree_nodes SET parent_id='folder' WHERE id='s'", [])?;
            conn.execute(
                "UPDATE tree_nodes SET archived_at='now' WHERE id=?1",
                [archived],
            )?;
            Ok(())
        })?;
        assert!(add(&db, pair("p", "s", "e"), "archived").is_err());
        assert_eq!(list(&db, "p")?, json!([]));
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET archived_at=NULL WHERE id=?1",
                [archived],
            )?;
            Ok(())
        })?;
        add(&db, pair("p", "s", "e"), "restored")?;
    }
    Ok(())
}

#[test]
fn author_orders_create_scene_to_scene() -> anyhow::Result<()> {
    let db = setup()?;
    let mut input = pair("p", "s", "e");
    let second = pair("p", "u", "e");
    input["after"] = second["before"].clone();
    input["seen"]["after"] = second["seen"]["before"].clone();
    let row = add(&db, input, "scenes")?;
    assert_eq!(list(&db, "p")?, json!([row]));
    Ok(())
}

#[test]
fn author_orders_create_event_to_event() -> anyhow::Result<()> {
    let db = setup()?;
    let mut input = pair("p", "s", "g");
    input["before"] = json!({"kind":"event", "eventId":"e"});
    input["seen"]["before"] = json!(3);
    let row = add(&db, input, "events")?;
    assert_eq!(list(&db, "p")?, json!([row]));
    Ok(())
}

#[test]
fn author_orders_require_both_ends_in_project_and_current_versions() -> anyhow::Result<()> {
    let db = setup()?;
    for input in [
        pair("p", "t", "e"),
        pair("p", "s", "f"),
        pair("p", "folder", "e"),
        pair("p", "missing", "e"),
        pair("missing", "s", "e"),
    ] {
        assert!(add(&db, input, "bad").is_err());
    }
    for key in ["before", "after"] {
        let mut input = pair("p", "s", "e");
        if key == "before" {
            input["seen"][key]["version"] = json!(1);
        } else {
            input["seen"][key] = json!(1);
        }
        assert!(add(&db, input, "stale").is_err());
    }
    for key in ["storyTimeOrder", "queryIdentity"] {
        let mut input = pair("p", "s", "e");
        input["seen"]["before"][key] = Value::Null;
        assert_eq!(
            add(&db, input, "stale").unwrap_err().to_string(),
            "AUTHOR_ORDER_STALE"
        );
    }
    assert_eq!(list(&db, "p")?, json!([]));
    assert!(list(&db, "missing").is_err());
    Ok(())
}

#[test]
fn author_orders_are_directed_and_unique() -> anyhow::Result<()> {
    let db = setup()?;
    let input = pair("p", "s", "e");
    let first = add(&db, input.clone(), "first")?;
    assert_eq!(first["savedMark"], "undetermined");
    assert_eq!(first["rowVersion"], 0);
    assert!(add(&db, input.clone(), "duplicate").is_err());
    let mut other = input.clone();
    other["after"] = input["before"].clone();
    other["seen"]["after"] = input["seen"]["before"].clone();
    assert!(add(&db, other.clone(), "self").is_err());
    other["before"] = input["after"].clone();
    other["seen"]["before"] = json!(3);
    let reverse = add(&db, other, "reverse")?;
    assert_ne!(first["orderId"], reverse["orderId"]);
    assert_eq!(list(&db, "p")?.as_array().unwrap().len(), 2);
    Ok(())
}

#[test]
fn author_orders_cancel_only_the_seen_row_in_its_project() -> anyhow::Result<()> {
    let db = setup()?;
    let p = add(&db, pair("p", "s", "e"), "p")?;
    let q = add(&db, pair("q", "t", "f"), "q")?;
    assert!(remove(&db, "q", &p, 0).is_err());
    assert!(remove(&db, "p", &p, 1).is_err());
    assert_eq!(list(&db, "p")?, json!([p]));
    remove(&db, "p", &p, 0)?;
    assert_eq!(list(&db, "p")?, json!([]));
    assert_eq!(list(&db, "q")?, json!([q]));
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT mutation_kind, object_key_json FROM narrative_change_events
             WHERE project_id='p' ORDER BY canonical_sequence",
        )?;
        let events = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let key = json!({"kind":"author-order", "orderId":p["orderId"]}).to_string();
        assert_eq!(
            events,
            [("create".into(), key.clone()), ("delete".into(), key)]
        );
        Ok(())
    })
}

#[test]
fn author_orders_reject_date_changes_without_a_version_bump() -> anyhow::Result<()> {
    let db = setup()?;
    let mut input = pair("p", "s", "e");
    let change_date = || {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET chronicle_start_time=chronicle_start_time+1 WHERE id='s'",
                [],
            )?;
            Ok(())
        })
    };
    change_date()?;
    assert_eq!(
        add(&db, input.clone(), "stale").unwrap_err().to_string(),
        "AUTHOR_ORDER_STALE"
    );
    input["seen"]["before"]["chronicleStartTime"] = json!(41);
    add(&db, input.clone(), "fresh")?;
    let old = &list(&db, "p")?[0];
    assert_eq!(old["seen"], input["seen"]);
    change_date()?;
    assert_eq!(
        remove(&db, "p", old, 0).unwrap_err().to_string(),
        "AUTHOR_ORDER_STALE"
    );
    let current = &list(&db, "p")?[0];
    assert_eq!(current["seen"]["before"]["chronicleStartTime"], 42);
    remove(&db, "p", current, 0)?;
    Ok(())
}

fn expected_record(order: &Value, day: i64) -> Value {
    json!({
        "orderId": order["orderId"],
        "before": {
            "sceneId": "s", "storyTimeOrder": "a1", "queryIdentity": axis(),
            "chronicleStartTime": day, "chronicleStartMinute": null, "chronicleStartGranularity": "day",
            "chronicleEndTime": null, "chronicleEndMinute": null, "chronicleEndGranularity": "none",
            "chroniclePrecision": "exact"
        },
        "after": {
            "eventId": "e", "startTime": 42, "startMinute": null, "startGranularity": "day",
            "endTime": null, "endMinute": null, "endGranularity": "none", "precision": "unknown",
            "queryIdentity": axis()
        }
    })
}

fn check_record(db: &Database, op: &str, expected: Value) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        let (history, feed): (String, String) = conn.query_row(
            "SELECT h.payload, f.structural_impact_json FROM change_events h
             JOIN narrative_change_events f ON f.canonical_change_event_uid=h.event_uid
             WHERE h.op_type=?1 AND h.entity_id=?2",
            rusqlite::params![op, expected["orderId"].as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        for record in [history, feed] {
            assert_eq!(serde_json::from_str::<Value>(&record)?, expected);
        }
        Ok(())
    })
}

#[test]
fn author_orders_create_records_only_endpoint_ids_and_time() -> anyhow::Result<()> {
    let db = setup()?;
    let row = add(&db, pair("p", "s", "e"), "create")?;
    check_record(&db, "author-order.create", expected_record(&row, 40))
}

#[test]
fn author_orders_cancel_records_the_pair_before_deleting_it() -> anyhow::Result<()> {
    let db = setup()?;
    add(&db, pair("p", "s", "e"), "create")?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET chronicle_start_time=41 WHERE id='s'",
            [],
        )?;
        Ok(())
    })?;
    let row = &list(&db, "p")?[0];
    remove(&db, "p", row, 0)?;
    check_record(&db, "author-order.cancel", expected_record(row, 41))
}

#[test]
fn author_orders_cancel_after_event_deletion() -> anyhow::Result<()> {
    let db = setup()?;
    let order = add(&db, pair("p", "s", "e"), "create")?;
    db.with_conn(|conn| Ok(conn.execute("DELETE FROM events WHERE id='e'", [])?))?;
    let row = &list(&db, "p")?[0];
    assert_eq!(row["seen"]["after"], Value::Null);
    remove(&db, "p", row, 0)?;
    assert_eq!(list(&db, "p")?, json!([]));
    let mut expected = expected_record(&order, 40);
    expected["after"] = json!({
        "eventId": "e", "missing": true, "queryIdentity": null,
        "startTime": null, "startMinute": null, "startGranularity": null,
        "endTime": null, "endMinute": null, "endGranularity": null, "precision": null
    });
    check_record(&db, "author-order.cancel", expected)
}

#[test]
fn author_orders_cancel_after_scene_deletion() -> anyhow::Result<()> {
    let db = setup()?;
    let order = add(&db, pair("p", "s", "e"), "create")?;
    db.with_conn(|conn| Ok(conn.execute("DELETE FROM tree_nodes WHERE id='s'", [])?))?;
    let row = &list(&db, "p")?[0];
    assert_eq!(row["seen"]["before"], Value::Null);
    remove(&db, "p", row, 0)?;
    assert_eq!(list(&db, "p")?, json!([]));
    let mut expected = expected_record(&order, 40);
    expected["before"] = json!({
        "sceneId": "s", "missing": true, "storyTimeOrder": null, "queryIdentity": null,
        "chronicleStartTime": null, "chronicleStartMinute": null, "chronicleStartGranularity": null,
        "chronicleEndTime": null, "chronicleEndMinute": null, "chronicleEndGranularity": null,
        "chroniclePrecision": null
    });
    expected["after"]["queryIdentity"] = Value::Null;
    check_record(&db, "author-order.cancel", expected)
}

#[test]
fn author_orders_cancel_rejects_null_for_existing_ends() -> anyhow::Result<()> {
    let db = setup()?;
    let order = add(&db, pair("p", "s", "e"), "create")?;
    for key in ["before", "after"] {
        let mut stale = order.clone();
        stale["seen"][key] = Value::Null;
        assert_eq!(
            remove(&db, "p", &stale, 0).unwrap_err().to_string(),
            "AUTHOR_ORDER_STALE"
        );
    }
    assert_eq!(list(&db, "p")?, json!([order]));
    Ok(())
}

#[test]
fn author_orders_rollback_both_writes_on_feed_failure() -> anyhow::Result<()> {
    let db = setup()?;
    let p = add(&db, pair("p", "s", "e"), "p")?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TEMP TRIGGER refuse_feed BEFORE INSERT ON narrative_change_events
             BEGIN SELECT RAISE(ABORT, 'feed refused'); END;",
        )?;
        Ok(())
    })?;
    for result in [remove(&db, "p", &p, 0), add(&db, pair("q", "t", "f"), "q")] {
        assert!(result.unwrap_err().to_string().contains("feed refused"));
    }
    assert_eq!(list(&db, "p")?, json!([p]));
    assert_eq!(list(&db, "q")?, json!([]));
    Ok(())
}
