use super::*;

#[test]
fn 本体の列を控えと再作成または対象外に分類する() -> anyhow::Result<()> {
    let db = test_db();
    for (table, captured, other) in [
        (
            "tree_nodes",
            "parent_id node_type title synopsis intent sort_order story_time_order story_time_label
             pov_character_id location_id chronicle_start_time chronicle_start_minute
             chronicle_start_granularity chronicle_end_time chronicle_end_minute
             chronicle_end_granularity chronicle_precision status content unplaced_beats_doc
             char_count aliases excluded_aliases",
            "context_mode source_uri source_mtime archived_at unplaced_beat_preview placed_beat_preview",
        ),
        (
            "codex_entries",
            "parent_id type name aliases excluded_aliases summary content icon tags_cache
             context_mode children_budget source_chat_message_id notes readings",
            "",
        ),
        (
            "snippets",
            "title content tags_cache content_source scene_id source_chat_message_id usage_count",
            "",
        ),
    ] {
        if table == "codex_entries" {
            assert!(captured.split_whitespace().any(|key| key == "context_mode"));
        }
        let mut expected: Vec<_> = captured
            .split_whitespace()
            .chain(other.split_whitespace())
            .chain(["id", "project_id", "version", "created_at", "updated_at"])
            .collect();
        expected.sort_unstable();
        let mut actual = db.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })?;
        actual.sort_unstable();
        assert_eq!(actual, expected, "{table}");
    }
    Ok(())
}

#[test]
fn 場面の作中日付は組で検証し狙いと別名は個別に復元する() -> anyhow::Result<()> {
    let db = test_db();
    for (key, value) in [
        ("chronicleStartTime", json!("100")),
        ("chronicleEndMinute", json!(1.5)),
        ("chronicleEndTime", json!(9_007_199_254_740_992_i64)),
        ("chronicleStartGranularity", json!("other")),
        ("chronicleEndGranularity", Value::Null),
        ("chroniclePrecision", json!("other")),
    ] {
        let mut payload = json!({
            "title": "場面", "body": "{}", "intent": "狙い", "aliases": 1,
            "excludedAliases": "[\"別名\"]", "chronicleStartTime": 100, "chronicleStartMinute": 15,
            "chronicleStartGranularity": "time", "chronicleEndTime": 200, "chronicleEndMinute": 30,
            "chronicleEndGranularity": "time", "chroniclePrecision": "approx"
        });
        if value.is_null() {
            payload.as_object_mut().expect("場面").remove(key);
        } else {
            payload[key] = value;
        }
        create(&db, structure_payload(key, "scene", payload))?;
        let result = restore(&db, restore_request(key))?;
        assert_eq!(result.broken_links, ["chronicle", "linksNotSaved"], "{key}");
        let rows = db.execute(
            "SELECT intent, aliases, excluded_aliases, chronicle_start_time, chronicle_start_minute,
                    chronicle_start_granularity, chronicle_end_time, chronicle_end_minute,
                    chronicle_end_granularity, chronicle_precision FROM tree_nodes WHERE id = ?1",
            &[json!(result.new_id)],
            "get",
        )?;
        assert_eq!(
            json!(rows[0]),
            json!({
                "intent": "狙い", "aliases": "[]", "excluded_aliases": "[\"別名\"]",
                "chronicle_start_time": null, "chronicle_start_minute": null,
                "chronicle_start_granularity": "none", "chronicle_end_time": null,
                "chronicle_end_minute": null, "chronicle_end_granularity": "none",
                "chronicle_precision": "exact"
            })
        );
    }
    Ok(())
}

#[test]
fn 場面の控えの未知の欄は読み飛ばして本文と狙いを復元する() -> anyhow::Result<()> {
    let db = test_db();
    create(
        &db,
        structure_payload(
            "extra",
            "scene",
            json!({
                "title": "場面", "body": "{}", "intent": "狙い",
                "chronicleUnreadable": true, "aliasesUnreadable": true, "futureField": true
            }),
        ),
    )?;
    let restored = restore(&db, restore_request("extra"))?;
    let rows = db.execute(
        "SELECT content, intent, aliases, excluded_aliases FROM tree_nodes WHERE id = ?1",
        &[json!(restored.new_id)],
        "get",
    )?;
    assert_eq!(rows[0]["content"], "{}");
    assert_eq!(rows[0]["intent"], "狙い");
    assert_eq!(rows[0]["aliases"], "[]");
    assert_eq!(rows[0]["excluded_aliases"], "[]");
    Ok(())
}

#[test]
fn 場面の読み取りの印に応じて作中日付と別名を一度ずつ知らせる() -> anyhow::Result<()> {
    let db = test_db();
    create(
        &db,
        structure_payload(
            "marked",
            "scene",
            json!({
                "title": "場面", "body": "{}", "chronicleUnreadable": true, "aliasesUnreadable": true
            }),
        ),
    )?;
    let restored = restore(&db, restore_request("marked"))?;
    assert_eq!(
        restored.broken_links,
        ["chronicle", "aliases", "linksNotSaved"]
    );
    assert_eq!(restore(&db, restore_request("marked"))?, restored);
    Ok(())
}

#[test]
fn 従来の場面の控えから未配置ビートを復元する() -> anyhow::Result<()> {
    let db = test_db();
    for (id, beats) in [("empty", "[]"), ("beats", r#"[{"id":"beat"}]"#)] {
        create(
            &db,
            structure_payload(
                id,
                "scene",
                json!({
                    "title": "場面", "body": "{}", "beats": beats
                }),
            ),
        )?;
        let restored = restore(&db, restore_request(id))?;
        assert_eq!(restored.broken_links, ["linksNotSaved"]);
        let rows = db.execute(
            "SELECT unplaced_beats_doc FROM tree_nodes WHERE id = ?1",
            &[json!(restored.new_id)],
            "get",
        )?;
        assert_eq!(rows[0]["unplaced_beats_doc"], beats);
    }
    Ok(())
}

#[test]
fn 項目と断片の出典は同じ作品の会話だけを参照する() -> anyhow::Result<()> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('other', '別作品');
             INSERT INTO chat_sessions (id, project_id) VALUES ('session', 'other');
             INSERT INTO chat_messages (id, session_id, role, content)
             VALUES ('foreign', 'session', 'assistant', '出典');",
        )?;
        Ok(())
    })?;
    for (kind, table, column, default) in [
        ("codex-entry", "codex_entries", "tags_cache", Value::Null),
        ("snippet", "snippets", "usage_count", json!(0)),
    ] {
        for message in ["foreign", "absent"] {
            let id = format!("{kind}-{message}");
            create(
                &db,
                structure_payload(
                    &id,
                    kind,
                    json!({
                        "category": "lore", "contextMode": "mentioned", "name": "項目", "title": "断片",
                        "sourceChatMessageId": message, "tagsCache": [], "usageCount": "2"
                    }),
                ),
            )?;
            let result = restore(&db, restore_request(&id))?;
            assert_eq!(result.broken_links, ["sourceChatMessage", "linksNotSaved"]);
            assert_eq!(restore(&db, restore_request(&id))?, result);
            let rows = db.execute(
                &format!("SELECT source_chat_message_id, {column} FROM {table} WHERE id = ?1"),
                &[json!(result.new_id)],
                "get",
            )?;
            assert_eq!(rows[0]["source_chat_message_id"], Value::Null);
            assert_eq!(rows[0][column], default);
        }
    }
    Ok(())
}
