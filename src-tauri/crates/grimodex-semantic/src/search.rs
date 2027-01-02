//! Step 7: 本文セマンティック検索の実行系。
//!
//! 設計: temp/semantic-prose-search-context.md §2.4, §3.5。
//!
//! 構成:
//! - `SearchCache`: scene_id 単位の in-memory embedding キャッシュ。
//!   `Arc<Vec<CachedChunk>>` を保持し、ロック保持時間を短くする。
//! - `load_scene_chunks_from_db`: `scene_chunks` + `tree_nodes` JOIN でチャンクと
//!   scene_title をまとめて取得し、f32 LE BLOB を `Vec<f32>` に decode。
//!   `model_id` / `embedding_dim` / `chunker_version` が一致するもののみ。
//! - `run_search`: pure logic オーケストレーション。Embedder には依存しない
//!   (query embedding は呼び出し側が用意する)。これにより本ファイル全体を
//!   `--no-default-features` でも build できる。
//! - `dot_product`: ruri-v3 は L2 正規化済み出力なので、ドット積 = コサイン。
//! - `apply_dialogue_penalty`: description_mode で `dialogue_ratio > 0.6` のとき
//!   `score *= 0.85`。
//!
//! Cache 無効化:
//! - シーン re-index 成功時: `cache.invalidate(scene_id)` でその scene のエントリを除く。
//! - workspace 切替時: `cache.clear()` で全消し (`open_workspace` で実施)。

#![allow(dead_code)]

use std::collections::{hash_map::Entry, HashMap};
use std::sync::{Arc, Mutex};

use crate::index::freshness::{checked_embedding, saved_scene, IndexSpec, SceneKey};
use anyhow::{anyhow, Result};
use rusqlite::params;
use serde::{Deserialize, Serialize};

use grimodex_db::Database;

/// 1 つのチャンクが in-memory に保持される形式。`embedding` は f32 配列に decode 済み。
#[derive(Debug, Clone)]
pub struct CachedChunk {
    pub scene_id: String,
    pub scene_title: String,
    pub content_hash: String,
    pub chunk_text: String,
    pub char_start: i64,
    pub char_end: i64,
    pub dialogue_ratio: f32,
    pub embedding: Vec<f32>,
}

/// 検索結果 1 件。frontend へ JSON で返す。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub index_key: SceneKey,
    pub scene_id: String,
    pub scene_title: String,
    pub chunk_text: String,
    pub char_start: i64,
    pub char_end: i64,
    pub score: f32,
    pub dialogue_ratio: f32,
}

/// scene_id 単位のキャッシュエントリ。`model_id` / `embedding_dim` /
/// `chunker_version` が現行と一致するときだけ hit とみなす。
/// アプリ更新でモデル識別子が変わっても、workspace を開き直さずに
/// 古い埋め込みベクトルを返さないためのガード。
#[derive(Debug, Clone)]
struct CacheEntry {
    model_id: String,
    embedding_dim: usize,
    chunker_version: String,
    chunks: Arc<Vec<CachedChunk>>,
}

#[derive(PartialEq)]
enum RepairStage {
    Scheduled,
    Started,
}

/// scene_id → キャッシュエントリ。
///
/// `Mutex` は std (spawn_blocking 内で使うため、tokio mutex の block_on を避ける)。
/// `Arc` を返すことで、cache hit 時にロックを早期 release してから scoring を行える。
pub struct SearchCache {
    inner: Mutex<HashMap<String, CacheEntry>>,
    attempted: Mutex<HashMap<(String, String, String), RepairStage>>,
}

impl Default for SearchCache {
    fn default() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
            attempted: Mutex::default(),
        }
    }
}

impl SearchCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// epoch をまたがず、失敗やキャッシュ追い出しでも再試行しない。
    pub(crate) fn request_repair(&self, project: &str, scene: &str, hash: &str) -> bool {
        self.attempted.lock().is_ok_and(|mut attempts| {
            let Entry::Vacant(slot) = attempts.entry((project.into(), scene.into(), hash.into()))
            else {
                return false;
            };
            slot.insert(RepairStage::Scheduled);
            true
        })
    }

    /// 検索からの予約と保存・起動からの直接実行が重なっても、自動補修は一度だけ。
    pub(crate) fn start_vector_repair(&self, project: &str, scene: &str, hash: &str) -> bool {
        self.attempted.lock().is_ok_and(|mut attempts| {
            attempts.insert(
                (project.into(), scene.into(), hash.into()),
                RepairStage::Started,
            ) != Some(RepairStage::Started)
        })
    }

    /// scene_id のキャッシュエントリを取り出す。識別子が一致しない stale エントリは
    /// ミス扱いにして除去する。
    pub fn get(
        &self,
        scene_id: &str,
        model_id: &str,
        embedding_dim: usize,
        chunker_version: &str,
    ) -> Result<Option<Arc<Vec<CachedChunk>>>> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|e| anyhow!("search cache lock poisoned: {e}"))?;
        let Some(entry) = guard.get(scene_id) else {
            return Ok(None);
        };
        if entry.model_id == model_id
            && entry.embedding_dim == embedding_dim
            && entry.chunker_version == chunker_version
        {
            return Ok(Some(entry.chunks.clone()));
        }
        guard.remove(scene_id);
        Ok(None)
    }

    pub fn put(
        &self,
        scene_id: String,
        model_id: String,
        embedding_dim: usize,
        chunker_version: String,
        chunks: Arc<Vec<CachedChunk>>,
    ) -> Result<()> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|e| anyhow!("search cache lock poisoned: {e}"))?;
        guard.insert(
            scene_id,
            CacheEntry {
                model_id,
                embedding_dim,
                chunker_version,
                chunks,
            },
        );
        Ok(())
    }

    /// scene_id 単位の無効化。`semantic_index_scene` 成功後に呼ぶ。
    pub fn invalidate(&self, scene_id: &str) -> Result<()> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|e| anyhow!("search cache lock poisoned: {e}"))?;
        guard.remove(scene_id);
        Ok(())
    }

    /// 全エントリ消去。workspace 切替時に呼ぶ。
    pub fn clear(&self) -> Result<()> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|e| anyhow!("search cache lock poisoned: {e}"))?;
        guard.clear();
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.inner.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// DB 読み出し
// ─────────────────────────────────────────────────────────────────────────────

/// 単一 scene の chunks を DB から読む。`model_id` / `embedding_dim` /
/// `chunker_version` が現行と一致する行だけ。BLOB は f32 LE flat → `Vec<f32>`。
pub fn load_scene_chunks_from_db(
    db: &Database,
    scene_id: &str,
    model_id: &str,
    embedding_dim: usize,
    chunker_version: &str,
) -> Result<Vec<CachedChunk>> {
    // 再索引では一部に破損があっても正常な断片を再利用できる。
    Ok(read_scene_chunks(db, scene_id, model_id, embedding_dim, chunker_version)?.0)
}

pub(crate) fn read_scene_chunks(
    db: &Database,
    scene_id: &str,
    model_id: &str,
    embedding_dim: usize,
    chunker_version: &str,
) -> Result<(Vec<CachedChunk>, bool)> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT sc.text, sc.char_start, sc.char_end, sc.dialogue_ratio,
                    sc.embedding, tn.title, sc.content_hash
             FROM scene_chunks sc
             JOIN tree_nodes tn ON sc.scene_id = tn.id
             WHERE sc.scene_id = ?
               AND sc.model_id = ?
               AND sc.embedding_dim = ?
               AND sc.chunker_version = ?
             ORDER BY sc.chunk_index",
        )?;
        let mut rows = stmt.query(params![
            scene_id,
            model_id,
            embedding_dim as i64,
            chunker_version
        ])?;
        let mut out = Vec::new();
        let mut damaged = false;
        while let Some(row) = rows.next()? {
            let Some(values) = checked_embedding(row.get_ref(4)?, embedding_dim) else {
                damaged = true;
                continue;
            };
            // 個々の壊れた候補だけを落とし、SQL 自体の失敗は伝播する。
            let (Ok(text), Ok(char_start), Ok(char_end), Ok(ratio), Ok(title), Ok(content_hash)) = (
                row.get(0),
                row.get(1),
                row.get(2),
                row.get::<_, f64>(3),
                row.get(5),
                row.get(6),
            ) else {
                continue;
            };
            out.push(CachedChunk {
                scene_id: scene_id.to_string(),
                scene_title: title,
                content_hash,
                chunk_text: text,
                char_start,
                char_end,
                dialogue_ratio: ratio as f32,
                embedding: values.iter().copied().map(f32::from_le_bytes).collect(),
            });
        }
        Ok((out, damaged))
    })
}

/// 仕様が違う行も補修の対象。ベクトルそのものは現行仕様のものだけを読む。
fn list_search_scene_ids(db: &Database, project_id: &str) -> Result<Vec<String>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT tn.id FROM tree_nodes tn
             WHERE tn.project_id = ? AND tn.node_type = 'scene' AND tn.archived_at IS NULL
             AND (tn.char_count > 0 OR EXISTS (SELECT 1 FROM scene_chunks sc WHERE sc.scene_id = tn.id))",
        )?;
        let rows = stmt.query_map([project_id], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    })
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneSearchResult {
    pub hits: Vec<SearchHit>,
    pub repair_scene_ids: Vec<String>,
}

/// Verify that an explicitly scoped scene belongs to the requested project.
/// This check must run before consulting the process-wide cache: scene ids are
/// caller input and a cached foreign scene must never cross the project
/// boundary.
pub fn scene_belongs_to_project(db: &Database, scene_id: &str, project_id: &str) -> Result<bool> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM tree_nodes \
             WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene')",
            params![scene_id, project_id],
            |row| row.get::<_, bool>(0),
        )?)
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// スコアリング
// ─────────────────────────────────────────────────────────────────────────────

/// ruri-v3 出力は L2 正規化済みなのでドット積 = コサイン類似度。
pub fn dot_product(a: &[f32], b: &[f32]) -> f32 {
    debug_assert_eq!(
        a.len(),
        b.len(),
        "dim mismatch ({} vs {})",
        a.len(),
        b.len()
    );
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

/// description_mode の dialogue 減点。設計: §3.5 (`score *= 0.85` if ratio > 0.6)。
pub fn apply_dialogue_penalty(score: f32, dialogue_ratio: f32, description_mode: bool) -> f32 {
    if description_mode && dialogue_ratio > 0.6 {
        score * 0.85
    } else {
        score
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// オーケストレーション
// ─────────────────────────────────────────────────────────────────────────────

/// 上位から現在行を照合し、古い候補を除いてから件数を制限する。
pub(crate) fn current_top_hits<'a, T, H>(
    mut scored: Vec<(f32, &'a T)>,
    limit: usize,
    mut current_hit: impl FnMut(f32, &'a T) -> Result<Option<H>>,
) -> Result<Vec<H>> {
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    scored
        .into_iter()
        .filter_map(|(score, chunk)| current_hit(score, chunk).transpose())
        .take(limit)
        .collect()
}

/// 検索本体。`query_embedding` は呼び出し側で算出する (Embedder 経由)。
///
/// 1. scope に応じて検索対象 scene 群を決定 (scene_scope=Some → 単一 scene、
///    None → project 全 scene のうち model/dim/chunker_version 一致)
/// 2. 各 scene を cache から取る or DB から load してキャッシュ
/// 3. 全 chunks をスコアリング (ドット積 + dialogue 減点)
/// 4. 降順 sort → Top-K
/// 5. `SearchHit` に変換して返す
#[allow(clippy::too_many_arguments)]
pub fn run_search(
    db: &Database,
    cache: &SearchCache,
    query_embedding: &[f32],
    project_id: &str,
    scene_scope: Option<&str>,
    limit: usize,
    description_mode: bool,
    model_id: &str,
    embedding_dim: usize,
    chunker_version: &str,
) -> Result<Vec<SearchHit>> {
    Ok(search_with_repairs(
        db,
        cache,
        query_embedding,
        project_id,
        scene_scope,
        limit,
        description_mode,
        IndexSpec {
            model: model_id,
            dim: embedding_dim,
            chunker: chunker_version,
        },
    )?
    .hits)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn search_with_repairs(
    db: &Database,
    cache: &SearchCache,
    query_embedding: &[f32],
    project_id: &str,
    scene_scope: Option<&str>,
    limit: usize,
    description_mode: bool,
    spec: IndexSpec<'_>,
) -> Result<SceneSearchResult> {
    let IndexSpec {
        model: model_id,
        dim: embedding_dim,
        chunker: chunker_version,
    } = spec;
    if query_embedding.len() != embedding_dim {
        return Err(anyhow!(
            "query_embedding dim {} != configured embedding_dim {}",
            query_embedding.len(),
            embedding_dim
        ));
    }
    if limit == 0 {
        return Ok(SceneSearchResult::default());
    }
    let mut repair_scene_ids = Vec::new();
    let mut check = |id: &str| -> Result<_> {
        let Some(scene) = saved_scene(db, project_id, id, scene_scope.is_some(), spec)? else {
            return Ok(None);
        };
        if let Some(key) = scene.current {
            return Ok(Some((scene.title, key)));
        }
        if cache.request_repair(project_id, id, &scene.hash) {
            repair_scene_ids.push(id.to_owned());
        }
        Ok(None)
    };

    // 1) 検索対象 scene_id リスト
    let scene_ids: Vec<String> = match scene_scope {
        Some(scene_id) => {
            if !scene_belongs_to_project(db, scene_id, project_id)? {
                return Err(anyhow!(
                    "scene_scope '{scene_id}' does not belong to project '{project_id}'"
                ));
            }
            vec![scene_id.to_string()]
        }
        None => list_search_scene_ids(db, project_id)?,
    };

    // 2) cache から取得 or DB load + cache put
    let mut chunk_groups: Vec<Arc<Vec<CachedChunk>>> = Vec::with_capacity(scene_ids.len());
    for scene_id in &scene_ids {
        let arc = match cache.get(scene_id, model_id, embedding_dim, chunker_version)? {
            Some(a) => a,
            None => {
                let (chunks, damaged) =
                    read_scene_chunks(db, scene_id, model_id, embedding_dim, chunker_version)?;
                // 空または一部破損なら、上位候補に残らなくても場面ごとに補修を判定する。
                if chunks.is_empty() || damaged {
                    check(scene_id)?;
                    continue;
                }
                let arc = Arc::new(chunks);
                cache.put(
                    scene_id.clone(),
                    model_id.to_string(),
                    embedding_dim,
                    chunker_version.to_string(),
                    arc.clone(),
                )?;
                arc
            }
        };
        chunk_groups.push(arc);
    }

    // 3) 全 chunks を query_embedding と比較。
    //    debug_assert で dim をガードしつつ、本番は不一致 chunk を skip (古い stale)。
    let mut scored: Vec<(f32, &CachedChunk)> = Vec::new();
    for group in &chunk_groups {
        for chunk in group.iter() {
            if chunk.embedding.len() != query_embedding.len() {
                continue;
            }
            let raw = dot_product(query_embedding, &chunk.embedding);
            let adjusted = apply_dialogue_penalty(raw, chunk.dialogue_ratio, description_mode);
            scored.push((adjusted, chunk));
        }
    }

    // 複数のチャンクが上位に入っても、本文の読み直しと hash 計算は場面ごとに一度。
    let mut scenes = HashMap::new();
    let hits = current_top_hits(scored, limit, |score, chunk| {
        let scene = match scenes.entry(chunk.scene_id.as_str()) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry.insert(check(&chunk.scene_id)?),
        };
        let Some((title, key)) = scene else {
            cache.invalidate(&chunk.scene_id)?;
            return Ok(None);
        };
        if key.content_hash != chunk.content_hash {
            // 索引の確定・無効化より後に旧チャンクが put された場合も読み直す。
            cache.invalidate(&chunk.scene_id)?;
            return Ok(None);
        }
        Ok(Some(SearchHit {
            index_key: key.clone(),
            scene_id: chunk.scene_id.clone(),
            scene_title: title.clone(),
            chunk_text: chunk.chunk_text.clone(),
            char_start: chunk.char_start,
            char_end: chunk.char_end,
            score,
            dialogue_ratio: chunk.dialogue_ratio,
        }))
    })?;
    Ok(SceneSearchResult {
        hits,
        repair_scene_ids,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::{compute_content_hash, upsert_scene_chunks, ChunkPayload};
    use rusqlite::params;

    const MODEL_ID: &str = "test/model";
    const CHUNKER_VERSION: &str = "test-chunker-v1";

    fn mem_db() -> Database {
        let db = crate::test_support::current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('p1', 'test project')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        db
    }

    fn seed_scene(db: &Database, scene_id: &str, title: &str, content: &str) {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes (
                    id, project_id, node_type, title, sort_order, content,
                    created_at, updated_at
                ) VALUES (?, 'p1', 'scene', ?, 'a0', ?, datetime('now'), datetime('now'))",
                params![scene_id, title, content],
            )?;
            Ok(())
        })
        .unwrap();
    }

    /// f32 ベクトルを L2 正規化した上で LE bytes に変換した ChunkPayload を作る。
    fn payload_from_vec(text: &str, dialogue_ratio: f32, vec: &[f32]) -> ChunkPayload {
        let mut v = vec.to_vec();
        let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        if norm > f32::EPSILON {
            for x in v.iter_mut() {
                *x /= norm;
            }
        }
        let mut bytes = Vec::with_capacity(v.len() * 4);
        for f in &v {
            bytes.extend_from_slice(&f.to_le_bytes());
        }
        ChunkPayload {
            text: text.to_string(),
            char_start: 0,
            char_end: text.chars().count() as i64,
            dialogue_ratio,
            embedding: bytes,
        }
    }

    fn unit_vec(dim: usize, hot: usize) -> Vec<f32> {
        let mut v = vec![0.0f32; dim];
        v[hot] = 1.0;
        v
    }

    // ── dot_product ──────────────────────────────────────────────────────

    #[test]
    fn dot_product_basic() {
        let a = [1.0, 0.0, 0.0];
        let b = [1.0, 0.0, 0.0];
        assert_eq!(dot_product(&a, &b), 1.0);

        let c = [0.0, 1.0, 0.0];
        assert_eq!(dot_product(&a, &c), 0.0);

        let d = [-1.0, 0.0, 0.0];
        assert_eq!(dot_product(&a, &d), -1.0);
    }

    // ── apply_dialogue_penalty ───────────────────────────────────────────

    #[test]
    fn dialogue_penalty_off_when_description_mode_false() {
        let s = apply_dialogue_penalty(0.9, 0.9, false);
        assert_eq!(s, 0.9);
    }

    #[test]
    fn dialogue_penalty_off_below_threshold() {
        // ratio が 0.6 を超えなければ減点なし
        let s = apply_dialogue_penalty(0.9, 0.6, true);
        assert_eq!(s, 0.9);
    }

    #[test]
    fn dialogue_penalty_applied_above_threshold() {
        let s = apply_dialogue_penalty(0.9, 0.7, true);
        assert!((s - 0.765).abs() < 1e-5, "0.9 * 0.85 = 0.765, got {s}");
    }

    // ── SearchCache ──────────────────────────────────────────────────────

    #[test]
    fn cache_get_returns_none_for_missing() {
        let cache = SearchCache::new();
        assert!(cache
            .get("nope", MODEL_ID, 4, CHUNKER_VERSION)
            .unwrap()
            .is_none());
    }

    #[test]
    fn cache_put_get_roundtrip() {
        let cache = SearchCache::new();
        let chunks = Arc::new(vec![CachedChunk {
            scene_id: "s1".into(),
            scene_title: "Scene".into(),
            content_hash: compute_content_hash("{}"),
            chunk_text: "text".into(),
            char_start: 0,
            char_end: 4,
            dialogue_ratio: 0.0,
            embedding: vec![0.1; 4],
        }]);
        cache
            .put(
                "s1".into(),
                MODEL_ID.to_string(),
                4,
                CHUNKER_VERSION.to_string(),
                chunks.clone(),
            )
            .unwrap();
        let got = cache
            .get("s1", MODEL_ID, 4, CHUNKER_VERSION)
            .unwrap()
            .expect("cache hit");
        assert_eq!(got.len(), 1);
    }

    #[test]
    fn cache_misses_when_model_id_differs_and_drops_stale_entry() {
        let cache = SearchCache::new();
        cache
            .put(
                "s1".into(),
                "old/model".to_string(),
                4,
                CHUNKER_VERSION.to_string(),
                Arc::new(vec![]),
            )
            .unwrap();
        assert!(cache
            .get("s1", MODEL_ID, 4, CHUNKER_VERSION)
            .unwrap()
            .is_none());
        // stale entry は lazy remove される。
        assert!(cache
            .get("s1", "old/model", 4, CHUNKER_VERSION)
            .unwrap()
            .is_none());
    }

    #[test]
    fn cache_invalidate_removes_entry() {
        let cache = SearchCache::new();
        cache
            .put(
                "s1".into(),
                MODEL_ID.to_string(),
                4,
                CHUNKER_VERSION.to_string(),
                Arc::new(vec![]),
            )
            .unwrap();
        assert!(cache
            .get("s1", MODEL_ID, 4, CHUNKER_VERSION)
            .unwrap()
            .is_some());
        cache.invalidate("s1").unwrap();
        assert!(cache
            .get("s1", MODEL_ID, 4, CHUNKER_VERSION)
            .unwrap()
            .is_none());
    }

    #[test]
    fn cache_clear_removes_all() {
        let cache = SearchCache::new();
        cache
            .put(
                "s1".into(),
                MODEL_ID.to_string(),
                4,
                CHUNKER_VERSION.to_string(),
                Arc::new(vec![]),
            )
            .unwrap();
        cache
            .put(
                "s2".into(),
                MODEL_ID.to_string(),
                4,
                CHUNKER_VERSION.to_string(),
                Arc::new(vec![]),
            )
            .unwrap();
        assert_eq!(cache.len(), 2);
        cache.clear().unwrap();
        assert_eq!(cache.len(), 0);
    }

    // ── load_scene_chunks_from_db ────────────────────────────────────────

    #[test]
    fn load_decodes_embedding_bytes_to_f32_vec() {
        let db = mem_db();
        let content = r#"{"type":"doc"}"#;
        seed_scene(&db, "s1", "Scene One", content);
        let hash = compute_content_hash(content);
        let payload = payload_from_vec("hello", 0.0, &[1.0, 0.0, 0.0, 0.0]);
        upsert_scene_chunks(&db, "s1", &hash, &[payload], MODEL_ID, 4, CHUNKER_VERSION).unwrap();

        let chunks = load_scene_chunks_from_db(&db, "s1", MODEL_ID, 4, CHUNKER_VERSION).unwrap();
        assert_eq!(chunks.len(), 1);
        let c = &chunks[0];
        assert_eq!(c.scene_id, "s1");
        assert_eq!(c.scene_title, "Scene One");
        assert_eq!(c.chunk_text, "hello");
        // L2 normalize で (1,0,0,0) → そのまま
        assert!((c.embedding[0] - 1.0).abs() < 1e-6);
        assert_eq!(c.embedding[1..], vec![0.0; 3]);
    }

    #[test]
    fn load_filters_by_model_id() {
        let db = mem_db();
        let content = r#"{"type":"doc"}"#;
        seed_scene(&db, "s1", "Scene", content);
        let hash = compute_content_hash(content);
        let payload = payload_from_vec("a", 0.0, &[1.0, 0.0, 0.0, 0.0]);
        upsert_scene_chunks(
            &db,
            "s1",
            &hash,
            &[payload],
            "old/model",
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        let got = load_scene_chunks_from_db(&db, "s1", MODEL_ID, 4, CHUNKER_VERSION).unwrap();
        assert!(got.is_empty(), "stale model_id chunks must be filtered out");
    }

    // ── run_search ───────────────────────────────────────────────────────

    fn seed_two_scenes_with_known_vectors(db: &Database) {
        // dim=4, 各シーンに 1 チャンク。
        // s1: [1,0,0,0] (description, ratio=0.0)
        // s2: [0,1,0,0] (dialogue,    ratio=0.9)
        let content_a = r#"{"type":"doc","v":"a"}"#;
        let content_b = r#"{"type":"doc","v":"b"}"#;
        seed_scene(db, "s1", "Scene One", content_a);
        seed_scene(db, "s2", "Scene Two", content_b);
        let hash_a = compute_content_hash(content_a);
        let hash_b = compute_content_hash(content_b);
        upsert_scene_chunks(
            db,
            "s1",
            &hash_a,
            &[payload_from_vec(
                "description text",
                0.0,
                &[1.0, 0.0, 0.0, 0.0],
            )],
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        upsert_scene_chunks(
            db,
            "s2",
            &hash_b,
            &[payload_from_vec(
                "dialogue text",
                0.9,
                &[0.0, 1.0, 0.0, 0.0],
            )],
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
    }

    #[test]
    fn search_ranks_by_cosine() {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);

        // query が s1 の embedding 方向
        let query = unit_vec(4, 0);
        let hits = run_search(
            &db,
            &cache,
            &query,
            "p1",
            None,
            5,
            false,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].scene_id, "s1");
        assert!(hits[0].score > hits[1].score);
        // s1 ベクトルとの一致なので score ≈ 1.0
        assert!((hits[0].score - 1.0).abs() < 1e-5);
        // s2 は直交なので 0.0
        assert!(hits[1].score.abs() < 1e-5);
    }

    #[test]
    fn reindex_search_checks_scene_content_and_uses_the_current_title() -> Result<()> {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        let query = unit_vec(4, 0);
        let search = |scope| {
            run_search(
                &db,
                &cache,
                &query,
                "p1",
                scope,
                1,
                false,
                MODEL_ID,
                4,
                CHUNKER_VERSION,
            )
        };
        assert_eq!(search(None)?[0].scene_id, "s1");
        db.with_conn(|conn| {
            conn.execute("UPDATE tree_nodes SET content = '{}' WHERE id = 's1'", [])?;
            conn.execute(
                "UPDATE tree_nodes SET title = 'Renamed' WHERE id = 's2'",
                [],
            )?;
            Ok(())
        })?;
        let hits = search(None)?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].scene_id, "s2");
        assert_eq!(hits[0].scene_title, "Renamed");
        cache.clear()?;
        assert!(search(Some("s1"))?.is_empty());
        Ok(())
    }

    fn search_first_axis(
        db: &Database,
        cache: &SearchCache,
        scope: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        run_search(
            db,
            cache,
            &unit_vec(4, 0),
            "p1",
            scope,
            limit,
            false,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
    }

    #[test]
    fn freshness_unreadable_scene_does_not_hide_the_next_hit() -> Result<()> {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        db.with_conn(|conn| {
            conn.execute("UPDATE tree_nodes SET content = x'ff' WHERE id = 's1'", [])?;
            Ok(())
        })?;
        assert_eq!(search_first_axis(&db, &cache, None, 1)?[0].scene_id, "s2");
        Ok(())
    }

    #[test]
    fn freshness_unreadable_chunk_does_not_hide_the_next_hit() -> Result<()> {
        let db = mem_db();
        seed_two_scenes_with_known_vectors(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE scene_chunks SET embedding = x'ff' WHERE scene_id = 's1'",
                [],
            )?;
            Ok(())
        })?;
        let hits = search_first_axis(&db, &SearchCache::new(), None, 1)?;
        assert_eq!(hits[0].scene_id, "s2");
        Ok(())
    }

    #[test]
    fn freshness_project_search_repairs_an_incompatible_model_only_once() -> Result<()> {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE scene_chunks SET model_id = 'other' WHERE scene_id='s1'",
                [],
            )?;
            Ok(())
        })?;
        let search = || {
            search_with_repairs(
                &db,
                &cache,
                &unit_vec(4, 0),
                "p1",
                None,
                2,
                false,
                IndexSpec {
                    model: MODEL_ID,
                    dim: 4,
                    chunker: CHUNKER_VERSION,
                },
            )
        };
        assert_eq!(search()?.repair_scene_ids, ["s1"]);
        assert!(search()?.repair_scene_ids.is_empty());
        Ok(())
    }

    #[test]
    fn freshness_scoped_cache_cannot_bypass_a_replaced_spec() -> Result<()> {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        let search = || search_first_axis(&db, &cache, Some("s1"), 1);
        assert_eq!(search()?.len(), 1);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE scene_chunks SET model_id = 'other' WHERE scene_id = 's1'",
                [],
            )?;
            Ok(())
        })?;
        assert!(search()?.is_empty());
        Ok(())
    }

    #[test]
    fn reindex_reopen_repairs_all_chunks_after_a_missed_save() -> Result<()> {
        let db = mem_db();
        let status = || crate::index::collect_index_status(&db, "p1", MODEL_ID, 4, CHUNKER_VERSION);
        let doc = |body: &str| {
            serde_json::json!({"type":"doc", "content":[{"type":"paragraph",
                "content":[{"type":"text", "text":body}]}]})
            .to_string()
        };
        let index = |body: &str| {
            upsert_scene_chunks(
                &db,
                "s1",
                &compute_content_hash(&doc(body)),
                &vec![payload_from_vec(body, 0.0, &unit_vec(4, 0)); 2],
                MODEL_ID,
                4,
                CHUNKER_VERSION,
            )
        };
        seed_scene(&db, "s1", "Scene", &doc("before"));
        index("before")?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET content = ? WHERE id = 's1'",
                [doc("after")],
            )?;
            Ok(())
        })?;

        let cache = SearchCache::new();
        let search = || search_first_axis(&db, &cache, None, 2);
        assert!(search()?.is_empty());
        let report = status()?;
        assert_eq!(report.indexed_scene_count, 1);
        assert_eq!(report.stale_chunk_count, 2);
        index("after")?;
        cache.invalidate("s1")?;
        assert_eq!(status()?.stale_chunk_count, 0);
        let hits = search()?;
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().all(|hit| hit.chunk_text == "after"));
        Ok(())
    }

    #[test]
    fn reindex_late_cache_put_skips_empty_scoped_reads() -> Result<()> {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_scene(&db, "s1", "Scene", "new");
        let hits = search_first_axis(&db, &cache, Some("s1"), 1)?;
        assert!(hits.is_empty());
        assert!(cache.is_empty());
        Ok(())
    }

    #[test]
    fn reindex_late_cache_put_cannot_hide_a_replaced_scene() -> Result<()> {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        let old = load_scene_chunks_from_db(&db, "s1", MODEL_ID, 4, CHUNKER_VERSION)?;
        let query = unit_vec(4, 0);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET content = 'after' WHERE id = 's1'",
                [],
            )?;
            Ok(())
        })?;
        upsert_scene_chunks(
            &db,
            "s1",
            &compute_content_hash("after"),
            &[payload_from_vec("after", 0.0, &query)],
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )?;
        cache.invalidate("s1")?;
        cache.put(
            "s1".into(),
            MODEL_ID.into(),
            4,
            CHUNKER_VERSION.into(),
            Arc::new(old),
        )?;
        let search = || search_first_axis(&db, &cache, None, 1);
        assert_eq!(search()?[0].scene_id, "s2");
        assert!(cache.get("s1", MODEL_ID, 4, CHUNKER_VERSION)?.is_none());
        assert_eq!(search()?[0].chunk_text, "after");
        db.with_conn(|conn| {
            conn.execute("DELETE FROM tree_nodes WHERE id = 's1'", [])?;
            Ok(())
        })?;
        assert_eq!(search()?[0].scene_id, "s2");
        Ok(())
    }

    #[test]
    fn search_skips_archived_scenes_with_indexed_or_cached_chunks() {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        let query = unit_vec(4, 0);
        let search = || {
            run_search(
                &db,
                &cache,
                &query,
                "p1",
                None,
                5,
                false,
                MODEL_ID,
                4,
                CHUNKER_VERSION,
            )
            .unwrap()
            .into_iter()
            .map(|hit| hit.scene_id)
            .collect::<Vec<_>>()
        };
        assert_eq!(search(), ["s1", "s2"]);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET archived_at = datetime('now') WHERE id = 's1'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        assert_eq!(search(), ["s2"]);
    }

    #[test]
    fn search_top_k_limit() {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        let query = unit_vec(4, 0);
        let hits = run_search(
            &db,
            &cache,
            &query,
            "p1",
            None,
            1,
            false,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].scene_id, "s1");
    }

    #[test]
    fn search_scope_filters_to_single_scene() {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        let query = unit_vec(4, 0);
        let hits = run_search(
            &db,
            &cache,
            &query,
            "p1",
            Some("s2"),
            5,
            false,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].scene_id, "s2");
    }

    #[test]
    fn search_scope_rejects_scene_from_another_project_before_cache_access() {
        let db = mem_db();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('p2', 'foreign')",
                [],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes (
                    id, project_id, node_type, title, sort_order, content,
                    created_at, updated_at
                 ) VALUES (
                    'foreign-scene', 'p2', 'scene', 'foreign', 'a0',
                    '{\"type\":\"doc\"}', datetime('now'), datetime('now')
                 )",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let cache = SearchCache::new();
        // Even a pre-populated foreign cache entry must not bypass the DB
        // ownership check.
        cache
            .put(
                "foreign-scene".to_string(),
                MODEL_ID.to_string(),
                4,
                CHUNKER_VERSION.to_string(),
                Arc::new(Vec::new()),
            )
            .unwrap();
        let error = run_search(
            &db,
            &cache,
            &unit_vec(4, 0),
            "p1",
            Some("foreign-scene"),
            5,
            false,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .expect_err("foreign scene scope must fail closed");
        assert!(error.to_string().contains("does not belong"));
    }

    #[test]
    fn search_description_mode_penalizes_dialogue() {
        let db = mem_db();
        let cache = SearchCache::new();
        // s_dlg と s_pro 両方が query と高 cosine を返すよう、両方 [1,0,0,0] にする。
        // ratio: s_dlg=0.9 (dialogue), s_pro=0.0 (prose)。
        let content_a = r#"{"type":"doc","v":"a"}"#;
        let content_b = r#"{"type":"doc","v":"b"}"#;
        seed_scene(&db, "s_dlg", "Dialogue scene", content_a);
        seed_scene(&db, "s_pro", "Prose scene", content_b);
        let hash_a = compute_content_hash(content_a);
        let hash_b = compute_content_hash(content_b);
        upsert_scene_chunks(
            &db,
            "s_dlg",
            &hash_a,
            &[payload_from_vec("会話", 0.9, &[1.0, 0.0, 0.0, 0.0])],
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        upsert_scene_chunks(
            &db,
            "s_pro",
            &hash_b,
            &[payload_from_vec("地の文", 0.0, &[1.0, 0.0, 0.0, 0.0])],
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();

        let query = unit_vec(4, 0);
        // description_mode=false なら同 cosine なので順序は安定でない (両者 1.0)。
        // description_mode=true で s_dlg は 0.85 倍、s_pro は据え置きなので s_pro が上位。
        let hits = run_search(
            &db,
            &cache,
            &query,
            "p1",
            None,
            5,
            true,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].scene_id, "s_pro");
        assert_eq!(hits[1].scene_id, "s_dlg");
        assert!(hits[0].score > hits[1].score);
        assert!((hits[1].score - 0.85).abs() < 1e-5);
    }

    #[test]
    fn search_uses_cache_on_second_call() {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        let query = unit_vec(4, 0);

        let _ = run_search(
            &db,
            &cache,
            &query,
            "p1",
            None,
            5,
            false,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        assert_eq!(cache.len(), 2);

        // 2 回目: cache から取り出すルートを通る (cache がそのまま 2 件であり続けることで間接確認)
        let _ = run_search(
            &db,
            &cache,
            &query,
            "p1",
            None,
            5,
            false,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        assert_eq!(cache.len(), 2);
    }

    #[test]
    fn search_skips_zero_limit() {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        let query = unit_vec(4, 0);
        let hits = run_search(
            &db,
            &cache,
            &query,
            "p1",
            None,
            0,
            false,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        )
        .unwrap();
        assert!(hits.is_empty());
    }

    #[test]
    fn search_rejects_query_dim_mismatch() {
        let db = mem_db();
        let cache = SearchCache::new();
        seed_two_scenes_with_known_vectors(&db);
        let bad_query = vec![1.0f32, 0.0, 0.0]; // dim=3 ≠ 4
        let result = run_search(
            &db,
            &cache,
            &bad_query,
            "p1",
            None,
            5,
            false,
            MODEL_ID,
            4,
            CHUNKER_VERSION,
        );
        assert!(result.is_err());
    }
}
