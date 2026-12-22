use super::*;
use crate::projection_range_plan::Version;
use serde_json::Value;

fn row(from: i64, to: i64) -> Row<'static> {
    Row {
        field: Some("snippet:s"),
        version: Some(Version::Id("v1")),
        coordinates: Some(COORDINATES),
        from,
        to,
        attributes_compatible: true,
    }
}

fn attrs(value: &Value) -> Attributes<'_> {
    Attributes {
        source: value["source"].as_str().unwrap(),
        timestamp: value["timestamp"].as_str(),
        model: value["model"].as_str(),
        chat_message_id: value["chatMessageId"].as_str(),
        trace_id: value["traceId"].as_str(),
    }
}

// 原文に元からある span は飛ばさない。差分で現れた開始・終了タグだけを外す。
fn assert_insertions_only(mut raw: &str, mut candidate: &str) {
    while !candidate.is_empty() {
        if !raw.starts_with('<') && candidate.starts_with("<span data-authorship=") {
            let (_, body) = candidate.split_once('>').unwrap();
            let (text, tail) = body.split_once("</span>").unwrap();
            assert!(!text.is_empty() && !text.contains('<'));
            raw = raw.strip_prefix(text).unwrap();
            candidate = tail;
        } else {
            let c = candidate.chars().next().unwrap();
            raw = raw.strip_prefix(c).unwrap();
            candidate = &candidate[c.len_utf8()..];
        }
    }
    assert!(raw.is_empty());
}

#[test]
fn shared_cases_match_raw_insertions_and_every_row_in_input_order() {
    let cases: Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/snippet_html_projection.json"
    ))
    .unwrap();
    for (id, case) in cases.as_object().unwrap() {
        let rows: Vec<_> = case["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| {
                (
                    row(r["from"].as_i64().unwrap(), r["to"].as_i64().unwrap()),
                    attrs(r),
                )
            })
            .collect();
        let raw = case["html"].as_str().unwrap();
        let (candidate, outcomes) = project(raw, "snippet:s", Some("v1"), None, &rows);
        assert_eq!(candidate.as_deref(), case["candidate"].as_str(), "{id}");
        assert_eq!(
            serde_json::json!(outcomes
                .iter()
                .map(|o| format!("{o:?}"))
                .collect::<Vec<_>>()),
            case["outcomes"],
            "{id}"
        );
        if let Some(html) = &candidate {
            assert_insertions_only(raw, html);
        }
        if id == "after-edit" {
            assert_eq!(candidate.as_deref().unwrap_or(raw), raw);
        }
    }
}

#[test]
fn reversed_adjacent_rows_in_deep_quotes_do_not_cross_raw_boundaries() {
    let ai = serde_json::json!({"source":"ai"});
    let rows: Vec<_> = (0..4096)
        .rev()
        .map(|i| (row(i, i + 1), attrs(&ai)))
        .collect();
    let raw = format!(
        "{}<p>{}</p>{}<p></p>",
        "<blockquote>".repeat(60),
        "X<!--b-->".repeat(rows.len()),
        "</blockquote>".repeat(60)
    );
    let (candidate, outcomes) = project(&raw, "snippet:s", Some("v1"), None, &rows);
    assert_eq!(outcomes, vec![Outcome::New; rows.len()]);
    assert_insertions_only(&raw, &candidate.unwrap());
}

#[test]
fn basis_conflicts_and_bad_attributes_are_not_filtered_before_planning() {
    let ai = serde_json::json!({"source":"ai"});
    let invalid = serde_json::json!({"source":"ai", "model":"__lane_content__"});
    let other = Row {
        coordinates: None,
        ..row(4, 5)
    };
    let unknown = serde_json::json!({"source":"future"});
    let rows = [
        (row(0, 2), attrs(&invalid)),
        (row(1, 2), attrs(&ai)),
        (row(2, 3), attrs(&invalid)),
        (row(3, 4), attrs(&ai)),
    ];
    let raw = "<p>ABCDE</p>";
    assert_eq!(
        project(
            raw,
            "snippet:s",
            Some("v1"),
            None,
            &[(row(0, 1), attrs(&unknown))]
        ),
        (None, vec![Outcome::IncompatibleAttributes])
    );
    assert_eq!(
        project(raw, "snippet:s", Some("v1"), None, &rows).1,
        [
            Outcome::Overlap,
            Outcome::Overlap,
            Outcome::IncompatibleAttributes,
            Outcome::New
        ]
    );
    assert_eq!(
        project(
            raw,
            "snippet:s",
            Some("v1"),
            None,
            &[(row(0, 1), attrs(&ai)), (other, attrs(&ai))]
        ),
        (None, vec![Outcome::UnconfirmedBasis; 2])
    );
}
