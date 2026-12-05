use grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants;
use grimodex_db::Database;
use rusqlite::{ffi, Connection};
use std::path::Path;

fn seeded() -> Database {
    let db = Database::new(Path::new(":memory:")).expect("new database");
    db.migrate().expect("create schema");
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects(id) VALUES ('p1'), ('p2');
             INSERT INTO chat_sessions(id, project_id) VALUES ('s1','p1'), ('s2','p1'), ('s3','p2');
             INSERT INTO session_work_plans(plan_id, project_id, chat_session_id, status)
                SELECT id, project_id, id, 'active' FROM chat_sessions;
             INSERT INTO session_work_tasks(task_id, plan_id, project_id, position, title, status)
                SELECT plan_id, plan_id, project_id, 0, 'Task title', 'ready' FROM session_work_plans;
             INSERT INTO session_work_task_links(task_id, kind, ref_id)
                SELECT task_id, 'tool_call', task_id FROM session_work_tasks;",
        )?;
        Ok(())
    })
    .expect("seed plans, tasks and links");
    db
}

fn assert_session_work_ids(db: &Database, expected: &[&str]) {
    db.with_conn(|conn| {
        for (table, id) in [
            ("session_work_plans", "plan_id"),
            ("session_work_tasks", "task_id"),
            ("session_work_task_links", "task_id"),
        ] {
            let mut stmt = conn.prepare(&format!("SELECT {id} FROM {table} ORDER BY {id}"))?;
            let actual = stmt
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(actual, expected, "{table}");
        }
        Ok(())
    })
    .expect("inspect session work rows");
}

fn assert_constraint(conn: &Connection, sql: &str, extended_code: i32) {
    let error = conn.execute(sql, []).expect_err(sql);
    assert_eq!(
        error.sqlite_error().map(|error| error.extended_code),
        Some(extended_code),
        "{sql}"
    );
}

#[test]
fn one_active_plan_per_session_and_done_requires_a_done_by() {
    let db = seeded();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO session_work_plans(plan_id, project_id, chat_session_id, status)
                VALUES ('closed1','p1','s1','closed'), ('closed2','p1','s1','closed')",
            [],
        )?;
        assert_constraint(
            conn,
            "UPDATE session_work_plans SET status='active' WHERE plan_id='closed1'",
            ffi::SQLITE_CONSTRAINT_UNIQUE,
        );
        conn.execute_batch(
            "UPDATE session_work_plans SET status='closed' WHERE plan_id='s1';
             UPDATE session_work_plans SET status='active' WHERE plan_id='closed1';",
        )?;

        for sql in [
            "UPDATE session_work_tasks SET status='done' WHERE task_id='s1'",
            "UPDATE session_work_tasks SET done_by='author' WHERE task_id='s1'",
            "UPDATE session_work_tasks SET status='done', done_by='invalid' WHERE task_id='s1'",
        ] {
            assert_constraint(conn, sql, ffi::SQLITE_CONSTRAINT_CHECK);
        }
        conn.execute(
            "UPDATE session_work_tasks SET status='done', done_by='main' WHERE task_id='s1'",
            [],
        )?;
        Ok(())
    })
    .expect("verify SessionTasks constraints");
}

#[test]
fn checkpoint_rejects_incomplete_session_work_storage_and_clock_covers_all_tables() {
    let db = seeded();
    db.with_conn(|conn| {
        assert!(has_current_schema_checkpoint_invariants(conn)?);
        for table in [
            "session_work_plans",
            "session_work_tasks",
            "session_work_task_links",
        ] {
            let count: i64 = conn.query_row(
                "SELECT count(*) FROM sqlite_master
                  WHERE type='trigger' AND tbl_name=?1 AND name GLOB 'grimodex_clock_*'",
                [table],
                |row| row.get(0),
            )?;
            assert_eq!(
                count, 3,
                "{table} needs insert, update and delete clock triggers"
            );
        }
        conn.execute_batch("DROP INDEX idx_session_work_plans_one_active_session;")?;
        assert!(!has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
    .expect("verify clocks and missing index");
    db.migrate().expect("repair missing index");

    db.with_conn(|conn| {
        assert!(has_current_schema_checkpoint_invariants(conn)?);
        conn.execute_batch("ALTER TABLE session_work_task_links DROP COLUMN outcome;")?;
        assert!(!has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
    .expect("verify incomplete table invalidates checkpoint");
    let error = db
        .migrate()
        .expect_err("reject incompatible existing table");
    assert!(
        error.to_string().contains("current schema invariants"),
        "{error}"
    );
    assert_session_work_ids(&db, &["s1", "s2", "s3"]);
}
