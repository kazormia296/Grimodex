#![cfg(not(feature = "native-current-human-capture"))]

use grimodex_db::{agent_runs::scrub_snapshot_copy, gunzip_file, Database};
use rusqlite::{params, Connection};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

fn assert_copy(path: &Path) -> anyhow::Result<()> {
    let conn = Connection::open(path)?;
    assert_eq!(
        conn.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))?,
        "ok"
    );
    assert!(!conn.prepare("PRAGMA foreign_key_check")?.exists([])?);
    assert_eq!(
        conn.query_row("SELECT group_concat(id) FROM chat_messages", [], |r| r
            .get::<_, String>(
            0
        ))?,
        "origin"
    );
    assert!(!conn
        .prepare(
            "SELECT 1 FROM mastra_message_parts UNION ALL SELECT 1 FROM mastra_memory_vectors
             UNION ALL SELECT 1 FROM mastra_observational_memory
             UNION ALL SELECT 1 FROM chat_messages_fts WHERE chat_messages_fts MATCH 'indexedreply'",
        )?
        .exists([])?);
    Ok(())
}

#[test]
fn interrupted_rows_are_scrubbed_before_slimming_without_capture() -> anyhow::Result<()> {
    let dir = std::env::temp_dir().join(format!("mastra-rows-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir)?;
    let live = dir.join("live.db");
    let db = Database::new(&live)?;
    db.migrate()?;
    let checkpoint = json!({
        "turnId": "t", "lastStep": 0, "writtenMessageIds": ["origin", "duplicate", "reply"]
    });
    let text = serde_json::to_string(&checkpoint)?;
    let digest = format!("sha256:{}", hex::encode(Sha256::digest(text.as_bytes())));
    db.with_conn(|conn| {
        conn.execute_batch(
            r#"INSERT INTO projects(id) VALUES ('p');
               INSERT INTO chat_sessions(id,project_id) VALUES ('s','p');
               INSERT INTO chat_messages(id,session_id,role,content) VALUES
                   ('origin','s','user','request'),('duplicate','s','user','request'),
                   ('reply','s','assistant','indexedreply');
               INSERT INTO mastra_message_parts(message_id,parts_json)
                   VALUES ('reply','{"parts":[{"type":"reasoning","reasoning":"thought"}]}');
               INSERT INTO mastra_memory_vectors(index_name,id,vector,message_id)
                   VALUES ('idx','v',x'00','reply');
               INSERT INTO mastra_observational_memory(id,scope,thread_id,resource_id,created_at,
                   updated_at,origin_type,generation_count,active_observations,observed_message_ids_json)
                   VALUES ('o','thread','s','resource','now','now','initial',0,'indexedreply','["reply"]');
               CREATE TRIGGER check_scrub_order BEFORE DELETE ON chat_messages
               WHEN EXISTS(SELECT 1 FROM app_settings WHERE key='fts.slim_backup' AND value='1')
               BEGIN SELECT RAISE(ABORT, 'scrub before slim'); END;"#,
        )?;
        conn.execute(
            "INSERT INTO agent_runs(run_id,root_run_id,project_id,chat_session_id,turn_id,route,
                 origin_user_message_id,model_provider_id,model_id,endpoint_hash,execution_owner,
                 status,mastra_memory_turn,checkpoint,checkpoint_digest)
             VALUES ('r','r','p','s','t','mastra','origin','provider','model','hash','owner',
                 'interrupted',1,?1,?2)",
            params![text, digest],
        )?;
        Ok(())
    })?;
    let plain = dir.join("plain.db");
    db.backup_to(&plain)?;
    assert_copy(&plain)?;
    let gz = dir.join("backup.db.gz");
    db.backup_to(&gz)?;
    let unpacked = dir.join("unpacked.db");
    gunzip_file(&gz, &unpacked)?;
    assert_copy(&unpacked)?;
    assert!(db
        .lock()?
        .prepare("SELECT 1 FROM chat_messages_fts WHERE chat_messages_fts MATCH 'indexedreply'")?
        .exists([])?);
    drop(db);
    let copy = dir.join("staged.db");
    fs::copy(&live, &copy)?;
    scrub_snapshot_copy(&copy)?;
    assert_copy(&copy)?;
    fs::remove_dir_all(dir)?;
    Ok(())
}
