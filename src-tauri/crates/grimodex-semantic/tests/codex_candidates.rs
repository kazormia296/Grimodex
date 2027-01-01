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
