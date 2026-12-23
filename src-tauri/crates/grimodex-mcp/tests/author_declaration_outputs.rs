use grimodex_db::{
    narrative_extraction::author_declaration_summary::{summary, READ_FAILED},
    Database,
};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

struct Server {
    child: Child,
    lines: Receiver<String>,
    reader: Option<std::thread::JoinHandle<()>>,
    root: std::path::PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

impl Server {
    fn start() -> anyhow::Result<Self> {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos();
        let root = std::env::temp_dir().join(format!("grim-mcp-output-{stamp}"));
        std::fs::create_dir(&root)?;
        let root = root.canonicalize()?;
        exercise_summary(&root.join("grimodex.db"))?;
        let mut child = Command::new(env!("CARGO_BIN_EXE_grimodex-mcp"))
            .arg("--workspace")
            .arg(&root)
            .arg("--profile-egress-file")
            .arg(root.join("profile.json"))
            .env("HOME", &root)
            .env("XDG_DATA_HOME", &root)
            .env("APPDATA", &root)
            .env("USERPROFILE", &root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let stdout = child.stdout.take().unwrap();
        let (tx, lines) = channel();
        let reader = std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let mut server = Self {
            child,
            lines,
            reader: Some(reader),
            root,
        };
        server.request(1,"initialize",json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"output-test","version":"1"}}))?;
        server.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
        Ok(server)
    }

    fn send(&mut self, message: Value) -> anyhow::Result<()> {
        let input = self.child.stdin.as_mut().unwrap();
        writeln!(input, "{message}")?;
        input.flush()?;
        Ok(())
    }

    fn request(&mut self, id: u32, method: &str, params: Value) -> anyhow::Result<(Value, String)> {
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let line = self
                .lines
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))?;
            let response: Value = serde_json::from_str(&line)?;
            if response["id"] == id {
                assert!(response["result"].is_object(), "{line}");
                return Ok((response, line));
            }
        }
    }

    fn list(&mut self) -> anyhow::Result<String> {
        let (response, line) = self.request(2, "tools/list", json!({}))?;
        let tools = response["result"]["tools"].as_array().unwrap();
        assert!(tools.iter().any(|tool| tool["name"] == "list_projects"));
        Ok(line)
    }
}

#[test]
fn running_server_tool_list_excludes_the_summary() -> anyhow::Result<()> {
    let mut server = Server::start()?;
    let list = server.list()?;
    assert_eq!(traces(&list, 1543), Vec::<String>::new());
    Ok(())
}

#[test]
fn running_server_tool_response_excludes_the_summary() -> anyhow::Result<()> {
    let mut server = Server::start()?;
    server.list()?;
    let mut responses = Vec::new();
    for (id, name) in [(3, "list_projects"), (4, "get_project")] {
        let (response, line) =
            server.request(id, "tools/call", json!({"name":name,"arguments":{}}))?;
        let result = &response["result"];
        assert_ne!(result["isError"], true);
        let content = result["content"].as_array().unwrap();
        assert!(content.iter().any(|block| block["text"]
            .as_str()
            .is_some_and(|text| text.contains("Output project"))));
        responses.push(line);
        for text in content.iter().filter_map(|block| block["text"].as_str()) {
            if let Ok(value) = serde_json::from_str::<Value>(text) {
                responses.push(value.to_string());
            }
        }
    }
    for response in responses {
        assert_eq!(traces(&response, 1543), Vec::<String>::new());
    }
    Ok(())
}

fn exercise_summary(path: &Path) -> anyhow::Result<()> {
    let db = Database::new(path)?;
    db.migrate()?;
    let execute = |sql: &str| db.with_conn(|conn| Ok(conn.execute_batch(sql)?));
    // 引数で作品を指定しない MCP は作成日時が最も早い作品を選ぶ。
    execute("INSERT INTO projects(id, title, created_at) VALUES ('output-project', 'Output project', '2000-01-01T00:00:00Z');
        INSERT INTO events(id, project_id, title)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1543)
        SELECT 'output-event-' || printf('%06d', i), 'output-project', 'output-title-' || printf('%06d', i) FROM n;
        UPDATE events SET id='private-marker-mcp-id', title='private-marker-mcp-title',
            note='private-marker-mcp-note', detail='private-marker-mcp-detail' WHERE id='output-event-000001';")?;
    let read = || summary(&db, "output-project");
    let success = read()?;
    assert_eq!(success["undeterminable"], 1543);
    let found = traces(&success.to_string(), 1543);
    assert!(found.contains(&"undeterminable".to_owned()) && found.contains(&"1543".to_owned()));
    execute("ALTER TABLE undo_journal RENAME TO undo_journal_unavailable")?;
    let failure = read().unwrap_err();
    execute("ALTER TABLE undo_journal_unavailable RENAME TO undo_journal")?;
    assert_eq!(failure.to_string(), READ_FAILED);
    assert_eq!(read()?, success);
    Ok(())
}

const WORDS: &[&str] = &[
    "author_declaration_summary",
    "authorDeclarationSummary",
    "AUTHOR_DECLARATION_SUMMARY_FAILED",
    "notHandMade",
    "undeterminable",
    "notCounted",
    "fieldsUndeterminable",
    "matchedConfirmed",
    "matchedNotConfirmed",
    "textSame",
    "titleOnlyDiffers",
    "noteOnlyDiffers",
    "titleAndNoteDiffer",
    "textNotComparable",
    "titleCompared",
    "noteCompared",
    "private-marker-",
    "candidatePending",
    "notComparable",
    "notComparableByReason",
    "declarationOnly",
    "sceneNotInScope",
    "runNotCompleted",
    "sceneNotInSnapshot",
    "bodyVersionMismatch",
    "noBoundScene",
];

#[test]
fn detects_text_keys_and_work_marker() {
    let keys = [
        "textSame",
        "titleOnlyDiffers",
        "noteOnlyDiffers",
        "titleAndNoteDiffer",
        "textNotComparable",
        "titleCompared",
        "noteCompared",
    ];
    assert_eq!(traces(&serde_json::json!(keys).to_string(), 1543), keys);
    assert_eq!(
        traces(r#""private-marker-mcp-note""#, 1543),
        ["private-marker-"]
    );
}

fn traces(text: &str, count: i64) -> Vec<String> {
    // 元の JSON の数値に加え、鍵と文字列のエスケープを解いた形も調べる。
    fn decode(value: &serde_json::Value, out: &mut String) {
        match value {
            serde_json::Value::Object(map) => {
                for (key, value) in map {
                    out.push('\n');
                    out.push_str(key);
                    decode(value, out);
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    decode(item, out);
                }
            }
            serde_json::Value::String(s) => {
                out.push('\n');
                out.push_str(s);
            }
            _ => (),
        }
    }
    let mut both = text.to_owned();
    let body = text.split_once("\r\n\r\n").map_or(text, |(_, body)| body);
    decode(&serde_json::from_str(body).expect("JSON"), &mut both);
    let mut found: Vec<_> = WORDS
        .iter()
        .filter(|word| both.contains(**word))
        .map(|word| (*word).to_owned())
        .collect();
    let joined = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    for number in [
        count.to_string(),
        format!("{},{:03}", count / 1000, count % 1000),
    ] {
        if both.match_indices(number.as_str()).any(|(at, _)| {
            !joined(both[..at].chars().next_back())
                && !joined(both[at + number.len()..].chars().next())
        }) {
            found.push(count.to_string());
            break;
        }
    }
    found
}
