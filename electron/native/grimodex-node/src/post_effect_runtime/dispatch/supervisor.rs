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
    participant: WorkspaceParticipant,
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
    state: Weak<AppState>,
    runtime: tokio::runtime::Handle,
    pinned: Pinned,
    epoch: u64,
    exited: AtomicBool,
    transports: AtomicUsize,
    finish_requested: AtomicBool,
    scene_ids: std::sync::OnceLock<Vec<String>>,
}

pub(super) struct Host {
    caller: CallerIdentity,
    life: Arc<Life>,
}

impl DispatchHost for Host {
    type Runtime = Pinned;
    fn pin(&self, _: &str, _: &Caller) -> Result<Pinned, Reject> {
        // new_scoped が同じ開始引数で正規化照合・参加・pin を済ませている。
        Ok(self.life.pinned.clone())
    }
    fn current(&self, _: &Caller, db: &PinnedWorkspaceDb, check: Check) -> Result<(), Reject> {
        let state = self.life.state.upgrade().ok_or(Reject::OwnerInvalid)?;
        let workspace = active_workspace_snapshot(&state.ws).map_err(|_| Reject::OwnerInvalid)?;
        if !Arc::ptr_eq(db, workspace.db())
            || self
                .caller
                .workspace_id
                .as_deref()
                .is_some_and(|id| workspace.path() != std::path::Path::new(id))
            || self.life.epoch != state.post_effect_dispatch.epoch()
        {
            return Err(Reject::OwnerInvalid);
        }
        match check {
            Check::Reply if self.revoked(check) => Err(Reject::OwnerInvalid),
            Check::Reply => Ok(()),
            Check::Dispatch => crate::reauthorize_profile_egress_workspace(
                &state,
                &self.life.pinned.lease,
                Some(&self.caller),
                &workspace,
            )
            .map_err(|_| Reject::PermitRejected),
        }
    }
    fn revoked(&self, check: Check) -> bool {
        let lease = &self.life.pinned.lease;
        match check {
            Check::Dispatch => lease.ensure_open().is_err(),
            Check::Reply => self
                .life
                .state
                .upgrade()
                .is_none_or(|state| !state.profile_egress.accepts_post_effect_reply(lease)),
        }
    }
    fn acquire(&self, _: &Caller) -> Option<Permit> {
        let state = self.life.state.upgrade()?;
        let permit = crate::begin_profile_egress_dispatch(&state, Some(&self.caller)).ok()?;
        Some(Box::new(move || permit.ensure_open().is_ok()))
    }
    fn stop_requested(&self) -> bool {
        #[cfg(test)]
        if let Some(state) = self.life.state.upgrade() {
            if let Some(hook) = state
                .post_effect_dispatch
                .before_record
                .lock()
                .unwrap()
                .take()
            {
                hook();
            }
        }
        self.life
            .state
            .upgrade()
            .is_none_or(|state| self.life.epoch != state.post_effect_dispatch.epoch())
            || self
                .life
                .pinned
                .participant
                .stop_requested()
                .unwrap_or(true)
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
    #[cfg(test)]
    pub(super) before_record: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    lives: Mutex<HashMap<String, Arc<Life>>>,
}

pub(super) struct Transport {
    life: Arc<Life>,
    state: Arc<AppState>,
    owner: String,
}

impl Drop for Transport {
    fn drop(&mut self) {
        let last = self.life.transports.fetch_sub(1, SeqCst) == 1;
        let panic = std::thread::panicking();
        if panic || last && self.life.exited.load(SeqCst) {
            let state = self.state.clone();
            let owner = self.owner.clone();
            self.life.runtime.spawn_blocking(move || {
                if panic {
                    state.post_effect_dispatch.recover(&owner, "worker");
                } else {
                    state.post_effect_dispatch.receipt(&owner);
                }
            });
        }
    }
}

impl Supervisor {
    pub(crate) fn epoch(&self) -> u64 {
        self.epoch.load(SeqCst)
    }

    pub(super) fn advance_epoch(&self) -> u64 {
        self.epoch.fetch_add(1, SeqCst) + 1
    }

    pub(crate) fn stop(&self, state: &AppState) -> (usize, u64) {
        let _stop = self.stop_lock.lock().unwrap_or_else(|e| e.into_inner());
        let epoch = self.advance_epoch();
        let _ = self.registry.abort_all_post_effect_runs(epoch);
        let count = state.post_effect_abort.abort_all();
        // 最後の receipt が既に届いた owner だけを拾う。逆順なら receipt が回収する。
        let pending: Vec<_> = self
            .lives
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|(_, life)| life.exited.load(SeqCst) && life.transports.load(SeqCst) == 0)
            .map(|(owner, life)| (owner.clone(), life.clone()))
            .collect();
        drop(_stop);
        for (owner, life) in pending {
            if let Some(state) = life.state.upgrade() {
                life.runtime
                    .spawn_blocking(move || state.post_effect_dispatch.recover(&owner, "worker"));
            }
        }
        (count, epoch)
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
            participant: scoped._participant.ok_or(Reject::OwnerInvalid)?,
            lease,
        };
        let life = Arc::new(Life {
            state: Arc::downgrade(state),
            runtime: tokio::runtime::Handle::current(),
            pinned,
            epoch,
            exited: false.into(),
            transports: 0.into(),
            finish_requested: false.into(),
            scene_ids: Default::default(),
        });
        let caller = wire::caller(&identity);
        let host = Host {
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
        self.with_life(owner, |life| Ok(life.clone()))
    }

    // 受付確認と加算を、finish・worker 終了による受付の閉鎖と直列化する。
    fn with_life<T>(
        &self,
        owner: &str,
        f: impl FnOnce(&Arc<Life>) -> Result<T, Reject>,
    ) -> Result<T, Reject> {
        let lives = self.lives.lock().unwrap_or_else(|e| e.into_inner());
        f(lives.get(owner).ok_or(Reject::OwnerInvalid)?)
    }

    #[cfg(test)]
    pub(super) fn evidence(&self, owner: &str) -> Option<(bool, usize)> {
        self.life(owner)
            .ok()
            .map(|life| (life.exited.load(SeqCst), life.transports.load(SeqCst)))
    }

    // close 待ちの間に新たな送信・保存で未確定枠を成功に変えない。
    pub(super) fn ensure_scene_open(&self, owner: &str) -> Result<(), Reject> {
        let life = self.life(owner)?;
        if life.finish_requested.load(SeqCst)
            || life.exited.load(SeqCst)
            || life.epoch != self.epoch()
        {
            return Err(Reject::StateChanged);
        }
        Ok(())
    }

    pub(super) fn reserve(state: &Arc<AppState>, owner: &str) -> Result<Transport, Reject> {
        state.post_effect_dispatch.with_life(owner, |life| {
            if life.exited.load(SeqCst) {
                return Err(Reject::OwnerInvalid);
            }
            if life.finish_requested.load(SeqCst) {
                return Err(Reject::StateChanged);
            }
            life.transports.fetch_add(1, SeqCst);
            Ok(Transport {
                life: life.clone(),
                state: state.clone(),
                owner: owner.into(),
            })
        })
    }

    pub(super) fn observe<F, E>(state: Arc<AppState>, owner: String, receipt: F)
    where
        F: Future<Output = Result<String, E>> + Send + 'static,
    {
        // reject・停止要求・時間切れはいずれも handle が終了した証拠ではない。
        tokio::spawn(async move {
            if receipt.await.is_ok_and(|value| value == "exited") {
                tokio::task::spawn_blocking(move || state.post_effect_dispatch.receipt(&owner));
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

    pub(super) fn receipt(&self, owner: &str) {
        let Ok(requested) = self.with_life(owner, |life| {
            life.exited.store(true, SeqCst);
            Ok(life.finish_requested.load(SeqCst))
        }) else {
            return;
        };
        if requested {
            let _ = self.finish(owner, None);
        } else {
            self.recover(owner, "worker");
        }
    }

    pub(super) fn finish(
        &self,
        owner: &str,
        abnormal: Option<wire::Abnormal>,
    ) -> Result<Finished, Reject> {
        let life = self.with_life(owner, |life| {
            if abnormal.is_none() {
                life.finish_requested.store(true, SeqCst);
            }
            Ok(life.clone())
        })?;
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
