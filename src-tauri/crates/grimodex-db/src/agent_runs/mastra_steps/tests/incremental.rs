mod cleanup;
mod message_admission;
mod steps;

use super::*;
use crate::agent_runs as runs;
use crate::agent_runs_schema_tests::temp_workspace;
use crate::mastra_memory::{
    message_write, MemoryMessageInput, MemoryMessagePatch, MessageWriteCommand,
};

fn item() -> Value {
    json!({"entryId":"entry","entryVersion":3,"released":false,
        "appliedPhases":[{"phaseId":"phase","phaseVersion":4}]})
}

fn initial() -> Value {
    json!({"format":"mastra-resume-1","origin":{
        "request":"private-request","activeSceneId":"private-active","effectiveSceneId":"private-effective",
        "language":"ja","limits":{"tokenBudget":20000,"maxToolCalls":12,"maxUserQuestions":8},
        "injectedItems":[item()]}})
}

fn run() -> RunStart<'static> {
    RunStart {
        origin_assistant_message_id: Some("sdk-assistant"),
        ..run_start("m", "s", RunRoute::Mastra, true)
    }
}

fn begin(db: &Database, input: &Value) -> Result<runs::RunState> {
    runs::start_run_with_checkpoint(db, &run(), input, "input-digest")
}

fn started() -> Database {
    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    begin(&db, &initial()).unwrap();
    db
}

fn checkpoint(db: &Database) -> Value {
    let raw: String = scalar(db, "SELECT checkpoint FROM agent_runs WHERE run_id='m'");
    let value: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(
        scalar::<String>(
            db,
            "SELECT checkpoint_digest FROM agent_runs WHERE run_id='m'"
        ),
        digest_value(&value)
    );
    assert_eq!(
        value["lastStep"],
        scalar::<i64>(
            db,
            "SELECT checkpoint_step FROM agent_runs WHERE run_id='m'"
        )
    );
    value
}

fn changes(db: &Database) -> i64 {
    scalar(db, "SELECT total_changes()")
}

fn execute(db: &Database, sql: &str) {
    db.with_conn(|c| Ok(c.execute_batch(sql)?)).unwrap();
}

fn rejected<T: std::fmt::Debug>(result: Result<T>, error: &str) {
    assert_eq!(result.unwrap_err().to_string(), error);
}

#[test]
fn 起点は段ゼロで一度だけ書き今の形の一括保存でも保つ() {
    let db = started();
    let mut expected = initial();
    expected["turnId"] = json!("turn");
    expected["lastStep"] = json!(0);
    assert_eq!(checkpoint(&db), expected);
    assert!(!runs::get_run_status(&db, "m").unwrap().unwrap().resumable);
    assert!(begin(&db, &initial()).is_err());
    persist_mastra_step(&db, "owner", step(1)).unwrap();
    expected["lastStep"] = json!(1);
    assert_eq!(checkpoint(&db), expected);
    assert!(write_checkpoint(&db, "m", "owner", 2, &json!({}), "digest").is_err());
    runs::interrupt_run(
        &db,
        "m",
        "owner",
        ActiveStatus::Running,
        0,
        runs::InterruptReason::AppShutdown,
    )
    .unwrap();
    assert!(runs::read_resume_state(&db, "m", Some("owner"))
        .unwrap()
        .checkpoint
        .is_none());
}

#[test]
fn 今の形の開始は保ち新しい起点は旗付きのマストラだけに限る() {
    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    for (route, memory) in [
        (RunRoute::Mastra, false),
        (RunRoute::Legacy, false),
        (RunRoute::Legacy, true),
    ] {
        let input = run_start("m", "s", route, memory);
        rejected(
            runs::start_run_with_checkpoint(&db, &input, &initial(), "digest"),
            "AGENT_RUN_CHECKPOINT_INVALID",
        );
        assert!(runs::get_run_status(&db, "m").unwrap().is_none());
    }
    let ordinary = json!({"v":1,"route":"legacy"});
    let input = run_start("m", "s", RunRoute::Legacy, false);
    runs::start_run_with_checkpoint(&db, &input, &ordinary, "digest").unwrap();
    assert_eq!(
        scalar::<i64>(&db, "SELECT checkpoint_step FROM agent_runs"),
        1
    );
    assert_eq!(
        scalar::<String>(&db, "SELECT checkpoint FROM agent_runs"),
        ordinary.to_string()
    );
}

fn save_owned(db: &Database, id: &str, role: &str) -> Result<Value> {
    save_row(db, id, role, "m")
}

fn save_row(db: &Database, id: &str, role: &str, run: &str) -> Result<Value> {
    crate::mastra_memory::message_write_with_owner(
        db,
        MessageWriteCommand::Save {
            run_id: Some(run.into()),
            turn_id: Some("turn".into()),
            messages: vec![MemoryMessageInput {
                id: id.into(),
                thread_id: "s".into(),
                role: role.into(),
                created_at: "2026-11-29T00:00:00Z".into(),
                content: json!({"format":2,"parts":[{"type":"text","text":"ordinary"}]}),
                is_injected: false,
                previously_stored: false,
                observation_cycles: Default::default(),
                expected_seed_digest: None,
            }],
        },
        Some("owner"),
    )
}

#[test]
fn 旗が閉じたマストラの実行中は記憶の新規行の番号を控えない() {
    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    start(&db, "m", "s", RunRoute::Mastra, false);
    assert_eq!(
        save_owned(&db, "copy", "user").unwrap()["refusedNewMessages"],
        1
    );
    assert!(!scalar::<bool>(
        &db,
        "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE id='copy' AND session_id='s')"
    ));
    assert!(scalar::<bool>(
        &db,
        "SELECT checkpoint IS NULL FROM agent_runs WHERE run_id='m' AND status='running'"
    ));
}

#[test]
fn processを落としても記憶の新規行だけに同じ取引で番号が残る() {
    let dir = temp_workspace();
    let path = dir.join("grimodex.db");
    let db = Database::new(&path).unwrap();
    db.migrate().unwrap();
    seed_sessions(&db);
    start_run(&db, &run()).unwrap();
    execute(
        &db,
        "UPDATE agent_runs SET activity_at='2026-11-29 00:00:00';
         INSERT INTO chat_messages(id,session_id,role,content) VALUES
           ('screen','s','user','old'),('patch','s','assistant','old');",
    );
    save_owned(&db, "screen", "user").unwrap();
    message_write(
        &db,
        MessageWriteCommand::Update {
            messages: vec![MemoryMessagePatch {
                id: "patch".into(),
                content: Some(json!({"format":2,"parts":[]})),
                observation_cycles: Default::default(),
                expected_seed_digest: None,
            }],
        },
    )
    .unwrap();
    save_owned(&db, "ignored", "other").unwrap();
    assert!(scalar::<bool>(
        &db,
        "SELECT checkpoint IS NULL FROM agent_runs"
    ));
    save_owned(&db, "copy", "user").unwrap();
    drop(db);
    let db = Database::new(&path).unwrap();
    assert!(scalar::<bool>(
        &db,
        "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE id='copy')"
    ));
    assert_eq!(
        checkpoint(&db),
        json!({"turnId":"turn","lastStep":0,"writtenMessageIds":["copy"]})
    );
    save_owned(&db, "copy", "user").unwrap();
    save_owned(&db, "reply", "assistant").unwrap();
    assert_eq!(
        scalar::<String>(&db, "SELECT activity_at FROM agent_runs"),
        "2026-11-29 00:00:00"
    );
    persist_mastra_step(&db, "owner", step(1)).unwrap();
    let expected = json!({"turnId":"turn","lastStep":1,"writtenMessageIds":["copy","reply"]});
    assert_eq!(checkpoint(&db), expected);
    runs::interrupt_run(
        &db,
        "m",
        "owner",
        ActiveStatus::Running,
        0,
        runs::InterruptReason::AppShutdown,
    )
    .unwrap();
    assert_eq!(
        save_owned(&db, "later", "assistant").unwrap()["refusedNewMessages"],
        1
    );
    assert_eq!(checkpoint(&db), expected);
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn 記憶の書込みの道は閉じた一覧だけ() {
    let source = include_str!("../../../mastra_memory.rs")
        .split("#[cfg(test)]")
        .next()
        .unwrap()
        .to_ascii_lowercase();
    let sql = source.split_whitespace().collect::<Vec<_>>().join(" ");
    // INSERT OR ... と REPLACE でも同じ書き込み先を数える。
    assert_eq!(sql.matches("into chat_messages").count(), 1);
    assert_eq!(sql.matches("into mastra_message_parts").count(), 3);
}
