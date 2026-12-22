//! 作者の宣言と、場面ごとに採用した抽出の照合。外には件数だけを返す。
use super::author_declaration_reconcile::*;
use crate::Database;
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

mod journal;
mod proposals;
mod scenes;

pub const READ_FAILED: &str = "AUTHOR_DECLARATION_SUMMARY_FAILED";

fn conversion(e: &rusqlite::Error) -> bool {
    use rusqlite::Error::*;
    matches!(
        e,
        InvalidColumnType(..)
            | FromSqlConversionFailure(..)
            | IntegralValueOutOfRange(..)
            | Utf8Error(..)
    )
}

// 束縛の所有行が無い場合だけ、query_row の行なしも局所の不整合とする。
fn local<T>(result: Result<T>, binding: bool) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) => match error.downcast_ref::<rusqlite::Error>() {
            Some(rusqlite::Error::QueryReturnedNoRows) if binding => Ok(None),
            Some(e) if !conversion(e) => Err(error),
            _ => Ok(None),
        },
    }
}

pub(super) fn read_input(conn: &Connection, project: &str) -> Result<WorkInput> {
    let events = journal::events(conn, project)?;
    let adoption = scenes::adopt(conn, project, &events)?;
    let mut input = WorkInput {
        scenes: adoption.scenes,
        events,
        proposals: vec![],
        pairs: vec![],
    };
    proposals::collect(conn, project, &adoption.runs, &mut input)?;
    Ok(input)
}

fn counts(c: ReconcileCounts) -> Value {
    use NotComparableReason::*;
    use NotConfirmedReason::*;
    let count = |reason| {
        c.not_comparable_by_reason
            .iter()
            .find(|(r, _)| *r == reason)
            .map_or(0, |(_, n)| *n)
    };
    json!({
        "notHandMade":c.not_hand_made,"undeterminable":c.undeterminable,
        "notCounted":c.not_counted,"fieldsUndeterminable":c.fields_undeterminable,
        "matchedConfirmed":c.matched_confirmed,"matchedNotConfirmed":c.matched_not_confirmed,
        "candidatePending":c.candidate_pending,"notComparable":c.not_comparable,
        "notComparableByReason":{
            "sceneNotInScope":count(Scene(SceneNotInScope)),"runNotCompleted":count(Scene(RunNotCompleted)),
            "sceneNotInSnapshot":count(Scene(SceneNotInSnapshot)),"bodyVersionMismatch":count(Scene(BodyVersionMismatch)),
            "unknown":count(Scene(Unknown)),"noBoundScene":count(NoBoundScene)
        },
        "declarationOnly":c.declaration_only
    })
}

struct ReadGuard<'a> {
    db: &'a Database,
    conn: &'a Connection,
    original: bool,
    closed: bool,
}

impl ReadGuard<'_> {
    fn close(&mut self, commit: bool) -> Result<()> {
        let end = if self.conn.is_autocommit() {
            Ok(())
        } else {
            self.conn
                .execute_batch(if commit { "COMMIT" } else { "ROLLBACK" })
        };
        if !self.conn.is_autocommit() {
            let _ = self.conn.execute_batch("ROLLBACK");
        }
        let restore = self.conn.pragma_update(None, "query_only", self.original);
        self.closed = true;
        if end.is_err() || restore.is_err() || !self.conn.is_autocommit() {
            self.db.quarantine_connection(READ_FAILED);
            anyhow::bail!(READ_FAILED);
        }
        Ok(())
    }
}
impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        if !self.closed {
            let _ = self.close(false);
        }
    }
}

pub(super) fn read_only<T>(db: &Database, read: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    db.with_conn(|conn| {
        anyhow::ensure!(conn.is_autocommit(), READ_FAILED);
        let original = conn.pragma_query_value(None, "query_only", |row| row.get(0))?;
        let mut guard = ReadGuard {
            db,
            conn,
            original,
            closed: false,
        };
        conn.pragma_update(None, "query_only", true)?;
        conn.execute_batch("BEGIN DEFERRED")?;
        let result = read(conn);
        guard.close(result.is_ok())?;
        result
    })
}

pub fn summary(db: &Database, project: &str) -> Result<Value> {
    read_only(db, |conn| {
        Ok(counts(reconcile_work(&read_input(conn, project)?).counts))
    })
    .map_err(|_| anyhow::anyhow!(READ_FAILED))
}
