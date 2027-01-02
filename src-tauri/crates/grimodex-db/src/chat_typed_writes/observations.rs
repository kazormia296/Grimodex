//! Message deletion, the conversation's summaries and the thread's observational memory share a transaction.
use crate::chat_source_unlink_feed::DoomedMessages;
use anyhow::Result;
use chrono::{DateTime, NaiveDateTime};
use rusqlite::{params, Connection, TransactionBehavior};
use std::collections::HashSet;

fn millis(stored: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(stored)
        .map(|t| t.timestamp_millis())
        .or_else(|_| {
            NaiveDateTime::parse_from_str(stored, "%Y-%m-%d %H:%M:%S")
                .map(|t| t.and_utc().timestamp_millis())
        })
        .ok()
}

/// 呼び手の取引内で、同じ会話に存在することを確認した行だけを消す。
pub(crate) fn delete_session_messages<T: AsRef<str>>(
    conn: &Connection,
    session_id: &str,
    message_ids: &[T],
) -> Result<usize> {
    if !message_ids.is_empty() {
        purge_if_affected(conn, session_id, message_ids)?;
    }
    let unlink = crate::chat_source_unlink_feed::collect(
        conn,
        DoomedMessages::Listed {
            session_id,
            message_ids: message_ids.iter().map(AsRef::as_ref).collect(),
        },
    )?;
    let mut deleted = 0;
    for id in message_ids {
        deleted += conn.execute(
            "DELETE FROM chat_messages WHERE id = ?1 AND session_id = ?2",
            params![id.as_ref(), session_id],
        )?;
    }
    unlink.append(conn)?;
    Ok(deleted)
}

/// 消す行を元にした要約と観察記憶を、行と一緒に捨てる。
pub(crate) fn purge_if_affected<T: AsRef<str>>(
    conn: &Connection,
    session: &str,
    message_ids: &[T],
) -> Result<()> {
    discard_summaries_if_affected(conn, session, message_ids)?;
    purge_observations_if_affected(conn, session, message_ids)
}

/// 要約済みの印だけがあって、どの世代に入ったか分からない行を消す時は、最初の世代から捨てる。
fn discard_summaries_if_affected<T: AsRef<str>>(
    conn: &Connection,
    session: &str,
    message_ids: &[T],
) -> Result<()> {
    let targets: Vec<&str> = message_ids.iter().map(AsRef::as_ref).collect();
    let from: Option<i64> = conn.query_row(
        include_str!("summary_sources.sql"),
        params![session, serde_json::to_string(&targets)?],
        |row| row.get(0),
    )?;
    from.map_or(Ok(()), |from| discard_summaries_from(conn, session, from))
}

/// `from` とその後の世代の要約を捨て、元の行を要約前に戻す。要約の入力は、自分の元の行と、
/// 番号が小さい世代の要約だけなので、前の世代は残す。番号が重なる会話では、全部捨てる。
fn discard_summaries_from(conn: &Connection, session: &str, from: i64) -> Result<()> {
    let from: i64 = conn.query_row(
        "SELECT CASE WHEN count(DISTINCT generation)<count(*) OR min(generation)<1
           THEN min(generation) ELSE ?2 END FROM chat_summaries WHERE session_id=?1",
        params![session, from],
        |row| row.get(0),
    )?;
    conn.execute(
        "UPDATE chat_messages SET is_summarized=0 WHERE session_id=?1 AND is_summarized<>0 AND (
           NOT EXISTS(SELECT 1 FROM chat_summaries WHERE session_id=?1 AND generation<?2)
           OR id IN (SELECT l.message_id FROM chat_summary_messages l
             JOIN chat_summaries s ON s.id=l.summary_id WHERE s.session_id=?1 AND s.generation>=?2))",
        params![session, from],
    )?;
    conn.execute(
        "DELETE FROM chat_summaries WHERE session_id=?1 AND generation>=?2",
        params![session, from],
    )?;
    Ok(())
}

/// 元の行が先に削除されていた要約と後の世代を捨てる。作品を開いた時に呼ぶ。
pub(crate) fn discard_stale_summaries(conn: &mut Connection) -> Result<()> {
    const STALE: &str = include_str!("stale_summaries.sql");
    if !conn.prepare(STALE)?.exists([])? {
        return Ok(());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let stale = tx
        .prepare(STALE)?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<(String, i64)>>>()?;
    for (session, from) in stale {
        discard_summaries_from(&tx, &session, from)?;
    }
    Ok(tx.commit()?)
}

fn purge_observations_if_affected<T: AsRef<str>>(
    conn: &Connection,
    session: &str,
    message_ids: &[T],
) -> Result<()> {
    let mut stmt = conn.prepare(include_str!("message_observation_coverage.sql"))?;
    let mut rows = stmt.query([session])?;
    let Some(mut row) = rows.next()? else {
        return Ok(());
    };
    let targets: HashSet<&str> = message_ids.iter().map(AsRef::as_ref).collect();
    let mut dates = conn.prepare(
        "SELECT CASE WHEN typeof(m.created_at)='text' THEN m.created_at ELSE '' END FROM json_each(?1) d
         JOIN chat_messages m ON m.id=d.value AND m.session_id=?2",
    )?;
    let mut dates = dates.query(params![serde_json::to_string(&targets)?, session])?;
    let mut oldest = Some(i64::MAX);
    while let Some(date) = dates.next()? {
        oldest = oldest
            .zip(millis(&date.get::<_, String>(0)?))
            .map(|(a, b)| a.min(b));
    }
    loop {
        let ids: Option<String> = row.get(0)?;
        let boundary: Option<String> = row.get(1)?;
        // Each generation (including pending chunks) must independently exclude
        // every target. A missing/invalid source list cannot establish exclusion.
        let known_ids = ids.as_ref().map(|s| serde_json::from_str::<Vec<String>>(s));
        let complete = match known_ids {
            Some(Ok(ref list)) => {
                if list
                    .iter()
                    .any(|id| id.trim().is_empty() || targets.contains(id.as_str()))
                {
                    break;
                }
                !list.is_empty()
            }
            Some(Err(_)) => break,
            None => false,
        };
        if let Some(raw) = boundary {
            if !oldest
                .zip(millis(&raw))
                .is_some_and(|(message, last)| message > last)
            {
                break;
            }
        } else if !complete {
            break;
        }
        match rows.next()? {
            Some(next) => row = next,
            None => return Ok(()),
        }
    }
    drop(rows);
    clear_thread_observations(conn, session)
}

/// The author can clear a whole thread directly, or a covered source deletion can clear it.
pub(crate) fn clear_thread_observations(conn: &Connection, session: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM mastra_observational_memory WHERE scope='thread' AND thread_id=?1",
        [session],
    )?;
    conn.execute(
        "UPDATE mastra_thread_metadata SET metadata_json=json_remove(metadata_json,'$.mastra.om')
         WHERE session_id=?1 AND json_type(metadata_json,'$.mastra.om') IS NOT NULL",
        [session],
    )?;
    // SQLite の json_valid が受け入れる単独サロゲートも、履歴と同じ読み方で除外する。
    let mut candidates = conn.prepare(
        r"SELECT message_id,parts_json FROM mastra_message_parts p JOIN chat_messages m ON m.id=p.message_id
           WHERE m.session_id=?1 AND typeof(parts_json)='text' AND parts_json GLOB '*\u[dD][89a-fA-F]*'",
    )?;
    let mut rows = candidates.query([session])?;
    let mut invalid = Vec::new();
    while let Some(row) = rows.next()? {
        if serde_json::from_slice::<serde_json::Value>(row.get_ref(1)?.as_bytes()?).is_err() {
            invalid.push(row.get::<_, String>(0)?);
        }
    }
    conn.execute(
        include_str!("remove_observation_markers.sql"),
        params![session, serde_json::to_string(&invalid)?],
    )?;
    Ok(())
}

#[cfg(test)]
#[path = "observations/tests.rs"]
mod tests;

#[cfg(test)]
#[path = "observations/summary_tests.rs"]
mod summary_tests;
