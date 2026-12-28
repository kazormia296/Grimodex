use super::{chronicle, codex, foreshadow, project, scene, snippets};
use crate::db::tests::make_simple_db;
use crate::server::{
    GrimodexServer, INVALID_POLICY_WRITE_DENIAL, PROJECT_UNAVAILABLE_WRITE_DENIAL,
};
use rmcp::model::CallToolResult;
use rmcp::ErrorData;

pub(crate) const WRITE_TOOL_PAYLOADS: &[(&str, &str)] = &[
    ("create_snippet", r#"{"request_id":"r1","title":"Note"}"#),
    ("create_foreshadow", r#"{"request_id":"r2","title":"Clue"}"#),
    (
        "update_foreshadow",
        r#"{"request_id":"r3","id":"f1","base_version":0}"#,
    ),
    (
        "propose_scene_body",
        r#"{"scene_id":"s1","text":"Prose"}"#,
    ),
    (
        "create_codex_entry",
        r#"{"request_id":"r4","type_slug":"character","name":"Alice"}"#,
    ),
    (
        "update_codex_entry",
        r#"{"request_id":"r5","entry_id":"e1","base_version":0}"#,
    ),
    (
        "create_event",
        r#"{"request_id":"r6","title":"Event","start_time":1,"precision":"exact"}"#,
    ),
    (
        "update_event",
        r#"{"request_id":"r7","event_id":"event-1","base_version":0}"#,
    ),
    (
        "delete_event",
        r#"{"request_id":"r8","event_id":"event-1","base_version":0}"#,
    ),
    (
        "stamp_scene_event",
        r#"{"request_id":"r9","scene_id":"s1","event_id":"event-1"}"#,
    ),
    (
        "unstamp_scene_event",
        r#"{"request_id":"r10","scene_id":"s1","event_id":"event-1"}"#,
    ),
    (
        "set_event_participants",
        r#"{"request_id":"r11","event_id":"event-1","base_version":0,"codex_entry_ids":[]}"#,
    ),
    (
        "add_event_relation",
        r#"{"request_id":"r12","cause_event_id":"event-1","effect_event_id":"event-2"}"#,
    ),
    (
        "remove_event_relation",
        r#"{"request_id":"r13","cause_event_id":"event-1","effect_event_id":"event-2"}"#,
    ),
];

fn make_server(raw: Option<&str>, project_exists: bool, project_id: &str) -> GrimodexServer {
    let conn = make_simple_db();
    if project_exists {
        conn.execute(
            "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
            [raw],
        )
        .unwrap();
    }
    GrimodexServer::new(
        conn,
        project_id.to_string(),
        false,
        false,
        "policy-gate-test".to_string(),
        grimodex_core::policy::ParsedAiPolicy::invalid().toggles,
    )
}

fn assert_denied(name: &str, result: Result<CallToolResult, ErrorData>, expected: &str) {
    let error = match result {
        Err(error) => error,
        Ok(_) => panic!("{name} unexpectedly accepted a write"),
    };
    let detail = format!("{error:?}");
    assert!(detail.contains(expected), "{name}: {detail}");
}

async fn assert_all_write_tools_denied(server: &GrimodexServer, expected: &str) {
    for &(name, payload) in WRITE_TOOL_PAYLOADS {
        let result = match name {
            "create_snippet" => {
                snippets::create_snippet(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "create_foreshadow" => {
                foreshadow::create_foreshadow(
                    server,
                    serde_json::from_str(payload).expect("payload"),
                )
                .await
            }
            "update_foreshadow" => {
                foreshadow::update_foreshadow(
                    server,
                    serde_json::from_str(payload).expect("payload"),
                )
                .await
            }
            "propose_scene_body" => {
                scene::propose_scene_body(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "create_codex_entry" => {
                codex::create_codex_entry(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "update_codex_entry" => {
                codex::update_codex_entry(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "create_event" => {
                chronicle::create_event(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "update_event" => {
                chronicle::update_event(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "delete_event" => {
                chronicle::delete_event(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "stamp_scene_event" => {
                chronicle::stamp_scene_event(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "unstamp_scene_event" => {
                chronicle::unstamp_scene_event(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "set_event_participants" => {
                chronicle::set_event_participants(
                    server,
                    serde_json::from_str(payload).expect("payload"),
                )
                .await
            }
            "add_event_relation" => {
                chronicle::add_event_relation(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            "remove_event_relation" => {
                chronicle::remove_event_relation(server, serde_json::from_str(payload).expect("payload"))
                    .await
            }
            _ => panic!("missing policy gate handler for {name}"),
        };
        assert_denied(name, result, expected);
    }
}

#[tokio::test]
async fn every_write_tool_denies_invalid_empty_and_missing_project_policy() {
    for (raw, project_exists, expected) in [
        (
            Some(
                r#"{"preset":"unknown","toggles":{"chat":true,"bodyWrite":true,"analysis":true}}"#,
            ),
            true,
            INVALID_POLICY_WRITE_DENIAL,
        ),
        (Some(""), true, INVALID_POLICY_WRITE_DENIAL),
        (None, false, PROJECT_UNAVAILABLE_WRITE_DENIAL),
    ] {
        assert_all_write_tools_denied(&make_server(raw, project_exists, "p1"), expected).await;
    }
}

#[test]
fn read_policy_gate_denies_off_and_allows_on_projects() {
    let off = make_server(
        Some(r#"{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}"#),
        true,
        "p1",
    );
    assert_denied(
        "read policy",
        off.ensure_read_policy("p1").map(|_| CallToolResult::success(vec![])),
        crate::server::AI_POLICY_OFF_DENIAL,
    );

    let on = make_server(
        Some(r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true}}"#),
        true,
        "p1",
    );
    assert!(on.ensure_read_policy("p1").is_ok());
}

#[tokio::test]
async fn read_tools_remain_available_for_invalid_or_unavailable_projects() {
    for server in [
        make_server(Some(""), true, "p1"),
        make_server(None, false, "p1"),
    ] {
        project::list_projects(&server)
            .await
            .expect("project listing is not policy-gated");
    }
}
