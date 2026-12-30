use crate::authorship_count::{count_doc, parse_doc, try_count_with, AuthorshipCounts};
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

fn start_tag(mut rest: &str) -> Option<(&str, [Option<&str>; 3])> {
    let mut attrs = [None, None, None];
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
        } else if name.eq_ignore_ascii_case("data-type") {
            attrs[2].get_or_insert(value);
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
            let Some((rest, [source, model, data_type])) = start_tag(&html[1 + tag.len()..]) else {
                break;
            };
            if tag.eq_ignore_ascii_case("div")
                && data_type.is_some_and(|value| value.eq_ignore_ascii_case("scene-beat"))
            {
                let lower = rest.to_ascii_lowercase();
                html = lower
                    .match_indices("</div")
                    .find_map(|(start, _)| {
                        let after = start + 5;
                        let tail = &lower[after..];
                        tail.trim_start_matches(char::is_whitespace)
                            .starts_with('>')
                            .then(|| {
                                tail.find('>')
                                    .and_then(|end| rest.get(after + end + 1..))
                            })
                            .flatten()
                    })
                    .unwrap_or("");
                continue;
            } else if span {
                frames.push(
                    match source.map(|s| decoded(s).collect::<String>()).as_deref() {
                        Some("human") => ("human", None),
                        Some("unknown") => ("unknown", None),
                        Some("ai") => {
                            let model = model.filter(|s| !s.is_empty());
                            let model = decoded(model.unwrap_or("__unknown_model__"))
                                .collect::<String>();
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

/// `count_json_html_or_plain` と同じ読み。ただし先頭が `{` なのに parse できない値は None（数えられない）。
pub fn try_count_json_html_or_plain(text: &str) -> Option<AuthorshipCounts> {
    try_count_with(text, count_json_html_or_plain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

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

    #[test]
    fn try_count_html_keeps_html_and_plain_readings() {
        assert_eq!(
            try_count_json_html_or_plain("<p>文</p>"),
            Some(count_json_html_or_plain("<p>文</p>"))
        );
        assert_eq!(try_count_json_html_or_plain(r#"{"type":"doc""#), None);
        let split = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\ud83d","marks":[{"type":"authorship","attrs":{"source":"ai","model":"m1"}}]},{"type":"text","text":"\ude00"}]}]}"#;
        let counts = try_count_json_html_or_plain(split).expect("split marks are readable");
        assert_eq!((counts.ai, counts.unmarked), (1, 1));
    }
}
