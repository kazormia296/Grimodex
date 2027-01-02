use super::*;
use serde_json::json;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/codex_pm_domain.json")).unwrap()
}

#[test]
fn maps_whole_documents_for_their_field() {
    let cases = cases();
    let docs = cases["documents"].as_object().unwrap();
    let ids = [
        "common",
        "mention",
        "beat",
        "quote",
        "decorated",
        "body-attrs",
        "headings",
        "lists",
        "quote-list",
        "rules",
        "body-block-attrs",
        "heading-level",
        "list-start",
        "unknown-block-attr",
        "table",
        "link",
        "scene-break",
    ];
    assert_eq!(docs.len(), ids.len());
    for id in ids {
        let case = &docs[id];
        for (name, field) in [("body", Field::Body), ("basic", Field::Basic)] {
            let result = inspect(field, &case["doc"]);
            match case[name].as_str().unwrap() {
                "accepted" => {
                    let runs = result.unwrap_or_else(|e| panic!("{id} {name}: {e:?}"));
                    assert_eq!(
                        runs.last().map_or(0, |r| r.range.end),
                        crate::pm_text::pm_doc_text_len(&case["doc"].to_string()),
                        "{id} {name}"
                    );
                    let mapped: Vec<_> = runs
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
            json!({"type":"doc","content":[cases["documents"]["table"]["doc"]["content"][0],node]});
        assert_eq!(inspect(Field::Body, &doc), Err(Held::Invalid));
    }
}

#[test]
fn holds_the_whole_document_for_bad_blocks_inside_or_after_a_quote() {
    let cases = cases();
    let quote = &cases["documents"]["quote"]["doc"]["content"][0];
    for (block, reason) in [
        (json!({"type":"future"}), Held::Invalid),
        (
            json!({"type":"heading","attrs":{"extra":1}}),
            Held::Unsupported,
        ),
        (
            json!({"type":"orderedList","content":[{"type":"paragraph"}]}),
            Held::Invalid,
        ),
    ] {
        for content in [
            json!([quote, block]),
            json!([{"type":"blockquote","content":[quote, block]}]),
        ] {
            let doc = json!({"type":"doc","content":content});
            for field in [Field::Body, Field::Basic] {
                assert_eq!(inspect(field, &doc).as_ref(), Err(&reason), "{doc}");
            }
        }
    }
}

#[test]
fn block_lint_disabled_follows_paragraph_rules() {
    for name in ["heading", "listItem", "blockquote"] {
        for lint in [Value::Null, json!(["x"]), json!(["x", 1]), json!(false)] {
            let mut block = json!({"type":name,"attrs":{"lintDisabled":lint}});
            if name != "heading" {
                block["content"] = json!([{"type":"paragraph"}]);
            }
            if name == "listItem" {
                block = json!({"type":"bulletList","content":[block]});
            }
            let doc = json!({"type":"doc","content":[block]});
            assert_eq!(inspect(Field::Basic, &doc), Err(Held::Unsupported), "{doc}");
            let expected = if lint.is_null() || lint == json!(["x"]) {
                Ok(vec![])
            } else {
                Err(Held::Unsupported)
            };
            assert_eq!(inspect(Field::Body, &doc), expected, "{doc}");
        }
    }
}

#[test]
fn list_tight_is_boolean_and_body_only() {
    for kind in ["bulletList", "orderedList"] {
        for tight in [json!(true), json!(false), json!(1), Value::Null] {
            let doc = json!({"type":"doc","content":[{"type":kind,"attrs":{"tight":tight},
                "content":[{"type":"listItem","content":[{"type":"paragraph"}]}]}]});
            assert_eq!(inspect(Field::Basic, &doc), Err(Held::Unsupported), "{doc}");
            let expected = if tight.is_boolean() {
                Ok(vec![])
            } else {
                Err(Held::Unsupported)
            };
            assert_eq!(inspect(Field::Body, &doc), expected, "{doc}");
        }
    }
}

#[test]
fn heading_and_list_attributes_require_saved_integer_ranges_and_string_types() {
    for field in [Field::Body, Field::Basic] {
        for level in [json!(0), json!(7), json!(1.5), json!("2")] {
            let doc = json!({"type":"doc","content":[{"type":"heading","attrs":{"level":level}}]});
            assert_eq!(inspect(field, &doc), Err(Held::Unsupported), "{doc}");
        }
        for (attrs, expected) in [
            (json!({"start":0,"type":"a"}), Ok(0)),
            (json!({"start":9007199254740991_u64}), Ok(0)),
            (
                json!({"start":9007199254740992_u64}),
                Err(Held::Unsupported),
            ),
            (json!({"start":-1}), Err(Held::Unsupported)),
            (json!({"start":1.5}), Err(Held::Unsupported)),
            (json!({"type":1}), Err(Held::Unsupported)),
        ] {
            let doc = json!({"type":"doc","content":[{"type":"orderedList","attrs":attrs,
                "content":[{"type":"listItem","content":[{"type":"paragraph"}]}]}]});
            assert_eq!(inspect(field, &doc).map(|r| r.len()), expected, "{doc}");
        }
    }
}

#[test]
fn attributes_of_other_blocks_hold_the_document() {
    let paragraph = json!([{"type":"paragraph"}]);
    let item = json!([{"type":"listItem","content":paragraph}]);
    for (name, attrs, content) in [
        ("horizontalRule", json!({"level":1}), json!([])),
        ("horizontalRule", json!({"lintDisabled":null}), json!([])),
        ("bulletList", json!({"start":1}), item.clone()),
        ("bulletList", json!({"type":null}), item.clone()),
        ("orderedList", json!({"level":1}), item.clone()),
        ("orderedList", json!({"lintDisabled":null}), item),
        ("blockquote", json!({"level":1}), paragraph.clone()),
        ("blockquote", json!({"tight":true}), paragraph),
        ("paragraph", json!({"level":1}), json!([])),
        ("heading", json!({"start":1}), json!([])),
    ] {
        let mut doc = json!({"type":"doc","content":[{"type":name,"content":content}]});
        for field in [Field::Body, Field::Basic] {
            assert_eq!(inspect(field, &doc), Ok(vec![]), "{doc}");
        }
        doc["content"][0]["attrs"] = attrs;
        for field in [Field::Body, Field::Basic] {
            assert_eq!(inspect(field, &doc), Err(Held::Unsupported), "{doc}");
        }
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
