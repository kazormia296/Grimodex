//! Native-only verification of a saved quote, independent of Phase binding.

use grimodex_core::contract_string::is_contract_non_empty;
use rusqlite::{params, Connection, OptionalExtension};

use super::change_feed::try_scene_canonical_text;
use super::source_revision::{
    load_scene_storage_by_id, parse_leading_version, resolve_scene_body_by_id,
};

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

#[cfg(test)]
mod tests {
    use super::{check_phase_evidence, PhaseEvidence, PhaseEvidenceCheck::*};
    use crate::narrative_extraction::source_revision::{
        load_canonical_text_for_revalidation, resolve_scene_body_by_id, resolve_source_revision,
    };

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
            assert_eq!(check_phase_evidence(conn, "p", "s", evidence)?, InvalidInput);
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
                   VALUES ('s', 'p', 'scene', 0, '2026-01-01T00:00:00Z',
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
                   VALUES ('s', 'p', 'scene', 0, '{"type":"doc","content":[{"type":"paragraph","attrs":{"label":"属性値"}}]');"#,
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
                revision_token: "v0@2026-01-01T00:00:00Z",
            };
            assert!(check_phase_evidence(conn, "p", "s", evidence).is_err());
            Ok(())
        })
    }
}
