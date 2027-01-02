//! 保存された HTML から言及を除く読み取り。
//! `electron/shared/readDomain/lib/codexMentionSpans.ts` と同じ規則を持つ。

use std::collections::HashMap;

pub(crate) struct Tag {
    /// 終わりの `>` の位置。
    pub(crate) end: usize,
    /// 小文字のタグ名。
    pub(crate) name: String,
    closing: bool,
    /// 書かれた順の全部の属性。名前は小文字。
    attrs: Vec<(String, String)>,
    /// 属性名や、囲みのない値が、引用符を含む。
    stray_quote: bool,
    /// 引用符で囲まない値がある。
    unquoted: bool,
    /// 値の無い属性か、値の引用符に空白なしで続く属性がある。
    loose: bool,
}

impl Tag {
    // HTML と同じく、重複した属性は先の値を使う。
    fn attr(&self, key: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.as_str())
    }
}

pub(crate) struct Stripped {
    /// 言及を除いた HTML。
    pub(crate) html: String,
    /// 除いた範囲にあった文字と、他のタグの属性の値。検索の照合に使う。
    pub(crate) secrets: Vec<String>,
}

/// 言及の照合に使わない、編集画面が書く属性の名前。
const MARKUP_ATTRS: [&str; 6] = [
    "class",
    "data-type",
    "data-id",
    "data-label",
    "data-kind",
    "data-mention-suggestion-char",
];

fn char_len(html: &str, i: usize) -> usize {
    html[i..].chars().next().map_or(1, char::len_utf8)
}

fn is_space_at(html: &str, i: usize) -> bool {
    html[i..].chars().next().is_some_and(char::is_whitespace)
}

fn skip_spaces(html: &str, mut i: usize) -> usize {
    while is_space_at(html, i) {
        i += char_len(html, i);
    }
    i
}

fn ends_name(html: &str, i: usize) -> bool {
    matches!(html.as_bytes().get(i), Some(b'>' | b'/')) || is_space_at(html, i)
}

/// `at` の `<` から始まるタグを読む。読めなければ `None`。
pub(crate) fn read_tag(html: &str, at: usize) -> Option<Tag> {
    let bytes = html.as_bytes();
    if bytes.get(at) != Some(&b'<') {
        return None;
    }
    let mut i = at + 1;
    let closing = bytes.get(i) == Some(&b'/');
    if closing {
        i += 1;
    }
    let start = i;
    while bytes
        .get(i)
        .is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'-'))
    {
        i += 1;
    }
    if i == start || !ends_name(html, i) {
        return None;
    }
    let name = html[start..i].to_ascii_lowercase();
    let mut attrs = Vec::new();
    let mut stray_quote = false;
    let mut unquoted = false;
    let mut loose = false;
    let mut quoted_end = None;
    let tag = |end, attrs, stray_quote, unquoted, loose| {
        Some(Tag {
            end,
            name,
            closing,
            attrs,
            stray_quote,
            unquoted,
            loose,
        })
    };
    if closing {
        i = skip_spaces(html, i);
        return if bytes.get(i) == Some(&b'>') {
            tag(i, attrs, false, false, false)
        } else {
            None
        };
    }
    while i < bytes.len() {
        i = skip_spaces(html, i);
        match bytes.get(i) {
            Some(b'>') => return tag(i, attrs, stray_quote, unquoted, loose),
            Some(b'/') if bytes.get(i + 1) == Some(&b'>') => {
                return tag(i + 1, attrs, stray_quote, unquoted, loose)
            }
            _ => {}
        }
        let key_start = i;
        while i < bytes.len()
            && !matches!(bytes[i], b'=' | b'/' | b'<' | b'>')
            && !is_space_at(html, i)
        {
            i += char_len(html, i);
        }
        // 引用符の外の `<` で打ち切る。先まで読むと、繰り返しで二乗の時間になる。
        if i == key_start || bytes.get(i) == Some(&b'<') {
            return None;
        }
        let key = html[key_start..i].to_lowercase();
        stray_quote |= key.contains(['"', '\'']);
        loose |= quoted_end == Some(key_start);
        i = skip_spaces(html, i);
        let mut value = "";
        if bytes.get(i) == Some(&b'=') {
            i = skip_spaces(html, i + 1);
            if let Some(&quote @ (b'"' | b'\'')) = bytes.get(i) {
                let value_start = i + 1;
                i = value_start + html[value_start..].find(char::from(quote))?;
                value = &html[value_start..i];
                i += 1;
                quoted_end = Some(i);
                // `<` を含む値の引用符の直後が区切りでなければ、後ろのタグを飲んでいる。
                if value.contains('<') && !ends_name(html, i) {
                    return None;
                }
            } else {
                let value_start = i;
                while i < bytes.len() && !matches!(bytes[i], b'<' | b'>') && !is_space_at(html, i) {
                    i += char_len(html, i);
                }
                if bytes.get(i) == Some(&b'<') {
                    return None;
                }
                value = &html[value_start..i];
                stray_quote |= value.contains(['"', '\'']);
                unquoted = true;
            }
        } else {
            loose = true;
        }
        attrs.push((key, value.to_string()));
    }
    None
}

fn is_block_end(tag: &Tag) -> bool {
    tag.closing
        && matches!(
            tag.name.as_str(),
            "p" | "h1"
                | "h2"
                | "h3"
                | "h4"
                | "h5"
                | "h6"
                | "div"
                | "li"
                | "blockquote"
                | "pre"
                | "td"
                | "th"
                | "tr"
        )
}

fn starts_ignore_case(text: &str, head: &str) -> bool {
    text.as_bytes()
        .get(..head.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(head.as_bytes()))
}

/// 読める形でも読めない形でも、開始の `<span` か。
fn opens_span(text: &str) -> bool {
    starts_ignore_case(text, "<span")
        && text[5..]
            .chars()
            .next()
            .is_some_and(|c| c.is_whitespace() || c == '/' || c == '>')
}

/// 読めない `<` のうち、切れた・壊れた span と判断するもの。
fn is_broken_span(rest: &str) -> bool {
    let Some(after) = rest.strip_prefix('<') else {
        return false;
    };
    let name = after.strip_prefix('/').unwrap_or(after);
    if starts_ignore_case(name, "span")
        && name[4..]
            .chars()
            .next()
            .is_some_and(|c| c.is_whitespace() || c == '/')
    {
        return true;
    }
    (2..=6).contains(&rest.len())
        && ["<span", "</span"]
            .iter()
            .any(|tag| starts_ignore_case(tag, rest))
}

fn has_mention_mark(fragment: &str) -> bool {
    let lower = fragment.to_ascii_lowercase();
    lower.starts_with("<span")
        && lower.match_indices("data-type").any(|(at, key)| {
            lower[..at].ends_with(|c: char| c.is_whitespace() || matches!(c, '/' | '"' | '\''))
                && lower[at + key.len()..]
                    .trim_start()
                    .strip_prefix('=')
                    .map(str::trim_start)
                    .map(|value| value.strip_prefix(['"', '\'']).unwrap_or(value))
                    .and_then(|value| value.strip_prefix("mention"))
                    .is_some_and(|rest| {
                        !rest.starts_with(|c: char| {
                            c.is_ascii_alphanumeric() || c == '_' || c == '-'
                        })
                    })
        })
}

/// 読める span の開始タグに言及の印があるか。言及として扱えない書き方も含む。
pub(crate) fn has_mention_span(html: &str) -> bool {
    let mut i = 0;
    while let Some(n) = html[i..].find('<') {
        let at = i + n;
        i = at + 1;
        if !opens_span(&html[at..]) {
            continue;
        }
        if let Some(tag) = read_tag(html, at) {
            if has_mention_mark(&html[at..=tag.end]) {
                return true;
            }
            // 属性の中も調べ終えたので、同じ範囲を読み直さない。
            i = tag.end + 1;
        }
    }
    false
}

/// 引用符の外か中かを追う。引用符は `=` の後ろだけで開く。
#[derive(Default)]
struct Quote {
    open: Option<char>,
    previous: Option<char>,
}

impl Quote {
    fn step(&mut self, c: char) {
        match self.open {
            Some(quote) if c != quote => return,
            Some(_) => self.open = None,
            None if (c == '"' || c == '\'') && self.previous == Some('=') => self.open = Some(c),
            None => {}
        }
        if !c.is_whitespace() {
            self.previous = Some(c);
        }
    }
}

/// 引用符の外の次の span の開始まで。開始タグの終わりを決められない時の範囲。
fn span_fragment(html: &str, at: usize) -> &str {
    let mut quote = Quote::default();
    let mut end = html.len();
    for (n, c) in html[at + 1..].char_indices() {
        let i = at + 1 + n;
        if quote.open.is_none() && opens_span(&html[i..]) {
            end = i;
            break;
        }
        quote.step(c);
    }
    &html[at..end]
}

fn has_mention_word(text: &str) -> bool {
    text.to_ascii_lowercase().contains("mention")
}

/// 開始タグが読めない言及か。範囲に mention の字があれば言及と扱う。
fn is_broken_mention(html: &str, at: usize) -> bool {
    // 閉じタグは言及の開始にならない。
    html.as_bytes().get(at + 1) != Some(&b'/') && has_mention_word(span_fragment(html, at))
}

/// 読めた span の開始タグのうち、言及として扱えないもの。壊れた言及にする。
/// タグの中に mention の字があれば、属性は `名前="値"` を空白で区切った形だけを認め、
/// `data-type` はちょうど mention か知っている値に限る。
/// `data-type` がちょうど mention の時は、値の無い属性と詰めて書いた属性を認める。
fn is_rejected_span(html: &str, at: usize, tag: &Tag) -> bool {
    if tag.closing || tag.name != "span" {
        return false;
    }
    // 引用符が混ざると、属性の外に言及の印が出ることがある。
    if tag.stray_quote && has_mention_mark(span_fragment(html, at)) {
        return true;
    }
    if !has_mention_word(&html[at..=tag.end]) {
        return false;
    }
    if tag.stray_quote || tag.unquoted {
        return true;
    }
    let types: Vec<String> = tag
        .attrs
        .iter()
        .filter(|(name, _)| name == "data-type")
        .map(|(_, value)| value.to_ascii_lowercase())
        .collect();
    if types
        .iter()
        .any(|value| value != "mention" && value.contains("mention"))
    {
        return true;
    }
    !types.iter().any(|value| value == "mention")
        && (tag.loose
            || types
                .iter()
                .any(|value| !matches!(value.as_str(), "mention" | "scene")))
}

/// 言及でない壊れた span として除く範囲の終わり。次の `<`・改行・段落末まで。
/// 属性値の引用符の中の `<` は名前の一部であり得るので、span の開始と段落末だけで止める。
fn broken_span_end(html: &str, at: usize) -> usize {
    let mut quote = Quote::default();
    for (n, c) in html[at + 1..].char_indices() {
        let i = at + 1 + n;
        if c == '\n' || c == '\r' {
            return i;
        }
        if c == '<'
            && (quote.open.is_none()
                || opens_span(&html[i..])
                || read_tag(html, i).is_some_and(|tag| is_block_end(&tag)))
        {
            return i;
        }
        quote.step(c);
    }
    html.len()
}

struct OpenSpan {
    from: usize,
    cut: Option<usize>,
}

/// 言及の閉じタグを段落内で探した結果。`(隠す本文の終わり, 読みを再開する位置)`。
/// 閉じタグが無ければ最初の改行か段落末まで。中に開始タグが読めない言及があれば末尾まで。
/// 中で開く span の結果も同じ走査で求め、同じ範囲を読み直さない。
struct MentionEnds<'a> {
    html: &'a str,
    found: HashMap<usize, (usize, usize)>,
    comment_closes: bool,
}

impl MentionEnds<'_> {
    fn find(&mut self, from: usize) -> (usize, usize) {
        if let Some(&known) = self.found.get(&from) {
            return known;
        }
        let html = self.html;
        let len = html.len();
        let mut open = vec![OpenSpan { from, cut: None }];
        let mut broken_at = None;
        let mut i = from;
        while i < len {
            let byte = html.as_bytes()[i];
            if byte == b'\n' || byte == b'\r' {
                // 改行がまだ無い span は、後から開いた側にまとまっている。
                // 壊れた言及より前に開いた span は末尾まで隠すので、そこで遡りを止める。
                for span in open
                    .iter_mut()
                    .rev()
                    .take_while(|span| span.cut.is_none() && broken_at < Some(span.from))
                {
                    span.cut = Some(i);
                }
            }
            if byte != b'<' {
                i += 1;
                continue;
            }
            if self.comment_closes && html[i..].starts_with("<!--") {
                if let Some(n) = html[i + 2..].find("-->") {
                    i += 2 + n + 3;
                    continue;
                }
                self.comment_closes = false;
            }
            let read = read_tag(html, i);
            let rejected = read
                .as_ref()
                .is_some_and(|tag| is_rejected_span(html, i, tag));
            let Some(tag) = read.filter(|_| !rejected) else {
                // 壊れた内側の span も深さに数え、外側を早く閉じない。
                if starts_ignore_case(&html[i..], "<span") && is_broken_span(&html[i..]) {
                    if rejected || is_broken_mention(html, i) {
                        broken_at = Some(i);
                    }
                    open.push(OpenSpan {
                        from: i + 1,
                        cut: None,
                    });
                }
                i += 1;
                continue;
            };
            if is_block_end(&tag) {
                break;
            }
            if tag.name == "span" {
                if !tag.closing {
                    open.push(OpenSpan {
                        from: tag.end + 1,
                        cut: None,
                    });
                } else if let Some(span) = open.pop() {
                    let result = if broken_at >= Some(span.from) {
                        (len, len)
                    } else {
                        (i, tag.end + 1)
                    };
                    self.found.insert(span.from, result);
                    if open.is_empty() {
                        return result;
                    }
                }
            }
            i = tag.end + 1;
        }
        let end = i.min(len);
        for span in &open {
            let cut = span.cut.unwrap_or(if broken_at >= Some(span.from) {
                len
            } else {
                end
            });
            self.found.insert(span.from, (cut, cut));
        }
        self.found.get(&from).copied().unwrap_or((len, len))
    }
}

/// 言及の span の今の名前を引く関数。`(id, 場面か)` を受け、見せてよい今の名前を返す（None は空）。
pub(crate) type MentionLookup<'a> = &'a dyn Fn(&str, bool) -> Option<String>;

/// 言及を丸ごと除く。名前を引かない呼び出し（検索の照合）で使い、後には何も置かない。
/// 閉じた場面の言及は残し、中の言及を除く。
pub(crate) fn strip_mentions(html: &str) -> Stripped {
    strip_mentions_with(html, None)
}

/// `lookup` がある時は、言及の span を「@今の名前」に替える（無い時は空）。
/// 検索の照合など、名前を使わない呼び出しは `strip_mentions` を使う。
pub(crate) fn strip_mentions_with(html: &str, lookup: Option<MentionLookup<'_>>) -> Stripped {
    let mut ends = MentionEnds {
        html,
        found: HashMap::new(),
        comment_closes: true,
    };
    let mut text = String::new();
    let mut secrets = Vec::new();
    let mut from = 0;
    let mut i = 0;
    while let Some(n) = html[i..].find('<') {
        let at = i + n;
        let read = read_tag(html, at);
        let rejected = read
            .as_ref()
            .is_some_and(|tag| is_rejected_span(html, at, tag));
        let Some(tag) = read.filter(|_| !rejected) else {
            if !is_broken_span(&html[at..]) {
                i = at + 1;
                continue;
            }
            text.push_str(&html[from..at]);
            if rejected || is_broken_mention(html, at) {
                // 言及の終わりを決められないため、ここから末尾まで除く。
                secrets.push(html[at..].to_string());
                from = html.len();
                break;
            }
            let end = broken_span_end(html, at);
            secrets.push(html[at..end].to_string());
            from = end;
            i = end;
            continue;
        };
        let mention = tag.name == "span"
            && !tag.closing
            && tag
                .attr("data-type")
                .is_some_and(|value| value.eq_ignore_ascii_case("mention"));
        if !mention {
            // 属性の値は画面に出ないので、検索の照合では隠す側に数える。
            secrets.extend(tag.attrs.iter().map(|(_, value)| value.clone()));
            i = tag.end + 1;
            continue;
        }
        for (key, value) in &tag.attrs {
            if !MARKUP_ATTRS.contains(&key.as_str()) {
                secrets.push(key.clone());
            }
            secrets.push(value.clone());
        }
        let body = tag.end + 1;
        let (cut, end) = ends.find(body);
        if let Some(lookup) = lookup {
            // 名前を引く版：場面も項目も、見せてよい今の名前に替える。替えられない物は空にする。
            let scene = tag.attr("data-kind") == Some("scene");
            let id = tag.attr("data-id").unwrap_or_default();
            text.push_str(&html[from..at]);
            if let Some(name) = lookup(id, scene) {
                text.push('@');
                text.push_str(&name);
            }
            from = end;
            i = end;
            continue;
        }
        // 閉じた言及だけは `end` が `cut` より後になる。
        if end > cut && tag.attr("data-kind") == Some("scene") {
            // 場面名は伏せる対象でない。中へ進み、中の言及も同じ規則で除く。
            i = body;
            continue;
        }
        secrets.push(html[body..cut].to_string());
        text.push_str(&html[from..at]);
        from = end;
        i = end;
    }
    text.push_str(&html[from..]);
    secrets.retain(|secret| !secret.is_empty());
    Stripped {
        html: text,
        secrets,
    }
}
