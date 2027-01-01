//! 移行の写しの legacy-payoff 行は、作者が親の回収（場面・範囲・確認済み）を変えた時に消える。
//! 今の版で作った伏線と同じ形になるので、取り消し・やり直しは親の列だけで正しい。

use super::*;
use crate::agent_writes::{agent_undo_journal_impl, AgentUndoJournalPayload};
use crate::change_events::with_renderer_authority_context;
use crate::narrative_extraction::{
    apply_foreshadow_patch_for_tests as apply_patch, ForeshadowPatchForTests as PatchPayload,
    ForeshadowPayoffForTests as Payoff,
};
use crate::project_snapshots::{
    create_project_snapshot, project_snapshot_restore_context, RestoreScope,
};
use rusqlite::{params, OptionalExtension};

const TWO_SCENES: [&str; 2] = ["s", "t"];

fn seed_scenes(db: &Database, project: &str) {
    for scene in TWO_SCENES {
        db.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type) VALUES (?, ?, 'scene')",
            &[
                Value::String(format!("{project}-{scene}")),
                Value::String(project.to_string()),
            ],
            "run",
        )
        .expect("insert scene");
    }
}

fn scene_id(project: &str, scene: &str) -> String {
    format!("{project}-{scene}")
}

fn insert_legacy_row(db: &Database, fid: &str, project: &str) {
    db.execute(
        "INSERT INTO foreshadow_payoffs (id, foreshadow_id, scene_id, from_pos, to_pos, role,
            confirmed, is_primary, attribution, is_orphan, semantic_key, created_at, updated_at)
         VALUES (?, ?, ?, 1, 2, 'unspecified', 1, 1, 'human', 0, ?, 0, 0)",
        &[
            Value::String(format!("legacy-payoff:{fid}")),
            Value::String(fid.to_string()),
            Value::String(scene_id(project, "s")),
            Value::String(format!("{fid}|s|1|2")),
        ],
        "run",
    )
    .expect("insert legacy row");
}

fn set_parent(
    db: &Database,
    fid: &str,
    project: &str,
    scene: Option<&str>,
    range: (i64, i64),
    confirmed: i64,
) {
    db.execute(
        "UPDATE foreshadows SET payoff_scene_id = ?, payoff_from_pos = ?, payoff_to_pos = ?,
            payoff_confirmed = ? WHERE id = ?",
        &[
            scene
                .map(|s| Value::String(scene_id(project, s)))
                .unwrap_or(Value::Null),
            Value::Number(range.0.into()),
            Value::Number(range.1.into()),
            Value::Number(confirmed.into()),
            Value::String(fid.to_string()),
        ],
        "run",
    )
    .expect("set parent");
}

fn version(db: &Database, fid: &str) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT version FROM foreshadows WHERE id = ?1",
            params![fid],
            |r| r.get(0),
        )?)
    })
    .expect("version")
}

type ParentRow = (Option<String>, Option<i64>, Option<i64>, i64);

fn parent(db: &Database, fid: &str) -> ParentRow {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT payoff_scene_id, payoff_from_pos, payoff_to_pos, payoff_confirmed
               FROM foreshadows WHERE id = ?1",
            params![fid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?)
    })
    .expect("parent")
}

fn legacy_exists(db: &Database, fid: &str) -> bool {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT 1 FROM foreshadow_payoffs WHERE id = ?1",
                params![format!("legacy-payoff:{fid}")],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some())
    })
    .expect("legacy exists")
}

// 画面の回収の変更。forward は取り消し・やり直しの応答。
#[allow(clippy::too_many_arguments)]
fn screen_payoff(
    db: &Database,
    project: &str,
    fid: &str,
    scene: Option<&str>,
    range: Option<(i64, i64)>,
    confirmed: bool,
    request: &str,
    forward: Option<&Value>,
) -> anyhow::Result<Value> {
    let base = version(db, fid);
    let mut body = json!({
        "requestId": request,
        "sessionId": "sess",
        "eventUid": uuid::Uuid::new_v4().to_string(),
        "origin": "human",
        "projectId": project,
        "baseVersion": base,
        "payoffSceneId": scene.map(|s| scene_id(project, s)),
        "payoffFromPos": range.map(|r| r.0),
        "payoffToPos": range.map(|r| r.1),
        "payoffConfirmed": confirmed,
    });
    let (route, caller, controls) = match forward {
        None => (
            "human-direct",
            "human-ui",
            vec![
                "runtime-policy",
                "actor-context",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ],
        ),
        Some(_) => (
            "history-replay",
            "undo-redo-command",
            vec![
                "original-transaction",
                "journal-lineage",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ],
        ),
    };
    body["authorityRoute"] = json!(route);
    body["caller"] = json!(caller);
    body["controls"] = json!(controls);
    if let Some(forward) = forward {
        body["originalTransactionId"] = forward["maintenanceTransactionId"].clone();
        body["undoJournalId"] = forward["undoJournalId"].clone();
    }
    let context: RendererCanonicalWriteContext = serde_json::from_value(body.clone())?;
    let patch: ForeshadowPatch = serde_json::from_value(body)?;
    with_renderer_authority_context(serde_json::to_value(&context)?, || {
        update_with_renderer_authority(db, fid.to_string(), patch, Some(context))
    })
}

fn replay(db: &Database, project: &str, receipt: &Value, direction: &str) -> anyhow::Result<Value> {
    agent_undo_journal_impl(
        db,
        AgentUndoJournalPayload {
            request_id: uuid::Uuid::new_v4().to_string(),
            project_id: project.to_string(),
            session_id: "sess".to_string(),
            journal_id: receipt["undoJournalId"].as_str().unwrap().to_string(),
            direction: direction.to_string(),
            authority_route: "history-replay".to_string(),
            origin: direction.to_string(),
            caller: "undo-redo-command".to_string(),
            controls: [
                "original-transaction",
                "journal-lineage",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ]
            .map(String::from)
            .to_vec(),
        },
    )
}

// 確認の件数（回収の場面の欠け）。対照の伏線と比べるため、同じ写しの形で数える。
fn loss_count(db: &Database, project: &str) -> i64 {
    let ctx = project_snapshot_restore_context(
        db,
        project.to_string(),
        snapshot_id(project),
        vec![RestoreScope::Body],
    )
    .expect("restore context");
    ctx.loss_notices
        .iter()
        .filter(|n| n.kind == "foreshadow_scene_links")
        .map(|n| n.count)
        .sum()
}

fn snapshot_id(project: &str) -> String {
    format!("empty-{project}")
}

fn snapshot_empty(db: &Database, project: &str) {
    create_project_snapshot(
        db,
        serde_json::from_value(json!({
            "snapshotId": snapshot_id(project), "projectId": project, "name": "empty",
            "createdAt": "2026-01-01T00:00:00Z",
            "treeRows": [], "codexRows": [], "snippetRows": [], "versionIds": []
        }))
        .expect("snapshot payload"),
    )
    .expect("create snapshot");
}

// 対照：今の版で作った同じ形の伏線（写しの行は無い）。別の作品に作る。
fn control(db: &Database) -> (String, String) {
    let project = insert_project(db);
    seed_scenes(db, &project);
    let fid = insert_foreshadow(db, &project);
    snapshot_empty(db, &project);
    (project, fid)
}

fn ai_primary_append(db: &Database, project: &str, fid: &str, scene: &str) -> anyhow::Result<()> {
    let base = version(db, fid);
    let patch = PatchPayload {
        foreshadow_id: fid.to_string(),
        hypothesis_id: "h".to_string(),
        base_version: base,
        intent: None,
        mechanism: None,
        add_setups: Vec::new(),
        add_payoffs: vec![Payoff {
            payoff_id: format!("p-{}", uuid::Uuid::new_v4()),
            scene_id: scene_id(project, scene),
            from_pos: 5,
            to_pos: 6,
            role: "payoff".to_string(),
            confirmed: false,
            primary: true,
            rationale: None,
            semantic_key: None,
        }],
        add_support_edges: Vec::new(),
        add_codex_entry_ids: Vec::new(),
    };
    db.with_conn(|conn| apply_patch(conn, project, &patch, "2", false))
        .map(|_| ())
}

#[test]
fn unlink_undo_redo_matches_a_row_made_by_the_current_version() {
    let db = test_db();
    let project = insert_project(&db);
    seed_scenes(&db, &project);
    let fid = insert_foreshadow(&db, &project);
    set_parent(&db, &fid, &project, Some("s"), (1, 2), 1);
    insert_legacy_row(&db, &fid, &project);
    snapshot_empty(&db, &project);
    let (cp, cfid) = control(&db);
    set_parent(&db, &cfid, &cp, Some("s"), (1, 2), 1);
    let control_parent = parent(&db, &cfid);
    let control_loss = loss_count(&db, &cp);

    let unlink = screen_payoff(&db, &project, &fid, None, None, false, "req-unlink", None).unwrap();
    assert_eq!(parent(&db, &fid), (None, None, None, 0));
    assert!(!legacy_exists(&db, &fid));

    replay(&db, &project, &unlink, "undo").unwrap();
    assert_eq!(
        parent(&db, &fid),
        (Some(scene_id(&project, "s")), Some(1), Some(2), 1),
        "undo restores the parent"
    );
    assert_eq!(control_parent.1, Some(1), "control shows the same range");
    assert!(
        !legacy_exists(&db, &fid),
        "legacy row stays gone after undo"
    );
    assert_eq!(
        loss_count(&db, &project),
        control_loss,
        "loss count matches the control"
    );

    replay(&db, &project, &unlink, "redo").unwrap();
    assert_eq!(parent(&db, &fid), (None, None, None, 0));
    assert!(!legacy_exists(&db, &fid));
}

#[test]
fn move_undo_redo_matches_a_row_made_by_the_current_version() {
    let db = test_db();
    let project = insert_project(&db);
    seed_scenes(&db, &project);
    let fid = insert_foreshadow(&db, &project);
    set_parent(&db, &fid, &project, Some("s"), (1, 2), 1);
    insert_legacy_row(&db, &fid, &project);
    snapshot_empty(&db, &project);
    let (cp, cfid) = control(&db);
    set_parent(&db, &cfid, &cp, Some("s"), (1, 2), 1);
    let control_loss = loss_count(&db, &cp);

    let moved = screen_payoff(
        &db,
        &project,
        &fid,
        Some("t"),
        Some((3, 5)),
        true,
        "req-move",
        None,
    )
    .unwrap();
    assert_eq!(
        parent(&db, &fid),
        (Some(scene_id(&project, "t")), Some(3), Some(5), 1)
    );
    assert!(!legacy_exists(&db, &fid));

    replay(&db, &project, &moved, "undo").unwrap();
    assert_eq!(
        parent(&db, &fid),
        (Some(scene_id(&project, "s")), Some(1), Some(2), 1)
    );
    assert!(!legacy_exists(&db, &fid));
    assert_eq!(loss_count(&db, &project), control_loss);

    replay(&db, &project, &moved, "redo").unwrap();
    assert_eq!(
        parent(&db, &fid),
        (Some(scene_id(&project, "t")), Some(3), Some(5), 1)
    );
    assert!(!legacy_exists(&db, &fid));
}

#[test]
fn an_unchanged_value_keeps_the_legacy_row() {
    let db = test_db();
    let project = insert_project(&db);
    seed_scenes(&db, &project);
    let fid = insert_foreshadow(&db, &project);
    set_parent(&db, &fid, &project, Some("s"), (1, 2), 1);
    insert_legacy_row(&db, &fid, &project);

    screen_payoff(
        &db,
        &project,
        &fid,
        Some("s"),
        Some((1, 2)),
        true,
        "req-same",
        None,
    )
    .unwrap();
    assert!(
        legacy_exists(&db, &fid),
        "no change to the payoff values, row kept"
    );
}

#[test]
fn a_linked_legacy_row_is_not_removed() {
    let db = test_db();
    let project = insert_project(&db);
    seed_scenes(&db, &project);
    let fid = insert_foreshadow(&db, &project);
    set_parent(&db, &fid, &project, Some("s"), (1, 2), 1);
    insert_legacy_row(&db, &fid, &project);
    db.execute(
        "INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, from_pos, to_pos, kind, semantic_key, created_at, updated_at)
         VALUES ('setup-1', ?, ?, 1, 2, 'setup', ?, 0, 0)",
        &[
            Value::String(fid.clone()),
            Value::String(scene_id(&project, "s")),
            Value::String(format!("{fid}|setup-1")),
        ],
        "run",
    )
    .expect("insert setup");
    db.execute(
        "INSERT INTO foreshadow_setup_payoff_links (foreshadow_id, setup_id, payoff_id, created_at)
         VALUES (?, 'setup-1', ?, 0)",
        &[
            Value::String(fid.clone()),
            Value::String(format!("legacy-payoff:{fid}")),
        ],
        "run",
    )
    .expect("insert link");

    screen_payoff(&db, &project, &fid, None, None, false, "req-linked", None).unwrap();
    assert!(
        legacy_exists(&db, &fid),
        "a linked row is left as it is (recorded only)"
    );
}

#[test]
fn ai_primary_append_is_accepted_after_unlink_like_the_control() {
    let db = test_db();
    let project = insert_project(&db);
    seed_scenes(&db, &project);
    let fid = insert_foreshadow(&db, &project);
    set_parent(&db, &fid, &project, Some("s"), (1, 2), 1);
    insert_legacy_row(&db, &fid, &project);

    screen_payoff(&db, &project, &fid, None, None, false, "req-unlink2", None).unwrap();
    ai_primary_append(&db, &project, &fid, "t").expect("accepted after unlink");
}

#[test]
fn ai_primary_append_is_refused_after_undo_of_unlink_like_the_control() {
    let db = test_db();
    let project = insert_project(&db);
    seed_scenes(&db, &project);
    let fid = insert_foreshadow(&db, &project);
    set_parent(&db, &fid, &project, Some("s"), (1, 2), 1);
    insert_legacy_row(&db, &fid, &project);
    let (cp, cfid) = control(&db);
    set_parent(&db, &cfid, &cp, Some("s"), (1, 2), 1);
    assert!(
        ai_primary_append(&db, &cp, &cfid, "t").is_err(),
        "control refuses a second primary"
    );

    let unlink =
        screen_payoff(&db, &project, &fid, None, None, false, "req-unlink3", None).unwrap();
    replay(&db, &project, &unlink, "undo").unwrap();
    assert!(
        ai_primary_append(&db, &project, &fid, "t").is_err(),
        "refused once the parent has a payoff again"
    );
}

#[test]
fn a_body_anchor_move_drops_the_legacy_row_and_an_identical_save_keeps_it() {
    let db = test_db();
    let project = insert_project(&db);
    let fid = insert_foreshadow(&db, &project);
    let scene = insert_scene(&db, &project);
    let payoff = |from: i64, base: i64| PayoffAnchorInput {
        foreshadow_id: fid.clone(),
        base_version: base,
        scene_id: scene.clone(),
        from_pos: from,
        to_pos: 12,
    };
    save_test_anchors(
        &db,
        project.clone(),
        scene.clone(),
        vec![],
        vec![payoff(4, 0)],
        base_versions(&[(&fid, 0)]),
        50,
    )
    .expect("place the payoff");
    db.execute(
        "INSERT INTO foreshadow_payoffs (id, foreshadow_id, scene_id, from_pos, to_pos, role,
            confirmed, is_primary, attribution, is_orphan, semantic_key, created_at, updated_at)
         VALUES (?, ?, ?, 4, 12, 'unspecified', 0, 1, 'human', 0, ?, 0, 0)",
        &[
            Value::String(format!("legacy-payoff:{fid}")),
            Value::String(fid.clone()),
            Value::String(scene.clone()),
            Value::String(format!("{fid}|{scene}|4|12")),
        ],
        "insert the migrated legacy row",
    )
    .expect("insert the migrated legacy row");

    let before = db
        .with_conn(|conn| {
            Ok(crate::narrative_extraction::collect_aggregate_snapshot(
                conn, &project, &fid,
            )?)
        })
        .expect("snapshot before the move");
    save_test_anchors(
        &db,
        project.clone(),
        scene.clone(),
        vec![],
        vec![payoff(5, 1)],
        base_versions(&[(&fid, 1)]),
        50,
    )
    .expect("move the payoff in the body");
    let after = db
        .with_conn(|conn| {
            Ok(crate::narrative_extraction::collect_aggregate_snapshot(
                conn, &project, &fid,
            )?)
        })
        .expect("snapshot after the move");
    // The aggregate changes here on master too (the root range moved), so a journal
    // snapshot taken before the move refuses the same way on both.
    assert_ne!(before, after, "a body move changes the aggregate snapshot");
    assert!(
        !legacy_exists(&db, &fid),
        "the moved payoff drops its legacy row"
    );

    db.execute(
        "INSERT INTO foreshadow_payoffs (id, foreshadow_id, scene_id, from_pos, to_pos, role,
            confirmed, is_primary, attribution, is_orphan, semantic_key, created_at, updated_at)
         VALUES (?, ?, ?, 5, 12, 'unspecified', 0, 1, 'human', 0, ?, 0, 0)",
        &[
            Value::String(format!("legacy-payoff:{fid}")),
            Value::String(fid.clone()),
            Value::String(scene.clone()),
            Value::String(format!("{fid}|{scene}|5|12")),
        ],
        "insert the legacy row again",
    )
    .expect("insert the legacy row again");
    save_test_anchors(
        &db,
        project.clone(),
        scene.clone(),
        vec![],
        vec![payoff(5, 2)],
        base_versions(&[(&fid, 2)]),
        50,
    )
    .expect("identical save");
    assert!(legacy_exists(&db, &fid), "an identical save keeps the row");
}
