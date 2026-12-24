use grimodex_core::{narrative_d4::*, narrative_ir::NarrativeIrValidationError};
use serde_json::{json, Value};

fn create() -> Value {
    let marker = |doc: &str| {
        json!({
            "threadHypothesisId": "plot-thread:1", "documentRef": doc, "phaseType": "develop",
            "note": null, "developmentInferenceIds": ["inference-7"], "evidenceAnchorIds": ["anchor"],
            "existing": {"status": "absent"}
        })
    };
    json!({
        "thread": {
            "threadHypothesisId": "plot-thread:1", "binding": {"kind": "create-new"},
            "name": " 名前 ", "description": {"kind": "set-on-create", "value": ""},
            "prominence": "primary",
            "core": {"kind": "composite", "components": [], "unifyingConcern": " 関心 "}
        },
        "markers": [marker("scene-1"), marker("scene-2")], "blocked": false
    })
}

fn bound() -> Value {
    let mut v = create();
    v["thread"]["binding"] = json!({"kind": "bind-existing", "threadRef": "PT1"});
    v["thread"]["description"] = json!({"kind": "fill-if-empty", "value": "説明"});
    v["markers"][0]["existing"] = json!({"status": "same", "markerRef": "m"});
    v["markers"][1]["existing"] =
        json!({"status": "same-scene-different-phase", "markerRefs": ["b", "a"]});
    v
}

fn unresolved() -> Value {
    let mut v = create();
    v["thread"]["binding"] = json!({"kind": "unresolved", "candidateThreadRefs": ["PT2"]});
    v["thread"]["description"] = json!({"kind": "leave"});
    v["markers"] = json!([]);
    v["blocked"] = json!(true);
    v
}

fn error_path(pointer: &str) -> String {
    let mut path = String::new();
    for part in pointer.split('/').skip(1) {
        if part.parse::<usize>().is_ok() {
            path.push_str(&format!("[{part}]"));
        } else {
            if !path.is_empty() {
                path.push('.');
            }
            path.push_str(part);
        }
    }
    path
}

fn field_path(parent: &str, key: &str) -> String {
    if parent.is_empty() {
        format!("review.{key}")
    } else {
        format!("{}.{key}", error_path(parent))
    }
}

fn rejects(v: &Value, expected: &str, expected_path: &str) {
    let NarrativeIrValidationError::Validation { reason, path } =
        validate_d4_plot_review_payload(v).unwrap_err()
    else {
        panic!("expected validation error: {v}");
    };
    assert_eq!(reason, expected, "{path}: {v}");
    assert_eq!(path, expected_path, "{reason}: {v}");
}

fn replace(mut v: Value, path: &str, bad: Value, reason: &str) {
    *v.pointer_mut(path).unwrap() = bad;
    let expected = match reason {
        "inconsistent-d4-review" => "review".to_owned(),
        "foreign-d4-root" | "duplicate-d4-item" => error_path(path.rsplit_once('/').unwrap().0),
        _ => error_path(path),
    };
    rejects(&v, reason, &expected);
}

#[test]
fn new_thread_preserves_values_and_accepts_explicit_choice_with_one_marker() {
    assert_eq!(
        D4_PLOT_THREAD_REVIEW_SCHEMA_ID,
        "narrative.plot-thread.review"
    );
    assert_eq!(D4_REVIEW_SCHEMA_VERSION, "1");
    let mut v = create();
    let p = validate_d4_plot_review_payload(&v).unwrap();
    assert!(!p.blocked && p.intent.is_none());
    assert_eq!(p.thread.thread_hypothesis_id, "plot-thread:1");
    assert_eq!(p.thread.name, " 名前 ");
    assert!(matches!(p.thread.binding, Binding::CreateNew {}));
    assert!(matches!(p.thread.description, Description::SetOnCreate { value } if value.is_empty()));
    assert!(matches!(p.thread.prominence, Some(Prominence::Primary)));
    let Core::Composite {
        components,
        unifying_concern,
    } = p.thread.core;
    assert!(components.is_empty());
    assert_eq!(unifying_concern, " 関心 ");
    assert_eq!(p.markers.len(), 2);
    assert_eq!(
        p.markers[0].thread_hypothesis_id,
        p.thread.thread_hypothesis_id
    );
    assert_eq!(p.markers[0].document_ref, "scene-1");
    assert!(matches!(p.markers[0].phase_type, PhaseType::Develop));
    assert_eq!(p.markers[0].evidence_anchor_ids, ["anchor"]);
    assert!(p.markers[0].note.is_none());
    assert!(matches!(p.markers[0].existing, Existing::Absent {}));

    v["markers"].as_array_mut().unwrap().pop();
    v["markers"][0]["note"] = json!(" メモ ");
    v["thread"]["prominence"] = Value::Null;
    v["intent"] = json!("create-new-chosen");
    v["blocked"] = json!(true);
    let p = validate_d4_plot_review_payload(&v).unwrap();
    assert!(p.blocked && matches!(p.intent, Some(Intent::CreateNewChosen)));
    assert!(p.thread.prominence.is_none());
    assert_eq!(p.markers[0].note.as_deref(), Some(" メモ "));
}

#[test]
fn existing_and_unresolved_bindings_preserve_references() {
    let mut v = bound();
    let p = validate_d4_plot_review_payload(&v).unwrap();
    assert!(
        matches!(p.thread.binding, Binding::BindExisting { thread_ref } if thread_ref == "PT1")
    );
    assert!(matches!(p.thread.description, Description::FillIfEmpty { value } if value == "説明"));
    assert!(matches!(&p.markers[0].existing, Existing::Same { marker_ref } if marker_ref == "m"));
    assert!(
        matches!(&p.markers[1].existing, Existing::SameSceneDifferentPhase { marker_refs } if marker_refs == &["b", "a"])
    );
    v["markers"] = json!([]);
    assert!(validate_d4_plot_review_payload(&v)
        .unwrap()
        .markers
        .is_empty());
    let v = unresolved();
    let p = validate_d4_plot_review_payload(&v).unwrap();
    assert!(
        matches!(p.thread.binding, Binding::Unresolved { candidate_thread_refs } if candidate_thread_refs == ["PT2"])
    );
    assert!(p.blocked && p.markers.is_empty());
    assert!(matches!(p.thread.description, Description::Leave {}));
}

#[test]
fn closed_sets_accept_only_known_strings() {
    for phase in ["introduce", "develop", "turn", "climax", "resolve"] {
        let mut v = create();
        v["markers"][0]["phaseType"] = json!(phase);
        validate_d4_plot_review_payload(&v).unwrap();
    }
    for prominence in ["primary", "supporting", "minor"] {
        let mut v = create();
        v["thread"]["prominence"] = json!(prominence);
        validate_d4_plot_review_payload(&v).unwrap();
    }
    for path in [
        "/thread/binding/kind",
        "/thread/description/kind",
        "/thread/core/kind",
        "/thread/prominence",
        "/markers/0/phaseType",
        "/markers/0/existing/status",
    ] {
        replace(create(), path, json!("goal-pursuit"), "unknown-d4-kind");
    }
    let mut v = create();
    v["intent"] = json!("other");
    rejects(&v, "unknown-d4-kind", "intent");
    v["intent"] = Value::Null;
    rejects(&v, "invalid-d4-value", "intent");
}

#[test]
fn every_present_object_field_except_intent_is_required() {
    fn check(root: &Value, path: &str, value: &Value) {
        if let Some(fields) = value.as_object() {
            for (key, child) in fields {
                let mut v = root.clone();
                v.pointer_mut(path)
                    .unwrap()
                    .as_object_mut()
                    .unwrap()
                    .remove(key);
                rejects(&v, "missing-field", &field_path(path, key));
                check(root, &format!("{path}/{key}"), child);
            }
        }
    }
    for v in [create(), bound(), unresolved()] {
        check(&v, "", &v);
        for (i, marker) in v["markers"].as_array().unwrap().iter().enumerate() {
            check(&v, &format!("/markers/{i}"), marker);
        }
    }
}

#[test]
fn extra_keys_are_rejected_at_every_level() {
    for (path, key) in [
        ("", "proposalId"),
        ("", "blockedReason"),
        ("/thread", "hypothesisId"),
        ("/thread/binding", "threadRef"),
        ("/thread/core", "extra"),
        ("/thread/description", "extra"),
        ("/markers/0", "developmentId"),
        ("/markers/0/existing", "markerRef"),
    ] {
        let mut v = create();
        v.pointer_mut(path).unwrap()[key] = json!("development-1");
        rejects(&v, "unknown-field", &field_path(path, key));
    }
    let mut v = unresolved();
    v["thread"]["description"]["value"] = json!("");
    rejects(&v, "unknown-field", "thread.description.value");
}

#[test]
fn marker_belongs_to_root_and_is_unique_per_document() {
    replace(
        create(),
        "/markers/1/threadHypothesisId",
        json!("plot-thread:2"),
        "foreign-d4-root",
    );
    replace(
        create(),
        "/markers/1/documentRef",
        json!("scene-1"),
        "duplicate-d4-item",
    );
}

#[test]
fn evidence_is_unique_within_each_marker() {
    let mut v = create();
    v["markers"][1]["evidenceAnchorIds"] = json!(["a", "b", "a"]);
    rejects(&v, "duplicate-d4-item", "markers[1].evidenceAnchorIds");
}

#[test]
fn different_scenes_cannot_claim_the_same_marker() {
    for existing in [
        json!({"status":"same", "markerRef":"m"}),
        json!({"status":"same-scene-different-phase", "markerRefs":["a", "m"]}),
    ] {
        let mut v = bound();
        v["markers"][1]["existing"] = existing;
        rejects(&v, "duplicate-d4-item", "markers[1]");
    }
}

#[test]
fn inconsistent_reviews_are_rejected() {
    let reason = "inconsistent-d4-review";
    replace(create(), "/markers", json!([]), reason);
    replace(
        create(),
        "/markers/1/existing",
        json!({"status":"same", "markerRef":"m"}),
        reason,
    );
    for v in [create(), unresolved()] {
        replace(
            v,
            "/thread/description",
            bound()["thread"]["description"].take(),
            reason,
        );
    }
    replace(
        bound(),
        "/thread/description",
        create()["thread"]["description"].take(),
        reason,
    );
    replace(unresolved(), "/blocked", json!(false), reason);
    for mut v in [bound(), unresolved()] {
        v["intent"] = json!("create-new-chosen");
        rejects(&v, reason, "review");
    }
}

#[test]
fn malformed_values_are_not_coerced() {
    for (path, bad) in [
        ("/blocked", json!(0)),
        ("/thread/name", json!(" \u{feff}\u{85}")),
        ("/thread/threadHypothesisId", json!("plot-thread:")),
        ("/thread/threadHypothesisId", json!("thread:1")),
        ("/thread/core/components", json!([{}])),
        ("/thread/core/components", json!({})),
        ("/thread/core/unifyingConcern", json!("　")),
        ("/thread/description/value", Value::Null),
        ("/thread/binding/kind", json!(false)),
        ("/thread/prominence", json!(5)),
        ("/markers", json!({})),
        ("/markers/0/documentRef", json!("\t")),
        ("/markers/0/note", json!(true)),
        ("/markers/0/threadHypothesisId", json!("plot-thread: ")),
        ("/markers/0/evidenceAnchorIds", json!([])),
        ("/markers/0/evidenceAnchorIds", json!(["x", ""])),
        ("/markers/0/developmentInferenceIds", json!([])),
        ("/markers/0/developmentInferenceIds", json!([" "])),
    ] {
        replace(create(), path, bad, "invalid-d4-value");
    }
    for bad in ["PT", "PT ", "T1"] {
        replace(
            bound(),
            "/thread/binding/threadRef",
            json!(bad),
            "invalid-d4-value",
        );
        replace(
            unresolved(),
            "/thread/binding/candidateThreadRefs",
            json!(["PT1", bad]),
            "invalid-d4-value",
        );
    }
    replace(
        unresolved(),
        "/thread/binding/candidateThreadRefs",
        json!([]),
        "invalid-d4-value",
    );
    replace(
        bound(),
        "/markers/0/existing/markerRef",
        json!(""),
        "invalid-d4-value",
    );
    for refs in [json!([]), json!([" "])] {
        replace(
            bound(),
            "/markers/1/existing/markerRefs",
            refs,
            "invalid-d4-value",
        );
    }
    replace(create(), "/thread/core", json!([]), "object-required");
}

#[test]
fn development_inference_ids_are_opaque_and_can_repeat_across_markers() {
    for id in ["development-1", "inference-7"] {
        let mut v = create();
        for marker in v["markers"].as_array_mut().unwrap() {
            marker["developmentInferenceIds"] = json!([id]);
        }
        for marker in validate_d4_plot_review_payload(&v).unwrap().markers {
            assert_eq!(marker.development_inference_ids, [id]);
        }
    }
}

mod foreshadow {
    use super::*;
    use grimodex_core::narrative_d4::validate_d4_foreshadow_review_payload as validate;

    fn create() -> Value {
        let setup = |id: &str, doc: &str| {
            json!({
                "threadHypothesisId":"foreshadow-thread:1", "documentRef":doc, "setupSignalId":id,
                "signalKind":"object-plant", "materiality":"major", "strength":"subtle", "note":null,
                "evidenceAnchorIds":["a", "b"], "existing":{"status":"absent"}
            })
        };
        json!({
            "thread":{
                "threadHypothesisId":"foreshadow-thread:1", "binding":{"kind":"create-new"},
                "title":" 題 ", "centralConcern":" 関心 ", "loadBearing":"critical",
                "intent":{"kind":"set-on-create", "value":""}
            },
            "setups":[setup("s1", "scene1"), setup("s2", "scene2")],
            "payoffs":[{
                "threadHypothesisId":"foreshadow-thread:1", "documentRef":"scene3", "payoffSignalId":"p",
                "signalKind":"object-return", "materiality":"minor", "note":" メモ ",
                "evidenceAnchorIds":["c"], "existing":{"status":"absent"}
            }],
            "links":[{
                "threadHypothesisId":"foreshadow-thread:1", "edgeInferenceId":"edge",
                "setupSignalId":"s2", "payoffSignalId":"p", "bridgeKind":"direct-echo",
                "evidenceAnchorIds":["b", "c"], "reversedSceneOrder":true
            }],
            "removedSameScenePairCount":1, "blocked":false, "needsConfirmation":false,
            "sameSceneOrderConflict":false, "noPayoffFound":false, "omittedKinds":["core"]
        })
    }

    fn bound() -> Value {
        let mut v = create();
        v["thread"]["binding"] = json!({"kind":"bind-existing", "foreshadowRef":"FS1"});
        v["thread"]["intent"] = json!({"kind":"fill-if-empty", "value":""});
        v["setups"][0]["existing"] = json!({"status":"same", "setupRef":"s"});
        v["setups"][1]["existing"] =
            json!({"status":"same-scene-different-anchor", "setupRefs":["s2"]});
        v["payoffs"][0]["existing"] = json!({"status":"same", "payoffRef":"p1"});
        v["needsConfirmation"] = json!(true);
        v
    }

    fn unresolved() -> Value {
        let mut v = create();
        v["thread"]["binding"] = json!({"kind":"unresolved", "candidateForeshadowRefs":["FS2"]});
        v["blocked"] = json!(true);
        v["needsConfirmation"] = json!(true);
        v
    }

    fn satisfied() -> Value {
        let mut v = create();
        v["thread"]["binding"] = json!({"kind":"already-satisfied", "foreshadowRef":"FS1"});
        v["thread"]["intent"] = json!({"kind":"leave"});
        for key in ["setups", "payoffs", "links"] {
            v[key] = json!([]);
        }
        v["blocked"] = json!(true);
        v
    }

    fn rejects(v: &Value, expected: &str, at: &str) {
        let NarrativeIrValidationError::Validation { reason, path } = validate(v).unwrap_err()
        else {
            panic!("expected validation error: {v}");
        };
        assert_eq!((reason, path.as_str()), (expected, at), "{v}");
    }

    fn replace(mut v: Value, pointer: &str, value: Value, reason: &str) {
        *v.pointer_mut(pointer).unwrap() = value;
        let at = match reason {
            "inconsistent-d4-review" | "incomplete-d4-aggregate" => "review".to_owned(),
            "foreign-d4-root" | "unowned-d4-link" => {
                error_path(pointer.rsplit_once('/').unwrap().0)
            }
            _ => error_path(pointer),
        };
        rejects(&v, reason, &at);
    }

    #[test]
    fn new_thread_keeps_children_and_order_information() {
        assert_eq!(
            D4_FORESHADOW_REVIEW_SCHEMA_ID,
            "narrative.foreshadow.review"
        );
        assert_eq!(D4_REVIEW_SCHEMA_VERSION, "1");
        let p = validate(&create()).unwrap();
        assert_eq!(p.thread.thread_hypothesis_id, "foreshadow-thread:1");
        assert_eq!(p.thread.title, " 題 ");
        assert_eq!(p.thread.central_concern, " 関心 ");
        assert!(matches!(p.thread.binding, ForeshadowBinding::CreateNew {}));
        assert!(matches!(p.thread.intent, Description::SetOnCreate { value } if value.is_empty()));
        assert_eq!(p.thread.load_bearing, Some(LoadBearing::Critical));
        assert_eq!((p.setups.len(), p.payoffs.len(), p.links.len()), (2, 1, 1));
        assert_eq!(p.setups[0].setup_signal_id, "s1");
        assert_eq!(p.setups[0].strength, Some(ForeshadowStrength::Subtle));
        assert_eq!(p.setups[0].evidence_anchor_ids, ["a", "b"]);
        assert!(p.setups[0].note.is_none());
        assert_eq!(p.setups[1].document_ref, "scene2");
        assert_eq!(p.payoffs[0].note.as_deref(), Some(" メモ "));
        assert_eq!(p.payoffs[0].document_ref, "scene3");
        assert_eq!(p.payoffs[0].evidence_anchor_ids, ["c"]);
        assert_eq!(p.links[0].setup_signal_id, p.setups[1].setup_signal_id);
        assert_eq!(p.links[0].payoff_signal_id, p.payoffs[0].payoff_signal_id);
        assert_eq!(p.links[0].evidence_anchor_ids, ["b", "c"]);
        assert!(p.links[0].reversed_scene_order);
        assert_eq!(p.removed_same_scene_pair_count, 1);
        assert_eq!(p.omitted_kinds, ["core"]);
        assert!(
            !p.blocked
                && !p.needs_confirmation
                && !p.no_payoff_found
                && !p.same_scene_order_conflict
        );
        assert!(p.intent.is_none());
    }

    #[test]
    fn setup_only_and_bound_payoff_only_are_complete() {
        let mut v = create();
        v["setups"].as_array_mut().unwrap().pop();
        v["payoffs"] = json!([]);
        v["links"] = json!([]);
        v["thread"]["centralConcern"] = json!("");
        v["intent"] = json!("create-new-chosen");
        v["removedSameScenePairCount"] = json!(0);
        assert!(!validate(&v).unwrap().no_payoff_found);
        v["noPayoffFound"] = json!(true);
        let p = validate(&v).unwrap();
        assert!(p.no_payoff_found && p.thread.central_concern.is_empty());
        assert_eq!(p.intent, Some(Intent::CreateNewChosen));
        assert_eq!(p.setups.len(), 1);
        assert!(p.links.is_empty() && p.payoffs.is_empty());
        let mut v = bound();
        validate(&v).unwrap();
        v["setups"] = json!([]);
        v["links"] = json!([]);
        v["payoffs"][0]["existing"] = json!({"status":"confirmed"});
        let p = validate(&v).unwrap();
        assert!(matches!(
            p.payoffs[0].existing,
            PayoffExisting::Confirmed {}
        ));
        assert!(
            matches!(p.thread.binding, ForeshadowBinding::BindExisting { foreshadow_ref } if foreshadow_ref == "FS1")
        );
    }

    #[test]
    fn blocked_bindings_are_preserved() {
        let p = validate(&unresolved()).unwrap();
        assert!(p.blocked && p.needs_confirmation);
        assert!(
            matches!(p.thread.binding, ForeshadowBinding::Unresolved { candidate_foreshadow_refs } if candidate_foreshadow_refs == ["FS2"])
        );
        let p = validate(&satisfied()).unwrap();
        assert!(p.blocked && p.links.is_empty() && p.setups.is_empty() && p.payoffs.is_empty());
        assert!(matches!(p.thread.intent, Description::Leave {}));
    }

    #[test]
    fn completeness_depends_on_binding() {
        let reason = "incomplete-d4-aggregate";
        for mut v in [create(), bound(), unresolved()] {
            v["links"] = json!([]);
            v["setups"] = json!([]);
            v["payoffs"] = json!([]);
            rejects(&v, reason, "review");
        }
        let mut v = create();
        v["links"] = json!([]);
        replace(v, "/setups", json!([]), reason);
        for key in ["setups", "payoffs"] {
            let mut v = satisfied();
            v[key] = create()[key].take();
            rejects(&v, reason, "review");
        }
        replace(satisfied(), "/blocked", json!(false), reason);
        replace(
            satisfied(),
            "/thread/intent",
            create()["thread"]["intent"].take(),
            reason,
        );
    }

    #[test]
    fn link_ownership_uses_only_signal_ids_on_the_correct_side() {
        for group in ["setups", "payoffs", "links"] {
            replace(
                create(),
                &format!("/{group}/0/threadHypothesisId"),
                json!("foreshadow-thread:2"),
                "foreign-d4-root",
            );
        }
        for id in ["edge", "s2", "p"] {
            let mut v = create();
            v["links"][0]["edgeInferenceId"] = json!(id);
            assert_eq!(validate(&v).unwrap().links[0].edge_inference_id, id);
        }
        for id in ["unknown", "p", "edge"] {
            replace(
                create(),
                "/links/0/setupSignalId",
                json!(id),
                "unowned-d4-link",
            );
        }
        replace(
            create(),
            "/links/0/payoffSignalId",
            json!("s2"),
            "unowned-d4-link",
        );
        let mut v = create();
        v["payoffs"][0]["documentRef"] = json!("scene2");
        rejects(&v, "same-scene-d4-link", "links[0]");
        v["links"] = json!([]);
        validate(&v).unwrap();
    }

    #[test]
    fn duplicate_signals_and_pairs_are_rejected() {
        let mut v = create();
        v["setups"][0]["setupSignalId"] = json!("s2");
        rejects(&v, "duplicate-d4-item", "setups[1]");
        let mut v = create();
        let mut second = v["payoffs"][0].clone();
        second["documentRef"] = json!("scene4");
        v["payoffs"].as_array_mut().unwrap().push(second);
        rejects(&v, "duplicate-d4-item", "payoffs[1]");
        let mut v = create();
        v["blocked"] = json!(true);
        let mut second = v["links"][0].clone();
        second["edgeInferenceId"] = json!("second");
        v["links"].as_array_mut().unwrap().push(second);
        rejects(&v, "duplicate-d4-item", "links[1]");
        v["links"][1]["setupSignalId"] = json!("s1");
        assert_eq!(validate(&v).unwrap().links.len(), 2);
        replace(v, "/blocked", json!(false), "inconsistent-d4-review");
    }

    #[test]
    fn consistency_flags_intents_and_existing_children() {
        let reason = "inconsistent-d4-review";
        for v in [create(), unresolved()] {
            replace(
                v,
                "/thread/intent",
                bound()["thread"]["intent"].take(),
                reason,
            );
        }
        replace(
            bound(),
            "/thread/intent",
            create()["thread"]["intent"].take(),
            reason,
        );
        for mut v in [bound(), unresolved(), satisfied()] {
            v["intent"] = json!("create-new-chosen");
            rejects(&v, reason, "review");
        }
        for group in ["setups", "payoffs"] {
            replace(
                create(),
                &format!("/{group}/0/existing"),
                bound()[group][0]["existing"].take(),
                reason,
            );
        }
        replace(unresolved(), "/blocked", json!(false), reason);
        replace(unresolved(), "/needsConfirmation", json!(false), reason);
        replace(bound(), "/needsConfirmation", json!(false), reason);
        let mut v = create();
        v["links"] = json!([]);
        replace(v, "/noPayoffFound", json!(true), reason);
        replace(create(), "/noPayoffFound", json!(true), reason);
        let mut v = create();
        v["sameSceneOrderConflict"] = json!(true);
        rejects(&v, reason, "review");
        v["blocked"] = json!(true);
        assert!(validate(&v).unwrap().same_scene_order_conflict);
    }

    #[test]
    fn malformed_values_and_stub_evidence_are_rejected() {
        let reason = "invalid-d4-value";
        for (path, value) in [
            ("/thread/title", json!("　")),
            ("/thread/title", json!("\t ")),
            ("/thread/threadHypothesisId", json!("foreshadow-thread:")),
            ("/thread/threadHypothesisId", json!("plot-thread:1")),
            ("/thread/centralConcern", json!(false)),
            ("/thread/intent/value", Value::Null),
            ("/setups/0/setupSignalId", json!("")),
            ("/payoffs/0/payoffSignalId", json!("")),
            ("/payoffs/0/documentRef", json!("")),
            ("/setups/0/note", json!(1)),
            ("/links/0/edgeInferenceId", json!("")),
            ("/links/0/reversedSceneOrder", json!(1)),
            ("/removedSameScenePairCount", json!(-1)),
            ("/removedSameScenePairCount", json!(1.5)),
            ("/omittedKinds", json!([])),
            ("/omittedKinds", json!(["other"])),
            ("/omittedKinds", json!(["core", "core"])),
            ("/omittedKinds", json!("core")),
            ("/setups", Value::Null),
            ("/blocked", json!(0)),
            ("/needsConfirmation", json!("true")),
            ("/noPayoffFound", Value::Null),
            ("/sameSceneOrderConflict", json!(1)),
        ] {
            replace(create(), path, value, reason);
        }
        for group in ["setups", "payoffs", "links"] {
            let path = format!("/{group}/0/evidenceAnchorIds");
            for bad in [json!([]), json!([""]), json!(["a", "ev:stub"])] {
                replace(create(), &path, bad, reason);
            }
            replace(create(), &path, json!(["a", "a"]), "duplicate-d4-item");
        }
        for bad in [json!([]), json!([""])] {
            replace(bound(), "/setups/1/existing/setupRefs", bad, reason);
        }
        replace(bound(), "/setups/0/existing/setupRef", json!(""), reason);
        replace(bound(), "/payoffs/0/existing/payoffRef", json!(""), reason);
        for bad in ["FS", "PT1"] {
            replace(bound(), "/thread/binding/foreshadowRef", json!(bad), reason);
            replace(
                unresolved(),
                "/thread/binding/candidateForeshadowRefs",
                json!([bad]),
                reason,
            );
        }
        replace(
            unresolved(),
            "/thread/binding/candidateForeshadowRefs",
            json!([]),
            reason,
        );
    }

    #[test]
    fn required_keys_and_closed_objects_at_every_level() {
        fn check(root: &Value, path: &str, value: &Value) {
            if let Some(items) = value.as_array() {
                for (i, item) in items.iter().enumerate() {
                    check(root, &format!("{path}/{i}"), item);
                }
            } else if let Some(obj) = value.as_object() {
                let mut v = root.clone();
                v.pointer_mut(path).unwrap()["extra"] = Value::Null;
                rejects(&v, "unknown-field", &field_path(path, "extra"));
                for (key, child) in obj {
                    let mut v = root.clone();
                    v.pointer_mut(path)
                        .unwrap()
                        .as_object_mut()
                        .unwrap()
                        .remove(key);
                    rejects(&v, "missing-field", &field_path(path, key));
                    check(root, &format!("{path}/{key}"), child);
                }
            }
        }
        for v in [create(), bound(), satisfied(), unresolved()] {
            check(&v, "", &v);
        }
        for (path, key) in [
            ("", "core"),
            ("/thread", "core"),
            ("", "codexLinks"),
            ("", "qualityReport"),
            ("", "proposalId"),
            ("/setups/0", "developmentId"),
            ("/payoffs/0", "inferenceId"),
            ("/links/0", "inferenceId"),
            ("/thread/binding", "foreshadowRef"),
        ] {
            let mut v = create();
            v.pointer_mut(path).unwrap()[key] = json!("extra");
            rejects(&v, "unknown-field", &field_path(path, key));
        }
    }

    #[test]
    fn choices_are_closed_and_nullable_only_where_specified() {
        for path in [
            "/thread/binding/kind",
            "/thread/intent/kind",
            "/thread/loadBearing",
            "/setups/0/strength",
            "/setups/0/signalKind",
            "/setups/0/materiality",
            "/setups/0/existing/status",
            "/payoffs/0/signalKind",
            "/payoffs/0/materiality",
            "/payoffs/0/existing/status",
            "/links/0/bridgeKind",
        ] {
            replace(create(), path, json!("unknown"), "unknown-d4-kind");
        }
        let mut v = create();
        v["intent"] = json!("leave");
        rejects(&v, "unknown-d4-kind", "intent");
        v["intent"] = Value::Null;
        rejects(&v, "invalid-d4-value", "intent");
        for (strength, load) in [
            ("subtle", "critical"),
            ("moderate", "supporting"),
            ("overt", "optional"),
        ] {
            let mut v = create();
            v["setups"][0]["strength"] = json!(strength);
            v["thread"]["loadBearing"] = json!(load);
            validate(&v).unwrap();
        }
        let mut v = create();
        v["setups"][0]["strength"] = Value::Null;
        v["thread"]["loadBearing"] = Value::Null;
        let p = validate(&v).unwrap();
        assert!(p.setups[0].strength.is_none() && p.thread.load_bearing.is_none());
    }

    #[test]
    fn signal_bridge_and_materiality_sets_match_fixture_and_keep_each_value() {
        use std::collections::BTreeMap;
        let fixture: BTreeMap<&str, Vec<&str>> =
            serde_json::from_str(include_str!("fixtures/d4ForeshadowValues.json")).unwrap();
        // The exhaustive match also catches new Rust variants missing from the fixture.
        macro_rules! check {
            ($key:literal, $path:literal, $group:ident, $field:ident, $ty:ident { $($case:ident => $text:literal),+ }) => {{
                let mut values = fixture[$key].clone();
                let mut expected = [$($text),+];
                values.sort_unstable();
                expected.sort_unstable();
                assert_eq!(values, expected, "{}", $key);
                for value in values.into_iter().map(Some).chain([None]) {
                    let mut v = create();
                    *v.pointer_mut($path).unwrap() = json!(value);
                    let p = validate(&v).unwrap();
                    let actual = p.$group[0].$field.as_ref().map(|kind| match kind {
                        $($ty::$case => $text),+
                    });
                    assert_eq!(actual, value, "{}", $path);
                }
            }};
        }
        check!("setupSignalKind", "/setups/0/signalKind", setups, signal_kind, SetupSignalKind {
            CausalSeed => "causal-seed", PropheticHint => "prophetic-hint", ObjectPlant => "object-plant",
            CharacterTrait => "character-trait", AtmosphericMotif => "atmospheric-motif", DialogueEcho => "dialogue-echo", Other => "other"
        });
        check!("payoffSignalKind", "/payoffs/0/signalKind", payoffs, signal_kind, PayoffSignalKind {
            CausalUnlock => "causal-unlock", CharacterReveal => "character-reveal", ObjectReturn => "object-return",
            MotifResolution => "motif-resolution", ThematicPayoff => "thematic-payoff", DialogueEcho => "dialogue-echo", Other => "other"
        });
        check!("bridgeKind", "/links/0/bridgeKind", links, bridge_kind, BridgeKind {
            DirectEcho => "direct-echo", CausalUnlock => "causal-unlock", CharacterReveal => "character-reveal",
            ObjectReturn => "object-return", MotifResolution => "motif-resolution", ThematicPayoff => "thematic-payoff", Other => "other"
        });
        check!("materiality", "/setups/0/materiality", setups, materiality, Materiality {
            Major => "major", Moderate => "moderate", Minor => "minor"
        });
        check!("materiality", "/payoffs/0/materiality", payoffs, materiality, Materiality {
            Major => "major", Moderate => "moderate", Minor => "minor"
        });
    }
}
