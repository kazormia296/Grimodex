//! Native-only verification of a saved quote, independent of Phase binding.

use grimodex_core::contract_string::is_contract_non_empty;
use rusqlite::{params, Connection, OptionalExtension};

use super::source_revision::load_scene_canonical_text_by_id;

pub(super) struct PhaseEvidence<'a> {
    pub scene_id: &'a str,
    pub quote: &'a str,
    pub version: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum PhaseEvidenceCheck {
    InvalidInput,
    ProjectMismatch,
    SceneMismatch,
    SceneMissing,
    VersionMismatch,
    QuoteNotFound,
    QuoteAmbiguous,
    Matched {
        start_utf16: usize,
        end_utf16: usize,
    },
}

/// The caller supplies the intended scene independently of the saved evidence.
/// Read the version and canonical text in the same caller-owned snapshot.
#[allow(dead_code)] // D3-03: not wired into proposal review yet.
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
        version,
    } = evidence;
    if version < 0
        || ![project_id, expected_scene_id, scene_id, quote]
            .into_iter()
            .all(is_contract_non_empty)
    {
        return Ok(InvalidInput);
    }
    if scene_id != expected_scene_id {
        return Ok(SceneMismatch);
    }
    anyhow::ensure!(
        !conn.is_autocommit(),
        "phase evidence verification requires a caller-owned transaction"
    );
    let scene: Option<(bool, bool)> = conn
        .query_row(
            "SELECT project_id = ?2, version = ?3
               FROM tree_nodes WHERE id = ?1 AND node_type = 'scene'",
            params![scene_id, project_id, version],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match scene {
        None => return Ok(SceneMissing),
        Some((false, _)) => return Ok(ProjectMismatch),
        Some((true, false)) => return Ok(VersionMismatch),
        Some((true, true)) => {}
    }

    let text = load_scene_canonical_text_by_id(conn, project_id, scene_id)?;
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

#[cfg(test)]
mod tests {
    use super::{check_phase_evidence, PhaseEvidence, PhaseEvidenceCheck::*};

    #[test]
    fn checks_only_the_named_scenes_canonical_text_at_the_saved_version() -> anyhow::Result<()> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"INSERT INTO projects (id, title) VALUES ('p', 'P'), ('other', 'Other');
                   INSERT INTO tree_nodes (id, project_id, node_type, version, content) VALUES
                   ('s', 'p', 'scene', 0, '{"type":"doc","content":[
                     {"type":"paragraph","content":[{"type":"text","text":"🌙一節"}]},
                     {"type":"paragraph","content":[{"type":"text","text":"あああ一節"}]}
                   ]}'),
                   ('second', 'p', 'scene', 0, '別の場面'),
                   ('foreign', 'other', 'scene', 0, '別の場面'),
                   ('note', 'p', 'note', 0, '別の場面');"#,
            )?;
            Ok(())
        })?;
        db.with_read_transaction(|conn| {
            let check = |target, scene_id, quote, version| {
                check_phase_evidence(
                    conn,
                    "p",
                    target,
                    PhaseEvidence {
                        scene_id,
                        quote,
                        version,
                    },
                )
            };
            assert_eq!(check("foreign", "foreign", "別の場面", 0)?, ProjectMismatch);
            assert_eq!(check("missing", "missing", "別の場面", 0)?, SceneMissing);
            assert_eq!(check("note", "note", "別の場面", 0)?, SceneMissing);
            assert_eq!(check("s", "second", "別の場面", 0)?, SceneMismatch);
            assert_eq!(check("s", "s", "別の場面", 0)?, QuoteNotFound);
            assert_eq!(check("s", "s", "paragraph", 0)?, QuoteNotFound);
            assert_eq!(check("s", "s", " 🌙", 0)?, QuoteNotFound);
            assert_eq!(check("s", "s", "一節", 0)?, QuoteAmbiguous);
            assert_eq!(check("s", "s", "ああ", 0)?, QuoteAmbiguous);
            assert_eq!(check("s", "s", "一節\nあ", 1)?, VersionMismatch);
            assert_eq!(
                check("s", "s", "一節\nあ", 0)?,
                Matched {
                    start_utf16: 2,
                    end_utf16: 6
                }
            );
            assert_eq!(check("", "", "一節", 0)?, InvalidInput);
            assert_eq!(check("s", "s", "", 0)?, InvalidInput);
            assert_eq!(check("s", "s", "\u{feff}　", 0)?, InvalidInput);
            assert_eq!(check("s", "s", "一節\nあ", -1)?, InvalidInput);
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
                version: 0,
            };
            assert!(check_phase_evidence(conn, "p", "s", evidence).is_err());
            Ok(())
        })
    }
}
