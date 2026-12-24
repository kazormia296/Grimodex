#![cfg(debug_assertions)]

use grimodex_db::profile_lease::{try_acquire_exclusive, ProfileLeaseError};
use grimodex_db::workspace_lease::{acquire_exclusive, LeaseError};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

const ENTRY: &str = "GRIMODEX_MCP_DEV_ENTRY";
const DEADLINE: Duration = Duration::from_secs(15);

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn work(&self) -> PathBuf {
        self.0.join("work")
    }

    fn seed(&self, title: &str) {
        std::fs::create_dir_all(self.work()).unwrap();
        let db = grimodex_db::Database::new(&self.work().join("grimodex.db")).unwrap();
        db.migrate().unwrap();
        db.with_conn(|conn| {
            conn.execute("DELETE FROM projects WHERE id = 'default-project'", [])?;
            conn.execute("INSERT INTO projects (id, title, ai_policy) VALUES ('p1', ?1, ?2)",
                [title, r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#])?;
            conn.execute("INSERT INTO tree_nodes (id, project_id, node_type, title, content, status) VALUES ('s1', 'p1', 'scene', 'Scene', ?1, 'draft')", ["x".repeat(1024 * 1024)])?;
            Ok(())
        }).unwrap();
    }

    fn command(&self, entry: Option<&str>) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_grimodex-mcp"));
        cmd.arg("--workspace")
            .arg(self.work())
            .arg("--profile-egress-file")
            .arg(self.0.join("profile-egress.json"))
            .arg("--license-file")
            .arg(self.0.join("license.json"))
            .env("HOME", &self.0)
            .env_remove("RUST_LOG")
            .env_remove(ENTRY);
        if let Some(value) = entry {
            cmd.env(ENTRY, value);
        }
        cmd
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

struct Server {
    child: Child,
    stdout: Option<ChildStdout>,
}

impl Drop for Server {
    fn drop(&mut self) {
        if self.child.try_wait().unwrap().is_none() {
            let _ = self.child.kill();
            self.child.wait().unwrap();
        }
    }
}

impl Server {
    fn start(cmd: &mut Command) -> Self {
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take();
        Self { child, stdout }
    }

    fn send(&mut self, message: Value) {
        writeln!(self.child.stdin.as_mut().unwrap(), "{message}").unwrap();
    }

    fn initialize(&mut self) {
        self.send(json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{
            "protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}
        }}));
        assert!(self.reply().get("result").is_some());
        self.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
    }

    fn call(&mut self, id: u32, name: &str, arguments: Value) {
        self.send(json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}}));
    }

    fn read<T: Send + 'static>(
        &mut self,
        read: impl FnOnce(&mut ChildStdout) -> T + Send + 'static,
    ) -> T {
        let mut stdout = self.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            let result = read(&mut stdout);
            let _ = tx.send((stdout, result));
        });
        let (stdout, result) = rx.recv_timeout(DEADLINE).unwrap();
        reader.join().unwrap();
        self.stdout = Some(stdout);
        result
    }

    fn reply(&mut self) -> Value {
        let line = self.read(|stdout| {
            let mut line = String::new();
            BufReader::new(stdout).read_line(&mut line).unwrap();
            line
        });
        serde_json::from_str(&line).unwrap()
    }

    fn exit(&mut self) -> ExitStatus {
        self.child.stdin.take();
        let start = Instant::now();
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status;
            }
            assert!(start.elapsed() < DEADLINE);
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

fn workspace_busy(path: &Path) {
    assert!(matches!(
        acquire_exclusive(path, Duration::ZERO),
        Err(LeaseError::Busy { .. })
    ));
}

#[test]
fn default_entry_holds_the_workspace_while_serving() {
    let fixture = Fixture::new();
    fixture.seed("Novel");
    for entry in [None, Some(""), Some("0"), Some("true"), Some("1")] {
        let mut server = Server::start(&mut fixture.command(entry));
        server.initialize();
        if entry == Some("1") {
            acquire_exclusive(&fixture.work(), Duration::ZERO).unwrap();
        } else {
            workspace_busy(&fixture.work());
        }
        server.call(1, "get_project", json!({}));
        assert!(server.reply().get("result").is_some());
        workspace_busy(&fixture.work());
        assert!(server.exit().success());
        acquire_exclusive(&fixture.work(), Duration::ZERO).unwrap();
    }
}

#[test]
fn workspace_is_opened_after_maintenance() {
    let fixture = Fixture::new();
    let mut server = Server::start(&mut fixture.command(Some("1")));
    server.initialize();
    assert!(!fixture.work().exists());
    let profile = try_acquire_exclusive(&fixture.0).unwrap();
    server.call(0, "get_project", json!({}));
    assert_eq!(
        server.reply()["error"],
        json!({"code":-32602, "message":"D2A_EGRESS_DENIED:"})
    );
    assert!(!fixture.work().exists());
    drop(profile);
    let maintenance = acquire_exclusive(&fixture.work(), Duration::ZERO).unwrap();
    server.call(1, "get_project", json!({}));
    assert!(server.reply().get("error").is_some());
    assert!(!fixture.work().join("grimodex.db").exists());
    fixture.seed("Restored");
    drop(maintenance);
    server.call(2, "get_project", json!({}));
    assert!(server.reply()["result"].to_string().contains("Restored"));
    workspace_busy(&fixture.work());
    assert!(server.exit().success());
    acquire_exclusive(&fixture.work(), Duration::ZERO).unwrap();
}

#[test]
fn workspace_can_be_acquired_after_an_open_error() {
    let fixture = Fixture::new();
    std::fs::create_dir_all(fixture.work().join("grimodex.db")).unwrap();
    let mut server = Server::start(&mut fixture.command(Some("1")));
    server.initialize();
    server.call(1, "get_project", json!({}));
    assert!(server.reply().get("error").is_some());
    acquire_exclusive(&fixture.work(), Duration::ZERO).unwrap();
    assert!(server.exit().success());
}

#[test]
fn first_call_reports_open_errors_and_allows_a_new_attempt() {
    use std::fs;
    for (case, expected) in [
        ("maintenance", "Grimodex is running maintenance on this work (migration, restore or recovery). Try again after it finishes."),
        ("lock", "Grimodex could not check the state of this work. Try again later."),
        ("absent", "Grimodex could not find the data for this work."),
        ("database", "Grimodex could not open the database for this work. Restart Grimodex and try again."),
        ("empty", "This work has no project. Create one in Grimodex."),
        ("schema", "Grimodex could not open this work. Check Grimodex."),
    ] {
        let fixture = Fixture::new();
        let work = fixture.work();
        fs::create_dir(&work).unwrap();
        let db = work.join("grimodex.db");
        let lock = work.join(".grimodex-workspace.lock");
        let mut maintenance = None;
        match case {
            "maintenance" => maintenance = Some(acquire_exclusive(&work, Duration::ZERO).unwrap()),
            "lock" => fs::create_dir(&lock).unwrap(),
            "absent" => (),
            "database" => fs::create_dir(&db).unwrap(),
            "empty" => {
                let empty = grimodex_db::Database::new(&db).unwrap();
                empty.migrate().unwrap();
                empty
                    .with_conn(|conn| {
                        conn.execute("DELETE FROM projects WHERE id = 'default-project'", [])?;
                        Ok(())
                    })
                    .unwrap();
            }
            "schema" => {
                let conn = rusqlite::Connection::open(&db).unwrap();
                conn.execute_batch("CREATE TABLE unrelated (id INTEGER);").unwrap();
            },
            _ => unreachable!(),
        }
        let mut server = Server::start(&mut fixture.command(Some("1")));
        server.initialize();
        server.send(json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}));
        assert!(server.reply()["result"]["tools"]
            .as_array()
            .is_some_and(|tools| !tools.is_empty()));
        server.call(2, "get_project", json!({}));
        let reply = server.reply();
        assert_eq!(reply["id"], 2);
        assert!(reply.get("result").is_none());
        assert_eq!(reply["error"], json!({"code":-32603, "message":expected}));
        drop(maintenance);
        if case == "lock" {
            fs::remove_dir(lock).unwrap();
        }
        if case == "database" {
            fs::remove_dir(&db).unwrap();
        }
        if case == "schema" {
            fs::remove_file(db).unwrap();
        }
        fixture.seed("Ready");
        server.call(3, "get_project", json!({}));
        assert!(server.reply()["result"].to_string().contains("Ready"));
        assert!(server.exit().success());
    }
}

#[test]
fn fixed_stderr_reports_start_without_transport_logs() {
    let fixture = Fixture::new();
    let mut cmd = fixture.command(Some("1"));
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(child.stdin.as_mut().unwrap(), "{}", json!({
        "jsonrpc":"2.0","id":0,"method":"initialize","params":{
            "protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}
        }
    })).unwrap();
    child.stdin.take();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    assert_eq!(output.stderr, b"grimodex-mcp: started\n");
}

#[test]
fn profile_lease_covers_the_stdio_write() {
    let fixture = Fixture::new();
    fixture.seed("Novel");
    let mut server = Server::start(&mut fixture.command(Some("1")));
    server.initialize();
    server.call(1, "read_scene", json!({"scene_id":"s1"}));
    assert!(server.reply()["result"].to_string().len() > 1024 * 1024);
    let start = Instant::now();
    while let Err(error) = try_acquire_exclusive(&fixture.0) {
        assert!(matches!(error, ProfileLeaseError::Busy) && start.elapsed() < DEADLINE);
        std::thread::yield_now();
    }
    assert!(server.child.try_wait().unwrap().is_none());
    server.call(2, "read_scene", json!({"scene_id":"s1"}));
    server.child.stdin.take();
    server.read(|stdout| {
        let mut first = [0];
        stdout.read_exact(&mut first).unwrap();
        assert_eq!(first, [b'{']);
    });
    assert!(matches!(
        try_acquire_exclusive(&fixture.0),
        Err(ProfileLeaseError::Busy)
    ));
    workspace_busy(&fixture.work());
    assert!(server.child.try_wait().unwrap().is_none());
    server.stdout.take();
    server.exit();
    try_acquire_exclusive(&fixture.0).unwrap();
    acquire_exclusive(&fixture.work(), Duration::ZERO).unwrap();
}
