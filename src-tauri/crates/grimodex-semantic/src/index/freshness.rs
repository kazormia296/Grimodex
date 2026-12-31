use super::{compute_content_hash, IndexStatusReport};
use anyhow::Result;
use grimodex_db::Database;
use rusqlite::{params, types::ValueRef, OptionalExtension};

#[derive(Clone, Copy)]
pub(crate) struct IndexSpec<'a> {
    pub model: &'a str,
    pub dim: usize,
    pub chunker: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneKey {
    pub scene_id: String,
    pub model_id: String,
    pub embedding_dim: usize,
    pub chunker_version: String,
    pub content_hash: String,
}

impl SceneKey {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            scene_id: row.get(0)?,
            model_id: row.get(1)?,
            embedding_dim: row.get::<_, i64>(2)? as usize,
            chunker_version: row.get(3)?,
            content_hash: row.get(4)?,
        })
    }

    /// 起動時に未確認の本文は None。対象を絞るだけで、検索結果の採用には使わない。
    pub(crate) fn matches(
        &self,
        id: &str,
        spec: IndexSpec<'_>,
        hash: Option<&str>,
    ) -> Option<bool> {
        if self.scene_id != id
            || self.model_id != spec.model
            || self.embedding_dim != spec.dim
            || self.chunker_version != spec.chunker
        {
            return Some(false);
        }
        hash.map(|hash| self.content_hash == hash)
    }
}

/// 検索・再利用・現行判定で同じ BLOB を受け付ける。照合だけならベクトルを複製しない。
pub(crate) fn checked_embedding(value: ValueRef<'_>, dim: usize) -> Option<&[[u8; 4]]> {
    let (values, rest) = value.as_blob().ok()?.as_chunks::<4>();
    (rest.is_empty()
        && values.len() == dim
        && values.iter().all(|v| f32::from_le_bytes(*v).is_finite()))
    .then_some(values)
}

pub(crate) struct SavedScene {
    pub title: String,
    pub content: String,
    pub hash: String,
    pub current: Option<SceneKey>,
}

/// 作品・種類・保管状態は候補の資格。新旧判定とは別に、必ず現在の行で絞る。
pub(crate) fn saved_scene(
    db: &Database,
    project_id: &str,
    scene_id: &str,
    include_archived: bool,
    spec: IndexSpec<'_>,
) -> Result<Option<SavedScene>> {
    let row = db.with_conn(|conn| {
        let mut stmt = conn.prepare_cached(
            "SELECT title, content FROM tree_nodes
             WHERE id = ? AND project_id = ? AND node_type = 'scene'
               AND (archived_at IS NULL OR ?)",
        )?;
        let Some((Ok(title), Ok(content))) = stmt
            .query_row(params![scene_id, project_id, include_archived], |row| {
                Ok((row.get::<_, String>(0), row.get::<_, String>(1)))
            })
            .optional()?
        else {
            return Ok(None);
        };
        let mut stmt = conn.prepare_cached(
            "SELECT scene_id, model_id, embedding_dim, chunker_version, content_hash, embedding
             FROM scene_chunks WHERE scene_id = ?",
        )?;
        let mut rows = stmt.query([scene_id])?;
        let mut key = None;
        while let Some(row) = rows.next()? {
            let candidate = SceneKey::from_row(row).ok();
            if candidate.is_none()
                || (key.is_some() && key != candidate)
                || checked_embedding(row.get_ref(5)?, spec.dim).is_none()
            {
                return Ok(Some((title, content, None)));
            }
            key = candidate;
        }
        Ok(Some((title, content, key)))
    })?;
    Ok(row.map(|(title, content, key)| {
        let hash = compute_content_hash(&content);
        let current = key.filter(|key| key.matches(scene_id, spec, Some(&hash)) == Some(true));
        SavedScene {
            title,
            content,
            hash,
            current,
        }
    }))
}

/// 起動時は更新時刻を読み直す候補の絞り込みだけに使い、時刻の差では新旧を決めない。
/// 明示的な集計では保存済み本文と照合する。いずれも埋め込み直前に再検査する。
pub(crate) fn scene_inventory(
    db: &Database,
    project_id: &str,
    spec: IndexSpec<'_>,
    on_open: bool,
) -> Result<(IndexStatusReport, Vec<String>)> {
    let groups = db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT tn.id, sc.model_id, sc.embedding_dim, sc.chunker_version, sc.content_hash,
                    COUNT(sc.id), tn.char_count,
                    COALESCE(ROUND(unixepoch(tn.updated_at, 'subsec') * 1000) > MIN(sc.updated_at), 0)
             FROM tree_nodes tn LEFT JOIN scene_chunks sc ON sc.scene_id = tn.id
             WHERE tn.project_id = ? AND tn.node_type = 'scene'
             GROUP BY tn.id, sc.model_id, sc.embedding_dim, sc.chunker_version, sc.content_hash
             ORDER BY tn.sort_order, tn.id",
        )?;
        let rows = stmt.query_map([project_id], |row| {
            let count = row.get::<_, i64>(5)? as usize;
            let key = SceneKey::from_row(row).ok();
            Ok((row.get::<_, String>(0)?, key, count, row.get::<_, i64>(6)?, row.get::<_, bool>(7)?))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })?;
    let mut report = IndexStatusReport {
        indexed_chunk_count: 0,
        stale_chunk_count: 0,
        indexed_scene_count: 0,
        nonempty_scene_count: 0,
        current_model_id: spec.model.into(),
        current_embedding_dim: spec.dim,
        current_chunker_version: spec.chunker.into(),
    };
    let mut pending = Vec::new();
    let chunker = crate::spec::spec_for_language(&super::project_language(db, project_id)?);
    for group in groups.chunk_by(|a, b| a.0 == b.0) {
        let (id, _, count, char_count, written_after_index) = &group[0];
        let indexed = *count > 0;
        if !indexed && on_open {
            // 未索引分の補完候補は文字数で絞り、実行前に本文を確認する。
            if *char_count > 0 {
                report.nonempty_scene_count += 1;
                pending.push(id.clone());
            }
            continue;
        }
        report.indexed_scene_count += usize::from(indexed);
        let unchecked = on_open && group.len() == 1 && !written_after_index;
        let hash = if unchecked {
            report.nonempty_scene_count += 1;
            None
        } else {
            saved_scene(db, project_id, id, true, spec)?.and_then(|scene| {
                if scene.current.is_some()
                    || super::scene_chunks(&scene.content, chunker)
                        .is_ok_and(|chunks| !chunks.is_empty())
                {
                    report.nonempty_scene_count += 1;
                }
                // 仕様が混在する場合は従来どおりグループ別に古い件数を数える。
                (scene.current.is_some() || group.len() > 1).then_some(scene.hash)
            })
        };
        let mut stale = 0;
        for (_, key, count, _, _) in group {
            report.indexed_chunk_count += count;
            if !key
                .as_ref()
                .is_some_and(|key| key.matches(id, spec, hash.as_deref()).unwrap_or(unchecked))
            {
                stale += count;
            }
        }
        if stale > 0 {
            pending.push(id.clone());
            report.stale_chunk_count += stale;
        }
    }
    Ok((report, pending))
}
