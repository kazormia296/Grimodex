use super::{read_feed_head_state, FeedHeadState, FeedTarget};
use crate::authorship_fields::{read_projected_field, FieldState, ProjectedField};
use rusqlite::{Connection, OptionalExtension};

/// （元の保存値、投影済みの値）。
type Values<'a> = (&'a str, &'a str);

pub(super) enum ExclusionReason {
    ChainBroken,
    UnsupportedNode,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum SummarySkip {
    NullValue,
}

pub(super) enum Decision<'a> {
    Excluded(ExclusionReason),
    Unchanged(Option<SummarySkip>),
    Ready(FeedTarget, EntryWrite<'a>, Option<SummarySkip>),
}

pub(super) struct EntryWrite<'a> {
    entry_id: &'a str,
    content: Option<Values<'a>>,
    summary: Option<Values<'a>>,
}

/// 概要の NULL はその欄だけを飛ばし（null_value）、内容は通常どおり判定する。
/// 内容の NULL、保存値の不一致、行の欠落・別作品は Err とし、呼び手が取引を捨てる。
/// 更新時は項目の鎖を一度だけ確認する。鎖の不一致（broken_chain）と非対応ノード
/// （unsupported_node）は項目ごと対象外とし、欄の飛ばしとは重ねて数えない。
pub(super) fn prepare<'a>(
    conn: &Connection,
    project_id: &str,
    entry_id: &'a str,
    content: Values<'a>,
    summary: Values<'a>,
) -> anyhow::Result<Decision<'a>> {
    let mut write = EntryWrite {
        entry_id,
        content: None,
        summary: None,
    };
    let mut target = None;
    let mut skipped_summary = None;
    for (field, path, (expected, next), slot) in [
        (
            ProjectedField::CodexEntryContent { entry_id },
            "/content",
            content,
            &mut write.content,
        ),
        (
            ProjectedField::CodexEntrySummary { entry_id },
            "/summary",
            summary,
            &mut write.summary,
        ),
    ] {
        if matches!(field, ProjectedField::CodexEntrySummary { .. }) {
            let is_null = conn
                .query_row(
                    "SELECT summary IS NULL FROM codex_entries WHERE id = ?1 AND project_id = ?2",
                    [entry_id, project_id],
                    |row| row.get::<_, bool>(0),
                )
                .optional()?;
            if is_null == Some(true) {
                skipped_summary = Some(SummarySkip::NullValue);
                continue;
            }
        }
        match read_projected_field(conn, project_id, &field, expected, next)? {
            FieldState::Ready { object_key } => {
                *slot = Some((expected, next));
                let entry = target.get_or_insert_with(|| FeedTarget {
                    object_key,
                    change_kind: "metadata",
                    changed_paths: Vec::new(),
                });
                entry.changed_paths.push(path.to_owned());
            }
            FieldState::AlreadyApplied { .. } => continue,
            // 現在の Codex の欄では到達しない。
            FieldState::UnsupportedNode => {
                return Ok(Decision::Excluded(ExclusionReason::UnsupportedNode));
            }
            FieldState::Changed | FieldState::NotInProject => {
                anyhow::bail!("cannot project codex entry field {path}");
            }
        }
    }
    let Some(target) = target else {
        return Ok(Decision::Unchanged(skipped_summary));
    };
    match read_feed_head_state(conn, project_id, &target.object_key)? {
        FeedHeadState::Broken => Ok(Decision::Excluded(ExclusionReason::ChainBroken)),
        FeedHeadState::Absent | FeedHeadState::Continuous => {
            Ok(Decision::Ready(target, write, skipped_summary))
        }
    }
}

impl EntryWrite<'_> {
    /// 確認と同じ取引で書く。Err の時は呼び手が取引を捨てる。
    pub(super) fn write(self, conn: &Connection) -> anyhow::Result<()> {
        anyhow::ensure!(
            !conn.is_autocommit(),
            "codex projection requires a transaction"
        );
        if let Some((expected, next)) = self.content {
            let rows = conn.execute(
                "UPDATE codex_entries SET content = ?1 WHERE id = ?2 AND content = ?3",
                [next, self.entry_id, expected],
            )?;
            anyhow::ensure!(rows == 1, "codex entry content changed before projection");
        }
        if let Some((expected, next)) = self.summary {
            let rows = conn.execute(
                "UPDATE codex_entries SET summary = ?1 WHERE id = ?2 AND summary = ?3",
                [next, self.entry_id, expected],
            )?;
            anyhow::ensure!(rows == 1, "codex entry summary changed before projection");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_writes::{agent_codex_create_impl, agent_codex_update_impl};
    use crate::authorship_feed::{write_and_append_feed_updates_in_tx, FeedAudit};
    use crate::canonical_feed_snapshots::canonical_codex_entry_snapshot;
    use crate::narrative_extraction::change_feed::narrative_snapshot_digest;
    use crate::Database;
    use anyhow::Result;
    use serde_json::json;

    const PROJECT: &str = "p";
    const ENTRY: &str = "e";
    const BOTH: &[&str] = &["/content", "/summary"];
    const BODY: &str =
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a"}]}]}"#;
    const MARKED: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;
    const SUMMARY: &str =
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"s"}]}]}"#;

    fn fixture() -> Result<Database> {
        fixture_with_summary(Some("s"))
    }

    fn fixture_with_summary(summary: Option<&str>) -> Result<Database> {
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES (?1, 'Test')",
                [PROJECT],
            )?;
            if summary.is_none() {
                // 作成の記録を取る前に NULL にし、鎖の先頭と保存値を一致させる。
                conn.execute_batch(
                    "CREATE TEMP TRIGGER legacy_summary AFTER INSERT ON codex_entries
                     BEGIN UPDATE codex_entries SET summary = NULL WHERE id = NEW.id; END;",
                )?;
            }
            crate::narrative_extraction::ensure_scope_registry_in_tx(conn, PROJECT, "fixture")
        })?;
        agent_codex_create_impl(
            &db,
            serde_json::from_value(json!({
                "requestId":"create", "entryId":ENTRY, "projectId":PROJECT, "sessionId":"test",
                "typeSlug":"character", "name":"A", "content":BODY, "summary":summary, "authorshipSpans":[]
            }))?,
        )?;
        db.with_conn(|conn| {
            if let Some(summary) = summary {
                // 作成時に文書化された概要を、平文を変えずに旧形式に戻す。
                conn.execute(
                    "UPDATE codex_entries SET summary = ?1 WHERE id = ?2",
                    [summary, ENTRY],
                )?;
            }
            assert_eq!(stored(conn)?.1.as_deref(), summary);
            Ok(())
        })?;
        Ok(db)
    }

    fn counts(conn: &Connection) -> Result<[i64; 3]> {
        Ok(conn.query_row(
            "SELECT (SELECT count(*) FROM change_events),
                    (SELECT count(*) FROM narrative_change_transactions),
                    (SELECT count(*) FROM narrative_change_events)",
            [],
            |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?]),
        )?)
    }

    fn stored(conn: &Connection) -> Result<(String, Option<String>, i64, String)> {
        Ok(conn.query_row(
            "SELECT content, summary, version, updated_at FROM codex_entries WHERE id = ?1",
            [ENTRY],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?)
    }

    fn apply(
        db: &Database,
        content: Values<'_>,
        summary: Values<'_>,
        paths: &[&str],
        events: usize,
    ) -> Result<()> {
        db.with_conn_mut(|conn| {
            let tx = conn.transaction()?;
            let before = counts(&tx)?;
            let (_, previous_summary, version, updated_at) = stored(&tx)?;
            let audit = FeedAudit {
                domain: "test",
                op_type: "test.apply",
                payload: "{}",
                session_id: "test",
                timestamp_ms: 1_700_000_000_000,
            };
            let key = json!({"kind":"codex-entry","entryId":ENTRY});
            let head = read_feed_head_state(&tx, PROJECT, &key)?;
            let changes = tx.total_changes();
            let decision = prepare(&tx, PROJECT, ENTRY, content, summary)?;
            assert_eq!(tx.total_changes(), changes);
            let expected_skip = previous_summary.is_none().then_some(SummarySkip::NullValue);
            match decision {
                Decision::Unchanged(skipped) => {
                    assert!(paths.is_empty());
                    assert_eq!(skipped, expected_skip);
                }
                Decision::Ready(target, write, skipped) => {
                    assert_eq!(skipped, expected_skip);
                    assert!(!paths.is_empty());
                    assert_eq!(target.object_key, key);
                    assert_eq!(target.change_kind, "metadata");
                    assert_eq!(target.changed_paths, paths);
                    let appended = write_and_append_feed_updates_in_tx(
                        &tx,
                        PROJECT,
                        &[target],
                        &audit,
                        |c| write.write(c),
                    )?;
                    assert_eq!(appended, events);
                    if appended > 0 {
                        let recorded: String = tx.query_row(
                            "SELECT changed_paths_json FROM narrative_change_events
                             ORDER BY rowid DESC LIMIT 1",
                            [],
                            |r| r.get(0),
                        )?;
                        assert_eq!(serde_json::from_str::<Vec<String>>(&recorded)?, paths);
                    }
                }
                Decision::Excluded(_) => panic!("unexpected exclusion"),
            }
            assert_eq!(counts(&tx)?, before.map(|n| n + events as i64));
            assert_eq!(read_feed_head_state(&tx, PROJECT, &key)?, head);
            assert_eq!(
                stored(&tx)?,
                (
                    content.1.into(),
                    previous_summary.map(|_| summary.1.to_owned()),
                    version,
                    updated_at
                )
            );
            tx.commit()?;
            Ok(())
        })
    }

    fn assert_next_update(db: &Database) -> Result<()> {
        let (version, digest, before) = db.with_conn(|conn| {
            let snapshot = canonical_codex_entry_snapshot(conn, PROJECT, ENTRY)?;
            let digest = narrative_snapshot_digest(&snapshot)?;
            Ok((stored(conn)?.2, digest, counts(conn)?))
        })?;
        agent_codex_update_impl(
            db,
            serde_json::from_value(json!({
                "projectId":PROJECT, "sessionId":"test", "entryId":ENTRY,
                "baseVersion":version, "content":"next"
            }))?,
        )?;
        db.with_conn(|conn| {
            assert_eq!(counts(conn)?[2], before[2] + 1);
            let state: (i64, String) = conn.query_row(
                "SELECT before_version, before_digest FROM narrative_change_events
                  ORDER BY rowid DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(state, (version, digest));
            Ok(())
        })
    }

    #[test]
    fn content_only_appends_one_event() -> Result<()> {
        let db = fixture()?;
        apply(&db, (BODY, MARKED), ("s", "s"), &["/content"], 1)?;
        assert_next_update(&db)
    }

    #[test]
    fn both_fields_share_one_event() -> Result<()> {
        let db = fixture()?;
        apply(&db, (BODY, MARKED), ("s", SUMMARY), BOTH, 1)?;
        assert_next_update(&db)
    }

    #[test]
    fn equivalent_summary_changes_storage_without_event() -> Result<()> {
        let db = fixture()?;
        apply(&db, (BODY, BODY), ("s", SUMMARY), &["/summary"], 0)?;
        assert_next_update(&db)
    }

    #[test]
    fn already_applied_summary_is_not_written() -> Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TEMP TRIGGER forbid_summary BEFORE UPDATE OF summary ON codex_entries
                 BEGIN SELECT RAISE(ABORT, 'unexpected summary write'); END;",
            )?;
            Ok(())
        })?;
        apply(&db, (BODY, MARKED), ("old", "s"), &["/content"], 1)?;
        db.with_conn(|conn| Ok(conn.execute_batch("DROP TRIGGER forbid_summary")?))?;
        assert_next_update(&db)
    }

    #[test]
    fn repeated_projection_is_unchanged() -> Result<()> {
        let db = fixture()?;
        apply(&db, (BODY, MARKED), ("s", SUMMARY), BOTH, 1)?;
        apply(&db, (BODY, MARKED), ("s", SUMMARY), &[], 0)?;
        assert_next_update(&db)
    }

    #[test]
    fn changed_or_foreign_entry_is_rejected_without_writes() -> Result<()> {
        fixture()?.with_conn(|conn| {
            let before = (stored(conn)?, counts(conn)?);
            assert!(prepare(conn, PROJECT, ENTRY, (BODY, MARKED), ("old", SUMMARY)).is_err());
            assert!(prepare(conn, PROJECT, ENTRY, ("old", MARKED), ("s", SUMMARY)).is_err());
            assert!(prepare(conn, "other", ENTRY, (BODY, MARKED), ("s", SUMMARY)).is_err());
            assert_eq!((stored(conn)?, counts(conn)?), before);
            // 本表の NOT NULL 制約を変えず、内容が NULL の異常な行を読ませる。
            conn.execute_batch(
                "CREATE TEMP VIEW codex_entries AS
                 SELECT id, project_id, NULL AS content, summary FROM main.codex_entries;",
            )?;
            let changes = conn.total_changes();
            let Err(error) = prepare(conn, PROJECT, ENTRY, (BODY, MARKED), ("s", SUMMARY)) else {
                panic!("expected NULL content to fail");
            };
            assert_eq!(
                error.to_string(),
                "cannot project codex entry field /content"
            );
            assert_eq!(conn.total_changes(), changes);
            Ok(())
        })
    }

    #[test]
    fn summary_null_is_skipped_and_content_still_projected() -> Result<()> {
        let db = fixture_with_summary(None)?;
        apply(&db, (BODY, MARKED), ("", SUMMARY), &["/content"], 1)?;
        assert_next_update(&db)
    }

    #[test]
    fn summary_null_with_applied_content_is_unchanged() -> Result<()> {
        let db = fixture_with_summary(None)?;
        apply(&db, ("old", BODY), ("", SUMMARY), &[], 0)
    }

    #[test]
    fn summary_null_with_broken_chain_is_excluded_without_writes() -> Result<()> {
        assert_broken_chain_excluded(&fixture_with_summary(None)?)
    }

    #[test]
    fn broken_chain_is_excluded_without_writes() -> Result<()> {
        assert_broken_chain_excluded(&fixture()?)
    }

    fn assert_broken_chain_excluded(db: &Database) -> Result<()> {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET content = 'outside' WHERE id = ?1",
                [ENTRY],
            )?;
            let before = (stored(conn)?, counts(conn)?, conn.total_changes());
            assert!(matches!(
                prepare(conn, PROJECT, ENTRY, ("outside", MARKED), ("s", SUMMARY))?,
                Decision::Excluded(ExclusionReason::ChainBroken)
            ));
            assert_eq!((stored(conn)?, counts(conn)?, conn.total_changes()), before);
            Ok(())
        })
    }

    #[test]
    fn absent_head_writes_values_only() -> Result<()> {
        let db = fixture()?;
        db.with_conn(|conn| {
            let deleted = conn.execute(
                "DELETE FROM narrative_change_object_heads WHERE project_id = ?1",
                [PROJECT],
            )?;
            assert_eq!(deleted, 1);
            Ok(())
        })?;
        apply(&db, (BODY, MARKED), ("s", SUMMARY), BOTH, 0)?;
        assert_next_update(&db)
    }

    #[test]
    fn stale_write_rolls_back_both_fields() -> Result<()> {
        fixture()?.with_conn_mut(|conn| {
            let before = (stored(conn)?, counts(conn)?);
            let tx = conn.transaction()?;
            let Decision::Ready(_, write, None) =
                prepare(&tx, PROJECT, ENTRY, (BODY, MARKED), ("s", SUMMARY))?
            else {
                panic!("expected a write");
            };
            tx.execute(
                "UPDATE codex_entries SET summary = 'other' WHERE id = ?1",
                [ENTRY],
            )?;
            assert!(write.write(&tx).is_err());
            tx.rollback()?;
            assert_eq!((stored(conn)?, counts(conn)?), before);
            Ok(())
        })
    }
}
