use super::*;
use crate::{
    agent_writes::RendererCanonicalWriteContext,
    identity_correction::{
        create_rule_revision, retire_rule_revision, supersede_rule_revision,
        RetireRuleRevisionPayload, RuleRevisionFields, RuleRevisionPayload,
        RuleRevisionWriteContext,
    },
    narrative_extraction::change_feed::NarrativeChangeOrigin,
    read_db_clock,
    test_support::current_schema_memory,
    write_clock::rotate_db_lineage,
    Database,
};
use anyhow::Result;

const PROJECT: &str = "project-zuno";
const OTHER_PROJECT: &str = "project-kefa";
const ENTRY: &str = "entry-fravi";
const A: &[&str] = &["fact-velu", "fact-nepa"];
const B: &[&str] = &["fact-tizu"];

fn insert_entry(conn: &Connection, project_id: &str, entry_id: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO codex_entries (project_id, id, name) VALUES (?1, ?2, 'Zuvemi')",
        params![project_id, entry_id],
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
        insert_entry(conn, PROJECT, ENTRY)?;
        insert_entry(conn, PROJECT, "entry-jiku")?;
        insert_entry(conn, OTHER_PROJECT, "entry-fexo")?;
        conn.execute(
            "INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id)
             VALUES ('relation-voru', ?1, ?2, 'entry-jiku')",
            params![PROJECT, ENTRY],
        )?;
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
        reason_code: "reason-tavo",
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
            crate::agent_writes::delete_codex_entry_cascade(&tx, PROJECT, ENTRY, None, None)?;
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
                // The detector must close the finding when deletion is committed.
                assert_eq!(restored, original);
                assert_eq!(counters(&tx)?, before);
            }
            tx.commit()?;
            Ok(())
        })?;
    }
    Ok(())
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
