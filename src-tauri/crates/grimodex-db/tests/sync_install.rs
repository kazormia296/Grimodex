//! クラウド同期の取込み（ADR 017 §2・§4・§9）。2 台の端末を、実際の開く手順で動かす。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use grimodex_db::open::{open_workspace_sync, shutdown_workspace_storage, OpenDeps};
use grimodex_db::state::{with_db_state, GlobalSettingsPath, WorkspaceState};
use grimodex_db::sync_install::{
    create_workspace_from_sync_image, install_sync_image, keep_declined_sync_image,
    DisplacedDatabase, SyncImage, SyncInstalled,
};
use grimodex_db::sync_snapshot::SyncContentState;
use grimodex_db::write_clock::DbClock;
use grimodex_db::WorkspaceLifecycleCompatibilityView;
use rusqlite::Connection;
use sha2::{Digest, Sha256};

const MARKED_BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"雨が降る","marks":[{"type":"authorship","attrs":{"source":"ai"}}]}]}]}"#;

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("grimodex-sync-in-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create test directory");
        Self(dir)
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 開いたワークスペース。
struct Device {
    root: PathBuf,
    state: WorkspaceState,
}

impl Device {
    fn open(root: PathBuf) -> Self {
        let state = WorkspaceState {
            inner: Mutex::new(None),
            safe_mode: Default::default(),
            switching: WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: Mutex::new(Default::default()),
        };
        let gs_path = GlobalSettingsPath {
            path: root.with_extension("settings.json"),
            write_lock: Mutex::new(()),
        };
        let mut on_swapped = || {};
        let mut deps = OpenDeps {
            gs_path: &gs_path,
            on_swapped: &mut on_swapped,
        };
        open_workspace_sync(&state, &mut deps, &root.to_string_lossy()).expect("open workspace");
        Self { root, state }
    }

    fn reopen(self) -> Self {
        let Self { root, state } = self;
        shutdown_workspace_storage(&state).expect("shutdown");
        drop(state);
        Self::open(root)
    }

    fn run(&self, sql: &str) {
        with_db_state(&self.state, |db| {
            db.with_conn(|conn| Ok(conn.execute_batch(sql)?))
        })
        .expect("write");
    }

    fn write_scene(&self, title: &str) {
        self.run(&format!(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
             VALUES ('scene-1', 'default-project', 'scene', '{title}', '{MARKED_BODY}')
             ON CONFLICT(id) DO UPDATE SET title = excluded.title;
             INSERT OR IGNORE INTO authorship_spans (id, node_id, from_pos, to_pos, source)
             VALUES ('span-1', 'scene-1', 1, 5, 'ai');"
        ));
    }

    fn title(&self) -> Option<String> {
        with_db_state(&self.state, |db| db.with_conn(|conn| Ok(title(conn)))).expect("read")
    }

    fn content(&self) -> SyncContentState {
        with_db_state(&self.state, |db| db.sync_content_state()).expect("content state")
    }

    /// 写しを作業フォルダへ書き、そのハッシュと返す。
    fn send(&self, dest: &Path) -> String {
        with_db_state(&self.state, |db| db.sync_snapshot_to(dest)).expect("snapshot");
        sha256(dest)
    }

    fn install(
        &self,
        path: &Path,
        plain_sha256: &str,
        expected: &DbClock,
        displaced: DisplacedDatabase,
    ) -> Result<SyncInstalled, String> {
        let guard = self.state.open_lock.lock().expect("open lock");
        install_sync_image(
            &self.state,
            &guard,
            SyncImage { path, plain_sha256 },
            expected,
            displaced,
            || {},
        )
        .map_err(|error| error.to_string())
    }

    fn receive(&self, path: &Path, displaced: DisplacedDatabase) -> SyncInstalled {
        self.install(path, &sha256(path), &self.content().clock, displaced)
            .expect("install")
    }

    fn backups(&self, prefix: &str) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(self.root.join("backups"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(prefix))
            .collect();
        names.sort();
        names
    }

    /// 断った後に、作りかけの物が残っていない。
    fn assert_untouched(&self, expected_title: &str) {
        assert_eq!(self.title().as_deref(), Some(expected_title));
        assert!(self.backups("grimodex-pre-sync-").is_empty());
        assert!(self.backups("grimodex-sync-kept-").is_empty());
        assert!(self.backups(".restore-session").is_empty());
        let leftovers: Vec<_> = std::fs::read_dir(&self.root)
            .expect("read root")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }
}

fn title(conn: &Connection) -> Option<String> {
    conn.query_row("SELECT title FROM tree_nodes WHERE id='scene-1'", [], |r| {
        r.get(0)
    })
    .ok()
}

fn sha256(path: &Path) -> String {
    hex::encode(Sha256::digest(std::fs::read(path).expect("read image")))
}

/// 送った端末と受け取る端末。受け取る側には、別の題の同じ場面がある。
fn pair(dir: &TestDir) -> (Device, Device, PathBuf) {
    let sender = Device::open(dir.0.join("sender"));
    sender.write_scene("送る側");
    let image = dir.0.join("incoming.db");
    sender.send(&image);
    let receiver = Device::open(dir.0.join("receiver"));
    receiver.write_scene("受ける側");
    (sender, receiver, image)
}

#[test]
fn receiving_moves_bodies_and_provenance_and_is_not_counted_as_writing() {
    let dir = TestDir::new();
    let (sender, receiver, image) = pair(&dir);
    let before = receiver.content();
    let installed = receiver.receive(&image, DisplacedDatabase::Superseded);

    assert_eq!(receiver.title().as_deref(), Some("送る側"));
    let rows = |device: &Device| {
        with_db_state(&device.state, |db| {
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT n.content, s.from_pos, s.to_pos, s.source FROM tree_nodes n
                      JOIN authorship_spans s ON s.node_id = n.id",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, i64>(2)?,
                            row.get::<_, String>(3)?,
                        ))
                    },
                )?)
            })
        })
        .expect("read rows")
    };
    assert_eq!(rows(&receiver), rows(&sender));
    assert_ne!(installed.state.clock.lineage, before.clock.lineage);
    assert_eq!(
        receiver.content().content_digest,
        installed.state.content_digest
    );

    // 今まで使っていた DB は、そのまま開ける形で残る。
    let displaced = receiver
        .root
        .join("backups")
        .join(&installed.displaced_file_name);
    let old = Connection::open(displaced).expect("open displaced");
    assert_eq!(title(&old).as_deref(), Some("受ける側"));
    drop(old);

    // 開き直しても「書いた」にならず、1 文字でも直せば「書いた」になる。
    let receiver = receiver.reopen();
    assert_eq!(
        receiver.content().content_digest,
        installed.state.content_digest
    );
    let source = with_db_state(&receiver.state, |db| db.installed_sync_source()).expect("source");
    assert_eq!(source, Some(sha256(&image)));
    receiver.write_scene("直した");
    assert_ne!(
        receiver.content().content_digest,
        installed.state.content_digest
    );
}

#[test]
fn anything_written_after_the_check_stops_the_install() {
    let dir = TestDir::new();
    let (_sender, receiver, image) = pair(&dir);
    let checked = receiver.content().clock;
    receiver.write_scene("確認の後に書いた");
    let error = receiver
        .install(
            &image,
            &sha256(&image),
            &checked,
            DisplacedDatabase::Declined,
        )
        .expect_err("must refuse");
    assert!(error.contains("SYNC_LIVE_CHANGED"), "{error}");
    receiver.assert_untouched("確認の後に書いた");
    // 断った後も書き続けられ、確かめ直せば受け取れる。
    receiver.write_scene("もう一度");
    receiver.receive(&image, DisplacedDatabase::Declined);
    assert_eq!(receiver.title().as_deref(), Some("送る側"));
}

#[test]
fn unverified_images_never_reach_the_live_database() {
    let dir = TestDir::new();
    let (_sender, receiver, image) = pair(&dir);
    let clock = receiver.content().clock;
    let attempt = |path: &Path, digest: &str| {
        receiver
            .install(path, digest, &clock, DisplacedDatabase::Superseded)
            .expect_err("must refuse")
    };
    let error = attempt(&image, &"0".repeat(64));
    assert!(error.contains("SYNC_IMAGE_DIGEST_MISMATCH"), "{error}");
    let error = attempt(&dir.0.join("missing.db"), &"0".repeat(64));
    assert!(error.contains("SYNC_IMAGE_UNREADABLE"), "{error}");
    assert!(!error.contains("missing.db"), "{error}");

    let garbage = dir.0.join("garbage.db");
    std::fs::write(&garbage, b"not a database").expect("garbage");
    attempt(&garbage, &sha256(&garbage));
    let newer = dir.0.join("newer.db");
    std::fs::copy(&image, &newer).expect("copy");
    Connection::open(&newer)
        .and_then(|conn| conn.pragma_update(None, "user_version", 9_999))
        .expect("raise schema");
    attempt(&newer, &sha256(&newer));
    #[cfg(unix)]
    {
        let link = dir.0.join("link.db");
        std::os::unix::fs::symlink(&image, &link).expect("symlink");
        let error = attempt(&link, &sha256(&image));
        assert!(error.contains("SYNC_IMAGE_UNREADABLE"), "{error}");
    }
    receiver.assert_untouched("受ける側");
}

#[test]
fn another_app_using_the_database_stops_the_install() {
    let dir = TestDir::new();
    let (_sender, receiver, image) = pair(&dir);
    let clock = receiver.content().clock;
    let other = Connection::open(receiver.root.join("grimodex.db")).expect("open other");
    assert_eq!(title(&other).as_deref(), Some("受ける側"));
    let error = receiver
        .install(
            &image,
            &sha256(&image),
            &clock,
            DisplacedDatabase::Superseded,
        )
        .expect_err("must refuse");
    assert!(error.contains("WORKSPACE_DATABASE_IN_USE"), "{error}");
    receiver.assert_untouched("受ける側");
    drop(other);
    receiver.receive(&image, DisplacedDatabase::Superseded);
}

#[test]
fn nothing_is_replaced_when_the_current_database_cannot_be_kept() {
    let dir = TestDir::new();
    let (_sender, receiver, image) = pair(&dir);
    let clock = receiver.content().clock;
    let backups = receiver.root.join("backups");
    // 開いた時の自動バックアップが終わるのを待ち、フォルダをファイルに替える。
    for _ in 0..200 {
        if receiver
            .backups("grimodex-")
            .iter()
            .any(|name| name.ends_with(".db.gz"))
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    std::fs::remove_dir_all(&backups).expect("remove backups");
    std::fs::write(&backups, b"a file where the folder should be").expect("block backups");
    receiver
        .install(
            &image,
            &sha256(&image),
            &clock,
            DisplacedDatabase::Superseded,
        )
        .expect_err("must refuse");
    assert_eq!(receiver.title().as_deref(), Some("受ける側"));
}

#[test]
fn declined_sides_are_kept_forever_and_plain_receipts_keep_the_newest_two() {
    let dir = TestDir::new();
    let (sender, receiver, first) = pair(&dir);
    let kept = receiver.receive(&first, DisplacedDatabase::Declined);
    assert!(kept.displaced_file_name.starts_with("grimodex-sync-kept-"));

    let mut receipts = Vec::new();
    for round in 0..4 {
        sender.write_scene(&format!("{round} 回目"));
        let image = dir.0.join(format!("round-{round}.db"));
        sender.send(&image);
        receipts.push(
            receiver
                .receive(&image, DisplacedDatabase::Superseded)
                .displaced_file_name,
        );
    }
    assert_eq!(receiver.backups("grimodex-pre-sync-"), receipts[2..]);

    let declined = keep_declined_sync_image(
        &receiver.root,
        SyncImage {
            path: &first,
            plain_sha256: &sha256(&first),
        },
    )
    .expect("keep declined");
    assert!(declined.ends_with(".db.gz"));
    let mut expected = vec![kept.displaced_file_name, declined.clone()];
    expected.sort();
    assert_eq!(receiver.backups("grimodex-sync-kept-"), expected);
    // 復元の一覧に出て、選べば読める。
    let listed: Vec<String> = grimodex_db::backup_restore::list_backups(&receiver.state)
        .expect("list")
        .into_iter()
        .map(|backup| backup.file_name)
        .collect();
    assert!(expected.iter().all(|name| listed.contains(name)));
    grimodex_db::backup_restore::restore_backup_core(&receiver.state, &declined, || {})
        .expect("restore declined");
    assert_eq!(receiver.title().as_deref(), Some("送る側"));

    let refused = keep_declined_sync_image(
        &receiver.root,
        SyncImage {
            path: &first,
            plain_sha256: &"0".repeat(64),
        },
    );
    assert!(refused.is_err());
    assert_eq!(receiver.backups("grimodex-sync-kept-"), expected);
}

#[test]
fn a_new_workspace_takes_over_the_id_and_only_an_empty_folder_is_used() {
    let dir = TestDir::new();
    let (sender, receiver, image) = pair(&dir);
    let digest = sha256(&image);
    let workspace_id = |root: &Path| -> String {
        let text = std::fs::read_to_string(root.join(".grimodex/workspace.json")).expect("meta");
        let meta: serde_json::Value = serde_json::from_str(&text).expect("json");
        meta["id"].as_str().expect("id").to_string()
    };
    let id = workspace_id(&sender.root);
    let create = |target: &Path, id: &str, plain_sha256: &str| {
        create_workspace_from_sync_image(
            target,
            id,
            SyncImage {
                path: &image,
                plain_sha256,
            },
        )
        .map_err(|error| error.to_string())
    };
    let empty = dir.0.join("empty");
    std::fs::create_dir(&empty).expect("empty folder");
    for target in [empty, dir.0.join("new/folder")] {
        let state = create(&target, &id, &digest).expect("create");
        assert_eq!(workspace_id(&target), id);
        let device = Device::open(target);
        assert_eq!(device.title().as_deref(), Some("送る側"));
        assert_eq!(device.content().content_digest, state.content_digest);
    }

    let error = create(&receiver.root, &id, &digest).expect_err("occupied");
    assert!(error.contains("SYNC_TARGET_NOT_EMPTY"), "{error}");
    assert_eq!(receiver.title().as_deref(), Some("受ける側"));
    let fresh = dir.0.join("fresh");
    create(&fresh, "a\nb", &digest).expect_err("bad id");
    assert!(!fresh.exists());
    create(&fresh, &id, &"0".repeat(64)).expect_err("bad digest");
    assert!(!fresh.join("grimodex.db").exists());
    assert!(!fresh.join(".grimodex/workspace.json").exists());
}

/// 入替えの各段で失敗しても、今の DB が使え続ける。
#[cfg(feature = "test-failpoints")]
#[test]
fn a_failure_at_any_step_leaves_the_current_database_in_use() {
    use grimodex_db::backup_restore::RestoreFailpoint;
    use grimodex_db::sync_install::install_sync_image_with_failpoint;

    for failpoint in [
        RestoreFailpoint::BeforeRestoreEpochMint,
        RestoreFailpoint::AfterRestoreEpochMint,
        RestoreFailpoint::AfterRollbackSnapshot,
        RestoreFailpoint::AfterLiveSeal,
        RestoreFailpoint::FailAtomicReplace,
        RestoreFailpoint::AfterReplace,
    ] {
        let dir = TestDir::new();
        let (_sender, receiver, image) = pair(&dir);
        let clock = receiver.content().clock;
        let digest = sha256(&image);
        {
            let guard = receiver.state.open_lock.lock().expect("open lock");
            install_sync_image_with_failpoint(
                &receiver.state,
                &guard,
                SyncImage {
                    path: &image,
                    plain_sha256: &digest,
                },
                &clock,
                DisplacedDatabase::Declined,
                failpoint,
            )
            .expect_err("failpoint");
        }
        if matches!(
            failpoint,
            RestoreFailpoint::BeforeRestoreEpochMint
                | RestoreFailpoint::AfterRestoreEpochMint
                | RestoreFailpoint::AfterRollbackSnapshot
        ) {
            receiver.assert_untouched("受ける側");
        }
        let root = receiver.root.clone();
        let _ = shutdown_workspace_storage(&receiver.state);
        drop(receiver);
        let conn = Connection::open(root.join("grimodex.db")).expect("open live");
        assert_eq!(title(&conn).as_deref(), Some("受ける側"), "{failpoint:?}");
    }
}
