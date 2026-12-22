//! 旧い場面の出典の位置だけを扱う。保存・起動の経路には接続しない。
use crate::pm_text::utf16_text_len;
use serde_json::Value;
use std::ops::Range;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct TextPosition {
    pub(crate) pm: Range<i64>,
    pub(crate) utf16: Range<i64>,
    pub(crate) in_beat: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ScenePositions {
    Table(Vec<TextPosition>),
    AlreadyMarked,
    Indeterminate,
}

pub(crate) fn scene_pm_positions(raw: &str) -> ScenePositions {
    let Ok(doc) = serde_json::from_str::<Value>(raw) else {
        return ScenePositions::Indeterminate;
    };
    if doc["type"] != "doc" {
        return ScenePositions::Indeterminate;
    }
    // 構造が不正でも、既に印がある文書は先に対象外とする。
    if has_authorship(&doc) {
        return ScenePositions::AlreadyMarked;
    }
    let mut cursor = Cursor::default();
    match cursor.walk(&doc, "doc", false) {
        Some(()) => ScenePositions::Table(cursor.rows),
        None => ScenePositions::Indeterminate,
    }
}

fn has_authorship(node: &Value) -> bool {
    node["marks"]
        .as_array()
        .is_some_and(|marks| marks.iter().any(|m| m["type"] == "authorship"))
        || node["content"]
            .as_array()
            .is_some_and(|children| children.iter().any(has_authorship))
}

fn array<'a>(node: &'a Value, key: &str) -> Option<&'a [Value]> {
    match node.get(key) {
        None => Some(&[]),
        Some(Value::Array(items)) => Some(items),
        _ => None,
    }
}

fn allows_child(parent: &str, child: &str, index: usize) -> bool {
    match parent {
        "paragraph" | "heading" | "sceneBeat" => {
            matches!(child, "text" | "hardBreak" | "mention" | "ruby")
        }
        "codeBlock" => child == "text",
        "bulletList" | "orderedList" => child == "listItem",
        "listItem" if index == 0 => child == "paragraph",
        "table" => child == "tableRow",
        "tableRow" => matches!(child, "tableCell" | "tableHeader"),
        "doc" | "blockquote" | "generatedProseBlock" | "listItem" | "tableCell" | "tableHeader" => {
            matches!(
                child,
                "paragraph"
                    | "heading"
                    | "sceneBeat"
                    | "codeBlock"
                    | "blockquote"
                    | "horizontalRule"
                    | "sceneBreak"
                    | "generatedProseBlock"
                    | "bulletList"
                    | "orderedList"
                    | "table"
            )
        }
        _ => false,
    }
}

#[derive(Default)]
struct Cursor {
    pm: i64,
    utf16: i64,
    rows: Vec<TextPosition>,
}

impl Cursor {
    fn walk(&mut self, node: &Value, kind: &str, in_beat: bool) -> Option<()> {
        for mark in array(node, "marks")? {
            mark["type"].as_str()?;
        }
        let children = array(node, "content")?;
        match kind {
            "text" => {
                let text = node["text"].as_str()?;
                if text.is_empty() || !children.is_empty() {
                    return None;
                }
                let len = utf16_text_len(text);
                self.rows.push(TextPosition {
                    pm: self.pm..self.pm + len,
                    utf16: self.utf16..self.utf16 + len,
                    in_beat,
                });
                self.pm += len;
                self.utf16 += len;
            }
            "hardBreak" | "horizontalRule" | "mention" | "ruby" | "sceneBreak" => {
                if !children.is_empty() {
                    return None;
                }
                self.pm += 1;
            }
            "blockquote"
            | "generatedProseBlock"
            | "bulletList"
            | "orderedList"
            | "listItem"
            | "table"
            | "tableCell"
            | "tableHeader"
                if children.is_empty() =>
            {
                return None
            }
            _ => {
                // doc.descendants はルートの中身の先頭を 0 とする。
                let boundary = i64::from(kind != "doc");
                self.pm += boundary;
                for (index, child) in children.iter().enumerate() {
                    let child_kind = child["type"].as_str()?;
                    if !allows_child(kind, child_kind, index) {
                        return None;
                    }
                    self.walk(child, child_kind, kind == "sceneBeat")?;
                }
                self.pm += boundary;
            }
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::ScenePositions::*;
    use super::*;
    use crate::pm_text::pm_doc_text_len;
    use serde_json::{json, Value};

    fn node(kind: &str, content: Vec<Value>) -> Value {
        json!({"type": kind, "content": content})
    }

    fn text(s: &str) -> Value {
        json!({"type": "text", "text": s})
    }

    fn paragraph(s: &str) -> Value {
        node("paragraph", vec![text(s)])
    }

    fn check_table(blocks: Vec<Value>, expected: &[(Range<i64>, Range<i64>, bool)]) {
        let raw = node("doc", blocks).to_string();
        let result = scene_pm_positions(&raw);
        let Table(rows) = result else {
            panic!("{result:?}: {raw}");
        };
        let actual: Vec<_> = rows
            .into_iter()
            .map(|r| (r.pm, r.utf16, r.in_beat))
            .collect();
        assert_eq!(actual, expected);
        assert_eq!(actual.last().map_or(0, |r| r.1.end), pm_doc_text_len(&raw));
    }

    #[test]
    fn paragraphs_leaves_and_beat() {
        check_table(
            vec![
                node(
                    "paragraph",
                    vec![text("A😀"), json!({"type":"hardBreak"}), text("B")],
                ),
                json!({"type":"paragraph"}),
                json!({"type":"horizontalRule"}),
                node(
                    "sceneBeat",
                    vec![text("C"), json!({"type":"mention"}), text("D")],
                ),
                node("paragraph", vec![json!({"type":"ruby"}), text("E")]),
                json!({"type":"sceneBreak"}),
                paragraph("F"),
            ],
            &[
                (1..4, 0..3, false),
                (5..6, 3..4, false),
                (11..12, 4..5, true),
                (13..14, 5..6, true),
                (17..18, 6..7, false),
                (21..22, 7..8, false),
            ],
        );
    }

    #[test]
    fn nested_blocks_lists_and_table() {
        let inner = node("orderedList", vec![node("listItem", vec![paragraph("F")])]);
        let item = node("listItem", vec![paragraph("E"), inner]);
        let header = node("tableHeader", vec![paragraph("H")]);
        let cell = node("tableCell", vec![paragraph("I")]);
        check_table(
            vec![
                node("heading", vec![text("A")]),
                node("blockquote", vec![paragraph("B"), paragraph("C")]),
                node("codeBlock", vec![text("D\n")]),
                node("bulletList", vec![item]),
                node("generatedProseBlock", vec![paragraph("G")]),
                node("table", vec![node("tableRow", vec![header, cell])]),
                paragraph("J"),
            ],
            &[
                (1..2, 0..1, false),
                (5..6, 1..2, false),
                (8..9, 2..3, false),
                (12..14, 3..5, false),
                (18..19, 5..6, false),
                (23..24, 6..7, false),
                (31..32, 7..8, false),
                (38..39, 8..9, false),
                (43..44, 9..10, false),
                (49..50, 10..11, false),
            ],
        );
    }

    #[test]
    fn adjacent_texts_stay_separate_with_or_without_marks() {
        let mut marked = text("A");
        marked["marks"] = json!([{"type":"bold"}, {"type":"foreshadowSetup"}]);
        for first in [marked, text("A")] {
            check_table(
                vec![node("paragraph", vec![first, text("B"), text("C")])],
                &[
                    (1..2, 0..1, false),
                    (2..3, 1..2, false),
                    (3..4, 2..3, false),
                ],
            );
        }
    }

    #[test]
    fn authorship_ignores_source_and_missing_attrs() {
        for attrs in [
            json!({"source":"human"}),
            json!({"source":"ai"}),
            json!({"source":"unknown"}),
            json!({}),
            json!({"source":"other"}),
        ] {
            let mut t = text("B");
            t["marks"] = json!([{"type":"authorship", "attrs":attrs}]);
            let doc = node("doc", vec![paragraph("A"), node("paragraph", vec![t])]);
            assert_eq!(scene_pm_positions(&doc.to_string()), AlreadyMarked, "{doc}");
        }
    }

    #[test]
    fn authorship_anywhere_precedes_invalid_structure() {
        let marked = |mut n: Value| {
            n["marks"] = json!([{"type":"authorship"}]);
            n
        };
        for doc in [
            marked(json!({"type":"doc"})),
            node("doc", vec![node("sceneBeat", vec![marked(text("A"))])]),
            node(
                "doc",
                vec![node("paragraph", vec![marked(json!({"type":"mention"}))])],
            ),
            node("doc", vec![json!({"type":"alien"}), marked(paragraph("B"))]),
            node("doc", vec![marked(json!({"type":"alien"}))]),
            node("doc", vec![node("alien", vec![marked(text("A"))])]),
            json!({"type":"doc", "marks":[null, {"type":"authorship"}], "content":null}),
        ] {
            assert_eq!(scene_pm_positions(&doc.to_string()), AlreadyMarked, "{doc}");
        }
    }

    #[test]
    fn authorship_in_text_or_attrs_is_not_a_mark() {
        let mut p = paragraph("authorship");
        p["attrs"] = json!({"type":"authorship", "marks":[{"type":"authorship"}]});
        check_table(vec![p], &[(1..11, 0..10, false)]);
    }

    #[test]
    fn invalid_json_or_root_is_indeterminate_even_with_marks() {
        for raw in [
            "",
            "plain",
            r#"{"type":"doc""#,
            "[]",
            "null",
            "{}",
            r#"{"type":"paragraph","marks":[{"type":"authorship"}]}"#,
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\ud800"}]}]}"#,
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"A"}]},{"type":"paragraph","content":[{"type":"text","text":"\ud800"}]}]}"#,
        ] {
            assert_eq!(scene_pm_positions(raw), Indeterminate, "{raw}");
        }
    }

    #[test]
    fn invalid_nodes_never_return_a_partial_table() {
        let inline = |n| node("paragraph", vec![n]);
        let list = |item| node("bulletList", vec![item]);
        let table = |cell| node("table", vec![node("tableRow", vec![cell])]);
        for bad in [
            json!({"type":"alien"}),
            json!({"type":"image"}),
            json!({"type":"taskList"}),
            text("B"),
            inline(paragraph("B")),
            node("codeBlock", vec![json!({"type":"hardBreak"})]),
            node("doc", vec![paragraph("B")]),
            inline(node("hardBreak", vec![text("B")])),
            inline(text("")),
            inline(json!({"type":"text"})),
            inline(json!({"type":"text", "text":1})),
            inline(json!({"type":"text", "text":"B", "content":[text("C")]})),
            json!({"type":"blockquote"}),
            json!({"type":"generatedProseBlock"}),
            json!({"type":"orderedList"}),
            json!({"type":"bulletList"}),
            list(json!({"type":"listItem"})),
            list(node("listItem", vec![json!({"type":"heading"})])),
            list(paragraph("B")),
            json!({"type":"table"}),
            table(json!({"type":"tableCell"})),
            table(json!({"type":"tableHeader"})),
            table(paragraph("B")),
            node("table", vec![paragraph("B")]),
            json!({"type":"paragraph", "content":null}),
            json!({"type":"paragraph", "content":{}}),
            json!({"type":"paragraph", "marks":{}}),
            json!({"type":"paragraph", "marks":null}),
            json!({"type":"paragraph", "marks":[null]}),
            json!({"type":"paragraph", "marks":[{}]}),
            json!({"type":"paragraph", "marks":[{"type":false}]}),
            json!({"type":1}),
            json!({}),
            Value::Null,
        ] {
            for blocks in [vec![bad.clone()], vec![paragraph("A"), bad]] {
                let doc = node("doc", blocks);
                assert_eq!(scene_pm_positions(&doc.to_string()), Indeterminate, "{doc}");
            }
        }
    }

    #[test]
    fn empty_documents_and_paragraphs_are_valid() {
        assert_eq!(scene_pm_positions(r#"{"type":"doc"}"#), Table(vec![]));
        check_table(vec![], &[]);
        check_table(vec![json!({"type":"paragraph"})], &[]);
    }

    #[test]
    fn empty_containers_still_have_open_and_close_positions() {
        check_table(
            vec![
                json!({"type":"heading"}),
                json!({"type":"sceneBeat"}),
                json!({"type":"codeBlock"}),
                node("table", vec![json!({"type":"tableRow"})]),
                paragraph("A"),
            ],
            &[(11..12, 0..1, false)],
        );
    }
}
