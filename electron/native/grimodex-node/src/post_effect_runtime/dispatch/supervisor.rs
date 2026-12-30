use super::*;
use grimodex_post_effect::PostEffectAbortRegistry;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::sync::{Mutex, Weak};

// AppState → registry → runtime から AppState に強参照を戻さない。
#[derive(Clone)]
pub(super) struct Pinned {
    db: PinnedWorkspaceDb,
    events: crate::state::EventQueue,
    abort: PostEffectAbortRegistry,
    _participant: WorkspaceParticipant,
    lease: ProfileDispatchPermit,
}

impl PostEffectRuntime for Pinned {
    fn pin_database(&self) -> Result<Self, AppError> {
        Ok(self.clone())
    }
    fn pinned_database(&self) -> Option<PinnedWorkspaceDb> {
        Some(self.db.clone())
    }
    fn with_db<T, F: FnOnce(&Database) -> anyhow::Result<T>>(&self, f: F) -> Result<T, AppError> {
        Ok(f(self.db.db())?)
    }
    fn emit(&self, channel: &str, payload: Value) {
        self.events.emit(channel, payload);
    }
    fn abort_registry(&self) -> &PostEffectAbortRegistry {
        &self.abort
    }
}

pub(super) struct Life {
    pinned: Pinned,
    epoch: u64,
    exited: AtomicBool,
    transports: AtomicUsize,
    finish_requested: AtomicBool,
    scene_ids: std::sync::OnceLock<Vec<String>>,
}

pub(super) struct Host {
    state: Weak<AppState>,
    caller: CallerIdentity,
    life: Arc<Life>,
}

impl DispatchHost for Host {
    type Runtime = Pinned;
    fn pin(&self, _: &str, _: &Caller) -> Result<Pinned, Reject> {
        // new_scoped が同じ開始引数で正規化照合・参加・pin を済ませている。
        Ok(self.life.pinned.clone())
    }
    fn current(&self, _: &Caller, db: &PinnedWorkspaceDb) -> bool {
        let Some(state) = self.state.upgrade() else {
            return false;
        };
        let Ok(workspace) = active_workspace_snapshot(&state.ws) else {
            return false;
        };
        Arc::ptr_eq(db, workspace.db())
            && self
                .caller
                .workspace_id
                .as_deref()
                .is_none_or(|id| workspace.path() == std::path::Path::new(id))
            && crate::reauthorize_profile_egress_workspace(
                &state,
                &self.life.pinned.lease,
                Some(&self.caller),
                &workspace,
            )
            .is_ok()
            && self.life.epoch == state.post_effect_dispatch.epoch()
    }
    fn acquire(&self, _: &Caller) -> Option<Permit> {
        let state = self.state.upgrade()?;
        let permit = crate::begin_profile_egress_dispatch(&state, Some(&self.caller)).ok()?;
        Some(Box::new(move || permit.ensure_open().is_ok()))
    }
    fn transports_closed(&self, _: &str) -> bool {
        self.life.transports.load(SeqCst) == 0
    }
    fn worker_exited(&self, _: &str) -> bool {
        self.life.exited.load(SeqCst)
    }
}

#[derive(Default)]
pub(crate) struct Supervisor {
    pub(super) registry: Registry<Host>,
    epoch: AtomicU64,
    stop_lock: Mutex<()>,
    lives: Mutex<HashMap<String, Arc<Life>>>,
}

impl Supervisor {
    pub(crate) fn epoch(&self) -> u64 {
        self.epoch.load(SeqCst)
    }

    pub(crate) fn stop(&self, state: &AppState) -> (usize, u64) {
        let _stop = self.stop_lock.lock().unwrap_or_else(|e| e.into_inner());
        let epoch = self.epoch.fetch_add(1, SeqCst) + 1;
        let _ = self.registry.abort_all_post_effect_runs(epoch);
        (state.post_effect_abort.abort_all(), epoch)
    }

    pub(crate) fn clear(&self, state: &AppState, epoch: u64) {
        let _stop = self.stop_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.epoch() == epoch
            && self
                .lives
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_empty()
            && (epoch == 0
                || self
                    .registry
                    .clear_abort_all_post_effect_runs(epoch)
                    .is_ok())
        {
            state.post_effect_abort.clear_abort_all();
        }
    }

    pub(super) fn prepare(
        &self,
        state: &Arc<AppState>,
        args: Start,
        path: &str,
        identity: CallerIdentity,
        settings: grimodex_ai::AiSettings,
    ) -> Result<Prepared, Reject> {
        let epoch = self.epoch();
        let lease = crate::begin_profile_egress_dispatch(state, Some(&identity))
            .map_err(|_| Reject::PermitRejected)?;
        let scoped = NodePostEffectRuntime::new_scoped(state.clone(), path, lease.clone())
            .map_err(|_| Reject::OwnerInvalid)?;
        let pinned = Pinned {
            db: scoped.db.ok_or(Reject::OwnerInvalid)?,
            events: state.events.clone(),
            abort: state.post_effect_abort.clone(),
            _participant: scoped._participant.ok_or(Reject::OwnerInvalid)?,
            lease,
        };
        let life = Arc::new(Life {
            pinned,
            epoch,
            exited: false.into(),
            transports: 0.into(),
            finish_requested: false.into(),
            scene_ids: Default::default(),
        });
        let caller = wire::caller(&identity);
        let host = Host {
            state: Arc::downgrade(state),
            caller: identity,
            life: life.clone(),
        };
        let result = self
            .registry
            .prepare_post_effect_run(host, args, path, caller, settings)?;
        if let Prepared::Ready { owner, scenes, .. } = &result {
            life.scene_ids
                .get_or_init(|| scenes.iter().map(|s| s.key.scene_id.clone()).collect());
            self.lives
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(owner.clone(), life);
        }
        Ok(result)
    }

    fn life(&self, owner: &str) -> Result<Arc<Life>, Reject> {
        self.lives
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(owner)
            .cloned()
            .ok_or(Reject::OwnerInvalid)
    }

    #[cfg(test)]
    pub(super) fn evidence(&self, owner: &str) -> Option<(bool, usize)> {
        self.life(owner)
            .ok()
            .map(|life| (life.exited.load(SeqCst), life.transports.load(SeqCst)))
    }

    // close 待ちの間に新たな送信・保存で未確定枠を成功に変えない。
    pub(super) fn ensure_scene_open(&self, owner: &str) -> Result<(), Reject> {
        if self.life(owner)?.finish_requested.load(SeqCst) {
            return Err(Reject::StateChanged);
        }
        Ok(())
    }

    pub(super) fn reserve(&self, owner: &str) -> Result<(), Reject> {
        let life = self.life(owner)?;
        life.transports.fetch_add(1, SeqCst);
        if life.exited.load(SeqCst) {
            self.receipt(owner, false);
            return Err(Reject::OwnerInvalid);
        }
        Ok(())
    }

    pub(super) fn observe<F, E>(state: Arc<AppState>, owner: String, worker: bool, receipt: F)
    where
        F: Future<Output = Result<String, E>> + Send + 'static,
    {
        // reject・停止要求・時間切れはいずれも handle が終了した証拠ではない。
        tokio::spawn(async move {
            let expected = if worker { "exited" } else { "closed" };
            if receipt.await.is_ok_and(|value| value == expected) {
                tokio::task::spawn_blocking(move || {
                    state.post_effect_dispatch.receipt(&owner, worker)
                });
            }
        });
    }

    pub(super) fn check<T>(&self, owner: &str, key: &SceneKey, result: &Result<T, Reject>) {
        // 別場面のキーを使った拒否で、正しい owner の run を停止させない。
        if let Err(error @ (Reject::OwnerInvalid | Reject::StateChanged | Reject::Database(_))) =
            result
        {
            if self.life(owner).is_ok_and(|life| {
                life.scene_ids
                    .get()
                    .and_then(|ids| ids.get(key.index as usize))
                    == Some(&key.scene_id)
            }) {
                self.recover(owner, error.kind());
            }
        }
    }

    pub(super) fn receipt(&self, owner: &str, worker: bool) {
        let Ok(life) = self.life(owner) else { return };
        if worker {
            life.exited.store(true, SeqCst);
        } else {
            life.transports.fetch_sub(1, SeqCst);
        }
        if !life.exited.load(SeqCst) {
            return;
        }
        let closed = life.transports.load(SeqCst) == 0;
        if life.finish_requested.load(SeqCst) {
            if closed {
                // 呼出元が再試行する前に終了した場合も、まず共有台帳で全枠の確定を確認する。
                let _ = self.finish(owner, None);
            }
        } else if worker || closed {
            self.recover(owner, "worker");
        }
    }

    pub(super) fn finish(
        &self,
        owner: &str,
        abnormal: Option<wire::Abnormal>,
    ) -> Result<Finished, Reject> {
        let life = self.life(owner)?;
        if abnormal.is_none() {
            life.finish_requested.store(true, SeqCst);
        }
        let finish = || {
            self.registry.finish_post_effect_run(
                owner,
                abnormal.as_ref().map(|e| WorkerError {
                    message: e.message.clone(),
                }),
            )
        };
        // 判定直後に close が届いても、受領待ちの StateChanged を異常終了に変えない。
        let awaiting_close = abnormal.is_none() && life.transports.load(SeqCst) != 0;
        let result = match finish() {
            Err(Reject::Database(_) | Reject::StateChanged) => finish(),
            result => result,
        };
        match &result {
            Ok(_) => {
                life.finish_requested.store(false, SeqCst);
                self.release_if_ended(owner, &life);
            }
            Err(Reject::StateChanged) if awaiting_close => (),
            // 最後の receipt 後も DB が書けなければ、同じ owner の明示的な finish で再試行する。
            Err(Reject::Database(_)) => (),
            Err(error) => self.recover(owner, error.kind()),
        }
        result
    }

    pub(super) fn recover(&self, owner: &str, reason: &str) {
        let Ok(life) = self.life(owner) else { return };
        let finish = || {
            self.registry.finish_post_effect_run(
                owner,
                Some(WorkerError {
                    message: reason.into(),
                }),
            )
        };
        // 初回は停止理由を固定する。実終了前の StateChanged は最後の receipt で再試行。
        let mut result = finish();
        if !life.exited.load(SeqCst) || life.transports.load(SeqCst) != 0 {
            return;
        }
        if result.is_err() {
            result = finish();
        }
        if !matches!(result, Err(Reject::Database(_) | Reject::StateChanged)) {
            self.release_if_ended(owner, &life);
        }
    }

    fn release_if_ended(&self, owner: &str, life: &Life) {
        if life.exited.load(SeqCst) && life.transports.load(SeqCst) == 0 {
            self.lives
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(owner);
        }
    }
}
