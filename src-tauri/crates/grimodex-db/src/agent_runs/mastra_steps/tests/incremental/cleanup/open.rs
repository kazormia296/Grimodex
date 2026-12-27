use super::*;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tracing::span::{Attributes, Id, Record};

type Open = fn(&Database) -> Result<()>;
const OPENERS: [Open; 2] = [
    Database::recover_open_time_state_without_schema_ddl,
    Database::migrate,
];

#[derive(Clone, Default)]
struct Warnings(Arc<Mutex<Vec<String>>>);

impl tracing::Subscriber for Warnings {
    fn enabled(&self, meta: &tracing::Metadata<'_>) -> bool {
        *meta.level() == tracing::Level::WARN
    }
    fn new_span(&self, _: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }
    fn record(&self, _: &Id, _: &Record<'_>) {}
    fn record_follows_from(&self, _: &Id, _: &Id) {}
    fn enter(&self, _: &Id) {}
    fn exit(&self, _: &Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        let mut line = String::new();
        event.record(
            &mut |field: &tracing::field::Field, value: &dyn std::fmt::Debug| {
                line.push_str(&format!("{}={value:?} ", field.name()));
            },
        );
        self.0.lock().unwrap().push(line);
    }
}

fn open_with_warning(db: &Database, open: Open, reason: &str) {
    let warnings = Warnings::default();
    tracing::subscriber::with_default(warnings.clone(), || open(db)).unwrap();
    let lines = warnings.0.lock().unwrap();
    assert!(lines.iter().all(|line| !line.contains("private")));
    assert!(lines
        .iter()
        .any(|line| line.contains(&format!("reason=\"{reason}\""))));
}

fn write_run(db: &Database, id: &str, row: &str) {
    let run = RunStart {
        run_id: id,
        ..run()
    };
    runs::start_run_with_checkpoint(db, &run, &initial(), "input-digest").unwrap();
    save_reply(db, "s", row, Some(id));
}

fn leave_pending(db: &Database, id: &str, row: &str) {
    write_run(db, id, row);
    execute(
        db,
        &format!(
            "DELETE FROM mastra_message_parts WHERE message_id='{row}';
             UPDATE chat_messages SET content='' WHERE id='{row}';
             UPDATE agent_runs SET status='discarded',terminal_reason='discarded_by_author'
              WHERE run_id='{id}';"
        ),
    );
}

fn pending(db: &Database, id: &str, row: &str) -> bool {
    let marked: bool = scalar(
        db,
        &format!("SELECT checkpoint IS NOT NULL FROM agent_runs WHERE run_id='{id}'"),
    );
    let kept: bool = scalar(
        db,
        &format!("SELECT EXISTS(SELECT 1 FROM chat_messages WHERE id='{row}')"),
    );
    assert_eq!(marked, kept, "{id}");
    marked
}

fn fixture() -> Database {
    let db = current_schema_memory().unwrap();
    seed_sessions(&db);
    leave_pending(&db, "m", "new");
    db
}

#[test]
fn 読めない控えは残してほかの回は消し次に開いた時に試し直す() {
    for open in OPENERS {
        let db = fixture();
        leave_pending(&db, "second", "next");
        let before = checkpoint(&db);
        execute(
            &db,
            "UPDATE agent_runs SET checkpoint='private' WHERE run_id='m'",
        );
        open(&db).unwrap();
        assert!(pending(&db, "m", "new"));
        assert!(!pending(&db, "second", "next"));
        db.lock()
            .unwrap()
            .execute(
                "UPDATE agent_runs SET checkpoint=?1 WHERE run_id='m'",
                [before.to_string()],
            )
            .unwrap();
        open(&db).unwrap();
        assert!(!pending(&db, "m", "new"));
    }
}

fn check_broken_row(open: Open) {
    let db = fixture();
    leave_pending(&db, "second", "next");
    execute(
        &db,
        "UPDATE agent_runs SET origin_user_message_id=x'00' WHERE run_id='m'",
    );
    open_with_warning(&db, open, "invalid_value");
    assert!(pending(&db, "m", "new"));
    assert!(!pending(&db, "second", "next"));
    execute(
        &db,
        "UPDATE agent_runs SET origin_user_message_id='origin-user' WHERE run_id='m'",
    );
    open(&db).unwrap();
    assert!(!pending(&db, "m", "new"));
}

#[test]
fn 壊れた行があっても開ける() {
    check_broken_row(Database::recover_open_time_state_without_schema_ddl);
}

#[test]
fn 壊れた行があっても移行できる() {
    check_broken_row(Database::migrate);
}

const ABORT: &str = "CREATE TRIGGER refusal BEFORE UPDATE OF checkpoint ON agent_runs
    WHEN OLD.run_id='m' BEGIN SELECT RAISE(ABORT,'private-fixture'); END";

#[test]
fn 削除後の失敗はその回だけ戻し記録に値を出さない() {
    for open in OPENERS {
        let db = fixture();
        leave_pending(&db, "second", "next");
        execute(&db, ABORT);
        open_with_warning(&db, open, "constraint");
        assert!(pending(&db, "m", "new"));
        assert!(!pending(&db, "second", "next"));
        execute(&db, "DROP TRIGGER refusal");
        open(&db).unwrap();
        assert!(!pending(&db, "m", "new"));
    }
}

fn before_discard() -> Database {
    let db = fixture();
    write_run(&db, "second", "next");
    runs::interrupt_run(
        &db,
        "second",
        "owner",
        ActiveStatus::Running,
        0,
        runs::InterruptReason::AppShutdown,
    )
    .unwrap();
    db
}

#[test]
fn ほかの回の消し直しが失敗しても作者の破棄は進む() {
    let db = before_discard();
    execute(&db, ABORT);
    let state = runs::discard_run(&db, "second", "owner", 1).unwrap();
    assert_eq!(state.status, "discarded");
    assert!(!state.message_cleanup_incomplete);
    assert!(!pending(&db, "second", "next"));
    assert!(pending(&db, "m", "new"));
}

#[test]
fn 取引全体が戻っても開けるが作者の破棄は取引外で続けない() {
    let db = before_discard();
    execute(&db, &ABORT.replace("ABORT", "ROLLBACK"));
    for open in OPENERS {
        open_with_warning(&db, open, "constraint");
        assert!(pending(&db, "m", "new"));
    }
    let before = rows(&db, "1");
    assert!(runs::discard_run(&db, "second", "owner", 1).is_err());
    assert_eq!(rows(&db, "1"), before);
    assert!(scalar::<bool>(
        &db,
        "SELECT status='interrupted' FROM agent_runs WHERE run_id='second'"
    ));
}

fn check_writer_lock(open: Open) {
    let dir = temp_workspace();
    let file = dir.join("live.db");
    let db = Database::new(&file).unwrap();
    db.migrate().unwrap();
    seed_sessions(&db);
    leave_pending(&db, "m", "new");
    db.lock()
        .unwrap()
        .busy_timeout(Duration::from_millis(50))
        .unwrap();
    let writer = rusqlite::Connection::open(&file).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    open_with_warning(&db, open, "busy");
    assert!(pending(&db, "m", "new"));
    writer.execute_batch("ROLLBACK").unwrap();
    drop(writer);
    open(&db).unwrap();
    assert!(!pending(&db, "m", "new"));
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn 書込み待ちが切れても開ける() {
    check_writer_lock(Database::recover_open_time_state_without_schema_ddl);
}

#[test]
fn 書込み待ちが切れても移行できる() {
    check_writer_lock(Database::migrate);
}

#[test]
fn 読み取り専用でも開けて次に消し直す() {
    for open in OPENERS {
        let db = fixture();
        execute(&db, "PRAGMA query_only=ON");
        open_with_warning(&db, open, "read_only");
        assert!(pending(&db, "m", "new"));
        execute(&db, "PRAGMA query_only=OFF");
        open(&db).unwrap();
        assert!(!pending(&db, "m", "new"));
    }
}

#[test]
fn 一度に試すのは三十二回までで失敗した回は後ろへ回す() {
    for open in OPENERS {
        let db = fixture();
        for i in 1..32 {
            start(&db, &format!("m{i}"), "s", RunRoute::Mastra, true);
            execute(&db, "UPDATE agent_runs SET status='discarded',terminal_reason='discarded_by_author' WHERE status='running'");
        }
        execute(
            &db,
            "UPDATE agent_runs SET checkpoint='private',updated_at='2000-01-01 00:00:00'",
        );
        leave_pending(&db, "second", "next");
        execute(
            &db,
            "UPDATE agent_runs SET updated_at='2000-01-02 00:00:00' WHERE run_id='second'",
        );
        open(&db).unwrap();
        assert!(pending(&db, "second", "next"));
        open_with_warning(&db, open, "unreadable_checkpoint");
        assert!(!pending(&db, "second", "next"));
    }
}
