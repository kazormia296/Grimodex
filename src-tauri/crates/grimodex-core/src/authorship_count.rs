use serde_json::Value;
use std::borrow::Cow;
use std::collections::BTreeMap;

#[derive(Default, Debug, PartialEq, Clone)]
pub struct AuthorshipCounts {
    pub human: u64,
    pub ai: u64,
    pub unknown: u64,
    pub unmarked: u64,
    pub ai_by_model: BTreeMap<String, u64>,
}

impl AuthorshipCounts {
    pub fn total(&self) -> u64 {
        self.human + self.ai + self.unknown + self.unmarked
    }
}

fn utf16_len(text: &str) -> u64 {
    text.encode_utf16().count() as u64
}

/// 印の属性（印が無ければ外側が None、属性が無ければ内側が None）の出どころへ len 字を足す。
fn add_len(mark: Option<Option<&Value>>, len: u64, counts: &mut AuthorshipCounts) {
    let attrs = mark.flatten();
    let source = mark.and_then(|_| {
        attrs
            .and_then(|attrs| attrs.get("source"))
            .map_or(Some("human"), Value::as_str)
    });

    match source {
        Some("human") => counts.human += len,
        Some("unknown") => counts.unknown += len,
        Some("ai") => {
            let model = attrs
                .and_then(|attrs| attrs.get("model"))
                .and_then(Value::as_str)
                .filter(|model| !model.is_empty())
                .unwrap_or("__unknown_model__");
            counts.ai += len;
            *counts.ai_by_model.entry(model.to_owned()).or_default() += len;
        }
        _ => counts.unmarked += len,
    }
}

fn authorship_mark(node: &Value) -> Option<Option<&Value>> {
    node.get("marks")
        .and_then(Value::as_array)
        .and_then(|marks| {
            marks
                .iter()
                .find(|mark| mark.get("type").and_then(Value::as_str) == Some("authorship"))
        })
        .map(|mark| mark.get("attrs"))
}

fn count_text(node: &Value, text: &str, counts: &mut AuthorshipCounts) {
    add_len(authorship_mark(node), utf16_len(text), counts);
}

/// 二つの印が、出どころとして同じか。`electron/shared/rubyAuthorship.ts` の sameAuthorship と同じ規則。
fn same_authorship(a: Option<&Value>, b: Option<&Value>) -> bool {
    let (Some(a), Some(b)) = (a, b) else {
        return a.is_none() && b.is_none();
    };
    let value = |attrs: &Value, key: &str| attrs.get(key).filter(|v| !v.is_null()).cloned();
    ["source", "model", "timestamp", "chatMessageId", "traceId"]
        .iter()
        .all(|key| value(a, key) == value(b, key))
        && (a.get("manualOverride") == Some(&Value::Bool(true)))
            == (b.get("manualOverride") == Some(&Value::Bool(true)))
}

/// ルビが控えている、親文字の文字ごとの印。`electron/shared/rubyAuthorship.ts` の
/// readRubyAuthorship と同じ規則で、使えない控えは None。
fn ruby_authorship_runs<'a>(
    node: &'a Value,
    base_len: u64,
    mark: Option<Option<&Value>>,
) -> Option<Vec<(u64, Option<&'a Value>)>> {
    let stored = node.pointer("/attrs/baseAuthorship")?.as_array()?;
    if stored.len() < 2 {
        return None;
    }
    let mut runs = Vec::with_capacity(stored.len());
    for run in stored {
        let len = run.get("length")?.as_u64().filter(|len| *len > 0)?;
        let attrs = match run.get("attrs")? {
            Value::Null => None,
            attrs => {
                let source = attrs.get("source").and_then(Value::as_str)?;
                matches!(source, "human" | "ai" | "unknown").then_some(())?;
                Some(attrs)
            }
        };
        runs.push((len, attrs));
    }
    if runs.iter().map(|(len, _)| len).sum::<u64>() != base_len {
        return None;
    }
    let first_of = |source: &str| {
        runs.iter()
            .filter_map(|(_, attrs)| *attrs)
            .find(|attrs| attrs.get("source").and_then(Value::as_str) == Some(source))
    };
    let merged = first_of("ai")
        .or_else(|| first_of("unknown"))
        .or_else(|| first_of("human"));
    same_authorship(merged, mark.flatten().filter(|attrs| attrs.is_object())).then_some(runs)
}

/// ルビは親文字だけを数える（ふりがなは数えない）。文字ごとの印の控えがあれば、それで分ける。
fn count_ruby(node: &Value, counts: &mut AuthorshipCounts) {
    let Some(base) = node.pointer("/attrs/base").and_then(Value::as_str) else {
        return;
    };
    let len = utf16_len(base);
    let mark = authorship_mark(node);
    match ruby_authorship_runs(node, len, mark) {
        Some(runs) => {
            for (len, attrs) in runs {
                add_len(attrs.map(Some), len, counts);
            }
        }
        None => add_len(mark, len, counts),
    }
}

/// Count text in a TipTap JSON doc. Non-doc values have no body text.
pub fn count_doc(doc: &Value) -> AuthorshipCounts {
    fn walk(node: &Value, counts: &mut AuthorshipCounts) {
        match node.get("type").and_then(Value::as_str) {
            Some("sceneBeat") => return,
            Some("text") => {
                if let Some(text) = node.get("text").and_then(Value::as_str) {
                    count_text(node, text, counts);
                }
            }
            Some("ruby") => count_ruby(node, counts),
            _ => {}
        }
        if let Some(content) = node.get("content").and_then(Value::as_array) {
            for child in content {
                walk(child, counts);
            }
        }
    }

    let mut counts = AuthorshipCounts::default();
    if doc.get("type").and_then(Value::as_str) == Some("doc") {
        walk(doc, &mut counts);
    }
    counts
}

pub(crate) fn parse_doc(text: &str) -> Option<Value> {
    let doc: Value = serde_json::from_str(text).ok()?;
    (doc.get("type").and_then(Value::as_str) == Some("doc")).then_some(doc)
}

/// Count JSON docs by mark and all other input as unmarked plain text.
pub fn count_json_or_plain(text: &str) -> AuthorshipCounts {
    if let Some(doc) = parse_doc(text) {
        return count_doc(&doc);
    }
    AuthorshipCounts {
        unmarked: utf16_len(text),
        ..AuthorshipCounts::default()
    }
}

/// `count_json_or_plain` と同じ読み。ただし先頭が `{` なのに parse できない値は None（数えられない）。
/// 読めた値（doc・平文）の結果は `count_json_or_plain` と変わらない。
pub fn try_count_json_or_plain(text: &str) -> Option<AuthorshipCounts> {
    try_count_with(text, count_json_or_plain)
}

/// 件数の読みの共通部分。組になっていない surrogate の escape を置き換えた文字列で JSON を読み、
/// 読めない `{` の値は None にする。平文・HTML へ渡すのは元の文字列（置き換えは parse にだけ使う）。
pub(crate) fn try_count_with(
    text: &str,
    plain: fn(&str) -> AuthorshipCounts,
) -> Option<AuthorshipCounts> {
    match serde_json::from_str::<Value>(&replace_lone_surrogate_escapes(text)) {
        Ok(doc) if doc.get("type").and_then(Value::as_str) == Some("doc") => Some(count_doc(&doc)),
        Err(_) if text.trim_start().starts_with('{') => None,
        _ => Some(plain(text)),
    }
}

/// JSON の文字列 escape のうち、組になっていない surrogate（`\ud800`〜`\udfff`）だけを `\ufffd` に置き換える。
/// 6 バイトを 6 バイトで置き換えるので、UTF-16 の長さは変わらない。
/// 組になった `\ud83d\ude00` と、`\\` で逃がした文字（`\\ud83d` など）は変えない。
pub(crate) fn replace_lone_surrogate_escapes(text: &str) -> Cow<'_, str> {
    let bytes = text.as_bytes();
    let mut out: Option<String> = None;
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        let Some(unit) = unicode_escape_at(bytes, i) else {
            // `\\` や `\"` などの 2 バイトの escape は組で飛ばし、2 文字目の `\` を次の escape の始まりにしない。
            i += 2;
            continue;
        };
        if !(0xD800..=0xDFFF).contains(&unit) {
            i += 6;
            continue;
        }
        if (0xD800..=0xDBFF).contains(&unit)
            && unicode_escape_at(bytes, i + 6).is_some_and(|low| (0xDC00..=0xDFFF).contains(&low))
        {
            i += 12;
            continue;
        }
        let buf = out.get_or_insert_with(String::new);
        buf.push_str(&text[copied..i]);
        buf.push_str(r"\ufffd");
        i += 6;
        copied = i;
    }
    match out {
        Some(mut buf) => {
            buf.push_str(&text[copied..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(text),
    }
}

/// `at` に `\uXXXX`（16 進 4 桁。大文字・小文字は問わない）があれば、その code unit を返す。
fn unicode_escape_at(bytes: &[u8], at: usize) -> Option<u16> {
    if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
        return None;
    }
    let digits = std::str::from_utf8(bytes.get(at + 2..at + 6)?).ok()?;
    if !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    u16::from_str_radix(digits, 16).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn matches_shared_fixture() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/authorship_count_cases.json"
        ))
        .expect("valid authorship count fixture");
        for case in fixture["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().expect("case name");
            let text = case["value"].as_str().expect("case input");
            let expected = &case["expected"];
            let counts = count_json_or_plain(text);
            assert_eq!(
                json!({
                    "human": counts.human,
                    "ai": counts.ai,
                    "unknown": counts.unknown,
                    "unmarked": counts.unmarked,
                    "aiByModel": counts.ai_by_model,
                }),
                *expected,
                "{name}"
            );
            let expected_total: u64 = ["human", "ai", "unknown", "unmarked"]
                .iter()
                .map(|key| expected[*key].as_u64().expect("expected count"))
                .sum();
            assert_eq!(counts.total(), expected_total, "{name}: total");
        }
    }

    #[test]
    fn try_count_matches_the_shared_fixture_except_unreadable_objects() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/authorship_count_cases.json"
        ))
        .expect("valid authorship count fixture");
        let unreadable: Vec<&str> = fixture["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .filter(|case| {
                try_count_json_or_plain(case["value"].as_str().expect("case input")).is_none()
            })
            .map(|case| case["name"].as_str().expect("case name"))
            .collect();
        assert_eq!(unreadable, ["plain-invalid-json"]);
        for case in fixture["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().expect("case name");
            let text = case["value"].as_str().expect("case input");
            let unreadable_object =
                text.trim_start().starts_with('{') && serde_json::from_str::<Value>(text).is_err();
            let expected = (!unreadable_object).then(|| count_json_or_plain(text));
            assert_eq!(try_count_json_or_plain(text), expected, "{name}");
        }
    }

    #[test]
    fn lone_surrogate_escapes_are_replaced_only_when_unpaired() {
        for (input, expected) in [
            (r"\ud83d\ude00", r"\ud83d\ude00"),
            (r"\\ud83d", r"\\ud83d"),
            (r"\ud83d", r"\ufffd"),
            (r"\ude00", r"\ufffd"),
            (r"\ud83d\\ude00", r"\ufffd\\ude00"),
            (r"\\\ud83d", r"\\\ufffd"),
            (r"\ud83d\ud83d\ude00", r"\ufffd\ud83d\ude00"),
            (r"\uD83D", r"\ufffd"),
        ] {
            let replaced = replace_lone_surrogate_escapes(input);
            assert_eq!(replaced, expected, "{input}");
            assert_eq!(replaced.len(), input.len(), "{input}: length");
        }
        assert!(matches!(
            replace_lone_surrogate_escapes(r"\ud83d\ude00"),
            Cow::Borrowed(_)
        ));
    }

    #[test]
    fn try_count_skips_leading_whitespace_before_unreadable_objects() {
        let inputs = [" \n{\"type\":\"doc\"", "\u{3000}{\"type\":\"doc\""];
        assert_eq!(inputs.map(try_count_json_or_plain), [None, None]);
    }

    #[test]
    fn try_count_separates_split_marks_and_unreadable_values() {
        let split = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\ud83d","marks":[{"type":"authorship","attrs":{"source":"ai","model":"m1"}}]},{"type":"text","text":"\ude00"}]}]}"#;
        let counts = try_count_json_or_plain(split).expect("split marks are readable");
        assert_eq!((counts.ai, counts.unmarked, counts.total()), (1, 1, 2));
        let deep = format!(
            r#"{{"type":"doc","x":{}{}}}"#,
            "[".repeat(200),
            "]".repeat(200)
        );
        for broken in [r#"{"type":"doc""#, deep.as_str()] {
            assert_eq!(try_count_json_or_plain(broken), None, "unreadable value");
        }
        assert_eq!(try_count_json_or_plain("くけ").map(|c| c.unmarked), Some(2));
        assert_eq!(try_count_json_or_plain("{}").map(|c| c.unmarked), Some(2));
    }
}
