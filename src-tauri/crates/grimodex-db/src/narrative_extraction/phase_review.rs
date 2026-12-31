//! Independent Native checks for a saved quote and an existing Phase binding.

use std::collections::HashSet;

use grimodex_core::contract_string::is_contract_non_empty;
use rusqlite::{params, Connection, OptionalExtension};

use super::change_feed::try_scene_canonical_text;
use super::source_revision::{
    load_scene_storage_by_id, parse_leading_version, resolve_scene_body_by_id,
};

#[derive(Clone, Copy)]
pub(super) struct PhaseEvidence<'a> {
    pub scene_id: &'a str,
    pub quote: &'a str,
    pub revision_token: &'a str,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum PhaseEvidenceCheck {
    InvalidInput,
    ProjectMismatch,
    SceneMismatch,
    SceneMissing,
    VersionMismatch,
    CanonicalTextUnavailable,
    QuoteNotFound,
    QuoteAmbiguous,
    DuplicateEvidence,
    AllMatched,
    Matched {
        start_utf16: usize,
        end_utf16: usize,
    },
}

/// Each pair supplies the intended scene independently of the saved evidence.
#[allow(dead_code)] // Not wired into proposal review yet.
pub(super) fn check_phase_evidence_set(
    conn: &Connection,
    project_id: &str,
    items: &[(&str, PhaseEvidence<'_>)],
) -> anyhow::Result<PhaseEvidenceCheck> {
    use PhaseEvidenceCheck::*;

    if items.is_empty() {
        return Ok(InvalidInput);
    }
    let mut seen = HashSet::new();
    for &(expected_scene_id, evidence) in items {
        if !seen.insert((evidence.scene_id, evidence.quote)) {
            return Ok(DuplicateEvidence);
        }
        let check = check_phase_evidence(conn, project_id, expected_scene_id, evidence)?;
        if !matches!(check, Matched { .. }) {
            return Ok(check);
        }
    }
    Ok(AllMatched)
}

/// Read the version and canonical text in the same caller-owned snapshot.
pub(super) fn check_phase_evidence(
    conn: &Connection,
    project_id: &str,
    expected_scene_id: &str,
    evidence: PhaseEvidence<'_>,
) -> anyhow::Result<PhaseEvidenceCheck> {
    use PhaseEvidenceCheck::*;

    let PhaseEvidence {
        scene_id,
        quote,
        revision_token,
    } = evidence;
    if ![
        project_id,
        expected_scene_id,
        scene_id,
        quote,
        revision_token,
    ]
    .into_iter()
    .all(is_contract_non_empty)
    {
        return Ok(InvalidInput);
    }
    if parse_leading_version(revision_token).is_some_and(|version| version < 0) {
        return Ok(InvalidInput);
    }
    if scene_id != expected_scene_id {
        return Ok(SceneMismatch);
    }
    anyhow::ensure!(
        !conn.is_autocommit(),
        "phase evidence verification requires a caller-owned transaction"
    );
    let same_project: Option<bool> = conn
        .query_row(
            "SELECT project_id = ?2 FROM tree_nodes WHERE id = ?1 AND node_type = 'scene'",
            params![scene_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    match same_project {
        None => return Ok(SceneMissing),
        Some(false) => return Ok(ProjectMismatch),
        Some(true) => {}
    }
    if resolve_scene_body_by_id(conn, project_id, scene_id)?.revision_token != revision_token {
        return Ok(VersionMismatch);
    }

    let storage = load_scene_storage_by_id(conn, project_id, scene_id)?;
    let Some(text) = try_scene_canonical_text(&storage) else {
        return Ok(CanonicalTextUnavailable);
    };
    let Some(start) = text.find(quote) else {
        return Ok(QuoteNotFound);
    };
    // Unlike match_indices, comparing the first and last hits catches overlaps.
    if text.rfind(quote) != Some(start) {
        return Ok(QuoteAmbiguous);
    }
    let start_utf16 = text[..start].encode_utf16().count();
    Ok(Matched {
        start_utf16,
        end_utf16: start_utf16 + quote.encode_utf16().count(),
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ExistingPhaseCheck {
    InvalidInput,
    EntryNotInProject,
    PhaseMissing,
    EntryMismatch,
    VersionMismatch,
    AnchorMissing {
        version: u64,
    },
    AnchorUnavailable {
        version: u64,
    },
    Matched {
        version: u64,
        anchor_node_id: String,
    },
}

/// Check a BindExisting proposal in the caller's snapshot, not a manual Phase edit.
#[allow(dead_code)] // D3-04: not wired into proposal review yet.
pub(super) fn check_existing_phase(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    phase_id: &str,
    expected_version: u64,
) -> anyhow::Result<ExistingPhaseCheck> {
    use ExistingPhaseCheck::*;
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

    if ![project_id, entry_id, phase_id]
        .into_iter()
        .all(is_contract_non_empty)
        || expected_version > MAX_SAFE_INTEGER
    {
        return Ok(InvalidInput);
    }
    anyhow::ensure!(
        !conn.is_autocommit(),
        "existing phase verification requires a caller-owned transaction"
    );
    let project: Option<String> = conn
        .query_row(
            "SELECT project_id FROM codex_entries WHERE id = ?1",
            [entry_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(project) = project else {
        return Ok(EntryNotInProject);
    };
    anyhow::ensure!(is_contract_non_empty(&project), "invalid entry project ID");
    if project != project_id {
        return Ok(EntryNotInProject);
    }

    // Decode in review order: a stale binding must not inspect the anchor.
    let mut stmt = conn.prepare(
        "SELECT p.entry_id, p.version, p.anchor_node_id
         FROM codex_entry_phases AS p
         JOIN codex_entries AS e ON e.id = p.entry_id
         WHERE p.id = ?1 AND e.project_id = ?2",
    )?;
    let mut rows = stmt.query([phase_id, project_id])?;
    let Some(row) = rows.next()? else {
        return Ok(PhaseMissing);
    };
    let parent: String = row.get(0)?;
    anyhow::ensure!(is_contract_non_empty(&parent), "invalid phase entry ID");
    if parent != entry_id {
        return Ok(EntryMismatch);
    }
    let version = u64::try_from(row.get::<_, i64>(1)?)?;
    anyhow::ensure!(version <= MAX_SAFE_INTEGER, "invalid phase version");
    if version != expected_version {
        return Ok(VersionMismatch);
    }
    let Some(anchor_node_id) = row.get::<_, Option<String>>(2)? else {
        return Ok(AnchorMissing { version });
    };
    anyhow::ensure!(
        is_contract_non_empty(&anchor_node_id),
        "invalid phase anchor ID"
    );
    if !crate::domain_writes::is_live_scene(conn, project_id, &anchor_node_id)? {
        return Ok(AnchorUnavailable { version });
    }
    Ok(Matched {
        version,
        anchor_node_id,
    })
}

#[allow(dead_code)] // D3-12: the caller is intentionally not wired yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PhaseReconciliationStamp<'a> {
    pub project_id: &'a str,
    pub phase_id: &'a str,
    pub phase_version: i64,
    pub definition_versions: Vec<(&'a str, i64)>,
    pub catalog_revision_token: &'a str,
}

#[allow(dead_code)] // D3-12: the caller is intentionally not wired yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PhaseReconciliationStop {
    Phase,
    Definition,
    Catalog,
}

#[allow(dead_code)] // D3-12: the caller is intentionally not wired yet.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum PhaseReconciliationGuard<T> {
    Confirmed(T),
    Stopped(PhaseReconciliationStop),
}

/// Keep the caller's reconciliation result unchanged unless its read basis is stale.
#[allow(dead_code)] // D3-12: the caller is intentionally not wired yet.
pub(super) fn guard_phase_reconciliation<T>(
    conn: &Connection,
    result: T,
    stamp: &PhaseReconciliationStamp<'_>,
) -> anyhow::Result<PhaseReconciliationGuard<T>> {
    anyhow::ensure!(
        !conn.is_autocommit(),
        "phase reconciliation guard requires a caller-owned transaction"
    );
    let phase_version: Option<i64> = conn
        .query_row(
            "SELECT p.version FROM codex_entry_phases p
             JOIN codex_entries e ON e.id = p.entry_id
             WHERE p.id = ?1 AND e.project_id = ?2",
            params![stamp.phase_id, stamp.project_id],
            |row| row.get(0),
        )
        .optional()?;
    if phase_version != Some(stamp.phase_version) {
        return Ok(PhaseReconciliationGuard::Stopped(
            PhaseReconciliationStop::Phase,
        ));
    }
    for &(definition_id, expected_version) in &stamp.definition_versions {
        let version: Option<i64> = conn
            .query_row(
                "SELECT version FROM codex_detail_definitions
                 WHERE id = ?1 AND project_id = ?2",
                params![definition_id, stamp.project_id],
                |row| row.get(0),
            )
            .optional()?;
        if version != Some(expected_version) {
            return Ok(PhaseReconciliationGuard::Stopped(
                PhaseReconciliationStop::Definition,
            ));
        }
    }
    let catalog = super::source_revision::resolve_source_revision(
        conn,
        stamp.project_id,
        "",
        "codex-catalog",
        &format!("project:codex-catalog:{}", stamp.project_id),
    )?;
    if catalog.revision_token != stamp.catalog_revision_token {
        return Ok(PhaseReconciliationGuard::Stopped(
            PhaseReconciliationStop::Catalog,
        ));
    }
    Ok(PhaseReconciliationGuard::Confirmed(result))
}

#[cfg(test)]
mod reconcile_guard_tests {
    use super::{
        guard_phase_reconciliation, PhaseReconciliationGuard, PhaseReconciliationStamp,
        PhaseReconciliationStop,
    };
    use crate::narrative_extraction::source_revision::resolve_source_revision;

    #[test]
    fn distinguishes_phase_definition_and_catalog_changes() -> anyhow::Result<()> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id) VALUES ('p');
                 INSERT INTO codex_entries (id, project_id, type) VALUES ('e', 'p', 'character');
                 INSERT INTO codex_entry_phases (id, entry_id, version) VALUES ('phase', 'e', 2);
                 INSERT INTO codex_detail_definitions
                    (id, project_id, type_slug, name, field_type, version)
                 VALUES ('definition', 'p', 'character', 'Age', 'text', 3);",
            )?;
            Ok(())
        })?;
        let catalog = db.with_read_transaction(|conn| {
            Ok(
                resolve_source_revision(conn, "p", "", "codex-catalog", "project:codex-catalog:p")?
                    .revision_token,
            )
        })?;
        let stamp = PhaseReconciliationStamp {
            project_id: "p",
            phase_id: "phase",
            phase_version: 2,
            definition_versions: vec![("definition", 3)],
            catalog_revision_token: &catalog,
        };
        db.with_read_transaction(|conn| {
            assert_eq!(
                guard_phase_reconciliation(conn, "ready", &stamp)?,
                PhaseReconciliationGuard::Confirmed("ready")
            );
            Ok(())
        })?;
        for (sql, reason) in [
            (
                "UPDATE codex_entry_phases SET version = 4 WHERE id = 'phase'",
                PhaseReconciliationStop::Phase,
            ),
            (
                "UPDATE codex_detail_definitions SET version = 4 WHERE id = 'definition'",
                PhaseReconciliationStop::Definition,
            ),
            (
                "UPDATE codex_entries SET name = 'Changed' WHERE id = 'e'",
                PhaseReconciliationStop::Catalog,
            ),
        ] {
            db.with_conn(|conn| {
                conn.execute_batch(sql)?;
                Ok(())
            })?;
            db.with_read_transaction(|conn| {
                assert_eq!(
                    guard_phase_reconciliation(conn, "ready", &stamp)?,
                    PhaseReconciliationGuard::Stopped(reason)
                );
                Ok(())
            })?;
            db.with_conn(|conn| {
                conn.execute_batch("UPDATE codex_entry_phases SET version = 2 WHERE id = 'phase';
                                    UPDATE codex_detail_definitions SET version = 3 WHERE id = 'definition';
                                    UPDATE codex_entries SET name = '' WHERE id = 'e';")?;
                Ok(())
            })?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod existing_phase_tests {
    use super::{check_existing_phase, ExistingPhaseCheck::*};

    fn fixture() -> anyhow::Result<crate::Database> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id) VALUES ('p'), ('other');
                 INSERT INTO codex_entries (id, project_id) VALUES
                   ('e', 'p'), ('second', 'p'), ('foreign', 'other');
                 INSERT INTO tree_nodes (id, project_id, node_type, parent_id) VALUES
                   ('root', 'p', 'folder', NULL), ('s', 'p', 'scene', 'root');
                 INSERT INTO codex_entry_phases (id, entry_id, version, anchor_node_id) VALUES
                   ('initial', 'e', 0, 's'), ('later', 'e', 7, 's'), ('orphan', 'e', 3, NULL),
                   ('max', 'e', 9007199254740991, 's'),
                   ('foreign-phase', 'foreign', 1, NULL);",
            )?;
            Ok(())
        })?;
        Ok(db)
    }

    #[test]
    fn requires_a_transaction_and_valid_binding_values() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            assert!(check_existing_phase(conn, "p", "e", "initial", 0).is_err());
            Ok(())
        })?;
        db.with_read_transaction(|conn| {
            for (project, entry, phase, version) in [
                ("", "e", "initial", 0),
                ("p", "\u{feff}　", "initial", 0),
                ("p", "e", "", 0),
                ("p", "missing", "initial", 9_007_199_254_740_992),
            ] {
                assert_eq!(
                    check_existing_phase(conn, project, entry, phase, version)?,
                    InvalidInput
                );
            }
            Ok(())
        })
    }

    #[test]
    fn checks_entry_then_phase_then_exact_version_before_anchor() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_read_transaction(|conn| {
            let check =
                |entry, phase, version| check_existing_phase(conn, "p", entry, phase, version);
            assert_eq!(check("missing", "gone", 0)?, EntryNotInProject);
            assert_eq!(check("foreign", "initial", 0)?, EntryNotInProject);
            assert_eq!(check("e", "gone", 0)?, PhaseMissing);
            assert_eq!(check("second", "later", 0)?, EntryMismatch);
            assert_eq!(check("e", "later", 0)?, VersionMismatch);
            assert_eq!(check("e", "initial", 1)?, VersionMismatch);
            assert_eq!(check("e", "orphan", 0)?, VersionMismatch);
            assert_eq!(check("e", "orphan", 3)?, AnchorMissing { version: 3 });
            for (phase, version) in [("initial", 0), ("later", 7), ("max", 9_007_199_254_740_991)] {
                assert_eq!(
                    check("e", phase, version)?,
                    Matched {
                        version,
                        anchor_node_id: "s".into()
                    }
                );
            }
            Ok(())
        })
    }

    #[test]
    fn requires_a_live_scene_path_in_the_same_project() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO tree_nodes (id, project_id, node_type, parent_id, archived_at) VALUES
                   ('foreign', 'other', 'scene', NULL, NULL), ('note', 'p', 'note', NULL, NULL),
                   ('archived', 'p', 'scene', NULL, '2026-01-01'),
                   ('hidden', 'p', 'folder', NULL, '2026-01-01'),
                   ('nested', 'p', 'folder', 'hidden', NULL), ('child', 'p', 'scene', 'nested', NULL),
                   ('misplaced', 'p', 'scene', 'note', NULL);
                 INSERT INTO codex_entry_phases (id, entry_id, version, anchor_node_id)
                   SELECT id, 'e', 4, id FROM tree_nodes;
                 PRAGMA foreign_keys = OFF;
                 INSERT INTO codex_entry_phases (id, entry_id, version, anchor_node_id)
                   VALUES ('dangling', 'e', 4, 'gone');
                 PRAGMA foreign_keys = ON;",
            )?;
            Ok(())
        })?;
        db.with_read_transaction(|conn| {
            for phase in [
                "dangling",
                "foreign",
                "note",
                "archived",
                "child",
                "misplaced",
            ] {
                assert_eq!(
                    check_existing_phase(conn, "p", "e", phase, 0)?,
                    VersionMismatch
                );
                assert_eq!(
                    check_existing_phase(conn, "p", "e", phase, 4)?,
                    AnchorUnavailable { version: 4 },
                    "{phase}"
                );
            }
            Ok(())
        })
    }

    #[test]
    fn other_work_phases_are_absent_even_when_corrupt() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_entry_phases (id, entry_id, version, anchor_node_id) VALUES
                   ('foreign-broken', 'foreign', 'broken', 's');",
            )?;
            Ok(())
        })?;
        db.with_read_transaction(|conn| {
            let check =
                |entry, phase, version| check_existing_phase(conn, "p", entry, phase, version);
            assert_eq!(check("e", "foreign-phase", 0)?, PhaseMissing);
            assert_eq!(check("e", "foreign-phase", 1)?, PhaseMissing);
            assert_eq!(check("e", "foreign-broken", 2)?, PhaseMissing);
            Ok(())
        })
    }

    #[test]
    fn corrupt_storage_is_not_absence_or_a_conflict() -> anyhow::Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "PRAGMA foreign_keys = OFF;
                 INSERT INTO codex_entry_phases (id, entry_id, version, anchor_node_id) VALUES
                   ('text', 'e', 'broken', 's'), ('negative', 'e', -1, 's'),
                   ('unsafe', 'e', 9007199254740992, 's'), ('blob', 'e', 2, X'FF'),
                   ('blank', 'e', 2, ' ');
                 PRAGMA foreign_keys = ON;",
            )?;
            Ok(())
        })?;
        db.with_read_transaction(|conn| {
            for phase in ["text", "negative", "unsafe", "blob", "blank"] {
                assert!(
                    check_existing_phase(conn, "p", "e", phase, 2).is_err(),
                    "{phase}"
                );
            }
            assert_eq!(
                check_existing_phase(conn, "p", "e", "blob", 0)?,
                VersionMismatch
            );
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{
        check_phase_evidence, check_phase_evidence_set, PhaseEvidence, PhaseEvidenceCheck::*,
    };
    use crate::narrative_extraction::source_revision::{
        load_canonical_text_for_revalidation, resolve_scene_body_by_id, resolve_source_revision,
    };

    fn evidence_fixture() -> anyhow::Result<crate::Database> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"INSERT INTO projects (id, title) VALUES ('p', 'P'), ('other', 'Other');
                   INSERT INTO tree_nodes (id, project_id, node_type, version, content) VALUES
                   ('s', 'p', 'scene', 1, '{"type":"doc","content":[
                     {"type":"paragraph","content":[{"type":"text","text":"🌙一節"}]},
                     {"type":"paragraph","content":[{"type":"text","text":"あああ一節"}]}
                   ]}'),
                   ('another', 'p', 'scene', 1, '{"type":"doc","content":[
                     {"type":"paragraph","content":[{"type":"text","text":"🌙"}]}
                   ]}'),
                   ('zero', 'p', 'scene', 0, '{"type":"doc","content":[
                     {"type":"paragraph","content":[{"type":"text","text":"一節"}]}
                   ]}'),
                   ('second', 'p', 'scene', 1, '別の場面'),
                   ('foreign', 'other', 'scene', 1, '{"type":"doc","content":[
                     {"type":"paragraph","content":[{"type":"text","text":"別の場面"}]}
                   ]}'),
                   ('note', 'p', 'note', 1, '別の場面');"#,
            )?;
            Ok(())
        })?;
        Ok(db)
    }

    #[test]
    fn rejects_duplicate_evidence_by_scene_and_exact_quote() -> anyhow::Result<()> {
        let db = evidence_fixture()?;
        db.with_read_transaction(|conn| {
            let first = resolve_scene_body_by_id(conn, "p", "s")?;
            let other = resolve_scene_body_by_id(conn, "p", "another")?;
            let moon = PhaseEvidence {
                scene_id: "s",
                quote: "🌙",
                revision_token: &first.revision_token,
            };
            let across_blocks = PhaseEvidence {
                quote: "一節\nあ",
                ..moon
            };
            let other_moon = PhaseEvidence {
                scene_id: "another",
                quote: "🌙",
                revision_token: &other.revision_token,
            };
            let check =
                |items: &[(&str, PhaseEvidence<'_>)]| check_phase_evidence_set(conn, "p", items);
            assert_eq!(check(&[])?, InvalidInput);
            assert_eq!(
                check(&[("s", moon), ("s", across_blocks), ("another", other_moon)])?,
                AllMatched
            );
            assert_eq!(
                check(&[("s", moon), ("s", across_blocks), ("s", moon)])?,
                DuplicateEvidence
            );
            assert_eq!(check(&[("s", moon), ("s", other_moon)])?, SceneMismatch);
            let stale = PhaseEvidence {
                revision_token: &first.revision_token.replacen("v1@", "v2@", 1),
                ..across_blocks
            };
            assert_eq!(check(&[("s", moon), ("s", stale)])?, VersionMismatch);
            Ok(())
        })
    }

    #[test]
    fn checks_only_the_named_scenes_canonical_text_at_the_saved_version() -> anyhow::Result<()> {
        let db = evidence_fixture()?;
        db.with_read_transaction(|conn| {
            let revision = resolve_scene_body_by_id(conn, "p", "s")?;
            let token = revision.revision_token.as_str();
            let check = |target, scene_id, quote, revision_token: &str| {
                check_phase_evidence(
                    conn,
                    "p",
                    target,
                    PhaseEvidence {
                        scene_id,
                        quote,
                        revision_token,
                    },
                )
            };
            assert_eq!(
                check("foreign", "foreign", "別の場面", token)?,
                ProjectMismatch
            );
            assert_eq!(
                check("missing", "missing", "別の場面", token)?,
                SceneMissing
            );
            assert_eq!(check("note", "note", "別の場面", token)?, SceneMissing);
            assert_eq!(check("s", "second", "別の場面", token)?, SceneMismatch);
            let plain = resolve_scene_body_by_id(conn, "p", "second")?;
            assert_eq!(
                check("second", "second", "別の場面", &plain.revision_token)?,
                CanonicalTextUnavailable
            );
            assert_eq!(check("s", "s", "別の場面", token)?, QuoteNotFound);
            assert_eq!(check("s", "s", "paragraph", token)?, QuoteNotFound);
            assert_eq!(check("s", "s", " 🌙", token)?, QuoteNotFound);
            assert_eq!(check("s", "s", "一節", token)?, QuoteAmbiguous);
            assert_eq!(check("s", "s", "ああ", token)?, QuoteAmbiguous);
            assert_eq!(
                check("s", "s", "一節\nあ", &format!("{token} "))?,
                VersionMismatch
            );
            assert_eq!(
                check("s", "s", "一節\nあ", token)?,
                Matched {
                    start_utf16: 2,
                    end_utf16: 6
                }
            );
            assert_eq!(check("", "", "一節", token)?, InvalidInput);
            assert_eq!(check("s", "s", "", token)?, InvalidInput);
            assert_eq!(check("s", "s", "\u{feff}　", token)?, InvalidInput);
            assert_eq!(check("s", "s", "一節\nあ", "")?, InvalidInput);
            assert_eq!(check("s", "s", "一節\nあ", "\u{feff}　")?, InvalidInput);
            assert_eq!(check("s", "s", "一節\nあ", "v-1@old")?, InvalidInput);
            assert_eq!(check("s", "s", "一節\nあ", "v0@old")?, VersionMismatch);
            let zero = resolve_scene_body_by_id(conn, "p", "zero")?;
            assert!(zero.revision_token.starts_with("v0@"));
            assert_eq!(
                check("zero", "zero", "一節", &zero.revision_token)?,
                Matched {
                    start_utf16: 0,
                    end_utf16: 2
                }
            );
            Ok(())
        })
    }

    #[test]
    fn rejects_a_negative_version_even_when_the_saved_token_matches() -> anyhow::Result<()> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"INSERT INTO projects (id, title) VALUES ('p', 'P');
                   INSERT INTO tree_nodes (id, project_id, node_type, version, content)
                   VALUES ('s', 'p', 'scene', -1, '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"一節"}]}]}');"#,
            )?;
            Ok(())
        })?;
        db.with_read_transaction(|conn| {
            let revision = resolve_scene_body_by_id(conn, "p", "s")?;
            assert!(revision.revision_token.starts_with("v-1@"));
            let evidence = PhaseEvidence {
                scene_id: "s",
                quote: "一節",
                revision_token: &revision.revision_token,
            };
            assert_eq!(
                check_phase_evidence(conn, "p", "s", evidence)?,
                InvalidInput
            );
            Ok(())
        })
    }

    #[test]
    fn rejects_a_retained_quote_after_an_unversioned_rewrite() -> anyhow::Result<()> {
        let db = crate::test_support::current_schema_memory()?;
        let saved = db.with_conn(|conn| {
            conn.execute_batch(
                r#"INSERT INTO projects (id, title) VALUES ('p', 'P');
                   INSERT INTO tree_nodes (id, project_id, node_type, version, updated_at, content)
                   VALUES ('s', 'p', 'scene', 1, '2026-01-01T00:00:00Z',
                     '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"一節"}]}]}');"#,
            )?;
            resolve_source_revision(conn, "p", "", "scene-body", "project:scene:s")
        })?;
        let evidence = PhaseEvidence {
            scene_id: "s",
            quote: "一節",
            revision_token: &saved.revision_token,
        };
        db.with_conn(|conn| {
            conn.execute_batch(
                "UPDATE tree_nodes SET content = replace(content, '一節', '残った一節'),
                   updated_at = '2026-01-01T00:00:01Z' WHERE id = 's'",
            )?;
            Ok(())
        })?;
        db.with_read_transaction(|conn| {
            assert_eq!(
                check_phase_evidence(conn, "p", "s", evidence)?,
                VersionMismatch
            );
            Ok(())
        })
    }

    #[test]
    fn rejects_a_storage_only_quote_in_truncated_json() -> anyhow::Result<()> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"INSERT INTO projects (id, title) VALUES ('p', 'P');
                   INSERT INTO tree_nodes (id, project_id, node_type, version, content)
                   VALUES ('s', 'p', 'scene', 1, '{"type":"doc","content":[{"type":"paragraph","attrs":{"label":"属性値"}}]');"#,
            )?;
            Ok(())
        })?;
        db.with_read_transaction(|conn| {
            let revision = resolve_scene_body_by_id(conn, "p", "s")?;
            let fallback =
                load_canonical_text_for_revalidation(conn, "p", "scene-body", "project:scene:s")?;
            for quote in ["属性値", "label"] {
                assert!(fallback.contains(quote));
                let evidence = PhaseEvidence {
                    scene_id: "s",
                    quote,
                    revision_token: &revision.revision_token,
                };
                assert_eq!(
                    check_phase_evidence(conn, "p", "s", evidence)?,
                    CanonicalTextUnavailable
                );
            }
            Ok(())
        })
    }

    #[test]
    fn refuses_to_split_version_and_body_across_snapshots() -> anyhow::Result<()> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            let evidence = PhaseEvidence {
                scene_id: "s",
                quote: "一節",
                revision_token: "v1@2026-01-01T00:00:00Z",
            };
            assert!(check_phase_evidence(conn, "p", "s", evidence).is_err());
            Ok(())
        })
    }
}
