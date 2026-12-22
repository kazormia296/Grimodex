use serde_json::Value;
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

fn count_text(node: &Value, text: &str, counts: &mut AuthorshipCounts) {
    let len = utf16_len(text);
    let mark = node
        .get("marks")
        .and_then(Value::as_array)
        .and_then(|marks| {
            marks
                .iter()
                .find(|mark| mark.get("type").and_then(Value::as_str) == Some("authorship"))
        });
    let attrs = mark.and_then(|mark| mark.get("attrs"));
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
}
