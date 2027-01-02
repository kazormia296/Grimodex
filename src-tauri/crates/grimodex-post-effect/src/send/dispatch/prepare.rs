use super::*;
use serde_json::json;

// 単発も入力位置を持たせる。場面数から入口を推測しない。
impl Start {
    fn normalize(
        self,
    ) -> Result<(StartPostEffectRunMultiArgs, bool, bool, Option<String>), Reject> {
        match self {
            Start::Multi(a) => {
                let effect = a.effect_type.as_str();
                let guarded = effect == "impact_review"
                    || (effect == "consistency"
                        && matches!(a.scope_type.as_str(), "folder" | "project"));
                if a.scenes.is_empty()
                    || u32::try_from(a.scenes.len()).is_err()
                    || !matches!(
                        effect,
                        "consistency"
                            | "intra_scene_consistency"
                            | "typo_detection"
                            | "review"
                            | "meta_structure"
                            | "timeline_consistency"
                            | "impact_review"
                    )
                    || effect == "impact_review" && a.source_guard.is_none()
                    || !guarded && a.source_guard.is_some()
                    || a.scope_type == "scene"
                        && a.scenes
                            .iter()
                            .any(|s| Some(&s.scene_id) != a.scope_target_id.as_ref())
                {
                    return Err(InvalidResult);
                }
                Ok((a, true, false, None))
            }
            Start::Single(a) => {
                if a.source_guard.is_some()
                    || a.live
                        && (a.effect_type != "pseudo_comment"
                            || a.scope_type != "scene"
                            || a.scope_target_id.as_deref().is_none_or(str::is_empty))
                {
                    return Err(InvalidResult);
                }
                let version = match a.effect_type.as_str() {
                    "typo_detection" => TYPO_PROMPT_VERSION,
                    "intent_drift" => INTENT_DRIFT_PROMPT_VERSION,
                    "consistency" => CONSISTENCY_PROMPT_VERSION,
                    "intra_scene_consistency" => INTRA_PROMPT_VERSION,
                    "meta_structure" => META_STRUCTURE_PROMPT_VERSION,
                    "review" => REVIEW_PROMPT_VERSION,
                    "pseudo_comment" if a.live => LIVE_PSEUDO_COMMENT_PROMPT_VERSION,
                    "pseudo_comment" => PSEUDO_COMMENT_PROMPT_VERSION,
                    _ => return Err(InvalidResult),
                };
                let scene = ScenePayload {
                    scene_id: a.scope_target_id.clone().unwrap_or_default(),
                    scene_text: a.scene_text,
                    codex_payload_json: a.codex_payload_json,
                };
                Ok((
                    StartPostEffectRunMultiArgs {
                        project_id: a.project_id,
                        effect_type: a.effect_type,
                        scope_type: a.scope_type,
                        scope_target_id: a.scope_target_id,
                        model: a.model,
                        model_override: a.model_override,
                        provider_override: a.provider_override,
                        api_variant_override: a.api_variant_override,
                        endpoint_id_override: a.endpoint_id_override,
                        prompt_version: version.into(),
                        input_hash: a.input_hash,
                        source_guard: None,
                        scenes: vec![scene],
                        system_prompt: a.system_prompt,
                    },
                    false,
                    a.live,
                    a.persona,
                ))
            }
        }
    }
}

impl Route {
    fn resolve(settings: &AiSettings) -> Result<Self, Reject> {
        let resolved = PostEffectAiResolvedRoute::from_settings(settings);
        let destination =
            post_effect_wire::destination(settings).map_err(|_| DestinationMismatch)?;
        let prepared =
            prepare_post_effect_request(settings, "", None, "").map_err(|_| DestinationMismatch)?;
        if resolved.model.trim().is_empty() {
            return Err(DestinationMismatch);
        }
        Ok(Self {
            provider: resolved.provider,
            model: resolved.model,
            api_variant: resolved.api_variant,
            endpoint_id: resolved.endpoint_id,
            destination,
            method: "POST".into(),
            wire_route: prepared.route,
            output_token_limit: prepared.output_token_limit,
        })
    }
}

impl Material {
    pub(super) fn read(
        rt: &impl PostEffectRuntime,
        multi: bool,
        baseline: &Result<CodexVisibility, AppError>,
        context: &PostEffectAuditContext,
        scene: &ScenePayload,
    ) -> Self {
        if multi && scene.scene_text.trim().is_empty() {
            return Self::Empty;
        }
        let original = &scene.codex_payload_json;
        match context.effect_type.as_str() {
            "consistency" if multi => {
                match consistency_scene_codex(rt, &context.project_id, baseline, original) {
                    Ok(replacement) => Self::Send {
                        filtered: replacement.is_some(),
                        codex: Some(replacement.unwrap_or_else(|| original.clone())),
                    },
                    Err(_) => Self::Unavailable,
                }
            }
            "impact_review" if !can_send_impact_scene(rt, &context.project_id, baseline, scene) => {
                Self::ImpactDenied
            }
            "impact_review" | "consistency" => Self::Send {
                codex: Some(original.clone()),
                filtered: false,
            },
            _ => Self::Send {
                codex: None,
                filtered: false,
            },
        }
    }

    pub(super) fn codex(&self) -> Option<&str> {
        match self {
            Self::Send { codex, .. } => codex.as_deref(),
            _ => None,
        }
    }
}

impl Run {
    pub(super) fn plan(&self, i: usize) -> ScenePlan {
        let s = &self.slots[i];
        ScenePlan {
            key: SceneKey {
                index: i as u32,
                scene_id: s.input.scene_id.clone(),
            },
            effect_type: s.context.effect_type.clone(),
            live: self.live,
            system_prompt: self.system.clone(),
            scene_text: s.input.scene_text.clone(),
            codex_content: s.material.codex().map(str::to_owned),
            material_ref: s.version.clone(),
            filtered: matches!(s.material, Material::Send { filtered: true, .. }),
            non_dispatch: match s.material {
                Material::Send { .. } => None,
                Material::Empty => Some("empty_scene"),
                Material::ImpactDenied => Some(Skipped.kind()),
                Material::Unavailable => Some(StateChanged.kind()),
            },
        }
    }
}

fn audit_cache(
    db: PinnedWorkspaceDb,
    id: &str,
    a: &StartPostEffectRunMultiArgs,
    multi: bool,
) -> Result<(), Reject> {
    let context = post_effect_audit_context(
        &db,
        &a.project_id,
        id,
        a.scope_target_id.as_deref().unwrap_or_default(),
        Some(format!("post-effect-cache-{}", Uuid::new_v4())),
    )
    .map_err(|e| Reject::Database(e.into()))?;
    let mut details = json!({
        "requestedModel": a.model,
        "modelOverride": a.model_override,
        "providerOverride": a.provider_override,
        "apiVariantOverride": a.api_variant_override,
        "endpointIdOverride": a.endpoint_id_override,
        "inputHash": a.input_hash,
        "promptVersion": a.prompt_version,
        "effectType": a.effect_type,
    });
    if multi {
        details["sceneCount"] = json!(a.scenes.len());
    }
    append_post_effect_non_execution(
        db,
        context,
        "execution.cache_hit",
        "completed_run_reused",
        None,
        details,
    )
    .map_err(|_| AuditRejected)?;
    Ok(())
}

struct Admission<'a, H: DispatchHost>(&'a Registry<H>);
impl<H: DispatchHost> Drop for Admission<'_, H> {
    fn drop(&mut self) {
        self.0.directory().preparing -= 1;
    }
}

struct Registration<'a, R: PostEffectRuntime> {
    rt: &'a R,
    id: &'a str,
    armed: bool,
}
impl<R: PostEffectRuntime> Drop for Registration<'_, R> {
    fn drop(&mut self) {
        if self.armed {
            finish_failure(self.rt, self.id, StateChanged.message());
            self.rt.clear_abort(self.id);
        }
    }
}

impl<H: DispatchHost> Registry<H> {
    pub fn prepare_post_effect_run(
        &self,
        host: H,
        args: Start,
        expected_workspace_path: &str,
        caller: Caller,
        settings: AiSettings,
    ) -> Result<Prepared, Reject> {
        {
            let mut d = self.directory();
            if d.stopping {
                return Err(PermitRejected);
            }
            d.preparing += 1;
        }
        let _admission = Admission(self);
        if expected_workspace_path.is_empty()
            || caller.sender_id >= 1 << 53
            || caller.caller_epoch >= 1 << 53
        {
            return Err(OwnerInvalid);
        }
        let (a, multi, live, persona) = args.normalize()?;
        if !matches!(a.scope_type.as_str(), "scene" | "folder" | "project") {
            return Err(InvalidResult);
        }
        let rt = host.pin(expected_workspace_path, &caller)?;
        let db = rt.pinned_database().ok_or(OwnerInvalid)?;
        host.current(&caller, &db, Check::Dispatch)
            .map_err(|_| OwnerInvalid)?;
        if multi {
            ensure_multi_scenes_belong_to_project(&rt, &a.project_id, &a.scenes)
                .map_err(Reject::Database)?;
        }
        let baseline = if multi && matches!(a.effect_type.as_str(), "consistency" | "impact_review")
        {
            read_codex_visibility(&rt, &a.project_id)
        } else {
            Ok(CodexVisibility::default())
        };
        let target = a.scope_target_id.as_deref();
        let id = if live {
            create_post_effect_run(
                &rt,
                &a.project_id,
                &a.effect_type,
                &a.scope_type,
                target,
                &a.model,
                &a.prompt_version,
                &a.input_hash,
            )
            .map_err(Reject::Database)?
        } else {
            match ensure_post_effect_run(
                &rt,
                &a.project_id,
                &a.effect_type,
                &a.scope_type,
                target,
                &a.model,
                &a.prompt_version,
                &a.input_hash,
                a.source_guard.as_ref(),
            )
            .map_err(Reject::Database)?
            {
                EnsureRunOutcome::Cached(run_id) => {
                    audit_cache(db, &run_id, &a, multi)?;
                    return Ok(Prepared::Cached { run_id });
                }
                EnsureRunOutcome::Created(id) => id,
            }
        };
        let mut registration = Registration {
            rt: &rt,
            id: &id,
            armed: true,
        };
        rt.bind_abort_database(&id);
        let (model_override, role) = if matches!(
            a.effect_type.as_str(),
            "typo_detection" | "intra_scene_consistency" | "meta_structure"
        ) {
            (None, RoleProviderOverride::default())
        } else {
            (
                a.model_override,
                RoleProviderOverride {
                    provider: a.provider_override,
                    api_variant: a.api_variant_override,
                    endpoint_id: a.endpoint_id_override,
                },
            )
        };
        let settings = apply_model_override(settings, model_override.as_deref(), &role);
        let route = Route::resolve(&settings);
        let mut slots = Vec::with_capacity(a.scenes.len());
        for input in a.scenes {
            let context = post_effect_audit_context(&db, &a.project_id, &id, &input.scene_id, None)
                .map_err(|e| Reject::Database(e.into()))?;
            let material = Material::read(&rt, multi, &baseline, &context, &input);
            if route.is_err() {
                let request = PostEffectAiRequest {
                    model_override: model_override.as_deref(),
                    role_override: &role,
                    system_prompt: &a.system_prompt,
                    codex_content: material.codex(),
                    scene_content: &input.scene_text,
                };
                append_preparation_failure(
                    db.as_ref(),
                    &context,
                    &Uuid::new_v4().to_string(),
                    request,
                    DestinationMismatch.message(),
                )
                .map_err(|_| AuditRejected)?;
            }
            slots.push(Slot {
                input,
                context,
                material,
                version: Uuid::new_v4().to_string(),
                token: String::new(),
                state: State::Pending,
            });
        }
        let route = route?;
        let run = Run {
            settings,
            route: route.clone(),
            system: a.system_prompt,
            model_override,
            role,
            multi,
            live,
            persona,
            baseline,
            slots,
            next_issue: 0,
            next_save: 0,
            stop: None,
            closing: false,
            recovering: false,
            recovery_audit_failed: false,
            finished: false,
        };
        let scenes = (0..run.slots.len()).map(|i| run.plan(i)).collect();
        host.current(&caller, &db, Check::Dispatch)
            .map_err(|_| OwnerInvalid)?;
        let owner = Uuid::new_v4().to_string();
        let mut directory = self.directory();
        if directory.stopping {
            return Err(PermitRejected);
        }
        let signal = {
            let mut binding = rt.abort_registry().lock();
            let signal = tokio::sync::watch::Sender::new(binding.aborted.contains(&id));
            binding.signals.insert(id.clone(), signal.clone());
            signal
        };
        directory.owners.insert(
            owner.clone(),
            Arc::new(Entry {
                id: id.clone(),
                project: a.project_id,
                db,
                caller,
                host,
                rt: rt.clone(),
                stopping: false.into(),
                signal,
                run: Mutex::new(run),
            }),
        );
        registration.armed = false;
        drop(registration);
        Ok(Prepared::Ready {
            run_id: id,
            owner,
            route: Box::new(route),
            scenes,
        })
    }
}
