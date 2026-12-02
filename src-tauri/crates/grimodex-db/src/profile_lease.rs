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

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(ProfileLeaseError::Busy.code(), "PROFILE_LEASE_BUSY");
        assert_eq!(
            ProfileLeaseError::Unavailable(io::Error::from(io::ErrorKind::NotFound)).code(),
            "PROFILE_LEASE_UNAVAILABLE"
        );
    }
}
