use super::*;
use crate::{read_db_clock, test_support::current_schema_memory, Database};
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
        conn.execute(
            "INSERT INTO identity_correction_rule_revisions
                (id, project_id, rule_id, revision_no, state, kind, scope_kind, surface_text,
                 entry_id, provenance_kind, actor_id, created_at, request_id)
             VALUES ('revision-kivi', ?1, 'rule-kivi', 1, 'active', 'must-link-surface', 'any',
                     'Kivuna', ?3, 'manual', 'actor-dofu', '2000-01-01', 'request-kivi'),
                    ('revision-zati', ?1, 'rule-zati', 1, 'active', 'must-link-surface', 'any',
                     'Zatimu', ?3, 'manual', 'actor-dofu', '2000-01-01', 'request-zati'),
                    ('revision-firi', ?2, 'rule-firi', 1, 'active', 'must-link-surface', 'any',
                     'Firinu', 'entry-fexo', 'manual', 'actor-dofu', '2000-01-01', 'request-firi')",
            params![PROJECT, OTHER_PROJECT, ENTRY],
        )?;
        Ok(())
    })?;
    Ok(db)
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
    fixture()?.with_conn(|conn| {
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
                HealthSubject::CorrectionConflict("rule-zati", "rule-kivi"),
                "correction-conflict",
                "correction-rule-pair",
                Some("rule-kivi"),
                Some("rule-zati"),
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
            assert_eq!(finding.version, 1);
            assert_eq!(
                current.history,
                vec![HealthHistoryItem {
                    version: 1,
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
                HealthSubject::CorrectionConflict("rule-kivi", "rule-zati"),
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
    fixture()?.with_conn(|conn| {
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
            (
                PROJECT,
                HealthSubject::CorrectionConflict("rule-kivi", "rule-firi"),
            ),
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
                HealthSubject::CorrectionConflict("rule-kivi", "rule-kivi"),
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
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                100,
                &lineage,
                HealthDecision::Confirm,
                101,
            )?,
            DecisionOutcome::Applied { version: 101 }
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
        assert_eq!(returned.finding.version, 103);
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
                103,
                &lineage,
                HealthDecision::Snooze(150),
                104,
            )?,
            DecisionOutcome::Applied { version: 104 }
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
        assert_eq!(recurred.finding.version, 106);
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
        assert_eq!(latest.finding.version, 116);
        assert_eq!(latest.finding.disposition, None);
        assert_eq!(
            latest
                .history
                .iter()
                .map(|change| change.version)
                .collect::<Vec<_>>(),
            (109..=116).rev().collect::<Vec<_>>()
        );
        let before = counters(&tx)?;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                101,
                &lineage,
                HealthDecision::Dismiss,
                130,
            )?,
            DecisionOutcome::Stale
        );
        assert_eq!(counters(&tx)?, before);
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn cleanup_cascades_history_and_keeps_surface_and_retired_rule_findings() -> Result<()> {
    fixture()?.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let lineage = read_db_clock(&tx)?.lineage;
        let id = record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 100)?;
        let relation = record_health_change_in_tx(
            &tx, PROJECT, HealthSubject::UnsupportedRelation("relation-voru"), present(A), 100,
        )?;
        let surface = record_health_change_in_tx(
            &tx, PROJECT, HealthSubject::AmbiguousIdentity("Zévumi"), present(A), 100,
        )?;
        let pair = record_health_change_in_tx(
            &tx, PROJECT, HealthSubject::CorrectionConflict("rule-kivi", "rule-zati"), present(A), 100,
        )?;
        let before = counters(&tx)?;
        assert_eq!(prune_missing_health_subjects_in_tx(&tx, PROJECT)?, 0);
        assert_eq!(counters(&tx)?, before);
        assert_eq!(apply_health_decision_in_tx(
            &tx, PROJECT, &id, 100, &lineage, HealthDecision::Dismiss, 101,
        )?, DecisionOutcome::Applied { version: 101 });

        tx.execute(
            "INSERT INTO identity_correction_rule_revisions
                (id, project_id, rule_id, revision_no, supersedes_revision_id, state, kind,
                 scope_kind, surface_text, entry_id, provenance_kind, actor_id, created_at, request_id)
             VALUES ('revision-retired', ?1, 'rule-kivi', 2, 'revision-kivi', 'retired',
                     'must-link-surface', 'any', 'Kivuna', ?2, 'manual', 'actor-dofu',
                     '2000-01-02', 'request-retired')",
            params![PROJECT, ENTRY],
        )?;
        crate::agent_writes::delete_codex_entry_cascade(&tx, PROJECT, ENTRY, None, None)?;
        assert_eq!(prune_missing_health_subjects_in_tx(&tx, OTHER_PROJECT)?, 0);
        assert_eq!(prune_missing_health_subjects_in_tx(&tx, PROJECT)?, 2);
        for removed in [id, relation] {
            assert!(read_health_finding(&tx, PROJECT, &removed, 200)?.is_none());
            let remaining: i64 = tx.query_row(
                "SELECT count(*) FROM narrative_structure_health_changes
                  WHERE project_id = ?1 AND finding_id = ?2",
                params![PROJECT, removed], |row| row.get(0),
            )?;
            assert_eq!(remaining, 0);
        }
        assert_eq!(detail(&tx, &pair, 200)?.finding.state, "active");
        assert_eq!(detail(&tx, &surface, 200)?.finding.state, "active");

        tx.execute(
            "DELETE FROM identity_correction_rule_revisions WHERE project_id = ?1 AND rule_id = 'rule-zati'",
            [PROJECT],
        )?;
        assert_eq!(prune_missing_health_subjects_in_tx(&tx, PROJECT)?, 1);
        assert!(read_health_finding(&tx, PROJECT, &pair, 200)?.is_none());
        insert_entry(&tx, PROJECT, ENTRY)?;
        assert_eq!(record_health_change_in_tx(&tx, PROJECT, generic(), present(A), 200)?, id);
        let reopened = detail(&tx, &id, 200)?;
        assert_eq!(reopened.finding.disposition, None);
        assert_eq!(reopened.finding.version, 200);
        assert_eq!(reopened.history.len(), 1);
        assert_eq!(reopened.history[0].change_kind, "opened");
        assert_eq!(apply_health_decision_in_tx(
            &tx, PROJECT, &id, 101, &lineage, HealthDecision::Confirm, 201,
        )?, DecisionOutcome::Stale);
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
        let decide = |version, decision, now| {
            apply_health_decision_in_tx(&tx, PROJECT, &id, version, &lineage, decision, now)
        };
        let before = counters(&tx)?;
        assert_eq!(
            apply_health_decision_in_tx(
                &tx,
                PROJECT,
                &id,
                100,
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
                100,
                &lineage,
                HealthDecision::Confirm,
                100,
            )?,
            DecisionOutcome::Stale
        );
        for until in [99, 100] {
            assert!(matches!(
                decide(100, HealthDecision::Snooze(until), 100),
                Err(HealthStorageError::InvalidDeadline)
            ));
        }
        assert_eq!(counters(&tx)?, before);

        assert_eq!(
            decide(100, HealthDecision::Snooze(120), 100)?,
            DecisionOutcome::Applied { version: 101 }
        );
        let before = counters(&tx)?;
        assert_eq!(
            decide(100, HealthDecision::Snooze(120), 100)?,
            DecisionOutcome::Stale
        );
        assert_eq!(
            decide(101, HealthDecision::Snooze(120), 100)?,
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
            (101, HealthDecision::Confirm, Some("confirmed")),
            (102, HealthDecision::Dismiss, Some("dismissed")),
            (103, HealthDecision::Reopen, None),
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
            decide(104, HealthDecision::Reopen, 121)?,
            DecisionOutcome::Unchanged
        );
        assert_eq!(counters(&tx)?, before);
        record_health_change_in_tx(&tx, PROJECT, generic(), HealthChange::Resolved, 122)?;
        let before = counters(&tx)?;
        assert_eq!(
            decide(105, HealthDecision::Confirm, 122)?,
            DecisionOutcome::Stale
        );
        assert_eq!(counters(&tx)?, before);
        tx.commit()?;
        Ok(())
    })
}

#[test]
fn transaction_is_required_and_failed_history_append_leaves_no_partial_change() -> Result<()> {
    fixture()?.with_conn(|conn| {
        assert!(matches!(record_health_change_in_tx(conn, PROJECT, generic(), present(A), 100),
                         Err(HealthStorageError::TransactionRequired)));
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
