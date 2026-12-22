use super::decision::{
    decide_health_finding, DecideError, DecideView, StructureHealthDecidePayload, MAX_SAFE_INTEGER,
};
use super::*;
use crate::{
    agent_writes::{
        agent_codex_create_impl, agent_codex_delete_impl, agent_undo_journal_impl,
        renderer_codex_delete_impl, AgentCodexDeletePayload, AgentUndoJournalPayload,
        RendererCanonicalWriteContext,
    },
    codex_writes::{agent_codex_mutate_impl, AgentCodexMutationPayload},
    identity_correction::{
        create_rule_revision, retire_rule_revision, supersede_rule_revision,
        RetireRuleRevisionPayload, RuleRevisionFields, RuleRevisionPayload,
        RuleRevisionWriteContext,
    },
    narrative_extraction::change_feed::NarrativeChangeOrigin,
    narrative_extraction::ensure_scope_registry_in_tx,
    read_db_clock,
    test_support::current_schema_memory,
    write_clock::rotate_db_lineage,
    Database,
};
use anyhow::Result;
use serde_json::{json, Value};

const PROJECT: &str = "project-zuno";
const OTHER_PROJECT: &str = "project-kefa";
const ENTRY: &str = "entry-fravi";
const RELATION: &str = "relation-voru";
const A: &[&str] = &["fact-velu", "fact-nepa"];
const B: &[&str] = &["fact-tizu"];

fn insert_entry(conn: &Connection, project_id: &str, entry_id: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO codex_entries (project_id, id, name, version) VALUES (?1, ?2, 'Zuvemi', 1)",
        params![project_id, entry_id],
    )?;
    Ok(())
}

fn insert_relation(conn: &Connection) -> Result<()> {
    conn.execute(
        "INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id)
         VALUES (?1, ?2, ?3, 'entry-jiku')",
        params![RELATION, PROJECT, ENTRY],
    )?;
    Ok(())
}

fn fixture() -> Result<Database> {
    let db = current_schema_memory()?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id) VALUES (?1), (?2)",
            [PROJECT, OTHER_PROJECT],
        )?;
        ensure_scope_registry_in_tx(conn, PROJECT, "2026-12-08T00:00:00.000Z")?;
        insert_entry(conn, PROJECT, ENTRY)?;
        insert_entry(conn, PROJECT, "entry-jiku")?;
        insert_entry(conn, OTHER_PROJECT, "entry-fexo")?;
        insert_relation(conn)?;
        Ok(())
    })?;
    Ok(db)
}

fn rule_authority(request_id: &str) -> RendererCanonicalWriteContext {
    RendererCanonicalWriteContext {
        request_id: request_id.into(),
        event_uid: format!("event-{request_id}"),
        authority_session_id: None,
        origin: NarrativeChangeOrigin::Human,
        authority_route: "human-direct".into(),
        caller: "human-ui".into(),
        controls: [
            "runtime-policy",
            "actor-context",
            "typed-writer",
            "occ",
            "change-event",
            "change-feed",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect(),
        provenance: None,
        writes_authority_protected_field: false,
        original_transaction_id: None,
        undo_journal_id: None,
        context_mode: None,
        icon: None,
        children_budget: None,
        notes: None,
        canonical_payload: None,
    }
}

fn surface_rule(project_id: &str, entry_id: &str, surface: &str) -> RuleRevisionPayload {
    RuleRevisionPayload {
        project_id: project_id.into(),
        fields: RuleRevisionFields {
            kind: "must-link-surface".into(),
            scope_kind: "any".into(),
            scope_scene_id: None,
            surface_text: Some(surface.into()),
            entry_id: Some(entry_id.into()),
            other_entry_id: None,
            canonical_name: None,
            keep_previous_as_alias: None,
            reason: None,
        },
        context: RuleRevisionWriteContext {
            session_id: "health-test-session".into(),
        },
    }
}

fn create_surface_rule(
    db: &Database,
    project_id: &str,
    entry_id: &str,
    surface: &str,
) -> Result<serde_json::Value> {
    create_rule_revision(
        db,
        surface_rule(project_id, entry_id, surface),
        rule_authority(&format!("create-{surface}")),
    )
}

fn generic() -> HealthSubject<'static> {
    HealthSubject::GenericSurface(ENTRY)
}

fn present<'a>(facts: &'a [&'a str]) -> HealthChange<'a> {
    HealthChange::Present(HealthBasis {
        detector_version: "detector-1",
        reason_code: "surface-matches-multiple-entries",
        facts,
    })
}

fn detail(conn: &Connection, id: &FindingId, now_ms: i64) -> Result<HealthDetail> {
    Ok(read_health_finding(conn, PROJECT, id, now_ms)?.expect("finding exists"))
}

fn counters(conn: &Connection) -> Result<(u64, i64)> {
    Ok((conn.total_changes(), read_db_clock(conn)?.seq))
}

#[test]
fn entry_surface_rejects_unregistered_reasons_without_writing() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let record = |reason_code| {
            record_health_change_in_tx(
                &tx,
                PROJECT,
                HealthSubject::AmbiguousIdentity("Zuvemi"),
                HealthChange::Present(HealthBasis {
                    detector_version: "1",
                    reason_code,
                    facts: A,
                }),
                100,
            )
        };
        let before = counters(&tx)?;
        assert!(matches!(
            record("unknown"),
            Err(HealthStorageError::UnregisteredReason)
        ));
        assert_eq!(counters(&tx)?, before);
        let id = record("surface-matches-multiple-entries")?;
        let opened = detail(&tx, &id, 100)?;
        let before = counters(&tx)?;
        assert!(matches!(
            record("source-missing"),
            Err(HealthStorageError::UnregisteredReason)
        ));
        assert_eq!(counters(&tx)?, before);
        assert_eq!(detail(&tx, &id, 100)?, opened);
        Ok(())
    })
}

#[test]
fn entry_surface_reason_must_match_byte_for_byte() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let record = |reason_code| {
            record_health_change_in_tx(
                &tx,
                PROJECT,
                HealthSubject::AmbiguousIdentity("Zuvemi"),
                HealthChange::Present(HealthBasis {
                    detector_version: "1",
                    reason_code,
                    facts: &[ENTRY, "entry-jiku"],
                }),
                100,
            )
        };
        let before = counters(&tx)?;
        for reason in [
            "",
            "SURFACE-MATCHES-MULTIPLE-ENTRIES",
            " surface-matches-multiple-entries ",
            "surface－matches-multiple-entries",
        ] {
            assert!(
                matches!(record(reason), Err(HealthStorageError::UnregisteredReason)),
                "{reason:?}"
            );
            assert_eq!(counters(&tx)?, before, "{reason:?}");
        }
        let id = record("surface-matches-multiple-entries")?;
        assert_eq!(active_ambiguous_count(&tx, PROJECT)?, 1);
        assert_eq!(detail(&tx, &id, 100)?.history[0].change_kind, "opened");
        Ok(())
    })
}

fn entry_surface_basis_digest(facts: &[&str]) -> [u8; 32] {
    HealthBasis {
        detector_version: "1",
        reason_code: "surface-matches-multiple-entries",
        facts,
    }
    .digest()
}

#[test]
fn basis_digest_ignores_fact_order_and_duplicates() {
    let digest = entry_surface_basis_digest(&[ENTRY, "entry-jiku"]);
    assert_eq!(digest, entry_surface_basis_digest(&["entry-jiku", ENTRY]));
    assert_eq!(digest, entry_surface_basis_digest(&[ENTRY, ENTRY, "entry-jiku"]));
}

#[test]
fn two_shared_notations_make_two_findings() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            r#"UPDATE codex_entries SET name = 'Zuvemi', aliases = '["Tavo"]'
                WHERE project_id = ?1"#,
            [PROJECT],
        )?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 100)?;
        assert_eq!(active_ambiguous_count(&tx, PROJECT)?, 2);
        let expected = entry_surface_basis_digest(&[ENTRY, "entry-jiku"]);
        for surface in ["Zuvemi", "Tavo"] {
            let key = SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity(surface))?;
            let basis: [u8; 32] = tx.query_row(
                "SELECT basis_digest FROM narrative_structure_health_findings
                  WHERE project_id = ?1 AND finding_id = ?2 AND state = 'active'",
                params![PROJECT, key.finding_id(PROJECT)],
                |row| row.get(0),
            )?;
            assert_eq!(basis, expected, "{surface}");
        }
        Ok(())
    })
}

#[test]
fn same_surface_counts_distinct_entries_and_keeps_only_digests() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            r#"UPDATE codex_entries SET name = ' ZÉVUMI ',
                aliases = '["Zévumi","Tavo","TAVO","Kivi"," ","Zuvemi"]',
                excluded_aliases = '[" kivi "]' WHERE id = ?1"#,
            [ENTRY],
        )?;
        tx.execute(
            r#"UPDATE codex_entries SET type = 'location', context_mode = 'hidden',
                name = 'zévumi', aliases = '["Kivi"," "]' WHERE id = 'entry-jiku'"#,
            [],
        )?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 100)?;
        let active = list_active_health_findings(&tx, PROJECT, 10, None, 100)?;
        assert_eq!(active.findings.len(), 1);
        let key = SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("zévumi"))?;
        let id = key.finding_id(PROJECT);
        assert_eq!(active.findings[0].finding_id, id);
        assert_eq!(active.findings[0].subject_id, None);
        let digests = tx.query_row(
            "SELECT surface_digest, basis_digest FROM narrative_structure_health_findings
              WHERE project_id = ?1 AND finding_id = ?2 AND other_rule_id IS NULL",
            params![PROJECT, id],
            |row| Ok((row.get::<_, FindingId>(0)?, row.get::<_, FindingId>(1)?)),
        )?;
        assert_eq!(Some(digests.0), key.surface_digest);
        let basis = HealthBasis {
            detector_version: "1",
            reason_code: "surface-matches-multiple-entries",
            facts: &[ENTRY, "entry-jiku"],
        };
        assert_eq!(digests.1, basis.digest());
        let before = counters(&tx)?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 101)?;
        assert_eq!(counters(&tx)?, before);

        tx.execute(
            r#"INSERT INTO codex_entries (id, project_id, name, aliases)
               VALUES ('third', ?1, 'Other', '["Zévumi"]')"#,
            [PROJECT],
        )?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 102)?;
        assert_eq!(detail(&tx, &id, 102)?.history[0].change_kind, "changed");
        tx.execute(
            "UPDATE codex_entries SET name = 'Solo' WHERE id = 'entry-jiku'",
            [],
        )?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 103)?;
        assert_eq!(detail(&tx, &id, 103)?.history[0].changed_at_ms, 103);
        tx.execute(
            "UPDATE codex_entries SET aliases = NULL WHERE id = 'third'",
            [],
        )?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 104)?;
        assert_eq!(detail(&tx, &id, 104)?.finding.state, "resolved");
        Ok(())
    })
}

#[test]
fn same_surface_unchecked_rows_are_skipped_as_whole_entries() -> Result<()> {
    fixture()?.with_conn(|conn| {
        conn.execute(
            r#"INSERT INTO codex_entries (project_id, id, name, aliases, excluded_aliases) VALUES
                (?1, NULL, 'Missing ID', NULL, NULL),
                (?1, CAST(X'FF' AS TEXT), 'Bad ID', NULL, NULL),
                (?1, 'name', CAST(X'FF' AS TEXT), '["Partial"]', NULL),
                (?1, 'aliases', 'Bad aliases', CAST(X'FF' AS TEXT), NULL),
                (?1, 'excluded', 'Bad exclusions', NULL, CAST(X'FF' AS TEXT)),
                (?1, 'surrogate', 'Surrogate', '["\uD800"]', NULL),
                (?1, 'broken', 'Broken', '["Partial"]', '['),
                (?1, 'wrong-type', 'Wrong type', '[1]', NULL),
                (?1, 'both', 'Both', 'not JSON', '{}'),
                (?1, 'ok', 'Tavo', '["Kivi","Solo"]', '["Solo"]')"#,
            [PROJECT],
        )?;
        let scan = collect_entry_surfaces(conn, PROJECT)?;
        assert_eq!(scan.unchecked_entry_count(), 9);
        let surfaces = scan.surfaces;
        assert_eq!(surfaces.len(), 3);
        assert_eq!(surfaces["zuvemi"].len(), 2);
        assert_eq!(surfaces["tavo"], ["ok"]);
        assert_eq!(surfaces["kivi"], ["ok"]);
        Ok(())
    })
}

#[test]
fn same_surface_unchecked_project_preserves_findings_and_decisions() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        insert_entry(&tx, PROJECT, "third")?;
        tx.execute(
            r#"UPDATE codex_entries SET aliases = '["Tavo"]' WHERE project_id = ?1"#,
            [PROJECT],
        )?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 100)?;
        let id = SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?
            .finding_id(PROJECT);
        let version = detail(&tx, &id, 100)?.finding.version;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                version,
                &read_db_clock(&tx)?.lineage,
                HealthDecision::Snooze(200),
                101,
            )?,
            DecisionOutcome::Applied {
                version: version + 1
            }
        );
        let snoozed = detail(&tx, &id, 102)?;
        let old_alias =
            SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Tavo"))?.finding_id(PROJECT);
        let active = detail(&tx, &old_alias, 102)?;
        let basis = || {
            tx.query_row(
                "SELECT basis_digest FROM narrative_structure_health_findings
                  WHERE project_id = ?1 AND finding_id = ?2",
                params![PROJECT, id],
                |row| row.get::<_, [u8; 32]>(0),
            )
        };
        let original_basis = basis()?;
        // The readable subset would change Zuvemi, resolve Tavo and open Kivi.
        tx.execute(
            r#"UPDATE codex_entries SET aliases = '["Kivi"]' WHERE project_id = ?1"#,
            [PROJECT],
        )?;
        tx.execute(
            r#"UPDATE codex_entries SET aliases = '["\uD800"]' WHERE id = 'third'"#,
            [],
        )?;
        let assert_stopped = || -> Result<()> {
            let before = counters(&tx)?;
            detect_same_surfaces_in_tx(&tx, PROJECT, 102)?;
            assert_eq!(counters(&tx)?, before);
            assert_eq!(active_ambiguous_count(&tx, PROJECT)?, 2);
            assert_eq!(detail(&tx, &id, 102)?, snoozed);
            assert_eq!(basis()?, original_basis);
            assert_eq!(detail(&tx, &old_alias, 102)?, active);
            Ok(())
        };
        assert_stopped()?;

        // Only an unrelated entry's exclusions are unreadable this time.
        tx.execute(
            "UPDATE codex_entries SET name = 'Solo', aliases = NULL WHERE id = 'third'",
            [],
        )?;
        tx.execute(
            "INSERT INTO codex_entries (project_id, id, name, excluded_aliases)
             VALUES (?1, 'unrelated', 'Other', '[')",
            [PROJECT],
        )?;
        assert_stopped()
    })
}

#[test]
fn same_surface_unchecked_subset_cannot_recur_until_repaired() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        insert_entry(&tx, PROJECT, "third")?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 100)?;
        let id = SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?
            .finding_id(PROJECT);
        tx.execute(
            "UPDATE codex_entries SET name = id WHERE project_id = ?1",
            [PROJECT],
        )?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 101)?;
        let resolved = detail(&tx, &id, 101)?;
        assert_eq!(resolved.finding.state, "resolved");

        tx.execute(
            "UPDATE codex_entries SET name = 'Zuvemi', aliases = CASE WHEN id = 'third' THEN '[' END
              WHERE project_id = ?1",
            [PROJECT],
        )?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 102)?;
        assert_eq!(detail(&tx, &id, 102)?, resolved);
        tx.execute(
            "UPDATE codex_entries SET aliases = NULL WHERE id = 'third'",
            [],
        )?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 103)?;
        let recurred = detail(&tx, &id, 103)?;
        assert_eq!(recurred.finding.state, "active");
        assert_eq!(recurred.finding.version, resolved.finding.version + 1);
        assert_eq!(recurred.finding.disposition, None);
        assert_eq!(recurred.history[0].change_kind, "recurred");
        Ok(())
    })
}

#[test]
fn same_surface_unchecked_count_is_read_only() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 100)?;
        tx.execute(
            "UPDATE codex_entries SET aliases = 'null', excluded_aliases = '[' WHERE project_id = ?1",
            [PROJECT],
        )?;
        tx.commit()?;
        let id = SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?
            .finding_id(PROJECT);
        let counts = || {
            conn.query_row(
                "SELECT (SELECT count(*) FROM narrative_structure_health_findings),
                        (SELECT count(*) FROM narrative_structure_health_changes)",
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
        };
        let before = counters(conn)?;
        let original = detail(conn, &id, 101)?;
        assert_eq!(counts()?, (1, 1));
        let scan = collect_entry_surfaces(conn, PROJECT)?;
        assert_eq!(scan.unchecked_entry_count(), 2);
        assert!(scan.surfaces.is_empty());
        assert_eq!(counts()?, (1, 1));
        assert_eq!(detail(conn, &id, 101)?, original);
        assert_eq!(counters(conn)?, before);
        Ok(())
    })
}

#[test]
fn same_surface_unchecked_count_ignores_blank_aliases_and_other_projects() -> Result<()> {
    let db = fixture()?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE codex_entries SET aliases = '  ', excluded_aliases = NULL WHERE id = ?1",
            [ENTRY],
        )?;
        conn.execute(
            "UPDATE codex_entries SET aliases = NULL, excluded_aliases = ' \t\n' WHERE id = 'entry-jiku'",
            [],
        )?;
        conn.execute(
            "UPDATE codex_entries SET aliases = '[' WHERE project_id = ?1",
            [OTHER_PROJECT],
        )?;
        // A read does not backfill findings for a project that has never been checked.
        let scan = collect_entry_surfaces(conn, PROJECT)?;
        assert_eq!(scan.surfaces["zuvemi"].len(), 2);
        assert_eq!(scan.unchecked_entry_count(), 0);
        assert_eq!(collect_entry_surfaces(conn, OTHER_PROJECT)?.unchecked_entry_count(), 1);
        assert_eq!(active_ambiguous_count(conn, PROJECT)?, 0);
        Ok(())
    })?;
    save_surface(&db, 1, json!({"name": "ZUVEMI"}))?;
    db.with_conn(|conn| {
        assert_eq!(active_ambiguous_count(conn, PROJECT)?, 1);
        Ok(())
    })
}

#[test]
fn same_surface_entry_deletion_does_not_resolve_a_surface_by_id() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let confirmed = confirm_finding(&tx, PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?;
        assert_eq!(confirmed.finding.subject_id, None);
        resolve_deleted_health_subjects_in_tx(&tx, PROJECT, "entry", [ENTRY, "entry-jiku"], 102)?;
        assert_eq!(detail(&tx, &confirmed.finding.finding_id, 102)?, confirmed);
        Ok(())
    })
}

#[test]
fn same_surface_unchecked_save_holds_findings_and_keeps_the_connection_usable() -> Result<()> {
    let db = fixture()?;
    save_surface(&db, 1, json!({"name": "ZUVEMI"}))?;
    let id =
        SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?.finding_id(PROJECT);
    let rows = |conn: &Connection| -> Result<(i64, i64)> {
        Ok(conn.query_row(
            "SELECT (SELECT count(*) FROM narrative_structure_health_findings),
                    (SELECT count(*) FROM narrative_structure_health_changes)",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )?)
    };
    let before = db.with_conn(|conn| {
        assert_eq!(active_ambiguous_count(conn, PROJECT)?, 1);
        Ok((rows(conn)?, detail(conn, &id, 0)?))
    })?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, aliases)
             VALUES (?1, 'entry-broken', 'Broken', CAST(X'FF' AS TEXT))",
            [PROJECT],
        )?;
        Ok(())
    })?;
    // The unreadable row holds the check that runs after this save's commit: the save
    // succeeds, the connection stays usable, and the open finding is not resolved.
    let saved = save_surface(&db, 2, json!({"name": "Solo"}))?;
    assert_eq!(saved["version"], 3);
    assert!(db.connection_reusable());
    db.with_conn(|conn| {
        assert_eq!(active_ambiguous_count(conn, PROJECT)?, 1);
        assert_eq!(detail(conn, &id, 0)?, before.1);
        assert_eq!(rows(conn)?, before.0);
        Ok(())
    })
}

#[test]
fn same_surface_unchecked_entry_deleted_catches_up_on_the_delete_check() -> Result<()> {
    let db = fixture()?;
    save_surface(&db, 1, json!({"name": "ZUVEMI"}))?;
    let id =
        SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?.finding_id(PROJECT);
    let opened = db.with_conn(|conn| {
        assert_eq!(active_ambiguous_count(conn, PROJECT)?, 1);
        detail(conn, &id, 0)
    })?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, aliases, version)
             VALUES (?1, 'entry-broken', 'Zuvemi', '[', 1)",
            [PROJECT],
        )?;
        Ok(())
    })?;
    // While the unreadable row exists, the save path holds the check, so the open
    // finding stays as it was even though the readable entries no longer share the surface.
    save_surface(&db, 2, json!({"name": "Solo"}))?;
    db.with_conn(|conn| {
        assert_eq!(detail(conn, &id, 0)?, opened);
        Ok(())
    })?;
    // Deleting the unreadable entry runs the check after its commit. The surface is no
    // longer shared, so the finding must catch up and resolve.
    let mut payload = entry_delete_payload();
    payload.entry_id = "entry-broken".into();
    payload.base_version = 1;
    agent_codex_delete_impl(&db, payload)?;
    db.with_conn(|conn| {
        let caught_up = detail(conn, &id, 0)?;
        assert_eq!(caught_up.finding.state, "resolved");
        assert_eq!(caught_up.history[0].change_kind, "resolved");
        assert!(caught_up.finding.version > opened.finding.version);
        assert_eq!(active_ambiguous_count(conn, PROJECT)?, 0);
        Ok(())
    })?;
    assert!(db.connection_reusable());
    Ok(())
}

#[test]
#[ignore = "manual timing of the same-surface scan"]
fn same_surface_scan_cost() -> Result<()> {
    for n in [100, 1_000, 5_000] {
        current_schema_memory()?.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute("INSERT INTO projects (id) VALUES (?1)", [PROJECT])?;
            tx.execute(
                "WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i < ?1)
                 INSERT INTO codex_entries (project_id, id, name, aliases, excluded_aliases)
                 SELECT ?2, 'id-' || i, '名前' || i, json_array('別名' || i, '除外' || i),
                        json_array('除外' || i) FROM seq",
                params![n as i64, PROJECT],
            )?;
            let mut samples = Vec::new();
            for _ in 0..7 {
                let start = std::time::Instant::now();
                let surfaces = collect_entry_surfaces(&tx, PROJECT)?.surfaces;
                samples.push(start.elapsed());
                assert_eq!(surfaces.len(), 2 * n);
            }
            samples.sort_unstable();
            eprintln!("entries={n}, median={:?}, samples={samples:?}", samples[3]);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn entry_surface_normalization_and_finding_ids_match_captured_values() -> Result<()> {
    // These are outputs of the current implementation, not an independent specification.
    // Stop on drift. Changing normalization requires integrator approval and must document
    // the intentional ID change and return to pending review for the affected surface.
    for (surface, normalized, expected_id) in [
        (
            "ZUVEMI",
            "zuvemi",
            "aee72d85c17be679a59f532dde1b4ed6bb1216b3a9e6782922a46c3851356c3f",
        ),
        (
            " \tTavo\n",
            "tavo",
            "5f731ba0e146a9786e713356542529c2d35972e0de289785489581b0509b9356",
        ),
        (
            "ＡＢＣ１２３",
            "ａｂｃ１２３",
            "2ee33e0986ba13660c484f4d7dc688f2447e001a5fe391e20b92bc0d4f22e35e",
        ),
        (
            "ZÉVUMI",
            "zévumi",
            "19b7fd5781aaf4b9d47fc8bb7c3a3fb87e8db6141bd2991a5596a9308e2e1d6a",
        ),
        (
            "ZE\u{301}VUMI",
            "zévumi",
            "19b7fd5781aaf4b9d47fc8bb7c3a3fb87e8db6141bd2991a5596a9308e2e1d6a",
        ),
        (
            "İ",
            "i\u{307}",
            "fd692474a11fea94f901504c9ceb516ac9dbb1b35fc3edf375a8c52b300957cf",
        ),
        (
            "ΟΔΟΣ",
            "οδος",
            "cab0370315308d56a574274b72a84279eb6311616f18f8aab45b12cb65de4c65",
        ),
    ] {
        assert_eq!(normalize_surface(surface), normalized, "{surface:?}");
        let id = SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity(surface))?
            .finding_id(PROJECT);
        assert_eq!(hex::encode(id), expected_id, "{surface:?}");
    }
    Ok(())
}

#[test]
fn finding_identity_uses_kind_project_and_canonical_subject() -> Result<()> {
    let db = fixture()?;
    let kivi = create_surface_rule(&db, PROJECT, ENTRY, "Kivuna")?;
    let zati = create_surface_rule(&db, PROJECT, ENTRY, "Zatimu")?;
    let mut rules = [
        kivi["rule_id"].as_str().expect("rule ID"),
        zati["rule_id"].as_str().expect("rule ID"),
    ];
    rules.sort_unstable();
    let [first_rule, second_rule] = rules;
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let cases = [
            (
                HealthSubject::EntryUnmentionedWithoutEvidence(ENTRY),
                "entry-unmentioned-without-evidence",
                "entry",
                Some(ENTRY),
                None,
            ),
            (generic(), "generic-surface", "entry", Some(ENTRY), None),
            (
                HealthSubject::AmbiguousIdentity(" \tZÉVUMI "),
                "ambiguous-identity",
                "entry-surface",
                None,
                None,
            ),
            (
                HealthSubject::UnsupportedRelation("relation-voru"),
                "unsupported-relation",
                "relation",
                Some("relation-voru"),
                None,
            ),
            (
                HealthSubject::CorrectionConflict(second_rule, first_rule),
                "correction-conflict",
                "correction-rule-pair",
                Some(first_rule),
                Some(second_rule),
            ),
        ];
        let mut ids = Vec::new();
        for (subject, kind, subject_kind, subject_id, other_rule_id) in cases {
            let id = record_health_change_in_tx(&tx, PROJECT, subject, present(A), 0)?;
            assert!(!ids.contains(&id));
            ids.push(id);
            let current = detail(&tx, &id, 0)?;
            let finding = current.finding;
            assert_eq!(finding.finding_id, id);
            assert_eq!(finding.kind, kind);
            assert_eq!(finding.subject_kind, subject_kind);
            assert_eq!(finding.subject_id.as_deref(), subject_id);
            assert_eq!(finding.other_rule_id.as_deref(), other_rule_id);
            assert!((1..=(1_i64 << 52)).contains(&finding.version));
            assert_eq!(
                current.history,
                vec![HealthHistoryItem {
                    version: finding.version,
                    change_kind: "opened".into(),
                    changed_at_ms: 0,
                }]
            );
        }
        let before = counters(&tx)?;
        assert_eq!(
            record_health_change_in_tx(
                &tx,
                PROJECT,
                HealthSubject::AmbiguousIdentity("ze\u{301}vumi"),
                present(A),
                10,
            )?,
            ids[2]
        );
        assert_eq!(
            record_health_change_in_tx(
                &tx,
                PROJECT,
                HealthSubject::CorrectionConflict(first_rule, second_rule),
                present(A),
                10,
            )?,
            ids[4]
        );
        assert_eq!(counters(&tx)?, before);

        let other = record_health_change_in_tx(
            &tx,
            OTHER_PROJECT,
            HealthSubject::AmbiguousIdentity("zévumi"),
            present(A),
            10,
        )?;
        assert_ne!(other, ids[2]);
        assert!(read_health_finding(&tx, OTHER_PROJECT, &ids[2], 10)?.is_none());
        let digests: (FindingId, FindingId) = tx.query_row(
            "SELECT a.surface_digest, b.surface_digest
               FROM narrative_structure_health_findings a, narrative_structure_health_findings b
              WHERE a.project_id = ?1 AND a.finding_id = ?2
                AND b.project_id = ?3 AND b.finding_id = ?4",
            params![PROJECT, ids[2], OTHER_PROJECT, other],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_ne!(digests.0, digests.1);
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn invalid_subjects_and_resolving_an_absent_finding_are_write_free() -> Result<()> {
    let db = fixture()?;
    let kivi = create_surface_rule(&db, PROJECT, ENTRY, "Kivuna")?;
    let firi = create_surface_rule(&db, OTHER_PROJECT, "entry-fexo", "Firinu")?;
    let kivi = kivi["rule_id"].as_str().expect("rule ID");
    let firi = firi["rule_id"].as_str().expect("rule ID");
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let before = counters(&tx)?;
        for (project_id, subject) in [
            (
                "project-missing",
                HealthSubject::AmbiguousIdentity("Zévumi"),
            ),
            (PROJECT, HealthSubject::GenericSurface("entry-fexo")),
            (
                OTHER_PROJECT,
                HealthSubject::UnsupportedRelation("relation-voru"),
            ),
            (PROJECT, HealthSubject::CorrectionConflict(kivi, firi)),
        ] {
            assert!(matches!(
                record_health_change_in_tx(&tx, project_id, subject, present(A), 100),
                Err(HealthStorageError::MissingSubject)
            ));
        }
        assert!(matches!(
            record_health_change_in_tx(
                &tx,
                PROJECT,
                HealthSubject::CorrectionConflict(kivi, kivi),
                present(A),
                100,
            ),
            Err(HealthStorageError::DuplicateRule)
        ));
        assert!(matches!(
            record_health_change_in_tx(
                &tx,
                PROJECT,
                HealthSubject::AmbiguousIdentity(" \t\u{3000}"),
                present(A),
                100,
            ),
            Err(HealthStorageError::EmptySurface)
        ));
        let missing =
            record_health_change_in_tx(&tx, PROJECT, generic(), HealthChange::Resolved, 100)?;
        resolve_health_finding_in_tx(&tx, PROJECT, &missing, 100)?;
        assert!(read_health_finding(&tx, PROJECT, &missing, 100)?.is_none());
        assert_eq!(counters(&tx)?, before);
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn changed_and_recurred_findings_clear_decisions_and_keep_eight_history_items() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let lineage = read_db_clock(&tx)?.lineage;
        let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
        let initial_version = detail(&tx, &id, 100)?.finding.version;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                initial_version,
                &lineage,
                HealthDecision::Confirm,
                101,
            )?,
            DecisionOutcome::Applied {
                version: initial_version + 1
            }
        );

        let before = counters(&tx)?;
        assert_eq!(
            record_health_change_in_tx(
                &tx,
                PROJECT,
                generic(),
                present(&["fact-nepa", "fact-velu", "fact-nepa"]),
                102,
            )?,
            id
        );
        assert_eq!(counters(&tx)?, before);
        assert_eq!(
            detail(&tx, &id, 102)?.finding.disposition.as_deref(),
            Some("confirmed")
        );

        record_health_change_in_tx(&tx, PROJECT, generic(), present(B), 103)?;
        assert_eq!(detail(&tx, &id, 103)?.finding.disposition, None);
        record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 104)?;
        let returned = detail(&tx, &id, 104)?;
        assert_eq!(returned.finding.disposition, None);
        assert_eq!(returned.finding.version, initial_version + 3);
        assert_eq!(
            returned
                .history
                .iter()
                .map(|change| change.change_kind.as_str())
                .collect::<Vec<_>>(),
            ["changed", "changed", "opened"]
        );

        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                returned.finding.version,
                &lineage,
                HealthDecision::Snooze(150),
                104,
            )?,
            DecisionOutcome::Applied {
                version: returned.finding.version + 1
            }
        );
        record_health_change_in_tx(&tx, PROJECT, generic(), HealthChange::Resolved, 105)?;
        let resolved = detail(&tx, &id, 105)?;
        assert_eq!(resolved.finding.state, "resolved");
        assert_eq!(resolved.finding.disposition, None);
        assert_eq!(resolved.finding.snoozed_until_ms, None);
        let before = counters(&tx)?;
        record_health_change_in_tx(&tx, PROJECT, generic(), HealthChange::Resolved, 106)?;
        assert_eq!(counters(&tx)?, before);
        record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 107)?;
        let recurred = detail(&tx, &id, 107)?;
        assert_eq!(recurred.finding.state, "active");
        assert_eq!(recurred.finding.version, initial_version + 6);
        assert_eq!(recurred.finding.disposition, None);
        assert_eq!(recurred.history[0].change_kind, "recurred");
        assert_eq!(recurred.history[1].change_kind, "resolved");

        for offset in 0..10 {
            record_health_change_in_tx(
                &tx,
                PROJECT,
                generic(),
                present(if offset % 2 == 0 { B } else { A }),
                120 + offset,
            )?;
        }
        let latest = detail(&tx, &id, 130)?;
        let stored_count: i64 = tx.query_row(
            "SELECT count(*) FROM narrative_structure_health_changes
              WHERE project_id = ?1 AND finding_id = ?2",
            params![PROJECT, id],
            |row| row.get(0),
        )?;
        assert_eq!(stored_count, 8);
        let mut stmt = tx.prepare(
            "SELECT version FROM narrative_structure_health_changes
              WHERE project_id = ?1 AND finding_id = ?2 ORDER BY version DESC",
        )?;
        let stored_versions = stmt
            .query_map(params![PROJECT, id], |row| row.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        assert_eq!(
            stored_versions,
            (initial_version + 9..=initial_version + 16)
                .rev()
                .collect::<Vec<_>>()
        );
        assert_eq!(latest.finding.version, initial_version + 16);
        assert_eq!(latest.finding.disposition, None);
        assert_eq!(
            latest
                .history
                .iter()
                .map(|change| change.version)
                .collect::<Vec<_>>(),
            stored_versions
        );
        let before = counters(&tx)?;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                initial_version + 1,
                &lineage,
                HealthDecision::Dismiss,
                130,
            )?,
            DecisionOutcome::Stale
        );
        assert_eq!(counters(&tx)?, before);
        resolve_health_finding_in_tx(&tx, PROJECT, &id, 131)?;
        let resolved = detail(&tx, &id, 131)?;
        assert_eq!(resolved.history.len(), 8);
        assert_eq!(resolved.history[0].change_kind, "resolved");
        assert_eq!(resolved.history[7].version, initial_version + 10);
        let stored_count: i64 = tx.query_row(
            "SELECT count(*) FROM narrative_structure_health_changes
              WHERE project_id = ?1 AND finding_id = ?2",
            params![PROJECT, id],
            |row| row.get(0),
        )?;
        assert_eq!(stored_count, 8);
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn renamed_surface_can_be_resolved_by_id_and_recur_without_decision() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let lineage = read_db_clock(&tx)?.lineage;
        let set_name = |name: &str| {
            tx.execute(
                "UPDATE codex_entries SET name = ?3 WHERE project_id = ?1 AND id = ?2",
                params![PROJECT, ENTRY, name],
            )
        };
        set_name("Zévumi")?;
        let id = record_health_change_in_tx(
            &tx,
            PROJECT,
            HealthSubject::AmbiguousIdentity("Zévumi"),
            present(A),
            100,
        )?;
        let initial_version = detail(&tx, &id, 100)?.finding.version;
        let decided_version = initial_version + 1;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                initial_version,
                &lineage,
                HealthDecision::Snooze(150),
                101,
            )?,
            DecisionOutcome::Applied {
                version: decided_version
            }
        );

        set_name("Xefuni")?;
        let listed = list_active_health_findings(&tx, PROJECT, 10, None, 102)?;
        assert_eq!(listed.findings.len(), 1);
        let listed_id = listed.findings[0].finding_id;
        assert_eq!(listed_id, id);
        let before = counters(&tx)?;
        resolve_health_finding_in_tx(&tx, OTHER_PROJECT, &listed_id, 102)?;
        assert_eq!(counters(&tx)?, before);
        resolve_health_finding_in_tx(&tx, PROJECT, &listed_id, 102)?;
        let resolved = detail(&tx, &id, 102)?;
        assert_eq!(resolved.finding.state, "resolved");
        assert_eq!(resolved.finding.version, decided_version + 1);
        assert_eq!(resolved.finding.disposition, None);
        assert_eq!(resolved.finding.snoozed_until_ms, None);
        assert_eq!(
            resolved.history[0],
            HealthHistoryItem {
                version: decided_version + 1,
                change_kind: "resolved".into(),
                changed_at_ms: 102,
            }
        );
        let before = counters(&tx)?;
        resolve_health_finding_in_tx(&tx, PROJECT, &listed_id, 103)?;
        assert_eq!(counters(&tx)?, before);

        set_name("Zévumi")?;
        assert_eq!(
            record_health_change_in_tx(
                &tx,
                PROJECT,
                HealthSubject::AmbiguousIdentity("Zévumi"),
                present(A),
                104,
            )?,
            id
        );
        let recurred = detail(&tx, &id, 104)?;
        assert_eq!(recurred.finding.state, "active");
        assert_eq!(recurred.finding.version, decided_version + 2);
        assert_eq!(recurred.finding.disposition, None);
        assert_eq!(recurred.history[0].change_kind, "recurred");
        let before = counters(&tx)?;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                decided_version,
                &lineage,
                HealthDecision::Dismiss,
                105,
            )?,
            DecisionOutcome::Stale
        );
        assert_eq!(counters(&tx)?, before);
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn missing_relation_and_rule_pair_can_be_resolved_before_restoration() -> Result<()> {
    let db = fixture()?;
    let kivi = create_surface_rule(&db, PROJECT, ENTRY, "Kivuna")?;
    let zati = create_surface_rule(&db, PROJECT, ENTRY, "Zatimu")?;
    let kivi = kivi["rule_id"].as_str().expect("rule ID");
    let zati = zati["rule_id"].as_str().expect("rule ID");
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let lineage = read_db_clock(&tx)?.lineage;
        let relation = record_health_change_in_tx(
            &tx,
            PROJECT,
            HealthSubject::UnsupportedRelation("relation-voru"),
            present(A),
            100,
        )?;
        let pair = record_health_change_in_tx(
            &tx,
            PROJECT,
            HealthSubject::CorrectionConflict(kivi, zati),
            present(A),
            100,
        )?;
        for id in [&relation, &pair] {
            let version = detail(&tx, id, 100)?.finding.version;
            assert_eq!(
                apply_health_decision_in_tx(
                    &tx, PROJECT, id, version, &lineage, HealthDecision::Confirm, 101,
                )?,
                DecisionOutcome::Applied {
                    version: version + 1
                }
            );
        }
        assert_eq!(
            tx.execute(
                "DELETE FROM codex_relations WHERE project_id = ?1 AND id = 'relation-voru'",
                [PROJECT],
            )?,
            1
        );
        tx.execute(
            "CREATE TEMP TABLE saved_rule AS SELECT * FROM identity_correction_rule_revisions
              WHERE project_id = ?1 AND rule_id = ?2",
            params![PROJECT, zati],
        )?;
        assert_eq!(
            tx.execute(
                "DELETE FROM identity_correction_rule_revisions WHERE project_id = ?1 AND rule_id = ?2",
                params![PROJECT, zati],
            )?,
            1
        );

        for id in [&relation, &pair] {
            resolve_health_finding_in_tx(&tx, PROJECT, id, 102)?;
            let resolved = detail(&tx, id, 102)?;
            assert_eq!(resolved.finding.state, "resolved");
            assert_eq!(resolved.finding.disposition, None);
            assert_eq!(resolved.history[0].change_kind, "resolved");
        }

        tx.execute(
            "INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id)
             VALUES ('relation-voru', ?1, ?2, 'entry-jiku')",
            params![PROJECT, ENTRY],
        )?;
        tx.execute_batch(
            "INSERT INTO identity_correction_rule_revisions SELECT * FROM saved_rule;
             DROP TABLE saved_rule;",
        )?;
        for (subject, id) in [
            (HealthSubject::UnsupportedRelation("relation-voru"), relation),
            (HealthSubject::CorrectionConflict(kivi, zati), pair),
        ] {
            assert_eq!(
                record_health_change_in_tx(&tx, PROJECT, subject, present(A), 103)?,
                id
            );
            let recurred = detail(&tx, &id, 103)?;
            assert_eq!(recurred.finding.state, "active");
            assert_eq!(recurred.finding.disposition, None);
            assert_eq!(recurred.history[0].change_kind, "recurred");
        }
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn cleanup_cascades_history_and_keeps_surface_and_retired_rule_findings() -> Result<()> {
    let db = fixture()?;
    let kivi = create_surface_rule(&db, PROJECT, ENTRY, "Kivuna")?;
    let zati = create_surface_rule(&db, PROJECT, ENTRY, "Zatimu")?;
    let kivi_rule = kivi["rule_id"].as_str().expect("rule ID");
    let zati_rule = zati["rule_id"].as_str().expect("rule ID");
    let pair = db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let pair = record_health_change_in_tx(
            &tx,
            PROJECT,
            HealthSubject::CorrectionConflict(kivi_rule, zati_rule),
            present(A),
            100,
        )?;
        tx.commit()?;
        Ok(pair)
    })?;

    let replacement = surface_rule(PROJECT, ENTRY, "Kivuni");
    let context = replacement.context.clone();
    let replaced = supersede_rule_revision(
        &db,
        kivi["id"].as_str().expect("revision ID"),
        replacement,
        rule_authority("replace-kivi"),
    )?;
    assert_eq!(replaced["rule_id"], kivi_rule);
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        assert_eq!(prune_missing_health_subjects_in_tx(&tx, PROJECT)?, 0);
        assert_eq!(detail(&tx, &pair, 100)?.finding.state, "active");
        tx.commit()?;
        Ok(())
    })?;
    let retired = retire_rule_revision(
        &db,
        RetireRuleRevisionPayload {
            project_id: PROJECT.into(),
            previous_revision_id: replaced["id"].as_str().expect("revision ID").into(),
            context,
        },
        rule_authority("retire-kivi"),
    )?;
    assert_eq!(retired["state"], "retired");

    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let lineage = read_db_clock(&tx)?.lineage;
        let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
        let initial_version = detail(&tx, &id, 100)?.finding.version;
        let relation = record_health_change_in_tx(
            &tx,
            PROJECT,
            HealthSubject::UnsupportedRelation("relation-voru"),
            present(A),
            100,
        )?;
        let surface = record_health_change_in_tx(
            &tx,
            PROJECT,
            HealthSubject::AmbiguousIdentity("Zévumi"),
            present(A),
            100,
        )?;
        let before = counters(&tx)?;
        assert_eq!(prune_missing_health_subjects_in_tx(&tx, PROJECT)?, 0);
        assert_eq!(counters(&tx)?, before);
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                initial_version,
                &lineage,
                HealthDecision::Dismiss,
                101,
            )?,
            DecisionOutcome::Applied {
                version: initial_version + 1
            }
        );

        crate::agent_writes::delete_codex_entry_cascade(&tx, PROJECT, ENTRY, None, None)?;
        assert_eq!(prune_missing_health_subjects_in_tx(&tx, OTHER_PROJECT)?, 0);
        assert_eq!(prune_missing_health_subjects_in_tx(&tx, PROJECT)?, 2);
        for removed in [id, relation] {
            assert!(read_health_finding(&tx, PROJECT, &removed, 200)?.is_none());
            let remaining: i64 = tx.query_row(
                "SELECT count(*) FROM narrative_structure_health_changes
                  WHERE project_id = ?1 AND finding_id = ?2",
                params![PROJECT, removed],
                |row| row.get(0),
            )?;
            assert_eq!(remaining, 0);
        }
        assert_eq!(detail(&tx, &pair, 200)?.finding.state, "active");
        assert_eq!(detail(&tx, &surface, 200)?.finding.state, "active");

        // Simulate a missing rule. Retiring through the writer keeps all revisions.
        assert_eq!(tx.execute(
            "DELETE FROM identity_correction_rule_revisions WHERE project_id = ?1 AND rule_id = ?2",
            params![PROJECT, zati_rule],
        )?, 1);
        assert_eq!(prune_missing_health_subjects_in_tx(&tx, PROJECT)?, 1);
        assert!(read_health_finding(&tx, PROJECT, &pair, 200)?.is_none());
        insert_entry(&tx, PROJECT, ENTRY)?;
        assert_eq!(
            record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?,
            id
        );
        let reopened = detail(&tx, &id, 200)?;
        assert_eq!(reopened.finding.disposition, None);
        assert!((1..=(1_i64 << 52)).contains(&reopened.finding.version));
        assert_eq!(reopened.history.len(), 1);
        assert_eq!(reopened.history[0].change_kind, "opened");
        assert_eq!(reopened.history[0].changed_at_ms, 100);
        for old_version in [initial_version, initial_version + 1] {
            assert_eq!(
                apply_health_decision_in_tx(
                    &tx,
                    PROJECT,
                    &id,
                    old_version,
                    &lineage,
                    HealthDecision::Confirm,
                    201,
                )?,
                DecisionOutcome::Stale
            );
        }
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn deleting_and_restoring_requires_recorded_resolution_to_clear_the_decision() -> Result<()> {
    for record_resolution in [false, true] {
        fixture()?.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let lineage = read_db_clock(&tx)?.lineage;
            let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
            let initial_version = detail(&tx, &id, 100)?.finding.version;
            assert_eq!(
                apply_health_decision_in_tx(
                    &tx,
                    PROJECT,
                    &id,
                    initial_version,
                    &lineage,
                    HealthDecision::Confirm,
                    101,
                )?,
                DecisionOutcome::Applied {
                    version: initial_version + 1
                }
            );
            let original = detail(&tx, &id, 101)?;
            tx.commit()?;

            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "DELETE FROM codex_entries WHERE project_id = ?1 AND id = ?2",
                params![PROJECT, ENTRY],
            )?;
            if record_resolution {
                record_health_change_in_tx(&tx, PROJECT, generic(), HealthChange::Resolved, 102)?;
            }
            tx.commit()?;

            let tx = conn.unchecked_transaction()?;
            insert_entry(&tx, PROJECT, ENTRY)?;
            let before = counters(&tx)?;
            assert_eq!(
                record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 103)?,
                id
            );
            let restored = detail(&tx, &id, 103)?;
            if record_resolution {
                assert_eq!(restored.finding.state, "active");
                assert_eq!(restored.finding.version, initial_version + 3);
                assert_eq!(restored.finding.disposition, None);
                assert_eq!(restored.history[0].change_kind, "recurred");
                assert_eq!(restored.history[1].change_kind, "resolved");
                assert_eq!(
                    apply_health_decision_in_tx(
                        &tx,
                        PROJECT,
                        &id,
                        original.finding.version,
                        &lineage,
                        HealthDecision::Dismiss,
                        104,
                    )?,
                    DecisionOutcome::Stale
                );
                assert_eq!(detail(&tx, &id, 104)?, restored);
            } else {
                // Raw SQL bypasses the deletion writer and its finding resolution.
                assert_eq!(restored, original);
                assert_eq!(counters(&tx)?, before);
            }
            tx.commit()?;
            Ok(())
        })?;
    }
    Ok(())
}

fn confirm_finding(
    conn: &Connection,
    project_id: &str,
    subject: HealthSubject<'_>,
) -> Result<HealthDetail> {
    let id = record_health_change_in_tx(conn, project_id, subject, present(A), 100)?;
    let version = read_health_finding(conn, project_id, &id, 100)?
        .expect("present finding")
        .finding
        .version;
    assert_eq!(
        apply_health_decision_in_tx(
            conn,
            project_id,
            &id,
            version,
            &read_db_clock(conn)?.lineage,
            HealthDecision::Confirm,
            101,
        )?,
        DecisionOutcome::Applied {
            version: version + 1
        }
    );
    Ok(read_health_finding(conn, project_id, &id, 101)?.expect("confirmed finding"))
}

fn assert_resolved(conn: &Connection, confirmed: &HealthDetail) -> Result<()> {
    let resolved = detail(conn, &confirmed.finding.finding_id, 102)?;
    assert_eq!(resolved.finding.state, "resolved");
    assert_eq!(resolved.finding.version, confirmed.finding.version + 1);
    assert_eq!(resolved.finding.disposition, None);
    assert_eq!(resolved.history[0].change_kind, "resolved");
    Ok(())
}

fn assert_recurred(
    conn: &Connection,
    subject: HealthSubject<'_>,
    confirmed: &HealthDetail,
) -> Result<()> {
    let id = record_health_change_in_tx(conn, PROJECT, subject, present(A), 103)?;
    assert_eq!(id, confirmed.finding.finding_id);
    let reopened = detail(conn, &id, 103)?;
    assert_eq!(reopened.finding.state, "active");
    assert_eq!(reopened.finding.version, confirmed.finding.version + 2);
    assert_eq!(reopened.finding.disposition, None);
    assert_eq!(reopened.history[0].change_kind, "recurred");
    assert_eq!(reopened.history[1].change_kind, "resolved");
    assert_eq!(
        apply_health_decision_in_tx(
            conn,
            PROJECT,
            &id,
            confirmed.finding.version,
            &read_db_clock(conn)?.lineage,
            HealthDecision::Dismiss,
            104,
        )?,
        DecisionOutcome::Stale
    );
    Ok(())
}

fn save_surface(db: &Database, version: i64, mut patch: Value) -> Result<Value> {
    patch["projectId"] = json!(PROJECT);
    patch["sessionId"] = json!("health-test-session");
    patch["surface"] = json!("manual");
    patch["entryId"] = json!(ENTRY);
    patch["baseVersion"] = json!(version);
    crate::agent_writes::agent_codex_update_impl(db, serde_json::from_value(patch)?)
}

#[test]
fn same_surface_follows_name_alias_and_exclusion_saves() -> Result<()> {
    let db = fixture()?;
    let id =
        SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?.finding_id(PROJECT);
    let latest = || db.with_conn(|conn| Ok(detail(conn, &id, 0)?.history[0].change_kind.clone()));
    save_surface(&db, 1, json!({"name": "ZUVEMI"}))?;
    assert_eq!(latest()?, "opened");
    save_surface(&db, 2, json!({"name": "Solo"}))?;
    assert_eq!(latest()?, "resolved");
    save_surface(&db, 3, json!({"aliases": "[\"Zuvemi\"]"}))?;
    assert_eq!(latest()?, "recurred");
    save_surface(&db, 4, json!({"excludedAliases": "[\"ZUVEMI\"]"}))?;
    assert_eq!(latest()?, "resolved");
    Ok(())
}

#[cfg(feature = "test-failpoints")]
thread_local! {
    pub(super) static FAIL_SURFACE_CHECK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    pub(super) static PANIC_SURFACE_CHECK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_rolls_back_independently_of_entry_save() -> Result<()> {
    let db = fixture()?;
    FAIL_SURFACE_CHECK.set(true);
    assert!(save_surface(&db, 0, json!({"name": "Not saved"})).is_err());
    assert!(FAIL_SURFACE_CHECK.get());
    let saved = save_surface(&db, 1, json!({"name": "ZUVEMI"}))?;
    assert_eq!(saved["version"], 2);
    assert!(!FAIL_SURFACE_CHECK.get());
    db.with_conn(|conn| {
        assert!(conn.is_autocommit());
        let name: String = conn.query_row(
            "SELECT name FROM codex_entries WHERE id = ?1 AND version = 2",
            [ENTRY],
            |row| row.get(0),
        )?;
        assert_eq!(name, "ZUVEMI");
        assert!(list_active_health_findings(conn, PROJECT, 10, None, 0)?
            .findings
            .is_empty());
        Ok(())
    })?;
    save_surface(&db, 2, json!({"name": "zuvemi"}))?;
    db.with_conn(|conn| {
        let page = list_active_health_findings(conn, PROJECT, 10, None, 0)?;
        assert_eq!(page.findings.len(), 1);
        assert_eq!(
            detail(conn, &page.findings[0].finding_id, 0)?.history.len(),
            1
        );
        Ok(())
    })
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_panic_keeps_the_save_and_the_connection() -> Result<()> {
    let db = fixture()?;
    let finding_count = || -> Result<i64> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_structure_health_findings WHERE project_id = ?1",
                [PROJECT],
                |row| row.get(0),
            )?)
        })
    };
    let findings_before = finding_count()?;
    assert_eq!(findings_before, 0);

    PANIC_SURFACE_CHECK.set(true);
    let renamed = save_surface(&db, 1, json!({"name": "ZUVEMI"}))?;
    assert_eq!(renamed["version"], 2);
    assert!(!PANIC_SURFACE_CHECK.get());
    assert_eq!(finding_count()?, findings_before);
    db.with_conn(|conn| {
        assert!(conn.is_autocommit());
        let (name, version): (String, i64) = conn.query_row(
            "SELECT name, version FROM codex_entries WHERE id = ?1 AND project_id = ?2",
            [ENTRY, PROJECT],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(name, "ZUVEMI");
        assert_eq!(version, 2);
        Ok(())
    })?;

    let aliased = save_surface(&db, 2, json!({"aliases": "[\"PanicAlias\"]"}))?;
    assert_eq!(aliased["version"], 3);
    assert_eq!(
        db.with_conn(|conn| active_ambiguous_count(conn, PROJECT))?,
        1
    );
    db.with_conn(|conn| {
        assert!(conn.is_autocommit());
        let (name, aliases, version): (String, String, i64) = conn.query_row(
            "SELECT name, aliases, version FROM codex_entries WHERE id = ?1",
            [ENTRY],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(name, "ZUVEMI");
        assert_eq!(aliases, "[\"PanicAlias\"]");
        assert_eq!(version, 3);
        Ok(())
    })
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_runs_from_history_undo_and_redo_paths() -> Result<()> {
    let db = fixture()?;
    let updated = save_surface(&db, 1, json!({"name": "History saved"}))?;

    FAIL_SURFACE_CHECK.set(true);
    replay(&db, &updated, "undo", "health-history-surface-undo")?;
    assert!(!FAIL_SURFACE_CHECK.get());

    FAIL_SURFACE_CHECK.set(true);
    replay(&db, &updated, "redo", "health-history-surface-redo")?;
    assert!(!FAIL_SURFACE_CHECK.get());
    Ok(())
}

fn entry_delete_payload() -> AgentCodexDeletePayload {
    AgentCodexDeletePayload {
        project_id: PROJECT.into(),
        session_id: "health-test-session".into(),
        surface: Some("manual".into()),
        entry_id: ENTRY.into(),
        base_version: 1,
    }
}

fn replay(db: &Database, journal: &Value, direction: &str, request_id: &str) -> Result<Value> {
    agent_undo_journal_impl(
        db,
        AgentUndoJournalPayload {
            request_id: request_id.into(),
            project_id: PROJECT.into(),
            session_id: "health-test-session".into(),
            journal_id: journal["undoJournalId"]
                .as_str()
                .expect("journal ID")
                .into(),
            direction: direction.into(),
            origin: direction.into(),
            authority_route: "history-replay".into(),
            caller: "undo-redo-command".into(),
            controls: [
                "original-transaction",
                "journal-lineage",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect(),
        },
    )
}

#[test]
fn entry_delete_and_c1_redo_resolve_entry_and_cascaded_relation() -> Result<()> {
    for (renderer, incoming) in [(false, false), (false, true), (true, false), (true, true)] {
        let db = fixture()?;
        let (entry, relation, untouched, surface, other_project) = db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            if incoming {
                tx.execute(
                    "UPDATE codex_relations SET from_codex_id = to_codex_id,
                         to_codex_id = from_codex_id WHERE id = ?1 AND project_id = ?2",
                    params![RELATION, PROJECT],
                )?;
            }
            let entry = confirm_finding(&tx, PROJECT, generic())?;
            let relation =
                confirm_finding(&tx, PROJECT, HealthSubject::UnsupportedRelation(RELATION))?;
            let untouched =
                confirm_finding(&tx, PROJECT, HealthSubject::GenericSurface("entry-jiku"))?;
            let surface =
                confirm_finding(&tx, PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?;
            let other_project = confirm_finding(
                &tx,
                OTHER_PROJECT,
                HealthSubject::GenericSurface("entry-fexo"),
            )?;
            tx.commit()?;
            Ok((entry, relation, untouched, surface, other_project))
        })?;
        let deleted = if renderer {
            renderer_codex_delete_impl(
                &db,
                entry_delete_payload(),
                rule_authority("health-delete-to-trash"),
            )?
        } else {
            agent_codex_delete_impl(&db, entry_delete_payload())?
        };
        db.with_conn(|conn| {
            assert_resolved(conn, &entry)?;
            assert_resolved(conn, &relation)?;
            assert_eq!(detail(conn, &untouched.finding.finding_id, 102)?, untouched);
            assert_resolved(conn, &surface)?;
            assert_eq!(
                read_health_finding(conn, OTHER_PROJECT, &other_project.finding.finding_id, 102)?,
                Some(other_project),
            );
            let active = list_active_health_findings(conn, PROJECT, 10, None, 102)?;
            assert_eq!(active.findings.len(), 1);
            Ok(())
        })?;

        replay(&db, &deleted, "undo", "health-undo-delete")?;
        let restored = db.with_conn(|conn| detail(conn, &surface.finding.finding_id, 103))?;
        assert_eq!(restored.history[0].change_kind, "recurred");
        assert_eq!(restored.finding.disposition, None);
        let relation_subject = || HealthSubject::UnsupportedRelation(RELATION);
        let (entry, relation) = db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            assert_recurred(&tx, generic(), &entry)?;
            assert_recurred(&tx, relation_subject(), &relation)?;
            let entry = confirm_finding(&tx, PROJECT, generic())?;
            let relation = confirm_finding(&tx, PROJECT, relation_subject())?;
            tx.commit()?;
            Ok((entry, relation))
        })?;
        replay(&db, &deleted, "redo", "health-redo-delete")?;
        db.with_conn(|conn| {
            assert_resolved(conn, &restored)?;
            assert_resolved(conn, &entry)?;
            assert_resolved(conn, &relation)?;
            Ok(())
        })?;
        replay(&db, &deleted, "undo", "health-undo-redo-delete")?;
        db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            assert_recurred(&tx, generic(), &entry)?;
            assert_recurred(&tx, relation_subject(), &relation)?;
            tx.commit()?;
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn core_create_undo_resolves_entry_before_same_id_is_restored() -> Result<()> {
    const CREATED: &str = "entry-lovar";
    let db = fixture()?;
    let created = agent_codex_create_impl(
        &db,
        serde_json::from_value(json!({
            "requestId": "health-create-entry",
            "entryId": CREATED,
            "projectId": PROJECT,
            "sessionId": "health-test-session",
            "surface": "manual",
            "typeSlug": "character",
            "name": "Lovar",
            "authorshipSpans": [],
        }))?,
    )?;
    let subject = || HealthSubject::GenericSurface(CREATED);
    let confirmed = db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let confirmed = confirm_finding(&tx, PROJECT, subject())?;
        tx.commit()?;
        Ok(confirmed)
    })?;
    replay(&db, &created, "undo", "health-undo-create")?;
    db.with_conn(|conn| assert_resolved(conn, &confirmed))?;
    replay(&db, &created, "redo", "health-redo-create")?;
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        assert_recurred(&tx, subject(), &confirmed)?;
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn legacy_delete_redo_feed_failure_keeps_the_entry_decision() -> Result<()> {
    const LEGACY: &str = "entry-lufan";
    let db = fixture()?;
    db.with_conn(|conn| insert_entry(conn, PROJECT, LEGACY))?;
    let mut payload = entry_delete_payload();
    payload.entry_id = LEGACY.into();
    let deleted = agent_codex_delete_impl(&db, payload)?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET before_json = json_extract(before_json, '$.entry')
              WHERE id = ?1",
            [deleted["undoJournalId"].as_str().expect("journal ID")],
        )?;
        Ok(())
    })?;
    replay(&db, &deleted, "undo", "health-legacy-undo-delete")?;
    let confirmed = db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let id = confirm_finding(&tx, PROJECT, HealthSubject::GenericSurface(LEGACY))?
            .finding
            .finding_id;
        tx.execute(
            "UPDATE narrative_structure_health_findings SET version = ?1
              WHERE project_id = ?2 AND finding_id = ?3",
            params![i64::MAX, PROJECT, id],
        )?;
        let confirmed = detail(&tx, &id, 101)?;
        tx.commit()?;
        Ok(confirmed)
    })?;
    let error = replay(&db, &deleted, "redo", "health-legacy-redo-delete")
        .expect_err("legacy root-only delete redo fails closed");
    assert!(
        error.to_string().contains("no before or after state"),
        "{error:#}"
    );
    db.with_conn(|conn| {
        assert_eq!(detail(conn, &confirmed.finding.finding_id, 102)?, confirmed);
        assert!(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM codex_entries WHERE id = ?1)",
            [LEGACY],
            |row| row.get::<_, bool>(0),
        )?);
        Ok(())
    })
}

#[test]
fn direct_relation_delete_resolves_only_the_relation() -> Result<()> {
    let db = fixture()?;
    let subject = || HealthSubject::UnsupportedRelation(RELATION);
    let (relation, entry) = db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let relation = confirm_finding(&tx, PROJECT, subject())?;
        let entry = confirm_finding(&tx, PROJECT, generic())?;
        tx.commit()?;
        Ok((relation, entry))
    })?;
    agent_codex_mutate_impl(
        &db,
        AgentCodexMutationPayload {
            operation: "relation.delete".into(),
            project_id: PROJECT.into(),
            request_id: "health-delete-relation".into(),
            session_id: "health-test-session".into(),
            event_uid: "event-health-delete-relation".into(),
            origin: NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            undo_journal_id: None,
            surface: Some("manual".into()),
            fields: [("relationId".into(), json!(RELATION))]
                .into_iter()
                .collect(),
        },
    )?;
    db.with_conn(|conn| {
        assert_resolved(conn, &relation)?;
        assert_eq!(detail(conn, &entry.finding.finding_id, 102)?, entry);
        let tx = conn.unchecked_transaction()?;
        insert_relation(&tx)?;
        assert_recurred(&tx, subject(), &relation)?;
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn entry_delete_rolls_back_health_on_resolution_or_feed_failure() -> Result<()> {
    for trigger in [
        "CREATE TRIGGER fail_health_resolution BEFORE INSERT ON narrative_structure_health_changes
         WHEN NEW.change_kind = 'resolved' AND EXISTS (
           SELECT 1 FROM narrative_structure_health_findings
            WHERE project_id = NEW.project_id AND finding_id = NEW.finding_id
              AND subject_kind = 'relation'
         ) BEGIN SELECT RAISE(ABORT, 'test resolution failure'); END;",
        "CREATE TRIGGER fail_health_delete_feed BEFORE INSERT ON narrative_change_events
         BEGIN SELECT RAISE(ABORT, 'test feed failure'); END;",
    ] {
        let db = fixture()?;
        let (entry, relation) = db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let entry = confirm_finding(&tx, PROJECT, generic())?;
            let relation =
                confirm_finding(&tx, PROJECT, HealthSubject::UnsupportedRelation(RELATION))?;
            tx.execute_batch(trigger)?;
            tx.commit()?;
            Ok((entry, relation))
        })?;
        let error = agent_codex_delete_impl(&db, entry_delete_payload())
            .expect_err("the injected error must abort the delete");
        if trigger.contains("fail_health_resolution") {
            assert!(
                matches!(
                    error.downcast_ref::<HealthStorageError>(),
                    Some(HealthStorageError::Database(Some(
                        rusqlite::ErrorCode::ConstraintViolation
                    )))
                ),
                "{error:#}"
            );
        } else {
            assert!(
                format!("{error:#}").contains("test feed failure"),
                "{error:#}"
            );
        }
        db.with_conn(|conn| {
            assert!(conn.is_autocommit());
            let counts: (i64, i64) = conn.query_row(
                "SELECT (SELECT count(*) FROM codex_entries WHERE id = ?1),
                        (SELECT count(*) FROM codex_relations WHERE id = ?2)",
                params![ENTRY, RELATION],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(counts, (1, 1));
            assert_eq!(detail(conn, &entry.finding.finding_id, 102)?, entry);
            assert_eq!(detail(conn, &relation.finding.finding_id, 102)?, relation);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn resolving_deleted_subjects_chunks_ids_and_skips_duplicates() -> Result<()> {
    fixture()?.with_conn(|conn| {
        assert!(matches!(
            resolve_deleted_health_subjects_in_tx(conn, PROJECT, "entry", [ENTRY], 102),
            Err(HealthStorageError::TransactionRequired)
        ));
        conn.set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_VARIABLE_NUMBER, 410)?;
        let tx = conn.unchecked_transaction()?;
        let kept = confirm_finding(&tx, PROJECT, HealthSubject::GenericSurface("entry-jiku"))?;
        let other = confirm_finding(
            &tx,
            OTHER_PROJECT,
            HealthSubject::GenericSurface("entry-fexo"),
        )?;
        let entry = confirm_finding(&tx, PROJECT, generic())?;
        let second = confirm_finding(
            &tx,
            PROJECT,
            HealthSubject::EntryUnmentionedWithoutEvidence(ENTRY),
        )?;
        let ids: Vec<_> = (0..900).map(|i| format!("entry-az{i:03}")).collect();
        resolve_deleted_health_subjects_in_tx(
            &tx,
            PROJECT,
            "entry",
            ids.iter()
                .map(String::as_str)
                .chain([ENTRY, ENTRY, "entry-fexo"]),
            102,
        )?;
        assert_resolved(&tx, &entry)?;
        assert_resolved(&tx, &second)?;
        assert_eq!(detail(&tx, &kept.finding.finding_id, 102)?, kept);
        assert_eq!(
            read_health_finding(&tx, OTHER_PROJECT, &other.finding.finding_id, 102)?,
            Some(other),
        );
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn decisions_require_current_lineage_and_version_and_snoozes_expire_on_read() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let lineage = read_db_clock(&tx)?.lineage;
        let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
        let initial_version = detail(&tx, &id, 100)?.finding.version;
        let before = counters(&tx)?;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                initial_version,
                "different-lineage",
                HealthDecision::Confirm,
                100,
            )?,
            DecisionOutcome::Stale
        );
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                OTHER_PROJECT,
                &id,
                initial_version,
                &lineage,
                HealthDecision::Confirm,
                100,
            )?,
            DecisionOutcome::Stale
        );
        assert_eq!(counters(&tx)?, before);

        let rotated = rotate_db_lineage(&tx)?;
        assert_ne!(rotated, lineage);
        let before = counters(&tx)?;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                initial_version,
                &lineage,
                HealthDecision::Confirm,
                100,
            )?,
            DecisionOutcome::Stale
        );
        let decide = |version, decision, now| {
            apply_health_decision_in_tx(&tx, PROJECT, &id, version, &rotated, decision, now)
        };
        for until in [99, 100] {
            assert!(matches!(
                decide(initial_version, HealthDecision::Snooze(until), 100),
                Err(HealthStorageError::InvalidDeadline)
            ));
        }
        assert_eq!(counters(&tx)?, before);

        assert_eq!(
            decide(initial_version, HealthDecision::Snooze(120), 100)?,
            DecisionOutcome::Applied {
                version: initial_version + 1
            }
        );
        let before = counters(&tx)?;
        assert_eq!(
            decide(initial_version, HealthDecision::Snooze(120), 100)?,
            DecisionOutcome::Stale
        );
        assert_eq!(
            decide(initial_version + 1, HealthDecision::Snooze(120), 100)?,
            DecisionOutcome::Unchanged
        );
        for (now, expected) in [(119, Some("snoozed")), (120, None), (121, None)] {
            let current = detail(&tx, &id, now)?.finding;
            assert_eq!(current.disposition.as_deref(), expected);
            assert_eq!(current.snoozed_until_ms, Some(120));
            assert_eq!(
                list_active_health_findings(&tx, PROJECT, 1, None, now)?.findings,
                vec![current]
            );
        }
        assert_eq!(counters(&tx)?, before);
        for (version, decision, expected) in [
            (
                initial_version + 1,
                HealthDecision::Confirm,
                Some("confirmed"),
            ),
            (
                initial_version + 2,
                HealthDecision::Dismiss,
                Some("dismissed"),
            ),
            (initial_version + 3, HealthDecision::Reopen, None),
        ] {
            assert_eq!(
                decide(version, decision, 121)?,
                DecisionOutcome::Applied {
                    version: version + 1
                }
            );
            let current = detail(&tx, &id, 121)?;
            assert_eq!(current.finding.disposition.as_deref(), expected);
            assert_eq!(current.finding.snoozed_until_ms, None);
            assert_eq!(current.history.len(), 1);
        }
        let before = counters(&tx)?;
        assert_eq!(
            decide(initial_version + 4, HealthDecision::Reopen, 121)?,
            DecisionOutcome::Unchanged
        );
        assert_eq!(counters(&tx)?, before);
        record_health_change_in_tx(&tx, PROJECT, generic(), HealthChange::Resolved, 122)?;
        let before = counters(&tx)?;
        assert_eq!(
            decide(initial_version + 5, HealthDecision::Confirm, 122)?,
            DecisionOutcome::Stale
        );
        assert_eq!(counters(&tx)?, before);
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn ignored_decision_update_is_stale() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let lineage = read_db_clock(&tx)?.lineage;
        let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
        let original = detail(&tx, &id, 100)?;
        tx.execute_batch(
            "CREATE TEMP TRIGGER ignore_health_decision
             BEFORE UPDATE OF disposition ON narrative_structure_health_findings
             BEGIN SELECT RAISE(IGNORE); END;",
        )?;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                original.finding.version,
                &lineage,
                HealthDecision::Confirm,
                101,
            )?,
            DecisionOutcome::Stale
        );
        assert_eq!(detail(&tx, &id, 101)?, original);
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn deferred_reader_cannot_overwrite_a_decision_committed_by_another_connection() -> Result<()> {
    let workspace = crate::agent_runs_schema_tests::temp_workspace();
    let path = workspace.join("health.db");
    let run = || -> Result<()> {
        let db = Database::new(&path)?;
        db.migrate()?;
        let id = db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute("INSERT INTO projects (id) VALUES (?1)", [PROJECT])?;
            insert_entry(&tx, PROJECT, ENTRY)?;
            let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
            tx.commit()?;
            Ok(id)
        })?;

        let reader = Connection::open(&path)?;
        let read_tx = reader.unchecked_transaction()?;
        let lineage = read_db_clock(&read_tx)?.lineage;
        let version = detail(&read_tx, &id, 100)?.finding.version;
        db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            assert_eq!(
                apply_health_decision_in_tx(
                    &tx,
                    PROJECT,
                    &id,
                    version,
                    &lineage,
                    HealthDecision::Confirm,
                    101,
                )?,
                DecisionOutcome::Applied {
                    version: version + 1
                }
            );
            tx.commit()?;
            Ok(())
        })?;

        assert!(matches!(
            apply_health_decision_in_tx(
                &read_tx,
                PROJECT,
                &id,
                version,
                &lineage,
                HealthDecision::Dismiss,
                102,
            ),
            Ok(DecisionOutcome::Stale)
                | Err(HealthStorageError::Database(Some(
                    rusqlite::ErrorCode::DatabaseBusy
                )))
        ));
        read_tx.commit()?;
        let current = detail(&reader, &id, 102)?.finding;
        assert_eq!(current.version, version + 1);
        assert_eq!(current.disposition.as_deref(), Some("confirmed"));
        Ok(())
    };
    let result = run();
    let cleanup = std::fs::remove_dir_all(workspace);
    result?;
    cleanup?;
    Ok(())
}

#[test]
fn transaction_is_required_and_failed_history_append_leaves_no_partial_change() -> Result<()> {
    fixture()?.with_conn(|conn| {
        assert!(matches!(record_health_change_in_tx(conn, PROJECT, generic(), present(A), 100),
                         Err(HealthStorageError::TransactionRequired)));
        assert!(matches!(
            resolve_health_finding_in_tx(conn, PROJECT, &[0; 32], 100),
            Err(HealthStorageError::TransactionRequired)
        ));
        assert!(matches!(prune_missing_health_subjects_in_tx(conn, PROJECT),
                         Err(HealthStorageError::TransactionRequired)));
        assert!(matches!(apply_health_decision_in_tx(
            conn, PROJECT, &[0; 32], 100, "", HealthDecision::Confirm, 100,
        ), Err(HealthStorageError::TransactionRequired)));

        let tx = conn.unchecked_transaction()?;
        let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
        let original = detail(&tx, &id, 100)?;
        let clock = read_db_clock(&tx)?;
        tx.execute_batch(
            "CREATE TEMP TRIGGER fail_health_append BEFORE INSERT ON narrative_structure_health_changes
             BEGIN SELECT RAISE(ABORT, 'fact-zovo'); END;",
        )?;
        let error = record_health_change_in_tx(&tx, PROJECT, generic(), present(B), 101)
            .expect_err("history insert must fail");
        assert!(matches!(error, HealthStorageError::Database(_)));
        assert!(!format!("{error:?} {error}").contains("fact-zovo"));
        assert!(record_health_change_in_tx(
            &tx, PROJECT, HealthSubject::AmbiguousIdentity("Xefuni"), present(A), 102,
        ).is_err());
        assert!(matches!(
            resolve_health_finding_in_tx(&tx, PROJECT, &id, 103),
            Err(HealthStorageError::Database(_))
        ));
        tx.commit()?;
        assert_eq!(detail(conn, &id, 102)?, original);
        assert_eq!(list_active_health_findings(conn, PROJECT, 10, None, 102)?.findings.len(), 1);
        assert_eq!(read_db_clock(conn)?, clock);
        Ok(())
    })
}

#[test]
fn active_list_is_scoped_bounded_ordered_and_write_free() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let mut expected = Vec::new();
        for index in 0..201 {
            let surface = format!("Vunexo{index}");
            expected.push(record_health_change_in_tx(
                &tx,
                PROJECT,
                HealthSubject::AmbiguousIdentity(&surface),
                present(A),
                100,
            )?);
        }
        record_health_change_in_tx(
            &tx,
            OTHER_PROJECT,
            HealthSubject::AmbiguousIdentity("Vunexo0"),
            present(A),
            100,
        )?;
        record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
        record_health_change_in_tx(&tx, PROJECT, generic(), HealthChange::Resolved, 101)?;
        tx.commit()?;
        let before = counters(conn)?;
        for limit in [0, 201] {
            assert!(matches!(
                list_active_health_findings(conn, PROJECT, limit, None, 101),
                Err(HealthStorageError::InvalidLimit)
            ));
        }
        let page = list_active_health_findings(conn, PROJECT, 200, None, 101)?;
        assert_eq!(page.findings.len(), 200);
        assert_eq!(
            page.next_cursor,
            page.findings.last().map(|finding| finding.finding_id)
        );
        let next = list_active_health_findings(conn, PROJECT, 1, page.next_cursor.as_ref(), 101)?;
        assert_eq!(next.findings.len(), 1);
        assert_eq!(next.next_cursor, None);
        expected.sort_unstable();
        assert_eq!(
            page.findings
                .into_iter()
                .chain(next.findings)
                .map(|finding| finding.finding_id)
                .collect::<Vec<_>>(),
            expected
        );
        assert_eq!(counters(conn)?, before);
        Ok(())
    })
}

// Firing tests: each save path must run the same-surface check after its commit.
// FAIL_SURFACE_CHECK is consumed by the first check call on this thread. A path
// that succeeds and consumes the flag has reached the check; a path that never
// reaches it leaves the flag set and fails the assertion.
fn active_ambiguous_count(conn: &Connection, project_id: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT count(*) FROM narrative_structure_health_findings
          WHERE project_id = ?1 AND kind = 'ambiguous-identity' AND state = 'active'",
        [project_id],
        |row| row.get(0),
    )?)
}

#[test]
fn same_surface_scan_is_scoped_to_one_project() -> Result<()> {
    let db = fixture()?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, version)
             VALUES (?1, 'entry-fexo-second', 'Zuvemi', 1)",
            [OTHER_PROJECT],
        )?;
        // Each project has exactly one entry with this surface. Without the project
        // filter, the scan of PROJECT would see two and record a finding that the
        // count assertions below do not expect.
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, version)
             VALUES (?1, 'entry-lumeq-project', 'Lumeq', 1),
                    (?2, 'entry-lumeq-other', 'Lumeq', 1)",
            params![PROJECT, OTHER_PROJECT],
        )?;
        let tx = conn.unchecked_transaction()?;
        detect_same_surfaces_in_tx(&tx, PROJECT, 100)?;
        assert_eq!(active_ambiguous_count(&tx, PROJECT)?, 1);
        assert_eq!(active_ambiguous_count(&tx, OTHER_PROJECT)?, 0);
        detect_same_surfaces_in_tx(&tx, OTHER_PROJECT, 101)?;
        assert_eq!(active_ambiguous_count(&tx, OTHER_PROJECT)?, 1);
        assert_eq!(active_ambiguous_count(&tx, PROJECT)?, 1);
        Ok(())
    })
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_runs_from_create_path() -> Result<()> {
    let db = fixture()?;
    FAIL_SURFACE_CHECK.set(true);
    agent_codex_create_impl(
        &db,
        serde_json::from_value(json!({
            "requestId": "health-path-create",
            "entryId": "entry-path-create",
            "projectId": PROJECT,
            "sessionId": "health-test-session",
            "surface": "manual",
            "typeSlug": "character",
            "name": "Lovar",
            "authorshipSpans": []
        }))?,
    )?;
    assert!(
        !FAIL_SURFACE_CHECK.get(),
        "the create path did not run the same-surface check"
    );
    Ok(())
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_runs_from_trash_restore_path() -> Result<()> {
    let db = fixture()?;
    crate::trash_bin::create(
        &db,
        serde_json::from_value(json!({
            "id": "trash-path-entry",
            "projectId": PROJECT,
            "kind": "structure-item",
            "subKind": "codex-entry",
            "originSceneId": null,
            "originCodexId": null,
            "previewText": "x",
            "previewMeta": null,
            "payload": json!({
                "originalId": "old-path-entry",
                "name": "Restored",
                "category": "character"
            })
            .to_string(),
            "charCount": 0,
            "isInteresting": true,
            "deletedAt": "2026-08-13T00:00:00Z"
        }))?,
    )?;
    FAIL_SURFACE_CHECK.set(true);
    crate::trash_bin::restore(
        &db,
        serde_json::from_value(json!({
            "requestId": "restore:trash-path-entry",
            "sessionId": "health-test-session",
            "projectId": PROJECT,
            "itemId": "trash-path-entry"
        }))?,
    )?;
    assert!(
        !FAIL_SURFACE_CHECK.get(),
        "the trash restore path did not run the same-surface check"
    );
    Ok(())
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_runs_from_map_extract_path() -> Result<()> {
    let db = fixture()?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO map_boards (id, project_id, title) VALUES ('path-board', ?1, 'Board')",
            [PROJECT],
        )?;
        conn.execute(
            "INSERT INTO map_frames (id, board_id, title, x, y, width, height)
             VALUES ('path-frame', 'path-board', 'Frame', 0, 0, 400, 300)",
            [],
        )?;
        Ok(())
    })?;
    let wire = json!({
        "kind": "extract-frame-to-codex",
        "requestId": "path-map-extract",
        "eventUid": "path-map-extract",
        "origin": "human",
        "sessionId": "health-test-session",
        "projectId": PROJECT,
        "boardId": "path-board",
        "codexType": "character",
        "title": "Extract",
        "createdAt": "now",
        "updatedAt": "now",
        "codexId": "path-frame-entry",
        "content": "{}",
        "frameId": "path-frame",
        "positions": [{
            "id": "path-frame-position",
            "boardId": "path-board",
            "nodeRefType": "codex",
            "codexEntryId": "path-frame-entry",
            "x": 0,
            "y": 0,
            "pinned": 0,
            "zIndex": 0,
            "createdAt": "now",
            "updatedAt": "now"
        }]
    });
    FAIL_SURFACE_CHECK.set(true);
    crate::map_writes::apply_map_write(&db, serde_json::from_value(wire)?)?;
    assert!(
        !FAIL_SURFACE_CHECK.get(),
        "the map extract path did not run the same-surface check"
    );
    Ok(())
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_runs_from_sample_seed_path() {
    let root =
        std::env::temp_dir().join(format!("grimodex-health-sample-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).expect("create temp root");
    let settings_path = root.join("global-settings.json");
    crate::workspace::write_global_settings(
        &settings_path,
        &crate::workspace::GlobalSettings::default(),
    )
    .expect("write initial global settings");
    let settings = crate::GlobalSettingsPath {
        path: settings_path,
        write_lock: std::sync::Mutex::new(()),
    };
    FAIL_SURFACE_CHECK.set(true);
    let seeded = crate::sample_seed::seed_sample_workspace(
        &settings,
        "en",
        r#"{"preset":"full","toggles":{"chat":true}}"#,
    );
    let ran_check = !FAIL_SURFACE_CHECK.get();
    let _ = std::fs::remove_dir_all(&root);
    seeded.expect("seed sample workspace");
    assert!(
        ran_check,
        "the sample seed path did not run the same-surface check"
    );
}

fn create_project_through_writer(db: &Database, project_id: &str) -> Result<()> {
    crate::domain_writes::project_create(
        db,
        crate::domain_writes::ProjectCreatePayload {
            project_id: project_id.to_string(),
            request_id: format!("fixture-{project_id}"),
            session_id: "health-test-session".to_string(),
            event_uid: format!("fixture-{project_id}-event"),
            origin: crate::narrative_extraction::change_feed::NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            undo_journal_id: None,
            title: "Fixture".to_string(),
            genre: None,
            pov: None,
            tense: None,
            language: None,
            style_guide: None,
            ai_instructions: None,
            outline: None,
            target_readers: None,
            created_at: "2026-01-01T00:00:00.000Z".to_string(),
            updated_at: "2026-01-01T00:00:00.000Z".to_string(),
            scene_scope_default: None,
        },
    )?;
    Ok(())
}

#[cfg(feature = "test-failpoints")]
fn commit_envelope(run_id: &str) -> Value {
    let source_key = format!("snapshot:{run_id}");
    let read_set = json!([{
        "inputRef": source_key,
        "kind": "snapshot-document",
        "revisionToken": "revision-1"
    }]);
    json!({
        "schemaVersion": 1,
        "runId": run_id,
        "taskId": "task-prepared",
        "reconcilerId": "test.prepared",
        "reconcilerVersion": "1.0.0",
        "proposalSchemaId": "chronicle.event",
        "proposalSchemaVersion": "1",
        "sourceBasis": [{
            "sourceKind": "snapshot-document",
            "sourceKey": source_key,
            "revisionToken": "revision-1"
        }],
        "evidenceSet": [],
        "readSet": read_set,
        "readSetDigest": format!(
            "sha256:{}",
            crate::narrative_extraction::digest_plan(&read_set)
        ),
        "changeKind": "add"
    })
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_runs_from_commit_apply_path() -> Result<()> {
    use crate::narrative_extraction::{
        self as nx, AppendDecisionPayload, ApplyCommitPayload, CommitApplicationRef,
        CommitOperation, CreateRunPayload, CreateTaskSeed, PrepareCommitPayload, ProposalSeed,
        SaveProposalSetPayload,
    };
    const COMMIT_PROJECT: &str = "project-commit";
    const COMMIT_REQUEST: &str = "path-commit";
    let db = fixture()?;
    create_project_through_writer(&db, COMMIT_PROJECT)?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, version)
             VALUES (?1, 'entry-path-commit', 'Path', 1)",
            [COMMIT_PROJECT],
        )?;
        Ok(())
    })?;
    let before = crate::load_narrative_runtime_policy_from_db(&db).expect("policy");
    crate::set_narrative_runtime_policy(
        &db,
        crate::SetNarrativeRuntimePolicyInput {
            expected_version: before.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
        },
    )
    .expect("set manual-apply");
    let run_id = "run-path-commit";
    let set_id = "set-path-commit";
    let patch = json!({
        "entryId": "entry-path-commit",
        "baseVersion": 1,
        "aliases": {"kind": "set", "values": ["Zuvemi"]}
    });
    nx::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: COMMIT_PROJECT.to_string(),
            surface_path_id: "codex.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "codex" }),
            spec_digest: "spec-path-commit".to_string(),
            snapshot_digest: Some("revision-1".to_string()),
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![CreateTaskSeed {
                task_id: Some("task-prepared".to_string()),
                task_kind: "codex.plan-proposals".to_string(),
                input_json: None,
                priority: None,
            }],
        },
    )?;
    let saved = nx::narrative_extraction_save_proposal_set(
        &db,
        SaveProposalSetPayload {
            run_id: run_id.to_string(),
            project_id: COMMIT_PROJECT.to_string(),
            proposal_set_id: Some(set_id.to_string()),
            set_kind: "codex.extract.review@1".to_string(),
            summary_json: None,
            proposals: vec![ProposalSeed {
                proposal_id: Some("prop-path-commit".to_string()),
                proposal_key: "key-path-commit".to_string(),
                kind: "codex.entry.patch".to_string(),
                payload_json: patch.clone(),
                reconciliation_envelope: Some(commit_envelope(run_id)),
            }],
        },
    )?;
    let proposal_id = saved["proposals"][0]["proposalId"]
        .as_str()
        .expect("proposal id")
        .to_string();
    let revision_id = saved["proposals"][0]["revisionId"]
        .as_str()
        .expect("revision id")
        .to_string();
    nx::narrative_extraction_append_human_decision(
        &db,
        AppendDecisionPayload {
            run_id: run_id.to_string(),
            project_id: COMMIT_PROJECT.to_string(),
            proposal_id: proposal_id.clone(),
            revision_id: revision_id.clone(),
            decision: "approved".to_string(),
            decision_json: Some(json!({"actorKind": "human"})),
            created_by: Some("agent:planner".to_string()),
        },
    )?;
    let prepared = nx::narrative_extraction_prepare_commit(
        &db,
        PrepareCommitPayload {
            project_id: COMMIT_PROJECT.to_string(),
            run_id: run_id.to_string(),
            proposal_set_id: set_id.to_string(),
            request_id: COMMIT_REQUEST.to_string(),
            plan_digest: "client-ignored".to_string(),
            session_id: "sess-path-commit".to_string(),
            surface: Some("narrative-extraction".to_string()),
            operations: vec![CommitOperation {
                kind: "codex.entry.patch".to_string(),
                payload: patch,
                proposal_id: proposal_id.clone(),
                revision_id: revision_id.clone(),
            }],
            applications: vec![CommitApplicationRef {
                proposal_id,
                revision_id,
            }],
            expected_tail_ordinal: None,
            entity_bindings: vec![],
            expected_calendar_version: None,
        },
    )?;
    FAIL_SURFACE_CHECK.set(true);
    nx::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: COMMIT_PROJECT.to_string(),
            prepared_commit_id: prepared["preparedCommitId"]
                .as_str()
                .expect("prepared commit id")
                .to_string(),
            request_id: COMMIT_REQUEST.to_string(),
            session_id: "sess-path-commit".to_string(),
            expected_version: prepared["version"].as_i64(),
        },
    )?;
    assert!(
        !FAIL_SURFACE_CHECK.get(),
        "the commit apply path did not run the same-surface check"
    );
    Ok(())
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_runs_from_commit_undo_and_redo_paths() -> Result<()> {
    use crate::narrative_extraction::{
        self as nx, AppendDecisionPayload, ApplyCommitPayload, CommitApplicationRef,
        CommitOperation, CreateRunPayload, CreateTaskSeed, PrepareCommitPayload, ProposalSeed,
        SaveProposalSetPayload,
    };
    const UNDO_PROJECT: &str = "project-commit-undo";
    const UNDO_REQUEST: &str = "path-commit-undo";
    let db = fixture()?;
    create_project_through_writer(&db, UNDO_PROJECT)?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, version)
             VALUES (?1, 'entry-path-undo', 'Path', 1)",
            [UNDO_PROJECT],
        )?;
        Ok(())
    })?;
    let before = crate::load_narrative_runtime_policy_from_db(&db).expect("policy");
    crate::set_narrative_runtime_policy(
        &db,
        crate::SetNarrativeRuntimePolicyInput {
            expected_version: before.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
        },
    )
    .expect("set manual-apply");
    // The same alias-change commit as the commit apply path test, applied without the flag.
    let run_id = "run-path-undo";
    let set_id = "set-path-undo";
    let patch = json!({
        "entryId": "entry-path-undo",
        "baseVersion": 1,
        "aliases": {"kind": "set", "values": ["Zuvemi"]}
    });
    nx::narrative_extraction_create_run(
        &db,
        CreateRunPayload {
            run_id: Some(run_id.to_string()),
            project_id: UNDO_PROJECT.to_string(),
            surface_path_id: "codex.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "codex" }),
            spec_digest: "spec-path-undo".to_string(),
            snapshot_digest: Some("revision-1".to_string()),
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![CreateTaskSeed {
                task_id: Some("task-prepared".to_string()),
                task_kind: "codex.plan-proposals".to_string(),
                input_json: None,
                priority: None,
            }],
        },
    )?;
    let saved = nx::narrative_extraction_save_proposal_set(
        &db,
        SaveProposalSetPayload {
            run_id: run_id.to_string(),
            project_id: UNDO_PROJECT.to_string(),
            proposal_set_id: Some(set_id.to_string()),
            set_kind: "codex.extract.review@1".to_string(),
            summary_json: None,
            proposals: vec![ProposalSeed {
                proposal_id: Some("prop-path-undo".to_string()),
                proposal_key: "key-path-undo".to_string(),
                kind: "codex.entry.patch".to_string(),
                payload_json: patch.clone(),
                reconciliation_envelope: Some(commit_envelope(run_id)),
            }],
        },
    )?;
    let proposal_id = saved["proposals"][0]["proposalId"]
        .as_str()
        .expect("proposal id")
        .to_string();
    let revision_id = saved["proposals"][0]["revisionId"]
        .as_str()
        .expect("revision id")
        .to_string();
    nx::narrative_extraction_append_human_decision(
        &db,
        AppendDecisionPayload {
            run_id: run_id.to_string(),
            project_id: UNDO_PROJECT.to_string(),
            proposal_id: proposal_id.clone(),
            revision_id: revision_id.clone(),
            decision: "approved".to_string(),
            decision_json: Some(json!({"actorKind": "human"})),
            created_by: Some("agent:planner".to_string()),
        },
    )?;
    let prepared = nx::narrative_extraction_prepare_commit(
        &db,
        PrepareCommitPayload {
            project_id: UNDO_PROJECT.to_string(),
            run_id: run_id.to_string(),
            proposal_set_id: set_id.to_string(),
            request_id: UNDO_REQUEST.to_string(),
            plan_digest: "client-ignored".to_string(),
            session_id: "sess-path-undo".to_string(),
            surface: Some("narrative-extraction".to_string()),
            operations: vec![CommitOperation {
                kind: "codex.entry.patch".to_string(),
                payload: patch,
                proposal_id: proposal_id.clone(),
                revision_id: revision_id.clone(),
            }],
            applications: vec![CommitApplicationRef {
                proposal_id,
                revision_id,
            }],
            expected_tail_ordinal: None,
            entity_bindings: vec![],
            expected_calendar_version: None,
        },
    )?;
    nx::narrative_extraction_apply_commit(
        &db,
        ApplyCommitPayload {
            project_id: UNDO_PROJECT.to_string(),
            prepared_commit_id: prepared["preparedCommitId"]
                .as_str()
                .expect("prepared commit id")
                .to_string(),
            request_id: UNDO_REQUEST.to_string(),
            session_id: "sess-path-undo".to_string(),
            expected_version: prepared["version"].as_i64(),
        },
    )?;
    let commit_id: String = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT id FROM narrative_apply_commits WHERE project_id = ?1",
            [UNDO_PROJECT],
            |row| row.get(0),
        )?)
    })?;
    // Undo and redo use different request ids. Repeating a request id returns the
    // stored response without changing anything, so the check must not run then.
    let undo = |request_id: &str| {
        nx::narrative_extraction_undo_commit(
            &db,
            serde_json::from_value(json!({
                "projectId": UNDO_PROJECT,
                "sessionId": "sess-path-undo",
                "commitId": commit_id,
                "requestId": request_id,
            }))?,
        )
    };
    let redo = |request_id: &str| {
        nx::narrative_extraction_redo_commit(
            &db,
            serde_json::from_value(json!({
                "projectId": UNDO_PROJECT,
                "sessionId": "sess-path-undo",
                "commitId": commit_id,
                "requestId": request_id,
            }))?,
        )
    };
    FAIL_SURFACE_CHECK.set(true);
    undo("undo-path-undo")?;
    assert!(
        !FAIL_SURFACE_CHECK.get(),
        "the commit undo path did not run the same-surface check"
    );
    FAIL_SURFACE_CHECK.set(true);
    undo("undo-path-undo")?;
    assert!(
        FAIL_SURFACE_CHECK.get(),
        "a replayed commit undo ran the same-surface check"
    );
    FAIL_SURFACE_CHECK.set(true);
    redo("redo-path-undo")?;
    assert!(
        !FAIL_SURFACE_CHECK.get(),
        "the commit redo path did not run the same-surface check"
    );
    FAIL_SURFACE_CHECK.set(true);
    redo("redo-path-undo")?;
    assert!(
        FAIL_SURFACE_CHECK.get(),
        "a replayed commit redo ran the same-surface check"
    );
    FAIL_SURFACE_CHECK.set(false);
    Ok(())
}

#[cfg(feature = "test-failpoints")]
fn apply_single_operation_commit_for_surface_test(
    db: &Database,
    project_id: &str,
    tag: &str,
    op_kind: &str,
    payload: Value,
) -> Result<String> {
    use crate::narrative_extraction::{
        self as nx, AppendDecisionPayload, ApplyCommitPayload, CommitApplicationRef,
        CommitOperation, CreateRunPayload, CreateTaskSeed, PrepareCommitPayload, ProposalSeed,
        SaveProposalSetPayload,
    };
    let before = crate::load_narrative_runtime_policy_from_db(db).expect("policy");
    crate::set_narrative_runtime_policy(
        db,
        crate::SetNarrativeRuntimePolicyInput {
            expected_version: before.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
        },
    )
    .expect("set manual-apply");
    let run_id = format!("run-{tag}");
    let set_id = format!("set-{tag}");
    let session_id = format!("sess-{tag}");
    let request_id = format!("apply-{tag}");
    nx::narrative_extraction_create_run(
        db,
        CreateRunPayload {
            run_id: Some(run_id.clone()),
            project_id: project_id.to_string(),
            surface_path_id: "codex.extract".to_string(),
            scope_json: json!({}),
            spec_json: json!({ "domain": "codex" }),
            spec_digest: format!("spec-{tag}"),
            snapshot_digest: Some("revision-1".to_string()),
            catalog_digest: None,
            registry_digest: None,
            coverage_json: None,
            tasks: vec![CreateTaskSeed {
                // commit_envelope names this task, so the id must match it.
                task_id: Some("task-prepared".to_string()),
                task_kind: "codex.plan-proposals".to_string(),
                input_json: None,
                priority: None,
            }],
        },
    )?;
    let saved = nx::narrative_extraction_save_proposal_set(
        db,
        SaveProposalSetPayload {
            run_id: run_id.clone(),
            project_id: project_id.to_string(),
            proposal_set_id: Some(set_id.clone()),
            set_kind: "codex.extract.review@1".to_string(),
            summary_json: None,
            proposals: vec![ProposalSeed {
                proposal_id: Some(format!("prop-{tag}")),
                proposal_key: format!("key-{tag}"),
                kind: op_kind.to_string(),
                payload_json: payload.clone(),
                reconciliation_envelope: Some(commit_envelope(&run_id)),
            }],
        },
    )?;
    let proposal_id = saved["proposals"][0]["proposalId"]
        .as_str()
        .expect("proposal id")
        .to_string();
    let revision_id = saved["proposals"][0]["revisionId"]
        .as_str()
        .expect("revision id")
        .to_string();
    nx::narrative_extraction_append_human_decision(
        db,
        AppendDecisionPayload {
            run_id: run_id.clone(),
            project_id: project_id.to_string(),
            proposal_id: proposal_id.clone(),
            revision_id: revision_id.clone(),
            decision: "approved".to_string(),
            decision_json: Some(json!({"actorKind": "human"})),
            created_by: Some("agent:planner".to_string()),
        },
    )?;
    let prepared = nx::narrative_extraction_prepare_commit(
        db,
        PrepareCommitPayload {
            project_id: project_id.to_string(),
            run_id: run_id.clone(),
            proposal_set_id: set_id,
            request_id: request_id.clone(),
            plan_digest: "client-ignored".to_string(),
            session_id: session_id.clone(),
            surface: Some("narrative-extraction".to_string()),
            operations: vec![CommitOperation {
                kind: op_kind.to_string(),
                payload,
                proposal_id: proposal_id.clone(),
                revision_id: revision_id.clone(),
            }],
            applications: vec![CommitApplicationRef {
                proposal_id,
                revision_id,
            }],
            expected_tail_ordinal: None,
            entity_bindings: vec![],
            expected_calendar_version: None,
        },
    )?;
    nx::narrative_extraction_apply_commit(
        db,
        ApplyCommitPayload {
            project_id: project_id.to_string(),
            prepared_commit_id: prepared["preparedCommitId"]
                .as_str()
                .expect("prepared commit id")
                .to_string(),
            request_id,
            session_id,
            expected_version: prepared["version"].as_i64(),
        },
    )?;
    let commit_id: String = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT id FROM narrative_apply_commits WHERE project_id = ?1",
            [project_id],
            |row| row.get(0),
        )?)
    })?;
    Ok(commit_id)
}

#[cfg(feature = "test-failpoints")]
fn undo_commit_for_surface_test(
    db: &Database,
    project_id: &str,
    commit_id: &str,
    session_id: &str,
    request_id: &str,
) -> Result<()> {
    crate::narrative_extraction::narrative_extraction_undo_commit(
        db,
        serde_json::from_value(json!({
            "projectId": project_id,
            "sessionId": session_id,
            "commitId": commit_id,
            "requestId": request_id,
        }))?,
    )?;
    Ok(())
}

// The check condition at undo.rs (entityKind == codex_entry and opKind not bind) must hold
// for the check to run. These two commits each fail one part of it, so the check must not run.
#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_skips_undo_of_bind_only_commit() -> Result<()> {
    const BIND_PROJECT: &str = "project-bind-only";
    let db = fixture()?;
    create_project_through_writer(&db, BIND_PROJECT)?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, version)
             VALUES (?1, 'entry-bind-target', 'Hasul', 1)",
            [BIND_PROJECT],
        )?;
        Ok(())
    })?;
    let commit_id = apply_single_operation_commit_for_surface_test(
        &db,
        BIND_PROJECT,
        "bind",
        "codex.entity.bind-existing",
        json!({
            "entryId": "entry-bind-target",
            "narrativeEntityId": "narrative-bind-target"
        }),
    )?;
    // The bind is journaled as a codex_entry with the bind op kind, which changes no surface.
    FAIL_SURFACE_CHECK.set(true);
    undo_commit_for_surface_test(&db, BIND_PROJECT, &commit_id, "sess-bind", "undo-bind")?;
    assert!(
        FAIL_SURFACE_CHECK.get(),
        "an undo of a bind-only commit ran the same-surface check"
    );
    FAIL_SURFACE_CHECK.set(false);
    Ok(())
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_skips_undo_of_relation_only_commit() -> Result<()> {
    const RELATION_PROJECT: &str = "project-relation-only";
    let db = fixture()?;
    create_project_through_writer(&db, RELATION_PROJECT)?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, version)
             VALUES (?1, 'entry-skip-a', 'Ondil', 1), (?1, 'entry-skip-b', 'Pezur', 1)",
            [RELATION_PROJECT],
        )?;
        Ok(())
    })?;
    let commit_id = apply_single_operation_commit_for_surface_test(
        &db,
        RELATION_PROJECT,
        "relation",
        "codex.relation.create",
        json!({
            "relationId": "relation-skip-target",
            "fromCodexId": "entry-skip-a",
            "toCodexId": "entry-skip-b",
            "relationType": "knows",
            "directionality": "directed",
            "forwardLabel": "knows"
        }),
    )?;
    // The relation is journaled under a kind other than codex_entry, so the check must not run.
    FAIL_SURFACE_CHECK.set(true);
    undo_commit_for_surface_test(
        &db,
        RELATION_PROJECT,
        &commit_id,
        "sess-relation",
        "undo-relation",
    )?;
    assert!(
        FAIL_SURFACE_CHECK.get(),
        "an undo of a relation-only commit ran the same-surface check"
    );
    FAIL_SURFACE_CHECK.set(false);
    Ok(())
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_runs_from_snapshot_restore_path() -> Result<()> {
    use crate::project_snapshots::{
        apply_project_snapshot_restore, build_canonical_restore_plan, create_project_snapshot,
        project_snapshot_restore_context, ApplyProjectSnapshotRestorePayload,
        CreateProjectSnapshotPayload, RestoreScope,
    };
    use std::collections::HashSet;
    const SNAP_PROJECT: &str = "project-snapshot";
    const SNAPSHOT: &str = "snapshot-path";
    let db = fixture()?;
    create_project_through_writer(&db, SNAP_PROJECT)?;
    // No entries: the Feed state of this project is empty before and after the
    // restore, so the restore is a net no-op and takes the no-op branch.
    create_project_snapshot(
        &db,
        CreateProjectSnapshotPayload {
            project_id: SNAP_PROJECT.to_string(),
            snapshot_id: SNAPSHOT.to_string(),
            name: "Snapshot path".to_string(),
            description: None,
            created_at: "2026-12-17T00:00:00.000Z".to_string(),
            tree_rows: vec![],
            codex_rows: vec![],
            snippet_rows: vec![],
            version_ids: vec![],
        },
    )
    .expect("create the snapshot");
    let scopes = vec![RestoreScope::Codex];
    let context = project_snapshot_restore_context(
        &db,
        SNAP_PROJECT.to_string(),
        SNAPSHOT.to_string(),
        scopes.clone(),
    )
    .expect("restore context");
    assert!(context.structural);
    let selected: HashSet<RestoreScope> = scopes.iter().copied().collect();
    let plan = db
        .with_conn(|conn| build_canonical_restore_plan(conn, SNAP_PROJECT, SNAPSHOT, &selected))
        .expect("restore plan");
    FAIL_SURFACE_CHECK.set(true);
    let result = apply_project_snapshot_restore(
        &db,
        ApplyProjectSnapshotRestorePayload {
            request_id: "path-snapshot-restore".to_string(),
            session_id: "health-test-session".to_string(),
            project_id: SNAP_PROJECT.to_string(),
            snapshot_id: SNAPSHOT.to_string(),
            scopes,
            inserts: plan.inserts,
        },
    )
    .expect("apply the snapshot restore");
    assert!(
        result.no_op,
        "a restore into an empty project should be a net no-op"
    );
    assert!(
        !FAIL_SURFACE_CHECK.get(),
        "the snapshot restore path did not run the same-surface check"
    );
    Ok(())
}

// The restore takes its other branch here: the Feed changes because the entry
// the snapshot lacks is removed, so the check at the end of the restore runs
// (not the net no-op branch). The flag is set after the change and right before
// the apply, so the change's own save cannot consume it.
#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_runs_from_snapshot_restore_changed_path() -> Result<()> {
    use crate::project_snapshots::{
        apply_project_snapshot_restore, build_canonical_restore_plan, create_project_snapshot,
        project_snapshot_restore_context, ApplyProjectSnapshotRestorePayload,
        CreateProjectSnapshotPayload, RawRow, RestoreScope,
    };
    use std::collections::HashSet;
    const CHANGED_PROJECT: &str = "project-snapshot-changed";
    const KEPT_ENTRY: &str = "entry-snapshot-kept";
    const ADDED_ENTRY: &str = "entry-snapshot-added";
    const SNAPSHOT: &str = "snapshot-changed-path";
    let db = fixture()?;
    create_project_through_writer(&db, CHANGED_PROJECT)?;
    agent_codex_create_impl(
        &db,
        serde_json::from_value(json!({
            "requestId": "changed-snapshot-kept",
            "entryId": KEPT_ENTRY,
            "projectId": CHANGED_PROJECT,
            "sessionId": "health-test-session",
            "surface": "manual",
            "typeSlug": "character",
            "name": "Lovar",
            "authorshipSpans": []
        }))?,
    )?;
    let codex_row = db.with_conn(|conn| {
        let raw: String = conn.query_row(
            "SELECT json_object(
                'snapshot_id', ?1, 'entry_id', id, 'type', type, 'name', name,
                'parent_id', parent_id, 'aliases', aliases,
                'excluded_aliases', excluded_aliases, 'summary', summary, 'icon', icon,
                'context_mode', context_mode, 'children_budget', children_budget,
                'notes', notes, 'body_version_id', NULL,
                'created_at', created_at, 'updated_at', updated_at)
             FROM codex_entries WHERE project_id = ?2 AND id = ?3",
            params![SNAPSHOT, CHANGED_PROJECT, KEPT_ENTRY],
            |row| row.get(0),
        )?;
        Ok(serde_json::from_str::<RawRow>(&raw)?)
    })?;
    create_project_snapshot(
        &db,
        CreateProjectSnapshotPayload {
            project_id: CHANGED_PROJECT.to_string(),
            snapshot_id: SNAPSHOT.to_string(),
            name: "Snapshot changed path".to_string(),
            description: None,
            created_at: "2026-12-17T00:00:00.000Z".to_string(),
            tree_rows: vec![],
            codex_rows: vec![codex_row],
            snippet_rows: vec![],
            version_ids: vec![],
        },
    )
    .expect("create the snapshot");
    agent_codex_create_impl(
        &db,
        serde_json::from_value(json!({
            "requestId": "changed-snapshot-added",
            "entryId": ADDED_ENTRY,
            "projectId": CHANGED_PROJECT,
            "sessionId": "health-test-session",
            "surface": "manual",
            "typeSlug": "character",
            "name": "Zuvemi",
            "authorshipSpans": []
        }))?,
    )?;
    let scopes = vec![RestoreScope::Codex];
    let context = project_snapshot_restore_context(
        &db,
        CHANGED_PROJECT.to_string(),
        SNAPSHOT.to_string(),
        scopes.clone(),
    )
    .expect("restore context");
    assert!(context.structural);
    let selected: HashSet<RestoreScope> = scopes.iter().copied().collect();
    let plan = db
        .with_conn(|conn| build_canonical_restore_plan(conn, CHANGED_PROJECT, SNAPSHOT, &selected))
        .expect("restore plan");
    FAIL_SURFACE_CHECK.set(true);
    let result = apply_project_snapshot_restore(
        &db,
        ApplyProjectSnapshotRestorePayload {
            request_id: "changed-snapshot-restore".to_string(),
            session_id: "health-test-session".to_string(),
            project_id: CHANGED_PROJECT.to_string(),
            snapshot_id: SNAPSHOT.to_string(),
            scopes,
            inserts: plan.inserts,
        },
    )
    .expect("apply the changed snapshot restore");
    assert!(
        !result.no_op,
        "a restore that removes an entry should change the Feed"
    );
    assert!(
        !FAIL_SURFACE_CHECK.get(),
        "the changed snapshot restore path did not run the same-surface check"
    );
    let remaining: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT COUNT(*) FROM codex_entries WHERE project_id = ?1 AND id = ?2",
            params![CHANGED_PROJECT, ADDED_ENTRY],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(
        remaining, 0,
        "the restore did not remove the entry added after the snapshot"
    );
    Ok(())
}

// Stage 6: what a restore of a work snapshot does to the same-surface findings.
// These tests fix the current behaviour; they do not change the product code.

fn snapshot_codex(db: &Database, project_id: &str, snapshot_id: &str) -> Result<()> {
    let codex_rows = db.with_conn(|conn| {
        let mut statement = conn.prepare(
            "SELECT json_object(
                'snapshot_id', ?1, 'entry_id', id, 'type', type, 'name', name,
                'parent_id', parent_id, 'aliases', aliases,
                'excluded_aliases', excluded_aliases, 'summary', summary, 'icon', icon,
                'context_mode', context_mode, 'children_budget', children_budget,
                'notes', notes, 'body_version_id', NULL,
                'created_at', created_at, 'updated_at', updated_at)
             FROM codex_entries WHERE project_id = ?2 ORDER BY id",
        )?;
        let raws = statement
            .query_map(params![snapshot_id, project_id], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut rows = Vec::with_capacity(raws.len());
        for raw in raws {
            rows.push(serde_json::from_str::<crate::project_snapshots::RawRow>(
                &raw,
            )?);
        }
        Ok(rows)
    })?;
    crate::project_snapshots::create_project_snapshot(
        db,
        crate::project_snapshots::CreateProjectSnapshotPayload {
            project_id: project_id.to_string(),
            snapshot_id: snapshot_id.to_string(),
            name: format!("Snapshot {snapshot_id}"),
            description: None,
            created_at: "2026-12-20T00:00:00.000Z".to_string(),
            tree_rows: vec![],
            codex_rows,
            snippet_rows: vec![],
            version_ids: vec![],
        },
    )
    .expect("create the snapshot");
    Ok(())
}

/// Restores a snapshot through the same plan and apply path the writer uses.
/// Returns whether the restore was a net no-op.
fn restore_codex_snapshot(
    db: &Database,
    project_id: &str,
    snapshot_id: &str,
    request_id: &str,
    scopes: Vec<crate::project_snapshots::RestoreScope>,
) -> Result<bool> {
    use crate::project_snapshots::{
        apply_project_snapshot_restore, build_canonical_restore_plan,
        project_snapshot_restore_context, ApplyProjectSnapshotRestorePayload,
    };
    use std::collections::HashSet;
    project_snapshot_restore_context(
        db,
        project_id.to_string(),
        snapshot_id.to_string(),
        scopes.clone(),
    )
    .expect("restore context");
    let selected: HashSet<_> = scopes.iter().copied().collect();
    let plan = db
        .with_conn(|conn| build_canonical_restore_plan(conn, project_id, snapshot_id, &selected))
        .expect("restore plan");
    let result = apply_project_snapshot_restore(
        db,
        ApplyProjectSnapshotRestorePayload {
            request_id: request_id.to_string(),
            session_id: "health-test-session".to_string(),
            project_id: project_id.to_string(),
            snapshot_id: snapshot_id.to_string(),
            scopes,
            inserts: plan.inserts,
        },
    )
    .expect("apply the snapshot restore");
    Ok(result.no_op)
}

fn create_named_entry(db: &Database, project_id: &str, entry_id: &str, name: &str) -> Result<()> {
    agent_codex_create_impl(
        db,
        serde_json::from_value(json!({
            "requestId": format!("s6-create-{project_id}-{entry_id}"),
            "entryId": entry_id,
            "projectId": project_id,
            "sessionId": "health-test-session",
            "surface": "manual",
            "typeSlug": "character",
            "name": name,
            "authorshipSpans": []
        }))?,
    )?;
    Ok(())
}

fn rename_named_entry(db: &Database, project_id: &str, entry_id: &str, name: &str) -> Result<()> {
    let version: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT version FROM codex_entries WHERE project_id = ?1 AND id = ?2",
            params![project_id, entry_id],
            |row| row.get(0),
        )?)
    })?;
    crate::agent_writes::agent_codex_update_impl(
        db,
        serde_json::from_value(json!({
            "requestId": format!("s6-rename-{project_id}-{entry_id}-{version}-{name}"),
            "entryId": entry_id,
            "projectId": project_id,
            "sessionId": "health-test-session",
            "surface": "manual",
            "baseVersion": version,
            "name": name,
        }))?,
    )?;
    Ok(())
}

fn surface_finding_id(project_id: &str, surface: &str) -> Result<FindingId> {
    Ok(
        SubjectKey::new(project_id, HealthSubject::AmbiguousIdentity(surface))?
            .finding_id(project_id),
    )
}

fn surface_detail(db: &Database, project_id: &str, surface: &str) -> Result<HealthDetail> {
    let id = surface_finding_id(project_id, surface)?;
    db.with_conn(|conn| {
        Ok(read_health_finding(conn, project_id, &id, 300)?.expect("finding exists"))
    })
}

fn confirm_surface(db: &Database, project_id: &str, surface: &str) -> Result<()> {
    let id = surface_finding_id(project_id, surface)?;
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let version = read_health_finding(&tx, project_id, &id, 100)?
            .expect("present finding")
            .finding
            .version;
        let lineage = read_db_clock(&tx)?.lineage;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                project_id,
                &id,
                version,
                &lineage,
                HealthDecision::Confirm,
                101,
            )?,
            DecisionOutcome::Applied {
                version: version + 1
            }
        );
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn snapshot_restore_keeps_a_decision_when_the_same_entries_come_back() -> Result<()> {
    const P: &str = "project-s6-same";
    const SNAP: &str = "snapshot-s6-same";
    let db = fixture()?;
    create_project_through_writer(&db, P)?;
    create_named_entry(&db, P, "entry-s6-a1", "Lovar")?;
    create_named_entry(&db, P, "entry-s6-a2", "Lovar")?;
    snapshot_codex(&db, P, SNAP)?;
    create_named_entry(&db, P, "entry-s6-later", "Zuvemi")?;
    confirm_surface(&db, P, "Lovar")?;
    let before = surface_detail(&db, P, "Lovar")?;
    assert!(
        before.finding.disposition.is_some(),
        "the decision is recorded"
    );
    let no_op = restore_codex_snapshot(
        &db,
        P,
        SNAP,
        "s6-same-restore",
        vec![crate::project_snapshots::RestoreScope::Codex],
    )?;
    assert!(
        !no_op,
        "the restore removes the entry added after the snapshot"
    );
    let after = surface_detail(&db, P, "Lovar")?;
    assert_eq!(
        after, before,
        "the same members keep the finding, its version, and its decision"
    );
    Ok(())
}

#[test]
fn snapshot_restore_returns_a_decision_to_confirmation_when_the_matching_set_grows() -> Result<()> {
    const P: &str = "project-s6-grow";
    const SNAP: &str = "snapshot-s6-grow";
    let db = fixture()?;
    create_project_through_writer(&db, P)?;
    create_named_entry(&db, P, "entry-s6-g1", "Lovar")?;
    create_named_entry(&db, P, "entry-s6-g2", "Lovar")?;
    create_named_entry(&db, P, "entry-s6-g3", "Lovar")?;
    snapshot_codex(&db, P, SNAP)?;
    rename_named_entry(&db, P, "entry-s6-g3", "Zuvemi")?;
    confirm_surface(&db, P, "Lovar")?;
    let before = surface_detail(&db, P, "Lovar")?;
    assert!(
        before.finding.disposition.is_some(),
        "the decision is recorded"
    );
    let no_op = restore_codex_snapshot(
        &db,
        P,
        SNAP,
        "s6-grow-restore",
        vec![crate::project_snapshots::RestoreScope::Codex],
    )?;
    assert!(!no_op, "the renamed entry comes back under its old name");
    let after = surface_detail(&db, P, "Lovar")?;
    assert_eq!(after.finding.state, "active");
    assert_eq!(
        after.finding.disposition, None,
        "a grown matching set returns the finding to confirmation"
    );
    assert_eq!(after.finding.version, before.finding.version + 1);
    assert_eq!(after.history[0].change_kind, "changed");
    Ok(())
}

#[test]
fn snapshot_restore_returns_a_decision_to_confirmation_when_the_matching_set_shrinks() -> Result<()>
{
    const P: &str = "project-s6-shrink";
    const SNAP: &str = "snapshot-s6-shrink";
    let db = fixture()?;
    create_project_through_writer(&db, P)?;
    create_named_entry(&db, P, "entry-s6-s1", "Lovar")?;
    create_named_entry(&db, P, "entry-s6-s2", "Lovar")?;
    snapshot_codex(&db, P, SNAP)?;
    create_named_entry(&db, P, "entry-s6-s3", "Lovar")?;
    confirm_surface(&db, P, "Lovar")?;
    let before = surface_detail(&db, P, "Lovar")?;
    assert!(
        before.finding.disposition.is_some(),
        "the decision is recorded"
    );
    let no_op = restore_codex_snapshot(
        &db,
        P,
        SNAP,
        "s6-shrink-restore",
        vec![crate::project_snapshots::RestoreScope::Codex],
    )?;
    assert!(!no_op, "the entry added after the snapshot is removed");
    let after = surface_detail(&db, P, "Lovar")?;
    assert_eq!(
        after.finding.disposition, None,
        "a shrunk matching set returns the finding to confirmation"
    );
    assert_eq!(after.finding.version, before.finding.version + 1);
    assert_eq!(after.history[0].change_kind, "changed");
    Ok(())
}

#[test]
fn snapshot_restore_does_not_bring_back_a_released_decision() -> Result<()> {
    const P: &str = "project-s6-released";
    const SNAP: &str = "snapshot-s6-released";
    let db = fixture()?;
    create_project_through_writer(&db, P)?;
    create_named_entry(&db, P, "entry-s6-r1", "Lovar")?;
    create_named_entry(&db, P, "entry-s6-r2", "Lovar")?;
    snapshot_codex(&db, P, SNAP)?;
    confirm_surface(&db, P, "Lovar")?;
    rename_named_entry(&db, P, "entry-s6-r2", "Zuvemi")?;
    let released = surface_detail(&db, P, "Lovar")?;
    assert_eq!(released.finding.state, "resolved");
    assert_eq!(released.finding.disposition, None);
    let no_op = restore_codex_snapshot(
        &db,
        P,
        SNAP,
        "s6-released-restore",
        vec![crate::project_snapshots::RestoreScope::Codex],
    )?;
    assert!(!no_op, "the renamed entry comes back under its old name");
    let reopened = surface_detail(&db, P, "Lovar")?;
    assert_eq!(reopened.finding.state, "active");
    assert_eq!(
        reopened.finding.disposition, None,
        "the released decision does not come back"
    );
    assert_eq!(reopened.finding.version, released.finding.version + 1);
    assert_eq!(reopened.history[0].change_kind, "recurred");
    assert_eq!(reopened.history[1].change_kind, "resolved");
    Ok(())
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_skips_snapshot_restore_without_codex_scope() -> Result<()> {
    const P: &str = "project-s6-scope";
    const SNAP: &str = "snapshot-s6-scope";
    let db = fixture()?;
    create_project_through_writer(&db, P)?;
    snapshot_codex(&db, P, SNAP)?;
    FAIL_SURFACE_CHECK.set(true);
    restore_codex_snapshot(
        &db,
        P,
        SNAP,
        "s6-scope-restore",
        vec![crate::project_snapshots::RestoreScope::Labels],
    )?;
    assert!(
        FAIL_SURFACE_CHECK.get(),
        "a restore without the Codex scope must not run the same-surface check"
    );
    FAIL_SURFACE_CHECK.set(false);
    Ok(())
}

#[cfg(feature = "test-failpoints")]
#[test]
fn same_surface_check_failure_keeps_snapshot_restore_and_recomputes_on_next_save() -> Result<()> {
    const P: &str = "project-s6-fail";
    const SNAP: &str = "snapshot-s6-fail";
    let db = fixture()?;
    create_project_through_writer(&db, P)?;
    create_named_entry(&db, P, "entry-s6-f1", "Lovar")?;
    create_named_entry(&db, P, "entry-s6-f2", "Lovar")?;
    snapshot_codex(&db, P, SNAP)?;
    rename_named_entry(&db, P, "entry-s6-f2", "Zuvemi")?;
    assert_eq!(surface_detail(&db, P, "Lovar")?.finding.state, "resolved");
    FAIL_SURFACE_CHECK.set(true);
    let no_op = restore_codex_snapshot(
        &db,
        P,
        SNAP,
        "s6-fail-restore",
        vec![crate::project_snapshots::RestoreScope::Codex],
    )?;
    assert!(!no_op, "the renamed entry comes back under its old name");
    assert!(
        !FAIL_SURFACE_CHECK.get(),
        "the check ran and consumed the failpoint"
    );
    let restored: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT COUNT(*) FROM codex_entries WHERE project_id = ?1 AND name = 'Lovar'",
            params![P],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(
        restored, 2,
        "the restore stays durable when the check fails"
    );
    assert_eq!(
        surface_detail(&db, P, "Lovar")?.finding.state,
        "resolved",
        "the finding stays stale until the next save"
    );
    create_named_entry(&db, P, "entry-s6-f3", "Solo")?;
    let recomputed = surface_detail(&db, P, "Lovar")?;
    assert_eq!(recomputed.finding.state, "active");
    assert_eq!(recomputed.history[0].change_kind, "recurred");
    Ok(())
}

// 読みの口（listing）。読むだけ・件数は読む時に数える・表記と照合の値は返さない。
const LISTING_NOW: i64 = 200;

fn health_rows_and_entries(conn: &Connection) -> Result<(i64, i64, i64, i64, i64, i64)> {
    Ok(conn.query_row(
        "SELECT (SELECT count(*) FROM narrative_structure_health_findings),
                (SELECT coalesce(max(version), 0) FROM narrative_structure_health_findings),
                (SELECT count(*) FROM narrative_structure_health_changes),
                (SELECT coalesce(max(version), 0) FROM narrative_structure_health_changes),
                (SELECT count(*) FROM codex_entries),
                (SELECT coalesce(sum(version), 0) FROM codex_entries)",
        [],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        },
    )?)
}

#[test]
fn listing_reads_leave_the_health_rows_and_the_entries_unchanged() -> Result<()> {
    let db = fixture()?;
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        confirm_finding(&tx, PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?;
        tx.commit()?;
        Ok(())
    })?;
    let id =
        SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?.finding_id(PROJECT);
    let before = db.with_conn(health_rows_and_entries)?;
    db.with_conn(|conn| {
        let list = super::listing::read_health_list(conn, PROJECT, 50, None, LISTING_NOW)?;
        assert_eq!(list.findings.len(), 1);
        assert!(super::listing::read_health_detail(conn, PROJECT, &id, LISTING_NOW)?.is_some());
        Ok(())
    })?;
    assert_eq!(db.with_conn(health_rows_and_entries)?, before);
    Ok(())
}

#[test]
fn listing_counts_unrecorded_duplicates_and_unreadable_rows_apart() -> Result<()> {
    let db = fixture()?;
    db.with_conn(|conn| {
        // The fixture's two "Zuvemi" entries share a surface that no check has recorded yet.
        let view = super::listing::read_health_list(conn, PROJECT, 50, None, LISTING_NOW)?;
        assert_eq!(
            (
                view.unchecked_entry_count,
                view.unrecorded_count,
                view.findings.len()
            ),
            (0, 1, 0)
        );
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, aliases, version)
             VALUES (?1, 'entry-broken', 'Broken', '[', 1)",
            [PROJECT],
        )?;
        let view = super::listing::read_health_list(conn, PROJECT, 50, None, LISTING_NOW)?;
        assert_eq!((view.unchecked_entry_count, view.unrecorded_count), (1, 1));
        let tx = conn.unchecked_transaction()?;
        confirm_finding(&tx, PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?;
        tx.commit()?;
        let view = super::listing::read_health_list(conn, PROJECT, 50, None, LISTING_NOW)?;
        assert_eq!(
            (
                view.unchecked_entry_count,
                view.unrecorded_count,
                view.findings.len()
            ),
            (1, 0, 1)
        );
        Ok(())
    })
}

#[test]
fn listing_pages_by_finding_id_with_disposition_and_related_ids() -> Result<()> {
    let db = fixture()?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, version)
             VALUES (?1, 'entry-mivo-a', 'Mivo', 1), (?1, 'entry-mivo-b', 'Mivo', 1)",
            [PROJECT],
        )?;
        let tx = conn.unchecked_transaction()?;
        confirm_finding(&tx, PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?;
        confirm_finding(&tx, PROJECT, HealthSubject::AmbiguousIdentity("Mivo"))?;
        tx.commit()?;
        let first = super::listing::read_health_list(conn, PROJECT, 1, None, LISTING_NOW)?;
        assert_eq!(first.findings.len(), 1);
        let cursor = first.next_cursor.expect("a second page");
        let second =
            super::listing::read_health_list(conn, PROJECT, 1, Some(&cursor), LISTING_NOW)?;
        assert_eq!(second.findings.len(), 1);
        assert_eq!(second.next_cursor, None);
        let shown = || first.findings.iter().chain(second.findings.iter());
        let mut related: Vec<Vec<String>> = shown()
            .map(|finding| finding.related_entry_ids.clone())
            .collect();
        related.sort();
        assert_eq!(
            related,
            vec![
                vec!["entry-fravi".to_string(), "entry-jiku".to_string()],
                vec!["entry-mivo-a".to_string(), "entry-mivo-b".to_string()],
            ]
        );
        assert!(shown().all(|finding| finding.disposition.as_deref() == Some("confirmed")));
        Ok(())
    })
}

#[test]
fn listing_detail_returns_history_related_ids_and_none_for_an_absent_finding() -> Result<()> {
    let db = fixture()?;
    let id =
        SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?.finding_id(PROJECT);
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        confirm_finding(&tx, PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?;
        tx.commit()?;
        let detail = super::listing::read_health_detail(conn, PROJECT, &id, LISTING_NOW)?
            .expect("the finding exists");
        assert_eq!(
            detail.finding.related_entry_ids,
            vec!["entry-fravi".to_string(), "entry-jiku".to_string()]
        );
        assert_eq!(detail.finding.disposition.as_deref(), Some("confirmed"));
        assert!(!detail.history.is_empty());
        assert!(
            super::listing::read_health_detail(conn, PROJECT, &[0; 32], LISTING_NOW)?.is_none()
        );
        assert_eq!(super::listing::parse_finding_id(&hex::encode(id)), Some(id));
        assert_eq!(super::listing::parse_finding_id("not-hex"), None);
        Ok(())
    })
}

#[test]
fn listing_reads_an_expired_snooze_as_no_decision_and_returns_no_surface_text() -> Result<()> {
    let db = fixture()?;
    let id =
        SubjectKey::new(PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?.finding_id(PROJECT);
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        confirm_finding(&tx, PROJECT, HealthSubject::AmbiguousIdentity("Zuvemi"))?;
        tx.commit()?;
        conn.execute(
            "UPDATE narrative_structure_health_findings
                SET disposition = 'snoozed', snoozed_until_ms = 5000
              WHERE project_id = ?1 AND finding_id = ?2",
            params![PROJECT, &id],
        )?;
        let during = super::listing::read_health_list(conn, PROJECT, 50, None, 1000)?;
        assert_eq!(during.findings[0].disposition.as_deref(), Some("snoozed"));
        let after = super::listing::read_health_list(conn, PROJECT, 50, None, 6000)?;
        assert_eq!(after.findings[0].disposition, None);
        assert_eq!(after.findings[0].snoozed_until_ms, Some(5000));
        assert!(!serde_json::to_string(&after)?
            .to_lowercase()
            .contains("zuvemi"));
        assert!(!format!("{after:?}").to_lowercase().contains("zuvemi"));
        Ok(())
    })
}

#[test]
fn listing_rejects_limits_outside_one_to_two_hundred() -> Result<()> {
    let db = fixture()?;
    db.with_conn(|conn| {
        for limit in [0_u32, 201] {
            assert!(matches!(
                super::listing::read_health_list(conn, PROJECT, limit, None, LISTING_NOW),
                Err(HealthStorageError::InvalidLimit)
            ));
        }
        assert!(super::listing::read_health_list(conn, PROJECT, 200, None, LISTING_NOW).is_ok());
        Ok(())
    })
}

#[test]
fn listing_keeps_another_project_out_of_this_project_views() -> Result<()> {
    let db = fixture()?;
    db.with_conn(|conn| {
        // The other project gets its own duplicated surface, a finding and an unreadable row.
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, version)
             VALUES (?1, 'entry-fexo-b', 'Zuvemi', 1)",
            [OTHER_PROJECT],
        )?;
        conn.execute(
            "INSERT INTO codex_entries (project_id, id, name, aliases, version)
             VALUES (?1, 'entry-fexo-broken', 'Broken', '[', 1)",
            [OTHER_PROJECT],
        )?;
        let tx = conn.unchecked_transaction()?;
        let own = record_health_change_in_tx(
            &tx,
            PROJECT,
            HealthSubject::AmbiguousIdentity("Zuvemi"),
            present(A),
            100,
        )?;
        let other = record_health_change_in_tx(
            &tx,
            OTHER_PROJECT,
            HealthSubject::AmbiguousIdentity("Zuvemi"),
            present(A),
            100,
        )?;
        tx.commit()?;
        let view = super::listing::read_health_list(conn, PROJECT, 50, None, LISTING_NOW)?;
        assert_eq!(view.findings.len(), 1);
        assert_eq!(view.findings[0].finding_id, own);
        assert_eq!(
            view.findings[0].related_entry_ids,
            vec!["entry-fravi".to_string(), "entry-jiku".to_string()]
        );
        assert_eq!((view.unchecked_entry_count, view.unrecorded_count), (0, 0));
        assert!(view.related_complete);
        assert!(super::listing::read_health_detail(conn, PROJECT, &other, LISTING_NOW)?.is_none());
        let other_view =
            super::listing::read_health_list(conn, OTHER_PROJECT, 50, None, LISTING_NOW)?;
        assert_eq!(other_view.findings.len(), 1);
        assert_eq!(other_view.findings[0].finding_id, other);
        assert_eq!(
            other_view.findings[0].related_entry_ids,
            vec!["entry-fexo".to_string(), "entry-fexo-b".to_string()]
        );
        assert_eq!(other_view.unchecked_entry_count, 1);
        assert!(!other_view.related_complete);
        Ok(())
    })
}

#[test]
fn parse_finding_id_accepts_only_the_canonical_lowercase_form() {
    let id = [0xab_u8; 32];
    let canonical = hex::encode(id);
    assert_eq!(super::listing::parse_finding_id(&canonical), Some(id));
    let rejected = [
        canonical.to_uppercase(),
        format!(" {canonical}"),
        format!("{canonical} "),
        format!("0x{canonical}"),
        canonical[..63].to_string(),
        canonical[..62].to_string(),
        format!("{canonical}0"),
        format!("{canonical}00"),
        format!("é{}", &canonical[..62]),
        format!("０{}", &canonical[..61]),
        String::new(),
    ];
    for text in &rejected {
        assert_eq!(super::listing::parse_finding_id(text), None, "{text:?}");
    }
}

#[test]
fn listing_marks_related_entries_incomplete_while_an_unreadable_row_holds_the_check() -> Result<()>
{
    let db = fixture()?;
    let id = db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let id = record_health_change_in_tx(
            &tx,
            PROJECT,
            HealthSubject::AmbiguousIdentity("Zuvemi"),
            present(A),
            100,
        )?;
        tx.commit()?;
        Ok(id)
    })?;
    db.with_conn(|conn| {
        let complete = super::listing::read_health_list(conn, PROJECT, 50, None, LISTING_NOW)?;
        assert!(complete.related_complete);
        // An unreadable row takes one of the two Zuvemi entries out of the readable scan.
        conn.execute(
            "UPDATE codex_entries SET aliases = '[' WHERE project_id = ?1 AND id = 'entry-jiku'",
            [PROJECT],
        )?;
        let view = super::listing::read_health_list(conn, PROJECT, 50, None, LISTING_NOW)?;
        assert_eq!(view.unchecked_entry_count, 1);
        assert!(!view.related_complete);
        assert_eq!(view.findings.len(), 1);
        assert!(view.findings[0].related_entry_ids.is_empty());
        assert_eq!(view.unrecorded_count, 0);
        let detail = super::listing::read_health_detail(conn, PROJECT, &id, LISTING_NOW)?
            .expect("the finding exists");
        assert!(!detail.related_complete);
        Ok(())
    })
}

// --- Author decisions through the write entry (decision.rs) -----------------------------------

fn record_present_generic(db: &Database) -> Result<(FindingId, i64)> {
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
        tx.commit()?;
        let version = detail(conn, &id, 100)?.finding.version;
        Ok((id, version))
    })
}

fn decide_payload(
    project_id: &str,
    id: &FindingId,
    version: i64,
    lineage: &str,
    decision: &str,
    until_ms: Option<i64>,
) -> StructureHealthDecidePayload {
    StructureHealthDecidePayload {
        project_id: project_id.to_string(),
        finding_id: hex::encode(id),
        expected_version: version,
        expected_lineage: lineage.to_string(),
        decision: decision.to_string(),
        until_ms,
    }
}

fn decide_through_entry(
    db: &Database,
    payload: StructureHealthDecidePayload,
    now_ms: i64,
) -> Result<std::result::Result<DecideView, DecideError>> {
    db.with_conn_mut(|conn| Ok(decide_health_finding(conn, payload, now_ms)))
}

fn lineage_of(db: &Database) -> Result<String> {
    db.with_conn(|conn| Ok(read_db_clock(conn)?.lineage))
}

#[test]
fn decide_applies_each_decision_and_moves_the_version_once_per_change() -> Result<()> {
    let db = fixture()?;
    let (id, first_version) = record_present_generic(&db)?;
    let lineage = lineage_of(&db)?;
    let history_before = db.with_conn(|conn| Ok(detail(conn, &id, 200)?.history.len()))?;
    let mut version = first_version;
    for (decision, until) in [
        ("snooze", Some(1_000)),
        ("confirm", None),
        ("dismiss", None),
        ("reopen", None),
    ] {
        let payload = decide_payload(PROJECT, &id, version, &lineage, decision, until);
        assert_eq!(
            decide_through_entry(&db, payload, 200)??,
            DecideView::Applied {
                version: version + 1
            },
            "{decision}"
        );
        version += 1;
        let stored = db.with_conn(|conn| Ok(detail(conn, &id, 200)?.finding.version))?;
        assert_eq!(stored, version, "{decision}");
    }
    // A decision is recorded as the current state and version only: no history row is added.
    let history_after = db.with_conn(|conn| Ok(detail(conn, &id, 200)?.history.len()))?;
    assert_eq!(history_after, history_before);
    Ok(())
}

#[test]
fn decide_the_current_decision_on_the_current_version_is_unchanged() -> Result<()> {
    let db = fixture()?;
    let (id, version) = record_present_generic(&db)?;
    let lineage = lineage_of(&db)?;
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &lineage, "confirm", None),
            200
        )??,
        DecideView::Applied {
            version: version + 1
        }
    );
    let before = db.with_conn(counters)?;
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version + 1, &lineage, "confirm", None),
            200
        )??,
        DecideView::Unchanged
    );
    assert_eq!(db.with_conn(counters)?, before, "unchanged writes nothing");
    let stored = db.with_conn(|conn| Ok(detail(conn, &id, 200)?.finding.version))?;
    assert_eq!(stored, version + 1);
    Ok(())
}

#[test]
fn decide_the_same_snooze_again_is_unchanged_and_a_new_deadline_applies() -> Result<()> {
    let db = fixture()?;
    let (id, version) = record_present_generic(&db)?;
    let lineage = lineage_of(&db)?;
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &lineage, "snooze", Some(1_000)),
            200
        )??,
        DecideView::Applied {
            version: version + 1
        }
    );
    let before = db.with_conn(counters)?;
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version + 1, &lineage, "snooze", Some(1_000)),
            200
        )??,
        DecideView::Unchanged
    );
    assert_eq!(db.with_conn(counters)?, before, "unchanged writes nothing");
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version + 1, &lineage, "snooze", Some(2_000)),
            200
        )??,
        DecideView::Applied {
            version: version + 2
        }
    );
    Ok(())
}

#[test]
fn decide_repeated_on_the_old_version_is_stale_even_for_the_same_decision() -> Result<()> {
    let db = fixture()?;
    let (id, version) = record_present_generic(&db)?;
    let lineage = lineage_of(&db)?;
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &lineage, "confirm", None),
            200
        )??,
        DecideView::Applied {
            version: version + 1
        }
    );
    let before = db.with_conn(counters)?;
    // The same request again, and a different decision, both name the version that has moved.
    for decision in ["confirm", "dismiss"] {
        assert_eq!(
            decide_through_entry(
                &db,
                decide_payload(PROJECT, &id, version, &lineage, decision, None),
                200
            )??,
            DecideView::Stale,
            "{decision}"
        );
    }
    assert_eq!(db.with_conn(counters)?, before, "stale writes nothing");
    Ok(())
}

#[test]
fn decide_refuses_another_project_and_a_rotated_lineage_without_writing() -> Result<()> {
    let db = fixture()?;
    let (id, version) = record_present_generic(&db)?;
    let lineage = lineage_of(&db)?;
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(OTHER_PROJECT, &id, version, &lineage, "confirm", None),
            200
        )??,
        DecideView::Stale
    );
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, "different-lineage", "confirm", None),
            200
        )??,
        DecideView::Stale
    );
    let rotated = db.with_conn(rotate_db_lineage)?;
    assert_ne!(rotated, lineage);
    let before = db.with_conn(counters)?;
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &lineage, "confirm", None),
            200
        )??,
        DecideView::Stale,
        "the old lineage is stale after rotation"
    );
    assert_eq!(db.with_conn(counters)?, before);
    let stored = db.with_conn(|conn| Ok(detail(conn, &id, 200)?.finding))?;
    assert_eq!(stored.version, version);
    assert_eq!(stored.disposition, None);
    Ok(())
}

#[test]
fn decide_rejects_a_snooze_that_is_not_after_the_callers_clock_without_writing() -> Result<()> {
    let db = fixture()?;
    let (id, version) = record_present_generic(&db)?;
    let lineage = lineage_of(&db)?;
    let before = db.with_conn(counters)?;
    for until in [100, 99, 1] {
        let outcome = decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &lineage, "snooze", Some(until)),
            100,
        )?;
        assert!(
            matches!(
                outcome,
                Err(DecideError::Storage(HealthStorageError::InvalidDeadline))
            ),
            "until {until} is not after the clock"
        );
    }
    assert_eq!(db.with_conn(counters)?, before);
    Ok(())
}

#[test]
fn decide_checks_the_payload_before_any_write() -> Result<()> {
    let db = fixture()?;
    let (id, version) = record_present_generic(&db)?;
    let lineage = lineage_of(&db)?;
    let hex_id = hex::encode(id);
    let before = db.with_conn(counters)?;
    let cases = [
        (
            "snooze without untilMs",
            decide_payload(PROJECT, &id, version, &lineage, "snooze", None),
        ),
        (
            "confirm with untilMs",
            decide_payload(PROJECT, &id, version, &lineage, "confirm", Some(1_000)),
        ),
        (
            "snooze with zero",
            decide_payload(PROJECT, &id, version, &lineage, "snooze", Some(0)),
        ),
        (
            "snooze past the safe range",
            decide_payload(
                PROJECT,
                &id,
                version,
                &lineage,
                "snooze",
                Some(MAX_SAFE_INTEGER + 1),
            ),
        ),
        (
            "unknown decision",
            decide_payload(PROJECT, &id, version, &lineage, "delete", None),
        ),
        (
            "negative version",
            decide_payload(PROJECT, &id, -1, &lineage, "confirm", None),
        ),
        (
            "version past the safe range",
            decide_payload(
                PROJECT,
                &id,
                MAX_SAFE_INTEGER + 1,
                &lineage,
                "confirm",
                None,
            ),
        ),
        (
            "uppercase finding id",
            StructureHealthDecidePayload {
                finding_id: hex_id.to_uppercase(),
                ..decide_payload(PROJECT, &id, version, &lineage, "confirm", None)
            },
        ),
        (
            "short finding id",
            StructureHealthDecidePayload {
                finding_id: hex_id[..63].to_string(),
                ..decide_payload(PROJECT, &id, version, &lineage, "confirm", None)
            },
        ),
        (
            "empty project id",
            decide_payload("", &id, version, &lineage, "confirm", None),
        ),
        (
            "empty lineage",
            decide_payload(PROJECT, &id, version, "", "confirm", None),
        ),
        (
            "oversized project id",
            decide_payload(&"p".repeat(257), &id, version, &lineage, "confirm", None),
        ),
    ];
    for (name, payload) in cases {
        let outcome = decide_through_entry(&db, payload, 200)?;
        assert!(
            matches!(outcome, Err(DecideError::InvalidPayload)),
            "{name}"
        );
    }
    assert_eq!(db.with_conn(counters)?, before, "no case writes");
    Ok(())
}

#[test]
fn decide_view_carries_only_the_outcome_and_the_version() -> Result<()> {
    assert_eq!(
        serde_json::to_value(DecideView::Applied { version: 5 })?,
        json!({"outcome": "applied", "version": 5})
    );
    assert_eq!(
        serde_json::to_value(DecideView::Unchanged)?,
        json!({"outcome": "unchanged"})
    );
    assert_eq!(
        serde_json::to_value(DecideView::Stale)?,
        json!({"outcome": "stale"})
    );
    Ok(())
}

#[test]
fn decide_reopen_of_an_expired_snooze_advances_the_version_and_nulls_snoozed_until_ms() -> Result<()>
{
    // The read view hides an expired snooze, but reopen clears its stored deadline and advances
    // the version.
    let db = fixture()?;
    let (id, version) = record_present_generic(&db)?;
    let lineage = lineage_of(&db)?;
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &lineage, "snooze", Some(150)),
            100
        )??,
        DecideView::Applied {
            version: version + 1
        }
    );
    let stored_deadline = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT snoozed_until_ms FROM narrative_structure_health_findings
             WHERE project_id = ?1 AND finding_id = ?2",
            params![PROJECT, id],
            |row| row.get::<_, Option<i64>>(0),
        )?)
    })?;
    assert_eq!(stored_deadline, Some(150));
    let shown = db.with_conn(|conn| Ok(detail(conn, &id, 200)?.finding.disposition))?;
    assert_eq!(shown, None, "the snooze has expired");
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version + 1, &lineage, "reopen", None),
            200
        )??,
        DecideView::Applied {
            version: version + 2
        }
    );
    let stored_deadline = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT snoozed_until_ms FROM narrative_structure_health_findings
             WHERE project_id = ?1 AND finding_id = ?2",
            params![PROJECT, id],
            |row| row.get::<_, Option<i64>>(0),
        )?)
    })?;
    assert_eq!(stored_deadline, None);
    Ok(())
}

#[test]
fn decide_payload_reads_camel_case_and_refuses_unknown_fields() -> Result<()> {
    let camel_case = json!({
        "projectId": PROJECT,
        "findingId": "a".repeat(64),
        "expectedVersion": 7,
        "expectedLineage": "lineage-a",
        "decision": "confirm"
    })
    .to_string();
    let payload: StructureHealthDecidePayload =
        serde_json::from_str::<StructureHealthDecidePayload>(&camel_case)?;
    assert_eq!(payload.project_id, PROJECT);
    assert_eq!(payload.finding_id, "a".repeat(64));
    assert_eq!(payload.expected_version, 7);
    assert_eq!(payload.expected_lineage, "lineage-a");
    assert_eq!(payload.decision, "confirm");
    assert_eq!(payload.until_ms, None);

    let with_deadline = json!({
        "projectId": PROJECT,
        "findingId": "a".repeat(64),
        "expectedVersion": 7,
        "expectedLineage": "lineage-a",
        "decision": "snooze",
        "untilMs": 150
    });
    let payload: StructureHealthDecidePayload =
        serde_json::from_str::<StructureHealthDecidePayload>(&with_deadline.to_string())?;
    assert_eq!(payload.until_ms, Some(150));

    for key in ["origin", "authorityRoute", "extra"] {
        let mut value: Value = serde_json::from_str(&camel_case)?;
        value[key] = json!("unexpected");
        assert!(serde_json::from_value::<StructureHealthDecidePayload>(value).is_err());
    }
    let mut snake_case: Value = serde_json::from_str(&camel_case)?;
    snake_case["project_id"] = snake_case["projectId"].clone();
    assert!(serde_json::from_value::<StructureHealthDecidePayload>(snake_case).is_err());

    let mut missing_lineage: Value = serde_json::from_str(&camel_case)?;
    let object = missing_lineage.as_object_mut().unwrap();
    assert!(object.remove("expectedLineage").is_some());
    assert!(serde_json::from_value::<StructureHealthDecidePayload>(missing_lineage).is_err());
    Ok(())
}

#[test]
fn decide_bounds_project_and_lineage_by_bytes_at_256() -> Result<()> {
    let db = fixture()?;
    let (id, version) = record_present_generic(&db)?;
    let lineage = lineage_of(&db)?;
    let before = db.with_conn(counters)?;

    assert!(matches!(
        decide_through_entry(
            &db,
            decide_payload(&"a".repeat(257), &id, version, &lineage, "confirm", None),
            200,
        )?,
        Err(DecideError::InvalidPayload)
    ));
    assert!(matches!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &"a".repeat(257), "confirm", None),
            200,
        )?,
        Err(DecideError::InvalidPayload)
    ));
    assert_eq!(db.with_conn(counters)?, before);

    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(&"a".repeat(256), &id, version, &lineage, "confirm", None),
            200,
        )??,
        DecideView::Stale
    );
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &"a".repeat(256), "confirm", None),
            200,
        )??,
        DecideView::Stale
    );
    let unicode_258 = "あ".repeat(86);
    assert!(matches!(
        decide_through_entry(
            &db,
            decide_payload(&unicode_258, &id, version, &lineage, "confirm", None),
            200,
        )?,
        Err(DecideError::InvalidPayload)
    ));
    let unicode_256 = format!("{}a", "あ".repeat(85));
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(&unicode_256, &id, version, &lineage, "confirm", None),
            200,
        )??,
        DecideView::Stale
    );
    assert!(matches!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &unicode_258, "confirm", None),
            200,
        )?,
        Err(DecideError::InvalidPayload)
    ));
    assert_eq!(
        decide_through_entry(
            &db,
            decide_payload(PROJECT, &id, version, &unicode_256, "confirm", None),
            200,
        )??,
        DecideView::Stale
    );
    Ok(())
}

#[test]
fn decide_takes_the_write_lock_up_front_so_a_busy_writer_is_not_read_as_stale() -> Result<()> {
    let path = std::env::temp_dir().join(format!(
        "grimodex-health-decide-busy-{}.sqlite",
        uuid::Uuid::new_v4()
    ));
    let run = || -> Result<Option<rusqlite::ErrorCode>> {
        let db = Database::new(&path)?;
        db.migrate()?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id) VALUES (?1), (?2)",
                [PROJECT, OTHER_PROJECT],
            )?;
            ensure_scope_registry_in_tx(conn, PROJECT, "2026-12-08T00:00:00.000Z")?;
            insert_entry(conn, PROJECT, ENTRY)?;
            insert_entry(conn, PROJECT, "entry-jiku")?;
            insert_relation(conn)?;
            Ok(())
        })?;
        let (id, version) = db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
            tx.commit()?;
            let version = detail(conn, &id, 100)?.finding.version;
            Ok((id, version))
        })?;
        let lineage = db.with_conn(|conn| Ok(read_db_clock(conn)?.lineage))?;
        let stale_lineage = format!("{lineage}-rotated");
        db.with_conn(|conn| {
            conn.busy_timeout(std::time::Duration::ZERO)?;
            Ok(())
        })?;

        let writer = Connection::open(&path)?;
        writer.execute_batch("BEGIN IMMEDIATE")?;
        let attempt = db.with_conn_mut(|conn| {
            Ok(decide_health_finding(
                conn,
                decide_payload(PROJECT, &id, version, &stale_lineage, "confirm", None),
                200,
            ))
        });
        let rollback = writer.execute_batch("ROLLBACK");
        rollback?;
        let decision = attempt?;
        match decision {
            Err(DecideError::Storage(HealthStorageError::Database(Some(code))))
                if matches!(
                    code,
                    rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                ) =>
            {
                Ok(Some(code))
            }
            Err(error) => anyhow::bail!("unexpected decision error: {error:?}"),
            Ok(DecideView::Stale) => Ok(None),
            Ok(view) => anyhow::bail!("unexpected decision view: {view:?}"),
        }
    };

    let result = run();
    for suffix in ["", "-wal", "-shm"] {
        let mut filename = path.as_os_str().to_os_string();
        filename.push(suffix);
        let file = std::path::PathBuf::from(filename);
        if file.exists() {
            std::fs::remove_file(file)?;
        }
    }
    let code = result?;
    assert!(
        matches!(
            code,
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
        ),
        "expected a busy or locked database error, got {code:?}"
    );
    Ok(())
}
