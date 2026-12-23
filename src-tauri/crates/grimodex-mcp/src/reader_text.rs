use crate::convert::prosemirror_to_markdown;
use serde_json::Value;

// 共通変換が扱えないエディタの node だけを、読み取り用の doc 上で置き換える。
fn normalize_reader_nodes(doc: &mut Value) {
    let mut pending = vec![doc];
    while let Some(node) = pending.pop() {
        match node["type"].as_str() {
            Some("mention") => {
                let text = match node["attrs"]["label"].as_str() {
                    Some(label) if !label.is_empty() => format!("@{label}"),
                    _ => String::new(),
                };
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

pub(crate) fn doc_text(raw: &str) -> String {
    if !raw.trim_start().starts_with('{') {
        return raw.to_owned();
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(mut doc) if doc["type"] == "doc" => {
            normalize_reader_nodes(&mut doc);
            prosemirror_to_markdown(&doc)
        }
        _ => raw.to_owned(),
    }
}

pub(crate) fn snippet_text(raw: &str) -> String {
    if raw == "{}" || raw.trim().is_empty() {
        return String::new();
    }
    // storedBodyText.ts の STORED_HTML_START と同じく、保存値の先頭で判定する。
    if raw
        .strip_prefix('<')
        .map(tag_name)
        .is_some_and(|name| is_text_block(name) || matches!(name, "ul" | "ol" | "table" | "hr"))
    {
        return html_text(raw).unwrap_or_else(|| raw.to_owned());
    }
    doc_text(raw)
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

// storedBodyText.ts の htmlText と同じ前方走査。閉じない構文では残りを捨てず生の値に戻す。
fn html_text(mut html: &str) -> Option<String> {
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
    out.push_str(html);
    Some(out.trim().to_owned())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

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
    fn docs_are_markdown_but_only_snippets_read_html_and_empty_placeholders() {
        assert_markdown(&doc_text(MARKED_DOC));
        assert_markdown(&snippet_text(MARKED_DOC));
        assert_eq!(doc_text(MARKED_HTML), MARKED_HTML);
        for raw in ["{}", "", " \t\n"] {
            assert_eq!(doc_text(raw), raw);
            assert_eq!(snippet_text(raw), "");
        }
    }

    pub(crate) const MENTION_DOC: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"text","text":"前","marks":[{"type":"authorship","attrs":{"source":"ai","model":"MARK_MODEL","chatMessageId":"MARK_CHAT","traceId":"MARK_TRACE","timestamp":"MARK_TS"}}]},
        {"type":"mention","attrs":{"id":"MARK_ID","label":"言及","role":"actor"}},
        {"type":"mention","attrs":{"id":"MARK_NO_LABEL"}},
        {"type":"mention","attrs":{"id":"MARK_NULL","label":null}},
        {"type":"mention","attrs":{"id":"MARK_EMPTY","label":""}},
        {"type":"text","text":"後"}
    ]}]}"#;

    #[test]
    fn phase_and_snippet_docs_keep_only_mention_labels_in_place() {
        assert_eq!(
            [doc_text(MENTION_DOC), snippet_text(MENTION_DOC)],
            ["前@言及後"; 2]
        );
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
            ["前段\n**指示**@言及\n{空|そら}へ\n後段"; 2]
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
            ["## 見出し\n@人物の話"; 2]
        );
    }

    #[test]
    fn deeply_nested_docs_keep_mentions_or_fall_back_to_unreadable_input() {
        let beat =
            r#"{"type":"sceneBeat","content":[{"type":"mention","attrs":{"label":"言及"}}]}"#;
        let nested = |depth| {
            let open = r#"{"type":"generatedProseBlock","content":["#.repeat(depth);
            let close = "]}".repeat(depth);
            format!(r#"{{"type":"doc","content":[{open}{beat}{close}]}}"#)
        };
        let too_deep = nested(4096);
        assert_eq!(doc_text(&too_deep), too_deep);
        assert_eq!(snippet_text(&too_deep), too_deep);
        let doc = nested(56);
        assert_eq!([doc_text(&doc), snippet_text(&doc)], ["@言及"; 2]);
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
            "<P>上</P>",
            " <p>前</p>",
            "<pre2>後</pre2>",
            "<span>字</span>",
            r#"{"type":"doc","content":["#,
            r#"{"type":"doc","text":"\ud800"}"#,
        ] {
            assert_eq!(doc_text(raw), raw);
            assert_eq!(snippet_text(raw), raw);
        }
        assert_eq!(snippet_text(r#" {"type":"doc","content":[]} "#), "");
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
                assert_eq!(snippet_text(&html), "文", "{html}");
            }
        }
    }

    // storedBodyPreviewText(html).trim() との照合。閉じない構文だけは下で raw を期待する。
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
    fn trim_only_outer_whitespace() {
        assert_eq!(snippet_text("<p> \n 甲  乙\t丙 \t</p>"), "甲  乙\t丙");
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
            assert_eq!(html_text(html), None, "{html}");
            assert_eq!(snippet_text(html), html);
        }
    }
}
