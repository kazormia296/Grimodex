use grimodex_core::summary_document::summary_plain;
use rusqlite::functions::FunctionFlags;
use rusqlite::params_from_iter;
use rusqlite::Connection;

use super::Database;

mod identity_search;
pub use identity_search::{related_rule_scenes, RelatedRuleScene};

/// Register the plain-text projection of Codex summaries on this connection.
pub fn register_summary_plain(conn: &Connection) -> rusqlite::Result<()> {
    conn.create_scalar_function(
        "grimodex_summary_plain",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let summary = ctx.get::<Option<String>>(0)?;
            Ok(summary.as_deref().map(summary_plain))
        },
    )
}

impl Database {
    pub fn fts_optimize(&self) -> anyhow::Result<()> {
        let conn = self.lock_conn()?;
        conn.execute_batch(
            "INSERT INTO codex_fts(codex_fts) VALUES('optimize');
             INSERT INTO snippets_fts(snippets_fts) VALUES('optimize');
             INSERT INTO chat_messages_fts(chat_messages_fts) VALUES('optimize');
             INSERT INTO tree_nodes_fts(tree_nodes_fts) VALUES('optimize');
             INSERT INTO codex_fts_en(codex_fts_en) VALUES('optimize');
             INSERT INTO snippets_fts_en(snippets_fts_en) VALUES('optimize');
             INSERT INTO chat_messages_fts_en(chat_messages_fts_en) VALUES('optimize');
             INSERT INTO tree_nodes_fts_en(tree_nodes_fts_en) VALUES('optimize');
             INSERT INTO post_effect_annotations_fts(post_effect_annotations_fts) VALUES('optimize');
             INSERT INTO post_effect_annotations_fts_en(post_effect_annotations_fts_en) VALUES('optimize');",
        )?;
        Ok(())
    }

    /// Full-text search across scenes, codex, and snippets.
    /// `scope`: "all" | "all_ui" | "scenes" | "scenes_live" | "codex" | "snippets" | "snippets_ui" | "chat" | "chat_history"
    /// 画面用の "snippets_ui" と "all_ui" だけ、断片の言及も照合と順位に含める。
    /// "scenes_live" は "scenes" と同じ検索で、`archived_at` が付いた場面だけを SQL の
    /// WHERE で除く（`LIMIT` の前に効くので、archived が rank の上位でも live の上位
    /// `limit` 件が返る）。core の `search_scenes` と、renderer の意味検索と組み合わせる
    /// 全文検索（`fetchSparseSceneIds`）が使う。"scenes" と "all" は
    /// archived の場面も返したまま（他の呼び手の結果を変えない）。"all" に
    /// "scenes_live" は含めない。行単位（場面自身の `archived_at` だけを見る。祖先の
    /// folder は見ない）。不明な scope は error でなく空の list（従来どおり）。
    /// "chat" は episodic recall (chat hybrid) の sparse 腕専用で "all" には含めない
    /// (コマンドセンター検索の挙動を変えない)。`id` は message_id。
    /// Returns up to `limit` results (capped at 50).
    pub fn search_fts(
        &self,
        project_id: &str,
        query: &str,
        scope: &str,
        limit: u32,
    ) -> anyhow::Result<Vec<serde_json::Value>> {
        let (scope, include_snippet_mentions) = match scope {
            "snippets_ui" => ("snippets", true),
            "all_ui" => ("all", true),
            _ => (scope, false),
        };
        let conn = self.lock_conn()?;
        let codex_use_like = (scope == "all" || scope == "codex")
            && crate::codex_fts::flush_codex_fts_dirty(&conn).is_err();
        register_summary_plain(&conn)?;
        let mut results: Vec<serde_json::Value> = Vec::new();
        let lim = limit.min(50) as i64;

        // Sanitize the raw query into a safe FTS5 MATCH expression (commas / hyphens /
        // colons in a raw query are FTS5 operators and raise "syntax error" /
        // "no such column"). trigram can't match <3 codepoint tokens, so fall back to
        // LIKE when the query is short or no trigram-friendly token remains.
        let match_query = to_fts_match(query);
        let use_like = query.chars().count() < 3 || match_query.is_empty();
        // Escape LIKE metacharacters so a query containing % or _ matches them
        // literally instead of as wildcards (paired with `ESCAPE '\'` in the
        // fallback LIKE clauses below). Backslash first so we don't double-escape.
        let like_escaped = query
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let like_pattern = format!("%{like_escaped}%");

        let is_en: bool = conn
            .query_row(
                "SELECT language LIKE 'en%' FROM projects WHERE id = ?1",
                [project_id],
                |r| r.get(0),
            )
            .unwrap_or(false);

        if scope == "all" || scope == "scenes" || scope == "scenes_live" {
            // scenes_live だけが archived の場面を SQL で除く。条件は WHERE に入れる
            // （`LIMIT` の前に効く）。LIKE の arm・FTS の arm（ja／en の両表）の全部に入れる。
            let live_only = scope == "scenes_live";
            if use_like {
                let live_condition = if live_only {
                    " AND archived_at IS NULL"
                } else {
                    ""
                };
                let mut stmt = conn.prepare(&format!(
                    "SELECT id, title, COALESCE(synopsis, '')
                     FROM tree_nodes
                     WHERE project_id = ?1 AND node_type = 'scene'{live_condition}
                       AND (title LIKE ?2 ESCAPE '\\' OR content LIKE ?2 ESCAPE '\\')
                     LIMIT ?3"
                ))?;
                let rows = stmt.query_map(
                    params_from_iter([project_id, like_pattern.as_str(), &lim.to_string()]),
                    |row| {
                        Ok(serde_json::json!({
                            "sourceType": "scene",
                            "id": row.get::<_, String>(0)?,
                            "title": row.get::<_, String>(1)?,
                            "excerpt": row.get::<_, String>(2)?,
                        }))
                    },
                )?;
                for r in rows {
                    results.push(r?);
                }
            } else {
                let fts = if is_en {
                    "tree_nodes_fts_en"
                } else {
                    "tree_nodes_fts"
                };
                let live_condition = if live_only {
                    " AND tn.archived_at IS NULL"
                } else {
                    ""
                };
                let sql = format!(
                    "SELECT tn.id, tn.title, COALESCE(tn.synopsis, '')
                     FROM {fts}
                     JOIN tree_nodes tn ON tn.rowid = {fts}.rowid
                     WHERE {fts} MATCH ?1 AND tn.project_id = ?2 AND tn.node_type = 'scene'{live_condition}
                     ORDER BY rank LIMIT ?3"
                );
                let mut stmt = conn.prepare(&sql)?;
                let rows = stmt.query_map(
                    params_from_iter([match_query.as_str(), project_id, &lim.to_string()]),
                    |row| {
                        Ok(serde_json::json!({
                            "sourceType": "scene",
                            "id": row.get::<_, String>(0)?,
                            "title": row.get::<_, String>(1)?,
                            "excerpt": row.get::<_, String>(2)?,
                        }))
                    },
                )?;
                for r in rows {
                    results.push(r?);
                }
            }
        }

        if scope == "all" || scope == "codex" {
            if use_like || codex_use_like {
                let mut stmt = conn.prepare(
                    "SELECT id, name, COALESCE(summary, '')
                     FROM codex_entries
                     WHERE project_id = ?1
                       AND (name LIKE ?2 ESCAPE '\\' OR aliases LIKE ?2 ESCAPE '\\' OR grimodex_summary_plain(summary) LIKE ?2 ESCAPE '\\' OR tags_cache LIKE ?2 ESCAPE '\\' OR content LIKE ?2 ESCAPE '\\')
                     LIMIT ?3",
                )?;
                let rows = stmt.query_map(
                    params_from_iter([project_id, like_pattern.as_str(), &lim.to_string()]),
                    |row| {
                        Ok(serde_json::json!({
                            "sourceType": "codex",
                            "id": row.get::<_, String>(0)?,
                            "title": row.get::<_, String>(1)?,
                            "excerpt": summary_plain(&row.get::<_, String>(2)?),
                        }))
                    },
                )?;
                for r in rows {
                    results.push(r?);
                }
            } else {
                let fts = if is_en { "codex_fts_en" } else { "codex_fts" };
                let sql = format!(
                    "SELECT e.id, e.name, COALESCE(e.summary, '')
                     FROM {fts}
                     JOIN codex_entries e ON e.id = {fts}.entry_id
                     WHERE {fts} MATCH ?1 AND e.project_id = ?2
                     ORDER BY rank, e.rowid LIMIT ?3"
                );
                let mut stmt = conn.prepare(&sql)?;
                let rows = stmt.query_map(
                    params_from_iter([match_query.as_str(), project_id, &lim.to_string()]),
                    |row| {
                        Ok(serde_json::json!({
                            "sourceType": "codex",
                            "id": row.get::<_, String>(0)?,
                            "title": row.get::<_, String>(1)?,
                            "excerpt": summary_plain(&row.get::<_, String>(2)?),
                        }))
                    },
                )?;
                for r in rows {
                    results.push(r?);
                }
            }
        }

        if scope == "all" || scope == "snippets" {
            let rows = search_snippet_rows(
                &conn,
                project_id,
                query,
                lim,
                is_en,
                include_snippet_mentions,
                None,
            )?;
            for (id, title, excerpt) in rows {
                results.push(serde_json::json!({
                    "sourceType": "snippet", "id": id, "title": title, "excerpt": excerpt,
                }));
            }
        }

        // Chat history panel search. Unlike episodic recall's compact `chat`
        // rows, this read model carries session metadata and an FTS-highlighted
        // excerpt so the renderer never needs the generic SQL bridge.
        if scope == "chat_history" {
            let fts = if is_en {
                "chat_messages_fts_en"
            } else {
                "chat_messages_fts"
            };
            let sql = format!(
                "SELECT
                    m.id AS msg_id,
                    m.session_id,
                    s.title AS session_title,
                    s.node_id,
                    s.codex_anchor_id,
                    s.snippet_anchor_id,
                    m.role,
                    m.content,
                    snippet({fts}, 0, char(1), char(2), '...', 20)
                        AS highlighted_content,
                    m.created_at,
                    s.updated_at AS session_updated_at
                 FROM {fts}
                 JOIN chat_messages m ON m.rowid = {fts}.rowid
                 JOIN chat_sessions s ON m.session_id = s.id
                 WHERE {fts} MATCH ?1
                   AND s.project_id = ?2
                   AND m.role != 'system'
                 ORDER BY rank
                 LIMIT ?3"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(
                params_from_iter([match_query.as_str(), project_id, &lim.to_string()]),
                |row| {
                    Ok(serde_json::json!({
                        "msg_id": row.get::<_, String>(0)?,
                        "session_id": row.get::<_, String>(1)?,
                        "session_title": row.get::<_, String>(2)?,
                        "node_id": row.get::<_, Option<String>>(3)?,
                        "codex_anchor_id": row.get::<_, Option<String>>(4)?,
                        "snippet_anchor_id": row.get::<_, Option<String>>(5)?,
                        "role": row.get::<_, String>(6)?,
                        "content": row.get::<_, String>(7)?,
                        "highlighted_content": row.get::<_, String>(8)?,
                        "created_at": row.get::<_, String>(9)?,
                        "session_updated_at": row.get::<_, String>(10)?,
                    }))
                },
            )?;
            for row in rows {
                results.push(row?);
            }
        }

        // chat scope (episodic recall の sparse 腕)。"all" には含めない。
        // chat_messages_fts は content=chat_messages なので rowid で本体 JOIN し、
        // project スコープと role 絞り込み (user/assistant) を chat_messages 側で効かせる。
        if scope == "chat" {
            if use_like {
                let mut stmt = conn.prepare(
                    "SELECT cm.id, cm.role, substr(cm.content, 1, 80)
                     FROM chat_messages cm
                     JOIN chat_sessions cs ON cs.id = cm.session_id
                     WHERE cs.project_id = ?1
                       AND cm.role IN ('user', 'assistant')
                       AND cm.content LIKE ?2 ESCAPE '\\'
                     LIMIT ?3",
                )?;
                let rows = stmt.query_map(
                    params_from_iter([project_id, like_pattern.as_str(), &lim.to_string()]),
                    |row| {
                        Ok(serde_json::json!({
                            "sourceType": "chat",
                            "id": row.get::<_, String>(0)?,
                            "title": row.get::<_, String>(1)?,
                            "excerpt": row.get::<_, String>(2)?,
                        }))
                    },
                )?;
                for r in rows {
                    results.push(r?);
                }
            } else {
                let fts = if is_en {
                    "chat_messages_fts_en"
                } else {
                    "chat_messages_fts"
                };
                let sql = format!(
                    "SELECT cm.id, cm.role, substr(cm.content, 1, 80)
                     FROM {fts}
                     JOIN chat_messages cm ON cm.rowid = {fts}.rowid
                     JOIN chat_sessions cs ON cs.id = cm.session_id
                     WHERE {fts} MATCH ?1 AND cs.project_id = ?2
                       AND cm.role IN ('user', 'assistant')
                     ORDER BY rank LIMIT ?3"
                );
                let mut stmt = conn.prepare(&sql)?;
                let rows = stmt.query_map(
                    params_from_iter([match_query.as_str(), project_id, &lim.to_string()]),
                    |row| {
                        Ok(serde_json::json!({
                            "sourceType": "chat",
                            "id": row.get::<_, String>(0)?,
                            "title": row.get::<_, String>(1)?,
                            "excerpt": row.get::<_, String>(2)?,
                        }))
                    },
                )?;
                for r in rows {
                    results.push(r?);
                }
            }
        }

        if scope == "all" && lim > 0 {
            identity_search::augment(&conn, project_id, query, lim as usize, &mut results);
        }
        Ok(results)
    }

    pub fn fts_rebuild(&self) -> anyhow::Result<()> {
        let conn = self.lock_conn()?;
        conn.execute_batch(
            "INSERT INTO snippets_fts(snippets_fts) VALUES('rebuild');
             INSERT INTO chat_messages_fts(chat_messages_fts) VALUES('rebuild');
             INSERT INTO tree_nodes_fts(tree_nodes_fts) VALUES('rebuild');
             INSERT INTO post_effect_annotations_fts(post_effect_annotations_fts) VALUES('rebuild');",
        )?;
        rebuild_en_fts_sql(&conn)?;
        Ok(())
    }

    /// slim バックアップ（FTS 索引を空にして容量削減、backup restore Phase 3）を復元した
    /// DB を検知して `fts_rebuild` する（＋マーカーを消す）。slim 側は `app_settings` に
    /// `fts.slim_backup='1'` を書き込むので、それを見て rebuild する。`restore_backup` の
    /// happy path でも、`RESTORE_SESSION_LOST` 経由の再オープンや手動でのバックアップ昇格
    /// でも `open_workspace` から呼べば全経路で自己修復する（external content FTS は索引が
    /// 空でも MATCH がエラーにならず 0 件を返すため、マーカーが唯一の確実な検知手段。
    /// `SELECT`/`count(*)` は content 表を読むので空判定に使えない）。通常 DB は
    /// マーカーが無いので単一の scalar query だけで no-op。
    pub fn rebuild_fts_if_stale(&self) -> anyhow::Result<()> {
        let pending: bool = self.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM app_settings WHERE key='fts.slim_backup' AND value='1')",
                [],
                |r| r.get(0),
            )?)
        })?;
        if pending {
            tracing::info!("open: slim backup restore detected — rebuilding FTS index");
            // Older slim copies could have empty Codex indexes without a repair queue.
            self.with_conn(|conn| Ok(crate::codex_fts::mark_all_codex_fts_dirty(conn)?))?;
            self.fts_rebuild()?;
            self.with_conn(|conn| {
                conn.execute("DELETE FROM app_settings WHERE key='fts.slim_backup'", [])?;
                Ok(())
            })?;
        }
        Ok(())
    }

    pub(crate) fn flush_pending_codex_fts(&self) -> anyhow::Result<()> {
        self.with_conn(|conn| {
            if crate::codex_fts::codex_fts_pending(conn)? {
                crate::codex_fts::flush_codex_fts_dirty(conn)?;
            }
            Ok(())
        })
    }

    /// Rebuild all `_en` FTS tables from English-project content. Used on a
    /// project language change and as a manual repair.
    pub fn rebuild_en_fts(&self) -> anyhow::Result<()> {
        let conn = self.lock_conn()?;
        rebuild_en_fts_sql(&conn)?;
        Ok(())
    }
}

/// Convert a raw user search string into a safe FTS5 MATCH expression.
///
/// Each token is wrapped in double quotes (an FTS5 string literal) so that `,`,
/// `-`, `:`, parentheses, etc. are not parsed as FTS5 query operators / column
/// filters. Tokens are joined with `OR` (natural-language AND tends to miss).
/// trigram can't match tokens shorter than 3 codepoints, so those are dropped;
/// if nothing remains the result is empty (the caller falls back to LIKE).
///
/// Keep in sync with `toFtsMatchQuery` in `src/lib/fts.ts`.
fn to_fts_match(raw: &str) -> String {
    raw.split_whitespace()
        .filter(|t| t.chars().count() >= 3)
        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" OR ")
}

// 保存 HTML だけを読む。属性内の > はタグを閉じず、読めない言及から先は使わない。
fn snippet_tag(mut rest: &str) -> Option<(&str, bool, bool, bool, &str)> {
    let end = rest.find(|c: char| c.is_whitespace() || matches!(c, '>' | '/'))?;
    let name = &rest[..end];
    if name.is_empty() || name.contains('<') {
        return None;
    }
    rest = &rest[end..];
    let mut kind = None;
    let mut ty = None;
    let mut labeled = false;
    loop {
        rest = rest.trim_start();
        if let Some(tail) = rest.strip_prefix('>').or_else(|| rest.strip_prefix("/>")) {
            let mention = ty.is_some_and(|v: &str| v.eq_ignore_ascii_case("mention"));
            return Some((name, mention, kind == Some("scene"), labeled, tail));
        }
        let end = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '=' | '<' | '>' | '/' | '\'' | '"'))?;
        if end == 0 {
            return None;
        }
        let key = &rest[..end];
        rest = rest[end..].trim_start();
        let Some(value) = rest.strip_prefix('=') else {
            if key.eq_ignore_ascii_case("mention") {
                return None;
            }
            continue;
        };
        let value = value.trim_start();
        let quote @ ('\'' | '"') = value.chars().next()? else {
            return None;
        };
        let (value, tail) = value[1..].split_once(quote)?;
        rest = tail;
        if key.eq_ignore_ascii_case("data-type") {
            if !value.eq_ignore_ascii_case("mention")
                && value.to_ascii_lowercase().contains("mention")
            {
                return None;
            }
            ty.get_or_insert(value);
        } else if key.eq_ignore_ascii_case("data-kind") {
            kind.get_or_insert(value);
        } else if key.eq_ignore_ascii_case("data-codex-entry-label") {
            labeled = true;
        }
    }
}

fn snippet_reference(value: &str) -> Option<char> {
    match value {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "nbsp" => Some('\u{a0}'),
        _ => {
            let digits = value.strip_prefix('#')?;
            let (digits, radix) = digits
                .strip_prefix(['x', 'X'])
                .map_or((digits, 10), |s| (s, 16));
            if digits.len() > 10 || digits.starts_with('+') {
                return None;
            }
            let code = u64::from_str_radix(digits, radix).ok()?;
            Some(
                u32::try_from(code)
                    .ok()
                    .and_then(char::from_u32)
                    .filter(|c| *c != '\0')
                    .unwrap_or(char::REPLACEMENT_CHARACTER),
            )
        }
    }
}

struct SnippetText {
    body: String,
    labeled: bool,
}

/// 意味リンクのある保存 HTML は通常行の属性照合に回さない。
pub fn snippet_has_label(raw: &str) -> bool {
    snippet_search_text(raw, true).is_some_and(|text| text.labeled)
}

// None は通常の索引をそのまま使う行。空文字も含め Some は必ず再照合する。
fn snippet_search_text(mut html: &str, include_mentions: bool) -> Option<SnippetText> {
    let (start, _) = html.split_once([' ', '\t', '\r', '\n', '\x0c', '/', '>'])?;
    if !matches!(
        start,
        "<p" | "<h1"
            | "<h2"
            | "<h3"
            | "<h4"
            | "<h5"
            | "<h6"
            | "<blockquote"
            | "<ul"
            | "<ol"
            | "<pre"
            | "<table"
            | "<div"
            | "<hr"
    ) {
        return None;
    }
    let lower = html.to_ascii_lowercase();
    if !lower.contains("data-codex-entry-label") && (include_mentions || !lower.contains("mention"))
    {
        return None;
    }
    let mut text = String::new();
    let mut depth = 0usize;
    let mut hidden = false;
    let mut has_label = false;
    // 場面の言及も閉じていなければ除く。閉じるまで表示開始位置を覚える。
    let mut spans = Vec::new();
    let mut skip: Option<String> = None;
    while !html.is_empty() {
        let visible = depth == 0 && skip.is_none();
        if let Some(rest) = html.strip_prefix("<!--") {
            let Some((_, tail)) = rest.split_once("-->") else {
                hidden = true;
                break;
            };
            html = tail;
        } else if let Some(rest) = html.strip_prefix('<') {
            let closing = rest.starts_with('/');
            let raw = rest.strip_prefix('/').unwrap_or(rest);
            let Some((name, mention, scene, labeled, tail)) = snippet_tag(raw) else {
                if raw.get(..4).is_some_and(|s| s.eq_ignore_ascii_case("span")) {
                    hidden = true;
                    break;
                }
                if visible {
                    text.push('<');
                }
                html = rest;
                continue;
            };
            let name = name.to_ascii_lowercase();
            let name = name.as_str();
            let block = closing
                && matches!(
                    name,
                    "p" | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "li"
                        | "blockquote"
                        | "div"
                        | "pre"
                        | "tr"
                        | "td"
                        | "th"
                );
            if block {
                if let Some(start) = spans.drain(..).flatten().next() {
                    text.truncate(start);
                    hidden = true;
                }
                depth = 0;
            }
            if name == "span" {
                has_label |= !closing && labeled;
                let mention = mention && !include_mentions;
                if closing && depth > 0 {
                    depth -= 1;
                } else if closing {
                    spans.pop();
                } else if depth != 0 || (mention && !scene) {
                    hidden = true;
                    depth += 1;
                } else {
                    spans.push((mention && scene).then_some(text.len()));
                }
            } else if depth == 0 {
                if closing && skip.as_deref() == Some(name) {
                    skip = None;
                } else if skip.is_none() {
                    let scene_break = name == "div"
                        && !closing
                        && raw[..raw.len() - tail.len()].contains("scene-break");
                    if scene_break || (!closing && matches!(name, "rt" | "rp" | "script" | "style"))
                    {
                        skip = Some(name.to_string());
                    }
                    if (!closing && name == "br")
                        || ((block || scene_break || name == "hr") && !text.ends_with('\n'))
                    {
                        text.push('\n');
                    }
                }
            }
            html = tail;
        } else if let Some(rest) = html.strip_prefix('&') {
            if visible {
                if let Some(end) = rest.bytes().take(13).position(|b| b == b';') {
                    if let Some(ch) = snippet_reference(&rest[..end]) {
                        text.push(ch);
                        html = &rest[end + 1..];
                        continue;
                    }
                }
                text.push('&');
            }
            html = rest;
        } else {
            let end = html.find(['<', '&']).unwrap_or(html.len());
            if visible {
                text.push_str(&html[..end]);
            }
            html = &html[end..];
        }
    }
    if let Some(start) = spans.into_iter().flatten().next() {
        text.truncate(start);
        hidden = true;
    }
    (hidden || has_label).then_some(SnippetText {
        body: text,
        labeled: has_label,
    })
}

fn snippet_tag_names(cache: &str) -> Vec<String> {
    serde_json::from_str::<Vec<serde_json::Value>>(cache)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|tag| {
            tag.as_str()
                .or_else(|| tag.get("name")?.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .collect()
}

fn matches_snippet(
    like: &mut rusqlite::Statement<'_>,
    query: &str,
    title: &str,
    body: &str,
    tags: &[String],
) -> rusqlite::Result<bool> {
    for token in query.split_whitespace() {
        let unicode = token.chars().count() >= 3;
        let pattern = if unicode {
            format!("%{}%", token.to_lowercase())
        } else {
            format!("%{token}%")
        };
        for field in [title, body]
            .into_iter()
            .chain(tags.iter().map(String::as_str))
        {
            let folded;
            let field = if unicode {
                folded = field.to_lowercase();
                &folded
            } else {
                field
            };
            if like.query_row([field, &pattern], |row| row.get::<_, bool>(0))? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

// 通常行の LIKE と属性の扱いは呼び出し側ごとの従来の条件を保つ。
type OrdinarySnippetFilter = fn(&str, &str, &str, &[String]) -> bool;

/// 意味リンクは表示文字で照合し、画面以外では言及を除いてから順位を決める。
pub fn search_snippet_rows(
    conn: &Connection,
    project: &str,
    query: &str,
    limit: i64,
    english: bool,
    include_mentions: bool,
    ordinary_filter: Option<OrdinarySnippetFilter>,
) -> rusqlite::Result<Vec<(String, String, String)>> {
    let expression = to_fts_match(query);
    let short = expression.is_empty();
    let snapshot = if conn.is_autocommit() {
        Some(conn.unchecked_transaction()?)
    } else {
        None
    };
    let candidates = if include_mentions {
        "content LIKE '%<span%data-codex-entry-label%'"
    } else {
        "content LIKE '%<span%data-codex-entry-label%' OR content LIKE '%<span%mention%'"
    };
    let mut projected = false;
    if !short {
        let mut stmt = conn.prepare(&format!(
            "SELECT content FROM snippets WHERE project_id = ?1 AND ({candidates})"
        ))?;
        let mut possible = stmt.query([project])?;
        while let Some(row) = possible.next()? {
            if snippet_search_text(&row.get::<_, String>(0)?, include_mentions).is_some() {
                projected = true;
                break;
            }
        }
    }
    // BM25 は一致した行だけでなく索引全体の文書長と語の頻度にも依存する。
    // 札や除外する言及がある作品だけ、検索中のメモリに可視文字の索引を作る。
    let index = if projected {
        let memory = Connection::open_in_memory()?;
        let tokenizer = if english {
            "porter unicode61"
        } else {
            "trigram"
        };
        memory.execute_batch(&format!(
            "PRAGMA temp_store=MEMORY; BEGIN;
            CREATE VIRTUAL TABLE visible USING fts5(title, body, tags, content='', tokenize='{tokenizer}')"
        ))?;
        Some(memory)
    } else {
        None
    };
    let mut hits = Vec::new();
    let mut pending = std::collections::BTreeMap::new();
    let mut like = conn.prepare("SELECT ?1 LIKE ?2")?;
    let mut insert = index
        .as_ref()
        .map(|db| {
            db.prepare("INSERT INTO visible(rowid, title, body, tags) VALUES (?1, ?2, ?3, ?4)")
        })
        .transpose()?;
    let fts = if english {
        "snippets_fts_en"
    } else {
        "snippets_fts"
    };
    let (sql, pattern) = if short {
        let (candidate, pattern) = if ordinary_filter.is_some() {
            ("title LIKE ?2 OR content LIKE ?2", format!("%{query}%"))
        } else {
            let literal = query
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            ("title LIKE ?2 ESCAPE '\\' OR content LIKE ?2 ESCAPE '\\' OR tags_cache LIKE ?2 ESCAPE '\\'", format!("%{literal}%"))
        };
        (format!("SELECT id, title, content, COALESCE(tags_cache,''), COALESCE(({candidate}), 0) AS hit
            FROM snippets WHERE project_id = ?1 AND (hit OR {candidates})"), pattern)
    } else if projected {
        // 通常行の採否は元の索引の MATCH。札のある行は可視索引で採否も決める。
        (
            format!(
                "SELECT id, title, content, COALESCE(tags_cache,''),
            rowid IN (SELECT rowid FROM {fts} WHERE {fts} MATCH ?2), rowid
            FROM snippets WHERE project_id = ?1 ORDER BY rowid"
            ),
            expression.clone(),
        )
    } else {
        (format!("SELECT s.id, s.title, s.content, COALESCE(s.tags_cache,''), 1 FROM {fts}
            JOIN snippets s ON s.rowid = {fts}.rowid WHERE s.project_id = ?1 AND {fts} MATCH ?2 ORDER BY rank"), expression.clone())
    };
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([project, &pattern])?;
    while let Some(row) = rows.next()? {
        if !projected && hits.len() >= limit as usize {
            break;
        }
        let title: String = row.get(1)?;
        let raw: String = row.get(2)?;
        let cache: String = row.get(3)?;
        let text = snippet_search_text(&raw, include_mentions);
        let tags = snippet_tag_names(&cache);
        let require_match = !short && text.as_ref().is_some_and(|t| t.labeled);
        let keep = if require_match {
            // 語幹一致も含め、後段の可視 MATCH で確定する。LIKE では補わない。
            projected
        } else if let Some(SnippetText { body, .. }) = &text {
            if include_mentions && short {
                // 画面の短い検索語では % と _ も文字どおりに照合する。
                let literal = query.to_ascii_lowercase();
                [&title, body]
                    .into_iter()
                    .chain(&tags)
                    .any(|field| field.to_ascii_lowercase().contains(&literal))
            } else {
                matches_snippet(&mut like, query, &title, body, &tags)?
            }
        } else {
            row.get::<_, bool>(4)?
                && ordinary_filter.is_none_or(|allow| allow(query, &title, &raw, &tags))
        };
        if let Some(insert) = &mut insert {
            let names = text.as_ref().map(|_| tags.join("\n"));
            let rowid: i64 = row.get(5)?;
            insert.execute(rusqlite::params![
                rowid,
                title,
                text.as_ref().map_or(&raw, |t| &t.body),
                names.as_ref().unwrap_or(&cache)
            ])?;
            if keep {
                pending.insert(rowid, (require_match, (row.get(0)?, title, cache)));
            }
        } else if keep {
            hits.push((row.get(0)?, title, cache));
        }
    }
    if let Some(index) = &index {
        let mut rank = index
            .prepare("SELECT rowid FROM visible WHERE visible MATCH ?1 ORDER BY rank, rowid")?;
        let mut scores = rank.query([expression])?;
        while hits.len() < limit as usize {
            let Some(score) = scores.next()? else { break };
            if let Some((_, hit)) = pending.remove(&score.get::<_, i64>(0)?) {
                hits.push(hit);
            }
        }
        // ワイルドカードなど、可視文字にだけ一致した行は同順位として挿入順に並べる。
        hits.extend(
            pending
                .into_values()
                .filter_map(|(require_match, hit)| (!require_match).then_some(hit))
                .take(limit as usize - hits.len()),
        );
    }
    drop(rows);
    if let Some(snapshot) = snapshot {
        snapshot.commit()?;
    }
    Ok(hits)
}

/// Repopulate the English FTS tables and refresh both Codex tokenizers.
pub fn rebuild_en_fts_sql(conn: &Connection) -> rusqlite::Result<()> {
    crate::codex_fts::rebuild_codex_fts(conn)?;
    rebuild_en_fts_for_migration(conn, false)
}

pub(super) fn rebuild_en_fts_for_migration(
    conn: &Connection,
    legacy_codex: bool,
) -> rusqlite::Result<()> {
    if legacy_codex {
        conn.execute_batch(
            "DELETE FROM codex_fts_en;
             INSERT INTO codex_fts_en(rowid, name, aliases, summary, tags_cache, content)
               SELECT rowid, COALESCE(name,''), COALESCE(aliases,''), COALESCE(summary,''), COALESCE(tags_cache,''), COALESCE(content,'')
               FROM codex_entries
               WHERE project_id IN (SELECT id FROM projects WHERE language LIKE 'en%');",
        )?;
    }
    conn.execute_batch(
        "DELETE FROM snippets_fts_en;
         INSERT INTO snippets_fts_en(rowid, title, content, tags_cache)
           SELECT rowid, COALESCE(title,''), COALESCE(content,''), COALESCE(tags_cache,'')
           FROM snippets
           WHERE project_id IN (SELECT id FROM projects WHERE language LIKE 'en%');

         DELETE FROM tree_nodes_fts_en;
         INSERT INTO tree_nodes_fts_en(rowid, title, content)
           SELECT rowid, COALESCE(title,''), COALESCE(content,'')
           FROM tree_nodes
           WHERE project_id IN (SELECT id FROM projects WHERE language LIKE 'en%');

         DELETE FROM post_effect_annotations_fts_en;
         INSERT INTO post_effect_annotations_fts_en(rowid, content)
           SELECT rowid, COALESCE(content,'')
           FROM post_effect_annotations
           WHERE project_id IN (SELECT id FROM projects WHERE language LIKE 'en%');

         DELETE FROM chat_messages_fts_en;
         INSERT INTO chat_messages_fts_en(rowid, content)
           SELECT rowid, COALESCE(content,'')
           FROM chat_messages
           WHERE session_id IN (
             SELECT id FROM chat_sessions
             WHERE project_id IN (SELECT id FROM projects WHERE language LIKE 'en%')
           );",
    )
}

#[cfg(test)]
mod tests {
    use super::{register_summary_plain, to_fts_match, Database};
    use crate::test_support::current_schema_memory;
    use grimodex_core::summary_document::summary_doc_from_plain;

    #[test]
    fn summary_plain_sql_preserves_plain_text_and_null() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        register_summary_plain(&conn).unwrap();
        register_summary_plain(&conn).unwrap();
        let plain = "テストの概要\n別の段落";
        let doc = summary_doc_from_plain(plain);
        let (legacy, document, null): (String, String, Option<String>) = conn
            .query_row(
                "SELECT grimodex_summary_plain(?1), grimodex_summary_plain(?2), grimodex_summary_plain(NULL)",
                rusqlite::params![plain, doc],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(legacy, plain);
        assert_eq!(document, plain);
        assert_eq!(null, None);
    }

    #[test]
    fn short_codex_fts_matches_plain_summary_not_json_keys() {
        let db = current_schema_memory().unwrap();
        let marked_doc = serde_json::json!({
            "type": "doc", "content": [{"type": "paragraph", "content": [
                {"type": "text", "text": "概", "marks": [{"type": "authorship", "attrs": {"source": "human"}}]},
                {"type": "text", "text": "要"}
            ]}]
        });
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name, summary) VALUES
                 ('doc', 'default-project', 'character', '項目甲', ?1),
                 ('plain', 'default-project', 'character', '項目乙', '平文のテスト')",
                [marked_doc.to_string()],
            )?;
            Ok(())
        })
        .unwrap();

        for scope in ["codex", "all"] {
            for (query, id) in [("概要", "doc"), ("平文", "plain")] {
                let hits = db.search_fts("default-project", query, scope, 1).unwrap();
                assert_eq!(ids(&hits), [id], "{scope}: {query}");
            }
            // Full JSON keys take the MATCH arm; use prefixes to exercise LIKE.
            for query in ["pa", "ty"] {
                assert!(
                    db.search_fts("default-project", query, scope, 20)
                        .unwrap()
                        .is_empty(),
                    "{scope}: {query}"
                );
            }
        }
    }

    #[test]
    fn codex_fts_excerpts_are_plain_in_like_and_match() {
        let db = current_schema_memory().unwrap();
        let plain = "テストの概要\n別の段落";
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name, summary)
                 VALUES ('doc', 'default-project', 'character', 'テスト標識', ?1)",
                [summary_doc_from_plain(plain)],
            )?;
            Ok(())
        })
        .unwrap();

        for query in ["標識", "テスト標識"] {
            let hits = db
                .search_fts("default-project", query, "codex", 20)
                .unwrap();
            assert_eq!(ids(&hits), ["doc"], "{query}");
            assert_eq!(hits[0]["excerpt"], plain, "{query}");
        }
    }

    #[test]
    fn quotes_tokens_and_joins_with_or() {
        assert_eq!(to_fts_match("iron crown"), "\"iron\" OR \"crown\"");
    }

    #[test]
    fn neutralizes_fts5_operators() {
        // Commas / hyphens that used to raise "syntax error" / "no such column"
        // now become a valid quoted-token expression.
        assert_eq!(
            to_fts_match("come back, with a final"),
            "\"come\" OR \"back,\" OR \"with\" OR \"final\"",
        );
        assert_eq!(
            to_fts_match("the keeping-room door"),
            "\"the\" OR \"keeping-room\" OR \"door\"",
        );
    }

    #[test]
    fn drops_tokens_shorter_than_three_codepoints() {
        assert_eq!(to_fts_match("a of in"), "");
        assert_eq!(to_fts_match("a lock"), "\"lock\"");
    }

    #[test]
    fn escapes_embedded_double_quotes() {
        assert_eq!(to_fts_match("say \"hi\""), "\"say\" OR \"\"\"hi\"\"\"");
    }

    #[test]
    fn chat_history_search_is_project_scoped_and_excludes_system_messages() {
        let db = current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects (id, title, language, created_at, updated_at)
                   VALUES ('other-project', 'Other', 'ja', '2025-01-01', '2025-01-01');
                 INSERT INTO chat_sessions
                   (id, project_id, title, created_at, updated_at)
                   VALUES
                   ('session-local', 'default-project', 'Local chat', '2025-01-01', '2025-01-02'),
                   ('session-other', 'other-project', 'Other chat', '2025-01-01', '2025-01-02');
                 INSERT INTO chat_messages
                   (id, session_id, role, content, created_at)
                   VALUES
                   ('message-local', 'session-local', 'user', 'The moonstone opened the gate.', '2025-01-01'),
                   ('message-system', 'session-local', 'system', 'moonstone system prompt', '2025-01-01'),
                   ('message-other', 'session-other', 'assistant', 'moonstone from another project', '2025-01-01');",
            )?;
            Ok(())
        })
        .expect("seed chat history");

        let rows = db
            .search_fts("default-project", "moonstone", "chat_history", 50)
            .expect("search chat history");

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["msg_id"], "message-local");
        assert_eq!(rows[0]["session_id"], "session-local");
        assert_eq!(rows[0]["session_title"], "Local chat");
        assert_eq!(rows[0]["role"], "user");
        assert_eq!(rows[0]["content"], "The moonstone opened the gate.");
        assert_eq!(rows[0]["session_updated_at"], "2025-01-02");
        assert_eq!(rows[0]["node_id"], serde_json::Value::Null);
        assert_eq!(rows[0]["codex_anchor_id"], serde_json::Value::Null);
        assert_eq!(rows[0]["snippet_anchor_id"], serde_json::Value::Null);
        assert!(
            rows[0]["highlighted_content"]
                .as_str()
                .is_some_and(|content| content.contains('\u{1}') && content.contains('\u{2}')),
            "the read model should preserve FTS highlight markers",
        );
    }

    /// 場面の検索の fixture。project `lp`（language は引数）に、archived の場面 3 件と
    /// live の場面 2 件を同じ語で置く。archived を rank の上位（語が多く本文が短い）に、
    /// live を下位（語が 1 回で本文が長い）にして、`LIMIT` が archived で埋まる形にする。
    /// 別の project `other` にも同じ語の場面を 1 件置く（project の分離の確認）。
    fn seed_scene_search(db: &Database, language: &str, word: &str) {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title, language, created_at, updated_at)
                   VALUES ('lp', 'Live', ?1, '2025-01-01', '2025-01-01'),
                          ('other', 'Other', ?1, '2025-01-01', '2025-01-01')",
                [language],
            )?;
            let filler = "padding ".repeat(40);
            for (id, project, content) in [
                ("arch-1", "lp", format!("{word} {word} {word}")),
                ("arch-2", "lp", format!("{word} {word}")),
                ("arch-3", "lp", format!("{word} {word} {word} {word}")),
                ("live-1", "lp", format!("{word} {filler}")),
                ("live-2", "lp", format!("{filler} {word} {filler}")),
                ("other-1", "other", format!("{word} {word} {word}")),
            ] {
                conn.execute(
                    "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
                       VALUES (?1, ?2, 'scene', ?1, ?3)",
                    rusqlite::params![id, project, content],
                )?;
            }
            conn.execute(
                "UPDATE tree_nodes SET archived_at = '2026-01-01T00:00:00Z'
                   WHERE id IN ('arch-1', 'arch-2', 'arch-3')",
                [],
            )?;
            Ok(())
        })
        .expect("seed scenes");
    }

    fn ids(rows: &[serde_json::Value]) -> Vec<String> {
        rows.iter()
            .map(|row| row["id"].as_str().expect("id").to_string())
            .collect()
    }

    fn sorted(mut v: Vec<String>) -> Vec<String> {
        v.sort();
        v
    }

    // 特性試験（scope = scenes・all は archived の場面も返す。この PR は変えない）。

    #[test]
    fn scenes_scope_returns_archived_scenes_on_the_fts_arm() {
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "lighthouse");
        let rows = db
            .search_fts("lp", "lighthouse", "scenes", 50)
            .expect("search scenes");
        assert_eq!(
            sorted(ids(&rows)),
            ["arch-1", "arch-2", "arch-3", "live-1", "live-2"],
        );
    }

    #[test]
    fn scenes_scope_returns_archived_scenes_on_the_like_arm() {
        let db = current_schema_memory().expect("current-schema fixture");
        // 3 codepoint 未満の語は LIKE の arm に落ちる。
        seed_scene_search(&db, "ja", "灯台");
        let rows = db
            .search_fts("lp", "灯台", "scenes", 50)
            .expect("search scenes");
        assert_eq!(
            sorted(ids(&rows)),
            ["arch-1", "arch-2", "arch-3", "live-1", "live-2"],
        );
    }

    #[test]
    fn scenes_scope_returns_archived_scenes_on_the_en_fts_arm() {
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "en", "lighthouse");
        let rows = db
            .search_fts("lp", "lighthouse", "scenes", 50)
            .expect("search scenes");
        assert_eq!(
            sorted(ids(&rows)),
            ["arch-1", "arch-2", "arch-3", "live-1", "live-2"],
        );
    }

    #[test]
    fn scenes_scope_limit_is_filled_by_archived_scenes_that_rank_above_live_ones() {
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "lighthouse");
        let rows = db
            .search_fts("lp", "lighthouse", "scenes", 2)
            .expect("search scenes");
        // archived の 3 件が rank の上位で、LIMIT 2 は archived だけで埋まる（live は 0 件）。
        assert_eq!(rows.len(), 2);
        assert!(
            ids(&rows).iter().all(|id| id.starts_with("arch-")),
            "{:?}",
            ids(&rows),
        );
    }

    #[test]
    fn all_scope_returns_archived_scenes() {
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "lighthouse");
        let rows = db
            .search_fts("lp", "lighthouse", "all", 50)
            .expect("search all");
        assert_eq!(
            sorted(ids(&rows)),
            ["arch-1", "arch-2", "arch-3", "live-1", "live-2"],
        );
    }

    #[test]
    fn an_unknown_scope_answers_an_empty_list_not_an_error() {
        // 不明な scope を拒む分岐は無い（他の呼び手の前提。scenes_live の綴りの違いは
        // 空の結果になる）。この PR は変えない。
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "lighthouse");
        let rows = db
            .search_fts("lp", "lighthouse", "scenes_liv", 50)
            .expect("search unknown scope");
        assert!(rows.is_empty());
    }

    // scenes_live：archived の場面だけを SQL で除く（LIMIT の前）。

    fn live_ids(db: &Database, query: &str, limit: u32) -> Vec<String> {
        ids(&db
            .search_fts("lp", query, "scenes_live", limit)
            .expect("search scenes_live"))
    }

    #[test]
    fn scenes_live_drops_archived_scenes_on_the_fts_arm() {
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "lighthouse");
        assert_eq!(
            sorted(live_ids(&db, "lighthouse", 50)),
            ["live-1", "live-2"]
        );
    }

    #[test]
    fn scenes_live_drops_archived_scenes_on_the_like_arm() {
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "灯台");
        assert_eq!(sorted(live_ids(&db, "灯台", 50)), ["live-1", "live-2"]);
    }

    #[test]
    fn scenes_live_drops_archived_scenes_on_the_en_fts_arm() {
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "en", "lighthouse");
        assert_eq!(
            sorted(live_ids(&db, "lighthouse", 50)),
            ["live-1", "live-2"]
        );
    }

    #[test]
    fn scenes_live_limit_takes_the_top_live_scenes_when_archived_ones_rank_above() {
        // archived の 3 件が rank の上位。LIMIT が archived を除く前に効くと live は 0 件に
        // なる。除いた後に効くので live の上位 2 件が返る。FTS の arm の ja・en の両表と、
        // LIKE の arm（rank が無い。rowid の順で archived が先に並ぶ形）で確かめる。
        for (language, word) in [("ja", "lighthouse"), ("en", "lighthouse"), ("ja", "灯台")] {
            let db = current_schema_memory().expect("current-schema fixture");
            seed_scene_search(&db, language, word);
            assert_eq!(
                sorted(live_ids(&db, word, 2)),
                ["live-1", "live-2"],
                "{language} {word}",
            );
            assert_eq!(live_ids(&db, word, 1).len(), 1, "{language} {word}");
        }
    }

    #[test]
    fn scenes_live_ranks_the_live_scenes_in_the_same_order_as_scenes() {
        // live の中の順は scenes と同じ（絞りは順を変えない）。
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "lighthouse");
        let all_scenes = ids(&db
            .search_fts("lp", "lighthouse", "scenes", 50)
            .expect("search scenes"));
        let expected: Vec<String> = all_scenes
            .into_iter()
            .filter(|id| id.starts_with("live-"))
            .collect();
        assert_eq!(live_ids(&db, "lighthouse", 50), expected);
    }

    #[test]
    fn scenes_live_keeps_projects_apart() {
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "lighthouse");
        let live = live_ids(&db, "lighthouse", 50);
        assert!(!live.iter().any(|id| id == "other-1"));
        let other = ids(&db
            .search_fts("other", "lighthouse", "scenes_live", 50)
            .expect("search other"));
        assert_eq!(other, ["other-1"]);
    }

    #[test]
    fn scenes_live_keeps_a_live_scene_under_an_archived_folder() {
        // 行単位：場面自身の archived_at だけを見る。祖先の folder が archived でも、
        // 場面が live なら出る（core の search_scenes と同じ）。
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "lighthouse");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, archived_at)
                   VALUES ('folder-a', 'lp', 'folder', 'Folder', '2026-01-01T00:00:00Z')",
                [],
            )?;
            conn.execute(
                "UPDATE tree_nodes SET parent_id = 'folder-a' WHERE id = 'live-1'",
                [],
            )?;
            Ok(())
        })
        .expect("move live-1 under an archived folder");
        assert_eq!(
            sorted(live_ids(&db, "lighthouse", 50)),
            ["live-1", "live-2"]
        );
    }

    #[test]
    fn scenes_and_all_stay_unchanged_after_scenes_live_exists() {
        let db = current_schema_memory().expect("current-schema fixture");
        seed_scene_search(&db, "ja", "lighthouse");
        for scope in ["scenes", "all"] {
            let rows = db
                .search_fts("lp", "lighthouse", scope, 50)
                .expect("search");
            assert_eq!(
                sorted(ids(&rows)),
                ["arch-1", "arch-2", "arch-3", "live-1", "live-2"],
                "{scope}",
            );
        }
    }

    #[test]
    fn ui_scopes_match_mentions_only_in_the_snippet_branch() {
        let db = current_schema_memory().unwrap();
        seed_scene_search(&db, "ja", "needle");
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"INSERT INTO codex_entries (id, project_id, type, name)
                   VALUES ('c', 'lp', 'character', 'needle');
                   INSERT INTO snippets (id, project_id, title, content) VALUES
                   ('m', 'lp', '題', '<p><span data-type="mention">@needle</span></p>'),
                   ('other-m', 'other', '題', '<p><span data-type="mention">@needle</span></p>');"#,
            )?;
            Ok(())
        })
        .unwrap();
        for query in ["needle", "ne"] {
            let search = |scope| db.search_fts("lp", query, scope, 50).unwrap();
            let snippets = search("snippets_ui");
            assert_eq!(ids(&snippets), ["m"]);
            assert!(search("snippets").is_empty());
            let mut expected = search("all");
            assert_eq!(expected.len(), 6);
            assert!(expected.iter().all(|row| row["sourceType"] != "snippet"));
            expected.extend(snippets);
            assert_eq!(search("all_ui"), expected);
        }
        for literal in ["%", "_"] {
            assert!(db
                .search_fts("lp", literal, "snippets_ui", 50)
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn snippet_search_matches_semantic_link_text() {
        let db = current_schema_memory().unwrap();
        seed_scene_search(&db, "ja", "unrelated");
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"INSERT INTO snippets (id, project_id, title, content) VALUES
                   ('link', 'lp', '題', '<p><span data-codex-semantic-link="" data-codex-entry-label="旧名札">文</span></p>'),
                   ('long', 'lp', '題', '<p><span data-codex-entry-label="旧名札">本文中</span></p>'),
                   ('plain', 'lp', '題', '<p>旧名札</p>'),
                   ('split', 'lp', '見出し', '<p>明<span data-codex-entry-label="旧名札">日</span>へ</p>'),
                   ('mixed', 'other', '題', '<p><span data-type="mention">@needle</span><span data-codex-entry-label="%_">別</span></p>');"#,
            )?;
            Ok(())
        })
        .unwrap();
        for scope in ["snippets", "snippets_ui", "all", "all_ui"] {
            let search = |query| ids(&db.search_fts("lp", query, scope, 50).unwrap());
            assert_eq!(search("旧名札"), ["plain"], "{scope}");
            assert_eq!(search("旧名"), ["plain"], "{scope}");
            assert_eq!(sorted(search("文")), ["link", "long"], "{scope}");
            assert_eq!(search("本文中"), ["long"], "{scope}");
            for query in ["明日", "明日へ", "見出し"] {
                assert_eq!(search(query), ["split"], "{scope}: {query}");
            }
            assert_eq!(
                ids(&db.search_fts("lp", "旧名", scope, 1).unwrap()),
                ["plain"]
            );
            let mixed = |query| ids(&db.search_fts("other", query, scope, 50).unwrap());
            if scope.ends_with("_ui") {
                assert_eq!(mixed("needle"), ["mixed"]);
                assert!(mixed("%_").is_empty());
            } else {
                assert!(mixed("needle").is_empty());
            }
        }
    }

    #[test]
    fn snippet_search_requires_visible_label_row_candidates() {
        for label in ["旧名札", "別人名"] {
            let db = current_schema_memory().unwrap();
            seed_scene_search(&db, "ja", "unrelated");
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO snippets (id, project_id, title, content) VALUES ('a', 'lp', '題', ?1)",
                    [format!(r#"<p><span data-codex-entry-label="{label}">文章です</span></p>"#)],
                )?;
                Ok(())
            }).unwrap();
            for scope in ["snippets", "snippets_ui", "all", "all_ui"] {
                let search = |query| ids(&db.search_fts("lp", query, scope, 50).unwrap());
                for query in [
                    "旧名札 %",
                    "旧名札 文",
                    "魔法使い 文",
                    "旧名札 ___",
                    "旧名札",
                    "旧名",
                    "札\"",
                    "\"旧名札",
                ] {
                    assert!(search(query).is_empty(), "{scope}: {query} / {label}");
                }
                assert_eq!(search("文章です"), ["a"]);
                assert_eq!(search("文"), ["a"]);
            }
        }
    }

    #[test]
    fn snippet_search_ranks_without_label_values() {
        for label in ["別人名".to_string(), "needle".repeat(20)] {
            let db = current_schema_memory().unwrap();
            seed_scene_search(&db, "ja", "unrelated");
            db.with_conn(|conn| {
                for (id, name) in [("a", "別人名"), ("b", &label)] {
                    conn.execute(
                        "INSERT INTO snippets (id, project_id, title, content) VALUES (?1, 'lp', '題', ?2)",
                        [id, &format!(r#"<p><span data-codex-entry-label="{name}">needle</span></p>"#)],
                    )?;
                }
                Ok(())
            }).unwrap();
            for scope in ["snippets", "snippets_ui", "all", "all_ui"] {
                let search = |limit| ids(&db.search_fts("lp", "needle", scope, limit).unwrap());
                assert_eq!(search(50), ["a", "b"], "{scope}: {label}");
                assert_eq!(search(1), ["a"], "{scope}: {label}");
            }
        }
    }

    #[test]
    fn snippet_search_stems_visible_link_text() {
        let db = current_schema_memory().unwrap();
        seed_scene_search(&db, "en", "unrelated");
        db.with_conn(|conn| {
            conn.execute_batch(
                r#"INSERT INTO snippets (id, project_id, title, content) VALUES
                   ('a', 'lp', 'Title', '<p>She was <span data-codex-entry-label="Ann">running</span> to the door.</p>'),
                   ('b', 'lp', 'Title', '<p><span data-codex-entry-label="running">Ann</span> to the door.</p>'),
                   ('a2', 'other', 'Title', '<p>She was <span data-codex-entry-label="runs">running</span> to the door.</p>');"#,
            )?;
            Ok(())
        }).unwrap();
        for scope in ["snippets_ui", "all_ui", "snippets", "all"] {
            for query in ["runs", "runs to"] {
                let search = |project| ids(&db.search_fts(project, query, scope, 50).unwrap());
                assert_eq!(search("lp"), ["a"], "{scope}: {query}");
                assert_eq!(search("other"), ["a2"], "{scope}: {query}");
            }
        }
    }

    #[test]
    fn snippet_search_filters_before_limit_and_ranks_without_mentions() {
        let db = current_schema_memory().unwrap();
        seed_scene_search(&db, "ja", "needle");
        db.with_conn(|conn| {
            for id in ["c1", "c2"] {
                conn.execute(
                    "INSERT INTO codex_entries (id, project_id, type, name) VALUES (?1, 'lp', 'character', ?2)",
                    [id, &format!("needle {id}")],
                )?;
            }
            Ok(())
        }).unwrap();
        let search = |scope, query, limit| db.search_fts("lp", query, scope, limit).unwrap();
        let others = |limit| {
            search("all", "needle", limit)
                .into_iter()
                .filter(|row| row["sourceType"] != "snippet")
                .collect::<Vec<_>>()
        };
        let before = [others(1), others(50)];
        assert_eq!(before[0].len(), 2);
        assert_eq!(before[1].len(), 7);
        for label in ["needle".repeat(40), "別".into()] {
            db.with_conn(|conn| {
                conn.execute("DELETE FROM snippets WHERE project_id = 'lp'", [])?;
                let span = format!(r#"<span data-type="mention" data-id="h" data-label="{label}">@{label}</span>"#);
                let mut insert = conn.prepare("INSERT INTO snippets (id, project_id, title, content) VALUES (?1, 'lp', '題', ?2)")?;
                for i in 0..55 {
                    insert.execute([format!("m{i}"), format!("<p>{span}</p>")])?;
                }
                insert.execute(["a", &format!("<p>needle{span}</p>")])?;
                insert.execute(["b", "<p>needle<span data-type=\"mention\">別</span></p>"])?;
                Ok(())
            }).unwrap();
            for query in ["needle", "ne", "n__dle"] {
                assert_eq!(ids(&search("snippets", query, 100)), ["a", "b"], "{query}");
                assert_eq!(ids(&search("snippets", query, 1)), ["a"], "{query}");
            }
            assert_eq!([others(1), others(50)], before);
        }
    }

    #[test]
    fn snippet_search_omits_nested_and_incomplete_mentions() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../../electron/shared/readDomain/lib/mentionSpanCases.json"
        ))
        .unwrap();
        for case in cases {
            let raw = case["input"].as_str().unwrap();
            if raw.contains("秘密") || raw.contains("@secret-name") || raw.contains("@場面</p>")
            {
                let text = super::snippet_search_text(raw, false).expect(raw).body;
                assert!(
                    !text.contains("秘密") && !text.contains("secret-name"),
                    "{raw}"
                );
                assert!(
                    !text.contains("@場面")
                        || case["rust_expected"].as_str().unwrap().contains("@場面"),
                    "{raw}"
                );
            }
        }
    }

    #[test]
    fn snippet_search_keeps_ordinary_fts_hits_and_limit() {
        let db = current_schema_memory().unwrap();
        seed_scene_search(&db, "en", "unrelated");
        db.with_conn(|conn| {
            for i in 0..55 {
                conn.execute(
                    "INSERT INTO snippets (id, project_id, title, content) VALUES (?1, 'lp', 'Title', ?2)",
                    rusqlite::params![format!("s{i}"), "running ".repeat(i + 1)],
                )?;
            }
            Ok(())
        }).unwrap();
        let search = || ids(&db.search_fts("lp", "runs", "snippets", 100).unwrap());
        let before = search();
        assert_eq!(before.len(), 50);
        assert_eq!(before[0], "s54");
        for scope in ["snippets_ui", "all_ui"] {
            for limit in [0, 1, 100] {
                let rows = db.search_fts("lp", "runs", scope, limit).unwrap();
                assert_eq!(ids(&rows), before[..limit.min(50) as usize]);
            }
        }
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO snippets (id, project_id, title, content) VALUES ('m', 'lp', 'Title', ?1)",
                [r#"<p><span data-type="mention">runs</span>running</p>"#],
            )?;
            Ok(())
        }).unwrap();
        assert_eq!(search(), before);
    }

    #[test]
    fn short_codex_and_snippet_search_preserves_tags_cache_matches() {
        let db = current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_entries
                   (id, project_id, type, name, tags_cache)
                   VALUES
                   ('tagged-codex', 'default-project', 'character', 'Name', '[{\"name\":\"狐\"}]');
                 INSERT INTO snippets
                   (id, project_id, title, content, tags_cache)
                   VALUES
                   ('tagged-snippet', 'default-project', 'Title', '{}', '[{\"name\":\"星\"}]');",
            )?;
            Ok(())
        })
        .expect("seed tagged rows");

        let codex = db
            .search_fts("default-project", "狐", "codex", 50)
            .expect("search codex tag");
        let snippets = db
            .search_fts("default-project", "星", "snippets", 50)
            .expect("search snippet tag");

        assert_eq!(codex.len(), 1);
        assert_eq!(codex[0]["id"], "tagged-codex");
        assert_eq!(snippets.len(), 1);
        assert_eq!(snippets[0]["id"], "tagged-snippet");
    }
}
