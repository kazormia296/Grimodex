//! クラウド同期で受け取った写しの取込み（ADR 017 §2・§4・§7）。
//!
//! 入替えの手順は復元と共用し、次だけを厳しくする。
//!
//! - 判断に使った時点から 1 件でも書かれていたら入れ替えない。
//! - 今の DB を読める形で `backups/` に残せなければ入れ替えない。
//! - 残した物は、自動の世代や復元前の退避とは別に数える。作者が残す側を選んだ時の物は
//!   自動では消さない。
//!
//! 写しは、main が認証と復号を終えて端末の作業フォルダへ書いた DB ファイルとして受け取る。
//! ここでもハッシュを照合し、照合した写しだけを使う。

use std::path::{Path, PathBuf};
use std::sync::MutexGuard;

use rusqlite::{Connection, OptionalExtension};

use crate::backup_restore::{
    atomic_replace, copy_path_into, create_unique_sidecar, install_staged_workspace_db,
    preflight_candidate, prepare_staged_image, reserve_restore_copy_stamp, verify_sqlite_ok,
    CleanupPath, InstallStagedOptions, SyncInstallTerms,
};
use crate::error::{AppError, AppResult};
use crate::open::{next_restore_copy_time, older_copies, WorkspaceMaintenanceOwner};
use crate::state::WorkspaceState;
use crate::sync_snapshot::SyncContentState;
use crate::write_clock::DbClock;
use crate::{workspace_lease, Database};

/// 衝突のない受け取りの前に残す物の名前の頭。新しい [`KEPT_PRE_SYNC_COPIES`] 本を残す。
const PRE_SYNC_PREFIX: &str = "grimodex-pre-sync-";
/// 残す側を選んだ時に残す物の名前の頭。自動では消さない。
const SYNC_KEPT_PREFIX: &str = "grimodex-sync-kept-";
const KEPT_PRE_SYNC_COPIES: usize = 2;

/// 最後に取り込んだ写しのハッシュを置く設定。`internal.*` なので「書いた」に数えない。
const INSTALLED_SOURCE_KEY: &str = "internal.sync.installedSource";

/// 復号と認証が済んだ写し。
#[derive(Clone, Copy, Debug)]
pub struct SyncImage<'a> {
    pub path: &'a Path,
    /// 見出しにある、復号後の中身の SHA-256（小文字の 16 進）。
    pub plain_sha256: &'a str,
}

/// 入替えで外れる、今の DB の扱い。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DisplacedDatabase {
    /// 書いていない端末の受け取り。
    Superseded,
    /// 作者が置き場の写しを選んだ。この端末で書いた分は、ここにしか残らない。
    Declined,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncInstalled {
    /// 入れ替えた直後の状態。次に「書いているか」を比べる相手になる。
    pub state: SyncContentState,
    /// 今まで使っていた DB を残した、`backups/` の中の名前。
    pub displaced_file_name: String,
}

pub(crate) fn record_installed_source(conn: &Connection, digest: &str) -> anyhow::Result<()> {
    conn.execute(
        "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [INSTALLED_SOURCE_KEY, digest],
    )?;
    Ok(())
}

impl Database {
    /// 最後に取り込んだ写しの `plain_sha256`。入替えの後、控えを書く前に落ちた時に、
    /// 受け取り済みかを確かめるために読む。
    pub fn installed_sync_source(&self) -> anyhow::Result<Option<String>> {
        self.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT value FROM app_settings WHERE key = ?1",
                    [INSTALLED_SOURCE_KEY],
                    |row| row.get(0),
                )
                .optional()?)
        })
    }
}

/// 写しを `destination` の隣へ写し、写した物のハッシュを照合する。以後は元のファイルを見ない。
fn stage_image(image: SyncImage<'_>, destination: &Path) -> AppResult<(PathBuf, CleanupPath)> {
    let metadata = std::fs::symlink_metadata(image.path)
        .map_err(|error| anyhow::anyhow!("SYNC_IMAGE_UNREADABLE: {}", error.kind()))?;
    if !metadata.file_type().is_file() {
        return Err(anyhow::anyhow!("SYNC_IMAGE_UNREADABLE: not a regular file").into());
    }
    let (staged, mut output) = create_unique_sidecar(destination, "sync")?;
    let cleanup = CleanupPath::new(staged.clone());
    copy_path_into(image.path, &mut output)
        .and_then(|()| output.sync_all())
        .map_err(|error| anyhow::anyhow!("SYNC_IMAGE_COPY_FAILED: {error}"))?;
    drop(output);
    let actual = crate::migration_supervisor::digest_sha256_file(&staged)
        .map_err(|error| anyhow::anyhow!("SYNC_IMAGE_DIGEST_FAILED: {error}"))?;
    if actual.strip_prefix("sha256:").unwrap_or(&actual) != image.plain_sha256 {
        return Err(anyhow::anyhow!("SYNC_IMAGE_DIGEST_MISMATCH").into());
    }
    verify_sqlite_ok(&staged)?;
    Ok((staged, cleanup))
}

/// 今の DB を、受け取った写しに入れ替える。
///
/// `expected_live` は、受け取ると決めた時の連番。その後に 1 件でも書かれていたら
/// `SYNC_LIVE_CHANGED` で断る。失敗した時は今の DB のままにする。
pub fn install_sync_image(
    ws_state: &WorkspaceState,
    open_guard: &MutexGuard<'_, WorkspaceMaintenanceOwner>,
    image: SyncImage<'_>,
    expected_live: &DbClock,
    displaced: DisplacedDatabase,
    on_reopened: impl FnOnce(),
) -> AppResult<SyncInstalled> {
    install(
        ws_state,
        open_guard,
        image,
        expected_live,
        displaced,
        on_reopened,
        #[cfg(feature = "test-failpoints")]
        None,
    )
}

#[cfg(feature = "test-failpoints")]
pub fn install_sync_image_with_failpoint(
    ws_state: &WorkspaceState,
    open_guard: &MutexGuard<'_, WorkspaceMaintenanceOwner>,
    image: SyncImage<'_>,
    expected_live: &DbClock,
    displaced: DisplacedDatabase,
    failpoint: crate::backup_restore::RestoreFailpoint,
) -> AppResult<SyncInstalled> {
    install(
        ws_state,
        open_guard,
        image,
        expected_live,
        displaced,
        || {},
        Some(failpoint),
    )
}

fn install(
    ws_state: &WorkspaceState,
    open_guard: &MutexGuard<'_, WorkspaceMaintenanceOwner>,
    image: SyncImage<'_>,
    expected_live: &DbClock,
    displaced: DisplacedDatabase,
    on_reopened: impl FnOnce(),
    #[cfg(feature = "test-failpoints")] failpoint: Option<crate::backup_restore::RestoreFailpoint>,
) -> AppResult<SyncInstalled> {
    open_guard.check_admission()?;
    let workspace = {
        let inner = ws_state.inner.lock().map_err(|e| anyhow::anyhow!("{e}"))?;
        inner
            .as_ref()
            .ok_or(AppError::NoWorkspace)?
            .path()
            .to_path_buf()
    };
    let (staged, mut cleanup) = stage_image(image, &workspace.join("grimodex.db"))?;
    preflight_candidate(&staged)?;

    let (mut state, mut displaced_path) = (None, None);
    let mut options = InstallStagedOptions::normal_restore(on_reopened);
    #[cfg(feature = "test-failpoints")]
    {
        options.failpoint = failpoint;
    }
    options.restore_source_digest = Some(image.plain_sha256.to_string());
    options.sync = Some(SyncInstallTerms {
        expected_live,
        copy_prefix: match displaced {
            DisplacedDatabase::Superseded => PRE_SYNC_PREFIX,
            DisplacedDatabase::Declined => SYNC_KEPT_PREFIX,
        },
        installed: &mut state,
        displaced: &mut displaced_path,
    });
    install_staged_workspace_db(ws_state, &workspace, &staged, options)?;
    cleanup.disarm();
    prune_pre_sync_copies(&workspace.join("backups"));

    let name = displaced_path
        .as_deref()
        .and_then(Path::file_name)
        .map(|name| name.to_string_lossy().into_owned());
    match (state, name) {
        (Some(state), Some(displaced_file_name)) => Ok(SyncInstalled {
            state,
            displaced_file_name,
        }),
        _ => Err(anyhow::anyhow!("SYNC_INSTALL_RESULT_MISSING").into()),
    }
}

fn prune_pre_sync_copies(backups: &Path) {
    let names = std::fs::read_dir(backups)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .map(|entry| entry.file_name().to_string_lossy().into_owned());
    for name in older_copies(names, PRE_SYNC_PREFIX, KEPT_PRE_SYNC_COPIES) {
        if let Err(error) = std::fs::remove_file(backups.join(&name)) {
            tracing::warn!("sync: cannot remove old copy {name}: {error}");
        }
    }
}

/// 作者がこの端末の側を残した時に、選ばなかった置き場の写しを `backups/` に残す。
/// 返すのは `backups/` の中の名前で、自動では消えない。
pub fn keep_declined_sync_image(workspace: &Path, image: SyncImage<'_>) -> AppResult<String> {
    let backups = workspace.join("backups");
    std::fs::create_dir_all(&backups).map_err(anyhow::Error::from)?;
    let (stamp, _reserved) = reserve_restore_copy_stamp(
        &backups,
        SYNC_KEPT_PREFIX,
        next_restore_copy_time(&backups, SYNC_KEPT_PREFIX),
    )
    .map_err(anyhow::Error::from)?;
    let name = format!("{SYNC_KEPT_PREFIX}{stamp}.db.gz");
    let destination = backups.join(&name);
    let (staged, _cleanup) = stage_image(image, &destination)?;
    let (compressed, output) = create_unique_sidecar(&destination, "sync-gz")?;
    let mut compressed_cleanup = CleanupPath::new(compressed.clone());
    drop(output);
    crate::gzip_file(&staged, &compressed)?;
    crate::fs_replace::rename_replace_with_retry(&compressed, &destination)
        .map_err(anyhow::Error::from)?;
    compressed_cleanup.disarm();
    crate::sync_parent_dir(&destination);
    Ok(name)
}

/// 置き場の写しから、`workspace_id` を引き継いだ新しいワークスペースを `target` に作る。
/// `target` は、まだない場所か、空のフォルダに限る。開くのは呼び出し側が行う。
///
/// ID は DB を置いた後に書く。その間に落ちても、空の DB が同じ ID を名乗ることはない。
pub fn create_workspace_from_sync_image(
    target: &Path,
    workspace_id: &str,
    image: SyncImage<'_>,
) -> AppResult<SyncContentState> {
    if workspace_id.is_empty()
        || workspace_id.len() > 256
        || workspace_id.chars().any(char::is_control)
    {
        return Err(anyhow::anyhow!("SYNC_WORKSPACE_ID_INVALID").into());
    }
    let refused = || AppError::from(anyhow::anyhow!("SYNC_TARGET_NOT_EMPTY"));
    match std::fs::symlink_metadata(target) {
        Ok(metadata) if metadata.file_type().is_dir() => {
            let mut entries = std::fs::read_dir(target).map_err(anyhow::Error::from)?;
            if entries.next().is_some() {
                return Err(refused());
            }
        }
        Ok(_) => return Err(refused()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(target).map_err(anyhow::Error::from)?;
        }
        Err(error) => return Err(anyhow::Error::from(error).into()),
    }
    let _lease = workspace_lease::acquire_exclusive_for_migration(target)
        .map_err(|error| anyhow::anyhow!("SYNC_TARGET_IN_USE: {error}"))?;
    let db_path = target.join("grimodex.db");
    let (staged, mut cleanup) = stage_image(image, &db_path)?;
    preflight_candidate(&staged)?;
    let (_, state) = prepare_staged_image(
        &staged,
        image.plain_sha256,
        None,
        true,
        #[cfg(feature = "test-failpoints")]
        None,
    )?;
    let state = state.ok_or_else(|| anyhow::anyhow!("SYNC_INSTALL_RESULT_MISSING"))?;
    // 空だと確かめた後に置かれた DB を上書きしない。
    if std::fs::symlink_metadata(&db_path).is_ok() {
        return Err(refused());
    }
    atomic_replace(&staged, &db_path)
        .map_err(|error| anyhow::anyhow!("SYNC_TARGET_WRITE_FAILED: {error}"))?;
    cleanup.disarm();
    let mut installed = CleanupPath::new(db_path.clone());
    let meta = crate::workspace::ensure_workspace_meta(
        target,
        workspace_id,
        &chrono::Utc::now().to_rfc3339(),
    )?;
    if meta.id != workspace_id {
        return Err(refused());
    }
    installed.disarm();
    crate::sync_parent_dir(&db_path);
    Ok(state)
}
