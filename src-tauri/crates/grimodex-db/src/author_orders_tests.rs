use crate::{
    agent_writes::RendererCanonicalWriteContext,
    author_orders::{cancel, create, list},
    Database,
};
use serde_json::{json, Value};

fn setup() -> anyhow::Result<Database> {
    let db = crate::test_support::fresh_migrated_memory()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id) VALUES ('p'),('q');
             INSERT INTO tree_nodes(id,project_id,node_type,version) VALUES
                ('s','p','scene',2),('folder','p','folder',2),('t','q','scene',2);
             INSERT INTO events(id,project_id,title,start_time,start_granularity,precision,version)
                VALUES ('e','p','E',42,'day','unknown',3),('f','q','F',42,'day','unknown',3);",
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
        "seen": {"before": 2, "after": 3}
    })
}

fn add(db: &Database, input: Value, request: &str) -> anyhow::Result<Value> {
    create(db, serde_json::from_value(input)?, human(request))
}

fn remove(db: &Database, project: &str, row: &Value, seen: i64) -> anyhow::Result<Value> {
    cancel(
        db,
        serde_json::from_value(json!({
            "projectId": project, "sessionId": "session", "orderId": row["orderId"], "seen": seen
        }))?,
        human("cancel"),
    )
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
        input["seen"][key] = json!(1);
        assert!(add(&db, input, "stale").is_err());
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
    other["seen"]["after"] = json!(2);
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
