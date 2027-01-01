use super::*;
use crate::db;
use std::path::PathBuf;

fn tree_fixture() -> (PathBuf, PathBuf) {
    let (root, path) = test_database();
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         INSERT INTO tree_nodes (id, project_id, parent_id, node_type, title, context_mode, sort_order) VALUES
           ('folder', 'p1', NULL, 'folder', 'Chapter', 'other', 'a0'),
           ('h', 'p1', 'folder', 'note', 'Note private-title-h', 'hidden', 'a1'),
           ('u', 'p1', 'h', 'note', 'Note private-title-u', 'future', 'a2'),
           ('child', 'p1', 'u', 'scene', 'Scene', 'hidden', 'a3'),
           ('a', 'p1', NULL, 'note', 'Note A', 'always', 'a4'),
           ('m', 'p1', NULL, 'note', 'Note M', 'mentioned', 'a5'),
           ('s', 'p1', NULL, 'note', 'Note S', 'suppress', 'a6'),
           ('n', 'p1', NULL, 'note', 'Note N', NULL, 'a7');
         UPDATE tree_nodes SET synopsis = 'private-summary', intent = 'private-intent',
           content = 'private-body', aliases = '[\"private-alias\"]' WHERE id IN ('h', 'u');
         UPDATE tree_nodes SET content = 'visible body', synopsis = 'visible summary'
           WHERE id NOT IN ('h', 'u');",
    )
    .unwrap();
    (root, path)
}

fn visible_json(outcome: &CallOutcome) -> Value {
    let text = response_text(outcome);
    assert!(!text.contains("private-"), "{text}");
    serde_json::from_str(&text).unwrap()
}

fn ids(rows: &Value) -> Vec<&str> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect()
}

#[test]
fn tree_reads_apply_note_modes_to_content_and_flat_lists() {
    let (root, path) = tree_fixture();
    let conn = Connection::open(path).unwrap();
    for id in ["h", "u", "missing"] {
        let err = db::get_scene_content(&conn, "p1", id).unwrap_err();
        assert!(matches!(
            err.downcast_ref::<rusqlite::Error>(),
            Some(rusqlite::Error::QueryReturnedNoRows)
        ));
    }
    let nodes = db::list_tree_nodes(&conn, "p1", &db::TreeFilter::default()).unwrap();
    assert_eq!(
        nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
        ["folder", "child", "a", "m", "s", "n"]
    );
    drop(conn);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn tree_reads_resolve_visible_nodes_and_promote_children_in_reading_order() {
    let (root, path) = tree_fixture();
    let calls = call_tool_requests(
        fixture_server(&path, true).with_profile_paths(Some(profile_paths(&root, "open"))),
        [
            req("read_scene", json!({"scene_id":"h"})),
            req("read_scene", json!({"scene_id":"u"})),
            req("read_scene", json!({"scene_id":"missing"})),
            req("get_writing_context", json!({"scene_id":"h"})),
            req("get_writing_context", json!({"scene_id":"u"})),
            req("get_writing_context", json!({"scene_id":"missing"})),
            req("read_scene", json!({"title":"Note"})),
            req(
                "read_scenes_batch",
                json!({"scene_ids":["h","a","m","u","s","n","child","folder"]}),
            ),
            req("read_scenes_batch", json!({})),
            req("list_tree", json!({})),
            req("list_tree", json!({"node_type":"note"})),
            req("get_writing_context", json!({"scene_id":"child"})),
            req(
                "search_project",
                json!({"scope":"scenes","query":"private"}),
            ),
            req("search_project", json!({"scope":"scenes","query":"pr"})),
            req("get_chapter_summaries", json!({})),
            req("get_scene_timeline_neighbors", json!({"sceneId":"child"})),
        ],
    )
    .await;
    std::fs::remove_dir_all(root).unwrap();
    for group in calls[..6].as_chunks::<3>().0 {
        assert_same_error(&group[0].1, &group[2].1);
        assert_same_error(&group[1].1, &group[2].1);
    }
    let rows: Vec<_> = calls[6..].iter().map(|(_, r)| visible_json(r)).collect();
    assert_eq!(ids(&rows[0]), ["a", "m", "s", "n"]);
    assert_eq!(ids(&rows[1]), ["a", "m", "s", "n", "child", "folder"]);
    for row in rows[1].as_array().unwrap() {
        assert_eq!(row["content"], "visible body");
        assert_eq!(row["synopsis"], "visible summary");
    }
    assert_eq!(ids(&rows[2]), ["child"]);
    assert_eq!(ids(&rows[3]), ["folder", "a", "m", "s", "n"]);
    assert_eq!(ids(&rows[3][0]["children"]), ["child"]);
    assert_eq!(ids(&rows[4]), ["a", "m", "s", "n"]);
    assert_eq!(rows[5]["chapterOutlines"][0]["title"], "Chapter");
    assert_eq!(rows[6], json!([]));
    assert_eq!(rows[7], json!([]));
}

#[tokio::test]
async fn tree_reads_keep_sessions_and_count_only_visible_node_references() {
    let (root, path) = tree_fixture();
    Connection::open(&path).unwrap().execute_batch(
        "INSERT INTO chat_sessions (id, project_id, node_id, title)
           SELECT id, project_id, id, 'Stored title' FROM tree_nodes WHERE id IN ('h','u','s');
         INSERT INTO chat_messages (id, session_id, role, content) VALUES ('msg','h','user','Stored text');
         INSERT INTO authorship_spans (id, node_id, from_pos, to_pos, source)
           SELECT id, id, 0, 7, 'human' FROM tree_nodes WHERE id IN ('h','u','s');
         INSERT INTO foreshadows (id, project_id, title, payoff_scene_id, created_at, updated_at)
           VALUES ('f','p1','Plot','h',1,1);
         INSERT INTO foreshadow_setups
           (id, foreshadow_id, scene_id, from_pos, to_pos, kind, attribution, semantic_key, created_at, updated_at)
           SELECT id, 'f', id, 0, 1, 'designated_existing', 'human', id, 1, 1
           FROM tree_nodes WHERE id IN ('h','u','s');
         INSERT INTO codex_entries (id, project_id, type, name) VALUES ('c','p1','character','C');
         INSERT INTO events (id, project_id, title, start_time, primary_codex_id, reveal_scene_id)
           VALUES ('e','p1','Event',0,'c','u');
         INSERT INTO scene_events (scene_id, event_id)
           SELECT id, 'e' FROM tree_nodes WHERE id IN ('h','u','child');",
    ).unwrap();
    let calls = call_tool_requests(
        fixture_server(&path, false).with_profile_paths(Some(profile_paths(&root, "open"))),
        [
            req("list_chat_sessions", json!({})),
            req("list_chat_sessions", json!({"node_id":"h"})),
            req("read_chat_history", json!({"session_id":"h"})),
            req("get_attribution_report", json!({})),
            req("get_attribution_report", json!({"scene_id":"h"})),
            req("get_attribution_report", json!({"scene_id":"u"})),
            req("get_attribution_report", json!({"scene_id":"missing"})),
            req("get_foreshadow_detail", json!({"id":"f"})),
            req("list_open_foreshadows", json!({})),
            req("get_event_detail", json!({"event_id":"e"})),
            req("list_events", json!({})),
            req("get_character_timeline", json!({"codex_id":"c"})),
            req("get_chronicle_state", json!({"scene_id":"child"})),
        ],
    )
    .await;
    std::fs::remove_dir_all(root).unwrap();
    let rows: Vec<_> = calls.iter().map(|(_, r)| visible_json(r)).collect();
    assert_eq!(rows[0].as_array().unwrap().len(), 3);
    for session in rows[0].as_array().unwrap() {
        let title = (session["node_id"] == "s").then_some("Note S");
        assert_eq!(session.get("node_title"), Some(&json!(title)));
        // AI に見せない節点（hidden と未知の値）の会話は、題を空にする。
        let expected_title = if session["node_id"] == "s" {
            "Stored title"
        } else {
            ""
        };
        assert_eq!(session["title"], expected_title);
    }
    assert_eq!(ids(&rows[1]), ["h"]);
    assert_eq!(rows[1][0]["node_title"], Value::Null);
    assert_eq!(rows[1][0]["message_count"], 1);
    assert_eq!(rows[2][0]["content"], "Stored text");
    assert_eq!(rows[3]["total_char_count"], 7);
    assert_eq!(rows[3]["by_source"][0]["span_count"], 1);
    assert_eq!(rows[3]["by_scene"].as_array().unwrap().len(), 1);
    assert_eq!(rows[3]["by_scene"][0]["scene_title"], "Note S");
    assert_eq!(rows[4], rows[6]);
    assert_eq!(rows[5], rows[6]);
    assert_eq!(rows[7].get("payoffScene"), Some(&Value::Null));
    assert_eq!(rows[7]["setups"].as_array().unwrap().len(), 1);
    assert_eq!(rows[7]["setups"][0]["sceneTitle"], "Note S");
    assert_eq!(rows[8][0]["setupCount"], 1);
    assert_eq!(
        rows[9]["scenes"],
        json!([{"sceneId":"child","title":"Scene"}])
    );
}

#[tokio::test]
async fn tree_reads_select_foreshadows_by_the_notes_of_their_setups() {
    let (root, path) = tree_fixture();
    Connection::open(&path).unwrap().execute_batch(
        "INSERT INTO foreshadows (id, project_id, title, intent, notes, payoff_scene_id, created_at, updated_at) VALUES
           ('fh','p1','private-plot','private-plan','private-notes','child',1,1),
           ('fn','p1','Plot','Plan','Notes','child',1,1),
           ('f0','p1','Idea','Plan','Notes',NULL,1,1);
         INSERT INTO foreshadow_setups
           (id, foreshadow_id, scene_id, from_pos, to_pos, kind, attribution, semantic_key, created_at, updated_at) VALUES
           ('fh-h','fh','h',0,1,'designated_existing','human','fh-h',1,1),
           ('fh-u','fh','u',0,1,'designated_existing','human','fh-u',1,1),
           ('fn-h','fn','h',0,1,'designated_existing','human','fn-h',1,1),
           ('fn-n','fn','n',0,1,'designated_existing','human','fn-n',1,1);",
    ).unwrap();
    let calls = call_tool_requests(
        fixture_server(&path, true).with_profile_paths(Some(profile_paths(&root, "open"))),
        [
            req("get_foreshadow_detail", json!({"id":"fh"})),
            req("get_foreshadow_detail", json!({"id":"missing"})),
            req("list_open_foreshadows", json!({})),
            req("list_open_foreshadows", json!({"include_settled":true})),
            req("get_writing_context", json!({"scene_id":"child"})),
        ],
    )
    .await;
    std::fs::remove_dir_all(root).unwrap();
    assert_eq!(response_text(&calls[0].1), response_text(&calls[1].1));
    let rows: Vec<_> = calls.iter().map(|(_, r)| visible_json(r)).collect();
    assert_eq!(rows[0], Value::Null);
    for list in &rows[2..4] {
        let mut listed = ids(list);
        listed.sort_unstable();
        assert_eq!(listed, ["f0", "fn"]);
    }
    let scene = rows[4]["sceneForeshadows"].as_array().unwrap();
    assert_eq!(scene.len(), 1);
    assert_eq!(scene[0]["foreshadowId"], "fn");
}

#[tokio::test]
async fn tree_reads_return_only_scenes_as_timeline_neighbors() {
    let (root, path) = tree_fixture();
    Connection::open(&path)
        .unwrap()
        .execute_batch(
            "INSERT INTO tree_nodes (id, project_id, parent_id, node_type, title, context_mode, sort_order) VALUES
               ('before', 'p1', NULL, 'scene', 'Before', NULL, 'b0'),
               ('after', 'p1', NULL, 'scene', 'After', NULL, 'b1');
             UPDATE tree_nodes SET story_time_order = CASE id
                 WHEN 'before' THEN 'a1' WHEN 'h' THEN 'a2' WHEN 'child' THEN 'a4'
                 WHEN 'u' THEN 'a5' WHEN 'a' THEN 'a6' WHEN 'after' THEN 'a7' END
               WHERE id IN ('before', 'h', 'child', 'u', 'a', 'after');",
        )
        .unwrap();
    let calls = call_tool_requests(
        fixture_server(&path, true).with_profile_paths(Some(profile_paths(&root, "open"))),
        [
            req("get_scene_timeline_neighbors", json!({"sceneId":"child"})),
            req("get_writing_context", json!({"scene_id":"child"})),
        ],
    )
    .await;
    std::fs::remove_dir_all(root).unwrap();
    let rows: Vec<_> = calls.iter().map(|(_, r)| visible_json(r)).collect();
    for neighbors in [&rows[0], &rows[1]["timelineNeighbors"]] {
        assert_eq!(ids(&neighbors["previous"]), ["before"]);
        assert_eq!(ids(&neighbors["next"]), ["after"]);
    }
}
