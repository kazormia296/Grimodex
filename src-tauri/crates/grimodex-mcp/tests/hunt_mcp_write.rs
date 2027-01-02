//! 合成した作品を使い、通常の stdio 入口から MCP の更新を確認する。
#[path = "hunt_mcp_write/cases.rs"]
mod cases;
#[path = "hunt_mcp_write/event_edit.rs"]
mod event_edit;
#[path = "hunt_mcp_write/relation.rs"]
mod relation;
#[path = "hunt_mcp_write/search_delete.rs"]
mod search_delete;

use rusqlite::Connection;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

fn event(c: &mut Client, key: &str) -> Value {
    c.ok(
        "create_event",
        json!({"request_id":key,"title":key,"start_time":1,"precision":"exact"}),
    )
}

fn delete(c: &mut Client, event: &Value) {
    c.ok(
        "delete_event",
        json!({"request_id":"delete","event_id":event["id"],"base_version":event["version"]}),
    );
}

fn assert_not_found(result: Result<Value, Value>) {
    let error = result.unwrap_err();
    assert_eq!(error["code"], -32602, "{error}");
    assert_eq!(error["message"], "event not found");
}

fn journal_counts(w: &Work) -> (i64, i64, i64) {
    w.db()
        .query_row(
            "SELECT (SELECT COUNT(*) FROM undo_journal), (SELECT COUNT(*) FROM change_events),
                    (SELECT COUNT(*) FROM idempotency_requests)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
}

struct Work(PathBuf);

impl Work {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("mcp-check-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = grimodex_db::Database::new(&dir.join("grimodex.db")).unwrap();
        db.migrate().unwrap();
        db.with_conn(|c| {
            c.execute(
                "INSERT INTO projects(id,title,ai_policy) VALUES(?1,?1,?2)",
                ["p1", r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#],
            )?;
            Ok(())
        })
        .unwrap();
        Self(dir)
    }

    fn db(&self) -> Connection {
        Connection::open(self.0.join("grimodex.db")).unwrap()
    }
    fn start(&self) -> Client {
        self.start_project("p1")
    }

    fn start_project(&self, project: &str) -> Client {
        let mut child = Command::new(env!("CARGO_BIN_EXE_grimodex-mcp"))
            .env_clear()
            .env("HOME", &self.0)
            .env("TMPDIR", &self.0)
            .arg("--workspace")
            .arg(&self.0)
            .args(["--project", project])
            .arg("--profile-egress-file")
            .arg(self.0.join("profile-egress.json"))
            .arg("--license-file")
            .arg(self.0.join("license.json"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let out = child.stdout.take().unwrap();
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let mut client = Client {
            child,
            input,
            rx,
            id: 0,
        };
        let init = client.request("initialize", json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"local","version":"1"}}));
        assert!(init.get("result").is_some(), "{init}");
        writeln!(
            client.input,
            "{}",
            json!({"jsonrpc":"2.0","method":"notifications/initialized"})
        )
        .unwrap();
        client
    }
}

impl Drop for Work {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

struct Client {
    child: Child,
    input: ChildStdin,
    rx: Receiver<String>,
    id: u64,
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
        self.child.wait().unwrap();
    }
}

impl Client {
    fn request(&mut self, method: &str, params: Value) -> Value {
        self.id += 1;
        writeln!(
            self.input,
            "{}",
            json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params})
        )
        .unwrap();
        self.input.flush().unwrap();
        let line = self.rx.recv_timeout(Duration::from_secs(30)).unwrap();
        let reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["id"], self.id);
        reply
    }

    fn call(&mut self, name: &str, args: Value) -> Result<Value, Value> {
        let r = self.request("tools/call", json!({"name":name,"arguments":args}));
        if let Some(e) = r.get("error") {
            return Err(e.clone());
        }
        if r["result"]["isError"] == true {
            return Err(r["result"].clone());
        }
        Ok(serde_json::from_str(r["result"]["content"][0]["text"].as_str().unwrap()).unwrap())
    }

    fn ok(&mut self, name: &str, args: Value) -> Value {
        self.call(name, args)
            .unwrap_or_else(|e| panic!("{name}: {e}"))
    }
}
