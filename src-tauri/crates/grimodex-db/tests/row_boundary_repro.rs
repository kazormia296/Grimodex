use std::path::Path;

use grimodex_db::{
    revision_restore::{restore_scene_revision, RestoreSceneRevisionPayload},
    scene_body::{save_scene_body_bundle, SaveSceneBodyBundlePayload},
    Database,
};
use rusqlite::limits::Limit;
use serde_json::json;

#[test]
#[ignore = "手動再現: renderer の会話履歴集計と同じ IN 句"]
fn history_message_ids_fit_the_renderer_query() -> anyhow::Result<()> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    let limit = db.lock()?.limit(Limit::SQLITE_LIMIT_VARIABLE_NUMBER)?;
    eprintln!("SQLite variable limit: {limit}");
    for count in [32_766, 32_767] {
        let sql = format!(
            "select source_chat_message_id from codex_entries where source_chat_message_id in ({})",
            vec!["?"; count].join(", ")
        );
        let params = (0..count)
            .map(|i| json!(format!("m{i}")))
            .collect::<Vec<_>>();
        db.execute_renderer(&sql, &params, "all").map_err(|e| {
            anyhow::anyhow!(
                "{count} ids: {}",
                e.to_string().chars().take(80).collect::<String>()
            )
        })?;
        eprintln!("{count} ids: OK");
    }
    Ok(())
}

#[test]
#[ignore = "手動再現: 配置済みビートのプレビュー境界で版を復元"]
fn restore_scene_with_astral_character_at_preview_boundary() -> anyhow::Result<()> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    let prefix = "あ".repeat(59);
    let content = json!({"type":"doc","content":[{
        "type":"sceneBeat", "attrs":{"id":"b"},
        "content":[{"type":"text","text":format!("{prefix}𠮷") }]
    }]})
    .to_string();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, content, version)
             VALUES ('s', 'default-project', 'scene', '{}', 1)",
            [],
        )?;
        conn.execute(
            "INSERT INTO content_versions (id, entity_type, entity_id, content, version_number, snapshot_type)
             VALUES ('r', 'scene', 's', ?1, 1, 'auto')",
            [&content],
        )?;
        Ok(())
    })?;
    // 同じ本文・同じ版で、プレビューだけを変える。後者は JS の slice(0, 60) の出力。
    let mut payload = RestoreSceneRevisionPayload {
        request_id: "restore".into(),
        session_id: "session".into(),
        project_id: "default-project".into(),
        entity_type: "scene".into(),
        entity_id: "s".into(),
        revision_id: "r".into(),
        content,
        current_content: "{}".into(),
        expected_version: 1,
        char_count: 0,
        placed_beat_preview: Some(format!(r#"["{prefix}\ud842"]"#)),
    };
    let result = restore_scene_revision(&db, payload.clone());
    if result.is_err() {
        payload.placed_beat_preview = Some(json!([prefix]).to_string());
        let control = restore_scene_revision(&db, payload)?;
        eprintln!("control restored version {}", control.version);
    }
    assert_eq!(result?.version, 2);
    Ok(())
}

const DAMAGED: &str = r#"[{"id":"b","beatType":"free","collapsed":false,"pov":null,"content":[{"type":"text","text":"残すビート"}]}"#;

fn doc(text: &str) -> String {
    json!({"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"text","text":text}
    ]}]})
    .to_string()
}

fn scene_with_beats(stored: &str) -> anyhow::Result<(Database, SaveSceneBodyBundlePayload)> {
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, content, unplaced_beats_doc, version)
             VALUES ('s', 'default-project', 'scene', ?1, ?2, 1)",
            [doc("本文").as_str(), stored],
        )?;
        Ok(())
    })?;
    // LinearSceneBlock.rowBoundary.test.tsx で捕捉した空の列を渡す。
    let input = serde_json::from_value(json!({
        "projectId":"default-project", "sceneId":"s", "sessionId":"session",
        "requestId":"save", "eventUid":"save", "origin":"human", "baseVersion":1,
        "includeSidecars":true, "updatedAt":"2026-12-01T00:00:00Z",
        "contentJson":doc("追記本文"), "charCount":4, "docContentSize":6,
        "placedBeatPreview":"[]", "unplacedBeatsDoc":"[]", "authorshipSpans":[],
        "foreshadowSetups":[], "foreshadowPayoffs":[], "foreshadowBaseVersions":{},
        "annotationAnchors":[], "beatMentions":[], "beatPovOverrides":[]
    }))?;
    Ok((db, input))
}

#[test]
fn body_edit_preserves_unreadable_unplaced_beats() -> anyhow::Result<()> {
    let damaged = DAMAGED;
    let (db, input) = scene_with_beats(damaged)?;
    let result = save_scene_body_bundle(&db, input)?;
    assert_eq!(result.content_version, 2);
    db.with_conn(|conn| {
        let (content, beats): (String, String) = conn.query_row(
            "SELECT content, unplaced_beats_doc FROM tree_nodes WHERE id = 's'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(content, doc("追記本文"));
        assert_eq!(beats, damaged);
        Ok(())
    })
}

#[test]
fn body_edit_skips_unreadable_columns_and_preserves_preview() -> anyhow::Result<()> {
    for stored in [DAMAGED, "{}", "null", ""] {
        let (db, mut input) = scene_with_beats(stored)?;
        input.unplaced_beats_doc = stored.into();
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"UPDATE tree_nodes SET unplaced_beat_preview = '["残すビート"]' WHERE id = 's';
                   CREATE TRIGGER no_beat_write BEFORE UPDATE OF unplaced_beats_doc, unplaced_beat_preview
                   ON tree_nodes BEGIN SELECT RAISE(ABORT, 'unexpected beat write'); END;"#,
            )?;
            Ok(())
        })?;
        let result = save_scene_body_bundle(&db, input)?;
        assert_eq!(result.content_version, 2);
        assert_eq!(
            result.unplaced_beat_preview.as_deref(),
            Some(r#"["残すビート"]"#)
        );
        db.with_conn(|conn| {
            let beats: String = conn.query_row(
                "SELECT unplaced_beats_doc FROM tree_nodes WHERE id = 's'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(beats, stored);
            assert!(!conn.prepare(
                "SELECT 1 FROM narrative_field_authority WHERE entity_id = 's' AND field_path = '/unplacedBeatsDoc'",
            )?.exists([])?);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn body_edit_saves_empty_or_explicitly_cleared_beats() -> anyhow::Result<()> {
    for stored in ["[]", &format!("{DAMAGED}]")] {
        let (db, input) = scene_with_beats(stored)?;
        let result = save_scene_body_bundle(&db, input)?;
        assert_eq!(result.content_version, 2);
        db.with_conn(|conn| {
            let beats: String = conn.query_row(
                "SELECT unplaced_beats_doc FROM tree_nodes WHERE id = 's'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(beats, "[]");
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn body_edit_does_not_overwrite_another_windows_beats() -> anyhow::Result<()> {
    let (db, mut input) = scene_with_beats(DAMAGED)?;
    input.unplaced_beats_doc = DAMAGED.into();
    let other = r#"[{"id":"other"}]"#;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET unplaced_beats_doc = ?1, version = 2 WHERE id = 's'",
            [other],
        )?;
        Ok(())
    })?;
    let error = save_scene_body_bundle(&db, input).unwrap_err();
    assert!(error.to_string().contains("scene content conflict"));
    db.with_conn(|conn| {
        let row: (String, String, i64) = conn.query_row(
            "SELECT content, unplaced_beats_doc, version FROM tree_nodes WHERE id = 's'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(row, (doc("本文"), other.into(), 2));
        Ok(())
    })
}

#[test]
fn changed_beats_cannot_be_saved_over_unreadable_data() -> anyhow::Result<()> {
    let (db, mut input) = scene_with_beats(DAMAGED)?;
    input.unplaced_beats_doc = r#"[{"id":"new"}]"#.into();
    assert!(save_scene_body_bundle(&db, input).is_err());
    db.with_conn(|conn| {
        let row: (String, String, i64) = conn.query_row(
            "SELECT content, unplaced_beats_doc, version FROM tree_nodes WHERE id = 's'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(row, (doc("本文"), DAMAGED.into(), 1));
        Ok(())
    })
}
