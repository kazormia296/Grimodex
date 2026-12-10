use crate::authorship_count::{count_doc, parse_doc, AuthorshipCounts};
use std::{iter, rc::Rc};

fn entity(tail: &str) -> Option<(char, usize)> {
    let end = tail.bytes().take(9).position(|byte| byte == b';')?;
    let decoded = match &tail[..end] {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        code => {
            let digits = code.strip_prefix('#')?;
            let (digits, radix) = digits
                .strip_prefix(['x', 'X'])
                .map_or((digits, 10), |s| (s, 16));
            if !digits.chars().all(|c| c.is_digit(radix)) {
                return None;
            }
            let n = u32::from_str_radix(digits, radix).ok()?;
            char::from_u32(n)
                .filter(|&c| c != '\0')
                .unwrap_or('\u{fffd}')
        }
    };
    Some((decoded, end + 1))
}

fn decoded(mut text: &str) -> impl Iterator<Item = char> + '_ {
    iter::from_fn(move || {
        if let Some((c, len)) = text.strip_prefix('&').and_then(entity) {
            text = &text[1 + len..];
            return Some(c);
        }
        let c = text.chars().next()?;
        text = &text[c.len_utf8()..];
        Some(c)
    })
}

fn prefix(text: &str, predicate: impl FnMut(char) -> bool) -> &str {
    let tail = text.trim_start_matches(predicate);
    &text[..text.len() - tail.len()]
}

fn start_tag(mut rest: &str) -> Option<(&str, [Option<&str>; 2])> {
    let mut attrs = [None, None];
    while !rest.is_empty() {
        rest = rest.trim_start();
        if let Some(tail) = rest.strip_prefix('>').or_else(|| rest.strip_prefix("/>")) {
            return Some((tail, attrs));
        }
        if let Some(tail) = rest.strip_prefix('/') {
            rest = tail;
            continue;
        }
        let name = prefix(rest, |c| !c.is_whitespace() && !"=/>".contains(c));
        rest = rest[name.len()..].trim_start();
        let mut value = "";
        if let Some(tail) = rest.strip_prefix('=') {
            rest = tail.trim_start();
            if let Some(quote @ ('\'' | '"')) = rest.chars().next() {
                (value, rest) = rest[1..].split_once(quote)?;
            } else {
                value = prefix(rest, |c| !c.is_whitespace() && c != '>');
                rest = &rest[value.len()..];
            }
        }
        if name.eq_ignore_ascii_case("data-authorship") {
            attrs[0].get_or_insert(value);
        } else if name.eq_ignore_ascii_case("model") {
            attrs[1].get_or_insert(value);
        }
    }
    None
}

pub fn count_html(mut html: &str) -> AuthorshipCounts {
    let mut counts = AuthorshipCounts::default();
    let mut frames: Vec<(&str, Option<Rc<str>>)> = Vec::new();
    while !html.is_empty() {
        if let Some(tail) = html.strip_prefix("<!--") {
            html = tail.split_once("-->").map_or("", |(_, rest)| rest);
            continue;
        }
        let frame = frames.last().unwrap_or(&("unmarked", None));
        let end_tag = html.starts_with("</");
        let tag = html
            .strip_prefix(if end_tag { "</" } else { "<" })
            .filter(|s| s.as_bytes().first().is_some_and(u8::is_ascii_alphabetic))
            .map_or("", |s| prefix(s, |c| c.is_ascii_alphanumeric() || c == '-'));
        let span = tag.eq_ignore_ascii_case("span");
        if !tag.is_empty() && !end_tag {
            let Some((rest, [source, model])) = start_tag(&html[1 + tag.len()..]) else {
                break;
            };
            if span {
                frames.push(
                    match source.map(|s| decoded(s).collect::<String>()).as_deref() {
                        Some("human") => ("human", None),
                        Some("unknown") => ("unknown", None),
                        Some("ai") => {
                            let model = model.filter(|s| !s.is_empty());
                            let model =
                                decoded(model.unwrap_or("__unknown_model__")).collect::<String>();
                            ("ai", Some(Rc::from(model)))
                        }
                        Some(_) => ("unmarked", None),
                        None => frame.clone(),
                    },
                );
            }
            html = rest;
        } else if !tag.is_empty() || html.starts_with("<!") || html.starts_with("<?") {
            html = html.split_once('>').map_or("", |(_, rest)| rest);
            if span {
                frames.pop();
            }
        } else {
            let start = usize::from(html.starts_with('<'));
            let end = html[start..].find('<').map_or(html.len(), |i| start + i);
            let length = decoded(&html[..end])
                .map(|c| c.len_utf16() as u64)
                .sum::<u64>();
            match frame {
                ("human", _) => counts.human += length,
                ("unknown", _) => counts.unknown += length,
                (_, Some(model)) => {
                    counts.ai += length;
                    *counts.ai_by_model.entry(model.to_string()).or_default() += length;
                }
                _ => counts.unmarked += length,
            }
            html = &html[end..];
        }
    }
    counts
}

pub fn count_json_html_or_plain(text: &str) -> AuthorshipCounts {
    if let Some(doc) = parse_doc(text) {
        count_doc(&doc)
    } else if text.trim_start().starts_with('<') {
        count_html(text)
    } else {
        AuthorshipCounts {
            unmarked: text.encode_utf16().count() as u64,
            ..Default::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn projects_utf16_without_reserializing_html() {
        let html = "<p title='a > b'>L<strong>A&amp;<em>&#x1F600;😀</em></strong>R</p>";
        let span = HtmlAuthorshipSpan {
            from: 2,
            to: 7,
            source: HtmlAuthorshipSource::Ai,
            timestamp: Some("2026-01-01T00:00:00Z"),
            model: Some("a\"&<>'"),
            chat_message_id: Some("m1"),
            trace_id: Some("t1"),
        };
        let open = concat!(
            "<span data-authorship=\"ai\" source=\"ai\" timestamp=\"2026-01-01T00:00:00Z\"",
            " model=\"a&quot;&amp;&lt;&gt;&#39;\" chatmessageid=\"m1\" traceid=\"t1\">"
        );
        let projected = project_html_authorship(html, &[span]).expect("safe HTML");
        assert_eq!(
            projected,
            format!("<p title='a > b'>L<strong>A{open}&amp;</span><em>{open}&#x1F600;😀</span></em></strong>R</p>")
        );
        assert_eq!(projected.replace(open, "").replace("</span>", ""), html);
        let counts = count_html(&projected);
        assert_eq!((counts.ai, counts.unmarked), (5, 3));
        assert_eq!(counts.ai_by_model.get("a\"&<>'"), Some(&5));
    }

    fn legacy(from: i64, to: i64) -> HtmlAuthorshipSpan<'static> {
        HtmlAuthorshipSpan {
            from,
            to,
            source: HtmlAuthorshipSource::Ai,
            timestamp: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
        }
    }

    #[test]
    fn preserves_existing_marks_across_nested_tags_and_comments() {
        let html = concat!(
            "<p>A<!-- > &#65; --><SPAN DATA-AUTHORSHIP='ai' model='old&amp;m'><span>B</span></SPAN>",
            "<span data-authorship=human timestamp='t'>C</span>",
            "<span data-authorship='unknown' traceid='old'>D</span><br>E</p>"
        );
        let projected = project_html_authorship(html, &[legacy(0, 5)]).expect("safe HTML");
        assert_eq!(
            projected,
            concat!(
                "<p><span data-authorship=\"ai\" source=\"ai\">A</span><!-- > &#65; -->",
                "<SPAN DATA-AUTHORSHIP='ai' model='old&amp;m'><span>B</span></SPAN>",
                "<span data-authorship=human timestamp='t'>C</span>",
                "<span data-authorship='unknown' traceid='old'>D</span>",
                "<br><span data-authorship=\"ai\" source=\"ai\">E</span></p>"
            )
        );
    }

    #[test]
    fn projects_adjacent_ranges_in_code_and_table_cells() {
        let html =
            "<pre><code>AB</code></pre><table><tbody><tr><td><p>C</p></td></tr></tbody></table>";
        let human = HtmlAuthorshipSpan {
            source: HtmlAuthorshipSource::Human,
            ..legacy(1, 3)
        };
        let projected = project_html_authorship(html, &[human, legacy(0, 1), legacy(2, 2)])
            .expect("adjacent ranges and empty range inside a nonempty range");
        assert_eq!(projected, concat!(
            "<pre><code><span data-authorship=\"ai\" source=\"ai\">A</span>",
            "<span data-authorship=\"human\" source=\"human\">B</span></code></pre>",
            "<table><tbody><tr><td><p><span data-authorship=\"human\" source=\"human\">C</span></p></td></tr></tbody></table>"
        ));
    }

    #[test]
    fn rejects_invalid_ranges_and_reports_overlap_without_picking_a_winner() {
        let html = "<p>A&#128512;😀Z</p>";
        for (from, to) in [(-1, 1), (5, 3), (0, 7), (2, 3), (0, 4), (4, 4)] {
            assert_eq!(
                project_html_authorship(html, &[legacy(from, to)]),
                Err(HtmlProjectionError::InvalidRange),
                "{from}..{to}"
            );
        }
        assert_eq!(
            project_html_authorship(html, &[legacy(1, 5), legacy(0, 3)]),
            Err(HtmlProjectionError::Overlap)
        );
        assert!(
            matches!(project_html_authorship(html, &[legacy(3, 3)]), Ok(std::borrow::Cow::Borrowed(value)) if value == html)
        );
    }

    #[test]
    fn rejects_entire_html_when_later_markup_or_text_is_ambiguous() {
        for tail in [
            "<p",
            "<p title='>",
            "<p title='a'b=x></p>",
            "<b>",
            "<b></i>",
            "<span/>",
            "<!-- unfinished",
            "<!-->B-->",
            "<p><div>B</div></p>",
            "<textarea>B</textarea>",
            "<table>B<tr><td>C</td></tr></table>",
            "<p>&copy;</p>",
        ] {
            let html = format!("<p>A</p>{tail}");
            assert_eq!(
                project_html_authorship(&html, &[legacy(0, 1)]),
                Err(HtmlProjectionError::UnsafeHtml),
                "{tail}"
            );
        }
    }

    #[test]
    fn no_consumed_ranges_means_no_changes_after_human_edit() {
        let first = project_html_authorship("<p>A</p>", &[legacy(0, 1)]).expect("safe HTML");
        let edited = first.replace("</p>", "12345</p>");
        assert!(
            matches!(project_html_authorship(&edited, &[]), Ok(std::borrow::Cow::Borrowed(value)) if value == edited)
        );
        let counts = count_html(&edited);
        assert_eq!((counts.ai, counts.unmarked), (1, 5));
    }

    #[test]
    fn matches_shared_fixture() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/authorship_count_html_cases.json"
        ))
        .expect("valid HTML authorship count fixture");
        for case in fixture["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().expect("case name");
            let text = case["value"].as_str().expect("case input");
            let counts = if name.starts_with("html:") {
                count_html(text)
            } else {
                assert!(name.starts_with("mixed:"), "{name}");
                count_json_html_or_plain(text)
            };
            assert_eq!(
                json!({
                    "human": counts.human,
                    "ai": counts.ai,
                    "unknown": counts.unknown,
                    "unmarked": counts.unmarked,
                    "aiByModel": counts.ai_by_model,
                }),
                case["expected"],
                "{name}"
            );
        }
    }
}
