//! 年表の出来事の取り消し・やり直しが、単独の操作とまとめ操作をまたいでつながること。合成の行だけを使う。
#[path = "../test-support/adapter.rs"]
mod test_support;
use anyhow::{Context, Result};
use grimodex_db::{agent_writes as agent, chronicle_bulk, Database};
use serde_json::{from_value as de, json, Value};

const P: &str = "default-project";
fn human(id: &str) -> Value {
    json!({"requestId":id,"eventUid":id,"projectId":P,"sessionId":"session","surface":"manual",
      "origin":"human","authorityRoute":"human-direct","caller":"human-ui",
      "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]})
}
fn undo(db: &Database, del: &Value) -> Result<Value> {
    replay(db, del, "undo", 1)
}
fn replay(db: &Database, del: &Value, direction: &str, attempt: i64) -> Result<Value> {
    agent::agent_undo_journal_wire_impl(
        db,
        de(json!({"projectId":P,"sessionId":"session",
        "requestId":format!("{direction}-{attempt}-{}",del["undoJournalId"]), "journalId":del["undoJournalId"],
        "direction":direction,"origin":direction,"authorityRoute":"history-replay","caller":"undo-redo-command",
        "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"]}))?,
    )
}
fn num(db: &Database, sql: &str) -> i64 {
    db.with_conn(|c| Ok(c.query_row(sql, [], |r| r.get(0))?))
        .unwrap()
}
fn participants_then_delete(bulk: bool) -> Result<()> {
    let db = test_support::current_schema_memory()?;
    db.with_conn(|c| Ok(c.execute_batch("INSERT INTO events(id,project_id,title,ordinal,version) VALUES
        ('e','default-project','E','a0',1),('other','default-project','Other','a1',1);
        INSERT INTO codex_entries(id,project_id,type,name) VALUES('x','default-project','character','X');")?))?;
    let mut edit = human("participants");
    edit["eventId"] = json!("e");
    edit["baseVersion"] = json!(1);
    edit["codexEntryIds"] = json!(["x"]);
    let updated =
        agent::agent_event_set_participants_with_authority_impl(&db, de(edit.clone())?, de(edit)?)?;
    let mut delete = human("delete");
    let deleted = if bulk {
        delete["operations"] = json!([{"kind":"eventDelete","eventId":"e","baseVersion":2},
          {"kind":"eventDelete","eventId":"other","baseVersion":1}]);
        chronicle_bulk::agent_chronicle_bulk_mutate_with_authority_impl(
            &db,
            de(delete.clone())?,
            Some(de(delete)?),
        )?
    } else {
        delete["eventId"] = json!("e");
        delete["baseVersion"] = json!(2);
        agent::agent_event_delete_with_authority_impl(&db, de(delete.clone())?, de(delete)?)?
    };
    let count = "SELECT count(*) FROM event_participants WHERE event_id='e' AND codex_entry_id='x'";
    assert_eq!(num(&db, count), 0);
    undo(&db, &deleted)?;
    assert_eq!(num(&db, count), 1);
    let second = undo(&db, &updated);
    assert!(
        second.is_ok(),
        "参加者追加の取り消し: {second:?}, 現在の版={}, 残った参加={}",
        num(&db, "SELECT version FROM events WHERE id='e'"),
        num(&db, count)
    );
    assert_eq!(num(&db, count), 0);
    Ok(())
}
#[test]
fn single_delete_then_two_undos() -> Result<()> {
    participants_then_delete(false)
}
#[test]
fn bulk_delete_then_two_undos() -> Result<()> {
    participants_then_delete(true)
}

// ここから、単独の操作とまとめ操作をまたぐ往復と、拒む条件の対照。

/// 題・開始日・レーンの項目・参加の数・版。出来事が無ければ None。
type State = Option<(String, Option<i64>, Option<String>, i64, i64)>;

fn row(title: &str, day: Option<i64>, participants: i64, version: i64) -> State {
    Some((title.to_owned(), day, None, participants, version))
}

fn state(db: &Database, id: &str) -> State {
    db.with_conn(|c| {
        let mut stmt = c.prepare(
            "SELECT title, start_time, primary_codex_id,
                    (SELECT count(*) FROM event_participants p WHERE p.event_id = e.id), version
               FROM events e WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map([id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?;
        Ok(rows.next().transpose()?)
    })
    .unwrap()
}

fn seeded() -> Result<Database> {
    let db = test_support::current_schema_memory()?;
    db.with_conn(|c| {
        Ok(c.execute_batch(
            "INSERT INTO events(id,project_id,title,ordinal,version) VALUES
               ('e','default-project','E','a0',1),('other','default-project','Other','a1',1);
             INSERT INTO codex_entries(id,project_id,type,name)
               VALUES('x','default-project','character','X');",
        )?)
    })?;
    Ok(db)
}

fn participants(db: &Database) -> Result<Value> {
    let mut edit = human("participants");
    edit["eventId"] = json!("e");
    edit["baseVersion"] = json!(1);
    edit["codexEntryIds"] = json!(["x"]);
    agent::agent_event_set_participants_with_authority_impl(db, de(edit.clone())?, de(edit)?)
}

fn title(db: &Database, id: &str, base: i64, title: &str) -> Result<Value> {
    let mut edit = human(&format!("title-{id}-{base}"));
    edit["eventId"] = json!(id);
    edit["baseVersion"] = json!(base);
    edit["title"] = json!(title);
    agent::agent_event_update_with_authority_impl(db, de(edit.clone())?, de(edit)?)
}

fn delete_one(db: &Database, base: i64) -> Result<Value> {
    let mut delete = human("delete-one");
    delete["eventId"] = json!("e");
    delete["baseVersion"] = json!(base);
    agent::agent_event_delete_with_authority_impl(db, de(delete.clone())?, de(delete)?)
}

fn bulk(db: &Database, request: &str, operations: Value) -> Result<Value> {
    let mut payload = human(request);
    payload["operations"] = operations;
    chronicle_bulk::agent_chronicle_bulk_mutate_with_authority_impl(
        db,
        de(payload.clone())?,
        Some(de(payload)?),
    )
}

fn date_op(id: &str, base: i64, day: i64) -> Value {
    json!({"kind":"eventSetDate","eventId":id,"baseVersion":base,"startTime":day,
      "startMinute":null,"startGranularity":"day","endTime":null,"endMinute":null,
      "endGranularity":"none"})
}

fn set_date(db: &Database, base: i64, day: i64) -> Result<Value> {
    bulk(
        db,
        &format!("date-{base}"),
        json!([date_op("e", base, day)]),
    )
}

fn undo_n(db: &Database, journal: &Value, attempt: i64, step: &'static str) -> Result<()> {
    replay(db, journal, "undo", attempt).context(step)?;
    Ok(())
}

fn redo_n(db: &Database, journal: &Value, attempt: i64, step: &'static str) -> Result<()> {
    replay(db, journal, "redo", attempt).context(step)?;
    Ok(())
}

#[test]
fn a_bulk_delete_round_trips_with_the_edit_before_it() -> Result<()> {
    let db = seeded()?;
    let edit = participants(&db)?;
    let delete = bulk(
        &db,
        "bulk-delete",
        json!([{"kind":"eventDelete","eventId":"e","baseVersion":2},
          {"kind":"eventDelete","eventId":"other","baseVersion":1}]),
    )?;
    assert_eq!(state(&db, "e"), None);
    assert_eq!(state(&db, "other"), None);

    undo_n(&db, &delete, 1, "undo delete")?;
    assert_eq!(state(&db, "e"), row("E", None, 1, 3));
    assert_eq!(state(&db, "other"), row("Other", None, 0, 2));
    undo_n(&db, &edit, 1, "undo participants")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 4));

    redo_n(&db, &edit, 1, "redo participants")?;
    assert_eq!(state(&db, "e"), row("E", None, 1, 5));
    redo_n(&db, &delete, 1, "redo delete")?;
    assert_eq!(state(&db, "e"), None);
    assert_eq!(state(&db, "other"), None);

    undo_n(&db, &delete, 2, "undo delete again")?;
    assert_eq!(state(&db, "e"), row("E", None, 1, 6));
    assert_eq!(state(&db, "other"), row("Other", None, 0, 3));
    undo_n(&db, &edit, 2, "undo participants again")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 7));
    Ok(())
}

#[test]
fn b_bulk_date_undo_keeps_the_edit_before_it_undoable() -> Result<()> {
    let db = seeded()?;
    let edit = participants(&db)?;
    let date = set_date(&db, 2, 30)?;
    assert_eq!(state(&db, "e"), row("E", Some(30), 1, 3));

    undo_n(&db, &date, 1, "undo date")?;
    assert_eq!(state(&db, "e"), row("E", None, 1, 4));
    undo_n(&db, &edit, 1, "undo participants")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 5));
    Ok(())
}

#[test]
fn c_bulk_date_then_title_round_trips() -> Result<()> {
    let db = seeded()?;
    let date = set_date(&db, 1, 30)?;
    let edit = title(&db, "e", 2, "T")?;
    assert_eq!(state(&db, "e"), row("T", Some(30), 0, 3));

    undo_n(&db, &edit, 1, "undo title")?;
    assert_eq!(state(&db, "e"), row("E", Some(30), 0, 4));
    undo_n(&db, &date, 1, "undo date")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 5));
    redo_n(&db, &date, 1, "redo date")?;
    assert_eq!(state(&db, "e"), row("E", Some(30), 0, 6));
    redo_n(&db, &edit, 1, "redo title")?;
    assert_eq!(state(&db, "e"), row("T", Some(30), 0, 7));
    Ok(())
}

#[test]
fn d_bulk_date_then_single_delete_undoes_twice() -> Result<()> {
    let db = seeded()?;
    let date = set_date(&db, 1, 30)?;
    let delete = delete_one(&db, 2)?;
    assert_eq!(state(&db, "e"), None);

    undo_n(&db, &delete, 1, "undo delete")?;
    assert_eq!(state(&db, "e"), row("E", Some(30), 0, 3));
    undo_n(&db, &date, 1, "undo date")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 4));
    Ok(())
}

#[test]
fn e_two_bulk_dates_round_trip() -> Result<()> {
    let db = seeded()?;
    let first = set_date(&db, 1, 30)?;
    let second = set_date(&db, 2, 40)?;
    assert_eq!(state(&db, "e"), row("E", Some(40), 0, 3));

    undo_n(&db, &second, 1, "undo second date")?;
    assert_eq!(state(&db, "e"), row("E", Some(30), 0, 4));
    undo_n(&db, &first, 1, "undo first date")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 5));
    redo_n(&db, &first, 1, "redo first date")?;
    assert_eq!(state(&db, "e"), row("E", Some(30), 0, 6));
    redo_n(&db, &second, 1, "redo second date")?;
    assert_eq!(state(&db, "e"), row("E", Some(40), 0, 7));
    Ok(())
}

#[test]
fn bulk_lane_undo_keeps_the_edit_before_it_undoable() -> Result<()> {
    let db = seeded()?;
    let edit = participants(&db)?;
    let lane = bulk(
        &db,
        "lane",
        json!([{"kind":"eventSetLane","eventId":"e","baseVersion":2,
          "primaryCodexId":"x","laneGroup":null}]),
    )?;
    assert_eq!(
        state(&db, "e"),
        Some(("E".to_owned(), None, Some("x".to_owned()), 1, 3))
    );

    undo_n(&db, &lane, 1, "undo lane")?;
    assert_eq!(state(&db, "e"), row("E", None, 1, 4));
    undo_n(&db, &edit, 1, "undo participants")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 5));

    redo_n(&db, &edit, 1, "redo participants")?;
    assert_eq!(state(&db, "e"), row("E", None, 1, 6));
    redo_n(&db, &lane, 1, "redo lane")?;
    assert_eq!(
        state(&db, "e"),
        Some(("E".to_owned(), None, Some("x".to_owned()), 1, 7))
    );
    Ok(())
}

#[test]
fn bulk_date_clear_undoes_through_the_operations_before_it() -> Result<()> {
    let db = seeded()?;
    let edit = title(&db, "e", 1, "T")?;
    let date = set_date(&db, 2, 30)?;
    let clear = bulk(
        &db,
        "clear",
        json!([{"kind":"eventClearDate","eventId":"e","baseVersion":3}]),
    )?;
    assert_eq!(state(&db, "e"), row("T", None, 0, 4));

    undo_n(&db, &clear, 1, "undo clear")?;
    assert_eq!(state(&db, "e"), row("T", Some(30), 0, 5));
    undo_n(&db, &date, 1, "undo date")?;
    assert_eq!(state(&db, "e"), row("T", None, 0, 6));
    undo_n(&db, &edit, 1, "undo title")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 7));

    redo_n(&db, &edit, 1, "redo title")?;
    assert_eq!(state(&db, "e"), row("T", None, 0, 8));
    redo_n(&db, &date, 1, "redo date")?;
    assert_eq!(state(&db, "e"), row("T", Some(30), 0, 9));
    redo_n(&db, &clear, 1, "redo clear")?;
    assert_eq!(state(&db, "e"), row("T", None, 0, 10));
    Ok(())
}

/// 作成のやり直し（単独の再生）が、まとめ操作の履歴の版も付け替えること。
#[test]
fn recreated_event_redoes_the_bulk_date_after_it() -> Result<()> {
    let db = seeded()?;
    let mut create = human("n");
    create["eventId"] = json!("n");
    create["title"] = json!("N");
    let created =
        agent::agent_event_create_with_authority_impl(&db, de(create.clone())?, Some(de(create)?))?;
    let date = bulk(&db, "date-new", json!([date_op("n", 1, 30)]))?;
    assert_eq!(state(&db, "n"), row("N", Some(30), 0, 2));

    undo_n(&db, &date, 1, "undo date")?;
    undo_n(&db, &created, 1, "undo create")?;
    assert_eq!(state(&db, "n"), None);
    redo_n(&db, &created, 1, "redo create")?;
    assert_eq!(state(&db, "n"), row("N", None, 0, 4));
    redo_n(&db, &date, 1, "redo date")?;
    assert_eq!(state(&db, "n"), row("N", Some(30), 0, 5));
    Ok(())
}

/// 1 回のまとめ操作が複数の出来事を変えた時、出来事ごとに付け替えること。
#[test]
fn bulk_date_over_two_events_rebinds_each_history() -> Result<()> {
    let db = seeded()?;
    let first = title(&db, "e", 1, "T")?;
    let second = title(&db, "other", 1, "U")?;
    let third = title(&db, "other", 2, "V")?;
    let dates = bulk(
        &db,
        "dates",
        json!([date_op("e", 2, 30), date_op("other", 3, 40)]),
    )?;

    undo_n(&db, &dates, 1, "undo dates")?;
    assert_eq!(state(&db, "e"), row("T", None, 0, 4));
    assert_eq!(state(&db, "other"), row("V", None, 0, 5));
    undo_n(&db, &third, 1, "undo third title")?;
    undo_n(&db, &second, 1, "undo second title")?;
    undo_n(&db, &first, 1, "undo first title")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 5));
    assert_eq!(state(&db, "other"), row("Other", None, 0, 7));

    redo_n(&db, &first, 1, "redo first title")?;
    redo_n(&db, &second, 1, "redo second title")?;
    redo_n(&db, &third, 1, "redo third title")?;
    redo_n(&db, &dates, 1, "redo dates")?;
    assert_eq!(state(&db, "e"), row("T", Some(30), 0, 7));
    assert_eq!(state(&db, "other"), row("V", Some(40), 0, 10));
    Ok(())
}

/// 前のまとめ操作の履歴が持つ複数の出来事を、全部付け替えること。
#[test]
fn stacked_bulk_dates_over_two_events_round_trip() -> Result<()> {
    let db = seeded()?;
    let first = bulk(
        &db,
        "first",
        json!([date_op("e", 1, 30), date_op("other", 1, 31)]),
    )?;
    let second = bulk(
        &db,
        "second",
        json!([date_op("e", 2, 40), date_op("other", 2, 41)]),
    )?;

    undo_n(&db, &second, 1, "undo second")?;
    undo_n(&db, &first, 1, "undo first")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 5));
    assert_eq!(state(&db, "other"), row("Other", None, 0, 5));
    redo_n(&db, &first, 1, "redo first")?;
    redo_n(&db, &second, 1, "redo second")?;
    assert_eq!(state(&db, "e"), row("E", Some(40), 0, 7));
    assert_eq!(state(&db, "other"), row("Other", Some(41), 0, 7));
    Ok(())
}

/// JSON の中で書き方が変わる id（引用符と逆斜線）の出来事でも、まとめ操作の履歴を付け替えること。
#[test]
fn escaped_event_id_rebinds_the_bulk_history() -> Result<()> {
    let db = seeded()?;
    let id = r#"q"\1"#;
    db.with_conn(|c| {
        Ok(c.execute(
            "INSERT INTO events(id,project_id,title,ordinal,version)
             VALUES(?1,'default-project','Q','a2',1)",
            [id],
        )?)
    })?;
    let date = bulk(&db, "date-escaped", json!([date_op(id, 1, 30)]))?;
    let edit = title(&db, id, 2, "T")?;
    undo_n(&db, &edit, 1, "undo title")?;
    undo_n(&db, &date, 1, "undo date")?;
    assert_eq!(state(&db, id), row("Q", None, 0, 5));
    Ok(())
}

/// 旧い形式（出来事の写し全体を持つまとめ操作の履歴）の再生も、付け替えること。
#[test]
fn full_snapshot_bulk_journal_rebinds_the_edit_before_it() -> Result<()> {
    let db = seeded()?;
    let edit = title(&db, "e", 1, "T")?;
    let date = set_date(&db, 2, 30)?;
    // 日付の移動の履歴を、写し全体の形の合成の行に置き換える。
    db.with_conn(|c| {
        Ok(c.execute(
            "WITH old(snapshot) AS (SELECT after_json FROM undo_journal WHERE id = ?1)
             UPDATE undo_journal SET
               before_json = (SELECT json_object('events', json_array(json_object(
                   'kind','eventSetDate','eventId','e','snapshot',json(snapshot),
                   'lastVersion',2)), 'scenes', json_array()) FROM old),
               after_json = (SELECT json_object('events', json_array(json_object(
                   'kind','eventSetDate','eventId','e','snapshot',
                   json_set(snapshot,'$.eventData.version',3,'$.eventData.startTime',30,
                            '$.eventData.startGranularity','day'),
                   'lastVersion',3)), 'scenes', json_array()) FROM old)
             WHERE id = ?2",
            [
                edit["undoJournalId"].as_str(),
                date["undoJournalId"].as_str(),
            ],
        )?)
    })?;

    undo_n(&db, &date, 1, "undo date")?;
    assert_eq!(state(&db, "e"), row("T", None, 0, 4));
    undo_n(&db, &edit, 1, "undo title")?;
    assert_eq!(state(&db, "e"), row("E", None, 0, 5));
    redo_n(&db, &edit, 1, "redo title")?;
    redo_n(&db, &date, 1, "redo date")?;
    assert_eq!(state(&db, "e"), row("T", Some(30), 0, 7));
    Ok(())
}

// 対照：間に別の変更が入った取り消し・やり直しは拒み、何も変えない。

fn external(db: &Database) {
    db.with_conn(|c| {
        Ok(c.execute(
            "UPDATE events SET title='external', version=version+1 WHERE id='e'",
            [],
        )?)
    })
    .unwrap();
}

fn assert_rejected(db: &Database, journal: &Value, direction: &str, attempt: i64) {
    let before = state(db, "e");
    let error = replay(db, journal, direction, attempt).expect_err("別の変更の後の再生は拒む");
    assert!(format!("{error:#}").contains("conflict"), "{error:#}");
    assert_eq!(state(db, "e"), before);
}

#[test]
fn f_external_change_after_bulk_delete_undo_is_rejected() -> Result<()> {
    let db = seeded()?;
    let edit = participants(&db)?;
    let delete = bulk(
        &db,
        "bulk-delete",
        json!([{"kind":"eventDelete","eventId":"e","baseVersion":2}]),
    )?;
    undo_n(&db, &delete, 1, "undo delete")?;
    external(&db);
    assert_rejected(&db, &edit, "undo", 1);
    assert_eq!(state(&db, "e"), row("external", None, 1, 4));
    Ok(())
}

/// この後に製品の書込みが続くので、別の変更も製品の書き手で作る（直接の UPDATE は change feed が
/// 不連続になり、次の書込みが拒まれる）。その履歴の行を消して、取り消しの連鎖の外の変更にする。
fn external_before_product_write(db: &Database) -> Result<()> {
    let outside = title(db, "e", 2, "external")?;
    db.with_conn(|c| {
        Ok(c.execute(
            "DELETE FROM undo_journal WHERE id = ?1",
            [outside["undoJournalId"].as_str()],
        )?)
    })?;
    Ok(())
}

#[test]
fn g_external_change_before_bulk_date_still_blocks_the_edit_undo() -> Result<()> {
    let db = seeded()?;
    let edit = participants(&db)?;
    external_before_product_write(&db)?;
    let date = set_date(&db, 3, 30)?;
    undo_n(&db, &date, 1, "undo date")?;
    assert_rejected(&db, &edit, "undo", 1);
    assert_eq!(state(&db, "e"), row("external", None, 1, 5));
    Ok(())
}

/// 題の再生が進めた版へ、別の変更より前の日付の移動の履歴を付け替えないこと。
#[test]
fn external_change_between_bulk_date_and_title_blocks_the_bulk_undo() -> Result<()> {
    let db = seeded()?;
    let date = set_date(&db, 1, 30)?;
    external_before_product_write(&db)?;
    let edit = title(&db, "e", 3, "T")?;
    undo_n(&db, &edit, 1, "undo title")?;
    assert_eq!(state(&db, "e"), row("external", Some(30), 0, 5));
    assert_rejected(&db, &date, "undo", 1);
    Ok(())
}

#[test]
fn h_external_change_after_bulk_date_blocks_its_undo() -> Result<()> {
    let db = seeded()?;
    let date = set_date(&db, 1, 30)?;
    external(&db);
    assert_rejected(&db, &date, "undo", 1);
    assert_eq!(state(&db, "e"), row("external", Some(30), 0, 3));
    Ok(())
}

#[test]
fn i_external_change_after_bulk_date_undo_blocks_the_redo() -> Result<()> {
    let db = seeded()?;
    let date = set_date(&db, 1, 30)?;
    undo_n(&db, &date, 1, "undo date")?;
    external(&db);
    assert_rejected(&db, &date, "redo", 1);
    assert_eq!(state(&db, "e"), row("external", None, 0, 4));
    Ok(())
}

#[test]
fn j_external_change_after_title_undo_blocks_the_bulk_undo() -> Result<()> {
    let db = seeded()?;
    let date = set_date(&db, 1, 30)?;
    let edit = title(&db, "e", 2, "T")?;
    undo_n(&db, &edit, 1, "undo title")?;
    external(&db);
    assert_rejected(&db, &date, "undo", 1);
    assert_eq!(state(&db, "e"), row("external", Some(30), 0, 5));
    Ok(())
}
