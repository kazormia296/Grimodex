//! Internal SQLite storage for structure-health findings and author decisions.

use rusqlite::{params, Connection, OptionalExtension, Row};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

const HISTORY_LIMIT: i64 = 8;
const MAX_INITIAL_VERSION: i64 = 1 << 52;

pub type FindingId = [u8; 32];

pub enum HealthSubject<'a> {
    EntryUnmentionedWithoutEvidence(&'a str),
    GenericSurface(&'a str),
    AmbiguousIdentity(&'a str),
    UnsupportedRelation(&'a str),
    CorrectionConflict(&'a str, &'a str),
}

pub struct HealthBasis<'a> {
    pub detector_version: &'a str,
    pub reason_code: &'a str,
    pub facts: &'a [&'a str],
}

pub enum HealthChange<'a> {
    Present(HealthBasis<'a>),
    Resolved,
}

pub enum HealthDecision {
    Snooze(i64),
    Confirm,
    Dismiss,
    Reopen,
}

#[derive(Debug, PartialEq, Eq)]
pub enum DecisionOutcome {
    Stale,
    Unchanged,
    Applied { version: i64 },
}

#[derive(Debug, PartialEq, Eq)]
pub struct HealthFinding {
    pub finding_id: FindingId,
    pub kind: String,
    pub subject_kind: String,
    pub subject_id: Option<String>,
    pub other_rule_id: Option<String>,
    pub state: String,
    pub version: i64,
    /// Effective disposition at the caller's read time.
    pub disposition: Option<String>,
    /// Stored deadline, including after it has expired.
    pub snoozed_until_ms: Option<i64>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct HealthHistoryItem {
    pub version: i64,
    pub change_kind: String,
    pub changed_at_ms: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct HealthDetail {
    pub finding: HealthFinding,
    pub history: Vec<HealthHistoryItem>,
}

#[derive(Debug)]
pub struct HealthPage {
    pub findings: Vec<HealthFinding>,
    pub next_cursor: Option<FindingId>,
}

#[derive(Debug, thiserror::Error)]
pub enum HealthStorageError {
    #[error("structure health writes require an open transaction")]
    TransactionRequired,
    #[error("structure health cleanup requires foreign keys")]
    ForeignKeysRequired,
    #[error("structure health project or subject is missing")]
    MissingSubject,
    #[error("structure health surface is empty")]
    EmptySurface,
    #[error("structure health rule pair requires distinct rules")]
    DuplicateRule,
    #[error("structure health reason is not registered")]
    UnregisteredReason,
    #[error("structure health snooze deadline must be in the future")]
    InvalidDeadline,
    #[error("structure health page limit must be between 1 and 200")]
    InvalidLimit,
    #[error("structure health version overflow")]
    VersionOverflow,
    #[error("structure health database clock unavailable")]
    ClockUnavailable,
    #[error("structure health database operation failed")]
    Database(Option<rusqlite::ErrorCode>),
}

impl From<rusqlite::Error> for HealthStorageError {
    fn from(error: rusqlite::Error) -> Self {
        // SQLite error text can include data supplied by a trigger.
        Self::Database(error.sqlite_error_code())
    }
}

type Result<T> = std::result::Result<T, HealthStorageError>;

fn hash_fields<'a>(domain: &'a [u8], fields: impl IntoIterator<Item = &'a [u8]>) -> [u8; 32] {
    let mut hash = Sha256::new();
    for field in std::iter::once(domain)
        .chain(std::iter::once(&[1_u8][..]))
        .chain(fields)
    {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field);
    }
    hash.finalize().into()
}

impl HealthBasis<'_> {
    fn digest(&self) -> [u8; 32] {
        let mut facts = self.facts.to_vec();
        facts.sort_unstable();
        facts.dedup();
        hash_fields(
            b"grimodex.structure-health.basis",
            [self.detector_version, self.reason_code]
                .into_iter()
                .chain(facts)
                .map(str::as_bytes),
        )
    }
}

struct SubjectKey<'a> {
    kind: &'static str,
    subject_kind: &'static str,
    subject_id: Option<&'a str>,
    other_rule_id: Option<&'a str>,
    surface_digest: Option<[u8; 32]>,
}

fn normalize_surface(text: &str) -> String {
    text.trim().to_lowercase().nfc().collect()
}

impl<'a> SubjectKey<'a> {
    fn new(project_id: &str, subject: HealthSubject<'a>) -> Result<Self> {
        let (kind, subject_kind, subject_id, other_rule_id, surface_digest) = match subject {
            HealthSubject::EntryUnmentionedWithoutEvidence(id) => (
                "entry-unmentioned-without-evidence",
                "entry",
                Some(id),
                None,
                None,
            ),
            HealthSubject::GenericSurface(id) => ("generic-surface", "entry", Some(id), None, None),
            HealthSubject::AmbiguousIdentity(text) => {
                let normalized = normalize_surface(text);
                if normalized.is_empty() {
                    return Err(HealthStorageError::EmptySurface);
                }
                let digest = hash_fields(
                    b"grimodex.structure-health.surface",
                    [project_id.as_bytes(), normalized.as_bytes()],
                );
                (
                    "ambiguous-identity",
                    "entry-surface",
                    None,
                    None,
                    Some(digest),
                )
            }
            HealthSubject::UnsupportedRelation(id) => {
                ("unsupported-relation", "relation", Some(id), None, None)
            }
            HealthSubject::CorrectionConflict(left, right) => {
                if left == right {
                    return Err(HealthStorageError::DuplicateRule);
                }
                let (first, second) = if left < right {
                    (left, right)
                } else {
                    (right, left)
                };
                (
                    "correction-conflict",
                    "correction-rule-pair",
                    Some(first),
                    Some(second),
                    None,
                )
            }
        };
        Ok(Self {
            kind,
            subject_kind,
            subject_id,
            other_rule_id,
            surface_digest,
        })
    }

    fn finding_id(&self, project_id: &str) -> FindingId {
        hash_fields(
            b"grimodex.structure-health.finding",
            [
                project_id.as_bytes(),
                self.kind.as_bytes(),
                self.subject_kind.as_bytes(),
                self.subject_id.unwrap_or_default().as_bytes(),
                self.other_rule_id.unwrap_or_default().as_bytes(),
                self.surface_digest
                    .as_ref()
                    .map_or(&[][..], |digest| digest.as_slice()),
            ],
        )
    }

    fn validate_subject(&self, conn: &Connection, project_id: &str) -> Result<()> {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)
               AND CASE ?2
                   WHEN 'entry' THEN EXISTS(
                       SELECT 1 FROM codex_entries WHERE project_id = ?1 AND id = ?3)
                   WHEN 'relation' THEN EXISTS(
                       SELECT 1 FROM codex_relations WHERE project_id = ?1 AND id = ?3)
                   WHEN 'correction-rule-pair' THEN EXISTS(
                       SELECT 1 FROM identity_correction_rule_revisions
                        WHERE project_id = ?1 AND rule_id = ?3)
                   AND EXISTS(
                       SELECT 1 FROM identity_correction_rule_revisions
                        WHERE project_id = ?1 AND rule_id = ?4)
                   WHEN 'entry-surface' THEN 1
                   ELSE 0 END",
            params![
                project_id,
                self.subject_kind,
                self.subject_id,
                self.other_rule_id
            ],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(HealthStorageError::MissingSubject);
        }
        Ok(())
    }
}

#[derive(Default)]
struct EntrySurfaceScan {
    surfaces: HashMap<String, Vec<String>>,
    unchecked_entries: usize,
}

impl EntrySurfaceScan {
    fn unchecked_entry_count(&self) -> usize {
        self.unchecked_entries
    }
}

fn collect_entry_surfaces(conn: &Connection, project_id: &str) -> anyhow::Result<EntrySurfaceScan> {
    fn aliases(raw: Option<String>) -> serde_json::Result<Vec<String>> {
        match raw {
            Some(raw) if !raw.trim().is_empty() => serde_json::from_str(&raw),
            _ => Ok(Vec::new()),
        }
    }

    fn read_entry(row: &Row<'_>) -> anyhow::Result<(String, HashSet<String>)> {
        let id: String = row.get(0)?;
        let mut names: HashSet<_> = aliases(row.get(2)?)?
            .iter()
            .map(|alias| normalize_surface(alias))
            .collect();
        for excluded in aliases(row.get(3)?)? {
            names.remove(&normalize_surface(&excluded));
        }
        names.insert(normalize_surface(&row.get::<_, String>(1)?));
        Ok((id, names))
    }

    let mut stmt = conn.prepare(
        "SELECT id, name, aliases, excluded_aliases FROM codex_entries WHERE project_id = ?1",
    )?;
    let mut rows = stmt.query([project_id])?;
    let mut scan = EntrySurfaceScan::default();
    while let Some(row) = rows.next()? {
        let Ok((id, names)) = read_entry(row) else {
            scan.unchecked_entries += 1;
            continue;
        };
        for name in names.into_iter().filter(|name| !name.is_empty()) {
            scan.surfaces.entry(name).or_default().push(id.clone());
        }
    }
    Ok(scan)
}

fn detect_same_surfaces_in_tx(
    conn: &Connection,
    project_id: &str,
    now_ms: i64,
) -> anyhow::Result<()> {
    require_transaction(conn)?;
    let scan = collect_entry_surfaces(conn, project_id)?;
    let unchecked_entry_count = scan.unchecked_entry_count();
    // A partial match set could change the basis or resolve a finding, clearing a decision.
    if unchecked_entry_count != 0 {
        tracing::warn!(unchecked_entry_count, "same-surface check skipped");
        return Ok(());
    }
    let mut previous = conn
        .prepare(
            "SELECT finding_id FROM narrative_structure_health_findings
              WHERE project_id = ?1 AND kind = 'ambiguous-identity' AND state = 'active'",
        )?
        .query_map([project_id], |row| row.get::<_, FindingId>(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    for (surface, entries) in scan.surfaces {
        if entries.len() < 2 {
            continue;
        }
        let id = record_health_change_in_tx(
            conn,
            project_id,
            HealthSubject::AmbiguousIdentity(&surface),
            HealthChange::Present(HealthBasis {
                detector_version: "1",
                reason_code: "surface-matches-multiple-entries",
                facts: &entries.iter().map(String::as_str).collect::<Vec<_>>(),
            }),
            now_ms,
        )?;
        previous.remove(&id);
    }
    // The surface may no longer exist. Use the stored-ID path of HealthChange::Resolved.
    for id in previous {
        resolve_health_finding_in_tx(conn, project_id, &id, now_ms)?;
    }
    Ok(())
}

impl crate::Database {
    /// The caller still owns the writer connection, but the entry save is already durable.
    pub(crate) fn check_same_surfaces_after_commit(&self, conn: &mut Connection, project_id: &str) {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            crate::narrative_extraction::with_immediate_transaction(&mut *conn, |conn| {
                detect_same_surfaces_in_tx(
                    conn,
                    project_id,
                    chrono::Utc::now().timestamp_millis(),
                )?;
                #[cfg(all(test, feature = "test-failpoints"))]
                if tests::FAIL_SURFACE_CHECK.replace(false) {
                    anyhow::bail!("same-surface check failpoint");
                }
                #[cfg(all(test, feature = "test-failpoints"))]
                if tests::PANIC_SURFACE_CHECK.replace(false) {
                    panic!("same-surface check panic failpoint");
                }
                Ok(())
            })
        }));
        if !matches!(result, Ok(Ok(()))) {
            if !conn.is_autocommit() {
                self.quarantine_connection("structure health transaction cleanup failed");
            }
            tracing::warn!("same-surface check failed after Codex save");
        }
    }
}

pub(crate) fn require_transaction(conn: &Connection) -> Result<()> {
    if conn.is_autocommit() {
        return Err(HealthStorageError::TransactionRequired);
    }
    Ok(())
}

fn next_version(version: i64) -> Result<i64> {
    version
        .checked_add(1)
        .ok_or(HealthStorageError::VersionOverflow)
}

/// Returns the scoped finding ID, including when resolving an absent finding.
/// Detectors must record `Resolved` at deletion, in the same transaction or a
/// gap-free ordered change stream. Pruning cannot record an intervening deletion.
///
/// New versions start at a random value in `1..=2^52`, independent of the history timestamp.
pub fn record_health_change_in_tx(
    conn: &Connection,
    project_id: &str,
    subject: HealthSubject<'_>,
    change: HealthChange<'_>,
    now_ms: i64,
) -> Result<FindingId> {
    require_transaction(conn)?;
    let key = SubjectKey::new(project_id, subject)?;
    let finding_id = key.finding_id(project_id);
    let HealthChange::Present(basis) = change else {
        resolve_health_finding_in_tx(conn, project_id, &finding_id, now_ms)?;
        return Ok(finding_id);
    };
    key.validate_subject(conn, project_id)?;
    // Stage 2 checks reason codes against the registry only for ambiguous-identity.
    // entry-unmentioned-without-evidence, generic-surface, unsupported-relation and
    // correction-conflict are outside the scope of this check.
    if key.kind == "ambiguous-identity" {
        crate::narrative_extraction::bundled_finding_rule_registry()
            .and_then(|registry| {
                registry
                    .resolve("narrative.health.ambiguous-identity", 1)?
                    .validate_reason_code(basis.reason_code)
            })
            .map_err(|_| HealthStorageError::UnregisteredReason)?;
    }
    let basis = basis.digest();
    let current: Option<(i64, bool, [u8; 32])> = conn
        .query_row(
            "SELECT version, state = 'active', basis_digest
           FROM narrative_structure_health_findings WHERE project_id = ?1 AND finding_id = ?2",
            params![project_id, finding_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let (version, change_kind) = match current {
        None => {
            let random = uuid::Uuid::new_v4().as_u128() as i64;
            ((random & (MAX_INITIAL_VERSION - 1)) + 1, "opened")
        }
        Some((_, true, old)) if old == basis => return Ok(finding_id),
        Some((version, true, _)) => (next_version(version)?, "changed"),
        Some((version, false, _)) => (next_version(version)?, "recurred"),
    };

    let update_finding = || {
        conn.execute(
            "INSERT INTO narrative_structure_health_findings
                (project_id, finding_id, kind, subject_kind, subject_id, other_rule_id,
                 surface_digest, basis_digest, state, version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'active', ?9)
             ON CONFLICT (project_id, finding_id) DO UPDATE SET
                 basis_digest = excluded.basis_digest, state = 'active',
                 version = excluded.version, disposition = NULL, snoozed_until_ms = NULL",
            params![
                project_id,
                finding_id,
                key.kind,
                key.subject_kind,
                key.subject_id,
                key.other_rule_id,
                key.surface_digest,
                basis,
                version,
            ],
        )
    };
    write_health_change(
        conn,
        project_id,
        &finding_id,
        version,
        change_kind,
        now_ms,
        update_finding,
    )?;
    Ok(finding_id)
}

/// Resolves an active finding by its stored ID, even after its subject has disappeared.
pub fn resolve_health_finding_in_tx(
    conn: &Connection,
    project_id: &str,
    finding_id: &FindingId,
    now_ms: i64,
) -> Result<()> {
    require_transaction(conn)?;
    let version: Option<i64> = conn
        .query_row(
            "SELECT version FROM narrative_structure_health_findings
              WHERE project_id = ?1 AND finding_id = ?2 AND state = 'active'",
            params![project_id, finding_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(version) = version else {
        return Ok(());
    };
    let version = next_version(version)?;
    let update_finding = || {
        conn.execute(
            "UPDATE narrative_structure_health_findings
                SET state = 'resolved', version = ?3, disposition = NULL, snoozed_until_ms = NULL
              WHERE project_id = ?1 AND finding_id = ?2 AND state = 'active'",
            params![project_id, finding_id, version],
        )
    };
    write_health_change(
        conn,
        project_id,
        finding_id,
        version,
        "resolved",
        now_ms,
        update_finding,
    )
}

pub(crate) fn resolve_deleted_health_subjects_in_tx<'a>(
    conn: &Connection,
    project_id: &str,
    subject_kind: &str,
    subject_ids: impl IntoIterator<Item = &'a str>,
    now_ms: i64,
) -> Result<()> {
    require_transaction(conn)?;
    let other_kind = match subject_kind {
        "entry" => "entry-surface",
        "entry-surface" | "relation" => subject_kind,
        _ => return Ok(()),
    };
    let mut ids: Vec<_> = subject_ids.into_iter().collect();
    ids.sort_unstable();
    ids.dedup();

    const SUBJECT_ID_CHUNK_SIZE: usize = 400;
    for chunk in ids.chunks(SUBJECT_ID_CHUNK_SIZE) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT finding_id FROM narrative_structure_health_findings
              WHERE project_id = ? AND state = 'active' AND subject_kind IN (?, ?)
                AND subject_id IN ({placeholders})"
        );
        let mut stmt = conn.prepare_cached(&sql)?;
        let values = [project_id, subject_kind, other_kind]
            .into_iter()
            .chain(chunk.iter().copied());
        let finding_ids = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                row.get::<_, FindingId>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for finding_id in finding_ids {
            resolve_health_finding_in_tx(conn, project_id, &finding_id, now_ms)?;
        }
    }
    Ok(())
}

fn write_health_change(
    conn: &Connection,
    project_id: &str,
    finding_id: &FindingId,
    version: i64,
    change_kind: &str,
    now_ms: i64,
    update_finding: impl FnOnce() -> rusqlite::Result<usize>,
) -> Result<()> {
    // Keep the row and history atomic even if the caller handles the error and commits.
    conn.execute_batch("SAVEPOINT structure_health_change")?;
    let write = || -> rusqlite::Result<()> {
        update_finding()?;
        conn.execute(
            "INSERT INTO narrative_structure_health_changes
                (project_id, finding_id, version, change_kind, changed_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![project_id, finding_id, version, change_kind, now_ms],
        )?;
        conn.execute(
            "DELETE FROM narrative_structure_health_changes
              WHERE project_id = ?1 AND finding_id = ?2 AND version IN (
                  SELECT version FROM narrative_structure_health_changes
                   WHERE project_id = ?1 AND finding_id = ?2
                   ORDER BY version DESC LIMIT -1 OFFSET ?3
              )",
            params![project_id, finding_id, HISTORY_LIMIT],
        )?;
        conn.execute_batch("RELEASE structure_health_change")
    };
    if let Err(error) = write() {
        if !conn.is_autocommit() {
            conn.execute_batch(
                "ROLLBACK TO structure_health_change; RELEASE structure_health_change",
            )?;
        }
        return Err(error.into());
    }
    Ok(())
}

/// Removes findings whose stored object IDs have left the project, using FK cascades.
/// This only sees currently missing subjects. Detectors must record deletions as `Resolved`.
pub fn prune_missing_health_subjects_in_tx(conn: &Connection, project_id: &str) -> Result<usize> {
    require_transaction(conn)?;
    if !conn.pragma_query_value(None, "foreign_keys", |row| row.get::<_, bool>(0))? {
        return Err(HealthStorageError::ForeignKeysRequired);
    }
    // Trash removes the live Codex row. Retirement keeps the rule's revisions.
    Ok(conn.execute(
        "DELETE FROM narrative_structure_health_findings AS finding
          WHERE project_id = ?1 AND CASE subject_kind
            WHEN 'entry' THEN NOT EXISTS(
                SELECT 1 FROM codex_entries WHERE project_id = ?1 AND id = finding.subject_id)
            WHEN 'relation' THEN NOT EXISTS(
                SELECT 1 FROM codex_relations WHERE project_id = ?1 AND id = finding.subject_id)
            WHEN 'correction-rule-pair' THEN NOT EXISTS(
                SELECT 1 FROM identity_correction_rule_revisions
                 WHERE project_id = ?1 AND rule_id = finding.subject_id)
             OR NOT EXISTS(
                SELECT 1 FROM identity_correction_rule_revisions
                 WHERE project_id = ?1 AND rule_id = finding.other_rule_id)
            ELSE 0 END",
        [project_id],
    )?)
}

pub fn apply_health_decision_in_tx(
    conn: &Connection,
    project_id: &str,
    finding_id: &FindingId,
    expected_version: i64,
    expected_lineage: &str,
    decision: HealthDecision,
    now_ms: i64,
) -> Result<DecisionOutcome> {
    require_transaction(conn)?;
    let clock = crate::read_db_clock(conn).map_err(|_| HealthStorageError::ClockUnavailable)?;
    if clock.lineage != expected_lineage {
        return Ok(DecisionOutcome::Stale);
    }
    let current: Option<(Option<String>, Option<i64>)> = conn
        .query_row(
            "SELECT disposition, snoozed_until_ms FROM narrative_structure_health_findings
          WHERE project_id = ?1 AND finding_id = ?2 AND version = ?3 AND state = 'active'",
            params![project_id, finding_id, expected_version],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((disposition, deadline)) = current else {
        return Ok(DecisionOutcome::Stale);
    };
    let desired = match decision {
        HealthDecision::Snooze(until) if until > now_ms => (Some("snoozed"), Some(until)),
        HealthDecision::Snooze(_) => return Err(HealthStorageError::InvalidDeadline),
        HealthDecision::Confirm => (Some("confirmed"), None),
        HealthDecision::Dismiss => (Some("dismissed"), None),
        HealthDecision::Reopen => (None, None),
    };
    if (disposition.as_deref(), deadline) == desired {
        return Ok(DecisionOutcome::Unchanged);
    }
    let version = next_version(expected_version)?;
    let updated = conn.execute(
        "UPDATE narrative_structure_health_findings
            SET disposition = ?3, snoozed_until_ms = ?4, version = ?5
          WHERE project_id = ?1 AND finding_id = ?2 AND version = ?6 AND state = 'active'",
        params![
            project_id,
            finding_id,
            desired.0,
            desired.1,
            version,
            expected_version
        ],
    )?;
    if updated != 1 {
        return Ok(DecisionOutcome::Stale);
    }
    Ok(DecisionOutcome::Applied { version })
}

fn read_finding(row: &Row<'_>, now_ms: i64) -> rusqlite::Result<HealthFinding> {
    let snoozed_until_ms: Option<i64> = row.get(8)?;
    Ok(HealthFinding {
        finding_id: row.get(0)?,
        kind: row.get(1)?,
        subject_kind: row.get(2)?,
        subject_id: row.get(3)?,
        other_rule_id: row.get(4)?,
        state: row.get(5)?,
        version: row.get(6)?,
        disposition: if snoozed_until_ms.is_some_and(|until| now_ms >= until) {
            None
        } else {
            row.get(7)?
        },
        snoozed_until_ms,
    })
}

pub fn read_health_finding(
    conn: &Connection,
    project_id: &str,
    finding_id: &FindingId,
    now_ms: i64,
) -> Result<Option<HealthDetail>> {
    let mut stmt = conn.prepare(
        "SELECT f.finding_id, f.kind, f.subject_kind, f.subject_id, f.other_rule_id, f.state,
                f.version, f.disposition, f.snoozed_until_ms,
                c.version, c.change_kind, c.changed_at_ms
           FROM narrative_structure_health_findings f
           LEFT JOIN narrative_structure_health_changes c
             ON c.project_id = f.project_id AND c.finding_id = f.finding_id
          WHERE f.project_id = ?1 AND f.finding_id = ?2
          ORDER BY c.version DESC LIMIT ?3",
    )?;
    let mut rows = stmt.query(params![project_id, finding_id, HISTORY_LIMIT])?;
    let Some(mut row) = rows.next()? else {
        return Ok(None);
    };
    let finding = read_finding(row, now_ms)?;
    let mut history = Vec::new();
    loop {
        if let Some(version) = row.get(9)? {
            history.push(HealthHistoryItem {
                version,
                change_kind: row.get(10)?,
                changed_at_ms: row.get(11)?,
            });
        }
        let Some(next) = rows.next()? else { break };
        row = next;
    }
    Ok(Some(HealthDetail { finding, history }))
}

/// Reads active summaries in ID order, starting strictly after the cursor.
pub fn list_active_health_findings(
    conn: &Connection,
    project_id: &str,
    limit: u32,
    after: Option<&FindingId>,
    now_ms: i64,
) -> Result<HealthPage> {
    if !(1..=200).contains(&limit) {
        return Err(HealthStorageError::InvalidLimit);
    }
    let mut stmt = conn.prepare(
        "SELECT finding_id, kind, subject_kind, subject_id, other_rule_id, state,
                version, disposition, snoozed_until_ms
           FROM narrative_structure_health_findings
          WHERE project_id = ?1 AND state = 'active' AND finding_id > COALESCE(?2, X'')
          ORDER BY finding_id LIMIT ?3",
    )?;
    let mut findings = stmt
        .query_map(params![project_id, after, limit + 1], |row| {
            read_finding(row, now_ms)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next_cursor = if findings.len() > limit as usize {
        findings.pop();
        findings.last().map(|finding| finding.finding_id)
    } else {
        None
    };
    Ok(HealthPage {
        findings,
        next_cursor,
    })
}

pub mod decision;
pub mod listing;

#[cfg(test)]
mod tests;
