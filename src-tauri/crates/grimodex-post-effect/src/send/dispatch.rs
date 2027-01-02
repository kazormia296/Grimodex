//! 校閲の認可・送信・監査。通信中はロックを持たない。
use crate::*;
use grimodex_ai::{
    post_effect_wire, prepare_post_effect_request, PostEffectOutputTokenLimit,
    PostEffectRequestRoute,
};
use grimodex_db::WorkspaceAuthority;
use tokio::sync::oneshot;

pub use super::PostEffectReject as Reject;
use Reject::*;

mod confirm;
mod finish;
mod native;
mod prepare;
pub use native::{resolve_api_key, Credentials, SendDisposition, SentScene, SEND_DEADLINE};
mod results;

pub type Permit = Box<dyn Fn() -> bool + Send>;

#[derive(Clone, Copy)]
pub enum Check {
    Dispatch,
    Reply,
}

/// 開始元の Native adapter。pin は正規化した workspace と caller を照合し、
/// 参加 lease を保持する。終了判定は停止要求やタイムアウトではなく実際の終了を返す。
pub trait DispatchHost: Send + Sync + 'static {
    type Runtime: PostEffectRuntime;
    fn pin(&self, expected_workspace_path: &str, caller: &Caller) -> Result<Self::Runtime, Reject>;
    fn current(&self, caller: &Caller, db: &PinnedWorkspaceDb, check: Check) -> Result<(), Reject>;
    fn acquire(&self, caller: &Caller) -> Option<Permit>;
    /// 停止の受付から registry への通知までの間も、失効した参加・許可を見落とさない。
    fn stop_requested(&self) -> bool;
    fn revoked(&self, check: Check) -> bool;
    fn transports_closed(&self, run_id: &str) -> bool;
    fn worker_exited(&self, run_id: &str) -> bool;
    #[cfg(test)]
    fn now(&self) -> (tokio::time::Instant, std::time::SystemTime);
    #[cfg(test)]
    fn hold_read(&self) -> bool;
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Caller {
    pub profile_id: String,
    pub caller_id: String,
    pub session_id: String,
    pub caller_epoch: u64,
    pub sender_id: u64,
    pub workspace_id: Option<String>,
}

pub enum Start {
    Single(StartPostEffectRunArgs),
    Multi(StartPostEffectRunMultiArgs),
}

#[derive(Clone, PartialEq, Eq)]
pub struct Route {
    pub provider: String,
    pub model: String,
    pub api_variant: Option<String>,
    pub endpoint_id: Option<String>,
    pub destination: String,
    pub method: String,
    pub wire_route: PostEffectRequestRoute,
    pub output_token_limit: PostEffectOutputTokenLimit,
}

#[derive(Clone)]
pub struct SceneKey {
    pub index: u32,
    pub scene_id: String,
}

pub struct ScenePlan {
    pub key: SceneKey,
    pub effect_type: String,
    pub live: bool,
    pub system_prompt: String,
    pub scene_text: String,
    pub codex_content: Option<String>,
    pub material_ref: String,
    pub filtered: bool,
    pub non_dispatch: Option<&'static str>,
}

pub enum Prepared {
    Cached {
        run_id: String,
    },
    Ready {
        run_id: String,
        owner: String,
        route: Box<Route>,
        scenes: Vec<ScenePlan>,
    },
}

pub(crate) struct Envelope {
    pub route: Route,
    pub material_ref: String,
    pub body_utf8: Vec<u8>,
}

pub(crate) enum Step {
    Issue,
    Consume { authorization: String },
}

pub(crate) enum Confirmation {
    Authorized {
        authorization: String,
    },
    DispatchNow,
    Refresh {
        #[cfg(test)]
        plan: ScenePlan,
    },
    Empty,
}

pub(crate) enum Outcome {
    #[cfg(test)]
    Success(PostEffectAiOutput),
    Reply {
        raw_response: String,
        response: Value,
    },
    Failure {
        message: String,
    },
    Cancelled,
    PermitRevoked,
    Deadline,
}

#[cfg(test)]
pub(crate) struct Recorded {
    pub response_audited: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Assemble,
    RoutePreparation,
    Eligibility,
    PreAudit,
    Permit,
    ProviderCall,
    ResponseAudit,
    Parse,
    Save,
    Worker,
}

pub struct Save {
    pub effect_type: String,
    pub live: bool,
    pub data: Value,
}

#[derive(Clone, Copy)]
pub struct Saved {
    pub saved_count: u32,
    pub filtered: bool,
}

pub struct WorkerError {
    pub message: String,
}

pub struct Finished {
    pub status: &'static str,
    pub annotation_count: usize,
    pub summary: Option<String>,
}

pub struct Registry<H: DispatchHost> {
    directory: Mutex<Directory<H>>,
}

struct Directory<H: DispatchHost> {
    owners: HashMap<String, Arc<Entry<H>>>,
    preparing: usize,
    epoch: Option<u64>,
    stopping: bool,
}

impl<H: DispatchHost> Default for Registry<H> {
    fn default() -> Self {
        Self {
            directory: Mutex::new(Directory {
                owners: HashMap::new(),
                preparing: 0,
                epoch: None,
                stopping: false,
            }),
        }
    }
}

struct Entry<H: DispatchHost> {
    id: String,
    project: String,
    db: PinnedWorkspaceDb,
    caller: Caller,
    host: H,
    rt: H::Runtime,
    stopping: std::sync::atomic::AtomicBool,
    // false の更新は次の番、true は中止・停止・終了。待ち始める前の中止も保持する。
    signal: tokio::sync::watch::Sender<bool>,
    run: Mutex<Run>,
}

struct Run {
    settings: AiSettings,
    route: Route,
    system: String,
    model_override: Option<String>,
    role: RoleProviderOverride,
    multi: bool,
    live: bool,
    persona: Option<String>,
    baseline: Result<CodexVisibility, AppError>,
    slots: Vec<Slot>,
    next_issue: usize,
    next_save: usize,
    stop: Option<String>,
    closing: bool,
    recovering: bool,
    recovery_audit_failed: bool,
    finished: bool,
}

struct Slot {
    input: ScenePayload,
    context: PostEffectAuditContext,
    material: Material,
    version: String,
    token: String,
    state: State,
}

#[derive(PartialEq)]
enum Material {
    Send {
        codex: Option<String>,
        filtered: bool,
    },
    Empty,
    ImpactDenied,
    Unavailable,
}

struct Dispatch {
    #[cfg(test)]
    native: bool,
    permit: Permit,
    guard: AuditTerminalGuard<WorkspaceAuthority>,
}

enum State {
    Pending,
    Refresh,
    Authorized(Box<Dispatch>, Vec<u8>),
    InFlight(Box<Dispatch>),
    Audited,
    Waiting(Save, oneshot::Sender<Result<Saved, Reject>>),
    Saved(Saved),
    Failed(Phase, String),
    Empty,
    Cancelled { unreported: bool },
    Stop(String),
}

impl<H: DispatchHost> Entry<H> {
    fn stopping(&self) -> bool {
        self.stopping.load(std::sync::atomic::Ordering::Acquire)
    }
}

impl State {
    fn terminal(&self) -> bool {
        matches!(
            self,
            Self::Saved(_)
                | Self::Failed(..)
                | Self::Empty
                | Self::Cancelled { .. }
                | Self::Stop(_)
        )
    }
}

impl Run {
    fn index(&self, key: &SceneKey) -> Result<usize, Reject> {
        let i = key.index as usize;
        if self.finished
            || self
                .slots
                .get(i)
                .is_none_or(|s| s.input.scene_id != key.scene_id)
        {
            return Err(OwnerInvalid);
        }
        Ok(i)
    }
}

impl<H: DispatchHost> Registry<H> {
    fn directory(&self) -> MutexGuard<'_, Directory<H>> {
        self.directory.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn entry(&self, owner: &str) -> Result<Arc<Entry<H>>, Reject> {
        self.directory()
            .owners
            .get(owner)
            .cloned()
            .ok_or(OwnerInvalid)
    }
}
