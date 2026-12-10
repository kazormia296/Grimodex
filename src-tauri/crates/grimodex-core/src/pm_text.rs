//! ProseMirror document text-length helpers (UTF-16 code units, matching in-app walkPm).

/// UTF-16 code-unit length (matches in-app `String.length` / walkPm positions).
pub fn utf16_text_len(s: &str) -> i64 {
    s.chars().map(|c| c.len_utf16() as i64).sum()
}

fn utf16_len(s: &str) -> i64 {
    utf16_text_len(s)
}

fn walk_pm_text_len(node: &serde_json::Value) -> i64 {
    if node.get("type").and_then(|v| v.as_str()) == Some("text") {
        return node
            .get("text")
            .and_then(|v| v.as_str())
            .map(utf16_len)
            .unwrap_or(0);
    }
    let mut len = 0i64;
    if let Some(content) = node.get("content").and_then(|v| v.as_array()) {
        for child in content {
            len += walk_pm_text_len(child);
        }
    }
    len
}

/// Total rendered text length of a ProseMirror JSON document (UTF-16 code units).
pub fn pm_doc_text_len(pm_json: &str) -> i64 {
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(pm_json) else {
        return utf16_len(pm_json);
    };
    walk_pm_text_len(&doc)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    // 未実装の段でも公開予定の契約をアサーションで試す。
    #[derive(Clone, Copy)]
    enum AuthorshipSource {
        Human,
        Ai,
        Unknown,
    }

    struct LegacyAuthorshipSpan<'a> {
        from: i64,
        to: i64,
        source: AuthorshipSource,
        timestamp: Option<&'a str>,
        model: Option<&'a str>,
        chat_message_id: Option<&'a str>,
        trace_id: Option<&'a str>,
    }

    #[derive(Debug)]
    struct AuthorshipProjection {
        updated_json: Option<String>,
        invalid_ranges: Vec<usize>,
        overlapping_ranges: Vec<usize>,
    }

    fn project_legacy_authorship(
        _: &str,
        spans: &[LegacyAuthorshipSpan<'_>],
    ) -> Result<AuthorshipProjection, ()> {
        for span in spans {
            let _ = (
                span.from,
                span.to,
                span.source,
                span.timestamp,
                span.model,
                span.chat_message_id,
                span.trace_id,
            );
        }
        Ok(AuthorshipProjection {
            updated_json: None,
            invalid_ranges: vec![],
            overlapping_ranges: vec![],
        })
    }

    fn span(from: i64, to: i64, source: AuthorshipSource) -> LegacyAuthorshipSpan<'static> {
        LegacyAuthorshipSpan {
            from,
            to,
            source,
            timestamp: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
        }
    }

    fn mark(source: &str) -> Value {
        json!({"type":"authorship","attrs":{
            "source":source,"timestamp":null,"model":null,"chatMessageId":null,"traceId":null,
            "toolName":null,"toolVersion":null,"manualOverride":false,"originalLength":null
        }})
    }

    #[test]
    fn empty_doc_has_zero_len() {
        assert_eq!(pm_doc_text_len(r#"{"type":"doc","content":[]}"#), 0);
    }

    #[test]
    fn counts_text_node_chars() {
        let pm = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hello"}]}]}"#;
        assert_eq!(pm_doc_text_len(pm), 5);
    }

    #[test]
    fn projects_utf16_text_without_counting_node_boundaries() {
        let doc = json!({"type":"doc","attrs":{"v":1},"content":[
            {"type":"paragraph","attrs":{"align":"left"},"content":[
                {"type":"text","text":"a漢😀b","extra":7},
                {"type":"hardBreak"},
                {"type":"image","attrs":{"alt":"x"}},
                {"type":"text","text":"c"}
            ]},
            {"type":"paragraph","content":[{"type":"text","text":"de"}]},
            {"type":"codeBlock","attrs":{"language":"rs"},"content":[{"type":"text","text":"fg"}]}
        ]});
        let raw = doc.to_string();
        let result = project_legacy_authorship(
            &raw,
            &[LegacyAuthorshipSpan {
                timestamp: Some("2026-01-01T00:00:00Z"),
                model: Some("test/model"),
                chat_message_id: Some("m1"),
                trace_id: Some("t1"),
                ..span(2, 9, AuthorshipSource::Ai)
            }],
        )
        .unwrap();
        let mut expected_mark = mark("ai");
        expected_mark["attrs"]["timestamp"] = json!("2026-01-01T00:00:00Z");
        expected_mark["attrs"]["model"] = json!("test/model");
        expected_mark["attrs"]["chatMessageId"] = json!("m1");
        expected_mark["attrs"]["traceId"] = json!("t1");
        let updated = result.updated_json.unwrap();
        assert_eq!(pm_doc_text_len(&raw), 10);
        assert_eq!(pm_doc_text_len(&updated), 10);
        assert_eq!(
            serde_json::from_str::<Value>(&updated).unwrap(),
            json!({
                "type":"doc","attrs":{"v":1},"content":[
                    {"type":"paragraph","attrs":{"align":"left"},"content":[
                        {"type":"text","text":"a漢","extra":7},
                        {"type":"text","text":"😀b","extra":7,"marks":[expected_mark]},
                        {"type":"hardBreak"},
                        {"type":"image","attrs":{"alt":"x"}},
                        {"type":"text","text":"c","marks":[expected_mark]}
                    ]},
                    {"type":"paragraph","content":[{"type":"text","text":"de","marks":[expected_mark]}]},
                    {"type":"codeBlock","attrs":{"language":"rs"},"content":[
                        {"type":"text","text":"f","marks":[expected_mark]},
                        {"type":"text","text":"g"}
                    ]}
                ]
            })
        );
        assert!(result.invalid_ranges.is_empty());
        assert!(result.overlapping_ranges.is_empty());
    }

    #[test]
    fn preserves_existing_authorship_and_other_marks() {
        let ai = json!({"type":"text","text":"x","marks":[
            {"type":"authorship","attrs":{"source":"ai","model":"old/model","traceId":"old"}}
        ]});
        let human = json!({"type":"text","text":"y","marks":[
            {"type":"authorship","attrs":{"source":"human","manualOverride":true}}
        ]});
        let unknown = json!({"type":"text","text":"z","marks":[
            {"type":"authorship","attrs":{"source":"unknown","originalLength":3}}
        ]});
        let link = json!({"type":"link","attrs":{"href":"#x"}});
        let doc = json!({"type":"doc","content":[{"type":"paragraph","content":[
            ai,
            {"type":"text","text":"あbc","marks":[link]},
            human, unknown,
            {"type":"text","text":"w"}
        ]}]});
        let updated = project_legacy_authorship(
            &doc.to_string(),
            &[
                span(0, 1, AuthorshipSource::Human),
                span(2, 7, AuthorshipSource::Unknown),
            ],
        )
        .unwrap()
        .updated_json
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&updated).unwrap(),
            json!({
                "type":"doc","content":[{"type":"paragraph","content":[
                    ai,
                    {"type":"text","text":"あ","marks":[link]},
                    {"type":"text","text":"bc","marks":[link, mark("unknown")]},
                    human, unknown,
                    {"type":"text","text":"w","marks":[mark("unknown")]}
                ]}]
            })
        );
    }

    #[test]
    fn fully_marked_and_empty_ranges_need_no_new_json() {
        let raw = r#" { "type": "doc", "content": [{"type":"paragraph","content":[{"type":"text","text":"a😀","marks":[{"type":"authorship","attrs":{"source":"human"}}]},{"type":"text","text":"b"}]}] } "#;
        let result = project_legacy_authorship(
            raw,
            &[
                span(0, 3, AuthorshipSource::Ai),
                span(3, 3, AuthorshipSource::Ai),
                span(4, 4, AuthorshipSource::Ai),
            ],
        )
        .unwrap();
        assert_eq!(result.updated_json.as_deref().unwrap_or(raw), raw);
        assert!(result.updated_json.is_none());
        assert!(result.invalid_ranges.is_empty());
        assert!(result.overlapping_ranges.is_empty());
    }

    #[test]
    fn rejects_invalid_offsets_without_rounding() {
        let raw = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀a"}]}]}"#;
        for (from, to) in [
            (i64::MIN, 2),
            (2, 0),
            (0, i64::MAX),
            (0, 1),
            (1, 2),
            (1, 1),
            (4, 4),
        ] {
            let result =
                project_legacy_authorship(raw, &[span(from, to, AuthorshipSource::Ai)]).unwrap();
            assert_eq!(result.invalid_ranges, [0], "{from}..{to}");
            assert!(result.overlapping_ranges.is_empty());
            assert!(result.updated_json.is_none());
        }
    }

    #[test]
    fn rejects_all_overlapping_ranges_but_projects_adjacent_ranges() {
        let raw = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"abcdefg"}]}]}"#;
        let result = project_legacy_authorship(
            raw,
            &[
                span(4, 6, AuthorshipSource::Ai),
                span(0, 5, AuthorshipSource::Ai),
                span(6, 7, AuthorshipSource::Human),
                span(1, 2, AuthorshipSource::Unknown),
                span(1, 2, AuthorshipSource::Unknown),
            ],
        )
        .unwrap();
        assert_eq!(result.overlapping_ranges, [0, 1, 3, 4]);
        assert!(result.invalid_ranges.is_empty());
        assert_eq!(
            serde_json::from_str::<Value>(&result.updated_json.unwrap()).unwrap(),
            json!({
                "type":"doc","content":[{"type":"paragraph","content":[
                    {"type":"text","text":"abcdef"},
                    {"type":"text","text":"g","marks":[mark("human")]}
                ]}]
            })
        );
    }

    #[test]
    fn overlapping_invalid_interval_is_not_clipped_or_used_to_choose_a_winner() {
        let raw = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀ab"}]}]}"#;
        let result = project_legacy_authorship(
            raw,
            &[
                span(1, 3, AuthorshipSource::Ai),
                span(2, 3, AuthorshipSource::Human),
            ],
        )
        .unwrap();
        assert_eq!(result.invalid_ranges, [0]);
        assert_eq!(result.overlapping_ranges, [0, 1]);
        assert!(result.updated_json.is_none());
    }

    #[test]
    fn rejects_non_docs_and_malformed_trees() {
        for raw in [
            "a",
            "<p>a</p>",
            r#"{"type":"doc","content":["#,
            r#"{"type":"paragraph","content":[{"type":"text","text":"a"}]}"#,
            r#"{"type":"doc","content":{}}"#,
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a"},false]}]}"#,
            r#"{"type":"doc","content":[{"type":"text","text":1}]}"#,
            r#"{"type":"doc","content":[{"type":"text","text":"a","content":[]}]}"#,
            r#"{"type":"doc","content":[{"type":"text","text":"a","marks":[{}]}]}"#,
        ] {
            assert!(
                project_legacy_authorship(raw, &[span(0, 1, AuthorshipSource::Ai)]).is_err(),
                "{raw}"
            );
        }
    }

    #[test]
    fn rerun_without_consumed_spans_leaves_five_new_chars_unmarked() {
        let raw = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"abc"}]}]}"#;
        let mut edited: Value = serde_json::from_str(
            &project_legacy_authorship(raw, &[span(0, 3, AuthorshipSource::Ai)])
                .unwrap()
                .updated_json
                .unwrap(),
        )
        .unwrap();
        assert_eq!(edited["content"][0]["content"][0]["marks"][0], mark("ai"));
        let inserted = json!({"type":"text","text":"12345"});
        edited["content"][0]["content"]
            .as_array_mut()
            .unwrap()
            .insert(0, inserted.clone());
        let edited_raw = format!(" {edited} ");
        let result = project_legacy_authorship(&edited_raw, &[]).unwrap();
        let saved = result.updated_json.as_deref().unwrap_or(&edited_raw);
        assert_eq!(saved, edited_raw);
        assert!(result.updated_json.is_none());
        let saved: Value = serde_json::from_str(saved).unwrap();
        assert_eq!(saved["content"][0]["content"][0], inserted);
        assert_eq!(saved["content"][0]["content"][1]["marks"][0], mark("ai"));
    }
}
