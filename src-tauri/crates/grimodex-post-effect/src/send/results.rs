//! 監査が確定した scene だけを、送信時と同じ材料で保存する。
use super::*;
use crate::audit::AuditTerminalGuard;
use crate::{PostEffectAiOutput, SceneResult};
use rusqlite::OptionalExtension;

#[derive(Clone, Copy, Debug)]
pub struct SavedScene {
    pub saved_count: usize,
    pub filtered: bool,
}

pub(super) enum Execution {
    Dispatched {
        id: String,
        capture_state: &'static str,
        limitations: Vec<String>,
        material: Option<String>,
    },
    Audited {
        model: String,
        material: Option<String>,
    },
    SaveFailed,
    Closed,
}

fn validate_message(owner: &str, message: &str) -> Result<(), PostEffectReject> {
    if message.trim().is_empty() || message.contains('\0') || message.contains(owner) {
        return Err(InvalidResult);
    }
    Ok(())
}

impl SendRegistry {
    fn result_run<R: PostEffectRuntime>(
        &self,
        runtime: &R,
        owner: &str,
    ) -> Result<(Arc<Run>, R), PostEffectReject> {
        let run = self
            .0
            .lock()
            .map_err(|_| OwnerInvalid)?
            .get(owner)
            .cloned()
            .ok_or(OwnerInvalid)?;
        let pinned = runtime.pin_database().map_err(|_| OwnerInvalid)?;
        if !pinned
            .pinned_database()
            .is_some_and(|db| Arc::ptr_eq(&run.db, &db))
        {
            return Err(OwnerInvalid);
        }
        // 個別中止の CAS 後も、既に送信した場面の応答を回収する。
        let status: String = run
            .db
            .with_conn(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT status FROM post_effect_runs WHERE id=? AND project_id=?",
                        params![run.id, run.project],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .map_err(|e| Database(e.into()))?
            .ok_or(OwnerInvalid)?;
        if status != "running" && !(status == "cancelled" && run.aborts.is_aborted(&run.id)) {
            return Err(OwnerInvalid);
        }
        if !(run.permit)(None) {
            return Err(PermitRejected);
        }
        Ok((run, pinned))
    }

    pub fn append_scene_audit(
        &self,
        runtime: &impl PostEffectRuntime,
        owner: &str,
        scene_key: &str,
        response_text: &str,
        detected_model: Option<&str>,
        failure_text: Option<&str>,
    ) -> Result<(), PostEffectReject> {
        let (run, _pinned) = self.result_run(runtime, owner)?;
        let scene = run.scenes.get(scene_key).ok_or(OwnerInvalid)?;
        let mut state = scene.execution.try_lock().map_err(|_| OwnerInvalid)?;
        let result = match (failure_text, detected_model) {
            (Some(message), _) => {
                validate_message(owner, message)?;
                Err(message.to_owned())
            }
            (None, Some(model))
                if !model.trim().is_empty()
                    && !model.contains(owner)
                    && !response_text.contains(owner) =>
            {
                Ok(PostEffectAiOutput {
                    raw_response: response_text.into(),
                    detected_model: model.into(),
                })
            }
            _ => return Err(InvalidResult),
        };
        run.append_result(scene, &mut state, result)
    }

    pub fn save_scene_result(
        &self,
        runtime: &impl PostEffectRuntime,
        owner: &str,
        scene_key: &str,
        parsed: Value,
    ) -> Result<SavedScene, PostEffectReject> {
        let (run, pinned) = self.result_run(runtime, owner)?;
        let scene = run.scenes.get(scene_key).ok_or(OwnerInvalid)?;
        let mut state = scene.execution.try_lock().map_err(|_| OwnerInvalid)?;
        let Some(Execution::Audited { model, material }) = state.as_ref() else {
            return Err(OwnerInvalid);
        };
        if parsed.to_string().contains(owner) {
            return Err(InvalidResult);
        }
        let candidates = scene.candidates(parsed, model, material.as_deref())?;
        let filtered = matches!(candidates, SceneResult::Consistency(_, true));
        // 行ごとに確定するため、一部の行が書けた後でも再実行は許さない。
        *state = Some(Execution::SaveFailed);
        let saved_count = candidates
            .save(&pinned, &run.id, &run.project, &scene.input)
            .map_err(|error| Database(error.into()))?;
        let saved = SavedScene {
            saved_count,
            filtered,
        };
        *state = Some(Execution::Closed);
        run.record(Some(scene_key), Ok(saved))?;
        Ok(saved)
    }

    pub fn finish_failure(
        &self,
        runtime: &impl PostEffectRuntime,
        owner: &str,
        scene_key: Option<&str>,
        kind: &str,
        message: &str,
    ) -> Result<(), PostEffectReject> {
        let (run, _pinned) = self.result_run(runtime, owner)?;
        validate_message(owner, message)?;
        let raw_message = message;
        let message = sanitize_provider_error(message);
        let Some(key) = scene_key else {
            if kind != "worker" {
                return Err(InvalidResult);
            }
            let mut results = run.results.lock().map_err(|_| OwnerInvalid)?;
            if results.contains_key(&None) {
                return Err(OwnerInvalid);
            }
            let context = post_effect_audit_context(&run.db, &run.project, &run.id, "", None)
                .map_err(|error| Database(error.into()))?;
            append_rejection(
                &run.db,
                &context,
                &Uuid::new_v4().to_string(),
                &ProviderFailed(message.clone()),
                false,
            )
            .map_err(|_| AuditRejected)?;
            results.insert(None, Err(message));
            return Ok(());
        };
        let scene = run.scenes.get(key).ok_or(OwnerInvalid)?;
        let mut state = scene.execution.try_lock().map_err(|_| OwnerInvalid)?;
        match (kind, state.as_ref()) {
            // parse・保存の失敗は AI 成功の監査を維持して run 集計にだけ渡す。
            ("parse" | "save" | "worker", Some(Execution::Audited { .. }))
            | ("save", Some(Execution::SaveFailed)) => {}
            ("worker", Some(Execution::Dispatched { .. })) => {
                return run.append_result(scene, &mut state, Err(raw_message.to_owned()))
            }
            ("worker", None) => {
                *state = Some(Execution::Closed);
                append_rejection(
                    &run.db,
                    &scene.context,
                    &Uuid::new_v4().to_string(),
                    &ProviderFailed(message.clone()),
                    false,
                )
                .map_err(|_| AuditRejected)?;
            }
            _ => return Err(InvalidResult),
        }
        *state = Some(Execution::Closed);
        run.record(scene_key, Err(message))
    }
}

impl Run {
    fn record(
        &self,
        scene: Option<&str>,
        result: Result<SavedScene, String>,
    ) -> Result<(), PostEffectReject> {
        self.results
            .lock()
            .map_err(|_| OwnerInvalid)?
            .insert(scene.map(str::to_owned), result);
        Ok(())
    }

    fn append_result(
        &self,
        scene: &Scene,
        state: &mut Option<Execution>,
        result: Result<PostEffectAiOutput, String>,
    ) -> Result<(), PostEffectReject> {
        let sent = scene.transport_succeeded.get().ok_or(OwnerInvalid)?;
        if result.is_ok() && !sent {
            return Err(InvalidResult);
        }
        let Some(Execution::Dispatched {
            id,
            capture_state,
            limitations,
            material,
        }) = state
        else {
            return Err(OwnerInvalid);
        };
        let mut guard = AuditTerminalGuard::new(
            self.db.clone(),
            scene.context.clone(),
            std::mem::take(id),
            capture_state,
            std::mem::take(limitations),
        );
        let material = material.take();
        *state = Some(Execution::Closed);
        guard
            .append(result.as_ref().map_err(String::as_str))
            .map_err(|_| AuditRejected)?;
        match result {
            Ok(output) => {
                *state = Some(Execution::Audited {
                    model: output.detected_model,
                    material,
                })
            }
            Err(message) => self.record(
                Some(&scene.input.scene_id),
                Err(sanitize_provider_error(&message)),
            )?,
        }
        Ok(())
    }
}
