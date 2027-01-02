use serde::de::IgnoredAny;
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn parse_summary_document(value: &str) -> Option<Value> {
    // 旧来の平文が偶然 doc の形をしている場合も文書として読む。
    serde_json::from_str::<Value>(value)
        .ok()
        .filter(|node| node.get("type").and_then(Value::as_str) == Some("doc"))
}

pub fn is_summary_document(value: &str) -> bool {
    parse_summary_document(value).is_some()
}

fn node_plain(node: &Value) -> String {
    match node.get("type").and_then(Value::as_str) {
        Some("text") => node
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        Some("hardBreak") => "\n".to_owned(),
        kind => node
            .get("content")
            .and_then(Value::as_array)
            .map(|children| {
                let separator = if kind == Some("paragraph") { "" } else { "\n" };
                children
                    .iter()
                    .map(node_plain)
                    .collect::<Vec<_>>()
                    .join(separator)
            })
            .unwrap_or_default(),
    }
}

pub fn summary_plain(value: &str) -> String {
    match parse_summary_document(value) {
        Some(doc) => node_plain(&doc),
        None => value.to_owned(),
    }
}

pub fn summary_plain_opt(value: Option<&str>) -> Option<String> {
    value.map(summary_plain)
}

pub struct SummaryForAi {
    pub text: Option<String>,
    pub unreadable: bool,
}

pub fn summary_for_ai(value: Option<&str>) -> SummaryForAi {
    // 単独サロゲートを含む文書も保存値の判定で除かれる。
    let unreadable = !is_readable_stored_summary(value);
    SummaryForAi {
        text: if unreadable {
            None
        } else {
            value.map(summary_plain)
        },
        unreadable,
    }
}

pub fn is_readable_stored_summary(value: Option<&str>) -> bool {
    let Some(raw) = value else { return true };
    match serde_json::from_str::<Value>(raw) {
        Ok(node) => node["type"] != "doc" || readable_summary_node(&node, None),
        Err(_) => unrepresentable_root_type(raw).as_deref() != Some("doc"),
    }
}

// Value の深さ・数値・文字列の制約で失敗しても、壊れた JSON と doc を区別する。
fn unrepresentable_root_type(raw: &str) -> Option<String> {
    let mut fields = raw.trim_start().strip_prefix('{')?;
    serde_json::from_str::<IgnoredAny>(raw).ok()?;

    // 子は再帰せずに読み飛ばす。重複した type は JSON.parse と同じく最後を採る。
    let mut kind = None;
    loop {
        let (key, rest) = split_json_value(fields)?;
        let (value, rest) = split_json_value(rest.trim_start().strip_prefix(':')?)?;
        if serde_json::from_str::<String>(key).ok().as_deref() == Some("type") {
            kind = serde_json::from_str::<String>(value).ok();
        }
        let Some(next) = rest.trim_start().strip_prefix(',') else {
            return kind;
        };
        fields = next;
    }
}

fn split_json_value(raw: &str) -> Option<(&str, &str)> {
    let mut stream = serde_json::Deserializer::from_str(raw).into_iter::<IgnoredAny>();
    stream.next()?.ok()?;
    Some(raw.split_at(stream.byte_offset()))
}

fn readable_summary_node(node: &Value, parent: Option<&str>) -> bool {
    let Some(fields) = node.as_object() else {
        return false;
    };
    let Some(kind) = node["type"].as_str() else {
        return false;
    };
    match (parent, kind) {
        (None, "doc") | (Some("doc"), "paragraph") | (Some("paragraph"), "hardBreak") => {}
        (Some("paragraph"), "text") if node["text"].is_string() => {}
        _ => return false,
    }
    fields.iter().all(|(key, value)| match key.as_str() {
        "type" => true,
        "text" => kind == "text",
        "attrs" => value.as_object().is_some_and(|attrs| attrs.is_empty()),
        "content" => value.as_array().is_some_and(|children| {
            children
                .iter()
                .all(|child| readable_summary_node(child, Some(kind)))
        }),
        "marks" => value.as_array().is_some_and(|marks| {
            marks.len() <= 1
                && marks
                    .iter()
                    .all(|mark| kind == "text" && readable_authorship_mark(mark))
        }),
        _ => false,
    })
}

fn readable_authorship_mark(mark: &Value) -> bool {
    let Some(fields) = mark.as_object() else {
        return false;
    };
    if fields.len() != 2 || mark["type"] != "authorship" {
        return false;
    }
    let Some(attrs) = mark["attrs"].as_object() else {
        return false;
    };
    if !matches!(
        attrs.get("source").and_then(Value::as_str),
        Some("human" | "ai" | "unknown")
    ) {
        return false;
    }
    attrs.iter().all(|(key, value)| match key.as_str() {
        "source" => true,
        "timestamp" | "model" | "chatMessageId" | "traceId" | "toolName" | "toolVersion" => {
            value.is_null() || value.is_string()
        }
        "manualOverride" => value.is_boolean(),
        "originalLength" => {
            value.is_null()
                || value
                    .as_f64()
                    .is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
        }
        _ => false,
    })
}

pub fn summary_doc_from_plain(plain: &str) -> String {
    doc_from_plain(plain, None)
}

fn doc_from_plain(plain: &str, mark: Option<&Value>) -> String {
    let content: Vec<_> = plain
        .split('\n')
        .map(|line| {
            if line.is_empty() {
                paragraph(Vec::new())
            } else {
                paragraph(vec![text_node(line, mark.cloned().into_iter().collect())])
            }
        })
        .collect();
    json!({"type": "doc", "content": content}).to_string()
}

pub struct AiMarkAttrs<'a> {
    pub model: Option<&'a str>,
    /// 呼び手が渡す RFC 3339 の時刻。
    pub timestamp: &'a str,
    pub chat_message_id: Option<&'a str>,
    pub trace_id: Option<&'a str>,
}

pub enum SummaryOrigin<'a> {
    Text,
    Unmarked,
    Ai(AiMarkAttrs<'a>),
}

fn document_storage(doc: &Value) -> String {
    let normalized = normalize_document(doc);
    if node_plain(&normalized).is_empty() {
        String::new()
    } else {
        normalized.to_string()
    }
}

/// 保存値の旧平文と空文字は許容し、文書は保存時のバイト列と照合する。
pub fn is_valid_stored_summary(value: &str) -> bool {
    match serde_json::from_str::<Value>(value) {
        Ok(node) => node["type"] != "doc" || document_storage(&node) == value,
        Err(_) => unrepresentable_root_type(value).as_deref() != Some("doc"),
    }
}

/// 保存用に概要を正規化する。文字と AI の入力は文書の形でも平文として扱う。
pub fn normalize_summary_for_storage(
    value: &str,
    origin: &SummaryOrigin<'_>,
    current: Option<&str>,
) -> String {
    if value.is_empty() {
        return String::new();
    }
    if matches!(origin, SummaryOrigin::Unmarked) {
        if let Some(doc) = parse_summary_document(value) {
            // 平文が同じでも、入力文書の出典編集は残す。
            return document_storage(&doc);
        }
    }
    let summary_lf = |text: &str| text.replace("\r\n", "\n").replace('\r', "\n");
    if let Some(current) =
        current.filter(|current| summary_lf(&summary_plain(current)) == summary_lf(value))
    {
        return current.to_owned();
    }
    match origin {
        SummaryOrigin::Unmarked | SummaryOrigin::Text => summary_doc_from_plain(value),
        SummaryOrigin::Ai(attrs) => {
            let model = attrs.model.filter(|model| {
                !model
                    .strip_prefix("__lane_")
                    .is_some_and(|suffix| suffix.ends_with("__"))
            });
            let mark = authorship_mark(&json!({
                "source": "ai",
                "model": model,
                "timestamp": attrs.timestamp,
                "chatMessageId": attrs.chat_message_id,
                "traceId": attrs.trace_id,
            }));
            doc_from_plain(value, Some(&mark))
        }
    }
}

pub fn normalize_stored_summary(value: &str, current: Option<&str>) -> Option<String> {
    // 読めない文書（単独のサロゲート、深すぎる入れ子）は、平文として包まず拒む。
    if !is_valid_stored_summary(value) {
        return None;
    }
    if value.is_empty() {
        return Some(String::new());
    }
    if !is_summary_document(value) {
        return Some(normalize_summary_for_storage(
            value,
            &SummaryOrigin::Unmarked,
            current,
        ));
    }
    let normalized = normalize_summary_for_storage(value, &SummaryOrigin::Unmarked, None);
    (normalized == value).then(|| value.to_owned())
}

fn authorship_mark(attrs: &Value) -> Value {
    let string = |key: &str| attrs.get(key).and_then(Value::as_str);
    let source = string("source")
        .filter(|source| matches!(*source, "ai" | "human" | "unknown"))
        .unwrap_or("unknown");
    // キーの順は AuthorshipMark.ts の addAttributes と揃える。
    json!({"type": "authorship", "attrs": {
        "source": source,
        "timestamp": string("timestamp"),
        "model": string("model"),
        "chatMessageId": string("chatMessageId"),
        "traceId": string("traceId"),
        "toolName": string("toolName"),
        "toolVersion": string("toolVersion"),
        "manualOverride": attrs.get("manualOverride").and_then(Value::as_bool).unwrap_or(false),
        "originalLength": attrs.get("originalLength").filter(|n| n.is_i64() || n.is_u64()),
    }})
}

fn text_node(text: &str, marks: Vec<Value>) -> Value {
    if marks.is_empty() {
        json!({"type": "text", "text": text})
    } else {
        json!({"type": "text", "text": text, "marks": marks})
    }
}

fn paragraph(content: Vec<Value>) -> Value {
    if content.is_empty() {
        json!({"type": "paragraph"})
    } else {
        json!({"type": "paragraph", "content": content})
    }
}

/// 呼び手がこの概要欄用に選んだ legacy summary lane の範囲。
pub struct LegacySummarySpan<'a> {
    /// 平文の UTF-16 での半開区間 [from, to)。改行も 1 と数える。
    pub from: i64,
    pub to: i64,
    pub source: &'a str,
    pub timestamp: Option<&'a str>,
    pub chat_message_id: Option<&'a str>,
    pub trace_id: Option<&'a str>,
}

pub enum LegacySummaryProjection<'a> {
    /// NULL または既存文書。範囲を評価せず、保存値をそのまま返す。
    Unchanged(Option<&'a str>),
    Plain {
        storage: String,
        /// 元の範囲配列における不正な範囲の添字。
        invalid_span_indices: Vec<usize>,
        /// 元の範囲配列における、別の有効な非空範囲と重なる範囲の添字。
        overlapping_span_indices: Vec<usize>,
    },
}

fn requested_boundaries(
    plain: &str,
    spans: &[LegacySummarySpan<'_>],
) -> BTreeMap<i64, Option<usize>> {
    let mut boundaries: BTreeMap<_, _> = spans
        .iter()
        .flat_map(|span| [(span.from, None), (span.to, None)])
        .collect();
    let mut chars = plain.chars();
    let (mut utf16, mut byte) = (0_i64, 0);
    for (&offset, boundary) in &mut boundaries {
        while utf16 < offset {
            let Some(ch) = chars.next() else { break };
            utf16 += ch.len_utf16() as i64;
            byte += ch.len_utf8();
        }
        *boundary = (utf16 == offset).then_some(byte);
    }
    boundaries
}

/// 旧平文だけを文書へ写す。行の消費や記録は呼び手に委ねる。
pub fn project_legacy_summary<'a>(
    value: Option<&'a str>,
    spans: &[LegacySummarySpan<'_>],
) -> LegacySummaryProjection<'a> {
    let Some(plain) = value.filter(|value| !is_summary_document(value)) else {
        return LegacySummaryProjection::Unchanged(value);
    };

    let mut ranges = Vec::new();
    let mut invalid_span_indices = Vec::new();
    let boundaries = requested_boundaries(plain, spans);
    for (index, span) in spans.iter().enumerate() {
        match (boundaries[&span.from], boundaries[&span.to]) {
            (Some(from), Some(to)) if from < to => ranges.push((from, to, index)),
            (Some(from), Some(to)) if from == to => {}
            _ => invalid_span_indices.push(index),
        }
    }

    ranges.sort_unstable();
    let mut overlapping_span_indices = Vec::new();
    let mut projected: Vec<(usize, usize, Value)> = Vec::new();
    let mut furthest_end = 0;
    for (i, &(from, to, index)) in ranges.iter().enumerate() {
        // 先行範囲の最大終端と次の開始を見れば、重なる全範囲を除ける。
        let overlaps = from < furthest_end || ranges.get(i + 1).is_some_and(|next| next.0 < to);
        furthest_end = furthest_end.max(to);
        if overlaps {
            overlapping_span_indices.push(index);
            continue;
        }
        let span = &spans[index];
        let mark = authorship_mark(&json!({
            "source": span.source,
            "timestamp": span.timestamp,
            "chatMessageId": span.chat_message_id,
            "traceId": span.trace_id,
        }));
        if let Some((_, previous_end, previous_mark)) = projected.last_mut() {
            if *previous_end == from && *previous_mark == mark {
                *previous_end = to;
                continue;
            }
        }
        projected.push((from, to, mark));
    }
    overlapping_span_indices.sort_unstable();

    let storage = if plain.is_empty() {
        String::new()
    } else if projected.is_empty() {
        summary_doc_from_plain(plain)
    } else {
        doc_from_projected_spans(plain, &projected)
    };
    LegacySummaryProjection::Plain {
        storage,
        invalid_span_indices,
        overlapping_span_indices,
    }
}

fn doc_from_projected_spans(plain: &str, ranges: &[(usize, usize, Value)]) -> String {
    let mut ranges = ranges.iter().peekable();
    let mut line_start = 0;
    let mut paragraphs = Vec::new();
    for line in plain.split('\n') {
        let line_end = line_start + line.len();
        let mut cursor = line_start;
        let mut content = Vec::new();
        while let Some(&(from, to, ref mark)) = ranges.peek().copied().filter(|r| r.0 < line_end) {
            let start = from.max(line_start);
            let end = to.min(line_end);
            if start < end {
                if cursor < start {
                    content.push(text_node(&plain[cursor..start], vec![]));
                }
                content.push(text_node(&plain[start..end], vec![mark.clone()]));
                cursor = end;
            }
            if to > line_end {
                break;
            }
            ranges.next();
        }
        if cursor < line_end {
            content.push(text_node(&plain[cursor..line_end], vec![]));
        }
        paragraphs.push(paragraph(content));
        line_start = line_end + 1;
    }
    json!({"type": "doc", "content": paragraphs}).to_string()
}

fn children(node: &Value) -> impl Iterator<Item = &Value> {
    node.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn collect_inline(node: &Value, keep_breaks: bool, content: &mut Vec<Value>) {
    match node.get("type").and_then(Value::as_str) {
        Some("text") => {
            if let Some(text) = node
                .get("text")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
            {
                let marks = node
                    .get("marks")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter(|mark| mark.get("type").and_then(Value::as_str) == Some("authorship"))
                    .map(|mark| authorship_mark(&mark["attrs"]))
                    .collect();
                content.push(text_node(text, marks));
            }
        }
        Some("hardBreak") if keep_breaks => content.push(json!({"type": "hardBreak"})),
        Some("hardBreak") => {}
        kind => {
            // 未許可の node の下では text だけを取り出す。
            let keep_breaks = keep_breaks && matches!(kind, Some("doc" | "paragraph"));
            for child in children(node) {
                collect_inline(child, keep_breaks, content);
            }
        }
    }
}

fn normalize_document(doc: &Value) -> Value {
    let content: Vec<_> = children(doc)
        .filter_map(|block| {
            let mut inline = Vec::new();
            collect_inline(block, true, &mut inline);
            if inline.is_empty() && block.get("type").and_then(Value::as_str) != Some("paragraph") {
                return None;
            }
            Some(paragraph(inline))
        })
        .collect();
    json!({"type": "doc", "content": content})
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Cases {
        plain_to_doc: Vec<PlainToDoc>,
        doc_to_plain: Vec<DocToPlain>,
        is_document: Vec<IsDocument>,
    }

    #[derive(Deserialize)]
    struct PlainToDoc {
        name: String,
        plain: String,
        doc: String,
    }

    #[derive(Deserialize)]
    struct DocToPlain {
        name: String,
        value: String,
        plain: String,
    }

    #[derive(Deserialize)]
    struct IsDocument {
        name: String,
        value: String,
        expected: bool,
    }

    fn cases() -> Cases {
        serde_json::from_str(include_str!(
            "../tests/fixtures/summary_document_cases.json"
        ))
        .expect("valid summary document fixture")
    }

    #[derive(Deserialize)]
    struct ReadSafetyCase {
        name: String,
        stored: Option<String>,
        readable: bool,
    }

    fn read_safety_cases() -> Vec<ReadSafetyCase> {
        #[derive(Deserialize)]
        struct Fixture {
            cases: Vec<ReadSafetyCase>,
        }
        serde_json::from_str::<Fixture>(include_str!("../tests/fixtures/summary_read_safety.json"))
            .expect("valid summary read safety fixture")
            .cases
    }

    fn ai_cases() -> Vec<ReadSafetyCase> {
        #[derive(Deserialize)]
        struct Fixture {
            cases: Vec<ReadSafetyCase>,
        }
        serde_json::from_str::<Fixture>(include_str!("../tests/fixtures/summary_for_ai_cases.json"))
            .unwrap()
            .cases
    }

    #[test]
    fn summary_document_characterizes_json_limits() {
        for case in ai_cases() {
            let stored = case.stored.unwrap();
            let expected = match case.name.as_str() {
                "duplicate-number" | "duplicate-depth" => &stored,
                "pair" | "emoji" => "😀",
                "escaped" => r"\ud800",
                _ => &stored,
            };
            assert_eq!(summary_plain(&stored), expected, "{}", case.name);
            assert_eq!(is_readable_stored_summary(Some(&stored)), case.readable);
        }
    }

    #[test]
    fn summary_for_ai_checks_duplicate_value_limits() {
        let nested = |n| format!("{}{}", "[".repeat(n), "]".repeat(n));
        for (value, readable) in [
            ("1e308", true),
            ("1e309", false),
            (&nested(126), true),
            (&nested(127), false),
        ] {
            let doc = format!(r#"{{"type":"doc","content":{value},"content":[]}}"#);
            assert_eq!(summary_plain(&doc), if readable { "" } else { &doc });
            let result = summary_for_ai(Some(&doc));
            assert_eq!(result.unreadable, !readable);
            assert_eq!(result.text.as_deref(), readable.then_some(""));
        }
    }

    #[test]
    fn summary_for_ai_preserves_only_readable_text() {
        for case in ai_cases().into_iter().chain(read_safety_cases()) {
            let stored = case.stored.as_deref();
            let result = summary_for_ai(stored);
            assert_eq!(result.unreadable, !case.readable, "{}", case.name);
            let expected = if case.readable {
                summary_plain_opt(stored)
            } else {
                None
            };
            assert_eq!(result.text, expected, "{}", case.name);
        }
    }

    #[test]
    fn summary_read_safety_matches_expected_readability() {
        let failures: Vec<_> = read_safety_cases()
            .into_iter()
            .filter(|case| is_readable_stored_summary(case.stored.as_deref()) != case.readable)
            .map(|case| case.name)
            .collect();
        assert!(failures.is_empty(), "{}", failures.join(", "));
    }

    #[test]
    fn summary_read_safety_skips_deep_values_without_recursion() {
        let nested = format!("{}{}", "[".repeat(10_000), "]".repeat(10_000));
        let doc = format!(r#"{{"content": {nested}, "type": "doc"}}"#);
        assert!(!is_readable_stored_summary(Some(&doc)));
        assert!(is_readable_stored_summary(Some(&doc[..doc.len() - 1])));
    }

    #[test]
    fn summary_read_safety_covers_readable_and_required_unreadable_cases() {
        let cases = read_safety_cases();
        assert!(cases.iter().filter(|case| case.readable).count() >= 10);
        for i in 1..=23 {
            let name = format!("U{i}");
            assert!(
                cases.iter().any(|c| c.name == name && !c.readable),
                "{name}"
            );
        }
    }

    #[test]
    fn plain_to_doc_and_back() {
        for case in cases().plain_to_doc {
            let actual = summary_doc_from_plain(&case.plain);
            assert_eq!(actual, case.doc, "{}", case.name);
            assert_eq!(summary_plain(&actual), case.plain, "{}", case.name);
        }
    }

    #[test]
    fn doc_to_plain() {
        for case in cases().doc_to_plain {
            assert_eq!(summary_plain(&case.value), case.plain, "{}", case.name);
        }
    }

    #[test]
    fn is_document() {
        for case in cases().is_document {
            assert_eq!(
                is_summary_document(&case.value),
                case.expected,
                "{}",
                case.name
            );
            if !case.expected {
                assert_eq!(summary_plain(&case.value), case.value, "{}", case.name);
            }
        }
    }

    #[derive(Deserialize)]
    struct NormalizeCases {
        ai: Vec<NormalizeCase>,
        plain: Vec<NormalizeCase>,
        document: Vec<NormalizeCase>,
        current: Vec<NormalizeCase>,
        empty: Vec<NormalizeCase>,
    }

    #[derive(Deserialize)]
    struct NormalizeCase {
        name: String,
        value: String,
        plain: String,
        expected: String,
        current: Option<String>,
        ai: Option<FixtureAiAttrs>,
        #[serde(default)]
        exact: bool,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureAiAttrs {
        model: Option<String>,
        timestamp: String,
        chat_message_id: Option<String>,
        trace_id: Option<String>,
    }

    fn normalize_cases() -> NormalizeCases {
        serde_json::from_str(include_str!(
            "../tests/fixtures/summary_normalize_cases.json"
        ))
        .expect("valid summary normalize fixture")
    }

    fn check_normalization(cases: Vec<NormalizeCase>) {
        for case in cases {
            let origin = match &case.ai {
                Some(ai) => SummaryOrigin::Ai(AiMarkAttrs {
                    model: ai.model.as_deref(),
                    timestamp: &ai.timestamp,
                    chat_message_id: ai.chat_message_id.as_deref(),
                    trace_id: ai.trace_id.as_deref(),
                }),
                None => SummaryOrigin::Unmarked,
            };
            let actual =
                normalize_summary_for_storage(&case.value, &origin, case.current.as_deref());
            if case.exact {
                assert_eq!(actual, case.expected, "{}", case.name);
            } else {
                let expected: Value = serde_json::from_str(&case.expected).expect(&case.name);
                assert_eq!(
                    serde_json::from_str::<Value>(&actual).expect(&case.name),
                    expected,
                    "{}",
                    case.name
                );
            }
            assert_eq!(summary_plain(&actual), case.plain, "{}", case.name);
            if case.current.is_none() {
                assert_eq!(
                    normalize_summary_for_storage(&actual, &SummaryOrigin::Unmarked, None),
                    actual,
                    "{}",
                    case.name
                );
            }
        }
    }

    #[test]
    fn normalize_text_origin_treats_document_json_as_plaintext() {
        for value in [
            r#"{"type":"doc"}"#,
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"短文"}]}]}"#,
        ] {
            let stored = normalize_summary_for_storage(value, &SummaryOrigin::Text, None);
            assert_eq!(summary_plain(&stored), value);
        }
    }

    #[test]
    fn normalize_text_origin_preserves_matching_current_value() {
        let current_values = [
            "短文",
            r#" { "type":"doc", "content":[{"type":"paragraph","content":[{"type":"text","text":"短文"}]}] } "#,
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"短文","marks":[{"type":"authorship","attrs":{"source":"ai"}}]}]}]}"#,
        ];
        for current in current_values {
            assert_eq!(
                normalize_summary_for_storage("短文", &SummaryOrigin::Text, Some(current)),
                current
            );
        }
    }

    #[test]
    fn normalize_text_origin_keeps_empty_value() {
        assert_eq!(
            normalize_summary_for_storage("", &SummaryOrigin::Text, None),
            ""
        );
    }

    #[test]
    fn normalize_stored_summary_accepts_only_canonical_documents() {
        const CANONICAL: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"春","marks":[{"type":"authorship","attrs":{"source":"human","timestamp":null,"model":null,"chatMessageId":null,"traceId":null,"toolName":null,"toolVersion":null,"manualOverride":false,"originalLength":null}}]},{"type":"hardBreak"},{"type":"text","text":"風"}]},{"type":"paragraph"}]}"#;
        assert_eq!(normalize_stored_summary("", None), Some(String::new()));
        assert_eq!(
            normalize_stored_summary("短文", None),
            Some(summary_doc_from_plain("短文"))
        );
        assert_eq!(
            normalize_stored_summary(CANONICAL, None),
            Some(CANONICAL.to_owned())
        );
        for value in [
            r#"{"type":"doc"}"#,
            r#"{"type":"doc","content":[{"type":"paragraph"}]}"#,
            r#" { "type":"doc", "content":[{"type":"paragraph","content":[{"type":"text","text":"春"}]}] } "#,
        ] {
            assert_eq!(normalize_stored_summary(value, None), None, "{value}");
        }
    }

    #[test]
    fn normalize_stored_summary_rejects_unreadable_documents() {
        let lone_surrogate = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\ud800"}]}]}"#;
        let deep = format!(
            r#"{{"type":"doc","content":{}{}}}"#,
            "[".repeat(200),
            "]".repeat(200)
        );
        for value in [lone_surrogate.to_owned(), deep] {
            assert!(!is_valid_stored_summary(&value), "{value}");
            assert_eq!(normalize_stored_summary(&value, None), None, "{value}");
        }
    }

    #[test]
    fn normalize_ai_plaintext() {
        check_normalization(normalize_cases().ai);
    }

    #[test]
    fn normalize_unmarked_plaintext() {
        check_normalization(normalize_cases().plain);
    }

    #[test]
    fn normalize_unmarked_document() {
        check_normalization(normalize_cases().document);
    }

    #[test]
    fn normalize_current_passthrough() {
        check_normalization(normalize_cases().current);
    }

    #[test]
    fn normalize_current_compares_only_line_endings_as_lf() {
        let mark = authorship_mark(&json!({"source": "human"}));
        for (input, stored_plain, reuse) in [
            ("a\nb", "a\nb", true),
            ("a\r\nb", "a\nb", true),
            ("a\rb", "a\nb", true),
            ("a\r\nb\nc\rd", "a\nb\nc\nd", true),
            ("a\nb\nc", "a\r\nb\rc", true),
            ("abc\n", "abc", false),
            ("abc", "abc", true),
            ("abc", "xyz", false),
            ("a\r\nb\rc", "a\nb\nx", false),
        ] {
            let current = doc_from_plain(stored_plain, Some(&mark));
            let actual = normalize_summary_for_storage(input, &SummaryOrigin::Text, Some(&current));
            let expected = if reuse {
                current
            } else {
                summary_doc_from_plain(input)
            };
            assert_eq!(actual, expected, "input={input:?}, stored={stored_plain:?}");
        }
    }

    #[test]
    fn normalize_empty() {
        check_normalization(normalize_cases().empty);
    }

    #[test]
    fn normalize_over_depth_as_plaintext() {
        let value = format!(
            "{{\"type\":\"doc\",\"content\":{}null{}}}",
            "[".repeat(10_000),
            "]".repeat(10_000)
        );
        assert!(!is_summary_document(&value));
        let actual = normalize_summary_for_storage(&value, &SummaryOrigin::Unmarked, None);
        assert!(is_summary_document(&actual));
        assert_eq!(summary_plain(&actual), value);
        assert_eq!(
            normalize_summary_for_storage(&actual, &SummaryOrigin::Unmarked, None),
            actual
        );
    }

    fn legacy_span(from: i64, to: i64, source: &str) -> LegacySummarySpan<'_> {
        LegacySummarySpan {
            from,
            to,
            source,
            timestamp: Some("2026-01-01T00:00:00Z"),
            chat_message_id: Some("chat-1"),
            trace_id: Some("trace-1"),
        }
    }

    fn project_plain(
        plain: &str,
        spans: &[LegacySummarySpan<'_>],
    ) -> (String, Vec<usize>, Vec<usize>) {
        let LegacySummaryProjection::Plain {
            storage,
            invalid_span_indices,
            overlapping_span_indices,
        } = project_legacy_summary(Some(plain), spans)
        else {
            panic!("expected a legacy plain summary");
        };
        assert_eq!(summary_plain(&storage).as_bytes(), plain.as_bytes());
        (storage, invalid_span_indices, overlapping_span_indices)
    }

    fn expected_authorship(source: &str, chat: Option<&str>, trace: Option<&str>) -> Value {
        json!({"type": "authorship", "attrs": {
            "source": source,
            "timestamp": "2026-01-01T00:00:00Z",
            "model": null,
            "chatMessageId": chat,
            "traceId": trace,
            "toolName": null,
            "toolVersion": null,
            "manualOverride": false,
            "originalLength": null,
        }})
    }

    #[test]
    fn project_empty_or_unmarked_summary() {
        assert!(matches!(
            project_legacy_summary(None, &[]),
            LegacySummaryProjection::Unchanged(None)
        ));
        assert_eq!(project_plain("", &[]), (String::new(), vec![], vec![]));
        assert_eq!(
            project_plain("", &[legacy_span(0, 1, "ai"), legacy_span(0, 0, "ai")]),
            (String::new(), vec![0], vec![])
        );
        for plain in ["abc", "\n a\r \n\n", "\n", " \t "] {
            assert_eq!(
                project_plain(plain, &[]),
                (summary_doc_from_plain(plain), vec![], vec![])
            );
        }
    }

    #[test]
    fn project_already_marked_document_is_unchanged() {
        let stored = r#" { "type":"doc", "content":[{"type":"paragraph","content":[{"type":"text","text":"abc","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}] } "#;
        let LegacySummaryProjection::Unchanged(Some(value)) =
            project_legacy_summary(Some(stored), &[legacy_span(0, 3, "ai")])
        else {
            panic!("expected an unchanged document");
        };
        assert_eq!(value.as_bytes(), stored.as_bytes());
    }

    #[test]
    fn project_preserves_nullable_timestamps() {
        let spans = [
            LegacySummarySpan {
                timestamp: None,
                ..legacy_span(0, 1, "ai")
            },
            legacy_span(1, 2, "ai"),
        ];
        let (storage, invalid, overlaps) = project_plain("ab", &spans);
        assert!(invalid.is_empty() && overlaps.is_empty());
        let doc: Value = serde_json::from_str(&storage).unwrap();
        let nodes = &doc["content"][0]["content"];
        for (node, text, timestamp) in [
            (&nodes[0], "a", Value::Null),
            (&nodes[1], "b", json!("2026-01-01T00:00:00Z")),
        ] {
            assert_eq!(node["text"], text);
            assert_eq!(node["marks"][0]["type"], "authorship");
            assert_eq!(node["marks"][0]["attrs"].get("timestamp"), Some(&timestamp));
        }
    }

    #[test]
    fn project_utf16_spans_across_paragraphs() {
        let spans = [
            LegacySummarySpan {
                chat_message_id: None,
                trace_id: None,
                ..legacy_span(7, 8, "human")
            },
            legacy_span(1, 6, "ai"),
            legacy_span(9, 10, "unknown"),
        ];
        let (storage, invalid, overlaps) = project_plain("xA😀\nByCz!", &spans);
        assert!(invalid.is_empty());
        assert!(overlaps.is_empty());
        let ai = expected_authorship("ai", Some("chat-1"), Some("trace-1"));
        let human = expected_authorship("human", None, None);
        let unknown = expected_authorship("unknown", Some("chat-1"), Some("trace-1"));
        let doc: Value = serde_json::from_str(&storage).unwrap();
        assert_eq!(
            doc["content"],
            json!([
                {"type":"paragraph","content":[
                    {"type":"text","text":"x"},
                    {"type":"text","text":"A😀","marks":[ai]},
                ]},
                {"type":"paragraph","content":[
                    {"type":"text","text":"B","marks":[ai]},
                    {"type":"text","text":"y"},
                    {"type":"text","text":"C","marks":[human]},
                    {"type":"text","text":"z"},
                    {"type":"text","text":"!","marks":[unknown]},
                ]},
            ])
        );
    }

    #[test]
    fn boundary_table_only_stores_requested_endpoints() {
        let plain = "a".repeat(64);
        let boundaries = requested_boundaries(&plain, &[legacy_span(62, 63, "ai")]);
        assert_eq!(boundaries.len(), 2);
    }

    #[test]
    fn project_rejects_invalid_boundaries_without_rounding() {
        let spans = [
            legacy_span(-1, 1, "ai"),
            legacy_span(4, 3, "ai"),
            legacy_span(3, 6, "ai"),
            legacy_span(2, 4, "ai"),
            legacy_span(0, 2, "ai"),
            legacy_span(2, 2, "ai"),
            legacy_span(4, 4, "ai"),
            legacy_span(5, 5, "ai"),
            legacy_span(3, 4, "human"),
        ];
        let (storage, invalid, overlaps) = project_plain("a😀bc", &spans);
        assert_eq!(invalid, [0, 1, 2, 3, 4, 5]);
        assert!(overlaps.is_empty());
        let doc: Value = serde_json::from_str(&storage).unwrap();
        assert_eq!(
            doc["content"][0]["content"],
            json!([
                {"type":"text","text":"a😀"},
                {"type":"text","text":"b","marks":[expected_authorship("human", Some("chat-1"), Some("trace-1"))]},
                {"type":"text","text":"c"},
            ])
        );
    }

    #[test]
    fn project_rejects_all_overlapping_ranges_but_not_adjacent_ranges() {
        let spans = [
            legacy_span(3, 5, "ai"),
            legacy_span(6, 7, "unknown"),
            legacy_span(2, 4, "human"),
            legacy_span(5, 8, "human"),
            legacy_span(8, 9, "ai"),
            legacy_span(0, 3, "ai"),
            legacy_span(9, 10, "human"),
            legacy_span(9, 9, "unknown"),
            legacy_span(10, 11, "human"),
        ];
        let (storage, invalid, overlaps) = project_plain("abcdefghijk", &spans);
        assert!(invalid.is_empty());
        assert_eq!(overlaps, [0, 1, 2, 3, 5]);
        let doc: Value = serde_json::from_str(&storage).unwrap();
        assert_eq!(
            doc["content"][0]["content"],
            json!([
                {"type":"text","text":"abcdefgh"},
                {"type":"text","text":"i","marks":[expected_authorship("ai", Some("chat-1"), Some("trace-1"))]},
                {"type":"text","text":"jk","marks":[expected_authorship("human", Some("chat-1"), Some("trace-1"))]},
            ])
        );
    }

    #[test]
    fn project_newline_without_marking_empty_paragraphs() {
        let spans = [legacy_span(0, 4, "ai"), legacy_span(4, 5, "human")];
        let (storage, invalid, overlaps) = project_plain("\n a\n\n", &spans);
        assert!(invalid.is_empty());
        assert!(overlaps.is_empty());
        let doc: Value = serde_json::from_str(&storage).unwrap();
        assert_eq!(
            doc["content"],
            json!([
                {"type":"paragraph"},
                {"type":"paragraph","content":[
                    {"type":"text","text":" a","marks":[expected_authorship("ai", Some("chat-1"), Some("trace-1"))]},
                ]},
                {"type":"paragraph"},
                {"type":"paragraph"},
            ])
        );
    }

    #[test]
    fn project_keeps_five_human_added_characters_unmarked_on_second_pass() {
        let (storage, invalid, overlaps) = project_plain("ab", &[legacy_span(0, 2, "ai")]);
        assert!(invalid.is_empty());
        assert!(overlaps.is_empty());
        let mut edited: Value = serde_json::from_str(&storage).unwrap();
        edited["content"][0]["content"]
            .as_array_mut()
            .unwrap()
            .insert(0, json!({"type":"text","text":"12345"}));
        let edited_storage = edited.to_string();
        let LegacySummaryProjection::Unchanged(Some(second)) =
            project_legacy_summary(Some(&edited_storage), &[])
        else {
            panic!("expected the edited document to be unchanged");
        };
        assert_eq!(second.as_bytes(), edited_storage.as_bytes());
        assert_eq!(summary_plain(second), "12345ab");
        let second_doc: Value = serde_json::from_str(second).unwrap();
        assert_eq!(
            second_doc["content"][0]["content"],
            json!([
                {"type":"text","text":"12345"},
                {"type":"text","text":"ab","marks":[expected_authorship("ai", Some("chat-1"), Some("trace-1"))]},
            ])
        );
    }

    #[test]
    fn optional_summary() {
        assert_eq!(summary_plain_opt(None), None);
        assert_eq!(summary_plain_opt(Some("")), Some(String::new()));
        assert_eq!(
            summary_plain_opt(Some(&summary_doc_from_plain(""))),
            Some(String::new())
        );
        assert_eq!(
            summary_plain_opt(Some(&summary_doc_from_plain("テストの本文"))),
            Some("テストの本文".to_owned())
        );
    }
}
