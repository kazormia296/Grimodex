use crate::chat_typed_writes::{
    delete_messages, delete_messages_by_ids, DeleteMessagesByIdsRequest, DeleteMessagesRequest,
};
use crate::{test_support::current_schema_memory, Database};
use rusqlite::params;
use serde_json::{json, Value};

fn fixture() -> Database {
    let db = current_schema_memory().unwrap();
    db.with_conn(|c| {
        c.execute_batch(
            "INSERT INTO projects(id,title) VALUES('p','Work'),('q','Other');
             INSERT INTO chat_sessions(id,project_id) VALUES('t','p'),('u','q');
             INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES
               ('old','t','user','first','2026-01-01T00:00:00Z'),
               ('new','t','user','later','2026-01-02T00:00:00Z'),
               ('keep','t','user','surviving message','2026-01-03T00:00:00Z'),
               ('other','u','user','other','2026-01-01T00:00:00Z');
             INSERT INTO mastra_resources(id,project_id,working_memory)
               VALUES('r','p','author notes'),('s','q','other notes');",
        )?;
        for (thread, resource, source) in [("t", "r", "old"), ("u", "s", "other")] {
            for generation in 0..2 {
                c.execute(
                    "INSERT INTO mastra_observational_memory
                     (id,scope,thread_id,resource_id,created_at,updated_at,origin_type,generation_count,
                      active_observations,observed_message_ids_json,last_observed_at)
                     VALUES(?1,'thread',?2,?3,'2026-01-01','2026-01-01',?4,?5,'synopsis',?6,'2026-01-01T09:00:00+09:00')",
                    params![format!("{thread}-{generation}"),thread,resource,if generation==0 {"initial"} else {"reflection"},generation,json!([source]).to_string()],
                )?;
            }
            c.execute("INSERT INTO mastra_thread_metadata(session_id,metadata_json) VALUES(?1,?2)",
                params![thread,json!({"titlePinned":true,"mastra":{"unrelated":3,"om":{
                  "suggestedResponse":"cached task","lastObservedMessageCursor":{"id":source,"createdAt":"2026-01-01T00:00:00Z"}
                }}}).to_string()])?;
        }
        Ok(())
    }).unwrap();
    db
}

fn state(db: &Database, session: &str) -> (i64, Value, String) {
    db.with_conn(|c| {
        let (count, metadata, wm): (i64, String, String) = c.query_row(
            "SELECT (SELECT count(*) FROM mastra_observational_memory WHERE thread_id=m.session_id),
             m.metadata_json,r.working_memory FROM mastra_thread_metadata m
             JOIN chat_sessions s ON s.id=m.session_id JOIN mastra_resources r ON r.project_id=s.project_id
             WHERE m.session_id=?1",[session], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
        )?;
        Ok((count,serde_json::from_str(&metadata)?,wm))
    }).unwrap()
}

fn delete(db: &Database, id: &str) -> anyhow::Result<usize> {
    Ok(delete_messages(
        db,
        DeleteMessagesRequest {
            project_id: "p".into(),
            session_id: "t".into(),
            message_ids: vec![id.into()],
        },
    )?
    .deleted)
}

fn assert_purged(db: &Database) {
    assert_eq!(
        state(db, "t"),
        (
            0,
            json!({"titlePinned":true,"mastra":{"unrelated":3}}),
            "author notes".into()
        )
    );
}

#[test]
fn observed_message_deletion_purges_all_generations_and_only_its_thread_cache() {
    let db = fixture();
    let before = state(&db, "t");
    let other = state(&db, "u");
    assert_eq!(before.0, 2);
    assert_eq!(delete(&db, "missing").unwrap(), 0);
    assert_eq!(delete(&db, "new").unwrap(), 1);
    assert_eq!(state(&db, "t"), before);
    assert_eq!(delete(&db, "old").unwrap(), 1);
    assert_purged(&db);
    let remaining: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT content FROM chat_messages WHERE session_id='t'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(remaining, "surviving message");
    assert_eq!(state(&db, "u"), other);
}

#[test]
fn sdk_delete_uses_buffered_ids_and_ambiguous_evidence_conservatively() {
    for change in [
        "UPDATE mastra_observational_memory SET buffered_observation_chunks_json='[{\"messageIds\":[\"new\"]}]' WHERE id='t-0'",
        "UPDATE mastra_observational_memory SET observed_message_ids_json=NULL,last_observed_at=NULL WHERE id='t-0'",
        "UPDATE mastra_observational_memory SET last_observed_at='1' WHERE id='t-0'",
        "UPDATE mastra_observational_memory SET last_buffered_at_time='2026-01-02T01:00:00Z' WHERE id='t-0'",
        "UPDATE mastra_thread_metadata SET metadata_json=json_set(metadata_json,'$.mastra.om.lastObservedAt','2026-01-02T01:00:00Z') WHERE session_id='t'",
        "UPDATE mastra_thread_metadata SET metadata_json=json_set(metadata_json,'$.mastra.om.lastObservedMessageCursor.id','new') WHERE session_id='t'",
    ] {
        let db=fixture();
        db.with_conn(|c| Ok(c.execute_batch(change)?)).unwrap();
        let other=state(&db,"u");
        assert_eq!(delete_messages_by_ids(&db, DeleteMessagesByIdsRequest{ message_ids:vec!["new".into()] }).unwrap().deleted,1);
        assert_purged(&db);
        assert_eq!(state(&db,"u"),other);
    }
}

#[test]
fn a_refused_message_deletion_rolls_back_the_purge() {
    let db = fixture();
    let before = state(&db, "t");
    db.with_conn(|c| {
        Ok(c.execute_batch(
            "CREATE TRIGGER fixture_refusal BEFORE DELETE ON chat_messages
         WHEN OLD.id='old' BEGIN SELECT RAISE(ABORT,'fixture'); END;",
        )?)
    })
    .unwrap();
    assert!(delete(&db, "old").is_err());
    assert_eq!(state(&db, "t"), before);
    assert!(delete(&db, "other").is_err());
    assert_eq!(state(&db, "t"), before);
}
