//! Narrative Engine runtime authority (Release Gate B Foundation).
//!
//! Policy is stored in the Native-owned `narrative_runtime_policy` singleton
//! table (not `app_settings`). Renderer／generic SQL cannot mutate it because
//! the table is an active protected writer. Typed Native setter is the only
//! write path.

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::env;

/// Public error codes returned across N-API / IPC / MCP.
pub const NARRATIVE_ENGINE_DISABLED: &str = "NARRATIVE_ENGINE_DISABLED";
pub const NARRATIVE_REVIEW_ONLY: &str = "NARRATIVE_REVIEW_ONLY";
pub const NARRATIVE_MAINTENANCE_DISABLED: &str = "NARRATIVE_MAINTENANCE_DISABLED";
pub const NARRATIVE_GENERIC_IMPORT_DISABLED: &str = "NARRATIVE_GENERIC_IMPORT_DISABLED";
pub const NARRATIVE_BACKGROUND_AI_DISABLED: &str = "NARRATIVE_BACKGROUND_AI_DISABLED";
pub const NARRATIVE_APPROVAL_REQUIRED: &str = "NARRATIVE_APPROVAL_REQUIRED";
pub const NARRATIVE_RUNTIME_POLICY_CONFLICT: &str = "NARRATIVE_RUNTIME_POLICY_CONFLICT";

const ENV_DISABLE_ENGINE: &str = "GRIMODEX_DISABLE_NARRATIVE_ENGINE";
const ENV_DISABLE_MAINTENANCE: &str = "GRIMODEX_DISABLE_NARRATIVE_MAINTENANCE";
const ENV_DISABLE_GENERIC_IMPORT: &str = "GRIMODEX_DISABLE_GENERIC_IMPORT";
const ENV_DISABLE_BACKGROUND_AI: &str = "GRIMODEX_DISABLE_BACKGROUND_AI";

/// Pre-Foundation shadow keys. Never promoted into Native authority. The Schema 4
/// migration seeds the policy row (`manual-apply` for a workspace opened before
/// Schema 4, `review-only` from Schema 4 on; flags OFF) and deletes these rows if present.
const LEGACY_SETTING_RUNTIME_MODE: &str = "narrative.runtimeMode";
const LEGACY_SETTING_MAINTENANCE_ENABLED: &str = "narrative.maintenanceEnabled";
const LEGACY_SETTING_GENERIC_IMPORT_ENABLED: &str = "narrative.genericImportEnabled";
const LEGACY_SETTING_BACKGROUND_AI_ENABLED: &str = "narrative.backgroundAiEnabled";

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum NarrativeRuntimeMode {
    Disabled,
    #[default]
    ReviewOnly,
    ManualApply,
    Automatic,
}

impl NarrativeRuntimeMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::ReviewOnly => "review-only",
            Self::ManualApply => "manual-apply",
            Self::Automatic => "automatic",
        }
    }

    pub fn parse_fail_closed(raw: &str) -> Self {
        match raw.trim() {
            "disabled" => Self::Disabled,
            "review-only" => Self::ReviewOnly,
            "manual-apply" => Self::ManualApply,
            "automatic" => Self::Automatic,
            _ => Self::ReviewOnly,
        }
    }

    pub fn allows_extraction(self) -> bool {
        !matches!(self, Self::Disabled)
    }

    pub fn allows_proposal_mutation(self) -> bool {
        !matches!(self, Self::Disabled)
    }

    pub fn allows_domain_apply(self) -> bool {
        matches!(self, Self::ManualApply | Self::Automatic)
    }

    pub fn allows_redo(self) -> bool {
        self.allows_domain_apply()
    }

    pub fn allows_undo(self) -> bool {
        true
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NarrativeRuntimePolicy {
    pub runtime_mode: NarrativeRuntimeMode,
    pub maintenance_enabled: bool,
    pub generic_import_enabled: bool,
    pub background_ai_enabled: bool,
    pub version: i64,
    pub hard_disable_engine: bool,
    pub hard_disable_maintenance: bool,
    pub hard_disable_generic_import: bool,
    pub hard_disable_background_ai: bool,
}

impl Default for NarrativeRuntimePolicy {
    fn default() -> Self {
        Self {
            runtime_mode: NarrativeRuntimeMode::ReviewOnly,
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
            version: 0,
            hard_disable_engine: false,
            hard_disable_maintenance: false,
            hard_disable_generic_import: false,
            hard_disable_background_ai: false,
        }
    }
}

impl NarrativeRuntimePolicy {
    pub fn effective_mode(&self) -> NarrativeRuntimeMode {
        if self.hard_disable_engine {
            return NarrativeRuntimeMode::Disabled;
        }
        self.runtime_mode
    }

    pub fn extraction_allowed(&self) -> bool {
        self.effective_mode().allows_extraction()
    }

    pub fn proposal_mutation_allowed(&self) -> bool {
        self.effective_mode().allows_proposal_mutation()
    }

    pub fn domain_apply_allowed(&self) -> bool {
        self.effective_mode().allows_domain_apply()
    }

    pub fn undo_allowed(&self) -> bool {
        true
    }

    pub fn redo_allowed(&self) -> bool {
        self.effective_mode().allows_redo()
    }

    pub fn maintenance_preview_allowed(&self) -> bool {
        if self.hard_disable_engine || self.hard_disable_maintenance {
            return false;
        }
        if !self.effective_mode().allows_extraction() {
            return false;
        }
        self.maintenance_enabled
    }

    pub fn maintenance_mutation_allowed(&self) -> bool {
        self.maintenance_preview_allowed() && self.domain_apply_allowed()
    }

    pub fn generic_import_capture_allowed(&self) -> bool {
        if self.hard_disable_engine || self.hard_disable_generic_import {
            return false;
        }
        if !self.effective_mode().allows_extraction() {
            return false;
        }
        self.generic_import_enabled
    }

    pub fn generic_import_apply_allowed(&self) -> bool {
        self.generic_import_capture_allowed() && self.domain_apply_allowed()
    }

    pub fn background_ai_allowed(&self) -> bool {
        if self.hard_disable_engine || self.hard_disable_background_ai {
            return false;
        }
        matches!(self.effective_mode(), NarrativeRuntimeMode::Automatic)
            && self.background_ai_enabled
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetNarrativeRuntimePolicyInput {
    pub expected_version: i64,
    pub runtime_mode: String,
    pub maintenance_enabled: bool,
    pub generic_import_enabled: bool,
    pub background_ai_enabled: bool,
}

fn env_flag_enabled(name: &str) -> bool {
    match env::var(name) {
        Ok(value) => {
            let trimmed = value.trim();
            trimmed == "1"
                || trimmed.eq_ignore_ascii_case("true")
                || trimmed.eq_ignore_ascii_case("yes")
                || trimmed.eq_ignore_ascii_case("on")
        }
        Err(_) => false,
    }
}

/// Stage 1 defaults with current process env hard-disable flags applied.
/// Used for every fail-closed branch (missing table／row／query／corrupt values).
fn fail_closed_policy_with_env() -> NarrativeRuntimePolicy {
    NarrativeRuntimePolicy {
        hard_disable_engine: env_flag_enabled(ENV_DISABLE_ENGINE),
        hard_disable_maintenance: env_flag_enabled(ENV_DISABLE_MAINTENANCE),
        hard_disable_generic_import: env_flag_enabled(ENV_DISABLE_GENERIC_IMPORT),
        hard_disable_background_ai: env_flag_enabled(ENV_DISABLE_BACKGROUND_AI),
        ..NarrativeRuntimePolicy::default()
    }
}

/// INTEGER flags must be exactly 0 or 1. Any other value fails closed to OFF.
fn parse_sql_bool_flag(raw: i64) -> bool {
    raw == 1
}

fn deny(code: &str, detail: &str) -> anyhow::Error {
    anyhow::anyhow!("{code}: {detail}")
}

fn table_exists(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1
        )",
        [table],
        |row| row.get::<_, i64>(0),
    )
    .ok()
    .is_some_and(|exists| exists != 0)
}

fn delete_legacy_app_settings_shadow_keys(conn: &Connection) -> anyhow::Result<()> {
    if !table_exists(conn, "app_settings") {
        return Ok(());
    }
    conn.execute(
        "DELETE FROM app_settings
          WHERE key IN (?1, ?2, ?3, ?4)",
        rusqlite::params![
            LEGACY_SETTING_RUNTIME_MODE,
            LEGACY_SETTING_MAINTENANCE_ENABLED,
            LEGACY_SETTING_GENERIC_IMPORT_ENABLED,
            LEGACY_SETTING_BACKGROUND_AI_ENABLED,
        ],
    )?;
    Ok(())
}

/// 方針の表を導入した移行（SCHEMA 4）の版。これより前の版で開いた作業場（新規は 0、
/// 公開版は 2）は、行を作る時の初期値を `manual-apply` にする。それ以降の版で行が無い
/// 作業場（作り直した記録）は、従来どおり `review-only` で作る。
pub(crate) const POLICY_INTRODUCED_SCHEMA_VERSION: i32 = 4;

/// Ensure singleton row exists. Idempotent; safe during migrate and open.
///
/// Never promotes legacy `app_settings` values into Native authority — no public
/// release treated those keys as authority. The Schema 4 migration seeds
/// `manual-apply` for a workspace opened before Schema 4 and `review-only` for one
/// opened at Schema 4 or later (see `ensure_narrative_runtime_policy_row_for_migration`),
/// with flags OFF, and deletes any shadow rows.
///
/// 移行以外の呼び出し（保存の経路など）は、この既定（`review-only`）で行を作る。
pub fn ensure_narrative_runtime_policy_row(conn: &Connection) -> anyhow::Result<()> {
    ensure_narrative_runtime_policy_row_with_initial_mode(conn, NarrativeRuntimeMode::ReviewOnly)
}

/// 移行の DDL から、開く前の user_version（`opened_schema_version`）に応じた初期値で行を作る。
/// 行が既にあれば何もしない（既存の設定は変えない）。
pub(crate) fn ensure_narrative_runtime_policy_row_for_migration(
    conn: &Connection,
    opened_schema_version: i32,
) -> anyhow::Result<()> {
    let initial = if opened_schema_version < POLICY_INTRODUCED_SCHEMA_VERSION {
        NarrativeRuntimeMode::ManualApply
    } else {
        NarrativeRuntimeMode::ReviewOnly
    };
    ensure_narrative_runtime_policy_row_with_initial_mode(conn, initial)
}

fn ensure_narrative_runtime_policy_row_with_initial_mode(
    conn: &Connection,
    initial: NarrativeRuntimeMode,
) -> anyhow::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS narrative_runtime_policy (
            singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
            runtime_mode TEXT NOT NULL DEFAULT 'review-only'
              CHECK (runtime_mode IN ('disabled','review-only','manual-apply','automatic')),
            maintenance_enabled INTEGER NOT NULL DEFAULT 0
              CHECK (maintenance_enabled IN (0, 1)),
            generic_import_enabled INTEGER NOT NULL DEFAULT 0
              CHECK (generic_import_enabled IN (0, 1)),
            background_ai_enabled INTEGER NOT NULL DEFAULT 0
              CHECK (background_ai_enabled IN (0, 1)),
            version INTEGER NOT NULL DEFAULT 1
        );",
    )?;

    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM narrative_runtime_policy WHERE singleton_id = 1)",
        [],
        |row| row.get(0),
    )?;
    if exists == 0 {
        match initial {
            NarrativeRuntimeMode::ManualApply => {
                conn.execute(
                    "INSERT INTO narrative_runtime_policy (
                        singleton_id, runtime_mode, maintenance_enabled,
                        generic_import_enabled, background_ai_enabled, version
                     ) VALUES (1, 'manual-apply', 0, 0, 0, 1)",
                    [],
                )?;
            }
            _ => {
                conn.execute(
                    "INSERT INTO narrative_runtime_policy (
                        singleton_id, runtime_mode, maintenance_enabled,
                        generic_import_enabled, background_ai_enabled, version
                     ) VALUES (1, 'review-only', 0, 0, 0, 1)",
                    [],
                )?;
            }
        }
    }

    delete_legacy_app_settings_shadow_keys(conn)?;
    Ok(())
}

fn load_stored_policy(conn: &Connection) -> NarrativeRuntimePolicy {
    if !table_exists(conn, "narrative_runtime_policy") {
        return fail_closed_policy_with_env();
    }
    let loaded = conn.query_row(
        "SELECT runtime_mode, maintenance_enabled, generic_import_enabled,
                background_ai_enabled, version
           FROM narrative_runtime_policy
          WHERE singleton_id = 1",
        [],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
            ))
        },
    );
    match loaded {
        Ok((mode, maintenance, generic_import, background_ai, version)) => NarrativeRuntimePolicy {
            runtime_mode: NarrativeRuntimeMode::parse_fail_closed(&mode),
            maintenance_enabled: parse_sql_bool_flag(maintenance),
            generic_import_enabled: parse_sql_bool_flag(generic_import),
            background_ai_enabled: parse_sql_bool_flag(background_ai),
            version,
            hard_disable_engine: env_flag_enabled(ENV_DISABLE_ENGINE),
            hard_disable_maintenance: env_flag_enabled(ENV_DISABLE_MAINTENANCE),
            hard_disable_generic_import: env_flag_enabled(ENV_DISABLE_GENERIC_IMPORT),
            hard_disable_background_ai: env_flag_enabled(ENV_DISABLE_BACKGROUND_AI),
        },
        Err(_) => fail_closed_policy_with_env(),
    }
}

/// Load workspace Narrative policy. Missing table／row／corrupt values fail closed.
pub fn load_narrative_runtime_policy(conn: &Connection) -> NarrativeRuntimePolicy {
    load_stored_policy(conn)
}

pub fn load_narrative_runtime_policy_from_db(
    db: &crate::Database,
) -> anyhow::Result<NarrativeRuntimePolicy> {
    db.with_conn(|conn| Ok(load_narrative_runtime_policy(conn)))
}

pub fn set_narrative_runtime_policy(
    db: &crate::Database,
    input: SetNarrativeRuntimePolicyInput,
) -> anyhow::Result<NarrativeRuntimePolicy> {
    db.with_conn(|conn| set_narrative_runtime_policy_in_tx(conn, &input))
}

pub fn set_narrative_runtime_policy_in_tx(
    conn: &Connection,
    input: &SetNarrativeRuntimePolicyInput,
) -> anyhow::Result<NarrativeRuntimePolicy> {
    ensure_narrative_runtime_policy_row(conn)?;
    if input.expected_version < 0 {
        return Err(deny(
            NARRATIVE_RUNTIME_POLICY_CONFLICT,
            "expected_version must be a non-negative integer",
        ));
    }
    let mode = NarrativeRuntimeMode::parse_fail_closed(&input.runtime_mode);
    // Unknown modes collapse for reads, but typed setter must reject unknowns
    // so callers cannot accidentally persist garbage.
    if mode.as_str() != input.runtime_mode.trim() {
        return Err(deny(
            NARRATIVE_RUNTIME_POLICY_CONFLICT,
            "unknown runtime mode",
        ));
    }

    let updated = conn.execute(
        "UPDATE narrative_runtime_policy
            SET runtime_mode = ?1,
                maintenance_enabled = ?2,
                generic_import_enabled = ?3,
                background_ai_enabled = ?4,
                version = version + 1
          WHERE singleton_id = 1 AND version = ?5",
        rusqlite::params![
            mode.as_str(),
            i64::from(input.maintenance_enabled),
            i64::from(input.generic_import_enabled),
            i64::from(input.background_ai_enabled),
            input.expected_version,
        ],
    )?;
    if updated != 1 {
        return Err(deny(
            NARRATIVE_RUNTIME_POLICY_CONFLICT,
            "runtime policy version conflict",
        ));
    }
    Ok(load_narrative_runtime_policy(conn))
}

pub fn require_narrative_extraction_allowed(conn: &Connection) -> anyhow::Result<()> {
    let policy = load_narrative_runtime_policy(conn);
    if policy.hard_disable_engine || !policy.extraction_allowed() {
        return Err(deny(
            NARRATIVE_ENGINE_DISABLED,
            "narrative extraction is disabled by runtime policy",
        ));
    }
    Ok(())
}

pub fn require_narrative_apply_allowed(conn: &Connection) -> anyhow::Result<()> {
    let policy = load_narrative_runtime_policy(conn);
    if policy.hard_disable_engine {
        return Err(deny(
            NARRATIVE_ENGINE_DISABLED,
            "narrative engine hard-disabled",
        ));
    }
    if !policy.domain_apply_allowed() {
        return Err(deny(
            NARRATIVE_REVIEW_ONLY,
            "domain apply requires manual-apply or automatic runtime mode",
        ));
    }
    Ok(())
}

pub fn require_narrative_redo_allowed(conn: &Connection) -> anyhow::Result<()> {
    require_narrative_apply_allowed(conn)
}

pub fn require_narrative_undo_allowed(_conn: &Connection) -> anyhow::Result<()> {
    Ok(())
}

pub fn require_narrative_maintenance_preview_allowed(conn: &Connection) -> anyhow::Result<()> {
    let policy = load_narrative_runtime_policy(conn);
    if !policy.maintenance_preview_allowed() {
        return Err(deny(
            NARRATIVE_MAINTENANCE_DISABLED,
            "narrative maintenance preview is disabled",
        ));
    }
    Ok(())
}

pub fn require_narrative_maintenance_mutation_allowed(conn: &Connection) -> anyhow::Result<()> {
    let policy = load_narrative_runtime_policy(conn);
    if !policy.maintenance_mutation_allowed() {
        return Err(deny(
            NARRATIVE_MAINTENANCE_DISABLED,
            "narrative maintenance mutation requires apply-capable mode",
        ));
    }
    Ok(())
}

/// Backward-compatible name: preview-only. Mutation callers must use
/// [`require_narrative_maintenance_mutation_allowed`].
pub fn require_narrative_maintenance_allowed(conn: &Connection) -> anyhow::Result<()> {
    require_narrative_maintenance_preview_allowed(conn)
}

pub fn require_generic_import_capture_allowed(conn: &Connection) -> anyhow::Result<()> {
    let policy = load_narrative_runtime_policy(conn);
    if !policy.generic_import_capture_allowed() {
        return Err(deny(
            NARRATIVE_GENERIC_IMPORT_DISABLED,
            "generic import capture is disabled",
        ));
    }
    Ok(())
}

pub fn require_generic_import_apply_allowed(conn: &Connection) -> anyhow::Result<()> {
    require_generic_import_capture_allowed(conn)?;
    require_narrative_apply_allowed(conn)?;
    Ok(())
}

/// Backward-compatible name: capture-only.
pub fn require_generic_import_allowed(conn: &Connection) -> anyhow::Result<()> {
    require_generic_import_capture_allowed(conn)
}

pub fn require_background_ai_allowed(conn: &Connection) -> anyhow::Result<()> {
    let policy = load_narrative_runtime_policy(conn);
    if !policy.background_ai_allowed() {
        return Err(deny(
            NARRATIVE_BACKGROUND_AI_DISABLED,
            "background AI is disabled",
        ));
    }
    Ok(())
}

/// DB-bound apply authority gate for one proposal revision.
///
/// Loads Proposal／revision／decision from the same connection. Renderer-supplied
/// decision strings are never trusted. Schema keys are proposal-scoped:
/// `narrative_proposals.current_revision_id` and `narrative_proposal_decisions.decision`.
pub fn require_manual_apply_authority_in_tx(
    conn: &Connection,
    proposal_set_id: &str,
    proposal_id: &str,
    expected_revision_id: &str,
) -> anyhow::Result<()> {
    validate_narrative_apply_authority_in_tx(
        conn,
        proposal_set_id,
        &[(proposal_id.to_string(), expected_revision_id.to_string())],
    )
}

/// Validate every application against Runtime Policy + DB Decision authority.
/// The latest decision of each application must be a human approval of the
/// current revision.
pub fn validate_narrative_apply_authority_in_tx(
    conn: &Connection,
    proposal_set_id: &str,
    applications: &[(String, String)],
) -> anyhow::Result<()> {
    require_narrative_apply_allowed(conn)?;

    if proposal_set_id.trim().is_empty() {
        return Err(deny(
            NARRATIVE_APPROVAL_REQUIRED,
            "proposal set is required",
        ));
    }
    if applications.is_empty() {
        return Err(deny(
            NARRATIVE_APPROVAL_REQUIRED,
            "at least one approved application is required",
        ));
    }

    for table in [
        "narrative_proposal_sets",
        "narrative_proposals",
        "narrative_proposal_revisions",
        "narrative_proposal_decisions",
    ] {
        if !table_exists(conn, table) {
            return Err(deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "narrative proposal authority tables are unavailable",
            ));
        }
    }

    let set_exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM narrative_proposal_sets WHERE id = ?1)",
        [proposal_set_id],
        |row| row.get(0),
    )?;
    if set_exists == 0 {
        return Err(deny(
            NARRATIVE_APPROVAL_REQUIRED,
            "proposal set was not found",
        ));
    }

    for (proposal_id, expected_revision_id) in applications {
        if proposal_id.trim().is_empty() || expected_revision_id.trim().is_empty() {
            return Err(deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "proposal and revision are required",
            ));
        }

        let row: Result<(String, Option<String>), rusqlite::Error> = conn.query_row(
            "SELECT status, current_revision_id
               FROM narrative_proposals
              WHERE id = ?1 AND proposal_set_id = ?2",
            rusqlite::params![proposal_id, proposal_set_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        let (status, current_revision_id) = row.map_err(|_| {
            deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "proposal was not found in proposal set",
            )
        })?;

        if status != "approved" {
            return Err(deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "proposal must be approved",
            ));
        }
        if current_revision_id.as_deref() != Some(expected_revision_id.as_str()) {
            return Err(deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "proposal revision is stale",
            ));
        }

        let revision_belongs: i64 = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM narrative_proposal_revisions
                 WHERE id = ?1 AND proposal_id = ?2
            )",
            rusqlite::params![expected_revision_id, proposal_id],
            |row| row.get(0),
        )?;
        if revision_belongs == 0 {
            return Err(deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "revision does not belong to proposal",
            ));
        }

        let decision = conn.query_row(
            "SELECT decision, revision_id, actor_kind
               FROM narrative_proposal_decisions
              WHERE proposal_id = ?1
              ORDER BY created_at DESC, rowid DESC
              LIMIT 1",
            [proposal_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        );
        let (decision, decision_revision_id, decision_actor_kind) = decision.map_err(|_| {
            deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "no decision exists for proposal",
            )
        })?;

        if decision != "approved" {
            return Err(deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "latest decision must be approved",
            ));
        }
        if decision_revision_id != *expected_revision_id {
            return Err(deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "decision does not match current proposal revision",
            ));
        }
        if decision_actor_kind != "human" {
            return Err(deny(
                NARRATIVE_APPROVAL_REQUIRED,
                "latest approval must be made by a human",
            ));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Database;
    use std::sync::{Mutex, OnceLock};

    fn env_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    fn open_db() -> Database {
        crate::test_support::current_schema_memory().expect("current-schema fixture")
    }

    #[test]
    fn missing_policy_row_fail_closed_to_review_only_defaults() {
        let db = open_db();
        db.with_conn(|conn| {
            conn.execute("DELETE FROM narrative_runtime_policy", [])?;
            Ok(())
        })
        .expect("remove the policy row");
        let policy = load_narrative_runtime_policy_from_db(&db).expect("load");
        assert_eq!(policy.runtime_mode, NarrativeRuntimeMode::ReviewOnly);
        assert!(!policy.maintenance_enabled);
        assert!(!policy.generic_import_enabled);
        assert!(!policy.background_ai_enabled);
        assert_eq!(policy.version, 0, "a missing row has no stored version");
        assert!(!policy.domain_apply_allowed());
    }

    #[test]
    fn renderer_cannot_mutate_runtime_policy_table() {
        let db = open_db();
        let before = load_narrative_runtime_policy_from_db(&db).expect("load");
        set_narrative_runtime_policy(
            &db,
            SetNarrativeRuntimePolicyInput {
                expected_version: before.version,
                runtime_mode: "review-only".into(),
                maintenance_enabled: false,
                generic_import_enabled: false,
                background_ai_enabled: false,
            },
        )
        .expect("set review-only");
        let error = db
            .execute_renderer(
                "UPDATE narrative_runtime_policy
                    SET runtime_mode = 'automatic', version = version + 1
                  WHERE singleton_id = 1",
                &[],
                "run",
            )
            .expect_err("renderer policy update denied");
        assert!(
            error.to_string().contains("PROTECTED_WRITER_SQL"),
            "unexpected error: {error}"
        );
        let policy = load_narrative_runtime_policy_from_db(&db).expect("load");
        assert_eq!(policy.runtime_mode, NarrativeRuntimeMode::ReviewOnly);
    }

    #[test]
    fn typed_setter_cas_updates_mode() {
        let db = open_db();
        let before = load_narrative_runtime_policy_from_db(&db).expect("load");
        let after = set_narrative_runtime_policy(
            &db,
            SetNarrativeRuntimePolicyInput {
                expected_version: before.version,
                runtime_mode: "manual-apply".into(),
                maintenance_enabled: false,
                generic_import_enabled: false,
                background_ai_enabled: false,
            },
        )
        .expect("set");
        assert_eq!(after.runtime_mode, NarrativeRuntimeMode::ManualApply);
        assert_eq!(after.version, before.version + 1);
        db.with_conn(require_narrative_apply_allowed)
            .expect("manual-apply allows apply");
    }

    #[test]
    fn hard_env_disable_overrides_typed_automatic() {
        let _guard = env_lock().lock().expect("env lock");
        let db = open_db();
        let before = load_narrative_runtime_policy_from_db(&db).expect("load");
        set_narrative_runtime_policy(
            &db,
            SetNarrativeRuntimePolicyInput {
                expected_version: before.version,
                runtime_mode: "automatic".into(),
                maintenance_enabled: true,
                generic_import_enabled: true,
                background_ai_enabled: true,
            },
        )
        .expect("set");
        unsafe {
            env::set_var(ENV_DISABLE_ENGINE, "1");
        }
        let policy = load_narrative_runtime_policy_from_db(&db).expect("load");
        assert_eq!(policy.effective_mode(), NarrativeRuntimeMode::Disabled);
        assert!(!policy.domain_apply_allowed());
        assert!(!policy.maintenance_preview_allowed());
        unsafe {
            env::remove_var(ENV_DISABLE_ENGINE);
        }
    }

    #[test]
    fn legacy_app_settings_are_never_promoted_into_native_policy() {
        let db = open_db();
        db.with_conn(|conn| {
            conn.execute("DELETE FROM narrative_runtime_policy", [])?;
            conn.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, ?2)",
                rusqlite::params![LEGACY_SETTING_RUNTIME_MODE, "automatic"],
            )?;
            conn.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, ?2)",
                rusqlite::params![LEGACY_SETTING_MAINTENANCE_ENABLED, "true"],
            )?;
            conn.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, ?2)",
                rusqlite::params![LEGACY_SETTING_GENERIC_IMPORT_ENABLED, "true"],
            )?;
            conn.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?1, ?2)",
                rusqlite::params![LEGACY_SETTING_BACKGROUND_AI_ENABLED, "true"],
            )?;
            ensure_narrative_runtime_policy_row(conn)?;
            Ok(())
        })
        .expect("seed legacy shadow settings");

        let policy = load_narrative_runtime_policy_from_db(&db).expect("load");
        assert_eq!(policy.runtime_mode, NarrativeRuntimeMode::ReviewOnly);
        assert!(!policy.maintenance_enabled);
        assert!(!policy.generic_import_enabled);
        assert!(!policy.background_ai_enabled);
        assert!(!policy.domain_apply_allowed());

        db.with_conn(|conn| {
            let leftover: i64 = conn.query_row(
                "SELECT COUNT(*) FROM app_settings
                  WHERE key IN (?1, ?2, ?3, ?4)",
                rusqlite::params![
                    LEGACY_SETTING_RUNTIME_MODE,
                    LEGACY_SETTING_MAINTENANCE_ENABLED,
                    LEGACY_SETTING_GENERIC_IMPORT_ENABLED,
                    LEGACY_SETTING_BACKGROUND_AI_ENABLED,
                ],
                |row| row.get(0),
            )?;
            assert_eq!(leftover, 0, "legacy shadow keys must be deleted");
            Ok(())
        })
        .expect("legacy keys removed");
    }

    #[test]
    fn missing_policy_table_still_honors_env_hard_disable() {
        let _guard = env_lock().lock().expect("env lock");
        let db = open_db();
        db.with_conn(|conn| {
            conn.execute_batch("DROP TABLE narrative_runtime_policy")?;
            Ok(())
        })
        .expect("drop policy table");
        unsafe {
            env::set_var(ENV_DISABLE_ENGINE, "1");
        }
        let policy = load_narrative_runtime_policy_from_db(&db).expect("load");
        assert!(policy.hard_disable_engine);
        assert_eq!(policy.effective_mode(), NarrativeRuntimeMode::Disabled);
        assert!(!policy.extraction_allowed());
        db.with_conn(|conn| {
            let err = require_narrative_extraction_allowed(conn).expect_err("disabled");
            assert!(err.to_string().contains(NARRATIVE_ENGINE_DISABLED));
            Ok(())
        })
        .expect("conn");
        unsafe {
            env::remove_var(ENV_DISABLE_ENGINE);
        }
    }

    #[test]
    fn missing_singleton_row_still_honors_env_hard_disable() {
        let _guard = env_lock().lock().expect("env lock");
        let db = open_db();
        db.with_conn(|conn| {
            conn.execute("DELETE FROM narrative_runtime_policy", [])?;
            Ok(())
        })
        .expect("delete singleton");
        unsafe {
            env::set_var(ENV_DISABLE_ENGINE, "1");
        }
        let policy = load_narrative_runtime_policy_from_db(&db).expect("load");
        assert!(policy.hard_disable_engine);
        assert!(!policy.extraction_allowed());
        unsafe {
            env::remove_var(ENV_DISABLE_ENGINE);
        }
    }

    #[test]
    fn corrupt_sql_bool_flags_fail_closed_to_off() {
        let db = open_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "DROP TABLE narrative_runtime_policy;
                 CREATE TABLE narrative_runtime_policy (
                    singleton_id INTEGER PRIMARY KEY,
                    runtime_mode TEXT NOT NULL,
                    maintenance_enabled INTEGER NOT NULL,
                    generic_import_enabled INTEGER NOT NULL,
                    background_ai_enabled INTEGER NOT NULL,
                    version INTEGER NOT NULL
                 );
                 INSERT INTO narrative_runtime_policy (
                    singleton_id, runtime_mode, maintenance_enabled,
                    generic_import_enabled, background_ai_enabled, version
                 ) VALUES (1, 'manual-apply', 2, -1, 99, 1);",
            )?;
            Ok(())
        })
        .expect("seed corrupt flags");
        let policy = load_narrative_runtime_policy_from_db(&db).expect("load");
        assert_eq!(policy.runtime_mode, NarrativeRuntimeMode::ManualApply);
        assert!(!policy.maintenance_enabled);
        assert!(!policy.generic_import_enabled);
        assert!(!policy.background_ai_enabled);
    }

    #[test]
    fn maintenance_and_import_guards_split_preview_from_mutation() {
        let db = open_db();
        let before = load_narrative_runtime_policy_from_db(&db).expect("load");
        set_narrative_runtime_policy(
            &db,
            SetNarrativeRuntimePolicyInput {
                expected_version: before.version,
                runtime_mode: "review-only".into(),
                maintenance_enabled: true,
                generic_import_enabled: true,
                background_ai_enabled: false,
            },
        )
        .expect("set");
        db.with_conn(require_narrative_maintenance_preview_allowed)
            .expect("preview allowed in review-only");
        db.with_conn(|conn| {
            let err = require_narrative_maintenance_mutation_allowed(conn)
                .expect_err("mutation denied in review-only");
            assert!(err.to_string().contains(NARRATIVE_MAINTENANCE_DISABLED));
            let err = require_generic_import_apply_allowed(conn)
                .expect_err("import apply denied in review-only");
            assert!(
                err.to_string().contains(NARRATIVE_REVIEW_ONLY)
                    || err.to_string().contains(NARRATIVE_GENERIC_IMPORT_DISABLED)
            );
            Ok(())
        })
        .expect("conn");
    }

    fn set_manual_apply_for_approval_tests(db: &Database) {
        let before = load_narrative_runtime_policy_from_db(db).expect("load");
        set_narrative_runtime_policy(
            db,
            SetNarrativeRuntimePolicyInput {
                expected_version: before.version,
                runtime_mode: "manual-apply".into(),
                maintenance_enabled: false,
                generic_import_enabled: false,
                background_ai_enabled: false,
            },
        )
        .expect("set");
    }

    /// One proposal whose current revision is `rev-1`, with the given
    /// decisions inserted in order as `(id, decision, actor_kind, actor_id,
    /// created_at)`.
    fn seed_approval_decisions(
        conn: &Connection,
        decisions: &[(&str, &str, &str, &str, &str)],
    ) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES ('p1', 'Project')",
            [],
        )?;
        conn.execute_batch(
            "INSERT INTO narrative_proposal_sets (
                id, run_id, project_id, set_kind, status, summary_json,
                created_at, updated_at, version
             ) VALUES (
                'ps-1', 'run-1', 'p1', 'test', 'draft', '{}',
                '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0
             );
             INSERT INTO narrative_proposals (
                id, proposal_set_id, proposal_key, kind, status, payload_json,
                current_revision_id, created_at, updated_at
             ) VALUES (
                'prop-1', 'ps-1', 'key-1', 'test.op', 'approved', '{}',
                'rev-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
             );
             INSERT INTO narrative_proposal_revisions (
                id, proposal_id, revision_number, payload_json, created_at, created_by
             ) VALUES (
                'rev-1', 'prop-1', 1, '{}', '2026-01-01T00:00:00Z', 'test'
             );",
        )?;
        for (id, decision, actor_kind, actor_id, created_at) in decisions {
            conn.execute(
                "INSERT INTO narrative_proposal_decisions (
                    id, proposal_id, revision_id, decision, decision_json,
                    created_at, created_by, actor_kind, actor_id
                 ) VALUES (?1, 'prop-1', 'rev-1', ?2, '{}', ?3, 'test', ?4, ?5)",
                rusqlite::params![id, decision, created_at, actor_kind, actor_id],
            )?;
        }
        Ok(())
    }

    #[test]
    fn apply_authority_refuses_an_approval_made_by_automation() {
        let _guard = env_lock().lock().expect("env lock");
        let db = open_db();
        set_manual_apply_for_approval_tests(&db);
        db.with_conn(|conn| {
            seed_approval_decisions(
                conn,
                &[(
                    "d-auto",
                    "approved",
                    "ai",
                    "electron:automated-review",
                    "2026-01-01T00:00:00Z",
                )],
            )?;
            let error = require_manual_apply_authority_in_tx(conn, "ps-1", "prop-1", "rev-1")
                .expect_err("an automated approval must not authorize apply");
            assert_eq!(
                error.to_string(),
                "NARRATIVE_APPROVAL_REQUIRED: latest approval must be made by a human"
            );
            Ok(())
        })
        .expect("fixture");
    }

    #[test]
    fn apply_authority_accepts_an_approval_made_by_a_human() {
        let _guard = env_lock().lock().expect("env lock");
        let db = open_db();
        set_manual_apply_for_approval_tests(&db);
        db.with_conn(|conn| {
            seed_approval_decisions(
                conn,
                &[(
                    "d-human",
                    "approved",
                    "human",
                    "electron:human-review",
                    "2026-01-01T00:00:00Z",
                )],
            )?;
            require_manual_apply_authority_in_tx(conn, "ps-1", "prop-1", "rev-1")?;
            Ok(())
        })
        .expect("fixture");
    }

    #[test]
    fn apply_authority_judges_only_the_latest_decision_actor() {
        let _guard = env_lock().lock().expect("env lock");
        let db = open_db();
        set_manual_apply_for_approval_tests(&db);
        db.with_conn(|conn| {
            seed_approval_decisions(
                conn,
                &[
                    (
                        "d-human",
                        "approved",
                        "human",
                        "electron:human-review",
                        "2026-01-01T00:00:00Z",
                    ),
                    (
                        "d-auto",
                        "approved",
                        "ai",
                        "electron:automated-review",
                        "2026-01-01T00:00:01Z",
                    ),
                ],
            )?;
            let error = require_manual_apply_authority_in_tx(conn, "ps-1", "prop-1", "rev-1")
                .expect_err("a later automated approval replaces the human one");
            assert_eq!(
                error.to_string(),
                "NARRATIVE_APPROVAL_REQUIRED: latest approval must be made by a human"
            );
            Ok(())
        })
        .expect("fixture");
    }

    #[test]
    fn apply_authority_accepts_a_later_human_approval_after_an_automated_one() {
        let _guard = env_lock().lock().expect("env lock");
        let db = open_db();
        set_manual_apply_for_approval_tests(&db);
        db.with_conn(|conn| {
            seed_approval_decisions(
                conn,
                &[
                    (
                        "d-auto",
                        "approved",
                        "ai",
                        "electron:automated-review",
                        "2026-01-01T00:00:00Z",
                    ),
                    (
                        "d-human",
                        "approved",
                        "human",
                        "electron:human-review",
                        "2026-01-01T00:00:01Z",
                    ),
                ],
            )?;
            require_manual_apply_authority_in_tx(conn, "ps-1", "prop-1", "rev-1")?;
            Ok(())
        })
        .expect("fixture");
    }

    #[test]
    fn apply_authority_admits_only_the_exact_human_actor_kind() {
        let _guard = env_lock().lock().expect("env lock");
        for actor_kind in ["automated", "Human"] {
            let db = open_db();
            set_manual_apply_for_approval_tests(&db);
            db.with_conn(|conn| {
                seed_approval_decisions(
                    conn,
                    &[(
                        "d-kind",
                        "approved",
                        actor_kind,
                        "electron:human-review",
                        "2026-01-01T00:00:00Z",
                    )],
                )?;
                let error = require_manual_apply_authority_in_tx(conn, "ps-1", "prop-1", "rev-1")
                    .expect_err("only the exact human actor kind may authorize apply");
                assert_eq!(
                    error.to_string(),
                    "NARRATIVE_APPROVAL_REQUIRED: latest approval must be made by a human",
                    "actor_kind {actor_kind:?} must not authorize apply"
                );
                Ok(())
            })
            .expect("fixture");
        }
    }

    #[test]
    fn manual_apply_authority_reads_db_not_caller_strings() {
        let db = open_db();
        let before = load_narrative_runtime_policy_from_db(&db).expect("load");
        set_narrative_runtime_policy(
            &db,
            SetNarrativeRuntimePolicyInput {
                expected_version: before.version,
                runtime_mode: "manual-apply".into(),
                maintenance_enabled: false,
                generic_import_enabled: false,
                background_ai_enabled: false,
            },
        )
        .expect("set");

        db.with_conn(|conn| {
            let err = require_manual_apply_authority_in_tx(conn, "ps-1", "prop-1", "rev-1")
                .expect_err("proposal missing");
            assert!(err.to_string().contains(NARRATIVE_APPROVAL_REQUIRED));
            Ok(())
        })
        .expect("conn");

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('p1', 'Project')",
                [],
            )?;
            conn.execute_batch(
                "INSERT INTO narrative_proposal_sets (
                    id, run_id, project_id, set_kind, status, summary_json,
                    created_at, updated_at, version
                 ) VALUES (
                    'ps-1', 'run-1', 'p1', 'test', 'draft', '{}',
                    '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0
                 );
                 INSERT INTO narrative_proposals (
                    id, proposal_set_id, proposal_key, kind, status, payload_json,
                    current_revision_id, created_at, updated_at
                 ) VALUES (
                    'prop-1', 'ps-1', 'key-1', 'test.op', 'approved', '{}',
                    'rev-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
                 );
                 INSERT INTO narrative_proposal_revisions (
                    id, proposal_id, revision_number, payload_json, created_at, created_by
                 ) VALUES (
                    'rev-1', 'prop-1', 1, '{}', '2026-01-01T00:00:00Z', 'test'
                 );
                 INSERT INTO narrative_proposal_decisions (
                    id, proposal_id, revision_id, decision, decision_json,
                    created_at, created_by
                 ) VALUES (
                    'd1', 'prop-1', 'rev-1', 'approved', '{}',
                    '2026-01-01T00:00:00Z', 'test'
                 );",
            )?;
            require_manual_apply_authority_in_tx(conn, "ps-1", "prop-1", "rev-1")?;
            let stale = require_manual_apply_authority_in_tx(conn, "ps-1", "prop-1", "rev-old")
                .expect_err("stale");
            assert!(stale.to_string().contains(NARRATIVE_APPROVAL_REQUIRED));
            Ok(())
        })
        .expect("fixture");
    }

    fn raw_policy_connection() -> rusqlite::Connection {
        rusqlite::Connection::open_in_memory().expect("open raw connection")
    }

    #[test]
    fn new_workspace_opens_manual_apply_by_default() {
        let _guard = env_lock().lock().expect("env lock");
        let conn = raw_policy_connection();
        ensure_narrative_runtime_policy_row_for_migration(&conn, 0).expect("new workspace");
        let policy = load_narrative_runtime_policy(&conn);
        assert_eq!(policy.runtime_mode, NarrativeRuntimeMode::ManualApply);
        assert_eq!(policy.version, 1);
        require_narrative_apply_allowed(&conn).expect("manual-apply allows apply");
    }

    #[test]
    fn public_v2_workspace_without_policy_table_opens_manual_apply() {
        let _guard = env_lock().lock().expect("env lock");
        let conn = raw_policy_connection();
        ensure_narrative_runtime_policy_row_for_migration(&conn, 2).expect("public v2 workspace");
        assert_eq!(
            load_narrative_runtime_policy(&conn).runtime_mode,
            NarrativeRuntimeMode::ManualApply
        );
    }

    #[test]
    fn dev_opened_workspace_keeps_its_review_only_row() {
        let _guard = env_lock().lock().expect("env lock");
        let conn = raw_policy_connection();
        // 初期値を分ける前に作られた行（version 1・review-only・保存していない）。
        ensure_narrative_runtime_policy_row(&conn).expect("seed review-only row");
        ensure_narrative_runtime_policy_row_for_migration(&conn, 50).expect("reopen");
        let policy = load_narrative_runtime_policy(&conn);
        assert_eq!(policy.runtime_mode, NarrativeRuntimeMode::ReviewOnly);
        assert_eq!(policy.version, 1);
    }

    #[test]
    fn rebuilt_record_without_policy_row_opens_review_only() {
        let _guard = env_lock().lock().expect("env lock");
        let conn = raw_policy_connection();
        // 現在の版の marker のまま、行だけが欠けた作業場（作り直した記録）。
        ensure_narrative_runtime_policy_row_for_migration(&conn, grimodex_core::SCHEMA_VERSION)
            .expect("rebuild missing row");
        assert_eq!(
            load_narrative_runtime_policy(&conn).runtime_mode,
            NarrativeRuntimeMode::ReviewOnly
        );
    }

    #[test]
    fn saved_policy_is_not_changed_by_migration_under_the_new_default() {
        let _guard = env_lock().lock().expect("env lock");
        let conn = raw_policy_connection();
        ensure_narrative_runtime_policy_row_for_migration(&conn, 0).expect("new workspace");
        conn.execute(
            "UPDATE narrative_runtime_policy
                SET runtime_mode = 'review-only', version = version + 1
              WHERE singleton_id = 1",
            [],
        )
        .expect("save review-only");
        ensure_narrative_runtime_policy_row_for_migration(&conn, 0).expect("reopen");
        let policy = load_narrative_runtime_policy(&conn);
        assert_eq!(policy.runtime_mode, NarrativeRuntimeMode::ReviewOnly);
        assert_eq!(policy.version, 2);

        conn.execute(
            "UPDATE narrative_runtime_policy
                SET runtime_mode = 'automatic', version = version + 1
              WHERE singleton_id = 1",
            [],
        )
        .expect("save automatic");
        ensure_narrative_runtime_policy_row_for_migration(&conn, 0).expect("reopen automatic");
        assert_eq!(
            load_narrative_runtime_policy(&conn).runtime_mode,
            NarrativeRuntimeMode::Automatic
        );
    }
}
