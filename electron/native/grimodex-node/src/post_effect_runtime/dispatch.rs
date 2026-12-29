//! Main 専用。製品の start/abort や従来の送信・保存口とは別の owner を使う。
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
                    Supervisor::observe(state, owner.clone(), true, worker_exit);
                    json!({
                        "runId":run_id, "fromCache":false, "owner":owner, "route":wire::route(*route),
                        "scenes":scenes.into_iter().map(wire::plan).collect::<Vec<_>>()
                    })
                }
            })
        }).await
    }

    async fn confirm_dispatch<F, E>(
        &self,
        owner: String,
        key: Value,
        envelope: Option<Value>,
        caller: Value,
        step: Value,
        close: Option<F>,
    ) -> napi::Result<Value>
    where
        F: Future<Output = Result<String, E>> + Send + 'static,
    {
        self.dispatch_task(move |state| {
            let supervisor = &state.post_effect_dispatch;
            let caller = wire::caller(&wire::identity(caller)?);
            let key = wire::key(key)?;
            let envelope = envelope.map(wire::envelope).transpose()?;
            let step = match wire::read(step)? {
                wire::Action::Issue if close.is_none() => Step::Issue,
                wire::Action::Consume { authorization } if close.is_some() => {
                    supervisor.reserve(&owner)?;
                    Step::Consume { authorization }
                }
                _ => return Err(Reject::InvalidResult),
            };
            let result = supervisor
                .registry
                .confirm_post_effect_scene_dispatch(&owner, &key, envelope, &caller, step);
            if let Some(close) = close {
                if matches!(result, Ok(Confirmation::DispatchNow)) {
                    Supervisor::observe(state, owner, false, close);
                } else {
                    supervisor.receipt(&owner, false);
                }
            }
            Ok(match result? {
                Confirmation::Authorized { authorization } => {
                    json!({"kind":"authorized", "authorization":authorization})
                }
                Confirmation::DispatchNow => json!({"kind":"dispatch_now"}),
                Confirmation::Refresh { plan } => {
                    json!({"kind":"refresh", "plan":wire::plan(plan)})
                }
                Confirmation::Empty => json!({"kind":"empty"}),
            })
        })
        .await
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

    /// Consume requires a distinct receipt of actual transport completion/close.
    #[napi(
        ts_args_type = "owner: string, key: PostEffectSceneKey, envelope: { route: PostEffectDispatchRoute; materialRef: string; bodyUtf8: string } | null, caller: Parameters<Backend['preparePostEffectRun']>[2], ...action: [step: { kind: 'issue' }] | [step: { kind: 'consume'; authorization: string }, transportClose: Promise<'closed'>]",
        ts_return_type = "Promise<{ kind: 'authorized'; authorization: string } | { kind: 'dispatch_now' } | { kind: 'refresh'; plan: PostEffectScenePlan } | { kind: 'empty' }>"
    )]
    pub async fn confirm_post_effect_scene_dispatch(
        &self,
        owner: String,
        key: Value,
        envelope: Option<Value>,
        caller: Value,
        step: Value,
        transport_close: Option<Promise<String>>,
    ) -> napi::Result<Value> {
        self.confirm_dispatch(owner, key, envelope, caller, step, transport_close)
            .await
    }

    #[napi(
        ts_args_type = "owner: string, key: PostEffectSceneKey, authorization: string, outcome: { kind: 'success'; rawResponse: string; detectedModel: string } | { kind: 'failure'; message: string }",
        ts_return_type = "Promise<{ responseAudited: boolean }>"
    )]
    pub async fn record_post_effect_dispatch_result(
        &self,
        owner: String,
        key: Value,
        authorization: String,
        outcome: Value,
    ) -> napi::Result<Value> {
        self.dispatch_task(move |state| {
            let supervisor = &state.post_effect_dispatch;
            let key = wire::key(key)?;
            let result = supervisor.registry.record_post_effect_dispatch_result(
                &owner,
                &key,
                &authorization,
                wire::outcome(outcome)?,
            );
            supervisor.check(&owner, &key, &result);
            Ok(json!({"responseAudited":result?.response_audited}))
        })
        .await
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
        self.dispatch_task(move |state| {
            let phase = match phase.as_str() {
                "assemble" => Phase::Assemble,
                "parse" => Phase::Parse,
                "save" => Phase::Save,
                "worker" => Phase::Worker,
                _ => return Err(Reject::InvalidResult),
            };
            let key = key.map(wire::key).transpose()?;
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
            let supervisor = &state.post_effect_dispatch;
            let abnormal = abnormal.map(wire::read::<wire::Abnormal>).transpose()?;
            let finish = || {
                supervisor.registry.finish_post_effect_run(
                    &owner,
                    abnormal.as_ref().map(|e| WorkerError {
                        message: e.message.clone(),
                    }),
                )
            };
            let result = match finish() {
                Err(Reject::Database(_) | Reject::StateChanged) => finish(),
                result => result,
            };
            if let Err(error) = &result {
                supervisor.recover(&owner, error.kind());
            }
            let f = result?;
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
