//! Tauri / Electron で共有する PostEffects 実行エンジン。
//! 設計書: docs/Grimodex_PostEffects設計書.md
//!
//! 実行フロー:
//!   start_post_effect_run → 即 run_id 返却 (fire-and-forget)
//!     → tokio::spawn で run_consistency_task / run_intra_task を実行
//!     → post_effect:progress / :partial / :done / :error イベントを emit

use anyhow::Context;
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;
use uuid::Uuid;

use grimodex_ai::{AiProvider, AiSettings};
use grimodex_db::{read_db_clock, AppError, Database, PinnedWorkspaceDb};

mod audit;
pub mod send;
use audit::*;

#[cfg(test)]
mod audit_tests;

/// PostEffect runner がシェルへ要求する最小機能。
///
/// generic method を持つため object-safe ではないが、runner 自体も runtime 型で
/// monomorphize する。Tauri は AppHandle、napi は Arc<AppState> の薄い adapter で
/// 実装し、DB・イベント・abort state の正本をそれぞれの常駐 state に保つ。
pub trait PostEffectRuntime: Clone + Send + Sync + 'static {
    /// 現在 workspace の DB をこの runtime clone へ固定する。start は cache 照合・
    /// running INSERT より前に必ず呼び、detached worker の全 DB 操作を同じ Arc へ
    /// 着弾させる。abort command は未 pin runtime のまま registry の binding を使う。
    fn pin_database(&self) -> Result<Self, AppError>;

    /// pin 済み DB。新規 run を abort registry へ束縛するために使う。
    fn pinned_database(&self) -> Option<PinnedWorkspaceDb>;

    fn with_db<T, F>(&self, f: F) -> Result<T, AppError>
    where
        F: FnOnce(&Database) -> anyhow::Result<T>;

    /// emit は従来どおり best-effort。シェル固有の失敗は adapter 側で握る。
    fn emit(&self, channel: &str, payload: Value);

    fn abort_registry(&self) -> &PostEffectAbortRegistry;

    fn bind_abort_database(&self, run_id: &str) {
        if let Some(db) = self.pinned_database() {
            self.abort_registry().bind_database(run_id, db);
        } else {
            tracing::error!(run_id, "post-effect run has no pinned database to bind");
        }
    }

    /// registry lock → DB CAS → aborted insert を1 critical sectionにする。
    /// worker の `is_aborted` も同じ lock を取るため、CAS後かつflag前に次sceneを
    /// 開始する TOCTOU window は存在しない。
    fn request_abort_if<F>(&self, run_id: &str, request: F) -> Result<bool, AppError>
    where
        F: FnOnce(Option<&PinnedWorkspaceDb>) -> Result<bool, AppError>,
    {
        self.abort_registry().request_if(run_id, request)
    }

    fn is_aborted(&self, run_id: &str) -> bool {
        self.abort_registry().is_aborted(run_id)
    }

    fn clear_abort(&self, run_id: &str) {
        self.abort_registry().clear(run_id);
    }
}

/// 1 回の post-effect API 呼び出しに必要な値。
/// role override を使わない effect は model_override=None / role_override=default
/// を渡すことで、現行 Tauri の非対称な override 契約をそのまま保存する。
#[derive(Clone, Copy)]
pub struct PostEffectAiRequest<'a> {
    pub model_override: Option<&'a str>,
    pub role_override: &'a RoleProviderOverride,
    pub system_prompt: &'a str,
    pub codex_content: Option<&'a str>,
    pub scene_content: &'a str,
}

/// API 生応答と、annotation metadata に記録する実効モデル。
#[derive(Debug)]
pub struct PostEffectAiOutput {
    pub raw_response: String,
    pub detected_model: String,
}

/// Secret-free route snapshot resolved by the shell immediately before the
/// request is dispatched. Only endpoint identity and normalized host are
/// exposed; API keys, headers, cookies, and query strings never cross this
/// boundary.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PostEffectAiResolvedRoute {
    pub provider: String,
    pub model: String,
    pub api_variant: Option<String>,
    pub endpoint_id: Option<String>,
    pub endpoint_host: Option<String>,
    /// Exact credential-free body prepared from the same settings snapshot as
    /// the subsequent provider dispatch. `None` means the client cannot prove
    /// body identity and the audit execution must remain partial.
    pub effective_request: Option<grimodex_ai::PreparedPostEffectRequest>,
    pub limitations: Vec<String>,
}

pub type PostEffectAiCallFuture<'a> =
    Pin<Box<dyn Future<Output = anyhow::Result<PostEffectAiOutput>> + Send + 'a>>;
pub type PostEffectAiDispatch<'a> = Box<dyn FnOnce() -> PostEffectAiCallFuture<'a> + Send + 'a>;

impl PostEffectAiResolvedRoute {
    pub fn from_settings(settings: &AiSettings) -> Self {
        let api_variant = grimodex_ai::resolve_api_variant(None, settings, &settings.model);
        let base_url = settings
            .provider
            .openai_compat_base_url(settings.endpoints(), api_variant.as_deref());
        Self {
            provider: settings.provider.to_string(),
            model: settings.model.clone(),
            api_variant,
            endpoint_id: matches!(settings.provider, AiProvider::OpenaiCompatible)
                .then(|| settings.active_openai_compatible_endpoint_id.clone())
                .flatten(),
            endpoint_host: normalized_endpoint_host(&base_url),
            effective_request: None,
            limitations: vec!["exact-effective-request-body-unavailable".to_string()],
        }
    }

    pub fn from_settings_and_prepared(
        settings: &AiSettings,
        effective_request: grimodex_ai::PreparedPostEffectRequest,
    ) -> Self {
        let mut route = Self::from_settings(settings);
        route.effective_request = Some(effective_request);
        route.limitations.clear();
        route
    }
}

/// 設定・secret 解決と HTTP 呼び出しを shell から注入する seam。
///
/// Tauri 実装は call ごとに ai-settings + keyring を読み、Electron 実装は main が
/// safeStorage から作った snapshot を使う。Fake 実装で error / panic / partial
/// failure をネットワーク無しに駆動できる。
pub trait PostEffectAiClient: Clone + Send + Sync + 'static {
    /// Resolve the exact secret-free provider route used by `call`. The
    /// returned snapshot is durably audited before `call` is invoked.
    fn resolve_audit_route(&self, request: &PostEffectAiRequest<'_>) -> PostEffectAiResolvedRoute;

    /// Prepare the exact call future together with its route snapshot. Shells
    /// whose settings can change at runtime override this method so the
    /// prepared audit record and subsequent dispatch share one settings
    /// snapshot. The default is sufficient for immutable clients and tests.
    fn prepare_call<'a>(
        &'a self,
        request: PostEffectAiRequest<'a>,
    ) -> anyhow::Result<(PostEffectAiResolvedRoute, PostEffectAiDispatch<'a>)> {
        let route = self.resolve_audit_route(&request);
        let dispatch: PostEffectAiDispatch<'a> = Box::new(move || self.call(request));
        Ok((route, dispatch))
    }

    fn call<'a>(
        &'a self,
        request: PostEffectAiRequest<'a>,
    ) -> Pin<Box<dyn Future<Output = anyhow::Result<PostEffectAiOutput>> + Send + 'a>>;
}

async fn call_post_effect_ai_audited<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    request: PostEffectAiRequest<'_>,
) -> anyhow::Result<PostEffectAiOutput>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    let database = runtime
        .pinned_database()
        .context("post-effect AI audit requires the start database to remain pinned")?;
    let context = post_effect_audit_context(&database, project_id, run_id, scene_id, None)
        .context("load post-effect AI audit operation metadata from pinned database")?;
    call_post_effect_ai_with_appender(database, ai, context, request).await
}

fn append_post_effect_scene_non_execution<R: PostEffectRuntime>(
    runtime: &R,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    event_type: &str,
    reason: &str,
) -> anyhow::Result<()> {
    let database = runtime
        .pinned_database()
        .context("post-effect non-execution audit requires pinned start database")?;
    let context = post_effect_audit_context(database.as_ref(), project_id, run_id, scene_id, None)?;
    append_post_effect_non_execution(
        database,
        context,
        event_type,
        reason,
        None,
        serde_json::json!({}),
    )?;
    Ok(())
}

/// run_id 単位の中止要求と開始元DB binding。clone は同じ state を共有する。
#[derive(Default)]
struct PostEffectAbortState {
    aborted: HashSet<String>,
    /// Set while the process-wide startup stop is being applied. A run that
    /// binds after `abort_all` has taken its snapshot must still be cancelled.
    abort_all_pending: bool,
    /// start 時の pinned DB。workspace switch 後の abort command も開始元 run を
    /// cancel できるよう run_id と一緒に保持する。
    databases: HashMap<String, PinnedWorkspaceDb>,
    signals: HashMap<String, tokio::sync::watch::Sender<bool>>,
}

impl PostEffectAbortState {
    fn mark(&mut self, run_id: &str) {
        self.aborted.insert(run_id.to_owned());
        if let Some(signal) = self.signals.get(run_id) {
            signal.send_replace(true);
        }
    }
}

#[derive(Clone, Default)]
pub struct PostEffectAbortRegistry {
    state: Arc<Mutex<PostEffectAbortState>>,
}

impl PostEffectAbortRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, PostEffectAbortState> {
        // poison は前保持者の panic 痕。フラグ集合は回復して継続できる。
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn request(&self, run_id: &str) {
        self.lock().mark(run_id);
    }

    pub fn bind_database(&self, run_id: &str, db: PinnedWorkspaceDb) {
        let mut state = self.lock();
        state.databases.insert(run_id.to_string(), db);
        if state.abort_all_pending {
            state.mark(run_id);
        }
    }

    /// lock を保持したまま DB ownership/running CAS を実行し、成功したときだけ
    /// abort flag を立てる。`request` callback は binding 済み DB を優先利用する。
    pub fn request_if<F>(&self, run_id: &str, request: F) -> Result<bool, AppError>
    where
        F: FnOnce(Option<&PinnedWorkspaceDb>) -> Result<bool, AppError>,
    {
        let mut state = self.lock();
        let changed = request(state.databases.get(run_id))?;
        if changed {
            state.mark(run_id);
        }
        Ok(changed)
    }

    pub fn is_aborted(&self, run_id: &str) -> bool {
        self.lock().aborted.contains(run_id)
    }

    /// Request cancellation for every run still owned by this process. The
    /// dispatch barrier waits for the corresponding Native permits to drop;
    /// this registry only publishes the scoped cancellation flags.
    pub fn abort_all(&self) -> usize {
        let mut state = self.lock();
        state.abort_all_pending = true;
        let run_ids: Vec<String> = state.databases.keys().cloned().collect();
        let count = run_ids.len();
        for id in run_ids {
            state.mark(&id);
        }
        count
    }

    /// Finish the process-wide stop barrier after every Native dispatch lease
    /// has drained. Admissions are already closed, so no run can bind between
    /// this reset and the next startup publication.
    pub fn clear_abort_all(&self) {
        self.lock().abort_all_pending = false;
    }

    /// Whether a process-wide abort-all request is in force (the D2a stop
    /// barrier keeps it past its bound; DA-2 DR-DA2-20).
    pub fn abort_all_pending(&self) -> bool {
        self.lock().abort_all_pending
    }

    pub fn clear(&self, run_id: &str) {
        let mut state = self.lock();
        state.aborted.remove(run_id);
        state.databases.remove(run_id);
        state.signals.remove(run_id);
    }
}

// ---------------------------------------------------------------------------
// プロンプトバージョン定数 — FE 側 (consistencyPayloadBuilder.ts /
// typoPayloadBuilder.ts) と必ず同値であること。プロンプト本文の変更時は
// 両側を同期して bump し、cache key が新しい input_hash と再計算される。
// ---------------------------------------------------------------------------

const CONSISTENCY_PROMPT_VERSION: &str = "consistency_v1.4";
const INTRA_PROMPT_VERSION: &str = "intra_scene_consistency_v1.2";
// impact_review (影響度レビュー): 変更された Codex 設定 (old→new) に対し本文中の
// 矛盾箇所を指摘する。FE 側 (consistencyPayloadBuilder.ts) と必ず同値であること。
const IMPACT_REVIEW_PROMPT_VERSION: &str = "impact_review_v1.1";
const TYPO_PROMPT_VERSION: &str = "typo_detection_v1.2";
const REVIEW_PROMPT_VERSION: &str = "review_v1.1";
const INTENT_DRIFT_PROMPT_VERSION: &str = "intent_drift_v1.1";
// timeline_consistency は multi (folder/project) スコープ専用。multi コマンドは
// prompt_version を検証しない (TS が timelinePayloadBuilder で権威を持つ) ため、
// Rust 側に prompt_version const は持たない。
// v2.0: ペルソナを bare label から genre/想定読者プロフィールを織り込んだ
// brief 注入へ刷新 (TS pseudoCommentPayloadBuilder と同期)。
const PSEUDO_COMMENT_PROMPT_VERSION: &str = "pseudo_comment_v2.1";
const LIVE_PSEUDO_COMMENT_PROMPT_VERSION: &str = "pseudo_comment_live_v1.0";
const META_STRUCTURE_PROMPT_VERSION: &str = "meta_structure_v1.2";

// システムプロンプト本文は FE catalog (src/prompts/ja/postEffect.ts) で管理し、
// `StartPostEffectRunArgs.system_prompt` として IPC 経由で渡される。
// AUDIT POINT: cache_control は Codex prefix と Scene の境界に正確に挿入される。
// call_post_effect_api がこの前提でキャッシュ境界を制御する。

// ---------------------------------------------------------------------------
// Input / Output 型
// ---------------------------------------------------------------------------

#[derive(Clone, Deserialize)]
pub struct StartPostEffectRunArgs {
    project_id: String,
    effect_type: String,
    scope_type: String,
    scope_target_id: Option<String>,
    model: String,
    /// 機能別モデル: 対応ロールの override（None/空 = 既定モデル）。実 API 呼び出しの
    /// モデルだけを差し替え、`model`（input_hash / runs.model 記録用）には影響しない。
    #[serde(default)]
    model_override: Option<String>,
    /// 機能別モデルのプロバイダ横断: provider override（None = 既定プロバイダ）。
    #[serde(default)]
    provider_override: Option<AiProvider>,
    /// API 経路 override（None/空 = backend 既定解決）。
    #[serde(default)]
    api_variant_override: Option<String>,
    /// openai-compatible エンドポイント override（None/空 = active）。
    #[serde(default)]
    endpoint_id_override: Option<String>,
    prompt_version: String,
    input_hash: String,
    #[serde(default)]
    source_guard: Option<SqliteSourceRevisionGuard>,
    /// JSON array of CodexPayloadEntry (consistency のみ; intra では空 JSON array を渡す)
    codex_payload_json: String,
    scene_text: String,
    /// System prompt 本文。FE catalog (src/prompts/ja/postEffect.ts) から渡される。
    system_prompt: String,
    /// pseudo_comment の読者ペルソナ名 (他 effect_type では None)。
    #[serde(default)]
    persona: Option<String>,
    /// リアルタイム読者コメント。通常の pseudo_comment annotation として保存し、
    /// partial イベントでも生成順に通知する。
    #[serde(default)]
    live: bool,
}

#[derive(Debug, Serialize)]
pub struct StartPostEffectRunResult {
    run_id: String,
    from_cache: bool,
}

// ---------------------------------------------------------------------------
// Multi-scene run types
// ---------------------------------------------------------------------------

#[derive(Clone, Deserialize)]
pub struct ScenePayload {
    scene_id: String,
    codex_payload_json: String,
    scene_text: String,
}

#[derive(Clone, Deserialize)]
enum SqliteSourceRevisionKind {
    #[serde(rename = "sqlite_write_clock_v1")]
    SqliteWriteClockV1,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct SqliteSourceRevisionGuard {
    #[serde(rename = "kind")]
    _kind: SqliteSourceRevisionKind,
    /// The database lineage (32 lowercase hex) the renderer read (DR-DBC-5).
    expected_lineage: String,
    /// The global write-clock sequence the renderer read, as a canonical u64
    /// decimal string (it avoids losing precision at the JS boundary).
    expected_seq: String,
}

#[derive(Clone, Deserialize)]
pub struct StartPostEffectRunMultiArgs {
    project_id: String,
    effect_type: String,
    scope_type: String,
    scope_target_id: Option<String>,
    model: String,
    /// 機能別モデル: 対応ロールの override（None/空 = 既定モデル）。実 API 呼び出しの
    /// モデルだけを差し替え、`model`（input_hash / runs.model 記録用）には影響しない。
    #[serde(default)]
    model_override: Option<String>,
    /// 機能別モデルのプロバイダ横断: provider override（None = 既定プロバイダ）。
    #[serde(default)]
    provider_override: Option<AiProvider>,
    /// API 経路 override（None/空 = backend 既定解決）。
    #[serde(default)]
    api_variant_override: Option<String>,
    /// openai-compatible エンドポイント override（None/空 = active）。
    #[serde(default)]
    endpoint_id_override: Option<String>,
    prompt_version: String,
    input_hash: String,
    /// Snapshot guard. Required for Impact Review and accepted for project/folder consistency.
    #[serde(default)]
    source_guard: Option<SqliteSourceRevisionGuard>,
    scenes: Vec<ScenePayload>,
    /// System prompt 本文。FE catalog (src/prompts/ja/postEffect.ts) から渡される。
    system_prompt: String,
}

#[derive(Clone, Serialize)]
struct ProgressEvent<'a> {
    run_id: &'a str,
    stage: &'a str,
    progress: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<&'a str>,
}

#[derive(Clone, Serialize)]
struct PartialEvent<'a> {
    run_id: &'a str,
    annotation_id: String,
}

#[derive(Clone, Serialize)]
struct LiveCommentEvent {
    content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    persona: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    found_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    found_context: Option<String>,
}

#[derive(Clone, Serialize)]
struct LivePartialEvent<'a> {
    run_id: &'a str,
    annotation_id: String,
    live_comment: LiveCommentEvent,
}

#[derive(Clone, Serialize)]
struct DoneEvent<'a> {
    run_id: &'a str,
    annotation_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
}

#[derive(Clone, Serialize)]
struct ErrorEvent<'a> {
    run_id: &'a str,
    error: String,
}

fn emit_event<R: PostEffectRuntime, T: Serialize>(runtime: &R, channel: &str, payload: T) {
    match serde_json::to_value(payload) {
        Ok(value) => runtime.emit(channel, value),
        Err(error) => tracing::error!(
            channel,
            error = %error,
            "post-effect event serialization failed"
        ),
    }
}

/// 機能別モデルのプロバイダ横断 override。model_override と並走する
/// provider / API 経路 / エンドポイントの割り当て。全 None/空なら従来挙動（model だけ
/// 差し替え or 既定）= wire 差分ゼロ。
#[derive(Clone, Default)]
pub struct RoleProviderOverride {
    /// 送信先プロバイダ（None = 設定の既定プロバイダ）。
    pub provider: Option<AiProvider>,
    /// API 経路 override（None/空 = backend 既定解決）。
    pub api_variant: Option<String>,
    /// openai-compatible エンドポイント override（None/空 = active）。
    pub endpoint_id: Option<String>,
}

/// 機能別モデルの override を AiSettings に適用する。
/// `model_override` が Some かつ非空のときだけ実呼び出しの `model` を差し替える。
/// `prov` が provider/endpoint/variant の横断割り当てを表す（送信先プロバイダ・キー・
/// 経路を差し替える。send_chat_message と同契約: provider override 時はグローバル
/// model_api_variant を持ち込まない）。None / 空文字なら設定の既定のまま（後方互換）。
/// 既存の `args.model`（input_hash / runs.model 記録用）とは独立した解決軸。
pub fn apply_model_override(
    mut settings: AiSettings,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
) -> AiSettings {
    if let Some(m) = model_override.filter(|m| !m.is_empty()) {
        settings.model = m.to_string();
    }
    if let Some(p) = prov.provider.as_ref() {
        // provider override 時はグローバル Responses トグルを別プロバイダへ持ち込まない。
        settings.provider = p.clone();
        settings.model_api_variant = None;
    }
    if let Some(v) = prov.api_variant.as_deref().filter(|v| !v.is_empty()) {
        settings.model_api_variant = Some(v.to_string());
    }
    if let Some(eid) = prov.endpoint_id.as_deref().filter(|e| !e.is_empty()) {
        if settings.has_openai_compatible_endpoint(eid) {
            settings.active_openai_compatible_endpoint_id = Some(eid.to_string());
        }
    }
    settings
}

#[cfg(test)]
mod apply_model_override_tests {
    use super::*;
    use grimodex_ai::{AiProvider, AiSettings, OpenaiCompatibleEndpoint};

    /// "default" + "other" の 2 件を持つ openai-compatible 設定。active は "default"。
    fn settings_with_endpoints() -> AiSettings {
        AiSettings {
            provider: AiProvider::OpenaiCompatible,
            active_openai_compatible_endpoint_id: Some("default".into()),
            openai_compatible_endpoints: vec![
                OpenaiCompatibleEndpoint {
                    id: "default".into(),
                    base_url: "http://default/v1".into(),
                    ..Default::default()
                },
                OpenaiCompatibleEndpoint {
                    id: "other".into(),
                    base_url: "http://other/v1".into(),
                    ..Default::default()
                },
            ],
            ..Default::default()
        }
    }

    // 1. all-None override + model_override=Some("m2") => model だけ "m2" に変わり、
    //    provider / model_api_variant / active endpoint は入力のまま。
    #[test]
    fn model_only_override_changes_model_field_only() {
        let mut input = settings_with_endpoints();
        input.provider = AiProvider::OpenAI;
        input.model = "m1".into();
        input.model_api_variant = Some("responses".into());

        let out = apply_model_override(input.clone(), Some("m2"), &RoleProviderOverride::default());

        assert_eq!(out.model, "m2");
        assert_eq!(out.provider, AiProvider::OpenAI);
        assert_eq!(out.model_api_variant, Some("responses".into()));
        assert_eq!(
            out.active_openai_compatible_endpoint_id,
            input.active_openai_compatible_endpoint_id
        );
    }

    // 2. model_override=None + all-None prov => 入力と byte-identical（何も変わらない）。
    #[test]
    fn all_none_override_is_byte_identical() {
        let mut input = settings_with_endpoints();
        input.provider = AiProvider::OpenAI;
        input.model = "m1".into();
        input.model_api_variant = Some("responses".into());

        let out = apply_model_override(input.clone(), None, &RoleProviderOverride::default());

        assert_eq!(out.provider, input.provider);
        assert_eq!(out.model, input.model);
        assert_eq!(out.model_api_variant, input.model_api_variant);
        assert_eq!(
            out.active_openai_compatible_endpoint_id,
            input.active_openai_compatible_endpoint_id
        );
    }

    // 3. provider override Some(P) かつ入力 model_api_variant=Some("responses")
    //    => provider==P かつ model_api_variant==None（invariant b: 別プロバイダへ
    //    グローバル Responses トグルを持ち込まない / PlaMo-404 防止）。
    #[test]
    fn provider_override_clears_model_api_variant() {
        let mut input = AiSettings {
            provider: AiProvider::OpenAI,
            ..Default::default()
        };
        input.model_api_variant = Some("responses".into());

        let prov = RoleProviderOverride {
            provider: Some(AiProvider::OpenaiCompatible),
            ..Default::default()
        };
        let out = apply_model_override(input, None, &prov);

        assert_eq!(out.provider, AiProvider::OpenaiCompatible);
        assert_eq!(out.model_api_variant, None);
    }

    // 4. provider override + api_variant=Some("v1")
    //    => model_api_variant==Some("v1")。明示 api_variant が provider clearing の
    //    後に適用される順序を保証（explicit wins）。
    #[test]
    fn explicit_api_variant_wins_after_provider_clearing() {
        let mut input = AiSettings {
            provider: AiProvider::OpenAI,
            ..Default::default()
        };
        input.model_api_variant = Some("responses".into());

        let prov = RoleProviderOverride {
            provider: Some(AiProvider::OpenaiCompatible),
            api_variant: Some("v1".into()),
            ..Default::default()
        };
        let out = apply_model_override(input, None, &prov);

        assert_eq!(out.provider, AiProvider::OpenaiCompatible);
        assert_eq!(out.model_api_variant, Some("v1".into()));
    }

    // 5. endpoint_id=Some(<known id>) かつ設定がそのエンドポイントを持つ
    //    => active_openai_compatible_endpoint_id==Some(known)（invariant c, 正常系）。
    #[test]
    fn known_endpoint_id_switches_active() {
        let input = settings_with_endpoints();
        assert_eq!(
            input.active_openai_compatible_endpoint_id,
            Some("default".into())
        );

        let prov = RoleProviderOverride {
            endpoint_id: Some("other".into()),
            ..Default::default()
        };
        let out = apply_model_override(input, None, &prov);

        assert_eq!(
            out.active_openai_compatible_endpoint_id,
            Some("other".into())
        );
    }

    // 6. endpoint_id=Some(<unknown id>)
    //    => active_openai_compatible_endpoint_id は入力のまま（invariant c, セキュリティ
    //    上重要な負例: 未知 id で別サーバへ無言リターゲットしない）。
    #[test]
    fn unknown_endpoint_id_leaves_active_unchanged() {
        let input = settings_with_endpoints();

        let prov = RoleProviderOverride {
            endpoint_id: Some("does-not-exist".into()),
            ..Default::default()
        };
        let out = apply_model_override(input, None, &prov);

        assert_eq!(
            out.active_openai_compatible_endpoint_id,
            Some("default".into())
        );
    }
}

// ---------------------------------------------------------------------------
// テキスト検索ユーティリティ
// ---------------------------------------------------------------------------

/// 空白を正規化 (連続空白→単一スペース、trim)。
fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// dedupe / dismiss_key 用の強い正規化。
/// 空白・句読点・記号を除去し ASCII 英字を小文字化する。
///
/// LLM の表現揺れを吸収するためのもの:
/// - 「朱紐は乾いていた」と「朱紐は乾いていた。」を同一視
/// - 「Sandwich」と「sandwich」を同一視
/// - 全角/半角の混在は (現状の運用では入力経路が同じため) 別途対応不要
fn strong_normalize(s: &str) -> String {
    s.chars()
        .filter(|c| !is_strippable_char(*c))
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// `strong_normalize` で除去すべき文字か判定する。
/// 空白・改行・タブ・主要な日本語/英語の句読点・括弧類を除去対象とする。
fn is_strippable_char(c: char) -> bool {
    if c.is_whitespace() {
        return true;
    }
    matches!(
        c,
        // 日本語句読点
        '。' | '、' | '．' | '，' | '・' | '：' | '；'
        | '！' | '？' | '〜' | '～' | '…' | '‥'
        // 日本語括弧
        | '「' | '」' | '『' | '』' | '（' | '）' | '【' | '】'
        | '［' | '］' | '〈' | '〉' | '《' | '》' | '〔' | '〕'
        | '｛' | '｝' | '“' | '”' | '‘' | '’'
        // 英語句読点・記号
        | '.' | ',' | ':' | ';' | '!' | '?' | '/' | '\\' | '|'
        | '(' | ')' | '[' | ']' | '{' | '}' | '"' | '\'' | '`'
        | '-' | '_'
    )
}

/// SHA-256 ハッシュ (hex)。dismiss_key / dedupe key に使用。
fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

/// dismiss_key (consistency): hash(entry_id + "|" + strong_normalize(found_text))
///
/// `strong_normalize` ベースに変更したことで以下の表現揺れが同一視される:
/// - 句読点違い (「乾いていた」 vs 「乾いていた。」)
/// - 空白差 (連続空白・前後空白)
/// - 英字ケース差
fn dismiss_key_consistency(entry_id: &str, found_text: &str) -> String {
    sha256_hex(&format!("{}|{}", entry_id, strong_normalize(found_text)))
}

/// dismiss_key の v1.0 版 (Phase 3 より前): hash(entry_id + "|" + normalize_ws(found_text))
///
/// `is_annotation_previously_closed` の dual-lookup 専用。既存 DB の manual
/// dismiss はこの v1.0 key で保存されているため、後方互換を取るためだけに残す。
/// 新規 annotation の保存には `dismiss_key_consistency` のみを使う。
fn dismiss_key_consistency_legacy(entry_id: &str, found_text: &str) -> String {
    sha256_hex(&format!("{}|{}", entry_id, normalize_ws(found_text)))
}

/// dismiss_key (intra_scene): hash(scene_id + "|" + sorted found_texts joined)
fn dismiss_key_intra(scene_id: &str, a_text: &str, b_text: &str) -> String {
    let mut texts = [strong_normalize(a_text), strong_normalize(b_text)];
    texts.sort();
    sha256_hex(&format!("{}|{}|{}", scene_id, texts[0], texts[1]))
}

/// intra_scene 版 legacy key (Phase 3 より前)。理由は consistency 版と同じ。
fn dismiss_key_intra_legacy(scene_id: &str, a_text: &str, b_text: &str) -> String {
    let mut texts = [normalize_ws(a_text), normalize_ws(b_text)];
    texts.sort();
    sha256_hex(&format!("{}|{}|{}", scene_id, texts[0], texts[1]))
}

/// dismiss_key (typo_detection): hash(scene_id + "|" + strong_normalize(found_text) + "|" + strong_normalize(suggestion))
///
/// suggestion をキーに含めるのは、同じ found_text でも提案語が違えば別判断
/// として扱う方が自然なため (ユーザーが「以外→意外」を却下しても「以外→
/// 異界」が来るシナリオは別 dismiss にする)。
fn dismiss_key_typo(scene_id: &str, found_text: &str, suggestion: &str) -> String {
    sha256_hex(&format!(
        "{}|{}|{}",
        scene_id,
        strong_normalize(found_text),
        strong_normalize(suggestion)
    ))
}

/// dismiss_key (review): hash(scene_id + "|" + strong_normalize(title) + "|" + strong_normalize(found_text))
///
/// review は span 指摘 (found_text あり) と scene 全体所見 (found_text 空) の
/// 両方があるため、title も key に含めて同一シーン内の別所見を区別する。
fn dismiss_key_review(scene_id: &str, title: &str, found_text: &str) -> String {
    sha256_hex(&format!(
        "{}|{}|{}",
        scene_id,
        strong_normalize(title),
        strong_normalize(found_text)
    ))
}

/// dismiss_key (intent_drift): same shape as review (title + found_text per scene).
fn dismiss_key_intent_drift(scene_id: &str, title: &str, found_text: &str) -> String {
    sha256_hex(&format!(
        "{}|{}|{}",
        scene_id,
        strong_normalize(title),
        strong_normalize(found_text)
    ))
}

/// dismiss_key (timeline_consistency): same shape as review/intent (title + found_text per scene).
fn dismiss_key_timeline(scene_id: &str, title: &str, found_text: &str) -> String {
    sha256_hex(&format!(
        "{}|{}|{}",
        scene_id,
        strong_normalize(title),
        strong_normalize(found_text)
    ))
}

/// dismiss_key (impact_review): hash(scene_id + "|" + change_id + "|" + strong_normalize(found_text))
///
/// change_id を key に含めるのは意図的: 同じ found_text でも別の変更
/// (例「年齢 15→17」と「年齢 17→14」) に起因する矛盾は別判断として扱うため。
/// ユーザーがある変更について却下しても、別の変更による矛盾は再検出させる。
fn dismiss_key_impact_review(scene_id: &str, change_id: &str, found_text: &str) -> String {
    sha256_hex(&format!(
        "{}|{}|{}",
        strong_normalize(scene_id),
        strong_normalize(change_id),
        strong_normalize(found_text)
    ))
}

/// violation の `entry_id` が Codex payload の有効 id 集合に含まれるか判定する。
///
/// 空文字 or 未知 id は false を返す。LLM が hallucinate した entry_id を
/// 検出して捨てるための判定（呼び出し側で warn ログを出す）。
fn violation_has_valid_entry_id(v: &Value, valid_ids: &HashMap<String, String>) -> bool {
    v["entry_id"]
        .as_str()
        .map(|id| !id.is_empty() && valid_ids.contains_key(id))
        .unwrap_or(false)
}

/// violation の `detail_name` が対象 entry の detail_values の name に
/// 実在するか判定する。
///
/// LLM プロンプト v1.1 から、detail_name は Codex payload の
/// `detail_values[].name` から正確に引いてくるよう要求している。
/// LLM が hallucinate した name (例: 存在しない detail 名や hyphen 違い) は
/// false を返す。呼び出し側で None に丸める。
fn detail_name_is_valid(
    entry_id: &str,
    detail_name: &str,
    detail_names_by_entry: &HashMap<String, std::collections::HashSet<String>>,
) -> bool {
    if detail_name.is_empty() {
        return false;
    }
    detail_names_by_entry
        .get(entry_id)
        .map(|names| names.contains(detail_name))
        .unwrap_or(false)
}

/// `parsed` のルートが Object で、`key` が Array であることを検証して返す。
///
/// LLM が以下のような構造ズレを起こした場合、従来は `.as_array().unwrap_or_default()`
/// で silent に 0 件処理されていたが、本関数は明示的に `anyhow::Err` を返して
/// run を `failed` に落とす。これにより silent fail を撲滅する。
///
/// 検出する異常パターン:
/// - ルートが Array（`[{...}]` 形式で返す LLM）
/// - キー名揺れ（`violations` を期待しているのに `issues` / `results` 等で返す）
/// - キーが配列でない（オブジェクトや文字列で返す）
///
/// 例外: ルートが空オブジェクト `{}` の場合は「該当なし」として空配列を返す。
/// 弱いローカル LLM (gemma 等) が空配列指示を無視して `{}` だけを返す定型で、
/// 他キーが存在しない以上キー揺れの証拠もないため、失敗扱いにしない。
fn extract_array_field(parsed: &Value, key: &str) -> anyhow::Result<Vec<Value>> {
    if !parsed.is_object() {
        anyhow::bail!(
            "LLM 出力のルートが Object ではありません (root={})",
            value_type_name(parsed)
        );
    }
    // 空オブジェクト `{}` は弱いローカル LLM の「該当なし」の定型 (raw_bytes=2)。
    // キー揺れ (他のキーで返す) とは別物なので、空配列として受理する。
    if parsed.as_object().is_some_and(|m| m.is_empty()) {
        return Ok(Vec::new());
    }
    let field = &parsed[key];
    if field.is_null() {
        // 期待キーが存在しない。キー揺れの典型ケース。
        let other_keys: Vec<&str> = parsed
            .as_object()
            .map(|m| m.keys().map(|k| k.as_str()).collect())
            .unwrap_or_default();
        anyhow::bail!(
            "LLM 出力に期待キー '{key}' がありません (実在キー: {:?})",
            other_keys
        );
    }
    field.as_array().cloned().ok_or_else(|| {
        anyhow::anyhow!(
            "LLM 出力の '{key}' が Array ではありません (type={})",
            value_type_name(field)
        )
    })
}

/// `serde_json::Value` のバリアント名を返す（エラーメッセージ用）。
fn value_type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "bool",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// LLM が返す JSON を取り出す。
/// 0) 冒頭の `<think>...</think>`（ローカル reasoning モデルの思考出力）を除去
/// 1) ```json ... ``` / ``` ... ``` で囲まれた最初のブロックを優先
/// 2) なければ最初の `{` から最後の `}` までを返す（前置き文対策）
/// 3) どちらでもなければ trim 済み全文を返す
pub fn extract_json(raw: &str) -> &str {
    let trimmed = raw.trim();

    // 0) reasoning モデル (deepseek-r1 / qwen3 等) は /v1 互換経路で
    //    <think>...</think> を本文に前置する。think 内の `{` や ``` が
    //    下の切り出しを誤爆させるため、冒頭ブロックに限って捨てる。
    let trimmed = match trimmed.strip_prefix("<think>") {
        Some(rest) => match rest.find("</think>") {
            Some(end) => rest[end + "</think>".len()..].trim(),
            None => trimmed,
        },
        None => trimmed,
    };

    // 1) コードフェンスを探す（prefix 限定ではなくどこにあっても拾う）
    if let Some(fence_start) = trimmed.find("```") {
        let after_fence = &trimmed[fence_start + 3..];
        let body = after_fence.strip_prefix("json").unwrap_or(after_fence);
        // 言語タグの直後の改行を飛ばす
        let body = body.trim_start_matches(['\n', '\r', ' ']);
        if let Some(end) = body.find("```") {
            return body[..end].trim();
        }
        // 閉じフェンスがない場合は body 末尾までを使う
        return body.trim();
    }

    // 2) 前置き文 + 生 JSON のパターン: 最初の `{` 〜 最後の `}` を切り出す
    if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if start < end {
            return trimmed[start..=end].trim();
        }
    }

    trimmed
}

/// LLM 応答を JSON として解釈する（`extract_json` の解析側）。
/// ローカル LLM は外側の `{}` を省いた `"findings": [...]` を返すことがあり、
/// その場合 `trailing characters` で素の parse が失敗する。失敗時は
/// 「抽出結果」「trim 済み全文」をそれぞれ `{}` で包んで一度だけ再試行し、
/// どれも通らなければ元のエラーを返す。
///
/// 注意: 空文字の候補は `{}` に包まない。空応答（プロバイダが content="" を
/// 返す / `<think>...</think>` のみで本文が無い）を `{}` に「救済」すると、
/// extract_array_field の空オブジェクト受理と連鎖して「指摘0件」の無音成功に
/// 化ける。空応答はパース失敗＝シーン失敗に落とすのが正しい。
fn parse_llm_json(raw: &str) -> Result<Value, serde_json::Error> {
    let json_str = extract_json(raw);
    match serde_json::from_str(json_str) {
        Ok(v) => Ok(v),
        Err(e) => {
            for candidate in [json_str, raw.trim()] {
                if candidate.trim().is_empty() {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(&format!("{{{candidate}}}")) {
                    return Ok(v);
                }
            }
            Err(e)
        }
    }
}

#[cfg(test)]
mod extract_json_tests {
    use super::{extract_json, parse_llm_json};

    #[test]
    fn handles_raw_json() {
        assert_eq!(extract_json("{\"violations\":[]}"), "{\"violations\":[]}");
    }

    #[test]
    fn handles_fenced_json_prefix() {
        let raw = "```json\n{\"violations\":[]}\n```";
        assert_eq!(extract_json(raw), "{\"violations\":[]}");
    }

    #[test]
    fn handles_fenced_json_with_preamble() {
        let raw = "Here is the result:\n\n```json\n{\"violations\":[1]}\n```\n";
        assert_eq!(extract_json(raw), "{\"violations\":[1]}");
    }

    #[test]
    fn handles_raw_json_with_preamble() {
        let raw = "The scene describes...\n\n{\"violations\":[]}";
        assert_eq!(extract_json(raw), "{\"violations\":[]}");
    }

    #[test]
    fn handles_fence_without_language_tag() {
        let raw = "```\n{\"a\":1}\n```";
        assert_eq!(extract_json(raw), "{\"a\":1}");
    }

    #[test]
    fn strips_leading_think_block() {
        // think 内の `{}` や ``` に釣られず本体の JSON を取り出す
        let raw = "<think>例えば {\"x\":1} のような…</think>\n{\"findings\":[]}";
        assert_eq!(extract_json(raw), "{\"findings\":[]}");
    }

    #[test]
    fn keeps_text_when_think_block_unclosed() {
        let raw = "<think>途中で切れた {\"findings\":[]}";
        assert_eq!(extract_json(raw), "{\"findings\":[]}");
    }

    // --- parse_llm_json: 外側 {} 省略の救済 ---

    #[test]
    fn parse_recovers_braceless_empty_array() {
        // 実報告: `trailing characters at line 1 column 11`
        // (= `"findings"` 直後の `:` で失敗するパターン)
        let v = parse_llm_json("\"findings\": []").unwrap();
        assert!(v["findings"].as_array().unwrap().is_empty());
    }

    #[test]
    fn parse_recovers_braceless_with_objects() {
        // 内側に `{}` があると extract_json の brace 切り出しが誤爆するため
        // 全文 wrap 側でしか救済できないケース
        let raw = "\"findings\": [{\"title\":\"a\"},{\"title\":\"b\"}]";
        let v = parse_llm_json(raw).unwrap();
        assert_eq!(v["findings"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn parse_recovers_fenced_braceless() {
        let raw = "```json\n\"findings\": [{\"title\":\"a\"}]\n```";
        let v = parse_llm_json(raw).unwrap();
        assert_eq!(v["findings"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn parse_passes_through_well_formed() {
        let v = parse_llm_json("{\"violations\":[]}").unwrap();
        assert!(v["violations"].as_array().unwrap().is_empty());
    }

    #[test]
    fn parse_still_fails_on_prose() {
        assert!(parse_llm_json("シーンは全体的に良好です。").is_err());
    }

    // --- 空応答は救済しない (無音成功 regression gate) ---

    #[test]
    fn parse_fails_on_empty_response() {
        // プロバイダが content="" を返すケース (reasoning が別フィールドに
        // 吐かれて本文が空になる等)。"" を {} に包んで救済すると
        // extract_array_field の {} 受理と連鎖して「指摘0件」に化けるため、
        // 必ずパース失敗にする。
        assert!(parse_llm_json("").is_err());
        assert!(parse_llm_json("   \n ").is_err());
    }

    #[test]
    fn parse_fails_on_think_only_response() {
        // <think>...</think> だけで本文が無い応答も同様に失敗させる。
        assert!(parse_llm_json("<think>考えたが出力なし</think>").is_err());
    }

    #[test]
    fn parse_accepts_literal_empty_object() {
        // gemma 等が「該当なし」として返す生の {} (raw_bytes=2) は
        // 素の parse で通る (救済ではない) — こちらは受理を維持する。
        let v = parse_llm_json("{}").unwrap();
        assert!(v.as_object().unwrap().is_empty());
    }
}

#[cfg(test)]
mod extract_array_field_tests {
    use super::extract_array_field;
    use serde_json::json;

    #[test]
    fn returns_array_when_well_formed() {
        let v = json!({ "violations": [{"a": 1}, {"a": 2}] });
        let result = extract_array_field(&v, "violations").unwrap();
        assert_eq!(result.len(), 2);
    }

    #[test]
    fn empty_array_is_ok() {
        let v = json!({ "violations": [] });
        let result = extract_array_field(&v, "violations").unwrap();
        assert_eq!(result.len(), 0);
    }

    #[test]
    fn errors_when_root_is_array() {
        // `[{...}]` のように配列ルートで返す LLM 対策
        let v = json!([{"a": 1}]);
        let err = extract_array_field(&v, "violations").unwrap_err();
        assert!(
            err.to_string().contains("ルートが Object ではありません"),
            "got: {err}"
        );
    }

    #[test]
    fn errors_when_key_missing() {
        // `violations` を `issues` と返すケース
        let v = json!({ "issues": [{"a": 1}] });
        let err = extract_array_field(&v, "violations").unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("期待キー 'violations'"), "got: {msg}");
        assert!(msg.contains("issues"), "got: {msg}");
    }

    #[test]
    fn empty_object_means_no_findings() {
        // 弱いローカル LLM (gemma 等) は「該当なし」を `{}` (raw_bytes=2) で
        // 返すことがある。キー揺れと違い他キーが無い = 出力構造の取り違えでは
        // ないので、空配列として扱う (scene 失敗 → run 全体失敗にしない)。
        let v = json!({});
        let result = extract_array_field(&v, "issues").unwrap();
        assert_eq!(result.len(), 0);
    }

    #[test]
    fn errors_when_field_is_null_explicitly() {
        // `{"issues": null}` は空オブジェクトではなく明示 null — 構造ズレとして
        // 引き続きエラー (silent fail 撲滅の従来方針を維持)。
        let v = json!({ "issues": null });
        let err = extract_array_field(&v, "issues").unwrap_err();
        assert!(err.to_string().contains("期待キー"), "got: {err}");
    }

    #[test]
    fn errors_when_field_is_object() {
        // 配列ではなく単一オブジェクトで返すケース
        let v = json!({ "violations": {"a": 1} });
        let err = extract_array_field(&v, "violations").unwrap_err();
        assert!(
            err.to_string().contains("Array ではありません"),
            "got: {err}"
        );
    }

    #[test]
    fn errors_when_field_is_string() {
        let v = json!({ "violations": "なし" });
        let err = extract_array_field(&v, "violations").unwrap_err();
        assert!(
            err.to_string().contains("Array ではありません"),
            "got: {err}"
        );
    }

    #[test]
    fn errors_when_root_is_string() {
        let v = json!("violations: none");
        let err = extract_array_field(&v, "violations").unwrap_err();
        assert!(
            err.to_string().contains("ルートが Object ではありません"),
            "got: {err}"
        );
    }
}

#[cfg(test)]
mod violation_has_valid_entry_id_tests {
    use super::violation_has_valid_entry_id;
    use serde_json::json;
    use std::collections::HashMap;

    fn map(ids: &[(&str, &str)]) -> HashMap<String, String> {
        ids.iter()
            .map(|(id, name)| (id.to_string(), name.to_string()))
            .collect()
    }

    #[test]
    fn accepts_known_entry_id() {
        let v = json!({ "entry_id": "abc-1" });
        let m = map(&[("abc-1", "朱紐")]);
        assert!(violation_has_valid_entry_id(&v, &m));
    }

    #[test]
    fn rejects_unknown_entry_id() {
        // LLM が架空の UUID を返したケース
        let v = json!({ "entry_id": "ghost-uuid" });
        let m = map(&[("abc-1", "朱紐")]);
        assert!(!violation_has_valid_entry_id(&v, &m));
    }

    #[test]
    fn rejects_empty_string() {
        let v = json!({ "entry_id": "" });
        let m = map(&[("abc-1", "朱紐")]);
        assert!(!violation_has_valid_entry_id(&v, &m));
    }

    #[test]
    fn rejects_null() {
        let v = json!({ "entry_id": null });
        let m = map(&[("abc-1", "朱紐")]);
        assert!(!violation_has_valid_entry_id(&v, &m));
    }

    #[test]
    fn rejects_missing_field() {
        let v = json!({ "found_text": "..." });
        let m = map(&[("abc-1", "朱紐")]);
        assert!(!violation_has_valid_entry_id(&v, &m));
    }

    #[test]
    fn rejects_non_string_value() {
        // LLM が数値や object で entry_id を返す異常パターン
        let v = json!({ "entry_id": 42 });
        let m = map(&[("abc-1", "朱紐")]);
        assert!(!violation_has_valid_entry_id(&v, &m));
    }

    #[test]
    fn empty_codex_payload_rejects_all() {
        // Codex 不在の scene (mention なし) で LLM が違反を返した場合は全部捨てる
        let v = json!({ "entry_id": "abc-1" });
        let m = map(&[]);
        assert!(!violation_has_valid_entry_id(&v, &m));
    }
}

#[cfg(test)]
mod dismiss_key_review_tests {
    use super::dismiss_key_review;

    #[test]
    fn stable_for_same_inputs() {
        let a = dismiss_key_review("scene-1", "中盤が冗長", "そして彼は");
        let b = dismiss_key_review("scene-1", "中盤が冗長", "そして彼は");
        assert_eq!(a, b);
    }

    #[test]
    fn differs_by_title_and_found_text() {
        let base = dismiss_key_review("scene-1", "中盤が冗長", "そして彼は");
        assert_ne!(
            base,
            dismiss_key_review("scene-1", "別の所見", "そして彼は")
        );
        assert_ne!(
            base,
            dismiss_key_review("scene-1", "中盤が冗長", "別の本文")
        );
        assert_ne!(
            base,
            dismiss_key_review("scene-2", "中盤が冗長", "そして彼は")
        );
    }

    #[test]
    fn normalizes_punctuation_and_space() {
        // strong_normalize により句読点・空白差は同一視される
        let a = dismiss_key_review("s", "所見", "そして彼は");
        let b = dismiss_key_review("s", "所見", " そして彼は。");
        assert_eq!(a, b);
    }
}

#[cfg(test)]
mod detail_name_is_valid_tests {
    use super::detail_name_is_valid;
    use std::collections::{HashMap, HashSet};

    fn build(entry_id: &str, names: &[&str]) -> HashMap<String, HashSet<String>> {
        let mut m = HashMap::new();
        m.insert(
            entry_id.to_string(),
            names.iter().map(|s| s.to_string()).collect(),
        );
        m
    }

    #[test]
    fn accepts_known_detail_name() {
        let m = build("entry-1", &["温度", "材質"]);
        assert!(detail_name_is_valid("entry-1", "温度", &m));
        assert!(detail_name_is_valid("entry-1", "材質", &m));
    }

    #[test]
    fn rejects_unknown_detail_name() {
        // LLM が架空の detail 名を返したケース
        let m = build("entry-1", &["温度", "材質"]);
        assert!(!detail_name_is_valid("entry-1", "色", &m));
    }

    #[test]
    fn rejects_empty_string() {
        let m = build("entry-1", &["温度"]);
        assert!(!detail_name_is_valid("entry-1", "", &m));
    }

    #[test]
    fn rejects_unknown_entry_id() {
        // entry_id 自体が不在ならどんな detail_name でも false
        let m = build("entry-1", &["温度"]);
        assert!(!detail_name_is_valid("ghost-entry", "温度", &m));
    }

    #[test]
    fn rejects_when_entry_has_no_details() {
        // entry に detail_values が無い場合（HashSet 空）
        let m = build("entry-1", &[]);
        assert!(!detail_name_is_valid("entry-1", "温度", &m));
    }

    #[test]
    fn case_and_punctuation_strict() {
        // 完全一致を要求する (NFKC や trim は意図的に入れない)
        // LLM が変な揺らぎを出したら hallucination 扱い
        let m = build("entry-1", &["温度"]);
        assert!(!detail_name_is_valid("entry-1", "温度 ", &m));
        assert!(!detail_name_is_valid("entry-1", "おんど", &m));
    }
}

#[cfg(test)]
mod find_text_position_tests {
    // 既存テストは空白正規化の完全一致経路を検証する。
    use super::find_text_position_exact as find_text_position;

    /// 日本語シーン中で found_text を発見できる
    #[test]
    fn locates_japanese_found_text_in_scene() {
        let scene = "茶碗が並んでいた。湯気はまだ立っていた。誰かがついさっきまでここで茶を飲んでいた。円明は息を殺して耳を澄ませた。";
        let found_text = "円明は息を殺して耳を澄ませた";
        let context = "ここで茶を飲んでいた。円明は息を殺して耳を澄ませた。";
        let pos = find_text_position(scene, found_text, context);
        assert!(pos.is_some(), "日本語 found_text を発見できるべき");
    }

    /// マルチバイト境界でも panic しない（リグレッション防止）
    #[test]
    fn does_not_panic_on_utf8_boundary() {
        let scene = "あいうえおかきくけこさしすせそたちつてとなにぬねの";
        // context の前後 50 バイトが char 境界を割る位置に来るケース
        let context = "けこさしす";
        let found_text = "けこ";
        let _ = find_text_position(scene, found_text, context);
    }

    /// 同じ found_text が複数箇所にあるとき、context に最も近い位置を選ぶ (B4)
    #[test]
    fn picks_best_position_among_multiple_occurrences() {
        // 「金色の髪」が 2 箇所。context は 2 箇所目の周辺を指している。
        let scene =
            "ある日、金色の髪の女性が現れた。それからしばらくして、舞台では金色の髪の歌手が歌っていた。";
        let found_text = "金色の髪";
        let context = "舞台では金色の髪の歌手";
        let pos = find_text_position(scene, found_text, context).expect("should find");
        // 2 箇所目の出現位置は context を完全包含するのでこちらが選ばれる
        let expected_start = scene.find("舞台では金色の髪").unwrap() + "舞台では".len();
        assert_eq!(pos.0, expected_start, "context が示す方の出現を選ぶべき");
    }

    /// found_text が見つからなければ None
    #[test]
    fn returns_none_when_text_not_found() {
        let scene = "今日は良い天気だ。";
        assert!(find_text_position(scene, "雪が降る", "").is_none());
    }

    /// context が空でも単一出現なら見つけられる
    #[test]
    fn handles_empty_context() {
        let scene = "今日は良い天気だ。";
        let pos = find_text_position(scene, "良い天気", "").expect("should find");
        assert_eq!(&scene[pos.0..pos.1], "良い天気");
    }
}

#[cfg(test)]
mod find_text_position_morph_tests {
    use super::find_text_position;

    /// 活用差: LLM が原形「走る」を返しても本文の「走った」にアンカーできる。
    /// 完全一致経路 (find_text_position_exact) では当たらないことも併せて確認する。
    #[test]
    fn resolves_inflected_verb_via_lemma() {
        let scene = "彼は走った。";
        // 完全一致経路では活用差で当たらない (= 従来は orphaned だった)
        assert!(
            super::find_text_position_exact(scene, "彼は走る", "").is_none(),
            "完全一致経路では活用差を吸収できないはず"
        );
        // 日本語なら形態素 lemma 照合で当たる
        let hit = find_text_position(scene, "彼は走る", "", true)
            .expect("形態素照合で活用差を吸収して当てるべき");
        // surface は本文に verbatim で存在する (FE が indexOf 再アンカーできる不変条件)
        assert!(
            scene.contains(&hit.surface),
            "surface は本文に存在する文字列であるべき: {:?}",
            hit.surface
        );
        assert!(
            hit.surface.contains('走'),
            "一致範囲は対象の動詞を含むべき: {:?}",
            hit.surface
        );
        // start/end は surface と整合する
        assert_eq!(&scene[hit.start..hit.end], hit.surface);
    }

    /// 非日本語 (is_japanese=false) では形態素フォールバックを行わない。
    /// 活用差は吸収されず None になる (英語プロジェクトの従来挙動を保つ)。
    #[test]
    fn does_not_use_morph_fallback_for_non_japanese() {
        let scene = "彼は走った。";
        assert!(
            find_text_position(scene, "彼は走る", "", false).is_none(),
            "非日本語では形態素フォールバックしないので None のはず"
        );
    }

    /// 完全一致するものは従来どおり exact 経路で当たり、surface は found_text のまま。
    #[test]
    fn exact_match_keeps_found_text_surface() {
        let scene = "今日は良い天気だ。";
        let hit = find_text_position(scene, "良い天気", "", true).expect("should find");
        assert_eq!(hit.surface, "良い天気");
        assert_eq!(&scene[hit.start..hit.end], "良い天気");
    }

    /// 本文に存在しない指摘は日本語でも None (orphaned)。
    #[test]
    fn returns_none_when_absent_even_in_japanese() {
        let scene = "今日は良い天気だ。";
        assert!(find_text_position(scene, "吹雪が荒れ狂う", "", true).is_none());
    }

    /// exact 経路は改行(=normalize_ws で潰れる空白)を跨いでも **生 scene_text の
    /// バイトオフセット** を返し、surface を生本文からスライスできる(座標系統一)。
    #[test]
    fn exact_returns_raw_offsets_across_newline() {
        let scene = "第一段落。\n第二段落で円明が現れた。";
        let hit = find_text_position(scene, "円明が現れた", "", true).expect("should find");
        // raw オフセットなので生本文スライスが一致する(normalized 座標だと崩れる)
        assert_eq!(&scene[hit.start..hit.end], "円明が現れた");
        assert_eq!(hit.surface, "円明が現れた");
    }

    /// 同一表現が複数あるとき、morph 経路も found_context で正しい出現を選ぶ。
    #[test]
    fn morph_uses_context_to_disambiguate() {
        // 「走った」が 2 箇所。found_text は原形「走る」(活用差で exact は外れる)。
        let scene = "朝、彼は走った。夜、彼女は走った。";
        assert!(
            super::find_text_position_exact(scene, "走る", "").is_none(),
            "exact は活用差で当たらない前提"
        );
        let hit =
            find_text_position(scene, "走る", "彼女は走った", true).expect("morph should find");
        // context が 2 箇所目(夜のほう)を指すので、そちらにアンカーするべき
        let yoru = scene.find('夜').expect("夜 exists");
        assert!(
            hit.start >= yoru,
            "context が示す 2 箇所目を選ぶべき: start={} yoru={}",
            hit.start,
            yoru
        );
        assert!(scene.contains(&hit.surface));
    }
}

#[cfg(test)]
mod strong_normalize_tests {
    use super::strong_normalize;

    #[test]
    fn strips_japanese_punctuation() {
        assert_eq!(strong_normalize("朱紐は乾いていた。"), "朱紐は乾いていた");
        assert_eq!(strong_normalize("「朱紐」"), "朱紐");
        assert_eq!(strong_normalize("乾いていた、冷たく。"), "乾いていた冷たく");
    }

    #[test]
    fn strips_english_punctuation_and_lowercases() {
        assert_eq!(strong_normalize("Hello, World!"), "helloworld");
        assert_eq!(strong_normalize("It's a test."), "itsatest");
    }

    #[test]
    fn strips_whitespace() {
        assert_eq!(strong_normalize("  ab  c "), "abc");
        assert_eq!(strong_normalize("ab\nc\td"), "abcd");
        assert_eq!(strong_normalize("全角\u{3000}スペース"), "全角スペース");
    }

    #[test]
    fn idempotent() {
        let s = "朱紐は乾いていた。";
        let once = strong_normalize(s);
        let twice = strong_normalize(&once);
        assert_eq!(once, twice);
    }

    #[test]
    fn same_intent_different_punctuation_match() {
        // dedup の主目的 — 句点ありなしを同一視
        assert_eq!(
            strong_normalize("朱紐は乾いていた。"),
            strong_normalize("朱紐は乾いていた")
        );
        assert_eq!(
            strong_normalize("「朱紐は乾いていた。」"),
            strong_normalize("朱紐は乾いていた")
        );
    }
}

#[cfg(test)]
mod merge_confidence_tests {
    use super::merge_confidence;

    #[test]
    fn high_wins_over_medium() {
        assert_eq!(merge_confidence("high", "medium"), "high");
        assert_eq!(merge_confidence("medium", "high"), "high");
    }

    #[test]
    fn medium_wins_over_low() {
        assert_eq!(merge_confidence("medium", "low"), "medium");
        assert_eq!(merge_confidence("low", "medium"), "medium");
    }

    #[test]
    fn high_wins_over_low() {
        assert_eq!(merge_confidence("high", "low"), "high");
        assert_eq!(merge_confidence("low", "high"), "high");
    }

    #[test]
    fn same_returns_old() {
        // 同じランクなら old を保つ (createdAt 時刻保護)
        assert_eq!(merge_confidence("high", "high"), "high");
        assert_eq!(merge_confidence("medium", "medium"), "medium");
    }

    #[test]
    fn unknown_treated_as_medium() {
        assert_eq!(merge_confidence("garbage", "high"), "high");
        assert_eq!(merge_confidence("garbage", "low"), "garbage");
    }
}

#[cfg(test)]
mod dismiss_key_legacy_tests {
    use super::{
        dismiss_key_consistency, dismiss_key_consistency_legacy, dismiss_key_intra,
        dismiss_key_intra_legacy,
    };

    /// 句読点付き found_text に対して legacy (normalize_ws) と新版
    /// (strong_normalize) の hash が異なることを確認する。
    /// この差異こそが既存 manual dismiss が無効化される regression の根源。
    /// `is_annotation_previously_closed` の dual-lookup で両方を照会してカバーする。
    #[test]
    fn new_and_legacy_differ_when_punctuation_present() {
        let entry = "entry-1";
        let text = "朱紐は乾いていた。";
        assert_ne!(
            dismiss_key_consistency(entry, text),
            dismiss_key_consistency_legacy(entry, text),
            "句読点ありなら新旧 key は別物 (= regression が成立する状況)"
        );
    }

    /// 句読点が無い found_text なら新旧で一致する (空白正規化のみ違うので)。
    #[test]
    fn new_and_legacy_agree_when_no_punctuation() {
        let entry = "entry-1";
        let text = "朱紐は乾いていた";
        assert_eq!(
            dismiss_key_consistency(entry, text),
            dismiss_key_consistency_legacy(entry, text),
            "句読点なしなら新旧 key は同じ"
        );
    }

    /// legacy 関数は決定論的 (同じ入力で同じ出力)
    #[test]
    fn legacy_is_deterministic() {
        let entry = "entry-1";
        let text = "テキスト";
        assert_eq!(
            dismiss_key_consistency_legacy(entry, text),
            dismiss_key_consistency_legacy(entry, text)
        );
    }

    /// intra_scene 版も同様に新旧で違うことを確認
    #[test]
    fn intra_new_and_legacy_differ_with_punctuation() {
        let scene = "scene-1";
        let a = "前は乾いていた。";
        let b = "後は濡れていた、";
        assert_ne!(
            dismiss_key_intra(scene, a, b),
            dismiss_key_intra_legacy(scene, a, b)
        );
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod is_annotation_previously_closed_tests {
    use super::{has_open_annotation_with_key, is_annotation_previously_closed};
    use rusqlite::{params, Connection};

    fn open_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE post_effect_annotations (
                id          TEXT PRIMARY KEY,
                project_id  TEXT,
                run_id      TEXT,
                anchor_type TEXT,
                scene_id    TEXT,
                range_start INTEGER,
                range_end   INTEGER,
                text_snapshot TEXT,
                category    TEXT NOT NULL,
                persona     TEXT,
                severity    TEXT,
                content     TEXT,
                author_role TEXT,
                parent_id   TEXT,
                status      TEXT NOT NULL,
                metadata    TEXT NOT NULL DEFAULT '{}',
                created_at  TEXT,
                updated_at  TEXT
            );",
        )
        .unwrap();
        conn
    }

    // 全行を project_id = 'P1' で投入する (is_annotation_previously_closed は
    // project スコープで照会するため、テストも一致する project_id を渡す)。
    fn insert(conn: &Connection, id: &str, status: &str, category: &str, metadata: &str) {
        conn.execute(
            "INSERT INTO post_effect_annotations
                (id, project_id, category, status, metadata, content, author_role)
             VALUES (?, 'P1', ?, ?, ?, '', 'ai')",
            params![id, category, status, metadata],
        )
        .unwrap();
    }

    // ---- typo ----

    #[test]
    fn typo_matches_dismissed_top_level_key() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "dismissed",
            "typo_anchor",
            r#"{"dismiss_key":"K1"}"#,
        );
        assert!(is_annotation_previously_closed(
            &conn,
            "P1",
            "typo_anchor",
            &["K1"]
        ));
        assert!(!is_annotation_previously_closed(
            &conn,
            "P1",
            "typo_anchor",
            &["other"]
        ));
    }

    #[test]
    fn typo_matches_resolved_top_level_key() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "resolved",
            "typo_anchor",
            r#"{"dismiss_key":"K1"}"#,
        );
        assert!(is_annotation_previously_closed(
            &conn,
            "P1",
            "typo_anchor",
            &["K1"]
        ));
    }

    // ---- has_open_annotation_with_key (再実行時の open 重複ガード) ----

    #[test]
    fn open_guard_matches_open_only() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "open",
            "typo_anchor",
            r#"{"dismiss_key":"K1"}"#,
        );
        // open 行は open ガードにだけヒットし、closed 判定にはヒットしない
        assert!(has_open_annotation_with_key(
            &conn,
            "P1",
            "typo_anchor",
            &["K1"]
        ));
        assert!(!is_annotation_previously_closed(
            &conn,
            "P1",
            "typo_anchor",
            &["K1"]
        ));
    }

    #[test]
    fn open_guard_ignores_closed_and_other_project() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "dismissed",
            "typo_anchor",
            r#"{"dismiss_key":"K1"}"#,
        );
        assert!(!has_open_annotation_with_key(
            &conn,
            "P1",
            "typo_anchor",
            &["K1"]
        ));
        // project スコープ外は不可視
        insert(
            &conn,
            "a2",
            "open",
            "typo_anchor",
            r#"{"dismiss_key":"K2"}"#,
        );
        assert!(!has_open_annotation_with_key(
            &conn,
            "P9",
            "typo_anchor",
            &["K2"]
        ));
    }

    #[test]
    fn open_guard_matches_nested_legacy_keys() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "open",
            "consistency_anchor",
            r#"{"codex_ref":{"dismiss_key":"KC"}}"#,
        );
        assert!(has_open_annotation_with_key(
            &conn,
            "P1",
            "consistency_anchor",
            &["KC"]
        ));
    }

    #[test]
    fn typo_matches_legacy_nested_key_in_typo_ref() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "dismissed",
            "typo_anchor",
            r#"{"typo_ref":{"dismiss_key":"K1"}}"#,
        );
        assert!(is_annotation_previously_closed(
            &conn,
            "P1",
            "typo_anchor",
            &["K1"]
        ));
    }

    #[test]
    fn typo_ignores_open() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "open",
            "typo_anchor",
            r#"{"dismiss_key":"K1"}"#,
        );
        assert!(!is_annotation_previously_closed(
            &conn,
            "P1",
            "typo_anchor",
            &["K1"]
        ));
    }

    // ---- consistency (legacy: dismiss_key nested in codex_ref) ----

    #[test]
    fn consistency_matches_legacy_nested_key_in_codex_ref() {
        let conn = open_db();
        // 既存 DB の consistency annotation は dismiss_key が codex_ref 内のみに保存されていた
        insert(
            &conn,
            "a1",
            "dismissed",
            "consistency_anchor",
            r#"{"codex_ref":{"dismiss_key":"K1","entry_id":"e"}}"#,
        );
        assert!(is_annotation_previously_closed(
            &conn,
            "P1",
            "consistency_anchor",
            &["K1"]
        ));
    }

    #[test]
    fn consistency_matches_resolved_with_nested_key() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "resolved",
            "consistency_anchor",
            r#"{"codex_ref":{"dismiss_key":"K1","entry_id":"e"}}"#,
        );
        assert!(is_annotation_previously_closed(
            &conn,
            "P1",
            "consistency_anchor",
            &["K1"]
        ));
    }

    // ---- intra (dismiss_key top-level, category="consistency_anchor") ----

    #[test]
    fn intra_matches_resolved_top_level_key() {
        let conn = open_db();
        // resolved は dismiss_source を立てないので旧 is_manually_dismissed では拾えなかった
        insert(
            &conn,
            "a1",
            "resolved",
            "consistency_anchor",
            r#"{"dismiss_key":"K1","found_text":"x"}"#,
        );
        assert!(is_annotation_previously_closed(
            &conn,
            "P1",
            "consistency_anchor",
            &["K1"]
        ));
    }

    // ---- category isolation ----

    #[test]
    fn category_isolation_typo_vs_consistency() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "dismissed",
            "consistency_anchor",
            r#"{"dismiss_key":"K1"}"#,
        );
        // category 不一致なら hit しない
        assert!(!is_annotation_previously_closed(
            &conn,
            "P1",
            "typo_anchor",
            &["K1"]
        ));
    }

    // ---- legacy/new dual key lookup ----

    #[test]
    fn matches_any_key_in_list() {
        let conn = open_db();
        insert(
            &conn,
            "a1",
            "dismissed",
            "consistency_anchor",
            r#"{"dismiss_key":"NEW1"}"#,
        );
        // 1 番目 (legacy) は外れだが 2 番目 (new) で hit
        assert!(is_annotation_previously_closed(
            &conn,
            "P1",
            "consistency_anchor",
            &["LEGACY1", "NEW1"]
        ));
    }

    #[test]
    fn empty_keys_returns_false() {
        let conn = open_db();
        assert!(!is_annotation_previously_closed(
            &conn,
            "P1",
            "typo_anchor",
            &[]
        ));
    }
}

// reply_to_annotation_tests は grimodex-db (post_effect::reply_to_annotation_tests)
// に移動済み (実装本体 reply_to_annotation_inner / ReplyToAnnotationArgs と同居)。
/// `idx` を直下の char 境界に丸める（`is_char_boundary` が安定 API なので自前実装）。
/// stable Rust では `str::floor_char_boundary` がまだ unstable なため。
fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

/// `idx` を直上の char 境界に丸める。
fn ceil_char_boundary(s: &str, mut idx: usize) -> usize {
    let len = s.len();
    if idx >= len {
        return len;
    }
    while idx < len && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

/// `found_context` をシーン本文で緩めにマッチし、その window 内で
/// `found_text` を locate する (空白正規化したうえでの完全一致経路)。
/// 戻り値は **生 scene_text のバイトオフセット**。失敗時は `None`。
///
/// `found_text` が複数箇所に出現する場合は、各位置の周辺と `found_context`
/// の一致度 (trigram 重なり + 完全包含ボーナス) をスコアリングして
/// 最良の位置を選ぶ。これは「同じ表現が複数箇所にあるが LLM は特定の
/// 1 箇所を指摘している」ケースで誤位置に annotation が貼られる事故を防ぐ。
///
/// LLM が活用差・送り仮名差・全角半角差を含む `found_text` を返した場合は
/// この経路では `None` になる。日本語ではその後 [`find_text_position_morph`]
/// が形態素 lemma 照合でフォールバックする ([`find_text_position`])。
fn find_text_position_exact(
    scene_text: &str,
    found_text: &str,
    found_context: &str,
) -> Option<(usize, usize)> {
    // 空白正規化したシーン上でマッチし、`norm→raw` バイト写像で **生 scene_text の
    // バイトオフセット** に戻して返す。これにより exact / morph 両経路の戻り値が
    // 同じ raw 座標系に揃い、range_start/end の重なり判定が破綻しない。
    let (norm_scene, norm_to_raw) = normalize_ws_indexed(scene_text);
    let norm_ctx = normalize_ws(found_context);
    let norm_ft = normalize_ws(found_text);

    if norm_ft.is_empty() {
        return None;
    }

    // found_text の全出現位置を列挙
    let occurrences: Vec<usize> = norm_scene
        .match_indices(norm_ft.as_str())
        .map(|(i, _)| i)
        .collect();

    if occurrences.is_empty() {
        return None;
    }

    // 単一出現 or context なし: 最初 (=唯一) の位置。複数なら context で最良を選ぶ。
    let norm_pos = if occurrences.len() == 1 || norm_ctx.is_empty() {
        occurrences[0]
    } else {
        occurrences
            .iter()
            .copied()
            .max_by_key(|&pos| {
                let window = scene_window_around(&norm_scene, pos, norm_ft.len(), norm_ctx.len());
                score_context_match(window, &norm_ctx)
            })
            .unwrap_or(occurrences[0])
    };

    // normalized offset → raw scene_text offset
    let raw_start = *norm_to_raw.get(norm_pos)?;
    let raw_end = *norm_to_raw.get(norm_pos + norm_ft.len())?;
    Some((raw_start, raw_end))
}

/// `normalize_ws` と同じ正規化文字列を作りつつ、正規化文字列の各バイト位置が
/// 元 `s` のどのバイト位置に対応するかの写像 (`map[norm_byte] = raw_byte`) を返す。
/// `map` の長さは `norm.len() + 1` で、末尾に `s.len()` の番兵を持つ。
/// これで normalized 上のマッチ位置を生バイトオフセットへ戻せる。
fn normalize_ws_indexed(s: &str) -> (String, Vec<usize>) {
    let mut norm = String::with_capacity(s.len());
    let mut map: Vec<usize> = Vec::with_capacity(s.len() + 1);
    let mut prev_was_word = false;
    // 直前に出た空白ランの開始 raw 位置 (次に語が来たとき単一スペースへ畳む)
    let mut pending_space_raw: Option<usize> = None;

    for (idx, c) in s.char_indices() {
        if c.is_whitespace() {
            if prev_was_word {
                pending_space_raw = Some(idx);
            }
            prev_was_word = false;
            continue;
        }
        // 語の前に空白ランがあり、かつ先頭でなければ単一スペースを挿入
        if let Some(space_raw) = pending_space_raw.take() {
            if !norm.is_empty() {
                map.push(space_raw);
                norm.push(' ');
            }
        }
        let before = norm.len();
        norm.push(c);
        for _ in before..norm.len() {
            map.push(idx);
        }
        prev_was_word = true;
    }
    map.push(s.len());
    (norm, map)
}

/// [`find_text_position`] の結果。
///
/// - `start`/`end`: シーン本文中の位置ヒント (FE は近傍ヒントとしてのみ使い、
///   表示時は `text_snapshot` から PM 位置を再解決する)。
/// - `surface`: **本文中に verbatim で存在する**文字列。これを `text_snapshot`
///   に格納すると、活用差などで LLM の `found_text` が本文と一致しないケースでも
///   FE が `indexOf` でエディタ上にアンカーを復元できる。
struct AnchorHit {
    start: usize,
    end: usize,
    surface: String,
}

/// LLM の `found_text` をシーン本文中に位置決めする。
///
/// 1. まず空白正規化の完全一致 ([`find_text_position_exact`]) を試す。これで
///    当たれば従来どおり (`surface = found_text`)。
/// 2. 当たらず、かつ日本語プロジェクトなら形態素 lemma 照合
///    ([`find_text_position_morph`]) でフォールバックし、活用差・送り仮名差・
///    全角半角差を吸収する。この経路では本文スライスを `surface` に採るため、
///    `text_snapshot` 経由の FE 再アンカーが成功する。
///
/// 英語など非日本語では形態素辞書 (lindera/UniDic) が無いため、完全一致のみ
/// (= 従来挙動) に留める。どちらも当たらなければ `None` (orphaned)。
fn find_text_position(
    scene_text: &str,
    found_text: &str,
    found_context: &str,
    is_japanese: bool,
) -> Option<AnchorHit> {
    // exact (空白正規化) を先に、外れたら日本語のみ形態素 lemma 照合。
    // どちらも生 scene_text のバイトオフセットを返す (座標系を統一)。
    let (start, end) =
        find_text_position_exact(scene_text, found_text, found_context).or_else(|| {
            if is_japanese {
                find_text_position_morph(scene_text, found_text, found_context)
            } else {
                None
            }
        })?;
    // surface は常に本文スライス = verbatim。text_snapshot に入れると FE が
    // indexOf で再アンカーできる (LLM の found_text の表記揺れに依存しない)。
    let surface = scene_text.get(start..end)?.to_string();
    Some(AnchorHit {
        start,
        end,
        surface,
    })
}

/// 形態素 (lindera/UniDic) の lemma + 正規化表層を照合キーにして、`found_text`
/// のトークン列がシーン本文のトークン列に連続部分列として一致する位置を探す。
///
/// lemma が活用 (走った↔走る) を、`normalize_morph_key` が送り仮名・全角半角・
/// 大文字小文字差を吸収する。返すのは raw `scene_text` のバイト範囲。
///
/// 同一表現が複数箇所にある場合は exact 経路と同様に `found_context` で最良の
/// 位置を選ぶ (誤位置アンカーを防ぐ)。`MorphToken` は Rust 内部に閉じたまま
/// (Serialize 不要) で、戻り値はバイト位置のみ。lindera のトークナイズ失敗は
/// `warn` ログを残して `None` (= orphaned) に倒す。
fn find_text_position_morph(
    scene_text: &str,
    found_text: &str,
    found_context: &str,
) -> Option<(usize, usize)> {
    let ft_toks = match grimodex_lint::morph::tokenize_block(found_text) {
        Ok(t) => t,
        Err(e) => {
            tracing::warn!(error = %e, "[post_effect] morph tokenize(found_text) 失敗; orphaned に倒す");
            return None;
        }
    };
    let ft_keys: Vec<String> = ft_toks
        .iter()
        .map(morph_key)
        .filter(|k| !k.is_empty())
        .collect();
    if ft_keys.is_empty() {
        return None;
    }

    let scene_toks = match grimodex_lint::morph::tokenize_block(scene_text) {
        Ok(t) => t,
        Err(e) => {
            tracing::warn!(error = %e, "[post_effect] morph tokenize(scene) 失敗; orphaned に倒す");
            return None;
        }
    };
    // (照合キー, byte_start, byte_end)。空白等で key が空になるトークンは除外。
    let scene_keyed: Vec<(String, usize, usize)> = scene_toks
        .iter()
        .map(|t| (morph_key(t), t.byte_start, t.byte_end))
        .filter(|(k, _, _)| !k.is_empty())
        .collect();
    let window = ft_keys.len();
    if scene_keyed.len() < window {
        return None;
    }

    // 連続部分列一致の全候補を集める。
    let mut candidates: Vec<(usize, usize)> = Vec::new();
    for start in 0..=(scene_keyed.len() - window) {
        let matches = (0..window).all(|j| scene_keyed[start + j].0 == ft_keys[j]);
        if matches {
            let s = scene_keyed[start].1;
            let e = scene_keyed[start + window - 1].2;
            if s < e && scene_text.is_char_boundary(s) && scene_text.is_char_boundary(e) {
                candidates.push((s, e));
            }
        }
    }

    if candidates.len() <= 1 || found_context.is_empty() {
        return candidates.first().copied();
    }
    // 複数候補: exact 経路と同じく周辺 window と context の一致度で最良を選ぶ。
    candidates
        .iter()
        .copied()
        .max_by_key(|&(s, e)| {
            let window =
                scene_window_around(scene_text, s, e.saturating_sub(s), found_context.len());
            score_context_match(window, found_context)
        })
        .or_else(|| candidates.first().copied())
}

/// 形態素トークンの照合キー。lemma があればそれ (活用を吸収)、無ければ表層を
/// 使い、いずれも `normalize_morph_key` で正規化する。
fn morph_key(t: &grimodex_lint::morph::MorphToken) -> String {
    let base = if t.lemma.is_empty() {
        t.surface.as_str()
    } else {
        t.lemma.as_str()
    };
    normalize_morph_key(base)
}

/// 照合キーの正規化: 空白除去 + 全角 ASCII の半角化 + 小文字化。
/// 送り仮名差は lemma 側で、表記ゆれ (全角/半角・大小) はここで吸収する。
fn normalize_morph_key(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .map(fold_fullwidth_ascii)
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 全角 ASCII (Ａ-Ｚ ０-９ 記号) を対応する半角 ASCII へ畳み込む。
fn fold_fullwidth_ascii(c: char) -> char {
    match c {
        '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
        _ => c,
    }
}

/// プロジェクトの言語が日本語 (= 形態素 lemma 照合を有効化する) か。
///
/// 既に開いている `conn` を直接使うことで `with_conn` 内から安全に呼べる
/// (`project_language` のように `with_conn` を再帰させるとデッドロックするのを
/// 回避)。判定は明示的な opt-in (`== "ja"`) とし、将来 ja/en 以外の言語が増えても
/// 誤って lindera(日本語専用辞書) を当てない。行が無い場合はスキーマ既定の ja、
/// DB エラー時は warn を残しつつ ja 既定にフォールバックする。
fn conn_project_is_japanese(conn: &rusqlite::Connection, project_id: &str) -> bool {
    match conn.query_row(
        "SELECT language FROM projects WHERE id = ?1",
        rusqlite::params![project_id],
        |r| r.get::<_, String>(0),
    ) {
        Ok(lang) => lang == "ja",
        // 行が無い = スキーマ既定 'ja' 相当
        Err(rusqlite::Error::QueryReturnedNoRows) => true,
        Err(e) => {
            tracing::warn!(
                error = %e,
                project_id,
                "[post_effect] project 言語の取得に失敗; ja 既定にフォールバック"
            );
            true
        }
    }
}

/// `pos` の前後 `radius` バイトの窓を char 境界でクランプして返す。
fn scene_window_around(scene: &str, pos: usize, ft_len: usize, radius: usize) -> &str {
    let raw_start = pos.saturating_sub(radius);
    let raw_end = (pos + ft_len + radius).min(scene.len());
    let start = floor_char_boundary(scene, raw_start);
    let end = ceil_char_boundary(scene, raw_end);
    &scene[start..end]
}

/// 出現位置周辺のウィンドウと `context` の一致度スコア。
///
/// - ウィンドウが context を完全包含 → 大ボーナス (1_000_000)
/// - そうでなければ trigram 重なり数 (順序を多少考慮した粗い一致度)
fn score_context_match(window: &str, context: &str) -> u32 {
    if context.is_empty() {
        return 0;
    }
    if window.contains(context) {
        return 1_000_000;
    }
    let n = 3;
    let ctx_chars: Vec<char> = context.chars().collect();
    if ctx_chars.len() < n {
        return 0;
    }
    let trigrams: std::collections::HashSet<String> = (0..=ctx_chars.len() - n)
        .map(|i| ctx_chars[i..i + n].iter().collect::<String>())
        .collect();
    let win_chars: Vec<char> = window.chars().collect();
    if win_chars.len() < n {
        return 0;
    }
    let mut hits: u32 = 0;
    for i in 0..=win_chars.len() - n {
        let tg: String = win_chars[i..i + n].iter().collect();
        if trigrams.contains(&tg) {
            hits += 1;
        }
    }
    hits
}

// ---------------------------------------------------------------------------
// DB ヘルパー: dismiss_key が closed 済みかチェック (typo / consistency / intra 共通)
// ---------------------------------------------------------------------------

/// annotation が既にユーザーによって閉じられているか判定する (typo / consistency
/// / intra 共通)。
///
/// `is_manually_dismissed` との違い:
/// - status を `dismissed` だけでなく `resolved` も対象にする (ユーザーが
///   「解決済み」(✓) で閉じたケースを再検出させない)
/// - dismiss_source の有無は問わない (resolved は dismiss_source を立てない)
/// - dismiss_key の格納位置は新規分は top-level だが、既存 (consistency:
///   `codex_ref` 内 / 旧 typo: `typo_ref` 内) で nested 保存されたものとの
///   後方互換のため複数 path を OR で照会する
///
/// 同じ dismiss_key を持つ closed annotation が一件でも存在すれば true を返す。
/// 呼び出し側は true なら新規 INSERT を skip することで、AI 再実行時に過去判断が
/// 上書きされる UX バグを防ぐ。
fn is_annotation_previously_closed(
    conn: &rusqlite::Connection,
    project_id: &str,
    category: &str,
    dismiss_keys: &[&str],
) -> bool {
    annotation_with_key_exists(
        conn,
        project_id,
        category,
        dismiss_keys,
        "('dismissed', 'resolved')",
    )
}

/// 同じ dismiss_key を持つ **open** annotation が既に存在するか判定する。
///
/// run が途中失敗した後の再実行（continue-on-error 化で部分失敗 run の成功
/// シーン分も保存されるようになった）では、前回成功シーンの指摘を LLM が
/// 再度返してくると同一 dismiss_key の open annotation が二重挿入される。
/// 呼び出し側は true なら INSERT を skip して既存 open 行を残す。
/// consistency は range 重なりベースの in-place マージ
/// (`find_overlapping_open_annotation`) を持つためこのガードは使わない。
fn has_open_annotation_with_key(
    conn: &rusqlite::Connection,
    project_id: &str,
    category: &str,
    dismiss_keys: &[&str],
) -> bool {
    annotation_with_key_exists(conn, project_id, category, dismiss_keys, "('open')")
}

/// `status_set_sql` は呼び出し側が文字列リテラルで渡す SQL の IN 集合
/// (ユーザー入力ではない)。dismiss_key の格納位置は新規分 top-level / 旧
/// nested (codex_ref / typo_ref) の複数 path を OR で照会する。
fn annotation_with_key_exists(
    conn: &rusqlite::Connection,
    project_id: &str,
    category: &str,
    dismiss_keys: &[&str],
    status_set_sql: &str,
) -> bool {
    if dismiss_keys.is_empty() {
        return false;
    }
    let placeholders = std::iter::repeat_n("?", dismiss_keys.len())
        .collect::<Vec<_>>()
        .join(", ");
    // category は呼び出し側が文字列リテラルで指定する (ユーザー入力ではない)。
    // project_id を必ず束縛してプロジェクト跨ぎの dismiss_key 衝突を防ぐ
    // (この経路の他の read/write はすべて project スコープ済み。dismiss_key 自体
    // に scene_id(UUID) が埋まり衝突はほぼ起き得ないが defense-in-depth)。
    let sql = format!(
        "SELECT 1 FROM post_effect_annotations
           WHERE project_id = ?1
             AND category = ?2
             AND status IN {status_set_sql}
             AND (json_extract(metadata, '$.dismiss_key')            IN ({placeholders})
                  OR json_extract(metadata, '$.codex_ref.dismiss_key') IN ({placeholders})
                  OR json_extract(metadata, '$.typo_ref.dismiss_key')  IN ({placeholders}))
           LIMIT 1"
    );
    // params: [project_id, category, keys..., keys..., keys...]
    let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(2 + dismiss_keys.len() * 3);
    params.push(&project_id as &dyn rusqlite::ToSql);
    params.push(&category as &dyn rusqlite::ToSql);
    for _ in 0..3 {
        for k in dismiss_keys {
            params.push(k as &dyn rusqlite::ToSql);
        }
    }
    conn.query_row(&sql, rusqlite::params_from_iter(params), |_| Ok(()))
        .is_ok()
}

/// confidence の優先順位 (high > medium > low) で重みを返す。
fn confidence_rank(c: &str) -> u8 {
    match c {
        "high" => 3,
        "low" => 1,
        // medium またはその他は medium 扱い
        _ => 2,
    }
}

/// 2 つの confidence をマージする (max 採用)。
/// 過去 run で high が出ていた指摘が、後続 run で medium になっても
/// high のまま保持する (LLM の揺らぎで severity が下がるのを防ぐ)。
fn merge_confidence<'a>(old: &'a str, new: &'a str) -> &'a str {
    if confidence_rank(old) >= confidence_rank(new) {
        old
    } else {
        new
    }
}

/// `confidence` に対応する `severity` 値を返す。
fn severity_from_confidence(confidence: &str) -> &'static str {
    match confidence {
        "high" => "error",
        "low" => "suggestion",
        _ => "warning",
    }
}

/// 同 entry_id / 同 scene の open annotation で、range が `[new_start, new_end)`
/// と重なるものを 1 件返す（複数あれば最初の 1 件）。重なる既存があれば
/// in-place で UPDATE して LLM 揺らぎを吸収する。
///
/// orphaned (range_start == range_end) 同士は重なり判定対象外。
fn find_overlapping_open_annotation(
    conn: &rusqlite::Connection,
    project_id: &str,
    scene_id: &str,
    entry_id: &str,
    new_start: i64,
    new_end: i64,
) -> Option<(String, String)> {
    if new_start == new_end {
        return None; // orphaned な新規は merge 対象から外す
    }
    conn.query_row(
        "SELECT id,
                COALESCE(json_extract(metadata, '$.codex_ref.confidence'), 'medium') AS conf
           FROM post_effect_annotations
          WHERE project_id = ?
            AND scene_id = ?
            AND category = 'consistency_anchor'
            AND status = 'open'
            AND json_extract(metadata, '$.codex_ref.entry_id') = ?
            AND range_end > range_start
            AND range_start < ?
            AND range_end > ?
          ORDER BY created_at ASC
          LIMIT 1",
        params![project_id, scene_id, entry_id, new_end, new_start],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
    )
    .ok()
}

// ---------------------------------------------------------------------------
// consistency run
// ---------------------------------------------------------------------------

struct AnnotationCandidates {
    detected_model: String,
    deduped: Vec<Value>,
}

struct ConsistencyCandidates {
    detected_model: String,
    deduped: Vec<Value>,
    name_map: HashMap<String, String>,
    detail_names_by_entry: HashMap<String, HashSet<String>>,
}

/// consistency チェックを 1 シーン分実行し、挿入したアノテーション数を返す。
/// 進捗イベントや run ステータス更新は呼び出し側が担当する。
#[allow(clippy::too_many_arguments)]
async fn process_consistency_scene<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    codex_payload_json: &str,
    scene_text: &str,
    system_prompt: &str,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str) + Send,
) -> Result<usize, anyhow::Error>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    let candidates = call_and_parse_consistency_scene(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        codex_payload_json,
        scene_text,
        system_prompt,
        model_override,
        prov,
        &on_stage,
    )
    .await?;
    save_consistency_scene(
        runtime, run_id, project_id, scene_id, scene_text, candidates, on_stage,
    )
}

#[allow(clippy::too_many_arguments)]
async fn call_and_parse_consistency_scene(
    runtime: &impl PostEffectRuntime,
    ai: &impl PostEffectAiClient,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    codex_payload_json: &str,
    scene_text: &str,
    system_prompt: &str,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<ConsistencyCandidates> {
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        codex_bytes = codex_payload_json.len(),
        scene_chars = scene_text.chars().count(),
        "[post_effect] consistency: calling AI"
    );
    let ai_start = std::time::Instant::now();
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override,
            role_override: prov,
            system_prompt,
            codex_content: Some(codex_payload_json),
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            elapsed_ms = ai_start.elapsed().as_millis(),
            error = %e,
            "[post_effect] consistency: AI call failed"
        );
        anyhow::anyhow!("AI 呼び出し失敗: {e}")
    })?;
    let detected_model = ai_output.detected_model;
    let raw_response = ai_output.raw_response;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        elapsed_ms = ai_start.elapsed().as_millis(),
        raw_bytes = raw_response.len(),
        "[post_effect] consistency: AI response received"
    );

    on_stage(0.5, "parsing");
    let json_str = extract_json(&raw_response);
    tracing::debug!(
        run_id = run_id,
        scene_id = scene_id,
        json_preview = %&json_str.chars().take(120).collect::<String>(),
        "[post_effect] consistency: extracted JSON preview"
    );
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(2000).collect::<String>(),
            extracted_preview = %&json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] consistency: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;

    let violations = extract_array_field(&parsed, "violations").map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(200).collect::<String>(),
            extracted_preview = %&json_str.chars().take(200).collect::<String>(),
            error = %e,
            "[post_effect] consistency: JSON structure INVALID"
        );
        anyhow::anyhow!("LLM 出力の構造が不正: {e}")
    })?;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        violations_count = violations.len(),
        "[post_effect] consistency: parsed violations"
    );

    Ok(consistency_candidates(
        run_id,
        scene_id,
        codex_payload_json,
        detected_model,
        violations,
    ))
}

fn consistency_candidates(
    run_id: &str,
    scene_id: &str,
    codex_payload_json: &str,
    detected_model: String,
    violations: Vec<Value>,
) -> ConsistencyCandidates {
    let codex_entries: Vec<Value> = serde_json::from_str(codex_payload_json).unwrap_or_default();
    let name_map: HashMap<String, String> = codex_entries
        .iter()
        .filter_map(|e| {
            let id = e["id"].as_str()?.to_string();
            let name = e["name"].as_str()?.to_string();
            Some((id, name))
        })
        .collect();

    // entry_id → detail_values の name 集合。LLM が返した detail_name を
    // この集合と照合して、hallucination を弾く。
    let detail_names_by_entry: HashMap<String, std::collections::HashSet<String>> = codex_entries
        .iter()
        .filter_map(|e| {
            let id = e["id"].as_str()?.to_string();
            let detail_values = e["detail_values"].as_array()?;
            let names: std::collections::HashSet<String> = detail_values
                .iter()
                .filter_map(|dv| dv["name"].as_str().map(|s| s.to_string()))
                .collect();
            Some((id, names))
        })
        .collect();

    // entry_id の検証: LLM が hallucinate した存在しない entry_id を捨てる。
    // (silent に DB へ入れると entry_name が空の不格好な annotation になる)
    let mut hallucinated: Vec<String> = Vec::new();
    let validated: Vec<Value> = violations
        .into_iter()
        .filter(|v| {
            if violation_has_valid_entry_id(v, &name_map) {
                return true;
            }
            let reason = v["entry_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| "(empty)".to_string());
            hallucinated.push(reason);
            false
        })
        .collect();
    if !hallucinated.is_empty() {
        tracing::warn!(
            run_id = run_id,
            scene_id = scene_id,
            hallucinated_entry_ids = ?hallucinated,
            valid_entry_ids = ?name_map.keys().collect::<Vec<_>>(),
            "[post_effect] consistency: dropped violations with unknown entry_id"
        );
    }

    let mut seen_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    let deduped = validated
        .into_iter()
        .filter(|v| {
            let entry_id = v["entry_id"].as_str().unwrap_or("");
            let source_field = v["source_field"].as_str().unwrap_or("");
            // dedup キーには LLM が返した detail_name をそのまま使う。
            // hallucination の検証/丸めは INSERT 直前で行う (同じ run で同じ
            // 不正値を 2 回返すケースを 1 件に dedup させる挙動を意図)。
            let detail_name = v["detail_name"].as_str().unwrap_or("__none__");
            let found_text = strong_normalize(v["found_text"].as_str().unwrap_or(""));
            let key = format!("{entry_id}|{source_field}|{detail_name}|{found_text}");
            seen_keys.insert(key)
        })
        .collect();

    ConsistencyCandidates {
        detected_model,
        deduped,
        name_map,
        detail_names_by_entry,
    }
}

fn save_consistency_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    candidates: ConsistencyCandidates,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    let ConsistencyCandidates {
        detected_model,
        deduped,
        name_map,
        detail_names_by_entry,
    } = candidates;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        deduped_count = deduped.len(),
        "[post_effect] consistency: saving annotations"
    );
    on_stage(0.7, "saving");
    let save_start = std::time::Instant::now();
    let count: usize = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut count = 0usize;
            let is_ja = conn_project_is_japanese(conn, project_id);

            for violation in &deduped {
                let entry_id = violation["entry_id"].as_str().unwrap_or("");
                let found_text = violation["found_text"].as_str().unwrap_or("");
                let found_context = violation["found_context"].as_str().unwrap_or("");
                let confidence = violation["confidence"].as_str().unwrap_or("medium");
                let reason = violation["reason"].as_str().unwrap_or("");
                let expected_value = violation["expected_value"].as_str().unwrap_or("");
                let source_field = violation["source_field"].as_str().unwrap_or("content");
                let source_excerpt = violation["source_excerpt"].as_str();

                // detail_name の検証: LLM が hallucinate した detail 名は捨てる。
                // 不正値は warn ログを残しつつ None に丸めて annotation 自体は残す。
                let raw_detail_name = violation["detail_name"].as_str();
                let detail_name: Option<&str> = match raw_detail_name {
                    Some("") => None,
                    Some(name) => {
                        if detail_name_is_valid(entry_id, name, &detail_names_by_entry) {
                            Some(name)
                        } else {
                            tracing::warn!(
                                run_id = run_id,
                                scene_id = scene_id,
                                entry_id = entry_id,
                                hallucinated_detail_name = name,
                                valid_detail_names = ?detail_names_by_entry
                                    .get(entry_id)
                                    .map(|s| s.iter().collect::<Vec<_>>()),
                                "[post_effect] consistency: detail_name not in Codex; coerced to null"
                            );
                            None
                        }
                    }
                    None => None,
                };

                let dismiss_key = dismiss_key_consistency(entry_id, found_text);
                let legacy_dismiss_key = dismiss_key_consistency_legacy(entry_id, found_text);
                let entry_name = name_map.get(entry_id).cloned().unwrap_or_default();

                // 過去に dismissed / resolved されている場合は新規 annotation を
                // 作らない (ユーザー判断を尊重 + done セクションが重複しない)。
                // 旧 is_manually_dismissed は dismissed のみ + dismiss_source 必須で
                // resolved を取りこぼし、かつ dismiss_key が codex_ref 内 nested の
                // ため top-level クエリが空振りしていた regression を解消する。
                if is_annotation_previously_closed(
                    conn,
                    project_id,
                    "consistency_anchor",
                    &[&dismiss_key, &legacy_dismiss_key],
                ) {
                    continue;
                }

                let hit = find_text_position(scene_text, found_text, found_context, is_ja);
                let (range_start, range_end, orphaned) = match &hit {
                    Some(h) => (h.start as i64, h.end as i64, false),
                    None => (0i64, 0i64, true),
                };
                // text_snapshot には本文に verbatim 存在する表層を入れる
                // (FE が indexOf で再アンカーできるように)。
                let text_snapshot = hit.as_ref().map_or(found_text, |h| h.surface.as_str());

                // 既存 open annotation で range が重なるものを探す。
                // ヒットすれば INSERT せず UPDATE (LLM の表現揺れを吸収)。
                // 既存 dismissed/resolved は上の早期 continue で除外済み。
                let existing = find_overlapping_open_annotation(
                    conn, project_id, scene_id, entry_id, range_start, range_end,
                );

                // confidence は既存とのマージで max を採る (揺らぎで下がるのを防ぐ)
                let merged_confidence: String = match &existing {
                    Some((_, old_conf)) => merge_confidence(old_conf, confidence).to_string(),
                    None => confidence.to_string(),
                };
                let severity = severity_from_confidence(&merged_confidence);

                let content = format!(
                    "{}.{} と矛盾: {}",
                    entry_name,
                    detail_name.unwrap_or(source_field),
                    found_text
                );
                // dismiss_key は top-level にも複製保存する (
                // is_annotation_previously_closed が新規分は top-level の
                // $.dismiss_key を優先参照するため。後方互換で nested 版も
                // 残す)。
                let metadata = serde_json::json!({
                    "dismiss_key": dismiss_key,
                    "codex_ref": {
                        "entry_id": entry_id,
                        "entry_name": entry_name,
                        "source_field": source_field,
                        "source_excerpt": source_excerpt,
                        "detail_name": detail_name,
                        "expected_value": expected_value,
                        "found_value": found_text,
                        "found_text": found_text,
                        "found_context": found_context,
                        "confidence": merged_confidence,
                        "llm_reason": reason,
                        "dismiss_key": dismiss_key,
                        "detected_by_model": detected_model,
                    },
                    "orphaned": orphaned,
                });

                let emitted_id = if let Some((existing_id, _)) = existing {
                    // 既存 annotation を in-place 更新
                    conn.execute(
                        "UPDATE post_effect_annotations
                            SET run_id = ?,
                                range_start = ?,
                                range_end = ?,
                                text_snapshot = ?,
                                severity = ?,
                                content = ?,
                                metadata = ?,
                                updated_at = datetime('now')
                          WHERE id = ?",
                        params![
                            run_id,
                            range_start,
                            range_end,
                            text_snapshot,
                            severity,
                            content,
                            metadata.to_string(),
                            existing_id,
                        ],
                    )?;
                    tracing::debug!(
                        run_id = run_id,
                        scene_id = scene_id,
                        annotation_id = %existing_id,
                        "[post_effect] consistency: merged into existing annotation"
                    );
                    existing_id
                } else {
                    let new_id = Uuid::new_v4().to_string();
                    conn.execute(
                        "INSERT INTO post_effect_annotations
                            (id, project_id, run_id, anchor_type, scene_id,
                             range_start, range_end, text_snapshot,
                             category, severity, content, author_role,
                             status, metadata, created_at, updated_at)
                         VALUES (?, ?, ?, 'scene_range', ?,
                                 ?, ?, ?,
                                 'consistency_anchor', ?, ?, 'ai',
                                 'open', ?, datetime('now'), datetime('now'))",
                        params![
                            new_id,
                            project_id,
                            run_id,
                            scene_id,
                            range_start,
                            range_end,
                            text_snapshot,
                            severity,
                            content,
                            metadata.to_string(),
                        ],
                    )?;
                    new_id
                };

                emit_event(
                    runtime,
                    "post_effect:partial",
                    PartialEvent {
                        run_id,
                        annotation_id: emitted_id,
                    },
                );
                count += 1;
            }

            // 旧仕様の「前回 open を run_completed で dismissed」UPDATE はここに
            // あったが廃止した。LLM 検出は決定論的でなく、揺らぎ・モデル変更で
            // 真の指摘が silent に消える事故が起きていたため。指摘の close は
            // ユーザーの明示操作 (manual dismiss / resolved) のみで行う。

            Ok(count)
        })
    })?;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        saved_count = count,
        save_ms = save_start.elapsed().as_millis(),
        "[post_effect] consistency: scene DONE"
    );

    Ok(count)
}

/// 7 つの単一シーン run_*_task が共有するスケルトン: "calling_ai" の初回
/// progress を emit → effect 固有の process を await → 成功時は finalize_run +
/// done(summary: None)、失敗時は error emit + fail_run。
/// run_multi_task は構造が異なる（fan-out / abort / per-scene 進捗）ため対象外。
async fn run_effect_task<R, F, Fut>(runtime: R, run_id: String, process: F)
where
    R: PostEffectRuntime,
    F: FnOnce(R, String) -> Fut,
    Fut: Future<Output = Result<usize, anyhow::Error>>,
{
    emit_event(
        &runtime,
        "post_effect:progress",
        ProgressEvent {
            run_id: &run_id,
            stage: "calling_ai",
            progress: 0.1,
            message: None,
        },
    );

    match process(runtime.clone(), run_id.clone()).await {
        Ok(n) => {
            finish_success(&runtime, &run_id, n, None, false);
        }
        Err(e) => {
            finish_failure(&runtime, &run_id, &e.to_string());
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_consistency_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    scene_id: String,
    codex_payload_json: String,
    scene_text: String,
    system_prompt: String,
    model_override: Option<String>,
    prov: RoleProviderOverride,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    run_effect_task(runtime, run_id, |runtime, run_id| async move {
        process_consistency_scene(
            &runtime,
            &ai,
            &run_id,
            &project_id,
            &scene_id,
            &codex_payload_json,
            &scene_text,
            &system_prompt,
            model_override.as_deref(),
            &prov,
            |p, s| {
                emit_event(
                    &runtime,
                    "post_effect:progress",
                    ProgressEvent {
                        run_id: &run_id,
                        stage: s,
                        progress: p,
                        message: None,
                    },
                );
            },
        )
        .await
    })
    .await;
}

// ---------------------------------------------------------------------------
// intra_scene_consistency run
// ---------------------------------------------------------------------------

/// intra_scene_consistency チェックを 1 シーン分実行し、挿入したペア数を返す。
/// 進捗イベントや run ステータス更新は呼び出し側が担当する。
#[allow(clippy::too_many_arguments)]
async fn process_intra_scene<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    on_stage: impl Fn(f32, &str) + Send,
) -> Result<usize, anyhow::Error>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    let candidates = call_and_parse_intra_scene(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        scene_text,
        system_prompt,
        &on_stage,
    )
    .await?;
    save_intra_scene(
        runtime, run_id, project_id, scene_id, scene_text, candidates, on_stage,
    )
}

#[allow(clippy::too_many_arguments)]
async fn call_and_parse_intra_scene(
    runtime: &impl PostEffectRuntime,
    ai: &impl PostEffectAiClient,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<AnnotationCandidates> {
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        scene_chars = scene_text.chars().count(),
        "[post_effect] intra: calling AI"
    );
    let ai_start = std::time::Instant::now();
    let no_override = RoleProviderOverride::default();
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override: None,
            role_override: &no_override,
            system_prompt,
            codex_content: None,
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            elapsed_ms = ai_start.elapsed().as_millis(),
            error = %e,
            "[post_effect] intra: AI call failed"
        );
        anyhow::anyhow!("AI 呼び出し失敗: {e}")
    })?;
    let detected_model = ai_output.detected_model;
    let raw_response = ai_output.raw_response;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        elapsed_ms = ai_start.elapsed().as_millis(),
        raw_bytes = raw_response.len(),
        "[post_effect] intra: AI response received"
    );

    on_stage(0.5, "parsing");
    let json_str = extract_json(&raw_response);
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(2000).collect::<String>(),
            extracted_preview = %&json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] intra: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;

    let pairs = extract_array_field(&parsed, "pairs").map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(200).collect::<String>(),
            extracted_preview = %&json_str.chars().take(200).collect::<String>(),
            error = %e,
            "[post_effect] intra: JSON structure INVALID"
        );
        anyhow::anyhow!("LLM 出力の構造が不正: {e}")
    })?;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        pairs_count = pairs.len(),
        "[post_effect] intra: parsed pairs"
    );

    Ok(intra_candidates(scene_id, detected_model, pairs))
}

fn intra_candidates(
    scene_id: &str,
    detected_model: String,
    pairs: Vec<Value>,
) -> AnnotationCandidates {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let deduped = pairs
        .into_iter()
        .filter(|p| {
            let a_t = strong_normalize(p["a"]["found_text"].as_str().unwrap_or(""));
            let b_t = strong_normalize(p["b"]["found_text"].as_str().unwrap_or(""));
            let mut sorted = [a_t.clone(), b_t.clone()];
            sorted.sort();
            let key = format!("{}|{}", scene_id, sorted.join("|"));
            seen.insert(key)
        })
        .collect();

    AnnotationCandidates {
        detected_model,
        deduped,
    }
}

fn save_intra_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    candidates: AnnotationCandidates,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    let AnnotationCandidates {
        detected_model,
        deduped,
    } = candidates;

    on_stage(0.7, "saving");
    let count: usize = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut count = 0usize;
            let is_ja = conn_project_is_japanese(conn, project_id);

            for pair in &deduped {
                let a_text = pair["a"]["found_text"].as_str().unwrap_or("");
                let a_ctx = pair["a"]["found_context"].as_str().unwrap_or("");
                let b_text = pair["b"]["found_text"].as_str().unwrap_or("");
                let b_ctx = pair["b"]["found_context"].as_str().unwrap_or("");
                let confidence = pair["confidence"].as_str().unwrap_or("medium");
                let reason = pair["reason"].as_str().unwrap_or("");
                let severity = match confidence {
                    "high" => "error",
                    "low" => "suggestion",
                    _ => "warning",
                };

                let dismiss_key = dismiss_key_intra(scene_id, a_text, b_text);
                let legacy_dismiss_key = dismiss_key_intra_legacy(scene_id, a_text, b_text);

                // 過去に dismissed / resolved されている場合は新規 pair を
                // 作らない (ユーザー判断を尊重)。同 dismiss_key の片側 a/b の
                // どちらかが closed なら pair 全体を skip する (
                // relation pair は同じ dismiss_key を共有し、生成・再評価を pair
                // 単位で扱うため、片側が closed なら pair 全体を処理済みとみなす)。
                if is_annotation_previously_closed(
                    conn,
                    project_id,
                    "consistency_anchor",
                    &[&dismiss_key, &legacy_dismiss_key],
                ) || has_open_annotation_with_key(
                    conn,
                    project_id,
                    "consistency_anchor",
                    &[&dismiss_key, &legacy_dismiss_key],
                ) {
                    continue;
                }

                let a_hit = find_text_position(scene_text, a_text, a_ctx, is_ja);
                let (a_start, a_end, a_orphaned) = match &a_hit {
                    Some(h) => (h.start as i64, h.end as i64, false),
                    None => (0i64, 0i64, true),
                };
                let a_snapshot = a_hit.as_ref().map_or(a_text, |h| h.surface.as_str());
                let b_hit = find_text_position(scene_text, b_text, b_ctx, is_ja);
                let (b_start, b_end, b_orphaned) = match &b_hit {
                    Some(h) => (h.start as i64, h.end as i64, false),
                    None => (0i64, 0i64, true),
                };
                let b_snapshot = b_hit.as_ref().map_or(b_text, |h| h.surface.as_str());

                let ann_a_id = Uuid::new_v4().to_string();
                let ann_b_id = Uuid::new_v4().to_string();
                let relation_id = Uuid::new_v4().to_string();

                let meta_a = serde_json::json!({
                    "confidence": confidence,
                    "llm_reason": reason,
                    "found_text": a_text,
                    "found_context": a_ctx,
                    "dismiss_key": dismiss_key,
                    "orphaned": a_orphaned,
                    "detected_by_model": detected_model,
                });
                let meta_b = serde_json::json!({
                    "confidence": confidence,
                    "llm_reason": reason,
                    "found_text": b_text,
                    "found_context": b_ctx,
                    "dismiss_key": dismiss_key,
                    "orphaned": b_orphaned,
                    "detected_by_model": detected_model,
                });

                conn.execute(
                    "INSERT INTO post_effect_annotations
                        (id, project_id, run_id, anchor_type, scene_id,
                         range_start, range_end, text_snapshot,
                         category, severity, content, author_role,
                         status, metadata, created_at, updated_at)
                     VALUES (?, ?, ?, 'scene_range', ?,
                             ?, ?, ?,
                             'consistency_anchor', ?, ?, 'ai',
                             'open', ?, datetime('now'), datetime('now'))",
                    params![
                        ann_a_id,
                        project_id,
                        run_id,
                        scene_id,
                        a_start,
                        a_end,
                        a_snapshot,
                        severity,
                        reason,
                        meta_a.to_string(),
                    ],
                )?;
                conn.execute(
                    "INSERT INTO post_effect_annotations
                        (id, project_id, run_id, anchor_type, scene_id,
                         range_start, range_end, text_snapshot,
                         category, severity, content, author_role,
                         status, metadata, created_at, updated_at)
                     VALUES (?, ?, ?, 'scene_range', ?,
                             ?, ?, ?,
                             'consistency_anchor', ?, ?, 'ai',
                             'open', ?, datetime('now'), datetime('now'))",
                    params![
                        ann_b_id,
                        project_id,
                        run_id,
                        scene_id,
                        b_start,
                        b_end,
                        b_snapshot,
                        severity,
                        reason,
                        meta_b.to_string(),
                    ],
                )?;
                conn.execute(
                    "INSERT INTO post_effect_annotation_relations
                        (id, project_id, run_id,
                         annotation_a_id, annotation_b_id,
                         relation_type, direction, description, status, metadata, created_at)
                     VALUES (?, ?, ?, ?, ?, 'contradiction', 'bidirectional', ?, 'open', '{}', datetime('now'))",
                    params![relation_id, project_id, run_id, ann_a_id, ann_b_id, reason],
                )?;

                emit_event(
                    runtime,
                    "post_effect:partial",
                    PartialEvent {
                        run_id,
                        annotation_id: ann_a_id.clone(),
                    },
                );
                count += 1;
            }

            // 旧仕様の「前回 open を run_completed で dismissed」UPDATE はここに
            // あったが廃止した (consistency 側と同じ理由)。

            Ok(count)
        })
    })?;

    Ok(count)
}

async fn run_intra_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    scene_id: String,
    scene_text: String,
    system_prompt: String,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    run_effect_task(runtime, run_id, |runtime, run_id| async move {
        process_intra_scene(
            &runtime,
            &ai,
            &run_id,
            &project_id,
            &scene_id,
            &scene_text,
            &system_prompt,
            |p, s| {
                emit_event(
                    &runtime,
                    "post_effect:progress",
                    ProgressEvent {
                        run_id: &run_id,
                        stage: s,
                        progress: p,
                        message: None,
                    },
                );
            },
        )
        .await
    })
    .await;
}

// ---------------------------------------------------------------------------
// typo_detection run
// ---------------------------------------------------------------------------

/// typo_detection チェックを 1 シーン分実行し、挿入したアノテーション数を返す。
#[allow(clippy::too_many_arguments)]
async fn process_typo_scene<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    on_stage: impl Fn(f32, &str) + Send,
) -> Result<usize, anyhow::Error>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    let candidates = call_and_parse_typo_scene(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        scene_text,
        system_prompt,
        &on_stage,
    )
    .await?;
    save_typo_scene(
        runtime, run_id, project_id, scene_id, scene_text, candidates, on_stage,
    )
}

#[allow(clippy::too_many_arguments)]
async fn call_and_parse_typo_scene(
    runtime: &impl PostEffectRuntime,
    ai: &impl PostEffectAiClient,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<AnnotationCandidates> {
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        scene_chars = scene_text.chars().count(),
        "[post_effect] typo: calling AI"
    );
    let ai_start = std::time::Instant::now();
    let no_override = RoleProviderOverride::default();
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override: None,
            role_override: &no_override,
            system_prompt,
            codex_content: None,
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            elapsed_ms = ai_start.elapsed().as_millis(),
            error = %e,
            "[post_effect] typo: AI call failed"
        );
        anyhow::anyhow!("AI 呼び出し失敗: {e}")
    })?;
    let detected_model = ai_output.detected_model;
    let raw_response = ai_output.raw_response;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        elapsed_ms = ai_start.elapsed().as_millis(),
        raw_bytes = raw_response.len(),
        "[post_effect] typo: AI response received"
    );

    on_stage(0.5, "parsing");
    let json_str = extract_json(&raw_response);
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(2000).collect::<String>(),
            extracted_preview = %&json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] typo: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;

    let issues = extract_array_field(&parsed, "issues").map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(200).collect::<String>(),
            extracted_preview = %&json_str.chars().take(200).collect::<String>(),
            error = %e,
            "[post_effect] typo: JSON structure INVALID"
        );
        anyhow::anyhow!("LLM 出力の構造が不正: {e}")
    })?;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        issues_count = issues.len(),
        "[post_effect] typo: parsed issues"
    );

    Ok(typo_candidates(detected_model, issues))
}

fn typo_candidates(detected_model: String, issues: Vec<Value>) -> AnnotationCandidates {
    // dedupe: 同じ scene 内で同じ (found_text + suggestion) を 1 件にまとめる
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let deduped = issues
        .into_iter()
        .filter(|p| {
            let ft = strong_normalize(p["found_text"].as_str().unwrap_or(""));
            let sg = strong_normalize(p["suggestion"].as_str().unwrap_or(""));
            if ft.is_empty() {
                return false;
            }
            seen.insert(format!("{ft}|{sg}"))
        })
        .collect();

    AnnotationCandidates {
        detected_model,
        deduped,
    }
}

fn save_typo_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    candidates: AnnotationCandidates,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    let AnnotationCandidates {
        detected_model,
        deduped,
    } = candidates;

    on_stage(0.7, "saving");
    let count: usize = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut count = 0usize;
            let is_ja = conn_project_is_japanese(conn, project_id);

            for issue in &deduped {
                let found_text = issue["found_text"].as_str().unwrap_or("");
                let found_context = issue["found_context"].as_str().unwrap_or("");
                let suggestion = issue["suggestion"].as_str().unwrap_or("");
                let raw_category = issue["category"].as_str().unwrap_or("other");
                let category_label = match raw_category {
                    // Japanese categories + shared + English (spelling/grammar/
                    // punctuation) — en projects emit the English set, ja the
                    // Japanese set; both are accepted (FE TypoCategory union).
                    "okurigana" | "missing-particle" | "homophone" | "missing-char"
                    | "spelling" | "grammar" | "punctuation" | "other" => raw_category,
                    _ => "other",
                };
                let confidence = issue["confidence"].as_str().unwrap_or("medium");
                let reason = issue["reason"].as_str().unwrap_or("");
                // typo は致命傷ではないので consistency より一段弱め
                let severity = match confidence {
                    "high" => "warning",
                    _ => "suggestion",
                };

                let dismiss_key = dismiss_key_typo(scene_id, found_text, suggestion);
                // 過去に dismissed / resolved されている場合は新規 annotation を
                // 作らない (ユーザー判断を尊重 + done セクションが重複しない)
                if is_annotation_previously_closed(conn, project_id, "typo_anchor", &[&dismiss_key])
                    || has_open_annotation_with_key(
                        conn,
                        project_id,
                        "typo_anchor",
                        &[&dismiss_key],
                    )
                {
                    continue;
                }

                let hit = find_text_position(scene_text, found_text, found_context, is_ja);
                let (range_start, range_end, orphaned) = match &hit {
                    Some(h) => (h.start as i64, h.end as i64, false),
                    None => (0i64, 0i64, true),
                };
                let text_snapshot = hit.as_ref().map_or(found_text, |h| h.surface.as_str());

                let new_id = Uuid::new_v4().to_string();
                let content = if suggestion.is_empty() {
                    format!("「{found_text}」: {reason}")
                } else {
                    format!("「{found_text}」→「{suggestion}」: {reason}")
                };
                // dismiss_key は top-level に置く (
                // `is_annotation_previously_closed` が $.dismiss_key を優先参照
                // するため)。typo_ref 内にも残すのは旧 DB との後方互換のため。
                let metadata = serde_json::json!({
                    "dismiss_key": dismiss_key,
                    "typo_ref": {
                        "category": category_label,
                        "found_text": found_text,
                        "found_context": found_context,
                        "suggestion": suggestion,
                        "confidence": confidence,
                        "llm_reason": reason,
                        "dismiss_key": dismiss_key,
                        "detected_by_model": detected_model,
                    },
                    "orphaned": orphaned,
                });

                conn.execute(
                    "INSERT INTO post_effect_annotations
                        (id, project_id, run_id, anchor_type, scene_id,
                         range_start, range_end, text_snapshot,
                         category, severity, content, author_role,
                         status, metadata, created_at, updated_at)
                     VALUES (?, ?, ?, 'scene_range', ?,
                             ?, ?, ?,
                             'typo_anchor', ?, ?, 'ai',
                             'open', ?, datetime('now'), datetime('now'))",
                    params![
                        new_id,
                        project_id,
                        run_id,
                        scene_id,
                        range_start,
                        range_end,
                        text_snapshot,
                        severity,
                        content,
                        metadata.to_string(),
                    ],
                )?;

                emit_event(
                    runtime,
                    "post_effect:partial",
                    PartialEvent {
                        run_id,
                        annotation_id: new_id,
                    },
                );
                count += 1;
            }

            Ok(count)
        })
    })?;

    Ok(count)
}

async fn run_typo_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    scene_id: String,
    scene_text: String,
    system_prompt: String,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    run_effect_task(runtime, run_id, |runtime, run_id| async move {
        process_typo_scene(
            &runtime,
            &ai,
            &run_id,
            &project_id,
            &scene_id,
            &scene_text,
            &system_prompt,
            |p, s| {
                emit_event(
                    &runtime,
                    "post_effect:progress",
                    ProgressEvent {
                        run_id: &run_id,
                        stage: s,
                        progress: p,
                        message: None,
                    },
                );
            },
        )
        .await
    })
    .await;
}

// ---------------------------------------------------------------------------
// review run (編集者視点の診断レポート)
// ---------------------------------------------------------------------------

/// review チェックを 1 シーン分実行し、挿入したアノテーション数を返す。
/// Codex 不使用・scene 本文のみ (typo と同形)。
#[allow(clippy::too_many_arguments)]
async fn process_review_scene<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str) + Send,
) -> Result<usize, anyhow::Error>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    let candidates = call_and_parse_review_scene(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        scene_text,
        system_prompt,
        model_override,
        prov,
        &on_stage,
    )
    .await?;
    save_review_scene(
        runtime, run_id, project_id, scene_id, scene_text, candidates, on_stage,
    )
}

#[allow(clippy::too_many_arguments)]
async fn call_and_parse_review_scene(
    runtime: &impl PostEffectRuntime,
    ai: &impl PostEffectAiClient,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<AnnotationCandidates> {
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        scene_chars = scene_text.chars().count(),
        "[post_effect] review: calling AI"
    );
    let ai_start = std::time::Instant::now();
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override,
            role_override: prov,
            system_prompt,
            codex_content: None,
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            elapsed_ms = ai_start.elapsed().as_millis(),
            error = %e,
            "[post_effect] review: AI call failed"
        );
        anyhow::anyhow!("AI 呼び出し失敗: {e}")
    })?;
    let detected_model = ai_output.detected_model;
    let raw_response = ai_output.raw_response;

    on_stage(0.5, "parsing");
    let json_str = extract_json(&raw_response);
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(2000).collect::<String>(),
            extracted_preview = %&json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] review: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;

    let findings = extract_array_field(&parsed, "findings").map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            extracted_preview = %&json_str.chars().take(200).collect::<String>(),
            error = %e,
            "[post_effect] review: JSON structure INVALID"
        );
        anyhow::anyhow!("LLM 出力の構造が不正: {e}")
    })?;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        findings_count = findings.len(),
        "[post_effect] review: parsed findings"
    );

    Ok(finding_candidates(detected_model, findings))
}

fn finding_candidates(detected_model: String, findings: Vec<Value>) -> AnnotationCandidates {
    // dedupe: 同じ scene 内で同じ (title + found_text) を 1 件にまとめる
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let deduped = findings
        .into_iter()
        .filter(|f| {
            let title = strong_normalize(f["title"].as_str().unwrap_or(""));
            let ft = strong_normalize(f["found_text"].as_str().unwrap_or(""));
            if title.is_empty() && ft.is_empty() {
                return false;
            }
            seen.insert(format!("{title}|{ft}"))
        })
        .collect();

    AnnotationCandidates {
        detected_model,
        deduped,
    }
}

fn save_review_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    candidates: AnnotationCandidates,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    let AnnotationCandidates {
        detected_model,
        deduped,
    } = candidates;
    on_stage(0.7, "saving");
    let count: usize = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut count = 0usize;
            let is_ja = conn_project_is_japanese(conn, project_id);

            for finding in &deduped {
                let title = finding["title"].as_str().unwrap_or("");
                let reason = finding["reason"].as_str().unwrap_or("");
                let found_text = finding["found_text"].as_str().unwrap_or("");
                let found_context = finding["found_context"].as_str().unwrap_or("");
                let severity = match finding["severity"].as_str().unwrap_or("suggestion") {
                    "error" => "error",
                    "warning" => "warning",
                    "info" => "info",
                    _ => "suggestion",
                };

                let dismiss_key = dismiss_key_review(scene_id, title, found_text);
                if is_annotation_previously_closed(conn, project_id, "review", &[&dismiss_key])
                    || has_open_annotation_with_key(conn, project_id, "review", &[&dismiss_key])
                {
                    continue;
                }

                // found_text が空なら scene 全体所見 (位置特定なし = orphaned)
                let hit = if found_text.is_empty() {
                    None
                } else {
                    find_text_position(scene_text, found_text, found_context, is_ja)
                };
                let (range_start, range_end, orphaned) = match &hit {
                    Some(h) => (h.start as i64, h.end as i64, false),
                    None => (0i64, 0i64, true),
                };
                let text_snapshot: Option<&str> = if found_text.is_empty() {
                    None
                } else {
                    Some(hit.as_ref().map_or(found_text, |h| h.surface.as_str()))
                };

                let new_id = Uuid::new_v4().to_string();
                let content = if title.is_empty() { reason } else { title };
                let metadata = serde_json::json!({
                    "dismiss_key": dismiss_key,
                    "llm_reason": reason,
                    "found_text": found_text,
                    "found_context": found_context,
                    "detected_by_model": detected_model,
                    "orphaned": orphaned,
                });

                conn.execute(
                    "INSERT INTO post_effect_annotations
                        (id, project_id, run_id, anchor_type, scene_id,
                         range_start, range_end, text_snapshot,
                         category, severity, content, author_role,
                         status, metadata, created_at, updated_at)
                     VALUES (?, ?, ?, 'scene_range', ?,
                             ?, ?, ?,
                             'review', ?, ?, 'ai',
                             'open', ?, datetime('now'), datetime('now'))",
                    params![
                        new_id,
                        project_id,
                        run_id,
                        scene_id,
                        range_start,
                        range_end,
                        text_snapshot,
                        severity,
                        content,
                        metadata.to_string(),
                    ],
                )?;

                emit_event(
                    runtime,
                    "post_effect:partial",
                    PartialEvent {
                        run_id,
                        annotation_id: new_id,
                    },
                );
                count += 1;
            }

            Ok(count)
        })
    })?;

    Ok(count)
}

/// intent_drift チェックを 1 シーン分実行し、挿入したアノテーション数を返す。
#[allow(clippy::too_many_arguments)]
async fn process_intent_drift_scene<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str) + Send,
) -> Result<usize, anyhow::Error>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        scene_chars = scene_text.chars().count(),
        "[post_effect] intent_drift: calling AI"
    );
    let ai_start = std::time::Instant::now();
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override,
            role_override: prov,
            system_prompt,
            codex_content: None,
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            elapsed_ms = ai_start.elapsed().as_millis(),
            error = %e,
            "[post_effect] intent_drift: AI call failed"
        );
        anyhow::anyhow!("AI 呼び出し失敗: {e}")
    })?;
    let detected_model = ai_output.detected_model;
    let raw_response = ai_output.raw_response;

    on_stage(0.5, "parsing");
    let json_str = extract_json(&raw_response);
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(2000).collect::<String>(),
            extracted_preview = %&json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] intent_drift: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;

    let findings = extract_array_field(&parsed, "findings").map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            extracted_preview = %&json_str.chars().take(200).collect::<String>(),
            error = %e,
            "[post_effect] intent_drift: JSON structure INVALID"
        );
        anyhow::anyhow!("LLM 出力の構造が不正: {e}")
    })?;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        findings_count = findings.len(),
        "[post_effect] intent_drift: parsed findings"
    );
    save_intent_drift_scene(
        runtime,
        run_id,
        project_id,
        scene_id,
        scene_text,
        &detected_model,
        &findings,
        on_stage,
    )
}

#[allow(clippy::too_many_arguments)]
fn save_intent_drift_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    detected_model: &str,
    findings: &[Value],
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let deduped: Vec<&Value> = findings
        .iter()
        .filter(|f| {
            let title = strong_normalize(f["title"].as_str().unwrap_or(""));
            let ft = strong_normalize(f["found_text"].as_str().unwrap_or(""));
            if title.is_empty() && ft.is_empty() {
                return false;
            }
            seen.insert(format!("{title}|{ft}"))
        })
        .collect();

    on_stage(0.7, "saving");
    let count: usize = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut count = 0usize;
            let is_ja = conn_project_is_japanese(conn, project_id);

            for finding in &deduped {
                let title = finding["title"].as_str().unwrap_or("");
                let note = finding["note"].as_str().unwrap_or("");
                let relation = finding["relation"].as_str().unwrap_or("ambiguous");
                let found_text = finding["found_text"].as_str().unwrap_or("");
                let found_context = finding["found_context"].as_str().unwrap_or("");

                let dismiss_key = dismiss_key_intent_drift(scene_id, title, found_text);
                if is_annotation_previously_closed(
                    conn,
                    project_id,
                    "intent_anchor",
                    &[&dismiss_key],
                ) || has_open_annotation_with_key(
                    conn,
                    project_id,
                    "intent_anchor",
                    &[&dismiss_key],
                ) {
                    continue;
                }

                let hit = if found_text.is_empty() {
                    None
                } else {
                    find_text_position(scene_text, found_text, found_context, is_ja)
                };
                let (range_start, range_end, orphaned) = match &hit {
                    Some(h) => (h.start as i64, h.end as i64, false),
                    None => (0i64, 0i64, true),
                };
                let text_snapshot: Option<&str> = if found_text.is_empty() {
                    None
                } else {
                    Some(hit.as_ref().map_or(found_text, |h| h.surface.as_str()))
                };

                let new_id = Uuid::new_v4().to_string();
                let content = if title.is_empty() { note } else { title };
                let metadata = serde_json::json!({
                    "dismiss_key": dismiss_key,
                    "llm_reason": note,
                    "relation": relation,
                    "found_text": found_text,
                    "found_context": found_context,
                    "detected_by_model": detected_model,
                    "orphaned": orphaned,
                });

                conn.execute(
                    "INSERT INTO post_effect_annotations
                        (id, project_id, run_id, anchor_type, scene_id,
                         range_start, range_end, text_snapshot,
                         category, severity, content, author_role,
                         status, metadata, created_at, updated_at)
                     VALUES (?, ?, ?, 'scene_range', ?,
                             ?, ?, ?,
                             'intent_anchor', 'info', ?, 'ai',
                             'open', ?, datetime('now'), datetime('now'))",
                    params![
                        new_id,
                        project_id,
                        run_id,
                        scene_id,
                        range_start,
                        range_end,
                        text_snapshot,
                        content,
                        metadata.to_string(),
                    ],
                )?;

                emit_event(
                    runtime,
                    "post_effect:partial",
                    PartialEvent {
                        run_id,
                        annotation_id: new_id,
                    },
                );
                count += 1;
            }

            Ok(count)
        })
    })?;

    Ok(count)
}

#[allow(clippy::too_many_arguments)]
async fn run_intent_drift_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    scene_id: String,
    scene_text: String,
    system_prompt: String,
    model_override: Option<String>,
    prov: RoleProviderOverride,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    run_effect_task(runtime, run_id, |runtime, run_id| async move {
        process_intent_drift_scene(
            &runtime,
            &ai,
            &run_id,
            &project_id,
            &scene_id,
            &scene_text,
            &system_prompt,
            model_override.as_deref(),
            &prov,
            |p, s| {
                emit_event(
                    &runtime,
                    "post_effect:progress",
                    ProgressEvent {
                        run_id: &run_id,
                        stage: s,
                        progress: p,
                        message: None,
                    },
                );
            },
        )
        .await
    })
    .await;
}

/// timeline_consistency チェックを 1 シーン分実行し、保存候補を返す。
///
/// クロスシーンの整合性は run_multi_task のシーン fan-out で扱う。物語内時系列の
/// 順序付き要約 (title / story_time_label / 概要) は TS 側で system_prompt に注入済で、
/// このシーン本文がその確立済タイムラインと矛盾する箇所だけを findings として返させる。
/// 1 シーン分の処理形は process_intent_drift_scene と同型 (scene_text + system_prompt)。
#[allow(clippy::too_many_arguments)]
async fn call_and_parse_timeline_scene(
    runtime: &impl PostEffectRuntime,
    ai: &impl PostEffectAiClient,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<AnnotationCandidates> {
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        scene_chars = scene_text.chars().count(),
        "[post_effect] timeline_consistency: calling AI"
    );
    let ai_start = std::time::Instant::now();
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override,
            role_override: prov,
            system_prompt,
            codex_content: None,
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            elapsed_ms = ai_start.elapsed().as_millis(),
            error = %e,
            "[post_effect] timeline_consistency: AI call failed"
        );
        anyhow::anyhow!("AI 呼び出し失敗: {e}")
    })?;
    let detected_model = ai_output.detected_model;
    let raw_response = ai_output.raw_response;

    on_stage(0.5, "parsing");
    let json_str = extract_json(&raw_response);
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(2000).collect::<String>(),
            extracted_preview = %&json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] timeline_consistency: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;

    let findings = extract_array_field(&parsed, "findings").map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            extracted_preview = %&json_str.chars().take(200).collect::<String>(),
            error = %e,
            "[post_effect] timeline_consistency: JSON structure INVALID"
        );
        anyhow::anyhow!("LLM 出力の構造が不正: {e}")
    })?;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        findings_count = findings.len(),
        "[post_effect] timeline_consistency: parsed findings"
    );

    Ok(finding_candidates(detected_model, findings))
}

fn save_timeline_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    candidates: AnnotationCandidates,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    let AnnotationCandidates {
        detected_model,
        deduped,
    } = candidates;

    on_stage(0.7, "saving");
    let count: usize = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut count = 0usize;
            let is_ja = conn_project_is_japanese(conn, project_id);

            for finding in &deduped {
                let title = finding["title"].as_str().unwrap_or("");
                let note = finding["note"].as_str().unwrap_or("");
                let relation = finding["relation"].as_str().unwrap_or("ambiguous");
                let found_text = finding["found_text"].as_str().unwrap_or("");
                let found_context = finding["found_context"].as_str().unwrap_or("");

                let dismiss_key = dismiss_key_timeline(scene_id, title, found_text);
                if is_annotation_previously_closed(
                    conn,
                    project_id,
                    "timeline_anchor",
                    &[&dismiss_key],
                ) || has_open_annotation_with_key(
                    conn,
                    project_id,
                    "timeline_anchor",
                    &[&dismiss_key],
                ) {
                    continue;
                }

                let hit = if found_text.is_empty() {
                    None
                } else {
                    find_text_position(scene_text, found_text, found_context, is_ja)
                };
                let (range_start, range_end, orphaned) = match &hit {
                    Some(h) => (h.start as i64, h.end as i64, false),
                    None => (0i64, 0i64, true),
                };
                let text_snapshot: Option<&str> = if found_text.is_empty() {
                    None
                } else {
                    Some(hit.as_ref().map_or(found_text, |h| h.surface.as_str()))
                };

                let new_id = Uuid::new_v4().to_string();
                let content = if title.is_empty() { note } else { title };
                let mut metadata = serde_json::json!({
                    "dismiss_key": dismiss_key,
                    "llm_reason": note,
                    "relation": relation,
                    "found_text": found_text,
                    "found_context": found_context,
                    "detected_by_model": detected_model,
                    "orphaned": orphaned,
                });
                // causality finding のみ、LLM が返した「因」シーン id を構造化保存する
                // (因果地図用)。LLM は実在しない id を返しうるが、描画側
                // (buildCausalityDag) が実在シーンに解決できないものを捨てるため
                // Rust 側では検証しない。
                if relation == "causality" {
                    let cause_scene_id = finding["cause_scene_id"].as_str().unwrap_or("");
                    if !cause_scene_id.is_empty() {
                        metadata["cause_scene_id"] =
                            serde_json::Value::String(cause_scene_id.to_string());
                    }
                }

                conn.execute(
                    "INSERT INTO post_effect_annotations
                        (id, project_id, run_id, anchor_type, scene_id,
                         range_start, range_end, text_snapshot,
                         category, severity, content, author_role,
                         status, metadata, created_at, updated_at)
                     VALUES (?, ?, ?, 'scene_range', ?,
                             ?, ?, ?,
                             'timeline_anchor', 'info', ?, 'ai',
                             'open', ?, datetime('now'), datetime('now'))",
                    params![
                        new_id,
                        project_id,
                        run_id,
                        scene_id,
                        range_start,
                        range_end,
                        text_snapshot,
                        content,
                        metadata.to_string(),
                    ],
                )?;

                emit_event(
                    runtime,
                    "post_effect:partial",
                    PartialEvent {
                        run_id,
                        annotation_id: new_id,
                    },
                );
                count += 1;
            }

            Ok(count)
        })
    })?;

    Ok(count)
}

// ---------------------------------------------------------------------------
// impact_review run (変更された Codex 設定 → 本文の矛盾レビュー)
// ---------------------------------------------------------------------------

/// `contradiction_score` (0.0–1.0) から severity を導く。
/// consistency は confidence ベースだが impact_review は score を直接持つため
/// それを使う: >=0.7 → "warning", >=0.4 → "suggestion", それ以外 → "info"。
fn severity_from_contradiction_score(score: f64) -> &'static str {
    if score >= 0.7 {
        "warning"
    } else if score >= 0.4 {
        "suggestion"
    } else {
        "info"
    }
}

/// impact_review チェックを 1 シーン分実行し、挿入した annotation 数を返す。
/// `codex_payload_json` は 1 件の Codex 変更差分 (baseline→現在) を表す JSON
/// オブジェクト (change_id / entry_id / entry_name / entry_type / change_summary
/// / changes[])。consistency と同様に Codex ブロックとして call_post_effect_api に
/// `Some(..)` で渡す (cache_control 境界に乗る)。
#[allow(clippy::too_many_arguments)]
async fn process_impact_review_scene<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    codex_payload_json: &str,
    scene_text: &str,
    system_prompt: &str,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str) + Send,
) -> Result<usize, anyhow::Error>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    let candidates = call_and_parse_impact_review_scene(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        codex_payload_json,
        scene_text,
        system_prompt,
        model_override,
        prov,
        &on_stage,
    )
    .await?;
    save_impact_review_scene(
        runtime, run_id, project_id, scene_id, scene_text, candidates, on_stage,
    )
}

struct ImpactReviewCandidates {
    detected_model: String,
    deduped: Vec<Value>,
    diff: Value,
}

#[allow(clippy::too_many_arguments)]
async fn call_and_parse_impact_review_scene(
    runtime: &impl PostEffectRuntime,
    ai: &impl PostEffectAiClient,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    codex_payload_json: &str,
    scene_text: &str,
    system_prompt: &str,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<ImpactReviewCandidates> {
    // 差分ペイロードを寛容にデシリアライズ (欠落キーで hard-fail しない)。
    let diff: Value = serde_json::from_str(codex_payload_json).unwrap_or(Value::Null);
    let change_id = diff["change_id"].as_str().unwrap_or("");
    let entry_id = diff["entry_id"].as_str().unwrap_or("");

    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        change_id = change_id,
        entry_id = entry_id,
        codex_bytes = codex_payload_json.len(),
        scene_chars = scene_text.chars().count(),
        "[post_effect] impact_review: calling AI"
    );
    let ai_start = std::time::Instant::now();
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override,
            role_override: prov,
            system_prompt,
            codex_content: Some(codex_payload_json),
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            elapsed_ms = ai_start.elapsed().as_millis(),
            error = %e,
            "[post_effect] impact_review: AI call failed"
        );
        anyhow::anyhow!("AI 呼び出し失敗: {e}")
    })?;
    let detected_model = ai_output.detected_model;
    let raw_response = ai_output.raw_response;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        elapsed_ms = ai_start.elapsed().as_millis(),
        raw_bytes = raw_response.len(),
        "[post_effect] impact_review: AI response received"
    );

    on_stage(0.5, "parsing");
    let json_str = extract_json(&raw_response);
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            raw_preview = %&raw_response.chars().take(2000).collect::<String>(),
            extracted_preview = %&json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] impact_review: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;

    let judgments = extract_array_field(&parsed, "judgments").map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            extracted_preview = %&json_str.chars().take(200).collect::<String>(),
            error = %e,
            "[post_effect] impact_review: JSON structure INVALID"
        );
        anyhow::anyhow!("LLM 出力の構造が不正: {e}")
    })?;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        judgments_count = judgments.len(),
        "[post_effect] impact_review: parsed judgments"
    );

    Ok(impact_candidates(diff, detected_model, judgments))
}

fn impact_candidates(
    diff: Value,
    detected_model: String,
    judgments: Vec<Value>,
) -> ImpactReviewCandidates {
    let change_id = diff["change_id"].as_str().unwrap_or("");
    // dedup: (change_id + strong_normalize(found_text))。空 found_text は除外。
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let deduped = judgments
        .into_iter()
        .filter(|j| {
            let ft = strong_normalize(j["found_text"].as_str().unwrap_or(""));
            if ft.is_empty() {
                return false;
            }
            seen.insert(format!("{}|{}", strong_normalize(change_id), ft))
        })
        .collect();

    ImpactReviewCandidates {
        detected_model,
        deduped,
        diff,
    }
}

fn save_impact_review_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    candidates: ImpactReviewCandidates,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    let ImpactReviewCandidates {
        detected_model,
        deduped,
        diff,
    } = candidates;
    let change_id = diff["change_id"].as_str().unwrap_or("");
    let entry_id = diff["entry_id"].as_str().unwrap_or("");
    let entry_name = diff["entry_name"].as_str().unwrap_or("");
    let change_summary = diff["change_summary"].as_str().unwrap_or("");

    on_stage(0.7, "saving");
    let count: usize = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut count = 0usize;
            let is_ja = conn_project_is_japanese(conn, project_id);

            for judgment in &deduped {
                let found_text = judgment["found_text"].as_str().unwrap_or("");
                let found_context = judgment["found_context"].as_str().unwrap_or("");
                let confidence = judgment["confidence"].as_str().unwrap_or("medium");
                let reason = judgment["reason"].as_str().unwrap_or("");
                let contradiction_score = judgment["contradiction_score"].as_f64().unwrap_or(0.0);

                let dismiss_key = dismiss_key_impact_review(scene_id, change_id, found_text);
                // brand-new カテゴリのため legacy 後方互換 key は不要 (single key path)。
                if is_annotation_previously_closed(
                    conn,
                    project_id,
                    "impact_review_anchor",
                    &[&dismiss_key],
                ) || has_open_annotation_with_key(
                    conn,
                    project_id,
                    "impact_review_anchor",
                    &[&dismiss_key],
                ) {
                    continue;
                }

                let hit = find_text_position(scene_text, found_text, found_context, is_ja);
                let (range_start, range_end, orphaned) = match &hit {
                    Some(h) => (h.start as i64, h.end as i64, false),
                    None => (0i64, 0i64, true),
                };
                let text_snapshot = hit.as_ref().map_or(found_text, |h| h.surface.as_str());

                let severity = severity_from_contradiction_score(contradiction_score);
                let content = reason;

                let metadata = serde_json::json!({
                    "impact_ref": {
                        "entry_id": entry_id,
                        "entry_name": entry_name,
                        "change_id": change_id,
                        "change_summary": change_summary,
                        "contradiction_score": contradiction_score,
                        "llm_reason": reason,
                        "confidence": confidence,
                        "found_text": found_text,
                        "found_context": found_context,
                        "dismiss_key": dismiss_key,
                        "detected_by_model": detected_model,
                    },
                    "orphaned": orphaned,
                });

                let new_id = Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO post_effect_annotations
                        (id, project_id, run_id, anchor_type, scene_id,
                         range_start, range_end, text_snapshot,
                         category, severity, content, author_role,
                         status, metadata, created_at, updated_at)
                     VALUES (?, ?, ?, 'scene_range', ?,
                             ?, ?, ?,
                             'impact_review_anchor', ?, ?, 'ai',
                             'open', ?, datetime('now'), datetime('now'))",
                    params![
                        new_id,
                        project_id,
                        run_id,
                        scene_id,
                        range_start,
                        range_end,
                        text_snapshot,
                        severity,
                        content,
                        metadata.to_string(),
                    ],
                )?;

                emit_event(
                    runtime,
                    "post_effect:partial",
                    PartialEvent {
                        run_id,
                        annotation_id: new_id,
                    },
                );
                count += 1;
            }

            Ok(count)
        })
    })?;

    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        saved_count = count,
        "[post_effect] impact_review: scene DONE"
    );

    Ok(count)
}

#[allow(clippy::too_many_arguments)]
async fn run_impact_review_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    scene_id: String,
    codex_payload_json: String,
    scene_text: String,
    system_prompt: String,
    model_override: Option<String>,
    prov: RoleProviderOverride,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    run_effect_task(runtime, run_id, |runtime, run_id| async move {
        process_impact_review_scene(
            &runtime,
            &ai,
            &run_id,
            &project_id,
            &scene_id,
            &codex_payload_json,
            &scene_text,
            &system_prompt,
            model_override.as_deref(),
            &prov,
            |p, s| {
                emit_event(
                    &runtime,
                    "post_effect:progress",
                    ProgressEvent {
                        run_id: &run_id,
                        stage: s,
                        progress: p,
                        message: None,
                    },
                );
            },
        )
        .await
    })
    .await;
}

#[allow(clippy::too_many_arguments)]
async fn run_review_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    scene_id: String,
    scene_text: String,
    system_prompt: String,
    model_override: Option<String>,
    prov: RoleProviderOverride,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    run_effect_task(runtime, run_id, |runtime, run_id| async move {
        process_review_scene(
            &runtime,
            &ai,
            &run_id,
            &project_id,
            &scene_id,
            &scene_text,
            &system_prompt,
            model_override.as_deref(),
            &prov,
            |p, s| {
                emit_event(
                    &runtime,
                    "post_effect:progress",
                    ProgressEvent {
                        run_id: &run_id,
                        stage: s,
                        progress: p,
                        message: None,
                    },
                );
            },
        )
        .await
    })
    .await;
}

// ---------------------------------------------------------------------------
// pseudo_comment run (読者ペルソナによる本文横コメント)
// ---------------------------------------------------------------------------

/// pseudo_comment チェックを 1 シーン分実行し、挿入したコメント数を返す。
/// Codex 不使用・scene 本文のみ。persona は annotation.persona に格納する。
#[allow(clippy::too_many_arguments)]
async fn process_pseudo_comment_scene<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    persona: Option<&str>,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str) + Send,
) -> Result<usize, anyhow::Error>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        persona = persona.unwrap_or(""),
        "[post_effect] pseudo_comment: calling AI"
    );
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override,
            role_override: prov,
            system_prompt,
            codex_content: None,
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| anyhow::anyhow!("AI 呼び出し失敗: {e}"))?;
    let detected_model = ai_output.detected_model;
    let raw_response = ai_output.raw_response;

    on_stage(0.5, "parsing");
    let json_str = extract_json(&raw_response);
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            extracted_preview = %&json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] pseudo_comment: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;

    let comments = extract_array_field(&parsed, "comments")
        .map_err(|e| anyhow::anyhow!("LLM 出力の構造が不正: {e}"))?;
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        comments_count = comments.len(),
        "[post_effect] pseudo_comment: parsed comments"
    );
    save_pseudo_comment_scene(
        runtime,
        run_id,
        project_id,
        scene_id,
        scene_text,
        persona,
        &detected_model,
        &comments,
        on_stage,
    )
}

#[allow(clippy::too_many_arguments)]
fn save_pseudo_comment_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    persona: Option<&str>,
    detected_model: &str,
    comments: &[Value],
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    // dedupe: 同じ scene 内で同じ (found_text + content) を 1 件にまとめる
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let deduped: Vec<&Value> = comments
        .iter()
        .filter(|c| {
            let ft = strong_normalize(c["found_text"].as_str().unwrap_or(""));
            let body = strong_normalize(c["content"].as_str().unwrap_or(""));
            if body.is_empty() {
                return false;
            }
            seen.insert(format!("{ft}|{body}"))
        })
        .collect();

    on_stage(0.7, "saving");
    let count: usize = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut count = 0usize;
            let is_ja = conn_project_is_japanese(conn, project_id);

            for comment in &deduped {
                let body = comment["content"].as_str().unwrap_or("");
                let found_text = comment["found_text"].as_str().unwrap_or("");
                let found_context = comment["found_context"].as_str().unwrap_or("");

                let hit = if found_text.is_empty() {
                    None
                } else {
                    find_text_position(scene_text, found_text, found_context, is_ja)
                };
                let (range_start, range_end, orphaned) = match &hit {
                    Some(h) => (h.start as i64, h.end as i64, false),
                    None => (0i64, 0i64, true),
                };
                let text_snapshot: Option<&str> = if found_text.is_empty() {
                    None
                } else {
                    Some(hit.as_ref().map_or(found_text, |h| h.surface.as_str()))
                };

                let new_id = Uuid::new_v4().to_string();
                let metadata = serde_json::json!({
                    "persona": persona,
                    "found_text": found_text,
                    "found_context": found_context,
                    "detected_by_model": detected_model,
                    "orphaned": orphaned,
                });

                conn.execute(
                    "INSERT INTO post_effect_annotations
                        (id, project_id, run_id, anchor_type, scene_id,
                         range_start, range_end, text_snapshot,
                         category, persona, severity, content, author_role,
                         status, metadata, created_at, updated_at)
                     VALUES (?, ?, ?, 'scene_range', ?,
                             ?, ?, ?,
                             'pseudo_comment', ?, NULL, ?, 'ai',
                             'open', ?, datetime('now'), datetime('now'))",
                    params![
                        new_id,
                        project_id,
                        run_id,
                        scene_id,
                        range_start,
                        range_end,
                        text_snapshot,
                        persona,
                        body,
                        metadata.to_string(),
                    ],
                )?;

                emit_event(
                    runtime,
                    "post_effect:partial",
                    PartialEvent {
                        run_id,
                        annotation_id: new_id,
                    },
                );
                count += 1;
            }

            Ok(count)
        })
    })?;

    Ok(count)
}

#[allow(clippy::too_many_arguments)]
async fn run_pseudo_comment_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    scene_id: String,
    scene_text: String,
    system_prompt: String,
    persona: Option<String>,
    model_override: Option<String>,
    prov: RoleProviderOverride,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    run_effect_task(runtime, run_id, |runtime, run_id| async move {
        process_pseudo_comment_scene(
            &runtime,
            &ai,
            &run_id,
            &project_id,
            &scene_id,
            &scene_text,
            &system_prompt,
            persona.as_deref(),
            model_override.as_deref(),
            &prov,
            |p, s| {
                emit_event(
                    &runtime,
                    "post_effect:progress",
                    ProgressEvent {
                        run_id: &run_id,
                        stage: s,
                        progress: p,
                        message: None,
                    },
                );
            },
        )
        .await
    })
    .await;
}

/// リアルタイム読者コメントを生成された順に partial イベントへ流しつつ、
/// 通常の pseudo_comment と同じ annotation 行へ保存する。
/// `scene_text` は full scene ではなく、FE が作った近傍コンテキストを受け取るため、
/// range は renderer の本文 mark/autosave で後から確定する。
#[allow(clippy::too_many_arguments)]
async fn process_live_pseudo_comment_scene<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    persona: Option<&str>,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    on_stage: impl Fn(f32, &str) + Send,
) -> Result<usize, anyhow::Error>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    tracing::info!(
        run_id = run_id,
        persona = persona.unwrap_or(""),
        context_len = scene_text.chars().count(),
        "[post_effect] live pseudo_comment: calling AI"
    );
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override,
            role_override: prov,
            system_prompt,
            codex_content: None,
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| anyhow::anyhow!("AI 呼び出し失敗: {e}"))?;

    let detected_model = ai_output.detected_model.clone();
    on_stage(0.5, "parsing");
    let raw_response = ai_output.raw_response;
    let json_str = extract_json(&raw_response);
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            extracted_preview = %json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] live pseudo_comment: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;
    let comments = extract_array_field(&parsed, "comments")
        .map_err(|e| anyhow::anyhow!("LLM 出力の構造が不正: {e}"))?;

    save_live_pseudo_comment_scene(
        runtime,
        run_id,
        project_id,
        scene_id,
        persona,
        &detected_model,
        &comments,
        on_stage,
    )
}

#[allow(clippy::too_many_arguments)]
fn save_live_pseudo_comment_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    persona: Option<&str>,
    detected_model: &str,
    comments: &[Value],
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    // 永続 run と同じ dedupe 契約を保つ。
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let deduped: Vec<&Value> = comments
        .iter()
        .filter(|comment| {
            let found_text = strong_normalize(comment["found_text"].as_str().unwrap_or(""));
            let content = strong_normalize(comment["content"].as_str().unwrap_or(""));
            !content.is_empty() && seen.insert(format!("{found_text}|{content}"))
        })
        .collect();

    on_stage(0.7, "streaming");
    let mut count = 0usize;
    for comment in deduped {
        let content = comment["content"].as_str().unwrap_or("").trim();
        if content.is_empty() {
            continue;
        }
        let found_text = comment["found_text"].as_str().unwrap_or("").trim();
        let found_context = comment["found_context"].as_str().unwrap_or("").trim();
        let annotation_id = Uuid::new_v4().to_string();
        let metadata = serde_json::json!({
            "live": true,
            "persona": persona,
            "found_text": found_text,
            "found_context": found_context,
            "detected_by_model": detected_model,
            "orphaned": found_text.is_empty(),
        });

        runtime.with_db(|db| {
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO post_effect_annotations
                        (id, project_id, run_id, anchor_type, scene_id,
                         range_start, range_end, text_snapshot,
                         category, persona, severity, content, author_role,
                         status, metadata, created_at, updated_at)
                     VALUES (?, ?, ?, 'scene_range', ?,
                             0, 0, ?,
                             'pseudo_comment', ?, NULL, ?, 'ai',
                             'open', ?, datetime('now'), datetime('now'))",
                    params![
                        annotation_id,
                        project_id,
                        run_id,
                        scene_id,
                        (!found_text.is_empty()).then_some(found_text),
                        persona,
                        content,
                        metadata.to_string(),
                    ],
                )?;
                Ok(())
            })
        })?;
        emit_event(
            runtime,
            "post_effect:partial",
            LivePartialEvent {
                run_id,
                annotation_id,
                live_comment: LiveCommentEvent {
                    content: content.to_string(),
                    persona: persona.map(ToOwned::to_owned),
                    found_text: (!found_text.is_empty()).then(|| found_text.to_string()),
                    found_context: (!found_context.is_empty()).then(|| found_context.to_string()),
                },
            },
        );
        count += 1;
    }

    Ok(count)
}

#[allow(clippy::too_many_arguments)]
async fn run_live_pseudo_comment_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    scene_id: String,
    scene_text: String,
    system_prompt: String,
    persona: Option<String>,
    model_override: Option<String>,
    prov: RoleProviderOverride,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    run_effect_task(runtime, run_id, |runtime, run_id| async move {
        process_live_pseudo_comment_scene(
            &runtime,
            &ai,
            &run_id,
            &project_id,
            &scene_id,
            &scene_text,
            &system_prompt,
            persona.as_deref(),
            model_override.as_deref(),
            &prov,
            |progress, stage| {
                emit_event(
                    &runtime,
                    "post_effect:progress",
                    ProgressEvent {
                        run_id: &run_id,
                        stage,
                        progress,
                        message: None,
                    },
                );
            },
        )
        .await
    })
    .await;
}

// ---------------------------------------------------------------------------
// meta_structure run (プロット構造・ペーシングの俯瞰診断)
// ---------------------------------------------------------------------------

/// meta_structure を 1 シーン分実行し、挿入した lens 件数を返す。
/// annotation ではなく scene_lens_data に書き込む。
#[allow(clippy::too_many_arguments)]
async fn process_meta_structure_scene<R, A>(
    runtime: &R,
    ai: &A,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    on_stage: impl Fn(f32, &str) + Send,
) -> Result<usize, anyhow::Error>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    let lenses = call_and_parse_meta_structure_scene(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        scene_text,
        system_prompt,
        &on_stage,
    )
    .await?;
    save_meta_structure_scene(runtime, run_id, project_id, scene_id, lenses, on_stage)
}

#[allow(clippy::too_many_arguments)]
async fn call_and_parse_meta_structure_scene(
    runtime: &impl PostEffectRuntime,
    ai: &impl PostEffectAiClient,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    scene_text: &str,
    system_prompt: &str,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<Vec<Value>> {
    tracing::info!(
        run_id = run_id,
        scene_id = scene_id,
        "[post_effect] meta_structure: calling AI"
    );
    let no_override = RoleProviderOverride::default();
    let ai_output = call_post_effect_ai_audited(
        runtime,
        ai,
        run_id,
        project_id,
        scene_id,
        PostEffectAiRequest {
            model_override: None,
            role_override: &no_override,
            system_prompt,
            codex_content: None,
            scene_content: scene_text,
        },
    )
    .await
    .map_err(|e| anyhow::anyhow!("AI 呼び出し失敗: {e}"))?;
    let raw_response = ai_output.raw_response;

    on_stage(0.5, "parsing");
    let json_str = extract_json(&raw_response);
    let parsed: Value = parse_llm_json(&raw_response).map_err(|e| {
        tracing::error!(
            run_id = run_id,
            scene_id = scene_id,
            extracted_preview = %&json_str.chars().take(2000).collect::<String>(),
            error = %e,
            "[post_effect] meta_structure: JSON parse FAILED"
        );
        anyhow::anyhow!("LLM 出力のパース失敗: {e}")
    })?;

    extract_array_field(&parsed, "lenses").map_err(|e| anyhow::anyhow!("LLM 出力の構造が不正: {e}"))
}

fn save_meta_structure_scene(
    runtime: &impl PostEffectRuntime,
    run_id: &str,
    project_id: &str,
    scene_id: &str,
    lenses: Vec<Value>,
    on_stage: impl Fn(f32, &str),
) -> anyhow::Result<usize> {
    on_stage(0.7, "saving");
    let count: usize = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut count = 0usize;
            for lens in &lenses {
                // MVP は plot_structure / pacing のみ採用
                let lens_type = match lens["lens_type"].as_str().unwrap_or("") {
                    "plot_structure" => "plot_structure",
                    "pacing" => "pacing",
                    _ => continue,
                };
                let severity = match lens["severity"].as_str().unwrap_or("info") {
                    "error" => "error",
                    "warning" => "warning",
                    "suggestion" => "suggestion",
                    _ => "info",
                };
                let finding = lens["finding"].as_str().unwrap_or("");
                let metrics = lens
                    .get("metrics")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));

                let new_id = Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO scene_lens_data
                        (id, project_id, run_id, target_id, lens_type,
                         metrics, finding, severity, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))",
                    params![
                        new_id,
                        project_id,
                        run_id,
                        scene_id,
                        lens_type,
                        metrics.to_string(),
                        finding,
                        severity,
                    ],
                )?;
                count += 1;
            }
            Ok(count)
        })
    })?;

    Ok(count)
}

async fn run_meta_structure_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    scene_id: String,
    scene_text: String,
    system_prompt: String,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    run_effect_task(runtime, run_id, |runtime, run_id| async move {
        process_meta_structure_scene(
            &runtime,
            &ai,
            &run_id,
            &project_id,
            &scene_id,
            &scene_text,
            &system_prompt,
            |p, s| {
                emit_event(
                    &runtime,
                    "post_effect:progress",
                    ProgressEvent {
                        run_id: &run_id,
                        stage: s,
                        progress: p,
                        message: None,
                    },
                );
            },
        )
        .await
    })
    .await;
}

// ---------------------------------------------------------------------------
// Multi-scene run task
// ---------------------------------------------------------------------------

/// run_multi_task 終了時の着地判定。
///
/// 従来は 1 シーンの失敗で run 全体を即 fail + return していたため、
/// プロジェクト全体チェックが LLM の 1 回の出力揺れ (パース不能 JSON 等) で
/// 丸ごと失敗していた。全シーンを処理し切ったあと、失敗の集計でまとめて
/// 着地を決める。
enum MultiRunOutcome {
    /// 全シーン成功 (空シーン skip 含む) — completed + done イベント。
    Completed,
    /// 一部失敗 — 成功シーンの annotation は保存済み。run 行は failed
    /// (同一 input_hash がキャッシュに乗らない = 再実行で再試行できる) に
    /// しつつ、FE には done イベント + summary で「部分完了」を伝える。
    CompletedWithFailures(String),
    /// 実処理した全シーンが失敗 — 従来どおり fail_run + error イベント。
    Failed(String),
}

/// `attempted` = 空シーン skip を除いた実処理シーン数。
/// `failures` = (scene_id, エラーメッセージ)。
fn decide_multi_outcome(attempted: usize, failures: &[(String, String)]) -> MultiRunOutcome {
    if failures.is_empty() {
        return MultiRunOutcome::Completed;
    }
    let first_error = failures
        .first()
        .map(|(_, e)| e.as_str())
        .unwrap_or("不明なエラー");
    if failures.len() >= attempted {
        return MultiRunOutcome::Failed(format!(
            "全 {attempted} シーンの解析に失敗しました。最初のエラー: {first_error}"
        ));
    }
    let ok = attempted - failures.len();
    MultiRunOutcome::CompletedWithFailures(format!(
        "{}/{attempted} シーンの解析に失敗しました（他 {ok} シーンは完了）。最初のエラー: {first_error}",
        failures.len()
    ))
}

#[cfg(test)]
mod decide_multi_outcome_tests {
    use super::{decide_multi_outcome, MultiRunOutcome};

    fn fail(id: &str, err: &str) -> (String, String) {
        (id.to_string(), err.to_string())
    }

    #[test]
    fn all_ok_is_completed() {
        assert!(matches!(
            decide_multi_outcome(5, &[]),
            MultiRunOutcome::Completed
        ));
    }

    #[test]
    fn zero_attempted_is_completed() {
        // 全シーンが空で skip された場合も正常完了扱い
        assert!(matches!(
            decide_multi_outcome(0, &[]),
            MultiRunOutcome::Completed
        ));
    }

    #[test]
    fn some_failures_is_partial_with_counts() {
        let failures = vec![fail("s1", "パース失敗: xyz")];
        match decide_multi_outcome(15, &failures) {
            MultiRunOutcome::CompletedWithFailures(msg) => {
                assert!(msg.contains("1/15"), "got: {msg}");
                assert!(msg.contains("他 14 シーンは完了"), "got: {msg}");
                assert!(msg.contains("パース失敗: xyz"), "got: {msg}");
            }
            _ => panic!("expected CompletedWithFailures"),
        }
    }

    #[test]
    fn all_failed_is_failed() {
        let failures = vec![fail("s1", "err A"), fail("s2", "err B")];
        match decide_multi_outcome(2, &failures) {
            MultiRunOutcome::Failed(msg) => {
                assert!(msg.contains("全 2 シーン"), "got: {msg}");
                // 最初のエラーを代表として載せる
                assert!(msg.contains("err A"), "got: {msg}");
            }
            _ => panic!("expected Failed"),
        }
    }
}

#[cfg(test)]
mod abort_registry_tests {
    #[test]
    fn abort_registry_is_scoped_per_run() {
        let reg = super::PostEffectAbortRegistry::new();
        reg.request("run-a");
        assert!(reg.is_aborted("run-a"));
        assert!(!reg.is_aborted("run-b")); // 他 run に波及しない
        reg.clear("run-a");
        assert!(!reg.is_aborted("run-a")); // 終端後は解除され、後続の同名 run を汚さない
    }

    /// 単発 run の終端は `start_post_effect_run` の spawn 出口で
    /// `registry.clear(&run_id)` を呼ぶ（run_multi の join 出口と同じパターン。
    /// AppHandle が要るため spawn 自体はユニットで駆動できないが、その clear が
    /// 満たすべき不変条件をレジストリ単体で担保する）。中止要求済みの単発 run が
    /// 終端で clear されても、並走する別 run の中止要求は残る。
    #[test]
    fn single_run_terminal_clear_is_scoped() {
        let reg = super::PostEffectAbortRegistry::new();
        // 単発 run(single) と別 run(other) の両方に中止を要求。
        reg.request("single");
        reg.request("other");
        assert!(reg.is_aborted("single"));
        assert!(reg.is_aborted("other"));
        // 単発 run が終端 → spawn 出口の clear 相当。
        reg.clear("single");
        assert!(!reg.is_aborted("single")); // 永久残留しない（リーク防止）
        assert!(reg.is_aborted("other")); // 並走 run の要求は握り潰さない
    }

    #[test]
    fn abort_all_marks_only_live_bound_runs() {
        use grimodex_db::WorkspaceAuthority;

        let reg = super::PostEffectAbortRegistry::new();
        let root = std::env::temp_dir().join(format!(
            "grimodex-post-effect-abort-all-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).expect("database directory");
        let db = grimodex_db::Database::new(&root.join("grimodex.db")).expect("database");
        let authority =
            WorkspaceAuthority::from_database_for_test(db, root.clone()).expect("authority");
        reg.bind_database("live-a", authority.clone());
        reg.bind_database("live-b", authority.clone());
        reg.request("unbound");

        assert_eq!(reg.abort_all(), 2);
        assert!(reg.is_aborted("live-a"));
        assert!(reg.is_aborted("live-b"));
        assert!(reg.is_aborted("unbound"));
        reg.bind_database("late", authority.clone());
        assert!(reg.is_aborted("late"), "late binds inherit the stop latch");
        reg.clear_abort_all();
        reg.bind_database("after", authority);
        assert!(
            !reg.is_aborted("after"),
            "new runs resume after the barrier"
        );
        drop(reg);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn request_if_holds_registry_lock_until_abort_flag_is_visible() {
        use std::sync::mpsc;
        use std::time::Duration;

        let reg = super::PostEffectAbortRegistry::new();
        let (cas_entered_tx, cas_entered_rx) = mpsc::channel();
        let (release_cas_tx, release_cas_rx) = mpsc::channel();
        let request_reg = reg.clone();
        let request = std::thread::spawn(move || {
            request_reg
                .request_if("run", |_bound_db| {
                    cas_entered_tx.send(()).expect("signal CAS entered");
                    release_cas_rx.recv().expect("release CAS");
                    Ok(true)
                })
                .expect("request_if")
        });

        cas_entered_rx.recv().expect("CAS entered");
        let (observing_tx, observing_rx) = mpsc::channel();
        let (observed_tx, observed_rx) = mpsc::channel();
        let observer_reg = reg.clone();
        let observer = std::thread::spawn(move || {
            observing_tx.send(()).expect("signal observer started");
            observed_tx
                .send(observer_reg.is_aborted("run"))
                .expect("send observed flag");
        });

        observing_rx.recv().expect("observer started");
        assert!(
            observed_rx.recv_timeout(Duration::from_millis(50)).is_err(),
            "worker の is_aborted は DB CAS→flag insert の critical section 中に割り込まない"
        );
        release_cas_tx.send(()).expect("release CAS");
        assert!(observed_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("observer completes after flag insert"));
        assert!(request.join().expect("request thread"));
        observer.join().expect("observer thread");
    }
}

#[derive(PartialEq)]
struct PhaseVisibility {
    id: String,
    anchor_node_id: Option<String>,
    context_mode_override: Option<String>,
}

#[derive(PartialEq)]
struct ResolutionNode {
    id: String,
    parent_id: Option<String>,
    node_type: String,
    sort_order: String,
    story_time_order: Option<String>,
    archived_at: Option<String>,
}

#[derive(PartialEq)]
struct EntryVisibility {
    mode: String,
    entry_type: String,
}

#[derive(Default, PartialEq)]
struct CodexVisibility {
    entries: HashMap<String, EntryVisibility>,
    phases: HashMap<String, Vec<PhaseVisibility>>,
    included_definitions: HashMap<String, (String, String)>,
    detail_owners: Vec<(String, String)>,
    tree: Vec<ResolutionNode>,
    scene_modes: HashMap<String, Option<String>>,
    resolution_mode: String,
}

fn read_codex_visibility(
    runtime: &impl PostEffectRuntime,
    project_id: &str,
) -> Result<CodexVisibility, AppError> {
    runtime.with_db(|db| {
        db.with_conn(|conn| {
            // 別の接続からの更新があっても、公開指定と値の所属は同じ時点で揃える。
            let tx = conn.unchecked_transaction()?;
            let resolution_mode = tx.query_row(
                "SELECT phase_resolution_mode FROM projects WHERE id = ?",
                [project_id],
                |row| row.get(0),
            )?;
            let entries = tx
                .prepare("SELECT id, context_mode, type FROM codex_entries WHERE project_id = ?")?
                .query_map([project_id], |row| {
                    let entry = EntryVisibility {
                        mode: row.get(1)?,
                        entry_type: row.get(2)?,
                    };
                    Ok((row.get(0)?, entry))
                })?
                .collect::<rusqlite::Result<_>>()?;
            let mut phases: HashMap<String, Vec<PhaseVisibility>> = HashMap::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT p.entry_id, p.id, p.anchor_node_id, p.context_mode_override
                       FROM codex_entry_phases p JOIN codex_entries e ON e.id = p.entry_id
                      WHERE e.project_id = ? ORDER BY p.entry_id, p.id",
                )?;
                let mut rows = stmt.query([project_id])?;
                while let Some(row) = rows.next()? {
                    phases
                        .entry(row.get(0)?)
                        .or_default()
                        .push(PhaseVisibility {
                            id: row.get(1)?,
                            anchor_node_id: row.get(2)?,
                            context_mode_override: row.get(3)?,
                        });
                }
            }
            // 場面の送信指定は Phase 解決用の木の比較に含めない。
            let mut scene_modes = HashMap::new();
            let tree = tx
                .prepare(
                    "SELECT id, parent_id, node_type, sort_order, story_time_order, archived_at, context_mode
                       FROM tree_nodes WHERE project_id = ? ORDER BY id",
                )?
                .query_map([project_id], |row| {
                    let id: String = row.get(0)?;
                    scene_modes.insert(id.clone(), row.get(6)?);
                    Ok(ResolutionNode {
                        id,
                        parent_id: row.get(1)?,
                        node_type: row.get(2)?,
                        sort_order: row.get(3)?,
                        story_time_order: row.get(4)?,
                        archived_at: row.get(5)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            let included_definitions = tx
                .prepare(
                    "SELECT id, type_slug, name FROM codex_detail_definitions
                      WHERE project_id = ? AND include_in_context = 1",
                )?
                .query_map([project_id], |row| Ok((row.get(0)?, (row.get(1)?, row.get(2)?))))?
                .collect::<rusqlite::Result<_>>()?;
            let detail_owners = tx
                .prepare(
                    "SELECT v.entry_id, v.definition_id
                       FROM codex_detail_values v JOIN codex_entries e ON e.id = v.entry_id
                      WHERE e.project_id = ?1 AND v.value IS NOT NULL
                      UNION ALL
                     SELECT p.entry_id, o.definition_id
                       FROM codex_phase_detail_overrides o
                       JOIN codex_entry_phases p ON p.id = o.phase_id
                       JOIN codex_entries e ON e.id = p.entry_id
                      WHERE e.project_id = ?1 AND o.value IS NOT NULL",
                )?
                .query_map([project_id], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?;
            tx.commit()?;
            Ok(CodexVisibility {
                entries,
                phases,
                included_definitions,
                detail_owners,
                tree,
                scene_modes,
                resolution_mode,
            })
        })
    })
}

impl CodexVisibility {
    fn resolution_changed(&self, baseline: &Self) -> bool {
        baseline.resolution_mode != self.resolution_mode || baseline.tree != self.tree
    }

    fn entry_matches(&self, baseline: &Self, id: &str, resolution_changed: bool) -> bool {
        let (Some(before), Some(now)) = (baseline.entries.get(id), self.entries.get(id)) else {
            return false;
        };
        let phases = baseline.phases.get(id);
        if now.mode != before.mode || self.phases.get(id) != phases {
            return false;
        }
        // 両時点の Phase が一致するので、上書きの有無は片方で確認できる。
        !resolution_changed
            || !phases.is_some_and(|rows| {
                rows.iter()
                    .any(|phase| phase.context_mode_override.is_some())
            })
    }
}

// 除外がない場合は元の JSON をそのまま送るため、差し替え分だけを返す。
fn consistency_scene_codex(
    runtime: &impl PostEffectRuntime,
    project_id: &str,
    baseline: &Result<CodexVisibility, AppError>,
    payload: &str,
) -> anyhow::Result<Option<String>> {
    let mut entries: Vec<Value> = serde_json::from_str(payload)?;
    if entries.is_empty() {
        return Ok(None);
    }
    let baseline = baseline.as_ref().map_err(|e| anyhow::anyhow!("{e}"))?;
    let current = read_codex_visibility(runtime, project_id)?;
    let resolution_changed = current.resolution_changed(baseline);
    // 定義の削除で値も消えるため、両時点の所属を見る。
    let excluded_by_detail: HashSet<_> = baseline
        .detail_owners
        .iter()
        .chain(&current.detail_owners)
        .filter(|(_, definition)| {
            baseline.included_definitions.contains_key(definition)
                && !current.included_definitions.contains_key(definition)
        })
        .map(|(entry, _)| entry.as_str())
        .collect();
    let keep = |id: &str| {
        !excluded_by_detail.contains(id) && current.entry_matches(baseline, id, resolution_changed)
    };
    let mut filtered = false;
    entries.retain_mut(|entry| {
        if !entry["id"].as_str().is_some_and(keep) {
            filtered = true;
            return false;
        }
        if let Some(details) = entry.get_mut("detail_values").and_then(Value::as_array_mut) {
            details.retain(|detail| {
                let remove = detail["value"].as_str().is_some_and(|id| {
                    (baseline.entries.contains_key(id) || current.entries.contains_key(id))
                        && !keep(id)
                });
                filtered |= remove;
                !remove
            });
        }
        true
    });
    if filtered {
        Ok(Some(serde_json::to_string(&entries)?))
    } else {
        Ok(None)
    }
}

#[derive(Deserialize)]
struct ImpactDiff {
    entry_id: String,
    changes: Vec<ImpactChange>,
}

#[derive(Deserialize)]
struct ImpactChange {
    field: String,
    name: Option<String>,
    old: String,
    new: String,
}

fn can_send_impact_scene(
    runtime: &impl PostEffectRuntime,
    project_id: &str,
    baseline: &Result<CodexVisibility, AppError>,
    scene: &ScenePayload,
) -> bool {
    let (Ok(baseline), Ok(current), Ok(diff)) = (
        baseline,
        read_codex_visibility(runtime, project_id),
        serde_json::from_str::<ImpactDiff>(&scene.codex_payload_json),
    ) else {
        return false;
    };
    let is_scene = |node: &&ResolutionNode| node.id == scene.scene_id && node.node_type == "scene";
    let (Some(before), Some(now), Some(mode)) = (
        baseline.tree.iter().find(is_scene),
        current.tree.iter().find(is_scene),
        current.scene_modes.get(&scene.scene_id),
    ) else {
        return false;
    };
    if (before.archived_at.is_none() && now.archived_at.is_some())
        || !matches!(mode.as_deref(), None | Some("always" | "mentioned"))
    {
        return false;
    }
    let resolution_changed = current.resolution_changed(baseline);
    let keep = |id: &str| current.entry_matches(baseline, id, resolution_changed);
    let Some(entry) = current
        .entries
        .get(&diff.entry_id)
        .filter(|_| keep(&diff.entry_id))
    else {
        return false;
    };
    let same_type = baseline
        .entries
        .get(&diff.entry_id)
        .is_some_and(|start| start.entry_type == entry.entry_type);
    diff.changes.iter().all(|change| {
        if matches!(change.field.as_str(), "detail" | "phase_detail") {
            // 開始時と同じ定義 ID・種類・欄名で、今も「含める」の欄が 1 つあることを確かめる。
            let included = baseline
                .included_definitions
                .iter()
                .any(|(id, definition)| {
                    let (kind, name) = definition;
                    kind == &entry.entry_type
                        && Some(name) == change.name.as_ref()
                        && current.included_definitions.get(id) == Some(definition)
                });
            // 同じ欄名の開始時の「含める」定義は、種類を問わず、すべて今も同じ定義のまま「含める」であることも確かめる。
            let same_name_kept = baseline
                .included_definitions
                .iter()
                .all(|(id, definition)| {
                    Some(&definition.1) != change.name.as_ref()
                        || current.included_definitions.get(id) == Some(definition)
                });
            if !same_type || !included || !same_name_kept {
                return false;
            }
        }
        [&change.old, &change.new].into_iter().all(|id| {
            !(baseline.entries.contains_key(id) || current.entries.contains_key(id)) || keep(id)
        })
    })
}

// チャットの枠とは別に、校閲の run 内でだけ制限する。
const POST_EFFECT_SCENE_LIMIT: usize = 4;

// 子タスクを切り離さず、親の中で最大 4 件の future を完了順に回収する。
// 全件が待機中で空き枠があれば None を返し、次の 1 件を受け入れる。
async fn poll_scene_buffer<F: Future>(
    active: &mut Vec<(usize, Instant, Pin<Box<F>>)>,
    more: bool,
) -> Option<(usize, Instant, std::thread::Result<F::Output>)> {
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::task::Poll;

    std::future::poll_fn(|cx| {
        // 追加した scene は必ずその場で開始する。未 poll の予約は残さない。
        for (slot, (_, _, call)) in active.iter_mut().enumerate().rev() {
            let outcome = match catch_unwind(AssertUnwindSafe(|| call.as_mut().poll(cx))) {
                Ok(Poll::Pending) => continue,
                Ok(Poll::Ready(result)) => Ok(result),
                Err(panic) => Err(panic),
            };
            let (idx, started, _) = active.swap_remove(slot);
            return Poll::Ready(Some((idx, started, outcome)));
        }
        if active.is_empty() || (more && active.len() < POST_EFFECT_SCENE_LIMIT) {
            Poll::Ready(None)
        } else {
            Poll::Pending
        }
    })
    .await
}

enum SceneResult {
    Empty,
    Cancelled,
    Stop(String),
    Consistency(ConsistencyCandidates, bool),
    Typo(AnnotationCandidates),
    Review(AnnotationCandidates),
    Structure(Vec<Value>),
    Timeline(AnnotationCandidates),
    Impact(ImpactReviewCandidates),
    Intra(AnnotationCandidates),
}

impl SceneResult {
    fn save(
        self,
        rt: &impl PostEffectRuntime,
        run: &str,
        project: &str,
        scene: &ScenePayload,
    ) -> anyhow::Result<usize> {
        let (id, text) = (scene.scene_id.as_str(), scene.scene_text.as_str());
        let stage = |_: f32, _: &str| {};
        match self {
            Self::Consistency(c, _) => save_consistency_scene(rt, run, project, id, text, c, stage),
            Self::Typo(c) => save_typo_scene(rt, run, project, id, text, c, stage),
            Self::Review(c) => save_review_scene(rt, run, project, id, text, c, stage),
            Self::Structure(c) => save_meta_structure_scene(rt, run, project, id, c, stage),
            Self::Timeline(c) => save_timeline_scene(rt, run, project, id, text, c, stage),
            Self::Impact(c) => save_impact_review_scene(rt, run, project, id, text, c, stage),
            Self::Intra(c) => save_intra_scene(rt, run, project, id, text, c, stage),
            Self::Empty | Self::Cancelled | Self::Stop(_) => anyhow::bail!("no scene result"),
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn call_multi_scene(
    runtime: &impl PostEffectRuntime,
    ai: &impl PostEffectAiClient,
    run_id: &str,
    project_id: &str,
    effect_type: &str,
    scene: &ScenePayload,
    system_prompt: &str,
    model_override: Option<&str>,
    prov: &RoleProviderOverride,
    baseline: &Result<CodexVisibility, AppError>,
    idx: usize,
    total: usize,
) -> anyhow::Result<SceneResult> {
    // 従来どおり、送信可否の再確認に入る前に開始番号を通知する。
    let msg = format!("{}/{}", idx + 1, total);
    emit_event(
        runtime,
        "post_effect:progress",
        ProgressEvent {
            run_id,
            stage: "calling_ai",
            progress: idx as f32 / total as f32 * 0.9,
            message: Some(&msg),
        },
    );
    let id = &scene.scene_id;
    let text = &scene.scene_text;
    let skip = |reason| {
        append_post_effect_scene_non_execution(
            runtime,
            run_id,
            project_id,
            id,
            "execution.skipped",
            reason,
        )
    };
    let audit_error = |error| SceneResult::Stop(format!("AI監査ログの保存に失敗しました: {error}"));
    if text.trim().is_empty() {
        tracing::info!(
            %run_id, idx = idx + 1, total, scene_id = %id,
            "[post_effect] skipping empty scene"
        );
        return Ok(match skip("empty_scene") {
            Ok(()) => SceneResult::Empty,
            Err(error) => audit_error(error),
        });
    }

    tracing::info!(
        %run_id, idx = idx + 1, total, scene_id = %id,
        scene_text_len = text.chars().count(),
        "[post_effect] processing scene START"
    );
    // 枠を得てから読み直し、DB の確認中に届いた中断も送信前に反映する。
    let replacement = match effect_type {
        "consistency" => {
            consistency_scene_codex(runtime, project_id, baseline, &scene.codex_payload_json)?
        }
        "impact_review" if !can_send_impact_scene(runtime, project_id, baseline, scene) => {
            if let Err(error) = skip("impact_settings_check") {
                return Ok(audit_error(error));
            }
            anyhow::bail!("項目の設定を確認できないため、この場面は確認していません");
        }
        _ => None,
    };
    if runtime.is_aborted(run_id) {
        return Ok(SceneResult::Cancelled);
    }
    let on_stage = |_: f32, _: &str| {};
    match effect_type {
        "consistency" => {
            let codex = replacement.as_deref().unwrap_or(&scene.codex_payload_json);
            call_and_parse_consistency_scene(
                runtime,
                ai,
                run_id,
                project_id,
                id,
                codex,
                text,
                system_prompt,
                model_override,
                prov,
                on_stage,
            )
            .await
            .map(|candidates| SceneResult::Consistency(candidates, replacement.is_some()))
        }
        "typo_detection" => call_and_parse_typo_scene(
            runtime,
            ai,
            run_id,
            project_id,
            id,
            text,
            system_prompt,
            on_stage,
        )
        .await
        .map(SceneResult::Typo),
        "review" => call_and_parse_review_scene(
            runtime,
            ai,
            run_id,
            project_id,
            id,
            text,
            system_prompt,
            model_override,
            prov,
            on_stage,
        )
        .await
        .map(SceneResult::Review),
        "meta_structure" => call_and_parse_meta_structure_scene(
            runtime,
            ai,
            run_id,
            project_id,
            id,
            text,
            system_prompt,
            on_stage,
        )
        .await
        .map(SceneResult::Structure),
        "timeline_consistency" => call_and_parse_timeline_scene(
            runtime,
            ai,
            run_id,
            project_id,
            id,
            text,
            system_prompt,
            model_override,
            prov,
            on_stage,
        )
        .await
        .map(SceneResult::Timeline),
        "impact_review" => call_and_parse_impact_review_scene(
            runtime,
            ai,
            run_id,
            project_id,
            id,
            &scene.codex_payload_json,
            text,
            system_prompt,
            model_override,
            prov,
            on_stage,
        )
        .await
        .map(SceneResult::Impact),
        _ => call_and_parse_intra_scene(
            runtime,
            ai,
            run_id,
            project_id,
            id,
            text,
            system_prompt,
            on_stage,
        )
        .await
        .map(SceneResult::Intra),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_multi_task<R, A>(
    runtime: R,
    ai: A,
    run_id: String,
    project_id: String,
    effect_type: String,
    scenes: Vec<ScenePayload>,
    system_prompt: String,
    model_override: Option<String>,
    prov: RoleProviderOverride,
    impact_baseline: Result<CodexVisibility, AppError>,
) where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    let total = scenes.len();
    let mut total_count = 0usize;
    // 1 シーンの失敗で run 全体を落とさず、失敗を集計して最後に着地を決める
    // (decide_multi_outcome)。失敗の順序も保存と同じく入力順にする。
    let mut attempted = 0usize;
    let mut failures: Vec<(String, String)> = Vec::new();
    tracing::info!(
        run_id = %run_id,
        effect_type = %effect_type,
        total_scenes = total,
        "[post_effect] run_multi_task START"
    );

    let mut filtered = false;
    let mut active = Vec::with_capacity(POST_EFFECT_SCENE_LIMIT);
    let mut completed = BTreeMap::new();
    let mut next_dispatch = 0;
    let mut next_save = 0;
    let mut stop = None;
    loop {
        let more = stop.is_none() && next_dispatch < total;
        let Some((idx, started, outcome)) = poll_scene_buffer(&mut active, more).await else {
            if !more {
                break;
            }
            if runtime.is_aborted(&run_id) {
                stop = Some(ABORTED_MESSAGE.to_owned());
                continue;
            }
            let call = call_multi_scene(
                &runtime,
                &ai,
                &run_id,
                &project_id,
                &effect_type,
                &scenes[next_dispatch],
                &system_prompt,
                model_override.as_deref(),
                &prov,
                &impact_baseline,
                next_dispatch,
                total,
            );
            active.push((next_dispatch, Instant::now(), Box::pin(call)));
            next_dispatch += 1;
            continue;
        };

        let result = outcome.unwrap_or_else(|payload| {
            let detail = payload
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| payload.downcast_ref::<&str>().copied())
                .unwrap_or("Box<dyn Any>");
            tracing::error!(%run_id, idx = idx + 1, scene_id = %scenes[idx].scene_id,
                error = detail, "[post_effect] processing scene panicked");
            Ok(SceneResult::Stop(format!(
                "post-effect multi タスクが panic しました: {detail}"
            )))
        });
        match &result {
            Ok(SceneResult::Cancelled) => {
                // 初回 poll の送信前に中断したこの scene も未開始に含める。
                next_dispatch = idx;
                stop = Some(ABORTED_MESSAGE.to_owned());
            }
            Ok(SceneResult::Stop(message)) => {
                stop.get_or_insert_with(|| message.clone());
            }
            _ => {}
        }
        // 回収のたびに連続した先頭だけを保存する。空・失敗・停止も順番を進める。
        completed.insert(idx, (started, result));
        while let Some((started, result)) = completed.remove(&next_save) {
            let idx = next_save;
            next_save += 1;
            let id = &scenes[idx].scene_id;
            let saved = match result {
                Ok(SceneResult::Empty | SceneResult::Cancelled | SceneResult::Stop(_)) => continue,
                Ok(result) => {
                    filtered |= matches!(result, SceneResult::Consistency(_, true));
                    result.save(&runtime, &run_id, &project_id, &scenes[idx])
                }
                Err(error) => Err(error),
            };
            attempted += 1;
            let elapsed_ms = started.elapsed().as_millis();
            match saved {
                Ok(n) => {
                    tracing::info!(
                        %run_id, idx = idx + 1, scene_id = %id, annotation_count = n, elapsed_ms,
                        "[post_effect] processing scene OK"
                    );
                    total_count += n;
                }
                Err(error) => {
                    tracing::error!(
                        %run_id, idx = idx + 1, scene_id = %id, elapsed_ms, %error,
                        "[post_effect] processing scene FAILED (continuing with remaining scenes)"
                    );
                    failures.push((id.clone(), error.to_string()));
                }
            }
        }
    }

    // 全件成功後の中断フラグでは失敗にしない。DB で確定した中断は終端 CAS が扱う。
    let all_succeeded = stop.is_none() && failures.is_empty();
    if runtime.is_aborted(&run_id) && !all_succeeded {
        stop = Some(ABORTED_MESSAGE.to_owned());
    }
    if let Some(message) = stop {
        for scene in &scenes[next_dispatch..] {
            if let Err(error) = append_post_effect_scene_non_execution(
                &runtime,
                &run_id,
                &project_id,
                &scene.scene_id,
                "execution.cancelled",
                "run_cancelled_before_dispatch",
            ) {
                tracing::error!(%run_id, scene_id = %scene.scene_id, %error,
                    "failed to append cancelled post-effect scene audit");
            }
        }
        finish_failure(&runtime, &run_id, &message);
        return;
    }

    let outcome = decide_multi_outcome(attempted, &failures);
    // meta_structure の消費者 (Outline オーバーレイの list_scene_lens_for_project)
    // は completed run の lens しか表示しない (SCENE_LENS_FOR_PROJECT_SQL)。
    // 部分失敗を done+summary で「成功分は保存済み」と見せても UI には一切
    // 現れず嘘になるため、meta_structure に限り部分失敗は従来どおり run 失敗
    // (error イベント) に倒す。メッセージには完了/失敗シーン数が残る。
    let outcome = match outcome {
        MultiRunOutcome::CompletedWithFailures(msg) if effect_type == "meta_structure" => {
            MultiRunOutcome::Failed(msg)
        }
        o => o,
    };
    match outcome {
        MultiRunOutcome::Completed => {
            tracing::info!(
                run_id = %run_id,
                total_count = total_count,
                "[post_effect] run_multi_task DONE"
            );
            finish_success(&runtime, &run_id, total_count, None, filtered);
        }
        MultiRunOutcome::CompletedWithFailures(summary) => {
            tracing::warn!(
                run_id = %run_id,
                total_count = total_count,
                failed_scenes = failures.len(),
                summary = %summary,
                "[post_effect] run_multi_task DONE with partial failures"
            );
            // DB 上は failed にする: 同一 input_hash が completed キャッシュに
            // 乗ると、失敗シーンが本文未変更のまま二度と再解析されないため。
            // FE には done + summary を渡し「成功分は保存済み・一部失敗」を
            // 警告トーストで見せる (error イベントだと全滅に見えてしまう)。
            finish_partial(&runtime, &run_id, total_count, summary);
        }
        MultiRunOutcome::Failed(message) => {
            tracing::error!(
                run_id = %run_id,
                failed_scenes = failures.len(),
                "[post_effect] run_multi_task FAILED (all scenes)"
            );
            finish_failure(&runtime, &run_id, &message);
        }
    }
}

// ---------------------------------------------------------------------------
// 終端 CAS。abort と worker 完了のうち DB mutex 上で先に running を取った側を
// 正本にし、cancelled を completed / failed で上書きしない。
// ---------------------------------------------------------------------------

const ABORTED_MESSAGE: &str = "中断されました";

#[derive(Debug, PartialEq, Eq)]
enum TerminalClaim {
    Claimed,
    Cancelled,
    Already(String),
    Missing,
}

fn claim_terminal<R: PostEffectRuntime>(
    runtime: &R,
    run_id: &str,
    status: &str,
    error_message: Option<&str>,
    clear_hash: bool,
) -> Result<TerminalClaim, AppError> {
    runtime.with_db(|db| {
        db.with_conn(|conn| {
            let changed = match status {
                "completed" if clear_hash => conn.execute(
                    "UPDATE post_effect_runs
                        SET status = 'completed', completed_at = datetime('now'), input_hash = NULL
                      WHERE id = ? AND status = 'running'",
                    params![run_id],
                )?,
                "completed" => conn.execute(
                    "UPDATE post_effect_runs
                        SET status = 'completed', completed_at = datetime('now')
                      WHERE id = ? AND status = 'running'",
                    params![run_id],
                )?,
                "failed" => conn.execute(
                    "UPDATE post_effect_runs
                        SET status = 'failed', error_message = ?, completed_at = datetime('now'),
                            input_hash = CASE WHEN ? THEN NULL ELSE input_hash END
                      WHERE id = ? AND status = 'running'",
                    params![error_message, clear_hash, run_id],
                )?,
                other => anyhow::bail!("unsupported post-effect terminal status: {other}"),
            };
            if changed == 1 {
                return Ok(TerminalClaim::Claimed);
            }

            let current = conn
                .query_row(
                    "SELECT status FROM post_effect_runs WHERE id = ?",
                    params![run_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            Ok(match current.as_deref() {
                Some("cancelled") => TerminalClaim::Cancelled,
                Some(other) => TerminalClaim::Already(other.to_string()),
                None => TerminalClaim::Missing,
            })
        })
    })
}

fn emit_cancelled<R: PostEffectRuntime>(runtime: &R, run_id: &str) {
    emit_event(
        runtime,
        "post_effect:error",
        ErrorEvent {
            run_id,
            error: ABORTED_MESSAGE.to_string(),
        },
    );
}

fn emit_terminal_persistence_error<R: PostEffectRuntime>(
    runtime: &R,
    run_id: &str,
    terminal: &str,
    detail: impl std::fmt::Display,
) {
    emit_event(
        runtime,
        "post_effect:error",
        ErrorEvent {
            run_id,
            error: format!("post-effect の{terminal}状態を永続化できませんでした: {detail}"),
        },
    );
}

fn finish_success<R: PostEffectRuntime>(
    runtime: &R,
    run_id: &str,
    annotation_count: usize,
    summary: Option<String>,
    filtered: bool,
) {
    match claim_terminal(runtime, run_id, "completed", None, filtered) {
        Ok(TerminalClaim::Cancelled) => emit_cancelled(runtime, run_id),
        Ok(TerminalClaim::Claimed) => emit_event(
            runtime,
            "post_effect:done",
            DoneEvent {
                run_id,
                annotation_count,
                summary,
            },
        ),
        Ok(other) => {
            tracing::error!(run_id, state = ?other, "post-effect completed without terminal CAS");
            // done は DB completed が正本になったときだけ送る。Missing/Already を
            // 成功扱いすると FE と永続状態が食い違い、再起動後に結果が消える。
            emit_terminal_persistence_error(
                runtime,
                run_id,
                "完了",
                format_args!("terminal CAS result={other:?}"),
            );
        }
        Err(error) => {
            tracing::error!(run_id, error = %error, "post-effect completion CAS failed");
            emit_terminal_persistence_error(runtime, run_id, "完了", error);
        }
    }
}

fn finish_failure<R: PostEffectRuntime>(runtime: &R, run_id: &str, error_message: &str) {
    match claim_terminal(runtime, run_id, "failed", Some(error_message), false) {
        Ok(TerminalClaim::Cancelled) => emit_cancelled(runtime, run_id),
        Ok(TerminalClaim::Claimed) => emit_event(
            runtime,
            "post_effect:error",
            ErrorEvent {
                run_id,
                error: error_message.to_string(),
            },
        ),
        Ok(other) => {
            tracing::error!(run_id, state = ?other, "post-effect failed without terminal CAS");
            emit_terminal_persistence_error(
                runtime,
                run_id,
                "失敗",
                format_args!("terminal CAS result={other:?}; original error={error_message}"),
            );
        }
        Err(error) => {
            tracing::error!(run_id, error = %error, "post-effect failure CAS failed");
            emit_terminal_persistence_error(
                runtime,
                run_id,
                "失敗",
                format_args!("{error}; original error={error_message}"),
            );
        }
    }
}

fn finish_partial<R: PostEffectRuntime>(
    runtime: &R,
    run_id: &str,
    annotation_count: usize,
    summary: String,
) {
    match claim_terminal(runtime, run_id, "failed", Some(&summary), false) {
        Ok(TerminalClaim::Cancelled) => emit_cancelled(runtime, run_id),
        Ok(TerminalClaim::Claimed) => emit_event(
            runtime,
            "post_effect:done",
            DoneEvent {
                run_id,
                annotation_count,
                summary: Some(summary),
            },
        ),
        Ok(other) => {
            tracing::error!(run_id, state = ?other, "post-effect partial run missed terminal CAS");
            emit_terminal_persistence_error(
                runtime,
                run_id,
                "部分失敗",
                format_args!("terminal CAS result={other:?}; summary={summary}"),
            );
        }
        Err(error) => {
            tracing::error!(run_id, error = %error, "post-effect partial CAS failed");
            emit_terminal_persistence_error(
                runtime,
                run_id,
                "部分失敗",
                format_args!("{error}; summary={summary}"),
            );
        }
    }
}

/// キャッシュ照合と running 行 INSERT の結果。
#[derive(Debug)]
enum EnsureRunOutcome {
    /// 同一 input_hash の completed run が存在し再利用する（既存 run_id）
    Cached(String),
    /// 新規に running 行を INSERT した（新規 run_id）
    Created(String),
}

/// ライブ run は同じ本文を再入力したときでも新しい partial を流すため、
/// 通常 run の completed-cache 照合を行わず、running 行だけを作る。
#[allow(clippy::too_many_arguments)]
fn create_post_effect_run(
    runtime: &impl PostEffectRuntime,
    project_id: &str,
    effect_type: &str,
    scope_type: &str,
    scope_target_id: Option<&str>,
    model: &str,
    prompt_version: &str,
    input_hash: &str,
) -> Result<String, AppError> {
    if let Some(target_id) = scope_target_id {
        ensure_tree_node_belongs_to_project(runtime, project_id, target_id, "scope_target_id")?;
    }

    let run_id = Uuid::new_v4().to_string();
    runtime.with_db(|db| {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO post_effect_runs
                    (id, project_id, effect_type, scope_type, scope_target_id,
                     model, prompt_version, input_hash, status, started_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', datetime('now'))",
                params![
                    run_id,
                    project_id,
                    effect_type,
                    scope_type,
                    scope_target_id,
                    model,
                    prompt_version,
                    input_hash,
                ],
            )?;
            Ok(())
        })
    })?;
    Ok(run_id)
}

const IMPACT_SOURCE_CHANGED_MARKER: &str = "IMPACT_SOURCE_CHANGED";

fn parse_canonical_u64(field: &str, value: &str) -> anyhow::Result<u64> {
    if value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        anyhow::bail!("{field} must be a canonical u64 decimal string");
    }
    value
        .parse::<u64>()
        .map_err(|_| anyhow::anyhow!("{field} must fit in u64"))
}

/// Guarded Impact Review acceptance. BEGIN IMMEDIATE prevents an external
/// writer from committing after the revision check, while Database::with_conn
/// keeps same-connection writers out until cache lookup / run creation has
/// reached its linearization point.
#[allow(clippy::too_many_arguments)]
fn ensure_guarded_post_effect_run(
    runtime: &impl PostEffectRuntime,
    project_id: &str,
    effect_type: &str,
    scope_type: &str,
    scope_target_id: Option<&str>,
    model: &str,
    prompt_version: &str,
    input_hash: &str,
    guard: &SqliteSourceRevisionGuard,
) -> Result<EnsureRunOutcome, AppError> {
    if guard.expected_lineage.len() != 32
        || !guard
            .expected_lineage
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(anyhow::anyhow!(
            "source_guard.expected_lineage must be 32 lowercase hex characters"
        )
        .into());
    }
    let expected_seq = parse_canonical_u64("source_guard.expected_seq", &guard.expected_seq)?;

    runtime.with_db(|db| {
        db.with_conn(|conn| {
            let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
            // Read inside the IMMEDIATE transaction: no other connection can
            // commit between this comparison and the cache lookup / run
            // creation below, and this transaction has written nothing yet, so
            // the value is the committed one (no rolled-back sequence reuse).
            let current = read_db_clock(&tx)?;
            if current.lineage != guard.expected_lineage
                || u64::try_from(current.seq).ok() != Some(expected_seq)
            {
                anyhow::bail!(
                    "{IMPACT_SOURCE_CHANGED_MARKER}: workspace source revision changed before dispatch"
                );
            }

            let cached_run_id: Option<String> = tx
                .query_row(
                    "SELECT id FROM post_effect_runs
                      WHERE project_id = ?
                        AND effect_type = ?
                        AND scope_type = ?
                        AND COALESCE(scope_target_id, '') = COALESCE(?, '')
                        AND input_hash = ?
                        AND status = 'completed'
                      ORDER BY started_at DESC
                      LIMIT 1",
                    params![
                        project_id,
                        effect_type,
                        scope_type,
                        scope_target_id,
                        input_hash,
                    ],
                    |row: &rusqlite::Row<'_>| row.get::<_, String>(0),
                )
                .optional()?;

            if let Some(existing_id) = cached_run_id {
                tx.commit()?;
                return Ok(EnsureRunOutcome::Cached(existing_id));
            }

            let run_id = Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO post_effect_runs
                    (id, project_id, effect_type, scope_type, scope_target_id,
                     model, prompt_version, input_hash, status, started_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', datetime('now'))",
                params![
                    run_id,
                    project_id,
                    effect_type,
                    scope_type,
                    scope_target_id,
                    model,
                    prompt_version,
                    input_hash,
                ],
            )?;
            tx.commit()?;
            Ok(EnsureRunOutcome::Created(run_id))
        })
    })
}

/// start_post_effect_run / start_post_effect_run_multi が共有する
/// 「completed run のキャッシュ照合 → ミス時に running 行 INSERT」。
/// SQL 文字列とバインド順序は挙動保存のため元実装から変更していない。
/// run_id の生成はキャッシュミス確定後（ヒット時は生成しない）。
#[allow(clippy::too_many_arguments)]
fn ensure_post_effect_run(
    runtime: &impl PostEffectRuntime,
    project_id: &str,
    effect_type: &str,
    scope_type: &str,
    scope_target_id: Option<&str>,
    model: &str,
    prompt_version: &str,
    input_hash: &str,
    source_guard: Option<&SqliteSourceRevisionGuard>,
) -> Result<EnsureRunOutcome, AppError> {
    if let Some(target_id) = scope_target_id {
        ensure_tree_node_belongs_to_project(runtime, project_id, target_id, "scope_target_id")?;
    }

    if let Some(guard) = source_guard {
        return ensure_guarded_post_effect_run(
            runtime,
            project_id,
            effect_type,
            scope_type,
            scope_target_id,
            model,
            prompt_version,
            input_hash,
            guard,
        );
    }

    let cached_run_id: Option<String> = runtime.with_db(|db| {
        db.with_conn(|conn| {
            let result = conn.query_row(
                "SELECT id FROM post_effect_runs
                  WHERE project_id = ?
                    AND effect_type = ?
                    AND scope_type = ?
                    AND COALESCE(scope_target_id, '') = COALESCE(?, '')
                    AND input_hash = ?
                    AND status = 'completed'
                  ORDER BY started_at DESC
                  LIMIT 1",
                params![
                    project_id,
                    effect_type,
                    scope_type,
                    scope_target_id,
                    input_hash,
                ],
                |row: &rusqlite::Row<'_>| row.get::<_, String>(0),
            );
            Ok(result.ok())
        })
    })?;

    if let Some(existing_id) = cached_run_id {
        return Ok(EnsureRunOutcome::Cached(existing_id));
    }

    // run 行を INSERT (UNIQUE 制約でも重複 running をブロック)
    let run_id = Uuid::new_v4().to_string();

    runtime.with_db(|db| {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO post_effect_runs
                    (id, project_id, effect_type, scope_type, scope_target_id,
                     model, prompt_version, input_hash, status, started_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', datetime('now'))",
                params![
                    run_id,
                    project_id,
                    effect_type,
                    scope_type,
                    scope_target_id,
                    model,
                    prompt_version,
                    input_hash,
                ],
            )?;
            Ok(())
        })
    })?;

    Ok(EnsureRunOutcome::Created(run_id))
}

fn ensure_tree_node_belongs_to_project(
    runtime: &impl PostEffectRuntime,
    project_id: &str,
    node_id: &str,
    field: &str,
) -> Result<(), AppError> {
    let belongs = runtime.with_db(|db| {
        db.with_conn(|conn| {
            conn.query_row(
                "SELECT 1 FROM tree_nodes WHERE id = ? AND project_id = ?",
                params![node_id, project_id],
                |_row| Ok(()),
            )
            .optional()
            .map(|value| value.is_some())
            .map_err(anyhow::Error::from)
        })
    })?;
    if !belongs {
        return Err(anyhow::anyhow!(
            "{field} '{node_id}' does not belong to project '{project_id}'"
        )
        .into());
    }
    Ok(())
}

fn ensure_multi_scenes_belong_to_project(
    runtime: &impl PostEffectRuntime,
    project_id: &str,
    scenes: &[ScenePayload],
) -> Result<(), AppError> {
    runtime.with_db(|db| {
        db.with_conn(|conn| {
            let mut stmt =
                conn.prepare("SELECT 1 FROM tree_nodes WHERE id = ? AND project_id = ?")?;
            for scene in scenes {
                let belongs = stmt
                    .query_row(params![scene.scene_id, project_id], |_row| Ok(()))
                    .optional()?
                    .is_some();
                if !belongs {
                    anyhow::bail!(
                        "scenes[].scene_id '{}' does not belong to project '{}'",
                        scene.scene_id,
                        project_id
                    );
                }
            }
            Ok(())
        })
    })
}

// ---------------------------------------------------------------------------
// Public orchestration API
// ---------------------------------------------------------------------------

pub async fn start_post_effect_run<R, A>(
    runtime: R,
    ai: A,
    args: StartPostEffectRunArgs,
) -> Result<StartPostEffectRunResult, AppError>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    // 単発 run は abort を見ないため中止レジストリには一切触れない。

    let effect_type = args.effect_type.as_str();
    if effect_type == "impact_review" {
        return Err(anyhow::anyhow!(
            "impact_review requires start_post_effect_run_multi with source_guard"
        )
        .into());
    }
    if args.source_guard.is_some() {
        return Err(anyhow::anyhow!(
            "source_guard is only supported for impact_review or multi consistency"
        )
        .into());
    }
    let supported = matches!(
        effect_type,
        "consistency"
            | "intra_scene_consistency"
            | "typo_detection"
            | "intent_drift"
            | "review"
            | "pseudo_comment"
            | "meta_structure"
    );
    if !supported {
        return Err(
            anyhow::anyhow!("effect_type '{}' は Phase 1b では未実装です", effect_type).into(),
        );
    }

    let prompt_version = if args.live && effect_type == "pseudo_comment" {
        LIVE_PSEUDO_COMMENT_PROMPT_VERSION
    } else {
        match effect_type {
            "consistency" => CONSISTENCY_PROMPT_VERSION,
            "typo_detection" => TYPO_PROMPT_VERSION,
            "review" => REVIEW_PROMPT_VERSION,
            "intent_drift" => INTENT_DRIFT_PROMPT_VERSION,
            "pseudo_comment" => PSEUDO_COMMENT_PROMPT_VERSION,
            "meta_structure" => META_STRUCTURE_PROMPT_VERSION,
            _ => INTRA_PROMPT_VERSION,
        }
    };
    if args.prompt_version != prompt_version {
        tracing::warn!(
            "prompt_version mismatch: got '{}', expected '{}'",
            args.prompt_version,
            prompt_version
        );
    }

    // ライブ読者コメントは短い近傍コンテキストを使う。通常の pseudo_comment と
    // 同じ run/annotation 型・AI/API 経路・partial/done/error チャンネルを共有する。
    if args.live {
        if effect_type != "pseudo_comment" {
            return Err(anyhow::anyhow!("live mode is only supported for pseudo_comment").into());
        }
        if args.scope_type != "scene"
            || args
                .scope_target_id
                .as_deref()
                .map(str::is_empty)
                .unwrap_or(true)
        {
            return Err(
                anyhow::anyhow!("live pseudo_comment requires a scene scope_target_id").into(),
            );
        }

        // 同一 input_hash の completed cache は使わず、毎回 partial を生成する。
        // 生成物自体は通常の post_effect_runs / post_effect_annotations に保存する。
        let runtime = runtime.pin_database()?;
        let scene_id = args.scope_target_id.clone().unwrap_or_default();
        let run_id = create_post_effect_run(
            &runtime,
            &args.project_id,
            &args.effect_type,
            &args.scope_type,
            Some(&scene_id),
            &args.model,
            prompt_version,
            &args.input_hash,
        )?;
        runtime.bind_abort_database(&run_id);
        let project_id = args.project_id.clone();
        let scene_text = args.scene_text.clone();
        let system_prompt = args.system_prompt.clone();
        let persona = args.persona.clone();
        let model_override = args.model_override.clone();
        let prov = RoleProviderOverride {
            provider: args.provider_override.clone(),
            api_variant: args.api_variant_override.clone(),
            endpoint_id: args.endpoint_id_override.clone(),
        };
        let rid = run_id.clone();
        let runtime_clone = runtime.clone();
        let rid_clone = rid.clone();
        tokio::task::spawn(async move {
            let join = tokio::task::spawn(async move {
                run_live_pseudo_comment_task(
                    runtime,
                    ai,
                    rid,
                    project_id,
                    scene_id,
                    scene_text,
                    system_prompt,
                    persona,
                    model_override,
                    prov,
                )
                .await;
            })
            .await;
            if let Err(join_err) = join {
                let msg = if join_err.is_panic() {
                    format!("post-effect ライブタスクが panic しました: {join_err}")
                } else {
                    format!("post-effect ライブタスクが異常終了しました: {join_err}")
                };
                finish_failure(&runtime_clone, &rid_clone, &msg);
            }
            runtime_clone.clear_abort(&rid_clone);
        });

        return Ok(StartPostEffectRunResult {
            run_id,
            from_cache: false,
        });
    }

    // cache照合・running INSERT・detached worker を同じ workspace DBへ固定する。
    // pin は switching/no-workspace を fail-closed で拒否する shell adapter の責務。
    let runtime = runtime.pin_database()?;

    // キャッシュチェック + running 行 INSERT (ensure_post_effect_run に集約)
    let run_id = match ensure_post_effect_run(
        &runtime,
        &args.project_id,
        &args.effect_type,
        &args.scope_type,
        args.scope_target_id.as_deref(),
        &args.model,
        &args.prompt_version,
        &args.input_hash,
        None,
    )? {
        EnsureRunOutcome::Cached(existing_id) => {
            let database = runtime
                .pinned_database()
                .context("post-effect cache audit requires pinned start database")?;
            let operation_id = format!("post-effect-cache-{}", Uuid::new_v4());
            let scene_id = args.scope_target_id.as_deref().unwrap_or_default();
            let context = post_effect_audit_context(
                &database,
                &args.project_id,
                &existing_id,
                scene_id,
                Some(operation_id),
            )?;
            append_post_effect_non_execution(
                database,
                context,
                "execution.cache_hit",
                "completed_run_reused",
                None,
                serde_json::json!({
                    "requestedModel": args.model,
                    "modelOverride": args.model_override,
                    "providerOverride": args.provider_override,
                    "apiVariantOverride": args.api_variant_override,
                    "endpointIdOverride": args.endpoint_id_override,
                    "inputHash": args.input_hash,
                    "promptVersion": args.prompt_version,
                    "effectType": args.effect_type,
                }),
            )?;
            return Ok(StartPostEffectRunResult {
                run_id: existing_id,
                from_cache: true,
            });
        }
        EnsureRunOutcome::Created(run_id) => run_id,
    };
    // start が run_id を外部へ返す前に binding を公開するため、abort command が
    // workspace switch 後に来ても開始元 DB の running row を CAS できる。
    runtime.bind_abort_database(&run_id);

    // scene_id は scope_target_id から取得 (scope_type='scene' のみ Phase 1b 対応)
    let scene_id = args.scope_target_id.clone().unwrap_or_default();

    let project_id = args.project_id.clone();
    let effect = args.effect_type.clone();
    let codex_json = args.codex_payload_json.clone();
    let scene_text = args.scene_text.clone();
    let system_prompt = args.system_prompt.clone();
    let persona = args.persona.clone();
    let model_override = args.model_override.clone();
    let prov = RoleProviderOverride {
        provider: args.provider_override.clone(),
        api_variant: args.api_variant_override.clone(),
        endpoint_id: args.endpoint_id_override.clone(),
    };
    let rid = run_id.clone();

    tokio::task::spawn(async move {
        let runtime_clone = runtime.clone();
        let rid_clone = rid.clone();
        let join = tokio::task::spawn(async move {
            match effect.as_str() {
                "consistency" => {
                    run_consistency_task(
                        runtime,
                        ai,
                        rid,
                        project_id,
                        scene_id,
                        codex_json,
                        scene_text,
                        system_prompt,
                        model_override,
                        prov.clone(),
                    )
                    .await;
                }
                "impact_review" => {
                    run_impact_review_task(
                        runtime,
                        ai,
                        rid,
                        project_id,
                        scene_id,
                        codex_json,
                        scene_text,
                        system_prompt,
                        model_override,
                        prov.clone(),
                    )
                    .await;
                }
                "typo_detection" => {
                    run_typo_task(
                        runtime,
                        ai,
                        rid,
                        project_id,
                        scene_id,
                        scene_text,
                        system_prompt,
                    )
                    .await;
                }
                "review" => {
                    run_review_task(
                        runtime,
                        ai,
                        rid,
                        project_id,
                        scene_id,
                        scene_text,
                        system_prompt,
                        model_override,
                        prov.clone(),
                    )
                    .await;
                }
                "intent_drift" => {
                    run_intent_drift_task(
                        runtime,
                        ai,
                        rid,
                        project_id,
                        scene_id,
                        scene_text,
                        system_prompt,
                        model_override,
                        prov.clone(),
                    )
                    .await;
                }
                "pseudo_comment" => {
                    run_pseudo_comment_task(
                        runtime,
                        ai,
                        rid,
                        project_id,
                        scene_id,
                        scene_text,
                        system_prompt,
                        persona,
                        model_override,
                        prov.clone(),
                    )
                    .await;
                }
                "meta_structure" => {
                    run_meta_structure_task(
                        runtime,
                        ai,
                        rid,
                        project_id,
                        scene_id,
                        scene_text,
                        system_prompt,
                    )
                    .await;
                }
                _ => {
                    run_intra_task(
                        runtime,
                        ai,
                        rid,
                        project_id,
                        scene_id,
                        scene_text,
                        system_prompt,
                    )
                    .await;
                }
            }
        })
        .await;
        if let Err(join_err) = join {
            // 内側タスクが panic した場合のフォールバック emit
            // (これがないとフロントの spinner が永遠に止まらない)
            let msg = if join_err.is_panic() {
                format!("post-effect タスクが panic しました: {join_err}")
            } else {
                format!("post-effect タスクが異常終了しました: {join_err}")
            };
            finish_failure(&runtime_clone, &rid_clone, &msg);
        }
        // 単発 run の全終端（run_effect_task 内の done/error、および内側タスクが
        // panic して join が Err のパス）を集約する単一出口。multi 側と同じく
        // ここで clear し、中止要求の run_id が中止レジストリへ永久残留するのを防ぐ
        // （単発 run は abort を観測しないが、要求エントリは掃除する必要がある）。
        runtime_clone.clear_abort(&rid_clone);
    });

    Ok(StartPostEffectRunResult {
        run_id,
        from_cache: false,
    })
}

pub async fn start_post_effect_run_multi<R, A>(
    runtime: R,
    ai: A,
    args: StartPostEffectRunMultiArgs,
) -> Result<StartPostEffectRunResult, AppError>
where
    R: PostEffectRuntime,
    A: PostEffectAiClient,
{
    // 中止要求は run_id 単位。新 run 開始時に集合全体をリセットしない
    // (並走 run の中止要求を握り潰さないため)。clear は run 終端で行う。

    if args.scenes.is_empty() {
        return Err(anyhow::anyhow!("scenes が空です").into());
    }

    let effect_type = args.effect_type.as_str();
    let supported = matches!(
        effect_type,
        "consistency"
            | "intra_scene_consistency"
            | "typo_detection"
            | "review"
            | "meta_structure"
            | "timeline_consistency"
            | "impact_review"
    );
    if !supported {
        return Err(anyhow::anyhow!("effect_type '{}' は未実装です", effect_type).into());
    }
    if effect_type == "impact_review" && args.source_guard.is_none() {
        return Err(anyhow::anyhow!("source_guard is required for impact_review").into());
    }
    let guarded_consistency_scope = effect_type == "consistency"
        && matches!(args.scope_type.as_str(), "folder" | "project");
    if effect_type != "impact_review" && !guarded_consistency_scope && args.source_guard.is_some() {
        return Err(anyhow::anyhow!(
            "source_guard is only supported for impact_review or multi consistency"
        )
        .into());
    }
    if effect_type == "impact_review" && args.prompt_version != IMPACT_REVIEW_PROMPT_VERSION {
        tracing::warn!(
            "prompt_version mismatch: got '{}', expected '{}'",
            args.prompt_version,
            IMPACT_REVIEW_PROMPT_VERSION
        );
    }

    let runtime = runtime.pin_database()?;

    // XPROJ fail-closed: 1件でも別project / 不明sceneなら、cache照合・running INSERT・
    // AI開始のいずれよりも前に同期rejectする。
    ensure_multi_scenes_belong_to_project(&runtime, &args.project_id, &args.scenes)?;

    // Capture visibility before acceptance for guarded consistency and impact review.
    let impact_baseline = if args.source_guard.is_some() || effect_type == "consistency" {
        read_codex_visibility(&runtime, &args.project_id)
    } else {
        Ok(CodexVisibility::default())
    };

    // キャッシュチェック + running 行 INSERT (ensure_post_effect_run に集約)
    let run_id = match ensure_post_effect_run(
        &runtime,
        &args.project_id,
        &args.effect_type,
        &args.scope_type,
        args.scope_target_id.as_deref(),
        &args.model,
        &args.prompt_version,
        &args.input_hash,
        args.source_guard.as_ref(),
    )? {
        EnsureRunOutcome::Cached(existing_id) => {
            let database = runtime
                .pinned_database()
                .context("post-effect cache audit requires pinned start database")?;
            let operation_id = format!("post-effect-cache-{}", Uuid::new_v4());
            let scene_id = args.scope_target_id.as_deref().unwrap_or_default();
            let context = post_effect_audit_context(
                &database,
                &args.project_id,
                &existing_id,
                scene_id,
                Some(operation_id),
            )?;
            append_post_effect_non_execution(
                database,
                context,
                "execution.cache_hit",
                "completed_run_reused",
                None,
                serde_json::json!({
                    "requestedModel": args.model,
                    "modelOverride": args.model_override,
                    "providerOverride": args.provider_override,
                    "apiVariantOverride": args.api_variant_override,
                    "endpointIdOverride": args.endpoint_id_override,
                    "inputHash": args.input_hash,
                    "promptVersion": args.prompt_version,
                    "effectType": args.effect_type,
                    "sceneCount": args.scenes.len(),
                }),
            )?;
            return Ok(StartPostEffectRunResult {
                run_id: existing_id,
                from_cache: true,
            });
        }
        EnsureRunOutcome::Created(run_id) => run_id,
    };
    runtime.bind_abort_database(&run_id);

    let project_id = args.project_id.clone();
    let effect = args.effect_type.clone();
    let scenes = args.scenes;
    let system_prompt = args.system_prompt.clone();
    let model_override = args.model_override.clone();
    let prov = RoleProviderOverride {
        provider: args.provider_override.clone(),
        api_variant: args.api_variant_override.clone(),
        endpoint_id: args.endpoint_id_override.clone(),
    };
    let rid = run_id.clone();

    tokio::task::spawn(async move {
        let runtime_clone = runtime.clone();
        let rid_clone = rid.clone();
        let join = tokio::task::spawn(async move {
            run_multi_task(
                runtime,
                ai,
                rid,
                project_id,
                effect,
                scenes,
                system_prompt,
                model_override,
                prov,
                impact_baseline,
            )
            .await;
        })
        .await;
        if let Err(join_err) = join {
            tracing::error!(run_id = %rid_clone, error = %join_err, "[post_effect] run_multi_task join failed");
            let msg = if join_err.is_panic() {
                format!("post-effect multi タスクが panic しました: {join_err}")
            } else {
                format!("post-effect multi タスクが異常終了しました: {join_err}")
            };
            finish_failure(&runtime_clone, &rid_clone, &msg);
        }
        // run の全終端（正常完了 / 部分失敗 / エラー / 中止、および
        // run_multi_task が panic して join が Err のパス）を集約する単一出口。
        // ここで clear すれば run_id が中止レジストリに残り続けるリークを防げる。
        runtime_clone.clear_abort(&rid_clone);
    });

    Ok(StartPostEffectRunResult {
        run_id,
        from_cache: false,
    })
}

pub fn abort_post_effect_run<R: PostEffectRuntime>(
    runtime: &R,
    run_id: &str,
    project_id: &str,
) -> Result<(), AppError> {
    // DB の所有権+running CASが取れたときだけ registry を立てる。これにより
    // cross-project run の停止と、terminal/cache runへのlate abortリークを防ぐ。
    runtime.request_abort_if(run_id, |bound_db| {
        match bound_db {
            // start 時に bind 済みなら workspace switch 後も開始元 DB を cancel。
            Some(db) => cancel_running(db, run_id, project_id),
            // 移行前/手動seed run は現在 workspace 上で従来どおり照合する。
            None => runtime.with_db(|db| Ok(cancel_running(db, run_id, project_id)?)),
        }
    })?;
    Ok(())
}

fn cancel_running(db: &Database, run_id: &str, project_id: &str) -> Result<bool, AppError> {
    Ok(db.with_conn(|conn| {
        let changed = conn.execute(
            "UPDATE post_effect_runs
                        SET status = 'cancelled', completed_at = datetime('now')
                      WHERE id = ? AND project_id = ? AND status = 'running'",
            params![run_id, project_id],
        )?;
        Ok(changed == 1)
    })?)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod runtime_contract_tests {
    mod dispatch_tests;

    use super::*;
    use grimodex_db::WorkspaceAuthority;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    const PROJECT: &str = "default-project";
    const OTHER_PROJECT: &str = "other-project";

    #[derive(Clone)]
    struct FakeRuntime {
        after_db: Option<fn(&Self)>,
        db: PinnedWorkspaceDb,
        events: Arc<Mutex<Vec<(String, Value)>>>,
        aborts: PostEffectAbortRegistry,
    }

    impl PostEffectRuntime for FakeRuntime {
        fn pin_database(&self) -> Result<Self, AppError> {
            Ok(self.clone())
        }

        fn pinned_database(&self) -> Option<PinnedWorkspaceDb> {
            Some(Arc::clone(&self.db))
        }

        fn with_db<T, F>(&self, f: F) -> Result<T, AppError>
        where
            F: FnOnce(&Database) -> anyhow::Result<T>,
        {
            let result = f(&self.db)?;
            if let Some(after_db) = self.after_db {
                after_db(self);
            }
            Ok(result)
        }

        fn emit(&self, channel: &str, payload: Value) {
            self.events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push((channel.to_string(), payload));
        }

        fn abort_registry(&self) -> &PostEffectAbortRegistry {
            &self.aborts
        }
    }

    /// workspace 切替競合を再現する runtime。`active` は shell の現在 workspace、
    /// `pinned` は start が worker 全体へ束縛した DB。command側 clone は None のまま
    /// active B を見る一方、worker側 clone は A を保持する状況を再現できる。
    #[derive(Clone)]
    struct SwitchingRuntime {
        active: Arc<Mutex<PinnedWorkspaceDb>>,
        pinned: Option<PinnedWorkspaceDb>,
        events: Arc<Mutex<Vec<(String, Value)>>>,
        aborts: PostEffectAbortRegistry,
    }

    #[derive(Clone)]
    struct FailingRuntime {
        events: Arc<Mutex<Vec<(String, Value)>>>,
        aborts: PostEffectAbortRegistry,
    }

    impl PostEffectRuntime for FailingRuntime {
        fn pin_database(&self) -> Result<Self, AppError> {
            Err(AppError::NoWorkspace)
        }

        fn pinned_database(&self) -> Option<PinnedWorkspaceDb> {
            None
        }

        fn with_db<T, F>(&self, _f: F) -> Result<T, AppError>
        where
            F: FnOnce(&Database) -> anyhow::Result<T>,
        {
            Err(AppError::NoWorkspace)
        }

        fn emit(&self, channel: &str, payload: Value) {
            self.events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push((channel.to_string(), payload));
        }

        fn abort_registry(&self) -> &PostEffectAbortRegistry {
            &self.aborts
        }
    }

    impl PostEffectRuntime for SwitchingRuntime {
        fn pin_database(&self) -> Result<Self, AppError> {
            let db = Arc::clone(
                &self
                    .active
                    .lock()
                    .unwrap_or_else(|error| error.into_inner()),
            );
            Ok(Self {
                active: Arc::clone(&self.active),
                pinned: Some(db),
                events: Arc::clone(&self.events),
                aborts: self.aborts.clone(),
            })
        }

        fn pinned_database(&self) -> Option<PinnedWorkspaceDb> {
            self.pinned.as_ref().map(Arc::clone)
        }

        fn with_db<T, F>(&self, f: F) -> Result<T, AppError>
        where
            F: FnOnce(&Database) -> anyhow::Result<T>,
        {
            let db = match &self.pinned {
                Some(db) => Arc::clone(db),
                None => Arc::clone(
                    &self
                        .active
                        .lock()
                        .unwrap_or_else(|error| error.into_inner()),
                ),
            };
            Ok(f(&db)?)
        }

        fn emit(&self, channel: &str, payload: Value) {
            self.events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push((channel.to_string(), payload));
        }

        fn abort_registry(&self) -> &PostEffectAbortRegistry {
            &self.aborts
        }
    }

    #[derive(Clone, Default)]
    struct FakeAi {
        calls: Arc<AtomicUsize>,
    }

    fn fake_audit_route(model: &str) -> PostEffectAiResolvedRoute {
        PostEffectAiResolvedRoute {
            provider: "test".to_string(),
            model: model.to_string(),
            api_variant: None,
            endpoint_id: None,
            endpoint_host: Some("test.invalid".to_string()),
            ..Default::default()
        }
    }

    impl PostEffectAiClient for FakeAi {
        fn resolve_audit_route(
            &self,
            _request: &PostEffectAiRequest<'_>,
        ) -> PostEffectAiResolvedRoute {
            fake_audit_route("fake")
        }

        fn call<'a>(
            &'a self,
            _request: PostEffectAiRequest<'a>,
        ) -> Pin<Box<dyn Future<Output = anyhow::Result<PostEffectAiOutput>> + Send + 'a>> {
            Box::pin(async move {
                self.calls.fetch_add(1, Ordering::SeqCst);
                Ok(PostEffectAiOutput {
                    raw_response: r#"{"findings":[]}"#.to_string(),
                    detected_model: "fake".to_string(),
                })
            })
        }
    }

    #[derive(Clone, Default)]
    struct LiveFakeAi;

    impl PostEffectAiClient for LiveFakeAi {
        fn resolve_audit_route(
            &self,
            _request: &PostEffectAiRequest<'_>,
        ) -> PostEffectAiResolvedRoute {
            fake_audit_route("live-model")
        }

        fn call<'a>(
            &'a self,
            _request: PostEffectAiRequest<'a>,
        ) -> Pin<Box<dyn Future<Output = anyhow::Result<PostEffectAiOutput>> + Send + 'a>> {
            Box::pin(async move {
                Ok(PostEffectAiOutput {
                    raw_response: r#"{"comments":[{"content":"気になる！","found_text":"本文","found_context":"本文"}]}"#.to_string(),
                    detected_model: "live-model".to_string(),
                })
            })
        }
    }

    #[derive(Clone, Default)]
    struct GatedAi {
        entered: Arc<Notify>,
        release: Arc<Notify>,
    }

    impl PostEffectAiClient for GatedAi {
        fn resolve_audit_route(
            &self,
            _request: &PostEffectAiRequest<'_>,
        ) -> PostEffectAiResolvedRoute {
            fake_audit_route("fake")
        }

        fn call<'a>(
            &'a self,
            _request: PostEffectAiRequest<'a>,
        ) -> Pin<Box<dyn Future<Output = anyhow::Result<PostEffectAiOutput>> + Send + 'a>> {
            Box::pin(async move {
                self.entered.notify_one();
                self.release.notified().await;
                Ok(PostEffectAiOutput {
                    raw_response: r#"{"findings":[]}"#.to_string(),
                    detected_model: "fake".to_string(),
                })
            })
        }
    }

    fn runtime() -> FakeRuntime {
        let db = seeded_db();
        FakeRuntime {
            after_db: None,
            db,
            events: Arc::new(Mutex::new(Vec::new())),
            aborts: PostEffectAbortRegistry::new(),
        }
    }

    fn current_schema_runtime() -> FakeRuntime {
        let db = crate::test_support::current_schema_memory().expect("current-schema fixture");
        FakeRuntime {
            after_db: None,
            db: seed_and_pin_database(db),
            events: Arc::new(Mutex::new(Vec::new())),
            aborts: PostEffectAbortRegistry::new(),
        }
    }

    fn seeded_db() -> PinnedWorkspaceDb {
        let db = Database::new(Path::new(":memory:")).expect("in-memory db");
        db.migrate().expect("migrate");
        seed_and_pin_database(db)
    }

    fn seed_and_pin_database(db: Database) -> PinnedWorkspaceDb {
        let path =
            std::env::temp_dir().join(format!("grimodex-post-effect-{}", uuid::Uuid::new_v4()));
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title, language, created_at, updated_at)
                 VALUES (?, 'Other', 'ja', datetime('now'), datetime('now'))",
                params![OTHER_PROJECT],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, sort_order, created_at, updated_at)
                 VALUES
                    ('scene-own', ?, 'scene', 'Own', 'a0', datetime('now'), datetime('now')),
                    ('scene-other', ?, 'scene', 'Other', 'a0', datetime('now'), datetime('now'))",
                params![PROJECT, OTHER_PROJECT],
            )?;
            Ok(())
        })
        .expect("seed");
        WorkspaceAuthority::from_database_for_test(db, path).expect("authority")
    }

    fn switching_runtime(db: PinnedWorkspaceDb) -> SwitchingRuntime {
        SwitchingRuntime {
            active: Arc::new(Mutex::new(db)),
            pinned: None,
            events: Arc::new(Mutex::new(Vec::new())),
            aborts: PostEffectAbortRegistry::new(),
        }
    }

    fn single_args(target: &str, input_hash: &str) -> StartPostEffectRunArgs {
        StartPostEffectRunArgs {
            project_id: PROJECT.to_string(),
            effect_type: "review".to_string(),
            scope_type: "scene".to_string(),
            scope_target_id: Some(target.to_string()),
            model: "audit-model".to_string(),
            model_override: None,
            provider_override: None,
            api_variant_override: None,
            endpoint_id_override: None,
            prompt_version: REVIEW_PROMPT_VERSION.to_string(),
            input_hash: input_hash.to_string(),
            source_guard: None,
            codex_payload_json: "[]".to_string(),
            scene_text: "本文".to_string(),
            system_prompt: "review".to_string(),
            persona: None,
            live: false,
        }
    }

    fn multi_args(scene_id: &str) -> StartPostEffectRunMultiArgs {
        StartPostEffectRunMultiArgs {
            project_id: PROJECT.to_string(),
            effect_type: "timeline_consistency".to_string(),
            scope_type: "project".to_string(),
            scope_target_id: None,
            model: "audit-model".to_string(),
            model_override: None,
            provider_override: None,
            api_variant_override: None,
            endpoint_id_override: None,
            prompt_version: "timeline_v1".to_string(),
            input_hash: "multi-hash".to_string(),
            source_guard: None,
            scenes: vec![ScenePayload {
                scene_id: scene_id.to_string(),
                codex_payload_json: "[]".to_string(),
                scene_text: "本文".to_string(),
            }],
            system_prompt: "timeline".to_string(),
        }
    }

    fn insert_run(runtime: &FakeRuntime, id: &str, status: &str, input_hash: &str) {
        runtime
            .with_db(|db| {
                db.with_conn(|conn| {
                    conn.execute(
                        "INSERT INTO post_effect_runs
                            (id, project_id, effect_type, scope_type, scope_target_id,
                             model, prompt_version, input_hash, status, started_at, completed_at)
                         VALUES (?, ?, 'review', 'scene', 'scene-own',
                                 'audit-model', ?, ?, ?, datetime('now'),
                                 CASE WHEN ? = 'running' THEN NULL ELSE datetime('now') END)",
                        params![
                            id,
                            PROJECT,
                            REVIEW_PROMPT_VERSION,
                            input_hash,
                            status,
                            status
                        ],
                    )?;
                    Ok(())
                })
            })
            .expect("insert run");
    }

    fn source_guard(db: &Database) -> SqliteSourceRevisionGuard {
        let clock = db.with_conn(read_db_clock).expect("read write clock");
        SqliteSourceRevisionGuard {
            _kind: SqliteSourceRevisionKind::SqliteWriteClockV1,
            expected_lineage: clock.lineage,
            expected_seq: clock.seq.to_string(),
        }
    }

    fn insert_impact_cache(runtime: &FakeRuntime, input_hash: &str) {
        runtime
            .with_db(|db| {
                db.with_conn(|conn| {
                    conn.execute(
                        "INSERT INTO post_effect_runs
                            (id, project_id, effect_type, scope_type,
                             model, prompt_version, input_hash, status,
                             started_at, completed_at)
                         VALUES ('impact-cache', ?, 'impact_review', 'project',
                                 'audit-model', ?, ?, 'completed',
                                 datetime('now'), datetime('now'))",
                        params![PROJECT, IMPACT_REVIEW_PROMPT_VERSION, input_hash],
                    )?;
                    Ok(())
                })
            })
            .expect("insert impact cache");
    }

    fn run_status(runtime: &FakeRuntime, id: &str) -> String {
        runtime
            .with_db(|db| {
                db.with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT status FROM post_effect_runs WHERE id = ?",
                        params![id],
                        |row| row.get(0),
                    )?)
                })
            })
            .expect("run status")
    }

    fn run_count(runtime: &FakeRuntime) -> i64 {
        runtime
            .with_db(|db| {
                db.with_conn(|conn| {
                    Ok(
                        conn.query_row("SELECT COUNT(*) FROM post_effect_runs", [], |row| {
                            row.get(0)
                        })?,
                    )
                })
            })
            .expect("run count")
    }

    fn event_channels(runtime: &FakeRuntime) -> Vec<String> {
        runtime
            .events
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .map(|(channel, _)| channel.clone())
            .collect()
    }

    fn db_run_status(db: &Database, run_id: &str) -> Option<String> {
        db.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT status FROM post_effect_runs WHERE id = ?",
                    params![run_id],
                    |row| row.get(0),
                )
                .optional()?)
        })
        .expect("query run status")
    }

    async fn wait_for_terminal(db: &Database, run_id: &str) {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if matches!(
                    db_run_status(db, run_id).as_deref(),
                    Some("completed" | "failed" | "cancelled")
                ) {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("worker reaches terminal state");
    }

    async fn wait_for_event(runtime: &SwitchingRuntime, channel: &str) {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if runtime
                    .events
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .iter()
                    .any(|(actual, _)| actual == channel)
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("worker emits terminal event");
    }

    async fn wait_for_abort_clear(runtime: &SwitchingRuntime, run_id: &str) {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while runtime.is_aborted(run_id) {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("worker clears abort state");
    }

    #[tokio::test]
    async fn single_cross_project_target_rejects_before_insert_or_ai() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let error = start_post_effect_run(
            runtime.clone(),
            ai.clone(),
            single_args("scene-other", "xproj"),
        )
        .await
        .expect_err("cross-project target must fail");
        assert!(error.to_string().contains("does not belong to project"));
        assert_eq!(run_count(&runtime), 0);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
        assert!(event_channels(&runtime).is_empty());
    }

    #[tokio::test]
    async fn live_pseudo_comment_is_persisted_with_live_metadata_before_partial() {
        let runtime = current_schema_runtime();
        let prov = RoleProviderOverride::default();
        runtime
            .with_db(|db| {
                db.with_conn(|conn| {
                    conn.execute(
                        "INSERT INTO post_effect_runs
                            (id, project_id, effect_type, scope_type, scope_target_id,
                             model, prompt_version, input_hash, status, started_at)
                         VALUES ('live-run', ?, 'pseudo_comment', 'scene', 'scene-own',
                                 'live-model', ?, 'live-input', 'running', datetime('now'))",
                        params![PROJECT, LIVE_PSEUDO_COMMENT_PROMPT_VERSION],
                    )?;
                    Ok(())
                })
            })
            .expect("insert live run");

        let count = process_live_pseudo_comment_scene(
            &runtime,
            &LiveFakeAi,
            "live-run",
            PROJECT,
            "scene-own",
            "本文",
            "live reader",
            Some("一般読者"),
            None,
            &prov,
            |_, _| {},
        )
        .await
        .expect("live comments should be saved");

        assert_eq!(count, 1);
        let row = runtime
            .with_db(|db| {
                db.with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT category, run_id, text_snapshot, content, metadata
                           FROM post_effect_annotations
                          WHERE run_id = 'live-run'",
                        [],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, Option<String>>(2)?,
                                row.get::<_, String>(3)?,
                                row.get::<_, String>(4)?,
                            ))
                        },
                    )?)
                })
            })
            .expect("load live annotation");
        assert_eq!(row.0, "pseudo_comment");
        assert_eq!(row.1, "live-run");
        assert_eq!(row.2.as_deref(), Some("本文"));
        assert_eq!(row.3, "気になる！");
        assert!(row.4.contains("\"live\":true"));
        assert!(row.4.contains("\"detected_by_model\":\"live-model\""));
        assert_eq!(event_channels(&runtime), vec!["post_effect:partial"]);
    }

    #[tokio::test]
    async fn single_impact_run_is_rejected_without_the_guarded_multi_contract() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let mut args = single_args("scene-own", "impact-single");
        args.effect_type = "impact_review".to_string();
        args.prompt_version = IMPACT_REVIEW_PROMPT_VERSION.to_string();

        let error = start_post_effect_run(runtime.clone(), ai.clone(), args)
            .await
            .expect_err("single impact path has no source guard");

        assert!(error
            .to_string()
            .contains("requires start_post_effect_run_multi with source_guard"));
        assert_eq!(run_count(&runtime), 0);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn multi_cross_project_scene_rejects_before_insert_or_ai() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let error =
            start_post_effect_run_multi(runtime.clone(), ai.clone(), multi_args("scene-other"))
                .await
                .expect_err("cross-project scene must fail");
        assert!(error.to_string().contains("does not belong to project"));
        assert_eq!(run_count(&runtime), 0);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
        assert!(event_channels(&runtime).is_empty());
    }

    #[tokio::test]
    async fn source_guard_is_rejected_for_non_impact_multi_run() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let mut args = multi_args("scene-own");
        args.source_guard = Some(source_guard(runtime.db.db()));

        let error = start_post_effect_run_multi(runtime.clone(), ai.clone(), args)
            .await
            .expect_err("non-impact guard must fail");

        assert!(error
            .to_string()
            .contains("only supported for impact_review or multi consistency"));
        assert_eq!(run_count(&runtime), 0);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn source_guard_is_accepted_for_project_consistency_multi_run() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let mut args = multi_args("scene-own");
        args.effect_type = "consistency".to_string();
        args.scope_type = "project".to_string();
        args.source_guard = Some(source_guard(runtime.db.db()));

        let started = start_post_effect_run_multi(runtime.clone(), ai, args)
            .await
            .expect("multi consistency accepts matching source guard");

        assert!(!started.run_id.is_empty());
        assert_eq!(run_count(&runtime), 1);
    }

    #[test]
    fn source_guard_is_accepted_for_project_consistency_multi_run_via_ensure() {
        let runtime = current_schema_runtime();
        let mut args = multi_args("scene-own");
        args.effect_type = "consistency".to_string();
        args.scope_type = "project".to_string();
        args.source_guard = Some(source_guard(runtime.db.db()));

        let outcome = ensure_post_effect_run(
            &runtime,
            PROJECT,
            "consistency",
            "project",
            None,
            "audit-model",
            "consistency_v1.4",
            "consistency-guard-match",
            args.source_guard.as_ref(),
        )
        .expect("matching consistency guard is accepted");

        assert!(matches!(outcome, EnsureRunOutcome::Created(_)));
        assert_eq!(run_count(&runtime), 1);
    }

    #[tokio::test]
    async fn source_guard_is_accepted_for_folder_consistency_multi_run() {
        let runtime = current_schema_runtime();
        let mut args = multi_args("scene-own");
        args.effect_type = "consistency".to_string();
        args.scope_type = "folder".to_string();
        args.scope_target_id = Some("scene-own".to_string());
        args.source_guard = Some(source_guard(runtime.db.db()));

        args.input_hash = "folder-consistency-guard-match".to_string();
        let started = start_post_effect_run_multi(runtime.clone(), FakeAi::default(), args)
            .await
            .expect("matching folder consistency guard is accepted through multi start");

        assert!(!started.run_id.is_empty());
        assert_eq!(run_count(&runtime), 1);
    }

    #[tokio::test]
    async fn source_guard_behavior_for_single_consistency_run() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let mut args = single_args("scene-own", "single-guard");
        args.effect_type = "consistency".to_string();
        args.source_guard = Some(source_guard(runtime.db.db()));

        let error = start_post_effect_run(runtime.clone(), ai.clone(), args)
            .await
            .expect_err("single consistency cannot use a source guard");

        assert!(error.to_string().contains("only supported"));
        assert_eq!(run_count(&runtime), 0);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn stale_source_guard_rejects_project_consistency_before_run_creation() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let guard = source_guard(runtime.db.db());
        runtime
            .with_db(|db| {
                db.execute(
                    "UPDATE projects SET title = 'changed' WHERE id = ?",
                    &[Value::String(PROJECT.to_string())],
                    "run",
                )?;
                Ok(())
            })
            .expect("mutate source");
        let mut args = multi_args("scene-own");
        args.effect_type = "consistency".to_string();
        args.source_guard = Some(guard);

        let error = start_post_effect_run_multi(runtime.clone(), ai.clone(), args)
            .await
            .expect_err("stale project consistency guard must be rejected");

        assert!(error.to_string().contains(IMPACT_SOURCE_CHANGED_MARKER));
        assert_eq!(run_count(&runtime), 0);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn source_guard_is_rejected_for_scene_consistency_multi_run() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let mut args = multi_args("scene-own");
        args.effect_type = "consistency".to_string();
        args.scope_type = "scene".to_string();
        args.source_guard = Some(source_guard(runtime.db.db()));

        let error = start_post_effect_run_multi(runtime.clone(), ai.clone(), args)
            .await
            .expect_err("scene consistency cannot use a source guard");

        assert!(error.to_string().contains("only supported"));
        assert_eq!(run_count(&runtime), 0);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn source_guard_is_required_for_impact_multi_run() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let mut args = multi_args("scene-own");
        args.effect_type = "impact_review".to_string();
        args.prompt_version = IMPACT_REVIEW_PROMPT_VERSION.to_string();

        let error = start_post_effect_run_multi(runtime.clone(), ai.clone(), args)
            .await
            .expect_err("impact run without a source guard must fail");

        assert!(error
            .to_string()
            .contains("source_guard is required for impact_review"));
        assert_eq!(run_count(&runtime), 0);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn completed_cache_hit_does_not_call_ai_or_emit() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        insert_run(&runtime, "cached", "completed", "cache-hash");
        let result = start_post_effect_run(
            runtime.clone(),
            ai.clone(),
            single_args("scene-own", "cache-hash"),
        )
        .await
        .expect("cache hit");
        assert!(result.from_cache);
        assert_eq!(result.run_id, "cached");
        assert_eq!(run_count(&runtime), 1);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
        assert!(event_channels(&runtime).is_empty());
        let audit = runtime
            .db
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .expect("read cache-hit audit");
        assert_eq!(
            audit
                .events
                .iter()
                .map(|event| event.event_type.as_str())
                .collect::<Vec<_>>(),
            vec!["execution.started", "execution.cache_hit"]
        );
        assert_eq!(audit.events[1].payload["modelDispatched"], false);
        assert_eq!(audit.events[1].payload["relatedRunId"], "cached");
        assert_eq!(audit.events[1].payload["captureState"], "partial");
        assert_eq!(
            audit.events[1].payload["limitations"][0],
            "cache-source-execution-unavailable"
        );
    }

    #[tokio::test]
    async fn empty_multi_scene_is_audited_as_skipped_without_dispatch() {
        let runtime = current_schema_runtime();
        let ai = FakeAi::default();
        let mut args = multi_args("scene-own");
        args.scenes[0].scene_text = "  \n".to_string();

        let result = start_post_effect_run_multi(runtime.clone(), ai.clone(), args)
            .await
            .expect("start empty-scene run");
        wait_for_terminal(&runtime.db, &result.run_id).await;

        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
        let audit = runtime
            .db
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .expect("read skipped audit");
        let skipped = audit
            .events
            .iter()
            .find(|event| event.event_type == "execution.skipped")
            .expect("skipped event");
        assert_eq!(skipped.payload["sceneId"], "scene-own");
        assert_eq!(skipped.payload["modelDispatched"], false);
        assert_eq!(skipped.payload["reason"], "empty_scene");
    }

    const CODEX_PAIR: &str = r#"[ {"name":"Alpha","id":"x"}, {"name":"Beta","id":"y"} ]"#;
    const ONLY_Y: &str = r#"[{"name":"Beta","id":"y"}]"#;
    const RENAME_PHASES: &str = "ALTER TABLE codex_entry_phases RENAME TO saved_phases";

    fn consistency_sql(db: &Database, sql: &str) {
        db.with_conn(|conn| Ok(conn.execute_batch(sql)?)).unwrap();
    }

    fn consistency_runtime() -> FakeRuntime {
        let runtime = current_schema_runtime();
        insert_run(&runtime, "pair", "running", "pair-hash");
        consistency_sql(
            &runtime.db,
            "UPDATE post_effect_runs SET effect_type = 'consistency', scope_type = 'project',
                scope_target_id = NULL, prompt_version = 'consistency_v1.4' WHERE id = 'pair';
             INSERT INTO tree_nodes (id, project_id, node_type, sort_order)
                VALUES ('scene-next', 'default-project', 'scene', 'a1'),
                       ('scene-last', 'default-project', 'scene', 'a2');
             INSERT INTO codex_entries (id, project_id, type, name) VALUES
                ('x', 'default-project', 'character', 'Alpha'),
                ('y', 'default-project', 'character', 'Beta');
             INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, context_mode_override)
                VALUES ('initial', 'x', 'scene-own', 'mentioned');",
        );
        runtime
    }

    #[derive(Clone)]
    struct SceneAi {
        db: PinnedWorkspaceDb,
        first_change: &'static str,
        response: &'static str,
        sent: Arc<Mutex<Vec<String>>>,
    }

    impl PostEffectAiClient for SceneAi {
        fn resolve_audit_route(&self, _: &PostEffectAiRequest<'_>) -> PostEffectAiResolvedRoute {
            fake_audit_route("fake")
        }

        fn call<'a>(&'a self, request: PostEffectAiRequest<'a>) -> PostEffectAiCallFuture<'a> {
            Box::pin(async move {
                let mut sent = self.sent.lock().unwrap();
                sent.push(request.codex_content.unwrap().to_owned());
                if sent.len() == 1 {
                    consistency_sql(&self.db, self.first_change);
                }
                Ok(PostEffectAiOutput {
                    raw_response: self.response.into(),
                    detected_model: "fake".into(),
                })
            })
        }
    }

    async fn consistency_pair<const N: usize>(
        runtime: &impl PostEffectRuntime,
        run_id: &str,
        first_change: &'static str,
        payloads: [&str; N],
    ) -> Vec<String> {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let ai = SceneAi {
            db: runtime.pinned_database().unwrap(),
            first_change,
            response: r#"{"violations":[]}"#,
            sent: sent.clone(),
        };
        let scenes = ["scene-own", "scene-next", "scene-last"]
            .into_iter()
            .zip(payloads)
            .map(|(id, payload)| ScenePayload {
                scene_id: id.into(),
                codex_payload_json: payload.into(),
                scene_text: id.into(),
            })
            .collect();
        run_multi_task(
            runtime.clone(),
            ai,
            run_id.into(),
            PROJECT.into(),
            "consistency".into(),
            scenes,
            "consistency".into(),
            None,
            RoleProviderOverride::default(),
            read_codex_visibility(runtime, PROJECT),
        )
        .await;
        Arc::try_unwrap(sent).unwrap().into_inner().unwrap()
    }

    async fn consistency_after(sql: &'static str) -> Vec<String> {
        consistency_pair(&consistency_runtime(), "pair", sql, [CODEX_PAIR; 2]).await
    }

    const HIDE_X: &str = "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'x'";

    mod parallel_scenes {
        use super::*;
        use tokio::sync::{mpsc, oneshot};

        const IDS: [&str; 6] = [
            "scene-own",
            "scene-next",
            "scene-last",
            "scene-4",
            "scene-5",
            "scene-6",
        ];

        struct Call {
            scene: String,
            codex: String,
            reply: oneshot::Sender<anyhow::Result<()>>,
            returned: oneshot::Receiver<()>,
        }

        impl Call {
            async fn finish(self, result: anyhow::Result<()>) {
                self.reply.send(result).unwrap();
                self.returned.await.unwrap();
            }
        }

        #[derive(Clone)]
        struct DelayedAi {
            calls: mpsc::UnboundedSender<Call>,
            active: Arc<AtomicUsize>,
            peak: Arc<AtomicUsize>,
            hide_after_first: Option<PinnedWorkspaceDb>,
        }

        impl PostEffectAiClient for DelayedAi {
            fn resolve_audit_route(
                &self,
                _: &PostEffectAiRequest<'_>,
            ) -> PostEffectAiResolvedRoute {
                fake_audit_route("fake")
            }

            fn call<'a>(&'a self, request: PostEffectAiRequest<'a>) -> PostEffectAiCallFuture<'a> {
                Box::pin(async move {
                    let active = self.active.fetch_add(1, Ordering::SeqCst) + 1;
                    self.peak.fetch_max(active, Ordering::SeqCst);
                    let (reply, wait) = oneshot::channel();
                    let (ack, returned) = oneshot::channel();
                    self.calls
                        .send(Call {
                            scene: request.scene_content.into(),
                            codex: request.codex_content.unwrap().into(),
                            reply,
                            returned,
                        })
                        .unwrap();
                    if request.scene_content == "scene-own" {
                        if let Some(db) = &self.hide_after_first {
                            consistency_sql(db, HIDE_X);
                        }
                    }
                    let result = wait.await.unwrap();
                    self.active.fetch_sub(1, Ordering::SeqCst);
                    ack.send(()).unwrap();
                    result?;
                    Ok(PostEffectAiOutput {
                        raw_response: r#"{"violations":[],"judgments":[{"found_text":"scene","reason":"確認"}]}"#.into(),
                        detected_model: "fake".into(),
                    })
                })
            }
        }

        struct Run {
            runtime: FakeRuntime,
            calls: mpsc::UnboundedReceiver<Call>,
            peak: Arc<AtomicUsize>,
            worker: tokio::task::JoinHandle<()>,
        }

        impl Run {
            fn start(effect: &str, count: usize, setup: &str, empty_second: bool) -> Self {
                Self::start_with(detail_runtime(), effect, count, setup, empty_second)
            }

            fn start_with(
                runtime: FakeRuntime,
                effect: &str,
                count: usize,
                setup: &str,
                empty_second: bool,
            ) -> Self {
                consistency_sql(
                    &runtime.db,
                    "INSERT INTO tree_nodes (id, project_id, node_type, sort_order) VALUES
                    ('scene-4', 'default-project', 'scene', 'a3'),
                    ('scene-5', 'default-project', 'scene', 'a4'),
                    ('scene-6', 'default-project', 'scene', 'a5')",
                );
                if effect == "impact_review" {
                    consistency_sql(&runtime.db, "UPDATE post_effect_runs SET effect_type = 'impact_review' WHERE id = 'pair'");
                }
                consistency_sql(&runtime.db, setup);
                let (tx, calls) = mpsc::unbounded_channel();
                let peak = Arc::new(AtomicUsize::new(0));
                let ai = DelayedAi {
                    calls: tx,
                    active: Arc::default(),
                    peak: peak.clone(),
                    hide_after_first: (effect == "consistency").then(|| runtime.db.clone()),
                };
                let scenes = IDS[..count]
                    .iter()
                    .map(|&id| ScenePayload {
                        scene_id: id.into(),
                        scene_text: if empty_second && id == "scene-next" {
                            String::new()
                        } else {
                            id.into()
                        },
                        codex_payload_json: if effect == "consistency" {
                            CODEX_PAIR
                        } else {
                            IMPACT_DIFF
                        }
                        .into(),
                    })
                    .collect();
                let worker = tokio::spawn(run_multi_task(
                    runtime.clone(),
                    ai,
                    "pair".into(),
                    PROJECT.into(),
                    effect.into(),
                    scenes,
                    "test".into(),
                    None,
                    RoleProviderOverride::default(),
                    read_codex_visibility(&runtime, PROJECT),
                ));
                Self {
                    runtime,
                    calls,
                    peak,
                    worker,
                }
            }

            async fn next(&mut self, expected: &str) -> Call {
                let call =
                    tokio::time::timeout(std::time::Duration::from_secs(3), self.calls.recv())
                        .await
                        .expect("別の応答を待たずに送信する")
                        .unwrap();
                assert_eq!(call.scene, expected);
                call
            }

            async fn join(&mut self) {
                tokio::time::timeout(std::time::Duration::from_secs(3), &mut self.worker)
                    .await
                    .expect("追加の送信を待たずに終端する")
                    .unwrap();
                assert!(self.calls.recv().await.is_none());
            }

            fn saved(&self) -> Vec<String> {
                self.runtime.db.with_conn(|conn| {
                    let mut stmt = conn.prepare("SELECT scene_id FROM post_effect_annotations WHERE run_id = 'pair' ORDER BY rowid")?;
                    let rows = stmt.query_map([], |row| row.get(0))?;
                    Ok(rows.collect::<rusqlite::Result<_>>()?)
                }).unwrap()
            }

            fn audited(&self, kind: &str) -> Vec<String> {
                self.runtime
                    .db
                    .read_ai_audit_snapshot(PROJECT, None, None, None)
                    .unwrap()
                    .events
                    .into_iter()
                    .filter(|e| e.event_type == kind)
                    .map(|e| e.payload["sceneId"].as_str().unwrap().into())
                    .collect()
            }
        }

        #[tokio::test]
        async fn saves_ready_prefix_while_later_scenes_are_in_flight() {
            let mut run = Run::start("impact_review", 6, "", false);
            let first = run.next(IDS[0]).await;
            let second = run.next(IDS[1]).await;
            let third = run.next(IDS[2]).await;
            let fourth = run.next(IDS[3]).await;
            // 次の枠が開いた時点で、親が直前の応答を回収済みと分かる。
            second.finish(Ok(())).await;
            let fifth = run.next(IDS[4]).await;
            assert!(run.saved().is_empty());
            first.finish(Ok(())).await;
            let sixth = run.next(IDS[5]).await;
            assert_eq!(run.saved(), IDS[..2]);
            for call in [sixth, fifth, fourth, third] {
                call.finish(Ok(())).await;
            }
            run.join().await;
            assert_eq!(run.saved(), IDS);
        }

        #[tokio::test]
        async fn abort_after_last_save_keeps_completed_run() {
            let mut runtime = detail_runtime();
            runtime.after_db = Some(|rt| {
                let saved: bool = rt.db.with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM post_effect_annotations WHERE run_id = 'pair')",
                        [],
                        |row| row.get(0),
                    )?)
                }).unwrap();
                if saved && db_run_status(&rt.db, "pair").as_deref() == Some("running") {
                    rt.aborts.request("pair");
                }
            });
            let mut run = Run::start_with(runtime, "impact_review", 1, "", false);
            run.next(IDS[0]).await.finish(Ok(())).await;
            run.join().await;
            assert!(run.runtime.is_aborted("pair"));
            assert_eq!(run_status(&run.runtime, "pair"), "completed");
            assert_eq!(
                event_channels(&run.runtime).last().unwrap(),
                "post_effect:done"
            );
        }

        #[tokio::test]
        async fn abort_after_visibility_read_prevents_dispatch() {
            let mut runtime = detail_runtime();
            runtime.after_db = Some(|rt| {
                // 開始通知後、最初の DB 操作は送信直前の公開設定の読み直し。
                if event_channels(rt) == ["post_effect:progress"] {
                    rt.aborts.request("pair");
                }
            });
            let mut run = Run::start_with(runtime, "impact_review", 1, "", false);
            run.join().await;
            assert_eq!(run.peak.load(Ordering::SeqCst), 0);
            assert_eq!(run.audited("execution.cancelled"), [IDS[0]]);
        }

        #[tokio::test]
        async fn unstarted_empty_scene_is_cancelled_not_skipped() {
            let runtime = detail_runtime();
            runtime.aborts.request("pair");
            let mut run = Run::start_with(runtime, "impact_review", 2, "", true);
            run.join().await;
            assert_eq!(run.audited("execution.cancelled"), IDS[..2]);
            assert!(run.audited("execution.skipped").is_empty());
        }

        #[tokio::test]
        async fn panic_payload_reaches_terminal_error() {
            let mut run = Run::start("impact_review", 2, "", false);
            let first = run.next(IDS[0]).await;
            run.next(IDS[1]).await.finish(Ok(())).await;
            drop(first.reply);
            run.join().await;
            assert_eq!(run.saved(), [IDS[1]]);
            let row = pair_row(&run.runtime);
            assert!(row["errorMessage"].as_str().unwrap().contains("RecvError"));
            let events = run.runtime.events.lock().unwrap();
            assert_eq!(events.last().unwrap().1["error"], row["errorMessage"]);
        }

        #[tokio::test]
        async fn consistency_rechecks_hidden_before_second_dispatch() {
            let mut run = Run::start("consistency", 5, "", false);
            let first = run.next("scene-own").await;
            let second = run.next("scene-next").await;
            let third = run.next("scene-last").await;
            let fourth = run.next("scene-4").await;
            assert_eq!(first.codex, CODEX_PAIR);
            assert_eq!(second.codex, ONLY_Y);
            consistency_sql(
                &run.runtime.db,
                "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'y'",
            );
            second.finish(Ok(())).await;
            let fifth = run.next("scene-5").await;
            assert_eq!(fourth.codex, ONLY_Y);
            assert_eq!(fifth.codex, "[]");
            for call in [fifth, fourth, third, first] {
                call.finish(Ok(())).await;
            }
            run.join().await;
            assert_eq!(run_status(&run.runtime, "pair"), "completed");
        }

        #[tokio::test]
        async fn four_slots_recheck_impact_when_a_slot_opens() {
            let mut run = Run::start("impact_review", 6, "", false);
            let first = run.next("scene-own").await;
            let second = run.next("scene-next").await;
            let third = run.next("scene-last").await;
            let fourth = run.next("scene-4").await;
            consistency_sql(
                &run.runtime.db,
                "UPDATE tree_nodes SET context_mode = 'suppress' WHERE id = 'scene-5'",
            );
            fourth.finish(Ok(())).await;
            let sixth = run.next("scene-6").await;
            for call in [sixth, third, second, first] {
                call.finish(Ok(())).await;
            }
            run.join().await;
            assert_eq!(run.peak.load(Ordering::SeqCst), 4);
            assert_eq!(run.audited("execution.skipped"), ["scene-5"]);
            assert_eq!(
                run.saved(),
                [
                    "scene-own",
                    "scene-next",
                    "scene-last",
                    "scene-4",
                    "scene-6"
                ]
            );
        }

        #[tokio::test]
        async fn reversed_responses_keep_annotation_and_failure_order() {
            let mut run = Run::start("impact_review", 4, "", false);
            let first = run.next("scene-own").await;
            let second = run.next("scene-next").await;
            let third = run.next("scene-last").await;
            run.next("scene-4")
                .await
                .finish(Err(anyhow::anyhow!("fourth")))
                .await;
            third.finish(Ok(())).await;
            second.finish(Err(anyhow::anyhow!("second"))).await;
            first.finish(Ok(())).await;
            run.join().await;
            assert_eq!(
                run.audited("execution.succeeded"),
                ["scene-last", "scene-own"]
            );
            assert_eq!(run.audited("execution.failed"), ["scene-4", "scene-next"]);
            assert_eq!(run.saved(), ["scene-own", "scene-last"]);
            assert!(pair_done(&run.runtime)["summary"]
                .as_str()
                .unwrap()
                .ends_with("second"));
        }

        #[tokio::test]
        async fn rate_limit_fails_only_one_scene_without_retry() {
            let mut run = Run::start("impact_review", 3, "", false);
            let first = run.next("scene-own").await;
            run.next("scene-next")
                .await
                .finish(Err(anyhow::anyhow!("429")))
                .await;
            run.next("scene-last").await.finish(Ok(())).await;
            first.finish(Ok(())).await;
            run.join().await;
            assert_eq!(run.audited("execution.failed"), ["scene-next"]);
            assert_eq!(run.saved(), ["scene-own", "scene-last"]);
            assert!(pair_done(&run.runtime)["summary"]
                .as_str()
                .unwrap()
                .starts_with("1/3 シーン"));
            assert_eq!(run_status(&run.runtime, "pair"), "failed");
        }

        #[tokio::test]
        async fn abort_drains_started_scenes_before_terminal() {
            let mut run = Run::start("impact_review", 6, "", false);
            let first = run.next("scene-own").await;
            let second = run.next("scene-next").await;
            let third = run.next("scene-last").await;
            let fourth = run.next("scene-4").await;
            abort_post_effect_run(&run.runtime, "pair", PROJECT).unwrap();
            for call in [fourth, third, second] {
                call.finish(Ok(())).await;
            }
            assert!(event_channels(&run.runtime)
                .iter()
                .all(|c| c == "post_effect:progress"));
            assert!(run.audited("execution.cancelled").is_empty());
            first.finish(Ok(())).await;
            run.join().await;
            assert_eq!(
                run.saved(),
                ["scene-own", "scene-next", "scene-last", "scene-4"]
            );
            assert_eq!(run.audited("execution.cancelled"), ["scene-5", "scene-6"]);
            assert_eq!(
                event_channels(&run.runtime).last().unwrap(),
                "post_effect:error"
            );
            assert_eq!(run_status(&run.runtime, "pair"), "cancelled");
        }

        #[tokio::test]
        async fn panic_drains_other_calls_and_stops_dispatch() {
            let mut run = Run::start("impact_review", 5, "", false);
            let first = run.next("scene-own").await;
            let second = run.next("scene-next").await;
            let third = run.next("scene-last").await;
            let fourth = run.next("scene-4").await;
            // 応答口を閉じて偽 AI の待機中に panic を起こす。
            drop(fourth.reply);
            assert!(fourth.returned.await.is_err());
            assert!(event_channels(&run.runtime)
                .iter()
                .all(|c| c == "post_effect:progress"));
            for call in [third, second, first] {
                call.finish(Ok(())).await;
            }
            run.join().await;
            assert_eq!(run.saved(), ["scene-own", "scene-next", "scene-last"]);
            assert_eq!(run.audited("execution.failed"), ["scene-4"]);
            assert_eq!(run.audited("execution.cancelled"), ["scene-5"]);
            assert_eq!(
                event_channels(&run.runtime).last().unwrap(),
                "post_effect:error"
            );
        }

        #[tokio::test]
        async fn skip_audit_failure_drains_before_terminal() {
            for empty in [false, true] {
                let mut run = Run::start("impact_review", 3, "UPDATE tree_nodes SET context_mode = 'suppress' WHERE id = 'scene-next';
                    CREATE TRIGGER reject_skip BEFORE INSERT ON ai_audit_events WHEN NEW.event_type = 'execution.skipped'
                    BEGIN SELECT RAISE(ABORT, 'reject skip'); END", empty);
                let first = run.next("scene-own").await;
                assert_eq!(
                    event_channels(&run.runtime),
                    ["post_effect:progress", "post_effect:progress"]
                );
                first.finish(Ok(())).await;
                run.join().await;
                assert_eq!(run.saved(), ["scene-own"]);
                assert_eq!(run.audited("execution.cancelled"), ["scene-last"]);
                assert_eq!(
                    event_channels(&run.runtime).last().unwrap(),
                    "post_effect:error"
                );
                assert_eq!(run_status(&run.runtime, "pair"), "failed");
            }
        }
    }

    fn pair_row(runtime: &FakeRuntime) -> Value {
        grimodex_db::post_effect::list_post_effect_runs(
            &runtime.db,
            PROJECT.into(),
            None,
            None,
            None,
        )
        .unwrap()
        .into_iter()
        .find(|row| row["id"] == "pair")
        .unwrap()
    }

    fn pair_done(runtime: &FakeRuntime) -> Value {
        runtime
            .events
            .lock()
            .unwrap()
            .iter()
            .find(|(channel, _)| channel == "post_effect:done")
            .unwrap()
            .1
            .clone()
    }

    fn repeat_pair(runtime: &FakeRuntime) -> EnsureRunOutcome {
        ensure_post_effect_run(
            runtime,
            PROJECT,
            "consistency",
            "project",
            None,
            "audit-model",
            CONSISTENCY_PROMPT_VERSION,
            "pair-hash",
            None,
        )
        .unwrap()
    }

    #[tokio::test]
    async fn consistency_filtered_completion_starts_a_new_run() {
        let runtime = consistency_runtime();
        let sent = consistency_pair(&runtime, "pair", HIDE_X, [CODEX_PAIR; 2]).await;
        assert_eq!(sent, [CODEX_PAIR, ONLY_Y]);
        let row = pair_row(&runtime);
        assert_eq!(row["status"], "completed");
        assert!(row["completedAt"].is_string());
        assert_eq!(row["summary"], Value::Null);
        assert_eq!(
            pair_done(&runtime),
            serde_json::json!({"run_id":"pair", "annotation_count":0})
        );
        assert_eq!(row.get("inputHash"), Some(&Value::Null));
        assert!(matches!(
            repeat_pair(&runtime),
            EnsureRunOutcome::Created(_)
        ));
    }

    #[tokio::test]
    async fn consistency_completion_and_hash_are_atomic() {
        let runtime = consistency_runtime();
        consistency_sql(
            &runtime.db,
            "CREATE TRIGGER block_hash BEFORE UPDATE OF input_hash ON post_effect_runs
            WHEN NEW.input_hash IS NULL BEGIN SELECT RAISE(ABORT,'blocked'); END",
        );
        consistency_pair(&runtime, "pair", HIDE_X, [CODEX_PAIR; 2]).await;
        let row = pair_row(&runtime);
        assert_eq!(row["status"], "running");
        assert_eq!(row["completedAt"], Value::Null);
        assert_eq!(row["inputHash"], "pair-hash");
        assert!(!event_channels(&runtime)
            .iter()
            .any(|c| c == "post_effect:done"));
    }

    #[tokio::test]
    async fn consistency_unfiltered_completion_is_cached() {
        let runtime = consistency_runtime();
        consistency_pair(&runtime, "pair", "", [CODEX_PAIR; 2]).await;
        let row = pair_row(&runtime);
        assert_eq!(row["status"], "completed");
        assert!(row["completedAt"].is_string());
        assert_eq!(row["summary"], Value::Null);
        assert_eq!(row["inputHash"], "pair-hash");
        assert!(matches!(repeat_pair(&runtime), EnsureRunOutcome::Cached(id) if id == "pair"));
    }

    #[tokio::test]
    async fn consistency_partial_keeps_hash_and_summary() {
        let runtime = consistency_runtime();
        let sent = consistency_pair(&runtime, "pair", HIDE_X, [CODEX_PAIR, CODEX_PAIR, "{}"]).await;
        assert_eq!(sent, [CODEX_PAIR, ONLY_Y]);
        let row = pair_row(&runtime);
        assert_eq!(row["status"], "failed");
        assert_eq!(row["inputHash"], "pair-hash");
        assert!(row["errorMessage"].as_str().unwrap().starts_with(
            "1/3 シーンの解析に失敗しました（他 2 シーンは完了）。最初のエラー: invalid type: map"
        ));
        assert_eq!(pair_done(&runtime)["summary"], row["errorMessage"]);
    }

    #[tokio::test]
    async fn consistency_running_scope_rejects_another_hash() {
        let runtime = consistency_runtime();
        let ai = FakeAi::default();
        let mut args = multi_args("scene-own");
        args.effect_type = "consistency".into();
        args.prompt_version = CONSISTENCY_PROMPT_VERSION.into();
        args.input_hash = "other-hash".into();
        args.scenes[0].codex_payload_json = CODEX_PAIR.into();
        let error = start_post_effect_run_multi(runtime.clone(), ai.clone(), args)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("idx_runs_running_scope"));
        assert_eq!(run_count(&runtime), 1);
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn consistency_filtered_history_follows_folder() {
        let runtime = consistency_runtime();
        consistency_sql(&runtime.db, "INSERT INTO tree_nodes (id, project_id, node_type, sort_order)
            VALUES ('chapter', 'default-project', 'folder', 'b0');
            UPDATE post_effect_runs SET scope_type = 'folder', scope_target_id = 'chapter' WHERE id = 'pair'");
        consistency_pair(&runtime, "pair", HIDE_X, [CODEX_PAIR; 2]).await;
        assert_eq!(run_status(&runtime, "pair"), "completed");
        consistency_sql(&runtime.db, "DELETE FROM tree_nodes WHERE id = 'chapter'");
        assert_eq!(run_count(&runtime), 0);
    }

    #[tokio::test]
    async fn consistency_reference_filters_only_changed_targets() {
        for selected in [false, true] {
            let runtime = consistency_runtime();
            let mut entries = vec![serde_json::json!({"id":"y", "detail_values":[
                {"name":"ref","value":"x"}, {"name":"text","value":"blue"}, {"name":"keep","value":"y"}
            ]})];
            if selected {
                entries.push(serde_json::json!({"id":"x"}));
            }
            let payload = serde_json::to_string(&entries).unwrap();
            let sent = consistency_pair(&runtime, "pair", HIDE_X, [&payload; 2]).await;
            assert_eq!(sent[0], payload);
            assert_eq!(
                serde_json::from_str::<Value>(&sent[1]).unwrap(),
                serde_json::json!([
                    {"id":"y", "detail_values":[{"name":"text","value":"blue"}, {"name":"keep","value":"y"}]}
                ])
            );
            assert_eq!(pair_row(&runtime)["inputHash"], Value::Null);
        }
    }

    const DETAIL_PAIR: &str = r#"[ {"id":"x","detail_values":[{"name":"color","value":"blue"}]}, {"name":"Beta","id":"y"} ]"#;
    const DISABLE_COLOR: &str =
        "UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'color'";
    const BASE_COLOR: &str = "INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
        VALUES ('blue', 'x', 'color', 'blue')";

    fn detail_runtime() -> FakeRuntime {
        let runtime = consistency_runtime();
        consistency_sql(&runtime.db, "INSERT OR IGNORE INTO codex_types (id, project_id, slug, label)
                VALUES ('character-type', 'default-project', 'character', 'Character'),
                       ('other-type', 'other-project', 'character', 'Character');
            INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context)
                VALUES ('color', 'default-project', 'character', 'color', 1),
                       ('other-color', 'other-project', 'character', 'color', 1);
            INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                VALUES ('empty', 'y', 'color', NULL)");
        runtime
    }

    async fn check_color_filter(setup: &str, change: &'static str) {
        let runtime = detail_runtime();
        consistency_sql(&runtime.db, setup);
        let sent = consistency_pair(&runtime, "pair", change, [DETAIL_PAIR; 2]).await;
        assert_eq!(sent, [DETAIL_PAIR, ONLY_Y]);
        let row = pair_row(&runtime);
        assert_eq!(row["status"], "completed");
        assert_eq!(row["inputHash"], Value::Null);
    }

    #[tokio::test]
    async fn consistency_detail_disabled() {
        check_color_filter(BASE_COLOR, DISABLE_COLOR).await;
    }

    #[tokio::test]
    async fn consistency_detail_phase_only() {
        check_color_filter(
            "INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
            VALUES ('initial', 'color', 'blue')",
            DISABLE_COLOR,
        )
        .await;
    }

    #[tokio::test]
    async fn consistency_detail_deleted() {
        check_color_filter(
            BASE_COLOR,
            "DELETE FROM codex_detail_definitions WHERE id = 'color'",
        )
        .await;
    }

    #[tokio::test]
    async fn consistency_detail_current_value() {
        check_color_filter("", "INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
            VALUES ('blue', 'x', 'color', 'blue'); UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'color'").await;
    }

    #[tokio::test]
    async fn consistency_detail_other_changes_preserve_json() {
        let runtime = detail_runtime();
        consistency_sql(&runtime.db, BASE_COLOR);
        consistency_sql(&runtime.db, DISABLE_COLOR);
        let change = "UPDATE codex_detail_definitions SET include_in_context = 1 WHERE id = 'color';
            UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'other-color';
            INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context)
                VALUES ('size', 'default-project', 'character', 'size', 1)";
        let sent = consistency_pair(&runtime, "pair", change, [CODEX_PAIR; 2]).await;
        assert_eq!(sent, [CODEX_PAIR; 2]);
        assert_eq!(pair_row(&runtime)["inputHash"], "pair-hash");
    }

    #[tokio::test]
    async fn consistency_detail_read_failure_counts_one_scene() {
        let runtime = detail_runtime();
        let change = "ALTER TABLE codex_detail_values RENAME TO saved_values";
        let sent = consistency_pair(&runtime, "pair", change, [CODEX_PAIR; 2]).await;
        assert_eq!(sent, [CODEX_PAIR]);
        assert_eq!(run_status(&runtime, "pair"), "failed");
        assert!(pair_done(&runtime)["summary"]
            .as_str()
            .unwrap()
            .starts_with("1/2 シーン"));
    }

    #[tokio::test]
    async fn consistency_three_scenes_compare_with_start() {
        let runtime = consistency_runtime();
        let sent = consistency_pair(&runtime, "pair", HIDE_X, [CODEX_PAIR; 3]).await;
        assert_eq!(sent, [CODEX_PAIR, ONLY_Y, ONLY_Y]);
    }

    #[derive(Clone)]
    struct ThirdSceneSql(FakeRuntime, &'static str);

    impl PostEffectRuntime for ThirdSceneSql {
        fn pin_database(&self) -> Result<Self, AppError> {
            Ok(self.clone())
        }
        fn pinned_database(&self) -> Option<PinnedWorkspaceDb> {
            self.0.pinned_database()
        }
        fn with_db<T, F>(&self, f: F) -> Result<T, AppError>
        where
            F: FnOnce(&Database) -> anyhow::Result<T>,
        {
            self.0.with_db(f)
        }
        fn emit(&self, channel: &str, payload: Value) {
            if channel == "post_effect:progress" && payload["message"] == "3/3" {
                consistency_sql(&self.0.db, self.1);
            }
            self.0.emit(channel, payload);
        }
        fn abort_registry(&self) -> &PostEffectAbortRegistry {
            self.0.abort_registry()
        }
    }

    #[tokio::test]
    async fn consistency_third_scene_after_one_read_error() {
        let runtime = ThirdSceneSql(
            consistency_runtime(),
            "ALTER TABLE saved_phases RENAME TO codex_entry_phases",
        );
        let sent = consistency_pair(
            &runtime,
            "pair",
            RENAME_PHASES,
            [CODEX_PAIR, CODEX_PAIR, ONLY_Y],
        )
        .await;
        assert_eq!(sent, [CODEX_PAIR, ONLY_Y]);
        assert_eq!(run_status(&runtime.0, "pair"), "failed");
        assert!(pair_done(&runtime.0)["summary"]
            .as_str()
            .unwrap()
            .starts_with("1/3 シーン"));
    }

    const IMPACT_DIFF: &str = r#"{ "change_id":"change", "entry_id":"x", "entry_type":"character",
        "entry_name":"Alpha", "change_summary":"color",
        "changes":[{"field":"detail","name":"color","old":"red","new":"blue"}] }"#;
    const THREE_SCENES: [&str; 3] = ["scene-own", "scene-next", "scene-last"];
    const FIRST_ONLY: &[&str] = &["scene-own"];
    const FIRST_LAST: &[&str] = &["scene-own", "scene-last"];

    fn impact_args(runtime: &FakeRuntime, payload: &str) -> StartPostEffectRunMultiArgs {
        let mut args = multi_args("scene-own");
        args.effect_type = "impact_review".into();
        args.prompt_version = IMPACT_REVIEW_PROMPT_VERSION.into();
        args.source_guard = Some(source_guard(&runtime.db));
        args.scenes = THREE_SCENES
            .iter()
            .map(|id| ScenePayload {
                scene_id: id.to_string(),
                scene_text: id.to_string(),
                codex_payload_json: payload.into(),
            })
            .collect();
        args
    }

    async fn check_impact(
        setup: &str,
        payload: &str,
        first_change: &'static str,
        third_change: &'static str,
        expected: &[&str],
    ) {
        let runtime = detail_runtime();
        consistency_sql(&runtime.db, setup);
        let sent = Arc::new(Mutex::new(Vec::new()));
        let ai = SceneAi {
            db: runtime.db.clone(),
            first_change,
            response: r#"{"judgments":[{"found_text":"scene","reason":"確認"}]}"#,
            sent: sent.clone(),
        };
        let args = impact_args(&runtime, payload);
        let result =
            start_post_effect_run_multi(ThirdSceneSql(runtime.clone(), third_change), ai, args)
                .await
                .unwrap();
        let run_id = &result.run_id;
        wait_for_terminal(&runtime.db, run_id).await;
        assert_eq!(
            *sent.lock().unwrap(),
            vec![payload; expected.len()],
            "{first_change}"
        );
        let complete = expected.len() == THREE_SCENES.len();
        assert_eq!(
            run_status(&runtime, run_id),
            if complete { "completed" } else { "failed" }
        );
        if expected.is_empty() {
            assert!(event_channels(&runtime)
                .iter()
                .any(|c| c == "post_effect:error"));
        } else {
            let done = pair_done(&runtime);
            assert_eq!(done["annotation_count"], expected.len());
            assert_eq!(done["summary"].is_string(), !complete);
            if !complete {
                assert!(done["summary"]
                    .as_str()
                    .unwrap()
                    .contains("項目の設定を確認できないため、この場面は確認していません"));
            }
        }
        let audit = runtime
            .db
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .unwrap();
        for id in THREE_SCENES {
            let saved: bool = runtime
                .db
                .with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM post_effect_annotations
                        WHERE run_id = ? AND scene_id = ?)",
                        params![run_id, id],
                        |row| row.get(0),
                    )?)
                })
                .unwrap();
            assert_eq!(saved, expected.contains(&id), "{id}");
            assert_eq!(
                audit
                    .events
                    .iter()
                    .any(|event| event.event_type == "execution.skipped"
                        && event.payload["sceneId"] == id
                        && event.payload["reason"] == "impact_settings_check"
                        && event.payload["modelDispatched"] == false),
                !saved
            );
        }
        let repeat = ensure_post_effect_run(
            &runtime,
            PROJECT,
            "impact_review",
            "project",
            None,
            "audit-model",
            IMPACT_REVIEW_PROMPT_VERSION,
            "multi-hash",
            Some(&source_guard(&runtime.db)),
        )
        .unwrap();
        if complete {
            assert!(matches!(repeat, EnsureRunOutcome::Cached(id) if id == *run_id));
        } else {
            assert!(matches!(repeat, EnsureRunOutcome::Created(_)));
        }
    }

    #[tokio::test]
    async fn impact_sends_with_matching_entry_and_phase() {
        for change in [
            HIDE_X,
            "UPDATE codex_entry_phases SET context_mode_override = 'hidden' WHERE id = 'initial'",
            "UPDATE projects SET phase_resolution_mode = 'story' WHERE id = 'default-project'",
            "UPDATE tree_nodes SET sort_order = 'b2' WHERE id = 'scene-last'",
            "DELETE FROM codex_entries WHERE id = 'x'",
        ] {
            check_impact(BASE_COLOR, IMPACT_DIFF, change, "", FIRST_ONLY).await;
        }
    }

    #[tokio::test]
    async fn impact_sends_with_included_base_and_phase_fields() {
        let phase = IMPACT_DIFF.replace(r#""detail""#, r#""phase_detail","phase":"Later""#);
        for change in [
            DISABLE_COLOR,
            "DELETE FROM codex_detail_definitions WHERE id = 'color'",
            "UPDATE codex_detail_definitions SET name = 'tone' WHERE id = 'color'",
        ] {
            check_impact(BASE_COLOR, IMPACT_DIFF, change, "", FIRST_ONLY).await;
            check_impact(
                "INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
                VALUES ('initial', 'color', 'blue')",
                &phase,
                change,
                "",
                FIRST_ONLY,
            )
            .await;
        }
        let empty = IMPACT_DIFF.replace("blue", "");
        check_impact("", &empty, DISABLE_COLOR, "", FIRST_ONLY).await;
        check_impact(
            "",
            &empty,
            "UPDATE codex_entries SET type = 'location' WHERE id = 'x'",
            "",
            FIRST_ONLY,
        )
        .await;
    }

    #[tokio::test]
    async fn impact_rejects_detail_enabled_only_after_start() {
        check_impact(
            "UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'color';
             CREATE TRIGGER on_start AFTER INSERT ON post_effect_runs BEGIN
             UPDATE codex_detail_definitions SET include_in_context = 1 WHERE id = 'color'; END",
            IMPACT_DIFF,
            "",
            "",
            &[],
        )
        .await;
    }

    #[tokio::test]
    async fn impact_rejects_reused_detail_name() {
        let replace = "UPDATE codex_detail_definitions SET name = 'tone' WHERE id = 'color';
            INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context)
            VALUES ('replacement', 'default-project', 'character', 'color', 1)";
        check_impact(BASE_COLOR, IMPACT_DIFF, replace, "", FIRST_ONLY).await;
        check_impact(
            "INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
            VALUES ('initial', 'color', 'blue')",
            &IMPACT_DIFF.replace(r#""detail""#, r#""phase_detail","phase":"Later""#),
            replace,
            "",
            FIRST_ONLY,
        )
        .await;
    }

    #[tokio::test]
    async fn impact_rejects_changed_entry_type_with_matching_name() {
        let location = "INSERT OR IGNORE INTO codex_types (id, project_id, slug, label)
            VALUES ('loc', 'default-project', 'location', 'Location')";
        check_impact(
            &format!("{location}; {BASE_COLOR};
                INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context)
                VALUES ('loc-color', 'default-project', 'location', 'color', 1)"),
            IMPACT_DIFF,
            "UPDATE codex_entries SET type = 'location' WHERE id = 'x'",
            "",
            FIRST_ONLY,
        )
        .await;
        check_impact(
            &format!("{location}; {BASE_COLOR}"),
            IMPACT_DIFF,
            "UPDATE codex_entries SET type = 'location' WHERE id = 'x';
             UPDATE codex_detail_definitions SET type_slug = 'location' WHERE id = 'color'",
            "",
            FIRST_ONLY,
        )
        .await;
    }

    #[tokio::test]
    async fn impact_checks_all_same_name_definitions_at_start() {
        // 同じ欄名の「含める」定義が開始時に複数あり、途中でどれかを外す場合は送らない。
        let location = "INSERT OR IGNORE INTO codex_types (id, project_id, slug, label)
            VALUES ('loc', 'default-project', 'location', 'Location')";
        check_impact(
            &format!(
                "{location}; {BASE_COLOR};
                INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context)
                VALUES ('loc-color', 'default-project', 'location', 'color', 1)"
            ),
            IMPACT_DIFF,
            "UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'loc-color'",
            "",
            FIRST_ONLY,
        )
        .await;
    }

    #[tokio::test]
    async fn impact_checks_both_reference_values() {
        for value in ["red", "blue"] {
            let reference = IMPACT_DIFF.replace(value, "y");
            check_impact(
                "",
                &reference,
                "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'y'",
                "",
                FIRST_ONLY,
            )
            .await;
            check_impact(
                "",
                &reference,
                "DELETE FROM codex_entries WHERE id = 'y'",
                "",
                FIRST_ONLY,
            )
            .await;
        }
    }

    #[tokio::test]
    async fn impact_sends_each_selected_scene() {
        let inherit = "UPDATE codex_entry_phases SET context_mode_override = NULL";
        for change in [
            "DELETE FROM tree_nodes WHERE id = 'scene-next'",
            "UPDATE tree_nodes SET archived_at = datetime('now') WHERE id = 'scene-next'",
            "UPDATE tree_nodes SET node_type = 'folder' WHERE id = 'scene-next'",
            "UPDATE tree_nodes SET context_mode = 'hidden' WHERE id = 'scene-next'",
            "UPDATE tree_nodes SET context_mode = 'suppress' WHERE id = 'scene-next'",
            "UPDATE tree_nodes SET context_mode = 'unknown' WHERE id = 'scene-next'",
        ] {
            check_impact(inherit, IMPACT_DIFF, change, "", FIRST_LAST).await;
        }
    }

    #[tokio::test]
    async fn impact_sends_scene_archived_before_start() {
        check_impact(
            "UPDATE tree_nodes SET archived_at = datetime('now') WHERE id = 'scene-next'",
            IMPACT_DIFF,
            "",
            "",
            &THREE_SCENES,
        )
        .await;
    }

    #[tokio::test]
    async fn impact_stops_if_skipped_scene_audit_fails() {
        let runtime = detail_runtime();
        consistency_sql(
            &runtime.db,
            "UPDATE tree_nodes SET context_mode = 'suppress' WHERE id = 'scene-own';
             CREATE TRIGGER reject_skip BEFORE INSERT ON ai_audit_events
             WHEN NEW.event_type = 'execution.skipped' BEGIN SELECT RAISE(ABORT, 'reject skip'); END",
        );
        let ai = FakeAi::default();
        let args = impact_args(&runtime, IMPACT_DIFF);
        let result = start_post_effect_run_multi(runtime.clone(), ai.clone(), args)
            .await
            .unwrap();
        wait_for_terminal(&runtime.db, &result.run_id).await;
        assert_eq!(run_status(&runtime, &result.run_id), "failed");
        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
        let events = runtime.events.lock().unwrap();
        let (channel, event) = events.last().unwrap();
        assert_eq!(channel, "post_effect:error");
        assert!(event["error"]
            .as_str()
            .unwrap()
            .contains("AI監査ログの保存に失敗"));
        assert!(!events.iter().any(|(c, _)| c == "post_effect:done"));
    }

    #[tokio::test]
    async fn impact_reads_each_scene_independently() {
        check_impact(
            BASE_COLOR,
            IMPACT_DIFF,
            DISABLE_COLOR,
            "UPDATE codex_detail_definitions SET include_in_context = 1 WHERE id = 'color'",
            FIRST_LAST,
        )
        .await;
        check_impact(
            BASE_COLOR,
            IMPACT_DIFF,
            RENAME_PHASES,
            "ALTER TABLE saved_phases RENAME TO codex_entry_phases",
            FIRST_LAST,
        )
        .await;
    }

    #[tokio::test]
    async fn impact_keeps_saved_judgment_across_a_failed_scene() {
        // 最初の指摘が保存済みの場合だけ、最後のシーンの設定を復元する。
        check_impact(
            BASE_COLOR,
            IMPACT_DIFF,
            DISABLE_COLOR,
            "UPDATE codex_detail_definitions SET include_in_context = 1 WHERE id = 'color'
             AND EXISTS (SELECT 1 FROM post_effect_annotations
                         WHERE scene_id = 'scene-own' AND text_snapshot = 'scene' AND content = '確認')",
            FIRST_LAST,
        )
        .await;
    }

    #[tokio::test]
    async fn impact_requires_initial_settings_and_diff() {
        for payload in ["{", r#"{"changes":[]}"#, r#"{"entry_id":"x"}"#] {
            check_impact("", payload, "", "", &[]).await;
        }
        check_impact(
            RENAME_PHASES,
            IMPACT_DIFF,
            "",
            "ALTER TABLE saved_phases RENAME TO codex_entry_phases",
            &[],
        )
        .await;
        check_impact(
            "CREATE TRIGGER on_start AFTER INSERT ON post_effect_runs BEGIN
            UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'x'; END",
            IMPACT_DIFF,
            "",
            "",
            &[],
        )
        .await;
    }

    #[tokio::test]
    async fn impact_preserves_diff_bytes_and_reuses_complete_runs() {
        check_impact(BASE_COLOR, IMPACT_DIFF, "", "", &THREE_SCENES).await;
        let other = "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context)
            VALUES ('size', 'default-project', 'character', 'size', 1);
            INSERT INTO codex_detail_values (id, entry_id, definition_id, value) VALUES ('size-x','x','size','large')";
        for change in [
            "UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'size'",
            "UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'other-color'",
            "UPDATE codex_detail_definitions SET include_in_context = 0 WHERE id = 'color';
             UPDATE codex_detail_definitions SET include_in_context = 1 WHERE id = 'color'",
            "UPDATE tree_nodes SET context_mode = 'always' WHERE id = 'scene-next'",
            "UPDATE tree_nodes SET context_mode = 'mentioned' WHERE id = 'scene-next'",
        ] {
            check_impact(other, IMPACT_DIFF, change, "", &THREE_SCENES).await;
        }
    }

    #[tokio::test]
    async fn consistency_project_limits_entries_and_visibility() {
        let runtime = consistency_runtime();
        consistency_sql(
            &runtime.db,
            "INSERT INTO codex_entries (id, project_id, type, name)
            VALUES ('z', 'other-project', 'character', 'Z')",
        );
        let change = "UPDATE tree_nodes SET sort_order = 'b1' WHERE id = 'scene-other';
            UPDATE projects SET phase_resolution_mode = 'story' WHERE id = 'other-project';
            UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'z';
            INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, context_mode_override)
                VALUES ('other-phase', 'z', 'scene-other', 'hidden')";
        let sent =
            consistency_pair(&runtime, "pair", change, [r#"[{"id":"z"}]"#, CODEX_PAIR]).await;
        assert_eq!(sent, ["[]", CODEX_PAIR]);
    }

    #[tokio::test]
    async fn consistency_context_mode_change() {
        let sql = "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'x'";
        assert_eq!(consistency_after(sql).await, [CODEX_PAIR, ONLY_Y]);
    }

    #[tokio::test]
    async fn consistency_phase_addition() {
        let sql =
            "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, context_mode_override)
                   VALUES ('next', 'x', 'scene-next', 'hidden')";
        assert_eq!(consistency_after(sql).await, [CODEX_PAIR, ONLY_Y]);
    }

    #[tokio::test]
    async fn consistency_tree_order_change() {
        let sql = "UPDATE tree_nodes SET sort_order = 'a2' WHERE id = 'scene-own'";
        assert_eq!(consistency_after(sql).await, [CODEX_PAIR, ONLY_Y]);
    }

    #[tokio::test]
    async fn consistency_resolution_mode_change() {
        let sql =
            "UPDATE projects SET phase_resolution_mode = 'story' WHERE id = 'default-project'";
        assert_eq!(consistency_after(sql).await, [CODEX_PAIR, ONLY_Y]);
    }

    #[tokio::test]
    async fn consistency_phase_read_error() {
        assert_eq!(consistency_after(RENAME_PHASES).await, [CODEX_PAIR]);
    }

    #[tokio::test]
    async fn consistency_partial_runs_repeat_both_scenes() {
        let runtime = consistency_runtime();
        let done_summaries = |id: &str| {
            runtime
                .events
                .lock()
                .unwrap()
                .iter()
                .filter(|(channel, e)| channel == "post_effect:done" && e["run_id"] == id)
                .map(|(_, e)| e["summary"].clone())
                .collect::<Vec<_>>()
        };
        let mut id = "pair".to_owned();
        for _ in 0..2 {
            let sent = consistency_pair(&runtime, &id, RENAME_PHASES, [CODEX_PAIR; 2]).await;
            assert_eq!(sent, [CODEX_PAIR]);
            assert_eq!(run_status(&runtime, &id), "failed");
            assert_eq!(
                done_summaries(&id),
                [concat!(
                    "1/2 シーンの解析に失敗しました（他 1 シーンは完了）。",
                    "最初のエラー: no such table: codex_entry_phases"
                )]
            );
            consistency_sql(
                &runtime.db,
                "ALTER TABLE saved_phases RENAME TO codex_entry_phases",
            );
            let EnsureRunOutcome::Created(next) = ensure_post_effect_run(
                &runtime,
                PROJECT,
                "consistency",
                "project",
                None,
                "audit-model",
                CONSISTENCY_PROMPT_VERSION,
                "pair-hash",
                None,
            )
            .unwrap() else {
                panic!("expected a new run");
            };
            id = next;
        }
        let sent = consistency_pair(&runtime, &id, "", [CODEX_PAIR; 2]).await;
        assert_eq!(sent, [CODEX_PAIR; 2]);
        assert_eq!(run_status(&runtime, &id), "completed");
        assert_eq!(done_summaries(&id), [Value::Null]);
    }

    #[tokio::test]
    async fn consistency_preserves_original_json() {
        assert_eq!(consistency_after("").await, [CODEX_PAIR; 2]);
    }

    #[tokio::test]
    async fn consistency_initial_read_error_allows_only_empty_array() {
        let runtime = consistency_runtime();
        consistency_sql(&runtime.db, RENAME_PHASES);
        let restore = "ALTER TABLE saved_phases RENAME TO codex_entry_phases";
        let sent = consistency_pair(&runtime, "pair", restore, ["[ ]", CODEX_PAIR]).await;
        assert_eq!(sent, ["[ ]"]);
        assert_eq!(run_status(&runtime, "pair"), "failed");
    }

    #[tokio::test]
    async fn consistency_checks_array_and_entry_ids_per_scene() {
        let runtime = consistency_runtime();
        let entries = r#"[{}, {"id":1}, {"id":"other"}]"#;
        let sent = consistency_pair(&runtime, "pair", "", ["{}", entries]).await;
        assert_eq!(sent, ["[]"]);
        assert_eq!(run_status(&runtime, "pair"), "failed");
    }

    #[tokio::test]
    async fn cancelled_multi_run_audits_every_pending_scene_without_dispatch() {
        let runtime = runtime();
        let ai = FakeAi::default();
        insert_run(&runtime, "cancel-audit", "running", "cancel-audit-hash");
        runtime.abort_registry().request("cancel-audit");
        let scenes = vec![
            ScenePayload {
                scene_id: "scene-own".to_string(),
                codex_payload_json: "[]".to_string(),
                scene_text: "本文1".to_string(),
            },
            ScenePayload {
                scene_id: "scene-own".to_string(),
                codex_payload_json: "[]".to_string(),
                scene_text: "本文2".to_string(),
            },
        ];

        run_multi_task(
            runtime.clone(),
            ai.clone(),
            "cancel-audit".to_string(),
            PROJECT.to_string(),
            "review".to_string(),
            scenes,
            "review".to_string(),
            None,
            RoleProviderOverride::default(),
            Ok(CodexVisibility::default()),
        )
        .await;

        assert_eq!(ai.calls.load(Ordering::SeqCst), 0);
        let audit = runtime
            .db
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .expect("read cancelled audit");
        let cancelled = audit
            .events
            .iter()
            .filter(|event| event.event_type == "execution.cancelled")
            .collect::<Vec<_>>();
        assert_eq!(cancelled.len(), 2);
        assert!(cancelled
            .iter()
            .all(|event| event.payload["modelDispatched"] == false));
        assert!(cancelled
            .iter()
            .all(|event| { event.payload["reason"] == "run_cancelled_before_dispatch" }));
    }

    #[test]
    fn matching_source_guard_creates_run_at_atomic_acceptance_point() {
        let runtime = runtime();
        let guard = source_guard(runtime.db.db());

        let outcome = ensure_post_effect_run(
            &runtime,
            PROJECT,
            "impact_review",
            "project",
            None,
            "audit-model",
            IMPACT_REVIEW_PROMPT_VERSION,
            "guard-match",
            Some(&guard),
        )
        .expect("matching source guard");

        assert!(matches!(outcome, EnsureRunOutcome::Created(_)));
        assert_eq!(run_count(&runtime), 1);
    }

    #[test]
    fn stale_same_connection_guard_rejects_before_cache_lookup() {
        let runtime = runtime();
        insert_impact_cache(&runtime, "guard-cache");
        let guard = source_guard(runtime.db.db());
        runtime
            .with_db(|db| {
                db.execute(
                    "UPDATE projects SET title = 'changed' WHERE id = ?",
                    &[Value::String(PROJECT.to_string())],
                    "run",
                )?;
                Ok(())
            })
            .expect("mutate source connection");

        let error = ensure_post_effect_run(
            &runtime,
            PROJECT,
            "impact_review",
            "project",
            None,
            "audit-model",
            IMPACT_REVIEW_PROMPT_VERSION,
            "guard-cache",
            Some(&guard),
        )
        .expect_err("stale guard must beat cache hit");

        assert!(error.to_string().contains(IMPACT_SOURCE_CHANGED_MARKER));
        assert_eq!(run_count(&runtime), 1, "cached row only");
    }

    #[test]
    fn stale_external_connection_guard_is_detected_by_the_write_clock() {
        let path = std::env::temp_dir().join(format!(
            "grimodex-post-effect-source-guard-{}.db",
            Uuid::new_v4()
        ));
        let db = Database::new(&path).expect("file database");
        db.migrate().expect("migrate file database");
        let db =
            WorkspaceAuthority::from_database_for_test(db, path.parent().unwrap().to_path_buf())
                .expect("authority");
        let runtime = FakeRuntime {
            after_db: None,
            db: Arc::clone(&db),
            events: Arc::new(Mutex::new(Vec::new())),
            aborts: PostEffectAbortRegistry::new(),
        };
        let guard = source_guard(db.db());
        let external = rusqlite::Connection::open(&path).expect("external connection");
        external
            .execute(
                "UPDATE projects SET title = 'external change' WHERE id = ?",
                params![PROJECT],
            )
            .expect("external write");

        let error = ensure_post_effect_run(
            &runtime,
            PROJECT,
            "impact_review",
            "project",
            None,
            "audit-model",
            IMPACT_REVIEW_PROMPT_VERSION,
            "guard-external",
            Some(&guard),
        )
        .expect_err("external commit must advance the write clock");

        assert!(error.to_string().contains(IMPACT_SOURCE_CHANGED_MARKER));
        drop(external);
        drop(runtime);
        drop(db);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    #[test]
    fn guard_from_replaced_database_is_rejected_by_lineage() {
        let runtime_a = runtime();
        let runtime_b = runtime();
        let guard = source_guard(runtime_a.db.db());

        let error = ensure_post_effect_run(
            &runtime_b,
            PROJECT,
            "impact_review",
            "project",
            None,
            "audit-model",
            IMPACT_REVIEW_PROMPT_VERSION,
            "guard-epoch",
            Some(&guard),
        )
        .expect_err("another Database must have another lineage");

        assert!(error.to_string().contains(IMPACT_SOURCE_CHANGED_MARKER));
        assert_eq!(run_count(&runtime_b), 0);
    }

    #[tokio::test]
    async fn single_worker_keeps_start_database_after_workspace_switch() {
        let db_a = seeded_db();
        let db_b = seeded_db();
        let runtime = switching_runtime(Arc::clone(&db_a));
        let ai = GatedAi::default();

        let result = start_post_effect_run(
            runtime.clone(),
            ai.clone(),
            single_args("scene-own", "switch-single"),
        )
        .await
        .expect("start on workspace A");
        assert_eq!(
            db_run_status(&db_a, &result.run_id).as_deref(),
            Some("running")
        );

        ai.entered.notified().await;
        *runtime.active.lock().expect("active DB lock") = Arc::clone(&db_b);
        ai.release.notify_one();

        wait_for_terminal(&db_a, &result.run_id).await;
        assert_eq!(
            db_run_status(&db_a, &result.run_id).as_deref(),
            Some("completed"),
            "開始元 A の running 行を必ず終端する"
        );
        assert_eq!(
            db_run_status(&db_b, &result.run_id),
            None,
            "切替先 B へ run/annotation を混入させない"
        );
        let audit_a = db_a
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .expect("read start database audit");
        let audit_b = db_b
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .expect("read switched database audit");
        assert!(audit_a
            .events
            .iter()
            .any(|event| event.payload["runId"] == result.run_id));
        assert!(
            audit_b.events.is_empty(),
            "監査イベントも開始元DBだけに書く"
        );
        assert_eq!(
            runtime
                .events
                .lock()
                .expect("events")
                .iter()
                .filter(|(channel, _)| channel == "post_effect:done")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn multi_worker_keeps_start_database_after_workspace_switch() {
        let db_a = seeded_db();
        let db_b = seeded_db();
        let runtime = switching_runtime(Arc::clone(&db_a));
        let ai = GatedAi::default();
        let mut args = multi_args("scene-own");
        args.effect_type = "review".to_string();
        args.input_hash = "switch-multi".to_string();

        let result = start_post_effect_run_multi(runtime.clone(), ai.clone(), args)
            .await
            .expect("start multi on workspace A");
        assert_eq!(
            db_run_status(&db_a, &result.run_id).as_deref(),
            Some("running")
        );

        ai.entered.notified().await;
        *runtime.active.lock().expect("active DB lock") = Arc::clone(&db_b);
        ai.release.notify_one();

        wait_for_terminal(&db_a, &result.run_id).await;
        assert_eq!(
            db_run_status(&db_a, &result.run_id).as_deref(),
            Some("completed")
        );
        assert_eq!(db_run_status(&db_b, &result.run_id), None);
        let audit_a = db_a
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .expect("read start database audit");
        let audit_b = db_b
            .read_ai_audit_snapshot(PROJECT, None, None, None)
            .expect("read switched database audit");
        assert!(audit_a
            .events
            .iter()
            .any(|event| event.payload["runId"] == result.run_id));
        assert!(
            audit_b.events.is_empty(),
            "監査イベントも開始元DBだけに書く"
        );
        assert_eq!(
            runtime
                .events
                .lock()
                .expect("events")
                .iter()
                .filter(|(channel, _)| channel == "post_effect:done")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn abort_after_workspace_switch_cancels_bound_start_database() {
        let db_a = seeded_db();
        let db_b = seeded_db();
        let runtime = switching_runtime(Arc::clone(&db_a));
        let ai = GatedAi::default();

        let result = start_post_effect_run(
            runtime.clone(),
            ai.clone(),
            single_args("scene-own", "switch-abort"),
        )
        .await
        .expect("start on workspace A");
        ai.entered.notified().await;
        *runtime.active.lock().expect("active DB lock") = Arc::clone(&db_b);

        abort_post_effect_run(&runtime, &result.run_id, PROJECT)
            .expect("bound A run can be aborted while B is active");
        assert_eq!(
            db_run_status(&db_a, &result.run_id).as_deref(),
            Some("cancelled")
        );
        assert_eq!(db_run_status(&db_b, &result.run_id), None);
        assert!(runtime.is_aborted(&result.run_id));

        ai.release.notify_one();
        wait_for_event(&runtime, "post_effect:error").await;
        wait_for_abort_clear(&runtime, &result.run_id).await;
        assert!(runtime
            .events
            .lock()
            .expect("events")
            .iter()
            .all(|(channel, _)| channel != "post_effect:done"));
        assert!(
            !runtime.is_aborted(&result.run_id),
            "worker 終端で flag とDB bindingを一緒に解放する"
        );
    }

    #[test]
    fn finish_success_missing_run_emits_persistence_error_not_done() {
        let runtime = current_schema_runtime();
        finish_success(&runtime, "missing", 2, None, false);
        let events = runtime.events.lock().expect("events");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "post_effect:error");
        assert!(events[0].1["error"]
            .as_str()
            .unwrap_or_default()
            .contains("永続化"));
    }

    #[test]
    fn finish_partial_already_terminal_emits_persistence_error_not_done() {
        let runtime = current_schema_runtime();
        insert_run(&runtime, "already", "completed", "already-hash");
        finish_partial(&runtime, "already", 1, "partial".to_string());
        let events = runtime.events.lock().expect("events");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "post_effect:error");
        assert!(events[0].1["error"]
            .as_str()
            .unwrap_or_default()
            .contains("永続化"));
    }

    #[test]
    fn finish_failure_database_error_reports_persistence_failure() {
        let runtime = FailingRuntime {
            events: Arc::new(Mutex::new(Vec::new())),
            aborts: PostEffectAbortRegistry::new(),
        };
        finish_failure(&runtime, "run", "AI failed");
        let events = runtime.events.lock().expect("events");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "post_effect:error");
        let message = events[0].1["error"].as_str().unwrap_or_default();
        assert!(message.contains("永続化"));
        assert!(message.contains("AI failed"));
    }

    #[test]
    fn wrong_project_and_late_abort_do_not_pollute_registry() {
        let runtime = runtime();
        insert_run(&runtime, "running", "running", "running-hash");
        abort_post_effect_run(&runtime, "running", OTHER_PROJECT).expect("wrong project no-op");
        assert!(!runtime.is_aborted("running"));
        assert_eq!(run_status(&runtime, "running"), "running");

        finish_success(&runtime, "running", 0, None, false);
        abort_post_effect_run(&runtime, "running", PROJECT).expect("late abort no-op");
        assert!(!runtime.is_aborted("running"));
        assert_eq!(run_status(&runtime, "running"), "completed");
    }

    #[test]
    fn abort_wins_terminal_cas_and_cancelled_is_not_overwritten() {
        let runtime = runtime();
        insert_run(&runtime, "abort-wins", "running", "abort-hash");
        abort_post_effect_run(&runtime, "abort-wins", PROJECT).expect("abort");
        assert!(runtime.is_aborted("abort-wins"));
        finish_success(&runtime, "abort-wins", 3, None, false);
        assert_eq!(run_status(&runtime, "abort-wins"), "cancelled");
        assert_eq!(event_channels(&runtime), vec!["post_effect:error"]);
        let payload = runtime.events.lock().unwrap();
        assert_eq!(payload[0].1["error"], ABORTED_MESSAGE);
    }

    #[test]
    fn finalize_wins_terminal_cas_and_late_abort_is_noop() {
        let runtime = runtime();
        insert_run(&runtime, "finish-wins", "running", "finish-hash");
        finish_success(&runtime, "finish-wins", 2, None, false);
        assert_eq!(run_status(&runtime, "finish-wins"), "completed");
        abort_post_effect_run(&runtime, "finish-wins", PROJECT).expect("late abort");
        assert!(!runtime.is_aborted("finish-wins"));
        assert_eq!(run_status(&runtime, "finish-wins"), "completed");
        assert_eq!(event_channels(&runtime), vec!["post_effect:done"]);
    }
}

#[cfg(test)]
#[path = "../../grimodex-db/test-support/adapter.rs"]
mod test_support;
