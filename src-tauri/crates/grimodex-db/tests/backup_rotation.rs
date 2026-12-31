use grimodex_db::backup_restore::{list_backups_in, restore_backup_core};
use grimodex_db::open::{open_workspace_sync, shutdown_workspace_storage, OpenDeps};
use grimodex_db::state::{with_db_state, GlobalSettingsPath, WorkspaceState};
use grimodex_db::workspace::{write_global_settings, GlobalSettings};
use grimodex_db::{gunzip_file, Database, WorkspaceLifecycleCompatibilityView};
use std::time::{Duration, SystemTime};
use std::{fs, sync::Mutex};

#[test]
fn first_auto_backup_after_restore_keeps_the_new_work() -> anyhow::Result<()> {
    check_rotation_after_restores(1)
}

#[test]
fn repeated_restores_leave_each_safety_copy_outside_the_auto_backup_limit() -> anyhow::Result<()> {
    check_rotation_after_restores(2)
}

fn check_rotation_after_restores(restore_count: usize) -> anyhow::Result<()> {
    let root = std::env::temp_dir().join(format!("rotation-{}", uuid::Uuid::new_v4()));
    let ws = root.join("workspace");
    let dir = ws.join("backups");
    fs::create_dir_all(&dir)?;
    let global = GlobalSettingsPath {
        path: root.join("global-settings.json"),
        write_lock: Mutex::new(()),
    };
    let mut settings = GlobalSettings::default();
    settings
        .user_preferences
        .insert("data.maxBackups".into(), "1".into());
    settings
        .user_preferences
        .insert("data.backupInterval".into(), "15".into());
    write_global_settings(&global.path, &settings)?;
    let open = || -> anyhow::Result<WorkspaceState> {
        let state = WorkspaceState {
            inner: Mutex::new(None),
            safe_mode: Default::default(),
            switching: WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: Mutex::new(Default::default()),
        };
        let mut deps = OpenDeps {
            gs_path: &global,
            on_swapped: &mut || {},
        };
        let outcome = open_workspace_sync(&state, &mut deps, &ws.to_string_lossy())?;
        assert!(outcome.is_authority_published(), "{outcome:?}");
        Ok(state)
    };

    let original = "grimodex-20200101-010101000.db.gz";
    {
        let db = Database::new(&ws.join("grimodex.db"))?;
        db.migrate()?;
        db.backup_to(&dir.join(original))?;
    }
    {
        let state = open()?;
        for _ in 0..restore_count {
            restore_backup_core(&state, original, || {})?;
        }
        with_db_state(&state, |db| {
            db.lock()?.execute(
                "INSERT INTO projects(id,title) VALUES('later','After restore')",
                [],
            )?;
            Ok(())
        })?;
        shutdown_workspace_storage(&state)?;
    }

    // 日時名の世代だけ間隔を経過させ、復元前の安全退避は新しいままにする。
    let (safety, old): (Vec<_>, Vec<_>) = list_backups_in(&dir)
        .into_iter()
        .partition(|b| b.file_name.starts_with("grimodex-pre-restore-"));
    assert_eq!(safety.len(), restore_count);
    let elapsed = SystemTime::now() - Duration::from_secs(30 * 60);
    for backup in &old {
        fs::File::options()
            .write(true)
            .open(dir.join(&backup.file_name))?
            .set_modified(elapsed)?;
    }
    let state = open()?;
    shutdown_workspace_storage(&state)?;

    let kept = list_backups_in(&dir);
    assert!(safety.iter().all(|copy| kept.contains(copy)), "{kept:?}");
    assert_eq!(kept.len(), safety.len() + 1, "{kept:?}");
    let new_copy = kept
        .iter()
        .find(|b| b.format == "db.gz")
        .expect("new automatic backup");
    assert!(!old.iter().any(|b| b.file_name == new_copy.file_name));
    let unpacked = root.join("unpacked.db");
    gunzip_file(&dir.join(&new_copy.file_name), &unpacked)?;
    let title: String = rusqlite::Connection::open(unpacked)?.query_row(
        "SELECT title FROM projects WHERE id = 'later'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(title, "After restore");
    fs::remove_dir_all(root)?;
    Ok(())
}
