//! One request from the local MP-10 parent, in a fresh libtest process.
//! The synthetic text and the normal Native audit ledger live only in memory.
use super::{active_workspace_snapshot, AppState, Backend, Database, WorkspaceAuthority};
use anyhow::{ensure, Context};
use grimodex_db::domain_writes::{project_create, ProjectCreatePayload};
use grimodex_db::narrative_extraction::change_feed::NarrativeChangeOrigin;
use grimodex_db::{state::ActiveWorkspace, LiveBinding};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;
mod author_declaration_outputs_tests;

const PROJECT: &str = "mp10-synthetic";
const MAX_INPUT_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Operation {
    Models {
        key: String,
        model: String,
    },
    Sample {
        key: String,
        model: String,
        role: MemoryRole,
        system: String,
        messages: Vec<Message>,
        max_tokens: u32,
    },
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum MemoryRole {
    Observer,
    Reflector,
}

impl MemoryRole {
    fn path(self) -> &'static str {
        match self {
            Self::Observer => "memory_observer",
            Self::Reflector => "memory_reflector",
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: MessageRole,
    content: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum MessageRole {
    User,
    Assistant,
}

fn settings(model: &str, key: &str) -> anyhow::Result<Value> {
    ensure!(
        model.len() <= 96
            && model
                .strip_prefix("claude-")
                .is_some_and(|id| id.split('-').all(|part| !part.is_empty()
                    && part
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())))
            && model != "claude-sonnet-4-5"
            && !model.starts_with("claude-sonnet-4-5-"),
        "invalid model"
    );
    ensure!(
        key.starts_with("sk-ant-")
            && (40..=300).contains(&key.len())
            && key.bytes().all(|b| b.is_ascii_graphic()),
        "invalid credential"
    );
    Ok(serde_json::to_value(grimodex_ai::AiSettings {
        provider: grimodex_ai::AiProvider::Anthropic,
        model: model.into(),
        thinking_enabled: false,
        ..Default::default()
    })?)
}

fn backend(root: &Path) -> anyhow::Result<Backend> {
    let root = root.to_str().context("invalid measurement directory")?;
    Ok(Backend {
        state: Arc::new(AppState::new(root, root)?),
    })
}

fn install_memory_workspace(backend: &Backend, path: &Path) -> anyhow::Result<()> {
    // Database::new is the same anonymous connection used by grimodex-db's memory fixtures.
    let db = Database::new(Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        let file: String = conn.query_row(
            "SELECT file FROM pragma_database_list WHERE name='main'",
            [],
            |r| r.get(0),
        )?;
        let mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        ensure!(
            file.is_empty() && mode == "memory",
            "measurement database must be anonymous"
        );
        Ok(())
    })?;
    project_create(
        &db,
        ProjectCreatePayload {
            project_id: PROJECT.into(),
            request_id: "mp10-create-project".into(),
            session_id: "mp10-fixture".into(),
            event_uid: "mp10-project-created".into(),
            origin: NarrativeChangeOrigin::Import,
            original_transaction_id: None,
            undo_journal_id: None,
            title: "MP-10".into(),
            genre: None,
            pov: None,
            tense: None,
            language: Some("ja".into()),
            style_guide: None,
            ai_instructions: None,
            outline: None,
            target_readers: None,
            created_at: "2026-05-01T00:00:00Z".into(),
            updated_at: "2026-05-01T00:00:00Z".into(),
            scene_scope_default: None,
        },
    )?;
    let authority = WorkspaceAuthority::from_database_for_test(db, path.to_owned())?;
    // install_test_workspace requires a physical database inode. Publish the normal Ready
    // binding with this anonymous authority's instance and no physical file identity.
    let binding = LiveBinding::new(path.to_string_lossy(), PROJECT, authority.identity(), 0);
    *backend
        .state
        .ws
        .inner
        .lock()
        .map_err(|_| anyhow::anyhow!("workspace unavailable"))? =
        Some(ActiveWorkspace::new(authority));
    backend.state.ws.switching.core().set_ready(binding)?;
    Ok(())
}

struct Audit<'a> {
    backend: &'a Backend,
    context: Value,
    path: String,
    selection: Value,
}

impl<'a> Audit<'a> {
    fn new(backend: &'a Backend, path: &Path, role: MemoryRole, model: &str) -> Self {
        let path = path.to_string_lossy().into_owned();
        Self {
            backend,
            selection: json!({"provider": "anthropic", "model": model}),
            context: json!({
                "expectedWorkspacePath": path,
                "projectId": PROJECT,
                "operationId": "mp10-sample",
                "executionId": "mp10-execution",
                "pathId": role.path(),
            }),
            path,
        }
    }

    async fn append(&self, entries: &[(&str, Value)]) -> anyhow::Result<()> {
        let timestamp = super::native_ai_audit_timestamp_ms()?;
        let events: Vec<_> = entries
            .iter()
            .map(|(kind, payload)| {
                json!({
                    "eventId": format!("mp10-{kind}"),
                    "executionId": self.context["executionId"],
                    "operationId": self.context["operationId"],
                    "pathId": self.context["pathId"],
                    "eventType": kind,
                    "timestamp": timestamp,
                    "payload": payload,
                })
            })
            .collect();
        self.backend
            .mastra_memory_append_audit_batch(
                self.path.clone(),
                PROJECT.into(),
                Value::Array(events),
                self.selection.clone(),
            )
            .await
            .map_err(|_| anyhow::anyhow!("audit append failed"))?;
        Ok(())
    }

    // This test-only subprocess has its own temporary app data and a separately
    // authorized local measurement. Exercise the product consent gate there.
    async fn admit_measurement(&self) -> anyhow::Result<()> {
        let role = self.context["pathId"]
            .as_str()
            .context("invalid measurement role")?
            .to_owned();
        let status: Value = serde_json::from_str(
            &self
                .backend
                .mastra_memory_consent_status(role.clone(), self.selection.clone())
                .await?,
        )?;
        self.backend
            .mastra_memory_consent_accept(role, self.selection.clone(), status["identity"].clone())
            .await?;
        Ok(())
    }

    async fn begin(&self, args: &Value) -> anyhow::Result<()> {
        self.append(&[
            ("execution.started", json!({"captureState":"complete"})),
            ("request.prepared", json!({
                "captureState":"complete", "credentialsExcluded":true,
                "request": {
                    "provider": "anthropic", "model": args["model"], "messages": args["messages"],
                    "options": {"requestMaxOutputTokens": args["requestMaxOutputTokens"]},
                },
            })),
            ("request.dispatched", json!({"captureState":"complete"})),
        ]).await
    }

    async fn finish(&self, response: Option<&Value>) -> anyhow::Result<()> {
        match response {
            Some(response) => {
                self.append(&[
                    (
                        "response.completed",
                        json!({"captureState":"complete","response":response}),
                    ),
                    ("execution.succeeded", json!({"captureState":"complete"})),
                ])
                .await
            }
            None => {
                self.append(&[(
                    "execution.failed",
                    json!({
                        "captureState":"redacted", "error":{"message":"native request failed"},
                    }),
                )])
                .await
            }
        }
    }

    fn verify_success(&self) -> anyhow::Result<()> {
        let workspace = active_workspace_snapshot(&self.backend.state.ws)?;
        let snapshot =
            workspace
                .db()
                .read_ai_audit_snapshot_for_scope(Some(PROJECT), None, None, None)?;
        let events: Vec<_> = snapshot
            .events
            .iter()
            .map(|event| event.event_type.as_str())
            .collect();
        ensure!(
            events
                == [
                    "execution.started",
                    "request.prepared",
                    "request.dispatched",
                    "request.prepared",
                    "transport.attempt.started",
                    "transport.attempt.finished",
                    "response.completed",
                    "execution.succeeded",
                ],
            "missing single Native transport receipt"
        );
        let prepared = &snapshot.events[3].payload;
        let started = &snapshot.events[4].payload;
        let finished = &snapshot.events[5].payload;
        ensure!(
            prepared["effectiveRequestReceipt"] == true
                && started["route"]["endpointOrigin"] == "https://api.anthropic.com"
                && started["sendOrdinal"] == 1
                && finished["actualHttpSendCount"] == 1,
            "unexpected Native transport receipt"
        );
        Ok(())
    }
}

async fn execute(op: Operation, root: &Path) -> anyhow::Result<Value> {
    let backend = backend(root)?;
    match op {
        Operation::Models { key, model } => {
            let settings = settings(&model, &key)?;
            let models = grimodex_ai::with_mp10_measurement_client(backend.list_ai_models(
                json!({"provider":"anthropic","selectedModelId":model}),
                settings,
                key,
            ))
            .await?
            .map_err(|_| anyhow::anyhow!("model lookup failed"))?;
            let models: Vec<grimodex_ai::AiModel> = serde_json::from_str(&models)?;
            // The Native fallback catalog has no provider-reported limits.
            let models: Vec<_> = models.into_iter().filter_map(|m| Some(json!({
                "id": m.id, "contextLength": m.context_length?, "maxCompletionTokens": m.max_completion_tokens?,
            }))).collect();
            Ok(json!({"models": models}))
        }
        Operation::Sample {
            key,
            model,
            role,
            system,
            messages,
            max_tokens,
        } => {
            let settings = settings(&model, &key)?;
            ensure!(
                !system.trim().is_empty()
                    && !messages.is_empty()
                    && messages.iter().all(|m| !m.content.trim().is_empty())
                    && (1..=32_000).contains(&max_tokens),
                "invalid sample"
            );
            let path = root.join("workspace");
            install_memory_workspace(&backend, &path)?;
            let audit = Audit::new(&backend, &path, role, &model);
            audit.admit_measurement().await?;
            let mut native_messages = vec![json!({"role":"system","content": system})];
            for message in messages {
                native_messages.push(serde_json::to_value(message)?);
            }
            let args = json!({
                "provider": "anthropic", "model": model,
                "requestMaxOutputTokens": max_tokens, "messages": native_messages,
                "auditContext": audit.context,
            });
            audit.begin(&args).await?;
            let started = Instant::now();
            let result = grimodex_ai::with_mp10_measurement_client(
                backend.send_chat_message(args, settings, key),
            )
            .await
            .and_then(|result| result.map_err(|_| anyhow::anyhow!("native request failed")))
            .and_then(|raw| serde_json::from_str::<Value>(&raw).map_err(Into::into));
            let provider_ms = u64::try_from(started.elapsed().as_millis())?;
            audit.finish(result.as_ref().ok()).await?;
            let response = result?;
            audit.verify_success()?;
            Ok(json!({"response":response,"providerMs":provider_ms}))
        }
    }
}

// The local keyring reader uses Linux FIFOs. libuv can use an unnamed Unix socket pair
// for stdio even when Node asks for a "pipe". Reject redirected files, TTYs and named sockets.
#[cfg(target_os = "linux")]
fn private_pipe(fd: impl std::os::fd::AsFd) -> bool {
    use std::os::fd::AsRawFd;
    use std::os::unix::{fs::FileTypeExt, net::UnixStream};
    let Ok(fd) = fd.as_fd().try_clone_to_owned() else {
        return false;
    };
    let path = format!("/proc/self/fd/{}", fd.as_raw_fd());
    if std::fs::read_link(&path).is_ok_and(|target| target.to_string_lossy().starts_with("pipe:["))
    {
        return true;
    }
    if !std::fs::metadata(path).is_ok_and(|meta| meta.file_type().is_socket()) {
        return false;
    }
    let socket = UnixStream::from(fd);
    socket
        .local_addr()
        .is_ok_and(|address| address.is_unnamed())
        && socket.peer_addr().is_ok_and(|address| address.is_unnamed())
}

#[tokio::test]
#[ignore = "local MP-10 parent only, synthetic input and key over private pipes"]
async fn local_driver() {
    let authorized = std::env::var("GRIMODEX_LOCAL_MP10").as_deref() == Ok("1")
        && std::env::var_os("CI").is_none()
        && std::env::var_os("GITHUB_ACTIONS").is_none()
        && std::env::args_os().skip(1).eq([
            "--exact",
            "mastra_memory_measurement::local_driver",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ]
        .map(std::ffi::OsString::from));
    #[cfg(target_os = "linux")]
    let authorized =
        authorized && private_pipe(std::io::stdin()) && private_pipe(std::io::stdout());
    #[cfg(not(target_os = "linux"))]
    let authorized = authorized && false;
    assert!(authorized, "local measurement unavailable");

    // An error from HTTP or serde can contain a credential, prompt or response. Expose only
    // a fixed failure and never use unwrap/expect on a value carrying a source error here.
    let result: anyhow::Result<Value> = async {
        let mut input = Vec::new();
        std::io::stdin()
            .lock()
            .take(MAX_INPUT_BYTES + 1)
            .read_to_end(&mut input)?;
        ensure!(input.len() as u64 <= MAX_INPUT_BYTES, "request too large");
        let op = serde_json::from_slice(&input)?;
        drop(input);
        execute(op, &std::env::current_dir()?).await
    }
    .await;
    let Ok(result) = result else {
        panic!("local measurement failed")
    };
    // libtest may have already written the test name without its terminating newline.
    assert!(
        writeln!(std::io::stdout().lock(), "\nMP10_RESULT {result}").is_ok(),
        "local measurement pipe closed"
    );
}

#[tokio::test]
async fn anonymous_database_checks_both_routes_and_records_terminals_without_http(
) -> anyhow::Result<()> {
    let root = std::env::temp_dir().join(format!("grimodex-mp10-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root)?;
    let checked: anyhow::Result<()> = async {
        for (role, succeeded) in [(MemoryRole::Observer, true), (MemoryRole::Reflector, false)] {
            let path = root.join(role.path());
            let backend = backend(&root)?;
            install_memory_workspace(&backend, &path)?;
            let audit = Audit::new(&backend, &path, role, "synthetic");
            audit.admit_measurement().await?;
            let context = serde_json::from_value(audit.context.clone())?;
            ensure!(
                super::pin_chat_audit_workspace(&backend.state, &context).is_err(),
                "missing begin accepted"
            );
            audit
                .begin(&json!({"model":"synthetic","messages":[],"requestMaxOutputTokens":1}))
                .await?;
            super::pin_chat_audit_workspace(&backend.state, &context)?;
            let response = json!({"blocks":[]});
            audit.finish(succeeded.then_some(&response)).await?;
            let ws = active_workspace_snapshot(&backend.state.ws)?;
            let snapshot =
                ws.db()
                    .read_ai_audit_snapshot_for_scope(Some(PROJECT), None, None, None)?;
            ensure!(
                snapshot
                    .events
                    .iter()
                    .all(|e| e.path_id == role.path() && !e.event_type.starts_with("transport.")),
                "unexpected route or transport"
            );
            ensure!(
                snapshot.events.last().map(|e| e.event_type.as_str())
                    == Some(if succeeded {
                        "execution.succeeded"
                    } else {
                        "execution.failed"
                    }),
                "missing terminal"
            );
            ensure!(
                ws.db()
                    .verify_ai_audit_chain_for_scope(Some(PROJECT), None)?
                    .ok,
                "invalid audit chain"
            );
        }
        Ok(())
    }
    .await;
    std::fs::remove_dir_all(root)?;
    checked
}

#[test]
fn shared_session_fixture_uses_the_native_chat_response_wire_shape() -> anyhow::Result<()> {
    let response = grimodex_ai::ChatResponse {
        blocks: vec![grimodex_ai::ResponseBlock::Text {
            content: "<observations>\nDate: 2026-05-01\n* 🟡 (09:00) 澪奈と遠矢は潮灯文庫で朝鐘、昼舟、宵灯の順に出来事を記録した。\n</observations>".into(),
        }],
        stop_reason: "end_turn".into(),
        input_tokens: Some(30_001),
        output_tokens: Some(115),
        cache_read_tokens: Some(2),
        cache_write_tokens: Some(1),
        citations: Vec::new(),
        cost: None,
    };
    let fixture: Value = serde_json::from_str(include_str!(
        "../test/fixtures/mastra-memory-measurement-reply.json"
    ))?;
    assert_eq!(serde_json::to_value(response)?, fixture["response"]);
    Ok(())
}
