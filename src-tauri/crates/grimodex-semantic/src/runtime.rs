//! Shell-independent semantic command runtime.
//!
//! A shell pins one [`SemanticRequest`] at command start.  The request owns one
//! database `Arc` and one cache epoch `Arc`, so a workspace switch cannot make
//! a long-running read/embed/upsert sequence cross database or cache epochs.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Result};
use grimodex_db::events::EventSink;
use grimodex_db::{Database, PinnedWorkspaceDb};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
#[cfg(feature = "semantic-embedding")]
use serde_json::json;

use crate::chat_index::{collect_chat_index_status, ChatIndexStatus};
use crate::chat_search::ChatSearchCache;
use crate::codex_index::{collect_codex_index_status, CodexIndexStatus};
use crate::codex_search::CodexSearchCache;
use crate::events_index::{collect_events_index_status, EventsIndexStatus};
use crate::events_search::EventsSearchCache;
use crate::index::freshness::{saved_scene, scene_inventory, IndexSpec, SceneKey};
use crate::index::{project_language, IndexStatusReport};
use crate::preview::{slice_context_verified, PreviewContext};
use crate::search::SearchCache;
use crate::spec::spec_for_language;

#[cfg(feature = "semantic-embedding")]
use crate::chat_index::{
    chat_inventory, project_language_for_chat_message, read_chat_message_for_index,
    upsert_scoped_chat_chunk, ChatUpsertOutcome,
};
#[cfg(feature = "semantic-embedding")]
use crate::chat_search::{run_chat_search, ChatSearchHit};
#[cfg(feature = "semantic-embedding")]
use crate::codex_index::{
    list_entry_ids_in_project, project_language_for_codex_entry, read_codex_for_index,
    upsert_codex_chunk, CodexUpsertOutcome,
};
#[cfg(feature = "semantic-embedding")]
use crate::codex_search::{run_codex_search, CodexSearchHit};
#[cfg(feature = "semantic-embedding")]
use crate::download;
#[cfg(feature = "semantic-embedding")]
use crate::embedding::Embedder;
#[cfg(feature = "semantic-embedding")]
use crate::events_index::{
    list_event_ids_in_project, project_language_for_event, read_event_for_index,
    upsert_event_chunk, EventUpsertOutcome,
};
#[cfg(feature = "semantic-embedding")]
use crate::events_search::{run_events_search, EventSearchHit};
#[cfg(feature = "semantic-embedding")]
use crate::index::{
    embed_chunks_cancellable, list_scene_ids_in_project, project_language_for_scene, scene_chunks,
    upsert_scoped_scene_chunks, UpsertOutcome,
};
#[cfg(feature = "semantic-embedding")]
use crate::search::{search_with_repairs, SceneSearchResult};
#[cfg(feature = "semantic-embedding")]
use crate::spec::EmbeddingModelSpec;
#[cfg(feature = "semantic-embedding")]
use std::collections::{HashMap, HashSet};
#[cfg(feature = "semantic-embedding")]
use std::hash::{Hash, Hasher};
#[cfg(feature = "semantic-embedding")]
use std::sync::Condvar;
#[cfg(feature = "semantic-embedding")]
use std::time::{Duration, Instant};

#[cfg(feature = "semantic-embedding")]
#[path = "runtime_embedder_admission.rs"]
mod embedder_admission;
#[cfg(feature = "semantic-embedding")]
use embedder_admission::EmbedderAdmission;

#[cfg(feature = "semantic-embedding")]
#[path = "runtime_audited_query.rs"]
mod audited_query;
#[cfg(feature = "semantic-embedding")]
pub use audited_query::{
    AuditedSemanticQuery, SemanticEmbeddingAuditBinding, SemanticEmbeddingIdentity,
};

#[cfg(feature = "semantic-embedding")]
#[path = "runtime_chat_ir.rs"]
mod chat_ir;
#[cfg(feature = "semantic-embedding")]
pub use chat_ir::{
    ChatIrPrepareOutcome, ChatIrQuery, ChatIrScoreOutcome, ChatIrUnavailable, PendingTerminalAudit,
    TERMINAL_BACKFILL_BUDGET,
};

#[cfg(feature = "semantic-embedding")]
#[path = "runtime_nir1_documents.rs"]
mod nir1_documents;
#[cfg(feature = "semantic-embedding")]
pub use nir1_documents::{Nir1DocumentEmbeddingOutcome, Nir1EmbeddingDocument};

#[cfg(all(test, feature = "semantic-embedding"))]
#[path = "runtime_audited_query_tests.rs"]
mod audited_query_tests;

#[cfg(all(test, feature = "semantic-embedding"))]
#[path = "runtime_nir1_document_tests.rs"]
mod nir1_document_tests;

#[cfg(all(test, feature = "semantic-embedding"))]
#[path = "runtime_chat_ir_tests.rs"]
mod chat_ir_tests;

pub const REINDEX_PROGRESS_EVENT: &str = "semantic:reindex_progress";
pub const MODEL_DOWNLOAD_PROGRESS_EVENT: &str = "semantic:model_download_progress";
const BACKGROUND_CANCELLED_MESSAGE: &str =
    "IPC_DERIVED_CANCELLED: semantic background indexing was cancelled";

#[derive(Debug, Clone)]
pub struct SemanticPaths {
    /// Writable `<appData>/models` directory.
    pub models_root: PathBuf,
    /// Read-only bundled `resources/semantic` directory.
    pub resource_semantic_root: PathBuf,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SemanticReindexProgress {
    pub scene_index: usize,
    pub scene_id: String,
    pub total_scenes: usize,
    pub chunks_indexed: usize,
    pub done: bool,
    /// Backward-compatible discriminator for multi-window/workspace listeners.
    pub project_id: String,
    /// Identifies one frontend-triggered run so stale events cannot mutate a
    /// newer run's toast/progress state.
    pub run_id: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelDownloadProgress {
    pub dir_name: String,
    pub downloaded: u64,
    pub total: u64,
    pub done: bool,
    pub error: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecallKeys {
    pub scenes: Vec<SceneKey>,
    pub messages: Vec<MessageKey>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageKey {
    pub message_id: String,
    pub session_id: String,
    pub content_hash: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedRecall {
    pub scene_ids: Vec<String>,
    pub message_ids: Vec<String>,
    pub repair_scene_ids: Vec<String>,
}

pub struct SemanticCaches {
    pub scene: SearchCache,
    pub codex: CodexSearchCache,
    pub events: EventsSearchCache,
    pub chat: ChatSearchCache,
}

impl Default for SemanticCaches {
    fn default() -> Self {
        Self {
            scene: SearchCache::new(),
            codex: CodexSearchCache::new(),
            events: EventsSearchCache::new(),
            chat: ChatSearchCache::new(),
        }
    }
}

#[derive(Clone)]
pub struct SemanticEpoch {
    generation: u64,
    caches: Arc<SemanticCaches>,
}

impl SemanticEpoch {
    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn caches(&self) -> &SemanticCaches {
        &self.caches
    }
}

#[derive(Clone)]
pub struct SemanticRequest {
    db: PinnedWorkspaceDb,
    epoch: SemanticEpoch,
    operation_id: String,
}

impl SemanticRequest {
    pub fn db(&self) -> &Database {
        self.db.db()
    }

    pub fn database(&self) -> PinnedWorkspaceDb {
        Arc::clone(&self.db)
    }

    pub fn epoch(&self) -> &SemanticEpoch {
        &self.epoch
    }

    pub fn operation_id(&self) -> &str {
        &self.operation_id
    }
}

struct EpochState {
    generation: u64,
    caches: Arc<SemanticCaches>,
}

#[cfg(feature = "semantic-embedding")]
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum ReindexDomain {
    Scene,
    Codex,
    Events,
    Chat,
}

#[cfg(feature = "semantic-embedding")]
#[derive(Clone, Copy, PartialEq, Eq)]
enum SceneIndexMode {
    Automatic,
    Manual,
}

#[cfg(feature = "semantic-embedding")]
#[derive(Clone, Debug, Eq)]
struct FlightKey {
    generation: u64,
    domain: ReindexDomain,
    project_id: String,
}

#[cfg(feature = "semantic-embedding")]
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct ModelIdentity {
    model_id: String,
    embedding_dim: usize,
    chunker_version: String,
    artifact_sha256: String,
}

#[cfg(feature = "semantic-embedding")]
impl ModelIdentity {
    fn for_spec(spec: &EmbeddingModelSpec) -> Self {
        Self {
            model_id: spec.full_model_id(),
            embedding_dim: spec.embedding_dim,
            chunker_version: spec.chunker_version.to_string(),
            artifact_sha256: spec.artifact_sha256.to_string(),
        }
    }
}

#[cfg(feature = "semantic-embedding")]
impl PartialEq for FlightKey {
    fn eq(&self, other: &Self) -> bool {
        self.generation == other.generation
            && self.domain == other.domain
            && self.project_id == other.project_id
    }
}

#[cfg(feature = "semantic-embedding")]
impl Hash for FlightKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.generation.hash(state);
        self.domain.hash(state);
        self.project_id.hash(state);
    }
}

#[cfg(feature = "semantic-embedding")]
#[derive(Clone)]
enum FlightTerminal {
    Completed(std::result::Result<ReindexOutcome, String>),
    Retry,
}

#[cfg(feature = "semantic-embedding")]
#[derive(Clone, Debug, PartialEq, Eq)]
struct ReindexOutcome {
    cancelled: bool,
    chunks_indexed: usize,
    total_items: usize,
    last_item_id: String,
}

#[cfg(feature = "semantic-embedding")]
struct SingleflightCompletion {
    outcome: ReindexOutcome,
    joined_existing: bool,
    leader_run_id: Option<String>,
}

#[cfg(feature = "semantic-embedding")]
struct ReindexFlight {
    result: Mutex<Option<FlightTerminal>>,
    ready: Condvar,
    model: ModelIdentity,
    leader_run_id: Option<String>,
    on_open: bool,
}

#[cfg(feature = "semantic-embedding")]
impl ReindexFlight {
    fn new(model: ModelIdentity, scene_run: Option<(&str, SceneIndexMode)>) -> Self {
        Self {
            result: Mutex::new(None),
            ready: Condvar::new(),
            model,
            leader_run_id: scene_run.map(|(id, _)| id.to_owned()),
            on_open: matches!(scene_run, Some((_, SceneIndexMode::Automatic))),
        }
    }
}

#[cfg(feature = "semantic-embedding")]
fn wait_for_reindex_flight(flight: &ReindexFlight) -> Result<FlightTerminal> {
    let mut result = flight
        .result
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    while result.is_none() {
        result = flight
            .ready
            .wait(result)
            .unwrap_or_else(|poison| poison.into_inner());
    }
    result
        .as_ref()
        .cloned()
        .ok_or_else(|| anyhow!("semantic reindex flight woke without a completion result"))
}

pub struct SemanticRuntime {
    paths: SemanticPaths,
    #[cfg_attr(not(feature = "semantic-embedding"), allow(dead_code))]
    events: Arc<dyn EventSink + Send + Sync>,
    epoch: Mutex<EpochState>,
    #[cfg(feature = "semantic-embedding")]
    reindex_flights: Mutex<HashMap<FlightKey, Arc<ReindexFlight>>>,
    #[cfg(feature = "semantic-embedding")]
    embedders: Mutex<HashMap<&'static str, Embedder>>,
    #[cfg(feature = "semantic-embedding")]
    embedder_admission: EmbedderAdmission,
    #[cfg(feature = "semantic-embedding")]
    downloads_inflight: Mutex<HashSet<&'static str>>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEmbeddings {
    pub model_id: String,
    pub dimension: usize,
    pub vectors: Vec<Vec<f32>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum MemoryEmbeddingError {
    InvalidCount,
    InvalidText,
    InvalidLanguage,
    ModelUnavailable,
    AdmissionTimeout,
    Inference(String),
}

impl std::fmt::Display for MemoryEmbeddingError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidCount => formatter.write_str("MEMORY_EMBED_INVALID_COUNT"),
            Self::InvalidText => formatter.write_str("MEMORY_EMBED_INVALID_TEXT"),
            Self::InvalidLanguage => formatter.write_str("MEMORY_EMBED_INVALID_LANGUAGE"),
            Self::ModelUnavailable => formatter.write_str("MEMORY_EMBED_MODEL_UNAVAILABLE"),
            Self::AdmissionTimeout | Self::Inference(_) => {
                formatter.write_str("MEMORY_EMBED_INFERENCE_FAILED")
            }
        }
    }
}

impl std::error::Error for MemoryEmbeddingError {}

// 値は仮。実測で決める。
#[cfg(feature = "semantic-embedding")]
const MEMORY_EMBED_ADMISSION_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg(feature = "semantic-embedding")]
fn memory_embed_failure_log_kind(error: &MemoryEmbeddingError) -> Option<&'static str> {
    match error {
        MemoryEmbeddingError::AdmissionTimeout => Some("admission_timeout"),
        MemoryEmbeddingError::Inference(_) => Some("other"),
        _ => None,
    }
}

impl SemanticRuntime {
    pub fn new(paths: SemanticPaths, events: Arc<dyn EventSink + Send + Sync>) -> Self {
        Self {
            paths,
            events,
            epoch: Mutex::new(EpochState {
                generation: 0,
                caches: Arc::new(SemanticCaches::default()),
            }),
            #[cfg(feature = "semantic-embedding")]
            reindex_flights: Mutex::new(HashMap::new()),
            #[cfg(feature = "semantic-embedding")]
            embedders: Mutex::new(HashMap::new()),
            #[cfg(feature = "semantic-embedding")]
            embedder_admission: EmbedderAdmission::default(),
            #[cfg(feature = "semantic-embedding")]
            downloads_inflight: Mutex::new(HashSet::new()),
        }
    }

    pub fn paths(&self) -> &SemanticPaths {
        &self.paths
    }

    /// Embed bounded arbitrary text locally with the language's configured ONNX model.
    #[cfg(feature = "semantic-embedding")]
    pub fn memory_embed_texts(
        &self,
        language: &str,
        texts: &[String],
    ) -> std::result::Result<MemoryEmbeddings, MemoryEmbeddingError> {
        let deadline = Instant::now() + MEMORY_EMBED_ADMISSION_TIMEOUT;
        self.memory_embed_texts_within(language, texts, deadline)
    }

    #[cfg(feature = "semantic-embedding")]
    fn memory_embed_texts_within(
        &self,
        language: &str,
        texts: &[String],
        deadline: Instant,
    ) -> std::result::Result<MemoryEmbeddings, MemoryEmbeddingError> {
        use crate::spec::{SPEC_EN, SPEC_JA};
        if !(1..=64).contains(&texts.len()) {
            return Err(MemoryEmbeddingError::InvalidCount);
        }
        if !texts
            .iter()
            .all(|text| !text.is_empty() && text.chars().count() <= 16_384)
        {
            return Err(MemoryEmbeddingError::InvalidText);
        }
        let spec = match language {
            "ja" => &SPEC_JA,
            "en" => &SPEC_EN,
            _ => return Err(MemoryEmbeddingError::InvalidLanguage),
        };
        let vectors = self
            .with_embedder_within(spec, deadline, |embedder| {
                texts
                    .iter()
                    .map(|text| embedder.embed_document(text))
                    .collect::<Result<Vec<_>>>()
            })
            .map_err(|error| {
                if error.to_string().contains("is not installed") {
                    MemoryEmbeddingError::ModelUnavailable
                } else {
                    MemoryEmbeddingError::Inference(error.to_string())
                }
            })
            .and_then(|vectors| vectors.ok_or(MemoryEmbeddingError::AdmissionTimeout))
            .inspect_err(|error| {
                if let Some(kind) = memory_embed_failure_log_kind(error) {
                    eprintln!("memory embed failed: kind={kind}");
                }
            })?;
        Ok(MemoryEmbeddings {
            model_id: spec.full_model_id(),
            dimension: spec.embedding_dim,
            vectors,
        })
    }

    pub fn snapshot_epoch(&self) -> SemanticEpoch {
        let state = self
            .epoch
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        SemanticEpoch {
            generation: state.generation,
            caches: Arc::clone(&state.caches),
        }
    }

    fn current_generation(&self) -> u64 {
        self.epoch
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .generation
    }

    fn request_is_current(&self, request: &SemanticRequest) -> bool {
        self.current_generation() == request.epoch.generation
    }

    fn ensure_background_request_current(&self, request: &SemanticRequest) -> Result<()> {
        if self.request_is_current(request) {
            Ok(())
        } else {
            Err(anyhow!(BACKGROUND_CANCELLED_MESSAGE))
        }
    }

    /// Atomically replace all four caches with a fresh generation.
    ///
    /// Old requests retain their old `Arc<SemanticCaches>`; late puts from an
    /// old task therefore remain unreachable from the new workspace epoch.
    pub fn rotate_workspace_epoch(&self) -> SemanticEpoch {
        let mut state = self
            .epoch
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.generation = state.generation.wrapping_add(1);
        state.caches = Arc::new(SemanticCaches::default());
        SemanticEpoch {
            generation: state.generation,
            caches: Arc::clone(&state.caches),
        }
    }

    /// Cooperatively stop rebuildable semantic indexing work.
    ///
    /// Rotating the epoch makes already-pinned background requests stale and
    /// simultaneously replaces all four derived-data caches. Indexing loops
    /// observe the generation change between items/chunks, discard incomplete
    /// payloads, and the public command returns `IPC_DERIVED_CANCELLED`.
    pub fn semantic_cancel_background(&self) -> u64 {
        self.rotate_workspace_epoch().generation()
    }

    /// Pin a consistent database/cache pair without holding the epoch mutex
    /// while the workspace resolver locks `WorkspaceState::inner`.
    ///
    /// `open_workspace_sync` keeps `switching=true` from DB swap through epoch
    /// rotation.  An epoch change between the two snapshots retries; a DB pin
    /// attempted inside the swap window fails closed through the resolver.
    pub fn pin_request<E>(
        &self,
        mut resolve_database: impl FnMut() -> std::result::Result<PinnedWorkspaceDb, E>,
    ) -> std::result::Result<SemanticRequest, E> {
        loop {
            let epoch = self.snapshot_epoch();
            let db = resolve_database()?;
            if self.current_generation() == epoch.generation {
                return Ok(SemanticRequest {
                    db,
                    epoch,
                    operation_id: uuid::Uuid::new_v4().to_string(),
                });
            }
        }
    }

    #[cfg(feature = "semantic-embedding")]
    fn emit<T: Serialize>(&self, channel: &str, payload: &T) {
        if let Ok(value) = serde_json::to_value(payload) {
            self.events.emit(channel, value);
        }
    }

    #[cfg(feature = "semantic-embedding")]
    #[allow(clippy::too_many_arguments)]
    fn run_reindex_singleflight(
        &self,
        request: &SemanticRequest,
        domain: ReindexDomain,
        project_id: &str,
        requested_spec: &'static EmbeddingModelSpec,
        scene_run: Option<(&str, SceneIndexMode)>,
        mut resolve_current_spec: impl FnMut() -> Result<&'static EmbeddingModelSpec>,
        operation: impl FnOnce(&'static EmbeddingModelSpec) -> Result<ReindexOutcome>,
    ) -> Result<SingleflightCompletion> {
        let key = FlightKey {
            generation: request.epoch.generation,
            domain,
            project_id: project_id.to_string(),
        };
        let mut desired_spec = requested_spec;
        loop {
            let desired_model = ModelIdentity::for_spec(desired_spec);
            let (flight, same_model, leader) = {
                let mut flights = self
                    .reindex_flights
                    .lock()
                    .map_err(|error| anyhow!("semantic reindex registry lock poisoned: {error}"))?;
                match flights.get(&key) {
                    Some(flight) => (Arc::clone(flight), flight.model == desired_model, false),
                    None => {
                        let flight = Arc::new(ReindexFlight::new(desired_model, scene_run));
                        flights.insert(key.clone(), Arc::clone(&flight));
                        (flight, true, true)
                    }
                }
            };

            if !leader {
                let terminal = wait_for_reindex_flight(&flight)?;
                // 起動時の絞り込んだ補完は、手動の全件検査を代行できない。
                let needs_full_scan =
                    flight.on_open && matches!(scene_run, Some((_, SceneIndexMode::Manual)));
                if same_model && !needs_full_scan {
                    match terminal {
                        FlightTerminal::Completed(completed) => {
                            return completed
                                .map(|outcome| SingleflightCompletion {
                                    outcome,
                                    joined_existing: true,
                                    leader_run_id: flight.leader_run_id.clone(),
                                })
                                .map_err(anyhow::Error::msg);
                        }
                        FlightTerminal::Retry => {
                            self.remove_reindex_flight(&key, &flight)?;
                            desired_spec = resolve_current_spec()?;
                            continue;
                        }
                    }
                }

                // A different model or wider scan must run after the prior flight.
                // Re-resolve after waiting so an
                // obsolete queued request adopts the latest project spec.
                self.remove_reindex_flight(&key, &flight)?;
                desired_spec = resolve_current_spec()?;
                continue;
            }

            // The registry label and actual operation spec must be identical.
            // Project language may have changed while this request was queued;
            // publish Retry without consuming the FnOnce operation, then
            // compete again under the freshly resolved identity.
            let current_spec = match resolve_current_spec() {
                Ok(spec) => spec,
                Err(error) => {
                    let message = error.to_string();
                    self.finish_reindex_flight(
                        &key,
                        &flight,
                        FlightTerminal::Completed(Err(message.clone())),
                    )?;
                    return Err(anyhow::Error::msg(message));
                }
            };
            if ModelIdentity::for_spec(current_spec) != flight.model {
                self.finish_reindex_flight(&key, &flight, FlightTerminal::Retry)?;
                desired_spec = current_spec;
                continue;
            }

            let result = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                operation(current_spec)
            })) {
                Ok(result) => result.map_err(|error| error.to_string()),
                Err(payload) => {
                    let detail = payload
                        .downcast_ref::<&str>()
                        .map(|message| (*message).to_string())
                        .or_else(|| payload.downcast_ref::<String>().cloned())
                        .unwrap_or_else(|| "non-string panic payload".to_string());
                    Err(format!("semantic reindex operation panicked: {detail}"))
                }
            };
            self.finish_reindex_flight(&key, &flight, FlightTerminal::Completed(result.clone()))?;
            return result
                .map(|outcome| SingleflightCompletion {
                    outcome,
                    joined_existing: false,
                    leader_run_id: flight.leader_run_id.clone(),
                })
                .map_err(anyhow::Error::msg);
        }
    }

    #[cfg(feature = "semantic-embedding")]
    fn finish_reindex_flight(
        &self,
        key: &FlightKey,
        flight: &ReindexFlight,
        terminal: FlightTerminal,
    ) -> Result<()> {
        {
            let mut slot = flight
                .result
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            *slot = Some(terminal);
            flight.ready.notify_all();
        }
        self.remove_reindex_flight(key, flight)
    }

    #[cfg(feature = "semantic-embedding")]
    fn remove_reindex_flight(&self, key: &FlightKey, flight: &ReindexFlight) -> Result<()> {
        let mut flights = self
            .reindex_flights
            .lock()
            .map_err(|error| anyhow!("semantic reindex registry lock poisoned: {error}"))?;
        if flights
            .get(key)
            .is_some_and(|registered| std::ptr::eq(registered.as_ref(), flight))
        {
            flights.remove(key);
        }
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    fn emit_joined_scene_completion(
        &self,
        completion: &SingleflightCompletion,
        project_id: &str,
        run_id: &str,
    ) {
        if !completion.joined_existing || completion.leader_run_id.as_deref() == Some(run_id) {
            return;
        }
        self.emit(
            REINDEX_PROGRESS_EVENT,
            &SemanticReindexProgress {
                scene_index: completion.outcome.total_items,
                scene_id: completion.outcome.last_item_id.clone(),
                total_scenes: completion.outcome.total_items,
                chunks_indexed: completion.outcome.chunks_indexed,
                done: true,
                project_id: project_id.to_string(),
                run_id: run_id.to_string(),
            },
        );
    }

    // ---------------------------------------------------------------------
    // Feature-independent, DB-only commands.
    // ---------------------------------------------------------------------

    pub fn semantic_index_status(
        &self,
        request: &SemanticRequest,
        project_id: &str,
    ) -> Result<IndexStatusReport> {
        self.scene_status(request, project_id, false)
    }

    pub fn scene_status(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        on_open: bool,
    ) -> Result<IndexStatusReport> {
        let db = request.db();
        let language = project_language(db, project_id)?;
        let spec = spec_for_language(&language);
        let (report, _) = scene_inventory(
            db,
            project_id,
            IndexSpec {
                model: &spec.full_model_id(),
                dim: spec.embedding_dim,
                chunker: spec.chunker_version,
            },
            on_open,
        )?;
        Ok(report)
    }

    pub fn codex_index_status(
        &self,
        request: &SemanticRequest,
        project_id: &str,
    ) -> Result<CodexIndexStatus> {
        let language = project_language(request.db(), project_id)?;
        let spec = spec_for_language(&language);
        collect_codex_index_status(
            request.db(),
            project_id,
            &spec.full_model_id(),
            spec.embedding_dim,
            spec.chunker_version,
        )
    }

    pub fn events_index_status(
        &self,
        request: &SemanticRequest,
        project_id: &str,
    ) -> Result<EventsIndexStatus> {
        let language = project_language(request.db(), project_id)?;
        let spec = spec_for_language(&language);
        collect_events_index_status(
            request.db(),
            project_id,
            &spec.full_model_id(),
            spec.embedding_dim,
            spec.chunker_version,
        )
    }

    pub fn chat_index_status(
        &self,
        request: &SemanticRequest,
        project_id: &str,
    ) -> Result<ChatIndexStatus> {
        let language = project_language(request.db(), project_id)?;
        let spec = spec_for_language(&language);
        collect_chat_index_status(
            request.db(),
            project_id,
            &spec.full_model_id(),
            spec.embedding_dim,
            spec.chunker_version,
        )
    }

    pub fn verify_recall(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        keys: RecallKeys,
    ) -> Result<VerifiedRecall> {
        anyhow::ensure!(
            keys.scenes.len() + keys.messages.len() <= 16,
            "too many recall candidates"
        );
        let db = request.db();
        let spec = spec_for_language(&project_language(db, project_id)?);
        let key = IndexSpec {
            model: &spec.full_model_id(),
            dim: spec.embedding_dim,
            chunker: spec.chunker_version,
        };
        let mut result = VerifiedRecall::default();
        for expected in keys.scenes {
            let id = &expected.scene_id;
            let Some(scene) = saved_scene(db, project_id, id, false, key)? else {
                continue;
            };
            if scene.current.as_ref() == Some(&expected) {
                result.scene_ids.push(id.clone());
            } else if scene.current.is_none()
                && request
                    .epoch
                    .caches
                    .scene
                    .request_repair(project_id, id, &scene.hash)
            {
                result.repair_scene_ids.push(id.clone());
            }
        }
        for expected in keys.messages {
            if let Some(message) =
                crate::chat_index::read_chat_message_for_index(db, &expected.message_id)?
            {
                if message.project_id == project_id
                    && message.session_id == expected.session_id
                    && message.hash == expected.content_hash
                {
                    result.message_ids.push(expected.message_id);
                }
            }
        }
        Ok(result)
    }

    pub fn semantic_chunk_context(
        &self,
        request: &SemanticRequest,
        scene_id: &str,
        char_start: usize,
        char_end: usize,
        padding: usize,
    ) -> Result<PreviewContext> {
        let db = request.db();
        let row: Option<(String, String)> = db.with_conn(|connection| {
            Ok(connection
                .query_row(
                    "SELECT content, title FROM tree_nodes WHERE id = ? AND node_type = 'scene'",
                    params![scene_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?)
        })?;
        let indexed_chunk: Option<String> = db.with_conn(|connection| {
            Ok(connection
                .query_row(
                    "SELECT text FROM scene_chunks \
                     WHERE scene_id = ? AND char_start = ? AND char_end = ?",
                    params![scene_id, char_start as i64, char_end as i64],
                    |row| row.get(0),
                )
                .optional()?)
        })?;
        let Some((content_json, scene_title)) = row else {
            return Ok(PreviewContext {
                before: String::new(),
                chunk: String::new(),
                after: String::new(),
                scene_title: String::new(),
            });
        };
        let document: serde_json::Value = serde_json::from_str(&content_json)
            .map_err(|error| anyhow!("scene content JSON parse error: {error}"))?;
        let plain_text = crate::chunker::extract_paragraph_texts(&document).join("\n");
        Ok(slice_context_verified(
            &plain_text,
            char_start,
            char_end,
            padding,
            scene_title,
            indexed_chunk.as_deref(),
        ))
    }

    pub fn semantic_debug_dump(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        scene_id: Option<&str>,
        limit: Option<usize>,
    ) -> Result<DebugDumpReport> {
        let cap = limit.unwrap_or(200).min(2000);
        let language = project_language(request.db(), project_id)?;
        let spec = spec_for_language(&language);
        let current_model_id = spec.full_model_id();
        let mut report = request.db().with_conn(|connection| {
            let total_chunks = connection.query_row(
                "SELECT COUNT(*) FROM scene_chunks sc \
                 JOIN tree_nodes tn ON tn.id = sc.scene_id \
                 WHERE tn.project_id = ?1 AND (?2 IS NULL OR sc.scene_id = ?2)",
                params![project_id, scene_id],
                |row| row.get::<_, i64>(0),
            )? as usize;
            let mut statement = connection.prepare(
                "SELECT sc.scene_id, COALESCE(tn.title, ''), sc.chunk_index, \
                        sc.char_start, sc.char_end, sc.dialogue_ratio, sc.text, \
                        sc.model_id, sc.embedding_dim, sc.chunker_version, \
                        sc.content_hash, sc.embedding \
                 FROM scene_chunks sc JOIN tree_nodes tn ON tn.id = sc.scene_id \
                 WHERE tn.project_id = ?1 AND (?2 IS NULL OR sc.scene_id = ?2) \
                 ORDER BY sc.scene_id, sc.chunk_index LIMIT ?3",
            )?;
            let rows = statement.query_map(params![project_id, scene_id, cap as i64], |row| {
                let text: String = row.get(6)?;
                let model_id: String = row.get(7)?;
                let embedding_dim: i64 = row.get(8)?;
                let chunker_version: String = row.get(9)?;
                let blob: Vec<u8> = row.get(11)?;
                Ok(DebugChunkRow {
                    scene_id: row.get(0)?,
                    scene_title: row.get(1)?,
                    chunk_index: row.get(2)?,
                    char_start: row.get(3)?,
                    char_end: row.get(4)?,
                    dialogue_ratio: row.get(5)?,
                    text_preview: text.chars().take(140).collect(),
                    model_id: model_id.clone(),
                    embedding_dim,
                    chunker_version: chunker_version.clone(),
                    content_hash: row.get(10)?,
                    embedding_norm: l2_norm_of_f32_le(&blob),
                    is_stale: false,
                })
            })?;
            let chunks = rows.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(DebugDumpReport {
                project_id: project_id.to_string(),
                language,
                current_model_id,
                current_embedding_dim: spec.embedding_dim,
                current_chunker_version: spec.chunker_version.to_string(),
                total_chunks,
                returned_chunks: chunks.len(),
                chunks,
            })
        })?;
        let spec = IndexSpec {
            model: &report.current_model_id,
            dim: spec.embedding_dim,
            chunker: spec.chunker_version,
        };
        for group in report.chunks.chunk_by_mut(|a, b| a.scene_id == b.scene_id) {
            let scene = saved_scene(request.db(), project_id, &group[0].scene_id, true, spec)?;
            for chunk in group {
                chunk.is_stale = !scene.as_ref().is_some_and(|s| {
                    SceneKey {
                        scene_id: chunk.scene_id.clone(),
                        model_id: chunk.model_id.clone(),
                        embedding_dim: chunk.embedding_dim as usize,
                        chunker_version: chunk.chunker_version.clone(),
                        content_hash: chunk.content_hash.clone(),
                    }
                    .matches(&chunk.scene_id, spec, Some(&s.hash))
                        == Some(true)
                });
            }
        }
        Ok(report)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugChunkRow {
    pub scene_id: String,
    pub scene_title: String,
    pub chunk_index: i64,
    pub char_start: i64,
    pub char_end: i64,
    pub dialogue_ratio: f64,
    pub text_preview: String,
    pub model_id: String,
    pub embedding_dim: i64,
    pub chunker_version: String,
    pub content_hash: String,
    pub embedding_norm: f64,
    pub is_stale: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugDumpReport {
    pub project_id: String,
    pub language: String,
    pub current_model_id: String,
    pub current_embedding_dim: usize,
    pub current_chunker_version: String,
    pub total_chunks: usize,
    pub returned_chunks: usize,
    pub chunks: Vec<DebugChunkRow>,
}

fn l2_norm_of_f32_le(blob: &[u8]) -> f64 {
    blob.as_chunks::<4>()
        .0
        .iter()
        .map(|chunk| {
            let value = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]) as f64;
            value * value
        })
        .sum::<f64>()
        .sqrt()
}

#[cfg(feature = "semantic-embedding")]
struct AuditedEmbeddingInput<'a> {
    path_id: &'a str,
    inference_kind: &'a str,
    spec: &'static EmbeddingModelSpec,
    model_artifact_identity: crate::audit::ModelArtifactIdentity,
    tokenizer_identity: crate::audit::TokenizerIdentity,
    raw_text: &'a str,
    model_prefix: &'a str,
    metadata: serde_json::Value,
}

#[cfg(feature = "semantic-embedding")]
fn audited_embedding(
    request: &SemanticRequest,
    project_id: &str,
    input: AuditedEmbeddingInput<'_>,
    inference: impl FnOnce() -> Result<Vec<f32>>,
) -> Result<Vec<f32>> {
    let mut audit = start_embedding_audit(request, project_id, input, true, false)?;
    audit.dispatch_and_run(inference, |embedding| {
        crate::audit::embedding_output_payload(embedding)
    })
}

#[cfg(feature = "semantic-embedding")]
fn start_embedding_audit(
    request: &SemanticRequest,
    project_id: &str,
    input: AuditedEmbeddingInput<'_>,
    tokenizer_may_truncate: bool,
    preflight_before_dispatch: bool,
) -> Result<crate::audit::SemanticAuditSession> {
    let appender: Arc<dyn crate::audit::SemanticAuditAppender> = request.database();
    start_embedding_audit_with_appender(
        appender,
        request,
        project_id,
        input,
        tokenizer_may_truncate,
        preflight_before_dispatch,
    )
}

/// `start_embedding_audit` with the appender chosen by the caller (DR-CHATIR-S1-11:
/// the chat IR query appends through a deadline-bound, waiter-free appender).
#[cfg(feature = "semantic-embedding")]
fn start_embedding_audit_with_appender(
    appender: Arc<dyn crate::audit::SemanticAuditAppender>,
    request: &SemanticRequest,
    project_id: &str,
    input: AuditedEmbeddingInput<'_>,
    tokenizer_may_truncate: bool,
    preflight_before_dispatch: bool,
) -> Result<crate::audit::SemanticAuditSession> {
    use crate::audit::{sha256_hex, SemanticAuditContext, SemanticAuditSession};

    let AuditedEmbeddingInput {
        path_id,
        inference_kind,
        spec,
        model_artifact_identity,
        tokenizer_identity,
        raw_text,
        model_prefix,
        metadata,
    } = input;
    let model_text = format!("{model_prefix}{raw_text}");
    let context = SemanticAuditContext {
        project_id: Some(project_id.to_string()),
        operation_id: request.operation_id().to_string(),
        parent_execution_id: None,
        path_id: path_id.to_string(),
        inference_kind: inference_kind.to_string(),
        model: json!({
            "engine": "onnx-runtime",
            "executionProvider": "cpu",
            "modelId": spec.full_model_id(),
            "artifactSha256": model_artifact_identity.sha256.clone(),
            "artifactIdentity": model_artifact_identity,
            "embeddingDim": spec.embedding_dim,
            "chunkerVersion": spec.chunker_version,
            "maxSequenceTokens": spec.max_seq_len,
            "pooling": format!("{:?}", spec.pooling),
            "needsTokenTypeIds": spec.needs_token_type_ids,
            "tokenizerIdentity": tokenizer_identity,
        }),
        input: json!({
            "rawText": raw_text,
            "rawTextSha256": sha256_hex(raw_text.as_bytes()),
            "rawTextByteLength": raw_text.len(),
            "rawTextCharLength": raw_text.chars().count(),
            "modelPrefix": model_prefix,
            "modelText": model_text,
            "modelTextSha256": sha256_hex(model_text.as_bytes()),
            "modelTextByteLength": model_text.len(),
            "tokenizerAddsSpecialTokens": true,
            "tokenizerMayTruncateAt": tokenizer_may_truncate.then_some(spec.max_seq_len),
        }),
        metadata,
    };
    if preflight_before_dispatch {
        SemanticAuditSession::prepare(appender, context)
    } else {
        SemanticAuditSession::start(appender, context)
    }
}

#[cfg(feature = "semantic-embedding")]
fn audit_non_execution(
    request: &SemanticRequest,
    project_id: Option<&str>,
    event_type: &str,
    reason: &str,
    metadata: serde_json::Value,
) -> Result<()> {
    use crate::audit::{append_semantic_non_execution, SemanticAuditAppender};
    let appender: Arc<dyn SemanticAuditAppender> = request.database();
    append_semantic_non_execution(
        appender,
        project_id,
        request.operation_id(),
        "semantic_embedding_index",
        event_type,
        reason,
        metadata,
    )
    .map(|_| ())
}

#[cfg(feature = "semantic-embedding")]
fn audit_reindex_non_execution(
    request: &SemanticRequest,
    project_id: &str,
    domain: &str,
    completion: &SingleflightCompletion,
) -> Result<()> {
    if completion.joined_existing {
        return audit_non_execution(
            request,
            Some(project_id),
            "execution.cache_hit",
            "joined-existing-semantic-reindex-flight",
            json!({
                "domain": domain,
                "leaderRunId": completion.leader_run_id,
                "chunksIndexed": completion.outcome.chunks_indexed,
                "totalItems": completion.outcome.total_items,
            }),
        );
    }
    if completion.outcome.total_items == 0 {
        return audit_non_execution(
            request,
            Some(project_id),
            "execution.skipped",
            "no-indexable-items",
            json!({ "domain": domain, "chunksIndexed": 0, "totalItems": 0 }),
        );
    }
    Ok(())
}

#[cfg(feature = "semantic-embedding")]
fn embedding_to_le_bytes(embedding: &[f32], expected_dim: usize) -> Result<Vec<u8>> {
    anyhow::ensure!(
        embedding.len() == expected_dim,
        "embedder returned {} dims, expected {}",
        embedding.len(),
        expected_dim
    );
    Ok(embedding
        .iter()
        .flat_map(|value| value.to_le_bytes())
        .collect())
}

// -------------------------------------------------------------------------
// Embedding and download commands.
// -------------------------------------------------------------------------

#[cfg(feature = "semantic-embedding")]
impl SemanticRuntime {
    fn load_embedder(&self, spec: &'static EmbeddingModelSpec) -> Result<Embedder> {
        let directory = download::resolve_model_dir(&self.paths, spec).ok_or_else(|| {
            anyhow!(
                "embedding model '{}' is not installed (checked bundled resource and on-demand model roots); semantic search unavailable — falling back to full-text search",
                spec.dir_name
            )
        })?;
        Embedder::load(
            &directory.join("model_int8.onnx"),
            &directory.join("tokenizer.json"),
            spec,
        )
    }

    fn with_embedder<T>(
        &self,
        spec: &'static EmbeddingModelSpec,
        operation: impl FnOnce(&mut Embedder) -> Result<T>,
    ) -> Result<T> {
        self.embedder_admission
            .foreground(|| self.with_admitted_embedder(spec, operation))
    }

    #[cfg(feature = "semantic-embedding")]
    fn with_embedder_within<T>(
        &self,
        spec: &'static EmbeddingModelSpec,
        deadline: Instant,
        operation: impl FnOnce(&mut Embedder) -> Result<T>,
    ) -> Result<Option<T>> {
        self.embedder_admission
            .foreground_until(deadline, || self.with_admitted_embedder(spec, operation))
    }

    /// Caller holds an admission permit for the complete operation.
    fn with_admitted_embedder<T>(
        &self,
        spec: &'static EmbeddingModelSpec,
        operation: impl FnOnce(&mut Embedder) -> Result<T>,
    ) -> Result<T> {
        let mut embedders = self
            .embedders
            .lock()
            .map_err(|error| anyhow!("embedder lock poisoned: {error}"))?;
        if !embedders.contains_key(spec.dir_name) {
            embedders.insert(spec.dir_name, self.load_embedder(spec)?);
        }
        let embedder = embedders
            .get_mut(spec.dir_name)
            .ok_or_else(|| anyhow!("embedder was not retained after loading"))?;
        operation(embedder)
    }

    pub fn semantic_index_scene(
        &self,
        request: &SemanticRequest,
        expected_project_id: &str,
        scene_id: &str,
    ) -> Result<usize> {
        self.ensure_background_request_current(request)?;
        let project_id = project_id_for_scene(request.db(), scene_id)?
            .filter(|project_id| project_id == expected_project_id)
            .ok_or_else(|| {
                anyhow!(
                    "SEMANTIC_INDEX_AUTHORITY_MISMATCH: scene {scene_id} does not belong to project {expected_project_id}"
                )
            })?;
        let outcome = self.embedder_admission.foreground(|| {
            let language = project_language_for_scene(request.db(), scene_id)?;
            let spec = spec_for_language(&language);
            self.index_scene_admitted(
                request,
                &project_id,
                scene_id,
                SceneIndexMode::Automatic,
                spec,
            )
        })?;
        self.ensure_background_request_current(request)?;
        match outcome {
            Some(UpsertOutcome::Indexed(count)) => {
                request.epoch.caches.scene.invalidate(scene_id)?;
                Ok(count)
            }
            Some(UpsertOutcome::SkippedHashMismatch | UpsertOutcome::SkippedNotScene) => Ok(0),
            None => Err(anyhow!(BACKGROUND_CANCELLED_MESSAGE)),
        }
    }

    fn index_scene_admitted(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        scene_id: &str,
        mode: SceneIndexMode,
        spec: &'static EmbeddingModelSpec,
    ) -> Result<Option<UpsertOutcome>> {
        index_scene(
            request,
            project_id,
            scene_id,
            mode,
            spec,
            || self.request_is_current(request),
            |text| {
                self.with_admitted_embedder(spec, |embedder| {
                    audited_embedding(
                        request,
                        project_id,
                        AuditedEmbeddingInput {
                            path_id: "semantic_embedding_index",
                            inference_kind: "embedding.document",
                            spec,
                            model_artifact_identity: embedder.model_artifact_identity().clone(),
                            tokenizer_identity: embedder.tokenizer_identity().clone(),
                            raw_text: text,
                            model_prefix: spec.document_prefix,
                            metadata: json!({ "domain": "scene", "sceneId": scene_id }),
                        },
                        || embedder.embed_document(text),
                    )
                })
            },
        )
    }

    /// 旧シェルの検索結果は配列のまま維持する。
    pub fn semantic_search(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        query: &str,
        limit: usize,
        scene_scope: Option<&str>,
        description_mode: Option<bool>,
    ) -> Result<Vec<crate::search::SearchHit>> {
        Ok(self
            .semantic_search_with_repairs(
                request,
                project_id,
                query,
                limit,
                scene_scope,
                description_mode,
            )?
            .hits)
    }

    pub fn semantic_search_with_repairs(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        query: &str,
        limit: usize,
        scene_scope: Option<&str>,
        description_mode: Option<bool>,
    ) -> Result<SceneSearchResult> {
        let language = project_language(request.db(), project_id)?;
        let spec = spec_for_language(&language);
        let model_id = spec.full_model_id();
        let (query_embedding, embedding_dim) = self.with_embedder(spec, |embedder| {
            let model_artifact_identity = embedder.model_artifact_identity().clone();
            let tokenizer_identity = embedder.tokenizer_identity().clone();
            let embedding = audited_embedding(
                request,
                project_id,
                AuditedEmbeddingInput {
                    path_id: "semantic_search",
                    inference_kind: "embedding.query",
                    spec,
                    model_artifact_identity,
                    tokenizer_identity,
                    raw_text: query,
                    model_prefix: spec.query_prefix,
                    metadata: json!({
                        "domain": "scene",
                        "sceneScope": scene_scope,
                        "descriptionMode": description_mode.unwrap_or(false),
                        "requestedLimit": limit,
                    }),
                },
                || embedder.embed_query(query),
            )?;
            Ok((embedding, embedder.embedding_dim()))
        })?;
        search_with_repairs(
            request.db(),
            &request.epoch.caches.scene,
            &query_embedding,
            project_id,
            scene_scope,
            limit,
            description_mode.unwrap_or(false),
            IndexSpec {
                model: &model_id,
                dim: embedding_dim,
                chunker: spec.chunker_version,
            },
        )
    }

    pub fn codex_index_entry(
        &self,
        request: &SemanticRequest,
        expected_project_id: &str,
        entry_id: &str,
    ) -> Result<usize> {
        self.ensure_background_request_current(request)?;
        let project_id = project_id_for_codex(request.db(), entry_id)?
            .filter(|project_id| project_id == expected_project_id)
            .ok_or_else(|| {
                anyhow!(
                    "SEMANTIC_INDEX_AUTHORITY_MISMATCH: codex entry {entry_id} does not belong to project {expected_project_id}"
                )
            })?;
        let language = project_language_for_codex_entry(request.db(), entry_id)?;
        let spec = spec_for_language(&language);
        let model_id = spec.full_model_id();
        let outcome = self.with_embedder(spec, |embedder| {
            index_codex(request, embedder, &project_id, entry_id, &model_id, spec)
        })?;
        self.ensure_background_request_current(request)?;
        match outcome {
            CodexUpsertOutcome::Indexed(count) => {
                request.epoch.caches.codex.invalidate(entry_id)?;
                Ok(count)
            }
            CodexUpsertOutcome::SkippedHashMismatch | CodexUpsertOutcome::SkippedMissing => Ok(0),
        }
    }

    pub fn codex_semantic_search(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<CodexSearchHit>> {
        let language = project_language(request.db(), project_id)?;
        let spec = spec_for_language(&language);
        let model_id = spec.full_model_id();
        let (query_embedding, embedding_dim) = self.with_embedder(spec, |embedder| {
            let model_artifact_identity = embedder.model_artifact_identity().clone();
            let tokenizer_identity = embedder.tokenizer_identity().clone();
            let embedding = audited_embedding(
                request,
                project_id,
                AuditedEmbeddingInput {
                    path_id: "semantic_search",
                    inference_kind: "embedding.query",
                    spec,
                    model_artifact_identity,
                    tokenizer_identity,
                    raw_text: query,
                    model_prefix: spec.query_prefix,
                    metadata: json!({ "domain": "codex", "requestedLimit": limit }),
                },
                || embedder.embed_query(query),
            )?;
            Ok((embedding, embedder.embedding_dim()))
        })?;
        run_codex_search(
            request.db(),
            &request.epoch.caches.codex,
            &query_embedding,
            project_id,
            limit,
            &model_id,
            embedding_dim,
            spec.chunker_version,
        )
    }

    pub fn events_index_entry(
        &self,
        request: &SemanticRequest,
        expected_project_id: &str,
        event_id: &str,
    ) -> Result<usize> {
        self.ensure_background_request_current(request)?;
        let project_id = project_id_for_event(request.db(), event_id)?
            .filter(|project_id| project_id == expected_project_id)
            .ok_or_else(|| {
                anyhow!(
                    "SEMANTIC_INDEX_AUTHORITY_MISMATCH: event {event_id} does not belong to project {expected_project_id}"
                )
            })?;
        let language = project_language_for_event(request.db(), event_id)?;
        let spec = spec_for_language(&language);
        let model_id = spec.full_model_id();
        let outcome = self.with_embedder(spec, |embedder| {
            index_event(request, embedder, &project_id, event_id, &model_id, spec)
        })?;
        self.ensure_background_request_current(request)?;
        match outcome {
            EventUpsertOutcome::Indexed(count) => {
                request.epoch.caches.events.invalidate(event_id)?;
                Ok(count)
            }
            EventUpsertOutcome::SkippedHashMismatch | EventUpsertOutcome::SkippedMissing => Ok(0),
        }
    }

    pub fn events_semantic_search(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<EventSearchHit>> {
        let language = project_language(request.db(), project_id)?;
        let spec = spec_for_language(&language);
        let model_id = spec.full_model_id();
        let (query_embedding, embedding_dim) = self.with_embedder(spec, |embedder| {
            let model_artifact_identity = embedder.model_artifact_identity().clone();
            let tokenizer_identity = embedder.tokenizer_identity().clone();
            let embedding = audited_embedding(
                request,
                project_id,
                AuditedEmbeddingInput {
                    path_id: "semantic_search",
                    inference_kind: "embedding.query",
                    spec,
                    model_artifact_identity,
                    tokenizer_identity,
                    raw_text: query,
                    model_prefix: spec.query_prefix,
                    metadata: json!({ "domain": "events", "requestedLimit": limit }),
                },
                || embedder.embed_query(query),
            )?;
            Ok((embedding, embedder.embedding_dim()))
        })?;
        run_events_search(
            request.db(),
            &request.epoch.caches.events,
            &query_embedding,
            project_id,
            limit,
            &model_id,
            embedding_dim,
            spec.chunker_version,
        )
    }

    pub fn chat_index_message(
        &self,
        request: &SemanticRequest,
        expected_project_id: &str,
        message_id: &str,
    ) -> Result<usize> {
        self.ensure_background_request_current(request)?;
        if read_chat_message_for_index(request.db(), message_id)?.is_none() {
            return Err(anyhow!(
                "SEMANTIC_INDEX_AUTHORITY_MISMATCH: chat message {message_id} is not indexable in project {expected_project_id}"
            ));
        }
        let project_id = project_id_for_chat(request.db(), message_id)?
            .filter(|project_id| project_id == expected_project_id)
            .ok_or_else(|| {
                anyhow!(
                    "SEMANTIC_INDEX_AUTHORITY_MISMATCH: chat message {message_id} does not belong to project {expected_project_id}"
                )
            })?;
        let language = project_language_for_chat_message(request.db(), message_id)?;
        let spec = spec_for_language(&language);
        let model_id = spec.full_model_id();
        let outcome = self.with_embedder(spec, |embedder| {
            index_chat(request, embedder, &project_id, message_id, &model_id, spec)
        })?;
        self.ensure_background_request_current(request)?;
        match outcome {
            ChatUpsertOutcome::Indexed(count) => {
                request.epoch.caches.chat.invalidate(message_id)?;
                Ok(count)
            }
            ChatUpsertOutcome::SkippedHashMismatch | ChatUpsertOutcome::SkippedMissing => Ok(0),
        }
    }

    pub fn chat_message_search(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<ChatSearchHit>> {
        let language = project_language(request.db(), project_id)?;
        let spec = spec_for_language(&language);
        let model_id = spec.full_model_id();
        let (query_embedding, embedding_dim) = self.with_embedder(spec, |embedder| {
            let model_artifact_identity = embedder.model_artifact_identity().clone();
            let tokenizer_identity = embedder.tokenizer_identity().clone();
            let embedding = audited_embedding(
                request,
                project_id,
                AuditedEmbeddingInput {
                    path_id: "semantic_search",
                    inference_kind: "embedding.query",
                    spec,
                    model_artifact_identity,
                    tokenizer_identity,
                    raw_text: query,
                    model_prefix: spec.query_prefix,
                    metadata: json!({ "domain": "chat", "requestedLimit": limit }),
                },
                || embedder.embed_query(query),
            )?;
            Ok((embedding, embedder.embedding_dim()))
        })?;
        run_chat_search(
            request.db(),
            &request.epoch.caches.chat,
            &query_embedding,
            project_id,
            limit,
            &model_id,
            embedding_dim,
            spec.chunker_version,
        )
    }

    fn ensure_reindex_completed(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        domain: &str,
        outcome: &ReindexOutcome,
    ) -> Result<()> {
        let reason = if !self.request_is_current(request) {
            "semantic-reindex-workspace-epoch-cancelled"
        } else if outcome.cancelled {
            "semantic-reindex-model-changed"
        } else {
            return Ok(());
        };
        audit_non_execution(
            request,
            Some(project_id),
            "execution.cancelled",
            reason,
            json!({ "domain": domain }),
        )?;
        Err(anyhow!(BACKGROUND_CANCELLED_MESSAGE))
    }

    fn reindex_items(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        spec: &'static EmbeddingModelSpec,
        ids: &[String],
        scene_run_id: Option<&str>,
        mut index: impl FnMut(&str) -> Result<Option<usize>>,
    ) -> Result<ReindexOutcome> {
        let report = |scene_index: usize, chunks_indexed, done| {
            if let Some(run_id) = scene_run_id {
                self.emit(
                    REINDEX_PROGRESS_EVENT,
                    &SemanticReindexProgress {
                        scene_index,
                        scene_id: ids[..scene_index].last().cloned().unwrap_or_default(),
                        total_scenes: ids.len(),
                        chunks_indexed,
                        done,
                        project_id: project_id.to_owned(),
                        run_id: run_id.to_owned(),
                    },
                );
            }
        };
        // A foreground save can switch models while this item waits for admission.
        let mut index_if_current = |id: &str| {
            let language = project_language(request.db(), project_id)?;
            if !std::ptr::eq(spec_for_language(&language), spec) {
                return Ok(None);
            }
            index(id)
        };
        let mut processed = 0;
        let mut chunks_indexed = 0;
        for id in ids {
            // Only epoch cancellation ends the wait. Keep indexing errors separate
            // so they propagate instead of producing a partial success.
            let Ok(result) = self.embedder_admission.background(
                || self.ensure_background_request_current(request),
                || Ok(index_if_current(id)),
            ) else {
                break;
            };
            // 部分的に確定した後の失敗も、invoke を待たない別窓に終了を知らせる。
            if processed > 0 && result.is_err() {
                report(processed, chunks_indexed, true);
            }
            let Some(count) = result? else {
                break;
            };
            chunks_indexed += count;
            processed += 1;
            if processed < ids.len() {
                report(processed, chunks_indexed, false);
            }
        }
        report(processed, chunks_indexed, true);
        Ok(ReindexOutcome {
            cancelled: processed < ids.len(),
            chunks_indexed,
            total_items: ids.len(),
            last_item_id: ids[..processed].last().cloned().unwrap_or_default(),
        })
    }

    pub fn semantic_reindex_all(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        run_id: Option<&str>,
    ) -> Result<usize> {
        self.reindex_scenes(request, project_id, run_id, false)
    }

    pub fn reindex_scenes(
        &self,
        request: &SemanticRequest,
        project_id: &str,
        run_id: Option<&str>,
        on_open: bool,
    ) -> Result<usize> {
        let run_id = match run_id {
            Some(value) if (1..=256).contains(&value.chars().count()) => value.to_string(),
            Some(_) => anyhow::bail!("run_id must contain 1..=256 characters"),
            None => uuid::Uuid::new_v4().to_string(),
        };
        self.ensure_background_request_current(request)?;
        let language = project_language(request.db(), project_id)?;
        let requested_spec = spec_for_language(&language);
        let mode = if on_open {
            SceneIndexMode::Automatic
        } else {
            SceneIndexMode::Manual
        };
        let completion = self.run_reindex_singleflight(
            request,
            ReindexDomain::Scene,
            project_id,
            requested_spec,
            Some((&run_id, mode)),
            || {
                let current_language = project_language(request.db(), project_id)?;
                Ok(spec_for_language(&current_language))
            },
            |spec| {
                request.db().with_background_connection_priority(|| {
                    if !self.request_is_current(request) {
                        return Ok(ReindexOutcome {
                            cancelled: true,
                            chunks_indexed: 0,
                            total_items: 0,
                            last_item_id: String::new(),
                        });
                    }
                    let ids = if on_open {
                        scene_inventory(
                            request.db(),
                            project_id,
                            IndexSpec {
                                model: &spec.full_model_id(),
                                dim: spec.embedding_dim,
                                chunker: spec.chunker_version,
                            },
                            true,
                        )?
                        .1
                    } else {
                        list_scene_ids_in_project(request.db(), project_id)?
                    };
                    self.reindex_items(request, project_id, spec, &ids, Some(&run_id), |id| {
                        let outcome =
                            self.index_scene_admitted(request, project_id, id, mode, spec)?;
                        match outcome {
                            Some(UpsertOutcome::Indexed(count)) => {
                                request.epoch.caches.scene.invalidate(id)?;
                                Ok(Some(count))
                            }
                            Some(_) => Ok(Some(0)),
                            None => Ok(None),
                        }
                    })
                })
            },
        )?;
        self.ensure_reindex_completed(request, project_id, "scene", &completion.outcome)?;
        self.emit_joined_scene_completion(&completion, project_id, &run_id);
        audit_reindex_non_execution(request, project_id, "scene", &completion)?;
        Ok(completion.outcome.chunks_indexed)
    }

    pub fn codex_reindex_all(&self, request: &SemanticRequest, project_id: &str) -> Result<usize> {
        self.ensure_background_request_current(request)?;
        let language = project_language(request.db(), project_id)?;
        let requested_spec = spec_for_language(&language);
        let completion = self.run_reindex_singleflight(
            request,
            ReindexDomain::Codex,
            project_id,
            requested_spec,
            None,
            || {
                let current_language = project_language(request.db(), project_id)?;
                Ok(spec_for_language(&current_language))
            },
            |spec| {
                request.db().with_background_connection_priority(|| {
                    if !self.request_is_current(request) {
                        return Ok(ReindexOutcome {
                            cancelled: true,
                            chunks_indexed: 0,
                            total_items: 0,
                            last_item_id: String::new(),
                        });
                    }
                    let model_id = spec.full_model_id();
                    let ids = list_entry_ids_in_project(request.db(), project_id)?;
                    self.reindex_items(request, project_id, spec, &ids, None, |id| {
                        let outcome = self.with_admitted_embedder(spec, |embedder| {
                            index_codex(request, embedder, project_id, id, &model_id, spec)
                        })?;
                        if let CodexUpsertOutcome::Indexed(count) = outcome {
                            request.epoch.caches.codex.invalidate(id)?;
                            return Ok(Some(count));
                        }
                        Ok(Some(0))
                    })
                })
            },
        )?;
        self.ensure_reindex_completed(request, project_id, "codex", &completion.outcome)?;
        audit_reindex_non_execution(request, project_id, "codex", &completion)?;
        Ok(completion.outcome.chunks_indexed)
    }

    pub fn events_reindex_all(&self, request: &SemanticRequest, project_id: &str) -> Result<usize> {
        self.ensure_background_request_current(request)?;
        let language = project_language(request.db(), project_id)?;
        let requested_spec = spec_for_language(&language);
        let completion = self.run_reindex_singleflight(
            request,
            ReindexDomain::Events,
            project_id,
            requested_spec,
            None,
            || {
                let current_language = project_language(request.db(), project_id)?;
                Ok(spec_for_language(&current_language))
            },
            |spec| {
                request.db().with_background_connection_priority(|| {
                    if !self.request_is_current(request) {
                        return Ok(ReindexOutcome {
                            cancelled: true,
                            chunks_indexed: 0,
                            total_items: 0,
                            last_item_id: String::new(),
                        });
                    }
                    let model_id = spec.full_model_id();
                    let ids = list_event_ids_in_project(request.db(), project_id)?;
                    self.reindex_items(request, project_id, spec, &ids, None, |id| {
                        let outcome = self.with_admitted_embedder(spec, |embedder| {
                            index_event(request, embedder, project_id, id, &model_id, spec)
                        })?;
                        if let EventUpsertOutcome::Indexed(count) = outcome {
                            request.epoch.caches.events.invalidate(id)?;
                            return Ok(Some(count));
                        }
                        Ok(Some(0))
                    })
                })
            },
        )?;
        self.ensure_reindex_completed(request, project_id, "events", &completion.outcome)?;
        audit_reindex_non_execution(request, project_id, "events", &completion)?;
        Ok(completion.outcome.chunks_indexed)
    }

    pub fn chat_reindex_all(&self, request: &SemanticRequest, project_id: &str) -> Result<usize> {
        self.ensure_background_request_current(request)?;
        let language = project_language(request.db(), project_id)?;
        let requested_spec = spec_for_language(&language);
        let completion = self.run_reindex_singleflight(
            request,
            ReindexDomain::Chat,
            project_id,
            requested_spec,
            None,
            || {
                let current_language = project_language(request.db(), project_id)?;
                Ok(spec_for_language(&current_language))
            },
            |spec| {
                request.db().with_background_connection_priority(|| {
                    if !self.request_is_current(request) {
                        return Ok(ReindexOutcome {
                            cancelled: true,
                            chunks_indexed: 0,
                            total_items: 0,
                            last_item_id: String::new(),
                        });
                    }
                    let model_id = spec.full_model_id();
                    let ids = chat_inventory(
                        request.db(),
                        project_id,
                        &model_id,
                        spec.embedding_dim,
                        spec.chunker_version,
                    )?
                    .1;
                    self.reindex_items(request, project_id, spec, &ids, None, |id| {
                        let outcome = self.with_admitted_embedder(spec, |embedder| {
                            index_chat(request, embedder, project_id, id, &model_id, spec)
                        })?;
                        if let ChatUpsertOutcome::Indexed(count) = outcome {
                            request.epoch.caches.chat.invalidate(id)?;
                            return Ok(Some(count));
                        }
                        Ok(Some(0))
                    })
                })
            },
        )?;
        self.ensure_reindex_completed(request, project_id, "chat", &completion.outcome)?;
        audit_reindex_non_execution(request, project_id, "chat", &completion)?;
        Ok(completion.outcome.chunks_indexed)
    }

    pub fn semantic_download_model(self: &Arc<Self>, language: &str) -> Result<ModelDownloadStart> {
        let spec = spec_for_language(language);
        if download::is_model_installed(&self.paths, spec) {
            return Ok(ModelDownloadStart::Installed);
        }
        if spec.artifact_url.is_empty() {
            return Ok(ModelDownloadStart::Unavailable);
        }
        let mut inflight = self
            .downloads_inflight
            .lock()
            .map_err(|error| anyhow!("download state lock poisoned: {error}"))?;
        if !inflight.insert(spec.dir_name) {
            return Ok(ModelDownloadStart::Downloading);
        }
        Ok(ModelDownloadStart::Start(ModelDownloadJob {
            runtime: Arc::clone(self),
            spec,
        }))
    }

    pub fn gc_stale_model_dirs(&self) {
        download::gc_stale_model_dirs(&self.paths);
    }
}

#[cfg(feature = "semantic-embedding")]
fn optional_project_id(db: &Database, sql: &str, entity_id: &str) -> Result<Option<String>> {
    db.with_conn(|conn| {
        conn.query_row(sql, params![entity_id], |row| row.get::<_, String>(0))
            .optional()
            .map_err(anyhow::Error::from)
    })
}

#[cfg(feature = "semantic-embedding")]
fn project_id_for_scene(db: &Database, scene_id: &str) -> Result<Option<String>> {
    optional_project_id(
        db,
        "SELECT project_id FROM tree_nodes WHERE id = ? AND node_type = 'scene'",
        scene_id,
    )
}

#[cfg(feature = "semantic-embedding")]
fn project_id_for_codex(db: &Database, entry_id: &str) -> Result<Option<String>> {
    optional_project_id(
        db,
        "SELECT project_id FROM codex_entries WHERE id = ?",
        entry_id,
    )
}

#[cfg(feature = "semantic-embedding")]
fn project_id_for_event(db: &Database, event_id: &str) -> Result<Option<String>> {
    optional_project_id(db, "SELECT project_id FROM events WHERE id = ?", event_id)
}

#[cfg(feature = "semantic-embedding")]
fn project_id_for_chat(db: &Database, message_id: &str) -> Result<Option<String>> {
    optional_project_id(
        db,
        "SELECT cs.project_id
           FROM chat_messages cm
           JOIN chat_sessions cs ON cs.id = cm.session_id
          WHERE cm.id = ?",
        message_id,
    )
}

#[cfg(feature = "semantic-embedding")]
fn index_scene(
    request: &SemanticRequest,
    project_id: &str,
    scene_id: &str,
    mode: SceneIndexMode,
    spec: &'static EmbeddingModelSpec,
    mut should_continue: impl FnMut() -> bool,
    mut embed: impl FnMut(&str) -> Result<Vec<f32>>,
) -> Result<Option<UpsertOutcome>> {
    if !should_continue() {
        return Ok(None);
    }
    let key = IndexSpec {
        model: &spec.full_model_id(),
        dim: spec.embedding_dim,
        chunker: spec.chunker_version,
    };
    let Some(scene) = saved_scene(request.db(), project_id, scene_id, true, key)? else {
        return Ok(Some(UpsertOutcome::SkippedNotScene));
    };
    if scene.current.is_some() {
        return Ok(Some(UpsertOutcome::Indexed(0)));
    }
    let Ok(chunks) = scene_chunks(&scene.content, spec) else {
        // 壊れた本文を空の場面として上書きしない。推論・監査・DB の失敗は伝播する。
        return Ok(Some(UpsertOutcome::SkippedNotScene));
    };
    // 印だけの変更なら、同じ場面・同じ仕様の同一入力をもう一度推論する必要はない。
    let (stored, damaged) =
        crate::search::read_scene_chunks(request.db(), scene_id, key.model, key.dim, key.chunker)?;
    if damaged
        && !request
            .epoch
            .caches
            .scene
            .start_vector_repair(project_id, scene_id, &scene.hash)
        && mode == SceneIndexMode::Automatic
    {
        return Ok(Some(UpsertOutcome::Indexed(0)));
    }
    let mut vectors: HashMap<_, _> = stored
        .into_iter()
        .map(|c| (c.chunk_text, c.embedding))
        .collect();
    let Some(payloads) = embed_chunks_cancellable(
        &chunks,
        spec.embedding_dim,
        |text| {
            if let Some(vector) = vectors.get(text) {
                return Ok(vector.clone());
            }
            let vector = embed(text)?;
            vectors.insert(text.to_owned(), vector.clone());
            Ok(vector)
        },
        &mut should_continue,
    )?
    else {
        return Ok(None);
    };
    if !should_continue() {
        return Ok(None);
    }
    upsert_scoped_scene_chunks(
        request.db(),
        Some(project_id),
        scene_id,
        &scene.hash,
        &payloads,
        key,
    )
    .map(Some)
}

#[cfg(feature = "semantic-embedding")]
fn index_codex(
    request: &SemanticRequest,
    embedder: &mut Embedder,
    project_id: &str,
    entry_id: &str,
    model_id: &str,
    spec: &'static EmbeddingModelSpec,
) -> Result<CodexUpsertOutcome> {
    let Some((text, initial_hash)) = read_codex_for_index(request.db(), entry_id)? else {
        return Ok(CodexUpsertOutcome::SkippedMissing);
    };
    let model_artifact_identity = embedder.model_artifact_identity().clone();
    let tokenizer_identity = embedder.tokenizer_identity().clone();
    let vector = audited_embedding(
        request,
        project_id,
        AuditedEmbeddingInput {
            path_id: "semantic_embedding_index",
            inference_kind: "embedding.document",
            spec,
            model_artifact_identity,
            tokenizer_identity,
            raw_text: &text,
            model_prefix: spec.document_prefix,
            metadata: json!({ "domain": "codex", "entryId": entry_id }),
        },
        || embedder.embed_document(&text),
    )?;
    let embedding = embedding_to_le_bytes(&vector, embedder.embedding_dim())?;
    upsert_codex_chunk(
        request.db(),
        entry_id,
        &initial_hash,
        &embedding,
        &text,
        model_id,
        embedder.embedding_dim(),
        spec.chunker_version,
    )
}

#[cfg(feature = "semantic-embedding")]
fn index_event(
    request: &SemanticRequest,
    embedder: &mut Embedder,
    project_id: &str,
    event_id: &str,
    model_id: &str,
    spec: &'static EmbeddingModelSpec,
) -> Result<EventUpsertOutcome> {
    let Some((text, initial_hash)) = read_event_for_index(request.db(), event_id)? else {
        return Ok(EventUpsertOutcome::SkippedMissing);
    };
    let model_artifact_identity = embedder.model_artifact_identity().clone();
    let tokenizer_identity = embedder.tokenizer_identity().clone();
    let vector = audited_embedding(
        request,
        project_id,
        AuditedEmbeddingInput {
            path_id: "semantic_embedding_index",
            inference_kind: "embedding.document",
            spec,
            model_artifact_identity,
            tokenizer_identity,
            raw_text: &text,
            model_prefix: spec.document_prefix,
            metadata: json!({ "domain": "events", "eventId": event_id }),
        },
        || embedder.embed_document(&text),
    )?;
    let embedding = embedding_to_le_bytes(&vector, embedder.embedding_dim())?;
    upsert_event_chunk(
        request.db(),
        event_id,
        &initial_hash,
        &embedding,
        &text,
        model_id,
        embedder.embedding_dim(),
        spec.chunker_version,
    )
}

#[cfg(feature = "semantic-embedding")]
fn index_chat(
    request: &SemanticRequest,
    embedder: &mut Embedder,
    project_id: &str,
    message_id: &str,
    model_id: &str,
    spec: &'static EmbeddingModelSpec,
) -> Result<ChatUpsertOutcome> {
    let Some(input) = read_chat_message_for_index(request.db(), message_id)?
        .filter(|input| input.project_id == project_id)
    else {
        return Ok(ChatUpsertOutcome::SkippedMissing);
    };
    let key = IndexSpec {
        model: model_id,
        dim: spec.embedding_dim,
        chunker: spec.chunker_version,
    };
    let write = |embedding: &[u8]| {
        upsert_scoped_chat_chunk(
            request.db(),
            message_id,
            &input.hash,
            embedding,
            &input.text,
            key,
            Some((project_id, &input.session_id)),
        )
    };
    let existing = request.db().with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT embedding, content_hash, session_id FROM chat_message_chunks
             WHERE project_id=? AND message_id=? AND model_id=? AND embedding_dim=? AND chunker_version=? AND text=?
               AND typeof(embedding) = 'blob' AND length(embedding) = embedding_dim * 4",
            params![project_id, message_id, model_id, spec.embedding_dim as i64, spec.chunker_version, input.text],
            |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
        ).optional()?)
    })?;
    if let Some((embedding, hash, session)) = existing {
        if hash == input.hash && session == input.session_id {
            return Ok(ChatUpsertOutcome::Indexed(0));
        }
        return write(&embedding);
    }
    let model_artifact_identity = embedder.model_artifact_identity().clone();
    let tokenizer_identity = embedder.tokenizer_identity().clone();
    let vector = audited_embedding(
        request,
        project_id,
        AuditedEmbeddingInput {
            path_id: "semantic_embedding_index",
            inference_kind: "embedding.document",
            spec,
            model_artifact_identity,
            tokenizer_identity,
            raw_text: &input.text,
            model_prefix: spec.document_prefix,
            metadata: json!({ "domain": "chat", "messageId": message_id }),
        },
        || embedder.embed_document(&input.text),
    )?;
    let embedding = embedding_to_le_bytes(&vector, embedder.embedding_dim())?;
    write(&embedding)
}

#[cfg(feature = "semantic-embedding")]
pub enum ModelDownloadStart {
    Installed,
    Unavailable,
    Downloading,
    Start(ModelDownloadJob),
}

#[cfg(feature = "semantic-embedding")]
impl ModelDownloadStart {
    pub fn status(&self) -> &'static str {
        match self {
            Self::Installed => "installed",
            Self::Unavailable => "unavailable",
            Self::Downloading | Self::Start(_) => "downloading",
        }
    }
}

#[cfg(feature = "semantic-embedding")]
pub struct ModelDownloadJob {
    runtime: Arc<SemanticRuntime>,
    spec: &'static EmbeddingModelSpec,
}

#[cfg(feature = "semantic-embedding")]
impl ModelDownloadJob {
    pub async fn run(self) -> Result<()> {
        let runtime = Arc::clone(&self.runtime);
        let spec = self.spec;
        let progress_runtime = Arc::clone(&runtime);
        let progress = move |payload: ModelDownloadProgress| {
            progress_runtime.emit(MODEL_DOWNLOAD_PROGRESS_EVENT, &payload);
        };
        let result = download::install(&runtime.paths, spec, &progress).await;
        if result.is_ok() {
            if let Ok(mut embedders) = runtime.embedders.lock() {
                embedders.remove(spec.dir_name);
            }
        }
        runtime.emit(
            MODEL_DOWNLOAD_PROGRESS_EVENT,
            &ModelDownloadProgress {
                dir_name: spec.dir_name.to_string(),
                downloaded: if result.is_ok() {
                    spec.artifact_size
                } else {
                    0
                },
                total: spec.artifact_size,
                done: true,
                error: result.as_ref().err().map(ToString::to_string),
            },
        );
        result
    }
}

#[cfg(feature = "semantic-embedding")]
impl Drop for ModelDownloadJob {
    fn drop(&mut self) {
        let mut inflight = self
            .runtime
            .downloads_inflight
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        inflight.remove(self.spec.dir_name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grimodex_db::WorkspaceAuthority;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct RecordingEvents {
        values: Mutex<Vec<(String, serde_json::Value)>>,
    }

    impl EventSink for RecordingEvents {
        fn emit(&self, channel: &str, payload: serde_json::Value) {
            self.values
                .lock()
                .unwrap()
                .push((channel.to_string(), payload));
        }
    }

    fn database(project_id: &str) -> PinnedWorkspaceDb {
        let path = std::env::temp_dir().join(format!("grimodex-semantic-{}", uuid::Uuid::new_v4()));
        let db = Database::new(Path::new(":memory:")).unwrap();
        db.migrate().unwrap();
        db.with_conn(|connection| {
            connection.execute(
                "INSERT INTO projects (id, title) VALUES (?1, 'test')",
                params![project_id],
            )?;
            Ok(())
        })
        .unwrap();
        WorkspaceAuthority::from_database_for_test(db, path).unwrap()
    }

    fn runtime(events: Arc<RecordingEvents>) -> Arc<SemanticRuntime> {
        Arc::new(SemanticRuntime::new(
            SemanticPaths {
                models_root: std::env::temp_dir()
                    .join(format!("grimodex-runtime-models-{}", uuid::Uuid::new_v4())),
                resource_semantic_root: std::env::temp_dir().join(format!(
                    "grimodex-runtime-resources-{}",
                    uuid::Uuid::new_v4()
                )),
            },
            events,
        ))
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn memory_embed_error_display_is_a_fixed_word() {
        let error = MemoryEmbeddingError::Inference("failed to load /models/test.onnx".into());
        assert_eq!(error.to_string(), "MEMORY_EMBED_INFERENCE_FAILED");
        assert_eq!(
            MemoryEmbeddingError::AdmissionTimeout.to_string(),
            "MEMORY_EMBED_INFERENCE_FAILED"
        );
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn memory_embed_failure_log_kind_is_a_fixed_label() {
        assert_eq!(
            memory_embed_failure_log_kind(&MemoryEmbeddingError::AdmissionTimeout),
            Some("admission_timeout")
        );
        let error = MemoryEmbeddingError::Inference("failed to load /models/test.onnx".into());
        assert_eq!(memory_embed_failure_log_kind(&error), Some("other"));
        assert_eq!(
            memory_embed_failure_log_kind(&MemoryEmbeddingError::ModelUnavailable),
            None
        );
    }

    #[cfg(feature = "semantic-embedding")]
    fn hold_admission(runtime: &Arc<SemanticRuntime>) -> impl FnOnce() {
        let (held_tx, held_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let runtime = Arc::clone(runtime);
        let holder = std::thread::spawn(move || {
            runtime
                .embedder_admission
                .foreground(|| {
                    held_tx.send(()).unwrap();
                    let _ = release_rx
                        .recv_timeout(MEMORY_EMBED_ADMISSION_TIMEOUT + Duration::from_secs(60));
                    Ok(())
                })
                .unwrap();
        });
        held_rx.recv_timeout(Duration::from_secs(30)).unwrap();
        move || {
            drop(release_tx);
            holder.join().unwrap();
        }
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn memory_embed_stops_waiting_at_the_deadline_without_running() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let release = hold_admission(&runtime);
        let deadline = Instant::now() - Duration::from_millis(1);
        let result = runtime.memory_embed_texts_within("ja", &["試験文".into()], deadline);
        release();
        assert_eq!(result.unwrap_err(), MemoryEmbeddingError::AdmissionTimeout);
        assert!(runtime.embedders.lock().unwrap().is_empty());
        assert_eq!(runtime.embedder_admission.foreground_waiters_for_test(), 0);
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn memory_embed_texts_waits_no_longer_than_the_constant() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let release = hold_admission(&runtime);
        let (tx, rx) = std::sync::mpsc::channel();
        let waiter = std::thread::spawn(move || {
            tx.send(runtime.memory_embed_texts("ja", &["試験文".into()]))
                .unwrap();
        });
        let result = rx.recv_timeout(MEMORY_EMBED_ADMISSION_TIMEOUT + Duration::from_secs(30));
        release();
        waiter.join().unwrap();
        assert_eq!(
            result.unwrap().unwrap_err(),
            MemoryEmbeddingError::AdmissionTimeout
        );
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn memory_embed_without_model_starts_no_download() {
        let events = Arc::new(RecordingEvents::default());
        let runtime = runtime(Arc::clone(&events));
        let result = runtime.memory_embed_texts("ja", &["試験文".into()]);
        assert_eq!(result.unwrap_err(), MemoryEmbeddingError::ModelUnavailable);
        assert!(!events
            .values
            .lock()
            .unwrap()
            .iter()
            .any(|(channel, _)| channel.starts_with("semantic:model_download")));
        assert!(runtime.downloads_inflight.lock().unwrap().is_empty());
        let root = &runtime.paths().models_root;
        assert!(!root.try_exists().unwrap() || root.read_dir().unwrap().next().is_none());
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn memory_embedding_returns_vectors_or_typed_missing_model_error() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let result = runtime.memory_embed_texts("ja", &["試験文".to_string()]);
        match result {
            Ok(output) => {
                assert_eq!(output.model_id, crate::spec::SPEC_JA.full_model_id());
                assert_eq!(output.dimension, crate::spec::SPEC_JA.embedding_dim);
                assert_eq!(output.vectors.len(), 1);
                assert_eq!(output.vectors[0].len(), output.dimension);
            }
            Err(MemoryEmbeddingError::ModelUnavailable) => {}
            Err(error) => panic!("unexpected embedding error: {error}"),
        }
        assert_eq!(
            runtime
                .memory_embed_texts("xx", &["test".into()])
                .unwrap_err(),
            MemoryEmbeddingError::InvalidLanguage
        );
    }

    #[test]
    fn pin_request_retries_when_epoch_rotates_between_snapshots() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let old_db = database("old");
        let new_db = database("new");
        let calls = AtomicUsize::new(0);
        let request = runtime
            .pin_request(|| {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    runtime.rotate_workspace_epoch();
                    Ok::<_, anyhow::Error>(Arc::clone(&old_db))
                } else {
                    Ok(Arc::clone(&new_db))
                }
            })
            .unwrap();
        assert!(Arc::ptr_eq(&request.db, &new_db));
        assert_eq!(request.epoch.generation(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn old_epoch_put_is_not_visible_after_rotation() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let old = runtime.snapshot_epoch();
        runtime.rotate_workspace_epoch();
        old.caches
            .scene
            .put(
                "old-scene".to_string(),
                "model".to_string(),
                1,
                "chunker".to_string(),
                Arc::new(Vec::new()),
            )
            .unwrap();
        let current = runtime.snapshot_epoch();
        assert_eq!(old.caches.scene.len(), 1);
        assert!(current.caches.scene.is_empty());
        assert!(!Arc::ptr_eq(&old.caches, &current.caches));
    }

    #[test]
    fn cancel_background_rotates_epoch_and_stales_pinned_requests() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();

        assert!(runtime.request_is_current(&request));
        assert_eq!(runtime.semantic_cancel_background(), 1);
        assert!(!runtime.request_is_current(&request));
        assert_eq!(runtime.snapshot_epoch().generation(), 1);
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn stale_index_requests_report_cancellation_without_loading_a_model() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();
        runtime.semantic_cancel_background();

        for result in [
            runtime.semantic_index_scene(&request, "project", "missing"),
            runtime.semantic_reindex_all(&request, "p1", Some("cancelled")),
            runtime.codex_index_entry(&request, "project", "missing"),
            runtime.codex_reindex_all(&request, "p1"),
            runtime.events_index_entry(&request, "project", "missing"),
            runtime.events_reindex_all(&request, "p1"),
            runtime.chat_index_message(&request, "project", "missing"),
            runtime.chat_reindex_all(&request, "p1"),
        ] {
            assert!(result
                .unwrap_err()
                .to_string()
                .contains("IPC_DERIVED_CANCELLED"));
        }
    }

    #[test]
    fn pure_db_commands_build_and_run_without_an_embedder() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();
        let status = runtime.semantic_index_status(&request, "p1").unwrap();
        assert_eq!(status.indexed_chunk_count, 0);
        assert_eq!(status.nonempty_scene_count, 0);
        assert_eq!(
            runtime
                .codex_index_status(&request, "p1")
                .unwrap()
                .total_entry_count,
            0
        );
        assert_eq!(
            runtime
                .events_index_status(&request, "p1")
                .unwrap()
                .total_event_count,
            0
        );
        assert_eq!(
            runtime
                .chat_index_status(&request, "p1")
                .unwrap()
                .total_message_count,
            0
        );
    }

    #[cfg(feature = "semantic-embedding")]
    fn indexed_scene_pair(runtime: &SemanticRuntime) -> Result<SemanticRequest> {
        let request = runtime.pin_request(|| Ok::<_, anyhow::Error>(database("p1")))?;
        let spec = spec_for_language("ja");
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"A"}]}]}"#;
        for id in ["a", "b"] {
            request.db().with_conn(|conn| {
                conn.execute(
                    "INSERT INTO tree_nodes (id, project_id, node_type, sort_order, content)
                              VALUES (?1, 'p1', 'scene', ?1, ?2)",
                    params![id, doc],
                )?;
                Ok(())
            })?;
            crate::index::upsert_scene_chunks(
                request.db(),
                id,
                &crate::index::compute_content_hash(doc),
                &[crate::index::ChunkPayload {
                    text: "A".into(),
                    char_start: 0,
                    char_end: 1,
                    dialogue_ratio: 0.0,
                    embedding: vec![0; spec.embedding_dim * 4],
                }],
                &spec.full_model_id(),
                spec.embedding_dim,
                spec.chunker_version,
            )?;
        }
        Ok(request)
    }

    #[cfg(feature = "semantic-embedding")]
    fn check_corrupt_scene_vector(embedding: &[u8]) -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        let spec = spec_for_language("ja");
        let model = spec.full_model_id();
        request.db().with_conn(|conn| {
            conn.execute(
                "UPDATE scene_chunks SET embedding = ? WHERE scene_id = 'b'",
                [embedding],
            )?;
            Ok(())
        })?;
        let search = || {
            search_with_repairs(
                request.db(),
                &request.epoch.caches.scene,
                &vec![0.0; spec.embedding_dim],
                "p1",
                None,
                2,
                false,
                IndexSpec {
                    model: &model,
                    dim: spec.embedding_dim,
                    chunker: spec.chunker_version,
                },
            )
        };
        let result = search()?;
        assert_eq!(result.repair_scene_ids, ["b"]);
        assert_eq!(result.hits.len(), 1);
        assert_eq!(result.hits[0].scene_id, "a");
        assert_eq!(
            runtime
                .semantic_index_status(&request, "p1")?
                .stale_chunk_count,
            1
        );

        let mut charged = Vec::new();
        for id in result.repair_scene_ids {
            let failed = index_scene(
                &request,
                "p1",
                &id,
                SceneIndexMode::Automatic,
                spec,
                || true,
                |text| {
                    charged.push((id.clone(), text.to_owned()));
                    anyhow::bail!("embedding failed")
                },
            );
            assert!(failed.is_err());
        }
        request.epoch.caches.scene.clear()?;
        for _ in 0..2 {
            assert!(search()?.repair_scene_ids.is_empty());
        }
        assert_eq!(charged, [("b".to_owned(), "A".to_owned())]);

        // 手動一括と同じ項目別処理に固定ベクトルを渡す。正常な場面は推論しない。
        let ids = list_scene_ids_in_project(request.db(), "p1")?;
        let mut embedded = Vec::new();
        let outcome = runtime.reindex_items(&request, "p1", spec, &ids, None, |id| {
            let result = index_scene(
                &request,
                "p1",
                id,
                SceneIndexMode::Manual,
                spec,
                || true,
                |text| {
                    embedded.push((id.to_owned(), text.to_owned()));
                    Ok(vec![1.0; spec.embedding_dim])
                },
            )?;
            let Some(UpsertOutcome::Indexed(count)) = result else {
                anyhow::bail!("scene was not indexed");
            };
            Ok(Some(count))
        })?;
        assert_eq!(outcome.chunks_indexed, 1);
        assert_eq!(embedded, [("b".to_owned(), "A".to_owned())]);
        assert_eq!(runtime.semantic_reindex_all(&request, "p1", None)?, 0);
        assert_eq!(search()?.hits.len(), 2);
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_failed_save_repair_does_not_send_again_or_schedule_on_search() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        let spec = spec_for_language("ja");
        request.db().with_conn(|conn| {
            conn.execute(
                "UPDATE scene_chunks SET embedding = x'ff' WHERE scene_id = 'b'",
                [],
            )?;
            Ok(())
        })?;
        let mut charged = 0;
        for _ in 0..2 {
            let _ = index_scene(
                &request,
                "p1",
                "b",
                SceneIndexMode::Automatic,
                spec,
                || true,
                |_| {
                    charged += 1;
                    anyhow::bail!("embedding failed")
                },
            );
        }
        assert_eq!(charged, 1);
        let result = search_with_repairs(
            request.db(),
            &request.epoch.caches.scene,
            &vec![1.0; spec.embedding_dim],
            "p1",
            Some("b"),
            1,
            false,
            IndexSpec {
                model: &spec.full_model_id(),
                dim: spec.embedding_dim,
                chunker: spec.chunker_version,
            },
        )?;
        assert!(result.repair_scene_ids.is_empty());
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_short_vector_repairs_only_its_scene_once() -> Result<()> {
        check_corrupt_scene_vector(&[0; 4])
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_nan_vector_repairs_only_its_scene_once() -> Result<()> {
        let mut embedding = vec![0; spec_for_language("ja").embedding_dim * 4];
        embedding[4..8].copy_from_slice(&f32::NAN.to_le_bytes());
        check_corrupt_scene_vector(&embedding)
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_bulk_repairs_partial_vector_damage_without_reembedding() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        let spec = spec_for_language("ja");
        let key = IndexSpec {
            model: &spec.full_model_id(),
            dim: spec.embedding_dim,
            chunker: spec.chunker_version,
        };
        let scene = saved_scene(request.db(), "p1", "b", false, key)?.unwrap();
        let vector = |value: f32| crate::index::ChunkPayload {
            text: "A".into(),
            char_start: 0,
            char_end: 1,
            dialogue_ratio: 0.0,
            embedding: value.to_le_bytes().repeat(spec.embedding_dim),
        };
        upsert_scoped_scene_chunks(
            request.db(),
            Some("p1"),
            "b",
            &scene.hash,
            &[vector(-1.0), vector(f32::NAN)],
            key,
        )?;
        // 正常な断片が順位外でも、読込時に見つけた破損は予約する。
        let result = search_with_repairs(
            request.db(),
            &request.epoch.caches.scene,
            &vec![1.0; spec.embedding_dim],
            "p1",
            None,
            1,
            false,
            key,
        )?;
        assert_eq!(result.hits[0].scene_id, "a");
        // 起動時の補完が結果を公開し、まだ登録を外していない間に手動の全件が来る。
        let opening = ReindexFlight::new(
            ModelIdentity::for_spec(spec),
            Some(("open", SceneIndexMode::Automatic)),
        );
        *opening.result.lock().unwrap() = Some(FlightTerminal::Completed(Ok(ReindexOutcome {
            cancelled: false,
            chunks_indexed: 0,
            total_items: 0,
            last_item_id: String::new(),
        })));
        runtime.reindex_flights.lock().unwrap().insert(
            FlightKey {
                generation: request.epoch.generation,
                domain: ReindexDomain::Scene,
                project_id: "p1".into(),
            },
            Arc::new(opening),
        );
        assert_eq!(runtime.semantic_reindex_all(&request, "p1", None)?, 1);
        assert_eq!(result.repair_scene_ids, ["b"]);
        assert_eq!(runtime.semantic_reindex_all(&request, "p1", None)?, 0);
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_repeated_save_and_bulk_never_load_a_model_for_current_text() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        assert_eq!(runtime.semantic_index_scene(&request, "p1", "a")?, 0);
        assert_eq!(runtime.semantic_reindex_all(&request, "p1", None)?, 0);
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_open_rechecks_later_writes_but_not_by_timestamp_alone() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        request.db().with_conn(|conn| {
            conn.execute("UPDATE scene_chunks SET updated_at = 1", [])?;
            conn.execute("UPDATE tree_nodes SET content = '{}' WHERE id = 'a'", [])?;
            Ok(())
        })?;
        assert_eq!(
            runtime
                .scene_status(&request, "p1", true)?
                .stale_chunk_count,
            1
        );
        runtime.reindex_scenes(&request, "p1", None, true)?;
        let status = runtime.semantic_index_status(&request, "p1")?;
        assert_eq!(
            (status.indexed_chunk_count, status.stale_chunk_count),
            (1, 0)
        );
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_explicit_status_does_not_count_an_emptied_scene_as_nonempty() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        request.db().with_conn(|conn| {
            conn.execute("UPDATE tree_nodes SET content = '{}' WHERE id = 'a'", [])?;
            Ok(())
        })?;
        let status = runtime.semantic_index_status(&request, "p1")?;
        assert_eq!(status.stale_chunk_count, 1);
        assert_eq!(status.nonempty_scene_count, 1);
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_corrupt_json_does_not_block_clearing_a_later_scene() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        request.db().with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET content = CASE id WHEN 'a' THEN '{' ELSE '{}' END",
                [],
            )?;
            Ok(())
        })?;
        assert_eq!(runtime.semantic_reindex_all(&request, "p1", None)?, 0);
        let dump = runtime.semantic_debug_dump(&request, "p1", None, None)?;
        assert_eq!(dump.total_chunks, 1);
        assert_eq!(dump.chunks[0].scene_id, "a");
        assert!(dump.chunks[0].is_stale);
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_mark_only_save_retains_search_without_embedding_the_same_prose() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        request.db().with_conn(|conn| {
            conn.execute("UPDATE tree_nodes SET content = json_set(content, '$.content[0].content[0].marks', json('[{\"type\":\"foreshadowPayoff\"}]')) WHERE id='a'", [])?;
            Ok(())
        })?;
        let spec = spec_for_language("ja");
        let search = || {
            crate::search::run_search(
                request.db(),
                &request.epoch.caches.scene,
                &vec![0.0; spec.embedding_dim],
                "p1",
                Some("a"),
                1,
                false,
                &spec.full_model_id(),
                spec.embedding_dim,
                spec.chunker_version,
            )
        };
        assert!(search()?.is_empty());
        runtime.semantic_index_scene(&request, "p1", "a")?;
        assert_eq!(search()?[0].chunk_text, "A");
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_only_changed_scene_reaches_the_metered_boundary_once() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        let spec = spec_for_language("ja");
        request.db().with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET content = replace(content, 'A', 'Changed') WHERE id = 'b'",
                [],
            )?;
            Ok(())
        })?;
        let mut charged = Vec::new();
        for id in ["a", "b", "b"] {
            index_scene(
                &request,
                "p1",
                id,
                SceneIndexMode::Automatic,
                spec,
                || true,
                |text| {
                    charged.push((id, text.to_owned()));
                    Ok(vec![0.0; spec.embedding_dim])
                },
            )?;
        }
        assert_eq!(charged, [("b", "Changed".to_owned())]);
        assert_eq!(
            runtime
                .semantic_index_status(&request, "p1")?
                .stale_chunk_count,
            0
        );
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn freshness_rechecks_saved_body_and_project_at_recall_and_repairs_once_per_hash() -> Result<()>
    {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = indexed_scene_pair(&runtime)?;
        let spec = spec_for_language("ja");
        let search = || {
            search_with_repairs(
                request.db(),
                &request.epoch.caches.scene,
                &vec![0.0; spec.embedding_dim],
                "p1",
                Some("b"),
                1,
                false,
                IndexSpec {
                    model: &spec.full_model_id(),
                    dim: spec.embedding_dim,
                    chunker: spec.chunker_version,
                },
            )
        };
        let hit = search()?.hits.remove(0);
        let verify = |project| {
            runtime.verify_recall(
                &request,
                project,
                RecallKeys {
                    scenes: vec![hit.index_key.clone()],
                    messages: vec![],
                },
            )
        };
        assert_eq!(verify("p1")?.scene_ids, ["b"]);
        let foreign = verify("p2")?;
        assert!(foreign.scene_ids.is_empty() && foreign.repair_scene_ids.is_empty());
        for (value, requests) in [("B", 1), ("C", 1), ("B", 0)] {
            request.db().with_conn(|conn| {
                conn.execute("UPDATE tree_nodes SET content = ? WHERE id = 'b'", [value])?;
                Ok(())
            })?;
            let current = verify("p1")?;
            assert!(current.scene_ids.is_empty());
            assert_eq!(current.repair_scene_ids.len(), requests);
            assert!(search()?.repair_scene_ids.is_empty());
            assert!(search()?.hits.is_empty());
        }
        assert_eq!(
            runtime
                .scene_status(&request, "p1", true)?
                .stale_chunk_count,
            0
        );
        assert_eq!(
            runtime
                .semantic_index_status(&request, "p1")?
                .stale_chunk_count,
            1
        );
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    fn codex_reindex_request(runtime: &SemanticRuntime) -> Result<SemanticRequest> {
        let request = runtime.pin_request(|| Ok::<_, anyhow::Error>(database("p1")))?;
        request.db().with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO codex_types (id, project_id, slug, label) VALUES ('t', 'p1', 't', 'T');
                 INSERT INTO codex_entries (id, project_id, type, name, content) VALUES
                    ('a', 'p1', 't', 'A', '{}'), ('b', 'p1', 't', 'B', '{}'),
                    ('c', 'p1', 't', 'C', '{}');",
            )?;
            Ok(())
        })?;
        Ok(request)
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn public_codex_reindex_returns_without_reacquiring_admission() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = codex_reindex_request(&runtime)?;
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            tx.send(runtime.codex_reindex_all(&request, "p1")).unwrap();
        });
        // A nonempty run must reach model loading, not block on its own permit.
        let result = rx.recv_timeout(Duration::from_secs(5))?;
        worker.join().unwrap();
        assert!(result.unwrap_err().to_string().contains("is not installed"));
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn reindex_preserves_new_model_chunks_after_language_switch() -> Result<()> {
        use crate::spec::{SPEC_EN, SPEC_JA};

        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = codex_reindex_request(&runtime)?;
        let db = request.db();
        let ids = list_entry_ids_in_project(db, "p1")?;
        let store = |id: &str, spec: &EmbeddingModelSpec| -> Result<()> {
            let (text, hash) = read_codex_for_index(db, id)?.unwrap();
            let result = upsert_codex_chunk(
                db,
                id,
                &hash,
                &vec![0; spec.embedding_dim * 4],
                &text,
                &spec.full_model_id(),
                spec.embedding_dim,
                spec.chunker_version,
            )?;
            assert_eq!(result, CodexUpsertOutcome::Indexed(1));
            Ok(())
        };
        let outcome = runtime.reindex_items(&request, "p1", &SPEC_JA, &ids, None, |id| {
            store(id, &SPEC_JA)?;
            if id == "a" {
                db.with_conn(|conn| {
                    conn.execute("UPDATE projects SET language = 'en' WHERE id = 'p1'", [])?;
                    Ok(())
                })?;
                // The next entry's content hash is unchanged across models.
                store("b", &SPEC_EN)?;
            }
            Ok(Some(1))
        })?;
        let model: String = db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT model_id FROM codex_chunks WHERE entry_id = 'b'",
                [],
                |row| row.get(0),
            )?)
        })?;
        assert_eq!(model, SPEC_EN.full_model_id());
        assert_eq!(outcome.chunks_indexed, 1);
        assert_eq!(outcome.last_item_id, "a");
        let error = runtime
            .ensure_reindex_completed(&request, "p1", "codex", &outcome)
            .unwrap_err();
        assert_eq!(error.to_string(), BACKGROUND_CANCELLED_MESSAGE);
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn reindex_yields_to_search_then_indexes_every_entry_with_current_content() -> Result<()> {
        use std::sync::mpsc;

        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = codex_reindex_request(&runtime)?;
        let db = request.db();
        let ids = list_entry_ids_in_project(db, "p1")?;
        let admission = &runtime.embedder_admission;
        let (started, first_item) = mpsc::channel();
        // Use a fixed vector instead of requiring an installed ONNX model.
        let (outcome, hits) = std::thread::scope(|scope| -> Result<_> {
            let search = scope.spawn(move || -> Result<_> {
                first_item.recv_timeout(Duration::from_secs(5))?;
                admission.foreground(|| {
                    let hits = run_codex_search(
                        db,
                        &CodexSearchCache::default(),
                        &[1.0],
                        "p1",
                        10,
                        "model",
                        1,
                        "v1",
                    )?;
                    db.with_conn(|conn| {
                        conn.execute(
                            "UPDATE codex_entries SET name = 'Edited' WHERE id = 'b'",
                            [],
                        )?;
                        Ok(())
                    })?;
                    Ok(hits)
                })
            });
            let spec = spec_for_language("ja");
            let outcome = runtime.reindex_items(&request, "p1", spec, &ids, None, |id| {
                let (text, hash) = read_codex_for_index(db, id)?.unwrap();
                if id == "a" {
                    started.send(())?;
                    assert!(admission.wait_for_foreground_waiters(1));
                }
                let result = upsert_codex_chunk(
                    db,
                    id,
                    &hash,
                    &1.0_f32.to_le_bytes(),
                    &text,
                    "model",
                    1,
                    "v1",
                )?;
                assert_eq!(result, CodexUpsertOutcome::Indexed(1));
                Ok(Some(1))
            })?;
            Ok((outcome, search.join().unwrap()?))
        })?;
        let status = collect_codex_index_status(db, "p1", "model", 1, "v1")?;
        assert_eq!(status.total_entry_count, 3);
        assert_eq!(status.indexed_entry_count, status.total_entry_count);
        assert_eq!(outcome.chunks_indexed, status.total_entry_count);
        assert_eq!(
            hits.len(),
            1,
            "search should run between the first two items"
        );
        assert_eq!(hits[0].entry_id, "a");
        let (text, hash) = read_codex_for_index(db, "b")?.unwrap();
        let indexed = db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT text, content_hash FROM codex_chunks WHERE entry_id = 'b'",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?)
        })?;
        assert!(text.contains("Edited"));
        assert_eq!(indexed, (text, hash));
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn reindex_search_never_returns_the_previous_event_title() -> Result<()> {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let request = runtime.pin_request(|| Ok::<_, anyhow::Error>(database("p1")))?;
        let db = request.db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO events (id, project_id, title, ordinal, kind, created_at, updated_at)
                 VALUES ('a', 'p1', 'First', 'a0', 'generic', datetime('now'), datetime('now')),
                        ('b', 'p1', 'Before', 'a1', 'generic', datetime('now'), datetime('now'));",
            )?;
            Ok(())
        })?;
        let index = |id: &str| -> Result<()> {
            let (text, hash) = read_event_for_index(db, id)?.unwrap();
            upsert_event_chunk(db, id, &hash, &1.0_f32.to_le_bytes(), &text, "m", 1, "v")?;
            request.epoch.caches.events.invalidate(id)
        };
        let search =
            |cache: &EventsSearchCache| run_events_search(db, cache, &[1.0], "p1", 10, "m", 1, "v");
        let cache = &request.epoch.caches.events;
        index("b")?;
        assert_eq!(search(cache)?[0].title, "Before");

        let ids = ["a".to_owned(), "b".to_owned()];
        let spec = spec_for_language("ja");
        let outcome = runtime.reindex_items(&request, "p1", spec, &ids, None, |id| {
            index(id)?;
            if id == "a" {
                db.with_conn(|conn| {
                    conn.execute(
                        "UPDATE events SET title = 'After', kind = 'birth' WHERE id = 'b'",
                        [],
                    )?;
                    Ok(())
                })?;
                for cache in [cache, &EventsSearchCache::new()] {
                    let hits = search(cache)?;
                    assert!(hits.iter().any(|hit| hit.event_id == "a"));
                    let edited = hits.iter().find(|hit| hit.event_id == "b").unwrap();
                    assert_eq!(edited.title, "After");
                    assert_eq!(edited.kind, "birth");
                }
            }
            Ok(Some(1))
        })?;
        assert_eq!(outcome.chunks_indexed, 2);
        assert!(search(cache)?.iter().any(|hit| hit.title == "After"));
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn reindex_reports_last_scene_on_cancellation_but_propagates_item_errors() -> Result<()> {
        let events = Arc::new(RecordingEvents::default());
        let runtime = runtime(Arc::clone(&events));
        let request = runtime.pin_request(|| Ok::<_, anyhow::Error>(database("p1")))?;
        let ids = ["a".to_owned(), "b".to_owned()];
        let spec = spec_for_language("ja");
        let error = runtime
            .reindex_items(&request, "p1", spec, &ids, Some("run"), |_| {
                anyhow::bail!("index error")
            })
            .unwrap_err();
        assert_eq!(error.to_string(), "index error");
        assert!(events.values.lock().unwrap().is_empty());

        let outcome = runtime.reindex_items(&request, "p1", spec, &ids, Some("run"), |id| {
            assert_eq!(id, "a");
            runtime.semantic_cancel_background();
            Ok(Some(2))
        })?;
        assert_eq!(outcome.chunks_indexed, 2);
        assert_eq!(outcome.last_item_id, "a");
        let values = events.values.lock().unwrap();
        assert_eq!(values.len(), 2);
        assert_eq!(values[0].1["done"], false);
        assert_eq!(values[1].1["done"], true);
        assert_eq!(values[1].1["sceneId"], "a");
        assert_eq!(values[1].1["sceneIndex"], 1);
        assert_eq!(values[1].1["totalScenes"], 2);
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn reindex_reports_terminal_progress_to_other_windows_after_partial_failure() -> Result<()> {
        let events = Arc::new(RecordingEvents::default());
        let runtime = runtime(Arc::clone(&events));
        let request = runtime.pin_request(|| Ok::<_, anyhow::Error>(database("p1")))?;
        let ids = ["a".to_owned(), "b".to_owned()];
        let result = runtime.reindex_items(
            &request,
            "p1",
            spec_for_language("ja"),
            &ids,
            Some("run"),
            |id| {
                if id == "b" {
                    anyhow::bail!("index error");
                }
                Ok(Some(2))
            },
        );
        assert_eq!(result.unwrap_err().to_string(), "index error");
        let values = events.values.lock().unwrap();
        assert_eq!(values.len(), 2);
        let (name, payload) = &values[1];
        assert_eq!(name, REINDEX_PROGRESS_EVENT);
        assert_eq!(payload["done"], true);
        assert_eq!(payload["sceneIndex"], 1);
        assert_eq!(payload["runId"], "run");
        assert_eq!(payload["projectId"], "p1");
        Ok(())
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn bulk_reindex_is_single_flight_per_epoch_domain_and_project() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();
        let starts = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let mut handles = Vec::new();
        for index in 0..2 {
            let runtime = Arc::clone(&runtime);
            let request = request.clone();
            let starts = Arc::clone(&starts);
            let barrier = Arc::clone(&barrier);
            let run_id = format!("run-{index}");
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                let completion = runtime
                    .run_reindex_singleflight(
                        &request,
                        ReindexDomain::Scene,
                        "p1",
                        &crate::spec::SPEC_JA,
                        Some((&run_id, SceneIndexMode::Manual)),
                        || Ok(&crate::spec::SPEC_JA),
                        |_spec| {
                            starts.fetch_add(1, Ordering::SeqCst);
                            std::thread::sleep(std::time::Duration::from_millis(100));
                            Ok(ReindexOutcome {
                                cancelled: false,
                                chunks_indexed: 7,
                                total_items: 3,
                                last_item_id: "s3".to_string(),
                            })
                        },
                    )
                    .unwrap();
                (
                    completion.outcome.chunks_indexed,
                    completion.joined_existing,
                    completion.leader_run_id,
                )
            }));
        }
        let results: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        assert!(results.iter().all(|result| result.0 == 7));
        assert_eq!(results.iter().filter(|result| result.1).count(), 1);
        assert_eq!(results.iter().filter(|result| !result.1).count(), 1);
        assert_eq!(results[0].2, results[1].2);
        assert_eq!(starts.load(Ordering::SeqCst), 1);
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn different_model_reindex_waits_then_runs_in_all_domains() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();

        for domain in [
            ReindexDomain::Scene,
            ReindexDomain::Codex,
            ReindexDomain::Events,
            ReindexDomain::Chat,
        ] {
            let (started_tx, started_rx) = std::sync::mpsc::channel();
            let release_old = Arc::new((Mutex::new(false), Condvar::new()));
            let active = Arc::new(AtomicUsize::new(0));
            let max_active = Arc::new(AtomicUsize::new(0));
            let operation_count = Arc::new(AtomicUsize::new(0));
            let final_model = Arc::new(Mutex::new(String::new()));

            let spawn_flight = |spec: &'static EmbeddingModelSpec,
                                model_id: &'static str,
                                wait_for_release: bool| {
                let runtime = Arc::clone(&runtime);
                let request = request.clone();
                let started_tx = started_tx.clone();
                let release_old = Arc::clone(&release_old);
                let active = Arc::clone(&active);
                let max_active = Arc::clone(&max_active);
                let operation_count = Arc::clone(&operation_count);
                let final_model = Arc::clone(&final_model);
                std::thread::spawn(move || {
                    runtime.run_reindex_singleflight(
                        &request,
                        domain,
                        "p1",
                        spec,
                        None,
                        || Ok(spec),
                        |_actual_spec| {
                            operation_count.fetch_add(1, Ordering::SeqCst);
                            let now_active = active.fetch_add(1, Ordering::SeqCst) + 1;
                            max_active.fetch_max(now_active, Ordering::SeqCst);
                            started_tx.send(model_id).unwrap();
                            if wait_for_release {
                                let (lock, ready) = &*release_old;
                                let mut released = lock.lock().unwrap();
                                while !*released {
                                    released = ready.wait(released).unwrap();
                                }
                            }
                            *final_model.lock().unwrap() = model_id.to_string();
                            active.fetch_sub(1, Ordering::SeqCst);
                            Ok(ReindexOutcome {
                                chunks_indexed: 1,
                                total_items: 1,
                                cancelled: false,
                                last_item_id: model_id.to_string(),
                            })
                        },
                    )
                })
            };

            let old = spawn_flight(&crate::spec::SPEC_JA, "ja", true);
            assert_eq!(
                started_rx
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .expect("old model flight must start"),
                "ja"
            );
            let new = spawn_flight(&crate::spec::SPEC_EN, "en", false);

            assert!(
                started_rx
                    .recv_timeout(std::time::Duration::from_millis(250))
                    .is_err(),
                "{domain:?} ran different model flights concurrently"
            );
            {
                let (lock, ready) = &*release_old;
                *lock.lock().unwrap() = true;
                ready.notify_all();
            }
            assert_eq!(
                started_rx
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .expect("new model flight must run after old model"),
                "en"
            );
            old.join().unwrap().unwrap();
            new.join().unwrap().unwrap();
            assert_eq!(operation_count.load(Ordering::SeqCst), 2);
            assert_eq!(max_active.load(Ordering::SeqCst), 1);
            assert_eq!(&*final_model.lock().unwrap(), "en");
        }
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn different_model_runs_even_when_prior_flight_failed() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let old_runtime = Arc::clone(&runtime);
        let old_request = request.clone();
        let old_release = Arc::clone(&release);
        let old = std::thread::spawn(move || {
            old_runtime.run_reindex_singleflight(
                &old_request,
                ReindexDomain::Scene,
                "p1",
                &crate::spec::SPEC_JA,
                None,
                || Ok(&crate::spec::SPEC_JA),
                |_spec| {
                    started_tx.send("ja").unwrap();
                    let (lock, ready) = &*old_release;
                    let mut released = lock.lock().unwrap();
                    while !*released {
                        released = ready.wait(released).unwrap();
                    }
                    anyhow::bail!("old model failed")
                },
            )
        });
        assert_eq!(
            started_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap(),
            "ja"
        );

        let ran_new = Arc::new(AtomicUsize::new(0));
        let new_ran = Arc::clone(&ran_new);
        let new_runtime = Arc::clone(&runtime);
        let new_request = request.clone();
        let new = std::thread::spawn(move || {
            new_runtime.run_reindex_singleflight(
                &new_request,
                ReindexDomain::Scene,
                "p1",
                &crate::spec::SPEC_EN,
                None,
                || Ok(&crate::spec::SPEC_EN),
                |_spec| {
                    new_ran.fetch_add(1, Ordering::SeqCst);
                    Ok(ReindexOutcome {
                        chunks_indexed: 1,
                        total_items: 1,
                        cancelled: false,
                        last_item_id: "en".to_string(),
                    })
                },
            )
        });
        {
            let (lock, ready) = &*release;
            *lock.lock().unwrap() = true;
            ready.notify_all();
        }
        assert!(old.join().unwrap().is_err());
        assert_eq!(new.join().unwrap().unwrap().outcome.last_item_id, "en");
        assert_eq!(ran_new.load(Ordering::SeqCst), 1);
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn obsolete_waiter_never_labels_a_flight_with_the_wrong_actual_spec() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();
        let current_language = Arc::new(AtomicUsize::new(0)); // 0=ja, 1=en
        let release_old = Arc::new((Mutex::new(false), Condvar::new()));
        let release_second = Arc::new((Mutex::new(false), Condvar::new()));
        let (old_started_tx, old_started_rx) = std::sync::mpsc::channel();
        let (second_started_tx, second_started_rx) = std::sync::mpsc::channel();
        let operation_count = Arc::new(AtomicUsize::new(0));
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let final_model = Arc::new(Mutex::new(String::new()));

        let old_runtime = Arc::clone(&runtime);
        let old_request = request.clone();
        let old_release = Arc::clone(&release_old);
        let old_count = Arc::clone(&operation_count);
        let old_active = Arc::clone(&active);
        let old_max = Arc::clone(&max_active);
        let old_final = Arc::clone(&final_model);
        let old_current = Arc::clone(&current_language);
        let old = std::thread::spawn(move || {
            old_runtime.run_reindex_singleflight(
                &old_request,
                ReindexDomain::Scene,
                "p1",
                &crate::spec::SPEC_JA,
                None,
                || {
                    Ok(if old_current.load(Ordering::SeqCst) == 0 {
                        &crate::spec::SPEC_JA
                    } else {
                        &crate::spec::SPEC_EN
                    })
                },
                |actual_spec| {
                    old_count.fetch_add(1, Ordering::SeqCst);
                    let now = old_active.fetch_add(1, Ordering::SeqCst) + 1;
                    old_max.fetch_max(now, Ordering::SeqCst);
                    assert_eq!(actual_spec.dir_name, crate::spec::SPEC_JA.dir_name);
                    old_started_tx.send(()).unwrap();
                    let (lock, ready) = &*old_release;
                    let mut released = lock.lock().unwrap();
                    while !*released {
                        released = ready.wait(released).unwrap();
                    }
                    *old_final.lock().unwrap() = "ja".to_string();
                    old_active.fetch_sub(1, Ordering::SeqCst);
                    Ok(ReindexOutcome {
                        chunks_indexed: 1,
                        total_items: 1,
                        cancelled: false,
                        last_item_id: "ja-old".to_string(),
                    })
                },
            )
        });
        old_started_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();

        // EN request is accepted while JA is running.
        current_language.store(1, Ordering::SeqCst);
        let en_runtime = Arc::clone(&runtime);
        let en_request = request.clone();
        let en_current = Arc::clone(&current_language);
        let en_count = Arc::clone(&operation_count);
        let en_active = Arc::clone(&active);
        let en_max = Arc::clone(&max_active);
        let en_final = Arc::clone(&final_model);
        let en_release = Arc::clone(&release_second);
        let en = std::thread::spawn(move || {
            en_runtime.run_reindex_singleflight(
                &en_request,
                ReindexDomain::Scene,
                "p1",
                &crate::spec::SPEC_EN,
                None,
                || {
                    Ok(if en_current.load(Ordering::SeqCst) == 0 {
                        &crate::spec::SPEC_JA
                    } else {
                        &crate::spec::SPEC_EN
                    })
                },
                |actual_spec| {
                    en_count.fetch_add(1, Ordering::SeqCst);
                    let now = en_active.fetch_add(1, Ordering::SeqCst) + 1;
                    en_max.fetch_max(now, Ordering::SeqCst);
                    let selected = actual_spec.dir_name;
                    second_started_tx.send(selected).unwrap();
                    let (lock, ready) = &*en_release;
                    let mut released = lock.lock().unwrap();
                    while !*released {
                        released = ready.wait(released).unwrap();
                    }
                    *en_final.lock().unwrap() = selected.to_string();
                    en_active.fetch_sub(1, Ordering::SeqCst);
                    Ok(ReindexOutcome {
                        chunks_indexed: 1,
                        total_items: 1,
                        cancelled: false,
                        last_item_id: selected.to_string(),
                    })
                },
            )
        });

        // Project toggles back to JA. This request must join the old JA flight;
        // it must not become a third operation after the queued EN-labelled one.
        current_language.store(0, Ordering::SeqCst);
        let ja2_runtime = Arc::clone(&runtime);
        let ja2_request = request.clone();
        let ja2_count = Arc::clone(&operation_count);
        let ja2_current = Arc::clone(&current_language);
        let ja2 = std::thread::spawn(move || {
            ja2_runtime.run_reindex_singleflight(
                &ja2_request,
                ReindexDomain::Scene,
                "p1",
                &crate::spec::SPEC_JA,
                None,
                || {
                    Ok(if ja2_current.load(Ordering::SeqCst) == 0 {
                        &crate::spec::SPEC_JA
                    } else {
                        &crate::spec::SPEC_EN
                    })
                },
                |_actual_spec| {
                    ja2_count.fetch_add(1, Ordering::SeqCst);
                    Ok(ReindexOutcome {
                        chunks_indexed: 1,
                        total_items: 1,
                        cancelled: false,
                        last_item_id: "unexpected-ja3".to_string(),
                    })
                },
            )
        });

        let key = FlightKey {
            generation: request.epoch.generation,
            domain: ReindexDomain::Scene,
            project_id: "p1".to_string(),
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let waiter_count = runtime
                .reindex_flights
                .lock()
                .unwrap()
                .get(&key)
                .map(Arc::strong_count)
                .unwrap_or(0);
            if waiter_count >= 4 {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "waiters did not register"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        {
            let (lock, ready) = &*release_old;
            *lock.lock().unwrap() = true;
            ready.notify_all();
        }

        // The EN-labelled waiter must discard that obsolete label, register a
        // JA flight, and only then begin its operation with actual JA.
        assert_eq!(
            second_started_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap(),
            crate::spec::SPEC_JA.dir_name
        );

        // Toggle to EN again while the second (actual JA) operation is active.
        // This EN request must wait for JA and then execute actual EN; it must
        // never join merely because the original waiter was labelled EN.
        current_language.store(1, Ordering::SeqCst);
        let en2_runtime = Arc::clone(&runtime);
        let en2_request = request.clone();
        let en2_current = Arc::clone(&current_language);
        let en2_count = Arc::clone(&operation_count);
        let en2_active = Arc::clone(&active);
        let en2_max = Arc::clone(&max_active);
        let en2_final = Arc::clone(&final_model);
        let en2 = std::thread::spawn(move || {
            en2_runtime.run_reindex_singleflight(
                &en2_request,
                ReindexDomain::Scene,
                "p1",
                &crate::spec::SPEC_EN,
                None,
                || {
                    Ok(if en2_current.load(Ordering::SeqCst) == 0 {
                        &crate::spec::SPEC_JA
                    } else {
                        &crate::spec::SPEC_EN
                    })
                },
                |actual_spec| {
                    en2_count.fetch_add(1, Ordering::SeqCst);
                    let now = en2_active.fetch_add(1, Ordering::SeqCst) + 1;
                    en2_max.fetch_max(now, Ordering::SeqCst);
                    *en2_final.lock().unwrap() = actual_spec.dir_name.to_string();
                    en2_active.fetch_sub(1, Ordering::SeqCst);
                    Ok(ReindexOutcome {
                        chunks_indexed: 1,
                        total_items: 1,
                        cancelled: false,
                        last_item_id: actual_spec.dir_name.to_string(),
                    })
                },
            )
        });

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let waiter_count = runtime
                .reindex_flights
                .lock()
                .unwrap()
                .get(&key)
                .map(Arc::strong_count)
                .unwrap_or(0);
            if waiter_count >= 3 {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "final EN waiter did not register"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        {
            let (lock, ready) = &*release_second;
            *lock.lock().unwrap() = true;
            ready.notify_all();
        }

        old.join().unwrap().unwrap();
        en.join().unwrap().unwrap();
        ja2.join().unwrap().unwrap();
        en2.join().unwrap().unwrap();
        assert_eq!(operation_count.load(Ordering::SeqCst), 3);
        assert_eq!(max_active.load(Ordering::SeqCst), 1);
        assert_eq!(&*final_model.lock().unwrap(), crate::spec::SPEC_EN.dir_name);
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn joined_scene_flight_emits_terminal_for_distinct_follower_run_only() {
        let events = Arc::new(RecordingEvents::default());
        let runtime = runtime(Arc::clone(&events));
        let completion = SingleflightCompletion {
            outcome: ReindexOutcome {
                cancelled: false,
                chunks_indexed: 9,
                total_items: 4,
                last_item_id: "scene-4".to_string(),
            },
            joined_existing: true,
            leader_run_id: Some("leader".to_string()),
        };
        runtime.emit_joined_scene_completion(&completion, "p1", "follower");
        runtime.emit_joined_scene_completion(&completion, "p1", "leader");

        let values = events.values.lock().unwrap();
        assert_eq!(values.len(), 1, "leader run must not get a duplicate done");
        let (_, payload) = &values[0];
        assert_eq!(payload["runId"], "follower");
        assert_eq!(payload["projectId"], "p1");
        assert_eq!(payload["sceneIndex"], 4);
        assert_eq!(payload["totalScenes"], 4);
        assert_eq!(payload["chunksIndexed"], 9);
        assert_eq!(payload["done"], true);
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn singleflight_operation_panic_releases_all_waiters() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();
        let starts = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let runtime = Arc::clone(&runtime);
            let request = request.clone();
            let starts = Arc::clone(&starts);
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                runtime
                    .run_reindex_singleflight(
                        &request,
                        ReindexDomain::Scene,
                        "p1",
                        &crate::spec::SPEC_JA,
                        Some(("run", SceneIndexMode::Manual)),
                        || Ok(&crate::spec::SPEC_JA),
                        |_spec| {
                            starts.fetch_add(1, Ordering::SeqCst);
                            std::thread::sleep(std::time::Duration::from_millis(100));
                            panic!("synthetic reindex panic")
                        },
                    )
                    .err()
                    .map(|error| error.to_string())
                    .expect("panic must become an error")
            }));
        }
        let errors: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        assert_eq!(starts.load(Ordering::SeqCst), 1);
        assert!(errors
            .iter()
            .all(|error| error.contains("synthetic reindex panic")));
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn zero_scene_reindex_emits_done_with_project_and_run() {
        let events = Arc::new(RecordingEvents::default());
        let runtime = runtime(Arc::clone(&events));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();
        assert_eq!(
            runtime
                .semantic_reindex_all(&request, "p1", Some("run-1"))
                .unwrap(),
            0
        );
        let values = events.values.lock().unwrap();
        let (_, payload) = values.last().expect("done event");
        assert_eq!(payload["done"], true);
        assert_eq!(payload["totalScenes"], 0);
        assert_eq!(payload["projectId"], "p1");
        assert_eq!(payload["runId"], "run-1");
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn reindex_rejects_empty_and_overlong_run_ids() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let db = database("p1");
        let request = runtime
            .pin_request(|| Ok::<_, anyhow::Error>(Arc::clone(&db)))
            .unwrap();
        assert!(runtime
            .semantic_reindex_all(&request, "p1", Some(""))
            .is_err());
        assert!(runtime
            .semantic_reindex_all(&request, "p1", Some(&"x".repeat(257)))
            .is_err());
    }

    #[cfg(feature = "semantic-embedding")]
    #[test]
    fn dropping_download_job_releases_inflight_slot() {
        let runtime = runtime(Arc::new(RecordingEvents::default()));
        let first = runtime.semantic_download_model("en").unwrap();
        let ModelDownloadStart::Start(job) = first else {
            panic!("first request must own the job")
        };
        assert!(matches!(
            runtime.semantic_download_model("en").unwrap(),
            ModelDownloadStart::Downloading
        ));
        drop(job);
        assert!(matches!(
            runtime.semantic_download_model("en").unwrap(),
            ModelDownloadStart::Start(_)
        ));
    }
}
