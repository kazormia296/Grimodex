use crate::chat_typed_writes::{
    delete_messages, delete_messages_by_ids, DeleteMessagesByIdsRequest, DeleteMessagesRequest,
};
use crate::{test_support::current_schema_memory, Database};

/// 会話 t は 2 世代の要約を持ち、a3 だけが要約前。会話 u は別の要約を持つ。
fn fixture() -> Database {
    let db = current_schema_memory().unwrap();
    db.with_conn(|c| {
        Ok(c.execute_batch(
            "INSERT INTO projects(id,title) VALUES('p','Work');
             INSERT INTO chat_sessions(id,project_id) VALUES('t','p'),('u','p');
             INSERT INTO chat_messages(id,session_id,role,content,is_summarized,created_at) VALUES
               ('u1','t','user','question 1',0,'2026-01-01T00:00:00Z'),
               ('a1','t','assistant','answer 1',1,'2026-01-01T00:00:01Z'),
               ('a2','t','assistant','answer 2',1,'2026-01-01T00:00:02Z'),
               ('a3','t','assistant','answer 3',0,'2026-01-01T00:00:03Z'),
               ('b1','u','assistant','other',1,'2026-01-01T00:00:01Z');
             INSERT INTO chat_summaries(id,session_id,summary,generation,source_msg_count,last_msg_id) VALUES
               ('s1','t','first',1,1,'a1'),('s2','t','second',2,1,'a2'),('s3','u','other',1,1,'b1');
             INSERT INTO chat_summary_messages(summary_id,message_id) VALUES
               ('s1','a1'),('s2','a2'),('s3','b1');",
        )?)
    })
    .unwrap();
    db
}

/// 残った要約と、行ごとの「要約済み」の印。
fn state(db: &Database) -> (String, String) {
    db.with_conn(|c| {
        Ok(c.query_row(
            "SELECT (SELECT coalesce(group_concat(id),'') FROM (SELECT id FROM chat_summaries ORDER BY id)),
                    (SELECT group_concat(id||'='||is_summarized) FROM (SELECT id,is_summarized FROM chat_messages ORDER BY id))",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })
    .unwrap()
}

fn request(ids: &[&str]) -> DeleteMessagesRequest {
    DeleteMessagesRequest {
        project_id: "p".into(),
        session_id: "t".into(),
        message_ids: ids.iter().map(|id| (*id).into()).collect(),
    }
}

#[test]
fn deleting_a_summarized_message_discards_its_generation_and_the_later_ones() {
    for (id, summaries, rest) in [
        ("a1", "s3", "a2=0,a3=0,b1=1,u1=0"),
        ("a2", "s1,s3", "a1=1,a3=0,b1=1,u1=0"),
    ] {
        let db = fixture();
        assert_eq!(delete_messages(&db, request(&[id])).unwrap().deleted, 1);
        assert_eq!(state(&db), (summaries.into(), rest.into()));
    }
    // 2 つの世代の元の行をまとめて消す時は、古い方の世代から捨てる。
    let db = fixture();
    delete_messages(&db, request(&["a1", "a2"])).unwrap();
    assert_eq!(state(&db), ("s3".into(), "a3=0,b1=1,u1=0".into()));

    let db = fixture();
    let by_ids = DeleteMessagesByIdsRequest {
        message_ids: vec!["a1".into(), "b1".into()],
    };
    assert_eq!(delete_messages_by_ids(&db, by_ids).unwrap().deleted, 2);
    assert_eq!(state(&db), (String::new(), "a2=0,a3=0,u1=0".into()));
}

/// 前の位置の返答 a0 が、後の世代に入っている会話。本文に差し込んだ返答は後から要約される。
fn interleaved() -> Database {
    let db = fixture();
    db.with_conn(|c| {
        Ok(c.execute_batch(
            "INSERT INTO chat_messages(id,session_id,role,content,is_summarized,created_at)
               VALUES('a0','t','assistant','answer 0',1,'2026-01-01T00:00:00.5Z');
             INSERT INTO chat_summary_messages(summary_id,message_id) VALUES('s2','a0');
             UPDATE chat_summaries SET source_msg_count=2 WHERE id='s2';",
        )?)
    })
    .unwrap();
    db
}

#[test]
fn a_reply_summarized_later_than_its_neighbours_discards_only_its_own_generation_onwards() {
    for (id, summaries, rest) in [
        ("a0", "s1,s3", "a1=1,a2=0,a3=0,b1=1,u1=0"),
        ("a1", "s3", "a0=0,a2=0,a3=0,b1=1,u1=0"),
    ] {
        let expected = (summaries.to_string(), rest.to_string());
        let db = interleaved();
        delete_messages(&db, request(&[id])).unwrap();
        assert_eq!(state(&db), expected, "{id}");

        let db = interleaved();
        db.with_conn(|c| Ok(c.execute("DELETE FROM chat_messages WHERE id=?1", [id])?))
            .unwrap();
        db.recover_open_time_state_without_schema_ddl().unwrap();
        assert_eq!(state(&db), expected, "{id}");
    }
}

#[test]
fn a_message_in_two_summaries_discards_from_the_older_one() {
    let db = fixture();
    db.with_conn(|c| {
        Ok(c.execute_batch(
            "INSERT INTO chat_summary_messages(summary_id,message_id) VALUES('s2','a1');
             UPDATE chat_summaries SET source_msg_count=2 WHERE id='s2';",
        )?)
    })
    .unwrap();
    delete_messages(&db, request(&["a1"])).unwrap();
    assert_eq!(state(&db), ("s3".into(), "a2=0,a3=0,b1=1,u1=0".into()));
}

#[test]
fn a_conversation_whose_generations_cannot_be_told_apart_discards_every_summary() {
    for (change, opening) in [
        ("UPDATE chat_summaries SET generation=1;", true),
        (
            "UPDATE chat_summaries SET generation=0 WHERE id='s1';",
            true,
        ),
        // 番号の重なりが、消す行の世代と別の所にある。
        (
            "INSERT INTO chat_summaries(id,session_id,summary,generation,source_msg_count)
               VALUES('s0','t','again',1,0);",
            true,
        ),
        // 要約済みの印だけがあり、紐づけが無い。
        (
            "DELETE FROM chat_summary_messages WHERE message_id='a2';
             UPDATE chat_summaries SET source_msg_count=0 WHERE id='s2';",
            false,
        ),
    ] {
        let expected = ("s3".to_string(), "a1=0,a3=0,b1=1,u1=0".to_string());
        let db = fixture();
        db.with_conn(|c| Ok(c.execute_batch(change)?)).unwrap();
        delete_messages(&db, request(&["a2"])).unwrap();
        assert_eq!(state(&db), expected, "{change}");

        if opening {
            let db = fixture();
            db.with_conn(|c| {
                c.execute_batch(change)?;
                Ok(c.execute("DELETE FROM chat_messages WHERE id='a2'", [])?)
            })
            .unwrap();
            db.recover_open_time_state_without_schema_ddl().unwrap();
            assert_eq!(state(&db), expected, "{change}");
        }
    }
}

#[test]
fn deleting_a_message_outside_the_summaries_keeps_them() {
    let db = fixture();
    assert_eq!(
        delete_messages(&db, request(&["a3", "u1"]))
            .unwrap()
            .deleted,
        2
    );
    assert_eq!(state(&db), ("s1,s2,s3".into(), "a1=1,a2=1,b1=1".into()));
}

#[test]
fn a_refused_deletion_keeps_the_summaries_and_marks() {
    let db = fixture();
    let before = state(&db);
    db.with_conn(|c| {
        Ok(c.execute_batch(
            "CREATE TRIGGER fixture_refusal BEFORE DELETE ON chat_messages
             WHEN OLD.id='a1' BEGIN SELECT RAISE(ABORT,'fixture'); END;",
        )?)
    })
    .unwrap();
    assert!(delete_messages(&db, request(&["a1"])).is_err());
    assert_eq!(state(&db), before);
}

/// 前の版で行だけを削除した会話を作る。紐づけは行と一緒に外れ、要約と印は残る。
fn deleted_before(ids: &str) -> Database {
    let db = fixture();
    db.with_conn(|c| {
        Ok(c.execute_batch(&format!("DELETE FROM chat_messages WHERE id IN ({ids});"))?)
    })
    .unwrap();
    db
}

#[test]
fn opening_discards_a_summary_whose_source_was_already_deleted_and_the_later_ones() {
    for (ids, summaries, marks) in [
        ("'a1'", "s3", "a2=0,a3=0,b1=1,u1=0"),
        ("'a2'", "s1,s3", "a1=1,a3=0,b1=1,u1=0"),
        ("'a3','u1'", "s1,s2,s3", "a1=1,a2=1,b1=1"),
    ] {
        let db = deleted_before(ids);
        for _ in 0..2 {
            db.recover_open_time_state_without_schema_ddl().unwrap();
            assert_eq!(state(&db), (summaries.into(), marks.into()), "{ids}");
        }
    }
}

#[test]
fn opening_keeps_a_summary_without_a_recorded_source_count() {
    let db = fixture();
    db.with_conn(|c| {
        Ok(c.execute_batch(
            "UPDATE chat_summaries SET source_msg_count=0 WHERE id='s1';
             DELETE FROM chat_messages WHERE id='a1';",
        )?)
    })
    .unwrap();
    let before = state(&db);
    db.recover_open_time_state_without_schema_ddl().unwrap();
    assert_eq!(state(&db), before);
}

#[test]
fn a_refused_cleanup_keeps_the_summaries_and_does_not_block_opening() {
    let db = deleted_before("'a1'");
    let before = state(&db);
    db.with_conn(|c| {
        Ok(c.execute_batch(
            "CREATE TRIGGER fixture_refusal BEFORE DELETE ON chat_summaries
             BEGIN SELECT RAISE(ABORT,'fixture'); END;",
        )?)
    })
    .unwrap();
    db.recover_open_time_state_without_schema_ddl().unwrap();
    assert_eq!(state(&db), before);
}
