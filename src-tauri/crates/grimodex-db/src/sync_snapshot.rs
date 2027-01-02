//! クラウド同期で渡す写しと、「前回から書いたか」を見分けるハッシュ（ADR 017 §4）。
//!
//! 作品を開くだけでも書込み連番は進むので、連番の違いは「書いた」を意味しない。
//! 連番が違う時にだけ、作品の表の内容をここで比べる。
//!
//! 除く表と設定だけを名指しし、残りは全部含める。分類を忘れた表は含まれるので、
//! 「書いた」側に倒れて余分に尋ねるだけで済む。全表の分類は
//! `tests/sync_snapshot.rs` が固定する。
//!
//! ハッシュは同じ端末の中で前回の値と比べるための物で、端末の間では比べない。
//! 写しからは実行中の AI の途中経過を除くので、受け取った側の値は送った側と一致しない
//! ことがある。

use std::path::Path;

use grimodex_core::write_clock::{clock_target_tables, quote_identifier};
use rusqlite::{types::ValueRef, Connection};
use sha2::{Digest, Sha256};

use crate::{write_clock::DbClock, Database, SnapshotCopy};

/// ハッシュの規則の版。除く表や並べ方を変える時に上げる。控えの値と一致しなくなり、
/// 「書いた」側に倒れる。
const DIGEST_DOMAIN: &[u8] = b"grimodex-sync-content:v1";

/// 変わっても「書いた」に数えない表。FTS の仮想表と影の表、`sqlite_*`、連番と系譜の表は
/// [`clock_target_tables`] が最初から含まない。
pub const SYNC_IGNORED_TABLES: &[&str] = &[
    // 検索の索引と埋め込み。本文から作り直せる。
    "chat_message_chunks",
    "codex_chunks",
    "codex_fts_dirty",
    "event_chunks",
    "fts_meta",
    "narrative_nir1_chronicle_vectors",
    "narrative_semantic_index_metadata",
    "scene_chunks",
    // 本文から作り直せる集計。
    "scene_beat_pov_cache",
    "scene_codex_mentions",
    // 開いた時の保守が古い行を消す記録。行が増える時は、元の表も変わる。
    // ただし採用しなかった生成の記録だけが増えた時は、「書いた」に数えない。
    "chat_message_prompts",
    "generation_logs",
    "undo_journal",
    // 保守と鮮度の記録。作者の判断を持つ表（narrative_maintenance_attention、
    // narrative_structure_health_findings）は除かない。
    "narrative_change_cursors",
    "narrative_change_sets",
    "narrative_consumer_freshness",
    "narrative_dependency_edge_states",
    "narrative_maintenance_finding_lifecycle",
    "narrative_maintenance_finding_observations",
    "narrative_maintenance_repair_leases",
    "narrative_maintenance_wake_outbox",
    "narrative_projection_freshness",
    "narrative_semantic_epochs",
];

/// 表の一部の行だけを除く条件。表示の状態と内部の目印だけの設定と、作品を開くだけで
/// main の保守が足す実行の記録は、作者が書いた物や頼んだ物と同じ表にある。
///
/// 除く `run_kind` は名指しする。新しい種類と、親の見つからない行は「書いた」に数える。
fn row_filter(table: &str) -> &'static str {
    match table {
        "app_settings" => {
            " WHERE key <> 'workspace.lastActiveProjectId'
                AND key NOT GLOB 'fts.*' AND key NOT GLOB 'internal.*'"
        }
        "project_settings" => {
            " WHERE key NOT IN ('editor.tabState', 'grid.containerId')
                AND key NOT GLOB 'internal.*'"
        }
        "narrative_extraction_runs" => {
            " WHERE run_kind NOT IN ('dependency-verify', 'dependency-repair',
                'freshness-evaluation', 'semantic-index-rebuild')"
        }
        "narrative_extraction_tasks" => {
            " WHERE NOT EXISTS (SELECT 1 FROM main.narrative_extraction_runs AS run
                WHERE run.id = narrative_extraction_tasks.run_id
                  AND run.run_kind IN ('dependency-verify', 'dependency-repair',
                    'freshness-evaluation', 'semantic-index-rebuild'))"
        }
        "narrative_extraction_attempts" => {
            " WHERE NOT EXISTS (SELECT 1 FROM main.narrative_extraction_tasks AS task
                JOIN main.narrative_extraction_runs AS run ON run.id = task.run_id
                WHERE task.id = narrative_extraction_attempts.task_id
                  AND run.run_kind IN ('dependency-verify', 'dependency-repair',
                    'freshness-evaluation', 'semantic-index-rebuild'))"
        }
        _ => "",
    }
}

/// ある時点の DB の連番と、作品の表のハッシュ。2 つは同じ時点の値である。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncContentState {
    pub clock: DbClock,
    /// SHA-256（小文字の 16 進）。
    pub content_digest: String,
}

/// 書き出した写しと、その元になった DB の状態。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SyncSnapshot {
    pub state: SyncContentState,
    pub schema_version: i64,
    /// 書き出したファイルの大きさ。
    pub byte_length: u64,
}

fn field(hash: &mut Sha256, tag: u8, bytes: &[u8]) {
    hash.update([tag]);
    hash.update((bytes.len() as u64).to_be_bytes());
    hash.update(bytes);
}

/// 作品の表の内容のハッシュ。行は主キーの順に読む。主キーのない表は全列の順に読む
/// （rowid は VACUUM で変わるので使わない）。
fn content_digest(conn: &Connection) -> anyhow::Result<String> {
    let mut hash = Sha256::new();
    field(&mut hash, b'D', DIGEST_DOMAIN);
    let mut info = conn.prepare(
        "SELECT name, pk > 0 FROM pragma_table_info(?1, 'main') ORDER BY pk = 0, pk, cid",
    )?;
    for name in clock_target_tables(conn)? {
        if SYNC_IGNORED_TABLES.contains(&name.as_str()) {
            continue;
        }
        field(&mut hash, b'T', name.as_bytes());
        let (mut columns, mut keys) = (Vec::new(), 0usize);
        let mut meta = info.query([&name])?;
        while let Some(column) = meta.next()? {
            let column_name: String = column.get(0)?;
            field(&mut hash, b'C', column_name.as_bytes());
            columns.push(quote_identifier(&column_name));
            keys += usize::from(column.get::<_, bool>(1)?);
        }
        anyhow::ensure!(!columns.is_empty(), "SYNC_DIGEST_TABLE_UNREADABLE: {name}");
        let order = if keys == 0 {
            columns.join(",")
        } else {
            columns[..keys].join(",")
        };
        let mut statement = conn.prepare(&format!(
            "SELECT {} FROM main.{}{} ORDER BY {order}",
            columns.join(","),
            quote_identifier(&name),
            row_filter(&name),
        ))?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            for index in 0..columns.len() {
                match row.get_ref(index)? {
                    ValueRef::Null => field(&mut hash, b'n', &[]),
                    ValueRef::Integer(value) => field(&mut hash, b'i', &value.to_be_bytes()),
                    ValueRef::Real(value) => field(&mut hash, b'r', &value.to_be_bytes()),
                    ValueRef::Text(value) => field(&mut hash, b't', value),
                    ValueRef::Blob(value) => field(&mut hash, b'b', value),
                }
            }
        }
    }
    Ok(hex::encode(hash.finalize()))
}

fn content_state(conn: &Connection) -> anyhow::Result<SyncContentState> {
    Ok(SyncContentState {
        clock: crate::write_clock::read_db_clock(conn)?,
        content_digest: content_digest(conn)?,
    })
}

/// 誰も開いていない DB ファイルの状態を読む。
pub(crate) fn read_content_state_at(path: &Path) -> anyhow::Result<SyncContentState> {
    content_state(&Connection::open(path)?)
}

impl Database {
    /// 今の連番とハッシュを読む。DB の鎖は写しを取る間だけ持ち、計算の間は持たない。
    pub fn sync_content_state(&self) -> anyhow::Result<SyncContentState> {
        let copy = {
            let conn = self.lock_conn()?;
            SnapshotCopy::capture(&conn)?
        };
        content_state(&copy.0)
    }

    /// 同期で渡す写しを `dest` に書き、同じ時点の連番とハッシュを返す。
    ///
    /// 中身は自動バックアップと同じで、作り直せる索引と、実行中の AI の途中経過を除く。
    /// 暗号化していない DB なので、置き場ではなく端末の作業フォルダへ書く。
    /// `dest` が既にあれば断る。失敗した時は何も残さない。
    pub fn sync_snapshot_to(&self, dest: &Path) -> anyhow::Result<SyncSnapshot> {
        anyhow::ensure!(
            dest.extension().and_then(|extension| extension.to_str()) != Some("gz"),
            "SYNC_SNAPSHOT_DESTINATION_INVALID: the snapshot must not be compressed"
        );
        anyhow::ensure!(
            std::fs::symlink_metadata(dest).is_err(),
            "SYNC_SNAPSHOT_DESTINATION_EXISTS"
        );
        let copy = {
            let conn = self.lock_conn()?;
            SnapshotCopy::capture(&conn)?
        };
        // 索引などを除く前に読む。次の比較の相手は、除く前の今の DB である。
        let state = content_state(&copy.0)?;
        let schema_version = copy
            .0
            .query_row("PRAGMA main.user_version", [], |row| row.get(0))?;
        copy.write_backup_image(dest)?;
        Ok(SyncSnapshot {
            state,
            schema_version,
            byte_length: std::fs::metadata(dest)?.len(),
        })
    }
}
