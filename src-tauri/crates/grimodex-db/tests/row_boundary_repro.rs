use std::path::Path;

use grimodex_db::{
    scene_body::{save_scene_body_bundle, SaveSceneBodyBundlePayload},
    Database,
};
use serde_json::json;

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
    for stored in [DAMAGED, "{}", "null", "", "[]\0x", r#"["\ud842",]"#] {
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

const LONE_SURROGATE: &str = r#"[{"id":"b","beatType":"free","collapsed":false,"pov":null,"content":[{"type":"text","text":"\ud842"}]}]"#;

#[test]
fn body_edit_saves_lone_surrogate_escapes_verbatim() -> anyhow::Result<()> {
    let (db, mut input) = scene_with_beats("[]")?;
    input.unplaced_beats_doc = LONE_SURROGATE.into();
    save_scene_body_bundle(&db, input)?;
    db.with_conn(|conn| {
        let beats: String = conn.query_row(
            "SELECT unplaced_beats_doc FROM tree_nodes WHERE id = 's'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(beats, LONE_SURROGATE);
        Ok(())
    })
}

#[test]
fn body_edit_saves_empty_or_explicitly_cleared_beats() -> anyhow::Result<()> {
    for stored in ["[]", &format!("{DAMAGED}]"), LONE_SURROGATE] {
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
fn unchanged_unreadable_beats_still_require_the_current_version() -> anyhow::Result<()> {
    let (db, mut input) = scene_with_beats(DAMAGED)?;
    input.unplaced_beats_doc = DAMAGED.into();
    input.base_version = Some(0);
    let error = save_scene_body_bundle(&db, input).unwrap_err();
    assert!(error.to_string().contains("scene content conflict"));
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
