use crate::authorship_count::{count_doc, parse_doc, AuthorshipCounts};
use std::{borrow::Cow, collections::HashMap, ops::Range};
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

#[derive(Clone, Copy)]
pub enum HtmlAuthorshipSource {
    Human,
    Ai,
    Unknown,
}

pub struct HtmlAuthorshipSpan<'a> {
    pub from: i64,
    pub to: i64,
    pub source: HtmlAuthorshipSource,
    pub timestamp: Option<&'a str>,
    pub model: Option<&'a str>,
    pub chat_message_id: Option<&'a str>,
    pub trace_id: Option<&'a str>,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum HtmlProjectionError {
    #[error("HTML text boundaries cannot be determined safely")]
    UnsafeHtml,
    #[error("invalid UTF-16 range")]
    InvalidRange,
    #[error("overlapping UTF-16 ranges")]
    Overlap,
    #[error("authorship attribute cannot round-trip as a string")]
    InvalidAttribute,
}

const SPACE: &[char] = &[' ', '\t', '\n', '\r', '\x0c'];

fn projection_attributes(mut rest: &str) -> Option<(&str, HashMap<String, &str>)> {
    let mut attrs = HashMap::new();
    loop {
        let next = rest.trim_start_matches(SPACE);
        if next.starts_with('>') || next.starts_with("/>") {
            return Some((next, attrs));
        }
        let name = prefix(next, |c| !SPACE.contains(&c) && !"=/<>'\"`".contains(c));
        (next.len() != rest.len() && !name.is_empty()).then_some(())?;
        rest = &next[name.len()..];
        let mut raw = "";
        if let Some(tail) = rest.trim_start_matches(SPACE).strip_prefix('=') {
            let value = tail.trim_start_matches(SPACE);
            if let Some(quote @ ('\'' | '"')) = value.chars().next() {
                (raw, rest) = value[1..].split_once(quote)?;
            } else {
                raw = prefix(value, |c| !SPACE.contains(&c) && !"=<>\"'`".contains(c));
                (!raw.is_empty()).then_some(())?;
                rest = &value[raw.len()..];
            }
        }
        let duplicate = attrs.insert(name.to_ascii_lowercase(), raw);
        duplicate.is_none().then_some(())?;
    }
}

fn tag_in(tag: &str, names: &str) -> bool {
    names.split_ascii_whitespace().any(|name| name == tag)
}

const TABLE_STRUCTURE: &str = "table colgroup thead tbody tfoot tr";

// Reject contexts where browser parsing can change nesting or interpret text in another mode.
fn stable_start(tag: &str, stack: &[(Mode, String)], in_p: bool) -> bool {
    let parent = stack.last().map_or("", |frame| frame.1.as_str());
    let ancestors = stack.iter().rev().map(|frame| frame.1.as_str());
    let in_scope = |names: &[&str], stop: &[&str]| {
        ancestors
            .clone()
            .take_while(|name| !stop.contains(name))
            .any(|name| names.contains(&name))
    };
    const SPECIAL: &str = "html head body frameset frame template svg math script style title \
        textarea xmp iframe noembed noframes noscript plaintext select option optgroup image keygen isindex";
    const CLOSES_P: &str =
        "address article aside blockquote center details dialog dir div dl dt dd \
        fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main \
        menu nav ol p pre search section summary table ul";
    const HEADINGS: &str = "h1 h2 h3 h4 h5 h6";
    if tag_in(tag, SPECIAL) || (in_p && tag_in(tag, CLOSES_P)) {
        return false;
    }
    match tag {
        "caption" | "colgroup" | "thead" | "tbody" | "tfoot" => parent == "table",
        "col" => parent == "colgroup",
        "tr" => matches!(parent, "table" | "thead" | "tbody" | "tfoot"),
        "td" | "th" => parent == "tr",
        _ if tag_in(parent, TABLE_STRUCTURE) => false,
        "a" | "nobr" | "form" | "button" => !in_scope(&[tag], &[]),
        "li" => !in_scope(&["li"], &["ul", "ol", "menu"]),
        "dt" | "dd" => !in_scope(&["dt", "dd"], &["dl"]),
        "rt" | "rp" => !in_scope(&["rt", "rp"], &["ruby"]),
        _ => !(tag_in(tag, HEADINGS) && tag_in(parent, HEADINGS)),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Text,
    Pre,
    InlineCode,
    Marked,
    Beat,
}

type Run = (Range<usize>, Mode);
fn text_runs(html: &str, cuts: &mut HashMap<i64, usize>) -> Option<Vec<Run>> {
    use Mode::*;
    let mut rest = (!html.contains('\0')).then_some(html)?;
    let (mut stack, mut runs, mut in_p) = (Vec::<(Mode, String)>::new(), Vec::new(), false);
    let mut units = 0i64;
    while !rest.is_empty() {
        let mode = stack.last().map_or(Text, |frame| frame.0);
        if let Some(tail) = rest.strip_prefix("<!--") {
            let (body, next) = tail.split_once("-->")?;
            let bad_start = body.starts_with('>') || body.starts_with("->");
            if bad_start || body.contains("<!--") || body.contains("--!>") || body.ends_with("<!-")
            {
                return None;
            }
            rest = next;
        } else if let Some(tail) = rest.strip_prefix('<') {
            let close = tail.starts_with('/');
            let tail = tail.strip_prefix('/').unwrap_or(tail);
            let name = prefix(tail, |c| c.is_ascii_alphanumeric() || c == '-');
            name.as_bytes()
                .first()?
                .is_ascii_alphabetic()
                .then_some(())?;
            let tag = name.to_ascii_lowercase();
            let tail = &tail[name.len()..];
            if close {
                (stack.pop()?.1 == tag).then_some(())?;
                in_p &= tag != "p";
                rest = tail.trim_start_matches(SPACE).strip_prefix('>')?;
            } else {
                let (end, attrs) = projection_attributes(tail)?;
                const VOID: &str =
                    "area base br col embed hr img input link meta param source track wbr";
                let void = tag_in(&tag, VOID);
                let next = end
                    .strip_prefix('>')
                    .or_else(|| end.strip_prefix("/>").filter(|_| void))?;
                stable_start(&tag, &stack, in_p).then_some(())?;
                if matches!(tag.as_str(), "pre" | "listing") && decoded(next).next() == Some('\n') {
                    return None;
                }
                if !void {
                    let kind = attrs.get("data-type").copied().unwrap_or("");
                    let mode = match tag.as_str() {
                        _ if mode == Beat => Beat,
                        "div" if kind == "scene-beat" => Beat,
                        "div" if kind.contains('&') => return None,
                        "ruby" if attrs.contains_key("data-base") => return None,
                        "span" if attrs.contains_key("data-authorship") => Marked,
                        "pre" if mode == Text => Pre,
                        "code" if mode == Text => InlineCode,
                        _ => mode,
                    };
                    in_p |= tag == "p";
                    stack.push((mode, tag));
                }
                rest = next;
            }
        } else {
            let len = rest.find('<').unwrap_or(rest.len());
            let start = html.len() - rest.len();
            let raw = &rest[..len];
            if raw.contains('\r') || stack.last().is_some_and(|f| tag_in(&f.1, TABLE_STRUCTURE)) {
                return None;
            }
            if mode != Beat {
                let mut text = raw;
                let reference = |c: char| c == '#' || c.is_ascii_alphanumeric();
                while let Some(c) = text.chars().next() {
                    let named = text.strip_prefix('&').filter(|s| s.starts_with(reference));
                    let (c, bytes) = match named {
                        Some(s) => entity(s).map(|(c, n)| (c, n + 1))?,
                        None => (c, c.len_utf8()),
                    };
                    text = &text[bytes..];
                    units += c.len_utf16() as i64;
                    if let Some(cut) = cuts.get_mut(&units) {
                        *cut = start + len - text.len();
                    }
                }
                runs.push((start..start + len, mode));
            }
            rest = &rest[len..];
        }
    }
    stack.is_empty().then_some(runs)
}

// Mirrors TipTap elementFromString's /^(\n\s\s|\n)$/ on a decoded DOM text node.
fn removed_whitespace(raw: &str) -> bool {
    let mut chars = decoded(raw);
    let ws = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    chars.next() == Some('\n')
        && chars
            .next()
            .is_none_or(|c| ws(c) && chars.next().is_some_and(ws) && chars.next().is_none())
}

fn push_authorship_start(out: &mut String, span: &HtmlAuthorshipSpan<'_>) -> Option<()> {
    let source = match span.source {
        HtmlAuthorshipSource::Human => "human",
        HtmlAuthorshipSource::Ai => "ai",
        HtmlAuthorshipSource::Unknown => "unknown",
    };
    out.push_str("<span");
    for (name, value) in [
        ("data-authorship", Some(source)),
        ("source", Some(source)),
        ("timestamp", span.timestamp),
        ("model", span.model),
        ("chatmessageid", span.chat_message_id),
        ("traceid", span.trace_id),
    ] {
        let Some(value) = value else { continue };
        // TipTap's fromString coerces signed decimals and the two boolean literals.
        let number = value.strip_prefix(['+', '-']).unwrap_or(value);
        let (whole, fraction) = number.split_once('.').unwrap_or(("", number));
        let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
        let numeric = !fraction.is_empty() && digits(whole) && digits(fraction);
        (!numeric && !matches!(value, "true" | "false") && !value.contains('\0')).then_some(())?;
        let escaped = value
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&#39;")
            .replace('\r', "&#13;");
        out.extend([" ", name, "=\"", &escaped, "\""]);
    }
    out.push('>');
    Some(())
}

/// Projects caller-matched legacy ranges without rewriting original bytes. Errors produce no replacement.
pub fn project_html_authorship<'a>(
    html: &'a str,
    spans: &[HtmlAuthorshipSpan<'_>],
) -> Result<Cow<'a, str>, HtmlProjectionError> {
    use HtmlProjectionError::*;
    if spans.is_empty() {
        return Ok(Cow::Borrowed(html));
    }
    let mut cuts = HashMap::from([(0, 0)]);
    for span in spans {
        if span.from < 0 || span.from > span.to {
            return Err(InvalidRange);
        }
        cuts.entry(span.from).or_insert(usize::MAX);
        cuts.entry(span.to).or_insert(usize::MAX);
    }
    let runs = text_runs(html, &mut cuts).ok_or(UnsafeHtml)?;
    if cuts.values().any(|&v| v == usize::MAX) {
        return Err(InvalidRange);
    }
    let mut ranges: Vec<_> = spans.iter().filter(|s| s.from != s.to).collect();
    ranges.sort_unstable_by_key(|s| s.from);
    if ranges.windows(2).any(|p| p[0].to > p[1].from) {
        return Err(Overlap);
    }
    let mut ranges = ranges.into_iter().peekable();
    let (mut out, mut cursor) = (String::new(), 0);
    for (run, mode) in runs {
        while let Some(span) = ranges.peek().filter(|s| cuts[&s.from] < run.end) {
            let to = cuts[&span.to];
            let (from, stop) = (cuts[&span.from].max(run.start), to.min(run.end));
            if mode != Mode::Marked && from < stop {
                let gap = &html[cursor.max(run.start)..from];
                let text = &html[from..stop];
                if mode == Mode::InlineCode || removed_whitespace(gap) || removed_whitespace(text) {
                    return Err(UnsafeHtml);
                }
                out.push_str(&html[cursor..from]);
                push_authorship_start(&mut out, span).ok_or(InvalidAttribute)?;
                out.extend([text, "</span>"]);
                cursor = stop;
            }
            if to > run.end {
                break;
            }
            ranges.next();
        }
        if cursor > run.start && removed_whitespace(&html[cursor..run.end]) {
            return Err(UnsafeHtml);
        }
    }
    if cursor == 0 {
        return Ok(Cow::Borrowed(html));
    }
    out.push_str(&html[cursor..]);
    Ok(Cow::Owned(out))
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
    fn rejects_new_whitespace_nodes_removed_by_tiptap() {
        for (text, from, to) in [("A\n", 0, 1), ("A\n", 1, 2), ("&#10;  A", 3, 4)] {
            let html = format!("<pre><code>{text}</code></pre>");
            assert_eq!(
                project_html_authorship(&html, &[legacy(from, to)]),
                Err(HtmlProjectionError::UnsafeHtml)
            );
        }
        let html = "<pre><code>A\nB</code></pre>";
        // Two marks can isolate the newline even if neither range does so alone.
        assert_eq!(
            project_html_authorship(html, &[legacy(0, 1), legacy(2, 3)]),
            Err(HtmlProjectionError::UnsafeHtml)
        );
        assert_eq!(
            project_html_authorship(html, &[legacy(0, 2)]).unwrap(),
            "<pre><code><span data-authorship=\"ai\" source=\"ai\">A\n</span>B</code></pre>"
        );
    }

    #[test]
    fn excludes_scene_beat_descendants_from_ranges() {
        let beat = "<div DATA-TYPE='scene-beat'><em>X</em></div>";
        let html = format!("<p>A</p>{beat}<p>Y</p>");
        assert_eq!(
            project_html_authorship(&html, &[legacy(1, 2)]).unwrap(),
            format!("<p>A</p>{beat}<p><span data-authorship=\"ai\" source=\"ai\">Y</span></p>")
        );
        assert_eq!(
            project_html_authorship(&html, &[legacy(2, 3)]),
            Err(HtmlProjectionError::InvalidRange)
        );
    }

    #[test]
    fn refuses_only_targeted_inline_code() {
        let html = "<p><code>ABC</code>D</p>";
        assert_eq!(
            project_html_authorship(html, &[legacy(1, 2)]),
            Err(HtmlProjectionError::UnsafeHtml)
        );
        assert_eq!(
            project_html_authorship(html, &[legacy(3, 4)]).unwrap(),
            "<p><code>ABC</code><span data-authorship=\"ai\" source=\"ai\">D</span></p>"
        );
    }

    #[test]
    fn refuses_ambiguous_ruby_atom_coordinates() {
        let html = "<p><ruby data-base='A' data-annotation='B'>A<rp>(</rp><rt>B</rt><rp>)</rp></ruby>C</p>";
        assert_eq!(
            project_html_authorship(html, &[legacy(0, 1)]),
            Err(HtmlProjectionError::UnsafeHtml)
        );
    }

    #[test]
    fn rejects_attributes_coerced_by_tiptap() {
        for span in [
            HtmlAuthorshipSpan {
                chat_message_id: Some("00042"),
                ..legacy(0, 1)
            },
            HtmlAuthorshipSpan {
                trace_id: Some("9007199254740993"),
                ..legacy(0, 1)
            },
            HtmlAuthorshipSpan {
                model: Some("-.5"),
                ..legacy(0, 1)
            },
            HtmlAuthorshipSpan {
                timestamp: Some("false"),
                ..legacy(0, 1)
            },
        ] {
            assert_eq!(
                project_html_authorship("<p>A</p>", &[span]),
                Err(HtmlProjectionError::InvalidAttribute)
            );
        }
        for id in ["a00042", "1.2.3", "1e2", "0x10", "1.", ""] {
            let span = HtmlAuthorshipSpan {
                trace_id: Some(id),
                ..legacy(0, 1)
            };
            assert!(project_html_authorship("<p>A</p>", &[span])
                .unwrap()
                .contains(&format!("traceid=\"{id}\"")));
        }
    }

    #[test]
    fn projects_deep_quotes_without_quadratic_ancestor_scans() {
        let html = format!(
            "{}A{}",
            "<blockquote>".repeat(20000),
            "</blockquote>".repeat(20000)
        );
        let start = std::time::Instant::now();
        assert!(project_html_authorship(&html, &[legacy(0, 1)])
            .unwrap()
            .contains(">A</span>"));
        assert!(
            start.elapsed() < std::time::Duration::from_secs(3),
            "nested blockquotes exceeded regression budget"
        );
        assert_eq!(
            project_html_authorship(
                "<p><em><blockquote>A</blockquote></em></p>",
                &[legacy(0, 1)]
            ),
            Err(HtmlProjectionError::UnsafeHtml)
        );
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
