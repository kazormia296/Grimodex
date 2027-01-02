use super::*;
use crate::narrative_extraction::{
    narrative_extraction_clear_codex_context_for_entry,
    narrative_extraction_clear_codex_context_for_run,
};
use rusqlite::types::Value as SqlValue;

fn expect_cleared(db: &Database, run: &str, count: usize) -> anyhow::Result<()> {
    let rows = read(db, run)?;
    let cleared: Vec<_> = rows.iter().filter(|f| f.cleared_at.is_some()).collect();
    assert_eq!(cleared.len(), count);
    assert!(cleared.iter().all(|f| f.text.is_none()));
    db.with_conn(assert_all_tables_clean)
}

fn add_other(record: &mut Record, fields: &mut Vec<Field<'static>>) {
    let mut item = record.calls[0].items[0].clone();
    item.item_ordinal = 1;
    item.codex_entry_id = "entry-b".into();
    record.calls[0].items.push(item);
    fields.push(Field {
        call: 0,
        item: 1,
        name: "name",
        text: "control",
    });
}

fn expire(db: &Database, a: &Attempt) -> anyhow::Result<()> {
    db.with_conn(|c| {
        c.execute(
            "UPDATE narrative_extraction_tasks SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
            [&a.task_id],
        )?;
        Ok(())
    })
}

fn output(db: &Database, a: &Attempt) -> anyhow::Result<()> {
    let run = repository::get_run(db, a.run_id.clone(), a.project_id.clone())?;
    assert_clean(run.to_string().as_bytes());
    let task = run["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["taskKind"] == RESOLVE_PARTICIPANTS)
        .unwrap();
    assert_eq!(task["outputJson"], json!({}));
    assert!(task["errorMessage"].is_null());
    db.with_conn(|c| {
        let output: String = c.query_row(
            "SELECT output_json FROM narrative_extraction_attempts WHERE id=?",
            [&a.attempt_id],
            |r| r.get(0),
        )?;
        assert_eq!(output, "{}");
        Ok(())
    })
}

type FieldKey = (String, u32, u32, String);
type FieldRow = BTreeMap<String, SqlValue>;

fn context_rows(conn: &Connection) -> anyhow::Result<BTreeMap<FieldKey, FieldRow>> {
    let mut stmt = all_columns(conn, "narrative_codex_context_texts")?;
    let rows = stmt.query_map([], |row| {
        let key = (
            row.get("run_id")?,
            row.get("call_ordinal")?,
            row.get("item_ordinal")?,
            row.get("field_name")?,
        );
        let mut columns = FieldRow::new();
        for name in row.as_ref().column_names() {
            columns.insert(name.to_owned(), row.get(name)?);
        }
        Ok((key, columns))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[test]
fn clear_scopes_preserve_history_and_count_items() -> anyhow::Result<()> {
    for by_run in [false, true] {
        let db = fixture()?;
        let a = start(&db, PROJECT, RUN)?;
        let ticket = read_codex_context_send_ticket(&db, &a)?;
        let (mut record, mut fields) = input(&a, ENTRY);
        let mut later = record.calls[0].items[0].clone();
        later.item_ordinal = 2;
        record.calls[0].items.push(later);
        fields.push(Field {
            call: 0,
            item: 2,
            name: "name",
            text: "later",
        });
        add_other(&mut record, &mut fields);
        complete_resolve_participants_with_records(&db, &a, Some(&ticket), &record, &fields)?;
        seed_record(&db, PROJECT, "other-run", ENTRY)?;
        let count = |scope| -> anyhow::Result<(i64, i64)> {
            count_codex_context_items(&db, PROJECT, scope)
        };
        assert_eq!(count(Scope::Entry(ENTRY))?, (3, 0));
        assert_eq!(count(Scope::Run(RUN))?, (3, 0));
        let before = state(&db)?;
        let mut expected = db.with_conn(context_rows)?;
        let clear = || {
            if by_run {
                narrative_extraction_clear_codex_context_for_run(&db, PROJECT, RUN)
            } else {
                narrative_extraction_clear_codex_context_for_entry(&db, PROJECT, ENTRY)
            }
        };
        let clock = || db.with_conn(crate::write_clock::read_db_clock);
        let initial = clock()?;
        clear()?;
        let cleared_clock = clock()?;
        let actual = db.with_conn(context_rows)?;
        for (key, row) in &mut expected {
            let target = if by_run {
                key.0 == RUN
            } else {
                row["codex_entry_id"] == SqlValue::Text(ENTRY.into())
            };
            if target {
                let cleared_at = &actual[key]["cleared_at"];
                assert!(matches!(cleared_at, SqlValue::Text(_)));
                row.insert("cleared_at".into(), cleared_at.clone());
                row.insert("field_text".into(), SqlValue::Null);
                row.insert("field_digest".into(), SqlValue::Null);
            }
        }
        assert_eq!(actual, expected);
        // 一度目は欄の行と印、二度目は印だけが clock を進める。
        assert_eq!(cleared_clock.seq - initial.seq, if by_run { 6 } else { 8 });
        let once = state(&db)?;
        for (name, hash) in before {
            if !matches!(
                name.as_str(),
                "narrative_codex_context_texts"
                    | "narrative_codex_context_clear_marks"
                    | "grimodex_write_clock"
            ) {
                assert_eq!(once[&name], hash, "{name}");
            }
        }
        clear()?;
        assert_eq!(clock()?.seq - cleared_clock.seq, 1);
        assert_eq!(
            state(&db)?["narrative_codex_context_texts"],
            once["narrative_codex_context_texts"]
        );
        assert_eq!(db.with_conn(|c| max_seq(c, PROJECT))?, 2);
        assert_eq!(
            count(Scope::Entry(ENTRY))?,
            if by_run { (1, 2) } else { (0, 3) }
        );
        assert_eq!(
            count(Scope::Run(RUN))?,
            if by_run { (0, 3) } else { (1, 2) }
        );
        assert_eq!(
            count(Scope::Entry("entry-b"))?,
            if by_run { (0, 1) } else { (1, 0) }
        );
        assert_eq!(
            count(Scope::Run("other-run"))?,
            if by_run { (1, 0) } else { (0, 1) }
        );
        if by_run {
            let remaining = read(&db, "other-run")?;
            assert_eq!(remaining.len(), 3);
            for marker in MARKS {
                assert!(remaining.iter().any(|f| f.text.as_deref() == Some(marker)));
            }
        } else {
            assert!(read(&db, RUN)?
                .iter()
                .any(|f| f.text.as_deref() == Some("control")));
            db.with_conn(assert_all_tables_clean)?;
        }
        output(&db, &a)?;
        rejected(&db, || clear_codex_context_for_run(&db, "other", RUN))?;
    }
    Ok(())
}

#[test]
fn first_attempt_uses_one_ticket_for_all_calls_regardless_of_wall_time() -> anyhow::Result<()> {
    let _log = tracing::subscriber::set_default(
        crate::narrative_extraction::nir1_chronicle_index::test_support::CleanContextTrace,
    );
    for by_run in [false, true] {
        for order in ["before-ticket", "before-finish", "after-finish"] {
            let db = fixture()?;
            let a = start(&db, PROJECT, RUN)?;
            let clear = || -> anyhow::Result<()> {
                if by_run {
                    clear_codex_context_for_run(&db, PROJECT, RUN)?;
                } else {
                    clear_codex_context_for_entry(&db, PROJECT, ENTRY)?;
                }
                db.with_conn(|c| {
                    assert_eq!(max_seq(c,PROJECT)?,1);
                    let (mark,attempt) = if order=="before-ticket" {("2099","2000")} else {("2000","2099")};
                    c.execute("UPDATE narrative_codex_context_clear_marks SET cleared_at=?||'-01-01T00:00:00.000Z'",[mark])?;
                    c.execute("UPDATE narrative_extraction_attempts SET started_at=?||'-01-01T00:00:00.000Z'",[attempt])?;
                    Ok(())
                })
            };
            if order == "before-ticket" {
                clear()?;
            }
            let ticket = read_codex_context_send_ticket(&db, &a)?;
            let (mut record, mut fields) = input(&a, ENTRY);
            if order == "before-finish" {
                clear()?;
            }
            let mut another = record.calls[0].clone();
            another.call_ordinal = 1;
            record.calls.push(another);
            fields.push(Field {
                call: 1,
                item: 0,
                name: "name",
                text: MARKS[0],
            });
            complete_resolve_participants_with_records(&db, &a, Some(&ticket), &record, &fields)?;
            output(&db, &a)?;
            if order != "before-finish" {
                let saved = read(&db, RUN)?;
                assert_eq!(saved.len(), 4);
                for m in MARKS {
                    assert!(saved.iter().any(|f| f.text.as_deref() == Some(m)));
                }
            }
            if order == "after-finish" {
                clear()?;
            }
            if order != "before-ticket" {
                expect_cleared(&db, RUN, 4)?;
            }
        }
    }
    Ok(())
}

#[test]
fn retries_respect_entry_and_run_marks_and_current_attempt() -> anyhow::Result<()> {
    let _log = tracing::subscriber::set_default(
        crate::narrative_extraction::nir1_chronicle_index::test_support::CleanContextTrace,
    );
    for by_run in [false, true] {
        for requeue in [false, true] {
            for number in [2, 3] {
                let db = fixture()?;
                let old = start(&db, PROJECT, RUN)?;
                let old_ticket = read_codex_context_send_ticket(&db, &old)?;
                let (mut record, mut fields) = input(&old, ENTRY);
                add_other(&mut record, &mut fields);
                if by_run {
                    clear_codex_context_for_run(&db, PROJECT, RUN)?;
                } else {
                    clear_codex_context_for_entry(&db, PROJECT, ENTRY)?;
                }
                let mut a = old.clone();
                for _ in 1..number {
                    if requeue {
                        fail_resolve_participants(&db, &a, true, Failure::AiFailed)?;
                    } else {
                        expire(&db, &a)?;
                    }
                    a = claim(&db, PROJECT, RUN)?;
                }
                assert_eq!(a.attempt_number, number);
                for stale in [&old, &a] {
                    rejected(&db, || {
                        complete_resolve_participants_with_records(
                            &db,
                            stale,
                            Some(&old_ticket),
                            &record,
                            &fields,
                        )
                    })?;
                }
                for stale in [
                    old.clone(),
                    Attempt {
                        attempt_id: old.attempt_id.clone(),
                        ..a.clone()
                    },
                    Attempt {
                        attempt_number: old.attempt_number,
                        ..a.clone()
                    },
                ] {
                    rejected(&db, || {
                        fail_resolve_participants(&db, &stale, false, Failure::Unknown)
                    })?;
                }
                let ticket = read_codex_context_send_ticket(&db, &a)?;
                complete_resolve_participants_with_records(
                    &db,
                    &a,
                    Some(&ticket),
                    &record,
                    &fields,
                )?;
                expect_cleared(&db, RUN, if by_run { 4 } else { 3 })?;
                assert_eq!(
                    read(&db, RUN)?
                        .iter()
                        .any(|f| f.text.as_deref() == Some("control")),
                    !by_run
                );
                if by_run {
                    let other = start(&db, PROJECT, "other-run")?;
                    expire(&db, &other)?;
                    finish(&db, &claim(&db, PROJECT, "other-run")?, ENTRY)?;
                    assert_eq!(
                        count_codex_context_items(&db, PROJECT, Scope::Run("other-run"))?,
                        (1, 0)
                    );
                }
            }
        }
    }
    Ok(())
}

#[test]
fn sequence_is_shared_across_scopes_but_not_projects() -> anyhow::Result<()> {
    let db = fixture()?;
    let a = start(&db, PROJECT, RUN)?;
    clear_codex_context_for_entry(&db, "other", "foreign")?;
    assert_eq!(db.with_conn(|conn| max_seq(conn, PROJECT))?, 0);
    clear_codex_context_for_entry(&db, PROJECT, ENTRY)?;
    clear_codex_context_for_run(&db, PROJECT, RUN)?;
    let ticket = read_codex_context_send_ticket(&db, &a)?;
    assert_eq!(ticket.seq, 2);
    clear_codex_context_for_entry(&db, PROJECT, ENTRY)?;
    assert_eq!(db.with_conn(|conn| max_seq(conn, PROJECT))?, 3);
    assert_eq!(db.with_conn(|conn| max_seq(conn, "other"))?, 1);
    let (record, fields) = input(&a, ENTRY);
    complete_resolve_participants_with_records(&db, &a, Some(&ticket), &record, &fields)?;
    expect_cleared(&db, RUN, 3)
}

#[test]
fn ticket_and_lease_are_required_at_completion() -> anyhow::Result<()> {
    let db = fixture()?;
    let a = start(&db, PROJECT, RUN)?;
    clear_codex_context_for_entry(&db, PROJECT, ENTRY)?;
    let ticket = read_codex_context_send_ticket(&db, &a)?;
    let (record, fields) = input(&a, ENTRY);
    let complete =
        |a: &Attempt, t| complete_resolve_participants_with_records(&db, a, t, &record, &fields);
    rejected(&db, || complete(&a, None))?;
    let wrong = Attempt {
        lease_owner: "elsewhere".into(),
        ..a.clone()
    };
    rejected(&db, || complete(&wrong, Some(&ticket)))?;
    rejected(&db, || {
        fail_resolve_participants(&db, &wrong, true, Failure::LeaseLost)
    })?;
    assert!(read_codex_context_send_ticket(&db, &wrong).is_err());
    db.with_conn(|c| {
        c.execute("DELETE FROM narrative_codex_context_clear_marks", [])?;
        Ok(())
    })?;
    rejected(&db, || complete(&a, Some(&ticket)))?;
    let valid = read_codex_context_send_ticket(&db, &a)?;
    expire(&db, &a)?;
    rejected(&db, || complete(&a, Some(&valid)))?;
    assert!(read_codex_context_send_ticket(&db, &a).is_err());
    rejected(&db, || {
        fail_resolve_participants(&db, &a, true, Failure::LeaseLost)
    })?;
    Ok(())
}

#[test]
fn failure_codes_have_no_free_text_and_finalize_the_current_attempt() -> anyhow::Result<()> {
    let _log = tracing::subscriber::set_default(
        crate::narrative_extraction::nir1_chronicle_index::test_support::CleanContextTrace,
    );
    let fail: fn(&Database, &Attempt, bool, Failure) -> anyhow::Result<()> =
        fail_resolve_participants;
    for (reason, code) in [
        (Failure::InputRejected, "input-rejected"),
        (Failure::LeaseLost, "lease-lost"),
        (Failure::StorageFailed, "storage-failed"),
        (Failure::AiFailed, "ai-failed"),
        (Failure::PlaintextFailed, "plaintext-failed"),
        (Failure::Unknown, "unknown"),
    ] {
        for requeue in [true, false] {
            let db = fixture()?;
            let a = start(&db, PROJECT, RUN)?;
            let ticket = read_codex_context_send_ticket(&db, &a)?;
            let (record, mut fields) = input(&a, ENTRY);
            fields[1].name = "name";
            rejected(&db, || {
                complete_resolve_participants_with_records(&db, &a, Some(&ticket), &record, &fields)
            })?;
            fail(&db, &a, requeue, reason)?;
            let loaded = repository::get_run(&db, RUN.into(), PROJECT.into())?;
            assert_clean(loaded.to_string().as_bytes());
            db.with_conn(|c| {
                let task_status = if requeue { "queued" } else { "failed" };
                let run_status = if requeue { "running" } else { "failed" };
                let ok: bool = c.query_row(
                    "SELECT t.status=?1 AND t.error_message=?2 AND a.error_message=?2
                        AND t.output_json IS NULL AND a.output_json IS NULL
                        AND t.lease_owner IS NULL AND t.lease_expires_at IS NULL
                        AND a.status='failed' AND a.completed_at IS NOT NULL AND r.status=?3
                        AND ((?4 AND r.completed_at IS NULL AND r.outcome_summary_json IS NULL)
                          OR (NOT ?4 AND r.completed_at IS NOT NULL
                              AND json_extract(r.outcome_summary_json,'$.failedTaskId')=t.id))
                       FROM narrative_extraction_tasks t JOIN narrative_extraction_attempts a ON t.id=a.task_id
                       JOIN narrative_extraction_runs r ON r.id=t.run_id WHERE a.id=?5",
                    params![task_status, code, run_status, requeue, a.attempt_id],
                    |r| r.get(0),
                )?;
                assert!(ok);
                for table in ["narrative_extraction_artifacts", "narrative_codex_context_texts"] {
                    assert!(!c.prepare(&format!("SELECT 1 FROM {table}"))?.exists([])?);
                }
                assert_all_tables_clean(c)
            })?;
        }
    }
    Ok(())
}
