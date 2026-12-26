mod chronicle_reads;
mod tree_reads;

use super::tool_route_tests::{
    assert_unadmitted_error, call_tool_requests, database_snapshot, fixture_server,
    profile_paths, test_database, write_profile_state, write_tool_arguments, Arguments,
    CallOutcome,
};
use rmcp::model::CallToolResponse;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

const HB_NAME: &str = "HB_LEAKMARKER_K7";
const UB_NAME: &str = "UB_LEAKMARKER_L8";
const UO_NAME: &str = "UO_LEAKMARKER_M9";
const PUB_NAME: &str = "PUB_SOURCE_TOKEN_N4";
const HP_NAME: &str = "HP_PUBLIC_BASE_P5";
const CHILD_NAME: &str = "CHILD_OF_HIDDEN_BASE_Q6";
const HP_SECRET_PHASE: &str = "hp-secret-phase";
const HP_SECRET_LABEL: &str = "HP_SECRET_LABEL_R1";
const HP_SECRET_SUMMARY: &str = "HP_SECRET_SUMMARY_R2";
const HP_SECRET_CONTENT: &str = "HP_SECRET_CONTENT_R3";
const HP_SECRET_ANCHOR: &str = "hp-secret-anchor";
const UO_SECRET_PHASE: &str = "uo-secret-phase";
const UO_SECRET_LABEL: &str = "UO_UNKNOWN_PHASE_LABEL_S4";
const CHAT_TITLE_HB: &str = "CHAT_TITLE_HB_LEAKMARKER_P1";
const CHAT_TITLE_UB: &str = "CHAT_TITLE_UB_LEAKMARKER_P2";
const CHAT_TITLE_UO: &str = "CHAT_TITLE_UO_LEAKMARKER_P3";
const CHAT_NONE_LONG: &str = "CHAT_NONE_BODY_LONG_LEAKMARKER_B1";
const CHAT_NONE_SHORT: &str = "n0";
const CHAT_NONE_EXTRACTED_LONG: &str = "CHAT_NONE_EXTRACTED_BODY_LEAKMARKER_C1";
const CHAT_NONE_EXTRACTED_SHORT: &str = "n1";
const CHAT_PUB_LONG: &str = "CHAT_PUB_BODY_LONG_LEAKMARKER_B2";
const CHAT_PUB_SHORT: &str = "p2";
const CHAT_PUB_EXTRACTED_LONG: &str = "CHAT_PUB_EXTRACTED_BODY_LEAKMARKER_C2";
const CHAT_PUB_EXTRACTED_SHORT: &str = "p3";
const CHAT_PUB_SOURCE_LONG: &str = "CHAT_PUB_SOURCE_BODY_LEAKMARKER_C3";
const CHAT_PUB_SOURCE_SHORT: &str = "p4";
const CHAT_TOOL_CALL_SECRET: &str = "TOOL_CALL_SECRET_Q7";
const CHAT_HP_LONG: &str = "CHAT_HP_BODY_LONG_LEAKMARKER_B3";
const CHAT_HP_SHORT: &str = "h3";
const CHAT_HB_LONG: &str = "CHAT_HB_BODY_LONG_LEAKMARKER_B4";
const CHAT_HB_SHORT: &str = "b4";
const CHAT_UB_LONG: &str = "CHAT_UB_BODY_LONG_LEAKMARKER_B5";
const CHAT_UB_SHORT: &str = "u5";
const CHAT_UO_LONG: &str = "CHAT_UO_BODY_LONG_LEAKMARKER_B6";
const CHAT_UO_SHORT: &str = "o6";

fn router_fixture() -> (std::path::PathBuf, std::path::PathBuf) {
    let (root, db_path) = test_database();
    let conn = Connection::open(&db_path).expect("open migrated test database");
    conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA ignore_check_constraints = ON;")
        .expect("allow malformed visibility values for fixture rows");

    for (id, name, mode, summary, parent) in [
        ("pub", PUB_NAME, "always", "visible source", None),
        (
            "hb",
            HB_NAME,
            "hidden",
            "hidden base",
            None,
        ),
        ("ub", UB_NAME, "bogus", "unknown base", None),
        ("uo", UO_NAME, "always", "unknown phase override", None),
        ("hp", HP_NAME, "always", "public base with hidden phase", None),
        ("child", CHILD_NAME, "always", "child", Some("hb")),
    ] {
        let summary = if id == "hb" {
            format!("{summary} mentions {PUB_NAME}")
        } else {
            summary.to_string()
        };
        conn.execute(
            "INSERT INTO codex_entries
             (id, project_id, type, name, summary, context_mode, parent_id)
             VALUES (?1, 'p1', 'character', ?2, ?3, ?4, ?5)",
            params![id, name, summary, mode, parent],
        )
        .expect("seed Codex entry");
    }
    conn.execute_batch(
        "INSERT INTO codex_tags (id, project_id, name, type_filter) VALUES
             ('tag-shared', 'p1', 'shared', NULL),
             ('tag-hidden-only', 'p1', 'hidden-only', NULL);
         INSERT INTO codex_entry_tags (entry_id, tag_id)
             SELECT id, 'tag-shared' FROM codex_entries;
         INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES
             ('hb', 'tag-hidden-only'),
             ('ub', 'tag-hidden-only'),
             ('uo', 'tag-hidden-only');",
    )
    .expect("seed Codex tags");
    conn.execute_batch(
        "INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES
             ('hp-secret-anchor', 'p1', 'scene', 'Secret phase anchor'),
             ('hp-public-anchor', 'p1', 'scene', 'Public phase anchor');",
    )
    .expect("seed phase anchors");
    conn.execute(
        "INSERT INTO codex_entry_phases
         (id, entry_id, anchor_node_id, label, summary_override, content_override,
          context_mode_override)
         VALUES (?1, 'uo', 'hp-secret-anchor', ?2, 'unknown summary',
                 'unknown content', 'bogus')",
        params![UO_SECRET_PHASE, UO_SECRET_LABEL],
    )
    .expect("seed unknown override phase");
    conn.execute(
        "INSERT INTO codex_entry_phases
         (id, entry_id, anchor_node_id, label, summary_override, content_override,
          context_mode_override)
         VALUES (?1, 'hp', 'hp-secret-anchor', ?2, ?3, ?4, 'hidden')",
        params![HP_SECRET_PHASE, HP_SECRET_LABEL, HP_SECRET_SUMMARY, HP_SECRET_CONTENT],
    )
    .expect("seed hidden phase");
    conn.execute(
        "INSERT INTO codex_entry_phases
         (id, entry_id, anchor_node_id, label, summary_override, content_override,
          context_mode_override)
         VALUES ('hp-public-phase', 'hp', 'hp-public-anchor', 'HP_PUBLIC_LABEL_T5',
                 'HP_PUBLIC_SUMMARY_U6', 'HP_PUBLIC_CONTENT_V7', 'always')",
        [],
    )
    .expect("seed public phase");
    conn.execute_batch("PRAGMA ignore_check_constraints = OFF;")
        .expect("restore visibility CHECK constraints");
    for (
        session_id,
        codex_anchor_id,
        title,
        long_marker,
        short_marker,
        user_metadata,
        assistant_metadata,
    ) in [
        (
            "s-none",
            None,
            "Unanchored conversation",
            CHAT_NONE_LONG,
            CHAT_NONE_SHORT,
            None,
            Some(r#"{"extractedCodex":[{"id":"hb"}]}"#),
        ),
        (
            "s-pub",
            Some("pub"),
            "Public conversation",
            CHAT_PUB_LONG,
            CHAT_PUB_SHORT,
            None,
            Some(r#"{"extractedCodex":["pub","gone"]}"#),
        ),
        (
            "s-hp",
            Some("hp"),
            "Hidden phase base conversation",
            CHAT_HP_LONG,
            CHAT_HP_SHORT,
            Some("malformed metadata"),
            Some(r#"{"extractedCodex":["hp"]}"#),
        ),
        (
            "s-hb",
            Some("hb"),
            CHAT_TITLE_HB,
            CHAT_HB_LONG,
            CHAT_HB_SHORT,
            None,
            Some(r#"{"extractedCodex":["hb"]}"#),
        ),
        (
            "s-ub",
            Some("ub"),
            CHAT_TITLE_UB,
            CHAT_UB_LONG,
            CHAT_UB_SHORT,
            None,
            Some(r#"{"extractedCodex":["ub"]}"#),
        ),
        (
            "s-uo",
            Some("uo"),
            CHAT_TITLE_UO,
            CHAT_UO_LONG,
            CHAT_UO_SHORT,
            None,
            Some(r#"{"extractedCodex":["uo"]}"#),
        ),
    ] {
        conn.execute(
            "INSERT INTO chat_sessions (id, project_id, node_id, codex_anchor_id, title)
             VALUES (?1, 'p1', 'hp-public-anchor', ?2, ?3)",
            params![session_id, codex_anchor_id, title],
        )
        .expect("seed chat session");
        for (order, role) in ["user", "assistant"].into_iter().enumerate() {
            if session_id == "s-pub" {
                continue;
            }
            let hidden_unanchored_extract = session_id == "s-none" && role == "assistant";
            let metadata = if role == "user" {
                user_metadata
            } else {
                assistant_metadata
            };
            let content = if hidden_unanchored_extract {
                format!("{title} {CHAT_NONE_EXTRACTED_LONG} {CHAT_NONE_EXTRACTED_SHORT} {role}")
            } else {
                format!("{title} {long_marker} {short_marker} {role}")
            };
            conn.execute(
                "INSERT INTO chat_messages (id, session_id, role, content, metadata, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    if hidden_unanchored_extract {
                        format!("msg-{session_id}-hidden-extract")
                    } else {
                        format!("msg-{session_id}-{role}")
                    },
                    session_id,
                    role,
                    content,
                    metadata,
                    format!("2026-12-01T00:00:{order:02}Z")
                ],
            )
            .expect("seed chat message");
        }
        if matches!(session_id, "s-hb" | "s-ub" | "s-uo") {
            conn.execute(
                "INSERT INTO chat_messages (id, session_id, role, content, metadata, created_at)
                 VALUES (?1, ?2, 'assistant', 'broken metadata marker', '{broken',
                         '2026-12-01T00:00:02Z')",
                params![format!("msg-{session_id}-broken"), session_id],
            )
            .expect("seed broken hidden chat metadata");
        }
    }
    for (order, id, role, content, metadata) in [
        (
            0,
            "msg-s-pub-user",
            "user",
            format!("Public conversation {CHAT_PUB_LONG} {CHAT_PUB_SHORT} user"),
            Some(format!(
                r#"{{"tool_calls":[{{"name":"update_codex_entry","params":{{"entry_id":"hb"}},"resultSummary":"Updated codex entry '{HB_NAME}' {CHAT_TOOL_CALL_SECRET}"}}],"insertedToEditor":false}}"#
            )),
        ),
        (
            1,
            "msg-s-pub-visible",
            "assistant",
            format!("Public conversation {CHAT_PUB_LONG} {CHAT_PUB_SHORT} assistant"),
            Some(r#"{"extractedCodex":["pub","gone"]}"#.to_string()),
        ),
        (
            2,
            "msg-s-pub-hidden-extract",
            "assistant",
            format!("Public conversation {CHAT_PUB_EXTRACTED_LONG} {CHAT_PUB_EXTRACTED_SHORT} assistant"),
            Some(r#"{"extractedCodex":["hb","pub"]}"#.to_string()),
        ),
        (
            3,
            "msg-s-pub-hidden-source",
            "user",
            format!("Public conversation {CHAT_PUB_SOURCE_LONG} {CHAT_PUB_SOURCE_SHORT} user"),
            None,
        ),
    ] {
        conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, metadata, created_at)
             VALUES (?1, 's-pub', ?2, ?3, ?4, ?5)",
            params![
                id,
                role,
                content,
                metadata,
                format!("2026-12-01T00:00:{order:02}Z")
            ],
        )
        .expect("seed public chat message");
    }
    conn.execute(
        "UPDATE codex_entries SET source_chat_message_id = 'msg-s-pub-hidden-source' WHERE id = 'hb'",
        [],
    )
    .expect("seed hidden Codex source message");
    conn.execute(
        "INSERT INTO events (id, project_id, title, start_time, precision, kind, version)
         VALUES ('event-1', 'p1', 'Existing event', 0, 'exact', 'generic', 0)",
        [],
    )
    .expect("seed event for routed writes");
    drop(conn);
    (root, db_path)
}

fn req(name: &str, value: Value) -> (String, Arguments) {
    (
        name.to_string(),
        value
            .as_object()
            .expect("tool arguments are an object")
            .clone(),
    )
}

fn response_text(outcome: &CallOutcome) -> String {
    let response = outcome.as_ref().expect("tool call succeeds");
    let CallToolResponse::Complete(result) = response else {
        panic!("tool call returns a complete result");
    };
    assert_ne!(result.is_error, Some(true), "tool result is not an error");
    result
        .content
        .iter()
        .map(|block| block.as_text().expect("tool result is text").text.as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn response_json(outcome: &CallOutcome) -> Value {
    serde_json::from_str(&response_text(outcome)).expect("tool result is JSON")
}

fn assert_same_error(hidden: &CallOutcome, missing: &CallOutcome) {
    let hidden = hidden.as_ref().expect_err("hidden id is refused");
    let missing = missing.as_ref().expect_err("missing id is refused");
    assert_eq!(hidden.code, missing.code);
    assert_eq!(hidden.message, missing.message);
}

fn read_requests() -> Vec<(String, Arguments)> {
    vec![
        req("get_codex_entry", json!({"entry_id":"hb"})),
        req("get_codex_entry", json!({"entry_id":"ub"})),
        req("get_codex_entry", json!({"entry_id":"missing-codex"})),
        req("get_codex_entry", json!({"entry_id":"uo"})),
        req("get_codex_entry", json!({"entry_id":"hp"})),
        req("get_codex_entry", json!({"entry_id":"child"})),
        req("list_codex_entries", json!({})),
        req(
            "search_project",
            json!({"query":"LEAKMARKER","scope":"codex","limit":50}),
        ),
        req("find_related_entries", json!({"id":"pub"})),
        req("get_project_stats", json!({})),
        req("list_codex_tags", json!({})),
    ]
}

fn codex_update_requests() -> Vec<(String, Arguments)> {
    [("hb", "update-hb"), ("ub", "update-ub"), ("missing-codex", "update-missing")]
        .into_iter()
        .map(|(entry_id, request_id)| {
            let mut arguments = write_tool_arguments("update_codex_entry");
            arguments.insert("entry_id".to_string(), json!(entry_id));
            arguments.insert("request_id".to_string(), json!(request_id));
            arguments.insert("name".to_string(), json!("SHOULD_NOT_CHANGE"));
            ("update_codex_entry".to_string(), arguments)
        })
        .collect()
}

fn write_arguments(name: &str, request_id: &str) -> Arguments {
    let mut arguments = write_tool_arguments(name);
    arguments.insert("request_id".to_string(), json!(request_id));
    arguments
}

fn event_ref_arguments(
    tool_name: &str,
    request_id: &str,
    field: &str,
    entry_id: &str,
) -> Arguments {
    let mut arguments = write_arguments(tool_name, request_id);
    arguments.insert(
        field.to_string(),
        if field == "participant_codex_ids" || field == "codex_entry_ids" {
            json!([entry_id])
        } else {
            json!(entry_id)
        },
    );
    arguments
}

fn event_invalid_requests() -> Vec<(String, Arguments)> {
    let mut requests = Vec::new();
    for field in [
        "primary_codex_id",
        "location_codex_id",
        "participant_codex_ids",
    ] {
        for (entry_id, suffix) in [("missing-codex", "missing"), ("hb", "hidden")] {
            requests.push((
                "create_event".to_string(),
                event_ref_arguments(
                    "create_event",
                    &format!("create-{field}-{suffix}"),
                    field,
                    entry_id,
                ),
            ));
        }
    }
    for field in ["primary_codex_id", "location_codex_id"] {
        for (entry_id, suffix) in [("missing-codex", "missing"), ("hb", "hidden")] {
            let mut arguments = event_ref_arguments(
                "update_event",
                &format!("update-{field}-{suffix}"),
                field,
                entry_id,
            );
            arguments.insert("event_id".to_string(), json!("event-1"));
            requests.push(("update_event".to_string(), arguments));
        }
    }
    for entry_id in ["hb", "ub", "uo"] {
        for (reference, suffix) in [("missing-codex", "missing"), (entry_id, "hidden")] {
            let mut arguments = event_ref_arguments(
                "set_event_participants",
                &format!("participants-{entry_id}-{suffix}"),
                "codex_entry_ids",
                reference,
            );
            arguments.insert("event_id".to_string(), json!("event-1"));
            requests.push(("set_event_participants".to_string(), arguments));
        }
    }
    requests
}

fn no_leaks(text: &str) {
    for marker in [
        "\"hb\"",
        "\"ub\"",
        "\"uo\"",
        HB_NAME,
        UB_NAME,
        UO_NAME,
        HP_SECRET_PHASE,
        HP_SECRET_LABEL,
        HP_SECRET_SUMMARY,
        HP_SECRET_CONTENT,
        HP_SECRET_ANCHOR,
        UO_SECRET_PHASE,
        UO_SECRET_LABEL,
        "s-hb",
        "s-ub",
        "s-uo",
        CHAT_NONE_EXTRACTED_LONG,
        CHAT_NONE_EXTRACTED_SHORT,
        CHAT_PUB_EXTRACTED_LONG,
        CHAT_PUB_EXTRACTED_SHORT,
        CHAT_PUB_SOURCE_LONG,
        CHAT_PUB_SOURCE_SHORT,
        CHAT_TOOL_CALL_SECRET,
        CHAT_TITLE_HB,
        CHAT_TITLE_UB,
        CHAT_TITLE_UO,
        CHAT_HB_LONG,
        CHAT_HB_SHORT,
        CHAT_UB_LONG,
        CHAT_UB_SHORT,
        CHAT_UO_LONG,
        CHAT_UO_SHORT,
    ] {
        assert!(!text.contains(marker), "hidden marker {marker} leaked: {text}");
    }
}

#[tokio::test]
async fn router_chat_reads_exclude_hidden_sources_and_strip_internal_tool_calls() {
    let (root, db_path) = router_fixture();
    let paths = profile_paths(&root, "open");
    let mut requests = vec![
        req("list_chat_sessions", json!({})),
        req("list_chat_sessions", json!({"node_id":"hp-public-anchor"})),
    ];
    let hidden_start = requests.len();
    for session_id in ["s-hb", "s-ub", "s-uo"] {
        for anchors_only in [false, true] {
            requests.push(req(
                "read_chat_history",
                json!({"session_id":session_id,"anchors_only":anchors_only}),
            ));
        }
    }
    let missing_start = requests.len();
    for anchors_only in [false, true] {
        requests.push(req(
            "read_chat_history",
            json!({"session_id":"missing-session","anchors_only":anchors_only}),
        ));
    }
    let visible_start = requests.len();
    for session_id in ["s-pub", "s-none"] {
        for anchors_only in [false, true] {
            requests.push(req(
                "read_chat_history",
                json!({"session_id":session_id,"anchors_only":anchors_only}),
            ));
        }
    }
    requests.push(req(
        "read_chat_history",
        json!({"session_id":"s-hp","anchors_only":false}),
    ));
    let outcomes = call_tool_requests(
        fixture_server(&db_path, false).with_profile_paths(Some(paths)),
        requests,
    )
    .await;

    let expected: BTreeSet<String> = ["s-none", "s-pub", "s-hp"]
        .into_iter()
        .map(str::to_string)
        .collect();
    for outcome in [&outcomes[0].1, &outcomes[1].1] {
        let sessions = response_json(outcome);
        let ids: BTreeSet<String> = sessions
            .as_array()
            .expect("chat session list")
            .iter()
            .map(|session| session["id"].as_str().expect("session id").to_string())
            .collect();
        assert_eq!(ids, expected);
        for (session_id, message_count) in [("s-pub", 2), ("s-none", 1)] {
            let session = sessions
                .as_array()
                .unwrap()
                .iter()
                .find(|session| session["id"] == session_id)
                .expect("visible chat session");
            assert_eq!(session["message_count"], message_count);
        }
    }
    for (index, session_id) in ["s-hb", "s-ub", "s-uo"].into_iter().enumerate() {
        for anchors_offset in 0..2 {
            assert_eq!(
                response_json(&outcomes[hidden_start + index * 2 + anchors_offset].1),
                response_json(&outcomes[missing_start + anchors_offset].1),
                "{session_id} matches a missing session for anchors_only={}",
                anchors_offset == 1
            );
        }
    }

    for offset in [0, 1] {
        let pub_history = response_json(&outcomes[visible_start + offset].1);
        assert_eq!(pub_history.as_array().unwrap().len(), 2);
        assert_eq!(pub_history[0]["id"], "msg-s-pub-user");
        assert_eq!(pub_history[1]["id"], "msg-s-pub-visible");
        let pub_tool_metadata: Value = serde_json::from_str(
            pub_history[0]["metadata"]
                .as_str()
                .expect("tool-call metadata string"),
        )
        .expect("tool-call metadata JSON");
        assert_eq!(pub_tool_metadata["insertedToEditor"], false);
        assert!(pub_tool_metadata.get("tool_calls").is_none());
        assert_eq!(
            pub_history[1]["metadata"],
            r#"{"extractedCodex":["pub","gone"]}"#
        );
        assert!(!response_text(&outcomes[visible_start + offset].1).contains("tool_calls"));
    }

    for offset in [2, 3] {
        let none_history = response_json(&outcomes[visible_start + offset].1);
        assert_eq!(none_history.as_array().unwrap().len(), 1);
        assert_eq!(none_history[0]["id"], "msg-s-none-user");
        assert!(none_history[0]["content"].as_str().unwrap().contains(CHAT_NONE_LONG));
    }
    let hp_history = response_json(&outcomes[visible_start + 4].1);
    assert_eq!(hp_history.as_array().unwrap().len(), 2);
    assert!(hp_history[0]["metadata"].is_null());
    assert_eq!(hp_history[1]["metadata"], r#"{"extractedCodex":["hp"]}"#);

    for (_, outcome) in &outcomes {
        no_leaks(&response_text(outcome));
    }
    std::fs::remove_dir_all(root).expect("remove test directory");
}

#[tokio::test]
async fn router_chat_hidden_returns_empty_before_reading_messages() {
    let (root, db_path) = router_fixture();
    let paths = profile_paths(&root, "open");
    let conn = Connection::open(&db_path).expect("open test database");
    conn.execute_batch("PRAGMA foreign_keys = OFF; DROP TABLE chat_messages;")
        .expect("remove messages table to prove hidden reads stop before the query");
    drop(conn);

    let outcome = call_tool_requests(
        fixture_server(&db_path, false).with_profile_paths(Some(paths)),
        vec![req(
            "read_chat_history",
            json!({"session_id":"s-hb","anchors_only":true}),
        )],
    )
    .await;
    assert_eq!(response_json(&outcome[0].1), json!([]));
    std::fs::remove_dir_all(root).expect("remove test directory");
}

#[tokio::test]
async fn router_chat_search_hides_hidden_codex_anchors_and_message_sources_in_like_and_fts() {
    let (root, db_path) = router_fixture();
    let paths = profile_paths(&root, "open");
    let conversations = [
        ("Unanchored conversation", CHAT_NONE_LONG, CHAT_NONE_SHORT, true),
        ("Public conversation", CHAT_PUB_LONG, CHAT_PUB_SHORT, true),
        (
            "Public conversation",
            CHAT_PUB_EXTRACTED_LONG,
            CHAT_PUB_EXTRACTED_SHORT,
            false,
        ),
        ("Public conversation", CHAT_PUB_SOURCE_LONG, CHAT_PUB_SOURCE_SHORT, false),
        (
            "Unanchored conversation",
            CHAT_NONE_EXTRACTED_LONG,
            CHAT_NONE_EXTRACTED_SHORT,
            false,
        ),
        ("Hidden phase base conversation", CHAT_HP_LONG, CHAT_HP_SHORT, true),
        (CHAT_TITLE_HB, CHAT_HB_LONG, CHAT_HB_SHORT, false),
        (CHAT_TITLE_UB, CHAT_UB_LONG, CHAT_UB_SHORT, false),
        (CHAT_TITLE_UO, CHAT_UO_LONG, CHAT_UO_SHORT, false),
    ];
    let mut requests = Vec::new();
    for scope in ["chat", "all"] {
        for (_, long_marker, short_marker, _) in conversations {
            for query in [long_marker, short_marker] {
                requests.push(req(
                    "search_project",
                    json!({"query":query,"scope":scope,"limit":50}),
                ));
            }
        }
    }
    let outcomes = call_tool_requests(
        fixture_server(&db_path, false).with_profile_paths(Some(paths)),
        requests,
    )
    .await;

    let mut index = 0;
    for scope in ["chat", "all"] {
        for (title, long_marker, short_marker, visible) in conversations {
            for query in [long_marker, short_marker] {
                let text = response_text(&outcomes[index].1);
                no_leaks(&text);
                let results = response_json(&outcomes[index].1);
                if visible {
                    let rows = results.as_array().expect("search result array");
                    assert!(!rows.is_empty(), "visible {scope} result for {query}");
                    assert!(rows.iter().all(|row| {
                        row["source_type"] == "chat"
                            && row["title"] == title
                            && row["excerpt"].as_str().unwrap().contains(query)
                    }));
                } else {
                    assert_eq!(results, json!([]), "hidden {scope} result for {query}");
                }
                index += 1;
            }
        }
    }
    std::fs::remove_dir_all(root).expect("remove test directory");
}

#[tokio::test]
async fn router_reads_hide_hidden_and_unknown_codex_data() {
    let (root, db_path) = router_fixture();
    let paths = profile_paths(&root, "open");
    let outcomes = call_tool_requests(
        fixture_server(&db_path, false).with_profile_paths(Some(paths)),
        read_requests(),
    )
    .await;

    assert_same_error(&outcomes[0].1, &outcomes[2].1);
    assert_same_error(&outcomes[1].1, &outcomes[2].1);
    let uo = response_json(&outcomes[3].1);
    assert_eq!(uo[0]["id"], "uo");
    assert_eq!(uo[0]["name"], UO_NAME);
    assert_eq!(uo[0]["phases"], json!([]));
    let hp_text = response_text(&outcomes[4].1);
    let hp = response_json(&outcomes[4].1);
    let phases = hp[0]["phases"].as_array().expect("hp phases array");
    assert_eq!(phases.len(), 1);
    assert_eq!(phases[0]["id"], "hp-public-phase");
    assert_eq!(phases[0]["label"], "HP_PUBLIC_LABEL_T5");
    assert_eq!(phases[0]["summary_override"], "HP_PUBLIC_SUMMARY_U6");
    assert_eq!(phases[0]["content_override"], "HP_PUBLIC_CONTENT_V7");
    assert_eq!(phases[0]["anchor_node_id"], "hp-public-anchor");
    for marker in [
        HP_SECRET_PHASE,
        HP_SECRET_LABEL,
        HP_SECRET_SUMMARY,
        HP_SECRET_CONTENT,
        HP_SECRET_ANCHOR,
    ] {
        assert!(!hp_text.contains(marker), "hidden phase marker {marker} leaked");
    }
    let child = response_json(&outcomes[5].1);
    assert!(child[0]["parent_id"].is_null());

    let list = response_json(&outcomes[6].1);
    let ids: BTreeSet<String> = list
        .as_array()
        .expect("codex list array")
        .iter()
        .map(|entry| entry["id"].as_str().expect("Codex id").to_string())
        .collect();
    assert_eq!(ids, BTreeSet::from(["pub".into(), "hp".into(), "child".into()]));
    // Counts and tag usage are numbers, so the marker scan below cannot see a
    // leaked row: they are asserted exactly (visible entries are pub, hp, child).
    let stats = response_json(&outcomes[9].1);
    assert_eq!(stats["codex_entry_count"], 3);
    let counted_by_type: i64 = stats["codex_by_type"]
        .as_array()
        .expect("codex_by_type array")
        .iter()
        .map(|row| row[1].as_i64().expect("type count"))
        .sum();
    assert_eq!(counted_by_type, 3);
    let tag_usage: BTreeMap<String, i64> = response_json(&outcomes[10].1)
        .as_array()
        .expect("tag array")
        .iter()
        .map(|tag| {
            (
                tag["name"].as_str().expect("tag name").to_string(),
                tag["usageCount"].as_i64().expect("tag usage count"),
            )
        })
        .collect();
    assert_eq!(
        tag_usage,
        BTreeMap::from([("shared".to_string(), 3), ("hidden-only".to_string(), 0)])
    );
    for outcome in &outcomes[6..11] {
        no_leaks(&response_text(&outcome.1));
    }
    std::fs::remove_dir_all(root).expect("remove test directory");
}

#[tokio::test]
async fn router_updates_hidden_and_unknown_base_like_missing_ids() {
    let (root, db_path) = router_fixture();
    let before = database_snapshot(&db_path);
    let paths = profile_paths(&root, "open");
    let outcomes = call_tool_requests(
        fixture_server(&db_path, false).with_profile_paths(Some(paths)),
        codex_update_requests(),
    )
    .await;
    assert_same_error(&outcomes[0].1, &outcomes[2].1);
    assert_same_error(&outcomes[1].1, &outcomes[2].1);
    assert_eq!(database_snapshot(&db_path), before, "rejected updates write nothing");
    std::fs::remove_dir_all(root).expect("remove test directory");
}

#[tokio::test]
async fn router_chronicle_writes_hide_unreferenceable_codex_ids() {
    let (root, db_path) = router_fixture();
    let before = database_snapshot(&db_path);
    let paths = profile_paths(&root, "open");
    let outcomes = call_tool_requests(
        fixture_server(&db_path, false).with_profile_paths(Some(paths)),
        event_invalid_requests(),
    )
    .await;
    let (pairs, remainder) = outcomes.as_chunks::<2>();
    assert!(remainder.is_empty(), "reference checks are paired with missing ids");
    for pair in pairs {
        assert_same_error(&pair[1].1, &pair[0].1);
    }
    assert_eq!(database_snapshot(&db_path), before, "rejected event writes write nothing");

    let mut update = write_arguments("update_event", "visible-update");
    update.insert("event_id".to_string(), json!("event-1"));
    update.insert("base_version".to_string(), json!(0));
    update.insert("primary_codex_id".to_string(), json!("pub"));
    update.insert("location_codex_id".to_string(), json!("hp"));
    let mut participants = write_arguments("set_event_participants", "visible-participants");
    participants.insert("event_id".to_string(), json!("event-1"));
    participants.insert("base_version".to_string(), json!(1));
    participants.insert("codex_entry_ids".to_string(), json!(["pub", "hp"]));
    let mut create = write_arguments("create_event", "visible-create");
    create.insert("primary_codex_id".to_string(), json!("pub"));
    create.insert("location_codex_id".to_string(), json!("hp"));
    let successes = call_tool_requests(
        fixture_server(&db_path, false).with_profile_paths(Some(profile_paths(&root, "open"))),
        [
            ("create_event".to_string(), create),
            ("update_event".to_string(), update),
            ("set_event_participants".to_string(), participants),
        ],
    )
    .await;
    for (_, outcome) in &successes {
        response_json(outcome);
    }
    let conn = Connection::open(&db_path).expect("open database after visible writes");
    let event_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))
        .expect("count visible event writes");
    assert_eq!(event_count, 2);
    let references: (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT primary_codex_id, location_codex_id FROM events WHERE id = 'event-1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("read visible event references");
    assert_eq!(references, (Some("pub".into()), Some("hp".into())));
    let participants: BTreeSet<String> = conn
        .prepare("SELECT codex_entry_id FROM event_participants WHERE event_id = 'event-1'")
        .expect("prepare visible participant read")
        .query_map([], |row| row.get(0))
        .expect("query visible participants")
        .collect::<Result<_, _>>()
        .expect("read visible participants");
    assert_eq!(participants, BTreeSet::from(["pub".into(), "hp".into()]));
    std::fs::remove_dir_all(root).expect("remove test directory");
}

#[tokio::test]
async fn restricted_router_denies_the_hidden_fixture_without_database_changes() {
    let (root, db_path) = router_fixture();
    let before = database_snapshot(&db_path);
    let paths = profile_paths(&root, "restricted");
    write_profile_state(&paths, true);
    let requests = read_requests()
        .into_iter()
        .chain(codex_update_requests())
        .chain(event_invalid_requests());
    let outcomes = call_tool_requests(
        fixture_server(&db_path, false).with_profile_paths(Some(paths)),
        requests,
    )
    .await;
    for (name, outcome) in outcomes {
        assert_unadmitted_error(&name, outcome);
    }
    assert_eq!(database_snapshot(&db_path), before, "restricted profile leaves DB unchanged");
    std::fs::remove_dir_all(root).expect("remove test directory");
}
