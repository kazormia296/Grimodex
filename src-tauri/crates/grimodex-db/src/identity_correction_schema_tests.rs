use crate::{test_support::current_schema_memory, Database};
use rusqlite::{params, Connection};
use std::path::Path;

#[derive(Clone, Copy)]
struct Rule<'a> {
    id: &'a str,
    rule_id: &'a str,
    revision_no: i64,
    supersedes: Option<&'a str>,
    state: &'a str,
    kind: &'a str,
    scope_kind: &'a str,
    scope_scene_id: Option<&'a str>,
    surface_text: Option<&'a str>,
    entry_id: Option<&'a str>,
    other_entry_id: Option<&'a str>,
    canonical_name: Option<&'a str>,
    keep_previous_as_alias: Option<i64>,
    provenance_kind: &'a str,
    provenance_ref: &'a str,
    request_id: &'a str,
}

impl<'a> Rule<'a> {
    fn valid(id: &'a str, kind: &'a str, request_id: &'a str) -> Self {
        let (surface_text, entry_id, other_entry_id, canonical_name, keep_previous_as_alias) =
            match kind {
                "must-link-surface" | "cannot-link-surface" | "preferred-binding" => {
                    (Some("Name"), Some("entry-a"), None, None, None)
                }
                "cannot-link-entries" | "suppressed-merge-candidate" => {
                    (None, Some("entry-a"), Some("entry-b"), None, None)
                }
                _ => (None, Some("entry-a"), None, Some("Canonical"), Some(1)),
            };
        Self {
            id,
            rule_id: id,
            revision_no: 1,
            supersedes: None,
            state: "active",
            kind,
            scope_kind: "any",
            scope_scene_id: None,
            surface_text,
            entry_id,
            other_entry_id,
            canonical_name,
            keep_previous_as_alias,
            provenance_kind: "manual",
            provenance_ref: "manual",
            request_id,
        }
    }
}

fn insert_rule(conn: &Connection, rule: Rule<'_>) -> rusqlite::Result<usize> {
    conn.execute(
        "INSERT INTO identity_correction_rule_revisions
            (id, project_id, rule_id, revision_no, supersedes_revision_id, state, kind,
             scope_kind, scope_scene_id, surface_text, entry_id, other_entry_id,
             canonical_name, keep_previous_as_alias, reason, provenance_kind,
             provenance_ref, actor_id, created_at, request_id)
         VALUES (?1, 'p', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                 NULL, ?14, ?15, 'author', 'now', ?16)",
        params![
            rule.id,
            rule.rule_id,
            rule.revision_no,
            rule.supersedes,
            rule.state,
            rule.kind,
            rule.scope_kind,
            rule.scope_scene_id,
            rule.surface_text,
            rule.entry_id,
            rule.other_entry_id,
            rule.canonical_name,
            rule.keep_previous_as_alias,
            rule.provenance_kind,
            rule.provenance_ref,
            rule.request_id,
        ],
    )
}

fn seed_project(db: &Database) {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES ('p', 'Project')",
            [],
        )?;
        Ok(())
    })
    .expect("seed project");
}

fn seed_proposal_revisions(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO narrative_extraction_runs
            (id, project_id, surface_path_id, scope_json, spec_json, spec_digest, status, created_at)
         VALUES ('run-erm', 'p', 'surface', '{}', '{}', 'digest', 'completed', 'now')",
        [],
    )?;
    conn.execute(
        "INSERT INTO narrative_proposal_sets
            (id, run_id, project_id, set_kind, status, summary_json, created_at, updated_at)
         VALUES ('set-erm', 'run-erm', 'p', 'test', 'draft', '{}', 'now', 'now')",
        [],
    )?;
    conn.execute(
        "INSERT INTO narrative_proposals
            (id, proposal_set_id, proposal_key, kind, payload_json, created_at, updated_at)
         VALUES ('proposal-erm', 'set-erm', 'proposal-key', 'test', '{}', 'now', 'now')",
        [],
    )?;
    conn.execute(
        "INSERT INTO narrative_proposal_revisions
            (id, proposal_id, revision_number, payload_json, origin_kind, created_at, created_by)
         VALUES ('proposal-r1', 'proposal-erm', 1, '{}', 'legacy-unbound', 'now', 'author'),
                ('proposal-r2', 'proposal-erm', 2, '{}', 'legacy-unbound', 'now', 'author')",
        [],
    )?;
    Ok(())
}

fn insert_operation(
    conn: &Connection,
    id: &str,
    project_id: &str,
    kind: &str,
    undoes: Option<&str>,
    request_id: &str,
    sequence: i64,
) -> rusqlite::Result<usize> {
    conn.execute(
        "INSERT INTO identity_lineage_operations
            (id, project_id, op_kind, undoes_operation_id, reason, actor_id, created_at,
             request_id, narrative_commit_id, applied_change_sequence)
         VALUES (?1, ?2, ?3, ?4, 'reason', 'author', 'now', ?5, NULL, ?6)",
        params![id, project_id, kind, undoes, request_id, sequence],
    )
}

fn insert_application(
    conn: &Connection,
    id: &str,
    rule_revision_id: &str,
    route: &str,
    outcome: &str,
    output_revision_id: Option<&str>,
    batch_id: Option<&str>,
) -> rusqlite::Result<usize> {
    conn.execute(
        "INSERT INTO identity_correction_applications
            (id, project_id, origin_proposal_revision_id, input_proposal_revision_id,
             output_proposal_revision_id, rule_revision_id, route, outcome, reason_code,
             reapply_batch_id, created_at)
         VALUES (?1, 'p', 'proposal-r1', 'proposal-r1', ?2, ?3, ?4, ?5, 'test', ?6, 'now')",
        params![
            id,
            output_revision_id,
            rule_revision_id,
            route,
            outcome,
            batch_id
        ],
    )
}

fn seed_all_erm_rows(db: &Database) {
    seed_project(db);
    db.with_conn(|conn| {
        insert_rule(
            conn,
            Rule::valid("rule-r1", "must-link-surface", "rule-request"),
        )?;
        insert_operation(conn, "op-1", "p", "merge", None, "op-request", 1)?;
        insert_operation(
            conn,
            "op-undo",
            "p",
            "undo",
            Some("op-1"),
            "undo-request",
            2,
        )?;
        conn.execute(
            "INSERT INTO identity_lineage_mappings
                (operation_id, ordinal, source_entry_id, target_entry_id, source_disposition)
             VALUES ('op-1', 0, 'entry-a', 'entry-b', 'retired')",
            [],
        )?;
        conn.execute(
            "INSERT INTO identity_lineage_reference_assignments
                (operation_id, ordinal, reference_kind, reference_id, from_entry_id, to_entry_id)
             VALUES ('op-1', 0, 'codex-entry', 'entry-a', 'entry-a', 'entry-b')",
            [],
        )?;
        seed_proposal_revisions(conn)?;
        insert_application(
            conn,
            "application-1",
            "rule-r1",
            "extraction",
            "conflict",
            None,
            Some("extraction-run-1"),
        )?;
        Ok(())
    })
    .expect("seed ERM rows");
}

fn seed_physical_v52_rules(db: &Database, marker: i32, ddl: &str) {
    db.migrate().expect("install unchanged workspace tables");
    db.with_conn(|conn| {
        let dependents = conn.prepare(
            "SELECT sql FROM sqlite_master WHERE tbl_name = 'identity_correction_rule_revisions'
               AND type IN ('index', 'trigger') AND sql IS NOT NULL",
        )?.query_map([], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        conn.execute("DROP TABLE identity_correction_rule_revisions", [])?;
        conn.execute_batch(ddl)?;
        for sql in dependents {
            conn.execute_batch(&sql)?;
        }
        conn.pragma_update(None, "user_version", marker)?;
        Ok(())
    })
    .expect("install the historical rule CHECKs");
    seed_all_erm_rows(db);
    db.with_conn(|conn| {
        insert_rule(
            conn,
            Rule::valid("deleted-rule", "must-link-surface", "deleted-request"),
        )?;
        let mut successor = Rule::valid("rule-r2", "must-link-surface", "successor-request");
        successor.rule_id = "rule-r1";
        successor.revision_no = 2;
        successor.supersedes = Some("rule-r1");
        successor.surface_text = Some("Successor");
        insert_rule(conn, successor)?;
        insert_rule(
            conn,
            Rule {
                id: "rule-r3",
                revision_no: 3,
                supersedes: Some("rule-r2"),
                state: "retired",
                request_id: "retire-request",
                ..successor
            },
        )?;
        conn.execute(
            "DELETE FROM identity_correction_rule_revisions WHERE id = 'deleted-rule'",
            [],
        )?;
        insert_application(
            conn,
            "application-2",
            "rule-r2",
            "reapply",
            "applied",
            Some("proposal-r2"),
            Some("reapply-batch-1"),
        )?;
        assert!(insert_rule(
            conn,
            Rule::valid("too-soon", "cannot-link-surface", "too-soon")
        )
        .is_err());
        Ok(())
    })
    .expect("seed complete revision lineage and applications under the old CHECKs");
}

const RULES_V52_DDL: &str = include_str!("../tests/fixtures/identity_correction_rules_v52.sql");

fn authority_rows(conn: &Connection) -> anyhow::Result<Vec<Vec<rusqlite::types::Value>>> {
    let mut rows = Vec::new();
    for table in [
        "identity_correction_rule_revisions",
        "identity_correction_applications",
    ] {
        let mut statement =
            conn.prepare(&format!("SELECT rowid, * FROM {table} ORDER BY rowid"))?;
        let columns = statement.column_count();
        for row in statement.query_map([], |row| {
            (0..columns)
                .map(|index| row.get(index))
                .collect::<rusqlite::Result<_>>()
        })? {
            rows.push(row?);
        }
    }
    Ok(rows)
}

#[test]
fn workspace_open_preserves_history_and_repairs_v53_checks_even_with_current_marker() {
    use crate::{
        migration_supervisor::{open_or_migrate_workspace_db, WorkspaceOpenDbOutcome},
        write_clock::read_db_clock,
    };
    use grimodex_core::workspace_schema::is_previous_workspace_schema_write_compatible;

    let fresh = current_schema_memory().expect("fresh schema");
    let rules_definition = |conn: &Connection| -> anyhow::Result<String> {
        let sql: String = conn.query_row(
            "SELECT sql FROM sqlite_master WHERE name = 'identity_correction_rule_revisions'",
            [],
            |row| row.get(0),
        )?;
        Ok(sql
            .split_once('(')
            .expect("table body")
            .1
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" "))
    };
    let fresh_definition = fresh
        .with_conn(rules_definition)
        .expect("fresh physical definition");
    // A marker plus the new kind name also falls short when the fields CHECK is old.
    let incomplete = RULES_V52_DDL.replace(
        "'must-link-surface',\n",
        "'must-link-surface',\n        'cannot-link-surface',\n",
    );
    for (marker, ddl) in [
        (52, RULES_V52_DDL),
        (53, RULES_V52_DDL),
        (53, incomplete.as_str()),
        (grimodex_core::SCHEMA_VERSION, RULES_V52_DDL),
        (grimodex_core::SCHEMA_VERSION, incomplete.as_str()),
    ] {
        let dir = std::env::temp_dir().join(format!("grimodex-rules-v53-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).expect("create workspace");
        let db = Database::new(&dir.join("grimodex.db")).expect("open v52 fixture");
        seed_physical_v52_rules(&db, marker, ddl);
        let rows_before = db.with_conn(authority_rows).expect("read historical rows");
        assert_eq!(rows_before.len(), 5);
        let clock_before = db.with_conn(read_db_clock).expect("read source DB clock");
        assert!(!db
            .with_conn(is_previous_workspace_schema_write_compatible)
            .unwrap());
        drop(db);

        let result = open_or_migrate_workspace_db(&dir).expect("open workspace");
        let WorkspaceOpenDbOutcome::Migrated {
            from_schema,
            to_schema,
            opened,
            ..
        } = result
        else {
            panic!("expected migration of the physical rule table, got {result:?}");
        };
        assert_eq!(
            (from_schema, to_schema),
            (marker, grimodex_core::SCHEMA_VERSION)
        );
        assert_eq!(
            opened.database.with_conn(authority_rows).unwrap(),
            rows_before
        );
        assert_eq!(
            opened.database.with_conn(rules_definition).unwrap(),
            fresh_definition
        );
        let clock_after = opened.database.with_conn(read_db_clock).unwrap();
        assert_ne!(
            clock_after.lineage, clock_before.lineage,
            "staged database lineage rotates"
        );
        assert!(
            clock_after.seq >= clock_before.seq,
            "the clock must not go backward"
        );
        drop(opened);

        let result = open_or_migrate_workspace_db(&dir).expect("open current workspace again");
        let WorkspaceOpenDbOutcome::Ready { opened, .. } = result else {
            panic!("expected current workspace, got {result:?}");
        };
        assert_eq!(
            opened.database.with_conn(authority_rows).unwrap(),
            rows_before
        );
        assert_eq!(
            opened.database.with_conn(read_db_clock).unwrap(),
            clock_after
        );
        opened.database.with_conn(|conn| {
            assert!(!conn.prepare("PRAGMA foreign_key_check")?.exists([])?);
            let rule = Rule::valid("negative", "cannot-link-surface", "negative-request");
            for invalid in [
                Rule { surface_text: None, ..rule },
                Rule { entry_id: None, ..rule },
                Rule { scope_kind: "exact", scope_scene_id: Some("scene-a"), ..rule },
                Rule { scope_scene_id: Some("scene-a"), ..rule },
                Rule { other_entry_id: Some("entry-b"), ..rule },
                Rule { canonical_name: Some("Name"), ..rule },
                Rule { keep_previous_as_alias: Some(0), ..rule },
            ] {
                assert!(insert_rule(conn, invalid).is_err());
            }
            insert_rule(conn, rule)?;
            assert_eq!(read_db_clock(conn)?.seq, clock_after.seq + 1);
            let immutable = conn.execute(
                "UPDATE identity_correction_rule_revisions SET reason = 'changed' WHERE id = 'negative'", [],
            ).unwrap_err();
            assert!(immutable.to_string().contains("ERM_IDENTITY_RULE_REVISION_IMMUTABLE"));
            conn.execute("DELETE FROM identity_correction_rule_revisions WHERE id = 'rule-r1'", [])?;
            let remaining = authority_rows(conn)?;
            assert_eq!(remaining.len(), 1, "the rule and application cascades still fire");
            assert_eq!(remaining[0][1], rusqlite::types::Value::Text("negative".into()));
            Ok(())
        }).expect("verify constraints and the write clock on the opened DB");
        drop(opened);
        std::fs::remove_dir_all(dir).expect("remove test workspace");
    }
}

#[test]
fn v53_workspace_open_preserves_external_rule_view_and_trigger() {
    use crate::migration_supervisor::{open_or_migrate_workspace_db, WorkspaceOpenDbOutcome};

    let dir = std::env::temp_dir().join(format!("grimodex-rules-v53-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).expect("create workspace");
    let db = Database::new(&dir.join("grimodex.db")).expect("open v52 fixture");
    seed_physical_v52_rules(&db, 52, RULES_V52_DDL);
    let dependent_sql = |conn: &Connection| -> anyhow::Result<Vec<String>> {
        Ok(conn
            .prepare(
                "SELECT sql FROM sqlite_master
                 WHERE name IN ('test_rule_view', 'test_application_trigger') ORDER BY name",
            )?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    };
    let (sql_before, rows_before) = db
        .with_conn(|conn| {
            assert!(!conn.pragma_query_value(None, "legacy_alter_table", |row| row.get::<_, bool>(0))?);
            conn.execute_batch(
                "CREATE VIEW test_rule_view AS SELECT id FROM identity_correction_rule_revisions;
                 CREATE TRIGGER test_application_trigger BEFORE INSERT ON identity_correction_applications
                 BEGIN
                     SELECT RAISE(ABORT, 'TEST_RULE_TRIGGER_FIRED')
                     FROM identity_correction_rule_revisions WHERE id = NEW.rule_revision_id;
                 END;",
            )?;
            Ok((dependent_sql(conn)?, authority_rows(conn)?))
        })
        .expect("add rule dependents outside the rebuilt table");
    assert_eq!(sql_before.len(), 2);
    assert_eq!(rows_before.len(), 5);
    drop(db);

    let result = open_or_migrate_workspace_db(&dir).expect("open workspace");
    let WorkspaceOpenDbOutcome::Migrated {
        from_schema,
        to_schema,
        opened,
        ..
    } = result
    else {
        panic!("expected migration with a rule view and trigger, got {result:?}");
    };
    assert_eq!((from_schema, to_schema), (52, grimodex_core::SCHEMA_VERSION));
    opened
        .database
        .with_conn(|conn| {
            assert_eq!(dependent_sql(conn)?, sql_before);
            assert_eq!(authority_rows(conn)?, rows_before);
            assert!(
                grimodex_core::workspace_schema::has_identity_correction_application_rule_fk(conn)?
            );
            assert!(!conn
                .prepare("PRAGMA foreign_key_check('identity_correction_applications')")?
                .exists([])?);
            assert!(!conn
                .pragma_query_value(None, "legacy_alter_table", |row| row.get::<_, bool>(0))?);
            let rule_id: String = conn.query_row(
                "SELECT id FROM test_rule_view WHERE id = 'rule-r1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(rule_id, "rule-r1");
            let error = insert_application(
                conn,
                "test-application",
                &rule_id,
                "extraction",
                "conflict",
                None,
                Some("test-batch"),
            )
            .expect_err("the application trigger aborts the insert");
            assert!(
                error.to_string().contains("TEST_RULE_TRIGGER_FIRED"),
                "{error}"
            );
            Ok(())
        })
        .expect("verify dependent SQL, history and behavior after migration");
    drop(opened);
    std::fs::remove_dir_all(dir).expect("remove test workspace");
}

#[test]
fn v53_rule_rebuild_rolls_back_after_drop_and_can_retry() {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};

    let db = Database::new(Path::new(":memory:")).expect("open fixture");
    seed_physical_v52_rules(&db, 52, RULES_V52_DDL);
    let before = db.with_conn(authority_rows).expect("read fixture");
    let denied = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let observe = denied.clone();
    use std::sync::atomic::Ordering::SeqCst;
    db.with_conn_mut(|conn| {
        conn.authorizer(Some(move |context: AuthContext<'_>| match context.action {
            AuthAction::AlterTable {
                table_name: "identity_correction_rule_revisions_v53",
                ..
            } => {
                observe.store(true, SeqCst);
                Authorization::Deny
            }
            _ => Authorization::Allow,
        }))?;
        Ok(())
    })
    .expect("deny rename after DROP");
    db.migrate().expect_err("v53 fails after DROP");
    assert!(
        denied.load(SeqCst),
        "migration reached the rename after DROP"
    );
    db.with_conn_mut(|conn| {
        conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        assert_eq!(authority_rows(conn)?, before);
        assert!(conn.is_autocommit());
        assert!(conn.pragma_query_value(None, "foreign_keys", |row| row.get::<_, bool>(0))?);
        assert!(!conn.pragma_query_value(None, "legacy_alter_table", |row| row.get::<_, bool>(0))?);
        assert_eq!(
            conn.pragma_query_value(None, "user_version", |row| row.get::<_, i32>(0))?,
            52
        );
        assert!(!grimodex_core::workspace_schema::has_v53_identity_correction_rule_checks(conn)?);
        Ok(())
    })
    .expect("old table and children survived, connection settings restored");
    db.migrate().expect("retry without injected failure");
    db.with_conn(|conn| {
        assert_eq!(authority_rows(conn)?, before);
        assert!(!conn.pragma_query_value(None, "legacy_alter_table", |row| row.get::<_, bool>(0))?);
        Ok(())
    })
    .expect("retry preserves history and restores connection settings");
}

#[test]
fn erm_fresh_install_creates_all_objects() {
    let db = Database::new(Path::new(":memory:")).expect("open empty workspace");
    db.migrate().expect("install current schema");
    db.with_conn(|conn| {
        let version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        assert_eq!(version, grimodex_core::SCHEMA_VERSION);
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
    .expect("verify fresh install checkpoint");
}

#[test]
fn erm_schema_48_migrates_version_47_and_installs_all_objects() {
    let db = current_schema_memory().expect("v47 current schema fixture");
    db.with_conn(|conn| {
        conn.execute_batch(
            "DROP TABLE identity_correction_applications;
             DROP TABLE identity_lineage_reference_assignments;
             DROP TABLE identity_lineage_mappings;
             DROP TABLE identity_lineage_operations;
             DROP TABLE identity_correction_rule_revisions;
             PRAGMA user_version = 47;",
        )?;
        Ok(())
    })
    .expect("prepare a version-47 database");

    db.migrate().expect("migrate version 47 to current");
    db.with_conn(|conn| {
        let version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        assert_eq!(version, grimodex_core::SCHEMA_VERSION);
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        for table in [
            "identity_correction_rule_revisions",
            "identity_lineage_operations",
            "identity_lineage_mappings",
            "identity_lineage_reference_assignments",
            "identity_correction_applications",
        ] {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                [table],
                |row| row.get(0),
            )?;
            assert!(exists, "missing migrated table {table}");
        }
        Ok(())
    })
    .expect("verify v47 checkpoint");
}

#[test]
fn current_schema_marker_only_upgrade_from_previous_requires_checkpoint() {
    let db = current_schema_memory().expect("current schema fixture");
    let schema_version_before = db
        .with_conn(|conn| {
            Ok(conn.pragma_query_value(None, "schema_version", |row| row.get::<_, i64>(0))?)
        })
        .expect("read SQLite schema version");
    db.with_conn(|conn| {
        conn.pragma_update(
            None,
            "user_version",
            grimodex_core::PREVIOUS_COMPATIBLE_SCHEMA_VERSION,
        )?;
        Ok(())
    })
    .expect("set previous schema marker");

    db.migrate()
        .expect("finalize converged previous marker without waiting");
    db.with_conn(|conn| {
        let version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        let schema_version_after: i64 =
            conn.pragma_query_value(None, "schema_version", |row| row.get(0))?;
        assert_eq!(version, grimodex_core::SCHEMA_VERSION);
        assert_eq!(schema_version_after, schema_version_before);
        assert!(grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)?);
        Ok(())
    })
    .expect("verify marker-only finalization");
}

#[test]
fn erm_rule_revision_checks_and_uniques_match_schema_contract() {
    let db = current_schema_memory().expect("current schema");
    seed_project(&db);
    db.with_conn(|conn| {
        for (id, kind) in [
            ("rule-surface", "must-link-surface"),
            ("rule-pair", "cannot-link-entries"),
            ("rule-binding", "preferred-binding"),
            ("rule-canonical", "preferred-canonical-name"),
            ("rule-suppressed", "suppressed-merge-candidate"),
        ] {
            insert_rule(conn, Rule::valid(id, kind, id))?;
        }
        let mut exact = Rule::valid("rule-exact", "must-link-surface", "request-exact");
        exact.scope_kind = "exact";
        exact.scope_scene_id = Some("scene-id");
        exact.provenance_kind = "review-proposal";
        exact.provenance_ref = "proposal-r1";
        insert_rule(conn, exact)?;

        let mut successor = Rule::valid("rule-next", "must-link-surface", "request-next");
        successor.rule_id = "rule-surface";
        successor.revision_no = 2;
        successor.supersedes = Some("rule-surface");
        insert_rule(conn, successor)?;

        let mut invalid = Vec::new();
        let mut row = Rule::valid(
            "bad-surface-missing",
            "must-link-surface",
            "bad-surface-missing",
        );
        row.surface_text = None;
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-surface-entry",
            "must-link-surface",
            "bad-surface-entry",
        );
        row.entry_id = None;
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-surface-other",
            "must-link-surface",
            "bad-surface-other",
        );
        row.other_entry_id = Some("entry-b");
        invalid.push(row);
        let mut row = Rule::valid("bad-surface-name", "must-link-surface", "bad-surface-name");
        row.canonical_name = Some("Wrong");
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-surface-alias",
            "must-link-surface",
            "bad-surface-alias",
        );
        row.keep_previous_as_alias = Some(1);
        invalid.push(row);
        let mut row = Rule::valid("bad-pair-entry", "cannot-link-entries", "bad-pair-entry");
        row.entry_id = None;
        invalid.push(row);
        let mut row = Rule::valid("bad-pair-other", "cannot-link-entries", "bad-pair-other");
        row.other_entry_id = None;
        invalid.push(row);
        let mut row = Rule::valid("bad-pair-order", "cannot-link-entries", "bad-pair-order");
        row.entry_id = Some("entry-z");
        row.other_entry_id = Some("entry-a");
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-pair-surface",
            "cannot-link-entries",
            "bad-pair-surface",
        );
        row.surface_text = Some("Name");
        invalid.push(row);
        let mut row = Rule::valid("bad-pair-name", "cannot-link-entries", "bad-pair-name");
        row.canonical_name = Some("Wrong");
        invalid.push(row);
        let mut row = Rule::valid("bad-pair-alias", "cannot-link-entries", "bad-pair-alias");
        row.keep_previous_as_alias = Some(0);
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-canonical-entry",
            "preferred-canonical-name",
            "bad-canonical-entry",
        );
        row.entry_id = None;
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-canonical-name",
            "preferred-canonical-name",
            "bad-canonical-name",
        );
        row.canonical_name = None;
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-canonical-alias",
            "preferred-canonical-name",
            "bad-canonical-alias",
        );
        row.keep_previous_as_alias = None;
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-canonical-alias-value",
            "preferred-canonical-name",
            "bad-canonical-alias-value",
        );
        row.keep_previous_as_alias = Some(2);
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-canonical-surface",
            "preferred-canonical-name",
            "bad-canonical-surface",
        );
        row.surface_text = Some("Name");
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-canonical-other",
            "preferred-canonical-name",
            "bad-canonical-other",
        );
        row.other_entry_id = Some("entry-b");
        invalid.push(row);
        let mut row = Rule::valid("bad-any-scene", "must-link-surface", "bad-any-scene");
        row.scope_scene_id = Some("scene-id");
        invalid.push(row);
        let mut row = Rule::valid("bad-exact-scene", "must-link-surface", "bad-exact-scene");
        row.scope_kind = "exact";
        invalid.push(row);
        let mut row = Rule::valid("bad-scope-kind", "must-link-surface", "bad-scope-kind");
        row.scope_kind = "project";
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-first-supersedes",
            "must-link-surface",
            "bad-first-supersedes",
        );
        row.supersedes = Some("prior");
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-next-no-supersedes",
            "must-link-surface",
            "bad-next-no-supersedes",
        );
        row.revision_no = 2;
        invalid.push(row);
        let mut row = Rule::valid(
            "bad-revision-zero",
            "must-link-surface",
            "bad-revision-zero",
        );
        row.revision_no = 0;
        invalid.push(row);
        let mut row = Rule::valid("bad-state", "must-link-surface", "bad-state");
        row.state = "deleted";
        invalid.push(row);
        let row = Rule::valid("bad-kind", "unknown", "bad-kind");
        invalid.push(row);
        for row in invalid {
            assert!(
                insert_rule(conn, row).is_err(),
                "invalid rule row passed: {}",
                row.id
            );
        }

        let mut duplicate_series = Rule::valid(
            "rule-series-duplicate",
            "must-link-surface",
            "request-series-duplicate",
        );
        duplicate_series.rule_id = "rule-surface";
        assert!(insert_rule(conn, duplicate_series).is_err());

        let mut duplicate_supersedes = Rule::valid(
            "rule-next-duplicate",
            "must-link-surface",
            "request-next-duplicate",
        );
        duplicate_supersedes.revision_no = 2;
        duplicate_supersedes.supersedes = Some("rule-surface");
        assert!(insert_rule(conn, duplicate_supersedes).is_err());

        let mut duplicate_request = Rule::valid(
            "rule-request-duplicate",
            "must-link-surface",
            "rule-surface",
        );
        duplicate_request.rule_id = "another-rule";
        assert!(insert_rule(conn, duplicate_request).is_err());
        Ok(())
    })
    .expect("verify rule revision CHECK and UNIQUE constraints");
}

#[test]
fn erm_lineage_and_application_constraints_match_schema_contract() {
    let db = current_schema_memory().expect("current schema");
    seed_project(&db);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES ('p2', 'Other')",
            [],
        )?;
        insert_rule(
            conn,
            Rule::valid("rule-r1", "must-link-surface", "rule-request"),
        )?;
        insert_operation(conn, "op-1", "p", "merge", None, "op-request", 1)?;
        assert!(insert_operation(
            conn,
            "op-undo",
            "p",
            "undo",
            Some("op-1"),
            "undo-request",
            2
        )
        .is_ok());
        assert!(insert_operation(
            conn,
            "op-undo-duplicate",
            "p",
            "undo",
            Some("op-1"),
            "undo-request-duplicate",
            3
        )
        .is_err());
        assert!(
            insert_operation(conn, "op-no-target", "p", "undo", None, "op-no-target", 4).is_err()
        );
        assert!(insert_operation(
            conn,
            "op-wrong-target",
            "p",
            "merge",
            Some("op-1"),
            "op-wrong-target",
            5
        )
        .is_err());
        assert!(insert_operation(
            conn,
            "op-cross-project",
            "p2",
            "undo",
            Some("op-1"),
            "op-cross-project",
            6
        )
        .is_err());
        assert!(
            insert_operation(conn, "op-bad-kind", "p", "unknown", None, "op-bad-kind", 7).is_err()
        );
        assert!(insert_operation(
            conn,
            "op-request-duplicate",
            "p",
            "split",
            None,
            "op-request",
            8
        )
        .is_err());

        conn.execute(
            "INSERT INTO identity_lineage_mappings
                (operation_id, ordinal, source_entry_id, target_entry_id, source_disposition)
             VALUES ('op-1', 0, 'entry-a', 'entry-b', 'retained')",
            [],
        )?;
        assert!(conn
            .execute(
                "INSERT INTO identity_lineage_mappings
                (operation_id, ordinal, source_entry_id, target_entry_id, source_disposition)
             VALUES ('op-1', 1, 'entry-a', 'entry-b', 'unknown')",
                [],
            )
            .is_err());
        conn.execute(
            "INSERT INTO identity_lineage_reference_assignments
                (operation_id, ordinal, reference_kind, reference_id, from_entry_id, to_entry_id)
             VALUES ('op-1', 0, 'codex-entry', 'entry-a', 'entry-a', 'entry-b')",
            [],
        )?;
        seed_proposal_revisions(conn)?;
        assert!(insert_application(
            conn,
            "app-conflict",
            "rule-r1",
            "extraction",
            "conflict",
            None,
            Some("extraction-run-1")
        )
        .is_ok());
        assert!(insert_application(
            conn,
            "app-applied",
            "rule-r1",
            "reapply",
            "applied",
            Some("proposal-r2"),
            Some("batch-1")
        )
        .is_ok());
        assert!(insert_application(
            conn,
            "app-applied-no-output",
            "rule-r1",
            "reapply",
            "applied",
            None,
            Some("batch-2")
        )
        .is_err());
        assert!(insert_application(
            conn,
            "app-conflict-output",
            "rule-r1",
            "reapply",
            "conflict",
            Some("proposal-r2"),
            Some("batch-3")
        )
        .is_err());
        // route / outcome / provenance vocabularies belong to the later
        // writers (ERM PR 2-3), so the schema leaves them open; the batch id
        // is required so the retry uniqueness cannot be bypassed by NULL.
        assert!(insert_application(
            conn,
            "app-null-batch",
            "rule-r1",
            "reapply",
            "stale",
            None,
            None
        )
        .is_err());
        assert!(insert_application(
            conn,
            "app-batch-duplicate",
            "rule-r1",
            "reapply",
            "stale",
            None,
            Some("batch-1")
        )
        .is_err());
        Ok(())
    })
    .expect("verify lineage and application constraints");
}

#[test]
fn erm_writer_owned_vocabularies_stay_open_in_the_schema() {
    // DR-M3-39: the route / outcome / provenance vocabularies and the optional
    // provenance reference and lineage reason belong to the later writers
    // (ERM PR 2-3). The schema must not close them, or a writer would need
    // another schema bump.
    let db = current_schema_memory().expect("current schema");
    seed_all_erm_rows(&db);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO identity_correction_rule_revisions
                (id, project_id, rule_id, revision_no, state, kind, scope_kind,
                 surface_text, entry_id, provenance_kind, provenance_ref, actor_id,
                 created_at, request_id)
             VALUES ('rule-open', 'p', 'rule-open', 1, 'active', 'must-link-surface', 'any',
                     'Open', 'entry-a', 'future-provenance', NULL, 'author', 'now',
                     'open-request')",
            [],
        )?;
        conn.execute(
            "INSERT INTO identity_lineage_operations
                (id, project_id, op_kind, reason, actor_id, created_at, request_id,
                 applied_change_sequence, ai_disclosure_choice)
             VALUES ('op-open', 'p', 'merge', NULL, 'author', 'now', 'op-open-request', 1,
                     'future-choice')",
            [],
        )?;
        insert_application(
            conn,
            "app-open",
            "rule-r1",
            "future-route",
            "future-outcome",
            None,
            Some("batch-open"),
        )?;
        Ok(())
    })
    .expect("writer-owned vocabularies and optional columns are accepted");
}

#[test]
fn all_erm_tables_reject_updates_and_renderer_generic_sql_read_write() {
    let db = current_schema_memory().expect("current schema");
    seed_all_erm_rows(&db);
    db.with_conn(|conn| {
        for sql in [
            "UPDATE identity_correction_rule_revisions SET state = 'retired' WHERE id = 'rule-r1'",
            "UPDATE identity_lineage_operations SET reason = 'changed' WHERE id = 'op-1'",
            "UPDATE identity_lineage_mappings SET target_entry_id = 'changed' WHERE operation_id = 'op-1'",
            "UPDATE identity_lineage_reference_assignments SET to_entry_id = 'changed' WHERE operation_id = 'op-1'",
            "UPDATE identity_correction_applications SET reason_code = 'changed' WHERE id = 'application-1'",
        ] {
            assert!(conn.execute(sql, []).is_err(), "UPDATE unexpectedly passed: {sql}");
        }
        Ok(())
    })
    .expect("verify immutable update guards");

    for table in [
        "identity_correction_rule_revisions",
        "identity_lineage_operations",
        "identity_lineage_mappings",
        "identity_lineage_reference_assignments",
        "identity_correction_applications",
    ] {
        let read =
            db.execute_renderer_profile_egress(&format!("SELECT * FROM {table}"), &[], "all");
        assert!(
            read.is_err(),
            "renderer read unexpectedly passed for {table}"
        );
        let write = db.execute_renderer_profile_egress(&format!("DELETE FROM {table}"), &[], "run");
        assert!(
            write.is_err(),
            "renderer write unexpectedly passed for {table}"
        );
    }
}

#[test]
fn project_delete_cascades_every_erm_table() {
    let db = current_schema_memory().expect("current schema");
    seed_all_erm_rows(&db);
    crate::domain_writes::project_delete(
        &db,
        crate::domain_writes::ProjectDeletePayload {
            project_id: "p".to_string(),
        },
    )
    .expect("project delete must cascade through ERM history");
    db.with_conn(|conn| {
        for table in [
            "identity_correction_rule_revisions",
            "identity_lineage_operations",
            "identity_lineage_mappings",
            "identity_lineage_reference_assignments",
            "identity_correction_applications",
        ] {
            let count: i64 =
                conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })?;
            assert_eq!(count, 0, "project delete left rows in {table}");
        }
        Ok(())
    })
    .expect("verify ERM rows were removed");
}
