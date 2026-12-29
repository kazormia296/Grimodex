use super::*;
use grimodex_post_effect::send::SendRegistry;

async fn result_task<T: Send + 'static>(
    state: Arc<AppState>,
    task: impl FnOnce(&SendRegistry, &NodePostEffectRuntime) -> Result<T, PostEffectReject>
        + Send
        + 'static,
) -> napi::Result<T> {
    napi::tokio::task::spawn_blocking(move || {
        let runtime = NodePostEffectRuntime::new(state);
        task(&runtime.state.post_effect_sends, &runtime)
    })
    .await
    .map_err(crate::join_err_to_napi)?
    .map_err(rejection)
}

#[napi(object)]
#[derive(Debug)]
pub struct SavedPostEffectScene {
    pub saved_count: u32,
    pub filtered: bool,
}

#[napi]
impl Backend {
    #[napi]
    pub async fn save_post_effect_scene_result(
        &self,
        owner: String,
        scene_key: String,
        parsed: Value,
    ) -> napi::Result<SavedPostEffectScene> {
        result_task(Arc::clone(&self.state), move |registry, runtime| {
            let saved = registry.save_scene_result(runtime, &owner, &scene_key, parsed)?;
            Ok(SavedPostEffectScene {
                saved_count: u32::try_from(saved.saved_count)
                    .map_err(|_| PostEffectReject::InvalidResult)?,
                filtered: saved.filtered,
            })
        })
        .await
    }

    #[napi]
    pub async fn finish_post_effect_failure(
        &self,
        owner: String,
        scene_key: Option<String>,
        kind: String,
        message: String,
    ) -> napi::Result<()> {
        result_task(Arc::clone(&self.state), move |registry, runtime| {
            registry.finish_failure(runtime, &owner, scene_key.as_deref(), &kind, &message)
        })
        .await
    }

    #[napi]
    pub async fn append_post_effect_scene_audit(
        &self,
        owner: String,
        scene_key: String,
        response_text: String,
        detected_model: Option<String>,
        failure_text: Option<String>,
    ) -> napi::Result<()> {
        result_task(Arc::clone(&self.state), move |registry, runtime| {
            registry.append_scene_audit(
                runtime,
                &owner,
                &scene_key,
                &response_text,
                detected_model.as_deref(),
                failure_text.as_deref(),
            )
        })
        .await
    }
}
