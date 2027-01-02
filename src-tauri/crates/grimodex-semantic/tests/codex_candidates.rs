use grimodex_db::Database;
use grimodex_semantic::chunker::extract_paragraph_texts;
use grimodex_semantic::codex_candidates::{extract_codex_candidates, CodexCandidate};
use serde_json::{json, Value};

fn candidates(scenes: &[Value], minimum: usize) -> Vec<CodexCandidate> {
    let db = Database::new(std::path::Path::new(":memory:")).unwrap();
    db.migrate().unwrap();
    db.with_conn(|conn| {
        conn.execute("INSERT INTO projects (id, title) VALUES ('p', 'test')", [])?;
        for (index, content) in scenes.iter().enumerate() {
            let doc = json!({"type":"doc","content":[{"type":"paragraph","content":content}]});
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, sort_order, content)
                 VALUES (?1, 'p', 'scene', ?1, ?2)",
                [format!("s{index}"), doc.to_string()],
            )?;
        }
        Ok(())
    })
    .unwrap();
    extract_codex_candidates(&db, "p", Some(minimum)).unwrap()
}

#[test]
fn display_candidates_follow_frequency_then_reading_order() {
    let result = candidates(
        &[
            json!([
                {"type":"mention","attrs":{"kind":"codex","label":"京都","id":"c"}},
                {"type":"text","text":"から東京へ。"}
            ]),
            json!([{"type":"text","text":"大阪から東京へ。"}]),
        ],
        1,
    );
    let display: Vec<_> = result
        .iter()
        .map(|c| {
            (
                c.surface.as_str(),
                c.lemma.as_str(),
                c.count,
                c.first_scene_id.as_str(),
                c.context.as_str(),
            )
        })
        .collect();
    assert_eq!(
        display,
        [
            ("東京", "トウキョウ", 2, "s0", "@京都から東京へ。"),
            ("京都", "キョウト", 1, "s0", "@京都から東京へ。"),
            ("大阪", "オオサカ", 1, "s1", "大阪から東京へ。"),
        ]
    );
}

#[test]
fn semantic_paragraphs_keep_mentions_ruby_and_images() {
    let doc = json!({"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"mention","attrs":{"kind":"codex","label":"京都","id":"c"}},
        {"type":"text","text":"から"},
        {"type":"mention","attrs":{"id":"東口"}},
        {"type":"mention","attrs":{"kind":"scene","label":"朝"}},
        {"type":"ruby","attrs":{"base":"橋","annotation":"はし"}},
        {"type":"image"}
    ]}]});
    assert_eq!(
        extract_paragraph_texts(&doc),
        ["@京都から@東口@朝橋\u{fffc}"]
    );
}

fn for_ai(result: &[CodexCandidate], surface: &str) -> Value {
    let candidate = result.iter().find(|c| c.surface == surface).unwrap();
    serde_json::to_value(candidate)
        .unwrap()
        .get("forAi")
        .expect("forAi is present even when null")
        .clone()
}

#[test]
fn ai_context_spans_codex_mentions_with_and_without_labels() {
    let result = candidates(
        &[json!([
            {"type":"text","text":"京都は"},
            {"type":"mention","attrs":{"kind":"codex","label":"大阪","id":"c1"}},
            {"type":"text","text":"と"},
            {"type":"mention","attrs":{"id":"c2"}},
            {"type":"text","text":"の間だ。"}
        ])],
        1,
    );
    assert_eq!(for_ai(&result, "京都")["context"], "京都は　と　の間だ。");
}

#[test]
fn mention_only_candidate_is_display_only() {
    let result = candidates(&[json!([{"type":"mention","attrs":{"label":"京都"}}])], 1);
    assert_eq!(for_ai(&result, "京都"), Value::Null);
}

#[test]
fn ai_uses_the_first_prose_occurrence_even_below_display_minimum() {
    let result = candidates(
        &[
            json!([{"type":"mention","attrs":{"label":"京都"}}]),
            json!([{"type":"text","text":"京都は晴れ。"}]),
        ],
        2,
    );
    assert_eq!(result[0].count, 2);
    assert_eq!(result[0].first_scene_id, "s0");
    assert_eq!(
        for_ai(&result, "京都"),
        json!({"surface":"京都","lemma":"キョウト","count":1,"context":"京都は晴れ。"})
    );
}

#[test]
fn codex_mention_separates_adjacent_words_in_one_sentence() {
    let result = candidates(
        &[json!([
            {"type":"text","text":"東京から東"},
            {"type":"mention","attrs":{"kind":"codex","label":"の"}},
            {"type":"text","text":"京へ。"}
        ])],
        1,
    );
    let ai = for_ai(&result, "東京");
    assert_eq!(ai["count"], 1);
    assert_eq!(ai["context"], "東京から東　京へ。");
}

#[test]
fn ai_context_keeps_scene_mentions() {
    let result = candidates(
        &[json!([
            {"type":"mention","attrs":{"kind":"codex","id":"c"}},
            {"type":"text","text":"京都の"},
            {"type":"mention","attrs":{"kind":"scene","label":"朝"}}
        ])],
        1,
    );
    assert_eq!(for_ai(&result, "京都")["context"], "京都の@朝");
}

#[test]
fn only_scene_mentions_keep_their_text_in_ai_context() {
    let result = candidates(
        &[json!([
            {"type":"text","text":"京都から"},
            {"type":"mention","attrs":{"kind":null,"label":"北","id":"a"}},
            {"type":"mention","attrs":{"kind":null,"id":"b"}},
            {"type":"mention","attrs":{"kind":"","label":"南","id":"c"}},
            {"type":"mention","attrs":{"kind":"","id":"d"}},
            {"type":"mention","attrs":{"kind":"other","label":"東","id":"e"}},
            {"type":"mention","attrs":{"kind":"other","id":"f"}},
            {"type":"mention","attrs":{"kind":"scene","label":"朝"}},
            {"type":"mention","attrs":{"kind":"scene","id":"夕"}}
        ])],
        1,
    );
    assert_eq!(
        for_ai(&result, "京都")["context"],
        format!("京都から{}@朝@夕", "　".repeat(6))
    );
}

#[test]
fn candidate_fields_match_two_independent_whole_text_extractions() {
    let prose = "東京から、京都へ。\n\n「大阪！？\t神戸た\u{3099}」🌸　奈良。";
    let actual = candidates(
        &[
            json!([
                {"type":"mention","attrs":{"kind":"codex","label":"札幌"}},
                {"type":"text","text":"は晴れ。"},
                {"type":"text","text":prose}
            ]),
            json!([{"type":"text","text":prose}]),
        ],
        1,
    );
    let plain = |prefix: &str| {
        candidates(
            &[
                json!([{"type":"text","text":format!("{prefix}は晴れ。{prose}")}]),
                json!([{"type":"text","text":prose}]),
            ],
            1,
        )
    };
    let mut expected = plain("@札幌");
    let ai = plain("　");
    assert!(!ai.is_empty());
    for candidate in &mut expected {
        candidate.for_ai = ai
            .iter()
            .find(|c| c.surface == candidate.surface)
            .and_then(|c| c.for_ai.clone());
    }
    assert_eq!(
        serde_json::to_value(actual).unwrap(),
        serde_json::to_value(expected).unwrap()
    );
}

#[test]
fn ai_matches_display_for_plain_prose() {
    let result = candidates(&[json!([{"type":"text","text":"京都は晴れ。"}])], 1);
    let c = &result[0];
    assert_eq!(
        for_ai(&result, "京都"),
        json!({"surface":c.surface,"lemma":c.lemma,"count":c.count,"context":c.context})
    );
}
