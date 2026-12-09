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
    let content: Vec<_> = plain
        .split('\n')
        .map(|line| {
            if line.is_empty() {
                json!({"type": "paragraph"})
            } else {
                json!({"type": "paragraph", "content": [{"type": "text", "text": line}]})
            }
        })
        .collect();
    json!({"type": "doc", "content": content}).to_string()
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
