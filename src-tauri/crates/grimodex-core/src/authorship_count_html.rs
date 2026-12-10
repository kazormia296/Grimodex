use crate::authorship_count::{count_doc, parse_doc, AuthorshipCounts};
use std::collections::{BTreeMap, HashSet};
use std::{borrow::Cow, iter, ops::Range, rc::Rc};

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
    #[error("authorship attribute contains a NUL")]
    InvalidAttribute,
}

fn html_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c')
}

fn projection_attributes(mut rest: &str) -> Option<(&str, bool, bool)> {
    let mut names = HashSet::new();
    loop {
        let next = rest.trim_start_matches(html_space);
        let self_closing = next.starts_with("/>");
        if let Some(tail) = next.strip_prefix(if self_closing { "/>" } else { ">" }) {
            return Some((tail, names.contains("data-authorship"), self_closing));
        }
        let name = prefix(next, |c| !html_space(c) && !"=/<>'\"`".contains(c));
        if next.len() == rest.len() || name.is_empty() || !names.insert(name.to_ascii_lowercase()) {
            return None;
        }
        rest = &next[name.len()..];
        if let Some(tail) = rest.trim_start_matches(html_space).strip_prefix('=') {
            let value = tail.trim_start_matches(html_space);
            if let Some(quote @ ('\'' | '"')) = value.chars().next() {
                rest = value[1..].split_once(quote)?.1;
            } else {
                let raw = prefix(value, |c| !html_space(c) && !"=<>\"'`".contains(c));
                (!raw.is_empty()).then_some(())?;
                rest = &value[raw.len()..];
            }
        }
    }
}

fn tag_in(tag: &str, names: &str) -> bool {
    names.split_ascii_whitespace().any(|name| name == tag)
}

const TABLE_STRUCTURE: &str = "table colgroup thead tbody tfoot tr";

// Reject contexts where browser parsing can change nesting or interpret text in another mode.
fn stable_start(tag: &str, stack: &[(bool, String)]) -> bool {
    let parent = stack.last().map_or("", |frame| frame.1.as_str());
    let in_scope = |names: &[&str], stop: &[&str]| {
        stack
            .iter()
            .rev()
            .map(|frame| frame.1.as_str())
            .take_while(|name| !stop.contains(name))
            .any(|name| names.contains(&name))
    };
    if !match tag {
        "caption" | "colgroup" | "thead" | "tbody" | "tfoot" => parent == "table",
        "col" => parent == "colgroup",
        "tr" => matches!(parent, "table" | "thead" | "tbody" | "tfoot"),
        "td" | "th" => parent == "tr",
        _ => !tag_in(parent, TABLE_STRUCTURE),
    } {
        return false;
    }
    const SPECIAL: &str = "html head body frameset frame template svg math script style title \
        textarea xmp iframe noembed noframes noscript plaintext select option optgroup image keygen isindex";
    const CLOSES_P: &str =
        "address article aside blockquote center details dialog dir div dl dt dd \
        fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main \
        menu nav ol p pre search section summary table ul";
    const HEADINGS: &str = "h1 h2 h3 h4 h5 h6";
    if tag_in(tag, SPECIAL) || (tag_in(tag, CLOSES_P) && in_scope(&["p"], &[])) {
        return false;
    }
    match tag {
        "a" | "nobr" | "form" | "button" => !in_scope(&[tag], &[]),
        "li" => !in_scope(&["li"], &["ul", "ol", "menu"]),
        "dt" | "dd" => !in_scope(&["dt", "dd"], &["dl"]),
        "rt" | "rp" => !in_scope(&["rt", "rp"], &["ruby"]),
        _ => !(tag_in(tag, HEADINGS) && tag_in(parent, HEADINGS)),
    }
}

fn projection_text_runs(html: &str) -> Option<Vec<(Range<usize>, bool)>> {
    let mut rest = (!html.contains('\0')).then_some(html)?;
    let (mut stack, mut runs) = (Vec::<(bool, String)>::new(), Vec::new());
    while !rest.is_empty() {
        let marked = stack.last().is_some_and(|frame| frame.0);
        if let Some(tail) = rest.strip_prefix("<!--") {
            let (body, next) = tail.split_once("-->")?;
            if body.starts_with('>')
                || body.starts_with("->")
                || body.contains("<!--")
                || body.contains("--!>")
                || body.ends_with("<!-")
            {
                return None;
            }
            rest = next;
        } else if let Some(tail) = rest.strip_prefix('<') {
            let close = tail.starts_with('/');
            let tail = tail.strip_prefix('/').unwrap_or(tail);
            let name = prefix(tail, |c| c.is_ascii_alphanumeric() || c == '-');
            name.as_bytes()
                .first()
                .filter(|b| b.is_ascii_alphabetic())?;
            let tag = name.to_ascii_lowercase();
            let tail = &tail[name.len()..];
            if close {
                (stack.pop()?.1 == tag).then_some(())?;
                rest = tail.trim_start_matches(html_space).strip_prefix('>')?;
            } else {
                let (next, authorship, self_closing) = projection_attributes(tail)?;
                let void = tag_in(
                    &tag,
                    "area base br col embed hr img input link meta param source track wbr",
                );
                if (self_closing && !void) || !stable_start(&tag, &stack) {
                    return None;
                }
                if matches!(tag.as_str(), "pre" | "listing") {
                    let reference = next.strip_prefix('&').and_then(entity);
                    if next.starts_with('\n') || matches!(reference, Some(('\n', _))) {
                        return None;
                    }
                }
                if !void {
                    stack.push((marked || (tag == "span" && authorship), tag));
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
            // An unfamiliar reference may expand to a different number of UTF-16 units.
            if raw.split('&').skip(1).any(|s| {
                s.starts_with(|c: char| c == '#' || c.is_ascii_alphanumeric())
                    && entity(s).is_none()
            }) {
                return None;
            }
            runs.push((start..start + len, marked));
            rest = &rest[len..];
        }
    }
    stack.is_empty().then_some(runs)
}

fn projection_atoms(html: &str, run: Range<usize>) -> impl Iterator<Item = (usize, usize)> + '_ {
    let mut end = run.start;
    iter::from_fn(move || {
        let text = &html[end..run.end];
        let c = text.chars().next()?;
        let (c, len) = text
            .strip_prefix('&')
            .and_then(entity)
            .map_or((c, c.len_utf8()), |(c, n)| (c, 1 + n));
        end += len;
        Some((end, c.len_utf16()))
    })
}

fn push_authorship_start(
    out: &mut String,
    span: &HtmlAuthorshipSpan<'_>,
) -> Result<(), HtmlProjectionError> {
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
        out.push(' ');
        out.push_str(name);
        out.push_str("=\"");
        for c in value.chars() {
            out.push_str(match c {
                '&' => "&amp;",
                '<' => "&lt;",
                '>' => "&gt;",
                '"' => "&quot;",
                '\'' => "&#39;",
                '\r' => "&#13;",
                '\0' => return Err(HtmlProjectionError::InvalidAttribute),
                _ => {
                    out.push(c);
                    continue;
                }
            });
        }
        out.push('"');
    }
    out.push('>');
    Ok(())
}

/// Projects caller-matched legacy ranges without rewriting original bytes. Errors produce no replacement.
pub fn project_html_authorship<'a>(
    html: &'a str,
    spans: &[HtmlAuthorshipSpan<'_>],
) -> Result<Cow<'a, str>, HtmlProjectionError> {
    use HtmlProjectionError::{InvalidRange, Overlap, UnsafeHtml};
    if spans.is_empty() {
        return Ok(Cow::Borrowed(html));
    }
    if spans.iter().any(|s| s.from < 0 || s.from > s.to) {
        return Err(InvalidRange);
    }
    let mut cuts: BTreeMap<_, _> = spans
        .iter()
        .flat_map(|s| [(s.from, 0), (s.to, 0)])
        .collect();
    let runs = projection_text_runs(html).ok_or(UnsafeHtml)?;
    let mut atoms = runs
        .iter()
        .flat_map(|(run, _)| projection_atoms(html, run.clone()));
    let (mut units, mut end) = (0, 0);
    for (&target, cut) in &mut cuts {
        let target = usize::try_from(target).map_err(|_| InvalidRange)?;
        while units < target {
            let (byte, len) = atoms.next().ok_or(InvalidRange)?;
            (units, end) = (units + len, byte);
        }
        if units != target {
            return Err(InvalidRange);
        }
        *cut = end;
    }
    let mut ranges: Vec<_> = spans
        .iter()
        .filter(|s| s.from != s.to)
        .map(|s| (cuts[&s.from], cuts[&s.to], s))
        .collect();
    ranges.sort_unstable_by_key(|&(from, _, _)| from);
    if ranges.windows(2).any(|pair| pair[0].1 > pair[1].0) {
        return Err(Overlap);
    }
    let mut ranges = ranges.into_iter().peekable();
    let (mut out, mut cursor) = (String::new(), 0);
    for (run, marked) in runs {
        while let Some(&(from, to, span)) = ranges.peek().filter(|range| range.0 < run.end) {
            let (from, stop) = (from.max(run.start), to.min(run.end));
            if !marked && from < stop {
                out.push_str(&html[cursor..from]);
                push_authorship_start(&mut out, span)?;
                out.push_str(&html[from..stop]);
                out.push_str("</span>");
                cursor = stop;
            }
            if to > run.end {
                break;
            }
            ranges.next();
        }
    }
    if cursor > 0 {
        out.push_str(&html[cursor..]);
        Ok(Cow::Owned(out))
    } else {
        Ok(Cow::Borrowed(html))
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
