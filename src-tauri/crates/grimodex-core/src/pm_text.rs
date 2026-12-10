//! ProseMirror text coordinates and legacy authorship projection (matching in-app walkPm).

use std::{collections::BTreeMap, ops::Range};

use serde_json::{json, Value};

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

#[derive(Clone, Copy)]
pub enum AuthorshipSource {
    Human,
    Ai,
    Unknown,
}

/// 文書順の text だけを累積した UTF-16 半開区間 `[from, to)`。
/// 欄の所属とモデル名（番兵の除外を含む）は呼び手が確定する。
pub struct LegacyAuthorshipSpan<'a> {
    pub from: i64,
    pub to: i64,
    pub source: AuthorshipSource,
    pub timestamp: Option<&'a str>,
    pub model: Option<&'a str>,
    pub chat_message_id: Option<&'a str>,
    pub trace_id: Option<&'a str>,
}

#[derive(Debug, Default)]
pub struct AuthorshipProjection {
    /// `None` なら元の保存値をそのまま使う。
    pub updated_json: Option<String>,
    /// 負・逆順・範囲外・サロゲートペア途中。入力スライス内の添字。
    pub invalid_ranges: Vec<usize>,
    /// 数値上の競合に関わる全範囲の添字。不正な非空区間も競合しうる。
    pub overlapping_ranges: Vec<usize>,
    /// 共存できない mark があり、一部または全部を写せなかった旧範囲の添字。
    pub blocked_ranges: Vec<usize>,
    /// 妥当な非競合の非空範囲のうち、元から全て出典付きだったものの添字。
    pub covered_ranges: Vec<usize>,
}

#[derive(Debug, thiserror::Error)]
#[error("not a structurally valid TipTap JSON document")]
pub struct InvalidPmDocument;

/// TipTap JSON の未記録の text にだけ旧出典を写す。DB 行の消費は扱わない。
pub fn project_legacy_authorship(
    pm_json: &str,
    spans: &[LegacyAuthorshipSpan<'_>],
) -> Result<AuthorshipProjection, InvalidPmDocument> {
    let mut doc: Value = serde_json::from_str(pm_json).map_err(|_| InvalidPmDocument)?;
    // 必要な UTF-16 境界だけを、連結 text 上の UTF-8 バイト位置に写す。
    let mut offsets: BTreeMap<_, _> = spans
        .iter()
        .flat_map(|span| [(span.from, None), (span.to, None)])
        .collect();
    let mut pending = offsets.iter_mut().peekable();
    let mut record = |units, bytes| {
        while let Some((position, offset)) = pending.next_if(|(position, _)| **position <= units) {
            if *position == units {
                *offset = Some(bytes);
            }
        }
    };
    let (mut units, mut bytes) = (0, 0);
    let root = visit_document_text(&doc, &mut |text| {
        for (index, c) in text.char_indices() {
            record(units, bytes + index);
            units += c.len_utf16() as i64;
        }
        bytes += text.len();
    });
    if root != Some("doc") {
        return Err(InvalidPmDocument);
    }
    record(units, bytes);

    let mut result = AuthorshipProjection::default();
    let overlapping = find_overlaps(spans);
    let mut applicable = Vec::new();
    let mut coverage = vec![Coverage::default(); spans.len()];
    let offset = |position| offsets.get(&position).copied().flatten();
    for (index, span) in spans.iter().enumerate() {
        if overlapping[index] {
            result.overlapping_ranges.push(index);
        }
        match (offset(span.from), offset(span.to)) {
            (Some(start), Some(end)) if start <= end => {
                if start < end && !overlapping[index] {
                    coverage[index].fully_covered = true;
                    applicable.push((start..end, index, span));
                }
            }
            _ => result.invalid_ranges.push(index),
        }
    }
    applicable.sort_unstable_by_key(|(range, ..)| range.start);
    let mut cursor = 0;
    if project_node_content(
        &mut doc,
        &mut cursor,
        &mut applicable.as_slice(),
        &mut coverage,
    ) {
        result.updated_json = Some(doc.to_string());
    }
    for (index, state) in coverage.iter().enumerate() {
        if state.blocked {
            result.blocked_ranges.push(index);
        } else if state.fully_covered {
            result.covered_ranges.push(index);
        }
    }
    Ok(result)
}

fn typed_object(value: &Value) -> Option<&str> {
    if value.get("attrs").is_some_and(|attrs| !attrs.is_object()) {
        return None;
    }
    value.get("type")?.as_str().filter(|kind| !kind.is_empty())
}

// 子から返るグループを Codex 詳細欄の content 式と照合する。
fn visit_document_text(node: &Value, visit: &mut impl FnMut(&str)) -> Option<&'static str> {
    let kind = typed_object(node)?;
    if let Some(marks) = node.get("marks") {
        let marks = marks.as_array()?;
        for mark in marks {
            if typed_object(mark)? == "code" && marks.len() != 1 {
                return None;
            }
        }
    }
    if kind == "text" {
        if node.get("content").is_some() {
            return None;
        }
        visit(node.get("text")?.as_str().filter(|text| !text.is_empty())?);
        return Some("text");
    }
    if node.get("text").is_some() {
        return None;
    }
    let children = match node.get("content") {
        Some(content) => content.as_array()?.as_slice(),
        None => &[],
    };
    let (group, child_group, min_children) = match kind {
        "doc" => ("doc", "block", 0), // 空の保存値も読み戻せる。
        "paragraph" | "heading" | "sceneBeat" => ("block", "inline", 0),
        "codeBlock" => ("block", "text", 0),
        "blockquote" | "generatedProseBlock" => ("block", "block", 1),
        "orderedList" | "bulletList" => ("block", "listItem", 1),
        "listItem" if children.first()?["type"] == "paragraph" => ("listItem", "block", 1),
        "table" => ("block", "tableRow", 1),
        "tableRow" => ("tableRow", "cell", 0),
        "tableCell" | "tableHeader" => ("cell", "block", 1),
        "horizontalRule" | "sceneBreak" => ("block", "", 0),
        "hardBreak" | "ruby" | "mention" | "image" => ("inline", "", 0),
        _ => return None,
    };
    if children.len() < min_children {
        return None;
    }
    for child in children {
        let actual = visit_document_text(child, visit)?;
        if actual != child_group && !(actual == "text" && child_group == "inline") {
            return None;
        }
        if let Some(marks) = child["marks"].as_array() {
            let allowed = |mark: &Value| {
                child_group == "inline" || (kind == "codeBlock" && mark["type"] == "authorship")
            };
            if !marks.iter().all(allowed) {
                return None;
            }
        }
    }
    Some(group)
}

fn find_overlaps(spans: &[LegacyAuthorshipSpan<'_>]) -> Vec<bool> {
    let mut ordered: Vec<_> = (0..spans.len())
        .filter(|&index| spans[index].from < spans[index].to)
        .collect();
    ordered.sort_unstable_by_key(|&index| spans[index].from);
    let mut overlaps = vec![false; spans.len()];
    let mut furthest_end = i64::MIN;
    for (i, &index) in ordered.iter().enumerate() {
        let span = &spans[index];
        overlaps[index] = span.from < furthest_end
            || ordered
                .get(i + 1)
                .is_some_and(|&next| spans[next].from < span.to);
        furthest_end = furthest_end.max(span.to);
    }
    overlaps
}

type ByteSpan<'a> = (Range<usize>, usize, &'a LegacyAuthorshipSpan<'a>);

#[derive(Clone, Default)]
struct Coverage {
    fully_covered: bool,
    blocked: bool,
}

fn project_node_content(
    node: &mut Value,
    cursor: &mut usize,
    spans: &mut &[ByteSpan<'_>],
    coverage: &mut [Coverage],
) -> bool {
    if spans.is_empty() {
        return false;
    }
    let Some(children) = node.get_mut("content").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    for mut child in std::mem::take(children) {
        let Some(Value::String(text)) = child.get_mut("text").map(std::mem::take) else {
            changed |= project_node_content(&mut child, cursor, spans, coverage);
            children.push(child);
            continue;
        };
        let start = *cursor;
        *cursor += text.len();
        let has_mark = |kind: &str| {
            child["marks"]
                .as_array()
                .is_some_and(|marks| marks.iter().any(|mark| mark["type"] == kind))
        };
        let marked = has_mark("authorship");
        let blocked = has_mark("code");
        let mut written = 0;
        while let Some(((range, index, span), remaining)) = spans.split_first() {
            if range.start >= *cursor {
                break;
            }
            coverage[*index].fully_covered &= marked;
            coverage[*index].blocked |= blocked;
            if !marked && !blocked {
                let from = range.start.saturating_sub(start);
                let to = range.end.min(*cursor) - start;
                if written < from {
                    children.push(text_piece(&child, &text[written..from], None));
                }
                children.push(text_piece(&child, &text[from..to], Some(span)));
                written = to;
            }
            if range.end > *cursor {
                break;
            }
            *spans = remaining;
        }
        if written == 0 {
            child["text"] = Value::String(text);
            children.push(child);
        } else {
            changed = true;
            if written < text.len() {
                children.push(text_piece(&child, &text[written..], None));
            }
        }
    }
    changed
}

fn text_piece(node: &Value, text: &str, span: Option<&LegacyAuthorshipSpan<'_>>) -> Value {
    let mut piece = node.clone();
    piece["text"] = Value::from(text);
    if let Some(span) = span {
        let source = match span.source {
            AuthorshipSource::Human => "human",
            AuthorshipSource::Ai => "ai",
            AuthorshipSource::Unknown => "unknown",
        };
        let mark = json!({"type": "authorship", "attrs": {
            "source": source,
            "timestamp": span.timestamp,
            "model": span.model,
            "chatMessageId": span.chat_message_id,
            "traceId": span.trace_id,
            "toolName": null,
            "toolVersion": null,
            "manualOverride": false,
            "originalLength": null,
        }});
        let marks = &mut piece["marks"];
        if let Some(marks) = marks.as_array_mut() {
            marks.push(mark);
        } else {
            *marks = Value::Array(vec![mark]);
        }
    }
    piece
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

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
            {"type":"text","text":"あbc","marks":[link]},
            ai, human, unknown,
            {"type":"text","text":"w"}
        ]}]});
        let updated =
            project_legacy_authorship(&doc.to_string(), &[span(1, 7, AuthorshipSource::Unknown)])
                .unwrap()
                .updated_json
                .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&updated).unwrap(),
            json!({
                "type":"doc","content":[{"type":"paragraph","content":[
                    {"type":"text","text":"あ","marks":[link]},
                    {"type":"text","text":"bc","marks":[link, mark("unknown")]},
                    ai, human, unknown,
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
    fn preserves_inline_code_and_reports_the_crossing_span() {
        let code = json!({"type":"text","text":"😀","marks":[{"type":"code"}]});
        let doc = json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"a"}, code, {"type":"text","text":"b"}
        ]}]});
        let project = |from, to| {
            project_legacy_authorship(&doc.to_string(), &[span(from, to, AuthorshipSource::Ai)])
                .unwrap()
        };
        let result = project(0, 4);
        let updated: Value = serde_json::from_str(&result.updated_json.unwrap()).unwrap();
        assert_eq!(
            updated,
            json!({"type":"doc","content":[{"type":"paragraph","content":[
                {"type":"text","text":"a","marks":[mark("ai")]}, code,
                {"type":"text","text":"b","marks":[mark("ai")]}
            ]}]})
        );
        assert_eq!(result.blocked_ranges, [0]);
        assert!(result.covered_ranges.is_empty());
        let code_only = project(1, 3);
        assert!(code_only.updated_json.is_none());
        assert_eq!(code_only.blocked_ranges, [0]);
        assert!(code_only.covered_ranges.is_empty());
    }

    #[test]
    fn rejects_invalid_parent_child_pairs_before_any_update() {
        let text = json!({"type":"text","text":"a"});
        let paragraph = json!({"type":"paragraph","content":[text]});
        let nested = json!({"type":"paragraph","content":[paragraph]});
        for content in [json!([text]), json!([nested]), json!([paragraph, nested])] {
            let raw = json!({"type":"doc","content":content}).to_string();
            assert!(
                matches!(
                    project_legacy_authorship(&raw, &[span(0, 1, AuthorshipSource::Ai)]),
                    Err(InvalidPmDocument)
                ),
                "{raw}"
            );
        }
    }

    #[test]
    fn validates_container_content_and_parent_mark_restrictions() {
        let paragraph = json!({"type":"paragraph","content":[{"type":"text","text":"a"}]});
        let item = json!({"type":"listItem","content":[paragraph]});
        let list = json!({"type":"bulletList","content":[item]});
        let cell = json!({"type":"tableCell","content":[list]});
        let row = json!({"type":"tableRow","content":[cell]});
        let project = |block| {
            let raw = json!({"type":"doc","content":[block]}).to_string();
            project_legacy_authorship(&raw, &[span(0, 1, AuthorshipSource::Ai)])
        };
        assert!(project(json!({"type":"table","content":[row]}))
            .unwrap()
            .updated_json
            .is_some());
        for block in [
            json!({"type":"bulletList","content":[paragraph]}),
            json!({"type":"table","content":[cell]}),
            json!({"type":"blockquote","content":[]}),
            json!({"type":"codeBlock","content":[{"type":"text","text":"a","marks":[{"type":"code"}]}]}),
            json!({"type":"paragraph","marks":[{"type":"bold"}]}),
        ] {
            assert!(matches!(project(block), Err(InvalidPmDocument)));
        }
    }

    #[test]
    fn distinguishes_covered_from_new_and_partially_marked_spans() {
        let doc = json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"a","marks":[mark("ai")]},
            {"type":"text","text":"bc","marks":[mark("human")]},
            {"type":"text","text":"de"}
        ]}]});
        let result = project_legacy_authorship(
            &doc.to_string(),
            &[
                span(4, 5, AuthorshipSource::Human),
                span(0, 2, AuthorshipSource::Unknown),
                span(2, 4, AuthorshipSource::Ai),
                span(5, 5, AuthorshipSource::Ai),
            ],
        )
        .unwrap();
        assert!(result.updated_json.is_some());
        assert_eq!(result.covered_ranges, [1]);
        assert!(result.blocked_ranges.is_empty());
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
        let raw = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"abcdefghi"}]}]}"#;
        let result = project_legacy_authorship(
            raw,
            &[
                span(4, 6, AuthorshipSource::Ai),
                span(0, 5, AuthorshipSource::Ai),
                span(6, 7, AuthorshipSource::Human),
                span(1, 2, AuthorshipSource::Unknown),
                span(1, 2, AuthorshipSource::Unknown),
                span(7, 8, AuthorshipSource::Unknown),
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
                    {"type":"text","text":"g","marks":[mark("human")]},
                    {"type":"text","text":"h","marks":[mark("unknown")]},
                    {"type":"text","text":"i"}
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
