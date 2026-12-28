use super::*;
use crate::agent_writes::{agent_codex_create_impl, AgentCodexCreatePayload};
use crate::narrative_extraction::change_feed::narrative_snapshot_digest;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

const PROJECT: &str = "feed-project";
const CONTENT: &str =
    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a"}]}]}"#;

fn db() -> crate::Database {
    crate::test_support::current_schema_memory().expect("schema database")
}

fn project(db: &crate::Database) {
    create_project(db, PROJECT);
}

fn create_project(db: &crate::Database, project_id: &str) {
    db.execute(
        "INSERT INTO projects (id, title) VALUES (?, 'Test')",
        &[Value::String(project_id.into())],
        "run",
    )
    .unwrap();
    db.with_conn(|conn| {
        crate::narrative_extraction::ensure_scope_registry_in_tx(conn, project_id, "fixture")
    })
    .unwrap();
}

fn create_entry(db: &crate::Database, id: &str) {
    create_project_entry(db, PROJECT, id);
}

fn create_project_entry(db: &crate::Database, project_id: &str, id: &str) {
    agent_codex_create_impl(
        db,
        AgentCodexCreatePayload {
            request_id: Some(format!("request-{id}")),
            entry_id: Some(id.into()),
            project_id: project_id.into(),
            session_id: "test-session".into(),
            surface: None,
            type_slug: "character".into(),
            name: "Entry".into(),
            summary: None,
            content: Some(CONTENT.into()),
            aliases: None,
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            parent_id: None,
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: vec![],
        },
    )
    .unwrap();
}

fn target(id: &str, paths: &[&str]) -> FeedTarget {
    FeedTarget {
        object_key: json!({"kind":"codex-entry", "entryId":id}),
        change_kind: "metadata",
        changed_paths: paths.iter().map(|path| (*path).to_owned()).collect(),
    }
}

fn audit() -> FeedAudit<'static> {
    FeedAudit {
        domain: "test-domain",
        op_type: "test.apply",
        payload: "{}",
        session_id: "test-session",
        timestamp_ms: 1_700_000_000_000,
    }
}

fn counts(db: &crate::Database) -> (i64, i64, i64) {
    db.with_conn(|conn| {
        Ok((
            conn.query_row("SELECT COUNT(*) FROM change_events", [], |r| r.get(0))?,
            conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_transactions",
                [],
                |r| r.get(0),
            )?,
            conn.query_row("SELECT COUNT(*) FROM narrative_change_events", [], |r| {
                r.get(0)
            })?,
        ))
    })
    .unwrap()
}

fn apply(
    db: &crate::Database,
    targets: &[FeedTarget],
    write: impl FnOnce(&rusqlite::Connection) -> anyhow::Result<()>,
) -> anyhow::Result<usize> {
    db.with_conn_mut(|conn| {
        let tx = conn.unchecked_transaction()?;
        let result = write_and_append_feed_updates_in_tx(&tx, PROJECT, targets, &audit(), write)?;
        tx.commit()?;
        Ok(result)
    })
}

fn update_content(conn: &rusqlite::Connection, id: &str, value: &str) -> anyhow::Result<()> {
    conn.execute(
        "UPDATE codex_entries SET content = ?1 WHERE id = ?2",
        params![value, id],
    )?;
    Ok(())
}

#[test]
fn h1_missing_head_is_absent_without_writing() {
    let db = db();
    project(&db);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, type, name, content) VALUES ('entry-a', ?1, 'character', 'Entry', ?2)",
            params![PROJECT, CONTENT],
        )?;
        let before: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
        let state = read_feed_head_state(
            conn,
            PROJECT,
            &json!({"kind":"codex-entry", "entryId":"entry-a"}),
        )?;
        let after: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
        assert_eq!(state, FeedHeadState::Absent);
        assert_eq!(after, before);
        Ok(())
    }).unwrap();
}

#[test]
fn h2_created_entry_has_continuous_head_without_writing() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    db.with_conn(|conn| {
        let before: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
        let state = read_feed_head_state(
            conn,
            PROJECT,
            &json!({"kind":"codex-entry", "entryId":"entry-a"}),
        )?;
        let after: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
        assert_eq!(state, FeedHeadState::Continuous);
        assert_eq!(after, before);
        Ok(())
    })
    .unwrap();
}

#[test]
fn h3_changed_snapshot_has_broken_head_without_writing() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    db.with_conn(|conn| update_content(conn, "entry-a", "outside"))
        .unwrap();
    db.with_conn(|conn| {
        let before: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
        let state = read_feed_head_state(
            conn,
            PROJECT,
            &json!({"kind":"codex-entry", "entryId":"entry-a"}),
        )?;
        let after: i64 = conn.query_row("SELECT total_changes()", [], |row| row.get(0))?;
        assert_eq!(state, FeedHeadState::Broken);
        assert_eq!(after, before);
        Ok(())
    })
    .unwrap();
}

#[test]
fn appends_one_update_and_next_update_continues() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    let before_count = counts(&db);
    let key = target("entry-a", &["/content"]);
    let before_head = db
        .with_conn(|c| {
            crate::narrative_extraction::change_feed::previous_event_after_state(
                c,
                PROJECT,
                &crate::canonical_feed_snapshots::object_key_identity(&key.object_key)?,
            )
        })
        .unwrap();
    assert_eq!(
        apply(&db, &[key], |c| update_content(c, "entry-a", "changed")).unwrap(),
        1
    );
    let after_count = counts(&db);
    assert_eq!(after_count.0, before_count.0 + 1);
    assert_eq!(after_count.1, before_count.1 + 1);
    assert_eq!(after_count.2, before_count.2 + 1);
    let (appended_event_id, creation_event): (String, (String, String)) = db.with_conn(|c| {
        let (domain, op, entity_type, entity_id): (String,String,String,String) = c.query_row("SELECT domain, op_type, entity_type, entity_id FROM change_events ORDER BY rowid DESC LIMIT 1", [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        assert_eq!((domain.as_str(), op.as_str(), entity_type.as_str(), entity_id.as_str()), ("test-domain", "test.apply", "project", PROJECT));
        let (source, cause, origin): (String,String,String) = c.query_row("SELECT source_domain, cause_kind, origin FROM narrative_change_transactions ORDER BY rowid DESC LIMIT 1", [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        assert_eq!((source.as_str(), cause.as_str(), origin.as_str()), ("test.apply", "forward", "migration"));
        let (bv, bd, av, ad): (Option<i64>, Option<String>, Option<i64>, Option<String>) = c.query_row("SELECT before_version, before_digest, after_version, after_digest FROM narrative_change_events ORDER BY rowid DESC LIMIT 1", [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        assert_eq!((bv, bd), before_head.unwrap());
        let snapshot = crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(c, PROJECT, &json!({"kind":"codex-entry", "entryId":"entry-a"}))?.unwrap();
        assert_eq!(ad.as_deref(), Some(narrative_snapshot_digest(&snapshot)?.as_str()));
        assert!(av.is_some());
        let (event_id, head_event_id): (String, String) = c.query_row("SELECT e.id, h.event_id FROM narrative_change_events e JOIN narrative_change_object_heads h ON h.project_id=e.project_id AND h.event_id=e.id WHERE e.rowid=(SELECT MAX(rowid) FROM narrative_change_events)", [], |r| Ok((r.get(0)?,r.get(1)?)))?;
        assert_eq!(event_id, head_event_id);
        let creation: (String, String) = c.query_row("SELECT id, after_digest FROM narrative_change_events ORDER BY rowid LIMIT 1", [], |r| Ok((r.get(0)?,r.get(1)?)))?;
        Ok((event_id, creation))
    }).unwrap();
    let next = crate::agent_writes::AgentCodexUpdatePayload {
        project_id: PROJECT.into(),
        session_id: "test-session".into(),
        surface: None,
        entry_id: "entry-a".into(),
        base_version: db
            .with_conn(|c| {
                Ok(c.query_row(
                    "SELECT version FROM codex_entries WHERE id='entry-a'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap(),
        type_slug: None,
        name: None,
        summary: None,
        content: Some("next".into()),
        timelapse_doc_step_coverage: None,
        aliases: None,
        excluded_aliases: None,
        readings: None,
        tags_cache: None,
        parent_id: None,
        context_mode: None,
        icon: None,
        children_budget: None,
        notes: None,
        model: None,
        chat_message_id: None,
        trace_id: None,
        authorship_spans: None,
        authorship_span_lanes: None,
    };
    crate::agent_writes::agent_codex_update_impl(&db, next).unwrap();
    db.with_conn(|c| {
        let creation: (String, String) = c.query_row("SELECT id, after_digest FROM narrative_change_events ORDER BY rowid LIMIT 1", [], |r| Ok((r.get(0)?,r.get(1)?)))?;
        assert_eq!(creation, creation_event);
        let (before_version, before_digest): (Option<i64>, Option<String>) = c.query_row("SELECT before_version, before_digest FROM narrative_change_events ORDER BY rowid DESC LIMIT 1", [], |r| Ok((r.get(0)?,r.get(1)?)))?;
        let (after_version, after_digest): (Option<i64>, Option<String>) = c.query_row("SELECT after_version, after_digest FROM narrative_change_events WHERE id=?1", [&appended_event_id], |r| Ok((r.get(0)?,r.get(1)?)))?;
        assert_eq!((before_version, before_digest), (after_version, after_digest));
        Ok(())
    }).unwrap();
}

#[test]
fn row_without_a_head_gets_no_feed_rows() {
    let db = db();
    project(&db);
    db.with_conn(|c| {
        c.execute("INSERT INTO codex_entries (id, project_id, type, name, content) VALUES ('entry-a', ?1, 'character', 'Entry', ?2)", params![PROJECT, CONTENT])?;
        Ok(())
    }).unwrap();
    let counts_before = counts(&db);
    assert_eq!(
        apply(
            &db,
            &[target("entry-a", &["/content"])],
            |c| update_content(c, "entry-a", "changed")
        )
        .unwrap(),
        0
    );
    assert_eq!(counts(&db), counts_before);
    db.with_conn(|c| {
        let head: Option<i64> = c
            .query_row(
                "SELECT 1 FROM narrative_change_object_heads WHERE project_id = ?1",
                [PROJECT],
                |r| r.get(0),
            )
            .optional()?;
        assert!(head.is_none());
        assert_eq!(entry_a_content(c)?, "changed");
        Ok(())
    })
    .unwrap();
}

#[test]
fn same_value_and_rerun_append_nothing() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    let counts_before = counts(&db);
    assert_eq!(
        apply(
            &db,
            &[target("entry-a", &["/content"])],
            |c| update_content(c, "entry-a", CONTENT)
        )
        .unwrap(),
        0
    );
    assert_eq!(counts(&db), counts_before);
    assert_eq!(
        apply(
            &db,
            &[target("entry-a", &["/content"])],
            |c| update_content(c, "entry-a", "changed")
        )
        .unwrap(),
        1
    );
    let after = counts(&db);
    assert_eq!(
        apply(
            &db,
            &[target("entry-a", &["/content"])],
            |c| update_content(c, "entry-a", "changed")
        )
        .unwrap(),
        0
    );
    assert_eq!(counts(&db), after);
}

#[test]
fn mismatched_head_is_refused() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    db.with_conn(|c| update_content(c, "entry-a", "outside"))
        .unwrap();
    let before = counts(&db);
    db.with_conn_mut(|c| {
        let tx = c.unchecked_transaction()?;
        let result = write_and_append_feed_updates_in_tx(
            &tx,
            PROJECT,
            &[target("entry-a", &["/content"])],
            &audit(),
            |c| update_content(c, "entry-a", "different"),
        );
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("projected change does not continue from the feed head"));
        drop(tx);
        Ok(())
    })
    .unwrap();
    assert_eq!(counts(&db), before);
    db.with_conn(|c| {
        let value: String = c.query_row(
            "SELECT content FROM codex_entries WHERE id='entry-a'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(value, "outside");
        Ok(())
    })
    .unwrap();
}

type EntryHeadState = (String, i64, String, Option<(String, Option<String>)>);

fn entry_and_head_state(db: &crate::Database) -> Vec<EntryHeadState> {
    db.with_conn(|conn| {
        ["entry-a", "entry-b"]
            .into_iter()
            .map(|id| {
                let (content, version, updated_at): (String, i64, String) = conn.query_row(
                    "SELECT content, version, updated_at FROM codex_entries WHERE id=?1",
                    [id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?;
                let identity = crate::canonical_feed_snapshots::object_key_identity(
                    &json!({"kind":"codex-entry", "entryId":id}),
                )?;
                let head = conn
                    .query_row(
                        "SELECT event_id, after_digest FROM narrative_change_object_heads WHERE project_id=?1 AND object_identity=?2",
                        params![PROJECT, identity],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                Ok((content, version, updated_at, head))
            })
            .collect()
    })
    .unwrap()
}

#[test]
fn second_event_failure_leaves_everything_unchanged() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    create_entry(&db, "entry-b");
    let before = counts(&db);
    let entry_state_before = entry_and_head_state(&db);
    db.with_conn_mut(|c| {
        c.execute_batch("CREATE TEMP TRIGGER fail_second_event BEFORE INSERT ON narrative_change_events WHEN NEW.event_ordinal = 1 BEGIN SELECT RAISE(ABORT, 'injected'); END;")?;
        let tx = c.unchecked_transaction()?;
        let result = write_and_append_feed_updates_in_tx(&tx, PROJECT, &[target("entry-a", &["/content"]), target("entry-b", &["/content"])], &audit(), |c| { update_content(c, "entry-a", "a2")?; update_content(c, "entry-b", "b2") });
        assert!(format!("{:#}", result.unwrap_err()).contains("injected"));
        drop(tx);
        Ok(())
    }).unwrap();
    assert_eq!(counts(&db), before);
    assert_eq!(entry_and_head_state(&db), entry_state_before);
}

#[test]
fn same_key_twice_is_one_event() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    let targets = [
        target("entry-a", &["/content"]),
        target("entry-a", &["/name"]),
    ];
    assert_eq!(
        apply(&db, &targets, |c| {
            update_content(c, "entry-a", "changed")?;
            c.execute(
                "UPDATE codex_entries SET name='Changed' WHERE id='entry-a'",
                [],
            )?;
            Ok(())
        })
        .unwrap(),
        1
    );
    db.with_conn(|c| {
        let paths: String = c.query_row(
            "SELECT changed_paths_json FROM narrative_change_events ORDER BY rowid DESC LIMIT 1",
            [],
            |r| r.get(0),
        )?;
        let paths: Vec<String> = serde_json::from_str(&paths)?;
        assert_eq!(paths, vec!["/content", "/name"]);
        Ok(())
    })
    .unwrap();
}

fn entry_a_content(conn: &Connection) -> anyhow::Result<String> {
    Ok(conn.query_row(
        "SELECT content FROM codex_entries WHERE id='entry-a'",
        [],
        |row| row.get(0),
    )?)
}

#[test]
fn autocommit_connection_is_refused_before_writing() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    let before = counts(&db);
    db.with_conn(|conn| {
        assert!(conn.is_autocommit());
        let called = std::cell::Cell::new(false);
        let err = write_and_append_feed_updates_in_tx(
            conn,
            PROJECT,
            &[target("entry-a", &["/content"])],
            &audit(),
            |c| {
                called.set(true);
                update_content(c, "entry-a", "changed")
            },
        )
        .unwrap_err();
        assert_eq!(
            err.to_string(),
            "feed update must run inside the caller's transaction"
        );
        assert!(!called.get());
        assert_eq!(entry_a_content(conn)?, CONTENT);
        Ok(())
    })
    .unwrap();
    assert_eq!(counts(&db), before);
}

fn entry_a_head_id(db: &crate::Database) -> String {
    db.with_conn(|conn| {
        let identity = crate::canonical_feed_snapshots::object_key_identity(
            &json!({"kind":"codex-entry", "entryId":"entry-a"}),
        )?;
        Ok(conn.query_row(
            "SELECT event_id FROM narrative_change_object_heads
             WHERE project_id = ?1 AND object_identity = ?2",
            params![PROJECT, identity],
            |row| row.get(0),
        )?)
    })
    .unwrap()
}

fn apply_content_change(db: &crate::Database) {
    let key = target("entry-a", &["/content"]);
    assert_eq!(
        apply(db, &[key], |c| update_content(c, "entry-a", "changed")).unwrap(),
        1
    );
}

fn update_entry_a_via_agent(db: &crate::Database) {
    update_entry_via_agent(db, PROJECT, "entry-a", "next");
}

fn update_entry_via_agent(db: &crate::Database, project_id: &str, id: &str, content: &str) {
    let next = crate::agent_writes::AgentCodexUpdatePayload {
        project_id: project_id.into(),
        session_id: "test-session".into(),
        surface: None,
        entry_id: id.into(),
        base_version: db
            .with_conn(|c| {
                Ok(c.query_row(
                    "SELECT version FROM codex_entries WHERE id=?1",
                    [id],
                    |r| r.get(0),
                )?)
            })
            .unwrap(),
        type_slug: None,
        name: None,
        summary: None,
        content: Some(content.into()),
        timelapse_doc_step_coverage: None,
        aliases: None,
        excluded_aliases: None,
        readings: None,
        tags_cache: None,
        parent_id: None,
        context_mode: None,
        icon: None,
        children_budget: None,
        notes: None,
        model: None,
        chat_message_id: None,
        trace_id: None,
        authorship_spans: None,
        authorship_span_lanes: None,
    };
    crate::agent_writes::agent_codex_update_impl(db, next).unwrap();
}

mod snapshot_restore {
    use super::*;
    use crate::project_snapshots::{
        apply_project_snapshot_restore, build_canonical_restore_plan, create_project_snapshot,
        ApplyProjectSnapshotRestorePayload, CreateProjectSnapshotPayload, RestoreScope,
    };

    #[derive(Debug, PartialEq)]
    struct Head {
        event_id: String,
        sequence: i64,
        version: Option<i64>,
        digest: String,
    }

    fn head(db: &crate::Database, project_id: &str, key: &Value) -> Head {
        db.with_conn(|conn| {
            let identity = crate::canonical_feed_snapshots::object_key_identity(key)?;
            Ok(conn.query_row(
                "SELECT event_id, canonical_sequence, after_version, after_digest
                   FROM narrative_change_object_heads
                  WHERE project_id = ?1 AND object_identity = ?2",
                params![project_id, identity],
                |row| {
                    Ok(Head {
                        event_id: row.get(0)?,
                        sequence: row.get(1)?,
                        version: row.get(2)?,
                        digest: row.get(3)?,
                    })
                },
            )?)
        })
        .unwrap()
    }

    fn marker_sequences(db: &crate::Database, project_id: &str) -> Vec<i64> {
        db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT t.source_change_event_sequence
                   FROM narrative_change_transactions t
                   JOIN narrative_change_events e ON e.transaction_id = t.id
                    AND e.project_id = t.project_id AND e.canonical_sequence = t.source_change_event_sequence
                  WHERE t.project_id = ?1 AND t.origin = 'restore'
                    AND t.source_domain = 'project.snapshot.restore'
                    AND json_extract(e.object_key_json, '$.kind') = 'project'
                    AND json_extract(e.structural_impact_json, '$.event') = 'project-restored'",
            )?;
            let rows = stmt.query_map([project_id], |row| row.get(0))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .unwrap()
    }

    struct Restore {
        project_head: Head,
        sequence: i64,
    }

    fn assert_restore_unchanged(db: &crate::Database, project_id: &str, original: &Restore) {
        let key = json!({"kind": "project", "projectId": project_id});
        assert_eq!(head(db, project_id, &key), original.project_head);
        assert_eq!(marker_sequences(db, project_id), [original.sequence]);
    }

    fn restore_edited_entry(db: &crate::Database, project_id: &str, id: &str) -> Restore {
        create_project(db, project_id);
        // 復元マーカーは作品の先頭を更新しないため、通常の編集で先頭を作る。
        let base_updated_at = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT updated_at FROM projects WHERE id = ?1",
                    [project_id],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        crate::domain_writes::project_patch(
            db,
            crate::domain_writes::ProjectPatchPayload {
                project_id: project_id.into(),
                request_id: "rename".into(),
                session_id: "test-session".into(),
                event_uid: "rename-event".into(),
                origin: NarrativeChangeOrigin::Human,
                original_transaction_id: None,
                undo_journal_id: None,
                base_updated_at,
                updated_at: "2026-08-22T00:00:00.000Z".into(),
                patch: [("title".into(), json!("New"))].into_iter().collect(),
            },
        )
        .unwrap();
        let project_key = json!({"kind": "project", "projectId": project_id});
        let project_head = head(db, project_id, &project_key);
        create_project_entry(db, project_id, id);
        let row = db.with_conn(|conn| {
            let raw: String = conn.query_row(
                "SELECT json_object(
                    'snapshot_id', 'snapshot', 'entry_id', id, 'type', type, 'name', name,
                    'parent_id', parent_id, 'aliases', aliases, 'excluded_aliases', excluded_aliases,
                    'summary', summary, 'icon', icon, 'context_mode', context_mode,
                    'children_budget', children_budget, 'notes', notes, 'body_version_id', NULL,
                    'created_at', created_at, 'updated_at', updated_at)
                   FROM codex_entries WHERE project_id = ?1 AND id = ?2",
                params![project_id, id],
                |row| row.get(0),
            )?;
            Ok(serde_json::from_str(&raw)?)
        }).unwrap();
        create_project_snapshot(
            db,
            CreateProjectSnapshotPayload {
                project_id: project_id.into(),
                snapshot_id: "snapshot".into(),
                name: "Snapshot".into(),
                description: None,
                created_at: "2026-08-23T00:00:00.000Z".into(),
                tree_rows: vec![],
                codex_rows: vec![row],
                snippet_rows: vec![],
                version_ids: vec![],
            },
        )
        .unwrap();
        update_entry_via_agent(db, project_id, id, "edited");
        let key = target(id, &["/content"]).object_key;
        let edited = head(db, project_id, &key);
        let scopes = vec![RestoreScope::Codex];
        let inserts = db
            .with_conn(|conn| {
                let selected = scopes.iter().copied().collect();
                Ok(build_canonical_restore_plan(conn, project_id, "snapshot", &selected)?.inserts)
            })
            .unwrap();
        let restored = apply_project_snapshot_restore(
            db,
            ApplyProjectSnapshotRestorePayload {
                request_id: "restore".into(),
                session_id: "test-session".into(),
                project_id: project_id.into(),
                snapshot_id: "snapshot".into(),
                scopes,
                inserts,
            },
        )
        .unwrap();
        assert!(!restored.no_op);
        assert_eq!(head(db, project_id, &key), edited);
        assert!(edited.sequence < restored.canonical_sequence);
        let marker = Restore {
            project_head,
            sequence: restored.canonical_sequence,
        };
        assert_restore_unchanged(db, project_id, &marker);
        marker
    }

    fn entry_state(db: &crate::Database) -> FeedHeadState {
        let key = target("entry-a", &["/content"]).object_key;
        db.with_conn(|conn| read_feed_head_state(conn, PROJECT, &key))
            .unwrap()
    }

    fn assert_refused(db: &crate::Database) {
        let key = target("entry-a", &["/content"]);
        assert_eq!(entry_state(db), FeedHeadState::Broken);
        let original = head(db, PROJECT, &key.object_key);
        let before = counts(db);
        let content = db.with_conn(entry_a_content).unwrap();
        let err = apply(db, std::slice::from_ref(&key), |conn| {
            update_content(conn, "entry-a", "changed")
        })
        .unwrap_err();
        assert!(
            err.to_string()
                .contains("does not continue from the feed head"),
            "{err:#}"
        );
        assert_eq!(counts(db), before);
        assert_eq!(head(db, PROJECT, &key.object_key), original);
        assert_eq!(db.with_conn(entry_a_content).unwrap(), content);
    }

    #[test]
    fn refuses_to_append_from_a_restored_row_with_an_older_head() {
        let db = db();
        let marker = restore_edited_entry(&db, PROJECT, "entry-a");
        assert_eq!(db.with_conn(entry_a_content).unwrap(), "{}");
        assert_refused(&db);
        assert_restore_unchanged(&db, PROJECT, &marker);
    }

    #[test]
    fn appends_between_regular_updates_without_moving_the_restore_marker() {
        let db = db();
        let marker = restore_edited_entry(&db, PROJECT, "entry-a");
        assert_eq!(entry_state(&db), FeedHeadState::Broken);
        update_entry_via_agent(&db, PROJECT, "entry-a", "after");
        let key = target("entry-a", &["/content"]).object_key;
        let fresh = head(&db, PROJECT, &key);
        assert!(fresh.sequence > marker.sequence);
        assert_eq!(entry_state(&db), FeedHeadState::Continuous);
        let (audit, transactions, events) = counts(&db);
        apply_content_change(&db);
        assert_eq!(counts(&db), (audit + 1, transactions + 1, events + 1));
        let appended = head(&db, PROJECT, &key);
        assert!(appended.sequence > fresh.sequence);
        assert_eq!(entry_state(&db), FeedHeadState::Continuous);
        assert_restore_unchanged(&db, PROJECT, &marker);
        update_entry_a_via_agent(&db);
        assert!(head(&db, PROJECT, &key).sequence > appended.sequence);
        assert_eq!(entry_state(&db), FeedHeadState::Continuous);
        assert_restore_unchanged(&db, PROJECT, &marker);
    }

    #[test]
    fn refuses_a_mismatch_when_only_another_project_was_restored() {
        let db = db();
        project(&db);
        create_entry(&db, "entry-a");
        db.with_conn(|conn| update_content(conn, "entry-a", "outside"))
            .unwrap();
        let marker = restore_edited_entry(&db, "other", "entry-b");
        assert!(marker_sequences(&db, PROJECT).is_empty());
        assert_refused(&db);
        assert_restore_unchanged(&db, "other", &marker);
    }
}

#[test]
fn head_points_to_the_next_update_event() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    apply_content_change(&db);
    let appended_id = entry_a_head_id(&db);
    update_entry_a_via_agent(&db);
    let head_id = entry_a_head_id(&db);
    assert_ne!(head_id, appended_id);
    db.with_conn(|conn| {
        let (latest_id, version, digest): (String, i64, String) = conn.query_row(
            "SELECT id, before_version, before_digest FROM narrative_change_events
             WHERE project_id = ?1 AND json_extract(object_key_json, '$.entryId') = 'entry-a'
             ORDER BY canonical_sequence DESC, event_ordinal DESC LIMIT 1",
            [PROJECT],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(head_id, latest_id);
        let after: (i64, String) = conn.query_row(
            "SELECT after_version, after_digest FROM narrative_change_events WHERE id = ?1",
            [&appended_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!((version, digest), after);
        Ok(())
    })
    .unwrap();
}

#[test]
fn creation_event_row_is_unchanged_by_later_updates() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    let creation_id = entry_a_head_id(&db);
    let read_creation = || {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT * FROM narrative_change_events WHERE id = ?1",
                [&creation_id],
                |row| {
                    let key: String = row.get("object_key_json")?;
                    assert_eq!(
                        serde_json::from_str::<Value>(&key).unwrap()["entryId"],
                        "entry-a"
                    );
                    (0..row.as_ref().column_count())
                        .map(|i| row.get::<_, rusqlite::types::Value>(i))
                        .collect::<rusqlite::Result<Vec<_>>>()
                },
            )?)
        })
        .unwrap()
    };
    let original = read_creation();
    apply_content_change(&db);
    assert_eq!(read_creation(), original);
    update_entry_a_via_agent(&db);
    assert_eq!(read_creation(), original);
}

#[test]
fn written_value_stays_visible_until_the_transaction_is_discarded() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    db.with_conn(|conn| update_content(conn, "entry-a", "outside"))
        .unwrap();
    let before = counts(&db);
    db.with_conn_mut(|conn| {
        let tx = conn.unchecked_transaction()?;
        let err = write_and_append_feed_updates_in_tx(
            &tx,
            PROJECT,
            &[target("entry-a", &["/content"])],
            &audit(),
            |c| update_content(c, "entry-a", "different"),
        )
        .unwrap_err();
        assert!(err
            .to_string()
            .contains("does not continue from the feed head"));
        assert_eq!(entry_a_content(&tx)?, "different");
        drop(tx);
        Ok(())
    })
    .unwrap();
    assert_eq!(db.with_conn(entry_a_content).unwrap(), "outside");
    assert_eq!(counts(&db), before);
}

#[test]
fn missing_snapshot_after_write_is_an_error_with_the_object_key() {
    // 現在の読み取りは行が無いと None ではなく Err を返すため、None を直接渡す。
    let key = target("entry-a", &["/content"]).object_key;
    let err = require_after_snapshot(None, &key).unwrap_err();
    assert_eq!(
        err.to_string(),
        format!("feed target has no canonical snapshot after write: {key}")
    );
}

// 読み直しの Err だけでは削除は戻らないので、取引を捨てる前後を確かめる。
#[test]
fn removed_target_row_is_an_error_and_discarding_restores_it() {
    let db = db();
    project(&db);
    create_entry(&db, "entry-a");
    create_entry(&db, "entry-b");
    let before = counts(&db);
    let state_before = entry_and_head_state(&db);
    db.with_conn_mut(|conn| {
        let tx = conn.unchecked_transaction()?;
        let err = write_and_append_feed_updates_in_tx(
            &tx,
            PROJECT,
            &[target("entry-a", &["/content"])],
            &audit(),
            |c| {
                let removed = c.execute("DELETE FROM codex_entries WHERE id='entry-a'", [])?;
                anyhow::ensure!(removed == 1);
                Ok(())
            },
        )
        .unwrap_err();
        assert!(format!("{err:#}").contains("not found in project"));
        assert!(!tx
            .prepare("SELECT 1 FROM codex_entries WHERE id='entry-a'")?
            .exists([])?);
        drop(tx);
        Ok(())
    })
    .unwrap();
    assert_eq!(counts(&db), before);
    assert_eq!(entry_and_head_state(&db), state_before);
}
