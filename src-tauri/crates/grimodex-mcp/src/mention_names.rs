//! 読み取りの出力で、言及を「今の名前」に替えるための名前の表。
//!
//! 見せてよいかは、項目そのものを読む道具と同じ条件で決める（項目は `CODEX_BASE_VISIBLE`、
//! 場面は `archived_at IS NULL` と `NODE_AI_VISIBLE`）。条件を新しく書かない。
//! 条件に合わない物、無い物、別の作品の物は空にする（名前を出さない）。
//! 言及を 1 件ずつ引かず、読む文字列の全部から id を集めて、まとめて引く。

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};

use rusqlite::{params_from_iter, Connection};
use serde_json::{json, Value};

use crate::convert::prosemirror_to_markdown;
use crate::db::{CODEX_BASE_VISIBLE, NODE_AI_VISIBLE};
use crate::tools::mention_spans::strip_mentions_with;
use crate::tools::snippets::{is_stored_html, snippet_html_text_named};

/// 一度に引く id の数（SQL の変数の上限より小さく保つ）。
const CHUNK: usize = 400;

#[derive(Default)]
pub(crate) struct MentionNames {
    /// (場面か, id) → 見せてよい今の名前。
    names: HashMap<(bool, String), String>,
}

impl MentionNames {
    /// 読む文字列の全部から言及の id を集め、作品の中でまとめて引く。
    /// 名前は補いなので、引けなくても読み取りは止めず、その言及を空にする。
    pub(crate) fn load(conn: &Connection, project_id: &str, texts: &[&str]) -> Self {
        let refs: RefCell<HashSet<(String, bool)>> = RefCell::new(HashSet::new());
        for text in texts {
            collect_refs(text, &refs);
        }
        let refs: Vec<(String, bool)> = refs.into_inner().into_iter().collect();
        let mut names = HashMap::new();
        for chunk in refs.chunks(CHUNK) {
            for scene in [true, false] {
                if let Err(error) = load_chunk(conn, project_id, chunk, scene, &mut names) {
                    tracing::warn!(scene, "mention names could not be read: {error}");
                }
            }
        }
        Self { names }
    }

    /// 言及の今の名前。見せてはいけない・無い・引けなかった物は None（空にする）。
    pub(crate) fn lookup(&self, id: &str, scene: bool) -> Option<String> {
        self.names.get(&(scene, id.to_string())).cloned()
    }

    /// doc JSON の中の言及の節を、「@今の名前」の文字に替える。替えられない節は取り除く。
    pub(crate) fn resolve_doc(&self, value: &mut Value) {
        let Some(children) = value.get_mut("content").and_then(Value::as_array_mut) else {
            return;
        };
        let old = std::mem::take(children);
        let mut next = Vec::with_capacity(old.len());
        for mut child in old {
            if child.get("type").and_then(Value::as_str) == Some("mention") {
                if let Some(name) =
                    mention_ref(&child).and_then(|(id, scene)| self.lookup(&id, scene))
                {
                    next.push(json!({ "type": "text", "text": format!("@{name}") }));
                }
                continue;
            }
            self.resolve_doc(&mut child);
            next.push(child);
        }
        *children = next;
    }

    /// doc JSON は Markdown、旧形式の HTML は断片と同じ平文で読む。
    pub(crate) fn body_markdown(&self, raw: String) -> String {
        match serde_json::from_str::<Value>(&raw) {
            Ok(mut doc) => {
                self.resolve_doc(&mut doc);
                prosemirror_to_markdown(&doc)
            }
            Err(_) if is_html_body(&raw) => snippet_html_text_named(&raw, Some(self)),
            Err(_) => raw,
        }
    }

    /// 保存された HTML の言及を「@今の名前」に替える（替えられない物は空）。
    pub(crate) fn resolve_html(&self, html: &str) -> String {
        strip_mentions_with(
            html,
            Some(&|id, scene| {
                // この後に HTML として読まれるので、名前の中の記号をタグや参照にしない。
                self.lookup(id, scene).map(|name| {
                    name.replace('&', "&amp;")
                        .replace('<', "&lt;")
                        .replace('>', "&gt;")
                        .replace('"', "&quot;")
                        .replace('\'', "&#39;")
                })
            }),
        )
        .html
    }
}

/// doc の言及の節（type が mention）の (id, 場面か)。
fn mention_ref(node: &Value) -> Option<(String, bool)> {
    let attrs = node.get("attrs")?;
    let id = attrs.get("id").and_then(Value::as_str)?.to_string();
    let scene = attrs.get("kind").and_then(Value::as_str) == Some("scene");
    Some((id, scene))
}

/// ブロックで始まらない本文は、断片の読み取りが言及と認めた span がある時だけ HTML。
fn is_html_body(text: &str) -> bool {
    if is_stored_html(text) {
        return true;
    }
    if text.trim_start().starts_with('{') || !text.contains('<') {
        return false;
    }
    let found = Cell::new(false);
    strip_mentions_with(
        text,
        Some(&|_, _| {
            found.set(true);
            None
        }),
    );
    found.get()
}

/// 文字列の中の言及の (id, 場面か) を集める。doc JSON と保存された HTML の両方を読む。
fn collect_refs(text: &str, refs: &RefCell<HashSet<(String, bool)>>) {
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        if value.is_object() {
            collect_doc_refs(&value, refs);
        }
        return;
    }
    if is_html_body(text) {
        strip_mentions_with(
            text,
            Some(&|id, scene| {
                refs.borrow_mut().insert((id.to_string(), scene));
                None
            }),
        );
    }
}

fn collect_doc_refs(node: &Value, refs: &RefCell<HashSet<(String, bool)>>) {
    if node.get("type").and_then(Value::as_str) == Some("mention") {
        if let Some(found) = mention_ref(node) {
            refs.borrow_mut().insert(found);
        }
    }
    if let Some(children) = node.get("content").and_then(Value::as_array) {
        for child in children {
            collect_doc_refs(child, refs);
        }
    }
}

#[cfg(test)]
thread_local! {
    /// 名前を引いた問い合わせの数（まとめて引いていることを試験で確かめる）。
    pub(crate) static QUERIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// 場面・ノートは tree_nodes、項目は codex_entries から引く。
fn load_chunk(
    conn: &Connection,
    project_id: &str,
    refs: &[(String, bool)],
    scene: bool,
    names: &mut HashMap<(bool, String), String>,
) -> rusqlite::Result<()> {
    let ids: Vec<&str> = refs
        .iter()
        .filter(|(_, is_scene)| *is_scene == scene)
        .map(|(id, _)| id.as_str())
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    #[cfg(test)]
    QUERIES.with(|count| count.set(count.get() + 1));
    let marks = placeholders(ids.len());
    let sql = if scene {
        format!(
            "SELECT tn.id, tn.title FROM tree_nodes tn
             WHERE tn.project_id = ? AND tn.id IN ({marks})
               AND tn.archived_at IS NULL AND {NODE_AI_VISIBLE}"
        )
    } else {
        format!(
            "SELECT e.id, e.name FROM codex_entries e
             WHERE e.project_id = ? AND e.id IN ({marks}) AND {CODEX_BASE_VISIBLE}"
        )
    };
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(std::iter::once(project_id).chain(ids)))?;
    while let Some(row) = rows.next()? {
        // 読めない値（文字列でない名前など）の行は、その言及だけを空にする。
        if let (Ok(id), Ok(name)) = (row.get::<_, String>(0), row.get::<_, String>(1)) {
            if !name.is_empty() {
                names.insert((scene, id), name);
            }
        }
    }
    Ok(())
}

fn placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tests::make_simple_db;

    /// 見せてよい項目・場面、非表示の項目、別作品の項目、アーカイブの場面を置く。
    fn fixture() -> Connection {
        let conn = make_simple_db();
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('p1', 'Novel'), ('p2', 'Other');
             INSERT INTO codex_types (id, project_id, slug, label) VALUES
                ('c', 'p1', 'character', 'Character'), ('c2', 'p2', 'character', 'Character');
             INSERT INTO codex_entries (id, project_id, name, type, context_mode) VALUES
                ('shown', 'p1', '今の名', 'character', 'always'),
                ('hid', 'p1', '秘密', 'character', 'hidden'),
                ('marks', 'p1', 'A<b>&amp;', 'character', 'mentioned'),
                ('other', 'p2', '他作品', 'character', 'always');
             INSERT INTO tree_nodes (id, project_id, node_type, title, status) VALUES
                ('scene1', 'p1', 'scene', '今の場面', 'draft'),
                ('scene2', 'p1', 'scene', '保管の場面', 'draft'),
                ('note1', 'p1', 'note', '今のノート', 'draft'),
                ('note2', 'p1', 'note', '秘密のノート', 'draft');
             UPDATE tree_nodes SET context_mode = 'suppress' WHERE id = 'note1';
             UPDATE tree_nodes SET context_mode = 'hidden' WHERE id = 'note2';
             UPDATE tree_nodes SET archived_at = 1 WHERE id = 'scene2';",
        )
        .unwrap();
        conn
    }

    fn html_mention(id: &str, kind: &str, old: &str) -> String {
        format!(
            r#"<p>前<span data-type="mention" data-kind="{kind}" data-id="{id}" data-label="{old}">@{old}</span>後</p>"#
        )
    }

    #[test]
    fn doc_body_markdown_keeps_ruby_breaks_and_mentions() {
        let doc = json!({"type":"doc", "content":[
            {"type":"paragraph", "content":[
                {"type":"text", "text":"前"},
                {"type":"mention", "attrs":{"id":"shown", "label":"旧名"}},
                {"type":"ruby", "attrs":{"base":"港", "annotation":"みなと"}},
                {"type":"hardBreak"},
                {"type":"mention", "attrs":{"id":"scene1", "kind":"scene"}},
                {"type":"text", "text":"後"}
            ]},
            {"type":"paragraph"},
            {"type":"sceneBeat", "content":[{"type":"text", "text":"拍"}]}
        ]})
        .to_string();
        let names = MentionNames::load(&fixture(), "p1", &[&doc]);
        assert_eq!(
            names.body_markdown(doc),
            "前@今の名{港|みなと}\n@今の場面後\n"
        );
        for value in ["2024", "{}"] {
            assert_eq!(names.body_markdown(value.into()), "");
        }
    }

    #[test]
    fn html_body_markdown_uses_snippet_text_and_current_titles() {
        let conn = fixture();
        let html = "  <h2>題</h2><ul><li><ruby>海<rt>うみ</rt></ruby><br>\
                    <span data-id='marks' data-type = 'mention'>旧</span>\
                    <SPAN DATA-TYPE='mention' data-kind='scene' data-id='scene1'>旧題</SPAN>\
                    <span data-type='mention' data-id='hid'>未完</li></ul>";
        let names = MentionNames::load(&conn, "p1", &[html]);
        assert_eq!(
            names.body_markdown(html.into()),
            "  題\n海\n@A<b>&amp;@今の場面\n"
        );
        assert_eq!(names.body_markdown("<p>前<br>後</p>".into()), "前\n後\n");
        for text in [
            "<span と書いた",
            "「<x> は記号」",
            "<span>mention</span>",
            "",
        ] {
            assert_eq!(names.body_markdown(text.into()), text);
        }
    }

    #[test]
    fn html_body_markdown_hides_mentions_it_cannot_read() {
        let conn = fixture();
        let hidden = r#"<span data-type="mention" data-id="hid">@未完</span>"#;
        for (html, expected) in [
            (
                "前<span data-type=mention data-id=hid>@未完</span>後".to_string(),
                "前",
            ),
            (format!("前<span class=mention>x</span>{hidden}後"), "前"),
            (
                "前<span x\" data-type=\"mention\" data-id=\"hid\">@未完</span>後".to_string(),
                "前",
            ),
            (format!("前<span title='{hidden}'>x</span>後"), "前x後"),
        ] {
            let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
            assert_eq!(names.body_markdown(html), expected);
        }
    }

    #[test]
    fn a_visible_entry_mention_uses_the_current_name() {
        let conn = fixture();
        let html = html_mention("shown", "codex", "旧名");
        let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
        assert_eq!(names.resolve_html(&html), "<p>前@今の名後</p>");
    }

    #[test]
    fn a_name_that_cannot_be_read_by_the_entry_tool_is_empty_without_a_marker() {
        // 非表示・別作品・存在しない id・アーカイブの場面は、言及でも名前を出さず、前後を詰めない。
        let conn = fixture();
        for (id, kind) in [
            ("hid", "codex"),
            ("other", "codex"),
            ("gone", "codex"),
            ("scene2", "scene"),
            ("note2", "scene"),
        ] {
            let html = html_mention(id, kind, "旧名");
            let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
            assert_eq!(names.resolve_html(&html), "<p>前後</p>", "{id}");
        }
    }

    #[test]
    fn a_scene_mention_uses_the_current_title() {
        let conn = fixture();
        let html = html_mention("scene1", "scene", "旧題");
        let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
        assert_eq!(names.resolve_html(&html), "<p>前@今の場面後</p>");
    }

    #[test]
    fn a_manual_note_mention_uses_the_current_title() {
        let conn = fixture();
        let html = html_mention("note1", "scene", "旧題");
        let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
        assert_eq!(names.resolve_html(&html), "<p>前@今のノート後</p>");
    }

    #[test]
    fn markup_in_a_name_stays_text() {
        let conn = fixture();
        let html = html_mention("marks", "codex", "旧名");
        let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
        let text = crate::tools::snippets::snippet_html_text_named(&html, Some(&names));
        assert_eq!(text.trim_end(), "前@A<b>&amp;後");
    }

    #[test]
    fn a_doc_mention_uses_the_same_rule() {
        let conn = fixture();
        let doc = json!({"type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": "前"},
            {"type": "mention", "attrs": {"id": "shown", "kind": "codex", "label": "旧名"}},
            {"type": "mention", "attrs": {"id": "hid", "kind": "codex", "label": "秘密"}},
            {"type": "text", "text": "後"}
        ]}]});
        let text = doc.to_string();
        let names = MentionNames::load(&conn, "p1", &[text.as_str()]);
        let mut resolved = doc.clone();
        names.resolve_doc(&mut resolved);
        assert_eq!(
            resolved["content"][0]["content"],
            json!([
                {"type": "text", "text": "前"},
                {"type": "text", "text": "@今の名"},
                {"type": "text", "text": "後"}
            ])
        );
    }

    #[test]
    fn names_are_loaded_in_one_batch_for_all_texts() {
        // 多数の文字列から id を集めても、表の値は同じ（一覧の本文の全部をまとめて引く）。
        let conn = fixture();
        let a = html_mention("shown", "codex", "旧");
        let b = html_mention("scene1", "scene", "旧");
        let names = MentionNames::load(&conn, "p1", &[a.as_str(), b.as_str()]);
        assert_eq!(names.lookup("shown", false).as_deref(), Some("今の名"));
        assert_eq!(names.lookup("scene1", true).as_deref(), Some("今の場面"));
        assert_eq!(names.lookup("hid", false), None);
    }

    #[test]
    fn a_closing_bracket_in_a_name_does_not_end_earlier_markup() {
        let conn = fixture();
        conn.execute(
            "UPDATE codex_entries SET name = 'a-->b' WHERE id = 'shown'",
            [],
        )
        .unwrap();
        let mention = r#"<span data-type="mention" data-id="shown">@旧</span>"#;
        for (html, expected) in [
            (format!("<p>x<y {mention} 後</p>"), "x<y @a-->b 後"),
            (format!("<p>前<!-- メモ {mention} 隠し -->後</p>"), "前後"),
        ] {
            let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
            let text = crate::tools::snippets::snippet_html_text_named(&html, Some(&names));
            assert_eq!(text.trim_end(), expected);
        }
    }

    #[test]
    fn quotes_in_a_name_do_not_join_later_markup() {
        let conn = fixture();
        let mention = r#"<span data-type="mention" data-id="shown">@旧</span>"#;
        for (name, quote) in [("O'Brien", '\''), ("O\"Brien", '"')] {
            conn.execute(
                "UPDATE codex_entries SET name = ?1 WHERE id = 'shown'",
                [name],
            )
            .unwrap();
            let html = format!("<p>x<y {mention} 後</p><p>it{quote}s > 次</p>");
            let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
            let text = crate::tools::snippets::snippet_html_text_named(&html, Some(&names));
            assert_eq!(text.trim_end(), format!("x<y @{name} 後\nit{quote}s > 次"));
        }
    }

    #[test]
    fn nested_and_unclosed_mentions_leave_no_hidden_text() {
        let conn = fixture();
        let hidden = r#"<span data-type="mention" data-id="hid">@秘密</span>"#;
        for (html, expected) in [
            (
                format!(
                    r#"<p>前<span data-type="mention" data-kind="scene" data-id="scene1">旧{hidden}題</span>後</p>"#
                ),
                "前@今の場面後",
            ),
            (
                r#"<p>前<span data-type="mention" data-id="hid">@秘密</p>"#.to_string(),
                "前",
            ),
        ] {
            let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
            let text = crate::tools::snippets::snippet_html_text_named(&html, Some(&names));
            assert_eq!(text.trim_end(), expected);
        }
    }

    #[test]
    fn an_unreadable_name_empties_only_its_own_mention() {
        let conn = fixture();
        conn.execute(
            "UPDATE codex_entries SET name = x'ff' WHERE id = 'marks'",
            [],
        )
        .unwrap();
        let bad = html_mention("marks", "codex", "旧名");
        let good = html_mention("shown", "codex", "旧名");
        let names = MentionNames::load(&conn, "p1", &[bad.as_str(), good.as_str()]);
        assert_eq!(names.resolve_html(&bad), "<p>前後</p>");
        assert_eq!(names.resolve_html(&good), "<p>前@今の名後</p>");
    }

    #[test]
    fn a_database_without_the_visibility_column_keeps_reading() {
        // context_mode の無い古い DB では、場面の名前は引けないが、項目の名前と読み取りは続く。
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE tree_nodes (id TEXT, project_id TEXT, node_type TEXT, title TEXT, archived_at INTEGER);
             CREATE TABLE codex_entries (id TEXT, project_id TEXT, name TEXT, context_mode TEXT);
             INSERT INTO tree_nodes VALUES ('scene1', 'p1', 'scene', '今の場面', NULL);
             INSERT INTO codex_entries VALUES ('shown', 'p1', '今の名', 'always');",
        )
        .unwrap();
        let scene = html_mention("scene1", "scene", "旧題");
        let entry = html_mention("shown", "codex", "旧名");
        let names = MentionNames::load(&conn, "p1", &[scene.as_str(), entry.as_str()]);
        assert_eq!(names.resolve_html(&scene), "<p>前後</p>");
        assert_eq!(names.resolve_html(&entry), "<p>前@今の名後</p>");
    }

    #[test]
    fn more_ids_than_one_query_holds_are_all_found() {
        let conn = fixture();
        let count = CHUNK + 50;
        let html: String = (0..count)
            .map(|n| {
                conn.execute(
                    "INSERT INTO codex_entries (id, project_id, name, type, context_mode)
                     VALUES (?1, 'p1', ?1, 'character', 'always')",
                    [format!("e{n}")],
                )
                .unwrap();
                html_mention(&format!("e{n}"), "codex", "旧")
            })
            .collect();
        let names = MentionNames::load(&conn, "p1", &[html.as_str()]);
        assert!((0..count).all(|n| names.lookup(&format!("e{n}"), false).is_some()));
    }
}
