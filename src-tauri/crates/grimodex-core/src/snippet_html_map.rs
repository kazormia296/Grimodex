//! 保存 HTML の確認済み部分集合。HTML の修復も、旧行の所属・版の推定もしない。
use std::{collections::BTreeMap, ops::Range};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Region {
    Free,
    Covered,
    Excluded,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Letter {
    pub(crate) text: char,
    pub(crate) bytes: Range<usize>,
    pub(crate) legacy: Range<usize>,
    pub(crate) pm: Range<usize>,
    pub(crate) region: Region,
}

// 読み手自身は DOM を再帰的に下る。未検証の深さを Rust だけで受理しない。
const MAX_DEPTH: usize = 64;
const BOLD: u8 = 1;
const ITALIC: u8 = 2;
const AUTHORSHIP: u8 = 4;
const INLINE_CODE: u8 = 8;

#[derive(Clone, Copy)]
struct Frame<'a> {
    tag: &'a str,
    marks: u8,
    content_start: usize,
    first_letter: usize,
}

impl Frame<'_> {
    fn expects_blocks(self) -> bool {
        matches!(self.tag, "" | "div" | "blockquote")
    }
}

type Attrs<'a> = BTreeMap<&'a str, &'a str>;

fn name<'a>(rest: &mut &'a str) -> Option<&'a str> {
    let end = rest
        .bytes()
        .take_while(|b| b.is_ascii_lowercase() || *b == b'-')
        .count();
    let (name, tail) = rest.split_at(end);
    *rest = tail;
    (!name.is_empty()).then_some(name)
}

// 保存時の小文字名と引用された属性値だけ。値の中の '>' ではタグを閉じない。
fn start_tag<'a>(rest: &mut &'a str) -> Option<(&'a str, Attrs<'a>)> {
    let tag = name(rest)?;
    let mut attrs = Attrs::new();
    loop {
        if let Some(tail) = rest.strip_prefix('>') {
            *rest = tail;
            return Some((tag, attrs));
        }
        *rest = rest.strip_prefix(' ')?.trim_start_matches(' ');
        if rest.starts_with('>') {
            continue;
        }
        if attrs.len() == 16 {
            return None;
        }
        let key = name(rest)?;
        let value = rest.strip_prefix('=')?;
        let quote = value.chars().next()?;
        if !matches!(quote, '\'' | '"') {
            return None;
        }
        let (value, tail) = value[1..].split_once(quote)?;
        if value.contains(['&', '<']) || value.chars().any(char::is_control) {
            return None;
        }
        if attrs.insert(key, value).is_some() {
            return None;
        }
        *rest = tail;
    }
}

fn only(attrs: &Attrs<'_>, keys: &[&str]) -> bool {
    attrs.keys().all(|key| keys.contains(key))
}

// TipTap の既定の fromString は符号付き十進数と真偽値を文字列のまま残さない。
pub(super) fn stays_string(value: &str) -> bool {
    if value.chars().any(|c| c.is_control() || noncharacter(c)) {
        return false;
    }
    let unsigned = value.strip_prefix(['+', '-']).unwrap_or(value);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or(("", unsigned));
    let decimal = !fraction.is_empty()
        && whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit());
    !decimal && !matches!(value, "true" | "false")
}

fn authorship(attrs: &Attrs<'_>) -> bool {
    let source = attrs.get("source").copied().unwrap_or("human");
    matches!(source, "human" | "ai" | "unknown")
        && attrs.get("data-authorship") == Some(&source)
        && attrs.iter().all(|(&key, &value)| match key {
            "data-authorship" | "source" => true,
            "timestamp" | "model" | "chatmessageid" | "traceid" | "toolname" | "toolversion" => {
                stays_string(value)
            }
            "manualoverride" => matches!(value, "true" | "false"),
            "originallength" => value
                .parse::<u64>()
                .is_ok_and(|n| n < (1 << 53) && n.to_string() == value),
            _ => false,
        })
}

fn generated_prose(attrs: &Attrs<'_>) -> bool {
    attrs.get("data-type") == Some(&"generated-prose-block")
        && attrs
            .get("class")
            .is_none_or(|s| *s == "generated-prose-block")
        && attrs.get("data-modified").is_none_or(|s| *s == "true")
        && attrs.get("data-beat-id").is_none_or(|s| !s.is_empty())
        && only(
            attrs,
            &["data-type", "class", "data-beat-id", "data-modified"],
        )
}

fn mention_label<'a>(attrs: &Attrs<'a>) -> Option<&'a str> {
    let id = attrs.get("data-id");
    if attrs.get("data-type") != Some(&"mention")
        || id.is_some_and(|s| s.is_empty())
        || attrs
            .get("data-entry-id")
            .is_some_and(|entry| Some(entry) != id)
        || attrs.get("data-label").is_some_and(|s| s.is_empty())
        || attrs
            .get("data-role")
            .is_some_and(|s| !matches!(*s, "mentioned" | "actor" | "target"))
        || attrs.get("data-kind").is_some_and(|s| *s != "scene")
        || attrs.get("class").is_some_and(|s| *s != "mention")
        || attrs
            .get("data-mention-suggestion-char")
            .is_some_and(|s| *s != "@")
        || !only(
            attrs,
            &[
                "data-type",
                "class",
                "data-id",
                "data-label",
                "data-entry-id",
                "data-role",
                "data-kind",
                "data-mention-suggestion-char",
            ],
        )
    {
        return None;
    }
    attrs.get("data-label").or(id).copied()
}

fn noncharacter(c: char) -> bool {
    ('\u{fdd0}'..='\u{fdef}').contains(&c) || (c as u32 & 0xffff) >= 0xfffe
}

fn scalar(text: &str) -> Option<(char, usize)> {
    let (c, bytes) = if let Some(tail) = text.strip_prefix('&') {
        let (entity, _) = tail.split_once(';')?;
        if entity.len() > 8 {
            return None;
        }
        let c = match entity {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                let digits = entity.strip_prefix('#')?;
                let (digits, radix) = digits
                    .strip_prefix(['x', 'X'])
                    .map_or((digits, 10), |s| (s, 16));
                if !digits.chars().all(|c| c.is_digit(radix)) {
                    return None;
                }
                char::from_u32(u32::from_str_radix(digits, radix).ok()?)?
            }
        };
        (c, entity.len() + 2)
    } else {
        let c = text.chars().next()?;
        (c, c.len_utf8())
    };
    // CR/LF、HTML の制御文字再写像、空白の正規化を座標に含めない。
    if c.is_control() || noncharacter(c) || (c != ' ' && c.is_whitespace()) {
        return None;
    }
    Some((c, bytes))
}

#[derive(Default)]
struct Map {
    letters: Vec<Letter>,
    legacy: usize,
    pm: usize,
    ends_in_paragraph: bool,
    rewritten_on_load: bool,
}

// StarterKit の自動リンクを Rust に再実装せず、段落に URL の綴りがあり得れば保留する。
// 本文は復号済み。装飾の境界は単語を切らず、空白・atom は切る。
fn may_autolink(letters: &[Letter]) -> bool {
    letters.windows(3).any(|w| {
        matches!(w[1].text, '.' | ':')
            && w[1].region != Region::Excluded
            && w[0].text != ' '
            && w[2].text != ' '
            && w[0].pm.end == w[1].pm.start
            && w[1].pm.end == w[2].pm.start
    })
}

impl Map {
    fn text(&mut self, mut text: &str, mut start: usize, marks: u8) -> Option<()> {
        let region = if marks & AUTHORSHIP != 0 {
            Region::Covered
        } else if marks & INLINE_CODE != 0 {
            Region::Excluded
        } else {
            Region::Free
        };
        while !text.is_empty() {
            let (c, bytes) = scalar(text)?;
            let width = c.len_utf16();
            self.letters.push(Letter {
                text: c,
                bytes: start..start + bytes,
                legacy: self.legacy..self.legacy + width,
                pm: self.pm..self.pm + width,
                region,
            });
            self.legacy += width;
            self.pm += width;
            start += bytes;
            text = &text[bytes..];
        }
        Some(())
    }

    fn open<'a>(
        &mut self,
        rest: &mut &'a str,
        total: usize,
        parent: Frame<'_>,
        stack: &mut Vec<Frame<'a>>,
    ) -> Option<()> {
        let (tag, attrs) = start_tag(rest)?;
        // pre/code はまとめて読むが、reader が下る HTML 要素は二つ。
        let depth = stack.len() + if tag == "pre" { 2 } else { 1 };
        let block = matches!(tag, "p" | "div" | "blockquote" | "pre");
        if depth > MAX_DEPTH || block != parent.expects_blocks() || parent.tag == "code" {
            return None;
        }
        if stack.is_empty() {
            // trailingNode が見るのは最上位の最後のノード。コメントや子段落ではない。
            self.ends_in_paragraph = tag == "p";
        }
        let mark = match tag {
            "p" | "blockquote" if attrs.is_empty() => 0,
            "div" if generated_prose(&attrs) => {
                // sceneBeat は対応表の対象外。ID 付きは再適用で外れ、ID なしは中央で modified になる。
                self.rewritten_on_load |=
                    attrs.contains_key("data-beat-id") || !attrs.contains_key("data-modified");
                0
            }
            "div" if attrs.get("class") == Some(&"scene-break") && attrs.len() == 1 => {
                if take_text(rest) != "* * *" {
                    return None;
                }
                close(rest, tag)?;
                self.pm += 1;
                return Some(());
            }
            "span" if attrs.contains_key("data-type") => {
                let label = mention_label(&attrs)?;
                if take_text(rest).strip_prefix('@') != Some(label) {
                    return None;
                }
                close(rest, tag)?;
                self.pm += 1;
                return Some(());
            }
            "br" if attrs.is_empty() => {
                self.pm += 1;
                return Some(());
            }
            "pre" if attrs.is_empty() => {
                *rest = rest.strip_prefix("<code>")?;
                self.pm += 1;
                let start = total - rest.len();
                self.text(take_text(rest), start, 0)?;
                close(rest, "code")?;
                close(rest, tag)?;
                self.pm += 1;
                return Some(());
            }
            "strong" if attrs.is_empty() => BOLD,
            "em" if attrs.is_empty() => ITALIC,
            "span" if authorship(&attrs) => AUTHORSHIP,
            "code" if attrs.is_empty() && parent.marks == 0 => INLINE_CODE,
            _ => return None, // ruby・sceneBeat など、座標方式を推定しない。
        };
        if parent.marks & mark != 0 {
            return None;
        }
        if block {
            self.pm += 1;
        }
        stack.push(Frame {
            tag,
            marks: parent.marks | mark,
            content_start: self.pm,
            first_letter: self.letters.len(),
        });
        Some(())
    }
}

fn close(rest: &mut &str, tag: &str) -> Option<()> {
    *rest = rest
        .strip_prefix("</")?
        .strip_prefix(tag)?
        .strip_prefix('>')?;
    Some(())
}

fn take_text<'a>(rest: &mut &'a str) -> &'a str {
    let (text, tail) = rest.split_at(rest.find('<').unwrap_or(rest.len()));
    *rest = tail;
    text
}

// readStoredBody.ts の STORED_HTML_START と同じ。形式の識別と投影できるタグの判定は別。
fn is_stored_html(html: &str) -> bool {
    [
        "<p",
        "<h1",
        "<h2",
        "<h3",
        "<h4",
        "<h5",
        "<h6",
        "<blockquote",
        "<ul",
        "<ol",
        "<pre",
        "<table",
        "<div",
        "<hr",
    ]
    .iter()
    .filter_map(|tag| html.strip_prefix(tag))
    .any(|tail| tail.starts_with([' ', '\t', '\r', '\n', '\x0c', '/', '>']))
}

/// 旧 PM writer の text の連結（UTF-16）に限る。atom は PM で 1、旧座標では 0。
/// 端点を返すのは文書の末尾まで実 reader と対応した場合だけ。
pub(crate) fn snippet_html_map(html: &str) -> Option<Vec<Letter>> {
    parse(html).map(|map| map.letters)
}

/// 座標が合っても、Editor に渡した時点でノードや属性が変わる文書は投影しない。
pub(super) fn projection_map(html: &str) -> Option<Vec<Letter>> {
    let map = parse(html)?;
    (map.ends_in_paragraph && !map.rewritten_on_load).then_some(map.letters)
}

fn parse(html: &str) -> Option<Map> {
    if !is_stored_html(html) {
        return None;
    }
    // HTML 入力自体の parse error は、読み飛ばすコメント・atom・属性の中でも同じ。
    if html
        .chars()
        .any(|c| noncharacter(c) || (c.is_control() && !c.is_ascii_whitespace()))
    {
        return None;
    }
    let mut rest = html;
    let mut map = Map::default();
    let root = Frame {
        tag: "",
        marks: 0,
        content_start: 0,
        first_letter: 0,
    };
    let mut stack: Vec<Frame<'_>> = Vec::new();
    while !rest.is_empty() {
        let parent = stack.last().copied().unwrap_or(root);
        if let Some(tail) = rest.strip_prefix("<!--") {
            let (comment, tail) = tail.split_once("-->")?;
            if comment.starts_with('>')
                || comment.starts_with("->")
                || comment.contains("--")
                || comment.ends_with('-')
            {
                return None;
            }
            rest = tail;
        } else if rest.starts_with("</") {
            stack.pop()?;
            close(&mut rest, parent.tag)?;
            // 空段落は保存形式だが、空の装飾が消える／引用に段落が補われる場合は保留。
            if parent.tag != "p" && parent.content_start == map.pm {
                return None;
            }
            if parent.tag == "p" {
                map.rewritten_on_load |= may_autolink(&map.letters[parent.first_letter..]);
            }
            if parent.expects_blocks() || parent.tag == "p" {
                map.pm += 1;
            }
        } else if let Some(tail) = rest.strip_prefix('<') {
            rest = tail;
            map.open(&mut rest, html.len(), parent, &mut stack)?;
        } else {
            if parent.expects_blocks() {
                return None;
            }
            let start = html.len() - rest.len();
            map.text(take_text(&mut rest), start, parent.marks)?;
        }
    }
    stack.is_empty().then_some(map)
}

#[cfg(test)]
mod tests;
