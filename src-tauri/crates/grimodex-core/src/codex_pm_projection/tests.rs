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
    assert_eq!(cases.as_object().unwrap().len(), 2);
    for (name, field, key) in [
        ("body", Field::Body, "p/e/body"),
        ("body", Field::Body, "p/e/phase/f/body"),
        ("basic", Field::Basic, "p/e/detail/d"),
    ] {
        let c = &cases[name];
        let (candidate, results) = project(
            field,
            key,
            Some("1"),
            None,
            &c["input"].to_string(),
            &rows(c, key),
        );
        assert_eq!(
            json!(results.iter().map(|r| format!("{r:?}")).collect::<Vec<_>>()),
            c["outcomes"],
            "{key}"
        );
        assert_eq!(candidate.as_ref(), Some(&c["candidate"]), "{key}");
    }
}

fn body(raw: &str, rows: &[LegacyRow<'_>]) -> (Option<Value>, Vec<Outcome>) {
    project(Field::Body, "p/e/body", Some("1"), None, raw, rows)
}

#[test]
fn no_candidate_for_covered_rows_or_after_five_new_characters() {
    let cases = cases();
    let c = &cases["body"];
    let rows = rows(c, "p/e/body");
    let mut doc = body(&c["input"].to_string(), &rows).0.unwrap();
    let content = serde_json::to_string_pretty(&doc["content"]).unwrap();
    let pretty = format!(r#"{{ "content": {content}, "type": "doc" }}"#);
    assert_eq!(body(&pretty, &rows), (None, vec![Outcome::FullyCovered; 3]));
    let inserted = json!({"text":"abcde", "type":"text"});
    doc["content"][0]["content"]
        .as_array_mut()
        .unwrap()
        .insert(0, inserted.clone());
    assert_eq!(body(&doc.to_string(), &[]), (None, vec![]));
    assert_eq!(doc["content"][0]["content"][0], inserted);
}

#[test]
fn malformed_tail_or_wrong_schema_holds_even_good_prefix() {
    let cases = cases();
    let c = &cases["body"];
    let rows = rows(c, "p/e/body");
    let raw = c["input"].to_string();
    let held = (None, vec![Outcome::DocumentHeld; 3]);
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
            (None, vec![Outcome::IncompatibleAttributes])
        );
    }
    let mut r = row(0, 1);
    r.range.version = None;
    assert_eq!(body(&raw, &[r]), (None, vec![Outcome::UnconfirmedBasis]));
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
    assert_eq!(candidate.as_ref(), Some(&c["candidate"]));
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
    let doc = doc.unwrap();
    let children = doc["content"][0]["content"].as_array().unwrap();
    assert_eq!(children.len(), 1);
    assert_eq!(children[0]["text"], text);
    assert_eq!(children[0]["marks"][0]["attrs"]["source"], "ai");
}
