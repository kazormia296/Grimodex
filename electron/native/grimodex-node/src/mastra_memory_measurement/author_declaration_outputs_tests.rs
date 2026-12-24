use super::{active_workspace_snapshot, backend, install_memory_workspace, Audit, PROJECT};
use grimodex_ai::{AiProvider, AiSettings};
use grimodex_db::narrative_extraction::author_declaration_summary::READ_FAILED;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

#[tokio::test]
async fn background_memory_request_excludes_the_summary() -> anyhow::Result<()> {
    let server = Recorder::start(
        r#"{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":1,"completion_tokens":1}}"#,
    );
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_nanos();
    let root = std::env::temp_dir().join(format!("grim-background-{stamp}"));
    std::fs::create_dir(&root)?;
    let backend = backend(&root)?;
    let settings = serde_json::to_value(AiSettings {
        provider: AiProvider::Ollama,
        model: "synthetic".into(),
        ollama_endpoint: server.base.clone(),
        ..Default::default()
    })?;
    backend.save_ai_settings(settings.clone()).await?;
    let path = root.join("workspace");
    install_memory_workspace(&backend, &path)?;
    {
        let ws = active_workspace_snapshot(&backend.state.ws)?;
        let execute = |sql: &str| ws.db().with_conn(|conn| Ok(conn.execute_batch(sql)?));
        execute(&format!("INSERT INTO events(id, project_id, title)
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1543)
            SELECT 'output-event-' || printf('%06d', i), '{PROJECT}', 'output-title-' || printf('%06d', i) FROM n;
            UPDATE events SET id='private-marker-memory-id', title='private-marker-memory-title',
                note='private-marker-memory-note', detail='private-marker-memory-detail' WHERE id='output-event-000001';"))?;
        let read = || backend.author_declaration_summary(PROJECT.into());
        let success = read().await?;
        assert_eq!(
            serde_json::from_str::<Value>(&success)?["undeterminable"],
            1543
        );
        let found = traces(&success, 1543);
        assert!(found.contains(&"undeterminable".to_owned()) && found.contains(&"1543".to_owned()));
        execute("ALTER TABLE undo_journal RENAME TO undo_journal_unavailable")?;
        let failure = read().await.unwrap_err();
        execute("ALTER TABLE undo_journal_unavailable RENAME TO undo_journal")?;
        assert_eq!(failure.reason, READ_FAILED);
        assert_eq!(read().await?, success);
    }
    assert!(server.requests.lock().unwrap().is_empty());
    let audit = Audit {
        backend: &backend,
        selection: json!({"provider":"ollama","model":"synthetic"}),
        context: json!({"expectedWorkspacePath":path,"projectId":PROJECT,"operationId":"output-operation","executionId":"output-execution","pathId":"memory_observer"}),
        path: path.to_string_lossy().into_owned(),
    };
    audit.admit_measurement().await?;
    let args = json!({"provider":"ollama","model":"synthetic","expectedOllamaEndpoint":server.base,
        "requestMaxOutputTokens":128,"messages":[{"role":"system","content":"system"},{"role":"user","content":"BACKGROUND-SAMPLE"}],"auditContext":audit.context});
    audit.append(&[
        ("execution.started",json!({"captureState":"complete"})),
        ("request.prepared",json!({"captureState":"complete","credentialsExcluded":true,
            "request":{"provider":"ollama","model":"synthetic","messages":args["messages"],"options":{"requestMaxOutputTokens":128}}})),
        ("request.dispatched",json!({"captureState":"complete"})),
    ]).await?;
    let response = backend
        .send_chat_message(args, settings, String::new())
        .await?;
    assert!(response.contains("\"ok\""));
    let requests = server.requests.lock().unwrap();
    let request = requests
        .iter()
        .find(|r| r.starts_with("POST /v1/chat/completions "))
        .expect("POST");
    assert!(request
        .split_once("\r\n\r\n")
        .unwrap()
        .1
        .contains("BACKGROUND-SAMPLE"));
    for request in requests.iter() {
        assert_eq!(traces(request, 1543), Vec::<String>::new());
    }
    drop(backend);
    std::fs::remove_dir_all(root)?;
    Ok(())
}

struct Recorder {
    base: String,
    requests: Arc<Mutex<Vec<String>>>,
    stop: mpsc::Sender<()>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Recorder {
    fn start(reply: &'static str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&requests);
        let (stop, done) = mpsc::channel();
        let worker = thread::spawn(move || loop {
            let mut stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if done.recv_timeout(Duration::from_millis(5)).is_ok() {
                        break;
                    }
                    continue;
                }
                Err(e) => panic!("{e}"),
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            stream
                .set_write_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let mut request = String::new();
            while !request.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut request).unwrap() > 0);
            }
            let length = request
                .lines()
                .filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .unwrap()
                .1
                .trim()
                .parse::<usize>()
                .unwrap();
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            request.push_str(std::str::from_utf8(&body).unwrap());
            captured.lock().unwrap().push(request);
            write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",reply.len()).unwrap();
        });
        Self {
            base,
            requests,
            stop,
            worker: Some(worker),
        }
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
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
        traces(r#""private-marker-memory-note""#, 1543),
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
