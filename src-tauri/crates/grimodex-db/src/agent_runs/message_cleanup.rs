//! 会話の行の処理は控えの消去と同じ取引に含める。
use super::mastra_steps::{retain_message_ids, written_message_ids};
use super::PARTIAL_REPLY_SQL;
use crate::chat_observations::{delete_session_messages, purge_if_affected};
use anyhow::Result;
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

// 出典の通知をつなげない場合は、関連付けと観察記憶も含めて削除だけを戻す。
fn try_delete(tx: &Transaction<'_>, session: &str, ids: &[String]) -> Result<bool> {
    tx.execute_batch("SAVEPOINT message_unlink")?;
    let deleted = match delete_session_messages(tx, session, ids) {
        Ok(_) => true,
        Err(error)
            if error
                .to_string()
                .starts_with("NARRATIVE_CHANGE_FEED_DISCONTINUITY:") =>
        {
            tx.execute_batch("ROLLBACK TO message_unlink")?;
            false
        }
        Err(error) => return Err(error),
    };
    tx.execute_batch("RELEASE message_unlink")?;
    Ok(deleted)
}

enum Cleanup {
    Finish,
    Discard,
    DiscardReplyOnly { memory: bool },
    Copy,
}

#[derive(PartialEq)]
pub(super) enum Outcome {
    Complete,
    Incomplete,
    Retry,
}

struct MemoryRun {
    id: String,
    session: String,
    origin: String,
}

impl MemoryRun {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            session: row.get(1)?,
            origin: row.get(2)?,
        })
    }

    fn reply_ids(&self, tx: &Transaction<'_>) -> Result<Vec<String>> {
        let reply = tx.query_row(
            &format!("SELECT m.id FROM agent_runs r JOIN chat_messages m ON m.id=r.origin_assistant_message_id
             WHERE r.run_id=?1 AND m.session_id=r.chat_session_id AND m.role='assistant'
               AND ((m.content='' AND m.metadata IS NULL) OR {PARTIAL_REPLY_SQL})"),
            [&self.id],
            |row| row.get(0),
        ).optional()?;
        Ok(reply.into_iter().collect())
    }

    fn clear_checkpoint(&self, tx: &Transaction<'_>) -> Result<()> {
        tx.execute(
            "UPDATE agent_runs SET checkpoint=NULL,checkpoint_digest=NULL,checkpoint_step=0 WHERE run_id=?1",
            [&self.id],
        )?;
        Ok(())
    }

    // 壊れた控えの内容を使わず、空にした返答の番号だけで再試行する。
    fn retry_reply(&self, tx: &Transaction<'_>, ids: Vec<String>) -> Result<()> {
        self.clear_checkpoint(tx)?;
        retain_message_ids(tx, &self.id, ids)
    }

    fn clean_listed(
        &self,
        tx: &Transaction<'_>,
        ids: Vec<String>,
        mode: Cleanup,
    ) -> Result<Outcome> {
        let mut outcome = Outcome::Complete;
        let mut present = Vec::new();
        let mut owner = tx.prepare("SELECT session_id FROM chat_messages WHERE id=?1")?;
        for id in ids {
            if id == self.origin {
                continue;
            }
            let Some(session) = owner
                .query_row([&id], |r| r.get::<_, String>(0))
                .optional()?
            else {
                continue;
            };
            if session == self.session {
                present.push(id);
            } else {
                outcome = Outcome::Incomplete;
            }
        }
        if matches!(mode, Cleanup::Finish) {
            for id in present {
                clean_parts(tx, &id, true)?;
            }
            return Ok(Outcome::Complete);
        }
        if present.is_empty() || try_delete(tx, &self.session, &present)? {
            return Ok(outcome);
        }
        purge_if_affected(tx, &self.session, &present)?;
        for id in &present {
            tx.execute("DELETE FROM mastra_message_parts WHERE message_id=?1", [id])?;
            tx.execute(
                "DELETE FROM mastra_memory_vectors WHERE message_id=?1",
                [id],
            )?;
            tx.execute("DELETE FROM chat_message_chunks WHERE message_id=?1", [id])?;
            tx.execute("DELETE FROM chat_message_prompts WHERE message_id=?1", [id])?;
            tx.execute(
                "UPDATE chat_messages SET content='', metadata=NULL WHERE id=?1",
                [id],
            )?;
        }
        match mode {
            Cleanup::Discard => retain_message_ids(tx, &self.id, present)?,
            Cleanup::DiscardReplyOnly { memory: false } => return Ok(Outcome::Incomplete),
            Cleanup::DiscardReplyOnly { memory: true } => match self.retry_reply(tx, present) {
                Ok(()) => (),
                Err(e) if e.to_string() == "MASTRA_CHECKPOINT_TOO_LARGE" => {
                    return Ok(Outcome::Incomplete);
                }
                Err(e) => return Err(e),
            },
            Cleanup::Copy | Cleanup::Finish => (),
        }
        Ok(Outcome::Retry)
    }

    fn protected_ids(&self, tx: &Transaction<'_>) -> Result<Option<HashSet<String>>> {
        let mut stmt = tx.prepare(
            "SELECT run_id,origin_user_message_id,origin_assistant_message_id FROM agent_runs
             WHERE chat_session_id=?1 AND run_id<>?2 AND route='mastra' AND mastra_memory_turn=1
               AND (status IN ('running','waiting_user','waiting_approval','finalizing')
                    OR (status='interrupted' AND resumable=1))",
        )?;
        let mut rows = stmt.query(params![self.session, self.id])?;
        let mut protected = HashSet::new();
        while let Some(row) = rows.next()? {
            let Some(ids) = written_message_ids(tx, &row.get::<_, String>(0)?) else {
                return Ok(None);
            };
            protected.extend(ids);
            protected.insert(row.get(1)?);
            protected.extend(row.get::<_, Option<String>>(2)?);
        }
        Ok(Some(protected))
    }
}

/// 回が書いた行のうち、本文と部品を空にして残っている行。
struct EmptiedRows {
    ids: Vec<String>,
    reply_only: bool,
}

fn emptied_rows(tx: &Transaction<'_>, run: &MemoryRun) -> Result<Option<EmptiedRows>> {
    let (ids, reply_only) = match written_message_ids(tx, &run.id) {
        Some(ids) => (ids, false),
        None => (run.reply_ids(tx)?, true),
    };
    let mut pending = tx.prepare(
        "SELECT 1 FROM chat_messages m WHERE m.id=?1 AND m.session_id=?2 AND m.content=''
           AND NOT EXISTS(SELECT 1 FROM mastra_message_parts WHERE message_id=m.id)",
    )?;
    let mut present = Vec::new();
    for id in ids {
        if id != run.origin && pending.exists(params![id, run.session])? {
            present.push(id);
        }
    }
    // 控えが読めず、空にした返答も特定できなければ、控えを残して次回に回す。
    if reply_only && present.is_empty() {
        return Ok(None);
    }
    Ok(Some(EmptiedRows {
        ids: present,
        reply_only,
    }))
}

fn pending_rows(tx: &Transaction<'_>) -> Result<Vec<(MemoryRun, Vec<String>)>> {
    let mut stmt = tx.prepare(
        "SELECT run_id,chat_session_id,origin_user_message_id FROM agent_runs
         WHERE status='discarded' AND checkpoint IS NOT NULL AND route='mastra' AND mastra_memory_turn=1",
    )?;
    let runs = stmt
        .query_map([], MemoryRun::read)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut rows = Vec::new();
    for run in runs {
        if let Some(present) = emptied_rows(tx, &run)? {
            rows.push((run, present.ids));
        }
    }
    Ok(rows)
}

// SQLite のエラー文や列の値は記録しない。
pub(crate) fn cleanup_failure_kind(error: &anyhow::Error) -> &'static str {
    use rusqlite::{Error, ErrorCode};
    match error.downcast_ref::<Error>() {
        Some(Error::SqliteFailure(failure, _)) => match failure.code {
            ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked => "busy",
            ErrorCode::ReadOnly => "read_only",
            ErrorCode::DiskFull => "disk_full",
            ErrorCode::SystemIoFailure => "io",
            ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase => "corrupt",
            ErrorCode::ConstraintViolation => "constraint",
            _ => "sqlite",
        },
        Some(
            Error::InvalidColumnType(..)
            | Error::FromSqlConversionFailure(..)
            | Error::Utf8Error(..),
        ) => "invalid_value",
        _ => "other",
    }
}

fn retry_run(tx: &Transaction<'_>, rowid: i64) -> Result<Option<&'static str>> {
    let run = tx.query_row(
        "SELECT run_id,chat_session_id,origin_user_message_id FROM agent_runs WHERE rowid=?1",
        [rowid],
        MemoryRun::read,
    )?;
    let Some(present) = emptied_rows(tx, &run)? else {
        return Ok(Some("unreadable_checkpoint"));
    };
    if !present.ids.is_empty() && !try_delete(tx, &run.session, &present.ids)? {
        if present.reply_only {
            run.retry_reply(tx, present.ids)?;
        }
        return Ok(Some("source_unlink_deferred"));
    }
    run.clear_checkpoint(tx)?;
    Ok(None)
}

const RETRY_RUNS_PER_PASS: i64 = 32;

pub(crate) fn retry_discarded(tx: &Transaction<'_>) -> Result<()> {
    // 値の読み取りも回ごとに区切るため、先に行番号だけを確定する。
    let mut stmt = tx.prepare(
        "SELECT rowid FROM agent_runs
         WHERE status='discarded' AND checkpoint IS NOT NULL AND route='mastra' AND mastra_memory_turn=1
         ORDER BY updated_at,rowid LIMIT ?1",
    )?;
    let rows = stmt
        .query_map([RETRY_RUNS_PER_PASS], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for rowid in rows {
        tx.execute_batch("SAVEPOINT discarded_run")?;
        let reason = match retry_run(tx, rowid) {
            Ok(reason) => reason,
            Err(error) if tx.is_autocommit() => return Err(error),
            Err(error) => {
                tx.execute_batch("ROLLBACK TO discarded_run")?;
                Some(cleanup_failure_kind(&error))
            }
        };
        if let Some(reason) = reason {
            // 削除の保留時は try_delete が削除だけを戻しており、返答番号の控えは残す。
            tracing::warn!(rowid, reason, "discarded run cleanup deferred");
            // 同じ回だけで上限を使い続けないよう、残った回を後ろに回す。
            if tx.execute(
                "UPDATE agent_runs SET updated_at=datetime('now') WHERE rowid=?1 AND checkpoint IS NOT NULL",
                [rowid],
            ).is_err() {
                tx.execute_batch("ROLLBACK TO discarded_run")?;
            }
        }
        tx.execute_batch("RELEASE discarded_run")?;
    }
    Ok(())
}

pub(super) fn finish(
    tx: &Transaction<'_>,
    run_id: &str,
    discard: bool,
    reply_only: bool,
) -> Result<Outcome> {
    if discard {
        retry_discarded(tx)?;
    }
    let run = tx
        .query_row(
            "SELECT run_id,chat_session_id,origin_user_message_id,route='mastra' FROM agent_runs
             WHERE run_id=?1 AND ((route='mastra' AND mastra_memory_turn=1) OR (?2 AND route='legacy'))",
            params![run_id, reply_only],
            |row| Ok((MemoryRun::read(row)?, row.get::<_, bool>(3)?)),
        )
        .optional()?;
    let Some((run, memory)) = run else {
        return Ok(Outcome::Complete);
    };
    if let Some(ids) = memory.then(|| written_message_ids(tx, run_id)).flatten() {
        let mode = if discard {
            Cleanup::Discard
        } else {
            Cleanup::Finish
        };
        return run.clean_listed(tx, ids, mode);
    }
    if reply_only {
        return run.clean_listed(tx, run.reply_ids(tx)?, Cleanup::DiscardReplyOnly { memory });
    }
    let Some(protected) = run.protected_ids(tx)? else {
        return Ok(Outcome::Incomplete);
    };
    clean_session(tx, &run.session, true, Some(&protected))?;
    Ok(if discard {
        Outcome::Incomplete
    } else {
        Outcome::Complete
    })
}

// 道具の引数を再シリアライズせず、検証済み JSON の値を元の字句で取り出す。
fn take_wire<'a>(input: &mut &'a str) -> Option<&'a str> {
    let mut stream = serde_json::Deserializer::from_str(input).into_iter::<serde::de::IgnoredAny>();
    stream.next()?.ok()?;
    let (wire, rest) = input.split_at(stream.byte_offset());
    *input = rest.trim_start();
    Some(wire.trim())
}

fn without_reasoning(raw: &str, parts: &[Value]) -> Option<String> {
    let mut body = raw.trim_start().strip_prefix('{')?;
    let mut fields = Vec::new();
    loop {
        let key = take_wire(&mut body)?;
        body = body.strip_prefix(':')?;
        let value = take_wire(&mut body)?;
        match serde_json::from_str::<String>(key).ok()?.as_str() {
            "reasoning" => (),
            "parts" => {
                let mut input = value.strip_prefix('[')?;
                let mut kept = Vec::new();
                for (index, part) in parts.iter().enumerate() {
                    if index != 0 {
                        input = input.strip_prefix(',')?;
                    }
                    let wire = take_wire(&mut input)?;
                    if part["type"] != "reasoning" {
                        kept.push(wire);
                    }
                }
                if input.trim() != "]" {
                    return None;
                }
                fields.push(format!("{key}:[{}]", kept.join(",")));
            }
            _ => fields.push(format!("{key}:{value}")),
        }
        let Some(next) = body.strip_prefix(',') else {
            break;
        };
        body = next;
    }
    Some(format!("{{{}}}", fields.join(",")))
}

/// 読み分けられない行は書き換えず、写し側の呼び手にだけ削除を委ねる。
fn clean_parts(tx: &Transaction<'_>, id: &str, strip: bool) -> Result<bool> {
    let mut stmt =
        tx.prepare_cached("SELECT parts_json FROM mastra_message_parts WHERE message_id=?1")?;
    let mut rows = stmt.query([id])?;
    let Some(row) = rows.next()? else {
        return Ok(true);
    };
    let Ok(raw) = row.get_ref(0)?.as_str() else {
        return Ok(false);
    };
    let Ok(Value::Object(content)) = serde_json::from_str(raw) else {
        return Ok(false);
    };
    let Some(Value::Array(parts)) = content.get("parts") else {
        return Ok(false);
    };
    if strip
        && (content.contains_key("reasoning")
            || parts.iter().any(|part| part["type"] == "reasoning"))
    {
        let Some(visible) = without_reasoning(raw, parts) else {
            return Ok(false);
        };
        tx.execute(
            "UPDATE mastra_message_parts SET parts_json=?1 WHERE message_id=?2",
            params![visible, id],
        )?;
    }
    Ok(true)
}

fn clean_session(
    tx: &Transaction<'_>,
    session: &str,
    strip: bool,
    protected: Option<&HashSet<String>>,
) -> Result<()> {
    let mut stmt = tx.prepare(
        "SELECT m.id FROM chat_messages m JOIN mastra_message_parts p ON p.message_id=m.id
         WHERE m.session_id=?1 AND m.role='assistant'",
    )?;
    let ids = stmt
        .query_map([session], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut unreadable = Vec::new();
    for id in ids {
        if protected.is_some_and(|set| set.contains(&id)) {
            continue;
        }
        if !clean_parts(tx, &id, strip)? && protected.is_none() {
            unreadable.push(id);
        }
    }
    if !unreadable.is_empty() && !try_delete(tx, session, &unreadable)? {
        // 写しで出典の行を残す場合も、読み分けられない parts は残さない。
        for id in unreadable {
            tx.execute("DELETE FROM mastra_message_parts WHERE message_id=?1", [id])?;
        }
    }
    Ok(())
}

#[derive(Default)]
pub(super) struct CopyRows {
    /// 破棄済みの回と、空にした行。
    pub(super) discarded: Vec<(String, Vec<String>)>,
    /// この写しで本文を空にした、未終了の回と行。
    pub(super) emptied: Vec<(String, Vec<String>)>,
}

pub(super) fn scrub_copy(tx: &Transaction<'_>) -> Result<CopyRows> {
    let supported: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('agent_runs') WHERE name='mastra_memory_turn')
            AND EXISTS(SELECT 1 FROM pragma_table_info('mastra_message_parts') WHERE name='run_id')",
        [], |r| r.get(0),
    )?;
    if !supported {
        return Ok(CopyRows::default());
    }
    let mut stmt = tx.prepare(
        "SELECT run_id,chat_session_id,origin_user_message_id,
            status IN ('running','waiting_user','waiting_approval','finalizing','interrupted')
         FROM agent_runs WHERE route='mastra' AND mastra_memory_turn=1",
    )?;
    let mut sessions = BTreeMap::new();
    let mut emptied = Vec::new();
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let run = MemoryRun::read(row)?;
        let strip = sessions.entry(run.session.clone()).or_insert(false);
        if row.get::<_, bool>(3)? {
            if let Some(ids) = written_message_ids(tx, &run.id) {
                if run.clean_listed(tx, ids, Cleanup::Copy)? == Outcome::Retry {
                    let ids = emptied_rows(tx, &run)?
                        .map(|rows| rows.ids)
                        .unwrap_or_default();
                    emptied.push((run.id, ids));
                }
            } else {
                *strip = true;
            }
        }
    }
    for (session, strip) in sessions {
        clean_session(tx, &session, strip, None)?;
    }
    let discarded = pending_rows(tx)?
        .into_iter()
        .filter(|(_, ids)| !ids.is_empty())
        .map(|(run, ids)| (run.id, ids))
        .collect();
    Ok(CopyRows { discarded, emptied })
}
