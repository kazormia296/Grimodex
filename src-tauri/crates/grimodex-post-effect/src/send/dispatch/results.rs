use super::super::candidates;
use super::*;
use std::panic::{catch_unwind, AssertUnwindSafe};

pub(super) fn credential(key: &str) -> Option<&str> {
    const MIN_KEY_CHARS: usize = 16;
    key.chars().nth(MIN_KEY_CHARS - 1).map(|_| key)
}

impl Run {
    pub(super) fn diagnostic(&self, owner: &str, message: &str) -> AuditDiagnostic {
        self.provider_diagnostic(owner, "", message)
    }

    pub(super) fn provider_diagnostic(
        &self,
        owner: &str,
        api_key: &str,
        message: &str,
    ) -> AuditDiagnostic {
        const MASK: &str = "[REDACTED:credential]";
        let mut diagnostic = AuditDiagnostic::from(message);
        let mut secrets = vec![MASK, owner, self.system.as_str()];
        secrets.extend(credential(api_key));
        for s in &self.slots {
            secrets.extend([s.token.as_str(), &s.version, &s.input.codex_payload_json]);
            let scene = s.input.scene_text.as_str();
            // 前後の空白を除いて 2 文字以下の本文は診断の一部と区別しない。
            if scene.trim().chars().nth(2).is_some() {
                secrets.push(scene);
            }
        }
        secrets.retain(|s| !s.is_empty());
        // 同じ位置では最長の一致を取り、既存の伏字も出力済みの文字も再置換しない。
        let mut rest = diagnostic.message.as_str();
        let mut text = String::with_capacity(rest.len());
        while let Some(ch) = rest.chars().next() {
            if let Some(tail) = secrets
                .iter()
                .filter_map(|s| rest.strip_prefix(*s))
                .min_by_key(|tail| tail.len())
            {
                text.push_str(MASK);
                rest = tail;
            } else {
                text.push(ch);
                rest = &rest[ch.len_utf8()..];
            }
        }
        diagnostic.message = text;
        diagnostic
    }

    pub(super) fn contains_private(&self, owner: &str, text: &str) -> bool {
        text.contains(owner)
            || self.slots.iter().any(|s| {
                text.contains(&s.version) || !s.token.is_empty() && text.contains(&s.token)
            })
    }
}

impl<H: DispatchHost> Entry<H> {
    pub(super) fn scene<T>(
        &self,
        key: &SceneKey,
        f: impl FnOnce(&mut Run, usize) -> Result<T, Reject>,
    ) -> Result<T, Reject> {
        let mut run = self.run.lock().map_err(|_| StateChanged)?;
        let i = run.index(key)?;
        let next = run.next_issue;
        let result = catch_unwind(AssertUnwindSafe(|| f(&mut run, i))).unwrap_or_else(|_| {
            run.stop = Some(StateChanged.message().into());
            let s = &mut run.slots[i];
            if let State::InFlight(d) = &mut s.state {
                d.guard.mark_panic();
            }
            s.state = State::Stop(StateChanged.message().into());
            Err(StateChanged)
        });
        self.drain(&mut run);
        if run.stop.is_some() {
            self.signal.send_replace(true);
        } else if next != run.next_issue {
            self.signal.send_modify(|_| {});
        }
        result
    }

    // 待ちの future が破棄されても受理済みの保存は台帳が所有する。
    pub(super) fn drain(&self, run: &mut Run) {
        while run.next_save < run.slots.len() {
            let i = run.next_save;
            let state = &mut run.slots[i].state;
            if matches!(state, State::Waiting(..)) {
                let State::Waiting(parsed, tx) =
                    std::mem::replace(state, State::Stop(StateChanged.message().into()))
                else {
                    unreachable!()
                };
                let saved = catch_unwind(AssertUnwindSafe(|| self.write(run, i, parsed)));
                match saved {
                    Ok(result) => {
                        run.slots[i].state = match &result {
                            Ok(s) => State::Saved(*s),
                            Err(e) => State::Failed(Phase::Save, e.message().into()),
                        };
                        let _ = tx.send(result);
                    }
                    Err(_) => {
                        run.stop = Some(StateChanged.message().into());
                        let _ = tx.send(Err(StateChanged));
                    }
                }
            } else if !state.terminal() {
                break;
            }
            run.next_save += 1;
        }
    }

    fn write(&self, run: &Run, i: usize, parsed: Save) -> Result<Saved, Reject> {
        self.validate(true, Check::Reply)?;
        let slot = &run.slots[i];
        let scene = &slot.input;
        let context = &slot.context;
        if parsed.effect_type != context.effect_type || parsed.live != run.live {
            return Err(InvalidResult);
        }
        let rows = candidates::rows(&parsed.effect_type, parsed.data)?;
        let model = &run.route.model;
        let persona = run.persona.as_deref();
        let stage = |_: f32, _: &str| {};
        let count = match parsed.effect_type.as_str() {
            "intent_drift" => save_intent_drift_scene(
                &self.rt,
                &self.id,
                &self.project,
                &scene.scene_id,
                &scene.scene_text,
                model,
                &rows,
                stage,
            ),
            "pseudo_comment" if run.live => save_live_pseudo_comment_scene(
                &self.rt,
                &self.id,
                &self.project,
                &scene.scene_id,
                persona,
                model,
                &rows,
                stage,
            ),
            "pseudo_comment" => save_pseudo_comment_scene(
                &self.rt,
                &self.id,
                &self.project,
                &scene.scene_id,
                &scene.scene_text,
                persona,
                model,
                &rows,
                stage,
            ),
            _ => candidates::convert(context, scene, rows, model, slot.material.codex())?.save(
                &self.rt,
                &self.id,
                &self.project,
                scene,
            ),
        }
        .map_err(|e| Reject::Database(e.into()))?;
        Ok(Saved {
            saved_count: u32::try_from(count).map_err(|_| InvalidResult)?,
            filtered: matches!(slot.material, Material::Send { filtered: true, .. }),
        })
    }
}

impl<H: DispatchHost> Registry<H> {
    #[cfg(test)]
    pub(crate) fn record_post_effect_dispatch_result(
        &self,
        owner: &str,
        key: &SceneKey,
        authorization: &str,
        outcome: Outcome,
    ) -> Result<Recorded, Reject> {
        let response_audited =
            match self
                .entry(owner)?
                .record(owner, key, authorization, outcome, "")
            {
                Ok(_) => true,
                Err(ProviderFailed(_)) => false,
                Err(error) => return Err(error),
            };
        Ok(Recorded { response_audited })
    }

    /// 後続の場面の組み立てだけが待機対象。番の更新を逃さないよう判定前に購読する。
    pub async fn wait_for_failure_turn(
        &self,
        owner: &str,
        key: &SceneKey,
        phase: Phase,
        message: &str,
    ) -> Result<(), Reject> {
        if !matches!(phase, Phase::Assemble | Phase::Worker)
            || message.trim().is_empty()
            || message.contains('\0')
        {
            return Ok(());
        }
        let entry = self.entry(owner)?;
        let mut signal = entry.signal.subscribe();
        loop {
            let (entry, key) = (entry.clone(), key.clone());
            let wait = tokio::task::spawn_blocking(move || {
                let run = entry.run.lock().map_err(|_| StateChanged)?;
                let i = run.index(&key)?;
                if !matches!(run.slots[i].state, State::Pending) || i <= run.next_issue {
                    return Ok(false);
                }
                if run.closing || run.stop.is_some() || entry.stopping() || *entry.signal.borrow() {
                    return Err(Cancelled);
                }
                match entry.validate(false, Check::Dispatch) {
                    Ok(()) | Err(PermitRejected) => Ok(true),
                    Err(error) => Err(error),
                }
            })
            .await
            .map_err(|_| StateChanged)??;
            if !wait {
                return Ok(());
            }
            signal.changed().await.map_err(|_| StateChanged)?;
        }
    }

    pub fn record_post_effect_failure(
        &self,
        owner: &str,
        key: Option<&SceneKey>,
        phase: Phase,
        message: &str,
    ) -> Result<(), Reject> {
        let entry = self.entry(owner)?;
        if message.trim().is_empty() || message.contains('\0') {
            return Err(InvalidResult);
        }
        let Some(key) = key else {
            let (mut run, rejection) = match entry.run.lock() {
                Ok(mut run) if !run.finished && phase == Phase::Worker && run.stop.is_none() => {
                    entry.validate(true, Check::Dispatch)?;
                    run.stop = Some(run.diagnostic(owner, message).message);
                    entry.signal.send_replace(true);
                    return Ok(());
                }
                Ok(run) => (run, InvalidResult),
                Err(e) => (e.into_inner(), StateChanged),
            };
            if !run.finished {
                run.recovering = true;
                run.stop.get_or_insert_with(|| rejection.message().into());
                self.finish_locked(owner, &entry, run)?;
            }
            return Err(rejection);
        };
        entry.scene(key, |run, i| {
            let s = &run.slots[i];
            let check = if matches!(s.state, State::Audited) {
                Check::Reply
            } else {
                Check::Dispatch
            };
            let revoked = match entry.validate(true, check) {
                Ok(()) => false,
                Err(PermitRejected) => true,
                Err(error) => return Err(error),
            };
            let diagnostic = run.diagnostic(owner, message);
            match (&s.state, phase) {
                (State::Pending | State::Refresh, Phase::Assemble | Phase::Worker) => {
                    if run.closing || run.stop.is_some() || entry.stopping() {
                        return Err(StateChanged);
                    }
                    if run.multi && entry.rt.is_aborted(&entry.id) {
                        return Err(Cancelled);
                    }
                    if matches!(s.state, State::Pending) {
                        if i != run.next_issue {
                            return Err(InvalidResult);
                        }
                        run.next_issue += 1;
                    }
                    if revoked {
                        return entry.reject(run, i, PermitRejected).map(|_| ());
                    }
                    entry.preparation_failure(run, i, phase, diagnostic)
                }
                (State::Audited, Phase::Parse | Phase::Save | Phase::Worker) => {
                    run.slots[i].state = State::Failed(phase, diagnostic.message);
                    Ok(())
                }
                _ => Err(InvalidResult),
            }
        })
    }

    pub async fn save_post_effect_scene_result(
        &self,
        owner: &str,
        key: &SceneKey,
        parsed: Save,
    ) -> Result<Saved, Reject> {
        let rx = {
            let entry = self.entry(owner)?;
            entry.scene(key, |run, i| {
                if !matches!(run.slots[i].state, State::Audited) {
                    return Err(InvalidResult);
                }
                // 既に順番待ちに入った保存は維持し、中止後の新たな複数場面の受付を閉じる。
                if run.multi && entry.rt.is_aborted(&entry.id) {
                    run.slots[i].state = State::Cancelled { unreported: false };
                    return Err(Cancelled);
                }
                entry.validate(true, Check::Reply)?;
                if run.contains_private(owner, &parsed.data.to_string()) {
                    run.slots[i].state = State::Failed(Phase::Save, InvalidResult.message().into());
                    return Err(InvalidResult);
                }
                let (tx, rx) = oneshot::channel();
                run.slots[i].state = State::Waiting(parsed, tx);
                Ok(rx)
            })?
        };
        rx.await.map_err(|_| StateChanged)?
    }
}
