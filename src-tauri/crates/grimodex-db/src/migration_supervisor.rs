//! Transactional Migration Supervisor (Release Gate A).
//!
//! Workspace open never runs schema DDL on the live `grimodex.db` for upgrades.
//! Instead it:
//! 1. acquires a shared lease and inspects the live DB
//! 2. on upgrade: drops shared, takes exclusive, re-inspects, and refuses while
//!    another connection is attached to the live DB (`live_db_watch`)
//! 3. stages the live image, then writes a scrubbed, checksummed snapshot
//!    from the same capture under `backups/migrations/`
//! 4. migrates the staged image, seals it, and records an installed-image digest
//!    from that sealed staged file
//! 5. takes the live DB exclusively (refusing if somebody else attached or
//!    committed meanwhile) and atomically replaces it; post-replace failures **while exclusive
//!    is still held** roll back from the verified snapshot and return
//!    restore-only Safe Mode (no Database authority)
//! 6. after a verified install, exclusive is dropped and shared is waited with
//!    timeout; handoff failure does **not** blind-rollback (another authority
//!    may have already published a newer live image)
//!
//! Same-schema opens keep the shared lease for the returned
//! [`OpenedWorkspaceDb`] lifetime. Newer-than-supported schemas return Safe Mode
//! without mutating the live DB.

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

use crate::backup_restore::{list_backups_in, BackupInfo, PendingSnapshot};
use crate::error::{AppError, AppResult};
use crate::workspace_lease::{self, WorkspaceLease};
use crate::Database;
use grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants;
use grimodex_core::SCHEMA_VERSION;

pub(crate) mod live_db_watch;
use live_db_watch::LiveDbWatch;

#[cfg(test)]
use agent_runs_snapshot_tests::remove_file;
#[cfg(not(test))]
use std::fs::remove_file;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failpoint {
    AfterSnapshot,
    AfterStagedCopy,
    AfterMigrate,
    AfterReplace,
    BeforeReopen,
    ReopenFailure,
    /// After verified install + exclusive drop: fail shared handoff without
    /// rolling the live DB back to the pre-migration snapshot.
    SharedHandoffBusy,
    ChecksumMismatch,
    DiskFull,
    #[cfg(feature = "test-failpoints")]
    SceneRefRepairWrite,
    #[cfg(feature = "test-failpoints")]
    SceneRefRepairIncompleteMarker,
    /// Another connection commits to the live DB while the copy is migrated.
    /// Does not fail by itself.
    #[cfg(feature = "test-failpoints")]
    ForeignCommitBeforeReplace,
}

impl Failpoint {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AfterSnapshot => "migration.after_snapshot",
            Self::AfterStagedCopy => "migration.after_staged_copy",
            Self::AfterMigrate => "migration.after_migrate",
            Self::AfterReplace => "migration.after_replace",
            Self::BeforeReopen => "migration.before_reopen",
            Self::ReopenFailure => "migration.reopen_failure",
            Self::SharedHandoffBusy => "migration.shared_handoff_busy",
            Self::ChecksumMismatch => "migration.checksum_mismatch",
            Self::DiskFull => "migration.disk_full",
            #[cfg(feature = "test-failpoints")]
            Self::SceneRefRepairWrite => "migration.scene_ref_repair_write",
            #[cfg(feature = "test-failpoints")]
            Self::SceneRefRepairIncompleteMarker => "migration.scene_ref_repair_incomplete_marker",
            #[cfg(feature = "test-failpoints")]
            Self::ForeignCommitBeforeReplace => "migration.foreign_commit_before_replace",
        }
    }
}

/// CAS token for a live SQLite image installed under exclusive lease.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledImageToken {
    pub digest: String,
    pub schema_version: i32,
    pub migration_id: Option<String>,
}

const HANDOFF_SHARED_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, thiserror::Error)]
pub enum MigrationSupervisorError {
    #[error("{0}")]
    Message(String),
    #[error("{}", .0.as_str())]
    Failpoint(Failpoint),
    #[error("{0}")]
    Lease(#[from] workspace_lease::LeaseError),
    /// The UI keys its "close the other app" hint on this code.
    #[error("WORKSPACE_DATABASE_IN_USE: another process is using grimodex.db")]
    DatabaseInUse,
    #[error(transparent)]
    Anyhow(#[from] anyhow::Error),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

impl From<MigrationSupervisorError> for AppError {
    fn from(value: MigrationSupervisorError) -> Self {
        AppError::Anyhow(anyhow::anyhow!("{value}"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationSnapshotManifest {
    pub version: u32,
    pub source_schema_version: i32,
    pub target_schema_version: i32,
    pub app_version: String,
    pub database_file_name: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub created_at: String,
    pub source_workspace_identity: String,
    pub migration_id: String,
}

/// Opened workspace DB plus the shared lease that must outlive the authority.
pub struct OpenedWorkspaceDb {
    pub database: Database,
    pub lease: WorkspaceLease,
}

impl std::fmt::Debug for OpenedWorkspaceDb {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenedWorkspaceDb")
            .field("lease_mode", &self.lease.mode())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone)]
pub struct WorkspaceSchemaInspection {
    pub current_schema_version: i32,
    pub target_schema_version: i32,
    pub database_size_bytes: u64,
    pub wal_size_bytes: u64,
    pub quick_check_ok: bool,
}

pub enum WorkspaceOpenDbOutcome {
    Ready {
        opened: OpenedWorkspaceDb,
        from_schema: i32,
        to_schema: i32,
    },
    Migrated {
        opened: OpenedWorkspaceDb,
        from_schema: i32,
        to_schema: i32,
        receipt_path: PathBuf,
    },
    /// Live DB was restored to the pre-migration image (or never replaced).
    /// Callers must enter restore-only Safe Mode — do **not** publish Database
    /// authority or continue normal open (Optimize / FTS / Project hydration).
    RecoveryRequired {
        reason: String,
        error_code: String,
        snapshot_path: PathBuf,
        available_backups: Vec<BackupInfo>,
    },
    SafeMode {
        reason: String,
        available_backups: Vec<BackupInfo>,
    },
}

impl std::fmt::Debug for WorkspaceOpenDbOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Ready {
                from_schema,
                to_schema,
                ..
            } => f
                .debug_struct("Ready")
                .field("from_schema", from_schema)
                .field("to_schema", to_schema)
                .finish_non_exhaustive(),
            Self::Migrated {
                from_schema,
                to_schema,
                receipt_path,
                ..
            } => f
                .debug_struct("Migrated")
                .field("from_schema", from_schema)
                .field("to_schema", to_schema)
                .field("receipt_path", receipt_path)
                .finish_non_exhaustive(),
            Self::RecoveryRequired {
                reason,
                error_code,
                snapshot_path,
                available_backups,
            } => f
                .debug_struct("RecoveryRequired")
                .field("reason", reason)
                .field("error_code", error_code)
                .field("snapshot_path", snapshot_path)
                .field("available_backups", available_backups)
                .finish(),
            Self::SafeMode {
                reason,
                available_backups,
            } => f
                .debug_struct("SafeMode")
                .field("reason", reason)
                .field("available_backups", available_backups)
                .finish(),
        }
    }
}

pub fn open_or_migrate_workspace_db(
    workspace: &Path,
) -> Result<WorkspaceOpenDbOutcome, MigrationSupervisorError> {
    open_or_migrate_workspace_db_with_failpoint(workspace, None)
}

pub fn open_or_migrate_workspace_db_with_failpoint(
    workspace: &Path,
    failpoint: Option<Failpoint>,
) -> Result<WorkspaceOpenDbOutcome, MigrationSupervisorError> {
    fs::create_dir_all(workspace)?;
    let db_path = workspace.join("grimodex.db");

    // Incomplete / unreadable restore session must not publish authority —
    // Recovery Shell only. Checked *before* fresh-DB creation so a missing
    // grimodex.db cannot wipe Recovery state while a marker remains. A marker
    // in the terminal `committed` phase is the one exception: the restore
    // finished and only its unlink failed, so this open verifies the
    // workspace identity and converges to deletion instead of reporting a
    // false RESTORE_SESSION_INCOMPLETE forever.
    match crate::backup_restore::read_incomplete_restore_session(workspace) {
        Ok(Some(marker)) => {
            if marker.phase == crate::backup_restore::RESTORE_SESSION_PHASE_COMMITTED
                && marker.workspace_identity == workspace_identity(workspace)
            {
                if let Err(error) = crate::backup_restore::clear_restore_session_marker(workspace) {
                    tracing::warn!(
                        "committed restore-session marker still cannot be removed: {error}"
                    );
                }
            } else {
                return Ok(WorkspaceOpenDbOutcome::SafeMode {
                    reason: format!(
                        "WORKSPACE_SAFE_MODE: RESTORE_SESSION_INCOMPLETE: phase={} safetyKind={} safety={}",
                        marker.phase, marker.safety_kind, marker.safety_artifact
                    ),
                    available_backups: list_recovery_candidates(workspace),
                });
            }
        }
        Ok(None) => {}
        Err(error) => {
            return Ok(WorkspaceOpenDbOutcome::SafeMode {
                reason: format!("WORKSPACE_SAFE_MODE: RESTORE_SESSION_MARKER_UNREADABLE: {error}"),
                available_backups: list_recovery_candidates(workspace),
            });
        }
    }

    if !db_path.exists() {
        return create_fresh_workspace_db(workspace, &db_path, failpoint);
    }

    // Shared lease covers inspect + same-schema authority. Upgrade drops it
    // before exclusive acquisition (caller must already have quiesced any
    // in-process ActiveWorkspace for this path).
    let shared = workspace_lease::try_acquire_shared(workspace)?;
    let inspection = match inspect_workspace_schema(workspace, &db_path) {
        Ok(inspection) => inspection,
        Err(error) => {
            drop(shared);
            return disposition_pre_replace_failure(workspace, error);
        }
    };
    if inspection.current_schema_version > inspection.target_schema_version {
        drop(shared);
        return Ok(WorkspaceOpenDbOutcome::SafeMode {
            reason: format!(
                "WORKSPACE_SAFE_MODE: workspace schema version {} is newer than supported version {}",
                inspection.current_schema_version, inspection.target_schema_version
            ),
            available_backups: list_recovery_candidates(workspace),
        });
    }

    let invariants = match live_invariants_ok(&db_path) {
        Ok(ok) => ok,
        Err(error) => {
            drop(shared);
            return disposition_pre_replace_failure(workspace, error);
        }
    };

    if inspection.current_schema_version == inspection.target_schema_version
        && inspection.quick_check_ok
        && invariants
    {
        return open_same_schema_fast_path(shared, &db_path, &inspection);
    }

    drop(shared);
    shadow_migrate(workspace, &db_path, failpoint)
}

fn open_same_schema_fast_path(
    shared: WorkspaceLease,
    db_path: &Path,
    inspection: &WorkspaceSchemaInspection,
) -> Result<WorkspaceOpenDbOutcome, MigrationSupervisorError> {
    let database = Database::new(db_path)?;
    // Gate A: never run full schema DDL on the live fast path.
    database.recover_open_time_state_without_schema_ddl()?;
    Ok(WorkspaceOpenDbOutcome::Ready {
        opened: OpenedWorkspaceDb {
            database,
            lease: shared,
        },
        from_schema: inspection.current_schema_version,
        to_schema: inspection.target_schema_version,
    })
}

fn create_fresh_workspace_db(
    workspace: &Path,
    db_path: &Path,
    failpoint: Option<Failpoint>,
) -> Result<WorkspaceOpenDbOutcome, MigrationSupervisorError> {
    let exclusive = workspace_lease::acquire_exclusive_for_migration(workspace)?;
    let staged = sibling(db_path, &format!(".migration-{}", Uuid::new_v4()));
    let mut staged_cleanup = Cleanup::new(staged.clone());
    {
        let db = Database::new(&staged)?;
        db.migrate()?;
        verify_migrated_db(&staged)?;
        drop(db);
        seal_sqlite_image(&staged)?;
    }
    hit_failpoint(failpoint, Failpoint::AfterMigrate)?;
    atomic_replace(&staged, db_path)?;
    staged_cleanup.disarm();
    let opened = reopen_under_shared_lease(workspace, exclusive)?;
    Ok(WorkspaceOpenDbOutcome::Ready {
        opened,
        from_schema: 0,
        to_schema: SCHEMA_VERSION,
    })
}

fn shadow_migrate(
    workspace: &Path,
    db_path: &Path,
    failpoint: Option<Failpoint>,
) -> Result<WorkspaceOpenDbOutcome, MigrationSupervisorError> {
    let exclusive = workspace_lease::acquire_exclusive_for_migration(workspace)?;
    if let Err(error) = cleanup_orphaned_staging_files(&exclusive, db_path) {
        return disposition_pre_replace_failure(workspace, error);
    }

    // Exclusive 取得後に再検査 — inspect→exclusive の間に状態が変わり得る。
    let inspection = match inspect_workspace_schema(workspace, db_path) {
        Ok(inspection) => inspection,
        Err(error) => {
            drop(exclusive);
            return disposition_pre_replace_failure(workspace, error);
        }
    };
    if inspection.current_schema_version > inspection.target_schema_version {
        drop(exclusive);
        return Ok(WorkspaceOpenDbOutcome::SafeMode {
            reason: format!(
                "WORKSPACE_SAFE_MODE: workspace schema version {} is newer than supported version {}",
                inspection.current_schema_version, inspection.target_schema_version
            ),
            available_backups: list_recovery_candidates(workspace),
        });
    }
    let invariants_ok = match live_invariants_ok(db_path) {
        Ok(ok) => ok,
        Err(error) => {
            drop(exclusive);
            return disposition_pre_replace_failure(workspace, error);
        }
    };
    if inspection.current_schema_version == inspection.target_schema_version
        && inspection.quick_check_ok
        && invariants_ok
    {
        drop(exclusive);
        let shared = workspace_lease::try_acquire_shared(workspace)?;
        return open_same_schema_fast_path(shared, db_path, &inspection);
    }

    if let Err(error) = ensure_disk_budget(workspace, &inspection, failpoint) {
        drop(exclusive);
        return Err(error);
    }

    let watch = match LiveDbWatch::start(db_path) {
        Ok(watch) => watch,
        Err(error) => {
            drop(exclusive);
            return disposition_pre_replace_failure(workspace, error);
        }
    };

    let staged = sibling(db_path, &format!(".migration-{}", Uuid::new_v4()));
    // Keep the private permissions previously inherited from the snapshot.
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.write(true).create_new(true).open(&staged)?;
    let mut staged_cleanup = Cleanup::new(staged.clone());
    #[cfg(unix)]
    let reserved = file.metadata()?;
    drop(file);
    let snapshot = match create_migration_snapshot(
        workspace,
        watch.connection(),
        &inspection,
        &staged,
        #[cfg(unix)]
        reserved,
        failpoint,
    ) {
        Ok(snapshot) => snapshot,
        Err(error) => return disposition_pre_replace_failure(workspace, error),
    };
    #[cfg(test)]
    agent_runs_snapshot_tests::after_snapshot(&staged);
    let migrate_result = (|| -> Result<InstalledImageToken, MigrationSupervisorError> {
        hit_failpoint(failpoint, Failpoint::AfterSnapshot)?;
        if failpoint == Some(Failpoint::ChecksumMismatch) {
            return Err(MigrationSupervisorError::Message(
                "MIGRATION_SNAPSHOT_CHECKSUM_FAILED".into(),
            ));
        }
        verify_snapshot_checksum(&snapshot)?;
        if staged_digest(&staged)? != snapshot.staged_digest {
            return Err(MigrationSupervisorError::Message(
                "MIGRATION_SOURCE_INTEGRITY_FAILED: invalid staged image".into(),
            ));
        }
        let db = Database::open_existing(existing_image(&staged)?)?;
        #[cfg(feature = "test-failpoints")]
        install_scene_ref_repair_failpoint(&db, failpoint)?;
        db.migrate_for_restore_preflight()?;
        // The staged copy replaces the live file, so it is a different database
        // for every reader of the commit sequence. Rotate unconditionally after
        // migrate: a copy of an already-v46 live DB carries the live lineage, and
        // install only mints one when it is missing (DR-DBC-3).
        db.with_conn(|conn| crate::write_clock::rotate_db_lineage(conn).map(drop))
            .map_err(MigrationSupervisorError::from)?;
        verify_migrated_db(&staged)?;
        // Last close checkpoints the verified image; sealing must preserve it.
        drop(db);
        let verified_digest = staged_digest(&staged)?;
        #[cfg(test)]
        agent_runs_snapshot_tests::before_seal(&staged);
        seal_sqlite_image(&staged)?;
        // Capture CAS token from the sealed staged image *before* live replace so
        // post-replace seal/sync is not required to know what we installed.
        let installed = installed_image_token_from_sealed(
            &staged,
            SCHEMA_VERSION,
            Some(snapshot.migration_id.clone()),
        )?;
        hit_failpoint(failpoint, Failpoint::AfterMigrate)?;

        #[cfg(feature = "test-failpoints")]
        if failpoint == Some(Failpoint::ForeignCommitBeforeReplace) {
            rusqlite::Connection::open(db_path)?.execute_batch("CREATE TABLE foreign_commit(x)")?;
        }

        let held = watch.lock_for_replacement()?;
        #[cfg(test)]
        agent_runs_snapshot_tests::before_replace(&staged);
        if staged_digest(&staged)? != installed.digest || verified_digest != installed.digest {
            return Err(MigrationSupervisorError::Message(
                "MIGRATION_STAGED_CONFLICT: sealed image changed".into(),
            ));
        }
        // Windows cannot rename over an open file. Elsewhere keep the lock through replace.
        #[cfg(windows)]
        drop(held);
        remove_db_sidecars(db_path)?;
        atomic_replace(&staged, db_path)?;
        #[cfg(not(windows))]
        drop(held);
        Ok(installed)
    })();
    let installed = match migrate_result {
        Ok(token) => token,
        Err(error) => {
            return match error {
                MigrationSupervisorError::DatabaseInUse => Err(error),
                error => safe_mode_after_snapshot(workspace, &snapshot, error.to_string()),
            };
        }
    };
    staged_cleanup.disarm();

    // --- LiveReplaced: failures while exclusive is still held roll back from
    // the verified snapshot. After exclusive→shared handoff, never blind-rollback.
    finish_after_live_replaced(
        workspace,
        db_path,
        &snapshot,
        &inspection,
        installed,
        exclusive,
        failpoint,
    )
}

/// Pre-replace failures that indicate the live DB / migration pipeline cannot
/// proceed safely → structured Safe Mode (Recovery Shell). Retryable I/O /
/// lease / path errors stay as `Err`.
fn disposition_pre_replace_failure(
    workspace: &Path,
    error: MigrationSupervisorError,
) -> Result<WorkspaceOpenDbOutcome, MigrationSupervisorError> {
    if is_retryable_non_safe_mode_error(&error) {
        return Err(error);
    }
    Ok(WorkspaceOpenDbOutcome::SafeMode {
        reason: format!("WORKSPACE_SAFE_MODE: {error}"),
        available_backups: list_recovery_candidates(workspace),
    })
}

fn safe_mode_after_snapshot(
    workspace: &Path,
    snapshot: &SnapshotArtifacts,
    detail: String,
) -> Result<WorkspaceOpenDbOutcome, MigrationSupervisorError> {
    Ok(WorkspaceOpenDbOutcome::SafeMode {
        reason: format!(
            "WORKSPACE_SAFE_MODE: {detail}; snapshot={}",
            snapshot.db_path.display()
        ),
        available_backups: list_recovery_candidates(workspace),
    })
}

fn is_retryable_non_safe_mode_error(error: &MigrationSupervisorError) -> bool {
    match error {
        MigrationSupervisorError::DatabaseInUse => true,
        MigrationSupervisorError::Lease(lease) => matches!(
            lease,
            crate::workspace_lease::LeaseError::Busy { .. }
                | crate::workspace_lease::LeaseError::Io(_)
        ),
        MigrationSupervisorError::Io(io_error) => matches!(
            io_error.kind(),
            io::ErrorKind::PermissionDenied
                | io::ErrorKind::NotFound
                | io::ErrorKind::WouldBlock
                | io::ErrorKind::TimedOut
                | io::ErrorKind::Interrupted
        ),
        MigrationSupervisorError::Message(message) => {
            let upper = message.to_uppercase();
            upper.contains("PERMISSION")
                || upper.contains("ACCESS DENIED")
                || upper.contains("WORKSPACE_PATH")
                || upper.contains("INVALID WORKSPACE")
                || upper.contains("INSUFFICIENT DISK")
                || upper.contains("DISK_FULL")
                || upper.contains("DISK SPACE")
                || (upper.contains("LEASE")
                    && (upper.contains("BUSY") || upper.contains("TIMEOUT")))
        }
        MigrationSupervisorError::Failpoint(Failpoint::DiskFull) => true,
        MigrationSupervisorError::Failpoint(_) => false,
        // Integrity / schema / sqlite open failures → Safe Mode.
        MigrationSupervisorError::Anyhow(_) | MigrationSupervisorError::Sqlite(_) => false,
    }
}

fn finish_after_live_replaced(
    workspace: &Path,
    db_path: &Path,
    snapshot: &SnapshotArtifacts,
    inspection: &WorkspaceSchemaInspection,
    installed: InstalledImageToken,
    exclusive: WorkspaceLease,
    failpoint: Option<Failpoint>,
) -> Result<WorkspaceOpenDbOutcome, MigrationSupervisorError> {
    if let Err(error) = hit_failpoint(failpoint, Failpoint::AfterReplace) {
        return rollback_after_live_replaced(
            workspace,
            db_path,
            snapshot,
            "MIGRATION_AFTER_REPLACE_FAILED",
            error.to_string(),
            exclusive,
        );
    }
    if let Err(error) = hit_failpoint(failpoint, Failpoint::BeforeReopen) {
        return rollback_after_live_replaced(
            workspace,
            db_path,
            snapshot,
            "MIGRATION_BEFORE_REOPEN_FAILED",
            error.to_string(),
            exclusive,
        );
    }

    // Verify under exclusive with a temporary connection, then close all handles
    // before the exclusive→shared handoff (no DB may remain open unlocked).
    if let Err(error) = verify_migrated_db(db_path) {
        return rollback_after_live_replaced(
            workspace,
            db_path,
            snapshot,
            "MIGRATION_REOPEN_FAILED",
            error.to_string(),
            exclusive,
        );
    }
    if failpoint == Some(Failpoint::ReopenFailure) {
        return rollback_after_live_replaced(
            workspace,
            db_path,
            snapshot,
            "MIGRATION_REOPEN_FAILED",
            "injected reopen failure".to_string(),
            exclusive,
        );
    }

    let receipt_path = match write_receipt(workspace, snapshot, inspection) {
        Ok(path) => path,
        Err(error) => {
            tracing::warn!("migration receipt write failed after successful verify: {error}");
            snapshot.manifest_path.clone()
        }
    };

    // Shared-lease failure after verified install must NOT blind-rollback:
    // another process may have completed restore/migration in the gap.
    match handoff_verified_live_to_shared(workspace, exclusive, "MIGRATION_HANDOFF_BUSY", failpoint)
    {
        Ok(opened) => Ok(WorkspaceOpenDbOutcome::Migrated {
            opened,
            from_schema: inspection.current_schema_version,
            to_schema: SCHEMA_VERSION,
            receipt_path,
        }),
        Err(error) => {
            let detail = error.to_string();
            if detail.contains("WORKSPACE_SAFE_MODE") {
                Ok(WorkspaceOpenDbOutcome::SafeMode {
                    reason: detail,
                    available_backups: list_recovery_candidates(workspace),
                })
            } else {
                // Live remains the verified migrated image. Snapshot stays on disk.
                Err(MigrationSupervisorError::Message(format!(
                    "{detail}; installedDigest={} migrationId={}",
                    installed.digest,
                    installed.migration_id.as_deref().unwrap_or("-")
                )))
            }
        }
    }
}

/// Build a CAS token from an already-sealed SQLite image (hash only, no re-seal).
pub fn installed_image_token_from_sealed(
    sealed_path: &Path,
    schema_version: i32,
    migration_id: Option<String>,
) -> Result<InstalledImageToken, MigrationSupervisorError> {
    let digest = sha256_file(existing_image(sealed_path)?).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!(
                "hash sealed SQLite image {}: {error}",
                sealed_path.display()
            ),
        )
    })?;
    Ok(InstalledImageToken {
        digest,
        schema_version,
        migration_id,
    })
}

/// Seal a path then capture its installed-image token.
pub fn capture_installed_image(
    db_path: &Path,
    schema_version: i32,
    migration_id: Option<String>,
) -> Result<InstalledImageToken, MigrationSupervisorError> {
    seal_sqlite_image(db_path)?;
    installed_image_token_from_sealed(db_path, schema_version, migration_id)
}

/// SHA-256 hex digest of a file (used for restore CAS tokens).
pub fn digest_sha256_file(path: &Path) -> Result<String, MigrationSupervisorError> {
    sha256_file(path).map_err(|error| {
        MigrationSupervisorError::Message(format!("digest failed for {}: {error}", path.display()))
    })
}

/// True when the sealed live DB still matches `expected_digest`.
pub fn live_digest_equals(
    db_path: &Path,
    expected_digest: &str,
) -> Result<bool, MigrationSupervisorError> {
    if !db_path.exists() {
        return Ok(false);
    }
    seal_sqlite_image(db_path)?;
    let digest = sha256_file(db_path)?;
    Ok(digest == expected_digest)
}

/// True when the sealed live DB still matches `installed.digest`.
pub fn installed_image_unchanged(
    db_path: &Path,
    installed: &InstalledImageToken,
) -> Result<bool, MigrationSupervisorError> {
    live_digest_equals(db_path, &installed.digest)
}

/// Under a fresh exclusive lease: if live still equals `installed`, apply
/// `rollback_path` onto the live DB. Otherwise leave live untouched.
///
/// Returns the exclusive lease after a successful rollback so the caller can
/// hand off to shared. On digest mismatch returns `*_HANDOFF_CONFLICT`.
pub fn rollback_if_installed_image_unchanged(
    workspace: &Path,
    db_path: &Path,
    rollback_path: &Path,
    installed: &InstalledImageToken,
    conflict_code: &str,
) -> Result<WorkspaceLease, MigrationSupervisorError> {
    let exclusive = workspace_lease::acquire_exclusive_for_migration(workspace)?;
    if !installed_image_unchanged(db_path, installed)? {
        drop(exclusive);
        return Err(MigrationSupervisorError::Message(format!(
            "{conflict_code}: live DB no longer matches the installed image digest {}; leaving live untouched; rollback artifact at {}",
            installed.digest,
            rollback_path.display()
        )));
    }
    remove_db_sidecars(db_path)?;
    let staged_rollback = sibling(db_path, &format!(".handoff-rollback-{}", Uuid::new_v4()));
    let mut staged_cleanup = Cleanup::new(staged_rollback.clone());
    fs::copy(rollback_path, &staged_rollback)?;
    remove_db_sidecars(&staged_rollback)?;
    seal_sqlite_image(&staged_rollback)?;
    atomic_replace(&staged_rollback, db_path)?;
    staged_cleanup.disarm();
    Ok(exclusive)
}

/// Close exclusive, wait for shared (timeout), then open+reinspect the live DB.
///
/// Callers must drop every Database handle on `workspace` before invoking this.
/// After exclusive is dropped this never rolls live back.
pub fn reopen_under_shared_lease(
    workspace: &Path,
    exclusive: WorkspaceLease,
) -> Result<OpenedWorkspaceDb, MigrationSupervisorError> {
    handoff_verified_live_to_shared(workspace, exclusive, "MIGRATION_HANDOFF_BUSY", None)
}

/// Like [`reopen_under_shared_lease`] but uses a restore-specific busy code.
pub fn reopen_under_shared_lease_for_restore(
    workspace: &Path,
    exclusive: WorkspaceLease,
) -> Result<OpenedWorkspaceDb, MigrationSupervisorError> {
    handoff_verified_live_to_shared(workspace, exclusive, "RESTORE_HANDOFF_BUSY", None)
}

fn handoff_verified_live_to_shared(
    workspace: &Path,
    exclusive: WorkspaceLease,
    busy_code: &str,
    failpoint: Option<Failpoint>,
) -> Result<OpenedWorkspaceDb, MigrationSupervisorError> {
    drop(exclusive);
    if let Err(error) = hit_failpoint(failpoint, Failpoint::SharedHandoffBusy) {
        return Err(MigrationSupervisorError::Message(format!(
            "{busy_code}: {error}"
        )));
    }
    let lease = match workspace_lease::acquire_shared(workspace, HANDOFF_SHARED_TIMEOUT) {
        Ok(lease) => lease,
        Err(workspace_lease::LeaseError::Busy { .. }) => {
            return Err(MigrationSupervisorError::Message(format!(
                "{busy_code}: timed out waiting for shared lease after verified live install"
            )));
        }
        Err(error) => return Err(error.into()),
    };
    let db_path = workspace.join("grimodex.db");
    let database = Database::new(&db_path)?;
    reinspect_current_authority(&database)?;
    database.recover_open_time_state_without_schema_ddl()?;
    Ok(OpenedWorkspaceDb { database, lease })
}

/// DDL-free reopen of an already-current live DB under a shared lease.
///
/// Used for same-path pre-replace failure recovery and restore reactivation.
/// Never runs schema migration DDL; mismatches return
/// `WORKSPACE_REACTIVATION_FAILED` / Safe Mode style errors.
pub fn reopen_existing_current_authority(
    workspace: &Path,
) -> Result<OpenedWorkspaceDb, MigrationSupervisorError> {
    let lease = workspace_lease::try_acquire_shared(workspace).map_err(|error| {
        MigrationSupervisorError::Message(format!(
            "WORKSPACE_REACTIVATION_FAILED: shared lease: {error}"
        ))
    })?;
    let db_path = workspace.join("grimodex.db");
    if !db_path.exists() {
        drop(lease);
        return Err(MigrationSupervisorError::Message(
            "WORKSPACE_REACTIVATION_FAILED: grimodex.db is missing".to_string(),
        ));
    }
    let database = Database::new(&db_path).map_err(|error| {
        MigrationSupervisorError::Message(format!(
            "WORKSPACE_REACTIVATION_FAILED: open failed: {error}"
        ))
    })?;
    reinspect_current_authority(&database).map_err(|error| {
        MigrationSupervisorError::Message(format!("WORKSPACE_REACTIVATION_FAILED: {error}"))
    })?;
    database
        .recover_open_time_state_without_schema_ddl()
        .map_err(|error| {
            MigrationSupervisorError::Message(format!(
                "WORKSPACE_REACTIVATION_FAILED: open-time recovery: {error}"
            ))
        })?;
    Ok(OpenedWorkspaceDb { database, lease })
}

fn reinspect_current_authority(database: &Database) -> Result<(), MigrationSupervisorError> {
    let version: i32 = database
        .with_conn(|conn| Ok(conn.pragma_query_value(None, "user_version", |row| row.get(0))?))?;
    if version != SCHEMA_VERSION {
        return Err(MigrationSupervisorError::Message(format!(
            "WORKSPACE_SAFE_MODE: reopened db user_version {version} != {SCHEMA_VERSION}"
        )));
    }
    let ok = database.with_conn(has_current_schema_checkpoint_invariants)?;
    if !ok {
        return Err(MigrationSupervisorError::Message(
            "WORKSPACE_SAFE_MODE: reopened db failed current schema invariants".to_string(),
        ));
    }
    if let Some(error) = database.quick_check()? {
        return Err(MigrationSupervisorError::Message(format!(
            "MIGRATION_SOURCE_INTEGRITY_FAILED: reopened quick_check={error}"
        )));
    }
    Ok(())
}

fn rollback_after_live_replaced(
    workspace: &Path,
    db_path: &Path,
    snapshot: &SnapshotArtifacts,
    error_code: &str,
    detail: String,
    exclusive: WorkspaceLease,
) -> Result<WorkspaceOpenDbOutcome, MigrationSupervisorError> {
    // Keep exclusive while restoring. Never Cleanup-delete the snapshot.
    let restore_result = (|| -> Result<(), MigrationSupervisorError> {
        // Drop any WAL/SHM created by a failed reopen before restoring.
        remove_db_sidecars(db_path)?;
        let staged_rollback = sibling(db_path, &format!(".migration-rollback-{}", Uuid::new_v4()));
        let mut staged_cleanup = Cleanup::new(staged_rollback.clone());
        fs::copy(&snapshot.db_path, &staged_rollback)?;
        remove_db_sidecars(&staged_rollback)?;
        seal_sqlite_image(&staged_rollback)?;
        atomic_replace(&staged_rollback, db_path)?;
        staged_cleanup.disarm();
        Ok(())
    })();

    match restore_result {
        Ok(()) => {
            drop(exclusive);
            Ok(WorkspaceOpenDbOutcome::RecoveryRequired {
                reason: format!(
                    "WORKSPACE_SAFE_MODE: migration failed after live replace; restored pre-migration snapshot. {detail}"
                ),
                error_code: error_code.to_string(),
                snapshot_path: snapshot.db_path.clone(),
                available_backups: list_recovery_candidates(workspace),
            })
        }
        Err(rollback_error) => {
            // Preserve exclusive holder until caller observes the error, then
            // drop so operators can still inspect. Snapshot must remain on disk.
            drop(exclusive);
            Err(MigrationSupervisorError::Message(format!(
                "MIGRATION_SESSION_LOST: rollbackPath={} detail={detail}; rollback={rollback_error}",
                snapshot.db_path.display()
            )))
        }
    }
}

struct SnapshotArtifacts {
    staged_digest: String,
    db_path: PathBuf,
    manifest_path: PathBuf,
    sha256: String,
    migration_id: String,
}

fn create_migration_snapshot(
    workspace: &Path,
    live: &rusqlite::Connection,
    inspection: &WorkspaceSchemaInspection,
    staged: &Path,
    #[cfg(unix)] reserved: fs::Metadata,
    failpoint: Option<Failpoint>,
) -> Result<SnapshotArtifacts, MigrationSupervisorError> {
    let migrations_dir = workspace.join("backups/migrations");
    fs::create_dir_all(&migrations_dir)?;
    let probe = migrations_dir.join(format!(".write-probe-{}", Uuid::new_v4()));
    File::create(&probe).map_err(|e| {
        MigrationSupervisorError::Message(format!("MIGRATION_BACKUP_DIRECTORY_UNWRITABLE: {e}"))
    })?;
    let _ = fs::remove_file(&probe);

    let migration_id = Uuid::new_v4().to_string();
    let stamp = Utc::now().format("%Y%m%d-%H%M%S%3f");
    let base = format!(
        "migration-{stamp}-schema-{}-to-{}-{migration_id}",
        inspection.current_schema_version, SCHEMA_VERSION
    );
    let snap_path = migrations_dir.join(format!("{base}.db"));
    let manifest_path = migrations_dir.join(format!("{base}.json"));

    let pending = PendingSnapshot::create(&snap_path)?;
    // A pre-migration copy keeps derived tables that older schemas may lack.
    live_db_watch::checkpoint_truncate(live)?;
    let snapshot = crate::SnapshotCopy::capture(live)?;
    // Scrubbing mutates the capture, so stage the future live DB first.
    #[cfg(test)]
    agent_runs_snapshot_tests::before_staged_write(staged);
    snapshot.write_unscrubbed(staged)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !fs::symlink_metadata(staged).is_ok_and(|image| {
            image.is_file()
                && (image.dev(), image.ino()) == (reserved.dev(), reserved.ino())
                && image.mode() & 0o077 == 0
        }) {
            return Err(MigrationSupervisorError::Message(
                "MIGRATION_SOURCE_INTEGRITY_FAILED: staged image was replaced".into(),
            ));
        }
    }
    hit_failpoint(failpoint, Failpoint::AfterStagedCopy)?;
    #[cfg(test)]
    agent_runs_snapshot_tests::after_staged_copy(staged);
    let image = Database::open_existing(existing_image(staged)?)?;
    if !snapshot.matches_staged_counts(&image)? {
        return Err(MigrationSupervisorError::Message(
            "MIGRATION_SOURCE_INTEGRITY_FAILED: staged image differs from capture".into(),
        ));
    }
    if let Some(error) = image.quick_check()? {
        return Err(MigrationSupervisorError::Message(format!(
            "MIGRATION_SOURCE_INTEGRITY_FAILED: staged quick_check failed: {error}"
        )));
    }
    drop(image);
    let staged_digest = staged_digest(staged)?;
    snapshot.write_scrubbed(&pending.path)?;
    if let Some(error) = Database::new(&pending.path)?.quick_check()? {
        return Err(MigrationSupervisorError::Message(format!(
            "MIGRATION_SOURCE_INTEGRITY_FAILED: snapshot quick_check failed: {error}"
        )));
    }

    pending.publish(&snap_path)?;
    let sha256 = sha256_file(&snap_path)?;
    let size_bytes = fs::metadata(&snap_path)?.len();
    let identity = workspace_identity(workspace);
    let manifest = MigrationSnapshotManifest {
        version: 1,
        source_schema_version: inspection.current_schema_version,
        target_schema_version: SCHEMA_VERSION,
        app_version: resolved_app_version(),
        database_file_name: snap_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("grimodex.db")
            .to_string(),
        size_bytes,
        sha256: sha256.clone(),
        created_at: Utc::now().to_rfc3339(),
        source_workspace_identity: identity,
        migration_id: migration_id.clone(),
    };
    write_json_atomic(&manifest_path, &manifest)?;

    Ok(SnapshotArtifacts {
        staged_digest,
        db_path: snap_path,
        manifest_path,
        sha256,
        migration_id,
    })
}

fn verify_snapshot_checksum(snapshot: &SnapshotArtifacts) -> Result<(), MigrationSupervisorError> {
    let actual = sha256_file(&snapshot.db_path)?;
    if actual != snapshot.sha256 {
        return Err(MigrationSupervisorError::Message(
            "MIGRATION_SOURCE_INTEGRITY_FAILED: snapshot checksum mismatch".to_string(),
        ));
    }
    Ok(())
}

fn write_receipt(
    workspace: &Path,
    snapshot: &SnapshotArtifacts,
    inspection: &WorkspaceSchemaInspection,
) -> Result<PathBuf, MigrationSupervisorError> {
    let receipt_dir = workspace.join("backups/migrations");
    let stamp = Utc::now().format("%Y%m%d-%H%M%S%3f");
    let receipt_path = receipt_dir.join(format!(
        "receipt-{}-to-{}-{}-{}.json",
        inspection.current_schema_version, SCHEMA_VERSION, stamp, snapshot.migration_id
    ));
    let body = serde_json::json!({
        "version": 1,
        "migrationId": snapshot.migration_id,
        "fromSchema": inspection.current_schema_version,
        "toSchema": SCHEMA_VERSION,
        "appVersion": resolved_app_version(),
        "snapshot": snapshot.db_path.file_name().and_then(|s| s.to_str()),
        "snapshotSha256": snapshot.sha256,
        "manifest": snapshot.manifest_path.file_name().and_then(|s| s.to_str()),
        "manifestSha256": sha256_file(&snapshot.manifest_path).ok(),
        "completedAt": Utc::now().to_rfc3339(),
    });
    write_json_atomic(&receipt_path, &body)?;
    Ok(receipt_path)
}

/// App version for migration metadata. Prefer runtime/shell injection over the
/// grimodex-db crate version (which is always 0.1.0).
pub fn resolved_app_version() -> String {
    std::env::var("GRIMODEX_APP_VERSION")
        .or_else(|_| std::env::var("npm_package_version"))
        .unwrap_or_else(|_| {
            option_env!("GRIMODEX_APP_VERSION")
                .unwrap_or("unknown")
                .to_string()
        })
}

pub fn inspect_workspace_schema(
    workspace: &Path,
    db_path: &Path,
) -> Result<WorkspaceSchemaInspection, MigrationSupervisorError> {
    let _ = workspace;
    let meta = fs::metadata(db_path)?;
    let wal_size = fs::metadata(sidecar(db_path, "-wal"))
        .map(|m| m.len())
        .unwrap_or(0);
    let conn =
        rusqlite::Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let current: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let quick: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .unwrap_or_else(|_| "error".to_string());
    if quick != "ok" {
        return Err(MigrationSupervisorError::Message(format!(
            "MIGRATION_SOURCE_INTEGRITY_FAILED: live quick_check={quick}"
        )));
    }
    Ok(WorkspaceSchemaInspection {
        current_schema_version: current,
        target_schema_version: SCHEMA_VERSION,
        database_size_bytes: meta.len(),
        wal_size_bytes: wal_size,
        quick_check_ok: true,
    })
}

fn live_invariants_ok(db_path: &Path) -> Result<bool, MigrationSupervisorError> {
    let conn =
        rusqlite::Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    Ok(has_current_schema_checkpoint_invariants(&conn)?)
}

/// Shared post-migrate verification used by Migration Supervisor and restore preflight.
pub fn verify_migrated_db(path: &Path) -> anyhow::Result<()> {
    let db = Database::open_existing(existing_image(path)?)?;
    let version: i32 =
        db.with_conn(|conn| Ok(conn.pragma_query_value(None, "user_version", |row| row.get(0))?))?;
    anyhow::ensure!(
        version == SCHEMA_VERSION,
        "migrated db user_version {version} != {SCHEMA_VERSION}"
    );
    let ok = db.with_conn(has_current_schema_checkpoint_invariants)?;
    anyhow::ensure!(ok, "migrated db failed schema checkpoint invariants");
    if let Some(error) = db.quick_check()? {
        anyhow::bail!("migrated db quick_check failed: {error}");
    }
    let fk_violations: i64 = db.with_conn(|conn| {
        let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
        let count = stmt.query_map([], |_| Ok(()))?.count();
        Ok(count as i64)
    })?;
    anyhow::ensure!(fk_violations == 0, "foreign_key_check reported violations");
    drop(db);
    let _reopen = Database::open_existing(existing_image(path)?)?;
    Ok(())
}

fn ensure_disk_budget(
    workspace: &Path,
    inspection: &WorkspaceSchemaInspection,
    failpoint: Option<Failpoint>,
) -> Result<(), MigrationSupervisorError> {
    if failpoint == Some(Failpoint::DiskFull) {
        return Err(MigrationSupervisorError::Failpoint(Failpoint::DiskFull));
    }
    let required = inspection
        .database_size_bytes
        .saturating_mul(3)
        .saturating_add(inspection.wal_size_bytes)
        .saturating_add(64 * 1024 * 1024);
    if let Some(available) = available_bytes(workspace) {
        if available < required {
            return Err(MigrationSupervisorError::Message(format!(
                "MIGRATION_INSUFFICIENT_DISK_SPACE: need {required} bytes, have {available}"
            )));
        }
    }
    Ok(())
}

fn available_bytes(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::ffi::CString;
        let path_str = path.to_str()?;
        let c_path = CString::new(path_str).ok()?;
        // SAFETY: c_path is a valid NUL-terminated path; stat is stack-local.
        unsafe {
            let mut stat: libc::statvfs = std::mem::zeroed();
            if libc::statvfs(c_path.as_ptr(), &mut stat) == 0 {
                return Some(stat.f_bavail as u64 * stat.f_frsize as u64);
            }
        }
        None
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut free_bytes: u64 = 0;
        let mut total: u64 = 0;
        let mut total_free: u64 = 0;
        // SAFETY: wide is NUL-terminated; out pointers are stack locals.
        let ok = unsafe {
            GetDiskFreeSpaceExW(wide.as_ptr(), &mut free_bytes, &mut total, &mut total_free)
        };
        if ok != 0 {
            Some(free_bytes)
        } else {
            None
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        None
    }
}

/// Fail-closed seal: checkpoint WAL (busy must be 0), close, remove sidecars,
/// sync the main DB file.
pub fn seal_sqlite_image(db_path: &Path) -> Result<(), MigrationSupervisorError> {
    {
        let conn = rusqlite::Connection::open_with_flags(
            existing_image(db_path)?,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        let (busy, _log, _checkpointed): (i64, i64, i64) =
            conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
        if busy != 0 {
            return Err(MigrationSupervisorError::Message(format!(
                "MIGRATION_WAL_SEAL_FAILED: wal_checkpoint busy={busy}"
            )));
        }
    }
    remove_db_sidecars(db_path)?;
    sync_file(db_path).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!("sync sealed SQLite image {}: {error}", db_path.display()),
        )
    })?;
    Ok(())
}

#[cfg(feature = "test-failpoints")]
fn install_scene_ref_repair_failpoint(
    db: &Database,
    failpoint: Option<Failpoint>,
) -> anyhow::Result<()> {
    if !matches!(
        failpoint,
        Some(Failpoint::SceneRefRepairWrite | Failpoint::SceneRefRepairIncompleteMarker)
    ) {
        return Ok(());
    }
    db.with_conn(|conn| {
        // The second repair can fail only after the first repair has written.
        conn.execute_batch(
            "CREATE TEMP TRIGGER fail_scene_ref_repair_write
             BEFORE UPDATE OF scene_id, scene_ref ON main.change_events
             WHEN OLD.sequence = 2 AND EXISTS (
                 SELECT 1 FROM change_events
                  WHERE project_id = OLD.project_id AND sequence = 1 AND scene_ref IS NOT NULL
             )
             BEGIN SELECT RAISE(ABORT, 'migration.scene_ref_repair_write'); END;",
        )?;
        if failpoint == Some(Failpoint::SceneRefRepairIncompleteMarker) {
            let marker =
                grimodex_core::workspace_schema::CHANGE_EVENTS_SCENE_REF_REPAIR_INCOMPLETE_ID;
            conn.execute_batch(&format!(
                "CREATE TEMP TRIGGER fail_scene_ref_repair_marker
                 BEFORE INSERT ON main.schema_data_migrations WHEN NEW.migration_id = '{marker}'
                 BEGIN SELECT RAISE(ABORT, 'migration.scene_ref_repair_incomplete_marker'); END;"
            ))?;
        }
        Ok(())
    })
}

fn hit_failpoint(
    configured: Option<Failpoint>,
    point: Failpoint,
) -> Result<(), MigrationSupervisorError> {
    #[cfg(feature = "test-failpoints")]
    {
        if configured == Some(point) {
            park_subprocess_failpoint_if_requested(point)?;
            return Err(MigrationSupervisorError::Failpoint(point));
        }
        Ok(())
    }
    #[cfg(not(feature = "test-failpoints"))]
    {
        let _ = (configured, point);
        Ok(())
    }
}

#[cfg(feature = "test-failpoints")]
fn park_subprocess_failpoint_if_requested(
    point: Failpoint,
) -> Result<(), MigrationSupervisorError> {
    let Some(ready_path) = std::env::var_os("GRIMODEX_MIGRATION_FAILPOINT_READY_PATH") else {
        return Ok(());
    };
    let ready_path = PathBuf::from(ready_path);
    fs::write(&ready_path, format!("{}\n", point.as_str()))?;
    sync_file(&ready_path)?;
    loop {
        std::thread::park_timeout(Duration::from_secs(3600));
    }
}

fn existing_image(path: &Path) -> io::Result<&Path> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(io::Error::other("MIGRATION_STAGED_CONFLICT: invalid image"));
    }
    Ok(path)
}

fn staged_digest(path: &Path) -> io::Result<String> {
    for suffix in ["-wal", "-shm", "-journal"] {
        match fs::symlink_metadata(sidecar(path, suffix)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
            Ok(_) => return Err(io::Error::other("MIGRATION_STAGED_CONFLICT: sidecar")),
        }
    }
    sha256_file(existing_image(path)?)
}

fn sha256_file(path: &Path) -> io::Result<String> {
    sha256_reader(&mut File::open(path)?)
}

/// For a caller that must keep the handle open: closing any handle to a live
/// database releases SQLite's POSIX locks on it.
pub(crate) fn sha256_reader(file: &mut File) -> io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn write_json_atomic(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let tmp = sibling(path, &format!(".tmp-{}", Uuid::new_v4()));
    {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        serde_json::to_writer_pretty(&mut file, value).map_err(io::Error::other)?;
        file.sync_all()?;
    }
    crate::fs_replace::rename_replace_with_retry(&tmp, path)?;
    Ok(())
}

fn sync_file(path: &Path) -> io::Result<()> {
    // Windows denies FlushFileBuffers on a read-only handle (os error 5).
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    file.sync_all()
}

pub(crate) fn workspace_identity(workspace: &Path) -> String {
    let meta = workspace.join(".grimodex/workspace.json");
    if let Ok(bytes) = fs::read(&meta) {
        if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if let Some(id) = value.get("id").and_then(|v| v.as_str()) {
                return id.to_string();
            }
        }
    }
    workspace.display().to_string()
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_owned();
    os.push(suffix);
    PathBuf::from(os)
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    sibling(path, suffix)
}

fn remove_db_sidecars(db_path: &Path) -> io::Result<()> {
    remove_path_not_found_ok(&sidecar(db_path, "-wal"))?;
    remove_path_not_found_ok(&sidecar(db_path, "-shm"))?;
    Ok(())
}

fn remove_path_not_found_ok(path: &Path) -> io::Result<()> {
    match remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn atomic_replace(staged: &Path, destination: &Path) -> io::Result<()> {
    #[cfg(not(windows))]
    {
        fs::rename(staged, destination)
    }
    #[cfg(windows)]
    {
        if !destination.exists() {
            return fs::rename(staged, destination);
        }
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{ReplaceFileW, REPLACEFILE_WRITE_THROUGH};
        let destination_wide: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let staged_wide: Vec<u16> = staged
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let replaced = unsafe {
            ReplaceFileW(
                destination_wide.as_ptr(),
                staged_wide.as_ptr(),
                std::ptr::null(),
                REPLACEFILE_WRITE_THROUGH,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
        if replaced == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

/// List user backups and migration snapshots as restore candidates.
pub fn list_recovery_candidates(workspace: &Path) -> Vec<BackupInfo> {
    let mut out = list_backups_in(&workspace.join("backups"));
    let migrations = workspace.join("backups/migrations");
    if let Ok(entries) = fs::read_dir(&migrations) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".db") {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as u64)
                .unwrap_or(0);
            out.push(BackupInfo {
                file_name: format!("migrations/{name}"),
                size_bytes: meta.len(),
                modified_ms,
                format: "migration-db".to_string(),
            });
        }
    }
    out.sort_by(|left, right| {
        right
            .modified_ms
            .cmp(&left.modified_ms)
            .then_with(|| left.file_name.cmp(&right.file_name))
    });
    out
}

fn cleanup_orphaned_staging_files(
    lease: &WorkspaceLease,
    db_path: &Path,
) -> Result<(), MigrationSupervisorError> {
    fn identity(_path: &Path, meta: &fs::Metadata) -> io::Result<((u64, u64), u64)> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(((meta.dev(), meta.ino()), meta.nlink()))
        }
        #[cfg(windows)]
        {
            use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
            use windows_sys::Win32::Storage::FileSystem::{
                GetFileInformationByHandle, FILE_FLAG_OPEN_REPARSE_POINT,
            };
            let mut options = File::options();
            if meta.is_symlink() {
                options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
            }
            let file = options.read(true).open(_path)?;
            let mut info = std::mem::MaybeUninit::uninit();
            // SAFETY: file owns the handle; only success initializes the output.
            if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, info.as_mut_ptr()) }
                == 0
            {
                return Err(io::Error::last_os_error());
            }
            let info = unsafe { info.assume_init() };
            let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
            let id = (info.dwVolumeSerialNumber.into(), index);
            Ok((id, info.nNumberOfLinks.into()))
        }
        #[cfg(not(any(unix, windows)))]
        Err(io::Error::other("file identity unavailable"))
    }

    if lease.mode() != workspace_lease::LeaseMode::Exclusive {
        return Err(io::Error::other("MIGRATION_CLEANUP_REQUIRES_EXCLUSIVE").into());
    }
    if !fs::symlink_metadata(db_path)?.is_file() {
        return Err(MigrationSupervisorError::Message(
            "MIGRATION_LIVE_NOT_REGULAR: refusing staging cleanup".into(),
        ));
    }
    // SQLite may name sidecars after the resolved target. Compare identities, not paths.
    let mut protected = Vec::new();
    for base in [db_path, &fs::canonicalize(db_path)?] {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let path = sidecar(base, suffix);
            let meta = match fs::symlink_metadata(&path) {
                Err(e) if !suffix.is_empty() && e.kind() == io::ErrorKind::NotFound => continue,
                result => result?,
            };
            protected.push(identity(&path, &meta)?);
            if meta.is_symlink() {
                protected.push(identity(&path, &fs::metadata(&path)?)?);
            }
        }
    }
    // If replacement could strand a live hard link, inspecting aliases is mandatory.
    let check_alias = protected.iter().any(|&(_, links)| links == 2);
    let remove_if_staged = |entry: fs::DirEntry| -> io::Result<()> {
        let name = entry.file_name();
        let Some((id, suffix)) = name
            .to_str()
            .and_then(|name| name.strip_prefix("grimodex.db.migration-"))
            .and_then(|tail| tail.split_at_checked(36))
        else {
            return Ok(());
        };
        if !matches!(suffix, "" | "-wal" | "-shm" | "-journal") || Uuid::try_parse(id).is_err() {
            return Ok(());
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_file() {
            tracing::warn!("migration: skipping non-regular staging entry");
            return Ok(());
        }
        let (id, links) = identity(&path, &meta)?;
        let aliases_live = protected.iter().any(|&(live, _)| live == id);
        if check_alias && aliases_live && links == 2 {
            return Err(io::Error::other(
                "MIGRATION_LIVE_ALIAS: refusing replacement",
            ));
        }
        if links != 1 || aliases_live {
            tracing::warn!("migration: skipping hard-linked staging entry or live DB alias");
            return Ok(());
        }
        remove_staging_file(&path);
        Ok(())
    };

    let workspace = lease
        .path()
        .parent()
        .ok_or_else(|| io::Error::other("missing workspace for staging cleanup"))?;
    let entries = match fs::read_dir(workspace) {
        Err(error) if !check_alias => {
            tracing::warn!("migration: cannot list staging files: {error}");
            return Ok(());
        }
        result => result?,
    };
    for entry in entries {
        match entry.and_then(remove_if_staged) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) if check_alias => return Err(e.into()),
            Err(e) => tracing::warn!("migration: cannot inspect staging entry: {e}"),
        }
    }
    Ok(())
}

fn remove_staging_file(path: &Path) {
    if let Err(error) = remove_path_not_found_ok(path) {
        tracing::warn!("migration: cannot remove {}: {error}", path.display());
    }
}

struct Cleanup {
    path: PathBuf,
    armed: bool,
}

impl Cleanup {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        if self.armed {
            for suffix in ["", "-wal", "-shm", "-journal"] {
                remove_staging_file(&sidecar(&self.path, suffix));
            }
        }
    }
}

/// Convenience wrapper used by workspace open.
///
/// [`WorkspaceOpenDbOutcome::RecoveryRequired`] and [`SafeMode`] become errors
/// carrying `WORKSPACE_SAFE_MODE` — callers must not publish DB authority.
pub fn prepare_database_for_open(
    workspace: &Path,
) -> AppResult<(OpenedWorkspaceDb, Option<OpenMigrationInfo>)> {
    match open_or_migrate_workspace_db(workspace)? {
        WorkspaceOpenDbOutcome::Ready { opened, .. } => Ok((opened, None)),
        WorkspaceOpenDbOutcome::Migrated {
            opened,
            from_schema,
            to_schema,
            receipt_path,
        } => Ok((
            opened,
            Some(OpenMigrationInfo {
                from_schema,
                to_schema,
                receipt_path: receipt_path.display().to_string(),
                recovered: false,
                error_code: None,
            }),
        )),
        WorkspaceOpenDbOutcome::RecoveryRequired {
            reason,
            error_code,
            snapshot_path,
            available_backups,
        } => Err(AppError::Anyhow(anyhow::anyhow!(
            "{reason} [{error_code}] snapshot={} backups={}",
            snapshot_path.display(),
            available_backups.len()
        ))),
        WorkspaceOpenDbOutcome::SafeMode {
            reason,
            available_backups,
        } => Err(AppError::Anyhow(anyhow::anyhow!(
            "{reason} backups={}",
            available_backups.len()
        ))),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenMigrationInfo {
    pub from_schema: i32,
    pub to_schema: i32,
    pub receipt_path: String,
    pub recovered: bool,
    pub error_code: Option<String>,
}

#[cfg(test)]
#[cfg(any(unix, windows))]
mod disk_budget_tests {
    use super::*;

    #[test]
    fn inadequate_capacity_reports_insufficient_disk_space() {
        let workspace = std::env::temp_dir();
        let inspection = WorkspaceSchemaInspection {
            current_schema_version: SCHEMA_VERSION,
            target_schema_version: SCHEMA_VERSION,
            database_size_bytes: u64::MAX,
            wal_size_bytes: 0,
            quick_check_ok: true,
        };
        let error = ensure_disk_budget(&workspace, &inspection, None)
            .expect_err("the required capacity cannot be available");
        assert!(
            error
                .to_string()
                .contains("MIGRATION_INSUFFICIENT_DISK_SPACE"),
            "{error}"
        );
    }
}

#[cfg(test)]
mod agent_runs_snapshot_tests {
    use super::*;
    use crate::agent_runs_schema_tests::{
        assert_scrubbed_snapshot, assert_snapshot_body_bytes, seed_snapshot_contents,
        temp_workspace,
    };

    #[test]
    fn agent_runs_migration_snapshot_scrubs_copy() {
        let dir = temp_workspace();
        let live = dir.join("grimodex.db");
        drop(seed_snapshot_contents(&live));
        let inspection = inspect_workspace_schema(&dir, &live).expect("inspect live");
        let source = rusqlite::Connection::open(&live).expect("open live");
        let staged = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
        #[cfg(unix)]
        let reserved = {
            use std::os::unix::fs::OpenOptionsExt;
            File::options()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&staged)
                .unwrap()
                .metadata()
                .unwrap()
        };
        let snapshot = create_migration_snapshot(
            &dir,
            &source,
            &inspection,
            &staged,
            #[cfg(unix)]
            reserved,
            None,
        )
        .expect("snapshot");
        drop(source);

        assert_snapshot_body_bytes(&staged, true);
        assert_scrubbed_snapshot(&snapshot.db_path);
        verify_snapshot_checksum(&snapshot).expect("checksum reflects scrubbed bytes");
        assert_snapshot_body_bytes(&live, true);
        fs::remove_dir_all(dir).expect("clean migration fixture");
    }

    fn run_contents(
        conn: &rusqlite::Connection,
    ) -> anyhow::Result<Vec<Vec<rusqlite::types::Value>>> {
        let mut rows = Vec::new();
        for sql in [
            "SELECT run_id, status, interrupt_reason, resumable, not_resumable_reason,
                    checkpoint, checkpoint_step, checkpoint_digest, tool_call_ledger
             FROM agent_runs ORDER BY run_id",
            "SELECT run_id, interaction_id, request, resolution, target_basis
             FROM agent_run_interactions ORDER BY run_id, interaction_id",
            "SELECT run_id, step_number, parts_json FROM mastra_message_parts
             WHERE run_id IS NOT NULL ORDER BY run_id, step_number",
        ] {
            let mut statement = conn.prepare(sql)?;
            let columns = statement.column_count();
            let mut result = statement.query([])?;
            while let Some(row) = result.next()? {
                rows.push(
                    (0..columns)
                        .map(|i| row.get(i))
                        .collect::<rusqlite::Result<_>>()?,
                );
            }
        }
        Ok(rows)
    }

    #[test]
    fn agent_runs_survive_schema_upgrade_migration() {
        let dir = temp_workspace();
        let live = dir.join("grimodex.db");
        let db = seed_snapshot_contents(&live);
        let previous = SCHEMA_VERSION - 1;
        db.with_conn(|conn| Ok(conn.pragma_update(None, "user_version", previous)?))
            .expect("set previous schema marker");
        let before = db.with_conn(run_contents).expect("read original runs");
        drop(db);

        let outcome = open_or_migrate_workspace_db(&dir).expect("open workspace");
        let WorkspaceOpenDbOutcome::Migrated {
            opened,
            from_schema,
            to_schema,
            receipt_path,
        } = outcome
        else {
            panic!("expected schema upgrade, got {outcome:?}");
        };
        assert_eq!((from_schema, to_schema), (previous, SCHEMA_VERSION));
        let after = opened
            .database
            .with_conn(run_contents)
            .expect("read migrated runs");
        drop(opened);

        let receipt: serde_json::Value =
            serde_json::from_slice(&fs::read(receipt_path).expect("read receipt"))
                .expect("receipt JSON");
        let snapshot = dir
            .join("backups/migrations")
            .join(receipt["snapshot"].as_str().expect("snapshot name"));
        assert_scrubbed_snapshot(&snapshot);
        fs::remove_dir_all(dir).expect("clean migration fixture");
        assert_eq!(after, before, "only the backup should be scrubbed");
    }

    fn assert_no_staging_or_copied_bodies(workspace: &Path) {
        let mut dirs = vec![workspace.to_owned()];
        while let Some(dir) = dirs.pop() {
            for entry in fs::read_dir(dir).expect("list fixture") {
                let path = entry.expect("fixture entry").path();
                let relative = path.strip_prefix(workspace).expect("workspace file");
                let name = relative.to_str().expect("fixture name");
                assert!(!name.starts_with("grimodex.db.migration-"), "{name}");
                if path.is_dir() {
                    dirs.push(path);
                } else if !matches!(
                    name,
                    "grimodex.db" | "grimodex.db-wal" | "grimodex.db-shm" | "grimodex.db-journal"
                ) {
                    assert_snapshot_body_bytes(&path, false);
                }
            }
        }
    }

    #[test]
    fn agent_runs_migration_snapshot_removes_copy_on_scrub_failure() {
        let dir = temp_workspace();
        let live = dir.join("grimodex.db");
        let db = seed_snapshot_contents(&live);
        db.with_conn(|conn| {
            conn.pragma_update(None, "user_version", SCHEMA_VERSION - 1)?;
            Ok(conn.execute_batch("DROP TABLE agent_run_interactions")?)
        })
        .expect("break scrub schema");
        drop(db);

        let outcome = open_or_migrate_workspace_db(&dir).expect("open workspace");
        let WorkspaceOpenDbOutcome::SafeMode { reason, .. } = outcome else {
            panic!("scrub must fail, got {outcome:?}");
        };
        assert!(
            reason.contains("AGENT_RUN_SNAPSHOT_SCRUB_FAILED"),
            "{reason}"
        );
        assert!(live.is_file());
        assert_no_staging_or_copied_bodies(&dir);
        assert_eq!(
            fs::read_dir(dir.join("backups/migrations"))
                .expect("list snapshots")
                .count(),
            0
        );
        fs::remove_dir_all(dir).expect("clean migration fixture");
    }

    #[cfg(feature = "test-failpoints")]
    #[test]
    fn agent_runs_migration_failure_removes_staged_bodies() {
        for point in [
            Failpoint::AfterStagedCopy,
            Failpoint::AfterSnapshot,
            Failpoint::AfterMigrate,
        ] {
            let dir = temp_workspace();
            let live = dir.join("grimodex.db");
            let db = seed_snapshot_contents(&live);
            db.with_conn(|conn| {
                Ok(conn.pragma_update(None, "user_version", SCHEMA_VERSION - 1)?)
            })
            .expect("set previous schema marker");
            drop(db);

            let outcome = open_or_migrate_workspace_db_with_failpoint(&dir, Some(point))
                .expect("open workspace");
            let WorkspaceOpenDbOutcome::SafeMode {
                reason,
                available_backups,
            } = outcome
            else {
                panic!("expected SafeMode at {point:?}, got {outcome:?}");
            };
            assert!(reason.contains(point.as_str()), "{reason}");
            assert_snapshot_body_bytes(&live, true);
            assert_no_staging_or_copied_bodies(&dir);
            assert_eq!(
                available_backups.iter().any(|b| b.format == "migration-db"),
                point != Failpoint::AfterStagedCopy,
                "the staged image must be written before publishing the snapshot"
            );
            fs::remove_dir_all(dir).expect("clean migration fixture");
        }
    }

    use std::cell::Cell;

    type StagedHook = Cell<Option<fn(&Path)>>;
    thread_local! {
        static BEFORE_STAGED_WRITE: StagedHook = const { Cell::new(None) };
        static AFTER_STAGED_COPY: StagedHook = const { Cell::new(None) };
        static AFTER_SNAPSHOT: StagedHook = const { Cell::new(None) };
        static BEFORE_SEAL: StagedHook = const { Cell::new(None) };
        static BEFORE_REPLACE: StagedHook = const { Cell::new(None) };
        static BLOCK_REMOVE: Cell<bool> = const { Cell::new(false) };
    }

    pub(super) fn before_staged_write(path: &Path) {
        if let Some(change) = BEFORE_STAGED_WRITE.take() {
            change(path);
        }
    }

    pub(super) fn after_staged_copy(path: &Path) {
        if let Some(change) = AFTER_STAGED_COPY.take() {
            change(path);
        }
    }

    pub(super) fn after_snapshot(path: &Path) {
        if let Some(change) = AFTER_SNAPSHOT.take() {
            change(path);
        }
    }

    pub(super) fn before_seal(path: &Path) {
        if let Some(change) = BEFORE_SEAL.take() {
            change(path);
        }
    }

    pub(super) fn before_replace(path: &Path) {
        if let Some(change) = BEFORE_REPLACE.take() {
            change(path);
        }
    }

    pub(super) fn remove_file(path: impl AsRef<Path>) -> io::Result<()> {
        let path = path.as_ref();
        // Sealing also tries to unlink already-absent sidecars; keep their NotFound.
        if BLOCK_REMOVE.get()
            && path.exists()
            && path
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("grimodex.db.migration-")
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "blocked staging unlink",
            ));
        }
        fs::remove_file(path)
    }

    fn previous_workspace() -> (PathBuf, PathBuf) {
        let dir = temp_workspace();
        let live = dir.join("grimodex.db");
        let db = seed_snapshot_contents(&live);
        db.with_conn(|conn| Ok(conn.pragma_update(None, "user_version", SCHEMA_VERSION - 1)?))
            .expect("previous version");
        (dir, live)
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn agent_runs_migration_guard_live_symlink_preserves_target_and_orphans() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_file as symlink;
        let (dir, live) = previous_workspace();
        rusqlite::Connection::open(&live)
            .unwrap()
            .pragma_update(None, "journal_mode", "DELETE")
            .unwrap();
        let target = dir.join(format!("grimodex.db.migration-{}", Uuid::new_v4()));
        // A journal belonging to the target can stop SQLite before orphan cleanup.
        let orphan = dir.join(format!("grimodex.db.migration-{}-journal", Uuid::new_v4()));
        fs::rename(&live, &target).unwrap();
        fs::write(&orphan, b"reserved").unwrap();
        let before = sha256_file(&target).unwrap();
        if let Err(error) = symlink(&target, &live) {
            #[cfg(windows)]
            if error.raw_os_error() == Some(1314) {
                fs::remove_dir_all(dir).unwrap();
                return; // Creating symlinks requires Developer Mode or the symlink privilege.
            }
            panic!("create symlink: {error}");
        }
        assert_eq!(fs::read_link(&live).unwrap(), target);
        let result = open_or_migrate_workspace_db(&dir);
        assert!(
            matches!(&result, Ok(WorkspaceOpenDbOutcome::SafeMode { reason, .. })
                if reason.contains("MIGRATION_LIVE_NOT_REGULAR")),
            "cleanup guard not reached: {result:?}"
        );
        assert!(live.is_symlink() && target.is_file(), "{result:?}");
        assert_eq!(sha256_file(&target).unwrap(), before);
        assert_eq!(fs::read(orphan).unwrap(), b"reserved");
        assert_snapshot_body_bytes(&target, true);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn agent_runs_migration_guard_exclusive_cleanup_refuses_live_link_with_wal() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_file as symlink;
        let dir = temp_workspace();
        let live = dir.join("grimodex.db");
        let target = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
        let db = seed_snapshot_contents(&target);
        let before = db.with_conn(run_contents).unwrap();
        if let Err(error) = symlink(&target, &live) {
            #[cfg(windows)]
            if error.raw_os_error() == Some(1314) {
                drop(db);
                fs::remove_dir_all(dir).unwrap();
                return;
            }
            panic!("create symlink: {error}");
        }
        let link = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
        let orphan = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
        symlink(&target, &link).unwrap();
        fs::write(&orphan, b"orphan").unwrap();
        // Keep a writer open: the current runs still depend on the target's WAL.
        let exclusive = workspace_lease::acquire_exclusive_for_migration(&dir).unwrap();
        let error = cleanup_orphaned_staging_files(&exclusive, &live).unwrap_err();
        assert!(error.to_string().contains("MIGRATION_LIVE_NOT_REGULAR"));
        assert_eq!(db.with_conn(run_contents).unwrap(), before);
        assert!(live.is_symlink() && link.is_symlink() && target.is_file());
        for suffix in ["-wal", "-shm"] {
            assert!(sidecar(&target, suffix).is_file());
        }
        assert_eq!(fs::read(orphan).unwrap(), b"orphan");
        drop(exclusive);
        drop(db);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn agent_runs_migration_guard_live_journal_survives_cleanup() {
        use std::os::unix::fs::symlink;
        let (dir, live) = previous_workspace();
        let target = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
        let journal = sidecar(&target, "-journal");
        fs::rename(&live, &target).unwrap();
        symlink(&target, &live).unwrap();
        fs::write(&journal, b"hot journal").unwrap();
        let exclusive = workspace_lease::acquire_exclusive_for_migration(&dir).unwrap();
        let error = cleanup_orphaned_staging_files(&exclusive, &live).unwrap_err();
        assert!(error.to_string().contains("MIGRATION_LIVE_NOT_REGULAR"));
        assert_eq!(fs::read(&journal).unwrap(), b"hot journal");

        // A regular live DB with only its journal linked reaches the identity check.
        fs::rename(&target, &live).unwrap();
        symlink(&journal, sidecar(&live, "-journal")).unwrap();
        cleanup_orphaned_staging_files(&exclusive, &live).unwrap();
        assert_eq!(fs::read(&journal).unwrap(), b"hot journal");
        drop(exclusive);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn agent_runs_migration_guard_live_sidecar_aliases_survive_cleanup() {
        use std::os::unix::fs::symlink;
        let dir = temp_workspace();
        let live = dir.join("grimodex.db");
        fs::write(&live, b"live").unwrap();
        let exclusive = workspace_lease::acquire_exclusive_for_migration(&dir).unwrap();
        for hard_link in [true, false] {
            let staged = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
            for suffix in ["-wal", "-shm"] {
                let alias = sidecar(&staged, suffix);
                let original = sidecar(&live, suffix);
                fs::write(&alias, suffix).unwrap();
                if hard_link {
                    fs::hard_link(&alias, &original).unwrap();
                } else {
                    symlink(&alias, &original).unwrap();
                }
            }
            let result = cleanup_orphaned_staging_files(&exclusive, &live);
            if hard_link {
                assert!(result
                    .unwrap_err()
                    .to_string()
                    .contains("MIGRATION_LIVE_ALIAS"));
            } else {
                result.unwrap();
            }
            for suffix in ["-wal", "-shm"] {
                let original = sidecar(&live, suffix);
                let alias = sidecar(&staged, suffix);
                assert_eq!(fs::read(alias).unwrap(), suffix.as_bytes());
                assert_eq!(fs::read(&original).unwrap(), suffix.as_bytes());
                fs::remove_file(original).unwrap();
            }
        }
        drop(exclusive);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agent_runs_migration_guard_never_unlinks_live_hard_links() {
        let (dir, live) = previous_workspace();
        let before = sha256_file(&live).unwrap();
        let alias = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
        let side = sibling(&alias, "-wal");
        for path in [&alias, &side] {
            fs::hard_link(&live, path).unwrap();
        }
        let first = open_or_migrate_workspace_db(&dir).unwrap();
        assert!(
            matches!(first, WorkspaceOpenDbOutcome::Migrated { .. }),
            "{first:?}"
        );
        drop(first);
        for path in [&alias, &side] {
            assert_eq!(sha256_file(path).expect("alias must survive"), before);
        }
        let second = open_or_migrate_workspace_db(&dir).unwrap();
        assert!(
            matches!(second, WorkspaceOpenDbOutcome::Ready { .. }),
            "{second:?}"
        );
        drop(second);
        for path in [&alias, &side] {
            assert_eq!(
                sha256_file(path).expect("alias must survive reopen"),
                before
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agent_runs_migration_guard_single_alias_cannot_become_an_orphan() {
        let (dir, live) = previous_workspace();
        let before = sha256_file(&live).unwrap();
        let alias = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
        fs::hard_link(&live, &alias).unwrap();
        for _ in 0..2 {
            let result = open_or_migrate_workspace_db(&dir).unwrap();
            assert!(
                matches!(result, WorkspaceOpenDbOutcome::SafeMode { .. }),
                "{result:?}"
            );
            assert_eq!(sha256_file(&live).unwrap(), before);
            assert_eq!(sha256_file(&alias).unwrap(), before);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    fn expect_damaged_stage_refused() -> String {
        let (dir, live) = previous_workspace();
        let before = sha256_file(&live).unwrap();
        let result = open_or_migrate_workspace_db(&dir).unwrap();
        let WorkspaceOpenDbOutcome::SafeMode { reason, .. } = result else {
            panic!("expected safe mode, got {result:?}");
        };
        assert_eq!(sha256_file(&live).unwrap(), before);
        assert_snapshot_body_bytes(&live, true);
        assert_no_staging_or_copied_bodies(&dir);
        fs::remove_dir_all(dir).unwrap();
        reason
    }

    #[cfg(unix)]
    fn expect_reservation_refused(change: fn(&Path)) {
        BEFORE_STAGED_WRITE.set(Some(change));
        let reason = expect_damaged_stage_refused();
        assert!(
            reason.contains("MIGRATION_SOURCE_INTEGRITY_FAILED: staged image was replaced"),
            "{reason}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn agent_runs_migration_guard_reserved_stage_replaced() {
        fn replace<const MODE: u32>(path: &Path) {
            use std::os::unix::fs::PermissionsExt;
            fs::hard_link(path, path.with_file_name("held-inode")).unwrap();
            fs::remove_file(path).unwrap();
            File::create_new(path)
                .unwrap()
                .set_permissions(fs::Permissions::from_mode(MODE))
                .unwrap();
        }
        expect_reservation_refused(replace::<0o644>);
        // A private replacement must fail on identity alone.
        expect_reservation_refused(replace::<0o600>);
    }

    #[cfg(unix)]
    #[test]
    fn agent_runs_migration_guard_reserved_stage_permissions_changed() {
        use std::os::unix::fs::PermissionsExt;
        expect_reservation_refused(|path| {
            fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
        });
    }

    #[test]
    fn agent_runs_migration_guard_missing_stage_after_snapshot() {
        AFTER_SNAPSHOT.set(Some(|path| fs::remove_file(path).unwrap()));
        expect_damaged_stage_refused();
    }

    #[test]
    fn agent_runs_migration_guard_truncated_stage_after_snapshot() {
        AFTER_SNAPSHOT.set(Some(|path| fs::write(path, []).unwrap()));
        expect_damaged_stage_refused();
    }

    #[test]
    fn agent_runs_migration_guard_empty_workspace_before_first_digest() {
        AFTER_STAGED_COPY.set(Some(|path| {
            fs::remove_file(path).unwrap();
            let empty = Database::new(path).unwrap();
            empty.migrate().unwrap();
            empty
                .with_conn(|conn| {
                    conn.pragma_update(None, "user_version", SCHEMA_VERSION - 1)?;
                    conn.execute("DELETE FROM projects", [])?;
                    let count: i64 =
                        conn.query_row("SELECT count(*) FROM projects", [], |r| r.get(0))?;
                    assert_eq!(count, 0);
                    Ok(())
                })
                .unwrap();
            assert_eq!(empty.quick_check().unwrap(), None);
        }));
        let reason = expect_damaged_stage_refused();
        assert!(
            reason.contains("MIGRATION_SOURCE_INTEGRITY_FAILED: staged image differs from capture"),
            "{reason}"
        );
    }

    #[test]
    fn agent_runs_migration_guard_same_version_without_projects() {
        AFTER_SNAPSHOT.set(Some(|path| {
            fs::write(path, []).unwrap();
            let conn = rusqlite::Connection::open(path).unwrap();
            conn.pragma_update(None, "user_version", SCHEMA_VERSION - 1)
                .unwrap();
        }));
        expect_damaged_stage_refused();
    }

    fn remove_checkpoint_without_resizing(path: &Path) {
        let before = fs::metadata(path).unwrap().len();
        let conn = rusqlite::Connection::open(path).unwrap();
        assert_eq!(
            conn.execute(
                "UPDATE agent_runs SET checkpoint=NULL, checkpoint_step=0, checkpoint_digest=NULL
                 WHERE run_id='r' AND status='running' AND checkpoint IS NOT NULL",
                [],
            )
            .unwrap(),
            1
        );
        drop(conn);
        let db = Database::open_existing(path).unwrap();
        assert_eq!(db.quick_check().unwrap(), None);
        drop(db);
        assert_eq!(fs::metadata(path).unwrap().len(), before);
    }

    fn expect_capture_mismatch(change: fn(&Path)) {
        AFTER_STAGED_COPY.set(Some(change));
        let reason = expect_damaged_stage_refused();
        assert!(
            reason.contains("MIGRATION_SOURCE_INTEGRITY_FAILED: staged image differs from capture"),
            "{reason}"
        );
    }

    #[test]
    fn agent_runs_migration_guard_capture_checkpoint_removed() {
        expect_capture_mismatch(remove_checkpoint_without_resizing);
    }

    #[test]
    fn agent_runs_migration_guard_capture_interaction_changed() {
        expect_capture_mismatch(|path| {
            let conn = rusqlite::Connection::open(path).unwrap();
            assert_eq!(
                conn.execute(
                    "UPDATE agent_run_interactions SET request=replace(request,'marker','MARKER')
                     WHERE interaction_id='q' AND instr(request,'marker')>0
                       AND run_id IN (SELECT run_id FROM agent_runs WHERE run_id='r' AND status='running')",
                    [],
                )
                .unwrap(),
                1
            );
        });
    }

    #[test]
    fn agent_runs_migration_guard_capture_ledger_changed() {
        expect_capture_mismatch(|path| {
            let conn = rusqlite::Connection::open(path).unwrap();
            assert_eq!(
                conn.execute(
                    "UPDATE agent_runs SET tool_call_ledger=replace(tool_call_ledger,'marker','MARKER')
                     WHERE run_id='r' AND status='running' AND instr(tool_call_ledger,'marker')>0",
                    [],
                )
                .unwrap(),
                1
            );
        });
    }

    #[test]
    fn agent_runs_migration_guard_same_length_change_after_snapshot() {
        AFTER_SNAPSHOT.set(Some(remove_checkpoint_without_resizing));
        expect_damaged_stage_refused();
    }

    #[test]
    fn agent_runs_migration_guard_sidecars_outside_staged_digest() {
        AFTER_SNAPSHOT.set(Some(write_sidecars));
        expect_damaged_stage_refused();
        BEFORE_REPLACE.set(Some(write_sidecars));
        expect_damaged_stage_refused();
    }

    #[test]
    fn agent_runs_migration_guard_missing_before_seal() {
        BEFORE_SEAL.set(Some(|path| fs::remove_file(path).unwrap()));
        expect_damaged_stage_refused();
    }

    #[test]
    fn agent_runs_migration_guard_empty_before_seal() {
        BEFORE_SEAL.set(Some(|path| fs::write(path, []).unwrap()));
        expect_damaged_stage_refused();
    }

    #[test]
    fn agent_runs_migration_guard_same_length_change_before_seal() {
        BEFORE_SEAL.set(Some(remove_checkpoint_without_resizing));
        expect_damaged_stage_refused();
    }

    #[test]
    fn agent_runs_migration_guard_no_creation_during_verification_or_seal() {
        let dir = temp_workspace();
        let path = dir.join("missing");
        assert!(verify_migrated_db(&path).is_err());
        assert!(!path.exists());
        assert!(seal_sqlite_image(&path).is_err());
        assert!(!path.exists());
        assert!(installed_image_token_from_sealed(&path, SCHEMA_VERSION, None).is_err());
        assert!(!path.exists());
        fs::write(&path, []).unwrap();
        assert!(seal_sqlite_image(&path).is_err());
        assert!(installed_image_token_from_sealed(&path, SCHEMA_VERSION, None).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agent_runs_migration_guard_truncated_sealed_stage() {
        BEFORE_REPLACE.set(Some(|path| fs::write(path, []).unwrap()));
        let reason = expect_damaged_stage_refused();
        assert!(reason.contains("MIGRATION_STAGED_CONFLICT"), "{reason}");
    }

    #[test]
    fn agent_runs_migration_guard_same_length_change_before_replace() {
        BEFORE_REPLACE.set(Some(remove_checkpoint_without_resizing));
        let reason = expect_damaged_stage_refused();
        assert!(
            reason.contains("MIGRATION_STAGED_CONFLICT: sealed image changed"),
            "{reason}"
        );
    }

    fn write_sidecars(staged: &Path) {
        for suffix in ["-wal", "-shm", "-journal"] {
            fs::write(sidecar(staged, suffix), b"orphan").unwrap();
        }
    }

    use std::sync::{Arc, Mutex};
    use tracing::span::{Attributes, Id, Record};

    struct Warnings(Arc<Mutex<Vec<String>>>);

    impl tracing::Subscriber for Warnings {
        fn enabled(&self, meta: &tracing::Metadata<'_>) -> bool {
            *meta.level() == tracing::Level::WARN
        }
        fn new_span(&self, _: &Attributes<'_>) -> Id {
            Id::from_u64(1)
        }
        fn record(&self, _: &Id, _: &Record<'_>) {}
        fn record_follows_from(&self, _: &Id, _: &Id) {}
        fn enter(&self, _: &Id) {}
        fn exit(&self, _: &Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            let mut line = String::new();
            event.record(
                &mut |_: &tracing::field::Field, value: &dyn std::fmt::Debug| {
                    line.push_str(&format!("{value:?}"));
                },
            );
            self.0.lock().unwrap().push(line);
        }
    }

    fn open_with_blocked_removal(dir: &Path, point: Option<Failpoint>) -> WorkspaceOpenDbOutcome {
        let warnings = Arc::new(Mutex::new(Vec::new()));
        BLOCK_REMOVE.set(true);
        let result = tracing::subscriber::with_default(Warnings(warnings.clone()), || {
            open_or_migrate_workspace_db_with_failpoint(dir, point)
        });
        BLOCK_REMOVE.set(false);
        let outcome = result.expect("cleanup must not replace the open outcome");
        let warnings = warnings.lock().unwrap();
        let mut retained = 0;
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name();
            if name.to_str().unwrap().starts_with("grimodex.db.migration-") {
                let path = entry.path().display().to_string();
                assert!(
                    warnings.iter().any(|line| line.contains(&path)
                        && line.contains("blocked staging unlink")),
                    "missing warning for {path}: {warnings:?}"
                );
                retained += 1;
            }
        }
        assert_eq!(retained, 4, "expected W and its three sidecars");
        outcome
    }

    #[test]
    fn agent_runs_migration_guard_orphan_removal_failure_warns_and_retries_after_upgrade() {
        let (dir, live) = previous_workspace();
        let staged = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
        fs::copy(&live, &staged).unwrap();
        write_sidecars(&staged);
        let result = open_with_blocked_removal(&dir, None);
        assert!(matches!(result, WorkspaceOpenDbOutcome::Migrated { .. }));
        drop(result);
        assert_snapshot_body_bytes(&staged, true);
        rusqlite::Connection::open(&live)
            .unwrap()
            .pragma_update(None, "user_version", SCHEMA_VERSION - 1)
            .unwrap();
        let retry = open_or_migrate_workspace_db(&dir).unwrap();
        assert!(matches!(retry, WorkspaceOpenDbOutcome::Migrated { .. }));
        drop(retry);
        assert_no_staging_or_copied_bodies(&dir);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agent_runs_migration_guard_fast_path_leaves_orphans_untouched() {
        let dir = temp_workspace();
        let live = dir.join("grimodex.db");
        drop(seed_snapshot_contents(&live));
        let before = sha256_file(&live).unwrap();
        let staged = sibling(&live, &format!(".migration-{}", Uuid::new_v4()));
        fs::copy(&live, &staged).unwrap();
        write_sidecars(&staged);
        let outcome = open_or_migrate_workspace_db(&dir).unwrap();
        assert!(matches!(outcome, WorkspaceOpenDbOutcome::Ready { .. }));
        drop(outcome);
        assert_eq!(sha256_file(&live).unwrap(), before);
        assert_eq!(sha256_file(&staged).unwrap(), before);
        for suffix in ["-wal", "-shm", "-journal"] {
            assert_eq!(fs::read(sidecar(&staged, suffix)).unwrap(), b"orphan");
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agent_runs_migration_guard_cleanup_rejects_shared_lease() {
        let (dir, live) = previous_workspace();
        let shared = workspace_lease::try_acquire_shared(&dir).unwrap();
        let error = cleanup_orphaned_staging_files(&shared, &live).unwrap_err();
        assert!(error
            .to_string()
            .contains("MIGRATION_CLEANUP_REQUIRES_EXCLUSIVE"));
        drop(shared);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(feature = "test-failpoints")]
    #[test]
    fn agent_runs_migration_guard_failed_migration_preserves_reason_warns_and_retries() {
        let (dir, live) = previous_workspace();
        let before = sha256_file(&live).unwrap();
        AFTER_SNAPSHOT.set(Some(write_sidecars));
        let result = open_with_blocked_removal(&dir, Some(Failpoint::AfterSnapshot));
        assert!(
            matches!(result, WorkspaceOpenDbOutcome::SafeMode { reason, .. }
            if reason.contains(Failpoint::AfterSnapshot.as_str()))
        );
        assert_eq!(sha256_file(&live).unwrap(), before);
        let retry = open_or_migrate_workspace_db(&dir).unwrap();
        assert!(matches!(retry, WorkspaceOpenDbOutcome::Migrated { .. }));
        drop(retry);
        assert_no_staging_or_copied_bodies(&dir);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agent_runs_migration_removes_only_orphan_staging_files() {
        let (dir, _) = previous_workspace();
        let id = Uuid::new_v4();
        let staged = format!("grimodex.db.migration-{id}");
        let orphans = [
            dir.join(&staged),
            dir.join(format!("{staged}-wal")),
            dir.join(format!("{staged}-shm")),
            dir.join(format!("{staged}-journal")),
            dir.join(format!("grimodex.db.migration-{}-wal", Uuid::new_v4())),
        ];
        let nested = dir.join(format!("grimodex.db.migration-{}", Uuid::new_v4()));
        fs::create_dir(&nested).expect("staging-like directory");
        let keep = [
            dir.join("grimodex.db.migration-notes"),
            dir.join(format!("grimodex.db.migration-rollback-{id}")),
            dir.join(format!("grimodex.db.handoff-rollback-{id}")),
            dir.join("grimodex.db.bak"),
            dir.join(format!("grimodex.db.migration-{}", id.simple())),
            dir.join("grimodex.db.migration-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"),
            dir.join(format!("{staged}-wal.bak")),
            nested.join(&staged),
        ];
        let marker = b"staged body marker";
        for path in orphans.iter().chain(&keep) {
            fs::write(path, marker).expect("write fixture");
        }
        let outcome = open_or_migrate_workspace_db(&dir).expect("upgrade");
        assert!(matches!(outcome, WorkspaceOpenDbOutcome::Migrated { .. }));
        drop(outcome);
        for path in orphans {
            assert!(!path.exists(), "orphan survived: {path:?}");
        }
        for path in keep {
            assert_eq!(fs::read(path).expect("unrelated file"), marker);
        }
        fs::remove_dir_all(dir).expect("clean migration fixture");
    }
}
