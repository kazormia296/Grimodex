//! 共有 `grimodex-post-effect` runner の Electron/napi adapter。
//!
//! DB・event・abort は同一 `Arc<AppState>`、AI設定とsecretは Electron main が
//! 1 invokeにつき1回取得したsnapshotを使う。rendererへ平文キーを返さない。

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use grimodex_db::events::EventSink;
use grimodex_db::state::active_workspace_snapshot;
use grimodex_db::{
    with_db_state, workspace_lifecycle::WorkspaceParticipant, AppError, Database, PinnedWorkspaceDb,
};
use grimodex_post_effect::{
    apply_model_override, PostEffectAiClient, PostEffectAiDispatch, PostEffectAiOutput,
    PostEffectAiRequest, PostEffectAiResolvedRoute, PostEffectRuntime,
};

use grimodex_post_effect::send::PostEffectReject;
use napi_derive::napi;
use serde_json::Value;

use crate::profile_egress::{CallerIdentity, ProfileDispatchPermit};
use crate::state::AppState;
use crate::Backend;

pub(crate) mod dispatch;
mod results;

/// DB/event/abort state を同じ Backend instanceへ束縛する runtime。
#[derive(Clone)]
pub(crate) struct NodePostEffectRuntime {
    state: Arc<AppState>,
    db: Option<PinnedWorkspaceDb>,
    /// Detached post-effect workers retain this participant for their whole
    /// lifetime.  A transition must stop/observe the worker before replacing
    /// the authority it captured at launch.
    _participant: Option<WorkspaceParticipant>,
    /// The permit is cloned into detached run runtimes so the profile startup
    /// barrier waits for the actual AI task, not only its fire-and-forget
    /// launch call.
    dispatch: Option<ProfileDispatchPermit>,
}

impl NodePostEffectRuntime {
    pub(crate) fn new(state: Arc<AppState>) -> Self {
        Self {
            state,
            db: None,
            _participant: None,
            dispatch: None,
        }
    }

    pub(crate) fn new_scoped(
        state: Arc<AppState>,
        expected_workspace_path: &str,
        dispatch: ProfileDispatchPermit,
    ) -> Result<Self, AppError> {
        let participant = state
            .ws
            .lifecycle_core()
            .begin_workspace_participant()
            .map_err(|error| AppError::Anyhow(anyhow::anyhow!(error)))?;
        let workspace = match active_workspace_snapshot(&state.ws) {
            Ok(workspace) => workspace,
            Err(error) => {
                drop(participant);
                return Err(error);
            }
        };
        let active = workspace
            .path()
            .canonicalize()
            .map_err(|error| AppError::Anyhow(anyhow::anyhow!(error)))?;
        let expected = PathBuf::from(expected_workspace_path)
            .canonicalize()
            .map_err(|error| AppError::Anyhow(anyhow::anyhow!(error)))?;
        if active != expected {
            return Err(AppError::Anyhow(anyhow::anyhow!(
                "POST_EFFECT_WORKSPACE_CHANGED: expected {}, active {}",
                expected.display(),
                active.display()
            )));
        }
        Ok(Self {
            state,
            db: Some(Arc::clone(workspace.db())),
            _participant: Some(participant),
            dispatch: Some(dispatch),
        })
    }
}

fn rejection(error: PostEffectReject) -> napi::Error {
    if let PostEffectReject::Database(error) = error {
        return crate::app_err_to_napi(error);
    }
    napi::Error::from_reason(
        serde_json::json!({ "kind": error.kind(), "message": error.message() }).to_string(),
    )
}

impl Backend {
    // 製品の start はまだ従来の worker を使う。受理済み run 用の Rust 内部口のみ。
    #[allow(dead_code)]
    pub(crate) fn prepare_post_effect_send(
        &self,
        run_id: &str,
        input: grimodex_post_effect::StartPostEffectRunMultiArgs,
        settings: grimodex_ai::AiSettings,
        expected_path: &str,
        caller: CallerIdentity,
    ) -> napi::Result<String> {
        let dispatch = crate::begin_profile_egress_dispatch(&self.state, Some(&caller))?;
        let runtime = NodePostEffectRuntime::new_scoped(
            Arc::clone(&self.state),
            expected_path,
            dispatch.clone(),
        )
        .map_err(crate::app_err_to_napi)?;
        let db = runtime
            .pinned_database()
            .ok_or_else(|| rejection(PostEffectReject::OwnerInvalid))?;
        let participant = runtime
            ._participant
            .clone()
            .ok_or_else(|| rejection(PostEffectReject::OwnerInvalid))?;
        // AppState → registry → AppState の強参照の環を作らない。
        let state = Arc::downgrade(&self.state);
        self.state
            .post_effect_sends
            .prepare(&runtime, run_id, input, settings, move |identity| {
                let _lease = &participant;
                let Some(state) = state.upgrade() else {
                    return false;
                };
                let Ok(workspace) = active_workspace_snapshot(&state.ws) else {
                    return false;
                };
                Arc::ptr_eq(workspace.db(), &db)
                    // 保存口では開始時の caller、送信では引数の caller も照合する。
                    && identity.is_none_or(|identity| {
                        serde_json::from_value::<CallerIdentity>(identity.clone())
                            .is_ok_and(|current| current == caller)
                    })
                    && crate::reauthorize_profile_egress_workspace(
                        &state,
                        &dispatch,
                        Some(&caller),
                        &workspace,
                    )
                    .is_ok()
            })
            .map_err(rejection)
    }
}

#[napi]
impl Backend {
    #[napi]
    pub async fn send_post_effect_request(
        &self,
        owner: String,
        scene_key: String,
        args: Value,
        settings: Value,
        api_key: String,
    ) -> napi::Result<String> {
        let runtime = NodePostEffectRuntime::new(Arc::clone(&self.state));
        self.state
            .post_effect_sends
            .send(&runtime, &owner, &scene_key, args, settings, &api_key)
            .await
            .map_err(rejection)
    }
}

impl PostEffectRuntime for NodePostEffectRuntime {
    fn pin_database(&self) -> Result<Self, AppError> {
        if self.db.is_some() {
            return Ok(self.clone());
        }
        let participant = self
            .state
            .ws
            .lifecycle_core()
            .begin_workspace_participant()
            .map_err(|error| AppError::Anyhow(anyhow::anyhow!(error)))?;
        let db = match grimodex_db::state::active_database(&self.state.ws) {
            Ok(db) => db,
            Err(error) => {
                drop(participant);
                return Err(error);
            }
        };
        Ok(Self {
            state: Arc::clone(&self.state),
            db: Some(db),
            _participant: Some(participant),
            dispatch: self.dispatch.clone(),
        })
    }

    fn pinned_database(&self) -> Option<PinnedWorkspaceDb> {
        self.db.as_ref().map(Arc::clone)
    }

    fn with_db<T, F>(&self, f: F) -> Result<T, AppError>
    where
        F: FnOnce(&Database) -> anyhow::Result<T>,
    {
        if let Some(db) = &self.db {
            return Ok(f(db.db())?);
        }
        with_db_state(&self.state.ws, f)
    }

    fn emit(&self, channel: &str, payload: serde_json::Value) {
        self.state.events.emit(channel, payload);
    }

    fn abort_registry(&self) -> &grimodex_post_effect::PostEffectAbortRegistry {
        &self.state.post_effect_abort
    }
}

/// Electron main が safeStorage から作ったsecret snapshotを使うAI client。
/// `None`（未登録）と `Some("")`（保存済み空文字）は区別する。
#[derive(Clone)]
pub(crate) struct NodePostEffectAiClient {
    settings: grimodex_ai::AiSettings,
    api_key: Option<String>,
    api_key_error: Option<String>,
    dispatch: Option<ProfileDispatchPermit>,
}

impl NodePostEffectAiClient {
    pub(crate) fn new(
        settings: grimodex_ai::AiSettings,
        api_key: Option<String>,
        api_key_error: Option<String>,
    ) -> Self {
        Self {
            settings,
            api_key,
            api_key_error,
            dispatch: None,
        }
    }

    pub(crate) fn with_dispatch(mut self, dispatch: ProfileDispatchPermit) -> Self {
        self.dispatch = Some(dispatch);
        self
    }

    fn resolve_api_key(&self, settings: &grimodex_ai::AiSettings) -> anyhow::Result<String> {
        use grimodex_ai::AiProvider;

        // Tauri keyring resolverはこの2 providerでストアに触れない。main側の
        // snapshot取得が失敗していても、不要なsecret errorは観測しない。
        if matches!(settings.provider, AiProvider::Ollama | AiProvider::Cli) {
            return Ok(String::new());
        }
        if let Some(error) = &self.api_key_error {
            anyhow::bail!(error.clone());
        }
        if let Some(key) = &self.api_key {
            return Ok(key.clone());
        }
        // ローカルLLM等のkey無しendpointを許容する既存契約。
        if matches!(settings.provider, AiProvider::OpenaiCompatible) {
            return Ok(String::new());
        }
        anyhow::bail!("No API key configured for {}", settings.provider)
    }
}

impl PostEffectAiClient for NodePostEffectAiClient {
    fn resolve_audit_route(
        &self,
        request: &PostEffectAiRequest<'_>,
    ) -> grimodex_post_effect::PostEffectAiResolvedRoute {
        let settings = apply_model_override(
            self.settings.clone(),
            request.model_override,
            request.role_override,
        );
        grimodex_post_effect::PostEffectAiResolvedRoute::from_settings(&settings)
    }

    fn prepare_call<'a>(
        &'a self,
        request: PostEffectAiRequest<'a>,
    ) -> anyhow::Result<(PostEffectAiResolvedRoute, PostEffectAiDispatch<'a>)> {
        let settings = apply_model_override(
            self.settings.clone(),
            request.model_override,
            request.role_override,
        );
        let prepared = grimodex_ai::prepare_post_effect_request(
            &settings,
            request.system_prompt,
            request.codex_content,
            request.scene_content,
        )?;
        let route =
            PostEffectAiResolvedRoute::from_settings_and_prepared(&settings, prepared.clone());
        let profile_dispatch = self.dispatch.clone();
        let dispatch: PostEffectAiDispatch<'a> = Box::new(move || {
            Box::pin(async move {
                if let Some(dispatch) = &profile_dispatch {
                    dispatch.ensure_open()?;
                }
                let api_key = self.resolve_api_key(&settings)?;
                let detected_model = settings.model.clone();
                let raw_response = grimodex_ai::call_post_effect_api_prepared(
                    &settings,
                    &api_key,
                    &prepared,
                    std::future::pending(),
                )
                .await?;
                Ok(PostEffectAiOutput {
                    raw_response,
                    detected_model,
                })
            })
        });
        Ok((route, dispatch))
    }

    fn call<'a>(
        &'a self,
        request: PostEffectAiRequest<'a>,
    ) -> Pin<Box<dyn Future<Output = anyhow::Result<PostEffectAiOutput>> + Send + 'a>> {
        Box::pin(async move {
            if let Some(dispatch) = &self.dispatch {
                dispatch.ensure_open()?;
            }
            let settings = apply_model_override(
                self.settings.clone(),
                request.model_override,
                request.role_override,
            );
            let api_key = self.resolve_api_key(&settings)?;
            let detected_model = settings.model.clone();
            let raw_response = grimodex_ai::call_post_effect_api(
                &settings,
                &api_key,
                request.system_prompt,
                request.codex_content,
                request.scene_content,
            )
            .await?;
            Ok(PostEffectAiOutput {
                raw_response,
                detected_model,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn send_post_effect_request_checks_owner_then_pinned_caller() -> anyhow::Result<()> {
        use serde_json::json;
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&root)?;
        let path = root.to_string_lossy();
        let backend = crate::Backend {
            state: Arc::new(AppState::new(&path, &path)?),
        };
        let error = backend
            .send_post_effect_request(
                "unregistered".into(),
                "scene".into(),
                serde_json::Value::Null,
                serde_json::Value::Null,
                "fixture-key".into(),
            )
            .await
            .unwrap_err();
        let rejection: serde_json::Value = serde_json::from_str(&error.reason)?;
        assert_eq!(rejection["kind"], "owner_invalid");
        assert!(!error.reason.contains("unregistered"));
        assert!(!error.reason.contains("fixture-key"));

        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace)?;
        let db = Database::new(&workspace.join("grimodex.db"))?;
        db.migrate()?;
        db.with_conn(|conn| Ok(conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('s', 'default-project', 'scene', 'Scene', 'a0');
             INSERT INTO post_effect_runs (id, project_id, effect_type, scope_type, scope_target_id,
                 model, prompt_version, input_hash, status, started_at)
                 VALUES ('r', 'default-project', 'review', 'scene', 's', 'test', 'v1', 'hash', 'running', datetime('now'));"
        )?))?;
        let db = grimodex_db::WorkspaceAuthority::from_database_for_test(db, workspace.clone())?;
        crate::install_test_workspace(&backend.state, db.clone());
        let mut caller = json!({"profileId":"p", "callerId":"c", "callerEpoch":1,
            "sessionId":"session", "senderId":1, "workspaceId":workspace});
        let settings = grimodex_ai::AiSettings {
            provider: grimodex_ai::AiProvider::Ollama,
            ollama_endpoint: "http://127.0.0.1:1".into(),
            model: "test".into(),
            ..Default::default()
        };
        let input = serde_json::from_value(json!({
            "project_id":"default-project", "effect_type":"review", "scope_type":"scene",
            "scope_target_id":"s", "model":"test", "prompt_version":"v1", "input_hash":"hash",
            "scenes":[{"scene_id":"s", "scene_text":"scene", "codex_payload_json":"[]"}],
            "system_prompt":"review"
        }))?;
        let owner = backend
            .prepare_post_effect_send(
                "r",
                input,
                settings.clone(),
                &workspace.to_string_lossy(),
                serde_json::from_value(caller.clone())?,
            )
            .unwrap();
        caller["senderId"] = json!(2);
        let error = backend.send_post_effect_request(owner.clone(), "s".into(), json!({
            "callerIdentity":caller, "messages":[{"role":"system","content":"review"}, {"role":"user","content":"scene"}]
        }), json!(settings), "fixture-key".into()).await.unwrap_err();
        assert_eq!(
            serde_json::from_str::<Value>(&error.reason)?["kind"],
            "permit_rejected"
        );
        let audit = db.read_ai_audit_snapshot("default-project", None, None, None)?;
        assert_eq!(audit.events[1].event_type, "execution.failed");
        assert!(!json!(audit.events).to_string().contains(&owner));
        Ok(())
    }

    #[tokio::test]
    async fn result_methods_reject_an_unregistered_owner() -> anyhow::Result<()> {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&root)?;
        let path = root.to_string_lossy();
        let backend = Backend {
            state: Arc::new(AppState::new(&path, &path)?),
        };
        let owner = "unregistered";
        for error in [
            backend
                .save_post_effect_scene_result(owner.into(), "scene".into(), Value::Null)
                .await
                .unwrap_err(),
            backend
                .finish_post_effect_failure(owner.into(), None, "worker".into(), "failure".into())
                .await
                .unwrap_err(),
            backend
                .append_post_effect_scene_audit(
                    owner.into(),
                    "scene".into(),
                    "raw".into(),
                    Some("model".into()),
                    None,
                )
                .await
                .unwrap_err(),
        ] {
            assert_eq!(
                serde_json::from_str::<Value>(&error.reason)?["kind"],
                "owner_invalid"
            );
            assert!(!error.reason.contains(owner));
        }
        Ok(())
    }

    fn client(
        provider: grimodex_ai::AiProvider,
        key: Option<&str>,
        error: Option<&str>,
    ) -> NodePostEffectAiClient {
        NodePostEffectAiClient::new(
            grimodex_ai::AiSettings {
                provider,
                ..Default::default()
            },
            key.map(str::to_owned),
            error.map(str::to_owned),
        )
    }

    #[test]
    fn required_provider_distinguishes_missing_from_saved_empty_key() {
        let missing = client(grimodex_ai::AiProvider::Anthropic, None, None);
        assert!(missing.resolve_api_key(&missing.settings).is_err());

        let stored_empty = client(grimodex_ai::AiProvider::Anthropic, Some(""), None);
        assert_eq!(
            stored_empty
                .resolve_api_key(&stored_empty.settings)
                .expect("Some empty is still a configured key"),
            ""
        );
    }

    #[test]
    fn no_key_providers_ignore_lookup_error_but_openai_compatible_does_not() {
        for provider in [
            grimodex_ai::AiProvider::Ollama,
            grimodex_ai::AiProvider::Cli,
        ] {
            let c = client(provider, None, Some("broken key store"));
            assert_eq!(c.resolve_api_key(&c.settings).expect("key不要"), "");
        }

        let compatible = client(
            grimodex_ai::AiProvider::OpenaiCompatible,
            None,
            Some("broken key store"),
        );
        assert!(compatible
            .resolve_api_key(&compatible.settings)
            .expect_err("lookup errorはmissingとは異なる")
            .to_string()
            .contains("broken key store"));
    }
}
