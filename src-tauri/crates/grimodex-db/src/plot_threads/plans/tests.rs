use super::*;
use crate::{
    agent_writes, plot_threads, profile_egress_policy, test_support, PROTECTED_WRITER_SQL_ERROR,
};
use grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants;
use serde_json::json;

fn seeded() -> anyhow::Result<Database> {
    let db = test_support::current_schema_memory()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id) VALUES ('p'), ('other');
             INSERT INTO plot_threads(id,project_id,name,sort_order)
                VALUES ('t','p','Thread','a0'), ('foreign','other','Other','a1');
             INSERT INTO tree_nodes(id,project_id,node_type)
                VALUES ('s','p','scene'), ('f','other','scene'), ('folder','p','folder');",
        )?;
        Ok(())
    })?;
    Ok(db)
}

#[test]
fn upgrade_from_59_preserves_threads_without_full_migration() -> anyhow::Result<()> {
    let db = seeded()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "DROP TABLE plot_thread_plans;
             DROP INDEX idx_tree_story_time;
             PRAGMA user_version=59;",
        )?;
        assert!(!has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })?;
    db.migrate()?;
    db.with_conn(|conn| {
        assert_eq!(
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0))?,
            grimodex_core::SCHEMA_VERSION
        );
        assert!(has_current_schema_checkpoint_invariants(conn)?);
        assert!(conn
            .prepare("SELECT 1 FROM plot_threads WHERE id='t'")?
            .exists([])?);
        assert!(!conn
            .prepare("SELECT 1 FROM plot_thread_plans")?
            .exists([])?);
        assert!(!conn
            .prepare("SELECT 1 FROM sqlite_master WHERE name='idx_tree_story_time'")?
            .exists([])?);
        Ok(())
    })
}

#[test]
fn incompatible_plan_table_is_not_stamped_as_current() -> anyhow::Result<()> {
    let db = seeded()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "ALTER TABLE plot_thread_plans ADD COLUMN unexpected TEXT;
             PRAGMA user_version=59;",
        )?;
        assert!(!has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })?;
    assert!(db.migrate().is_err());
    db.with_conn(|conn| {
        assert_eq!(
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0))?,
            59
        );
        Ok(())
    })
}

#[test]
fn plans_are_closed_and_protected_from_generic_sql() -> anyhow::Result<()> {
    use crate::execute::SqlOrigin;
    let db = seeded()?;
    assert!(profile_egress_policy::is_closed_table("plot_thread_plans"));
    assert!(!profile_egress_policy::is_read_open_table(
        "plot_thread_plans"
    ));
    assert!(db
        .execute_renderer_profile_egress("SELECT note FROM plot_thread_plans", &[], "all")
        .is_err());
    for sql in [
        "INSERT INTO plot_thread_plans(id,thread_id,sort_order) VALUES ('x','t','a0')",
        "UPDATE plot_thread_plans SET note='other'",
        "DELETE FROM plot_thread_plans",
    ] {
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            let Err(error) = db.execute_untrusted(origin, sql, &[], "run") else {
                anyhow::bail!("generic SQL accepted: {sql}");
            };
            assert!(
                error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                "{error}"
            );
        }
    }
    Ok(())
}

fn human() -> anyhow::Result<RendererCanonicalWriteContext> {
    Ok(serde_json::from_value(json!({
        "requestId":"request", "eventUid":"event", "origin":"human",
        "authorityRoute":"human-direct", "caller":"human-ui",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
    }))?)
}

fn plan(id: &str) -> PlanInput {
    PlanInput {
        id: id.into(),
        thread_id: "t".into(),
        note: String::new(),
        phase_type: None,
        after_node_id: None,
        sort_order: "a0".into(),
    }
}

#[test]
fn author_edits_unplaced_plans_without_feed_and_thread_delete_cascades() -> anyhow::Result<()> {
    let db = seeded()?;
    let author = human()?;
    let feed_rows = || {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT (SELECT count(*) FROM narrative_change_transactions) +
                        (SELECT count(*) FROM narrative_change_events) +
                        (SELECT count(*) FROM change_events)",
                [],
                |row| row.get::<_, i64>(0),
            )?)
        })
    };
    let before = feed_rows()?;
    let mut first = plan("a");
    create(&db, "p", &first, &author)?;
    assert!(create(&db, "p", &plan("b"), &author).is_err());
    let mut second = human()?;
    second.request_id = "second".into();
    second.event_uid = "second".into();
    create(&db, "p", &plan("b"), &second)?;
    let rows = list(&db, "p")?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["id"], "a");
    assert_eq!(rows[0]["note"], "");
    assert!(rows[0]["phase_type"].is_null());
    assert_eq!(rows[0].get("after_node_id"), Some(&serde_json::Value::Null));
    assert_eq!(rows[0]["version"], 0);
    assert_eq!(create(&db, "p", &first, &author)?, rows[0]);
    assert_eq!(list(&db, "p")?, rows);
    assert!(create(&db, "other", &first, &author).is_err());
    first.note = "予定の文".into();
    assert!(create(&db, "p", &first, &author).is_err());
    first.phase_type = Some("turn".into());
    first.sort_order = "a1".into();
    update(&db, "p", &first, 0, &author)?;
    assert!(update(&db, "p", &first, 0, &author).is_err());
    assert!(delete(&db, "p", "a", 0, &author).is_err());
    let rows = list(&db, "p")?;
    assert_eq!(rows[1]["note"], "予定の文");
    assert_eq!(rows[1]["phase_type"], "turn");
    assert_eq!(rows[1]["version"], 1);
    delete(&db, "p", "a", 1, &author)?;
    assert!(create(&db, "p", &plan("a"), &author).is_err());
    assert_eq!(list(&db, "p")?, rows[..1]);
    assert_eq!(feed_rows()?, before);
    db.with_conn(|conn| {
        conn.execute("DELETE FROM plot_threads WHERE id='t'", [])?;
        assert!(!conn
            .prepare("SELECT 1 FROM plot_thread_plans")?
            .exists([])?);
        Ok(())
    })
}

fn thread_delete(db: &Database) -> anyhow::Result<super::super::PlotThreadDeleteSnapshotPayload> {
    let row = &db.execute("SELECT * FROM plot_threads WHERE id='t'", &[], "get")?[0];
    Ok(serde_json::from_value(json!({
        "requestId":"request", "eventUid":"event", "sessionId":"session", "origin":"human",
        "projectId":"p", "thread":{
            "id":"t", "projectId":"p", "name":"Thread", "sortOrder":"a0",
            "createdAt":row["created_at"], "updatedAt":row["updated_at"], "version":row["version"]
        }
    }))?)
}

#[test]
fn thread_undo_restores_plans_and_only_surviving_positions() -> anyhow::Result<()> {
    let db = seeded()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('gone','p','scene');
             INSERT INTO plot_thread_plans(id,thread_id,note,phase_type,after_node_id,sort_order,version)
             VALUES ('a','t','later',NULL,'gone','a1',0), ('b','t','first','turn','s','a0',3);",
        )?;
        Ok(())
    })?;
    let mut expected = list(&db, "p")?;
    let snapshot = thread_delete(&db)?.with_plan_snapshot(&db, &human()?)?;
    let receipt = super::super::delete_snapshot(&db, snapshot.clone())?;
    assert!(receipt["deleted"].as_bool().unwrap());
    assert!(list(&db, "p")?.is_empty());
    db.execute("DELETE FROM tree_nodes WHERE id='gone'", &[], "run")?;
    let mut undo = human()?;
    undo.request_id = "undo-request".into();
    undo.event_uid = "undo-event".into();
    let result = snapshot.undo_thread_delete(&db, &undo)?;
    assert_eq!(result["thread"]["id"], "t");
    let replay = snapshot.undo_thread_delete(&db, &undo)?;
    assert_eq!(replay["__idempotency"]["entityPresent"], true);
    expected[0]["version"] = json!(4);
    expected[1]["version"] = json!(1);
    expected[1]["after_node_id"] = Value::Null;
    assert_eq!(list(&db, "p")?, expected);
    let counts = db.execute(
        "SELECT (SELECT count(*) FROM narrative_change_events) AS events,
                (SELECT count(*) FROM change_events) AS changes",
        &[],
        "get",
    )?;
    assert_eq!(counts[0]["events"], 2);
    assert_eq!(counts[0]["changes"], 2);
    Ok(())
}

fn delete_and_undo(
    db: &Database,
    deletion: PlotThreadDeleteSnapshotPayload,
) -> anyhow::Result<Value> {
    let mut author = human()?;
    author.request_id.clone_from(&deletion.request_id);
    author.event_uid.clone_from(&deletion.event_uid);
    let snapshot = deletion.with_plan_snapshot(db, &author)?;
    let receipt = plot_threads::delete_snapshot(db, snapshot.clone())?;
    assert_eq!(receipt["deleted"], true);
    assert!(list(db, "p")?.is_empty());
    author.request_id = format!("undo-{}", snapshot.request_id);
    author.event_uid = format!("undo-{}", snapshot.event_uid);
    snapshot.undo_thread_delete(db, &author)?;
    Ok(receipt)
}

#[test]
fn thread_undo_restores_plan_again_after_redo() -> anyhow::Result<()> {
    let db = seeded()?;
    create(&db, "p", &plan("a"), &human()?)?;
    let mut expected = list(&db, "p")?;
    let receipt = delete_and_undo(&db, thread_delete(&db)?)?;
    expected[0]["version"] = json!(1);
    assert_eq!(list(&db, "p")?, expected);

    let mut redo = thread_delete(&db)?;
    redo.request_id = "redo-request".into();
    redo.event_uid = "redo-event".into();
    redo.origin = NarrativeChangeOrigin::Redo;
    redo.original_transaction_id =
        serde_json::from_value(receipt["maintenanceTransactionId"].clone())?;
    delete_and_undo(&db, redo)?;
    expected[0]["version"] = json!(2);
    assert_eq!(list(&db, "p")?, expected);
    Ok(())
}

#[test]
fn thread_undo_restores_marker_branch_and_plan_together() -> anyhow::Result<()> {
    let db = seeded()?;
    let mut deletion = thread_delete(&db)?;
    deletion.links = serde_json::from_value(json!([{
        "id":"marker", "threadId":"t", "nodeId":"s", "phaseType":"turn",
        "createdAt":"2026-01-01", "updatedAt":"2026-01-01"
    }]))?;
    deletion.branches = serde_json::from_value(json!([{
        "id":"branch", "projectId":"p", "fromThreadId":"t", "toThreadId":"target",
        "atNodeId":"s", "kind":"branch", "createdAt":"2026-01-01", "updatedAt":"2026-01-01"
    }]))?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO plot_threads(id,project_id,name,sort_order) VALUES ('target','p','Target','a1')",
            [],
        )?;
        plot_threads::insert_or_validate_link(conn, &deletion.links[0])?;
        plot_threads::insert_or_validate_branch(conn, &deletion.branches[0])
    })?;
    create(&db, "p", &plan("a"), &human()?)?;
    delete_and_undo(&db, deletion)?;
    let rows = db.execute(
        "SELECT m.id AS marker, b.id AS branch, p.id AS plan
         FROM plot_thread_scene_links m
         JOIN plot_thread_branches b ON b.from_thread_id=m.thread_id AND b.at_node_id=m.node_id
         JOIN plot_thread_plans p ON p.thread_id=m.thread_id
         WHERE m.thread_id='t' AND m.node_id='s' AND b.to_thread_id='target'
           AND m.version=1 AND b.version=1 AND p.version=1",
        &[],
        "all",
    )?;
    assert_eq!(
        json!(rows),
        json!([{"marker":"marker", "branch":"branch", "plan":"a"}])
    );
    Ok(())
}

#[test]
fn thread_undo_clears_foreign_scene_and_folder_positions() -> anyhow::Result<()> {
    let db = seeded()?;
    db.execute(
        "INSERT INTO plot_thread_plans(id,thread_id,after_node_id,sort_order)
         VALUES ('a','t','f','a0'), ('b','t','folder','a1')",
        &[],
        "run",
    )?;
    let mut expected = list(&db, "p")?;
    assert_eq!(expected[0]["after_node_id"], "f");
    assert_eq!(expected[1]["after_node_id"], "folder");
    delete_and_undo(&db, thread_delete(&db)?)?;
    for row in &mut expected {
        row["after_node_id"] = Value::Null;
        row["version"] = json!(1);
    }
    assert_eq!(list(&db, "p")?, expected);
    Ok(())
}

#[test]
fn plot_thread_plan_history_requires_the_same_author_deletion() -> anyhow::Result<()> {
    let db = seeded()?;
    let author = human()?;
    let row = create(&db, "p", &plan("a"), &author)?;
    assert_eq!(row, list(&db, "p")?[0]);
    let deletion = thread_delete(&db)?;
    let saved = json!([{
        "id":"a", "threadId":"t", "note":"", "phaseType":null, "afterNodeId":null,
        "sortOrder":"a0", "version":0, "createdAt":row["created_at"], "updatedAt":row["updated_at"]
    }]);
    let apply = |plans: Value, undo, ctx: &RendererCanonicalWriteContext| {
        deletion
            .clone()
            .apply_plan_history(&db, "p", plans, undo, ctx)
    };
    let agent = agent_writes::tests::renderer_agent_context("request", "event");
    assert!(apply(saved.clone(), false, &agent).is_err());
    let mut changed = saved.clone();
    changed[0]["note"] = json!("changed");
    assert!(apply(changed.clone(), false, &author).is_err());
    apply(saved.clone(), false, &author)?;
    assert!(list(&db, "p")?.is_empty());
    let mut undo = human()?;
    undo.request_id = "undo".into();
    undo.event_uid = "undo-event".into();
    assert!(apply(changed, true, &undo).is_err());
    assert!(apply(saved.clone(), true, &agent).is_err());
    let result = apply(saved, true, &undo)?;
    assert_eq!(result["plans"][0]["version"], 1);
    assert_eq!(result["plans"], json!(list(&db, "p")?));
    Ok(())
}

#[test]
fn thread_undo_keeps_plan_details_out_of_ledger_and_change_feed() -> anyhow::Result<()> {
    let db = seeded()?;
    let original = "作者だけの予定本文";
    let missing = "存在しない筋の予定本文";
    let conflict = "同じ要求で変えた予定本文";
    let updated = "更新後の予定本文";
    let phase = "climax";
    let order = "private-plan-order";
    let check = |stage: &str, request_count: usize, feed_count: usize| -> anyhow::Result<()> {
        let check_table = |query: &str, expected: usize| -> anyhow::Result<_> {
            let rows = db.execute(query, &[], "all")?;
            let body = serde_json::to_string(&rows)?;
            for detail in [original, missing, conflict, updated, phase, order] {
                assert!(!body.contains(detail), "{stage}: {query}: {detail}");
            }
            assert_eq!(rows.len(), expected, "{stage}: {query}");
            Ok(rows)
        };
        let requests = check_table("SELECT * FROM idempotency_requests", request_count)?;
        assert!(requests.iter().any(|row| {
            row["domain"] == "plot_thread_plan_create" && row["tombstone_json"] == r#"{"id":"a"}"#
        }));
        let changes = check_table("SELECT * FROM change_events", feed_count)?;
        assert!(changes.iter().all(|row| row["domain"] == "plot"));
        check_table("SELECT * FROM narrative_change_transactions", feed_count)?;
        check_table("SELECT * FROM narrative_change_events", feed_count)?;
        Ok(())
    };

    let mut author = human()?;
    let mut input = plan("a");
    input.note = original.into();
    input.phase_type = Some(phase.into());
    input.sort_order = order.into();
    create(&db, "p", &input, &author)?;
    // 予定の作成要求も台帳に 1 行残るが、変更フィードは筋の削除と取り消しだけで増える。
    check("create", 1, 0)?;

    let mut other = human()?;
    other.request_id = "missing-request".into();
    other.event_uid = "missing-event".into();
    input.thread_id = "missing".into();
    input.note = missing.into();
    let err = create(&db, "p", &input, &other).unwrap_err();
    assert!(err.to_string().contains("plot thread not found in project"));
    check("missing thread", 1, 0)?;

    input.thread_id = "t".into();
    input.note = conflict.into();
    let err = create(&db, "p", &input, &author).unwrap_err();
    assert!(err
        .to_string()
        .contains("PLOT_THREAD_PLAN_CREATE_IDEMPOTENCY_CONFLICT"));
    check("request conflict", 1, 0)?;

    input.note = updated.into();
    update(&db, "p", &input, 0, &author)?;
    check("update", 1, 0)?;

    let snapshot = thread_delete(&db)?.with_plan_snapshot(&db, &author)?;
    let receipt = super::super::delete_snapshot(&db, snapshot.clone())?;
    assert_eq!(receipt["deleted"], true);
    assert!(list(&db, "p")?.is_empty());
    check("delete", 2, 1)?;

    author.request_id = "undo-request".into();
    author.event_uid = "undo-event".into();
    snapshot.undo_thread_delete(&db, &author)?;
    assert_eq!(list(&db, "p")?[0]["note"], updated);
    check("undo", 3, 2)?;
    Ok(())
}

#[test]
fn thread_plans_require_author_and_exact_snapshot() -> anyhow::Result<()> {
    let db = seeded()?;
    let author = human()?;
    let mut first = plan("a");
    create(&db, "p", &first, &author)?;
    let agent = agent_writes::tests::renderer_agent_context("request", "event");
    assert!(thread_delete(&db)?.with_plan_snapshot(&db, &agent).is_err());
    let stale = thread_delete(&db)?.with_plan_snapshot(&db, &author)?;
    first.note = "new note".into();
    update(&db, "p", &first, 0, &author)?;
    assert!(super::super::delete_snapshot(&db, stale.clone()).is_err());
    let current = thread_delete(&db)?.with_plan_snapshot(&db, &author)?;
    super::super::delete_snapshot(&db, current.clone())?;
    let agent_undo =
        agent_writes::tests::renderer_agent_context("agent-undo-request", "agent-undo-event");
    let err = current.undo_thread_delete(&db, &agent_undo).unwrap_err();
    assert!(
        err.to_string().contains("is not allowed for this writer"),
        "{err}"
    );
    let mut author_undo = human()?;
    author_undo.request_id = "author-undo-request".into();
    author_undo.event_uid = "author-undo-event".into();
    let err = stale.undo_thread_delete(&db, &author_undo).unwrap_err();
    assert!(
        err.to_string()
            .contains("PLOT_THREAD_DELETE_IDEMPOTENCY_CONFLICT"),
        "{err}"
    );
    assert!(list(&db, "p")?.is_empty());
    Ok(())
}

#[test]
fn profile_egress_thread_delete_preserves_plans_hidden_from_the_renderer() -> anyhow::Result<()> {
    let db = seeded()?;
    let saved = create(&db, "p", &plan("a"), &human()?)?;
    // 制限中に予定の一覧が空になった画面からは、予定を含まない通常の削除が届く。
    let snapshot = thread_delete(&db)?;
    let err = super::super::delete_snapshot(&db, snapshot).unwrap_err();
    assert_eq!(
        err.to_string(),
        "PLOT_THREAD_DELETE_PRECONDITION_FAILED: thread plans changed since snapshot"
    );
    assert_eq!(list(&db, "p")?, vec![saved]);
    Ok(())
}

#[test]
fn thread_delete_rejects_a_missing_plan_snapshot() -> anyhow::Result<()> {
    let db = seeded()?;
    let snapshot = thread_delete(&db)?;
    create(&db, "p", &plan("late"), &human()?)?;
    let err = super::super::delete_snapshot(&db, snapshot).unwrap_err();
    assert!(err
        .to_string()
        .contains("PLOT_THREAD_DELETE_PRECONDITION_FAILED"));
    assert_eq!(list(&db, "p")?.len(), 1);
    Ok(())
}

fn request(id: &str) -> anyhow::Result<RendererCanonicalWriteContext> {
    let mut author = human()?;
    author.request_id = id.into();
    author.event_uid = format!("event-{id}");
    Ok(author)
}

fn attachment(db: &Database, phase: Option<&str>) -> anyhow::Result<Attachment> {
    let mut plan = plan("pending");
    plan.note = "メモ".into();
    plan.sort_order = "a3".into();
    plan.phase_type = phase.map(str::to_owned);
    plan.after_node_id = Some(Some("s".into()));
    create(db, "p", &plan, &human()?)?;
    db.execute(
        "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('target','p','scene')",
        &[],
        "run",
    )?;
    Ok(Attachment {
        session_id: "session".into(),
        plan,
        base_version: 0,
        node_id: "target".into(),
    })
}

#[test]
fn attach_creates_one_marker_from_plan() -> anyhow::Result<()> {
    for phase in [None, Some("turn")] {
        let db = seeded()?;
        let input = attachment(&db, phase)?;
        let receipt = attach(&db, "p", &input, &request("attach")?)?;
        assert!(list(&db, "p")?.is_empty());
        let links = plot_threads::list_links(&db, "p".into())?;
        assert_eq!(links.len(), 1);
        let marker = &links[0];
        assert_eq!(marker["id"], receipt["id"]);
        assert_eq!(marker["thread_id"], "t");
        assert_eq!(marker["node_id"], "target");
        assert_eq!(marker["note"], "メモ");
        assert_eq!(marker["sort_order"], "a3");
        let expected = phase.unwrap_or("develop");
        assert_eq!(marker["phase_type"], expected);
        assert_eq!(marker["semantic_key"], format!("t|target|{expected}"));
    }
    Ok(())
}

#[test]
fn attach_rejects_stale_or_foreign_input_without_writes() -> anyhow::Result<()> {
    let db = seeded()?;
    let mut input = attachment(&db, None)?;
    let before = list(&db, "p")?;
    let ctx = request("attach")?;
    input.base_version = 1;
    assert!(attach(&db, "p", &input, &ctx).is_err());
    input.base_version = 0;
    for node in ["f", "folder", "missing"] {
        input.node_id = node.into();
        assert!(attach(&db, "p", &input, &ctx).is_err());
    }
    input.node_id = "target".into();
    assert!(attach(&db, "other", &input, &ctx).is_err());
    let agent = agent_writes::tests::renderer_agent_context("req", "evt");
    assert!(attach(&db, "p", &input, &agent).is_err());
    input.plan.note.clear();
    assert!(attach(&db, "p", &input, &ctx).is_err());
    input.plan.note = "メモ".into();
    for position in [None, Some(None), Some(Some("target".into()))] {
        input.plan.after_node_id = position;
        assert!(attach(&db, "p", &input, &ctx).is_err());
    }
    input.plan.after_node_id = Some(Some("s".into()));
    input.plan.sort_order = "a4".into();
    assert!(attach(&db, "p", &input, &ctx).is_err());
    input.plan.sort_order = "a3".into();
    input.plan.phase_type = Some("develop".into());
    assert!(attach(&db, "p", &input, &ctx).is_err());
    input.plan.phase_type = None;
    assert_eq!(list(&db, "p")?, before);
    assert!(plot_threads::list_links(&db, "p".into())?.is_empty());
    attach(&db, "p", &input, &ctx)?;
    Ok(())
}

#[test]
fn attach_rejects_duplicate_even_with_legacy_key_suffix() -> anyhow::Result<()> {
    for key in ["t|target|develop", "t|target|develop|legacy"] {
        let db = seeded()?;
        let input = attachment(&db, None)?;
        db.execute(
            "INSERT INTO plot_thread_scene_links(id,thread_id,node_id,phase_type,semantic_key)
             VALUES ('existing','t','target','develop',?)",
            &[json!(key)],
            "run",
        )?;
        let before = list(&db, "p")?;
        let markers = plot_threads::list_links(&db, "p".into())?;
        let err = attach(&db, "p", &input, &request("attach")?).unwrap_err();
        assert!(err.to_string().contains("duplicate"), "{err}");
        assert_eq!(list(&db, "p")?, before);
        assert_eq!(plot_threads::list_links(&db, "p".into())?, markers);
    }
    Ok(())
}

#[test]
fn detach_restores_exact_plan_and_only_surviving_position() -> anyhow::Result<()> {
    for phase in [None, Some("turn")] {
        let db = seeded()?;
        let input = attachment(&db, phase)?;
        let receipt = attach(&db, "p", &input, &request("attach")?)?;
        if phase.is_some() {
            db.execute("DELETE FROM tree_nodes WHERE id='s'", &[], "run")?;
        }
        detach(&db, "p", &input, "attach", &request("undo")?)?;
        assert!(plot_threads::list_links(&db, "p".into())?.is_empty());
        let plans = list(&db, "p")?;
        assert_eq!(plans.len(), 1);
        let row = &plans[0];
        assert_eq!(row["id"], "pending");
        assert_eq!(row["note"], "メモ");
        assert_eq!(row["phase_type"], json!(phase));
        assert_eq!(row["sort_order"], "a3");
        assert_eq!(row["version"], 1);
        assert_eq!(row["after_node_id"], json!(phase.is_none().then_some("s")));
        let feed = db.execute(
            "SELECT source_domain, original_transaction_id FROM narrative_change_transactions
             ORDER BY rowid",
            &[],
            "all",
        )?;
        assert_eq!(feed.len(), 2);
        assert_eq!(feed[0]["source_domain"], "plot.marker.create");
        assert_eq!(feed[1]["source_domain"], "plot.marker.delete");
        assert_eq!(
            feed[1]["original_transaction_id"],
            receipt["maintenanceTransactionId"]
        );
    }
    Ok(())
}

#[test]
fn detach_rejects_invalid_receipt_or_changed_marker() -> anyhow::Result<()> {
    let db = seeded()?;
    let mut input = attachment(&db, None)?;
    attach(&db, "p", &input, &request("attach")?)?;
    let undo = request("undo")?;
    let agent = agent_writes::tests::renderer_agent_context("req", "evt");
    assert!(detach(&db, "p", &input, "attach", &agent).is_err());
    assert!(detach(&db, "p", &input, "wrong", &undo).is_err());
    input.plan.phase_type = Some("develop".into());
    assert!(detach(&db, "p", &input, "attach", &undo).is_err());
    input.plan.phase_type = None;
    edit_marker(&db, "書き直し")?;
    let err = detach(&db, "p", &input, "attach", &undo).unwrap_err();
    assert!(err.to_string().contains("attached marker changed"), "{err}");
    assert_eq!(plot_threads::list_links(&db, "p".into())?.len(), 1);
    assert!(list(&db, "p")?.is_empty());
    Ok(())
}

fn edit_marker(db: &Database, note: &str) -> anyhow::Result<()> {
    let marker = plot_threads::list_links(db, "p".into())?.remove(0);
    let id = uuid::Uuid::new_v4().to_string();
    plot_threads::link_update(
        db,
        serde_json::from_value(marker["id"].clone())?,
        serde_json::from_value(json!({
            "requestId": id, "sessionId": "session", "eventUid": id, "origin": "human",
            "projectId": "p", "note": note, "baseVersion": marker["version"]
        }))?,
    )?;
    Ok(())
}

#[test]
fn detach_follows_a_marker_whose_edits_were_reverted() -> anyhow::Result<()> {
    let db = seeded()?;
    let mut input = attachment(&db, None)?;
    attach(&db, "p", &input, &request("attach")?)?;
    edit_marker(&db, "書き直し")?;
    edit_marker(&db, "メモ")?;
    assert_eq!(plot_threads::list_links(&db, "p".into())?[0]["version"], 2);
    detach(&db, "p", &input, "attach", &request("undo")?)?;
    assert!(plot_threads::list_links(&db, "p".into())?.is_empty());
    let plans = list(&db, "p")?;
    assert_eq!(plans.len(), 1);
    assert_eq!(plans[0]["version"], 1);
    assert_eq!(plans[0]["after_node_id"], "s");
    // もう一度結んだ印も、ふつうの編集と取り消しにつながる。
    input.base_version = 1;
    attach(&db, "p", &input, &request("again")?)?;
    edit_marker(&db, "続き")?;
    edit_marker(&db, "メモ")?;
    detach(&db, "p", &input, "again", &request("undo-again")?)?;
    assert_eq!(list(&db, "p")?[0]["version"], 2);
    Ok(())
}

#[test]
fn detach_keeps_the_marker_when_the_plan_cannot_be_restored() -> anyhow::Result<()> {
    let db = seeded()?;
    let input = attachment(&db, None)?;
    attach(&db, "p", &input, &request("attach")?)?;
    create(&db, "p", &plan("pending"), &request("occupied")?)?;
    let plans = list(&db, "p")?;
    let markers = plot_threads::list_links(&db, "p".into())?;
    let transactions = "SELECT count(*) AS n FROM narrative_change_transactions";
    let before = db.execute(transactions, &[], "get")?;
    assert!(detach(&db, "p", &input, "attach", &request("undo")?).is_err());
    assert_eq!(list(&db, "p")?, plans);
    assert_eq!(plot_threads::list_links(&db, "p".into())?, markers);
    assert_eq!(db.execute(transactions, &[], "get")?, before);
    Ok(())
}

#[test]
fn update_without_a_position_keeps_the_saved_one() -> anyhow::Result<()> {
    let db = seeded()?;
    let ctx = human()?;
    let mut input = plan("a");
    input.after_node_id = Some(Some("s".into()));
    create(&db, "p", &input, &ctx)?;
    let mut raw = json!({"id":"a", "threadId":"t", "note":"メモ", "sortOrder":"a0"});
    let omitted: PlanInput = serde_json::from_value(raw.clone())?;
    let row = update(&db, "p", &omitted, 0, &ctx)?;
    assert_eq!(row["note"], "メモ");
    assert_eq!(row["after_node_id"], "s");
    raw["afterNodeId"] = Value::Null;
    let cleared: PlanInput = serde_json::from_value(raw)?;
    let row = update(&db, "p", &cleared, 1, &ctx)?;
    assert_eq!(row["after_node_id"], Value::Null);
    Ok(())
}

#[test]
fn attachment_replays_without_resurrecting_or_duplicating_rows() -> anyhow::Result<()> {
    let db = seeded()?;
    let mut input = attachment(&db, None)?;
    let ctx = request("attach")?;
    let first = attach(&db, "p", &input, &ctx)?;
    assert_eq!(attach(&db, "p", &input, &ctx)?, first);
    assert_eq!(plot_threads::list_links(&db, "p".into())?.len(), 1);
    input.node_id = "s".into();
    assert!(attach(&db, "p", &input, &ctx).is_err());
    input.node_id = "target".into();
    let undo = request("undo")?;
    let result = detach(&db, "p", &input, "attach", &undo)?;
    assert_eq!(detach(&db, "p", &input, "attach", &undo)?, result);
    assert_eq!(attach(&db, "p", &input, &ctx)?, first);
    assert_eq!(list(&db, "p")?.len(), 1);
    assert!(plot_threads::list_links(&db, "p".into())?.is_empty());
    Ok(())
}

#[test]
fn position_is_scoped_versioned_and_nullable() -> anyhow::Result<()> {
    let db = seeded()?;
    let mut input = plan("a");
    let ctx = human()?;
    for node in ["folder", "f"] {
        input.after_node_id = Some(Some(node.into()));
        assert!(create(&db, "p", &input, &ctx).is_err());
    }
    input.after_node_id = Some(Some("s".into()));
    assert_eq!(create(&db, "p", &input, &ctx)?["after_node_id"], "s");
    input.after_node_id = Some(None);
    assert_eq!(
        update(&db, "p", &input, 0, &ctx)?["after_node_id"],
        Value::Null
    );
    for node in ["folder", "f", "missing"] {
        input.after_node_id = Some(Some(node.into()));
        assert!(update(&db, "p", &input, 1, &ctx).is_err());
    }
    input.after_node_id = Some(Some("s".into()));
    assert!(update(&db, "p", &input, 0, &ctx).is_err());
    assert_eq!(update(&db, "p", &input, 1, &ctx)?["after_node_id"], "s");
    delete(&db, "p", "a", 2, &ctx)?;
    db.execute("DELETE FROM tree_nodes WHERE id='s'", &[], "run")?;
    let restored = create(&db, "p", &input, &request("restore")?)?;
    assert_eq!(restored["after_node_id"], Value::Null);
    Ok(())
}

#[test]
fn deleting_scene_clears_position_but_keeps_plan() -> anyhow::Result<()> {
    let db = seeded()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO plot_thread_plans(id,thread_id,after_node_id,sort_order)
                VALUES ('a','t','s','a0');
             DELETE FROM tree_nodes WHERE id='s';",
        )?;
        Ok(())
    })?;
    let rows = list(&db, "p")?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], "a");
    assert_eq!(rows[0].get("after_node_id"), Some(&serde_json::Value::Null));
    Ok(())
}

#[test]
fn valid_non_author_routes_cannot_write_plans() -> anyhow::Result<()> {
    let db = seeded()?;
    let existing = plan("a");
    create(&db, "p", &existing, &human()?)?;
    let projection = serde_json::from_value(json!({
        "requestId":"request", "eventUid":"event", "origin":"ai-apply",
        "authorityRoute":"interpreter-projection", "caller":"proposal-review",
        "controls":["proposal-revision","decision","prepared-commit","application-id",
                    "source-basis-occ","field-authority","typed-writer"]
    }))?;
    for context in [
        agent_writes::tests::renderer_agent_context("req", "evt"),
        projection,
    ] {
        agent_writes::validate_renderer_authority_context(&context)?;
        assert!(create(&db, "p", &plan("b"), &context).is_err());
        assert!(update(&db, "p", &existing, 0, &context).is_err());
        assert!(delete(&db, "p", "a", 0, &context).is_err());
    }
    let mut mcp = human()?;
    mcp.caller = "mcp".into();
    assert!(create(&db, "p", &plan("b"), &mcp).is_err());
    assert!(update(&db, "p", &existing, 0, &mcp).is_err());
    assert!(delete(&db, "p", "a", 0, &mcp).is_err());
    let rows = list(&db, "p")?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["version"], 0);
    Ok(())
}

#[test]
fn project_and_phase_checks_cover_writes_and_scene_anchor() -> anyhow::Result<()> {
    let db = seeded()?;
    let author = human()?;
    let mut raw = json!({"id":"a", "threadId":"t", "sortOrder":"a0"});
    let mut input: PlanInput = serde_json::from_value(raw.clone())?;
    assert_eq!(input.after_node_id, None);
    raw["after_node_id"] = json!("s");
    assert!(serde_json::from_value::<PlanInput>(raw).is_err());
    assert_eq!(input.note, "");
    assert!(create(&db, "other", &input, &author).is_err());
    input.phase_type = Some("invalid".into());
    assert!(create(&db, "p", &input, &author).is_err());
    input.phase_type = None;
    create(&db, "p", &input, &author)?;
    assert!(list(&db, "other")?.is_empty());
    assert!(update(&db, "other", &input, 0, &author).is_err());
    assert!(delete(&db, "other", "a", 0, &author).is_err());
    input.phase_type = Some("invalid".into());
    assert!(update(&db, "p", &input, 0, &author).is_err());
    input.phase_type = None;
    input.thread_id = "foreign".into();
    assert!(update(&db, "other", &input, 0, &author).is_err());
    db.with_conn(|conn| {
        validate_after_node(conn, "t", "s")?;
        assert!(validate_after_node(conn, "missing", "s").is_err());
        for id in ["f", "folder", "missing"] {
            assert!(validate_after_node(conn, "t", id).is_err());
        }
        assert!(conn
            .execute("UPDATE plot_thread_plans SET phase_type='invalid'", [])
            .is_err());
        Ok(())
    })
}
