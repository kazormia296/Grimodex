//! Grimodex workspace DB 層 (Electron 移行 Phase 2 S1 で src-tauri から抽出)。
//!
//! SQLite の open/migrate/FTS/backup と workspace 状態 (`WorkspaceState` /
//! `with_db_state` / `AppError` の文字列ワイヤ契約) を、Tauri コマンド層と
//! napi バックエンド (`electron/native/grimodex-node`) の両方から呼べる形で
//! 提供する。tauri:: には一切依存しない。src-tauri 側は `lib.rs` /
//! `commands/mod.rs` の互換シム経由で従来のパス (`crate::database::…` /
//! `crate::workspace::…` / `crate::commands::AppError` 等) のまま利用する。

use rusqlite::{config::DbConfig, types::Value as SqlValue, Connection};
use serde_json::Value;
use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Mutex, MutexGuard, TryLockError,
};
use std::time::Duration;

pub(crate) mod background_checkpoint;
mod connection_core;
mod connection_deadline;
pub(crate) use connection_core::ConnectionCore;
pub(crate) mod hook_registration;
#[cfg(test)]
mod hook_registration_sources_tests;
pub(crate) mod scoped_tx;
pub use scoped_tx::ScopedTransaction;
pub(crate) mod narrative_maintenance_connection;
pub(crate) mod nir1_pinned_snapshot;
pub use narrative_maintenance_connection::ParticipantSqlOperationBudget;

/// Preserve the existing SQL owner while composing a full-set capacity
/// budget and, in the opt-in binary, noncancelling diagnostic accounting.
pub(crate) fn set_sqlite_progress_handler<F>(
    conn: &mut Connection,
    interval: i32,
    handler: Option<F>,
) -> rusqlite::Result<()>
where
    F: FnMut() -> bool + Send + 'static,
{
    narrative_extraction::nir1_capacity::set_progress_owner(conn, interval, handler)
}

fn install_sqlite_progress_handler<F>(
    conn: &mut Connection,
    interval: i32,
    handler: Option<F>,
) -> rusqlite::Result<()>
where
    F: FnMut() -> bool + Send + 'static,
{
    #[cfg(feature = "nir1-material-diagnostics")]
    if narrative_extraction::nir1_capacity_diagnostics::sql_measurement_active() {
        return narrative_extraction::nir1_capacity_diagnostics::set_measured_progress_handler(
            conn, interval, handler,
        );
    }
    hook_registration::set_progress_handler(conn, interval, handler)
}

/// `PRAGMA compile_options` of the bundled SQLite. The compile flags are part of
/// the behaviour the audits assume (for example `ENABLE_MEMORY_MANAGEMENT`,
/// DR-DBC-4), so the crates that build SQLite assert them through this.
pub fn sqlite_compile_options() -> rusqlite::Result<Vec<String>> {
    let conn = Connection::open_in_memory()?;
    let mut statement = conn.prepare("PRAGMA compile_options")?;
    let options = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(options)
}

/// Run a foreground maintenance command under the ordinary blocking
/// connection acquisition policy. Automatic maintenance remains no-wait, but
/// user initiated Verify/Backfill/Rebuild commands must retain the existing
/// foreground wait semantics when a background phase currently owns SQLite.
pub fn with_foreground_maintenance_wait<T>(operation: impl FnOnce() -> T) -> T {
    narrative_maintenance_connection::with_foreground_maintenance_wait(operation)
}

thread_local! {
    static BACKGROUND_CONNECTION_PRIORITY_DEPTH: Cell<usize> = const { Cell::new(0) };
    /// Native maintenance owns the connection in short, phase-scoped
    /// no-wait sections. Direct ledger reads that still use `with_conn` must
    /// inherit that policy instead of sleeping behind a foreground writer.
    static MAINTENANCE_NO_WAIT_DEPTH: Cell<usize> = const { Cell::new(0) };
}

struct BackgroundConnectionPriorityGuard;

impl Drop for BackgroundConnectionPriorityGuard {
    fn drop(&mut self) {
        BACKGROUND_CONNECTION_PRIORITY_DEPTH.with(|depth| {
            depth.set(depth.get().saturating_sub(1));
        });
    }
}

/// Thread-local no-wait mode used by the Native maintenance owner while it
/// performs short ledger/bookkeeping reads between phase scopes.
///
/// The guard is deliberately thread-affine.  Its state is stored in
/// thread-local storage, so allowing it to move to another worker would leave
/// no-wait mode enabled on the creating worker and decrement an unrelated
/// worker's depth when dropped.
#[must_use = "a maintenance no-wait guard must stay alive for the scoped work"]
pub struct MaintenanceConnectionNoWaitGuard {
    _thread_affine: std::marker::PhantomData<*mut ()>,
    /// 生きている guard の数（`ConnectionCore::maintenance_no_wait_guards`）。背景の先払いが、
    /// 別 thread から「maintenance が cycle の中にいる」ことを見るために数える。
    alive: std::sync::Arc<AtomicUsize>,
}

impl Drop for MaintenanceConnectionNoWaitGuard {
    fn drop(&mut self) {
        self.alive.fetch_sub(1, Ordering::SeqCst);
        MAINTENANCE_NO_WAIT_DEPTH.with(|depth| {
            depth.set(depth.get().saturating_sub(1));
        });
    }
}

struct ForegroundConnectionWaiter<'a> {
    count: &'a AtomicUsize,
}

impl<'a> ForegroundConnectionWaiter<'a> {
    fn new(count: &'a AtomicUsize) -> Self {
        // Waiter admission and the finalization reservation are separate
        // atomics.  Use one sequentially consistent order for both so the
        // pre/post checks around the reservation CAS cannot observe a
        // foreground arrival on the wrong side of the handoff.
        count.fetch_add(1, Ordering::SeqCst);
        Self { count }
    }
}

impl Drop for ForegroundConnectionWaiter<'_> {
    fn drop(&mut self) {
        self.count.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Debug, serde::Deserialize)]
pub struct BatchStatement {
    pub sql: String,
    pub params: Vec<Value>,
    pub method: String,
}

pub struct Database {
    core: std::sync::Arc<ConnectionCore>,
    /// renderer の SQL で発火してよい clock の trigger 名の集合（接続ごとの cache）。
    clock_accessor_cache: execute::ClockAccessorCache,
    /// 本体の接続の WAL checkpoint を背景へ移す所有者（DR-DBC-1）。この field は
    /// 必ず最後に置く：`Database::drop` が背景を止め、接続の close の後に解放する
    /// （wal hook が指す `Shared` を、接続より長く生かすため）。
    background_checkpoint: Mutex<Option<background_checkpoint::BackgroundCheckpointer>>,
}

impl std::ops::Deref for Database {
    type Target = ConnectionCore;

    fn deref(&self) -> &ConnectionCore {
        &self.core
    }
}

/// Process-local finalization reservation held for one exact terminal
/// transaction.  Foreground admission observes this reservation before
/// announcing a waiter, closing the waiter/grant ordering race.
pub(crate) struct MaintenanceFinalizationReservation<'a> {
    db: &'a Database,
}

impl Drop for MaintenanceFinalizationReservation<'_> {
    fn drop(&mut self) {
        self.db
            .maintenance_finalization_reserved
            .store(false, Ordering::SeqCst);
    }
}

/// `<path><suffix>` を組む（拡張子付与 / temp 名生成用）。
fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_owned();
    os.push(suffix);
    PathBuf::from(os)
}

/// `src` を gzip 圧縮して `dst` に書く（ストリーミング・一定メモリ）。
fn gzip_file(src: &Path, dst: &Path) -> anyhow::Result<()> {
    let input = std::fs::File::open(src)?;
    let output = std::fs::File::create(dst)?;
    let mut encoder = flate2::write::GzEncoder::new(output, flate2::Compression::new(6));
    let mut reader = std::io::BufReader::new(input);
    std::io::copy(&mut reader, &mut encoder)?;
    let output = encoder.finish()?;
    sync_backup_file(&output)
}

/// 控えの中身を OS に書き切らせてから、名前を変える・古い世代を消す。失敗は呼び手まで返す
/// （書き切れていない控えが、良い世代を押し出さないため）。ただし、この場所がファイルの同期に
/// 対応していない時（`is_unsupported_sync_error`）だけは、同期なしで控えを残す。
fn sync_backup_file(file: &std::fs::File) -> anyhow::Result<()> {
    #[cfg(test)]
    {
        if SYNC_UNSUPPORTED_INJECTION.with(|flag| flag.replace(false)) {
            return finish_backup_sync(Err(std::io::Error::from(std::io::ErrorKind::Unsupported)));
        }
        if SYNC_FAILURE_INJECTION.with(|flag| flag.replace(false)) {
            return finish_backup_sync(Err(std::io::Error::other("injected backup sync failure")));
        }
    }
    finish_backup_sync(file.sync_all())
}

/// 同期の結果を呼び手の形にする。対応していない場所では警告を 1 行出して続け、それ以外の
/// 失敗（書けない・空きが無い・I/O の失敗）は文脈を付けて返す。
fn finish_backup_sync(result: std::io::Result<()>) -> anyhow::Result<()> {
    match result {
        Ok(()) => Ok(()),
        Err(e) if is_unsupported_sync_error(&e) => {
            tracing::warn!(
                "backup: this location does not support file sync; keeping the copy without it: {e}"
            );
            Ok(())
        }
        Err(e) => Err(anyhow::Error::new(e).context("backup file sync failed")),
    }
}

/// ファイルの同期そのものに対応していない場所のエラー（ErrorKind::Unsupported、unix の
/// EINVAL・ENOTSUP・ENOSYS）。空きの不足や I/O の失敗はここに入らない。
fn is_unsupported_sync_error(e: &std::io::Error) -> bool {
    if e.kind() == std::io::ErrorKind::Unsupported {
        return true;
    }
    #[cfg(unix)]
    {
        matches!(
            e.raw_os_error(),
            Some(code) if code == libc::EINVAL || code == libc::ENOTSUP || code == libc::ENOSYS
        )
    }
    #[cfg(not(unix))]
    {
        false
    }
}

/// 非 gz の控え（`.db`）の中身を同期する。
fn sync_backup_path(path: &Path) -> anyhow::Result<()> {
    let file = std::fs::OpenOptions::new().write(true).open(path)?;
    sync_backup_file(&file)
}

/// 名前の変更を親フォルダにも書き切らせる。開けない場所（Windows など）では無視する（best-effort）。
fn sync_parent_dir(path: &Path) {
    let Some(dir) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) else {
        return;
    };
    if let Ok(handle) = std::fs::File::open(dir) {
        let _ = handle.sync_all();
    }
}

#[cfg(test)]
thread_local! {
    /// 試験だけ：次の控えの同期を 1 回失敗させる（電源断や書けない場所の代わり）。
    pub(crate) static SYNC_FAILURE_INJECTION: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
    /// 試験だけ：次の控えの同期を、対応していない場所の失敗として 1 回返す。
    pub(crate) static SYNC_UNSUPPORTED_INJECTION: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
}

/// gzip の `src` を解凍して `dst` に書く（ストリーミング・一定メモリ）。
/// バックアップ復元（Phase 2）で `.db.gz` を平文 `.db` に展開するのに使う。
pub fn gunzip_file(src: &Path, dst: &Path) -> anyhow::Result<()> {
    let input = std::fs::File::open(src)?;
    let mut decoder = flate2::read::GzDecoder::new(std::io::BufReader::new(input));
    let mut output = std::fs::File::create(dst)?;
    std::io::copy(&mut decoder, &mut output)?;
    Ok(())
}

// --- slim バックアップ (backup restore Phase 3) ----------------------------
// バックアップから**ソース本文から再生成可能な派生データ**を除外して容量を約半減させる。
// 復元側は content から FTS を rebuild し（restore_backup_core）、埋め込みは reload 後の
// フロント autoIndex が back-index するので、除外しても情報は失われない。

/// slim で全削除するチャンク表（埋め込み BLOB + 重複 text、再生成可）。トリガ・被参照
/// FK が無いので素の DELETE で安全（migrate.rs:1348-1444 で確認）。
///
/// **`event_chunks` は意図的に除外**する。復元後はフロント
/// `ensureSemanticIndexesOnOpen`（autoIndex.ts）が scene/codex/events/chat を
/// back-index するが、events 検索だけは sparse/FTS fallback が無い。
/// モデル未導入・オフラインの復元直後も Chronicle 意味検索を使えるよう、
/// 容量影響の小さい event embedding は backup に残す。slim 対象化は
/// restore→events back-index の統合テストと offline UX の方針決定後に行う。
const SLIM_CHUNK_TABLES: &[&str] = &["scene_chunks", "codex_chunks", "chat_message_chunks"];

/// slim で索引を空にする JA FTS（external content, `content=...`）。`'delete-all'` で
/// 内容表に触れず索引だけ空にする（DROP は復元後の書き込みで `*_fts_ai/ad/au` トリガを
/// 壊すため不可）。
const SLIM_EXTERNAL_FTS_TABLES: &[&str] = &[
    "snippets_fts",
    "chat_messages_fts",
    "tree_nodes_fts",
    "post_effect_annotations_fts",
];

/// 自前の文字を持つ FTS では `'delete-all'` が使えないため通常の DELETE を使う。
const SLIM_STANDALONE_FTS_TABLES: &[&str] = &[
    "codex_fts",
    "codex_fts_en",
    "snippets_fts_en",
    "chat_messages_fts_en",
    "tree_nodes_fts_en",
    "post_effect_annotations_fts_en",
];

/// SQLite opens an empty filename as a private temporary database that can spill to disk.
struct SnapshotCopy(Connection);

impl SnapshotCopy {
    fn capture(source: &Connection) -> anyhow::Result<Self> {
        use rusqlite::backup::{Backup, StepResult};
        let mut copy = Connection::open("")?;
        let step = Backup::new(source, &mut copy)?.step(-1)?;
        anyhow::ensure!(
            matches!(step, StepResult::Done),
            "SQLite snapshot is busy or incomplete"
        );
        // No rollback file is needed for a disposable scratch image. Any
        // modification error discards it before a destination can be written.
        copy.pragma_update(None, "journal_mode", "OFF")?;
        Ok(Self(copy))
    }

    /// Only for the staged image that will become live. Never use for `backups/`.
    fn write_unscrubbed(&self, destination: &Path) -> anyhow::Result<()> {
        self.vacuum_into(destination)
    }

    fn matches_staged_counts(&self, staged: &Database) -> anyhow::Result<bool> {
        fn counts(conn: &Connection) -> anyhow::Result<Vec<(String, i64)>> {
            let mut tables = conn.prepare(
                "SELECT name FROM main.sqlite_master
                 WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            )?;
            let mut counts = Vec::new();
            for name in tables.query_map([], |row| row.get::<_, String>(0))? {
                let name = name?;
                let table = grimodex_core::write_clock::quote_identifier(&name);
                let sql = format!("SELECT count(*) FROM main.{table}");
                counts.push((name, conn.query_row(&sql, [], |row| row.get(0))?));
            }
            Ok(counts)
        }
        Ok(counts(&self.0)? == staged.with_conn(counts)?
            && Self::agent_run_digest(&self.0)? == staged.with_conn(Self::agent_run_digest)?)
    }

    fn agent_run_digest(conn: &Connection) -> anyhow::Result<[u8; 32]> {
        use grimodex_core::write_clock::quote_identifier;
        use rusqlite::types::ValueRef::*;
        use sha2::{Digest, Sha256};
        let mut hash = Sha256::new();
        let mut field = |tag: u8, bytes: &[u8]| {
            hash.update([tag]);
            hash.update((bytes.len() as u64).to_be_bytes());
            hash.update(bytes);
        };
        let mut tables = conn.prepare(
            r"SELECT name FROM main.sqlite_master WHERE type='table'
              AND name LIKE 'agent\_run%' ESCAPE '\'
              AND EXISTS (SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='agent_runs')
              ORDER BY name",
        )?;
        let columns = "SELECT name, pk>0 FROM pragma_table_info(?1, 'main') ORDER BY pk=0, pk, cid";
        let mut info = conn.prepare(columns)?;
        let active = "status NOT IN ('completed','failed','cancelled','discarded')";
        for name in tables.query_map([], |row| row.get::<_, String>(0))? {
            let name = name?;
            let filter = match name.as_str() {
                "agent_runs" => active.to_owned(),
                "agent_run_interactions" => {
                    format!("run_id IN (SELECT run_id FROM main.agent_runs WHERE {active})")
                }
                _ => continue,
            };
            field(b'T', name.as_bytes());
            let table = quote_identifier(&name);
            let mut meta = info.query([name])?;
            let (mut cols, mut keys) = (Vec::new(), 0);
            while let Some(col) = meta.next()? {
                let name: String = col.get(0)?;
                field(b'C', name.as_bytes());
                cols.push(quote_identifier(&name));
                keys += usize::from(col.get::<_, bool>(1)?);
            }
            let order = if keys == 0 { "rowid".into() } else { cols[..keys].join(",") };
            let sql = format!(
                "SELECT {} FROM main.{table} WHERE {filter} ORDER BY {order}",
                cols.join(",")
            );
            let mut stmt = conn.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                for i in 0..cols.len() {
                    match row.get_ref(i)? {
                        Null => field(b'n', &[]),
                        Integer(v) => field(b'i', &v.to_be_bytes()),
                        Real(v) => field(b'r', &v.to_be_bytes()),
                        Text(v) => field(b't', v),
                        Blob(v) => field(b'b', v),
                    }
                }
            }
        }
        Ok(hash.finalize().into())
    }

    /// The named file written here contains only live, scrubbed rows, even if
    /// writing is interrupted. VACUUM INTO also omits source freelist pages.
    fn write_scrubbed(mut self, destination: &Path) -> anyhow::Result<()> {
        self.scrub(true)?;
        self.vacuum_into(destination)
    }

    /// The image kept in `backups/` and handed to sync: derived indexes and
    /// transient run data are removed before the first named file is written.
    fn write_backup_image(mut self, dest: &Path) -> anyhow::Result<()> {
        let sqlite_tmp = with_suffix(dest, ".sqlite.tmp");
        let result = (|| -> anyhow::Result<()> {
            if sqlite_tmp.exists() {
                std::fs::remove_file(&sqlite_tmp)?;
            }
            // 行を削除する可能性がある写しでは、削除トリガーに元の FTS が必要。
            let scrub_first = self
                .0
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM mastra_message_parts)
                      OR EXISTS(SELECT 1 FROM agent_runs WHERE mastra_memory_turn=1 AND checkpoint IS NOT NULL)",
                    [],
                    |row| row.get::<_, bool>(0),
                )
                .unwrap_or(true);
            if !scrub_first {
                slim_backup_copy(&self.0)?;
            }
            self.scrub(scrub_first)?;
            if scrub_first {
                slim_backup_copy(&self.0)?;
            }
            self.vacuum_into(&sqlite_tmp)?;
            if dest.extension().and_then(|e| e.to_str()) == Some("gz") {
                let gz_tmp = with_suffix(dest, ".tmp");
                gzip_file(&sqlite_tmp, &gz_tmp)?;
                std::fs::remove_file(&sqlite_tmp)?;
                fs_replace::rename_replace_with_retry(&gz_tmp, dest)?;
                sync_parent_dir(dest);
            } else {
                sync_backup_path(&sqlite_tmp)?;
                fs_replace::rename_replace_with_retry(&sqlite_tmp, dest)?;
                sync_parent_dir(dest);
            }
            Ok(())
        })();
        if result.is_err() {
            // Clean up staging so a failed backup can't pollute age/rotation.
            let _ = std::fs::remove_file(&sqlite_tmp);
            let _ = std::fs::remove_file(with_suffix(dest, ".tmp"));
        }
        result
    }

    fn scrub(&mut self, clean_messages: bool) -> anyhow::Result<()> {
        agent_runs::scrub_copy(&mut self.0, clean_messages).map_err(|error| {
            let message = format!("AGENT_RUN_SNAPSHOT_SCRUB_FAILED: {error:#}");
            error.context(message)
        })?;
        Ok(())
    }

    fn vacuum_into(&self, destination: &Path) -> anyhow::Result<()> {
        let path = destination
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("backup path is not valid UTF-8"))?;
        self.0.execute("VACUUM INTO ?1", [path])?;
        Ok(())
    }
}

fn slim_backup_copy(conn: &Connection) -> anyhow::Result<()> {
    for table in SLIM_CHUNK_TABLES {
        conn.execute(&format!("DELETE FROM {table}"), [])?;
    }
    for fts in SLIM_EXTERNAL_FTS_TABLES {
        conn.execute(
            &format!("INSERT INTO {fts}({fts}) VALUES('delete-all')"),
            [],
        )?;
    }
    for fts in SLIM_STANDALONE_FTS_TABLES {
        conn.execute(&format!("DELETE FROM {fts}"), [])?;
    }
    // 全件 rebuild が失敗しても、検索側は Codex の未反映を検知できるようにする。
    codex_fts::mark_all_codex_fts_dirty(conn)?;
    // 復元側が「FTS を rebuild すべき slim バックアップ」と確実に分かるようマーカーを立てる。
    // external content FTS は索引を空にしても `SELECT`/`count(*)` が content 表を読むため
    // 索引の空判定ができない。app_settings のマーカーで検知する（rebuild_fts_if_stale）。
    conn.execute(
        "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('fts.slim_backup', '1')",
        [],
    )?;
    Ok(())
}

impl Database {
    /// Adopt an already-open trusted connection.
    ///
    /// The standalone MCP server owns a connection whose open/schema guard is
    /// performed before the server is constructed.  Adopting it here lets MCP
    /// writes use the same canonical Native writer authority as Electron while
    /// preserving the existing connection for all read tools.
    pub fn from_connection(conn: Connection) -> Self {
        Self {
            core: std::sync::Arc::new(ConnectionCore::new(conn)),
            clock_accessor_cache: execute::ClockAccessorCache::default(),
            background_checkpoint: Mutex::new(None),
        }
    }

    /// Compatibility lock for trusted in-process consumers that still perform
    /// direct read projections. Domain writes must use the typed APIs instead.
    pub fn lock(&self) -> anyhow::Result<MutexGuard<'_, Connection>> {
        self.lock_conn()
    }

    pub fn new(path: &Path) -> anyhow::Result<Self> {
        Self::new_with_busy_timeout(Connection::open(path)?, Duration::from_secs(5))
    }

    fn open_existing(path: &Path) -> anyhow::Result<Self> {
        use rusqlite::OpenFlags;
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(path, flags)?;
        Self::new_with_busy_timeout(conn, Duration::from_secs(5))
    }

    /// Open the detached workspace-maintenance connection without ever
    /// waiting behind a foreground SQLite writer. Maintenance is best-effort:
    /// SQLITE_BUSY means "try again on a later workspace open", not that the
    /// editor should inherit the normal five-second busy timeout.
    pub(crate) fn new_for_workspace_maintenance(path: &Path) -> anyhow::Result<Self> {
        Self::new_with_busy_timeout(Connection::open(path)?, Duration::ZERO)
    }

    fn new_with_busy_timeout(conn: Connection, busy_timeout: Duration) -> anyhow::Result<Self> {
        // Set this before journal-mode negotiation. A detached maintenance
        // connection must fail fast even when opening while another writer is
        // active; setting it in the later PRAGMA batch would be too late.
        conn.busy_timeout(busy_timeout)?;
        // Connection-wide defense in depth. Renderer SQL receives the
        // stricter, temporary authorizer/limit policy in execute.rs; these
        // settings are safe for trusted migration/backup code as well.
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DDL, false)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML, false)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_WRITABLE_SCHEMA, false)?;
        // synchronous=NORMAL is safe with WAL (committed txns survive a process
        // crash; commits after the last WAL sync can be lost on power loss or an
        // OS crash). The SQLite default `FULL` issues an extra fsync per write —
        // on WSL2 and some SSDs that adds 100s of ms per UPDATE, which dominated
        // D&D commit latency in grid perf logs.
        // 例外：外部送信の前の AI 監査の commit（`request.dispatched` を含む batch と
        // CLI の claim）だけは、その transaction の間だけ FULL にして WAL を fsync する
        // （`ai_audit::PowerLossDurableCommitGuard`）。他の writer は NORMAL のまま。
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA foreign_keys=ON;
             -- Perf/maintenance (DB health audit 2026-07). All safe defaults:
             -- 16 MiB page cache, 256 MiB mmap reads, temp b-trees in RAM.
             PRAGMA cache_size=-16000;
             PRAGMA mmap_size=268435456;
             PRAGMA temp_store=MEMORY;
             -- Bound WAL growth on this long-lived connection: checkpoint every
             -- ~1000 pages and truncate the WAL file back to 64 MiB afterwards
             -- so it can't grow without bound during a long session.
             PRAGMA wal_autocheckpoint=1000;
             PRAGMA journal_size_limit=67108864;
             -- Cap the work `PRAGMA optimize` (restore / non-blocking open maintenance) does.
             PRAGMA analysis_limit=400;",
        )?;
        Ok(Self {
            core: std::sync::Arc::new(ConnectionCore::new(conn)),
            clock_accessor_cache: execute::ClockAccessorCache::default(),
            background_checkpoint: Mutex::new(None),
        })
    }

    fn with_busy_timeout<T>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&Connection) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let conn = self.lock_conn()?;
        self.with_busy_timeout_on(&conn, timeout, operation)
    }
}

impl ConnectionCore {
    /// 取得済みの接続の `busy_timeout` を `timeout` にして `operation` を行い、元へ戻す。
    /// 戻せなかったら接続を quarantine する（`with_busy_timeout` と先払いが同じ規則を使う）。
    pub(crate) fn with_busy_timeout_on<T>(
        &self,
        conn: &Connection,
        timeout: Duration,
        operation: impl FnOnce(&Connection) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let original_timeout_ms: i64 =
            conn.pragma_query_value(None, "busy_timeout", |row| row.get(0))?;
        anyhow::ensure!(
            original_timeout_ms >= 0,
            "SQLite returned a negative busy_timeout"
        );
        conn.busy_timeout(timeout)?;
        let operation_result = operation(conn);
        let restore_result = conn.busy_timeout(Duration::from_millis(original_timeout_ms as u64));

        match (operation_result, restore_result) {
            (Err(operation), Err(cleanup)) => {
                self.quarantine_connection(format!("busy timeout restore failed: {cleanup}"));
                Err(anyhow::anyhow!(
                    "operation failed: {operation}; busy timeout restore failed: {cleanup}"
                ))
            }
            (Err(error), Ok(())) => Err(error),
            (Ok(_), Err(error)) => {
                self.quarantine_connection(format!("busy timeout restore failed: {error}"));
                Err(error.into())
            }
            (Ok(value), Ok(())) => Ok(value),
        }
    }

    fn background_connection_priority_active() -> bool {
        BACKGROUND_CONNECTION_PRIORITY_DEPTH.with(|depth| depth.get() > 0)
    }

    fn maintenance_no_wait_active() -> bool {
        MAINTENANCE_NO_WAIT_DEPTH.with(|depth| depth.get() > 0)
    }

    pub(crate) fn lock_conn(&self) -> anyhow::Result<MutexGuard<'_, Connection>> {
        self.lock_conn_with_check(None)
    }

    /// Keep the existing priority/handoff rules while an admitted lifecycle
    /// owner can stop before it acquires the SQLite mutex. Ordinary callers
    /// keep their blocking acquisition rather than entering a polling loop.
    pub(crate) fn lock_conn_with_check(
        &self,
        mut check: Option<&mut dyn FnMut() -> anyhow::Result<()>>,
    ) -> anyhow::Result<MutexGuard<'_, Connection>> {
        self.ensure_connection_reusable()?;
        if let Some(check) = check.as_deref_mut() {
            check()?;
        }
        if Self::maintenance_no_wait_active() {
            if self.foreground_connection_waiters.load(Ordering::SeqCst) > 0 {
                anyhow::bail!(
                    "NEX_MAINTENANCE_CONNECTION_PREEMPTED: foreground waiter owns the next maintenance handoff"
                );
            }
            let conn = match self.conn.try_lock() {
                Ok(conn) => conn,
                Err(TryLockError::WouldBlock) => {
                    anyhow::bail!(
                        "NEX_MAINTENANCE_CONNECTION_PREEMPTED: maintenance connection is busy"
                    );
                }
                Err(TryLockError::Poisoned(error)) => {
                    return Err(anyhow::anyhow!("{error}"));
                }
            };
            self.ensure_connection_reusable()?;
            if let Some(check) = check.as_deref_mut() {
                check()?;
            }
            if self.foreground_connection_waiters.load(Ordering::SeqCst) > 0 {
                drop(conn);
                anyhow::bail!(
                    "NEX_MAINTENANCE_CONNECTION_PREEMPTED: foreground waiter arrived before maintenance acquisition"
                );
            }
            return Ok(conn);
        }
        if !Self::background_connection_priority_active() {
            loop {
                if let Some(check) = check.as_deref_mut() {
                    check()?;
                }
                // A final transaction reserves the handoff before acquiring
                // its process-local grant. Do not announce a foreground
                // waiter into that narrow window.
                if self
                    .maintenance_finalization_reserved
                    .load(Ordering::SeqCst)
                {
                    std::thread::sleep(Duration::from_millis(1));
                    continue;
                }
                let waiter = ForegroundConnectionWaiter::new(&self.foreground_connection_waiters);
                if self
                    .maintenance_finalization_reserved
                    .load(Ordering::SeqCst)
                {
                    drop(waiter);
                    std::thread::sleep(Duration::from_millis(1));
                    continue;
                }
                let conn = if let Some(check) = check.as_deref_mut() {
                    loop {
                        check()?;
                        self.ensure_connection_reusable()?;
                        match self.conn.try_lock() {
                            Ok(conn) => break conn,
                            Err(TryLockError::WouldBlock) => {
                                std::thread::sleep(Duration::from_millis(1));
                            }
                            Err(TryLockError::Poisoned(error)) => {
                                return Err(anyhow::anyhow!("{error}"));
                            }
                        }
                    }
                } else {
                    self.conn.lock().map_err(|e| anyhow::anyhow!("{e}"))?
                };
                self.ensure_connection_reusable()?;
                if let Some(check) = check.as_deref_mut() {
                    check()?;
                }
                // Keep the waiter published until this caller owns the
                // connection. A background contender then observes either a
                // waiting foreground caller or the foreground-owned mutex.
                drop(waiter);
                return Ok(conn);
            }
        }

        loop {
            if let Some(check) = check.as_deref_mut() {
                check()?;
            }
            if self.foreground_connection_waiters.load(Ordering::SeqCst) > 0 {
                std::thread::sleep(Duration::from_millis(1));
                continue;
            }
            match self.conn.try_lock() {
                Ok(conn) => {
                    if let Err(error) = self.ensure_connection_reusable() {
                        drop(conn);
                        return Err(error);
                    }
                    if let Some(check) = check.as_deref_mut() {
                        check()?;
                    }
                    // Close the observation-to-lock race. A foreground caller
                    // that announced itself while try_lock succeeded gets the
                    // next hand-off instead of sitting behind another bulk item.
                    if self.foreground_connection_waiters.load(Ordering::SeqCst) == 0 {
                        return Ok(conn);
                    }
                    drop(conn);
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err(TryLockError::WouldBlock) => {
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err(TryLockError::Poisoned(error)) => {
                    return Err(anyhow::anyhow!("{error}"));
                }
            }
        }
    }

    /// One waiter-free attempt at the connection mutex (DR-MPS-15), for
    /// periodic work that can try again later. It never publishes a
    /// foreground waiter, so a maintenance run holding the connection is not
    /// asked to hand it over (the blocking path cancels it).
    ///
    /// `Ok(None)` means the connection is busy: the mutex is held, a
    /// maintenance finalization is reserved, or a foreground caller is already
    /// queued. The queued-caller and reservation checks are made before the
    /// `try_lock` and not repeated after it succeeds, so "does not overtake"
    /// holds only up to that moment: a waiter that arrives, or a reservation
    /// that is made, between those checks and the lock is not seen (it gets
    /// the next hand-off after this short read, as with any caller that holds
    /// the mutex). A reservation is made by the maintenance owner only while it
    /// holds the connection (an inference from the reservation protocol, not
    /// separately verified), in which case the `try_lock` itself reports busy.
    /// Acquisition and the busy answer are one `try_lock`, never a separate
    /// probe. A quarantined or poisoned connection and a failing `check` are
    /// errors, as in `lock_conn_with_check`. A worker already in maintenance
    /// no-wait or background-priority mode never announces a waiter either, so
    /// it keeps its own acquisition rules (never `None`).
    pub(crate) fn try_lock_conn_with_check(
        &self,
        mut check: Option<&mut dyn FnMut() -> anyhow::Result<()>>,
    ) -> anyhow::Result<Option<MutexGuard<'_, Connection>>> {
        self.ensure_connection_reusable()?;
        if let Some(check) = check.as_deref_mut() {
            check()?;
        }
        if Self::maintenance_no_wait_active() || Self::background_connection_priority_active() {
            return self.lock_conn_with_check(check).map(Some);
        }
        if self
            .maintenance_finalization_reserved
            .load(Ordering::SeqCst)
            || self.foreground_connection_waiters.load(Ordering::SeqCst) > 0
        {
            return Ok(None);
        }
        let conn = match self.conn.try_lock() {
            Ok(conn) => conn,
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Poisoned(error)) => return Err(anyhow::anyhow!("{error}")),
        };
        self.ensure_connection_reusable()?;
        if let Some(check) = check {
            check()?;
        }
        Ok(Some(conn))
    }

    /// Test only (DR-DBC-7). A wait-0 probe of the main connection: true when
    /// it can be taken without waiting and is in autocommit. D-final's tests
    /// use it to show the wait never holds the main connection (the parent's
    /// freshness stamp, whose wait-0 read used to be that probe, is gone).
    /// Never announces a waiter. No product caller; not in a release build.
    #[cfg(any(test, feature = "workspace-maintenance-test-support"))]
    #[doc(hidden)]
    pub fn main_connection_is_free_for_test(&self) -> bool {
        matches!(
            self.try_lock_conn_with_check(None),
            Ok(Some(conn)) if conn.is_autocommit()
        )
    }
}

impl Database {
    pub(crate) fn try_reserve_maintenance_finalization(
        &self,
    ) -> Option<MaintenanceFinalizationReservation<'_>> {
        self.try_reserve_maintenance_finalization_with_hook(|| {})
    }

    fn try_reserve_maintenance_finalization_with_hook<F>(
        &self,
        after_reservation: F,
    ) -> Option<MaintenanceFinalizationReservation<'_>>
    where
        F: FnOnce(),
    {
        if self.foreground_connection_waiters.load(Ordering::SeqCst) > 0 {
            return None;
        }
        if self
            .maintenance_finalization_reserved
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return None;
        }
        after_reservation();
        if self.foreground_connection_waiters.load(Ordering::SeqCst) > 0 {
            self.maintenance_finalization_reserved
                .store(false, Ordering::SeqCst);
            return None;
        }
        Some(MaintenanceFinalizationReservation { db: self })
    }

    /**
     * Mark connection acquisitions on the current worker as rebuildable
     * background work.
     *
     * Bulk semantic indexing releases the SQLite mutex between items, but a
     * hot worker can otherwise reacquire it repeatedly before an Editor read
     * wakes. Within this scope, each acquisition yields to already-announced
     * foreground waiters. The marker is thread-local because the native bulk
     * operation and every nested `with_conn` call run on the same blocking
     * worker.
     */
    pub fn with_background_connection_priority<T>(&self, operation: impl FnOnce() -> T) -> T {
        BACKGROUND_CONNECTION_PRIORITY_DEPTH.with(|depth| {
            depth.set(depth.get().saturating_add(1));
        });
        let _guard = BackgroundConnectionPriorityGuard;
        operation()
    }

    /// Enter the Native maintenance no-wait mode for this worker.
    ///
    /// This narrow entry point is public so the Electron N-API crate can wrap
    /// its scheduler-owned ledger work.  The returned guard is the only
    /// authority exposed to that caller: it changes no database state and
    /// merely makes nested connection acquisition fail fast while it is alive.
    /// The guard also counts itself in `ConnectionCore::maintenance_no_wait_guards`
    /// so the background WAL restart prepay (DR-DBC-6) yields while a
    /// maintenance cycle is inside its no-wait scope.
    pub fn enter_maintenance_connection_no_wait(&self) -> MaintenanceConnectionNoWaitGuard {
        MAINTENANCE_NO_WAIT_DEPTH.with(|depth| {
            depth.set(depth.get().saturating_add(1));
        });
        self.maintenance_no_wait_guards
            .fetch_add(1, Ordering::SeqCst);
        MaintenanceConnectionNoWaitGuard {
            _thread_affine: std::marker::PhantomData,
            alive: std::sync::Arc::clone(&self.maintenance_no_wait_guards),
        }
    }

    /// Update the query planner's statistics (`sqlite_stat1`). Cheap because
    /// `analysis_limit` is set at open; safe to call after a bulk replacement
    /// such as restore. Normal workspace open uses the non-blocking variant
    /// below because even a no-op `PRAGMA optimize` can request SQLite's writer
    /// lock (DB health audit 2026-07).
    pub fn optimize(&self) -> anyhow::Result<()> {
        let conn = self.lock_conn()?;
        conn.execute_batch("PRAGMA optimize;")?;
        Ok(())
    }

    /// Refresh planner statistics without ever waiting behind another SQLite
    /// writer. Workspace open uses this before publishing authority: success
    /// preserves the previous maintenance behavior, while SQLITE_BUSY is a
    /// fail-soft signal and cannot reintroduce the five-second open stall.
    pub fn optimize_without_wait(&self) -> anyhow::Result<()> {
        self.with_busy_timeout(Duration::ZERO, |conn| {
            conn.execute_batch("PRAGMA optimize;")?;
            Ok(())
        })
    }

    /// Compact the active workspace in place. This trusted, argument-free API
    /// is the only renderer-reachable replacement for raw `VACUUM` SQL.
    pub fn vacuum(&self) -> anyhow::Result<()> {
        let conn = self.lock_conn()?;
        conn.execute_batch("VACUUM")?;
        Ok(())
    }

    /// Back up a consistent snapshot of the live connection. Strip transient
    /// data from the private copy before writing the first named SQLite file.
    ///
    /// - When `dest` ends in `.gz` the compacted copy is **gzip-compressed**
    ///   (backup restore Phase 2). SQLite pages of text/JSON typically shrink
    ///   3–6×; the fastest-growing part (`change_events`, repetitive JSON)
    ///   compresses very well.
    /// - Everything is staged in temp siblings and `rename`d into place, so a
    ///   crash mid-`VACUUM`/gzip never leaves a truncated `grimodex-<ts>.db(.gz)`:
    ///   such a stump would be picked as the "newest" backup by
    ///   `newest_backup_age_secs` (suppressing further backups) and count as a
    ///   live generation in `rotate_backups` (evicting a real one). Temp names end
    ///   in `.tmp`, invisible to `is_backup_file`.
    pub fn backup_to(&self, dest: &Path) -> anyhow::Result<()> {
        let snapshot = {
            let conn = self.lock_conn()?;
            SnapshotCopy::capture(&conn)?
        };
        snapshot.write_backup_image(dest)
    }

    /// Age out append-only audit/debug logs that otherwise grow without bound
    /// (DB health audit 2026-07). `change_events` is intentionally excluded —
    /// its append-only hash chain can't be partially pruned without a dedicated
    /// compaction pass. undo_journal / chat_message_prompts / generation_logs
    /// past the retention window are safe to drop. Returns rows deleted.
    pub fn prune_old_logs(&self, retain_days: i64) -> anyhow::Result<usize> {
        let cutoff = format!("-{retain_days} days");
        let mut total = 0usize;
        // Table names are fixed literals (no injection); created_at is stored in
        // datetime('now') text form, so lexical comparison is chronological.
        for table in ["undo_journal", "chat_message_prompts", "generation_logs"] {
            let sql = format!("DELETE FROM {table} WHERE created_at < datetime('now', ?1)");
            let conn = self.lock_conn()?;
            total += conn.execute(&sql, rusqlite::params![&cutoff])?;
        }
        Ok(total)
    }

    /// Bounded open-time maintenance on the detached zero-wait connection.
    /// Candidate scans never touch the active renderer mutex even when a table
    /// lacks a `created_at` index. Each write deletes at most 256 stable primary
    /// keys and fails immediately on SQLITE_BUSY. Remaining rows are left for a
    /// later workspace open.
    pub(crate) fn prune_old_logs_for_workspace_maintenance(
        &self,
        retain_days: i64,
    ) -> anyhow::Result<usize> {
        self.prune_old_logs_for_workspace_maintenance_inner(retain_days, |_| Ok(()))
    }

    #[cfg(test)]
    fn prune_old_logs_for_workspace_maintenance_with_hook(
        &self,
        retain_days: i64,
        after_select: impl FnMut(&str) -> anyhow::Result<()>,
    ) -> anyhow::Result<usize> {
        self.prune_old_logs_for_workspace_maintenance_inner(retain_days, after_select)
    }

    fn prune_old_logs_for_workspace_maintenance_inner(
        &self,
        retain_days: i64,
        mut after_select: impl FnMut(&str) -> anyhow::Result<()>,
    ) -> anyhow::Result<usize> {
        const ROWS_PER_TABLE: usize = 256;

        let cutoff = format!("-{retain_days} days");
        let mut total = 0usize;
        for (table, primary_key) in [
            ("undo_journal", "id"),
            ("chat_message_prompts", "message_id"),
            ("generation_logs", "id"),
        ] {
            let select_sql = format!(
                "SELECT {primary_key} FROM {table}
                  WHERE created_at < datetime('now', ?1)
                  ORDER BY {primary_key}
                  LIMIT ?2"
            );
            let keys = self.with_conn(|conn| {
                let mut statement = conn.prepare(&select_sql)?;
                let rows = statement
                    .query_map(rusqlite::params![&cutoff, ROWS_PER_TABLE as i64], |row| {
                        row.get::<_, String>(0)
                    })?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })?;
            if keys.is_empty() {
                continue;
            }
            after_select(table)?;

            let placeholders = (1..=keys.len())
                .map(|index| format!("?{index}"))
                .collect::<Vec<_>>()
                .join(", ");
            let cutoff_parameter = keys.len() + 1;
            let delete_sql = format!(
                "DELETE FROM {table}
                  WHERE {primary_key} IN ({placeholders})
                    AND created_at < datetime('now', ?{cutoff_parameter})"
            );
            let mut delete_params: Vec<SqlValue> = keys.into_iter().map(SqlValue::Text).collect();
            delete_params.push(SqlValue::Text(cutoff.clone()));
            total += self.with_busy_timeout(Duration::ZERO, |conn| {
                Ok(conn.execute(
                    &delete_sql,
                    rusqlite::params_from_iter(delete_params.iter()),
                )?)
            })?;
        }
        Ok(total)
    }

    /// Lightweight structural integrity probe (`PRAGMA quick_check`). Returns
    /// `Ok(None)` when the database reports `ok`, otherwise `Ok(Some(report))`
    /// with the first errors. Cheaper than `integrity_check`; used by the
    /// backup path to refuse snapshotting a corrupt DB (DB health audit 2026-07).
    pub fn quick_check(&self) -> anyhow::Result<Option<String>> {
        let conn = self.lock_conn()?;
        let first: String = conn.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
        if first == "ok" {
            Ok(None)
        } else {
            Ok(Some(first))
        }
    }

    /// Execute a closure with direct access to the underlying `rusqlite::Connection`.
    /// Use this only when `execute` / `execute_batch_tx` are insufficient
    /// (e.g. `prepare` / `query_map` / `query_row` with native params).
    pub fn with_conn<T, F>(&self, f: F) -> anyhow::Result<T>
    where
        F: FnOnce(&Connection) -> anyhow::Result<T>,
    {
        self.with_conn_mut(|conn| f(conn))
    }

    /// `with_conn` for a closure that registers or clears an SQLite hook
    /// (authorizer, progress handler, commit hook, ...). rusqlite 0.41 takes
    /// `&mut Connection` for every hook registration, so the closure borrows the
    /// connection exclusively for exactly the span in which the mutex guard is
    /// held (DR-DBC-4).
    pub fn with_conn_mut<T, F>(&self, f: F) -> anyhow::Result<T>
    where
        F: FnOnce(&mut Connection) -> anyhow::Result<T>,
    {
        let mut conn = self.lock_conn()?;
        if narrative_extraction::nir1_capacity::attempt_active() {
            narrative_maintenance_connection::with_capacity_connection(self, &mut conn, f)
        } else {
            f(&mut conn)
        }
    }

    /// Read several Native observations from one SQLite snapshot. The shell
    /// need not depend directly on rusqlite to compose canonical readers.
    /// Errors drop/roll back the transaction before releasing the DB lock.
    pub fn with_read_transaction<T, F>(&self, f: F) -> anyhow::Result<T>
    where
        F: FnOnce(&mut Connection) -> anyhow::Result<T>,
    {
        self.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let value = f(&mut tx)?;
            tx.commit()?;
            Ok(value)
        })
    }
}

pub mod agent_event_create_preview;
pub mod agent_event_participants_preview;
pub mod agent_event_update_preview;
pub mod agent_event_write_probe;
pub mod agent_runs;
pub mod agent_writes;
pub mod ai_audit;
pub use domain_writes::author_orders;
#[cfg(test)]
mod author_orders_tests;
pub mod backup_restore;
pub(crate) mod canonical_feed_snapshots;
// 投影した値を書く前の、所有と元の値の照合（読むだけ）。呼び出しは未接続。
#[cfg_attr(not(test), allow(dead_code))]
mod authorship_fields;
pub(crate) mod phase_cascade_feed;
pub mod change_events;
#[path = "chat_typed_writes/observations.rs"]
mod chat_observations;
mod chat_source_unlink_feed;
#[cfg(any(test, feature = "native-current-human-capture"))]
pub mod chat_typed_writes;
#[cfg(any(test, feature = "native-current-human-capture"))]
pub mod mastra_memory;
mod mastra_tool_result;
pub mod chronicle;
pub mod chronicle_bulk;
pub mod chronicle_date_migration;
pub mod chronicle_read;
pub mod codex_fts;
pub mod codex_relation_keys;
pub mod codex_writes;
pub mod domain_writes;
pub mod editor_stickies;
mod execute;
pub mod foreshadow;
pub mod identity_correction;
pub mod identity_correction_resolve;
pub mod fs_replace;
pub mod fts;
mod idempotency;
pub mod ime_export;
pub mod impact_review_baselines;
pub mod import;
mod integrity;
pub mod lint_ignores;
pub mod lint_terms;
pub mod map_writes;
mod migrate;
pub mod narrative_extraction;
pub mod narrative_runtime_policy;
pub mod nir1_generation;
mod nir1_generation_history;
pub mod nir1_local_audit;
pub mod plot_threads;
pub mod post_effect;
pub mod profile_egress_policy;
pub mod project_snapshots;
pub mod protected_writers;
mod reference_cascade_feed;
mod restore_version;
pub mod revision_restore;
pub mod revision_writes;
pub mod runtime_performance_seed;
pub mod runtime_threads;
pub mod sample_seed;
mod scan_staging_authority;
pub mod scene_body;
pub mod schema_contract;
pub mod session_work;
pub mod snippet_writes;
// 履歴の行変換、取引内の照合、項目内の読取り。呼び出し（IPC）は未接続。
#[cfg_attr(not(test), allow(dead_code))]
mod state_history;
pub use state_history::{codex_state_history_list, StateHistoryListError};
pub use state_history::STATE_HISTORY_MAX_CURSOR_BYTES;
// 保存値の書き換えと同じ取引で記録の鎖へ追記する共通の部分。呼び出しは未接続。
#[cfg_attr(not(test), allow(dead_code))]
mod authorship_feed;
pub mod structure_health;
pub mod sync_install;
pub mod sync_snapshot;
pub mod timelapse;
pub mod trash_bin;
mod tree_patch_expectations;
pub mod undo_journal;

pub mod error;
pub mod events;
pub mod migration_supervisor;
pub mod open;
pub(crate) mod open_wal;
pub mod recovery;
pub mod state;
pub mod web_editor_handoff;
pub mod write_clock;
pub use write_clock::{read_db_clock, DbClock};
pub use fts::{related_rule_scenes, RelatedRuleScene};
pub mod workspace;
pub mod profile_lease;
pub mod workspace_lease;
pub mod workspace_lifecycle;

// 旧 `commands/mod.rs` から移動した state / 契約型はクレートルートでも公開する
// (src-tauri の互換シム `pub(crate) use grimodex_db::{…}` と napi 側の両方が
// フラットに import できるように)。
pub use error::{AppError, AppResult, QueryResult};
pub use execute::{
    SqlExecutionResult, SqlOrigin, RENDERER_SQL_SECURITY_ERROR,
    RENDERER_TYPED_PAYLOAD_ERROR,
};
pub use grimodex_core::summary_document;
pub use integrity::{RepairIntegrityPayload, RepairIntegrityReport};
pub use narrative_runtime_policy::{
    ensure_narrative_runtime_policy_row, load_narrative_runtime_policy,
    load_narrative_runtime_policy_from_db, require_background_ai_allowed,
    require_generic_import_allowed, require_generic_import_apply_allowed,
    require_generic_import_capture_allowed, require_manual_apply_authority_in_tx,
    require_narrative_apply_allowed, require_narrative_extraction_allowed,
    require_narrative_maintenance_allowed, require_narrative_maintenance_mutation_allowed,
    require_narrative_maintenance_preview_allowed, require_narrative_redo_allowed,
    require_narrative_undo_allowed, set_narrative_runtime_policy,
    set_narrative_runtime_policy_in_tx, validate_narrative_apply_authority_in_tx,
    NarrativeRuntimeMode, NarrativeRuntimePolicy, SetNarrativeRuntimePolicyInput,
    NARRATIVE_APPROVAL_REQUIRED, NARRATIVE_BACKGROUND_AI_DISABLED, NARRATIVE_ENGINE_DISABLED,
    NARRATIVE_GENERIC_IMPORT_DISABLED, NARRATIVE_MAINTENANCE_DISABLED, NARRATIVE_REVIEW_ONLY,
    NARRATIVE_RUNTIME_POLICY_CONFLICT,
};
pub use protected_writers::PROTECTED_WRITER_SQL_ERROR;
pub use recovery::{
    MigrationReceipt, OpenWorkspacePayload, RecoveryCandidate, RecoveryCandidateKind,
    WorkspaceOpenOutcome,
};
pub use workspace_lifecycle::{
    AdmissionKind, AdmissionOutcome, AdmissionRejection, AdmissionTicket, ActivationState,
    ContentEffect, ControlGeneration, ControlRequest, ControlSlotOutcome, DeliveryAdmissionOutcome,
    DeliverySequence, DurableRunHandle, ExecutionId, ExecutionMembership, ExecutionPhase,
    FenceOutcome, LifecycleError,
    LifecycleResult, LifecycleSnapshot, LifecycleState, LiveBinding, MaintenancePermit,
    OperationId, PermitAdmission, PublicationPermit, ReaderStopBoundedWait,
    READER_STOP_BOUNDED_WAIT_MS, RecoveryDescriptor, RecoveryDescriptorId, ResponsibilityError, ResponsibilityKind,
    ResponsibilityReservation, RunCreationState, RunCreationTransactionOutcome, RunOwnership,
    StateRevision, TransitionStage,
    WorkspaceExclusive, WorkspaceLifecycleCompatibilityView, WorkspaceLifecycleCore,
    WorkspaceParticipant,
    WorkspaceTransitionPermit, WorkExecutionId, WorkExecutionMembership,
    DELIVERY_CAPACITY, EMERGENCY_RESPONSIBILITY_CAPACITY, GENERAL_RESPONSIBILITY_CAPACITY,
};
pub use state::{
    with_db_state, ActiveWorkspace, GlobalSettingsPath, PinnedWorkspaceDb, WorkspaceAuthority,
    WorkspaceState,
};

#[cfg(test)]
mod background_checkpoint_tests;
#[cfg(test)]
mod identity_correction_schema_tests;
#[cfg(test)]
mod agent_runs_schema_tests;
#[cfg(test)]
mod seed_schema_parity;
#[cfg(test)]
mod test_support;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod undo_replay_test_support;
