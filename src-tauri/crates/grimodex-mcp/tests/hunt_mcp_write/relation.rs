use super::*;
use grimodex_db::agent_writes;

fn event(c: &mut Client, key: &str) -> Value {
    c.ok(
        "create_event",
        json!({"request_id":key,"title":key,"start_time":1,"precision":"exact"}),
    )
}

fn delete(c: &mut Client, event: &Value) {
    c.ok(
        "delete_event",
        json!({"request_id":"delete","event_id":event["id"],"base_version":event["version"]}),
    );
}

fn args(key: &str, cause: &Value, effect: &Value) -> Value {
    json!({"request_id":key,"cause_event_id":cause["id"],"effect_event_id":effect["id"]})
}

fn assert_not_found(result: Result<Value, Value>) {
    let error = result.unwrap_err();
    assert_eq!(error["code"], -32602, "{error}");
    assert_eq!(error["message"], "event not found");
}

fn journal_counts(w: &Work) -> (i64, i64) {
    w.db()
        .query_row(
            "SELECT (SELECT COUNT(*) FROM undo_journal), (SELECT COUNT(*) FROM change_events)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap()
}

#[test]
fn retry_add_after_cause_deleted() {
    let w = Work::new();
    let mut c = w.start();
    let cause = event(&mut c, "cause");
    let effect = event(&mut c, "effect");
    let add = args("add", &cause, &effect);
    let first = c.ok("add_event_relation", add.clone());
    delete(&mut c, &cause);
    let before = journal_counts(&w);
    assert_eq!(c.call("add_event_relation", add), Ok(first));
    assert_eq!(journal_counts(&w), before);
}

#[test]
fn retry_remove_after_cause_deleted() {
    let w = Work::new();
    let mut c = w.start();
    let cause = event(&mut c, "cause");
    let effect = event(&mut c, "effect");
    c.ok("add_event_relation", args("add", &cause, &effect));
    let remove = args("remove", &cause, &effect);
    let first = c.ok("remove_event_relation", remove.clone());
    delete(&mut c, &cause);
    let before = journal_counts(&w);
    assert_eq!(c.call("remove_event_relation", remove), Ok(first));
    assert_eq!(journal_counts(&w), before);
}

#[test]
fn missing_effect_replays_only_the_same_request() {
    let w = Work::new();
    let mut c = w.start();
    let cause = event(&mut c, "cause");
    let effect = event(&mut c, "effect");
    let other = event(&mut c, "other");
    let add = args("add", &cause, &effect);
    let first = c.ok("add_event_relation", add.clone());
    delete(&mut c, &effect);
    assert_not_found(c.call("add_event_relation", args("add", &other, &effect)));
    assert_not_found(c.call("remove_event_relation", add.clone()));
    assert_eq!(c.call("add_event_relation", add), Ok(first));
}

#[test]
fn missing_cause_rejects_changed_effect_fresh_and_blank_requests() {
    let w = Work::new();
    let mut c = w.start();
    let cause = event(&mut c, "cause");
    let effect = event(&mut c, "effect");
    let other = event(&mut c, "other");
    c.ok("add_event_relation", args("add", &cause, &effect));
    delete(&mut c, &cause);
    assert_not_found(c.call("add_event_relation", args("add", &cause, &other)));
    assert_not_found(c.call("add_event_relation", args("fresh", &cause, &effect)));
    assert_not_found(c.call("add_event_relation", args("  ", &cause, &effect)));
}

#[test]
fn existing_events_keep_writer_replay_and_conflict_checks() {
    let w = Work::new();
    let mut c = w.start();
    let cause = event(&mut c, "cause");
    let effect = event(&mut c, "effect");
    let blank = c
        .call("add_event_relation", args(" ", &cause, &effect))
        .unwrap_err();
    assert_eq!(blank["code"], -32602);
    assert_eq!(blank["message"], "request_id must not be empty");
    let add = args("add", &cause, &effect);
    let first = c.ok("add_event_relation", add.clone());
    assert_eq!(c.call("add_event_relation", add.clone()), Ok(first));
    let remove = args("remove", &cause, &effect);
    let removed = c.ok("remove_event_relation", remove.clone());
    assert_eq!(c.call("remove_event_relation", remove), Ok(removed));
    let conflict = c.call("add_event_relation", add).unwrap_err();
    assert_eq!(conflict["code"], -32603, "{conflict}");
}

#[test]
fn manual_relation_is_not_replayed_after_delete() {
    let w = Work::new();
    let mut c = w.start();
    let cause = event(&mut c, "cause");
    let effect = event(&mut c, "effect");
    let db = grimodex_db::Database::new(&w.0.join("grimodex.db")).unwrap();
    agent_writes::agent_event_relation_mutate_impl(
        &db,
        agent_writes::AgentEventRelationPayload {
            request_id: "add".into(),
            project_id: "p1".into(),
            session_id: "manual-session".into(),
            surface: Some("manual".into()),
            cause_event_id: cause["id"].as_str().unwrap().into(),
            effect_event_id: effect["id"].as_str().unwrap().into(),
            expected: None,
        },
        true,
    )
    .unwrap();
    agent_writes::agent_event_delete_with_request_impl(
        &db,
        agent_writes::AgentEventIdPayload {
            project_id: "p1".into(),
            session_id: "manual-session".into(),
            surface: Some("manual".into()),
            event_id: cause["id"].as_str().unwrap().into(),
            base_version: cause["version"].as_i64().unwrap(),
            expected: None,
        },
        Some("delete"),
    )
    .unwrap();
    assert_not_found(c.call("add_event_relation", args("add", &cause, &effect)));
}
