use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(test)]
thread_local! {
    static FAIL_CREATE: std::cell::Cell<Option<io::ErrorKind>> = const { std::cell::Cell::new(None) };
    static FAIL_REPLACE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub(crate) fn replace(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(test)]
    if FAIL_REPLACE.replace(false) {
        return Err(io::Error::other("replace"));
    }
    fs::rename(from, to)
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_atomic_with(path, bytes, replace)
}

pub fn write_atomic_with(
    path: &Path,
    bytes: &[u8],
    replace: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    write_inner(path, bytes, replace, sync_dir, false)
}

/// 一時ファイルの作成が権限で拒否されたときだけ、直接書き込みに切り替える。
pub fn write_with_temp_permission_fallback(
    path: &Path,
    bytes: &[u8],
    replace: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    write_inner(path, bytes, replace, sync_dir, true)
}

fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

fn write_inner(
    path: &Path,
    bytes: &[u8],
    mut replace: impl FnMut(&Path, &Path) -> io::Result<()>,
    sync_dir: impl FnOnce(&Path) -> io::Result<()>,
    allow_direct: bool,
) -> io::Result<()> {
    let existing = match fs::symlink_metadata(path) {
        Ok(meta) => Some(meta),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    if let Some(meta) = &existing {
        if !meta.is_file() {
            return fs::write(path, bytes);
        }
        #[cfg(unix)]
        if meta.nlink() > 1 {
            return fs::write(path, bytes);
        }
        OpenOptions::new().write(true).open(path)?;
    }

    let (temp, mut file) = match create_temp(path, existing.is_some()) {
        Ok(pair) => pair,
        Err(error) if allow_direct && error.kind() == io::ErrorKind::PermissionDenied => {
            return fs::write(path, bytes);
        }
        Err(error) => return Err(error),
    };
    let result = (|| {
        #[cfg(unix)]
        if let Some(meta) = &existing {
            let new = file.metadata()?;
            if !same_owner(meta.uid(), meta.gid(), new.uid(), new.gid()) {
                return Ok(false);
            }
        }
        file.write_all(bytes)?;
        #[cfg(unix)]
        if let Some(meta) = existing {
            file.set_permissions(meta.permissions())?;
        }
        file.sync_all()?;
        drop(file);
        retry_with(|| replace(&temp, path), cfg!(windows), std::thread::sleep)?;
        Ok(true)
    })();
    match result {
        Err(error) => {
            cleanup(&temp);
            return Err(error);
        }
        Ok(false) => {
            cleanup(&temp);
            return fs::write(path, bytes);
        }
        Ok(true) => {}
    }

    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    if let Err(error) = sync_dir(parent) {
        diagnose(path, &error);
    }
    Ok(())
}

fn create_temp(path: &Path, existing: bool) -> io::Result<(PathBuf, File)> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".{pid}.{nanos}.{seq}.tmp"));
    let temp = PathBuf::from(name);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if existing {
        options.mode(0o600);
    }
    #[cfg(not(unix))]
    let _ = existing;
    #[cfg(test)]
    if let Some(kind) = FAIL_CREATE.take() {
        return Err(kind.into());
    }
    let file = options.open(&temp)?;
    Ok((temp, file))
}

#[cfg(unix)]
fn same_owner(uid: u32, gid: u32, other_uid: u32, other_gid: u32) -> bool {
    uid == other_uid && gid == other_gid
}

fn cleanup(temp: &Path) {
    if let Err(error) = fs::remove_file(temp) {
        diagnose(temp, &error);
    }
}

fn diagnose(path: &Path, error: &io::Error) {
    let _ = writeln!(
        std::io::stderr(),
        "{:?}: {:?}",
        path.file_name().unwrap_or_default(),
        error.kind()
    );
}

fn retry_with(
    mut operation: impl FnMut() -> io::Result<()>,
    windows: bool,
    mut sleep: impl FnMut(Duration),
) -> io::Result<()> {
    for ms in [10, 20, 40, 80, 100, 100, 100, 100] {
        let error = match operation() {
            Ok(()) => return Ok(()),
            Err(error) => error,
        };
        if !windows
            || (error.kind() != io::ErrorKind::PermissionDenied && error.raw_os_error() != Some(32))
        {
            return Err(error);
        }
        sleep(Duration::from_millis(ms));
    }
    operation()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::license::{write_license_file as save, LicenseFile as Settings};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "grimodex-atomic-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&dir).expect("test directory");
            Self(dir.join("license.json"))
        }

        fn assert_no_tmp(&self) {
            for entry in fs::read_dir(self.0.parent().expect("parent")).expect("list") {
                assert!(!entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".tmp"));
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.0.parent().expect("parent"));
        }
    }

    #[cfg(unix)]
    fn in_read_only_directory(f: impl FnOnce(&Path) -> anyhow::Result<()>) -> anyhow::Result<()> {
        let file = Fixture::new();
        fs::write(&file.0, b"original")?;
        let parent = file.0.parent().expect("parent");
        let meta = fs::metadata(parent)?;
        if meta.uid() == 0 {
            let _ = writeln!(std::io::stderr(), "root は 0500 にも作成できるため省略");
            return Ok(());
        }
        fs::set_permissions(parent, fs::Permissions::from_mode(0o500))?;
        let result = f(&file.0);
        fs::set_permissions(parent, meta.permissions())?;
        file.assert_no_tmp();
        result
    }

    #[cfg(unix)]
    #[test]
    fn default_write_in_read_only_directory_preserves_original_bytes() -> anyhow::Result<()> {
        in_read_only_directory(|path| {
            let result = write_atomic(path, b"new");
            anyhow::ensure!(result.is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied));
            anyhow::ensure!(fs::read(path)? == b"original");
            Ok(())
        })
    }

    #[cfg(unix)]
    #[test]
    fn saves_license_in_read_only_directory() -> anyhow::Result<()> {
        in_read_only_directory(|path| {
            let settings = Settings::default();
            save(path, &settings)?;
            anyhow::ensure!(fs::read(path)? == serde_json::to_vec_pretty(&settings)?);
            Ok(())
        })
    }

    #[test]
    fn non_permission_create_errors_preserve_original_bytes() -> io::Result<()> {
        let file = Fixture::new();
        fs::write(&file.0, b"original")?;
        for kind in [
            io::ErrorKind::StorageFull,
            io::ErrorKind::QuotaExceeded,
            io::ErrorKind::ReadOnlyFilesystem,
        ] {
            FAIL_CREATE.set(Some(kind));
            let error =
                write_with_temp_permission_fallback(&file.0, b"new", replace).expect_err("create");
            assert_eq!(error.kind(), kind);
            assert_eq!(fs::read(&file.0)?, b"original");
        }
        file.assert_no_tmp();
        Ok(())
    }

    #[test]
    fn permission_denied_on_replace_preserves_original_bytes() -> io::Result<()> {
        let file = Fixture::new();
        fs::write(&file.0, b"original")?;
        let error = write_with_temp_permission_fallback(&file.0, b"new", |_, _| {
            Err(io::ErrorKind::PermissionDenied.into())
        })
        .expect_err("replace");
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(&file.0)?, b"original");
        file.assert_no_tmp();
        Ok(())
    }

    #[test]
    fn replace_error_preserves_original_bytes() -> anyhow::Result<()> {
        let file = Fixture::new();
        fs::write(&file.0, b"original")?;
        FAIL_REPLACE.set(true);
        assert!(save(&file.0, &Settings::default()).is_err());
        assert_eq!(fs::read(&file.0)?, b"original");
        file.assert_no_tmp();
        Ok(())
    }

    #[test]
    #[cfg(unix)]
    fn open_reader_keeps_original_bytes() -> anyhow::Result<()> {
        use std::io::Read;
        let file = Fixture::new();
        fs::write(&file.0, b"original")?;
        let mut reader = fs::File::open(&file.0)?;
        let settings = Settings::default();
        save(&file.0, &settings)?;
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes)?;
        assert_eq!(bytes, b"original");
        assert_eq!(fs::read(&file.0)?, serde_json::to_vec_pretty(&settings)?);
        Ok(())
    }

    #[test]
    fn replaces_existing_settings_twice() -> anyhow::Result<()> {
        let file = Fixture::new();
        fs::write(&file.0, b"original")?;
        for version in [2, 3] {
            let settings = Settings {
                schema_version: version,
                ..Settings::default()
            };
            save(&file.0, &settings)?;
            assert_eq!(fs::read(&file.0)?, serde_json::to_vec_pretty(&settings)?);
        }
        file.assert_no_tmp();
        Ok(())
    }

    #[test]
    fn nested_writes_use_distinct_siblings() -> io::Result<()> {
        let file = Fixture::new();
        let mut replaced = false;
        write_atomic_with(&file.0, b"outer", |outer, path| {
            assert_eq!(outer.parent(), path.parent());
            write_atomic_with(path, b"inner", |inner, to| {
                assert_ne!(inner, outer);
                assert_eq!(inner.parent(), to.parent());
                fs::rename(inner, to)
            })?;
            assert_eq!(fs::read(path)?, b"inner");
            replaced = true;
            fs::rename(outer, path)
        })?;
        assert!(replaced);
        assert_eq!(fs::read(&file.0)?, b"outer");
        file.assert_no_tmp();
        Ok(())
    }

    #[test]
    fn directory_sync_error_keeps_completed_write() -> io::Result<()> {
        let file = Fixture::new();
        let mut synced = false;
        write_inner(
            &file.0,
            b"new",
            |from, to| fs::rename(from, to),
            |dir| {
                assert_eq!(Some(dir), file.0.parent());
                synced = true;
                Err(io::Error::other("sync"))
            },
            true,
        )?;
        assert!(synced);
        assert_eq!(fs::read(&file.0)?, b"new");
        Ok(())
    }

    #[test]
    fn retries_transient_errors_only_on_windows() {
        for windows in [true, false] {
            let mut calls = 0;
            let mut waits = Vec::new();
            let result = retry_with(
                || {
                    calls += 1;
                    if calls < 3 {
                        Err(io::ErrorKind::PermissionDenied.into())
                    } else {
                        Ok(())
                    }
                },
                windows,
                |delay| waits.push(delay.as_millis()),
            );
            if windows {
                assert!(result.is_ok());
                assert_eq!(calls, 3);
                assert_eq!(waits, [10, 20]);
            } else {
                assert!(result.is_err());
                assert_eq!(calls, 1);
                assert!(waits.is_empty());
            }
        }
        let mut waits = Vec::new();
        let error = retry_with(
            || Err(io::Error::from_raw_os_error(32)),
            true,
            |delay| waits.push(delay.as_millis()),
        )
        .expect_err("limit");
        assert_eq!(error.raw_os_error(), Some(32));
        assert_eq!(waits, [10, 20, 40, 80, 100, 100, 100, 100]);
        assert!(retry_with(
            || Err(io::Error::other("replace")),
            true,
            |_| panic!("unexpected wait")
        )
        .is_err());
    }

    #[cfg(unix)]
    use std::os::unix::fs::{symlink, PermissionsExt};

    #[cfg(unix)]
    #[test]
    fn new_and_existing_modes() -> io::Result<()> {
        let file = Fixture::new();
        let control = file.0.with_extension("control");
        fs::write(&control, b"control")?;
        write_atomic(&file.0, b"new")?;
        assert_eq!(fs::metadata(&file.0)?.mode(), fs::metadata(control)?.mode());
        for mode in [0o600, 0o644] {
            fs::set_permissions(&file.0, fs::Permissions::from_mode(mode))?;
            write_atomic(&file.0, b"next")?;
            assert_eq!(fs::metadata(&file.0)?.mode() & 0o777, mode);
        }
        let (_, temp) = create_temp(&file.0, true)?;
        assert_eq!(temp.metadata()?.mode() & 0o777, 0o600);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn read_only_destination_keeps_bytes_and_mode() -> io::Result<()> {
        let file = Fixture::new();
        fs::write(&file.0, b"original")?;
        if fs::metadata(&file.0)?.uid() == 0 {
            let _ = writeln!(std::io::stderr(), "root は 0400 にも書き込めるため省略");
            return Ok(());
        }
        fs::set_permissions(&file.0, fs::Permissions::from_mode(0o400))?;
        assert!(write_atomic(&file.0, b"new").is_err());
        assert_eq!(fs::read(&file.0)?, b"original");
        assert_eq!(fs::metadata(&file.0)?.mode() & 0o777, 0o400);
        file.assert_no_tmp();
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn writes_through_symlinks_and_hard_links() -> io::Result<()> {
        let file = Fixture::new();
        let target = file.0.with_extension("target");
        symlink(&target, &file.0)?;
        for bytes in [b"one", b"two"] {
            write_atomic(&file.0, bytes)?;
            assert!(file.0.is_symlink());
            assert_eq!(fs::read(&target)?, bytes);
        }
        let alias = file.0.with_extension("alias");
        fs::hard_link(&target, &alias)?;
        write_atomic(&alias, b"three")?;
        assert_eq!(fs::read(alias)?, b"three");
        assert_eq!(fs::read(target)?, b"three");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn owner_and_group_must_both_match() {
        assert!(same_owner(1, 2, 1, 2));
        assert!(!same_owner(1, 2, 3, 2));
        assert!(!same_owner(1, 2, 1, 3));
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_reads_see_complete_versions() -> io::Result<()> {
        let file = Fixture::new();
        let versions: [&[u8]; 2] = [b"short", &[42; 65536]];
        fs::write(&file.0, versions[0])?;
        std::thread::scope(|scope| -> io::Result<()> {
            let (tx, rx) = std::sync::mpsc::channel();
            let path = &file.0;
            let writer = scope.spawn(move || -> io::Result<()> {
                for i in 1..100 {
                    write_atomic(path, versions[i % 2])?;
                }
                rx.recv().expect("reader ready");
                write_atomic(path, versions[0])
            });
            let mut reads = 0;
            while !writer.is_finished() {
                let bytes = fs::read(&file.0)?;
                assert!(versions.contains(&bytes.as_slice()));
                reads += 1;
                if reads == 100 {
                    tx.send(()).expect("writer");
                }
            }
            writer.join().expect("writer")?;
            assert!(reads >= 100);
            Ok(())
        })?;
        file.assert_no_tmp();
        Ok(())
    }
}
