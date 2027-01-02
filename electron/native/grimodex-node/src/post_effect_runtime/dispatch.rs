//! Main 専用。製品の start/abort とは別の owner で Native が送信と監査を担う。
use super::results::SavedPostEffectScene;
use super::*;
use grimodex_post_effect::send::dispatch::*;
use napi::bindgen_prelude::Promise;
use serde_json::json;

mod supervisor;
#[cfg(test)]
mod tests;
mod wire;
pub(crate) use supervisor::Supervisor;

fn send_rejection(error: &Reject, ended: bool) -> napi::Error {
    let message = match error {
        Reject::Database(db) => db.to_string(),
        _ => error.message().to_owned(),
    };
    napi::Error::from_reason(
        json!({"kind":error.kind(),"message":message,"runEnded":ended}).to_string(),
    )
}

impl Backend {
    async fn dispatch_task<T: Send + 'static>(
        &self,
        task: impl FnOnce(Arc<AppState>) -> Result<T, Reject> + Send + 'static,
    ) -> napi::Result<T> {
        let state = self.state.clone();
        tokio::task::spawn_blocking(move || task(state))
            .await
            .map_err(crate::join_err_to_napi)?
            .map_err(rejection)
    }

    async fn prepare_dispatch<F, E>(
        &self,
        args: Value,
        path: String,
        caller: Value,
        settings: Value,
        worker_exit: F,
    ) -> napi::Result<Value>
    where
        F: Future<Output = Result<String, E>> + Send + 'static,
    {
        self.dispatch_task(move |state| {
            let prepared = state.post_effect_dispatch.prepare(
                &state, wire::start(args)?, &path, wire::identity(caller)?, wire::read(settings)?,
            )?;
            Ok(match prepared {
                Prepared::Cached { run_id } => json!({"runId":run_id, "fromCache":true}),
                Prepared::Ready { run_id, owner, route, scenes } => {
                    Supervisor::observe(state, owner.clone(), worker_exit);
                    json!({
                        "runId":run_id, "fromCache":false, "owner":owner, "route":wire::route(*route),
                        "scenes":scenes.into_iter().map(wire::plan).collect::<Vec<_>>()
                    })
                }
            })
        }).await
    }
}

#[napi]
impl Backend {
    /// workerExit resolves only on actual worker exit, not on cancellation or rejection.
    #[napi(
        ts_args_type = "args: { project_id: string; effect_type: string; scope_type: 'scene' | 'folder' | 'project'; scope_target_id?: string | null; model: string; model_override?: string | null; provider_override?: string | null; api_variant_override?: string | null; endpoint_id_override?: string | null; prompt_version: string; input_hash: string; system_prompt: string } & ({ scene_text: string; codex_payload_json: string; persona?: string | null; live?: boolean; scenes?: never } | { scenes: Array<{ scene_id: string; scene_text: string; codex_payload_json: string }>; source_guard?: { kind: 'sqlite_write_clock_v1'; expected_lineage: string; expected_seq: string } | null }), expectedWorkspacePath: string, callerIdentity: { profileId: string; callerId: string; sessionId: string; callerEpoch: number; senderId: number; workspaceId: string | null }, settings: { provider: string; model: string; ollamaEndpoint: string; [setting: string]: unknown }, workerExit: Promise<'exited'>",
        ts_return_type = "Promise<{ runId: string; fromCache: true } | { runId: string; fromCache: false; owner: string; route: PostEffectDispatchRoute; scenes: PostEffectScenePlan[] }>"
    )]
    pub async fn prepare_post_effect_run(
        &self,
        args: Value,
        expected_workspace_path: String,
        caller_identity: Value,
        settings: Value,
        worker_exit: Promise<String>,
    ) -> napi::Result<Value> {
        self.prepare_dispatch(
            args,
            expected_workspace_path,
            caller_identity,
            settings,
            worker_exit,
        )
        .await
    }

    #[napi(
        ts_args_type = "owner: string, key: PostEffectSceneKey, request: { messages: [{ role: 'system'; content: string }, { role: 'user'; content: string }]; callerIdentity: Parameters<Backend['preparePostEffectRun']>[2]; provider?: string; model?: string; endpointId?: string; apiVariant?: string; requestMaxOutputTokens?: number } | null, caller: Parameters<Backend['preparePostEffectRun']>[2], apiKey: string | null, apiKeyError: string | null",
        ts_return_type = "Promise<{ kind: 'empty' } | { kind: 'sent'; rawResponse: string; response: { blocks: Array<{ type: 'text'; content: string } | { type: 'thinking'; content: string; signature?: string; summary?: string } | { type: 'tool_use'; id: string; name: string; input: unknown }>; stopReason: string; inputTokens: number | null; outputTokens: number | null; cacheReadTokens?: number; cacheWriteTokens?: number; citations: Array<{ url: string; title: string; citedText: string; snippet?: string; publishedDate?: string }>; cost: number | null } }>"
    )]
    pub async fn send_post_effect_scene(
        &self,
        owner: String,
        key: Value,
        request: Option<Value>,
        caller: Value,
        api_key: Option<String>,
        api_key_error: Option<String>,
    ) -> napi::Result<Value> {
        let state = self.state.clone();
        // JS 側の待機が消えても、通信を閉じて監査を終えるまでこの task が所有する。
        tokio::spawn(async move {
            let closed = |error| send_rejection(&error, true);
            let _transport = Supervisor::reserve(&state, &owner).map_err(closed)?;
            let caller = wire::caller(&wire::identity(caller).map_err(closed)?);
            let key = wire::key(key).map_err(closed)?;
            let result = state
                .post_effect_dispatch
                .registry
                .send_post_effect_scene(
                    &owner,
                    &key,
                    request,
                    &caller,
                    Credentials {
                        api_key,
                        api_key_error,
                    },
                    SEND_DEADLINE,
                )
                .await;
            let sent = match result {
                Ok(sent) => sent,
                Err(error) => {
                    return Err(tokio::task::spawn_blocking(move || {
                        let supervisor = &state.post_effect_dispatch;
                        let disposition =
                            supervisor.registry.send_disposition(&owner, &key, &error);
                        if matches!(disposition, SendDisposition::Recover) {
                            supervisor.recover(&owner, error.kind());
                        }
                        let ended = !matches!(disposition, SendDisposition::Continue)
                            || supervisor.ensure_scene_open(&owner).is_err();
                        send_rejection(&error, ended)
                    })
                    .await
                    .map_err(|_| closed(Reject::StateChanged))?);
                }
            };
            Ok(match sent {
                SentScene::Empty => json!({"kind":"empty"}),
                SentScene::Sent {
                    raw_response,
                    response,
                } => json!({"kind":"sent", "rawResponse":raw_response, "response":response}),
            })
        })
        .await
        .map_err(|_| send_rejection(&Reject::StateChanged, true))?
    }

    #[napi(
        ts_args_type = "owner: string, key: PostEffectSceneKey | null, phase: 'assemble' | 'parse' | 'save' | 'worker', message: string"
    )]
    pub async fn record_post_effect_failure(
        &self,
        owner: String,
        key: Option<Value>,
        phase: String,
        message: String,
    ) -> napi::Result<()> {
        let phase = match phase.as_str() {
            "assemble" => Phase::Assemble,
            "parse" => Phase::Parse,
            "save" => Phase::Save,
            "worker" => Phase::Worker,
            _ => return Err(rejection(Reject::InvalidResult)),
        };
        let key = key.map(wire::key).transpose().map_err(rejection)?;
        if let Some(key) = &key {
            if let Err(error) = self
                .state
                .post_effect_dispatch
                .registry
                .wait_for_failure_turn(&owner, key, phase, &message)
                .await
            {
                // 待ちの失敗も記録の失敗と同じく回収の判定に通す。通さないと、DB の一時失敗で後ろの場面が止まる。
                let key = key.clone();
                return self
                    .dispatch_task(move |state| {
                        let result: Result<(), Reject> = Err(error);
                        state.post_effect_dispatch.check(&owner, &key, &result);
                        result
                    })
                    .await;
            }
        }
        self.dispatch_task(move |state| {
            let supervisor = &state.post_effect_dispatch;
            let result = supervisor.registry.record_post_effect_failure(
                &owner,
                key.as_ref(),
                phase,
                &message,
            );
            if let Some(key) = key {
                supervisor.check(&owner, &key, &result);
            } else if let Err(error) = &result {
                supervisor.recover(&owner, error.kind());
            }
            result
        })
        .await
    }

    #[napi(
        ts_args_type = "owner: string, key: PostEffectSceneKey, parsed: { effectType: 'review' | 'intent_drift' | 'timeline_consistency'; live: false; data: { findings: Record<string, unknown>[] } } | { effectType: 'pseudo_comment'; live: boolean; data: { comments: Record<string, unknown>[] } } | { effectType: 'typo_detection'; live: false; data: { issues: Record<string, unknown>[] } } | { effectType: 'consistency'; live: false; data: { violations: Record<string, unknown>[] } } | { effectType: 'intra_scene_consistency'; live: false; data: { pairs: Record<string, unknown>[] } } | { effectType: 'impact_review'; live: false; data: { judgments: Record<string, unknown>[] } } | { effectType: 'meta_structure'; live: false; data: { lenses: Record<string, unknown>[] } }"
    )]
    pub async fn save_post_effect_dispatch_scene_result(
        &self,
        owner: String,
        key: Value,
        parsed: Value,
    ) -> napi::Result<SavedPostEffectScene> {
        use std::task::{Context, Poll, Waker};
        // DB に触る初回 poll だけを blocking pool へ渡す。先行場面を待つ
        // oneshot で pool を埋めると、その結果と回収処理を受け付けられなくなる。
        let (pending, first) = self
            .dispatch_task(move |state| {
                let key = wire::key(key)?;
                let parsed = wire::parsed(parsed)?;
                let mut save = Box::pin(async move {
                    let supervisor = &state.post_effect_dispatch;
                    supervisor.ensure_scene_open(&owner)?;
                    let result = supervisor
                        .registry
                        .save_post_effect_scene_result(&owner, &key, parsed)
                        .await;
                    if matches!(result, Err(Reject::OwnerInvalid | Reject::StateChanged)) {
                        supervisor.check(&owner, &key, &result);
                    }
                    result
                });
                let first = save.as_mut().poll(&mut Context::from_waker(Waker::noop()));
                Ok((save, first))
            })
            .await?;
        let saved = match first {
            Poll::Ready(result) => result,
            Poll::Pending => pending.await,
        }
        .map_err(rejection)?;
        Ok(SavedPostEffectScene {
            saved_count: saved.saved_count,
            filtered: saved.filtered,
        })
    }

    #[napi(
        ts_args_type = "owner: string, abnormal?: { message: string } | null",
        ts_return_type = "Promise<{ status: 'completed' | 'failed' | 'cancelled'; annotationCount: number; summary: string | null }>"
    )]
    pub async fn finish_post_effect_run(
        &self,
        owner: String,
        abnormal: Option<Value>,
    ) -> napi::Result<Value> {
        self.dispatch_task(move |state| {
            let abnormal = abnormal.map(wire::read::<wire::Abnormal>).transpose()?;
            let f = state.post_effect_dispatch.finish(&owner, abnormal)?;
            Ok(json!({"status":f.status,"annotationCount":f.annotation_count,"summary":f.summary}))
        })
        .await
    }

    #[napi(
        ts_args_type = "runId: string, projectId: string, caller: Parameters<Backend['preparePostEffectRun']>[2]",
        ts_return_type = "Promise<{ changed: boolean }>"
    )]
    pub async fn request_post_effect_run_abort(
        &self,
        run_id: String,
        project_id: String,
        caller: Value,
    ) -> napi::Result<Value> {
        self.dispatch_task(move |state| {
            let changed = state
                .post_effect_dispatch
                .registry
                .request_post_effect_run_abort(
                    &run_id,
                    &project_id,
                    &wire::caller(&wire::identity(caller)?),
                )?;
            Ok(json!({"changed":changed}))
        })
        .await
    }
}
