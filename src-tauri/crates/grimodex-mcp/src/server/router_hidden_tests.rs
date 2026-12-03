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
    ] {
        assert!(!text.contains(marker), "hidden marker {marker} leaked: {text}");
    }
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
