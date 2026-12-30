use grimodex_ai::{
    call_post_effect_api_prepared, prepare_post_effect_request, AiProvider, AiSettings,
    OpenaiCompatibleEndpoint, PostEffectRequestRoute,
};
use grimodex_db::{
    narrative_extraction::author_declaration_summary::{summary, READ_FAILED},
    Database,
};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

async fn check(
    route: PostEffectRequestRoute,
    path: &str,
    reply: &'static str,
) -> anyhow::Result<()> {
    let server = Recorder::start(reply);
    exercise_summary(Path::new(":memory:"))?;
    assert!(server.requests.lock().unwrap().is_empty());
    let mut settings = AiSettings {
        provider: AiProvider::OpenaiCompatible,
        model: "sample-model".into(),
        ..Default::default()
    };
    settings.openai_compatible.base_url = format!("{}/v1", server.base);
    if route == PostEffectRequestRoute::Responses {
        settings
            .openai_compatible_endpoints
            .push(OpenaiCompatibleEndpoint {
                id: "test".into(),
                base_url: settings.openai_compatible.base_url.clone(),
                api_variant: Some("responses".into()),
                ..Default::default()
            });
        settings.active_openai_compatible_endpoint_id = Some("test".into());
    }
    // 製品にはない組合せ。Anthropic の要求を作り、送信の宛先だけをローカルにする。
    let anthropic = AiSettings {
        provider: AiProvider::Anthropic,
        model: "claude-sample".into(),
        ..Default::default()
    };
    let prepare = if route == PostEffectRequestRoute::AnthropicMessages {
        &anthropic
    } else {
        &settings
    };
    let prepared = prepare_post_effect_request(prepare, "system", None, "POST-EFFECT-SAMPLE")?;
    assert_eq!(prepared.route, route);
    assert!(settings
        .provider
        .base_url(settings.endpoints())
        .starts_with("http://127.0.0.1:"));
    assert_eq!(
        call_post_effect_api_prepared(&settings, "test-key", &prepared, std::future::pending())
            .await?,
        "ok"
    );
    let requests = server.requests.lock().unwrap();
    let request = requests
        .iter()
        .find(|r| r.starts_with(&format!("POST /v1/{path} ")))
        .expect("POST");
    let (headers, body) = request.split_once("\r\n\r\n").unwrap();
    assert!(body.contains("POST-EFFECT-SAMPLE"));
    if route == PostEffectRequestRoute::AnthropicMessages {
        let headers = headers.to_ascii_lowercase();
        assert!(headers.contains("\r\nx-api-key:") && headers.contains("\r\nanthropic-version:"));
    }
    for request in requests.iter() {
        assert_eq!(traces(request, 1543), Vec::<String>::new());
    }
    Ok(())
}

#[tokio::test]
async fn anthropic_post_effect_request_excludes_the_summary() -> anyhow::Result<()> {
    check(
        PostEffectRequestRoute::AnthropicMessages,
        "messages",
        r#"{"content":[{"type":"text","text":"ok"}]}"#,
    )
    .await
}

#[tokio::test]
async fn chat_completions_post_effect_request_excludes_the_summary() -> anyhow::Result<()> {
    check(
        PostEffectRequestRoute::ChatCompletions,
        "chat/completions",
        r#"{"choices":[{"finish_reason":"stop","message":{"content":"ok"}}]}"#,
    )
    .await
}

#[tokio::test]
async fn responses_post_effect_request_excludes_the_summary() -> anyhow::Result<()> {
    check(
        PostEffectRequestRoute::Responses,
        "responses",
        r#"{"output_text":"ok"}"#,
    )
    .await
}

#[test]
fn anthropic_destination_is_fixed() {
    assert_eq!(
        AiProvider::Anthropic.base_url(AiSettings::default().endpoints()),
        "https://api.anthropic.com/v1"
    );
}

// 文字の走査なので、別の関数や別名を通じた分岐は見えない。
#[test]
fn post_effect_send_has_no_provider_branch() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("grimodex-ai")
        .join("src")
        .join("lib.rs");
    let source = std::fs::read_to_string(file).unwrap();
    let message = "provider の分岐が足された時は、`anthropic_post_effect_request_excludes_the_summary` をその分岐にも足す";
    let start = "pub async fn call_post_effect_api_prepared(";
    let arm = "PostEffectRequestRoute::AnthropicMessages =>";
    assert_eq!(source.matches(start).count(), 1, "{message}");
    let (_, rest) = source.split_once(start).unwrap();
    let (section, _) = rest
        .split_once("PostEffectRequestRoute::Responses =>")
        .expect(message);
    assert_eq!(section.matches(arm).count(), 1, "{message}");
    let (before, after) = section.split_once(arm).unwrap();
    assert!(!section.contains("AiProvider::"), "{message}");
    assert_eq!(after.matches(".send()").count(), 1, "{message}");
    assert_eq!(after.matches("settings.provider").count(), 1, "{message}");
    assert!(after.contains("settings.provider.base_url("), "{message}");
    assert_eq!(before.matches("settings.provider").count(), 1, "{message}");
}

fn exercise_summary(path: &Path) -> anyhow::Result<()> {
    let db = Database::new(path)?;
    db.migrate()?;
    let execute = |sql: &str| db.with_conn(|conn| Ok(conn.execute_batch(sql)?));
    execute("INSERT INTO projects(id, title) VALUES ('output-project', 'Output project');
        INSERT INTO events(id, project_id, title)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1543)
        SELECT 'output-event-' || printf('%06d', i), 'output-project', 'output-title-' || printf('%06d', i) FROM n;
        UPDATE events SET id='private-marker-post-effect-id', title='private-marker-post-effect-title',
            note='private-marker-post-effect-note', detail='private-marker-post-effect-detail' WHERE id='output-event-000001';")?;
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
        traces(r#""private-marker-post-effect-note""#, 1543),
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
