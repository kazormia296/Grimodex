//! Database connection and typed query functions.

use anyhow::{Context, Result};
use grimodex_core::authorship_count::count_json_or_plain;
use grimodex_core::chronicle_time::{
    normalize_chronicle_timestamp, require_event_date, resolve_chronicle_granularity,
    validate_canonical_chronicle_date_range, validate_chronicle_date_range, ChronicleDateRange,
    ChronicleTimestamp,
};
use grimodex_core::summary_document::{is_summary_document, summary_for_ai, summary_plain};
use grimodex_db::foreshadow::FORESHADOW_VISIBLE_TO_AI;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

mod attribution_v2;

// ─── Schema types ────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub title: String,
    pub genre: Option<String>,
    pub pov: Option<String>,
    pub tense: Option<String>,
    pub language: String,
    pub style_guide: Option<String>,
    pub ai_instructions: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ProjectSummary {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TreeNode {
    pub id: String,
    pub project_id: String,
    pub parent_id: Option<String>,
    pub node_type: String,
    pub title: String,
    pub synopsis: Option<String>,
    pub sort_order: String,
    pub status: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct TreeFilter {
    pub node_type: Option<String>,
    pub status: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CodexEntrySummary {
    pub id: String,
    pub project_id: String,
    pub parent_id: Option<String>,
    pub type_slug: String,
    pub name: String,
    pub aliases: Option<String>,
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub summary_unreadable: bool,
    pub tags_cache: Option<String>,
    pub context_mode: String,
    pub created_at: String,
    pub updated_at: String,
    pub version: i64,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct CodexFilter {
    pub type_slug: Option<String>,
    pub tag: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CodexDetailValue {
    pub definition_name: String,
    pub field_type: String,
    pub value: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CodexPhase {
    pub id: String,
    pub label: String,
    pub summary_override: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub summary_unreadable: bool,
    pub content_override: Option<String>,
    pub context_mode_override: Option<String>,
    pub anchor_node_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CodexEntryFull {
    #[serde(flatten)]
    pub summary: CodexEntrySummary,
    pub content: String,
    pub notes: Option<String>,
    pub icon: Option<String>,
    pub children_budget: String,
    pub detail_values: Vec<CodexDetailValue>,
    pub phases: Vec<CodexPhase>,
    pub tags: Vec<String>,
    pub children: Vec<CodexEntrySummary>,
    pub source_chat_message_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ProjectStats {
    pub scene_count: i64,
    pub folder_count: i64,
    pub status_distribution: Vec<(String, i64)>,
    pub codex_entry_count: i64,
    pub codex_by_type: Vec<(String, i64)>,
}

// ─── Connection ───────────────────────────────────────────────────────────────

pub fn open_db(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)
        .with_context(|| format!("Failed to open DB at {}", path.display()))?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA foreign_keys=ON;
         PRAGMA busy_timeout=5000;",
    )?;
    Ok(conn)
}

/// Get the ID of the first project in the DB.
pub fn get_first_project_id(conn: &Connection) -> Result<String> {
    conn.query_row(
        "SELECT id FROM projects ORDER BY created_at LIMIT 1",
        [],
        |row| row.get(0),
    )
    .context("No projects found in database")
}

/// All projects (id + title) in the workspace, oldest first. Backs
/// `list_projects` in --all-projects mode.
pub fn list_all_projects(conn: &Connection) -> Result<Vec<ProjectSummary>> {
    let mut stmt = conn.prepare("SELECT id, title FROM projects ORDER BY created_at")?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ProjectSummary {
                id: row.get(0)?,
                title: row.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Title of a project by id, or `None` if no such project exists. Used by
/// `select_project` to validate the target before switching the current project.
pub fn fetch_project_title(conn: &Connection, project_id: &str) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    let title = conn
        .query_row(
            "SELECT title FROM projects WHERE id = ?1",
            params![project_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(title)
}

// ─── Queries ──────────────────────────────────────────────────────────────────

pub fn get_project(conn: &Connection, project_id: &str) -> Result<Project> {
    conn.query_row(
        "SELECT id, title, genre, pov, tense, language, style_guide, ai_instructions,
                created_at, updated_at
         FROM projects WHERE id = ?1",
        params![project_id],
        |row| {
            Ok(Project {
                id: row.get(0)?,
                title: row.get(1)?,
                genre: row.get(2)?,
                pov: row.get(3)?,
                tense: row.get(4)?,
                language: row.get(5)?,
                style_guide: row.get(6)?,
                ai_instructions: row.get(7)?,
                created_at: row.get(8)?,
                updated_at: row.get(9)?,
            })
        },
    )
    .with_context(|| format!("Project '{project_id}' not found"))
}

// 別名だけ変えて同じ式を作る（tn・hn）。`NODE_AI_VISIBLE` の文字列は試験で固定する。
macro_rules! node_ai_visible_clause {
    ($alias:literal) => {
        concat!(
            "(",
            $alias,
            ".node_type <> 'note'\n    OR COALESCE(",
            $alias,
            ".context_mode, 'mentioned') IN ('always', 'mentioned', 'suppress'))"
        )
    };
}

/// 節点の読みではノートだけを AI 向けの許可値で絞る。NULL は mentioned と同じ。
pub(crate) const NODE_AI_VISIBLE: &str = node_ai_visible_clause!("tn");
/// `NODE_AI_VISIBLE` と同じ式を `hn` の別名で使う（会話の題の判定の EXISTS 用）。
const NODE_AI_VISIBLE_HN: &str = node_ai_visible_clause!("hn");

/// archived と AI から除外したノートを除いた一覧。行単位の規則で、祖先は見ない
/// （DR-ARC-2）。木の構造が要る呼び手は
/// `list_tree_nodes_with_archived` と `collapse_archived_nodes` を使う。
pub fn list_tree_nodes(
    conn: &Connection,
    project_id: &str,
    filter: &TreeFilter,
) -> Result<Vec<TreeNode>> {
    Ok(list_tree_rows(conn, project_id, filter, false)?
        .into_iter()
        .map(|(node, _archived)| node)
        .collect())
}

/// 木の構築用。bool は archived または AI から除外したノートなら true。
/// `list_tree`・`get_writing_context` が、繰り上げ対象の子孫を
/// 見失わないための入力（`collapse_archived_nodes` に渡す）。
pub fn list_tree_nodes_with_archived(
    conn: &Connection,
    project_id: &str,
    filter: &TreeFilter,
) -> Result<Vec<(TreeNode, bool)>> {
    list_tree_rows(conn, project_id, filter, true)
}

/// archived の行を出さず、その下にある live の行を木から見失わないようにした一覧に畳む。
///
/// **Q-E1（ユーザー決定 2026-11-23）：繰り上げる。** archived の行だけ出さず、その下の live の行は
/// archived の行の位置に出す（`parent_id` を最も近い live の祖先に付け替え、並びは木の先行順のまま）。
/// 従来の読む順を保つ。archived の folder の章の概要は出ない。この規則はこの関数 1 つに閉じる。
/// 別の案に切り替えるときはここだけを変える：木の末尾に並べる（アプリ内の `list_chapters` と同じ。
/// 読む順が変わる）なら live の子孫を `parent_id = None` で末尾に足し、消すなら子孫ごと落とす。
///
/// 返す行は先行順（root から、兄弟は入力の順）で、`TreeNode` の他の欄は変えない。
/// root から届かない行（親が無い・別 project の親）は、従来どおり返さない。
pub fn collapse_archived_nodes(rows: Vec<(TreeNode, bool)>) -> Vec<TreeNode> {
    let mut children: std::collections::HashMap<Option<String>, Vec<usize>> =
        std::collections::HashMap::new();
    for (i, (node, _)) in rows.iter().enumerate() {
        children.entry(node.parent_id.clone()).or_default().push(i);
    }
    let mut slots: Vec<Option<(TreeNode, bool)>> = rows.into_iter().map(Some).collect();
    // (行の添字, 付け替え先の live の祖先)。スタックなので兄弟を逆順に積む。
    let mut stack: Vec<(usize, Option<String>)> = children
        .get(&None)
        .map(|roots| roots.iter().rev().map(|&i| (i, None)).collect())
        .unwrap_or_default();
    let mut out = Vec::new();
    while let Some((i, live_parent)) = stack.pop() {
        let Some((mut node, archived)) = slots[i].take() else {
            continue;
        };
        let kids = children.get(&Some(node.id.clone()));
        if archived {
            if let Some(kids) = kids {
                stack.extend(kids.iter().rev().map(|&k| (k, live_parent.clone())));
            }
        } else {
            if let Some(kids) = kids {
                stack.extend(kids.iter().rev().map(|&k| (k, Some(node.id.clone()))));
            }
            node.parent_id = live_parent;
            out.push(node);
        }
    }
    out
}

fn list_tree_rows(
    conn: &Connection,
    project_id: &str,
    filter: &TreeFilter,
    include_archived: bool,
) -> Result<Vec<(TreeNode, bool)>> {
    let mut sql = format!(
        "SELECT id, project_id, parent_id, node_type, title, synopsis,
                sort_order, status, created_at, updated_at,
                archived_at IS NOT NULL OR NOT {NODE_AI_VISIBLE}
         FROM tree_nodes tn WHERE project_id = ?1"
    );
    if !include_archived {
        sql.push_str(" AND archived_at IS NULL AND ");
        sql.push_str(NODE_AI_VISIBLE);
    }
    if filter.node_type.is_some() {
        sql.push_str(" AND node_type = ?2");
    }
    if filter.status.is_some() {
        sql.push_str(if filter.node_type.is_some() {
            " AND status = ?3"
        } else {
            " AND status = ?2"
        });
    }
    sql.push_str(" ORDER BY sort_order");

    let mut stmt = conn.prepare(&sql)?;
    let map_row = |row: &rusqlite::Row<'_>| Ok((map_tree_node(row)?, row.get::<_, bool>(10)?));
    let rows = match (&filter.node_type, &filter.status) {
        (Some(nt), Some(st)) => stmt.query_map(params![project_id, nt, st], map_row)?,
        (Some(nt), None) => stmt.query_map(params![project_id, nt], map_row)?,
        (None, Some(st)) => stmt.query_map(params![project_id, st], map_row)?,
        (None, None) => stmt.query_map(params![project_id], map_row)?,
    };
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("list_tree_nodes query failed")
}

fn map_tree_node(row: &rusqlite::Row<'_>) -> rusqlite::Result<TreeNode> {
    Ok(TreeNode {
        id: row.get(0)?,
        project_id: row.get(1)?,
        parent_id: row.get(2)?,
        node_type: row.get(3)?,
        title: row.get(4)?,
        synopsis: row.get(5)?,
        sort_order: row.get(6)?,
        status: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
    })
}

pub fn get_scene_meta(conn: &Connection, project_id: &str, scene_id: &str) -> Result<TreeNode> {
    // `project_id` でスコープしないと、別プロジェクトの scene_id を渡すだけで
    // クロスプロジェクト読み取りができてしまう（単一 DB に全プロジェクトを持つため）。
    conn.query_row(
        &format!(
            "SELECT id, project_id, parent_id, node_type, title, synopsis,
                    sort_order, status, created_at, updated_at
             FROM tree_nodes tn WHERE id = ?1 AND project_id = ?2
               AND archived_at IS NULL AND {NODE_AI_VISIBLE}"
        ),
        params![scene_id, project_id],
        map_tree_node,
    )
    .with_context(|| format!("Scene '{scene_id}' not found"))
}

/// Fetch the raw `content` column (ProseMirror JSON) for a scene.
pub fn get_scene_content(conn: &Connection, project_id: &str, scene_id: &str) -> Result<String> {
    conn.query_row(
        &format!(
            "SELECT content FROM tree_nodes tn WHERE id = ?1 AND project_id = ?2
               AND archived_at IS NULL AND {NODE_AI_VISIBLE}"
        ),
        params![scene_id, project_id],
        |row| row.get(0),
    )
    .with_context(|| format!("Scene content for '{scene_id}' not found"))
}

pub fn find_scene_by_title(
    conn: &Connection,
    project_id: &str,
    title: &str,
) -> Result<Vec<TreeNode>> {
    let pattern = format!("%{title}%");
    let mut stmt = conn.prepare(&format!(
        "SELECT id, project_id, parent_id, node_type, title, synopsis,
                sort_order, status, created_at, updated_at
         FROM tree_nodes tn
         WHERE project_id = ?1 AND title LIKE ?2 AND archived_at IS NULL AND {NODE_AI_VISIBLE}
         ORDER BY sort_order"
    ))?;
    let rows = stmt.query_map(params![project_id, pattern], map_tree_node)?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("find_scene_by_title query failed")
}

/// 一覧・名前検索・タグ検索・全文検索・関連・子の列挙では、base が非公開値または
/// 不明な override を持つ entry を除く。hidden の Phase はその行だけを除く。
/// id 指定の取得では base hidden を存在しない id と同じ「not found」にする。
pub fn list_codex_entries(
    conn: &Connection,
    project_id: &str,
    filter: &CodexFilter,
) -> Result<Vec<CodexEntrySummary>> {
    let parent_visible = codex_visible_without_scene_for("parent");
    let mut sql = format!(
        "SELECT e.id, e.project_id, parent.id AS parent_id,
                COALESCE(ct.slug, e.type) as type_slug, e.name, e.aliases,
                e.summary, e.tags_cache, e.context_mode,
                e.created_at, e.updated_at, e.version
         FROM codex_entries e
         LEFT JOIN codex_types ct ON ct.project_id = e.project_id AND ct.slug = e.type
         LEFT JOIN codex_entries parent ON parent.id = e.parent_id AND {parent_visible}
         WHERE e.project_id = ?1 AND {CODEX_VISIBLE_WITHOUT_SCENE}"
    );
    if filter.type_slug.is_some() {
        sql.push_str(" AND e.type = ?2");
    }
    if filter.tag.is_some() {
        let param_idx = if filter.type_slug.is_some() {
            "?3"
        } else {
            "?2"
        };
        sql.push_str(&format!(
            " AND EXISTS (SELECT 1 FROM codex_entry_tags et
                          JOIN codex_tags t ON t.id = et.tag_id
                          WHERE et.entry_id = e.id AND t.name LIKE {param_idx})"
        ));
    }
    sql.push_str(" ORDER BY e.name");

    let mut stmt = conn.prepare(&sql)?;
    let rows = match (&filter.type_slug, &filter.tag) {
        (Some(ts), Some(tag)) => {
            let pattern = format!("%{tag}%");
            stmt.query_map(params![project_id, ts, pattern], map_codex_summary)?
        }
        (Some(ts), None) => stmt.query_map(params![project_id, ts], map_codex_summary)?,
        (None, Some(tag)) => {
            let pattern = format!("%{tag}%");
            stmt.query_map(params![project_id, pattern], map_codex_summary)?
        }
        (None, None) => stmt.query_map(params![project_id], map_codex_summary)?,
    };
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("list_codex_entries query failed")
}

fn map_codex_summary(row: &rusqlite::Row<'_>) -> rusqlite::Result<CodexEntrySummary> {
    codex_summary_with_version(row, row.get(11)?)
}

fn codex_summary_with_version(
    row: &rusqlite::Row<'_>,
    version: i64,
) -> rusqlite::Result<CodexEntrySummary> {
    let summary = summary_for_ai(row.get::<_, Option<String>>(6)?.as_deref());
    Ok(CodexEntrySummary {
        id: row.get(0)?,
        project_id: row.get(1)?,
        parent_id: row.get(2)?,
        type_slug: row.get(3)?,
        name: row.get(4)?,
        aliases: row.get(5)?,
        summary: summary.text,
        summary_unreadable: summary.unreadable,
        tags_cache: row.get(7)?,
        context_mode: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
        version,
    })
}

pub fn codex_entry_is_base_hidden(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
) -> Result<bool> {
    // 許可値の allowlist の否定（hidden と不明な値の両方が閉じる。`CODEX_BASE_VISIBLE` と対）。
    conn.query_row(
        &format!(
            "SELECT EXISTS (
                 SELECT 1 FROM codex_entries e
                 WHERE e.id = ?1 AND e.project_id = ?2 AND NOT COALESCE({CODEX_BASE_VISIBLE}, 0)
             )"
        ),
        params![entry_id, project_id],
        |row| row.get(0),
    )
    .context("codex_entry_is_base_hidden query failed")
}

/// 削除済みなら再送の判定へ進める。非公開の本文は取り出さず、再送も断る。
pub fn codex_body_for_update(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
) -> Result<Option<(String, i64)>> {
    let row = conn
        .query_row(
            &format!(
                "SELECT CASE WHEN {CODEX_BASE_VISIBLE} THEN e.content END, e.version
                 FROM codex_entries e WHERE e.id = ?1 AND e.project_id = ?2"
            ),
            params![entry_id, project_id],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get(1)?)),
        )
        .optional()?;
    match row {
        Some((None, _)) => anyhow::bail!("Codex entry not found"),
        Some((Some(content), version)) => Ok(Some((content, version))),
        None => Ok(None),
    }
}

pub fn get_codex_entry_full(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
) -> Result<CodexEntryFull> {
    // 本体と子の応答には、保存済みのキャッシュのうち同じ作品のリンクで確認できるタグだけを残す。
    const PROJECT_TAGS: &str = "CASE WHEN e.tags_cache IS NOT NULL THEN (
        SELECT json_group_array(json_object('name', t.name, 'color', t.color) ORDER BY t.name, t.id)
        FROM codex_entry_tags et
        JOIN codex_tags t ON t.id = et.tag_id AND t.project_id = e.project_id
        WHERE et.entry_id = e.id AND EXISTS (
            SELECT 1 FROM json_each(CASE WHEN json_valid(e.tags_cache) THEN e.tags_cache END) cached
            WHERE cached.type = 'object' AND cached.value ->> 'name' = t.name
              AND cached.value ->> 'color' IS t.color
        )
    ) END";
    let parent_visible = codex_visible_without_scene_for("parent");
    // Main entry。`e.project_id` でスコープしないと、別プロジェクトの entry_id を
    // 渡すだけでクロスプロジェクト読み取りができてしまう。ここで早期 return する
    // ため、後続の detail_values/phases/tags サブクエリもまとめてゲートされる。
    let summary = conn
        .query_row(
            &format!(
                "SELECT e.id, e.project_id, parent.id AS parent_id,
                        COALESCE(ct.slug, e.type) as type_slug, e.name, e.aliases,
                        e.summary, {PROJECT_TAGS}, e.context_mode, e.created_at, e.updated_at,
                        e.content, e.notes, e.icon, e.children_budget, e.source_chat_message_id,
                        e.version
                 FROM codex_entries e
                 LEFT JOIN codex_types ct ON ct.project_id = e.project_id AND ct.slug = e.type
                 LEFT JOIN codex_entries parent ON parent.id = e.parent_id
                     AND parent.project_id = e.project_id AND {parent_visible}
                 WHERE e.id = ?1 AND e.project_id = ?2 AND {CODEX_BASE_VISIBLE}"
            ),
            params![entry_id, project_id],
            |row| {
                Ok((
                    codex_summary_with_version(row, row.get(16)?)?,
                    row.get::<_, String>(11)?,         // content
                    row.get::<_, Option<String>>(12)?, // notes
                    row.get::<_, Option<String>>(13)?, // icon
                    row.get::<_, String>(14)?,         // children_budget
                    row.get::<_, Option<String>>(15)?, // source_chat_message_id
                ))
            },
        )
        .with_context(|| format!("Codex entry '{entry_id}' not found"))?;

    let (base_summary, content, notes, icon, children_budget, source_chat_message_id) = summary;

    // Detail values — チャット注入/アプリ内 Agent ツールと同じく
    // include_in_context=1 のみ公開する。
    // `codex_reference` の値は参照先の項目 id なので、参照先が見えない（base が非公開値、
    // 不明な override、存在しない、別プロジェクト）行は返さない。Phase が hidden でも、
    // base が公開であれば参照先の項目は見える。
    let ref_visible = codex_visible_without_scene_for("rf");
    let mut stmt = conn.prepare(&format!(
        "SELECT d.name, d.field_type, v.value
         FROM codex_detail_values v
         JOIN codex_entries e ON e.id = v.entry_id AND e.project_id = ?2
         JOIN codex_detail_definitions d ON d.id = v.definition_id AND d.type_slug = e.type AND d.project_id = e.project_id
         WHERE v.entry_id = ?1 AND d.include_in_context = 1
           AND (d.field_type != 'codex_reference'
                OR EXISTS (
                    SELECT 1 FROM codex_entries rf
                    WHERE rf.id = v.value AND rf.project_id = ?2 AND {ref_visible}
                ))
         ORDER BY d.sort_order"
    ))?;
    let detail_values: Vec<CodexDetailValue> = stmt
        .query_map(params![entry_id, project_id], |row| {
            Ok(CodexDetailValue {
                definition_name: row.get(0)?,
                field_type: row.get(1)?,
                value: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("detail_values query failed")?;

    // Phase の行を個別に返す（DR-PHC-1・DR-PHC-5）。hidden と不明 override の行は除くが、
    // override が NULL の行は同じ項目に hidden の Phase があっても返す。外した印は付けない。
    let mut stmt = conn.prepare(
        "SELECT p.id, p.label, p.summary_override, p.content_override, p.context_mode_override,
                p.anchor_node_id, p.created_at, p.updated_at
         FROM codex_entry_phases p
         WHERE p.entry_id = ?1
           AND (p.context_mode_override IS NULL
                OR p.context_mode_override IN ('always', 'mentioned', 'suppress'))
         ORDER BY p.created_at",
    )?;
    let phases: Vec<CodexPhase> = stmt
        .query_map(params![entry_id], |row| {
            let summary = summary_for_ai(row.get::<_, Option<String>>(2)?.as_deref());
            Ok(CodexPhase {
                id: row.get(0)?,
                label: row.get(1)?,
                summary_override: summary.text,
                summary_unreadable: summary.unreadable,
                content_override: row.get(3)?,
                context_mode_override: row.get(4)?,
                anchor_node_id: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("phases query failed")?;

    // Tags
    let mut stmt = conn.prepare(
        "SELECT t.name FROM codex_tags t
         JOIN codex_entry_tags et ON et.tag_id = t.id
         WHERE et.entry_id = ?1 AND t.project_id = ?2 ORDER BY t.name, t.id",
    )?;
    let tags: Vec<String> = stmt
        .query_map(params![entry_id, project_id], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("tags query failed")?;

    // Children
    let mut stmt = conn.prepare(&format!(
        "SELECT e.id, e.project_id, e.parent_id, COALESCE(ct.slug, e.type),
                e.name, e.aliases, e.summary, {PROJECT_TAGS}, e.context_mode,
                e.created_at, e.updated_at, e.version
         FROM codex_entries e
         LEFT JOIN codex_types ct ON ct.project_id = e.project_id AND ct.slug = e.type
         WHERE e.parent_id = ?1 AND e.project_id = ?2 AND {CODEX_VISIBLE_WITHOUT_SCENE}
         ORDER BY e.name"
    ))?;
    let children: Vec<CodexEntrySummary> = stmt
        .query_map(params![entry_id, project_id], map_codex_summary)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("children query failed")?;

    Ok(CodexEntryFull {
        summary: base_summary,
        content,
        notes,
        icon,
        children_budget,
        detail_values,
        phases,
        tags,
        children,
        source_chat_message_id,
    })
}

pub fn find_codex_by_name(
    conn: &Connection,
    project_id: &str,
    name: &str,
) -> Result<Vec<CodexEntrySummary>> {
    let pattern = format!("%{name}%");
    let mut stmt = conn.prepare(&format!(
        "SELECT e.id, e.project_id, e.parent_id, COALESCE(ct.slug, e.type),
                e.name, e.aliases, e.summary, e.tags_cache, e.context_mode,
                e.created_at, e.updated_at, e.version
         FROM codex_entries e
         LEFT JOIN codex_types ct ON ct.project_id = e.project_id AND ct.slug = e.type
         WHERE e.project_id = ?1 AND e.name LIKE ?2 AND {CODEX_VISIBLE_WITHOUT_SCENE}
         ORDER BY e.name"
    ))?;
    let rows = stmt.query_map(params![project_id, pattern], map_codex_summary)?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("find_codex_by_name query failed")
}

// ─── Phase 2 types ───────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize)]
pub struct SearchResult {
    pub source_type: String, // "scene" | "codex" | "snippet" | "chat"
    pub id: String,
    pub title: String,
    pub excerpt: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub summary_unreadable: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ChatSession {
    pub id: String,
    pub project_id: String,
    pub node_id: Option<String>,
    pub node_title: Option<String>,
    pub title: String,
    pub model: String,
    pub message_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: String,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub model: Option<String>,
    pub metadata: Option<String>,
    pub is_starred: bool,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SnippetSummary {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub content: String, // raw ProseMirror JSON; caller converts
    pub tags_cache: Option<String>,
    pub scene_id: Option<String>,
    pub usage_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AttributionSourceSummary {
    pub source: String, // "human" | "ai" | "unknown"
    pub char_count: i64,
    pub span_count: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SceneAttribution {
    pub scene_id: String,
    pub scene_title: String,
    pub sources: Vec<AttributionSourceSummary>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AttributionReport {
    pub total_char_count: i64,
    pub by_source: Vec<AttributionSourceSummary>,
    pub by_scene: Vec<SceneAttribution>,
}

// ─── Phase 2 queries ─────────────────────────────────────────────────────────

/// Validate a FTS5 query: reject empty, too-long, or wildcard-heavy input.
pub fn validate_fts_query(query: &str) -> Result<()> {
    if query.trim().is_empty() {
        anyhow::bail!("Search query must not be empty");
    }
    if query.len() > 500 {
        anyhow::bail!("Search query too long (max 500 characters)");
    }
    let wildcard_count = query.chars().filter(|&c| c == '*').count();
    if wildcard_count > 3 {
        anyhow::bail!("Too many wildcards in query (max 3)");
    }
    Ok(())
}

/// Neutralize FTS5 operator syntax: quote each ≥3-codepoint token (doubling
/// embedded quotes) and OR-join them, matching grimodex-db `to_fts_match`
/// and the TS `toFtsMatchQuery`/`ftsOrMatch`. Tokens shorter than 3 codepoints
/// (trigram-unmatchable) are dropped; an all-short query yields an empty string
/// so the caller falls back to LIKE.
fn to_fts_match(raw: &str) -> String {
    fts_tokens(raw)
        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" OR ")
}

fn fts_tokens(raw: &str) -> impl Iterator<Item = &str> {
    raw.split_whitespace().filter(|t| t.chars().count() >= 3)
}

// likeContains と同じく、SQLite の LIKE '%token%'（ESCAPE 指定なし）を
// % で区切り、各部分を前から順に探す。NUL で切れたパターンには末尾の % がない。
fn snippet_like_contains(text: &str, token: &str) -> bool {
    let mut rest = text.split('\0').next().unwrap_or_default().chars();
    let (pattern, anchored) = token
        .split_once('\0')
        .map_or((token, false), |(s, _)| (s, true));
    let mut runs = pattern.split('%').peekable();
    while let Some(run) = runs.next() {
        loop {
            let mut end = rest.clone();
            let matched = run.chars().all(|pattern_char| {
                end.next()
                    .is_some_and(|ch| pattern_char == '_' || ch.eq_ignore_ascii_case(&pattern_char))
            });
            if matched && (!anchored || runs.peek().is_some() || end.as_str().is_empty()) {
                rest = end;
                break;
            }
            if rest.next().is_none() {
                return false;
            }
        }
    }
    true
}

// 言及のない行だけに適用する、従来の HTML 属性と語幹一致の扱い。
fn keep_ordinary_snippet(query: &str, title: &str, raw: &str, tags: &[String]) -> bool {
    if !raw.contains('<') {
        return true;
    }
    // 札のある行は共有検索の可視文字で判定し、通常行の語幹一致では補わない。
    if grimodex_db::fts::snippet_has_label(raw) {
        return false;
    }
    let attributes = crate::tools::snippets::snippet_mention_secrets(raw);
    if attributes.is_empty() {
        return true;
    }
    let matches = |text: &str| {
        if fts_tokens(query).next().is_none() {
            return snippet_like_contains(text, query);
        }
        let folded = text.to_lowercase();
        fts_tokens(query).any(|token| folded.contains(&token.to_lowercase()))
    };
    matches(title)
        || tags.iter().any(|tag| matches(tag))
        || matches(&crate::tools::snippets::snippet_text(raw.to_string()))
        || !attributes.iter().any(|value| {
            query.split_whitespace().any(|token| {
                let prefix = token.to_lowercase().chars().take(4).collect::<String>();
                snippet_like_contains(value, token)
                    || (prefix.chars().count() >= 4 && value.to_lowercase().contains(&prefix))
            })
        })
}

/// 作品の検索が、一回の検索で読む候補の上限。
const CODEX_SEARCH_SCAN_CAP: i64 = 5_000;

const CODEX_LIKE_FIELD_HIT: &str =
    "(e.name LIKE ?2 OR e.aliases LIKE ?2 OR grimodex_summary_plain(e.summary) LIKE ?2
     OR EXISTS (SELECT 1 FROM codex_entry_tags et JOIN codex_tags t ON t.id = et.tag_id
                 WHERE et.entry_id = e.id AND t.project_id = e.project_id AND t.name LIKE ?2))";

/// 候補の rowid だけを、読む順に `rows` 件まで取る。本文を運ばず、並べ替えを軽くする。
fn read_codex_candidates(
    conn: &Connection,
    project_id: &str,
    like_pattern: &str,
    match_expr: &str,
    use_like: bool,
    rows: i64,
) -> Result<Vec<i64>> {
    if use_like {
        // SQL で rowid の順に並べると、ほかの作品も含む表の全体を走査する計画になり得る。
        let mut stmt = conn.prepare(&format!(
            "SELECT e.rowid FROM codex_entries e
             WHERE e.project_id = ?1 AND {CODEX_VISIBLE_WITHOUT_SCENE}
               AND ({CODEX_LIKE_FIELD_HIT} OR e.content LIKE ?2)"
        ))?;
        let mut candidates = stmt
            .query_map(params![project_id, like_pattern], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()
            .context("search codex candidates (like)")?;
        candidates.sort_unstable();
        candidates.truncate(rows as usize);
        return Ok(candidates);
    }
    let mut stmt = conn.prepare(&format!(
        "SELECT e.rowid
         FROM codex_fts
         JOIN codex_entries e ON e.id = codex_fts.entry_id
         WHERE codex_fts MATCH ?1 AND e.project_id = ?2 AND {CODEX_VISIBLE_WITHOUT_SCENE}
         ORDER BY rank, e.rowid LIMIT ?3"
    ))?;
    let candidates = stmt.query_map(params![match_expr, project_id, rows], |row| row.get(0))?;
    candidates
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("search codex candidates")
}

/// 索引の経路の候補が、名前・別名・概要・タグのどれかで当たったか。
fn codex_index_field_hit(row: &rusqlite::Row<'_>, patterns: &[String]) -> rusqlite::Result<bool> {
    let name: String = row.get(1)?;
    let summary: String = row.get(2)?;
    let aliases: String = row.get(4)?;
    let tags: String = row.get(5)?;
    // 索引は Unicode の大小を畳むので、比べる時も小文字に揃える。タグは名前だけを見る。
    let mut fields = vec![
        name.to_lowercase(),
        aliases.to_lowercase(),
        summary_plain(&summary).to_lowercase(),
    ];
    fields.extend(codex_tag_names(&tags).iter().map(|t| t.to_lowercase()));
    Ok(patterns.iter().any(|p| {
        fields
            .iter()
            .any(|f| snippet_like_contains(f.as_str(), p.as_str()))
    }))
}

/// タグの保存の形（[{"name": …, "color": …}]）から名前だけを取る。読めない形は文字列のまま返す。
fn codex_tag_names(tags_cache: &str) -> Vec<String> {
    match serde_json::from_str::<serde_json::Value>(tags_cache) {
        Ok(serde_json::Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .or_else(|| item.get("name").and_then(serde_json::Value::as_str))
                    .map(str::to_string)
            })
            .collect(),
        _ if tags_cache.is_empty() => Vec::new(),
        _ => vec![tags_cache.to_string()],
    }
}

/// 作品の本文を、AI が get_codex_entry で読む文にする（同じ変換・読めない時はそのまま）。
fn codex_visible_text(content: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(content) {
        Ok(doc) => crate::convert::body_to_markdown(&doc),
        Err(_) => content.to_string(),
    }
}

/// 候補を順に読み、名前・別名・概要・タグで当たった物と、AI が読む本文で当たった物だけを残す。
/// 保存の形式の語（キーや属性）だけで当たった物は外す。
/// 上限で読み切れず、続きの候補が残った時だけ、英語の知らせ（1 文）を返す。
fn search_codex_hits(
    conn: &Connection,
    project_id: &str,
    query: &str,
    match_expr: &str,
    use_like: bool,
    limit: i64,
    cap: i64,
) -> Result<(Vec<SearchResult>, Option<String>)> {
    if limit <= 0 {
        return Ok((Vec::new(), None));
    }
    // 当て直す語は、索引が使った語と同じ並びにする：LIKE は全体、索引は 3 文字以上の各語。
    // 索引（trigram）は Unicode の大小を畳むので、索引の経路は小文字に揃えて比べる。LIKE は ASCII だけなので今のまま。
    let patterns: Vec<String> = if use_like {
        vec![format!("%{query}%")]
    } else {
        fts_tokens(query)
            .map(|t| format!("%{}%", t.to_lowercase()))
            .collect()
    };
    let like_pattern = format!("%{query}%");
    // 続きの有無を見る 1 件まで取る。
    let candidates = read_codex_candidates(
        conn,
        project_id,
        &like_pattern,
        match_expr,
        use_like,
        cap + 1,
    )?;
    // 名前・別名・概要・タグの当たりは、LIKE では SQL で、索引では読んだ列で見る。どちらも読んだ項目だけ。
    let like_field_hit = if use_like { CODEX_LIKE_FIELD_HIT } else { "0" };
    let mut stmt = conn.prepare(&format!(
        "SELECT e.id, e.name, COALESCE(e.summary, ''), COALESCE(e.content, ''),
                COALESCE(e.aliases, ''), COALESCE(e.tags_cache, ''),
                CASE WHEN {like_field_hit} THEN 1 ELSE 0 END
         FROM codex_entries e WHERE e.rowid = ?1"
    ))?;
    if use_like {
        // 1 回だけ束ねる。LIKE の語を束ね直すと、SQLite が 1 件ごとに文を準備し直す。
        stmt.raw_bind_parameter(2, &like_pattern)?;
    }
    let mut results = Vec::new();
    for (read, rowid) in candidates.into_iter().enumerate() {
        if read as i64 >= cap {
            // 上限まで読み、続きの候補がある。ちょうど上限の件数なら、ここには来ない。
            let returned = results.len();
            tracing::warn!(
                scanned = read,
                returned,
                "codex search reached the scan cap; results may be incomplete"
            );
            let notice = format!(
                "Search stopped at the scan limit after reading {read} codex entries and returned {returned} codex match(es); \
                 later matches may be missing, so retry with one longer, more distinctive word."
            );
            return Ok((results, Some(notice)));
        }
        stmt.raw_bind_parameter(1, rowid)?;
        let mut rows = stmt.raw_query();
        let row = rows.next()?.context("read a codex candidate")?;
        let content: String = row.get(3)?;
        let field_hit = if use_like {
            row.get(6)?
        } else {
            codex_index_field_hit(row, &patterns)?
        };
        let keep = field_hit || {
            let visible = codex_visible_text(&content);
            let visible = if use_like {
                visible
            } else {
                visible.to_lowercase()
            };
            patterns
                .iter()
                .any(|p| snippet_like_contains(&visible, p.as_str()))
        };
        if keep {
            let summary: String = row.get(2)?;
            let summary = summary_for_ai(Some(&summary));
            results.push(SearchResult {
                source_type: "codex".to_string(),
                id: row.get(0)?,
                title: row.get(1)?,
                excerpt: summary.text.unwrap_or_default(),
                summary_unreadable: summary.unreadable,
            });
            if results.len() as i64 >= limit {
                return Ok((results, None));
            }
        }
    }
    Ok((results, None))
}

/// 検索の結果と、作品の検索が上限で打ち切った時だけの知らせ。
pub fn search_fts_with_notice(
    conn: &Connection,
    project_id: &str,
    query: &str,
    scope: &str,
    limit: u32,
) -> Result<(Vec<SearchResult>, Option<String>)> {
    search_fts_scan(conn, project_id, query, scope, limit, CODEX_SEARCH_SCAN_CAP)
}

/// 作品の読み進めの上限を呼び手が決める版（小さい上限の試験に使う）。
fn search_fts_scan(
    conn: &Connection,
    project_id: &str,
    query: &str,
    scope: &str,
    limit: u32,
    codex_cap: i64,
) -> Result<(Vec<SearchResult>, Option<String>)> {
    let mut notice = None;
    let results = search_fts_inner(
        conn,
        project_id,
        query,
        scope,
        limit,
        &mut notice,
        codex_cap,
    )?;
    Ok((results, notice))
}

#[cfg(test)]
pub fn search_fts(
    conn: &Connection,
    project_id: &str,
    query: &str,
    scope: &str,
    limit: u32,
) -> Result<Vec<SearchResult>> {
    search_fts_with_notice(conn, project_id, query, scope, limit).map(|(results, _)| results)
}

fn search_fts_inner(
    conn: &Connection,
    project_id: &str,
    query: &str,
    scope: &str,
    limit: u32,
    notice: &mut Option<String>,
    codex_cap: i64,
) -> Result<Vec<SearchResult>> {
    grimodex_db::fts::register_summary_plain(conn)?;
    let mut results: Vec<SearchResult> = Vec::new();
    let lim = limit.min(50) as i64;

    // FTS5 trigram requires ≥3 chars and treats punctuation as operators; build a
    // sanitized MATCH expression and fall back to LIKE when nothing survives.
    let match_expr = to_fts_match(query);
    let use_like = match_expr.is_empty();
    let like_pattern = format!("%{query}%");

    if scope == "all" || scope == "scenes" {
        if use_like {
            let mut stmt = conn.prepare(
                "SELECT id, title, COALESCE(synopsis, '')
                 FROM tree_nodes
                 WHERE project_id = ?1 AND node_type = 'scene' AND archived_at IS NULL
                   AND (title LIKE ?2 OR content LIKE ?2)
                 LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![project_id, like_pattern, lim], |row| {
                Ok(SearchResult {
                    source_type: "scene".to_string(),
                    id: row.get(0)?,
                    title: row.get(1)?,
                    excerpt: row.get(2)?,
                    summary_unreadable: false,
                })
            })?;
            for r in rows {
                results.push(r.context("search scenes (like)")?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT tn.id, tn.title, COALESCE(tn.synopsis, '')
                 FROM tree_nodes_fts
                 JOIN tree_nodes tn ON tn.rowid = tree_nodes_fts.rowid
                 WHERE tree_nodes_fts MATCH ?1 AND tn.project_id = ?2 AND tn.node_type = 'scene'
                   AND tn.archived_at IS NULL
                 ORDER BY rank LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![match_expr, project_id, lim], |row| {
                Ok(SearchResult {
                    source_type: "scene".to_string(),
                    id: row.get(0)?,
                    title: row.get(1)?,
                    excerpt: row.get(2)?,
                    summary_unreadable: false,
                })
            })?;
            for r in rows {
                results.push(r.context("search scenes")?);
            }
        }
    }

    if scope == "all" || scope == "codex" {
        // Read the dirty check, the candidate order, and every body in one snapshot, even across processes.
        let snapshot = if conn.is_autocommit() {
            Some(rusqlite::Transaction::new_unchecked(
                conn,
                rusqlite::TransactionBehavior::Deferred,
            )?)
        } else {
            None
        };
        let conn = snapshot.as_deref().unwrap_or(conn);
        let codex_use_like =
            use_like || grimodex_db::codex_fts::codex_fts_pending(conn).unwrap_or(true);
        let (hits, codex_notice) = search_codex_hits(
            conn,
            project_id,
            query,
            &match_expr,
            codex_use_like,
            lim,
            codex_cap,
        )?;
        results.extend(hits);
        if codex_notice.is_some() {
            *notice = codex_notice;
        }
        if let Some(snapshot) = snapshot {
            snapshot.commit()?;
        }
    }

    if scope == "all" || scope == "snippets" {
        let rows = grimodex_db::fts::search_snippet_rows(
            conn,
            project_id,
            query,
            lim,
            false,
            false,
            Some(keep_ordinary_snippet),
        )
        .context("search snippets")?;
        for (id, title, excerpt) in rows {
            results.push(SearchResult {
                source_type: "snippet".to_string(),
                id,
                title,
                excerpt,
                summary_unreadable: false,
            });
        }
    }

    if scope == "all" || scope == "chat" {
        let session_visibility = chat_session_codex_visible();
        let message_visibility = chat_message_not_hidden_source("m");
        let session_title = chat_session_title_sql();
        if use_like {
            let sql = format!(
                "SELECT m.id, {session_title}, substr(m.content, 1, 300)
                 FROM chat_messages m
                 JOIN chat_sessions cs ON cs.id = m.session_id
                 WHERE cs.project_id = ?1 AND m.content LIKE ?2 AND {session_visibility}
                   AND {message_visibility}
                 LIMIT ?3"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![project_id, like_pattern, lim], |row| {
                Ok(SearchResult {
                    source_type: "chat".to_string(),
                    id: row.get(0)?,
                    title: row.get(1)?,
                    excerpt: row.get(2)?,
                    summary_unreadable: false,
                })
            })?;
            for r in rows {
                results.push(r.context("search chat (like)")?);
            }
        } else {
            let sql = format!(
                "SELECT m.id, {session_title}, substr(m.content, 1, 300)
                 FROM chat_messages_fts
                 JOIN chat_messages m ON m.rowid = chat_messages_fts.rowid
                 JOIN chat_sessions cs ON cs.id = m.session_id
                 WHERE chat_messages_fts MATCH ?1 AND cs.project_id = ?2 AND {session_visibility}
                   AND {message_visibility}
                 ORDER BY rank LIMIT ?3"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(params![match_expr, project_id, lim], |row| {
                Ok(SearchResult {
                    source_type: "chat".to_string(),
                    id: row.get(0)?,
                    title: row.get(1)?,
                    excerpt: row.get(2)?,
                    summary_unreadable: false,
                })
            })?;
            for r in rows {
                results.push(r.context("search chat")?);
            }
        }
    }

    Ok(results)
}

pub fn list_chat_sessions(
    conn: &Connection,
    project_id: &str,
    node_id: Option<&str>,
) -> Result<Vec<ChatSession>> {
    let session_visibility = chat_session_codex_visible();
    let message_visibility = chat_message_not_hidden_source("cm");
    let node_filter = if node_id.is_some() {
        "AND cs.node_id = ?2"
    } else {
        ""
    };
    let session_title = chat_session_title_sql();
    let sql = format!(
        "SELECT cs.id, cs.project_id, cs.node_id, tn.title, {session_title}, cs.model,
                COUNT(cm.id) as message_count, cs.created_at, cs.updated_at
         FROM chat_sessions cs
         LEFT JOIN tree_nodes tn ON tn.id = cs.node_id AND {NODE_AI_VISIBLE}
         LEFT JOIN chat_messages cm ON cm.session_id = cs.id AND {message_visibility}
         WHERE cs.project_id = ?1 {node_filter} AND {session_visibility}
         GROUP BY cs.id ORDER BY cs.updated_at DESC"
    );

    let mut stmt = conn.prepare(&sql)?;
    let map_row = |row: &rusqlite::Row<'_>| {
        Ok(ChatSession {
            id: row.get(0)?,
            project_id: row.get(1)?,
            node_id: row.get(2)?,
            node_title: row.get(3)?,
            title: row.get(4)?,
            model: row.get(5)?,
            message_count: row.get(6)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
        })
    };

    let rows = if let Some(nid) = node_id {
        stmt.query_map(params![project_id, nid], map_row)?
    } else {
        stmt.query_map(params![project_id], map_row)?
    };

    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("list_chat_sessions query failed")
}

pub fn get_chat_messages(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    anchors_only: bool,
    limit: u32,
) -> Result<Vec<ChatMessage>> {
    // `project_id` でスコープしないと、別プロジェクトの session_id を渡すだけで
    // クロスプロジェクトでチャット全履歴を読めてしまう (XPROJ read-by-id 防御)。
    // chat_messages に project_id 列が無いため、所有プロジェクトを持つ
    // chat_sessions へ JOIN して `cs.project_id` でゲートする。
    //
    // limit は「直近 N 件」: 内側で新しい順に切ってから時系列順へ並べ直す。
    // 古い順に LIMIT すると長い会話で直近のやり取りが欠落する。
    let session_visibility = chat_session_codex_visible();
    let visible = conn.query_row(
        &format!(
            "SELECT EXISTS(
                SELECT 1 FROM chat_sessions cs
                WHERE cs.id = ?1 AND cs.project_id = ?2 AND {session_visibility}
            )"
        ),
        params![session_id, project_id],
        |row| row.get::<_, bool>(0),
    )?;
    if !visible {
        return Ok(vec![]);
    }
    let message_visibility = chat_message_not_hidden_source("m");
    let sql = if anchors_only {
        format!("SELECT * FROM (
           SELECT m.id, m.session_id, m.role, m.content, m.model, m.metadata, m.is_starred, m.created_at
           FROM chat_messages m
           JOIN chat_sessions cs ON cs.id = m.session_id
           WHERE cs.project_id = ?1 AND m.session_id = ?2 AND {session_visibility}
             AND {message_visibility} AND (
             m.role = 'user'
             OR CASE WHEN json_valid(m.metadata) THEN (
               json_extract(m.metadata, '$.insertedToEditor') = 1
               OR json_extract(m.metadata, '$.insertedToEditor') = 'true'
               OR (json_type(m.metadata, '$.extractedCodex') = 'array'
                   AND json_array_length(m.metadata, '$.extractedCodex') > 0)
               OR (json_type(m.metadata, '$.extractedSnippets') = 'array'
                   AND json_array_length(m.metadata, '$.extractedSnippets') > 0)
             ) ELSE 0 END
           )
           ORDER BY m.created_at DESC, m.id DESC LIMIT ?3
         ) ORDER BY created_at, id")
    } else {
        format!("SELECT * FROM (
           SELECT m.id, m.session_id, m.role, m.content, m.model, m.metadata, m.is_starred, m.created_at
           FROM chat_messages m
           JOIN chat_sessions cs ON cs.id = m.session_id
           WHERE cs.project_id = ?1 AND m.session_id = ?2 AND {session_visibility}
             AND {message_visibility}
           ORDER BY m.created_at DESC, m.id DESC LIMIT ?3
         ) ORDER BY created_at, id")
    };
    let mut stmt = conn.prepare(&sql)?;
    let lim = limit.min(200) as i64;
    let rows = stmt.query_map(params![project_id, session_id, lim], |row| {
        Ok(ChatMessage {
            id: row.get(0)?,
            session_id: row.get(1)?,
            role: row.get(2)?,
            content: row.get(3)?,
            model: row.get(4)?,
            metadata: row.get_ref(5)?.as_str().ok().map(str::to_owned),
            is_starred: row.get::<_, i64>(6)? != 0,
            created_at: row.get(7)?,
        })
    })?;
    let messages = rows
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("get_chat_messages query failed")?;
    drop_internal_tool_calls(messages)
}

fn drop_internal_tool_calls(mut messages: Vec<ChatMessage>) -> Result<Vec<ChatMessage>> {
    for message in &mut messages {
        let Some(raw) = message.metadata.as_deref() else {
            continue;
        };
        let Ok(serde_json::Value::Object(mut metadata)) = serde_json::from_str(raw) else {
            message.metadata = None;
            continue;
        };
        if metadata.remove("tool_calls").is_some() {
            message.metadata = Some(
                serde_json::to_string(&metadata)
                    .context("serialize chat metadata without tool_calls")?,
            );
        }
    }
    Ok(messages)
}

pub fn list_snippets(
    conn: &Connection,
    project_id: &str,
    tag: Option<&str>,
    limit: u32,
) -> Result<Vec<SnippetSummary>> {
    let sql = if tag.is_some() {
        "SELECT s.id, s.project_id, s.title, s.content, s.tags_cache,
                s.scene_id, s.usage_count, s.created_at, s.updated_at
         FROM snippets s
         WHERE s.project_id = ?1
           AND EXISTS (
               SELECT 1 FROM snippet_entry_tags st
               JOIN codex_tags t ON t.id = st.tag_id
               WHERE st.snippet_id = s.id AND t.name LIKE ?2
           )
         ORDER BY s.updated_at DESC LIMIT ?3"
    } else {
        "SELECT id, project_id, title, content, tags_cache,
                scene_id, usage_count, created_at, updated_at
         FROM snippets WHERE project_id = ?1
         ORDER BY updated_at DESC LIMIT ?2"
    };
    let lim = limit.min(100) as i64;
    let mut stmt = conn.prepare(sql)?;

    let map_row = |row: &rusqlite::Row<'_>| {
        Ok(SnippetSummary {
            id: row.get(0)?,
            project_id: row.get(1)?,
            title: row.get(2)?,
            content: row.get(3)?,
            tags_cache: row.get(4)?,
            scene_id: row.get(5)?,
            usage_count: row.get(6)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
        })
    };

    let rows = if let Some(t) = tag {
        let pattern = format!("%{t}%");
        stmt.query_map(params![project_id, pattern, lim], map_row)?
    } else {
        stmt.query_map(params![project_id, lim], map_row)?
    };

    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("list_snippets query failed")
}

// 人・不明の印だけの文書も、項目の概要の AI 行に優先する。
fn marked_summary_ai(value: &str) -> Option<i64> {
    if !is_summary_document(value) {
        return None;
    }
    let counts = count_json_or_plain(value);
    (counts.human + counts.ai + counts.unknown > 0).then_some(counts.ai as i64)
}

fn apply_summary_attribution(
    conn: &Connection,
    project_id: &str,
    rows: &mut Vec<AttributionSourceSummary>,
) -> Result<()> {
    let visible = codex_visible_without_scene_for("ce");
    let mut marked_entries = HashSet::new();
    let mut chars = 0;
    let mut spans = 0;
    let mut entries = conn.prepare(&format!(
        "SELECT ce.id, ce.summary FROM codex_entries ce
         WHERE ce.project_id = ?1 AND {visible} AND ce.summary IS NOT NULL"
    ))?;
    let mut entries = entries.query([project_id])?;
    while let Some(row) = entries.next()? {
        if let Some(ai) = marked_summary_ai(&row.get::<_, String>(1)?) {
            marked_entries.insert(row.get::<_, String>(0)?);
            chars += ai;
            spans += i64::from(ai > 0);
        }
    }

    let mut legacy = conn.prepare(&format!(
        "SELECT a.codex_entry_id, a.from_pos, a.to_pos FROM authorship_spans a
         JOIN codex_entries ce ON ce.id = a.codex_entry_id
         WHERE ce.project_id = ?1 AND {visible}
           AND a.source = 'ai' AND a.model = '__lane_summary__' AND a.phase_id IS NULL"
    ))?;
    let mut legacy = legacy.query([project_id])?;
    while let Some(row) = legacy.next()? {
        if marked_entries.contains(&row.get::<_, String>(0)?) {
            chars -= row.get::<_, i64>(2)? - row.get::<_, i64>(1)?;
            spans -= 1;
        }
    }

    let mut phases = conn.prepare(&format!(
        "SELECT ph.summary_override FROM codex_entry_phases ph
         JOIN codex_entries ce ON ce.id = ph.entry_id
         WHERE ce.project_id = ?1 AND {visible}
           AND ph.summary_override IS NOT NULL AND ph.context_mode_override IS NOT 'hidden'"
    ))?;
    let mut phases = phases.query([project_id])?;
    while let Some(row) = phases.next()? {
        if let Some(ai) = marked_summary_ai(&row.get::<_, String>(0)?) {
            chars += ai;
            spans += i64::from(ai > 0);
        }
    }

    if let Some(ai) = rows.iter_mut().find(|row| row.source == "ai") {
        ai.char_count += chars;
        ai.span_count += spans;
    } else if spans > 0 {
        rows.push(AttributionSourceSummary {
            source: "ai".to_string(),
            char_count: chars,
            span_count: spans,
        });
    }
    rows.retain(|row| row.source != "ai" || row.span_count != 0);
    rows.sort_by_key(|row| std::cmp::Reverse(row.char_count));
    Ok(())
}

pub fn get_attribution_report(
    conn: &Connection,
    project_id: &str,
    scene_id: Option<&str>,
) -> Result<AttributionReport> {
    // Total and by-source aggregation
    let sql_global = if scene_id.is_some() {
        // node_id 単独だと別プロジェクトの scene_id を渡すだけで他プロジェクトの
        // シーン帰属統計を読めてしまう。authorship_spans に project_id 列は無いため
        // tree_nodes へ JOIN して `tn.project_id` でゲートする (XPROJ read 防御)。
        format!(
            "SELECT a.source,
                    SUM(a.to_pos - a.from_pos) as char_count,
                    COUNT(*) as span_count
             FROM authorship_spans a
             JOIN tree_nodes tn ON tn.id = a.node_id
             WHERE a.node_id = ?1 AND tn.project_id = ?2 AND {NODE_AI_VISIBLE}
             GROUP BY a.source ORDER BY char_count DESC"
        )
    } else {
        // Codex の分は、base が非公開値か不明な override を持つ項目の span と、hidden の
        // Phase に付いた span を数えない（件数・文字数も hidden の派生情報）。
        let codex_visible = codex_visible_without_scene_for("ce");
        format!(
            "SELECT source, SUM(char_count) as char_count, COUNT(*) as span_count
             FROM (
               SELECT a.source, (a.to_pos - a.from_pos) as char_count
               FROM authorship_spans a
               JOIN tree_nodes tn ON tn.id = a.node_id
               WHERE tn.project_id = ?1 AND a.node_id IS NOT NULL AND {NODE_AI_VISIBLE}
               UNION ALL
               SELECT a.source, (a.to_pos - a.from_pos) as char_count
               FROM authorship_spans a
               JOIN codex_entries ce ON ce.id = a.codex_entry_id
               WHERE ce.project_id = ?1 AND {codex_visible}
                 AND (a.phase_id IS NULL OR NOT EXISTS (
                     SELECT 1 FROM codex_entry_phases hp
                     WHERE hp.id = a.phase_id AND hp.context_mode_override = 'hidden'
                 ))
               UNION ALL
               SELECT a.source, (a.to_pos - a.from_pos) as char_count
               FROM authorship_spans a
               JOIN snippets s ON s.id = a.snippet_id
               WHERE s.project_id = ?1
             )
             GROUP BY source ORDER BY char_count DESC"
        )
    };

    // 全体の集計と概要の差し引きは、同じ読み取り時点にそろえる。
    let snapshot = if scene_id.is_none() && conn.is_autocommit() {
        Some(rusqlite::Transaction::new_unchecked(
            conn,
            rusqlite::TransactionBehavior::Deferred,
        )?)
    } else {
        None
    };
    let mut stmt = conn.prepare(&sql_global)?;
    let mut rows: Vec<AttributionSourceSummary> = if let Some(sid) = scene_id {
        stmt.query_map(params![sid, project_id], |row| {
            Ok(AttributionSourceSummary {
                source: row.get(0)?,
                char_count: row.get(1)?,
                span_count: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    } else {
        stmt.query_map(params![project_id], |row| {
            Ok(AttributionSourceSummary {
                source: row.get(0)?,
                char_count: row.get(1)?,
                span_count: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };

    if scene_id.is_none() {
        apply_summary_attribution(conn, project_id, &mut rows)?;
    }
    let total_char_count: i64 = rows.iter().map(|r| r.char_count).sum();

    // Per-scene breakdown (only when querying the whole project)
    let by_scene = if scene_id.is_none() {
        let mut stmt2 = conn.prepare(&format!(
            "SELECT tn.id, tn.title, a.source,
                    SUM(a.to_pos - a.from_pos) as char_count,
                    COUNT(*) as span_count
             FROM authorship_spans a
             JOIN tree_nodes tn ON tn.id = a.node_id
             WHERE tn.project_id = ?1 AND a.node_id IS NOT NULL AND {NODE_AI_VISIBLE}
             GROUP BY tn.id, a.source
             ORDER BY tn.sort_order, tn.id, a.source"
        ))?;
        let mut raw: Vec<(String, String, AttributionSourceSummary)> = stmt2
            .query_map(params![project_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    AttributionSourceSummary {
                        source: row.get(2)?,
                        char_count: row.get(3)?,
                        span_count: row.get(4)?,
                    },
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        // Group by scene
        let mut scenes: Vec<SceneAttribution> = Vec::new();
        for (sid, stitle, asum) in raw.drain(..) {
            if let Some(last) = scenes.last_mut() {
                if last.scene_id == sid {
                    last.sources.push(asum);
                    continue;
                }
            }
            scenes.push(SceneAttribution {
                scene_id: sid,
                scene_title: stitle,
                sources: vec![asum],
            });
        }
        scenes
    } else {
        Vec::new()
    };

    if let Some(snapshot) = snapshot {
        snapshot.commit()?;
    }
    Ok(AttributionReport {
        total_char_count,
        by_source: rows,
        by_scene,
    })
}

// ─── Chat executor parity reads ─────────────────────────────────────────────

/// 項目そのもの（base）の許可値（`isCodexContextModeHiddenFromAi` と一致する allowlist。hidden と
/// 不明な値は閉じる）。id 指定の読み書きは base だけで判定する（DR-PHC-5）。
/// 下の `CODEX_VISIBLE_WITHOUT_SCENE` の先頭と同じ許可値。
pub(crate) const CODEX_BASE_VISIBLE: &str = "e.context_mode IN ('always', 'mentioned', 'suppress')";

/// 場面を持たない一覧・件数では base の許可値と、不明な override の有無を判定する。
/// hidden の Phase はその内容だけを除き、場面を持つ `get_writing_context` の解決は別の作業。
pub(crate) const CODEX_VISIBLE_WITHOUT_SCENE: &str = "e.context_mode IN ('always', 'mentioned', 'suppress')
    AND NOT EXISTS (
        SELECT 1 FROM codex_entry_phases p
        WHERE p.entry_id = e.id
          AND p.context_mode_override IS NOT NULL
          AND p.context_mode_override NOT IN ('always', 'mentioned', 'suppress', 'hidden')
    )";

// SQL 内の固定の別名を受け取る。Phase の別名 `p` と重複させない。
fn codex_visible_without_scene_for(alias: &str) -> String {
    CODEX_VISIBLE_WITHOUT_SCENE.replace("e.", &format!("{alias}."))
}

fn chat_session_codex_visible() -> String {
    format!(
        "(cs.codex_anchor_id IS NULL OR EXISTS (
            SELECT 1 FROM codex_entries ae
            WHERE ae.id = cs.codex_anchor_id AND ae.project_id = cs.project_id
              AND {}
        ))",
        codex_visible_without_scene_for("ae")
    )
}

/// 会話の題。節点が AI に見せない時は空にする。会話の行と件数は変えない。
/// project_id では絞らない（ID で当たった節点が見せないものなら空にする側へ倒す）。
fn chat_session_title_sql() -> String {
    format!(
        "CASE WHEN EXISTS (
            SELECT 1 FROM tree_nodes hn
            WHERE hn.id = cs.node_id AND NOT {NODE_AI_VISIBLE_HN}
        ) THEN '' ELSE cs.title END"
    )
}

/// hidden（共通条件を通らない）の Codex 項目の抽出元のメッセージを除く。アプリのクイック抽出は、
/// メッセージの全文を項目の summary にし、`source_chat_message_id` と `metadata.extractedCodex`
/// にその出所を残す。2 つの腕は、索引（`idx_codex_entries_src_msg`）と主キーで引けるよう、
/// 別の `NOT EXISTS` に分ける（`OR` で 1 つにすると、メッセージごとに項目を全走査する）。
/// 2 つ目は `CROSS JOIN` で、要素（`json_each`）を外側、項目の主キー引きを内側に固定する
/// （固定しないと planner が項目を外側にして、メッセージごとに作品の全項目を走査した）。
/// `CASE` は、壊れた JSON の metadata でも `json_type` がエラーにならないよう評価順を固定する。
fn chat_message_not_hidden_source(alias: &str) -> String {
    let hidden = codex_visible_without_scene_for("hx");
    format!(
        "(NOT EXISTS (
            SELECT 1 FROM codex_entries hx
            WHERE hx.source_chat_message_id = {alias}.id
              AND hx.project_id = cs.project_id
              AND NOT COALESCE(({hidden}), 0)
        ) AND NOT (CASE
            WHEN json_valid({alias}.metadata) THEN (
                json_type({alias}.metadata, '$.extractedCodex') = 'array'
                AND EXISTS (
                    SELECT 1 FROM json_each({alias}.metadata, '$.extractedCodex') jx
                    CROSS JOIN codex_entries hx
                    WHERE hx.id = (CASE WHEN jx.type = 'object'
                                        THEN json_extract(jx.value, '$.id')
                                        ELSE jx.value END)
                      AND hx.project_id = cs.project_id
                      AND NOT COALESCE(({hidden}), 0)
                )
            )
            ELSE 0 END))"
    )
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexTagSummary {
    pub id: String,
    pub name: String,
    pub usage_count: i64,
}

/// Mirrors `toolExecutors.ts` `listCodexTags`.
/// 付いている項目が全部 AI から見えないタグは、名前も返さない。未使用のタグは返す。
pub fn list_codex_tags(
    conn: &Connection,
    project_id: &str,
    type_filter: Option<&str>,
) -> Result<Vec<CodexTagSummary>> {
    let filter_pattern = type_filter.map(|tf| format!("%{tf}%"));
    let mut stmt = conn.prepare(&format!(
        "SELECT ct.id, ct.name, COUNT(e.id) AS usage_count
         FROM codex_tags ct
         LEFT JOIN codex_entry_tags cet ON ct.id = cet.tag_id
         LEFT JOIN codex_entries e ON e.id = cet.entry_id AND {CODEX_VISIBLE_WITHOUT_SCENE}
         WHERE ct.project_id = ?1 AND (?2 IS NULL OR ct.type_filter IS NULL OR ct.type_filter LIKE ?2)
         GROUP BY ct.id
         HAVING COUNT(cet.entry_id) = 0 OR COUNT(e.id) > 0
         ORDER BY usage_count DESC"
    ))?;
    let rows = stmt.query_map(params![project_id, filter_pattern], |row| {
        Ok(CodexTagSummary {
            id: row.get(0)?,
            name: row.get(1)?,
            usage_count: row.get(2)?,
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("list_codex_tags query failed")
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexTagSearchResult {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: String,
    pub summary: String,
    #[serde(
        rename = "summary_unreadable",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub summary_unreadable: bool,
}

/// Mirrors `toolExecutors.ts` `searchCodexByTags`.
pub fn search_codex_by_tags(
    conn: &Connection,
    project_id: &str,
    tags: &[String],
) -> Result<Vec<CodexTagSearchResult>> {
    if tags.is_empty() {
        return Ok(Vec::new());
    }

    let placeholders = tags.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
    let sql = format!(
        "SELECT DISTINCT e.id, e.name, e.type, e.summary
         FROM codex_entries e
         JOIN codex_entry_tags cet ON e.id = cet.entry_id
         JOIN codex_tags ct ON cet.tag_id = ct.id
         WHERE e.project_id = ? AND {CODEX_VISIBLE_WITHOUT_SCENE}
           AND ct.name IN ({placeholders})"
    );

    let mut query_params: Vec<rusqlite::types::Value> =
        vec![rusqlite::types::Value::Text(project_id.to_string())];
    for tag in tags {
        query_params.push(rusqlite::types::Value::Text(tag.clone()));
    }

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(query_params.iter()), |row| {
        let summary = summary_for_ai(row.get::<_, Option<String>>(3)?.as_deref());
        Ok(CodexTagSearchResult {
            id: row.get(0)?,
            name: row.get(1)?,
            entry_type: row.get(2)?,
            summary: summary.text.unwrap_or_default(),
            summary_unreadable: summary.unreadable,
        })
    })?;

    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("search_codex_by_tags query failed")
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedCodexEntry {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: String,
    pub summary: String,
    #[serde(
        rename = "summary_unreadable",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub summary_unreadable: bool,
}

fn parse_codex_aliases_json(raw: Option<String>) -> Vec<String> {
    let Some(json) = raw else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&json) else {
        return Vec::new();
    };
    parsed
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn build_like_or_clause(tokens: &[String], columns: &[&str]) -> (String, Vec<String>) {
    let per_token: Vec<String> = tokens
        .iter()
        .map(|_| {
            format!(
                "({})",
                columns
                    .iter()
                    .map(|c| format!("{c} LIKE ?"))
                    .collect::<Vec<_>>()
                    .join(" OR ")
            )
        })
        .collect();
    let clause = per_token.join(" OR ");
    let params = tokens
        .iter()
        .flat_map(|t| columns.iter().map(move |_| format!("%{t}%")))
        .collect();
    (clause, params)
}

/// Mirrors `toolExecutors.ts` `findRelatedEntries`. Searches name/summary/aliases/tags_cache only.
pub fn find_related_entries(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    type_filter: Option<&str>,
) -> Result<Vec<RelatedCodexEntry>> {
    grimodex_db::fts::register_summary_plain(conn)?;
    let source = conn.query_row(
        &format!(
            "SELECT e.name, e.aliases FROM codex_entries e
             WHERE e.id = ?1 AND e.project_id = ?2 AND {CODEX_VISIBLE_WITHOUT_SCENE}"
        ),
        params![entry_id, project_id],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
    );

    let (name, aliases_raw) = match source {
        Ok(v) => v,
        Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };

    let alias_arr = parse_codex_aliases_json(aliases_raw);
    let mut terms: Vec<String> = std::iter::once(name)
        .chain(alias_arr)
        .filter(|t| !t.trim().is_empty())
        .collect();
    terms.sort();
    terms.dedup();
    if terms.is_empty() {
        return Ok(Vec::new());
    }

    let columns = [
        "e.name",
        "grimodex_summary_plain(e.summary)",
        "e.aliases",
        "e.tags_cache",
    ];
    let (like_clause, like_params) = build_like_or_clause(&terms, &columns);

    let mut sql = format!(
        "SELECT e.id, e.name, e.type, e.summary FROM codex_entries e
         WHERE e.project_id = ? AND e.id != ? AND {CODEX_VISIBLE_WITHOUT_SCENE} AND ({like_clause})"
    );
    let mut query_params: Vec<rusqlite::types::Value> = vec![
        rusqlite::types::Value::Text(project_id.to_string()),
        rusqlite::types::Value::Text(entry_id.to_string()),
    ];
    for p in like_params {
        query_params.push(rusqlite::types::Value::Text(p));
    }
    if let Some(tf) = type_filter {
        if !tf.trim().is_empty() {
            sql.push_str(" AND e.type = ?");
            query_params.push(rusqlite::types::Value::Text(tf.to_string()));
        }
    }
    sql.push_str(" LIMIT 20");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(query_params.iter()), |row| {
        let summary = summary_for_ai(row.get::<_, Option<String>>(3)?.as_deref());
        Ok(RelatedCodexEntry {
            id: row.get(0)?,
            name: row.get(1)?,
            entry_type: row.get(2)?,
            summary: summary.text.unwrap_or_default(),
            summary_unreadable: summary.unreadable,
        })
    })?;

    rows.collect::<rusqlite::Result<Vec<_>>>()
        .context("find_related_entries query failed")
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterSummaryScene {
    pub id: String,
    pub title: String,
    pub synopsis: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterSummary {
    pub id: String,
    pub title: String,
    pub scenes: Vec<ChapterSummaryScene>,
}

/// (id, parent_id, title, synopsis, sort_order) for a scene tree node.
type SceneSummaryRow = (String, Option<String>, String, Option<String>, String);

/// Folder nodes are treated as chapters (current schema). Mirrors `getChapterSummaries` with folder.
pub fn get_chapter_summaries(conn: &Connection, project_id: &str) -> Result<Vec<ChapterSummary>> {
    let mut folder_stmt = conn.prepare(
        "SELECT id, title, sort_order FROM tree_nodes
         WHERE project_id = ?1 AND node_type = 'folder' AND archived_at IS NULL
         ORDER BY sort_order",
    )?;
    let folders: Vec<(String, String, String)> = folder_stmt
        .query_map(params![project_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut scene_stmt = conn.prepare(
        "SELECT id, parent_id, title, synopsis, sort_order FROM tree_nodes
         WHERE project_id = ?1 AND node_type = 'scene' AND archived_at IS NULL
         ORDER BY sort_order",
    )?;
    let scenes: Vec<SceneSummaryRow> = scene_stmt
        .query_map(params![project_id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let summaries = folders
        .into_iter()
        .map(|(folder_id, folder_title, _sort)| {
            let chapter_scenes: Vec<ChapterSummaryScene> = scenes
                .iter()
                .filter(|(_, parent_id, _, synopsis, _)| {
                    parent_id.as_deref() == Some(folder_id.as_str())
                        && synopsis.as_ref().is_some_and(|s| !s.trim().is_empty())
                })
                .map(|(id, _, title, synopsis, _)| ChapterSummaryScene {
                    id: id.clone(),
                    title: title.clone(),
                    synopsis: synopsis.clone().unwrap_or_default(),
                })
                .collect();
            ChapterSummary {
                id: folder_id,
                title: folder_title,
                scenes: chapter_scenes,
            }
        })
        .collect();

    Ok(summaries)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineNeighbor {
    pub id: String,
    pub title: String,
    pub story_time_label: Option<String>,
    pub synopsis: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneTimelineNeighbors {
    pub current_scene_story_time_label: Option<String>,
    pub previous: Vec<TimelineNeighbor>,
    pub next: Vec<TimelineNeighbor>,
}

/// Story-time neighbors via fractional key SQL ordering (BINARY COLLATE).
pub fn get_scene_timeline_neighbors(
    conn: &Connection,
    project_id: &str,
    scene_id: &str,
) -> Result<SceneTimelineNeighbors> {
    // project_id で必ず絞る。MCP は単一 grimodex.db に全プロジェクトを持つため、
    // 他プロジェクトの scene_id を渡してタイムラインを読まれないようにする (XPROJ 防御)。
    let target = conn.query_row(
        "SELECT story_time_order, story_time_label FROM tree_nodes
         WHERE id = ?1 AND node_type = 'scene' AND project_id = ?2 AND archived_at IS NULL",
        params![scene_id, project_id],
        |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
            ))
        },
    );

    let (story_time_order, story_time_label) = match target {
        Ok(v) => v,
        Err(rusqlite::Error::QueryReturnedNoRows) => {
            return Ok(SceneTimelineNeighbors {
                current_scene_story_time_label: None,
                previous: Vec::new(),
                next: Vec::new(),
            });
        }
        Err(e) => return Err(e.into()),
    };

    let Some(order_key) = story_time_order else {
        return Ok(SceneTimelineNeighbors {
            current_scene_story_time_label: story_time_label,
            previous: Vec::new(),
            next: Vec::new(),
        });
    };

    let map_neighbor = |row: &rusqlite::Row<'_>| -> rusqlite::Result<TimelineNeighbor> {
        Ok(TimelineNeighbor {
            id: row.get(0)?,
            title: row.get(1)?,
            story_time_label: row.get(2)?,
            synopsis: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
        })
    };

    let mut prev_stmt = conn.prepare(
        "SELECT id, title, story_time_label, synopsis FROM tree_nodes
         WHERE project_id = ?1 AND node_type = 'scene' AND id != ?2 AND archived_at IS NULL
           AND story_time_order IS NOT NULL AND story_time_order < ?3
         ORDER BY story_time_order COLLATE BINARY DESC
         LIMIT 3",
    )?;
    let previous: Vec<TimelineNeighbor> = prev_stmt
        .query_map(params![project_id, scene_id, order_key], map_neighbor)?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut next_stmt = conn.prepare(
        "SELECT id, title, story_time_label, synopsis FROM tree_nodes
         WHERE project_id = ?1 AND node_type = 'scene' AND id != ?2 AND archived_at IS NULL
           AND story_time_order IS NOT NULL AND story_time_order > ?3
         ORDER BY story_time_order COLLATE BINARY ASC
         LIMIT 3",
    )?;
    let next: Vec<TimelineNeighbor> = next_stmt
        .query_map(params![project_id, scene_id, order_key], map_neighbor)?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    Ok(SceneTimelineNeighbors {
        current_scene_story_time_label: story_time_label,
        previous,
        next,
    })
}

#[derive(Debug, Clone)]
struct ForeshadowLabelInput {
    payoff_confirmed: bool,
    abandoned: bool,
    load_bearing: Option<String>,
}

#[derive(Debug, Clone)]
struct SetupLabelInput {
    foreshadow_id: String,
    is_orphan: bool,
    strength: Option<String>,
    ai_strength: Option<String>,
    ai_reasoning: Option<String>,
}

fn is_valid_strength(s: &str) -> bool {
    matches!(s, "subtle" | "moderate" | "overt")
}

fn is_persona_evaluation(v: &serde_json::Value) -> bool {
    v.as_object().is_some_and(|o| {
        o.get("strength")
            .and_then(|s| s.as_str())
            .is_some_and(is_valid_strength)
            && o.get("reasoning").and_then(|r| r.as_str()).is_some()
    })
}

/// Mirrors `safeParseAiEvaluation` in `src/features/foreshadow/types.ts`.
pub fn safe_parse_ai_evaluation(json: Option<&str>) -> bool {
    let Some(json) = json else {
        return false;
    };
    if json.is_empty() {
        return false;
    }
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(json) else {
        return false;
    };
    let Some(obj) = parsed.as_object() else {
        return false;
    };
    let (Some(careful), Some(casual), Some(skim)) =
        (obj.get("careful"), obj.get("casual"), obj.get("skim"))
    else {
        return false;
    };
    is_persona_evaluation(careful) && is_persona_evaluation(casual) && is_persona_evaluation(skim)
}

fn effective_setup_strength(setup: &SetupLabelInput) -> Option<String> {
    if let Some(s) = &setup.strength {
        return Some(s.clone());
    }
    if let Some(reasoning) = setup.ai_reasoning.as_deref() {
        if safe_parse_ai_evaluation(Some(reasoning)) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(reasoning) {
                if let Some(strength) = parsed
                    .get("careful")
                    .and_then(|c| c.get("strength"))
                    .and_then(|s| s.as_str())
                {
                    return Some(strength.to_string());
                }
            }
        }
    }
    setup.ai_strength.clone()
}

fn is_setup_weak(setup: &SetupLabelInput) -> bool {
    effective_setup_strength(setup).as_deref() == Some("subtle")
}

/// Mirrors `deriveLabel` in `src/features/foreshadow/deriveLabel.ts`.
fn derive_label(f: &ForeshadowLabelInput, setup_count: i64, any_weak: bool) -> &'static str {
    if f.abandoned {
        return "abandoned";
    }
    if setup_count == 0 && f.payoff_confirmed {
        return "orphan_payoff";
    }
    if setup_count == 0 {
        return "planned";
    }
    if f.payoff_confirmed {
        return "paid";
    }
    if any_weak {
        match f.load_bearing.as_deref() {
            Some("critical") => return "critical_weak",
            Some("optional") => return "seeded",
            _ => return "needs_strengthening",
        }
    }
    "seeded"
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenForeshadowSummary {
    pub id: String,
    pub title: String,
    pub intent: String,
    pub load_bearing: Option<String>,
    pub setup_count: i64,
    pub version: i64,
    /// 派生ラベル (seeded / needs_strengthening / critical_weak / planned 等)。
    /// チャット executor は出力から落とすが、宣言済みツール契約 (toolDefinitions の説明) と
    /// 伏線整理ユースケースに合わせ MCP では返す (意図的な差分・docs に明記)。
    pub derived_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settled: Option<bool>,
}

/// (id, title, intent, load_bearing, payoff_confirmed, abandoned, updated_at, version) for a foreshadow row.
type OpenForeshadowRow = (
    String,
    String,
    Option<String>,
    Option<String>,
    bool,
    bool,
    i64,
    i64,
);

/// Unabandoned foreshadows, optionally including payoff-confirmed rows.
/// derivedLabel はチャット出力では落ちるが、MCP では宣言契約どおり返す (意図的差分)。
pub fn list_open_foreshadows(
    conn: &Connection,
    project_id: &str,
    include_settled: bool,
) -> Result<Vec<OpenForeshadowSummary>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT id, title, intent, load_bearing, payoff_confirmed, abandoned, updated_at, version
         FROM foreshadows f
         WHERE project_id = ?1 AND abandoned = 0 AND (payoff_confirmed = 0 OR ?2 = 1)
           AND {FORESHADOW_VISIBLE_TO_AI}"
    ))?;
    let rows: Vec<OpenForeshadowRow> = stmt
        .query_map(params![project_id, include_settled], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get::<_, i64>(4)? != 0,
                row.get::<_, i64>(5)? != 0,
                row.get(6)?,
                row.get(7)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let ids: Vec<String> = rows.iter().map(|r| r.0.clone()).collect();
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
    let setup_sql = format!(
        "SELECT foreshadow_id, is_orphan, strength, ai_strength, ai_reasoning
         FROM foreshadow_setups
         WHERE foreshadow_id IN ({placeholders})
           AND NOT EXISTS (
             SELECT 1 FROM tree_nodes tn
             WHERE tn.id = foreshadow_setups.scene_id
               AND (tn.archived_at IS NOT NULL OR NOT {NODE_AI_VISIBLE}))"
    );
    let setup_params: Vec<rusqlite::types::Value> = ids
        .iter()
        .map(|id| rusqlite::types::Value::Text(id.clone()))
        .collect();
    let mut setup_stmt = conn.prepare(&setup_sql)?;
    let setups: Vec<SetupLabelInput> = setup_stmt
        .query_map(rusqlite::params_from_iter(setup_params.iter()), |row| {
            Ok(SetupLabelInput {
                foreshadow_id: row.get(0)?,
                is_orphan: row.get::<_, i64>(1)? != 0,
                strength: row.get(2)?,
                ai_strength: row.get(3)?,
                ai_reasoning: row.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut count_map: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    let mut weak_map: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    for s in &setups {
        if s.is_orphan {
            continue;
        }
        *count_map.entry(s.foreshadow_id.clone()).or_insert(0) += 1;
        if is_setup_weak(s) {
            weak_map.insert(s.foreshadow_id.clone(), true);
        }
    }

    let load_bearing_priority = |lb: Option<&str>| -> i32 {
        match lb {
            Some("critical") => 0,
            Some("supporting") => 1,
            Some("optional") => 2,
            _ => 3,
        }
    };

    let mut summaries: Vec<(OpenForeshadowSummary, bool, i32, i64)> = rows
        .into_iter()
        .map(
            |(
                id,
                title,
                intent,
                load_bearing,
                payoff_confirmed,
                abandoned,
                updated_at,
                version,
            )| {
                let setup_count = count_map.get(&id).copied().unwrap_or(0);
                let label_input = ForeshadowLabelInput {
                    payoff_confirmed,
                    abandoned,
                    load_bearing: load_bearing.clone(),
                };
                let derived = derive_label(
                    &label_input,
                    setup_count,
                    weak_map.get(&id).copied().unwrap_or(false),
                );
                let priority = load_bearing_priority(load_bearing.as_deref());
                let summary = OpenForeshadowSummary {
                    id,
                    title,
                    intent: intent.unwrap_or_default(),
                    load_bearing,
                    setup_count,
                    version,
                    derived_label: derived.to_string(),
                    settled: if include_settled && payoff_confirmed {
                        Some(true)
                    } else {
                        None
                    },
                };
                (summary, payoff_confirmed, priority, updated_at)
            },
        )
        .collect();

    summaries.sort_by(|a, b| {
        a.1.cmp(&b.1)
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| b.3.cmp(&a.3))
    });

    Ok(summaries.into_iter().map(|(s, _, _, _)| s).collect())
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeshadowPayoffScene {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeshadowSetupDetail {
    pub scene_id: String,
    pub scene_title: String,
    pub kind: String,
    pub strength: Option<String>,
    pub attribution: String,
    pub ai_rationale: String,
    pub is_orphan: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeshadowDetail {
    pub id: String,
    pub title: String,
    pub intent: String,
    pub notes: String,
    pub load_bearing: Option<String>,
    pub payoff_confirmed: bool,
    pub abandoned: bool,
    pub version: i64,
    pub payoff_scene: Option<ForeshadowPayoffScene>,
    pub setups: Vec<ForeshadowSetupDetail>,
}

/// Single foreshadow detail scoped to project_id. Setup strength: strength ?? aiStrength ?? null.
pub fn get_foreshadow_detail(
    conn: &Connection,
    project_id: &str,
    foreshadow_id: &str,
) -> Result<Option<ForeshadowDetail>> {
    let row = conn.query_row(
        &format!(
            "SELECT id, title, intent, notes, load_bearing, payoff_confirmed, abandoned, payoff_scene_id, version
             FROM foreshadows f WHERE id = ?1 AND project_id = ?2 AND {FORESHADOW_VISIBLE_TO_AI}"
        ),
        params![foreshadow_id, project_id],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, i64>(5)? != 0,
                row.get::<_, i64>(6)? != 0,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, i64>(8)?,
            ))
        },
    );

    let (
        id,
        title,
        intent,
        notes,
        load_bearing,
        payoff_confirmed,
        abandoned,
        payoff_scene_id,
        version,
    ) = match row {
        Ok(v) => v,
        Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(None),
        Err(e) => return Err(e.into()),
    };

    // The payoff FK and setup scene_ids are resolved against tree_nodes; both
    // must stay project-scoped so an anomalous cross-project FK (manual DB edit
    // / import bug) cannot leak a foreign scene's title via this gated tool.
    let payoff_scene = if let Some(psid) = payoff_scene_id {
        conn.query_row(
            &format!(
                "SELECT id, title FROM tree_nodes tn WHERE id = ?1 AND project_id = ?2
                   AND archived_at IS NULL AND {NODE_AI_VISIBLE}"
            ),
            params![psid, project_id],
            |row| {
                Ok(ForeshadowPayoffScene {
                    id: row.get(0)?,
                    title: row.get(1)?,
                })
            },
        )
        .ok()
    } else {
        None
    };

    let mut setup_stmt = conn.prepare(&format!(
        "SELECT fs.scene_id, fs.kind, fs.strength, fs.ai_strength, fs.attribution,
                fs.ai_rationale, fs.is_orphan, tn.title
         FROM foreshadow_setups fs
         INNER JOIN tree_nodes tn ON fs.scene_id = tn.id
         WHERE fs.foreshadow_id = ?1 AND tn.project_id = ?2
           AND tn.archived_at IS NULL AND {NODE_AI_VISIBLE}"
    ))?;
    let setups: Vec<ForeshadowSetupDetail> = setup_stmt
        .query_map(params![foreshadow_id, project_id], |row| {
            let strength: Option<String> = row.get(2)?;
            let ai_strength: Option<String> = row.get(3)?;
            Ok(ForeshadowSetupDetail {
                scene_id: row.get(0)?,
                scene_title: row.get(7)?,
                kind: row.get(1)?,
                strength: strength.or(ai_strength),
                attribution: row.get(4)?,
                ai_rationale: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
                is_orphan: row.get::<_, i64>(6)? != 0,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    Ok(Some(ForeshadowDetail {
        id,
        title,
        intent: intent.unwrap_or_default(),
        notes: notes.unwrap_or_default(),
        load_bearing,
        payoff_confirmed,
        abandoned,
        version,
        payoff_scene,
        setups,
    }))
}

pub fn get_project_stats(conn: &Connection, project_id: &str) -> Result<ProjectStats> {
    let scene_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tree_nodes WHERE project_id = ?1 AND node_type = 'scene'",
        params![project_id],
        |row| row.get(0),
    )?;
    let folder_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tree_nodes WHERE project_id = ?1 AND node_type = 'folder'",
        params![project_id],
        |row| row.get(0),
    )?;
    let codex_entry_count: i64 = conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM codex_entries e
             WHERE e.project_id = ?1 AND {CODEX_VISIBLE_WITHOUT_SCENE}"
        ),
        params![project_id],
        |row| row.get(0),
    )?;

    // Status distribution
    let mut stmt = conn.prepare(
        "SELECT COALESCE(status, 'none'), COUNT(*)
         FROM tree_nodes WHERE project_id = ?1 AND node_type = 'scene'
         GROUP BY status ORDER BY COUNT(*) DESC",
    )?;
    let status_distribution: Vec<(String, i64)> = stmt
        .query_map(params![project_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    // Codex by type
    let mut stmt = conn.prepare(&format!(
        "SELECT COALESCE(ct.label, e.type), COUNT(*)
         FROM codex_entries e
         LEFT JOIN codex_types ct ON ct.project_id = e.project_id AND ct.slug = e.type
         WHERE e.project_id = ?1 AND {CODEX_VISIBLE_WITHOUT_SCENE}
         GROUP BY e.type ORDER BY COUNT(*) DESC"
    ))?;
    let codex_by_type: Vec<(String, i64)> = stmt
        .query_map(params![project_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    Ok(ProjectStats {
        scene_count,
        folder_count,
        status_distribution,
        codex_entry_count,
        codex_by_type,
    })
}

// ─── Chronicle (作中年表) ─────────────────────────────────────────────────────
//
// Mirrors `src/features/chronicle/api.ts`. All reads are scoped to the active
// project: `events` carries `project_id`, and the association tables
// (event_participants / scene_events) do not, so they INNER JOIN `events` and
// gate on `events.project_id` (XPROJ read defense — single grimodex.db holds
// every project). Writes are tracked the same way the in-app agent tools are
// (`commands/agent_writes.rs::agent_event_*`): one BEGIN IMMEDIATE tx writes the
// entity rows + undo_journal + change_events(domain "event"), surface = "mcp".

/// Full event row (camelCase JSON), enough for list/detail/timeline shaping.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChronicleEventRow {
    pub id: String,
    pub title: String,
    pub note: Option<String>,
    pub ordinal: String,
    pub primary_codex_id: Option<String>,
    pub location_codex_id: Option<String>,
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub start_minute: Option<i64>,
    pub end_minute: Option<i64>,
    pub start_granularity: String,
    pub end_granularity: String,
    pub precision: String,
    pub kind: String,
    pub version: i64,
    /// 開示の場面。作者の欄があればそれ、無ければ旧欄（一覧の SQL で決める）。
    #[serde(skip_serializing)]
    pub reveal_scene_id: Option<String>,
}

impl ChronicleEventRow {
    pub fn effective_precision(&self) -> &str {
        grimodex_core::chronicle_time::effective_event_precision(
            self.start_time, &self.start_granularity, &self.precision,
        )
    }
}

#[derive(Debug, Clone)]
pub struct ChronicleParticipant {
    pub event_id: String,
    pub codex_entry_id: String,
    pub role: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ChronicleSceneEvent {
    pub scene_id: String,
    pub event_id: String,
}

#[derive(Debug, Clone)]
pub struct ChronicleRelation {
    pub cause_id: String,
    pub effect_id: String,
}

pub use grimodex_db::chronicle_read::{chronicle_get_calendar, ChronicleCalendarRaw};

/// camelCase write result (same shape as foreshadow/codex `AgentWriteResult`).
// The MCP tool surface now delegates to the canonical agent writers. These
// helpers remain for the legacy db-level test fixtures until those fixtures
// are migrated to the tool boundary.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct EventWriteResult {
    pub entity_id: String,
    pub version: i64,
    pub change_event_uid: String,
    pub undo_journal_id: String,
}

fn map_chronicle_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChronicleEventRow> {
    Ok(ChronicleEventRow {
        id: row.get(0)?,
        title: row.get(1)?,
        note: row.get(2)?,
        ordinal: row.get(3)?,
        primary_codex_id: row.get(4)?,
        location_codex_id: row.get(5)?,
        start_time: row.get(6)?,
        end_time: row.get(7)?,
        start_minute: row.get(8)?,
        end_minute: row.get(9)?,
        start_granularity: row.get(10)?,
        end_granularity: row.get(11)?,
        precision: row.get(12)?,
        kind: row.get(13)?,
        version: row.get(14)?,
        reveal_scene_id: row.get(15)?,
    })
}

/// All events for the project, ordered `ordinal ASC, id ASC` (matches
/// `listEvents`). The deterministic order is the contract the stable snapshot
/// sorts rely on.
pub fn chronicle_list_events(
    conn: &Connection,
    project_id: &str,
) -> Result<Vec<ChronicleEventRow>> {
    // The shared source for all Chronicle read tools; scope rows to the active project.
    let reveal = reveal_scene_sql(conn)?;
    let mut stmt = conn.prepare(&format!(
        "SELECT id, title, note, ordinal, primary_codex_id, location_codex_id,
                start_time, end_time, start_minute, end_minute,
                start_granularity, end_granularity, precision, kind, version,
                {reveal}
         FROM events WHERE project_id = ?1
         ORDER BY ordinal ASC, id ASC",
    ))?;
    let rows = stmt
        .query_map(params![project_id], map_chronicle_event)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("chronicle_list_events failed")?;
    Ok(rows)
}

/// Codex entries the Chronicle tools must omit, scoped to the active project.
pub fn chronicle_hidden_codex_ids(conn: &Connection, project_id: &str) -> Result<HashSet<String>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT e.id FROM codex_entries e
         WHERE e.project_id = ?1 AND NOT ({CODEX_VISIBLE_WITHOUT_SCENE})"
    ))?;
    let ids = stmt
        .query_map(params![project_id], |row| row.get(0))?
        .collect::<rusqlite::Result<HashSet<String>>>()
        .context("chronicle_hidden_codex_ids failed")?;
    Ok(ids)
}

/// Project-scoped participants (INNER JOIN events for project gate).
pub fn chronicle_list_participants(
    conn: &Connection,
    project_id: &str,
    hidden_codex_ids: &HashSet<String>,
) -> Result<Vec<ChronicleParticipant>> {
    let mut stmt = conn.prepare(
        "SELECT ep.event_id, ep.codex_entry_id, ep.role
         FROM event_participants ep
         JOIN events e ON e.id = ep.event_id
         WHERE e.project_id = ?1
         ORDER BY ep.event_id, ep.codex_entry_id",
    )?;
    let rows = stmt
        .query_map(params![project_id], |row| {
            Ok(ChronicleParticipant {
                event_id: row.get(0)?,
                codex_entry_id: row.get(1)?,
                role: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("chronicle_list_participants failed")?;
    Ok(rows
        .into_iter()
        .filter(|p| !hidden_codex_ids.contains(&p.codex_entry_id))
        .collect())
}

/// Project-scoped scene↔event bridge (INNER JOIN events for project gate).
pub fn chronicle_list_scene_events(
    conn: &Connection,
    project_id: &str,
) -> Result<Vec<ChronicleSceneEvent>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT se.scene_id, se.event_id
         FROM scene_events se
         JOIN events e ON e.id = se.event_id
         WHERE e.project_id = ?1 AND NOT EXISTS (
             SELECT 1 FROM tree_nodes tn WHERE tn.id = se.scene_id AND NOT {NODE_AI_VISIBLE})
         ORDER BY se.event_id, se.scene_id"
    ))?;
    let rows = stmt
        .query_map(params![project_id], |row| {
            Ok(ChronicleSceneEvent {
                scene_id: row.get(0)?,
                event_id: row.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("chronicle_list_scene_events failed")?;
    Ok(rows)
}

/// Causal edges for the project (event_relations carries project_id directly).
pub fn chronicle_list_relations(
    conn: &Connection,
    project_id: &str,
) -> Result<Vec<ChronicleRelation>> {
    let mut stmt = conn.prepare(
        "SELECT cause_event_id, effect_event_id FROM event_relations
         WHERE project_id = ?1
         ORDER BY cause_event_id, effect_event_id",
    )?;
    let rows = stmt
        .query_map(params![project_id], |row| {
            Ok(ChronicleRelation {
                cause_id: row.get(0)?,
                effect_id: row.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("chronicle_list_relations failed")?;
    Ok(rows)
}

/// codex id → display name for the project (XPROJ scoped).
pub fn chronicle_codex_names(
    conn: &Connection,
    project_id: &str,
    hidden_codex_ids: &HashSet<String>,
) -> Result<std::collections::HashMap<String, String>> {
    let mut stmt = conn.prepare("SELECT id, name FROM codex_entries WHERE project_id = ?1")?;
    let rows = stmt
        .query_map(params![project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .filter(|(id, _)| !hidden_codex_ids.contains(id))
        .collect())
}

/// scene id → title for the project (used to label scene links in detail).
pub fn chronicle_scene_titles(
    conn: &Connection,
    project_id: &str,
) -> Result<std::collections::HashMap<String, String>> {
    let mut stmt = conn.prepare(
        "SELECT id, title FROM tree_nodes WHERE project_id = ?1 AND node_type = 'scene'",
    )?;
    let rows = stmt
        .query_map(params![project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().collect())
}

/// 開示の場面の式。作者の欄が無い版の DB（前の版を読み専用で開いた時）は、旧欄だけを読む。
fn reveal_scene_sql(conn: &Connection) -> Result<&'static str> {
    Ok(
        if grimodex_core::workspace_schema::has_author_reveal_scene_column(conn)? {
            "COALESCE(NULLIF(author_reveal_scene_id, ''), NULLIF(reveal_scene_id, ''))"
        } else {
            "NULLIF(reveal_scene_id, '')"
        },
    )
}

/// プロジェクト内イベントの id と開示場面 id を返す。作者の欄があればそれ、無ければ旧欄。
pub fn chronicle_event_reveal_scene_ids(
    conn: &Connection,
    project_id: &str,
) -> Result<Vec<(String, String)>> {
    let reveal = reveal_scene_sql(conn)?;
    let mut stmt = conn.prepare(&format!(
        "SELECT id, {reveal} AS scene
         FROM events
         WHERE project_id = ?1
           AND {reveal} IS NOT NULL",
    ))?;
    let rows = stmt
        .query_map(params![project_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("chronicle_event_reveal_scene_ids failed")?;
    Ok(rows)
}

// ─── Chronicle writes (tracked, surface="mcp") ───────────────────────────────

/// Run `f` inside a BEGIN IMMEDIATE transaction; COMMIT on Ok, ROLLBACK on Err.
#[allow(dead_code)]
fn in_immediate_tx<T>(
    conn: &Connection,
    f: impl FnOnce(&Connection) -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.execute_batch("BEGIN IMMEDIATE")?;
    match f(conn) {
        Ok(v) => {
            grimodex_core::commit_or_rollback(conn)?;
            Ok(v)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

/// Self-contained snapshot of an event row + participants + scene links +
/// relations (both directions). Unlike `agent_writes.rs::collect_event_snapshot`,
/// this legacy MCP snapshot omits `authorRevealSceneId`.
#[allow(dead_code)]
fn collect_event_snapshot(conn: &Connection, event_id: &str) -> anyhow::Result<serde_json::Value> {
    use serde_json::json;
    let event_json: String = conn.query_row(
        "SELECT json_object(
            'id', id, 'projectId', project_id, 'title', title, 'note', note,
            'detail', detail,
            'ordinal', ordinal, 'primaryCodexId', primary_codex_id,
            'laneGroup', lane_group,
            'locationCodexId', location_codex_id, 'startTime', start_time,
            'endTime', end_time, 'startMinute', start_minute,
            'endMinute', end_minute, 'startGranularity', start_granularity,
            'endGranularity', end_granularity, 'precision', precision, 'kind', kind,
            'secret', secret, 'revealSceneId', reveal_scene_id,
            'version', version,
            'createdAt', created_at, 'updatedAt', updated_at
         ) FROM events WHERE id = ?1",
        params![event_id],
        |row| row.get(0),
    )?;
    let event_data: serde_json::Value = serde_json::from_str(&event_json)?;

    let participants = {
        let mut stmt = conn.prepare(
            "SELECT codex_entry_id, role FROM event_participants
             WHERE event_id = ?1 ORDER BY codex_entry_id",
        )?;
        let rows = stmt.query_map(params![event_id], |row| {
            let codex_entry_id: String = row.get(0)?;
            let role: Option<String> = row.get(1)?;
            Ok(json!({ "codexEntryId": codex_entry_id, "role": role }))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let scene_links = {
        let mut stmt = conn
            .prepare("SELECT scene_id FROM scene_events WHERE event_id = ?1 ORDER BY scene_id")?;
        let rows = stmt.query_map(params![event_id], |row| row.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let relations_as_cause = {
        let mut stmt = conn.prepare(
            "SELECT project_id, effect_event_id FROM event_relations
             WHERE cause_event_id = ?1 ORDER BY effect_event_id",
        )?;
        let rows = stmt.query_map(params![event_id], |row| {
            let project_id: String = row.get(0)?;
            let effect_event_id: String = row.get(1)?;
            Ok(json!({ "projectId": project_id, "effectEventId": effect_event_id }))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let relations_as_effect = {
        let mut stmt = conn.prepare(
            "SELECT project_id, cause_event_id FROM event_relations
             WHERE effect_event_id = ?1 ORDER BY cause_event_id",
        )?;
        let rows = stmt.query_map(params![event_id], |row| {
            let project_id: String = row.get(0)?;
            let cause_event_id: String = row.get(1)?;
            Ok(json!({ "projectId": project_id, "causeEventId": cause_event_id }))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    Ok(json!({
        "eventData": event_data,
        "participants": participants,
        "sceneLinks": scene_links,
        "relations": {
            "asCause": relations_as_cause,
            "asEffect": relations_as_effect,
        },
    }))
}

#[allow(dead_code)]
fn collect_participants_json(
    conn: &Connection,
    event_id: &str,
) -> anyhow::Result<serde_json::Value> {
    use serde_json::json;
    let version: i64 = conn.query_row(
        "SELECT version FROM events WHERE id = ?1",
        params![event_id],
        |row| row.get(0),
    )?;
    let mut stmt = conn.prepare(
        "SELECT codex_entry_id, role FROM event_participants
         WHERE event_id = ?1 ORDER BY codex_entry_id",
    )?;
    let rows = stmt.query_map(params![event_id], |row| {
        let codex_entry_id: String = row.get(0)?;
        let role: Option<String> = row.get(1)?;
        Ok(json!({ "codexEntryId": codex_entry_id, "role": role }))
    })?;
    let participants = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({
        "eventId": event_id,
        "version": version,
        "participants": participants,
    }))
}

/// Return the active-project event version, or `None` if the id is not in the project.
#[allow(dead_code)]
fn visible_event_version(
    conn: &Connection,
    project_id: &str,
    event_id: &str,
) -> anyhow::Result<Option<i64>> {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT version FROM events WHERE id = ?1 AND project_id = ?2",
        params![event_id, project_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(Into::into)
}

#[allow(dead_code)]
struct VisibleEventDateState {
    version: i64,
    start_time: Option<i64>,
    end_time: Option<i64>,
    start_minute: Option<i64>,
    end_minute: Option<i64>,
    start_granularity: String,
    end_granularity: String,
    precision: String,
}

#[allow(dead_code)]
fn visible_event_date_state(
    conn: &Connection,
    project_id: &str,
    event_id: &str,
) -> anyhow::Result<Option<VisibleEventDateState>> {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT version, start_time, end_time, start_minute, end_minute,
                start_granularity, end_granularity, precision
         FROM events
         WHERE id = ?1 AND project_id = ?2",
        params![event_id, project_id],
        |row| {
            Ok(VisibleEventDateState {
                version: row.get(0)?,
                start_time: row.get(1)?,
                end_time: row.get(2)?,
                start_minute: row.get(3)?,
                end_minute: row.get(4)?,
                start_granularity: row.get(5)?,
                end_granularity: row.get(6)?,
                precision: row.get(7)?,
            })
        },
    )
    .optional()
    .map_err(Into::into)
}

#[allow(dead_code)]
fn ensure_chronicle_codex_in_project(
    conn: &Connection,
    project_id: &str,
    codex_id: &str,
) -> anyhow::Result<()> {
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        params![codex_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        exists == 1,
        "codex entry '{}' not found in project '{}'",
        codex_id,
        project_id
    );
    Ok(())
}

#[allow(dead_code)]
fn ensure_chronicle_scene_in_project(
    conn: &Connection,
    project_id: &str,
    scene_id: &str,
) -> anyhow::Result<()> {
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
        params![scene_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        exists == 1,
        "scene '{}' not found in project '{}'",
        scene_id,
        project_id
    );
    Ok(())
}

/// Parameters for `chronicle_create_event`. Defaults: title="", ordinal="a0",
/// precision="exact", kind="generic". Only tests call this; the MCP tool uses
/// `agent_event_create_impl`, which appends after the project's last event.
/// XPROJ: the event's `project_id` is the server scope.
#[allow(dead_code)]
pub struct ChronicleCreateInput<'a> {
    pub project_id: &'a str,
    pub session_id: &'a str,
    pub title: Option<&'a str>,
    pub note: Option<&'a str>,
    pub ordinal: Option<&'a str>,
    pub primary_codex_id: Option<&'a str>,
    pub location_codex_id: Option<&'a str>,
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub start_minute: Option<i64>,
    pub end_minute: Option<i64>,
    /// Defaults to "none" when omitted (matches `agent_event_create_impl`).
    pub start_granularity: Option<&'a str>,
    /// Defaults to "none" when omitted (matches `agent_event_create_impl`).
    pub end_granularity: Option<&'a str>,
    pub precision: Option<&'a str>,
    pub kind: Option<&'a str>,
    /// AI 秘匿（reveal アンカー方式）。省略時 false=表示。
    pub secret: Option<bool>,
    /// 読む順の開示アンカー（明示上書き・空/None=自動導出 or 恒久秘匿）。
    pub reveal_scene_id: Option<&'a str>,
    pub participant_codex_ids: &'a [String],
    pub scene_ids: &'a [String],
}

#[allow(dead_code)]
pub fn chronicle_create_event(
    conn: &Connection,
    input: ChronicleCreateInput<'_>,
) -> Result<EventWriteResult> {
    use grimodex_core::change_events::{append_change_events_in_tx, AppendChangeEvent};
    use grimodex_core::undo_journal::{insert_undo_journal_in_tx, UndoJournalInsert};
    use serde_json::json;

    let event_id = uuid::Uuid::new_v4().to_string();
    let undo_id = uuid::Uuid::new_v4().to_string();
    let event_uid = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    let title = input.title.unwrap_or("");
    let ordinal = input.ordinal.unwrap_or("a0");
    let precision = input.precision.unwrap_or("exact");
    let kind = input.kind.unwrap_or("generic");
    let start_granularity = resolve_chronicle_granularity(
        input.start_granularity,
        "none",
        input.start_time.is_some(),
        input.start_minute.is_some(),
    );
    let end_granularity = resolve_chronicle_granularity(
        input.end_granularity,
        "none",
        input.end_time.is_some(),
        input.end_minute.is_some(),
    );
    let secret = input.secret.unwrap_or(false);
    // 空文字の reveal は NULL（自動導出/恒久秘匿）に正規化。
    let reveal_scene_id = input.reveal_scene_id.filter(|s| !s.is_empty());

    in_immediate_tx(conn, |conn| {
        grimodex_core::chronicle_time::validate_event_create_dates(
            input.start_time,
            input.start_minute,
            start_granularity,
            input.end_time,
            input.end_minute,
            end_granularity,
        )?;
        let canonical_start = normalize_chronicle_timestamp(ChronicleTimestamp {
            day: input.start_time,
            minute: input.start_minute,
            granularity: start_granularity,
        });
        let canonical_end = normalize_chronicle_timestamp(ChronicleTimestamp {
            day: input.end_time,
            minute: input.end_minute,
            granularity: end_granularity,
        });
        validate_canonical_chronicle_date_range(ChronicleDateRange {
            start: canonical_start,
            end: canonical_end,
        })?;
        if let Some(codex_id) = input.primary_codex_id {
            ensure_chronicle_codex_in_project(conn, input.project_id, codex_id)?;
        }
        if let Some(codex_id) = input.location_codex_id {
            ensure_chronicle_codex_in_project(conn, input.project_id, codex_id)?;
        }
        if let Some(scene_id) = reveal_scene_id {
            ensure_chronicle_scene_in_project(conn, input.project_id, scene_id)?;
        }
        for codex_id in input.participant_codex_ids {
            ensure_chronicle_codex_in_project(conn, input.project_id, codex_id)?;
        }
        for scene_id in input.scene_ids {
            ensure_chronicle_scene_in_project(conn, input.project_id, scene_id)?;
        }
        conn.execute(
            "INSERT INTO events
             (id, project_id, title, note, ordinal, primary_codex_id,
              location_codex_id, start_time, end_time, start_minute, end_minute,
              start_granularity, end_granularity, precision, kind,
              secret, reveal_scene_id, created_at, updated_at, version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18, 1)",
            params![
                event_id,
                input.project_id,
                title,
                input.note,
                ordinal,
                input.primary_codex_id,
                input.location_codex_id,
                canonical_start.day,
                canonical_end.day,
                canonical_start.minute,
                canonical_end.minute,
                start_granularity,
                end_granularity,
                precision,
                kind,
                secret,
                reveal_scene_id,
                now,
            ],
        )?;
        for codex_id in input.participant_codex_ids {
            conn.execute(
                "INSERT OR IGNORE INTO event_participants (event_id, codex_entry_id, role)
                 VALUES (?1, ?2, NULL)",
                params![event_id, codex_id],
            )?;
        }
        for scene_id in input.scene_ids {
            let incarnation_token = uuid::Uuid::new_v4().to_string();
            conn.execute(
                "INSERT OR IGNORE INTO scene_events
                 (scene_id, event_id, incarnation_token) VALUES (?1, ?2, ?3)",
                params![scene_id, event_id, incarnation_token],
            )?;
        }

        let after = collect_event_snapshot(conn, &event_id)?.to_string();
        insert_undo_journal_in_tx(
            conn,
            UndoJournalInsert {
                id: &undo_id,
                project_id: input.project_id,
                surface: "mcp",
                entity_kind: "event",
                entity_id: &event_id,
                op_kind: "create",
                before_json: None,
                after_json: Some(&after),
                base_version: 0,
                result_version: 1,
                change_event_uid: Some(&event_uid),
            },
        )?;
        append_change_events_in_tx(
            conn,
            input.project_id,
            input.session_id,
            &[AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "event".to_string(),
                op_type: "event.create".to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(event_id.clone()),
                payload: json!({ "title": title, "kind": kind }).to_string(),
                timestamp,
            }],
        )?;
        Ok(EventWriteResult {
            entity_id: event_id.clone(),
            version: 1,
            change_event_uid: event_uid.clone(),
            undo_journal_id: undo_id.clone(),
        })
    })
}

#[derive(Default)]
#[allow(dead_code)]
pub struct ChroniclePatch<'a> {
    pub title: Option<&'a str>,
    pub note: Option<&'a str>,
    pub ordinal: Option<&'a str>,
    pub primary_codex_id: Option<&'a str>,
    pub location_codex_id: Option<&'a str>,
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub start_minute: Option<i64>,
    pub end_minute: Option<i64>,
    pub start_granularity: Option<&'a str>,
    pub end_granularity: Option<&'a str>,
    pub precision: Option<&'a str>,
    pub kind: Option<&'a str>,
    /// AI 秘匿（reveal アンカー方式）。set-if-present。
    pub secret: Option<bool>,
    /// 読む順の開示アンカー（set-if-present・空文字は NULL=自動導出へ戻す）。
    pub reveal_scene_id: Option<&'a str>,
}

/// `Ok(None)` = event not found in this project (XPROJ-safe; nothing written).
#[allow(dead_code)]
pub fn chronicle_update_event(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    event_id: &str,
    base_version: i64,
    patch: ChroniclePatch<'_>,
) -> Result<Option<EventWriteResult>> {
    use grimodex_core::change_events::{append_change_events_in_tx, AppendChangeEvent};
    use grimodex_core::undo_journal::{insert_undo_journal_in_tx, UndoJournalInsert};
    use rusqlite::types::Value as V;
    use serde_json::json;

    let undo_id = uuid::Uuid::new_v4().to_string();
    let event_uid = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    in_immediate_tx(conn, |conn| {
        let Some(current) = visible_event_date_state(conn, project_id, event_id)? else {
            return Ok(None);
        };
        anyhow::ensure!(
            base_version == current.version,
            "event '{}' version conflict: expected {}, found {}",
            event_id,
            base_version,
            current.version
        );
        let start_granularity = resolve_chronicle_granularity(
            patch.start_granularity,
            &current.start_granularity,
            patch.start_time.is_some() && patch.start_time != current.start_time,
            patch.start_minute.is_some() && patch.start_minute != current.start_minute,
        );
        let end_granularity = resolve_chronicle_granularity(
            patch.end_granularity,
            &current.end_granularity,
            patch.end_time.is_some() && patch.end_time != current.end_time,
            patch.end_minute.is_some() && patch.end_minute != current.end_minute,
        );
        let merged_start = ChronicleTimestamp {
            day: patch.start_time.or(current.start_time),
            minute: patch.start_minute.or(current.start_minute),
            granularity: start_granularity,
        };
        let merged_end = ChronicleTimestamp {
            day: patch.end_time.or(current.end_time),
            minute: patch.end_minute.or(current.end_minute),
            granularity: end_granularity,
        };
        let touches_chronicle_date = merged_start.day != current.start_time
            || merged_start.minute != current.start_minute
            || merged_start.granularity != current.start_granularity
            || merged_end.day != current.end_time
            || merged_end.minute != current.end_minute
            || merged_end.granularity != current.end_granularity;
        let repair = grimodex_db::chronicle_date_migration::date_repair_if_needed(
            conn, project_id, event_id, touches_chronicle_date, merged_start,
            patch.precision, &current.precision,
        )?;
        let (canonical_start, canonical_end) = if let Some(repair) = repair {
            let range = repair.range(merged_end);
            (range.start, range.end)
        } else if touches_chronicle_date {
            require_event_date(merged_start.day, merged_start.granularity)?;
            let start = normalize_chronicle_timestamp(merged_start);
            let end = normalize_chronicle_timestamp(merged_end);
            validate_canonical_chronicle_date_range(ChronicleDateRange { start, end })?;
            (start, end)
        } else {
            // Preserve legacy coarse+minute rows during unrelated writes while
            // retaining the established range/minute compatibility checks.
            if require_event_date(merged_start.day, merged_start.granularity).is_ok() {
                validate_chronicle_date_range(ChronicleDateRange {
                    start: merged_start,
                    end: merged_end,
                })?;
            }
            (merged_start, merged_end)
        };
        if let Some(codex_id) = patch.primary_codex_id {
            ensure_chronicle_codex_in_project(conn, project_id, codex_id)?;
        }
        if let Some(codex_id) = patch.location_codex_id {
            ensure_chronicle_codex_in_project(conn, project_id, codex_id)?;
        }
        if let Some(scene_id) = patch.reveal_scene_id.filter(|id| !id.is_empty()) {
            ensure_chronicle_scene_in_project(conn, project_id, scene_id)?;
        }
        let result_version = base_version + 1;
        let before = collect_event_snapshot(conn, event_id)?.to_string();
        let date_changed = canonical_start.day != current.start_time
            || canonical_start.minute != current.start_minute
            || canonical_start.granularity != current.start_granularity
            || canonical_end.day != current.end_time
            || canonical_end.minute != current.end_minute
            || canonical_end.granularity != current.end_granularity
            || patch
                .precision
                .is_some_and(|precision| precision != current.precision);

        let mut sets: Vec<String> = vec!["updated_at = ?".to_string(), "version = ?".to_string()];
        let mut vals: Vec<V> = vec![V::Text(now.clone()), V::Integer(result_version)];
        let mut fields: Vec<&str> = Vec::new();
        if let Some(v) = patch.title {
            sets.push("title = ?".into());
            vals.push(V::Text(v.to_string()));
            fields.push("title");
        }
        if let Some(v) = patch.note {
            sets.push("note = ?".into());
            vals.push(V::Text(v.to_string()));
            fields.push("note");
        }
        if let Some(v) = patch.ordinal {
            sets.push("ordinal = ?".into());
            vals.push(V::Text(v.to_string()));
            fields.push("ordinal");
        }
        if let Some(v) = patch.primary_codex_id {
            sets.push("primary_codex_id = ?".into());
            vals.push(V::Text(v.to_string()));
            fields.push("primaryCodexId");
        }
        if let Some(v) = patch.location_codex_id {
            sets.push("location_codex_id = ?".into());
            vals.push(V::Text(v.to_string()));
            fields.push("locationCodexId");
        }
        if date_changed {
            sets.push("date_origin = NULL".into());
        }
        if touches_chronicle_date || repair.is_some() {
            if canonical_start.day != current.start_time {
                sets.push(if let Some(v) = canonical_start.day {
                    vals.push(V::Integer(v));
                    "start_time = ?".into()
                } else {
                    "start_time = NULL".into()
                });
                fields.push("startTime");
            }
            if canonical_end.day != current.end_time {
                sets.push(if let Some(v) = canonical_end.day {
                    vals.push(V::Integer(v));
                    "end_time = ?".into()
                } else {
                    "end_time = NULL".into()
                });
                fields.push("endTime");
            }
            if canonical_start.minute != current.start_minute {
                sets.push(if let Some(v) = canonical_start.minute {
                    vals.push(V::Integer(v));
                    "start_minute = ?".into()
                } else {
                    "start_minute = NULL".into()
                });
                fields.push("startMinute");
            }
            if canonical_end.minute != current.end_minute {
                sets.push(if let Some(v) = canonical_end.minute {
                    vals.push(V::Integer(v));
                    "end_minute = ?".into()
                } else {
                    "end_minute = NULL".into()
                });
                fields.push("endMinute");
            }
        }
        if patch.start_granularity.is_some() || canonical_start.granularity != current.start_granularity {
            sets.push("start_granularity = ?".into());
            vals.push(V::Text(canonical_start.granularity.to_string()));
            fields.push("startGranularity");
        }
        if patch.end_granularity.is_some() || canonical_end.granularity != current.end_granularity {
            sets.push("end_granularity = ?".into());
            vals.push(V::Text(canonical_end.granularity.to_string()));
            fields.push("endGranularity");
        }
        if let Some(v) = repair.and_then(|repair| repair.precision()).or(patch.precision) {
            sets.push("precision = ?".into());
            vals.push(V::Text(v.to_string()));
            fields.push("precision");
        }
        if let Some(v) = patch.kind {
            sets.push("kind = ?".into());
            vals.push(V::Text(v.to_string()));
            fields.push("kind");
        }
        if let Some(v) = patch.secret {
            sets.push("secret = ?".into());
            vals.push(V::Integer(if v { 1 } else { 0 }));
            fields.push("secret");
        }
        if let Some(v) = patch.reveal_scene_id {
            // 空文字は NULL（自動導出/恒久秘匿）に正規化。
            sets.push("reveal_scene_id = ?".into());
            vals.push(if v.is_empty() {
                V::Null
            } else {
                V::Text(v.to_string())
            });
            fields.push("revealSceneId");
        }
        vals.push(V::Text(event_id.to_string()));
        vals.push(V::Text(project_id.to_string()));
        vals.push(V::Integer(base_version));
        let sql = format!(
            "UPDATE events SET {} WHERE id = ? AND project_id = ? AND version = ?",
            sets.join(", ")
        );
        let updated = conn.execute(&sql, rusqlite::params_from_iter(vals.iter()))?;
        anyhow::ensure!(
            updated == 1,
            "event '{}' version conflict: expected {}",
            event_id,
            base_version
        );

        if let Some(repair) = repair {
            repair.record_authority(conn, project_id, event_id, &now)?;
        }
        let after = collect_event_snapshot(conn, event_id)?.to_string();
        insert_undo_journal_in_tx(
            conn,
            UndoJournalInsert {
                id: &undo_id,
                project_id,
                surface: "mcp",
                entity_kind: "event",
                entity_id: event_id,
                op_kind: "update",
                before_json: Some(&before),
                after_json: Some(&after),
                base_version,
                result_version,
                change_event_uid: Some(&event_uid),
            },
        )?;
        append_change_events_in_tx(
            conn,
            project_id,
            session_id,
            &[AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "event".to_string(),
                op_type: "event.update".to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(event_id.to_string()),
                payload: json!({ "fields": fields }).to_string(),
                timestamp,
            }],
        )?;
        Ok(Some(EventWriteResult {
            entity_id: event_id.to_string(),
            version: result_version,
            change_event_uid: event_uid.clone(),
            undo_journal_id: undo_id.clone(),
        }))
    })
}

/// Replace the participant set (delete-all → insert). `Ok(None)` = not found.
#[allow(dead_code)]
pub fn chronicle_set_participants(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    event_id: &str,
    base_version: i64,
    codex_entry_ids: &[String],
) -> Result<Option<EventWriteResult>> {
    use grimodex_core::change_events::{append_change_events_in_tx, AppendChangeEvent};
    use grimodex_core::undo_journal::{insert_undo_journal_in_tx, UndoJournalInsert};
    use serde_json::json;

    let undo_id = uuid::Uuid::new_v4().to_string();
    let event_uid = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    in_immediate_tx(conn, |conn| {
        let Some(current_version) = visible_event_version(conn, project_id, event_id)? else {
            return Ok(None);
        };
        anyhow::ensure!(
            base_version == current_version,
            "event '{}' version conflict: expected {}, found {}",
            event_id,
            base_version,
            current_version
        );
        for codex_id in codex_entry_ids {
            ensure_chronicle_codex_in_project(conn, project_id, codex_id)?;
        }
        let result_version = base_version + 1;
        let before = collect_participants_json(conn, event_id)?.to_string();
        let bumped = conn.execute(
            "UPDATE events SET version = ?1, updated_at = ?2
             WHERE id = ?3 AND project_id = ?4 AND version = ?5",
            params![result_version, now, event_id, project_id, base_version],
        )?;
        anyhow::ensure!(
            bumped == 1,
            "event '{}' version conflict: expected {}",
            event_id,
            base_version
        );
        conn.execute(
            "DELETE FROM event_participants WHERE event_id = ?1",
            params![event_id],
        )?;
        for codex_id in codex_entry_ids {
            conn.execute(
                "INSERT OR IGNORE INTO event_participants (event_id, codex_entry_id, role)
                 VALUES (?1, ?2, NULL)",
                params![event_id, codex_id],
            )?;
        }
        let after = collect_participants_json(conn, event_id)?.to_string();
        insert_undo_journal_in_tx(
            conn,
            UndoJournalInsert {
                id: &undo_id,
                project_id,
                surface: "mcp",
                entity_kind: "event",
                entity_id: event_id,
                op_kind: "update",
                before_json: Some(&before),
                after_json: Some(&after),
                base_version,
                result_version,
                change_event_uid: Some(&event_uid),
            },
        )?;
        append_change_events_in_tx(
            conn,
            project_id,
            session_id,
            &[AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "event".to_string(),
                op_type: "event.participants".to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(event_id.to_string()),
                payload: json!({ "eventId": event_id, "codexEntryIds": codex_entry_ids })
                    .to_string(),
                timestamp,
            }],
        )?;
        Ok(Some(EventWriteResult {
            entity_id: event_id.to_string(),
            version: result_version,
            change_event_uid: event_uid.clone(),
            undo_journal_id: undo_id.clone(),
        }))
    })
}

/// Stamp/unstamp a scene↔event link. `Ok(None)` = scene or event not found in
/// this project (XPROJ: both must belong to the active project).
#[allow(dead_code)]
pub fn chronicle_scene_event(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    scene_id: &str,
    event_id: &str,
    link: bool,
) -> Result<Option<EventWriteResult>> {
    use grimodex_core::change_events::{append_change_events_in_tx, AppendChangeEvent};
    use grimodex_core::undo_journal::{insert_undo_journal_in_tx, UndoJournalInsert};
    use serde_json::json;

    let undo_id = uuid::Uuid::new_v4().to_string();
    let event_uid = uuid::Uuid::new_v4().to_string();
    let timestamp = chrono::Utc::now().timestamp_millis();

    in_immediate_tx(conn, |conn| {
        let scene_ok: i64 = conn.query_row(
            "SELECT COUNT(*) FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
            params![scene_id, project_id],
            |r| r.get(0),
        )?;
        if scene_ok == 0 {
            return Ok(None);
        }
        let Some(event_version) = visible_event_version(conn, project_id, event_id)? else {
            return Ok(None);
        };
        let existing_token = conn
            .query_row(
                "SELECT incarnation_token FROM scene_events
             WHERE scene_id = ?1 AND event_id = ?2",
                params![scene_id, event_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let mut before = json!({
            "sceneId": scene_id, "eventId": event_id, "linked": existing_token.is_some(),
        });
        if let Some(token) = existing_token.as_deref() {
            before["incarnationToken"] = json!(token);
        }

        let after_token = if link {
            if let Some(token) = existing_token.as_ref() {
                Some(token.clone())
            } else {
                let token = uuid::Uuid::new_v4().to_string();
                let inserted = conn.execute(
                    "INSERT INTO scene_events
                     (scene_id, event_id, incarnation_token) VALUES (?1, ?2, ?3)",
                    params![scene_id, event_id, token],
                )?;
                anyhow::ensure!(inserted == 1, "scene-event association was not inserted");
                Some(token)
            }
        } else {
            if let Some(token) = existing_token.as_ref() {
                let deleted = conn.execute(
                    "DELETE FROM scene_events
                     WHERE scene_id = ?1 AND event_id = ?2 AND incarnation_token = ?3",
                    params![scene_id, event_id, token],
                )?;
                anyhow::ensure!(
                    deleted == 1,
                    "scene-event association incarnation changed before unlink"
                );
            }
            None
        };
        let mut after = json!({
            "sceneId": scene_id, "eventId": event_id, "linked": link,
        });
        if let Some(token) = after_token.as_deref() {
            after["incarnationToken"] = json!(token);
        }
        let before = before.to_string();
        let after = after.to_string();
        let op_type = if link { "event.stamp" } else { "event.unstamp" };

        insert_undo_journal_in_tx(
            conn,
            UndoJournalInsert {
                id: &undo_id,
                project_id,
                surface: "mcp",
                entity_kind: "event",
                entity_id: event_id,
                op_kind: "update",
                before_json: Some(&before),
                after_json: Some(&after),
                base_version: event_version,
                result_version: event_version,
                change_event_uid: Some(&event_uid),
            },
        )?;
        append_change_events_in_tx(
            conn,
            project_id,
            session_id,
            &[AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: Some(scene_id.to_string()),
                domain: "event".to_string(),
                op_type: op_type.to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(event_id.to_string()),
                payload: json!({ "sceneId": scene_id, "eventId": event_id }).to_string(),
                timestamp,
            }],
        )?;
        Ok(Some(EventWriteResult {
            entity_id: event_id.to_string(),
            version: event_version,
            change_event_uid: event_uid.clone(),
            undo_journal_id: undo_id.clone(),
        }))
    })
}

/// Add/remove a causal edge. `Ok(None)` = either event missing in this project.
/// Self-loop (cause == effect) must be rejected by the caller before this runs.
#[allow(dead_code)]
pub fn chronicle_event_relation(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
    cause_event_id: &str,
    effect_event_id: &str,
    add: bool,
) -> Result<Option<EventWriteResult>> {
    use grimodex_core::change_events::{append_change_events_in_tx, AppendChangeEvent};
    use grimodex_core::undo_journal::{insert_undo_journal_in_tx, UndoJournalInsert};
    use serde_json::json;

    let undo_id = uuid::Uuid::new_v4().to_string();
    let event_uid = uuid::Uuid::new_v4().to_string();
    let timestamp = chrono::Utc::now().timestamp_millis();

    in_immediate_tx(conn, |conn| {
        anyhow::ensure!(
            cause_event_id != effect_event_id,
            "self-loop event relation forbidden"
        );
        let Some(cause_version) = visible_event_version(conn, project_id, cause_event_id)? else {
            return Ok(None);
        };
        if visible_event_version(conn, project_id, effect_event_id)?.is_none() {
            return Ok(None);
        }
        let existed: i64 = conn.query_row(
            "SELECT COUNT(*) FROM event_relations
             WHERE cause_event_id = ?1 AND effect_event_id = ?2",
            params![cause_event_id, effect_event_id],
            |r| r.get(0),
        )?;
        let before = json!({
            "projectId": project_id,
            "causeEventId": cause_event_id,
            "effectEventId": effect_event_id,
            "linked": existed > 0,
        })
        .to_string();

        if add {
            conn.execute(
                "INSERT OR IGNORE INTO event_relations
                 (project_id, cause_event_id, effect_event_id) VALUES (?1, ?2, ?3)",
                params![project_id, cause_event_id, effect_event_id],
            )?;
        } else {
            conn.execute(
                "DELETE FROM event_relations
                 WHERE cause_event_id = ?1 AND effect_event_id = ?2",
                params![cause_event_id, effect_event_id],
            )?;
        }
        let after = json!({
            "projectId": project_id,
            "causeEventId": cause_event_id,
            "effectEventId": effect_event_id,
            "linked": add,
        })
        .to_string();
        let op_type = if add {
            "event.relation_add"
        } else {
            "event.relation_remove"
        };

        insert_undo_journal_in_tx(
            conn,
            UndoJournalInsert {
                id: &undo_id,
                project_id,
                surface: "mcp",
                entity_kind: "event",
                entity_id: cause_event_id,
                op_kind: "update",
                before_json: Some(&before),
                after_json: Some(&after),
                base_version: cause_version,
                result_version: cause_version,
                change_event_uid: Some(&event_uid),
            },
        )?;
        append_change_events_in_tx(
            conn,
            project_id,
            session_id,
            &[AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "event".to_string(),
                op_type: op_type.to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(cause_event_id.to_string()),
                payload: json!({
                    "causeEventId": cause_event_id,
                    "effectEventId": effect_event_id,
                })
                .to_string(),
                timestamp,
            }],
        )?;
        Ok(Some(EventWriteResult {
            entity_id: cause_event_id.to_string(),
            version: cause_version,
            change_event_uid: event_uid.clone(),
            undo_journal_id: undo_id.clone(),
        }))
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use grimodex_core::summary_document::summary_doc_from_plain;
    use rusqlite::Connection;

    mod attribution_report_v2;
    mod phase_detail_hidden;
    mod summary_attribution_fixture;
    mod summary_documents;

    fn marked_summary() -> String {
        serde_json::json!({
            "type": "doc", "content": [{"type": "paragraph", "content": [
                {"type": "text", "text": "概", "marks": [{"type": "authorship", "attrs": {"source": "human"}}]},
                {"type": "text", "text": "要"}
            ]}]
        })
        .to_string()
    }

    #[test]
    fn search_codex_like_uses_plain_summary_in_project() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "テスト甲");
        insert_project(&conn, "p2", "テスト乙");
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, name, type, summary) VALUES
             ('other', 'p2', '項目甲', 'character', ?1),
             ('doc', 'p1', '項目乙', 'character', ?1),
             ('plain', 'p1', '項目丙', 'character', '平文のテスト')",
            [marked_summary()],
        )
        .unwrap();

        for scope in ["codex", "all"] {
            for (query, id, excerpt) in [("概要", "doc", "概要"), ("平文", "plain", "平文のテスト")]
            {
                let hits = search_fts(&conn, "p1", query, scope, 20).unwrap();
                assert_eq!(hits.len(), 1, "{scope}: {query}");
                assert_eq!(hits[0].id, id);
                assert_eq!(hits[0].excerpt, excerpt);
            }
            // Full JSON keys take the MATCH arm; use prefixes to exercise LIKE.
            for query in ["pa", "ty"] {
                assert!(
                    search_fts(&conn, "p1", query, scope, 20)
                        .unwrap()
                        .is_empty(),
                    "{scope}: {query}"
                );
            }
        }
    }

    #[test]
    fn search_codex_like_excludes_hidden_summary_documents() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "テスト");
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, name, type, summary, context_mode) VALUES
             ('hidden', 'p1', '項目甲', 'character', ?1, 'hidden'),
             ('visible', 'p1', '項目乙', 'character', ?2, 'always')",
            [
                grimodex_core::summary_document::summary_doc_from_plain("テストの概要"),
                marked_summary(),
            ],
        )
        .unwrap();

        let hits = search_fts(&conn, "p1", "概要", "codex", 20).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "visible");
    }

    #[test]
    fn related_codex_matches_plain_summary_and_excludes_source() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "テスト");
        insert_codex_entry(&conn, "source", "p1", "概要", "character");
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, name, type, summary)
             VALUES ('doc', 'p1', '項目', 'character', ?1)",
            [marked_summary()],
        )
        .unwrap();

        let hits = find_related_entries(&conn, "p1", "source", None).unwrap();
        assert_eq!(
            hits.iter().map(|hit| hit.id.as_str()).collect::<Vec<_>>(),
            ["doc"]
        );
    }

    #[test]
    fn related_codex_ignores_summary_document_keys() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "テスト");
        insert_codex_entry(&conn, "type-source", "p1", "type", "character");
        insert_codex_entry(&conn, "paragraph-source", "p1", "paragraph", "character");
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, name, type, summary)
             VALUES ('doc', 'p1', '項目', 'character', ?1)",
            [grimodex_core::summary_document::summary_doc_from_plain(
                "テストの概要",
            )],
        )
        .unwrap();

        for source in ["type-source", "paragraph-source"] {
            assert!(
                find_related_entries(&conn, "p1", source, None)
                    .unwrap()
                    .is_empty(),
                "{source}"
            );
        }
    }

    /// Simpler in-memory DB with just enough tables for our tests.
    /// pub(crate): tools/context.rs のテストも同じ fixture を使う（DDL 二重化を避ける）。
    pub(crate) fn make_simple_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT 'Untitled',
                genre TEXT, pov TEXT, tense TEXT,
                language TEXT NOT NULL DEFAULT 'ja',
                style_guide TEXT, ai_instructions TEXT,
                ai_policy TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE undo_journal (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                surface TEXT NOT NULL,
                entity_kind TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                op_kind TEXT NOT NULL,
                before_json TEXT,
                after_json TEXT,
                base_version INTEGER NOT NULL,
                result_version INTEGER NOT NULL,
                change_event_uid TEXT
            );
            CREATE TABLE change_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_uid TEXT,
                project_id TEXT NOT NULL,
                scene_id TEXT,
                domain TEXT NOT NULL,
                op_type TEXT NOT NULL,
                entity_type TEXT,
                entity_id TEXT,
                payload TEXT NOT NULL,
                session_id TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                timestamp INTEGER NOT NULL,
                prev_hash TEXT NOT NULL,
                hash TEXT NOT NULL
            );
            CREATE UNIQUE INDEX uq_change_events_project_seq
                ON change_events(project_id, sequence);
            CREATE UNIQUE INDEX uq_change_events_project_uid
                ON change_events(project_id, event_uid);
            CREATE TABLE tree_nodes (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                parent_id TEXT,
                node_type TEXT NOT NULL,
                context_mode TEXT,
                title TEXT NOT NULL DEFAULT 'Untitled',
                synopsis TEXT,
                sort_order TEXT NOT NULL DEFAULT 'a0',
                story_time_order TEXT,
                story_time_label TEXT,
                intent TEXT,
                status TEXT DEFAULT 'outline',
                content TEXT NOT NULL DEFAULT '{}',
                version INTEGER NOT NULL DEFAULT 1,
                source_uri TEXT,
                archived_at TEXT,
                chronicle_start_time INTEGER,
                chronicle_start_minute INTEGER,
                chronicle_start_granularity TEXT NOT NULL DEFAULT 'none',
                chronicle_end_time INTEGER,
                chronicle_end_minute INTEGER,
                chronicle_end_granularity TEXT NOT NULL DEFAULT 'none',
                chronicle_precision TEXT NOT NULL DEFAULT 'exact',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE prose_staging (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                scene_id TEXT NOT NULL,
                proposed_content TEXT NOT NULL,
                base_version INTEGER NOT NULL,
                status TEXT NOT NULL,
                source_surface TEXT NOT NULL,
                source_session_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE codex_types (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                slug TEXT NOT NULL,
                label TEXT NOT NULL,
                color TEXT NOT NULL DEFAULT '#888888',
                palette_index INTEGER, icon TEXT,
                is_builtin INTEGER NOT NULL DEFAULT 0,
                sort_order REAL NOT NULL DEFAULT 0.0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE codex_entries (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                parent_id TEXT,
                type TEXT NOT NULL DEFAULT 'character',
                name TEXT NOT NULL DEFAULT 'Untitled',
                aliases TEXT, excluded_aliases TEXT,
                readings TEXT,
                summary TEXT, content TEXT NOT NULL DEFAULT '{}',
                icon TEXT, tags_cache TEXT,
                context_mode TEXT NOT NULL DEFAULT 'mentioned',
                children_budget TEXT NOT NULL DEFAULT 'compact',
                source_chat_message_id TEXT, notes TEXT,
                version INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE codex_tags (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                name TEXT NOT NULL,
                color TEXT, type_filter TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE codex_entry_tags (
                entry_id TEXT NOT NULL,
                tag_id TEXT NOT NULL,
                PRIMARY KEY (entry_id, tag_id)
            );
            CREATE TABLE codex_detail_definitions (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                type_slug TEXT NOT NULL,
                name TEXT NOT NULL,
                field_type TEXT NOT NULL DEFAULT 'text',
                field_config TEXT,
                sort_order REAL NOT NULL DEFAULT 0.0,
                include_in_context INTEGER NOT NULL DEFAULT 0,
                version INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE codex_detail_values (
                id TEXT PRIMARY KEY,
                entry_id TEXT NOT NULL,
                definition_id TEXT NOT NULL,
                value TEXT,
                version INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE codex_entry_phases (
                id TEXT PRIMARY KEY,
                entry_id TEXT NOT NULL,
                anchor_node_id TEXT,
                label TEXT NOT NULL DEFAULT '',
                summary_override TEXT, content_override TEXT,
                context_mode_override TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE chat_sessions (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                node_id TEXT,
                codex_anchor_id TEXT,
                title TEXT NOT NULL DEFAULT 'New session',
                title_manual INTEGER NOT NULL DEFAULT 0,
                model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
                pinned_codex TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE chat_messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                model TEXT,
                tokens_in INTEGER,
                tokens_out INTEGER,
                duration_ms INTEGER,
                metadata TEXT,
                is_starred INTEGER NOT NULL DEFAULT 0,
                is_summarized INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE snippets (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT 'Untitled',
                content TEXT NOT NULL DEFAULT '{}',
                tags_cache TEXT,
                content_source TEXT,
                scene_id TEXT,
                source_chat_message_id TEXT,
                usage_count INTEGER NOT NULL DEFAULT 0,
                version INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE snippet_entry_tags (
                snippet_id TEXT NOT NULL,
                tag_id TEXT NOT NULL,
                PRIMARY KEY (snippet_id, tag_id)
            );
            CREATE TABLE authorship_spans (
                id TEXT PRIMARY KEY,
                node_id TEXT,
                codex_entry_id TEXT,
                snippet_id TEXT,
                detail_value_id TEXT,
                from_pos INTEGER NOT NULL,
                to_pos INTEGER NOT NULL,
                source TEXT NOT NULL,
                model TEXT,
                timestamp TEXT,
                chat_msg_id TEXT,
                trace_id TEXT,
                phase_id TEXT
            );
            CREATE TABLE foreshadows (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                intent TEXT,
                notes TEXT,
                payoff_scene_id TEXT,
                payoff_from_pos INTEGER,
                payoff_to_pos INTEGER,
                payoff_confirmed INTEGER NOT NULL DEFAULT 0,
                abandoned INTEGER NOT NULL DEFAULT 0,
                secret INTEGER NOT NULL DEFAULT 1,
                load_bearing TEXT,
                mechanism TEXT,
                version INTEGER NOT NULL DEFAULT 0,
                codex_link_dirty_at INTEGER,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE foreshadow_setups (
                id TEXT PRIMARY KEY,
                foreshadow_id TEXT NOT NULL,
                scene_id TEXT NOT NULL,
                from_pos INTEGER NOT NULL DEFAULT 0,
                to_pos INTEGER NOT NULL DEFAULT 0,
                kind TEXT NOT NULL DEFAULT 'designated_existing',
                role TEXT NOT NULL DEFAULT 'unspecified',
                strength TEXT,
                ai_strength TEXT,
                ai_reasoning TEXT,
                attribution TEXT NOT NULL DEFAULT 'human',
                ai_rationale TEXT,
                last_evaluated_at INTEGER,
                is_orphan INTEGER NOT NULL DEFAULT 0,
                evidence_anchor_id TEXT,
                semantic_key TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE foreshadow_codex_links (
                foreshadow_id TEXT NOT NULL,
                codex_entry_id TEXT NOT NULL,
                PRIMARY KEY (foreshadow_id, codex_entry_id)
            );
            CREATE TABLE foreshadow_payoffs (
                id TEXT PRIMARY KEY,
                foreshadow_id TEXT NOT NULL,
                scene_id TEXT NOT NULL,
                from_pos INTEGER,
                to_pos INTEGER,
                role TEXT NOT NULL DEFAULT 'unspecified',
                confirmed INTEGER NOT NULL DEFAULT 0,
                is_primary INTEGER NOT NULL DEFAULT 0,
                attribution TEXT NOT NULL DEFAULT 'human',
                ai_rationale TEXT,
                is_orphan INTEGER NOT NULL DEFAULT 0,
                evidence_anchor_id TEXT,
                semantic_key TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE foreshadow_setup_payoff_links (
                foreshadow_id TEXT NOT NULL,
                setup_id TEXT NOT NULL,
                payoff_id TEXT NOT NULL,
                bridge_kind TEXT NOT NULL DEFAULT 'unspecified',
                explanation TEXT,
                created_at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (foreshadow_id, setup_id, payoff_id)
            );
            CREATE TABLE events (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                note TEXT,
                detail TEXT,
                ordinal TEXT NOT NULL DEFAULT 'a0',
                primary_codex_id TEXT,
                lane_group TEXT,
                location_codex_id TEXT,
                start_time INTEGER,
                end_time INTEGER,
                start_minute INTEGER,
                end_minute INTEGER,
                start_granularity TEXT NOT NULL DEFAULT 'none',
                end_granularity TEXT NOT NULL DEFAULT 'none',
                precision TEXT NOT NULL DEFAULT 'exact',
                kind TEXT NOT NULL DEFAULT 'generic',
                secret INTEGER NOT NULL DEFAULT 0,
                reveal_scene_id TEXT,
                author_reveal_scene_id TEXT,
                date_origin TEXT NULL CHECK (date_origin IS NULL OR date_origin = 'app-provisional'),
                version INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE event_participants (
                event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
                codex_entry_id TEXT NOT NULL,
                role TEXT,
                PRIMARY KEY (event_id, codex_entry_id)
            );
            CREATE TABLE scene_events (
                scene_id TEXT NOT NULL,
                event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
                incarnation_token TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT 'unclassified',
                PRIMARY KEY (scene_id, event_id)
            );
            CREATE TABLE event_relations (
                project_id TEXT NOT NULL,
                cause_event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
                effect_event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
                PRIMARY KEY (cause_event_id, effect_event_id)
            );
            CREATE TABLE project_calendar (
                project_id TEXT PRIMARY KEY,
                days_per_year INTEGER NOT NULL DEFAULT 360,
                season_boundaries TEXT NOT NULL DEFAULT '[]',
                start_year INTEGER NOT NULL DEFAULT 0,
                months TEXT NOT NULL DEFAULT '[]',
                weekday_names TEXT NOT NULL DEFAULT '[]',
                weekday_start_index INTEGER NOT NULL DEFAULT 0,
                leap_rule TEXT NOT NULL DEFAULT '{\"kind\":\"none\"}',
                age_reckoning TEXT NOT NULL DEFAULT 'full',
                reform TEXT NOT NULL DEFAULT 'null',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            -- Feed append checks optional NIR1 index metadata even when no
            -- index has been built. Match the current migration's table shape.
            CREATE TABLE narrative_semantic_index_metadata (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                index_key TEXT NOT NULL CHECK(length(index_key) > 0),
                generation INTEGER NOT NULL CHECK(generation >= 0),
                built_at TEXT NOT NULL,
                source_digest TEXT NOT NULL CHECK(length(source_digest) > 0),
                dependency_set_digest TEXT NOT NULL CHECK(length(dependency_set_digest) > 0),
                dirty_cache_flag INTEGER NOT NULL CHECK(dirty_cache_flag IN (0, 1)),
                producer_id TEXT,
                producer_version TEXT,
                PRIMARY KEY(project_id, index_key)
            );
            CREATE TABLE narrative_change_transactions (
                id TEXT NOT NULL,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                request_id TEXT NOT NULL CHECK(length(request_id) > 0),
                source_domain TEXT NOT NULL CHECK(length(source_domain) > 0),
                source_change_event_uid TEXT NOT NULL CHECK(length(source_change_event_uid) > 0),
                source_change_event_sequence INTEGER NOT NULL CHECK(source_change_event_sequence > 0),
                cause_kind TEXT NOT NULL CHECK(cause_kind IN ('forward','undo','redo')),
                origin TEXT NOT NULL CHECK(origin IN ('human','ai-apply','import','undo','redo','restore','migration')),
                original_transaction_id TEXT,
                commit_id TEXT,
                journal_id TEXT,
                undo_journal_id TEXT,
                application_ids_json TEXT NOT NULL DEFAULT '[]'
                    CHECK(json_valid(application_ids_json) AND json_type(application_ids_json) = 'array'),
                payload_digest TEXT NOT NULL CHECK(length(payload_digest) > 0),
                created_at TEXT NOT NULL,
                PRIMARY KEY(id),
                UNIQUE(project_id, id),
                UNIQUE(project_id, source_domain, request_id),
                UNIQUE(project_id, source_change_event_uid),
                FOREIGN KEY(project_id, source_change_event_uid)
                    REFERENCES change_events(project_id, event_uid) ON DELETE RESTRICT,
                FOREIGN KEY(project_id, original_transaction_id)
                    REFERENCES narrative_change_transactions(project_id, id) ON DELETE CASCADE
            );
            CREATE TABLE narrative_change_events (
                id TEXT NOT NULL,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                transaction_id TEXT NOT NULL,
                canonical_change_event_uid TEXT NOT NULL,
                canonical_sequence INTEGER NOT NULL CHECK(canonical_sequence > 0),
                event_ordinal INTEGER NOT NULL CHECK(event_ordinal >= 0),
                object_key_json TEXT NOT NULL CHECK(json_valid(object_key_json)),
                change_kind TEXT NOT NULL
                    CHECK(change_kind IN ('content','metadata','order','association','catalog','calendar','policy','schema','unknown')),
                mutation_kind TEXT NOT NULL CHECK(mutation_kind IN ('create','update','delete','restore')),
                before_version INTEGER,
                before_digest TEXT,
                after_version INTEGER,
                after_digest TEXT,
                changed_paths_json TEXT NOT NULL
                    CHECK(json_valid(changed_paths_json) AND json_type(changed_paths_json) = 'array'),
                text_impact_json TEXT CHECK(text_impact_json IS NULL OR json_valid(text_impact_json)),
                structural_impact_json TEXT CHECK(structural_impact_json IS NULL OR json_valid(structural_impact_json)),
                occurred_at TEXT NOT NULL,
                PRIMARY KEY(id),
                UNIQUE(project_id, id),
                UNIQUE(project_id, canonical_change_event_uid, event_ordinal),
                FOREIGN KEY(project_id, transaction_id)
                    REFERENCES narrative_change_transactions(project_id, id) ON DELETE CASCADE,
                FOREIGN KEY(project_id, canonical_change_event_uid)
                    REFERENCES change_events(project_id, event_uid) ON DELETE RESTRICT
            );
            CREATE TABLE narrative_change_object_heads (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                object_identity TEXT NOT NULL,
                after_version INTEGER,
                after_digest TEXT,
                event_id TEXT NOT NULL,
                canonical_sequence INTEGER NOT NULL CHECK(canonical_sequence > 0),
                event_ordinal INTEGER NOT NULL CHECK(event_ordinal >= 0),
                updated_at TEXT NOT NULL,
                PRIMARY KEY(project_id, object_identity),
                FOREIGN KEY(project_id, event_id)
                    REFERENCES narrative_change_events(project_id, id) ON DELETE CASCADE
            );
            CREATE INDEX idx_narrative_change_object_heads_project_sequence
                ON narrative_change_object_heads(project_id, canonical_sequence, event_ordinal);
            CREATE TABLE idempotency_requests (
                domain TEXT NOT NULL,
                request_id TEXT NOT NULL,
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                payload_hash TEXT NOT NULL,
                tombstone_json TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                PRIMARY KEY(domain, request_id)
            );
            CREATE TABLE narrative_field_authority (
                project_id TEXT NOT NULL,
                entity_kind TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                field_path TEXT NOT NULL,
                owner_kind TEXT NOT NULL
                    CHECK(owner_kind IN ('human','ai','system','unknown')),
                explicit_lock INTEGER NOT NULL DEFAULT 0
                    CHECK(explicit_lock IN (0,1)),
                version INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY(project_id, entity_kind, entity_id, field_path)
            );",
        )
        .unwrap();
        add_import_record_tables(&conn);
        // Chronicle cascade tests need FK enforcement (ON DELETE CASCADE);
        // production open_db enables it. The other tests are FK-agnostic.
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        conn
    }

    /// Every event deletion reads the import records (SRD/1 X). Take their
    /// definitions from the real schema so this fixture cannot drift.
    fn add_import_record_tables(conn: &Connection) {
        let current = grimodex_db::Database::new(std::path::Path::new(":memory:")).unwrap();
        current.migrate().unwrap();
        current
            .with_conn(|source| {
                for table in [
                    "narrative_extraction_runs",
                    "narrative_proposal_sets",
                    "narrative_proposals",
                    "narrative_proposal_revisions",
                    "narrative_proposal_decisions",
                    "narrative_apply_commits",
                    "narrative_proposal_applications",
                ] {
                    let sql: String = source.query_row(
                        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
                        [table],
                        |row| row.get(0),
                    )?;
                    conn.execute_batch(&sql)?;
                }
                Ok(())
            })
            .unwrap();
    }

    fn insert_project(conn: &Connection, id: &str, title: &str) {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES (?1, ?2)",
            params![id, title],
        )
        .unwrap();
    }

    fn insert_scene(conn: &Connection, id: &str, project_id: &str, title: &str, status: &str) {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, status) VALUES (?1, ?2, 'scene', ?3, ?4)",
            params![id, project_id, title, status],
        ).unwrap();
    }

    fn insert_codex_entry(
        conn: &Connection,
        id: &str,
        project_id: &str,
        name: &str,
        type_slug: &str,
    ) {
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, name, type) VALUES (?1, ?2, ?3, ?4)",
            params![id, project_id, name, type_slug],
        )
        .unwrap();
    }

    fn chronicle_create_input<'a>(
        title: &'a str,
        start_time: Option<i64>,
        start_minute: Option<i64>,
        start_granularity: &'a str,
        end_time: Option<i64>,
        end_minute: Option<i64>,
        end_granularity: &'a str,
    ) -> ChronicleCreateInput<'a> {
        ChronicleCreateInput {
            project_id: "p1",
            session_id: "sess",
            title: Some(title),
            note: None,
            ordinal: None,
            primary_codex_id: None,
            location_codex_id: None,
            start_time,
            end_time,
            start_minute,
            end_minute,
            start_granularity: Some(start_granularity),
            end_granularity: Some(end_granularity),
            precision: None,
            kind: None,
            secret: None,
            reveal_scene_id: None,
            participant_codex_ids: &[],
            scene_ids: &[],
        }
    }

    #[derive(Debug, PartialEq, Eq)]
    struct ChronicleDateState {
        start_time: Option<i64>,
        end_time: Option<i64>,
        start_minute: Option<i64>,
        end_minute: Option<i64>,
        start_granularity: String,
        end_granularity: String,
        version: i64,
    }

    fn chronicle_date_state(conn: &Connection, event_id: &str) -> ChronicleDateState {
        conn.query_row(
            "SELECT start_time, end_time, start_minute, end_minute,
                    start_granularity, end_granularity, version
             FROM events WHERE id = ?1",
            params![event_id],
            |row| {
                Ok(ChronicleDateState {
                    start_time: row.get(0)?,
                    end_time: row.get(1)?,
                    start_minute: row.get(2)?,
                    end_minute: row.get(3)?,
                    start_granularity: row.get(4)?,
                    end_granularity: row.get(5)?,
                    version: row.get(6)?,
                })
            },
        )
        .expect("chronicle date state")
    }

    fn table_count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .expect("table count")
    }

    fn insert_reveal_event(conn: &Connection, id: &str, old: Option<&str>, author: Option<&str>) {
        conn.execute(
            "INSERT INTO events (id, project_id, title, reveal_scene_id, author_reveal_scene_id, created_at, updated_at)
             VALUES (?1, 'p1', ?1, ?2, ?3, '', '')",
            params![id, old, author],
        )
        .unwrap();
    }

    #[test]
    fn chronicle_reveal_scene_prefers_the_author_field_then_the_old_field() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "P");
        insert_scene(&conn, "s1", "p1", "S1", "draft");
        insert_scene(&conn, "s2", "p1", "S2", "draft");
        insert_reveal_event(&conn, "old-only", Some("s1"), None);
        insert_reveal_event(&conn, "author-only", None, Some("s2"));
        insert_reveal_event(&conn, "both", Some("s1"), Some("s2"));
        insert_reveal_event(&conn, "empty-author", Some("s1"), Some(""));
        insert_reveal_event(&conn, "neither", None, None);

        let mut ids = chronicle_event_reveal_scene_ids(&conn, "p1").unwrap();
        ids.sort();
        let expected: Vec<(String, String)> = [
            ("author-only", "s2"),
            ("both", "s2"),
            ("empty-author", "s1"),
            ("old-only", "s1"),
        ]
        .iter()
        .map(|(e, s)| (e.to_string(), s.to_string()))
        .collect();
        assert_eq!(ids, expected);

        let rows = chronicle_list_events(&conn, "p1").unwrap();
        let of = |id: &str| {
            rows.iter()
                .find(|r| r.id == id)
                .unwrap()
                .reveal_scene_id
                .clone()
        };
        assert_eq!(of("old-only").as_deref(), Some("s1"));
        assert_eq!(of("author-only").as_deref(), Some("s2"));
        assert_eq!(of("both").as_deref(), Some("s2"));
        assert_eq!(of("empty-author").as_deref(), Some("s1"));
        assert_eq!(of("neither"), None);
    }

    #[test]
    fn chronicle_reveal_reads_fall_back_to_the_old_field_without_the_author_column() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "P");
        insert_scene(&conn, "s1", "p1", "S1", "draft");
        insert_reveal_event(&conn, "old-only", Some("s1"), None);
        insert_reveal_event(&conn, "neither", None, None);
        conn.execute_batch("ALTER TABLE events DROP COLUMN author_reveal_scene_id;")
            .unwrap();

        let ids = chronicle_event_reveal_scene_ids(&conn, "p1").unwrap();
        assert_eq!(ids, vec![("old-only".to_string(), "s1".to_string())]);

        let rows = chronicle_list_events(&conn, "p1").unwrap();
        let of = |id: &str| {
            rows.iter()
                .find(|r| r.id == id)
                .unwrap()
                .reveal_scene_id
                .clone()
        };
        assert_eq!(of("old-only").as_deref(), Some("s1"));
        assert_eq!(of("neither"), None);
    }

    #[test]
    fn chronicle_reveal_author_scene_before_the_old_scene_is_still_chosen() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "P");
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, status, sort_order)
               VALUES ('s1', 'p1', 'scene', 'S1', 'draft', 1), ('s2', 'p1', 'scene', 'S2', 'draft', 2);",
        )
        .unwrap();
        insert_reveal_event(&conn, "e1", Some("s2"), Some("s1"));
        assert_eq!(
            chronicle_event_reveal_scene_ids(&conn, "p1").unwrap(),
            vec![("e1".to_string(), "s1".to_string())]
        );
        let rows = chronicle_list_events(&conn, "p1").unwrap();
        assert_eq!(rows[0].reveal_scene_id.as_deref(), Some("s1"));
    }

    #[test]
    fn an_empty_old_field_with_no_author_scene_is_not_a_reveal_in_either_schema() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "P");
        insert_reveal_event(&conn, "e-empty", Some(""), None);
        assert!(chronicle_event_reveal_scene_ids(&conn, "p1")
            .unwrap()
            .is_empty());
        let rows = chronicle_list_events(&conn, "p1").unwrap();
        assert_eq!(rows[0].reveal_scene_id, None);

        conn.execute_batch("ALTER TABLE events DROP COLUMN author_reveal_scene_id;")
            .unwrap();
        assert!(chronicle_event_reveal_scene_ids(&conn, "p1")
            .unwrap()
            .is_empty());
        let rows = chronicle_list_events(&conn, "p1").unwrap();
        assert_eq!(rows[0].reveal_scene_id, None);
    }

    #[test]
    fn a_read_only_version_56_db_without_the_author_column_reads_the_old_field() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "P");
        insert_scene(&conn, "s1", "p1", "S1", "draft");
        insert_reveal_event(&conn, "old-only", Some("s1"), None);
        conn.execute_batch("ALTER TABLE events DROP COLUMN author_reveal_scene_id;")
            .unwrap();
        conn.pragma_update(None, "user_version", 56).unwrap();
        conn.pragma_update(None, "query_only", true).unwrap();

        assert_eq!(
            chronicle_event_reveal_scene_ids(&conn, "p1").unwrap(),
            vec![("old-only".to_string(), "s1".to_string())]
        );
        let rows = chronicle_list_events(&conn, "p1").unwrap();
        assert_eq!(rows[0].reveal_scene_id.as_deref(), Some("s1"));
    }

    #[test]
    fn test_get_project() {
        let conn = make_simple_db();
        insert_project(&conn, "proj1", "My Novel");
        let proj = get_project(&conn, "proj1").unwrap();
        assert_eq!(proj.title, "My Novel");
        assert_eq!(proj.id, "proj1");
    }

    #[test]
    fn test_get_project_not_found() {
        let conn = make_simple_db();
        let result = get_project(&conn, "nonexistent");
        assert!(result.is_err());
    }

    #[test]
    fn test_get_first_project_id() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "First");
        insert_project(&conn, "p2", "Second");
        let id = get_first_project_id(&conn).unwrap();
        assert_eq!(id, "p1");
    }

    #[test]
    fn test_get_first_project_id_empty() {
        let conn = make_simple_db();
        let result = get_first_project_id(&conn);
        assert!(result.is_err());
    }

    #[test]
    fn test_list_tree_nodes_all() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "Scene 1", "draft");
        insert_scene(&conn, "s2", "p1", "Scene 2", "outline");
        let nodes = list_tree_nodes(&conn, "p1", &TreeFilter::default()).unwrap();
        assert_eq!(nodes.len(), 2);
    }

    #[test]
    fn test_list_tree_nodes_filter_status() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "Scene 1", "draft");
        insert_scene(&conn, "s2", "p1", "Scene 2", "outline");
        let nodes = list_tree_nodes(
            &conn,
            "p1",
            &TreeFilter {
                status: Some("draft".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].title, "Scene 1");
    }

    #[test]
    fn test_get_scene_meta() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "Prologue", "outline");
        let node = get_scene_meta(&conn, "p1", "s1").unwrap();
        assert_eq!(node.title, "Prologue");
    }

    #[test]
    fn test_get_scene_meta_cross_project_returns_error() {
        // projA にスコープした接続が projB の scene_id を渡しても読めないこと。
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel A");
        insert_project(&conn, "p2", "Novel B");
        insert_scene(&conn, "s1", "p1", "Prologue", "outline");
        // 正: 自プロジェクトでは読める
        assert!(get_scene_meta(&conn, "p1", "s1").is_ok());
        // 負: 別プロジェクトにスコープすると not found
        assert!(get_scene_meta(&conn, "p2", "s1").is_err());
    }

    #[test]
    fn test_find_scene_by_title() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "The Beginning", "outline");
        insert_scene(&conn, "s2", "p1", "The End", "outline");
        let results = find_scene_by_title(&conn, "p1", "Beginning").unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "s1");
    }

    #[test]
    fn test_list_codex_entries() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_codex_entry(&conn, "e1", "p1", "Alice", "character");
        insert_codex_entry(&conn, "e2", "p1", "Forest", "location");
        let entries = list_codex_entries(&conn, "p1", &CodexFilter::default()).unwrap();
        assert_eq!(entries.len(), 2);
    }

    #[test]
    fn test_list_codex_entries_filter_type() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_codex_entry(&conn, "e1", "p1", "Alice", "character");
        insert_codex_entry(&conn, "e2", "p1", "Forest", "location");
        let entries = list_codex_entries(
            &conn,
            "p1",
            &CodexFilter {
                type_slug: Some("character".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "Alice");
    }

    #[test]
    fn test_get_codex_entry_full() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_codex_entry(&conn, "e1", "p1", "Alice", "character");
        let entry = get_codex_entry_full(&conn, "p1", "e1").unwrap();
        assert_eq!(entry.summary.name, "Alice");
        assert!(entry.detail_values.is_empty());
        assert!(entry.phases.is_empty());
        assert!(entry.tags.is_empty());
    }

    #[test]
    fn get_codex_entry_full_omits_parent_from_another_project() {
        let conn = make_simple_db();
        conn.execute_batch(
            "INSERT INTO codex_entries (id, project_id, parent_id) VALUES
                ('parent', 'p2', NULL), ('child', 'p1', 'parent');",
        )
        .unwrap();

        let child = get_codex_entry_full(&conn, "p1", "child").unwrap();
        assert_eq!(child.summary.parent_id, None);
    }

    #[test]
    fn get_codex_entry_full_limits_entry_and_child_tags_to_project() {
        let conn = make_simple_db();
        conn.execute_batch(
            r#"INSERT INTO codex_entries (id, project_id, parent_id) VALUES
                ('entry', 'p1', NULL), ('child', 'p1', 'entry'), ('other', 'p2', 'entry');
               INSERT INTO codex_tags (id, project_id, name, color) VALUES
                ('a', 'p1', 'local', 'blue'), ('b', 'p2', 'foreign', NULL);
               INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES
                ('entry', 'a'), ('entry', 'b'), ('child', 'b'), ('other', 'b');
               UPDATE codex_entries SET tags_cache = '[{"name":"foreign","color":null}]';
               UPDATE codex_entries SET tags_cache =
                '[{"name":"local","color":"blue"},{"name":"foreign","color":null}]'
                WHERE id = 'entry';"#,
        )
        .unwrap();

        let entry = get_codex_entry_full(&conn, "p1", "entry").unwrap();
        assert_eq!(
            entry.summary.tags_cache.as_deref(),
            Some(r#"[{"name":"local","color":"blue"}]"#)
        );
        assert_eq!(codex_ids(&entry.children), ["child"]);
        assert_eq!(entry.children[0].tags_cache.as_deref(), Some("[]"));
        assert_eq!(entry.tags, ["local"]);

        conn.execute_batch(
            "DELETE FROM codex_entry_tags WHERE tag_id = 'b';
             INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('child', 'a');",
        )
        .unwrap();
        let child = get_codex_entry_full(&conn, "p1", "child").unwrap();
        assert_eq!(child.tags, ["local"]);
        assert_eq!(child.summary.tags_cache.as_deref(), Some("[]"));
    }

    #[test]
    fn get_codex_entry_full_orders_tags_by_name_then_id() {
        let conn = make_simple_db();
        conn.execute_batch(
            r#"INSERT INTO codex_entries (id, project_id, tags_cache) VALUES
                ('entry', 'p1', '[{"name":"z","color":"red"},{"name":"a","color":"green"},{"name":"a","color":"blue"}]');
               INSERT INTO codex_tags (id, project_id, name, color) VALUES
                ('1', 'p1', 'z', 'red'), ('3', 'p1', 'a', 'green'), ('2', 'p1', 'a', 'blue');
               INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES
                ('entry', '1'), ('entry', '3'), ('entry', '2');"#,
        )
        .unwrap();

        let entry = get_codex_entry_full(&conn, "p1", "entry").unwrap();
        assert_eq!(entry.tags, ["a", "a", "z"]);
        assert_eq!(
            entry.summary.tags_cache.as_deref(),
            Some(
                r#"[{"name":"a","color":"blue"},{"name":"a","color":"green"},{"name":"z","color":"red"}]"#
            )
        );
    }

    #[test]
    fn get_codex_entry_full_matches_null_tag_color() {
        let conn = make_simple_db();
        conn.execute_batch(
            r#"INSERT INTO codex_entries (id, project_id, tags_cache) VALUES
                ('entry', 'p1', '[{"name":"local","color":null}]');
               INSERT INTO codex_tags (id, project_id, name, color) VALUES ('a', 'p1', 'local', NULL);
               INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('entry', 'a');"#,
        )
        .unwrap();

        let entry = get_codex_entry_full(&conn, "p1", "entry").unwrap();
        assert_eq!(entry.tags, ["local"]);
        assert_eq!(
            entry.summary.tags_cache.as_deref(),
            Some(r#"[{"name":"local","color":null}]"#)
        );
    }

    #[test]
    fn get_codex_entry_full_keeps_child_tags_from_same_project() {
        let conn = make_simple_db();
        conn.execute_batch(
            r#"INSERT INTO codex_entries (id, project_id, parent_id, tags_cache) VALUES
                ('parent', 'p1', NULL, NULL), ('child', 'p1', 'parent', '[{"name":"local","color":"blue"}]');
               INSERT INTO codex_tags (id, project_id, name, color) VALUES ('a', 'p1', 'local', 'blue');
               INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('child', 'a');"#,
        )
        .unwrap();

        let parent = get_codex_entry_full(&conn, "p1", "parent").unwrap();
        let child = get_codex_entry_full(&conn, "p1", "child").unwrap();
        let expected = Some(r#"[{"name":"local","color":"blue"}]"#);
        assert_eq!(parent.children[0].tags_cache.as_deref(), expected);
        assert_eq!(child.summary.tags_cache.as_deref(), expected);
        assert_eq!(child.tags, ["local"]);
    }

    #[test]
    fn get_codex_entry_full_keeps_linked_tags_with_null_or_invalid_cache() {
        let conn = make_simple_db();
        conn.execute_batch(
            "INSERT INTO codex_entries (id, project_id, tags_cache) VALUES
                ('missing', 'p1', NULL), ('invalid', 'p1', '{');
             INSERT INTO codex_tags (id, project_id, name) VALUES ('a', 'p1', 'local');
             INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('missing', 'a'), ('invalid', 'a');",
        )
        .unwrap();

        for (id, expected) in [("missing", None), ("invalid", Some("[]"))] {
            let entry = get_codex_entry_full(&conn, "p1", id).unwrap();
            assert_eq!(entry.summary.tags_cache.as_deref(), expected);
            assert_eq!(entry.tags, ["local"]);
        }
    }

    #[test]
    fn test_get_codex_entry_full_scopes_children_to_project() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel A");
        insert_project(&conn, "p2", "Novel B");
        insert_codex_entry(&conn, "e1", "p1", "Alice", "character");
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, parent_id, name) VALUES
             ('e2', 'p1', 'e1', 'Bob'), ('e3', 'p2', 'e1', 'Carol')",
            [],
        )
        .unwrap();

        let entry = get_codex_entry_full(&conn, "p1", "e1").unwrap();
        assert_eq!(codex_ids(&entry.children), ["e2"]);
    }

    #[test]
    fn test_get_codex_entry_full_scopes_tags_to_project() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel A");
        insert_project(&conn, "p2", "Novel B");
        insert_codex_entry(&conn, "e1", "p1", "Alice", "character");
        link_tag(&conn, "p1", "e1", "main");
        link_tag(&conn, "p2", "e1", "guest");

        let entry = get_codex_entry_full(&conn, "p1", "e1").unwrap();
        assert_eq!(entry.tags, ["main"]);
    }

    #[test]
    fn test_get_codex_entry_full_filters_details_by_include_in_context() {
        // チャット注入・アプリ内 Agent ツール (toolExecutors) と同じく
        // include_in_context=1 の detail のみ返す（外部 MCP だけ全件返す非対称の解消）
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_codex_entry(&conn, "e1", "p1", "Alice", "character");
        conn.execute(
            "INSERT INTO codex_detail_definitions \
             (id, project_id, type_slug, name, field_type, include_in_context) \
             VALUES ('d1', 'p1', 'character', '年齢', 'text', 1), \
                    ('d2', 'p1', 'character', '秘密', 'text', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO codex_detail_values (id, entry_id, definition_id, value) \
             VALUES ('v1', 'e1', 'd1', '17'), ('v2', 'e1', 'd2', '実は吸血鬼')",
            [],
        )
        .unwrap();

        let entry = get_codex_entry_full(&conn, "p1", "e1").unwrap();
        assert_eq!(entry.detail_values.len(), 1);
        assert_eq!(entry.detail_values[0].definition_name, "年齢");
    }

    #[tokio::test]
    async fn get_codex_entry_returns_only_current_details_after_type_change() {
        use crate::tools::codex::{get_codex_entry, GetCodexParams};

        let server = seed_hidden_codex_counts();
        server
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO codex_detail_definitions
                    (id, project_id, type_slug, name, include_in_context) VALUES
                    ('d1', 'p1', 'character', 'age', 1),
                    ('d2', 'p1', 'location', 'population', 1);
                 INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                    VALUES ('v1', 'inherited', 'd1', '17');
                 UPDATE codex_entries SET type = 'location' WHERE id = 'inherited';
                 INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                    VALUES ('v2', 'inherited', 'd2', '500');",
            )
            .unwrap();

        let result = get_codex_entry(
            &server,
            GetCodexParams {
                entry_id: Some("inherited".to_string()),
                name: None,
            },
        )
        .await
        .unwrap();
        let entries: Vec<CodexEntryFull> =
            serde_json::from_str(&result.content[0].as_text().unwrap().text).unwrap();
        let details = &entries[0].detail_values;
        assert_eq!(details.len(), 1, "{details:?}");
        assert_eq!(details[0].definition_name, "population");
        assert_eq!(details[0].value.as_deref(), Some("500"));
    }

    #[test]
    fn test_get_codex_entry_full_cross_project_returns_error() {
        // projA にスコープした接続が projB の entry_id を渡しても読めないこと。
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel A");
        insert_project(&conn, "p2", "Novel B");
        insert_codex_entry(&conn, "e1", "p1", "Alice", "character");
        assert!(get_codex_entry_full(&conn, "p1", "e1").is_ok());
        assert!(get_codex_entry_full(&conn, "p2", "e1").is_err());
    }

    #[test]
    fn test_get_scene_content() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content, status)
             VALUES ('s1', 'p1', 'scene', 'Prologue', '{\"type\":\"doc\"}', 'draft')",
            [],
        )
        .unwrap();
        let content = get_scene_content(&conn, "p1", "s1").unwrap();
        assert_eq!(content, "{\"type\":\"doc\"}");
    }

    #[test]
    fn test_get_scene_content_not_found() {
        let conn = make_simple_db();
        let result = get_scene_content(&conn, "p1", "no-such-id");
        assert!(result.is_err());
    }

    #[test]
    fn test_get_scene_content_cross_project_returns_error() {
        // projA にスコープした接続が projB の scene_id で本文を読めないこと。
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel A");
        insert_project(&conn, "p2", "Novel B");
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content, status)
             VALUES ('s1', 'p1', 'scene', 'Prologue', '{\"type\":\"doc\"}', 'draft')",
            [],
        )
        .unwrap();
        assert!(get_scene_content(&conn, "p1", "s1").is_ok());
        assert!(get_scene_content(&conn, "p2", "s1").is_err());
    }

    // ── Phase 2 tests ────────────────────────────────────────────────────────

    #[test]
    fn test_validate_fts_query_ok() {
        assert!(validate_fts_query("Alice in Wonderland").is_ok());
        assert!(validate_fts_query("a* b* c*").is_ok()); // 3 wildcards – ok
    }

    #[test]
    fn test_validate_fts_query_empty() {
        assert!(validate_fts_query("   ").is_err());
    }

    #[test]
    fn test_validate_fts_query_too_long() {
        let q: String = "a".repeat(501);
        assert!(validate_fts_query(&q).is_err());
    }

    #[test]
    fn test_validate_fts_query_too_many_wildcards() {
        assert!(validate_fts_query("a* b* c* d*").is_err());
    }

    #[test]
    fn test_list_chat_sessions_all() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO chat_sessions (id, project_id, title) VALUES ('cs1', 'p1', 'Session 1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_sessions (id, project_id, title) VALUES ('cs2', 'p1', 'Session 2')",
            [],
        )
        .unwrap();
        let sessions = list_chat_sessions(&conn, "p1", None).unwrap();
        assert_eq!(sessions.len(), 2);
    }

    #[test]
    fn test_list_chat_sessions_filter_node() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "Prologue", "draft");
        conn.execute(
            "INSERT INTO chat_sessions (id, project_id, node_id, title) VALUES ('cs1', 'p1', 's1', 'S1 chat')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_sessions (id, project_id, title) VALUES ('cs2', 'p1', 'Other')",
            [],
        )
        .unwrap();
        let sessions = list_chat_sessions(&conn, "p1", Some("s1")).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].title, "S1 chat");
    }

    /// AI に見せる節点と見せない節点の会話を並べる。題の空欄を試験する共通の fixture。
    fn seed_chat_title_visibility(conn: &Connection) {
        insert_project(conn, "p1", "Novel");
        insert_scene(conn, "s-scene", "p1", "Prologue", "draft");
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, context_mode, title) VALUES
               ('n-mentioned', 'p1', 'note', 'mentioned', '見せるノート'),
               ('n-hidden', 'p1', 'note', 'hidden', '見せないノート');
             INSERT INTO chat_sessions (id, project_id, node_id, title) VALUES
               ('c-scene', 'p1', 's-scene', '場面の会話'),
               ('c-mentioned', 'p1', 'n-mentioned', '見せる会話'),
               ('c-hidden', 'p1', 'n-hidden', '節点の会話'),
               ('c-unbound', 'p1', NULL, '全体の会話'),
               ('c-missing', 'p1', 'gone', '消えた節点の会話');
             INSERT INTO chat_messages (id, session_id, role, content) VALUES
               ('m-scene', 'c-scene', 'user', '夜明けの場面'),
               ('m-mentioned', 'c-mentioned', 'user', '夜明けの対話'),
               ('m-hidden', 'c-hidden', 'user', '夜明けの独白'),
               ('m-unbound', 'c-unbound', 'user', '夜明けの全体'),
               ('m-missing', 'c-missing', 'user', '夜明けの残り');",
        )
        .unwrap();
    }

    /// 会話の題の期待値。m-hidden だけ空になり、件数は変わらない。
    fn assert_chat_hit_titles(hits: &[SearchResult]) {
        let expected = [
            ("m-scene", "場面の会話"),
            ("m-mentioned", "見せる会話"),
            ("m-hidden", ""),
            ("m-unbound", "全体の会話"),
            ("m-missing", "消えた節点の会話"),
        ];
        assert_eq!(hits.len(), expected.len());
        for (message_id, title) in expected {
            let hit = hits
                .iter()
                .find(|hit| hit.id == message_id)
                .expect("chat hit");
            assert_eq!(hit.source_type, "chat");
            assert_eq!(hit.title, title, "{message_id}");
        }
    }

    #[test]
    fn list_chat_sessions_blanks_title_only_for_sessions_on_nodes_not_shown_to_ai() {
        let conn = make_simple_db();
        seed_chat_title_visibility(&conn);
        let sessions = list_chat_sessions(&conn, "p1", None).unwrap();
        assert_eq!(sessions.len(), 5);
        let session = |id: &str| sessions.iter().find(|s| s.id == id).expect("session row");
        assert_eq!(session("c-scene").title, "場面の会話");
        assert_eq!(session("c-mentioned").title, "見せる会話");
        assert_eq!(session("c-hidden").title, "");
        assert_eq!(session("c-unbound").title, "全体の会話");
        assert_eq!(session("c-missing").title, "消えた節点の会話");
        assert_eq!(session("c-hidden").node_title, None);
        assert_eq!(
            session("c-mentioned").node_title.as_deref(),
            Some("見せるノート")
        );
        assert!(sessions.iter().all(|s| s.message_count == 1));
    }

    #[test]
    fn search_chat_blanks_session_title_only_for_sessions_on_nodes_not_shown_to_ai() {
        let conn = make_simple_db();
        seed_chat_title_visibility(&conn);
        // 2 文字は trigram に載らないので LIKE の腕を通る。
        let like_hits = search_fts(&conn, "p1", "夜明", "chat", 20).unwrap();
        assert_chat_hit_titles(&like_hits);
        // 3 文字以上は trigram の腕を通る。この腕だけ chat_messages_fts を要する。
        conn.execute_batch(
            "CREATE VIRTUAL TABLE chat_messages_fts USING fts5(
               content, content=chat_messages, content_rowid=rowid, tokenize='trigram');
             INSERT INTO chat_messages_fts(chat_messages_fts) VALUES ('rebuild');",
        )
        .unwrap();
        let fts_hits = search_fts(&conn, "p1", "夜明け", "chat", 20).unwrap();
        assert_chat_hit_titles(&fts_hits);
    }

    #[test]
    fn node_ai_visible_clause_keeps_previous_sql_text() {
        assert_eq!(
            NODE_AI_VISIBLE,
            "(tn.node_type <> 'note'\n    OR COALESCE(tn.context_mode, 'mentioned') IN ('always', 'mentioned', 'suppress'))"
        );
        assert_eq!(
            NODE_AI_VISIBLE_HN,
            "(hn.node_type <> 'note'\n    OR COALESCE(hn.context_mode, 'mentioned') IN ('always', 'mentioned', 'suppress'))"
        );
    }

    #[test]
    fn list_chat_sessions_keeps_title_for_note_with_unset_context_mode() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, context_mode, title) VALUES
               ('n-unset', 'p1', 'note', NULL, '未設定のノート');
             INSERT INTO chat_sessions (id, project_id, node_id, title) VALUES
               ('c-unset', 'p1', 'n-unset', '未設定の会話');",
        )
        .unwrap();
        let sessions = list_chat_sessions(&conn, "p1", None).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "c-unset");
        assert_eq!(sessions[0].title, "未設定の会話");
        assert_eq!(sessions[0].node_title.as_deref(), Some("未設定のノート"));
    }

    #[test]
    fn list_chat_sessions_blanks_title_when_bound_node_is_hidden_in_another_project() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_project(&conn, "p2", "Other");
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, context_mode, title) VALUES
               ('n-other', 'p2', 'note', 'hidden', '別作品のノート');
             INSERT INTO chat_sessions (id, project_id, node_id, title) VALUES
               ('c-cross', 'p1', 'n-other', '別作品の会話');",
        )
        .unwrap();
        let sessions = list_chat_sessions(&conn, "p1", None).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "c-cross");
        // 節点は ID だけで引くので、別の作品にあっても AI に見せない節点なら題を空にする。
        assert_eq!(sessions[0].title, "");
        assert_eq!(sessions[0].node_title, None);
    }

    #[test]
    fn test_get_chat_messages() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO chat_sessions (id, project_id, title) VALUES ('cs1', 'p1', 'Session')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content) VALUES ('m1', 'cs1', 'user', 'Hello')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES ('m2', 'cs1', 'assistant', 'Hi', '{\"insertedToEditor\":true}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content) VALUES ('m3', 'cs1', 'assistant', 'plain')",
            [],
        )
        .unwrap();
        let all = get_chat_messages(&conn, "p1", "cs1", false, 100).unwrap();
        assert_eq!(all.len(), 3);
        let anchors = get_chat_messages(&conn, "p1", "cs1", true, 100).unwrap();
        assert_eq!(anchors.len(), 2);
        assert!(anchors.iter().any(|m| m.id == "m1"));
        assert!(anchors.iter().any(|m| m.id == "m2"));
        let anchored = anchors.iter().find(|m| m.id == "m2").unwrap();
        assert!(anchored.metadata.is_some());

        // XPROJ defense: querying cs1 (owned by p1) while scoped to another
        // project must return nothing — the session_id alone must not leak
        // another project's chat history.
        let cross = get_chat_messages(&conn, "p2", "cs1", false, 100).unwrap();
        assert!(cross.is_empty());
    }

    fn chat_metadata_db() -> Connection {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO chat_sessions (id, project_id, title) VALUES ('cs1', 'p1', 'Session')",
            [],
        )
        .unwrap();
        conn
    }

    fn assert_chat_without_metadata(messages: &[ChatMessage], ids: &[&str]) {
        let actual: Vec<_> = messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(actual, ids);
        assert!(messages.iter().all(|m| m.metadata.is_none()));
        assert!(!serde_json::to_string(messages)
            .unwrap()
            .contains("tool_calls"));
    }

    #[test]
    fn chat_metadata_none_when_json_text_is_not_readable() {
        let conn = chat_metadata_db();
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES
             ('m1', 'cs1', 'assistant', 'A', ?1),
             ('m2', 'cs1', 'assistant', 'B', ?2),
             ('m3', 'cs1', 'assistant', 'C', ?3)",
            params![
                r#"{"tool_calls":[{"name":"x"}"#,
                r#"{"a":"\ud800"}"#,
                r#"{"insertedToEditor":true,"a":"\ud800"}"#,
            ],
        )
        .unwrap();
        let all = get_chat_messages(&conn, "p1", "cs1", false, 100).unwrap();
        let anchors = get_chat_messages(&conn, "p1", "cs1", true, 100).unwrap();
        assert_chat_without_metadata(&all, &["m1", "m2", "m3"]);
        assert_chat_without_metadata(&anchors, &["m3"]);
    }

    #[test]
    fn chat_metadata_none_when_json_value_is_not_object() {
        let conn = chat_metadata_db();
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES
             ('m1', 'cs1', 'assistant', 'A', ?1),
             ('m2', 'cs1', 'assistant', 'B', ?2),
             ('m3', 'cs1', 'assistant', 'C', ?3)",
            params![r#"[{"tool_calls":[1]}]"#, r#""tool_calls""#, "5"],
        )
        .unwrap();
        let all = get_chat_messages(&conn, "p1", "cs1", false, 100).unwrap();
        assert_chat_without_metadata(&all, &["m1", "m2", "m3"]);
    }

    #[test]
    fn chat_metadata_none_for_null_empty_text_and_blob() {
        let conn = chat_metadata_db();
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES
             ('m1', 'cs1', 'assistant', 'A', NULL),
             ('m2', 'cs1', 'assistant', 'B', ''),
             ('m3', 'cs1', 'assistant', 'C', CAST('{}' AS BLOB))",
            [],
        )
        .unwrap();
        let all = get_chat_messages(&conn, "p1", "cs1", false, 100).unwrap();
        assert_chat_without_metadata(&all, &["m1", "m2", "m3"]);
        let anchors = get_chat_messages(&conn, "p1", "cs1", true, 100).unwrap();
        assert!(anchors.is_empty());
    }

    #[test]
    fn chat_metadata_object_returns_all_fields_except_tool_calls() {
        let conn = chat_metadata_db();
        let spaced = r#"{ "insertedToEditor" : true }"#;
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES
             ('m1', 'cs1', 'assistant', 'A', ?1),
             ('m2', 'cs1', 'assistant', 'B', ?2)",
            params![
                r#"{"insertedToEditor":true,"tool_calls":[{"name":"x"}]}"#,
                spaced
            ],
        )
        .unwrap();
        for anchors_only in [false, true] {
            let rows = get_chat_messages(&conn, "p1", "cs1", anchors_only, 100).unwrap();
            assert_eq!(rows.len(), 2);
            assert_eq!(
                rows[0].metadata.as_deref(),
                Some(r#"{"insertedToEditor":true}"#)
            );
            assert_eq!(rows[1].metadata.as_deref(), Some(spaced));
        }
    }

    #[test]
    fn chat_metadata_marks_of_other_types_do_not_fail_the_anchor_read() {
        let conn = chat_metadata_db();
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES
             ('m1', 'cs1', 'assistant', 'A', ?1),
             ('m2', 'cs1', 'assistant', 'B', ?2),
             ('m3', 'cs1', 'assistant', 'C', ?3)",
            params![
                r#"{"extractedCodex":"x"}"#,
                r#"{"extractedSnippets":"[1]"}"#,
                r#"{"extractedCodex":["a"]}"#
            ],
        )
        .unwrap();
        let all = get_chat_messages(&conn, "p1", "cs1", false, 100).unwrap();
        assert_eq!(all.len(), 3);
        let anchors = get_chat_messages(&conn, "p1", "cs1", true, 100).unwrap();
        let ids: Vec<_> = anchors.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["m3"]);
    }

    #[test]
    fn chat_metadata_none_when_text_is_not_readable_as_utf8() {
        let conn = chat_metadata_db();
        let bytes = b"{\"a\":\"\xed\xa0\x80\"}".to_vec();
        assert!(std::str::from_utf8(&bytes).is_err());
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES
             ('m1', 'cs1', 'assistant', 'A', CAST(?1 AS TEXT)),
             ('m2', 'cs1', 'user', 'B', CAST(?1 AS TEXT))",
            params![bytes],
        )
        .unwrap();
        let all = get_chat_messages(&conn, "p1", "cs1", false, 100).unwrap();
        assert_chat_without_metadata(&all, &["m1", "m2"]);
        let anchors = get_chat_messages(&conn, "p1", "cs1", true, 100).unwrap();
        assert_chat_without_metadata(&anchors, &["m2"]);
    }

    #[test]
    fn test_get_chat_messages_limit_keeps_most_recent() {
        // limit は「直近 N 件を時系列順」: 古い順 LIMIT だと長い会話で
        // 直近のやり取りが欠落する (外部 LLM が古い文脈しか見えなくなる)。
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO chat_sessions (id, project_id, title) VALUES ('cs1', 'p1', 'Session')",
            [],
        )
        .unwrap();
        for i in 1..=5 {
            conn.execute(
                "INSERT INTO chat_messages (id, session_id, role, content, created_at)
                 VALUES (?1, 'cs1', 'user', ?2, ?3)",
                params![
                    format!("m{i}"),
                    format!("msg {i}"),
                    format!("2026-01-0{i}T00:00:00Z")
                ],
            )
            .unwrap();
        }
        let recent = get_chat_messages(&conn, "p1", "cs1", false, 2).unwrap();
        assert_eq!(recent.len(), 2);
        // 直近 2 件 (m4, m5) が時系列順で返る
        assert_eq!(recent[0].id, "m4");
        assert_eq!(recent[1].id, "m5");
    }

    #[test]
    fn search_snippets_checks_readable_fields_before_limit() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let mention =
            r#"<span data-type="mention" data-label="旧名札" data-id="旧名札">@旧名札</span>"#;
        let link = r#"<p><span data-codex-entry-label="旧名札">文</span></p>"#;
        let color = r#"[{"name":"札","color":"旧名札"}]"#;
        // FTS の順位でも、挿入順でも言及だけの行を先頭に置く。
        let first = mention.replace("@旧名札", &"旧名札".repeat(20));
        let html = format!("<p>{mention}</p>");
        for (id, title, body, tags) in [
            ("mention", "題", format!("<p>{first}</p>"), "[]"),
            ("link", "題", link.into(), color),
            ("body", "題", format!("<p>{mention}旧名札</p>"), "[]"),
            ("title", "旧名札", html.clone(), "[]"),
            ("tag", "題", html, r#"[{"name":"旧名札"}]"#),
            ("plain", "題", "HP<MAX A</B <3".into(), "[]"),
        ] {
            conn.execute(
                "INSERT INTO snippets (id, project_id, title, content, tags_cache) VALUES (?1, 'p1', ?2, ?3, ?4)",
                params![id, title, body, tags],
            )
            .unwrap();
        }
        conn.execute_batch(
            "CREATE VIRTUAL TABLE snippets_fts USING fts5(title, content, tags_cache, tokenize='trigram');
             INSERT INTO snippets_fts(rowid, title, content, tags_cache)
             SELECT rowid, title, content, tags_cache FROM snippets;",
        )
        .unwrap();
        let ids = |query, limit| {
            search_fts(&conn, "p1", query, "snippets", limit)
                .unwrap()
                .into_iter()
                .map(|hit| hit.id)
                .collect::<Vec<_>>()
        };
        for query in ["旧名", "旧名札", "旧名札 なし"] {
            let hits = ids(query, 10);
            let mut sorted = hits.clone();
            sorted.sort();
            assert_eq!(sorted, ["body", "tag", "title"], "{query}");
            assert_eq!(ids(query, 3), hits, "{query}");
            assert_eq!(ids(query, 1), hits[..1], "{query}");
        }
        for query in ["HP<MAX", "A</B", "<3"] {
            assert_eq!(ids(query, 1), ["plain"], "{query}");
        }
    }

    #[test]
    fn snippet_like_contains_agrees_with_sqlite() {
        let conn = Connection::open_in_memory().unwrap();
        for (text, token) in [
            ("a😀B", "A_b"),
            ("a\nb", "a_b"),
            ("ab", "a_b"),
            ("a😀bc", "a%_c"),
            ("abc", "ab%bc"),
            ("É", "é"),
            (r"a\b", r"\_"),
            ("_", r"\_"),
            ("ab\0c", "c"),
            ("xab", "ab\0ignored"),
            ("xabx", "ab\0ignored"),
        ] {
            let pattern = format!("%{token}%");
            let hit: bool = conn
                .query_row("SELECT ?1 LIKE ?2", [text, &pattern], |row| row.get(0))
                .unwrap();
            assert_eq!(snippet_like_contains(text, token), hit, "{pattern:?}");
        }
    }

    #[test]
    fn search_snippets_matches_only_visible_fields() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute_batch("CREATE VIRTUAL TABLE snippets_fts USING fts5(title, content, tags_cache, tokenize='trigram')").unwrap();
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Cases {
            mentions: Vec<(String, String, String, bool)>,
            semantic_links: Vec<(String, String, bool)>,
            semantic_links_rust: Vec<(String, String, bool)>,
        }
        let cases: Cases = serde_json::from_str(include_str!(
            "../../../../electron/shared/readDomain/core/snippetSearchCases.json"
        ))
        .unwrap();
        for (query, text, matches) in cases
            .semantic_links
            .into_iter()
            .chain(cases.semantic_links_rust)
        {
            conn.execute_batch("DELETE FROM snippets; DELETE FROM snippets_fts")
                .unwrap();
            let body = format!(
                r#"<p><span data-codex-semantic-link="" data-codex-entry-label="旧名札">{text}</span></p>"#
            );
            conn.execute(
                "INSERT INTO snippets (id, project_id, title, content) VALUES ('link', 'p1', '題', ?1)",
                [body],
            )
            .unwrap();
            conn.execute_batch("INSERT INTO snippets_fts(rowid, title, content, tags_cache) SELECT rowid, title, content, tags_cache FROM snippets").unwrap();
            let hits = search_fts(&conn, "p1", &query, "snippets", 50).unwrap();
            assert_eq!(hits.len(), usize::from(matches), "{query}: {text}");
        }
        for (label, query, visible, matches) in cases.mentions {
            conn.execute_batch("DELETE FROM snippets; DELETE FROM snippets_fts")
                .unwrap();
            let span = format!(
                r#"<span data-type="mention" data-id="h" data-label="{label}">@{label}</span>"#
            );
            for (id, title, tag, body) in [
                ("title", visible.as_str(), "", ""),
                ("tag", "", visible.as_str(), ""),
                ("body", "", "", visible.as_str()),
            ] {
                conn.execute(
                    "INSERT INTO snippets (id, project_id, title, content, tags_cache) VALUES (?1, 'p1', ?2, ?3, ?4)",
                    params![id, format!("題{title}"), format!("<p>{span}{body}</p>"), serde_json::json!([{"name": tag}]).to_string()],
                ).unwrap();
            }
            conn.execute_batch("INSERT INTO snippets_fts(rowid, title, content, tags_cache) SELECT rowid, title, content, tags_cache FROM snippets").unwrap();
            let mut ids = search_fts(&conn, "p1", &query, "snippets", 50)
                .unwrap()
                .into_iter()
                .map(|hit| hit.id)
                .collect::<Vec<_>>();
            ids.sort();
            let expected = if matches {
                vec!["body", "tag", "title"]
            } else {
                vec![]
            };
            assert_eq!(ids, expected, "{query}: {visible}");
        }
    }

    #[test]
    fn search_snippets_preserves_original_match_for_ordinary_rows() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute_batch(
            r#"INSERT INTO snippets (id, project_id, title, content) VALUES
                ('ordinary', 'p1', '題', 'running'),
                ('mention', 'p1', '題', '<p><span data-type="mention">runs</span></p>');
               CREATE VIRTUAL TABLE snippets_fts USING fts5(title, content, tags_cache, tokenize='porter unicode61');
               INSERT INTO snippets_fts(rowid, title, content, tags_cache)
               SELECT rowid, title, content, tags_cache FROM snippets;"#,
        )
        .unwrap();
        let hits = search_fts(&conn, "p1", "runs", "snippets", 1).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "ordinary");
    }

    #[test]
    fn search_snippets_order_ignores_mention_length_and_frequency() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute_batch("CREATE VIRTUAL TABLE snippets_fts USING fts5(title, content, tags_cache, tokenize='trigram')").unwrap();
        for label in ["別".to_string(), "needle".repeat(20)] {
            conn.execute_batch("DELETE FROM snippets; DELETE FROM snippets_fts")
                .unwrap();
            for (id, name) in [("a", "別"), ("b", &label)] {
                let body = format!(
                    r#"<p>needle<span data-type="mention" data-id="h" data-label="{name}">@{name}</span></p>"#
                );
                conn.execute("INSERT INTO snippets (id, project_id, title, content) VALUES (?1, 'p1', '題', ?2)", [id, &body]).unwrap();
            }
            conn.execute_batch("INSERT INTO snippets_fts(rowid, title, content, tags_cache) SELECT rowid, title, content, tags_cache FROM snippets").unwrap();
            for limit in [1, 50] {
                let ids = search_fts(&conn, "p1", "needle", "snippets", limit)
                    .unwrap()
                    .into_iter()
                    .map(|hit| hit.id)
                    .collect::<Vec<_>>();
                assert_eq!(ids, ["a", "b"][..limit.min(2) as usize]);
            }
        }
    }

    #[test]
    fn search_snippets_ignores_label_values_before_limit() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute_batch("CREATE VIRTUAL TABLE snippets_fts USING fts5(title, content, tags_cache, tokenize='trigram')").unwrap();
        for label in ["別人名".to_string(), "needle".repeat(20)] {
            conn.execute_batch("DELETE FROM snippets; DELETE FROM snippets_fts")
                .unwrap();
            for (id, name) in [("a", "別人名"), ("b", &label)] {
                let body = format!(r#"<p><span data-codex-entry-label="{name}">needle</span></p>"#);
                conn.execute("INSERT INTO snippets (id, project_id, title, content) VALUES (?1, 'p1', '題', ?2)", [id, &body]).unwrap();
            }
            conn.execute_batch("INSERT INTO snippets_fts(rowid, title, content, tags_cache) SELECT rowid, title, content, tags_cache FROM snippets").unwrap();
            let ids = |limit| {
                search_fts(&conn, "p1", "needle", "snippets", limit)
                    .unwrap()
                    .into_iter()
                    .map(|hit| hit.id)
                    .collect::<Vec<_>>()
            };
            assert_eq!(ids(50), ["a", "b"]);
            assert_eq!(ids(1), ["a"]);
        }
    }

    #[test]
    fn ordinary_snippet_excludes_label_only_matches() {
        let raw = r#"<p><span data-codex-entry-label="旧名札">文章です</span></p>"#;
        for query in [
            "旧名札 %",
            "旧名札 文",
            "旧名札 ___",
            "旧名札",
            "旧名",
            "札\"",
            "\"旧名札",
        ] {
            assert!(!keep_ordinary_snippet(query, "題", raw, &[]), "{query}");
        }
    }

    #[test]
    fn search_snippets_matches_private_mentions_like_sqlite() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let raw = r#"<span data-type="mention" data-id="h" data-label="旧名札">@旧名札</span>"#;
        conn.execute(
            "INSERT INTO snippets (id, project_id, title, content) VALUES ('sn', 'p1', '題', ?1)",
            [format!("<p>{raw}</p>")],
        )
        .unwrap();
        for query in ["旧_", "_札", "旧%", "%札", "闇_", r"\_"] {
            let hits = search_fts(&conn, "p1", query, "snippets", 10).unwrap();
            assert!(hits.is_empty(), "{query}");
        }
    }

    #[test]
    fn ordinary_snippet_preserves_attribute_and_stem_handling() {
        let raw = r#"<p title="needle-tail">running</p>"#;
        for query in ["needless", "n%il", "nee"] {
            assert!(!keep_ordinary_snippet(query, "題", raw, &[]));
        }
        assert!(keep_ordinary_snippet("runs", "題", raw, &[]));
    }

    #[test]
    fn search_snippets_accepts_a_matching_title_with_mentions() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO snippets (id, project_id, title, content) VALUES
             ('private', 'p1', '題', '<p><span data-type=\"mention\" data-id=\"h\">needle-private</span></p>'),
             ('visible', 'p1', 'needle', '<p><span data-type=\"mention\" data-id=\"h\">needle-private</span></p>')",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "CREATE VIRTUAL TABLE snippets_fts USING fts5(title, content, tags_cache, tokenize='trigram');
             INSERT INTO snippets_fts(rowid, title, content, tags_cache)
             SELECT rowid, title, content, tags_cache FROM snippets;",
        )
        .unwrap();
        let hits = search_fts(&conn, "p1", "needle", "snippets", 10).unwrap();
        assert_eq!(
            hits.iter().map(|hit| hit.id.as_str()).collect::<Vec<_>>(),
            ["visible"]
        );
    }

    #[test]
    fn search_snippets_ignores_unreadable_tag_values_per_row() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO snippets (id, project_id, title, content, tags_cache) VALUES
             ('bad', 'p1', '題', '本文', '[{\"name\":\"\\ud800\"},{\"name\":\"旧名札\"}]'),
             ('good', 'p1', '題', '本文', '[{\"name\":\"旧名札\"}]')",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "CREATE VIRTUAL TABLE snippets_fts USING fts5(title, content, tags_cache, tokenize='trigram');
             INSERT INTO snippets_fts(rowid, title, content, tags_cache)
             SELECT rowid, title, content, tags_cache FROM snippets;",
        ).unwrap();
        let mut ids = search_fts(&conn, "p1", "旧名札", "snippets", 10)
            .unwrap()
            .into_iter()
            .map(|hit| hit.id)
            .collect::<Vec<_>>();
        ids.sort();
        assert_eq!(ids, ["bad", "good"]);
    }

    #[test]
    fn test_list_snippets() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO snippets (id, project_id, title, content) VALUES ('sn1', 'p1', 'Intro', '{}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO snippets (id, project_id, title, content) VALUES ('sn2', 'p1', 'Action', '{}')",
            [],
        )
        .unwrap();
        let snips = list_snippets(&conn, "p1", None, 50).unwrap();
        assert_eq!(snips.len(), 2);
    }

    fn summary_doc(lines: &[&str], source: &str) -> String {
        use serde_json::json;
        let marks = match source {
            "ai" => json!([{"type":"authorship","attrs":{"source":"ai","model":"test-model"}}]),
            "human" => json!([{"type":"authorship","attrs":{"source":"human"}}]),
            _ => json!([]),
        };
        let content: Vec<_> = lines
            .iter()
            .map(|line| {
                json!({"type":"paragraph","content":[{"type":"text","text":line,"marks":marks}]})
            })
            .collect();
        json!({"type":"doc","content":content}).to_string()
    }

    fn summary_entry(conn: &Connection, project: &str, id: &str, summary: &str) {
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, summary) VALUES (?1, ?2, ?3)",
            params![id, project, summary],
        )
        .unwrap();
    }

    fn summary_span(
        conn: &Connection,
        entry: &str,
        source: &str,
        model: &str,
        phase: Option<&str>,
        len: i64,
    ) {
        conn.execute(
            "INSERT OR ABORT INTO authorship_spans
             (id, codex_entry_id, source, model, phase_id, from_pos, to_pos)
             VALUES (?1 || ?3, ?1, ?2, ?3, ?4, 0, ?5)",
            params![entry, source, model, phase, len],
        )
        .unwrap();
    }

    fn plain_summary_entries(conn: &Connection) {
        summary_entry(conn, "p1", "E2", "XYZ");
        summary_entry(conn, "p1", "E3", "PQ");
        summary_span(conn, "E3", "ai", "__lane_summary__", None, 2);
    }

    fn phased_summary_entries(conn: &Connection) {
        summary_entry(conn, "p1", "E1", &summary_doc(&["AB", "C"], "ai"));
        summary_entry(conn, "p1", "E5", &summary_doc(&["WX"], "ai"));
        conn.execute(
            "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'E5'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO codex_entry_phases (id, entry_id, summary_override, context_mode_override)
             VALUES ('P1', 'E1', ?1, NULL), ('P2', 'E1', ?2, 'hidden')",
            params![summary_doc(&["RST"], "ai"), summary_doc(&["UV"], "ai")],
        )
        .unwrap();
    }

    fn marked_summary_with_span(conn: &Connection, project: &str, id: &str) {
        summary_entry(conn, project, id, &summary_doc(&["AB"], "ai"));
        summary_span(conn, id, "ai", "__lane_summary__", None, 5);
    }

    fn assert_ai_report(conn: &Connection, project: &str, chars: i64, spans: i64) {
        let report = get_attribution_report(conn, project, None).unwrap();
        let ai = report.by_source.iter().find(|row| row.source == "ai");
        assert_eq!(
            ai.map(|r| (r.char_count, r.span_count)),
            Some((chars, spans))
        );
        assert_eq!(report.total_char_count, chars);
    }

    #[test]
    fn get_attribution_report_reads_spans_and_summaries_from_one_snapshot() {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};

        let path =
            std::env::temp_dir().join(format!("mcp-attribution-{}.db", uuid::Uuid::new_v4()));
        let seed = make_simple_db();
        plain_summary_entries(&seed);
        seed.backup(
            rusqlite::MAIN_DB,
            &path,
            None::<fn(rusqlite::backup::Progress)>,
        )
        .unwrap();
        let mut reader = open_db(&path).unwrap();
        let writer_path = path.clone();
        // 元の集計が終わり、概要の SELECT を準備する時に別接続で保存する。
        reader
            .authorizer(Some(move |ctx: AuthContext<'_>| {
                if let AuthAction::Read {
                    table_name: "codex_entries",
                    column_name: "summary",
                } = ctx.action
                {
                    let mut writer = Connection::open(&writer_path).unwrap();
                    let tx = writer.transaction().unwrap();
                    tx.execute(
                        "UPDATE codex_entries SET summary = ?1 WHERE id = 'E3'",
                        [summary_doc(&["ABC"], "ai")],
                    )
                    .unwrap();
                    tx.execute(
                        "DELETE FROM authorship_spans WHERE codex_entry_id = 'E3'",
                        [],
                    )
                    .unwrap();
                    tx.commit().unwrap();
                }
                Authorization::Allow
            }))
            .unwrap();
        assert_ai_report(&reader, "p1", 2, 1);
        reader
            .authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
            .unwrap();
        assert_ai_report(&reader, "p1", 3, 1);
        drop(reader);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn get_attribution_report_counts_project_summary_documents_and_spans() {
        let conn = make_simple_db();
        phased_summary_entries(&conn);
        plain_summary_entries(&conn);
        marked_summary_with_span(&conn, "p1", "E4");
        summary_entry(&conn, "p1", "E6", &summary_doc(&["😀"], "ai"));
        summary_entry(&conn, "p2", "E7", &summary_doc(&["ZZZZ"], "ai"));
        assert_ai_report(&conn, "p1", 12, 5);
    }

    #[test]
    fn get_attribution_report_uses_spans_for_plain_summaries() {
        let conn = make_simple_db();
        plain_summary_entries(&conn);
        assert_ai_report(&conn, "p1", 2, 1);
    }

    #[test]
    fn get_attribution_report_prefers_ai_marks_to_summary_spans() {
        let conn = make_simple_db();
        marked_summary_with_span(&conn, "p1", "E4");
        assert_ai_report(&conn, "p1", 2, 1);
    }

    #[test]
    fn get_attribution_report_counts_visible_entry_and_phase_summaries() {
        let conn = make_simple_db();
        phased_summary_entries(&conn);
        assert_ai_report(&conn, "p1", 6, 2);
    }

    #[test]
    fn get_attribution_report_counts_summary_utf16_units() {
        let conn = make_simple_db();
        summary_entry(&conn, "p1", "E6", &summary_doc(&["😀"], "ai"));
        assert_ai_report(&conn, "p1", 2, 1);
    }

    #[test]
    fn get_attribution_report_scopes_summaries_to_project() {
        let conn = make_simple_db();
        summary_entry(&conn, "p2", "E7", &summary_doc(&["ZZZZ"], "ai"));
        let report = get_attribution_report(&conn, "p1", None).unwrap();
        assert_eq!(report.total_char_count, 0);
    }

    #[test]
    fn get_attribution_report_keeps_human_summary_spans() {
        let conn = make_simple_db();
        summary_entry(&conn, "p6", "E8h", &summary_doc(&["HI"], "human"));
        summary_span(&conn, "E8h", "human", "__lane_summary__", None, 3);
        let report = get_attribution_report(&conn, "p6", None).unwrap();
        assert_eq!(report.by_source.len(), 1);
        let row = &report.by_source[0];
        assert_eq!(
            (row.source.as_str(), row.char_count, row.span_count),
            ("human", 3, 1)
        );
    }

    #[test]
    fn get_attribution_report_keeps_ai_summary_spans_only_for_unmarked_documents() {
        let conn = make_simple_db();
        summary_entry(&conn, "p3", "E8", &summary_doc(&["QR"], "unmarked"));
        summary_span(&conn, "E8", "ai", "__lane_summary__", None, 2);
        assert_ai_report(&conn, "p3", 2, 1);
        marked_summary_with_span(&conn, "p3", "E10");
        assert_ai_report(&conn, "p3", 4, 2);
    }

    #[test]
    fn get_attribution_report_omits_ai_for_human_marked_summary() {
        let conn = make_simple_db();
        summary_entry(&conn, "p4", "E9", &summary_doc(&["HI"], "human"));
        summary_span(&conn, "E9", "ai", "__lane_summary__", None, 2);
        let report = get_attribution_report(&conn, "p4", None).unwrap();
        assert!(report.by_source.iter().all(|row| row.source != "ai"));
    }

    #[test]
    fn get_attribution_report_keeps_spans_for_non_document_json_and_plain_text() {
        let conn = make_simple_db();
        for (id, value) in [("G1", "{}"), ("G2", r#""doc""#), ("G3", "{")] {
            summary_entry(&conn, "p5", id, value);
            summary_span(&conn, id, "ai", "__lane_summary__", None, 1);
        }
        assert_ai_report(&conn, "p5", 3, 3);
    }

    #[test]
    fn get_attribution_report_keeps_other_model_and_phase_spans() {
        let conn = make_simple_db();
        summary_entry(&conn, "p7", "E11", &summary_doc(&["AB"], "ai"));
        conn.execute(
            "INSERT INTO codex_entry_phases (id, entry_id) VALUES ('P_x', 'E11')",
            [],
        )
        .unwrap();
        summary_span(&conn, "E11", "ai", "x-model", None, 3);
        summary_span(&conn, "E11", "ai", "__lane_summary__", Some("P_x"), 4);
        assert_ai_report(&conn, "p7", 9, 3);
    }

    #[test]
    fn test_get_attribution_report_empty() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let report = get_attribution_report(&conn, "p1", None).unwrap();
        assert_eq!(report.total_char_count, 0);
        assert!(report.by_source.is_empty());
        assert!(report.by_scene.is_empty());
    }

    #[test]
    fn test_get_attribution_report_with_spans() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "Scene 1", "draft");
        conn.execute(
            "INSERT INTO authorship_spans (id, node_id, from_pos, to_pos, source)
             VALUES ('a1', 's1', 0, 100, 'human')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO authorship_spans (id, node_id, from_pos, to_pos, source)
             VALUES ('a2', 's1', 100, 160, 'ai')",
            [],
        )
        .unwrap();
        let report = get_attribution_report(&conn, "p1", None).unwrap();
        assert_eq!(report.total_char_count, 160);
        assert_eq!(report.by_source.len(), 2);
        // scene-level filter
        let scene_report = get_attribution_report(&conn, "p1", Some("s1")).unwrap();
        assert_eq!(scene_report.total_char_count, 160);
        assert!(scene_report.by_scene.is_empty()); // by_scene is empty when scene_id filter used

        // XPROJ defense: s1 belongs to p1; scoping to another project must
        // return nothing even though the scene_id is valid.
        let cross = get_attribution_report(&conn, "p2", Some("s1")).unwrap();
        assert_eq!(cross.total_char_count, 0);
    }

    #[test]
    fn test_get_project_stats() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "S1", "draft");
        insert_scene(&conn, "s2", "p1", "S2", "outline");
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
             VALUES ('f1', 'p1', 'folder', 'Ch1', 'a0')",
            [],
        )
        .unwrap();
        insert_codex_entry(&conn, "e1", "p1", "Alice", "character");
        let stats = get_project_stats(&conn, "p1").unwrap();
        assert_eq!(stats.scene_count, 2);
        assert_eq!(stats.folder_count, 1);
        assert_eq!(stats.codex_entry_count, 1);
    }

    fn seed_hidden_codex_counts() -> crate::server::GrimodexServer {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "S1", "draft");
        insert_scene(&conn, "s2", "p1", "S2", "draft");
        insert_scene(&conn, "s3", "p1", "S3", "outline");
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('f1', 'p1', 'folder');
             INSERT INTO codex_types (id, project_id, slug, label) VALUES
                ('c', 'p1', 'character', 'Character'),
                ('l', 'p1', 'location', 'Location'),
                ('s', 'p1', 'secret', 'Secret');
             INSERT INTO codex_entries (id, project_id, type, context_mode) VALUES
                ('inherited', 'p1', 'character', 'mentioned'),
                ('visible-phase', 'p1', 'character', 'always'),
                ('no-phase', 'p1', 'location', 'suppress'),
                ('hidden-base', 'p1', 'secret', 'hidden'),
                ('hidden-phase', 'p1', 'character', 'always'),
                ('unknown-phase', 'p1', 'location', 'mentioned'),
                ('unknown-base', 'p1', 'character', 'future-mode');
             INSERT INTO codex_entry_phases (id, entry_id, context_mode_override) VALUES
                ('inherits', 'inherited', NULL),
                ('visible-1', 'visible-phase', 'always'),
                ('visible-2', 'visible-phase', 'mentioned'),
                ('visible-3', 'visible-phase', 'suppress'),
                ('base-override', 'hidden-base', 'always'),
                ('phase-visible', 'hidden-phase', 'always'),
                ('phase-hidden', 'hidden-phase', 'hidden'),
                ('phase-unknown', 'unknown-phase', 'future-mode');
             INSERT INTO codex_tags (id, project_id, name, type_filter) VALUES
                ('shared', 'p1', 'shared', NULL),
                ('location', 'p1', 'location', 'location'),
                ('hidden-only', 'p1', 'hidden-only', 'character'),
                ('all-hidden', 'p1', 'all-hidden', 'character'),
                ('unused', 'p1', 'unused', NULL);
             INSERT INTO codex_entry_tags (entry_id, tag_id)
                SELECT id, 'shared' FROM codex_entries;
             INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES
                ('no-phase', 'location'),
                ('hidden-base', 'hidden-only'),
                ('hidden-base', 'all-hidden'),
                ('unknown-base', 'all-hidden'),
                ('hidden-phase', 'hidden-only'),
                ('unknown-phase', 'hidden-only'),
                ('unknown-base', 'hidden-only');",
        )
        .unwrap();
        crate::server::GrimodexServer::new(
            conn,
            "p1".to_string(),
            false,
            true,
            "test-hidden-counts".to_string(),
            grimodex_core::policy::ParsedAiPolicy::missing().toggles,
        )
    }

    #[tokio::test]
    async fn list_codex_tags_excludes_base_hidden_and_unknown_entries_from_usage_counts() {
        use crate::tools::codex::{list_codex_tags, ListCodexTagsParams};

        let server = seed_hidden_codex_counts();
        for type_filter in [None, Some("char")] {
            let result = list_codex_tags(
                &server,
                ListCodexTagsParams {
                    type_filter: type_filter.map(str::to_string),
                },
            )
            .await
            .unwrap();
            let tags: Vec<CodexTagSummary> =
                serde_json::from_str(&result.content[0].as_text().unwrap().text).unwrap();
            assert!(tags
                .windows(2)
                .all(|w| w[0].usage_count >= w[1].usage_count));
            let mut counts: Vec<_> = tags
                .iter()
                .map(|tag| (tag.name.as_str(), tag.usage_count))
                .collect();
            counts.sort_unstable();
            let mut expected = vec![("hidden-only", 1), ("shared", 4), ("unused", 0)];
            if type_filter.is_none() {
                expected.insert(1, ("location", 1));
            }
            assert_eq!(counts, expected, "type_filter = {type_filter:?}");
        }
        let result = crate::tools::codex::search_codex_by_tags(
            &server,
            crate::tools::codex::SearchCodexByTagsParams {
                tags: vec!["all-hidden".to_string()],
            },
        )
        .await
        .unwrap();
        assert_eq!(result.content[0].as_text().unwrap().text, "[]");
    }

    #[tokio::test]
    async fn get_project_stats_excludes_base_hidden_and_unknown_entries_from_codex_counts() {
        let server = seed_hidden_codex_counts();
        let result = crate::tools::project::get_project_stats(&server)
            .await
            .unwrap();
        let stats: ProjectStats =
            serde_json::from_str(&result.content[0].as_text().unwrap().text).unwrap();
        assert_eq!(stats.scene_count, 3);
        assert_eq!(stats.folder_count, 1);
        assert_eq!(
            stats.status_distribution,
            vec![("draft".to_string(), 2), ("outline".to_string(), 1)]
        );
        assert_eq!(stats.codex_entry_count, 4);
        assert_eq!(
            stats.codex_by_type,
            vec![("Character".to_string(), 3), ("Location".to_string(), 1)]
        );
    }

    // ── Chat executor parity reads ───────────────────────────────────────────

    #[test]
    fn test_list_tree_nodes_text_sort_order() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, status)
             VALUES ('s2', 'p1', 'scene', 'Second', 'b0', 'outline')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, status)
             VALUES ('s1', 'p1', 'scene', 'First', 'a0', 'outline')",
            [],
        )
        .unwrap();
        let nodes = list_tree_nodes(&conn, "p1", &TreeFilter::default()).unwrap();
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].sort_order, "a0");
        assert_eq!(nodes[0].title, "First");
    }

    fn link_tag(conn: &Connection, project_id: &str, entry_id: &str, tag_name: &str) {
        conn.execute(
            "INSERT INTO codex_tags (id, project_id, name) VALUES (?1, ?2, ?3)",
            params![format!("tag-{tag_name}"), project_id, tag_name],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES (?1, ?2)",
            params![entry_id, format!("tag-{tag_name}")],
        )
        .unwrap();
    }

    #[test]
    fn test_get_chapter_summaries_folder_scenes() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
             VALUES ('f1', 'p1', 'folder', 'Chapter 1', 'a0')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, parent_id, node_type, title, synopsis, sort_order)
             VALUES ('s1', 'p1', 'f1', 'scene', 'Scene A', 'Synopsis A', 'a0')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, parent_id, node_type, title, synopsis, sort_order)
             VALUES ('s2', 'p1', 'f1', 'scene', 'Scene B', '', 'a1')",
            [],
        )
        .unwrap();
        let summaries = get_chapter_summaries(&conn, "p1").unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].title, "Chapter 1");
        assert_eq!(summaries[0].scenes.len(), 1);
        assert_eq!(summaries[0].scenes[0].synopsis, "Synopsis A");
    }

    #[test]
    fn test_list_codex_tags_with_type_filter() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_codex_entry(&conn, "e1", "p1", "Hero", "character");
        conn.execute(
            "INSERT INTO codex_tags (id, project_id, name, type_filter) VALUES ('t1', 'p1', 'main', 'character')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO codex_tags (id, project_id, name, type_filter) VALUES ('t2', 'p1', 'geo', 'location')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('e1', 't1')",
            [],
        )
        .unwrap();
        let all = list_codex_tags(&conn, "p1", None).unwrap();
        assert_eq!(all.len(), 2);
        let filtered = list_codex_tags(&conn, "p1", Some("char")).unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "main");
        assert_eq!(filtered[0].usage_count, 1);
    }

    #[test]
    fn test_search_codex_by_tags_or_distinct() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_codex_entry(&conn, "e1", "p1", "Alice", "character");
        link_tag(&conn, "p1", "e1", "magic");
        link_tag(&conn, "p1", "e1", "hero");
        let empty = search_codex_by_tags(&conn, "p1", &[]).unwrap();
        assert!(empty.is_empty());
        let hits = search_codex_by_tags(&conn, "p1", &["magic".into(), "missing".into()]).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].name, "Alice");
    }

    #[test]
    fn test_find_related_entries_skips_content_only_match() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_codex_entry(&conn, "src", "p1", "Dragon", "lore");
        conn.execute(
            "UPDATE codex_entries SET aliases = ? WHERE id = 'src'",
            params![r#"["Wyrm"]"#],
        )
        .unwrap();
        insert_codex_entry(&conn, "hit", "p1", "Wyrm Cult", "lore");
        conn.execute(
            "UPDATE codex_entries SET summary = 'About Wyrm' WHERE id = 'hit'",
            [],
        )
        .unwrap();
        insert_codex_entry(&conn, "miss", "p1", "Unrelated", "lore");
        conn.execute(
            "UPDATE codex_entries SET content = 'secret Wyrm text' WHERE id = 'miss'",
            [],
        )
        .unwrap();
        let related = find_related_entries(&conn, "p1", "src", None).unwrap();
        assert_eq!(related.len(), 1);
        assert_eq!(related[0].id, "hit");
    }

    #[test]
    fn test_get_scene_timeline_neighbors_binary_order() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, synopsis, story_time_order, story_time_label)
             VALUES ('s1', 'p1', 'scene', 'Early', 'E', 'a0', 'Day 1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, synopsis, story_time_order, story_time_label)
             VALUES ('s2', 'p1', 'scene', 'Mid', 'M', 'a1', 'Day 2')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, synopsis, story_time_order, story_time_label)
             VALUES ('s3', 'p1', 'scene', 'Late', 'L', 'b0', 'Day 3')",
            [],
        )
        .unwrap();
        let unset = get_scene_timeline_neighbors(&conn, "p1", "missing").unwrap();
        assert!(unset.previous.is_empty());
        let no_order = conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title)
             VALUES ('s0', 'p1', 'scene', 'No time')",
            [],
        );
        assert!(no_order.is_ok());
        let empty_neighbors = get_scene_timeline_neighbors(&conn, "p1", "s0").unwrap();
        assert!(empty_neighbors.previous.is_empty());
        assert!(empty_neighbors.next.is_empty());
        let mid = get_scene_timeline_neighbors(&conn, "p1", "s2").unwrap();
        assert_eq!(mid.current_scene_story_time_label.as_deref(), Some("Day 2"));
        assert_eq!(mid.previous.len(), 1);
        assert_eq!(mid.previous[0].id, "s1");
        assert_eq!(mid.next.len(), 1);
        assert_eq!(mid.next[0].id, "s3");
    }

    #[test]
    fn test_get_scene_timeline_neighbors_project_scope() {
        // 他プロジェクトの scene_id を渡しても、サーバ project に属さないので空を返す (XPROJ 防御)。
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_project(&conn, "p2", "Other");
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, story_time_order, story_time_label)
             VALUES ('b1', 'p2', 'scene', 'B1', 'a0', 'Day 1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, story_time_order, story_time_label)
             VALUES ('b2', 'p2', 'scene', 'B2', 'a1', 'Day 2')",
            [],
        )
        .unwrap();
        // p1 にスコープして p2 の scene を引いても target が見つからず空。
        let cross = get_scene_timeline_neighbors(&conn, "p1", "b1").unwrap();
        assert!(cross.previous.is_empty());
        assert!(cross.next.is_empty());
        assert_eq!(cross.current_scene_story_time_label, None);
        // p2 にスコープすれば p2 内の近傍だけ返る。
        let in_scope = get_scene_timeline_neighbors(&conn, "p2", "b1").unwrap();
        assert_eq!(in_scope.next.len(), 1);
        assert_eq!(in_scope.next[0].id, "b2");
        assert!(in_scope.previous.is_empty());
    }

    #[test]
    fn test_list_open_foreshadows_includes_secret_and_filters_closed_rows() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_project(&conn, "p2", "Other");
        insert_scene(&conn, "sc1", "p1", "Scene 1", "draft");
        let now = 1_700_000_000_000_i64;
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, intent, secret, load_bearing, created_at, updated_at)
             VALUES ('f-open', 'p1', 'Open', 'hint', 0, 'critical', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, secret, abandoned, created_at, updated_at)
             VALUES ('f-secret', 'p1', 'Secret', 1, 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, secret, abandoned, created_at, updated_at)
             VALUES ('f-done', 'p1', 'Done', 0, 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "UPDATE foreshadows SET payoff_confirmed = 1 WHERE id = 'f-done'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE foreshadows SET load_bearing = 'critical', updated_at = ?1 WHERE id = 'f-done'",
            params![now + 1],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, secret, abandoned, created_at, updated_at)
             VALUES ('f-abandoned', 'p1', 'Abandoned', 0, 1, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, secret, abandoned, created_at, updated_at)
             VALUES ('f-other', 'p2', 'Other project', 0, 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, kind, is_orphan, created_at, updated_at)
             VALUES ('su1', 'f-open', 'sc1', 'designated_existing', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, kind, is_orphan, created_at, updated_at)
             VALUES ('su2', 'f-open', 'sc1', 'designated_existing', 1, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, kind, is_orphan, created_at, updated_at)
             VALUES ('su3', 'f-done', 'sc1', 'designated_existing', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        let open = list_open_foreshadows(&conn, "p1", false).unwrap();
        assert_eq!(open.len(), 2);
        assert_eq!(
            open.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(),
            ["f-open", "f-secret"]
        );
        let ordinary = open.iter().find(|item| item.id == "f-open").unwrap();
        assert_eq!(ordinary.setup_count, 1);
        assert!(open.iter().any(|item| item.id == "f-secret"));
        assert!(!open.iter().any(|item| item.id == "f-done"));
        assert!(!open.iter().any(|item| item.id == "f-abandoned"));
        assert!(!open.iter().any(|item| item.id == "f-other"));
        let open_json = serde_json::to_value(&open).unwrap();
        assert!(open_json
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item.get("settled").is_none()));
        // derivedLabel を出力に載せる (critical / setup=1 / 非weak → "seeded")。
        assert_eq!(ordinary.derived_label, "seeded");

        let all = list_open_foreshadows(&conn, "p1", true).unwrap();
        assert_eq!(
            all.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(),
            ["f-open", "f-secret", "f-done"]
        );
        assert_eq!(all.last().unwrap().settled, Some(true));
        assert_eq!(all.last().unwrap().setup_count, 1);
        assert_eq!(all.last().unwrap().derived_label, "paid");
        assert!(all[..2].iter().all(|item| item.settled.is_none()));
        let all_json = serde_json::to_value(&all).unwrap();
        assert!(all_json.as_array().unwrap()[..2]
            .iter()
            .all(|item| item.get("settled").is_none()));
        assert!(!all.iter().any(|item| item.id == "f-abandoned"));
        assert!(!all.iter().any(|item| item.id == "f-other"));
        assert!(all.iter().any(|item| item.id == "f-secret"));
    }

    #[test]
    fn test_safe_parse_ai_evaluation_port() {
        assert!(!safe_parse_ai_evaluation(None));
        assert!(!safe_parse_ai_evaluation(Some("not json")));
        assert!(!safe_parse_ai_evaluation(Some(r#"{"careful": {}}"#)));
        let valid = r#"{"careful":{"strength":"subtle","reasoning":"a"},"casual":{"strength":"moderate","reasoning":"b"},"skim":{"strength":"overt","reasoning":"c"}}"#;
        assert!(safe_parse_ai_evaluation(Some(valid)));
        let partial = r#"{"careful":{"strength":"subtle","reasoning":"a"},"casual":{"strength":"bad","reasoning":"b"},"skim":{"strength":"overt","reasoning":"c"}}"#;
        assert!(!safe_parse_ai_evaluation(Some(partial)));
    }

    #[test]
    fn test_get_foreshadow_detail_project_scope() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_project(&conn, "p2", "Other");
        insert_scene(&conn, "sc1", "p1", "Payoff Scene", "draft");
        let now = 1_700_000_000_000_i64;
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, intent, notes, payoff_scene_id, secret, created_at, updated_at)
             VALUES ('f1', 'p1', 'Thread', 'goal', 'note', 'sc1', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, secret, created_at, updated_at)
             VALUES ('f2', 'p2', 'Other project', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, kind, strength, attribution, created_at, updated_at)
             VALUES ('su1', 'f1', 'sc1', 'inserted_new', 'moderate', 'human', ?1, ?1)",
            params![now],
        )
        .unwrap();
        assert!(get_foreshadow_detail(&conn, "p1", "f2").unwrap().is_none());
        let detail = get_foreshadow_detail(&conn, "p1", "f1").unwrap().unwrap();
        assert_eq!(detail.title, "Thread");
        assert_eq!(detail.setups.len(), 1);
        assert_eq!(detail.setups[0].scene_title, "Payoff Scene");
        assert_eq!(
            detail.payoff_scene.as_ref().map(|p| p.title.as_str()),
            Some("Payoff Scene")
        );
    }

    /// A foreshadow scoped to p1 whose payoff_scene_id / setup scene_id point at
    /// a tree_node in *another* project (anomalous FK from a manual DB edit or
    /// import bug) must NOT leak that foreign scene's title. The parent row is
    /// gated by project_id, but the secondary tree_nodes reads were not — this
    /// guards the XPROJ scoping of those two follow-up reads.
    #[test]
    fn test_get_foreshadow_detail_cross_project_fk_no_leak() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_project(&conn, "p2", "Other");
        // Foreign scene lives in p2.
        insert_scene(&conn, "foreign", "p2", "Secret Foreign Scene", "draft");
        let now = 1_700_000_000_000_i64;
        // f1 is owned by p1 but its payoff FK points at the p2 scene.
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, intent, notes, payoff_scene_id, secret, created_at, updated_at)
             VALUES ('f1', 'p1', 'Thread', 'goal', 'note', 'foreign', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        // A setup of f1 also references the p2 scene.
        conn.execute(
            "INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, kind, strength, attribution, created_at, updated_at)
             VALUES ('su1', 'f1', 'foreign', 'inserted_new', 'moderate', 'human', ?1, ?1)",
            params![now],
        )
        .unwrap();

        let detail = get_foreshadow_detail(&conn, "p1", "f1").unwrap().unwrap();
        assert_eq!(detail.title, "Thread");
        // The foreign payoff scene title must not leak.
        assert!(
            detail.payoff_scene.is_none(),
            "cross-project payoff scene title leaked: {:?}",
            detail.payoff_scene
        );
        // The setup pointing at the foreign scene must be dropped, not surfaced.
        assert!(
            detail.setups.is_empty(),
            "cross-project setup leaked foreign scene title: {:?}",
            detail.setups
        );
    }

    fn fs_row(conn: &Connection, id: &str) -> Option<(String, i64, i64, i64, Option<String>)> {
        conn.query_row(
            "SELECT title, secret, payoff_confirmed, abandoned, load_bearing
             FROM foreshadows WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .ok()
    }

    /// Create via the tracked writer (grimodex-core) and verify the MCP
    /// read side consumes the row — the raw db.rs writers were removed when
    /// foreshadow writes moved onto the tracked path.
    #[test]
    fn test_tracked_create_visible_when_not_secret() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let res = grimodex_core::writes::foreshadow::tracked_foreshadow_create(
            &conn,
            grimodex_core::writes::foreshadow::TrackedForeshadowCreateInput {
                project_id: "p1",
                session_id: "sess",
                surface: "mcp",
                foreshadow_id: "f1",
                title: "Planted clue",
                intent: Some("sets up the reveal"),
                notes: None,
                load_bearing: Some("critical"),
                secret: false,
                request_id: None,
                request_hash: None,
                event_uid: None,
            },
        )
        .unwrap();
        let (title, secret, payoff, abandoned, lb) = fs_row(&conn, &res.entity_id).unwrap();
        assert_eq!(title, "Planted clue");
        assert_eq!(secret, 0);
        assert_eq!(payoff, 0);
        assert_eq!(abandoned, 0);
        assert_eq!(lb.as_deref(), Some("critical"));
        // Non-secret + unresolved → appears in the open list (coherent round-trip).
        let open = list_open_foreshadows(&conn, "p1", false).unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].id, res.entity_id);
    }

    #[test]
    fn test_tracked_create_secret_is_in_open_list() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        grimodex_core::writes::foreshadow::tracked_foreshadow_create(
            &conn,
            grimodex_core::writes::foreshadow::TrackedForeshadowCreateInput {
                project_id: "p1",
                session_id: "sess",
                surface: "mcp",
                foreshadow_id: "f1",
                title: "Hidden plant",
                intent: None,
                notes: None,
                load_bearing: None,
                secret: true,
                request_id: None,
                request_hash: None,
                event_uid: None,
            },
        )
        .unwrap();
        assert_eq!(fs_row(&conn, "f1").unwrap().1, 1); // secret
        let open = list_open_foreshadows(&conn, "p1", false).unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].id, "f1");
        assert!(get_foreshadow_detail(&conn, "p1", "f1").unwrap().is_some());
    }

    #[test]
    fn test_chronicle_create_accepts_undated_event() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let input = chronicle_create_input("undated", None, None, "none", None, None, "none");
        let created = chronicle_create_event(&conn, input).unwrap();
        let saved = chronicle_date_state(&conn, &created.entity_id);
        assert_eq!(saved.start_time, None);
        assert_eq!(saved.start_granularity, "none");
        assert_eq!(saved.end_time, None);
        assert_eq!(saved.end_granularity, "none");
    }

    #[test]
    fn test_chronicle_create_rejects_invalid_dates_without_side_effects() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");

        let invalid = [
            (
                chronicle_create_input(
                    "negative minute",
                    Some(10),
                    Some(-1),
                    "time",
                    None,
                    None,
                    "none",
                ),
                "minute must be between 0 and 1439",
            ),
            (
                chronicle_create_input(
                    "overflow minute",
                    Some(10),
                    Some(0),
                    "time",
                    Some(11),
                    Some(1440),
                    "time",
                ),
                "minute must be between 0 and 1439",
            ),
            (
                chronicle_create_input(
                    "reversed",
                    Some(10),
                    Some(18 * 60),
                    "time",
                    Some(10),
                    Some(12 * 60),
                    "time",
                ),
                "must not precede start timestamp",
            ),
            (
                chronicle_create_input("hidden day", Some(0), None, "none", None, None, "none"),
                grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                chronicle_create_input("end minute", Some(0), None, "day", None, Some(1), "none"),
                grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                chronicle_create_input("coarse without day", None, None, "day", None, None, "none"),
                grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                chronicle_create_input(
                    "time without minute",
                    Some(10),
                    None,
                    "time",
                    None,
                    None,
                    "none",
                ),
                "time granularity requires both a day and a minute",
            ),
            (
                chronicle_create_input(
                    "end without start",
                    None,
                    None,
                    "none",
                    Some(10),
                    None,
                    "day",
                ),
                grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED,
            ),
        ];

        for (input, expected) in invalid {
            let error = chronicle_create_event(&conn, input).expect_err("invalid date must fail");
            assert!(error.to_string().contains(expected), "{error:#}");
            assert_eq!(table_count(&conn, "events"), 0);
            assert_eq!(table_count(&conn, "undo_journal"), 0);
            assert_eq!(table_count(&conn, "change_events"), 0);
        }
    }

    #[test]
    fn test_chronicle_create_normalizes_non_time_endpoint_components() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let created = chronicle_create_event(
            &conn,
            chronicle_create_input(
                "canonical",
                Some(10),
                Some(18 * 60),
                "day",
                Some(11),
                Some(121),
                "none",
            ),
        )
        .expect("canonical create");

        assert_eq!(
            chronicle_date_state(&conn, &created.entity_id),
            ChronicleDateState {
                start_time: Some(10),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: "day".to_string(),
                end_granularity: "none".to_string(),
                version: 1,
            }
        );
    }

    #[test]
    fn test_chronicle_scene_event_writers_assign_fresh_incarnation_tokens() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "Scene", "draft");
        let scene_ids = ["s1".to_string()];
        let mut input = chronicle_create_input("linked", Some(0), None, "day", None, None, "none");
        input.scene_ids = &scene_ids;
        let created = chronicle_create_event(&conn, input).expect("create linked event");
        let initial_token: String = conn
            .query_row(
                "SELECT incarnation_token FROM scene_events
                 WHERE scene_id = 's1' AND event_id = ?1 AND kind = 'unclassified'",
                params![created.entity_id],
                |row| row.get(0),
            )
            .expect("initial incarnation token");
        assert!(!initial_token.is_empty());

        let unlinked = chronicle_scene_event(&conn, "p1", "sess", "s1", &created.entity_id, false)
            .expect("unlink")
            .expect("association scope exists");
        let unlink_before: String = conn
            .query_row(
                "SELECT before_json FROM undo_journal WHERE id = ?1",
                params![unlinked.undo_journal_id],
                |row| row.get(0),
            )
            .expect("unlink snapshot");
        let unlink_before: serde_json::Value =
            serde_json::from_str(&unlink_before).expect("parse unlink snapshot");
        assert_eq!(
            unlink_before["incarnationToken"].as_str(),
            Some(initial_token.as_str())
        );

        let relinked = chronicle_scene_event(&conn, "p1", "sess", "s1", &created.entity_id, true)
            .expect("relink")
            .expect("association scope exists");
        let replacement_token: String = conn
            .query_row(
                "SELECT incarnation_token FROM scene_events
                 WHERE scene_id = 's1' AND event_id = ?1 AND kind = 'unclassified'",
                params![created.entity_id],
                |row| row.get(0),
            )
            .expect("replacement incarnation token");
        assert!(!replacement_token.is_empty());
        assert_ne!(replacement_token, initial_token);
        let relink_after: String = conn
            .query_row(
                "SELECT after_json FROM undo_journal WHERE id = ?1",
                params![relinked.undo_journal_id],
                |row| row.get(0),
            )
            .expect("relink snapshot");
        let relink_after: serde_json::Value =
            serde_json::from_str(&relink_after).expect("parse relink snapshot");
        assert_eq!(
            relink_after["incarnationToken"].as_str(),
            Some(replacement_token.as_str())
        );
    }

    #[test]
    fn n4a_legacy_mcp_writer_uses_the_project_day_and_preserves_the_lock() {
        let db = grimodex_db::Database::new(std::path::Path::new(":memory:")).unwrap();
        db.migrate().unwrap();
        db.with_conn(|conn| {
            insert_project(conn, "p1", "Novel");
            conn.execute("INSERT INTO events (id, project_id, title, start_time, start_granularity, end_time, end_granularity)
                          VALUES ('dated', 'p1', 'dated', 5, 'day', 12, 'day'),
                                 ('legacy', 'p1', 'before', NULL, 'none', 80, 'day')", [])?;
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, sort_order, chronicle_start_time, chronicle_start_granularity, archived_at)
                 VALUES ('live', 'p1', 'scene', 'live', 'a0', 42, 'day', NULL),
                        ('archived', 'p1', 'scene', 'archived', 'a1', 100, 'day', '2026-01-01')", [],
            )?;
            conn.execute("INSERT INTO narrative_field_authority
                          (project_id, entity_kind, entity_id, field_path, owner_kind, explicit_lock, version, updated_at)
                          VALUES ('p1', 'event', 'legacy', '/precision', 'human', 1, 4, 'locked')", [])?;
            let update = |patch| chronicle_update_event(conn, "p1", "session", "legacy", 0, patch);
            assert_eq!(update(ChroniclePatch { precision: Some("approx"), ..Default::default() })
                .unwrap_err().to_string(), grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED);
            update(ChroniclePatch { title: Some("after"), precision: Some("exact"), ..Default::default() })?
                .expect("updated event");
            let repaired: bool = conn.query_row(
                "SELECT start_time = 43 AND end_time IS NULL AND precision = 'unknown' AND title = 'after'
                   FROM events WHERE id = 'legacy'", [], |r| r.get(0))?;
            assert!(repaired);
            let owners: (i64, i64) = conn.query_row(
                "SELECT sum(owner_kind = 'system'), sum(field_path = '/precision' AND owner_kind = 'human'
                     AND explicit_lock = 1 AND version = 4 AND updated_at = 'locked')
                   FROM narrative_field_authority WHERE entity_id = 'legacy'", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
            assert_eq!(owners, (6, 1));
            Ok(())
        }).unwrap();
    }

    #[test]
    fn test_chronicle_update_date_clears_origin() {
        let db = grimodex_db::Database::new(std::path::Path::new(":memory:")).unwrap();
        db.migrate().unwrap();
        db.with_conn(|conn| {
            insert_project(conn, "p1", "Novel");
            let created = chronicle_create_event(
                conn,
                chronicle_create_input("dated", Some(10), None, "day", None, None, "none"),
            )?;
            conn.execute(
                "UPDATE events SET date_origin = 'app-provisional' WHERE id = ?1",
                params![created.entity_id],
            )?;
            chronicle_update_event(
                conn,
                "p1",
                "sess",
                &created.entity_id,
                1,
                ChroniclePatch {
                    start_time: Some(11),
                    ..ChroniclePatch::default()
                },
            )?;
            let origin: Option<String> = conn.query_row(
                "SELECT date_origin FROM events WHERE id = ?1",
                params![created.entity_id],
                |row| row.get(0),
            )?;
            assert_eq!(origin, None);
            Ok::<_, anyhow::Error>(())
        })
        .unwrap();
    }

    #[test]
    fn chronicle_update_clears_origin_for_changed_granularity_or_precision() -> anyhow::Result<()> {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let created = chronicle_create_event(
            &conn,
            chronicle_create_input("dated", Some(10), None, "day", None, None, "none"),
        )
        .expect("dated event");
        conn.execute(
            "UPDATE events SET date_origin = 'app-provisional' WHERE id = ?1",
            params![created.entity_id],
        )
        .expect("set origin");
        chronicle_update_event(
            &conn,
            "p1",
            "sess",
            &created.entity_id,
            1,
            ChroniclePatch {
                start_granularity: Some("month"),
                ..Default::default()
            },
        )
        .expect("granularity update");
        let origin: Option<String> = conn.query_row(
            "SELECT date_origin FROM events WHERE id = ?1",
            params![created.entity_id],
            |row| row.get(0),
        )?;
        assert_eq!(origin, None);

        conn.execute(
            "UPDATE events SET date_origin = 'app-provisional' WHERE id = ?1",
            params![created.entity_id],
        )?;
        chronicle_update_event(
            &conn,
            "p1",
            "sess",
            &created.entity_id,
            2,
            ChroniclePatch {
                precision: Some("approx"),
                ..Default::default()
            },
        )
        .expect("precision update");
        let origin: Option<String> = conn.query_row(
            "SELECT date_origin FROM events WHERE id = ?1",
            params![created.entity_id],
            |row| row.get(0),
        )?;
        assert_eq!(origin, None);

        conn.execute(
            "UPDATE events SET date_origin = 'app-provisional' WHERE id = ?1",
            params![created.entity_id],
        )?;
        chronicle_update_event(
            &conn,
            "p1",
            "sess",
            &created.entity_id,
            3,
            ChroniclePatch {
                precision: Some("approx"),
                ..Default::default()
            },
        )
        .expect("identical precision update");
        let origin: Option<String> = conn.query_row(
            "SELECT date_origin FROM events WHERE id = ?1",
            params![created.entity_id],
            |row| row.get(0),
        )?;
        assert_eq!(origin.as_deref(), Some("app-provisional"));
        Ok::<_, anyhow::Error>(())
    }

    #[test]
    fn test_chronicle_update_time_to_day_clears_minute() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let created = chronicle_create_event(
            &conn,
            chronicle_create_input("timed", Some(10), Some(18 * 60), "time", None, None, "none"),
        )
        .expect("timed create");

        let updated = chronicle_update_event(
            &conn,
            "p1",
            "sess",
            &created.entity_id,
            1,
            ChroniclePatch {
                start_granularity: Some("day"),
                ..ChroniclePatch::default()
            },
        )
        .expect("time to day")
        .expect("event exists");
        assert_eq!(updated.version, 2);
        assert_eq!(
            chronicle_date_state(&conn, &created.entity_id),
            ChronicleDateState {
                start_time: Some(10),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: "day".to_string(),
                end_granularity: "none".to_string(),
                version: 2,
            }
        );
    }

    #[test]
    fn test_chronicle_update_omitted_granularity_promotes_minute_to_time() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let created = chronicle_create_event(
            &conn,
            chronicle_create_input("coarse", Some(10), None, "day", None, None, "none"),
        )
        .expect("coarse create");

        let updated = chronicle_update_event(
            &conn,
            "p1",
            "sess",
            &created.entity_id,
            1,
            ChroniclePatch {
                start_minute: Some(18 * 60),
                ..ChroniclePatch::default()
            },
        )
        .expect("minute promotion")
        .expect("event exists");
        assert_eq!(updated.version, 2);
        assert_eq!(
            chronicle_date_state(&conn, &created.entity_id),
            ChronicleDateState {
                start_time: Some(10),
                end_time: None,
                start_minute: Some(18 * 60),
                end_minute: None,
                start_granularity: "time".to_string(),
                end_granularity: "none".to_string(),
                version: 2,
            }
        );
    }

    #[test]
    fn test_chronicle_unrelated_update_preserves_legacy_coarse_minute() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let created = chronicle_create_event(
            &conn,
            chronicle_create_input("legacy", Some(10), None, "day", Some(10), None, "day"),
        )
        .expect("coarse create");
        conn.execute(
            "UPDATE events
             SET start_minute = ?1, end_minute = ?2
             WHERE id = ?3",
            params![18 * 60, 12 * 60, created.entity_id],
        )
        .expect("seed legacy minute");

        let updated = chronicle_update_event(
            &conn,
            "p1",
            "sess",
            &created.entity_id,
            1,
            ChroniclePatch {
                title: Some("renamed"),
                ..ChroniclePatch::default()
            },
        )
        .expect("unrelated title update")
        .expect("event exists");
        assert_eq!(updated.version, 2);
        assert_eq!(
            chronicle_date_state(&conn, &created.entity_id),
            ChronicleDateState {
                start_time: Some(10),
                end_time: Some(10),
                start_minute: Some(18 * 60),
                end_minute: Some(12 * 60),
                start_granularity: "day".to_string(),
                end_granularity: "day".to_string(),
                version: 2,
            }
        );
        let title: String = conn
            .query_row(
                "SELECT title FROM events WHERE id = ?1",
                params![created.entity_id],
                |row| row.get(0),
            )
            .expect("event title");
        assert_eq!(title, "renamed");
    }

    #[test]
    fn test_chronicle_update_validates_merged_dates_without_mutation() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let created = chronicle_create_event(
            &conn,
            chronicle_create_input(
                "interval",
                Some(10),
                Some(18 * 60),
                "time",
                Some(10),
                Some(20 * 60),
                "time",
            ),
        )
        .expect("valid interval");
        let before = chronicle_date_state(&conn, &created.entity_id);
        let journals_before = table_count(&conn, "undo_journal");
        let changes_before = table_count(&conn, "change_events");

        let invalid = [
            (
                ChroniclePatch {
                    title: Some("must not persist"),
                    start_minute: Some(-1),
                    end_granularity: Some("none"),
                    ..ChroniclePatch::default()
                },
                "minute must be between 0 and 1439",
            ),
            (
                ChroniclePatch {
                    title: Some("must not persist"),
                    end_minute: Some(1440),
                    ..ChroniclePatch::default()
                },
                "minute must be between 0 and 1439",
            ),
            (
                ChroniclePatch {
                    title: Some("must not persist"),
                    end_minute: Some(12 * 60),
                    ..ChroniclePatch::default()
                },
                "must not precede start timestamp",
            ),
        ];

        for (patch, expected) in invalid {
            let error = chronicle_update_event(&conn, "p1", "sess", &created.entity_id, 1, patch)
                .expect_err("invalid date must fail");
            assert!(error.to_string().contains(expected), "{error:#}");
            assert_eq!(chronicle_date_state(&conn, &created.entity_id), before);
            let title: String = conn
                .query_row(
                    "SELECT title FROM events WHERE id = ?1",
                    params![created.entity_id],
                    |row| row.get(0),
                )
                .expect("event title");
            assert_eq!(title, "interval");
            assert_eq!(table_count(&conn, "undo_journal"), journals_before);
            assert_eq!(table_count(&conn, "change_events"), changes_before);
        }
    }

    #[test]
    fn test_chronicle_update_none_granularity_clears_endpoints_atomically() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        let created = chronicle_create_event(
            &conn,
            chronicle_create_input(
                "interval",
                Some(10),
                Some(18 * 60),
                "time",
                Some(10),
                Some(20 * 60),
                "time",
            ),
        )
        .expect("valid interval");

        let point = chronicle_update_event(
            &conn,
            "p1",
            "sess",
            &created.entity_id,
            1,
            ChroniclePatch {
                // Even contradictory values must not survive the canonical
                // `none` clear signal.
                end_time: Some(99),
                end_minute: Some(99),
                end_granularity: Some("none"),
                ..ChroniclePatch::default()
            },
        )
        .expect("interval to point update")
        .expect("event exists");
        assert_eq!(point.version, 2);
        assert_eq!(
            chronicle_date_state(&conn, &created.entity_id),
            ChronicleDateState {
                start_time: Some(10),
                end_time: None,
                start_minute: Some(18 * 60),
                end_minute: None,
                start_granularity: "time".to_string(),
                end_granularity: "none".to_string(),
                version: 2,
            }
        );

        let error = chronicle_update_event(
            &conn,
            "p1",
            "sess",
            &created.entity_id,
            point.version,
            ChroniclePatch {
                start_time: Some(99),
                start_minute: Some(99),
                start_granularity: Some("none"),
                ..ChroniclePatch::default()
            },
        )
        .expect_err("cannot clear the start date");
        assert_eq!(
            error.to_string(),
            grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED
        );
        assert_eq!(chronicle_date_state(&conn, &created.entity_id).version, 2);
        assert_eq!(table_count(&conn, "undo_journal"), 2);
        assert_eq!(table_count(&conn, "change_events"), 2);
    }

    #[test]
    fn test_list_all_projects_returns_all() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel A");
        insert_project(&conn, "p2", "Novel B");
        let projs = list_all_projects(&conn).unwrap();
        assert_eq!(projs.len(), 2);
        let titles: Vec<&str> = projs.iter().map(|p| p.title.as_str()).collect();
        assert!(titles.contains(&"Novel A"));
        assert!(titles.contains(&"Novel B"));
    }

    #[test]
    fn test_fetch_project_title_some_and_none() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel A");
        assert_eq!(
            fetch_project_title(&conn, "p1").unwrap().as_deref(),
            Some("Novel A")
        );
        assert_eq!(fetch_project_title(&conn, "missing").unwrap(), None);
    }

    // ─── Codex hidden（AI に秘匿）は MCP の読み出しでも返さない ──────────────────
    // 判定は get_writing_context（tools/context.rs の collect_codex_layer）と同じく、
    // codex_entries.context_mode == 'hidden' の base 値。suppress・mentioned・always は
    // 今のまま返す（全部開示、作者が印した hidden だけを守る）。

    const HIDDEN_SUMMARY: &str = "hidden-lore-summary";

    fn seed_codex_with_hidden(conn: &Connection) {
        insert_project(conn, "p1", "Novel");
        insert_codex_entry(conn, "e-visible", "p1", "Alice", "character");
        insert_codex_entry(conn, "e-hidden", "p1", "Bob", "character");
        insert_codex_entry(conn, "e-suppress", "p1", "Carol", "character");
        conn.execute(
            "UPDATE codex_entries SET summary = 'visible-lore-summary' WHERE id = 'e-visible'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE codex_entries SET summary = ?1, context_mode = 'hidden' WHERE id = 'e-hidden'",
            params![summary_doc_from_plain(HIDDEN_SUMMARY)],
        )
        .unwrap();
        conn.execute(
            "UPDATE codex_entries SET summary = 'suppress-lore-summary', context_mode = 'suppress' \
             WHERE id = 'e-suppress'",
            [],
        )
        .unwrap();
    }

    fn seed_codex_fts(conn: &Connection) {
        conn.execute_batch(
            "CREATE VIRTUAL TABLE codex_fts USING fts5(
                 name, aliases, summary, tags_cache, content, entry_id UNINDEXED, tokenize='trigram'
             );
             INSERT INTO codex_fts(name, aliases, summary, tags_cache, content, entry_id)
             SELECT name, aliases, summary, tags_cache, content, id FROM codex_entries;",
        )
        .unwrap();
    }

    fn codex_ids(entries: &[CodexEntrySummary]) -> Vec<&str> {
        entries.iter().map(|e| e.id.as_str()).collect()
    }

    const VISIBLE_CODEX_READ_IDS: [&str; 4] =
        ["hidden-phase", "inherited", "no-phase", "visible-phase"];

    fn seed_hidden_codex_reads() -> crate::server::GrimodexServer {
        let server = seed_hidden_codex_counts();
        {
            let conn = server.conn.lock().unwrap();
            // 各項目を関連検索の起点にした場合にも、共通の別名で候補が見つかるようにする。
            conn.execute(
                "UPDATE codex_entries SET name = 'Lore ' || id, parent_id = 'e-parent',
                    aliases = '[\"Lore\"]', summary = 'Mentions Parent'",
                [],
            )
            .unwrap();
            insert_codex_entry(&conn, "e-parent", "p1", "Parent", "location");
        }
        server
    }

    #[test]
    fn list_codex_entries_excludes_hidden_base_and_unknown_overrides() {
        let server = seed_hidden_codex_reads();
        let conn = server.conn.lock().unwrap();
        let entries = list_codex_entries(&conn, "p1", &CodexFilter::default()).unwrap();
        assert_eq!(
            codex_ids(&entries),
            [
                "hidden-phase",
                "inherited",
                "no-phase",
                "visible-phase",
                "e-parent"
            ]
        );
    }

    #[test]
    fn codex_entry_parent_id_requires_visible_parent() {
        let server = seed_hidden_codex_counts();
        let conn = server.conn.lock().unwrap();
        let cases = [
            ("base-hidden-child", Some("hidden-base"), None),
            (
                "phase-hidden-child",
                Some("hidden-phase"),
                Some("hidden-phase"),
            ),
            ("base-unknown-child", Some("unknown-base"), None),
            ("phase-unknown-child", Some("unknown-phase"), None),
            (
                "visible-parent-child",
                Some("visible-phase"),
                Some("visible-phase"),
            ),
            ("root-entry", None, None),
        ];
        for (id, parent_id, _) in cases {
            insert_codex_entry(&conn, id, "p1", id, "character");
            conn.execute(
                "UPDATE codex_entries SET parent_id = ?1 WHERE id = ?2",
                params![parent_id, id],
            )
            .unwrap();
        }

        let parent = get_codex_entry_full(&conn, "p1", "hidden-phase").unwrap();
        assert_eq!(parent.summary.id, "hidden-phase");
        assert_eq!(codex_ids(&parent.children), ["phase-hidden-child"]);
        assert_eq!(
            parent.children[0].parent_id.as_deref(),
            Some("hidden-phase")
        );

        let listed = list_codex_entries(&conn, "p1", &CodexFilter::default()).unwrap();
        for (id, _, expected_parent_id) in cases {
            let summary = listed.iter().find(|entry| entry.id == id).unwrap();
            let by_id = get_codex_entry_full(&conn, "p1", id).unwrap();
            let matches = find_codex_by_name(&conn, "p1", id).unwrap();
            assert_eq!(codex_ids(&matches), [id]);
            let by_name = get_codex_entry_full(&conn, "p1", &matches[0].id).unwrap();
            assert_eq!(
                (
                    summary.parent_id.as_deref(),
                    by_id.summary.parent_id.as_deref(),
                    by_name.summary.parent_id.as_deref(),
                ),
                (expected_parent_id, expected_parent_id, expected_parent_id),
                "parent_id for {id} in list, detail by id, and detail by name"
            );
        }
    }

    /// `codex_reference` の詳細欄（値は参照先の項目 id）を、`holder` に集める。
    /// 参照先が見える 3 件（hidden Phase を含む）と、見えない 5 件（base hidden・不明な
    /// base／Phase・存在しない・別プロジェクト）、NULL 値、文脈に含めない欄。
    fn seed_codex_reference_details(conn: &Connection) {
        insert_project(conn, "p2", "Other");
        conn.execute_batch(
            "INSERT INTO codex_entries (id, project_id, name, type, context_mode) VALUES
                ('holder', 'p1', 'Holder', 'character', 'always'),
                ('other-project-entry', 'p2', 'Other', 'character', 'always');
             INSERT INTO codex_detail_definitions
                (id, project_id, type_slug, name, field_type, include_in_context, sort_order) VALUES
                ('d-text', 'p1', 'character', 'text', 'text', 1, 0),
                ('d-ok-phase', 'p1', 'character', 'ref-ok-phase', 'codex_reference', 1, 1),
                ('d-ok-inherited', 'p1', 'character', 'ref-ok-inherited', 'codex_reference', 1, 2),
                ('d-hidden-base', 'p1', 'character', 'ref-hb', 'codex_reference', 1, 3),
                ('d-hidden-phase', 'p1', 'character', 'ref-hp', 'codex_reference', 1, 4),
                ('d-unknown-base', 'p1', 'character', 'ref-ub', 'codex_reference', 1, 5),
                ('d-unknown-phase', 'p1', 'character', 'ref-up', 'codex_reference', 1, 6),
                ('d-missing', 'p1', 'character', 'ref-missing', 'codex_reference', 1, 7),
                ('d-other-project', 'p1', 'character', 'ref-other', 'codex_reference', 1, 8),
                ('d-null', 'p1', 'character', 'ref-null', 'codex_reference', 1, 9),
                ('d-excluded', 'p1', 'character', 'ref-excluded', 'codex_reference', 0, 10);
             INSERT INTO codex_detail_values (id, entry_id, definition_id, value) VALUES
                ('v-text', 'holder', 'd-text', 'plain'),
                ('v-ok-phase', 'holder', 'd-ok-phase', 'visible-phase'),
                ('v-ok-inherited', 'holder', 'd-ok-inherited', 'inherited'),
                ('v-hidden-base', 'holder', 'd-hidden-base', 'hidden-base'),
                ('v-hidden-phase', 'holder', 'd-hidden-phase', 'hidden-phase'),
                ('v-unknown-base', 'holder', 'd-unknown-base', 'unknown-base'),
                ('v-unknown-phase', 'holder', 'd-unknown-phase', 'unknown-phase'),
                ('v-missing', 'holder', 'd-missing', 'missing-ref'),
                ('v-other-project', 'holder', 'd-other-project', 'other-project-entry'),
                ('v-null', 'holder', 'd-null', NULL),
                ('v-excluded', 'holder', 'd-excluded', 'visible-phase');",
        )
        .unwrap();
    }

    const CODEX_REFERENCE_LEAK_MARKERS: [&str; 5] = [
        "hidden-base",
        "unknown-base",
        "unknown-phase",
        "missing-ref",
        "other-project-entry",
    ];

    #[test]
    fn codex_reference_details_omit_references_to_entries_that_are_not_visible() {
        let server = seed_hidden_codex_counts();
        let conn = server.conn.lock().unwrap();
        seed_codex_reference_details(&conn);

        let entry = get_codex_entry_full(&conn, "p1", "holder").unwrap();
        let shown: Vec<(&str, Option<&str>)> = entry
            .detail_values
            .iter()
            .map(|v| (v.definition_name.as_str(), v.value.as_deref()))
            .collect();
        assert_eq!(
            shown,
            [
                ("text", Some("plain")),
                ("ref-ok-phase", Some("visible-phase")),
                ("ref-ok-inherited", Some("inherited")),
                ("ref-hp", Some("hidden-phase")),
            ]
        );
        let json = serde_json::to_string(&entry).unwrap();
        for marker in CODEX_REFERENCE_LEAK_MARKERS {
            assert!(!json.contains(marker), "{marker} leaked: {json}");
        }
    }

    #[tokio::test]
    async fn get_codex_entry_tool_omits_references_to_entries_that_are_not_visible() {
        use crate::tools::codex::{get_codex_entry, GetCodexParams};

        let server = seed_hidden_codex_counts();
        seed_codex_reference_details(&server.conn.lock().unwrap());

        for params in [
            GetCodexParams {
                entry_id: Some("holder".to_string()),
                name: None,
            },
            GetCodexParams {
                entry_id: None,
                name: Some("Holder".to_string()),
            },
        ] {
            let result = get_codex_entry(&server, params).await.unwrap();
            let text = &result.content[0].as_text().unwrap().text;
            assert!(text.contains("visible-phase"), "{text}");
            assert!(text.contains("ref-ok-inherited"), "{text}");
            assert!(text.contains("ref-hp"), "{text}");
            for marker in CODEX_REFERENCE_LEAK_MARKERS {
                assert!(!text.contains(marker), "{marker} leaked: {text}");
            }
        }
    }

    #[test]
    fn get_attribution_report_excludes_spans_on_base_hidden_and_unknown_entries() {
        let server = seed_hidden_codex_counts();
        let conn = server.conn.lock().unwrap();
        // Phase だけ hidden の項目は見える。base hidden と不明 override は集計しない。
        let spans = [
            ("inherited", "ai", 10),
            ("visible-phase", "ai", 20),
            ("hidden-base", "human", 30),
            ("hidden-phase", "human", 40),
            ("unknown-base", "human", 50),
            ("unknown-phase", "human", 60),
        ];
        for (i, (entry_id, source, to_pos)) in spans.iter().enumerate() {
            conn.execute(
                "INSERT INTO authorship_spans (id, codex_entry_id, from_pos, to_pos, source)
                 VALUES (?1, ?2, 0, ?3, ?4)",
                params![format!("a{i}"), entry_id, to_pos, source],
            )
            .unwrap();
        }

        let report = get_attribution_report(&conn, "p1", None).unwrap();
        assert_eq!(report.total_char_count, 70);
        assert_eq!(report.by_source.len(), 2);
        assert!(report.by_source.iter().any(|source| {
            source.source == "ai" && source.char_count == 30 && source.span_count == 2
        }));
        assert!(report.by_source.iter().any(|source| {
            source.source == "human" && source.char_count == 40 && source.span_count == 1
        }));
    }

    #[test]
    fn attribution_report_omits_hidden_phase_spans_only_from_global_codex_totals() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s1", "p1", "Scene", "draft");
        insert_codex_entry(&conn, "public", "p1", "Public", "character");
        insert_codex_entry(&conn, "base-hidden", "p1", "Base hidden", "character");
        insert_codex_entry(
            &conn,
            "unknown-override",
            "p1",
            "Unknown override",
            "character",
        );
        conn.execute_batch(
            "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'base-hidden';
             INSERT INTO codex_entry_phases (id, entry_id, context_mode_override) VALUES
                ('phase-hidden', 'public', 'hidden'),
                ('phase-public', 'public', 'always'),
                ('phase-unknown', 'unknown-override', 'future-mode');",
        )
        .unwrap();
        for (id, entry_id, phase_id, to_pos) in [
            ("hidden-phase-span", "public", Some("phase-hidden"), 4),
            ("public-phase-span", "public", Some("phase-public"), 5),
            ("base-span", "public", None, 6),
            ("base-hidden-span", "base-hidden", None, 7),
            ("unknown-override-span", "unknown-override", None, 8),
        ] {
            conn.execute(
                "INSERT INTO authorship_spans (id, codex_entry_id, phase_id, from_pos, to_pos, source)
                 VALUES (?1, ?2, ?3, 0, ?4, 'ai')",
                params![id, entry_id, phase_id, to_pos],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO authorship_spans (id, node_id, phase_id, from_pos, to_pos, source)
             VALUES ('scene-span', 's1', 'phase-hidden', 0, 9, 'ai')",
            [],
        )
        .unwrap();

        let global = get_attribution_report(&conn, "p1", None).unwrap();
        assert_eq!(global.total_char_count, 20);
        assert_eq!(global.by_source.len(), 1);
        assert_eq!(global.by_source[0].char_count, 20);
        assert_eq!(global.by_source[0].span_count, 3);

        let scene = get_attribution_report(&conn, "p1", Some("s1")).unwrap();
        assert_eq!(scene.total_char_count, 9);
        assert_eq!(scene.by_source.len(), 1);
        assert_eq!(scene.by_source[0].char_count, 9);
        assert_eq!(scene.by_source[0].span_count, 1);
    }

    #[test]
    fn id_specified_codex_reads_close_hidden_and_unknown_base_but_stay_base_only() {
        let server = seed_hidden_codex_counts();
        let conn = server.conn.lock().unwrap();
        // base が hidden／不明な値：id 指定でも閉じる（allowlist。不明な値は閉じる）。
        for id in ["hidden-base", "unknown-base"] {
            assert!(codex_entry_is_base_hidden(&conn, "p1", id).unwrap(), "{id}");
            assert!(get_codex_entry_full(&conn, "p1", id).is_err(), "{id}");
        }
        // base が見える項目：Phase だけ hidden／不明でも、id 指定は base だけで判定する
        // （DR-PHC-5。Phase 行は個別に絞る）。
        for id in [
            "inherited",
            "no-phase",
            "visible-phase",
            "hidden-phase",
            "unknown-phase",
        ] {
            assert!(
                !codex_entry_is_base_hidden(&conn, "p1", id).unwrap(),
                "{id}"
            );
            assert!(get_codex_entry_full(&conn, "p1", id).is_ok(), "{id}");
        }
        // 存在しない id は「hidden」ではない（呼び出し側が存在しない id として扱う）。
        assert!(!codex_entry_is_base_hidden(&conn, "p1", "no-such-id").unwrap());
    }

    #[test]
    fn unknown_modes_close_non_id_reads_but_id_reads_stay_base_only() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        for id in [
            "a-base-unknown",
            "b-override-unknown",
            "c-base-hidden",
            "d-mixed-phases",
        ] {
            insert_codex_entry(&conn, id, "p1", &format!("Needle {id}"), "character");
        }
        conn.execute_batch(
            "UPDATE codex_entries SET context_mode = 'future-mode' WHERE id = 'a-base-unknown';
             UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'c-base-hidden';
             INSERT INTO codex_entry_phases (id, entry_id, context_mode_override) VALUES
                ('b-unknown', 'b-override-unknown', 'future-mode'),
                ('c-public', 'c-base-hidden', 'always'),
                ('d-hidden', 'd-mixed-phases', 'hidden'),
                ('d-null', 'd-mixed-phases', NULL),
                ('d-unknown', 'd-mixed-phases', 'future-mode');",
        )
        .unwrap();

        assert!(list_codex_entries(&conn, "p1", &CodexFilter::default())
            .unwrap()
            .is_empty());
        assert!(find_codex_by_name(&conn, "p1", "Needle")
            .unwrap()
            .is_empty());
        seed_codex_fts(&conn);
        assert!(search_fts(&conn, "p1", "Needle", "codex", 20)
            .unwrap()
            .is_empty());
        assert!(get_codex_entry_full(&conn, "p1", "a-base-unknown").is_err());
        assert!(get_codex_entry_full(&conn, "p1", "c-base-hidden").is_err());

        // ID 指定は DR-PHC-5 のとおり base だけを判定し、Phase 行は個別に絞る。
        assert!(get_codex_entry_full(&conn, "p1", "b-override-unknown").is_ok());
        assert_eq!(
            get_codex_entry_full(&conn, "p1", "d-mixed-phases")
                .unwrap()
                .phases
                .iter()
                .map(|phase| phase.id.as_str())
                .collect::<Vec<_>>(),
            ["d-null"]
        );
    }

    #[test]
    fn codex_children_exclude_hidden_base_and_unknown_overrides() {
        let server = seed_hidden_codex_reads();
        let conn = server.conn.lock().unwrap();
        let parent = get_codex_entry_full(&conn, "p1", "e-parent").unwrap();
        assert_eq!(codex_ids(&parent.children), VISIBLE_CODEX_READ_IDS);
    }

    #[test]
    fn find_codex_by_name_excludes_hidden_base_and_unknown_overrides() {
        let server = seed_hidden_codex_reads();
        let conn = server.conn.lock().unwrap();
        let entries = find_codex_by_name(&conn, "p1", "ore").unwrap();
        assert_eq!(codex_ids(&entries), VISIBLE_CODEX_READ_IDS);
    }

    #[test]
    fn search_codex_like_excludes_hidden_base_and_unknown_overrides() {
        let server = seed_hidden_codex_reads();
        let conn = server.conn.lock().unwrap();
        let hits = search_fts(&conn, "p1", "Lo", "codex", 20).unwrap();
        let mut ids: Vec<_> = hits.iter().map(|hit| hit.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, VISIBLE_CODEX_READ_IDS);
    }

    #[test]
    fn search_codex_fts_excludes_hidden_base_and_unknown_overrides() {
        let server = seed_hidden_codex_reads();
        let conn = server.conn.lock().unwrap();
        seed_codex_fts(&conn);
        let hits = search_fts(&conn, "p1", "Lore", "codex", 20).unwrap();
        let mut ids: Vec<_> = hits.iter().map(|hit| hit.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, VISIBLE_CODEX_READ_IDS);
    }

    fn assert_mcp_codex_tie_order(tokenizer: &str, query: &str) {
        use grimodex_db::codex_fts::flush_codex_fts_dirty;

        let conn = make_simple_db();
        insert_project(&conn, "p1", "Synthetic");
        // MCP always queries codex_fts; vary its tokenizer only in this fixture.
        conn.execute_batch(
            &grimodex_core::workspace_schema::CODEX_FTS_V55_DDL
                .replace("tokenize='trigram'", &format!("tokenize='{tokenizer}'")),
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO codex_entries(rowid, id, project_id, type, name) VALUES
                (42, 'z', 'p1', 'character', 'synthetic studies'),
                (84, 'a', 'p1', 'character', 'synthetic studies'),
                (126, 'm', 'p1', 'character', 'synthetic studies');",
        )
        .unwrap();
        let hits = || {
            let tied: bool = conn
                .query_row(
                    "SELECT count(*) = 3 AND min(rank) = max(rank) FROM codex_fts WHERE codex_fts MATCH ?1",
                    [query],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(tied, "{tokenizer}: fixture must have three equal scores");
            (1..=3)
                .map(|limit| {
                    search_fts(&conn, "p1", query, "codex", limit)
                        .unwrap()
                        .into_iter()
                        .map(|hit| hit.id)
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(flush_codex_fts_dirty(&conn).unwrap(), 3);
        let before = hits();
        assert_eq!(before, [vec!["z"], vec!["z", "a"], vec!["z", "a", "m"]]);
        conn.execute(
            "UPDATE codex_entries SET name = 'Synthetic studies' WHERE id = 'z'",
            [],
        )
        .unwrap();
        assert_eq!(flush_codex_fts_dirty(&conn).unwrap(), 1);
        assert_eq!(
            hits(),
            before,
            "{tokenizer}: after reindexing the first entry"
        );
    }

    #[test]
    fn mcp_codex_rank_ties_trigram() {
        assert_mcp_codex_tie_order("trigram", "studies");
    }

    #[test]
    fn codex_search_notice_only_when_candidates_remain_past_the_scan_cap() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Synthetic");
        conn.execute_batch(
            "INSERT INTO codex_entries(rowid, id, project_id, type, name) VALUES
                (42, 'a', 'p1', 'character', 'synthetic studies'),
                (84, 'b', 'p1', 'character', 'synthetic studies'),
                (126, 'c', 'p1', 'character', 'synthetic studies');",
        )
        .unwrap();
        grimodex_db::fts::register_summary_plain(&conn).unwrap();
        let run = |cap| search_codex_hits(&conn, "p1", "studies", "", true, 10, cap).unwrap();
        let (hits, notice) = run(2);
        assert_eq!(hits.len(), 2);
        let notice = notice.expect("a candidate remains past the cap");
        assert!(notice.contains("reading 2 codex entries"), "{notice}");
        assert!(notice.contains("returned 2 codex match(es)"), "{notice}");
        let (hits, notice) = run(3);
        assert_eq!(hits.len(), 3);
        assert!(notice.is_none(), "ending exactly at the cap is complete");
        let (hits, notice) = run(10);
        assert_eq!(hits.len(), 3);
        assert!(notice.is_none());
    }

    #[test]
    fn codex_search_notice_follows_the_same_rule_on_the_index_path() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Synthetic");
        conn.execute_batch(
            "INSERT INTO codex_entries(rowid, id, project_id, type, name) VALUES
                (42, 'a', 'p1', 'character', 'synthetic studies'),
                (84, 'b', 'p1', 'character', 'synthetic studies'),
                (126, 'c', 'p1', 'character', 'synthetic studies');
             CREATE VIRTUAL TABLE codex_fts USING fts5(
                 name, aliases, summary, tags_cache, content, entry_id UNINDEXED, tokenize='trigram'
             );
             INSERT INTO codex_fts(name, aliases, summary, tags_cache, content, entry_id)
             SELECT name, aliases, summary, tags_cache, content, id FROM codex_entries;",
        )
        .unwrap();
        grimodex_db::fts::register_summary_plain(&conn).unwrap();
        let run = |cap| {
            search_codex_hits(
                &conn,
                "p1",
                "studies",
                &to_fts_match("studies"),
                false,
                10,
                cap,
            )
            .unwrap()
        };
        let (hits, notice) = run(2);
        assert_eq!(hits.len(), 2);
        let notice = notice.expect("a candidate remains past the cap");
        assert!(notice.contains("reading 2 codex entries"), "{notice}");
        assert!(notice.contains("returned 2 codex match(es)"), "{notice}");
        let (hits, notice) = run(3);
        assert_eq!(hits.len(), 3);
        assert!(notice.is_none(), "ending exactly at the cap is complete");
    }

    #[test]
    fn codex_search_sends_no_notice_when_the_limit_is_met_first() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Synthetic");
        conn.execute_batch(
            "INSERT INTO codex_entries(rowid, id, project_id, type, name) VALUES
                (42, 'a', 'p1', 'character', 'synthetic studies'),
                (84, 'b', 'p1', 'character', 'synthetic studies'),
                (126, 'c', 'p1', 'character', 'synthetic studies');",
        )
        .unwrap();
        grimodex_db::fts::register_summary_plain(&conn).unwrap();
        let (hits, notice) = search_fts_scan(&conn, "p1", "studies", "codex", 2, 2).unwrap();
        assert_eq!(hits.len(), 2);
        assert!(notice.is_none(), "the limit was met before the cap");
        let (hits, notice) = search_fts_scan(&conn, "p1", "studies", "codex", 10, 2).unwrap();
        assert_eq!(hits.len(), 2);
        assert!(notice.unwrap().contains("returned 2 codex match(es)"));
    }

    /// 製品にある名前の索引。簡易の表には無いので、読む順と計画を見る試験で足す。
    const CODEX_NAME_INDEX: &str =
        "CREATE INDEX idx_codex_name ON codex_entries(project_id, name);";

    #[test]
    fn codex_short_word_search_examines_fields_once_and_only_where_needed() {
        use std::sync::atomic::{AtomicI64, Ordering};

        let conn = make_simple_db();
        insert_project(&conn, "p1", "Synthetic");
        conn.execute_batch(CODEX_NAME_INDEX).unwrap();
        let body = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"AI"}]}]}"#;
        for n in 1..=450 {
            conn.execute(
                "INSERT INTO codex_entries(rowid, id, project_id, name, content) VALUES(?1, ?2, 'p1', ?2, ?3)",
                params![n, format!("e{:03}", 450 - n), body],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO codex_entries(id, project_id, name, summary) VALUES('miss', 'p1', 'x', 'miss')",
            [],
        )
        .unwrap();
        // 名前などを調べた回数を、概要の平文化の呼び出しで数える：[本文で当たる項目, 当たらない項目]。
        let calls = std::sync::Arc::new([AtomicI64::new(0), AtomicI64::new(0)]);
        let counter = calls.clone();
        conn.create_scalar_function(
            "grimodex_summary_plain",
            1,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8,
            move |ctx| {
                let miss = ctx.get::<Option<String>>(0)?.is_some();
                counter[usize::from(miss)].fetch_add(1, Ordering::Relaxed);
                Ok(String::new())
            },
        )
        .unwrap();
        let search = |limit| {
            let (hits, _) = search_codex_hits(&conn, "p1", "AI", "", true, limit, 1_000).unwrap();
            let [hit, miss] = [0, 1].map(|n| calls[n].swap(0, Ordering::Relaxed));
            (hits.len(), hit, miss)
        };
        // 足りた所で止まる：本文で当たる項目は、読んだ 1 件だけを調べる。
        assert_eq!(search(1), (1, 1, 1));
        // 候補が多くても、当たらない項目を調べ直さない。
        assert_eq!(search(i64::MAX), (450, 450, 1));
    }

    #[test]
    fn codex_search_returns_every_id_in_order_up_to_the_cap() {
        let boundaries = [200, 201, 5_000, 5_001];
        for (use_like, query) in [(true, "AI"), (false, "studies")] {
            for candidates in boundaries {
                let conn = make_simple_db();
                insert_project(&conn, "p1", "Synthetic");
                insert_project(&conn, "p2", "Other");
                grimodex_db::fts::register_summary_plain(&conn).unwrap();
                let tx = conn.unchecked_transaction().unwrap();
                tx.execute_batch(CODEX_NAME_INDEX).unwrap();
                let mut expected = Vec::new();
                let add = |rowid: i64, project: &str, name: &str, content: &str, mode: &str| {
                    // id と名前の文字順は rowid の逆にし、並びの取り違えを見分ける。
                    let id = format!("{:06}", 100_000 - rowid);
                    let name = format!("{name} {id}");
                    tx.prepare_cached(
                        "INSERT INTO codex_entries(rowid, id, project_id, name, content, context_mode)
                         VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                    )
                    .unwrap()
                    .execute(params![rowid, id, project, name, content, mode])
                    .unwrap();
                    id
                };
                for n in 1..=candidates {
                    let rowid = n * 10;
                    // 候補にならない項目（非表示、別の作品）を、件数の境目に挟む。
                    if boundaries.contains(&n) {
                        add(rowid - 2, "p1", "AI studies", "{}", "hidden");
                        add(rowid - 1, "p2", "AI studies", "{}", "mentioned");
                    }
                    // 短い語では、境目の候補が保存の形式の語だけで当たり、本文の判定で外れる。
                    if use_like && n == 200 {
                        let structure_only = r#"{"type":"doc","AI":1,"content":[]}"#;
                        add(rowid, "p1", "x", structure_only, "mentioned");
                        continue;
                    }
                    let id = add(rowid, "p1", "AI studies", "{}", "mentioned");
                    if n <= 5_000 {
                        expected.push(id);
                    }
                }
                // 最後の候補の後ろに、当たらない項目を置く。これだけでは「続きがある」にならない。
                add((candidates + 1) * 10, "p1", "unrelated", "{}", "mentioned");
                tx.commit().unwrap();
                conn.execute_batch(
                    "CREATE VIRTUAL TABLE codex_fts USING fts5(
                         name, aliases, summary, tags_cache, content, entry_id UNINDEXED, tokenize='trigram'
                     );
                     INSERT INTO codex_fts(name, aliases, summary, tags_cache, content, entry_id)
                     SELECT name, aliases, summary, tags_cache, content, id FROM codex_entries ORDER BY rowid;",
                )
                .unwrap();
                let match_expr = to_fts_match(query);
                let (hits, notice) = search_codex_hits(
                    &conn,
                    "p1",
                    query,
                    &match_expr,
                    use_like,
                    i64::MAX,
                    CODEX_SEARCH_SCAN_CAP,
                )
                .unwrap();
                let ids: Vec<String> = hits.into_iter().map(|hit| hit.id).collect();
                assert!(
                    ids == expected,
                    "{query}, {candidates} candidates: {} ids",
                    ids.len()
                );
                assert_eq!(
                    notice.is_some(),
                    candidates > 5_000,
                    "{query}, {candidates}"
                );
                if let Some(notice) = notice {
                    let counts =
                        format!("reading 5000 codex entries and returned {}", expected.len());
                    assert!(notice.contains(&counts), "{notice}");
                }
            }
        }
    }

    #[test]
    fn codex_index_search_orders_by_rank_before_rowid() {
        let conn = make_simple_db();
        conn.execute_batch(grimodex_core::workspace_schema::CODEX_FTS_V55_DDL)
            .unwrap();
        insert_project(&conn, "p1", "Synthetic");
        grimodex_db::fts::register_summary_plain(&conn).unwrap();
        let long_name = format!("studies {}", "unrelated words ".repeat(50));
        insert_codex_entry(&conn, "weak", "p1", &long_name, "character");
        insert_codex_entry(&conn, "strong", "p1", "studies", "character");
        grimodex_db::codex_fts::flush_codex_fts_dirty(&conn).unwrap();
        let hits = search_fts(&conn, "p1", "studies", "codex", 10).unwrap();
        let ids: Vec<&str> = hits.iter().map(|hit| hit.id.as_str()).collect();
        assert_eq!(ids, ["strong", "weak"]);
    }

    #[test]
    fn codex_search_reads_order_and_bodies_from_one_snapshot() {
        assert_codex_search_reads_one_snapshot("studies");
        assert_codex_search_reads_one_snapshot("AI");
    }

    fn assert_codex_search_reads_one_snapshot(query: &str) {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};

        let path = std::env::temp_dir().join(format!("mcp-codex-{}.db", uuid::Uuid::new_v4()));
        let seed = make_simple_db();
        seed.execute_batch(grimodex_core::workspace_schema::CODEX_FTS_V55_DDL)
            .unwrap();
        insert_project(&seed, "p1", "Synthetic");
        insert_codex_entry(&seed, "a", "p1", "AI studies", "character");
        insert_codex_entry(&seed, "b", "p1", "AI studies", "character");
        grimodex_db::codex_fts::flush_codex_fts_dirty(&seed).unwrap();
        seed.backup(
            rusqlite::MAIN_DB,
            &path,
            None::<fn(rusqlite::backup::Progress)>,
        )
        .unwrap();
        let mut reader = open_db(&path).unwrap();
        grimodex_db::fts::register_summary_plain(&reader).unwrap();
        let titles = |conn: &Connection| -> Vec<(String, String)> {
            search_fts(conn, "p1", query, "codex", 10)
                .unwrap()
                .into_iter()
                .map(|hit| (hit.id, hit.title))
                .collect()
        };
        let before = titles(&reader);
        assert_eq!(before.len(), 2);

        // 呼び手が取引の中にいても読め、その取引を閉じない。
        let tx = reader.unchecked_transaction().unwrap();
        assert_eq!(titles(&tx), before);
        assert!(!tx.is_autocommit());
        tx.commit().unwrap();

        // 読む順を取り終え、項目を読む SELECT（tags_cache を読む唯一の文）を準備する時に、別の接続が書き込む。
        let writer_path = path.clone();
        reader
            .authorizer(Some(move |ctx: AuthContext<'_>| {
                if let AuthAction::Read {
                    table_name: "codex_entries",
                    column_name: "tags_cache",
                } = ctx.action
                {
                    Connection::open(&writer_path)
                        .unwrap()
                        .execute_batch(
                            "BEGIN;
                             UPDATE codex_entries SET name = 'after' WHERE id = 'a';
                             DELETE FROM codex_entries WHERE id = 'b';
                             COMMIT;",
                        )
                        .unwrap();
                }
                Authorization::Allow
            }))
            .unwrap();
        let during = titles(&reader);
        reader
            .authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
            .unwrap();
        let after = titles(&reader);
        drop(reader);
        std::fs::remove_file(path).unwrap();

        assert_eq!(during, before, "{query}");
        assert!(after.is_empty(), "the concurrent write must have landed");
    }

    #[test]
    fn mcp_codex_rank_ties_porter() {
        // 本文の当て直しは部分一致で行う。語幹だけで当たる語は外れるので、同じ語を使う。
        assert_mcp_codex_tie_order("porter unicode61", "studies");
    }

    #[test]
    fn search_codex_pending_reads_current_plain_text_without_writing() {
        let conn = make_simple_db();
        conn.execute_batch(grimodex_core::workspace_schema::CODEX_FTS_V55_DDL)
            .unwrap();
        insert_project(&conn, "p1", "Synthetic");
        insert_codex_entry(&conn, "e1", "p1", "Entry", "character");
        conn.execute("UPDATE codex_entries SET summary = 'oldneedle'", [])
            .unwrap();
        grimodex_db::codex_fts::flush_codex_fts_dirty(&conn).unwrap();
        assert_eq!(
            search_fts(&conn, "p1", "oldneedle", "codex", 20)
                .unwrap()
                .len(),
            1
        );

        conn.execute(
            "UPDATE codex_entries SET summary = ?1",
            [r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"new"},{"type":"text","text":"needle"}]}]}"#],
        )
        .unwrap();
        let assert_fresh = |reader: &Connection| {
            let hits = search_fts(reader, "p1", "newneedle", "codex", 20).unwrap();
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].id, "e1");
            assert_eq!(hits[0].excerpt, "newneedle");
            assert!(search_fts(reader, "p1", "oldneedle", "codex", 20)
                .unwrap()
                .is_empty());
        };
        assert_fresh(&conn);
        assert_eq!(table_count(&conn, "codex_fts_dirty"), 1);
        let indexed: String = conn
            .query_row("SELECT summary FROM codex_fts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(indexed, "oldneedle");
        assert_eq!(table_count(&conn, "codex_fts_en"), 0);

        let path = std::env::temp_dir().join(format!("mcp-codex-{}.db", uuid::Uuid::new_v4()));
        conn.backup(
            rusqlite::MAIN_DB,
            &path,
            None::<fn(rusqlite::backup::Progress)>,
        )
        .unwrap();
        let reader =
            Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert!(reader.is_readonly(rusqlite::MAIN_DB).unwrap());
        assert_fresh(&reader);
        drop(reader);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn search_codex_without_dirty_table_uses_plain_text() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Synthetic");
        insert_codex_entry(&conn, "e1", "p1", "Legacyneedle", "character");
        let hits = search_fts(&conn, "p1", "legacyneedle", "codex", 20).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "e1");
    }

    #[test]
    fn search_codex_after_slim_restore_with_failed_rebuild() {
        use grimodex_db::open::{open_workspace_sync, OpenDeps};
        use grimodex_db::{
            with_db_state, GlobalSettingsPath, WorkspaceLifecycleCompatibilityView, WorkspaceState,
        };
        use std::sync::Mutex;

        let dir = std::env::temp_dir().join(format!("mcp-slim-{}", uuid::Uuid::new_v4()));
        let workspace = dir.join("ws");
        let state = WorkspaceState {
            inner: Mutex::new(None),
            safe_mode: Default::default(),
            switching: WorkspaceLifecycleCompatibilityView::new(false),
            open_lock: Mutex::new(Default::default()),
        };
        let settings = GlobalSettingsPath {
            path: dir.join("settings.json"),
            write_lock: Mutex::new(()),
        };
        open_workspace_sync(
            &state,
            &mut OpenDeps {
                gs_path: &settings,
                on_swapped: &mut || {},
            },
            workspace.to_str().unwrap(),
        )
        .unwrap();
        let backup_name = "grimodex-20200101-000000.db.gz";
        std::fs::create_dir_all(workspace.join("backups")).unwrap();
        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                conn.execute("UPDATE projects SET language = 'en' WHERE id = 'default-project'", [])?;
                conn.execute(
                    "INSERT INTO codex_entries(id, project_id, type, name, summary, created_at, updated_at)
                     VALUES ('c1', 'default-project', 'character', 'Synthetic', ?1, datetime('now'), datetime('now'))",
                    [r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"restore"},{"type":"text","text":"needle"}]}]}"#],
                )?;
                grimodex_db::codex_fts::flush_codex_fts_dirty(conn)?;
                assert_eq!(table_count(conn, "codex_fts_dirty"), 0);
                // Fail both the staged rebuild and the desktop retry at the end of
                // their transaction, after the two indexes would have been filled.
                conn.execute_batch(
                    "CREATE TRIGGER fixture_fail_fts_refresh BEFORE DELETE ON codex_fts_dirty
                     BEGIN SELECT RAISE(ABORT, 'fixture FTS rebuild failure'); END;",
                )?;
                Ok(())
            })?;
            db.backup_to(&workspace.join("backups").join(backup_name))
        }).unwrap();
        grimodex_db::backup_restore::restore_backup_core(&state, backup_name, || {})
            .expect("failed FTS rebuild is non-fatal");

        let conn = Connection::open_with_flags(
            workspace.join("grimodex.db"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let assert_unindexed = || {
            assert_eq!(table_count(&conn, "codex_fts"), 0);
            assert_eq!(table_count(&conn, "codex_fts_en"), 0);
            assert_eq!(table_count(&conn, "codex_fts_dirty"), 1);
        };
        assert_unindexed();
        let hits = search_fts(&conn, "default-project", "restoreneedle", "codex", 20).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "c1");
        assert_eq!(hits[0].excerpt, "restoreneedle");
        assert_unindexed();

        with_db_state(&state, |db| {
            let hits = db.search_fts("default-project", "restoreneedle", "codex", 20)?;
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0]["id"], "c1");
            assert_eq!(hits[0]["excerpt"], "restoreneedle");
            Ok(())
        })
        .unwrap();
        assert_unindexed();
        with_db_state(&state, |db| {
            db.with_conn(|conn| {
                conn.execute_batch("DROP TRIGGER fixture_fail_fts_refresh")?;
                Ok(())
            })?;
            assert_eq!(
                db.search_fts("default-project", "restoreneedle", "codex", 20)?
                    .len(),
                1
            );
            Ok(())
        })
        .unwrap();
        assert_eq!(table_count(&conn, "codex_fts"), 1);
        assert_eq!(table_count(&conn, "codex_fts_en"), 1);
        assert_eq!(table_count(&conn, "codex_fts_dirty"), 0);
        drop(conn);
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn search_codex_by_tags_excludes_hidden_base_and_unknown_overrides() {
        let server = seed_hidden_codex_reads();
        let conn = server.conn.lock().unwrap();
        let hits = search_codex_by_tags(&conn, "p1", &["shared".into()]).unwrap();
        let mut ids: Vec<_> = hits.iter().map(|hit| hit.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, VISIBLE_CODEX_READ_IDS);
    }

    #[test]
    fn related_codex_candidates_exclude_hidden_base_and_unknown_overrides() {
        let server = seed_hidden_codex_reads();
        let conn = server.conn.lock().unwrap();
        let related = find_related_entries(&conn, "p1", "e-parent", None).unwrap();
        let mut ids: Vec<_> = related.iter().map(|entry| entry.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, VISIBLE_CODEX_READ_IDS);
    }

    #[test]
    fn related_codex_returns_nothing_for_hidden_base_or_unknown_modes() {
        let server = seed_hidden_codex_reads();
        let conn = server.conn.lock().unwrap();
        for id in ["hidden-base", "unknown-phase", "unknown-base"] {
            let related = find_related_entries(&conn, "p1", id, None).unwrap();
            assert!(related.is_empty(), "{id}: {related:?}");
        }
    }

    #[test]
    fn hidden_codex_is_not_listed() {
        let conn = make_simple_db();
        seed_codex_with_hidden(&conn);
        let entries = list_codex_entries(&conn, "p1", &CodexFilter::default()).unwrap();
        assert_eq!(codex_ids(&entries), vec!["e-visible", "e-suppress"]);
    }

    #[test]
    fn hidden_codex_is_not_listed_with_type_and_tag_filter() {
        let conn = make_simple_db();
        seed_codex_with_hidden(&conn);
        link_tag(&conn, "p1", "e-visible", "magic");
        conn.execute(
            "INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('e-hidden', 'tag-magic')",
            [],
        )
        .unwrap();
        let entries = list_codex_entries(
            &conn,
            "p1",
            &CodexFilter {
                type_slug: Some("character".to_string()),
                tag: Some("magic".to_string()),
            },
        )
        .unwrap();
        assert_eq!(codex_ids(&entries), vec!["e-visible"]);
    }

    #[test]
    fn hidden_codex_is_not_found_by_name() {
        let conn = make_simple_db();
        seed_codex_with_hidden(&conn);
        assert!(find_codex_by_name(&conn, "p1", "Bob").unwrap().is_empty());
        assert_eq!(find_codex_by_name(&conn, "p1", "Carol").unwrap().len(), 1);
    }

    #[test]
    fn hidden_codex_get_by_id_is_indistinguishable_from_missing() {
        let conn = make_simple_db();
        seed_codex_with_hidden(&conn);
        let hidden = get_codex_entry_full(&conn, "p1", "e-hidden").unwrap_err();
        let missing = get_codex_entry_full(&conn, "p1", "e-none").unwrap_err();
        assert_eq!(
            format!("{hidden:#}").replace("e-hidden", "ID"),
            format!("{missing:#}").replace("e-none", "ID"),
        );
        assert!(!format!("{hidden:#}").contains(HIDDEN_SUMMARY));
        assert!(get_codex_entry_full(&conn, "p1", "e-suppress").is_ok());
    }

    #[test]
    fn hidden_codex_children_are_not_returned() {
        let conn = make_simple_db();
        seed_codex_with_hidden(&conn);
        insert_codex_entry(&conn, "e-parent", "p1", "Parent", "lore");
        conn.execute(
            "UPDATE codex_entries SET parent_id = 'e-parent' \
             WHERE id IN ('e-visible', 'e-hidden', 'e-suppress')",
            [],
        )
        .unwrap();
        let full = get_codex_entry_full(&conn, "p1", "e-parent").unwrap();
        assert_eq!(codex_ids(&full.children), vec!["e-visible", "e-suppress"]);
    }

    #[test]
    fn hidden_codex_is_not_found_by_tags() {
        let conn = make_simple_db();
        seed_codex_with_hidden(&conn);
        link_tag(&conn, "p1", "e-visible", "magic");
        conn.execute(
            "INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('e-hidden', 'tag-magic')",
            [],
        )
        .unwrap();
        let hits = search_codex_by_tags(&conn, "p1", &["magic".into()]).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "e-visible");
    }

    #[test]
    fn hidden_codex_is_not_found_by_search_like() {
        let conn = make_simple_db();
        seed_codex_with_hidden(&conn);
        // 3 文字未満の語は LIKE 経路。
        let hits = search_fts(&conn, "p1", "lo", "codex", 20).unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.id.as_str()).collect();
        assert!(ids.contains(&"e-visible"), "{ids:?}");
        assert!(ids.contains(&"e-suppress"), "{ids:?}");
        assert!(!ids.contains(&"e-hidden"), "{ids:?}");
        let by_name = search_fts(&conn, "p1", "Bo", "all", 20).unwrap();
        assert!(by_name.iter().all(|h| h.id != "e-hidden"));
    }

    #[test]
    fn hidden_codex_is_not_found_by_search_fts() {
        let conn = make_simple_db();
        seed_codex_with_hidden(&conn);
        seed_codex_fts(&conn);
        let hits = search_fts(&conn, "p1", "lore-summary", "codex", 20).unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.id.as_str()).collect();
        assert!(ids.contains(&"e-visible"), "{ids:?}");
        assert!(!ids.contains(&"e-hidden"), "{ids:?}");
        assert!(hits.iter().all(|h| h.excerpt != HIDDEN_SUMMARY));
    }

    #[test]
    fn hidden_codex_is_not_related() {
        let conn = make_simple_db();
        seed_codex_with_hidden(&conn);
        conn.execute(
            "UPDATE codex_entries SET summary = 'mentions Alice' WHERE id IN ('e-hidden', 'e-suppress')",
            [],
        )
        .unwrap();
        let related = find_related_entries(&conn, "p1", "e-visible", None).unwrap();
        let ids: Vec<&str> = related.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, vec!["e-suppress"]);
        // 起点が hidden なら、存在しない id と同じ空の応答。
        assert!(find_related_entries(&conn, "p1", "e-hidden", None)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn chronicle_hidden_codex_ids_include_base_hidden_and_unknown_override_in_project_only() {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_project(&conn, "p2", "Other");
        insert_codex_entry(&conn, "base-hidden", "p1", "Base hidden", "character");
        insert_codex_entry(&conn, "phase-hidden", "p1", "Phase hidden", "character");
        insert_codex_entry(
            &conn,
            "unknown-override",
            "p1",
            "Unknown override",
            "character",
        );
        insert_codex_entry(&conn, "visible", "p1", "Visible", "character");
        insert_codex_entry(&conn, "foreign-hidden", "p2", "Foreign hidden", "character");
        conn.execute(
            "UPDATE codex_entries SET context_mode = 'hidden' WHERE id IN ('base-hidden', 'foreign-hidden')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
             VALUES ('phase-1', 'phase-hidden', '', 'hidden'),
                    ('phase-unknown', 'unknown-override', '', 'future-mode'),
                    ('phase-foreign', 'foreign-phase', '', 'hidden'),
                    ('phase-orphan', 'orphan', '', 'hidden')",
            [],
        )
        .unwrap();

        let hidden = chronicle_hidden_codex_ids(&conn, "p1").unwrap();
        assert_eq!(
            hidden,
            HashSet::from(["base-hidden".into(), "unknown-override".into()])
        );
        assert!(!hidden.contains("phase-hidden"));
        assert!(!hidden.contains("visible"));
        assert!(!hidden.contains("foreign-hidden"));
        assert!(!hidden.contains("foreign-phase"));
        assert!(!hidden.contains("orphan"));
    }

    // lane E2-c（DR-ARC-2）：archived の場面・folder を読み系 tool から外す試験群。
    pub(crate) mod archived_reads;
    mod foreshadow_ai_visibility;
    pub(crate) mod phase_hidden_fixture;
}
