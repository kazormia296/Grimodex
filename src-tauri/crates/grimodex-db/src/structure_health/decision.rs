//! Author decisions (snooze, confirm, dismiss, reopen) on structure-health findings.
//!
//! The payload is checked before anything is written. The write then runs in one
//! `BEGIN IMMEDIATE` transaction, so the version and lineage checks and the update in
//! `apply_health_decision_in_tx` see the same snapshot. The clock is the caller's: the payload
//! never carries a time. The result is the outcome and the version, never surface text or
//! match values. The SQL stays in `structure_health.rs`, the owner of the two health tables.

use rusqlite::{Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};

use super::{
    apply_health_decision_in_tx, listing::parse_finding_id, DecisionOutcome, FindingId,
    HealthDecision, HealthStorageError,
};

/// The largest integer a JavaScript number carries exactly (2^53 - 1).
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// Longest project id and lineage accepted from the payload (a technical input check).
const MAX_IDENTIFIER_BYTES: usize = 256;

/// The renderer's fields only. The main process binds other canonical keys to every human-direct
/// write, and they must not reach this layer: `deny_unknown_fields` rejects them.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StructureHealthDecidePayload {
    pub project_id: String,
    pub finding_id: String,
    pub expected_version: i64,
    pub expected_lineage: String,
    pub decision: String,
    #[serde(default)]
    pub until_ms: Option<i64>,
}

/// What a caller learns from a decision: the outcome, and the version when it was applied.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum DecideView {
    Applied { version: i64 },
    Unchanged,
    Stale,
}

#[derive(Debug, thiserror::Error)]
pub enum DecideError {
    #[error("structure health decision payload is invalid")]
    InvalidPayload,
    #[error(transparent)]
    Storage(#[from] HealthStorageError),
}

/// A payload that has passed every check, ready for the transaction.
struct ValidDecision {
    project_id: String,
    finding_id: FindingId,
    expected_version: i64,
    expected_lineage: String,
    decision: HealthDecision,
}

fn validate(payload: StructureHealthDecidePayload) -> Result<ValidDecision, DecideError> {
    let invalid = || DecideError::InvalidPayload;
    if payload.project_id.is_empty() || payload.project_id.len() > MAX_IDENTIFIER_BYTES {
        return Err(invalid());
    }
    if payload.expected_lineage.is_empty() || payload.expected_lineage.len() > MAX_IDENTIFIER_BYTES
    {
        return Err(invalid());
    }
    if !(0..=MAX_SAFE_INTEGER).contains(&payload.expected_version) {
        return Err(invalid());
    }
    let finding_id = parse_finding_id(&payload.finding_id).ok_or_else(invalid)?;
    let decision = match payload.decision.as_str() {
        "snooze" => {
            // The deadline must be a safe positive integer; "in the future" is checked by the
            // transaction against the caller's clock.
            let until = payload.until_ms.ok_or_else(invalid)?;
            if !(1..=MAX_SAFE_INTEGER).contains(&until) {
                return Err(invalid());
            }
            HealthDecision::Snooze(until)
        }
        "confirm" | "dismiss" | "reopen" => {
            if payload.until_ms.is_some() {
                return Err(invalid());
            }
            match payload.decision.as_str() {
                "confirm" => HealthDecision::Confirm,
                "dismiss" => HealthDecision::Dismiss,
                _ => HealthDecision::Reopen,
            }
        }
        _ => return Err(invalid()),
    };
    Ok(ValidDecision {
        project_id: payload.project_id,
        finding_id,
        expected_version: payload.expected_version,
        expected_lineage: payload.expected_lineage,
        decision,
    })
}

/// Records one author decision. `now_ms` is the caller's clock (the main process).
///
/// Nothing is written when the payload fails a check. A stale version, lineage, or project
/// returns `Stale` and writes nothing. A deadline that is not after `now_ms` is an error.
pub fn decide_health_finding(
    conn: &mut Connection,
    payload: StructureHealthDecidePayload,
    now_ms: i64,
) -> Result<DecideView, DecideError> {
    let valid = validate(payload)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(HealthStorageError::from)?;
    let outcome = apply_health_decision_in_tx(
        &tx,
        &valid.project_id,
        &valid.finding_id,
        valid.expected_version,
        &valid.expected_lineage,
        valid.decision,
        now_ms,
    )?;
    tx.commit().map_err(HealthStorageError::from)?;
    Ok(match outcome {
        DecisionOutcome::Applied { version } => DecideView::Applied { version },
        DecisionOutcome::Unchanged => DecideView::Unchanged,
        DecisionOutcome::Stale => DecideView::Stale,
    })
}
