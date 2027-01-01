//! get_writing_context tool — one-shot curated writing context for a scene.
//!
//! Mirrors the in-app chat context layers (L1 project / L2 story-so-far +
//! chapter outlines / L3 current scene / L4 codex) as structured JSON so an
//! external MCP client gets in one call what would otherwise take a dozen
//! orchestrated read tools. Read-only; every query is scoped to the active
//! project (XPROJ defense). Secret foreshadows are included in AI context.
//!
//! Deliberate v1 cuts (documented, not oversights): no token budgeting/trim
//! (the caller sees char counts and can trim), no codex relation BFS /
//! children / phase resolution, and mention detection is a plain substring
//! scan — not the app's boundary-aware Aho-Corasick matcher — over the scene
//! title + synopsis + intent + body so empty drafts still resolve codex via
//! their outline.

use anyhow::Result;
use grimodex_core::summary_document::summary_for_ai;
use grimodex_db::foreshadow::FORESHADOW_VISIBLE_TO_AI;
use rmcp::model::CallToolResult;
use rmcp::ErrorData;
use rusqlite::{Connection, OptionalExtension};
use schemars;
use serde::{Deserialize, Serialize};

use crate::convert::prosemirror_to_markdown;
use crate::db::{
    self, OpenForeshadowSummary, SceneTimelineNeighbors, TreeFilter, TreeNode,
    CODEX_VISIBLE_WITHOUT_SCENE,
};
use crate::mention_names::MentionNames;
use crate::server::{internal_err, GrimodexServer};

/// Hard caps so a large project cannot balloon the payload (same philosophy
/// as read_scenes_batch's 50-scene cap). Drops are reported, never silent.
pub(crate) const MAX_STORY_SO_FAR: usize = 50;
pub(crate) const MAX_MENTIONED_CODEX: usize = 30;
pub(crate) const MAX_ALWAYS_CODEX: usize = 20;
/// Codex summary fallback (from content) length in chars.
const CONTENT_FALLBACK_CHARS: usize = 200;
/// Mention candidates shorter than this (in chars) are ignored — single-char
/// names match practically every Japanese sentence.
const MIN_CANDIDATE_CHARS: usize = 2;

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct GetWritingContextParams {
    /// Scene UUID to build the writing context for.
    pub scene_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectContextInfo {
    pub title: String,
    pub genre: Option<String>,
    pub pov: Option<String>,
    pub tense: Option<String>,
    pub language: String,
    pub style_guide: Option<String>,
    pub ai_instructions: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterOutline {
    pub title: String,
    pub outline: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorySynopsis {
    pub scene_id: String,
    pub title: String,
    pub synopsis: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneContext {
    pub id: String,
    pub title: String,
    pub synopsis: Option<String>,
    pub status: Option<String>,
    /// Author's stated goal for the scene (per-scene intent column).
    pub intent: Option<String>,
    /// Scene body as Markdown.
    pub content: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneForeshadowRef {
    pub foreshadow_id: String,
    pub title: String,
    pub intent: Option<String>,
    pub load_bearing: Option<String>,
    /// "setup" (planted in this scene) or "payoff" (resolved in this scene).
    pub role: String,
    /// Setup kind (designated_existing 等)。payoff rows have none.
    pub kind: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexContextEntry {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub type_slug: String,
    /// Summary; falls back to a content prefix when the summary is empty.
    pub summary: String,
    #[serde(
        rename = "summary_unreadable",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub summary_unreadable: bool,
    pub aliases: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexContextLayer {
    /// Entries whose name/alias appears in the scene title/synopsis/intent/body.
    pub mentioned: Vec<CodexContextEntry>,
    /// context_mode='always' entries not already in `mentioned`.
    pub always: Vec<CodexContextEntry>,
    pub mentioned_dropped: usize,
    pub always_dropped: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingContext {
    pub project: ProjectContextInfo,
    /// Ancestor folder outlines (= synopsis), outermost first.
    pub chapter_outlines: Vec<ChapterOutline>,
    /// Preceding scenes (reading order, oldest first) that have a synopsis.
    pub story_so_far: Vec<StorySynopsis>,
    /// How many oldest preceding synopses were dropped by the cap.
    pub story_so_far_dropped: usize,
    pub scene: SceneContext,
    pub timeline_neighbors: SceneTimelineNeighbors,
    /// Foreshadows planted or resolved in this scene (abandoned excluded).
    pub scene_foreshadows: Vec<SceneForeshadowRef>,
    /// Project-wide unresolved foreshadows, including secret ones.
    pub open_foreshadows: Vec<OpenForeshadowSummary>,
    pub codex: CodexContextLayer,
}

/// Build the curated context. Returns `Ok(None)` when `scene_id` does not
/// resolve to a scene **in this project** (cross-project ids and folder ids
/// are indistinguishable from missing — XPROJ defense).
pub(crate) fn build_writing_context(
    conn: &Connection,
    project_id: &str,
    scene_id: &str,
) -> Result<Option<WritingContext>> {
    // Scene lookup doubles as the project-scope gate: get_scene_meta filters
    // by project_id, so foreign and missing ids both land here.
    let scene_meta = match db::get_scene_meta(conn, project_id, scene_id) {
        Ok(node) if node.node_type == "scene" => node,
        Ok(_) | Err(_) => return Ok(None),
    };

    let project = db::get_project(conn, project_id)?;
    // archived の行は出さず、その下の live の場面は archived の行の位置へ繰り上げる
    // （`db::collapse_archived_nodes`。Q-E1）。読む順と章の概要の祖先の辿りが途切れない。
    let all_nodes = db::collapse_archived_nodes(db::list_tree_nodes_with_archived(
        conn,
        project_id,
        &TreeFilter::default(),
    )?);

    // 辿りの起点は、付け替えの後の行（`parent_id` が最も近い live の祖先）から取る。
    // `scene_meta` の生の `parent_id` は archived の folder を指しうり、`all_nodes` に無いので
    // そこで辿りが止まって上の live の章の概要まで消える。root から届かない場面は従来どおり
    // `scene_meta` に落ちる。
    let anchor = all_nodes
        .iter()
        .find(|n| n.id == scene_id)
        .unwrap_or(&scene_meta);
    let chapter_outlines = collect_chapter_outlines(&all_nodes, anchor);
    let (story_so_far, story_so_far_dropped) = collect_story_so_far(&all_nodes, scene_id);

    // Scene extras not carried by TreeNode (intent), plus the body.
    let intent: Option<String> = conn
        .query_row(
            "SELECT intent FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![scene_id, project_id],
            |row| row.get(0),
        )
        .unwrap_or(None);
    let content = load_scene_markdown(conn, project_id, scene_id);

    let timeline_neighbors = db::get_scene_timeline_neighbors(conn, project_id, scene_id)?;
    let scene_foreshadows = collect_scene_foreshadows(conn, project_id, scene_id)?;
    let open_foreshadows = db::list_open_foreshadows(conn, project_id, false)?;

    // Mention scan covers title + synopsis + intent + body so codex resolves
    // even while the scene body is still an empty draft.
    let scan_text = [
        scene_meta.title.as_str(),
        scene_meta.synopsis.as_deref().unwrap_or(""),
        intent.as_deref().unwrap_or(""),
        content.as_str(),
    ]
    .join("\n");
    let codex = collect_codex_layer(conn, project_id, &scan_text)?;

    Ok(Some(WritingContext {
        project: ProjectContextInfo {
            title: project.title,
            genre: project.genre,
            pov: project.pov,
            tense: project.tense,
            language: project.language,
            style_guide: project.style_guide,
            ai_instructions: project.ai_instructions,
        },
        chapter_outlines,
        story_so_far,
        story_so_far_dropped,
        scene: SceneContext {
            id: scene_meta.id,
            title: scene_meta.title,
            synopsis: scene_meta.synopsis,
            status: scene_meta.status,
            intent,
            content,
        },
        timeline_neighbors,
        scene_foreshadows,
        open_foreshadows,
        codex,
    }))
}

/// Scene body as Markdown with mentions as current names — same conversion
/// read_scene uses. Missing content degrades to "".
fn load_scene_markdown(conn: &Connection, project_id: &str, scene_id: &str) -> String {
    let raw = db::get_scene_content(conn, project_id, scene_id).unwrap_or_default();
    MentionNames::load(conn, project_id, &[raw.as_str()]).body_markdown(raw)
}

/// Ancestor folder outlines (= non-empty synopsis), outermost first. Mirrors
/// the in-app chat "chapter outlines" walk.
fn collect_chapter_outlines(all_nodes: &[TreeNode], scene: &TreeNode) -> Vec<ChapterOutline> {
    let by_id: std::collections::HashMap<&str, &TreeNode> =
        all_nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut path = Vec::new();
    let mut cursor = scene.parent_id.as_deref();
    while let Some(pid) = cursor {
        let Some(parent) = by_id.get(pid) else { break };
        if parent.node_type == "folder" {
            if let Some(syn) = parent.synopsis.as_deref() {
                if !syn.trim().is_empty() {
                    path.push(ChapterOutline {
                        title: parent.title.clone(),
                        outline: syn.trim().to_string(),
                    });
                }
            }
        }
        cursor = parent.parent_id.as_deref();
    }
    path.reverse(); // outermost first
    path
}

/// Preceding scenes in reading order (tree DFS: siblings by sort_order, which
/// `list_tree_nodes` already provides) that carry a synopsis, oldest first.
/// Capped to the most recent MAX_STORY_SO_FAR; the dropped count is reported.
fn collect_story_so_far(all_nodes: &[TreeNode], scene_id: &str) -> (Vec<StorySynopsis>, usize) {
    // Children grouped by parent. `list_tree_nodes` is ORDER BY sort_order, so
    // pushing in iteration order keeps each sibling list sorted.
    let mut children: std::collections::HashMap<Option<&str>, Vec<&TreeNode>> =
        std::collections::HashMap::new();
    for node in all_nodes {
        children
            .entry(node.parent_id.as_deref())
            .or_default()
            .push(node);
    }

    let mut reading_order: Vec<&TreeNode> = Vec::new();
    let mut stack: Vec<&TreeNode> = children
        .get(&None)
        .map(|roots| roots.iter().rev().copied().collect())
        .unwrap_or_default();
    while let Some(node) = stack.pop() {
        if node.node_type == "scene" {
            reading_order.push(node);
        }
        if let Some(kids) = children.get(&Some(node.id.as_str())) {
            stack.extend(kids.iter().rev().copied());
        }
    }

    let Some(pos) = reading_order.iter().position(|n| n.id == scene_id) else {
        return (Vec::new(), 0);
    };
    let preceding: Vec<StorySynopsis> = reading_order[..pos]
        .iter()
        .filter_map(|n| {
            let syn = n.synopsis.as_deref()?.trim();
            if syn.is_empty() {
                return None;
            }
            Some(StorySynopsis {
                scene_id: n.id.clone(),
                title: n.title.clone(),
                synopsis: syn.to_string(),
            })
        })
        .collect();

    let dropped = preceding.len().saturating_sub(MAX_STORY_SO_FAR);
    (preceding[dropped..].to_vec(), dropped)
}

/// Foreshadows planted (setup rows) or resolved (payoff_scene_id) in this
/// scene. Abandoned foreshadows are excluded; secret ones remain in the AI
/// context. Scoping runs through foreshadows.project_id (XPROJ).
fn collect_scene_foreshadows(
    conn: &Connection,
    project_id: &str,
    scene_id: &str,
) -> Result<Vec<SceneForeshadowRef>> {
    let mut refs = Vec::new();

    // Orphaned setups (text region deleted) are skipped — same predicate
    // list_open_foreshadows uses for setup counting. A foreshadow planted
    // multiple times in one scene still yields ONE context entry (the
    // earliest setup's kind wins), otherwise it spams the payload.
    let mut setup_stmt = conn.prepare(&format!(
        "SELECT f.id, f.title, f.intent, f.load_bearing, s.kind
         FROM foreshadow_setups s
         JOIN foreshadows f ON f.id = s.foreshadow_id
         WHERE s.scene_id = ?1 AND f.project_id = ?2
           AND f.abandoned = 0 AND s.is_orphan = 0 AND {FORESHADOW_VISIBLE_TO_AI}
         ORDER BY s.created_at"
    ))?;
    let setups = setup_stmt.query_map(rusqlite::params![scene_id, project_id], |row| {
        Ok(SceneForeshadowRef {
            foreshadow_id: row.get(0)?,
            title: row.get(1)?,
            intent: row.get(2)?,
            load_bearing: row.get(3)?,
            role: "setup".to_string(),
            kind: row.get(4)?,
        })
    })?;
    let mut seen_setup_ids = std::collections::HashSet::new();
    for r in setups {
        let r = r?;
        if seen_setup_ids.insert(r.foreshadow_id.clone()) {
            refs.push(r);
        }
    }

    let mut payoff_stmt = conn.prepare(&format!(
        "SELECT id, title, intent, load_bearing
         FROM foreshadows f
         WHERE payoff_scene_id = ?1 AND project_id = ?2
           AND abandoned = 0 AND {FORESHADOW_VISIBLE_TO_AI}"
    ))?;
    let payoffs = payoff_stmt.query_map(rusqlite::params![scene_id, project_id], |row| {
        Ok(SceneForeshadowRef {
            foreshadow_id: row.get(0)?,
            title: row.get(1)?,
            intent: row.get(2)?,
            load_bearing: row.get(3)?,
            role: "payoff".to_string(),
            kind: None,
        })
    })?;
    for r in payoffs {
        refs.push(r?);
    }

    Ok(refs)
}

/// Codex row as needed for the context layer (CodexEntrySummary lacks
/// excluded_aliases and content, so this is a dedicated scoped query).
struct CodexScanRow {
    id: String,
    name: String,
    type_slug: String,
    aliases: Option<String>,
    excluded_aliases: Option<String>,
    summary: Option<String>,
    context_mode: String,
}

fn parse_alias_list(raw: Option<&str>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default()
}

/// Mention detection + always-include codex entries.
///
/// Detection is a plain substring scan of name + aliases (≥ MIN_CANDIDATE_CHARS
/// chars, minus excluded_aliases) — a deliberate approximation of the app's
/// boundary-aware matcher; for Japanese prose substring containment is the
/// signal that matters. `hidden`/`suppress` entries never match; `always`
/// entries are appended without a mention, deduped against the mentioned set.
fn collect_codex_layer(
    conn: &Connection,
    project_id: &str,
    scan_text: &str,
) -> Result<CodexContextLayer> {
    // content (PM JSON 全文) はここでは意図的に SELECT しない — summary 空の
    // **選抜行** のフォールバック (200 字) にしか使われないのに、project 内
    // 全エントリ分を毎回 String にマテリアライズするとコーパスサイズに比例
    // した無駄な読み出しになる。必要になった行だけ with_summaries が
    // PK 指定で個別に引く。
    let mut stmt = conn.prepare(&format!(
        "SELECT e.id, e.name, e.type, e.aliases, e.excluded_aliases, e.summary, e.context_mode
         FROM codex_entries e
         WHERE e.project_id = ?1 AND {CODEX_VISIBLE_WITHOUT_SCENE}
         ORDER BY e.name"
    ))?;
    let rows = stmt.query_map(rusqlite::params![project_id], |row| {
        Ok(CodexScanRow {
            id: row.get(0)?,
            name: row.get(1)?,
            type_slug: row.get(2)?,
            aliases: row.get(3)?,
            excluded_aliases: row.get(4)?,
            summary: row.get(5)?,
            context_mode: row.get(6)?,
        })
    })?;

    let mut mentioned = Vec::new();
    let mut always = Vec::new();
    for row in rows {
        let row = row?;
        if row.context_mode == "hidden" || row.context_mode == "suppress" {
            continue;
        }
        let aliases = parse_alias_list(row.aliases.as_deref());
        let excluded: std::collections::HashSet<String> =
            parse_alias_list(row.excluded_aliases.as_deref())
                .into_iter()
                .collect();
        let is_mentioned = std::iter::once(row.name.as_str())
            .chain(aliases.iter().map(String::as_str))
            .map(str::trim)
            .any(|cand| {
                cand.chars().count() >= MIN_CANDIDATE_CHARS
                    && !excluded.contains(cand)
                    && scan_text.contains(cand)
            });

        if is_mentioned {
            mentioned.push((row, aliases));
        } else if row.context_mode == "always" {
            always.push((row, aliases));
        }
    }

    let mentioned_dropped = mentioned.len().saturating_sub(MAX_MENTIONED_CODEX);
    mentioned.truncate(MAX_MENTIONED_CODEX);
    let always_dropped = always.len().saturating_sub(MAX_ALWAYS_CODEX);
    always.truncate(MAX_ALWAYS_CODEX);

    let mentioned = with_summaries(conn, mentioned)?;
    let always = with_summaries(conn, always)?;
    // 要約の代わりに使う本文の言及の名前は、選んだ項目の全部の分をまとめて引く。
    let bodies: Vec<&str> = mentioned
        .iter()
        .chain(&always)
        .filter_map(|entry| match &entry.summary {
            EntrySummary::Body(body) => Some(body.as_str()),
            EntrySummary::Text(_) => None,
        })
        .collect();
    let names = MentionNames::load(conn, project_id, &bodies);
    let finish = |entries: Vec<SelectedEntry>| {
        entries
            .into_iter()
            .map(|entry| to_context_entry(entry, &names))
            .collect()
    };
    let mentioned = finish(mentioned);
    let always = finish(always);

    Ok(CodexContextLayer {
        mentioned,
        always,
        mentioned_dropped,
        always_dropped,
    })
}

/// 選んだ項目と、その要約の元。
struct SelectedEntry {
    row: CodexScanRow,
    aliases: Vec<String>,
    summary: EntrySummary,
    summary_unreadable: bool,
}

enum EntrySummary {
    Text(String),
    /// 要約が空の時に代わりに使う本文（doc JSON）。
    Body(String),
}

fn with_summaries(
    conn: &Connection,
    rows: Vec<(CodexScanRow, Vec<String>)>,
) -> Result<Vec<SelectedEntry>> {
    rows.into_iter()
        .map(|(row, aliases)| {
            let plain = summary_for_ai(row.summary.as_deref());
            let summary = match plain.text.as_deref().map(str::trim) {
                _ if plain.unreadable => EntrySummary::Text(String::new()),
                Some(s) if !s.is_empty() => EntrySummary::Text(s.to_string()),
                _ => {
                    // Fall back to a content prefix so an entry without a summary
                    // still carries usable context. content の読み出しはこの分岐
                    // (選抜行 × summary 空) に限定する。スキャンと別クエリなので
                    // 行が消えている可能性に optional で備える (空フォールバック)。
                    let content: Option<String> = conn
                        .query_row(
                            "SELECT content FROM codex_entries WHERE id = ?1",
                            rusqlite::params![row.id],
                            |r| r.get(0),
                        )
                        .optional()?;
                    EntrySummary::Body(content.unwrap_or_default())
                }
            };
            Ok(SelectedEntry {
                row,
                aliases,
                summary,
                summary_unreadable: plain.unreadable,
            })
        })
        .collect()
}

fn to_context_entry(entry: SelectedEntry, names: &MentionNames) -> CodexContextEntry {
    let summary = match entry.summary {
        EntrySummary::Text(text) => text,
        EntrySummary::Body(body) => serde_json::from_str::<serde_json::Value>(&body)
            .map(|mut doc| {
                names.resolve_doc(&mut doc);
                let text = prosemirror_to_markdown(&doc);
                text.trim().chars().take(CONTENT_FALLBACK_CHARS).collect()
            })
            .unwrap_or_default(),
    };
    CodexContextEntry {
        id: entry.row.id,
        name: entry.row.name,
        type_slug: entry.row.type_slug,
        summary,
        summary_unreadable: entry.summary_unreadable,
        aliases: entry.aliases,
    }
}

pub async fn get_writing_context(
    server: &GrimodexServer,
    params: GetWritingContextParams,
) -> Result<CallToolResult, ErrorData> {
    let scene_id = params.scene_id.trim();
    if scene_id.is_empty() {
        return Err(ErrorData::invalid_params("scene_id is required", None));
    }
    let conn = server.conn.lock().map_err(internal_err)?;
    let ctx = build_writing_context(&conn, &server.project_id(), scene_id)
        .map_err(internal_err)?
        .ok_or_else(|| ErrorData::invalid_params("scene not found in project", None))?;
    drop(conn);
    let json = serde_json::to_string_pretty(&ctx).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tests::make_simple_db;
    use grimodex_core::summary_document::summary_doc_from_plain;
    use rusqlite::{params, Connection};

    // ---------------- fixture helpers ----------------

    fn seed_project(conn: &Connection, id: &str, title: &str) {
        conn.execute(
            "INSERT INTO projects (id, title, genre, language) VALUES (?1, ?2, 'fantasy', 'ja')",
            params![id, title],
        )
        .unwrap();
    }

    #[allow(clippy::too_many_arguments)]
    fn seed_node(
        conn: &Connection,
        id: &str,
        project_id: &str,
        parent_id: Option<&str>,
        node_type: &str,
        title: &str,
        synopsis: Option<&str>,
        sort_order: &str,
        content: &str,
    ) {
        conn.execute(
            "INSERT INTO tree_nodes
             (id, project_id, parent_id, node_type, title, synopsis, sort_order, content)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, project_id, parent_id, node_type, title, synopsis, sort_order, content],
        )
        .unwrap();
    }

    fn pm_doc(text: &str) -> String {
        serde_json::json!({
            "type": "doc",
            "content": [
                {"type": "paragraph", "content": [{"type": "text", "text": text}]}
            ]
        })
        .to_string()
    }

    #[allow(clippy::too_many_arguments)]
    fn seed_codex(
        conn: &Connection,
        id: &str,
        project_id: &str,
        name: &str,
        aliases: Option<&str>,
        excluded_aliases: Option<&str>,
        summary: Option<&str>,
        content: &str,
        context_mode: &str,
    ) {
        conn.execute(
            "INSERT INTO codex_entries
             (id, project_id, type, name, aliases, excluded_aliases, summary, content, context_mode)
             VALUES (?1, ?2, 'character', ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id,
                project_id,
                name,
                aliases,
                excluded_aliases,
                summary,
                content,
                context_mode
            ],
        )
        .unwrap();
    }

    fn seed_foreshadow(conn: &Connection, id: &str, project_id: &str, title: &str, secret: bool) {
        conn.execute(
            "INSERT INTO foreshadows
             (id, project_id, title, intent, secret, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'intent', ?4, 1, 1)",
            params![id, project_id, title, secret as i64],
        )
        .unwrap();
    }

    fn seed_setup(conn: &Connection, id: &str, foreshadow_id: &str, scene_id: &str) {
        conn.execute(
            "INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, 1, 1)",
            params![id, foreshadow_id, scene_id],
        )
        .unwrap();
    }

    /// Minimal happy-path world: one project, one scene with body text.
    fn basic_world() -> Connection {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "My Novel");
        seed_node(
            &conn,
            "s1",
            "p1",
            None,
            "scene",
            "第一話",
            Some("アリスが旅立つ"),
            "a0",
            &pm_doc("アリスは森を歩いた。"),
        );
        conn
    }

    // ---------------- mentions ----------------

    fn mention_doc(before: &str, id: &str, after: &str) -> String {
        serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":before},
            {"type":"mention","attrs":{"id":id,"label":"旧名"}},
            {"type":"text","text":after}
        ]}]})
        .to_string()
    }

    #[test]
    fn scene_body_mention_reads_as_the_current_name_and_selects_the_entry() {
        let conn = basic_world();
        seed_codex(
            &conn,
            "shown",
            "p1",
            "白銀の騎士",
            None,
            None,
            None,
            "",
            "mentioned",
        );
        seed_codex(&conn, "hid", "p1", "黒幕", None, None, None, "", "hidden");
        for (id, expected, selected) in [
            ("shown", "前@白銀の騎士後", vec!["shown"]),
            ("hid", "前後", vec![]),
        ] {
            conn.execute(
                "UPDATE tree_nodes SET content = ?1 WHERE id = 's1'",
                [mention_doc("前", id, "後")],
            )
            .unwrap();
            let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
            assert_eq!(ctx.scene.content, expected);
            let ids: Vec<&str> = ctx.codex.mentioned.iter().map(|e| e.id.as_str()).collect();
            assert_eq!(ids, selected);
        }
    }

    #[test]
    fn mentions_in_entry_bodies_are_named_in_one_lookup() {
        let conn = basic_world();
        seed_codex(&conn, "knight", "p1", "白銀の騎士", None, None, None, "", "mentioned");
        let body = mention_doc("前", "knight", "後");
        for owner in ["one", "two", "アリス", "森を"] {
            seed_codex(&conn, owner, "p1", owner, None, None, None, &body, "always");
        }
        let before = crate::mention_names::QUERIES.with(std::cell::Cell::get);
        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        let after = crate::mention_names::QUERIES.with(std::cell::Cell::get);
        assert_eq!((ctx.codex.mentioned.len(), ctx.codex.always.len()), (2, 2));
        assert_eq!(after - before, 1);
    }

    #[test]
    fn a_body_used_in_place_of_a_summary_reads_mentions_as_current_names() {
        let conn = basic_world();
        seed_codex(
            &conn,
            "knight",
            "p1",
            "白銀の騎士",
            None,
            None,
            None,
            "",
            "mentioned",
        );
        seed_codex(&conn, "hid", "p1", "黒幕", None, None, None, "", "hidden");
        // 本文に名前が出る「アリス」は「登場」の側、ほかは常に渡す側。
        for (owner, target) in [("one", "knight"), ("two", "hid"), ("アリス", "knight")] {
            let body = mention_doc("前", target, "後");
            seed_codex(&conn, owner, "p1", owner, None, None, None, &body, "always");
        }
        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        let summaries: Vec<&str> = ctx
            .codex
            .always
            .iter()
            .map(|e| e.summary.as_str())
            .collect();
        assert_eq!(summaries, ["前@白銀の騎士後", "前後"]);
        assert_eq!(ctx.codex.mentioned[0].id, "アリス");
        assert_eq!(ctx.codex.mentioned[0].summary, "前@白銀の騎士後");
    }

    // ---------------- not-found / scoping ----------------

    #[test]
    fn unknown_scene_returns_none() {
        let conn = basic_world();
        let res = build_writing_context(&conn, "p1", "ghost").unwrap();
        assert!(res.is_none());
    }

    #[test]
    fn cross_project_scene_returns_none() {
        let conn = basic_world();
        seed_project(&conn, "p2", "Other Novel");
        seed_node(
            &conn,
            "x1",
            "p2",
            None,
            "scene",
            "他作シーン",
            None,
            "a0",
            "{}",
        );
        // XPROJ: a scene id from another project must be indistinguishable
        // from a missing scene.
        let res = build_writing_context(&conn, "p1", "x1").unwrap();
        assert!(res.is_none());
    }

    #[test]
    fn folder_id_returns_none() {
        let conn = basic_world();
        seed_node(&conn, "f1", "p1", None, "folder", "章", None, "a1", "{}");
        let res = build_writing_context(&conn, "p1", "f1").unwrap();
        assert!(res.is_none());
    }

    // ---------------- minimal layers ----------------

    #[test]
    fn minimal_world_builds_all_layers() {
        let conn = basic_world();
        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        assert_eq!(ctx.project.title, "My Novel");
        assert_eq!(ctx.project.genre.as_deref(), Some("fantasy"));
        assert!(ctx.chapter_outlines.is_empty());
        assert!(ctx.story_so_far.is_empty());
        assert_eq!(ctx.story_so_far_dropped, 0);
        assert_eq!(ctx.scene.id, "s1");
        assert_eq!(ctx.scene.title, "第一話");
        assert_eq!(ctx.scene.synopsis.as_deref(), Some("アリスが旅立つ"));
        assert!(ctx.scene.content.contains("アリスは森を歩いた。"));
        assert!(ctx.scene_foreshadows.is_empty());
        assert!(ctx.open_foreshadows.is_empty());
        assert!(ctx.codex.mentioned.is_empty());
        assert!(ctx.codex.always.is_empty());
    }

    // ---------------- story so far ----------------

    #[test]
    fn story_so_far_is_reading_order_with_synopsis_filter() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        // folder A (a0): s1 (synopsis), s2 (no synopsis)
        seed_node(&conn, "fa", "p1", None, "folder", "A章", None, "a0", "{}");
        seed_node(
            &conn,
            "s1",
            "p1",
            Some("fa"),
            "scene",
            "S1",
            Some("syn1"),
            "a0",
            "{}",
        );
        seed_node(
            &conn,
            "s2",
            "p1",
            Some("fa"),
            "scene",
            "S2",
            None,
            "a1",
            "{}",
        );
        // folder B (a1): s3 (synopsis), current s4, s5 after current (synopsis)
        seed_node(&conn, "fb", "p1", None, "folder", "B章", None, "a1", "{}");
        seed_node(
            &conn,
            "s3",
            "p1",
            Some("fb"),
            "scene",
            "S3",
            Some("syn3"),
            "a0",
            "{}",
        );
        seed_node(
            &conn,
            "s4",
            "p1",
            Some("fb"),
            "scene",
            "S4",
            None,
            "a1",
            "{}",
        );
        seed_node(
            &conn,
            "s5",
            "p1",
            Some("fb"),
            "scene",
            "S5",
            Some("syn5"),
            "a2",
            "{}",
        );

        let ctx = build_writing_context(&conn, "p1", "s4").unwrap().unwrap();
        let ids: Vec<&str> = ctx
            .story_so_far
            .iter()
            .map(|s| s.scene_id.as_str())
            .collect();
        // s1 (earlier folder) precedes s3; s2 dropped (no synopsis); s5 is after.
        assert_eq!(ids, vec!["s1", "s3"]);
        assert_eq!(ctx.story_so_far[0].synopsis, "syn1");
        assert_eq!(ctx.story_so_far_dropped, 0);
    }

    #[test]
    fn story_so_far_cap_drops_oldest_and_reports() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        for i in 0..52 {
            seed_node(
                &conn,
                &format!("s{i:03}"),
                "p1",
                None,
                "scene",
                &format!("S{i}"),
                Some(&format!("syn{i}")),
                &format!("a{i:03}"),
                "{}",
            );
        }
        seed_node(&conn, "cur", "p1", None, "scene", "Cur", None, "a999", "{}");

        let ctx = build_writing_context(&conn, "p1", "cur").unwrap().unwrap();
        assert_eq!(ctx.story_so_far.len(), MAX_STORY_SO_FAR);
        assert_eq!(ctx.story_so_far_dropped, 2);
        // The two OLDEST are dropped; the kept list still ends at the most recent.
        assert_eq!(ctx.story_so_far.first().unwrap().scene_id, "s002");
        assert_eq!(ctx.story_so_far.last().unwrap().scene_id, "s051");
    }

    // ---------------- chapter outlines ----------------

    #[test]
    fn chapter_outlines_outermost_first_skipping_empty() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        seed_node(
            &conn,
            "vol",
            "p1",
            None,
            "folder",
            "第一部",
            Some("部のあらすじ"),
            "a0",
            "{}",
        );
        seed_node(
            &conn,
            "mid",
            "p1",
            Some("vol"),
            "folder",
            "中間",
            None,
            "a0",
            "{}",
        );
        seed_node(
            &conn,
            "ch",
            "p1",
            Some("mid"),
            "folder",
            "第一章",
            Some("章のあらすじ"),
            "a0",
            "{}",
        );
        seed_node(
            &conn,
            "s1",
            "p1",
            Some("ch"),
            "scene",
            "S1",
            None,
            "a0",
            "{}",
        );

        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        let titles: Vec<&str> = ctx
            .chapter_outlines
            .iter()
            .map(|c| c.title.as_str())
            .collect();
        assert_eq!(titles, vec!["第一部", "第一章"]); // outermost first, "中間" skipped
        assert_eq!(ctx.chapter_outlines[0].outline, "部のあらすじ");
    }

    // ---------------- codex ----------------

    #[test]
    fn codex_mention_alias_always_hidden_and_exclusion() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        seed_node(
            &conn,
            "s1",
            "p1",
            None,
            "scene",
            "S1",
            None,
            "a0",
            &pm_doc("アリスはB男とすれ違い、フーの噂を聞いた。イヴの影もあった。"),
        );
        // name mention
        seed_codex(
            &conn,
            "c1",
            "p1",
            "アリス",
            None,
            None,
            Some("主人公"),
            "{}",
            "mentioned",
        );
        // alias mention
        seed_codex(
            &conn,
            "c2",
            "p1",
            "ボブ",
            Some(r#"["B男"]"#),
            None,
            Some("相棒"),
            "{}",
            "mentioned",
        );
        // always, not mentioned
        seed_codex(
            &conn,
            "c3",
            "p1",
            "クララ",
            None,
            None,
            Some("黒幕"),
            "{}",
            "always",
        );
        // not mentioned, mentioned mode → absent
        seed_codex(
            &conn,
            "c4",
            "p1",
            "ダン",
            None,
            None,
            Some("脇役"),
            "{}",
            "mentioned",
        );
        // mentioned in text but hidden → absent
        seed_codex(
            &conn,
            "c5",
            "p1",
            "イヴ",
            None,
            None,
            Some("秘匿"),
            "{}",
            "hidden",
        );
        // alias would match but is excluded → absent
        seed_codex(
            &conn,
            "c6",
            "p1",
            "フランク",
            Some(r#"["フー"]"#),
            Some(r#"["フー"]"#),
            Some("除外"),
            "{}",
            "mentioned",
        );
        // always AND mentioned by name → appears once, in mentioned
        seed_codex(
            &conn,
            "c7",
            "p1",
            "イヴリン",
            None,
            None,
            Some("常駐"),
            "{}",
            "always",
        );
        conn.execute(
            "UPDATE tree_nodes SET content = ?1 WHERE id = 's1'",
            params![pm_doc(
                "アリスはB男とすれ違い、フーの噂を聞いた。イヴの影とイヴリンの声。"
            )],
        )
        .unwrap();

        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        let mentioned: Vec<&str> = ctx.codex.mentioned.iter().map(|e| e.id.as_str()).collect();
        let always: Vec<&str> = ctx.codex.always.iter().map(|e| e.id.as_str()).collect();
        assert!(mentioned.contains(&"c1"), "name mention: {mentioned:?}");
        assert!(mentioned.contains(&"c2"), "alias mention: {mentioned:?}");
        assert!(
            mentioned.contains(&"c7"),
            "always+mentioned lands in mentioned: {mentioned:?}"
        );
        assert!(!mentioned.contains(&"c4"), "unmentioned must be absent");
        assert!(!mentioned.contains(&"c5"), "hidden must never match");
        assert!(!mentioned.contains(&"c6"), "excluded alias must not match");
        assert_eq!(
            always,
            vec!["c3"],
            "always layer = always-mode minus mentioned"
        );
        assert_eq!(ctx.codex.mentioned_dropped, 0);
        assert_eq!(ctx.codex.always_dropped, 0);
    }

    #[test]
    fn codex_summary_falls_back_to_content_prefix() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        seed_node(
            &conn,
            "s1",
            "p1",
            None,
            "scene",
            "S1",
            None,
            "a0",
            &pm_doc("アリス登場"),
        );
        seed_codex(
            &conn,
            "c1",
            "p1",
            "アリス",
            None,
            None,
            None,
            &pm_doc("没落した家の長女。剣を学んだ。"),
            "mentioned",
        );
        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        assert_eq!(ctx.codex.mentioned.len(), 1);
        assert!(
            ctx.codex.mentioned[0].summary.contains("没落した家の長女"),
            "summary fallback should use content text, got: {}",
            ctx.codex.mentioned[0].summary
        );
    }

    #[test]
    fn codex_summary_documents_are_flattened_before_trim_and_fallback() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "テスト作品");
        seed_node(
            &conn,
            "s1",
            "p1",
            None,
            "scene",
            "空の項目",
            None,
            "a0",
            &pm_doc("一行目"),
        );
        seed_codex(
            &conn,
            "c-empty",
            "p1",
            "空の項目",
            None,
            None,
            Some(&summary_doc_from_plain("")),
            &pm_doc("本文の先頭"),
            "mentioned",
        );
        seed_codex(
            &conn,
            "c-doc",
            "p1",
            "文書の項目",
            None,
            None,
            Some(&summary_doc_from_plain("  テストの概要\n一行目  ")),
            &pm_doc("使わない本文"),
            "always",
        );

        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        assert_eq!(ctx.codex.mentioned.len(), 1);
        assert_eq!(ctx.codex.always.len(), 1);
        assert_eq!(
            (
                ctx.codex.mentioned[0].summary.as_str(),
                ctx.codex.always[0].summary.as_str(),
            ),
            ("本文の先頭", "テストの概要\n一行目"),
        );
    }

    #[test]
    fn mention_scan_covers_synopsis_when_body_is_empty() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        // Drafting flow: body empty, but the synopsis names a character.
        seed_node(
            &conn,
            "s1",
            "p1",
            None,
            "scene",
            "S1",
            Some("アリスが帰還する"),
            "a0",
            "{}",
        );
        seed_codex(
            &conn,
            "c1",
            "p1",
            "アリス",
            None,
            None,
            Some("主人公"),
            "{}",
            "mentioned",
        );
        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        assert_eq!(ctx.codex.mentioned.len(), 1);
        assert_eq!(ctx.codex.mentioned[0].id, "c1");
    }

    #[test]
    fn single_char_candidates_are_ignored() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        seed_node(
            &conn,
            "s1",
            "p1",
            None,
            "scene",
            "S1",
            None,
            "a0",
            &pm_doc("光が差した。"),
        );
        seed_codex(
            &conn,
            "c1",
            "p1",
            "光",
            None,
            None,
            Some("一文字名"),
            "{}",
            "mentioned",
        );
        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        assert!(
            ctx.codex.mentioned.is_empty(),
            "1-char names must not match"
        );
    }

    // ---------------- foreshadows ----------------

    #[test]
    fn scene_foreshadows_include_secret_and_open_list_filters_closed_rows() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        seed_node(&conn, "s1", "p1", None, "scene", "S1", None, "a0", "{}");
        // Non-secret with a setup in this scene.
        seed_foreshadow(&conn, "f1", "p1", "刻印の謎", false);
        seed_setup(&conn, "su1", "f1", "s1");
        // Secret with a setup in this scene remains in AI context.
        seed_foreshadow(&conn, "f2", "p1", "黒幕の正体", true);
        seed_setup(&conn, "su2", "f2", "s1");
        // non-secret paid off in this scene
        seed_foreshadow(&conn, "f3", "p1", "古い約束", false);
        conn.execute(
            "UPDATE foreshadows SET payoff_scene_id = 's1' WHERE id = 'f3'",
            [],
        )
        .unwrap();
        // Secret foreshadow planned for payoff in this scene also remains.
        seed_foreshadow(&conn, "f4", "p1", "古い誓い", true);
        conn.execute(
            "UPDATE foreshadows SET payoff_scene_id = 's1' WHERE id = 'f4'",
            [],
        )
        .unwrap();
        seed_foreshadow(&conn, "f5", "p1", "放棄された謎", false);
        conn.execute("UPDATE foreshadows SET abandoned = 1 WHERE id = 'f5'", [])
            .unwrap();
        seed_setup(&conn, "su5", "f5", "s1");
        seed_foreshadow(&conn, "f6", "p1", "回収済みの謎", false);
        conn.execute(
            "UPDATE foreshadows SET payoff_confirmed = 1 WHERE id = 'f6'",
            [],
        )
        .unwrap();

        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        let roles: Vec<(&str, &str)> = ctx
            .scene_foreshadows
            .iter()
            .map(|f| (f.foreshadow_id.as_str(), f.role.as_str()))
            .collect();
        assert!(roles.contains(&("f1", "setup")), "got: {roles:?}");
        assert!(roles.contains(&("f2", "setup")), "got: {roles:?}");
        assert!(roles.contains(&("f3", "payoff")), "got: {roles:?}");
        assert!(roles.contains(&("f4", "payoff")), "got: {roles:?}");
        assert!(!roles.iter().any(|(id, _)| *id == "f5"));
        // Secret open rows are included; resolved and abandoned rows stay out.
        let open_ids: Vec<&str> = ctx.open_foreshadows.iter().map(|f| f.id.as_str()).collect();
        assert!(open_ids.contains(&"f1"));
        assert!(open_ids.contains(&"f2"));
        assert!(open_ids.contains(&"f3"));
        assert!(open_ids.contains(&"f4"));
        assert!(!open_ids.contains(&"f5"));
        assert!(!open_ids.contains(&"f6"));
    }

    #[test]
    fn scene_foreshadows_dedupe_multiple_setups_and_skip_orphans() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        seed_node(&conn, "s1", "p1", None, "scene", "S1", None, "a0", "{}");
        // Same foreshadow planted twice in the same scene + one orphaned setup
        // (its text region was deleted) → exactly ONE context entry.
        // Live repro: 印形の歪み appeared 3x in a real get_writing_context call.
        seed_foreshadow(&conn, "f1", "p1", "印形の歪み", false);
        seed_setup(&conn, "su1", "f1", "s1");
        seed_setup(&conn, "su2", "f1", "s1");
        conn.execute(
            "INSERT INTO foreshadow_setups
             (id, foreshadow_id, scene_id, is_orphan, created_at, updated_at)
             VALUES ('su3', 'f1', 's1', 1, 1, 1)",
            [],
        )
        .unwrap();

        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        let f1_setups: Vec<_> = ctx
            .scene_foreshadows
            .iter()
            .filter(|f| f.foreshadow_id == "f1" && f.role == "setup")
            .collect();
        assert_eq!(
            f1_setups.len(),
            1,
            "duplicate setups must collapse to one entry: {:?}",
            ctx.scene_foreshadows
        );
    }

    #[test]
    fn scene_foreshadows_orphan_only_setup_is_excluded() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        seed_node(&conn, "s1", "p1", None, "scene", "S1", None, "a0", "{}");
        // The ONLY setup in this scene is orphaned → foreshadow must not appear.
        seed_foreshadow(&conn, "f1", "p1", "消えた段落の伏線", false);
        conn.execute(
            "INSERT INTO foreshadow_setups
             (id, foreshadow_id, scene_id, is_orphan, created_at, updated_at)
             VALUES ('su1', 'f1', 's1', 1, 1, 1)",
            [],
        )
        .unwrap();

        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        assert!(
            ctx.scene_foreshadows.is_empty(),
            "orphaned setup must be excluded (list_open_foreshadows parity): {:?}",
            ctx.scene_foreshadows
        );
    }

    // ---------------- timeline neighbors ----------------

    #[test]
    fn timeline_neighbors_are_included() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        seed_node(
            &conn,
            "s1",
            "p1",
            None,
            "scene",
            "過去",
            Some("過去の話"),
            "a0",
            "{}",
        );
        seed_node(&conn, "s2", "p1", None, "scene", "現在", None, "a1", "{}");
        seed_node(
            &conn,
            "s3",
            "p1",
            None,
            "scene",
            "未来",
            Some("未来の話"),
            "a2",
            "{}",
        );
        conn.execute(
            "UPDATE tree_nodes SET story_time_order = 'a0', story_time_label = '一日目'
             WHERE id = 's1'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE tree_nodes SET story_time_order = 'a1', story_time_label = '二日目'
             WHERE id = 's2'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE tree_nodes SET story_time_order = 'a2', story_time_label = '三日目'
             WHERE id = 's3'",
            [],
        )
        .unwrap();

        let ctx = build_writing_context(&conn, "p1", "s2").unwrap().unwrap();
        assert_eq!(
            ctx.timeline_neighbors
                .current_scene_story_time_label
                .as_deref(),
            Some("二日目")
        );
        assert_eq!(ctx.timeline_neighbors.previous.len(), 1);
        assert_eq!(ctx.timeline_neighbors.next.len(), 1);
        assert_eq!(ctx.timeline_neighbors.previous[0].id, "s1");
        assert_eq!(ctx.timeline_neighbors.next[0].id, "s3");
    }

    // ---------------- scene intent ----------------

    #[test]
    fn scene_intent_is_exposed_and_scanned_for_mentions() {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        seed_node(&conn, "s1", "p1", None, "scene", "S1", None, "a0", "{}");
        conn.execute(
            "UPDATE tree_nodes SET intent = 'アリスの覚悟を描く' WHERE id = 's1'",
            [],
        )
        .unwrap();
        seed_codex(
            &conn,
            "c1",
            "p1",
            "アリス",
            None,
            None,
            Some("主人公"),
            "{}",
            "mentioned",
        );

        let ctx = build_writing_context(&conn, "p1", "s1").unwrap().unwrap();
        assert_eq!(ctx.scene.intent.as_deref(), Some("アリスの覚悟を描く"));
        assert_eq!(
            ctx.codex.mentioned.len(),
            1,
            "intent text participates in mention scan"
        );
    }

    // ---------------- archived（lane E2-c / DR-ARC-2） ----------------

    fn archive_world() -> Connection {
        let conn = make_simple_db();
        crate::db::tests::archived_reads::seed_archive_tree(&conn);
        conn
    }

    fn story_ids(ctx: &WritingContext) -> Vec<&str> {
        ctx.story_so_far
            .iter()
            .map(|s| s.scene_id.as_str())
            .collect()
    }

    fn outline_titles(ctx: &WritingContext) -> Vec<&str> {
        ctx.chapter_outlines
            .iter()
            .map(|o| o.title.as_str())
            .collect()
    }

    #[test]
    fn writing_context_drops_archived_scenes_but_keeps_reading_order() {
        let conn = archive_world();
        // 読む順：s1, a-s2（archived。出ない）, s3, s4（archived の folder の下。繰り上げで残る）, s5。
        let ctx = build_writing_context(&conn, "p1", "s5").unwrap().unwrap();
        assert_eq!(story_ids(&ctx), ["s1", "s3", "s4"]);
        assert_eq!(ctx.story_so_far_dropped, 0);
    }

    #[test]
    fn writing_context_for_scene_under_archived_folder_keeps_story_so_far() {
        let conn = archive_world();
        // 対象が archived の folder の下の live の場面でも、あらすじは空にならない。
        let ctx = build_writing_context(&conn, "p1", "s4").unwrap().unwrap();
        assert_eq!(story_ids(&ctx), ["s1", "s3"]);
        // archived の folder の章の概要は出ない（祖先を辿るのは途切れない）。
        assert!(
            outline_titles(&ctx).is_empty(),
            "{:?}",
            outline_titles(&ctx)
        );
    }

    #[test]
    fn writing_context_outline_walk_continues_above_an_archived_folder() {
        // live の folder L（概要あり）＞ archived の folder A（概要あり）＞ 場面 s。
        // A の概要は出ず、L の概要は残る（辿りは上へ続ける）。
        let conn = make_simple_db();
        seed_project(&conn, "p1", "My Novel");
        seed_node(
            &conn,
            "L",
            "p1",
            None,
            "folder",
            "Live L",
            Some("L-outline"),
            "a0",
            "{}",
        );
        seed_node(
            &conn,
            "A",
            "p1",
            Some("L"),
            "folder",
            "Archived A",
            Some("A-outline"),
            "a0",
            "{}",
        );
        seed_node(
            &conn,
            "s",
            "p1",
            Some("A"),
            "scene",
            "Scene s",
            Some("s-syn"),
            "a0",
            "{}",
        );
        conn.execute("UPDATE tree_nodes SET archived_at = 'x' WHERE id = 'A'", [])
            .unwrap();
        let ctx = build_writing_context(&conn, "p1", "s").unwrap().unwrap();
        assert_eq!(outline_titles(&ctx), ["Live L"]);
        // archived が無ければ従来どおり 2 段。
        conn.execute("UPDATE tree_nodes SET archived_at = NULL", [])
            .unwrap();
        let ctx = build_writing_context(&conn, "p1", "s").unwrap().unwrap();
        assert_eq!(outline_titles(&ctx), ["Live L", "Archived A"]);
    }

    #[test]
    fn writing_context_keeps_live_chapter_outline_and_skips_archived_siblings() {
        let conn = archive_world();
        let ctx = build_writing_context(&conn, "p1", "s3").unwrap().unwrap();
        assert_eq!(outline_titles(&ctx), ["Live Chapter"]);
        assert_eq!(story_ids(&ctx), ["s1"]);
        assert_eq!(
            ctx.timeline_neighbors
                .previous
                .iter()
                .map(|n| n.id.as_str())
                .collect::<Vec<_>>(),
            ["s1"]
        );
    }

    #[test]
    fn writing_context_for_archived_scene_is_not_found() {
        let conn = archive_world();
        assert!(build_writing_context(&conn, "p1", "a-s2")
            .unwrap()
            .is_none());
        // archived の folder の id も、場面でないので not found。
        assert!(build_writing_context(&conn, "p1", "a-fold")
            .unwrap()
            .is_none());
    }

    #[test]
    fn writing_context_open_foreshadows_do_not_count_archived_setups() {
        let conn = archive_world();
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, intent, secret, created_at, updated_at)
             VALUES ('f1', 'p1', 'Gun', 'hint', 0, 1, 1)",
            [],
        )
        .unwrap();
        seed_setup(&conn, "su1", "f1", "s1");
        seed_setup(&conn, "su2", "f1", "a-s2");
        let ctx = build_writing_context(&conn, "p1", "s5").unwrap().unwrap();
        assert_eq!(ctx.open_foreshadows[0].setup_count, 1);
    }

    fn visibility_mode_fixture() -> Connection {
        let conn = make_simple_db();
        seed_project(&conn, "p1", "N");
        conn.execute_batch("PRAGMA ignore_check_constraints = ON")
            .unwrap();
        seed_codex(
            &conn,
            "unknown-base",
            "p1",
            "UnknownBaseToken",
            None,
            None,
            Some("unknown base"),
            "{}",
            "bogus",
        );
        seed_codex(
            &conn,
            "unknown-override",
            "p1",
            "UnknownOverrideAlways",
            None,
            None,
            Some("unknown override"),
            "{}",
            "always",
        );
        conn.execute(
            "INSERT INTO codex_entry_phases (id, entry_id, context_mode_override)
             VALUES ('unknown-override-phase', 'unknown-override', 'bogus')",
            [],
        )
        .unwrap();
        conn.execute_batch("PRAGMA ignore_check_constraints = OFF")
            .unwrap();
        seed_codex(
            &conn,
            "public-hidden-phase",
            "p1",
            "PublicBaseHiddenPhase",
            None,
            None,
            Some("public base"),
            "{}",
            "mentioned",
        );
        conn.execute(
            "INSERT INTO codex_entry_phases (id, entry_id, context_mode_override)
             VALUES ('hidden-phase', 'public-hidden-phase', 'hidden')",
            [],
        )
        .unwrap();
        seed_codex(
            &conn,
            "hidden-base",
            "p1",
            "HiddenBaseToken",
            None,
            None,
            Some("hidden base"),
            "{}",
            "hidden",
        );
        seed_codex(
            &conn,
            "suppress-base",
            "p1",
            "SuppressBaseToken",
            None,
            None,
            Some("suppressed base"),
            "{}",
            "suppress",
        );
        conn
    }

    #[test]
    fn writing_context_excludes_unknown_base_mode_from_mentioned_and_always() {
        let conn = visibility_mode_fixture();
        let layer = collect_codex_layer(
            &conn,
            "p1",
            "UnknownBaseToken PublicBaseHiddenPhase HiddenBaseToken SuppressBaseToken",
        )
        .unwrap();
        assert!(!layer.mentioned.iter().any(|entry| entry.id == "unknown-base"));
        assert!(!layer.always.iter().any(|entry| entry.id == "unknown-base"));
    }

    #[test]
    fn writing_context_excludes_unknown_phase_override_from_always() {
        let conn = visibility_mode_fixture();
        let layer = collect_codex_layer(&conn, "p1", "").unwrap();
        assert!(!layer.always.iter().any(|entry| entry.id == "unknown-override"));
    }

    #[test]
    fn writing_context_keeps_public_base_with_hidden_phase_but_skips_hidden_and_suppress() {
        let conn = visibility_mode_fixture();
        let layer = collect_codex_layer(
            &conn,
            "p1",
            "PublicBaseHiddenPhase HiddenBaseToken SuppressBaseToken",
        )
        .unwrap();
        assert!(layer
            .mentioned
            .iter()
            .any(|entry| entry.id == "public-hidden-phase"));
        for id in ["hidden-base", "suppress-base"] {
            assert!(!layer.mentioned.iter().any(|entry| entry.id == id));
            assert!(!layer.always.iter().any(|entry| entry.id == id));
        }
    }
}
