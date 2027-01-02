use super::*;

impl<H: DispatchHost> Registry<H> {
    pub fn request_post_effect_run_abort(
        &self,
        run_id: &str,
        project_id: &str,
        caller: &Caller,
    ) -> Result<bool, Reject> {
        let entry = self
            .directory()
            .owners
            .values()
            .find(|e| e.id == run_id && e.project == project_id && &e.caller == caller)
            .cloned()
            .ok_or(OwnerInvalid)?;
        entry
            .host
            // 設定保存後も、送信済みの応答を中止できるようにする。送信許可は発行しない。
            .current(caller, &entry.db, Check::Reply)
            .map_err(|_| OwnerInvalid)?;
        let changed = entry
            .rt
            .request_abort_if(run_id, |binding| {
                if !binding.is_some_and(|db| Arc::ptr_eq(db, &entry.db)) {
                    return Ok(false);
                }
                cancel_running(&entry.db, run_id, project_id)
            })
            .map_err(Reject::Database)?;
        if changed {
            // CAS の lock を解放してから、未送信枠の後ろで待つ保存を起こす。
            let mut run = entry.run.lock().map_err(|_| StateChanged)?;
            if run.multi && !run.finished {
                entry.close_unsent(&mut run, true);
                entry.drain(&mut run);
                if run.recovery_audit_failed {
                    return Err(AuditRejected);
                }
            }
        }
        Ok(changed)
    }

    /// Native の停止中は、まだ開始処理中の登録も拒否し、解除まで受付を閉じる。
    pub fn abort_all_post_effect_runs(&self, epoch: u64) -> Result<usize, Reject> {
        let mut d = self.directory();
        if d.epoch
            .is_some_and(|old| epoch < old || epoch == old && !d.stopping)
        {
            return Err(StateChanged);
        }
        d.epoch = Some(epoch);
        d.stopping = true;
        for entry in d.owners.values() {
            let _binding = entry.rt.abort_registry().lock();
            entry
                .stopping
                .store(true, std::sync::atomic::Ordering::Release);
            entry.signal.send_replace(true);
        }
        Ok(d.owners.len())
    }

    pub fn clear_abort_all_post_effect_runs(&self, epoch: u64) -> Result<(), Reject> {
        let mut d = self.directory();
        if !d.stopping || d.epoch != Some(epoch) || d.preparing != 0 || !d.owners.is_empty() {
            return Err(StateChanged);
        }
        d.stopping = false;
        Ok(())
    }

    pub fn finish_post_effect_run(
        &self,
        owner: &str,
        abnormal: Option<WorkerError>,
    ) -> Result<Finished, Reject> {
        let entry = self.entry(owner)?;
        // poison 後は通常処理に戻さず、終了確認と回収だけを許す。
        let mut run = entry.run.lock().unwrap_or_else(|e| e.into_inner());
        if run.finished {
            return Err(OwnerInvalid);
        }
        if let Some(error) = &abnormal {
            run.recovering = true;
            let diagnostic = run.diagnostic(owner, &error.message);
            run.stop.get_or_insert(diagnostic.message);
        } else {
            entry.host.current(&entry.caller, &entry.db, Check::Reply)?;
        }
        run.recovering |= entry.run.is_poisoned();
        self.finish_locked(owner, &entry, run)
    }

    pub(super) fn finish_locked(
        &self,
        owner: &str,
        entry: &Entry<H>,
        mut run: MutexGuard<'_, Run>,
    ) -> Result<Finished, Reject> {
        if run.recovering || entry.stopping() {
            run.stop
                .get_or_insert_with(|| StateChanged.message().into());
        }
        let cancelled = entry.rt.is_aborted(&entry.id);
        if cancelled || run.stop.is_some() {
            entry.signal.send_replace(true);
            entry.close_unsent(&mut run, cancelled);
        }
        if !entry.host.transports_closed(&entry.id) {
            // 通常 finish で受付が閉じたら先頭場面は来ない。worker 終了までは通信自体は切らない。
            run.closing = true;
            let exited = entry.host.worker_exited(&entry.id);
            entry.signal.send_modify(|stop| *stop |= exited);
            return Err(StateChanged);
        }
        if run.recovering {
            if !entry.host.worker_exited(&entry.id) {
                return Err(StateChanged);
            }
            let mut failed = false;
            for s in &mut run.slots {
                match &mut s.state {
                    State::InFlight(d) => failed |= d.guard.append_fallback().is_err(),
                    State::Audited => (),
                    _ => continue,
                }
                s.state = State::Failed(Phase::Worker, StateChanged.message().into());
            }
            run.recovery_audit_failed |= failed;
        }
        entry.drain(&mut run);
        if run.next_save != run.slots.len() {
            return Err(StateChanged);
        }
        // stop 後、worker と全通信の実終了を確認した最後の試行だけは、失敗行を次回 open に委ねる。
        let final_attempt = entry.stopping() && entry.host.worker_exited(&entry.id);
        let result = entry.terminal(&run);
        if matches!(result, Err(Reject::Database(_))) && !final_attempt {
            return result;
        }
        entry.rt.clear_abort(&entry.id);
        self.directory().owners.remove(owner);
        run.finished = true;
        entry.signal.send_replace(true);
        if run.recovery_audit_failed {
            return Err(AuditRejected);
        }
        result
    }
}

impl<H: DispatchHost> Entry<H> {
    fn close_unsent(&self, run: &mut Run, cancelled: bool) {
        for s in &mut run.slots {
            let audit = match &mut s.state {
                State::Pending | State::Refresh => append_rejection(
                    &self.db,
                    &s.context,
                    &Uuid::new_v4().to_string(),
                    &Cancelled,
                    false,
                ),
                State::Authorized(d, _) => {
                    d.guard
                        .reject_uncalled(if cancelled { &Cancelled } else { &StateChanged })
                }
                _ => continue,
            };
            s.state = if audit.is_err() {
                run.recovery_audit_failed = true;
                run.stop = Some(AuditRejected.message().into());
                State::Stop(AuditRejected.message().into())
            } else {
                State::Cancelled {
                    unreported: cancelled && matches!(s.state, State::Authorized(..)),
                }
            };
        }
    }

    fn terminal(&self, run: &Run) -> Result<Finished, Reject> {
        let mut failures = Vec::new();
        let mut annotation_count = 0;
        let mut saved = 0;
        let mut filtered = false;
        let mut stop = run.stop.clone();
        let mut cancelled = false;
        for s in &run.slots {
            match &s.state {
                State::Saved(value) => {
                    saved += 1;
                    annotation_count += value.saved_count as usize;
                    filtered |= value.filtered;
                }
                State::Failed(phase, message) => {
                    tracing::debug!(phase=?phase,"post-effect scene failed");
                    failures.push((s.input.scene_id.clone(), message.clone()));
                }
                State::Stop(message) => {
                    stop.get_or_insert_with(|| message.clone());
                }
                State::Cancelled { .. } => cancelled = true,
                _ => (),
            }
        }
        // 共有の中止印だけでは DB は running のまま。個別中止の勝敗は終端 CAS に任せる。
        let aborted =
            cancelled && (stop.is_none() || self.stopping() || self.host.stop_requested());
        let outcome = if aborted {
            MultiRunOutcome::Failed(ABORTED_MESSAGE.into())
        } else if let Some(message) = stop {
            MultiRunOutcome::Failed(message)
        } else if !run.multi && !failures.is_empty() {
            MultiRunOutcome::Failed(failures.remove(0).1)
        } else {
            decide_multi_outcome(saved + failures.len(), &failures)
        };
        let (status, summary, done) = match outcome {
            MultiRunOutcome::Completed => ("completed", None, true),
            MultiRunOutcome::CompletedWithFailures(msg) => (
                "failed",
                Some(msg),
                run.slots[0].context.effect_type != "meta_structure",
            ),
            MultiRunOutcome::Failed(msg) => ("failed", Some(msg), false),
        };
        let run_id = &self.id;
        let clear_hash = run.recovering || aborted || (status == "completed" && filtered);
        match claim_terminal(&self.rt, run_id, status, summary.as_deref(), clear_hash) {
            Ok(TerminalClaim::Claimed) => {
                if done {
                    emit_event(
                        &self.rt,
                        "post_effect:done",
                        DoneEvent {
                            run_id,
                            annotation_count,
                            summary: summary.clone(),
                        },
                    );
                } else {
                    emit_event(
                        &self.rt,
                        "post_effect:error",
                        ErrorEvent {
                            run_id,
                            error: summary.clone().unwrap_or_default(),
                        },
                    );
                }
                Ok(Finished {
                    status,
                    annotation_count,
                    summary,
                })
            }
            Ok(TerminalClaim::Cancelled) => {
                emit_cancelled(&self.rt, run_id);
                Ok(Finished {
                    status: "cancelled",
                    annotation_count,
                    summary: None,
                })
            }
            other => {
                emit_terminal_persistence_error(&self.rt, run_id, "完了", StateChanged.message());
                Err(other.err().map(Reject::Database).unwrap_or(StateChanged))
            }
        }
    }
}
