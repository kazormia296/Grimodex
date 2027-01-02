//! Workspace backup listing and restore shared by the Tauri and Electron shells.
//!
//! This module owns the filesystem/SQLite state transition. Shells only inject
//! post-reopen cache invalidation through `restore_backup_core`'s callback.

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::error::{AppError, AppResult};
use crate::migration_supervisor::live_db_watch::LiveDbWatch;
use crate::narrative_extraction::ensure_restore_epochs_for_workspace;
use crate::open::{
    claim_workspace_maintenance_exclusive, next_restore_copy_time, restore_copy_stamp,
    SwitchingGuard, RESTORE_COPY_PREFIX,
};
use crate::state::{ActiveWorkspace, PinnedWorkspaceDb, WorkspaceAuthority, WorkspaceState};
use crate::workspace_lease;
use crate::Database;

const C2ZC_CONTENT_ADDRESSED_BACKUP_PREFIX: &str = "grimodex-c2zc-restore-fixture--sha256-";
const C2ZC_CONTENT_ADDRESSED_BACKUP_SUFFIX: &str = ".backup.db";

/// One restore candidate under `<workspace>/backups`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    /// Basename passed back to `restore_backup_core`.
    pub file_name: String,
    pub size_bytes: u64,
    /// Modification time as milliseconds since Unix epoch.
    pub modified_ms: u64,
    /// `db` or `db.gz`.
    pub format: String,
}

pub struct InstallStagedOptions<'a> {
    pub detach_active_workspace: bool,
    pub publish_workspace_authority: bool,
    pub on_reopened: Option<Box<dyn FnOnce() + 'a>>,
    pub exclusive_lease: Option<workspace_lease::WorkspaceLease>,
    /// Stable digest of the materialized backup bytes, captured before
    /// preflight may rewrite SQLite page layout. Normal backup restores use
    /// this as the exactly-once Epoch identity seed.
    pub restore_source_digest: Option<String>,
    /// Cloud sync (ADR 017): the stricter terms under which a received
    /// snapshot may replace the live database.
    pub(crate) sync: Option<SyncInstallTerms<'a>>,
    #[cfg(feature = "test-failpoints")]
    pub failpoint: Option<RestoreFailpoint>,
}

/// What a cloud sync install demands on top of a normal restore.
pub(crate) struct SyncInstallTerms<'a> {
    /// The live clock the decision to replace was based on. Anything written
    /// since then stops the install.
    pub(crate) expected_live: &'a crate::write_clock::DbClock,
    /// Name prefix of the mandatory copy of the replaced database.
    pub(crate) copy_prefix: &'static str,
    /// Filled while the image is prepared, before the live file is touched.
    pub(crate) installed: &'a mut Option<crate::sync_snapshot::SyncContentState>,
    pub(crate) displaced: &'a mut Option<PathBuf>,
}

#[cfg(feature = "test-failpoints")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreFailpoint {
    AfterRollbackSnapshot,
    /// After live seal (checkpoint + sidecar removal) and before atomic replace.
    AfterLiveSeal,
    /// Simulate `atomic_replace` failure while holding exclusive + marker.
    FailAtomicReplace,
    AfterReplace,
    BeforeLiveVerify,
    LiveVerifyFailure,
    BeforeRestoreEpochMint,
    AfterRestoreEpochMint,
    /// Simulate restore-session marker finalization failure after publication.
    FailFinalizeMarker,
}

#[cfg(feature = "test-failpoints")]
impl RestoreFailpoint {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AfterRollbackSnapshot => "restore.after_rollback_snapshot",
            Self::AfterLiveSeal => "restore.after_live_seal",
            Self::FailAtomicReplace => "restore.fail_atomic_replace",
            Self::AfterReplace => "restore.after_replace",
            Self::BeforeLiveVerify => "restore.before_live_verify",
            Self::LiveVerifyFailure => "restore.live_verify_failure",
            Self::BeforeRestoreEpochMint => "restore.before_epoch_mint",
            Self::AfterRestoreEpochMint => "restore.after_epoch_mint",
            Self::FailFinalizeMarker => "restore.fail_finalize_marker",
        }
    }
}

impl<'a> InstallStagedOptions<'a> {
    pub fn normal_restore(on_reopened: impl FnOnce() + 'a) -> Self {
        Self {
            detach_active_workspace: true,
            publish_workspace_authority: true,
            on_reopened: Some(Box::new(on_reopened)),
            exclusive_lease: None,
            restore_source_digest: None,
            sync: None,
            #[cfg(feature = "test-failpoints")]
            failpoint: None,
        }
    }

    #[cfg(feature = "test-failpoints")]
    pub fn normal_restore_with_failpoint(
        on_reopened: impl FnOnce() + 'a,
        failpoint: RestoreFailpoint,
    ) -> Self {
        Self {
            detach_active_workspace: true,
            publish_workspace_authority: true,
            on_reopened: Some(Box::new(on_reopened)),
            exclusive_lease: None,
            restore_source_digest: None,
            sync: None,
            failpoint: Some(failpoint),
        }
    }

    pub fn safe_mode(exclusive_lease: workspace_lease::WorkspaceLease) -> Self {
        Self {
            detach_active_workspace: false,
            publish_workspace_authority: false,
            on_reopened: None,
            exclusive_lease: Some(exclusive_lease),
            restore_source_digest: None,
            sync: None,
            #[cfg(feature = "test-failpoints")]
            failpoint: None,
        }
    }

    #[cfg(feature = "test-failpoints")]
    pub fn safe_mode_with_failpoint(
        exclusive_lease: workspace_lease::WorkspaceLease,
        failpoint: RestoreFailpoint,
    ) -> Self {
        Self {
            detach_active_workspace: false,
            publish_workspace_authority: false,
            on_reopened: None,
            exclusive_lease: Some(exclusive_lease),
            restore_source_digest: None,
            sync: None,
            failpoint: Some(failpoint),
        }
    }
}

/// List backups for the active workspace. A missing backups directory is an
/// empty list; an unopened workspace is the shared `No workspace is open`
/// error contract.
pub fn list_backups(ws_state: &WorkspaceState) -> AppResult<Vec<BackupInfo>> {
    let dir = {
        let inner = ws_state.inner.lock().map_err(|e| anyhow::anyhow!("{e}"))?;
        inner
            .as_ref()
            .ok_or(AppError::NoWorkspace)?
            .path()
            .join("backups")
    };
    Ok(list_backups_in(&dir))
}

/// Collect `grimodex-*.db` and `grimodex-*.db.gz` regular files, newest first.
/// Staging files, directories, and symlinks are excluded.
pub fn list_backups_in(dir: &Path) -> Vec<BackupInfo> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((is_gz, _expected_digest)) = parse_backup_file_name(&name) else {
            continue;
        };
        let format = if is_gz { "db.gz" } else { "db" };
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        out.push(BackupInfo {
            file_name: name,
            size_bytes: meta.len(),
            modified_ms,
            format: format.to_string(),
        });
    }
    out.sort_by(|left, right| {
        right
            .modified_ms
            .cmp(&left.modified_ms)
            .then_with(|| left.file_name.cmp(&right.file_name))
    });
    out
}

/// Replace the active workspace DB with a selected backup.
///
/// `on_reopened` runs after the restored database has opened successfully and
/// its authority has become active. Each shell injects invalidation for its
/// DB-derived in-memory caches here.
pub fn restore_backup_core(
    ws_state: &WorkspaceState,
    file_name: &str,
    on_reopened: impl FnOnce(),
) -> AppResult<()> {
    // Serialize against open_workspace and concurrent restores.
    let open_guard = ws_state
        .open_lock
        .lock()
        .map_err(|e| anyhow::anyhow!("{e}"))?;

    restore_backup_core_with_open_lock(ws_state, &open_guard, file_name, on_reopened)
}

/// Restore while the caller already owns `WorkspaceState::open_lock`.
///
/// The Electron maintenance owner must close admission before it begins the
/// restore, but it must also acquire the shared open lock before doing so. A
/// separate entry point lets that owner keep the same guard through the
/// replacement without recursively locking `restore_backup_core`.
pub fn restore_backup_core_with_open_lock(
    ws_state: &WorkspaceState,
    open_guard: &std::sync::MutexGuard<'_, crate::open::WorkspaceMaintenanceOwner>,
    file_name: &str,
    on_reopened: impl FnOnce(),
) -> AppResult<()> {
    open_guard.check_admission()?;
    let ws_path = {
        let inner = ws_state.inner.lock().map_err(|e| anyhow::anyhow!("{e}"))?;
        inner
            .as_ref()
            .ok_or(AppError::NoWorkspace)?
            .path()
            .to_path_buf()
    };
    let (source, is_gz, expected_source_digest) = open_backup_source(&ws_path, file_name)?;

    let db_path = ws_path.join("grimodex.db");
    // Remove the legacy fixed-name staging file without following symlinks.
    // New restores use an unpredictable create_new path below.
    cleanup_path_best_effort(&sidecar(&db_path, ".restore-tmp"));

    let (staged_plain, mut staged_output) = create_unique_sidecar(&db_path, "restore")?;
    let mut staged_cleanup = CleanupPath::new(staged_plain.clone());
    if let Err(error) = materialize_backup(source, is_gz, &mut staged_output) {
        drop(staged_output);
        return Err(error);
    }
    if let Err(error) = staged_output.sync_all() {
        drop(staged_output);
        return Err(anyhow::anyhow!("復元DBの同期に失敗しました: {error}").into());
    }
    drop(staged_output);
    let restore_source_digest = crate::migration_supervisor::digest_sha256_file(&staged_plain)
        .map_err(|error| anyhow::anyhow!("RESTORE_CANDIDATE_DIGEST_FAILED: {error}"))?;
    if let Some(expected) = expected_source_digest.as_deref() {
        if restore_source_digest != expected {
            return Err(anyhow::anyhow!(
                "C2ZC_RESTORE_SOURCE_DIGEST_MISMATCH: expected={expected} actual={restore_source_digest}"
            )
            .into());
        }
    }
    verify_sqlite_ok(&staged_plain)?;

    // `quick_check` alone accepts valid SQLite files from a schema version this
    // app cannot migrate. Migrate the disposable staged copy before touching
    // the live DB so an incompatible backup leaves the current session intact.
    preflight_candidate(&staged_plain)?;

    let mut install_options = InstallStagedOptions::normal_restore(on_reopened);
    install_options.restore_source_digest = Some(restore_source_digest);
    let result = install_staged_workspace_db(ws_state, &ws_path, &staged_plain, install_options);
    if result.is_ok() {
        staged_cleanup.disarm();
    }
    result
}

pub enum LiveSafetyArtifact {
    /// Consistent SQLite image that includes committed WAL frames (VACUUM INTO).
    LogicalDb { path: PathBuf },
    /// Raw main+wal+shm copies when the live DB cannot be opened as SQLite.
    ForensicBundle { dir: PathBuf },
}

#[derive(Debug, Clone)]
enum RestoreRollbackSource {
    LogicalImage(PathBuf),
    /// Forensic bundles are retained for Recovery Shell; never auto-applied.
    ForensicImage {
        dir: PathBuf,
    },
}

impl LiveSafetyArtifact {
    pub fn retained_path(&self) -> &Path {
        match self {
            Self::LogicalDb { path } => path,
            Self::ForensicBundle { dir } => dir,
        }
    }

    fn kind_str(&self) -> &'static str {
        match self {
            Self::LogicalDb { .. } => "logical",
            Self::ForensicBundle { .. } => "forensic",
        }
    }

    fn rollback_source(&self) -> RestoreRollbackSource {
        match self {
            Self::LogicalDb { path } => RestoreRollbackSource::LogicalImage(path.clone()),
            Self::ForensicBundle { dir } => {
                RestoreRollbackSource::ForensicImage { dir: dir.clone() }
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSessionMarker {
    pub version: u32,
    pub phase: String,
    pub safety_artifact: String,
    pub safety_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollback_artifact: Option<String>,
    pub installed_digest: String,
    pub workspace_identity: String,
}

pub fn restore_session_marker_path(workspace: &Path) -> PathBuf {
    workspace.join("backups").join(".restore-session.json")
}

/// Incomplete restore session left on disk — open must not publish authority.
pub fn read_incomplete_restore_session(
    workspace: &Path,
) -> AppResult<Option<RestoreSessionMarker>> {
    let path = restore_session_marker_path(workspace);
    match std::fs::read(&path) {
        Ok(bytes) => {
            let marker: RestoreSessionMarker = serde_json::from_slice(&bytes)
                .map_err(|error| anyhow::anyhow!("RESTORE_SESSION_MARKER_INVALID: {error}"))?;
            Ok(Some(marker))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(anyhow::anyhow!("RESTORE_SESSION_MARKER_READ_FAILED: {error}").into()),
    }
}

pub fn clear_restore_session_marker(workspace: &Path) -> AppResult<()> {
    let path = restore_session_marker_path(workspace);
    match remove_path_no_follow(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(anyhow::anyhow!("RESTORE_SESSION_MARKER_CLEAR_FAILED: {error}").into()),
    }
}

/// Terminal restore-session marker phase: the session finished (install
/// committed and authority handled, or the original image was verifiably
/// restored) and only the marker unlink is still outstanding. The next open
/// verifies the workspace identity and converges to deletion instead of
/// reporting a false `RESTORE_SESSION_INCOMPLETE` Safe Mode.
pub const RESTORE_SESSION_PHASE_COMMITTED: &str = "committed";

/// Finish a restore session's marker as a commit protocol rather than a
/// fire-and-forget unlink. `.restore-session.json` gates the next workspace
/// open into Safe Mode, so silently ignoring a failed unlink after reporting
/// success to the user creates a durable self-contradiction. When the unlink
/// fails, escalate the marker to the durable `committed` phase (an atomic
/// rename that does not require unlink) so the next open can verify and
/// safely converge to deletion.
///
/// When neither step can complete — the unlink failed *and* the marker can
/// be neither read nor rewritten to `committed` — this returns an error:
/// the restored data is intact, but the caller must not report a clean
/// success while the next open is guaranteed to enter Safe Mode over a
/// stale incomplete marker.
fn finalize_restore_session_marker(ws_path: &Path) -> AppResult<()> {
    let Err(clear_error) = clear_restore_session_marker(ws_path) else {
        return Ok(());
    };
    let rewritten = match read_incomplete_restore_session(ws_path) {
        Ok(Some(mut marker)) => {
            marker.phase = RESTORE_SESSION_PHASE_COMMITTED.to_string();
            write_restore_session_marker(ws_path, &marker)
        }
        Ok(None) => Ok(()),
        Err(read_error) => Err(read_error),
    };
    match rewritten {
        Ok(()) => {
            tracing::warn!(
                "restore-session marker could not be removed ({clear_error}); escalated to a durable committed marker so the next open converges to deletion"
            );
            Ok(())
        }
        Err(write_error) => Err(anyhow::anyhow!(
            "RESTORE_SESSION_MARKER_FINALIZE_FAILED: restore-session marker could not be \
             removed ({clear_error}) nor committed ({write_error}); the restored image is \
             installed, but the next open would enter Safe Mode until \
             backups/.restore-session.json is deleted"
        )
        .into()),
    }
}

fn write_restore_session_marker(workspace: &Path, marker: &RestoreSessionMarker) -> AppResult<()> {
    let backups = workspace.join("backups");
    std::fs::create_dir_all(&backups).map_err(anyhow::Error::from)?;
    let path = restore_session_marker_path(workspace);
    let tmp = backups.join(format!(".restore-session-{}.tmp", uuid::Uuid::new_v4()));
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(anyhow::Error::from)?;
        serde_json::to_writer_pretty(&mut file, marker).map_err(anyhow::Error::from)?;
        file.sync_all().map_err(anyhow::Error::from)?;
    }
    crate::fs_replace::rename_replace_with_retry(&tmp, &path).map_err(anyhow::Error::from)?;
    // Best-effort directory fsync so the rename is durable across crash.
    if let Ok(dir) = File::open(&backups) {
        let _ = dir.sync_all();
    }
    Ok(())
}

/// The recovery picker accepts completed .db files. Reserve a private sibling
/// with a different extension until the scrubbed SQLite image is sealed.
pub(crate) struct PendingSnapshot {
    pub(crate) path: PathBuf,
}

impl PendingSnapshot {
    pub(crate) fn create(destination: &Path) -> anyhow::Result<Self> {
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        // SQLite also appends journal suffixes. Keep the staging name independent
        // of the final name, which can already contain a migration ID.
        let (path, _file) = reserve_unique_file(&mut options, || {
            destination.with_file_name(format!("{}.tmp", uuid::Uuid::new_v4().simple()))
        })?;
        Ok(Self { path })
    }

    pub(crate) fn publish(self, destination: &Path) -> anyhow::Result<()> {
        crate::migration_supervisor::seal_sqlite_image(&self.path)?;
        atomic_replace(&self.path, destination)?;
        Ok(())
    }
}

impl Drop for PendingSnapshot {
    fn drop(&mut self) {
        for suffix in ["-wal", "-shm", "-journal"] {
            cleanup_path_best_effort(&sidecar(&self.path, suffix));
        }
        cleanup_path_best_effort(&self.path);
    }
}

/// Capture a persistent pre-restore safety artifact **before** mutating live
/// sidecars. Preserve raw db+wal+shm only when the source itself is corrupt.
/// A busy source or a failure in the scratch/output filesystem leaves live intact.
pub fn create_persistent_live_safety_artifact(
    workspace: &Path,
    db_path: &Path,
) -> AppResult<LiveSafetyArtifact> {
    live_safety_artifact(workspace, db_path, RESTORE_COPY_PREFIX, || {})
}

/// [`create_persistent_live_safety_artifact`] for a caller that holds SQLite
/// locks on the live file: `before_raw_copy` runs before the files of a damaged
/// image are opened directly, which would drop those locks.
fn live_safety_artifact(
    workspace: &Path,
    db_path: &Path,
    copy_prefix: &str,
    before_raw_copy: impl FnOnce(),
) -> AppResult<LiveSafetyArtifact> {
    let backups_dir = workspace.join("backups");
    std::fs::create_dir_all(&backups_dir).map_err(anyhow::Error::from)?;
    let (stamp, _reserved) = reserve_restore_copy_stamp(
        &backups_dir,
        copy_prefix,
        next_restore_copy_time(&backups_dir, copy_prefix),
    )
    .map_err(anyhow::Error::from)?;

    let logical = backups_dir.join(format!("{copy_prefix}{stamp}.db"));
    let pending = PendingSnapshot::create(&logical)?;
    let logical_result =
        capture_live_snapshot(db_path).and_then(|snapshot| snapshot.write_scrubbed(&pending.path));
    match logical_result {
        Ok(()) => {
            // SQLite skips loading CHECK expressions for a read-only B-tree.
            // Include those checks on our private output before publication.
            verify_sqlite_with_flags(&pending.path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
            pending.publish(&logical)?;
            Ok(LiveSafetyArtifact::LogicalDb { path: logical })
        }
        Err(error)
            if error
                .downcast_ref::<rusqlite::Error>()
                .is_some_and(sqlite_corruption)
                && source_corruption_confirmed(db_path) =>
        {
            drop(pending);
            tracing::warn!(
                "restore: source integrity check confirmed corruption after logical snapshot failed ({error}); writing forensic bundle"
            );
            let dir = backups_dir.join(format!("{copy_prefix}{stamp}.forensic"));
            std::fs::create_dir_all(&dir).map_err(anyhow::Error::from)?;
            before_raw_copy();
            copy_raw_sqlite_forensic_bundle(db_path, &dir)?;
            Ok(LiveSafetyArtifact::ForensicBundle { dir })
        }
        Err(error) => Err(error.into()),
    }
}

/// 復元前の退避の名前に使う日時を、`time_ms` から順に探して 1 つ取る。同じ日時の退避がある時は
/// 次の 1 ミリ秒へ進み、既にある物を書き換えない。返した `CleanupPath` を持つ間は目印の file があり、
/// 同時に動くほかの復元は同じ日時を取れない。
pub(crate) fn reserve_restore_copy_stamp(
    backups_dir: &Path,
    prefix: &str,
    time_ms: i64,
) -> io::Result<(String, CleanupPath)> {
    for time_ms in time_ms..time_ms.saturating_add(1000) {
        let Some(stamp) = restore_copy_stamp(time_ms) else {
            break;
        };
        let path = |suffix: &str| backups_dir.join(format!("{prefix}{stamp}{suffix}"));
        let reserved = path(".reserved");
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&reserved)
        {
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
        let reserved = CleanupPath::new(reserved);
        let unused = [".db", ".db.gz", ".forensic"].iter().all(|suffix| {
            std::fs::symlink_metadata(path(suffix))
                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        });
        if unused {
            return Ok((stamp, reserved));
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "復元前の退避に使える日時がありません",
    ))
}

/// 復元の前に書いておいた gzip の控えを、復元前の退避の名前に付け替える。
fn name_as_restore_copy(backups_dir: &Path, copy: &Path) -> io::Result<()> {
    let (stamp, _reserved) = reserve_restore_copy_stamp(
        backups_dir,
        RESTORE_COPY_PREFIX,
        next_restore_copy_time(backups_dir, RESTORE_COPY_PREFIX),
    )?;
    let named = backups_dir.join(format!("{RESTORE_COPY_PREFIX}{stamp}.db.gz"));
    crate::fs_replace::rename_replace_with_retry(copy, &named)?;
    crate::sync_parent_dir(&named);
    Ok(())
}

fn sqlite_corruption(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    )
}

/// A failure while copying cannot establish whether the source or destination
/// failed. Check the source independently, only on the error path. In
/// particular BUSY, IOERR, FULL or an inaccessible path do not prove corruption.
fn source_corruption_confirmed(path: &Path) -> bool {
    let check =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .and_then(|conn| {
                conn.query_row("PRAGMA quick_check(1)", [], |row| row.get::<_, String>(0))
            });
    match check {
        // SQLite prefixes B-tree integrity errors with the database name.
        // Row constraint failures and unknown reports do not establish damage.
        Ok(report) => report.starts_with("*** in database main ***\n"),
        Err(error) => sqlite_corruption(&error),
    }
}

fn capture_live_snapshot(db_path: &Path) -> anyhow::Result<crate::SnapshotCopy> {
    // The backup API includes committed WAL frames in the same read snapshot.
    // The persistent safety copy is written only after scrubbing this image.
    let conn =
        rusqlite::Connection::open_with_flags(db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    crate::SnapshotCopy::capture(&conn)
}

fn copy_raw_sqlite_forensic_bundle(db_path: &Path, dir: &Path) -> AppResult<()> {
    let dest_db = dir.join("grimodex.db");
    std::fs::copy(db_path, &dest_db).map_err(anyhow::Error::from)?;
    sync_path(&dest_db)?;
    for suffix in ["-wal", "-shm"] {
        let src = sidecar(db_path, suffix);
        match std::fs::symlink_metadata(&src) {
            Ok(meta) if meta.file_type().is_file() => {
                let dest = dir.join(format!("grimodex.db{suffix}"));
                std::fs::copy(&src, &dest).map_err(anyhow::Error::from)?;
                sync_path(&dest)?;
            }
            Ok(_) => {
                return Err(anyhow::anyhow!(
                    "RESTORE_FORENSIC_SIDECAR_NOT_FILE: {}",
                    src.display()
                )
                .into());
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(anyhow::anyhow!(
                    "RESTORE_FORENSIC_SIDECAR_STAT_FAILED: {}: {error}",
                    src.display()
                )
                .into());
            }
        }
    }
    let meta_path = dir.join("forensic-meta.json");
    let meta = serde_json::json!({
        "version": 1,
        "sourceMain": db_path.display().to_string(),
        "capturedAt": chrono::Utc::now().to_rfc3339(),
    });
    std::fs::write(
        &meta_path,
        serde_json::to_vec_pretty(&meta).map_err(anyhow::Error::from)?,
    )
    .map_err(anyhow::Error::from)?;
    sync_path(&meta_path)?;
    Ok(())
}

fn sync_path(path: &Path) -> AppResult<()> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(anyhow::Error::from)?;
    file.sync_all().map_err(anyhow::Error::from)?;
    Ok(())
}

/// Turns a verified candidate into the exact image that becomes current: a new
/// restore Epoch and lineage, no author declarations, no transient run data.
fn prepare_staged_image(
    staged_plain: &Path,
    restore_seed: &str,
    live_c2zc_marker: Option<i64>,
    record_sync_source: bool,
    #[cfg(feature = "test-failpoints")] failpoint: Option<RestoreFailpoint>,
) -> AppResult<(
    crate::migration_supervisor::InstalledImageToken,
    Option<crate::sync_snapshot::SyncContentState>,
)> {
    if let Err(error) = crate::migration_supervisor::seal_sqlite_image(staged_plain) {
        return Err(anyhow::anyhow!(
            "復元候補の seal に失敗したため中止しました（live未置換）: {error}"
        )
        .into());
    }
    let restore_identity = format!(
        "restore-image-sha256:{}",
        restore_seed.strip_prefix("sha256:").unwrap_or(restore_seed)
    );
    #[cfg(feature = "test-failpoints")]
    hit_restore_failpoint(failpoint, RestoreFailpoint::BeforeRestoreEpochMint)
        .map_err(|error| anyhow::anyhow!(error.to_string()))?;
    let mut sync_state = None;
    let installed = {
        let staged_database = Database::new(staged_plain)
            .map_err(|error| anyhow::anyhow!("RESTORE_STAGED_DB_OPEN_FAILED: {error}"))?;
        let staged_c2zc_marker = staged_database
            .with_conn(Database::read_c2zc_cutover_marker)
            .map_err(|error| {
                anyhow::anyhow!("NEX_C2ZC_RESTORE_CANDIDATE_MARKER_READ_FAILED: {error}")
            })?;
        ensure_restore_c2zc_authority_not_downgraded(live_c2zc_marker, staged_c2zc_marker)?;
        // A restore never carries an author's body declaration into the
        // workspace (CB-1): clear the two declaration columns of every
        // project before the image can become current.
        crate::narrative_extraction::scene_body_declaration::clear_all_scene_body_declarations_for_staged_restore(
            &staged_database,
        )
        .map_err(|error| anyhow::anyhow!("RESTORE_DECLARATION_CLEAR_FAILED: {error}"))?;
        ensure_restore_epochs_for_workspace(&staged_database, &restore_identity)
            .map_err(|error| anyhow::anyhow!("RESTORE_EPOCH_MINT_FAILED: {error}"))?;
        // The staged image becomes a different database file for every reader of
        // the commit sequence, and the sequence can return to a value it held
        // before. Rotate the lineage here — after `preflight_candidate` migrated
        // the staged copy (so the clock and lineage tables exist even for an old
        // backup) and before the live image is replaced — so restoring the same
        // backup twice still yields a distinct lineage each time (DR-DBC-3).
        staged_database
            .with_conn(|conn| crate::write_clock::rotate_db_lineage(conn).map(drop))
            .map_err(|error| anyhow::anyhow!("RESTORE_LINEAGE_ROTATE_FAILED: {error}"))?;
        if let Err(error) = staged_database
            .rebuild_fts_if_stale()
            .and_then(|()| staged_database.flush_pending_codex_fts())
        {
            tracing::warn!("restore: staged FTS refresh after Epoch mint failed: {error}");
        }
        if record_sync_source {
            staged_database
                .with_conn(|conn| crate::sync_install::record_installed_source(conn, restore_seed))
                .map_err(|error| anyhow::anyhow!("SYNC_SOURCE_RECORD_FAILED: {error}"))?;
        }
        drop(staged_database);
        // Scrub before sealing the candidate and recording the installed digest.
        crate::agent_runs::scrub_snapshot_copy(staged_plain)?;
        // The state the next "was anything written?" check compares against.
        if record_sync_source {
            sync_state = Some(crate::sync_snapshot::read_content_state_at(staged_plain)?);
        }
        crate::migration_supervisor::seal_sqlite_image(staged_plain)
            .map_err(|error| anyhow::anyhow!("RESTORE_STAGED_EPOCH_SEAL_FAILED: {error}"))?;
        crate::migration_supervisor::installed_image_token_from_sealed(
            staged_plain,
            grimodex_core::SCHEMA_VERSION,
            None,
        )
        .map_err(|error| anyhow::anyhow!("RESTORE_STAGED_EPOCH_DIGEST_FAILED: {error}"))?
    };
    #[cfg(feature = "test-failpoints")]
    hit_restore_failpoint(failpoint, RestoreFailpoint::AfterRestoreEpochMint)
        .map_err(|error| anyhow::anyhow!(error.to_string()))?;
    Ok((installed, sync_state))
}

/// [`prepare_staged_image`] for a received snapshot that replaces nothing.
pub(crate) fn prepare_new_workspace_image(
    staged_plain: &Path,
    restore_seed: &str,
) -> AppResult<(
    crate::migration_supervisor::InstalledImageToken,
    Option<crate::sync_snapshot::SyncContentState>,
)> {
    prepare_staged_image(
        staged_plain,
        restore_seed,
        None,
        true,
        #[cfg(feature = "test-failpoints")]
        None,
    )
}

/// A cloud sync install that fails at `failpoint`.
#[cfg(feature = "test-failpoints")]
pub fn install_sync_image_with_failpoint(
    ws_state: &WorkspaceState,
    open_guard: &std::sync::MutexGuard<'_, crate::open::WorkspaceMaintenanceOwner>,
    image: crate::sync_install::SyncImage<'_>,
    expected_live: &crate::write_clock::DbClock,
    displaced: crate::sync_install::DisplacedDatabase,
    failpoint: RestoreFailpoint,
) -> AppResult<crate::sync_install::SyncInstalled> {
    crate::sync_install::install(
        ws_state,
        open_guard,
        image,
        expected_live,
        displaced,
        || {},
        |options| options.failpoint = Some(failpoint),
    )
}

pub fn install_staged_workspace_db(
    ws_state: &WorkspaceState,
    ws_path: &Path,
    staged_plain: &Path,
    mut options: InstallStagedOptions<'_>,
) -> AppResult<()> {
    if !options.publish_workspace_authority && options.on_reopened.is_some() {
        return Err(anyhow::anyhow!("restore install callback requires publish").into());
    }

    let db_path = ws_path.join("grimodex.db");
    let backups_dir = ws_path.join("backups");
    // A C2-ZC marker is an authority boundary, not ordinary backup payload.
    // Never replace a live Generic-authority workspace with an older
    // pre-cutover image and silently make legacy projection Freshness current
    // again.  Capture the published authority before candidate preparation;
    // normal restore can read its pinned connection, while Safe Mode has no
    // published handle and is checked from the quiescent live image below.
    let live_c2zc_marker = read_live_c2zc_marker_for_restore(ws_state, &db_path)?;

    // 1) Seal and prepare the candidate before detaching the live authority.
    // Every restore — normal and Safe Mode recovery alike — mints the
    // deterministic restore Epoch on this staged image, before the live image
    // is replaced. Restore is a Semantic Epoch generation boundary regardless
    // of how the workspace gets there: without the staged mint, a Safe Mode
    // recovery would re-publish the backup's stale Epochs, Edge State, and
    // Consumer Freshness as current on the next normal open. The pre-Epoch
    // digest is the stable input to a domain-separated identity; retrying the
    // same backup then observes the same identity and does not rotate twice.
    // Safe Mode passes the digest captured from the materialized image before
    // its mutating preflight. Direct callers retain the historical fallback
    // of hashing the staged image at this boundary.
    let restore_seed = match options.restore_source_digest.as_deref() {
        Some(digest) => digest.to_string(),
        None => crate::migration_supervisor::digest_sha256_file(staged_plain)
            .map_err(|error| anyhow::anyhow!("RESTORE_CANDIDATE_DIGEST_FAILED: {error}"))?,
    };
    let (installed, sync_state) = prepare_staged_image(
        staged_plain,
        &restore_seed,
        live_c2zc_marker,
        options.sync.is_some(),
        #[cfg(feature = "test-failpoints")]
        options.failpoint,
    )?;
    if let Some(sync) = options.sync.as_mut() {
        *sync.installed = sync_state;
    }

    // Detached backup maintenance owns an independent SQLite connection, so
    // `wait_for_sole_owner(old.db)` cannot observe it. Wait for the path-scoped
    // worker lease before detaching the active handle, and keep the exclusive
    // claim through sidecar removal, replacement, rollback, and reopen. The
    // candidate preflight above remains parallel with maintenance.
    let _maintenance_claim = if options.detach_active_workspace {
        Some(claim_workspace_maintenance_exclusive(ws_path)?)
    } else {
        None
    };

    // Quiesce new DB access before detaching the active handle. This closes the
    // write-loss window between the safety snapshot and replacement.
    ws_state
        .switching
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let _switching_guard = SwitchingGuard(&ws_state.switching);
    let mut gzip_copy: Option<PathBuf> = None;
    let detached_active = if options.detach_active_workspace {
        let old = {
            let mut inner = ws_state.inner.lock().map_err(|e| anyhow::anyhow!("{e}"))?;
            inner.take()
        };
        let old = old.ok_or(AppError::NoWorkspace)?;

        if let Err(error) = wait_for_sole_owner(&old.authority) {
            let mut inner = ws_state.inner.lock().map_err(|e| anyhow::anyhow!("{e}"))?;
            *inner = Some(old);
            return Err(error);
        }

        // DR-DBC-1: the background WAL checkpointer holds its own SQLite
        // connection to the live file. Close it explicitly before the safety
        // copy, the live seal and the atomic replace; dropping `old` below
        // would also stop it, but restore must not depend on drop order.
        // 終了の証拠（スレッドの終了）が取れないまま先へ進まない：TimedOut なら、専用の
        // 接続が live file に生きたまま安全複製・seal・置換を行うことになるので、中止して
        // 元の authority を戻す。
        if old.authority.db().stop_background_checkpoint()
            == crate::background_checkpoint::StopOutcome::TimedOut
        {
            let mut inner = ws_state.inner.lock().map_err(|e| anyhow::anyhow!("{e}"))?;
            *inner = Some(old);
            return Err(AppError::Anyhow(anyhow::anyhow!(
                "RESTORE_BACKGROUND_CHECKPOINT_STOP_TIMEOUT: the background WAL checkpoint did not stop in time; restore aborted before touching the live database"
            )));
        }

        // Best-effort user-visible gzip remains optional; mandatory WAL-preserving
        // safety is created below under exclusive lease before sidecar removal.
        // Sync keeps only that mandatory copy, so that receiving does not push
        // the automatic generations out.
        if options.sync.is_some() {
        } else if let Err(error) = std::fs::create_dir_all(&backups_dir) {
            tracing::warn!("restore: cannot create backups dir for safety copy: {error}");
        } else {
            // まず自動の世代の名前で書き、復元が成功した時に退避の名前へ付け替える。断った回の
            // 控えが、前に成功した復元の退避を掃除の枠から外さないようにするため。
            let timestamp = chrono::Utc::now().format("%Y%m%d-%H%M%S%3f");
            let safety = backups_dir.join(format!("grimodex-{timestamp}.db.gz"));
            match old.authority.db().backup_to(&safety) {
                Ok(()) => gzip_copy = Some(safety),
                Err(error) => tracing::warn!(
                    "restore: pre-restore safety backup failed (continuing): {error}"
                ),
            }
        }

        // Drop the last authority owner so Windows releases the live file
        // handle, and release the shared workspace lease before exclusive work.
        drop(old);
        true
    } else {
        let inner = ws_state.inner.lock().map_err(|e| anyhow::anyhow!("{e}"))?;
        if inner.is_some() {
            return Err(AppError::Anyhow(anyhow::anyhow!(
                "RECOVERY_AUTHORITY_STILL_PUBLISHED: refuse Safe Mode restore while Database authority exists"
            )));
        }
        false
    };

    let exclusive_lease = match options.exclusive_lease.take() {
        Some(exclusive) => exclusive,
        None => match workspace_lease::acquire_exclusive_for_migration(ws_path) {
            Ok(exclusive) => exclusive,
            Err(error) => {
                return Err(abort_install(
                    ws_state,
                    &db_path,
                    ws_path,
                    detached_active,
                    anyhow::anyhow!("復元用 exclusive lease を取得できませんでした: {error}"),
                ));
            }
        },
    };

    let live_exists = match std::fs::symlink_metadata(&db_path) {
        Ok(meta) if meta.file_type().is_file() => true,
        Ok(_) => {
            drop(exclusive_lease);
            return Err(abort_install(
                ws_state,
                &db_path,
                ws_path,
                detached_active,
                anyhow::anyhow!(
                    "復元対象のlive DBが通常ファイルではありません: {}",
                    db_path.display()
                ),
            ));
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => {
            drop(exclusive_lease);
            return Err(abort_install(
                ws_state,
                &db_path,
                ws_path,
                detached_active,
                anyhow::anyhow!("復元対象のlive DBを確認できませんでした: {error}"),
            ));
        }
    };

    // Replacing the file would leave every other connection working on the old
    // one, so refuse while somebody else uses the live database. The workspace
    // lease above does not cover released builds or other SQLite clients.
    let mut live_watch = if live_exists {
        match LiveDbWatch::start_for_restore(&db_path) {
            Ok(watch) => watch,
            Err(error) => {
                drop(exclusive_lease);
                return Err(abort_install(
                    ws_state,
                    &db_path,
                    ws_path,
                    detached_active,
                    anyhow::anyhow!("{error}"),
                ));
            }
        }
    } else {
        None
    };

    // The watch refuses every commit from here on, so the clock read through it
    // is the clock of the image that gets replaced.
    if let Some(sync) = options.sync.as_ref() {
        let checked = match live_watch.as_ref() {
            Some(watch) => crate::write_clock::read_db_clock(watch.connection()).and_then(|live| {
                anyhow::ensure!(
                    live == *sync.expected_live,
                    "SYNC_LIVE_CHANGED: the workspace was written after the check"
                );
                Ok(())
            }),
            None => Err(anyhow::anyhow!("SYNC_LIVE_UNREADABLE")),
        };
        if let Err(error) = checked {
            drop(live_watch);
            drop(exclusive_lease);
            return Err(abort_install(
                ws_state,
                &db_path,
                ws_path,
                detached_active,
                error,
            ));
        }
    }

    // 2) Persistent WAL-preserving safety artifact (retained after success).
    let copy_prefix = options
        .sync
        .as_ref()
        .map_or(RESTORE_COPY_PREFIX, |sync| sync.copy_prefix);
    let safety_artifact = if live_exists {
        match live_safety_artifact(ws_path, &db_path, copy_prefix, || drop(live_watch.take())) {
            Ok(artifact) => Some(artifact),
            Err(error) => {
                drop(exclusive_lease);
                return Err(abort_install(
                    ws_state,
                    &db_path,
                    ws_path,
                    detached_active,
                    anyhow::anyhow!(
                        "RESTORE_LIVE_SAFETY_FAILED: live変更前の安全コピー作成に失敗しました: {error}"
                    ),
                ));
            }
        }
    } else {
        None
    };

    // A refused sync leaves no copy behind: the name may be one that is never
    // rotated. From the session marker on, the copy is part of the recovery.
    let mut unused_sync_copy = None;
    if let (Some(sync), Some(artifact)) = (options.sync.as_mut(), safety_artifact.as_ref()) {
        if let LiveSafetyArtifact::ForensicBundle { .. } = artifact {
            drop(exclusive_lease);
            return Err(abort_install(
                ws_state,
                &db_path,
                ws_path,
                detached_active,
                anyhow::anyhow!("SYNC_LIVE_UNREADABLE"),
            ));
        }
        let path = artifact.retained_path().to_path_buf();
        unused_sync_copy = Some(CleanupPath::new(path.clone()));
        *sync.displaced = Some(path);
    }

    #[cfg(feature = "test-failpoints")]
    if options.failpoint == Some(RestoreFailpoint::AfterRollbackSnapshot) {
        drop(exclusive_lease);
        return Err(abort_install(
            ws_state,
            &db_path,
            ws_path,
            detached_active,
            anyhow::anyhow!(
                "RESTORE_FAILPOINT: {}",
                RestoreFailpoint::AfterRollbackSnapshot.as_str()
            ),
        ));
    }

    // 3) Prepare rollback source from the retained safety artifact.
    let rollback_source = safety_artifact
        .as_ref()
        .map(|artifact| artifact.rollback_source());
    let (rollback_path, mut rollback_cleanup) =
        if let Some(RestoreRollbackSource::LogicalImage(source)) = rollback_source.as_ref() {
            let (rollback_path, mut rollback_output) =
                match create_unique_sidecar(&db_path, "rollback") {
                    Ok(created) => created,
                    Err(error) => {
                        drop(exclusive_lease);
                        return Err(abort_install(
                            ws_state,
                            &db_path,
                            ws_path,
                            detached_active,
                            anyhow::anyhow!("{error}"),
                        ));
                    }
                };
            let rollback_cleanup = CleanupPath::new(rollback_path.clone());
            if let Err(error) = copy_path_into(source, &mut rollback_output) {
                drop(rollback_output);
                drop(exclusive_lease);
                return Err(abort_install(
                    ws_state,
                    &db_path,
                    ws_path,
                    detached_active,
                    anyhow::anyhow!("復元ロールバック用DBの作成に失敗しました: {error}"),
                ));
            }
            if let Err(error) = rollback_output.sync_all() {
                drop(rollback_output);
                drop(exclusive_lease);
                return Err(abort_install(
                    ws_state,
                    &db_path,
                    ws_path,
                    detached_active,
                    anyhow::anyhow!("復元ロールバック用DBの同期に失敗しました: {error}"),
                ));
            }
            drop(rollback_output);
            (Some(rollback_path), Some(rollback_cleanup))
        } else {
            (None, None)
        };

    // 4) Durable restore session marker *before* live seal / sidecar mutation.
    if let Some(artifact) = safety_artifact.as_ref() {
        let marker = RestoreSessionMarker {
            version: 1,
            phase: "epoch-minted".to_string(),
            safety_artifact: artifact.retained_path().display().to_string(),
            safety_kind: artifact.kind_str().to_string(),
            rollback_artifact: rollback_path
                .as_ref()
                .map(|path| path.display().to_string()),
            installed_digest: installed.digest.clone(),
            workspace_identity: crate::migration_supervisor::workspace_identity(ws_path),
        };
        if let Some(copy) = unused_sync_copy.as_mut() {
            copy.disarm();
        }
        if let Err(error) = write_restore_session_marker(ws_path, &marker) {
            drop(exclusive_lease);
            return Err(abort_install(
                ws_state,
                &db_path,
                ws_path,
                detached_active,
                anyhow::anyhow!("RESTORE_SESSION_MARKER_WRITE_FAILED: {error}"),
            ));
        }
    }

    // 5) Take a readable live image exclusively and write its WAL back into
    // the main file. A damaged image was copied raw, after the watch was let
    // go, so only the check at the start covers it.
    let held = match live_watch {
        Some(watch) => watch.lock_for_replacement().map(Some),
        None if matches!(
            safety_artifact.as_ref(),
            Some(LiveSafetyArtifact::LogicalDb { .. })
        ) =>
        {
            crate::migration_supervisor::seal_sqlite_image(&db_path).map(|()| None)
        }
        None => Ok(None),
    };
    let held = match held {
        Ok(held) => held,
        Err(error) => {
            drop(exclusive_lease);
            return Err(abort_install(
                ws_state,
                &db_path,
                ws_path,
                detached_active,
                anyhow::anyhow!("RESTORE_LIVE_SEAL_FAILED: {error}"),
            ));
        }
    };

    #[cfg(feature = "test-failpoints")]
    if let Err(error) = hit_restore_failpoint(options.failpoint, RestoreFailpoint::AfterLiveSeal) {
        drop(held);
        drop(exclusive_lease);
        return Err(abort_install(
            ws_state,
            &db_path,
            ws_path,
            detached_active,
            anyhow::anyhow!("{error}"),
        ));
    }

    // Digest of sealed live *before* replace — used when replace fails so CAS
    // compares against the pre-restore image, not the candidate digest. The
    // handle stays open as long as the lock: closing it would drop SQLite's
    // POSIX locks.
    let mut live_file = None;
    let pre_replace_live_digest = if live_exists {
        let digest = File::open(&db_path)
            .and_then(|file| crate::migration_supervisor::sha256_reader(live_file.insert(file)));
        match digest {
            Ok(digest) => Some(digest),
            Err(error) => {
                drop(held);
                drop(live_file);
                drop(exclusive_lease);
                return Err(abort_install(
                    ws_state,
                    &db_path,
                    ws_path,
                    detached_active,
                    anyhow::anyhow!("RESTORE_PRE_REPLACE_DIGEST_FAILED: {error}"),
                ));
            }
        }
    } else {
        None
    };

    // Windows cannot replace a file that is still open; elsewhere the lock is
    // kept until the new image has the name.
    let (held, live_file) = if cfg!(windows) {
        drop(held);
        drop(live_file);
        (None, None)
    } else {
        (held, live_file)
    };
    if live_exists {
        if let Err(error) = remove_db_sidecars(&db_path) {
            drop(held);
            drop(live_file);
            drop(exclusive_lease);
            return Err(abort_install(
                ws_state,
                &db_path,
                ws_path,
                detached_active,
                anyhow::anyhow!("復元前のSQLite sidecar削除に失敗したため中止しました: {error}"),
            ));
        }
    }

    let replace_error = {
        #[cfg(feature = "test-failpoints")]
        if options.failpoint == Some(RestoreFailpoint::FailAtomicReplace) {
            Some(io::Error::other(format!(
                "RESTORE_FAILPOINT: {}",
                RestoreFailpoint::FailAtomicReplace.as_str()
            )))
        } else {
            atomic_replace(staged_plain, &db_path).err()
        }
        #[cfg(not(feature = "test-failpoints"))]
        {
            atomic_replace(staged_plain, &db_path).err()
        }
    };
    // Everything below opens the file again.
    drop(held);
    drop(live_file);

    if let Some(error) = replace_error {
        let primary_msg = format!("復元DBの適用に失敗しました: {error}");
        // Hold exclusive through digest check: live is usually still the sealed
        // pre-restore image. Compare against that digest — not the candidate.
        let (rollback_result, republish_unchanged_live): (AppResult<()>, bool) =
            match rollback_source.as_ref() {
                Some(RestoreRollbackSource::LogicalImage(_)) => {
                    match pre_replace_live_digest.as_deref() {
                        Some(expected) => {
                            match crate::migration_supervisor::live_digest_equals(
                                &db_path, expected,
                            ) {
                                Ok(true) => {
                                    if let Some(cleanup) = rollback_cleanup.as_mut() {
                                        cleanup.disarm();
                                    }
                                    let _ = finalize_restore_session_marker(ws_path);
                                    (
                                        Err(anyhow::anyhow!(
                                            "{primary_msg}; 元のDBは未置換のまま保持しています"
                                        )
                                        .into()),
                                        true,
                                    )
                                }
                                Ok(false) => {
                                    if let Some(cleanup) = rollback_cleanup.as_mut() {
                                        cleanup.disarm();
                                    }
                                    // Marker retained — Recovery Shell only.
                                    (
                                        Err(anyhow::anyhow!(
                                            "RESTORE_SESSION_LOST: {primary_msg}; live digest no longer matches pre-restore image"
                                        )
                                        .into()),
                                        false,
                                    )
                                }
                                Err(digest_error) => {
                                    if let Some(cleanup) = rollback_cleanup.as_mut() {
                                        cleanup.disarm();
                                    }
                                    (
                                        Err(anyhow::anyhow!(
                                            "RESTORE_SESSION_LOST: {primary_msg}; pre-restore digest check failed: {digest_error}"
                                        )
                                        .into()),
                                        false,
                                    )
                                }
                            }
                        }
                        None => (Err(anyhow::anyhow!("{primary_msg}").into()), false),
                    }
                }
                Some(RestoreRollbackSource::ForensicImage { .. }) => {
                    if let Some(cleanup) = rollback_cleanup.as_mut() {
                        cleanup.disarm();
                    }
                    (
                        Err(anyhow::anyhow!(
                            "RESTORE_FORENSIC_RECOVERY_REQUIRED: {primary_msg}; forensic artifact retained at {:?}; live left untouched",
                            safety_artifact.as_ref().map(|a| a.retained_path())
                        )
                        .into()),
                        false,
                    )
                }
                None => (Err(anyhow::anyhow!("{primary_msg}").into()), false),
            };
        drop(exclusive_lease);
        // Normal restore: re-publish sealed old DB only when replace never
        // landed and digest still matches the pre-restore image.
        if detached_active && republish_unchanged_live {
            if let Err(reactivate_error) = reactivate_workspace(ws_state, &db_path, ws_path) {
                return Err(anyhow::anyhow!(
                    "RESTORE_SESSION_LOST: {primary_msg}; 元DBの再オープンにも失敗しました: {reactivate_error}"
                )
                .into());
            }
        }
        return rollback_result;
    }

    let retained_safety = safety_artifact;

    #[cfg(feature = "test-failpoints")]
    if options.failpoint == Some(RestoreFailpoint::AfterReplace)
        || options.failpoint == Some(RestoreFailpoint::BeforeLiveVerify)
        || options.failpoint == Some(RestoreFailpoint::LiveVerifyFailure)
    {
        let point = options.failpoint.expect("failpoint set");
        park_restore_failpoint_if_requested(point)?;
        let code = point.as_str();
        let primary = format!("RESTORE_FAILPOINT: {code}");
        drop(exclusive_lease);
        return restore_rollback_error(RestoreRollbackArgs {
            ws_path,
            db_path: &db_path,
            rollback_path: rollback_path.as_deref(),
            rollback_cleanup: rollback_cleanup.as_mut(),
            rollback_source: rollback_source.as_ref(),
            safety_artifact: retained_safety.as_ref(),
            installed: &installed,
            conflict_code: "RESTORE_FAILPOINT",
            primary: &primary,
        });
    }

    match crate::migration_supervisor::installed_image_unchanged(&db_path, &installed) {
        Ok(true) => {}
        Ok(false) => {
            drop(exclusive_lease);
            return restore_rollback_error(RestoreRollbackArgs {
                ws_path,
                db_path: &db_path,
                rollback_path: rollback_path.as_deref(),
                rollback_cleanup: rollback_cleanup.as_mut(),
                rollback_source: rollback_source.as_ref(),
                safety_artifact: retained_safety.as_ref(),
                installed: &installed,
                conflict_code: "RESTORE_DIGEST_CONFLICT",
                primary: "復元DBのdigest検証に失敗しました",
            });
        }
        Err(error) => {
            let primary = format!("復元DBのdigest検証に失敗しました: {error}");
            drop(exclusive_lease);
            return restore_rollback_error(RestoreRollbackArgs {
                ws_path,
                db_path: &db_path,
                rollback_path: rollback_path.as_deref(),
                rollback_cleanup: rollback_cleanup.as_mut(),
                rollback_source: rollback_source.as_ref(),
                safety_artifact: retained_safety.as_ref(),
                installed: &installed,
                conflict_code: "RESTORE_DIGEST_CONFLICT",
                primary: &primary,
            });
        }
    }

    let _ = retained_safety;

    if !options.publish_workspace_authority {
        finalize_restore_session_marker(ws_path)?;
        drop(exclusive_lease);
        return Ok(());
    }

    match publish_active_workspace(ws_state, ws_path.to_path_buf(), exclusive_lease) {
        Ok(_) => {
            // Publication makes the restored authority live before marker
            // finalization. Invalidate shell caches immediately so a marker
            // cleanup failure cannot leave the live authority with stale
            // in-memory state.
            if let Some(on_reopened) = options.on_reopened.take() {
                on_reopened();
            }
            if let Some(copy) = &gzip_copy {
                if let Err(error) = name_as_restore_copy(&backups_dir, copy) {
                    tracing::warn!("restore: {copy:?} keeps its automatic name: {error}");
                }
            }
            #[cfg(feature = "test-failpoints")]
            hit_restore_failpoint(options.failpoint, RestoreFailpoint::FailFinalizeMarker)
                .map_err(|error| anyhow::anyhow!(error.to_string()))?;
            finalize_restore_session_marker(ws_path)?;
            Ok(())
        }
        Err(restore_error) => {
            let restore_error_msg = restore_error.to_string();
            let rollback_installed =
                crate::migration_supervisor::installed_image_token_from_sealed(
                    &db_path,
                    grimodex_core::SCHEMA_VERSION,
                    None,
                )
                .unwrap_or_else(|_| installed.clone());
            match rollback_source.as_ref() {
                Some(RestoreRollbackSource::LogicalImage(_)) => {
                    let Some(rollback_path) = rollback_path.as_deref() else {
                        return Err(anyhow::anyhow!(
                            "RESTORE_SESSION_LOST: 復元DBを再オープンできず、live DB不在のためロールバック用DBもありません: restore={restore_error_msg}"
                        )
                        .into());
                    };
                    match crate::migration_supervisor::rollback_if_installed_image_unchanged(
                        ws_path,
                        &db_path,
                        rollback_path,
                        &rollback_installed,
                        "RESTORE_HANDOFF_CONFLICT",
                    ) {
                        Ok(exclusive) => {
                            if let Some(cleanup) = rollback_cleanup.as_mut() {
                                cleanup.disarm();
                            }
                            let _ = finalize_restore_session_marker(ws_path);
                            match publish_active_workspace(
                                ws_state,
                                ws_path.to_path_buf(),
                                exclusive,
                            ) {
                                Ok(_) => Err(anyhow::anyhow!(
                                    "復元DBを再オープンできなかったため元のDBへ戻しました: {restore_error_msg}"
                                )
                                .into()),
                                Err(reactivate_error) => Err(anyhow::anyhow!(
                                    "RESTORE_SESSION_LOST: 復元DBの適用失敗後、元のDBも再オープンできませんでした: restore={restore_error_msg}; rollback={reactivate_error}"
                                )
                                .into()),
                            }
                        }
                        Err(conflict) => {
                            if let Some(cleanup) = rollback_cleanup.as_mut() {
                                cleanup.disarm();
                            }
                            Err(anyhow::anyhow!(
                                "RESTORE_SESSION_LOST: 復元DBを再オープンできず、CASロールバックにも失敗しました。ロールバック用DBは {rollback_path:?} に保持しています: restore={restore_error_msg}; rollback={conflict}"
                            )
                            .into())
                        }
                    }
                }
                Some(RestoreRollbackSource::ForensicImage { .. }) => {
                    if let Some(cleanup) = rollback_cleanup.as_mut() {
                        cleanup.disarm();
                    }
                    Err(anyhow::anyhow!(
                        "RESTORE_FORENSIC_RECOVERY_REQUIRED: publish failed ({restore_error_msg}); forensic artifact retained"
                    )
                    .into())
                }
                None => Err(anyhow::anyhow!(
                    "RESTORE_SESSION_LOST: 復元DBを再オープンできず、ロールバック用DBもありません: restore={restore_error_msg}"
                )
                .into()),
            }
        }
    }
}

/// Read the current C2-ZC authority marker without detaching it.  A normal
/// restore uses the exact active SQLite handle so WAL state cannot make a
/// filesystem reread stale; Safe Mode has deliberately unpublished the handle
/// and therefore reads the quiescent on-disk database instead.
fn read_live_c2zc_marker_for_restore(
    ws_state: &WorkspaceState,
    db_path: &Path,
) -> AppResult<Option<i64>> {
    let active_authority = {
        let inner = ws_state
            .inner
            .lock()
            .map_err(|error| anyhow::anyhow!("{error}"))?;
        inner.as_ref().map(|active| Arc::clone(&active.authority))
    };
    if let Some(authority) = active_authority {
        return authority
            .db()
            .with_conn(Database::read_c2zc_cutover_marker)
            .map_err(|error| {
                anyhow::anyhow!("NEX_C2ZC_RESTORE_LIVE_MARKER_READ_FAILED: {error}").into()
            });
    }
    // Safe Mode must not follow a symlink while sampling the previous
    // authority marker.  The later install path independently enforces the
    // same regular-file invariant, but the preflight read occurs before that
    // guard and must not make the restore decision from an arbitrary target.
    match std::fs::symlink_metadata(db_path) {
        Ok(metadata) if metadata.file_type().is_file() => {}
        Ok(_) => {
            return Err(anyhow::anyhow!(
                "NEX_C2ZC_RESTORE_LIVE_MARKER_READ_FAILED: live DB is not a regular file: {}",
                db_path.display()
            )
            .into())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(anyhow::anyhow!(
                "NEX_C2ZC_RESTORE_LIVE_MARKER_READ_FAILED: cannot inspect live DB: {error}"
            )
            .into())
        }
    }
    let conn = match rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) {
        Ok(conn) => conn,
        Err(error) if is_corrupt_sqlite_error(&error) => {
            tracing::warn!(
                "restore: Safe Mode live DB is corrupt while reading C2-ZC marker; treating it as having no prior authority: {error}"
            );
            return Ok(None);
        }
        Err(error) => {
            return Err(anyhow::anyhow!("NEX_C2ZC_RESTORE_LIVE_MARKER_READ_FAILED: {error}").into())
        }
    };
    let marker_table_exists: bool = match conn.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM sqlite_master
              WHERE type = 'table' AND name = 'schema_data_migrations'
         )",
        [],
        |row| row.get(0),
    ) {
        Ok(exists) => exists,
        Err(error) if is_corrupt_sqlite_error(&error) => {
            tracing::warn!(
                "restore: Safe Mode live DB is corrupt while reading sqlite_master; treating it as having no prior C2-ZC authority: {error}"
            );
            return Ok(None);
        }
        Err(error) => {
            return Err(anyhow::anyhow!("NEX_C2ZC_RESTORE_LIVE_MARKER_READ_FAILED: {error}").into())
        }
    };
    if !marker_table_exists {
        let schema_version: i32 = match conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
        {
            Ok(version) => version,
            Err(error) if is_corrupt_sqlite_error(&error) => {
                tracing::warn!(
                    "restore: Safe Mode live DB is corrupt while reading user_version; treating it as having no prior C2-ZC authority: {error}"
                );
                return Ok(None);
            }
            Err(error) => {
                return Err(
                    anyhow::anyhow!("NEX_C2ZC_RESTORE_LIVE_MARKER_READ_FAILED: {error}").into(),
                )
            }
        };
        if (0..Database::SCHEMA_DATA_MIGRATIONS_INTRODUCED_SCHEMA_VERSION).contains(&schema_version)
        {
            // SCHEMA 0-22 predate both the marker table and the C2-ZC
            // activation authority, so absence is proof of pre-cutover rather
            // than an indeterminate read. At SCHEMA 23+ the table is a schema
            // invariant; a missing table remains fail-closed, including for a
            // future/foreign schema.
            return Ok(None);
        }
        return Err(anyhow::anyhow!(
            "NEX_C2ZC_RESTORE_LIVE_MARKER_READ_FAILED: schema_data_migrations is unavailable for live schema version {schema_version}"
        )
        .into());
    }
    match Database::read_c2zc_cutover_marker(&conn) {
        Ok(marker) => Ok(marker),
        Err(error) if is_corrupt_sqlite_anyhow_error(&error) => {
            tracing::warn!(
                "restore: Safe Mode live DB is corrupt while reading C2-ZC marker row; treating it as having no prior authority: {error}"
            );
            Ok(None)
        }
        Err(error) => {
            Err(anyhow::anyhow!("NEX_C2ZC_RESTORE_LIVE_MARKER_READ_FAILED: {error}").into())
        }
    }
}

fn is_corrupt_sqlite_error(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(failure, _)
            if matches!(
                failure.code,
                rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
            )
    )
}

fn is_corrupt_sqlite_anyhow_error(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<rusqlite::Error>()
            .is_some_and(is_corrupt_sqlite_error)
    })
}

/// Compatibility policy for irreversible C2-ZC authority activation.
///
/// A staged marker may be absent only when the currently live workspace has
/// not cut over.  A future/foreign marker is not a safe substitute for the
/// current contract version, so it is rejected before any live seal or
/// authority publication.
fn ensure_restore_c2zc_authority_not_downgraded(
    live_marker: Option<i64>,
    staged_marker: Option<i64>,
) -> AppResult<()> {
    let current = Database::C2_ZC_CUTOVER_CONTRACT_VERSION;
    if let Some(version) = live_marker {
        if version != current {
            return Err(anyhow::anyhow!(
                "NEX_C2ZC_RESTORE_LIVE_MARKER_UNSUPPORTED: live marker contract version {version} is not current"
            )
            .into());
        }
    }
    if let Some(version) = staged_marker {
        if version != current {
            return Err(anyhow::anyhow!(
                "NEX_C2ZC_RESTORE_CANDIDATE_MARKER_UNSUPPORTED: staged marker contract version {version} is not current"
            )
            .into());
        }
    }
    if live_marker == Some(current) && staged_marker != Some(current) {
        return Err(anyhow::anyhow!(
            "NEX_C2ZC_RESTORE_AUTHORITY_DOWNGRADE_REJECTED: refusing to restore a pre-cutover backup over a live Generic Consumer Freshness authority"
        )
        .into());
    }
    Ok(())
}

fn abort_install(
    ws_state: &WorkspaceState,
    db_path: &Path,
    ws_path: &Path,
    detached_active: bool,
    primary: anyhow::Error,
) -> AppError {
    if detached_active {
        abort_after_detach(ws_state, db_path, ws_path, primary)
    } else {
        primary.into()
    }
}

struct RestoreRollbackArgs<'a> {
    ws_path: &'a Path,
    db_path: &'a Path,
    rollback_path: Option<&'a Path>,
    rollback_cleanup: Option<&'a mut CleanupPath>,
    rollback_source: Option<&'a RestoreRollbackSource>,
    safety_artifact: Option<&'a LiveSafetyArtifact>,
    installed: &'a crate::migration_supervisor::InstalledImageToken,
    conflict_code: &'a str,
    primary: &'a str,
}

fn restore_rollback_error(args: RestoreRollbackArgs<'_>) -> AppResult<()> {
    let RestoreRollbackArgs {
        ws_path,
        db_path,
        rollback_path,
        rollback_cleanup,
        rollback_source,
        safety_artifact,
        installed,
        conflict_code,
        primary,
    } = args;
    match rollback_source {
        Some(RestoreRollbackSource::ForensicImage { dir, .. }) => {
            // Prefer fail-closed: never auto-write forensic main/WAL/SHM onto
            // live without exclusive lease + digest CAS (cross-process Authority
            // race). Keep forensic + restore marker; Recovery Shell only.
            let _ = (db_path, installed, conflict_code, safety_artifact);
            if let Some(cleanup) = rollback_cleanup {
                cleanup.disarm();
            }
            Err(anyhow::anyhow!(
                "RESTORE_FORENSIC_RECOVERY_REQUIRED: {primary}; forensic artifact retained at {dir:?}; live left untouched — remain in Safe Mode"
            )
            .into())
        }
        Some(RestoreRollbackSource::LogicalImage(_)) | None => {
            let _ = safety_artifact;
            let Some(rollback_path) = rollback_path else {
                return Err(anyhow::anyhow!(
                    "RESTORE_SESSION_LOST: {primary}; live DB不在のためロールバック用DBもありません"
                )
                .into());
            };
            match crate::migration_supervisor::rollback_if_installed_image_unchanged(
                ws_path,
                db_path,
                rollback_path,
                installed,
                conflict_code,
            ) {
                Ok(exclusive) => {
                    drop(exclusive);
                    if let Some(cleanup) = rollback_cleanup {
                        cleanup.disarm();
                    }
                    let _ = finalize_restore_session_marker(ws_path);
                    Err(anyhow::anyhow!("{primary}; 元のDBへ戻しました").into())
                }
                Err(error) => {
                    if let Some(cleanup) = rollback_cleanup {
                        cleanup.disarm();
                    }
                    Err(anyhow::anyhow!(
                        "RESTORE_SESSION_LOST: {primary}; CASロールバックにも失敗しました。ロールバック用DBは {rollback_path:?} に保持しています: {error}"
                    )
                    .into())
                }
            }
        }
    }
}

#[cfg(feature = "test-failpoints")]
fn hit_restore_failpoint(
    configured: Option<RestoreFailpoint>,
    point: RestoreFailpoint,
) -> AppResult<()> {
    if configured == Some(point) {
        park_restore_failpoint_if_requested(point)?;
        return Err(anyhow::anyhow!("RESTORE_FAILPOINT: {}", point.as_str()).into());
    }
    Ok(())
}

#[cfg(feature = "test-failpoints")]
fn park_restore_failpoint_if_requested(point: RestoreFailpoint) -> AppResult<()> {
    use std::time::Duration;
    let Some(ready_path) = std::env::var_os("GRIMODEX_RESTORE_FAILPOINT_READY_PATH") else {
        return Ok(());
    };
    let ready_path = PathBuf::from(ready_path);
    std::fs::write(&ready_path, format!("{}\n", point.as_str())).map_err(anyhow::Error::from)?;
    sync_path(&ready_path)?;
    loop {
        std::thread::park_timeout(Duration::from_secs(3600));
    }
}

#[cfg(feature = "test-failpoints")]
thread_local! {
    static RESTORE_HANDOFF_PATHS: std::cell::RefCell<Option<(PathBuf, PathBuf)>> = const {
        std::cell::RefCell::new(None)
    };
}

/// Bind the test rendezvous only to this synchronous restore thread. Other
/// tests and child processes must not inherit its paths through global env.
#[cfg(feature = "test-failpoints")]
#[doc(hidden)]
pub fn with_restore_handoff_for_test<T>(
    ready_path: &Path,
    continue_path: &Path,
    operation: impl FnOnce() -> T,
) -> T {
    struct ClearHandoff;
    impl Drop for ClearHandoff {
        fn drop(&mut self) {
            RESTORE_HANDOFF_PATHS.with(|paths| *paths.borrow_mut() = None);
        }
    }
    RESTORE_HANDOFF_PATHS.with(|paths| {
        assert!(paths.borrow().is_none(), "restore handoff already bound");
        *paths.borrow_mut() = Some((ready_path.to_path_buf(), continue_path.to_path_buf()));
    });
    let _clear = ClearHandoff;
    operation()
}

/// Test-only rendezvous directly after the exclusive→shared handoff, before
/// authority publication: writes the ready file, then blocks until the
/// continue file appears. The subprocess handoff journey uses this window to
/// prove a concurrent shared writer's WAL survives the rest of the publish.
#[cfg(feature = "test-failpoints")]
fn wait_after_shared_handoff_if_requested() -> AppResult<()> {
    use std::time::{Duration, Instant};
    let Some((ready_path, continue_path)) =
        RESTORE_HANDOFF_PATHS.with(|paths| paths.borrow().clone())
    else {
        return Ok(());
    };
    std::fs::write(&ready_path, "after-shared-handoff\n").map_err(anyhow::Error::from)?;
    sync_path(&ready_path)?;
    let deadline = Instant::now() + Duration::from_secs(60);
    while !continue_path.exists() {
        if Instant::now() >= deadline {
            return Err(anyhow::anyhow!("handoff continue file never appeared").into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

fn publish_active_workspace(
    ws_state: &WorkspaceState,
    ws_path: PathBuf,
    exclusive: workspace_lease::WorkspaceLease,
) -> AppResult<()> {
    // Every candidate-image write (Restore Epoch mint, FTS rebuild, seal,
    // installed-token capture, CAS verification) completed while the
    // exclusive restore boundary was held. After the shared handoff another
    // authority may legitimately write a new WAL at any time, so this
    // function must never seal, checkpoint, delete sidecars, or digest the
    // live image again — doing so raced newly written WAL frames away.
    let opened =
        crate::migration_supervisor::reopen_under_shared_lease_for_restore(&ws_path, exclusive)
            .map_err(|error| anyhow::anyhow!("workspace shared handoff after restore: {error}"))?;
    #[cfg(feature = "test-failpoints")]
    wait_after_shared_handoff_if_requested()?;
    let authority = std::sync::Arc::new(WorkspaceAuthority::new(
        opened.database,
        ws_path,
        opened.lease,
    ));
    let mut inner = ws_state.inner.lock().map_err(|e| anyhow::anyhow!("{e}"))?;
    *inner = Some(ActiveWorkspace::new(authority));
    Ok(())
}

fn reactivate_workspace(
    ws_state: &WorkspaceState,
    db_path: &Path,
    ws_path: &Path,
) -> anyhow::Result<()> {
    let _ = db_path;
    // Shared lease + current-schema inspection only — never full migrate() DDL.
    let opened = crate::migration_supervisor::reopen_existing_current_authority(ws_path)
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    if let Err(error) = opened.database.rebuild_fts_if_stale() {
        tracing::warn!("restore: fts rebuild after reactivate failed: {error}");
    }
    let authority = std::sync::Arc::new(WorkspaceAuthority::new(
        opened.database,
        ws_path.to_path_buf(),
        opened.lease,
    ));
    let mut inner = ws_state.inner.lock().map_err(|e| anyhow::anyhow!("{e}"))?;
    *inner = Some(ActiveWorkspace::new(authority));
    Ok(())
}

fn abort_after_detach(
    ws_state: &WorkspaceState,
    db_path: &Path,
    ws_path: &Path,
    primary: anyhow::Error,
) -> AppError {
    match reactivate_workspace(ws_state, db_path, ws_path) {
        Ok(()) => primary.into(),
        Err(reactivate_error) => anyhow::anyhow!(
            "RESTORE_SESSION_LOST: {primary}; 元DBの再オープンにも失敗しました: {reactivate_error}"
        )
        .into(),
    }
}

fn sidecar(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_owned();
    os.push(suffix);
    PathBuf::from(os)
}

pub(crate) struct CleanupPath {
    path: PathBuf,
    armed: bool,
}

impl CleanupPath {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    pub(crate) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for CleanupPath {
    fn drop(&mut self) {
        if self.armed {
            cleanup_path_best_effort(&self.path);
        }
    }
}

/// Remove a file or symlink itself, including a dangling symlink. Never follow
/// the link target (`Path::exists` would do so and miss dangling links).
fn remove_path_no_follow(path: &Path) -> io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => std::fs::remove_file(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn cleanup_path_best_effort(path: &Path) {
    if let Err(error) = remove_path_no_follow(path) {
        tracing::warn!("restore: could not remove {path:?}: {error}");
    }
}

/// Reserve an unpredictable sibling path with create_new, closing the fixed
/// name/dangling-symlink escape that existed in the legacy implementation.
pub(crate) fn create_unique_sidecar(db_path: &Path, purpose: &str) -> AppResult<(PathBuf, File)> {
    reserve_unique_file(&mut OpenOptions::new(), || {
        sidecar(db_path, &format!(".{purpose}-{}.tmp", uuid::Uuid::new_v4()))
    })
}

fn reserve_unique_file(
    options: &mut OpenOptions,
    next_path: impl Fn() -> PathBuf,
) -> AppResult<(PathBuf, File)> {
    options.write(true).create_new(true);
    for _ in 0..16 {
        let path = next_path();
        match options.open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(
                    anyhow::anyhow!("復元用一時ファイルを作成できませんでした: {error}").into(),
                )
            }
        }
    }
    Err(anyhow::anyhow!("復元用一時ファイル名を確保できませんでした").into())
}

fn materialize_backup(input: File, is_gz: bool, output: &mut File) -> AppResult<()> {
    if is_gz {
        let mut decoder = GzDecoder::new(BufReader::new(input));
        io::copy(&mut decoder, output)
            .map_err(|e| anyhow::anyhow!("バックアップの解凍に失敗しました: {e}"))?;
    } else {
        let mut reader = BufReader::new(input);
        io::copy(&mut reader, output)
            .map_err(|e| anyhow::anyhow!("復元DBのステージングに失敗しました: {e}"))?;
    }
    Ok(())
}

pub(crate) fn materialize_candidate_to_plain(
    absolute_path: &Path,
    relative_key: &str,
    dest: &Path,
) -> AppResult<()> {
    let input = File::open(absolute_path).map_err(anyhow::Error::from)?;
    let is_gz = relative_key.ends_with(".db.gz");
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .map_err(anyhow::Error::from)?;
    if let Err(error) = materialize_backup(input, is_gz, &mut output) {
        drop(output);
        cleanup_path_best_effort(dest);
        return Err(error);
    }
    if let Err(error) = output.sync_all() {
        drop(output);
        cleanup_path_best_effort(dest);
        return Err(anyhow::anyhow!("復元DBの同期に失敗しました: {error}").into());
    }
    drop(output);
    verify_materialized_backup_digest(relative_key, dest)?;
    Ok(())
}

/// Validate the optional content-addressed token after a candidate has been
/// copied from its already-open source handle.  Legacy backup names have no
/// token and retain their historical behavior.
pub(crate) fn verify_materialized_backup_digest(
    relative_key: &str,
    materialized_path: &Path,
) -> AppResult<String> {
    let parsed = parse_backup_file_name(relative_key);
    if parsed.is_none()
        && Path::new(relative_key)
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(C2ZC_CONTENT_ADDRESSED_BACKUP_PREFIX))
    {
        cleanup_path_best_effort(materialized_path);
        return Err(anyhow::anyhow!(
            "C2ZC_RESTORE_SOURCE_DIGEST_INVALID: malformed content-addressed backup name: {relative_key}"
        )
        .into());
    }
    let actual = match crate::migration_supervisor::digest_sha256_file(materialized_path) {
        Ok(actual) => actual,
        Err(error) => {
            cleanup_path_best_effort(materialized_path);
            return Err(anyhow::anyhow!("RESTORE_CANDIDATE_DIGEST_FAILED: {error}").into());
        }
    };
    let Some((_is_gz, expected)) = parsed else {
        return Ok(actual);
    };
    let Some(expected) = expected else {
        return Ok(actual);
    };
    if actual != expected {
        cleanup_path_best_effort(materialized_path);
        return Err(anyhow::anyhow!(
            "C2ZC_RESTORE_SOURCE_DIGEST_MISMATCH: expected={expected} actual={actual}"
        )
        .into());
    }
    Ok(actual)
}

pub(crate) fn copy_path_into(src: &Path, output: &mut File) -> io::Result<()> {
    let mut reader = BufReader::new(File::open(src)?);
    io::copy(&mut reader, output)?;
    Ok(())
}

pub(crate) fn preflight_candidate(path: &Path) -> AppResult<()> {
    let result = (|| -> anyhow::Result<()> {
        let database = Database::new(path)?;
        database.migrate_for_restore_preflight()?;
        if let Err(error) = database.optimize() {
            tracing::warn!("PRAGMA optimize during restore preflight failed: {error}");
        }
        drop(database);
        crate::migration_supervisor::verify_migrated_db(path)?;
        Ok(())
    })();
    if let Err(error) = result {
        cleanup_path_best_effort(&sidecar(path, "-wal"));
        cleanup_path_best_effort(&sidecar(path, "-shm"));
        return Err(anyhow::anyhow!("このバックアップは現在のアプリで開けません: {error}").into());
    }
    remove_db_sidecars(path)
        .map_err(|e| anyhow::anyhow!("復元候補のSQLite sidecarを整理できませんでした: {e}"))?;
    Ok(())
}

pub(crate) fn remove_db_sidecars(db_path: &Path) -> io::Result<()> {
    remove_path_no_follow(&sidecar(db_path, "-wal"))?;
    remove_path_no_follow(&sidecar(db_path, "-shm"))?;
    Ok(())
}

/// Replace `destination` with a same-directory staged file using the
/// platform's atomic replacement primitive.
#[cfg(not(windows))]
pub fn atomic_replace(staged: &Path, destination: &Path) -> io::Result<()> {
    std::fs::rename(staged, destination)
}

#[cfg(windows)]
pub fn atomic_replace(staged: &Path, destination: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{ReplaceFileW, REPLACEFILE_WRITE_THROUGH};

    if !destination.exists() {
        return std::fs::rename(staged, destination);
    }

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
    // SAFETY: both UTF-16 buffers are NUL-terminated and live through the call;
    // optional backup/exclude/reserved pointers are null as required.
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

fn open_backup_source(ws_path: &Path, file_name: &str) -> AppResult<(File, bool, Option<String>)> {
    if file_name.is_empty()
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains("..")
        || !file_name.starts_with("grimodex-")
    {
        return Err(anyhow::anyhow!("不正なバックアップ名です: {file_name}").into());
    }
    let Some((is_gz, expected_source_digest)) = parse_backup_file_name(file_name) else {
        return Err(
            anyhow::anyhow!("この形式のバックアップは復元に対応していません: {file_name}").into(),
        );
    };
    let path = ws_path.join("backups").join(file_name);
    let initial_metadata = std::fs::symlink_metadata(&path)
        .map_err(|_| anyhow::anyhow!("バックアップが見つかりません: {file_name}"))?;
    if !initial_metadata.file_type().is_file() {
        return Err(anyhow::anyhow!("バックアップが見つかりません: {file_name}").into());
    }
    let file = File::open(&path)
        .map_err(|_| anyhow::anyhow!("バックアップが見つかりません: {file_name}"))?;
    let opened_metadata = file
        .metadata()
        .map_err(|_| anyhow::anyhow!("バックアップを検証できません: {file_name}"))?;
    let current_metadata = std::fs::symlink_metadata(&path)
        .map_err(|_| anyhow::anyhow!("バックアップが検証中に変更されました: {file_name}"))?;
    if !opened_metadata.file_type().is_file() || !current_metadata.file_type().is_file() {
        return Err(anyhow::anyhow!("バックアップが検証中に変更されました: {file_name}").into());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if initial_metadata.dev() != opened_metadata.dev()
            || initial_metadata.ino() != opened_metadata.ino()
            || current_metadata.dev() != opened_metadata.dev()
            || current_metadata.ino() != opened_metadata.ino()
        {
            return Err(
                anyhow::anyhow!("バックアップが検証中に変更されました: {file_name}").into(),
            );
        }
    }

    Ok((file, is_gz, expected_source_digest))
}

/// Parse a user-visible backup basename once for listing, normal restore, and
/// Safe Mode recovery.  The optional C2-ZC token is deliberately narrow:
/// `grimodex-c2zc-restore-fixture--sha256-<64 lowercase hex>.backup.db`.
/// A token on `.db.gz` is rejected instead of being ambiguously interpreted
/// as the digest of compressed or materialized bytes.  Legacy names remain
/// accepted unchanged.
pub(crate) fn parse_backup_file_name(name: &str) -> Option<(bool, Option<String>)> {
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name.starts_with("grimodex-")
    {
        return None;
    }
    let is_gz = name.ends_with(".db.gz");
    if !is_gz && !name.ends_with(".db") {
        return None;
    }
    if !name.starts_with(C2ZC_CONTENT_ADDRESSED_BACKUP_PREFIX) {
        return Some((is_gz, None));
    }
    if is_gz {
        return None;
    }
    let token = name
        .strip_prefix(C2ZC_CONTENT_ADDRESSED_BACKUP_PREFIX)?
        .strip_suffix(C2ZC_CONTENT_ADDRESSED_BACKUP_SUFFIX)?;
    if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    if token.bytes().any(|byte| byte.is_ascii_uppercase()) {
        return None;
    }
    Some((false, Some(token.to_string())))
}

pub(crate) fn verify_sqlite_ok(path: &Path) -> AppResult<()> {
    verify_sqlite_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
}

fn verify_sqlite_with_flags(path: &Path, flags: rusqlite::OpenFlags) -> AppResult<()> {
    let conn = rusqlite::Connection::open_with_flags(path, flags)
        .map_err(|e| anyhow::anyhow!("バックアップを開けません: {e}"))?;
    // SQLITE_OPEN_READ_WRITE can fall back to a read-only file handle.
    if flags.contains(rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
        && conn
            .is_readonly(rusqlite::MAIN_DB)
            .map_err(anyhow::Error::from)?
    {
        return Err(anyhow::anyhow!("RESTORE_SAFETY_COPY_READ_ONLY").into());
    }
    conn.pragma_update(None, "query_only", true)
        .map_err(anyhow::Error::from)?;
    let first: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|e| anyhow::anyhow!("バックアップの整合性チェックに失敗しました: {e}"))?;
    if first != "ok" {
        return Err(anyhow::anyhow!("バックアップが破損しています: {first}").into());
    }
    Ok(())
}

pub(crate) fn wait_for_sole_owner(authority: &PinnedWorkspaceDb) -> AppResult<()> {
    for _ in 0..1000 {
        if Arc::strong_count(authority) == 1 {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    Err(anyhow::anyhow!(
        "実行中のDB操作が完了せず復元を中止しました。少し待って再試行してください。"
    )
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_runs_schema_tests::{
        assert_scrubbed_snapshot, assert_snapshot_body_bytes, seed_snapshot_contents,
    };
    use crate::narrative_extraction::{
        canonical_work_key_for_epoch, AutomaticRunKind, REBUILD_DERIVED_WORK_KEY,
        VERIFY_WORK_KEY_PREFIX,
    };
    use crate::open::{
        spawn_workspace_maintenance_worker, try_claim_workspace_maintenance,
        workspace_maintenance_exclusive_waiters,
    };
    use crate::with_db_state;
    #[cfg(feature = "test-failpoints")]
    use std::sync::atomic::AtomicUsize;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    #[test]
    fn migration_snapshot_staging_fits_within_final_path() {
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let migrations = dir.join("backups/migrations");
        std::fs::create_dir_all(&migrations).unwrap();
        let destination = migrations.join(format!(
            "migration-20261129-123456789-schema-50-to-51-{}.db",
            uuid::Uuid::new_v4()
        ));
        let pending = PendingSnapshot::create(&destination).unwrap();
        let concurrent = PendingSnapshot::create(&destination).unwrap();
        assert_ne!(pending.path, concurrent.path);
        assert_eq!(pending.path.parent(), destination.parent());
        assert_eq!(pending.path.extension().unwrap(), "tmp");
        // On Windows SQLite needs space for its journal within MAX_PATH too.
        assert!(
            sidecar(&pending.path, "-journal").as_os_str().len() <= destination.as_os_str().len()
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                pending.path.metadata().unwrap().permissions().mode() & 0o077,
                0
            );
        }
        drop(concurrent);

        let source = rusqlite::Connection::open_in_memory().unwrap();
        source
            .execute_batch(
                "CREATE TABLE older_settings(value); INSERT INTO older_settings VALUES (17)",
            )
            .unwrap();
        crate::SnapshotCopy::capture(&source)
            .unwrap()
            .write_scrubbed(&pending.path)
            .unwrap();
        assert!(!destination.exists());
        pending.publish(&destination).unwrap();
        let copy = rusqlite::Connection::open(&destination).unwrap();
        assert_eq!(
            copy.query_row("SELECT value FROM older_settings", [], |row| row
                .get::<_, i32>(0))
                .unwrap(),
            17
        );
        drop(copy);
        assert_eq!(std::fs::read_dir(&migrations).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn fixture(label: &str) -> (PathBuf, WorkspaceState) {
        let dir = std::env::temp_dir().join(format!(
            "grimodex-backup-restore-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(dir.join("backups")).expect("create fixture");
        let db = Database::new(&dir.join("grimodex.db")).expect("open fixture db");
        db.migrate().expect("migrate fixture db");
        let authority =
            WorkspaceAuthority::from_database_for_test(db, dir.clone()).expect("fixture authority");
        let state = WorkspaceState {
            inner: std::sync::Mutex::new(Some(ActiveWorkspace::new(authority))),
            safe_mode: crate::recovery::SafeModeState::default(),
            switching: crate::WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: std::sync::Mutex::new(Default::default()),
        };
        (dir, state)
    }

    fn backup_active(state: &WorkspaceState, path: &Path) {
        with_db_state(state, |db| db.backup_to(path)).expect("write backup");
    }

    #[test]
    #[ignore = "大きい合成作品でバックアップの所要時間を測る"]
    fn measure_large_workspace_backup() -> anyhow::Result<()> {
        for memory in [false, true] {
            let dir = crate::agent_runs_schema_tests::temp_workspace();
            let live = dir.join("live.db");
            let db = if memory {
                seed_snapshot_contents(&live)
            } else {
                let db = Database::new(&live)?;
                db.migrate()?;
                db.lock()?.execute_batch(
                    "INSERT INTO projects(id) VALUES ('p');
                     INSERT INTO chat_sessions(id,project_id) VALUES ('s','p');",
                )?;
                db
            };
            let bytes: i64 = db.with_conn(|conn| {
                conn.execute_batch(
                    "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<16384)
                     INSERT INTO chat_messages(id,session_id,role,content)
                     SELECT 'sample-'||n,'s','assistant',printf('sample %0250d',n) FROM seq;
                     INSERT INTO chat_message_chunks(message_id,session_id,project_id,role,text,
                         embedding,embedding_dim,model_id,content_hash,chunker_version,created_at,updated_at)
                     SELECT id,session_id,'p',role,content,zeroblob(4096),1024,'test',id,'1',0,0
                     FROM chat_messages WHERE id LIKE 'sample-%';",
                )?;
                Ok(conn.query_row(
                    "SELECT page_size*page_count FROM pragma_page_size,pragma_page_count",
                    [],
                    |row| row.get(0),
                )?)
            })?;
            let dest = dir.join("backup.db");
            for trial in 1..=3 {
                let start = Instant::now();
                db.backup_to(&dest)?;
                let elapsed = start.elapsed();
                eprintln!("memory={memory} bytes={bytes} trial={trial} elapsed={elapsed:?}");
                std::fs::remove_file(&dest)?;
            }
            drop(db);
            std::fs::remove_dir_all(dir)?;
        }
        Ok(())
    }

    #[test]
    fn backup_order_slims_before_clearing_ordinary_checkpoints() -> anyhow::Result<()> {
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let db = seed_snapshot_contents(&dir.join("live.db"));
        db.lock()?.execute_batch(
            "DELETE FROM mastra_message_parts;
             DELETE FROM agent_runs WHERE mastra_memory_turn=1;
             CREATE TRIGGER check_slim BEFORE UPDATE OF checkpoint ON agent_runs
             WHEN OLD.run_id='r' AND NOT EXISTS (
                 SELECT 1 FROM app_settings WHERE key='fts.slim_backup' AND value='1')
             BEGIN SELECT RAISE(ABORT, 'expected slim image'); END;",
        )?;
        let path = dir.join("ordinary.db");
        db.backup_to(&path)?;
        let copy = rusqlite::Connection::open(&path)?;
        assert!(copy
            .prepare("SELECT 1 FROM agent_runs WHERE run_id='r' AND checkpoint IS NULL AND tool_call_ledger='[]'")?
            .exists([])?);
        assert!(copy
            .prepare("SELECT 1 FROM chat_messages WHERE id='mastra-message'")?
            .exists([])?);
        drop(copy);
        db.lock()?.execute_batch(
            "DROP TRIGGER check_slim;
             DROP TABLE mastra_message_parts;",
        )?;
        let old = dir.join("old.db");
        db.backup_to(&old)?;
        assert_snapshot_body_bytes(&old, false);
        drop(db);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    fn sourced_reply(path: &Path, changed: bool) -> anyhow::Result<Database> {
        let db = seed_snapshot_contents(path);
        let mut conn = db.lock()?;
        let tx = conn.transaction()?;
        tx.execute_batch(
            "INSERT INTO codex_entries(id,project_id,name,source_chat_message_id)
               VALUES ('entry','p','Entry','active-reply');
             INSERT INTO snippets(id,project_id,title,source_chat_message_id)
               VALUES ('note','p','Note','active-reply');",
        )?;
        if changed {
            tx.execute_batch(
                "INSERT INTO chat_messages(id,session_id,role,content) VALUES ('prior','s','assistant','old');
                 UPDATE snippets SET source_chat_message_id='prior' WHERE id='note';",
            )?;
            crate::chat_observations::delete_session_messages(&tx, "s", &["prior"])?;
            tx.execute_batch(
                "UPDATE snippets SET source_chat_message_id='active-reply' WHERE id='note';",
            )?;
        }
        tx.commit()?;
        drop(conn);
        Ok(db)
    }

    fn assert_reply_links(conn: &rusqlite::Connection, linked: bool) -> anyhow::Result<()> {
        for table in ["snippets", "codex_entries"] {
            let source: Option<String> = conn.query_row(
                &format!("SELECT source_chat_message_id FROM {table}"),
                [],
                |row| row.get(0),
            )?;
            assert_eq!(source.as_deref(), linked.then_some("active-reply"));
        }
        assert_eq!(
            conn.prepare("SELECT 1 FROM chat_messages WHERE id='active-reply'")?
                .exists([])?,
            linked
        );
        assert!(!conn.prepare("PRAGMA foreign_key_check")?.exists([])?);
        Ok(())
    }

    #[test]
    fn sourced_reply_copies_clear_reasoning_and_checkpoints() -> anyhow::Result<()> {
        for changed in [false, true] {
            let dir = crate::agent_runs_schema_tests::temp_workspace();
            let live = dir.join("live.db");
            let db = sourced_reply(&live, changed)?;
            crate::mastra_memory::message_write_with_owner(
                &db,
                serde_json::from_value(serde_json::json!({
                    "operation":"save", "runId":"mastra-active", "turnId":"turn", "messages":[{
                        "id":"active-user", "threadId":"mastra-active", "role":"user",
                        "createdAt":"2026-11-01T00:00:00Z",
                        "content":{"format":2,"reasoning":"snapshotthought"}
                    }]
                }))?,
                Some("owner"),
            )?;
            assert!(db.lock()?.prepare("SELECT 1 FROM mastra_message_parts WHERE message_id='active-user' AND parts_json LIKE '%snapshotthought%'")?.exists([])?);
            let backup = dir.join("backup.db");
            db.backup_to(&backup)?;
            drop(db);
            let migration = dir.join("migration.db");
            capture_live_snapshot(&live)?.write_scrubbed(&migration)?;
            let LiveSafetyArtifact::LogicalDb { path } =
                create_persistent_live_safety_artifact(&dir, &live).expect("safety image")
            else {
                panic!("expected logical image");
            };
            for file in [backup, migration, path] {
                if !changed {
                    assert_scrubbed_snapshot(&file);
                }
                let conn = rusqlite::Connection::open(&file)?;
                assert_reply_links(&conn, changed)?;
                assert!(!conn
                    .prepare("SELECT 1 FROM mastra_message_parts WHERE parts_json LIKE '%snapshotthought%'
                              UNION ALL SELECT 1 FROM agent_runs WHERE checkpoint LIKE '%snapshotthought%'
")?
                    .exists([])?);
                assert!(!conn
                    .prepare(
                        "SELECT 1 FROM agent_runs WHERE checkpoint IS NOT NULL
                                AND (?1 = 0 OR status <> 'discarded')"
                    )?
                    .exists([changed])?);
            }
            assert_snapshot_body_bytes(&live, true);
            std::fs::remove_dir_all(dir)?;
        }
        Ok(())
    }

    #[test]
    fn sourced_reply_copy_of_unfinished_run_hides_emptied_reply() -> anyhow::Result<()> {
        use crate::mastra_memory::message_read;
        use serde_json::json;
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let live = dir.join("live.db");
        let db = sourced_reply(&live, true)?;
        db.lock()?.execute_batch(
            "INSERT INTO mastra_message_parts(run_id,project_id,chat_session_id,step_number,sdk_message_id,parts_json)
             VALUES ('mastra-active','p','mastra-active',99,'sdk-step','{\"arg\":\"copiedstepargument\"}');
             INSERT INTO agent_run_interactions(interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,args_digest,request,status)
             VALUES ('ask','mastra-active','mastra-active','mastra-active','user_question','call','ask','digest','question','pending');",
        )?;
        let body = |conn: &rusqlite::Connection| {
            conn.query_row(
                "SELECT content FROM chat_messages WHERE id='active-reply'",
                [],
                |row| row.get::<_, String>(0),
            )
        };
        let live_body = body(&*db.lock()?)?;
        let backup = dir.join("backup.db");
        db.backup_to(&backup)?;
        drop(db);
        let migration = dir.join("migration.db");
        capture_live_snapshot(&live)?.write_scrubbed(&migration)?;
        let LiveSafetyArtifact::LogicalDb { path } =
            create_persistent_live_safety_artifact(&dir, &live).expect("safety image")
        else {
            panic!("expected logical image");
        };
        for file in [backup, migration, path] {
            let copy = Database::new(&file)?;
            copy.rebuild_fts_if_stale()?;
            copy.recover_open_time_state_without_schema_ddl()?;
            copy.lock()?.execute_batch("INSERT OR IGNORE INTO mastra_resources(id, project_id, created_at, updated_at) VALUES ('resource','p','now','now');")?;
            for input in [
                json!({"operation":"turnHistory","projectId":"p","resourceId":"resource","threadId":"mastra-active","page":0,"perPage":10}),
                json!({"operation":"list","threadId":"mastra-active"}),
                json!({"operation":"byId","messageIds":["active-reply"]}),
            ] {
                let history = message_read(&copy, serde_json::from_value(input)?)?;
                let messages = history["messages"].as_array().expect("messages");
                assert!(
                    messages
                        .iter()
                        .all(|message| message["id"] != "active-reply"),
                    "{}: {history}",
                    file.display()
                );
            }
            assert!(!std::fs::read(&file)?
                .windows(b"copiedstepargument".len())
                .any(|window| window == b"copiedstepargument"));
            assert!(copy
                .lock()?
                .prepare("SELECT 1 FROM agent_runs WHERE run_id='mastra-active'
                            AND status='discarded' AND terminal_reason='discarded_by_author'
                            AND NOT EXISTS(SELECT 1 FROM mastra_message_parts WHERE run_id='mastra-active')")?
                .exists([])?);
            assert_reply_links(&*copy.lock()?, true)?;
            assert!(!copy
                .lock()?
                .prepare("SELECT 1 FROM chat_messages WHERE id='active-reply' AND content<>''")?
                .exists([])?);
            assert!(copy
                .lock()?
                .prepare("SELECT 1 FROM agent_runs r JOIN agent_run_interactions i USING(run_id)
                            WHERE i.interaction_id='ask' AND i.status='cancelled' AND i.request=''
                              AND json_extract(r.checkpoint,'$.writtenMessageIds')=json_array('active-reply')")?
                .exists([])?);
            // 出典の食い違いが直れば、次の open で空の行と控えが消える。
            copy.lock()?.execute(
                "UPDATE snippets SET source_chat_message_id=NULL WHERE id='note'",
                [],
            )?;
            drop(copy);
            let copy = Database::new(&file)?;
            copy.recover_open_time_state_without_schema_ddl()?;
            let conn = copy.lock()?;
            assert_reply_links(&conn, false)?;
            assert!(!conn
                .prepare("SELECT 1 FROM agent_runs WHERE checkpoint IS NOT NULL")?
                .exists([])?);
        }
        assert_eq!(body(&rusqlite::Connection::open(&live)?)?, live_body);
        assert!(!live_body.is_empty());
        assert!(rusqlite::Connection::open(&live)?
            .prepare("SELECT 1 FROM agent_runs WHERE run_id='mastra-active' AND status='running'")?
            .exists([])?);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn sourced_reply_ordinary_delete_and_body_cleanup() -> anyhow::Result<()> {
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let db = sourced_reply(&dir.join("live.db"), true)?;
        let result = crate::chat_typed_writes::delete_messages(
            &db,
            crate::chat_typed_writes::DeleteMessagesRequest {
                project_id: "p".into(),
                session_id: "mastra-active".into(),
                message_ids: vec!["active-reply".into()],
            },
        );
        assert!(result
            .unwrap_err()
            .to_string()
            .starts_with("NARRATIVE_CHANGE_FEED_DISCONTINUITY:"));
        {
            let mut conn = db.lock()?;
            let tx = conn.transaction()?;
            assert_eq!(
                tx.execute(
                    "UPDATE chat_messages SET content='', metadata=NULL WHERE id='active-reply'",
                    []
                )?,
                1
            );
            assert_eq!(
                tx.execute(
                    "DELETE FROM mastra_message_parts WHERE message_id='active-reply'",
                    []
                )?,
                1
            );
            assert_reply_links(&tx, true)?;
            tx.commit()?;
        }
        drop(db);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn sourced_reply_retry_at_open_and_discard() -> anyhow::Result<()> {
        use crate::agent_runs::{self, ActiveStatus, InterruptReason, RunRoute, RunStart};
        use crate::mastra_memory::{message_read, message_write_with_owner};
        use serde_json::json;
        for retry in ["open", "discard", "copy"] {
            let dir = crate::agent_runs_schema_tests::temp_workspace();
            let mut live = dir.join("live.db");
            let mut db = sourced_reply(&live, true)?;
            let session = "mastra-active";
            let discard = |db: &Database, id: &str| -> anyhow::Result<()> {
                agent_runs::interrupt_run(
                    db,
                    id,
                    "owner",
                    ActiveStatus::Running,
                    0,
                    InterruptReason::AppShutdown,
                )?;
                agent_runs::discard_run(db, id, "owner", 1)?;
                Ok(())
            };
            discard(&db, session)?;
            if retry == "copy" {
                live = dir.join("copy.db");
                db.backup_to(&live)?;
                db = Database::new(&live)?;
                db.rebuild_fts_if_stale()?;
            }
            db.recover_open_time_state_without_schema_ddl()?;
            db.lock()?.execute_batch("INSERT INTO mastra_resources(id, project_id, created_at, updated_at) VALUES ('resource','p','now','now');")?;
            let content = json!({"format":2,"parts":[{"type":"text","text":"late"}]});
            for input in [
                json!({"operation":"save","runId":session,"turnId":"turn","messages":[{"id":"active-reply","threadId":session,"role":"assistant","createdAt":"2026-11-01T00:00:00Z","content":content}]}),
                json!({"operation":"update","messages":[{"id":"active-reply","content":content}]}),
            ] {
                message_write_with_owner(&db, serde_json::from_value(input)?, Some("owner"))?;
            }
            for input in [
                json!({"operation":"turnHistory","projectId":"p","resourceId":"resource","threadId":session,"page":0,"perPage":10}),
                json!({"operation":"list","threadId":session}),
                json!({"operation":"byId","messageIds":["active-reply"]}),
            ] {
                let history = message_read(&db, serde_json::from_value(input)?)?;
                assert_eq!(history["messages"], json!([]));
                assert_eq!(history["total"], 0);
            }
            {
                let conn = db.lock()?;
                assert_reply_links(&conn, true)?;
                assert!(!conn.prepare("SELECT 1 FROM chat_messages WHERE id='active-reply' AND content<>''
                    UNION ALL SELECT 1 FROM mastra_message_parts WHERE message_id='active-reply'
                    UNION ALL SELECT 1 FROM mastra_memory_vectors WHERE message_id='active-reply'
                    UNION ALL SELECT 1 FROM mastra_observational_memory WHERE thread_id='mastra-active'")?.exists([])?);
                conn.execute_batch("INSERT INTO mastra_observational_memory
                    (id,scope,thread_id,resource_id,created_at,updated_at,origin_type,generation_count,active_observations)
                    VALUES ('summary','thread','mastra-active','resource','now','now','initial',0,'')")?;
            }
            let observation = crate::mastra_memory::observational_memory_write(
                &db,
                serde_json::from_value(json!({
                    "operation":"observe", "id":"summary", "projectId":"p", "observations":"late",
                    "tokenCount":1, "lastObservedAt":"2026-11-01T00:00:00Z",
                    "observedMessageIds":["active-reply"],
                    "storedSources":[{"id":"active-reply","threadId":session}]
                }))?,
            )?;
            assert_eq!(observation, json!({"applied":false,"reason":"conflict"}));
            db.lock()?.execute(
                "UPDATE snippets SET source_chat_message_id=NULL WHERE id='note'",
                [],
            )?;
            drop(db);
            let db = Database::new(&live)?;
            if retry != "discard" {
                db.recover_open_time_state_without_schema_ddl()?;
            } else {
                agent_runs::start_run(
                    &db,
                    &RunStart {
                        run_id: "next",
                        project_id: "p",
                        chat_session_id: session,
                        turn_id: "next-turn",
                        route: RunRoute::Mastra,
                        mastra_memory_turn: true,
                        origin_user_message_id: "next-user",
                        origin_assistant_message_id: None,
                        model_provider_id: "provider",
                        model_id: "model",
                        endpoint_hash: "endpoint",
                        execution_owner: "owner",
                    },
                )?;
                discard(&db, "next")?;
            }
            {
                let conn = db.lock()?;
                assert_reply_links(&conn, false)?;
                assert!(!conn.prepare("SELECT 1 FROM agent_runs WHERE run_id='mastra-active' AND checkpoint IS NOT NULL")?.exists([])?);
            }
            drop(db);
            std::fs::remove_dir_all(dir)?;
        }
        Ok(())
    }

    #[test]
    fn sourced_reply_terminal_reports_pending_unlink() -> anyhow::Result<()> {
        use crate::agent_runs::{self, ActiveStatus, InterruptReason, TerminalOutcome};
        let run = "mastra-active";
        for changed in [false, true] {
            for status in ["cancelled", "completed", "discarded"] {
                let dir = crate::agent_runs_schema_tests::temp_workspace();
                let db = sourced_reply(&dir.join("live.db"), changed)?;
                let state = match status {
                    "discarded" => {
                        agent_runs::interrupt_run(
                            &db,
                            run,
                            "owner",
                            ActiveStatus::Running,
                            0,
                            InterruptReason::AppShutdown,
                        )?;
                        agent_runs::discard_run(&db, run, "owner", 1)?
                    }
                    "completed" => {
                        agent_runs::begin_finalizing(
                            &db,
                            run,
                            "owner",
                            ActiveStatus::Running,
                            0,
                            TerminalOutcome::Completed,
                            "active-reply",
                        )?;
                        agent_runs::finish_finalizing(&db, run, "owner", 1)?
                    }
                    _ => agent_runs::finish_run_without_messages(
                        &db,
                        run,
                        "owner",
                        0,
                        TerminalOutcome::UserStop,
                    )?,
                };
                assert_eq!(state.status, status);
                assert_eq!(
                    state.message_cleanup_incomplete,
                    changed && status == "discarded"
                );
                let conn = db.lock()?;
                assert_reply_links(&conn, changed || status != "discarded")?;
                if changed && status == "discarded" {
                    assert!(conn
                        .prepare(
                            "SELECT 1 FROM agent_runs WHERE run_id='mastra-active'
                        AND json_extract(checkpoint,'$.writtenMessageIds[0]')='active-reply'"
                        )?
                        .exists([])?);
                }
                assert!(!conn
                    .prepare("SELECT 1 FROM mastra_message_parts WHERE parts_json LIKE '%snapshotthought%'")?
                    .exists([])?);
                drop(conn);
                drop(db);
                std::fs::remove_dir_all(dir)?;
            }
        }
        Ok(())
    }

    #[test]
    fn snapshot_scrub_leaves_no_named_bodies_after_process_exit() {
        const WORKSPACE: &str = "GRIMODEX_TEST_SNAPSHOT_SCRUB_CRASH_WORKSPACE";
        if let Some(dir) = std::env::var_os(WORKSPACE) {
            let dir = PathBuf::from(dir);
            let backups = dir.join("backups");
            let live = dir.join("grimodex.db");
            // Keep a complete, unredacted scratch database alive at process
            // exit, plus files at each side of the publication boundary.
            let active = capture_live_snapshot(&live).expect("capture before scrub");
            let (file, count): (String, i64) = active.0.query_row(
                "SELECT file, (SELECT COUNT(*) FROM mastra_message_parts WHERE run_id='mastra-active')
                   FROM pragma_database_list WHERE name='main'",
                [], |row| Ok((row.get(0)?, row.get(1)?)),
            ).expect("inspect anonymous scratch");
            assert!(file.is_empty() && count == 1);
            let pending = PendingSnapshot::create(&backups.join("grimodex-pre-restore-fixture.db"))
                .expect("reserve pending restore image");
            assert_eq!(
                std::fs::metadata(&pending.path)
                    .expect("private file")
                    .len(),
                0
            );
            let migrating =
                PendingSnapshot::create(&backups.join("migrations/migration-fixture.db"))
                    .expect("reserve migration image");
            capture_live_snapshot(&live)
                .expect("capture migration")
                .write_scrubbed(&migrating.path)
                .expect("write migration before publish");
            let mut normal = capture_live_snapshot(&live).expect("capture ordinary backup");
            crate::agent_runs::scrub_snapshot_copy_on_connection(&mut normal.0)
                .expect("scrub before slimming");
            crate::slim_backup_copy(&normal.0).expect("slim backup");
            normal
                .write_scrubbed(&crate::with_suffix(
                    &backups.join("grimodex-fixture.db.gz"),
                    ".sqlite.tmp",
                ))
                .expect("write normal backup before compression");

            // Bypass all Rust destructors, including the pending guards.
            std::process::exit(33);
        }

        let dir = crate::agent_runs_schema_tests::temp_workspace();
        drop(seed_snapshot_contents(&dir.join("grimodex.db")));
        let backups = dir.join("backups");
        let scratch = dir.join("sqlite-temp");
        std::fs::create_dir_all(backups.join("migrations")).expect("backup directories");
        std::fs::create_dir(&scratch).expect("isolated SQLite temp directory");
        let mut child = std::process::Command::new(
            std::env::current_exe().expect("test executable"),
        )
        .args([
            "--exact",
            "backup_restore::tests::snapshot_scrub_leaves_no_named_bodies_after_process_exit",
        ])
        .env(WORKSPACE, &dir)
        .env("SQLITE_TMPDIR", &scratch)
        .env("TMPDIR", &scratch)
        .env("TEMP", &scratch)
        .env("TMP", &scratch)
        .stdout(std::process::Stdio::null())
        .spawn()
        .expect("spawn snapshot writer");
        let deadline = Instant::now() + Duration::from_secs(60);
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                other => {
                    let _ = child.kill();
                    let _ = child.wait();
                    panic!("snapshot writer did not exit: {other:?}");
                }
            }
        };
        assert_eq!(status.code(), Some(33));
        assert!(list_backups_in(&backups).is_empty());
        assert!(crate::migration_supervisor::list_recovery_candidates(&dir).is_empty());
        assert_eq!(
            std::fs::read_dir(&scratch)
                .expect("temporary files")
                .count(),
            0
        );
        let mut named = 0;
        for folder in [&backups, &backups.join("migrations")] {
            for entry in std::fs::read_dir(folder).expect("scratch images") {
                let entry = entry.expect("entry");
                if entry.file_type().expect("file type").is_file() {
                    named += 1;
                    assert_snapshot_body_bytes(&entry.path(), false);
                }
            }
        }
        assert_eq!(named, 3);
        assert_snapshot_body_bytes(&dir.join("grimodex.db"), true);
        std::fs::remove_dir_all(dir).expect("clean process-exit fixture");
    }

    #[test]
    fn unreadable_checkpoint_copies_keep_replies_and_allow_session_writes() -> anyhow::Result<()> {
        use crate::chat_typed_writes::{delete_session, DeleteSessionRequest};
        use crate::mastra_memory::{
            message_write_with_owner, MemoryMessageInput, MessageWriteCommand,
        };
        use serde_json::json;

        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let live = dir.join("live.db");
        let db = seed_snapshot_contents(&live);
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"UPDATE agent_runs SET checkpoint='{}' WHERE run_id='mastra-active';
                   INSERT INTO chat_messages(id,session_id,role,content) VALUES
                     ('prior','mastra-active','assistant','earlier'),
                     ('request','mastra-active','user','keep'),
                     ('other','s','assistant','elsewhere'),
                     ('done','mastra-finished','assistant','completed');
                   INSERT INTO mastra_message_parts(message_id,parts_json) VALUES
                     ('prior','{"parts":[{"type":"text","text":"earlier"}],"reasoning":"priorthought","toolInvocations":[{"args":{"k":"input"},"result":"sha256:abc"}]}'),
                     ('request','{"parts":null}'),
                     ('other','{"parts":null}'),
                     ('done','{"parts":[],"reasoning":"separate"}');
                   PRAGMA ignore_check_constraints=ON;
                   INSERT INTO chat_messages(id,session_id,role,content) VALUES
                     ('bad-json','mastra-active','assistant','malformed'),
                     ('bad-object','mastra-active','assistant','malformed'),
                     ('bad-array','mastra-active','assistant','malformed'),
                     ('bad-surrogate','mastra-active','assistant','malformed'),
                     ('bad-blob','mastra-active','assistant','malformed');
                   INSERT INTO mastra_message_parts(message_id,parts_json) VALUES
                     ('bad-json','{'), ('bad-object','[]'), ('bad-array','{"parts":false}'),
                     ('bad-surrogate','{"parts":[{"type":"reasoning","reasoning":"\ud800"}]}'),
                     ('bad-blob',CAST('{"parts":[]}' AS BLOB));
                   PRAGMA ignore_check_constraints=OFF;"#,
            )?;
            Ok(())
        })?;
        let backup = dir.join("backup.db");
        db.backup_to(&backup)?;
        drop(db);
        let staged = dir.join("staged.db");
        std::fs::copy(&live, &staged)?;
        crate::agent_runs::scrub_snapshot_copy(&staged)?;
        for path in [backup, staged] {
            let copy = Database::new(&path)?;
            copy.with_conn(|conn| {
                assert!(!conn.prepare("PRAGMA foreign_key_check")?.exists([])?);
                assert!(!conn.prepare(
                    "SELECT 1 FROM chat_messages WHERE content='malformed'
                     UNION ALL SELECT 1 FROM mastra_message_parts WHERE message_id LIKE 'bad-%'
                         OR parts_json LIKE '%snapshotthought%' OR parts_json LIKE '%priorthought%'",
                )?.exists([])?);
                let saved = |id: &str| {
                    conn.query_row(
                        "SELECT content,parts_json FROM chat_messages m
                         JOIN mastra_message_parts p ON p.message_id=m.id WHERE m.id=?1",
                        [id],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                    )
                };
                assert_eq!(saved("active-reply")?.0, "snapshotreply");
                let (text, parts) = saved("prior")?;
                assert_eq!(text, "earlier");
                assert_eq!(
                    serde_json::from_str::<serde_json::Value>(&parts)?,
                    json!({"parts":[{"type":"text","text":"earlier"}],
                           "toolInvocations":[{"args":{"k":"input"},"result":"sha256:abc"}]})
                );
                assert_eq!(saved("request")?.1, r#"{"parts":null}"#);
                assert_eq!(saved("other")?.1, r#"{"parts":null}"#);
                assert_eq!(saved("done")?.1, r#"{"parts":[],"reasoning":"separate"}"#);
                Ok(())
            })?;
            copy.rebuild_fts_if_stale()?;
            crate::agent_runs::discard_run(&copy, "mastra-active", "owner", 1)?;
            crate::mastra_memory::tests::start_memory_run(&copy, "p", "mastra-active", "next");
            message_write_with_owner(
                &copy,
                MessageWriteCommand::Save {
                    run_id: Some("next".into()),
                    turn_id: Some("turn".into()),
                    messages: vec![MemoryMessageInput {
                        id: "next".into(),
                        thread_id: "mastra-active".into(),
                        role: "user".into(),
                        created_at: "2026-11-02T00:00:00Z".into(),
                        content: json!({"format":2,"parts":[{"type":"text","text":"next"}]}),
                        is_injected: false,
                        previously_stored: false,
                        observation_cycles: Default::default(),
                        expected_seed_digest: None,
                    }],
                },
                Some("owner"),
            )?;
            assert!(copy
                .lock()?
                .prepare("SELECT 1 FROM chat_messages WHERE id='next'")?
                .exists([])?);
            let result = delete_session(
                &copy,
                DeleteSessionRequest {
                    project_id: "p".into(),
                    session_id: "mastra-active".into(),
                },
            )?;
            assert_eq!(result.deleted, 1);
        }
        let source = rusqlite::Connection::open(&live)?;
        assert_eq!(
            source.query_row(
                "SELECT count(*) FROM mastra_message_parts WHERE message_id LIKE 'bad-%'
                    OR parts_json LIKE '%snapshotthought%' OR parts_json LIKE '%priorthought%'",
                [],
                |r| r.get::<_, i64>(0),
            )?,
            7
        );
        drop(source);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn agent_runs_pre_restore_safety_scrubs_copy() {
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let live = dir.join("grimodex.db");
        drop(seed_snapshot_contents(&live));
        let artifact = create_persistent_live_safety_artifact(&dir, &live).expect("safety copy");
        let LiveSafetyArtifact::LogicalDb { path } = artifact else {
            panic!("expected logical safety copy");
        };
        assert_scrubbed_snapshot(&path);
        assert_snapshot_body_bytes(&live, true);
        std::fs::remove_dir_all(dir).expect("clean safety fixture");
    }

    #[test]
    fn snapshot_scrub_busy_source_does_not_publish_raw_files() {
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let live = dir.join("grimodex.db");
        drop(seed_snapshot_contents(&live));
        let writer = rusqlite::Connection::open(&live).expect("lock test source");
        writer
            .execute_batch("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE")
            .expect("exclude other connections");
        assert!(create_persistent_live_safety_artifact(&dir, &live).is_err());
        assert_eq!(
            std::fs::read_dir(dir.join("backups"))
                .expect("backups")
                .count(),
            0
        );
        writer.execute_batch("ROLLBACK").expect("release live");
        drop(writer);
        assert_snapshot_body_bytes(&live, true);
        std::fs::remove_dir_all(dir).expect("clean busy source");
    }

    #[test]
    fn snapshot_scrub_does_not_copy_raw_on_output_validation_error() {
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let live = dir.join("grimodex.db");
        rusqlite::Connection::open(&live)
            .expect("older workspace")
            .execute_batch(
                "CREATE TABLE older_settings(value TEXT CHECK(value != 'retired'));
             PRAGMA ignore_check_constraints=ON;
             INSERT INTO older_settings VALUES ('retired');",
            )
            .expect("historical setting");
        // The source is readable and a logical copy can be made. Its CHECK
        // violation is reported by the verifier after writing the clean copy.
        assert!(!source_corruption_confirmed(&live));
        let error = create_persistent_live_safety_artifact(&dir, &live)
            .err()
            .expect("reject the logical copy without creating a forensic bundle");
        assert!(
            error
                .to_string()
                .contains("CHECK constraint failed in older_settings"),
            "{error}"
        );
        assert_eq!(
            std::fs::read_dir(dir.join("backups"))
                .expect("backups")
                .count(),
            0
        );
        let value: String = rusqlite::Connection::open(&live)
            .expect("reopen original")
            .query_row("SELECT value FROM older_settings", [], |row| row.get(0))
            .expect("user setting");
        assert_eq!(value, "retired");
        std::fs::remove_dir_all(dir).expect("clean legacy workspace");
    }

    #[test]
    fn snapshot_scrub_refuses_a_read_only_output_handle() {
        // SQLite successfully opens this read-only B-tree even when the caller
        // requested read-write flags. The URI avoids OS permission differences.
        let error = verify_sqlite_with_flags(
            Path::new("file::memory:?mode=ro"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_URI,
        )
        .expect_err("a read-only B-tree cannot verify the private output's CHECK constraints");
        assert!(error.to_string().contains("RESTORE_SAFETY_COPY_READ_ONLY"));
    }

    #[test]
    fn snapshot_scrub_preserves_forensic_evidence_for_confirmed_source_corruption() {
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let live = dir.join("grimodex.db");
        let damaged = b"damaged SQLite source";
        std::fs::write(&live, damaged).expect("write corrupt fixture");
        let LiveSafetyArtifact::ForensicBundle { dir: bundle } =
            create_persistent_live_safety_artifact(&dir, &live).expect("capture forensic evidence")
        else {
            panic!("expected a forensic bundle")
        };
        assert_eq!(
            std::fs::read(bundle.join("grimodex.db")).expect("retained original bytes"),
            damaged
        );
        assert!(crate::migration_supervisor::list_recovery_candidates(&dir).is_empty());
        std::fs::remove_dir_all(dir).expect("clean corrupt source");
    }

    #[test]
    fn snapshot_scrub_confirms_btree_damage_when_page_copy_succeeds() {
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let live = dir.join("grimodex.db");
        let source = rusqlite::Connection::open(&live).expect("create source");
        source
            .execute_batch("CREATE TABLE content(body TEXT); INSERT INTO content VALUES ('work')")
            .expect("write content");
        let offset: i64 = source.query_row(
            "SELECT (rootpage - 1) * page_size FROM sqlite_schema, pragma_page_size WHERE name='content'",
            [], |row| row.get(0),
        ).expect("offset of content B-tree page");
        drop(source);
        let mut bytes = std::fs::read(&live).expect("source pages");
        // An invalid page type leaves the schema and SQLite header readable.
        bytes[usize::try_from(offset).expect("valid table page offset")] = 0xff;
        std::fs::write(&live, &bytes).expect("damage table page");

        drop(capture_live_snapshot(&live).expect("page-level backup still succeeds"));
        let LiveSafetyArtifact::ForensicBundle { dir: bundle } =
            create_persistent_live_safety_artifact(&dir, &live).expect("retain damaged B-tree")
        else {
            panic!("expected original damaged source");
        };
        assert_eq!(
            std::fs::read(bundle.join("grimodex.db")).expect("bundle"),
            bytes
        );
        std::fs::remove_dir_all(dir).expect("clean damaged B-tree");
    }

    #[test]
    fn agent_runs_pre_restore_safety_removes_copy_on_scrub_failure() {
        let dir = crate::agent_runs_schema_tests::temp_workspace();
        let live = dir.join("grimodex.db");
        let db = seed_snapshot_contents(&live);
        db.with_conn(|conn| Ok(conn.execute_batch("DROP TABLE agent_run_interactions")?))
            .expect("break scrub schema");
        drop(db);

        let Err(error) = create_persistent_live_safety_artifact(&dir, &live) else {
            panic!("scrub must fail");
        };
        assert!(
            error
                .to_string()
                .contains("AGENT_RUN_SNAPSHOT_SCRUB_FAILED"),
            "{error}"
        );
        assert!(live.is_file());
        assert_eq!(
            std::fs::read_dir(dir.join("backups"))
                .expect("list safety copies")
                .count(),
            0
        );
        std::fs::remove_dir_all(dir).expect("clean safety fixture");
    }

    #[test]
    fn agent_runs_restore_scrubs_installed_image() {
        let (dir, state) = fixture("agent-runs");
        let staged = dir.join("candidate.db");
        drop(seed_snapshot_contents(&staged));
        assert_snapshot_body_bytes(&staged, true);

        let live = dir.join("grimodex.db");
        install_staged_workspace_db(
            &state,
            &dir,
            &staged,
            InstallStagedOptions::normal_restore(|| assert_scrubbed_snapshot(&live)),
        )
        .expect("install unsanitized candidate");
        assert_scrubbed_snapshot(&live);
        drop(state);
        std::fs::remove_dir_all(dir).expect("clean restore fixture");
    }

    fn set_marker(state: &WorkspaceState, value: &str) {
        with_db_state(state, |db| {
            db.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('restore-test', ?)",
                &[serde_json::Value::String(value.to_string())],
                "run",
            )?;
            Ok(())
        })
        .expect("set marker");
    }

    fn marker(state: &WorkspaceState) -> String {
        with_db_state(state, |db| {
            let rows = db.execute(
                "SELECT value FROM app_settings WHERE key = 'restore-test'",
                &[],
                "get",
            )?;
            Ok(rows[0]["value"].as_str().unwrap_or_default().to_string())
        })
        .expect("read marker")
    }

    fn assert_no_internal_restore_files(dir: &Path) {
        let leftovers: Vec<String> = std::fs::read_dir(dir)
            .expect("read workspace")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".restore-") || name.contains(".rollback-"))
            .collect();
        assert!(leftovers.is_empty(), "restore leftovers: {leftovers:?}");
    }

    fn unpublished_workspace_state() -> WorkspaceState {
        WorkspaceState {
            inner: std::sync::Mutex::new(None),
            safe_mode: crate::recovery::SafeModeState::default(),
            switching: crate::WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: std::sync::Mutex::new(Default::default()),
        }
    }

    fn seed_markerless_live_schema(path: &Path, schema_version: i32) {
        let conn = rusqlite::Connection::open(path).expect("open markerless live database");
        conn.pragma_update(None, "user_version", schema_version)
            .expect("stamp markerless live schema version");
    }

    #[test]
    fn safe_mode_marker_read_accepts_known_pre_table_schema_versions() {
        for schema_version in [
            0,
            Database::SCHEMA_DATA_MIGRATIONS_INTRODUCED_SCHEMA_VERSION - 1,
        ] {
            let dir = std::env::temp_dir().join(format!(
                "grimodex-c2zc-pre-table-live-{schema_version}-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&dir).expect("create pre-table workspace");
            let db_path = dir.join("grimodex.db");
            seed_markerless_live_schema(&db_path, schema_version);

            let marker =
                read_live_c2zc_marker_for_restore(&unpublished_workspace_state(), &db_path)
                    .expect("known pre-table schema must be provably pre-cutover");
            assert_eq!(marker, None);

            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn safe_mode_marker_read_rejects_missing_table_outside_known_pre_table_range() {
        for schema_version in [
            -1,
            Database::SCHEMA_DATA_MIGRATIONS_INTRODUCED_SCHEMA_VERSION,
            grimodex_core::SCHEMA_VERSION,
            grimodex_core::SCHEMA_VERSION + 1,
        ] {
            let dir = std::env::temp_dir().join(format!(
                "grimodex-c2zc-missing-table-live-{schema_version}-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&dir).expect("create missing-table workspace");
            let db_path = dir.join("grimodex.db");
            seed_markerless_live_schema(&db_path, schema_version);

            let error = read_live_c2zc_marker_for_restore(&unpublished_workspace_state(), &db_path)
                .expect_err("missing marker table outside SCHEMA 0-22 must fail closed");
            assert!(
                error
                    .to_string()
                    .contains("NEX_C2ZC_RESTORE_LIVE_MARKER_READ_FAILED"),
                "unexpected error for schema {schema_version}: {error}"
            );

            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn list_backups_filters_and_serializes_supported_regular_files() {
        let dir =
            std::env::temp_dir().join(format!("grimodex-backup-list-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        std::fs::write(dir.join("grimodex-a.db"), b"db").expect("write db");
        std::fs::write(dir.join("grimodex-b.db.gz"), b"gzip").expect("write gz");
        std::fs::write(
            dir.join(format!(
                "grimodex-c2zc-restore-fixture--sha256-{}.backup.db",
                "a".repeat(64)
            )),
            b"content-addressed",
        )
        .expect("write content-addressed db");
        std::fs::write(
            dir.join("grimodex-c2zc-restore-fixture--sha256-ABC.backup.db"),
            b"malformed",
        )
        .expect("write malformed content-addressed db");
        std::fs::write(dir.join("grimodex-c.db.tmp"), b"tmp").expect("write tmp");
        std::fs::write(dir.join("other.db"), b"other").expect("write other");
        std::fs::create_dir(dir.join("grimodex-directory.db")).expect("mkdir candidate");

        let listed = list_backups_in(&dir);
        assert_eq!(listed.len(), 3);
        assert!(listed
            .iter()
            .any(|item| item.file_name == "grimodex-a.db" && item.format == "db"));
        assert!(listed
            .iter()
            .any(|item| item.file_name == "grimodex-b.db.gz" && item.format == "db.gz"));
        assert!(listed.iter().any(|item| {
            item.file_name
                == format!(
                    "grimodex-c2zc-restore-fixture--sha256-{}.backup.db",
                    "a".repeat(64)
                )
                && item.format == "db"
        }));
        for item in &listed {
            let json = serde_json::to_value(item).expect("serialize BackupInfo");
            assert!(json.get("fileName").is_some());
            assert!(json.get("sizeBytes").is_some());
            assert!(json.get("modifiedMs").is_some());
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn list_and_restore_reject_when_workspace_is_not_open() {
        let state = WorkspaceState {
            inner: std::sync::Mutex::new(None),
            safe_mode: crate::recovery::SafeModeState::default(),
            switching: crate::WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: std::sync::Mutex::new(Default::default()),
        };
        assert!(list_backups(&state)
            .expect_err("list without workspace")
            .to_string()
            .contains("No workspace is open"));
        assert!(restore_backup_core(&state, "grimodex-a.db", || {})
            .expect_err("restore without workspace")
            .to_string()
            .contains("No workspace is open"));
    }

    #[test]
    fn open_backup_source_rejects_traversal_and_unsupported_names() {
        let ws = Path::new("/tmp/ws-does-not-matter");
        for bad in [
            "",
            "../grimodex.db",
            "grimodex-../x.db",
            "sub/grimodex-x.db",
            "grimodex\\x.db",
            "evil.db",
            "grimodex-x.db.tmp",
            "grimodex-c2zc-restore-fixture--sha256-ABC.db",
            "grimodex-c2zc-restore-fixture--sha256-{}.backup.db.gz",
            "grimodex-c2zc-restore-fixture--sha256-{}.backup.db",
        ] {
            assert!(open_backup_source(ws, bad).is_err(), "accepts {bad:?}");
        }
    }

    #[test]
    fn malformed_content_addressed_materialization_is_rejected_and_cleaned() {
        let dir = std::env::temp_dir().join(format!(
            "grimodex-backup-restore-content-addressed-malformed-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create malformed digest fixture");
        let materialized = dir.join("materialized.db");
        std::fs::write(&materialized, b"malformed candidate").expect("write materialized db");
        let error = verify_materialized_backup_digest(
            "grimodex-c2zc-restore-fixture--sha256-ABC.backup.db",
            &materialized,
        )
        .expect_err("malformed content-addressed name must reject");
        assert!(
            error
                .to_string()
                .contains("C2ZC_RESTORE_SOURCE_DIGEST_INVALID"),
            "unexpected malformed name error: {error}"
        );
        assert!(
            !materialized.exists(),
            "rejected materialization must be cleaned"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn content_addressed_restore_accepts_matching_bytes_and_rejects_materialized_digest_corruption()
    {
        let (dir, state) = fixture("content-addressed");
        set_marker(&state, "before-restore");
        let legacy_path = dir.join("backups/grimodex-c2zc-source.db");
        backup_active(&state, &legacy_path);
        let digest = crate::migration_supervisor::digest_sha256_file(&legacy_path)
            .expect("digest fixture backup");
        let matching_name = format!("grimodex-c2zc-restore-fixture--sha256-{digest}.backup.db");
        let matching_path = dir.join("backups").join(&matching_name);
        std::fs::rename(&legacy_path, &matching_path).expect("publish digest-bound backup");
        set_marker(&state, "after-backup");

        restore_backup_core(&state, &matching_name, || {}).expect("matching digest restores");
        assert_eq!(marker(&state), "before-restore");
        assert_no_internal_restore_files(&dir);

        let mismatch_dir = std::env::temp_dir().join(format!(
            "grimodex-backup-restore-content-addressed-mismatch-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(mismatch_dir.join("backups")).expect("create mismatch fixture");
        let mismatch_db =
            Database::new(&mismatch_dir.join("grimodex.db")).expect("open mismatch fixture db");
        mismatch_db.migrate().expect("migrate mismatch fixture db");
        let mismatch_authority =
            WorkspaceAuthority::from_database_for_test(mismatch_db, mismatch_dir.clone())
                .expect("mismatch fixture authority");
        let mismatch_state = WorkspaceState {
            inner: std::sync::Mutex::new(Some(ActiveWorkspace::new(mismatch_authority))),
            safe_mode: crate::recovery::SafeModeState::default(),
            switching: crate::WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: std::sync::Mutex::new(Default::default()),
        };
        set_marker(&mismatch_state, "mismatch-live");
        let mismatch_source = mismatch_dir.join("backups/mismatch-source.db");
        backup_active(&mismatch_state, &mismatch_source);
        let mismatch_digest = crate::migration_supervisor::digest_sha256_file(&mismatch_source)
            .expect("digest mismatch fixture backup");
        let mismatch_name =
            format!("grimodex-c2zc-restore-fixture--sha256-{mismatch_digest}.backup.db");
        let mismatch_path = mismatch_dir.join("backups").join(&mismatch_name);
        std::fs::rename(&mismatch_source, &mismatch_path)
            .expect("publish digest-bound backup before materialized corruption");
        // A candidate with valid content-addressed naming but corrupted bytes
        // must fail before the native restore can replace the live DB.
        std::fs::write(&mismatch_path, b"corrupted-materialized-candidate")
            .expect("corrupt published digest-bound candidate bytes");
        let error = restore_backup_core(&mismatch_state, &mismatch_name, || {})
            .expect_err("mismatched digest must reject before live replacement");
        assert!(
            error
                .to_string()
                .contains("C2ZC_RESTORE_SOURCE_DIGEST_MISMATCH"),
            "unexpected mismatch error: {error}"
        );
        assert_eq!(marker(&mismatch_state), "mismatch-live");
        assert_no_internal_restore_files(&mismatch_dir);

        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(mismatch_dir);
    }

    #[test]
    fn plain_restore_reverts_live_state_runs_hook_and_keeps_safety_copy() {
        let (dir, state) = fixture("plain");
        set_marker(&state, "v1");
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));
        set_marker(&state, "v2");

        let hook_called = AtomicBool::new(false);
        restore_backup_core(&state, backup_name, || {
            hook_called.store(true, Ordering::SeqCst);
        })
        .expect("restore plain backup");

        assert_eq!(marker(&state), "v1");
        assert!(hook_called.load(Ordering::SeqCst));
        assert!(!state.switching.load(Ordering::SeqCst));
        assert!(list_backups(&state).expect("list safety copies").len() >= 2);
        assert!(!dir.join("grimodex.db.restore-tmp").exists());
        assert_no_internal_restore_files(&dir);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_copy_stamps_never_reuse_an_existing_name() {
        let dir = std::env::temp_dir().join(format!("restore-stamp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create directory");
        let time = 1_767_225_600_000; // 2026-01-01 00:00:00 UTC
        let path = |ms: i64, suffix: &str| {
            let stamp = restore_copy_stamp(time + ms).expect("stamp");
            dir.join(format!("{RESTORE_COPY_PREFIX}{stamp}{suffix}"))
        };
        std::fs::write(path(0, ".db"), b"db").expect("db");
        std::fs::write(path(1, ".db.gz"), b"gz").expect("gz");
        std::fs::create_dir(path(2, ".forensic")).expect("forensic");

        let (first, held) =
            reserve_restore_copy_stamp(&dir, RESTORE_COPY_PREFIX, time).expect("first");
        assert_eq!(first, "20260101-000000003");
        // 1 つ目を持つ間は、同じ日時を取れない。
        let (second, _) =
            reserve_restore_copy_stamp(&dir, RESTORE_COPY_PREFIX, time).expect("second");
        assert_eq!(second, "20260101-000000004");
        drop(held);

        // 目印は残らず、既にある物は変わらない。
        assert_eq!(std::fs::read_dir(&dir).expect("read").count(), 3);
        assert_eq!(std::fs::read(path(0, ".db")).expect("db"), b"db");
        assert_eq!(std::fs::read(path(1, ".db.gz")).expect("gz"), b"gz");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_refuses_while_another_connection_uses_the_live_database() {
        let (dir, state) = fixture("in-use");
        set_marker(&state, "v1");
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));
        set_marker(&state, "v2");
        let other = rusqlite::Connection::open(dir.join("grimodex.db")).expect("open other");
        let _: i64 = other
            .query_row("SELECT count(*) FROM app_settings", [], |row| row.get(0))
            .expect("attach the other connection");

        let error = restore_backup_core(&state, backup_name, || {
            panic!("a refused restore must not publish")
        })
        .expect_err("restore must be refused");

        assert!(
            error.to_string().contains("WORKSPACE_DATABASE_IN_USE"),
            "{error}"
        );
        assert_eq!(marker(&state), "v2");
        assert!(!state.switching.load(Ordering::SeqCst));
        // Refused before the mandatory safety copy was made, and the gzip copy
        // of this attempt does not count as one made by a restore.
        let safety: Vec<_> = std::fs::read_dir(dir.join("backups"))
            .expect("read backups")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(RESTORE_COPY_PREFIX))
            .collect();
        assert!(safety.is_empty(), "{safety:?}");
        assert_no_internal_restore_files(&dir);
        // The other connection still works on the same database as the app.
        other
            .execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('restore-test', 'v3')",
                [],
            )
            .expect("write from the other connection");
        assert_eq!(marker(&state), "v3");

        drop(other);
        restore_backup_core(&state, backup_name, || {}).expect("restore after it closed");
        assert_eq!(marker(&state), "v1");

        let _ = std::fs::remove_dir_all(dir);
    }

    fn live_lineage(state: &WorkspaceState) -> String {
        with_db_state(state, |db| {
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT id FROM grimodex_db_lineage WHERE singleton = 1",
                    [],
                    |row| row.get::<_, String>(0),
                )?)
            })
        })
        .expect("read live lineage")
    }

    /// DR-DBC-3: a restored image is a different database file, and the commit
    /// sequence can come back to a value it held before, so the lineage must
    /// change on every restore — including a second restore of the same backup.
    #[test]
    fn restore_rotates_lineage_even_for_the_same_backup_twice() {
        let (dir, state) = fixture("restore-lineage");
        let backup_name = "grimodex-20200101-000000.db";
        let backup_path = dir.join("backups").join(backup_name);
        backup_active(&state, &backup_path);
        let backup_lineage = live_lineage(&state);

        restore_backup_core(&state, backup_name, || {}).expect("first restore");
        let first = live_lineage(&state);
        restore_backup_core(&state, backup_name, || {}).expect("second restore");
        let second = live_lineage(&state);

        for id in [&first, &second] {
            assert_eq!(id.len(), 32);
            assert!(id.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
        assert_ne!(
            first, backup_lineage,
            "restore must not keep the backup lineage"
        );
        assert_ne!(second, backup_lineage);
        assert_ne!(first, second, "the same backup restored twice must differ");

        // The backup file itself is not rewritten.
        let on_disk: String = rusqlite::Connection::open_with_flags(
            &backup_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("open backup")
        .query_row(
            "SELECT id FROM grimodex_db_lineage WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .expect("backup lineage");
        assert_eq!(on_disk, backup_lineage);

        let _ = std::fs::remove_dir_all(dir);
    }

    fn live_clock_seq(state: &WorkspaceState) -> i64 {
        with_db_state(state, |db| {
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT seq FROM grimodex_write_clock WHERE name = '*'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
        })
        .expect("read live clock")
    }

    /// DR-DBC-3: a restore reads the user's own backup, so the clock sequence is
    /// kept (only the lineage is rotated); the Web Editor import, which reads an
    /// untrusted image, resets it instead.
    #[test]
    fn restore_keeps_the_backup_clock_sequence() {
        let (dir, state) = fixture("restore-clock-seq");
        set_marker(&state, "v1");
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));
        let backup_seq = live_clock_seq(&state);
        assert!(backup_seq > 0, "the fixture must have advanced the clock");
        set_marker(&state, "v2");
        set_marker(&state, "v3");
        assert!(live_clock_seq(&state) > backup_seq);

        restore_backup_core(&state, backup_name, || {}).expect("restore");
        let restored = live_clock_seq(&state);
        assert!(
            restored >= backup_seq,
            "restored seq {restored} must keep the backup's {backup_seq}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// DR-DBC-1: the background WAL checkpointer owns a second SQLite
    /// connection to the live file. Restore must have closed it before the live
    /// seal and the atomic replace, and the restored authority gets its own.
    #[test]
    fn restore_closes_the_background_checkpointer_before_replacing_the_live_file() {
        let (dir, state) = fixture("bg-checkpoint-restore");
        set_marker(&state, "v1");
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));
        set_marker(&state, "v2");

        let old_probe = with_db_state(&state, |db| Ok(db.background_checkpoint_probe()))
            .expect("probe")
            .expect("published authority runs a background checkpointer");
        assert!(!old_probe.thread_exited());

        // A rejected restore (no such backup) must leave the authority, and its
        // checkpointer, untouched.
        restore_backup_core(&state, "grimodex-19990101-000000.db", || {})
            .expect_err("missing backup must be rejected before detaching");
        assert!(!old_probe.thread_exited());

        restore_backup_core(&state, backup_name, || {}).expect("restore plain backup");
        assert!(
            old_probe.thread_exited(),
            "the previous checkpointer must be closed by the time restore returns"
        );
        assert_eq!(marker(&state), "v1");
        let new_threshold = with_db_state(&state, |db| Ok(db.background_checkpoint_threshold()))
            .expect("threshold");
        assert_eq!(
            new_threshold,
            Some(crate::background_checkpoint::WAL_CHECKPOINT_PAGES)
        );
        let new_probe = with_db_state(&state, |db| Ok(db.background_checkpoint_probe()))
            .expect("probe")
            .expect("restored authority runs its own background checkpointer");
        assert!(!new_probe.thread_exited());

        drop(state);
        assert!(new_probe.thread_exited());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// DR-DBC-1: restore must not go on without evidence that the background
    /// checkpointer's connection is gone. When it does not stop in time, restore
    /// aborts before touching the live database and puts the authority back.
    #[test]
    fn restore_aborts_and_keeps_the_authority_when_the_background_checkpointer_does_not_stop() {
        let (dir, state) = fixture("bg-checkpoint-restore-timeout");
        set_marker(&state, "v1");
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));
        set_marker(&state, "v2");

        let probe = with_db_state(&state, |db| Ok(db.background_checkpoint_probe()))
            .expect("probe")
            .expect("background checkpointer");
        probe.set_stall(true);
        probe.set_stop_wait(std::time::Duration::from_millis(150));
        probe.request_run();
        assert!(probe.wait_running(std::time::Duration::from_secs(20)));

        let error = restore_backup_core(&state, backup_name, || {})
            .expect_err("restore must abort without termination evidence");
        assert!(error
            .to_string()
            .contains("RESTORE_BACKGROUND_CHECKPOINT_STOP_TIMEOUT"));
        assert!(!probe.thread_exited());
        assert!(!state.switching.load(Ordering::SeqCst));
        // live は未変更で、元の authority がそのまま使える。
        assert_eq!(marker(&state), "v2");
        assert_no_internal_restore_files(&dir);

        // 背景が止まれば、同じ restore が通る。
        probe.set_stall(false);
        probe.set_stop_wait(std::time::Duration::from_secs(10));
        restore_backup_core(&state, backup_name, || {}).expect("restore after the thread ended");
        assert!(probe.thread_exited());
        assert_eq!(marker(&state), "v1");

        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "test-failpoints")]
    #[test]
    fn finalize_marker_failpoint_keeps_restored_authority_and_runs_hook_once() {
        let (dir, state) = fixture("finalize-marker-failpoint");
        set_marker(&state, "before-restore");
        let staged = dir.join("staged-fail-finalize.db");
        backup_active(&state, &staged);
        set_marker(&state, "live-after-backup");

        let hook_calls = AtomicUsize::new(0);
        let error = install_staged_workspace_db(
            &state,
            &dir,
            &staged,
            InstallStagedOptions::normal_restore_with_failpoint(
                || {
                    hook_calls.fetch_add(1, Ordering::SeqCst);
                },
                RestoreFailpoint::FailFinalizeMarker,
            ),
        )
        .expect_err("finalize marker failpoint must report an error");
        assert!(
            error.to_string().contains("restore.fail_finalize_marker"),
            "unexpected error: {error}"
        );
        assert_eq!(hook_calls.load(Ordering::SeqCst), 1);
        assert_eq!(marker(&state), "before-restore");
        assert!(
            state.inner.lock().expect("workspace state lock").is_some(),
            "published restored authority must remain live"
        );
        assert!(
            !state.switching.load(Ordering::SeqCst),
            "switching guard must be released after failpoint"
        );
        let session = read_incomplete_restore_session(&dir)
            .expect("read restore session marker")
            .expect("restore session marker remains for recovery");
        assert_eq!(session.phase, "epoch-minted");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_waits_for_detached_workspace_maintenance_before_detaching_live_db() {
        let (dir, state) = fixture("maintenance-barrier");
        set_marker(&state, "before-backup");
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));
        set_marker(&state, "live-after-backup");

        // Hold the private production worker at a deterministic start gate with
        // its real path claim and detached SQLite connection alive.
        with_db_state(&state, |db| {
            db.execute(
                "INSERT OR REPLACE INTO app_settings (key, value)
                 VALUES ('data.autoBackup', 'false')",
                &[],
                "run",
            )?;
            Ok(())
        })
        .expect("disable fixture auto backup");
        let (maintenance_started_tx, maintenance_started_rx) = std::sync::mpsc::channel();
        let (release_maintenance_tx, release_maintenance_rx) = std::sync::mpsc::channel();
        let maintenance = spawn_workspace_maintenance_worker(
            &dir,
            &dir.join("global-settings.json"),
            move || {
                let _ = maintenance_started_tx.send(());
                let _ = release_maintenance_rx.recv();
            },
        )
        .expect("spawn production maintenance worker")
        .expect("maintenance claim");
        maintenance_started_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("maintenance owns detached connection");

        let state = Arc::new(state);
        let restore_state = Arc::clone(&state);
        let restore_dir = dir.clone();
        let hook_ran_under_claim = Arc::new(AtomicBool::new(false));
        let hook_flag = Arc::clone(&hook_ran_under_claim);
        let restore = std::thread::spawn(move || {
            restore_backup_core(&restore_state, backup_name, || {
                assert!(
                    try_claim_workspace_maintenance(&restore_dir).is_none(),
                    "restore must retain its exclusive claim through reopen"
                );
                hook_flag.store(true, Ordering::SeqCst);
            })
        });

        // Full-crate tests run many migration-heavy fixtures in parallel, so
        // allow preflight to reach the deterministic registry wait without a
        // one-second scheduling assumption.
        let wait_deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < wait_deadline {
            if workspace_maintenance_exclusive_waiters(&dir) == 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(workspace_maintenance_exclusive_waiters(&dir), 1);
        assert!(!restore.is_finished(), "restore must wait for maintenance");
        assert!(
            !state.switching.load(Ordering::SeqCst),
            "restore must not detach the live DB while maintenance owns it"
        );
        assert_eq!(marker(&state), "live-after-backup");

        release_maintenance_tx
            .send(())
            .expect("release production maintenance worker");
        maintenance.join().expect("maintenance worker");
        restore
            .join()
            .expect("restore thread")
            .expect("restore after maintenance");

        assert!(hook_ran_under_claim.load(Ordering::SeqCst));
        assert_eq!(marker(&state), "before-backup");
        let post_restore_claim =
            try_claim_workspace_maintenance(&dir).expect("claim released after restore");
        drop(post_restore_claim);
        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn gzip_restore_reverts_live_state() {
        let (dir, state) = fixture("gzip");
        set_marker(&state, "v1");
        let backup_name = "grimodex-20200101-000000.db.gz";
        backup_active(&state, &dir.join("backups").join(backup_name));
        set_marker(&state, "v2");

        restore_backup_core(&state, backup_name, || {}).expect("restore gzip backup");

        assert_eq!(marker(&state), "v1");
        assert!(!dir.join("grimodex.db.restore-tmp").exists());
        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn normal_restore_rejects_pre_cutover_backup_over_live_generic_authority() {
        let (dir, state) = fixture("c2zc-authority-downgrade");
        let backup_name = "grimodex-20200101-000000.db";
        set_marker(&state, "before-cutover-backup");
        backup_active(&state, &dir.join("backups").join(backup_name));

        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                Database::record_c2zc_cutover_marker(conn, "2026-08-25T00:00:00.000Z")
            })
        })
        .expect("activate live Generic authority");
        set_marker(&state, "live-generic-authority");

        let error = restore_backup_core(&state, backup_name, || {})
            .expect_err("pre-cutover backup must not downgrade live authority");
        assert!(
            error
                .to_string()
                .contains("NEX_C2ZC_RESTORE_AUTHORITY_DOWNGRADE_REJECTED"),
            "unexpected restore error: {error}"
        );
        assert_eq!(marker(&state), "live-generic-authority");
        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                assert_eq!(
                    Database::read_c2zc_cutover_marker(conn)?,
                    Some(Database::C2_ZC_CUTOVER_CONTRACT_VERSION)
                );
                Ok::<_, anyhow::Error>(())
            })
        })
        .expect("live marker remains published");
        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn safe_mode_restore_rejects_pre_cutover_backup_over_live_generic_authority() {
        let (dir, state) = fixture("c2zc-authority-downgrade-safe-mode");
        let staged_before_cutover = dir.join("backups/grimodex-before-cutover.db");
        backup_active(&state, &staged_before_cutover);

        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                Database::record_c2zc_cutover_marker(conn, "2026-08-25T00:00:00.000Z")
            })
        })
        .expect("activate live Generic authority");

        // Safe Mode deliberately has no published database authority.  Drop
        // the old handle first so the restore check must inspect the
        // quiescent live image rather than relying on the normal-mode path.
        state.inner.lock().expect("workspace state lock").take();
        let lease = workspace_lease::acquire_exclusive_for_migration(&dir)
            .expect("Safe Mode exclusive lease");

        let error = install_staged_workspace_db(
            &state,
            &dir,
            &staged_before_cutover,
            InstallStagedOptions::safe_mode(lease),
        )
        .expect_err("Safe Mode must not downgrade live Generic authority");
        assert!(
            error
                .to_string()
                .contains("NEX_C2ZC_RESTORE_AUTHORITY_DOWNGRADE_REJECTED"),
            "unexpected restore error: {error}"
        );

        let live = Database::new(&dir.join("grimodex.db")).expect("reopen live database");
        live.with_conn(|conn| {
            assert_eq!(
                Database::read_c2zc_cutover_marker(conn)?,
                Some(Database::C2_ZC_CUTOVER_CONTRACT_VERSION)
            );
            Ok::<_, anyhow::Error>(())
        })
        .expect("live Generic marker remains on disk");
        drop(live);
        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn normal_restore_mints_staged_epoch_and_same_image_retry_is_exactly_once() {
        let (dir, state) = fixture("restore-epoch-staged");
        with_db_state(&state, |db| {
            db.execute(
                "INSERT INTO projects (id, title) VALUES ('restore-project', 'Restore project')",
                &[],
                "seed restore project",
            )?;
            db.execute(
                "INSERT INTO narrative_semantic_epochs
                    (id, project_id, epoch_number, reason, created_at)
                 VALUES ('restore-project-initial', 'restore-project', 0, 'initial',
                         '2026-08-23T00:00:00.000Z')",
                &[],
                "seed restore epoch",
            )?;
            Ok(())
        })
        .expect("seed project and initial epoch");
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));
        set_marker(&state, "live-after-backup");

        restore_backup_core(&state, backup_name, || {}).expect("first normal restore");
        let first = with_db_state(&state, |db| {
            let rows = db.execute(
                "SELECT COUNT(*) AS total,
                        SUM(CASE WHEN reason = 'restore' THEN 1 ELSE 0 END) AS restores,
                        MAX(triggered_by_change_event_uid) AS identity,
                        MAX(CASE WHEN reason = 'restore' THEN id END) AS epoch_id
                   FROM narrative_semantic_epochs
                  WHERE project_id = 'restore-project'",
                &[],
                "read restore epochs",
            )?;
            Ok((
                rows[0]["total"].as_i64().unwrap_or_default(),
                rows[0]["restores"].as_i64().unwrap_or_default(),
                rows[0]["identity"].as_str().unwrap_or_default().to_string(),
                rows[0]["epoch_id"].as_str().unwrap_or_default().to_string(),
            ))
        })
        .expect("read first staged restore epoch");
        assert_eq!(first.0, 2);
        assert_eq!(first.1, 1);
        assert!(first.2.starts_with("restore-image-sha256:"));
        let first_epoch_id = uuid::Uuid::parse_str(&first.3).expect("restore epoch id is UUID");
        assert_eq!(first_epoch_id.as_bytes()[6] >> 4, 5);
        assert_eq!(first_epoch_id.as_bytes()[8] & 0xc0, 0x80);
        let first_rebuild_work = canonical_work_key_for_epoch(
            "restore-project",
            AutomaticRunKind::RebuildDerived,
            REBUILD_DERIVED_WORK_KEY,
            Some(&first.3),
        )
        .expect("canonical rebuild work coordinate");
        let first_verify_work = canonical_work_key_for_epoch(
            "restore-project",
            AutomaticRunKind::Verify,
            &format!("{VERIFY_WORK_KEY_PREFIX}{}", first.3),
            Some(&first.3),
        )
        .expect("canonical verify work coordinate");

        restore_backup_core(&state, backup_name, || {}).expect("retry same normal restore");
        let second = with_db_state(&state, |db| {
            let rows = db.execute(
                "SELECT COUNT(*) AS total,
                        SUM(CASE WHEN reason = 'restore' THEN 1 ELSE 0 END) AS restores,
                        MAX(triggered_by_change_event_uid) AS identity,
                        MAX(CASE WHEN reason = 'restore' THEN id END) AS epoch_id
                   FROM narrative_semantic_epochs
                  WHERE project_id = 'restore-project'",
                &[],
                "read retried restore epochs",
            )?;
            Ok((
                rows[0]["total"].as_i64().unwrap_or_default(),
                rows[0]["restores"].as_i64().unwrap_or_default(),
                rows[0]["identity"].as_str().unwrap_or_default().to_string(),
                rows[0]["epoch_id"].as_str().unwrap_or_default().to_string(),
            ))
        })
        .expect("read retried staged restore epoch");
        assert_eq!(second, first);
        let second_rebuild_work = canonical_work_key_for_epoch(
            "restore-project",
            AutomaticRunKind::RebuildDerived,
            REBUILD_DERIVED_WORK_KEY,
            Some(&second.3),
        )
        .expect("retried canonical rebuild work coordinate");
        let second_verify_work = canonical_work_key_for_epoch(
            "restore-project",
            AutomaticRunKind::Verify,
            &format!("{VERIFY_WORK_KEY_PREFIX}{}", second.3),
            Some(&second.3),
        )
        .expect("retried canonical verify work coordinate");
        assert_eq!(second_rebuild_work, first_rebuild_work);
        assert_eq!(second_verify_work, first_verify_work);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "test-failpoints")]
    #[test]
    fn normal_restore_epoch_failpoints_never_leave_live_image_epochless() {
        let (dir, state) = fixture("restore-epoch-failpoints");
        with_db_state(&state, |db| {
            db.execute(
                "INSERT INTO projects (id, title) VALUES ('restore-failpoint-project', 'Restore')",
                &[],
                "seed restore project",
            )?;
            db.execute(
                "INSERT INTO narrative_semantic_epochs
                    (id, project_id, epoch_number, reason, created_at)
                 VALUES ('restore-failpoint-initial', 'restore-failpoint-project', 0,
                         'initial', '2026-08-23T00:00:00.000Z')",
                &[],
                "seed restore epoch",
            )?;
            Ok(())
        })
        .expect("seed project and initial epoch");

        let staged_before = dir.join("candidate-before.db");
        backup_active(&state, &staged_before);
        let before = install_staged_workspace_db(
            &state,
            &dir,
            &staged_before,
            InstallStagedOptions::normal_restore_with_failpoint(
                || {},
                RestoreFailpoint::BeforeRestoreEpochMint,
            ),
        )
        .expect_err("before-mint failpoint must abort before detaching live");
        assert!(before.to_string().contains("restore.before_epoch_mint"));
        let live_epoch_count = with_db_state(&state, |db| {
            let rows = db.execute(
                "SELECT COUNT(*) AS n FROM narrative_semantic_epochs
                  WHERE project_id = 'restore-failpoint-project'",
                &[],
                "count live epochs",
            )?;
            Ok(rows[0]["n"].as_i64().unwrap_or_default())
        })
        .expect("live authority remains available");
        assert_eq!(live_epoch_count, 1);
        let _ = std::fs::remove_file(staged_before);

        let staged_after = dir.join("candidate-after.db");
        backup_active(&state, &staged_after);
        let after = install_staged_workspace_db(
            &state,
            &dir,
            &staged_after,
            InstallStagedOptions::normal_restore_with_failpoint(
                || {},
                RestoreFailpoint::AfterRestoreEpochMint,
            ),
        )
        .expect_err("after-mint failpoint must abort before live replacement");
        assert!(
            after.to_string().contains("restore.after_epoch_mint"),
            "unexpected after-mint error: {after}"
        );
        let (live_count, staged_count) = with_db_state(&state, |db| {
            let live = db.execute(
                "SELECT COUNT(*) AS n FROM narrative_semantic_epochs
                  WHERE project_id = 'restore-failpoint-project'",
                &[],
                "count live epochs",
            )?;
            let staged = Database::new(&staged_after)?;
            let staged = staged.execute(
                "SELECT COUNT(*) AS n FROM narrative_semantic_epochs
                  WHERE project_id = 'restore-failpoint-project'",
                &[],
                "count staged epochs",
            )?;
            Ok((
                live[0]["n"].as_i64().unwrap_or_default(),
                staged[0]["n"].as_i64().unwrap_or_default(),
            ))
        })
        .expect("compare live and staged images");
        assert_eq!(live_count, 1, "live image was not replaced");
        assert_eq!(staged_count, 2, "staged image contains the restore Epoch");
        let _ = std::fs::remove_file(staged_after);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn legacy_dangling_staging_symlink_is_unlinked_without_escape() {
        use std::os::unix::fs::symlink;

        let (dir, state) = fixture("dangling-stage");
        set_marker(&state, "v1");
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));
        set_marker(&state, "v2");

        let escaped_target = dir.join("must-not-be-created.db");
        let legacy_stage = dir.join("grimodex.db.restore-tmp");
        symlink(&escaped_target, &legacy_stage).expect("create dangling legacy symlink");
        assert!(
            !legacy_stage.exists(),
            "Path::exists follows dangling links"
        );
        assert!(std::fs::symlink_metadata(&legacy_stage).is_ok());

        restore_backup_core(&state, backup_name, || {}).expect("safe restore");

        assert_eq!(marker(&state), "v1");
        assert!(!escaped_target.exists(), "must not follow staging symlink");
        assert!(std::fs::symlink_metadata(&legacy_stage).is_err());
        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sidecar_cleanup_failure_is_reported() {
        let dir = std::env::temp_dir().join(format!("grimodex-sidecar-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let db_path = dir.join("grimodex.db");
        std::fs::write(&db_path, b"db").expect("write db placeholder");
        std::fs::create_dir(sidecar(&db_path, "-wal")).expect("make undeletable-as-file WAL");

        assert!(remove_db_sidecars(&db_path).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn atomic_replace_failure_leaves_staged_file_without_copy_fallback() {
        let dir = std::env::temp_dir().join(format!("grimodex-atomic-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let staged = dir.join("staged.db");
        let destination = dir.join("grimodex.db");
        std::fs::write(&staged, b"new image").expect("write staged");
        std::fs::create_dir(&destination).expect("make destination non-file");

        let error = atomic_replace(&staged, &destination).expect_err("replace must fail");

        assert!(
            error.kind() == io::ErrorKind::IsADirectory
                || error.kind() == io::ErrorKind::PermissionDenied
                || error.kind() == io::ErrorKind::Other,
            "unexpected error kind: {error:?}"
        );
        assert_eq!(
            std::fs::read(&staged).expect("staged remains"),
            b"new image"
        );
        assert!(destination.is_dir());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn abort_after_detach_reopens_original_before_returning_ordinary_error() {
        let (dir, state) = fixture("abort-reactivate");
        set_marker(&state, "live");
        let old = state.inner.lock().expect("lock").take().expect("active");
        drop(old);

        let error = abort_after_detach(
            &state,
            &dir.join("grimodex.db"),
            &dir,
            anyhow::anyhow!("primary failure"),
        );

        assert!(!error.to_string().contains("RESTORE_SESSION_LOST:"));
        assert_eq!(marker(&state), "live");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn abort_after_detach_marks_session_lost_when_reopen_fails() {
        let (dir, state) = fixture("abort-lost");
        let old = state.inner.lock().expect("lock").take().expect("active");
        drop(old);
        std::fs::write(dir.join("grimodex.db"), b"not sqlite").expect("corrupt detached DB");

        let error = abort_after_detach(
            &state,
            &dir.join("grimodex.db"),
            &dir,
            anyhow::anyhow!("primary failure"),
        );

        assert!(error.to_string().contains("RESTORE_SESSION_LOST:"));
        assert!(error.to_string().contains("primary failure"));
        assert!(state.inner.lock().expect("lock").is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupt_backup_is_rejected_without_touching_live_database() {
        let (dir, state) = fixture("corrupt");
        set_marker(&state, "live");
        let backup_name = "grimodex-20200101-000000.db";
        std::fs::write(
            dir.join("backups").join(backup_name),
            b"not a sqlite database at all",
        )
        .expect("write corrupt candidate");

        let error =
            restore_backup_core(&state, backup_name, || {}).expect_err("corrupt backup must fail");
        assert!(
            error.to_string().contains("整合性")
                || error.to_string().contains("バックアップ")
                || error.to_string().contains("database")
        );
        assert_eq!(marker(&state), "live");
        assert!(!state.switching.load(Ordering::SeqCst));
        assert!(dir.join("grimodex.db").is_file());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_flushes_dirty_codex_fts_from_full_backup_before_publication() {
        use crate::codex_fts::{codex_fts_pending, flush_codex_fts_dirty};

        let (dir, state) = fixture("dirty-codex-fts");
        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                conn.execute_batch(
                    "UPDATE projects SET language = 'en' WHERE id = 'default-project';
                     INSERT INTO codex_entries(id, project_id, type, name, summary, created_at, updated_at)
                     VALUES ('c1', 'default-project', 'character', 'Synthetic', 'oldneedle', datetime('now'), datetime('now'));",
                )?;
                flush_codex_fts_dirty(conn)?;
                conn.execute("UPDATE codex_entries SET summary = 'freshneedle' WHERE id = 'c1'", [])?;
                assert!(codex_fts_pending(conn)?);
                Ok(())
            })
        }).unwrap();
        let backup_name = "grimodex-20200101-000000.db";
        capture_live_snapshot(&dir.join("grimodex.db"))
            .unwrap()
            .write_scrubbed(&dir.join("backups").join(backup_name))
            .unwrap();

        restore_backup_core(&state, backup_name, || {
            let conn = rusqlite::Connection::open_with_flags(
                dir.join("grimodex.db"),
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            ).unwrap();
            assert!(!codex_fts_pending(&conn).unwrap(), "published indexes must be current");
            for table in ["codex_fts", "codex_fts_en"] {
                let summary: String = conn.query_row(
                    &format!("SELECT summary FROM {table} WHERE {table} MATCH 'freshneedle' AND entry_id = 'c1'"),
                    [], |row| row.get(0),
                ).unwrap();
                assert_eq!(summary, "freshneedle");
            }
        }).expect("restore full backup");
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_rebuilds_fts_from_slim_backup() {
        let (dir, state) = fixture("fts");
        with_db_state(&state, |db| {
            db.execute(
                "INSERT INTO codex_entries (id, project_id, type, name, summary, tags_cache, created_at, updated_at) \
                 VALUES ('c1','default-project','character','セラフ','古代の守護者スロウン','[]', datetime('now'), datetime('now'))",
                &[],
                "run",
            )?;
            Ok(())
        })
        .expect("seed codex");
        let backup_name = "grimodex-20200101-000000.db.gz";
        backup_active(&state, &dir.join("backups").join(backup_name));
        with_db_state(&state, |db| {
            db.execute("DELETE FROM codex_entries WHERE id = 'c1'", &[], "run")?;
            Ok(())
        })
        .expect("remove source row");

        restore_backup_core(&state, backup_name, || {}).expect("restore slim backup");

        let (content_count, fts_count) = with_db_state(&state, |db| {
            let content = db.execute(
                "SELECT count(*) AS n FROM codex_entries WHERE id = 'c1'",
                &[],
                "get",
            )?;
            let fts = db.execute(
                "SELECT count(*) AS n FROM codex_fts WHERE codex_fts MATCH 'スロウン'",
                &[],
                "get",
            )?;
            Ok((
                content[0]["n"].as_i64().unwrap_or(-1),
                fts[0]["n"].as_i64().unwrap_or(-1),
            ))
        })
        .expect("query restored FTS");
        assert_eq!((content_count, fts_count), (1, 1));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn backup_preflight_keeps_event_date_origin_and_author_orders() {
        let (dir, state) = fixture("author-orders");
        let backup = dir.join("backups/grimodex-20200101-000000.db");
        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                conn.execute_batch(
                    "INSERT INTO projects (id, title) VALUES ('p', 'Project');
                     INSERT INTO events (id, project_id, start_time, start_granularity, precision, date_origin)
                     VALUES ('e', 'p', 8, 'day', 'unknown', 'app-provisional');
                     INSERT INTO narrative_author_orders
                        (order_id, project_id, before_kind, before_id, after_kind, after_id,
                         semantic_key, created_at)
                     VALUES ('pair', 'p', 'scene', 's', 'event', 'e', 'key', 'now');",
                )?;
                Ok(())
            })
        })
        .expect("seed event and order");
        backup_active(&state, &backup);
        with_db_state(&state, |db| {
            db.execute("DELETE FROM projects WHERE id = 'p'", &[], "run")
        })
        .expect("delete live project");
        preflight_candidate(&backup).expect("preflight copied database");
        let copy = rusqlite::Connection::open(&backup).expect("open candidate");
        assert!(copy
            .prepare(
                "SELECT 1 FROM events e JOIN narrative_author_orders o ON o.project_id = e.project_id
                 WHERE e.id = 'e' AND e.date_origin = 'app-provisional' AND e.start_time = 8
                   AND e.precision = 'unknown' AND e.start_granularity = 'day'
                   AND o.order_id = 'pair' AND o.before_id = 's' AND o.after_id = 'e'
                   AND o.semantic_key = 'key' AND o.saved_mark = 'undetermined'",
            )
            .unwrap()
            .exists([])
            .unwrap());
        drop(copy);
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn restore_rejects_incomplete_author_orders_or_context_before_live_replacement() {
        let (dir, state) = fixture("incomplete-storage");
        set_marker(&state, "live");
        let live = dir.join("grimodex.db");
        let version = || {
            with_db_state(&state, |db| {
                db.with_conn(|conn| {
                    Ok(conn.pragma_query_value(None, "user_version", |row| row.get::<_, i32>(0))?)
                })
            })
            .expect("live schema version")
        };
        for (name, damage) in [
            (
                "grimodex-20200101-000000.db",
                "ALTER TABLE narrative_author_orders DROP COLUMN row_version",
            ),
            (
                "grimodex-20200101-000001.db",
                "DROP TABLE narrative_author_orders;
                 ALTER TABLE events DROP COLUMN date_origin;
                 ALTER TABLE narrative_codex_context_texts DROP COLUMN field_digest;
                 PRAGMA user_version = 57",
            ),
        ] {
            let backup = dir.join("backups").join(name);
            backup_active(&state, &backup);
            rusqlite::Connection::open(&backup)
                .unwrap()
                .execute_batch(damage)
                .unwrap();
            let before = crate::migration_supervisor::digest_sha256_file(&live).unwrap();
            let before_version = version();
            let error = restore_backup_core(&state, name, || panic!("unexpected replacement"))
                .expect_err("preflight must refuse incomplete storage");
            assert!(
                error.to_string().contains("現在のアプリで開けません"),
                "{error}"
            );
            assert_eq!(
                crate::migration_supervisor::digest_sha256_file(&live).unwrap(),
                before
            );
            assert_eq!(version(), before_version);
            assert_eq!(marker(&state), "live");
            assert_no_internal_restore_files(&dir);
        }
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migration_incompatible_backup_is_rejected_before_live_replacement() {
        let (dir, state) = fixture("incompatible");
        set_marker(&state, "live");
        let source_path = dir.join("future.db");
        let source = Database::new(&source_path).expect("open source");
        source.migrate().expect("migrate source");
        source
            .with_conn(|conn| {
                conn.execute_batch(
                    "PRAGMA foreign_keys=OFF;
                     DROP TABLE projects;
                     CREATE TABLE projects (x INTEGER);",
                )?;
                Ok(())
            })
            .expect("make valid SQLite with incompatible schema");
        let backup_name = "grimodex-20200101-000000.db";
        source
            .backup_to(&dir.join("backups").join(backup_name))
            .expect("snapshot incompatible db");

        let hook_called = AtomicBool::new(false);
        let error = restore_backup_core(&state, backup_name, || {
            hook_called.store(true, Ordering::SeqCst);
        })
        .expect_err("preflight migration must reject candidate");

        assert!(
            error.to_string().contains("現在のアプリで開けません"),
            "unexpected error: {error}"
        );
        assert!(!hook_called.load(Ordering::SeqCst));
        assert!(state.inner.lock().expect("lock state").is_some());
        assert_eq!(marker(&state), "live");
        assert!(!state.switching.load(Ordering::SeqCst));
        assert_no_internal_restore_files(&dir);

        drop(source);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_of_schema_35_pre_a1_backup_backfills_existing_scenes_as_legacy_absent() {
        let (dir, state) = fixture("schema-35-pre-a1");
        let backup_name = "grimodex-20200101-000000.db";
        let backup_path = dir.join("backups").join(backup_name);

        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO projects (id, title) VALUES ('restore-legacy', 'Legacy scope')",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO tree_nodes
                        (id, project_id, node_type, title, sort_order)
                     VALUES ('restore-legacy-scene', 'restore-legacy', 'scene', 'Scene', 'a0')",
                    [],
                )?;
                Ok(())
            })
        })
        .expect("seed a pre-A1 scene without a scope binding");
        backup_active(&state, &backup_path);

        // Model a historical schema-35 backup: the scene exists,
        // but A1's scope tables have not been introduced yet.
        let candidate = Database::new(&backup_path).expect("open backup candidate");
        candidate
            .with_conn(|conn| {
                conn.execute_batch(
                    "DROP TABLE narrative_scene_scope_bindings;
                     DROP TABLE narrative_scope_registries;",
                )?;
                // This is specifically pre-A1, not the moving previous schema.
                conn.pragma_update(None, "user_version", 35)?;
                let version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, 35, "restore fixture must remain pre-A1");
                Ok(())
            })
            .expect("stamp schema-35 pre-A1 candidate");
        drop(candidate);

        restore_backup_core(&state, backup_name, || {})
            .expect("schema-35 restore must run the A1 compatibility backfill");

        with_db_state(&state, |db| {
            db.with_read_transaction(|conn| {
                let marker: String = conn.query_row(
                    "SELECT compatibility_marker
                       FROM narrative_scene_scope_bindings
                      WHERE project_id = 'restore-legacy'
                        AND scene_id = 'restore-legacy-scene'",
                    [],
                    |row| row.get(0),
                )?;
                let version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(marker, "legacy-absent");
                assert_eq!(version, grimodex_core::SCHEMA_VERSION);
                Ok(())
            })
        })
        .expect("inspect restored legacy scope");

        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_of_v42_backup_has_null_declarations_and_valid_v1_tokens() {
        let (dir, state) = fixture("schema-42-declaration-columns");
        let backup_name = "grimodex-20200101-000000.db";
        let backup_path = dir.join("backups").join(backup_name);

        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO projects (id, title) VALUES ('restore-v42', 'v42 backup')",
                    [],
                )?;
                for scene in ["restore-v42-a", "restore-v42-b"] {
                    conn.execute(
                        "INSERT INTO tree_nodes
                            (id, project_id, node_type, title, sort_order)
                         VALUES (?1, 'restore-v42', 'scene', 'Scene', ?1)",
                        [scene],
                    )?;
                    crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                        conn,
                        "restore-v42",
                        scene,
                        "2026-10-17T00:00:00.000Z",
                        crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
                    )?;
                }
                Ok(())
            })
        })
        .expect("seed current A1 scope bindings");
        backup_active(&state, &backup_path);

        // Model a v42 backup: the Scene bindings exist, but the v43
        // declaration columns have not been introduced yet.
        let candidate = Database::new(&backup_path).expect("open backup candidate");
        candidate
            .with_conn(|conn| {
                conn.execute_batch(
                    "ALTER TABLE narrative_scene_scope_bindings DROP COLUMN body_declaration_json;
                     ALTER TABLE narrative_scene_scope_bindings DROP COLUMN body_declaration_token;",
                )?;
                conn.pragma_update(None, "user_version", 42)?;
                Ok(())
            })
            .expect("stamp v42 candidate");
        drop(candidate);

        restore_backup_core(&state, backup_name, || {})
            .expect("a v42 backup must restore through the preflight migration");

        with_db_state(&state, |db| {
            db.with_read_transaction(|conn| {
                let version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, grimodex_core::SCHEMA_VERSION);
                let (rows, non_null): (i64, i64) = conn.query_row(
                    "SELECT COUNT(*),
                            COALESCE(SUM(body_declaration_json IS NOT NULL
                                      OR body_declaration_token IS NOT NULL), 0)
                       FROM narrative_scene_scope_bindings
                      WHERE project_id = 'restore-v42'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                assert_eq!(rows, 2);
                assert_eq!(non_null, 0, "a v42 backup carries no declaration");
                for scene in ["restore-v42-a", "restore-v42-b"] {
                    crate::narrative_extraction::read_narrative_scene_scope(
                        conn,
                        "restore-v42",
                        scene,
                    )
                    .expect("the v1 token of a restored v42 binding must stay valid");
                }
                Ok(())
            })
        })
        .expect("inspect restored v42 scope");

        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_of_current_a1_backup_with_missing_binding_remains_fail_closed() {
        let (dir, state) = fixture("missing-a1-binding");
        let backup_name = "grimodex-20200101-000000.db";
        let backup_path = dir.join("backups").join(backup_name);

        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO projects (id, title) VALUES ('restore-scope', 'Restore scope')",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO tree_nodes
                        (id, project_id, node_type, title, sort_order)
                     VALUES ('restore-scope-scene', 'restore-scope', 'scene', 'Scene', 'a0')",
                    [],
                )?;
                crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                    conn,
                    "restore-scope",
                    "restore-scope-scene",
                    "2026-09-14T00:00:00.000Z",
                    crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
                )?;
                Ok(())
            })
        })
        .expect("seed current A1 scope binding");
        backup_active(&state, &backup_path);

        // Make the candidate look like a current A1 backup with a damaged
        // binding row. The restore preflight must not reinterpret that damage
        // as the pre-A1 legacy state.
        let candidate = Database::new(&backup_path).expect("open backup candidate");
        candidate
            .with_conn(|conn| {
                conn.execute(
                    "DELETE FROM narrative_scene_scope_bindings
                      WHERE project_id = 'restore-scope' AND scene_id = 'restore-scope-scene'",
                    [],
                )?;
                Ok(())
            })
            .expect("remove candidate binding");
        drop(candidate);

        restore_backup_core(&state, backup_name, || {})
            .expect("current A1 restore must preserve the missing binding");

        with_db_state(&state, |db| {
            db.with_read_transaction(|conn| {
                let count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM narrative_scene_scope_bindings
                      WHERE project_id = 'restore-scope' AND scene_id = 'restore-scope-scene'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(count, 0, "restore must not synthesize a legacy binding");
                let error = crate::narrative_extraction::read_narrative_scene_scope(
                    conn,
                    "restore-scope",
                    "restore-scope-scene",
                )
                .expect_err("restored missing binding must remain unavailable");
                assert!(error
                    .to_string()
                    .contains("NEX_SCENE_SCOPE_AUTHORITY_UNAVAILABLE"));
                Ok(())
            })
        })
        .expect("inspect restored fail-closed scope");

        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    use crate::narrative_extraction::scene_body_declaration::test_support::{
        set_raw_declaration_cells_for_test, set_scene_body_declaration_for_test, test_declaration,
    };

    type V1Row = (String, String, String, i64, String, String);
    type DeclarationRow = (String, String, Option<String>, Option<String>);

    /// Two projects with two Scenes each; three Scenes carry a declaration
    /// and one (restore-decl-b / scene-4) is left without one.
    fn seed_declared_workspace(state: &WorkspaceState) {
        with_db_state(state, |db| {
            db.with_conn_mut(|conn| {
                crate::narrative_extraction::with_immediate_transaction(conn, |conn| {
                    for (project, scenes) in [
                        ("restore-decl-a", ["scene-1", "scene-2"]),
                        ("restore-decl-b", ["scene-3", "scene-4"]),
                    ] {
                        conn.execute(
                            "INSERT INTO projects (id, title) VALUES (?1, ?1)",
                            [project],
                        )?;
                        for scene in scenes {
                            conn.execute(
                                "INSERT INTO tree_nodes
                                    (id, project_id, node_type, title, sort_order)
                                 VALUES (?1, ?2, 'scene', 'Scene', ?1)",
                                [scene, project],
                            )?;
                            crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                                conn,
                                project,
                                scene,
                                "2026-10-17T00:00:00.000Z",
                                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
                            )?;
                        }
                    }
                    for (project, scene) in [
                        ("restore-decl-a", "scene-1"),
                        ("restore-decl-a", "scene-2"),
                        ("restore-decl-b", "scene-3"),
                    ] {
                        let declaration = test_declaration(conn, project, scene)?;
                        set_scene_body_declaration_for_test(conn, &declaration)?;
                    }
                    Ok(())
                })
            })
        })
        .expect("seed declared workspace");
    }

    fn v1_rows(conn: &rusqlite::Connection) -> rusqlite::Result<Vec<V1Row>> {
        let mut statement = conn.prepare(
            "SELECT project_id, scene_id, scene_incarnation_id, version, source_token, updated_at
               FROM narrative_scene_scope_bindings ORDER BY project_id, scene_id",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>();
        rows
    }

    fn declaration_rows(conn: &rusqlite::Connection) -> rusqlite::Result<Vec<DeclarationRow>> {
        let mut statement = conn.prepare(
            "SELECT project_id, scene_id, body_declaration_json, body_declaration_token
               FROM narrative_scene_scope_bindings ORDER BY project_id, scene_id",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>();
        rows
    }

    #[test]
    fn backup_restore_clears_declarations_and_keeps_v1_columns() {
        let (dir, state) = fixture("declarations-normal");
        seed_declared_workspace(&state);
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));
        // Nothing changes between the backup and the restore: the restored
        // bytes are the live bytes, and the declarations still do not stay.
        let (v1_before, declared_before) = with_db_state(&state, |db| {
            db.with_conn(|conn| Ok((v1_rows(conn)?, declaration_rows(conn)?)))
        })
        .expect("read live rows");
        assert_eq!(
            declared_before
                .iter()
                .filter(|row| row.2.is_some() && row.3.is_some())
                .count(),
            3
        );

        restore_backup_core(&state, backup_name, || {}).expect("restore backup");

        with_db_state(&state, |db| {
            db.with_read_transaction(|conn| {
                let declared = declaration_rows(conn)?;
                assert_eq!(declared.len(), 4);
                assert!(
                    declared
                        .iter()
                        .all(|row| row.2.is_none() && row.3.is_none()),
                    "no declaration survives a restore: {declared:?}"
                );
                assert_eq!(
                    v1_rows(conn)?,
                    v1_before,
                    "the v1 columns are byte identical"
                );
                for (project, scene, ..) in &v1_before {
                    crate::narrative_extraction::read_narrative_scene_scope(conn, project, scene)
                        .expect("the v1 token of every restored binding still matches");
                }
                Ok(())
            })
        })
        .expect("inspect restored rows");

        // A restore leaves the Scene free to declare again: the continuity of
        // the declaration feed does not block it (DR-CB1-7).
        with_db_state(&state, |db| {
            db.with_conn_mut(|conn| {
                crate::narrative_extraction::with_immediate_transaction(conn, |conn| {
                    let declaration = test_declaration(conn, "restore-decl-a", "scene-1")?;
                    set_scene_body_declaration_for_test(conn, &declaration)
                })
            })
        })
        .expect("declare again after the restore");

        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn safe_mode_restore_clears_declarations() {
        let (dir, state) = fixture("declarations-safe-mode");
        seed_declared_workspace(&state);
        let staged = dir.join("backups/grimodex-safe-mode-candidate.db");
        backup_active(&state, &staged);
        let v1_before = with_db_state(&state, |db| db.with_conn(|conn| Ok(v1_rows(conn)?)))
            .expect("read live v1 columns");

        state.inner.lock().expect("workspace state lock").take();
        let lease = workspace_lease::acquire_exclusive_for_migration(&dir)
            .expect("Safe Mode exclusive lease");
        install_staged_workspace_db(
            &state,
            &dir,
            &staged,
            InstallStagedOptions::safe_mode(lease),
        )
        .expect("Safe Mode restore");

        // Ready is published from this image: it carries no declaration.
        let installed = Database::new(&dir.join("grimodex.db")).expect("open installed image");
        installed
            .with_conn(|conn| {
                let declared = declaration_rows(conn)?;
                assert_eq!(declared.len(), 4);
                assert!(
                    declared
                        .iter()
                        .all(|row| row.2.is_none() && row.3.is_none()),
                    "{declared:?}"
                );
                assert_eq!(v1_rows(conn)?, v1_before);
                Ok::<_, anyhow::Error>(())
            })
            .expect("inspect installed image");
        drop(installed);
        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_clears_corrupted_declaration_rows_without_failing() {
        use rusqlite::types::Value as SqlValue;
        let (dir, state) = fixture("declarations-corrupted");
        seed_declared_workspace(&state);
        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                // One cell only, an unknown version with a valid-looking
                // token, a non-UTF-8 blob, and a row without its Scene.
                set_raw_declaration_cells_for_test(
                    conn,
                    "restore-decl-a",
                    "scene-1",
                    SqlValue::Text(
                        "{\"contractId\":\"narrative-scene-body-declaration/9\"}".into(),
                    ),
                    SqlValue::Text("sha256:unknown".into()),
                )?;
                set_raw_declaration_cells_for_test(
                    conn,
                    "restore-decl-a",
                    "scene-2",
                    SqlValue::Null,
                    SqlValue::Text("sha256:only-token".into()),
                )?;
                set_raw_declaration_cells_for_test(
                    conn,
                    "restore-decl-b",
                    "scene-3",
                    SqlValue::Blob(vec![0xff, 0xfe, 0x00]),
                    SqlValue::Blob(vec![0xc3, 0x28]),
                )?;
                set_raw_declaration_cells_for_test(
                    conn,
                    "restore-decl-b",
                    "scene-4",
                    SqlValue::Text("{not json".into()),
                    SqlValue::Null,
                )?;
                Ok(())
            })
        })
        .expect("corrupt the declaration cells");
        let backup_name = "grimodex-20200101-000000.db";
        backup_active(&state, &dir.join("backups").join(backup_name));

        restore_backup_core(&state, backup_name, || {})
            .expect("a broken declaration row does not stop the restore");

        with_db_state(&state, |db| {
            db.with_read_transaction(|conn| {
                let declared = declaration_rows(conn)?;
                assert_eq!(declared.len(), 4);
                assert!(
                    declared
                        .iter()
                        .all(|row| row.2.is_none() && row.3.is_none()),
                    "{declared:?}"
                );
                Ok(())
            })
        })
        .expect("inspect restored rows");
        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "test-failpoints")]
    #[test]
    fn restore_failure_leaves_declarations_untouched() {
        let (dir, state) = fixture("declarations-failure");
        seed_declared_workspace(&state);
        let staged = dir.join("candidate-declarations.db");
        backup_active(&state, &staged);
        let declared_before = with_db_state(&state, |db| {
            db.with_conn(|conn| Ok(declaration_rows(conn)?))
        })
        .expect("read live declarations");

        // The staged image is cleared first; this failpoint aborts before the
        // live image is replaced, so the live workspace must keep its rows.
        install_staged_workspace_db(
            &state,
            &dir,
            &staged,
            InstallStagedOptions::normal_restore_with_failpoint(
                || {},
                RestoreFailpoint::AfterRestoreEpochMint,
            ),
        )
        .expect_err("the failpoint aborts the restore before replacement");

        let declared_after = with_db_state(&state, |db| {
            db.with_conn(|conn| Ok(declaration_rows(conn)?))
        })
        .expect("read live declarations again");
        assert_eq!(declared_after, declared_before);
        assert_eq!(
            declared_after
                .iter()
                .filter(|row| row.2.is_some() && row.3.is_some())
                .count(),
            3
        );
        assert_no_internal_restore_files(&dir);
        let _ = std::fs::remove_dir_all(dir);
    }
}
