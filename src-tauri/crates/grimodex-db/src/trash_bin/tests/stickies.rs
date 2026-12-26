use super::*;

fn sticky_fields() -> Value {
    json!({
        "body": "付箋の本文",
        "paletteId": "post-it-playful",
        "colorSlot": 2,
        "inlineOffset": 12.5,
        "blockOffset": -3.25,
        "zIndex": 4
    })
}

fn list_stickies(db: &Database, key: &str) -> Vec<editor_stickies::Entry> {
    editor_stickies::list(db, PROJECT.to_string(), key.to_string()).expect("list Editor stickies")
}

#[test]
fn restores_stickies_for_scene_codex_base_and_snippet() {
    let db = test_db();
    let expected = json!([
        sticky_fields(),
        {
            "body": "別の付箋",
            "paletteId": "paper",
            "colorSlot": 0,
            "inlineOffset": -14.5,
            "blockOffset": 3.25,
            "zIndex": -1
        },
        {
            "body": "同じ zIndex の付箋",
            "paletteId": "muted",
            "colorSlot": 5,
            "inlineOffset": 0.0,
            "blockOffset": 1.0,
            "zIndex": 4
        }
    ]);
    let mut captured = expected.clone();
    captured[0]["id"] = json!("old-sticky");
    captured[0]["documentKey"] = json!("snippet:old-snippet");
    captured[0]["version"] = json!(9);
    for (item_id, sub_kind, key, mut value) in [
        (
            "trash-1",
            "scene",
            "tree:database:restored-scene%3Atrash-1",
            json!({ "title": "Scene", "body": "{}" }),
        ),
        (
            "trash-2",
            "codex-entry",
            "codex:restored-codex-entry%3Atrash-2:base",
            json!({ "name": "Codex", "category": "lore" }),
        ),
        (
            "trash-3",
            "snippet",
            "snippet:restored-snippet%3Atrash-3",
            json!({ "title": "Snippet" }),
        ),
    ] {
        value["stickies"] = captured.clone();
        create(&db, structure_payload(item_id, sub_kind, value)).expect("capture Trash row");
        let restored = restore(&db, restore_request(item_id)).expect("restore owner and stickies");
        assert!(!restored.broken_links.iter().any(|link| link == "stickies"));

        let stickies = list_stickies(&db, key);
        assert_eq!(stickies.len(), 3);
        for (sticky, index) in stickies.iter().zip([1usize, 0, 2]) {
            assert_eq!(sticky.id, format!("restored-sticky:{item_id}:{index:04}"));
            assert_eq!(sticky.project_id, PROJECT);
            assert_eq!(sticky.document_key, key);
            assert_eq!(sticky.version, 0);
            assert_eq!(
                json!({
                    "body": sticky.body,
                    "paletteId": sticky.palette_id,
                    "colorSlot": sticky.color_slot,
                    "inlineOffset": sticky.inline_offset,
                    "blockOffset": sticky.block_offset,
                    "zIndex": sticky.z_index,
                }),
                expected[index]
            );
            if sub_kind == "codex-entry" {
                let owner = db
                    .with_conn(|conn| {
                        Ok(conn.query_row(
                            "SELECT codex_entry_id, phase_id FROM editor_stickies WHERE id = ?1",
                            params![sticky.id],
                            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                        )?)
                    })
                    .expect("read Codex sticky owner");
                assert_eq!(owner, (restored.new_id.clone(), None));
            }
        }
    }
}

#[test]
fn codex_delete_付箋の控えを復元する() -> anyhow::Result<()> {
    let db = test_db();
    for (item, extra, expected) in [
        ("legacy", json!({}), vec!["linksNotSaved"]),
        (
            "future",
            json!({ "futureField": true }),
            vec!["linksNotSaved"],
        ),
        (
            "partial",
            json!({ "stickiesUnreadable": true }),
            vec!["stickies", "linksNotSaved"],
        ),
    ] {
        let mut payload = extra;
        payload["name"] = json!(item);
        payload["category"] = json!("lore");
        payload["contextMode"] = json!("mentioned");
        payload["stickies"] = json!([sticky_fields()]);
        create(&db, structure_payload(item, "codex-entry", payload))?;
        let restored = restore(&db, restore_request(item))?;
        assert_eq!(restored.broken_links, expected, "{item}");
        let notes = list_stickies(&db, &format!("codex:restored-codex-entry%3A{item}:base"));
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].body, "付箋の本文");
    }
    Ok(())
}

#[test]
fn skips_bad_elements_and_records_each_broken_link_across_replay() {
    let db = test_db();
    let item_id = "trash-mixed";
    let mut wrong_type = sticky_fields();
    wrong_type["inlineOffset"] = json!("12.5");
    let mut negative_color = sticky_fields();
    negative_color["colorSlot"] = json!(-1);
    let mut empty_body = sticky_fields();
    empty_body["body"] = json!("");
    create(
        &db,
        structure_payload(
            item_id,
            "scene",
            json!({
                "title": "Scene",
                "body": "{}",
                "stickies": [null, {}, sticky_fields(), wrong_type, negative_color, empty_body]
            }),
        ),
    )
    .expect("capture mixed stickies");

    let restored = restore(&db, restore_request(item_id)).expect("restore mixed stickies");
    let marks = [
        "stickies",
        "stickies",
        "stickies",
        "stickies",
        "stickies",
        "linksNotSaved",
    ];
    assert_eq!(restored.broken_links, marks);
    let key = "tree:database:restored-scene%3Atrash-mixed";
    let before_replay = list_stickies(&db, key);
    assert_eq!(before_replay.len(), 1);
    assert_eq!(before_replay[0].id, "restored-sticky:trash-mixed:0002");
    assert_eq!(before_replay[0].body, "付箋の本文");

    let changes = db
        .execute(
            "SELECT payload FROM change_events WHERE op_type = 'trash.restore'",
            &[],
            "get",
        )
        .expect("read restore change record");
    let record: Value = serde_json::from_str(changes[0]["payload"].as_str().expect("payload"))
        .expect("parse restore change record");
    assert_eq!(
        record,
        json!({
            "requestId": "restore-request:trash-mixed",
            "itemId": item_id,
            "subKind": "scene",
            "newId": "restored-scene:trash-mixed",
            "brokenLinks": marks
        })
    );

    let replay = restore(&db, restore_request(item_id)).expect("replay restore");
    assert_eq!(replay, restored);
    assert_eq!(list_stickies(&db, key), before_replay);
}

#[test]
fn handles_missing_null_and_non_array_stickies_and_ignores_grid_chapter_stickies() {
    let db = test_db();
    for (item_id, sub_kind, stickies, expected_broken) in [
        ("missing", "scene", None, false),
        ("null", "scene", Some(Value::Null), false),
        ("not-array", "scene", Some(json!({})), true),
        (
            "chapter",
            "grid-chapter",
            Some(json!([sticky_fields()])),
            false,
        ),
    ] {
        let mut value = json!({ "title": "Restored", "body": "{}" });
        if let Some(stickies) = stickies {
            value["stickies"] = stickies;
        }
        create(&db, structure_payload(item_id, sub_kind, value)).expect("capture Trash row");
        let restored = restore(&db, restore_request(item_id)).expect("restore structure");
        assert_eq!(
            restored.broken_links.iter().any(|link| link == "stickies"),
            expected_broken,
            "{item_id}"
        );
    }
    let count = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM editor_stickies WHERE project_id = ?1",
                [PROJECT],
                |row| row.get::<_, i64>(0),
            )?)
        })
        .expect("count Editor stickies");
    assert_eq!(count, 0);
}

#[test]
fn sticky_insert_failure_rolls_back_owner_and_previous_stickies() {
    let db = test_db();
    let item_id = "trash-sticky-failure";
    create(
        &db,
        structure_payload(
            item_id,
            "snippet",
            json!({ "title": "Snippet", "stickies": [sticky_fields(), sticky_fields()] }),
        ),
    )
    .expect("capture Trash row");
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TRIGGER fail_restore_sticky
               BEFORE INSERT ON editor_stickies
               WHEN NEW.id = 'restored-sticky:trash-sticky-failure:0001'
             BEGIN
               SELECT RAISE(ABORT, 'forced sticky insert failure');
             END;",
        )?;
        Ok(())
    })
    .expect("install failure trigger");

    let error = restore(&db, restore_request(item_id)).expect_err("fail the restore");
    assert!(error.to_string().contains("forced sticky insert failure"));
    assert!(list_stickies(&db, "snippet:restored-snippet%3Atrash-sticky-failure").is_empty());
    assert_eq!(
        list(&db, PROJECT.to_string(), None)
            .expect("list Trash")
            .len(),
        1
    );
    let owner = db
        .execute(
            "SELECT id FROM snippets WHERE id = 'restored-snippet:trash-sticky-failure'",
            &[],
            "get",
        )
        .expect("find restored snippet");
    assert!(owner.is_empty());
}

#[test]
fn encodes_document_id_as_encode_uri_component() {
    assert_eq!(
        editor_stickies::encode_component("AZaz09-_.!~*'() 日本語:%/+#?@[]"),
        "AZaz09-_.!~*'()%20%E6%97%A5%E6%9C%AC%E8%AA%9E%3A%25%2F%2B%23%3F%40%5B%5D"
    );
}
