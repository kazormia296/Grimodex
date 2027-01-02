use super::*;
use serde_json::json;

impl SentMentions {
    pub(in crate::narrative_extraction) fn for_replay_test(
        snapshot: &Value,
        text: Option<&str>,
        skipped: bool,
    ) -> Self {
        let mut sent = Self::default();
        sent.project(snapshot).expect("言及の位置");
        for (id, synthesis) in [("exec-observe-0", false), ("exec-synthesize-0", true)] {
            let mentions: Vec<_> = text.into_iter().map(|text| json!({"stageExecutionId":id, "documentRef":"D0", "start":0,"end":5,"text":text})).collect();
            let changes = sent
                .parse(
                    json!({"mentions":mentions}),
                    &HashSet::from([id.to_owned()]),
                )
                .expect("送信の記録");
            if synthesis {
                sent.synthesis = Some(changes);
            } else {
                sent.observation = Some(changes);
            }
        }
        if skipped {
            sent.empty_windows.insert("exec-observe-0".into());
        }
        sent
    }
}

fn snapshot() -> Value {
    json!({"snapshot":{"documents":[{"ref":"D1","canonical":{"text":"先@カエデ後",
        "projection":{"segments":[{"kind":"atomic","nodeType":"mention","canonicalStart":1,"canonicalEnd":5}]}}}]}})
}

fn entry(start: usize, end: usize, text: &str) -> Value {
    json!({"stageExecutionId":"request","documentRef":"D1","start":start,"end":end,"text":text})
}

fn record(entries: Value) -> Result<SentMentions> {
    let mut sent = SentMentions::default();
    sent.project(&snapshot())?;
    sent.observation = Some(sent.parse(
        json!({"mentions":entries}),
        &HashSet::from(["request".to_string()]),
    )?);
    Ok(sent)
}

#[test]
fn sent_mentions_require_exact_unique_ranges_and_closed_fields() {
    let item = entry(1, 5, "@アズサ");
    let mut extra = item.clone();
    extra["reason"] = json!("unexpected");
    for invalid in [
        json!([entry(0, 4, "@アズサ")]),
        json!([entry(1, 4, "")]),
        json!([entry(2, 5, "")]),
        json!([entry(1, 5, "アズサ")]),
        json!([entry(1, 5, "@カエデ")]),
        json!([item, item]),
        json!([extra]),
        json!([["request", "D1", 1, 5, "@アズサ"]]),
        json!([{"stageExecutionId":"other","documentRef":"D1","start":1,"end":5,"text":""}]),
    ] {
        assert!(record(invalid).is_err());
    }
}

#[test]
fn sent_mentions_for_empty_windows_cannot_contain_names() -> Result<()> {
    let mut sent = SentMentions::default();
    sent.project(&snapshot())?;
    sent.empty_windows.insert("request".into());
    let ids = HashSet::from(["request".into()]);
    for (text, valid) in [("@アズサ", false), ("", true)] {
        let payload = json!({"mentions":[entry(1, 5, text)]});
        assert_eq!(sent.parse(payload, &ids).is_ok(), valid);
    }
    Ok(())
}

#[test]
fn sent_mentions_count_scalars_and_match_javascript_trim() {
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../../src/application/narrative-extraction/sentMentionCases.json"
    ))
    .expect("共通の見本");
    for case in cases["names"].as_array().expect("名前") {
        let text = format!("@{}", case["name"].as_str().expect("名前"));
        assert_eq!(record(json!([entry(1, 5, &text)])).is_ok(), case["valid"]);
    }
    for case in cases["invalidUtf16"].as_array().expect("単独サロゲート") {
        let units: Vec<u16> = serde_json::from_value(case.clone()).expect("UTF-16");
        let escaped = units
            .iter()
            .map(|n| format!("\\u{n:04x}"))
            .collect::<String>();
        assert!(serde_json::from_str::<Value>(&format!("\"@{escaped}\"")).is_err());
    }
    for case in cases["whitespace"].as_array().expect("空白") {
        assert_eq!(blank(case["text"].as_str().expect("文")), case["blank"]);
    }
}

#[test]
fn sent_mentions_render_only_on_the_start_side_even_for_unchanged_names() -> Result<()> {
    for (entries, expected) in [
        (json!([]), "先@カエデ"),
        (json!([entry(1, 5, "@アズサ")]), "先@アズサ"),
        (json!([entry(1, 5, "")]), "先"),
    ] {
        let sent = record(entries)?;
        let mut request = sent.request(false, "request");
        assert_eq!(request.render("D1", 0, "先@カ")?, expected);
        assert_eq!(request.render("D1", 3, "エデ後")?, "後");
        request.finish()?;
    }
    let old = SentMentions::default();
    assert_eq!(
        old.request(false, "request").render("D1", 0, "先@カ")?,
        "先@カ"
    );
    Ok(())
}
