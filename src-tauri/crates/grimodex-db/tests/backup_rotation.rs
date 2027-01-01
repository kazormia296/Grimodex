use grimodex_db::backup_restore::{list_backups_in, restore_backup_core};
use grimodex_db::open::{open_workspace_sync, shutdown_workspace_storage, OpenDeps};
use grimodex_db::state::{with_db_state, GlobalSettingsPath, WorkspaceState};
use grimodex_db::workspace::{write_global_settings, GlobalSettings};
use grimodex_db::{gunzip_file, Database, WorkspaceLifecycleCompatibilityView};
use std::time::{Duration, SystemTime};
use std::{fs, sync::Mutex};

const PRE_RESTORE: &str = "grimodex-pre-restore-";

#[test]
fn first_auto_backup_after_restore_keeps_the_new_work() -> anyhow::Result<()> {
    // 保持 1 本：作ったばかりの復元の退避（復元前の物と安全な写し）は、保持の本数を
    // 超えても残し、新しい自動の世代が 1 本加わる。
    let (kept, before) = run_rotation(1, 1)?;
    assert_eq!(kept.len(), 3, "{kept:?}");
    assert_eq!(
        kept.iter().filter(|name| !before.contains(name)).count(),
        1,
        "{kept:?}"
    );
    assert!(
        kept.iter().any(|name| name.starts_with(PRE_RESTORE)),
        "{kept:?}"
    );
    let newest_safety = before
        .iter()
        .filter(|name| name.starts_with(PRE_RESTORE))
        .max()
        .expect("pre-restore copy");
    assert!(kept.contains(newest_safety), "{kept:?}");
    Ok(())
}

#[test]
fn restore_copies_survive_an_open_inside_the_interval() -> anyhow::Result<()> {
    // 復元の後、間隔の内で一度開いても、復元の退避の保護は消えない。間隔を過ぎた次の開き直しで守られる。
    let (kept, before) = run_rotation_with(1, 1, true)?;
    assert_eq!(kept.len(), 3, "{kept:?}");
    assert_eq!(
        kept.iter().filter(|name| !before.contains(name)).count(),
        1,
        "{kept:?}"
    );
    let newest_safety = before
        .iter()
        .filter(|name| name.starts_with(PRE_RESTORE))
        .max()
        .expect("pre-restore copy");
    assert!(kept.contains(newest_safety), "{kept:?}");
    Ok(())
}

#[test]
fn repeated_restores_keep_only_the_newest_dated_copies() -> anyhow::Result<()> {
    // 復元を 5 回重ね、保持 3 本：新しい自動の世代と、作った順で新しい退避 2 本が残る。
    // 復元の途中で自動の世代が増えることもあるので、期待値は「開き直す前の日時名の新しい 2 本」で決める。
    let (kept, before) = run_rotation(3, 5)?;
    assert_eq!(kept.len(), 3, "{kept:?}");
    let new_auto: Vec<&String> = kept.iter().filter(|name| !before.contains(*name)).collect();
    assert_eq!(new_auto.len(), 1, "{kept:?}");
    let mut stamps: Vec<String> = before.iter().map(|name| stamp_of(name)).collect();
    stamps.sort();
    let newest_two = &stamps[stamps.len() - 2..];
    for name in kept.iter().filter(|name| before.contains(*name)) {
        assert!(
            newest_two.contains(&stamp_of(name)),
            "{kept:?} / {before:?}"
        );
    }
    Ok(())
}

/// 復元を `restore_count` 回重ね、日時名の物をすべて古くしてから開き直す（自動の世代の間隔を過ぎた状態）。
/// 返すのは、開き直した後に残っている名前と、開き直す前にあった日時名の物すべて。
fn run_rotation(keep: usize, restore_count: usize) -> anyhow::Result<(Vec<String>, Vec<String>)> {
    run_rotation_with(keep, restore_count, false)
}

/// `open_inside_interval` なら、復元の後に間隔の内で一度開いてから（控えは作られない）、
/// 日時名の物を古くして開き直す。
fn run_rotation_with(
    keep: usize,
    restore_count: usize,
    open_inside_interval: bool,
) -> anyhow::Result<(Vec<String>, Vec<String>)> {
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
        .insert("data.maxBackups".into(), keep.to_string());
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
            // 復元前の退避の名前（ミリ秒）が重ならないように間を空ける。
            std::thread::sleep(Duration::from_millis(3));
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
    if open_inside_interval {
        let state = open()?;
        shutdown_workspace_storage(&state)?;
    }

    // 日時名の物をすべて間隔の外へ。復元前の退避も数えるので、両方を古くする。
    let before: Vec<String> = list_backups_in(&dir)
        .into_iter()
        .map(|b| b.file_name)
        .collect();
    let safety: Vec<String> = before
        .iter()
        .filter(|name| name.starts_with(PRE_RESTORE))
        .cloned()
        .collect();
    assert_eq!(safety.len(), restore_count, "{before:?}");
    let elapsed = SystemTime::now() - Duration::from_secs(30 * 60);
    for name in &before {
        fs::File::options()
            .write(true)
            .open(dir.join(name))?
            .set_modified(elapsed)?;
    }
    let state = open()?;
    shutdown_workspace_storage(&state)?;

    let kept: Vec<String> = list_backups_in(&dir)
        .into_iter()
        .map(|b| b.file_name)
        .collect();
    let new_copy = kept
        .iter()
        .find(|name| !before.contains(name) && name.ends_with(".db.gz"))
        .expect("new automatic backup");
    assert!(!before.contains(new_copy), "{kept:?}");
    let unpacked = root.join("unpacked.db");
    gunzip_file(&dir.join(new_copy), &unpacked)?;
    let title: String = rusqlite::Connection::open(unpacked)?.query_row(
        "SELECT title FROM projects WHERE id = 'later'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(title, "After restore");
    fs::remove_dir_all(root)?;
    Ok((kept, before))
}

/// 日時の部分（`grimodex-pre-restore-` と `.db(.gz)` を外したもの）。同じ書き方なので、文字の順が時刻の順。
fn stamp_of(name: &str) -> String {
    name.trim_start_matches(PRE_RESTORE)
        .trim_start_matches("grimodex-")
        .trim_end_matches(".gz")
        .trim_end_matches(".db")
        .to_string()
}
