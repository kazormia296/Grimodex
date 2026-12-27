//! 実 binary を stdio で起動し、公開する MCP tool を全部、正しい引数で 1 回ずつ呼ぶ。
//! rmcp の版を上げる時の比較用に、応答の JSON を標準出力へ 1 行ずつ出す（`--nocapture`）。

use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

const ENTRY: &str = "GRIMODEX_MCP_DEV_ENTRY";
const DEADLINE: Duration = Duration::from_secs(30);

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("grimodex-mcp-tools-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("work")).unwrap();
        let db = grimodex_db::Database::new(&dir.join("work/grimodex.db")).unwrap();
        db.migrate().unwrap();
        db.with_conn(|conn| {
            conn.execute("DELETE FROM projects WHERE id = 'default-project'", [])?;
            for (id, title) in [("p1", "Novel"), ("p2", "Other Novel")] {
                conn.execute(
                    "INSERT INTO projects (id, title, ai_policy) VALUES (?1, ?2, ?3)",
                    [id, title, r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#],
                )?;
            }
            conn.execute_batch(
                "INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES ('f1', 'p1', 'folder', 'Chapter');
                 INSERT INTO tree_nodes (id, project_id, parent_id, node_type, title, content, status)
                   VALUES ('s1', 'p1', 'f1', 'scene', 'Scene', 'Body text', 'draft');
                 INSERT INTO chat_sessions (id, project_id, node_id, title) VALUES ('cs1', 'p1', 's1', 'Session');
                 INSERT INTO chat_messages (id, session_id, role, content) VALUES ('cm1', 'cs1', 'user', 'Hello');",
            )?;
            Ok(())
        })
        .unwrap();
        Self(dir)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Client {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<String>,
    next_id: u64,
    mode: &'static str,
    called: BTreeSet<String>,
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Client {
    fn start(fixture: &Fixture, mode: &'static str) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_grimodex-mcp"));
        cmd.arg("--workspace")
            .arg(fixture.0.join("work"))
            .arg("--profile-egress-file")
            .arg(fixture.0.join("profile-egress.json"))
            .arg("--license-file")
            .arg(fixture.0.join("license.json"))
            .args(["--project", "p1", "--all-projects"])
            .env("HOME", &fixture.0)
            .env_remove("RUST_LOG")
            .env_remove(ENTRY)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if mode == "dev-entry" {
            cmd.env(ENTRY, "1");
        }
        let mut child = cmd.spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (sender, lines) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        Self {
            child,
            stdin,
            lines,
            next_id: 0,
            mode,
            called: BTreeSet::new(),
        }
    }

    fn send(&mut self, message: Value) {
        writeln!(self.stdin, "{message}").unwrap();
        self.stdin.flush().unwrap();
    }

    fn request(&mut self, label: &str, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        let line = self
            .lines
            .recv_timeout(DEADLINE)
            .unwrap_or_else(|error| panic!("{label}: no reply: {error}"));
        println!("WIRE\t{}\t{label}\t{line}", self.mode);
        let reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["id"], id, "{label}: {reply}");
        assert!(reply.get("error").is_none(), "{label}: {reply}");
        reply["result"].clone()
    }

    /// 成功した tool の本文を JSON で返す（JSON でない本文は文字列のまま）。
    fn call(&mut self, name: &str, arguments: Value) -> Value {
        self.called.insert(name.to_string());
        let result = self.request(
            name,
            "tools/call",
            json!({"name": name, "arguments": arguments}),
        );
        assert_ne!(result["isError"], true, "{name}: {result}");
        let text = result["content"][0]["text"]
            .as_str()
            .unwrap_or_else(|| panic!("{name}: no text: {result}"));
        serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_string()))
    }
}

fn id_of(value: &Value) -> String {
    value["id"]
        .as_str()
        .unwrap_or_else(|| panic!("no id: {value}"))
        .to_string()
}

fn version_of(value: &Value) -> i64 {
    value["version"]
        .as_i64()
        .unwrap_or_else(|| panic!("no version: {value}"))
}

fn event_version(client: &mut Client, event_id: &str) -> i64 {
    version_of(&client.call("get_event_detail", json!({"event_id": event_id})))
}

fn call_every_tool(mode: &'static str) {
    let fixture = Fixture::new();
    let mut c = Client::start(&fixture, mode);
    c.request(
        "initialize",
        "initialize",
        json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}),
    );
    c.send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}));
    let listed = c.request("tools/list", "tools/list", json!({}));
    let published: BTreeSet<String> = listed["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_string())
        .collect();

    c.call("list_projects", json!({}));
    c.call("select_project", json!({"project_id": "p1"}));
    c.call("get_project", json!({}));
    c.call("get_project_stats", json!({}));
    c.call("list_tree", json!({}));
    c.call("read_scene", json!({"scene_id": "s1"}));
    c.call("read_scenes_batch", json!({"scene_ids": ["s1"]}));
    c.call("get_chapter_summaries", json!({}));
    c.call("get_writing_context", json!({"scene_id": "s1"}));
    c.call("get_scene_timeline_neighbors", json!({"sceneId": "s1"}));
    c.call("search_project", json!({"query": "Body", "limit": 5}));
    c.call("get_attribution_report", json!({}));
    c.call("list_chat_sessions", json!({"node_id": "s1"}));
    c.call(
        "read_chat_history",
        json!({"session_id": "cs1", "limit": 5}),
    );
    c.call(
        "propose_scene_body",
        json!({"scene_id": "s1", "text": "Proposed prose"}),
    );

    c.call(
        "create_snippet",
        json!({"request_id": "r1", "title": "Note", "content": "Memo", "scene_id": "s1"}),
    );
    c.call("list_snippets", json!({"limit": 5}));

    let entry = id_of(&c.call(
        "create_codex_entry",
        json!({"request_id": "r2", "type_slug": "character", "name": "Alice", "aliases": ["A"], "tags": ["hero"]}),
    ));
    let detail = c.call("get_codex_entry", json!({"entry_id": entry}));
    let version = version_of(&detail[0]);
    c.call(
        "update_codex_entry",
        json!({"request_id": "r3", "entry_id": entry, "base_version": version, "summary": "Lead"}),
    );
    c.call("list_codex_entries", json!({"type_slug": "character"}));
    c.call("list_codex_tags", json!({"type": "character"}));
    c.call("search_codex_by_tags", json!({"tags": ["hero"]}));
    c.call(
        "find_related_entries",
        json!({"id": entry, "type": "character"}),
    );

    let foreshadow = id_of(&c.call(
        "create_foreshadow",
        json!({"request_id": "r4", "title": "Clue"}),
    ));
    let detail = c.call("get_foreshadow_detail", json!({"id": foreshadow}));
    let version = version_of(&detail);
    c.call(
        "update_foreshadow",
        json!({"request_id": "r5", "id": foreshadow, "base_version": version, "notes": "Later"}),
    );
    c.call("list_open_foreshadows", json!({"include_settled": true}));

    let cause = id_of(&c.call(
        "create_event",
        json!({"request_id": "r6", "title": "Cause", "start_time": 1, "precision": "exact"}),
    ));
    let effect = id_of(&c.call(
        "create_event",
        json!({"request_id": "r7", "title": "Effect", "start_time": 2, "precision": "exact"}),
    ));
    let version = event_version(&mut c, &cause);
    c.call(
        "update_event",
        json!({"request_id": "r8", "event_id": cause, "base_version": version, "note": "Updated"}),
    );
    let version = event_version(&mut c, &cause);
    c.call(
        "set_event_participants",
        json!({"request_id": "r9", "event_id": cause, "base_version": version, "codex_entry_ids": [entry]}),
    );
    c.call(
        "stamp_scene_event",
        json!({"request_id": "r10", "scene_id": "s1", "event_id": cause}),
    );
    c.call(
        "add_event_relation",
        json!({"request_id": "r11", "cause_event_id": cause, "effect_event_id": effect}),
    );
    c.call("list_events", json!({"scene_id": "s1"}));
    c.call(
        "get_character_timeline",
        json!({"codex_id": entry, "scene_id": "s1"}),
    );
    c.call("get_chronicle_state", json!({"scene_id": "s1"}));
    c.call(
        "remove_event_relation",
        json!({"request_id": "r12", "cause_event_id": cause, "effect_event_id": effect}),
    );
    c.call(
        "unstamp_scene_event",
        json!({"request_id": "r13", "scene_id": "s1", "event_id": cause}),
    );
    let version = event_version(&mut c, &effect);
    c.call(
        "delete_event",
        json!({"request_id": "r14", "event_id": effect, "base_version": version}),
    );

    assert_eq!(c.called, published, "every published tool is called");
}

#[test]
fn every_published_tool_succeeds_over_stdio() {
    call_every_tool("default");
}

#[cfg(debug_assertions)]
#[test]
fn every_published_tool_succeeds_over_stdio_with_dev_entry() {
    call_every_tool("dev-entry");
}
