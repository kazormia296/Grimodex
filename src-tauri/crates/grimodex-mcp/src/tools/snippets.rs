//! list_snippets, create_snippet tools.

use rmcp::model::CallToolResult;
use rmcp::ErrorData;
use schemars;
use serde::{Deserialize, Serialize};

use crate::convert::prosemirror_to_markdown;
use crate::db;
use crate::sanitize;
use crate::server::{internal_err, GrimodexServer};

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ListSnippetsParams {
    /// Filter by tag name (partial match). Omit to list all snippets.
    pub tag: Option<String>,
    /// Maximum snippets to return (1-100, default: 50).
    pub limit: Option<u32>,
}

#[derive(Debug, Serialize)]
struct SnippetResult {
    id: String,
    title: String,
    content: String,
    tags_cache: Option<String>,
    scene_id: Option<String>,
    usage_count: i64,
    created_at: String,
    updated_at: String,
}

fn is_stored_html(raw: &str) -> bool {
    let Some((name, _)) = raw.split_once([' ', '\t', '\r', '\n', '\x0c', '/', '>']) else {
        return false;
    };
    matches!(
        name,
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
    )
}

// storedBodyText.ts の htmlText と同じ区切り。実体参照は一度だけ読む。
fn reference(after_amp: &str) -> Option<(char, &str)> {
    let length = after_amp.bytes().take(13).position(|b| b == b';')?;
    let value = match &after_amp[..length] {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        numeric => {
            let digits = numeric.strip_prefix('#')?;
            let (digits, radix) = match digits.strip_prefix(['x', 'X']) {
                Some(hex) => (hex, 16),
                None => (digits, 10),
            };
            if digits.len() > 10 || digits.starts_with('+') {
                return None;
            }
            let code = u64::from_str_radix(digits, radix).ok()?;
            u32::try_from(code)
                .ok()
                .and_then(char::from_u32)
                .filter(|&c| c != '\0')
                .unwrap_or(char::REPLACEMENT_CHARACTER)
        }
    };
    Some((value, &after_amp[length + 1..]))
}

fn tag_end(raw: &str) -> Option<usize> {
    let mut quote = None;
    for (i, b) in raw.bytes().enumerate() {
        match quote {
            Some(_)
                if b == b'<'
                    && raw[i..]
                        .get(..5)
                        .is_some_and(|head| head.eq_ignore_ascii_case("<span"))
                    && raw.as_bytes().get(i + 5).is_some_and(|next| {
                        next.is_ascii_whitespace() || *next == b'/' || *next == b'>'
                    }) =>
            {
                return None;
            }
            Some(q) if b == q => quote = None,
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'>' => return Some(i),
            None if b == b'<' => return None,
            _ => {}
        }
    }
    None
}

// 「<」の直後から、末尾で切れた span 名と属性の途中を判定する。
fn is_cut_span(raw: &str) -> bool {
    let name = raw.strip_prefix('/').unwrap_or(raw).as_bytes();
    let n = name.len().min(4);
    name[..n].eq_ignore_ascii_case(&b"span"[..n])
        && name
            .get(n)
            .is_none_or(|b| b.is_ascii_whitespace() || *b == b'/')
}

fn is_mention(tag: &str) -> bool {
    let mut i = tag.trim_start_matches('/').find(char::is_whitespace).unwrap_or(tag.len());
    let bytes = tag.as_bytes();
    while i < bytes.len() {
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) { i += 1; }
        let start = i;
        while bytes.get(i).is_some_and(|b| !b.is_ascii_whitespace() && !matches!(*b, b'=' | b'/' | b'>')) { i += 1; }
        if i == start { i += 1; continue; }
        let key = tag[start..i].to_ascii_lowercase();
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) { i += 1; }
        if bytes.get(i) != Some(&b'=') { continue; }
        i += 1;
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) { i += 1; }
        let quote = bytes.get(i).copied().filter(|b| matches!(b, b'\'' | b'"'));
        if quote.is_some() { i += 1; }
        let start_value = i;
        if let Some(quote) = quote {
            while bytes.get(i).is_some_and(|b| *b != quote && *b != b'<' && *b != b'\n' && *b != b'\r') { i += 1; }
        } else {
            while bytes.get(i).is_some_and(|b| !b.is_ascii_whitespace() && *b != b'>') { i += 1; }
        }
        if key == "data-type" && tag[start_value..i].eq_ignore_ascii_case("mention") { return true; }
        if quote.is_some() && bytes.get(i) == quote.as_ref() { i += 1; }
    }
    false
}

pub(crate) fn snippet_mention_secrets(mut raw: &str) -> Vec<String> {
    let mut secrets = Vec::new();
    while let Some(at) = raw.find('<') {
        raw = &raw[at + 1..];
        let Some(end) = tag_end(raw) else {
            if is_cut_span(raw) && is_mention(raw) {
                let end = raw.find(['<', '\r', '\n']).unwrap_or(raw.len());
                secrets.push(raw[..end].to_string());
                raw = &raw[end..];
                continue;
            }
            continue;
        };
        let tag = &raw[..end];
        let closing = tag.starts_with('/');
        if !closing
            && tag
                .split_ascii_whitespace()
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("span"))
            && is_mention(tag)
        {
            let bytes = tag.as_bytes();
            let mut i = tag.find(char::is_whitespace).unwrap_or(tag.len());
            while i < bytes.len() {
                while bytes.get(i).is_some_and(u8::is_ascii_whitespace) { i += 1; }
                while bytes.get(i).is_some_and(|b| !matches!(*b, b'=' | b'/' | b'>') && !b.is_ascii_whitespace()) { i += 1; }
                while bytes.get(i).is_some_and(u8::is_ascii_whitespace) { i += 1; }
                if bytes.get(i) != Some(&b'=') { i += 1; continue; }
                i += 1;
                while bytes.get(i).is_some_and(u8::is_ascii_whitespace) { i += 1; }
                let quote = bytes.get(i).copied().filter(|b| *b == 39 || *b == b'"');
                if quote.is_some() { i += 1; }
                let start = i;
                if let Some(q) = quote {
                    while bytes.get(i).is_some_and(|b| *b != q) { i += 1; }
                } else {
                    while bytes.get(i).is_some_and(|b| !b.is_ascii_whitespace() && *b != b'>') { i += 1; }
                }
                if i > start { secrets.push(tag[start..i].to_string()); }
                if quote.is_some() && bytes.get(i) == quote.as_ref() { i += 1; }
            }
            if tag.split_ascii_whitespace().next().is_some_and(|name| name.eq_ignore_ascii_case("span")) && is_mention(tag) {
                let after = end + 1;
                if let Some(close) = raw[after..].to_ascii_lowercase().find("</span") {
                    secrets.push(raw[after..after + close].to_string());
                } else {
                    let boundary = raw[after..].find(['<', '\r', '\n']).map_or(raw.len(), |n| after + n);
                    secrets.push(raw[after..boundary].to_string());
                }
            }
        }
        raw = &raw[end + 1..];
    }
    secrets
}

fn snippet_html_text(mut raw: &str) -> String {
    let mut text = String::new();
    let mut mention_depth = 0usize;
    let mut skip_until = None;
    while !raw.is_empty() {
        let visible = mention_depth == 0 && skip_until.is_none();
        if let Some(after_amp) = raw.strip_prefix('&') {
            if visible {
                if let Some((ch, rest)) = reference(after_amp) {
                    text.push(ch);
                    raw = rest;
                    continue;
                }
                text.push('&');
            }
            raw = after_amp;
            continue;
        }
        if !raw.starts_with('<') {
            if mention_depth > 0 {
                if let Some(n) = raw.find(['\r', '\n']) {
                    text.push(raw.as_bytes()[n] as char);
                    raw = &raw[n + 1..];
                    mention_depth = 0;
                    continue;
                }
            }
            let n = raw.find(['<', '&']).unwrap_or(raw.len());
            if visible {
                text.push_str(&raw[..n]);
            }
            raw = &raw[n..];
            continue;
        }
        if raw.starts_with("<!--") {
            let Some((_, rest)) = raw[2..].split_once("-->") else {
                break;
            };
            raw = rest;
            continue;
        }
        raw = &raw[1..];
        let closing = raw.starts_with('/');
        if !closing
            && !raw.starts_with(['!', '?'])
            && !raw.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        {
            if visible {
                text.push('<');
            }
            continue;
        }
        let Some(end) = tag_end(raw) else {
            if is_cut_span(raw) {
                if is_mention(raw) {
                    let boundary = raw.find(['<', '\r', '\n']).unwrap_or(raw.len());
                    let mut end = boundary;
                    if raw[boundary..].get(..5).is_some_and(|head| head.eq_ignore_ascii_case("<span")) {
                        if let Some(close) = raw[boundary + 5..].to_ascii_lowercase().find("</span") {
                            let close_start = boundary + 5 + close;
                            end = raw[close_start..].find('>').map_or(raw.len(), |n| close_start + n + 1);
                        }
                    }
                    raw = &raw[end..];
                    continue;
                }
                break;
            }
            if visible {
                text.push('<');
            }
            continue;
        };
        let tag = &raw[..end];
        raw = &raw[end + 1..];
        let name = tag
            .trim_start_matches('/')
            .split([' ', '\t', '\r', '\n', '\x0c', '/'])
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let name = name.as_str();
        let block_end = closing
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
        if let Some(until) = skip_until {
            if !closing {
                continue;
            }
            if until == "ruby" {
                if !matches!(name, "rt" | "rp" | "ruby") && !block_end {
                    continue;
                }
            } else if name != until {
                continue;
            }
            skip_until = None;
        }
        if mention_depth > 0 {
            if block_end {
                mention_depth = 0;
                if !text.ends_with('\n') {
                    text.push('\n');
                }
                continue;
            }
            if name == "span" {
                if closing {
                    mention_depth -= 1;
                } else {
                    mention_depth += 1;
                }
            }
            continue;
        }
        let scene_break = !closing && name == "div" && tag.contains("scene-break");
        if !closing {
            match name {
                "span" if is_mention(tag) => mention_depth = 1,
                "rt" | "rp" => skip_until = Some("ruby"),
                "script" => skip_until = Some("script"),
                "style" => skip_until = Some("style"),
                "div" if scene_break => skip_until = Some("div"),
                "br" => text.push('\n'),
                _ => {}
            }
        }
        if (block_end || scene_break || (!closing && name == "hr")) && !text.ends_with('\n') {
            text.push('\n');
        }
    }
    text
}

pub(crate) fn snippet_text(raw: String) -> String {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
        if v.get("type").and_then(serde_json::Value::as_str) == Some("doc") {
            return prosemirror_to_markdown(&v);
        }
    }
    if is_stored_html(&raw) {
        snippet_html_text(&raw)
    } else {
        raw
    }
}

pub async fn list_snippets(
    server: &GrimodexServer,
    params: ListSnippetsParams,
) -> Result<CallToolResult, ErrorData> {
    let limit = params.limit.unwrap_or(50).clamp(1, 100);

    let conn = server.conn.lock().map_err(internal_err)?;

    let raw = db::list_snippets(&conn, &server.project_id(), params.tag.as_deref(), limit)
        .map_err(internal_err)?;

    drop(conn);

    let results: Vec<SnippetResult> = raw
        .into_iter()
        .map(|s| SnippetResult {
            id: s.id,
            title: s.title,
            content: snippet_text(s.content),
            tags_cache: s.tags_cache,
            scene_id: s.scene_id,
            usage_count: s.usage_count,
            created_at: s.created_at,
            updated_at: s.updated_at,
        })
        .collect();

    let json = serde_json::to_string_pretty(&results).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct CreateSnippetParams {
    /// Stable logical request id. Reuse it only when retrying the same write.
    pub request_id: String,
    pub title: String,
    /// Optional plain Markdown body (converted to ProseMirror JSON).
    pub content: Option<String>,
    pub scene_id: Option<String>,
}

#[derive(Debug, Serialize)]
struct CreateSnippetResult {
    id: String,
    title: String,
}

pub async fn create_snippet(
    server: &GrimodexServer,
    params: CreateSnippetParams,
) -> Result<CallToolResult, ErrorData> {
    if server.readonly {
        return Err(ErrorData::invalid_params(
            "Server is running in readonly mode; write tools are disabled",
            None,
        ));
    }
    server.ensure_license_allows_write()?;
    let policy = server.reload_policy()?;
    if !policy.knowledge_write {
        return Err(ErrorData::invalid_params(
            "knowledgeWrite policy is off for this project",
            None,
        ));
    }

    let title = sanitize::sanitize_name(&params.title)
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
    let content_pm = if let Some(md) = &params.content {
        sanitize::validate_content_size(md)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        sanitize::markdown_to_prosemirror(md)
    } else {
        r#"{"type":"doc","content":[]}"#.to_string()
    };

    let snippet_id = uuid::Uuid::new_v4().to_string();
    let content_text_len = grimodex_core::pm_text::pm_doc_text_len(&content_pm);
    let spans = if content_text_len > 0 {
        vec![grimodex_db::agent_writes::AuthorshipSpanInput {
            from_pos: 0,
            to_pos: content_text_len,
            source: "ai".to_string(),
            model: Some(grimodex_core::writes::LANE_CONTENT_MODEL.to_string()),
            timestamp: None,
            chat_msg_id: None,
            trace_id: None,
        }]
    } else {
        vec![]
    };

    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let write = grimodex_db::agent_writes::agent_snippet_create_with_surface_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentSnippetCreatePayload {
            request_id: Some(request_id.to_string()),
            snippet_id: Some(snippet_id),
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            title: title.clone(),
            content: Some(content_pm),
            scene_id: params.scene_id,
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: spans,
        },
        "mcp",
    )
    .map_err(internal_err)?;
    let snippet_id = write["entityId"]
        .as_str()
        .ok_or_else(|| internal_err("Snippet writer returned no entityId"))?
        .to_string();

    let result = CreateSnippetResult {
        id: snippet_id,
        title,
    };
    let json = serde_json::to_string_pretty(&result).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tests::make_simple_db;
    use crate::server::GrimodexServer;
    use crate::tools::{assert_body_authorship, write_result_body};
    use serde_json::json;

    const FULL_POLICY: &str = r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#;

    fn make_writable_server() -> GrimodexServer {
        let conn = make_simple_db();
        conn.execute(
            "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
            [FULL_POLICY],
        )
        .expect("seed MCP project");
        let policy = grimodex_core::policy::load_policy(&conn, "p1")
            .expect("load writable policy")
            .toggles;
        GrimodexServer::new(
            conn,
            "p1".to_string(),
            false,
            false,
            "snippet-mcp-session".to_string(),
            policy,
        )
    }

    #[test]
    fn snippet_text_only_decodes_document_json() {
        for raw in ["12345", "\"旧名札\""] {
            assert_eq!(snippet_text(raw.to_string()), raw);
        }
        assert_eq!(
            snippet_text(
                r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"本文"}]}]}"#
                    .to_string()
            ),
            "本文"
        );
    }

    #[test]
    fn snippet_html_reads_shared_mention_cases() {
        #[derive(Deserialize)]
        struct Case {
            input: String,
            rust_expected: String,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../../../../electron/shared/readDomain/lib/mentionSpanCases.json"
        ))
        .expect("shared mention cases are valid");
        for case in cases {
            assert_eq!(snippet_html_text(&case.input), case.rust_expected, "{}", case.input);
        }
    }

    #[test]
    fn snippet_html_keeps_generated_outside_text_and_hides_private_names() {
        let fragments = [
            r#"<span data-type="mention" data-id="h">"#,
            r#"<SPAN data-id='h' data-type='mention'>"#,
            r#"<span data-type="mention" data-id="h" <span>"#,
            r#"<span data-type = "mention" data-id="h">"#,
            r#"<span data-id="h" data-type="mention">"#,
        ];
        let mut seed = 0x51f15eu32;
        for index in 0..2000 {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            let secret = format!("secret-{index}-{seed:x}");
            let fragment = fragments[(seed as usize) % fragments.len()];
            let closing = if index % 3 == 0 { "</SPAN>" } else { "</span>" };
            let input = format!("outside-{index}-before{fragment}{secret}{closing}outside-{index}-after");
            let output = snippet_html_text(&input);
            assert!(!output.contains(&secret), "private name {index}");
            assert!(output.contains(&format!("outside-{index}-beforeoutside-{index}-after")), "outside text {index}: {output}");
        }
    }

    #[test]
    fn snippet_html_keeps_comparisons_and_hides_following_mentions() {
        for text in [
            "HP<MAX の時に鍵が光る。第三章で回収",
            "I </3 you と書かれた手紙が鍵になる",
            "前<spanish",
        ] {
            assert_eq!(snippet_html_text(&format!("<p>{text}")), text);
        }
        let html = concat!(
            r#"<p>a<b と <span data-type="mention" data-id="hidden-id" data-label="<b>">"#,
            "隠した名</span>で終わる</p>",
        );
        assert_eq!(snippet_html_text(html), "a<b と で終わる\n");
        for tail in [
            "<s", "<sp", "<spa", "<span", "</", "</s", "</sp", "</spa", "</SPAN",
        ] {
            assert_eq!(snippet_html_text(&format!("<p>前{tail}")), "前");
        }
        let malformed = r#"<p>x<y="a <span data-type="mention" data-id="secret">@旧名</SPAN></p>"#;
        let text = snippet_html_text(malformed);
        assert_eq!(text, "x<y=\"a \n");
        assert!(!text.contains("旧名") && !text.contains("secret"));
    }

    #[tokio::test]
    async fn list_snippets_reads_html_like_preview_text() {
        let server = make_writable_server();
        let cases = [
            ("<p>HP<MAX で発動</p>", "HP<MAX で発動\n"),
            ("<p>A</B を確認</p>", "A</B を確認\n"),
            ("<p>手紙に <3 と記す</p>", "手紙に <3 と記す\n"),
            ("<p>a<b>c を記す</p>", "ac を記す\n"),
            ("<h2>見出し</h2><p>本文</p>", "見出し\n本文\n"),
            ("<ul><li><p>一</p></li><li><p>二</p></li></ul>", "一\n二\n"),
            ("<p>a<br><br>b</p>", "a\n\nb\n"),
            ("<p>a</p><hr><p>b</p>", "a\nb\n"),
            ("<p><ruby>a<rt>b</p><p>c</p>", "a\nc\n"),
            (
                r#"<p>a</p><div class="scene-break">* * *</div><p>b</p>"#,
                "a\nb\n",
            ),
            ("<p>a<!-- x > y -->b</p>", "ab\n"),
            (
                "<p>A &amp; B &lt;tag&gt; &quot;q&quot; &#39;s&#39; &apos;t&apos;</p>",
                "A & B <tag> \"q\" 's' 't'\n",
            ),
            ("<p>&nbsp;x&#160;y&#xA0;z</p>", "\u{a0}x\u{a0}y\u{a0}z\n"),
            ("<p>&#12354;&#x3042;&#X3042;&#128512;</p>", "あああ😀\n"),
            ("<p>&amp;lt; &amp;amp; &amp;#65;</p>", "&lt; &amp; &#65;\n"),
            (
                "<p>&#0;&#x110000;&#xD800;&#99999999999;</p>",
                "���&#99999999999;\n",
            ),
            (
                "<p>&copy; &unknown; &amp &; &#; &#x; &#xZZ; & &</p>",
                "&copy; &unknown; &amp &; &#; &#x; &#xZZ; & &\n",
            ),
            ("<p>前<span data-label=\"旧>名", "前"),
            ("<p>前<span data-type=\"mention\">@旧名", "前"),
            ("<prefix>平文", "<prefix>平文"),
            (" <p>平文</p>", " <p>平文</p>"),
        ];
        for (id, (body, _)) in cases.iter().enumerate() {
            server.conn.lock().unwrap().execute(
                "INSERT INTO snippets (id, project_id, title, content) VALUES (?1, 'p1', '題', ?2)",
                [id.to_string().as_str(), body],
            ).unwrap();
        }
        let result = list_snippets(
            &server,
            ListSnippetsParams {
                tag: None,
                limit: None,
            },
        )
        .await
        .unwrap();
        let rows = write_result_body(result);
        let rows = rows.as_array().unwrap();
        assert_eq!(rows.len(), cases.len());
        for row in rows {
            let id = row["id"].as_str().unwrap().parse::<usize>().unwrap();
            assert_eq!(row["content"], cases[id].1, "{}", cases[id].0);
        }
    }

    #[tokio::test]
    async fn list_snippets_reads_html_without_mentions_and_keeps_saved_content() {
        let server = make_writable_server();
        let html = concat!(
            r#"<p>@手書き<span data-label="旧>名" data-type="mention" data-id="v"><span>内</span>@旧名</span>"#,
            r#"<span data-kind="scene" data-type="mention" data-id="s">@場面</span>"#,
            r#"<span data-codex-semantic-link="" data-codex-entry-label="秘名">散文</span>"#,
            r#"<span data-entry-id="h" data-role="mentioned">@人物</span></p>"#,
            r#"<p>前<span data-type="mention" data-id="h">@秘名</sp"#,
        );
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"本文"},{"type":"mention","attrs":{"id":"v","label":"旧名"}}]}]}"#;
        let plain = "@手書き <span data-type=\"mention\">文字</span>";
        for (id, body) in [("html", html), ("doc", doc), ("plain", plain)] {
            server.conn.lock().unwrap().execute(
                "INSERT INTO snippets (id, project_id, title, content) VALUES (?1, 'p1', '題', ?2)",
                [id, body],
            ).unwrap();
        }
        let result = list_snippets(
            &server,
            ListSnippetsParams {
                tag: None,
                limit: None,
            },
        )
        .await
        .unwrap();
        let rows = write_result_body(result);
        let content = |id: &str| {
            rows.as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == id)
                .unwrap()["content"]
                .as_str()
                .unwrap()
        };
        assert_eq!(content("plain"), plain);
        assert_eq!(
            content("doc"),
            prosemirror_to_markdown(&serde_json::from_str(doc).unwrap())
        );
        assert_eq!(content("html"), "@手書き散文@人物\n前");
        let saved: String = server
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT content FROM snippets WHERE id = 'html'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(saved, html);
    }

    #[tokio::test]
    async fn create_snippet_is_idempotent_and_appends_the_feed_on_mcp_surface() {
        let server = make_writable_server();
        let request_id = "mcp-snippet-create-1";
        let mut results = Vec::new();
        for _ in 0..2 {
            let response = create_snippet(
                &server,
                CreateSnippetParams {
                    request_id: request_id.to_string(),
                    title: "Clue".to_string(),
                    content: Some("The brass key.\n\n🙂".to_string()),
                    scene_id: None,
                },
            )
            .await
            .expect("create/retry Snippet");
            results.push(write_result_body(response));
        }

        let conn = server.conn.lock().expect("lock MCP database");
        let (id, content): (String, String) = conn
            .query_row("SELECT id, content FROM snippets", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        let expected = json!({"id": id, "title": "Clue"});
        assert_eq!(results, vec![expected.clone(), expected]);
        assert_body_authorship(
            &conn,
            "SELECT from_pos, to_pos, source, model, timestamp, chat_msg_id, trace_id
               FROM authorship_spans WHERE snippet_id = ?1",
            &id,
            &content,
            &["The brass key.", "🙂"],
            16,
        );
        let counts: (i64, i64, i64, i64, String, i64) = conn
            .query_row(
                "SELECT
                    (SELECT COUNT(*) FROM snippets WHERE project_id = 'p1'),
                    (SELECT COUNT(*) FROM undo_journal
                      WHERE project_id = 'p1' AND id = ?1),
                    (SELECT COUNT(*) FROM narrative_change_transactions
                      WHERE project_id = 'p1' AND request_id = ?1
                        AND origin = 'ai-apply'),
                    (SELECT COUNT(*) FROM narrative_change_events event
                      JOIN narrative_change_transactions tx
                        ON tx.project_id = event.project_id
                       AND tx.id = event.transaction_id
                      WHERE tx.request_id = ?1),
                    (SELECT surface FROM undo_journal
                      WHERE project_id = 'p1' AND id = ?1),
                    (SELECT COUNT(*) FROM narrative_field_authority
                      WHERE project_id = 'p1'
                        AND entity_kind = 'snippet'
                        AND entity_id = (SELECT entity_id FROM undo_journal
                                          WHERE project_id = 'p1' AND id = ?1)
                        AND owner_kind = 'ai')",
                [request_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .expect("query canonical Snippet ledgers");
        assert_eq!(counts, (1, 1, 1, 1, "mcp".to_string(), 3));
    }
}
