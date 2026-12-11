use super::*;
use serde_json::Value;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/snippet_html_map.json")).unwrap()
}

#[test]
fn matches_each_scalar_in_the_shared_reader_cases() {
    for (id, parts) in cases()["accepted"].as_object().unwrap() {
        let mut html = String::new();
        let mut expected = Vec::new();
        let mut legacy = 0;
        for part in parts.as_array().unwrap() {
            if let Some(markup) = part.as_str() {
                html.push_str(markup);
                continue;
            }
            let start = html.len();
            html.push_str(part["raw"].as_str().unwrap());
            let text = part["text"].as_str().unwrap();
            assert_eq!(text.chars().count(), 1);
            let width = text.encode_utf16().count();
            let pm = part["pm"].as_u64().unwrap() as usize;
            expected.push(Letter {
                text: text.chars().next().unwrap(),
                bytes: start..html.len(),
                legacy: legacy..legacy + width,
                pm: pm..pm + width,
                region: match part["kind"].as_str().unwrap() {
                    "Free" => Region::Free,
                    "Covered" => Region::Covered,
                    "Excluded" => Region::Excluded,
                    other => panic!("{other}"),
                },
            });
            legacy += width;
        }
        assert_eq!(snippet_html_map(&html), Ok(expected), "{id}");
    }
}

#[test]
fn holds_the_entire_document() {
    let mut mismatches = Vec::new();
    for (id, case) in cases()["held"].as_object().unwrap() {
        let reason = match case["reason"].as_str().unwrap() {
            "Malformed" => Hold::Malformed,
            "Unsupported" => Hold::Unsupported,
            other => panic!("{other}"),
        };
        let result = snippet_html_map(case["html"].as_str().unwrap());
        if result != Err(reason) {
            mismatches.push(format!("{id}: {result:?} (expected Err({reason:?}))"));
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

#[test]
fn nested_quotes_keep_only_the_confirmed_reader_depth() {
    let quoted = |n| {
        format!(
            "{}<p>X</p>{}",
            "<blockquote>".repeat(n),
            "</blockquote>".repeat(n)
        )
    };
    let html = quoted(63);
    let x = html.find('X').unwrap();
    assert_eq!(
        snippet_html_map(&html),
        Ok(vec![Letter {
            text: 'X',
            bytes: x..x + 1,
            legacy: 0..1,
            pm: 64..65,
            region: Region::Free,
        }])
    );
    assert_eq!(snippet_html_map(&quoted(8192)), Err(Hold::Unsupported));
}
