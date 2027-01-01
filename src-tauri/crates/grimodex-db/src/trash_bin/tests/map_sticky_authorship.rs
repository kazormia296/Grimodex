use super::*;

const BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"abc"}]}]}"#;

fn setup_board(db: &Database) {
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO map_boards(id,project_id) VALUES('board','default-project');
             INSERT INTO map_ai_branches(id,board_id,prompt) VALUES('branch-1','board','p');",
        )?;
        Ok(())
    })
    .expect("seed board and branch");
}

fn trash_sticky(db: &Database, item_id: &str, control: Value) {
    let mut payload = json!({
        "originalId": "sticky-1",
        "boardId": "board",
        "title": null,
        "body": BODY,
        "previewText": "abc",
        "paletteId": "post-it-playful",
        "colorSlot": 0,
        "x": 10.0,
        "y": 20.0,
        "pinned": false,
        "zIndex": 0
    });
    if let (Value::Object(base), Value::Object(extra)) = (&mut payload, control) {
        base.extend(extra);
    }
    create(
        db,
        TrashBinCreatePayload {
            id: Some(item_id.to_string()),
            link_receipt_id: None,
            project_id: PROJECT.to_string(),
            kind: "structure-item".to_string(),
            sub_kind: "map-sticky".to_string(),
            origin_scene_id: None,
            origin_codex_id: None,
            preview_text: "abc".to_string(),
            preview_meta: None,
            payload: payload.to_string(),
            char_count: 3,
            is_interesting: false,
            deleted_at: Some("2027-01-01T00:00:00Z".to_string()),
        },
    )
    .expect("create map sticky trash item");
}

fn restored_sticky_id(db: &Database, item_id: &str) -> String {
    let id = restore_id("map-sticky", item_id);
    let count: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM map_stickies WHERE id = ?1",
                [&id],
                |row| row.get(0),
            )?)
        })
        .expect("count restored sticky");
    assert_eq!(count, 1);
    id
}

fn spans_of(db: &Database, sticky_id: &str) -> Vec<(String, i64, i64)> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT source, from_pos, to_pos FROM authorship_spans
              WHERE sticky_id = ?1 ORDER BY id",
        )?;
        let rows = stmt
            .query_map([sticky_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })
    .expect("read spans")
}

fn sticky_ai(db: &Database, sticky_id: &str) -> (i64, Option<String>) {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT ai_derived, ai_branch_id FROM map_stickies WHERE id = ?1",
            [sticky_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })
    .expect("read AI marks")
}

#[test]
fn restores_ai_mark_branch_and_spans_from_the_control() {
    let db = test_db();
    setup_board(&db);
    trash_sticky(
        &db,
        "trash-ai",
        json!({
            "aiDerived": 1,
            "aiBranchId": "branch-1",
            "authorshipSpans": [{
                "source": "ai", "fromPos": 0, "toPos": 4,
                "model": "m", "timestamp": "t", "chatMsgId": null, "traceId": null
            }]
        }),
    );
    restore(&db, restore_request("trash-ai")).expect("restore AI sticky");
    let id = restored_sticky_id(&db, "trash-ai");
    assert_eq!(sticky_ai(&db, &id), (1, Some("branch-1".to_string())));
    assert_eq!(spans_of(&db, &id), vec![("ai".to_string(), 0, 4)]);
}

#[test]
fn keeps_the_ai_mark_but_drops_the_branch_when_it_is_gone() {
    let db = test_db();
    setup_board(&db);
    trash_sticky(
        &db,
        "trash-gone",
        json!({
            "aiDerived": 1,
            "aiBranchId": "branch-deleted",
            "authorshipSpans": [{
                "source": "ai", "fromPos": 0, "toPos": 3,
                "model": null, "timestamp": null, "chatMsgId": null, "traceId": null
            }]
        }),
    );
    restore(&db, restore_request("trash-gone")).expect("restore without branch");
    let id = restored_sticky_id(&db, "trash-gone");
    assert_eq!(sticky_ai(&db, &id), (1, None));
    assert_eq!(spans_of(&db, &id), vec![("ai".to_string(), 0, 3)]);
}

/// 本文の一続き：文字と、AI・不明の印（source・model・timestamp）。
type Run<'a> = (&'a str, Option<(&'a str, &'a str, &'a str)>);

fn body_with(runs: &[Run<'_>]) -> String {
    let content: Vec<Value> = runs
        .iter()
        .map(|(text, mark)| {
            let mut node = json!({ "type": "text", "text": text });
            if let Some((source, timestamp, model)) = mark {
                node["marks"] = json!([{
                    "type": "authorship",
                    "attrs": { "source": source, "timestamp": timestamp, "model": model }
                }]);
            }
            node
        })
        .collect();
    json!({ "type": "doc", "content": [{ "type": "paragraph", "content": content }] }).to_string()
}

#[test]
fn restores_an_old_control_from_the_body_ai_marks() {
    let db = test_db();
    setup_board(&db);
    let body = body_with(&[("abc", Some(("ai", "t", "m")))]);
    trash_sticky(&db, "trash-old-ai", json!({ "body": body }));
    restore(&db, restore_request("trash-old-ai")).expect("restore old AI item");
    let id = restored_sticky_id(&db, "trash-old-ai");
    assert_eq!(sticky_ai(&db, &id), (1, None));
    assert_eq!(spans_of(&db, &id), vec![("ai".to_string(), 0, 3)]);
}

#[test]
fn an_old_control_counts_only_the_ai_part_of_a_partly_edited_body() {
    let db = test_db();
    setup_board(&db);
    let body = body_with(&[("ab", Some(("ai", "t", "m"))), ("c", None)]);
    trash_sticky(&db, "trash-old-partly", json!({ "body": body }));
    restore(&db, restore_request("trash-old-partly")).expect("restore partly edited item");
    let id = restored_sticky_id(&db, "trash-old-partly");
    assert_eq!(spans_of(&db, &id), vec![("ai".to_string(), 0, 2)]);
}

#[test]
fn an_old_control_without_body_marks_restores_as_human_with_no_rows() {
    let db = test_db();
    setup_board(&db);
    trash_sticky(&db, "trash-old-human", json!({}));
    restore(&db, restore_request("trash-old-human")).expect("restore old human item");
    let id = restored_sticky_id(&db, "trash-old-human");
    assert_eq!(sticky_ai(&db, &id), (0, None));
    assert!(spans_of(&db, &id).is_empty());
}

#[test]
fn restores_a_human_sticky_with_an_empty_span_list_as_human() {
    let db = test_db();
    setup_board(&db);
    trash_sticky(
        &db,
        "trash-human",
        json!({ "aiDerived": 0, "aiBranchId": null, "authorshipSpans": [] }),
    );
    restore(&db, restore_request("trash-human")).expect("restore human sticky");
    let id = restored_sticky_id(&db, "trash-human");
    assert_eq!(sticky_ai(&db, &id), (0, None));
    assert!(spans_of(&db, &id).is_empty());
}

#[test]
fn a_purged_trash_item_takes_its_marks_with_it() {
    let db = test_db();
    setup_board(&db);
    trash_sticky(
        &db,
        "trash-purged",
        json!({
            "aiDerived": 1,
            "aiBranchId": "branch-1",
            "authorshipSpans": [{
                "source": "ai", "fromPos": 0, "toPos": 3,
                "model": null, "timestamp": null, "chatMsgId": null, "traceId": null
            }]
        }),
    );
    delete(&db, "trash-purged".to_string()).expect("purge trash item");
    let remaining = list(&db, PROJECT.to_string(), None).expect("list trash");
    assert!(remaining
        .iter()
        .all(|row| !row.to_string().contains("authorshipSpans")));
    let spans: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM authorship_spans", [], |row| row.get(0))?)
        })
        .expect("count spans");
    assert_eq!(spans, 0);
}

#[test]
fn counts_an_astral_character_as_two_utf16_units() {
    let db = test_db();
    setup_board(&db);
    // 「𠮷」は UTF-16 で 2 単位。保存時の数え方（String.length）と同じ 3 になる。
    let body = body_with(&[("𠮷野", Some(("ai", "t", "m")))]);
    trash_sticky(&db, "trash-astral", json!({ "body": body }));
    restore(&db, restore_request("trash-astral")).expect("restore astral item");
    let id = restored_sticky_id(&db, "trash-astral");
    assert_eq!(spans_of(&db, &id), vec![("ai".to_string(), 0, 3)]);
}

#[test]
fn drops_a_branch_that_exists_only_on_another_board() {
    let db = test_db();
    setup_board(&db);
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO map_boards(id,project_id) VALUES('board-2','default-project');
             INSERT INTO map_ai_branches(id,board_id,prompt) VALUES('branch-2','board-2','p');",
        )?;
        Ok(())
    })
    .expect("seed second board");
    trash_sticky(
        &db,
        "trash-other-board",
        json!({ "aiDerived": 1, "aiBranchId": "branch-2", "authorshipSpans": [] }),
    );
    restore(&db, restore_request("trash-other-board")).expect("restore other-board branch");
    let id = restored_sticky_id(&db, "trash-other-board");
    assert_eq!(sticky_ai(&db, &id), (1, None));
}
