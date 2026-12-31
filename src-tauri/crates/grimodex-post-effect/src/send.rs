//! 校閲 worker の内部送信口。開始済み run の権限だけを保持し、鍵は保持しない。
use std::collections::HashMap;
use std::future::pending;
use std::sync::{Arc, Mutex};

use grimodex_ai::{post_effect_wire, AiSettings};
use grimodex_db::{AppError, PinnedWorkspaceDb};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;
use uuid::Uuid;

use super::audit::{
    append_prepared, append_rejection, post_effect_audit_context, sanitize_provider_error,
    PostEffectAuditContext,
};
use super::{
    apply_model_override, can_send_impact_scene, consistency_scene_codex,
    ensure_multi_scenes_belong_to_project, read_codex_visibility, CodexVisibility,
    PostEffectAbortRegistry, PostEffectAiRequest, PostEffectAiResolvedRoute, PostEffectRuntime,
    RoleProviderOverride, ScenePayload, StartPostEffectRunMultiArgs, ABORTED_MESSAGE,
};
use PostEffectReject::*;

mod body;
mod candidates;
pub mod dispatch;
mod results;
use results::Execution;
pub use results::SavedScene;

type Permit = dyn Fn(Option<&Value>) -> bool + Send + Sync;
type SceneOutcomes = HashMap<Option<String>, Result<SavedScene, String>>;

#[derive(Debug)]
pub enum PostEffectReject {
    OwnerInvalid,
    DestinationMismatch,
    BodyNotAuthorized,
    PermitRejected,
    Cancelled,
    Skipped,
    StateChanged,
    AuditRejected,
    InvalidResult,
    ProviderFailed(String),
    Database(AppError),
}

impl PostEffectReject {
    pub fn kind(&self) -> &'static str {
        match self {
            OwnerInvalid => "owner_invalid",
            DestinationMismatch => "destination_mismatch",
            BodyNotAuthorized => "body_not_authorized",
            PermitRejected => "permit_rejected",
            Cancelled => "cancelled",
            Skipped => "impact_settings_check",
            StateChanged => "state_changed",
            AuditRejected => "audit_rejected",
            InvalidResult => "invalid_result",
            ProviderFailed(_) => "provider_failed",
            Database(_) => "database",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            ProviderFailed(message) => message,
            Cancelled => ABORTED_MESSAGE,
            Skipped => "項目の設定を確認できないため、この場面は確認していません",
            _ => self.kind(),
        }
    }
}

#[derive(Default)]
pub struct SendRegistry(Mutex<HashMap<String, Arc<Run>>>);

struct Run {
    id: String,
    db: PinnedWorkspaceDb,
    aborts: PostEffectAbortRegistry,
    settings: AiSettings,
    destination: String,
    project: String,
    system: String,
    model_override: Option<String>,
    role: RoleProviderOverride,
    baseline: Result<CodexVisibility, AppError>,
    scenes: HashMap<String, Scene>,
    permit: Box<Permit>,
    results: Mutex<SceneOutcomes>,
}

struct Scene {
    input: ScenePayload,
    context: PostEffectAuditContext,
    execution: Mutex<Option<Execution>>,
    transport_succeeded: std::sync::OnceLock<bool>,
}

impl SendRegistry {
    /// 呼び出し元は開始時に取得した participant と permit を検査関数に束縛する。
    pub fn prepare(
        &self,
        runtime: &impl PostEffectRuntime,
        run_id: &str,
        input: StartPostEffectRunMultiArgs,
        settings: AiSettings,
        permit: impl Fn(Option<&Value>) -> bool + Send + Sync + 'static,
    ) -> Result<String, PostEffectReject> {
        let db = runtime.pinned_database().ok_or(OwnerInvalid)?;
        let role = RoleProviderOverride {
            provider: input.provider_override,
            api_variant: input.api_variant_override,
            endpoint_id: input.endpoint_id_override,
        };
        let settings = apply_model_override(settings, input.model_override.as_deref(), &role);
        let destination =
            post_effect_wire::destination(&settings).map_err(|_| DestinationMismatch)?;
        ensure_multi_scenes_belong_to_project(runtime, &input.project_id, &input.scenes)
            .map_err(Database)?;
        let mut scenes = HashMap::new();
        for scene in input.scenes {
            let context =
                post_effect_audit_context(&db, &input.project_id, run_id, &scene.scene_id, None)
                    .map_err(|error| Database(error.into()))?;
            if context.effect_type != input.effect_type
                || context.scope_type == "scene"
                    && context.scope_target_id.as_ref() != Some(&scene.scene_id)
                || scenes.contains_key(&scene.scene_id)
            {
                return Err(OwnerInvalid);
            }
            scenes.insert(
                scene.scene_id.clone(),
                Scene {
                    input: scene,
                    context,
                    execution: Mutex::new(None),
                    transport_succeeded: Default::default(),
                },
            );
        }
        let baseline = match input.effect_type.as_str() {
            "impact_review" | "consistency" => read_codex_visibility(runtime, &input.project_id),
            _ => Ok(CodexVisibility::default()),
        };
        let run = Run {
            id: run_id.into(),
            db,
            aborts: runtime.abort_registry().clone(),
            settings,
            destination,
            project: input.project_id,
            system: input.system_prompt,
            model_override: input.model_override,
            role,
            baseline,
            scenes,
            permit: Box::new(permit),
            results: Mutex::default(),
        };
        if !run.running()? {
            return Err(OwnerInvalid);
        }
        let mut runs = self.0.lock().map_err(|_| OwnerInvalid)?;
        if run.scenes.is_empty() || runs.values().any(|r| r.id == run.id) {
            return Err(OwnerInvalid);
        }
        let owner = Uuid::new_v4().to_string();
        runtime.bind_abort_database(run_id);
        runs.insert(owner.clone(), Arc::new(run));
        Ok(owner)
    }

    /// 終端専用。送信中の参照がある間は解除できない。
    pub fn release(&self, owner: &str) -> Result<(), PostEffectReject> {
        let mut runs = self.0.lock().map_err(|_| OwnerInvalid)?;
        let run = runs.get(owner).ok_or(OwnerInvalid)?;
        if Arc::strong_count(run) != 1 || run.running()? {
            return Err(OwnerInvalid);
        }
        run.aborts.clear(&run.id);
        runs.remove(owner);
        Ok(())
    }

    pub async fn send(
        &self,
        runtime: &impl PostEffectRuntime,
        owner: &str,
        scene_key: &str,
        args: Value,
        settings: Value,
        api_key: &str,
    ) -> Result<String, PostEffectReject> {
        let run = self
            .0
            .lock()
            .map_err(|_| OwnerInvalid)?
            .get(owner)
            .cloned()
            .ok_or(OwnerInvalid)?;
        let scene = run.scenes.get(scene_key).ok_or(OwnerInvalid)?;
        let pinned = runtime.pin_database().map_err(|_| OwnerInvalid)?;
        if !pinned
            .pinned_database()
            .is_some_and(|db| Arc::ptr_eq(&run.db, &db))
        {
            return Err(OwnerInvalid);
        }
        let (route, wire) = run.commit(&pinned, scene, args, settings)?;
        let result = post_effect_wire::send(&run.settings, route, api_key, wire, pending())
            .await
            .map_err(|error| {
                let mut message = sanitize_provider_error(&error.to_string());
                for secret in [api_key, owner].into_iter().filter(|s| !s.is_empty()) {
                    message = message.replace(secret, "[REDACTED:credential]");
                }
                ProviderFailed(message)
            });
        // 監査口が通信中や通信失敗後の成功を受け付けないための印。応答は保持しない。
        let _ = scene.transport_succeeded.set(result.is_ok());
        result
    }
}

impl Run {
    /// 行が無い（作品・場面の削除で run の行が消えた）時は、running ではないと扱う。
    fn running(&self) -> Result<bool, PostEffectReject> {
        self.db
            .with_conn(|conn| {
                let status: Option<bool> = conn
                    .query_row(
                        "SELECT status = 'running' FROM post_effect_runs WHERE id = ? AND project_id = ?",
                        params![self.id, self.project],
                        |row| row.get(0),
                    )
                    .optional()?;
                Ok(status.unwrap_or(false))
            })
            .map_err(|error| Database(error.into()))
    }

    fn material(
        &self,
        runtime: &impl PostEffectRuntime,
        scene: &Scene,
    ) -> Result<Option<String>, PostEffectReject> {
        let input = &scene.input;
        match scene.context.effect_type.as_str() {
            "consistency" => consistency_scene_codex(
                runtime,
                &self.project,
                &self.baseline,
                &input.codex_payload_json,
            )
            .map(|replacement| {
                Some(replacement.unwrap_or_else(|| input.codex_payload_json.clone()))
            })
            .map_err(|_| StateChanged),
            "impact_review" => {
                if !can_send_impact_scene(runtime, &self.project, &self.baseline, input) {
                    return Err(Skipped);
                }
                Ok(Some(input.codex_payload_json.clone()))
            }
            _ => Ok(None),
        }
    }

    fn recheck(
        &self,
        runtime: &impl PostEffectRuntime,
        scene: &Scene,
        caller: &Value,
        codex: Option<&str>,
    ) -> Result<(), PostEffectReject> {
        if !(self.permit)(Some(caller)) {
            return Err(PermitRejected);
        }
        if self.aborts.is_aborted(&self.id) {
            return Err(Cancelled);
        }
        let running = self.db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM post_effect_runs r JOIN tree_nodes n ON n.project_id=r.project_id
                  WHERE r.id=? AND r.project_id=? AND r.status='running' AND r.effect_type=? AND n.id=?)",
                params![self.id, self.project, scene.context.effect_type, scene.input.scene_id],
                |row| row.get::<_, bool>(0),
            )?)
        }).map_err(|_| StateChanged)?;
        let current = self.material(runtime, scene);
        if self.aborts.is_aborted(&self.id) {
            return Err(Cancelled);
        }
        if !running || current?.as_deref() != codex {
            return Err(StateChanged);
        }
        Ok(())
    }

    fn commit(
        &self,
        runtime: &impl PostEffectRuntime,
        scene: &Scene,
        args: Value,
        settings: Value,
    ) -> Result<(grimodex_ai::PostEffectRequestRoute, String), PostEffectReject> {
        let mut execution = scene.execution.try_lock().map_err(|_| OwnerInvalid)?;
        if execution.is_some() {
            return Err(OwnerInvalid);
        }
        let settings = serde_json::from_value(settings).map_err(|_| DestinationMismatch)?;
        let settings = apply_model_override(settings, self.model_override.as_deref(), &self.role);
        if settings.provider != self.settings.provider
            || post_effect_wire::destination(&settings).map_err(|_| DestinationMismatch)?
                != self.destination
        {
            return Err(DestinationMismatch);
        }
        let (material, rejection) = match self.material(runtime, scene) {
            Ok(material) => (material, None),
            Err(error) => (None, Some(error)),
        };
        let codex = material.as_deref();
        let checked = body::build(
            args,
            &settings,
            &self.settings,
            &self.system,
            codex,
            &scene.input.scene_text,
        )?;
        let context = &scene.context;
        let id = Uuid::new_v4().to_string();
        let check = || self.recheck(runtime, scene, &checked.caller, codex);
        if let Some(error) = check().err().or(rejection) {
            append_rejection(&self.db, context, &id, &error, false).map_err(|_| AuditRejected)?;
            *execution = Some(Execution::Closed);
            return Err(error);
        }
        let request = PostEffectAiRequest {
            system_prompt: &self.system,
            scene_content: &scene.input.scene_text,
            codex_content: codex,
            model_override: self.model_override.as_deref(),
            role_override: &self.role,
        };
        let route = checked.prepared.route;
        let mut prepared = checked.prepared;
        prepared.body = Value::String(checked.wire.clone());
        let resolved =
            PostEffectAiResolvedRoute::from_settings_and_prepared(&self.settings, prepared);
        let (capture_state, limitations) =
            append_prepared(self.db.as_ref(), context, &id, request, resolved)
                .map_err(|_| AuditRejected)?;
        *execution = Some(Execution::Closed);
        if let Err(error) = check() {
            // dispatched 後に除外へ変化した場合は未着手の skip ではない。
            let error = if matches!(error, Skipped) {
                StateChanged
            } else {
                error
            };
            append_rejection(&self.db, context, &id, &error, true).map_err(|_| AuditRejected)?;
            return Err(error);
        }
        *execution = Some(Execution::Dispatched {
            id,
            capture_state,
            limitations,
            material,
        });
        Ok((route, checked.wire))
    }
}
