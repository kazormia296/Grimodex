//! Refuses to replace `grimodex.db` while another process uses it.
//!
//! An upgrade renames a migrated copy over the live file, which needs the live
//! one to be unused. The workspace lease cannot establish that: released builds
//! and other SQLite clients do not take it. So this asks SQLite's own locks.
//!
//! What it sees: a connection that has read a WAL database and not closed yet,
//! and any commit made after [`LiveDbWatch::start`].

use std::path::Path;
use std::time::Duration;

use rusqlite::config::DbConfig;
use rusqlite::{Connection, ErrorCode, OpenFlags};

use super::MigrationSupervisorError;

/// How long an application that is still shutting down gets to let go.
const WAIT_FOR_OTHERS: Duration = Duration::from_secs(5);

pub(crate) struct LiveDbWatch {
    connection: Connection,
    data_version: i64,
    wait: Duration,
}

impl LiveDbWatch {
    /// Refuses at once when another connection is attached, then stays attached
    /// itself so that later commits can be told apart.
    pub(crate) fn start(db_path: &Path) -> Result<Self, MigrationSupervisorError> {
        Self::start_waiting(db_path, WAIT_FOR_OTHERS, false)
    }

    /// Like [`Self::start`], for restoring over a workspace that may be
    /// damaged. `Ok(None)` when SQLite cannot read the file at all: it has to
    /// stay restorable, and nothing can be learned about who else has it open.
    /// Closing these connections leaves the WAL as it is, because a damaged
    /// image is copied for safekeeping only after this check.
    pub(crate) fn start_for_restore(
        db_path: &Path,
    ) -> Result<Option<Self>, MigrationSupervisorError> {
        match Self::start_waiting(db_path, WAIT_FOR_OTHERS, true) {
            Ok(watch) => Ok(Some(watch)),
            Err(error) if unreadable(&error) => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn start_waiting(
        db_path: &Path,
        wait: Duration,
        keep_wal: bool,
    ) -> Result<Self, MigrationSupervisorError> {
        let attach = || -> Result<Connection, MigrationSupervisorError> {
            let connection = open(db_path, wait)?;
            if keep_wal {
                connection.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
            }
            Ok(connection)
        };
        drop(lock_exclusively(attach()?)?);
        let connection = attach()?;
        // `data_version` only reports commits made after this connection
        // attached, so read something before taking the baseline.
        connection
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .map_err(in_use_if_busy)?;
        let data_version = data_version(&connection)?;
        Ok(Self {
            connection,
            data_version,
            wait,
        })
    }

    /// The pre-migration copy has to be taken with this connection: a checkpoint
    /// by any other one would read as somebody else's change.
    pub(crate) fn connection(&self) -> &Connection {
        &self.connection
    }

    /// Takes the database exclusively. Fails when another connection is attached
    /// or has committed since [`Self::start`]. The returned connection holds the
    /// lock until it is dropped.
    ///
    /// While it is held, do not open the database file by other means: closing
    /// any other handle would release SQLite's POSIX locks.
    pub(crate) fn lock_for_replacement(self) -> Result<Connection, MigrationSupervisorError> {
        self.connection.busy_timeout(self.wait)?;
        let connection = lock_exclusively(self.connection)?;
        if data_version(&connection)? != self.data_version {
            return Err(MigrationSupervisorError::DatabaseInUse);
        }
        checkpoint_truncate(&connection)?;
        Ok(connection)
    }
}

/// SQLite cannot read the file: it is damaged or not a database.
fn unreadable(error: &MigrationSupervisorError) -> bool {
    matches!(
        error,
        MigrationSupervisorError::Sqlite(error)
            if matches!(
                error.sqlite_error_code(),
                Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)
            )
    )
}

/// Empties the WAL into the database file. A busy answer means somebody else is
/// reading or writing it.
pub(crate) fn checkpoint_truncate(connection: &Connection) -> Result<(), MigrationSupervisorError> {
    let busy: i64 = connection
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
        .map_err(in_use_if_busy)?;
    if busy != 0 {
        return Err(MigrationSupervisorError::DatabaseInUse);
    }
    Ok(())
}

fn open(db_path: &Path, wait: Duration) -> Result<Connection, MigrationSupervisorError> {
    let connection = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    connection.busy_timeout(wait)?;
    Ok(connection)
}

fn lock_exclusively(connection: Connection) -> Result<Connection, MigrationSupervisorError> {
    connection
        .execute_batch("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;")
        .map_err(in_use_if_busy)?;
    Ok(connection)
}

fn data_version(connection: &Connection) -> Result<i64, MigrationSupervisorError> {
    connection
        .query_row("PRAGMA data_version", [], |row| row.get(0))
        .map_err(in_use_if_busy)
}

fn in_use_if_busy(error: rusqlite::Error) -> MigrationSupervisorError {
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => {
            MigrationSupervisorError::DatabaseInUse
        }
        _ => error.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const NO_WAIT: Duration = Duration::from_millis(50);

    fn database() -> (PathBuf, PathBuf) {
        let root =
            std::env::temp_dir().join(format!("grimodex-live-watch-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create dir");
        let path = root.join("grimodex.db");
        let connection = Connection::open(&path).expect("create");
        connection
            .execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES(1);")
            .expect("seed");
        (root, path)
    }

    fn attached(path: &Path) -> Connection {
        let connection = open(path, NO_WAIT).expect("attach");
        count(&connection).expect("read");
        connection
    }

    fn count(connection: &Connection) -> rusqlite::Result<i64> {
        connection.query_row("SELECT count(*) FROM t", [], |row| row.get(0))
    }

    fn start(path: &Path) -> Result<LiveDbWatch, MigrationSupervisorError> {
        LiveDbWatch::start_waiting(path, NO_WAIT, false)
    }

    fn assert_in_use<T>(result: Result<T, MigrationSupervisorError>) {
        match result {
            Err(MigrationSupervisorError::DatabaseInUse) => {}
            Err(other) => panic!("expected DatabaseInUse, got {other}"),
            Ok(_) => panic!("expected DatabaseInUse, got success"),
        }
    }

    #[test]
    fn a_database_nobody_else_uses_can_be_locked_and_stays_locked() {
        let (root, path) = database();
        let watch = start(&path).expect("start");
        // Our own checkpoint and copy are not somebody else's change.
        checkpoint_truncate(watch.connection()).expect("checkpoint");
        crate::SnapshotCopy::capture(watch.connection()).expect("copy");

        let held = watch.lock_for_replacement().expect("lock");

        let late = open(&path, NO_WAIT).expect("open");
        assert!(count(&late).is_err(), "nobody else may read while held");
        drop(held);
        assert_eq!(count(&late).expect("released"), 1);
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn an_attached_connection_is_refused_before_anything_else_happens() {
        let (root, path) = database();
        let other = attached(&path);

        assert_in_use(start(&path));

        other
            .execute("INSERT INTO t VALUES(2)", [])
            .expect("the other connection keeps working");
        drop(other);
        start(&path).expect("start after it closed");
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_connection_that_attaches_later_blocks_the_replacement() {
        let (root, path) = database();
        let watch = start(&path).expect("start");
        let late = attached(&path);

        assert_in_use(watch.lock_for_replacement());

        drop(late);
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_commit_by_a_connection_that_already_left_blocks_the_replacement() {
        let (root, path) = database();
        let watch = start(&path).expect("start");
        {
            let brief = attached(&path);
            brief
                .execute("INSERT INTO t VALUES(2)", [])
                .expect("commit");
        }

        assert_in_use(watch.lock_for_replacement());
        std::fs::remove_dir_all(root).ok();
    }

    // Unix keeps the lock across the rename, so the connection is closed while
    // the new file already carries the name. That close must not touch the new
    // database's WAL.
    #[cfg(unix)]
    #[test]
    fn releasing_the_lock_after_the_replacement_leaves_the_new_database_alone() {
        let (root, path) = database();
        let (replacement_root, replacement) = database();
        super::super::seal_sqlite_image(&replacement).expect("seal replacement");
        let held = start(&path)
            .expect("start")
            .lock_for_replacement()
            .expect("lock");
        super::super::remove_db_sidecars(&path).expect("remove sidecars");
        std::fs::rename(&replacement, &path).expect("replace");
        let newcomer = attached(&path);
        newcomer
            .execute("INSERT INTO t VALUES(2)", [])
            .expect("write to the new database");

        drop(held);

        assert!(super::super::sidecar(&path, "-wal").exists());
        assert_eq!(count(&attached(&path)).expect("read"), 2);
        std::fs::remove_dir_all(root).ok();
        std::fs::remove_dir_all(replacement_root).ok();
    }

    #[test]
    fn a_file_sqlite_cannot_read_is_not_watched() {
        let (root, path) = database();
        std::fs::remove_file(&path).expect("remove");
        std::fs::write(
            &path,
            b"not a database, long enough to be read as a header".repeat(40),
        )
        .expect("write garbage");

        assert!(LiveDbWatch::start_for_restore(&path)
            .expect("a damaged file must not block")
            .is_none());
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_reader_that_already_left_does_not_block_the_replacement() {
        let (root, path) = database();
        let watch = start(&path).expect("start");
        drop(attached(&path));

        watch.lock_for_replacement().expect("lock");
        std::fs::remove_dir_all(root).ok();
    }
}
