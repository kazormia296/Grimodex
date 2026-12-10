use serde_json::{json, Value};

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
    Unmarked,
    Ai(AiMarkAttrs<'a>),
}

/// 保存用に概要を正規化する。AI の入力は文書の形でも平文として扱う。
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
            let normalized = normalize_document(&doc);
            return if node_plain(&normalized).is_empty() {
                String::new()
            } else {
                normalized.to_string()
            };
        }
    }
    if let Some(current) = current.filter(|current| summary_plain(current) == value) {
        return current.to_owned();
    }
    match origin {
        SummaryOrigin::Unmarked => summary_doc_from_plain(value),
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
