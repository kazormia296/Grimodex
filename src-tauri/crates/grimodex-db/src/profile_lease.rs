//! Cross-process profile lease for MCP calls (shared) and Native activation (exclusive).
//! Implements the K3/2 revision `nir1-d2a-mcp-profile-lease-proposal/1`.
//!
//! The lock file is only created, never replaced, removed, truncated, or written to.
//! Each acquisition opens a fresh handle so dropping one lease cannot release another.
//! The parent directory must already exist, and lock acquisition never waits.

use std::fs::{File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};

pub const LOCK_FILE_NAME: &str = ".grimodex-profile.lock";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseMode {
    Shared,
    Exclusive,
}

#[derive(Debug)]
pub struct ProfileLease {
    file: File,
    path: PathBuf,
    mode: LeaseMode,
}

impl ProfileLease {
    pub fn mode(&self) -> LeaseMode {
        self.mode
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ProfileLease {
    fn drop(&mut self) {
        // Windows can defer the unlock when only the handle is closed.
        let _ = self.file.unlock();
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ProfileLeaseError {
    #[error("profile lease is held by another caller")]
    Busy,
    #[error("profile lease unavailable: {0}")]
    Unavailable(#[from] io::Error),
}

impl ProfileLeaseError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Busy => "PROFILE_LEASE_BUSY",
            Self::Unavailable(_) => "PROFILE_LEASE_UNAVAILABLE",
        }
    }
}

pub fn lock_path(user_data: &Path) -> PathBuf {
    user_data.join(LOCK_FILE_NAME)
}

/// Ensure the profile lock file exists at Native startup, without acquiring a lock.
pub fn ensure_lock_file(user_data: &Path) -> Result<(), ProfileLeaseError> {
    open_writable_lock_file(&lock_path(user_data))?;
    Ok(())
}

/// Try to acquire the exclusive lease for Native activation on a fresh handle.
pub fn try_acquire_exclusive(user_data: &Path) -> Result<ProfileLease, ProfileLeaseError> {
    let path = lock_path(user_data);
    let file = open_writable_lock_file(&path)?;
    file.try_lock().map_err(map_try_lock_error)?;
    Ok(ProfileLease {
        file,
        path,
        mode: LeaseMode::Exclusive,
    })
}

/// Try to acquire the shared lease for one MCP call on a fresh read-only handle.
pub fn try_acquire_shared(user_data: &Path) -> Result<ProfileLease, ProfileLeaseError> {
    let path = lock_path(user_data);
    let file = match File::open(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            match File::create_new(&path) {
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            File::open(&path)?
        }
        result => result?,
    };
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "profile lock path is not a regular file",
        )
        .into());
    }
    file.try_lock_shared().map_err(map_try_lock_error)?;
    Ok(ProfileLease {
        file,
        path,
        mode: LeaseMode::Shared,
    })
}

fn open_writable_lock_file(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
}

fn map_try_lock_error(error: TryLockError) -> ProfileLeaseError {
    match error {
        TryLockError::WouldBlock => ProfileLeaseError::Busy,
        TryLockError::Error(error) => ProfileLeaseError::Unavailable(error),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ensure_lock_file, lock_path, try_acquire_exclusive, try_acquire_shared, LeaseMode,
        ProfileLeaseError, LOCK_FILE_NAME,
    };
    use std::fs;
    use std::io;
    use std::path::{Path, PathBuf};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "grimodex-profile-lease-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn shared_leases_hold_independently() {
        let dir = TempDir::new();
        let first = try_acquire_shared(&dir.0).unwrap();
        let second = try_acquire_shared(&dir.0).unwrap();
        drop(first);
        assert_eq!(second.mode(), LeaseMode::Shared);
        assert_eq!(second.path(), lock_path(&dir.0));
        assert!(matches!(
            try_acquire_exclusive(&dir.0),
            Err(ProfileLeaseError::Busy)
        ));
    }

    #[test]
    fn shared_and_exclusive_leases_conflict_in_both_directions() {
        let dir = TempDir::new();
        let exclusive = try_acquire_exclusive(&dir.0).unwrap();
        assert!(matches!(
            try_acquire_shared(&dir.0),
            Err(ProfileLeaseError::Busy)
        ));
        drop(exclusive);

        let _shared = try_acquire_shared(&dir.0).unwrap();
        assert!(matches!(
            try_acquire_exclusive(&dir.0),
            Err(ProfileLeaseError::Busy)
        ));
    }

    #[test]
    fn dropping_a_lease_releases_the_lock() {
        let dir = TempDir::new();
        drop(try_acquire_shared(&dir.0).unwrap());
        let exclusive = try_acquire_exclusive(&dir.0).unwrap();
        assert_eq!(exclusive.mode(), LeaseMode::Exclusive);
        assert_eq!(exclusive.path(), lock_path(&dir.0));
        drop(exclusive);
        let _shared = try_acquire_shared(&dir.0).unwrap();
    }

    #[test]
    fn exclusive_leases_conflict_in_same_process() {
        let dir = TempDir::new();
        let _exclusive = try_acquire_exclusive(&dir.0).unwrap();
        assert!(matches!(
            try_acquire_exclusive(&dir.0),
            Err(ProfileLeaseError::Busy)
        ));
    }

    #[test]
    fn existing_lock_file_contents_are_preserved() {
        let dir = TempDir::new();
        let path = lock_path(&dir.0);
        let contents = b"existing lock file contents";
        fs::write(&path, contents).unwrap();

        ensure_lock_file(&dir.0).unwrap();
        assert_eq!(fs::read(&path).unwrap(), contents);
        drop(try_acquire_shared(&dir.0).unwrap());
        assert_eq!(fs::read(&path).unwrap(), contents);
        drop(try_acquire_exclusive(&dir.0).unwrap());
        assert_eq!(fs::read(&path).unwrap(), contents);
    }

    #[test]
    fn all_entry_points_create_a_missing_lock_file() {
        assert_eq!(LOCK_FILE_NAME, ".grimodex-profile.lock");

        let shared_dir = TempDir::new();
        let _shared = try_acquire_shared(&shared_dir.0).unwrap();
        assert!(shared_dir.0.join(LOCK_FILE_NAME).is_file());

        let exclusive_dir = TempDir::new();
        let _exclusive = try_acquire_exclusive(&exclusive_dir.0).unwrap();
        assert!(exclusive_dir.0.join(LOCK_FILE_NAME).is_file());

        let ensure_dir = TempDir::new();
        ensure_lock_file(&ensure_dir.0).unwrap();
        assert!(ensure_dir.0.join(LOCK_FILE_NAME).is_file());
    }

    #[test]
    fn missing_parent_is_unavailable_for_all_entry_points() {
        let dir = TempDir::new();
        let missing = dir.0.join("missing");
        assert_unavailable(&missing);
        assert!(!missing.exists());
    }

    #[test]
    fn directory_at_lock_path_is_unavailable_for_all_entry_points() {
        let dir = TempDir::new();
        fs::create_dir(lock_path(&dir.0)).unwrap();
        assert_unavailable(&dir.0);
    }

    fn assert_unavailable(user_data: &Path) {
        assert!(matches!(
            try_acquire_shared(user_data),
            Err(ProfileLeaseError::Unavailable(_))
        ));
        assert!(matches!(
            try_acquire_exclusive(user_data),
            Err(ProfileLeaseError::Unavailable(_))
        ));
        assert!(matches!(
            ensure_lock_file(user_data),
            Err(ProfileLeaseError::Unavailable(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn shared_lease_can_open_a_read_only_lock_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDir::new();
        ensure_lock_file(&dir.0).unwrap();
        fs::set_permissions(lock_path(&dir.0), fs::Permissions::from_mode(0o444)).unwrap();
        let _shared = try_acquire_shared(&dir.0).unwrap();
    }

    // ─── 別 process との排他 ────────────────────────────────────────────────
    // 契約は Native と MCP という別 process の間の排他。同じ process の試験では、OS ごとの
    // lock の意味（flock／LockFileEx）と、process の死亡で lock が解ける性質が見えないので、
    // この試験の binary を子として起動し、lease を保持させる。

    const CHILD_DIR_ENV: &str = "GRIMODEX_PROFILE_LEASE_CHILD_DIR";
    const CHILD_MODE_ENV: &str = "GRIMODEX_PROFILE_LEASE_CHILD_MODE";
    const CHILD_MARKER: &str = "PROFILE_LEASE_CHILD:";

    /// 別 process の子として起動されたときだけ働く（普通の実行では何もしない）。lease を取り、
    /// 結果を 1 行で知らせ、取れたなら親が stdin を閉じる（または子を殺す）まで保持する。
    #[test]
    fn lease_child_helper() {
        use std::io::{Read, Write};

        let Some(dir) = std::env::var_os(CHILD_DIR_ENV) else {
            return;
        };
        let mode = std::env::var(CHILD_MODE_ENV).expect("child mode");
        let lease = match mode.as_str() {
            "shared" => try_acquire_shared(Path::new(&dir)),
            "exclusive" => try_acquire_exclusive(Path::new(&dir)),
            other => panic!("unknown child mode {other}"),
        };
        let status = match &lease {
            Ok(_) => "HELD",
            Err(ProfileLeaseError::Busy) => "BUSY",
            Err(ProfileLeaseError::Unavailable(_)) => "UNAVAILABLE",
        };
        // libtest は `test <name> ... ` を先に出すので、改行から始めて印を行頭に置く。
        let mut stdout = io::stdout();
        writeln!(stdout, "\n{CHILD_MARKER}{status}").unwrap();
        stdout.flush().unwrap();
        if lease.is_ok() {
            let mut sink = Vec::new();
            let _ = io::stdin().read_to_end(&mut sink);
        }
    }

    /// 別 process の lease の保持者。`status` は子が知らせた "HELD"／"BUSY"／"UNAVAILABLE"。
    struct ChildLease {
        child: std::process::Child,
        // 子の最後の出力（libtest の結果行）が壊れた pipe に当たらないよう、終了まで開けておく。
        _stdout: std::io::BufReader<std::process::ChildStdout>,
        status: String,
    }

    impl ChildLease {
        fn spawn(dir: &Path, mode: &str) -> Self {
            use std::io::BufRead;
            use std::process::{Command, Stdio};

            // 試験 binary の中の名前は crate 名を含まない（`profile_lease::tests::…`）。
            let test_name = format!(
                "{}::lease_child_helper",
                module_path!().split_once("::").expect("crate prefix").1
            );
            let mut child = Command::new(std::env::current_exe().expect("test binary"))
                .args(["--exact", &test_name, "--nocapture", "--test-threads=1"])
                .env(CHILD_DIR_ENV, dir)
                .env(CHILD_MODE_ENV, mode)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn the lease child");
            let mut stdout = std::io::BufReader::new(child.stdout.take().expect("child stdout"));
            let mut status = None;
            loop {
                let mut line = String::new();
                if stdout.read_line(&mut line).expect("read child output") == 0 {
                    break;
                }
                // 行頭でなくても拾う（印を見失うと、lease を保持する子と親が互いを待って止まる）。
                if let Some(at) = line.find(CHILD_MARKER) {
                    status = Some(line[at + CHILD_MARKER.len()..].trim().to_string());
                    break;
                }
            }
            Self {
                child,
                _stdout: stdout,
                status: status.expect("the child reported its lease status"),
            }
        }

        /// stdin を閉じて子を正常に終わらせる（保持していた lease は子の終了で解ける）。
        fn release(mut self) {
            drop(self.child.stdin.take());
            assert!(self.child.wait().expect("wait for the child").success());
        }

        /// 子を強制終了する（process の死亡で lock が解けることの確認用）。
        fn kill(mut self) {
            self.child.kill().expect("kill the child");
            let _ = self.child.wait();
        }
    }

    #[test]
    fn an_exclusive_lease_in_another_process_blocks_every_other_lease() {
        let dir = TempDir::new();
        let holder = ChildLease::spawn(&dir.0, "exclusive");
        assert_eq!(holder.status, "HELD");
        assert!(matches!(
            try_acquire_shared(&dir.0),
            Err(ProfileLeaseError::Busy)
        ));
        assert!(matches!(
            try_acquire_exclusive(&dir.0),
            Err(ProfileLeaseError::Busy)
        ));
        holder.release();
        drop(try_acquire_exclusive(&dir.0).unwrap());
    }

    #[test]
    fn a_shared_lease_in_another_process_blocks_exclusive_but_not_shared() {
        let dir = TempDir::new();
        let holder = ChildLease::spawn(&dir.0, "shared");
        assert_eq!(holder.status, "HELD");
        assert!(matches!(
            try_acquire_exclusive(&dir.0),
            Err(ProfileLeaseError::Busy)
        ));
        drop(try_acquire_shared(&dir.0).unwrap());
        holder.release();
        drop(try_acquire_exclusive(&dir.0).unwrap());
    }

    #[test]
    fn leases_held_by_this_process_are_busy_for_another_process() {
        let dir = TempDir::new();
        {
            let _exclusive = try_acquire_exclusive(&dir.0).unwrap();
            for mode in ["shared", "exclusive"] {
                let child = ChildLease::spawn(&dir.0, mode);
                assert_eq!(child.status, "BUSY", "{mode} while exclusive is held here");
                child.release();
            }
        }
        let _shared = try_acquire_shared(&dir.0).unwrap();
        let exclusive_child = ChildLease::spawn(&dir.0, "exclusive");
        assert_eq!(exclusive_child.status, "BUSY");
        exclusive_child.release();
        let shared_child = ChildLease::spawn(&dir.0, "shared");
        assert_eq!(shared_child.status, "HELD");
        shared_child.release();
    }

    #[test]
    fn a_killed_process_releases_its_lease() {
        let dir = TempDir::new();
        let holder = ChildLease::spawn(&dir.0, "exclusive");
        assert_eq!(holder.status, "HELD");
        assert!(matches!(
            try_acquire_shared(&dir.0),
            Err(ProfileLeaseError::Busy)
        ));
        holder.kill();
        // MCP が異常終了しても、Native の activation を塞ぎ続けない。
        drop(try_acquire_exclusive(&dir.0).unwrap());
    }

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(ProfileLeaseError::Busy.code(), "PROFILE_LEASE_BUSY");
        assert_eq!(
            ProfileLeaseError::Unavailable(io::Error::from(io::ErrorKind::NotFound)).code(),
            "PROFILE_LEASE_UNAVAILABLE"
        );
    }
}
