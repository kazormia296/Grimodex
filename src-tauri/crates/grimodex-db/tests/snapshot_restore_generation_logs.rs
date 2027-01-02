#[path = "../test-support/snapshot_restore.rs"]
mod support;

use grimodex_db::project_snapshots::*;
use grimodex_db::Database;
use serde_json::{json, Value};

fn fixture() -> anyhow::Result<Database> {
    let db = Database::new(":memory:".as_ref())?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id) VALUES ('p'), ('other');
             INSERT INTO tree_nodes(id, project_id, node_type, title) VALUES ('s','p','scene','A');
             INSERT INTO generation_logs(id, project_id, scene_node_id, kind, instruction, prompt_full, trace_id)
             VALUES ('g','p','s','inline-ai','I','P','t'),
                    ('control','other',NULL,'beat','C','C','u');",
        )?;
        Ok(())
    })?;
    support::seed_restore_prerequisites(&db, "p", "session");
    Ok(db)
}

fn snapshot() -> CreateProjectSnapshotPayload {
    CreateProjectSnapshotPayload {
        project_id: "p".into(),
        snapshot_id: "snap".into(),
        name: "A".into(),
        description: None,
        created_at: "2026-08-23T00:00:00.000Z".into(),
        tree_rows: vec![],
        codex_rows: vec![],
        snippet_rows: vec![],
        version_ids: vec![],
    }
}

fn body_restore(inserts: Vec<SnapshotInsertPlan>) -> ApplyProjectSnapshotRestorePayload {
    ApplyProjectSnapshotRestorePayload {
        request_id: "req".into(),
        session_id: "session".into(),
        project_id: "p".into(),
        snapshot_id: "snap".into(),
        scopes: vec![RestoreScope::Body],
        inserts,
    }
}

#[test]
fn body_restore_preserves_generated_passage_input() -> anyhow::Result<()> {
    let db = fixture()?;
    let content = json!({"type":"doc","content":[{"type":"paragraph","content":[{
        "type":"text","text":"X","marks":[{"type":"authorship","attrs":{"source":"ai","traceId":"t"}}]
    }]}]}).to_string();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET content = ?1, char_count = 1 WHERE id = 's'",
            [&content],
        )?;
        conn.execute_batch(
            "INSERT INTO content_versions(id, entity_type, entity_id, content, version_number, snapshot_type)
             SELECT 'v','scene',id,content,1,'manual' FROM tree_nodes WHERE id='s';
             INSERT INTO authorship_spans(id, node_id, from_pos, to_pos, source, trace_id)
             VALUES ('a','s',1,2,'ai','t');",
        )?;
        Ok(())
    })?;
    let snap = json!({"snapshot_id":"snap","node_id":"s","node_type":"scene","title":"A",
                      "sort_order":"a0","status":"outline","body_version_id":"v","char_count":1});
    create_project_snapshot(
        &db,
        CreateProjectSnapshotPayload {
            tree_rows: vec![serde_json::from_value(snap)?],
            version_ids: vec!["v".into()],
            ..snapshot()
        },
    )?;
    let ctx =
        project_snapshot_restore_context(&db, "p".into(), "snap".into(), vec![RestoreScope::Body])?;
    let aux = |scope: &str| -> Value {
        let raw = &ctx
            .aux_rows
            .iter()
            .find(|row| row.scope == scope)
            .unwrap()
            .payload_json;
        serde_json::from_str::<Value>(raw).unwrap()["rows"][0].clone()
    };
    assert_eq!(aux("generation_logs")["prompt_full"], "P");
    // The renderer proposes the scene and span, not a second copy of the prompt.
    let mut scene = ctx.tree_rows[0].clone();
    for key in ["snapshot_id", "node_id", "body_version_id"] {
        scene.remove(key);
    }
    scene.extend(serde_json::from_value::<RawRow>(json!({
        "id":"s", "project_id":"p", "content":content,
        "unplaced_beat_preview":null, "placed_beat_preview":null
    }))?);
    let request = body_restore(vec![
        SnapshotInsertPlan {
            table: SnapshotRestoreTable::TreeNodes,
            mode: SnapshotInsertMode::Insert,
            row: scene,
        },
        SnapshotInsertPlan {
            table: SnapshotRestoreTable::AuthorshipSpans,
            mode: SnapshotInsertMode::Insert,
            row: serde_json::from_value(aux("authorship_spans"))?,
        },
    ]);
    let result = apply_project_snapshot_restore(&db, request.clone())?;
    assert_eq!(result, apply_project_snapshot_restore(&db, request)?);
    assert!(result.dropped.is_empty());
    let conn = db.lock()?;
    let row: (String, String, Option<String>, Option<String>) = conn.query_row(
        "SELECT s.content, a.trace_id, g.prompt_full, g.instruction
           FROM tree_nodes s JOIN authorship_spans a ON a.node_id = s.id
           LEFT JOIN generation_logs g ON g.trace_id = a.trace_id AND g.scene_node_id = s.id
          WHERE s.id = 's'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    assert_eq!(row.0, content);
    assert_eq!(row.1, "t");
    let control: String = conn.query_row(
        "SELECT prompt_full FROM generation_logs WHERE project_id = 'other' AND id = 'control'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(control, "C");
    assert_eq!(row.2.as_deref(), Some("P"));
    assert_eq!(row.3.as_deref(), Some("I"));
    Ok(())
}

#[test]
fn missing_scene_is_reported_but_unanchored_logs_are_left_alone() -> anyhow::Result<()> {
    let db = fixture()?;
    db.lock()?.execute_batch(
        "INSERT INTO generation_logs(id, project_id, scene_node_id, kind, trace_id)
         VALUES ('beat','p','s','beat','b'), ('free','p',NULL,'beat','f');",
    )?;
    // The captured tree omits s even though it is still live during preview.
    create_project_snapshot(&db, snapshot())?;
    db.lock()?.execute(
        "UPDATE generation_logs SET instruction='current' WHERE id='free'",
        [],
    )?;
    let preview =
        project_snapshot_restore_context(&db, "p".into(), "snap".into(), vec![RestoreScope::Body])?;
    let result = apply_project_snapshot_restore(&db, body_restore(vec![]))?;
    assert_eq!(result.dropped, preview.loss_notices);
    assert_eq!(
        result.dropped,
        vec![LossNotice {
            kind: "scene_generation_links".into(),
            count: 2
        }]
    );
    let remaining: String = db.lock()?.query_row(
        "SELECT instruction FROM generation_logs WHERE project_id='p' AND id='free' AND scene_node_id IS NULL",
        [], |r| r.get(0),
    )?;
    assert_eq!(remaining, "current");
    Ok(())
}

#[test]
fn only_body_restores_deleted_scene_logs_without_replacing_live_traces() -> anyhow::Result<()> {
    let db = fixture()?;
    db.lock()?.execute_batch(
        "INSERT INTO generation_logs(id, project_id, scene_node_id, kind, trace_id, prompt_full)
         VALUES ('beat','p','s','beat','b','B');",
    )?;
    support::snapshot(&db, "p", "snap");
    db.lock()?.execute_batch(
        "DELETE FROM tree_nodes WHERE id = 's';
         INSERT INTO generation_logs(id, project_id, scene_node_id, kind, trace_id, prompt_full)
         VALUES ('free','p',NULL,'inline-ai','t','current');",
    )?;
    support::restore(
        &db,
        "p",
        "session",
        "codex",
        "snap",
        vec![RestoreScope::Codex],
    )?;
    let logs = || -> anyhow::Result<Vec<(String, String)>> {
        let conn = db.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, prompt_full FROM generation_logs WHERE project_id = 'p' ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    };
    let free = ("free".to_owned(), "current".to_owned());
    assert_eq!(logs()?, vec![free.clone()]);
    let preview =
        project_snapshot_restore_context(&db, "p".into(), "snap".into(), vec![RestoreScope::Body])?;
    assert_eq!(
        preview.loss_notices,
        vec![LossNotice {
            kind: "scene_generation_links".into(),
            count: 1
        }]
    );
    support::restore(
        &db,
        "p",
        "session",
        "body",
        "snap",
        vec![RestoreScope::Body],
    )?;
    assert_eq!(logs()?, vec![("beat".into(), "B".into()), free]);
    Ok(())
}

#[test]
fn note_linked_generation_logs_come_back_with_their_note() -> anyhow::Result<()> {
    let db = fixture()?;
    db.lock()?.execute_batch(
        "INSERT INTO tree_nodes(id, project_id, node_type, title) VALUES ('n','p','note','N');
         INSERT INTO generation_logs(id, project_id, scene_node_id, kind, instruction, prompt_full, trace_id)
         VALUES ('ng','p','n','inline-ai','NI','NP','nt');",
    )?;
    support::snapshot(&db, "p", "snap");
    db.lock()?.execute("DELETE FROM tree_nodes WHERE id = 'n'", [])?;
    let preview =
        project_snapshot_restore_context(&db, "p".into(), "snap".into(), vec![RestoreScope::Body])?;
    assert!(preview.loss_notices.is_empty(), "{:?}", preview.loss_notices);
    support::restore(&db, "p", "session", "body", "snap", vec![RestoreScope::Body])?;
    let prompt: String = db.lock()?.query_row(
        "SELECT prompt_full FROM generation_logs WHERE id = 'ng' AND scene_node_id = 'n'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(prompt, "NP");
    Ok(())
}

#[test]
fn generation_log_without_an_id_is_skipped_and_counted() -> anyhow::Result<()> {
    let db = fixture()?;
    db.lock()?.execute_batch(
        "INSERT INTO generation_logs(id, project_id, scene_node_id, kind, instruction, prompt_full, trace_id)
         VALUES (NULL,'p','s','beat','NI','NP','nullid');",
    )?;
    support::snapshot(&db, "p", "snap");
    let preview =
        project_snapshot_restore_context(&db, "p".into(), "snap".into(), vec![RestoreScope::Body])?;
    assert_eq!(
        preview.loss_notices,
        vec![LossNotice {
            kind: "scene_generation_links".into(),
            count: 1
        }]
    );
    support::restore(&db, "p", "session", "body", "snap", vec![RestoreScope::Body])?;
    let left: i64 = db.lock()?.query_row(
        "SELECT COUNT(*) FROM generation_logs WHERE trace_id = 'nullid'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(left, 0);
    Ok(())
}

#[test]
fn generation_log_whose_trace_belongs_to_another_project_is_skipped_and_counted(
) -> anyhow::Result<()> {
    let db = fixture()?;
    db.lock()?.execute_batch(
        "INSERT INTO generation_logs(id, project_id, scene_node_id, kind, instruction, prompt_full, trace_id)
         VALUES ('beat','p','s','beat','BI','B','v');",
    )?;
    support::snapshot(&db, "p", "snap");
    // 版の記録と同じ trace を、別の作品の今の行が使う形にする（trace_id は一意なので、順に変える）。
    db.lock()?.execute_batch(
        "DELETE FROM generation_logs WHERE project_id = 'p' AND id = 'beat';
         UPDATE generation_logs SET trace_id = 'v' WHERE project_id = 'other' AND id = 'control';",
    )?;
    let preview =
        project_snapshot_restore_context(&db, "p".into(), "snap".into(), vec![RestoreScope::Body])?;
    assert_eq!(
        preview.loss_notices,
        vec![LossNotice {
            kind: "scene_generation_links".into(),
            count: 1
        }]
    );
    support::restore(&db, "p", "session", "body", "snap", vec![RestoreScope::Body])?;
    let conn = db.lock()?;
    let control: String = conn.query_row(
        "SELECT prompt_full FROM generation_logs WHERE project_id = 'other' AND id = 'control'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(control, "C");
    let beat: i64 = conn.query_row(
        "SELECT COUNT(*) FROM generation_logs WHERE project_id = 'p' AND id = 'beat'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(beat, 0);
    Ok(())
}

#[test]
fn failed_restore_after_the_logs_rolls_back_everything() -> anyhow::Result<()> {
    let db = fixture()?;
    support::snapshot(&db, "p", "snap");
    // 版の生成ログの種類を、表が受け付けない値にする。行の挿入はこの後の段で失敗する。
    db.lock()?.execute_batch(
        "UPDATE project_snapshot_aux SET payload_json = replace(payload_json, '\"kind\":\"inline-ai\"', '\"kind\":\"bogus\"')
          WHERE snapshot_id = 'snap' AND scope = 'generation_logs';
         UPDATE tree_nodes SET title = 'current' WHERE id = 's';",
    )?;
    let err = support::restore(&db, "p", "session", "body", "snap", vec![RestoreScope::Body])
        .expect_err("a log the table rejects must fail the restore");
    assert!(format!("{err:#}").contains("CHECK constraint"), "{err:#}");
    let conn = db.lock()?;
    let title: String =
        conn.query_row("SELECT title FROM tree_nodes WHERE id = 's'", [], |r| r.get(0))?;
    assert_eq!(title, "current");
    let logs: i64 = conn.query_row(
        "SELECT COUNT(*) FROM generation_logs WHERE project_id = 'p'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(logs, 1);
    Ok(())
}
