use super::chains::make_legacy;
use super::*;

fn round_trip(delete_route: Option<bool>, same_summary: bool, legacy: bool) {
    let (db, project) = if delete_route.is_some() {
        setup(Some("元値"))
    } else {
        setup_with_body()
    };
    let a = agent_codex_update_impl(&db, patch(&project, 1, "旧式")).unwrap();
    if legacy {
        make_legacy(&db);
    }
    let mut edits = vec![a];
    if delete_route.is_none() {
        let mut body = patch(&project, 2, "");
        body.summary = None;
        body.content = Some(marked_body("変更"));
        body.authorship_spans = Some(serde_json::from_value(json!([body_span()])).unwrap());
        body.authorship_span_lanes = Some(vec![Some("content".into())]);
        edits.push(agent_codex_update_impl(&db, body).unwrap());
    }
    let version = edits.len() as i64 + 1;
    let mut next = patch(&project, version, if same_summary { "旧式" } else { "新式" });
    next.authorship_spans.as_mut().unwrap()[0].timestamp = Some(OLD.into());
    edits.push(agent_codex_update_impl(&db, next).unwrap());
    let original = codex_root_and_spans(&db, ENTRY);
    if let Some(renderer) = delete_route {
        let deleted = delete(&db, &project, version + 1, renderer);
        undo_delete(&db, &project, &deleted, renderer);
    }
    for edit in edits.iter().rev() {
        replay(&db, &project, edit, "undo").unwrap();
    }
    for edit in &edits[..edits.len() - 1] {
        replay(&db, &project, edit, "redo").unwrap();
    }
    let restored = rows(&db);
    let before = state(&db);
    let result = replay(&db, &project, edits.last().unwrap(), "redo");
    if legacy {
        let row = restored
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["model"] == "__lane_summary__")
            .unwrap();
        let time = row["timestamp"].as_str().unwrap();
        assert_ne!(time, NEW);
        assert_ne!(time, OLD);
        assert_eq!(*row, span(Some(time)));
        assert!(result.unwrap_err().to_string().contains("version conflict"));
        assert_eq!(state(&db), before);
        return;
    }
    result.unwrap();
    assert!(restored.as_array().unwrap().contains(&span(Some(NEW))));
    let root = codex_root_and_spans(&db, ENTRY);
    assert_eq!(root["version"], if delete_route.is_some() { 8 } else { 10 });
    for key in ["summary", "content", "authorshipSpans"] {
        assert_eq!(root[key], original[key]);
    }
    assert!(rows(&db).as_array().unwrap().contains(&span(Some(OLD))));
}

#[test]
fn recorded_times_follow_their_summary_rows_after_reordering() {
    let (db, project) = setup_with_body();
    let mut first = patch(&project, 1, "同じ");
    let mut second = span(Some(NEW));
    second["traceId"] = json!("a");
    let mut spans = json!([span(Some(NEW)), second]);
    first.authorship_spans = Some(serde_json::from_value(spans.clone()).unwrap());
    first.authorship_span_lanes = Some(vec![Some("summary".into()); 2]);
    let a = agent_codex_update_impl(&db, first.clone()).unwrap();
    spans.as_array_mut().unwrap().reverse();
    spans[0]["timestamp"] = json!(OLD);
    first.base_version = 2;
    first.authorship_spans = Some(serde_json::from_value(spans).unwrap());
    let b = agent_codex_update_impl(&db, first).unwrap();
    for (edit, direction) in [(&b, "undo"), (&a, "undo"), (&a, "redo"), (&b, "redo")] {
        replay(&db, &project, edit, direction).unwrap();
    }
    assert_eq!(codex_root_and_spans(&db, ENTRY)["version"], 7);
    let restored = rows(&db);
    let rows = restored.as_array().unwrap();
    let mut other = span(Some(OLD));
    other["traceId"] = json!("a");
    assert!(rows.contains(&other));
    assert!(rows.contains(&span(Some(NEW))));
}

#[test]
fn only_recorded_times_round_trip_after_renderer_delete() {
    for legacy in [true, false] {
        round_trip(Some(true), false, legacy);
    }
}

#[test]
fn only_recorded_times_round_trip_after_agent_delete() {
    for legacy in [true, false] {
        round_trip(Some(false), false, legacy);
    }
}

#[test]
fn body_edit_between_summary_and_consuming_update() {
    for legacy in [true, false] {
        round_trip(None, false, legacy);
    }
}

#[test]
fn two_recorded_times_leave_the_consuming_redo_in_conflict() {
    round_trip(None, true, true);
}
