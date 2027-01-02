use grimodex_db::backup_restore::{list_backups_in, restore_backup_core};
use grimodex_db::open::{open_workspace_sync, shutdown_workspace_storage, OpenDeps};
use grimodex_db::recovery::{list_candidates_for_workspace, RecoveryCandidateKind};
use grimodex_db::state::{with_db_state, GlobalSettingsPath, WorkspaceState};
use grimodex_db::workspace::{write_global_settings, GlobalSettings};
use grimodex_db::{gunzip_file, Database, WorkspaceLifecycleCompatibilityView};
use std::time::{Duration, SystemTime};
use std::{fs, path::PathBuf, sync::Mutex};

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

#[test]
fn restore_copies_outlive_every_later_automatic_backup() -> anyhow::Result<()> {
    // 保持 1 本で、復元の後に自動バックアップが 3 回続いても、直近の復元の退避は残る。
    let fixture = Fixture::new(1)?;
    let state = fixture.open()?;
    add_project(&state, "draft")?;
    restore_backup_core(&state, BACKUP_A, || {})?;
    close(state)?;
    let copies = fixture.restore_copies()?;
    assert!(!copies.is_empty());
    for round in 0..3 {
        fixture.reopen_after_the_interval()?;
        let kept = fixture.names();
        assert!(
            copies.iter().all(|name| kept.contains(name)),
            "round {round}: {kept:?}"
        );
    }
    assert!(fixture.holds_project(&copies[0], "draft")?);
    Ok(())
}

#[test]
fn restores_after_a_far_future_copy_keep_the_copies_of_the_last_one() -> anyhow::Result<()> {
    // 保持 1 本。先の日時が大きくずれた退避が 1 本ある作品で、3 回続けて復元する。
    let fixture = Fixture::new(1)?;
    let far_future = format!("{PRE_RESTORE}20990101-000000000.db.gz");
    fs::copy(
        fixture.dir().join(BACKUP_A),
        fixture.dir().join(&far_future),
    )?;
    let state = fixture.open()?;
    let mut latest = Vec::new();
    for round in 0..3 {
        let id = format!("draft-{round}");
        add_project(&state, &id)?;
        let before = fixture.restore_copies()?;
        restore_backup_core(&state, BACKUP_A, || {})?;
        latest = fixture.restore_copies()?.split_off(before.len());
        assert_eq!(latest.len(), 2, "{latest:?}");
        assert!(latest.iter().all(|name| !before.contains(name)));
        for name in &latest {
            assert!(fixture.holds_project(name, &id)?, "{name}");
        }
    }
    close(state)?;

    fixture.reopen_after_the_interval()?;
    assert_eq!(fixture.restore_copies()?, latest);
    Ok(())
}

#[test]
fn refused_restores_do_not_push_out_the_copies_of_the_last_restore() -> anyhow::Result<()> {
    // 保持 1 本：復元の後、ほかの接続が使用中で 2 回断られても、成功した復元の退避 2 本が残る。
    let fixture = Fixture::new(1)?;
    let state = fixture.open()?;
    add_project(&state, "draft")?;
    restore_backup_core(&state, BACKUP_A, || {})?;
    let copies = fixture.restore_copies()?;
    assert_eq!(copies.len(), 2, "{copies:?}");
    add_project(&state, "after")?;
    let other = rusqlite::Connection::open(fixture.ws.join("grimodex.db"))?;
    let _: i64 = other.query_row("SELECT count(*) FROM projects", [], |row| row.get(0))?;
    for _ in 0..2 {
        std::thread::sleep(Duration::from_millis(3));
        let before = fixture.names();
        let error = restore_backup_core(&state, BACKUP_A, || {})
            .expect_err("使用中の復元は断られる")
            .to_string();
        assert!(error.contains("WORKSPACE_DATABASE_IN_USE"), "{error}");
        assert_eq!(fixture.restore_copies()?, copies);
        // 断られた回の控えも、自動の世代として残る。
        let (_, automatic) = fixture.added_since(&before);
        assert_eq!(automatic.len(), 1, "{automatic:?}");
        assert!(fixture.holds_project(&automatic[0], "after")?);
    }
    drop(other);
    close(state)?;
    fixture.reopen_after_the_interval()?;
    assert_eq!(fixture.restore_copies()?, copies);
    for name in &copies {
        assert!(fixture.holds_project(name, "draft")?, "{name}");
    }
    Ok(())
}

#[test]
fn a_stop_between_publishing_and_naming_leaves_an_automatic_copy() -> anyhow::Result<()> {
    // 復元した DB を公開した直後に止まる。gzip の控えは、自動の世代の名前のまま残る。
    let fixture = Fixture::new(10)?;
    let state = fixture.open()?;
    add_project(&state, "draft")?;
    let before = fixture.names();
    let stopped = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        restore_backup_core(&state, BACKUP_A, || panic!("公開の直後に止まる"))
    }));
    assert!(stopped.is_err());
    let (named, automatic) = fixture.added_since(&before);
    assert_eq!(named.len(), 1, "{named:?}");
    assert!(named[0].ends_with(".db"), "{named:?}");
    assert_eq!(automatic.len(), 1, "{automatic:?}");
    assert!(fixture.holds_project(&automatic[0], "draft")?);
    Ok(())
}

#[test]
fn a_copy_that_cannot_be_named_does_not_fail_the_restore() -> anyhow::Result<()> {
    let fixture = Fixture::new(10)?;
    let state = fixture.open()?;
    add_project(&state, "draft")?;
    let before = fixture.names();
    let dir = fixture.dir();
    restore_backup_core(&state, BACKUP_A, || {
        // 公開の後に、次に使える日時をすべてふさぐ。
        let last = format!("{PRE_RESTORE}99991230-235959999.db");
        fs::write(dir.join(last), b"last").expect("last name");
        for ms in 0..1000 {
            let name = format!("{PRE_RESTORE}99991231-000000{ms:03}.reserved");
            fs::write(dir.join(name), b"").expect("reserve");
        }
    })?;
    let restored: bool = with_db_state(&state, |db| {
        Ok(db.lock()?.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM projects WHERE id = 'draft')",
            [],
            |row| row.get(0),
        )?)
    })?;
    assert!(restored);
    let (_, automatic) = fixture.added_since(&before);
    assert_eq!(automatic.len(), 1, "{automatic:?}");
    assert!(fixture.holds_project(&automatic[0], "draft")?);
    close(state)?;
    Ok(())
}

#[test]
fn work_before_two_restores_in_a_row_is_still_kept() -> anyhow::Result<()> {
    // 書きかけの作業 → A を復元 → 違ったので B を復元 → 掃除。保持 5 本なら、古い A と B が外れ、
    // 作業の全体を持つ 1 回目の退避は残る。
    let fixture = Fixture::new(5)?;
    let state = fixture.open()?;
    add_project(&state, "draft")?;
    restore_backup_core(&state, BACKUP_A, || {})?;
    let first = fixture.restore_copies()?;
    std::thread::sleep(Duration::from_millis(3));
    restore_backup_core(&state, BACKUP_B, || {})?;
    close(state)?;
    assert!(fixture.restore_copies()?.len() > first.len());

    fixture.reopen_after_the_interval()?;
    let kept = fixture.names();
    assert_eq!(kept.len(), 5, "{kept:?}");
    assert!(!first.is_empty());
    for name in &first {
        assert!(kept.contains(name), "{name} / {kept:?}");
        assert!(fixture.holds_project(name, "draft")?, "{name}");
    }
    Ok(())
}

#[test]
fn repeated_restores_and_backups_stay_within_two_more_than_the_setting() -> anyhow::Result<()> {
    let keep = 2;
    let fixture = Fixture::new(keep)?;
    for _ in 0..3 {
        let state = fixture.open()?;
        restore_backup_core(&state, BACKUP_A, || {})?;
        // 掃除が日時の古い元の控えを消しても、次の復元で使えるように置き直す。
        close(state)?;
        fixture.reopen_after_the_interval()?;
        let kept = fixture.names();
        assert!(kept.len() <= keep + 2, "{kept:?}");
        fixture.put_back_backup_a()?;
    }
    // 復元の後に自動の世代が保持の本数だけ増えると、上限のちょうど「保持数＋2」になる。
    for _ in 0..keep + 1 {
        fixture.reopen_after_the_interval()?;
        let kept = fixture.names();
        assert!(kept.len() <= keep + 2, "{kept:?}");
    }
    let kept = fixture.names();
    assert_eq!(kept.len(), keep + 2, "{kept:?}");
    assert_eq!(fixture.restore_copies()?.len(), 2, "{kept:?}");
    Ok(())
}

#[test]
fn both_restore_copies_carry_the_restore_name_and_can_be_restored() -> anyhow::Result<()> {
    let fixture = Fixture::new(10)?;
    let before = fixture.names();
    let state = fixture.open()?;
    add_project(&state, "draft")?;
    restore_backup_core(&state, BACKUP_A, || {})?;
    let added: Vec<String> = fixture
        .names()
        .into_iter()
        .filter(|name| !before.contains(name))
        .collect();
    assert_eq!(added.len(), 2, "{added:?}");
    assert!(
        added.iter().all(|name| name.starts_with(PRE_RESTORE)),
        "{added:?}"
    );
    let gz = added
        .iter()
        .find(|name| name.ends_with(".db.gz"))
        .expect("gzip safety copy");

    std::thread::sleep(Duration::from_millis(3));
    restore_backup_core(&state, gz, || {})?;
    let title: String = with_db_state(&state, |db| {
        Ok(db
            .lock()?
            .query_row("SELECT title FROM projects WHERE id = 'draft'", [], |row| {
                row.get(0)
            })?)
    })?;
    assert_eq!(title, "draft");
    close(state)?;

    // Safe Mode の候補にも、自動の世代と復元前の退避がすべて出る。
    let candidates = list_candidates_for_workspace(&fixture.ws)?;
    assert_eq!(candidates.len(), fixture.names().len());
    assert!(candidates
        .iter()
        .all(|candidate| candidate.kind == RecoveryCandidateKind::AutomaticBackup));
    Ok(())
}

const BACKUP_A: &str = "grimodex-20200101-010101000.db.gz";
const BACKUP_B: &str = "grimodex-20200102-010101000.db.gz";

/// 控え A と B を持つワークスペース。控えの更新日時を古くして開き直すと、自動バックアップが 1 回走る。
struct Fixture {
    root: PathBuf,
    ws: PathBuf,
    global: GlobalSettingsPath,
}

impl Fixture {
    fn new(keep: usize) -> anyhow::Result<Self> {
        let root = std::env::temp_dir().join(format!("rotation-{}", uuid::Uuid::new_v4()));
        let ws = root.join("workspace");
        fs::create_dir_all(ws.join("backups"))?;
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
        let db = Database::new(&ws.join("grimodex.db"))?;
        db.migrate()?;
        db.backup_to(&ws.join("backups").join(BACKUP_A))?;
        db.backup_to(&ws.join("backups").join(BACKUP_B))?;
        fs::copy(ws.join("backups").join(BACKUP_A), root.join(BACKUP_A))?;
        Ok(Self { root, ws, global })
    }

    fn dir(&self) -> PathBuf {
        self.ws.join("backups")
    }

    fn put_back_backup_a(&self) -> anyhow::Result<()> {
        fs::copy(self.root.join(BACKUP_A), self.dir().join(BACKUP_A))?;
        Ok(())
    }

    fn open(&self) -> anyhow::Result<WorkspaceState> {
        let state = WorkspaceState {
            inner: Mutex::new(None),
            safe_mode: Default::default(),
            switching: WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: Mutex::new(Default::default()),
        };
        let mut deps = OpenDeps {
            gs_path: &self.global,
            on_swapped: &mut || {},
        };
        let outcome = open_workspace_sync(&state, &mut deps, &self.ws.to_string_lossy())?;
        assert!(outcome.is_authority_published(), "{outcome:?}");
        Ok(state)
    }

    fn names(&self) -> Vec<String> {
        list_backups_in(&self.dir())
            .into_iter()
            .map(|backup| backup.file_name)
            .collect()
    }

    /// 復元前の退避の名前（古い順）。
    fn restore_copies(&self) -> anyhow::Result<Vec<String>> {
        let mut names: Vec<String> = self
            .names()
            .into_iter()
            .filter(|name| name.starts_with(PRE_RESTORE))
            .collect();
        names.sort();
        Ok(names)
    }

    /// `before` の後に増えた名前。復元前の退避と、自動の世代に分けて返す。
    fn added_since(&self, before: &[String]) -> (Vec<String>, Vec<String>) {
        self.names()
            .into_iter()
            .filter(|name| !before.contains(name))
            .partition(|name| name.starts_with(PRE_RESTORE))
    }

    /// 日時名の物をすべて間隔の外へ。復元前の退避も間隔に数えるので、両方を古くする。
    fn age_all(&self) -> anyhow::Result<()> {
        let elapsed = SystemTime::now() - Duration::from_secs(30 * 60);
        for name in self.names() {
            fs::File::options()
                .write(true)
                .open(self.dir().join(name))?
                .set_modified(elapsed)?;
        }
        Ok(())
    }

    fn reopen_after_the_interval(&self) -> anyhow::Result<()> {
        self.age_all()?;
        let before = self.names();
        let state = self.open()?;
        close(state)?;
        let added = self
            .names()
            .iter()
            .filter(|name| !before.contains(name))
            .count();
        assert_eq!(added, 1, "one automatic backup per reopen");
        Ok(())
    }

    /// 控えの中に、その作品があるか。
    fn holds_project(&self, name: &str, id: &str) -> anyhow::Result<bool> {
        let source = self.dir().join(name);
        let plain = self.root.join(format!("plain-{}.db", uuid::Uuid::new_v4()));
        if name.ends_with(".gz") {
            gunzip_file(&source, &plain)?;
        } else {
            fs::copy(&source, &plain)?;
        }
        Ok(rusqlite::Connection::open(plain)?.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
            [id],
            |row| row.get(0),
        )?)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

/// 閉じて、`state` を捨てる。閉じた `state` は捨てるまで作品の保守の鍵を持つので、残したまま
/// 同じ作品を開き直して閉じると、自分の鍵を待ち続ける。
fn close(state: WorkspaceState) -> anyhow::Result<()> {
    shutdown_workspace_storage(&state)?;
    Ok(())
}

fn add_project(state: &WorkspaceState, id: &str) -> anyhow::Result<()> {
    with_db_state(state, |db| {
        db.lock()?
            .execute("INSERT INTO projects(id, title) VALUES(?1, ?1)", [id])?;
        Ok(())
    })?;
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
    let fixture = Fixture::new(keep)?;
    {
        let state = fixture.open()?;
        for _ in 0..restore_count {
            restore_backup_core(&state, BACKUP_A, || {})?;
            // 復元前の退避の名前（ミリ秒）が重ならないように間を空ける。
            std::thread::sleep(Duration::from_millis(3));
        }
        add_project(&state, "later")?;
        close(state)?;
    }
    if open_inside_interval {
        let state = fixture.open()?;
        close(state)?;
    }
    let before = fixture.names();
    let plain_copies = before
        .iter()
        .filter(|name| name.starts_with(PRE_RESTORE) && name.ends_with(".db"))
        .count();
    assert_eq!(plain_copies, restore_count, "{before:?}");
    fixture.reopen_after_the_interval()?;

    let kept = fixture.names();
    let new_copy = kept
        .iter()
        .find(|name| !before.contains(name) && name.ends_with(".db.gz"))
        .expect("new automatic backup");
    assert!(fixture.holds_project(new_copy, "later")?, "{kept:?}");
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
