use std::path::Path;

use rusqlite::Connection;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::agent_runs::{
    self, ActiveStatus, AnalysisReadBasisEntryV1, AnalysisReadBasisRevision, ApprovalDecision,
    ApprovalInvalidation, CapabilityState, ClaimAnswer, ClaimRequest, ExecutionState,
    FinalizingEvidence, FinalizingRun, InterruptReason, LedgerEntry, NotResumableReason,
    OpenApproval, OpenQuestion, PendingApproval, RecoveryOutcome, RecoveryResult,
    ResumeBlockReason, ResumeGate, RunRoute, RunStart, RunState, RunStatus, TerminalOutcome,
    ToolCallUpdate, UnfinishedRun,
};
use crate::mastra_memory::{message_write_with_owner, MemoryMessageInput, MessageWriteCommand};
use crate::{test_support::current_schema_memory, Database};

pub(crate) fn temp_workspace() -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("grimodex-agent-runs-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&path).expect("create temp workspace");
    path
}

fn seed(db: &Database, sessions: &[&str]) {
    db.with_conn(|conn| {
        conn.execute("INSERT INTO projects (id) VALUES ('p')", [])?;
        for session in sessions {
            conn.execute(
                "INSERT INTO chat_sessions (id,project_id) VALUES (?1,'p')",
                [session],
            )?;
        }
        Ok(())
    })
    .expect("seed project and sessions");
}

fn start<'a>(run_id: &'a str, session: &'a str, owner: &'a str) -> RunStart<'a> {
    RunStart {
        run_id,
        project_id: "p",
        chat_session_id: session,
        turn_id: "turn",
        route: RunRoute::Legacy,
        mastra_memory_turn: false,
        origin_user_message_id: "user-message",
        origin_assistant_message_id: None,
        model_provider_id: "provider",
        model_id: "model",
        endpoint_hash: "endpoint-hash",
        execution_owner: owner,
    }
}

#[test]
fn 保存の証拠と返答本文の有無を読み取り専用で区別する() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s", "other"]);
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id) VALUES ('other-project');
             INSERT INTO chat_messages (id,session_id,role,content,metadata) VALUES
                ('user-message','s','user','user text',NULL),
                ('empty-user','s','user','',NULL),
                ('reserved','s','assistant','',NULL),
                ('body','s','assistant','answer',NULL),
                ('stopped','s','assistant','','{\"stopped\":true}');",
        )?;
        Ok(())
    })
    .expect("seed messages");
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("seed run");

    let before = 読み取り前後の状態(&db);

    for (project, session, user, assistant, expected) in [
        ("p", "s", "user-message", "body", (true, true, true)),
        ("p", "s", "empty-user", "body", (true, true, true)),
        ("p", "s", "user-message", "stopped", (true, true, false)),
        ("p", "s", "user-message", "reserved", (true, false, false)),
        ("p", "s", "user-message", "missing", (true, false, false)),
        ("p", "s", "missing", "body", (false, true, true)),
        ("p", "s", "missing-u", "missing-a", (false, false, false)),
        ("p", "s", "body", "user-message", (false, false, false)),
        ("p", "other", "user-message", "body", (false, false, false)),
        ("other-project", "s", "user-message", "body", (false, false, false)),
    ] {
        let request = serde_json::from_value(json!({
            "projectId": project,
            "chatSessionId": session,
            "userMessageId": user,
            "assistantMessageId": assistant,
        }))
        .expect("valid request");
        let actual = agent_runs::read_turn_persistence(&db, request).expect("read persistence");
        assert_eq!(
            serde_json::to_value(actual).expect("serialize persistence"),
            json!({
                "userMessageComplete": expected.0,
                "assistantMessageComplete": expected.1,
                "assistantContentPresent": expected.2,
            }),
            "{project}/{session}/{user}/{assistant}"
        );
    }
    assert!(読み取り前後の状態(&db) == before);
}

#[test]
fn run_interactions_are_scoped_and_only_expose_approval_state() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s", "other-session"]);
    agent_runs::start_run(&db, &start("other-run", "s", "owner")).expect("start other run");
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id) VALUES ('other-project');
             UPDATE agent_runs SET status='completed',terminal_reason='completed'
              WHERE run_id='other-run';
             INSERT INTO agent_run_interactions
               (interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,
                args_digest,request,status)
             VALUES ('a-other','other-run','other-run','s','approval','other-tool','write',
                     'digest','private request','expired');",
        )?;
        Ok(())
    })
    .expect("seed other run interaction");
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start run");

    let read = |project, session, run| {
        let request = serde_json::from_value(json!({
            "projectId": project, "chatSessionId": session, "runId": run,
        }))
        .expect("valid request");
        agent_runs::read_run_interactions(&db, request)
    };
    assert!(read("p", "s", "r").expect("read empty run").is_empty());

    let cases = [
        ("a", "approval", "pending", None, 0),
        ("b", "approval", "resolved", Some("approved"), 1),
        ("c", "approval", "resolved", Some("rejected"), 1),
        ("d", "approval", "superseded", None, 2),
        ("e", "approval", "expired", None, 2),
        ("f", "approval", "cancelled", Some(""), 2),
        ("g", "user_question", "resolved", Some("private answer"), 1),
    ];
    db.with_conn(|conn| {
        for (id, kind, status, resolution, version) in cases.into_iter().rev() {
            conn.execute(
                "INSERT INTO agent_run_interactions
                   (interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,
                    args_digest,request,target_basis,status,resolution,version)
                 VALUES (?1,'r','r','s',?2,'tool-' || ?1,'private tool','private digest',
                         'private request','[]',?3,?4,?5)",
                rusqlite::params![id, kind, status, resolution, version],
            )?;
        }
        Ok(())
    })
    .expect("seed run interactions");

    let rows = read("p", "s", "r").expect("read run interactions");
    let expected = cases.map(|(id, kind, status, _, version)| {
        let resolution = match id {
            "b" => Some("approved"),
            "c" => Some("rejected"),
            _ => None,
        };
        json!({"interactionId": id, "toolCallId": format!("tool-{id}"), "kind": kind,
               "status": status, "resolution": resolution, "version": version})
    });
    assert_eq!(
        serde_json::to_value(rows).expect("serialize"),
        json!(expected)
    );
    for (project, session, run) in [
        ("other-project", "s", "r"),
        ("p", "other-session", "r"),
        ("p", "s", "missing"),
    ] {
        assert_eq!(
            read(project, session, run)
                .expect_err("out of scope")
                .to_string(),
            "AGENT_RUN_NOT_FOUND"
        );
    }
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_run_interactions SET resolution='private answer' WHERE interaction_id='b'",
            [],
        )?;
        Ok(())
    })
    .expect("seed malformed approval resolution");
    assert_eq!(
        read("p", "s", "r")
            .expect_err("invalid resolution")
            .to_string(),
        "AGENT_RUN_INTERACTION_RESOLUTION_INVALID"
    );
}

#[test]
fn run_interaction_read_errors_above_the_row_limit() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start run");
    db.with_conn(|conn| {
        conn.execute_batch(
            "WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<256)
             INSERT INTO agent_run_interactions
               (interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,
                args_digest,request,status)
             SELECT 'interaction-' || n,'r','r','s','approval','tool-' || n,'write',
                    'digest','','expired' FROM ids;",
        )?;
        Ok(())
    })
    .expect("seed interactions up to the limit");

    let read = || {
        let request = serde_json::from_value(json!({
            "projectId": "p", "chatSessionId": "s", "runId": "r",
        }))
        .expect("valid request");
        agent_runs::read_run_interactions(&db, request)
    };
    assert_eq!(read().expect("read at the limit").len(), 256);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO agent_run_interactions
               (interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,
                args_digest,request,status)
             VALUES ('interaction-257','r','r','s','approval','tool-257','write','digest','','expired')",
            [],
        )?;
        Ok(())
    })
    .expect("add one interaction above the limit");
    assert_eq!(
        read().expect_err("overflow").to_string(),
        "AGENT_RUN_INTERACTION_LIMIT"
    );
}

#[test]
fn 部分保存の印がある返答は完全保存に数えない() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO chat_messages (id,session_id,role,content,metadata) VALUES
                ('timeout-body','s','assistant','answer','{\"stopped\":true,\"stop_reason\":\"approval_timeout\"}'),
                ('timeout-empty','s','assistant','','{\"stopped\":true,\"stop_reason\":\"approval_timeout\"}'),
                ('resuming','s','assistant','','{\"resuming\":true}'),
                ('stopped','s','assistant','','{\"stopped\":true}'),
                ('invalid-json','s','assistant','','not json'),
                ('array','s','assistant','','[1]'),
                ('not-resuming','s','assistant','','{\"resuming\":false}'),
                ('user-stop','s','assistant','','{\"stop_reason\":\"user_stop\"}');",
        )?;
        Ok(())
    })
    .expect("seed messages");
    let before = 読み取り前後の状態(&db);

    for (assistant, complete, content, partial) in [
        ("timeout-body", false, true, true),
        ("timeout-empty", false, false, true),
        ("resuming", false, false, true),
        ("stopped", true, false, false),
        ("invalid-json", true, false, false),
        ("array", true, false, false),
        ("not-resuming", true, false, false),
        ("user-stop", true, false, false),
        ("missing", false, false, false),
    ] {
        let request = serde_json::from_value(json!({
            "projectId": "p",
            "chatSessionId": "s",
            "userMessageId": "missing-user",
            "assistantMessageId": assistant,
        }))
        .expect("valid request");
        let actual = agent_runs::read_turn_persistence(&db, request).expect("read persistence");
        let mut expected = json!({
            "userMessageComplete": false,
            "assistantMessageComplete": complete,
            "assistantContentPresent": content,
        });
        if partial {
            expected["assistantPartial"] = json!(true);
        }
        assert_eq!(
            serde_json::to_value(actual).expect("serialize persistence"),
            expected,
            "{assistant}"
        );
    }
    assert!(読み取り前後の状態(&db) == before);
}

#[test]
fn 履歴切断は同じ会話の作者行と起点以前の順序を照合する() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s", "other"]);
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO chat_messages (id,session_id,role,content,created_at) VALUES
                ('before','s','user','前','2026-12-03T02:59:59.000Z'),
                ('origin','s','user','起点','2026-12-03T03:00:00.000Z'),
                ('fractional-origin','s','user','小数秒のある起点','2026-12-03T03:00:00.500Z'),
                ('tie','s','user','同時','2026-12-03T03:00:00.000Z'),
                ('legacy-tie','s','user','同時','2026-12-03 03:00:00'),
                ('legacy-before','s','user','前の秒','2026-12-03 02:59:59'),
                ('offset-before','s','user','時刻だけ先','2026-12-03T04:00:00+02:00'),
                ('after','s','user','後','2026-12-03T03:00:01.000Z'),
                ('foreign','other','user','別会話','2026-12-03T02:59:59.000Z'),
                ('assistant','s','assistant','返答','2026-12-03T02:59:59.000Z');",
        )?;
        Ok(())
    })
    .expect("発言を用意");
    let before = 読み取り前後の状態(&db);
    let checkpoint_time = "2026-12-03T03:00:00.000Z";
    for (project, origin, cut, fallback, allowed) in [
        ("p", "origin", "origin", None, true),
        ("p", "origin", "before", None, true),
        (
            "p",
            "origin",
            "after",
            Some("2026-12-03T04:00:00.000Z"),
            false,
        ),
        ("p", "origin", "tie", None, false),
        ("p", "origin", "legacy-tie", None, false),
        ("p", "fractional-origin", "legacy-tie", None, false),
        ("p", "fractional-origin", "tie", None, true),
        ("p", "fractional-origin", "legacy-before", None, true),
        ("p", "origin", "offset-before", None, false),
        ("p", "origin", "foreign", None, false),
        ("p", "origin", "assistant", None, false),
        ("p", "origin", "missing", None, false),
        ("別作品", "origin", "before", None, false),
        ("p", "unsaved", "before", Some(checkpoint_time), true),
        ("p", "unsaved", "after", Some(checkpoint_time), false),
        ("p", "unsaved", "tie", Some(checkpoint_time), false),
        (
            "p",
            "unsaved",
            "legacy-tie",
            Some("2026-12-03T03:00:00.500Z"),
            false,
        ),
        ("p", "unsaved", "unsaved", Some(checkpoint_time), false),
        ("p", "unsaved", "before", None, false),
        ("p", "foreign", "before", Some(checkpoint_time), false),
        ("p", "assistant", "before", Some(checkpoint_time), false),
    ] {
        let mut payload = json!({
            "projectId": project,
            "chatSessionId": "s",
            "userMessageId": origin,
            "assistantMessageId": "assistant",
            "historyCutMessageId": cut,
        });
        if let Some(fallback) = fallback {
            payload["originUserCreatedAt"] = json!(fallback);
        }
        let request = serde_json::from_value(payload).expect("履歴切断の入力");
        let actual = agent_runs::read_turn_persistence(&db, request).expect("保存状態の読取");
        assert_eq!(
            serde_json::to_value(actual).unwrap(),
            json!({
                "userMessageComplete": matches!(origin, "origin" | "fractional-origin") && project == "p",
                "assistantMessageComplete": project == "p",
                "assistantContentPresent": project == "p",
                "historyCutAllowed": allowed,
            }),
            "{project}/{origin}/{cut}/{fallback:?}",
        );
    }
    assert!(読み取り前後の状態(&db) == before);
}

#[test]
fn 保存の読み取りは不正な入力を拒む() {
    let valid = json!({
        "projectId": "p",
        "chatSessionId": "s",
        "userMessageId": "u",
        "assistantMessageId": "a",
    });
    let parse = serde_json::from_value::<agent_runs::TurnPersistenceRequest>;
    assert!(parse(valid.clone()).is_ok());
    for field in [
        "projectId",
        "chatSessionId",
        "userMessageId",
        "assistantMessageId",
    ] {
        for invalid in [
            json!(""),
            json!(" "),
            json!(" id"),
            json!("id "),
            json!(1),
            json!(null),
        ] {
            let mut payload = valid.clone();
            payload[field] = invalid;
            assert!(parse(payload.clone()).is_err(), "{payload}");
        }
        let mut payload = valid.clone();
        payload.as_object_mut().unwrap().remove(field);
        assert!(parse(payload).is_err(), "missing {field}");
    }
    let mut cut = valid.clone();
    cut["historyCutMessageId"] = json!("x".repeat(512));
    assert!(parse(cut.clone()).is_ok());
    for invalid in [
        json!("x".repeat(513)),
        json!(""),
        json!(" cut"),
        json!(1),
        json!(null),
    ] {
        cut["historyCutMessageId"] = invalid;
        assert!(parse(cut.clone()).is_err(), "{cut}");
    }
    cut["historyCutMessageId"] = json!("cut");
    cut["originUserCreatedAt"] = json!("2026-12-03T03:00:00.000Z");
    assert!(parse(cut.clone()).is_ok());
    for invalid in [json!("不明"), json!(1), json!(null)] {
        cut["originUserCreatedAt"] = invalid;
        assert!(parse(cut.clone()).is_err(), "{cut}");
    }
    let mut timestamp_only = valid.clone();
    timestamp_only["originUserCreatedAt"] = json!("2026-12-03T03:00:00.000Z");
    assert!(parse(timestamp_only).is_err());
    let mut unknown = valid;
    unknown["route"] = json!("legacy");
    assert!(parse(unknown).is_err());
    assert!(parse(json!(["p", "s", "u", "a"])).is_err());
}

const EXECUTION_ID: &str = "execution";

mod approval_recovery;
mod author_discard;
mod commit_evidence;
mod detached_approval;

fn ledger_entry(id: &str) -> LedgerEntry {
    LedgerEntry {
        tool_call_id: id.into(),
        name: "write_scene".into(),
        canonical_args: json!({"id":"scene"}),
        args_digest: "digest".into(),
        execution_id: EXECUTION_ID.into(),
        chat_message_id: "message".into(),
        main_owned_provenance_id: "provenance".into(),
        model: "model".into(),
        capability_state: CapabilityState::NotIssued,
        execution_state: ExecutionState::Pending,
    }
}

fn 読み取り前後の状態(db: &Database) -> impl PartialEq {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare("SELECT * FROM agent_runs ORDER BY run_id")?;
        let column_count = stmt.column_count();
        let runs = stmt
            .query_map([], |row| {
                (0..column_count)
                    .map(|column| row.get::<_, rusqlite::types::Value>(column))
                    .collect::<rusqlite::Result<Vec<_>>>()
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((crate::read_db_clock(conn)?, runs))
    })
    .expect("書込み時計と全 Run を取得")
}

#[test]
fn 概要は本文を含まずバイト数と全欄を返す() {
    let db = current_schema_memory().expect("スキーマ");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("開始");
    agent_runs::append_tool_calls(
        &db,
        "r",
        "owner",
        vec![LedgerEntry {
            canonical_args: json!({"body": "台帳の印"}),
            ..ledger_entry("tool")
        }],
    )
    .expect("台帳");
    let checkpoint = json!({"body": "チェックポイントの印"});
    let checkpoint_bytes = checkpoint.to_string().len();
    assert!(checkpoint_bytes > checkpoint.to_string().chars().count());
    agent_runs::write_checkpoint(&db, "r", "owner", 2, &checkpoint, "digest")
        .expect("チェックポイント");
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "q",
            run_id: "r",
            owner: "owner",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "質問文の印",
        },
    )
    .expect("質問");
    db.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE agent_runs SET origin_assistant_message_id='assistant-message',
                    finalizing_target_status='completed',finalizing_target_reason='completed',
                    resume_block_detail='endpoint_changed',
                    activity_at='2026-12-03 00:00:01',created_at='2026-12-03 00:00:00'
              WHERE run_id='r';
             UPDATE agent_run_interactions SET version=3 WHERE interaction_id='q';
             INSERT INTO chat_messages (id,session_id,role,content)
                VALUES ('user-message','s','user','作者の発言の印');",
        )?;
        Ok(())
    })
    .expect("固定値を準備");
    let before = 読み取り前後の状態(&db);
    let status_before = agent_runs::get_run_status(&db, "r").expect("既存の状態");
    let unfinished_before =
        agent_runs::get_unfinished_run_for_session(&db, "s").expect("既存の未完了の回");
    let view = agent_runs::get_run_view(&db, "r", Some("owner"))
        .expect("概要を読む")
        .expect("概要が存在する");
    let wire = serde_json::to_value(view).expect("概要を JSON にする");
    let encoded = wire.to_string();
    for marker in [
        "チェックポイントの印",
        "台帳の印",
        "質問文の印",
        "作者の発言の印",
    ] {
        assert!(!encoded.contains(marker), "概要に本文が混入した");
    }
    assert_eq!(
        wire,
        json!({
            "runId": "r",
            "projectId": "p",
            "chatSessionId": "s",
            "status": "waiting_user",
            "version": 1,
            "resumable": true,
            "terminalReason": null,
            "interruptReason": null,
            "notResumableReason": null,
            "resumeBlockDetail": "endpoint_changed",
            "finalizingTargetReason": "completed",
            "ownedByCaller": true,
            "turnId": "turn",
            "route": "legacy",
            "mastraMemoryTurn": false,
            "originUserMessageId": "user-message",
            "originAssistantMessageId": "assistant-message",
            "modelProviderId": "provider",
            "modelId": "model",
            "endpointHash": "endpoint-hash",
            "activityAt": "2026-12-03 00:00:01",
            "createdAt": "2026-12-03 00:00:00",
            "finalizingTargetStatus": "completed",
            "checkpointStep": 2,
            "checkpointBytes": checkpoint_bytes,
            "ledgerEntryCount": 1,
            "pending": {"kind": "user_question", "interactionId": "q", "version": 3},
        })
    );
    assert!(agent_runs::get_run_view(&db, "不存在の回", None)
        .expect("存在しない回を読む")
        .is_none());
    assert_eq!(
        agent_runs::get_run_status(&db, "r").expect("状態を再読"),
        status_before
    );
    assert_eq!(
        agent_runs::get_unfinished_run_for_session(&db, "s").expect("未完了の回を再読"),
        unfinished_before
    );
    assert!(
        読み取り前後の状態(&db) == before,
        "概要の読み取りで状態が変わった"
    );
}

#[test]
fn 再開状態は回の状態と呼び手の所有権を照合する() {
    let db = current_schema_memory().expect("スキーマ");
    let cases = [
        ("running", None),
        ("waiting_user", None),
        ("waiting_approval", None),
        ("finalizing", None),
        ("interrupted", None),
        ("completed", Some("completed")),
        ("failed", Some("provider_error")),
        ("cancelled", Some("user_stop")),
        ("discarded", Some("discarded_by_author")),
    ];
    seed(&db, &cases.map(|(status, _)| status));
    let checkpoint = json!({"body": "再開本文"});
    let ledger = serde_json::to_value([ledger_entry("tool")]).expect("台帳の wire");
    for (status, terminal_reason) in cases {
        agent_runs::start_run(&db, &start(status, status, "owner")).expect("開始");
        record_tools(&db, status, "owner", &["tool"]);
        agent_runs::write_checkpoint(&db, status, "owner", 2, &checkpoint, "digest")
            .expect("チェックポイント");
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE agent_runs SET status=?1,terminal_reason=?2,version=7,
                        finalizing_target_status='completed',finalizing_target_reason='completed',
                        origin_assistant_message_id='assistant-message',activity_at='2026-12-03 00:00:01'
                  WHERE run_id=?1",
                rusqlite::params![status, terminal_reason],
            )?;
            Ok(())
        })
        .expect("状態を準備");
    }
    let before = 読み取り前後の状態(&db);
    let status_before = agent_runs::get_run_status(&db, "running").expect("既存の状態");
    for (status, terminal_reason) in cases {
        for caller in [Some("owner"), Some("other"), None] {
            let owned = caller == Some("owner");
            let result = agent_runs::read_resume_state(&db, status, caller);
            let error = if terminal_reason.is_some() {
                Some("AGENT_RUN_TERMINAL")
            } else if status != "interrupted" && !owned {
                Some("AGENT_RUN_OWNER_MISMATCH")
            } else {
                None
            };
            if let Some(code) = error {
                let Err(error) = result else {
                    panic!("{status} の読み取りを拒否しなかった");
                };
                assert_eq!(
                    error.to_string(),
                    code,
                    "{status} / 呼び手が owner: {owned}"
                );
            } else {
                let actual = serde_json::to_value(result.expect("再開状態を読む"))
                    .expect("再開状態を JSON にする");
                assert_eq!(
                    actual,
                    json!({
                        "runId": status, "status": status, "version": 7, "ownedByCaller": owned,
                        "checkpointStep": 2, "checkpointDigest": "digest",
                        "checkpoint": checkpoint, "ledger": ledger,
                    })
                );
            }
        }
    }
    assert_eq!(
        agent_runs::read_resume_state(&db, "不存在の回", None)
            .err()
            .expect("存在しない回を拒否")
            .to_string(),
        "AGENT_RUN_NOT_FOUND"
    );
    assert_eq!(
        agent_runs::get_run_status(&db, "running").expect("状態を再読"),
        status_before
    );
    assert!(
        読み取り前後の状態(&db) == before,
        "再開状態の読み取りで状態が変わった"
    );
}

#[test]
fn 停止の起点は自分の回か活動下限を満たしロックが空いた回からだけ読める() {
    let db = current_schema_memory().expect("スキーマ");
    let workspace = temp_workspace();
    let owner = "owner";
    let holder = agent_runs::try_lock_owner(&workspace, owner).expect("別接続でロックを保持");
    let origin = 停止の起点を準備(&db);
    let read = |caller, age| agent_runs::read_finalizing_origin(&db, &workspace, "r", caller, age);
    let expected = json!({"runId": "r", "version": 1, "origin": origin});
    let before = 読み取り前後の状態(&db);
    assert_eq!(
        serde_json::to_value(read(Some(owner), u32::MAX).expect("自 owner は読める")).unwrap(),
        expected
    );
    assert_eq!(
        read(Some("other"), 0)
            .err()
            .expect("別接続がロック中")
            .to_string(),
        "AGENT_RUN_OWNER_LOCK_BUSY"
    );
    assert!(読み取り前後の状態(&db) == before);
    drop(holder);

    // 秒が切り替わった測定はやり直し、活動下限とその 1 秒手前を固定する。
    let measured = (0..3).find_map(|_| {
        let set_activity = |update: bool| {
            db.with_conn(|conn| {
                if update {
                    conn.execute(
                        "UPDATE agent_runs SET activity_at=datetime('now','-1 day')",
                        [],
                    )?;
                }
                Ok(conn.query_row(
                    "SELECT unixepoch('now')-unixepoch(activity_at) FROM agent_runs",
                    [],
                    |row| row.get::<_, u32>(0),
                )?)
            })
            .expect("活動からの経過秒数")
        };
        let age = set_activity(true);
        let before = 読み取り前後の状態(&db);
        let too_recent = read(Some("other"), age + 1);
        let at_limit = read(None, age);
        assert!(読み取り前後の状態(&db) == before);
        (set_activity(false) == age).then_some((too_recent, at_limit))
    });
    let (too_recent, at_limit) = measured.expect("同じ秒で活動下限を測定");
    assert_eq!(
        too_recent.err().expect("活動下限の 1 秒手前").to_string(),
        "AGENT_RUN_ACTIVITY_TOO_RECENT"
    );
    assert_eq!(
        serde_json::to_value(at_limit.expect("活動下限と同じ秒数")).unwrap(),
        expected
    );
    assert!(agent_runs::try_lock_owner(&workspace, owner).is_ok());
    assert_eq!(
        agent_runs::read_resume_state(&db, "r", Some("other"))
            .err()
            .expect("従来の再開状態は他 owner を拒む")
            .to_string(),
        "AGENT_RUN_OWNER_MISMATCH"
    );
}

fn 停止の起点を準備(db: &Database) -> serde_json::Value {
    seed(db, &["s"]);
    agent_runs::start_run(db, &start("r", "s", "owner")).expect("開始");
    let origin = json!({
        "user": {"id": "user-message", "content": "依頼文", "createdAt": "1", "mentionedSceneIds": ["s"]},
        "assistant": {"id": "assistant-message", "createdAt": "2"},
    });
    let mut checkpoint = json!({
        "v": 1, "origin": origin, "turn": {}, "limits": {},
        "conversation": ["返答"], "question": {}, "ledger": [],
    });
    checkpoint["origin"]["user"]["metadata"] = json!("余分な情報");
    checkpoint["origin"]["assistant"]["content"] = json!("返答");
    agent_runs::write_checkpoint(db, "r", "owner", 1, &checkpoint, "digest").expect("起点を保存");
    record_tools(db, "r", "owner", &["tool"]);
    agent_runs::begin_finalizing(
        db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::UserStop,
        "assistant-message",
    )
    .expect("停止の保存を開始");
    origin
}

#[test]
fn 停止の起点はロック取得後の所有者変更と終端化を拒む() {
    for (update, code) in [
        (
            "UPDATE agent_runs SET execution_owner='caller' WHERE run_id='r'",
            "AGENT_RUN_OWNER_MISMATCH",
        ),
        (
            "UPDATE agent_runs SET status='cancelled',terminal_reason='user_stop' WHERE run_id='r'",
            "AGENT_RUN_TERMINAL",
        ),
    ] {
        let db = current_schema_memory().expect("スキーマ");
        let workspace = temp_workspace();
        停止の起点を準備(&db);
        drop(agent_runs::try_lock_owner(&workspace, "owner").expect("ロックファイルを準備"));

        let result =
            agent_runs::read_finalizing_origin_with(&db, &workspace, "r", Some("caller"), 0, || {
                assert!(
                    !agent_runs::owner_lock_is_available(&workspace, "owner").expect("ロックを確認")
                );
                let changed = db
                    .with_conn(|conn| Ok(conn.execute(update, [])?))
                    .expect("再読前に行を更新");
                assert_eq!(changed, 1);
            });
        assert_eq!(result.err().expect(code).to_string(), code);
    }
}

#[test]
fn 停止の起点は対象外の状態と写しからの復元を拒みロックファイルを作らない() {
    let db = current_schema_memory().expect("スキーマ");
    let workspace = temp_workspace();
    停止の起点を準備(&db);
    let read = |caller| agent_runs::read_finalizing_origin(&db, &workspace, "r", caller, 0);
    let before = 読み取り前後の状態(&db);
    assert_eq!(
        read(None)
            .err()
            .expect("既存のロックファイルがない")
            .to_string(),
        "AGENT_RUN_OWNER_LOCK_BUSY"
    );
    assert!(read(Some("owner")).is_ok());
    assert!(!workspace.join(".grimodex").exists());
    assert!(読み取り前後の状態(&db) == before);

    for (status, target, reason, terminal, code) in [
        (
            "finalizing",
            "completed",
            "completed",
            None,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        ),
        (
            "finalizing",
            "cancelled",
            "policy_revoked",
            None,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        ),
        (
            "finalizing",
            "completed",
            "user_stop",
            None,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        ),
        (
            "interrupted",
            "cancelled",
            "user_stop",
            None,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        ),
        (
            "running",
            "cancelled",
            "user_stop",
            None,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        ),
        (
            "cancelled",
            "cancelled",
            "user_stop",
            Some("user_stop"),
            "AGENT_RUN_TERMINAL",
        ),
    ] {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE agent_runs SET status=?1,finalizing_target_status=?2,
                    finalizing_target_reason=?3,terminal_reason=?4",
                rusqlite::params![status, target, reason, terminal],
            )?;
            Ok(())
        })
        .expect("対象外の状態を準備");
        let before = 読み取り前後の状態(&db);
        assert_eq!(
            read(Some("owner")).err().expect("読取を拒否").to_string(),
            code
        );
        assert!(読み取り前後の状態(&db) == before);
    }
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET status='finalizing',terminal_reason=NULL,
                     not_resumable_reason='restored_from_copy',resumable=0",
            [],
        )?;
        Ok(())
    })
    .expect("写しの印を準備");
    assert_eq!(
        read(Some("owner"))
            .err()
            .expect("写しの本文を拒否")
            .to_string(),
        "AGENT_RUN_NOT_RESUMABLE"
    );
    db.with_conn_mut(agent_runs::scrub_snapshot_copy_on_connection)
        .expect("写しの本文を消去");
    let before = 読み取り前後の状態(&db);
    assert_eq!(
        read(Some("owner"))
            .err()
            .expect("消去後の写しを拒否")
            .to_string(),
        "AGENT_RUN_NOT_RESUMABLE"
    );
    assert!(読み取り前後の状態(&db) == before);
}

#[test]
fn 停止の起点は未保存や不正な形や識別子の不一致で空になる() {
    let db = current_schema_memory().expect("スキーマ");
    let workspace = temp_workspace();
    let origin = 停止の起点を準備(&db);
    let mut wrong_user = origin.clone();
    wrong_user["user"]["id"] = json!("別のユーザー発言 ID");
    let mut wrong_assistant = origin.clone();
    wrong_assistant["assistant"]["id"] = json!("別のアシスタント発言 ID");
    let mut wrong_type = origin.clone();
    wrong_type["user"]["mentionedSceneIds"] = json!([1]);
    let mut positional_user = origin.clone();
    positional_user["user"] = json!(["user-message", "依頼文", "1", []]);
    for checkpoint in [
        None,
        Some("壊れた JSON".into()),
        Some(json!({"v": 2, "origin": origin}).to_string()),
        Some(json!({"v": 1}).to_string()),
        Some(json!({"v": 1, "origin": wrong_user}).to_string()),
        Some(json!({"v": 1, "origin": wrong_assistant}).to_string()),
        Some(json!({"v": 1, "origin": wrong_type}).to_string()),
        Some(json!([1, origin]).to_string()),
        Some(json!({"v": 1, "origin": positional_user}).to_string()),
    ] {
        db.with_conn(|conn| {
            conn.execute("UPDATE agent_runs SET checkpoint=?1", [checkpoint])?;
            Ok(())
        })
        .expect("読めないチェックポイントを準備");
        let before = 読み取り前後の状態(&db);
        let actual = agent_runs::read_finalizing_origin(&db, &workspace, "r", Some("owner"), 0)
            .expect("起点なしの状態を取得");
        assert_eq!(
            serde_json::to_value(actual).unwrap(),
            json!({"runId": "r", "version": 1, "origin": null})
        );
        assert!(読み取り前後の状態(&db) == before);
    }
}

#[test]
fn 壊れたチェックポイントのエラーに値を含めない() {
    let db = current_schema_memory().expect("スキーマ");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("回の印", "s", "owner")).expect("開始");
    for checkpoint in ["壊れた本文の印", "[]", "1", r#""x""#] {
        db.with_conn(|conn| {
            conn.execute("UPDATE agent_runs SET checkpoint=?1", [checkpoint])?;
            Ok(())
        })
        .expect("不正なチェックポイントを準備");
        let error = agent_runs::read_resume_state(&db, "回の印", Some("owner"))
            .err()
            .expect("不正なチェックポイントを拒否");
        assert_eq!(format!("{error:#}"), "AGENT_RUN_CHECKPOINT_INVALID");
    }
}

#[test]
fn 空のオブジェクトと未保存のチェックポイントを読む() {
    let db = current_schema_memory().expect("スキーマ");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("開始");
    for (checkpoint, expected) in [(None, json!(null)), (Some("{}"), json!({}))] {
        db.with_conn(|conn| {
            conn.execute("UPDATE agent_runs SET checkpoint=?1", [checkpoint])?;
            Ok(())
        })
        .expect("チェックポイントを準備");
        let resume =
            agent_runs::read_resume_state(&db, "r", Some("owner")).expect("再開状態を読む");
        assert_eq!(
            serde_json::to_value(resume).expect("再開状態を JSON にする")["checkpoint"],
            expected
        );
    }
}

#[test]
fn 壊れた台帳のエラーはチェックポイントと同じ符号だけを返す() {
    let db = current_schema_memory().expect("スキーマ");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("回の印", "s", "owner")).expect("開始");
    let errors = ["[{}]", "壊れた台帳の印"].map(|ledger| {
        db.with_conn(|conn| {
            if ledger != "[{}]" {
                conn.execute_batch("PRAGMA ignore_check_constraints=ON")?;
            }
            let updated = conn.execute("UPDATE agent_runs SET tool_call_ledger=?1", [ledger]);
            conn.execute_batch("PRAGMA ignore_check_constraints=OFF")?;
            updated?;
            Ok(())
        })
        .expect("不正な台帳を準備");
        let error = agent_runs::read_resume_state(&db, "回の印", Some("owner"))
            .err()
            .expect("不正な台帳を拒否");
        format!("{error:#}")
    });
    assert_eq!(errors, ["AGENT_RUN_CHECKPOINT_INVALID"; 2]);
}

#[test]
fn 終端と写しとマストラの概要および再開状態を読む() {
    let db = current_schema_memory().expect("スキーマ");
    seed(&db, &["copy", "terminal", "mastra"]);
    agent_runs::start_run(&db, &start("copy", "copy", "owner")).expect("開始");
    record_tools(&db, "copy", "owner", &["tool"]);
    agent_runs::write_checkpoint(&db, "copy", "owner", 3, &json!({"body": "本文"}), "digest")
        .expect("チェックポイント");
    agent_runs::start_run(&db, &start("terminal", "terminal", "owner")).expect("開始");
    agent_runs::finish_run_without_messages(&db, "terminal", "owner", 0, TerminalOutcome::UserStop)
        .expect("終端");
    db.with_conn_mut(agent_runs::scrub_snapshot_copy_on_connection)
        .expect("写しの本文を消去");
    agent_runs::start_run(
        &db,
        &RunStart {
            route: RunRoute::Mastra,
            mastra_memory_turn: true,
            ..start("mastra", "mastra", "owner")
        },
    )
    .expect("マストラの回を開始");
    record_tools(&db, "mastra", "owner", &["tool"]);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET resumable=1,not_resumable_reason=NULL,
                    checkpoint_step=3,checkpoint_digest='mastra-digest'
              WHERE run_id='mastra'",
            [],
        )?;
        Ok(())
    })
    .expect("以前のマストラ行を準備");

    for (id, status, reason, step, digest) in [
        ("copy", "interrupted", "restored_from_copy", 0, None),
        (
            "mastra",
            "running",
            "route_unsupported",
            3,
            Some("mastra-digest"),
        ),
    ] {
        let view = serde_json::to_value(
            agent_runs::get_run_view(&db, id, None)
                .expect("概要を読む")
                .expect("概要が存在する"),
        )
        .expect("概要を JSON にする");
        assert_eq!(view["status"], status);
        assert_eq!(view["resumable"], false);
        assert_eq!(view["notResumableReason"], reason);
        assert_eq!(view["checkpointStep"], step);
        assert_eq!(view["ownedByCaller"], false);
        assert_eq!(view["mastraMemoryTurn"], id == "mastra");
        assert!(view["pending"].is_null());
        if id == "copy" {
            assert_eq!(view["checkpointBytes"], 0);
            assert_eq!(view["interruptReason"], "copied_snapshot");
        }
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE agent_runs SET checkpoint='壊れた本文の印',tool_call_ledger='[{}]'
                  WHERE run_id=?1",
                [id],
            )?;
            Ok(())
        })
        .expect("壊れた保存状態を準備");
        let resume = serde_json::to_value(
            agent_runs::read_resume_state(&db, id, Some("owner")).expect("再開状態を読む"),
        )
        .expect("再開状態を JSON にする");
        assert_eq!(resume["checkpoint"], json!(null));
        assert_eq!(resume["ledger"], json!([]));
        assert_eq!(resume["checkpointStep"], step);
        assert_eq!(resume["checkpointDigest"], json!(digest));
    }
    let terminal = serde_json::to_value(
        agent_runs::get_run_view(&db, "terminal", None)
            .expect("終端の概要を読む")
            .expect("終端行が存在する"),
    )
    .expect("終端の概要を JSON にする");
    assert_eq!(terminal["status"], "cancelled");
    assert_eq!(terminal["terminalReason"], "user_stop");
    assert_eq!(terminal["checkpointBytes"], 0);
}

pub(crate) fn record_tools(db: &Database, run_id: &str, owner: &str, ids: &[&str]) {
    agent_runs::append_tool_calls(
        db,
        run_id,
        owner,
        ids.iter().map(|id| ledger_entry(id)).collect(),
    )
    .expect("record tools before opening interaction");
}

pub(crate) fn approval<'a>(
    interaction_id: &'a str,
    run_id: &'a str,
    owner: &'a str,
    expected_version: i64,
) -> OpenApproval<'a> {
    OpenApproval {
        interaction_id,
        run_id,
        owner,
        expected_version,
        execution_id: EXECUTION_ID,
        tool_call_id: "tool",
        tool_name: "write_scene",
        args_digest: "digest",
        request: "Approve?",
        target_basis: None,
    }
}

fn target_basis_entry(revision: AnalysisReadBasisRevision) -> AnalysisReadBasisEntryV1 {
    AnalysisReadBasisEntryV1 {
        source_kind: "scene".into(),
        source_id: "scene-id".into(),
        revision,
    }
}

fn run_state(db: &Database, run_id: &str) -> (String, i64, String) {
    db.with_conn(|conn| {
        conn.query_row(
            "SELECT status,version,execution_owner FROM agent_runs WHERE run_id=?1",
            [run_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(Into::into)
    })
    .expect("run state")
}

fn interaction_state(db: &Database, id: &str) -> (String, String, Option<String>, i64) {
    db.with_conn(|conn| {
        conn.query_row(
        "SELECT kind,status,resolution,version FROM agent_run_interactions WHERE interaction_id=?1",
        [id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).map_err(Into::into)
    })
    .expect("interaction state")
}

#[test]
fn terminal_paths_clear_run_and_all_interaction_payloads() {
    let db = current_schema_memory().expect("schema");
    let workspace = temp_workspace();
    seed(
        &db,
        &[
            "complete",
            "fail",
            "stop",
            "stop-without-messages",
            "recover-complete",
            "recover-fail",
            "recover-stop",
            "discard",
            "supersede",
        ],
    );
    for (run_id, target, expected_status) in [
        ("complete", TerminalOutcome::Completed, "completed"),
        ("fail", TerminalOutcome::ProviderError, "failed"),
        ("stop", TerminalOutcome::UserStop, "cancelled"),
        (
            "stop-without-messages",
            TerminalOutcome::UserStop,
            "cancelled",
        ),
        ("recover-complete", TerminalOutcome::Completed, "completed"),
        ("recover-fail", TerminalOutcome::ProviderError, "failed"),
        ("recover-stop", TerminalOutcome::UserStop, "cancelled"),
        ("discard", TerminalOutcome::DiscardedByAuthor, "discarded"),
        (
            "supersede",
            TerminalOutcome::SupersededByNewTurn,
            "discarded",
        ),
    ] {
        agent_runs::start_run(&db, &start(run_id, run_id, "owner")).expect("start");
        record_tools(&db, run_id, "owner", &["ask", "tool"]);
        let question_id = format!("{run_id}-question");
        let opened = agent_runs::open_user_question(
            &db,
            &OpenQuestion {
                interaction_id: &question_id,
                run_id,
                owner: "owner",
                expected_version: 0,
                execution_id: EXECUTION_ID,
                tool_call_id: "ask",
                args_digest: "digest",
                request: "Question?",
            },
        )
        .expect("question");
        assert_eq!(
            (opened.version, opened.status.as_str()),
            (1, "waiting_user")
        );
        let answered = agent_runs::answer_live(&db, run_id, "owner", 1, &question_id, 0, "Answer")
            .expect("answer");
        assert_eq!((answered.version, answered.status.as_str()), (2, "running"));
        let target_basis = [target_basis_entry(AnalysisReadBasisRevision::Version(
            "v1".into(),
        ))];
        let resolved_id = format!("{run_id}-resolved");
        agent_runs::open_approval(
            &db,
            &OpenApproval {
                target_basis: Some(&target_basis),
                ..approval(&resolved_id, run_id, "owner", 2)
            },
        )
        .expect("open resolved approval");
        agent_runs::decide_approval(
            &db,
            run_id,
            "owner",
            3,
            &resolved_id,
            0,
            ApprovalDecision::Approved,
        )
        .expect("resolve approval");
        let approval_id = format!("{run_id}-approval");
        let opened = agent_runs::open_approval(
            &db,
            &OpenApproval {
                target_basis: Some(&target_basis),
                ..approval(&approval_id, run_id, "owner", 4)
            },
        )
        .expect("approval");
        assert_eq!(
            (opened.version, opened.status.as_str()),
            (5, "waiting_approval")
        );
        agent_runs::write_checkpoint(
            &db,
            run_id,
            "owner",
            1,
            &json!({"text":"checkpoint"}),
            "digest",
        )
        .expect("checkpoint");
        let result = if run_id == "stop-without-messages" {
            let running = agent_runs::decide_approval(
                &db,
                run_id,
                "owner",
                5,
                &approval_id,
                0,
                ApprovalDecision::Approved,
            )
            .expect("resolve pending approval");
            agent_runs::finish_run_without_messages(&db, run_id, "owner", running.version, target)
                .expect("finish without messages")
        } else if expected_status == "discarded" {
            let interrupted = agent_runs::interrupt_run(
                &db,
                run_id,
                "owner",
                ActiveStatus::WaitingApproval,
                5,
                InterruptReason::AppShutdown,
            )
            .expect("interrupt");
            assert_eq!(
                (interrupted.version, interrupted.status.as_str()),
                (6, "interrupted")
            );
            if run_id == "discard" {
                agent_runs::discard_run(&db, run_id, "owner", 6).expect("discard")
            } else {
                let result = agent_runs::start_superseding_run(
                    &db,
                    run_id,
                    "owner",
                    6,
                    &start("new", run_id, "owner"),
                )
                .expect("supersede");
                assert_eq!(
                    result.started,
                    RunState {
                        message_cleanup_incomplete: false,
                        run_id: "new".into(),
                        version: 0,
                        status: "running".into()
                    }
                );
                result.discarded
            }
        } else {
            agent_runs::begin_finalizing(
                &db,
                run_id,
                "owner",
                ActiveStatus::WaitingApproval,
                5,
                target,
                "assistant",
            )
            .expect("begin finalizing");
            if run_id.starts_with("recover-") {
                let recovered = agent_runs::recover_owner(
                    &db,
                    &workspace,
                    "owner",
                    0,
                    &[FinalizingEvidence {
                        run_id,
                        version: 6,
                        user_message_complete: true,
                        assistant_message_complete: true,
                    }],
                )
                .expect("recover");
                let [result]: [RecoveryResult; 1] = recovered.try_into().expect("one run changed");
                let RecoveryOutcome::Finalized {
                    status,
                    message_cleanup_incomplete,
                } = result.outcome
                else {
                    panic!("expected finalized result: {result:?}");
                };
                RunState {
                    message_cleanup_incomplete,
                    run_id: result.run_id,
                    version: result.version,
                    status,
                }
            } else {
                agent_runs::finish_finalizing(&db, run_id, "owner", 6).expect("finish")
            }
        };
        assert_eq!(
            (
                result.run_id.as_str(),
                result.version,
                result.status.as_str()
            ),
            (run_id, 7, expected_status)
        );
        db.with_conn(|conn| {
            let run_payload: (Option<String>, String) = conn.query_row(
                "SELECT checkpoint,tool_call_ledger FROM agent_runs WHERE run_id=?1",
                [run_id], |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(run_payload, (None, "[]".into()), "{run_id}");
            let approval_status = if run_id == "stop-without-messages" { "resolved" } else { "cancelled" };
            for (id, expected_status) in [(&question_id, "resolved"), (&resolved_id, "resolved"), (&approval_id, approval_status)] {
                let payload: (String, String, Option<String>, String, i64) = conn.query_row(
                    "SELECT request,resolution,target_basis,status,version FROM agent_run_interactions WHERE interaction_id=?1",
                    [id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
                )?;
                assert_eq!(payload, ("".into(), "".into(), None, expected_status.into(), 1), "{id}");
            }
            Ok(())
        }).expect("terminal payloads");
    }
}

#[test]
fn interaction_request_limit_counts_utf8_bytes() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["question", "approval"]);
    for id in ["question", "approval"] {
        agent_runs::start_run(&db, &start(id, id, "owner")).expect("start");
    }
    record_tools(&db, "question", "owner", &["ask"]);
    record_tools(&db, "approval", "owner", &["tool"]);
    let limit = "é".repeat(32_768);
    let oversized = format!("{limit}a");
    let question = |request| {
        agent_runs::open_user_question(
            &db,
            &OpenQuestion {
                interaction_id: "question",
                run_id: "question",
                owner: "owner",
                expected_version: 0,
                execution_id: EXECUTION_ID,
                tool_call_id: "ask",
                args_digest: "digest",
                request,
            },
        )
    };
    let approve = |request| {
        agent_runs::open_approval(
            &db,
            &OpenApproval {
                request,
                ..approval("approval", "approval", "owner", 0)
            },
        )
    };
    for result in [question(&oversized), approve(&oversized)] {
        assert_eq!(
            result.unwrap_err().to_string(),
            "AGENT_RUN_REQUEST_TOO_LARGE"
        );
    }
    question(&limit).expect("question at limit");
    approve(&limit).expect("approval at limit");
}

#[test]
fn mark_not_resumable_preserves_the_first_reason() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    let initial = agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    for reason in [
        NotResumableReason::CheckpointWriteFailed,
        NotResumableReason::LedgerWriteFailed,
    ] {
        let state =
            agent_runs::mark_not_resumable(&db, "r", "owner", "running", reason).expect("mark");
        assert_eq!(state, initial);
    }
    db.with_conn(|conn| {
        let (resumable, reason, version): (bool, String, i64) = conn.query_row(
            "SELECT resumable,not_resumable_reason,version FROM agent_runs WHERE run_id='r'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert!(!resumable);
        assert_eq!(reason, "checkpoint_write_failed");
        assert_eq!(version, initial.version);
        Ok(())
    })
    .expect("read reason");
}

#[test]
fn mark_not_resumable_rejects_stale_status_even_after_marking() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    let mark = |status| {
        agent_runs::mark_not_resumable(
            &db,
            "r",
            "owner",
            status,
            NotResumableReason::LedgerWriteFailed,
        )
    };
    assert_eq!(
        mark("interrupted").unwrap_err().to_string(),
        "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
    );
    assert!(
        agent_runs::get_run_status(&db, "r")
            .unwrap()
            .unwrap()
            .resumable
    );
    mark("running").expect("mark");
    agent_runs::interrupt_run(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt");
    assert_eq!(
        mark("running").unwrap_err().to_string(),
        "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
    );
    assert_eq!(
        mark("interrupted")
            .expect("repeat with current status")
            .version,
        1
    );
}

#[test]
fn touch_activity_preserves_version() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET activity_at='2000-01-01 00:00:00'",
            [],
        )?;
        Ok(())
    })
    .expect("set old activity");
    agent_runs::touch_activity(&db, "r", "owner").expect("touch");
    db.with_conn(|conn| {
        let (version, refreshed): (i64, bool) = conn.query_row(
            "SELECT version,activity_at>'2000-01-01 00:00:00' FROM agent_runs WHERE run_id='r'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!((version, refreshed), (0, true));
        Ok(())
    })
    .expect("read version and activity");
}

#[test]
fn claim_rejects_non_resumable_run() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    agent_runs::interrupt_run(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt");
    agent_runs::mark_not_resumable(
        &db,
        "r",
        "owner",
        "interrupted",
        NotResumableReason::RouteUnsupported,
    )
    .expect("mark");
    for (old_owner, expected_version, gate, marker) in [
        ("owner", 1, ResumeGate::Allowed, "AGENT_RUN_NOT_RESUMABLE"),
        (
            "owner",
            1,
            ResumeGate::Blocked(ResumeBlockReason::AiPolicy),
            "AGENT_RUN_NOT_RESUMABLE",
        ),
        ("other", 1, ResumeGate::Allowed, "AGENT_RUN_OWNER_MISMATCH"),
        (
            "owner",
            0,
            ResumeGate::Allowed,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        ),
    ] {
        let claim = ClaimRequest {
            run_id: "r",
            old_owner,
            new_owner: "new",
            expected_version,
            request_id: "claim",
            gate,
            answer: None,
        };
        assert_eq!(
            agent_runs::claim_run(&db, claim).unwrap_err().to_string(),
            marker
        );
    }
    assert_eq!(
        run_state(&db, "r"),
        ("interrupted".into(), 1, "owner".into())
    );
    assert_eq!(
        agent_runs::get_run_status(&db, "r")
            .expect("read run")
            .expect("run exists")
            .resume_block_detail,
        None
    );
}

#[test]
fn owner_mutations_reject_foreign_owner() {
    fn rejects<T: std::fmt::Debug>(result: anyhow::Result<T>) {
        assert_eq!(result.unwrap_err().to_string(), "AGENT_RUN_OWNER_MISMATCH");
    }

    let db = current_schema_memory().expect("schema");
    seed(&db, &["s", "abandoned"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    rejects(agent_runs::interrupt_run(
        &db,
        "r",
        "other",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    ));
    rejects(agent_runs::mark_not_resumable(
        &db,
        "r",
        "other",
        "running",
        NotResumableReason::RouteUnsupported,
    ));
    rejects(agent_runs::touch_activity(&db, "r", "other"));
    rejects(agent_runs::write_checkpoint(
        &db,
        "r",
        "other",
        1,
        &json!({}),
        "digest",
    ));
    rejects(agent_runs::append_tool_calls(
        &db,
        "r",
        "other",
        vec![ledger_entry("tool")],
    ));
    record_tools(&db, "r", "owner", &["tool", "question"]);
    rejects(agent_runs::update_tool_call(
        &db,
        ToolCallUpdate {
            run_id: "r",
            owner: "other",
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            main_owned_provenance_id: None,
            capability_state: Some(CapabilityState::Issued),
            execution_state: None,
        },
    ));

    let question = OpenQuestion {
        interaction_id: "q",
        run_id: "r",
        owner: "other",
        expected_version: 0,
        execution_id: EXECUTION_ID,
        tool_call_id: "question",
        args_digest: "digest",
        request: "Question?",
    };
    rejects(agent_runs::open_user_question(&db, &question));
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            owner: "owner",
            ..question
        },
    )
    .expect("open question");
    rejects(agent_runs::answer_live(
        &db, "r", "other", 1, "q", 0, "answer",
    ));
    agent_runs::answer_live(&db, "r", "owner", 1, "q", 0, "answer").expect("answer");
    rejects(agent_runs::open_approval(
        &db,
        &approval("a", "r", "other", 2),
    ));
    agent_runs::open_approval(&db, &approval("a", "r", "owner", 2)).expect("open approval");
    rejects(agent_runs::decide_approval(
        &db,
        "r",
        "other",
        3,
        "a",
        0,
        ApprovalDecision::Approved,
    ));
    rejects(agent_runs::invalidate_approval(
        &db,
        "r",
        "other",
        3,
        "a",
        0,
        ApprovalInvalidation::Expired,
    ));
    agent_runs::decide_approval(&db, "r", "owner", 3, "a", 0, ApprovalDecision::Approved)
        .expect("approve");
    rejects(agent_runs::begin_finalizing(
        &db,
        "r",
        "other",
        ActiveStatus::Running,
        4,
        TerminalOutcome::Completed,
        "assistant",
    ));
    agent_runs::begin_finalizing(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        4,
        TerminalOutcome::Completed,
        "assistant",
    )
    .expect("begin finalizing");
    rejects(agent_runs::finish_finalizing(&db, "r", "other", 5));
    rejects(agent_runs::recover_finalizing(
        &db,
        "other",
        &FinalizingEvidence {
            run_id: "r",
            version: 5,
            user_message_complete: true,
            assistant_message_complete: true,
        },
        InterruptReason::RendererLost,
        None,
    ));
    assert_eq!(
        run_state(&db, "r"),
        ("finalizing".into(), 5, "owner".into())
    );

    agent_runs::start_run(&db, &start("old", "abandoned", "owner")).expect("start old");
    agent_runs::interrupt_run(
        &db,
        "old",
        "owner",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt old");
    rejects(agent_runs::discard_run(&db, "old", "other", 1));
    rejects(agent_runs::start_superseding_run(
        &db,
        "old",
        "other",
        1,
        &start("new", "abandoned", "other"),
    ));
    for gate in [
        ResumeGate::Allowed,
        ResumeGate::Blocked(ResumeBlockReason::AiPolicy),
    ] {
        rejects(agent_runs::claim_run(
            &db,
            ClaimRequest {
                run_id: "old",
                old_owner: "other",
                new_owner: "new",
                expected_version: 1,
                request_id: "claim",
                gate,
                answer: None,
            },
        ));
    }
    assert_eq!(
        run_state(&db, "old"),
        ("interrupted".into(), 1, "owner".into())
    );
}

#[test]
fn blocked_resume_records_only_canonical_reason_and_time() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    record_tools(&db, "r", "owner", &["tool"]);
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "q",
            run_id: "r",
            owner: "owner",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "Question?",
        },
    )
    .expect("open");
    agent_runs::interrupt_run(
        &db,
        "r",
        "owner",
        ActiveStatus::WaitingUser,
        1,
        InterruptReason::QuestionTimeout,
    )
    .expect("interrupt");
    let mut before = agent_runs::get_run_status(&db, "r").unwrap().unwrap();
    let interaction_before = interaction_state(&db, "q");
    let answer = ClaimAnswer {
        interaction_id: "q",
        expected_version: 0,
        resolution: "answer",
    };
    for (reason, sql) in [
        (ResumeBlockReason::LicenseRestricted, "license_restricted"),
        (ResumeBlockReason::AiPolicy, "ai_policy"),
        (ResumeBlockReason::ProfileEgress, "profile_egress"),
        (ResumeBlockReason::RouteUnavailable, "route_unavailable"),
        (
            ResumeBlockReason::ProviderUnavailable,
            "provider_unavailable",
        ),
        (ResumeBlockReason::ModelUnavailable, "model_unavailable"),
        (ResumeBlockReason::EndpointChanged, "endpoint_changed"),
    ] {
        assert_eq!(
            agent_runs::claim_run(
                &db,
                ClaimRequest {
                    run_id: "r",
                    old_owner: "owner",
                    new_owner: "new",
                    expected_version: 2,
                    request_id: "claim",
                    gate: ResumeGate::Blocked(reason),
                    answer: Some(&answer),
                }
            )
            .expect("blocked claim"),
            None
        );
        before.resume_block_detail = Some(sql.into());
        assert_eq!(
            agent_runs::get_run_status(&db, "r").unwrap().unwrap(),
            before
        );
        assert_eq!(interaction_state(&db, "q"), interaction_before);
    }
    assert!(db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT resume_blocked_at IS NOT NULL FROM agent_runs WHERE run_id='r'",
                [],
                |row| row.get::<_, bool>(0),
            )?)
        })
        .expect("read blocked time"));
}

#[test]
fn schema_checks_and_partial_uniques() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    assert_eq!(
        agent_runs::start_run(&db, &start("r2", "s", "owner"))
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_UNFINISHED_SESSION_EXISTS"
    );
    db.with_conn(|conn| {
        assert!(conn.execute("UPDATE agent_runs SET status='completed',terminal_reason='user_stop' WHERE run_id='r'", []).is_err());
        assert!(conn.execute("UPDATE agent_runs SET status='completed',terminal_reason=NULL WHERE run_id='r'", []).is_err());
        conn.execute("UPDATE agent_runs SET interrupt_reason='future_reason',
            resumable=0,not_resumable_reason='future_reason' WHERE run_id='r'", [])?;
        Ok(())
    }).expect("schema checks");
    record_tools(&db, "r", "owner", &["tool"]);
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "q",
            run_id: "r",
            owner: "owner",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "Question?",
        },
    )
    .expect("open question");
    db.with_conn(|conn| {
        assert!(conn.execute(
            "INSERT INTO agent_run_interactions
             (interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,args_digest,request,status)
             VALUES ('q2','r','r','s','user_question','tool2','ask_user','digest','Question?','pending')", [],
        ).is_err());
        Ok(())
    }).expect("pending unique");
}

#[test]
fn schema_leaves_extensible_vocabulary_unchecked() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    db.with_conn(|conn| {
        conn.execute("UPDATE agent_runs SET route='future_route' WHERE run_id='r'", [])?;
        assert!(conn.execute(
            "UPDATE agent_runs SET finalizing_target_status='future_status' WHERE run_id='r'", [],
        ).is_err());
        assert!(conn.execute(
            "UPDATE agent_runs SET finalizing_target_reason='future_reason' WHERE run_id='r'", [],
        ).is_err());
        conn.execute(
            "UPDATE agent_runs SET finalizing_target_status='future_status',
                 finalizing_target_reason='future_reason' WHERE run_id='r'", [],
        )?;
        assert!(conn.execute("UPDATE agent_runs SET status='finalizing' WHERE run_id='r'", []).is_err());
        conn.execute(
            "UPDATE agent_runs SET status='finalizing',origin_assistant_message_id='assistant' WHERE run_id='r'", [],
        )?;
        assert!(conn.execute(
            "UPDATE agent_runs SET finalizing_target_status=NULL,finalizing_target_reason=NULL WHERE run_id='r'", [],
        ).is_err());
        assert!(conn.execute("UPDATE agent_runs SET status='future_status' WHERE run_id='r'", []).is_err());
        conn.execute(
            "INSERT INTO agent_run_interactions
             (interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,args_digest,request,status)
             VALUES ('q','r','r','s','future_kind','tool','tool_name','digest','request','future_status')", [],
        )?;
        Ok(())
    }).expect("extensible values and required pairs");
}

#[test]
fn run_routes_persist_canonical_values_and_resume_support() {
    let db = current_schema_memory().expect("schema");
    let routes = [
        (RunRoute::Legacy, "legacy"),
        (RunRoute::Mastra, "mastra"),
        (RunRoute::Cli, "cli"),
        (RunRoute::CodexApp, "codex_app"),
    ];
    seed(&db, &routes.map(|(_, name)| name));
    for (route, name) in routes {
        let mut run = start(name, name, "owner");
        run.route = route;
        agent_runs::start_run(&db, &run).expect("start");
        let (stored, resumable, reason): (String, bool, Option<String>) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT route,resumable,not_resumable_reason FROM agent_runs WHERE run_id=?1",
                    [name],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?)
            })
            .expect("read route");
        assert_eq!(stored, name);
        assert_eq!(resumable, route != RunRoute::Mastra);
        assert_eq!(
            reason.as_deref(),
            (route == RunRoute::Mastra).then_some("route_unsupported")
        );
    }
}

#[test]
fn older_mastra_run_is_not_offered_or_claimed() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "old")).expect("start");
    // A v50 row written before DR-A3-8 was enforced has resumable=1 and no reason.
    db.with_conn(|conn| {
        conn.execute("UPDATE agent_runs SET route='mastra' WHERE run_id='r'", [])?;
        Ok(())
    })
    .expect("seed historical Mastra route");
    agent_runs::interrupt_run(
        &db,
        "r",
        "old",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt");
    let status = agent_runs::get_run_status(&db, "r")
        .expect("get status")
        .expect("run");
    assert!(!status.resumable);
    assert_eq!(
        status.not_resumable_reason.as_deref(),
        Some("route_unsupported")
    );
    for gate in [
        ResumeGate::Allowed,
        ResumeGate::Blocked(ResumeBlockReason::AiPolicy),
    ] {
        let claim = ClaimRequest {
            run_id: "r",
            old_owner: "old",
            new_owner: "new",
            expected_version: 1,
            request_id: "claim",
            gate,
            answer: None,
        };
        assert_eq!(
            agent_runs::claim_run(&db, claim).unwrap_err().to_string(),
            "AGENT_RUN_NOT_RESUMABLE"
        );
    }
    assert_eq!(
        agent_runs::get_unfinished_run_for_session(&db, "s").expect("read unfinished"),
        Some(status)
    );
    agent_runs::mark_not_resumable(
        &db,
        "r",
        "old",
        "interrupted",
        NotResumableReason::HiddenSourceRead,
    )
    .expect("persist a specific reason");
    assert_eq!(
        agent_runs::get_run_status(&db, "r")
            .unwrap()
            .unwrap()
            .not_resumable_reason
            .as_deref(),
        Some("hidden_source_read")
    );
}

#[test]
fn older_successful_mastra_claim_cannot_be_replayed() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "old")).expect("start");
    agent_runs::interrupt_run(
        &db,
        "r",
        "old",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt");
    let claim = || ClaimRequest {
        run_id: "r",
        old_owner: "old",
        new_owner: "new",
        expected_version: 1,
        request_id: "existing-claim",
        gate: ResumeGate::Allowed,
        answer: None,
    };
    agent_runs::claim_run(&db, claim())
        .expect("seed historical claim")
        .expect("claim result");
    db.with_conn(|conn| {
        conn.execute("UPDATE agent_runs SET route='mastra' WHERE run_id='r'", [])?;
        Ok(())
    })
    .expect("seed historical Mastra route");
    assert_eq!(
        agent_runs::claim_run(&db, claim()).unwrap_err().to_string(),
        "AGENT_RUN_NOT_RESUMABLE"
    );
    assert_eq!(run_state(&db, "r"), ("running".into(), 2, "new".into()));
}

#[test]
fn agent_run_queries_use_lookup_indexes() {
    let db = current_schema_memory().expect("schema");
    db.with_conn(|conn| {
        for (sql, index) in [
            (
                agent_runs::UNFINISHED_RUN_EXISTS_SQL,
                "idx_agent_runs_chat_session_id",
            ),
            (
                agent_runs::CLEAR_TERMINAL_INTERACTIONS_SQL,
                "idx_agent_run_interactions_run_id",
            ),
            (
                agent_runs::UNFINISHED_RUN_FOR_SESSION_SQL,
                "idx_agent_runs_chat_session_id",
            ),
        ] {
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
            let plan = stmt
                .query_map(["id"], |row| row.get::<_, String>(3))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert!(
                plan.iter()
                    .any(|detail| detail.starts_with("SEARCH ") && detail.contains(index)),
                "expected index {index} in {plan:?}"
            );
            assert!(
                !plan
                    .iter()
                    .any(|detail| detail.starts_with("SCAN agent_run")),
                "unexpected full scan in {plan:?}"
            );
        }
        Ok(())
    })
    .expect("explain AgentRun queries");
}

#[test]
fn target_basis_schema_accepts_only_null_or_json_arrays() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    record_tools(&db, "r", "owner", &["tool"]);
    agent_runs::open_approval(&db, &approval("a", "r", "owner", 0)).expect("open");
    db.with_conn(|conn| {
        let set_basis = |basis: Option<&str>| {
            conn.execute(
                "UPDATE agent_run_interactions SET target_basis=?1 WHERE interaction_id='a'",
                [basis],
            )
        };
        set_basis(None).expect("NULL accepted");
        set_basis(Some("[]")).expect("array accepted");
        for invalid in ["[", "{}", "null", "42", "\"array\""] {
            assert!(set_basis(Some(invalid)).is_err(), "{invalid}");
        }
        Ok(())
    })
    .expect("target_basis CHECK");
}

#[test]
fn open_approval_validates_target_basis_entry_and_count_limits() {
    use AnalysisReadBasisRevision::{ContentHash, Version};

    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    let initial = agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    record_tools(&db, "r", "owner", &["tool"]);
    let open = |basis: &[AnalysisReadBasisEntryV1]| {
        agent_runs::open_approval(
            &db,
            &OpenApproval {
                target_basis: Some(basis),
                ..approval("a", "r", "owner", 0)
            },
        )
    };
    let version = AnalysisReadBasisEntryV1 {
        source_kind: "é".repeat(32),
        source_id: "é".repeat(128),
        revision: Version("é".repeat(128)),
    };
    let hash = target_basis_entry(ContentHash("é".repeat(128)));
    for invalid in [
        vec![],
        vec![target_basis_entry(Version("v1".into())); 65],
        vec![AnalysisReadBasisEntryV1 {
            source_kind: String::new(),
            ..version.clone()
        }],
        vec![AnalysisReadBasisEntryV1 {
            source_kind: format!("{}k", version.source_kind),
            ..version.clone()
        }],
        vec![AnalysisReadBasisEntryV1 {
            source_id: String::new(),
            ..version.clone()
        }],
        vec![AnalysisReadBasisEntryV1 {
            source_id: format!("{}i", version.source_id),
            ..version.clone()
        }],
        vec![target_basis_entry(Version(String::new()))],
        vec![target_basis_entry(Version(format!("{}v", "é".repeat(128))))],
        vec![target_basis_entry(ContentHash(String::new()))],
        vec![target_basis_entry(ContentHash(format!(
            "{}h",
            "é".repeat(128)
        )))],
    ] {
        assert_eq!(
            open(&invalid).unwrap_err().to_string(),
            "AGENT_RUN_TARGET_BASIS_INVALID"
        );
    }
    assert_eq!(
        run_state(&db, "r"),
        (initial.status, initial.version, "owner".into())
    );
    assert_eq!(
        agent_runs::get_pending_approval(&db, "r").expect("read"),
        None
    );
    open(&[version, hash]).expect("fields at byte limits");
}

#[test]
fn open_approval_counts_encoded_target_basis_bytes() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    record_tools(&db, "r", "owner", &["tool"]);
    let open = |basis: &[AnalysisReadBasisEntryV1]| {
        agent_runs::open_approval(
            &db,
            &OpenApproval {
                target_basis: Some(basis),
                ..approval("a", "r", "owner", 0)
            },
        )
    };
    let entry = |revision_len| AnalysisReadBasisEntryV1 {
        source_kind: "s".repeat(64),
        source_id: "i".repeat(256),
        revision: AnalysisReadBasisRevision::Version("\"".repeat(revision_len)),
    };
    let mut entries = vec![entry(74); 64];
    entries[0] = entry(42);
    assert_eq!(
        serde_json::to_string(&entries).expect("encode").len(),
        32 * 1024 + 1
    );
    assert_eq!(
        open(&entries).unwrap_err().to_string(),
        "AGENT_RUN_TARGET_BASIS_INVALID"
    );
    entries[0].source_id.pop();
    assert_eq!(
        serde_json::to_string(&entries).expect("encode").len(),
        32 * 1024
    );
    open(&entries).expect("64 entries and 32 KiB accepted");
    assert_eq!(
        agent_runs::get_pending_approval(&db, "r")
            .expect("read")
            .expect("pending")
            .target_basis,
        Some(entries)
    );
}

#[test]
fn pending_approval_rejects_invalid_target_basis_json() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    record_tools(&db, "r", "owner", &["tool"]);
    agent_runs::open_approval(&db, &approval("a", "r", "owner", 0)).expect("open");
    for invalid in [
        r#"[]"#,
        r#"[null]"#,
        r#"[["scene","id","v1"]]"#,
        r#"[{"sourceId":"id","version":"v1"}]"#,
        r#"[{"sourceKind":"scene","version":"v1"}]"#,
        r#"[{"sourceKind":1,"sourceId":"id","version":"v1"}]"#,
        r#"[{"sourceKind":"scene","sourceId":true,"version":"v1"}]"#,
        r#"[{"sourceKind":"scene","sourceId":"id"}]"#,
        r#"[{"sourceKind":"scene","sourceId":"id","version":"v1","contentHash":"hash"}]"#,
        r#"[{"sourceKind":"scene","sourceId":"id","version":"v1","contentHash":null}]"#,
        r#"[{"sourceKind":"scene","sourceId":"id","version":"v1","version":"v2"}]"#,
        r#"[{"sourceKind":"scene","sourceId":"id","version":1}]"#,
        r#"[{"sourceKind":"scene","sourceId":"id","contentHash":false}]"#,
        r#"[{"sourceKind":"scene","sourceId":"id","version":null}]"#,
        r#"[{"sourceKind":"scene","sourceId":"id","version":"v1","body":"text"}]"#,
    ] {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE agent_run_interactions SET target_basis=?1 WHERE interaction_id='a'",
                [invalid],
            )?;
            Ok(())
        })
        .expect("SQL CHECK accepts arrays");
        assert_eq!(
            agent_runs::get_pending_approval(&db, "r")
                .unwrap_err()
                .to_string(),
            "AGENT_RUN_TARGET_BASIS_INVALID",
            "{invalid}"
        );
    }
}

#[test]
fn pending_approval_round_trips_target_basis_before_claim() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["existing", "new", "question"]);
    for id in ["existing", "new", "question"] {
        agent_runs::start_run(&db, &start(id, id, "old")).expect("start");
    }
    for id in ["existing", "new"] {
        record_tools(&db, id, "old", &["tool"]);
    }
    record_tools(&db, "question", "old", &["ask"]);
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "q",
            run_id: "question",
            owner: "old",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "ask",
            args_digest: "digest",
            request: "Question?",
        },
    )
    .expect("question");
    assert_eq!(
        agent_runs::get_pending_approval(&db, "question").expect("read"),
        None
    );
    assert_eq!(
        agent_runs::get_pending_approval(&db, "missing").expect("read"),
        None
    );
    agent_runs::open_approval(&db, &approval("new-approval", "new", "old", 0))
        .expect("open for new target");
    let new_target = agent_runs::get_pending_approval(&db, "new")
        .expect("read")
        .expect("pending");
    assert_eq!(new_target.interaction_id, "new-approval");
    assert_eq!(new_target.target_basis, None);

    let basis = [
        target_basis_entry(AnalysisReadBasisRevision::Version("v1".into())),
        target_basis_entry(AnalysisReadBasisRevision::ContentHash("hash".into())),
    ];
    agent_runs::open_approval(
        &db,
        &OpenApproval {
            target_basis: Some(&basis),
            ..approval("existing-approval", "existing", "old", 0)
        },
    )
    .expect("open for existing target");
    db.with_conn(|conn| {
        let question_basis: Option<String> = conn.query_row(
            "SELECT target_basis FROM agent_run_interactions WHERE interaction_id='q'", [], |row| row.get(0),
        )?;
        assert_eq!(question_basis, None);
        let stored: String = conn.query_row(
            "SELECT target_basis FROM agent_run_interactions WHERE interaction_id='existing-approval'", [], |row| row.get(0),
        )?;
        assert_eq!(serde_json::from_str::<serde_json::Value>(&stored)?, json!([
            {"sourceKind":"scene", "sourceId":"scene-id", "version":"v1"},
            {"sourceKind":"scene", "sourceId":"scene-id", "contentHash":"hash"},
        ]));
        Ok(())
    }).expect("stored JSON");
    agent_runs::interrupt_run(
        &db,
        "existing",
        "old",
        ActiveStatus::WaitingApproval,
        1,
        InterruptReason::ApprovalTimeout,
    )
    .expect("interrupt before claim");
    assert_eq!(
        agent_runs::get_pending_approval(&db, "existing").expect("read before claim"),
        Some(PendingApproval {
            interaction_id: "existing-approval".into(),
            version: 0,
            execution_id: EXECUTION_ID.into(),
            tool_call_id: "tool".into(),
            tool_name: "write_scene".into(),
            args_digest: "digest".into(),
            target_basis: Some(basis.to_vec()),
        })
    );
    agent_runs::decide_approval(
        &db,
        "new",
        "old",
        1,
        "new-approval",
        0,
        ApprovalDecision::Rejected,
    )
    .expect("decide approval");
    assert_eq!(
        agent_runs::get_pending_approval(&db, "new").expect("read resolved"),
        None
    );
}

#[test]
fn state_occ_and_terminal_are_single_winner() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    let started = agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    assert_eq!((started.version, started.status.as_str()), (0, "running"));
    for (run_id, owner, status, version, marker) in [
        (
            "missing",
            "owner",
            ActiveStatus::Running,
            0,
            "AGENT_RUN_NOT_FOUND",
        ),
        (
            "r",
            "other",
            ActiveStatus::Running,
            0,
            "AGENT_RUN_OWNER_MISMATCH",
        ),
        (
            "r",
            "owner",
            ActiveStatus::Running,
            1,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        ),
        (
            "r",
            "owner",
            ActiveStatus::WaitingUser,
            0,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        ),
    ] {
        let error = agent_runs::interrupt_run(
            &db,
            run_id,
            owner,
            status,
            version,
            InterruptReason::AppShutdown,
        )
        .unwrap_err();
        assert_eq!(error.to_string(), marker);
    }
    let begun = agent_runs::begin_finalizing(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "assistant",
    )
    .expect("finalizing");
    assert_eq!((begun.version, begun.status.as_str()), (1, "finalizing"));
    assert!(agent_runs::begin_finalizing(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::UserStop,
        "assistant"
    )
    .is_err());
    let finalizing = agent_runs::get_finalizing(&db, "r", "owner")
        .expect("get")
        .expect("row");
    assert_eq!(finalizing.version, 1);
    let finished = agent_runs::finish_finalizing(&db, "r", "owner", 1).expect("finish");
    assert_eq!(
        (finished.version, finished.status.as_str()),
        (2, "completed")
    );
    assert_eq!(
        agent_runs::finish_finalizing(&db, "r", "owner", 1)
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_TERMINAL"
    );
    db.with_conn(|conn| {
        let terminal: (String, String) = conn.query_row(
            "SELECT status,terminal_reason FROM agent_runs WHERE run_id='r'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(terminal, ("completed".into(), "completed".into()));
        Ok(())
    })
    .expect("terminal row");
}

#[test]
fn finish_without_messages_checks_owner_version_and_outcome() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["r"]);
    agent_runs::start_run(&db, &start("r", "r", "owner")).expect("start");
    let finish = |owner, version, target| {
        agent_runs::finish_run_without_messages(&db, "r", owner, version, target)
    };
    for (owner, version, target, marker) in [
        (
            "other",
            0,
            TerminalOutcome::UserStop,
            "AGENT_RUN_OWNER_MISMATCH",
        ),
        (
            "owner",
            1,
            TerminalOutcome::UserStop,
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        ),
        (
            "owner",
            0,
            TerminalOutcome::DiscardedByAuthor,
            "AGENT_RUN_INVALID_TERMINAL_TARGET",
        ),
        (
            "owner",
            0,
            TerminalOutcome::SupersededByNewTurn,
            "AGENT_RUN_INVALID_TERMINAL_TARGET",
        ),
    ] {
        assert_eq!(
            finish(owner, version, target).unwrap_err().to_string(),
            marker
        );
    }
    let finished = finish("owner", 0, TerminalOutcome::UserStop).expect("stop");
    assert_eq!(
        (finished.status.as_str(), finished.version),
        ("cancelled", 1)
    );
    assert_eq!(
        finish("owner", 0, TerminalOutcome::UserStop)
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_TERMINAL"
    );
}

#[test]
fn 保存途中の印は中断と再開拒否で残り再開成功で消える() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "old")).expect("開始する");
    let finalizing = agent_runs::begin_finalizing(
        &db,
        "r",
        "old",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "assistant",
    )
    .expect("保存を始める");
    let interrupted = agent_runs::recover_finalizing(
        &db,
        "old",
        &FinalizingEvidence {
            run_id: "r",
            version: finalizing.version,
            user_message_complete: true,
            assistant_message_complete: false,
        },
        InterruptReason::AppShutdown,
        None,
    )
    .expect("保存途中の回を中断する");
    assert_eq!(interrupted.outcome, RecoveryOutcome::Interrupted);

    let view = || {
        let view = agent_runs::get_run_view(&db, "r", None)
            .expect("概要を読む")
            .expect("回が存在する");
        serde_json::to_value(view).expect("概要を JSON にする")
    };
    let assert_target = |target| {
        let view = view();
        assert_eq!(view["finalizingTargetStatus"], target);
        assert_eq!(view["finalizingTargetReason"], target);
    };
    assert_target(json!("completed"));
    let claim = || ClaimRequest {
        run_id: "r",
        old_owner: "old",
        new_owner: "new",
        expected_version: interrupted.version,
        request_id: "claim",
        gate: ResumeGate::Allowed,
        answer: None,
    };
    assert_eq!(
        agent_runs::claim_run(
            &db,
            ClaimRequest {
                gate: ResumeGate::Blocked(ResumeBlockReason::AiPolicy),
                ..claim()
            },
        )
        .expect("再開拒否を記録する"),
        None
    );
    assert_target(json!("completed"));

    let claimed = agent_runs::claim_run(&db, claim())
        .expect("再開する")
        .expect("再開に成功する");
    assert_eq!(claimed.status, "running");
    assert_target(json!(null));
    assert_eq!(
        agent_runs::claim_run(&db, claim()).expect("再開を再送する"),
        Some(claimed)
    );
    agent_runs::interrupt_run(
        &db,
        "r",
        "new",
        ActiveStatus::Running,
        interrupted.version + 1,
        InterruptReason::RendererLost,
    )
    .expect("別の理由で中断する");
    let interrupted_view = view();
    assert_eq!(interrupted_view["status"], "interrupted");
    assert_eq!(interrupted_view["interruptReason"], "renderer_lost");
    assert_target(json!(null));
}

#[test]
fn claim_replay_and_two_claims() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "old")).expect("start");
    record_tools(&db, "r", "old", &["tool"]);
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "q",
            run_id: "r",
            owner: "old",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "Question?",
        },
    )
    .expect("question");
    agent_runs::interrupt_run(
        &db,
        "r",
        "old",
        ActiveStatus::WaitingUser,
        1,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt");
    let answer = ClaimAnswer {
        interaction_id: "q",
        expected_version: 0,
        resolution: "Answer",
    };
    let claim = || ClaimRequest {
        run_id: "r",
        old_owner: "old",
        new_owner: "new",
        expected_version: 2,
        request_id: "key",
        gate: ResumeGate::Allowed,
        answer: Some(&answer),
    };
    let first = agent_runs::claim_run(&db, claim())
        .expect("claim")
        .expect("allowed");
    let replay = agent_runs::claim_run(&db, claim())
        .expect("replay")
        .expect("allowed");
    assert_eq!(first, replay);
    // The replay of a caller that re-reads the row's owner returns the stored result.
    let reread = agent_runs::claim_run(
        &db,
        ClaimRequest {
            old_owner: "new",
            ..claim()
        },
    )
    .expect("replay with the row's owner")
    .expect("allowed");
    assert_eq!(first, reread);
    assert_eq!(
        agent_runs::claim_run(
            &db,
            ClaimRequest {
                run_id: "r",
                old_owner: "old",
                new_owner: "other",
                expected_version: 2,
                request_id: "other-key",
                gate: ResumeGate::Allowed,
                answer: Some(&answer),
            }
        )
        .unwrap_err()
        .to_string(),
        "AGENT_RUN_OWNER_MISMATCH"
    );
    db.with_conn(|conn| {
        let reason: Option<String> = conn.query_row(
            "SELECT interrupt_reason FROM agent_runs WHERE run_id='r'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(reason, None);
        let (status, resolution): (String, String) = conn.query_row(
            "SELECT status,resolution FROM agent_run_interactions WHERE interaction_id='q'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(
            (status.as_str(), resolution.as_str()),
            ("resolved", "Answer")
        );
        Ok(())
    })
    .expect("answer persisted");
    agent_runs::interrupt_run(
        &db,
        "r",
        "new",
        ActiveStatus::Running,
        first.version,
        InterruptReason::RendererLost,
    )
    .expect("interrupt claimed run");
    assert_eq!(
        agent_runs::claim_run(&db, claim()).unwrap_err().to_string(),
        "AGENT_RUN_CLAIM_REPLAY_STALE"
    );
}

#[test]
fn live_answer_occ_rejects_stale_and_duplicate_resolution() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    record_tools(&db, "r", "owner", &["tool"]);
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "q",
            run_id: "r",
            owner: "owner",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "Question?",
        },
    )
    .expect("question");
    assert!(agent_runs::answer_live(&db, "r", "owner", 0, "q", 0, "stale").is_err());
    agent_runs::answer_live(&db, "r", "owner", 1, "q", 0, "answer").expect("first answer");
    assert!(agent_runs::answer_live(&db, "r", "owner", 1, "q", 0, "duplicate").is_err());
    db.with_conn(|conn| {
        let resolution: String = conn.query_row(
            "SELECT resolution FROM agent_run_interactions WHERE interaction_id='q'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(resolution, "answer");
        Ok(())
    })
    .expect("one answer");
}

#[test]
fn superseding_start_discards_only_when_new_run_commits() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s", "other"]);
    agent_runs::start_run(&db, &start("old", "s", "owner")).expect("start");
    record_tools(&db, "old", "owner", &["tool"]);
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "q",
            run_id: "old",
            owner: "owner",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "Question?",
        },
    )
    .expect("question");
    agent_runs::interrupt_run(
        &db,
        "old",
        "owner",
        ActiveStatus::WaitingUser,
        1,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt");
    assert_eq!(
        agent_runs::start_run(&db, &start("blocked", "s", "owner"))
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_UNFINISHED_SESSION_EXISTS"
    );
    assert!(agent_runs::start_superseding_run(
        &db,
        "old",
        "owner",
        2,
        &start("wrong", "other", "owner")
    )
    .is_err());
    assert!(
        agent_runs::start_superseding_run(&db, "old", "owner", 2, &start("old", "s", "owner"))
            .is_err()
    );
    db.with_conn(|conn| {
        let state: (String, String, String) = conn.query_row(
            "SELECT r.status,i.status,i.request FROM agent_runs r
             JOIN agent_run_interactions i USING (run_id) WHERE r.run_id='old'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(
            state,
            ("interrupted".into(), "pending".into(), "Question?".into())
        );
        Ok(())
    })
    .expect("rollback");
    agent_runs::start_superseding_run(&db, "old", "owner", 2, &start("new", "s", "owner"))
        .expect("supersede");
    db.with_conn(|conn| {
        let old: (String, String) = conn.query_row(
            "SELECT status,terminal_reason FROM agent_runs WHERE run_id='old'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let new: String = conn.query_row(
            "SELECT status FROM agent_runs WHERE run_id='new'",
            [],
            |row| row.get(0),
        )?;
        let interaction: String = conn.query_row(
            "SELECT status FROM agent_run_interactions WHERE interaction_id='q'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(old, ("discarded".into(), "superseded_by_new_turn".into()));
        assert_eq!(new, "running");
        assert_eq!(interaction, "cancelled");
        Ok(())
    })
    .expect("atomic change");
}

#[test]
fn 質問への回答の上限はライブと再開で同じ() {
    for 再開 in [false, true] {
        let db = current_schema_memory().expect("スキーマを作る");
        seed(&db, &["s"]);
        agent_runs::start_run(&db, &start("r", "s", "owner")).expect("回を開始する");
        record_tools(&db, "r", "owner", &["tool"]);
        agent_runs::open_user_question(
            &db,
            &OpenQuestion {
                interaction_id: "q",
                run_id: "r",
                owner: "owner",
                expected_version: 0,
                execution_id: EXECUTION_ID,
                tool_call_id: "tool",
                args_digest: "digest",
                request: "質問",
            },
        )
        .expect("質問を開く");
        if 再開 {
            agent_runs::interrupt_run(
                &db,
                "r",
                "owner",
                ActiveStatus::WaitingUser,
                1,
                InterruptReason::AppShutdown,
            )
            .expect("回を中断する");
        }
        let 回答する = |resolution: &str| {
            if 再開 {
                agent_runs::claim_run(
                    &db,
                    ClaimRequest {
                        run_id: "r",
                        old_owner: "owner",
                        new_owner: "new",
                        expected_version: 2,
                        request_id: "claim",
                        gate: ResumeGate::Allowed,
                        answer: Some(&ClaimAnswer {
                            interaction_id: "q",
                            expected_version: 0,
                            resolution,
                        }),
                    },
                )
            } else {
                agent_runs::answer_live(&db, "r", "owner", 1, "q", 0, resolution).map(Some)
            }
        };
        let 回の状態 = 読み取り前後の状態(&db);
        let 質問の状態 = interaction_state(&db, "q");
        assert_eq!(
            回答する(&指定バイト数の本文(64 * 1024 + 1))
                .unwrap_err()
                .to_string(),
            "AGENT_RUN_REQUEST_TOO_LARGE",
            "再開={再開}"
        );
        assert!(読み取り前後の状態(&db) == 回の状態);
        assert_eq!(interaction_state(&db, "q"), 質問の状態);
        let 本文 = 指定バイト数の本文(64 * 1024);
        let 回 = 回答する(&本文)
            .expect("上限ちょうどの回答を保存する")
            .unwrap();
        let (_, 状態, 回答, 版) = interaction_state(&db, "q");
        assert_eq!((状態.as_str(), 版), ("resolved", 1));
        assert!(回答.as_deref() == Some(本文.as_str()));
        assert_eq!(
            (回.status.as_str(), 回.version),
            ("running", if 再開 { 3 } else { 2 })
        );
    }
}

fn 指定バイト数の本文(バイト数: usize) -> String {
    let mut 本文 = "あ".repeat(バイト数 / 3);
    本文.push_str(&"a".repeat(バイト数 % 3));
    本文
}

#[test]
fn チェックポイントのバイト上限を超えても回とステップを保つ() {
    const 上限: usize = 8 * 1024 * 1024;
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s", "other"]);
    let 空の長さ = json!({"body": ""}).to_string().len();
    let 上限ちょうど = json!({"body": 指定バイト数の本文(上限 - 空の長さ)});
    let 上限超過 = json!({"body": 指定バイト数の本文(上限 + 1 - 空の長さ)});
    let run = start("r", "s", "owner");
    agent_runs::start_run(&db, &run).expect("回を開始する");
    let 更新 = |step, checkpoint, digest| {
        agent_runs::write_checkpoint(&db, "r", "owner", step, checkpoint, digest)
    };
    let digest = "é".repeat(128);
    更新(1, &上限ちょうど, &digest).expect("上限ちょうどの checkpoint と digest を保存する");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET activity_at='2000-01-01 00:00:00' WHERE run_id='r'",
            [],
        )?;
        Ok(())
    })
    .expect("拒否時の活動時刻の書き換えを検出できるようにする");
    let 保存済み = 読み取り前後の状態(&db);
    assert_eq!(
        更新(2, &上限超過, "next").unwrap_err().to_string(),
        "AGENT_RUN_CHECKPOINT_TOO_LARGE"
    );
    assert!(読み取り前後の状態(&db) == 保存済み);
    assert_eq!(
        agent_runs::start_run_with_checkpoint(
            &db,
            &start("other", "other", "owner"),
            &上限超過,
            "digest",
        )
        .unwrap_err()
        .to_string(),
        "AGENT_RUN_CHECKPOINT_TOO_LARGE"
    );
    assert!(読み取り前後の状態(&db) == 保存済み);
    更新(2, &json!({}), "next").expect("拒否したステップで小さい checkpoint を保存する");
}

#[test]
fn 空または長すぎるダイジェストでチェックポイントを更新しない() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    let run = start("r", "s", "owner");
    let 長すぎる値 = format!("{}a", "é".repeat(128));
    初期チェックポイントの拒否を確認(&db, &run, &json!({}), &長すぎる値);
    agent_runs::start_run(&db, &run).expect("回を開始する");
    let 開始時の状態 = 読み取り前後の状態(&db);
    for 不正な値 in ["", &長すぎる値] {
        assert_eq!(
            agent_runs::write_checkpoint(&db, "r", "owner", 1, &json!({}), 不正な値)
                .unwrap_err()
                .to_string(),
            "AGENT_RUN_CHECKPOINT_INVALID"
        );
        assert!(読み取り前後の状態(&db) == 開始時の状態);
    }
}

#[test]
fn 初期チェックポイントを開始時に保存して後続の更新を受け付ける() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s", "legacy"]);
    agent_runs::start_run(&db, &start("legacy", "legacy", "owner")).expect("従来どおり開始する");
    let legacy =
        agent_runs::read_resume_state(&db, "legacy", Some("owner")).expect("従来の再開状態を読む");
    assert_eq!(serde_json::to_value(legacy).unwrap()["checkpointStep"], 0);

    let checkpoint = json!({"body": "初期チェックポイントの本文"});
    let digest = "digest";
    let state =
        agent_runs::start_run_with_checkpoint(&db, &start("r", "s", "owner"), &checkpoint, digest)
            .expect("初期チェックポイントつきで開始する");
    assert_eq!(
        state,
        RunState {
            message_cleanup_incomplete: false,
            run_id: "r".into(),
            version: 0,
            status: "running".into(),
        }
    );
    let resume = agent_runs::read_resume_state(&db, "r", Some("owner")).expect("再開状態を読む");
    assert_eq!(
        serde_json::to_value(resume).unwrap(),
        json!({
            "runId": "r", "version": 0, "status": "running", "ownedByCaller": true,
            "checkpointStep": 1, "checkpointDigest": digest, "checkpoint": checkpoint, "ledger": [],
        })
    );
    assert_eq!(
        agent_runs::start_run_with_checkpoint(
            &db,
            &start("other", "s", "owner"),
            &checkpoint,
            digest,
        )
        .unwrap_err()
        .to_string(),
        "AGENT_RUN_UNFINISHED_SESSION_EXISTS"
    );
    assert_eq!(
        db.with_conn(|conn| Ok(conn.query_row(
            "SELECT count(*) FROM agent_runs WHERE chat_session_id='s'",
            [],
            |row| row.get::<_, i64>(0),
        )?))
        .expect("セッションの回の件数を読む"),
        1
    );
    assert_eq!(
        agent_runs::write_checkpoint(&db, "r", "owner", 1, &checkpoint, digest)
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_CHECKPOINT_STEP_MISMATCH"
    );
    agent_runs::write_checkpoint(&db, "r", "owner", 2, &json!({}), digest)
        .expect("ステップ 2 に進める");
    let resume =
        agent_runs::read_resume_state(&db, "r", Some("owner")).expect("更新後の状態を読む");
    assert_eq!(serde_json::to_value(resume).unwrap()["checkpointStep"], 2);
}

#[test]
fn 不正な初期チェックポイントでは回を作らない() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    let run = start("r", "s", "owner");
    for checkpoint in [json!([]), json!("初期チェックポイントの本文"), json!(null)] {
        初期チェックポイントの拒否を確認(&db, &run, &checkpoint, "digest");
    }
    agent_runs::start_run(&db, &run).expect("同じセッションで開始する");
}

fn 入れ子のチェックポイント(深さ: usize) -> serde_json::Value {
    (0..深さ).fold(
        json!("チェックポイント本文"),
        |内側, _| json!({ "x": 内側 }),
    )
}

#[test]
fn 深すぎる初期チェックポイントを拒み同じセッションで開始し直せる() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    let run = start("r", "s", "owner");
    初期チェックポイントの拒否を確認(
        &db,
        &run,
        &入れ子のチェックポイント(128),
        "digest",
    );

    let checkpoint = 入れ子のチェックポイント(127);
    agent_runs::start_run_with_checkpoint(&db, &run, &checkpoint, "digest")
        .expect("同じセッションで読み戻せる最大の深さのチェックポイントを保存する");
    let resume = agent_runs::read_resume_state(&db, "r", Some("owner")).expect("再開状態を読む");
    assert_eq!(
        serde_json::to_value(resume).unwrap()["checkpoint"],
        checkpoint
    );
}

#[test]
fn 深すぎるチェックポイントへの更新を拒みステップを保つ() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("回を開始する");
    let checkpoint = 入れ子のチェックポイント(127);
    agent_runs::write_checkpoint(&db, "r", "owner", 1, &checkpoint, "digest")
        .expect("読み戻せる最大の深さのチェックポイントを保存する");

    assert_eq!(
        agent_runs::write_checkpoint(
            &db,
            "r",
            "owner",
            2,
            &入れ子のチェックポイント(128),
            "digest"
        )
        .unwrap_err()
        .to_string(),
        "AGENT_RUN_CHECKPOINT_INVALID"
    );
    let resume = agent_runs::read_resume_state(&db, "r", Some("owner")).expect("再開状態を読む");
    let resume = serde_json::to_value(resume).unwrap();
    assert_eq!(resume["checkpointStep"], 1);
    assert_eq!(resume["checkpoint"], checkpoint);
}

#[test]
fn 初期チェックポイントの空のダイジェストを拒む() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    let run = start("r", "s", "owner");
    初期チェックポイントの拒否を確認(&db, &run, &json!({}), "");
    agent_runs::start_run(&db, &run).expect("同じセッションで開始する");
}

#[test]
fn マストラのメモリーターンでは初期チェックポイントを拒む() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    let run = RunStart {
        mastra_memory_turn: true,
        route: RunRoute::Mastra,
        ..start("r", "s", "owner")
    };
    初期チェックポイントの拒否を確認(&db, &run, &json!({}), "digest");
    agent_runs::start_run(&db, &run).expect("同じセッションで開始する");
}

fn 初期チェックポイントの拒否を確認(
    db: &Database,
    run: &RunStart<'_>,
    checkpoint: &serde_json::Value,
    digest: &str,
) {
    assert_eq!(
        agent_runs::start_run_with_checkpoint(db, run, checkpoint, digest)
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_CHECKPOINT_INVALID"
    );
    assert_eq!(
        db.with_conn(|conn| Ok(
            conn.query_row("SELECT count(*) FROM agent_runs", [], |row| {
                row.get::<_, i64>(0)
            })?
        ))
        .expect("回の件数を読む"),
        0
    );
}

#[test]
fn 初期チェックポイントの書き込みに失敗すると開始も取り消す() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    // INSERT の後で UPDATE だけを失敗させ、同じトランザクションが巻き戻ることを確かめる。
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TEMP TRIGGER reject_initial_checkpoint BEFORE UPDATE OF checkpoint ON agent_runs
             WHEN NEW.checkpoint_digest='reject'
             BEGIN SELECT RAISE(ABORT, '試験用の書き込み失敗'); END;",
        )?;
        Ok(())
    })
    .expect("試験用トリガーを設定する");
    let run = start("r", "s", "owner");
    let checkpoint = json!({});
    assert_eq!(
        agent_runs::start_run_with_checkpoint(&db, &run, &checkpoint, "reject")
            .unwrap_err()
            .to_string(),
        "試験用の書き込み失敗"
    );
    assert!(agent_runs::get_run_status(&db, "r")
        .expect("開始に失敗した回の状態を読む")
        .is_none());
    agent_runs::start_run_with_checkpoint(&db, &run, &checkpoint, "digest")
        .expect("同じセッションで開始し直す");
}

#[test]
fn mastraの読みと承認対象の台帳は回の完了時に空になる() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    let run = RunStart {
        route: RunRoute::Mastra,
        ..start("r", "s", "owner")
    };
    agent_runs::start_run(&db, &run).expect("start");
    let read = LedgerEntry {
        name: "get_scene".into(),
        canonical_args: json!(null),
        ..ledger_entry("read")
    };
    let write = LedgerEntry {
        name: "delete_event".into(),
        canonical_args: json!({"eventId":"event"}),
        ..ledger_entry("write")
    };
    agent_runs::append_tool_calls(&db, "r", "owner", vec![read, write]).expect("append");
    let (entries, ids) = ledger_and_audit_ids(&db, "r");
    assert_eq!(ids, [EXECUTION_ID]);
    assert_eq!(entries.len(), 2);
    assert!(entries[0].canonical_args.is_null());
    assert!(matches!(entries[0].execution_state, ExecutionState::Pending));
    assert_eq!(entries[1].canonical_args, json!({"eventId":"event"}));
    agent_runs::finish_run_without_messages(&db, "r", "owner", 0, TerminalOutcome::Completed)
        .expect("finish");
    assert!(ledger_and_audit_ids(&db, "r").0.is_empty());
}

#[test]
fn ledger_and_checkpoint_do_not_change_state_version() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    agent_runs::append_tool_calls(&db, "r", "owner", vec![ledger_entry("tool")]).expect("ledger");
    agent_runs::write_checkpoint(&db, "r", "owner", 1, &json!({"messages":[]}), "digest")
        .expect("checkpoint");
    assert_eq!(
        agent_runs::write_checkpoint(&db, "r", "owner", 1, &json!({}), "digest")
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_CHECKPOINT_STEP_MISMATCH"
    );
    assert_eq!(
        agent_runs::write_checkpoint(&db, "r", "other", 1, &json!({}), "digest")
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_OWNER_MISMATCH"
    );
    assert_eq!(
        agent_runs::append_tool_calls(&db, "r", "owner", vec![ledger_entry("tool")])
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_DUPLICATE_TOOL_CALL_ID"
    );
    agent_runs::append_tool_calls(&db, "r", "owner", vec![ledger_entry("other")])
        .expect("second ledger entry");
    db.with_conn(|conn| {
        let (version, step): (i64, i64) = conn.query_row(
            "SELECT version,checkpoint_step FROM agent_runs WHERE run_id='r'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!((version, step), (0, 1));
        Ok(())
    })
    .expect("version unchanged");
}

fn ledger_and_audit_ids(db: &Database, run_id: &str) -> (Vec<LedgerEntry>, Vec<String>) {
    db.with_conn(|conn| {
        let (ledger, ids): (String, String) = conn.query_row(
            "SELECT tool_call_ledger,audit_execution_ids FROM agent_runs WHERE run_id=?1",
            [run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        Ok((serde_json::from_str(&ledger)?, serde_json::from_str(&ids)?))
    })
    .expect("read ledger and audit IDs")
}

#[test]
fn 監査_id_も台帳も上限なら監査_id_の上限の符号を返す() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("回を開始する");
    let 追記 = |execution_id: String, call: String| {
        agent_runs::append_tool_calls(
            &db,
            "r",
            "owner",
            vec![LedgerEntry {
                execution_id,
                ..ledger_entry(&call)
            }],
        )
    };
    for id in 0..512 {
        追記(format!("execution-{id}"), format!("call-{id}")).expect("上限まで追記する");
    }
    let 保存済み = 読み取り前後の状態(&db);
    assert_eq!(
        追記("overflow".into(), "overflow".into())
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_AUDIT_EXECUTION_IDS_LIMIT"
    );
    assert!(読み取り前後の状態(&db) == 保存済み);
}

#[test]
fn 台帳の件数超過は監査_id_も残さず拒む() {
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("回を開始する");
    let 追記 = |entries| agent_runs::append_tool_calls(&db, "r", "owner", entries);
    追記((0..511).map(|id| ledger_entry(&id.to_string())).collect()).expect("台帳を埋める");
    let 追加行 = |id| LedgerEntry {
        execution_id: "next".into(),
        ..ledger_entry(id)
    };
    let 保存済み = 読み取り前後の状態(&db);
    assert_eq!(
        追記(vec![追加行("a"), 追加行("b")])
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_LEDGER_TOO_LARGE"
    );
    let (台帳, 監査) = ledger_and_audit_ids(&db, "r");
    assert_eq!(台帳.len(), 511);
    assert_eq!(監査, [EXECUTION_ID]);
    assert!(読み取り前後の状態(&db) == 保存済み);
    追記(vec![追加行("a")]).expect("上限ちょうどまで追記できる");
    let 保存済み = 読み取り前後の状態(&db);
    // 新しい監査 ID を伴う追記でも、台帳の上限の拒否は同じ tx ごと取り消す。
    assert_eq!(
        追記(vec![LedgerEntry {
            execution_id: "last".into(),
            ..ledger_entry("b")
        }])
        .unwrap_err()
        .to_string(),
        "AGENT_RUN_LEDGER_TOO_LARGE"
    );
    let (台帳, 監査) = ledger_and_audit_ids(&db, "r");
    assert_eq!(台帳.len(), 512);
    assert_eq!(監査, [EXECUTION_ID, "next"]);
    assert!(読み取り前後の状態(&db) == 保存済み);
}

#[test]
fn 台帳の引数は一件ごとのシリアライズ後のバイト数で制限する() {
    const 上限: usize = 256 * 1024;
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("回を開始する");
    let 追加行 = |バイト数| LedgerEntry {
        canonical_args: json!(指定バイト数の本文(バイト数 - 2)),
        ..ledger_entry("tool")
    };
    let 追記 = |バイト数| agent_runs::append_tool_calls(&db, "r", "owner", vec![追加行(バイト数)]);
    let 保存済み = 読み取り前後の状態(&db);
    assert_eq!(
        追記(上限 + 1).unwrap_err().to_string(),
        "AGENT_RUN_LEDGER_TOO_LARGE"
    );
    assert!(読み取り前後の状態(&db) == 保存済み);
    追記(上限).expect("上限ちょうどの引数を保存する");
}

#[test]
fn 台帳の合計バイト数を追記と既存行の更新で制限する() {
    const 上限: usize = 2 * 1024 * 1024;
    let db = current_schema_memory().expect("スキーマを作る");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("回を開始する");
    let 追加行 = |id: &str, execution_id: &str| LedgerEntry {
        canonical_args: json!(""),
        execution_id: execution_id.into(),
        main_owned_provenance_id: String::new(),
        ..ledger_entry(id)
    };
    agent_runs::append_tool_calls(&db, "r", "owner", vec![追加行("existing", EXECUTION_ID)])
        .expect("台帳に既存行を作る");
    let batch = |バイト数| {
        let mut entries: Vec<_> = (0..8).map(|id| 追加行(&id.to_string(), "next")).collect();
        entries.insert(0, 追加行("existing", EXECUTION_ID));
        let 空の長さ = serde_json::to_string(&entries).unwrap().len();
        let 余り = バイト数 - 空の長さ;
        entries.remove(0);
        for (index, entry) in entries.iter_mut().enumerate() {
            entry.canonical_args = json!(指定バイト数の本文(
                余り / 8 + usize::from(index < 余り % 8)
            ));
        }
        entries
    };
    let 追記 = |バイト数| agent_runs::append_tool_calls(&db, "r", "owner", batch(バイト数));
    let 保存済み = 読み取り前後の状態(&db);
    assert_eq!(
        追記(上限 + 1).unwrap_err().to_string(),
        "AGENT_RUN_LEDGER_TOO_LARGE"
    );
    assert!(読み取り前後の状態(&db) == 保存済み);
    追記(上限).expect("上限ちょうどの台帳を保存する");
    let 保存済み = 読み取り前後の状態(&db);
    let 更新 = |provenance, execution_state| {
        agent_runs::update_tool_call(
            &db,
            ToolCallUpdate {
                run_id: "r",
                owner: "owner",
                execution_id: EXECUTION_ID,
                tool_call_id: "existing",
                main_owned_provenance_id: provenance,
                capability_state: None,
                execution_state,
            },
        )
    };
    assert_eq!(
        更新(Some("a"), None).unwrap_err().to_string(),
        "AGENT_RUN_LEDGER_TOO_LARGE"
    );
    assert!(読み取り前後の状態(&db) == 保存済み);
    更新(None, Some(ExecutionState::Failed)).expect("台帳が小さくなる状態変更を保存する");
}

#[test]
fn tool_call_batches_are_atomic_and_keyed_by_execution_and_call() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    let append = |entries| agent_runs::append_tool_calls(&db, "r", "owner", entries);
    let entry = |execution: &str, id| LedgerEntry {
        execution_id: execution.into(),
        ..ledger_entry(id)
    };
    append(vec![ledger_entry("hermes-0"), ledger_entry("hermes-1")]).expect("first response");
    append(vec![entry("next", "hermes-0")]).expect("reuse provider ID");
    for (entries, marker) in [
        (vec![], "AGENT_RUN_EMPTY_TOOL_CALL_BATCH"),
        (
            vec![entry("rejected", "ok"), entry("", "bad")],
            "AGENT_RUN_EXECUTION_ID_INVALID",
        ),
        (
            vec![entry("rejected", "ok"), entry("rejected", "")],
            "AGENT_RUN_TOOL_CALL_ID_INVALID",
        ),
        (
            vec![entry("rejected", "ok"), entry("mixed", "bad")],
            "AGENT_RUN_TOOL_CALL_BATCH_EXECUTION_MISMATCH",
        ),
        (
            vec![entry("rejected", "dup"), entry("rejected", "dup")],
            "AGENT_RUN_DUPLICATE_TOOL_CALL_ID",
        ),
        (
            vec![entry("next", "ok"), entry("next", "hermes-0")],
            "AGENT_RUN_DUPLICATE_TOOL_CALL_ID",
        ),
    ] {
        assert_eq!(append(entries).unwrap_err().to_string(), marker);
    }
    let update = |execution_id, tool_call_id| {
        agent_runs::update_tool_call(
            &db,
            ToolCallUpdate {
                run_id: "r",
                owner: "owner",
                execution_id,
                tool_call_id,
                main_owned_provenance_id: None,
                capability_state: None,
                execution_state: Some(ExecutionState::Committed),
            },
        )
    };
    for (execution, id, marker) in [
        ("", "hermes-0", "AGENT_RUN_EXECUTION_ID_INVALID"),
        ("next", "", "AGENT_RUN_TOOL_CALL_ID_INVALID"),
        ("next", "hermes-1", "AGENT_RUN_UNKNOWN_TOOL_CALL_ID"),
    ] {
        assert_eq!(update(execution, id).unwrap_err().to_string(), marker);
    }
    agent_runs::interrupt_run(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt");
    assert_eq!(
        append(vec![entry("rejected", "late")])
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
    );
    update("next", "hermes-0").expect("update interrupted run");
    agent_runs::write_checkpoint(&db, "r", "owner", 1, &json!({}), "digest")
        .expect("checkpoint interrupted run");

    let (ledger, ids) = ledger_and_audit_ids(&db, "r");
    assert_eq!(ids, [EXECUTION_ID, "next"]);
    let keys: Vec<_> = ledger
        .iter()
        .map(|entry| (entry.execution_id.as_str(), entry.tool_call_id.as_str()))
        .collect();
    assert_eq!(
        keys,
        [
            (EXECUTION_ID, "hermes-0"),
            (EXECUTION_ID, "hermes-1"),
            ("next", "hermes-0")
        ]
    );
    assert!(matches!(ledger[0].execution_state, ExecutionState::Pending));
    assert!(matches!(ledger[1].execution_state, ExecutionState::Pending));
    assert!(matches!(
        ledger[2].execution_state,
        ExecutionState::Committed
    ));
}

#[test]
fn pending_interactions_bind_to_latest_matching_tool_call() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["question", "approval"]);
    for (id, waiting) in [
        ("question", "waiting_user"),
        ("approval", "waiting_approval"),
    ] {
        agent_runs::start_run(&db, &start(id, id, "owner")).expect("start");
        let append = |execution: &str, ids: &[&str]| {
            let entries = ids
                .iter()
                .map(|tool| LedgerEntry {
                    execution_id: execution.into(),
                    ..ledger_entry(tool)
                })
                .collect();
            agent_runs::append_tool_calls(&db, id, "owner", entries)
        };
        let open = |execution_id, args_digest, tool_name| {
            if id == "question" {
                agent_runs::open_user_question(
                    &db,
                    &OpenQuestion {
                        interaction_id: id,
                        run_id: id,
                        owner: "owner",
                        expected_version: 0,
                        execution_id,
                        tool_call_id: "tool",
                        args_digest,
                        request: "Question?",
                    },
                )
            } else {
                agent_runs::open_approval(
                    &db,
                    &OpenApproval {
                        execution_id,
                        args_digest,
                        tool_name,
                        ..approval(id, id, "owner", 0)
                    },
                )
            }
        };
        assert_eq!(
            open("first", "digest", "write_scene")
                .unwrap_err()
                .to_string(),
            "AGENT_RUN_UNKNOWN_TOOL_CALL_ID"
        );
        append("first", &["tool"]).expect("first response");
        append("latest", &["tool", "other"]).expect("latest matching response");
        assert_eq!(
            open("first", "digest", "write_scene")
                .unwrap_err()
                .to_string(),
            "AGENT_RUN_TOOL_CALL_EXECUTION_MISMATCH"
        );
        assert_eq!(
            open("latest", "changed-digest", "write_scene")
                .unwrap_err()
                .to_string(),
            "AGENT_RUN_TOOL_CALL_MISMATCH"
        );
        if id == "approval" {
            assert_eq!(
                open("latest", "digest", "other-tool")
                    .unwrap_err()
                    .to_string(),
                "AGENT_RUN_TOOL_CALL_MISMATCH"
            );
        }
        assert_eq!(run_state(&db, id), ("running".into(), 0, "owner".into()));
        let opened = open("latest", "digest", "write_scene").expect("open latest match");
        assert_eq!((opened.status.as_str(), opened.version), (waiting, 1));
        agent_runs::write_checkpoint(&db, id, "owner", 1, &json!({"text":"body"}), "digest")
            .expect("checkpoint");
        assert_eq!(
            agent_runs::finish_run_without_messages(&db, id, "owner", 1, TerminalOutcome::UserStop)
                .unwrap_err()
                .to_string(),
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
        );
        assert_eq!(run_state(&db, id), (waiting.into(), 1, "owner".into()));
        db.with_conn(|conn| {
            let payload: (String, String, String, i64) = conn.query_row(
                "SELECT r.checkpoint,i.request,i.status,i.version FROM agent_runs r
                  JOIN agent_run_interactions i ON i.run_id=r.run_id WHERE r.run_id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            let request = if id == "question" {
                "Question?"
            } else {
                "Approve?"
            };
            assert_eq!(
                payload,
                (
                    json!({"text":"body"}).to_string(),
                    request.into(),
                    "pending".into(),
                    0
                )
            );
            Ok(())
        })
        .expect("preserve waiting interaction and checkpoint");
        assert_eq!(
            append("blocked", &["independent", "tool"])
                .unwrap_err()
                .to_string(),
            "AGENT_RUN_PENDING_INTERACTION_EXISTS"
        );
        append("allowed", &["independent"]).expect("other ID while waiting");
        let (ledger, ids) = ledger_and_audit_ids(&db, id);
        assert_eq!(ledger.len(), 4);
        assert_eq!(ids, ["first", "latest", "allowed"]);
        if id == "approval" {
            assert_eq!(
                agent_runs::get_pending_approval(&db, id)
                    .unwrap()
                    .unwrap()
                    .execution_id,
                "latest"
            );
            agent_runs::decide_approval(&db, id, "owner", 1, id, 0, ApprovalDecision::Approved)
                .expect("resolve approval");
        } else {
            agent_runs::answer_live(&db, id, "owner", 1, id, 0, "answer")
                .expect("resolve question");
        }
        append("after", &["tool"]).expect("reuse ID after resolution");
    }
}

#[test]
fn audit_execution_ids_are_unique_bounded_and_nonterminal() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    let add = |id| agent_runs::add_audit_execution_id(&db, "r", "owner", id);
    assert_eq!(
        add("").unwrap_err().to_string(),
        "AGENT_RUN_EXECUTION_ID_INVALID"
    );
    assert_eq!(
        agent_runs::add_audit_execution_id(&db, "r", "other", "id")
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_OWNER_MISMATCH"
    );
    let ids: Vec<_> = (0..512).map(|i| format!("audit-{i}")).collect();
    for id in &ids {
        agent_runs::add_audit_execution_id(&db, "r", "owner", id).expect("add audit ID");
    }
    add("audit-0").expect("duplicate succeeds at capacity");
    assert_eq!(
        add("overflow").unwrap_err().to_string(),
        "AGENT_RUN_AUDIT_EXECUTION_IDS_LIMIT"
    );
    assert_eq!(
        agent_runs::append_tool_calls(&db, "r", "owner", vec![ledger_entry("tool")])
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_AUDIT_EXECUTION_IDS_LIMIT"
    );
    let (ledger, stored_ids) = ledger_and_audit_ids(&db, "r");
    assert!(ledger.is_empty());
    assert_eq!(stored_ids, ids);
    agent_runs::append_tool_calls(
        &db,
        "r",
        "owner",
        vec![LedgerEntry {
            execution_id: "audit-0".into(),
            ..ledger_entry("tool")
        }],
    )
    .expect("append with an audit ID already present at capacity");
    assert_eq!(ledger_and_audit_ids(&db, "r").1, ids);
    assert_eq!(run_state(&db, "r").1, 0);
    agent_runs::begin_finalizing(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "assistant",
    )
    .expect("begin finalizing");
    add("audit-0").expect("existing ID on a finalizing run");
    assert_eq!(
        agent_runs::append_tool_calls(&db, "r", "owner", vec![ledger_entry("late")])
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
    );
    agent_runs::finish_finalizing(&db, "r", "owner", 1).expect("finish");
    assert_eq!(
        add("audit-0").unwrap_err().to_string(),
        "AGENT_RUN_TERMINAL"
    );
    assert_eq!(
        agent_runs::append_tool_calls(&db, "r", "owner", vec![ledger_entry("late")])
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_TERMINAL"
    );
}

#[test]
fn approval_open_close_and_kind_guards() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["a", "b", "c", "d", "q"]);
    for (id, session) in [("a", "a"), ("b", "b"), ("c", "c"), ("d", "d")] {
        agent_runs::start_run(&db, &start(id, session, "owner")).expect("start");
        record_tools(&db, id, "owner", &["tool"]);
        agent_runs::open_approval(&db, &approval(id, id, "owner", 0)).expect("open");
        assert_eq!(
            run_state(&db, id),
            ("waiting_approval".into(), 1, "owner".into())
        );
        assert_eq!(
            interaction_state(&db, id),
            ("approval".into(), "pending".into(), None, 0)
        );
    }
    assert!(
        agent_runs::open_approval(&db, &approval("extra", "a", "owner", 0))
            .unwrap_err()
            .to_string()
            .contains("AGENT_RUN_PENDING_INTERACTION_EXISTS")
    );
    assert!(agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "extra",
            run_id: "a",
            owner: "owner",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "Question?",
        }
    )
    .unwrap_err()
    .to_string()
    .contains("AGENT_RUN_PENDING_INTERACTION_EXISTS"));
    assert!(agent_runs::answer_live(&db, "a", "owner", 1, "a", 0, "wrong").is_err());
    agent_runs::decide_approval(&db, "a", "owner", 1, "a", 0, ApprovalDecision::Approved)
        .expect("approved");
    agent_runs::decide_approval(&db, "b", "owner", 1, "b", 0, ApprovalDecision::Rejected)
        .expect("rejected");
    agent_runs::invalidate_approval(
        &db,
        "c",
        "owner",
        1,
        "c",
        0,
        ApprovalInvalidation::Superseded,
    )
    .expect("superseded");
    agent_runs::invalidate_approval(&db, "d", "owner", 1, "d", 0, ApprovalInvalidation::Expired)
        .expect("expired");
    for (id, status, resolution) in [
        ("a", "resolved", Some("approved")),
        ("b", "resolved", Some("rejected")),
        ("c", "superseded", None),
        ("d", "expired", None),
    ] {
        assert_eq!(run_state(&db, id), ("running".into(), 2, "owner".into()));
        assert_eq!(
            interaction_state(&db, id),
            (
                "approval".into(),
                status.into(),
                resolution.map(str::to_string),
                1
            )
        );
    }
    agent_runs::start_run(&db, &start("q", "q", "owner")).expect("question run");
    record_tools(&db, "q", "owner", &["tool"]);
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "question",
            run_id: "q",
            owner: "owner",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "Question?",
        },
    )
    .expect("question");
    assert!(agent_runs::decide_approval(
        &db,
        "q",
        "owner",
        1,
        "question",
        0,
        ApprovalDecision::Approved
    )
    .is_err());
    assert!(agent_runs::invalidate_approval(
        &db,
        "q",
        "owner",
        1,
        "question",
        0,
        ApprovalInvalidation::Expired
    )
    .is_err());
    assert_eq!(
        interaction_state(&db, "question"),
        ("user_question".into(), "pending".into(), None, 0)
    );
}

#[test]
fn approval_interrupt_claim_and_terminal_lifecycle() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["a", "b", "c", "d", "q"]);
    for (id, reason) in [
        ("a", InterruptReason::ApprovalTimeout),
        ("b", InterruptReason::AppShutdown),
    ] {
        agent_runs::start_run(&db, &start(id, id, "old")).expect("start");
        record_tools(&db, id, "old", &["tool"]);
        agent_runs::open_approval(&db, &approval(id, id, "old", 0)).expect("open");
        agent_runs::interrupt_run(&db, id, "old", ActiveStatus::WaitingApproval, 1, reason)
            .expect("interrupt");
        assert_eq!(interaction_state(&db, id).1, "pending");
    }
    let answer = ClaimAnswer {
        interaction_id: "a",
        expected_version: 0,
        resolution: "approved",
    };
    assert!(agent_runs::claim_run(
        &db,
        ClaimRequest {
            run_id: "a",
            old_owner: "old",
            new_owner: "new",
            expected_version: 2,
            request_id: "bad",
            gate: ResumeGate::Allowed,
            answer: Some(&answer),
        }
    )
    .unwrap_err()
    .to_string()
    .contains("AGENT_RUN_APPROVAL_ANSWER_NOT_ALLOWED"));
    assert_eq!(run_state(&db, "a"), ("interrupted".into(), 2, "old".into()));
    assert_eq!(interaction_state(&db, "a").1, "pending");
    let claimed = agent_runs::claim_run(
        &db,
        ClaimRequest {
            run_id: "a",
            old_owner: "old",
            new_owner: "new",
            expected_version: 2,
            request_id: "claim-a",
            gate: ResumeGate::Allowed,
            answer: None,
        },
    )
    .expect("claim")
    .expect("allowed");
    assert_eq!(claimed.status, "waiting_approval");
    let replay = agent_runs::claim_run(
        &db,
        ClaimRequest {
            run_id: "a",
            old_owner: "old",
            new_owner: "new",
            expected_version: 2,
            request_id: "claim-a",
            gate: ResumeGate::Allowed,
            answer: None,
        },
    )
    .expect("replay")
    .expect("allowed");
    assert_eq!(replay, claimed);
    agent_runs::decide_approval(&db, "a", "new", 3, "a", 0, ApprovalDecision::Approved)
        .expect("decide after claim");
    agent_runs::claim_run(
        &db,
        ClaimRequest {
            run_id: "b",
            old_owner: "old",
            new_owner: "new",
            expected_version: 2,
            request_id: "claim-b",
            gate: ResumeGate::Allowed,
            answer: None,
        },
    )
    .expect("claim b");
    agent_runs::invalidate_approval(&db, "b", "new", 3, "b", 0, ApprovalInvalidation::Expired)
        .expect("invalidate after claim");
    agent_runs::start_run(&db, &start("q", "q", "old")).expect("question run");
    record_tools(&db, "q", "old", &["tool"]);
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "question",
            run_id: "q",
            owner: "old",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "Question?",
        },
    )
    .expect("question");
    agent_runs::interrupt_run(
        &db,
        "q",
        "old",
        ActiveStatus::WaitingUser,
        1,
        InterruptReason::QuestionTimeout,
    )
    .expect("interrupt question");
    let wrong_answer = ClaimAnswer {
        interaction_id: "other",
        expected_version: 0,
        resolution: "answer",
    };
    assert!(agent_runs::claim_run(
        &db,
        ClaimRequest {
            run_id: "q",
            old_owner: "old",
            new_owner: "new",
            expected_version: 2,
            request_id: "wrong-question",
            gate: ResumeGate::Allowed,
            answer: Some(&wrong_answer),
        }
    )
    .is_err());
    assert_eq!(run_state(&db, "q"), ("interrupted".into(), 2, "old".into()));
    assert_eq!(interaction_state(&db, "question").1, "pending");
    let result = agent_runs::claim_run(
        &db,
        ClaimRequest {
            run_id: "q",
            old_owner: "old",
            new_owner: "new",
            expected_version: 2,
            request_id: "claim-q",
            gate: ResumeGate::Allowed,
            answer: None,
        },
    )
    .expect("claim question")
    .expect("allowed");
    assert_eq!(result.status, "waiting_user");
    agent_runs::answer_live(&db, "q", "new", 3, "question", 0, "answer")
        .expect("answer after claim");
    for id in ["c", "d"] {
        agent_runs::start_run(&db, &start(id, id, "old")).expect("start terminal");
        record_tools(&db, id, "old", &["tool"]);
        agent_runs::open_approval(&db, &approval(id, id, "old", 0)).expect("open terminal");
        agent_runs::interrupt_run(
            &db,
            id,
            "old",
            ActiveStatus::WaitingApproval,
            1,
            InterruptReason::ApprovalTimeout,
        )
        .expect("interrupt terminal");
    }
    agent_runs::discard_run(&db, "c", "old", 2).expect("discard");
    agent_runs::start_superseding_run(&db, "d", "old", 2, &start("replacement", "d", "new"))
        .expect("supersede");
    assert_eq!(interaction_state(&db, "c").1, "cancelled");
    assert_eq!(interaction_state(&db, "d").1, "cancelled");
}

#[test]
fn approval_recovery_and_claim_active_conflict_roll_back() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["a", "b"]);
    agent_runs::start_run(&db, &start("a", "a", "dead")).expect("start a");
    record_tools(&db, "a", "dead", &["tool"]);
    agent_runs::open_approval(&db, &approval("approval", "a", "dead", 0)).expect("open");
    let recovered =
        agent_runs::recover_owner(&db, &temp_workspace(), "dead", 0, &[]).expect("recover");
    assert_eq!(
        recovered,
        [RecoveryResult {
            run_id: "a".into(),
            version: 2,
            outcome: RecoveryOutcome::Interrupted,
        }]
    );
    assert_eq!(run_state(&db, "a").0, "interrupted");
    assert_eq!(interaction_state(&db, "approval").1, "pending");
    agent_runs::start_run(&db, &start("b", "b", "dead")).expect("start b");
    agent_runs::interrupt_run(
        &db,
        "b",
        "dead",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt b");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET chat_session_id='a' WHERE run_id='b'",
            [],
        )?;
        Ok(())
    })
    .expect("same session setup");
    let answer = ClaimAnswer {
        interaction_id: "missing",
        expected_version: 0,
        resolution: "answer",
    };
    assert!(agent_runs::claim_run(
        &db,
        ClaimRequest {
            run_id: "b",
            old_owner: "dead",
            new_owner: "new",
            expected_version: 1,
            request_id: "answer-without-pending",
            gate: ResumeGate::Allowed,
            answer: Some(&answer),
        }
    )
    .is_err());
    assert_eq!(
        run_state(&db, "b"),
        ("interrupted".into(), 1, "dead".into())
    );
    let result = agent_runs::claim_run(
        &db,
        ClaimRequest {
            run_id: "b",
            old_owner: "dead",
            new_owner: "new",
            expected_version: 1,
            request_id: "claim-b",
            gate: ResumeGate::Allowed,
            answer: None,
        },
    )
    .expect("claim b")
    .expect("allowed");
    assert_eq!(result.status, "running");
    assert!(agent_runs::claim_run(
        &db,
        ClaimRequest {
            run_id: "a",
            old_owner: "dead",
            new_owner: "new",
            expected_version: 2,
            request_id: "claim-a",
            gate: ResumeGate::Allowed,
            answer: None,
        }
    )
    .is_err());
    assert_eq!(
        run_state(&db, "a"),
        ("interrupted".into(), 2, "dead".into())
    );
    assert_eq!(interaction_state(&db, "approval").1, "pending");
}

#[test]
fn tool_call_update_monotonic_and_rejections() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    let mut entry = ledger_entry("tool");
    entry.main_owned_provenance_id.clear();
    agent_runs::append_tool_calls(&db, "r", "owner", vec![entry]).expect("append");
    agent_runs::write_checkpoint(&db, "r", "owner", 7, &json!({}), "digest").expect("checkpoint");
    let update_for_owner = |owner, id, provenance, capability, execution| {
        agent_runs::update_tool_call(
            &db,
            ToolCallUpdate {
                run_id: "r",
                owner,
                execution_id: EXECUTION_ID,
                tool_call_id: id,
                main_owned_provenance_id: provenance,
                capability_state: capability,
                execution_state: execution,
            },
        )
    };
    let update = |id, provenance, capability, execution| {
        update_for_owner("owner", id, provenance, capability, execution)
    };
    assert!(update("missing", None, None, None)
        .unwrap_err()
        .to_string()
        .contains("AGENT_RUN_UNKNOWN_TOOL_CALL_ID"));
    for result in [
        update("tool", None, None, None),
        update("tool", Some(""), None, None),
        update("tool", None, Some(CapabilityState::NotIssued), None),
        update("tool", None, None, Some(ExecutionState::Pending)),
    ] {
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("AGENT_RUN_TOOL_CALL_TRANSITION_INVALID"));
    }
    assert_eq!(
        update_for_owner("other", "tool", Some("id"), None, None)
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_OWNER_MISMATCH"
    );
    update(
        "tool",
        Some("id"),
        Some(CapabilityState::Issued),
        Some(ExecutionState::Committed),
    )
    .expect("update");
    for result in [
        update("tool", Some("other"), None, None),
        update("tool", None, Some(CapabilityState::Issued), None),
        update("tool", None, Some(CapabilityState::AwaitingApproval), None),
        update("tool", None, None, Some(ExecutionState::Failed)),
    ] {
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("AGENT_RUN_TOOL_CALL_TRANSITION_INVALID"));
    }
    db.with_conn(|conn| {
        let (version, step, ledger): (i64, i64, String) = conn.query_row(
            "SELECT version,checkpoint_step,tool_call_ledger FROM agent_runs WHERE run_id='r'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!((version, step), (0, 7));
        let entries: Vec<LedgerEntry> = serde_json::from_str(&ledger)?;
        assert_eq!(entries[0].main_owned_provenance_id, "id");
        assert!(matches!(
            entries[0].capability_state,
            CapabilityState::Issued
        ));
        assert!(matches!(
            entries[0].execution_state,
            ExecutionState::Committed
        ));
        Ok(())
    })
    .expect("unchanged on rejection");
    agent_runs::begin_finalizing(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "assistant",
    )
    .expect("finalize");
    agent_runs::finish_finalizing(&db, "r", "owner", 1).expect("finish");
    assert_eq!(
        update("tool", None, Some(CapabilityState::Consumed), None)
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_TERMINAL"
    );
}

#[test]
fn settled_tool_calls_cannot_advance_capability_state() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    agent_runs::append_tool_calls(
        &db,
        "r",
        "owner",
        ["committed", "failed"]
            .into_iter()
            .map(|id| LedgerEntry {
                main_owned_provenance_id: String::new(),
                ..ledger_entry(id)
            })
            .collect(),
    )
    .expect("append");
    let update = |tool_call_id, main_owned_provenance_id, capability_state, execution_state| {
        agent_runs::update_tool_call(
            &db,
            ToolCallUpdate {
                run_id: "r",
                owner: "owner",
                execution_id: EXECUTION_ID,
                tool_call_id,
                main_owned_provenance_id,
                capability_state,
                execution_state,
            },
        )
    };
    update("committed", None, None, Some(ExecutionState::Committed)).expect("commit");
    update(
        "failed",
        None,
        Some(CapabilityState::AwaitingApproval),
        Some(ExecutionState::Failed),
    )
    .expect("settle while advancing capability from pending");
    let before = 読み取り前後の状態(&db);
    for (id, next) in [
        ("committed", CapabilityState::AwaitingApproval),
        ("committed", CapabilityState::Issued),
        ("committed", CapabilityState::Consumed),
        ("failed", CapabilityState::Issued),
    ] {
        assert_eq!(
            update(id, Some("new-provenance"), Some(next), None)
                .unwrap_err()
                .to_string(),
            "AGENT_RUN_TOOL_CALL_TRANSITION_INVALID"
        );
        assert!(読み取り前後の状態(&db) == before);
    }
}

#[test]
fn session_delete_cascades_run_and_interaction() {
    assert_delete_cascades_run_and_interaction("DELETE FROM chat_sessions WHERE id='s'");
}

#[test]
fn project_delete_cascades_run_and_interaction() {
    assert_delete_cascades_run_and_interaction("DELETE FROM projects WHERE id='p'");
}

fn assert_delete_cascades_run_and_interaction(delete: &str) {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    record_tools(&db, "r", "owner", &["tool"]);
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "q",
            run_id: "r",
            owner: "owner",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: "Question?",
        },
    )
    .expect("question");
    db.with_conn(|conn| {
        conn.execute(delete, [])?;
        let runs: i64 = conn.query_row("SELECT count(*) FROM agent_runs", [], |row| row.get(0))?;
        let questions: i64 =
            conn.query_row("SELECT count(*) FROM agent_run_interactions", [], |row| {
                row.get(0)
            })?;
        assert_eq!((runs, questions), (0, 0));
        Ok(())
    })
    .expect("cascade");
}

#[test]
fn typed_reads_project_run_metadata_and_filter_owner_and_finalizing_lists() {
    let db = current_schema_memory().expect("schema");
    let runs = [
        ("running", "live"),
        ("finishing", "finalizing-only"),
        ("waiting_user", "question-only"),
        ("waiting_approval", "approval-only"),
        ("interrupted", "other"),
        ("done", "terminal-only"),
    ];
    seed(&db, &runs.map(|(id, _)| id));
    for (id, owner) in runs {
        agent_runs::start_run(&db, &start(id, id, owner)).expect("start");
    }
    db.with_conn(|conn| {
        for status in ["waiting_user", "waiting_approval"] {
            conn.execute("UPDATE agent_runs SET status=?1 WHERE run_id=?1", [status])?;
        }
        Ok(())
    })
    .expect("set waiting statuses");
    for (id, owner) in [("finishing", "finalizing-only"), ("done", "terminal-only")] {
        agent_runs::begin_finalizing(
            &db,
            id,
            owner,
            ActiveStatus::Running,
            0,
            TerminalOutcome::UserStop,
            "assistant",
        )
        .expect("begin finalizing");
    }
    agent_runs::finish_finalizing(&db, "done", "terminal-only", 1).expect("finish");
    agent_runs::interrupt_run(
        &db,
        "interrupted",
        "other",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt");
    agent_runs::mark_not_resumable(
        &db,
        "interrupted",
        "other",
        "interrupted",
        NotResumableReason::RouteUnsupported,
    )
    .expect("mark");

    for (run_id, owner) in runs {
        let owned =
            agent_runs::list_unfinished_runs_for_owner(&db, owner).expect("read owner runs");
        if run_id == "done" {
            assert!(owned.is_empty());
        } else {
            assert_eq!(owned.len(), 1);
            assert_eq!(owned[0].run_id, run_id);
            assert_eq!(
                owned[0].status,
                if run_id == "finishing" {
                    "finalizing"
                } else {
                    run_id
                }
            );
        }
    }

    assert_eq!(
        agent_runs::list_owners_to_recover(&db).expect("list owners"),
        ["approval-only", "finalizing-only", "live", "question-only"]
    );
    assert_eq!(
        agent_runs::list_finalizing(&db).expect("list finalizing"),
        [FinalizingRun {
            run_id: "finishing".into(),
            execution_owner: "finalizing-only".into(),
            target_status: "cancelled".into(),
            target_reason: "user_stop".into(),
            origin_user_message_id: "user-message".into(),
            origin_assistant_message_id: "assistant".into(),
            version: 1,
        }]
    );
    assert_eq!(
        agent_runs::get_run_status(&db, "missing").expect("read missing"),
        None
    );
    assert_eq!(
        agent_runs::get_run_status(&db, "interrupted").expect("read interrupted"),
        Some(RunStatus {
            run_id: "interrupted".into(),
            project_id: "p".into(),
            chat_session_id: "interrupted".into(),
            execution_owner: "other".into(),
            status: "interrupted".into(),
            version: 1,
            resumable: false,
            terminal_reason: None,
            interrupt_reason: Some("app_shutdown".into()),
            not_resumable_reason: Some("route_unsupported".into()),
            resume_block_detail: None,
            finalizing_target_reason: None,
        })
    );
    let done = agent_runs::get_run_status(&db, "done")
        .expect("read done")
        .expect("run");
    assert_eq!(done.terminal_reason.as_deref(), Some("user_stop"));
    assert_eq!(done.finalizing_target_reason.as_deref(), Some("user_stop"));

    for session in [
        "running",
        "finishing",
        "waiting_user",
        "waiting_approval",
        "interrupted",
    ] {
        assert_eq!(
            agent_runs::get_unfinished_run_for_session(&db, session).expect("read by session"),
            agent_runs::get_run_status(&db, session).expect("read by Run ID")
        );
    }
    for session in ["done", "missing"] {
        assert_eq!(
            agent_runs::get_unfinished_run_for_session(&db, session).expect("read by session"),
            None
        );
    }
    agent_runs::start_run(&db, &start("next", "done", "live")).expect("start after terminal Run");
    assert_eq!(
        agent_runs::get_unfinished_run_for_session(&db, "done").expect("read by session"),
        agent_runs::get_run_status(&db, "next").expect("read by Run ID")
    );
}

#[test]
fn run_start_and_superseding_start_persist_assistant_message_id() {
    let db = current_schema_memory().expect("schema");
    seed(&db, &["s"]);
    let mut old = start("old", "s", "owner");
    old.origin_assistant_message_id = Some("");
    assert_eq!(
        agent_runs::start_run(&db, &old).unwrap_err().to_string(),
        "AGENT_RUN_ASSISTANT_MESSAGE_ID_INVALID"
    );
    assert!(agent_runs::list_unfinished_runs_for_owner(&db, "owner")
        .unwrap()
        .is_empty());
    old.origin_assistant_message_id = Some("reserved-old");
    agent_runs::start_run(&db, &old).expect("start");
    agent_runs::interrupt_run(
        &db,
        "old",
        "owner",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .expect("interrupt");
    let mut new_run = start("new", "s", "new-owner");
    new_run.origin_assistant_message_id = Some("");
    assert_eq!(
        agent_runs::start_superseding_run(&db, "old", "owner", 1, &new_run)
            .unwrap_err()
            .to_string(),
        "AGENT_RUN_ASSISTANT_MESSAGE_ID_INVALID"
    );
    let expected = UnfinishedRun {
        run_id: "old".into(),
        project_id: "p".into(),
        chat_session_id: "s".into(),
        turn_id: "turn".into(),
        status: "interrupted".into(),
        version: 1,
        interrupt_reason: Some("app_shutdown".into()),
        finalizing_target_status: None,
        origin_user_message_id: "user-message".into(),
        origin_assistant_message_id: Some("reserved-old".into()),
        activity_at: "2026-11-28 01:02:03".into(),
    };
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET activity_at=?1 WHERE run_id='old'",
            [&expected.activity_at],
        )?;
        Ok(())
    })
    .expect("set activity");
    assert_eq!(
        agent_runs::list_unfinished_runs_for_owner(&db, "owner").unwrap(),
        [expected]
    );
    new_run.origin_assistant_message_id = Some("reserved-new");
    agent_runs::start_superseding_run(&db, "old", "owner", 1, &new_run).expect("supersede");
    assert!(agent_runs::list_unfinished_runs_for_owner(&db, "owner")
        .unwrap()
        .is_empty());
    let owned = || agent_runs::list_unfinished_runs_for_owner(&db, "new-owner").unwrap();
    assert_eq!(
        owned()[0].origin_assistant_message_id.as_deref(),
        Some("reserved-new")
    );
    let begin = |id| {
        agent_runs::begin_finalizing(
            &db,
            "new",
            "new-owner",
            ActiveStatus::Running,
            0,
            TerminalOutcome::Completed,
            id,
        )
    };
    assert_eq!(
        begin("final-id").unwrap_err().to_string(),
        "AGENT_RUN_ASSISTANT_MESSAGE_ID_MISMATCH"
    );
    assert_eq!(
        run_state(&db, "new"),
        ("running".into(), 0, "new-owner".into())
    );
    assert_eq!(
        owned()[0].origin_assistant_message_id.as_deref(),
        Some("reserved-new")
    );
    begin("reserved-new").expect("begin finalizing");
    let finalizing = owned().pop().expect("finalizing row");
    assert_eq!(
        finalizing.origin_assistant_message_id.as_deref(),
        Some("reserved-new")
    );
    assert_eq!(
        finalizing.finalizing_target_status.as_deref(),
        Some("completed")
    );
}

#[test]
fn recovery_respects_owner_and_finalizing_evidence() {
    let db = current_schema_memory().expect("schema");
    let workspace = temp_workspace();
    seed(&db, &["a", "b", "c", "d", "e", "f"]);
    for (run, session, owner) in [
        ("r1", "a", "dead"),
        ("r2", "b", "live"),
        ("r3", "c", "dead"),
        ("r4", "d", "dead"),
        ("r5", "e", "dead"),
        ("r6", "f", "dead"),
    ] {
        agent_runs::start_run(&db, &start(run, session, owner)).expect("start");
    }
    agent_runs::begin_finalizing(
        &db,
        "r3",
        "dead",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "assistant3",
    )
    .expect("finalizing completed");
    agent_runs::begin_finalizing(
        &db,
        "r4",
        "dead",
        ActiveStatus::Running,
        0,
        TerminalOutcome::UserStop,
        "assistant4",
    )
    .expect("finalizing stop");
    agent_runs::begin_finalizing(
        &db,
        "r5",
        "dead",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "assistant5",
    )
    .expect("finalizing incomplete");
    agent_runs::begin_finalizing(
        &db,
        "r6",
        "dead",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "assistant6",
    )
    .expect("finalizing without evidence");
    let recovered = agent_runs::recover_owner(
        &db,
        &workspace,
        "dead",
        0,
        &[
            FinalizingEvidence {
                run_id: "r3",
                version: 1,
                user_message_complete: true,
                assistant_message_complete: true,
            },
            FinalizingEvidence {
                run_id: "r4",
                version: 1,
                user_message_complete: true,
                assistant_message_complete: false,
            },
            FinalizingEvidence {
                run_id: "r5",
                version: 1,
                user_message_complete: true,
                assistant_message_complete: false,
            },
        ],
    )
    .expect("recover even when one finalizing run lacks evidence");
    assert_eq!(
        recovered,
        [
            RecoveryResult {
                run_id: "r1".into(),
                version: 1,
                outcome: RecoveryOutcome::Interrupted,
            },
            RecoveryResult {
                run_id: "r3".into(),
                version: 2,
                outcome: RecoveryOutcome::Finalized {
                    message_cleanup_incomplete: false,
                    status: "completed".into(),
                },
            },
            RecoveryResult {
                run_id: "r4".into(),
                version: 1,
                outcome: RecoveryOutcome::NeedsStopMessageReplay,
            },
            RecoveryResult {
                run_id: "r5".into(),
                version: 2,
                outcome: RecoveryOutcome::Interrupted,
            },
            RecoveryResult {
                run_id: "r6".into(),
                version: 1,
                outcome: RecoveryOutcome::Skipped {
                    reason: "AGENT_RUN_FINALIZING_EVIDENCE_MISSING",
                },
            },
        ]
    );
    db.with_conn(|conn| {
        for (run, expected) in [
            ("r1", "interrupted"),
            ("r2", "running"),
            ("r3", "completed"),
            ("r4", "finalizing"),
            ("r5", "interrupted"),
            ("r6", "finalizing"),
        ] {
            let status: String = conn.query_row(
                "SELECT status FROM agent_runs WHERE run_id=?1",
                [run],
                |row| row.get(0),
            )?;
            assert_eq!(status, expected);
        }
        Ok(())
    })
    .expect("statuses");

    let stale_evidence = FinalizingEvidence {
        run_id: "r6",
        version: 0,
        user_message_complete: true,
        assistant_message_complete: true,
    };
    let retried = agent_runs::recover_owner(&db, &workspace, "dead", 0, &[stale_evidence])
        .expect("retry with stale evidence");
    assert_eq!(
        retried,
        [
            RecoveryResult {
                run_id: "r4".into(),
                version: 1,
                outcome: RecoveryOutcome::Skipped {
                    reason: "AGENT_RUN_FINALIZING_EVIDENCE_MISSING"
                },
            },
            RecoveryResult {
                run_id: "r6".into(),
                version: 1,
                outcome: RecoveryOutcome::Skipped {
                    reason: "AGENT_RUN_FINALIZING_EVIDENCE_MISSING"
                },
            },
        ]
    );
}

#[test]
fn owner_recovery_respects_lock_and_activity_age() {
    let db = current_schema_memory().expect("schema");
    let workspace = temp_workspace();
    let holder = agent_runs::try_lock_owner(&workspace, "owner").expect("live owner's lock");
    seed(&db, &["old", "recent"]);
    for id in ["old", "recent"] {
        agent_runs::start_run(&db, &start(id, id, "owner")).expect("start");
    }
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET activity_at=datetime('now','-25 hours') WHERE run_id='old'",
            [],
        )?;
        Ok(())
    })
    .expect("age old run");
    assert!(agent_runs::recover_owner(&db, &workspace, "owner", 0, &[])
        .expect("busy owner lock")
        .is_empty());
    assert_eq!(run_state(&db, "old"), ("running".into(), 0, "owner".into()));
    assert_eq!(
        run_state(&db, "recent"),
        ("running".into(), 0, "owner".into())
    );
    drop(holder);

    assert_eq!(
        agent_runs::recover_owner(&db, &workspace, "owner", 86_400, &[])
            .expect("recover only old run"),
        [RecoveryResult {
            run_id: "old".into(),
            version: 1,
            outcome: RecoveryOutcome::Interrupted
        }]
    );
    assert_eq!(
        agent_runs::recover_owner(&db, &workspace, "owner", 0, &[])
            .expect("recover with zero age threshold"),
        [RecoveryResult {
            run_id: "recent".into(),
            version: 1,
            outcome: RecoveryOutcome::Interrupted
        }]
    );
    assert!(agent_runs::try_lock_owner(&workspace, "owner").is_ok());
}

#[test]
fn finalizing_recovery_observes_activity_age_and_uses_supplied_reason() {
    let db = current_schema_memory().expect("schema");
    let workspace = temp_workspace();
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    let age_run = || {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE agent_runs SET activity_at=datetime('now','-25 hours') WHERE run_id='r'",
                [],
            )?;
            Ok(())
        })
        .expect("age run");
    };
    age_run();
    agent_runs::begin_finalizing(
        &db,
        "r",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "assistant",
    )
    .expect("begin finalizing");
    let mut evidence = FinalizingEvidence {
        run_id: "r",
        version: 1,
        user_message_complete: true,
        assistant_message_complete: true,
    };
    let age = 86_400;
    assert!(agent_runs::recover_owner(
        &db,
        &workspace,
        "owner",
        age,
        std::slice::from_ref(&evidence)
    )
    .expect("owner recovery skips recent finalizing")
    .is_empty());
    assert_eq!(
        agent_runs::recover_finalizing(
            &db,
            "owner",
            &evidence,
            InterruptReason::ProfileSwitched,
            Some(age)
        )
        .expect("single recovery skips recent finalizing"),
        RecoveryResult {
            run_id: "r".into(),
            version: 1,
            outcome: RecoveryOutcome::Skipped {
                reason: "AGENT_RUN_ACTIVITY_TOO_RECENT"
            },
        }
    );
    assert_eq!(
        run_state(&db, "r"),
        ("finalizing".into(), 1, "owner".into())
    );
    age_run();
    evidence.assistant_message_complete = false;
    let result = agent_runs::recover_finalizing(
        &db,
        "owner",
        &evidence,
        InterruptReason::ProfileSwitched,
        Some(age),
    )
    .expect("recover old finalizing");
    assert_eq!(
        (result.version, result.outcome),
        (2, RecoveryOutcome::Interrupted)
    );
    let state = agent_runs::get_run_status(&db, "r").unwrap().unwrap();
    assert_eq!(state.status, "interrupted");
    assert_eq!(state.interrupt_reason.as_deref(), Some("profile_switched"));
}

#[test]
fn live_finalizing_recovery_checks_version_and_applies_message_evidence() {
    let db = current_schema_memory().expect("schema");
    let workspace = temp_workspace();
    let _live_lock = agent_runs::try_lock_owner(&workspace, "owner").expect("live owner's lock");
    seed(&db, &["complete", "incomplete", "stop"]);
    for (id, target, assistant_complete, expected_status, expected_version, expected_outcome) in [
        (
            "complete",
            TerminalOutcome::Completed,
            true,
            "completed",
            2,
            RecoveryOutcome::Finalized {
                message_cleanup_incomplete: false,
                status: "completed".into(),
            },
        ),
        (
            "incomplete",
            TerminalOutcome::Completed,
            false,
            "interrupted",
            2,
            RecoveryOutcome::Interrupted,
        ),
        (
            "stop",
            TerminalOutcome::UserStop,
            false,
            "finalizing",
            1,
            RecoveryOutcome::NeedsStopMessageReplay,
        ),
    ] {
        agent_runs::start_run(&db, &start(id, id, "owner")).expect("start");
        agent_runs::begin_finalizing(
            &db,
            id,
            "owner",
            ActiveStatus::Running,
            0,
            target,
            "assistant",
        )
        .expect("begin finalizing");
        let mut evidence = FinalizingEvidence {
            run_id: id,
            version: 0,
            user_message_complete: true,
            assistant_message_complete: assistant_complete,
        };
        assert_eq!(
            agent_runs::recover_finalizing(
                &db,
                "owner",
                &evidence,
                InterruptReason::RendererLost,
                None
            )
            .unwrap_err()
            .to_string(),
            "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
        );
        assert_eq!(run_state(&db, id), ("finalizing".into(), 1, "owner".into()));
        evidence.version = 1;
        assert_eq!(
            agent_runs::recover_finalizing(
                &db,
                "owner",
                &evidence,
                InterruptReason::RendererLost,
                None
            )
            .expect("recover finalizing"),
            RecoveryResult {
                run_id: id.into(),
                version: expected_version,
                outcome: expected_outcome
            }
        );
        let state = agent_runs::get_run_status(&db, id)
            .expect("read")
            .expect("run");
        assert_eq!(state.status, expected_status);
        assert_eq!(state.version, expected_version);
        assert!(state.resumable);
        if expected_status == "interrupted" {
            assert_eq!(state.interrupt_reason.as_deref(), Some("renderer_lost"));
        }
    }
}

const SNAPSHOT_STEP_RESULT: &str = "mp9-unfinished-step-result-marker";
const SNAPSHOT_STEP_ARG: &str = "mp9-unfinished-tool-argument-marker";
const FINISHED_STEP_ARG: &str = "mp9-finished-tool-argument-marker";
const FINISHED_STEP_RESULT: &str = "mp9-finished-step-result-marker";
const SNAPSHOT_BODY_MARKERS: [&str; 7] = [
    "a3-copy-checkpoint-marker",
    "a3-copy-ledger-marker",
    "a3-copy-request-marker",
    "a3-copy-resolution-marker",
    "a3-copy-target-basis-marker",
    SNAPSHOT_STEP_RESULT,
    SNAPSHOT_STEP_ARG,
];
const MASTRA_ASSISTANT_TEXT: &str = "The sample scene was read.";
const MASTRA_TOOL_RESULT: &str = "sample-mastra-tool-result-for-copy-check";

fn persist_snapshot_step(db: &Database, run_id: &str, number: i64, scene_id: &str, result: &str) {
    let step = serde_json::from_value(json!({
        "runId": run_id, "projectId": "p", "chatSessionId": run_id, "turnId": "turn",
        "stepNumber": number, "sdkMessageId": format!("sdk-{run_id}-{number}"),
        "calls": [{
            "toolCallId": format!("call-{number}"), "toolName": "get_scene",
            "args": {"id": scene_id}, "result": result,
            "sourceBasis": [{"sourceKind": "scene", "sourceId": "scene", "version": "1"}]
        }]
    }))
    .expect("step input");
    agent_runs::persist_mastra_step(db, "owner", step).expect("save run step");
}

pub(crate) fn seed_snapshot_contents(path: &Path) -> Database {
    let db = Database::new(path).expect("db");
    db.migrate().expect("migrate");
    seed(&db, &["s", "mastra-active", "mastra-finished"]);
    for (run_id, arg, result) in [
        ("mastra-active", SNAPSHOT_STEP_ARG, SNAPSHOT_STEP_RESULT),
        ("mastra-finished", FINISHED_STEP_ARG, FINISHED_STEP_RESULT),
    ] {
        agent_runs::start_run(
            &db,
            &RunStart {
                route: RunRoute::Mastra,
                mastra_memory_turn: true,
                ..start(run_id, run_id, "owner")
            },
        )
        .expect("start Mastra run");
        persist_snapshot_step(&db, run_id, 1, arg, result);
    }
    agent_runs::finish_run_without_messages(
        &db,
        "mastra-finished",
        "owner",
        0,
        TerminalOutcome::Completed,
    )
    .expect("finish Mastra run");
    crate::mastra_memory::message_write_with_owner(
        &db,
        MessageWriteCommand::Save {
            run_id: Some("mastra-active".into()),
            turn_id: Some("turn".into()),
            messages: vec![MemoryMessageInput {
                id: "active-reply".into(),
                thread_id: "mastra-active".into(),
                role: "assistant".into(),
                created_at: "2026-11-01T00:00:00Z".into(),
                content: json!({
                    "format": 2,
                    "parts": [
                        {"type": "reasoning", "reasoning": "snapshotthought"},
                        {"type": "text", "text": "snapshotreply"}
                    ]
                }),
                is_injected: false,
                previously_stored: false,
                observation_cycles: Default::default(),
                expected_seed_digest: None,
            }],
        },
        Some("owner"),
    )
    .expect("save active reply");
    db.with_conn(|conn| {
        conn.execute_batch(
            r#"INSERT INTO mastra_memory_vectors(index_name,id,vector,message_id)
                   VALUES ('idx','v',x'00','active-reply');
               INSERT INTO mastra_observational_memory(id,scope,thread_id,resource_id,created_at,
                   updated_at,origin_type,generation_count,active_observations,observed_message_ids_json)
                   VALUES ('o','thread','mastra-active','resource','now','now','initial',0,
                           'snapshotreply','["active-reply"]');"#,
        )?;
        assert!(conn
            .prepare("SELECT 1 FROM chat_messages_fts WHERE chat_messages_fts MATCH 'snapshotreply'")?
            .exists([])?);
        Ok(())
    })
    .expect("index, vector and summary for active reply");
    crate::mastra_memory::tests::start_memory_run(&db, "p", "s", "history");
    message_write_with_owner(
        &db,
        MessageWriteCommand::Save {
            run_id: Some("history".into()),
            turn_id: Some("turn".into()),
            messages: vec![MemoryMessageInput {
                id: "mastra-message".into(),
                thread_id: "s".into(),
                role: "assistant".into(),
                created_at: "2026-11-01T00:00:00Z".into(),
                content: json!({
                    "format": 2,
                    "content": MASTRA_ASSISTANT_TEXT,
                    "parts": [
                        {"type": "tool-invocation", "toolInvocation": {
                            "toolCallId": "read-call", "toolName": "get_scene",
                            "args": {"id": "scene"}, "state": "result", "result": MASTRA_TOOL_RESULT
                        }},
                        {"type": "text", "text": MASTRA_ASSISTANT_TEXT}
                    ]
                }),
                is_injected: false,
                previously_stored: false,
                observation_cycles: Default::default(),
                expected_seed_digest: None,
            }],
        },
        Some("owner"),
    )
    .expect("save synthetic Mastra message");
    // 写しの検査では s は記憶の回のない会話として残す。
    db.lock()
        .unwrap()
        .execute("DELETE FROM agent_runs WHERE run_id='history'", [])
        .unwrap();
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("start");
    let ledger = LedgerEntry {
        canonical_args: json!({"body": SNAPSHOT_BODY_MARKERS[1]}),
        ..ledger_entry("tool")
    };
    agent_runs::append_tool_calls(&db, "r", "owner", vec![ledger]).expect("ledger");
    agent_runs::write_checkpoint(
        &db,
        "r",
        "owner",
        2,
        &json!({"body": SNAPSHOT_BODY_MARKERS[0]}),
        "digest",
    )
    .expect("checkpoint");
    agent_runs::open_user_question(
        &db,
        &OpenQuestion {
            interaction_id: "q",
            run_id: "r",
            owner: "owner",
            expected_version: 0,
            execution_id: EXECUTION_ID,
            tool_call_id: "tool",
            args_digest: "digest",
            request: SNAPSHOT_BODY_MARKERS[2],
        },
    )
    .expect("question");
    agent_runs::answer_live(&db, "r", "owner", 1, "q", 0, SNAPSHOT_BODY_MARKERS[3])
        .expect("answer");
    let basis = [target_basis_entry(AnalysisReadBasisRevision::Version(
        SNAPSHOT_BODY_MARKERS[4].into(),
    ))];
    agent_runs::open_approval(
        &db,
        &OpenApproval {
            target_basis: Some(&basis),
            ..approval("a", "r", "owner", 2)
        },
    )
    .expect("approval");
    agent_runs::decide_approval(&db, "r", "owner", 3, "a", 0, ApprovalDecision::Approved)
        .expect("decide approval");
    db
}

pub(crate) fn assert_snapshot_body_bytes(path: &Path, present: bool) {
    let bytes = std::fs::read(path).expect("read snapshot bytes");
    // MP-8 stores the digest even in the live DB. A3 checkpoint bodies are scrubbed on copy.
    assert!(
        !bytes
            .windows(MASTRA_TOOL_RESULT.len())
            .any(|window| window == MASTRA_TOOL_RESULT.as_bytes()),
        "Mastra tool result body found in {}",
        path.display()
    );
    for marker in SNAPSHOT_BODY_MARKERS {
        assert_eq!(
            bytes
                .windows(marker.len())
                .any(|window| window == marker.as_bytes()),
            present,
            "unexpected presence of {marker} in {}",
            path.display()
        );
    }
}

pub(crate) fn assert_scrubbed_snapshot(path: &Path) {
    let conn = Connection::open(path).expect("read copy");
    assert!(!conn
        .prepare("PRAGMA foreign_key_check")
        .expect("foreign keys")
        .exists([])
        .expect("check copied rows"));
    assert!(!conn
        .prepare(
            "SELECT 1 FROM chat_messages WHERE id='active-reply' OR content LIKE '%snapshotreply%'
             UNION ALL SELECT 1 FROM mastra_message_parts WHERE message_id='active-reply'
                  OR parts_json LIKE '%snapshotthought%' OR parts_json LIKE '%snapshotreply%'
             UNION ALL SELECT 1 FROM mastra_memory_vectors WHERE message_id='active-reply'
             UNION ALL SELECT 1 FROM mastra_observational_memory WHERE thread_id='mastra-active'
             UNION ALL SELECT 1 FROM chat_messages_fts WHERE chat_messages_fts MATCH 'snapshotreply'",
        )
        .expect("copied rows")
        .exists([])
        .expect("check active reply"));
    let (text, parts_json): (String, String) = conn
        .query_row(
            "SELECT m.content, p.parts_json FROM chat_messages m
             JOIN mastra_message_parts p ON p.message_id=m.id WHERE m.id='mastra-message'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("read copied Mastra message");
    let content: serde_json::Value = serde_json::from_str(&parts_json).expect("message parts");
    let result_json = serde_json::to_vec(MASTRA_TOOL_RESULT).expect("encode tool result");
    let digest = format!("sha256:{}", hex::encode(Sha256::digest(result_json)));
    assert_eq!(text, MASTRA_ASSISTANT_TEXT);
    assert_eq!(content["parts"][0]["toolInvocation"]["result"], digest);
    assert_eq!(
        content["parts"][0]["toolInvocation"]["args"],
        json!({"id": "scene"})
    );
    let (rows, status, reason, resumable): (i64, String, String, bool) = conn.query_row(
        "SELECT (SELECT COUNT(*) FROM mastra_message_parts WHERE run_id=r.run_id),
                status,not_resumable_reason,resumable FROM agent_runs r WHERE run_id='mastra-active'",
        [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).expect("read copied unfinished run");
    assert_eq!(
        (rows, status.as_str(), reason.as_str(), resumable),
        (0, "interrupted", "restored_from_copy", false)
    );
    let terminal_parts: String = conn.query_row(
        "SELECT parts_json FROM mastra_message_parts WHERE run_id='mastra-finished' AND step_number=1",
        [], |row| row.get(0),
    ).expect("read terminal step");
    let terminal: serde_json::Value = serde_json::from_str(&terminal_parts).expect("terminal JSON");
    for (key, original) in [
        ("args", json!({"id": FINISHED_STEP_ARG})),
        ("result", json!(FINISHED_STEP_RESULT)),
    ] {
        let hash = Sha256::digest(serde_json::to_vec(&original).expect("encode original JSON"));
        assert_eq!(
            terminal["parts"][0]["toolInvocation"][key],
            format!("sha256:{}", hex::encode(hash))
        );
    }
    assert_eq!(content["parts"][1]["text"], MASTRA_ASSISTANT_TEXT);
    let row: (String, Option<String>, i64, Option<String>, bool) = conn
        .query_row(
            "SELECT status,interrupt_reason,resumable,not_resumable_reason,
                checkpoint IS NULL AND checkpoint_step=0 AND checkpoint_digest IS NULL
                    AND tool_call_ledger='[]'
           FROM agent_runs WHERE run_id='r'",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .expect("run");
    assert_eq!(
        row,
        (
            "interrupted".into(),
            Some("copied_snapshot".into()),
            0,
            Some("restored_from_copy".into()),
            true,
        )
    );
    for id in ["q", "a"] {
        let interaction: (String, String, Option<String>) = conn
            .query_row(
                "SELECT request,resolution,target_basis FROM agent_run_interactions WHERE interaction_id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("interaction");
        assert_eq!(interaction, (String::new(), String::new(), None));
    }
    assert_snapshot_body_bytes(path, false);
}

#[test]
fn snapshot_scrub_empties_content_and_interrupts_nonterminal() {
    let dir = temp_workspace();
    let path = dir.join("copy.db");
    drop(seed_snapshot_contents(&path));
    assert_snapshot_body_bytes(&path, true);
    agent_runs::scrub_snapshot_copy(&path).expect("scrub isolated copy");
    assert_scrubbed_snapshot(&path);

    let scrubbed = std::fs::read(&path).expect("first scrub bytes");
    agent_runs::scrub_snapshot_copy(&path).expect("repeat scrub");
    assert!(
        std::fs::read(&path).expect("repeat scrub bytes") == scrubbed,
        "repeat scrub rewrote the SQLite image"
    );
    std::fs::remove_dir_all(dir).expect("clean snapshot fixture");
}

#[test]
fn snapshot_scrub_skips_vacuum_without_agent_run_changes() {
    let dir = temp_workspace();
    let old = dir.join("old.db");
    Connection::open(&old)
        .expect("old db")
        .execute_batch("CREATE TABLE legacy (body TEXT); INSERT INTO legacy VALUES ('keep');")
        .expect("old schema");
    let empty = dir.join("empty.db");
    Database::new(&empty)
        .expect("empty db")
        .migrate()
        .expect("migrate");

    for path in [old, empty] {
        let before = std::fs::read(&path).expect("read before scrub");
        agent_runs::scrub_snapshot_copy(&path).expect("scrub without changes");
        assert!(
            std::fs::read(&path).expect("read after scrub") == before,
            "scrub with no changed rows rewrote {}",
            path.display()
        );
    }
    std::fs::remove_dir_all(dir).expect("clean snapshot fixtures");
}

#[test]
fn snapshot_scrub_preserves_pre_mp9_message_parts() {
    let dir = temp_workspace();
    let copy = dir.join("pre-mp9.db");
    let db = Database::new(&copy).expect("legacy fixture");
    db.migrate().expect("create fixture");
    seed(&db, &["s"]);
    agent_runs::start_run(&db, &start("r", "s", "owner")).expect("legacy run");
    db.with_conn(|conn| {
        Ok(conn.execute_batch(
            r#"DROP TABLE mastra_message_parts;
         CREATE TABLE mastra_message_parts (
            message_id TEXT PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
            parts_json TEXT NOT NULL CHECK(json_valid(parts_json))
         );
         INSERT INTO chat_messages(id,session_id,role,content) VALUES ('m','s','assistant','saved');
         INSERT INTO mastra_message_parts VALUES ('m','{"format":2,"parts":[]}');
         PRAGMA user_version=50;"#,
        )?)
    })
    .expect("install pre-MP-9 table shape");
    drop(db);
    agent_runs::scrub_snapshot_copy(&copy).expect("scrub older image before migration");
    let conn = Connection::open(&copy).expect("reopen older image");
    let history: String = conn
        .query_row(
            "SELECT parts_json FROM mastra_message_parts WHERE message_id='m'",
            [],
            |r| r.get(0),
        )
        .expect("message retained");
    assert_eq!(history, r#"{"format":2,"parts":[]}"#);
    let resumable: bool = conn
        .query_row(
            "SELECT resumable FROM agent_runs WHERE run_id='r'",
            [],
            |r| r.get(0),
        )
        .expect("scrubbed older run");
    assert!(!resumable);
    drop(conn);
    std::fs::remove_dir_all(dir).expect("clean pre-MP-9 fixture");
}

#[test]
fn agent_runs_backup_scrubs_copy() {
    let dir = temp_workspace();
    let live = dir.join("live.db");
    let db = seed_snapshot_contents(&live);
    db.with_conn(|conn| {
        Ok(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0")?)
    })
    .expect("seal preceding writes");
    let body = "mp9-committed-only-in-wal";
    persist_snapshot_step(&db, "mastra-active", 2, SNAPSHOT_STEP_ARG, body);
    db.with_conn(|conn| {
        Ok(conn.execute(
            "INSERT INTO app_settings(key,value) VALUES ('copy-wal-witness','keep')",
            [],
        )?)
    })
    .expect("write user setting to WAL");
    let has_body = |path: &Path| {
        std::fs::read(path)
            .expect("read SQLite file")
            .windows(body.len())
            .any(|bytes| bytes == body.as_bytes())
    };
    assert!(!has_body(&live));
    assert!(has_body(&dir.join("live.db-wal")));

    let gzip = dir.join("backup.db.gz");
    db.backup_to(&gzip).expect("compressed backup");
    let backup = dir.join("unpacked.db");
    crate::gunzip_file(&gzip, &backup).expect("read compressed backup");
    assert_scrubbed_snapshot(&backup);
    assert!(!has_body(&backup));
    let saved: String = Connection::open(&backup)
        .expect("copy")
        .query_row(
            "SELECT value FROM app_settings WHERE key='copy-wal-witness'",
            [],
            |row| row.get(0),
        )
        .expect("ordinary WAL-backed data survives backup");
    assert_eq!(saved, "keep");
    assert_eq!(run_state(&db, "r").0, "running");
    let live_step: String = db.with_conn(|conn| Ok(conn.query_row(
        "SELECT json_extract(parts_json,'$.parts[0].toolInvocation.result') FROM mastra_message_parts
          WHERE run_id='mastra-active' AND step_number=2", [], |row| row.get(0),
    )?)).expect("original step");
    assert_eq!(live_step, body);
    drop(db);
    std::fs::remove_dir_all(dir).expect("clean backup fixture");
}

#[test]
fn agent_runs_backup_removes_copy_on_scrub_failure() {
    let dir = temp_workspace();
    let path = dir.join("live.db");
    let db = seed_snapshot_contents(&path);
    db.with_conn(|conn| Ok(conn.execute_batch("DROP TABLE agent_run_interactions")?))
        .expect("break scrub schema");
    let backup = dir.join("backup.db");
    let error = db.backup_to(&backup).expect_err("scrub must fail");
    assert!(
        error.to_string().contains("agent_run_interactions"),
        "{error:#}"
    );
    assert!(!backup.exists());
    assert!(!dir.join("backup.db.sqlite.tmp").exists());
    drop(db);
    std::fs::remove_dir_all(dir).expect("clean failed backup fixture");
}

#[test]
fn owner_lock_blocks_second_holder_and_releases_on_drop() {
    let dir = temp_workspace();
    let first = agent_runs::try_lock_owner(&dir, "owner-1").expect("first lock");
    assert!(agent_runs::try_lock_owner(&dir, "owner-1").is_err());
    assert!(!agent_runs::owner_lock_is_available(&dir, "owner-1").expect("probe live"));
    drop(first);
    assert!(agent_runs::owner_lock_is_available(&dir, "owner-1").expect("probe dead"));
    assert!(agent_runs::try_lock_owner(&dir, "owner-1").is_ok());
    assert!(agent_runs::try_lock_owner(Path::new("."), "../escape").is_err());
}

#[test]
fn schema_50_upgrades_49_and_installs_write_clock_triggers() {
    let db = current_schema_memory().expect("current schema");
    seed(&db, &["s"]);
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO chat_messages(id,session_id,role,content) VALUES ('m','s','assistant','history');
             INSERT INTO mastra_message_parts(message_id,parts_json) VALUES ('m','[]');
             DROP TABLE agent_run_interactions;
             DROP TABLE agent_runs;
             DROP INDEX idx_chat_sessions_step_scope;
             PRAGMA user_version = 49;",
        )?;
        Ok(())
    })
    .expect("prepare schema 49");
    db.migrate().expect("upgrade schema 49");
    db.with_conn(|conn| {
        let version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        assert_eq!(version, grimodex_core::SCHEMA_VERSION);
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        let history: String = conn.query_row(
            "SELECT parts_json FROM mastra_message_parts WHERE message_id='m'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(history, "[]");
        for table in ["agent_runs", "agent_run_interactions"] {
            let triggers: i64 = conn.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='trigger' AND tbl_name=?1
                   AND name LIKE 'grimodex_clock_%'",
                [table],
                |row| row.get(0),
            )?;
            assert_eq!(
                triggers, 3,
                "{table} needs insert/update/delete write clocks"
            );
        }
        Ok(())
    })
    .expect("verify migration");
}

#[test]
fn schema_checkpoint_requires_agent_run_lookup_indexes() {
    use grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants;

    let db = current_schema_memory().expect("schema");
    db.with_conn(|conn| {
        for index in [
            "idx_agent_runs_chat_session_id",
            "idx_agent_runs_project_id",
            "idx_agent_run_interactions_run_id",
        ] {
            conn.execute_batch(&format!("SAVEPOINT missing_index; DROP INDEX {index};"))?;
            assert!(
                !has_current_schema_checkpoint_invariants(conn)?,
                "expected missing index {index} to invalidate the checkpoint"
            );
            conn.execute_batch("ROLLBACK TO missing_index; RELEASE missing_index;")?;
        }
        assert!(has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
    .expect("verify AgentRun lookup index invariants");
}
