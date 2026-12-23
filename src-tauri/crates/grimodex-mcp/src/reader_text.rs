use crate::convert::prosemirror_to_markdown;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// 言及が指す表の種類。項目（codex）と場面（scene）は、題を引く表を分ける。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MentionKind {
    Codex,
    Scene,
}

/// 言及の属性から、指す種類と id を読む。kind が無いか "codex" は項目、"scene" は場面。
/// それ以外（null や未知の値）は、どの表も引かない。
fn mention_target(attrs: &Value) -> Option<(MentionKind, &str)> {
    let kind = match attrs.get("kind") {
        None => MentionKind::Codex,
        Some(kind) if kind == "codex" => MentionKind::Codex,
        Some(kind) if kind == "scene" => MentionKind::Scene,
        Some(_) => return None,
    };
    attrs["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(|id| (kind, id))
}

fn mention_text(kind: MentionKind, id: &str, names: &MentionNames) -> String {
    let table = match kind {
        MentionKind::Codex => &names.codex,
        MentionKind::Scene => &names.scene,
    };
    match table.get(id) {
        Some(name) if !name.is_empty() => format!("@{name}"),
        _ => String::new(),
    }
}

/// 本文の言及が指す id。項目と場面は別の集合にする。
#[derive(Debug, Default)]
pub(crate) struct MentionIds {
    pub(crate) codex: HashSet<String>,
    pub(crate) scene: HashSet<String>,
}

impl MentionIds {
    fn insert(&mut self, kind: MentionKind, id: &str) {
        match kind {
            MentionKind::Codex => {
                self.codex.insert(id.to_owned());
            }
            MentionKind::Scene => {
                self.scene.insert(id.to_owned());
            }
        }
    }
}

/// 言及の表示名。項目の名前と場面の題は別の表で、kind で引き分ける。
#[derive(Debug, Default)]
pub(crate) struct MentionNames {
    pub(crate) codex: HashMap<String, String>,
    pub(crate) scene: HashMap<String, String>,
}

fn body_start(raw: &str) -> &str {
    raw.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

// ノード名が Unicode エスケープで保存されている場合も見落とさない。
fn may_contain_mention(raw: &str) -> bool {
    raw.contains("mention") || raw.contains("\\u00")
}

pub(crate) fn mention_ids<'a>(docs: impl Iterator<Item = &'a str>) -> MentionIds {
    let mut ids = MentionIds::default();
    for raw in docs {
        if is_mention_html(raw) {
            let _ = html_text(raw, |kind, id| {
                ids.insert(kind, id);
                String::new()
            });
        }
        if !body_start(raw).starts_with('{') || !may_contain_mention(raw) {
            continue;
        }
        let Ok(doc) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        if doc["type"] != "doc" {
            continue;
        }
        let mut pending = vec![&doc];
        while let Some(node) = pending.pop() {
            if node["type"] == "mention" {
                if let Some((kind, id)) = mention_target(&node["attrs"]) {
                    ids.insert(kind, id);
                }
            } else if let Some(children) = node["content"].as_array() {
                pending.extend(children);
            }
        }
    }
    ids
}

/// 言及が指す項目の名前と場面の題を、同じ作品の中で AI に見せてよいものだけ読む。
pub(crate) fn load_mention_names(
    conn: &rusqlite::Connection,
    project_id: &str,
    ids: &MentionIds,
) -> anyhow::Result<MentionNames> {
    Ok(MentionNames {
        codex: crate::db::visible_mention_names(conn, project_id, &ids.codex)?,
        scene: crate::db::visible_scene_titles(conn, project_id, &ids.scene)?,
    })
}

// 共通変換が扱えないエディタの node だけを、読み取り用の doc 上で置き換える。
fn normalize_reader_nodes(doc: &mut Value, names: &MentionNames) {
    let mut pending = vec![doc];
    while let Some(node) = pending.pop() {
        match node["type"].as_str() {
            Some("mention") => {
                let text = mention_target(&node["attrs"])
                    .map(|(kind, id)| mention_text(kind, id, names))
                    .unwrap_or_default();
                *node = serde_json::json!({ "type": "text", "text": text });
            }
            Some("sceneBeat") => node["type"] = "paragraph".into(),
            _ => {}
        }
        if let Some(children) = node.get_mut("content").and_then(Value::as_array_mut) {
            pending.extend(children);
        }
    }
}

fn has_mention(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(has_mention),
        Value::Object(fields) => value["type"] == "mention" || fields.values().any(has_mention),
        _ => false,
    }
}

// JSON のキーと値は ASCII の Unicode エスケープでも保存できる。
fn strip_json_word<'a>(raw: &'a str, word: &str) -> Option<&'a str> {
    let mut rest = raw.strip_prefix('"')?;
    for letter in word.chars() {
        rest = if let Some(hex) = rest.strip_prefix("\\u00") {
            if u8::from_str_radix(hex.get(..2)?, 16).ok()? != letter as u8 {
                return None;
            }
            &hex[2..]
        } else {
            rest.strip_prefix(letter)?
        };
    }
    rest.strip_prefix('"')
}

fn has_node_shape(raw: &str, entry_body: bool) -> bool {
    raw.match_indices('"').any(|(i, _)| {
        let Some(value) = strip_json_word(&raw[i..], "type")
            .and_then(|tail| tail.trim_start().strip_prefix(':'))
        else {
            return false;
        };
        let value = value.trim_start();
        strip_json_word(value, "mention").is_some()
            || (entry_body && strip_json_word(value, "doc").is_some())
    })
}

pub(crate) fn entry_text(raw: &str, names: &MentionNames) -> String {
    if raw == "{}" {
        return String::new();
    }
    read_text(raw, names, true)
}

pub(crate) fn doc_text(raw: &str, names: &MentionNames) -> String {
    read_text(raw, names, false)
}

fn read_text(raw: &str, names: &MentionNames, entry_body: bool) -> String {
    if is_stored_html(raw) || is_mention_html(raw) {
        return html_text(raw, |kind, id| mention_text(kind, id, names)).unwrap_or_default();
    }
    if !body_start(raw).starts_with(['{', '[']) {
        return raw.to_owned();
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(mut doc) if doc["type"] == "doc" => {
            normalize_reader_nodes(&mut doc, names);
            prosemirror_to_markdown(&doc)
        }
        // 形が壊れた文書や深さ制限を超えた文書でも、言及の属性は返さない。
        // 項目の本文は、文書でない JSON（オブジェクト・配列）も中身を返さない（TS の parseStoredBody と同じ）。
        Ok(other) if entry_body || has_mention(&other) => String::new(),
        Err(_) if has_node_shape(raw, entry_body) => String::new(),
        _ => raw.to_owned(),
    }
}

pub(crate) fn snippet_text(raw: &str, names: &MentionNames) -> String {
    if raw == "{}" || raw.trim().is_empty() {
        return String::new();
    }
    if is_stored_html(raw) && !is_mention_html(raw) {
        return html_text(raw, |kind, id| mention_text(kind, id, names))
            .unwrap_or_else(|| raw.to_owned());
    }
    doc_text(raw, names)
}

// storedBodyText.ts の STORED_HTML_START と同じく、保存値の先頭で判定する。
fn is_stored_html(raw: &str) -> bool {
    raw.strip_prefix('<').map(tag_name).is_some_and(|name| {
        is_text_block(name) || matches!(name, "ul" | "ol" | "table" | "hr")
    })
}

// 名前の途中に次のタグが続いても、探す範囲は TS の tagNameAt と同じく有限にする。
fn tag_name(tag: &str) -> &str {
    let end = tag
        .bytes()
        .take(16)
        .position(|b| b.is_ascii_whitespace() || matches!(b, b'/' | b'>'));
    end.map_or("", |i| &tag[..i])
}

fn is_text_block(name: &str) -> bool {
    matches!(
        name,
        "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote" | "div" | "pre"
    )
}

fn is_block_end(name: &str) -> bool {
    is_text_block(name) || matches!(name, "li" | "tr" | "td" | "th")
}

// 属性値の引用符内の '>' では切らない。タグ本体と残りを返す。
fn split_tag(tag: &str) -> Option<(&str, &str)> {
    let mut quote = None;
    let mut after_equals = false;
    for (i, byte) in tag.bytes().enumerate() {
        if let Some(q) = quote {
            if byte == q {
                quote = None;
            }
        } else if byte == b'>' {
            return Some(tag.split_at(i + 1));
        } else if after_equals && matches!(byte, b'\'' | b'"') {
            quote = Some(byte);
            after_equals = false;
        } else if !byte.is_ascii_whitespace() {
            after_equals = byte == b'=';
        }
    }
    None
}

fn skip_contents<'a>(html: &'a str, name: &str) -> Option<&'a str> {
    let annotation = matches!(name, "rt" | "rp");
    for (i, _) in html.match_indices("</") {
        let tag = &html[i + 2..];
        let close = tag_name(tag).to_ascii_lowercase();
        if annotation && (close == "ruby" || is_block_end(&close)) {
            // 注釈の閉じタグが省略された場合、外側の閉じタグは本文側で読む。
            return Some(&html[i..]);
        }
        if close == name || (annotation && matches!(close.as_str(), "rt" | "rp")) {
            return Some(split_tag(tag)?.1);
        }
    }
    None
}

fn read_reference(tail: &str) -> Option<(char, &str)> {
    // 最長は #x + 10 桁 + ';'。不明な参照では '&' だけを本文として消費する。
    let end = tail.bytes().take(13).position(|b| b == b';')?;
    let ch = match &tail[..end] {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        reference => {
            let number = reference.strip_prefix('#')?;
            let (digits, radix) = match number.strip_prefix(['x', 'X']) {
                Some(hex) => (hex, 16),
                None => (number, 10),
            };
            if digits.is_empty() || digits.len() > 10 {
                return None;
            }
            let mut value = 0u32;
            for digit in digits.chars() {
                value = value
                    .saturating_mul(radix)
                    .saturating_add(digit.to_digit(radix)?);
            }
            char::from_u32(value)
                .filter(|&c| c != '\0')
                .unwrap_or(char::REPLACEMENT_CHARACTER)
        }
    };
    Some((ch, &tail[end + 1..]))
}

fn is_mention_html(raw: &str) -> bool {
    if !body_start(raw).starts_with('<') {
        return false;
    }
    let lower = raw.to_ascii_lowercase();
    lower.contains("<span") && may_have_mention_span(&lower)
}

fn may_have_mention_span(raw: &str) -> bool {
    raw.contains("data-entry-id")
        || (raw.contains("mention")
            && ["class", "data-type"].iter().any(|key| {
                raw.match_indices(key)
                    .any(|(i, _)| raw[i + key.len()..].trim_start().starts_with('='))
            }))
}

// 保存時の引用符付き属性だけを読む。ラベル内の文字を別の属性として扱わない。
fn span_attrs(tag: &str) -> Option<HashMap<String, &str>> {
    let mut rest = tag[4..].strip_suffix('>')?.trim();
    let mut attrs = HashMap::new();
    while !rest.is_empty() {
        let (key, value) = rest.split_once('=')?;
        let value = value.trim_start();
        let quote = value.chars().next()?;
        if !matches!(quote, '\'' | '"') {
            return None;
        }
        let (value, tail) = value[1..].split_once(quote)?;
        let key = key.trim_end().to_ascii_lowercase();
        if key.contains(char::is_whitespace) || attrs.insert(key, value).is_some() {
            return None;
        }
        rest = tail.trim_start();
    }
    Some(attrs)
}

// storedBodyText.ts の htmlText と同じ前方走査。言及は保存された表示文字を読み飛ばす。
fn html_text(
    mut html: &str,
    mut mention: impl FnMut(MentionKind, &str) -> String,
) -> Option<String> {
    let original = html;
    let mut has_mention = false;
    let mut out = String::with_capacity(html.len());
    while let Some(i) = html.find(['<', '&']) {
        out.push_str(&html[..i]);
        let tail = &html[i + 1..];
        if html.as_bytes()[i] == b'&' {
            let (ch, rest) = read_reference(tail).unwrap_or(('&', tail));
            out.push(ch);
            html = rest;
            continue;
        }
        if tail.starts_with("!--") {
            // <!--> と <!---> も空コメントなので最初の '-' から探す。
            html = tail[1..].split_once("-->")?.1;
            continue;
        }
        let tag = tail.strip_prefix('/').unwrap_or(tail);
        if !tag.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) {
            if tail.starts_with(['!', '?', '/']) {
                html = tail.split_once('>')?.1;
            } else {
                out.push('<');
                html = tail;
            }
            continue;
        }
        let (tag, rest) = split_tag(tag)?;
        html = rest;
        let name = tag_name(tag).to_ascii_lowercase();
        let block = if tail.starts_with('/') {
            is_block_end(&name)
        } else {
            match name.as_str() {
                "br" => {
                    out.push('\n');
                    continue;
                }
                "hr" => true,
                "span" if may_have_mention_span(&tag.to_ascii_lowercase()) => {
                    let attrs = span_attrs(tag)?;
                    if attrs.get("data-type") == Some(&"mention")
                        || attrs.contains_key("data-entry-id")
                        || attrs
                            .get("class")
                            .is_some_and(|s| s.split_ascii_whitespace().any(|c| c == "mention"))
                    {
                        has_mention = true;
                        // 言及は文字だけを含む atom。閉じタグを特定できない時は文書を返さない。
                        let (_, close) = html.split_once('<')?;
                        html = close.strip_prefix("/span>")?;
                        let entry = attrs.get("data-entry-id");
                        if let Some(id) = attrs.get("data-id").or(entry) {
                            let kind = match attrs.get("data-kind") {
                                None => Some(MentionKind::Codex),
                                Some(kind) if *kind == "codex" => Some(MentionKind::Codex),
                                Some(kind) if *kind == "scene" => Some(MentionKind::Scene),
                                Some(_) => None,
                            };
                            if let Some(kind) = kind {
                                if !id.is_empty() && entry.is_none_or(|other| other == id) {
                                    out.push_str(&mention(kind, id));
                                }
                            }
                        }
                    }
                    false
                }
                "rt" | "rp" | "script" | "style" => {
                    html = skip_contents(html, &name)?;
                    false
                }
                "div" if tag.contains("scene-break") => {
                    html = skip_contents(html, &name)?;
                    true
                }
                _ => false,
            }
        };
        if block && !out.ends_with('\n') {
            out.push('\n');
        }
    }
    if !has_mention && !is_stored_html(original) {
        return Some(original.to_owned());
    }
    out.push_str(html);
    if out.ends_with('\n') {
        out.pop();
    }
    Some(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{html_text, HashMap, MentionNames};

    fn visible_names() -> MentionNames {
        MentionNames {
            codex: HashMap::from([
                ("MARK_ID".into(), "現在名".into()),
                ("MARK_ENTRY".into(), "現在名".into()),
            ]),
            scene: HashMap::new(),
        }
    }

    fn doc_text(raw: &str) -> String {
        super::doc_text(raw, &visible_names())
    }

    fn snippet_text(raw: &str) -> String {
        super::snippet_text(raw, &visible_names())
    }

    // mcpSnippetHtmlFixture.test.ts の保存前の doc、serializeSnippet、preview の順。
    pub(crate) const MARKED_DOC: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"太字","marks":[{"type":"bold"},{"type":"authorship","attrs":{"source":"ai","model":"MARK_MODEL","chatMessageId":"MARK_CHAT","traceId":"MARK_TRACE","timestamp":"MARK_TS"}}]},{"type":"hardBreak"},{"type":"text","text":"斜体","marks":[{"type":"italic"}]}]},{"type":"paragraph","content":[{"type":"text","text":"参照","marks":[{"type":"link","attrs":{"href":"https://example.invalid/a"}}]}]}]}"#;
    pub(crate) const MARKED_HTML: &str = r#"<p><strong><span data-authorship="ai" source="ai" timestamp="MARK_TS" model="MARK_MODEL" chatmessageid="MARK_CHAT" traceid="MARK_TRACE" manualoverride="false">太字</span></strong><br><em>斜体</em></p><p><a target="_blank" rel="noopener noreferrer" href="https://example.invalid/a">参照</a></p>"#;
    pub(crate) const MARKED_TEXT: &str = "太字\n斜体\n参照";

    #[test]
    fn marked_html_keeps_lines_without_decoration_or_metadata() {
        let body = snippet_text(MARKED_HTML);
        assert_eq!(body, MARKED_TEXT);
        assert_no_metadata(&body);
        assert!(!body.contains('<') && !body.contains("**"));
    }

    #[test]
    fn saved_snippets_match_editor_previews() {
        for (doc, html, text) in [
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"前"}]},{"type":"paragraph","content":[]},{"type":"paragraph","content":[{"type":"text","text":"後"}]}]}"#,
                "<p>前</p><p></p><p>後</p>",
                "前\n後",
            ),
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"上"},{"type":"hardBreak"},{"type":"text","text":"下"}]}]}"#,
                "<p>上<br>下</p>",
                "上\n下",
            ),
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"太","marks":[{"type":"bold"}]},{"type":"text","text":"斜","marks":[{"type":"italic"}]}]}]}"#,
                "<p><strong>太</strong><em>斜</em></p>",
                "太斜",
            ),
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"下","marks":[{"type":"underline"}]},{"type":"text","text":"消","marks":[{"type":"strike"}]}]}]}"#,
                "<p><u>下</u><s>消</s></p>",
                "下消",
            ),
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a & b","marks":[{"type":"code"}]}]}]}"#,
                "<p><code>a &amp; b</code></p>",
                "a & b",
            ),
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"参照","marks":[{"type":"link","attrs":{"href":"https://example.invalid/a"}}]}]}]}"#,
                r#"<p><a target="_blank" rel="noopener noreferrer" href="https://example.invalid/a">参照</a></p>"#,
                "参照",
            ),
            (
                r#"{"type":"doc","content":[{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"章"}]},{"type":"paragraph","content":[{"type":"text","text":"本文"}]}]}"#,
                "<h2>章</h2><p>本文</p>",
                "章\n本文",
            ),
            (
                r#"{"type":"doc","content":[{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"甲"}]}]},{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"乙"}]}]}]}]}"#,
                r#"<ul class="tight" data-tight="true"><li><p>甲</p></li><li><p>乙</p></li></ul>"#,
                "甲\n乙",
            ),
            (
                r#"{"type":"doc","content":[{"type":"orderedList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"一"}]}]},{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"二"}]}]}]}]}"#,
                r#"<ol class="tight" data-tight="true"><li><p>一</p></li><li><p>二</p></li></ol>"#,
                "一\n二",
            ),
            (
                r#"{"type":"doc","content":[{"type":"blockquote","content":[{"type":"paragraph","content":[{"type":"text","text":"引用"}]}]},{"type":"paragraph","content":[{"type":"text","text":"続き"}]}]}"#,
                "<blockquote><p>引用</p></blockquote><p>続き</p>",
                "引用\n続き",
            ),
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}}]}]}"#,
                r#"<p><ruby base="漢字" annotation="かんじ" data-base="漢字" data-annotation="かんじ">漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby></p>"#,
                "漢字",
            ),
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"強調","marks":[{"type":"emphasisDots"}]}]}]}"#,
                r#"<p><span class="emphasis-dots">強調</span></p>"#,
                "強調",
            ),
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"A & B < C > D\u00a0E"}]}]}"#,
                "<p>A &amp; B &lt; C &gt; D&nbsp;E</p>",
                "A & B < C > D\u{a0}E",
            ),
            (
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"記録","marks":[{"type":"authorship","attrs":{"source":"ai","model":"MARK_MODEL","chatMessageId":"MARK_CHAT","traceId":"MARK_TRACE","timestamp":"MARK_TS"}}]}]}]}"#,
                r#"<p><span data-authorship="ai" source="ai" timestamp="MARK_TS" model="MARK_MODEL" chatmessageid="MARK_CHAT" traceid="MARK_TRACE" manualoverride="false">記録</span></p>"#,
                "記録",
            ),
        ] {
            let parsed = serde_json::from_str(doc).unwrap();
            assert_eq!(snippet_text(html), text, "{html}");
            assert_eq!(
                snippet_text(doc),
                crate::convert::prosemirror_to_markdown(&parsed)
            );
        }
    }

    fn assert_no_metadata(value: &str) {
        let lower = value.to_ascii_lowercase();
        for forbidden in [
            "\"type\"",
            "\"attrs\"",
            "\"content\"",
            "mark_",
            "data-",
            "chatmessageid",
            "traceid",
            "timestamp",
            "model=",
            "source=",
        ] {
            assert!(!lower.contains(forbidden), "{forbidden}: {value}");
        }
    }

    pub(crate) fn assert_markdown(value: &str) {
        assert_eq!(value, "**太字**\n*斜体*\n[参照](https://example.invalid/a)");
        assert_no_metadata(value);
    }

    #[test]
    fn docs_and_snippets_read_markdown_and_stored_html() {
        assert_markdown(&doc_text(MARKED_DOC));
        assert_markdown(&snippet_text(MARKED_DOC));
        assert_eq!(doc_text(MARKED_HTML), MARKED_TEXT);
        for raw in ["{}", "", " \t\n"] {
            assert_eq!(doc_text(raw), raw);
            assert_eq!(snippet_text(raw), "");
        }
    }

    pub(crate) const MENTION_DOC: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"text","text":"前","marks":[{"type":"authorship","attrs":{"source":"ai","model":"MARK_MODEL","chatMessageId":"MARK_CHAT","traceId":"MARK_TRACE","timestamp":"MARK_TS"}}]},
        {"type":"mention","attrs":{"id":"MARK_ID","label":"旧名","role":"actor","summary":"概要","details":"詳細"}},
        {"type":"mention","attrs":{"id":"MARK_ID","kind":"scene","label":"場面"}},
        {"type":"mention","attrs":{"id":"MARK_HIDDEN","label":"非公開"}},
        {"type":"mention","attrs":{"id":"MARK_PHASE","label":"時期"}},
        {"type":"mention","attrs":{"id":"MARK_UNKNOWN","label":"不明な時期"}},
        {"type":"mention","attrs":{"id":"MARK_FOREIGN","label":"別作品"}},
        {"type":"mention","attrs":{"id":"MARK_DELETED","label":"削除済み"}},
        {"type":"mention","attrs":{"id":"MARK_MISSING","label":"未登録"}},
        {"type":"mention","attrs":{"label":"識別子なし"}},
        {"type":"mention","attrs":{"id":"MARK_NO_LABEL"}},
        {"type":"mention","attrs":{"id":"MARK_NULL","label":null}},
        {"type":"mention","attrs":{"id":"MARK_EMPTY","label":""}},
        {"type":"text","text":"後"}
    ]}]}"#;

    pub(crate) fn seed_mention_targets(conn: &rusqlite::Connection) {
        conn.execute_batch(
            "INSERT INTO codex_entries (id, project_id, name, context_mode) VALUES
                ('MARK_ID', 'p1', '現在名', 'mentioned'),
                ('MARK_HIDDEN', 'p1', '基本非公開', 'hidden'),
                ('MARK_PHASE', 'p1', '子', 'always'),
                ('suppress', 'p1', '抑制', 'suppress'),
                ('released', 'p1', '解除', 'hidden'),
                ('unknown-base', 'p1', '不明', 'unknown'),
                ('MARK_UNKNOWN', 'p1', '判定不能', 'always'),
                ('MARK_FOREIGN', 'p2', '他作品', 'always'),
                ('MARK_DELETED', 'p1', '削除前', 'always');
             DELETE FROM codex_entries WHERE id = 'MARK_DELETED';
             INSERT INTO codex_entry_phases (id, entry_id, context_mode_override) VALUES
                ('hidden', 'MARK_PHASE', 'hidden'),
                ('release', 'released', 'mentioned'),
                ('unknown', 'MARK_UNKNOWN', 'unknown');",
        )
        .unwrap();
    }

    #[test]
    fn phase_and_snippet_docs_keep_only_visible_mention_names_in_place() {
        assert_eq!(
            [doc_text(MENTION_DOC), snippet_text(MENTION_DOC)],
            ["前@現在名後"; 2]
        );
    }

    fn scene_names() -> MentionNames {
        MentionNames {
            codex: HashMap::from([("S1".into(), "項目名".into())]),
            scene: HashMap::from([("S1".into(), "場面の題".into())]),
        }
    }

    #[test]
    fn scene_mentions_read_only_the_scene_titles() {
        let names = scene_names();
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"mention","attrs":{"id":"S1","kind":"scene","label":"旧題"}},
            {"type":"text","text":"・"},
            {"type":"mention","attrs":{"id":"S1","kind":"codex","label":"旧名"}},
            {"type":"text","text":"・"},
            {"type":"mention","attrs":{"id":"S2","kind":"scene","label":"項目の id"}},
            {"type":"text","text":"・"},
            {"type":"mention","attrs":{"id":"S1","kind":"項目の種類","label":"未知"}}
        ]}]}"#;
        assert_eq!(
            [
                super::doc_text(doc, &names),
                super::snippet_text(doc, &names)
            ],
            ["@場面の題・@項目名・・"; 2]
        );
    }

    #[test]
    fn scene_html_mentions_follow_data_kind() {
        let names = scene_names();
        for (html, expected) in [
            (
                r#"<p><span DATA-TYPE="mention" DATA-ID="S1">旧</span></p>"#,
                "@項目名",
            ),
            (r#"<p><span DATA-ENTRY-ID="other">旧</span></p>"#, ""),
            (
                r#"<span data-label="A>B" data-type="mention" data-id="S1">旧</span>"#,
                "@項目名",
            ),
            (
                r#"<p><span class="mention" data-entry-id="S1" data-kind="scene">@旧題</span></p>"#,
                "@場面の題",
            ),
            (
                r#"<p><span class="mention" data-entry-id="S1">@旧名</span></p>"#,
                "@項目名",
            ),
            (
                r#"<p><span class="mention" data-entry-id="S1" data-kind="項目の種類">@旧名</span></p>"#,
                "",
            ),
            (
                r#"<p><span class="mention" data-entry-id="S1" data-id="S2" data-kind="scene">@旧題</span></p>"#,
                "",
            ),
            (
                r#"<p><span class="mention" data-entry-id="S2" data-kind="scene">@旧題</span></p>"#,
                "",
            ),
        ] {
            assert_eq!(super::snippet_text(html, &names), expected, "{html}");
            assert_eq!(super::doc_text(html, &names), expected, "{html}");
        }
    }

    #[test]
    fn saved_snippet_uses_current_names_and_titles() {
        let html = include_str!("../../../../src/features/snippets/mentionSnippet.fixture.html")
            .trim_end();
        let names = MentionNames {
            codex: HashMap::from([("e2".into(), "現在名".into())]),
            scene: HashMap::from([("s".into(), "今の題".into())]),
        };
        assert_eq!(super::snippet_text(html, &names), "@現在名@今の題が来た");
        assert_eq!(super::doc_text(html, &names), "@現在名@今の題が来た");
    }

    #[test]
    fn mention_ids_keep_codex_and_scene_ids_apart() {
        let docs = [
            r#"{"type":"doc","content":[{"type":"mention","attrs":{"id":"C1"}},{"type":"mention","attrs":{"id":"S1","kind":"scene"}},{"type":"mention","attrs":{"id":"X1","kind":"未知"}}]}"#,
            r#"<p><span class="mention" data-entry-id="C2">@a</span><span class="mention" data-entry-id="S2" data-kind="scene">@b</span></p>"#,
        ];
        let ids = super::mention_ids(docs.iter().copied());
        let mut codex: Vec<String> = ids.codex.into_iter().collect();
        codex.sort();
        let mut scene: Vec<String> = ids.scene.into_iter().collect();
        scene.sort();
        assert_eq!(codex, ["C1", "C2"]);
        assert_eq!(scene, ["S1", "S2"]);
    }

    #[test]
    fn malformed_mentions_do_not_expose_attributes_or_raw_json() {
        for raw in [
            r#"{"type":"doc","content":[null,{"type":"paragraph","content":[{"type":"mention","text":"名前","attrs":{"id":"MARK_HIDDEN","label":"旧名"},"content":[{"type":"text","text":"詳細"}]}]}]}"#,
            r#"{"type":"doc","content":{"type":"mention","attrs":{"id":"MARK_PHASE","label":"旧名"}}}"#,
            r#"{"content":[{"type":"mention","attrs":{"id":"MARK_HIDDEN","label":"旧名"}}]}"#,
            r#"[{"type":"mention","attrs":{"label":"旧名"}}]"#,
            r#"[{"t\u0079pe" : "m\u0065ntion","attrs":{"label":"旧"}}"#,
            concat!(
                "\u{feff}",
                r#"{"type":"doc","content":[{"type":"mention","attrs":{"label":"旧"}}]}"#
            ),
            r#"{"type":"doc","content":[{"type":"mention","attrs":{"label":"旧名"}}"#,
            r#"{"type":"doc","content":[{"type":"mention","attrs":{"label":"\ud800"}}]}"#,
        ] {
            assert_eq!([doc_text(raw), snippet_text(raw)], [""; 2]);
        }
    }

    #[test]
    fn malformed_html_mentions_never_return_stored_labels() {
        for raw in [
            r#"<p><span class="mention" data-entry-id="MARK_HIDDEN">@非公開</p>"#,
            r#"<span class="mention" data-entry-id="MARK_HIDDEN">@非公開</span>"#,
            r#"<p><span class="mention" data-entry-id="MARK_ID" data-id="other">@旧名</span></p>"#,
            r#"<p><span data-type="mention" data-id="MARK_HIDDEN">@非公開</span></p><p"#,
            r#"<p><span class="mention" data-entry-id="MARK_ID" data-label="旧名"#,
            r#"<span data-entry-id="e2" data-label="旧"#,
        ] {
            assert_eq!(snippet_text(raw), "");
        }
    }

    #[test]
    fn phase_and_snippet_docs_keep_scene_beat_inlines_and_boundaries() {
        let doc = r#"{"type":"doc","content":[
            {"type":"paragraph","content":[{"type":"text","text":"前段"}]},
            {"type":"sceneBeat","attrs":{"id":"MARK_ID","model":"MARK_MODEL"},"content":[
                {"type":"text","text":"指示","marks":[{"type":"bold"},{"type":"authorship","attrs":{"source":"ai","model":"MARK_MODEL","chatMessageId":"MARK_CHAT","traceId":"MARK_TRACE","timestamp":"MARK_TS"}}]},
                {"type":"mention","attrs":{"id":"MARK_ENTRY","label":"言及"}},
                {"type":"hardBreak"},
                {"type":"ruby","attrs":{"base":"空","annotation":"そら"}},
                {"type":"text","text":"へ"}
            ]},
            {"type":"paragraph","content":[{"type":"text","text":"後段"}]}
        ]}"#;
        assert_eq!(
            [doc_text(doc), snippet_text(doc)],
            ["前段\n**指示**@現在名\n{空|そら}へ\n後段"; 2]
        );
    }

    #[test]
    fn phase_and_snippet_docs_keep_generated_prose_blocks_and_nested_mentions() {
        let doc = r#"{"type":"doc","content":[
            {"type":"generatedProseBlock","attrs":{"beatId":"MARK_ID"},"content":[
                {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"見出し"}]},
                {"type":"paragraph","content":[{"type":"mention","attrs":{"id":"MARK_ENTRY","label":"人物"}},{"type":"text","text":"の話"}]}
            ]}
        ]}"#;
        assert_eq!(
            [doc_text(doc), snippet_text(doc)],
            ["## 見出し\n@現在名の話"; 2]
        );
    }

    #[test]
    fn deeply_nested_docs_never_fall_back_to_raw_mentions() {
        let beat = r#"{"type":"sceneBeat","content":[{"type":"mention","attrs":{"id":"MARK_ID","kind":"codex","label":"言及"}}]}"#;
        let nested = |depth| {
            let open = r#"{"type":"generatedProseBlock","content":["#.repeat(depth);
            let close = "]}".repeat(depth);
            format!(r#"{{"type":"doc","content":[{open}{beat}{close}]}}"#)
        };
        let too_deep = nested(4096);
        assert!(doc_text(&too_deep).is_empty());
        assert!(snippet_text(&too_deep).is_empty());
        let doc = nested(56);
        assert_eq!([doc_text(&doc), snippet_text(&doc)], ["@現在名"; 2]);
    }

    #[test]
    fn non_docs_and_unreadable_json_stay_verbatim() {
        for raw in [
            "123",
            "true",
            "null",
            "[1]",
            r#"{"a":1}"#,
            r#"{"type":"paragraph"}"#,
            " 選択肢 ",
            "<前> mention の説明 ",
            "[メモ] mention の説明 ",
            r#"{メモ} mention と \u0061"#,
            "<P>上</P>",
            " <p>前</p>",
            "<pre2>後</pre2>",
            "<span>字</span>",
            "<span の書き方と mention の違い",
            "<span の書き方：mention = 言及",
            r#"<span class="mentioned">mention</span>"#,
            r#"{"type":"doc","content":["#,
            r#"{"type":"doc","text":"\ud800"}"#,
        ] {
            assert_eq!(doc_text(raw), raw);
            assert_eq!(snippet_text(raw), raw);
        }
        assert_eq!(snippet_text(r#" {"type":"doc","content":[]} "#), "");
    }

    // 項目の本文は、文書でない JSON と壊れた doc の形を中身として返さない（TS の項目の本文と同じ判定）。
    #[test]
    fn entry_text_hides_non_document_json() {
        for raw in [
            r#"{"type":"doc","#,
            r#"{"t\u0079pe":"doc","content":["#,
            r#"{"a":1}"#,
            "[1]",
            r#"{"type":"paragraph"}"#,
            r#"{"type":"paragraph","content":[{"type":"text","text":"字"}]}"#,
        ] {
            assert_eq!(super::entry_text(raw, &visible_names()), "", "{raw}");
        }
        for raw in [
            "[メモ] mention の説明 ",
            r#"{メモ} mention と \u0061"#,
            "{hello",
            "{{x}}",
        ] {
            assert_eq!(super::entry_text(raw, &visible_names()), raw, "{raw}");
        }
    }

    #[test]
    fn stored_html_start_matches_editor_blocks_and_delimiters() {
        for tag in [
            "p",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "blockquote",
            "ul",
            "ol",
            "pre",
            "table",
            "div",
            "hr",
        ] {
            for sep in [" ", "\t", "\r", "\n", "\x0c", "/", ""] {
                let html = format!("<{tag}{sep}>文");
                let expected = if tag == "hr" { "\n文" } else { "文" };
                assert_eq!(snippet_text(&html), expected, "{html}");
                assert_eq!(doc_text(&html), expected, "{html}");
            }
        }
    }

    // 保存された文字参照は一度だけ復号する。
    #[test]
    fn references_decode_once_and_require_a_semicolon() {
        assert_eq!(
            snippet_text("<p>&amp;&lt;&gt;&quot;&apos;&nbsp;! &amp;lt; &copy; &amp &</p>"),
            "&<>\"'\u{a0}! &lt; &copy; &amp &"
        );
        assert_eq!(
            snippet_text("<p>&#65;&#x1F680;&#X4E00;&#0000000066;&#0;&#xD800;&#1114112;&#xFFFFFFFFFF; &#; &#12 &#00000000065;</p>"),
            "A🚀一B���� &#; &#12 &#00000000065;"
        );
    }

    #[test]
    fn block_ends_collapse_but_breaks_repeat() {
        assert_eq!(snippet_text("<p>上<br><BR/>下</p>"), "上\n\n下");
        assert_eq!(
            snippet_text("<p>甲</p><p></p><div>乙<hr>丙</div><pre>丁</pre>"),
            "甲\n乙\n丙\n丁"
        );
    }

    #[test]
    fn annotations_end_at_rp_rt_ruby_or_block() {
        assert_eq!(
            snippet_text(
                "<p><ruby>字<rp>(</rp><rt><i>じ</i></rt><rp>)</ruby>後<rt>注</p><p>続</p>"
            ),
            "字後\n続"
        );
    }

    #[test]
    fn raw_elements_skip_through_the_first_matching_close() {
        assert_eq!(
            snippet_text("<p>甲<script>x</b></SCRIPT><style>y</style>乙<div class='scene-break'><div>*</div>丙</div>丁</p>"),
            "甲乙\n丙\n丁"
        );
    }

    #[test]
    fn tags_quotes_comments_and_literal_less_than() {
        assert_eq!(
            snippet_text("<p>あ<!DOCTYPE html><?xml?><!----><!--><!-----><!---><!--注--></1><z>い</z> 2 < 3 <<</p>"),
            "あい 2 < 3 <<"
        );
        assert_eq!(
            snippet_text(r#"<p><span a = 'x>y' b="a>b">字</span><b don't>後</b></p>"#),
            "字後"
        );
    }

    #[test]
    fn html_preserves_authored_whitespace() {
        for text in ["　字下げ　", " \n 甲  乙\t丙 \t", "\u{a0}本文"] {
            let html = format!("<p>{text}</p>");
            assert_eq!(snippet_text(&html), text);
            assert_eq!(doc_text(&html), text);
        }
    }

    #[test]
    fn unclosed_constructs_preserve_the_entire_snippet() {
        for html in [
            "<p>abc</p><p",
            "<p>abc</p",
            "<p>abc<span title='>'",
            "<p>abc<!--注>",
            "<p>abc<!",
            "<p>abc<?",
            "<p>abc</1",
            "<p>abc<rt>注",
            "<p>abc<rp>注</rt",
            "<p>abc<rt>注</ruby",
            "<p>abc<script>注",
            "<p>abc<style>注</style",
            "<div class='scene-break'>* * *",
        ] {
            assert_eq!(html_text(html, |_, _| unreachable!()), None, "{html}");
            assert_eq!(snippet_text(html), html);
        }
    }
}
