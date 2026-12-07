use super::*;
use crate::agent_runs::{read_tool_commit_evidence, ToolCommitEvidence};
use crate::agent_writes::{
    agent_event_create_with_authority_impl, agent_event_update_with_authority_impl,
    renderer_agent_snippet_create_impl, AgentEventCreatePayload, AgentEventUpdatePayload,
    AgentSnippetCreatePayload, RendererCanonicalWriteContext,
};
use crate::change_events::{append_change_events_in_tx, AppendChangeEvent};
use crate::idempotency::{insert_idempotent_response, IdempotencyRequest};
use crate::undo_journal::{insert_undo_journal_in_tx, UndoJournalInsert};
use rusqlite::backup::{Backup, StepResult};
use rusqlite::functions::FunctionFlags;
use serde_json::Value;

const CALL: &str = "呼出し";
const GRANT: &str = "元の発行";
const DIGEST: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn 台帳を用意(tool: &str) -> Database {
    経路付きの台帳を用意(tool, RunRoute::Legacy)
}

fn 経路付きの台帳を用意(tool: &str, route: RunRoute) -> Database {
    let db = current_schema_memory().expect("スキーマ");
    seed(&db, &["s"]);
    agent_runs::start_run(
        &db,
        &RunStart {
            route,
            ..start("r", "s", "owner")
        },
    )
    .expect("回を開始");
    agent_runs::append_tool_calls(
        &db,
        "r",
        "owner",
        vec![LedgerEntry {
            name: tool.into(),
            args_digest: DIGEST.into(),
            main_owned_provenance_id: GRANT.into(),
            capability_state: CapabilityState::Consumed,
            ..ledger_entry(CALL)
        }],
    )
    .expect("台帳を追加");
    db
}

fn 照会(db: &Database) -> ToolCommitEvidence {
    read_tool_commit_evidence(db, "owner", "r", EXECUTION_ID, CALL)
}

fn 要求id(tool: &str) -> String {
    format!(
        "agent-tool:{}",
        hex::encode(Sha256::digest(format!("{tool}\0p\0{EXECUTION_ID}\0{CALL}")))
    )
}

fn 元の証跡(request: &str) -> Value {
    json!({
        "requestHash": DIGEST,
        "本文": "表に返さない",
        "authorityEvidence": {
            "validated": true,
            "authorityRoute": "interactive-agent-command",
            "provenance": {
                "requestId": request,
                "mainOwnedProvenanceId": GRANT,
                "traceId": GRANT,
                "executionId": EXECUTION_ID,
                "toolCallId": CALL,
                "chatMessageId": "message"
            }
        }
    })
}

fn 変更イベントを保存(
    conn: &Connection,
    project: &str,
    uid: &str,
    (domain, op): (&str, &str),
    payload: &str,
) -> anyhow::Result<()> {
    append_change_events_in_tx(
        conn,
        project,
        "s",
        &[AppendChangeEvent {
            event_uid: uid.into(),
            scene_id: None,
            domain: domain.into(),
            op_type: op.into(),
            entity_type: None,
            entity_id: None,
            payload: payload.into(),
            timestamp: 0,
        }],
    )?;
    Ok(())
}

fn 冪等性記録を保存(
    conn: &Connection,
    project: &str,
    domain: &str,
    request: &str,
    response: &Value,
) -> anyhow::Result<()> {
    insert_idempotent_response(
        conn,
        &IdempotencyRequest {
            domain,
            request_id: Some(request),
            payload_hash: DIGEST,
            conflict_marker: "試験用の要求が競合した",
        },
        project,
        response,
    )
}

fn 取り消し記録を保存(
    conn: &Connection,
    project: &str,
    request: &str,
    kind: &str,
    uid: &str,
) -> anyhow::Result<()> {
    insert_undo_journal_in_tx(
        conn,
        UndoJournalInsert {
            id: request,
            project_id: project,
            surface: "agent-chat",
            entity_kind: kind,
            entity_id: "対象",
            op_kind: "create",
            before_json: None,
            after_json: None,
            base_version: 0,
            result_version: 1,
            change_event_uid: Some(uid),
        },
    )
}

fn 保存済み証跡(
    db: &Database,
    project: &str,
    request: &str,
    receipt_domain: Option<&str>,
    event: (&str, &str),
    payload: &Value,
) {
    let uid = if receipt_domain == Some("ai_tree_plan_apply") {
        request
    } else {
        "変更イベント"
    };
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        変更イベントを保存(&tx, project, uid, event, &payload.to_string())?;
        match receipt_domain {
            Some(domain) => 冪等性記録を保存(
                &tx,
                project,
                domain,
                request,
                &json!({"changeEventUid": uid}),
            )?,
            None => 取り消し記録を保存(&tx, project, request, event.0, uid)?,
        }
        tx.commit()?;
        Ok(())
    })
    .expect("証跡を保存");
}

#[test]
fn 台帳の反映証跡を十四の書換えごとに照会する() {
    for (tool, receipt, domain, op) in [
        (
            "create_codex_entry",
            Some("renderer_agent_codex_create"),
            "codex",
            "entry.create",
        ),
        (
            "update_codex_entry",
            Some("agent_codex_update"),
            "codex",
            "entry.update",
        ),
        ("create_foreshadow", None, "foreshadow", "foreshadow.create"),
        ("update_foreshadow", None, "foreshadow", "foreshadow.update"),
        ("create_snippet", None, "snippet", "snippet.create"),
        ("create_event", None, "event", "event.create"),
        (
            "update_event",
            Some("agent_event_update"),
            "event",
            "event.update",
        ),
        (
            "delete_event",
            Some("agent_event_delete"),
            "event",
            "event.delete",
        ),
        (
            "set_event_participants",
            Some("agent_event_participants"),
            "event",
            "event.participants",
        ),
        ("stamp_scene_event", None, "event", "event.stamp"),
        ("unstamp_scene_event", None, "event", "event.unstamp"),
        ("add_event_relation", None, "event", "event.relation_add"),
        (
            "remove_event_relation",
            None,
            "event",
            "event.relation_remove",
        ),
        (
            "apply_ai_tree_plan",
            Some("ai_tree_plan_apply"),
            "grid",
            "tree.aiScaffold",
        ),
        (
            "apply_ai_tree_plan",
            Some("ai_tree_plan_apply"),
            "grid",
            "tree.aiReorganize",
        ),
    ] {
        let db = 台帳を用意(tool);
        let request = 要求id(tool);
        db.with_conn(|conn| {
            conn.pragma_update(None, "query_only", true)?;
            Ok(())
        })
        .expect("読み取り専用にする");
        let before = 読み取り前後の状態(&db);
        assert_eq!(照会(&db), ToolCommitEvidence::NotFound, "{tool}");
        assert!(読み取り前後の状態(&db) == before, "{tool}");

        db.with_conn(|conn| {
            conn.pragma_update(None, "query_only", false)?;
            Ok(())
        })
        .expect("試験用の書き込みを許可する");
        保存済み証跡(
            &db,
            "p",
            &request,
            receipt,
            (domain, op),
            &元の証跡(&request),
        );
        db.with_conn(|conn| {
            conn.pragma_update(None, "query_only", true)?;
            Ok(())
        })
        .expect("読み取り専用にする");
        let before = 読み取り前後の状態(&db);
        assert_eq!(照会(&db), ToolCommitEvidence::Committed, "{tool}");
        assert!(読み取り前後の状態(&db) == before, "{tool}");
    }
}

#[test]
fn 台帳の反映証跡は同じ要求idでも元の発行と一致しなければ不明になる() {
    for (tool, receipt, event) in [
        ("create_event", None, ("event", "event.create")),
        (
            "update_event",
            Some("agent_event_update"),
            ("event", "event.update"),
        ),
    ] {
        let request = 要求id(tool);
        for (field, value) in [
            ("mainOwnedProvenanceId", json!("別の発行")),
            ("requestId", json!("別の要求")),
            ("executionId", json!("別の実行")),
            ("toolCallId", json!("別の呼出し")),
            ("chatMessageId", json!("別の発言")),
            ("traceId", json!("別の追跡id")),
            ("mainOwnedProvenanceId", Value::Null),
        ] {
            let db = 台帳を用意(tool);
            let mut payload = 元の証跡(&request);
            payload["authorityEvidence"]["provenance"][field] = value;
            保存済み証跡(&db, "p", &request, receipt, event, &payload);
            assert_eq!(照会(&db), ToolCommitEvidence::Unknown, "{tool} {field}");
        }
        let db = 台帳を用意(tool);
        保存済み証跡(
            &db,
            "default-project",
            &request,
            receipt,
            event,
            &元の証跡(&request),
        );
        assert_eq!(照会(&db), ToolCommitEvidence::Unknown, "{tool} 別作品");
        let db = 台帳を用意(tool);
        保存済み証跡(
            &db,
            "p",
            &request,
            receipt,
            ("event", "event.delete"),
            &元の証跡(&request),
        );
        assert_eq!(照会(&db), ToolCommitEvidence::Unknown, "{tool} 別操作");
    }
}

#[test]
fn 台帳の反映証跡は別の所有者と別の実行と対象外の回や道具では不明になる() {
    let tool = "create_event";
    let db = 台帳を用意(tool);
    let request = 要求id(tool);
    保存済み証跡(
        &db,
        "p",
        &request,
        None,
        ("event", "event.create"),
        &元の証跡(&request),
    );
    for keys in [
        ["other-owner", "r", EXECUTION_ID, CALL],
        ["owner", "other-run", EXECUTION_ID, CALL],
        ["owner", "r", "other-execution", CALL],
        ["owner", "r", EXECUTION_ID, "other-call"],
    ] {
        let [owner, run, execution, call] = keys;
        assert_eq!(
            read_tool_commit_evidence(&db, owner, run, execution, call),
            ToolCommitEvidence::Unknown,
            "{keys:?}"
        );
    }
    let 別経路 = 経路付きの台帳を用意(tool, RunRoute::Mastra);
    保存済み証跡(
        &別経路,
        "p",
        &request,
        None,
        ("event", "event.create"),
        &元の証跡(&request),
    );
    assert_eq!(照会(&別経路), ToolCommitEvidence::Unknown);

    for tool in [
        "propose_scene_body",
        "run_app_command",
        "apply_layout_preset",
        "propose_setting_change",
        "get_codex_entry",
    ] {
        assert_eq!(
            照会(&台帳を用意(tool)),
            ToolCommitEvidence::Unknown,
            "{tool}"
        );
    }
}

#[test]
fn 台帳の反映証跡は旧形式と欠けた証跡と照会エラーを不明にする() {
    let tool = "create_event";
    let request = 要求id(tool);
    let event = ("event", "event.create");
    for ledger in [
        "json_remove(tool_call_ledger, '$[0].mainOwnedProvenanceId')",
        "json_set(tool_call_ledger, '$[0].capabilityState', 'issued')",
        "json_set(tool_call_ledger, '$[0].argsDigest', '')",
    ] {
        let db = 台帳を用意(tool);
        保存済み証跡(&db, "p", &request, None, event, &元の証跡(&request));
        db.with_conn(|conn| {
            conn.execute_batch(&format!(
                "CREATE TEMP VIEW agent_runs AS
                 SELECT run_id, project_id, chat_session_id, execution_owner, route, created_at,
                        {ledger} AS tool_call_ledger FROM main.agent_runs"
            ))?;
            Ok(())
        })
        .expect("旧形式の台帳を読み取り用のビューで再現する");
        assert_eq!(照会(&db), ToolCommitEvidence::Unknown, "{ledger}");
    }

    for field in ["authorityEvidence", "requestHash"] {
        let db = 台帳を用意(tool);
        let mut payload = 元の証跡(&request);
        payload.as_object_mut().unwrap().remove(field);
        保存済み証跡(&db, "p", &request, None, event, &payload);
        assert_eq!(照会(&db), ToolCommitEvidence::Unknown, "{field}");
    }

    let db = 台帳を用意(tool);
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        変更イベントを保存(
            &tx,
            "p",
            "変更イベント",
            event,
            &元の証跡(&request).to_string(),
        )?;
        取り消し記録を保存(&tx, "p", &request, event.0, "無関係な変更イベント")?;
        tx.commit()?;
        Ok(())
    })
    .expect("対応する変更イベントがない取り消し記録を用意する");
    assert_eq!(照会(&db), ToolCommitEvidence::Unknown);

    db.with_conn(|conn| {
        conn.execute_batch("ALTER TABLE undo_journal RENAME TO unavailable_undo_journal")?;
        Ok(())
    })
    .expect("取り消し記録の照会を失敗させる");
    assert_eq!(照会(&db), ToolCommitEvidence::Unknown);

    let tool = "apply_ai_tree_plan";
    let db = 台帳を用意(tool);
    let request = 要求id(tool);
    保存済み証跡(
        &db,
        "p",
        &request,
        Some("別の領域"),
        ("grid", "tree.aiScaffold"),
        &元の証跡(&request),
    );
    assert_eq!(照会(&db), ToolCommitEvidence::Unknown);
}

fn 書込み文脈(request: &str, event_uid: &str) -> RendererCanonicalWriteContext {
    serde_json::from_value(json!({
        "requestId": request, "eventUid": event_uid, "origin": "ai-apply",
        "authorityRoute": "interactive-agent-command", "caller": "chat-tool-executor",
        "controls": ["knowledge-write-policy", "stable-request-id", "agent-provenance",
            "field-authority", "typed-writer", "occ", "undo-journal", "change-event", "change-feed"],
        "provenance": 元の証跡(request)["authorityEvidence"]["provenance"]
    }))
    .expect("書込み文脈")
}

fn 出来事の入力(request: &str) -> AgentEventCreatePayload {
    serde_json::from_value(json!({
        "requestId": request, "projectId": "p", "sessionId": "s", "surface": "in-app-agent",
        "title": "出来事", "startTime": 0
    }))
    .expect("出来事の入力")
}

fn 保持期間より前に書き込む<T>(
    db: Database,
    write: impl FnOnce(&Database) -> anyhow::Result<T>,
) -> Database {
    // writer が追加する取り消し記録の既定日時を、保持期間より前にする。
    db.with_conn(|conn| {
        conn.create_scalar_function(
            "datetime",
            1,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_INNOCUOUS,
            |_| Ok("2000-01-01 00:00:00"),
        )?;
        Ok(())
    })
    .expect("試験用の保存日時を設定する");
    write(&db).expect("保持期間より前の記録を書き込む");
    // 照会と整理は標準の日時関数を持つ新しい接続で実行する。
    let copy = Database::new(Path::new(":memory:")).expect("照会用の接続を開く");
    db.with_conn(|conn| {
        copy.with_conn_mut(|target| {
            assert!(matches!(
                Backup::new(conn, target)?.step(-1)?,
                StepResult::Done
            ));
            Ok(())
        })
    })
    .expect("照会用の接続にデータを複製する");
    copy
}

#[test]
fn 台帳の反映証跡は実際の出来事作成が取り消された場合と反映された場合を区別する() {
    let db = 台帳を用意("create_event");
    let request = 要求id("create_event");
    let context = 書込み文脈(&request, "正本イベント");
    let input = 出来事の入力(&request);
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TRIGGER reject_event_receipt BEFORE INSERT ON change_events
             BEGIN SELECT RAISE(ABORT, '試験用の失敗'); END;",
        )?;
        Ok(())
    })
    .expect("証跡の書込みを失敗させる");
    let error = agent_event_create_with_authority_impl(&db, input.clone(), Some(context.clone()))
        .expect_err("同じトランザクションを取り消す");
    assert!(error.to_string().contains("試験用の失敗"), "{error:#}");
    assert_eq!(照会(&db), ToolCommitEvidence::NotFound);
    db.with_conn(|conn| {
        conn.execute_batch("DROP TRIGGER reject_event_receipt")?;
        Ok(())
    })
    .expect("書込みを許可する");
    agent_event_create_with_authority_impl(&db, input, Some(context)).expect("出来事を保存する");
    assert_eq!(照会(&db), ToolCommitEvidence::Committed);
}

#[test]
fn 台帳の反映証跡は実際の抜粋作成の取り消し記録が整理されても未反映にしない() {
    let db = 台帳を用意("create_snippet");
    let request = 要求id("create_snippet");
    let event_uid = "抜粋の変更イベント";
    let input: AgentSnippetCreatePayload = serde_json::from_value(json!({
        "requestId": request, "projectId": "p", "sessionId": "s",
        "title": "抜粋", "authorshipSpans": []
    }))
    .expect("抜粋の入力");
    let db = 保持期間より前に書き込む(db, |db| {
        renderer_agent_snippet_create_impl(db, input, 書込み文脈(&request, event_uid))
    });
    assert_eq!(照会(&db), ToolCommitEvidence::Committed);

    assert_eq!(
        db.prune_old_logs_for_workspace_maintenance(90)
            .expect("保持期間を過ぎた記録を整理する"),
        1
    );
    assert_eq!(照会(&db), ToolCommitEvidence::Unknown);
}

#[test]
fn 台帳の反映証跡は実際の出来事更新を冪等性記録から確かめる() {
    let db = 台帳を用意("update_event");
    let created = agent_event_create_with_authority_impl(
        &db,
        出来事の入力("更新前の作成要求"),
        Some(書込み文脈("更新前の作成要求", "作成の変更イベント")),
    )
    .expect("更新対象を作成する");
    let input: AgentEventUpdatePayload = serde_json::from_value(json!({
        "projectId": "p", "sessionId": "s", "surface": "in-app-agent",
        "eventId": created["entityId"], "baseVersion": created["version"], "title": "更新後"
    }))
    .expect("出来事更新の入力");
    let request = 要求id("update_event");
    let event_uid = "更新の変更イベント";
    let db = 保持期間より前に書き込む(db, |db| {
        agent_event_update_with_authority_impl(db, input, 書込み文脈(&request, event_uid))
    });
    assert_eq!(
        db.prune_old_logs_for_workspace_maintenance(90)
            .expect("冪等性記録を残し、取り消し記録を整理する"),
        1
    );
    assert_eq!(照会(&db), ToolCommitEvidence::Committed);
}

#[test]
fn 台帳の反映証跡は保持期間内と確かめられない回を未反映にしない() {
    for tool in ["create_snippet", "update_event"] {
        for timestamp in [
            "datetime('now', '-91 days')",
            "'日時不明'",
            "datetime('now', '+1 day')",
        ] {
            let db = 台帳を用意(tool);
            db.with_conn(|conn| {
                conn.execute_batch(&format!(
                    "CREATE TEMP VIEW agent_runs AS
                     SELECT run_id, project_id, chat_session_id, execution_owner, route,
                            tool_call_ledger, {timestamp} AS created_at FROM main.agent_runs"
                ))?;
                Ok(())
            })
            .expect("指定した作成日時を読み取り用のビューで再現する");
            assert_eq!(照会(&db), ToolCommitEvidence::Unknown, "{tool} {timestamp}");
        }
    }
}

#[test]
fn 台帳の反映証跡は別領域や旧形式に同じ要求があれば未反映にしない() {
    for (tool, domain) in [
        ("update_event", Some("旧領域")),
        ("update_event", Some("agent_event_update")),
        ("update_event", None),
        ("create_snippet", Some("旧領域")),
    ] {
        let db = 台帳を用意(tool);
        let request = 要求id(tool);
        db.with_conn(|conn| {
            match domain {
                Some("agent_event_update") => {
                    変更イベントを保存(
                        conn,
                        "p",
                        "変更イベント",
                        ("旧領域", "旧操作"),
                        &元の証跡(&request).to_string(),
                    )?;
                    冪等性記録を保存(
                        conn,
                        "p",
                        "agent_event_update",
                        &request,
                        &json!({}),
                    )?;
                }
                Some(domain) => 冪等性記録を保存(
                    conn,
                    "p",
                    domain,
                    &request,
                    &json!({"changeEventUid": "変更イベント"}),
                )?,
                None => 取り消し記録を保存(conn, "p", &request, "旧領域", "変更イベント")?,
            }
            Ok(())
        })
        .expect("指定の証跡を用意する");
        assert_eq!(照会(&db), ToolCommitEvidence::Unknown, "{tool} {domain:?}");
    }

    let tool = "create_snippet";
    let request = 要求id(tool);
    for payload in [
        元の証跡(&request).to_string(),
        json!({"requestId": request}).to_string(),
        "読めない履歴".into(),
    ] {
        let db = 台帳を用意(tool);
        db.with_conn(|conn| {
            変更イベントを保存(conn, "p", "変更イベント", ("旧領域", "旧操作"), &payload)
        })
        .expect("変更イベントだけを用意する");
        assert_eq!(照会(&db), ToolCommitEvidence::Unknown, "{payload}");
    }
}
