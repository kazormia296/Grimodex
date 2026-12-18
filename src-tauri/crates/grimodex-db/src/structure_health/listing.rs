//! Read-only views of the same-surface attention findings for the attention screen.
//!
//! Nothing here writes or stores anything. The two counts are taken from one scan of the
//! current entries at read time: unreadable entry rows, and duplicated surfaces that have no
//! active finding yet. Surface text and match values are never returned; a finding carries
//! only the ids of the entries that share its surface.

use std::collections::{HashMap, HashSet};

use rusqlite::Connection;
use serde::{Deserialize, Serialize, Serializer};

use super::{
    collect_entry_surfaces, list_active_health_findings, read_health_finding, FindingId,
    HealthDetail, HealthFinding, HealthStorageError, HealthSubject, SubjectKey,
};
use crate::write_clock::read_db_clock;

type Result<T> = std::result::Result<T, HealthStorageError>;

/// Input of `narrative_structure_health_list`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StructureHealthListPayload {
    pub project_id: String,
    pub limit: u32,
    /// Canonical hex (64 lowercase digits) of the finding id after which the page starts, if any.
    pub after: Option<String>,
}

/// Input of `narrative_structure_health_detail`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StructureHealthDetailPayload {
    pub project_id: String,
    /// Canonical hex (64 lowercase digits) of the finding id.
    pub finding_id: String,
}

/// One finding as the screen reads it. There is no surface text and no match value here.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindingView {
    #[serde(serialize_with = "serialize_finding_id")]
    pub finding_id: FindingId,
    pub kind: String,
    pub subject_kind: String,
    pub subject_id: Option<String>,
    pub other_rule_id: Option<String>,
    pub state: String,
    pub version: i64,
    /// The decision in effect at the read time; an expired snooze reads as `None`.
    pub disposition: Option<String>,
    pub snoozed_until_ms: Option<i64>,
    /// Ids of the readable entries that share this finding's surface, sorted. Empty when the
    /// surface no longer has two readable entries, or when an unreadable row hid one of them.
    /// Read `related_complete` before taking an empty list to mean that nothing is related.
    pub related_entry_ids: Vec<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthListView {
    pub lineage: String,
    /// Entry rows that could not be read as text or JSON; the check holds while any exist.
    pub unchecked_entry_count: usize,
    /// True when no entry row is unreadable, so every `related_entry_ids` list is complete.
    /// A screen that shows related entries must not present them as complete when this is false.
    pub related_complete: bool,
    /// Duplicated surfaces (two or more readable entries) that have no active finding yet.
    pub unrecorded_count: usize,
    pub findings: Vec<FindingView>,
    #[serde(serialize_with = "serialize_optional_finding_id")]
    pub next_cursor: Option<FindingId>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryView {
    pub version: i64,
    pub change_kind: String,
    pub changed_at_ms: i64,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthDetailView {
    pub lineage: String,
    /// Same meaning as in `HealthListView`.
    pub related_complete: bool,
    pub finding: FindingView,
    pub history: Vec<HistoryView>,
}

/// Reads a finding id from its canonical form: exactly 64 lowercase hex digits, the form the
/// views return. Uppercase, surrounding spaces, a `0x` prefix and any other length are `None`.
pub fn parse_finding_id(text: &str) -> Option<FindingId> {
    if text.len() != 64
        || !text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    hex::decode(text).ok()?.try_into().ok()
}

/// Lists the findings that are active, in id order after `after`, with the counts and the
/// lineage read at the same time. `limit` must be between 1 and 200. Call it inside one read
/// transaction so that every statement sees the same snapshot.
pub fn read_health_list(
    conn: &Connection,
    project_id: &str,
    limit: u32,
    after: Option<&FindingId>,
    now_ms: i64,
) -> Result<HealthListView> {
    let lineage = lineage(conn)?;
    let page = list_active_health_findings(conn, project_id, limit, after, now_ms)?;
    let related = related_index(conn, project_id)?;
    Ok(HealthListView {
        lineage,
        unchecked_entry_count: related.unchecked_entry_count,
        related_complete: related.unchecked_entry_count == 0,
        unrecorded_count: related.unrecorded_count,
        findings: page
            .findings
            .into_iter()
            .map(|finding| finding_view(finding, &related))
            .collect(),
        next_cursor: page.next_cursor,
    })
}

/// Reads one finding with its history. `None` when no finding has this id in the project.
/// The lineage is read first, inside the caller's read transaction.
pub fn read_health_detail(
    conn: &Connection,
    project_id: &str,
    finding_id: &FindingId,
    now_ms: i64,
) -> Result<Option<HealthDetailView>> {
    let lineage = lineage(conn)?;
    let Some(HealthDetail { finding, history }) =
        read_health_finding(conn, project_id, finding_id, now_ms)?
    else {
        return Ok(None);
    };
    let related = related_index(conn, project_id)?;
    Ok(Some(HealthDetailView {
        lineage,
        related_complete: related.unchecked_entry_count == 0,
        finding: finding_view(finding, &related),
        history: history
            .into_iter()
            .map(|item| HistoryView {
                version: item.version,
                change_kind: item.change_kind,
                changed_at_ms: item.changed_at_ms,
            })
            .collect(),
    }))
}

/// The entry ids that share each same-surface finding, plus the two counts. One scan.
struct Related {
    by_finding: HashMap<FindingId, Vec<String>>,
    unchecked_entry_count: usize,
    unrecorded_count: usize,
}

fn related_index(conn: &Connection, project_id: &str) -> Result<Related> {
    let scan =
        collect_entry_surfaces(conn, project_id).map_err(|_| HealthStorageError::Database(None))?;
    let unchecked_entry_count = scan.unchecked_entry_count();
    let recorded = conn
        .prepare(
            "SELECT finding_id FROM narrative_structure_health_findings
              WHERE project_id = ?1 AND kind = 'ambiguous-identity' AND state = 'active'",
        )?
        .query_map([project_id], |row| row.get::<_, FindingId>(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let mut by_finding = HashMap::new();
    let mut unrecorded_count = 0;
    for (surface, mut entries) in scan.surfaces {
        if entries.len() < 2 {
            continue;
        }
        let id = SubjectKey::new(project_id, HealthSubject::AmbiguousIdentity(&surface))?
            .finding_id(project_id);
        if !recorded.contains(&id) {
            unrecorded_count += 1;
        }
        entries.sort();
        by_finding.insert(id, entries);
    }
    Ok(Related {
        by_finding,
        unchecked_entry_count,
        unrecorded_count,
    })
}

fn finding_view(finding: HealthFinding, related: &Related) -> FindingView {
    let related_entry_ids = related
        .by_finding
        .get(&finding.finding_id)
        .cloned()
        .unwrap_or_default();
    FindingView {
        finding_id: finding.finding_id,
        kind: finding.kind,
        subject_kind: finding.subject_kind,
        subject_id: finding.subject_id,
        other_rule_id: finding.other_rule_id,
        state: finding.state,
        version: finding.version,
        disposition: finding.disposition,
        snoozed_until_ms: finding.snoozed_until_ms,
        related_entry_ids,
    }
}

fn lineage(conn: &Connection) -> Result<String> {
    read_db_clock(conn)
        .map(|clock| clock.lineage)
        .map_err(|_| HealthStorageError::ClockUnavailable)
}

fn serialize_finding_id<S: Serializer>(
    id: &FindingId,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    serializer.serialize_str(&hex::encode(id))
}

fn serialize_optional_finding_id<S: Serializer>(
    id: &Option<FindingId>,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    match id {
        Some(id) => serializer.serialize_some(&hex::encode(id)),
        None => serializer.serialize_none(),
    }
}
