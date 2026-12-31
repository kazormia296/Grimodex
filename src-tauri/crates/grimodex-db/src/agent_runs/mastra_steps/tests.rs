use super::*;
use crate::agent_runs::{
    begin_finalizing, finish_finalizing, finish_run_without_messages, start_run, write_checkpoint,
    ActiveStatus, RunRoute, RunStart, TerminalOutcome,
};
use crate::test_support::current_schema_memory;

fn fixture() -> Database {
    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    start(&db, "m", "s", RunRoute::Mastra, true);
    db
}

fn seed_sessions(db: &Database) {
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id) VALUES ('p'), ('q');
             INSERT INTO chat_sessions(id,project_id)
               VALUES ('s','p'),('other','p'),('l-only','p'),('legacy','p'),('foreign','q'),('Nir1-LOCAL-secret','p');",
        )?;
        Ok(())
    })
    .unwrap();
}

fn start(db: &Database, id: &str, session: &str, route: RunRoute, mastra_memory_turn: bool) {
    start_run(db, &run_start(id, session, route, mastra_memory_turn)).unwrap();
}

fn run_start<'a>(
    id: &'a str,
    session: &'a str,
    route: RunRoute,
    mastra_memory_turn: bool,
) -> RunStart<'a> {
    RunStart {
        run_id: id,
        project_id: "p",
        chat_session_id: session,
        turn_id: "turn",
        route,
        mastra_memory_turn,
        origin_user_message_id: "origin-user",
        origin_assistant_message_id: None,
        model_provider_id: "provider",
        model_id: "model",
        endpoint_hash: "hash",
        execution_owner: "owner",
    }
}

fn step(n: i64) -> MastraStepWrite {
    serde_json::from_value(json!({
        "runId":"m", "projectId":"p", "chatSessionId":"s", "turnId":"turn",
        "stepNumber":n, "sdkMessageId":"sdk-assistant",
        "calls":[
            {"toolCallId":format!("read-{n}"), "toolName":"read_scene",
             "args":{"id":"scene1","chapter":2},
             "result":{"text":"only-until-terminal"},
             "sourceBasis":[{"sourceKind":"scene","sourceId":"scene1","version":"3"}]},
            {"toolCallId":format!("lookup-{n}"), "toolName":"write_scene",
             "args":{"body":"private write input","result":{"nested":"raw"}},"result":null}
        ]
    }))
    .unwrap()
}

fn scope(step: &MastraStepWrite) -> MastraStepRead {
    MastraStepRead {
        run_id: step.run_id.clone(),
        project_id: step.project_id.clone(),
        chat_session_id: step.chat_session_id.clone(),
        turn_id: step.turn_id.clone(),
        step_number: step.step_number,
    }
}

fn scalar<T: rusqlite::types::FromSql>(db: &Database, query: &str) -> T {
    db.with_conn(|conn| Ok(conn.query_row(query, [], |r| r.get(0))?))
        .unwrap()
}

mod claim;
mod incremental;

#[test]
fn interrupted_mastra_step_exposes_only_run_origin_even_if_checkpoint_is_corrupt() {
    use crate::agent_runs::{interrupt_run, read_resume_state, InterruptReason};

    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    let run = RunStart {
        origin_assistant_message_id: Some("origin-assistant"),
        ..run_start("m", "s", RunRoute::Mastra, true)
    };
    start_run(&db, &run).unwrap();
    persist_mastra_step(&db, "owner", step(1)).unwrap();
    assert!(read_resume_state(&db, "m", Some("other")).is_err());
    interrupt_run(
        &db,
        "m",
        "owner",
        ActiveStatus::Running,
        0,
        InterruptReason::AppShutdown,
    )
    .unwrap();
    let read =
        || serde_json::to_value(read_resume_state(&db, "m", Some("other")).unwrap()).unwrap();
    let expected = json!({
        "runId":"m", "version":1, "status":"interrupted", "ownedByCaller":false,
        "checkpointStep":1, "checkpointDigest":null, "checkpoint":null, "ledger":[],
        "originOnly":{
            "route":"mastra", "projectId":"p", "chatSessionId":"s", "turnId":"turn",
            "originUserMessageId":"origin-user", "originAssistantMessageId":"origin-assistant"
        }
    });
    assert_eq!(read(), expected);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE agent_runs SET checkpoint='broken',tool_call_ledger='[{}]' WHERE run_id='m'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert_eq!(read(), expected);
}

#[test]
fn batch_round_trip_matches_wire_order_and_advances_only_once() {
    let db = fixture();
    let first = step(1);
    assert!(read_mastra_step(&db, "owner", scope(&first))
        .unwrap()
        .is_none());
    let receipt = persist_mastra_step(&db, "owner", first.clone()).unwrap();
    assert_eq!(
        serde_json::to_value(receipt).unwrap(),
        json!({"runId":"m","stepNumber":1,"sdkMessageId":"sdk-assistant"})
    );
    let back = read_mastra_step(&db, "owner", scope(&first))
        .unwrap()
        .unwrap();
    assert_eq!(back, first);
    assert_eq!(
        serde_json::to_string(&back.calls[0].args).unwrap(),
        r#"{"id":"scene1","chapter":2}"#
    );
    let changes: i64 = scalar(&db, "SELECT total_changes()");
    persist_mastra_step(&db, "owner", first.clone()).unwrap();
    assert_eq!(scalar::<i64>(&db, "SELECT total_changes()"), changes);
    let checkpoint = scalar::<String>(&db, "SELECT checkpoint FROM agent_runs WHERE run_id='m'");
    assert_eq!(
        serde_json::from_str::<Value>(&checkpoint).unwrap(),
        json!({"turnId":"turn","lastStep":1})
    );
    assert_eq!(
        scalar::<i64>(&db, "SELECT resumable FROM agent_runs WHERE run_id='m'"),
        0
    );
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT count(*) FROM mastra_message_parts p JOIN chat_messages m ON m.id=p.message_id"
        ),
        0
    );

    let mut conflict = first.clone();
    conflict.calls[0].result = json!("other text");
    assert!(persist_mastra_step(&db, "owner", conflict).is_err());
    let mut conflict = first.clone();
    conflict.sdk_message_id = "another-assistant".into();
    assert!(persist_mastra_step(&db, "owner", conflict).is_err());
    assert!(persist_mastra_step(&db, "owner", step(3)).is_err());
    assert!(
        write_checkpoint(&db, "m", "owner", 2, &json!({"body":"unrelated"}), "digest").is_err()
    );

    let second = step(2);
    persist_mastra_step(&db, "owner", second.clone()).unwrap();
    assert_eq!(
        read_mastra_step(&db, "owner", scope(&second)).unwrap(),
        Some(second)
    );
    assert!(persist_mastra_step(&db, "owner", first.clone()).is_err());
    assert_eq!(
        read_mastra_step(&db, "owner", scope(&first)).unwrap(),
        Some(first)
    );
}

#[test]
fn both_verbs_require_live_m_admission_and_writes_reject_foreign_message_ids() {
    let db = fixture();
    start(&db, "other-run", "other", RunRoute::Mastra, true);
    start(&db, "l", "l-only", RunRoute::Mastra, false);
    start(&db, "legacy", "legacy", RunRoute::Legacy, false);
    start(&db, "hidden", "Nir1-LOCAL-secret", RunRoute::Mastra, true);
    let first = step(1);
    for (key, value) in [
        ("runId", "unknown"),
        ("projectId", "q"),
        ("chatSessionId", "foreign"),
        ("turnId", "other-turn"),
    ] {
        let mut wire = serde_json::to_value(&first).unwrap();
        wire[key] = json!(value);
        let wrong: MastraStepWrite = serde_json::from_value(wire).unwrap();
        assert!(read_mastra_step(&db, "owner", scope(&wrong)).is_err());
        assert!(persist_mastra_step(&db, "owner", wrong).is_err());
    }
    for (run, session) in [
        ("l", "l-only"),
        ("legacy", "legacy"),
        ("hidden", "Nir1-LOCAL-secret"),
    ] {
        let mut wrong = first.clone();
        wrong.run_id = run.into();
        wrong.chat_session_id = session.into();
        assert!(read_mastra_step(&db, "owner", scope(&wrong)).is_err());
        assert!(persist_mastra_step(&db, "owner", wrong).is_err());
    }
    assert!(read_mastra_step(&db, "other-owner", scope(&first)).is_err());
    assert!(persist_mastra_step(&db, "other-owner", first.clone()).is_err());
    db.with_conn(|c| {
        c.execute_batch(
            "INSERT INTO chat_messages(id,session_id,role,content) VALUES
               ('earlier','s','assistant','earlier'),('other-message','other','assistant','other');",
        )?;
        Ok(())
    }).unwrap();
    for sdk_id in ["earlier", "other-message", "origin-user", " "] {
        let mut conflict = first.clone();
        conflict.sdk_message_id = sdk_id.into();
        assert!(persist_mastra_step(&db, "owner", conflict).is_err());
    }
    persist_mastra_step(&db, "owner", first.clone()).unwrap();
    for (session, role, allowed) in [
        ("foreign", "assistant", false),
        ("s", "user", false),
        ("s", "assistant", true),
    ] {
        use crate::mastra_memory::{
            message_write_with_owner, MemoryMessageInput, MessageWriteCommand,
        };
        let saved = message_write_with_owner(
            &db,
            MessageWriteCommand::Save {
                run_id: Some(first.run_id.clone()),
                turn_id: Some(first.turn_id.clone()),
                messages: vec![MemoryMessageInput {
                    id: first.sdk_message_id.clone(),
                    thread_id: session.into(),
                    role: role.into(),
                    created_at: "2026-11-29T00:00:00Z".into(),
                    content: json!({"format":2,"parts":[]}),
                    is_injected: false,
                    previously_stored: false,
                    observation_cycles: Default::default(),
                    expected_seed_digest: None,
                }],
            },
            Some("owner"),
        );
        assert_eq!(saved.is_ok(), allowed);
        if allowed {
            assert_eq!(saved.unwrap()["messages"][0]["id"], first.sdk_message_id);
        }
    }
    let mut other = first;
    other.run_id = "other-run".into();
    other.chat_session_id = "other".into();
    assert!(persist_mastra_step(&db, "owner", other).is_err());
}

#[test]
fn persistence_and_each_terminal_path_are_atomic() {
    let db = fixture();
    let first = step(1);
    db.with_conn(|c| {
        c.execute_batch(
            "CREATE TRIGGER fail_checkpoint BEFORE UPDATE OF checkpoint ON agent_runs
                        BEGIN SELECT RAISE(ABORT,'fixture'); END;",
        )?;
        Ok(())
    })
    .unwrap();
    assert!(persist_mastra_step(&db, "owner", first.clone()).is_err());
    assert_eq!(
        scalar::<i64>(&db, "SELECT count(*) FROM mastra_message_parts"),
        0
    );
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT checkpoint_step FROM agent_runs WHERE run_id='m'"
        ),
        0
    );
    db.with_conn(|c| Ok(c.execute_batch("DROP TRIGGER fail_checkpoint")?))
        .unwrap();
    start(&db, "other-run", "other", RunRoute::Mastra, true);
    let mut other = first.clone();
    other.run_id = "other-run".into();
    other.chat_session_id = "other".into();
    other.sdk_message_id = "other-sdk".into();
    persist_mastra_step(&db, "owner", other.clone()).unwrap();
    persist_mastra_step(&db, "owner", first.clone()).unwrap();
    persist_mastra_step(&db, "owner", step(2)).unwrap();
    db.with_conn(|c| {
        Ok(c.execute_batch(
            "CREATE TRIGGER fail_digest BEFORE UPDATE OF parts_json ON mastra_message_parts
           WHEN NEW.step_number=2 BEGIN SELECT RAISE(ABORT,'fixture'); END;",
        )?)
    })
    .unwrap();
    assert!(finish_run_without_messages(&db, "m", "owner", 0, TerminalOutcome::UserStop).is_err());
    assert_eq!(
        read_mastra_step(&db, "owner", scope(&first)).unwrap(),
        Some(first.clone())
    );
    assert_eq!(
        scalar::<i64>(
            &db,
            "SELECT checkpoint_step FROM agent_runs WHERE run_id='m'"
        ),
        2
    );
    db.with_conn(|c| Ok(c.execute_batch("DROP TRIGGER fail_digest")?))
        .unwrap();
    finish_run_without_messages(&db, "m", "owner", 0, TerminalOutcome::UserStop).unwrap();
    assert!(persist_mastra_step(&db, "owner", first.clone()).is_err());
    assert!(read_mastra_step(&db, "owner", scope(&first)).is_err());
    assert_eq!(
        read_mastra_step(&db, "owner", scope(&other)).unwrap(),
        Some(other)
    );
    begin_finalizing(
        &db,
        "other-run",
        "owner",
        ActiveStatus::Running,
        0,
        TerminalOutcome::Completed,
        "final-assistant",
    )
    .unwrap();
    finish_finalizing(&db, "other-run", "owner", 1).unwrap();
    let rows: Vec<String> = db
        .with_conn(|c| {
            let mut stmt =
                c.prepare("SELECT parts_json FROM mastra_message_parts WHERE run_id IS NOT NULL")?;
            let rows = stmt
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            Ok(rows)
        })
        .unwrap();
    assert_eq!(rows.len(), 3);
    for row in rows {
        assert!(!row.contains("only-until-terminal"));
        assert!(!row.contains("private write input"));
        let content: Value = serde_json::from_str(&row).unwrap();
        let tool = &content["parts"][0]["toolInvocation"];
        assert_eq!(
            tool["result"],
            "sha256:21fb5c58e11979d09a6f83e67bb9cf5bf33f0b8073f49d283521f69feef97573"
        );
        assert_eq!(tool["sourceBasis"][0]["version"], "3");
        let write = &content["parts"][1]["toolInvocation"];
        assert_eq!(
            write["args"],
            "sha256:62dda8e9da10435bbce05089ff0758dba36677dbbf561f7cb15a12566ccf9f7b"
        );
        assert_eq!(
            write["result"],
            "sha256:74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b"
        );
    }
    assert_eq!(scalar::<i64>(&db,"SELECT count(*) FROM agent_runs WHERE checkpoint IS NOT NULL OR checkpoint_digest IS NOT NULL OR checkpoint_step<>0"),0);
}

#[test]
fn normal_sdk_history_digests_a_failed_tool_output_without_rewriting_its_inputs() {
    use crate::mastra_memory::{message_write_with_owner, MemoryMessageInput, MessageWriteCommand};
    let db = fixture();
    let args = json!({
        "errorText":"author text",
        "example":{"type":"tool-invocation","toolInvocation":{"state":"output-error","errorText":"fiction"}}
    });
    let content = json!({"format":2,
        "metadata":{"errorText":"message metadata"},
        "parts":[
            {"type":"tool-invocation", "toolInvocation":{
                "state":"output-error","toolCallId":"failed", "toolName":"read_scene",
                "args":args,"errorText":"scene unavailable"}},
            {"type":"text","text":"done","errorText":"ordinary field"}
        ]
    });
    message_write_with_owner(
        &db,
        MessageWriteCommand::Save {
            run_id: Some("m".into()),
            turn_id: Some("turn".into()),
            messages: vec![MemoryMessageInput {
                id: "ordinary".into(),
                thread_id: "s".into(),
                role: "assistant".into(),
                created_at: "2026-11-29T00:00:00Z".into(),
                content,
                is_injected: false,
                previously_stored: false,
                observation_cycles: Default::default(),
                expected_seed_digest: None,
            }],
        },
        Some("owner"),
    )
    .unwrap();
    let raw: String = scalar(
        &db,
        "SELECT parts_json FROM mastra_message_parts WHERE message_id='ordinary'",
    );
    assert!(!raw.contains("scene unavailable"));
    let saved: Value = serde_json::from_str(&raw).unwrap();
    let tool = &saved["parts"][0]["toolInvocation"];
    assert_eq!(
        tool["errorText"],
        "sha256:28e7dda6d3e8a85215032f36de1e8d08094d40d444713fff15fdc523c523d35f"
    );
    assert_eq!(tool["args"], args);
    assert_eq!(saved["metadata"]["errorText"], "message metadata");
    assert_eq!(saved["parts"][1]["errorText"], "ordinary field");
}
