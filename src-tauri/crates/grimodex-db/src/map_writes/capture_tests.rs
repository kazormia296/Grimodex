use super::{apply_map_write, tests::fixture, Database, MapWritePayload};
use serde_json::{json, Value};

fn delete(board: bool) -> Value {
    json!({
        "kind":"delete-capture", "requestId":"delete", "eventUid":"delete", "sessionId":"s",
        "projectId":"p1", "boardId":"board-1", "targetType":if board {"board"} else {"selection"},
        "stickyIds":if board {vec![]} else {vec!["sticky-1"]}, "positionIds":[]
    })
}

fn write(db: &Database, payload: Value) -> anyhow::Result<Value> {
    apply_map_write(db, serde_json::from_value::<MapWritePayload>(payload)?)
}

fn replay(first: &Value, origin: &str, id: &str) -> Value {
    json!({
        "kind":if origin == "undo" {"restore-capture"} else {"delete-capture"},
        "requestId":id, "eventUid":id, "sessionId":"s", "origin":origin,
        "projectId":"p1", "boardId":"board-1", "captured":first["captured"],
        "originalTransactionId":first["maintenanceTransactionId"], "undoJournalId":first["undoJournalId"]
    })
}

fn sql(db: &Database, statement: &str) {
    db.with_conn(|c| {
        c.execute_batch(statement)?;
        Ok(())
    })
    .expect("seed");
}

fn scalar(db: &Database, statement: &str) -> String {
    db.with_conn(|c| Ok(c.query_row(statement, [], |r| r.get(0))?))
        .expect("read")
}

#[test]
fn capture_chains_from_native_board_creation() {
    let db = fixture();
    write(
        &db,
        json!({
            "kind":"create-board", "requestId":"create", "eventUid":"create", "sessionId":"s",
            "projectId":"p1", "board": {"id":"native","projectId":"p1","title":"Test","sortOrder":0,
                "mode":"free","viewportX":0,"viewportY":0,"viewportZoom":1,"showConfig":"{}",
                "colorBy":"none","createdAt":"then","updatedAt":"then"}
        }),
    )
    .expect("create board");
    let mut request = delete(true);
    request["boardId"] = json!("native");
    let receipt = write(&db, request).expect("delete created board");
    let mut undo = replay(&receipt, "undo", "undo");
    undo["boardId"] = json!("native");
    write(&db, undo).expect("restore created board");
}

#[test]
fn capture_chains_distinct_deletions_and_keeps_an_edit_in_a_new_capture() {
    let db = fixture();
    sql(&db, "INSERT INTO map_stickies(id,board_id) VALUES('other','board-1');
        INSERT INTO map_node_positions(id,board_id,node_ref_type,sticky_id,x,y) VALUES('pos','board-1','sticky','other',1,2);");
    let first = write(&db, delete(false)).expect("delete");
    let mut second = delete(false);
    second["requestId"] = json!("second");
    second["eventUid"] = json!("second");
    second["stickyIds"] = json!(["other"]);
    write(&db, second).expect("delete another sticky");
    write(&db, replay(&first, "undo", "undo")).expect("restore");
    sql(&db, "UPDATE map_stickies SET body='edited'");
    let mut again = delete(false);
    again["requestId"] = json!("new");
    again["eventUid"] = json!("new");
    let receipt = write(&db, again).expect("delete after edit");
    write(&db, replay(&receipt, "undo", "undo-again")).expect("restore edited");
    assert_eq!(scalar(&db, "SELECT body FROM map_stickies"), "edited");
}

#[test]
fn capture_covers_every_transitive_cascade_from_the_schema() {
    let db = fixture();
    let first = write(&db, delete(true)).expect("capture board");
    let captured: Value =
        serde_json::from_str(first["captured"].as_str().expect("opaque rows")).expect("decode");
    let tables = db
        .with_conn(|c| {
            let mut stmt = c.prepare(
                "WITH RECURSIVE children(name) AS (
                VALUES ('map_boards'), ('map_stickies'), ('map_node_positions')
                UNION SELECT t.name FROM sqlite_schema t, pragma_foreign_key_list(t.name) fk
                  JOIN children ON children.name = fk.\"table\"
                 WHERE t.type = 'table' AND fk.on_delete = 'CASCADE'
             ) SELECT name FROM children ORDER BY name",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .expect("schema");
    let mut covered: Vec<_> = captured["rows"]
        .as_object()
        .expect("rows")
        .keys()
        .cloned()
        .collect();
    covered.sort();
    assert_eq!(covered, tables);
}

#[test]
fn capture_preserves_ai_spans_pins_and_live_endpoint_across_replays() {
    let db = fixture();
    sql(&db, "INSERT INTO chat_sessions(id,project_id) VALUES('chat','p1');
        INSERT INTO chat_messages(id,session_id,role,content) VALUES('msg','chat','assistant','sample');
        INSERT INTO map_ai_branches(id,board_id,prompt) VALUES('branch','board-1','prompt');
        UPDATE map_stickies SET ai_branch_id='branch',ai_derived=1,source_chat_message_id='msg';
        INSERT INTO authorship_spans(id,sticky_id,from_pos,to_pos,source,trace_id) VALUES('span','sticky-1',0,2,'ai','trace');
        INSERT INTO chat_session_pinned_codex(id,session_id,sticky_id) VALUES('pin','chat','sticky-1');
        INSERT INTO map_node_positions(id,board_id,node_ref_type,ai_branch_id,x,y) VALUES('other','board-1','ai_branch','branch',1,2);
        INSERT INTO map_edges(id,board_id,from_position_id,to_position_id,forward_label) VALUES('edge','board-1','other','position-1','test label');");
    let first = write(&db, delete(false)).expect("capture sticky");
    assert_eq!(
        scalar(&db, "SELECT CAST(count(*) AS TEXT) FROM map_edges"),
        "0"
    );
    assert_eq!(scalar(&db, "SELECT id FROM map_node_positions"), "other");
    assert!(!scalar(
        &db,
        "SELECT tombstone_json FROM idempotency_requests WHERE request_id='delete'"
    )
    .contains("test label"));
    for id in ["first", "second"] {
        let undo = replay(&first, "undo", id);
        let result = write(&db, undo.clone()).expect("undo");
        assert_eq!(result["skippedCount"], 0);
        assert_eq!(write(&db, undo).expect("retry"), result);
        assert_eq!(scalar(&db, "SELECT s.ai_derived||s.ai_branch_id||s.source_chat_message_id||a.source||a.trace_id||p.id||e.forward_label
            FROM map_stickies s JOIN authorship_spans a ON a.sticky_id=s.id JOIN chat_session_pinned_codex p ON p.sticky_id=s.id
            JOIN map_node_positions n ON n.sticky_id=s.id JOIN map_edges e ON e.to_position_id=n.id"), "1branchmsgaitracepintest label");
        if id == "first" {
            write(&db, replay(&first, "redo", "redo")).expect("redo");
        }
    }
    sql(&db, "UPDATE map_stickies SET body='edited'");
    assert!(write(&db, replay(&first, "redo", "after-edit"))
        .unwrap_err()
        .to_string()
        .contains("version conflict"));
    assert_eq!(scalar(&db, "SELECT body FROM map_stickies"), "edited");
}

#[test]
fn capture_skips_missing_references_and_counts_dependents() {
    let db = fixture();
    sql(&db, "INSERT INTO codex_entries(id, project_id, name, type) VALUES('c','p1','C','character');
        INSERT INTO map_node_positions(id,board_id,node_ref_type,codex_entry_id,x,y) VALUES('codex','board-1','codex','c',1,2);
        INSERT INTO map_edges(id,board_id,from_position_id,to_position_id) VALUES('edge','board-1','codex','position-1');");
    let first = write(&db, delete(true)).expect("delete");
    sql(&db, "DELETE FROM codex_entries WHERE id='c'");
    let result = write(&db, replay(&first, "undo", "undo")).expect("undo");
    assert_eq!(result["skippedCount"], 2);
    assert_eq!(result["missingEdgeCount"], 1);
    assert_eq!(
        scalar(&db, "SELECT id FROM map_node_positions"),
        "position-1"
    );
}

#[test]
fn capture_counts_a_selection_with_no_remaining_root() {
    let db = fixture();
    sql(&db, "INSERT INTO chat_sessions(id,project_id) VALUES('chat','p1');
        INSERT INTO chat_messages(id,session_id,role,content) VALUES('msg','chat','assistant','sample');
        UPDATE map_stickies SET source_chat_message_id='msg',ai_derived=1;");
    let first = write(&db, delete(false)).expect("delete");
    sql(&db, "DELETE FROM chat_messages WHERE id='msg'");
    let undo = replay(&first, "undo", "undo");
    let result = write(&db, undo.clone()).expect("missing source");
    assert_eq!(result["skippedCount"], 2);
    assert_eq!(write(&db, undo).expect("retry"), result);
    assert_eq!(
        scalar(&db, "SELECT CAST(count(*) AS TEXT) FROM map_stickies"),
        "0"
    );
}

#[test]
fn capture_position_only_preserves_sticky_and_checks_other_endpoint_owner() {
    let db = fixture();
    sql(&db, "INSERT INTO map_stickies(id,board_id) VALUES('other','board-1');
        INSERT INTO map_node_positions(id,board_id,node_ref_type,sticky_id,x,y) VALUES('pos','board-1','sticky','other',1,2);
        INSERT INTO map_edges(id,board_id,from_position_id,to_position_id) VALUES('edge','board-1','pos','position-1');");
    let mut request = delete(false);
    request["stickyIds"] = json!([]);
    request["positionIds"] = json!(["position-1"]);
    let first = write(&db, request).expect("delete position");
    assert_eq!(
        scalar(&db, "SELECT CAST(count(*) AS TEXT) FROM map_stickies"),
        "2"
    );
    sql(
        &db,
        "UPDATE map_node_positions SET board_id='board-2' WHERE id='pos'",
    );
    let undo = replay(&first, "undo", "undo");
    assert!(write(&db, undo.clone()).is_err());
    assert_eq!(scalar(&db, "SELECT id FROM map_node_positions"), "pos");
    sql(&db, "DELETE FROM map_node_positions WHERE id='pos'");
    let restored = write(&db, undo).expect("restore without edge");
    assert_eq!(restored["skippedCount"], 1);
    assert_eq!(
        scalar(&db, "SELECT id FROM map_node_positions"),
        "position-1"
    );
}

#[test]
fn capture_rejects_conflicting_child_before_restoring_any_row() {
    let db = fixture();
    let first = write(&db, delete(true)).expect("delete");
    sql(
        &db,
        "INSERT INTO map_stickies(id,board_id,title) VALUES('sticky-1','board-2','kept')",
    );
    assert!(write(&db, replay(&first, "undo", "undo")).is_err());
    assert_eq!(scalar(&db, "SELECT id FROM map_boards"), "board-2");
    assert_eq!(scalar(&db, "SELECT title FROM map_stickies"), "kept");
}

#[test]
fn capture_rejects_foreign_scope_changed_marks_and_unknown_keys() {
    let db = fixture();
    let first = write(&db, delete(true)).expect("delete");
    let mut undo = replay(&first, "undo", "undo");
    undo["projectId"] = json!("p2");
    assert!(write(&db, undo.clone()).is_err());
    undo["projectId"] = json!("p1");
    for (key, value) in [
        ("board_id", json!("board-2")),
        ("ai_derived", json!(1)),
        ("extra", json!(0)),
    ] {
        let mut captured: Value =
            serde_json::from_str(first["captured"].as_str().expect("rows")).expect("decode");
        captured["rows"]["map_stickies"][0][key] = value;
        undo["captured"] = json!(captured.to_string());
        assert!(write(&db, undo.clone()).is_err());
    }
    assert_eq!(scalar(&db, "SELECT id FROM map_boards"), "board-2");
}

#[test]
fn capture_keeps_board_and_reports_branch_insert_failure() {
    let db = fixture();
    sql(
        &db,
        "INSERT INTO map_ai_branches(id,board_id,prompt) VALUES('branch','board-1','prompt');",
    );
    let first = write(&db, delete(true)).expect("delete");
    sql(&db, "CREATE TRIGGER fail_branch BEFORE INSERT ON map_ai_branches BEGIN SELECT RAISE(ABORT,'branch failed'); END;");
    let response = write(&db, replay(&first, "undo", "undo")).expect("restore board");
    assert_eq!(response["branchFailed"], true);
    assert_eq!(response["skippedCount"], 1);
    assert_eq!(
        scalar(&db, "SELECT title FROM map_boards WHERE id='board-1'"),
        "Board"
    );
}
