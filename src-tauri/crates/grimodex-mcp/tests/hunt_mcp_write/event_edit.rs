use super::*;
use grimodex_db::agent_writes;

fn update_args(event: &Value) -> Value {
    json!({"request_id":"edit", "event_id":event["id"], "base_version":event["version"], "title":"After"})
}

fn scene_args(w: &Work, event: &Value) -> Value {
    w.db()
        .execute_batch(
            "INSERT INTO tree_nodes(id,project_id,node_type,title) VALUES
             ('s1','p1','scene','One'), ('s2','p1','scene','Two')",
        )
        .unwrap();
    json!({"request_id":"stamp", "event_id":event["id"], "scene_id":"s1"})
}

fn check_retry(w: &Work, c: &mut Client, tool: &str, args: Value, field: &str, changed: Value) {
    let mut blank = args.clone();
    blank["request_id"] = json!("  ");
    let error = c.call(tool, blank.clone()).unwrap_err();
    assert_eq!(error["code"], -32602);
    assert_eq!(error["message"], "request_id must not be empty");

    let first = c.ok(tool, args.clone());
    assert_eq!(c.call(tool, args.clone()), Ok(first.clone()));
    delete(
        c,
        &json!({"id":args["event_id"], "version":first["version"]}),
    );
    let before = journal_counts(w);
    let mut different = args.clone();
    different[field] = changed;
    assert_not_found(c.call(tool, different));
    if tool == "stamp_scene_event" {
        assert_not_found(c.call("unstamp_scene_event", args.clone()));
    }
    let mut fresh = args.clone();
    fresh["request_id"] = json!("fresh");
    assert_not_found(c.call(tool, fresh));
    assert_not_found(c.call(tool, blank));
    w.db()
        .execute_batch(
            "INSERT INTO projects(id,title,ai_policy)
             SELECT 'p2','p2',ai_policy FROM projects WHERE id = 'p1'",
        )
        .unwrap();
    assert_not_found(w.start_project("p2").call(tool, args.clone()));
    assert_eq!(c.call(tool, args), Ok(first));
    assert_eq!(journal_counts(w), before);
}

#[test]
fn retry_update_after_delete() {
    let w = Work::new();
    let mut c = w.start();
    let args = update_args(&event(&mut c, "event"));
    check_retry(&w, &mut c, "update_event", args, "title", json!("Other"));
}

#[test]
fn retry_participants_after_delete() {
    let w = Work::new();
    let mut c = w.start();
    let e = event(&mut c, "event");
    let entry = c.ok(
        "create_codex_entry",
        json!({"request_id":"person", "type_slug":"character", "name":"Person"}),
    );
    let args = json!({
        "request_id":"participants", "event_id":e["id"], "base_version":e["version"],
        "codex_entry_ids":[entry["id"]]
    });
    check_retry(
        &w,
        &mut c,
        "set_event_participants",
        args,
        "codex_entry_ids",
        json!([]),
    );
}

#[test]
fn retry_stamp_after_delete() {
    let w = Work::new();
    let mut c = w.start();
    let args = scene_args(&w, &event(&mut c, "event"));
    check_retry(
        &w,
        &mut c,
        "stamp_scene_event",
        args,
        "scene_id",
        json!("s2"),
    );
}

#[test]
fn retry_unstamp_after_delete() {
    let w = Work::new();
    let mut c = w.start();
    let mut args = scene_args(&w, &event(&mut c, "event"));
    c.ok("stamp_scene_event", args.clone());
    args["request_id"] = json!("unstamp");
    check_retry(
        &w,
        &mut c,
        "unstamp_scene_event",
        args,
        "scene_id",
        json!("s2"),
    );
}

#[test]
fn existing_event_rejects_stamp_retry_after_unstamp() {
    let w = Work::new();
    let mut c = w.start();
    let stamp = scene_args(&w, &event(&mut c, "event"));
    c.ok("stamp_scene_event", stamp.clone());
    let mut unstamp = stamp.clone();
    unstamp["request_id"] = json!("unstamp");
    c.ok("unstamp_scene_event", unstamp);
    let error = c.call("stamp_scene_event", stamp).unwrap_err();
    assert_eq!(error["code"], -32603, "{error}");
}

#[test]
fn manual_update_and_stamp_are_not_replayed_after_delete() {
    let w = Work::new();
    let mut c = w.start();
    let e = event(&mut c, "event");
    let stamp = scene_args(&w, &e);
    let db = grimodex_db::Database::new(&w.0.join("grimodex.db")).unwrap();
    let mut payload = json!({
        "projectId":"p1", "sessionId":"manual-session", "surface":"manual", "eventId":e["id"]
    });
    let mut link = payload.clone();
    link["requestId"] = stamp["request_id"].clone();
    link["sceneId"] = stamp["scene_id"].clone();
    agent_writes::agent_scene_event_mutate_impl(&db, serde_json::from_value(link).unwrap(), true)
        .unwrap();
    let update = update_args(&e);
    let mut edit = payload.clone();
    edit["baseVersion"] = e["version"].clone();
    edit["title"] = update["title"].clone();
    let edited = agent_writes::agent_event_update_with_request_impl(
        &db,
        serde_json::from_value(edit).unwrap(),
        Some("edit"),
        None,
    )
    .unwrap();
    payload["baseVersion"] = edited["version"].clone();
    agent_writes::agent_event_delete_with_request_impl(
        &db,
        serde_json::from_value(payload).unwrap(),
        Some("delete"),
    )
    .unwrap();
    assert_not_found(c.call("update_event", update));
    assert_not_found(c.call("stamp_scene_event", stamp));
}
