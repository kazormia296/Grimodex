//! NIR-1 DA-2b CW (K3/2 "chat の書込みの入口" rows 4-8, CW conditions 1-5,
//! Positive (8), Negative (27); DR-DA2-50): the typed Native chat writers.
//!
//! Condition map (the DR keeps the same table):
//! * 1 (place, arguments, results): `*_scope_*`, `*_rejects_invalid_*`,
//!   `results_are_counts_only`.
//! * 2 (nothing inserted, surviving rows unchanged, three record keys only):
//!   `rename_writes_only_title_manual_and_updated_at`,
//!   `metadata_record_keeps_other_keys_and_message_versions`,
//!   `metadata_record_rejects_other_keys_without_writing`,
//!   `no_writer_inserts_a_row`.
//! * 3 (effects through the existing foreign keys and canonical triggers):
//!   `message_delete_follows_foreign_keys_and_canonical_triggers`,
//!   `session_delete_and_clear_cascade_and_keep_attempts_and_feed`.
//! * 4 (unterminated attempts refuse deletion, nothing deleted):
//!   `pending_attempt_refuses_every_deletion_and_deletes_nothing`,
//!   `terminal_attempt_allows_deletion`.
//! * 5 (unrestricted results unchanged, D-11 (a)):
//!   `typed_writers_match_the_current_generic_sql_results`.
#![cfg(feature = "native-current-human-capture")]

#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::chat_typed_writes::{
    clear_project_history, delete_messages, delete_session, record_message_metadata,
    record_resume_mark, refusal_of, rename_session, ChatWriteRefusal, ClearProjectHistoryRequest,
    DeleteMessagesRequest, DeleteSessionRequest, RecordMessageMetadataRequest,
    RenameSessionRequest, ResumeMark, ResumeMarkRequest,
};
use grimodex_db::Database;
use rusqlite::params;
use serde_json::{json, Map, Value};

const DIGEST: &str = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const THINKING_METADATA: &str =
    r#"{"thinking_blocks":[{"type":"thinking","text":"t"}],"other":{"b":2,"a":1}}"#;

/// Two projects. `s1` (p1, scene-bound) has messages m1 (user, captured and
/// versioned), m2 (assistant, with thinking metadata) and m3 (system); `s2`
/// (p1) has m4; `s3` belongs to p2 and has m5.
fn fixture() -> Database {
    let db = test_support::current_schema_memory().expect("current-schema fixture");
    db.with_conn(|conn| {
        conn.execute_batch(&format!(
            "INSERT INTO projects (id, title) VALUES ('p1', 'One'), ('p2', 'Two');
             INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, version)
               VALUES ('scene-1', 'p1', 'scene', 'Scene', 'a0', 0);
             INSERT INTO chat_sessions (id, project_id, node_id, title, model, created_at, updated_at)
               VALUES ('s1', 'p1', 'scene-1', 'First', 'm', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
                      ('s2', 'p1', NULL, 'Second', 'm', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
                      ('s3', 'p2', NULL, 'Other', 'm', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
             INSERT INTO chat_messages (id, session_id, role, content, metadata, created_at)
               VALUES ('m1', 's1', 'user', 'question', NULL, '2026-01-01T00:00:01.000Z'),
                      ('m2', 's1', 'assistant', 'answer', '{THINKING_METADATA}', '2026-01-01T00:00:02.000Z'),
                      ('m3', 's1', 'system', 'note', '', '2026-01-01T00:00:03.000Z'),
                      ('m4', 's2', 'user', 'second', '{{\"keep\":true}}', '2026-01-01T00:00:04.000Z'),
                      ('m5', 's3', 'user', 'other', NULL, '2026-01-01T00:00:05.000Z');
             INSERT INTO chat_message_prompts (message_id, system_prompt) VALUES ('m2', 'p');
             INSERT INTO codex_entries (id, project_id, name, source_chat_message_id)
               VALUES ('codex-1', 'p1', 'Entry', 'm2');
             INSERT INTO chat_session_pinned_codex (id, session_id, codex_entry_id)
               VALUES ('pin-1', 's1', 'codex-1');
             INSERT INTO snippets (id, project_id, title, source_chat_message_id)
               VALUES ('snippet-1', 'p1', 'Snip', 'm2');
             INSERT INTO chat_summaries (id, session_id, summary) VALUES ('summary-1', 's1', 'sum');
             INSERT INTO chat_summary_messages (summary_id, message_id) VALUES ('summary-1', 'm2');
             INSERT INTO chat_message_chunks
                 (message_id, session_id, project_id, role, text, embedding, embedding_dim,
                  model_id, content_hash, chunker_version, created_at, updated_at)
               VALUES ('m2', 's1', 'p1', 'assistant', 'answer', X'00', 1, 'model', 'h', 'v', 1, 1);
             INSERT INTO map_boards (id, project_id) VALUES ('board-1', 'p1');
             INSERT INTO map_stickies (id, board_id, body, source_chat_message_id)
               VALUES ('sticky-1', 'board-1', '{{}}', 'm2');
             INSERT INTO change_events (project_id, domain, op_type, entity_id, payload, session_id, sequence, timestamp, prev_hash, hash)
               VALUES ('p1', 'chat', 'chat.message.add', 'm1', '{{\"content\":\"question\"}}', 'timelapse', 1, 1, '', 'h');"
        ))?;
        Ok(())
    })
    .expect("seed chat fixture");
    // Only a Human row can carry a captured version.
    grimodex_db::nir1_generation::bind_human_message(&db, "p1", "s1", "m1", 1_790_000_000_000)
        .expect("bind m1 version");
    let version_id: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT id FROM nir1_generation_message_versions WHERE message_id = 'm1'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("m1 version");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO nir1_chat_input_captures
                (capture_id, project_id, chat_session_id, scene_id, submission_id,
                 submission_digest, message_id, message_version_id, owner_json, state, created_at_ms)
             VALUES ('capture-1', 'p1', 's1', 'scene-1', 'submission-1', ?1, 'm1', ?2, '{}',
                     'current', 1790000000000)",
            params![DIGEST, version_id],
        )?;
        conn.execute(
            "INSERT INTO nir1_chat_input_submission_keys
                (submission_id, capture_id, submission_digest, created_at_ms)
             VALUES ('submission-1', 'capture-1', ?1, 1790000000000)",
            params![DIGEST],
        )?;
        Ok(())
    })
    .expect("seed capture");
    db
}

fn insert_attempt(db: &Database, id: &str, session: &str, terminal: bool) {
    let project = scalar(
        db,
        &format!("SELECT project_id FROM chat_sessions WHERE id = '{session}'"),
    )
    .expect("attempt session");
    insert_attempt_in(db, id, &project, session, terminal);
}

/// An attempt whose own `project_id` column is `project` (the session's
/// project unless a test sets another one on purpose).
fn insert_attempt_in(db: &Database, id: &str, project: &str, session: &str, terminal: bool) {
    db.with_conn(|conn| {
        let (terminal_json, terminal_digest, completed): (Option<&str>, Option<&str>, Option<i64>) =
            if terminal {
                (Some("{}"), Some("d"), Some(3))
            } else {
                (None, None, None)
            };
        conn.execute(
            "INSERT INTO nir1_generation_attempts
                (id, project_id, session_id, binding_json, payload_digest, input_digest,
                 created_at_ms, expires_at_ms, terminal_json, terminal_digest, completed_at_ms)
             VALUES (?1, ?6, ?2, '{}', 'pd', 'id', 1, 2, ?3, ?4, ?5)",
            params![
                id,
                session,
                terminal_json,
                terminal_digest,
                completed,
                project
            ],
        )?;
        Ok(())
    })
    .expect("seed attempt");
}

/// Every row the writers can touch, as text, for before/after comparisons.
fn dump(db: &Database) -> Vec<String> {
    let queries = [
        "SELECT id, project_id, node_id, codex_anchor_id, snippet_anchor_id, title, title_manual, model, created_at, updated_at FROM chat_sessions ORDER BY id",
        "SELECT id, session_id, role, content, metadata, created_at FROM chat_messages ORDER BY id",
        "SELECT message_id FROM chat_message_prompts ORDER BY message_id",
        "SELECT id, session_id FROM chat_session_pinned_codex ORDER BY id",
        "SELECT capture_id, message_id, state FROM nir1_chat_input_captures ORDER BY capture_id",
        "SELECT message_id, invalidated FROM nir1_generation_message_versions ORDER BY message_id",
        "SELECT id, source_chat_message_id FROM codex_entries ORDER BY id",
        "SELECT id, source_chat_message_id FROM map_stickies ORDER BY id",
        "SELECT id, session_id, terminal_json FROM nir1_generation_attempts ORDER BY id",
        // The typed deletions add one source-unlink record that the generic SQL
        // never wrote; it is counted on its own.
        "SELECT entity_id, op_type, payload FROM change_events WHERE op_type <> 'chat.source-unlink' ORDER BY sequence",
        "SELECT id, session_id, summary FROM chat_summaries ORDER BY id",
        "SELECT summary_id, message_id FROM chat_summary_messages ORDER BY summary_id, message_id",
        "SELECT message_id, session_id, project_id FROM chat_message_chunks ORDER BY message_id",
        "SELECT id FROM chat_messages_fts_docsize ORDER BY id",
        "SELECT rowid, content FROM chat_messages_fts_en ORDER BY rowid",
        "SELECT id, source_chat_message_id FROM snippets ORDER BY id",
        "SELECT submission_id, capture_id FROM nir1_chat_input_submission_keys ORDER BY submission_id",
    ];
    db.with_conn(|conn| {
        let mut out = Vec::new();
        for sql in queries {
            let mut statement = conn.prepare(sql)?;
            let columns = statement.column_count();
            let rows = statement.query_map([], |row| {
                let mut cells = Vec::with_capacity(columns);
                for index in 0..columns {
                    let value: rusqlite::types::Value = row.get(index)?;
                    cells.push(format!("{value:?}"));
                }
                Ok(cells.join("|"))
            })?;
            for row in rows {
                out.push(format!("{sql}: {}", row?));
            }
        }
        Ok(out)
    })
    .expect("dump rows")
}

fn count(db: &Database, sql: &str) -> i64 {
    db.with_conn(|conn| Ok(conn.query_row(sql, [], |row| row.get(0))?))
        .expect("count")
}

fn scalar(db: &Database, sql: &str) -> Option<String> {
    db.with_conn(|conn| Ok(conn.query_row(sql, [], |row| row.get(0))?))
        .expect("scalar")
}

fn assert_refused<T: std::fmt::Debug>(result: anyhow::Result<T>, expected: ChatWriteRefusal) {
    let error = result.expect_err("expected a typed refusal");
    assert_eq!(refusal_of(&error), Some(expected), "{error:#}");
    assert_eq!(
        format!("{error}"),
        format!("CHAT_WRITE_REFUSED:{}", expected.code())
    );
}

fn delete_request(session: &str, ids: &[&str]) -> DeleteMessagesRequest {
    DeleteMessagesRequest {
        project_id: "p1".into(),
        session_id: session.into(),
        message_ids: ids.iter().map(|id| id.to_string()).collect(),
    }
}

fn patch(value: Value) -> Map<String, Value> {
    value.as_object().expect("patch object").clone()
}

#[test]
fn message_delete_follows_foreign_keys_and_canonical_triggers() {
    let db = fixture();
    let deleted = delete_messages(&db, delete_request("s1", &["m1", "m2", "missing"]))
        .expect("delete messages");
    assert_eq!(deleted.deleted, 2);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM chat_messages WHERE id IN ('m1','m2')"
        ),
        0
    );
    // Canonical triggers: capture removed, versions invalidated, provenance
    // nulled; foreign keys: prompt cascaded, sticky provenance SET NULL.
    assert_eq!(
        count(&db, "SELECT count(*) FROM nir1_chat_input_captures"),
        0
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM nir1_generation_message_versions WHERE invalidated = 0 AND message_id IN ('m1','m2')"),
        0
    );
    assert_eq!(
        scalar(&db, "SELECT source_chat_message_id FROM codex_entries"),
        None
    );
    assert_eq!(
        scalar(&db, "SELECT source_chat_message_id FROM map_stickies"),
        None
    );
    assert_eq!(count(&db, "SELECT count(*) FROM chat_message_prompts"), 0);
    assert_eq!(
        scalar(&db, "SELECT source_chat_message_id FROM snippets"),
        None
    );
    assert_eq!(count(&db, "SELECT count(*) FROM chat_summary_messages"), 0);
    assert_eq!(count(&db, "SELECT count(*) FROM chat_message_chunks"), 0);
    assert_eq!(
        count(&db, "SELECT count(*) FROM chat_messages_fts_en WHERE rowid IN (SELECT rowid FROM chat_messages)"),
        count(&db, "SELECT count(*) FROM chat_messages_fts_en")
    );
    // The timelapse copy and the surviving rows stay.
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM change_events WHERE op_type = 'chat.message.add'"
        ),
        1
    );
    assert_eq!(count(&db, "SELECT count(*) FROM chat_messages"), 3);
}

#[test]
fn session_delete_and_clear_cascade_and_keep_attempts_and_feed() {
    let db = fixture();
    insert_attempt(&db, "attempt-done", "s1", true);
    assert_eq!(
        delete_session(
            &db,
            DeleteSessionRequest {
                project_id: "p1".into(),
                session_id: "s1".into()
            }
        )
        .expect("delete session")
        .deleted,
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM chat_messages WHERE session_id = 's1'"
        ),
        0
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM chat_session_pinned_codex"),
        0
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM nir1_chat_input_captures"),
        0
    );
    // The canonical triggers also run for the messages the session's
    // cascade removes: versions invalidated, provenance nulled.
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM nir1_generation_message_versions WHERE invalidated = 0"
        ),
        0
    );
    assert_eq!(
        scalar(&db, "SELECT source_chat_message_id FROM snippets"),
        None
    );
    assert_eq!(
        scalar(&db, "SELECT source_chat_message_id FROM codex_entries"),
        None
    );
    assert_eq!(count(&db, "SELECT count(*) FROM chat_summaries"), 0);
    // Attempts have no foreign key to the session; the feed is not rewritten.
    assert_eq!(
        count(&db, "SELECT count(*) FROM nir1_generation_attempts"),
        1
    );
    // One record for the rows that lost their chat source (CW condition 8),
    // holding the ids of those rows only.
    assert_eq!(count(&db, "SELECT count(*) FROM change_events"), 2);
    assert_eq!(
        scalar(
            &db,
            "SELECT payload FROM change_events WHERE op_type = 'chat.source-unlink'"
        )
        .as_deref(),
        Some(r#"{"codexEntryIds":["codex-1"],"snippetIds":["snippet-1"]}"#)
    );

    let cleared = clear_project_history(
        &db,
        ClearProjectHistoryRequest {
            project_id: "p1".into(),
        },
    )
    .expect("clear history");
    assert_eq!(cleared.deleted_sessions, 1);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM chat_sessions WHERE project_id = 'p1'"
        ),
        0
    );
    // The other project is untouched.
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM chat_sessions WHERE project_id = 'p2'"
        ),
        1
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM chat_messages WHERE id = 'm5'"),
        1
    );
    // Nothing linked is left, so clearing the history records nothing more.
    assert_eq!(count(&db, "SELECT count(*) FROM change_events"), 2);
}

#[test]
fn pending_attempt_refuses_every_deletion_and_deletes_nothing() {
    let db = fixture();
    insert_attempt(&db, "attempt-pending", "s1", false);
    let before = dump(&db);
    assert_refused(
        delete_messages(&db, delete_request("s1", &["m2"])),
        ChatWriteRefusal::GenerationPending,
    );
    assert_refused(
        delete_session(
            &db,
            DeleteSessionRequest {
                project_id: "p1".into(),
                session_id: "s1".into(),
            },
        ),
        ChatWriteRefusal::GenerationPending,
    );
    assert_refused(
        clear_project_history(
            &db,
            ClearProjectHistoryRequest {
                project_id: "p1".into(),
            },
        ),
        ChatWriteRefusal::GenerationPending,
    );
    assert_eq!(dump(&db), before, "a refused deletion must remove nothing");
    // Another session of the project and the other operations still work.
    assert_eq!(
        delete_messages(&db, delete_request("s2", &["m4"]))
            .expect("s2")
            .deleted,
        1
    );
    assert_eq!(
        rename_session(
            &db,
            RenameSessionRequest {
                project_id: "p1".into(),
                session_id: "s1".into(),
                title: "Renamed".into()
            }
        )
        .expect("rename while pending")
        .updated,
        1
    );
    assert_eq!(
        record_message_metadata(
            &db,
            RecordMessageMetadataRequest {
                project_id: "p1".into(),
                message_id: "m2".into(),
                patch: patch(json!({ "insertedToEditor": true })),
            }
        )
        .expect("record while pending")
        .updated,
        1
    );
}

#[test]
fn terminal_attempt_allows_deletion() {
    let db = fixture();
    insert_attempt(&db, "attempt-done", "s1", true);
    assert_eq!(
        delete_messages(&db, delete_request("s1", &["m3"]))
            .expect("delete")
            .deleted,
        1
    );
    assert_eq!(
        clear_project_history(
            &db,
            ClearProjectHistoryRequest {
                project_id: "p1".into()
            }
        )
        .expect("clear")
        .deleted_sessions,
        2
    );
}

#[test]
fn deletion_scope_is_bound_to_project_and_session() {
    let db = fixture();
    let before = dump(&db);
    // A message of another session, and of another project's session.
    assert_refused(
        delete_messages(&db, delete_request("s1", &["m2", "m4"])),
        ChatWriteRefusal::ScopeMismatch,
    );
    assert_refused(
        delete_messages(&db, delete_request("s3", &["m5"])),
        ChatWriteRefusal::ScopeMismatch,
    );
    assert_refused(
        delete_session(
            &db,
            DeleteSessionRequest {
                project_id: "p1".into(),
                session_id: "s3".into(),
            },
        ),
        ChatWriteRefusal::ScopeMismatch,
    );
    assert_refused(
        rename_session(
            &db,
            RenameSessionRequest {
                project_id: "p1".into(),
                session_id: "s3".into(),
                title: "x".into(),
            },
        ),
        ChatWriteRefusal::ScopeMismatch,
    );
    assert_refused(
        record_message_metadata(
            &db,
            RecordMessageMetadataRequest {
                project_id: "p1".into(),
                message_id: "m5".into(),
                patch: patch(json!({ "insertedToEditor": true })),
            },
        ),
        ChatWriteRefusal::ScopeMismatch,
    );
    assert_eq!(dump(&db), before);
    // Missing rows are not an error, as with the current generic SQL.
    assert_eq!(
        delete_session(
            &db,
            DeleteSessionRequest {
                project_id: "p1".into(),
                session_id: "gone".into()
            }
        )
        .expect("missing session")
        .deleted,
        0
    );
    assert_eq!(
        delete_messages(&db, delete_request("gone", &["also-gone"]))
            .expect("missing")
            .deleted,
        0
    );
}

#[test]
fn writers_reject_invalid_requests_without_writing() {
    let db = fixture();
    let before = dump(&db);
    assert_refused(
        delete_messages(&db, delete_request("s1", &[])),
        ChatWriteRefusal::InvalidRequest,
    );
    let too_many: Vec<String> = (0..10_001).map(|index| format!("id-{index}")).collect();
    assert_refused(
        delete_messages(
            &db,
            DeleteMessagesRequest {
                project_id: "p1".into(),
                session_id: "s1".into(),
                message_ids: too_many,
            },
        ),
        ChatWriteRefusal::InvalidRequest,
    );
    assert_refused(
        delete_messages(&db, delete_request("s1", &[""])),
        ChatWriteRefusal::InvalidRequest,
    );
    assert_refused(
        rename_session(
            &db,
            RenameSessionRequest {
                project_id: "p1".into(),
                session_id: "s1".into(),
                title: "x".repeat(4097),
            },
        ),
        ChatWriteRefusal::InvalidRequest,
    );
    assert_refused(
        clear_project_history(
            &db,
            ClearProjectHistoryRequest {
                project_id: String::new(),
            },
        ),
        ChatWriteRefusal::InvalidRequest,
    );
    for bad in [
        json!({}),
        json!({ "extractedCodex": "codex-1" }),
        json!({ "extractedCodex": [1] }),
        json!({ "extractedSnippets": [""] }),
        json!({ "insertedToEditor": "yes" }),
    ] {
        assert_refused(
            record_message_metadata(
                &db,
                RecordMessageMetadataRequest {
                    project_id: "p1".into(),
                    message_id: "m2".into(),
                    patch: patch(bad),
                },
            ),
            ChatWriteRefusal::InvalidRequest,
        );
    }
    assert_eq!(dump(&db), before);
}

#[test]
fn rename_writes_only_title_manual_and_updated_at() {
    let db = fixture();
    let before = dump(&db);
    let updated = rename_session(
        &db,
        RenameSessionRequest {
            project_id: "p1".into(),
            session_id: "s1".into(),
            title: "新しい題".into(),
        },
    )
    .expect("rename");
    assert_eq!(updated.updated, 1);
    let row: (String, i64, String, Option<String>, String, String) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT title, title_manual, updated_at, node_id, model, created_at FROM chat_sessions WHERE id = 's1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
            )?)
        })
        .expect("read session");
    assert_eq!(row.0, "新しい題");
    assert_eq!(row.1, 1);
    // `Date.prototype.toISOString()` shape.
    assert_eq!(row.2.len(), 24, "{}", row.2);
    assert!(
        row.2.ends_with('Z') && row.2.as_bytes()[10] == b'T',
        "{}",
        row.2
    );
    assert_eq!(
        (row.3.as_deref(), row.4.as_str(), row.5.as_str()),
        (Some("scene-1"), "m", "2026-01-01T00:00:00.000Z")
    );
    // Nothing else changed: messages, versions, captures.
    let after = dump(&db);
    let unchanged = |rows: &[String]| -> Vec<String> {
        rows.iter()
            .filter(|row| !row.starts_with("SELECT id, project_id, node_id"))
            .cloned()
            .collect()
    };
    assert_eq!(unchanged(&after), unchanged(&before));
}

#[test]
fn metadata_record_keeps_other_keys_and_message_versions() {
    let db = fixture();
    let updated = record_message_metadata(
        &db,
        RecordMessageMetadataRequest {
            project_id: "p1".into(),
            message_id: "m2".into(),
            patch: patch(json!({ "extractedCodex": ["codex-1"], "insertedToEditor": true })),
        },
    )
    .expect("record");
    assert_eq!(updated.updated, 1);
    // The same text as the renderer's JSON.stringify({ ...existing, ...update }).
    assert_eq!(
        scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some(
            r#"{"thinking_blocks":[{"type":"thinking","text":"t"}],"other":{"b":2,"a":1},"extractedCodex":["codex-1"],"insertedToEditor":true}"#
        )
    );
    // Replacing an existing key keeps its position.
    record_message_metadata(
        &db,
        RecordMessageMetadataRequest {
            project_id: "p1".into(),
            message_id: "m2".into(),
            patch: patch(json!({ "extractedCodex": ["codex-2", "codex-3"] })),
        },
    )
    .expect("replace record");
    assert_eq!(
        scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some(
            r#"{"thinking_blocks":[{"type":"thinking","text":"t"}],"other":{"b":2,"a":1},"extractedCodex":["codex-2","codex-3"],"insertedToEditor":true}"#
        )
    );
    // NULL and '' start from an empty object.
    for message in ["m1", "m3"] {
        record_message_metadata(
            &db,
            RecordMessageMetadataRequest {
                project_id: "p1".into(),
                message_id: message.into(),
                patch: patch(json!({ "extractedSnippets": ["snippet-1"] })),
            },
        )
        .expect("record on empty metadata");
        assert_eq!(
            scalar(
                &db,
                &format!("SELECT metadata FROM chat_messages WHERE id = '{message}'")
            )
            .as_deref(),
            Some(r#"{"extractedSnippets":["snippet-1"]}"#)
        );
    }
    // The record never invalidates a message version (CW condition 2).
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM nir1_generation_message_versions WHERE invalidated = 1"
        ),
        0
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM nir1_chat_input_captures WHERE state = 'current'"
        ),
        1
    );
    // A missing message updates nothing, as before.
    assert_eq!(
        record_message_metadata(
            &db,
            RecordMessageMetadataRequest {
                project_id: "p1".into(),
                message_id: "gone".into(),
                patch: patch(json!({ "insertedToEditor": true })),
            }
        )
        .expect("missing message")
        .updated,
        0
    );
}

#[test]
fn metadata_record_rejects_other_keys_without_writing() {
    let db = fixture();
    let before = dump(&db);
    for bad in [
        json!({ "thinking_blocks": [] }),
        json!({ "insertedToEditor": true, "role": "assistant" }),
        json!({ "keep": false }),
        json!({ "stop_reason": "approval_timeout" }),
        json!({ "insertedToEditor": true, "resuming": true }),
    ] {
        assert_refused(
            record_message_metadata(
                &db,
                RecordMessageMetadataRequest {
                    project_id: "p1".into(),
                    message_id: "m2".into(),
                    patch: patch(bad),
                },
            ),
            ChatWriteRefusal::MetadataKeyNotAllowed,
        );
    }
    assert_eq!(dump(&db), before, "a refused record must write nothing");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE chat_messages SET metadata = '[1]' WHERE id = 'm4'",
            [],
        )?;
        Ok(())
    })
    .expect("seed non-object metadata");
    assert_refused(
        record_message_metadata(
            &db,
            RecordMessageMetadataRequest {
                project_id: "p1".into(),
                message_id: "m4".into(),
                patch: patch(json!({ "insertedToEditor": true })),
            },
        ),
        ChatWriteRefusal::MetadataUnreadable,
    );
    assert_eq!(
        scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm4'").as_deref(),
        Some("[1]")
    );
}

fn resume_mark(kind: ResumeMark) -> ResumeMarkRequest {
    ResumeMarkRequest {
        kind,
        project_id: "p1".into(),
        session_id: "s1".into(),
        message_id: "m2".into(),
    }
}

fn set_resume_metadata(db: &Database, metadata: Option<&str>) {
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE chat_messages SET metadata = ?1 WHERE id = 'm2'",
            [metadata],
        )?;
        Ok(())
    })
    .expect("seed resume metadata");
}

#[test]
fn resume_marks_change_only_metadata_and_refuse_replays() {
    let db = fixture();
    let before = dump(&db);
    set_resume_metadata(
        &db,
        Some(
            r#"{"thinking_blocks":[{"type":"thinking","text":"t"}],"other":{"b":2,"a":1},"stop_reason":"approval_timeout"}"#,
        ),
    );
    for (kind, expected) in [
        (
            ResumeMark::BeginResume,
            r#"{"thinking_blocks":[{"type":"thinking","text":"t"}],"other":{"b":2,"a":1},"resuming":true}"#,
        ),
        (ResumeMark::ClearResuming, THINKING_METADATA),
    ] {
        assert_eq!(
            record_resume_mark(&db, resume_mark(kind)).unwrap().updated,
            1
        );
        assert_eq!(
            scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").as_deref(),
            Some(expected)
        );
        let current = dump(&db);
        assert_refused(
            record_resume_mark(&db, resume_mark(kind)),
            ChatWriteRefusal::NotApplicable,
        );
        assert_eq!(dump(&db), current);
    }
    assert_eq!(dump(&db), before);
    set_resume_metadata(&db, Some(r#"{"resuming":1,"stopped":true}"#));
    assert_eq!(
        record_resume_mark(&db, resume_mark(ResumeMark::ClearResuming))
            .unwrap()
            .updated,
        1
    );
    assert_eq!(
        scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some(r#"{"stopped":true}"#)
    );
}

#[test]
fn resume_marks_reject_wrong_scope_and_unrecognized_metadata() {
    let db = fixture();
    let timeout = r#"{"stopped":true,"stop_reason":"approval_timeout"}"#;
    set_resume_metadata(&db, Some(timeout));
    for kind in [ResumeMark::BeginResume, ResumeMark::ClearResuming] {
        for (project, session, message) in [
            ("p2", "s1", "m2"),
            ("p1", "s2", "m2"),
            ("p1", "s1", "m1"),
            ("p1", "s1", "m3"),
            ("p1", "s1", "missing"),
        ] {
            let before = dump(&db);
            let request = ResumeMarkRequest {
                kind,
                project_id: project.into(),
                session_id: session.into(),
                message_id: message.into(),
            };
            assert_refused(
                record_resume_mark(&db, request),
                ChatWriteRefusal::ScopeMismatch,
            );
            assert_eq!(dump(&db), before);
        }
    }
    for (metadata, kind, reason) in [
        (
            None,
            ResumeMark::BeginResume,
            ChatWriteRefusal::NotApplicable,
        ),
        (
            Some("{}"),
            ResumeMark::BeginResume,
            ChatWriteRefusal::NotApplicable,
        ),
        (
            Some(r#"{"stop_reason":"cancelled"}"#),
            ResumeMark::BeginResume,
            ChatWriteRefusal::NotApplicable,
        ),
        (
            Some(r#"{"stop_reason":"approval_timeout","resuming":true}"#),
            ResumeMark::BeginResume,
            ChatWriteRefusal::NotApplicable,
        ),
        (
            Some(r#"{"resuming":"true"}"#),
            ResumeMark::ClearResuming,
            ChatWriteRefusal::NotApplicable,
        ),
        (
            Some(r#"{"resuming":"1"}"#),
            ResumeMark::ClearResuming,
            ChatWriteRefusal::NotApplicable,
        ),
        (
            Some("{"),
            ResumeMark::BeginResume,
            ChatWriteRefusal::MetadataUnreadable,
        ),
        (
            Some("{\"resuming\":true}\0garbage"),
            ResumeMark::ClearResuming,
            ChatWriteRefusal::MetadataUnreadable,
        ),
        (
            Some("[1]"),
            ResumeMark::ClearResuming,
            ChatWriteRefusal::MetadataUnreadable,
        ),
        (
            Some("null"),
            ResumeMark::BeginResume,
            ChatWriteRefusal::MetadataUnreadable,
        ),
        (
            Some(r#"{"stop_reason":"approval_timeout","stop_reason":"cancelled"}"#),
            ResumeMark::BeginResume,
            ChatWriteRefusal::MetadataUnreadable,
        ),
        (
            Some(r#"{"resuming":true,"other":[{"a":1,"\u0061":2}]}"#),
            ResumeMark::ClearResuming,
            ChatWriteRefusal::MetadataUnreadable,
        ),
        (
            Some(r#"{"resuming":true,"resuming\u0000other":3}"#),
            ResumeMark::ClearResuming,
            ChatWriteRefusal::MetadataUnreadable,
        ),
    ] {
        set_resume_metadata(&db, metadata);
        assert_refused(record_resume_mark(&db, resume_mark(kind)), reason);
        assert_eq!(
            scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").as_deref(),
            metadata
        );
    }
}

#[test]
fn concurrent_resume_transitions_commit_once() {
    let db = fixture();
    set_resume_metadata(
        &db,
        Some(r#"{"stopped":true,"stop_reason":"approval_timeout"}"#),
    );
    for kind in [ResumeMark::BeginResume, ResumeMark::ClearResuming] {
        let barrier = std::sync::Barrier::new(2);
        let attempt = || {
            barrier.wait();
            record_resume_mark(&db, resume_mark(kind))
        };
        let (first, second) = std::thread::scope(|scope| {
            let first = scope.spawn(attempt);
            let second = attempt();
            (first.join().unwrap(), second)
        });
        match (first, second) {
            (Ok(updated), Err(error)) | (Err(error), Ok(updated)) => {
                assert_eq!(updated.updated, 1);
                assert_eq!(refusal_of(&error), Some(ChatWriteRefusal::NotApplicable));
            }
            other => panic!("one transition may commit: {other:?}"),
        }
    }
    assert_eq!(
        scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some(r#"{"stopped":true}"#)
    );
}

#[test]
fn mastra_save_replaces_the_resume_mark_on_the_same_row() {
    use grimodex_db::mastra_memory::{message_write, MessageWriteCommand};

    let db = fixture();
    set_resume_metadata(&db, Some(r#"{"stop_reason":"approval_timeout"}"#));
    let save = |text: &str| {
        let sdk_save: MessageWriteCommand = serde_json::from_value(json!({
            "operation": "save",
            "messages": [{
                "id": "m2", "threadId": "s1", "role": "assistant",
                "createdAt": "2026-01-01T00:00:02.000Z",
                "content": {
                    "format": 2, "parts": [{"type": "text", "text": text}],
                    "metadata": {"finalized": true}
                }
            }]
        }))
        .unwrap();
        message_write(&db, sdk_save).unwrap();
    };
    record_resume_mark(&db, resume_mark(ResumeMark::BeginResume)).unwrap();
    // 作者の本文が残る場合も、部品を本文に合わせた場合も、finalized だけでは再開の印を外さない。
    for text in ["finished", "answer"] {
        save(text);
        assert_eq!(
            scalar(&db, "SELECT content FROM chat_messages WHERE id = 'm2'").as_deref(),
            Some("answer")
        );
        let raw = scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&raw).unwrap(),
            json!({"finalized": true, "resuming": true})
        );
    }
    save("answer finished");
    for kind in [ResumeMark::BeginResume, ResumeMark::ClearResuming] {
        assert_refused(
            record_resume_mark(&db, resume_mark(kind)),
            ChatWriteRefusal::NotApplicable,
        );
    }
    assert_eq!(
        scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some(r#"{"finalized":true}"#)
    );
    assert_eq!(
        scalar(&db, "SELECT content FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some("answer finished")
    );
}

#[test]
fn mastra_save_keeps_a_trimmed_author_text_when_its_parts_are_longer() {
    use grimodex_db::mastra_memory::{message_write, MessageWriteCommand};

    let db = fixture();
    let completion = || -> MessageWriteCommand {
        serde_json::from_value(json!({
            "operation": "save",
            "messages": [{
                "id": "m2", "threadId": "s1", "role": "assistant",
                "createdAt": "2026-01-01T00:00:02.000Z",
                "content": {"format": 2, "parts": [{"type": "text", "text": "answer and the rest"}]}
            }]
        })).unwrap()
    };
    message_write(&db, completion()).unwrap();
    db.with_conn(|conn| {
        conn.execute("UPDATE chat_messages SET content = 'answer' WHERE id = 'm2'", [])?;
        Ok(())
    })
    .expect("author trims the reply");
    message_write(&db, completion()).unwrap();
    assert_eq!(
        scalar(&db, "SELECT content FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some("answer")
    );
}

#[test]
fn mastra_save_takes_the_completion_when_the_screen_text_is_its_prefix() {
    use grimodex_db::mastra_memory::{message_write, MessageWriteCommand};

    let db = fixture();
    let sdk_save: MessageWriteCommand = serde_json::from_value(json!({
        "operation": "save",
        "messages": [{
            "id": "m2", "threadId": "s1", "role": "assistant",
            "createdAt": "2026-01-01T00:00:02.000Z",
            "content": {"format": 2, "parts": [{"type": "text", "text": "answer and the rest"}]}
        }]
    })).unwrap();
    message_write(&db, sdk_save).unwrap();
    assert_eq!(
        scalar(&db, "SELECT content FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some("answer and the rest")
    );
}

#[test]
fn mastra_save_keeps_a_user_stopped_reply_as_the_author_stopped_it() {
    use grimodex_db::mastra_memory::{message_write, MessageWriteCommand};

    let db = fixture();
    // The author's stop leaves only `stopped` on the row (no stop_reason).
    set_resume_metadata(&db, Some(r#"{"stopped":true}"#));
    let sdk_save: MessageWriteCommand = serde_json::from_value(json!({
        "operation": "save",
        "messages": [{
            "id": "m2", "threadId": "s1", "role": "assistant",
            "createdAt": "2026-01-01T00:00:02.000Z",
            "content": {"format": 2, "parts": [{"type": "text", "text": "answer and the rest"}]}
        }]
    })).unwrap();
    message_write(&db, sdk_save).unwrap();
    assert_eq!(
        scalar(&db, "SELECT content FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some("answer")
    );
    let raw = scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").unwrap();
    let metadata: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(metadata["stopped"], json!(true), "{metadata}");
}

#[test]
fn mastra_save_does_not_let_a_completion_rewrite_the_author_stop_marks() {
    use grimodex_db::mastra_memory::{message_write, MessageWriteCommand};

    let db = fixture();
    set_resume_metadata(&db, Some(r#"{"stopped":true}"#));
    db.with_conn(|conn| {
        conn.execute("UPDATE chat_messages SET content = 'answer' WHERE id = 'm2'", [])?;
        Ok(())
    })
    .expect("author stopped the reply");
    let completion: MessageWriteCommand = serde_json::from_value(json!({
        "operation": "save",
        "messages": [{
            "id": "m2", "threadId": "s1", "role": "assistant",
            "createdAt": "2026-01-01T00:00:02.000Z",
            "content": {
                "format": 2,
                "parts": [{"type": "text", "text": "answer and the rest"}],
                "metadata": {"finalized": true, "stop_reason": "approval_timeout", "resuming": true}
            }
        }]
    })).unwrap();
    message_write(&db, completion).unwrap();
    let raw = scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'").unwrap();
    let metadata: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(metadata["stopped"], json!(true), "{metadata}");
    assert!(metadata.get("finalized").is_none(), "{metadata}");
    assert!(metadata.get("stop_reason").is_none(), "{metadata}");
    assert!(metadata.get("resuming").is_none(), "{metadata}");
}

#[test]
fn mastra_save_of_a_trimmed_reply_keeps_its_metadata_and_drops_the_stop_marks() {
    use grimodex_db::mastra_memory::{message_write, MessageWriteCommand};

    let db = fixture();
    set_resume_metadata(
        &db,
        Some(r#"{"stopped":true,"stop_reason":"approval_timeout","insertedToEditor":true}"#),
    );
    let completion: MessageWriteCommand = serde_json::from_value(json!({
        "operation": "save",
        "messages": [{
            "id": "m2", "threadId": "s1", "role": "assistant",
            "createdAt": "2026-01-01T00:00:02.000Z",
            "content": {
                "format": 2,
                "parts": [{"type": "text", "text": "answer and the rest"}],
                "metadata": {"finalized": true}
            }
        }]
    })).unwrap();
    // The completion arrives first and takes over the interrupted reply.
    message_write(&db, completion).unwrap();
    // The author then trims the reply on screen; a later save must keep the trimmed text.
    db.with_conn(|conn| {
        conn.execute("UPDATE chat_messages SET content = 'answer' WHERE id = 'm2'", [])?;
        Ok(())
    })
    .expect("author trims the reply");
    let again: MessageWriteCommand = serde_json::from_value(json!({
        "operation": "save",
        "messages": [{
            "id": "m2", "threadId": "s1", "role": "assistant",
            "createdAt": "2026-01-01T00:00:02.000Z",
            "content": {
                "format": 2,
                "parts": [{"type": "text", "text": "answer and the rest"}],
                "metadata": {"finalized": true}
            }
        }]
    })).unwrap();
    message_write(&db, again).unwrap();
    assert_eq!(
        scalar(&db, "SELECT content FROM chat_messages WHERE id = 'm2'").as_deref(),
        Some("answer")
    );
    let raw = scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm2'")
        .expect("metadata is written");
    let metadata: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(metadata["insertedToEditor"], json!(true));
    assert_eq!(metadata["finalized"], json!(true));
    assert!(metadata.get("stop_reason").is_none(), "{metadata}");
    assert!(metadata.get("stopped").is_none(), "{metadata}");
}

#[test]
fn no_writer_inserts_a_row() {
    let db = fixture();
    let sessions = count(&db, "SELECT count(*) FROM chat_sessions");
    let messages = count(&db, "SELECT count(*) FROM chat_messages");
    rename_session(
        &db,
        RenameSessionRequest {
            project_id: "p1".into(),
            session_id: "missing".into(),
            title: "t".into(),
        },
    )
    .expect("rename missing");
    record_message_metadata(
        &db,
        RecordMessageMetadataRequest {
            project_id: "p1".into(),
            message_id: "missing".into(),
            patch: patch(json!({ "insertedToEditor": false })),
        },
    )
    .expect("record missing");
    delete_messages(&db, delete_request("s1", &["missing"])).expect("delete missing");
    assert_eq!(count(&db, "SELECT count(*) FROM chat_sessions"), sessions);
    assert_eq!(count(&db, "SELECT count(*) FROM chat_messages"), messages);
    // The surviving message rows keep their identity columns.
    assert_eq!(
        count(&db, "SELECT count(*) FROM chat_messages WHERE (id, session_id, role, content) IN (VALUES ('m1','s1','user','question'),('m2','s1','assistant','answer'),('m3','s1','system','note'),('m4','s2','user','second'),('m5','s3','user','other'))"),
        5
    );
}

#[test]
fn results_are_counts_only() {
    let db = fixture();
    let wire = [
        serde_json::to_value(delete_messages(&db, delete_request("s1", &["m3"])).expect("delete"))
            .expect("wire"),
        serde_json::to_value(
            rename_session(
                &db,
                RenameSessionRequest {
                    project_id: "p1".into(),
                    session_id: "s2".into(),
                    title: "t".into(),
                },
            )
            .expect("rename"),
        )
        .expect("wire"),
        serde_json::to_value(
            clear_project_history(
                &db,
                ClearProjectHistoryRequest {
                    project_id: "p2".into(),
                },
            )
            .expect("clear"),
        )
        .expect("wire"),
    ];
    assert_eq!(
        wire,
        [
            json!({ "deleted": 1 }),
            json!({ "updated": 1 }),
            json!({ "deletedSessions": 1 })
        ]
    );
}

/// D-11 (a): on an unrestricted profile the typed writers leave the same rows
/// as the renderer's current generic SQL (the timestamp of the rename aside).
#[test]
fn typed_writers_match_the_current_generic_sql_results() {
    type Generic = fn(&Database);
    type Typed = fn(&Database);
    let cases: [(&str, Generic, Typed); 6] = [
        (
            "deleteMessage",
            |db| {
                for id in ["m1", "m2"] {
                    db.execute_renderer(
                        "DELETE FROM chat_messages WHERE id = ?",
                        &[Value::from(id)],
                        "run",
                    )
                    .expect("generic delete");
                }
            },
            |db| {
                delete_messages(db, delete_request("s1", &["m1", "m2"])).expect("typed delete");
            },
        ),
        (
            "deleteSession",
            |db| {
                db.execute_renderer(
                    "DELETE FROM chat_sessions WHERE id = ?",
                    &[Value::from("s1")],
                    "run",
                )
                .expect("generic session delete");
            },
            |db| {
                delete_session(
                    db,
                    DeleteSessionRequest {
                        project_id: "p1".into(),
                        session_id: "s1".into(),
                    },
                )
                .expect("typed session delete");
            },
        ),
        (
            "clearProjectChatHistory",
            |db| {
                db.execute_renderer(
                    "DELETE FROM chat_sessions WHERE project_id = ?",
                    &[Value::from("p1")],
                    "run",
                )
                .expect("generic clear");
            },
            |db| {
                clear_project_history(
                    db,
                    ClearProjectHistoryRequest {
                        project_id: "p1".into(),
                    },
                )
                .expect("typed clear");
            },
        ),
        (
            "updateSessionTitle",
            |db| {
                db.execute_renderer(
                    "UPDATE chat_sessions SET title = ?, title_manual = ?, updated_at = ? WHERE id = ?",
                    &[Value::from("Renamed"), Value::from(1), Value::from("T"), Value::from("s1")],
                    "run",
                )
                .expect("generic rename");
            },
            |db| {
                rename_session(
                    db,
                    RenameSessionRequest {
                        project_id: "p1".into(),
                        session_id: "s1".into(),
                        title: "Renamed".into(),
                    },
                )
                .expect("typed rename");
                db.with_conn(|conn| {
                    conn.execute(
                        "UPDATE chat_sessions SET updated_at = 'T' WHERE id = 's1'",
                        [],
                    )?;
                    Ok(())
                })
                .expect("normalize timestamp");
            },
        ),
        (
            "updateMessageMetadata",
            |db| {
                // The renderer's merge: JSON.stringify({ ...existing, ...update }).
                let merged = r#"{"thinking_blocks":[{"type":"thinking","text":"t"}],"other":{"b":2,"a":1},"extractedSnippets":["snippet-1"]}"#;
                db.execute_renderer(
                    "UPDATE chat_messages SET metadata = ? WHERE id = ?",
                    &[Value::from(merged), Value::from("m2")],
                    "run",
                )
                .expect("generic metadata");
            },
            |db| {
                record_message_metadata(
                    db,
                    RecordMessageMetadataRequest {
                        project_id: "p1".into(),
                        message_id: "m2".into(),
                        patch: patch(json!({ "extractedSnippets": ["snippet-1"] })),
                    },
                )
                .expect("typed metadata");
            },
        ),
        (
            "updateMessageMetadata (two keys, not alphabetical)",
            |db| {
                // JSON.stringify({ ...existing, insertedToEditor, extractedCodex }):
                // new keys follow the existing ones in the update's order.
                let merged = r#"{"thinking_blocks":[{"type":"thinking","text":"t"}],"other":{"b":2,"a":1},"insertedToEditor":true,"extractedCodex":["codex-1"]}"#;
                db.execute_renderer(
                    "UPDATE chat_messages SET metadata = ? WHERE id = ?",
                    &[Value::from(merged), Value::from("m2")],
                    "run",
                )
                .expect("generic metadata");
            },
            |db| {
                record_message_metadata(
                    db,
                    RecordMessageMetadataRequest {
                        project_id: "p1".into(),
                        message_id: "m2".into(),
                        patch: patch(
                            json!({ "insertedToEditor": true, "extractedCodex": ["codex-1"] }),
                        ),
                    },
                )
                .expect("typed metadata");
            },
        ),
    ];
    for (name, generic, typed) in cases {
        let current = fixture();
        let next = fixture();
        generic(&current);
        typed(&next);
        assert_eq!(dump(&next), dump(&current), "{name}");
        let unlinks = "SELECT count(*) FROM change_events WHERE op_type = 'chat.source-unlink'";
        let deletion = matches!(
            name,
            "deleteMessage" | "deleteSession" | "clearProjectChatHistory"
        );
        assert_eq!(count(&next, unlinks), i64::from(deletion), "{name}");
        assert_eq!(count(&current, unlinks), 0, "{name}");
    }
}

/// Review P3-2 (a)(b): the unterminated-attempt check is scoped to the
/// session (message and session deletion) and to the project's sessions
/// (the clear), never wider.
#[test]
fn pending_attempt_is_scoped_to_its_session_and_its_project() {
    let db = fixture();
    insert_attempt(&db, "attempt-s2", "s2", false);
    let before_s2 = count(
        &db,
        "SELECT count(*) FROM chat_messages WHERE session_id = 's2'",
    );
    assert_refused(
        delete_messages(&db, delete_request("s2", &["m4"])),
        ChatWriteRefusal::GenerationPending,
    );
    assert_refused(
        delete_session(
            &db,
            DeleteSessionRequest {
                project_id: "p1".into(),
                session_id: "s2".into(),
            },
        ),
        ChatWriteRefusal::GenerationPending,
    );
    assert_refused(
        clear_project_history(
            &db,
            ClearProjectHistoryRequest {
                project_id: "p1".into(),
            },
        ),
        ChatWriteRefusal::GenerationPending,
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM chat_messages WHERE session_id = 's2'"
        ),
        before_s2
    );
    // Another session of the same project and another project are free.
    assert_eq!(
        delete_messages(&db, delete_request("s1", &["m3"]))
            .expect("other session's message")
            .deleted,
        1
    );
    assert_eq!(
        delete_session(
            &db,
            DeleteSessionRequest {
                project_id: "p1".into(),
                session_id: "s1".into(),
            },
        )
        .expect("other session")
        .deleted,
        1
    );
    assert_eq!(
        clear_project_history(
            &db,
            ClearProjectHistoryRequest {
                project_id: "p2".into(),
            },
        )
        .expect("other project")
        .deleted_sessions,
        1
    );

    // The session decides, not the attempt's own project column: an attempt
    // of a p1 session that names p2 holds p1's clear and not p2's.
    let db = fixture();
    insert_attempt_in(&db, "attempt-cross", "p2", "s2", false);
    assert_refused(
        clear_project_history(
            &db,
            ClearProjectHistoryRequest {
                project_id: "p1".into(),
            },
        ),
        ChatWriteRefusal::GenerationPending,
    );
    assert_eq!(
        clear_project_history(
            &db,
            ClearProjectHistoryRequest {
                project_id: "p2".into(),
            },
        )
        .expect("p2 has no pending session")
        .deleted_sessions,
        1
    );
}

/// The record writes new keys in the patch's order after the existing ones,
/// as `{ ...existing, ...update }` does (review P3-3).
#[test]
fn metadata_record_keeps_the_patch_key_order() {
    let db = fixture();
    record_message_metadata(
        &db,
        RecordMessageMetadataRequest {
            project_id: "p1".into(),
            message_id: "m4".into(),
            patch: patch(json!({ "insertedToEditor": true, "extractedSnippets": ["s-1"] })),
        },
    )
    .expect("record");
    assert_eq!(
        scalar(&db, "SELECT metadata FROM chat_messages WHERE id = 'm4'").as_deref(),
        Some(r#"{"keep":true,"insertedToEditor":true,"extractedSnippets":["s-1"]}"#)
    );
}

fn writer_source() -> String {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/src/chat_typed_writes.rs");
    let text = std::fs::read_to_string(path).expect("read chat_typed_writes.rs");
    code_only(&text)
}

// The message delete helper moved to chat_typed_writes/observations.rs; the
// writers call it, so the ordering test reads both files.
fn writer_source_with_helper() -> String {
    let text = [
        concat!(env!("CARGO_MANIFEST_DIR"), "/src/chat_typed_writes.rs"),
        concat!(env!("CARGO_MANIFEST_DIR"), "/src/chat_typed_writes/observations.rs"),
    ]
    .iter()
    .map(|path| std::fs::read_to_string(path).expect("read writer source"))
    .collect::<Vec<_>>()
    .join("\n");
    code_only(&text)
}

fn code_only(text: &str) -> String {
    // Code only: drop `//` comment lines (doc comments included).
    text.lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn function_body<'a>(source: &'a str, name: &str) -> &'a str {
    let start = source
        .find(&format!("fn {name}("))
        .or_else(|| source.find(&format!("fn {name}<")))
        .unwrap_or_else(|| panic!("{name} not found"));
    let rest = &source[start..];
    let end = ["\npub fn ", "\nfn ", "\npub(crate) fn "]
        .iter()
        .filter_map(|marker| rest[1..].find(marker))
        .min()
        .map_or(rest.len(), |index| index + 1);
    &rest[..end]
}

/// Review P3-2 (c): each deletion checks the unterminated attempt inside the
/// same `BEGIN IMMEDIATE` transaction as its DELETE (a check outside it
/// could race a new attempt). Fixed on the source, as a race is not
/// reproducible here.
#[test]
fn deletions_check_pending_attempts_inside_their_immediate_transaction() {
    let source = writer_source_with_helper();
    let helper = function_body(&source, "with_immediate_transaction").to_string();
    assert!(helper.contains("BEGIN IMMEDIATE"), "{helper}");
    let message_delete = function_body(&source, "delete_session_messages");
    assert!(message_delete.contains("conn.execute("), "{message_delete}");
    assert!(
        message_delete.contains("DELETE FROM chat_messages"),
        "{message_delete}"
    );
    assert!(!message_delete.contains("with_immediate_transaction("));
    for (name, delete_marker) in [
        ("delete_messages", "delete_session_messages(conn,"),
        ("delete_messages_by_ids", "delete_session_messages(conn,"),
        ("delete_session", "DELETE FROM chat_sessions"),
        ("clear_project_history", "DELETE FROM chat_sessions"),
    ] {
        let body = function_body(&source, name);
        let transaction = body
            .find("with_immediate_transaction(db, |conn| {")
            .unwrap_or_else(|| panic!("{name}: no immediate transaction"));
        let check = body
            .find("_has_pending_attempt(conn,")
            .unwrap_or_else(|| panic!("{name}: no pending-attempt check"));
        let delete = body
            .find(delete_marker)
            .unwrap_or_else(|| panic!("{name}: no {delete_marker}"));
        assert!(
            transaction < check && check < delete,
            "{name}: the check must run inside the transaction, before the DELETE"
        );
        assert_eq!(
            body.matches("with_immediate_transaction(").count(),
            1,
            "{name}: one transaction"
        );
    }
}

/// Review P3-2 (d): the writers never insert, upsert or replace a row and
/// never write a closed table themselves (the canonical triggers do). The
/// only DML targets are `chat_messages` and `chat_sessions`; the attempt
/// table is only read.
#[test]
fn the_writer_source_writes_only_chat_messages_and_chat_sessions() {
    let source = writer_source();
    let upper = source.to_uppercase();
    for forbidden in [
        "INSERT INTO",
        "INSERT OR",
        "REPLACE INTO",
        "ON CONFLICT",
        "UPSERT",
    ] {
        assert!(
            !upper.contains(forbidden),
            "{forbidden} in chat_typed_writes.rs"
        );
    }
    for closed in [
        "nir1_chat_input_captures",
        "nir1_chat_input_submission_keys",
        "nir1_generation_message_versions",
        "change_events",
    ] {
        assert!(!source.contains(closed), "{closed} in chat_typed_writes.rs");
    }
    assert_eq!(
        source.matches("nir1_generation_attempts").count(),
        source.matches("FROM nir1_generation_attempts").count(),
        "the attempt table is only read"
    );
    let mut targets = Vec::new();
    for keyword in ["DELETE FROM ", "UPDATE "] {
        for (index, _) in source.match_indices(keyword) {
            let table: String = source[index + keyword.len()..]
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            targets.push(table);
        }
    }
    assert!(!targets.is_empty());
    for table in targets {
        assert!(
            table == "chat_messages" || table == "chat_sessions",
            "DML on {table} in chat_typed_writes.rs"
        );
    }
}
