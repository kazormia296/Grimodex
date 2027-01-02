use super::*;

impl<H: DispatchHost> Entry<H> {
    pub(super) fn validate(&self, allow_cancelled: bool, check: Check) -> Result<(), Reject> {
        self.host.current(&self.caller, &self.db, check)?;
        let binding = self.rt.abort_registry().lock();
        if !binding
            .databases
            .get(&self.id)
            .is_some_and(|db| Arc::ptr_eq(db, &self.db))
        {
            return Err(OwnerInvalid);
        }
        let status = self
            .db
            .with_conn(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT status FROM post_effect_runs WHERE id=? AND project_id=?",
                        params![self.id, self.project],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?)
            })
            .map_err(|e| Reject::Database(e.into()))?;
        match status.as_deref() {
            Some("running") => Ok(()),
            Some("cancelled") if allow_cancelled && binding.aborted.contains(&self.id) => Ok(()),
            _ => Err(StateChanged),
        }
    }

    pub(super) fn confirm(
        &self,
        run: &mut Run,
        i: usize,
        envelope: impl FnOnce(&Run) -> Result<Option<Envelope>, Reject>,
        step: Step,
        native: bool,
    ) -> Result<Confirmation, Reject> {
        let s = &run.slots[i];
        let issue = matches!(step, Step::Issue);
        if let State::Cancelled { unreported } = s.state {
            if issue {
                return Err(Cancelled);
            }
            if unreported && matches!(&step,Step::Consume{authorization} if *authorization==s.token)
            {
                run.slots[i].state = State::Cancelled { unreported: false };
                return Err(Cancelled);
            }
            return Err(InvalidResult);
        }
        match step {
            Step::Issue if matches!(s.state, State::Pending) => {
                if run.next_issue != i
                    || run
                        .slots
                        .iter()
                        .filter(|slot| {
                            matches!(
                                slot.state,
                                State::Refresh | State::Authorized(..) | State::InFlight(_)
                            )
                        })
                        .count()
                        >= POST_EFFECT_SCENE_LIMIT
                {
                    return Err(InvalidResult);
                }
                let current = self.host.current(&self.caller, &self.db, Check::Dispatch);
                if matches!(current, Err(OwnerInvalid)) {
                    return Err(OwnerInvalid);
                }
                if run.stop.is_some() || self.stopping() {
                    return Err(StateChanged);
                }
                if self.rt.is_aborted(&self.id) {
                    return Err(Cancelled);
                }
                run.next_issue += 1;
                if let Err(error) = current {
                    return self.reject(run, i, error);
                }
                if run.multi {
                    let total = run.slots.len();
                    emit_event(
                        &self.rt,
                        "post_effect:progress",
                        ProgressEvent {
                            run_id: &self.id,
                            stage: "calling_ai",
                            progress: i as f32 / total as f32 * 0.9,
                            message: Some(&format!("{}/{total}", i + 1)),
                        },
                    );
                }
            }
            Step::Issue if matches!(s.state, State::Refresh) => (),
            Step::Consume { authorization }
                if matches!(s.state, State::Authorized(..)) && s.token == authorization => {}
            _ => return Err(InvalidResult),
        }
        let current = Material::read(&self.rt, run.multi, &run.baseline, &s.context, &s.input);
        let rejection = if self.rt.is_aborted(&self.id) && !self.stopping() {
            Some(Cancelled)
        } else if run.stop.is_some() || self.stopping() {
            Some(StateChanged)
        } else {
            let error = self.validate(run.multi, Check::Dispatch).err();
            if matches!(
                error,
                Some(StateChanged | OwnerInvalid | Reject::Database(_))
            ) {
                run.stop = Some(StateChanged.message().into());
            }
            error
        };
        if let Some(error) = rejection {
            return self.reject(run, i, error);
        }
        if matches!(current, Material::ImpactDenied) || matches!(s.material, Material::ImpactDenied)
        {
            return self.reject(run, i, if issue { Skipped } else { StateChanged });
        }
        if matches!(current, Material::Unavailable) || matches!(s.material, Material::Unavailable) {
            return self.reject(run, i, StateChanged);
        }
        if run.multi || s.context.scope_target_id.is_some() {
            let belongs = self.db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM tree_nodes WHERE id=? AND project_id=?)",
                    params![s.input.scene_id, self.project],
                    |row| row.get::<_, bool>(0),
                )?)
            });
            match belongs {
                Ok(true) => (),
                Ok(false) => return self.reject(run, i, StateChanged),
                Err(error) => return self.reject(run, i, Reject::Database(error.into())),
            }
        }
        let envelope = match envelope(run) {
            Ok(value) => value,
            Err(error) => return self.reject(run, i, error),
        };
        if matches!(current, Material::Empty) {
            if envelope.is_some() {
                return self.reject(run, i, BodyNotAuthorized);
            }
            if append_post_effect_non_execution(
                self.db.clone(),
                s.context.clone(),
                "execution.skipped",
                "empty_scene",
                None,
                serde_json::json!({}),
            )
            .is_err()
            {
                run.slots[i].state = State::Stop(AuditRejected.message().into());
                run.stop = Some(AuditRejected.message().into());
                return Err(AuditRejected);
            }
            run.slots[i].state = State::Empty;
            return Ok(Confirmation::Empty);
        }
        let Some(e) = envelope else {
            return self.reject(run, i, BodyNotAuthorized);
        };
        if e.route != run.route {
            return self.reject(run, i, DestinationMismatch);
        }
        if e.material_ref != s.version {
            return self.reject(run, i, BodyNotAuthorized);
        }
        if current != s.material {
            if !matches!(s.state, State::Pending) {
                return self.reject(run, i, StateChanged);
            }
            let slot = &mut run.slots[i];
            slot.material = current;
            slot.version = Uuid::new_v4().to_string();
            slot.state = State::Refresh;
            return Ok(Confirmation::Refresh {
                #[cfg(test)]
                plan: run.plan(i),
            });
        }
        if issue {
            return self.authorize(run, i, e.body_utf8, native);
        }
        let State::Authorized(d, bytes) = &s.state else {
            return Err(InvalidResult);
        };
        if &e.body_utf8 != bytes {
            return self.reject(run, i, BodyNotAuthorized);
        }
        if !(d.permit)() {
            return self.reject(run, i, PermitRejected);
        }
        // 個別 CAS と最後の状態遷移を同じ lock で直列化する。
        let binding = self.rt.abort_registry().lock();
        if self.stopping() || binding.aborted.contains(&self.id) {
            drop(binding);
            return self.reject(
                run,
                i,
                if self.stopping() {
                    StateChanged
                } else {
                    Cancelled
                },
            );
        }
        let state = &mut run.slots[i].state;
        if let State::Authorized(mut d, _) =
            std::mem::replace(state, State::Cancelled { unreported: false })
        {
            d.guard.mark_called();
            *state = State::InFlight(d);
        }
        Ok(Confirmation::DispatchNow)
    }

    fn authorize(
        &self,
        run: &mut Run,
        i: usize,
        bytes: Vec<u8>,
        native: bool,
    ) -> Result<Confirmation, Reject> {
        let request = run.request(i);
        let Ok(mut prepared) = prepare_post_effect_request(
            &run.settings,
            request.system_prompt,
            request.codex_content,
            request.scene_content,
        ) else {
            return self
                .preparation_failure(
                    run,
                    i,
                    Phase::RoutePreparation,
                    DestinationMismatch.message(),
                )
                .and(Err(DestinationMismatch));
        };
        if prepared.route != run.route.wire_route
            || prepared.output_token_limit != run.route.output_token_limit
            || !std::str::from_utf8(&bytes)
                .is_ok_and(|wire| super::super::body::matches_body(wire, prepared.body.clone()))
        {
            return self.reject(run, i, BodyNotAuthorized);
        }
        if native {
            prepared.body =
                Value::String(String::from_utf8(bytes.clone()).map_err(|_| BodyNotAuthorized)?);
        }
        let context = &run.slots[i].context;
        let execution = Uuid::new_v4().to_string();
        let resolved =
            PostEffectAiResolvedRoute::from_settings_and_prepared(&run.settings, prepared);
        let Ok((capture, limitations)) =
            append_prepared(self.db.as_ref(), context, &execution, request, resolved)
        else {
            run.slots[i].state = State::Failed(Phase::PreAudit, AuditRejected.message().into());
            return Err(AuditRejected);
        };
        let mut guard = AuditTerminalGuard::new(
            self.db.clone(),
            context.clone(),
            execution,
            capture,
            limitations,
        );
        guard.mark_uncalled();
        let Some(permit) = self.host.acquire(&self.caller) else {
            return self.reject_guard(run, i, guard, PermitRejected);
        };
        if !permit()
            || self.stopping()
            || self
                .host
                .current(&self.caller, &self.db, Check::Dispatch)
                .is_err()
        {
            return self.reject_guard(run, i, guard, PermitRejected);
        }
        if self.rt.is_aborted(&self.id) {
            return self.reject_guard(run, i, guard, Cancelled);
        }
        let authorization = Uuid::new_v4().to_string();
        run.slots[i].token = authorization.clone();
        run.slots[i].state = State::Authorized(
            Box::new(Dispatch {
                permit,
                guard,
                #[cfg(test)]
                native,
            }),
            bytes,
        );
        Ok(Confirmation::Authorized { authorization })
    }

    fn reject_guard(
        &self,
        run: &mut Run,
        i: usize,
        mut guard: AuditTerminalGuard<WorkspaceAuthority>,
        error: Reject,
    ) -> Result<Confirmation, Reject> {
        let audit = guard.reject_uncalled(&error);
        run.rejection(i, error, audit, Phase::ResponseAudit)
    }

    pub(super) fn reject(
        &self,
        run: &mut Run,
        i: usize,
        error: Reject,
    ) -> Result<Confirmation, Reject> {
        let slot = &mut run.slots[i];
        if let State::Authorized(d, _) =
            std::mem::replace(&mut slot.state, State::Cancelled { unreported: false })
        {
            return self.reject_guard(run, i, d.guard, error);
        }
        let audit = append_rejection(
            &self.db,
            &slot.context,
            &Uuid::new_v4().to_string(),
            &error,
            false,
        );
        run.rejection(i, error, audit, Phase::PreAudit)
    }

    pub(super) fn preparation_failure(
        &self,
        run: &mut Run,
        i: usize,
        phase: Phase,
        message: impl Into<AuditDiagnostic>,
    ) -> Result<(), Reject> {
        let audit = append_preparation_failure(
            self.db.as_ref(),
            &run.slots[i].context,
            &Uuid::new_v4().to_string(),
            run.request(i),
            message,
        );
        let Ok(message) = audit else {
            run.slots[i].state = State::Failed(Phase::PreAudit, AuditRejected.message().into());
            return Err(AuditRejected);
        };
        run.slots[i].state = State::Failed(phase, message);
        Ok(())
    }
}

impl Run {
    fn request(&self, i: usize) -> PostEffectAiRequest<'_> {
        let s = &self.slots[i];
        PostEffectAiRequest {
            model_override: self.model_override.as_deref(),
            role_override: &self.role,
            system_prompt: &self.system,
            codex_content: s.material.codex(),
            scene_content: &s.input.scene_text,
        }
    }

    fn rejection(
        &mut self,
        i: usize,
        error: Reject,
        audit: anyhow::Result<()>,
        audit_phase: Phase,
    ) -> Result<Confirmation, Reject> {
        let phase = if matches!(error, PermitRejected) {
            Phase::Permit
        } else {
            Phase::Eligibility
        };
        if audit.is_err() {
            if matches!(error, Skipped | Cancelled) {
                self.stop = Some(AuditRejected.message().into());
                self.slots[i].state = State::Stop(AuditRejected.message().into());
            } else {
                self.slots[i].state = State::Failed(audit_phase, AuditRejected.message().into());
            }
            return Err(AuditRejected);
        }
        self.slots[i].state = if matches!(error, Cancelled) {
            State::Cancelled { unreported: false }
        } else {
            State::Failed(phase, error.message().into())
        };
        Err(error)
    }
}

impl<H: DispatchHost> Registry<H> {
    #[cfg(test)]
    pub(crate) fn confirm_post_effect_scene_dispatch(
        &self,
        owner: &str,
        key: &SceneKey,
        envelope: Option<Envelope>,
        caller: &Caller,
        step: Step,
    ) -> Result<Confirmation, Reject> {
        let entry = self.entry(owner)?;
        if caller != &entry.caller {
            return Err(OwnerInvalid);
        }
        entry.scene(key, |run, i| {
            entry.confirm(run, i, |_| Ok(envelope), step, false)
        })
    }
}
