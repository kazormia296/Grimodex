use super::*;
use crate::projection_range_plan::Version;
use serde_json::json;

fn cases() -> Value {
    serde_json::from_str(include_str!(
        "../../tests/fixtures/codex_pm_projection.json"
    ))
    .unwrap()
}

fn row(from: i64, to: i64) -> LegacyRow<'static> {
    LegacyRow {
        range: Row {
            from,
            to,
            field: Some("p/e/body"),
            version: Some(Version::Id("1")),
            coordinates: Some("writer-text-utf16"),
            attributes_compatible: true,
        },
        source: Some("ai"),
        timestamp: None,
        model: None,
        chat_message_id: None,
        trace_id: None,
    }
}

fn rows<'a>(case: &'a Value, key: &'static str) -> Vec<LegacyRow<'a>> {
    case["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            let mut span = row(r["from"].as_i64().unwrap(), r["to"].as_i64().unwrap());
            span.range.field = Some(key);
            LegacyRow {
                range: span.range,
                source: r["source"].as_str(),
                timestamp: r["timestamp"].as_str(),
                model: r["model"].as_str(),
                chat_message_id: r["chatMessageId"].as_str(),
                trace_id: r["traceId"].as_str(),
            }
        })
        .collect()
}

#[test]
fn exact_candidates_and_outcomes_for_each_storage_field() {
    let cases = cases();
    assert_eq!(cases.as_object().unwrap().len(), 4);
    for (name, field, key) in FIELDS {
        for id in [name, "blocks", "after-rule"] {
            let c = &cases[id];
            let raw = c["input"].to_string();
            if id == "blocks" {
                assert_eq!(c["rows"][0]["to"], crate::pm_text::pm_doc_text_len(&raw));
            }
            let (candidate, results) = project(field, key, Some("1"), None, &raw, &rows(c, key));
            assert_eq!(
                json!(results.iter().map(|r| format!("{r:?}")).collect::<Vec<_>>()),
                c["outcomes"],
                "{id} {key}"
            );
            assert_eq!(candidate, Ok(Some(c["candidate"].clone())), "{id} {key}");
        }
    }
}

const FIELDS: [(&str, Field, &str); 3] = [
    ("body", Field::Body, "p/e/body"),
    ("body", Field::Body, "p/e/phase/f/body"),
    ("basic", Field::Basic, "p/e/detail/d"),
];

fn body(raw: &str, rows: &[LegacyRow<'_>]) -> Projection {
    project(Field::Body, "p/e/body", Some("1"), None, raw, rows)
}

#[test]
fn no_candidate_for_covered_rows_or_after_five_new_characters() {
    let cases = cases();
    let c = &cases["body"];
    let rows = rows(c, "p/e/body");
    let mut doc = body(&c["input"].to_string(), &rows).0.unwrap().unwrap();
    let content = serde_json::to_string_pretty(&doc["content"]).unwrap();
    let pretty = format!(r#"{{ "content": {content}, "type": "doc" }}"#);
    assert_eq!(
        body(&pretty, &rows),
        (Ok(None), vec![Outcome::FullyCovered; 3])
    );
    let inserted = json!({"text":"abcde", "type":"text"});
    doc["content"][0]["content"]
        .as_array_mut()
        .unwrap()
        .insert(0, inserted.clone());
    assert_eq!(body(&doc.to_string(), &[]), (Ok(None), vec![]));
    assert_eq!(doc["content"][0]["content"][0], inserted);
}

#[test]
fn malformed_tail_or_wrong_schema_holds_even_good_prefix() {
    let cases = cases();
    let c = &cases["body"];
    let rows = rows(c, "p/e/body");
    let raw = c["input"].to_string();
    let held = (Err(Held::Invalid), vec![Outcome::DocumentHeld; 3]);
    assert_eq!(
        project(Field::Basic, "p/e/body", Some("1"), None, &raw, &rows),
        held
    );
    let mut doc = c["input"].clone();
    doc["content"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"image"}));
    for raw in [&doc.to_string(), "{", "null", "<p>A</p>"] {
        assert_eq!(body(raw, &rows), held);
    }
}

fn assert_document_held(raw: &str, reason: Held) {
    for (_, field, key) in FIELDS {
        let mut rows = [row(0, 1), row(1, 2)];
        for r in &mut rows {
            r.range.field = Some(key);
        }
        for spans in [rows.as_slice(), &[]] {
            let (doc, results) = project(field, key, Some("1"), None, raw, spans);
            assert_eq!(doc.as_ref(), Err(&reason), "{key}: {raw}");
            assert_eq!(results, vec![Outcome::DocumentHeld; spans.len()], "{key}");
        }
    }
}

#[test]
fn duplicate_keys_hold_the_whole_document_before_values_are_lost() {
    for raw in [
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"AB","marks":[{"type":"authorship","attrs":{"source":"human"}}],"marks":[]}]}]}"#,
        r#"{"type":"doc","content":[],"content":[{"type":"paragraph","content":[{"type":"text","text":"AB"}]}]}"#,
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"AB"},{"type":"text","text":"C","marks":[{"type":"authorship","attrs":{"source":"human","\u0073ource":"ai"}}]}]}]}"#,
    ] {
        assert_document_held(raw, Held::Invalid);
    }
}

#[test]
fn document_hold_reason_distinguishes_unsupported_from_invalid() {
    let beat =
        r#"{"type":"doc","content":[{"type":"sceneBeat","content":[{"type":"text","text":"A"}]}]}"#;
    assert_eq!(
        body(beat, &[row(0, 1)]),
        (Err(Held::Unsupported), vec![Outcome::DocumentHeld])
    );
    let link = paragraph(r#"{"type":"text","text":"A","marks":[{"type":"link"}]}"#);
    let invalid = r#"{"type":"doc","content":[{"type":"text","text":"A"}]}"#;
    assert_document_held(&link, Held::Unsupported);
    assert_document_held(invalid, Held::Invalid);
}

#[test]
fn nested_quotes_are_accepted_and_only_depth_limited_inputs_skip_validation() {
    // doc・段落・text で深さ5。引用ごとに object と content 配列で +2、marks 配列で +1。
    for (quotes, marks, within_limit) in [
        (64, "", false), // 点検例: serde_json の上限も超える
        (1, "", true),
        (4, "", true),
        (29, "", true),               // 63
        (29, r#","marks":[]"#, true), // 64
        (30, "", false),              // 65
    ] {
        let open = r#"{"type":"blockquote","content":["#.repeat(quotes);
        let close = "]}".repeat(quotes);
        let para =
            format!(r#"{{"type":"paragraph","content":[{{"type":"text","text":"AB"{marks}}}]}}"#);
        let doc = |tail| format!(r#"{{"type":"doc","content":[{open}{para}{close}{tail}]}}"#);
        if within_limit {
            for (_, field, key) in FIELDS {
                let mut span = row(0, 2);
                span.range.field = Some(key);
                let (candidate, outcomes) = project(field, key, Some("1"), None, &doc(""), &[span]);
                assert_eq!(outcomes, [Outcome::New], "{quotes} {key}");
                assert!(matches!(candidate, Ok(Some(_))));
                assert_eq!(
                    project(field, key, Some("1"), None, &doc(""), &[]),
                    (Ok(None), vec![])
                );
            }
        } else {
            assert_document_held(&doc(""), Held::Unsupported);
        }
        assert_document_held(
            &doc(r#",{"type":"text","text":"C"}"#),
            if within_limit {
                Held::Invalid
            } else {
                Held::Unsupported
            },
        );
    }
}

#[test]
fn escaped_quotes_backslashes_and_brackets_in_text_do_not_use_depth_budget() {
    let text = format!("\"{}{}\\", "[{".repeat(64), "}]".repeat(64));
    let raw = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]}).to_string();
    assert_eq!(body(&raw, &[]), (Ok(None), vec![]));
}

fn paragraph(inline: &str) -> String {
    format!(r#"{{"type":"doc","content":[{{"type":"paragraph","content":[{inline}]}}]}}"#)
}

#[test]
fn split_emoji_is_a_document_limit_not_a_syntax_or_structure_error() {
    let split = include_str!("../../tests/fixtures/codex_pm_split_emoji.json").trim_end();
    assert_document_held(split, Held::Unsupported);
    assert_document_held(&split[..split.len() - 1], Held::Invalid);
    let blocks = split.strip_suffix("]}").unwrap();
    for tail in [
        r#",{"type":"text","text":"C"}]}"#,
        ",]}",
        "}}",
        r#"],"type":"doc"}"#,
    ] {
        assert_document_held(&format!("{blocks}{tail}"), Held::Invalid);
    }
    for bad in [
        r#"{"type":"text","text":42}"#,
        r#"{"type":"hardBreak","marks":false}"#,
    ] {
        let half = r#"{"type":"text","text":"\uD800"}"#;
        for children in [format!("{half},{bad}"), format!("{bad},{half}")] {
            assert_document_held(&paragraph(&children), Held::Invalid);
        }
    }
}

#[test]
fn unreadable_scalars_do_not_bypass_field_or_depth_rules() {
    // 診断用 JSON では level も 0 になるが、構造不正ではない。
    assert_document_held(
        r#"{"type":"doc","content":[{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"\ud800"}]}]}"#,
        Held::Unsupported,
    );
    let mention = paragraph(r#"{"type":"mention","attrs":{"id":"\ud800"}}"#);
    for (_, field, key) in FIELDS {
        let reason = if field == Field::Body {
            Held::Unsupported
        } else {
            Held::Invalid
        };
        assert_eq!(
            project(field, key, Some("1"), None, &mention, &[row(0, 1)]),
            (Err(reason), vec![Outcome::DocumentHeld])
        );
    }
    for (quotes, reason) in [(29, Held::Invalid), (30, Held::Unsupported)] {
        let open = r#"{"type":"blockquote","content":["#.repeat(quotes);
        let close = "]}".repeat(quotes);
        let raw = format!(
            r#"{{"type":"doc","content":[{open}{{"type":"paragraph","content":[{{"type":"text","text":"\ud800"}}]}}{close},false]}}"#
        );
        assert_document_held(&raw, reason);
    }
}

#[test]
fn unpaired_units_in_attributes_and_keys_preserve_types_and_key_identity() {
    for attrs in [
        r#"{"source":"human","traceId":"\udfff"}"#,
        r#"{"source":"human","\uD800":1,"\uD801":2,"�":3,"\\ud800":4,"\\xed\\xa0\\x80":5}"#,
        r#"{"source":"human","traceId":"\ud800\ud800\u0041\udc00"}"#,
    ] {
        let text = format!(
            r#"{{"type":"text","text":"AB","marks":[{{"type":"authorship","attrs":{attrs}}}]}}"#
        );
        assert_document_held(&paragraph(&text), Held::Unsupported);
    }
    for duplicate in [
        r#""\uD8FF":1,"\ud8ff":2"#,
        r#""😀":1,"\ud83d\ude00":2"#,
        r#""source":"human","\u0073ource":"ai""#,
    ] {
        let text = format!(r#"{{"type":"text","text":"\ud800",{duplicate}}}"#);
        assert_document_held(&paragraph(&text), Held::Invalid);
    }
    assert_document_held(&paragraph(r#"{"type":"\ud800","text":"A"}"#), Held::Invalid);
}

#[test]
fn json_numbers_follow_the_saved_value_and_existing_attribute_domain() {
    let marked = |n| {
        paragraph(&format!(
            r#"{{"type":"text","text":"A","marks":[{{"type":"authorship","attrs":{{"source":"human","originalLength":{n}}}}}]}}"#
        ))
    };
    for n in ["null", "0", "9007199254740991"] {
        assert_eq!(
            body(&marked(n), &[row(0, 1)]),
            (Ok(None), vec![Outcome::FullyCovered])
        );
    }
    for n in [
        "-0",
        "9007199254740992",
        "100000000000000000000",
        "1.25",
        "5e-324",
        "1.7976931348623157e+308",
        "1e400",
    ] {
        assert_document_held(&marked(n), Held::Unsupported);
    }
    for n in ["01", "1e", "1e+", "NaN", "Infinity", "+1", "1."] {
        assert_document_held(&marked(n), Held::Invalid);
    }
    assert_document_held(&paragraph(r#"{"type":"text","text":1e400}"#), Held::Invalid);
}

#[test]
fn scalar_strings_controls_whitespace_and_long_text_keep_their_exact_value() {
    for text in [
        "😀",
        "\\ud800",
        "\0\u{1f}\t\r\n\u{2028}\u{2029}\u{feff}",
        &"x".repeat(65536),
    ] {
        let inline = json!({"type":"text","text":text});
        let raw = format!(" \r\n{}\t", paragraph(&inline.to_string()));
        let end = text.encode_utf16().count() as i64;
        let candidate = body(&raw, &[row(0, end)]).0.unwrap().unwrap();
        assert_eq!(candidate["content"][0]["content"][0]["text"], text);
    }
    let paired = paragraph(r#"{"type":"text","text":"\uD83D\uDE00"}"#);
    assert_eq!(body(&paired, &[row(0, 2)]).1, [Outcome::New]);
    for raw in [
        format!("\u{feff}{paired}"),
        format!("{paired}\u{a0}"),
        format!("{paired}//x"),
    ] {
        assert_document_held(&raw, Held::Invalid);
    }
    for bad in ["\u{0}", "\n", r"\u12xz", r"\x20", r"\v"] {
        let raw = paragraph(&format!(r#"{{"type":"text","text":"\ud800{bad}"}}"#));
        assert_document_held(&raw, Held::Invalid);
    }
}

#[test]
fn ambiguous_source_model_or_binding_never_paints() {
    let cases = cases();
    let raw = cases["body"]["input"].to_string();
    for (source, model) in [
        (None, None),
        (Some("future"), None),
        (Some("ai"), Some("__lane_content__")),
    ] {
        assert_eq!(
            body(
                &raw,
                &[LegacyRow {
                    source,
                    model,
                    ..row(0, 1)
                }]
            ),
            (Ok(None), vec![Outcome::IncompatibleAttributes])
        );
    }
    let mut r = row(0, 1);
    r.range.version = None;
    assert_eq!(
        body(&raw, &[r]),
        (Ok(None), vec![Outcome::UnconfirmedBasis])
    );
}

#[test]
fn invalid_overlapping_and_empty_rows_do_not_change_independent_candidate() {
    use Outcome::*;
    let cases = cases();
    let c = &cases["body"];
    let mut rows = rows(c, "p/e/body");
    rows.extend([row(2, 2), row(14, 15), row(0, 0), row(14, 15), row(16, 17)]);
    let (candidate, results) = body(&c["input"].to_string(), &rows);
    assert_eq!(
        results,
        [
            New,
            FullyCovered,
            FillUnmarked,
            InvalidRange,
            Overlap,
            Empty,
            Overlap,
            InvalidRange
        ]
    );
    assert_eq!(candidate, Ok(Some(c["candidate"].clone())));
}

#[test]
fn only_necessary_cuts_even_for_many_adjacent_reversed_rows() {
    let n = 4096;
    let text = "a".repeat(n);
    let raw = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]}).to_string();
    let rows: Vec<_> = (0..n as i64).rev().map(|i| row(i, i + 1)).collect();
    let (doc, results) = body(&raw, &rows);
    assert_eq!(results.len(), n);
    assert!(results.iter().all(|r| *r == Outcome::New));
    let doc = doc.unwrap().unwrap();
    let children = doc["content"][0]["content"].as_array().unwrap();
    assert_eq!(children.len(), 1);
    assert_eq!(children[0]["text"], text);
    assert_eq!(children[0]["marks"][0]["attrs"]["source"], "ai");
}
