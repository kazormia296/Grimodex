use super::*;
use serde_json::json;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/codex_pm_domain.json")).unwrap()
}

#[test]
fn maps_whole_documents_for_their_field() {
    let cases = cases();
    let docs = cases["documents"].as_object().unwrap();
    for id in [
        "common",
        "mention",
        "beat",
        "quote",
        "decorated",
        "body-attrs",
    ] {
        assert!(docs.contains_key(id), "{id}");
    }
    for (id, case) in docs {
        for (name, field) in [("body", Field::Body), ("basic", Field::Basic)] {
            let result = inspect(field, &case["doc"]);
            match case[name].as_str().unwrap() {
                "accepted" => {
                    let mapped: Vec<_> = result
                        .unwrap()
                        .into_iter()
                        .map(|r| {
                            json!([
                                r.text,
                                r.range.start,
                                r.range.end,
                                r.authorship.map(|m| &m["attrs"]),
                                r.can_add
                            ])
                        })
                        .collect();
                    assert_eq!(json!(mapped), case["runs"], "{id} {name}");
                }
                "invalid" => assert_eq!(result, Err(Held::Invalid), "{id} {name}"),
                "unsupported" => assert_eq!(result, Err(Held::Unsupported), "{id} {name}"),
                other => panic!("{other}"),
            }
        }
    }
}

#[test]
fn rejects_bad_blocks_at_target_and_after_good_text() {
    let cases = cases();
    let good = json!({"type":"paragraph","content":[{"type":"text","text":"A"}]});
    for (id, block) in cases["invalidBlocks"].as_object().unwrap() {
        for field in [Field::Body, Field::Basic] {
            for blocks in [json!([block]), json!([good, block])] {
                assert_eq!(
                    inspect(field, &json!({"type":"doc","content":blocks})),
                    Err(Held::Invalid),
                    "{id} {field:?}"
                );
            }
        }
    }
}

#[test]
fn requires_a_whole_pm_doc_without_implicit_repair() {
    for doc in [
        json!("plain"),
        json!({"type":"paragraph"}),
        json!({"type":"doc"}),
        json!({"type":"doc","content":{}}),
        json!({"type":"doc","content":[{"type":"paragraph","marks":{}}]}),
        json!({"type":"doc","content":[{"type":"paragraph","attrs":[] }]}),
        json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":""}]}]}),
    ] {
        assert_eq!(inspect(Field::Basic, &doc), Err(Held::Invalid), "{doc}");
    }
}

#[test]
fn validates_even_after_unsupported_syntax() {
    let cases = cases();
    for node in [
        json!({"type":"image"}),
        json!({"type":"bulletList","content":[{"type":"paragraph"}]}),
    ] {
        let doc =
            json!({"type":"doc","content":[cases["documents"]["quote"]["doc"]["content"][0],node]});
        assert_eq!(inspect(Field::Body, &doc), Err(Held::Invalid));
    }
}

#[test]
fn does_not_accept_silently_discarded_data_or_invent_a_source() {
    for node in [
        json!({"type":"text","text":"X","content":[{"type":"text","text":"Y"}]}),
        json!({"type":"text","text":"X","attrs":{"extra":1}}),
        json!({"type":"text","text":"X","marks":[{"type":"authorship"}]}),
        json!({"type":"text","text":"X","marks":[{"type":"authorship","attrs":{"source":"other"}}]}),
        json!({"type":"text","text":"X","marks":[{"type":"authorship","attrs":{"source":"ai","model":1}}]}),
    ] {
        let doc = json!({"type":"doc","content":[{"type":"paragraph","content":[node]}]});
        for field in [Field::Body, Field::Basic] {
            assert!(inspect(field, &doc).is_err(), "{node}");
        }
    }
}
