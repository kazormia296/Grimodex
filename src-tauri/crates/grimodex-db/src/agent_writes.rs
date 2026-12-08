//! Atomic AI write primitives for in-app agent tools.
//!
//! Each write bundles entity mutation + authorship_spans + undo_journal +
//! change_events in a single BEGIN IMMEDIATE transaction.

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use grimodex_core::chronicle_time::{
    normalize_chronicle_timestamp, require_event_date, resolve_chronicle_granularity,
    validate_canonical_chronicle_date_range, validate_chronicle_date_range, ChronicleDateRange,
    ChronicleTimestamp,
};
use grimodex_core::undo_journal::{
    codex_tag_links, replay_codex_tag_delta_in_tx, with_codex_tag_delta, CodexTagLinks,
};

// 実装本体は src-tauri/src/commands/agent_writes.rs から本クレートへ移動した
// (Electron 移行 Phase 3 バッチ1 — napi Backend と Tauri コマンドで共用)。
// grimodex-db は grimodex-core に依存済みなので tracked write / undo_journal を直接呼べる。
use crate::agent_event_write_probe::{
    event_snapshot_fingerprint, event_write_approval_fields, AgentEventWriteProbeField,
};
use crate::change_events::{append_change_events_in_tx, AppendChangeEvent};
use crate::idempotency::{
    insert_idempotent_response, load_idempotent_response, IdempotencyRequest,
};
use crate::narrative_extraction::change_feed::{
    append_canonical_and_narrative_change_in_tx, append_narrative_change_transaction_in_tx,
    event_from_undo_journal_row, narrative_snapshot_digest, require_replay_lineage_in_project,
    transaction_id_for_undo_journal, AppendCanonicalNarrativeChangeResult,
    AppendNarrativeChangeTransactionInput, NarrativeChangeCauseKind, NarrativeChangeEventInput,
    NarrativeChangeOrigin,
};
use crate::narrative_extraction::{
    append_event_existence_decisions_in_tx, EventExistenceChange, RemovedVia,
};
use crate::undo_journal::{insert_undo_journal_in_tx, UndoJournalInsert};
use crate::{BatchStatement, Database};

mod codex_history_feed;
#[cfg(test)]
mod codex_history_feed_tests;
#[cfg(test)]
#[path = "agent_writes/codex_tag_history_tests.rs"]
mod codex_tag_history_tests;
#[cfg(test)]
mod creation_feed_tests;
#[cfg(test)]
mod snippet_history_feed_tests;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorshipSpanInput {
    pub from_pos: i64,
    pub to_pos: i64,
    pub source: String,
    pub model: Option<String>,
    #[serde(default)]
    pub timestamp: Option<String>,
    pub chat_msg_id: Option<String>,
    pub trace_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCodexCreatePayload {
    /// Stable identity of the logical request. This is deliberately separate
    /// from `entry_id`, which remains the domain entity identity.
    #[serde(default)]
    pub request_id: Option<String>,
    /// Domain-owned identity for the created row. The Native entrypoints reject
    /// a missing request id even when this entity id is present.
    #[serde(default)]
    pub entry_id: Option<String>,
    pub project_id: String,
    pub session_id: String,
    /// undo_journal に記録する書き込み元の表面。省略時は in-app-agent（AI）。
    /// UI 手動作成 (legacy api.ts 経路) は "manual" を明示送信する。
    #[serde(default)]
    pub surface: Option<String>,
    pub type_slug: String,
    pub name: String,
    pub summary: Option<String>,
    pub content: Option<String>,
    pub aliases: Option<String>,
    #[serde(default)]
    pub excluded_aliases: Option<String>,
    #[serde(default)]
    pub readings: Option<String>,
    #[serde(default)]
    pub tags_cache: Option<String>,
    pub parent_id: Option<String>,
    pub source_chat_message_id: Option<String>,
    pub model: Option<String>,
    pub chat_message_id: Option<String>,
    pub trace_id: Option<String>,
    pub authorship_spans: Vec<AuthorshipSpanInput>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCodexUpdatePayload {
    pub project_id: String,
    pub session_id: String,
    /// undo_journal に記録する書き込み元の表面。省略時は in-app-agent（AI）。
    #[serde(default)]
    pub surface: Option<String>,
    pub entry_id: String,
    /// Client-observed version before this write (optimistic lock).
    pub base_version: i64,
    /// Human 経路のみ更新する type。AI 経路は type を書き換えない。
    #[serde(default)]
    pub type_slug: Option<String>,
    pub name: Option<String>,
    pub summary: Option<String>,
    pub content: Option<String>,
    #[serde(default)]
    pub timelapse_doc_step_coverage: Option<crate::timelapse::TimelapseDocStepCoverageProof>,
    pub aliases: Option<String>,
    /// set-if-present。空文字は NULL（除外語なし）に正規化する。
    #[serde(default)]
    pub excluded_aliases: Option<String>,
    /// set-if-present。空文字は NULL（読み情報なし）に正規化する。
    #[serde(default)]
    pub readings: Option<String>,
    /// set-if-present。空文字は NULL（タグなし）に正規化する。
    #[serde(default)]
    pub tags_cache: Option<String>,
    /// set-if-present。空文字は NULL（親なし=ルート）に正規化する。
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub context_mode: Option<String>,
    /// set-if-present。空文字は NULL（アイコンなし）に正規化する。
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub children_budget: Option<String>,
    /// set-if-present。空文字は NULL（メモなし）に正規化する。
    #[serde(default)]
    pub notes: Option<String>,
    pub model: Option<String>,
    pub chat_message_id: Option<String>,
    pub trace_id: Option<String>,
    pub authorship_spans: Option<Vec<AuthorshipSpanInput>>,
    /// Per-span lane for partial updates: "summary" | "content".
    pub authorship_span_lanes: Option<Vec<Option<String>>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCodexDeletePayload {
    pub project_id: String,
    pub session_id: String,
    /// undo_journal に記録する書き込み元の表面。省略時は in-app-agent（AI）。
    #[serde(default)]
    pub surface: Option<String>,
    pub entry_id: String,
    /// Client-observed version before this write (optimistic lock).
    pub base_version: i64,
}

/// Renderer-only identity carried alongside the long-lived Agent Codex DTOs.
///
/// The domain payload structs stay source-compatible with standalone MCP
/// callers, while Electron/N-API must deserialize and pass this context to the
/// strict renderer entry points below.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RendererMutationProvenance {
    pub request_id: String,
    pub trace_id: String,
    #[serde(default)]
    pub chat_message_id: Option<String>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub execution_id: Option<String>,
    #[serde(default)]
    pub main_owned_provenance_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RendererCanonicalWriteContext {
    pub request_id: String,
    pub event_uid: String,
    /// Main-owned authority identity. This is deliberately separate from the
    /// domain payload's session_id, which remains the renderer writer/feed
    /// correlation identity.
    #[serde(default)]
    pub authority_session_id: Option<String>,
    pub origin: NarrativeChangeOrigin,
    pub authority_route: String,
    pub caller: String,
    pub controls: Vec<String>,
    #[serde(default)]
    pub provenance: Option<RendererMutationProvenance>,
    #[serde(default)]
    pub writes_authority_protected_field: bool,
    #[serde(default)]
    pub original_transaction_id: Option<String>,
    #[serde(default)]
    pub undo_journal_id: Option<String>,
    /// Renderer Codex create/restore fields that are not part of the historic
    /// MCP-compatible AgentCodexCreatePayload.
    #[serde(default)]
    pub context_mode: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub children_budget: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    /// Audit payload computed before the renderer crosses the Native boundary.
    /// Native commits it as the one canonical Change Event in the same DB tx.
    #[serde(default)]
    pub canonical_payload: Option<Value>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentWriteResult {
    entity_id: String,
    version: i64,
    change_event_uid: String,
    undo_journal_id: String,
}

pub(crate) const EVENT_AUTHORITY_FIELDS: &[&str] = &[
    "/title",
    "/note",
    "/detail",
    "/ordinal",
    "/primaryCodexId",
    "/laneGroup",
    "/locationCodexId",
    "/startTime",
    "/endTime",
    "/startMinute",
    "/endMinute",
    "/startGranularity",
    "/endGranularity",
    "/precision",
    "/kind",
    "/secret",
    "/revealSceneId",
    "/participants",
    "/sceneIds",
    "/relations",
];

fn narrative_origin_for_surface(surface: Option<&str>) -> NarrativeChangeOrigin {
    match surface {
        Some("manual") => NarrativeChangeOrigin::Human,
        Some("import") => NarrativeChangeOrigin::Import,
        _ => NarrativeChangeOrigin::AiApply,
    }
}

const HUMAN_DIRECT_CONTROLS: &[&str] = &[
    "runtime-policy",
    "actor-context",
    "typed-writer",
    "occ",
    "change-event",
    "change-feed",
];
const INTERACTIVE_AGENT_CONTROLS: &[&str] = &[
    "knowledge-write-policy",
    "stable-request-id",
    "agent-provenance",
    "field-authority",
    "typed-writer",
    "occ",
    "undo-journal",
    "change-event",
    "change-feed",
];
const INTERPRETER_PROJECTION_CONTROLS: &[&str] = &[
    "proposal-revision",
    "decision",
    "prepared-commit",
    "application-id",
    "source-basis-occ",
    "field-authority",
    "typed-writer",
];
const IMPORT_APPLY_CONTROLS: &[&str] = &[
    "import-policy",
    "source-package-evidence",
    "typed-writer",
    "occ",
    "change-event",
    "change-feed",
];
const HISTORY_REPLAY_CONTROLS: &[&str] = &[
    "original-transaction",
    "journal-lineage",
    "typed-writer",
    "occ",
    "change-event",
    "change-feed",
];
const RESTORE_OR_MIGRATION_CONTROLS: &[&str] = &[
    "exclusive-system-operation",
    "semantic-epoch-event",
    "full-rebuild-marker",
];
const KNOWN_MUTATION_CONTROLS: &[&str] = &[
    "runtime-policy",
    "actor-context",
    "knowledge-write-policy",
    "stable-request-id",
    "agent-provenance",
    "typed-writer",
    "occ",
    "source-basis-occ",
    "field-authority",
    "proposal-revision",
    "decision",
    "prepared-commit",
    "application-id",
    "undo-journal",
    "journal-lineage",
    "original-transaction",
    "change-event",
    "change-feed",
    "import-policy",
    "source-package-evidence",
    "exclusive-system-operation",
    "semantic-epoch-event",
    "full-rebuild-marker",
];

fn allowed_callers_for_route(route: &str) -> Option<&'static [&'static str]> {
    match route {
        "human-direct" => Some(&["human-ui", "manual-wrapper", "typed-domain-api"]),
        "interactive-agent-command" => Some(&[
            "chat-tool-executor",
            "manual-wrapper",
            "registered-agent-surface",
        ]),
        "interpreter-projection" => Some(&[
            "interpreter",
            "reconciler",
            "proposal-review",
            "prepared-commit-runner",
        ]),
        "import-apply" => Some(&["import-session", "import-review"]),
        "history-replay" => Some(&["history-controller", "undo-redo-command"]),
        "restore-or-migration" => {
            Some(&["restore-controller", "migration-runner", "integrity-repair"])
        }
        _ => None,
    }
}

fn required_controls_for_route(route: &str) -> Option<&'static [&'static str]> {
    match route {
        "human-direct" => Some(HUMAN_DIRECT_CONTROLS),
        "interactive-agent-command" => Some(INTERACTIVE_AGENT_CONTROLS),
        "interpreter-projection" => Some(INTERPRETER_PROJECTION_CONTROLS),
        "import-apply" => Some(IMPORT_APPLY_CONTROLS),
        "history-replay" => Some(HISTORY_REPLAY_CONTROLS),
        "restore-or-migration" => Some(RESTORE_OR_MIGRATION_CONTROLS),
        _ => None,
    }
}

fn origin_allowed_for_route(route: &str, origin: NarrativeChangeOrigin) -> bool {
    match route {
        "human-direct" => origin == NarrativeChangeOrigin::Human,
        "interactive-agent-command" | "interpreter-projection" => {
            origin == NarrativeChangeOrigin::AiApply
        }
        "import-apply" => origin == NarrativeChangeOrigin::Import,
        "history-replay" => matches!(
            origin,
            NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
        ),
        "restore-or-migration" => matches!(
            origin,
            NarrativeChangeOrigin::Restore | NarrativeChangeOrigin::Migration
        ),
        _ => false,
    }
}

/// Validate the runtime route before any renderer-originated Native writer is
/// allowed to append an audit event. The caller allowlist is deliberately
/// exact; a versioned or otherwise unknown background caller must not inherit
/// a route by merely avoiding a blacklist entry.
pub fn validate_renderer_authority_context(
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        !context.request_id.trim().is_empty(),
        "requestId must not be empty"
    );
    anyhow::ensure!(
        !context.event_uid.trim().is_empty(),
        "eventUid must not be empty"
    );
    let allowed_callers = allowed_callers_for_route(&context.authority_route)
        .ok_or_else(|| anyhow::anyhow!("Unknown mutation authority route"))?;
    anyhow::ensure!(
        allowed_callers.contains(&context.caller.as_str()),
        "Forbidden caller '{}' for authority route '{}'",
        context.caller,
        context.authority_route
    );
    anyhow::ensure!(
        origin_allowed_for_route(&context.authority_route, context.origin),
        "Origin '{}' is not valid for authority route '{}'",
        context.origin.as_str(),
        context.authority_route
    );
    let required = required_controls_for_route(&context.authority_route)
        .ok_or_else(|| anyhow::anyhow!("Unknown mutation authority route"))?;
    for control in &context.controls {
        anyhow::ensure!(
            KNOWN_MUTATION_CONTROLS.contains(&control.as_str()),
            "Unknown mutation authority control '{}'",
            control
        );
    }
    for control in required {
        anyhow::ensure!(
            context.controls.iter().any(|value| value == control),
            "Missing required control '{}' for authority route '{}'",
            control,
            context.authority_route
        );
    }
    if context.authority_route == "interactive-agent-command" {
        anyhow::ensure!(
            context
                .controls
                .iter()
                .any(|value| value == "field-authority"),
            "Interactive agent mutation requires field-authority control"
        );
    }
    if context.authority_route == "interactive-agent-command" {
        let provenance = context
            .provenance
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Interactive agent command requires provenance"))?;
        anyhow::ensure!(
            !provenance.request_id.trim().is_empty(),
            "provenance requestId is required"
        );
        anyhow::ensure!(
            !provenance.trace_id.trim().is_empty(),
            "provenance traceId is required"
        );
        if let Some(execution_id) = provenance.execution_id.as_deref() {
            anyhow::ensure!(
                !execution_id.trim().is_empty(),
                "provenance executionId must not be empty"
            );
        }
        if let Some(main_owned_id) = provenance.main_owned_provenance_id.as_deref() {
            anyhow::ensure!(
                !main_owned_id.trim().is_empty(),
                "provenance mainOwnedProvenanceId must not be empty"
            );
            anyhow::ensure!(
                provenance.execution_id.is_some(),
                "mainOwnedProvenanceId requires provenance executionId"
            );
        }
        anyhow::ensure!(
            provenance.request_id == context.request_id,
            "provenance requestId must match canonical requestId"
        );
    }
    let replay = matches!(
        context.origin,
        NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
    );
    let complete_lineage = context
        .original_transaction_id
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
        && context
            .undo_journal_id
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty());
    anyhow::ensure!(
        context.authority_route == "history-replay" && replay == complete_lineage
            || context.authority_route != "history-replay" && !replay && !complete_lineage,
        "history-replay requires undo/redo origin and complete transaction/journal lineage"
    );
    Ok(())
}

pub fn validate_renderer_authority_context_for_routes(
    context: &RendererCanonicalWriteContext,
    allowed_routes: &[&str],
) -> anyhow::Result<()> {
    validate_renderer_authority_context(context)?;
    anyhow::ensure!(
        allowed_routes.contains(&context.authority_route.as_str()),
        "Authority route '{}' is not allowed for this writer",
        context.authority_route
    );
    Ok(())
}

pub(crate) fn validate_agent_chronicle_renderer_context(
    request_id: &str,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<()> {
    validate_renderer_authority_context_for_routes(context, &["interactive-agent-command"])?;
    anyhow::ensure!(
        context.request_id == request_id,
        "agent Chronicle requestId does not match canonical authority context"
    );
    Ok(())
}

/// Validate the shared Chronicle writer for either explicit renderer aliases
/// or capability-bound Agent commands. The Electron command contract keeps
/// `agent_*` commands on `interactive-agent-command`; this Native helper only
/// accepts the canonical context selected by that entry boundary.
pub(crate) fn validate_renderer_chronicle_context(
    request_id: &str,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<()> {
    if context.authority_route == "interactive-agent-command" {
        return validate_agent_chronicle_renderer_context(request_id, context);
    }
    validate_renderer_authority_context_for_routes(
        context,
        &[
            "human-direct",
            "interactive-agent-command",
            "import-apply",
            "history-replay",
            "restore-or-migration",
        ],
    )?;
    anyhow::ensure!(
        context.request_id == request_id,
        "Chronicle requestId does not match canonical authority context"
    );
    Ok(())
}

pub(crate) fn canonical_payload_with_authority_context(
    payload: &str,
    context: &RendererCanonicalWriteContext,
) -> String {
    canonical_payload_with_derived_authority_context(payload, context, &[])
}

pub(crate) fn canonical_payload_with_derived_authority_context(
    payload: &str,
    context: &RendererCanonicalWriteContext,
    affected_authority_paths: &[String],
) -> String {
    let parsed =
        serde_json::from_str::<Value>(payload).unwrap_or_else(|_| json!({ "rawPayload": payload }));
    let mut evidence = json!({
        "validated": true,
        "status": "validated",
        "authorityRoute": context.authority_route,
        "caller": context.caller,
        "origin": context.origin.as_str(),
        "callerAllowlisted": true,
        "originRouteMatched": true,
        "requiredControlsValidated": true,
        "fieldAuthorityValidated": context.authority_route != "interactive-agent-command"
            || context.controls.iter().any(|control| control == "field-authority"),
        "fieldAuthorityDecision": if affected_authority_paths.is_empty() {
            "not-required"
        } else {
            "validated"
        },
        "affectedAuthorityPaths": affected_authority_paths,
        "replayLineageValidated": context.authority_route == "history-replay",
        "controls": context.controls,
    });
    if let Some(authority_session_id) = context.authority_session_id.as_deref() {
        evidence["authoritySessionId"] = json!(authority_session_id);
    }
    if let Some(provenance) = &context.provenance {
        evidence["provenance"] = serde_json::to_value(provenance).unwrap_or(Value::Null);
    }
    if let Value::Object(mut object) = parsed {
        object.insert(
            "authorityRoute".to_string(),
            Value::String(context.authority_route.clone()),
        );
        object.insert(
            "authorityCaller".to_string(),
            Value::String(context.caller.clone()),
        );
        object.insert("authorityEvidence".to_string(), evidence);
        Value::Object(object).to_string()
    } else {
        json!({
            "authorityRoute": context.authority_route,
            "authorityCaller": context.caller,
            "authorityEvidence": evidence,
            "payload": parsed,
        })
        .to_string()
    }
}

fn all_authority_paths(entity_type: &str) -> &'static [&'static str] {
    match entity_type {
        "codex_entry" | "codex-entry" => &[
            "/type",
            "/name",
            "/summary",
            "/content",
            "/aliases",
            "/excludedAliases",
            "/readings",
            "/tagsCache",
            "/parentId",
            "/contextMode",
            "/icon",
            "/childrenBudget",
            "/notes",
        ],
        "snippet" => &["/title", "/content", "/sceneId"],
        "foreshadow" => &[
            "/title",
            "/intent",
            "/notes",
            "/loadBearing",
            "/payoffConfirmed",
            "/abandoned",
            "/secret",
        ],
        "event" | "chronicle-event" => EVENT_AUTHORITY_FIELDS,
        _ => &[],
    }
}

fn authority_path_for_field<'a>(
    entity_type: &str,
    field: &str,
    all_paths: &'a [&'a str],
) -> Option<&'a str> {
    let field = field.trim_start_matches('/');
    let alias = match (entity_type, field) {
        // The typed Codex writer calls the relation used to update the
        // denormalized cache `tags`; the authority surface owns the cache.
        ("codex_entry" | "codex-entry", "tags") => Some("/tagsCache"),
        // Association commands encode their affected collection in the
        // operation rather than in the `fields` array.
        ("event" | "chronicle-event", "codexEntryIds") => Some("/participants"),
        _ => None,
    };
    alias.or_else(|| {
        all_paths
            .iter()
            .copied()
            .find(|path| path.trim_start_matches('/') == field)
    })
}

fn paths_from_field_list(
    entity_type: &str,
    object: &serde_json::Map<String, Value>,
    all_paths: &[&str],
) -> Option<Vec<String>> {
    let fields = object.get("fields")?.as_array()?;
    if fields.is_empty() {
        return None;
    }
    let mut paths = Vec::with_capacity(fields.len());
    for field in fields {
        let field = field.as_str()?;
        let Some(path) = authority_path_for_field(entity_type, field, all_paths) else {
            // An unknown field must not silently turn Field Authority off. A
            // caller-controlled or future field is handled conservatively by
            // the all-path fallback in the caller.
            return None;
        };
        paths.push(path.to_string());
    }
    paths.sort();
    paths.dedup();
    Some(paths)
}

fn authority_paths_for_canonical_event(event: &AppendChangeEvent) -> Vec<String> {
    let Some(entity_type) = event.entity_type.as_deref() else {
        return Vec::new();
    };
    let all_paths = all_authority_paths(entity_type);
    if all_paths.is_empty() {
        return Vec::new();
    }

    // Association writes do not carry a `fields` list, but their operation is
    // itself the Native-owned statement of the affected aggregate path.
    let operation_paths: &[&str] = match event.op_type.as_str() {
        "event.participants" => &["/participants"],
        "event.stamp" | "event.unstamp" => &["/sceneIds"],
        "event.relation_add" | "event.relation_remove" => &["/relations"],
        _ => &[],
    };
    if !operation_paths.is_empty() {
        return operation_paths
            .iter()
            .map(|path| (*path).to_string())
            .collect();
    }

    let op_is_create = event.op_type.ends_with(".create")
        || event.op_type.ends_with(".restore")
        || event.op_type.ends_with(".delete");
    if op_is_create {
        return all_paths.iter().map(|path| (*path).to_string()).collect();
    }

    let parsed = serde_json::from_str::<Value>(&event.payload).ok();
    let Some(object) = parsed.as_ref().and_then(Value::as_object) else {
        return all_paths.iter().map(|path| (*path).to_string()).collect();
    };

    if let Some(paths) = paths_from_field_list(entity_type, object, all_paths) {
        return paths;
    }

    let mut paths = Vec::new();
    let mut unknown_field = false;
    for field in object.keys() {
        if matches!(
            field.as_str(),
            "requestHash" | "eventId" | "causeEventId" | "effectEventId"
        ) {
            continue;
        }
        if let Some(path) = authority_path_for_field(entity_type, field, all_paths) {
            paths.push(path.to_string());
        } else {
            unknown_field = true;
        }
    }
    if unknown_field || paths.is_empty() {
        return all_paths.iter().map(|path| (*path).to_string()).collect();
    }
    paths.sort();
    paths.dedup();
    paths
}

fn authority_entity_kind(entity_type: &str) -> &str {
    match entity_type {
        "codex_entry" => "codex-entry",
        "chronicle-event" => "event",
        other => other,
    }
}

pub(crate) fn validate_agent_field_authority_for_entity(
    conn: &rusqlite::Connection,
    project_id: &str,
    entity_kind: &str,
    entity_id: &str,
    paths: &[String],
    updated_at: &str,
) -> anyhow::Result<()> {
    validate_agent_field_authority_for_entity_with_legacy_check(
        conn,
        project_id,
        entity_kind,
        entity_id,
        paths,
        updated_at,
        true,
    )
}

pub(crate) fn record_agent_field_authority_for_entity(
    conn: &rusqlite::Connection,
    project_id: &str,
    entity_kind: &str,
    entity_id: &str,
    paths: &[String],
    updated_at: &str,
) -> anyhow::Result<()> {
    validate_or_record_agent_field_authority_for_entity(
        conn,
        project_id,
        entity_kind,
        entity_id,
        paths,
        updated_at,
        AgentFieldAuthorityAction::Record,
        None,
    )
}

fn validate_agent_field_authority_for_entity_with_legacy_check(
    conn: &rusqlite::Connection,
    project_id: &str,
    entity_kind: &str,
    entity_id: &str,
    paths: &[String],
    updated_at: &str,
    check_legacy_value: bool,
) -> anyhow::Result<()> {
    validate_or_record_agent_field_authority_for_entity(
        conn,
        project_id,
        entity_kind,
        entity_id,
        paths,
        updated_at,
        AgentFieldAuthorityAction::Validate { check_legacy_value },
        None,
    )
}

enum AgentFieldAuthorityAction {
    Validate { check_legacy_value: bool },
    Record,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgentFieldAccess {
    Unprotected,
    Human,
    Locked,
}

pub(crate) fn agent_field_access(
    conn: &rusqlite::Connection,
    project_id: &str,
    entity_kind: &str,
    entity_id: &str,
    path: &str,
    check_legacy_value: bool,
) -> anyhow::Result<AgentFieldAccess> {
    anyhow::ensure!(
        path.starts_with('/') && !path.contains('*') && !path.ends_with('/'),
        "NEX_FIELD_AUTHORITY_PATH_INVALID: Native derived an invalid field path"
    );
    let owned: Option<(String, i64)> = conn
        .query_row(
            "SELECT owner_kind, explicit_lock
               FROM narrative_field_authority
              WHERE project_id = ?1 AND entity_kind = ?2
                AND entity_id = ?3 AND field_path = ?4",
            rusqlite::params![project_id, entity_kind, entity_id, path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let legacy_human = check_legacy_value
        && owned.is_none()
        && crate::narrative_extraction::legacy_value_present(
            conn,
            project_id,
            entity_kind,
            entity_id,
            path,
        )?;
    Ok(match owned.as_ref() {
        Some((_, lock)) if *lock != 0 => AgentFieldAccess::Locked,
        Some((owner, _)) if owner == "human" => AgentFieldAccess::Human,
        _ if legacy_human => AgentFieldAccess::Human,
        _ => AgentFieldAccess::Unprotected,
    })
}

#[allow(clippy::too_many_arguments)]
fn validate_or_record_agent_field_authority_for_entity(
    conn: &rusqlite::Connection,
    project_id: &str,
    entity_kind: &str,
    entity_id: &str,
    paths: &[String],
    updated_at: &str,
    action: AgentFieldAuthorityAction,
    exemption: Option<&EventFieldOverride<'_>>,
) -> anyhow::Result<()> {
    let (check_legacy_value, record) = match action {
        AgentFieldAuthorityAction::Validate { check_legacy_value } => (check_legacy_value, false),
        AgentFieldAuthorityAction::Record => (false, true),
    };
    if paths.is_empty() {
        return Ok(());
    }
    for path in paths {
        let access = agent_field_access(
            conn,
            project_id,
            entity_kind,
            entity_id,
            path,
            check_legacy_value,
        )?;
        anyhow::ensure!(
            access == AgentFieldAccess::Unprotected
                || (access == AgentFieldAccess::Human
                    && exemption.is_some_and(|value| value.covers(
                        project_id,
                        entity_kind,
                        entity_id,
                        path
                    ))),
            "NEX_FIELD_AUTHORITY_DENIED: '{}' on {} '{}' is human-owned or locked",
            path,
            entity_kind,
            entity_id
        );
    }
    if !record {
        return Ok(());
    }
    for path in paths {
        conn.execute(
            "INSERT INTO narrative_field_authority
                (project_id, entity_kind, entity_id, field_path, owner_kind,
                 explicit_lock, version, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?6, 0, 0, ?5)
             ON CONFLICT(project_id, entity_kind, entity_id, field_path)
             DO UPDATE SET owner_kind = CASE
                    WHEN narrative_field_authority.owner_kind = 'human'
                    THEN 'human' ELSE excluded.owner_kind END,
                 version = narrative_field_authority.version + 1,
                 updated_at = excluded.updated_at",
            rusqlite::params![
                project_id,
                entity_kind,
                entity_id,
                path,
                updated_at,
                if exemption.is_some_and(|value| value.covers(
                    project_id,
                    entity_kind,
                    entity_id,
                    path
                )) {
                    "human"
                } else {
                    "ai"
                }
            ],
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn preflight_agent_field_authority(
    conn: &rusqlite::Connection,
    project_id: &str,
    entity_kind: &str,
    entity_id: &str,
    paths: &[String],
    updated_at: &str,
    surface: Option<&str>,
    renderer_context: Option<&RendererCanonicalWriteContext>,
) -> anyhow::Result<()> {
    // Renderer writes carry the full canonical context. Standalone MCP has no
    // renderer context, but it is still an AI mutation surface and must run
    // the same field-authority preflight inside the writer transaction.
    let is_interactive_agent = renderer_context
        .is_some_and(|context| context.authority_route == "interactive-agent-command");
    let is_mcp = surface == Some("mcp");
    if is_interactive_agent || is_mcp {
        // An old non-empty value is treated as human until an explicit Field
        // Authority row exists. MCP has no renderer migration context, so it
        // must keep this fail-closed fallback as well as enforce explicit
        // human/lock rows. Successful MCP writes record AI ownership below;
        // a historical MCP journal is not sufficient evidence to promote an
        // arbitrary field because it may describe a different field or an
        // earlier human edit.
        validate_agent_field_authority_for_entity_with_legacy_check(
            conn,
            project_id,
            entity_kind,
            entity_id,
            paths,
            updated_at,
            true,
        )?;
    }
    Ok(())
}

fn record_agent_field_authority(
    conn: &rusqlite::Connection,
    project_id: &str,
    event: &AppendChangeEvent,
    paths: &[String],
    exemption: Option<&EventFieldOverride<'_>>,
) -> anyhow::Result<()> {
    let Some(entity_type) = event.entity_type.as_deref() else {
        anyhow::ensure!(
            paths.is_empty(),
            "Agent field authority requires an entity type"
        );
        return Ok(());
    };
    let Some(entity_id) = event.entity_id.as_deref() else {
        anyhow::ensure!(
            paths.is_empty(),
            "Agent field authority requires an entity id"
        );
        return Ok(());
    };
    let updated_at = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(event.timestamp)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339();
    validate_or_record_agent_field_authority_for_entity(
        conn,
        project_id,
        authority_entity_kind(entity_type),
        entity_id,
        paths,
        &updated_at,
        AgentFieldAuthorityAction::Record,
        exemption,
    )
}

fn validate_renderer_codex_identity(
    project_id: &str,
    session_id: &str,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<()> {
    anyhow::ensure!(!project_id.trim().is_empty(), "projectId must not be empty");
    anyhow::ensure!(!session_id.trim().is_empty(), "sessionId must not be empty");
    anyhow::ensure!(
        !context.request_id.trim().is_empty(),
        "requestId must not be empty"
    );
    anyhow::ensure!(
        !context.event_uid.trim().is_empty(),
        "eventUid must not be empty"
    );
    validate_renderer_authority_context_for_routes(
        context,
        &[
            "human-direct",
            "interactive-agent-command",
            "import-apply",
            "history-replay",
            "restore-or-migration",
        ],
    )?;
    let replay = matches!(
        context.origin,
        NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
    );
    let complete_lineage = context
        .original_transaction_id
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
        && context
            .undo_journal_id
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty());
    anyhow::ensure!(
        replay == complete_lineage
            && (replay
                || (context.original_transaction_id.is_none()
                    && context.undo_journal_id.is_none())),
        "undo/redo origin requires originalTransactionId and undoJournalId"
    );
    Ok(())
}

fn renderer_cause_kind(origin: NarrativeChangeOrigin) -> NarrativeChangeCauseKind {
    match origin {
        NarrativeChangeOrigin::Undo => NarrativeChangeCauseKind::Undo,
        NarrativeChangeOrigin::Redo => NarrativeChangeCauseKind::Redo,
        _ => NarrativeChangeCauseKind::Forward,
    }
}

pub(crate) fn is_forward_chronicle_edit(context: Option<&RendererCanonicalWriteContext>) -> bool {
    context.is_none_or(|context| matches!(context.origin,
        NarrativeChangeOrigin::Human | NarrativeChangeOrigin::AiApply | NarrativeChangeOrigin::Import))
}

fn is_renderer_replay(context: Option<&RendererCanonicalWriteContext>) -> bool {
    context.is_some_and(|context| {
        matches!(
            context.origin,
            NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
        )
    })
}

fn validate_renderer_replay_lineage_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    context: Option<&RendererCanonicalWriteContext>,
) -> anyhow::Result<()> {
    let Some(context) = context.filter(|context| {
        matches!(
            context.origin,
            NarrativeChangeOrigin::Undo | NarrativeChangeOrigin::Redo
        )
    }) else {
        return Ok(());
    };
    require_replay_lineage_in_project(
        conn,
        project_id,
        context
            .original_transaction_id
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("originalTransactionId is required"))?,
        context
            .undo_journal_id
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("undoJournalId is required"))?,
    )
}

fn change_occurred_at(timestamp: i64) -> anyhow::Result<String> {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(timestamp)
        .map(|value| value.to_rfc3339())
        .ok_or_else(|| anyhow::anyhow!("canonical Change Event timestamp is out of range"))
}

// This bridge carries the full canonical and narrative write context across
// the single transaction; keeping the values explicit makes the authority
// boundary visible at each writer call site.
#[allow(clippy::too_many_arguments)]
fn append_agent_forward_change_result_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    session_id: &str,
    surface: Option<&str>,
    request_id: Option<&str>,
    undo_journal_id: &str,
    canonical_event: &AppendChangeEvent,
    narrative_events: Option<Vec<NarrativeChangeEventInput>>,
    renderer_context: Option<&RendererCanonicalWriteContext>,
    author_paths: Option<&[String]>,
    exemption: Option<&EventFieldOverride<'_>>,
) -> anyhow::Result<AppendCanonicalNarrativeChangeResult> {
    let is_event_update = canonical_event.op_type == "event.update"
        && canonical_event.entity_type.as_deref() == Some("event");
    let exemption = exemption.filter(|_| is_event_update);
    let mut events = match narrative_events {
        Some(events) => events,
        None => {
            let row =
                grimodex_core::undo_journal::load_undo_journal(conn, project_id, undo_journal_id)?;
            let mut event = event_from_undo_journal_row(
                &row,
                renderer_context.map_or(NarrativeChangeCauseKind::Forward, |context| {
                    renderer_cause_kind(context.origin)
                }),
            )?;
            if row.entity_kind == "snippet" && event.mutation_kind == "create" {
                // The compact undo snapshot omits fields covered by Feed continuity.
                let snapshot =
                    crate::snippet_writes::collect_snapshot(conn, project_id, &row.entity_id)?;
                event.after_version = snapshot_version(&snapshot);
                event.after_digest = Some(narrative_snapshot_digest(&snapshot)?);
            }
            if row.entity_kind == "codex_entry" && event.mutation_kind == "create" {
                let snapshot = collect_codex_entry_snapshot(conn, &row.entity_id)?;
                event.after_digest = Some(narrative_snapshot_digest(&snapshot)?);
            }
            vec![event]
        }
    };
    normalize_foreshadow_feed_events_in_tx(conn, project_id, &mut events)?;
    let affected_authority_paths = || author_paths.map(<[String]>::to_vec)
        .unwrap_or_else(|| authority_paths_for_canonical_event(canonical_event));
    let canonical_event = if let Some(context) = renderer_context {
        validate_renderer_authority_context(context)?;
        let affected_authority_paths = affected_authority_paths();
        if context.authority_route == "interactive-agent-command" {
            record_agent_field_authority(
                conn,
                project_id,
                canonical_event,
                &affected_authority_paths,
                exemption,
            )?;
        }
        let mut annotated = canonical_event.clone();
        annotated.payload = canonical_payload_with_derived_authority_context(
            &canonical_event.payload,
            context,
            &affected_authority_paths,
        );
        annotated
    } else if surface == Some("mcp") {
        // MCP is a standalone AI surface, so it cannot provide the renderer
        // capability context. Record only the paths covered by the override
        // as human-owned, including legacy paths without an authority row.
        let affected_authority_paths = affected_authority_paths();
        record_agent_field_authority(
            conn,
            project_id,
            canonical_event,
            &affected_authority_paths,
            exemption,
        )?;
        if matches!(
            canonical_event.op_type.as_str(),
            "event.relation_add" | "event.relation_remove"
        ) {
            let relation_payload = serde_json::from_str::<Value>(&canonical_event.payload)?;
            let effect_event_id = relation_payload
                .get("effectEventId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "MCP relation Change Event must carry a non-empty effectEventId"
                    )
                })?;
            let relation_paths = vec!["/relations".to_string()];
            record_agent_field_authority_for_entity(
                conn,
                project_id,
                "event",
                effect_event_id,
                &relation_paths,
                &change_occurred_at(canonical_event.timestamp)?,
            )?;
        }
        canonical_event.clone()
    } else {
        canonical_event.clone()
    };
    let append = append_canonical_and_narrative_change_in_tx(
        conn,
        project_id,
        session_id,
        &canonical_event,
        &AppendNarrativeChangeTransactionInput {
            project_id: project_id.to_string(),
            request_id: renderer_context
                .map(|context| context.request_id.as_str())
                .or(request_id)
                .unwrap_or(&canonical_event.event_uid)
                .to_string(),
            source_domain: canonical_event.op_type.clone(),
            source_change_event_uid: canonical_event.event_uid.clone(),
            cause_kind: renderer_context.map_or(NarrativeChangeCauseKind::Forward, |context| {
                renderer_cause_kind(context.origin)
            }),
            origin: renderer_context.map_or_else(
                || narrative_origin_for_surface(surface),
                |context| context.origin,
            ),
            original_transaction_id: renderer_context
                .and_then(|context| context.original_transaction_id.clone()),
            commit_id: None,
            journal_id: None,
            undo_journal_id: Some(
                renderer_context
                    .and_then(|context| context.undo_journal_id.as_deref())
                    .unwrap_or(undo_journal_id)
                    .to_string(),
            ),
            application_ids: vec![],
            occurred_at: change_occurred_at(canonical_event.timestamp)?,
            events,
        },
    )?;
    Ok(append)
}

#[allow(clippy::too_many_arguments)]
fn append_agent_forward_change_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    session_id: &str,
    surface: Option<&str>,
    request_id: Option<&str>,
    undo_journal_id: &str,
    canonical_event: &AppendChangeEvent,
    narrative_events: Option<Vec<NarrativeChangeEventInput>>,
    renderer_context: Option<&RendererCanonicalWriteContext>,
) -> anyhow::Result<String> {
    Ok(append_agent_forward_change_result_in_tx(
        conn,
        project_id,
        session_id,
        surface,
        request_id,
        undo_journal_id,
        canonical_event,
        narrative_events,
        renderer_context,
        None,
        None,
    )?
    .narrative
    .transaction_id)
}

fn normalize_foreshadow_feed_events_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    events: &mut [NarrativeChangeEventInput],
) -> anyhow::Result<()> {
    // The shared core Foreshadow writer deliberately stores a compact root row
    // in its Undo Journal.  The C1 Feed root, however, is the full aggregate
    // used by the manual Native writer (setups, payoffs, support edges, and
    // Codex links included).  Normalize the AI writer's event to that same
    // canonical snapshot before appending it, and use the existing Feed head
    // for the before state so a later delete/restore can chain without a
    // root-only/aggregate digest split.
    for event in events {
        if event.object_key.get("kind").and_then(Value::as_str) != Some("foreshadow") {
            continue;
        }
        let current = if event.mutation_kind == "delete" {
            None
        } else {
            crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
                conn,
                project_id,
                &event.object_key,
            )?
        };
        if let Some(snapshot) = current {
            if matches!(
                event.mutation_kind.as_str(),
                "create" | "update" | "restore"
            ) {
                event.after_version = snapshot_version(&snapshot);
                event.after_digest = Some(narrative_snapshot_digest(&snapshot)?);
            }
        }
        if matches!(event.mutation_kind.as_str(), "update" | "delete") {
            let identity = crate::canonical_feed_snapshots::object_key_identity(&event.object_key)?;
            if let Some((version, digest)) =
                crate::narrative_extraction::change_feed::previous_event_after_state(
                    conn, project_id, &identity,
                )?
            {
                event.before_version = version;
                event.before_digest = digest;
            }
        }
    }
    Ok(())
}

fn record_manual_event_fields(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_id: &str,
    surface: Option<&str>,
    fields: &[&str],
    updated_at: &str,
) -> anyhow::Result<()> {
    if surface != Some("manual") {
        return Ok(());
    }
    crate::narrative_extraction::record_human_field_write(
        conn, project_id, "event", event_id, fields, updated_at,
    )
}

const CODEX_ENTRY_AUTHORITY_FIELDS: &[&str] = &[
    "/type",
    "/name",
    "/summary",
    "/content",
    "/aliases",
    "/excludedAliases",
    "/readings",
    "/tagsCache",
    "/parentId",
    "/contextMode",
    "/icon",
    "/childrenBudget",
    "/notes",
];

fn record_manual_codex_entry_fields(
    conn: &rusqlite::Connection,
    project_id: &str,
    entry_id: &str,
    surface: Option<&str>,
    fields: &[&str],
    updated_at: &str,
) -> anyhow::Result<()> {
    if surface != Some("manual") {
        return Ok(());
    }
    crate::narrative_extraction::record_human_field_write(
        conn,
        project_id,
        "codex-entry",
        entry_id,
        fields,
        updated_at,
    )
}

fn manual_update_fields(payload: &AgentCodexUpdatePayload) -> Vec<&'static str> {
    [
        payload.type_slug.as_ref().map(|_| "/type"),
        payload.name.as_ref().map(|_| "/name"),
        payload.summary.as_ref().map(|_| "/summary"),
        payload.content.as_ref().map(|_| "/content"),
        payload.aliases.as_ref().map(|_| "/aliases"),
        payload
            .excluded_aliases
            .as_ref()
            .map(|_| "/excludedAliases"),
        payload.readings.as_ref().map(|_| "/readings"),
        payload.tags_cache.as_ref().map(|_| "/tagsCache"),
        payload.parent_id.as_ref().map(|_| "/parentId"),
        payload.context_mode.as_ref().map(|_| "/contextMode"),
        payload.icon.as_ref().map(|_| "/icon"),
        payload.children_budget.as_ref().map(|_| "/childrenBudget"),
        payload.notes.as_ref().map(|_| "/notes"),
    ]
    .into_iter()
    .flatten()
    .collect()
}

fn codex_patch_invalidates_linked_foreshadows(payload: &AgentCodexUpdatePayload) -> bool {
    payload.name.is_some()
        || payload.aliases.is_some()
        || payload.summary.is_some()
        || payload.content.is_some()
}

fn invalidate_linked_foreshadows_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    codex_entry_id: &str,
    now_millis: i64,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    let mut statement = conn.prepare(
        "SELECT json_object(
             'id', foreshadow.id,
             'projectId', foreshadow.project_id,
             'version', foreshadow.version,
             'codexLinkDirtyAt', foreshadow.codex_link_dirty_at,
             'updatedAt', foreshadow.updated_at
           )
           FROM foreshadows foreshadow
           JOIN foreshadow_codex_links link ON link.foreshadow_id = foreshadow.id
          WHERE foreshadow.project_id = ?1 AND link.codex_entry_id = ?2
          ORDER BY foreshadow.id",
    )?;
    let before = statement
        .query_map(rusqlite::params![project_id, codex_entry_id], |row| {
            row.get::<_, String>(0)
        })?
        .map(|row| {
            let raw = row?;
            serde_json::from_str::<Value>(&raw).map_err(Into::into)
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    drop(statement);
    if before.is_empty() {
        return Ok(Vec::new());
    }
    let updated = conn.execute(
        "UPDATE foreshadows
            SET codex_link_dirty_at = ?1,
                version = version + 1,
                updated_at = ?1
          WHERE project_id = ?2
            AND id IN (
                SELECT foreshadow_id
                  FROM foreshadow_codex_links
                 WHERE codex_entry_id = ?3
            )",
        rusqlite::params![now_millis, project_id, codex_entry_id],
    )?;
    anyhow::ensure!(
        updated == before.len(),
        "linked Foreshadow invalidation changed an unexpected number of rows"
    );

    before
        .into_iter()
        .map(|before| {
            let foreshadow_id = before
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("Foreshadow invalidation snapshot has no id"))?;
            let after_raw: String = conn.query_row(
                "SELECT json_object(
                     'id', id,
                     'projectId', project_id,
                     'version', version,
                     'codexLinkDirtyAt', codex_link_dirty_at,
                     'updatedAt', updated_at
                   )
                   FROM foreshadows
                  WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![foreshadow_id, project_id],
                |row| row.get(0),
            )?;
            let after: Value = serde_json::from_str(&after_raw)?;
            let changed_paths = vec!["/codexLinkDirtyAt".to_string()];
            Ok(NarrativeChangeEventInput {
                object_key: json!({
                    "kind": "foreshadow",
                    "foreshadowId": foreshadow_id,
                }),
                change_kind: "metadata".to_string(),
                mutation_kind: "update".to_string(),
                before_version: snapshot_version(&before),
                before_digest: Some(narrative_snapshot_digest(&before)?),
                after_version: snapshot_version(&after),
                after_digest: Some(narrative_snapshot_digest(&after)?),
                changed_paths: changed_paths.clone(),
                text_impact: None,
                structural_impact: Some(json!({ "changedPaths": changed_paths })),
            })
        })
        .collect()
}

fn linked_foreshadow_rows(
    conn: &rusqlite::Connection,
    project_id: &str,
    codex_entry_id: &str,
) -> anyhow::Result<Vec<Value>> {
    let rows = Database::execute_with_conn(
        conn,
        "SELECT foreshadow.*
           FROM foreshadows foreshadow
           JOIN foreshadow_codex_links link ON link.foreshadow_id = foreshadow.id
          WHERE foreshadow.project_id = ?1 AND link.codex_entry_id = ?2
          ORDER BY foreshadow.id",
        &[
            Value::String(project_id.to_string()),
            Value::String(codex_entry_id.to_string()),
        ],
        "all",
    )?;
    Ok(rows.into_iter().map(Value::Object).collect())
}

fn idempotency_hash<T: Serialize>(domain: &str, payload: &T) -> anyhow::Result<String> {
    let mut canonical = serde_json::to_value((domain, payload))?;
    canonicalize_json_value(&mut canonical);
    let body = serde_json::to_vec(&canonical)?;
    Ok(hex::encode(Sha256::digest(body)))
}

fn canonicalize_json_value(value: &mut Value) {
    match value {
        Value::Array(items) => {
            for item in items {
                canonicalize_json_value(item);
            }
        }
        Value::Object(object) => {
            let mut entries: Vec<_> = std::mem::take(object).into_iter().collect();
            for (_, child) in &mut entries {
                canonicalize_json_value(child);
            }
            entries.sort_by(|(left, _), (right, _)| left.cmp(right));
            object.extend(entries);
        }
        _ => {}
    }
}

fn normalize_prosemirror_for_idempotency(raw: &str) -> String {
    fn strip_volatile_authorship_timestamp(value: &mut Value) {
        match value {
            Value::Array(items) => {
                for item in items {
                    strip_volatile_authorship_timestamp(item);
                }
            }
            Value::Object(object) => {
                if object.get("type").and_then(Value::as_str) == Some("authorship") {
                    if let Some(Value::Object(attrs)) = object.get_mut("attrs") {
                        attrs.remove("timestamp");
                    }
                }
                for child in object.values_mut() {
                    strip_volatile_authorship_timestamp(child);
                }
            }
            _ => {}
        }
    }

    let Ok(mut parsed) = serde_json::from_str::<Value>(raw) else {
        return raw.to_string();
    };
    strip_volatile_authorship_timestamp(&mut parsed);
    canonicalize_json_value(&mut parsed);
    serde_json::to_string(&parsed).unwrap_or_else(|_| raw.to_string())
}

fn normalize_tag_set(tags: &[String]) -> Vec<String> {
    let mut normalized = tags
        .iter()
        .map(|tag| tag.trim())
        .filter(|tag| !tag.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    normalized.sort();
    normalized.dedup();
    normalized
}

fn require_agent_request_id(request_id: Option<&str>) -> anyhow::Result<&str> {
    let request_id = request_id
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("requestId is required"))?;
    Ok(request_id)
}

// Stamp MCP Markdown bodies after hashing the original request so retries keep the same identity.
fn stamp_mcp_body(
    content: &mut Option<String>,
    spans: &mut [AuthorshipSpanInput],
    now: &str,
) -> anyhow::Result<()> {
    let (Some(content), Some(span)) = (
        content.as_mut(),
        spans
            .iter_mut()
            .find(|span| span.source == "ai" && span.model.as_deref() == Some(LANE_CONTENT_MODEL)),
    ) else {
        return Ok(());
    };
    let mut doc: Value = serde_json::from_str(content)?;
    let marks = json!([{"type": "authorship", "attrs": {
        "source": "ai", "model": null, "timestamp": now,
        "chatMessageId": null, "traceId": null,
    }}]);
    // MCP's Markdown converter stores literal Markdown in paragraph text nodes.
    for paragraph in doc["content"].as_array_mut().into_iter().flatten() {
        if paragraph["type"] == "paragraph" {
            for node in paragraph["content"].as_array_mut().into_iter().flatten() {
                if node["type"] == "text" {
                    node["marks"] = marks.clone();
                }
            }
        }
    }
    *content = doc.to_string();
    span.timestamp = Some(now.to_owned());
    Ok(())
}

fn codex_create_request_hash(
    payload: &AgentCodexCreatePayload,
    tags: Option<&[String]>,
) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.request_id = None;
    normalized.entry_id = None;
    normalized.session_id.clear();
    normalized.summary = Some(normalized.summary.unwrap_or_default());
    normalized.content = Some(normalize_prosemirror_for_idempotency(
        normalized.content.as_deref().unwrap_or("{}"),
    ));
    match tags {
        Some(tags) => {
            idempotency_hash("agent_codex_create", &(normalized, normalize_tag_set(tags)))
        }
        None => idempotency_hash("agent_codex_create", &normalized),
    }
}

fn codex_update_request_hash(
    payload: &AgentCodexUpdatePayload,
    tags: Option<&[String]>,
) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.session_id.clear();
    normalized.surface = None;
    normalized.timelapse_doc_step_coverage = None;
    match tags {
        Some(tags) => {
            idempotency_hash("agent_codex_update", &(normalized, normalize_tag_set(tags)))
        }
        None => idempotency_hash("agent_codex_update", &normalized),
    }
}

fn renderer_codex_request_hash<T: Serialize>(
    domain: &str,
    payload: &T,
    context: &RendererCanonicalWriteContext,
    tags: Option<&[String]>,
) -> anyhow::Result<String> {
    let mut payload = serde_json::to_value(payload)?;
    if let Some(object) = payload.as_object_mut() {
        object.remove("requestId");
        object.remove("sessionId");
        object.remove("timelapseDocStepCoverage");
    }
    let mut context = serde_json::to_value(context)?;
    if let Some(object) = context.as_object_mut() {
        object.remove("requestId");
        object.remove("eventUid");
    }
    idempotency_hash(
        domain,
        &json!({
            "payload": payload,
            "context": context,
            "tags": tags.map(normalize_tag_set),
        }),
    )
}

fn attach_maintenance_transaction_id(
    conn: &rusqlite::Connection,
    project_id: &str,
    result: &AgentWriteResult,
) -> anyhow::Result<Value> {
    let transaction_id = crate::narrative_extraction::change_feed::transaction_id_for_source_event(
        conn,
        project_id,
        &result.change_event_uid,
    )?
    .ok_or_else(|| {
        anyhow::anyhow!(
            "Narrative Change Feed transaction missing for canonical event '{}'",
            result.change_event_uid
        )
    })?;
    let mut value = serde_json::to_value(result)?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("Agent write receipt must serialize as an object"))?;
    object.insert(
        "maintenanceTransactionId".to_string(),
        Value::String(transaction_id),
    );
    Ok(value)
}

fn apply_renderer_codex_create_fields(
    conn: &rusqlite::Connection,
    project_id: &str,
    entry_id: &str,
    undo_journal_id: &str,
    context: &RendererCanonicalWriteContext,
) -> anyhow::Result<()> {
    let updated = conn.execute(
        "UPDATE codex_entries
            SET context_mode = COALESCE(?3, context_mode),
                icon = ?4,
                children_budget = COALESCE(?5, children_budget),
                notes = ?6
          WHERE id = ?1 AND project_id = ?2",
        rusqlite::params![
            entry_id,
            project_id,
            context.context_mode,
            context.icon,
            context.children_budget,
            context.notes,
        ],
    )?;
    anyhow::ensure!(
        updated == 1,
        "Codex entry '{}' escaped its project during renderer create",
        entry_id
    );
    if !is_renderer_replay(Some(context)) {
        let after_json = grimodex_core::undo_journal::codex_update_after_snapshot(
            conn,
            entry_id,
            &collect_codex_entry_snapshot(conn, entry_id)?.to_string(),
        )?;
        let journal_updated = conn.execute(
            "UPDATE undo_journal
                SET after_json = ?3
              WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![undo_journal_id, project_id, after_json],
        )?;
        anyhow::ensure!(
            journal_updated == 1,
            "Codex create Undo Journal '{}' is missing from its transaction",
            undo_journal_id
        );
    }
    Ok(())
}

fn snippet_create_request_hash(payload: &AgentSnippetCreatePayload) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.request_id = None;
    normalized.snippet_id = None;
    normalized.session_id.clear();
    normalized.content = Some(normalize_prosemirror_for_idempotency(
        normalized.content.as_deref().unwrap_or("{}"),
    ));
    idempotency_hash("agent_snippet_create", &normalized)
}

fn event_create_request_hash(payload: &AgentEventCreatePayload) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.request_id.clear();
    normalized.event_id = None;
    normalized.session_id.clear();
    normalized.surface = None;
    normalized.detail = normalized
        .detail
        .as_deref()
        .map(normalize_prosemirror_for_idempotency);
    normalized.title = Some(normalized.title.unwrap_or_default());
    // Keep the original fingerprint for requests saved before append-on-create.
    normalized.ordinal = Some(normalized.ordinal.unwrap_or_else(|| "a0".to_string()));
    normalized.precision = Some(normalized.precision.unwrap_or_else(|| "exact".to_string()));
    normalized.kind = Some(normalized.kind.unwrap_or_else(|| "generic".to_string()));
    normalized.start_granularity = Some(
        normalized
            .start_granularity
            .unwrap_or_else(|| "none".to_string()),
    );
    normalized.end_granularity = Some(
        normalized
            .end_granularity
            .unwrap_or_else(|| "none".to_string()),
    );
    normalized.secret = Some(normalized.secret.unwrap_or(false));
    normalized.reveal_scene_id = normalized.reveal_scene_id.filter(|value| !value.is_empty());
    normalized.participant_codex_ids = Some(normalize_id_set(normalized.participant_codex_ids));
    normalized.scene_ids = Some(normalize_id_set(normalized.scene_ids));
    idempotency_hash("agent_event_create", &normalized)
}

fn event_update_request_hash(payload: &AgentEventUpdatePayload) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.session_id.clear();
    normalized.surface = None;
    idempotency_hash("agent_event_update", &normalized)
}

fn event_delete_request_hash(payload: &AgentEventIdPayload) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.session_id.clear();
    normalized.surface = None;
    idempotency_hash("agent_event_delete", &normalized)
}

fn event_participants_request_hash(
    payload: &AgentEventParticipantsPayload,
) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.session_id.clear();
    normalized.surface = None;
    normalized.codex_entry_ids.sort();
    normalized.codex_entry_ids.dedup();
    idempotency_hash("agent_event_participants", &normalized)
}

fn normalize_id_set(ids: Option<Vec<String>>) -> Vec<String> {
    let mut ids = ids.unwrap_or_default();
    ids.sort();
    ids.dedup();
    ids
}

fn foreshadow_create_request_hash(
    payload: &AgentForeshadowCreatePayload,
) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.request_id.clear();
    normalized.foreshadow_id = None;
    normalized.session_id.clear();
    idempotency_hash("agent_foreshadow_create", &normalized)
}

fn scene_event_request_hash(
    payload: &AgentSceneEventPayload,
    link: bool,
) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.request_id.clear();
    normalized.session_id.clear();
    normalized.surface = None;
    idempotency_hash(
        if link {
            "agent_scene_event_link"
        } else {
            "agent_scene_event_unlink"
        },
        &normalized,
    )
}

fn scene_event_link_batch_request_hash(
    payload: &AgentSceneEventLinkBatchPayload,
) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.request_id.clear();
    normalized.session_id.clear();
    normalized.surface = None;
    normalized.scene_ids.sort();
    normalized.scene_ids.dedup();
    idempotency_hash("agent_scene_event_link_batch", &normalized)
}

fn event_relation_request_hash(
    payload: &AgentEventRelationPayload,
    add: bool,
) -> anyhow::Result<String> {
    let mut normalized = payload.clone();
    normalized.request_id.clear();
    normalized.session_id.clear();
    normalized.surface = None;
    idempotency_hash(
        if add {
            "agent_event_relation_add"
        } else {
            "agent_event_relation_remove"
        },
        &normalized,
    )
}

fn request_hash_from_change_payload(payload: &str) -> anyhow::Result<Option<String>> {
    Ok(serde_json::from_str::<Value>(payload)?
        .get("requestHash")
        .and_then(Value::as_str)
        .map(str::to_string))
}

/// Resolve an already-committed create while holding the caller's
/// `BEGIN IMMEDIATE` lock. `table` is always a static internal literal.
fn existing_create_result(
    conn: &rusqlite::Connection,
    table: &str,
    project_id: &str,
    entity_kind: &str,
    entity_id: &str,
    request_hash: &str,
    conflict_marker: &str,
) -> anyhow::Result<Option<AgentWriteResult>> {
    let journal = conn
        .query_row(
            "SELECT uj.id, uj.result_version, uj.change_event_uid, ce.payload
             FROM undo_journal uj
             LEFT JOIN change_events ce
               ON ce.project_id = uj.project_id
              AND ce.event_uid = uj.change_event_uid
             WHERE uj.project_id = ?1
               AND uj.entity_kind = ?2
               AND uj.entity_id = ?3
               AND uj.op_kind = 'create'
             ORDER BY uj.rowid ASC
             LIMIT 1",
            rusqlite::params![project_id, entity_kind, entity_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let entity_exists: bool = conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id = ?1)"),
        rusqlite::params![entity_id],
        |row| row.get(0),
    )?;

    let Some((undo_journal_id, version, change_event_uid, event_payload)) = journal else {
        if entity_exists {
            anyhow::bail!("{conflict_marker}: entity id already exists without matching request");
        }
        return Ok(None);
    };
    let stored_hash = event_payload
        .as_deref()
        .map(request_hash_from_change_payload)
        .transpose()?
        .flatten();
    if !entity_exists || stored_hash.as_deref() != Some(request_hash) {
        anyhow::bail!("{conflict_marker}: request id reused with different payload or state");
    }
    let change_event_uid = change_event_uid
        .ok_or_else(|| anyhow::anyhow!("{conflict_marker}: missing original change event"))?;
    Ok(Some(AgentWriteResult {
        entity_id: entity_id.to_string(),
        version,
        change_event_uid,
        undo_journal_id,
    }))
}

fn existing_request_result(
    conn: &rusqlite::Connection,
    request_id: &str,
    request_hash: &str,
    conflict_marker: &str,
    surface: Option<&str>,
) -> anyhow::Result<Option<AgentWriteResult>> {
    let row = conn
        .query_row(
            "SELECT uj.surface, uj.entity_id, uj.result_version,
                    uj.change_event_uid, ce.payload
             FROM undo_journal uj
             LEFT JOIN change_events ce
               ON ce.project_id = uj.project_id
              AND ce.event_uid = uj.change_event_uid
             WHERE uj.id = ?1",
            rusqlite::params![request_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()?;
    let Some((journal_surface, entity_id, version, change_event_uid, event_payload)) = row else {
        return Ok(None);
    };
    if surface == Some("mcp") && journal_surface != "mcp" {
        anyhow::bail!("{conflict_marker}: request id reused with different payload");
    }
    let stored_hash = event_payload
        .as_deref()
        .map(request_hash_from_change_payload)
        .transpose()?
        .flatten();
    if stored_hash.as_deref() != Some(request_hash) {
        anyhow::bail!("{conflict_marker}: request id reused with different payload");
    }
    let change_event_uid = change_event_uid
        .ok_or_else(|| anyhow::anyhow!("{conflict_marker}: missing original change event"))?;
    Ok(Some(AgentWriteResult {
        entity_id,
        version,
        change_event_uid,
        undo_journal_id: request_id.to_string(),
    }))
}

fn ensure_mcp_replay_surface(
    conn: &rusqlite::Connection,
    response: &Value,
    surface: Option<&str>,
    conflict_marker: &str,
) -> anyhow::Result<()> {
    if surface != Some("mcp") {
        return Ok(());
    }
    let conflict = || {
        anyhow::anyhow!("{conflict_marker}: request id reused with different payload")
    };
    let Some(undo_journal_id) = response.get("undoJournalId").and_then(Value::as_str) else {
        return Err(conflict());
    };
    let journal_surface = conn
        .query_row(
            "SELECT surface FROM undo_journal WHERE id = ?1",
            rusqlite::params![undo_journal_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    anyhow::ensure!(
        journal_surface.as_deref() == Some("mcp"),
        "{conflict_marker}: request id reused with different payload"
    );
    Ok(())
}

const LANE_SUMMARY_MODEL: &str = "__lane_summary__";
const LANE_CONTENT_MODEL: &str = "__lane_content__";

fn lane_model(lane: Option<&str>, span_model: Option<&str>) -> Option<String> {
    match lane {
        Some("summary") => Some(LANE_SUMMARY_MODEL.to_string()),
        Some("content") => Some(LANE_CONTENT_MODEL.to_string()),
        _ => span_model.map(str::to_string),
    }
}

struct CodexSpanMerge<'a> {
    spans: &'a [AuthorshipSpanInput],
    lanes: Option<&'a [Option<String>]>,
    update_summary: bool,
    update_content: bool,
    model: Option<&'a str>,
    chat_msg_id: Option<&'a str>,
    trace_id: Option<&'a str>,
}

fn merge_codex_authorship_spans(
    conn: &rusqlite::Connection,
    entry_id: &str,
    merge: CodexSpanMerge<'_>,
) -> anyhow::Result<()> {
    let CodexSpanMerge {
        spans,
        lanes,
        update_summary,
        update_content,
        model,
        chat_msg_id,
        trace_id,
    } = merge;
    for span in spans {
        anyhow::ensure!(
            0 <= span.from_pos && span.from_pos <= span.to_pos,
            "codex authorship span must satisfy 0 <= fromPos <= toPos"
        );
    }
    if update_summary && update_content {
        conn.execute(
            "DELETE FROM authorship_spans WHERE codex_entry_id = ?1 AND phase_id IS NULL",
            rusqlite::params![entry_id],
        )?;
    } else if update_summary {
        conn.execute(
            "DELETE FROM authorship_spans WHERE codex_entry_id = ?1 AND phase_id IS NULL AND model = ?2",
            rusqlite::params![entry_id, LANE_SUMMARY_MODEL],
        )?;
    } else if update_content {
        conn.execute(
            "DELETE FROM authorship_spans WHERE codex_entry_id = ?1 AND phase_id IS NULL AND model = ?2",
            rusqlite::params![entry_id, LANE_CONTENT_MODEL],
        )?;
    }
    let now = chrono::Utc::now().to_rfc3339();
    for (i, span) in spans.iter().enumerate() {
        let span_lane = lanes.and_then(|l| l.get(i)).and_then(|x| x.as_deref());
        let span_id = uuid::Uuid::new_v4().to_string();
        let resolved_model =
            lane_model(span_lane, span.model.as_deref()).or_else(|| model.map(str::to_string));
        conn.execute(
            "INSERT INTO authorship_spans
             (id, codex_entry_id, from_pos, to_pos, source, model, chat_msg_id, trace_id, timestamp)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            rusqlite::params![
                span_id,
                entry_id,
                span.from_pos,
                span.to_pos,
                span.source,
                resolved_model,
                span.chat_msg_id.as_deref().or(chat_msg_id),
                span.trace_id.as_deref().or(trace_id),
                span.timestamp.as_deref().unwrap_or(&now),
            ],
        )?;
    }
    Ok(())
}

fn replace_codex_tags_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    entry_id: &str,
    tags: Option<&[String]>,
) -> anyhow::Result<Option<CodexTagLinks>> {
    let before = if let Some(tags) = tags {
        let before = codex_tag_links(conn, project_id, entry_id)?;
        conn.execute(
            "DELETE FROM codex_entry_tags WHERE entry_id = ?1",
            rusqlite::params![entry_id],
        )?;
        for tag_name in normalize_tag_set(tags) {
            let tag_id = conn
                .query_row(
                    "SELECT id FROM codex_tags WHERE project_id = ?1 AND name = ?2",
                    rusqlite::params![project_id, tag_name],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            conn.execute(
                "INSERT OR IGNORE INTO codex_tags (id, project_id, name) VALUES (?1, ?2, ?3)",
                rusqlite::params![tag_id, project_id, tag_name],
            )?;
            conn.execute(
                "INSERT OR IGNORE INTO codex_entry_tags (entry_id, tag_id) VALUES (?1, ?2)",
                rusqlite::params![entry_id, tag_id],
            )?;
        }
        Some(before)
    } else {
        None
    };
    let mut statement = conn.prepare(
        "SELECT tag.name, tag.color
           FROM codex_entry_tags link
           JOIN codex_tags tag ON tag.id = link.tag_id
          WHERE link.entry_id = ?1 AND tag.project_id = ?2
          ORDER BY tag.name, tag.id",
    )?;
    let cache = statement
        .query_map(rusqlite::params![entry_id, project_id], |row| {
            Ok(json!({
                "name": row.get::<_, String>(0)?,
                "color": row.get::<_, Option<String>>(1)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    conn.execute(
        "UPDATE codex_entries SET tags_cache = ?1 WHERE id = ?2 AND project_id = ?3",
        rusqlite::params![serde_json::to_string(&cache)?, entry_id, project_id],
    )?;
    Ok(before)
}

#[derive(Debug, Clone)]
pub(crate) struct CodexEntryCreateTxInput<'a> {
    pub project_id: &'a str,
    pub session_id: &'a str,
    pub surface: Option<&'a str>,
    pub entry_id: &'a str,
    pub undo_id: &'a str,
    pub event_uid: &'a str,
    pub type_slug: &'a str,
    pub name: &'a str,
    pub summary: &'a str,
    pub content: &'a str,
    pub aliases: Option<&'a str>,
    pub excluded_aliases: Option<&'a str>,
    pub readings: Option<&'a str>,
    pub tags_cache: Option<&'a str>,
    pub tags: Option<&'a [String]>,
    pub parent_id: Option<&'a str>,
    pub source_chat_message_id: Option<&'a str>,
    pub authorship_spans: &'a [AuthorshipSpanInput],
    pub model: Option<&'a str>,
    pub chat_message_id: Option<&'a str>,
    pub trace_id: Option<&'a str>,
    pub request_hash: Option<&'a str>,
    pub now: &'a str,
    pub timestamp: i64,
    pub write_undo_journal: bool,
    pub write_change_event: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct CodexEntryCreateTxResult {
    pub entity_id: String,
    pub version: i64,
    pub change_event_uid: String,
    pub undo_journal_id: String,
    pub after_snapshot: Value,
    pub canonical_event: AppendChangeEvent,
}

fn normalize_codex_parent_id(parent_id: Option<&str>) -> Option<&str> {
    parent_id.filter(|value| !value.is_empty())
}

fn validate_codex_parent_in_project(
    conn: &rusqlite::Connection,
    project_id: &str,
    entry_id: &str,
    parent_id: Option<&str>,
    current_parent_id: Option<&str>,
) -> anyhow::Result<()> {
    let Some(parent_id) = parent_id else {
        return Ok(());
    };
    anyhow::ensure!(
        parent_id != entry_id,
        "codex entry '{entry_id}' cannot be its own parent"
    );
    let found: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        rusqlite::params![parent_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        found == 1,
        "codex parent '{parent_id}' is not found in project '{project_id}'"
    );
    // Preserve edits to other fields when the existing parent link is unchanged.
    if Some(parent_id) == current_parent_id {
        return Ok(());
    }

    let mut next_parent =
        conn.prepare_cached("SELECT parent_id FROM codex_entries WHERE id = ?1")?;
    let mut visited = std::collections::HashSet::new();
    let mut ancestor = Some(parent_id.to_owned());
    while let Some(id) = ancestor {
        anyhow::ensure!(
            id != entry_id,
            "codex parent '{parent_id}' would create a cycle for entry '{entry_id}'"
        );
        if visited.contains(&id) {
            break;
        }
        ancestor = next_parent
            .query_row([&id], |row| row.get(0))
            .optional()?
            .flatten();
        visited.insert(id);
    }
    Ok(())
}

/// Shared Codex entry create body that runs inside a caller-owned transaction.
pub(crate) fn apply_codex_entry_create_in_tx(
    conn: &rusqlite::Connection,
    input: CodexEntryCreateTxInput<'_>,
) -> anyhow::Result<CodexEntryCreateTxResult> {
    let parent_id = normalize_codex_parent_id(input.parent_id);
    validate_codex_parent_in_project(conn, input.project_id, input.entry_id, parent_id, None)?;
    conn.execute(
        "INSERT INTO codex_entries
         (id, project_id, type, name, aliases, excluded_aliases, readings,
          tags_cache, summary, content, parent_id,
          source_chat_message_id, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 1, ?13, ?13)",
        rusqlite::params![
            input.entry_id,
            input.project_id,
            input.type_slug,
            input.name,
            input.aliases,
            input.excluded_aliases,
            input.readings,
            input.tags_cache,
            input.summary,
            input.content,
            parent_id,
            input.source_chat_message_id,
            input.now,
        ],
    )?;

    merge_codex_authorship_spans(
        conn,
        input.entry_id,
        CodexSpanMerge {
            spans: input.authorship_spans,
            lanes: None,
            update_summary: true,
            update_content: true,
            model: input.model,
            chat_msg_id: input.chat_message_id.or(input.source_chat_message_id),
            trace_id: input.trace_id,
        },
    )?;
    let before_tags = input
        .tags
        .map(|tags| replace_codex_tags_in_tx(conn, input.project_id, input.entry_id, Some(tags)))
        .transpose()?
        .flatten();

    let after_snapshot = collect_codex_entry_snapshot(conn, input.entry_id)?;

    if input.write_undo_journal {
        let after_json = grimodex_core::undo_journal::codex_update_after_snapshot(
            conn,
            input.entry_id,
            &after_snapshot.to_string(),
        )?;
        let after_json = with_codex_tag_delta(
            conn,
            input.project_id,
            input.entry_id,
            after_json,
            before_tags,
        )?;
        insert_undo_journal_in_tx(
            conn,
            UndoJournalInsert {
                id: input.undo_id,
                project_id: input.project_id,
                surface: input.surface.unwrap_or("in-app-agent"),
                entity_kind: "codex_entry",
                entity_id: input.entry_id,
                op_kind: "create",
                before_json: None,
                after_json: Some(&after_json),
                base_version: 0,
                result_version: 1,
                change_event_uid: Some(input.event_uid),
            },
        )?;
    }

    let mut change_payload = json!({
        "type": input.type_slug,
        "name": input.name,
        "parentId": parent_id,
    });
    if let Some(request_hash) = input.request_hash {
        change_payload["requestHash"] = Value::String(request_hash.to_string());
    }
    let canonical_event = AppendChangeEvent {
        event_uid: input.event_uid.to_string(),
        scene_id: None,
        domain: "codex".to_string(),
        op_type: "entry.create".to_string(),
        entity_type: Some("codex_entry".to_string()),
        entity_id: Some(input.entry_id.to_string()),
        payload: change_payload.to_string(),
        timestamp: input.timestamp,
    };
    if input.write_change_event {
        append_change_events_in_tx(
            conn,
            input.project_id,
            input.session_id,
            std::slice::from_ref(&canonical_event),
        )?;
    }

    Ok(CodexEntryCreateTxResult {
        entity_id: input.entry_id.to_string(),
        version: 1,
        change_event_uid: input.event_uid.to_string(),
        undo_journal_id: input.undo_id.to_string(),
        after_snapshot,
        canonical_event,
    })
}

/// set-if-present な nullable text 列の入力。TS 側は「未送信=変更なし」と
/// 「空文字送信=NULL に明示クリア」を区別するため、空文字を sentinel として
/// 使う (AgentEventUpdatePayload と同じ流儀)。
fn normalize_nullable_sentinel(value: Option<&str>) -> Option<Option<&str>> {
    value.map(|v| if v.is_empty() { None } else { Some(v) })
}

#[derive(Debug, Clone)]
pub(crate) struct CodexEntryPatchTxInput<'a> {
    pub project_id: &'a str,
    pub session_id: &'a str,
    pub surface: Option<&'a str>,
    pub entry_id: &'a str,
    pub undo_id: &'a str,
    pub event_uid: &'a str,
    pub base_version: i64,
    /// Human 経路のみ更新する type。AI 経路は None を渡し type を書き換えない。
    pub type_slug: Option<&'a str>,
    pub name: Option<&'a str>,
    pub summary: Option<&'a str>,
    /// When true, summary is applied only if the current summary is empty.
    pub summary_fill_if_empty: bool,
    pub content: Option<&'a str>,
    pub aliases: Option<&'a str>,
    /// set-if-present。空文字は NULL（除外語なし）に正規化する。
    pub excluded_aliases: Option<&'a str>,
    /// set-if-present。空文字は NULL（読み情報なし）に正規化する。
    pub readings: Option<&'a str>,
    /// set-if-present。空文字は NULL（タグなし）に正規化する。
    pub tags_cache: Option<&'a str>,
    pub tags: Option<&'a [String]>,
    /// set-if-present。空文字は NULL（親なし=ルート）に正規化する。
    pub parent_id: Option<&'a str>,
    pub context_mode: Option<&'a str>,
    /// set-if-present。空文字は NULL（アイコンなし）に正規化する。
    pub icon: Option<&'a str>,
    pub children_budget: Option<&'a str>,
    /// set-if-present。空文字は NULL（メモなし）に正規化する。
    pub notes: Option<&'a str>,
    pub authorship_spans: Option<&'a [AuthorshipSpanInput]>,
    pub authorship_span_lanes: Option<&'a [Option<String>]>,
    pub model: Option<&'a str>,
    pub chat_message_id: Option<&'a str>,
    pub trace_id: Option<&'a str>,
    pub now: &'a str,
    pub timestamp: i64,
    pub write_undo_journal: bool,
    pub write_change_event: bool,
    /// When true, reject name/content patches (narrative v1 scope).
    pub aliases_and_empty_summary_only: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct CodexEntryPatchTxResult {
    pub entity_id: String,
    pub version: i64,
    pub change_event_uid: String,
    pub undo_journal_id: String,
    pub before_snapshot: Value,
    pub after_snapshot: Value,
    pub canonical_event: AppendChangeEvent,
}

/// Shared Codex entry patch body (OCC on base_version) inside a caller-owned transaction.
pub(crate) fn apply_codex_entry_patch_in_tx(
    conn: &rusqlite::Connection,
    input: CodexEntryPatchTxInput<'_>,
) -> anyhow::Result<CodexEntryPatchTxResult> {
    if input.aliases_and_empty_summary_only {
        anyhow::ensure!(
            input.name.is_none() && input.content.is_none(),
            "NEX_CODEX_PATCH_SCOPE: narrative patch may only change aliases and empty summary"
        );
    }

    let (db_version, before_base): (i64, String) = conn.query_row(
        "SELECT version, json_object(
            'id', id, 'projectId', project_id, 'type', type, 'name', name,
            'summary', summary, 'content', content, 'aliases', aliases,
            'excludedAliases', excluded_aliases, 'readings', readings,
            'tagsCache', tags_cache, 'parentId', parent_id, 'icon', icon,
            'contextMode', context_mode, 'childrenBudget', children_budget,
            'sourceChatMessageId', source_chat_message_id, 'notes', notes,
            'createdAt', created_at, 'version', version
         ) FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        rusqlite::params![input.entry_id, input.project_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let before_json = grimodex_core::undo_journal::codex_update_before_snapshot(
        conn,
        input.entry_id,
        &before_base,
    )?;
    let before_snapshot: Value = serde_json::from_str(&before_json)?;
    if db_version != input.base_version {
        anyhow::bail!(
            "Codex entry '{}' version conflict: expected {} but database has {}",
            input.entry_id,
            input.base_version,
            db_version
        );
    }
    if let Some(next_type) = input.type_slug {
        let current_type = before_snapshot["type"].as_str().unwrap_or_default();
        if next_type != current_type {
            crate::narrative_extraction::ensure_character_reference_mutation_allowed_in_tx(
                conn,
                input.project_id,
                input.entry_id,
                "change the type of",
            )?;
        }
    }
    let current_parent_id = before_snapshot["parentId"].as_str();
    let effective_parent_id = match normalize_nullable_sentinel(input.parent_id) {
        Some(parent_id) => parent_id,
        None => current_parent_id,
    };
    validate_codex_parent_in_project(
        conn,
        input.project_id,
        input.entry_id,
        effective_parent_id,
        current_parent_id,
    )?;

    let current_summary: Option<String> = conn.query_row(
        "SELECT summary FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        rusqlite::params![input.entry_id, input.project_id],
        |row| row.get(0),
    )?;

    let effective_summary = match input.summary {
        Some(value) if input.summary_fill_if_empty => {
            if current_summary.as_deref().unwrap_or("").trim().is_empty() {
                Some(value)
            } else {
                None
            }
        }
        other => other,
    };

    let mut sets = vec![
        "updated_at = ?1".to_string(),
        "version = version + 1".to_string(),
    ];
    let mut params: Vec<Box<dyn rusqlite::types::ToSql>> = vec![Box::new(input.now.to_string())];
    let mut param_idx = 2;

    if let Some(type_slug) = input.type_slug {
        sets.push(format!("type = ?{param_idx}"));
        params.push(Box::new(type_slug.to_string()));
        param_idx += 1;
    }
    if let Some(name) = input.name {
        sets.push(format!("name = ?{param_idx}"));
        params.push(Box::new(name.to_string()));
        param_idx += 1;
    }
    if let Some(summary) = effective_summary {
        sets.push(format!("summary = ?{param_idx}"));
        params.push(Box::new(summary.to_string()));
        param_idx += 1;
    }
    if let Some(content) = input.content {
        sets.push(format!("content = ?{param_idx}"));
        params.push(Box::new(content.to_string()));
        param_idx += 1;
    }
    if let Some(aliases) = input.aliases {
        sets.push(format!("aliases = ?{param_idx}"));
        params.push(Box::new(aliases.to_string()));
        param_idx += 1;
    }
    if let Some(excluded_aliases) = normalize_nullable_sentinel(input.excluded_aliases) {
        sets.push(format!("excluded_aliases = ?{param_idx}"));
        params.push(Box::new(excluded_aliases.map(str::to_string)));
        param_idx += 1;
    }
    if let Some(readings) = normalize_nullable_sentinel(input.readings) {
        sets.push(format!("readings = ?{param_idx}"));
        params.push(Box::new(readings.map(str::to_string)));
        param_idx += 1;
    }
    if let Some(tags_cache) = normalize_nullable_sentinel(input.tags_cache) {
        sets.push(format!("tags_cache = ?{param_idx}"));
        params.push(Box::new(tags_cache.map(str::to_string)));
        param_idx += 1;
    }
    if let Some(parent_id) = normalize_nullable_sentinel(input.parent_id) {
        sets.push(format!("parent_id = ?{param_idx}"));
        params.push(Box::new(parent_id.map(str::to_string)));
        param_idx += 1;
    }
    if let Some(context_mode) = input.context_mode {
        sets.push(format!("context_mode = ?{param_idx}"));
        params.push(Box::new(context_mode.to_string()));
        param_idx += 1;
    }
    if let Some(icon) = normalize_nullable_sentinel(input.icon) {
        sets.push(format!("icon = ?{param_idx}"));
        params.push(Box::new(icon.map(str::to_string)));
        param_idx += 1;
    }
    if let Some(children_budget) = input.children_budget {
        sets.push(format!("children_budget = ?{param_idx}"));
        params.push(Box::new(children_budget.to_string()));
        param_idx += 1;
    }
    if let Some(notes) = normalize_nullable_sentinel(input.notes) {
        sets.push(format!("notes = ?{param_idx}"));
        params.push(Box::new(notes.map(str::to_string)));
        param_idx += 1;
    }

    let sql = format!(
        "UPDATE codex_entries SET {} WHERE id = ?{param_idx} AND project_id = ?{} AND version = ?{}",
        sets.join(", "),
        param_idx + 1,
        param_idx + 2
    );
    params.push(Box::new(input.entry_id.to_string()));
    params.push(Box::new(input.project_id.to_string()));
    params.push(Box::new(input.base_version));

    let updated = conn.execute(
        &sql,
        rusqlite::params_from_iter(params.iter().map(|p| p as &dyn rusqlite::types::ToSql)),
    )?;
    if updated == 0 {
        anyhow::bail!(
            "Codex entry '{}' version conflict or not found in project '{}'",
            input.entry_id,
            input.project_id
        );
    }

    let result_version = input.base_version + 1;

    if let Some(spans) = input.authorship_spans {
        merge_codex_authorship_spans(
            conn,
            input.entry_id,
            CodexSpanMerge {
                spans,
                lanes: input.authorship_span_lanes,
                update_summary: effective_summary.is_some(),
                update_content: input.content.is_some(),
                model: input.model,
                chat_msg_id: input.chat_message_id,
                trace_id: input.trace_id,
            },
        )?;
    }
    let before_tags = input
        .tags
        .map(|tags| replace_codex_tags_in_tx(conn, input.project_id, input.entry_id, Some(tags)))
        .transpose()?
        .flatten();

    let after_snapshot = collect_codex_entry_snapshot(conn, input.entry_id)?;

    if input.write_undo_journal {
        let after_json = grimodex_core::undo_journal::codex_update_after_snapshot(
            conn,
            input.entry_id,
            &after_snapshot.to_string(),
        )?;
        let after_json = with_codex_tag_delta(
            conn,
            input.project_id,
            input.entry_id,
            after_json,
            before_tags,
        )?;
        insert_undo_journal_in_tx(
            conn,
            UndoJournalInsert {
                id: input.undo_id,
                project_id: input.project_id,
                surface: input.surface.unwrap_or("in-app-agent"),
                entity_kind: "codex_entry",
                entity_id: input.entry_id,
                op_kind: "update",
                before_json: Some(&before_json),
                after_json: Some(&after_json),
                base_version: input.base_version,
                result_version,
                change_event_uid: Some(input.event_uid),
            },
        )?;
    }

    let fields: Vec<&str> = [
        input.type_slug.map(|_| "type"),
        input.name.map(|_| "name"),
        effective_summary.map(|_| "summary"),
        input.content.map(|_| "content"),
        input.aliases.map(|_| "aliases"),
        input.excluded_aliases.map(|_| "excludedAliases"),
        input.readings.map(|_| "readings"),
        input.tags_cache.map(|_| "tagsCache"),
        input.tags.map(|_| "tags"),
        input.parent_id.map(|_| "parentId"),
        input.context_mode.map(|_| "contextMode"),
        input.icon.map(|_| "icon"),
        input.children_budget.map(|_| "childrenBudget"),
        input.notes.map(|_| "notes"),
    ]
    .into_iter()
    .flatten()
    .collect();
    let canonical_event = AppendChangeEvent {
        event_uid: input.event_uid.to_string(),
        scene_id: None,
        domain: "codex".to_string(),
        op_type: "entry.update".to_string(),
        entity_type: Some("codex_entry".to_string()),
        entity_id: Some(input.entry_id.to_string()),
        payload: json!({ "fields": fields }).to_string(),
        timestamp: input.timestamp,
    };
    if input.write_change_event {
        append_change_events_in_tx(
            conn,
            input.project_id,
            input.session_id,
            std::slice::from_ref(&canonical_event),
        )?;
    }

    Ok(CodexEntryPatchTxResult {
        entity_id: input.entry_id.to_string(),
        version: result_version,
        change_event_uid: input.event_uid.to_string(),
        undo_journal_id: input.undo_id.to_string(),
        before_snapshot,
        after_snapshot,
        canonical_event,
    })
}

pub(crate) fn collect_codex_entry_snapshot(
    conn: &rusqlite::Connection,
    entry_id: &str,
) -> anyhow::Result<Value> {
    let project_id: String = conn.query_row(
        "SELECT project_id FROM codex_entries WHERE id = ?1",
        rusqlite::params![entry_id],
        |row| row.get(0),
    )?;
    crate::canonical_feed_snapshots::canonical_codex_entry_snapshot(conn, &project_id, entry_id)
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexDeleteCascadeSnapshot {
    relations: Vec<Value>,
    phases: Vec<Value>,
    details: Vec<Value>,
    tags: Vec<Value>,
    children: Vec<Value>,
    /// 台帳（change feed）に出す phase の写し。`phase.create`／`phase.update` が台帳に残す形
    /// （`collect_phase_snapshot`。`detailOverrides` を含む）。`phases` は journal のための写しで
    /// `detailOverrides` を持たないため、台帳の before にそのまま使うと digest が食い違う。
    /// journal には入れない（Undo が保存する内容は増やさない）。
    #[serde(skip)]
    phase_feed: Vec<Value>,
}

fn codex_delete_journal_snapshot(entry: Value, cascade: CodexDeleteCascadeSnapshot) -> Value {
    json!({
        "entry": entry,
        "cascade": cascade,
    })
}

fn restore_deleted_codex_entry_from_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
    entry_id: &str,
    journal_snapshot: &Value,
    replay_version: i64,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    let entry = journal_snapshot
        .get("entry")
        .ok_or_else(|| anyhow::anyhow!("Codex delete journal snapshot has no entry"))?;
    anyhow::ensure!(
        entry.get("id").and_then(Value::as_str) == Some(entry_id)
            && entry.get("projectId").and_then(Value::as_str) == Some(project_id),
        "Codex delete journal snapshot escaped its project"
    );
    let cascade: CodexDeleteCascadeSnapshot = serde_json::from_value(
        journal_snapshot
            .get("cascade")
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Codex delete journal snapshot has no cascade"))?,
    )?;
    let existing: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entries WHERE id = ?1",
        rusqlite::params![entry_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        existing == 0,
        "codex entry '{}' version conflict during journal restore",
        entry_id
    );
    let now = chrono::Utc::now().to_rfc3339();
    let inserted = conn.execute(
        "INSERT INTO codex_entries
         (id, project_id, type, name, aliases, excluded_aliases, readings, summary,
          content, parent_id, icon, tags_cache, context_mode, children_budget,
          source_chat_message_id, notes, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                 ?14, ?15, ?16, ?17, coalesce(?18, ?19), ?19)",
        rusqlite::params![
            entry_id,
            project_id,
            entry.get("type").and_then(Value::as_str).unwrap_or("lore"),
            entry
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("Untitled"),
            entry.get("aliases").and_then(Value::as_str),
            entry.get("excludedAliases").and_then(Value::as_str),
            entry.get("readings").and_then(Value::as_str),
            entry.get("summary").and_then(Value::as_str),
            entry.get("content").and_then(Value::as_str).unwrap_or("{}"),
            entry.get("parentId").and_then(Value::as_str),
            entry.get("icon").and_then(Value::as_str),
            entry.get("tagsCache").and_then(Value::as_str),
            entry
                .get("contextMode")
                .and_then(Value::as_str)
                .unwrap_or("mentioned"),
            entry
                .get("childrenBudget")
                .and_then(Value::as_str)
                .unwrap_or("compact"),
            entry.get("sourceChatMessageId").and_then(Value::as_str),
            entry.get("notes").and_then(Value::as_str),
            replay_version,
            entry.get("createdAt").and_then(Value::as_str),
            now,
        ],
    )?;
    anyhow::ensure!(
        inserted == 1,
        "Codex delete restore did not insert its root"
    );
    grimodex_core::snapshots::restore_codex_authorship_spans(conn, entry_id, entry)?;

    for child in &cascade.children {
        let child_id = child
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("Codex child restore snapshot has no id"))?;
        anyhow::ensure!(
            child.get("projectId").and_then(Value::as_str) == Some(project_id),
            "Codex child restore snapshot escaped its project"
        );
        let updated = conn.execute(
            "UPDATE codex_entries
                SET parent_id = ?1, version = version + 1, updated_at = ?2
              WHERE id = ?3 AND project_id = ?4 AND parent_id IS NULL",
            rusqlite::params![entry_id, now, child_id, project_id],
        )?;
        anyhow::ensure!(
            updated == 1,
            "Codex child '{child_id}' changed before restore"
        );
    }
    for relation in &cascade.relations {
        anyhow::ensure!(
            relation.get("projectId").and_then(Value::as_str) == Some(project_id),
            "Codex relation restore snapshot escaped its project"
        );
        conn.execute(
            "INSERT INTO codex_relations
             (id, project_id, from_codex_id, to_codex_id, relation_type, label,
              directionality, inverse_label, semantic_key, depth_hint,
              source_map_edge_id, version, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                     coalesce(?13, datetime('now')),
                     coalesce(?14, datetime('now')))",
            rusqlite::params![
                relation.get("id").and_then(Value::as_str),
                project_id,
                relation.get("fromCodexId").and_then(Value::as_str),
                relation.get("toCodexId").and_then(Value::as_str),
                relation
                    .get("relationType")
                    .and_then(Value::as_str)
                    .unwrap_or("custom"),
                relation.get("label").and_then(Value::as_str),
                relation
                    .get("directionality")
                    .and_then(Value::as_str)
                    .unwrap_or("directed"),
                relation.get("inverseLabel").and_then(Value::as_str),
                relation
                    .get("semanticKey")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
                relation.get("depthHint").and_then(Value::as_i64),
                relation.get("sourceMapEdgeId").and_then(Value::as_str),
                relation.get("version").and_then(Value::as_i64).unwrap_or(1),
                relation.get("createdAt").and_then(Value::as_str),
                relation.get("updatedAt").and_then(Value::as_str),
            ],
        )?;
    }
    for phase in &cascade.phases {
        conn.execute(
            "INSERT INTO codex_entry_phases
             (id, entry_id, anchor_node_id, label, summary_override,
              content_override, context_mode_override, version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            rusqlite::params![
                phase.get("id").and_then(Value::as_str),
                entry_id,
                phase.get("anchorNodeId").and_then(Value::as_str),
                phase.get("label").and_then(Value::as_str).unwrap_or(""),
                phase.get("summaryOverride").and_then(Value::as_str),
                phase.get("contentOverride").and_then(Value::as_str),
                phase.get("contextModeOverride").and_then(Value::as_str),
                phase.get("version").and_then(Value::as_i64).unwrap_or(0),
            ],
        )?;
    }
    for detail in &cascade.details {
        conn.execute(
            "INSERT INTO codex_detail_values
             (id, entry_id, definition_id, value, version, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5,
                     coalesce(?6, datetime('now')),
                     coalesce(?7, datetime('now')))",
            rusqlite::params![
                detail.get("id").and_then(Value::as_str),
                entry_id,
                detail.get("definitionId").and_then(Value::as_str),
                detail.get("value").and_then(Value::as_str),
                detail.get("version").and_then(Value::as_i64).unwrap_or(0),
                detail.get("createdAt").and_then(Value::as_str),
                detail.get("updatedAt").and_then(Value::as_str),
            ],
        )?;
    }
    for tag in &cascade.tags {
        anyhow::ensure!(
            tag.get("entryId").and_then(Value::as_str) == Some(entry_id),
            "Codex tag restore snapshot escaped its entry"
        );
        let tag_id = tag["tagId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Codex tag restore snapshot has no tag id"))?;
        conn.execute(
            "INSERT INTO codex_entry_tags (entry_id, tag_id)
             SELECT ?1, id FROM codex_tags WHERE id = ?2 AND project_id = ?3",
            rusqlite::params![entry_id, tag_id, project_id],
        )?;
    }
    // 削除の時に関連が無かった項目は、控えだけのタグを写しのまま残す。
    if !cascade.tags.is_empty() {
        replace_codex_tags_in_tx(conn, project_id, entry_id, None)?;
    }
    let scope_events = if entry.get("type").and_then(Value::as_str) == Some("character") {
        crate::narrative_extraction::invalidate_character_references_with_events_in_tx(
            conn, project_id, entry_id, &now,
        )?
    } else {
        Vec::new()
    };
    Ok(scope_events)
}

fn restored_cascade_event(
    object_key: Value,
    after: &Value,
    change_kind: &str,
    changed_paths: Vec<String>,
) -> anyhow::Result<NarrativeChangeEventInput> {
    Ok(NarrativeChangeEventInput {
        object_key,
        change_kind: change_kind.to_string(),
        mutation_kind: "restore".to_string(),
        before_version: None,
        before_digest: None,
        after_version: snapshot_version(after),
        after_digest: Some(narrative_snapshot_digest(after)?),
        changed_paths: changed_paths.clone(),
        text_impact: None,
        structural_impact: Some(json!({ "changedPaths": changed_paths })),
    })
}

fn codex_delete_cascade_restore_feed_events(
    conn: &rusqlite::Connection,
    project_id: &str,
    entry_id: &str,
    root_after: &Value,
    cascade: &CodexDeleteCascadeSnapshot,
    child_before: &[Value],
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    let mut events = vec![restored_cascade_event(
        json!({ "kind": "codex-entry", "entryId": entry_id }),
        root_after,
        "metadata",
        vec!["/".to_string()],
    )?];
    for relation in &cascade.relations {
        let id = relation
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("Codex relation restore snapshot has no id"))?;
        let after = crate::canonical_feed_snapshots::canonical_codex_relation_snapshot(
            conn, project_id, id,
        )?;
        events.push(restored_cascade_event(
            json!({ "kind": "codex-relation", "relationId": id }),
            &after,
            "association",
            vec!["/".to_string()],
        )?);
    }
    for phase in &cascade.phases {
        let id = phase
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("Codex phase restore snapshot has no id"))?;
        // 戻した行の実際の状態から作る。journal の写し（detailOverrides を持たない）の digest だと、
        // 戻した後の最初の phase.update の before と食い違う。
        let after = crate::narrative_extraction::collect_phase_snapshot(conn, id)?;
        events.push(restored_cascade_event(
            json!({ "kind": "codex-phase", "phaseId": id }),
            &after,
            "metadata",
            vec!["/".to_string()],
        )?);
    }
    for detail in &cascade.details {
        let value_id = detail
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("Codex detail restore snapshot has no id"))?;
        let after = crate::canonical_feed_snapshots::canonical_codex_detail_snapshot(
            conn,
            project_id,
            detail
                .get("entryId")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("Codex detail restore snapshot has no entryId"))?,
            detail
                .get("definitionId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    anyhow::anyhow!("Codex detail restore snapshot has no definitionId")
                })?,
        )?;
        events.push(restored_cascade_event(
            json!({ "kind": "codex-detail-value", "valueId": value_id }),
            &after,
            "metadata",
            vec!["/".to_string()],
        )?);
    }
    anyhow::ensure!(
        child_before.len() == cascade.children.len(),
        "Codex child restore snapshot count changed"
    );
    for before in child_before {
        let child_id = before
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("Codex child restore snapshot has no id"))?;
        let after = collect_codex_entry_snapshot(conn, child_id)?;
        let changed_paths = vec!["/parentId".to_string()];
        events.push(NarrativeChangeEventInput {
            object_key: json!({ "kind": "codex-entry", "entryId": child_id }),
            change_kind: "metadata".to_string(),
            mutation_kind: "update".to_string(),
            before_version: snapshot_version(before),
            before_digest: Some(narrative_snapshot_digest(before)?),
            after_version: snapshot_version(&after),
            after_digest: Some(narrative_snapshot_digest(&after)?),
            changed_paths: changed_paths.clone(),
            text_impact: None,
            structural_impact: Some(json!({ "changedPaths": changed_paths })),
        });
    }
    anyhow::ensure!(
        root_after.get("projectId").and_then(Value::as_str) == Some(project_id),
        "restored Codex root escaped its project"
    );
    Ok(events)
}

fn collect_json_rows<P: rusqlite::Params>(
    conn: &rusqlite::Connection,
    sql: &str,
    params: P,
) -> anyhow::Result<Vec<Value>> {
    let mut statement = conn.prepare(sql)?;
    let rows = statement.query_map(params, |row| row.get::<_, String>(0))?;
    rows.map(|row| {
        let raw = row?;
        serde_json::from_str(&raw).map_err(Into::into)
    })
    .collect()
}

fn collect_codex_delete_cascade_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
    entry_id: &str,
) -> anyhow::Result<CodexDeleteCascadeSnapshot> {
    let relations = collect_json_rows(
        conn,
        "SELECT json_object(
             'id', relation.id,
             'projectId', relation.project_id,
             'fromCodexId', relation.from_codex_id,
             'toCodexId', relation.to_codex_id,
             'relationType', relation.relation_type,
             'label', relation.label,
             'directionality', relation.directionality,
             'inverseLabel', relation.inverse_label,
             'semanticKey', relation.semantic_key,
             'depthHint', relation.depth_hint,
             'sourceMapEdgeId', relation.source_map_edge_id,
             'version', relation.version,
             'createdAt', relation.created_at,
             'updatedAt', relation.updated_at
           )
           FROM codex_relations relation
          WHERE relation.project_id = ?1
            AND (relation.from_codex_id = ?2 OR relation.to_codex_id = ?2)
          ORDER BY relation.id",
        rusqlite::params![project_id, entry_id],
    )?;
    let phases = collect_json_rows(
        conn,
        "SELECT json_object(
             'id', phase.id,
             'entryId', phase.entry_id,
             'anchorNodeId', phase.anchor_node_id,
             'label', phase.label,
             'summaryOverride', phase.summary_override,
             'contentOverride', phase.content_override,
             'contextModeOverride', phase.context_mode_override,
             'version', phase.version
           )
           FROM codex_entry_phases phase
           JOIN codex_entries entry ON entry.id = phase.entry_id
          WHERE entry.project_id = ?1 AND phase.entry_id = ?2
          ORDER BY phase.id",
        rusqlite::params![project_id, entry_id],
    )?;
    let details = collect_json_rows(
        conn,
        "SELECT json_object(
             'id', value.id,
             'entryId', value.entry_id,
             'definitionId', value.definition_id,
             'value', value.value,
             'version', value.version,
             'createdAt', value.created_at,
             'updatedAt', value.updated_at
           )
           FROM codex_detail_values value
           JOIN codex_entries entry ON entry.id = value.entry_id
          WHERE entry.project_id = ?1 AND value.entry_id = ?2
          ORDER BY value.id",
        rusqlite::params![project_id, entry_id],
    )?;
    let tags = collect_json_rows(
        conn,
        "SELECT json_object('entryId', association.entry_id, 'tagId', association.tag_id)
           FROM codex_entry_tags association
           JOIN codex_entries entry ON entry.id = association.entry_id
           JOIN codex_tags tag ON tag.id = association.tag_id
          WHERE entry.project_id = ?1 AND tag.project_id = ?1
            AND association.entry_id = ?2
          ORDER BY association.tag_id",
        rusqlite::params![project_id, entry_id],
    )?;
    let mut child_ids = conn.prepare(
        "SELECT id FROM codex_entries
          WHERE project_id = ?1 AND parent_id = ?2
          ORDER BY id",
    )?;
    let children = child_ids
        .query_map(rusqlite::params![project_id, entry_id], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .map(|child_id| collect_codex_entry_snapshot(conn, &child_id))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let phase_feed = phases
        .iter()
        .map(|phase| {
            let id = phase
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("Codex phase cascade snapshot has no id"))?;
            crate::narrative_extraction::collect_phase_snapshot(conn, id)
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    Ok(CodexDeleteCascadeSnapshot {
        relations,
        phases,
        details,
        tags,
        children,
        phase_feed,
    })
}

fn snapshot_version(snapshot: &Value) -> Option<i64> {
    snapshot.get("version").and_then(Value::as_i64)
}

fn deleted_cascade_event(
    object_key: Value,
    before: &Value,
    change_kind: &str,
    changed_paths: Vec<String>,
) -> anyhow::Result<NarrativeChangeEventInput> {
    Ok(NarrativeChangeEventInput {
        object_key,
        change_kind: change_kind.to_string(),
        mutation_kind: "delete".to_string(),
        before_version: snapshot_version(before),
        before_digest: Some(narrative_snapshot_digest(before)?),
        after_version: None,
        after_digest: None,
        changed_paths: changed_paths.clone(),
        text_impact: None,
        structural_impact: Some(json!({ "changedPaths": changed_paths })),
    })
}

fn codex_delete_cascade_feed_events(
    conn: &rusqlite::Connection,
    snapshot: &CodexDeleteCascadeSnapshot,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    let mut events = Vec::new();
    for relation in &snapshot.relations {
        let id = relation
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("Codex relation cascade snapshot has no id"))?;
        events.push(deleted_cascade_event(
            json!({ "kind": "codex-relation", "relationId": id }),
            relation,
            "association",
            vec!["/".to_string()],
        )?);
    }
    // 台帳の before は、phase.create／phase.update が残した after と同じ形でなければ、
    // 次の事象が NARRATIVE_CHANGE_FEED_DISCONTINUITY で拒否される。
    anyhow::ensure!(
        snapshot.phase_feed.len() == snapshot.phases.len(),
        "Codex phase cascade snapshot has no feed form"
    );
    for phase in &snapshot.phase_feed {
        let id = phase
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("Codex phase cascade snapshot has no id"))?;
        events.push(deleted_cascade_event(
            json!({ "kind": "codex-phase", "phaseId": id }),
            phase,
            "metadata",
            vec!["/".to_string()],
        )?);
    }
    for detail in &snapshot.details {
        let value_id = detail
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("Codex detail cascade snapshot has no id"))?;
        events.push(deleted_cascade_event(
            json!({ "kind": "codex-detail-value", "valueId": value_id }),
            detail,
            "metadata",
            vec!["/".to_string()],
        )?);
    }
    for child_before in &snapshot.children {
        let child_id = child_before
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("Codex child cascade snapshot has no id"))?;
        let child_after = collect_codex_entry_snapshot(conn, child_id)?;
        let changed_paths = vec!["/parentId".to_string()];
        events.push(NarrativeChangeEventInput {
            object_key: json!({ "kind": "codex-entry", "entryId": child_id }),
            change_kind: "metadata".to_string(),
            mutation_kind: "update".to_string(),
            before_version: snapshot_version(child_before),
            before_digest: Some(narrative_snapshot_digest(child_before)?),
            after_version: snapshot_version(&child_after),
            after_digest: Some(narrative_snapshot_digest(&child_after)?),
            changed_paths: changed_paths.clone(),
            text_impact: None,
            structural_impact: Some(json!({ "changedPaths": changed_paths })),
        });
    }
    Ok(events)
}

fn codex_delete_cascade_ids(snapshot: &CodexDeleteCascadeSnapshot) -> Value {
    let ids = |rows: &[Value]| {
        rows.iter()
            .filter_map(|row| row.get("id").and_then(Value::as_str))
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    json!({
        "relationIds": ids(&snapshot.relations),
        "phaseIds": ids(&snapshot.phases),
        "detailValueIds": ids(&snapshot.details),
        "tagIds": snapshot.tags.iter().filter_map(|row| row.get("tagId").and_then(Value::as_str)).map(str::to_string).collect::<Vec<_>>(),
        "childEntryIds": ids(&snapshot.children),
    })
}

pub(crate) fn delete_codex_entry_cascade(
    conn: &rusqlite::Connection,
    project_id: &str,
    entry_id: &str,
    expected_version: Option<i64>,
    history: Option<(
        &grimodex_core::undo_journal::UndoJournalRow,
        &str,
        &CodexDeleteCascadeSnapshot,
    )>,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    let entry_type: Option<String> = conn
        .query_row(
            "SELECT type FROM codex_entries WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![entry_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    if entry_type.as_deref() == Some("character") {
        crate::narrative_extraction::ensure_character_reference_mutation_allowed_in_tx(
            conn, project_id, entry_id, "delete",
        )?;
    }
    // The delete clears `tree_nodes.pov_character_id` through ON DELETE SET
    // NULL. POV is a Scope field, so list the Scenes before the delete and
    // advance their Scope generation in this transaction afterwards. A delete
    // that only removes a POV is never refused.
    let pov_scene_ids = if entry_type.is_some() {
        crate::narrative_extraction::scene_ids_with_pov_character_in_tx(conn, project_id, entry_id)?
    } else {
        std::collections::BTreeSet::new()
    };
    if let (Some((row, direction, current)), Some(version)) = (history, expected_version) {
        ensure_codex_history_content_preserved_in_tx(conn, row, direction, version, Some(current))?;
    }
    let references = crate::reference_cascade_feed::collect_for_codex(conn, project_id, entry_id)?;
    let deleted = match expected_version {
        Some(version) => conn.execute(
            "DELETE FROM codex_entries WHERE id = ?1 AND project_id = ?2 AND version = ?3",
            rusqlite::params![entry_id, project_id, version],
        )?,
        None => conn.execute(
            "DELETE FROM codex_entries WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![entry_id, project_id],
        )?,
    };
    if deleted == 0 {
        if let Some(version) = expected_version {
            anyhow::bail!(
                "codex entry '{}' version {} conflict during journal restore",
                entry_id,
                version
            );
        }
        anyhow::bail!(
            "codex entry '{entry_id}' not found in project '{project_id}' during restore"
        );
    }
    let mut events = if pov_scene_ids.is_empty() {
        Vec::new()
    } else {
        crate::narrative_extraction::refresh_scene_scope_source_tokens_in_tx(
            conn,
            project_id,
            &pov_scene_ids,
            &chrono::Utc::now().to_rfc3339(),
        )?
    };
    events.extend(references.update_events(conn, project_id)?);
    Ok(events)
}

/// A cleared field leaves its row behind. Only a text field stores a document;
/// the other field types store the chosen string as it is.
fn is_empty_codex_detail_value(value: &Value, is_text: bool) -> bool {
    let Some(raw) = value.as_str() else {
        return value.is_null();
    };
    if raw.is_empty() || (is_text && raw == "{}") {
        return true;
    }
    if !is_text {
        return false;
    }
    let Ok(doc) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    // Clearing a field leaves at most one empty paragraph; anything more counts as content.
    doc["type"] == "doc"
        && doc.get("content").is_none_or(|content| {
            content.as_array().is_some_and(|nodes| {
                nodes.len() <= 1
                    && nodes.iter().all(|node| {
                        node["type"] == "paragraph"
                            && node.get("content").is_none_or(|children| {
                                children.as_array().is_some_and(Vec::is_empty)
                            })
                    })
            })
        })
}

fn has_added_cascade_rows<'a>(
    current: impl IntoIterator<Item = &'a Value>,
    saved: &[Value],
    key: &str,
    fields: &[&str],
) -> bool {
    let saved: std::collections::HashMap<_, _> = saved
        .iter()
        .filter_map(|row| Some((row[key].as_str()?, row)))
        .collect();
    current.into_iter().any(|row| {
        row[key]
            .as_str()
            .and_then(|id| saved.get(id))
            .is_none_or(|old| fields.iter().any(|&field| row[field] != old[field]))
    })
}

fn ensure_codex_history_content_preserved_in_tx(
    conn: &rusqlite::Connection,
    row: &grimodex_core::undo_journal::UndoJournalRow,
    direction: &str,
    expected_version: i64,
    current: Option<&CodexDeleteCascadeSnapshot>,
) -> anyhow::Result<()> {
    let undo_create = match (row.entity_kind.as_str(), row.op_kind.as_str(), direction) {
        ("codex_entry", "create", "undo") => true,
        ("codex_entry", "delete", "redo") => false,
        _ => return Ok(()),
    };
    let version_matches: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM codex_entries
                        WHERE id = ?1 AND project_id = ?2 AND version = ?3)",
        rusqlite::params![row.entity_id, row.project_id, expected_version],
        |result| result.get(0),
    )?;
    if !version_matches {
        return Ok(()); // Let the original DELETE report its version conflict.
    }
    let entry_id = &row.entity_id;
    // Delete Undo does not restore these links or phase detail overrides.
    // The renderer recaptures stickies immediately before Delete Redo.
    let has_unrestored_content: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM codex_phase_detail_overrides
                         JOIN codex_entry_phases phase ON phase.id = phase_id
                        WHERE phase.entry_id = ?1)
             OR (?2 AND EXISTS(SELECT 1 FROM editor_stickies
                               WHERE codex_entry_id = ?1 OR phase_id IN
                                 (SELECT id FROM codex_entry_phases WHERE entry_id = ?1)))
             OR EXISTS(SELECT 1 FROM tree_nodes WHERE location_id = ?1)
             OR EXISTS(SELECT 1 FROM scene_codex_pins WHERE entry_id = ?1)
             OR EXISTS(SELECT 1 FROM codex_quick_pins WHERE entry_id = ?1)
             OR EXISTS(SELECT 1 FROM map_node_positions WHERE codex_entry_id = ?1)
             OR EXISTS(SELECT 1 FROM foreshadow_codex_links WHERE codex_entry_id = ?1)
             OR EXISTS(SELECT 1 FROM events WHERE primary_codex_id = ?1 OR location_codex_id = ?1)
             OR EXISTS(SELECT 1 FROM event_participants WHERE codex_entry_id = ?1)
             OR EXISTS(SELECT 1 FROM chat_session_pinned_codex
                        WHERE codex_entry_id = ?1 AND pin_source = 'manual')
             OR EXISTS(SELECT 1 FROM chat_sessions WHERE codex_anchor_id = ?1)",
        rusqlite::params![entry_id, undo_create],
        |result| result.get(0),
    )?;
    let added = if has_unrestored_content {
        true
    } else {
        let snapshot;
        let current = match current {
            Some(snapshot) => snapshot,
            None => {
                snapshot = collect_codex_delete_cascade_snapshot(conn, &row.project_id, entry_id)?;
                &snapshot
            }
        };
        let text_definitions = conn
            .prepare("SELECT id FROM codex_detail_definitions WHERE field_type = 'text'")?
            .query_map([], |result| result.get::<_, String>(0))?
            .collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
        let mut details_with_content = current.details.iter().filter(|detail| {
            let is_text = detail["definitionId"]
                .as_str()
                .is_some_and(|id| text_definitions.contains(id));
            !is_empty_codex_detail_value(&detail["value"], is_text)
        });
        if undo_create {
            let after = row
                .after_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .unwrap_or_default();
            let initial_tags: Vec<Value> = after["tagsCache"]
                .as_str()
                .and_then(|cache| serde_json::from_str(cache).ok())
                .unwrap_or_default();
            let initial_links = after
                .get("codexReplayTagDelta")
                .or_else(|| after.get("codexTagDelta"))
                .and_then(|delta| delta["added"].as_object());
            let mut tags = conn.prepare(
                "SELECT tag.id, tag.name FROM codex_entry_tags link
                 JOIN codex_tags tag ON tag.id = link.tag_id WHERE link.entry_id = ?1",
            )?;
            let links = tags
                .query_map([entry_id], |result| {
                    Ok((result.get::<_, String>(0)?, result.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            !current.phases.is_empty()
                || details_with_content.next().is_some()
                || !current.relations.is_empty()
                || !current.children.is_empty()
                || links.iter().any(|(id, name)| {
                    if let Some(added) = initial_links {
                        added.get(id).and_then(Value::as_str) != Some(name.as_str())
                    } else {
                        !initial_tags
                            .iter()
                            .any(|tag| tag["name"].as_str() == Some(name.as_str()))
                    }
                })
        } else {
            let before: Value = serde_json::from_str(row.before_json.as_deref().unwrap_or("null"))?;
            let saved: CodexDeleteCascadeSnapshot = match before.get("cascade") {
                Some(cascade) => serde_json::from_value(cascade.clone())?,
                None => CodexDeleteCascadeSnapshot::default(),
            };
            has_added_cascade_rows(
                &current.phases,
                &saved.phases,
                "id",
                &[
                    "anchorNodeId",
                    "label",
                    "summaryOverride",
                    "contentOverride",
                    "contextModeOverride",
                ],
            ) || has_added_cascade_rows(
                details_with_content,
                &saved.details,
                "id",
                &["definitionId", "value"],
            ) || has_added_cascade_rows(
                &current.relations,
                &saved.relations,
                "id",
                &[
                    "fromCodexId",
                    "toCodexId",
                    "relationType",
                    "label",
                    "directionality",
                    "inverseLabel",
                    "depthHint",
                ],
            ) || has_added_cascade_rows(&current.tags, &saved.tags, "tagId", &[])
                || has_added_cascade_rows(&current.children, &saved.children, "id", &[])
        }
    };
    anyhow::ensure!(
        !added,
        "CODEX_HISTORY_CONTENT_ADDED: Codex history deletion would remove added content"
    );
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn restore_renderer_codex_delete_cascade_in_tx(
    conn: &rusqlite::Connection,
    payload: &AgentCodexCreatePayload,
    context: &RendererCanonicalWriteContext,
    entry_id: &str,
    event_uid: &str,
    request_hash: &str,
    timestamp: i64,
) -> anyhow::Result<Option<AgentWriteResult>> {
    if context.origin != NarrativeChangeOrigin::Undo {
        return Ok(None);
    }
    let journal_id = context
        .undo_journal_id
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("Codex restore requires undoJournalId"))?;
    let journal =
        grimodex_core::undo_journal::load_undo_journal(conn, &payload.project_id, journal_id)?;
    if journal.entity_kind != "codex_entry" || journal.op_kind != "delete" {
        return Ok(None);
    }
    anyhow::ensure!(
        journal.entity_id == entry_id,
        "Codex delete restore journal identifies another entry"
    );
    let raw = journal
        .before_json
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("Codex delete restore journal has no before snapshot"))?;
    let journal_snapshot: Value = serde_json::from_str(raw)?;
    let Some(cascade_value) = journal_snapshot.get("cascade") else {
        // Legacy root-only delete journal. The normal create replay below
        // preserves backward compatibility for workspaces created pre-C1.
        return Ok(None);
    };
    let cascade: CodexDeleteCascadeSnapshot = serde_json::from_value(cascade_value.clone())?;
    let child_before = cascade
        .children
        .iter()
        .map(|child| {
            let child_id = child
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("Codex child restore snapshot has no id"))?;
            collect_codex_entry_snapshot(conn, child_id)
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    let replay_version = journal
        .base_version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("Codex delete restore version overflow"))?;
    let scope_events = restore_deleted_codex_entry_from_snapshot(
        conn,
        &payload.project_id,
        entry_id,
        &journal_snapshot,
        replay_version,
    )?;
    grimodex_core::undo_journal::advance_codex_journal_state_token(
        conn,
        &payload.project_id,
        entry_id,
        journal.base_version,
        replay_version,
    )?;
    let root_after = collect_codex_entry_snapshot(conn, entry_id)?;
    let mut narrative_events = codex_delete_cascade_restore_feed_events(
        conn,
        &payload.project_id,
        entry_id,
        &root_after,
        &cascade,
        &child_before,
    )?;
    narrative_events.extend(scope_events);
    let canonical_payload = context.canonical_payload.clone().unwrap_or_else(|| {
        json!({
            "name": root_after.get("name").cloned().unwrap_or(Value::Null),
            "type": root_after.get("type").cloned().unwrap_or(Value::Null),
            "cascade": codex_delete_cascade_ids(&cascade),
        })
    });
    let canonical_event = AppendChangeEvent {
        event_uid: event_uid.to_string(),
        scene_id: None,
        domain: "codex".to_string(),
        op_type: "entry.restore".to_string(),
        entity_type: Some("codex_entry".to_string()),
        entity_id: Some(entry_id.to_string()),
        payload: canonical_payload.to_string(),
        timestamp,
    };
    append_agent_forward_change_in_tx(
        conn,
        &payload.project_id,
        &payload.session_id,
        payload.surface.as_deref(),
        Some(&context.request_id),
        journal_id,
        &canonical_event,
        Some(narrative_events),
        Some(context),
    )?;
    // Ensure semantically-different retries cannot claim the restored result.
    let _ = request_hash;
    Ok(Some(AgentWriteResult {
        entity_id: entry_id.to_string(),
        version: root_after
            .get("version")
            .and_then(Value::as_i64)
            .unwrap_or(journal.base_version + 1),
        change_event_uid: event_uid.to_string(),
        undo_journal_id: journal_id.to_string(),
    }))
}

pub fn agent_codex_create_impl(
    db: &Database,
    payload: AgentCodexCreatePayload,
) -> anyhow::Result<Value> {
    require_agent_request_id(payload.request_id.as_deref())?;
    agent_codex_create_internal(db, payload, None, None, false)
}

pub fn agent_codex_create_with_tags_impl(
    db: &Database,
    payload: AgentCodexCreatePayload,
    tags: Option<&[String]>,
) -> anyhow::Result<Value> {
    require_agent_request_id(payload.request_id.as_deref())?;
    agent_codex_create_internal(db, payload, tags, None, false)
}

pub fn renderer_codex_create_impl(
    db: &Database,
    payload: AgentCodexCreatePayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    validate_renderer_codex_identity(&payload.project_id, &payload.session_id, &context)?;
    agent_codex_create_internal(db, payload, None, Some(context), false)
}

/// `codex_create` only. The AI tool command shares `renderer_codex_create_impl`
/// and therefore cannot carry `requireScanStaging`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RendererCodexCreateWire {
    #[serde(flatten)]
    pub payload: AgentCodexCreatePayload,
    #[serde(default)]
    pub require_scan_staging: bool,
}

pub fn renderer_codex_create_wire_impl(
    db: &Database,
    wire: RendererCodexCreateWire,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    let payload = wire.payload;
    validate_renderer_codex_identity(&payload.project_id, &payload.session_id, &context)?;
    agent_codex_create_internal(db, payload, None, Some(context), wire.require_scan_staging)
}

fn agent_codex_create_internal(
    db: &Database,
    mut payload: AgentCodexCreatePayload,
    tags: Option<&[String]>,
    renderer_context: Option<RendererCanonicalWriteContext>,
    require_scan_staging: bool,
) -> anyhow::Result<Value> {
    let request_hash = match renderer_context.as_ref() {
        Some(context) => {
            renderer_codex_request_hash("renderer_agent_codex_create", &payload, context, tags)?
        }
        None => codex_create_request_hash(&payload, tags)?,
    };
    let legacy_entity_request = payload.request_id.is_none() && payload.entry_id.is_some();
    let feed_request_id = renderer_context
        .as_ref()
        .map(|context| context.request_id.clone())
        .or_else(|| payload.request_id.clone());
    let request_id = renderer_context
        .as_ref()
        .map(|context| context.request_id.clone())
        .or_else(|| payload.request_id.clone())
        .or_else(|| payload.entry_id.clone());
    let renderer_request_hash = renderer_context
        .as_ref()
        .map(|context| {
            renderer_codex_request_hash("renderer_agent_codex_create", &payload, context, tags)
        })
        .transpose()?;
    let renderer_request =
        renderer_request_hash
            .as_deref()
            .map(|payload_hash| IdempotencyRequest {
                domain: "renderer_agent_codex_create",
                request_id: renderer_context
                    .as_ref()
                    .map(|context| context.request_id.as_str()),
                payload_hash,
                conflict_marker: "AGENT_CODEX_CREATE_IDEMPOTENCY_CONFLICT",
            });
    let entry_id = payload
        .entry_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let undo_id = renderer_context
        .as_ref()
        .and_then(|context| context.undo_journal_id.clone())
        .or_else(|| request_id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    if payload.surface.as_deref() == Some("mcp") {
        stamp_mcp_body(&mut payload.content, &mut payload.authorship_spans, &now)?;
    }
    let restore_payload = payload.clone();
    let content = payload.content.unwrap_or_else(|| "{}".to_string());
    let summary = payload.summary.unwrap_or_default();
    let aliases = payload.aliases;
    let excluded_aliases = payload.excluded_aliases;
    let readings = payload.readings;
    let tags_cache = payload.tags_cache;
    let parent_id = payload.parent_id;
    let source_chat_message_id = payload.source_chat_message_id;
    let surface = payload.surface.clone();
    let timestamp = chrono::Utc::now().timestamp_millis();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            if let Some(request) = renderer_request.as_ref() {
                if let Some(existing) = load_idempotent_response(conn, request)? {
                    return serde_json::from_value(existing).map_err(Into::into);
                }
            }
            validate_renderer_replay_lineage_in_tx(
                conn,
                &payload.project_id,
                renderer_context.as_ref(),
            )?;
            if require_scan_staging {
                crate::scan_staging_authority::require_scan_staging(
                    conn,
                    &payload.project_id,
                    &[("codex_entries", parent_id.as_deref())],
                )?;
            }
            if let Some(context) = renderer_context.as_ref() {
                if let Some(restored) = restore_renderer_codex_delete_cascade_in_tx(
                    conn,
                    &restore_payload,
                    context,
                    &entry_id,
                    &event_uid,
                    &request_hash,
                    timestamp,
                )? {
                    if let Some(request) = renderer_request.as_ref() {
                        insert_idempotent_response(
                            conn,
                            request,
                            &payload.project_id,
                            &serde_json::to_value(&restored)?,
                        )?;
                    }
                    return Ok(restored);
                }
            }
            if let Some(request_id) = request_id.as_deref() {
                if let Some(existing) = existing_request_result(
                    conn,
                    request_id,
                    &request_hash,
                    "AGENT_CODEX_CREATE_IDEMPOTENCY_CONFLICT",
                    surface.as_deref(),
                )? {
                    return Ok(existing);
                }
            }
            if legacy_entity_request {
                if let Some(existing) = existing_create_result(
                    conn,
                    "codex_entries",
                    &payload.project_id,
                    "codex_entry",
                    &entry_id,
                    &request_hash,
                    "AGENT_CODEX_CREATE_IDEMPOTENCY_CONFLICT",
                )? {
                    return Ok(existing);
                }
            }
            let created = apply_codex_entry_create_in_tx(
                conn,
                CodexEntryCreateTxInput {
                    project_id: &payload.project_id,
                    session_id: &payload.session_id,
                    surface: surface.as_deref().or(Some("in-app-agent")),
                    entry_id: &entry_id,
                    undo_id: &undo_id,
                    event_uid: &event_uid,
                    type_slug: &payload.type_slug,
                    name: &payload.name,
                    summary: &summary,
                    content: &content,
                    aliases: aliases.as_deref(),
                    excluded_aliases: excluded_aliases.as_deref(),
                    readings: readings.as_deref(),
                    tags_cache: tags_cache.as_deref(),
                    tags,
                    parent_id: parent_id.as_deref(),
                    source_chat_message_id: source_chat_message_id.as_deref(),
                    authorship_spans: &payload.authorship_spans,
                    model: payload.model.as_deref(),
                    chat_message_id: payload.chat_message_id.as_deref(),
                    trace_id: payload.trace_id.as_deref(),
                    request_hash: request_id.as_ref().map(|_| request_hash.as_str()),
                    now: &now,
                    timestamp,
                    write_undo_journal: !is_renderer_replay(renderer_context.as_ref()),
                    write_change_event: false,
                },
            )?;
            if let Some(context) = renderer_context.as_ref() {
                apply_renderer_codex_create_fields(
                    conn,
                    &payload.project_id,
                    &created.entity_id,
                    &created.undo_journal_id,
                    context,
                )?;
            }
            let mut canonical_event = created.canonical_event.clone();
            if renderer_context
                .as_ref()
                .is_none_or(|context| context.authority_route != "interactive-agent-command")
            {
                if let Some(audit_payload) = renderer_context
                    .as_ref()
                    .and_then(|context| context.canonical_payload.as_ref())
                {
                    canonical_event.payload = audit_payload.to_string();
                }
            }
            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                surface.as_deref(),
                feed_request_id.as_deref(),
                &created.undo_journal_id,
                &canonical_event,
                codex_history_feed::create_replay_events(
                    conn,
                    &payload.project_id,
                    &created,
                    renderer_context.as_ref(),
                )?,
                renderer_context.as_ref(),
            )?;
            if renderer_context
                .as_ref()
                .is_none_or(|context| context.origin == NarrativeChangeOrigin::Human)
            {
                record_manual_codex_entry_fields(
                    conn,
                    &payload.project_id,
                    &created.entity_id,
                    surface.as_deref(),
                    CODEX_ENTRY_AUTHORITY_FIELDS,
                    &now,
                )?;
            }
            let response = AgentWriteResult {
                entity_id: created.entity_id,
                version: created.version,
                change_event_uid: created.change_event_uid,
                undo_journal_id: created.undo_journal_id,
            };
            if let Some(request) = renderer_request.as_ref() {
                insert_idempotent_response(
                    conn,
                    request,
                    &payload.project_id,
                    &serde_json::to_value(&response)?,
                )?;
            }
            Ok(response)
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                if renderer_context.is_some() {
                    attach_maintenance_transaction_id(conn, &payload.project_id, &res)
                } else {
                    Ok(serde_json::to_value(res)?)
                }
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

pub fn agent_codex_update_impl(
    db: &Database,
    payload: AgentCodexUpdatePayload,
) -> anyhow::Result<Value> {
    agent_codex_update_internal(db, payload, None, None, None, false)
}

pub fn agent_codex_update_with_request_impl(
    db: &Database,
    payload: AgentCodexUpdatePayload,
    request_id: Option<&str>,
    tags: Option<&[String]>,
) -> anyhow::Result<Value> {
    agent_codex_update_internal(db, payload, request_id, tags, None, false)
}

pub fn renderer_codex_update_impl(
    db: &Database,
    payload: AgentCodexUpdatePayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    validate_renderer_codex_identity(&payload.project_id, &payload.session_id, &context)?;
    agent_codex_update_internal(db, payload, None, None, Some(context), false)
}

/// `codex_update` only; see `RendererCodexCreateWire`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RendererCodexUpdateWire {
    #[serde(flatten)]
    pub payload: AgentCodexUpdatePayload,
    #[serde(default)]
    pub require_scan_staging: bool,
}

pub fn renderer_codex_update_wire_impl(
    db: &Database,
    wire: RendererCodexUpdateWire,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    let payload = wire.payload;
    validate_renderer_codex_identity(&payload.project_id, &payload.session_id, &context)?;
    agent_codex_update_internal(
        db,
        payload,
        None,
        None,
        Some(context),
        wire.require_scan_staging,
    )
}

fn agent_codex_update_internal(
    db: &Database,
    mut payload: AgentCodexUpdatePayload,
    legacy_request_id: Option<&str>,
    tags: Option<&[String]>,
    renderer_context: Option<RendererCanonicalWriteContext>,
    require_scan_staging: bool,
) -> anyhow::Result<Value> {
    let request_id = renderer_context
        .as_ref()
        .map(|context| context.request_id.as_str())
        .or(legacy_request_id);
    let request_hash = match renderer_context.as_ref() {
        Some(context) => Some(renderer_codex_request_hash(
            "renderer_agent_codex_update",
            &payload,
            context,
            tags,
        )?),
        None => request_id
            .map(|_| codex_update_request_hash(&payload, tags))
            .transpose()?,
    };
    let request = request_hash
        .as_deref()
        .map(|payload_hash| IdempotencyRequest {
            domain: "agent_codex_update",
            request_id,
            payload_hash,
            conflict_marker: "AGENT_CODEX_UPDATE_IDEMPOTENCY_CONFLICT",
        });
    let undo_id = renderer_context
        .as_ref()
        .and_then(|context| context.undo_journal_id.clone())
        .or_else(|| request_id.map(str::to_string))
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    if payload.surface.as_deref() == Some("mcp")
        && payload.content.is_some()
        && payload.authorship_span_lanes.is_some()
    {
        // An empty replacement still clears the old content spans.
        let spans = payload.authorship_spans.get_or_insert_with(Vec::new);
        stamp_mcp_body(&mut payload.content, spans, &now)?;
    }
    let timestamp = chrono::Utc::now().timestamp_millis();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;

        let result = (|| -> anyhow::Result<AgentWriteResult> {
            if let Some(request) = request.as_ref() {
                if let Some(existing) = load_idempotent_response(conn, request)? {
                    ensure_mcp_replay_surface(
                        conn,
                        &existing,
                        payload.surface.as_deref(),
                        request.conflict_marker,
                    )?;
                    return serde_json::from_value(existing).map_err(Into::into);
                }
            }
            validate_renderer_replay_lineage_in_tx(
                conn,
                &payload.project_id,
                renderer_context.as_ref(),
            )?;
            if require_scan_staging {
                crate::scan_staging_authority::require_scan_staging(
                    conn,
                    &payload.project_id,
                    &[
                        ("codex_entries", Some(payload.entry_id.as_str())),
                        ("codex_entries", payload.parent_id.as_deref()),
                    ],
                )?;
            }
            let manual_fields = manual_update_fields(&payload);
            let mut authority_paths = manual_fields
                .iter()
                .map(|path| (*path).to_string())
                .collect::<Vec<_>>();
            if tags.is_some() {
                authority_paths.push("/tagsCache".to_string());
            }
            if payload.surface.as_deref() == Some("mcp")
                && authority_paths.is_empty()
                && tags.is_none()
            {
                anyhow::bail!("MCP codex update must change at least one field or tag set");
            }
            preflight_agent_field_authority(
                conn,
                &payload.project_id,
                "codex-entry",
                &payload.entry_id,
                &authority_paths,
                &change_occurred_at(timestamp)?,
                payload.surface.as_deref(),
                renderer_context.as_ref(),
            )?;
            let patched = apply_codex_entry_patch_in_tx(
                conn,
                CodexEntryPatchTxInput {
                    project_id: &payload.project_id,
                    session_id: &payload.session_id,
                    surface: payload.surface.as_deref().or(Some("in-app-agent")),
                    entry_id: &payload.entry_id,
                    undo_id: &undo_id,
                    event_uid: &event_uid,
                    base_version: payload.base_version,
                    type_slug: payload.type_slug.as_deref(),
                    name: payload.name.as_deref(),
                    summary: payload.summary.as_deref(),
                    summary_fill_if_empty: false,
                    content: payload.content.as_deref(),
                    aliases: payload.aliases.as_deref(),
                    excluded_aliases: payload.excluded_aliases.as_deref(),
                    readings: payload.readings.as_deref(),
                    tags_cache: payload.tags_cache.as_deref(),
                    tags,
                    parent_id: payload.parent_id.as_deref(),
                    context_mode: payload.context_mode.as_deref(),
                    icon: payload.icon.as_deref(),
                    children_budget: payload.children_budget.as_deref(),
                    notes: payload.notes.as_deref(),
                    authorship_spans: payload.authorship_spans.as_deref(),
                    authorship_span_lanes: payload.authorship_span_lanes.as_deref(),
                    model: payload.model.as_deref(),
                    chat_message_id: payload.chat_message_id.as_deref(),
                    trace_id: payload.trace_id.as_deref(),
                    now: &now,
                    timestamp,
                    write_undo_journal: !is_renderer_replay(renderer_context.as_ref()),
                    write_change_event: false,
                    aliases_and_empty_summary_only: false,
                },
            )?;
            // A renderer proof cannot authorize snapshot suppression. Keep the
            // full Codex body snapshot for every content update until a sealed
            // Native coverage path is available.
            let append_body_snapshot = payload.content.is_some();
            let mut canonical_event = patched.canonical_event.clone();
            if renderer_context
                .as_ref()
                .is_none_or(|context| context.authority_route != "interactive-agent-command")
            {
                if let Some(audit_payload) = renderer_context
                    .as_ref()
                    .and_then(|context| context.canonical_payload.as_ref())
                {
                    canonical_event.payload = audit_payload.to_string();
                }
            }
            let cause_kind = renderer_context
                .as_ref()
                .map_or(NarrativeChangeCauseKind::Forward, |context| {
                    renderer_cause_kind(context.origin)
                });
            let journal_row = grimodex_core::undo_journal::load_undo_journal(
                conn,
                &payload.project_id,
                &patched.undo_journal_id,
            )?;
            let mut entry_event = codex_history_feed::entry_event(
                &journal_row,
                cause_kind,
                Some(&patched.before_snapshot),
                &patched.after_snapshot,
            )?;
            if cause_kind == NarrativeChangeCauseKind::Forward {
                entry_event.before_digest =
                    Some(narrative_snapshot_digest(&patched.before_snapshot)?);
                entry_event.after_digest =
                    Some(narrative_snapshot_digest(&patched.after_snapshot)?);
            }
            let mut narrative_events = vec![entry_event];
            if codex_patch_invalidates_linked_foreshadows(&payload) {
                narrative_events.extend(invalidate_linked_foreshadows_in_tx(
                    conn,
                    &payload.project_id,
                    &patched.entity_id,
                    timestamp,
                )?);
            }
            let append = append_agent_forward_change_result_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                payload.surface.as_deref(),
                request_id,
                &patched.undo_journal_id,
                &canonical_event,
                Some(narrative_events),
                renderer_context.as_ref(),
                None,
                None,
            )?;
            if append_body_snapshot {
                crate::timelapse::append_timelapse_body_snapshots_in_tx(
                    conn,
                    &payload.project_id,
                    append.canonical.tail_sequence,
                    canonical_event.timestamp,
                    &[crate::timelapse::TimelapseBodySnapshotTarget::codex(
                        payload.entry_id.clone(),
                    )],
                )?;
            }
            if renderer_context
                .as_ref()
                .is_none_or(|context| context.origin == NarrativeChangeOrigin::Human)
            {
                record_manual_codex_entry_fields(
                    conn,
                    &payload.project_id,
                    &patched.entity_id,
                    payload.surface.as_deref(),
                    &manual_fields,
                    &now,
                )?;
            }
            let response = AgentWriteResult {
                entity_id: patched.entity_id,
                version: patched.version,
                change_event_uid: patched.change_event_uid,
                undo_journal_id: patched.undo_journal_id,
            };
            if let Some(request) = request.as_ref() {
                insert_idempotent_response(
                    conn,
                    request,
                    &payload.project_id,
                    &serde_json::to_value(&response)?,
                )?;
            }
            Ok(response)
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                if renderer_context.is_some() {
                    let mut value =
                        attach_maintenance_transaction_id(conn, &payload.project_id, &res)?;
                    if codex_patch_invalidates_linked_foreshadows(&payload) {
                        value["relatedForeshadows"] = Value::Array(linked_foreshadow_rows(
                            conn,
                            &payload.project_id,
                            &payload.entry_id,
                        )?);
                    }
                    Ok(value)
                } else {
                    Ok(serde_json::to_value(res)?)
                }
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

/// Codex entry deletion (OCC + Undo Journal + canonical/maintenance events).
/// Renderer deletes snapshot the authoritative Codex cascade before the FK
/// delete and restore that snapshot through the typed create/undo path.
pub fn agent_codex_delete_impl(
    db: &Database,
    payload: AgentCodexDeletePayload,
) -> anyhow::Result<Value> {
    agent_codex_delete_internal(db, payload, None)
}

pub fn renderer_codex_delete_impl(
    db: &Database,
    payload: AgentCodexDeletePayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    validate_renderer_codex_identity(&payload.project_id, &payload.session_id, &context)?;
    agent_codex_delete_internal(db, payload, Some(context))
}

fn agent_codex_delete_internal(
    db: &Database,
    payload: AgentCodexDeletePayload,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    let request_hash = renderer_context
        .as_ref()
        .map(|context| {
            renderer_codex_request_hash("renderer_agent_codex_delete", &payload, context, None)
        })
        .transpose()?;
    let idempotency_request = request_hash
        .as_deref()
        .map(|payload_hash| IdempotencyRequest {
            domain: "renderer_agent_codex_delete",
            request_id: renderer_context
                .as_ref()
                .map(|context| context.request_id.as_str()),
            payload_hash,
            conflict_marker: "AGENT_CODEX_DELETE_IDEMPOTENCY_CONFLICT",
        });
    let undo_id = renderer_context
        .as_ref()
        .and_then(|context| context.undo_journal_id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let timestamp = chrono::Utc::now().timestamp_millis();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            if let Some(request) = idempotency_request.as_ref() {
                if let Some(existing) = load_idempotent_response(conn, request)? {
                    return serde_json::from_value(existing).map_err(Into::into);
                }
            }
            validate_renderer_replay_lineage_in_tx(
                conn,
                &payload.project_id,
                renderer_context.as_ref(),
            )?;
            let db_version: i64 = conn.query_row(
                "SELECT version FROM codex_entries WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![payload.entry_id, payload.project_id],
                |row| row.get(0),
            )?;
            if db_version != payload.base_version {
                anyhow::bail!(
                    "Codex entry '{}' version conflict: expected {} but database has {}",
                    payload.entry_id,
                    payload.base_version,
                    db_version
                );
            }
            let before_snapshot = collect_codex_entry_snapshot(conn, &payload.entry_id)?;
            let cascade_snapshot = collect_codex_delete_cascade_snapshot(
                conn,
                &payload.project_id,
                &payload.entry_id,
            )?;
            let authority_paths = all_authority_paths("codex_entry")
                .iter()
                .map(|path| (*path).to_string())
                .collect::<Vec<_>>();
            preflight_agent_field_authority(
                conn,
                &payload.project_id,
                "codex-entry",
                &payload.entry_id,
                &authority_paths,
                &change_occurred_at(timestamp)?,
                payload.surface.as_deref(),
                renderer_context.as_ref(),
            )?;
            let before_json =
                codex_delete_journal_snapshot(before_snapshot.clone(), cascade_snapshot.clone())
                    .to_string();

            let history_journal = if is_renderer_replay(renderer_context.as_ref()) {
                let row = grimodex_core::undo_journal::load_undo_journal(
                    conn,
                    &payload.project_id,
                    &undo_id,
                )?;
                let direction = if renderer_context
                    .as_ref()
                    .is_some_and(|context| context.origin == NarrativeChangeOrigin::Undo)
                {
                    "undo"
                } else {
                    "redo"
                };
                anyhow::ensure!(
                    row.entity_kind == "codex_entry"
                        && row.entity_id == payload.entry_id
                        && matches!(
                            (row.op_kind.as_str(), direction),
                            ("create", "undo") | ("delete", "redo")
                        ),
                    "Codex history delete journal does not match this entry and operation"
                );
                Some((row, direction))
            } else {
                None
            };
            let pov_scope_events = delete_codex_entry_cascade(
                conn,
                &payload.project_id,
                &payload.entry_id,
                Some(payload.base_version),
                history_journal
                    .as_ref()
                    .map(|(row, direction)| (row, *direction, &cascade_snapshot)),
            )?;

            if !is_renderer_replay(renderer_context.as_ref()) {
                insert_undo_journal_in_tx(
                    conn,
                    UndoJournalInsert {
                        id: &undo_id,
                        project_id: &payload.project_id,
                        surface: payload.surface.as_deref().unwrap_or("in-app-agent"),
                        entity_kind: "codex_entry",
                        entity_id: &payload.entry_id,
                        op_kind: "delete",
                        before_json: Some(&before_json),
                        after_json: None,
                        base_version: payload.base_version,
                        result_version: payload.base_version,
                        change_event_uid: Some(&event_uid),
                    },
                )?;
            }

            let mut canonical_payload = renderer_context
                .as_ref()
                .and_then(|context| context.canonical_payload.clone())
                .unwrap_or_else(|| {
                    json!({
                        "name": before_snapshot.get("name").cloned().unwrap_or(Value::Null),
                        "type": before_snapshot.get("type").cloned().unwrap_or(Value::Null),
                    })
                });
            if let Some(payload_object) = canonical_payload.as_object_mut() {
                payload_object.insert(
                    "cascade".to_string(),
                    codex_delete_cascade_ids(&cascade_snapshot),
                );
            }
            let canonical_event = AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "codex".to_string(),
                op_type: "entry.delete".to_string(),
                entity_type: Some("codex_entry".to_string()),
                entity_id: Some(payload.entry_id.clone()),
                payload: canonical_payload.to_string(),
                timestamp,
            };
            let mut narrative_events = vec![deleted_cascade_event(
                json!({ "kind": "codex-entry", "entryId": payload.entry_id }),
                &before_snapshot,
                "metadata",
                vec!["/".to_string()],
            )?];
            narrative_events.extend(codex_delete_cascade_feed_events(conn, &cascade_snapshot)?);
            narrative_events.extend(pov_scope_events);
            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                payload.surface.as_deref(),
                None,
                &undo_id,
                &canonical_event,
                Some(narrative_events),
                renderer_context.as_ref(),
            )?;

            if renderer_context
                .as_ref()
                .is_none_or(|context| context.origin == NarrativeChangeOrigin::Human)
            {
                record_manual_codex_entry_fields(
                    conn,
                    &payload.project_id,
                    &payload.entry_id,
                    payload.surface.as_deref(),
                    CODEX_ENTRY_AUTHORITY_FIELDS,
                    &chrono::Utc::now().to_rfc3339(),
                )?;
            }

            let response = AgentWriteResult {
                entity_id: payload.entry_id.clone(),
                version: payload.base_version,
                change_event_uid: event_uid.clone(),
                undo_journal_id: undo_id.clone(),
            };
            if let Some(request) = idempotency_request.as_ref() {
                insert_idempotent_response(
                    conn,
                    request,
                    &payload.project_id,
                    &serde_json::to_value(&response)?,
                )?;
            }
            Ok(response)
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                if renderer_context.is_some() {
                    attach_maintenance_transaction_id(conn, &payload.project_id, &res)
                } else {
                    Ok(serde_json::to_value(res)?)
                }
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoJournalPayload {
    pub entity_kind: String,
    pub entity_id: String,
    pub op_kind: String,
    pub before_json: Option<String>,
    pub after_json: Option<String>,
    pub base_version: i64,
    pub result_version: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeEventPayload {
    pub event_uid: String,
    pub scene_id: Option<String>,
    pub domain: String,
    pub op_type: String,
    pub entity_type: Option<String>,
    pub entity_id: Option<String>,
    pub payload: String,
    pub timestamp: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentWriteBundlePayload {
    pub project_id: String,
    pub session_id: String,
    pub surface: String,
    pub statements: Vec<BatchStatement>,
    pub undo_journal: UndoJournalPayload,
    pub change_event: ChangeEventPayload,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSnippetCreatePayload {
    /// Stable identity of the logical request, independent of `snippet_id`.
    #[serde(default)]
    pub request_id: Option<String>,
    /// Domain-owned idempotency key for create retries.
    #[serde(default)]
    pub snippet_id: Option<String>,
    pub project_id: String,
    pub session_id: String,
    pub title: String,
    pub content: Option<String>,
    pub scene_id: Option<String>,
    pub source_chat_message_id: Option<String>,
    pub model: Option<String>,
    pub chat_message_id: Option<String>,
    pub trace_id: Option<String>,
    pub authorship_spans: Vec<AuthorshipSpanInput>,
}

fn replace_snippet_authorship_spans(
    conn: &rusqlite::Connection,
    snippet_id: &str,
    spans: &[AuthorshipSpanInput],
    model: Option<&str>,
    chat_msg_id: Option<&str>,
    trace_id: Option<&str>,
    mcp_timestamp: Option<&str>,
) -> anyhow::Result<()> {
    conn.execute(
        "DELETE FROM authorship_spans WHERE snippet_id = ?1",
        rusqlite::params![snippet_id],
    )?;
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = mcp_timestamp.unwrap_or(&now);
    for span in spans {
        let span_id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO authorship_spans
             (id, snippet_id, from_pos, to_pos, source, model, chat_msg_id, trace_id, timestamp)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            rusqlite::params![
                span_id,
                snippet_id,
                span.from_pos,
                span.to_pos,
                span.source,
                span.model.as_deref().or(model),
                span.chat_msg_id.as_deref().or(chat_msg_id),
                span.trace_id.as_deref().or(trace_id),
                timestamp,
            ],
        )?;
    }
    Ok(())
}

pub fn agent_write_bundle_impl(
    _db: &Database,
    _payload: AgentWriteBundlePayload,
) -> anyhow::Result<Value> {
    anyhow::bail!(
        "AGENT_WRITE_BUNDLE_TYPED_WRITER_REQUIRED: generic SQL domain mutations are disabled"
    )
}

pub fn renderer_agent_snippet_create_impl(
    db: &Database,
    payload: AgentSnippetCreatePayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    let request_id = require_agent_request_id(payload.request_id.as_deref())?;
    validate_renderer_authority_context_for_routes(&context, &["interactive-agent-command"])?;
    anyhow::ensure!(
        request_id == context.request_id,
        "requestId must match canonical authority context"
    );
    agent_snippet_create_with_surface_and_renderer_context(
        db,
        payload,
        "in-app-agent",
        Some(&context),
    )
}

pub fn agent_snippet_create_impl(
    db: &Database,
    payload: AgentSnippetCreatePayload,
) -> anyhow::Result<Value> {
    agent_snippet_create_with_surface_impl(db, payload, "in-app-agent")
}

pub fn agent_snippet_create_with_surface_impl(
    db: &Database,
    payload: AgentSnippetCreatePayload,
    surface: &str,
) -> anyhow::Result<Value> {
    agent_snippet_create_with_surface_and_renderer_context(db, payload, surface, None)
}

fn agent_snippet_create_with_surface_and_renderer_context(
    db: &Database,
    mut payload: AgentSnippetCreatePayload,
    surface: &str,
    renderer_context: Option<&RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    require_agent_request_id(payload.request_id.as_deref())?;
    let request_hash = snippet_create_request_hash(&payload)?;
    let legacy_entity_request = payload.request_id.is_none() && payload.snippet_id.is_some();
    let request_id = payload
        .request_id
        .clone()
        .or_else(|| payload.snippet_id.clone());
    let snippet_id = payload
        .snippet_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let undo_id = request_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let event_uid = renderer_context
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    if surface == "mcp" {
        stamp_mcp_body(&mut payload.content, &mut payload.authorship_spans, &now)?;
    }
    let content = payload.content.unwrap_or_else(|| "{}".to_string());
    let timestamp = chrono::Utc::now().timestamp_millis();

    let after_base = json!({
        "id": snippet_id,
        "projectId": payload.project_id,
        "title": payload.title,
        "content": content,
        "sceneId": payload.scene_id,
        "contentSource": "ai",
        "version": 1,
    })
    .to_string();

    let mut change_payload = json!({
        "title": payload.title,
        "sceneId": payload.scene_id,
    });
    if request_id.is_some() {
        change_payload["requestHash"] = Value::String(request_hash.clone());
    }

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            if let Some(request_id) = request_id.as_deref() {
                if let Some(existing) = existing_request_result(
                    conn,
                    request_id,
                    &request_hash,
                    "AGENT_SNIPPET_CREATE_IDEMPOTENCY_CONFLICT",
                    Some(surface),
                )? {
                    return Ok(existing);
                }
            }
            if legacy_entity_request {
                if let Some(existing) = existing_create_result(
                    conn,
                    "snippets",
                    &payload.project_id,
                    "snippet",
                    &snippet_id,
                    &request_hash,
                    "AGENT_SNIPPET_CREATE_IDEMPOTENCY_CONFLICT",
                )? {
                    return Ok(existing);
                }
            }
            if let Some(scene_id) = payload.scene_id.as_deref() {
                let owned_scene = conn
                    .query_row(
                        "SELECT 1 FROM tree_nodes
                          WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
                        rusqlite::params![scene_id, payload.project_id],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some();
                anyhow::ensure!(
                    owned_scene,
                    "snippet scene is not in project '{}'",
                    payload.project_id
                );
            }
            if let Some(message_id) = payload.source_chat_message_id.as_deref() {
                let owned_message = conn
                    .query_row(
                        "SELECT 1
                           FROM chat_messages message
                           JOIN chat_sessions session ON session.id = message.session_id
                          WHERE message.id = ?1 AND session.project_id = ?2",
                        rusqlite::params![message_id, payload.project_id],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some();
                anyhow::ensure!(
                    owned_message,
                    "snippet source chat message is not in project '{}'",
                    payload.project_id
                );
            }
            conn.execute(
                "INSERT INTO snippets
                 (id, project_id, title, content, scene_id, content_source,
                  source_chat_message_id, version, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'ai', ?6, 1, ?7, ?7)",
                rusqlite::params![
                    snippet_id,
                    payload.project_id,
                    payload.title,
                    content,
                    payload.scene_id,
                    payload.source_chat_message_id,
                    now,
                ],
            )?;

            replace_snippet_authorship_spans(
                conn,
                &snippet_id,
                &payload.authorship_spans,
                payload.model.as_deref(),
                payload
                    .chat_message_id
                    .as_deref()
                    .or(payload.source_chat_message_id.as_deref()),
                payload.trace_id.as_deref(),
                (surface == "mcp").then_some(now.as_str()),
            )?;

            let after_snapshot = grimodex_core::undo_journal::snippet_create_after_snapshot(
                conn,
                &snippet_id,
                &after_base,
            )?;

            insert_undo_journal_in_tx(
                conn,
                UndoJournalInsert {
                    id: &undo_id,
                    project_id: &payload.project_id,
                    surface,
                    entity_kind: "snippet",
                    entity_id: &snippet_id,
                    op_kind: "create",
                    before_json: None,
                    after_json: Some(&after_snapshot),
                    base_version: 0,
                    result_version: 1,
                    change_event_uid: Some(&event_uid),
                },
            )?;

            let canonical_event = AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: payload.scene_id.clone(),
                domain: "snippet".to_string(),
                op_type: "snippet.create".to_string(),
                entity_type: Some("snippet".to_string()),
                entity_id: Some(snippet_id.clone()),
                payload: change_payload.to_string(),
                timestamp,
            };
            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                Some(surface),
                request_id.as_deref(),
                &undo_id,
                &canonical_event,
                None,
                renderer_context,
            )?;

            Ok(AgentWriteResult {
                entity_id: snippet_id.clone(),
                version: 1,
                change_event_uid: event_uid,
                undo_journal_id: undo_id,
            })
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

// ---------------------------------------------------------------------------
// Prose staging (Phase 5 — accept/reject body writes)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProposeSceneBodyPayload {
    pub project_id: String,
    pub session_id: String,
    pub scene_id: String,
    pub proposed_content: String,
    /// "append" | "insert" | "replace"
    pub mode: String,
    pub source_surface: String,
    pub replace_from: Option<i64>,
    pub replace_to: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProseStageIdPayload {
    #[serde(default)]
    pub request_id: Option<String>,
    pub project_id: String,
    pub session_id: String,
    pub staging_id: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProseStageResult {
    staging_id: String,
    scene_id: String,
    status: String,
}

fn is_file_backed_scene(source_uri: Option<&str>) -> bool {
    match source_uri {
        None => false,
        Some(uri) if uri.ends_with("/.mount") => false,
        Some(_) => true,
    }
}

pub fn agent_propose_scene_body_impl(
    db: &Database,
    payload: AgentProposeSceneBodyPayload,
) -> anyhow::Result<Value> {
    let staging_id = uuid::Uuid::new_v4().to_string();
    let event_uid = uuid::Uuid::new_v4().to_string();
    let timestamp = chrono::Utc::now().timestamp_millis();
    let now = chrono::Utc::now().to_rfc3339();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<ProseStageResult> {
            let (base_version, source_uri): (i64, Option<String>) = conn.query_row(
                "SELECT version, source_uri FROM tree_nodes
                 WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
                rusqlite::params![payload.scene_id, payload.project_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;

            if is_file_backed_scene(source_uri.as_deref()) {
                anyhow::bail!("file-backed scenes are excluded from headless prose staging (v1)");
            }

            let content_json = json!({
                "mode": payload.mode,
                "text": payload.proposed_content,
                "replaceFrom": payload.replace_from,
                "replaceTo": payload.replace_to,
            });

            conn.execute(
                "INSERT INTO prose_staging
                 (id, project_id, scene_id, proposed_content, base_version, status,
                  source_surface, source_session_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'proposed', ?6, ?7, ?8, ?8)",
                rusqlite::params![
                    staging_id,
                    payload.project_id,
                    payload.scene_id,
                    content_json.to_string(),
                    base_version,
                    payload.source_surface,
                    payload.session_id,
                    now,
                ],
            )?;

            let change_payload = json!({
                "stagingId": staging_id,
                "sceneId": payload.scene_id,
                "mode": payload.mode,
                "preview": payload.proposed_content.chars().take(200).collect::<String>(),
            });

            append_change_events_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                &[AppendChangeEvent {
                    event_uid: event_uid.clone(),
                    scene_id: Some(payload.scene_id.clone()),
                    domain: "prose".to_string(),
                    op_type: "prose.propose".to_string(),
                    entity_type: Some("prose_staging".to_string()),
                    entity_id: Some(staging_id.clone()),
                    payload: change_payload.to_string(),
                    timestamp,
                }],
            )?;

            Ok(ProseStageResult {
                staging_id: staging_id.clone(),
                scene_id: payload.scene_id.clone(),
                status: "proposed".to_string(),
            })
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

/// NOTE: 部分文字列 "not in proposed status" に JS 側
/// (useAgentProseStaging の isRowNotProposedError と自動適用) が依存。
/// 文言を変える場合は両方更新すること。
const PROSE_STAGE_NOT_PROPOSED: &str = "staging entry is not in proposed status";

/// Refuses unless `staging_id` is a `proposed` row of this project and scene.
/// A missing row is refused with the same message: there is nothing left to
/// apply either way.
pub(crate) fn ensure_prose_stage_proposed_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    scene_id: &str,
    staging_id: &str,
) -> anyhow::Result<()> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT scene_id, status FROM prose_staging
             WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![staging_id, project_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    match row {
        Some((staged_scene_id, status)) if status == "proposed" => {
            anyhow::ensure!(
                staged_scene_id == scene_id,
                "staging entry belongs to another scene"
            );
            Ok(())
        }
        _ => anyhow::bail!(PROSE_STAGE_NOT_PROPOSED),
    }
}

/// Flips a `proposed` row to `accepted` and appends `prose.accept`, inside the
/// caller's transaction.
pub(crate) fn accept_prose_stage_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    session_id: &str,
    scene_id: &str,
    staging_id: &str,
    event_uid: &str,
) -> anyhow::Result<()> {
    ensure_prose_stage_proposed_in_tx(conn, project_id, scene_id, staging_id)?;
    conn.execute(
        "UPDATE prose_staging SET status = 'accepted', updated_at = ?1
         WHERE id = ?2 AND project_id = ?3",
        rusqlite::params![chrono::Utc::now().to_rfc3339(), staging_id, project_id],
    )?;
    let change_payload = json!({
        "stagingId": staging_id,
        "sceneId": scene_id,
    });
    let canonical_event = AppendChangeEvent {
        event_uid: event_uid.to_string(),
        scene_id: Some(scene_id.to_string()),
        domain: "prose".to_string(),
        op_type: "prose.accept".to_string(),
        entity_type: Some("prose_staging".to_string()),
        entity_id: Some(staging_id.to_string()),
        payload: change_payload.to_string(),
        timestamp: chrono::Utc::now().timestamp_millis(),
    };
    append_change_events_in_tx(
        conn,
        project_id,
        session_id,
        std::slice::from_ref(&canonical_event),
    )?;
    Ok(())
}

pub fn agent_accept_prose_stage_impl(
    db: &Database,
    payload: AgentProseStageIdPayload,
) -> anyhow::Result<Value> {
    if matches!(payload.request_id.as_deref(), Some(request_id) if request_id.trim().is_empty()) {
        anyhow::bail!("requestId must not be empty");
    }
    let request_id = payload
        .request_id
        .clone()
        .unwrap_or_else(|| format!("prose.accept:{}", payload.staging_id));
    let mut normalized = payload.clone();
    normalized.request_id = None;
    normalized.session_id.clear();
    let request_hash = idempotency_hash("agent_prose_accept", &normalized)?;
    let idempotency_request = IdempotencyRequest {
        domain: "agent_prose_accept",
        request_id: Some(&request_id),
        payload_hash: &request_hash,
        conflict_marker: "AGENT_PROSE_ACCEPT_IDEMPOTENCY_CONFLICT",
    };
    let event_uid = request_id.clone();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<ProseStageResult> {
            if let Some(existing) = load_idempotent_response(conn, &idempotency_request)? {
                return serde_json::from_value(existing).map_err(Into::into);
            }
            let scene_id: String = conn.query_row(
                "SELECT scene_id FROM prose_staging
                 WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![payload.staging_id, payload.project_id],
                |row| row.get(0),
            )?;
            accept_prose_stage_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                &scene_id,
                &payload.staging_id,
                &event_uid,
            )?;

            let response = ProseStageResult {
                staging_id: payload.staging_id.clone(),
                scene_id,
                status: "accepted".to_string(),
            };
            insert_idempotent_response(
                conn,
                &idempotency_request,
                &payload.project_id,
                &serde_json::to_value(&response)?,
            )?;
            Ok(response)
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

pub fn agent_discard_prose_stage_impl(
    db: &Database,
    payload: AgentProseStageIdPayload,
) -> anyhow::Result<Value> {
    let event_uid = uuid::Uuid::new_v4().to_string();
    let timestamp = chrono::Utc::now().timestamp_millis();
    let now = chrono::Utc::now().to_rfc3339();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<ProseStageResult> {
            let (scene_id, status): (String, String) = conn.query_row(
                "SELECT scene_id, status FROM prose_staging
                 WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![payload.staging_id, payload.project_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;

            if status != "proposed" {
                // NOTE: 部分文字列 "not in proposed status" に JS 側
                // (useAgentProseStaging の isRowNotProposedError) が依存。
                // 文言を変える場合は両方更新すること。
                anyhow::bail!("staging entry is not in proposed status");
            }

            conn.execute(
                "UPDATE prose_staging SET status = 'discarded', updated_at = ?1
                 WHERE id = ?2 AND project_id = ?3",
                rusqlite::params![now, payload.staging_id, payload.project_id],
            )?;

            let change_payload = json!({
                "stagingId": payload.staging_id,
                "sceneId": scene_id,
            });

            append_change_events_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                &[AppendChangeEvent {
                    event_uid: event_uid.clone(),
                    scene_id: Some(scene_id.clone()),
                    domain: "prose".to_string(),
                    op_type: "prose.discard".to_string(),
                    entity_type: Some("prose_staging".to_string()),
                    entity_id: Some(payload.staging_id.clone()),
                    payload: change_payload.to_string(),
                    timestamp,
                }],
            )?;

            Ok(ProseStageResult {
                staging_id: payload.staging_id.clone(),
                scene_id,
                status: "discarded".to_string(),
            })
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUndoJournalPayload {
    pub request_id: String,
    pub project_id: String,
    pub session_id: String,
    pub journal_id: String,
    /// "undo" | "redo"
    pub direction: String,
    pub authority_route: String,
    pub origin: String,
    pub caller: String,
    pub controls: Vec<String>,
}

fn validate_undo_journal_authority(payload: &AgentUndoJournalPayload) -> anyhow::Result<()> {
    anyhow::ensure!(
        payload.authority_route == "history-replay",
        "undo journal requires the history-replay authority route"
    );
    anyhow::ensure!(
        payload.direction == "undo" || payload.direction == "redo",
        "undo journal direction must be undo or redo"
    );
    anyhow::ensure!(
        payload.origin == payload.direction,
        "undo journal origin must match direction"
    );
    anyhow::ensure!(
        payload.caller == "undo-redo-command",
        "undo journal caller must be undo-redo-command"
    );
    for control in [
        "original-transaction",
        "journal-lineage",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
    ] {
        anyhow::ensure!(
            payload.controls.iter().any(|value| value == control),
            "undo journal authority is missing control '{control}'"
        );
    }
    Ok(())
}

fn legacy_journal_forward_origin(surface: &str) -> NarrativeChangeOrigin {
    match surface {
        "import" => NarrativeChangeOrigin::Import,
        "migration" | "legacy" => NarrativeChangeOrigin::Migration,
        "in-app-agent" | "mcp" | "narrative-extraction" => NarrativeChangeOrigin::AiApply,
        _ => NarrativeChangeOrigin::Human,
    }
}

/// Establish the missing C0 Feed root for a journal created before SCHEMA 21.
///
/// The canonical Change Event remains the audit authority: this only attaches
/// the typed freshness fact that the old writer could not have emitted. The
/// deterministic request identity makes concurrent/retried modernization
/// converge on the same root instead of creating a second history ledger.
fn ensure_legacy_journal_forward_transaction_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    session_id: &str,
    row: &grimodex_core::undo_journal::UndoJournalRow,
) -> anyhow::Result<String> {
    if let Some(transaction_id) = transaction_id_for_undo_journal(conn, project_id, &row.id)? {
        return Ok(transaction_id);
    }
    let request_id = format!("legacy-undo-root:{}", row.id);
    let mut events = if row.entity_kind == "chronicle_bulk" {
        crate::chronicle_bulk::narrative_feed_events_from_journal(
            row,
            NarrativeChangeCauseKind::Forward,
        )?
    } else {
        vec![event_from_undo_journal_row(
            row,
            NarrativeChangeCauseKind::Forward,
        )?]
    };
    // Pre-C1 journals did not carry a canonical Feed state (and many of them
    // omit the historical OCC version entirely).  Modernize the forward root
    // against the row that is actually present before replay.  This keeps the
    // first C1 event truthful and, importantly, gives the subsequent undo
    // event an exact before-state to chain from.
    if row.entity_kind != "chronicle_bulk" {
        for event in &mut events {
            let snapshot = if event.object_key.get("kind").and_then(Value::as_str)
                == Some("chronicle-event")
            {
                let event_id = event
                    .object_key
                    .get("eventId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow::anyhow!("legacy Chronicle object key has no eventId"))?;
                crate::agent_writes::collect_event_snapshot_optional(conn, project_id, event_id)?
            } else {
                crate::canonical_feed_snapshots::canonical_snapshot_for_object_key(
                    conn,
                    project_id,
                    &event.object_key,
                )
                .ok()
                .flatten()
            };
            let Some(snapshot) = snapshot else {
                continue;
            };
            event.after_version = snapshot.get("version").and_then(Value::as_i64).or_else(|| {
                snapshot
                    .get("eventData")
                    .and_then(|data| data.get("version"))
                    .and_then(Value::as_i64)
            });
            event.after_digest = Some(narrative_snapshot_digest(&snapshot)?);
            if event.mutation_kind == "delete" {
                // A deleted root is intentionally absent; only related
                // surviving event roots receive a live after state.
                event.after_version = None;
                event.after_digest = None;
            }
            if event.mutation_kind == "update" || event.mutation_kind == "delete" {
                let identity =
                    crate::canonical_feed_snapshots::object_key_identity(&event.object_key)?;
                if let Some((version, digest)) =
                    crate::narrative_extraction::change_feed::previous_event_after_state(
                        conn, project_id, &identity,
                    )?
                {
                    event.before_version = version;
                    event.before_digest = digest;
                }
            }
        }
    }
    if let Some(source_change_event_uid) = row.change_event_uid.as_deref() {
        let (source_domain, timestamp): (String, i64) = conn
            .query_row(
                "SELECT op_type, timestamp
                   FROM change_events
                  WHERE project_id = ?1 AND event_uid = ?2",
                rusqlite::params![project_id, source_change_event_uid],
                |event| Ok((event.get(0)?, event.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "legacy Undo journal '{}' canonical Change Event is not in project '{}'",
                    row.id,
                    project_id
                )
            })?;
        return Ok(append_narrative_change_transaction_in_tx(
            conn,
            &AppendNarrativeChangeTransactionInput {
                project_id: project_id.to_string(),
                request_id,
                source_domain,
                source_change_event_uid: source_change_event_uid.to_string(),
                cause_kind: NarrativeChangeCauseKind::Forward,
                origin: legacy_journal_forward_origin(&row.surface),
                original_transaction_id: None,
                commit_id: None,
                journal_id: None,
                undo_journal_id: Some(row.id.clone()),
                application_ids: vec![],
                occurred_at: change_occurred_at(timestamp)?,
                events,
            },
        )?
        .transaction_id);
    }

    // Some public-floor journals predate canonical event correlation itself.
    // Record an explicit migration/backfill event instead of pretending that
    // a historical audit event existed. This still keeps Change Event as the
    // sole audit authority and gives the replay a truthful root lineage.
    let timestamp = chrono::Utc::now().timestamp_millis();
    let canonical_event = AppendChangeEvent {
        event_uid: format!("legacy-undo-backfill:{}", row.id),
        scene_id: None,
        domain: "history".to_string(),
        op_type: "history.legacy-forward".to_string(),
        entity_type: Some(row.entity_kind.clone()),
        entity_id: Some(row.entity_id.clone()),
        payload: json!({
            "journalId": row.id,
            "opKind": row.op_kind,
            "surface": row.surface,
        })
        .to_string(),
        timestamp,
    };
    Ok(append_canonical_and_narrative_change_in_tx(
        conn,
        project_id,
        session_id,
        &canonical_event,
        &AppendNarrativeChangeTransactionInput {
            project_id: project_id.to_string(),
            request_id,
            source_domain: canonical_event.op_type.clone(),
            source_change_event_uid: canonical_event.event_uid.clone(),
            cause_kind: NarrativeChangeCauseKind::Forward,
            origin: NarrativeChangeOrigin::Migration,
            original_transaction_id: None,
            commit_id: None,
            journal_id: None,
            undo_journal_id: Some(row.id.clone()),
            application_ids: vec![],
            occurred_at: change_occurred_at(timestamp)?,
            events,
        },
    )?
    .narrative
    .transaction_id)
}

fn undo_journal_change_event(
    row: &grimodex_core::undo_journal::UndoJournalRow,
    direction: &str,
) -> anyhow::Result<(String, String, String, String)> {
    let (domain, entity_type, create_op, delete_op, update_op) = match row.entity_kind.as_str() {
        "codex_entry" => (
            "codex",
            "codex_entry",
            "entry.create",
            "entry.delete",
            "entry.update",
        ),
        "snippet" => (
            "snippet",
            "snippet",
            "snippet.create",
            "snippet.delete",
            "snippet.update",
        ),
        "foreshadow" => (
            "foreshadow",
            "foreshadow",
            "foreshadow.create",
            "foreshadow.delete",
            "foreshadow.update",
        ),
        "event" => (
            "event",
            "event",
            "event.create",
            "event.delete",
            "event.update",
        ),
        "chronicle_bulk" => (
            "event",
            "chronicle_bulk",
            "chronicle.bulk",
            "chronicle.bulk",
            "chronicle.bulk",
        ),
        other => anyhow::bail!("undo_journal_change_event: unsupported entity_kind '{other}'"),
    };
    let op_type = match (direction, row.op_kind.as_str()) {
        ("undo", "create") => delete_op.to_string(),
        ("redo", "create") => create_op.to_string(),
        // Tracked deletes (currently only `event`): undoing a delete re-creates,
        // redoing it deletes again.
        ("undo", "delete") => create_op.to_string(),
        ("redo", "delete") => delete_op.to_string(),
        ("undo" | "redo", "update") if row.entity_kind == "event" => {
            let raw = if direction == "undo" {
                row.before_json.as_deref()
            } else {
                row.after_json.as_deref()
            }
            .ok_or_else(|| anyhow::anyhow!("event update replay snapshot is missing"))?;
            let snap: Value = serde_json::from_str(raw)?;
            if snap.get("participants").is_some() && snap.get("eventData").is_none() {
                "event.participants".to_string()
            } else if is_scene_event_link_batch_snapshot(&snap) {
                let linked = snap["linked"]
                    .as_bool()
                    .ok_or_else(|| anyhow::anyhow!("scene link batch snapshot missing linked"))?;
                if linked {
                    "event.stamp".to_string()
                } else {
                    "event.unstamp".to_string()
                }
            } else if snap.get("sceneId").is_some() {
                if snap["linked"].as_bool().unwrap_or(false) {
                    "event.stamp".to_string()
                } else {
                    "event.unstamp".to_string()
                }
            } else if snap.get("causeEventId").is_some() {
                if snap["linked"].as_bool().unwrap_or(false) {
                    "event.relation_add".to_string()
                } else {
                    "event.relation_remove".to_string()
                }
            } else {
                update_op.to_string()
            }
        }
        ("undo", "update") | ("redo", "update") => update_op.to_string(),
        (dir, op) => anyhow::bail!("undo_journal_change_event: unsupported {dir}/{op}"),
    };
    Ok((
        domain.to_string(),
        entity_type.to_string(),
        op_type,
        row.entity_id.clone(),
    ))
}

fn event_replay_snapshot_raw<'a>(
    row: &'a grimodex_core::undo_journal::UndoJournalRow,
    direction: &str,
) -> Option<&'a str> {
    match (direction, row.op_kind.as_str()) {
        ("undo" | "redo", "create") => row.after_json.as_deref(),
        ("undo" | "redo", "delete") => row.before_json.as_deref(),
        ("undo", "update") => row.before_json.as_deref(),
        ("redo", "update") => row.after_json.as_deref(),
        _ => None,
    }
}

pub(crate) fn event_snapshot_related_ids(snap: &Value) -> Vec<String> {
    let mut related = std::collections::BTreeSet::new();
    for key in ["asCause", "asEffect"] {
        if let Some(relations) = snap["relations"][key].as_array() {
            for relation in relations {
                for field in ["causeEventId", "effectEventId"] {
                    if let Some(id) = relation[field].as_str() {
                        related.insert(id.to_string());
                    }
                }
            }
        }
    }
    related.into_iter().collect()
}

fn event_journal_feed_ids(
    row: &grimodex_core::undo_journal::UndoJournalRow,
) -> anyhow::Result<Vec<String>> {
    anyhow::ensure!(
        row.entity_kind == "event",
        "event Feed identity requires an event Undo Journal"
    );
    let raw = row
        .before_json
        .as_deref()
        .or(row.after_json.as_deref())
        .ok_or_else(|| anyhow::anyhow!("event Undo Journal has no snapshot"))?;
    let snapshot: Value = serde_json::from_str(raw)?;
    let mut ids = if let (Some(cause), Some(effect)) = (
        snapshot["causeEventId"].as_str(),
        snapshot["effectEventId"].as_str(),
    ) {
        vec![cause.to_string(), effect.to_string()]
    } else {
        vec![row.entity_id.clone()]
    };
    if row.op_kind == "delete" && snapshot.get("eventData").is_some() {
        ids.extend(event_snapshot_related_ids(&snapshot));
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}

fn collect_event_feed_states(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_ids: &[String],
) -> anyhow::Result<std::collections::BTreeMap<String, Option<Value>>> {
    event_ids
        .iter()
        .map(|event_id| {
            collect_event_snapshot_optional(conn, project_id, event_id)
                .map(|snapshot| (event_id.clone(), snapshot))
        })
        .collect()
}

fn event_journal_feed_contract(
    row: &grimodex_core::undo_journal::UndoJournalRow,
    event_id: &str,
) -> anyhow::Result<(&'static str, Vec<String>)> {
    let raw = row
        .before_json
        .as_deref()
        .or(row.after_json.as_deref())
        .ok_or_else(|| anyhow::anyhow!("event Undo Journal has no snapshot"))?;
    let snapshot: Value = serde_json::from_str(raw)?;
    if snapshot.get("causeEventId").is_some() && snapshot.get("effectEventId").is_some() {
        return Ok(("association", vec!["/relations".to_string()]));
    }
    if is_scene_event_link_batch_snapshot(&snapshot)
        || (snapshot.get("sceneId").is_some() && snapshot.get("linked").is_some())
    {
        return Ok(("association", vec!["/sceneIds".to_string()]));
    }
    if snapshot.get("participants").is_some() && snapshot.get("eventData").is_none() {
        return Ok(("association", vec!["/participants".to_string()]));
    }
    if event_id != row.entity_id {
        return Ok(("association", vec!["/relations".to_string()]));
    }
    Ok(("metadata", vec!["/".to_string()]))
}

fn event_replay_feed_events(
    row: &grimodex_core::undo_journal::UndoJournalRow,
    before: &std::collections::BTreeMap<String, Option<Value>>,
    after: &std::collections::BTreeMap<String, Option<Value>>,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    event_journal_feed_ids(row)?
        .into_iter()
        .map(|event_id| {
            let (change_kind, paths) = event_journal_feed_contract(row, &event_id)?;
            chronicle_event_transition_input(
                &event_id,
                before.get(&event_id).and_then(Option::as_ref),
                after.get(&event_id).and_then(Option::as_ref),
                change_kind,
                paths,
                true,
            )
        })
        .collect()
}

fn enrich_event_replay_change_payload(
    row: &grimodex_core::undo_journal::UndoJournalRow,
    direction: &str,
    payload: &mut Value,
) -> anyhow::Result<()> {
    if row.entity_kind == "chronicle_bulk" {
        return crate::chronicle_bulk::enrich_replay_change_payload(row, payload);
    }
    if row.entity_kind != "event" {
        return Ok(());
    }
    let Some(raw) = event_replay_snapshot_raw(row, direction) else {
        return Ok(());
    };
    let snap: Value = serde_json::from_str(raw)?;
    let Some(object) = payload.as_object_mut() else {
        return Ok(());
    };
    if let Some(id) = snap["eventId"].as_str() {
        object.insert("eventId".to_string(), Value::from(id));
    }
    if let Some(id) = snap["sceneId"].as_str() {
        object.insert("sceneId".to_string(), Value::from(id));
    }
    if is_scene_event_link_batch_snapshot(&snap) {
        if let Some(scene_ids) = snap["sceneIds"].as_array() {
            object.insert("sceneIds".to_string(), Value::Array(scene_ids.clone()));
        }
    }
    if let Some(id) = snap["causeEventId"].as_str() {
        object.insert("causeEventId".to_string(), Value::from(id));
    }
    if let Some(id) = snap["effectEventId"].as_str() {
        object.insert("effectEventId".to_string(), Value::from(id));
    }
    if matches!(row.op_kind.as_str(), "create" | "delete") {
        let related = event_snapshot_related_ids(&snap);
        if !related.is_empty() {
            object.insert("relatedEventIds".to_string(), json!(related));
        }
    }
    Ok(())
}

/// Replay a C1 Codex delete journal whose snapshot owns the full FK cascade.
///
/// Older journals stored the root snapshot directly. Returning `None` keeps
/// those rows on grimodex-core's legacy-compatible replay path.
fn replay_codex_delete_cascade_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    row: &grimodex_core::undo_journal::UndoJournalRow,
    direction: &str,
) -> anyhow::Result<Option<Vec<NarrativeChangeEventInput>>> {
    let raw = row
        .before_json
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("Codex delete journal is missing before_json"))?;
    let journal_snapshot: Value = serde_json::from_str(raw)?;
    let Some(entry) = journal_snapshot.get("entry") else {
        return Ok(None);
    };
    anyhow::ensure!(
        entry.get("id").and_then(Value::as_str) == Some(row.entity_id.as_str())
            && entry.get("projectId").and_then(Value::as_str) == Some(project_id),
        "Codex delete journal snapshot escaped its project"
    );
    let cascade: CodexDeleteCascadeSnapshot = serde_json::from_value(
        journal_snapshot
            .get("cascade")
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Codex delete journal snapshot has no cascade"))?,
    )?;

    let events = match direction {
        "undo" => {
            // Child rows survive the root delete with parent_id cleared. Keep
            // their current pre-restore state for truthful update digests.
            let child_before = cascade
                .children
                .iter()
                .map(|child| {
                    let child_id = child
                        .get("id")
                        .and_then(Value::as_str)
                        .ok_or_else(|| anyhow::anyhow!("Codex child restore snapshot has no id"))?;
                    collect_codex_entry_snapshot(conn, child_id)
                })
                .collect::<anyhow::Result<Vec<_>>>()?;
            let replay_version = row
                .base_version
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("Codex delete restore version overflow"))?;
            let scope_events = restore_deleted_codex_entry_from_snapshot(
                conn,
                project_id,
                &row.entity_id,
                &journal_snapshot,
                replay_version,
            )?;
            grimodex_core::undo_journal::advance_codex_journal_state_token(
                conn,
                project_id,
                &row.entity_id,
                row.base_version,
                replay_version,
            )?;
            let root_after = collect_codex_entry_snapshot(conn, &row.entity_id)?;
            let mut events = codex_delete_cascade_restore_feed_events(
                conn,
                project_id,
                &row.entity_id,
                &root_after,
                &cascade,
                &child_before,
            )?;
            events.extend(scope_events);
            events
        }
        "redo" => {
            let root_before = collect_codex_entry_snapshot(conn, &row.entity_id)?;
            anyhow::ensure!(
                root_before.get("projectId").and_then(Value::as_str) == Some(project_id),
                "codex entry '{}' version conflict during journal restore",
                row.entity_id
            );
            let cascade_before =
                collect_codex_delete_cascade_snapshot(conn, project_id, &row.entity_id)?;
            let pov_scope_events = delete_codex_entry_cascade(
                conn,
                project_id,
                &row.entity_id,
                Some(row.result_version),
                Some((row, direction, &cascade_before)),
            )?;
            let mut events = vec![deleted_cascade_event(
                json!({ "kind": "codex-entry", "entryId": row.entity_id }),
                &root_before,
                "metadata",
                vec!["/".to_string()],
            )?];
            events.extend(codex_delete_cascade_feed_events(conn, &cascade_before)?);
            events.extend(pov_scope_events);
            events
        }
        other => anyhow::bail!("invalid undo direction: {other}"),
    };
    Ok(Some(events))
}

fn replay_foreshadow_delete_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    row: &grimodex_core::undo_journal::UndoJournalRow,
    direction: &str,
) -> anyhow::Result<()> {
    let raw = row
        .before_json
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("foreshadow delete journal is missing before_json"))?;
    let snapshot: Value = serde_json::from_str(raw)?;
    match direction {
        "undo" => {
            let now = chrono::Utc::now().to_rfc3339();
            let replay_version = crate::narrative_extraction::reapply_created_snapshot(
                conn,
                project_id,
                &row.entity_id,
                &snapshot,
                row.base_version,
                &now,
            )?;
            grimodex_core::undo_journal::advance_foreshadow_journal_state_token(
                conn,
                project_id,
                &row.entity_id,
                row.base_version,
                replay_version,
            )?;
        }
        "redo" => crate::narrative_extraction::delete_snapshot_at_version(
            conn,
            project_id,
            &row.entity_id,
            &snapshot,
            row.result_version,
        )?,
        other => anyhow::bail!("invalid undo direction: {other}"),
    }
    Ok(())
}

fn undo_journal_body_snapshot_target(
    row: &grimodex_core::undo_journal::UndoJournalRow,
) -> anyhow::Result<Option<crate::timelapse::TimelapseBodySnapshotTarget>> {
    if row.op_kind != "update" {
        return Ok(None);
    }
    let target = match row.entity_kind.as_str() {
        "codex_entry" => {
            crate::timelapse::TimelapseBodySnapshotTarget::codex(row.entity_id.clone())
        }
        "snippet" => crate::timelapse::TimelapseBodySnapshotTarget::snippet(row.entity_id.clone()),
        _ => return Ok(None),
    };
    let before: Value = serde_json::from_str(
        row.before_json
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("body update journal is missing before_json"))?,
    )?;
    let after: Value = serde_json::from_str(
        row.after_json
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("body update journal is missing after_json"))?,
    )?;
    if before.get("content") == after.get("content") {
        return Ok(None);
    }
    Ok(Some(target))
}

/// The state a Codex undo-journal replay (grimodex-core `revert`/`apply`) leaves
/// the entry in, derived from the journal row without running the replay.
enum CodexJournalTarget {
    Removed,
    /// The entry exists afterwards; `None` when the snapshot carries no type
    /// (the core restorer then keeps the current type).
    Present(Option<String>),
}

fn codex_journal_target(
    row: &grimodex_core::undo_journal::UndoJournalRow,
    direction: &str,
) -> anyhow::Result<CodexJournalTarget> {
    let snapshot_type = |raw: Option<&str>| -> anyhow::Result<Option<String>> {
        let raw = raw.ok_or_else(|| anyhow::anyhow!("codex journal is missing its snapshot"))?;
        let snapshot: Value = serde_json::from_str(raw)?;
        Ok(snapshot
            .get("type")
            .or_else(|| snapshot.get("entry").and_then(|entry| entry.get("type")))
            .and_then(Value::as_str)
            .map(str::to_string))
    };
    Ok(match (row.op_kind.as_str(), direction) {
        ("create", "undo") | ("delete", "redo") => CodexJournalTarget::Removed,
        ("create", "redo") => {
            CodexJournalTarget::Present(snapshot_type(row.after_json.as_deref())?)
        }
        ("update", "undo") | ("delete", "undo") => {
            CodexJournalTarget::Present(snapshot_type(row.before_json.as_deref())?)
        }
        ("update", "redo") => {
            CodexJournalTarget::Present(snapshot_type(row.after_json.as_deref())?)
        }
        _ => CodexJournalTarget::Present(None),
    })
}

fn codex_entry_type_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    entry_id: &str,
) -> anyhow::Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT type FROM codex_entries WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![entry_id, project_id],
            |row| row.get(0),
        )
        .optional()?)
}

/// Replay one undo-journal row through grimodex-core and keep the Scene Scope
/// authority consistent (X1-2, method J1). grimodex-core does not know the
/// Scope tables, so the checks sit around the core call in the same
/// transaction:
/// - a Codex entry that is a character may not be removed or changed to
///   another type while a Scene binding names it as holder or audience
///   (`NEX_SCENE_SCOPE_CHARACTER_REFERENCED`), checked before the replay from
///   the journal and again from the real before/after state;
/// - an entry that becomes a character (re-insert, or a type written back)
///   invalidates every binding that names it (A1) and appends the events;
/// - removing an entry that is some Scene's POV is never refused, but those
///   Scenes' Scope generation advances (the FK clears the POV).
///
/// History deletes also check for added content before the core delete.
///
/// Returns the Scope and reference cascade feed events for the caller to append.
fn replay_undo_journal_via_core_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    journal_id: &str,
    row: &grimodex_core::undo_journal::UndoJournalRow,
    direction: &str,
) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
    let guarded = row.entity_kind == "codex_entry";
    let before = if guarded {
        let before_type = codex_entry_type_in_tx(conn, project_id, &row.entity_id)?;
        if before_type.as_deref() == Some("character") {
            match codex_journal_target(row, direction)? {
                CodexJournalTarget::Removed => {
                    crate::narrative_extraction::ensure_character_reference_mutation_allowed_in_tx(
                        conn,
                        project_id,
                        &row.entity_id,
                        "delete",
                    )?
                }
                CodexJournalTarget::Present(Some(next)) if next != "character" => {
                    crate::narrative_extraction::ensure_character_reference_mutation_allowed_in_tx(
                        conn,
                        project_id,
                        &row.entity_id,
                        "change the type of",
                    )?
                }
                CodexJournalTarget::Present(_) => {}
            }
        }
        let pov_scene_ids = if before_type.is_some() {
            crate::narrative_extraction::scene_ids_with_pov_character_in_tx(
                conn,
                project_id,
                &row.entity_id,
            )?
        } else {
            std::collections::BTreeSet::new()
        };
        Some((before_type, pov_scene_ids))
    } else {
        None
    };
    if guarded {
        ensure_codex_history_content_preserved_in_tx(
            conn,
            row,
            direction,
            row.result_version,
            None,
        )?;
    }
    let references = (guarded && row.op_kind == "create" && direction == "undo")
        .then(|| crate::reference_cascade_feed::collect_for_codex(conn, project_id, &row.entity_id))
        .transpose()?;
    if guarded && row.op_kind == "create" && direction == "undo" {
        // 項目を消す前に、まだ付いている初期タグを控える。
        replay_codex_tag_delta_in_tx(conn, row, false)?;
    }
    match direction {
        "undo" => {
            grimodex_core::undo_journal::revert_undo_journal_in_tx(conn, project_id, journal_id)?
        }
        "redo" => {
            grimodex_core::undo_journal::apply_undo_journal_in_tx(conn, project_id, journal_id)?
        }
        other => anyhow::bail!("invalid undo direction: {other}"),
    }
    let Some((before_type, pov_scene_ids)) = before else {
        return Ok(Vec::new());
    };
    let after_type = codex_entry_type_in_tx(conn, project_id, &row.entity_id)?;
    // タグを変えていない履歴では控えに触らない（関連表の無い控えだけのタグを消さない）。
    if after_type.is_some()
        && matches!(row.op_kind.as_str(), "create" | "update")
        && replay_codex_tag_delta_in_tx(conn, row, direction == "redo")?
    {
        replace_codex_tags_in_tx(conn, project_id, &row.entity_id, None)?;
    }
    let was_character = before_type.as_deref() == Some("character");
    let is_character = after_type.as_deref() == Some("character");
    if was_character && !is_character {
        crate::narrative_extraction::ensure_character_reference_mutation_allowed_in_tx(
            conn,
            project_id,
            &row.entity_id,
            if after_type.is_none() {
                "delete"
            } else {
                "change the type of"
            },
        )?;
    }
    let now = chrono::Utc::now().to_rfc3339();
    let mut events = Vec::new();
    if is_character && !was_character {
        events.extend(
            crate::narrative_extraction::invalidate_character_references_with_events_in_tx(
                conn,
                project_id,
                &row.entity_id,
                &now,
            )?,
        );
    }
    if after_type.is_none() && !pov_scene_ids.is_empty() {
        events.extend(
            crate::narrative_extraction::refresh_scene_scope_source_tokens_in_tx(
                conn,
                project_id,
                &pov_scene_ids,
                &now,
            )?,
        );
    }
    if let Some(references) = references {
        events.extend(references.update_events(conn, project_id)?);
    }
    Ok(events)
}

pub fn agent_undo_journal_impl(
    db: &Database,
    payload: AgentUndoJournalPayload,
) -> anyhow::Result<Value> {
    validate_undo_journal_authority(&payload)?;
    anyhow::ensure!(
        !payload.request_id.trim().is_empty(),
        "undo journal requestId must not be empty"
    );
    let request_hash = idempotency_hash(
        "agent_apply_undo_journal",
        &json!({
            "projectId": payload.project_id,
            "journalId": payload.journal_id,
            "direction": payload.direction,
        }),
    )?;
    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<Value> {
            let request = IdempotencyRequest {
                domain: "agent_apply_undo_journal",
                request_id: Some(&payload.request_id),
                payload_hash: &request_hash,
                conflict_marker: "UNDO_JOURNAL_IDEMPOTENCY_CONFLICT",
            };
            if let Some(existing) = load_idempotent_response(conn, &request)? {
                return Ok(existing);
            }
            let row = grimodex_core::undo_journal::load_undo_journal(
                conn,
                &payload.project_id,
                &payload.journal_id,
            )?;
            // Resolve or modernize the root before changing domain state. A
            // missing/foreign canonical event therefore fails closed without
            // applying an untracked Undo/Redo.
            let original_transaction_id = ensure_legacy_journal_forward_transaction_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                &row,
            )?;
            let event_feed_ids = (row.entity_kind == "event")
                .then(|| event_journal_feed_ids(&row))
                .transpose()?;
            let event_feed_before = event_feed_ids
                .as_deref()
                .map(|event_ids| collect_event_feed_states(conn, &payload.project_id, event_ids))
                .transpose()?;
            let canonical_replay_before = match row.entity_kind.as_str() {
                "codex_entry" if row.op_kind != "delete" => {
                    crate::canonical_feed_snapshots::canonical_codex_entry_snapshot(
                        conn,
                        &payload.project_id,
                        &row.entity_id,
                    )
                    .ok()
                }
                "snippet" => crate::canonical_feed_snapshots::canonical_snippet_snapshot(
                    conn,
                    &payload.project_id,
                    &row.entity_id,
                )
                .ok(),
                _ => None,
            };
            let mut replay_narrative_events = None;
            let mut journal_scope_events: Vec<NarrativeChangeEventInput> = Vec::new();
            // Chronicle events carry a composite snapshot (eventData +
            // participants + sceneLinks + relations) that the single-table
            // grimodex-core restorers don't understand, so they're handled by
            // the local event restorers; everything else delegates to core.
            if row.entity_kind == "codex_entry" && row.op_kind == "delete" {
                replay_narrative_events = replay_codex_delete_cascade_in_tx(
                    conn,
                    &payload.project_id,
                    &row,
                    &payload.direction,
                )?;
                if replay_narrative_events.is_none() {
                    journal_scope_events = replay_undo_journal_via_core_in_tx(
                        conn,
                        &payload.project_id,
                        &payload.journal_id,
                        &row,
                        &payload.direction,
                    )?;
                }
            } else if row.entity_kind == "foreshadow" && row.op_kind == "delete" {
                replay_foreshadow_delete_in_tx(
                    conn,
                    &payload.project_id,
                    &row,
                    &payload.direction,
                )?;
            } else if row.entity_kind == "event" {
                // Relations added after the journal was written are not in it.
                let partners = crate::reference_cascade_feed::collect_for_event_partners(
                    conn,
                    &payload.project_id,
                    &row.entity_id,
                    event_feed_ids.as_deref().unwrap_or_default(),
                )?;
                match payload.direction.as_str() {
                    "undo" => revert_event_undo_in_tx(conn, &payload.project_id, &row)?,
                    "redo" => apply_event_redo_in_tx(conn, &payload.project_id, &row)?,
                    other => anyhow::bail!("invalid undo direction: {other}"),
                }
                let event_ids = event_feed_ids
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("event Feed identities disappeared"))?;
                let before = event_feed_before
                    .as_ref()
                    .ok_or_else(|| anyhow::anyhow!("event Feed before states disappeared"))?;
                let after = collect_event_feed_states(conn, &payload.project_id, event_ids)?;
                let mut events = event_replay_feed_events(&row, before, &after)?;
                events.extend(partners.update_events(conn, &payload.project_id)?);
                replay_narrative_events = Some(events);
            } else if row.entity_kind == "chronicle_bulk" {
                replay_narrative_events = Some(crate::chronicle_bulk::replay_chronicle_bulk_in_tx(
                    conn,
                    &payload.project_id,
                    &row,
                    &payload.direction,
                )?);
            } else {
                journal_scope_events = replay_undo_journal_via_core_in_tx(
                    conn,
                    &payload.project_id,
                    &payload.journal_id,
                    &row,
                    &payload.direction,
                )?;
            }
            let (domain, entity_type, op_type, entity_id) =
                undo_journal_change_event(&row, &payload.direction)?;
            let event_uid = uuid::Uuid::new_v4().to_string();
            let timestamp = chrono::Utc::now().timestamp_millis();
            let mut change_payload = json!({
                "direction": payload.direction,
                "opKind": row.op_kind,
                "journalId": payload.journal_id,
            });
            enrich_event_replay_change_payload(&row, &payload.direction, &mut change_payload)?;
            let canonical_event = AppendChangeEvent {
                event_uid,
                scene_id: None,
                domain,
                op_type,
                entity_type: Some(entity_type),
                entity_id: Some(entity_id),
                payload: change_payload.to_string(),
                timestamp,
            };
            // Replay can allocate a fresh OCC generation and rewrite the
            // journal chain's state tokens. Reload after the domain mutation
            // so the Feed reports committed versions rather than stale tokens.
            let feed_row = grimodex_core::undo_journal::load_undo_journal(
                conn,
                &payload.project_id,
                &payload.journal_id,
            )?;
            let (cause_kind, origin) = match payload.direction.as_str() {
                "undo" => (NarrativeChangeCauseKind::Undo, NarrativeChangeOrigin::Undo),
                "redo" => (NarrativeChangeCauseKind::Redo, NarrativeChangeOrigin::Redo),
                other => anyhow::bail!("invalid undo direction: {other}"),
            };
            let mut narrative_events = if let Some(events) = replay_narrative_events {
                events
            } else if matches!(feed_row.entity_kind.as_str(), "codex_entry" | "snippet") {
                let canonical_after = match feed_row.entity_kind.as_str() {
                    "codex_entry" => {
                        crate::canonical_feed_snapshots::canonical_codex_entry_snapshot(
                            conn,
                            &payload.project_id,
                            &feed_row.entity_id,
                        )
                        .ok()
                    }
                    "snippet" => crate::canonical_feed_snapshots::canonical_snippet_snapshot(
                        conn,
                        &payload.project_id,
                        &feed_row.entity_id,
                    )
                    .ok(),
                    _ => unreachable!(),
                };
                let before_version = canonical_replay_before
                    .as_ref()
                    .and_then(snapshot_version);
                let after_version = canonical_after.as_ref().and_then(snapshot_version);
                vec![NarrativeChangeEventInput {
                    object_key: if feed_row.entity_kind == "codex_entry" {
                        json!({ "kind": "codex-entry", "entryId": feed_row.entity_id })
                    } else {
                        json!({ "kind": "component", "componentId": format!("snippet:{}", feed_row.entity_id) })
                    },
                    change_kind: "metadata".to_string(),
                    mutation_kind: match (
                        canonical_replay_before.is_some(),
                        canonical_after.is_some(),
                    ) {
                        (true, true) => "update",
                        (true, false) => "delete",
                        (false, true) => "restore",
                        (false, false) => anyhow::bail!("Undo replay has no before or after state"),
                    }
                    .to_string(),
                    before_version,
                    before_digest: canonical_replay_before
                        .as_ref()
                        .map(narrative_snapshot_digest)
                        .transpose()?,
                    after_version,
                    after_digest: canonical_after
                        .as_ref()
                        .map(narrative_snapshot_digest)
                        .transpose()?,
                    changed_paths: vec!["/".to_string()],
                    text_impact: None,
                    structural_impact: Some(json!({ "changedPaths": ["/"] })),
                }]
            } else if feed_row.entity_kind == "chronicle_bulk" {
                crate::chronicle_bulk::narrative_feed_events_from_journal(&feed_row, cause_kind)?
            } else {
                vec![event_from_undo_journal_row(&feed_row, cause_kind)?]
            };
            narrative_events.extend(journal_scope_events);
            normalize_foreshadow_feed_events_in_tx(
                conn,
                &payload.project_id,
                &mut narrative_events,
            )?;
            let append = append_canonical_and_narrative_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                &canonical_event,
                &AppendNarrativeChangeTransactionInput {
                    project_id: payload.project_id.clone(),
                    request_id: payload.request_id.clone(),
                    source_domain: canonical_event.op_type.clone(),
                    source_change_event_uid: canonical_event.event_uid.clone(),
                    cause_kind,
                    origin,
                    original_transaction_id: Some(original_transaction_id),
                    commit_id: None,
                    journal_id: None,
                    undo_journal_id: Some(payload.journal_id.clone()),
                    application_ids: vec![],
                    occurred_at: change_occurred_at(canonical_event.timestamp)?,
                    events: narrative_events,
                },
            )?;
            if let Some(target) = undo_journal_body_snapshot_target(&feed_row)? {
                crate::timelapse::append_timelapse_body_snapshots_in_tx(
                    conn,
                    &payload.project_id,
                    append.canonical.tail_sequence,
                    timestamp,
                    &[target],
                )?;
            }
            let response = json!({
                "ok": true,
                "changeEventUid": canonical_event.event_uid,
                "maintenanceTransactionId": append.narrative.transaction_id,
                "undoJournalId": payload.journal_id,
            });
            insert_idempotent_response(conn, &request, &payload.project_id, &response)?;
            Ok(response)
        })();
        match result {
            Ok(response) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(response)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

// ---------------------------------------------------------------------------
// Foreshadow writes — thin adapters over grimodex-core's tracked writers
// (the same path the MCP foreshadow tools use, surface differs).
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentForeshadowCreatePayload {
    pub request_id: String,
    #[serde(default)]
    pub foreshadow_id: Option<String>,
    pub project_id: String,
    pub session_id: String,
    pub title: String,
    pub intent: Option<String>,
    pub notes: Option<String>,
    pub load_bearing: Option<String>,
    #[serde(default)]
    pub secret: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentForeshadowUpdatePayload {
    pub request_id: String,
    pub project_id: String,
    pub session_id: String,
    pub foreshadow_id: String,
    pub base_version: i64,
    pub title: Option<String>,
    pub intent: Option<String>,
    pub notes: Option<String>,
    pub load_bearing: Option<String>,
    pub payoff_confirmed: Option<bool>,
    pub abandoned: Option<bool>,
    pub secret: Option<bool>,
}

pub fn agent_write_result_json(res: grimodex_core::writes::WriteResult) -> anyhow::Result<Value> {
    Ok(serde_json::to_value(AgentWriteResult {
        entity_id: res.entity_id,
        version: res.version,
        change_event_uid: res.change_event_uid,
        undo_journal_id: res.undo_journal_id,
    })?)
}

fn db_change_event_from_core(
    event: &grimodex_core::change_events::AppendChangeEvent,
) -> AppendChangeEvent {
    AppendChangeEvent {
        event_uid: event.event_uid.clone(),
        scene_id: event.scene_id.clone(),
        domain: event.domain.clone(),
        op_type: event.op_type.clone(),
        entity_type: event.entity_type.clone(),
        entity_id: event.entity_id.clone(),
        payload: event.payload.clone(),
        timestamp: event.timestamp,
    }
}

pub fn agent_foreshadow_create_impl(
    db: &Database,
    payload: AgentForeshadowCreatePayload,
) -> anyhow::Result<Value> {
    agent_foreshadow_create_with_context_impl(db, payload, "in-app-agent", None)
}

pub fn renderer_agent_foreshadow_create_impl(
    db: &Database,
    payload: AgentForeshadowCreatePayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !payload.project_id.trim().is_empty(),
        "projectId is required"
    );
    anyhow::ensure!(
        !payload.session_id.trim().is_empty(),
        "sessionId is required"
    );
    anyhow::ensure!(
        payload.request_id == context.request_id,
        "agent foreshadow requestId does not match canonical authority context"
    );
    validate_renderer_authority_context_for_routes(&context, &["interactive-agent-command"])?;
    agent_foreshadow_create_with_context_impl(db, payload, "in-app-agent", Some(context))
}

pub fn agent_foreshadow_create_with_surface_impl(
    db: &Database,
    payload: AgentForeshadowCreatePayload,
    surface: &str,
) -> anyhow::Result<Value> {
    agent_foreshadow_create_with_context_impl(db, payload, surface, None)
}

fn agent_foreshadow_create_with_context_impl(
    db: &Database,
    payload: AgentForeshadowCreatePayload,
    surface: &str,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    if !matches!(surface, "manual" | "import") && payload.secret {
        anyhow::bail!("secret is no longer supported: foreshadows cannot be hidden from the AI");
    }
    anyhow::ensure!(
        !payload.request_id.trim().is_empty(),
        "requestId must not be empty"
    );
    let request_hash = foreshadow_create_request_hash(&payload)?;
    let foreshadow_id = payload
        .foreshadow_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    db.with_conn(|conn| {
        let res = grimodex_core::writes::foreshadow::tracked_foreshadow_create_with_in_tx_hook(
            conn,
            grimodex_core::writes::foreshadow::TrackedForeshadowCreateInput {
                project_id: &payload.project_id,
                session_id: &payload.session_id,
                surface,
                foreshadow_id: &foreshadow_id,
                title: &payload.title,
                intent: payload.intent.as_deref(),
                notes: payload.notes.as_deref(),
                load_bearing: payload.load_bearing.as_deref(),
                secret: payload.secret,
                request_id: Some(&payload.request_id),
                request_hash: Some(&request_hash),
                event_uid: renderer_context
                    .as_ref()
                    .map(|context| context.event_uid.as_str()),
            },
            |conn, event, undo_journal_id| {
                let canonical_event = db_change_event_from_core(event);
                append_agent_forward_change_in_tx(
                    conn,
                    &payload.project_id,
                    &payload.session_id,
                    Some(surface),
                    Some(&payload.request_id),
                    undo_journal_id,
                    &canonical_event,
                    None,
                    renderer_context.as_ref(),
                )
                .map(|_| ())
            },
        )
        .map_err(|error| anyhow::anyhow!("agent_foreshadow_create: {error:#}"))?;
        agent_write_result_json(res)
    })
}

pub fn agent_foreshadow_update_impl(
    db: &Database,
    payload: AgentForeshadowUpdatePayload,
) -> anyhow::Result<Value> {
    let request_id = payload.request_id.clone();
    agent_foreshadow_update_with_context_impl(db, payload, &request_id, "in-app-agent", None)
}

pub fn renderer_agent_foreshadow_update_impl(
    db: &Database,
    payload: AgentForeshadowUpdatePayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !payload.project_id.trim().is_empty(),
        "projectId is required"
    );
    anyhow::ensure!(
        !payload.session_id.trim().is_empty(),
        "sessionId is required"
    );
    anyhow::ensure!(
        payload.request_id == context.request_id,
        "agent foreshadow update requestId does not match canonical authority context"
    );
    validate_renderer_authority_context_for_routes(&context, &["interactive-agent-command"])?;
    let request_id = context.request_id.clone();
    agent_foreshadow_update_with_context_impl(
        db,
        payload,
        &request_id,
        "in-app-agent",
        Some(context),
    )
}

pub fn agent_foreshadow_update_with_request_impl(
    db: &Database,
    payload: AgentForeshadowUpdatePayload,
    request_id: &str,
    surface: &str,
) -> anyhow::Result<Value> {
    agent_foreshadow_update_with_context_impl(db, payload, request_id, surface, None)
}

fn agent_foreshadow_update_with_context_impl(
    db: &Database,
    payload: AgentForeshadowUpdatePayload,
    request_id: &str,
    surface: &str,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    if !matches!(surface, "manual" | "import") && payload.secret.is_some() {
        anyhow::bail!("secret is no longer supported: foreshadows cannot be hidden from the AI");
    }
    anyhow::ensure!(!request_id.trim().is_empty(), "requestId must not be empty");
    anyhow::ensure!(
        payload.request_id == request_id,
        "agent foreshadow update requestId does not match the writer request"
    );
    let mut normalized = payload.clone();
    normalized.request_id.clear();
    normalized.session_id.clear();
    let request_hash = idempotency_hash("agent_foreshadow_update", &normalized)?;
    let authority_paths = [
        payload.title.as_ref().map(|_| "/title"),
        payload.intent.as_ref().map(|_| "/intent"),
        payload.notes.as_ref().map(|_| "/notes"),
        payload.load_bearing.as_ref().map(|_| "/loadBearing"),
        payload.payoff_confirmed.map(|_| "/payoffConfirmed"),
        payload.abandoned.map(|_| "/abandoned"),
        payload.secret.map(|_| "/secret"),
    ]
    .into_iter()
    .flatten()
    .map(str::to_string)
    .collect::<Vec<_>>();
    let authority_updated_at = chrono::Utc::now().to_rfc3339();
    db.with_conn(|conn| {
        let before_change = |conn: &rusqlite::Connection| {
            preflight_agent_field_authority(
                conn,
                &payload.project_id,
                "foreshadow",
                &payload.foreshadow_id,
                &authority_paths,
                &authority_updated_at,
                Some(surface),
                renderer_context.as_ref(),
            )
        };
        let append = |conn: &rusqlite::Connection,
                      event: &grimodex_core::change_events::AppendChangeEvent,
                      undo_journal_id: &str| {
            let canonical_event = db_change_event_from_core(event);
            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                Some(surface),
                Some(request_id),
                undo_journal_id,
                &canonical_event,
                None,
                renderer_context.as_ref(),
            )
            .map(|_| ())
        };
        let result =
            grimodex_core::writes::foreshadow::tracked_foreshadow_update_at_version_with_request_in_tx_hooks(
                conn,
                grimodex_core::writes::foreshadow::TrackedForeshadowUpdateInput {
                    project_id: &payload.project_id,
                    session_id: &payload.session_id,
                    surface,
                    foreshadow_id: &payload.foreshadow_id,
                    patch: grimodex_core::writes::foreshadow::ForeshadowPatch {
                        title: payload.title.as_deref(),
                        intent: payload.intent.as_deref(),
                        notes: payload.notes.as_deref(),
                        load_bearing: payload.load_bearing.as_deref(),
                        payoff_confirmed: payload.payoff_confirmed,
                        abandoned: payload.abandoned,
                        secret: payload.secret,
                    },
                    event_uid: renderer_context
                        .as_ref()
                        .map(|context| context.event_uid.as_str()),
                },
                payload.base_version,
                request_id,
                &request_hash,
                before_change,
                append,
            )
            .map_err(|error| anyhow::anyhow!("agent_foreshadow_update: {error:#}"))?;
        result
            .ok_or_else(|| anyhow::anyhow!("foreshadow not found in project"))
            .and_then(agent_write_result_json)
    })
}

// ---------------------------------------------------------------------------
// Chronicle (作中年表) writes — events + participants + scene links + relations.
// Mirrors the codex create/update/delete transaction shape. `events.version`
// is the aggregate OCC token for event fields + participants. Scene links and
// causal relations remain independent association writes.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventCreatePayload {
    /// Stable identity of the logical request, independent of `event_id`.
    pub request_id: String,
    /// Domain-owned idempotency key for create retries.
    #[serde(default)]
    pub event_id: Option<String>,
    pub project_id: String,
    pub session_id: String,
    /// 書き込み元の表面: "in-app-agent"(AI) / "mcp" / "manual"(UI手動編集)。
    /// 省略時(既存JS経路)は in-app-agent 互換。undo_journal の provenance に使う。
    pub surface: Option<String>,
    pub title: Option<String>,
    pub note: Option<String>,
    /// 出来事の詳細（リッチテキスト = ProseMirror JSON 文字列）。
    pub detail: Option<String>,
    pub ordinal: Option<String>,
    pub primary_codex_id: Option<String>,
    /// 未割当の整理用サブレーン id。
    pub lane_group: Option<String>,
    pub location_codex_id: Option<String>,
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub start_minute: Option<i64>,
    pub end_minute: Option<i64>,
    pub start_granularity: Option<String>,
    pub end_granularity: Option<String>,
    pub precision: Option<String>,
    pub kind: Option<String>,
    /// Stored event flag; it does not gate MCP reads or MCP/Native write-by-id access.
    pub secret: Option<bool>,
    /// Reading-order disclosure anchor (explicit override).
    pub reveal_scene_id: Option<String>,
    pub participant_codex_ids: Option<Vec<String>>,
    pub scene_ids: Option<Vec<String>>,
}

/// Patch-style update. Each field is set-if-present (a missing field is left
/// untouched). Clearing a nullable column to NULL is not expressible here —
/// matches the codex update contract.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventUpdatePayload {
    pub project_id: String,
    pub session_id: String,
    /// 書き込み元の表面。省略時は in-app-agent 互換（[`AgentEventCreatePayload`] 参照）。
    pub surface: Option<String>,
    pub event_id: String,
    /// Version observed when the caller loaded this Event aggregate.
    pub base_version: i64,
    pub title: Option<String>,
    pub note: Option<String>,
    /// 出来事の詳細（リッチテキスト = ProseMirror JSON 文字列）。set-if-present。
    pub detail: Option<String>,
    pub ordinal: Option<String>,
    pub primary_codex_id: Option<String>,
    /// 未割当の整理用サブレーン id（空文字は NULL=既定の未割当レーンへ）。
    pub lane_group: Option<String>,
    pub location_codex_id: Option<String>,
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub start_minute: Option<i64>,
    pub end_minute: Option<i64>,
    pub start_granularity: Option<String>,
    pub end_granularity: Option<String>,
    pub precision: Option<String>,
    pub kind: Option<String>,
    /// Stored event flag; it does not gate MCP reads or MCP/Native write-by-id access.
    pub secret: Option<bool>,
    /// 読む順の開示アンカー（set-if-present・空文字は NULL=自動導出へ戻す）。
    pub reveal_scene_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_event_update_approval"
    )]
    pub human_approval: Option<AgentEventUpdateApproval>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentEventUpdateApproval {
    pub approval_id: String,
    pub operation: String,
    pub project_id: String,
    pub event_id: String,
    pub approved_paths: Vec<AgentEventWriteProbeField>,
    pub event_version: i64,
    pub event_fingerprint: String,
    pub tool_call_id: String,
    /// Approval time from the main process, in Unix milliseconds.
    pub approved_at: i64,
}

fn deserialize_event_update_approval<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<AgentEventUpdateApproval>, D::Error> {
    AgentEventUpdateApproval::deserialize(deserializer).map(Some)
}

pub enum EventWriteExemption<'a> {
    #[non_exhaustive]
    Approved(&'a AgentEventUpdateApproval),
    McpNoApproval {
        project_id: String,
    },
}

impl EventWriteExemption<'_> {
    fn matches_mcp_project(&self, project_id: &str) -> bool {
        matches!(self, Self::McpNoApproval { project_id: pinned } if pinned == project_id)
    }
}

struct EventFieldOverride<'a> {
    exemption: &'a EventWriteExemption<'a>,
    mcp_paths: &'a [String],
}

impl EventFieldOverride<'_> {
    fn covers(&self, project_id: &str, entity_type: &str, entity_id: &str, path: &str) -> bool {
        entity_type == "event"
            && match self.exemption {
                EventWriteExemption::Approved(approved) => {
                    approved.operation == "event.update"
                        && approved.project_id == project_id
                        && approved.event_id == entity_id
                        && approved
                            .approved_paths
                            .iter()
                            .any(|field| field.path == path)
                }
                exemption => {
                    exemption.matches_mcp_project(project_id)
                        && self.mcp_paths.iter().any(|field| field == path)
                }
            }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventIdPayload {
    pub project_id: String,
    pub session_id: String,
    /// 書き込み元の表面。省略時は in-app-agent 互換（[`AgentEventCreatePayload`] 参照）。
    pub surface: Option<String>,
    pub event_id: String,
    /// Version observed when the caller loaded this Event aggregate.
    pub base_version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<AgentEventDeleteExpected>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentEventDeleteParticipantExpected {
    pub codex_entry_id: String,
    #[serde(deserialize_with = "deserialize_required_nullable_string")]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentEventDeleteSceneLinkExpected {
    pub scene_id: String,
    pub link_incarnation: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentEventDeleteExpected {
    pub participants: Vec<AgentEventDeleteParticipantExpected>,
    pub scene_links: Vec<AgentEventDeleteSceneLinkExpected>,
    pub effect_event_ids: Vec<String>,
    pub cause_event_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentEventDeleteExpectedInput {
    participants: Vec<AgentEventDeleteParticipantExpected>,
    scene_links: Vec<AgentEventDeleteSceneLinkExpected>,
    effect_event_ids: Vec<String>,
    cause_event_ids: Vec<String>,
}

impl<'de> Deserialize<'de> for AgentEventDeleteExpected {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let input = AgentEventDeleteExpectedInput::deserialize(deserializer)?;
        if has_repeated_event_delete_value(
            input
                .participants
                .iter()
                .map(|participant| &participant.codex_entry_id),
        ) || has_repeated_event_delete_value(input.scene_links.iter().map(|link| &link.scene_id))
            || has_repeated_event_delete_value(input.effect_event_ids.iter())
            || has_repeated_event_delete_value(input.cause_event_ids.iter())
        {
            return Err(<D::Error as serde::de::Error>::custom(
                "duplicate event delete expected item",
            ));
        }
        Ok(Self {
            participants: input.participants,
            scene_links: input.scene_links,
            effect_event_ids: input.effect_event_ids,
            cause_event_ids: input.cause_event_ids,
        })
    }
}

fn deserialize_required_nullable_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer)
}

fn has_repeated_event_delete_value<T: Ord>(values: impl IntoIterator<Item = T>) -> bool {
    let mut seen = std::collections::BTreeSet::new();
    values.into_iter().any(|value| !seen.insert(value))
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventParticipantsPayload {
    pub project_id: String,
    pub session_id: String,
    /// 書き込み元の表面。省略時は in-app-agent 互換（[`AgentEventCreatePayload`] 参照）。
    pub surface: Option<String>,
    pub event_id: String,
    /// Version observed when the caller loaded this Event aggregate.
    pub base_version: i64,
    pub codex_entry_ids: Vec<String>,
    /// Optional role values aligned with `codex_entry_ids`.  The legacy
    /// surface only supplied IDs; keeping this optional preserves that wire
    /// contract while allowing the canonical writer to update participant
    /// roles without a generic SQL escape hatch.
    #[serde(default)]
    pub participant_roles: Option<Vec<Option<String>>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentSceneEventExpected {
    /// `null` は「関係が無いはず」。欄の欠落は受けない（書き忘れを「無し」と読まない）。
    #[serde(deserialize_with = "Option::deserialize")]
    pub link_incarnation: Option<String>,
    pub event_version: i64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSceneEventPayload {
    /// Request-owned idempotency key. The association has only a natural
    /// composite key, so this key also deduplicates journal/event side effects.
    pub request_id: String,
    pub project_id: String,
    pub session_id: String,
    /// 書き込み元の表面。省略時は in-app-agent 互換（[`AgentEventCreatePayload`] 参照）。
    pub surface: Option<String>,
    pub scene_id: String,
    pub event_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<AgentSceneEventExpected>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSceneEventLinkBatchPayload {
    request_id: String,
    project_id: String,
    session_id: String,
    #[serde(default)]
    surface: Option<String>,
    event_id: String,
    scene_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentEventRelationExpected {
    pub related: bool,
    pub cause_version: i64,
    pub effect_version: i64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventRelationPayload {
    pub request_id: String,
    pub project_id: String,
    pub session_id: String,
    /// 書き込み元の表面。省略時は in-app-agent 互換（[`AgentEventCreatePayload`] 参照）。
    pub surface: Option<String>,
    pub cause_event_id: String,
    pub effect_event_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<AgentEventRelationExpected>,
}

/// Full self-contained snapshot of an event row + its participants, scene
/// links, and causal relations (both directions). Used as the undo `before`
/// for delete (cascade-restorable) and before/after for create/update.
pub(crate) fn collect_event_snapshot(
    conn: &rusqlite::Connection,
    event_id: &str,
) -> anyhow::Result<Value> {
    let event_json: String = conn.query_row(
        "SELECT json_object(
            'id', id, 'projectId', project_id, 'title', title, 'note', note,
            'detail', detail,
            'ordinal', ordinal, 'primaryCodexId', primary_codex_id,
            'laneGroup', lane_group,
            'locationCodexId', location_codex_id, 'startTime', start_time,
            'endTime', end_time, 'startMinute', start_minute,
            'endMinute', end_minute, 'startGranularity', start_granularity,
            'endGranularity', end_granularity, 'precision', precision, 'kind', kind,
            'secret', secret, 'revealSceneId', reveal_scene_id,
            'version', version,
            'createdAt', created_at, 'updatedAt', updated_at
         ) FROM events WHERE id = ?1",
        rusqlite::params![event_id],
        |row| row.get(0),
    )?;
    let event_data: Value = serde_json::from_str(&event_json)?;

    let participants = {
        let mut stmt = conn.prepare(
            "SELECT codex_entry_id, role FROM event_participants
             WHERE event_id = ?1 ORDER BY codex_entry_id",
        )?;
        let rows = stmt.query_map(rusqlite::params![event_id], |row| {
            let codex_entry_id: String = row.get(0)?;
            let role: Option<String> = row.get(1)?;
            Ok(json!({ "codexEntryId": codex_entry_id, "role": role }))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let scene_links = {
        let mut stmt = conn.prepare(
            "SELECT scene_id, incarnation_token
               FROM scene_events WHERE event_id = ?1 ORDER BY scene_id",
        )?;
        let rows = stmt.query_map(rusqlite::params![event_id], |row| {
            Ok(json!({
                "sceneId": row.get::<_, String>(0)?,
                "incarnationToken": row.get::<_, String>(1)?,
            }))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let relations_as_cause = {
        let mut stmt = conn.prepare(
            "SELECT project_id, effect_event_id FROM event_relations
             WHERE cause_event_id = ?1 ORDER BY effect_event_id",
        )?;
        let rows = stmt.query_map(rusqlite::params![event_id], |row| {
            let project_id: String = row.get(0)?;
            let effect_event_id: String = row.get(1)?;
            Ok(json!({ "projectId": project_id, "effectEventId": effect_event_id }))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let relations_as_effect = {
        let mut stmt = conn.prepare(
            "SELECT project_id, cause_event_id FROM event_relations
             WHERE effect_event_id = ?1 ORDER BY cause_event_id",
        )?;
        let rows = stmt.query_map(rusqlite::params![event_id], |row| {
            let project_id: String = row.get(0)?;
            let cause_event_id: String = row.get(1)?;
            Ok(json!({ "projectId": project_id, "causeEventId": cause_event_id }))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    Ok(json!({
        "eventData": event_data,
        "participants": participants,
        "sceneLinks": scene_links,
        "relations": {
            "asCause": relations_as_cause,
            "asEffect": relations_as_effect,
        },
    }))
}

pub(crate) fn collect_event_snapshot_optional(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_id: &str,
) -> anyhow::Result<Option<Value>> {
    let owned = conn
        .query_row(
            "SELECT 1 FROM events WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![event_id, project_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    owned
        .then(|| collect_event_snapshot(conn, event_id))
        .transpose()
}

fn event_delete_snapshot_relation_ids(
    snapshot: &Value,
    direction: &str,
    related_id_key: &str,
) -> anyhow::Result<std::collections::BTreeSet<String>> {
    snapshot
        .get("relations")
        .and_then(|relations| relations.get(direction))
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("event snapshot relations missing"))?
        .iter()
        .map(|relation| {
            relation
                .get(related_id_key)
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| anyhow::anyhow!("event snapshot relation id missing"))
        })
        .collect()
}

fn event_delete_expected_mismatches(
    expected: &AgentEventDeleteExpected,
    snapshot: &Value,
) -> anyhow::Result<Vec<&'static str>> {
    let actual_participants = snapshot
        .get("participants")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("event snapshot participants missing"))?
        .iter()
        .map(|participant| {
            let codex_entry_id = participant
                .get("codexEntryId")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("event snapshot participant id missing"))?;
            let role = match participant.get("role") {
                Some(Value::Null) => None,
                Some(Value::String(role)) => Some(role.clone()),
                _ => anyhow::bail!("event snapshot participant role missing"),
            };
            Ok((codex_entry_id.to_string(), role))
        })
        .collect::<anyhow::Result<std::collections::BTreeSet<_>>>()?;
    let expected_participants = expected
        .participants
        .iter()
        .map(|participant| (participant.codex_entry_id.clone(), participant.role.clone()))
        .collect::<std::collections::BTreeSet<_>>();

    let actual_scene_links = snapshot
        .get("sceneLinks")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("event snapshot scene links missing"))?
        .iter()
        .map(|link| {
            let scene_id = link
                .get("sceneId")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("event snapshot scene id missing"))?;
            let incarnation = link
                .get("incarnationToken")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("event snapshot scene incarnation missing"))?;
            Ok((scene_id.to_string(), incarnation.to_string()))
        })
        .collect::<anyhow::Result<std::collections::BTreeSet<_>>>()?;
    let expected_scene_links = expected
        .scene_links
        .iter()
        .map(|link| (link.scene_id.clone(), link.link_incarnation.clone()))
        .collect::<std::collections::BTreeSet<_>>();

    let expected_effects = expected
        .effect_event_ids
        .iter()
        .cloned()
        .collect::<std::collections::BTreeSet<_>>();
    let expected_causes = expected
        .cause_event_ids
        .iter()
        .cloned()
        .collect::<std::collections::BTreeSet<_>>();
    let actual_effects = event_delete_snapshot_relation_ids(snapshot, "asCause", "effectEventId")?;
    let actual_causes = event_delete_snapshot_relation_ids(snapshot, "asEffect", "causeEventId")?;

    let mut mismatches = Vec::new();
    if expected_participants != actual_participants {
        mismatches.push("participants");
    }
    if expected_scene_links != actual_scene_links {
        mismatches.push("scene links");
    }
    if expected_effects != actual_effects || expected_causes != actual_causes {
        mismatches.push("relations");
    }
    Ok(mismatches)
}

pub(crate) fn chronicle_event_feed_input(
    event_id: &str,
    before: Option<&Value>,
    after: Option<&Value>,
    mutation_kind: &str,
    change_kind: &str,
    changed_paths: Vec<String>,
) -> anyhow::Result<NarrativeChangeEventInput> {
    let snapshot_version = |snapshot: Option<&Value>| {
        snapshot.and_then(|value| value["eventData"]["version"].as_i64())
    };
    Ok(NarrativeChangeEventInput {
        object_key: json!({
            "kind": "chronicle-event",
            "eventId": event_id,
        }),
        change_kind: change_kind.to_string(),
        mutation_kind: mutation_kind.to_string(),
        before_version: snapshot_version(before),
        before_digest: before.map(narrative_snapshot_digest).transpose()?,
        after_version: snapshot_version(after),
        after_digest: after.map(narrative_snapshot_digest).transpose()?,
        changed_paths: changed_paths.clone(),
        text_impact: None,
        structural_impact: Some(json!({ "changedPaths": changed_paths })),
    })
}

pub(crate) fn chronicle_event_transition_input(
    event_id: &str,
    before: Option<&Value>,
    after: Option<&Value>,
    change_kind: &str,
    changed_paths: Vec<String>,
    restore_when_created: bool,
) -> anyhow::Result<NarrativeChangeEventInput> {
    let mutation_kind = match (before.is_some(), after.is_some()) {
        (true, true) => "update",
        (true, false) => "delete",
        (false, true) if restore_when_created => "restore",
        (false, true) => "create",
        (false, false) => anyhow::bail!(
            "chronicle event '{event_id}' has no state on either side of its Feed transition"
        ),
    };
    chronicle_event_feed_input(
        event_id,
        before,
        after,
        mutation_kind,
        change_kind,
        changed_paths,
    )
}

fn collect_participants_json(conn: &rusqlite::Connection, event_id: &str) -> anyhow::Result<Value> {
    let version: i64 = conn.query_row(
        "SELECT version FROM events WHERE id = ?1",
        rusqlite::params![event_id],
        |row| row.get(0),
    )?;
    let mut stmt = conn.prepare(
        "SELECT codex_entry_id, role FROM event_participants
         WHERE event_id = ?1 ORDER BY codex_entry_id",
    )?;
    let rows = stmt.query_map(rusqlite::params![event_id], |row| {
        let codex_entry_id: String = row.get(0)?;
        let role: Option<String> = row.get(1)?;
        Ok(json!({ "codexEntryId": codex_entry_id, "role": role }))
    })?;
    let participants = rows.collect::<Result<Vec<_>, _>>()?;
    Ok(json!({
        "eventId": event_id,
        "version": version,
        "participants": participants,
    }))
}

const SCENE_EVENT_LINK_BATCH_SNAPSHOT_KIND: &str = "sceneEventLinkBatch";

type SceneEventIncarnations = std::collections::BTreeMap<String, String>;

fn collect_event_scene_links(
    conn: &rusqlite::Connection,
    event_id: &str,
) -> anyhow::Result<SceneEventIncarnations> {
    let mut statement = conn.prepare(
        "SELECT scene_id, incarnation_token
           FROM scene_events WHERE event_id = ?1 ORDER BY scene_id",
    )?;
    let scene_links = statement
        .query_map(rusqlite::params![event_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<_, _>>()?;
    Ok(scene_links)
}

fn scene_event_link_batch_snapshot(
    event_id: &str,
    scene_ids: &[String],
    linked: bool,
    incarnation_tokens: Option<&SceneEventIncarnations>,
) -> Value {
    let mut snapshot = json!({
        "snapshotKind": SCENE_EVENT_LINK_BATCH_SNAPSHOT_KIND,
        "eventId": event_id,
        "sceneIds": scene_ids,
        "linked": linked,
    });
    if linked && !scene_ids.is_empty() {
        let tokens = scene_ids
            .iter()
            .filter_map(|scene_id| {
                incarnation_tokens
                    .and_then(|tokens| tokens.get(scene_id))
                    .map(|token| (scene_id.clone(), Value::from(token.clone())))
            })
            .collect::<serde_json::Map<_, _>>();
        snapshot["incarnationTokens"] = Value::Object(tokens);
    }
    snapshot
}

fn scene_event_link_snapshot(
    scene_id: &str,
    event_id: &str,
    linked: bool,
    incarnation_token: Option<&str>,
) -> Value {
    let mut snapshot = json!({
        "sceneId": scene_id,
        "eventId": event_id,
        "linked": linked,
    });
    if linked {
        snapshot["incarnationToken"] = Value::from(incarnation_token.unwrap_or_default());
    }
    snapshot
}

fn is_scene_event_link_batch_snapshot(snap: &Value) -> bool {
    snap["snapshotKind"].as_str() == Some(SCENE_EVENT_LINK_BATCH_SNAPSHOT_KIND)
}

// ---------------------------------------------------------------------------
// Chronicle undo/redo restorers. The forward writers store either a composite
// snapshot (`{eventData, participants, sceneLinks, relations}` for
// create/delete/event-update) or an association-only snapshot
// (set_participants / scene link / relation). Restore is idempotent
// (DELETE → INSERT OR IGNORE) and always scoped to `project_id` (XPROJ).
// ---------------------------------------------------------------------------

/// Rows per multi-row INSERT chunk. Keeps bind variables (up to 3 per row)
/// well below SQLite's default limit of 999.
const INSERT_CHUNK_ROWS: usize = 100;

/// Bulk-insert event participants with a chunked multi-row
/// `INSERT OR IGNORE` (OR IGNORE applies per row, so semantics match the
/// former per-row loop).
fn batch_insert_event_participants(
    conn: &rusqlite::Connection,
    event_id: &str,
    rows: &[(&str, Option<&str>)],
) -> anyhow::Result<()> {
    for chunk in rows.chunks(INSERT_CHUNK_ROWS) {
        let placeholders = vec!["(?, ?, ?)"; chunk.len()].join(", ");
        let sql = format!(
            "INSERT OR IGNORE INTO event_participants (event_id, codex_entry_id, role)
             VALUES {placeholders}"
        );
        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() * 3);
        for (codex_id, role) in chunk {
            params.push(&event_id);
            params.push(codex_id);
            params.push(role);
        }
        conn.execute(&sql, params.as_slice())?;
    }
    Ok(())
}

/// Bulk-insert fresh scene-link incarnations for one event. Every successful
/// physical insertion receives a UUID distinct from any prior incarnation.
fn batch_insert_scene_events(
    conn: &rusqlite::Connection,
    event_id: &str,
    scene_ids: &[&str],
) -> anyhow::Result<SceneEventIncarnations> {
    let incarnations = scene_ids
        .iter()
        .map(|scene_id| ((*scene_id).to_string(), uuid::Uuid::new_v4().to_string()))
        .collect::<SceneEventIncarnations>();
    let rows = incarnations.iter().collect::<Vec<_>>();
    let mut inserted = 0usize;
    for chunk in rows.chunks(INSERT_CHUNK_ROWS) {
        let placeholders = vec!["(?, ?, ?)"; chunk.len()].join(", ");
        let sql = format!(
            "INSERT OR IGNORE INTO scene_events
             (scene_id, event_id, incarnation_token) VALUES {placeholders}"
        );
        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() * 3);
        for (scene_id, token) in chunk {
            params.push(scene_id);
            params.push(&event_id);
            params.push(token);
        }
        inserted += conn.execute(&sql, params.as_slice())?;
    }
    anyhow::ensure!(
        inserted == incarnations.len(),
        "scene-event association changed before insertion"
    );
    Ok(incarnations)
}

/// Restore the exact logical generation captured by an aggregate snapshot.
/// A delete/restore round-trip represents the same association generation;
/// only a new unlink/relink operation allocates a fresh incarnation token.
fn batch_insert_scene_event_incarnations(
    conn: &rusqlite::Connection,
    event_id: &str,
    incarnations: &SceneEventIncarnations,
) -> anyhow::Result<()> {
    let rows = incarnations.iter().collect::<Vec<_>>();
    let mut inserted = 0usize;
    for chunk in rows.chunks(INSERT_CHUNK_ROWS) {
        let placeholders = vec!["(?, ?, ?)"; chunk.len()].join(", ");
        let sql = format!(
            "INSERT OR IGNORE INTO scene_events
             (scene_id, event_id, incarnation_token) VALUES {placeholders}"
        );
        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() * 3);
        for (scene_id, token) in chunk {
            params.push(scene_id);
            params.push(&event_id);
            params.push(token);
        }
        inserted += conn.execute(&sql, params.as_slice())?;
    }
    anyhow::ensure!(
        inserted == incarnations.len(),
        "scene-event aggregate association changed before restore"
    );
    Ok(())
}

/// CAS-delete only the exact scene-link incarnations owned by one journal.
fn batch_delete_scene_event_incarnations(
    conn: &rusqlite::Connection,
    event_id: &str,
    incarnations: &SceneEventIncarnations,
) -> anyhow::Result<()> {
    let rows = incarnations.iter().collect::<Vec<_>>();
    let mut deleted = 0usize;
    for chunk in rows.chunks(INSERT_CHUNK_ROWS) {
        let placeholders = vec!["(?, ?)"; chunk.len()].join(", ");
        let sql = format!(
            "DELETE FROM scene_events
             WHERE event_id = ? AND (scene_id, incarnation_token) IN ({placeholders})"
        );
        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() * 2 + 1);
        params.push(&event_id);
        for (scene_id, token) in chunk {
            params.push(scene_id);
            params.push(token);
        }
        deleted += conn.execute(&sql, params.as_slice())?;
    }
    anyhow::ensure!(
        deleted == incarnations.len(),
        "scene-event association incarnation conflict during journal replay"
    );
    Ok(())
}

/// Bulk-insert event relations as `(project_id, cause_event_id, effect_event_id)`
/// tuples (chunked multi-row `INSERT OR IGNORE`).
fn batch_insert_event_relations(
    conn: &rusqlite::Connection,
    rows: &[(&str, &str, &str)],
) -> anyhow::Result<()> {
    for chunk in rows.chunks(INSERT_CHUNK_ROWS) {
        let placeholders = vec!["(?, ?, ?)"; chunk.len()].join(", ");
        let sql = format!(
            "INSERT OR IGNORE INTO event_relations
             (project_id, cause_event_id, effect_event_id) VALUES {placeholders}"
        );
        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(chunk.len() * 3);
        for (proj, cause, effect) in chunk {
            params.push(proj);
            params.push(cause);
            params.push(effect);
        }
        conn.execute(&sql, params.as_slice())?;
    }
    Ok(())
}

/// Restore the Event row from a snapshot. When `restore_associations` is true
/// (create/delete journal replay), also replace participants, scene links, and
/// relations. Field-only update replay deliberately leaves associations alone:
/// scene links and relations do not bump the Event aggregate version, so they
/// may have changed legitimately after the journalled row update.
pub(crate) fn apply_event_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
    snap: &Value,
    target_version: Option<i64>,
    restore_associations: bool,
) -> anyhow::Result<()> {
    use rusqlite::OptionalExtension;

    let ed = &snap["eventData"];
    let id = ed["id"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("event snapshot missing eventData.id"))?;
    let now = chrono::Utc::now().to_rfc3339();
    let existing_project = conn
        .query_row(
            "SELECT project_id FROM events WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if existing_project.as_deref().is_some_and(|p| p != project_id) {
        anyhow::bail!(
            "event '{}' belongs to another project during journal restore",
            id
        );
    }
    let current_version = conn
        .query_row(
            "SELECT version FROM events WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![id, project_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    let restored_version = target_version
        .or_else(|| ed["version"].as_i64())
        // Legacy journal snapshots did not carry a version. Preserve the
        // current migrated row's token instead of resetting it.
        .or(current_version)
        .unwrap_or(1);

    // reveal_scene_id は tree_nodes(scene) 参照。undo/redo の間に reveal シーンが
    // 削除されていると、古いスナップショットの id を UPSERT すると FK 失敗で undo が
    // bail する。参照先が無ければ NULL へフォールバック（spec §2.1・ON DELETE SET
    // NULL と同じ「自動導出へ戻す」挙動）。
    let reveal_scene_id: Option<String> = match ed["revealSceneId"].as_str() {
        Some(sid) => {
            let n: i64 = conn.query_row(
                "SELECT COUNT(*) FROM tree_nodes WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![sid, project_id],
                |r| r.get(0),
            )?;
            if n > 0 {
                Some(sid.to_string())
            } else {
                None
            }
        }
        None => None,
    };

    conn.execute(
        "INSERT INTO events
         (id, project_id, title, note, ordinal, primary_codex_id, lane_group, location_codex_id,
          start_time, end_time, start_minute, end_minute, start_granularity,
          end_granularity, precision, kind, secret, reveal_scene_id,
          created_at, updated_at, detail, version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)
         ON CONFLICT(id) DO UPDATE SET
            title = excluded.title, note = excluded.note, detail = excluded.detail,
            ordinal = excluded.ordinal,
            primary_codex_id = excluded.primary_codex_id,
            lane_group = excluded.lane_group,
            location_codex_id = excluded.location_codex_id,
            start_time = excluded.start_time, end_time = excluded.end_time,
            start_minute = excluded.start_minute, end_minute = excluded.end_minute,
            start_granularity = excluded.start_granularity,
            end_granularity = excluded.end_granularity,
            precision = excluded.precision, kind = excluded.kind,
            secret = excluded.secret, reveal_scene_id = excluded.reveal_scene_id,
            updated_at = excluded.updated_at, version = excluded.version",
        rusqlite::params![
            id,
            project_id,
            ed["title"].as_str().unwrap_or(""),
            ed["note"].as_str(),
            ed["ordinal"].as_str().unwrap_or("a0"),
            ed["primaryCodexId"].as_str(),
            ed["laneGroup"].as_str(),
            ed["locationCodexId"].as_str(),
            ed["startTime"].as_i64(),
            ed["endTime"].as_i64(),
            ed["startMinute"].as_i64(),
            ed["endMinute"].as_i64(),
            ed["startGranularity"].as_str().unwrap_or("none"),
            ed["endGranularity"].as_str().unwrap_or("none"),
            ed["precision"].as_str().unwrap_or("exact"),
            ed["kind"].as_str().unwrap_or("generic"),
            ed["secret"].as_i64().unwrap_or(0),
            reveal_scene_id,
            ed["createdAt"].as_str().unwrap_or(&now),
            ed["updatedAt"].as_str().unwrap_or(&now),
            ed["detail"].as_str(),
            restored_version,
        ],
    )?;

    if !restore_associations {
        return Ok(());
    }

    conn.execute(
        "DELETE FROM event_participants WHERE event_id = ?1",
        rusqlite::params![id],
    )?;
    if let Some(arr) = snap["participants"].as_array() {
        let rows: Vec<(&str, Option<&str>)> = arr
            .iter()
            .filter_map(|p| {
                p["codexEntryId"]
                    .as_str()
                    .map(|codex_id| (codex_id, p["role"].as_str()))
            })
            .collect();
        batch_insert_event_participants(conn, id, &rows)?;
    }

    conn.execute(
        "DELETE FROM scene_events WHERE event_id = ?1",
        rusqlite::params![id],
    )?;
    if let Some(arr) = snap["sceneLinks"].as_array() {
        let mut captured = SceneEventIncarnations::new();
        let mut legacy_scene_ids = Vec::new();
        for raw in arr {
            if let Some(scene_id) = raw.as_str() {
                legacy_scene_ids.push(scene_id);
                continue;
            }
            let scene_id = raw["sceneId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("event snapshot scene link is missing sceneId"))?;
            let token = raw["incarnationToken"].as_str().ok_or_else(|| {
                anyhow::anyhow!("event snapshot scene link is missing incarnationToken")
            })?;
            anyhow::ensure!(
                captured
                    .insert(scene_id.to_string(), token.to_string())
                    .is_none(),
                "event snapshot contains duplicate scene links"
            );
        }
        if !captured.is_empty() {
            anyhow::ensure!(
                legacy_scene_ids.is_empty(),
                "event snapshot mixes legacy and incarnation-aware scene links"
            );
            batch_insert_scene_event_incarnations(conn, id, &captured)?;
        } else if !legacy_scene_ids.is_empty() {
            // Public-floor journals predate incarnation tokens. Replaying one
            // necessarily creates a fresh association generation.
            batch_insert_scene_events(conn, id, &legacy_scene_ids)?;
        }
    }

    conn.execute(
        "DELETE FROM event_relations WHERE cause_event_id = ?1 OR effect_event_id = ?1",
        rusqlite::params![id],
    )?;
    if let Some(arr) = snap["relations"]["asCause"].as_array() {
        let rows: Vec<(&str, &str, &str)> = arr
            .iter()
            .filter_map(|r| {
                r["effectEventId"]
                    .as_str()
                    .map(|effect| (r["projectId"].as_str().unwrap_or(project_id), id, effect))
            })
            .collect();
        batch_insert_event_relations(conn, &rows)?;
    }
    if let Some(arr) = snap["relations"]["asEffect"].as_array() {
        let rows: Vec<(&str, &str, &str)> = arr
            .iter()
            .filter_map(|r| {
                r["causeEventId"]
                    .as_str()
                    .map(|cause| (r["projectId"].as_str().unwrap_or(project_id), cause, id))
            })
            .collect();
        batch_insert_event_relations(conn, &rows)?;
    }
    Ok(())
}

fn restore_event_participants_snapshot(
    conn: &rusqlite::Connection,
    snap: &Value,
) -> anyhow::Result<()> {
    let event_id = snap["eventId"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("participants snapshot missing eventId"))?;
    conn.execute(
        "DELETE FROM event_participants WHERE event_id = ?1",
        rusqlite::params![event_id],
    )?;
    if let Some(arr) = snap["participants"].as_array() {
        let rows: Vec<(&str, Option<&str>)> = arr
            .iter()
            .filter_map(|p| {
                p["codexEntryId"]
                    .as_str()
                    .map(|codex_id| (codex_id, p["role"].as_str()))
            })
            .collect();
        batch_insert_event_participants(conn, event_id, &rows)?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SceneEventSnapshotShape {
    Single,
    Batch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SceneEventAssociationSnapshot {
    shape: SceneEventSnapshotShape,
    event_id: String,
    scene_ids: Vec<String>,
    linked: bool,
    incarnations: SceneEventIncarnations,
}

fn parse_scene_event_association_snapshot(
    snap: &Value,
) -> anyhow::Result<SceneEventAssociationSnapshot> {
    let (shape, event_id, mut scene_ids) = if is_scene_event_link_batch_snapshot(snap) {
        let event_id = snap["eventId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("scene link batch snapshot missing eventId"))?;
        let raw_scene_ids = snap["sceneIds"]
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("scene link batch snapshot missing sceneIds"))?;
        let scene_ids = raw_scene_ids
            .iter()
            .map(|raw| {
                raw.as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
                    .ok_or_else(|| {
                        anyhow::anyhow!("scene link batch snapshot contains an invalid scene id")
                    })
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        (SceneEventSnapshotShape::Batch, event_id, scene_ids)
    } else {
        let event_id = snap["eventId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("scene snapshot missing eventId"))?;
        let scene_id = snap["sceneId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| anyhow::anyhow!("scene snapshot missing sceneId"))?;
        (
            SceneEventSnapshotShape::Single,
            event_id,
            vec![scene_id.to_string()],
        )
    };
    anyhow::ensure!(!event_id.is_empty(), "scene snapshot has an empty eventId");
    let unique = scene_ids.iter().collect::<std::collections::BTreeSet<_>>();
    anyhow::ensure!(
        unique.len() == scene_ids.len(),
        "scene snapshot contains duplicate scene ids"
    );
    scene_ids.sort();
    let linked = snap["linked"]
        .as_bool()
        .ok_or_else(|| anyhow::anyhow!("scene snapshot missing linked"))?;
    let mut incarnations = SceneEventIncarnations::new();
    if linked {
        match shape {
            SceneEventSnapshotShape::Single => {
                let token = snap
                    .get("incarnationToken")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                incarnations.insert(scene_ids[0].clone(), token.to_string());
            }
            SceneEventSnapshotShape::Batch => {
                if let Some(raw_tokens) = snap.get("incarnationTokens") {
                    let tokens = raw_tokens.as_object().ok_or_else(|| {
                        anyhow::anyhow!("scene link batch incarnationTokens must be an object")
                    })?;
                    anyhow::ensure!(
                        tokens.len() == scene_ids.len(),
                        "scene link batch incarnationTokens do not match sceneIds"
                    );
                    for scene_id in &scene_ids {
                        let token =
                            tokens
                                .get(scene_id)
                                .and_then(Value::as_str)
                                .ok_or_else(|| {
                                    anyhow::anyhow!(
                                        "scene link batch snapshot is missing an incarnation token"
                                    )
                                })?;
                        incarnations.insert(scene_id.clone(), token.to_string());
                    }
                } else {
                    incarnations.extend(
                        scene_ids
                            .iter()
                            .map(|scene_id| (scene_id.clone(), String::new())),
                    );
                }
            }
        }
    } else {
        anyhow::ensure!(
            snap.get("incarnationToken").is_none()
                && snap
                    .get("incarnationTokens")
                    .and_then(Value::as_object)
                    .is_none_or(serde_json::Map::is_empty),
            "unlinked scene snapshot must not carry incarnation tokens"
        );
    }
    Ok(SceneEventAssociationSnapshot {
        shape,
        event_id: event_id.to_string(),
        scene_ids,
        linked,
        incarnations,
    })
}

fn ensure_scene_event_association_scope(
    conn: &rusqlite::Connection,
    project_id: &str,
    snapshot: &SceneEventAssociationSnapshot,
) -> anyhow::Result<()> {
    let event_owned: i64 = conn.query_row(
        "SELECT COUNT(*) FROM events WHERE id = ?1 AND project_id = ?2",
        rusqlite::params![snapshot.event_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        event_owned == 1,
        "event '{}' not found in project '{}' during scene-link replay",
        snapshot.event_id,
        project_id
    );
    for scene_id in &snapshot.scene_ids {
        let scene_owned: i64 = conn.query_row(
            "SELECT COUNT(*) FROM tree_nodes
             WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
            rusqlite::params![scene_id, project_id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(
            scene_owned == 1,
            "scene '{}' not found in project '{}' during scene-link replay",
            scene_id,
            project_id
        );
    }
    Ok(())
}

fn validate_scene_event_association_source(
    conn: &rusqlite::Connection,
    source: &SceneEventAssociationSnapshot,
) -> anyhow::Result<()> {
    let current = collect_event_scene_links(conn, &source.event_id)?;
    for scene_id in &source.scene_ids {
        let actual = current.get(scene_id);
        let valid = if source.linked {
            actual == source.incarnations.get(scene_id)
        } else {
            actual.is_none()
        };
        anyhow::ensure!(
            valid,
            "scene-event association '{}' incarnation conflict during journal replay",
            scene_id
        );
    }
    Ok(())
}

fn set_scene_event_snapshot_incarnations(
    snap: &mut Value,
    parsed: &SceneEventAssociationSnapshot,
    incarnations: &SceneEventIncarnations,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        parsed.linked,
        "cannot attach tokens to an unlinked snapshot"
    );
    match parsed.shape {
        SceneEventSnapshotShape::Single => {
            let token = incarnations
                .get(&parsed.scene_ids[0])
                .ok_or_else(|| anyhow::anyhow!("fresh scene-link token is missing"))?;
            snap["incarnationToken"] = Value::from(token.clone());
        }
        SceneEventSnapshotShape::Batch => {
            let tokens = parsed
                .scene_ids
                .iter()
                .map(|scene_id| {
                    incarnations
                        .get(scene_id)
                        .cloned()
                        .map(|token| (scene_id.clone(), Value::from(token)))
                        .ok_or_else(|| anyhow::anyhow!("fresh scene-link token is missing"))
                })
                .collect::<anyhow::Result<serde_json::Map<_, _>>>()?;
            snap["incarnationTokens"] = Value::Object(tokens);
        }
    }
    Ok(())
}

fn rewrite_scene_event_snapshot_incarnation(
    raw: &str,
    event_id: &str,
    scene_id: &str,
    previous_token: &str,
    replay_token: &str,
) -> anyhow::Result<Option<String>> {
    let mut snap: Value = serde_json::from_str(raw)?;
    if snap["eventId"].as_str() != Some(event_id) || snap["linked"].as_bool() != Some(true) {
        return Ok(None);
    }
    let changed = if is_scene_event_link_batch_snapshot(&snap) {
        let includes_scene = snap["sceneIds"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(scene_id)));
        if !includes_scene {
            false
        } else if snap["incarnationTokens"][scene_id].as_str() == Some(previous_token) {
            snap["incarnationTokens"][scene_id] = Value::from(replay_token);
            true
        } else {
            false
        }
    } else if snap["sceneId"].as_str() == Some(scene_id)
        && snap["incarnationToken"].as_str() == Some(previous_token)
    {
        snap["incarnationToken"] = Value::from(replay_token);
        true
    } else {
        false
    };
    Ok(changed.then(|| snap.to_string()))
}

fn rewrite_scene_event_journal_incarnation_chain(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_id: &str,
    excluded_journal_id: &str,
    scene_id: &str,
    previous_token: &str,
    replay_token: &str,
) -> anyhow::Result<()> {
    if previous_token.is_empty() {
        return Ok(());
    }
    let rows = {
        let mut statement = conn.prepare(
            "SELECT id, before_json, after_json FROM undo_journal
              WHERE project_id = ?1 AND entity_kind = 'event'
                AND entity_id = ?2 AND op_kind = 'update' AND id <> ?3",
        )?;
        let rows = statement
            .query_map(
                rusqlite::params![project_id, event_id, excluded_journal_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    for (journal_id, before_json, after_json) in rows {
        let rewritten_before = before_json
            .as_deref()
            .map(|raw| {
                rewrite_scene_event_snapshot_incarnation(
                    raw,
                    event_id,
                    scene_id,
                    previous_token,
                    replay_token,
                )
            })
            .transpose()?
            .flatten();
        let rewritten_after = after_json
            .as_deref()
            .map(|raw| {
                rewrite_scene_event_snapshot_incarnation(
                    raw,
                    event_id,
                    scene_id,
                    previous_token,
                    replay_token,
                )
            })
            .transpose()?
            .flatten();
        if rewritten_before.is_some() || rewritten_after.is_some() {
            conn.execute(
                "UPDATE undo_journal
                    SET before_json = COALESCE(?1, before_json),
                        after_json = COALESCE(?2, after_json)
                  WHERE id = ?3 AND project_id = ?4",
                rusqlite::params![rewritten_before, rewritten_after, journal_id, project_id],
            )?;
        }
    }
    Ok(())
}

fn replay_event_scene_association_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
    row: &grimodex_core::undo_journal::UndoJournalRow,
    direction: &str,
) -> anyhow::Result<()> {
    let (source_raw, target_raw, target_column) = match direction {
        "undo" => (
            row.after_json.as_deref(),
            row.before_json.as_deref(),
            "before_json",
        ),
        "redo" => (
            row.before_json.as_deref(),
            row.after_json.as_deref(),
            "after_json",
        ),
        other => anyhow::bail!("invalid event replay direction: {other}"),
    };
    let source_raw = source_raw
        .ok_or_else(|| anyhow::anyhow!("scene-event journal is missing its source snapshot"))?;
    let target_raw = target_raw
        .ok_or_else(|| anyhow::anyhow!("scene-event journal is missing its target snapshot"))?;
    let source_value: Value = serde_json::from_str(source_raw)?;
    let mut target_value: Value = serde_json::from_str(target_raw)?;
    let source = parse_scene_event_association_snapshot(&source_value)?;
    let target = parse_scene_event_association_snapshot(&target_value)?;
    anyhow::ensure!(
        source.shape == target.shape
            && source.event_id == target.event_id
            && source.scene_ids == target.scene_ids
            && source.event_id == row.entity_id,
        "scene-event journal snapshots have mismatched association identity"
    );
    if source.linked == target.linked {
        anyhow::ensure!(
            !source.linked || source.incarnations == target.incarnations,
            "scene-event no-op journal has mismatched incarnation tokens"
        );
    }
    ensure_scene_event_association_scope(conn, project_id, &source)?;
    validate_scene_event_association_source(conn, &source)?;

    if source.linked && !target.linked {
        batch_delete_scene_event_incarnations(conn, &source.event_id, &source.incarnations)?;
    } else if !source.linked && target.linked {
        let scene_ids = target
            .scene_ids
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>();
        let fresh = batch_insert_scene_events(conn, &target.event_id, &scene_ids)?;
        set_scene_event_snapshot_incarnations(&mut target_value, &target, &fresh)?;
        let updated = match target_column {
            "before_json" => conn.execute(
                "UPDATE undo_journal SET before_json = ?1 WHERE id = ?2 AND project_id = ?3",
                rusqlite::params![target_value.to_string(), row.id, project_id],
            )?,
            "after_json" => conn.execute(
                "UPDATE undo_journal SET after_json = ?1 WHERE id = ?2 AND project_id = ?3",
                rusqlite::params![target_value.to_string(), row.id, project_id],
            )?,
            _ => unreachable!(),
        };
        anyhow::ensure!(
            updated == 1,
            "scene-event journal disappeared during replay"
        );
        for scene_id in &target.scene_ids {
            let previous = target
                .incarnations
                .get(scene_id)
                .ok_or_else(|| anyhow::anyhow!("target incarnation token is missing"))?;
            let replay = fresh
                .get(scene_id)
                .ok_or_else(|| anyhow::anyhow!("fresh incarnation token is missing"))?;
            rewrite_scene_event_journal_incarnation_chain(
                conn,
                project_id,
                &target.event_id,
                &row.id,
                scene_id,
                previous,
                replay,
            )?;
        }
    }
    Ok(())
}

fn restore_event_relation_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
    snap: &Value,
) -> anyhow::Result<()> {
    let cause = snap["causeEventId"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("relation snapshot missing causeEventId"))?;
    let effect = snap["effectEventId"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("relation snapshot missing effectEventId"))?;
    let proj = snap["projectId"].as_str().unwrap_or(project_id);
    if snap["linked"].as_bool().unwrap_or(false) {
        conn.execute(
            "INSERT OR IGNORE INTO event_relations
             (project_id, cause_event_id, effect_event_id) VALUES (?1, ?2, ?3)",
            rusqlite::params![proj, cause, effect],
        )?;
    } else {
        conn.execute(
            "DELETE FROM event_relations WHERE cause_event_id = ?1 AND effect_event_id = ?2",
            rusqlite::params![cause, effect],
        )?;
    }
    Ok(())
}

fn event_update_snapshot_uses_occ(snap: &Value) -> bool {
    snap.get("eventData").is_some() || snap.get("participants").is_some()
}

fn event_update_snapshot_has_occ_version(snap: &Value) -> bool {
    if snap.get("eventData").is_some() {
        snap["eventData"].get("version").is_some()
    } else if snap.get("participants").is_some() {
        snap.get("version").is_some()
    } else {
        false
    }
}

fn event_snapshot_is_legacy_occ(snap: &Value) -> bool {
    event_update_snapshot_uses_occ(snap) && !event_update_snapshot_has_occ_version(snap)
}

fn mark_legacy_event_snapshot_version(raw: Option<&str>) -> anyhow::Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let mut snap: Value = serde_json::from_str(raw)?;
    if let Some(event_data) = snap.get_mut("eventData").and_then(Value::as_object_mut) {
        event_data
            .entry("version".to_string())
            .or_insert(Value::from(0));
    } else if snap.get("participants").is_some() {
        if let Some(object) = snap.as_object_mut() {
            object
                .entry("version".to_string())
                .or_insert(Value::from(0));
        }
    }
    Ok(Some(snap.to_string()))
}

/// Legacy Event journals predate aggregate OCC and therefore carry unusable
/// placeholder base/result versions. Once a replay reaches that legacy chain,
/// attach an explicit version marker to every legacy aggregate snapshot and
/// align its journal tokens with the state that is about to be replayed.
fn normalize_legacy_event_journal_chain(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_id: &str,
    state_version: i64,
) -> anyhow::Result<usize> {
    let rows = {
        let mut stmt = conn.prepare(
            "SELECT id, before_json, after_json FROM undo_journal
             WHERE project_id = ?1 AND entity_kind = 'event' AND entity_id = ?2",
        )?;
        let mapped = stmt.query_map(rusqlite::params![project_id, event_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };

    let mut normalized = 0;
    for (journal_id, before_json, after_json) in rows {
        let legacy = [before_json.as_deref(), after_json.as_deref()]
            .into_iter()
            .flatten()
            .try_fold(false, |found, raw| {
                let snapshot: Value = serde_json::from_str(raw)?;
                Ok::<_, anyhow::Error>(found || event_snapshot_is_legacy_occ(&snapshot))
            })?;
        if !legacy {
            continue;
        }
        let before_json = mark_legacy_event_snapshot_version(before_json.as_deref())?;
        let after_json = mark_legacy_event_snapshot_version(after_json.as_deref())?;
        normalized += conn.execute(
            "UPDATE undo_journal
             SET base_version = ?1, result_version = ?1,
                 before_json = ?2, after_json = ?3
             WHERE id = ?4 AND project_id = ?5",
            rusqlite::params![
                state_version,
                before_json,
                after_json,
                journal_id,
                project_id
            ],
        )?;
    }
    Ok(normalized)
}

/// A monotonically replayed state replaces the old state token everywhere it
/// appears in the Event's journal chain. This keeps adjacent commands
/// connected across multi-level undo/redo (A.result == B.base), while an
/// external write still conflicts because it cannot update these tokens.
fn advance_event_journal_state_token(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_id: &str,
    previous_version: i64,
    replay_version: i64,
) -> anyhow::Result<()> {
    let updated = conn.execute(
        "UPDATE undo_journal
         SET base_version = CASE WHEN base_version = ?1 THEN ?2 ELSE base_version END,
             result_version = CASE WHEN result_version = ?1 THEN ?2 ELSE result_version END
         WHERE project_id = ?3 AND entity_kind = 'event' AND entity_id = ?4
           AND (base_version = ?1 OR result_version = ?1)",
        rusqlite::params![previous_version, replay_version, project_id, event_id],
    )?;
    anyhow::ensure!(
        updated > 0,
        "event undo journal chain for '{}' lost state version {}",
        event_id,
        previous_version
    );
    Ok(())
}

fn next_event_replay_version(version: i64, direction: &str) -> anyhow::Result<i64> {
    version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("event version overflow during {direction}"))
}

/// Restore an `update` op (event-update / participants / scene / relation) to a
/// target snapshot, discriminating by snapshot shape.
fn restore_event_update_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
    snap: &Value,
    expected_current_version: i64,
    target_version: i64,
) -> anyhow::Result<()> {
    if snap.get("eventData").is_some() {
        ensure_event_version(
            conn,
            project_id,
            snap["eventData"]["id"].as_str().unwrap_or(""),
            expected_current_version,
        )?;
        apply_event_snapshot(conn, project_id, snap, Some(target_version), false)
    } else if snap.get("causeEventId").is_some() {
        restore_event_relation_snapshot(conn, project_id, snap)
    } else if snap.get("participants").is_some() {
        let event_id = snap["eventId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("participants snapshot missing eventId"))?;
        ensure_event_version(conn, project_id, event_id, expected_current_version)?;
        conn.execute(
            "UPDATE events SET version = ?1 WHERE id = ?2 AND project_id = ?3",
            rusqlite::params![target_version, event_id, project_id],
        )?;
        restore_event_participants_snapshot(conn, snap)
    } else {
        anyhow::bail!("restore_event_update_snapshot: unrecognized event snapshot shape")
    }
}

fn replay_event_update_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
    row: &grimodex_core::undo_journal::UndoJournalRow,
    snap: &Value,
    direction: &str,
) -> anyhow::Result<()> {
    if is_scene_event_link_batch_snapshot(snap)
        || (snap.get("sceneId").is_some() && snap.get("eventId").is_some())
    {
        return replay_event_scene_association_snapshot(conn, project_id, row, direction);
    }
    if !event_update_snapshot_uses_occ(snap) {
        return restore_event_update_snapshot(
            conn,
            project_id,
            snap,
            row.base_version,
            row.result_version,
        );
    }

    // Legacy Event journals did not embed a version. Their migrated row starts
    // with placeholder tokens; the first replay normalizes the whole legacy
    // chain so subsequent stacked undo/redo can share the fresh state token.
    let legacy_snapshot = event_snapshot_is_legacy_occ(snap);
    let (expected_version, target_state_version) = if legacy_snapshot {
        (0, 0)
    } else {
        match direction {
            "undo" => (row.result_version, row.base_version),
            "redo" => (row.base_version, row.result_version),
            other => anyhow::bail!("invalid event replay direction: {other}"),
        }
    };
    let replay_version = next_event_replay_version(expected_version, direction)?;

    restore_event_update_snapshot(conn, project_id, snap, expected_version, replay_version)?;
    if legacy_snapshot || target_state_version == 0 {
        normalize_legacy_event_journal_chain(
            conn,
            project_id,
            &row.entity_id,
            target_state_version,
        )?;
    }
    advance_event_journal_state_token(
        conn,
        project_id,
        &row.entity_id,
        target_state_version,
        replay_version,
    )
}

fn ensure_event_version(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_id: &str,
    expected_version: i64,
) -> anyhow::Result<()> {
    let found: i64 = conn.query_row(
        "SELECT COUNT(*) FROM events
         WHERE id = ?1 AND project_id = ?2 AND version = ?3",
        rusqlite::params![event_id, project_id, expected_version],
        |row| row.get(0),
    )?;
    if found == 0 {
        anyhow::bail!(
            "event '{}' version {} conflict during journal restore",
            event_id,
            expected_version
        );
    }
    Ok(())
}

pub(crate) fn delete_event_cascade(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_id: &str,
    expected_version: Option<i64>,
) -> anyhow::Result<()> {
    let deleted = match expected_version {
        Some(version) => conn.execute(
            "DELETE FROM events WHERE id = ?1 AND project_id = ?2 AND version = ?3",
            rusqlite::params![event_id, project_id, version],
        )?,
        None => conn.execute(
            "DELETE FROM events WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![event_id, project_id],
        )?,
    };
    if deleted == 0 {
        if let Some(version) = expected_version {
            anyhow::bail!(
                "event '{}' version {} conflict during journal restore",
                event_id,
                version
            );
        }
        anyhow::bail!("event '{event_id}' not found in project '{project_id}' during restore");
    }
    Ok(())
}

pub(crate) fn sync_replayed_event_removals(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_ids: &[String],
) -> anyhow::Result<()> {
    append_event_existence_decisions_in_tx(
        conn,
        project_id,
        EventExistenceChange::Removed {
            event_ids,
            via: RemovedVia::UndoRedo,
        },
    )
    .map_err(|error| {
        tracing::error!("Failed to record replayed event removal: {error:#}");
        anyhow::anyhow!("NEX_EXISTENCE_SYNC_FAILED: failed to record replayed event removal")
    })?;
    Ok(())
}

/// Undo path (global-history): invert the recorded op.
fn revert_event_undo_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    row: &grimodex_core::undo_journal::UndoJournalRow,
) -> anyhow::Result<()> {
    match row.op_kind.as_str() {
        "create" => {
            let after: Value = serde_json::from_str(
                row.after_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("revert event create: missing after_json"))?,
            )?;
            let legacy_snapshot = event_snapshot_is_legacy_occ(&after);
            let expected_version = if legacy_snapshot {
                normalize_legacy_event_journal_chain(conn, project_id, &row.entity_id, 0)?;
                0
            } else {
                row.result_version
            };
            delete_event_cascade(conn, project_id, &row.entity_id, Some(expected_version))?;
            sync_replayed_event_removals(conn, project_id, std::slice::from_ref(&row.entity_id))
        }
        "delete" => {
            let before = row
                .before_json
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("revert event delete: missing before_json"))?;
            let snap: Value = serde_json::from_str(before)?;
            let exists: i64 = conn.query_row(
                "SELECT COUNT(*) FROM events WHERE id = ?1",
                rusqlite::params![row.entity_id],
                |r| r.get(0),
            )?;
            if exists != 0 {
                anyhow::bail!(
                    "event '{}' version conflict during journal restore",
                    row.entity_id
                );
            }
            let legacy_snapshot = event_snapshot_is_legacy_occ(&snap);
            let previous_state_version = if legacy_snapshot { 0 } else { row.base_version };
            let replay_version = next_event_replay_version(previous_state_version, "undo delete")?;
            apply_event_snapshot(conn, project_id, &snap, Some(replay_version), true)?;
            if legacy_snapshot || previous_state_version == 0 {
                normalize_legacy_event_journal_chain(
                    conn,
                    project_id,
                    &row.entity_id,
                    previous_state_version,
                )?;
            }
            advance_event_journal_state_token(
                conn,
                project_id,
                &row.entity_id,
                previous_state_version,
                replay_version,
            )
        }
        "update" => {
            let before = row
                .before_json
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("revert event update: missing before_json"))?;
            let snap: Value = serde_json::from_str(before)?;
            replay_event_update_snapshot(conn, project_id, row, &snap, "undo")
        }
        other => anyhow::bail!("revert event: unsupported op_kind '{other}'"),
    }
}

/// Redo path (global-history): re-apply the recorded op.
fn apply_event_redo_in_tx(
    conn: &rusqlite::Connection,
    project_id: &str,
    row: &grimodex_core::undo_journal::UndoJournalRow,
) -> anyhow::Result<()> {
    match row.op_kind.as_str() {
        "create" => {
            let after = row
                .after_json
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("apply event create: missing after_json"))?;
            let snap: Value = serde_json::from_str(after)?;
            let exists: i64 = conn.query_row(
                "SELECT COUNT(*) FROM events WHERE id = ?1",
                rusqlite::params![row.entity_id],
                |r| r.get(0),
            )?;
            if exists != 0 {
                anyhow::bail!(
                    "event '{}' version conflict during journal restore",
                    row.entity_id
                );
            }
            let legacy_snapshot = event_snapshot_is_legacy_occ(&snap);
            let previous_state_version = if legacy_snapshot {
                0
            } else {
                row.result_version
            };
            let replay_version = next_event_replay_version(previous_state_version, "redo create")?;
            apply_event_snapshot(conn, project_id, &snap, Some(replay_version), true)?;
            if legacy_snapshot || previous_state_version == 0 {
                normalize_legacy_event_journal_chain(
                    conn,
                    project_id,
                    &row.entity_id,
                    previous_state_version,
                )?;
            }
            advance_event_journal_state_token(
                conn,
                project_id,
                &row.entity_id,
                previous_state_version,
                replay_version,
            )
        }
        "delete" => {
            let before: Value = serde_json::from_str(
                row.before_json
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("apply event delete: missing before_json"))?,
            )?;
            let legacy_snapshot = event_snapshot_is_legacy_occ(&before);
            let expected_version = if legacy_snapshot {
                normalize_legacy_event_journal_chain(conn, project_id, &row.entity_id, 0)?;
                0
            } else {
                row.base_version
            };
            delete_event_cascade(conn, project_id, &row.entity_id, Some(expected_version))?;
            sync_replayed_event_removals(conn, project_id, std::slice::from_ref(&row.entity_id))
        }
        "update" => {
            let after = row
                .after_json
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("apply event update: missing after_json"))?;
            let snap: Value = serde_json::from_str(after)?;
            replay_event_update_snapshot(conn, project_id, row, &snap, "redo")
        }
        other => anyhow::bail!("apply event: unsupported op_kind '{other}'"),
    }
}

fn codex_not_found_message(codex_id: &str, project_id: &str) -> String {
    format!("codex entry '{codex_id}' not found in project '{project_id}'")
}

/// Verify a codex entry belongs to `project_id`; bail otherwise. Prevents a
/// caller (AI agent / MCP / renderer) from planting a cross-project row in
/// `event_participants` — a project-A event pointing at a project-B codex entry.
/// Mirrors the scope guard already enforced by `agent_scene_event_mutate_impl`
/// and `agent_event_relation_mutate_impl` for their FK targets.
fn ensure_codex_in_project(
    conn: &rusqlite::Connection,
    project_id: &str,
    codex_id: &str,
) -> anyhow::Result<()> {
    let ok: i64 = conn.query_row(
        "SELECT COUNT(*) FROM codex_entries WHERE id = ?1 AND project_id = ?2",
        rusqlite::params![codex_id, project_id],
        |r| r.get(0),
    )?;
    if ok == 0 {
        anyhow::bail!("{}", codex_not_found_message(codex_id, project_id));
    }
    Ok(())
}

pub(crate) fn ensure_codex_referenceable(
    conn: &rusqlite::Connection,
    project_id: &str,
    codex_id: &str,
    surface: Option<&str>,
) -> anyhow::Result<()> {
    ensure_codex_in_project(conn, project_id, codex_id)?;
    if surface == Some("mcp") {
        let hidden_sql = codex_entry_hidden_for_surface_sql(Some("mcp"));
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM codex_entries c WHERE c.id = ?1 AND c.project_id = ?2 AND ({hidden_sql}))"
        );
        let hidden: bool = conn.query_row(
            &sql,
            rusqlite::params![codex_id, project_id],
            |row| row.get(0),
        )?;
        if hidden {
            anyhow::bail!("{}", codex_not_found_message(codex_id, project_id));
        }
    }
    Ok(())
}

/// Verify `scene_id` is a scene tree-node (`node_type = 'scene'`) belonging to
/// `project_id`; bail otherwise. Prevents a caller from planting a cross-project
/// row in `scene_events` — a project-A event linked to a project-B scene — and
/// from anchoring an event on a folder or other non-scene node of the same
/// project. Mirrors `agent_scene_event_mutate_impl`'s guard.
pub(crate) fn ensure_scene_in_project(
    conn: &rusqlite::Connection,
    project_id: &str,
    scene_id: &str,
) -> anyhow::Result<()> {
    let ok: i64 = conn.query_row(
        "SELECT COUNT(*) FROM tree_nodes WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
        rusqlite::params![scene_id, project_id],
        |r| r.get(0),
    )?;
    if ok == 0 {
        anyhow::bail!("scene '{scene_id}' not found in project '{project_id}'");
    }
    Ok(())
}

/// Keep the MCP project-scope check inside the Native transaction so a
/// concurrent row change cannot race the tool-layer preflight.
fn ensure_event_writable_for_surface(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_id: &str,
    surface: Option<&str>,
) -> anyhow::Result<()> {
    if surface != Some("mcp") {
        return Ok(());
    }
    let visible: i64 = conn.query_row(
        "SELECT COUNT(*) FROM events WHERE id = ?1 AND project_id = ?2",
        rusqlite::params![event_id, project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        visible == 1,
        "event '{event_id}' not found in project '{project_id}'"
    );
    Ok(())
}

pub(crate) fn validate_event_create_request(
    payload: &AgentEventCreatePayload,
) -> anyhow::Result<()> {
    if payload.secret == Some(true) {
        anyhow::bail!("secret is no longer supported: events cannot be hidden from the AI");
    }
    anyhow::ensure!(
        !payload.request_id.trim().is_empty(),
        "requestId must not be empty"
    );
    Ok(())
}

pub(crate) struct EventCreateDefaults {
    pub(crate) title: String,
    pub(crate) precision: String,
    pub(crate) kind: String,
    pub(crate) start_granularity: String,
    pub(crate) end_granularity: String,
    pub(crate) participants: Vec<String>,
    pub(crate) scene_ids: Vec<String>,
    pub(crate) reveal_scene_id: Option<String>,
}

pub(crate) fn resolve_event_create_defaults(
    payload: &AgentEventCreatePayload,
) -> EventCreateDefaults {
    let title = payload.title.clone().unwrap_or_default();
    let precision = payload
        .precision
        .clone()
        .unwrap_or_else(|| "exact".to_string());
    let kind = payload
        .kind
        .clone()
        .unwrap_or_else(|| "generic".to_string());
    let start_granularity = resolve_chronicle_granularity(
        payload.start_granularity.as_deref(),
        "none",
        payload.start_time.is_some(),
        payload.start_minute.is_some(),
    )
    .to_string();
    let end_granularity = resolve_chronicle_granularity(
        payload.end_granularity.as_deref(),
        "none",
        payload.end_time.is_some(),
        payload.end_minute.is_some(),
    )
    .to_string();
    let participants = payload.participant_codex_ids.clone().unwrap_or_default();
    let scene_ids = payload.scene_ids.clone().unwrap_or_default();
    // 空文字の reveal は NULL（自動導出/恒久秘匿）に正規化。
    let reveal_scene_id = payload.reveal_scene_id.clone().filter(|s| !s.is_empty());
    EventCreateDefaults {
        title,
        precision,
        kind,
        start_granularity,
        end_granularity,
        participants,
        scene_ids,
        reveal_scene_id,
    }
}

/// Inputs for the shared in-transaction event create primitive.
/// Used by both `agent_event_create_impl` and narrative commit apply.
#[derive(Debug, Clone)]
pub(crate) struct EventCreateTxInput<'a> {
    pub project_id: &'a str,
    pub session_id: &'a str,
    pub surface: Option<&'a str>,
    pub event_id: &'a str,
    pub undo_id: &'a str,
    pub event_uid: &'a str,
    pub title: &'a str,
    pub note: Option<&'a str>,
    pub detail: Option<&'a str>,
    pub ordinal: &'a str,
    pub primary_codex_id: Option<&'a str>,
    pub lane_group: Option<&'a str>,
    pub location_codex_id: Option<&'a str>,
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub start_minute: Option<i64>,
    pub end_minute: Option<i64>,
    pub start_granularity: &'a str,
    pub end_granularity: &'a str,
    pub precision: &'a str,
    pub kind: &'a str,
    pub secret: bool,
    pub reveal_scene_id: Option<&'a str>,
    pub participants: &'a [String],
    pub scene_ids: &'a [String],
    pub request_hash: Option<&'a str>,
    pub now: &'a str,
    pub timestamp: i64,
    pub write_undo_journal: bool,
    pub write_change_event: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct EventCreateTxResult {
    pub entity_id: String,
    pub version: i64,
    pub change_event_uid: String,
    pub undo_journal_id: String,
    pub after_snapshot: Value,
    pub canonical_event: AppendChangeEvent,
}

pub(crate) fn normalize_event_create_range(
    range: ChronicleDateRange<'_>,
) -> anyhow::Result<(ChronicleTimestamp<'_>, ChronicleTimestamp<'_>)> {
    let canonical_start = normalize_chronicle_timestamp(range.start);
    let canonical_end = normalize_chronicle_timestamp(range.end);
    validate_canonical_chronicle_date_range(ChronicleDateRange {
        start: canonical_start,
        end: canonical_end,
    })?;
    Ok((canonical_start, canonical_end))
}

/// Shared event-create body that runs inside a caller-owned transaction.
pub(crate) fn apply_event_create_in_tx(
    conn: &rusqlite::Connection,
    input: EventCreateTxInput<'_>,
) -> anyhow::Result<EventCreateTxResult> {
    let (canonical_start, canonical_end) = normalize_event_create_range(ChronicleDateRange {
        start: ChronicleTimestamp {
            day: input.start_time,
            minute: input.start_minute,
            granularity: input.start_granularity,
        },
        end: ChronicleTimestamp {
            day: input.end_time,
            minute: input.end_minute,
            granularity: input.end_granularity,
        },
    })?;
    if let Some(codex_id) = input.primary_codex_id {
        ensure_codex_referenceable(conn, input.project_id, codex_id, input.surface)?;
    }
    if let Some(codex_id) = input.location_codex_id {
        ensure_codex_referenceable(conn, input.project_id, codex_id, input.surface)?;
    }
    if let Some(scene_id) = input.reveal_scene_id {
        ensure_scene_in_project(conn, input.project_id, scene_id)?;
    }

    conn.execute(
        "INSERT INTO events
         (id, project_id, title, note, detail, ordinal, primary_codex_id,
          location_codex_id, start_time, end_time, start_minute, end_minute,
          start_granularity, end_granularity, precision, kind,
          secret, reveal_scene_id, lane_group, created_at, updated_at, version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?20, 1)",
        rusqlite::params![
            input.event_id,
            input.project_id,
            input.title,
            input.note,
            input.detail,
            input.ordinal,
            input.primary_codex_id,
            input.location_codex_id,
            canonical_start.day,
            canonical_end.day,
            canonical_start.minute,
            canonical_end.minute,
            input.start_granularity,
            input.end_granularity,
            input.precision,
            input.kind,
            input.secret,
            input.reveal_scene_id,
            input.lane_group,
            input.now,
        ],
    )?;

    for codex_id in input.participants {
        // Scope guard: reject participants from another project so the
        // event↔codex link can never cross the project boundary. The
        // transaction rolls back the already-inserted event row on bail.
        ensure_codex_referenceable(conn, input.project_id, codex_id, input.surface)?;
    }
    for scene_id in input.scene_ids {
        // Scope guard: reject scenes from another project and non-scene nodes
        // (see above).
        ensure_scene_in_project(conn, input.project_id, scene_id)?;
    }
    let participant_rows: Vec<(&str, Option<&str>)> = input
        .participants
        .iter()
        .map(|c| (c.as_str(), None))
        .collect();
    batch_insert_event_participants(conn, input.event_id, &participant_rows)?;
    let scene_id_refs: Vec<&str> = input.scene_ids.iter().map(String::as_str).collect();
    batch_insert_scene_events(conn, input.event_id, &scene_id_refs)?;

    let after_snapshot = collect_event_snapshot(conn, input.event_id)?;
    let after = after_snapshot.to_string();

    if input.write_undo_journal {
        insert_undo_journal_in_tx(
            conn,
            UndoJournalInsert {
                id: input.undo_id,
                project_id: input.project_id,
                surface: input.surface.unwrap_or("in-app-agent"),
                entity_kind: "event",
                entity_id: input.event_id,
                op_kind: "create",
                before_json: None,
                after_json: Some(&after),
                base_version: 0,
                result_version: 1,
                change_event_uid: Some(input.event_uid),
            },
        )?;
    }

    let mut change_payload = json!({ "title": input.title, "kind": input.kind });
    if let Some(request_hash) = input.request_hash {
        change_payload["requestHash"] = Value::String(request_hash.to_string());
    }
    let canonical_event = AppendChangeEvent {
        event_uid: input.event_uid.to_string(),
        scene_id: None,
        domain: "event".to_string(),
        op_type: "event.create".to_string(),
        entity_type: Some("event".to_string()),
        entity_id: Some(input.event_id.to_string()),
        payload: change_payload.to_string(),
        timestamp: input.timestamp,
    };
    if input.write_change_event {
        append_change_events_in_tx(
            conn,
            input.project_id,
            input.session_id,
            std::slice::from_ref(&canonical_event),
        )?;
    }

    Ok(EventCreateTxResult {
        entity_id: input.event_id.to_string(),
        version: 1,
        change_event_uid: input.event_uid.to_string(),
        undo_journal_id: input.undo_id.to_string(),
        after_snapshot,
        canonical_event,
    })
}

pub fn agent_event_create_impl(
    db: &Database,
    payload: AgentEventCreatePayload,
) -> anyhow::Result<Value> {
    agent_event_create_with_authority_impl(db, payload, None)
}

pub fn agent_event_create_with_authority_impl(
    db: &Database,
    payload: AgentEventCreatePayload,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    validate_event_create_request(&payload)?;
    if let Some(context) = renderer_context.as_ref() {
        validate_renderer_chronicle_context(&payload.request_id, context)?;
    }
    let request_hash = event_create_request_hash(&payload)?;
    let feed_request_id = payload.request_id.clone();
    let request_id = payload.request_id.clone();
    let event_id = payload
        .event_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let undo_id = request_id.clone();
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    let EventCreateDefaults {
        title,
        precision,
        kind,
        start_granularity,
        end_granularity,
        participants,
        scene_ids,
        reveal_scene_id,
    } = resolve_event_create_defaults(&payload);

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            if let Some(existing) = existing_request_result(
                conn,
                &request_id,
                &request_hash,
                "AGENT_EVENT_CREATE_IDEMPOTENCY_CONFLICT",
                payload.surface.as_deref(),
            )? {
                return Ok(existing);
            }
            // 再送は保存済みの結果を返す。日時の必須化（CED/1 の N3）は新しい作成にだけ当てる。
            require_event_date(payload.start_time, &start_granularity)?;
            let ordinal = match payload.ordinal.as_deref() {
                Some(ordinal) => ordinal.to_string(),
                None => crate::narrative_extraction::next_project_event_ordinal(
                    conn,
                    &payload.project_id,
                )?,
            };

            let created = apply_event_create_in_tx(
                conn,
                EventCreateTxInput {
                    project_id: &payload.project_id,
                    session_id: &payload.session_id,
                    surface: payload.surface.as_deref(),
                    event_id: &event_id,
                    undo_id: &undo_id,
                    event_uid: &event_uid,
                    title: &title,
                    note: payload.note.as_deref(),
                    detail: payload.detail.as_deref(),
                    ordinal: &ordinal,
                    primary_codex_id: payload.primary_codex_id.as_deref(),
                    lane_group: payload.lane_group.as_deref(),
                    location_codex_id: payload.location_codex_id.as_deref(),
                    start_time: payload.start_time,
                    end_time: payload.end_time,
                    start_minute: payload.start_minute,
                    end_minute: payload.end_minute,
                    start_granularity: &start_granularity,
                    end_granularity: &end_granularity,
                    precision: &precision,
                    kind: &kind,
                    secret: false,
                    reveal_scene_id: reveal_scene_id.as_deref(),
                    participants: &participants,
                    scene_ids: &scene_ids,
                    request_hash: Some(&request_hash),
                    now: &now,
                    timestamp,
                    write_undo_journal: true,
                    write_change_event: false,
                },
            )?;

            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                payload.surface.as_deref(),
                Some(&feed_request_id),
                &created.undo_journal_id,
                &created.canonical_event,
                None,
                renderer_context.as_ref(),
            )?;

            record_manual_event_fields(
                conn,
                &payload.project_id,
                &created.entity_id,
                payload.surface.as_deref(),
                EVENT_AUTHORITY_FIELDS,
                &now,
            )?;

            Ok(AgentWriteResult {
                entity_id: created.entity_id,
                version: created.version,
                change_event_uid: created.change_event_uid,
                undo_journal_id: created.undo_journal_id,
            })
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

/// surface ごとの「AI から伏せる人物」の判定（WHERE 句の断片。`codex_entries c` を指す）。
/// - アプリ内の AI（`in-app-agent`・省略時＝旧経路）は、Phase が場面ごとに解決されるので base の
///   `hidden` だけ。
/// - MCP は、場面を解決できないので、MCP の読み（`grimodex-mcp` の `CODEX_VISIBLE_WITHOUT_SCENE`）と
///   同じ条件の否定：base が許可値（always・mentioned・suppress）でない、または hidden でない
///   不明な値の override を持つ Phase がある。hidden の Phase はその内容だけを隠し、項目は
///   伏せない（DR-PHC-1・DR-PHC-5。MCP の読みで見える人物を、書き込みだけが伏せ続けない）。
/// - 未知の surface は、この判定を持たないので、従来どおり強い方（base が hidden、または hidden の
///   Phase がある）に倒す。
///
/// 作者の surface（`manual`・`import`）は、呼び出し側が判定しない。
pub(crate) fn codex_entry_hidden_for_surface_sql(surface: Option<&str>) -> &'static str {
    match surface {
        None | Some("in-app-agent") => "c.context_mode = 'hidden'",
        Some("mcp") => {
            "NOT COALESCE(c.context_mode IN ('always', 'mentioned', 'suppress'), 0) OR EXISTS (
                SELECT 1 FROM codex_entry_phases p
                WHERE p.entry_id = c.id
                  AND p.context_mode_override IS NOT NULL
                  AND p.context_mode_override NOT IN ('always', 'mentioned', 'suppress', 'hidden')
            )"
        }
        Some(_) => {
            "c.context_mode = 'hidden' OR EXISTS (
                SELECT 1 FROM codex_entry_phases p
                WHERE p.entry_id = c.id AND p.context_mode_override = 'hidden'
            )"
        }
    }
}

pub fn agent_event_update_impl(
    db: &Database,
    payload: AgentEventUpdatePayload,
) -> anyhow::Result<Value> {
    agent_event_update_with_request_impl(db, payload, None, None)
}

pub fn agent_event_update_with_request_impl(
    db: &Database,
    payload: AgentEventUpdatePayload,
    request_id: Option<&str>,
    mcp_exemption: Option<&EventWriteExemption<'_>>,
) -> anyhow::Result<Value> {
    agent_event_update_with_request_and_authority_impl(
        db,
        payload,
        request_id,
        None,
        mcp_exemption,
        AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED,
    )
}

pub fn agent_event_update_with_authority_impl(
    db: &Database,
    payload: AgentEventUpdatePayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    let request_id = context.request_id.clone();
    agent_event_update_with_request_and_authority_impl(
        db,
        payload,
        Some(&request_id),
        Some(context),
        None,
        AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED,
    )
}

struct CurrentChronicleRange {
    version: i64,
    start_time: Option<i64>,
    end_time: Option<i64>,
    start_minute: Option<i64>,
    end_minute: Option<i64>,
    start_granularity: String,
    end_granularity: String,
    precision: String,
}

struct EventUpdateFields {
    sets: Vec<String>,
    params: Vec<Box<dyn rusqlite::types::ToSql>>,
    param_idx: usize,
    fields: Vec<&'static str>,
    authority_paths: Vec<String>,
    changed_values: Vec<Value>,
    planned: Vec<(String, Value)>,
}

fn derive_event_update_fields(
    payload: &AgentEventUpdatePayload,
    current: &CurrentChronicleRange,
    canonical: ChronicleDateRange<'_>,
    touches_chronicle_date: bool,
    repair: Option<crate::chronicle_date_migration::DateRepair>,
) -> anyhow::Result<EventUpdateFields> {
    derive_event_update_fields_with_snapshot(
        payload,
        current,
        canonical,
        touches_chronicle_date,
        repair,
        None,
    )
}

fn derive_event_update_fields_with_snapshot(
    payload: &AgentEventUpdatePayload,
    current: &CurrentChronicleRange,
    canonical: ChronicleDateRange<'_>,
    touches_chronicle_date: bool,
    repair: Option<crate::chronicle_date_migration::DateRepair>,
    stored: Option<&Value>,
) -> anyhow::Result<EventUpdateFields> {
    use rusqlite::types::Value as SqlValue;

    let ChronicleDateRange {
        start: canonical_start,
        end: canonical_end,
    } = canonical;
    let mut sets = vec!["updated_at = ?1".to_string(), "version = ?2".to_string()];
    let mut params: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
    let mut param_idx = 3;
    let mut fields: Vec<&'static str> = Vec::new();
    let mut changed_values = Vec::new();
    let mut set_field = |column: &str, field: &'static str, value: SqlValue, inline_null: bool| {
        if let Some(stored) = stored {
            let new = match &value {
                SqlValue::Null => Value::Null,
                SqlValue::Text(v) => json!(v),
                SqlValue::Integer(v) => json!(v),
                _ => unreachable!("event updates use only integer, text and NULL"),
            };
            if stored.get(field) == Some(&new) {
                return;
            }
            changed_values.push(new);
        }

        if inline_null && value == SqlValue::Null {
            sets.push(format!("{column} = NULL"));
        } else {
            sets.push(format!("{column} = ?{param_idx}"));
            params.push(Box::new(value));
            param_idx += 1;
        }
        fields.push(field);
    };

    for (column, field, value) in [
        ("title", "title", payload.title.as_deref()),
        ("note", "note", payload.note.as_deref()),
        ("detail", "detail", payload.detail.as_deref()),
        ("ordinal", "ordinal", payload.ordinal.as_deref()),
    ] {
        if let Some(value) = value {
            set_field(column, field, SqlValue::Text(value.to_owned()), false);
        }
    }
    for (column, field, value) in [
        (
            "primary_codex_id",
            "primaryCodexId",
            payload.primary_codex_id.as_deref(),
        ),
        ("lane_group", "laneGroup", payload.lane_group.as_deref()),
        (
            "location_codex_id",
            "locationCodexId",
            payload.location_codex_id.as_deref(),
        ),
    ] {
        if let Some(value) = value {
            let value = if value.is_empty() {
                SqlValue::Null
            } else {
                SqlValue::Text(value.to_owned())
            };
            set_field(column, field, value, false);
        }
    }
    if touches_chronicle_date || repair.is_some() {
        for (column, field, value, previous) in [
            (
                "start_time",
                "startTime",
                canonical_start.day,
                current.start_time,
            ),
            ("end_time", "endTime", canonical_end.day, current.end_time),
            (
                "start_minute",
                "startMinute",
                canonical_start.minute,
                current.start_minute,
            ),
            (
                "end_minute",
                "endMinute",
                canonical_end.minute,
                current.end_minute,
            ),
        ] {
            if value != previous {
                set_field(
                    column,
                    field,
                    value.map_or(SqlValue::Null, SqlValue::Integer),
                    true,
                );
            }
        }
    }
    if payload.start_granularity.is_some()
        || canonical_start.granularity != current.start_granularity
    {
        set_field(
            "start_granularity",
            "startGranularity",
            SqlValue::Text(canonical_start.granularity.to_owned()),
            false,
        );
    }
    if payload.end_granularity.is_some() || canonical_end.granularity != current.end_granularity {
        set_field(
            "end_granularity",
            "endGranularity",
            SqlValue::Text(canonical_end.granularity.to_owned()),
            false,
        );
    }
    if let Some(v) = repair
        .and_then(|repair| repair.precision())
        .or(payload.precision.as_deref())
    {
        set_field(
            "precision",
            "precision",
            SqlValue::Text(v.to_owned()),
            false,
        );
    }
    if let Some(ref v) = payload.kind {
        set_field("kind", "kind", SqlValue::Text(v.clone()), false);
    }
    if let Some(ref v) = payload.reveal_scene_id {
        let value = if v.is_empty() {
            SqlValue::Null
        } else {
            SqlValue::Text(v.clone())
        };
        set_field("reveal_scene_id", "revealSceneId", value, false);
    }

    let mut authority_paths = fields
        .iter()
        .map(|field| {
            authority_path_for_field("event", field, EVENT_AUTHORITY_FIELDS)
                .map(str::to_string)
                .ok_or_else(|| {
                    anyhow::anyhow!("event update derived an unknown authority field '{field}'")
                })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    // Date repairs still write these values after removing them from authority checks.
    let planned = if stored.is_some() {
        authority_paths
            .iter()
            .cloned()
            .zip(changed_values.iter().cloned())
            .collect()
    } else {
        Vec::new()
    };
    if repair.is_some() {
        let is_authority_path =
            |path: &String| !crate::narrative_extraction::TEMPORAL_FIELD_PATHS.contains(&path.as_str());
        changed_values = authority_paths
            .iter()
            .zip(changed_values)
            .filter_map(|(path, value)| is_authority_path(path).then_some(value))
            .collect();
        authority_paths.retain(is_authority_path);
    }

    Ok(EventUpdateFields {
        sets,
        params,
        param_idx,
        fields,
        authority_paths,
        changed_values,
        planned,
    })
}

fn load_current_chronicle_range(
    conn: &rusqlite::Connection,
    project_id: &str,
    event_id: &str,
) -> anyhow::Result<Option<CurrentChronicleRange>> {
    Ok(conn
        .query_row(
            "SELECT version, start_time, end_time, start_minute, end_minute,
                    start_granularity, end_granularity, precision
             FROM events WHERE id = ?1 AND project_id = ?2",
            rusqlite::params![event_id, project_id],
            |row| {
                Ok(CurrentChronicleRange {
                    version: row.get(0)?,
                    start_time: row.get(1)?,
                    end_time: row.get(2)?,
                    start_minute: row.get(3)?,
                    end_minute: row.get(4)?,
                    start_granularity: row.get(5)?,
                    end_granularity: row.get(6)?,
                    precision: row.get(7)?,
                })
            },
        )
        .optional()?)
}

fn prepare_event_update_range<'a>(
    conn: &rusqlite::Connection,
    payload: &'a AgentEventUpdatePayload,
    current: &'a CurrentChronicleRange,
    repair_forward: bool,
) -> anyhow::Result<(
    ChronicleDateRange<'a>,
    bool,
    Option<crate::chronicle_date_migration::DateRepair>,
)> {
    let start_granularity = resolve_chronicle_granularity(
        payload.start_granularity.as_deref(),
        &current.start_granularity,
        payload.start_time.is_some() && payload.start_time != current.start_time,
        payload.start_minute.is_some() && payload.start_minute != current.start_minute,
    );
    let end_granularity = resolve_chronicle_granularity(
        payload.end_granularity.as_deref(),
        &current.end_granularity,
        payload.end_time.is_some() && payload.end_time != current.end_time,
        payload.end_minute.is_some() && payload.end_minute != current.end_minute,
    );
    let merged_start = ChronicleTimestamp {
        day: payload.start_time.or(current.start_time),
        minute: payload.start_minute.or(current.start_minute),
        granularity: start_granularity,
    };
    let merged_end = ChronicleTimestamp {
        day: payload.end_time.or(current.end_time),
        minute: payload.end_minute.or(current.end_minute),
        granularity: end_granularity,
    };
    let touches_chronicle_date = merged_start.day != current.start_time
        || merged_start.minute != current.start_minute
        || merged_start.granularity != current.start_granularity
        || merged_end.day != current.end_time
        || merged_end.minute != current.end_minute
        || merged_end.granularity != current.end_granularity;
    let repair = if repair_forward {
        crate::chronicle_date_migration::date_repair_if_needed(
            conn,
            &payload.project_id,
            &payload.event_id,
            touches_chronicle_date,
            merged_start,
            payload.precision.as_deref(),
            &current.precision,
        )?
    } else {
        None
    };
    let (canonical_start, canonical_end) = if let Some(repair) = repair {
        let range = repair.range(merged_end);
        (range.start, range.end)
    } else if touches_chronicle_date {
        require_event_date(merged_start.day, merged_start.granularity)?;
        let start = normalize_chronicle_timestamp(merged_start);
        let end = normalize_chronicle_timestamp(merged_end);
        validate_canonical_chronicle_date_range(ChronicleDateRange { start, end })?;
        (start, end)
    } else {
        // Legacy rows may carry a minute at a coarse granularity. An
        // unrelated update must not wedge them, but still retains the
        // established range/minute safety checks.
        if require_event_date(merged_start.day, merged_start.granularity).is_ok() {
            validate_chronicle_date_range(ChronicleDateRange {
                start: merged_start,
                end: merged_end,
            })?;
        }
        (merged_start, merged_end)
    };
    Ok((
        ChronicleDateRange {
            start: canonical_start,
            end: canonical_end,
        },
        touches_chronicle_date,
        repair,
    ))
}

pub(crate) fn derive_changed_event_update_fields(
    conn: &rusqlite::Connection,
    payload: &AgentEventUpdatePayload,
    stored: &Value,
) -> anyhow::Result<Vec<(String, Value)>> {
    let current = load_current_chronicle_range(conn, &payload.project_id, &payload.event_id)?
        .ok_or_else(|| anyhow::anyhow!("event update snapshot has no event row"))?;
    validate_event_update_references(conn, payload)?;
    let (derived, _, _) = derive_interactive_event_update(conn, payload, &current, stored)?;
    Ok(derived
        .authority_paths
        .into_iter()
        .zip(derived.changed_values)
        .collect())
}

pub(crate) struct EventUpdatePreviewDerivation {
    pub(crate) authority_changes: Vec<(String, Value)>,
    pub(crate) planned: Vec<(String, Value)>,
}

pub(crate) fn derive_event_update_preview(
    conn: &rusqlite::Connection,
    payload: &AgentEventUpdatePayload,
    stored: &Value,
) -> anyhow::Result<EventUpdatePreviewDerivation> {
    let current = load_current_chronicle_range(conn, &payload.project_id, &payload.event_id)?
        .ok_or_else(|| anyhow::anyhow!("event update snapshot has no event row"))?;
    validate_event_update_references(conn, payload)?;
    let (derived, _, _) = derive_interactive_event_update(conn, payload, &current, stored)?;
    Ok(EventUpdatePreviewDerivation {
        authority_changes: derived
            .authority_paths
            .into_iter()
            .zip(derived.changed_values)
            .collect(),
        planned: derived.planned,
    })
}

fn derive_interactive_event_update<'a>(
    conn: &rusqlite::Connection,
    payload: &'a AgentEventUpdatePayload,
    current: &'a CurrentChronicleRange,
    stored: &Value,
) -> anyhow::Result<(
    EventUpdateFields,
    ChronicleDateRange<'a>,
    Option<crate::chronicle_date_migration::DateRepair>,
)> {
    let (range, touches_date, _) = prepare_event_update_range(conn, payload, current, false)?;
    let mut derived = derive_event_update_fields_with_snapshot(
        payload,
        current,
        range,
        touches_date,
        None,
        Some(stored),
    )?;

    // An empty patch must not initiate a legacy date repair.
    if !derived.fields.is_empty()
        && require_event_date(current.start_time, &current.start_granularity).is_err()
    {
        let (range, touches_date, repair) =
            prepare_event_update_range(conn, payload, current, true)?;
        if repair.is_some() {
            derived = derive_event_update_fields_with_snapshot(
                payload,
                current,
                range,
                touches_date,
                repair,
                Some(stored),
            )?;
            return Ok((derived, range, repair));
        }
    }
    Ok((derived, range, None))
}

fn validate_event_update_references(
    conn: &rusqlite::Connection,
    payload: &AgentEventUpdatePayload,
) -> anyhow::Result<()> {
    // Scalar FKs are globally keyed, so SQLite can prove existence but
    // not project ownership. Validate non-empty patch values before any
    // row, journal, or change-event mutation. Empty strings remain the
    // existing explicit "clear to NULL" convention.
    if let Some(codex_id) = payload.primary_codex_id.as_deref() {
        if !codex_id.is_empty() {
            ensure_codex_referenceable(
                conn,
                &payload.project_id,
                codex_id,
                payload.surface.as_deref(),
            )?;
        }
    }
    if let Some(codex_id) = payload.location_codex_id.as_deref() {
        if !codex_id.is_empty() {
            ensure_codex_referenceable(
                conn,
                &payload.project_id,
                codex_id,
                payload.surface.as_deref(),
            )?;
        }
    }
    if let Some(scene_id) = payload.reveal_scene_id.as_deref() {
        if !scene_id.is_empty() {
            ensure_scene_in_project(conn, &payload.project_id, scene_id)?;
        }
    }

    if !matches!(payload.surface.as_deref(), Some("manual" | "import"))
        && (payload.primary_codex_id.is_some() || payload.location_codex_id.is_some())
    {
        let (current_primary, current_location): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT primary_codex_id, location_codex_id
                 FROM events WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![payload.event_id, payload.project_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
        let hidden_sql = codex_entry_hidden_for_surface_sql(payload.surface.as_deref());
        let is_hidden = |codex_id: &str| -> anyhow::Result<bool> {
            let sql = format!(
                "SELECT EXISTS(
                    SELECT 1 FROM codex_entries c
                    WHERE c.id = ?1 AND c.project_id = ?2 AND ({hidden_sql})
                )"
            );
            Ok(conn.query_row(
                &sql,
                rusqlite::params![codex_id, payload.project_id],
                |row| row.get(0),
            )?)
        };
        if let (Some(requested), Some(current)) = (
            payload.primary_codex_id.as_deref(),
            current_primary.as_deref(),
        ) {
            let requested = (!requested.is_empty()).then_some(requested);
            if requested != Some(current) && is_hidden(current)? {
                anyhow::bail!("primaryCodexId cannot be changed on this event");
            }
        }
        if let (Some(requested), Some(current)) = (
            payload.location_codex_id.as_deref(),
            current_location.as_deref(),
        ) {
            let requested = (!requested.is_empty()).then_some(requested);
            if requested != Some(current) && is_hidden(current)? {
                anyhow::bail!("locationCodexId cannot be changed on this event");
            }
        }
    }
    Ok(())
}

const AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED: bool = false;

fn agent_event_update_with_request_and_authority_impl(
    db: &Database,
    payload: AgentEventUpdatePayload,
    request_id: Option<&str>,
    renderer_context: Option<RendererCanonicalWriteContext>,
    mcp_exemption: Option<&EventWriteExemption<'_>>,
    approval_enabled: bool,
) -> anyhow::Result<Value> {
    let approval = payload.human_approval.as_ref();
    anyhow::ensure!(
        approval_enabled || approval.is_none(),
        "NEX_FIELD_AUTHORITY_DENIED: event update approval is closed"
    );
    if payload.secret.is_some() {
        anyhow::bail!("secret is no longer supported: events cannot be hidden from the AI");
    }
    if let Some(context) = renderer_context.as_ref() {
        let request_id = request_id.ok_or_else(|| anyhow::anyhow!("requestId is required"))?;
        validate_renderer_chronicle_context(request_id, context)?;
    }
    let is_interactive = renderer_context
        .as_ref()
        .is_some_and(|context| context.authority_route == "interactive-agent-command");
    let is_mcp = renderer_context.is_none() && payload.surface.as_deref() == Some("mcp");
    anyhow::ensure!(
        mcp_exemption.is_none_or(|exemption| {
            is_mcp && exemption.matches_mcp_project(&payload.project_id)
        }),
        "NEX_FIELD_AUTHORITY_DENIED: MCP event update exemption binding mismatch"
    );

    let request_hash = request_id
        .map(|_| event_update_request_hash(&payload))
        .transpose()?;
    let request = request_hash
        .as_deref()
        .map(|payload_hash| IdempotencyRequest {
            domain: "agent_event_update",
            request_id,
            payload_hash,
            conflict_marker: "AGENT_EVENT_UPDATE_IDEMPOTENCY_CONFLICT",
        });
    let undo_id = request_id
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            if let Some(approval) = approval {
                let tool_call_id = renderer_context
                    .as_ref()
                    .and_then(|context| context.provenance.as_ref())
                    .and_then(|provenance| provenance.tool_call_id.as_deref());
                anyhow::ensure!(
                    is_interactive
                        && matches!(payload.surface.as_deref(), None | Some("in-app-agent"))
                        && !approval.approval_id.trim().is_empty()
                        && !approval.tool_call_id.trim().is_empty()
                        && tool_call_id == Some(approval.tool_call_id.as_str())
                        && approval.operation == "event.update"
                        && approval.project_id == payload.project_id
                        && approval.event_id == payload.event_id,
                    "NEX_FIELD_AUTHORITY_DENIED: event update approval binding mismatch"
                );
            }
            if let Some(request) = request.as_ref() {
                if let Some(existing) = load_idempotent_response(conn, request)? {
                    ensure_mcp_replay_surface(
                        conn,
                        &existing,
                        payload.surface.as_deref(),
                        request.conflict_marker,
                    )?;
                    return serde_json::from_value(existing).map_err(Into::into);
                }
            }
            ensure_event_writable_for_surface(
                conn,
                &payload.project_id,
                &payload.event_id,
                payload.surface.as_deref(),
            )?;
            let current = load_current_chronicle_range(conn, &payload.project_id, &payload.event_id)?;
            let Some(current) = current else {
                anyhow::ensure!(
                    approval.is_none(),
                    "NEX_FIELD_AUTHORITY_DENIED: event update approval target not found"
                );
                anyhow::bail!(
                    "event '{}' not found in project '{}'",
                    payload.event_id,
                    payload.project_id
                );
            };
            let base_version = payload.base_version;
            if current.version != base_version {
                anyhow::ensure!(
                    approval.is_none(),
                    "NEX_APPROVAL_STALE: event update base version changed"
                );
                anyhow::bail!(
                    "event '{}' version conflict: expected {}, found {}",
                    payload.event_id,
                    base_version,
                    current.version
                );
            }
            let before = collect_event_snapshot(conn, &payload.event_id)?;
            if let Some(approval) = approval {
                anyhow::ensure!(
                    current.version == approval.event_version
                        && event_snapshot_fingerprint(&before)? == approval.event_fingerprint,
                    "NEX_APPROVAL_STALE: event update version or fingerprint changed"
                );
            }
            let stored = &before["eventData"];
            let (derived, canonical, repair) = if is_interactive {
                validate_event_update_references(conn, &payload)?;
                derive_interactive_event_update(conn, &payload, &current, stored)?
            } else {
                let (canonical, touches_date, repair) = prepare_event_update_range(
                    conn,
                    &payload,
                    &current,
                    is_forward_chronicle_edit(renderer_context.as_ref()),
                )?;
                validate_event_update_references(conn, &payload)?;
                let derived = if is_mcp {
                    derive_event_update_fields_with_snapshot(
                        &payload, &current, canonical, touches_date, repair, Some(stored),
                    )?
                } else {
                    derive_event_update_fields(&payload, &current, canonical, touches_date, repair)?
                };
                (derived, canonical, repair)
            };
            let ChronicleDateRange {
                start: canonical_start,
                end: canonical_end,
            } = canonical;
            let result_version = base_version + 1;

            let EventUpdateFields {
                sets,
                params: field_params,
                param_idx,
                fields,
                authority_paths,
                ..
            } = derived;
            if payload.surface.as_deref() == Some("mcp")
                && authority_paths.is_empty()
                && !(repair.is_some()
                    && (payload.precision.is_some()
                        || payload.start_granularity.is_some()
                        || payload.end_granularity.is_some()
                        || payload.start_time.is_some()
                        || payload.end_time.is_some()
                        || payload.start_minute.is_some()
                        || payload.end_minute.is_some()))
            {
                anyhow::bail!("NEX_EVENT_UPDATE_NO_CHANGE: event update must change at least one field");
            }
            if is_interactive && fields.is_empty() {
                anyhow::ensure!(
                    approval.is_none(),
                    "NEX_FIELD_AUTHORITY_DENIED: approved event update must touch a field"
                );
                anyhow::bail!("NEX_EVENT_UPDATE_NO_CHANGE: event update must change at least one field");
            }
            // An MCP call without an exemption (an all-projects connection) is refused on the
            // same author fields, including the reveal Scene of an author event (F1, M2).
            let (approved, mcp_override_paths) = if is_interactive
                || mcp_exemption.is_some()
                || payload.surface.as_deref() == Some("mcp")
            {
                let touched: Vec<_> = authority_paths
                    .iter()
                    .map(|path| AgentEventWriteProbeField {
                        event_id: payload.event_id.clone(),
                        path: path.clone(),
                    })
                    .collect();
                let Some((required, _)) = event_write_approval_fields(
                    conn, &payload.project_id, &payload.event_id, &touched, true,
                )? else {
                    anyhow::bail!("NEX_FIELD_AUTHORITY_DENIED: event update touches a locked field");
                };
                if let Some(approval) = approval {
                    anyhow::ensure!(
                        required.iter().all(|field| approval.approved_paths.contains(field))
                            && approval.approved_paths.iter().all(|field| touched.contains(field)),
                        "NEX_FIELD_AUTHORITY_DENIED: event update approval does not cover the required fields"
                    );
                    (Some(EventWriteExemption::Approved(approval)), Vec::new())
                } else if mcp_exemption.is_some() {
                    let paths = required.into_iter().map(|field| field.path).collect();
                    (None, paths)
                } else {
                    anyhow::ensure!(
                        required.is_empty(),
                        "NEX_FIELD_AUTHORITY_DENIED: event update touches a human-owned field"
                    );
                    (None, Vec::new())
                }
            } else {
                (None, Vec::new())
            };
            let exemption = approved
                .as_ref()
                .or(mcp_exemption)
                .map(|exemption| EventFieldOverride {
                    exemption,
                    mcp_paths: &mcp_override_paths,
                });
            if is_interactive || exemption.is_some() {
                validate_or_record_agent_field_authority_for_entity(
                    conn, &payload.project_id, "event", &payload.event_id, &authority_paths,
                    &now, AgentFieldAuthorityAction::Validate { check_legacy_value: true },
                    exemption.as_ref(),
                )?;
            } else {
                preflight_agent_field_authority(
                    conn, &payload.project_id, "event", &payload.event_id, &authority_paths,
                    &now, payload.surface.as_deref(), renderer_context.as_ref(),
                )?;
            }

            let sql = format!(
                "UPDATE events SET {} WHERE id = ?{param_idx} AND project_id = ?{} AND version = ?{}",
                sets.join(", "),
                param_idx + 1,
                param_idx + 2
            );
            let mut params: Vec<Box<dyn rusqlite::types::ToSql>> =
                vec![Box::new(now.clone()), Box::new(result_version)];
            params.extend(field_params);
            params.push(Box::new(payload.event_id.clone()));
            params.push(Box::new(payload.project_id.clone()));
            params.push(Box::new(base_version));

            let updated = conn.execute(
                &sql,
                rusqlite::params_from_iter(params.iter().map(|p| p as &dyn rusqlite::types::ToSql)),
            )?;
            if updated == 0 {
                anyhow::bail!(
                    "event '{}' version conflict: expected {}",
                    payload.event_id,
                    base_version
                );
            }

            let after = collect_event_snapshot(conn, &payload.event_id)?.to_string();

            insert_undo_journal_in_tx(
                conn,
                UndoJournalInsert {
                    id: &undo_id,
                    project_id: &payload.project_id,
                    surface: payload.surface.as_deref().unwrap_or("in-app-agent"),
                    entity_kind: "event",
                    entity_id: &payload.event_id,
                    op_kind: "update",
                    before_json: Some(&before.to_string()),
                    after_json: Some(&after),
                    base_version,
                    result_version,
                    change_event_uid: Some(&event_uid),
                },
            )?;

            let mut canonical_payload = json!({ "fields": fields });
            if !mcp_override_paths.is_empty() {
                canonical_payload["humanFieldOverride"] = json!("mcp-no-approval");
                canonical_payload["paths"] = json!(mcp_override_paths);
            }
            let canonical_event = AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "event".to_string(),
                op_type: "event.update".to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(payload.event_id.clone()),
                payload: canonical_payload.to_string(),
                timestamp,
            };
            let append_change = || {
                append_agent_forward_change_result_in_tx(
                    conn,
                    &payload.project_id,
                    &payload.session_id,
                    payload.surface.as_deref(),
                    request_id,
                    &undo_id,
                    &canonical_event,
                    None,
                    renderer_context.as_ref(),
                    (is_interactive || is_mcp || repair.is_some())
                        .then_some(authority_paths.as_slice()),
                    exemption.as_ref(),
                )
            };
            match (approval, renderer_context.as_ref()) {
                (Some(approval), Some(context)) => {
                    // 検証を通った承認だけを、Native が文脈に足す。renderer の文脈は型を通すので、
                    // この欄を持ち込めない。変更記録の最後の段が authorityEvidence に写す（R1）。
                    let mut authority = serde_json::to_value(context)?;
                    authority[crate::change_events::NATIVE_HUMAN_APPROVAL_KEY] = json!({
                        "approvalId": approval.approval_id,
                        "approvedPaths": approval.approved_paths,
                        "approvedAt": approval.approved_at,
                        "eventFingerprint": approval.event_fingerprint,
                        "eventVersion": approval.event_version,
                    });
                    crate::change_events::with_renderer_authority_context(authority, append_change)?;
                }
                _ => {
                    append_change()?;
                }
            }

            if let Some(repair) = repair {
                repair.record_authority(conn, &payload.project_id, &payload.event_id, &now)?;
            }
            if payload.surface.as_deref() == Some("manual") {
                // Keep existing manual ownership behavior outside generated or explicitly locked dates.
                let mut protected = std::collections::HashSet::new();
                if repair.is_none() {
                    let mut stmt = conn.prepare(
                        "SELECT field_path FROM narrative_field_authority WHERE project_id = ?1
                         AND entity_kind = 'event' AND entity_id = ?2 AND (owner_kind = 'system' OR explicit_lock = 1)",
                    )?;
                    protected = stmt.query_map(rusqlite::params![payload.project_id, payload.event_id],
                        |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<_>>()?;
                }
                let manual_paths: Vec<_> = EVENT_AUTHORITY_FIELDS.iter().copied()
                    .filter(|path| {
                        if !crate::narrative_extraction::TEMPORAL_FIELD_PATHS.contains(path) {
                            return true;
                        }
                        if repair.is_some() {
                            return false;
                        }
                        if !protected.contains(*path) {
                            return true;
                        }
                        match *path {
                            "/startGranularity" => canonical_start.granularity != current.start_granularity,
                            "/endGranularity" => canonical_end.granularity != current.end_granularity,
                            "/precision" => payload.precision.as_ref().is_some_and(|p| p != &current.precision),
                            _ => authority_paths.iter().any(|changed| changed.as_str() == *path),
                        }
                    })
                    .collect();
                record_manual_event_fields(conn, &payload.project_id, &payload.event_id,
                    payload.surface.as_deref(), &manual_paths, &now)?;
            }

            let response = AgentWriteResult {
                entity_id: payload.event_id.clone(),
                version: result_version,
                change_event_uid: event_uid,
                undo_journal_id: undo_id,
            };
            if let Some(request) = request.as_ref() {
                insert_idempotent_response(
                    conn,
                    request,
                    &payload.project_id,
                    &serde_json::to_value(&response)?,
                )?;
            }
            Ok(response)
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

pub fn agent_event_delete_impl(
    db: &Database,
    payload: AgentEventIdPayload,
) -> anyhow::Result<Value> {
    agent_event_delete_with_request_and_authority_impl(
        db, payload, None, None, RemovedVia::ScreenDelete,
    )
}

pub fn agent_event_delete_with_request_impl(
    db: &Database,
    payload: AgentEventIdPayload,
    request_id: Option<&str>,
) -> anyhow::Result<Value> {
    let via = if payload.surface.as_deref() == Some("mcp") {
        RemovedVia::McpDelete
    } else {
        RemovedVia::ScreenDelete
    };
    agent_event_delete_with_request_and_authority_impl(db, payload, request_id, None, via)
}

pub fn agent_event_delete_with_authority_impl(
    db: &Database,
    payload: AgentEventIdPayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    let request_id = context.request_id.clone();
    let via = if context.authority_route == "interactive-agent-command" {
        RemovedVia::AgentDelete
    } else {
        RemovedVia::ScreenDelete
    };
    agent_event_delete_with_request_and_authority_impl(
        db,
        payload,
        Some(&request_id),
        Some(context),
        via,
    )
}

fn agent_event_delete_with_request_and_authority_impl(
    db: &Database,
    payload: AgentEventIdPayload,
    request_id: Option<&str>,
    renderer_context: Option<RendererCanonicalWriteContext>,
    via: RemovedVia,
) -> anyhow::Result<Value> {
    if let Some(context) = renderer_context.as_ref() {
        let request_id = request_id.ok_or_else(|| anyhow::anyhow!("requestId is required"))?;
        validate_renderer_chronicle_context(request_id, context)?;
    }
    let request_hash = request_id
        .map(|_| event_delete_request_hash(&payload))
        .transpose()?;
    let request = request_hash
        .as_deref()
        .map(|payload_hash| IdempotencyRequest {
            domain: "agent_event_delete",
            request_id,
            payload_hash,
            conflict_marker: "AGENT_EVENT_DELETE_IDEMPOTENCY_CONFLICT",
        });
    let undo_id = request_id
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            if let Some(request) = request.as_ref() {
                if let Some(existing) = load_idempotent_response(conn, request)? {
                    ensure_mcp_replay_surface(
                        conn,
                        &existing,
                        payload.surface.as_deref(),
                        request.conflict_marker,
                    )?;
                    return serde_json::from_value(existing).map_err(Into::into);
                }
            }
            ensure_event_writable_for_surface(
                conn,
                &payload.project_id,
                &payload.event_id,
                payload.surface.as_deref(),
            )?;
            let current_version: i64 = conn
                .query_row(
                    "SELECT version FROM events WHERE id = ?1 AND project_id = ?2",
                    rusqlite::params![payload.event_id, payload.project_id],
                    |r| r.get(0),
                )
                .map_err(|_| {
                    anyhow::anyhow!(
                        "event '{}' not found in project '{}'",
                        payload.event_id,
                        payload.project_id
                    )
                })?;
            let base_version = payload.base_version;
            if current_version != base_version {
                anyhow::bail!(
                    "event '{}' version conflict: expected {}, found {}",
                    payload.event_id,
                    base_version,
                    current_version
                );
            }

            // Capture the full cascade snapshot BEFORE the DELETE fires the
            // ON DELETE CASCADE on participants / scene_events / relations.
            let before_value = collect_event_snapshot(conn, &payload.event_id)?;
            if let Some(expected) = payload.expected.as_ref() {
                let mismatches = event_delete_expected_mismatches(expected, &before_value)?;
                if !mismatches.is_empty() {
                    anyhow::bail!("event version conflict: {}", mismatches.join(", "));
                }
            }
            let title = before_value["eventData"]["title"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let related_event_ids = event_snapshot_related_ids(&before_value);
            let mut feed_event_ids = related_event_ids.clone();
            feed_event_ids.push(payload.event_id.clone());
            feed_event_ids.sort();
            feed_event_ids.dedup();
            let before_feed = feed_event_ids
                .iter()
                .map(|event_id| {
                    collect_event_snapshot(conn, event_id)
                        .map(|snapshot| (event_id.clone(), snapshot))
                })
                .collect::<anyhow::Result<std::collections::BTreeMap<_, _>>>()?;
            let before = before_value.to_string();

            let authority_paths = EVENT_AUTHORITY_FIELDS
                .iter()
                .map(|path| (*path).to_string())
                .collect::<Vec<_>>();
            preflight_agent_field_authority(
                conn,
                &payload.project_id,
                "event",
                &payload.event_id,
                &authority_paths,
                &now,
                payload.surface.as_deref(),
                renderer_context.as_ref(),
            )?;

            let deleted = conn.execute(
                "DELETE FROM events WHERE id = ?1 AND project_id = ?2 AND version = ?3",
                rusqlite::params![payload.event_id, payload.project_id, base_version],
            )?;
            if deleted == 0 {
                anyhow::bail!(
                    "event '{}' version conflict: expected {}",
                    payload.event_id,
                    base_version
                );
            }

            append_event_existence_decisions_in_tx(
                conn,
                &payload.project_id,
                EventExistenceChange::Removed {
                    event_ids: std::slice::from_ref(&payload.event_id),
                    via,
                },
            )?;

            let after_feed = feed_event_ids
                .iter()
                .map(|event_id| {
                    collect_event_snapshot_optional(conn, &payload.project_id, event_id)
                        .map(|snapshot| (event_id.clone(), snapshot))
                })
                .collect::<anyhow::Result<std::collections::BTreeMap<_, _>>>()?;
            let narrative_events = feed_event_ids
                .iter()
                .map(|event_id| {
                    let is_deleted_root = event_id == &payload.event_id;
                    chronicle_event_transition_input(
                        event_id,
                        before_feed.get(event_id),
                        after_feed.get(event_id).and_then(Option::as_ref),
                        if is_deleted_root {
                            "metadata"
                        } else {
                            "association"
                        },
                        if is_deleted_root {
                            vec!["/".to_string()]
                        } else {
                            vec!["/relations".to_string()]
                        },
                        false,
                    )
                })
                .collect::<anyhow::Result<Vec<_>>>()?;

            insert_undo_journal_in_tx(
                conn,
                UndoJournalInsert {
                    id: &undo_id,
                    project_id: &payload.project_id,
                    surface: payload.surface.as_deref().unwrap_or("in-app-agent"),
                    entity_kind: "event",
                    entity_id: &payload.event_id,
                    op_kind: "delete",
                    before_json: Some(&before),
                    after_json: None,
                    base_version,
                    result_version: 0,
                    change_event_uid: Some(&event_uid),
                },
            )?;

            let canonical_event = AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "event".to_string(),
                op_type: "event.delete".to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(payload.event_id.clone()),
                payload: json!({
                    "title": title,
                    "relatedEventIds": related_event_ids,
                })
                .to_string(),
                timestamp,
            };
            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                payload.surface.as_deref(),
                request_id,
                &undo_id,
                &canonical_event,
                Some(narrative_events),
                renderer_context.as_ref(),
            )?;

            record_manual_event_fields(
                conn,
                &payload.project_id,
                &payload.event_id,
                payload.surface.as_deref(),
                EVENT_AUTHORITY_FIELDS,
                &now,
            )?;

            let response = AgentWriteResult {
                entity_id: payload.event_id.clone(),
                version: 0,
                change_event_uid: event_uid,
                undo_journal_id: undo_id,
            };
            if let Some(request) = request.as_ref() {
                insert_idempotent_response(
                    conn,
                    request,
                    &payload.project_id,
                    &serde_json::to_value(&response)?,
                )?;
            }
            Ok(response)
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

pub fn agent_event_set_participants_impl(
    db: &Database,
    payload: AgentEventParticipantsPayload,
) -> anyhow::Result<Value> {
    agent_event_set_participants_with_request_impl(db, payload, None)
}

pub fn agent_event_set_participants_with_request_impl(
    db: &Database,
    payload: AgentEventParticipantsPayload,
    request_id: Option<&str>,
) -> anyhow::Result<Value> {
    agent_event_set_participants_with_request_and_authority_impl(db, payload, request_id, None)
}

pub fn agent_event_set_participants_with_authority_impl(
    db: &Database,
    payload: AgentEventParticipantsPayload,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    let request_id = context.request_id.clone();
    agent_event_set_participants_with_request_and_authority_impl(
        db,
        payload,
        Some(&request_id),
        Some(context),
    )
}

pub(crate) fn read_retained_hidden_event_participants(
    conn: &rusqlite::Connection,
    payload: &AgentEventParticipantsPayload,
) -> anyhow::Result<Vec<(String, Option<String>)>> {
    // AI は、hidden を抜いた参加者の一覧を受け取る。MCP は Phase だけの hidden も読みで隠すため、
    // 参加者の置き換えでも残す。in-app は base が hidden の参加者だけを今までどおり残す。
    // 作者自身の操作（surface = manual〔画面の手動編集〕・import）は、hidden の参加者も含めて
    // 要求のとおりに置き換える（残すと、作者が hidden の参加者を外せない）。AI の surface
    // （in-app-agent・mcp・省略時の旧経路の互換）と、未知の surface は、hidden を守る側に倒す。
    let retains_hidden_participants =
        !matches!(payload.surface.as_deref(), Some("manual" | "import"));
    let hidden_participants = if retains_hidden_participants {
        let hidden_sql = codex_entry_hidden_for_surface_sql(payload.surface.as_deref());
        let sql = format!(
            "SELECT ep.codex_entry_id, ep.role
             FROM event_participants ep
             JOIN codex_entries c ON c.id = ep.codex_entry_id
             WHERE ep.event_id = ?1 AND c.project_id = ?2 AND ({hidden_sql})"
        );
        let mut statement = conn.prepare(&sql)?;
        let rows = statement.query_map(
            rusqlite::params![payload.event_id, payload.project_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    } else {
        Vec::new()
    };
    Ok(hidden_participants)
}

pub(crate) fn validate_event_participants_references(
    conn: &rusqlite::Connection,
    payload: &AgentEventParticipantsPayload,
) -> anyhow::Result<()> {
    if let Some(roles) = payload.participant_roles.as_ref() {
        anyhow::ensure!(
            roles.len() == payload.codex_entry_ids.len(),
            "participantRoles must align with codexEntryIds"
        );
    }
    for codex_id in &payload.codex_entry_ids {
        // Scope guard: the event is already confirmed in this project
        // above, but each participant must be too — otherwise a P1 event
        // could be linked to a P2 codex entry. Bail rolls back the tx.
        ensure_codex_referenceable(
            conn,
            &payload.project_id,
            codex_id,
            payload.surface.as_deref(),
        )?;
    }
    Ok(())
}

pub(crate) fn final_event_participant_rows<'a>(
    payload: &'a AgentEventParticipantsPayload,
    hidden_participants: &'a [(String, Option<String>)],
) -> Vec<(&'a str, Option<&'a str>)> {
    let mut requested_ids = std::collections::HashSet::new();
    // The primary key and INSERT OR IGNORE keep the first role for each requested ID.
    let mut participant_rows: Vec<(&str, Option<&str>)> = payload
        .codex_entry_ids
        .iter()
        .enumerate()
        .filter(|(_, codex_id)| requested_ids.insert(codex_id.as_str()))
        .map(|(index, codex_id)| {
            (
                codex_id.as_str(),
                payload
                    .participant_roles
                    .as_ref()
                    .and_then(|roles| roles.get(index))
                    .and_then(Option::as_deref),
            )
        })
        .collect();
    for (codex_id, role) in hidden_participants {
        if !requested_ids.contains(codex_id.as_str()) {
            participant_rows.push((codex_id, role.as_deref()));
        }
    }
    participant_rows
}

fn agent_event_set_participants_with_request_and_authority_impl(
    db: &Database,
    payload: AgentEventParticipantsPayload,
    request_id: Option<&str>,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    if let Some(context) = renderer_context.as_ref() {
        let request_id = request_id.ok_or_else(|| anyhow::anyhow!("requestId is required"))?;
        validate_renderer_chronicle_context(request_id, context)?;
    }
    let request_hash = request_id
        .map(|_| event_participants_request_hash(&payload))
        .transpose()?;
    let request = request_hash
        .as_deref()
        .map(|payload_hash| IdempotencyRequest {
            domain: "agent_event_participants",
            request_id,
            payload_hash,
            conflict_marker: "AGENT_EVENT_PARTICIPANTS_IDEMPOTENCY_CONFLICT",
        });
    let undo_id = request_id
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            use rusqlite::OptionalExtension;

            if let Some(request) = request.as_ref() {
                if let Some(existing) = load_idempotent_response(conn, request)? {
                    ensure_mcp_replay_surface(
                        conn,
                        &existing,
                        payload.surface.as_deref(),
                        request.conflict_marker,
                    )?;
                    return serde_json::from_value(existing).map_err(Into::into);
                }
            }

            ensure_event_writable_for_surface(
                conn,
                &payload.project_id,
                &payload.event_id,
                payload.surface.as_deref(),
            )?;
            let current_version: Option<i64> = conn
                .query_row(
                    "SELECT version FROM events WHERE id = ?1 AND project_id = ?2",
                    rusqlite::params![payload.event_id, payload.project_id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(current_version) = current_version else {
                anyhow::bail!(
                    "event '{}' not found in project '{}'",
                    payload.event_id,
                    payload.project_id
                );
            };
            let base_version = payload.base_version;
            if current_version != base_version {
                anyhow::bail!(
                    "event '{}' version conflict: expected {}, found {}",
                    payload.event_id,
                    base_version,
                    current_version
                );
            }
            let result_version = base_version + 1;

            let authority_paths = vec!["/participants".to_string()];
            preflight_agent_field_authority(
                conn,
                &payload.project_id,
                "event",
                &payload.event_id,
                &authority_paths,
                &now,
                payload.surface.as_deref(),
                renderer_context.as_ref(),
            )?;

            let before_feed = collect_event_snapshot(conn, &payload.event_id)?;
            let before = collect_participants_json(conn, &payload.event_id)?.to_string();

            let bumped = conn.execute(
                "UPDATE events SET version = ?1, updated_at = ?2
                 WHERE id = ?3 AND project_id = ?4 AND version = ?5",
                rusqlite::params![
                    result_version,
                    now,
                    payload.event_id,
                    payload.project_id,
                    base_version
                ],
            )?;
            if bumped == 0 {
                anyhow::bail!(
                    "event '{}' version conflict: expected {}",
                    payload.event_id,
                    base_version
                );
            }
            let hidden_participants = read_retained_hidden_event_participants(conn, &payload)?;
            conn.execute(
                "DELETE FROM event_participants WHERE event_id = ?1",
                rusqlite::params![payload.event_id],
            )?;
            validate_event_participants_references(conn, &payload)?;
            let participant_rows = final_event_participant_rows(&payload, &hidden_participants);
            batch_insert_event_participants(conn, &payload.event_id, &participant_rows)?;

            let after = collect_participants_json(conn, &payload.event_id)?.to_string();
            let after_feed = collect_event_snapshot(conn, &payload.event_id)?;

            insert_undo_journal_in_tx(
                conn,
                UndoJournalInsert {
                    id: &undo_id,
                    project_id: &payload.project_id,
                    surface: payload.surface.as_deref().unwrap_or("in-app-agent"),
                    entity_kind: "event",
                    entity_id: &payload.event_id,
                    op_kind: "update",
                    before_json: Some(&before),
                    after_json: Some(&after),
                    base_version,
                    result_version,
                    change_event_uid: Some(&event_uid),
                },
            )?;

            let canonical_event = AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "event".to_string(),
                op_type: "event.participants".to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(payload.event_id.clone()),
                payload: json!({
                    "eventId": payload.event_id,
                    // 要求のまま（残した hidden の参加者の id は、change event・feed に出さない）。
                    "codexEntryIds": payload.codex_entry_ids,
                })
                .to_string(),
                timestamp,
            };
            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                payload.surface.as_deref(),
                request_id,
                &undo_id,
                &canonical_event,
                Some(vec![chronicle_event_feed_input(
                    &payload.event_id,
                    Some(&before_feed),
                    Some(&after_feed),
                    "update",
                    "association",
                    vec!["/participants".to_string()],
                )?]),
                renderer_context.as_ref(),
            )?;

            record_manual_event_fields(
                conn,
                &payload.project_id,
                &payload.event_id,
                payload.surface.as_deref(),
                &["/participants"],
                &now,
            )?;

            let response = AgentWriteResult {
                entity_id: payload.event_id.clone(),
                version: result_version,
                change_event_uid: event_uid,
                undo_journal_id: undo_id,
            };
            if let Some(request) = request.as_ref() {
                insert_idempotent_response(
                    conn,
                    request,
                    &payload.project_id,
                    &serde_json::to_value(&response)?,
                )?;
            }
            Ok(response)
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

pub fn agent_scene_event_mutate_impl(
    db: &Database,
    payload: AgentSceneEventPayload,
    link: bool,
) -> anyhow::Result<Value> {
    agent_scene_event_mutate_with_authority_impl(db, payload, link, None)
}

pub fn agent_scene_event_mutate_with_authority_impl(
    db: &Database,
    payload: AgentSceneEventPayload,
    link: bool,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !payload.request_id.trim().is_empty(),
        "requestId must not be empty"
    );
    if let Some(context) = renderer_context.as_ref() {
        validate_renderer_chronicle_context(&payload.request_id, context)?;
    }
    let request_hash = scene_event_request_hash(&payload, link)?;
    let undo_id = payload.request_id.clone();
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            let existing_request = existing_request_result(
                conn,
                &payload.request_id,
                &request_hash,
                "AGENT_SCENE_EVENT_IDEMPOTENCY_CONFLICT",
                payload.surface.as_deref(),
            )?;
            if existing_request.is_none() {
                ensure_event_writable_for_surface(
                    conn,
                    &payload.project_id,
                    &payload.event_id,
                    payload.surface.as_deref(),
                )?;
            }
            // A new link requires a scene. Unlinking only requires the project
            // scope, so that associations with non-scene nodes written by
            // earlier versions can still be removed. A replay of an applied
            // request writes nothing and is checked against its stored result
            // below.
            let require_scene = link && existing_request.is_none();
            let scene_ok: i64 = conn.query_row(
                "SELECT COUNT(*) FROM tree_nodes
                 WHERE id = ?1 AND project_id = ?2 AND (node_type = 'scene' OR ?3)",
                rusqlite::params![payload.scene_id, payload.project_id, !require_scene],
                |r| r.get(0),
            )?;
            if scene_ok == 0 {
                anyhow::bail!(
                    "scene '{}' not found in project '{}'",
                    payload.scene_id,
                    payload.project_id
                );
            }
            let event_version: i64 = conn
                .query_row(
                    "SELECT version FROM events WHERE id = ?1 AND project_id = ?2",
                    rusqlite::params![payload.event_id, payload.project_id],
                    |r| r.get(0),
                )
                .map_err(|_| {
                    anyhow::anyhow!(
                        "event '{}' not found in project '{}'",
                        payload.event_id,
                        payload.project_id
                    )
                })?;

            let existing_token = conn
                .query_row(
                    "SELECT incarnation_token FROM scene_events
                     WHERE scene_id = ?1 AND event_id = ?2",
                    rusqlite::params![payload.scene_id, payload.event_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            let before = scene_event_link_snapshot(
                &payload.scene_id,
                &payload.event_id,
                existing_token.is_some(),
                existing_token.as_deref(),
            )
            .to_string();
            if let Some(existing) = existing_request {
                let after_raw: String = conn.query_row(
                    "SELECT after_json FROM undo_journal WHERE id = ?1",
                    rusqlite::params![undo_id],
                    |row| row.get(0),
                )?;
                let after_value: Value = serde_json::from_str(&after_raw)?;
                let original_after = parse_scene_event_association_snapshot(&after_value)?;
                let state_matches = original_after.event_id == payload.event_id
                    && original_after.scene_ids == vec![payload.scene_id.clone()]
                    && original_after.linked == link
                    && if link {
                        existing_token.as_ref()
                            == original_after.incarnations.get(&payload.scene_id)
                    } else {
                        existing_token.is_none()
                    };
                if state_matches {
                    return Ok(existing);
                }
                anyhow::bail!(
                    "AGENT_SCENE_EVENT_IDEMPOTENCY_CONFLICT: association state changed after original request"
                );
            }

            if let Some(expected) = payload.expected.as_ref() {
                if expected.event_version != event_version
                    || expected.link_incarnation.as_deref() != existing_token.as_deref()
                {
                    anyhow::bail!(
                        "event '{}' version conflict: expected version {}, found {}; scene link as expected: {}",
                        payload.event_id,
                        expected.event_version,
                        event_version,
                        expected.link_incarnation.as_deref() == existing_token.as_deref()
                    );
                }
            }

            let authority_paths = vec!["/sceneIds".to_string()];
            preflight_agent_field_authority(
                conn,
                &payload.project_id,
                "event",
                &payload.event_id,
                &authority_paths,
                &now,
                payload.surface.as_deref(),
                renderer_context.as_ref(),
            )?;
            let before_feed = collect_event_snapshot(conn, &payload.event_id)?;

            let after_token = if link {
                if let Some(token) = existing_token.as_ref() {
                    Some(token.clone())
                } else {
                    let token = uuid::Uuid::new_v4().to_string();
                    let inserted = conn.execute(
                        "INSERT INTO scene_events
                         (scene_id, event_id, incarnation_token) VALUES (?1, ?2, ?3)",
                        rusqlite::params![payload.scene_id, payload.event_id, token],
                    )?;
                    anyhow::ensure!(inserted == 1, "scene-event association was not inserted");
                    Some(token)
                }
            } else {
                if let Some(token) = existing_token.as_ref() {
                    let deleted = conn.execute(
                        "DELETE FROM scene_events
                         WHERE scene_id = ?1 AND event_id = ?2 AND incarnation_token = ?3",
                        rusqlite::params![payload.scene_id, payload.event_id, token],
                    )?;
                    anyhow::ensure!(
                        deleted == 1,
                        "scene-event association incarnation changed before unlink"
                    );
                }
                None
            };

            let after = scene_event_link_snapshot(
                &payload.scene_id,
                &payload.event_id,
                link,
                after_token.as_deref(),
            )
            .to_string();
            let after_feed = collect_event_snapshot(conn, &payload.event_id)?;

            let op_type = if link { "event.stamp" } else { "event.unstamp" };

            insert_undo_journal_in_tx(
                conn,
                UndoJournalInsert {
                    id: &undo_id,
                    project_id: &payload.project_id,
                    surface: payload.surface.as_deref().unwrap_or("in-app-agent"),
                    entity_kind: "event",
                    entity_id: &payload.event_id,
                    op_kind: "update",
                    before_json: Some(&before),
                    after_json: Some(&after),
                    base_version: event_version,
                    result_version: event_version,
                    change_event_uid: Some(&event_uid),
                },
            )?;

            let canonical_event = AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: Some(payload.scene_id.clone()),
                domain: "event".to_string(),
                op_type: op_type.to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(payload.event_id.clone()),
                payload: json!({
                    "sceneId": payload.scene_id,
                    "eventId": payload.event_id,
                    "requestHash": request_hash,
                })
                .to_string(),
                timestamp,
            };
            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                payload.surface.as_deref(),
                Some(&payload.request_id),
                &undo_id,
                &canonical_event,
                Some(vec![chronicle_event_feed_input(
                    &payload.event_id,
                    Some(&before_feed),
                    Some(&after_feed),
                    "update",
                    "association",
                    vec!["/sceneIds".to_string()],
                )?]),
                renderer_context.as_ref(),
            )?;

            record_manual_event_fields(
                conn,
                &payload.project_id,
                &payload.event_id,
                payload.surface.as_deref(),
                &["/sceneIds"],
                &now,
            )?;

            Ok(AgentWriteResult {
                entity_id: payload.event_id.clone(),
                version: event_version,
                change_event_uid: event_uid,
                undo_journal_id: undo_id,
            })
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

pub fn agent_scene_event_link_batch_impl(
    db: &Database,
    payload: AgentSceneEventLinkBatchPayload,
) -> anyhow::Result<Value> {
    agent_scene_event_link_batch_with_authority_impl(db, payload, None)
}

pub fn agent_scene_event_link_batch_with_authority_impl(
    db: &Database,
    mut payload: AgentSceneEventLinkBatchPayload,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    for (value, field) in [
        (&payload.request_id, "requestId"),
        (&payload.project_id, "projectId"),
        (&payload.session_id, "sessionId"),
        (&payload.event_id, "eventId"),
    ] {
        if value.is_empty() {
            anyhow::bail!("agent scene event link batch {field} must not be empty");
        }
    }
    if let Some(context) = renderer_context.as_ref() {
        validate_renderer_chronicle_context(&payload.request_id, context)?;
    }
    if payload.scene_ids.is_empty() {
        anyhow::bail!("agent scene event link batch sceneIds must not be empty");
    }
    if payload.scene_ids.len() > 10_000 {
        anyhow::bail!("agent scene event link batch sceneIds must contain at most 10000 ids");
    }
    payload.scene_ids.sort();
    payload.scene_ids.dedup();
    if payload.scene_ids.iter().any(String::is_empty) {
        anyhow::bail!("agent scene event link batch sceneIds must not contain empty ids");
    }

    let request_hash = scene_event_link_batch_request_hash(&payload)?;
    let undo_id = payload.request_id.clone();
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            let existing_request = existing_request_result(
                conn,
                &payload.request_id,
                &request_hash,
                "AGENT_SCENE_EVENT_LINK_BATCH_IDEMPOTENCY_CONFLICT",
                payload.surface.as_deref(),
            )?;
            if existing_request.is_none() {
                ensure_event_writable_for_surface(
                    conn,
                    &payload.project_id,
                    &payload.event_id,
                    payload.surface.as_deref(),
                )?;
            }

            let event_version: i64 = conn
                .query_row(
                    "SELECT version FROM events WHERE id = ?1 AND project_id = ?2",
                    rusqlite::params![payload.event_id, payload.project_id],
                    |row| row.get(0),
                )
                .map_err(|_| {
                    anyhow::anyhow!(
                        "event '{}' not found in project '{}'",
                        payload.event_id,
                        payload.project_id
                    )
                })?;

            for scene_id in &payload.scene_ids {
                let scene_owned: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM tree_nodes
                     WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
                    rusqlite::params![scene_id, payload.project_id],
                    |row| row.get(0),
                )?;
                if scene_owned == 0 {
                    anyhow::bail!(
                        "scene '{}' not found in project '{}'",
                        scene_id,
                        payload.project_id
                    );
                }
            }

            let current_links = collect_event_scene_links(conn, &payload.event_id)?;
            if let Some(existing) = existing_request {
                let requested_links_present = payload
                    .scene_ids
                    .iter()
                    .all(|scene_id| current_links.contains_key(scene_id));
                let after_raw: String = conn.query_row(
                    "SELECT after_json FROM undo_journal WHERE id = ?1",
                    rusqlite::params![payload.request_id],
                    |row| row.get(0),
                )?;
                let after_value: Value = serde_json::from_str(&after_raw)?;
                let original_after = parse_scene_event_association_snapshot(&after_value)?;
                let owned_delta_matches = original_after.event_id == payload.event_id
                    && original_after.linked
                    && original_after.scene_ids.iter().all(|scene_id| {
                        current_links.get(scene_id) == original_after.incarnations.get(scene_id)
                    });
                if requested_links_present && owned_delta_matches {
                    return Ok(existing);
                }
                anyhow::bail!(
                    "AGENT_SCENE_EVENT_LINK_BATCH_IDEMPOTENCY_CONFLICT: association state changed after original request"
                );
            }

            let added_scene_ids: Vec<String> = payload
                .scene_ids
                .iter()
                .filter(|scene_id| !current_links.contains_key(*scene_id))
                .cloned()
                .collect();
            let authority_paths = vec!["/sceneIds".to_string()];
            preflight_agent_field_authority(
                conn,
                &payload.project_id,
                "event",
                &payload.event_id,
                &authority_paths,
                &now,
                payload.surface.as_deref(),
                renderer_context.as_ref(),
            )?;
            let before_feed = collect_event_snapshot(conn, &payload.event_id)?;
            let scene_id_refs: Vec<&str> =
                added_scene_ids.iter().map(String::as_str).collect();
            let added_incarnations =
                batch_insert_scene_events(conn, &payload.event_id, &scene_id_refs)?;
            let after_feed = collect_event_snapshot(conn, &payload.event_id)?;
            let before_snapshot = scene_event_link_batch_snapshot(
                &payload.event_id,
                &added_scene_ids,
                false,
                None,
            );
            let after_snapshot = scene_event_link_batch_snapshot(
                &payload.event_id,
                &added_scene_ids,
                true,
                Some(&added_incarnations),
            );
            let before = before_snapshot.to_string();
            let after = after_snapshot.to_string();

            insert_undo_journal_in_tx(
                conn,
                UndoJournalInsert {
                    id: &undo_id,
                    project_id: &payload.project_id,
                    surface: payload.surface.as_deref().unwrap_or("in-app-agent"),
                    entity_kind: "event",
                    entity_id: &payload.event_id,
                    op_kind: "update",
                    before_json: Some(&before),
                    after_json: Some(&after),
                    base_version: event_version,
                    result_version: event_version,
                    change_event_uid: Some(&event_uid),
                },
            )?;

            let canonical_event = AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "event".to_string(),
                op_type: "event.stamp".to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(payload.event_id.clone()),
                payload: json!({
                    "eventId": payload.event_id,
                    "sceneIds": added_scene_ids,
                    "requestHash": request_hash,
                })
                .to_string(),
                timestamp,
            };
            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                payload.surface.as_deref(),
                Some(&payload.request_id),
                &undo_id,
                &canonical_event,
                Some(vec![chronicle_event_feed_input(
                    &payload.event_id,
                    Some(&before_feed),
                    Some(&after_feed),
                    "update",
                    "association",
                    vec!["/sceneIds".to_string()],
                )?]),
                renderer_context.as_ref(),
            )?;

            record_manual_event_fields(
                conn,
                &payload.project_id,
                &payload.event_id,
                payload.surface.as_deref(),
                &["/sceneIds"],
                &now,
            )?;

            Ok(AgentWriteResult {
                entity_id: payload.event_id.clone(),
                version: event_version,
                change_event_uid: event_uid,
                undo_journal_id: undo_id,
            })
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    })
}

pub fn agent_event_relation_mutate_impl(
    db: &Database,
    payload: AgentEventRelationPayload,
    add: bool,
) -> anyhow::Result<Value> {
    agent_event_relation_mutate_with_authority_impl(db, payload, add, None)
}

pub fn agent_event_relation_mutate_with_authority_impl(
    db: &Database,
    payload: AgentEventRelationPayload,
    add: bool,
    renderer_context: Option<RendererCanonicalWriteContext>,
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !payload.request_id.trim().is_empty(),
        "requestId must not be empty"
    );
    if let Some(context) = renderer_context.as_ref() {
        validate_renderer_chronicle_context(&payload.request_id, context)?;
    }
    let request_hash = event_relation_request_hash(&payload, add)?;
    let undo_id = payload.request_id.clone();
    let event_uid = renderer_context
        .as_ref()
        .map(|context| context.event_uid.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = chrono::Utc::now().to_rfc3339();
    let timestamp = chrono::Utc::now().timestamp_millis();

    db.with_conn(|conn| {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| -> anyhow::Result<AgentWriteResult> {
            let existing_request = existing_request_result(
                conn,
                &payload.request_id,
                &request_hash,
                "AGENT_EVENT_RELATION_IDEMPOTENCY_CONFLICT",
                payload.surface.as_deref(),
            )?;
            if payload.cause_event_id == payload.effect_event_id {
                anyhow::bail!("self-loop event relation forbidden");
            }
            if existing_request.is_none() {
                ensure_event_writable_for_surface(
                    conn,
                    &payload.project_id,
                    &payload.cause_event_id,
                    payload.surface.as_deref(),
                )?;
                ensure_event_writable_for_surface(
                    conn,
                    &payload.project_id,
                    &payload.effect_event_id,
                    payload.surface.as_deref(),
                )?;
            }
            let cause_version: i64 = conn
                .query_row(
                    "SELECT version FROM events WHERE id = ?1 AND project_id = ?2",
                    rusqlite::params![payload.cause_event_id, payload.project_id],
                    |r| r.get(0),
                )
                .map_err(|_| {
                    anyhow::anyhow!(
                        "cause event '{}' not found in project '{}'",
                        payload.cause_event_id,
                        payload.project_id
                    )
                })?;
            let effect_version: i64 = conn
                .query_row(
                    "SELECT version FROM events WHERE id = ?1 AND project_id = ?2",
                    rusqlite::params![payload.effect_event_id, payload.project_id],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "effect event '{}' not found in project '{}'",
                        payload.effect_event_id,
                        payload.project_id
                    )
                })?;

            let existed: i64 = conn.query_row(
                "SELECT COUNT(*) FROM event_relations
                 WHERE cause_event_id = ?1 AND effect_event_id = ?2",
                rusqlite::params![payload.cause_event_id, payload.effect_event_id],
                |r| r.get(0),
            )?;
            let before = json!({
                "projectId": payload.project_id,
                "causeEventId": payload.cause_event_id,
                "effectEventId": payload.effect_event_id,
                "linked": existed > 0,
            })
            .to_string();
            if let Some(existing) = existing_request {
                if (existed > 0) == add {
                    return Ok(existing);
                }
                anyhow::bail!(
                    "AGENT_EVENT_RELATION_IDEMPOTENCY_CONFLICT: association state changed after original request"
                );
            }

            if let Some(expected) = payload.expected.as_ref() {
                if expected.cause_version != cause_version
                    || expected.effect_version != effect_version
                    || expected.related != (existed > 0)
                {
                    anyhow::bail!(
                        "event relation version conflict: expected cause/effect versions {}/{}, related {}; found {}/{}, related {}",
                        expected.cause_version,
                        expected.effect_version,
                        expected.related,
                        cause_version,
                        effect_version,
                        existed > 0
                    );
                }
            }

            let authority_paths = vec!["/relations".to_string()];
            preflight_agent_field_authority(
                conn,
                &payload.project_id,
                "event",
                &payload.cause_event_id,
                &authority_paths,
                &now,
                payload.surface.as_deref(),
                renderer_context.as_ref(),
            )?;
            preflight_agent_field_authority(
                conn,
                &payload.project_id,
                "event",
                &payload.effect_event_id,
                &authority_paths,
                &now,
                payload.surface.as_deref(),
                renderer_context.as_ref(),
            )?;

            let mut feed_event_ids = [
                payload.cause_event_id.clone(),
                payload.effect_event_id.clone(),
            ];
            feed_event_ids.sort();
            let before_feed = feed_event_ids
                .iter()
                .map(|event_id| {
                    collect_event_snapshot(conn, event_id)
                        .map(|snapshot| (event_id.clone(), snapshot))
                })
                .collect::<anyhow::Result<std::collections::BTreeMap<_, _>>>()?;

            if add {
                conn.execute(
                    "INSERT OR IGNORE INTO event_relations
                     (project_id, cause_event_id, effect_event_id) VALUES (?1, ?2, ?3)",
                    rusqlite::params![
                        payload.project_id,
                        payload.cause_event_id,
                        payload.effect_event_id
                    ],
                )?;
            } else {
                conn.execute(
                    "DELETE FROM event_relations
                     WHERE cause_event_id = ?1 AND effect_event_id = ?2",
                    rusqlite::params![payload.cause_event_id, payload.effect_event_id],
                )?;
            }

            let after = json!({
                "projectId": payload.project_id,
                "causeEventId": payload.cause_event_id,
                "effectEventId": payload.effect_event_id,
                "linked": add,
            })
            .to_string();
            let after_feed = feed_event_ids
                .iter()
                .map(|event_id| {
                    collect_event_snapshot(conn, event_id)
                        .map(|snapshot| (event_id.clone(), snapshot))
                })
                .collect::<anyhow::Result<std::collections::BTreeMap<_, _>>>()?;
            let narrative_events = feed_event_ids
                .iter()
                .map(|event_id| {
                    chronicle_event_feed_input(
                        event_id,
                        before_feed.get(event_id),
                        after_feed.get(event_id),
                        "update",
                        "association",
                        vec!["/relations".to_string()],
                    )
                })
                .collect::<anyhow::Result<Vec<_>>>()?;

            let op_type = if add {
                "event.relation_add"
            } else {
                "event.relation_remove"
            };

            insert_undo_journal_in_tx(
                conn,
                UndoJournalInsert {
                    id: &undo_id,
                    project_id: &payload.project_id,
                    surface: payload.surface.as_deref().unwrap_or("in-app-agent"),
                    entity_kind: "event",
                    entity_id: &payload.cause_event_id,
                    op_kind: "update",
                    before_json: Some(&before),
                    after_json: Some(&after),
                    base_version: cause_version,
                    result_version: cause_version,
                    change_event_uid: Some(&event_uid),
                },
            )?;

            let canonical_event = AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: None,
                domain: "event".to_string(),
                op_type: op_type.to_string(),
                entity_type: Some("event".to_string()),
                entity_id: Some(payload.cause_event_id.clone()),
                payload: json!({
                    "causeEventId": payload.cause_event_id,
                    "effectEventId": payload.effect_event_id,
                    "requestHash": request_hash,
                })
                .to_string(),
                timestamp,
            };
            append_agent_forward_change_in_tx(
                conn,
                &payload.project_id,
                &payload.session_id,
                payload.surface.as_deref(),
                Some(&payload.request_id),
                &undo_id,
                &canonical_event,
                Some(narrative_events),
                renderer_context.as_ref(),
            )?;

            record_manual_event_fields(
                conn,
                &payload.project_id,
                &payload.cause_event_id,
                payload.surface.as_deref(),
                &["/relations"],
                &now,
            )?;
            record_manual_event_fields(
                conn,
                &payload.project_id,
                &payload.effect_event_id,
                payload.surface.as_deref(),
                &["/relations"],
                &now,
            )?;

            Ok(AgentWriteResult {
                entity_id: payload.cause_event_id.clone(),
                version: cause_version,
                change_event_uid: event_uid,
                undo_journal_id: undo_id,
            })
        })();

        match result {
            Ok(res) => {
                grimodex_core::commit_or_rollback(conn)?;
                Ok(serde_json::to_value(res)?)
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::Database;

    /// Same contract snapshots the grimodex-core (MCP path) tests assert —
    /// this is the in-app mirror side of the parity gate.
    const CODEX_FIXTURE: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../src/features/agent-writes/parity/codexCreate.fixture.json"
    ));
    const PROSE_FIXTURE: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../src/features/agent-writes/parity/proseStaging.fixture.json"
    ));

    fn test_db() -> Database {
        crate::test_support::current_schema_memory().expect("current schema fixture")
    }

    fn renderer_authority_fields(route: &str, caller: &str) -> (String, String, Vec<String>) {
        (
            route.to_string(),
            caller.to_string(),
            required_controls_for_route(route)
                .expect("test route controls")
                .iter()
                .map(|control| (*control).to_string())
                .collect(),
        )
    }

    pub(crate) fn renderer_agent_context(
        request_id: &str,
        event_uid: &str,
    ) -> RendererCanonicalWriteContext {
        RendererCanonicalWriteContext {
            request_id: request_id.to_string(),
            event_uid: event_uid.to_string(),
            authority_session_id: None,
            origin: NarrativeChangeOrigin::AiApply,
            authority_route: "interactive-agent-command".to_string(),
            caller: "chat-tool-executor".to_string(),
            controls: renderer_authority_fields("interactive-agent-command", "chat-tool-executor")
                .2,
            provenance: Some(RendererMutationProvenance {
                request_id: request_id.to_string(),
                trace_id: format!("{request_id}:trace"),
                chat_message_id: Some(format!("{request_id}:message")),
                tool_call_id: Some(format!("{request_id}:tool")),
                execution_id: Some(format!("{request_id}:execution")),
                main_owned_provenance_id: Some(format!("{request_id}:main")),
            }),
            writes_authority_protected_field: false,
            original_transaction_id: None,
            undo_journal_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            canonical_payload: None,
        }
    }

    #[test]
    fn renderer_authority_rejects_versioned_background_callers() {
        let context = RendererCanonicalWriteContext {
            request_id: "request-1".to_string(),
            event_uid: "event-1".to_string(),
            authority_session_id: None,
            origin: NarrativeChangeOrigin::AiApply,
            authority_route: "interactive-agent-command".to_string(),
            caller: "background-maintenance-v2".to_string(),
            controls: renderer_authority_fields("interactive-agent-command", "chat-tool-executor")
                .2,
            provenance: Some(RendererMutationProvenance {
                request_id: "request-1".to_string(),
                trace_id: "trace-1".to_string(),
                chat_message_id: None,
                tool_call_id: None,
                execution_id: None,
                main_owned_provenance_id: None,
            }),
            writes_authority_protected_field: false,
            original_transaction_id: None,
            undo_journal_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            canonical_payload: None,
        };
        let error = validate_renderer_authority_context(&context)
            .expect_err("unknown background caller must fail closed");
        assert!(error.to_string().contains("Forbidden caller"));
    }

    #[test]
    fn renderer_authority_rejects_empty_controls() {
        let context = RendererCanonicalWriteContext {
            request_id: "request-1".to_string(),
            event_uid: "event-1".to_string(),
            authority_session_id: None,
            origin: NarrativeChangeOrigin::Human,
            authority_route: "human-direct".to_string(),
            caller: "human-ui".to_string(),
            controls: Vec::new(),
            provenance: None,
            writes_authority_protected_field: false,
            original_transaction_id: None,
            undo_journal_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            canonical_payload: None,
        };

        let error = validate_renderer_authority_context(&context)
            .expect_err("an explicit empty controls list must fail closed");
        assert!(error.to_string().contains("Missing required control"));
    }

    #[test]
    fn agent_field_authority_denies_human_paths_and_allows_new_ai_ownership() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "authority-entry", "Human seed", 0);
        let paths = vec!["/name".to_string()];

        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                    AND entity_id = 'authority-entry'",
                rusqlite::params![project_id],
            )?;
            record_agent_field_authority_for_entity(
                conn,
                &project_id,
                "codex-entry",
                "authority-entry",
                &paths,
                "2026-08-15T00:00:00Z",
            )?;
            let owner: String = conn.query_row(
                "SELECT owner_kind FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                    AND entity_id = 'authority-entry' AND field_path = '/name'",
                rusqlite::params![project_id],
                |row| row.get(0),
            )?;
            assert_eq!(owner, "ai");

            conn.execute(
                "UPDATE narrative_field_authority SET owner_kind = 'human'
                  WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                    AND entity_id = 'authority-entry' AND field_path = '/name'",
                rusqlite::params![project_id],
            )?;
            let error = validate_agent_field_authority_for_entity(
                conn,
                &project_id,
                "codex-entry",
                "authority-entry",
                &paths,
                "2026-08-15T00:00:01Z",
            )
            .expect_err("human-owned fields must be rejected");
            assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));
            Ok(())
        })
        .expect("field authority transaction");
    }

    #[test]
    fn renderer_codex_delete_preflights_legacy_fields_before_domain_delete() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "legacy-delete-entry", "Legacy name", 0);
        let version: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT version FROM codex_entries WHERE id = 'legacy-delete-entry'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("read legacy Codex version");

        let error = renderer_codex_delete_impl(
            &db,
            AgentCodexDeletePayload {
                project_id: project_id.clone(),
                session_id: "legacy-delete-session".to_string(),
                surface: Some("in-app-agent".to_string()),
                entry_id: "legacy-delete-entry".to_string(),
                base_version: version,
            },
            renderer_agent_context("legacy-codex-delete", "legacy-codex-delete:event"),
        )
        .expect_err("legacy Codex fields without authority must deny AI delete");
        assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));
        assert_eq!(table_count(&db, "codex_entries"), 1);
    }

    #[test]
    fn renderer_event_delete_preflights_legacy_fields_before_domain_delete() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) =
            create_event(&db, &project_id, "Legacy chronicle title", vec![], vec![]);
        let version: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT version FROM events WHERE id = ?1",
                    rusqlite::params![event_id],
                    |row| row.get(0),
                )?)
            })
            .expect("read legacy event version");

        let error = agent_event_delete_with_authority_impl(
            &db,
            AgentEventIdPayload {
                project_id: project_id.clone(),
                session_id: "legacy-event-delete-session".to_string(),
                surface: Some("in-app-agent".to_string()),
                event_id: event_id.clone(),
                base_version: version,
                expected: None,
            },
            renderer_agent_context("legacy-event-delete", "legacy-event-delete:event"),
        )
        .expect_err("legacy event fields without authority must deny AI delete");
        assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));
        assert_eq!(table_count(&db, "events"), 1);
    }

    #[test]
    fn renderer_foreshadow_delete_preflights_legacy_title_before_domain_delete() {
        let db = test_db();
        let project_id = insert_project(&db);
        let foreshadow_id = insert_foreshadow_row(&db, &project_id);

        let request_id = "legacy-foreshadow-delete";
        let event_uid = "legacy-foreshadow-delete:event";
        let error = crate::foreshadow::delete_with_renderer_authority(
            &db,
            crate::foreshadow::ForeshadowDeletePayload {
                id: foreshadow_id,
                project_id: project_id.clone(),
                base_version: 0,
                context: crate::foreshadow::RendererWriteContext {
                    request_id: request_id.to_string(),
                    session_id: "legacy-foreshadow-delete-session".to_string(),
                    event_uid: event_uid.to_string(),
                    origin: NarrativeChangeOrigin::AiApply,
                    original_transaction_id: None,
                    undo_journal_id: None,
                },
            },
            Some(renderer_agent_context(request_id, event_uid)),
        )
        .expect_err("legacy Foreshadow title without authority must deny AI delete");
        assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));
        assert_eq!(table_count(&db, "foreshadows"), 1);
    }

    #[test]
    fn renderer_codex_update_preflights_legacy_content_and_summary_before_patch() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "legacy-update-entry", "Legacy name", 0);
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                    AND entity_id = 'legacy-update-entry'",
                rusqlite::params![project_id],
            )?;
            Ok(())
        })
        .expect("remove generated Codex authority rows");

        let version: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT version FROM codex_entries WHERE id = 'legacy-update-entry'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("read legacy Codex version");

        let content_error = renderer_codex_update_impl(
            &db,
            AgentCodexUpdatePayload {
                project_id: project_id.clone(),
                session_id: "legacy-update-session".to_string(),
                surface: Some("in-app-agent".to_string()),
                entry_id: "legacy-update-entry".to_string(),
                base_version: version,
                type_slug: None,
                name: None,
                summary: None,
                content: Some("tampered content".to_string()),
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
            renderer_agent_context("legacy-codex-content-update", "legacy-codex-content:event"),
        )
        .expect_err("legacy Codex content must deny AI update before patch");
        assert!(content_error
            .to_string()
            .contains("NEX_FIELD_AUTHORITY_DENIED"));

        let summary_error = renderer_codex_update_impl(
            &db,
            AgentCodexUpdatePayload {
                project_id: project_id.clone(),
                session_id: "legacy-update-session".to_string(),
                surface: Some("in-app-agent".to_string()),
                entry_id: "legacy-update-entry".to_string(),
                base_version: version,
                type_slug: None,
                name: None,
                summary: Some(String::new()),
                content: None,
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
            renderer_agent_context("legacy-codex-summary-clear", "legacy-codex-summary:event"),
        )
        .expect_err("legacy Codex summary must deny AI clear before patch");
        assert!(summary_error
            .to_string()
            .contains("NEX_FIELD_AUTHORITY_DENIED"));

        db.with_conn(|conn| {
            let state: (String, String, i64) = conn.query_row(
                "SELECT content, summary, version FROM codex_entries
                  WHERE id = 'legacy-update-entry'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(state.0, r#"{"name":"Legacy name"}"#);
            assert_eq!(state.1, "Legacy name summary");
            assert_eq!(state.2, version);
            Ok(())
        })
        .expect("inspect unchanged Codex after denied updates");
    }

    #[test]
    fn renderer_codex_update_records_field_authority_once_after_preflight() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "authority-once-entry", "Before", 0);
        let version = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT version FROM codex_entries WHERE id = 'authority-once-entry'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .expect("read Codex version");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_field_authority
                    (project_id, entity_kind, entity_id, field_path, owner_kind,
                     explicit_lock, version, updated_at)
                 VALUES (?1, 'codex-entry', 'authority-once-entry', '/name', 'ai', 0, 0, 'fixture')",
                rusqlite::params![project_id],
            )?;
            Ok(())
        })
        .expect("seed AI ownership for the update");
        db.with_conn(|conn| {
            let owner: String = conn.query_row(
                "SELECT owner_kind FROM narrative_field_authority
                   WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                     AND entity_id = 'authority-once-entry' AND field_path = '/name'",
                rusqlite::params![project_id],
                |row| row.get(0),
            )?;
            assert_eq!(owner, "ai");
            Ok(())
        })
        .expect("inspect seeded AI ownership");

        renderer_codex_update_impl(
            &db,
            AgentCodexUpdatePayload {
                project_id: project_id.clone(),
                session_id: "authority-once-session".to_string(),
                surface: Some("in-app-agent".to_string()),
                entry_id: "authority-once-entry".to_string(),
                base_version: version,
                type_slug: None,
                name: Some("After".to_string()),
                summary: None,
                content: None,
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
            renderer_agent_context("authority-once-request", "authority-once:event"),
        )
        .expect("Codex update should succeed");

        db.with_conn(|conn| {
            let field_version: i64 = conn.query_row(
                "SELECT version FROM narrative_field_authority
                   WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                     AND entity_id = 'authority-once-entry' AND field_path = '/name'",
                rusqlite::params![project_id],
                |row| row.get(0),
            )?;
            assert_eq!(field_version, 1, "preflight must not increment the version");
            Ok(())
        })
        .expect("inspect single field-authority revision");
    }

    #[test]
    fn mcp_codex_update_preflights_human_field_without_renderer_context() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "mcp-authority-entry", "Human name", 0);
        let version = db
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_field_authority
                        SET owner_kind = 'human'
                      WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                        AND entity_id = 'mcp-authority-entry' AND field_path = '/name'",
                    rusqlite::params![project_id],
                )?;
                Ok(conn.query_row(
                    "SELECT version FROM codex_entries WHERE id = 'mcp-authority-entry'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .expect("seed MCP authority fixture");

        let error = agent_codex_update_with_request_impl(
            &db,
            AgentCodexUpdatePayload {
                project_id: project_id.clone(),
                session_id: "mcp-authority-session".to_string(),
                surface: Some("mcp".to_string()),
                entry_id: "mcp-authority-entry".to_string(),
                base_version: version,
                type_slug: None,
                name: Some("MCP overwrite".to_string()),
                summary: None,
                content: None,
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
            Some("mcp-authority-request"),
            None,
        )
        .expect_err("MCP must not overwrite a human-owned field");
        assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));

        db.with_conn(|conn| {
            let state: (String, i64) = conn.query_row(
                "SELECT name, version FROM codex_entries WHERE id = 'mcp-authority-entry'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(state, ("Human name".to_string(), version));
            Ok(())
        })
        .expect("inspect unchanged MCP Codex after denied update");
    }

    #[test]
    fn mcp_codex_tag_update_preflights_tags_cache_authority() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "mcp-tags-entry", "Tagged", 0);
        let version = db
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_field_authority
                        SET owner_kind = 'human'
                      WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                        AND entity_id = 'mcp-tags-entry' AND field_path = '/tagsCache'",
                    rusqlite::params![project_id],
                )?;
                Ok(conn.query_row(
                    "SELECT version FROM codex_entries WHERE id = 'mcp-tags-entry'",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .expect("seed human tag authority");
        let tags = vec!["new-tag".to_string()];

        let error = agent_codex_update_with_request_impl(
            &db,
            AgentCodexUpdatePayload {
                project_id: project_id.clone(),
                session_id: "mcp-tags-session".to_string(),
                surface: Some("mcp".to_string()),
                entry_id: "mcp-tags-entry".to_string(),
                base_version: version,
                type_slug: None,
                name: None,
                summary: None,
                content: None,
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
            Some("mcp-tags-request"),
            Some(&tags),
        )
        .expect_err("MCP tag updates must honor tagsCache field authority");
        assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));
    }

    #[test]
    fn mcp_codex_empty_update_is_rejected_without_promoting_legacy_fields() {
        let db = test_db();
        let project_id = insert_project(&db);
        let entry_id = insert_codex(&db, &project_id, "Legacy MCP entry");
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                    AND entity_id = ?2",
                rusqlite::params![project_id, entry_id],
            )?;
            Ok(())
        })
        .expect("remove authority rows from legacy fixture");

        let error = agent_codex_update_with_request_impl(
            &db,
            AgentCodexUpdatePayload {
                project_id,
                session_id: "mcp-empty-session".to_string(),
                surface: Some("mcp".to_string()),
                entry_id,
                base_version: 1,
                type_slug: None,
                name: None,
                summary: None,
                content: None,
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
            Some("mcp-empty-request"),
            None,
        )
        .expect_err("MCP empty patches must not create an ownership claim");
        assert!(error.to_string().contains("must change at least one field"));
        assert_eq!(table_count(&db, "narrative_field_authority"), 0);
    }

    #[test]
    fn mcp_legacy_field_without_authority_remains_fail_closed() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "legacy-mcp-entry", "Before", 0);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE undo_journal SET surface = 'mcp'
                  WHERE project_id = ?1 AND entity_kind = 'codex_entry'
                    AND entity_id = 'legacy-mcp-entry'",
                rusqlite::params![project_id],
            )?;
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                    AND entity_id = 'legacy-mcp-entry'",
                rusqlite::params![project_id],
            )?;
            Ok(())
        })
        .expect("seed legacy MCP provenance");

        let error = agent_codex_update_with_request_impl(
            &db,
            AgentCodexUpdatePayload {
                project_id: project_id.clone(),
                session_id: "legacy-mcp-session".to_string(),
                surface: Some("mcp".to_string()),
                entry_id: "legacy-mcp-entry".to_string(),
                base_version: 1,
                type_slug: None,
                name: Some("After".to_string()),
                summary: None,
                content: None,
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
            Some("legacy-mcp-update"),
            None,
        )
        .expect_err("historical MCP provenance must not promote a legacy field");
        assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));

        db.with_conn(|conn| {
            let authority_rows: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                    AND entity_id = 'legacy-mcp-entry'",
                rusqlite::params![project_id],
                |row| row.get(0),
            )?;
            assert_eq!(authority_rows, 0);
            let name: String = conn.query_row(
                "SELECT name FROM codex_entries WHERE id = 'legacy-mcp-entry'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(name, "Before");
            Ok(())
        })
        .expect("inspect unchanged legacy MCP field");
    }

    #[test]
    fn renderer_codex_update_allows_first_ai_value_for_empty_legacy_summary() {
        let db = test_db();
        let project_id = insert_project(&db);
        insert_codex(&db, &project_id, "Legacy");
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET summary = NULL
                  WHERE project_id = ?1 AND name = 'Legacy'",
                rusqlite::params![project_id],
            )?;
            Ok(())
        })
        .expect("seed empty legacy summary");
        let entry_id: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT id FROM codex_entries
                      WHERE project_id = ?1 AND name = 'Legacy'",
                    rusqlite::params![project_id],
                    |row| row.get(0),
                )?)
            })
            .expect("read legacy Codex id");
        let version: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT version FROM codex_entries WHERE id = ?1",
                    rusqlite::params![entry_id],
                    |row| row.get(0),
                )?)
            })
            .expect("read legacy Codex version");

        renderer_codex_update_impl(
            &db,
            AgentCodexUpdatePayload {
                project_id: project_id.clone(),
                session_id: "legacy-empty-summary-session".to_string(),
                surface: Some("in-app-agent".to_string()),
                entry_id: entry_id.clone(),
                base_version: version,
                type_slug: None,
                name: None,
                summary: Some("AI summary".to_string()),
                content: None,
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
            renderer_agent_context("legacy-empty-summary-request", "legacy-empty-summary:event"),
        )
        .expect("first AI value must fill an empty legacy summary");

        db.with_conn(|conn| {
            let state: (Option<String>, String) = conn.query_row(
                "SELECT summary, owner_kind FROM codex_entries
                  JOIN narrative_field_authority
                    ON narrative_field_authority.project_id = codex_entries.project_id
                   AND narrative_field_authority.entity_kind = 'codex-entry'
                   AND narrative_field_authority.entity_id = codex_entries.id
                   AND narrative_field_authority.field_path = '/summary'
                 WHERE codex_entries.project_id = ?1
                   AND codex_entries.id = ?2",
                rusqlite::params![project_id, entry_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(state, (Some("AI summary".to_string()), "ai".to_string()));
            Ok(())
        })
        .expect("inspect filled legacy summary");
    }

    #[test]
    fn renderer_event_first_participant_scene_link_and_relation_are_allowed() {
        let db = test_db();
        let project_id = insert_project(&db);
        let participant = insert_codex(&db, &project_id, "AI participant");
        let scene = insert_scene(&db, &project_id);
        let (participant_event, _) =
            create_event(&db, &project_id, "Empty participant event", vec![], vec![]);
        let (stamp_event, _) = create_event(&db, &project_id, "Empty stamp event", vec![], vec![]);
        let (cause_event, _) = create_event(&db, &project_id, "Empty cause event", vec![], vec![]);
        let (effect_event, _) =
            create_event(&db, &project_id, "Empty effect event", vec![], vec![]);
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'event'",
                rusqlite::params![project_id],
            )?;
            Ok(())
        })
        .expect("seed legacy events without authority rows");

        let participant_request = "legacy-empty-participant";
        agent_event_set_participants_with_authority_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id: project_id.clone(),
                session_id: "legacy-empty-participant-session".to_string(),
                surface: Some("in-app-agent".to_string()),
                event_id: participant_event.clone(),
                base_version: event_version(&db, &participant_event),
                codex_entry_ids: vec![participant.clone()],
                participant_roles: None,
            },
            renderer_agent_context(participant_request, "legacy-empty-participant:event"),
        )
        .expect("first AI participant must be allowed");
        assert!(participant_has(&db, &participant_event, &participant));

        let stamp_request = "legacy-empty-scene-link";
        let mut stamp = scene_payload(&project_id, &scene, &stamp_event);
        stamp.request_id = stamp_request.to_string();
        agent_scene_event_mutate_with_authority_impl(
            &db,
            stamp,
            true,
            Some(renderer_agent_context(
                stamp_request,
                "legacy-empty-scene-link:event",
            )),
        )
        .expect("first AI scene link must be allowed");
        assert!(scene_link_has(&db, &stamp_event, &scene));

        let relation_request = "legacy-empty-relation";
        let mut relation = relation_payload(&project_id, &cause_event, &effect_event);
        relation.request_id = relation_request.to_string();
        agent_event_relation_mutate_with_authority_impl(
            &db,
            relation,
            true,
            Some(renderer_agent_context(
                relation_request,
                "legacy-empty-relation:event",
            )),
        )
        .expect("first AI relation must be allowed");
        assert_eq!(relation_count(&db, &cause_event, &effect_event), 1);
    }

    #[test]
    fn renderer_foreshadow_update_allows_first_ai_value_for_empty_legacy_intent() {
        let db = test_db();
        let project_id = insert_project(&db);
        let foreshadow_id = insert_foreshadow_row(&db, &project_id);
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'foreshadow' AND entity_id = ?2",
                rusqlite::params![project_id, foreshadow_id],
            )?;
            Ok(())
        })
        .expect("seed empty legacy Foreshadow");

        let request_id = "legacy-empty-foreshadow-intent";
        renderer_agent_foreshadow_update_impl(
            &db,
            AgentForeshadowUpdatePayload {
                request_id: request_id.to_string(),
                project_id: project_id.clone(),
                session_id: "legacy-empty-foreshadow-session".to_string(),
                foreshadow_id: foreshadow_id.clone(),
                base_version: 0,
                title: None,
                intent: Some("AI intent".to_string()),
                notes: None,
                load_bearing: None,
                payoff_confirmed: None,
                abandoned: None,
                secret: None,
            },
            renderer_agent_context(request_id, "legacy-empty-foreshadow-intent:event"),
        )
        .expect("first AI value must fill an empty legacy Foreshadow intent");

        db.with_conn(|conn| {
            let state: (String, String) = conn.query_row(
                "SELECT intent, owner_kind FROM foreshadows
                   JOIN narrative_field_authority
                     ON narrative_field_authority.project_id = foreshadows.project_id
                    AND narrative_field_authority.entity_kind = 'foreshadow'
                    AND narrative_field_authority.entity_id = foreshadows.id
                    AND narrative_field_authority.field_path = '/intent'
                 WHERE foreshadows.project_id = ?1 AND foreshadows.id = ?2",
                rusqlite::params![project_id, foreshadow_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(state, ("AI intent".to_string(), "ai".to_string()));
            Ok(())
        })
        .expect("inspect filled legacy Foreshadow intent");
    }

    #[test]
    fn legacy_tree_node_presence_protects_title_move_and_empty_synopsis() {
        let db = test_db();
        let project_id = insert_project(&db);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, synopsis, sort_order)
                 VALUES ('legacy-tree-scene', ?1, 'scene', 'Legacy title', NULL, 'a0')",
                rusqlite::params![project_id],
            )?;
            Ok(())
        })
        .expect("seed legacy tree node");

        db.with_conn(|conn| {
            for path in ["/title", "/parentId", "/sortOrder", "/synopsis"] {
                let paths = vec![path.to_string()];
                let error = validate_agent_field_authority_for_entity(
                    conn,
                    &project_id,
                    "tree_node",
                    "legacy-tree-scene",
                    &paths,
                    "2026-08-15T00:00:00Z",
                )
                .expect_err("legacy tree node fields must fail closed");
                assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));
            }
            Ok(())
        })
        .expect("inspect legacy tree field authority");
    }

    #[test]
    fn renderer_event_participant_replace_preflights_legacy_association() {
        let db = test_db();
        let project_id = insert_project(&db);
        let participant_a = insert_codex(&db, &project_id, "Legacy participant");
        let participant_b = insert_codex(&db, &project_id, "Unauthorized participant");
        let (event_id, _) = create_event(
            &db,
            &project_id,
            "Legacy participant event",
            vec![participant_a.clone()],
            vec![],
        );
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'event' AND entity_id = ?2",
                rusqlite::params![project_id, event_id],
            )?;
            Ok(())
        })
        .expect("remove generated participant authority row");
        let version = event_version(&db, &event_id);
        let request_id = "legacy-event-participant-replace";
        let error = agent_event_set_participants_with_authority_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id: project_id.clone(),
                session_id: "legacy-event-participant-session".to_string(),
                surface: Some("in-app-agent".to_string()),
                event_id: event_id.clone(),
                base_version: version,
                codex_entry_ids: vec![participant_b.clone()],
                participant_roles: None,
            },
            renderer_agent_context(request_id, "legacy-event-participant:event"),
        )
        .expect_err("legacy participants must deny AI replacement before delete");
        assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));
        assert!(participant_has(&db, &event_id, &participant_a));
        assert!(!participant_has(&db, &event_id, &participant_b));
        assert_eq!(event_version(&db, &event_id), version);
    }

    #[test]
    fn renderer_scene_stamp_and_unstamp_preflight_legacy_association() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_a = insert_scene(&db, &project_id);
        let scene_b = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(
            &db,
            &project_id,
            "Legacy stamped event",
            vec![],
            vec![scene_a.clone()],
        );
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'event' AND entity_id = ?2",
                rusqlite::params![project_id, event_id],
            )?;
            Ok(())
        })
        .expect("remove generated scene authority row");

        let unstamp_request = "legacy-event-unstamp";
        let mut unstamp = scene_payload(&project_id, &scene_a, &event_id);
        unstamp.request_id = unstamp_request.to_string();
        let unstamp_error = agent_scene_event_mutate_with_authority_impl(
            &db,
            unstamp,
            false,
            Some(renderer_agent_context(
                unstamp_request,
                "legacy-event-unstamp:event",
            )),
        )
        .expect_err("legacy scene stamp must deny AI unstamp before delete");
        assert!(unstamp_error
            .to_string()
            .contains("NEX_FIELD_AUTHORITY_DENIED"));
        assert!(scene_link_has(&db, &event_id, &scene_a));

        let stamp_request = "legacy-event-stamp";
        let mut stamp = scene_payload(&project_id, &scene_b, &event_id);
        stamp.request_id = stamp_request.to_string();
        let stamp_error = agent_scene_event_mutate_with_authority_impl(
            &db,
            stamp,
            true,
            Some(renderer_agent_context(
                stamp_request,
                "legacy-event-stamp:event",
            )),
        )
        .expect_err("legacy scene association must deny AI stamp before insert");
        assert!(stamp_error
            .to_string()
            .contains("NEX_FIELD_AUTHORITY_DENIED"));
        assert!(!scene_link_has(&db, &event_id, &scene_b));
    }

    #[test]
    fn renderer_event_relation_add_and_remove_preflight_legacy_associations() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (cause_id, _) = create_event(&db, &project_id, "Cause", vec![], vec![]);
        let (effect_id, _) = create_event(&db, &project_id, "Effect", vec![], vec![]);
        let (new_effect_id, _) = create_event(&db, &project_id, "New effect", vec![], vec![]);
        let initial_relation = relation_payload(&project_id, &cause_id, &effect_id);
        agent_event_relation_mutate_impl(&db, initial_relation, true).expect("seed relation");
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'event'
                    AND entity_id IN (?2, ?3, ?4)",
                rusqlite::params![project_id, cause_id, effect_id, new_effect_id],
            )?;
            Ok(())
        })
        .expect("remove generated relation authority rows");

        let remove_request = "legacy-relation-remove";
        let mut remove = relation_payload(&project_id, &cause_id, &effect_id);
        remove.request_id = remove_request.to_string();
        let remove_error = agent_event_relation_mutate_with_authority_impl(
            &db,
            remove,
            false,
            Some(renderer_agent_context(
                remove_request,
                "legacy-relation-remove:event",
            )),
        )
        .expect_err("legacy relation must deny AI remove before delete");
        assert!(remove_error
            .to_string()
            .contains("NEX_FIELD_AUTHORITY_DENIED"));
        assert_eq!(relation_count(&db, &cause_id, &effect_id), 1);

        let add_request = "legacy-relation-add";
        let mut add = relation_payload(&project_id, &cause_id, &new_effect_id);
        add.request_id = add_request.to_string();
        let add_error = agent_event_relation_mutate_with_authority_impl(
            &db,
            add,
            true,
            Some(renderer_agent_context(
                add_request,
                "legacy-relation-add:event",
            )),
        )
        .expect_err("legacy relation must deny AI add before insert");
        assert!(add_error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));
        assert_eq!(relation_count(&db, &cause_id, &new_effect_id), 0);
    }

    #[test]
    fn mcp_relation_records_field_authority_for_both_endpoints() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (cause_id, _) = create_event(&db, &project_id, "MCP cause", vec![], vec![]);
        let (effect_id, _) = create_event(&db, &project_id, "MCP effect", vec![], vec![]);
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'event'
                    AND entity_id IN (?2, ?3)",
                rusqlite::params![project_id, cause_id, effect_id],
            )?;
            Ok(())
        })
        .expect("seed MCP events without authority rows");

        let mut add = relation_payload(&project_id, &cause_id, &effect_id);
        add.surface = Some("mcp".to_string());
        agent_event_relation_mutate_with_authority_impl(&db, add, true, None)
            .expect("MCP relation add must establish both endpoint authorities");
        assert_eq!(relation_count(&db, &cause_id, &effect_id), 1);

        db.with_conn(|conn| {
            for event_id in [&cause_id, &effect_id] {
                let owner: String = conn.query_row(
                    "SELECT owner_kind FROM narrative_field_authority
                      WHERE project_id = ?1 AND entity_kind = 'event'
                        AND entity_id = ?2 AND field_path = '/relations'",
                    rusqlite::params![project_id, event_id],
                    |row| row.get(0),
                )?;
                assert_eq!(owner, "ai");
            }
            Ok(())
        })
        .expect("inspect MCP relation authorities");

        let mut remove = relation_payload(&project_id, &cause_id, &effect_id);
        remove.surface = Some("mcp".to_string());
        agent_event_relation_mutate_with_authority_impl(&db, remove, false, None)
            .expect("MCP relation remove must validate both endpoint authorities");
        assert_eq!(relation_count(&db, &cause_id, &effect_id), 0);
    }

    #[test]
    fn renderer_foreshadow_update_preflights_legacy_intent_and_notes_before_patch() {
        let db = test_db();
        let project_id = insert_project(&db);
        let foreshadow_id = insert_foreshadow_row(&db, &project_id);
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'foreshadow' AND entity_id = ?2",
                rusqlite::params![project_id, foreshadow_id],
            )?;
            conn.execute(
                "UPDATE foreshadows SET intent = 'Human intent', notes = 'Human notes'
                  WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![foreshadow_id, project_id],
            )?;
            Ok(())
        })
        .expect("seed legacy Foreshadow fields");

        let request_id = "legacy-foreshadow-update";
        let error = renderer_agent_foreshadow_update_impl(
            &db,
            AgentForeshadowUpdatePayload {
                request_id: request_id.to_string(),
                project_id: project_id.clone(),
                session_id: "legacy-foreshadow-session".to_string(),
                foreshadow_id: foreshadow_id.clone(),
                base_version: 0,
                title: None,
                intent: Some(String::new()),
                notes: Some(String::new()),
                load_bearing: None,
                payoff_confirmed: None,
                abandoned: None,
                secret: None,
            },
            renderer_agent_context(request_id, "legacy-foreshadow-update:event"),
        )
        .expect_err("legacy Foreshadow fields must deny AI clear before patch");
        assert!(error.to_string().contains("NEX_FIELD_AUTHORITY_DENIED"));

        db.with_conn(|conn| {
            let state: (String, String, i64) = conn.query_row(
                "SELECT intent, notes, version FROM foreshadows WHERE id = ?1",
                rusqlite::params![foreshadow_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(
                state,
                ("Human intent".to_string(), "Human notes".to_string(), 0)
            );
            Ok(())
        })
        .expect("inspect unchanged Foreshadow after denied update");
    }

    #[test]
    fn native_field_authority_derives_update_and_association_paths() {
        let update = AppendChangeEvent {
            event_uid: "event-update".to_string(),
            scene_id: None,
            domain: "codex".to_string(),
            op_type: "entry.update".to_string(),
            entity_type: Some("codex_entry".to_string()),
            entity_id: Some("entry-1".to_string()),
            payload: json!({ "fields": ["name", "content"] }).to_string(),
            timestamp: 1,
        };
        assert_eq!(
            authority_paths_for_canonical_event(&update),
            vec!["/content".to_string(), "/name".to_string()]
        );

        let participants = AppendChangeEvent {
            event_uid: "event-participants".to_string(),
            scene_id: None,
            domain: "event".to_string(),
            op_type: "event.participants".to_string(),
            entity_type: Some("event".to_string()),
            entity_id: Some("event-1".to_string()),
            payload: json!({ "eventId": "event-1", "codexEntryIds": ["entry-1"] }).to_string(),
            timestamp: 1,
        };
        assert_eq!(
            authority_paths_for_canonical_event(&participants),
            vec!["/participants".to_string()]
        );

        let relation = AppendChangeEvent {
            event_uid: "event-relation".to_string(),
            scene_id: None,
            domain: "event".to_string(),
            op_type: "event.relation_add".to_string(),
            entity_type: Some("event".to_string()),
            entity_id: Some("event-1".to_string()),
            payload: json!({
                "causeEventId": "event-1",
                "effectEventId": "event-2"
            })
            .to_string(),
            timestamp: 1,
        };
        assert_eq!(
            authority_paths_for_canonical_event(&relation),
            vec!["/relations".to_string()]
        );
    }

    fn insert_project(db: &Database) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO projects (id, title) VALUES (?, 'Test')",
            &[Value::String(id.clone())],
            "run",
        )
        .expect("insert project");
        db.with_conn(|conn| {
            crate::narrative_extraction::ensure_scope_registry_in_tx(conn, &id, "fixture")
        })
        .expect("seed project scope registry");
        id
    }

    fn insert_scene(db: &Database, project_id: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content, sort_order)
             VALUES (?, ?, 'scene', 'Scene', '{}', 'a0')",
            &[
                Value::String(id.clone()),
                Value::String(project_id.to_string()),
            ],
            "run",
        )
        .expect("insert scene");
        id
    }

    fn table_count(db: &Database, table: &str) -> i64 {
        db.with_conn(|conn| {
            Ok(
                conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })?,
            )
        })
        .expect("count rows")
    }

    fn json_keys(v: &serde_json::Value) -> Vec<String> {
        let mut keys: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    }

    fn fixture_keys(v: &serde_json::Value) -> Vec<String> {
        let mut keys: Vec<String> = v
            .as_array()
            .unwrap()
            .iter()
            .map(|k| k.as_str().unwrap().to_string())
            .collect();
        keys.sort();
        keys
    }

    #[test]
    fn agent_bundle_is_fail_closed_and_cannot_mutate_domain_or_feed_tables() {
        let db = test_db();
        let project_id = insert_project(&db);
        let feed_table = "narrative_change_cursors";
        let seed_sql = format!(
            "INSERT INTO \"{feed_table}\"
             (project_id, consumer_id, acknowledged_through_sequence, updated_at)
             VALUES (?1, 'native-consumer', 0, datetime('now'))"
        );
        db.execute(&seed_sql, &[Value::String(project_id.clone())], "run")
            .expect("trusted Native setup");

        let attempts = [
            (
                format!(
                    "WITH incoming(project_id, consumer_id, seq) AS (VALUES (?1, ?2, 0))
                     INSERT INTO \"{feed_table}\"
                     (project_id, consumer_id, acknowledged_through_sequence, updated_at)
                     SELECT project_id, consumer_id, seq, datetime('now') FROM incoming"
                ),
                vec![
                    Value::String(project_id.clone()),
                    Value::String("bundle-consumer".to_string()),
                ],
            ),
            (
                format!(
                    "WITH next(seq) AS (VALUES (999))
                     UPDATE \"{feed_table}\"
                     SET acknowledged_through_sequence = (SELECT seq FROM next)
                     WHERE project_id = ?1 AND consumer_id = 'native-consumer'"
                ),
                vec![Value::String(project_id.clone())],
            ),
            (
                format!(
                    "/* comments and quoted identifiers do not bypass SQLite authority */
                     DELETE FROM \"{feed_table}\"
                     WHERE project_id = ?1 AND consumer_id = 'native-consumer'"
                ),
                vec![Value::String(project_id.clone())],
            ),
            (
                format!("ALTER TABLE \"{feed_table}\" RENAME TO escaped_feed"),
                vec![],
            ),
            (format!("DROP TABLE \"{feed_table}\""), vec![]),
            ("COMMIT".to_string(), vec![]),
        ];

        for (index, (feed_sql, feed_params)) in attempts.into_iter().enumerate() {
            let entity_id = format!("bundle-snippet-{index}");
            let error = agent_write_bundle_impl(
                &db,
                AgentWriteBundlePayload {
                    project_id: project_id.clone(),
                    session_id: "bundle-session".to_string(),
                    surface: "test".to_string(),
                    statements: vec![
                        BatchStatement {
                            sql: "INSERT INTO snippets (id, project_id, title, content)
                                  VALUES (?1, ?2, 'Should roll back', '{}')"
                                .to_string(),
                            params: vec![
                                Value::String(entity_id.clone()),
                                Value::String(project_id.clone()),
                            ],
                            method: "run".to_string(),
                        },
                        BatchStatement {
                            sql: feed_sql,
                            params: feed_params,
                            method: "run".to_string(),
                        },
                    ],
                    undo_journal: UndoJournalPayload {
                        entity_kind: "snippet".to_string(),
                        entity_id,
                        op_kind: "create".to_string(),
                        before_json: None,
                        after_json: Some(r#"{"title":"Should roll back"}"#.to_string()),
                        base_version: 0,
                        result_version: 1,
                    },
                    change_event: ChangeEventPayload {
                        event_uid: format!("bundle-event-{index}"),
                        scene_id: None,
                        domain: "snippet".to_string(),
                        op_type: "create".to_string(),
                        entity_type: Some("snippet".to_string()),
                        entity_id: Some(format!("bundle-snippet-{index}")),
                        payload: "{}".to_string(),
                        timestamp: 1,
                    },
                },
            )
            .expect_err("generic SQL bundles must require a typed Native writer");
            assert!(
                error
                    .to_string()
                    .contains("AGENT_WRITE_BUNDLE_TYPED_WRITER_REQUIRED"),
                "unexpected denial: {error}"
            );
            assert_eq!(table_count(&db, "snippets"), 0);
            assert_eq!(table_count(&db, "undo_journal"), 0);
            assert_eq!(table_count(&db, "change_events"), 0);
            assert_eq!(table_count(&db, feed_table), 1);
            let (canonical_table, escaped_table): (i64, i64) = db
                .with_conn(|conn| {
                    Ok((
                        conn.query_row(
                            "SELECT COUNT(*) FROM sqlite_master
                              WHERE type = 'table' AND name = ?1",
                            [feed_table],
                            |row| row.get(0),
                        )?,
                        conn.query_row(
                            "SELECT COUNT(*) FROM sqlite_master
                              WHERE type = 'table' AND name = 'escaped_feed'",
                            [],
                            |row| row.get(0),
                        )?,
                    ))
                })
                .expect("inspect protected table identity");
            assert_eq!(canonical_table, 1, "protected table must retain its name");
            assert_eq!(escaped_table, 0, "rename attempt must roll back");

            // Fail-closed rejection must not leave any SQLite authorizer or
            // transaction state behind on the shared connection.
            let trusted_update = format!(
                "UPDATE \"{feed_table}\"
                 SET acknowledged_through_sequence = ?1
                 WHERE project_id = ?2 AND consumer_id = 'native-consumer'"
            );
            db.execute(
                &trusted_update,
                &[
                    Value::from((index + 1) as i64),
                    Value::String(project_id.clone()),
                ],
                "run",
            )
            .expect("scoped authorizer restored before Native mutation");
        }

        let acknowledged: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    &format!(
                        "SELECT acknowledged_through_sequence FROM \"{feed_table}\"
                         WHERE project_id = ?1 AND consumer_id = 'native-consumer'"
                    ),
                    rusqlite::params![project_id],
                    |row| row.get(0),
                )?)
            })
            .expect("read Native cursor");
        assert_eq!(acknowledged, 6);
    }

    #[test]
    fn codex_create_matches_parity_fixture_in_app() {
        let fixture: serde_json::Value = serde_json::from_str(CODEX_FIXTURE).unwrap();
        let db = test_db();
        let project_id = insert_project(&db);

        agent_codex_create_impl(
            &db,
            AgentCodexCreatePayload {
                request_id: Some("agent-tool:codex-parity".to_string()),
                entry_id: None,
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                type_slug: "character".to_string(),
                name: "Alice".to_string(),
                summary: Some("summary".to_string()),
                content: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                source_chat_message_id: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: vec![AuthorshipSpanInput {
                    from_pos: 0,
                    to_pos: 7,
                    source: fixture["authorshipSpan"]["source"]
                        .as_str()
                        .unwrap()
                        .to_string(),
                    model: None,
                    timestamp: None,
                    chat_msg_id: None,
                    trace_id: None,
                }],
            },
        )
        .unwrap();

        db.with_conn(|conn| {
            // changeEvent contract
            let ce = &fixture["changeEvent"];
            let (domain, op_type, entity_type, payload): (String, String, String, String) = conn
                .query_row(
                    "SELECT domain, op_type, entity_type, payload FROM change_events",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
            assert_eq!(domain, ce["domain"].as_str().unwrap());
            assert_eq!(op_type, ce["opType"].as_str().unwrap());
            assert_eq!(entity_type, ce["entityType"].as_str().unwrap());
            let payload: serde_json::Value = serde_json::from_str(&payload)?;
            let payload_keys = json_keys(&payload);
            let required_payload_keys = fixture_keys(&ce["payloadKeys"]);
            let audit_payload_keys = fixture_keys(&ce["auditPayloadKeys"]);
            for key in &required_payload_keys {
                assert!(
                    payload_keys.contains(key),
                    "in-app change_event payload is missing required parity key '{key}'"
                );
            }
            for key in &payload_keys {
                assert!(
                    required_payload_keys.contains(key) || audit_payload_keys.contains(key),
                    "in-app change_event payload key '{key}' is absent from the parity contract"
                );
            }
            assert!(
                payload["requestHash"]
                    .as_str()
                    .is_some_and(|hash| hash.len() == 64),
                "request-aware in-app create must record its idempotency audit hash"
            );

            // undoJournal contract
            let uj = &fixture["undoJournal"];
            let (entity_kind, op_kind, before, after): (String, String, Option<String>, String) =
                conn.query_row(
                    "SELECT entity_kind, op_kind, before_json, after_json FROM undo_journal",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
            assert_eq!(entity_kind, uj["entityKind"].as_str().unwrap());
            assert_eq!(op_kind, uj["opKind"].as_str().unwrap());
            assert!(uj["beforeJson"].is_null() == before.is_none());
            let after: serde_json::Value = serde_json::from_str(&after)?;
            for key in fixture_keys(&uj["afterJsonKeys"]) {
                assert!(
                    after.get(&key).is_some(),
                    "in-app after_json is missing fixture key '{key}'"
                );
            }

            // authorshipSpan contract
            let span_fixture = &fixture["authorshipSpan"];
            let owner_lane = span_fixture["ownerLane"].as_str().unwrap();
            let owner: Option<String> = conn.query_row(
                &format!("SELECT {owner_lane} FROM authorship_spans"),
                [],
                |r| r.get(0),
            )?;
            assert!(owner.is_some(), "in-app span owner lane drifted");
            let source: String =
                conn.query_row("SELECT source FROM authorship_spans", [], |r| r.get(0))?;
            assert_eq!(source, span_fixture["source"].as_str().unwrap());

            // Canonical create writers keep the caller's stable logical
            // request identity distinct from the generated audit event uid.
            let (feed_request_id, source_event_uid, origin): (String, String, String) = conn
                .query_row(
                    "SELECT request_id, source_change_event_uid, origin
                       FROM narrative_change_transactions",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?;
            assert_eq!(feed_request_id, "agent-tool:codex-parity");
            assert_ne!(feed_request_id, source_event_uid);
            assert_eq!(origin, "ai-apply");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn mcp_codex_create_records_ai_field_authority() {
        let db = test_db();
        let project_id = insert_project(&db);
        let result = agent_codex_create_with_tags_impl(
            &db,
            AgentCodexCreatePayload {
                request_id: Some("mcp-codex-create-authority".to_string()),
                entry_id: None,
                project_id: project_id.clone(),
                session_id: "mcp-session".to_string(),
                surface: Some("mcp".to_string()),
                type_slug: "character".to_string(),
                name: "MCP Character".to_string(),
                summary: Some("Created by MCP".to_string()),
                content: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                source_chat_message_id: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: Vec::new(),
            },
            None,
        )
        .expect("MCP Codex create must succeed");
        let entry_id = result["entityId"].as_str().expect("entity id");
        db.with_conn(|conn| {
            let authority_rows: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_field_authority
                  WHERE project_id = ?1 AND entity_kind = 'codex-entry'
                    AND entity_id = ?2 AND owner_kind = 'ai'",
                rusqlite::params![project_id, entry_id],
                |row| row.get(0),
            )?;
            assert_eq!(authority_rows, CODEX_ENTRY_AUTHORITY_FIELDS.len() as i64);
            Ok(())
        })
        .expect("inspect MCP Codex field authority");
    }

    #[test]
    fn codex_create_retries_return_original_result_and_conflict_on_payload_change() {
        let db = test_db();
        let project_id = insert_project(&db);
        let payload = AgentCodexCreatePayload {
            request_id: Some("agent-tool:codex-request-1".to_string()),
            entry_id: None,
            project_id,
            session_id: "sess".to_string(),
            surface: None,
            type_slug: "character".to_string(),
            name: "Alice".to_string(),
            summary: None,
            content: Some(
                json!({
                    "type": "doc",
                    "content": [{
                        "type": "text",
                        "text": "AI prose",
                        "marks": [{
                            "type": "authorship",
                            "attrs": { "source": "ai", "timestamp": "first-attempt" }
                        }]
                    }]
                })
                .to_string(),
            ),
            aliases: None,
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            parent_id: None,
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: vec![],
        };
        let first = agent_codex_create_impl(&db, payload.clone()).expect("first create");
        assert_ne!(first["entityId"], "agent-tool:codex-request-1");
        assert_eq!(first["undoJournalId"], "agent-tool:codex-request-1");
        let mut retry_payload = payload.clone();
        retry_payload.session_id = "sess-after-restart".to_string();
        retry_payload.summary = Some(String::new());
        retry_payload.content = Some(
            json!({
                "content": [{
                    "marks": [{
                        "attrs": { "timestamp": "retry-attempt", "source": "ai" },
                        "type": "authorship"
                    }],
                    "text": "AI prose",
                    "type": "text"
                }],
                "type": "doc"
            })
            .to_string(),
        );
        let retry = agent_codex_create_impl(&db, retry_payload)
            .expect("retry ignores session, JSON key order, and authorship timestamp");
        assert_eq!(retry, first);
        assert_eq!(table_count(&db, "codex_entries"), 1);
        assert_eq!(table_count(&db, "undo_journal"), 1);
        assert_eq!(table_count(&db, "change_events"), 1);
        assert_eq!(table_count(&db, "narrative_change_transactions"), 1);
        assert_eq!(table_count(&db, "narrative_change_events"), 1);
        db.with_conn(|conn| {
            let (request_id, origin, undo_journal_id): (String, String, Option<String>) = conn
                .query_row(
                    "SELECT request_id, origin, undo_journal_id
                       FROM narrative_change_transactions",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?;
            assert_eq!(request_id, "agent-tool:codex-request-1");
            assert_eq!(origin, "ai-apply");
            assert_eq!(
                undo_journal_id.as_deref(),
                Some("agent-tool:codex-request-1")
            );
            Ok(())
        })
        .unwrap();

        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM codex_entries WHERE id = ?1",
                rusqlite::params![first["entityId"].as_str().expect("entity id")],
            )?;
            Ok(())
        })
        .unwrap();
        let deleted_retry =
            agent_codex_create_impl(&db, payload.clone()).expect("deleted request replay");
        assert_eq!(deleted_retry, first);
        assert_eq!(table_count(&db, "codex_entries"), 0);

        let mut conflicting = payload;
        conflicting.name = "Mallory".to_string();
        let error = agent_codex_create_impl(&db, conflicting).expect_err("payload conflict");
        assert!(error
            .to_string()
            .contains("AGENT_CODEX_CREATE_IDEMPOTENCY_CONFLICT"));
        assert_eq!(table_count(&db, "codex_entries"), 0);
    }

    #[test]
    fn renderer_codex_create_retry_ignores_transport_session_and_event_identity() {
        let db = test_db();
        let project_id = insert_project(&db);
        let payload = AgentCodexCreatePayload {
            request_id: None,
            entry_id: Some("renderer-codex-entry".to_string()),
            project_id: project_id.clone(),
            session_id: "renderer-session".to_string(),
            surface: Some("manual".to_string()),
            type_slug: "character".to_string(),
            name: "Alice".to_string(),
            summary: None,
            content: None,
            aliases: None,
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            parent_id: None,
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: vec![],
        };
        let mut context =
            renderer_agent_context("renderer-create-request", "renderer-create-event");
        context.context_mode = Some("always".to_string());
        context.icon = Some("star".to_string());
        context.children_budget = Some("standard".to_string());
        context.notes = Some("private".to_string());
        let first = renderer_codex_create_impl(&db, payload.clone(), context.clone())
            .expect("first renderer create");

        let mut retry_payload = payload;
        retry_payload.session_id = "renderer-session-after-restart".to_string();
        let mut retry_context = context;
        retry_context.event_uid = "renderer-event-after-restart".to_string();
        let retry = renderer_codex_create_impl(&db, retry_payload, retry_context)
            .expect("renderer durable request replay");

        assert_eq!(retry, first);
        assert_eq!(table_count(&db, "codex_entries"), 1);
        assert_eq!(table_count(&db, "undo_journal"), 1);
        assert_eq!(table_count(&db, "change_events"), 1);
        assert_eq!(table_count(&db, "narrative_change_transactions"), 1);
        assert_eq!(table_count(&db, "narrative_change_events"), 1);
        db.with_conn(|conn| {
            let row: (String, Option<String>, String, Option<String>) = conn.query_row(
                "SELECT context_mode, icon, children_budget, notes
                   FROM codex_entries WHERE id = 'renderer-codex-entry' AND project_id = ?1",
                [&project_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            assert_eq!(
                row,
                (
                    "always".to_string(),
                    Some("star".to_string()),
                    "standard".to_string(),
                    Some("private".to_string()),
                )
            );
            Ok(())
        })
        .expect("inspect renderer create fields");
    }

    #[test]
    fn renderer_codex_delete_emits_deterministic_cascade_facts_in_one_transaction() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "cascade-root", "Root", 4);
        grant_agent_codex_authority(&db, &project_id, "cascade-root");
        let mut child = tracked_codex_create_payload(&project_id, "cascade-child", "Child", 5);
        child.parent_id = Some("cascade-root".to_string());
        agent_codex_create_impl(&db, child).expect("create cascade child");
        db.with_conn(|conn| {
            conn.execute_batch(&format!(
                "INSERT INTO codex_relations
                   (id, project_id, from_codex_id, to_codex_id, semantic_key)
                 VALUES ('cascade-relation', '{project_id}', 'cascade-root', 'cascade-child', 'cascade');
                 INSERT INTO codex_entry_phases (id, entry_id, label)
                 VALUES ('cascade-phase', 'cascade-root', 'Before');
                 INSERT INTO codex_detail_definitions
                   (id, project_id, type_slug, name)
                 VALUES ('cascade-definition', '{project_id}', 'character', 'Fact');
                 INSERT INTO codex_detail_values
                   (id, entry_id, definition_id, value)
                 VALUES ('cascade-detail', 'cascade-root', 'cascade-definition', 'value');
                 INSERT INTO codex_tags (id, project_id, name)
                 VALUES ('cascade-tag', '{project_id}', 'Tag');
                 INSERT INTO codex_entry_tags (entry_id, tag_id)
                 VALUES ('cascade-root', 'cascade-tag');"
            ))?;
            Ok(())
        })
        .expect("seed Codex cascade");

        let result = renderer_codex_delete_impl(
            &db,
            AgentCodexDeletePayload {
                project_id: project_id.clone(),
                session_id: "cascade-session".to_string(),
                surface: Some("manual".to_string()),
                entry_id: "cascade-root".to_string(),
                base_version: 1,
            },
            {
                let mut context =
                    renderer_agent_context("cascade-delete-request", "cascade-delete-event");
                context.canonical_payload = Some(json!({ "name": "Root", "type": "character" }));
                context
            },
        )
        .expect("delete Codex cascade");

        let transaction_id = result["maintenanceTransactionId"]
            .as_str()
            .expect("maintenance transaction id");
        let delete_journal_id = result["undoJournalId"]
            .as_str()
            .expect("delete Undo Journal id")
            .to_string();
        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT object_key_json, mutation_kind
                   FROM narrative_change_events
                  WHERE project_id = ?1 AND transaction_id = ?2
                  ORDER BY event_ordinal",
            )?;
            let rows = statement
                .query_map(rusqlite::params![project_id, transaction_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let object_keys = rows
                .iter()
                .map(|(raw, _)| serde_json::from_str::<Value>(raw))
                .collect::<serde_json::Result<Vec<_>>>()?;
            assert_eq!(
                object_keys,
                vec![
                    json!({ "kind": "codex-entry", "entryId": "cascade-root" }),
                    json!({ "kind": "codex-relation", "relationId": "cascade-relation" }),
                    json!({ "kind": "codex-phase", "phaseId": "cascade-phase" }),
                    json!({ "kind": "codex-detail-value", "valueId": "cascade-detail" }),
                    json!({ "kind": "codex-entry", "entryId": "cascade-child" }),
                ]
            );
            assert_eq!(
                rows.iter()
                    .map(|(_, mutation)| mutation.as_str())
                    .collect::<Vec<_>>(),
                vec!["delete", "delete", "delete", "delete", "update"]
            );
            let canonical_payload: String = conn.query_row(
                "SELECT payload FROM change_events
                  WHERE project_id = ?1 AND event_uid = 'cascade-delete-event'",
                [&project_id],
                |row| row.get(0),
            )?;
            let canonical_payload: Value = serde_json::from_str(&canonical_payload)?;
            assert_eq!(
                canonical_payload["authorityRoute"],
                "interactive-agent-command"
            );
            assert_eq!(canonical_payload["authorityCaller"], "chat-tool-executor");
            assert_eq!(canonical_payload["authorityEvidence"]["validated"], true);
            assert_eq!(
                canonical_payload["cascade"]["relationIds"],
                json!(["cascade-relation"])
            );
            assert_eq!(
                canonical_payload["cascade"]["phaseIds"],
                json!(["cascade-phase"])
            );
            assert_eq!(
                canonical_payload["cascade"]["detailValueIds"],
                json!(["cascade-detail"])
            );
            assert_eq!(
                canonical_payload["cascade"]["tagIds"],
                json!(["cascade-tag"])
            );
            assert_eq!(
                canonical_payload["cascade"]["childEntryIds"],
                json!(["cascade-child"])
            );
            let child_parent: Option<String> = conn.query_row(
                "SELECT parent_id FROM codex_entries WHERE id = 'cascade-child'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(child_parent, None);
            Ok(())
        })
        .expect("inspect deterministic cascade facts");

        let mut restore_payload =
            tracked_codex_create_payload(&project_id, "cascade-root", "stale renderer copy", 1);
        restore_payload.request_id = None;
        restore_payload.session_id = "cascade-restore-session".to_string();
        restore_payload.surface = Some("manual".to_string());
        let restore_context = RendererCanonicalWriteContext {
            request_id: "cascade-restore-request".to_string(),
            event_uid: "cascade-restore-event".to_string(),
            authority_session_id: None,
            origin: NarrativeChangeOrigin::Undo,
            authority_route: "history-replay".to_string(),
            caller: "history-controller".to_string(),
            controls: renderer_authority_fields("history-replay", "history-controller").2,
            provenance: None,
            writes_authority_protected_field: false,
            original_transaction_id: Some(transaction_id.to_string()),
            undo_journal_id: Some(delete_journal_id.clone()),
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            canonical_payload: None,
        };
        let restored =
            renderer_codex_create_impl(&db, restore_payload.clone(), restore_context.clone())
                .expect("restore complete Codex delete cascade");
        let restore_transaction_id = restored["maintenanceTransactionId"]
            .as_str()
            .expect("restore maintenance transaction id");
        db.with_conn(|conn| {
            let restored_counts: (i64, i64, i64, i64, i64) = conn.query_row(
                "SELECT
                   (SELECT COUNT(*) FROM codex_entries WHERE id = 'cascade-root'),
                   (SELECT COUNT(*) FROM codex_relations WHERE id = 'cascade-relation'),
                   (SELECT COUNT(*) FROM codex_entry_phases WHERE id = 'cascade-phase'),
                   (SELECT COUNT(*) FROM codex_detail_values WHERE id = 'cascade-detail'),
                   (SELECT COUNT(*) FROM codex_entry_tags
                     WHERE entry_id = 'cascade-root' AND tag_id = 'cascade-tag')",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )?;
            assert_eq!(restored_counts, (1, 1, 1, 1, 1));
            let root: (String, i64) = conn.query_row(
                "SELECT name, version FROM codex_entries WHERE id = 'cascade-root'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(root, ("Root".to_string(), 2));
            let child: (Option<String>, i64) = conn.query_row(
                "SELECT parent_id, version FROM codex_entries WHERE id = 'cascade-child'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(child, (Some("cascade-root".to_string()), 2));
            let rows = conn
                .prepare(
                    "SELECT object_key_json, mutation_kind
                       FROM narrative_change_events
                      WHERE project_id = ?1 AND transaction_id = ?2
                      ORDER BY event_ordinal",
                )?
                .query_map(
                    rusqlite::params![project_id, restore_transaction_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(
                rows.iter().map(|row| row.1.as_str()).collect::<Vec<_>>(),
                vec!["restore", "restore", "restore", "restore", "update"]
            );
            Ok(())
        })
        .expect("inspect complete cascade restore");

        restore_payload.session_id = "cascade-restore-after-restart".to_string();
        let mut retry_context = restore_context.clone();
        retry_context.event_uid = "cascade-restore-event-after-restart".to_string();
        let retry = renderer_codex_create_impl(&db, restore_payload, retry_context)
            .expect("replay complete cascade restore");
        assert_eq!(retry, restored);

        renderer_codex_delete_impl(
            &db,
            AgentCodexDeletePayload {
                project_id: project_id.clone(),
                session_id: "cascade-redo-session".to_string(),
                surface: Some("manual".to_string()),
                entry_id: "cascade-root".to_string(),
                base_version: 2,
            },
            RendererCanonicalWriteContext {
                request_id: "cascade-redo-delete-request".to_string(),
                event_uid: "cascade-redo-delete-event".to_string(),
                authority_session_id: None,
                origin: NarrativeChangeOrigin::Redo,
                authority_route: "history-replay".to_string(),
                caller: "history-controller".to_string(),
                controls: renderer_authority_fields("history-replay", "history-controller").2,
                provenance: None,
                writes_authority_protected_field: false,
                original_transaction_id: Some(transaction_id.to_string()),
                undo_journal_id: Some(delete_journal_id.clone()),
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                canonical_payload: None,
            },
        )
        .expect("redo cascade delete");
        let baseline_change_events = table_count(&db, "change_events");
        let baseline_transactions = table_count(&db, "narrative_change_transactions");
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_codex_cascade_restore_feed
                 BEFORE INSERT ON narrative_change_events
                 WHEN NEW.canonical_change_event_uid = 'cascade-restore-fail-event'
                 BEGIN
                   SELECT RAISE(ABORT, 'forced Codex cascade restore Feed failure');
                 END;",
            )?;
            Ok(())
        })
        .expect("install cascade restore Feed failure trigger");
        let mut failed_restore_payload =
            tracked_codex_create_payload(&project_id, "cascade-root", "ignored", 1);
        failed_restore_payload.request_id = None;
        failed_restore_payload.session_id = "cascade-restore-fail-session".to_string();
        failed_restore_payload.surface = Some("manual".to_string());
        let error = renderer_codex_create_impl(
            &db,
            failed_restore_payload,
            RendererCanonicalWriteContext {
                request_id: "cascade-restore-fail-request".to_string(),
                event_uid: "cascade-restore-fail-event".to_string(),
                authority_session_id: None,
                origin: NarrativeChangeOrigin::Undo,
                authority_route: "history-replay".to_string(),
                caller: "history-controller".to_string(),
                controls: renderer_authority_fields("history-replay", "history-controller").2,
                provenance: None,
                writes_authority_protected_field: false,
                original_transaction_id: Some(transaction_id.to_string()),
                undo_journal_id: Some(delete_journal_id),
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                canonical_payload: None,
            },
        )
        .expect_err("Feed failure must roll back the complete Codex restore");
        assert!(
            error
                .to_string()
                .contains("forced Codex cascade restore Feed failure"),
            "{error:#}"
        );
        db.with_conn(|conn| {
            let state: (i64, i64, i64, i64, i64, Option<String>) = conn.query_row(
                "SELECT
                   (SELECT COUNT(*) FROM codex_entries WHERE id = 'cascade-root'),
                   (SELECT COUNT(*) FROM codex_relations WHERE id = 'cascade-relation'),
                   (SELECT COUNT(*) FROM codex_entry_phases WHERE id = 'cascade-phase'),
                   (SELECT COUNT(*) FROM codex_detail_values WHERE id = 'cascade-detail'),
                   (SELECT COUNT(*) FROM codex_entry_tags
                     WHERE entry_id = 'cascade-root' AND tag_id = 'cascade-tag'),
                   (SELECT parent_id FROM codex_entries WHERE id = 'cascade-child')",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )?;
            assert_eq!(state, (0, 0, 0, 0, 0, None));
            let idempotency_rows: i64 = conn.query_row(
                "SELECT COUNT(*) FROM idempotency_requests
                  WHERE request_id = 'cascade-restore-fail-request'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(idempotency_rows, 0);
            Ok(())
        })
        .expect("inspect rolled back cascade restore");
        assert_eq!(table_count(&db, "change_events"), baseline_change_events);
        assert_eq!(
            table_count(&db, "narrative_change_transactions"),
            baseline_transactions
        );
    }

    fn link_foreshadow_fixture(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        foreshadow_id: &str,
    ) {
        let now = chrono::Utc::now().timestamp_millis();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO foreshadows
                   (id, project_id, title, payoff_confirmed, abandoned, secret,
                    version, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 0, 0, 0, 0, ?4, ?4)",
                rusqlite::params![foreshadow_id, project_id, foreshadow_id, now],
            )?;
            conn.execute(
                "INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id)
                 VALUES (?1, ?2)",
                rusqlite::params![foreshadow_id, entry_id],
            )?;
            Ok(())
        })
        .expect("seed linked Foreshadow");
    }

    fn renderer_update_context(request_id: &str, event_uid: &str) -> RendererCanonicalWriteContext {
        let mut context = renderer_agent_context(request_id, event_uid);
        context.canonical_payload = Some(json!({
            "fields": ["name"],
            "before": { "name": "Before" },
            "after": { "name": "After" },
        }));
        context
    }

    /// 通常の writer で作った phase の変更（台帳の連続性の試験で使う）。
    fn writer_phase_mutation(
        project_id: &str,
        operation: &str,
        request: &str,
        phase_id: &str,
        extra: Value,
    ) -> crate::codex_writes::AgentCodexMutationPayload {
        let mut fields = json!({
            "operation": operation,
            "projectId": project_id,
            "requestId": request,
            "sessionId": "writer-phase-session",
            "eventUid": format!("{request}-event"),
            "origin": "human",
            "surface": "manual",
            "phaseId": phase_id,
        });
        for (key, value) in extra.as_object().expect("extra fields") {
            fields[key] = value.clone();
        }
        serde_json::from_value(fields).expect("phase mutation payload")
    }

    /// 項目に、hidden で、値（detailOverrides）を持つ phase を、writer（phase.create）で作る。
    /// 台帳の before／after に値が入る形なので、「空の detailOverrides を足しただけ」の実装は通らない。
    fn seed_hidden_writer_phase_with_value(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        phase_id: &str,
    ) {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
                 VALUES (?1, ?2, 'character', 'Fact')",
                rusqlite::params![format!("{phase_id}-definition"), project_id],
            )?;
            Ok(())
        })
        .expect("seed a detail definition");
        crate::codex_writes::agent_codex_mutate_impl(
            db,
            writer_phase_mutation(
                project_id,
                "phase.create",
                &format!("{phase_id}-create"),
                phase_id,
                json!({
                    "entryId": entry_id,
                    "label": "Before",
                    "contextModeOverride": "hidden",
                    "detailOverrides": [
                        { "definitionId": format!("{phase_id}-definition"), "value": "secret" }
                    ],
                }),
            ),
        )
        .expect("the writer creates a hidden phase with a value");
    }

    /// 通常の writer（phase.create）で作った phase を持つ項目の削除と、Undo での復元が、台帳の連続性を
    /// 切らないこと。削除の before と、戻した後の after が、phase.create／phase.update が台帳に残す形
    /// （detailOverrides を含む）と同じでなければ、次の事象が NARRATIVE_CHANGE_FEED_DISCONTINUITY で拒否される。
    /// 上の試験は phase を SQL で直接入れるため、先行する台帳の事象が無く、この連続性の検査を欠いていた。
    #[test]
    fn codex_delete_and_undo_chain_with_a_phase_the_writer_created() {
        use crate::codex_writes::agent_codex_mutate_impl;
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "chain-root", "Root", 4);
        grant_agent_codex_authority(&db, &project_id, "chain-root");
        seed_hidden_writer_phase_with_value(&db, &project_id, "chain-root", "chain-phase");

        let result = renderer_codex_delete_impl(
            &db,
            AgentCodexDeletePayload {
                project_id: project_id.clone(),
                session_id: "chain-delete-session".to_string(),
                surface: Some("manual".to_string()),
                entry_id: "chain-root".to_string(),
                base_version: 1,
            },
            {
                let mut context =
                    renderer_agent_context("chain-delete-request", "chain-delete-event");
                context.canonical_payload = Some(json!({ "name": "Root", "type": "character" }));
                context
            },
        )
        .expect("an entry with a writer-created phase must delete");
        let transaction_id = result["maintenanceTransactionId"]
            .as_str()
            .expect("maintenance transaction id");
        let delete_journal_id = result["undoJournalId"]
            .as_str()
            .expect("delete Undo Journal id")
            .to_string();

        let mut restore_payload =
            tracked_codex_create_payload(&project_id, "chain-root", "stale renderer copy", 1);
        restore_payload.request_id = None;
        restore_payload.session_id = "chain-restore-session".to_string();
        restore_payload.surface = Some("manual".to_string());
        let restore_context = RendererCanonicalWriteContext {
            request_id: "chain-restore-request".to_string(),
            event_uid: "chain-restore-event".to_string(),
            authority_session_id: None,
            origin: NarrativeChangeOrigin::Undo,
            authority_route: "history-replay".to_string(),
            caller: "history-controller".to_string(),
            controls: renderer_authority_fields("history-replay", "history-controller").2,
            provenance: None,
            writes_authority_protected_field: false,
            original_transaction_id: Some(transaction_id.to_string()),
            undo_journal_id: Some(delete_journal_id),
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            canonical_payload: None,
        };
        renderer_codex_create_impl(&db, restore_payload, restore_context)
            .expect("restore the Codex delete cascade");

        // 戻した phase の最初の更新が、台帳の連続性で拒否されない。
        agent_codex_mutate_impl(
            &db,
            writer_phase_mutation(
                &project_id,
                "phase.update",
                "chain-update",
                "chain-phase",
                json!({ "baseVersion": 0, "label": "After" }),
            ),
        )
        .expect("the restored phase must update without a feed discontinuity");
        let state: (String, Option<String>, i64) = db
            .with_conn(|conn| {
                let phase: (String, Option<String>) = conn.query_row(
                    "SELECT label, context_mode_override FROM codex_entry_phases
                      WHERE id = 'chain-phase'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                let values: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM codex_phase_detail_overrides
                      WHERE phase_id = 'chain-phase'",
                    [],
                    |row| row.get(0),
                )?;
                Ok((phase.0, phase.1, values))
            })
            .expect("read the restored phase");
        assert_eq!(state.0, "After");
        // hidden の印は Undo の復元でも保たれる。
        assert_eq!(state.1.as_deref(), Some("hidden"));
        // 既存の制限：Undo の journal は phase ごとの値を持たないので、値は戻らない（この修正の範囲外）。
        assert_eq!(state.2, 0);
    }

    /// journal の undo／redo（AI の削除の取り消しと、やり直し）でも、writer で作った phase の台帳が切れない。
    /// redo の before は、復元した行から集める。その復元の after が行の実際の状態と同じでなければ、
    /// 2 回目の削除が DISCONTINUITY で拒否される。
    #[test]
    fn codex_journal_undo_and_redo_chain_with_a_phase_the_writer_created() {
        use crate::codex_writes::agent_codex_mutate_impl;
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "journal-root", "Root", 4);
        seed_hidden_writer_phase_with_value(&db, &project_id, "journal-root", "journal-phase");
        let deleted = agent_codex_delete_impl(
            &db,
            AgentCodexDeletePayload {
                project_id: project_id.clone(),
                session_id: "journal-session".to_string(),
                surface: None,
                entry_id: "journal-root".to_string(),
                base_version: 1,
            },
        )
        .expect("the Agent deletes an entry with a writer-created phase");
        let journal = deleted["undoJournalId"]
            .as_str()
            .expect("delete journal")
            .to_string();

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "undo"))
            .expect("undo the delete");
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "redo"))
            .expect("redo the delete, whose before chains from the restored phase");
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "undo"))
            .expect("undo the delete again");
        agent_codex_mutate_impl(
            &db,
            writer_phase_mutation(
                &project_id,
                "phase.update",
                "journal-update",
                "journal-phase",
                json!({ "baseVersion": 0, "label": "After" }),
            ),
        )
        .expect("the restored phase must update without a feed discontinuity");
    }

    /// 項目を renderer 経由で削除する（phase を持つ項目の削除が台帳の連続性で拒否されないことの確認用）。
    fn delete_entry_through_the_renderer(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        request: &str,
    ) -> anyhow::Result<Value> {
        let mut context = renderer_agent_context(request, &format!("{request}-event"));
        context.canonical_payload = Some(json!({ "name": "Root", "type": "character" }));
        renderer_codex_delete_impl(
            db,
            AgentCodexDeletePayload {
                project_id: project_id.to_string(),
                session_id: format!("{request}-session"),
                surface: Some("manual".to_string()),
                entry_id: entry_id.to_string(),
                base_version: 1,
            },
            context,
        )
    }

    /// 詳細定義の削除が phase の値を cascade で消した後でも、その phase を持つ項目を削除できること。
    /// 削除の before は phase の live の写しで、台帳に残る前の after と食い違えば
    /// NARRATIVE_CHANGE_FEED_DISCONTINUITY で拒否される。
    #[test]
    fn entry_with_a_phase_deletes_after_its_detail_definition_was_deleted() {
        use crate::codex_writes::agent_codex_mutate_impl;
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "cascade-def-root", "Root", 4);
        grant_agent_codex_authority(&db, &project_id, "cascade-def-root");
        seed_hidden_writer_phase_with_value(
            &db,
            &project_id,
            "cascade-def-root",
            "cascade-def-phase",
        );
        agent_codex_mutate_impl(
            &db,
            writer_phase_mutation(
                &project_id,
                "detail.definition.delete",
                "cascade-def-delete",
                "cascade-def-phase",
                json!({ "definitionId": "cascade-def-phase-definition" }),
            ),
        )
        .expect("delete the detail definition");
        delete_entry_through_the_renderer(
            &db,
            &project_id,
            "cascade-def-root",
            "cascade-def-entry",
        )
        .expect("the entry must delete after its phase lost a value");
    }

    /// シーンの削除が phase の anchor を NULL にした後でも、その phase を持つ項目を削除できること。
    #[test]
    fn entry_with_a_phase_deletes_after_its_anchor_scene_was_deleted() {
        use crate::codex_writes::agent_codex_mutate_impl;
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "cascade-scene-root", "Root", 4);
        grant_agent_codex_authority(&db, &project_id, "cascade-scene-root");
        let scene_id = insert_scene(&db, &project_id);
        agent_codex_mutate_impl(
            &db,
            writer_phase_mutation(
                &project_id,
                "phase.create",
                "cascade-scene-create",
                "cascade-scene-phase",
                json!({
                    "entryId": "cascade-scene-root",
                    "anchorNodeId": scene_id,
                    "label": "Anchored",
                    "detailOverrides": [],
                }),
            ),
        )
        .expect("create the anchored phase");
        crate::domain_writes::tree_node_delete(
            &db,
            crate::domain_writes::TreeNodeDeletePayload {
                project_id: project_id.clone(),
                request_id: uuid::Uuid::new_v4().to_string(),
                session_id: "cascade-scene-session".to_string(),
                event_uid: uuid::Uuid::new_v4().to_string(),
                origin: NarrativeChangeOrigin::Human,
                original_transaction_id: None,
                undo_journal_id: None,
                node_id: scene_id,
                canonical_payload: None,
            },
        )
        .expect("delete the anchor scene");
        delete_entry_through_the_renderer(
            &db,
            &project_id,
            "cascade-scene-root",
            "cascade-scene-entry",
        )
        .expect("the entry must delete after its phase lost its anchor");
    }

    #[test]
    fn renderer_codex_update_invalidates_linked_foreshadows_atomically_in_id_order() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "linked-codex", "Before", 6);
        grant_agent_codex_authority(&db, &project_id, "linked-codex");
        link_foreshadow_fixture(&db, &project_id, "linked-codex", "foreshadow-z");
        link_foreshadow_fixture(&db, &project_id, "linked-codex", "foreshadow-a");
        let payload = AgentCodexUpdatePayload {
            project_id: project_id.clone(),
            session_id: "renderer-update-session".to_string(),
            surface: Some("manual".to_string()),
            entry_id: "linked-codex".to_string(),
            base_version: 1,
            type_slug: None,
            name: Some("After".to_string()),
            summary: None,
            content: None,
            timelapse_doc_step_coverage: None,
            aliases: None,
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            parent_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: None,
            authorship_span_lanes: None,
        };
        let context = renderer_update_context("linked-update-request", "linked-update-event");
        let first = renderer_codex_update_impl(&db, payload.clone(), context.clone())
            .expect("update Codex and linked Foreshadows");
        let transaction_id = first["maintenanceTransactionId"]
            .as_str()
            .expect("maintenance transaction id");
        assert_eq!(
            first["relatedForeshadows"]
                .as_array()
                .expect("related Foreshadow rows")
                .iter()
                .map(|row| row["id"].as_str().expect("Foreshadow id"))
                .collect::<Vec<_>>(),
            vec!["foreshadow-a", "foreshadow-z"]
        );

        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT object_key_json
                   FROM narrative_change_events
                  WHERE project_id = ?1 AND transaction_id = ?2
                  ORDER BY event_ordinal",
            )?;
            let keys = statement
                .query_map(rusqlite::params![project_id, transaction_id], |row| {
                    row.get::<_, String>(0)
                })?
                .map(|row| serde_json::from_str::<Value>(&row?).map_err(Into::into))
                .collect::<anyhow::Result<Vec<_>>>()?;
            assert_eq!(
                keys,
                vec![
                    json!({ "kind": "codex-entry", "entryId": "linked-codex" }),
                    json!({ "kind": "foreshadow", "foreshadowId": "foreshadow-a" }),
                    json!({ "kind": "foreshadow", "foreshadowId": "foreshadow-z" }),
                ]
            );
            let versions = conn
                .prepare(
                    "SELECT id, version, codex_link_dirty_at
                       FROM foreshadows
                      WHERE project_id = ?1 ORDER BY id",
                )?
                .query_map([&project_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(versions.len(), 2);
            assert!(versions
                .iter()
                .all(|(_, version, dirty)| *version == 1 && dirty.is_some()));
            Ok(())
        })
        .expect("inspect linked Foreshadow events");

        let mut retry_payload = payload;
        retry_payload.session_id = "renderer-update-after-restart".to_string();
        let mut retry_context = context;
        retry_context.event_uid = "linked-update-event-after-restart".to_string();
        let retry = renderer_codex_update_impl(&db, retry_payload, retry_context)
            .expect("durable linked invalidation replay");
        assert_eq!(retry, first);
        db.with_conn(|conn| {
            let max_version: i64 = conn.query_row(
                "SELECT MAX(version) FROM foreshadows WHERE project_id = ?1",
                [&project_id],
                |row| row.get(0),
            )?;
            assert_eq!(max_version, 1, "retry must not invalidate twice");
            Ok(())
        })
        .expect("inspect retry state");
    }

    #[test]
    fn linked_foreshadow_feed_failure_rolls_back_codex_and_dirty_markers() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "rollback-codex", "Before", 6);
        grant_agent_codex_authority(&db, &project_id, "rollback-codex");
        link_foreshadow_fixture(&db, &project_id, "rollback-codex", "rollback-foreshadow");
        let baseline_journals = table_count(&db, "undo_journal");
        let baseline_change_events = table_count(&db, "change_events");
        let baseline_transactions = table_count(&db, "narrative_change_transactions");
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_linked_foreshadow_feed
                 BEFORE INSERT ON narrative_change_events
                 WHEN NEW.event_ordinal = 1
                 BEGIN
                   SELECT RAISE(ABORT, 'forced linked Foreshadow Feed failure');
                 END;",
            )?;
            Ok(())
        })
        .expect("install Feed failure trigger");
        let payload = AgentCodexUpdatePayload {
            project_id: project_id.clone(),
            session_id: "rollback-session".to_string(),
            surface: Some("manual".to_string()),
            entry_id: "rollback-codex".to_string(),
            base_version: 1,
            type_slug: None,
            name: Some("After".to_string()),
            summary: None,
            content: None,
            timelapse_doc_step_coverage: None,
            aliases: None,
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            parent_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: None,
            authorship_span_lanes: None,
        };
        let error = renderer_codex_update_impl(
            &db,
            payload,
            renderer_update_context("rollback-update-request", "rollback-update-event"),
        )
        .expect_err("linked Feed append must fail");
        assert!(
            error
                .to_string()
                .contains("forced linked Foreshadow Feed failure"),
            "{error:#}"
        );
        db.with_conn(|conn| {
            let codex: (String, i64) = conn.query_row(
                "SELECT name, version FROM codex_entries WHERE id = 'rollback-codex'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(codex, ("Before".to_string(), 1));
            let foreshadow: (i64, Option<i64>) = conn.query_row(
                "SELECT version, codex_link_dirty_at
                   FROM foreshadows WHERE id = 'rollback-foreshadow'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(foreshadow, (0, None));
            Ok(())
        })
        .expect("inspect rolled back domain state");
        assert_eq!(table_count(&db, "undo_journal"), baseline_journals);
        assert_eq!(table_count(&db, "change_events"), baseline_change_events);
        assert_eq!(
            table_count(&db, "narrative_change_transactions"),
            baseline_transactions
        );
    }

    #[test]
    fn codex_create_feed_failure_rolls_back_domain_journal_and_canonical_event() {
        let db = test_db();
        let project_id = insert_project(&db);
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER force_agent_feed_failure
                 BEFORE INSERT ON narrative_change_transactions
                 BEGIN
                   SELECT RAISE(ABORT, 'forced agent Change Feed failure');
                 END;",
            )?;
            Ok(())
        })
        .unwrap();

        let error = agent_codex_create_impl(
            &db,
            tracked_codex_create_payload(&project_id, "codex-feed-rollback", "Must roll back", 8),
        )
        .expect_err("Feed append failure must abort the full tracked write");
        assert!(error
            .to_string()
            .contains("forced agent Change Feed failure"));
        assert_eq!(table_count(&db, "codex_entries"), 0);
        assert_eq!(table_count(&db, "authorship_spans"), 0);
        assert_eq!(table_count(&db, "undo_journal"), 0);
        assert_eq!(table_count(&db, "change_events"), 0);
        assert_eq!(table_count(&db, "narrative_change_transactions"), 0);
        assert_eq!(table_count(&db, "narrative_change_events"), 0);
    }

    fn tracked_codex_create_payload(
        project_id: &str,
        entry_id: &str,
        name: &str,
        span_to: i64,
    ) -> AgentCodexCreatePayload {
        AgentCodexCreatePayload {
            request_id: Some(format!("create:{entry_id}")),
            entry_id: Some(entry_id.to_string()),
            project_id: project_id.to_string(),
            session_id: "sess".to_string(),
            surface: None,
            type_slug: "character".to_string(),
            name: name.to_string(),
            summary: Some(format!("{name} summary")),
            content: Some(format!(r#"{{"name":"{name}"}}"#)),
            aliases: Some(format!(r#"["{name}"]"#)),
            excluded_aliases: Some(format!(r#"["not-{name}"]"#)),
            readings: Some(format!(r#"["{name}-reading"]"#)),
            tags_cache: Some(format!(r#"[{{"name":"{name}-tag"}}]"#)),
            parent_id: None,
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: vec![AuthorshipSpanInput {
                from_pos: 0,
                to_pos: span_to,
                source: "ai".to_string(),
                model: Some(grimodex_core::writes::LANE_CONTENT_MODEL.to_string()),
                timestamp: None,
                chat_msg_id: None,
                trace_id: None,
            }],
        }
    }

    #[test]
    fn invalid_codex_authorship_spans_roll_back_create_and_update() {
        let db = test_db();
        let project = insert_project(&db);
        let entry_id = "codex-span-validation";
        let create = tracked_codex_create_payload(&project, entry_id, "before", 0);
        for (from, to) in [(-1, 1), (0, -1), (5, 2)] {
            let mut rejected = create.clone();
            let mut span = rejected.authorship_spans[0].clone();
            span.from_pos = from;
            span.to_pos = to;
            rejected.authorship_spans.push(span);
            let error = agent_codex_create_impl(&db, rejected)
                .expect_err("invalid span must roll back the whole creation");
            assert!(
                error.to_string().contains("codex authorship span"),
                "{error}"
            );
            assert_eq!(table_count(&db, "codex_entries"), 0);
            assert_eq!(table_count(&db, "authorship_spans"), 0);
            assert!(codex_journal_tokens(&db, entry_id).is_empty());
        }
        agent_codex_create_impl(&db, create).expect("zero-width span must be accepted");
        let before = codex_root_and_spans(&db, entry_id);
        let journal = codex_journal_tokens(&db, entry_id);
        let stored_range = || {
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT from_pos, to_pos FROM authorship_spans WHERE codex_entry_id = ?1",
                    [entry_id],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
                )?)
            })
            .expect("stored authorship range")
        };
        assert_eq!(stored_range(), (0, 0));
        let update = tracked_codex_update_payload(&project, entry_id, 1, "after", 1);
        for (from, to) in [(-1, 1), (0, -1), (5, 2)] {
            let mut rejected = update.clone();
            let spans = rejected.authorship_spans.as_mut().expect("spans");
            let mut span = spans[0].clone();
            span.from_pos = from;
            span.to_pos = to;
            spans.push(span);
            let error = agent_codex_update_impl(&db, rejected)
                .expect_err("invalid span must roll back the whole update");
            assert!(
                error.to_string().contains("codex authorship span"),
                "{error}"
            );
            assert_eq!(codex_root_and_spans(&db, entry_id), before);
            assert_eq!(stored_range(), (0, 0));
            assert_eq!(codex_journal_tokens(&db, entry_id), journal);
        }
        let result = agent_codex_update_impl(&db, update).expect("ordered span is accepted");
        assert_eq!(result["version"], 2);
        // 画面の履歴はこの版を使う。更新の後に行の版が進んでいないこと。
        assert_eq!(
            result["version"],
            codex_root_and_spans(&db, entry_id)["version"]
        );
        assert_eq!(codex_root_and_spans(&db, entry_id)["name"], "after");
        assert_eq!(stored_range(), (1, 1));
    }

    #[test]
    fn codex_authorship_span_preserves_main_owned_timestamp() {
        let db = test_db();
        let project_id = insert_project(&db);
        let timestamp = "2026-08-15T06:00:00.000Z";
        let mut payload =
            tracked_codex_create_payload(&project_id, "codex-main-timestamp", "Main timestamp", 8);
        payload.authorship_spans[0].timestamp = Some(timestamp.to_string());

        agent_codex_create_impl(&db, payload).expect("create timestamped codex");
        db.with_conn(|conn| {
            let stored: String = conn.query_row(
                "SELECT timestamp FROM authorship_spans
                  WHERE codex_entry_id = 'codex-main-timestamp'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(stored, timestamp);
            Ok(())
        })
        .expect("read main-owned authorship timestamp");
    }

    fn tracked_codex_create(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        name: &str,
        span_to: i64,
    ) -> Value {
        agent_codex_create_impl(
            db,
            tracked_codex_create_payload(project_id, entry_id, name, span_to),
        )
        .expect("tracked codex create")
    }

    fn grant_agent_codex_authority(db: &Database, project_id: &str, entry_id: &str) {
        let paths = all_authority_paths("codex_entry")
            .iter()
            .map(|path| (*path).to_string())
            .collect::<Vec<_>>();
        let updated_at = chrono::Utc::now().to_rfc3339();
        db.with_conn(|conn| {
            record_agent_field_authority_for_entity(
                conn,
                project_id,
                "codex-entry",
                entry_id,
                &paths,
                &updated_at,
            )
        })
        .expect("grant Agent Codex field authority");
    }

    #[test]
    fn codex_undo_and_redo_feed_transactions_keep_forward_lineage() {
        let db = test_db();
        let project_id = insert_project(&db);
        let created = tracked_codex_create(&db, &project_id, "codex-feed-lineage", "Lineage", 7);
        let journal_id = created["undoJournalId"]
            .as_str()
            .expect("create journal")
            .to_string();

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("undo tracked create");
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo"))
            .expect("redo tracked create");

        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT id, cause_kind, origin, original_transaction_id, undo_journal_id
                   FROM narrative_change_transactions
                  WHERE project_id = ?1
                  ORDER BY source_change_event_sequence",
            )?;
            let rows = statement
                .query_map(rusqlite::params![project_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(rows.len(), 3);
            let forward_id = &rows[0].0;
            assert_eq!(
                (&rows[0].1, &rows[0].2),
                (&"forward".to_string(), &"ai-apply".to_string())
            );
            assert_eq!(
                (&rows[1].1, &rows[1].2),
                (&"undo".to_string(), &"undo".to_string())
            );
            assert_eq!(
                (&rows[2].1, &rows[2].2),
                (&"redo".to_string(), &"redo".to_string())
            );
            assert_eq!(rows[1].3.as_deref(), Some(forward_id.as_str()));
            assert_eq!(rows[2].3.as_deref(), Some(forward_id.as_str()));
            assert!(rows
                .iter()
                .all(|row| row.4.as_deref() == Some(journal_id.as_str())));

            let mutations = conn
                .prepare(
                    "SELECT mutation_kind, before_version, after_version
                       FROM narrative_change_events
                      WHERE project_id = ?1
                      ORDER BY canonical_sequence",
                )?
                .query_map(rusqlite::params![project_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(
                mutations,
                vec![
                    ("create".to_string(), None, Some(1)),
                    ("delete".to_string(), Some(1), None),
                    ("restore".to_string(), None, Some(2)),
                ]
            );
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn undo_feed_failure_rolls_back_the_domain_replay_and_all_history() {
        let db = test_db();
        let project_id = insert_project(&db);
        let entry_id = "codex-undo-feed-rollback";
        let created = tracked_codex_create(&db, &project_id, entry_id, "Rollback", 8);
        let journal_id = created["undoJournalId"]
            .as_str()
            .expect("create journal")
            .to_string();
        let baseline = (
            table_count(&db, "codex_entries"),
            table_count(&db, "change_events"),
            table_count(&db, "narrative_change_transactions"),
            table_count(&db, "narrative_change_events"),
        );
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER force_agent_undo_feed_failure
                 BEFORE INSERT ON narrative_change_events
                 BEGIN
                   SELECT RAISE(ABORT, 'forced agent Undo Feed failure');
                 END;",
            )?;
            Ok(())
        })
        .expect("install failure trigger");

        let error = agent_undo_journal_impl(
            &db,
            AgentUndoJournalPayload {
                request_id: "undo-feed-rollback".to_string(),
                project_id: project_id.clone(),
                session_id: "undo-session".to_string(),
                journal_id,
                direction: "undo".to_string(),
                authority_route: "history-replay".to_string(),
                origin: "undo".to_string(),
                caller: "undo-redo-command".to_string(),
                controls: history_replay_controls(),
            },
        )
        .expect_err("Feed failure must abort the Undo domain replay");
        assert!(
            error.to_string().contains("forced agent Undo Feed failure"),
            "{error:#}"
        );
        assert_eq!(
            (
                table_count(&db, "codex_entries"),
                table_count(&db, "change_events"),
                table_count(&db, "narrative_change_transactions"),
                table_count(&db, "narrative_change_events"),
            ),
            baseline
        );
        db.with_conn(|conn| {
            let version: i64 = conn.query_row(
                "SELECT version FROM codex_entries WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![entry_id, project_id],
                |row| row.get(0),
            )?;
            assert_eq!(version, 1);
            let receipt_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM idempotency_requests
                  WHERE domain = 'agent_apply_undo_journal'
                    AND request_id = 'undo-feed-rollback'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(receipt_count, 0);
            Ok(())
        })
        .expect("inspect rolled back Undo replay");
    }

    #[test]
    fn pre_feed_journal_reuses_its_existing_canonical_event_as_the_root() {
        let db = test_db();
        let project_id = insert_project(&db);
        let created =
            tracked_codex_create(&db, &project_id, "codex-pre-feed-journal", "Pre Feed", 8);
        let journal_id = created["undoJournalId"]
            .as_str()
            .expect("create journal")
            .to_string();
        let forward_event_uid = created["changeEventUid"]
            .as_str()
            .expect("forward canonical event")
            .to_string();
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_change_transactions
                  WHERE project_id = ?1 AND source_change_event_uid = ?2",
                rusqlite::params![project_id, forward_event_uid],
            )?;
            Ok(())
        })
        .expect("simulate a canonical pre-Feed journal");
        let canonical_before = table_count(&db, "change_events");

        agent_undo_journal_impl(
            &db,
            AgentUndoJournalPayload {
                request_id: "pre-feed-journal-undo".to_string(),
                project_id: project_id.clone(),
                session_id: "history-session".to_string(),
                journal_id: journal_id.clone(),
                direction: "undo".to_string(),
                authority_route: "history-replay".to_string(),
                origin: "undo".to_string(),
                caller: "undo-redo-command".to_string(),
                controls: history_replay_controls(),
            },
        )
        .expect("modernize and undo pre-Feed journal");

        db.with_conn(|conn| {
            let rows = conn
                .prepare(
                    "SELECT source_change_event_uid, cause_kind, origin,
                            original_transaction_id, undo_journal_id
                       FROM narrative_change_transactions
                      WHERE project_id = ?1
                      ORDER BY source_change_event_sequence",
                )?
                .query_map(rusqlite::params![project_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(rows.len(), 2);
            assert_eq!(rows[0].0, forward_event_uid);
            assert_eq!(
                (rows[0].1.as_str(), rows[0].2.as_str()),
                ("forward", "ai-apply")
            );
            assert_eq!((rows[1].1.as_str(), rows[1].2.as_str()), ("undo", "undo"));
            let root_id: String = conn.query_row(
                "SELECT id FROM narrative_change_transactions
                  WHERE project_id = ?1 AND source_change_event_uid = ?2",
                rusqlite::params![project_id, rows[0].0],
                |row| row.get(0),
            )?;
            assert_eq!(rows[1].3.as_deref(), Some(root_id.as_str()));
            assert!(rows
                .iter()
                .all(|row| row.4.as_deref() == Some(journal_id.as_str())));
            Ok(())
        })
        .expect("inspect canonical-root modernization");
        assert_eq!(table_count(&db, "change_events"), canonical_before + 1);
    }

    fn tracked_codex_update_payload(
        project_id: &str,
        entry_id: &str,
        base_version: i64,
        name: &str,
        span_to: i64,
    ) -> AgentCodexUpdatePayload {
        AgentCodexUpdatePayload {
            project_id: project_id.to_string(),
            session_id: "sess".to_string(),
            surface: None,
            entry_id: entry_id.to_string(),
            base_version,
            type_slug: Some("location".to_string()),
            name: Some(name.to_string()),
            summary: Some(format!("{name} summary")),
            content: Some(format!(r#"{{"name":"{name}"}}"#)),
            timelapse_doc_step_coverage: None,
            aliases: Some(format!(r#"["{name}"]"#)),
            excluded_aliases: Some(format!(r#"["not-{name}"]"#)),
            readings: Some(format!(r#"["{name}-reading"]"#)),
            tags_cache: Some(format!(r#"[{{"name":"{name}-tag"}}]"#)),
            parent_id: None,
            context_mode: Some("always".to_string()),
            icon: Some(format!("icon:{name}")),
            children_budget: Some("generous".to_string()),
            notes: Some(format!("notes:{name}")),
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: Some(vec![AuthorshipSpanInput {
                from_pos: 1,
                to_pos: span_to,
                source: "human".to_string(),
                model: Some(grimodex_core::writes::LANE_CONTENT_MODEL.to_string()),
                timestamp: None,
                chat_msg_id: None,
                trace_id: None,
            }]),
            authorship_span_lanes: None,
        }
    }

    fn tracked_codex_update(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        base_version: i64,
        name: &str,
        span_to: i64,
    ) -> Value {
        agent_codex_update_impl(
            db,
            tracked_codex_update_payload(project_id, entry_id, base_version, name, span_to),
        )
        .expect("tracked codex update")
    }

    fn codex_root_and_spans(db: &Database, entry_id: &str) -> Value {
        let mut snapshot = db
            .with_conn(|conn| collect_codex_entry_snapshot(conn, entry_id))
            .expect("codex snapshot");
        snapshot["authorshipSpans"] = codex_spans(db, entry_id);
        snapshot
    }

    fn codex_spans(db: &Database, entry_id: &str) -> Value {
        db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT phase_id, detail_value_id, from_pos, to_pos, source, model, chat_msg_id, trace_id
                   FROM authorship_spans
                  WHERE codex_entry_id = ?1 OR detail_value_id IN
                        (SELECT id FROM codex_detail_values WHERE entry_id = ?1)
                  ORDER BY phase_id, detail_value_id, from_pos, to_pos, source, model, chat_msg_id, trace_id",
            )?;
            let rows = stmt.query_map([entry_id], |row| {
                Ok(json!({
                    "phase": row.get::<_, Option<String>>(0)?,
                    "detail": row.get::<_, Option<String>>(1)?,
                    "from": row.get::<_, i64>(2)?,
                    "to": row.get::<_, i64>(3)?,
                    "source": row.get::<_, String>(4)?,
                    "model": row.get::<_, Option<String>>(5)?,
                    "chat": row.get::<_, Option<String>>(6)?,
                    "trace": row.get::<_, Option<String>>(7)?,
                }))
            })?;
            Ok(json!(rows.collect::<rusqlite::Result<Vec<_>>>()?))
        })
        .expect("read Codex authorship table")
    }

    fn codex_span_test_doc(text: &str, marks: Value) -> String {
        json!({"type": "doc", "content": [
            {"type": "paragraph", "content": [{"type": "text", "text": text, "marks": marks}]},
            {"type": "paragraph", "content": [{"type": "text", "text": "終", "marks": marks}]}
        ]})
        .to_string()
    }

    #[test]
    fn codex_span_journal_ai_tool_update_round_trip() {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "span-tool";
        tracked_codex_create(&db, &project, entry, "before", 6);
        grant_agent_codex_authority(&db, &project, entry);
        let before = codex_spans(&db, entry);
        assert_eq!(before.as_array().unwrap().len(), 1);

        let mut payload = tracked_codex_update_payload(&project, entry, 1, "after", 4);
        payload.content = Some(codex_span_test_doc(
            "𠮷語",
            json!([{"type":"authorship","attrs":{"source":"ai","model":"tool-model",
                "chatMsgId":"tool-chat","traceId":"tool-trace"}}]),
        ));
        payload.authorship_span_lanes = Some(vec![Some("content".to_string())]);
        let span = &mut payload.authorship_spans.as_mut().unwrap()[0];
        span.from_pos = 0;
        span.source = "ai".to_string();
        span.chat_msg_id = Some("tool-chat".to_string());
        span.trace_id = Some("tool-trace".to_string());
        let written = renderer_codex_update_impl(
            &db,
            payload,
            renderer_agent_context("span-tool-update", "span-tool-event"),
        )
        .expect("AI tool Native update");
        let journal = written["undoJournalId"].as_str().unwrap();
        let after = codex_spans(&db, entry);
        assert_eq!(
            after,
            json!([{"phase":null,"detail":null,"from":0,"to":4,"source":"ai",
                "model":"__lane_content__","chat":"tool-chat","trace":"tool-trace"}])
        );
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        assert_eq!(codex_spans(&db, entry), before);
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo")).unwrap();
        assert_eq!(codex_spans(&db, entry), after);
    }

    #[test]
    fn codex_span_journal_create_redo_direct() {
        assert_codex_create_redo_spans(false);
    }

    #[test]
    fn codex_span_journal_create_redo_renderer() {
        assert_codex_create_redo_spans(true);
    }

    #[test]
    fn codex_span_journal_legacy_create_redo_uses_unknown() {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "span-legacy-create";
        let mut payload = tracked_codex_create_payload(&project, entry, "create", 4);
        payload.summary = None;
        payload.content = Some(codex_span_test_doc("𠮷語", json!([])));
        let created = agent_codex_create_impl(&db, payload).unwrap();
        let journal = created["undoJournalId"].as_str().unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE undo_journal SET after_json = json_remove(after_json, '$.authorshipSpans')
                  WHERE id = ?1",
                [journal],
            )?;
            Ok(())
        })
        .unwrap();
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo")).unwrap();
        assert_eq!(
            codex_spans(&db, entry),
            json!([{"phase":null,"detail":null,"from":0,"to":4,"source":"unknown",
                "model":"__lane_content__","chat":null,"trace":null}])
        );
    }

    fn assert_codex_create_redo_spans(renderer: bool) {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "span-create";
        let mut payload = tracked_codex_create_payload(&project, entry, "create", 4);
        payload.authorship_spans[0].model = Some("actual-model".to_string());
        payload.authorship_spans[0].chat_msg_id = Some("create-chat".to_string());
        payload.authorship_spans[0].trace_id = Some("create-trace".to_string());
        let created = if renderer {
            let mut context = renderer_agent_context("span-create-renderer", "span-create-event");
            context.notes = Some("renderer notes".to_string());
            renderer_codex_create_impl(&db, payload, context)
        } else {
            agent_codex_create_impl(&db, payload)
        }
        .expect("create");
        let journal = created["undoJournalId"].as_str().unwrap();
        let before = codex_spans(&db, entry);
        assert_eq!(
            before,
            json!([{"phase":null,"detail":null,"from":0,"to":4,"source":"ai",
                "model":"actual-model","chat":"create-chat","trace":"create-trace"}])
        );
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        assert_eq!(codex_spans(&db, entry), json!([]));
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo")).unwrap();
        assert_eq!(codex_spans(&db, entry), before, "{entry}");
    }

    #[test]
    fn codex_span_journal_preserves_phase_and_detail_owners() {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "span-with-owners";
        tracked_codex_create(&db, &project, entry, "before", 6);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
                 VALUES ('span-def', ?1, 'character', 'Fact')",
                [&project],
            )?;
            conn.execute_batch(
                "INSERT INTO codex_entry_phases (id, entry_id, label)
                 VALUES ('span-phase', 'span-with-owners', 'Later');
                 INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                 VALUES ('span-detail', 'span-with-owners', 'span-def', 'value');
                 INSERT INTO authorship_spans
                   (id, codex_entry_id, phase_id, from_pos, to_pos, source, model)
                 VALUES ('phase-span', 'span-with-owners', 'span-phase', 0, 2, 'ai', '__lane_content__');
                 INSERT INTO authorship_spans (id, detail_value_id, from_pos, to_pos, source)
                 VALUES ('detail-span', 'span-detail', 0, 5, 'human');",
            )?;
            Ok(())
        })
        .unwrap();
        let before = codex_spans(&db, entry);
        assert_eq!(before.as_array().unwrap().len(), 3);

        let mut payload = tracked_codex_update_payload(&project, entry, 1, "title only", 0);
        payload.summary = None;
        payload.content = None;
        payload.authorship_spans = None;
        let updated = agent_codex_update_impl(&db, payload).unwrap();
        let journal = updated["undoJournalId"].as_str().unwrap();
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        assert_eq!(
            codex_spans(&db, entry),
            before,
            "undo must keep Phase ownership"
        );
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo")).unwrap();
        assert_eq!(codex_spans(&db, entry), before);

        let updated = tracked_codex_update(&db, &project, entry, 4, "both fields", 12);
        let after = codex_spans(&db, entry);
        assert_eq!(
            after.as_array().unwrap()[1..],
            before.as_array().unwrap()[1..]
        );
        let journal = updated["undoJournalId"].as_str().unwrap();
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        assert_eq!(codex_spans(&db, entry), before);
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo")).unwrap();
        assert_eq!(codex_spans(&db, entry), after);
    }

    #[test]
    fn codex_span_journal_legacy_missing_key_keeps_unchanged_text_spans() {
        assert_legacy_codex_spans(false);
    }

    #[test]
    fn codex_span_journal_legacy_missing_key_marks_changed_document_unknown() {
        assert_legacy_codex_spans(true);
    }

    fn assert_legacy_codex_spans(change_marks: bool) {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "span-legacy";
        let mut create = tracked_codex_create_payload(&project, entry, "before", 4);
        create.summary = Some("𠮷概".to_string());
        create.content = Some(codex_span_test_doc("𠮷語", json!([])));
        create.authorship_spans[0].source = "human".to_string();
        create.authorship_spans[0].model = Some("actual-model".to_string());
        agent_codex_create_impl(&db, create).unwrap();

        let mut update = tracked_codex_update_payload(&project, entry, 1, "after", 4);
        update.summary = None;
        update.content =
            change_marks.then(|| codex_span_test_doc("𠮷語", json!([{"type":"bold"}])));
        update.authorship_spans = None;
        let updated = agent_codex_update_impl(&db, update).unwrap();
        let journal = updated["undoJournalId"].as_str().unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE undo_journal SET before_json = json_remove(before_json, '$.authorshipSpans'),
                                         after_json = json_remove(after_json, '$.authorshipSpans')
                  WHERE id = ?1",
                [journal],
            )?;
            Ok(())
        })
        .unwrap();

        let unchanged = codex_spans(&db, entry);
        let unknown = json!([
            {"phase":null,"detail":null,"from":0,"to":3,"source":"unknown",
                "model":"__lane_summary__","chat":null,"trace":null},
            {"phase":null,"detail":null,"from":0,"to":4,"source":"unknown",
                "model":"__lane_content__","chat":null,"trace":null}
        ]);
        let expected = if change_marks { &unknown } else { &unchanged };
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        assert_eq!(codex_spans(&db, entry), *expected, "legacy undo");
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo")).unwrap();
        assert_eq!(codex_spans(&db, entry), *expected, "legacy redo");

        if change_marks {
            let mut update = tracked_codex_update_payload(&project, entry, 4, "partial", 4);
            update.summary = None;
            update.content = Some(codex_span_test_doc("𠮷別", json!([])));
            let span = &mut update.authorship_spans.as_mut().unwrap()[0];
            span.from_pos = 0;
            span.source = "ai".to_string();
            agent_codex_update_impl(&db, update).unwrap();
            let replaced = codex_spans(&db, entry);
            assert_eq!(replaced.as_array().unwrap().len(), 2);
            assert_eq!(replaced[0], unknown[0]);
            assert_eq!(replaced[1]["source"], "ai");
            assert_eq!(replaced[1]["model"], "__lane_content__");
        }
    }

    #[test]
    fn codex_span_journal_legacy_non_json_content_is_marked_unknown() {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "span-legacy-plain";
        tracked_codex_create(&db, &project, entry, "before", 4);
        let updated = tracked_codex_update(&db, &project, entry, 1, "after", 4);
        let journal = updated["undoJournalId"].as_str().unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE undo_journal
                    SET before_json = json_set(
                          json_remove(before_json, '$.authorshipSpans'),
                          '$.summary', '', '$.content', '素の𠮷本文')
                  WHERE id = ?1",
                [journal],
            )?;
            Ok(())
        })
        .unwrap();

        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        assert_eq!(
            codex_spans(&db, entry),
            json!([{"phase":null,"detail":null,"from":0,"to":6,"source":"unknown",
                "model":"__lane_content__","chat":null,"trace":null}])
        );
    }

    /// 以前の版が書いた写しは、Phase の範囲を持ち主の区別なしに含む。
    /// そのまま戻すと Phase の `human` の行が項目の本体に複製される。
    #[test]
    fn codex_span_journal_unscoped_array_with_phase_is_not_trusted() {
        for text_changed in [false, true] {
            let db = test_db();
            let project = insert_project(&db);
            let entry = "span-unscoped";
            tracked_codex_create(&db, &project, entry, "before", 4);
            db.with_conn(|conn| {
                conn.execute_batch(
                    "INSERT INTO codex_entry_phases (id, entry_id, label)
                     VALUES ('unscoped-phase', 'span-unscoped', 'Later');
                     INSERT INTO authorship_spans
                       (id, codex_entry_id, phase_id, from_pos, to_pos, source)
                     VALUES ('unscoped-span', 'span-unscoped', 'unscoped-phase', 0, 2, 'human');",
                )?;
                Ok(())
            })
            .unwrap();
            let mut update = tracked_codex_update_payload(&project, entry, 1, "after", 4);
            if !text_changed {
                update.summary = None;
                update.content = None;
                update.authorship_spans = None;
            }
            let updated = agent_codex_update_impl(&db, update).unwrap();
            let journal = updated["undoJournalId"].as_str().unwrap();
            db.with_conn(|conn| {
                let before: String = conn.query_row(
                    "SELECT before_json FROM undo_journal WHERE id = ?1",
                    [journal],
                    |row| row.get(0),
                )?;
                let mut before: Value = serde_json::from_str(&before)?;
                let spans = before["authorshipSpans"].as_array_mut().unwrap();
                // 以前の版の行には持ち主の印が無い。
                for span in spans.iter_mut() {
                    span.as_object_mut().unwrap().remove("scope");
                }
                spans.push(json!({"fromPos": 0, "toPos": 2, "source": "human",
                    "model": null, "chatMsgId": null, "traceId": null}));
                conn.execute(
                    "UPDATE undo_journal SET before_json = ?2 WHERE id = ?1",
                    [journal, &before.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
            let current = codex_spans(&db, entry);

            agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
            let restored = codex_spans(&db, entry);
            let rows = restored.as_array().unwrap();
            assert!(
                rows.iter()
                    .filter(|row| row["phase"].is_null())
                    .all(|row| row["source"] != "human"),
                "text_changed={text_changed}: {restored}"
            );
            assert_eq!(
                rows.iter().filter(|row| !row["phase"].is_null()).count(),
                1,
                "text_changed={text_changed}: {restored}"
            );
            if text_changed {
                assert!(rows
                    .iter()
                    .filter(|row| row["phase"].is_null())
                    .all(|row| row["source"] == "unknown"));
            } else {
                assert_eq!(restored, current);
            }
        }
    }

    #[test]
    fn codex_span_journal_empty_clears_and_malformed_rolls_back() {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "span-explicit";
        tracked_codex_create(&db, &project, entry, "before", 6);
        let updated = tracked_codex_update(&db, &project, entry, 1, "after", 12);
        let journal = updated["undoJournalId"].as_str().unwrap();
        let after = codex_root_and_spans(&db, entry);
        let tokens = codex_journal_tokens(&db, entry);

        let set_spans = |spans: &str| {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE undo_journal SET before_json = json_set(before_json, '$.authorshipSpans', json(?2))
                      WHERE id = ?1",
                    [journal, spans],
                )?;
                Ok(())
            })
            .unwrap();
        };
        for invalid in ["null", "{}", "true", "[{}]"] {
            set_spans(invalid);
            let err = agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo"))
                .expect_err("malformed spans must fail replay");
            assert!(
                err.to_string().contains("parse authorship spans"),
                "{err:#}"
            );
            assert_eq!(codex_root_and_spans(&db, entry), after);
            assert_eq!(codex_journal_tokens(&db, entry), tokens);
        }
        set_spans("[]");
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        assert_eq!(codex_spans(&db, entry), json!([]));
        assert_eq!(codex_root_and_spans(&db, entry)["name"], "before");
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo")).unwrap();
        assert_eq!(codex_spans(&db, entry), after["authorshipSpans"]);
    }

    fn codex_journal_tokens(db: &Database, entry_id: &str) -> Vec<(String, i64, i64)> {
        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT op_kind, base_version, result_version
                   FROM undo_journal
                  WHERE entity_kind = 'codex_entry' AND entity_id = ?1
                  ORDER BY CASE op_kind
                    WHEN 'create' THEN 0 WHEN 'update' THEN 1 ELSE 2 END",
            )?;
            let rows = statement.query_map(rusqlite::params![entry_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .expect("codex journal tokens")
    }

    fn codex_history_detail(db: &Database, project: &str, entry: &str) {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
                 VALUES ('guard-def', ?1, 'character', 'Field')",
                [project],
            )?;
            conn.execute(
                "INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                 VALUES ('guard-value', ?1, 'guard-def', 'Added')",
                [entry],
            )?;
            Ok(())
        })
        .unwrap();
    }

    fn assert_codex_history_added(result: anyhow::Result<Value>) {
        let error = result.expect_err("history must preserve added content");
        assert!(
            error
                .to_string()
                .starts_with("CODEX_HISTORY_CONTENT_ADDED:"),
            "{error}"
        );
    }

    fn codex_history_renderer_context(
        db: &Database,
        origin: NarrativeChangeOrigin,
        receipt: Option<&Value>,
    ) -> RendererCanonicalWriteContext {
        let (route, caller) = if receipt.is_some() {
            ("history-replay", "history-controller")
        } else {
            ("human-direct", "human-ui")
        };
        let journal_id = receipt.map(|receipt| receipt["undoJournalId"].as_str().unwrap());
        let transaction_id = receipt.map(|receipt| {
            if let Some(id) = receipt["maintenanceTransactionId"].as_str() {
                return id.to_string();
            }
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT id FROM narrative_change_transactions WHERE undo_journal_id = ?1
                      AND cause_kind = 'forward'",
                    [journal_id.unwrap()],
                    |row| row.get(0),
                )?)
            })
            .unwrap()
        });
        RendererCanonicalWriteContext {
            origin,
            authority_route: route.to_string(),
            caller: caller.to_string(),
            controls: renderer_authority_fields(route, caller).2,
            provenance: None,
            original_transaction_id: transaction_id,
            undo_journal_id: journal_id.map(str::to_string),
            ..renderer_agent_context(
                &uuid::Uuid::new_v4().to_string(),
                &uuid::Uuid::new_v4().to_string(),
            )
        }
    }

    fn codex_history_renderer_create(
        db: &Database,
        project: &str,
        entry: &str,
        origin: NarrativeChangeOrigin,
        receipt: Option<&Value>,
    ) -> anyhow::Result<Value> {
        let mut payload = tracked_codex_create_payload(project, entry, "A", 0);
        let mut context = codex_history_renderer_context(db, origin, receipt);
        payload.request_id = Some(context.request_id.clone());
        payload.surface = Some("manual".to_string());
        payload.authorship_spans.clear();
        context.canonical_payload =
            Some(json!({ "type": "character", "name": "A", "parentId": null }));
        renderer_codex_create_impl(db, payload, context)
    }

    fn codex_history_renderer_delete(
        db: &Database,
        project: &str,
        entry: &str,
        version: i64,
        origin: NarrativeChangeOrigin,
        receipt: Option<&Value>,
    ) -> anyhow::Result<Value> {
        let context = codex_history_renderer_context(db, origin, receipt);
        renderer_codex_delete_impl(
            db,
            AgentCodexDeletePayload {
                project_id: project.to_string(),
                session_id: "sess".to_string(),
                surface: Some("manual".to_string()),
                entry_id: entry.to_string(),
                base_version: version,
            },
            context,
        )
    }

    #[test]
    fn codex_history_create_undo_refuses_added_detail_in_both_routes() {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "guard-entry";
        let created = tracked_codex_create(&db, &project, entry, "A", 1);
        let journal = created["undoJournalId"].as_str().unwrap();
        codex_history_detail(&db, &project, entry);
        let before = codex_journal_tokens(&db, entry);
        assert_eq!(codex_root_and_spans(&db, entry)["version"], 1);
        let stale = codex_history_renderer_delete(
            &db,
            &project,
            entry,
            2,
            NarrativeChangeOrigin::Undo,
            Some(&created),
        )
        .unwrap_err();
        assert!(stale.to_string().contains("version conflict"), "{stale}");
        let undo = undo_payload(&project, journal, "undo");
        assert_codex_history_added(agent_undo_journal_impl(&db, undo.clone()));
        assert_codex_history_added(codex_history_renderer_delete(
            &db,
            &project,
            entry,
            1,
            NarrativeChangeOrigin::Undo,
            Some(&created),
        ));
        assert_eq!(codex_root_and_spans(&db, entry)["version"], 1);
        assert_eq!(codex_journal_tokens(&db, entry), before);
        db.with_conn(|conn| {
            let value: String = conn.query_row(
                "SELECT value FROM codex_detail_values WHERE id = 'guard-value'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(value, "Added");
            conn.execute(
                "DELETE FROM codex_detail_values WHERE id = 'guard-value'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        agent_undo_journal_impl(&db, undo).expect("undo after removing the addition");
    }

    /// The replay of a creation Undo reports no child entries, so it must never
    /// detach one. The child keeps accepting writes after the refusal.
    #[test]
    fn codex_history_refused_create_undo_leaves_the_child_writable() {
        let db = test_db();
        let project = insert_project(&db);
        let created = tracked_codex_create(&db, &project, "guard-parent", "A", 1);
        let journal = created["undoJournalId"].as_str().unwrap();
        let mut child = tracked_codex_create_payload(&project, "guard-child", "B", 1);
        child.parent_id = Some("guard-parent".to_string());
        agent_codex_create_impl(&db, child).expect("child create");
        assert_codex_history_added(agent_undo_journal_impl(
            &db,
            undo_payload(&project, journal, "undo"),
        ));
        assert_eq!(
            codex_root_and_spans(&db, "guard-child")["parentId"],
            "guard-parent"
        );
        tracked_codex_update(&db, &project, "guard-child", 1, "C", 2);
        codex_history_renderer_delete(
            &db,
            &project,
            "guard-child",
            2,
            NarrativeChangeOrigin::Human,
            None,
        )
        .expect("child delete");
    }

    #[test]
    fn codex_history_create_undo_allows_initial_tags_and_derived_chat_mentions() {
        let db = test_db();
        let project = insert_project(&db);
        let created = agent_codex_create_with_tags_impl(
            &db,
            tracked_codex_create_payload(&project, "guard-entry", "A", 1),
            Some(&["Initial".to_string()]),
        )
        .unwrap();
        let journal = created["undoJournalId"].as_str().unwrap();
        db.with_conn(|conn| {
            assert!(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM codex_entry_tags WHERE entry_id = 'guard-entry')",
                [],
                |row| row.get::<_, bool>(0),
            )?);
            conn.execute(
                "INSERT INTO chat_sessions (id, project_id) VALUES ('guard-session', ?1)",
                [&project],
            )?;
            conn.execute(
                "INSERT INTO chat_session_pinned_codex (id, session_id, codex_entry_id, pin_source)
                 VALUES ('guard-pin', 'guard-session', 'guard-entry', 'chat_mention')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        for direction in ["undo", "redo", "undo"] {
            agent_undo_journal_impl(&db, undo_payload(&project, journal, direction)).unwrap();
        }
        assert_eq!(j1_entry_type(&db, "guard-entry"), None);
    }

    #[test]
    fn codex_history_create_undo_refuses_attached_content() {
        for (insert, present, revert) in [
            (
                "INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                 VALUES ('added', ?1, 'guard-def', 'Extra')",
                "SELECT EXISTS(SELECT 1 FROM codex_detail_values WHERE entry_id = ?1 AND value = 'Extra')",
                "UPDATE codex_detail_values SET value = '' WHERE id = 'added'",
            ),
            (
                "INSERT INTO codex_entry_phases (id, entry_id, label) VALUES ('added', ?1, 'Phase')",
                "SELECT EXISTS(SELECT 1 FROM codex_entry_phases WHERE entry_id = ?1 AND id = 'added')",
                "DELETE FROM codex_entry_phases WHERE id = 'added'",
            ),
            (
                "INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id, relation_type)
                 SELECT 'added', project_id, 'other', id, 'knows' FROM codex_entries WHERE id = ?1",
                "SELECT EXISTS(SELECT 1 FROM codex_relations WHERE to_codex_id = ?1 AND id = 'added')",
                "DELETE FROM codex_relations WHERE id = 'added'",
            ),
            (
                "INSERT INTO editor_stickies (id, project_id, document_key, codex_entry_id)
                 SELECT 'added', project_id, 'codex:guard-entry', id FROM codex_entries WHERE id = ?1",
                "SELECT EXISTS(SELECT 1 FROM editor_stickies WHERE codex_entry_id = ?1 AND id = 'added')",
                "DELETE FROM editor_stickies WHERE id = 'added'",
            ),
            (
                "UPDATE codex_entries SET parent_id = ?1 WHERE id = 'other'",
                "SELECT EXISTS(SELECT 1 FROM codex_entries WHERE parent_id = ?1 AND id = 'other')",
                "UPDATE codex_entries SET parent_id = NULL WHERE id = 'other'",
            ),
            (
                "UPDATE tree_nodes SET location_id = ?1 WHERE id = 'guard-scene'",
                "SELECT EXISTS(SELECT 1 FROM tree_nodes WHERE location_id = ?1 AND id = 'guard-scene')",
                "UPDATE tree_nodes SET location_id = NULL WHERE id = 'guard-scene'",
            ),
            (
                "INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES (?1, 'guard-tag')",
                "SELECT EXISTS(SELECT 1 FROM codex_entry_tags WHERE entry_id = ?1 AND tag_id = 'guard-tag')",
                "DELETE FROM codex_entry_tags WHERE entry_id = 'guard-entry' AND tag_id = 'guard-tag'",
            ),
            (
                "INSERT INTO map_node_positions (id, board_id, node_ref_type, codex_entry_id, x, y)
                 VALUES ('added', 'guard-board', 'codex', ?1, 0, 0)",
                "SELECT EXISTS(SELECT 1 FROM map_node_positions WHERE codex_entry_id = ?1)",
                "DELETE FROM map_node_positions WHERE id = 'added'",
            ),
            (
                "INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
                 VALUES ('guard-scene', ?1, 'fixture')",
                "SELECT EXISTS(SELECT 1 FROM scene_codex_pins WHERE entry_id = ?1)",
                "DELETE FROM scene_codex_pins WHERE scene_id = 'guard-scene' AND entry_id = 'guard-entry'",
            ),
            (
                "INSERT INTO codex_quick_pins (entry_id) VALUES (?1)",
                "SELECT EXISTS(SELECT 1 FROM codex_quick_pins WHERE entry_id = ?1)",
                "DELETE FROM codex_quick_pins WHERE entry_id = 'guard-entry'",
            ),
            (
                "INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id)
                 VALUES ('guard-foreshadow', ?1)",
                "SELECT EXISTS(SELECT 1 FROM foreshadow_codex_links WHERE codex_entry_id = ?1)",
                "DELETE FROM foreshadow_codex_links WHERE foreshadow_id = 'guard-foreshadow'",
            ),
            (
                "UPDATE events SET primary_codex_id = ?1 WHERE id = 'guard-event'",
                "SELECT EXISTS(SELECT 1 FROM events WHERE primary_codex_id = ?1)",
                "UPDATE events SET primary_codex_id = NULL WHERE id = 'guard-event'",
            ),
            (
                "UPDATE events SET location_codex_id = ?1 WHERE id = 'guard-event'",
                "SELECT EXISTS(SELECT 1 FROM events WHERE location_codex_id = ?1)",
                "UPDATE events SET location_codex_id = NULL WHERE id = 'guard-event'",
            ),
            (
                "INSERT INTO event_participants (event_id, codex_entry_id) VALUES ('guard-event', ?1)",
                "SELECT EXISTS(SELECT 1 FROM event_participants WHERE codex_entry_id = ?1)",
                "DELETE FROM event_participants WHERE event_id = 'guard-event'",
            ),
            (
                "INSERT INTO chat_session_pinned_codex (id, session_id, codex_entry_id, pin_source)
                 VALUES ('added', 'guard-session', ?1, 'manual')",
                "SELECT EXISTS(SELECT 1 FROM chat_session_pinned_codex WHERE codex_entry_id = ?1)",
                "DELETE FROM chat_session_pinned_codex WHERE id = 'added'",
            ),
            (
                "UPDATE chat_sessions SET codex_anchor_id = ?1 WHERE id = 'guard-session'",
                "SELECT EXISTS(SELECT 1 FROM chat_sessions WHERE codex_anchor_id = ?1)",
                "DELETE FROM chat_sessions WHERE id = 'guard-session'",
            ),
        ] {
            let db = test_db();
            let project = insert_project(&db);
            let entry = "guard-entry";
            let created = tracked_codex_create(&db, &project, entry, "A", 1);
            let journal = created["undoJournalId"].as_str().unwrap();
            tracked_codex_create(&db, &project, "other", "B", 1);
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('guard-scene', ?1, 'scene')",
                    [&project],
                )?;
                conn.execute(
                    "INSERT INTO codex_tags (id, project_id, name) VALUES ('guard-tag', ?1, 'Extra')",
                    [&project],
                )?;
                conn.execute(
                    "INSERT INTO map_boards (id, project_id) VALUES ('guard-board', ?1)",
                    [&project],
                )?;
                conn.execute(
                    "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
                     VALUES ('guard-def', ?1, 'character', 'Field')",
                    [&project],
                )?;
                conn.execute(
                    "INSERT INTO foreshadows (id, project_id, title, created_at, updated_at)
                     VALUES ('guard-foreshadow', ?1, 'Fixture', 0, 0)",
                    [&project],
                )?;
                conn.execute("INSERT INTO events (id, project_id) VALUES ('guard-event', ?1)", [&project])?;
                conn.execute(
                    "INSERT INTO chat_sessions (id, project_id) VALUES ('guard-session', ?1)",
                    [&project],
                )?;
                conn.execute(insert, [entry])?;
                Ok(())
            }).unwrap();
            let before = codex_journal_tokens(&db, entry);
            assert_codex_history_added(agent_undo_journal_impl(
                &db, undo_payload(&project, journal, "undo"),
            ));
            assert_codex_history_added(codex_history_renderer_delete(
                &db, &project, entry, 1, NarrativeChangeOrigin::Undo, Some(&created),
            ));
            assert_eq!(codex_root_and_spans(&db, entry)["version"], 1);
            assert_eq!(codex_journal_tokens(&db, entry), before);
            db.with_conn(|conn| {
                assert!(conn.query_row(present, [entry], |row| row.get::<_, bool>(0))?);
                assert_eq!(conn.execute(revert, [])?, 1, "{revert}");
                Ok(())
            }).unwrap();
            agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo"))
                .unwrap_or_else(|error| panic!("undo after {revert}: {error}"));
            assert_eq!(j1_entry_type(&db, entry), None);
        }
    }

    #[test]
    fn codex_history_allows_empty_detail_values_in_both_routes() {
        use NarrativeChangeOrigin::{Human, Redo, Undo};
        for renderer in [false, true] {
            for redo_delete in [false, true] {
                let db = test_db();
                let project = insert_project(&db);
                let entry = "guard-entry";
                let created =
                    codex_history_renderer_create(&db, &project, entry, Human, None).unwrap();
                let (receipt, origin, direction) = if redo_delete {
                    let deleted =
                        codex_history_renderer_delete(&db, &project, entry, 1, Human, None)
                            .unwrap();
                    if renderer {
                        codex_history_renderer_create(&db, &project, entry, Undo, Some(&deleted))
                            .unwrap();
                    } else {
                        let journal = deleted["undoJournalId"].as_str().unwrap();
                        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo"))
                            .unwrap();
                    }
                    (deleted, Redo, "redo")
                } else {
                    (created, Undo, "undo")
                };
                let version = codex_root_and_spans(&db, entry)["version"]
                    .as_i64()
                    .unwrap();
                let journal = receipt["undoJournalId"].as_str().unwrap();
                let replay = || {
                    if renderer {
                        codex_history_renderer_delete(
                            &db,
                            &project,
                            entry,
                            version,
                            origin,
                            Some(&receipt),
                        )
                    } else {
                        agent_undo_journal_impl(&db, undo_payload(&project, journal, direction))
                    }
                };
                db.with_conn(|conn| {
                    for (id, kind, value) in [
                        ("paragraph", "text", Some(r#"{"type":"doc","content":[{"type":"paragraph"}]}"#)),
                        ("attrs", "text", Some(r#"{"type":"doc","content":[{"type":"paragraph","attrs":{"textAlign":null},"content":[]}]}"#)),
                        ("empty-array", "text", Some(r#"{"type":"doc","content":[]}"#)),
                        ("no-content", "text", Some(r#"{"type":"doc"}"#)),
                        ("selection", "dropdown", Some("")),
                        ("reference", "codex_reference", Some("")),
                        ("legacy-braces", "text", Some("{}")),
                        ("null", "text", None),
                    ] {
                        conn.execute(
                            "INSERT INTO codex_detail_definitions
                                (id, project_id, type_slug, name, field_type)
                             VALUES (?1, ?2, 'character', ?1, ?3)",
                            rusqlite::params![id, project, kind],
                        )?;
                        conn.execute(
                            "INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
                             VALUES (?1, ?2, ?1, ?3)",
                            rusqlite::params![id, entry, value],
                        )?;
                    }
                    Ok(())
                }).unwrap();
                let set_value = |value: Option<&str>| {
                    db.with_conn(|conn| {
                        Ok(conn.execute(
                            "UPDATE codex_detail_values SET value = ?1 WHERE id = 'null'",
                            [value],
                        )?)
                    })
                    .unwrap();
                };
                for value in [
                    "Extra",
                    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]}]}"#,
                    r#"{"type":"doc","content":[{"type":"horizontalRule"}]}"#,
                    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"hardBreak"}]}]}"#,
                    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":" "}]}]}"#,
                    r#"{"type":"doc","content":[{"type":"paragraph"},{"type":"paragraph"}]}"#,
                    r#"{"type":"doc","content":[{"type":"image","attrs":{"src":"x"}}]}"#,
                    " ",
                ] {
                    set_value(Some(value));
                    assert_codex_history_added(replay());
                }
                // A dropdown stores the chosen string, so a document-like option is content.
                for value in [r#"{"type":"doc"}"#, "{}"] {
                    db.with_conn(|conn| {
                        Ok(conn.execute(
                            "UPDATE codex_detail_values SET value = ?1 WHERE id = 'selection'",
                            [value],
                        )?)
                    })
                    .unwrap();
                    set_value(None);
                    assert_codex_history_added(replay());
                }
                db.with_conn(|conn| {
                    Ok(conn.execute(
                        "UPDATE codex_detail_values SET value = '' WHERE id = 'selection'",
                        [],
                    )?)
                })
                .unwrap();
                set_value(None);
                replay().unwrap_or_else(|error| panic!("{origin:?}, renderer={renderer}: {error}"));
                assert_eq!(j1_entry_type(&db, entry), None);
            }
        }
    }

    #[test]
    fn codex_history_delete_redo_refuses_a_changed_or_cleared_phase_anchor() {
        use NarrativeChangeOrigin::{Human, Redo, Undo};
        for renderer in [false, true] {
            let db = test_db();
            let project = insert_project(&db);
            let entry = "guard-entry";
            codex_history_renderer_create(&db, &project, entry, Human, None).unwrap();
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO tree_nodes (id, project_id, node_type)
                     VALUES ('original-scene', ?1, 'scene'), ('other-scene', ?1, 'scene')",
                    [&project],
                )?;
                conn.execute(
                    "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id)
                     VALUES ('guard-phase', ?1, 'original-scene')",
                    [entry],
                )?;
                Ok(())
            })
            .unwrap();
            let deleted =
                codex_history_renderer_delete(&db, &project, entry, 1, Human, None).unwrap();
            let journal = deleted["undoJournalId"].as_str().unwrap();
            let restored = if renderer {
                codex_history_renderer_create(&db, &project, entry, Undo, Some(&deleted))
            } else {
                agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo"))
            }
            .unwrap();
            let redo = || {
                if renderer {
                    let version = restored["version"].as_i64().unwrap();
                    codex_history_renderer_delete(
                        &db,
                        &project,
                        entry,
                        version,
                        Redo,
                        Some(&deleted),
                    )
                } else {
                    agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo"))
                }
            };
            let anchor = || {
                db.with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT anchor_node_id FROM codex_entry_phases WHERE id = 'guard-phase'",
                        [],
                        |row| row.get::<_, Option<String>>(0),
                    )?)
                })
                .unwrap()
            };
            assert_eq!(anchor().as_deref(), Some("original-scene"));
            db.with_conn(|conn| {
                Ok(conn.execute(
                    "UPDATE codex_entry_phases SET anchor_node_id = 'other-scene' WHERE id = 'guard-phase'",
                    [],
                )?)
            }).unwrap();
            assert_codex_history_added(redo());
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE codex_entry_phases SET anchor_node_id = 'original-scene' WHERE id = 'guard-phase'",
                    [],
                )?;
                Ok(())
            }).unwrap();
            crate::domain_writes::tree_node_delete(
                &db,
                crate::domain_writes::TreeNodeDeletePayload {
                    project_id: project.clone(),
                    request_id: uuid::Uuid::new_v4().to_string(),
                    session_id: "guard-scene-delete".to_string(),
                    event_uid: uuid::Uuid::new_v4().to_string(),
                    origin: Human,
                    original_transaction_id: None,
                    undo_journal_id: None,
                    node_id: "original-scene".to_string(),
                    canonical_payload: None,
                },
            )
            .expect("delete the anchor scene through its writer");
            assert_eq!(anchor(), None);
            // The delete journal still names the removed scene, so a redo here could not be
            // undone again. Keep the entry instead.
            assert_codex_history_added(redo());
            assert_eq!(j1_entry_type(&db, entry).as_deref(), Some("character"));
        }
    }

    #[test]
    fn codex_history_delete_redo_refuses_added_detail_in_both_routes() {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "guard-entry";
        tracked_codex_create(&db, &project, entry, "A", 1);
        let deleted = j1_native_delete(&db, &project, entry, 1).unwrap();
        let journal = deleted["undoJournalId"].as_str().unwrap();
        for direction in ["undo", "redo", "undo"] {
            agent_undo_journal_impl(&db, undo_payload(&project, journal, direction)).unwrap();
        }
        let version = codex_root_and_spans(&db, entry)["version"]
            .as_i64()
            .unwrap();
        codex_history_detail(&db, &project, entry);
        let before = codex_journal_tokens(&db, entry);
        assert_codex_history_added(agent_undo_journal_impl(
            &db,
            undo_payload(&project, journal, "redo"),
        ));
        assert_codex_history_added(codex_history_renderer_delete(
            &db,
            &project,
            entry,
            version,
            NarrativeChangeOrigin::Redo,
            Some(&deleted),
        ));
        assert_eq!(codex_journal_tokens(&db, entry), before);
        assert_eq!(codex_root_and_spans(&db, entry)["version"], version);
    }

    #[test]
    fn codex_history_delete_redo_checks_restored_content_and_allows_stickies() {
        let db = test_db();
        let project = insert_project(&db);
        let entry = "guard-entry";
        tracked_codex_create(&db, &project, entry, "A", 1);
        codex_history_detail(&db, &project, entry);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entry_phases (id, entry_id, label) VALUES ('guard-phase', ?1, 'Phase')",
                [entry],
            )?;
            Ok(())
        }).unwrap();
        let deleted = j1_native_delete(&db, &project, entry, 1).unwrap();
        let journal = deleted["undoJournalId"].as_str().unwrap();
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();

        for (edit, revert) in [
            (
                "UPDATE codex_entry_phases SET label = 'Changed' WHERE id = 'guard-phase'",
                "UPDATE codex_entry_phases SET label = 'Phase' WHERE id = 'guard-phase'",
            ),
            (
                "UPDATE codex_detail_values SET value = 'Changed' WHERE id = 'guard-value'",
                "UPDATE codex_detail_values SET value = 'Added' WHERE id = 'guard-value'",
            ),
            (
                "INSERT INTO codex_phase_detail_overrides (phase_id, definition_id, value)
                 VALUES ('guard-phase', 'guard-def', 'Override')",
                "DELETE FROM codex_phase_detail_overrides WHERE phase_id = 'guard-phase'",
            ),
        ] {
            db.with_conn(|conn| Ok(conn.execute(edit, [])?)).unwrap();
            assert_codex_history_added(agent_undo_journal_impl(
                &db,
                undo_payload(&project, journal, "redo"),
            ));
            db.with_conn(|conn| Ok(conn.execute(revert, [])?)).unwrap();
            agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo"))
                .unwrap_or_else(|error| panic!("redo after {revert}: {error}"));
            agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        }
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO editor_stickies (id, project_id, document_key, codex_entry_id, phase_id)
                 VALUES ('guard-sticky', ?1, 'codex:guard-entry', ?2, 'guard-phase')",
                rusqlite::params![project, entry],
            )?;
            Ok(())
        }).unwrap();
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo")).unwrap();
        assert_eq!(j1_entry_type(&db, entry), None);
    }

    #[test]
    fn codex_history_pov_only_allows_create_undo_and_delete_redo_in_both_routes() {
        use NarrativeChangeOrigin::{Human, Redo, Undo};
        for renderer in [false, true] {
            for redo_delete in [false, true] {
                let db = test_db();
                let project = insert_project(&db);
                let entry = "guard-entry";
                let created =
                    codex_history_renderer_create(&db, &project, entry, Human, None).unwrap();
                let (receipt, origin, direction) = if redo_delete {
                    let deleted =
                        codex_history_renderer_delete(&db, &project, entry, 1, Human, None)
                            .unwrap();
                    if renderer {
                        codex_history_renderer_create(&db, &project, entry, Undo, Some(&deleted))
                            .expect("restore before assigning POV");
                    } else {
                        let journal = deleted["undoJournalId"].as_str().unwrap();
                        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo"))
                            .expect("restore before assigning POV");
                    }
                    (deleted, Redo, "redo")
                } else {
                    (created, Undo, "undo")
                };
                let scene = j1_bind_scene(&db, &project);
                j1_set_pov(&db, &scene, entry);
                let before = j1_scope(&db, &project, &scene).binding.version;
                if renderer {
                    let version = codex_root_and_spans(&db, entry)["version"]
                        .as_i64()
                        .unwrap();
                    codex_history_renderer_delete(
                        &db,
                        &project,
                        entry,
                        version,
                        origin,
                        Some(&receipt),
                    )
                    .expect("renderer history delete with only POV");
                } else {
                    let journal = receipt["undoJournalId"].as_str().unwrap();
                    agent_undo_journal_impl(&db, undo_payload(&project, journal, direction))
                        .expect("journal history delete with only POV");
                }
                assert_eq!(j1_entry_type(&db, entry), None);
                assert_eq!(j1_pov(&db, &scene), None);
                assert_eq!(j1_scope(&db, &project, &scene).binding.version, before + 1);
                assert_eq!(j1_scope_event_count(&db, &project, &scene), 1);
            }
        }
    }

    #[test]
    fn codex_history_pov_with_other_content_is_still_refused() {
        use NarrativeChangeOrigin::{Human, Redo, Undo};
        // The POV alone never refuses; a relation or a sticky beside it does.
        // Delete Redo does not count stickies, so it is checked with a relation only.
        for (redo_delete, sticky) in [(false, false), (false, true), (true, false)] {
            for renderer in [false, true] {
                let db = test_db();
                let project = insert_project(&db);
                let entry = "guard-entry";
                let created =
                    codex_history_renderer_create(&db, &project, entry, Human, None).unwrap();
                tracked_codex_create(&db, &project, "other", "B", 1);
                let (receipt, origin, direction) = if redo_delete {
                    let deleted =
                        codex_history_renderer_delete(&db, &project, entry, 1, Human, None)
                            .unwrap();
                    if renderer {
                        codex_history_renderer_create(&db, &project, entry, Undo, Some(&deleted))
                            .expect("restore before adding content");
                    } else {
                        let journal = deleted["undoJournalId"].as_str().unwrap();
                        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo"))
                            .expect("restore before adding content");
                    }
                    (deleted, Redo, "redo")
                } else {
                    (created, Undo, "undo")
                };
                let scene = j1_bind_scene(&db, &project);
                j1_set_pov(&db, &scene, entry);
                db.with_conn(|conn| {
                    conn.execute(
                        if sticky {
                            "INSERT INTO editor_stickies (id, project_id, document_key, codex_entry_id)
                             VALUES ('added', ?1, 'codex:guard-entry', 'guard-entry')"
                        } else {
                            "INSERT INTO codex_relations
                                 (id, project_id, from_codex_id, to_codex_id, relation_type)
                             VALUES ('added', ?1, 'other', 'guard-entry', 'knows')"
                        },
                        [&project],
                    )?;
                    Ok(())
                }).unwrap();
                let binding = j1_scope(&db, &project, &scene).binding.version;
                let version = codex_root_and_spans(&db, entry)["version"]
                    .as_i64()
                    .unwrap();
                if renderer {
                    assert_codex_history_added(codex_history_renderer_delete(
                        &db,
                        &project,
                        entry,
                        version,
                        origin,
                        Some(&receipt),
                    ));
                } else {
                    let journal = receipt["undoJournalId"].as_str().unwrap();
                    assert_codex_history_added(agent_undo_journal_impl(
                        &db,
                        undo_payload(&project, journal, direction),
                    ));
                }
                assert_eq!(j1_entry_type(&db, entry).as_deref(), Some("character"));
                assert_eq!(j1_pov(&db, &scene).as_deref(), Some(entry));
                assert_eq!(j1_scope(&db, &project, &scene).binding.version, binding);
                assert_eq!(j1_scope_event_count(&db, &project, &scene), 0);
            }
        }
    }

    #[test]
    fn codex_history_delete_redo_allows_unchanged_attachments_in_both_routes() {
        use NarrativeChangeOrigin::{Human, Redo, Undo};
        for renderer in [false, true] {
            let db = test_db();
            let project = insert_project(&db);
            let entry = "guard-entry";
            codex_history_renderer_create(&db, &project, entry, Human, None).unwrap();
            let mut child = tracked_codex_create_payload(&project, "guard-child", "B", 1);
            child.parent_id = Some(entry.to_string());
            agent_codex_create_impl(&db, child).unwrap();
            seed_hidden_writer_phase_with_value(&db, &project, entry, "guard-phase");
            codex_history_detail(&db, &project, entry);
            db.with_conn(|conn| {
                conn.execute_batch(&format!(
                    "INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id, label)
                     VALUES ('guard-in', '{project}', 'guard-child', 'guard-entry', 'In'),
                            ('guard-out', '{project}', 'guard-entry', 'guard-child', 'Out');
                     INSERT INTO codex_tags (id, project_id, name) VALUES ('guard-tag', '{project}', 'Tag');
                     INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('guard-entry', 'guard-tag');
                     INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('guard-scene', '{project}', 'scene');
                     INSERT INTO map_boards (id, project_id) VALUES ('guard-board', '{project}');
                     INSERT INTO map_node_positions
                         (id, board_id, node_ref_type, codex_entry_id, x, y)
                     VALUES ('guard-position', 'guard-board', 'codex', 'guard-entry', 0, 0);
                     INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
                     VALUES ('guard-scene', 'guard-entry', 'fixture');
                     INSERT INTO codex_quick_pins (entry_id) VALUES ('guard-entry');"
                ))?;
                Ok(())
            }).unwrap();
            let restore_sticky = || {
                db.with_conn(|conn| {
                    conn.execute(
                        "INSERT INTO editor_stickies (id, project_id, document_key, codex_entry_id, phase_id)
                         VALUES ('guard-sticky', ?1, 'codex:guard-entry:phase:guard-phase', ?2, 'guard-phase')",
                        rusqlite::params![project, entry],
                    )?;
                    Ok(())
                }).unwrap();
            };
            let snapshot = || {
                db.with_conn(|conn| collect_codex_delete_cascade_snapshot(conn, &project, entry))
                    .unwrap()
            };
            let other_attachments = || {
                [
                    "codex_phase_detail_overrides",
                    "editor_stickies",
                    "map_node_positions",
                    "scene_codex_pins",
                    "codex_quick_pins",
                ]
                .map(|table| table_count(&db, table))
            };
            restore_sticky();
            let original = snapshot();
            assert_eq!(other_attachments(), [1, 1, 1, 1, 1]);
            let deleted = if renderer {
                codex_history_renderer_delete(&db, &project, entry, 1, Human, None)
            } else {
                j1_native_delete(&db, &project, entry, 1)
            }
            .expect("delete with original attachments");
            let journal = deleted["undoJournalId"].as_str().unwrap();
            assert_eq!(other_attachments(), [0; 5]);

            let cycles = if renderer { 2 } else { 1 };
            for _ in 0..cycles {
                let restored = if renderer {
                    codex_history_renderer_create(&db, &project, entry, Undo, Some(&deleted))
                } else {
                    agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo"))
                }
                .expect("undo delete with original attachments");
                let current = snapshot();
                assert_eq!(current.phases, original.phases);
                assert_eq!(current.details, original.details);
                assert_eq!(current.relations, original.relations);
                assert_eq!(current.tags, original.tags);
                assert_eq!(current.children[0]["id"], original.children[0]["id"]);
                assert_eq!(current.children[0]["parentId"], entry);
                assert_eq!(other_attachments(), [0; 5]);
                if renderer {
                    // The renderer restores its remembered sticky after the native create.
                    restore_sticky();
                    let version = restored["version"].as_i64().unwrap();
                    codex_history_renderer_delete(
                        &db,
                        &project,
                        entry,
                        version,
                        Redo,
                        Some(&deleted),
                    )
                    .expect("renderer redo with unchanged attachments");
                } else {
                    agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo"))
                        .expect("journal redo with unchanged attachments");
                }
                assert_eq!(j1_entry_type(&db, entry), None);
                assert_eq!(other_attachments(), [0; 5]);
            }
        }
    }

    #[test]
    fn codex_update_replay_uses_fresh_versions_and_restores_exact_snapshot() {
        let db = test_db();
        let project_id = insert_project(&db);
        let entry_id = "codex-replay-update";
        let created = tracked_codex_create(&db, &project_id, entry_id, "before", 6);
        let before = codex_root_and_spans(&db, entry_id);
        let updated = tracked_codex_update(&db, &project_id, entry_id, 1, "after", 12);
        let after = codex_root_and_spans(&db, entry_id);
        let update_journal = updated["undoJournalId"].as_str().expect("update journal");

        agent_undo_journal_impl(&db, undo_payload(&project_id, update_journal, "undo"))
            .expect("undo update");
        let restored_before = codex_root_and_spans(&db, entry_id);
        assert_eq!(restored_before["version"], 3);
        let mut expected_before = before.clone();
        expected_before["version"] = Value::from(3);
        assert_eq!(restored_before, expected_before);
        assert_eq!(
            codex_journal_tokens(&db, entry_id),
            vec![("create".to_string(), 0, 3), ("update".to_string(), 3, 2)]
        );
        let create_retry = agent_codex_create_impl(
            &db,
            tracked_codex_create_payload(&project_id, entry_id, "before", 6),
        )
        .expect("idempotent create retry after update undo");
        assert_eq!(create_retry["entityId"], created["entityId"]);
        assert_eq!(create_retry["undoJournalId"], created["undoJournalId"]);
        assert_eq!(create_retry["changeEventUid"], created["changeEventUid"]);
        assert_eq!(create_retry["version"], 3);

        let stale = agent_codex_update_impl(
            &db,
            AgentCodexUpdatePayload {
                project_id: project_id.clone(),
                session_id: "stale-window".to_string(),
                surface: None,
                entry_id: entry_id.to_string(),
                base_version: 1,
                type_slug: None,
                name: Some("stale".to_string()),
                summary: None,
                content: None,
                timelapse_doc_step_coverage: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                context_mode: None,
                icon: None,
                children_budget: None,
                notes: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: None,
                authorship_span_lanes: None,
            },
        )
        .expect_err("pre-replay editor token must stay stale");
        assert!(stale.to_string().contains("version conflict"));
        assert_eq!(codex_root_and_spans(&db, entry_id), expected_before);

        agent_undo_journal_impl(&db, undo_payload(&project_id, update_journal, "redo"))
            .expect("redo update");
        let restored_after = codex_root_and_spans(&db, entry_id);
        assert_eq!(restored_after["version"], 4);
        let mut expected_after = after;
        expected_after["version"] = Value::from(4);
        assert_eq!(restored_after, expected_after);
        assert_eq!(created["version"], 1);
    }

    #[test]
    fn stacked_codex_create_update_delete_replay_keeps_monotonic_chain() {
        let db = test_db();
        let project_id = insert_project(&db);
        let entry_id = "codex-replay-stack";
        let created = tracked_codex_create(&db, &project_id, entry_id, "before", 6);
        let updated = tracked_codex_update(&db, &project_id, entry_id, 1, "after", 12);
        let deleted = agent_codex_delete_impl(
            &db,
            AgentCodexDeletePayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                entry_id: entry_id.to_string(),
                base_version: 2,
            },
        )
        .expect("tracked codex delete");
        let create_journal = created["undoJournalId"].as_str().expect("create journal");
        let update_journal = updated["undoJournalId"].as_str().expect("update journal");
        let delete_journal = deleted["undoJournalId"].as_str().expect("delete journal");

        agent_undo_journal_impl(&db, undo_payload(&project_id, delete_journal, "undo"))
            .expect("undo delete");
        assert_eq!(codex_root_and_spans(&db, entry_id)["version"], 3);
        agent_undo_journal_impl(&db, undo_payload(&project_id, update_journal, "undo"))
            .expect("undo update");
        assert_eq!(codex_root_and_spans(&db, entry_id)["version"], 4);
        agent_undo_journal_impl(&db, undo_payload(&project_id, create_journal, "undo"))
            .expect("undo create");
        assert_eq!(table_count(&db, "codex_entries"), 0);

        agent_undo_journal_impl(&db, undo_payload(&project_id, create_journal, "redo"))
            .expect("redo create");
        assert_eq!(codex_root_and_spans(&db, entry_id)["version"], 5);
        let create_retry = agent_codex_create_impl(
            &db,
            tracked_codex_create_payload(&project_id, entry_id, "before", 6),
        )
        .expect("idempotent create retry after create replay");
        assert_eq!(create_retry["version"], 5);
        agent_undo_journal_impl(&db, undo_payload(&project_id, update_journal, "redo"))
            .expect("redo update");
        assert_eq!(codex_root_and_spans(&db, entry_id)["version"], 6);
        agent_undo_journal_impl(&db, undo_payload(&project_id, delete_journal, "redo"))
            .expect("redo delete");
        assert_eq!(table_count(&db, "codex_entries"), 0);

        agent_undo_journal_impl(&db, undo_payload(&project_id, delete_journal, "undo"))
            .expect("second undo delete");
        assert_eq!(codex_root_and_spans(&db, entry_id)["version"], 7);
        assert_eq!(
            codex_journal_tokens(&db, entry_id),
            vec![
                ("create".to_string(), 0, 5),
                ("update".to_string(), 5, 7),
                ("delete".to_string(), 7, 7),
            ]
        );
    }

    #[test]
    fn codex_replay_rejects_cross_project_id_reuse_and_rolls_back_side_effects() {
        let db = test_db();
        let project_id = insert_project(&db);
        let foreign_project_id = insert_project(&db);
        let entry_id = "codex-cross-project-replay";
        tracked_codex_create(&db, &project_id, entry_id, "local", 5);
        let deleted = agent_codex_delete_impl(
            &db,
            AgentCodexDeletePayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                entry_id: entry_id.to_string(),
                base_version: 1,
            },
        )
        .expect("delete local codex");
        let journal_id = deleted["undoJournalId"].as_str().expect("delete journal");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries
                 (id, project_id, type, name, summary, content, version)
                 VALUES (?1, ?2, 'lore', 'foreign', '', '{}', 9)",
                rusqlite::params![entry_id, foreign_project_id],
            )?;
            Ok(())
        })
        .expect("reuse id in foreign project");
        let changes_before = table_count(&db, "change_events");
        let tokens_before = codex_journal_tokens(&db, entry_id);

        let error = agent_undo_journal_impl(&db, undo_payload(&project_id, journal_id, "undo"))
            .expect_err("cross-project id reuse must fail");
        assert!(error.to_string().contains("version conflict"), "{error:#}");
        let foreign = codex_root_and_spans(&db, entry_id);
        assert_eq!(foreign["projectId"], foreign_project_id);
        assert_eq!(foreign["name"], "foreign");
        assert_eq!(foreign["version"], 9);
        assert_eq!(codex_journal_tokens(&db, entry_id), tokens_before);
        assert_eq!(table_count(&db, "change_events"), changes_before);
    }

    #[test]
    fn versionless_legacy_codex_update_journal_replays_monotonically() {
        let db = test_db();
        let project_id = insert_project(&db);
        let entry_id = "legacy-codex-journal";
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries
                 (id, project_id, type, name, summary, content, version)
                 VALUES (?1, ?2, 'character', 'after', 'after summary', '{}', 2)",
                rusqlite::params![entry_id, project_id],
            )?;
            let before = json!({
                "id": entry_id,
                "projectId": project_id,
                "type": "character",
                "name": "before",
                "summary": "before summary",
                "content": "{}",
                "authorshipSpans": [],
            });
            let after = json!({
                "id": entry_id,
                "projectId": project_id,
                "type": "character",
                "name": "after",
                "summary": "after summary",
                "content": "{}",
                "authorshipSpans": [],
            });
            conn.execute(
                "INSERT INTO undo_journal
                 (id, project_id, surface, entity_kind, entity_id, op_kind,
                  before_json, after_json, base_version, result_version)
                 VALUES ('legacy-codex-update', ?1, 'legacy', 'codex_entry', ?2,
                         'update', ?3, ?4, 1, 2)",
                rusqlite::params![project_id, entry_id, before.to_string(), after.to_string()],
            )?;
            Ok(())
        })
        .expect("insert legacy journal");

        agent_undo_journal_impl(
            &db,
            undo_payload(&project_id, "legacy-codex-update", "undo"),
        )
        .expect("undo legacy update");
        let undone = codex_root_and_spans(&db, entry_id);
        assert_eq!(undone["name"], "before");
        assert_eq!(undone["version"], 3);

        agent_undo_journal_impl(
            &db,
            undo_payload(&project_id, "legacy-codex-update", "redo"),
        )
        .expect("redo legacy update");
        let redone = codex_root_and_spans(&db, entry_id);
        assert_eq!(redone["name"], "after");
        assert_eq!(redone["version"], 4);
        db.with_conn(|conn| {
            let rows = conn
                .prepare(
                    "SELECT id, cause_kind, origin, original_transaction_id,
                            undo_journal_id
                       FROM narrative_change_transactions
                      WHERE project_id = ?1
                      ORDER BY source_change_event_sequence",
                )?
                .query_map(rusqlite::params![project_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(rows.len(), 3);
            assert_eq!(
                (rows[0].1.as_str(), rows[0].2.as_str()),
                ("forward", "migration")
            );
            assert_eq!((rows[1].1.as_str(), rows[1].2.as_str()), ("undo", "undo"));
            assert_eq!((rows[2].1.as_str(), rows[2].2.as_str()), ("redo", "redo"));
            assert_eq!(rows[1].3.as_deref(), Some(rows[0].0.as_str()));
            assert_eq!(rows[2].3.as_deref(), Some(rows[0].0.as_str()));
            assert!(rows
                .iter()
                .all(|row| row.4.as_deref() == Some("legacy-codex-update")));
            Ok(())
        })
        .expect("inspect modernized legacy lineage");
    }

    #[test]
    fn undo_payload_requires_request_identity() {
        let error = serde_json::from_value::<AgentUndoJournalPayload>(json!({
            "projectId": "project-1",
            "sessionId": "session-1",
            "journalId": "journal-1",
            "direction": "undo"
        }))
        .expect_err("Native Undo payload without requestId must be rejected");
        assert!(error.to_string().contains("requestId"), "{error}");
    }

    #[test]
    fn codex_create_parent_must_be_distinct_and_in_the_same_project() {
        for (case, expected) in [
            ("self", "cannot be its own parent"),
            ("missing", "not found in project"),
            ("foreign", "not found in project"),
        ] {
            let db = test_db();
            let project_id = insert_project(&db);
            let foreign_project_id = insert_project(&db);
            let foreign_parent = format!("foreign-parent:{case}");
            tracked_codex_create(
                &db,
                &foreign_project_id,
                &foreign_parent,
                "foreign parent",
                5,
            );
            let child_id = format!("child:{case}");
            let parent_id = match case {
                "self" => child_id.clone(),
                "missing" => format!("missing-parent:{case}"),
                "foreign" => foreign_parent,
                _ => unreachable!(),
            };
            let mut payload = tracked_codex_create_payload(&project_id, &child_id, "child", 5);
            payload.parent_id = Some(parent_id);
            let entries_before = table_count(&db, "codex_entries");
            let journals_before = table_count(&db, "undo_journal");
            let changes_before = table_count(&db, "change_events");

            let error = agent_codex_create_impl(&db, payload)
                .expect_err("invalid codex parent must be rejected");
            assert!(error.to_string().contains(expected), "{case}: {error:#}");
            assert_eq!(table_count(&db, "codex_entries"), entries_before);
            assert_eq!(table_count(&db, "undo_journal"), journals_before);
            assert_eq!(table_count(&db, "change_events"), changes_before);
        }

        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "local-parent", "parent", 5);
        let mut payload = tracked_codex_create_payload(&project_id, "local-child", "child", 5);
        payload.parent_id = Some("local-parent".to_string());
        agent_codex_create_impl(&db, payload).expect("same-project parent is valid");
        assert_eq!(
            codex_root_and_spans(&db, "local-child")["parentId"],
            "local-parent"
        );
    }

    #[test]
    fn codex_update_effective_parent_must_be_distinct_and_in_the_same_project() {
        for (case, expected) in [
            ("self", "cannot be its own parent"),
            ("missing", "not found in project"),
            ("foreign", "not found in project"),
        ] {
            let db = test_db();
            let project_id = insert_project(&db);
            let foreign_project_id = insert_project(&db);
            let target_id = format!("target:{case}");
            let foreign_parent = format!("foreign-parent:{case}");
            tracked_codex_create(&db, &project_id, &target_id, "target", 5);
            tracked_codex_create(
                &db,
                &foreign_project_id,
                &foreign_parent,
                "foreign parent",
                5,
            );
            let parent_id = match case {
                "self" => target_id.clone(),
                "missing" => format!("missing-parent:{case}"),
                "foreign" => foreign_parent,
                _ => unreachable!(),
            };
            let mut payload =
                tracked_codex_update_payload(&project_id, &target_id, 1, "changed", 9);
            payload.parent_id = Some(parent_id);
            let before = codex_root_and_spans(&db, &target_id);
            let journals_before = table_count(&db, "undo_journal");
            let changes_before = table_count(&db, "change_events");

            let error = agent_codex_update_impl(&db, payload)
                .expect_err("invalid effective codex parent must be rejected");
            assert!(error.to_string().contains(expected), "{case}: {error:#}");
            assert_eq!(codex_root_and_spans(&db, &target_id), before);
            assert_eq!(table_count(&db, "undo_journal"), journals_before);
            assert_eq!(table_count(&db, "change_events"), changes_before);
        }

        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "local-parent", "parent", 5);
        tracked_codex_create(&db, &project_id, "local-target", "target", 5);
        let mut payload =
            tracked_codex_update_payload(&project_id, "local-target", 1, "changed", 9);
        payload.parent_id = Some("local-parent".to_string());
        let updated = agent_codex_update_impl(&db, payload).expect("same-project parent is valid");
        assert_eq!(updated["version"], 2);
        assert_eq!(
            codex_root_and_spans(&db, "local-target")["parentId"],
            "local-parent"
        );
    }

    #[test]
    fn codex_parent_change_rejects_two_and_three_entry_cycles() {
        let db = test_db();
        let project_id = insert_project(&db);
        tracked_codex_create(&db, &project_id, "a", "A", 5);
        for (entry_id, parent_id) in [("b", "a"), ("c", "b")] {
            let mut create = tracked_codex_create_payload(&project_id, entry_id, entry_id, 5);
            create.parent_id = Some(parent_id.into());
            agent_codex_create_impl(&db, create).expect("create a descendant");
        }

        let before = codex_root_and_spans(&db, "a");
        let journals_before = table_count(&db, "undo_journal");
        let changes_before = table_count(&db, "change_events");
        for new_parent in ["b", "c"] {
            let mut patch = tracked_codex_update_payload(&project_id, "a", 1, "A", 5);
            patch.parent_id = Some(new_parent.into());
            let error = agent_codex_update_impl(&db, patch).expect_err("reject the cycle");
            assert!(
                error.to_string().contains("would create a cycle"),
                "{error:#}"
            );
            assert_eq!(codex_root_and_spans(&db, "a"), before);
            assert_eq!(table_count(&db, "undo_journal"), journals_before);
            assert_eq!(table_count(&db, "change_events"), changes_before);
        }

        let mut patch = tracked_codex_update_payload(&project_id, "b", 1, "B", 5);
        patch.parent_id = Some(String::new());
        agent_codex_update_impl(&db, patch).expect("remove the parent");
        assert_eq!(codex_root_and_spans(&db, "b")["parentId"], Value::Null);

        let mut patch = tracked_codex_update_payload(&project_id, "a", 1, "A", 5);
        patch.parent_id = Some("c".into());
        agent_codex_update_impl(&db, patch).expect("reattach under a disconnected entry");
        assert_eq!(codex_root_and_spans(&db, "a")["parentId"], "c");
    }

    #[test]
    fn codex_parent_change_terminates_on_preexisting_cycles() {
        let db = test_db();
        let project_id = insert_project(&db);
        db.with_conn(|conn| {
            for id in ["a", "b", "c", "d", "outside"] {
                conn.execute(
                    "INSERT INTO codex_entries (id, project_id, type, name, version)
                     VALUES (?1, ?2, 'character', ?1, 1)",
                    rusqlite::params![id, project_id],
                )?;
            }
            for (id, parent_id) in [("a", "b"), ("b", "a"), ("c", "d"), ("d", "c")] {
                conn.execute(
                    "UPDATE codex_entries SET parent_id = ?1 WHERE id = ?2",
                    rusqlite::params![parent_id, id],
                )?;
            }
            Ok(())
        })
        .expect("seed two preexisting cycles");

        agent_codex_update_impl(
            &db,
            tracked_codex_update_payload(&project_id, "a", 1, "Edited", 5),
        )
        .expect("allow an edit that preserves the old parent");
        assert_eq!(codex_root_and_spans(&db, "a")["parentId"], "b");

        let mut create = tracked_codex_create_payload(&project_id, "new", "New", 5);
        create.parent_id = Some("c".into());
        agent_codex_create_impl(&db, create).expect("stop at a repeated ancestor");
        assert_eq!(codex_root_and_spans(&db, "new")["parentId"], "c");

        let mut patch = tracked_codex_update_payload(&project_id, "a", 2, "Edited", 5);
        patch.parent_id = Some("outside".into());
        agent_codex_update_impl(&db, patch).expect("move A outside its cycle");
        assert_eq!(codex_root_and_spans(&db, "a")["parentId"], "outside");

        let mut patch = tracked_codex_update_payload(&project_id, "c", 1, "C", 5);
        patch.parent_id = Some(String::new());
        agent_codex_update_impl(&db, patch).expect("detach a member of an existing cycle");
        assert_eq!(codex_root_and_spans(&db, "c")["parentId"], Value::Null);
    }

    #[test]
    fn codex_legacy_null_summary_survives_name_update_undo_and_redo() {
        let db = test_db();
        let project_id = insert_project(&db);
        let entry_id = "legacy-null-summary";
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries
                 (id, project_id, type, name, summary, content, version)
                 VALUES (?1, ?2, 'character', 'before', NULL, '{}', 1)",
                rusqlite::params![entry_id, project_id],
            )?;
            Ok(())
        })
        .expect("insert legacy NULL summary row");

        let mut payload = tracked_codex_update_payload(&project_id, entry_id, 1, "after", 9);
        payload.type_slug = None;
        payload.summary = None;
        payload.content = None;
        payload.aliases = None;
        payload.excluded_aliases = None;
        payload.readings = None;
        payload.tags_cache = None;
        payload.context_mode = None;
        payload.icon = None;
        payload.children_budget = None;
        payload.notes = None;
        payload.authorship_spans = None;
        let updated = agent_codex_update_impl(&db, payload).expect("name-only legacy update");
        let journal_id = updated["undoJournalId"].as_str().expect("update journal");
        let after = codex_root_and_spans(&db, entry_id);
        assert_eq!(after["name"], "after");
        assert!(after["summary"].is_null());
        assert_eq!(after["version"], 2);

        agent_undo_journal_impl(&db, undo_payload(&project_id, journal_id, "undo"))
            .expect("undo legacy NULL summary update");
        let undone = codex_root_and_spans(&db, entry_id);
        assert_eq!(undone["name"], "before");
        assert!(undone["summary"].is_null());
        assert_eq!(undone["version"], 3);

        agent_undo_journal_impl(&db, undo_payload(&project_id, journal_id, "redo"))
            .expect("redo legacy NULL summary update");
        let redone = codex_root_and_spans(&db, entry_id);
        assert_eq!(redone["name"], "after");
        assert!(redone["summary"].is_null());
        assert_eq!(redone["version"], 4);
    }

    #[test]
    fn snippet_create_retries_return_original_result_and_conflict_on_payload_change() {
        let db = test_db();
        let project_id = insert_project(&db);
        let payload = AgentSnippetCreatePayload {
            request_id: Some("agent-tool:snippet-request-1".to_string()),
            snippet_id: None,
            project_id,
            session_id: "sess".to_string(),
            title: "Excerpt".to_string(),
            content: None,
            scene_id: None,
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: vec![],
        };
        let first = agent_snippet_create_impl(&db, payload.clone()).expect("first create");
        assert_ne!(first["entityId"], "agent-tool:snippet-request-1");
        assert_eq!(first["undoJournalId"], "agent-tool:snippet-request-1");
        let mut retry_payload = payload.clone();
        retry_payload.session_id = "sess-after-restart".to_string();
        retry_payload.content = Some("{ }".to_string());
        let retry = agent_snippet_create_impl(&db, retry_payload)
            .expect("retry ignores session and JSON whitespace");
        assert_eq!(retry, first);
        assert_eq!(table_count(&db, "snippets"), 1);
        assert_eq!(table_count(&db, "undo_journal"), 1);
        assert_eq!(table_count(&db, "change_events"), 1);
        assert_eq!(table_count(&db, "narrative_change_transactions"), 1);
        assert_eq!(table_count(&db, "narrative_change_events"), 1);
        db.with_conn(|conn| {
            let transaction: (String, String, String) = conn.query_row(
                "SELECT request_id, source_domain, origin
                   FROM narrative_change_transactions",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(
                transaction,
                (
                    "agent-tool:snippet-request-1".to_string(),
                    "snippet.create".to_string(),
                    "ai-apply".to_string(),
                )
            );
            Ok(())
        })
        .expect("verify snippet Feed");

        let mut conflicting = payload;
        conflicting.title = "Changed".to_string();
        let error = agent_snippet_create_impl(&db, conflicting).expect_err("payload conflict");
        assert!(error
            .to_string()
            .contains("AGENT_SNIPPET_CREATE_IDEMPOTENCY_CONFLICT"));
        assert_eq!(table_count(&db, "snippets"), 1);
    }

    #[test]
    fn mcp_replay_rejects_non_mcp_undo_journal_receipts_without_writes() {
        let db = test_db();
        let project_id = insert_project(&db);
        let counts = || {
            (
                table_count(&db, "snippets"),
                table_count(&db, "events"),
                table_count(&db, "undo_journal"),
                table_count(&db, "change_events"),
            )
        };
        let assert_conflict = |result: anyhow::Result<Value>, marker: &str, before| {
            let error = format!("{:#}", result.expect_err("cross-surface replay must conflict"));
            assert!(
                error.contains(&format!("{marker}: request id reused with different payload")),
                "{error}"
            );
            assert_eq!(counts(), before);
        };

        let snippet = AgentSnippetCreatePayload {
            request_id: Some("surface-snippet".to_string()),
            snippet_id: None,
            project_id: project_id.clone(),
            session_id: "session".to_string(),
            title: "Snippet".to_string(),
            content: None,
            scene_id: None,
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: vec![],
        };
        agent_snippet_create_with_surface_impl(&db, snippet.clone(), "manual")
            .expect("manual snippet create");
        let before = counts();
        assert_conflict(
            agent_snippet_create_with_surface_impl(&db, snippet, "mcp"),
            "AGENT_SNIPPET_CREATE_IDEMPOTENCY_CONFLICT",
            before,
        );

        let mut create = empty_create(&project_id, "MCP replay event");
        create.request_id = "surface-event-create".to_string();
        create.surface = Some("manual".to_string());
        let created = agent_event_create_impl(&db, create.clone()).expect("manual event create");
        let event_id = created["entityId"].as_str().expect("event id").to_string();
        let before = counts();
        create.surface = Some("mcp".to_string());
        assert_conflict(
            agent_event_create_impl(&db, create),
            "AGENT_EVENT_CREATE_IDEMPOTENCY_CONFLICT",
            before,
        );
        assert_eq!(event_version(&db, &event_id), 1);

        let scene_id = insert_scene(&db, &project_id);
        let (linked_event_id, _) = create_event(&db, &project_id, "Stamp", vec![], vec![]);
        let mut stamp = scene_payload(&project_id, &scene_id, &linked_event_id);
        stamp.request_id = "surface-scene-stamp".to_string();
        stamp.surface = Some("manual".to_string());
        agent_scene_event_mutate_impl(&db, stamp.clone(), true).expect("manual scene stamp");
        let before = counts();
        let version = event_version(&db, &linked_event_id);
        stamp.surface = Some("mcp".to_string());
        assert_conflict(
            agent_scene_event_mutate_impl(&db, stamp, true),
            "AGENT_SCENE_EVENT_IDEMPOTENCY_CONFLICT",
            before,
        );
        assert_eq!(event_version(&db, &linked_event_id), version);

        let (unlinked_event_id, _) = create_event(&db, &project_id, "Unstamp", vec![], vec![]);
        let mut seed_link = scene_payload(&project_id, &scene_id, &unlinked_event_id);
        seed_link.request_id = "surface-unstamp-seed".to_string();
        seed_link.surface = Some("manual".to_string());
        agent_scene_event_mutate_impl(&db, seed_link, true).expect("seed scene link");
        let mut unstamp = scene_payload(&project_id, &scene_id, &unlinked_event_id);
        unstamp.request_id = "surface-scene-unstamp".to_string();
        unstamp.surface = Some("manual".to_string());
        agent_scene_event_mutate_impl(&db, unstamp.clone(), false).expect("manual scene unstamp");
        let before = counts();
        let version = event_version(&db, &unlinked_event_id);
        unstamp.surface = Some("mcp".to_string());
        assert_conflict(
            agent_scene_event_mutate_impl(&db, unstamp, false),
            "AGENT_SCENE_EVENT_IDEMPOTENCY_CONFLICT",
            before,
        );
        assert_eq!(event_version(&db, &unlinked_event_id), version);

        let (cause, _) = create_event(&db, &project_id, "Cause", vec![], vec![]);
        let (effect, _) = create_event(&db, &project_id, "Effect", vec![], vec![]);
        let mut add = relation_payload(&project_id, &cause, &effect);
        add.request_id = "surface-relation-add".to_string();
        add.surface = Some("manual".to_string());
        agent_event_relation_mutate_impl(&db, add.clone(), true).expect("manual relation add");
        let before = counts();
        let versions = (event_version(&db, &cause), event_version(&db, &effect));
        add.surface = Some("mcp".to_string());
        assert_conflict(
            agent_event_relation_mutate_impl(&db, add, true),
            "AGENT_EVENT_RELATION_IDEMPOTENCY_CONFLICT",
            before,
        );
        assert_eq!(
            (event_version(&db, &cause), event_version(&db, &effect)),
            versions
        );

        let (remove_cause, _) = create_event(&db, &project_id, "Remove cause", vec![], vec![]);
        let (remove_effect, _) = create_event(&db, &project_id, "Remove effect", vec![], vec![]);
        let mut seed_relation = relation_payload(&project_id, &remove_cause, &remove_effect);
        seed_relation.request_id = "surface-relation-remove-seed".to_string();
        seed_relation.surface = Some("manual".to_string());
        agent_event_relation_mutate_impl(&db, seed_relation, true).expect("seed relation");
        let mut remove = relation_payload(&project_id, &remove_cause, &remove_effect);
        remove.request_id = "surface-relation-remove".to_string();
        remove.surface = Some("manual".to_string());
        agent_event_relation_mutate_impl(&db, remove.clone(), false)
            .expect("manual relation remove");
        let before = counts();
        let versions = (
            event_version(&db, &remove_cause),
            event_version(&db, &remove_effect),
        );
        remove.surface = Some("mcp".to_string());
        assert_conflict(
            agent_event_relation_mutate_impl(&db, remove, false),
            "AGENT_EVENT_RELATION_IDEMPOTENCY_CONFLICT",
            before,
        );
        assert_eq!(
            (
                event_version(&db, &remove_cause),
                event_version(&db, &remove_effect),
            ),
            versions
        );

        let (mcp_stamp_event, _) = create_event(&db, &project_id, "MCP stamp", vec![], vec![]);
        let mut mcp_stamp = scene_payload(&project_id, &scene_id, &mcp_stamp_event);
        mcp_stamp.request_id = "surface-mcp-scene-stamp".to_string();
        mcp_stamp.surface = Some("mcp".to_string());
        let first = agent_scene_event_mutate_impl(&db, mcp_stamp.clone(), true).expect("MCP stamp");
        let before = counts();
        let replay = agent_scene_event_mutate_impl(&db, mcp_stamp, true).expect("MCP stamp retry");
        assert_eq!(replay, first);
        assert_eq!(counts(), before);

        let (mcp_unstamp_event, _) = create_event(&db, &project_id, "MCP unstamp", vec![], vec![]);
        let mut mcp_seed_link = scene_payload(&project_id, &scene_id, &mcp_unstamp_event);
        mcp_seed_link.request_id = "surface-mcp-unstamp-seed".to_string();
        mcp_seed_link.surface = Some("mcp".to_string());
        agent_scene_event_mutate_impl(&db, mcp_seed_link, true).expect("seed MCP link");
        let mut mcp_unstamp = scene_payload(&project_id, &scene_id, &mcp_unstamp_event);
        mcp_unstamp.request_id = "surface-mcp-scene-unstamp".to_string();
        mcp_unstamp.surface = Some("mcp".to_string());
        let first = agent_scene_event_mutate_impl(&db, mcp_unstamp.clone(), false)
            .expect("MCP unstamp");
        let before = counts();
        let replay = agent_scene_event_mutate_impl(&db, mcp_unstamp, false)
            .expect("MCP unstamp retry");
        assert_eq!(replay, first);
        assert_eq!(counts(), before);

        let (mcp_cause, _) = create_event(&db, &project_id, "MCP cause", vec![], vec![]);
        let (mcp_effect, _) = create_event(&db, &project_id, "MCP effect", vec![], vec![]);
        let mut mcp_add = relation_payload(&project_id, &mcp_cause, &mcp_effect);
        mcp_add.request_id = "surface-mcp-relation-add".to_string();
        mcp_add.surface = Some("mcp".to_string());
        let first = agent_event_relation_mutate_impl(&db, mcp_add.clone(), true)
            .expect("MCP relation add");
        let before = counts();
        let replay = agent_event_relation_mutate_impl(&db, mcp_add, true)
            .expect("MCP relation add retry");
        assert_eq!(replay, first);
        assert_eq!(counts(), before);

        let (mcp_remove_cause, _) =
            create_event(&db, &project_id, "MCP remove cause", vec![], vec![]);
        let (mcp_remove_effect, _) =
            create_event(&db, &project_id, "MCP remove effect", vec![], vec![]);
        let mut mcp_seed_relation =
            relation_payload(&project_id, &mcp_remove_cause, &mcp_remove_effect);
        mcp_seed_relation.request_id = "surface-mcp-relation-remove-seed".to_string();
        mcp_seed_relation.surface = Some("mcp".to_string());
        agent_event_relation_mutate_impl(&db, mcp_seed_relation, true).expect("seed MCP relation");
        let mut mcp_remove = relation_payload(&project_id, &mcp_remove_cause, &mcp_remove_effect);
        mcp_remove.request_id = "surface-mcp-relation-remove".to_string();
        mcp_remove.surface = Some("mcp".to_string());
        let first = agent_event_relation_mutate_impl(&db, mcp_remove.clone(), false)
            .expect("MCP relation remove");
        let before = counts();
        let replay = agent_event_relation_mutate_impl(&db, mcp_remove, false)
            .expect("MCP relation remove retry");
        assert_eq!(replay, first);
        assert_eq!(counts(), before);
    }

    #[test]
    fn direct_agent_create_writers_reject_missing_request_identity() {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex_error = agent_codex_create_impl(
            &db,
            AgentCodexCreatePayload {
                request_id: None,
                entry_id: Some("codex-without-request".to_string()),
                project_id: project_id.clone(),
                session_id: "session".to_string(),
                surface: None,
                type_slug: "character".to_string(),
                name: "No request".to_string(),
                summary: None,
                content: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                source_chat_message_id: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: vec![],
            },
        )
        .expect_err("Codex create must fail closed without requestId");
        assert!(codex_error.to_string().contains("requestId is required"));

        let snippet_error = agent_snippet_create_impl(
            &db,
            AgentSnippetCreatePayload {
                request_id: None,
                snippet_id: Some("snippet-without-request".to_string()),
                project_id,
                session_id: "session".to_string(),
                title: "No request".to_string(),
                content: None,
                scene_id: None,
                source_chat_message_id: None,
                model: None,
                chat_message_id: None,
                trace_id: None,
                authorship_spans: vec![],
            },
        )
        .expect_err("Snippet create must fail closed without requestId");
        assert!(snippet_error.to_string().contains("requestId is required"));
        assert_eq!(table_count(&db, "codex_entries"), 0);
        assert_eq!(table_count(&db, "snippets"), 0);
        assert_eq!(table_count(&db, "change_events"), 0);
        assert_eq!(table_count(&db, "narrative_change_transactions"), 0);
    }

    #[test]
    fn snippet_create_rejects_cross_project_scene_and_feed_failure_rolls_back() {
        let db = test_db();
        let project_id = insert_project(&db);
        let foreign_project_id = insert_project(&db);
        let foreign_scene_id = insert_scene(&db, &foreign_project_id);
        let base_payload = AgentSnippetCreatePayload {
            request_id: Some("snippet-xproj".to_string()),
            snippet_id: None,
            project_id: project_id.clone(),
            session_id: "snippet-session".to_string(),
            title: "Excerpt".to_string(),
            content: None,
            scene_id: Some(foreign_scene_id),
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: vec![],
        };
        let error = agent_snippet_create_impl(&db, base_payload.clone())
            .expect_err("cross-project scene must be rejected");
        assert!(error
            .to_string()
            .contains("snippet scene is not in project"));
        assert_eq!(table_count(&db, "snippets"), 0);
        assert_eq!(table_count(&db, "undo_journal"), 0);
        assert_eq!(table_count(&db, "change_events"), 0);

        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_snippet_feed
                   BEFORE INSERT ON narrative_change_transactions
                   BEGIN SELECT RAISE(ABORT, 'forced snippet feed failure'); END;",
            )?;
            Ok(())
        })
        .expect("install Feed failure trigger");
        let mut rollback_payload = base_payload;
        rollback_payload.request_id = Some("snippet-feed-failure".to_string());
        rollback_payload.scene_id = None;
        let error = agent_snippet_create_impl(&db, rollback_payload)
            .expect_err("Feed failure must abort the snippet mutation");
        assert!(error.to_string().contains("forced snippet feed failure"));
        assert_eq!(table_count(&db, "snippets"), 0);
        assert_eq!(table_count(&db, "undo_journal"), 0);
        assert_eq!(table_count(&db, "change_events"), 0);
        assert_eq!(table_count(&db, "narrative_change_transactions"), 0);
    }

    /// agent chat の turn 途中の tool 実行は assistant message の id を出典（source）に
    /// 渡す。`chat_messages` に行が無い id は拒否され、assistant の行だけを先に保存して
    /// あれば通る（renderer は書き込み tool の直前にその行を作る）。
    #[test]
    fn agent_create_with_unsaved_source_chat_message_is_rejected() {
        let db = test_db();
        let project_id = insert_project(&db);
        let snippet = AgentSnippetCreatePayload {
            request_id: Some("snippet-unsaved-source".to_string()),
            snippet_id: None,
            project_id: project_id.clone(),
            session_id: "sess".to_string(),
            title: "Excerpt".to_string(),
            content: None,
            scene_id: None,
            source_chat_message_id: Some("assistant-not-persisted-yet".to_string()),
            model: None,
            chat_message_id: Some("assistant-not-persisted-yet".to_string()),
            trace_id: None,
            authorship_spans: vec![],
        };
        let error = agent_snippet_create_impl(&db, snippet)
            .expect_err("unsaved source message must be rejected for snippets");
        assert!(error
            .to_string()
            .contains("snippet source chat message is not in project"));
        assert_eq!(table_count(&db, "snippets"), 0);

        let codex = AgentCodexCreatePayload {
            request_id: Some("codex-unsaved-source".to_string()),
            entry_id: None,
            project_id,
            session_id: "sess".to_string(),
            surface: None,
            type_slug: "character".to_string(),
            name: "Alice".to_string(),
            summary: Some("summary".to_string()),
            content: None,
            aliases: None,
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            parent_id: None,
            source_chat_message_id: Some("assistant-not-persisted-yet".to_string()),
            model: None,
            chat_message_id: Some("assistant-not-persisted-yet".to_string()),
            trace_id: None,
            authorship_spans: vec![],
        };
        let error = agent_codex_create_impl(&db, codex)
            .expect_err("unsaved source message must be rejected for codex entries");
        assert!(
            error.to_string().contains("FOREIGN KEY"),
            "unexpected error: {error}"
        );
        assert_eq!(table_count(&db, "codex_entries"), 0);

        // renderer が turn 途中で（user の行は作らずに）assistant の行だけを先に保存すると、
        // 同じ id を出典にした snippet／codex の作成は通る。
        db.with_conn(|conn| {
            let project_id: String =
                conn.query_row("SELECT id FROM projects LIMIT 1", [], |row| row.get(0))?;
            conn.execute(
                "INSERT INTO chat_sessions (id, project_id) VALUES ('reserved-session', ?1)",
                [&project_id],
            )?;
            conn.execute(
                "INSERT INTO chat_messages (id, session_id, role, content)
                 VALUES ('assistant-not-persisted-yet', 'reserved-session', 'assistant', '')",
                [],
            )?;
            Ok(())
        })
        .expect("reserve assistant row");
        let project_id = db
            .with_conn(|conn| {
                Ok(
                    conn.query_row("SELECT id FROM projects LIMIT 1", [], |row| {
                        row.get::<_, String>(0)
                    })?,
                )
            })
            .expect("project id");
        agent_snippet_create_impl(
            &db,
            AgentSnippetCreatePayload {
                request_id: Some("snippet-reserved-source".to_string()),
                snippet_id: None,
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                title: "Excerpt".to_string(),
                content: None,
                scene_id: None,
                source_chat_message_id: Some("assistant-not-persisted-yet".to_string()),
                model: None,
                chat_message_id: Some("assistant-not-persisted-yet".to_string()),
                trace_id: None,
                authorship_spans: vec![],
            },
        )
        .expect("snippet with a reserved assistant row as source");
        agent_codex_create_impl(
            &db,
            AgentCodexCreatePayload {
                request_id: Some("codex-reserved-source".to_string()),
                entry_id: None,
                project_id,
                session_id: "sess".to_string(),
                surface: None,
                type_slug: "character".to_string(),
                name: "Alice".to_string(),
                summary: Some("summary".to_string()),
                content: None,
                aliases: None,
                excluded_aliases: None,
                readings: None,
                tags_cache: None,
                parent_id: None,
                source_chat_message_id: Some("assistant-not-persisted-yet".to_string()),
                model: None,
                chat_message_id: Some("assistant-not-persisted-yet".to_string()),
                trace_id: None,
                authorship_spans: vec![],
            },
        )
        .expect("codex with a reserved assistant row as source");
        assert_eq!(table_count(&db, "snippets"), 1);
        assert_eq!(table_count(&db, "codex_entries"), 1);
    }

    #[test]
    fn prose_propose_matches_parity_fixture_in_app() {
        let fixture: serde_json::Value = serde_json::from_str(PROSE_FIXTURE).unwrap();
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);

        let surface = "in-app-agent";
        assert!(
            fixture["sourceSurfaces"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s.as_str() == Some(surface)),
            "surface '{surface}' must be declared in the parity fixture"
        );

        agent_propose_scene_body_impl(
            &db,
            AgentProposeSceneBodyPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                scene_id: scene_id.clone(),
                proposed_content: "new prose".to_string(),
                mode: "append".to_string(),
                source_surface: surface.to_string(),
                replace_from: None,
                replace_to: None,
            },
        )
        .unwrap();

        db.with_conn(|conn| {
            let (status, source_surface, content): (String, String, String) = conn.query_row(
                "SELECT status, source_surface, proposed_content FROM prose_staging",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert_eq!(status, fixture["status"].as_str().unwrap());
            assert_eq!(source_surface, surface);

            // proposed_content keys: required keys present, every key known.
            let content: serde_json::Value = serde_json::from_str(&content)?;
            let keys = json_keys(&content);
            let required = fixture_keys(&fixture["proposedContent"]["requiredKeys"]);
            let optional = fixture_keys(&fixture["proposedContent"]["optionalKeys"]);
            for key in &required {
                assert!(keys.contains(key), "required key '{key}' missing: {keys:?}");
            }
            for key in &keys {
                assert!(
                    required.contains(key) || optional.contains(key),
                    "in-app proposed_content emits unknown key '{key}' — \
                     update the parity fixture AND the MCP consumer contract together"
                );
            }

            // changeEvent contract
            let ce = &fixture["changeEvent"];
            let (domain, op_type, entity_type, payload): (String, String, String, String) = conn
                .query_row(
                    "SELECT domain, op_type, entity_type, payload FROM change_events",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
            assert_eq!(domain, ce["domain"].as_str().unwrap());
            assert_eq!(op_type, ce["opType"].as_str().unwrap());
            assert_eq!(entity_type, ce["entityType"].as_str().unwrap());
            let payload: serde_json::Value = serde_json::from_str(&payload)?;
            assert_eq!(json_keys(&payload), fixture_keys(&ce["payloadKeys"]));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn prose_accept_stays_out_of_the_feed_and_rolls_back_on_audit_failure() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        let proposed = agent_propose_scene_body_impl(
            &db,
            AgentProposeSceneBodyPayload {
                project_id: project_id.clone(),
                session_id: "prose-session".to_string(),
                scene_id: scene_id.clone(),
                proposed_content: "new prose".to_string(),
                mode: "append".to_string(),
                source_surface: "in-app-agent".to_string(),
                replace_from: None,
                replace_to: None,
            },
        )
        .expect("propose prose");
        let staging_id = proposed["stagingId"].as_str().expect("staging id");
        let payload = AgentProseStageIdPayload {
            request_id: Some("prose-accept-request".to_string()),
            project_id: project_id.clone(),
            session_id: "prose-session".to_string(),
            staging_id: staging_id.to_string(),
        };
        let accepted = agent_accept_prose_stage_impl(&db, payload.clone()).expect("accept prose");
        let mut retry = payload.clone();
        retry.session_id = "prose-session-after-restart".to_string();
        assert_eq!(
            agent_accept_prose_stage_impl(&db, retry).expect("idempotent accept retry"),
            accepted
        );
        db.with_conn(|conn| {
            let status: String = conn.query_row(
                "SELECT status FROM prose_staging WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![staging_id, project_id],
                |row| row.get(0),
            )?;
            assert_eq!(status, "accepted");
            let counts: (i64, i64, i64) = conn.query_row(
                "SELECT
                    (SELECT COUNT(*) FROM change_events WHERE op_type = 'prose.accept'),
                    (SELECT COUNT(*) FROM narrative_change_transactions),
                    (SELECT COUNT(*) FROM idempotency_requests
                      WHERE domain = 'agent_prose_accept')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(counts, (1, 0, 1));
            Ok(())
        })
        .expect("verify accepted staging audit");

        let second_proposed = agent_propose_scene_body_impl(
            &db,
            AgentProposeSceneBodyPayload {
                project_id: project_id.clone(),
                session_id: "prose-session".to_string(),
                scene_id,
                proposed_content: "another".to_string(),
                mode: "append".to_string(),
                source_surface: "in-app-agent".to_string(),
                replace_from: None,
                replace_to: None,
            },
        )
        .expect("propose rollback fixture");
        let second_staging_id = second_proposed["stagingId"]
            .as_str()
            .expect("second staging id")
            .to_string();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_prose_accept_audit
                   BEFORE INSERT ON change_events
                   BEGIN SELECT RAISE(ABORT, 'forced prose accept audit failure'); END;",
            )?;
            Ok(())
        })
        .expect("install audit failure trigger");
        let error = agent_accept_prose_stage_impl(
            &db,
            AgentProseStageIdPayload {
                request_id: Some("prose-accept-failure".to_string()),
                project_id: project_id.clone(),
                session_id: "prose-session".to_string(),
                staging_id: second_staging_id.clone(),
            },
        )
        .expect_err("audit failure must roll back staging acceptance");
        assert!(error
            .to_string()
            .contains("forced prose accept audit failure"));
        db.with_conn(|conn| {
            let status: String = conn.query_row(
                "SELECT status FROM prose_staging WHERE id = ?1 AND project_id = ?2",
                rusqlite::params![second_staging_id, project_id],
                |row| row.get(0),
            )?;
            assert_eq!(status, "proposed");
            Ok(())
        })
        .expect("verify staging rollback");
    }

    fn journal_row(
        entity_kind: &str,
        op_kind: &str,
    ) -> grimodex_core::undo_journal::UndoJournalRow {
        grimodex_core::undo_journal::UndoJournalRow {
            id: "j1".to_string(),
            project_id: "p1".to_string(),
            surface: "test".to_string(),
            entity_kind: entity_kind.to_string(),
            entity_id: "f1".to_string(),
            op_kind: op_kind.to_string(),
            before_json: None,
            after_json: None,
            base_version: 0,
            result_version: 1,
            change_event_uid: None,
        }
    }

    #[test]
    fn undo_journal_change_event_supports_foreshadow() {
        // Undoing a create emits a delete-shaped event; redo re-emits create.
        let (domain, entity_type, op_type, entity_id) =
            undo_journal_change_event(&journal_row("foreshadow", "create"), "undo").unwrap();
        assert_eq!(domain, "foreshadow");
        assert_eq!(entity_type, "foreshadow");
        assert_eq!(op_type, "foreshadow.delete");
        assert_eq!(entity_id, "f1");

        let (_, _, op_type, _) =
            undo_journal_change_event(&journal_row("foreshadow", "create"), "redo").unwrap();
        assert_eq!(op_type, "foreshadow.create");

        let (_, _, op_type, _) =
            undo_journal_change_event(&journal_row("foreshadow", "update"), "undo").unwrap();
        assert_eq!(op_type, "foreshadow.update");
    }

    #[test]
    fn undo_journal_change_event_preserves_event_association_operations() {
        let cases = [
            (
                json!({ "sceneId": "s1", "eventId": "e1", "linked": true }),
                "event.stamp",
            ),
            (
                json!({ "sceneId": "s1", "eventId": "e1", "linked": false }),
                "event.unstamp",
            ),
            (
                json!({
                    "causeEventId": "e1",
                    "effectEventId": "e2",
                    "linked": true
                }),
                "event.relation_add",
            ),
            (
                json!({
                    "causeEventId": "e1",
                    "effectEventId": "e2",
                    "linked": false
                }),
                "event.relation_remove",
            ),
            (
                json!({ "eventId": "e1", "participants": [], "version": 2 }),
                "event.participants",
            ),
        ];

        for (snapshot, expected) in cases {
            let mut row = journal_row("event", "update");
            row.before_json = Some(snapshot.to_string());
            let (_, _, op_type, _) = undo_journal_change_event(&row, "undo").unwrap();
            assert_eq!(op_type, expected);
        }
    }

    #[test]
    fn foreshadow_create_in_app_is_tracked() {
        let db = test_db();
        let project_id = insert_project(&db);

        let res = agent_foreshadow_create_impl(
            &db,
            AgentForeshadowCreatePayload {
                request_id: "foreshadow-create-roundtrip".to_string(),
                foreshadow_id: None,
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                title: "刻印の謎".to_string(),
                intent: Some("後段で回収".to_string()),
                notes: None,
                load_bearing: Some("critical".to_string()),
                secret: false,
            },
        )
        .unwrap();
        // camelCase AgentWriteResult shape (same contract codex/snippet return).
        let entity_id = res["entityId"].as_str().expect("entityId").to_string();
        assert!(res["undoJournalId"].as_str().is_some());
        assert!(res["changeEventUid"].as_str().is_some());

        db.with_conn(|conn| {
            let (title, secret): (String, i64) = conn.query_row(
                "SELECT title, secret FROM foreshadows WHERE id = ?1",
                rusqlite::params![entity_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(title, "刻印の謎");
            assert_eq!(secret, 0);
            let (domain, op_type, session): (String, String, String) = conn.query_row(
                "SELECT domain, op_type, session_id FROM change_events",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert_eq!(domain, "foreshadow");
            assert_eq!(op_type, "foreshadow.create");
            assert_eq!(session, "sess");
            let surface: String =
                conn.query_row("SELECT surface FROM undo_journal", [], |r| r.get(0))?;
            assert_eq!(surface, "in-app-agent");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn agent_foreshadow_create_retries_return_original_result_and_conflict() {
        let db = test_db();
        let project_id = insert_project(&db);
        let payload = AgentForeshadowCreatePayload {
            request_id: "agent-tool:foreshadow-request-1".to_string(),
            foreshadow_id: None,
            project_id,
            session_id: "sess".to_string(),
            title: "刻印の謎".to_string(),
            intent: Some("後段で回収".to_string()),
            notes: None,
            load_bearing: Some("critical".to_string()),
            secret: false,
        };
        let first = agent_foreshadow_create_impl(&db, payload.clone()).expect("first create");
        assert_ne!(first["entityId"], "agent-tool:foreshadow-request-1");
        assert_eq!(first["undoJournalId"], "agent-tool:foreshadow-request-1");
        let mut retry_payload = payload.clone();
        retry_payload.session_id = "sess-after-restart".to_string();
        let retry = agent_foreshadow_create_impl(&db, retry_payload)
            .expect("retry ignores recorder session");
        assert_eq!(retry, first);
        assert_eq!(table_count(&db, "foreshadows"), 1);
        assert_eq!(table_count(&db, "undo_journal"), 1);
        assert_eq!(table_count(&db, "change_events"), 1);
        assert_eq!(table_count(&db, "narrative_change_transactions"), 1);
        assert_eq!(table_count(&db, "narrative_change_events"), 1);

        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM foreshadows WHERE id = ?1",
                rusqlite::params![first["entityId"].as_str().expect("entity id")],
            )?;
            Ok(())
        })
        .unwrap();
        let deleted_retry =
            agent_foreshadow_create_impl(&db, payload.clone()).expect("deleted request replay");
        assert_eq!(deleted_retry, first);
        assert_eq!(table_count(&db, "foreshadows"), 0);

        let mut conflicting = payload;
        conflicting.title = "別の伏線".to_string();
        let error = agent_foreshadow_create_impl(&db, conflicting).expect_err("payload conflict");
        assert!(error
            .to_string()
            .contains("AGENT_FORESHADOW_CREATE_IDEMPOTENCY_CONFLICT"));
        assert_eq!(table_count(&db, "foreshadows"), 0);
    }

    #[test]
    fn foreshadow_create_payload_requires_request_identity() {
        let error = serde_json::from_value::<AgentForeshadowCreatePayload>(serde_json::json!({
            "foreshadowId": "f1",
            "projectId": "p1",
            "sessionId": "session",
            "title": "Created",
            "secret": true
        }))
        .expect_err("Native payload without requestId must be rejected");
        assert!(error.to_string().contains("requestId"), "{error}");
    }

    #[test]
    fn foreshadow_secret_writes_are_allowed_only_on_author_surfaces() {
        const SECRET_ERROR: &str =
            "secret is no longer supported: foreshadows cannot be hidden from the AI";
        let db = test_db();
        let project_id = insert_project(&db);
        let create_payload = |request_id: String, secret| AgentForeshadowCreatePayload {
            request_id,
            foreshadow_id: None,
            project_id: project_id.clone(),
            session_id: "session".to_string(),
            title: "Secret gate fixture".to_string(),
            intent: None,
            notes: None,
            load_bearing: None,
            secret,
        };
        let side_effect_counts = |db: &Database| {
            (
                table_count(db, "foreshadows"),
                table_count(db, "change_events"),
                table_count(db, "undo_journal"),
            )
        };
        let empty_counts = side_effect_counts(&db);

        for (index, surface) in [
            "mcp",
            "in-app-agent",
            "Manual",
            "MCP",
            "future-ai-surface",
            "",
        ]
        .into_iter()
        .enumerate()
        {
            let error = agent_foreshadow_create_with_surface_impl(
                &db,
                create_payload(format!("rejected-create-{index}"), true),
                surface,
            )
            .expect_err("only manual and import may create secret foreshadows");
            assert_eq!(error.to_string(), SECRET_ERROR, "surface {surface:?}");
            assert_eq!(side_effect_counts(&db), empty_counts);
        }

        let error = agent_foreshadow_create_impl(
            &db,
            create_payload("rejected-create-default-surface".to_string(), true),
        )
        .expect_err("an omitted surface defaults to the AI writer");
        assert_eq!(error.to_string(), SECRET_ERROR);
        assert_eq!(side_effect_counts(&db), empty_counts);

        let missing_secret = serde_json::json!({
            "requestId": "create-default-secret",
            "projectId": project_id,
            "sessionId": "session",
            "title": "Visible by default"
        });
        let payload: AgentForeshadowCreatePayload =
            serde_json::from_value(missing_secret).expect("missing secret is accepted");
        let created = agent_foreshadow_create_impl(&db, payload)
            .expect("AI can create without setting secret");
        let created_id = created["entityId"].as_str().expect("entity id");
        let created_secret: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT secret FROM foreshadows WHERE id = ?1",
                    [created_id],
                    |row| row.get(0),
                )?)
            })
            .expect("read default secret");
        assert_eq!(created_secret, 0);

        let explicit_false = agent_foreshadow_create_with_surface_impl(
            &db,
            create_payload("create-explicit-false".to_string(), false),
            "mcp",
        )
        .expect("AI can explicitly create a visible foreshadow");
        let explicit_false_secret: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT secret FROM foreshadows WHERE id = ?1",
                    [explicit_false["entityId"].as_str().expect("entity id")],
                    |row| row.get(0),
                )?)
            })
            .expect("read explicit false secret");
        assert_eq!(explicit_false_secret, 0);

        for surface in ["manual", "import"] {
            let created = agent_foreshadow_create_with_surface_impl(
                &db,
                create_payload(format!("author-create-{surface}"), true),
                surface,
            )
            .expect("author surfaces may create secret foreshadows");
            let foreshadow_id = created["entityId"].as_str().expect("entity id");
            let update = AgentForeshadowUpdatePayload {
                request_id: format!("author-update-{surface}"),
                project_id: project_id.clone(),
                session_id: "session".to_string(),
                foreshadow_id: foreshadow_id.to_string(),
                base_version: 0,
                title: None,
                intent: None,
                notes: None,
                load_bearing: None,
                payoff_confirmed: None,
                abandoned: None,
                secret: Some(true),
            };
            let request_id = update.request_id.clone();
            let updated = agent_foreshadow_update_with_request_impl(
                &db,
                update.clone(),
                &request_id,
                surface,
            )
            .expect("author surfaces may update secret foreshadows");
            assert_eq!(updated["version"], 1);
            let secret: i64 = db
                .with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT secret FROM foreshadows WHERE id = ?1",
                        [foreshadow_id],
                        |row| row.get(0),
                    )?)
                })
                .expect("read author secret");
            assert_eq!(secret, 1, "surface {surface}");
        }
    }

    #[test]
    fn foreshadow_update_secret_guard_precedes_idempotent_replay() {
        const SECRET_ERROR: &str =
            "secret is no longer supported: foreshadows cannot be hidden from the AI";
        let db = test_db();
        let project_id = insert_project(&db);
        let created = agent_foreshadow_create_impl(
            &db,
            AgentForeshadowCreatePayload {
                request_id: "update-secret-seed".to_string(),
                foreshadow_id: None,
                project_id: project_id.clone(),
                session_id: "session".to_string(),
                title: "Seed".to_string(),
                intent: None,
                notes: None,
                load_bearing: None,
                secret: false,
            },
        )
        .expect("create visible AI foreshadow");
        let foreshadow_id = created["entityId"].as_str().expect("entity id").to_string();
        db.with_conn(|conn| {
            // An AI-created foreshadow has no authority row, so a title update
            // would be read as a legacy human value. Own the field as the AI.
            let inserted = conn.execute(
                "INSERT OR REPLACE INTO narrative_field_authority
                    (project_id, entity_kind, entity_id, field_path, owner_kind,
                     explicit_lock, version, updated_at)
                 VALUES (?1, 'foreshadow', ?2, '/title', 'ai', 0, 1, 'fixture')",
                rusqlite::params![project_id, foreshadow_id],
            )?;
            assert_eq!(inserted, 1, "the AI owns the title field");
            Ok(())
        })
        .expect("authorize the title update for the AI retry fixture");
        let side_effect_counts = (
            table_count(&db, "foreshadows"),
            table_count(&db, "change_events"),
            table_count(&db, "undo_journal"),
        );
        for (surface_index, surface) in [
            "mcp",
            "in-app-agent",
            "Manual",
            "MCP",
            "future-ai-surface",
            "",
        ]
        .into_iter()
        .enumerate()
        {
            for secret in [true, false] {
                let request_id = format!("rejected-update-{surface_index}-{secret}");
                let error = agent_foreshadow_update_with_request_impl(
                    &db,
                    AgentForeshadowUpdatePayload {
                        request_id: request_id.clone(),
                        project_id: project_id.clone(),
                        session_id: "session".to_string(),
                        foreshadow_id: foreshadow_id.clone(),
                        base_version: -1,
                        title: None,
                        intent: None,
                        notes: None,
                        load_bearing: None,
                        payoff_confirmed: None,
                        abandoned: None,
                        secret: Some(secret),
                    },
                    &request_id,
                    surface,
                )
                .expect_err("AI surfaces reject any provided secret value");
                assert_eq!(error.to_string(), SECRET_ERROR, "surface {surface:?}");
                assert_eq!(
                    (
                        table_count(&db, "foreshadows"),
                        table_count(&db, "change_events"),
                        table_count(&db, "undo_journal"),
                    ),
                    side_effect_counts
                );
                let version: i64 = db
                    .with_conn(|conn| {
                        Ok(conn.query_row(
                            "SELECT version FROM foreshadows WHERE id = ?1",
                            [&foreshadow_id],
                            |row| row.get(0),
                        )?)
                    })
                    .expect("read rejected update version");
                assert_eq!(version, 0);
            }
        }
        let mut update = AgentForeshadowUpdatePayload {
            request_id: "foreshadow-update-secret-retry".to_string(),
            project_id,
            session_id: "session".to_string(),
            foreshadow_id: foreshadow_id.clone(),
            base_version: 0,
            title: Some("After".to_string()),
            intent: None,
            notes: None,
            load_bearing: None,
            payoff_confirmed: None,
            abandoned: None,
            secret: None,
        };
        let request_id = update.request_id.clone();
        agent_foreshadow_update_with_request_impl(&db, update.clone(), &request_id, "mcp")
            .expect("AI can update without secret");
        let side_effect_counts = (
            table_count(&db, "foreshadows"),
            table_count(&db, "change_events"),
            table_count(&db, "undo_journal"),
        );
        let version: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT version FROM foreshadows WHERE id = ?1",
                    [&foreshadow_id],
                    |row| row.get(0),
                )?)
            })
            .expect("read update version");
        assert_eq!(version, 1);

        update.secret = Some(false);
        let error =
            agent_foreshadow_update_with_request_impl(&db, update.clone(), &request_id, "mcp")
                .expect_err("secret-bearing retry is rejected before idempotency replay");
        assert_eq!(error.to_string(), SECRET_ERROR);
        assert_eq!(
            (
                table_count(&db, "foreshadows"),
                table_count(&db, "change_events"),
                table_count(&db, "undo_journal"),
            ),
            side_effect_counts
        );
        let final_version: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT version FROM foreshadows WHERE id = ?1",
                    [&foreshadow_id],
                    |row| row.get(0),
                )?)
            })
            .expect("read final update version");
        assert_eq!(final_version, 1);

        update.secret = Some(true);
        update.base_version = -1;
        let side_effect_counts = (
            table_count(&db, "foreshadows"),
            table_count(&db, "change_events"),
            table_count(&db, "undo_journal"),
        );
        let error = agent_foreshadow_update_impl(&db, update)
            .expect_err("default AI surface rejects secret before base_version validation");
        assert_eq!(error.to_string(), SECRET_ERROR);
        assert_eq!(
            (
                table_count(&db, "foreshadows"),
                table_count(&db, "change_events"),
                table_count(&db, "undo_journal"),
            ),
            side_effect_counts
        );
    }

    #[test]
    fn foreshadow_update_in_app_patches_and_tracks() {
        let db = test_db();
        let project_id = insert_project(&db);
        let foreshadow_id = insert_foreshadow_row(&db, &project_id);

        let result = agent_foreshadow_update_impl(
            &db,
            AgentForeshadowUpdatePayload {
                request_id: "foreshadow-update-roundtrip".to_string(),
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                foreshadow_id: foreshadow_id.clone(),
                base_version: 0,
                title: None,
                intent: None,
                notes: None,
                load_bearing: None,
                payoff_confirmed: Some(true),
                abandoned: None,
                secret: None,
            },
        )
        .unwrap();
        assert_eq!(result["version"], 1);
        let journal_id = result["undoJournalId"]
            .as_str()
            .expect("undo journal id")
            .to_string();

        db.with_conn(|conn| {
            let (payoff, version): (i64, i64) = conn.query_row(
                "SELECT payoff_confirmed, version FROM foreshadows WHERE id = ?1",
                rusqlite::params![foreshadow_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(payoff, 1);
            assert_eq!(version, 1);
            let (base_version, result_version): (i64, i64) = conn.query_row(
                "SELECT base_version, result_version FROM undo_journal",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!((base_version, result_version), (0, 1));
            let op_type: String =
                conn.query_row("SELECT op_type FROM change_events", [], |r| r.get(0))?;
            assert_eq!(op_type, "foreshadow.update");
            Ok(())
        })
        .unwrap();

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("undo foreshadow update");
        db.with_conn(|conn| {
            let (payoff, version): (i64, i64) = conn.query_row(
                "SELECT payoff_confirmed, version FROM foreshadows WHERE id = ?1",
                rusqlite::params![foreshadow_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!((payoff, version), (0, 2));
            Ok(())
        })
        .unwrap();

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo"))
            .expect("redo foreshadow update");
        db.with_conn(|conn| {
            let (payoff, version): (i64, i64) = conn.query_row(
                "SELECT payoff_confirmed, version FROM foreshadows WHERE id = ?1",
                rusqlite::params![foreshadow_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!((payoff, version), (1, 3));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn foreshadow_update_in_app_not_found_errors_and_writes_nothing() {
        let db = test_db();
        let project_id = insert_project(&db);

        let res = agent_foreshadow_update_impl(
            &db,
            AgentForeshadowUpdatePayload {
                request_id: "foreshadow-update-missing".to_string(),
                project_id,
                session_id: "sess".to_string(),
                foreshadow_id: "ghost".to_string(),
                base_version: 0,
                title: Some("x".to_string()),
                intent: None,
                notes: None,
                load_bearing: None,
                payoff_confirmed: None,
                abandoned: None,
                secret: None,
            },
        );
        assert!(res.is_err());
        db.with_conn(|conn| {
            let n: i64 = conn.query_row("SELECT COUNT(*) FROM change_events", [], |r| r.get(0))?;
            assert_eq!(n, 0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn foreshadow_update_request_replays_exact_receipt_and_rejects_payload_conflict() {
        let db = test_db();
        let project_id = insert_project(&db);
        let foreshadow_id = insert_foreshadow_row(&db, &project_id);
        let payload = AgentForeshadowUpdatePayload {
            request_id: "foreshadow-update-retry".to_string(),
            project_id,
            session_id: "session-before-restart".to_string(),
            foreshadow_id,
            base_version: 0,
            title: Some("Updated once".to_string()),
            intent: None,
            notes: None,
            load_bearing: None,
            payoff_confirmed: None,
            abandoned: None,
            secret: None,
        };

        let first = agent_foreshadow_update_impl(&db, payload.clone()).expect("first update");
        let counts_after_first = (
            table_count(&db, "undo_journal"),
            table_count(&db, "change_events"),
            table_count(&db, "narrative_change_transactions"),
            table_count(&db, "narrative_change_events"),
        );

        let mut retry = payload.clone();
        retry.session_id = "session-after-restart".to_string();
        let replay = agent_foreshadow_update_impl(&db, retry).expect("exact retry replay");
        assert_eq!(replay, first);
        assert_eq!(
            (
                table_count(&db, "undo_journal"),
                table_count(&db, "change_events"),
                table_count(&db, "narrative_change_transactions"),
                table_count(&db, "narrative_change_events"),
            ),
            counts_after_first
        );

        let mut conflicting = payload;
        conflicting.title = Some("Different payload".to_string());
        let error = agent_foreshadow_update_impl(&db, conflicting)
            .expect_err("request id payload conflict");
        assert!(
            error
                .to_string()
                .contains("AGENT_FORESHADOW_UPDATE_IDEMPOTENCY_CONFLICT"),
            "{error:#}"
        );
        assert_eq!(
            (
                table_count(&db, "undo_journal"),
                table_count(&db, "change_events"),
                table_count(&db, "narrative_change_transactions"),
                table_count(&db, "narrative_change_events"),
            ),
            counts_after_first
        );
    }

    #[test]
    fn foreshadow_update_payload_requires_request_identity() {
        let error = serde_json::from_value::<AgentForeshadowUpdatePayload>(serde_json::json!({
            "projectId": "p1",
            "sessionId": "session",
            "foreshadowId": "f1",
            "baseVersion": 0,
            "title": "Updated"
        }))
        .expect_err("Native payload without requestId must be rejected");
        assert!(error.to_string().contains("requestId"), "{error}");
    }

    fn insert_foreshadow_row(db: &Database, project_id: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp_millis();
        db.execute(
            "INSERT INTO foreshadows (id, project_id, title, payoff_confirmed, abandoned, secret, created_at, updated_at)
             VALUES (?, ?, 'Seed', 0, 0, 0, ?, ?)",
            &[
                Value::String(id.clone()),
                Value::String(project_id.to_string()),
                Value::Number(now.into()),
                Value::Number(now.into()),
            ],
            "run",
        )
        .expect("insert foreshadow");
        id
    }

    // ---- Chronicle (event) round-trip helpers -----------------------------

    fn insert_codex(db: &Database, project_id: &str, name: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO codex_entries
             (id, project_id, type, name, summary, content, version, created_at, updated_at)
             VALUES (?, ?, 'character', ?, '', '{}', 1, datetime('now'), datetime('now'))",
            &[
                Value::String(id.clone()),
                Value::String(project_id.to_string()),
                Value::String(name.to_string()),
            ],
            "run",
        )
        .expect("insert codex");
        id
    }

    fn undo_payload(
        project_id: &str,
        journal_id: &str,
        direction: &str,
    ) -> AgentUndoJournalPayload {
        AgentUndoJournalPayload {
            request_id: uuid::Uuid::new_v4().to_string(),
            project_id: project_id.to_string(),
            session_id: "sess".to_string(),
            journal_id: journal_id.to_string(),
            direction: direction.to_string(),
            authority_route: "history-replay".to_string(),
            origin: direction.to_string(),
            caller: "undo-redo-command".to_string(),
            controls: history_replay_controls(),
        }
    }

    fn history_replay_controls() -> Vec<String> {
        [
            "original-transaction",
            "journal-lineage",
            "typed-writer",
            "occ",
            "change-event",
            "change-feed",
        ]
        .into_iter()
        .map(str::to_string)
        .collect()
    }

    fn relation_payload(project_id: &str, cause: &str, effect: &str) -> AgentEventRelationPayload {
        AgentEventRelationPayload {
            request_id: uuid::Uuid::new_v4().to_string(),
            project_id: project_id.to_string(),
            session_id: "sess".to_string(),
            surface: None,
            cause_event_id: cause.to_string(),
            effect_event_id: effect.to_string(),
            expected: None,
        }
    }

    fn scene_payload(project_id: &str, scene_id: &str, event_id: &str) -> AgentSceneEventPayload {
        AgentSceneEventPayload {
            request_id: uuid::Uuid::new_v4().to_string(),
            project_id: project_id.to_string(),
            session_id: "sess".to_string(),
            surface: None,
            scene_id: scene_id.to_string(),
            event_id: event_id.to_string(),
            expected: None,
        }
    }

    fn batch_scene_payload(
        request_id: &str,
        project_id: &str,
        event_id: &str,
        scene_ids: Vec<String>,
    ) -> AgentSceneEventLinkBatchPayload {
        AgentSceneEventLinkBatchPayload {
            request_id: request_id.to_string(),
            project_id: project_id.to_string(),
            session_id: "sess".to_string(),
            surface: None,
            event_id: event_id.to_string(),
            scene_ids,
        }
    }

    fn empty_update(project_id: &str, event_id: &str) -> AgentEventUpdatePayload {
        AgentEventUpdatePayload {
            project_id: project_id.to_string(),
            session_id: "sess".to_string(),
            surface: None,
            event_id: event_id.to_string(),
            base_version: 1,
            title: None,
            note: None,
            detail: None,
            ordinal: None,
            primary_codex_id: None,
            lane_group: None,
            location_codex_id: None,
            start_time: None,
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            precision: None,
            kind: None,
            secret: None,
            reveal_scene_id: None,
            human_approval: None,
        }
    }

    fn empty_create(project_id: &str, title: &str) -> AgentEventCreatePayload {
        AgentEventCreatePayload {
            request_id: uuid::Uuid::new_v4().to_string(),
            event_id: None,
            project_id: project_id.to_string(),
            session_id: "sess".to_string(),
            surface: None,
            title: Some(title.to_string()),
            note: None,
            detail: None,
            ordinal: None,
            primary_codex_id: None,
            lane_group: None,
            location_codex_id: None,
            start_time: Some(0),
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            precision: None,
            kind: None,
            secret: None,
            reveal_scene_id: None,
            participant_codex_ids: None,
            scene_ids: None,
        }
    }

    /// Create an event and return (event_id, undo_journal_id).
    fn create_event(
        db: &Database,
        project_id: &str,
        title: &str,
        participants: Vec<String>,
        scenes: Vec<String>,
    ) -> (String, String) {
        let res = agent_event_create_impl(
            db,
            AgentEventCreatePayload {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: None,
                project_id: project_id.to_string(),
                session_id: "sess".to_string(),
                surface: None,
                title: Some(title.to_string()),
                note: None,
                detail: None,
                ordinal: None,
                primary_codex_id: None,
                lane_group: None,
                location_codex_id: None,
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                precision: None,
                kind: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: (!participants.is_empty()).then_some(participants),
                scene_ids: (!scenes.is_empty()).then_some(scenes),
            },
        )
        .expect("create event");
        (
            res["entityId"].as_str().expect("entityId").to_string(),
            res["undoJournalId"]
                .as_str()
                .expect("undoJournalId")
                .to_string(),
        )
    }

    #[test]
    fn event_and_association_payloads_require_request_identity() {
        assert!(serde_json::from_value::<AgentEventCreatePayload>(json!({
            "projectId": "project",
            "sessionId": "session"
        }))
        .is_err());
        assert!(serde_json::from_value::<AgentSceneEventPayload>(json!({
            "projectId": "project",
            "sessionId": "session",
            "sceneId": "scene",
            "eventId": "event"
        }))
        .is_err());
        assert!(serde_json::from_value::<AgentEventRelationPayload>(json!({
            "projectId": "project",
            "sessionId": "session",
            "causeEventId": "cause",
            "effectEventId": "effect"
        }))
        .is_err());

        let scene: AgentSceneEventPayload = serde_json::from_value(json!({
            "requestId": "scene",
            "projectId": "project",
            "sessionId": "session",
            "sceneId": "scene-id",
            "eventId": "event"
        }))
        .expect("scene expected state is optional");
        assert!(scene.expected.is_none());
        let relation: AgentEventRelationPayload = serde_json::from_value(json!({
            "requestId": "relation",
            "projectId": "project",
            "sessionId": "session",
            "causeEventId": "cause",
            "effectEventId": "effect",
            "expected": { "related": true, "causeVersion": 3, "effectVersion": 4 }
        }))
        .expect("relation expected uses camelCase fields");
        let relation_expected = relation.expected.expect("expected state");
        assert!(relation_expected.related);
        assert_eq!(relation_expected.cause_version, 3);
        assert_eq!(relation_expected.effect_version, 4);

        let db = test_db();
        let project_id = insert_project(&db);
        let mut create = empty_create(&project_id, "missing request");
        create.request_id.clear();
        assert!(agent_event_create_impl(&db, create)
            .expect_err("empty create request id")
            .to_string()
            .contains("requestId"));

        let mut link = scene_payload(&project_id, "scene", "event");
        link.request_id.clear();
        assert!(agent_scene_event_mutate_impl(&db, link, true)
            .expect_err("empty scene link request id")
            .to_string()
            .contains("requestId"));

        let mut relation = relation_payload(&project_id, "cause", "effect");
        relation.request_id.clear();
        assert!(agent_event_relation_mutate_impl(&db, relation, true)
            .expect_err("empty relation request id")
            .to_string()
            .contains("requestId"));
    }

    #[test]
    fn agent_event_create_appends_after_legacy_ordinals_and_replays_the_saved_ordinal() {
        for tail in ["a000000000000", "a000000000010"] {
            let db = test_db();
            let project = insert_project(&db);
            let other_project = insert_project(&db);
            let mut legacy = empty_create(&project, "Old event");
            legacy.ordinal = Some(tail.to_string());
            let legacy = agent_event_create_impl(&db, legacy).expect("save supplied ordinal");
            let legacy_id = legacy["entityId"].as_str().unwrap();
            let mut foreign = empty_create(&other_project, "Other project");
            foreign.ordinal = Some("b00".to_string());
            agent_event_create_impl(&db, foreign).expect("seed other project");

            let payload = empty_create(&project, "Appended event");
            let context = renderer_agent_context(&payload.request_id, "appended-agent-event");
            let created =
                agent_event_create_with_authority_impl(&db, payload.clone(), Some(context.clone()))
                    .expect("agent create");
            let event_id = created["entityId"].as_str().unwrap();
            let journal_id = created["undoJournalId"].as_str().unwrap();
            let snapshot_ordinal = |id| -> String {
                db.with_conn(|conn| {
                    Ok(collect_event_snapshot(conn, id)?["eventData"]["ordinal"]
                        .as_str()
                        .unwrap()
                        .to_string())
                })
                .unwrap()
            };
            let ordinal = snapshot_ordinal(event_id);
            assert_eq!(ordinal, "a1");
            assert!(ordinal.as_str() > tail);
            assert_eq!(snapshot_ordinal(legacy_id), tail);
            db.with_conn(|conn| {
                let journal_ordinal: String = conn.query_row(
                    "SELECT json_extract(after_json, '$.eventData.ordinal') FROM undo_journal WHERE id = ?1",
                    [journal_id],
                    |row| row.get(0),
                )?;
                assert_eq!(journal_ordinal, ordinal);
                Ok(())
            })
            .unwrap();
            assert_eq!(
                agent_event_create_with_authority_impl(&db, payload, Some(context))
                    .expect("same request replays after tail advanced"),
                created
            );
            assert_eq!(table_count(&db, "events"), 3);
            let second = agent_event_create_impl(&db, empty_create(&project, "Second append"))
                .expect("second append");
            assert_eq!(
                snapshot_ordinal(second["entityId"].as_str().unwrap()),
                "a2"
            );
            agent_undo_journal_impl(&db, undo_payload(&project, journal_id, "undo")).unwrap();
            let mut explicit = empty_create(&project, "Explicit ordinal");
            explicit.ordinal = Some("a9".to_string());
            agent_event_create_impl(&db, explicit).unwrap();
            agent_undo_journal_impl(&db, undo_payload(&project, journal_id, "redo")).unwrap();
            assert_eq!(snapshot_ordinal(event_id), ordinal);
        }
    }

    #[test]
    fn agent_event_create_succeeds_when_the_stored_tail_cannot_be_followed() {
        let db = test_db();
        let project = insert_project(&db);
        let mut unfollowable = empty_create(&project, "Old event");
        unfollowable.ordinal = Some("zz".to_string());
        agent_event_create_impl(&db, unfollowable).expect("save supplied ordinal");

        let created = agent_event_create_impl(&db, empty_create(&project, "Appended event"))
            .expect("create must not fail because of a stored key");
        let ordinal: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT ordinal FROM events WHERE id = ?1",
                    [created["entityId"].as_str().unwrap()],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(ordinal, "a0");
    }

    #[test]
    fn event_create_retries_return_original_result_and_conflict_on_payload_change() {
        let db = test_db();
        let project_id = insert_project(&db);
        let participant_a = insert_codex(&db, &project_id, "Alice");
        let participant_b = insert_codex(&db, &project_id, "Bob");
        let scene_a = insert_scene(&db, &project_id);
        let scene_b = insert_scene(&db, &project_id);
        let mut payload = empty_create(&project_id, "Arrival");
        payload.request_id = "agent-tool:event-request-1".to_string();
        payload.participant_codex_ids = Some(vec![
            participant_b.clone(),
            participant_a.clone(),
            participant_a.clone(),
        ]);
        payload.scene_ids = Some(vec![scene_b.clone(), scene_a.clone(), scene_a.clone()]);

        let first = agent_event_create_impl(&db, payload.clone()).expect("first create");
        assert_ne!(first["entityId"], "agent-tool:event-request-1");
        assert_eq!(first["undoJournalId"], "agent-tool:event-request-1");
        let mut retry_payload = payload.clone();
        retry_payload.session_id = "sess-after-restart".to_string();
        retry_payload.surface = Some("manual".to_string());
        retry_payload.ordinal = Some("a0".to_string());
        retry_payload.precision = Some("exact".to_string());
        retry_payload.kind = Some("generic".to_string());
        retry_payload.end_granularity = Some("none".to_string());
        retry_payload.secret = Some(false);
        retry_payload.reveal_scene_id = Some(String::new());
        retry_payload.participant_codex_ids = Some(vec![participant_a, participant_b]);
        retry_payload.scene_ids = Some(vec![scene_a, scene_b]);
        let retry = agent_event_create_impl(&db, retry_payload)
            .expect("retry canonicalizes defaults, provenance, and set-like inputs");
        assert_eq!(retry, first);
        assert_eq!(table_count(&db, "events"), 1);
        assert_eq!(table_count(&db, "undo_journal"), 1);
        assert_eq!(table_count(&db, "change_events"), 1);
        assert_eq!(table_count(&db, "narrative_change_transactions"), 1);
        assert_eq!(table_count(&db, "narrative_change_events"), 1);

        let mut conflicting = payload;
        conflicting.title = Some("Departure".to_string());
        let error = agent_event_create_impl(&db, conflicting).expect_err("payload conflict");
        assert!(error
            .to_string()
            .contains("AGENT_EVENT_CREATE_IDEMPOTENCY_CONFLICT"));
        assert_eq!(table_count(&db, "events"), 1);
    }

    #[test]
    fn event_secret_writes_are_rejected_on_all_surfaces() {
        const SECRET_ERROR: &str =
            "secret is no longer supported: events cannot be hidden from the AI";
        let db = test_db();
        let project_id = insert_project(&db);
        let side_effect_counts = |db: &Database| {
            (
                table_count(db, "events"),
                table_count(db, "change_events"),
                table_count(db, "undo_journal"),
            )
        };
        let event_secret = |event_id: &str| {
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT secret FROM events WHERE id = ?1",
                    rusqlite::params![event_id],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .expect("read event secret")
        };
        let surfaces = [
            Some("mcp"),
            Some("in-app-agent"),
            Some("manual"),
            Some("import"),
            None,
            Some("Manual"),
            Some("MCP"),
            Some("future-ai-surface"),
            Some(""),
        ];

        let empty_counts = side_effect_counts(&db);
        for surface in surfaces {
            let mut create = empty_create(&project_id, "Rejected secret create");
            create.surface = surface.map(str::to_string);
            create.secret = Some(true);
            let error = agent_event_create_impl(&db, create)
                .expect_err("no surface can create secret events");
            assert_eq!(error.to_string(), SECRET_ERROR, "surface {surface:?}");
            assert_eq!(
                side_effect_counts(&db),
                empty_counts,
                "rejected create must not write for surface {surface:?}"
            );
        }

        let mut create = empty_create(&project_id, "AI event");
        create.secret = None;
        let created = agent_event_create_impl(&db, create).expect("AI can create with no secret");
        let event_id = created["entityId"].as_str().expect("event id").to_string();
        assert_eq!(event_secret(&event_id), 0);
        let mut update = empty_update(&project_id, &event_id);
        update.title = Some("AI update".to_string());
        let updated = agent_event_update_impl(&db, update).expect("AI can update with no secret");
        assert_eq!(updated["version"], 2);
        assert_eq!(event_secret(&event_id), 0);

        let mut create = empty_create(&project_id, "False secret");
        create.surface = Some("in-app-agent".to_string());
        create.secret = Some(false);
        let created = agent_event_create_impl(&db, create).expect("false is a visible event");
        assert_eq!(
            event_secret(created["entityId"].as_str().expect("event id")),
            0
        );

        for surface in ["manual", "import"] {
            for secret in [Some(false), None] {
                let mut create = empty_create(&project_id, "Visible author event");
                create.surface = Some(surface.to_string());
                create.secret = secret;
                let created = agent_event_create_impl(&db, create)
                    .expect("manual and import surfaces may create visible events");
                assert_eq!(
                    event_secret(created["entityId"].as_str().expect("event id")),
                    0,
                    "surface {surface}, secret {secret:?}"
                );
            }
        }

        let mut update_seed = empty_create(&project_id, "AI-writable event");
        update_seed.surface = Some("manual".to_string());
        let update_seed = agent_event_create_impl(&db, update_seed)
            .expect("create event with author-owned field rows");
        let update_event_id = update_seed["entityId"]
            .as_str()
            .expect("event id")
            .to_string();
        db.with_conn(|conn| {
            for field_path in ["/title", "/secret"] {
                let updated = conn.execute(
                    "UPDATE narrative_field_authority
                        SET owner_kind = 'ai', explicit_lock = 0, updated_at = 'fixture'
                      WHERE project_id = ?1 AND entity_kind = 'event'
                        AND entity_id = ?2 AND field_path = ?3",
                    rusqlite::params![project_id, update_event_id, field_path],
                )?;
                assert_eq!(updated, 1, "the event has one {field_path} authority row");
            }
            Ok(())
        })
        .expect("authorize secret-field updates for the AI input-validation fixture");
        let update_counts = side_effect_counts(&db);
        let version = event_version(&db, &update_event_id);
        for surface in surfaces {
            for secret in [true, false] {
                let mut update = empty_update(&project_id, &update_event_id);
                update.surface = surface.map(str::to_string);
                update.base_version = version;
                update.title = Some("Rejected secret update".to_string());
                update.secret = Some(secret);
                let error = agent_event_update_impl(&db, update)
                    .expect_err("no surface can update secret");
                assert_eq!(error.to_string(), SECRET_ERROR, "surface {surface:?}");
                assert_eq!(event_version(&db, &update_event_id), version);
                assert_eq!(
                    event_title(&db, &update_event_id).as_deref(),
                    Some("AI-writable event")
                );
                assert_eq!(event_secret(&update_event_id), 0);
                assert_eq!(
                    side_effect_counts(&db),
                    update_counts,
                    "rejected update must not write for surface {surface:?}"
                );
            }
        }

    }

    #[test]
    fn event_update_secret_guard_precedes_idempotent_replay() {
        const SECRET_ERROR: &str =
            "secret is no longer supported: events cannot be hidden from the AI";
        let db = test_db();
        let project_id = insert_project(&db);
        let mut create = empty_create(&project_id, "Before");
        create.surface = Some("manual".to_string());
        let created = agent_event_create_impl(&db, create).expect("create the event as an author");
        let event_id = created["entityId"].as_str().expect("event id").to_string();
        db.with_conn(|conn| {
            let updated = conn.execute(
                "UPDATE narrative_field_authority
                    SET owner_kind = 'ai', explicit_lock = 0, updated_at = 'fixture'
                  WHERE project_id = ?1 AND entity_kind = 'event'
                    AND entity_id = ?2 AND field_path = '/title'",
                rusqlite::params![project_id, event_id],
            )?;
            assert_eq!(updated, 1, "the event has one title authority row");
            Ok(())
        })
        .expect("authorize the title update for this MCP retry fixture");
        let mut first = empty_update(&project_id, &event_id);
        first.surface = Some("mcp".to_string());
        first.title = Some("After".to_string());
        let request_id = "event-update-secret-retry";
        agent_event_update_with_request_impl(&db, first.clone(), Some(request_id), None)
            .expect("initial update without secret");

        let side_effect_counts = (
            table_count(&db, "events"),
            table_count(&db, "change_events"),
            table_count(&db, "undo_journal"),
        );
        first.secret = Some(true);
        let error = agent_event_update_with_request_impl(&db, first, Some(request_id), None)
            .expect_err("secret-bearing retry must be rejected before replay lookup");
        assert_eq!(error.to_string(), SECRET_ERROR);
        assert_eq!(event_version(&db, &event_id), 2);
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("After"));
        assert_eq!(
            (
                table_count(&db, "events"),
                table_count(&db, "change_events"),
                table_count(&db, "undo_journal"),
            ),
            side_effect_counts
        );
    }

    #[test]
    fn mcp_event_writer_preserves_legacy_secret_through_update_undo_redo() {
        let db = test_db();
        let project_id = insert_project(&db);
        let event_id = "legacy-secret-event";
        db.execute(
            "INSERT INTO events (id, project_id, title, secret, version)
             VALUES (?, ?, 'secret', 1, 1)",
            &[
                Value::String(event_id.to_string()),
                Value::String(project_id.clone()),
            ],
            "run",
        )
        .expect("seed a legacy secret event directly in SQL");
        seed_mcp_event_authority(&db, &project_id, event_id, &["/title"]);
        let mut update = empty_update(&project_id, event_id);
        update.surface = Some("mcp".to_string());
        update.title = Some("updated secret".to_string());
        assert_eq!(event_secret(&db, event_id), 1);
        let updated = agent_event_update_with_request_impl(
            &db,
            update,
            Some("mcp-secret-event-update"),
            None,
        )
        .expect("MCP can update a secret event");
        let journal_id = updated["undoJournalId"].as_str().expect("update journal");
        assert_eq!(
            event_title(&db, event_id).as_deref(),
            Some("updated secret")
        );
        assert_eq!(event_secret(&db, event_id), 1);

        agent_undo_journal_impl(&db, undo_payload(&project_id, journal_id, "undo"))
            .expect("undo the title update");
        assert_eq!(event_title(&db, event_id).as_deref(), Some("secret"));
        assert_eq!(event_secret(&db, event_id), 1);

        agent_undo_journal_impl(&db, undo_payload(&project_id, journal_id, "redo"))
            .expect("redo the title update");
        assert_eq!(
            event_title(&db, event_id).as_deref(),
            Some("updated secret")
        );
        assert_eq!(event_secret(&db, event_id), 1);
    }

    #[test]
    fn mcp_event_empty_update_is_rejected_without_promoting_legacy_fields() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "Legacy MCP event", vec![], vec![]);
        let mut update = empty_update(&project_id, &event_id);
        update.surface = Some("mcp".to_string());

        let error =
            agent_event_update_with_request_impl(&db, update, Some("mcp-empty-event-update"), None)
                .expect_err("MCP empty event updates must not create an ownership claim");
        assert!(error.to_string().contains("NEX_EVENT_UPDATE_NO_CHANGE"));
        assert_eq!(event_version(&db, &event_id), 1);
        assert_eq!(
            event_title(&db, &event_id).as_deref(),
            Some("Legacy MCP event")
        );
        assert_eq!(table_count(&db, "narrative_field_authority"), 0);
    }

    #[test]
    fn event_update_without_approval_keeps_the_previous_request_hash() {
        let payload: AgentEventUpdatePayload = serde_json::from_value(json!({
            "projectId": "project", "sessionId": "sess", "surface": "mcp",
            "eventId": "event", "baseVersion": 1, "title": "after",
        }))
        .unwrap();
        assert_eq!(
            event_update_request_hash(&payload).unwrap(),
            "24d6ae98461547145cdc4f9f2371048508cec3c8734861ec28da3c101d62ff61"
        );
    }

    pub(crate) fn event_update_state(
        db: &Database,
        event_id: &str,
    ) -> (Value, Vec<String>, [i64; 4]) {
        let (event, authority) = db
            .with_conn(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT json_array(field_path, owner_kind, explicit_lock, version, updated_at)
                       FROM narrative_field_authority
                      WHERE entity_kind = 'event' AND entity_id = ?1 ORDER BY field_path",
                )?;
                let rows = stmt
                    .query_map([event_id], |row| row.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                Ok((collect_event_snapshot(conn, event_id)?, rows))
            })
            .unwrap();
        let counts = [
            "undo_journal",
            "change_events",
            "narrative_change_transactions",
            "idempotency_requests",
        ]
        .map(|table| table_count(db, table));
        (event, authority, counts)
    }

    pub(crate) fn write_event_update_for_preview_test(
        db: &Database,
        payload: AgentEventUpdatePayload,
        request_id: &str,
        approval_enabled: bool,
    ) -> anyhow::Result<Value> {
        agent_event_update_with_request_and_authority_impl(
            db,
            payload,
            Some(request_id),
            Some(renderer_agent_context(request_id, "preview-test:event")),
            None,
            approval_enabled,
        )
    }

    fn update_with_probe_approval(
        db: &Database,
        mut payload: AgentEventUpdatePayload,
        tool_call_id: &str,
    ) -> AgentEventUpdatePayload {
        use crate::agent_event_write_probe::{agent_event_write_probe, AgentEventWriteProbeResult};

        let mut effective = serde_json::to_value(&payload).unwrap();
        effective
            .as_object_mut()
            .unwrap()
            .retain(|_, value| !value.is_null());
        let AgentEventWriteProbeResult::NeedsApproval {
            approval_fields,
            event_version,
            event_fingerprint,
            ..
        } = agent_event_write_probe(
            db,
            json!({"projectId": payload.project_id, "eventId": payload.event_id,
                   "tool": "update_event", "payload": effective}),
        )
        else {
            panic!("expected an approval from the probe");
        };
        payload.human_approval = Some(AgentEventUpdateApproval {
            approval_id: "approval".into(),
            operation: "event.update".into(),
            project_id: payload.project_id.clone(),
            event_id: payload.event_id.clone(),
            approved_paths: approval_fields,
            event_version,
            event_fingerprint,
            tool_call_id: tool_call_id.into(),
            approved_at: 1_700_000_000_000,
        });
        payload
    }

    #[test]
    fn event_update_mcp_surface_alone_does_not_grant_override() {
        let db = test_db();
        let project = insert_project(&db);
        let (event, _) = create_event(&db, &project, "Before", vec![], vec![]);
        let mut payload = empty_update(&project, &event);
        payload.surface = Some("mcp".into());
        payload.title = Some("Denied".into());
        let before = event_update_state(&db, &event);
        for result in [
            agent_event_update_impl(&db, payload.clone()),
            agent_event_update_with_authority_impl(
                &db,
                payload,
                renderer_agent_context("mcp-surface", "mcp-surface:event"),
            ),
        ] {
            assert!(result
                .unwrap_err()
                .to_string()
                .contains("NEX_FIELD_AUTHORITY_DENIED"));
            assert_eq!(event_update_state(&db, &event), before);
        }
    }

    #[test]
    fn event_update_legacy_date_repair_is_system_owned_and_excluded_from_approval() {
        let db = test_db();
        let project = insert_project(&db);
        let event = "legacy";
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO events (id, project_id, title, start_granularity, precision, version)
                 VALUES (?1, ?2, 'Before', 'none', 'exact', 1)",
                rusqlite::params![event, project],
            )?;
            conn.execute(
                "INSERT INTO narrative_field_authority
                    (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
                 VALUES (?1, 'event', ?2, '/precision', 'human', 'fixture')",
                rusqlite::params![project, event],
            )?;
            Ok(())
        })
        .unwrap();

        let mut payload = empty_update(&project, event);
        payload.title = Some("After".into());
        let payload = update_with_probe_approval(&db, payload, "repair-title:tool");
        assert_eq!(
            payload.human_approval.as_ref().unwrap().approved_paths,
            vec![AgentEventWriteProbeField {
                event_id: event.into(),
                path: "/title".into(),
            }]
        );
        agent_event_update_with_request_and_authority_impl(
            &db,
            payload,
            Some("repair-title"),
            Some(renderer_agent_context("repair-title", "repair-title:event")),
            None,
            true,
        )
        .unwrap();

        assert_eq!(event_title(&db, event).as_deref(), Some("After"));
        assert_eq!(event_start(&db, event), Some(0));
        db.with_conn(|conn| {
            for path in crate::narrative_extraction::TEMPORAL_FIELD_PATHS {
                let owner: String = conn.query_row(
                    "SELECT owner_kind FROM narrative_field_authority
                      WHERE project_id = ?1 AND entity_kind = 'event' AND entity_id = ?2
                        AND field_path = ?3",
                    rusqlite::params![project, event, path],
                    |row| row.get(0),
                )?;
                assert_eq!(owner, "system", "{path}");
            }
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn event_update_approval_records_human_ownership_and_audit_evidence() {
        let db = test_db();
        let project = insert_project(&db);
        let (event, _) = create_event(&db, &project, "Before", vec![], vec![]);
        let scene = insert_scene(&db, &project);
        let mut payload = empty_update(&project, &event);
        payload.title = Some("After".into());
        payload.reveal_scene_id = Some(scene.clone());
        // The legacy title has no authority row and the reveal field has no old value.
        let before = event_update_state(&db, &event);
        assert!(before.1.is_empty());
        let context = renderer_agent_context("approved", "approved:event");
        assert!(
            agent_event_update_with_authority_impl(&db, payload.clone(), context.clone())
                .unwrap_err()
                .to_string()
                .contains("NEX_FIELD_AUTHORITY_DENIED")
        );
        assert_eq!(event_update_state(&db, &event), before);

        let payload = update_with_probe_approval(&db, payload, "approved:tool");
        let wire = serde_json::to_value(payload).unwrap();
        assert_eq!(wire["humanApproval"]["toolCallId"], "approved:tool");
        let payload: AgentEventUpdatePayload = serde_json::from_value(wire).unwrap();
        let approval = payload.human_approval.as_ref().unwrap();
        let expected_evidence = json!({
            "approvalId": "approval", "approvedPaths": approval.approved_paths,
            "approvedAt": approval.approved_at, "eventFingerprint": approval.event_fingerprint,
            "eventVersion": 1,
        });
        let result = agent_event_update_with_request_and_authority_impl(
            &db,
            payload,
            Some("approved"),
            Some(context),
            None,
            true,
        )
        .unwrap();
        assert_eq!(result["version"], 2);
        assert_eq!(event_title(&db, &event).as_deref(), Some("After"));
        assert_eq!(event_scalar_references(&db, &event).2, Some(scene));
        db.with_conn(|conn| {
            for path in ["/title", "/revealSceneId"] {
                assert!(
                    agent_field_access(conn, &project, "event", &event, path, false)?
                        == AgentFieldAccess::Human
                );
            }
            let audit: String = conn.query_row(
                "SELECT payload FROM change_events WHERE event_uid = 'approved:event'",
                [],
                |row| row.get(0),
            )?;
            let audit: Value = serde_json::from_str(&audit)?;
            assert_eq!(
                audit["authorityEvidence"]["humanApproval"],
                expected_evidence
            );
            // 承認の記録は、N-API の経路と同じ「文脈から作る authorityEvidence」に載る。
            // その段は affectedAuthorityPaths を持たない（この変更の前からの形）。
            assert_eq!(
                audit["authorityEvidence"]["authorityRoute"],
                json!("interactive-agent-command")
            );
            Ok(())
        })
        .unwrap();

        let mut clear = empty_update(&project, &event);
        clear.base_version = 2;
        clear.reveal_scene_id = Some(String::new());
        let context = renderer_agent_context("clear", "clear:event");
        let before = event_update_state(&db, &event);
        assert!(
            agent_event_update_with_authority_impl(&db, clear.clone(), context.clone())
                .unwrap_err()
                .to_string()
                .contains("NEX_FIELD_AUTHORITY_DENIED")
        );
        assert_eq!(event_update_state(&db, &event), before);
        let clear = update_with_probe_approval(&db, clear, "clear:tool");
        agent_event_update_with_request_and_authority_impl(
            &db,
            clear,
            Some("clear"),
            Some(context),
            None,
            true,
        )
        .unwrap();
        assert_eq!(event_scalar_references(&db, &event).2, None);
    }

    #[test]
    fn event_update_rejects_invalid_approvals_without_writing() {
        let db = test_db();
        let project = insert_project(&db);
        let mut seed = empty_create(&project, "Before");
        seed.note = Some("Author note".into());
        let created = agent_event_create_impl(&db, seed).unwrap();
        let event = created["entityId"].as_str().unwrap();
        let mut original = empty_update(&project, event);
        original.title = Some("After".into());
        let original = update_with_probe_approval(&db, original, "approval-check:tool");
        let context = renderer_agent_context("approval-check", "approval-check:event");
        let before = event_update_state(&db, event);
        let closed = agent_event_update_with_authority_impl(&db, original.clone(), context.clone())
            .unwrap_err()
            .to_string();
        assert!(closed.contains("NEX_FIELD_AUTHORITY_DENIED") && closed.contains("closed"));
        assert_eq!(event_update_state(&db, event), before);

        for case in [
            "base version",
            "approval version",
            "fingerprint",
            "tool",
            "project",
            "event",
            "operation",
            "outside approval",
            "approval field identity",
            "no change",
        ] {
            let mut payload = original.clone();
            let approval = payload.human_approval.as_mut().unwrap();
            match case {
                "base version" => payload.base_version += 1,
                "approval version" => approval.event_version += 1,
                "fingerprint" => approval.event_fingerprint = "other snapshot".into(),
                "tool" => approval.tool_call_id = "other tool".into(),
                "project" => approval.project_id = "other project".into(),
                "event" => approval.event_id = "other event".into(),
                "operation" => approval.operation = "event.delete".into(),
                "outside approval" => payload.note = Some("Changed without approval".into()),
                "approval field identity" => approval.approved_paths[0].event_id = "other".into(),
                "no change" => payload.title = Some("Before".into()),
                _ => unreachable!(),
            }
            let expected = match case {
                "base version" | "approval version" | "fingerprint" => "NEX_APPROVAL_STALE",
                _ => "NEX_FIELD_AUTHORITY_DENIED",
            };
            let error = agent_event_update_with_request_and_authority_impl(
                &db,
                payload,
                Some("approval-check"),
                Some(context.clone()),
                None,
                true,
            )
            .unwrap_err();
            assert!(error.to_string().contains(expected), "{case}: {error}");
            assert_eq!(event_update_state(&db, event), before, "{case}");
        }
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_field_authority
                    (project_id, entity_kind, entity_id, field_path, owner_kind, explicit_lock, updated_at)
                 VALUES (?1, 'event', ?2, '/title', 'human', 1, 'locked-after-probe')",
                rusqlite::params![project, event],
            )?;
            Ok(())
        }).unwrap();
        let before = event_update_state(&db, event);
        let error = agent_event_update_with_request_and_authority_impl(
            &db,
            original,
            Some("approval-check"),
            Some(context),
            None,
            true,
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("NEX_FIELD_AUTHORITY_DENIED") && error.contains("locked"));
        assert_eq!(event_update_state(&db, event), before);
    }

    #[test]
    fn event_update_ai_and_mcp_skip_equal_fields_and_replay_before_no_change() {
        for is_mcp in [false, true] {
            let db = test_db();
            let project = insert_project(&db);
            let (event, _) = create_event(&db, &project, "Same title", vec![], vec![]);
            let mut payload = empty_update(&project, &event);
            payload.title = Some("Same title".into());
            let write = |mut payload: AgentEventUpdatePayload, request_id: &str| {
                if is_mcp {
                    payload.surface = Some("mcp".into());
                    agent_event_update_with_request_impl(&db, payload, Some(request_id), None)
                } else {
                    let context = renderer_agent_context(request_id, request_id);
                    agent_event_update_with_authority_impl(&db, payload, context)
                }
            };
            let before = event_update_state(&db, &event);
            for patch in [empty_update(&project, &event), payload.clone()] {
                let error = write(patch, "no-change").unwrap_err().to_string();
                assert!(error.contains("NEX_EVENT_UPDATE_NO_CHANGE"), "{error}");
                assert_eq!(event_update_state(&db, &event), before);
            }
            payload.note = Some("AI note".into());
            let first = write(payload.clone(), "changed").unwrap();
            let after = event_update_state(&db, &event);
            assert_eq!(after.1.len(), 1);
            let owner: Value = serde_json::from_str(&after.1[0]).unwrap();
            assert_eq!(owner[0], "/note");
            assert_eq!(owner[1], "ai");
            assert_eq!(write(payload.clone(), "changed").unwrap(), first);
            assert_eq!(event_update_state(&db, &event), after);
            payload.base_version = 2;
            let error = write(payload, "after").unwrap_err().to_string();
            assert!(error.contains("NEX_EVENT_UPDATE_NO_CHANGE"), "{error}");
            assert_eq!(event_update_state(&db, &event), after);
        }
    }

    #[test]
    fn event_update_non_agent_routes_keep_equal_value_writes() {
        for (route, caller, origin) in [
            ("human-direct", "human-ui", NarrativeChangeOrigin::Human),
            // history-replay の Undo はこの writer では変更記録の連続性の検査で拒まれる
            // （この変更の前から。画面の元に戻すは undo journal の適用を使う）。
            (
                "history-replay",
                "history-controller",
                NarrativeChangeOrigin::Redo,
            ),
            (
                "import-apply",
                "import-session",
                NarrativeChangeOrigin::Import,
            ),
            (
                "restore-or-migration",
                "migration-runner",
                NarrativeChangeOrigin::Migration,
            ),
        ] {
            let db = test_db();
            let project = insert_project(&db);
            let (event, journal) = create_event(&db, &project, "Same title", vec![], vec![]);
            let mut context = renderer_agent_context("same", "same:event");
            (context.authority_route, context.caller, context.controls) =
                renderer_authority_fields(route, caller);
            context.origin = origin;
            context.provenance = None;
            if route == "history-replay" {
                context.original_transaction_id = db
                    .with_conn(|conn| transaction_id_for_undo_journal(conn, &project, &journal))
                    .unwrap();
                context.undo_journal_id = Some(journal);
            }
            let before = event_update_state(&db, &event);
            let mut payload = empty_update(&project, &event);
            payload.title = Some("Same title".into());
            let result = agent_event_update_with_authority_impl(&db, payload, context)
                .unwrap_or_else(|error| panic!("{route}: {error}"));
            let after = event_update_state(&db, &event);
            assert_eq!(result["version"], 2, "{route}");
            assert_eq!(after.0["eventData"]["version"], 2, "{route}");
            assert_eq!(after.0["eventData"]["title"], "Same title", "{route}");
            assert_eq!(after.2, before.2.map(|count| count + 1), "{route}");
            if route == "history-replay" {
                db.with_conn(|conn| {
                    let (cause_kind, before_version, after_version): (String, i64, i64) = conn
                        .query_row(
                            "SELECT t.cause_kind, e.before_version, e.after_version
                               FROM narrative_change_events e
                               JOIN narrative_change_transactions t ON t.id = e.transaction_id
                              WHERE e.project_id = ?1 AND e.canonical_change_event_uid = 'same:event'",
                            [&project],
                            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                        )?;
                    assert_eq!(
                        (cause_kind.as_str(), before_version, after_version),
                        (origin.as_str(), 1, 2)
                    );
                    Ok(())
                })
                .unwrap();
            }
        }
    }

    #[test]
    fn event_non_create_request_ids_replay_before_entity_and_occ_checks() {
        let db = test_db();
        let project_id = insert_project(&db);
        let participant = insert_codex(&db, &project_id, "Participant");
        let (update_event_id, _) = create_event(&db, &project_id, "Before", vec![], vec![]);
        let mut update = empty_update(&project_id, &update_event_id);
        update.title = Some("After".to_string());
        let first_update = agent_event_update_with_request_impl(
            &db,
            update.clone(),
            Some("event-update-retry"),
            None,
        )
        .expect("update");
        let mut update_retry = update;
        update_retry.session_id = "session-after-restart".to_string();
        let replay_update = agent_event_update_with_request_impl(
            &db,
            update_retry,
            Some("event-update-retry"),
            None,
        )
        .expect("stale update retry");
        assert_eq!(replay_update, first_update);

        let participants = AgentEventParticipantsPayload {
            project_id: project_id.clone(),
            session_id: "session-before-restart".to_string(),
            surface: None,
            event_id: update_event_id.clone(),
            base_version: 2,
            codex_entry_ids: vec![participant],
            participant_roles: None,
        };
        let first_participants = agent_event_set_participants_with_request_impl(
            &db,
            participants.clone(),
            Some("event-participants-retry"),
        )
        .expect("participants");
        let mut participants_retry = participants;
        participants_retry.session_id = "session-after-restart".to_string();
        let replay_participants = agent_event_set_participants_with_request_impl(
            &db,
            participants_retry,
            Some("event-participants-retry"),
        )
        .expect("stale participant retry");
        assert_eq!(replay_participants, first_participants);

        let (delete_event_id, _) = create_event(&db, &project_id, "Delete", vec![], vec![]);
        let delete = AgentEventIdPayload {
            project_id: project_id.clone(),
            session_id: "session-before-restart".to_string(),
            surface: None,
            event_id: delete_event_id,
            base_version: 1,
            expected: None,
        };
        let first_delete =
            agent_event_delete_with_request_impl(&db, delete.clone(), Some("event-delete-retry"))
                .expect("delete");
        let mut delete_retry = delete;
        delete_retry.session_id = "session-after-restart".to_string();
        let replay_delete =
            agent_event_delete_with_request_impl(&db, delete_retry, Some("event-delete-retry"))
                .expect("retry after entity deletion");
        assert_eq!(replay_delete, first_delete);

        db.with_conn(|conn| {
            for (domain, request_id) in [
                ("agent_event_update", "event-update-retry"),
                ("agent_event_participants", "event-participants-retry"),
                ("agent_event_delete", "event-delete-retry"),
            ] {
                let count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM idempotency_requests
                      WHERE domain = ?1 AND request_id = ?2",
                    rusqlite::params![domain, request_id],
                    |row| row.get(0),
                )?;
                assert_eq!(count, 1, "duplicate receipt for {domain}");
            }
            Ok(())
        })
        .expect("inspect event retry receipts");
    }

    #[test]
    fn mcp_replay_rejects_non_mcp_idempotent_receipts_without_writes() {
        let db = test_db();
        let project_id = insert_project(&db);
        let counts = || {
            (
                table_count(&db, "codex_entries"),
                table_count(&db, "events"),
                table_count(&db, "idempotency_requests"),
                table_count(&db, "undo_journal"),
                table_count(&db, "change_events"),
            )
        };
        let assert_conflict = |result: anyhow::Result<Value>, marker: &str, before| {
            let error = format!("{:#}", result.expect_err("cross-surface replay must conflict"));
            assert!(
                error.contains(&format!("{marker}: request id reused with different payload")),
                "{error}"
            );
            assert_eq!(counts(), before);
        };

        let codex_id = "surface-codex-update";
        tracked_codex_create(&db, &project_id, codex_id, "Before", 3);
        let mut codex_update = tracked_codex_update_payload(&project_id, codex_id, 1, "After", 6);
        codex_update.surface = Some("manual".to_string());
        agent_codex_update_with_request_impl(
            &db,
            codex_update.clone(),
            Some("surface-codex-update-request"),
            None,
        )
        .expect("manual Codex update");
        let before = counts();
        let version = codex_root_and_spans(&db, codex_id)["version"].as_i64();
        codex_update.surface = Some("mcp".to_string());
        assert_conflict(
            agent_codex_update_with_request_impl(
                &db,
                codex_update,
                Some("surface-codex-update-request"),
                None,
            ),
            "AGENT_CODEX_UPDATE_IDEMPOTENCY_CONFLICT",
            before,
        );
        assert_eq!(codex_root_and_spans(&db, codex_id)["version"].as_i64(), version);

        let mut update_seed = empty_create(&project_id, "Update");
        update_seed.surface = Some("manual".to_string());
        let update_seed = agent_event_create_impl(&db, update_seed).expect("manual event create");
        let update_event = update_seed["entityId"].as_str().expect("event id").to_string();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_field_authority
                    SET owner_kind = 'ai', explicit_lock = 0, updated_at = 'fixture'
                  WHERE project_id = ?1 AND entity_kind = 'event'
                    AND entity_id = ?2 AND field_path = '/title'",
                rusqlite::params![project_id, update_event],
            )?;
            Ok(())
        })
        .expect("authorize the application AI title update");
        let mut update = empty_update(&project_id, &update_event);
        update.surface = Some("in-app-agent".to_string());
        update.title = Some("After".to_string());
        agent_event_update_with_request_impl(
            &db,
            update.clone(),
            Some("surface-event-update"),
            None,
        )
        .expect("in-app event update");
        let before = counts();
        let version = event_version(&db, &update_event);
        update.surface = Some("mcp".to_string());
        assert_conflict(
            agent_event_update_with_request_impl(&db, update, Some("surface-event-update"), None),
            "AGENT_EVENT_UPDATE_IDEMPOTENCY_CONFLICT",
            before,
        );
        assert_eq!(event_version(&db, &update_event), version);

        let participant = insert_codex(&db, &project_id, "Participant");
        let (participants_event, _) =
            create_event(&db, &project_id, "Participants", vec![], vec![]);
        let mut participants = AgentEventParticipantsPayload {
            project_id: project_id.clone(),
            session_id: "session".to_string(),
            surface: Some("manual".to_string()),
            event_id: participants_event.clone(),
            base_version: 1,
            codex_entry_ids: vec![participant],
            participant_roles: None,
        };
        agent_event_set_participants_with_request_impl(
            &db,
            participants.clone(),
            Some("surface-event-participants"),
        )
        .expect("manual participant update");
        let before = counts();
        let version = event_version(&db, &participants_event);
        participants.surface = Some("mcp".to_string());
        assert_conflict(
            agent_event_set_participants_with_request_impl(
                &db,
                participants,
                Some("surface-event-participants"),
            ),
            "AGENT_EVENT_PARTICIPANTS_IDEMPOTENCY_CONFLICT",
            before,
        );
        assert_eq!(event_version(&db, &participants_event), version);

        let participant = insert_codex(&db, &project_id, "MCP participant");
        let (mcp_participants_event, _) =
            create_event(&db, &project_id, "MCP participants", vec![], vec![]);
        let mcp_participants = AgentEventParticipantsPayload {
            project_id: project_id.clone(),
            session_id: "session".to_string(),
            surface: Some("mcp".to_string()),
            event_id: mcp_participants_event.clone(),
            base_version: 1,
            codex_entry_ids: vec![participant],
            participant_roles: None,
        };
        let first = agent_event_set_participants_with_request_impl(
            &db,
            mcp_participants.clone(),
            Some("surface-mcp-event-participants"),
        )
        .expect("MCP participant update");
        let before = counts();
        let replay = agent_event_set_participants_with_request_impl(
            &db,
            mcp_participants,
            Some("surface-mcp-event-participants"),
        )
        .expect("MCP participant retry");
        assert_eq!(replay, first);
        assert_eq!(counts(), before);

        let (delete_event, _) = create_event(&db, &project_id, "Delete", vec![], vec![]);
        let mut delete = AgentEventIdPayload {
            project_id: project_id.clone(),
            session_id: "session".to_string(),
            surface: Some("manual".to_string()),
            event_id: delete_event.clone(),
            base_version: 1,
            expected: None,
        };
        agent_event_delete_with_request_impl(&db, delete.clone(), Some("surface-event-delete"))
            .expect("manual event delete");
        let before = counts();
        delete.surface = Some("mcp".to_string());
        assert_conflict(
            agent_event_delete_with_request_impl(&db, delete, Some("surface-event-delete")),
            "AGENT_EVENT_DELETE_IDEMPOTENCY_CONFLICT",
            before,
        );
        let deleted: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM events WHERE id = ?1",
                    [&delete_event],
                    |row| row.get(0),
                )?)
            })
            .expect("check deleted event");
        assert_eq!(deleted, 0);

        let mut mcp_delete_seed = empty_create(&project_id, "MCP delete");
        mcp_delete_seed.surface = Some("manual".to_string());
        let mcp_delete_seed =
            agent_event_create_impl(&db, mcp_delete_seed).expect("manual event create");
        let mcp_delete_event = mcp_delete_seed["entityId"]
            .as_str()
            .expect("event id")
            .to_string();
        db.with_conn(|conn| {
            let updated = conn.execute(
                "UPDATE narrative_field_authority
                    SET owner_kind = 'ai', explicit_lock = 0, updated_at = 'fixture'
                  WHERE project_id = ?1 AND entity_kind = 'event' AND entity_id = ?2",
                rusqlite::params![project_id, mcp_delete_event],
            )?;
            assert!(updated > 0, "manual event has field authority rows");
            Ok(())
        })
        .expect("authorize MCP event delete");
        let mcp_delete = AgentEventIdPayload {
            project_id: project_id.clone(),
            session_id: "session".to_string(),
            surface: Some("mcp".to_string()),
            event_id: mcp_delete_event,
            base_version: 1,
            expected: None,
        };
        let first = agent_event_delete_with_request_impl(
            &db,
            mcp_delete.clone(),
            Some("surface-mcp-event-delete"),
        )
        .expect("MCP event delete");
        let before = counts();
        let replay = agent_event_delete_with_request_impl(
            &db,
            mcp_delete,
            Some("surface-mcp-event-delete"),
        )
        .expect("MCP event delete retry");
        assert_eq!(replay, first);
        assert_eq!(counts(), before);

        let mut pruned_seed = empty_create(&project_id, "Pruned");
        pruned_seed.surface = Some("manual".to_string());
        let pruned_seed = agent_event_create_impl(&db, pruned_seed).expect("manual event create");
        let pruned_event = pruned_seed["entityId"].as_str().expect("event id").to_string();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_field_authority
                    SET owner_kind = 'ai', explicit_lock = 0, updated_at = 'fixture'
                  WHERE project_id = ?1 AND entity_kind = 'event'
                    AND entity_id = ?2 AND field_path = '/title'",
                rusqlite::params![project_id, pruned_event],
            )?;
            Ok(())
        })
        .expect("authorize the MCP title update");
        let mut pruned_update = empty_update(&project_id, &pruned_event);
        pruned_update.surface = Some("mcp".to_string());
        pruned_update.title = Some("Saved".to_string());
        let receipt = agent_event_update_with_request_impl(
            &db,
            pruned_update.clone(),
            Some("surface-pruned-journal"),
            None,
        )
        .expect("MCP event update");
        let same_mcp_replay = agent_event_update_with_request_impl(
            &db,
            pruned_update.clone(),
            Some("surface-pruned-journal"),
            None,
        )
        .expect("same-surface MCP event retry");
        assert_eq!(same_mcp_replay, receipt);
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM undo_journal WHERE id = ?1",
                [&receipt["undoJournalId"].as_str().expect("journal id")],
            )?;
            Ok(())
        })
        .expect("simulate a pruned undo journal");
        let before = counts();
        assert_conflict(
            agent_event_update_with_request_impl(
                &db,
                pruned_update,
                Some("surface-pruned-journal"),
                None,
            ),
            "AGENT_EVENT_UPDATE_IDEMPOTENCY_CONFLICT",
            before,
        );
    }

    #[test]
    fn association_request_ids_deduplicate_journal_and_event_side_effects() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_a = insert_scene(&db, &project_id);
        let scene_b = insert_scene(&db, &project_id);
        let (event_a, _) = create_event(&db, &project_id, "A", vec![], vec![]);
        let (event_b, _) = create_event(&db, &project_id, "B", vec![], vec![]);
        let (event_c, _) = create_event(&db, &project_id, "C", vec![], vec![]);

        let mut link = scene_payload(&project_id, &scene_a, &event_a);
        link.request_id = "scene-link-request-1".to_string();
        let journal_before = table_count(&db, "undo_journal");
        let events_before = table_count(&db, "change_events");
        let first_link =
            agent_scene_event_mutate_impl(&db, link.clone(), true).expect("first link");
        let mut retried_link = link.clone();
        retried_link.session_id = "sess-after-restart".to_string();
        retried_link.surface = Some("manual".to_string());
        let retry_link =
            agent_scene_event_mutate_impl(&db, retried_link, true).expect("link retry");
        assert_eq!(retry_link, first_link);
        assert_eq!(table_count(&db, "undo_journal"), journal_before + 1);
        assert_eq!(table_count(&db, "change_events"), events_before + 1);

        let mut conflicting_link = link;
        conflicting_link.scene_id = scene_b;
        let error = agent_scene_event_mutate_impl(&db, conflicting_link, true)
            .expect_err("link request conflict");
        assert!(error
            .to_string()
            .contains("AGENT_SCENE_EVENT_IDEMPOTENCY_CONFLICT"));

        let mut relation = relation_payload(&project_id, &event_a, &event_b);
        relation.request_id = "event-relation-request-1".to_string();
        let journal_before = table_count(&db, "undo_journal");
        let events_before = table_count(&db, "change_events");
        let first_relation =
            agent_event_relation_mutate_impl(&db, relation.clone(), true).expect("first relation");
        let mut retried_relation = relation.clone();
        retried_relation.session_id = "sess-after-restart".to_string();
        retried_relation.surface = Some("manual".to_string());
        let retry_relation =
            agent_event_relation_mutate_impl(&db, retried_relation, true).expect("relation retry");
        assert_eq!(retry_relation, first_relation);
        assert_eq!(table_count(&db, "undo_journal"), journal_before + 1);
        assert_eq!(table_count(&db, "change_events"), events_before + 1);

        let mut conflicting_relation = relation;
        conflicting_relation.effect_event_id = event_c;
        let error = agent_event_relation_mutate_impl(&db, conflicting_relation, true)
            .expect_err("relation request conflict");
        assert!(error
            .to_string()
            .contains("AGENT_EVENT_RELATION_IDEMPOTENCY_CONFLICT"));
    }

    #[test]
    fn scene_event_expected_rejects_a_relinked_incarnation() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "relinked scene", vec![], vec![]);
        let version = event_version(&db, &event_id);
        let mutate = |request_id: &str, link: bool| {
            let mut payload = scene_payload(&project_id, &scene_id, &event_id);
            payload.request_id = request_id.to_string();
            agent_scene_event_mutate_impl(&db, payload, link).expect("seed scene link state");
        };
        mutate("scene-relink-first", true);
        let first = scene_link_token(&db, &event_id, &scene_id).expect("first incarnation");
        mutate("scene-relink-remove", false);
        mutate("scene-relink-second", true);
        let second = scene_link_token(&db, &event_id, &scene_id).expect("second incarnation");
        assert_ne!(first, second);

        let changes_before = table_count(&db, "change_events");
        let mut unstamp = scene_payload(&project_id, &scene_id, &event_id);
        unstamp.expected = Some(AgentSceneEventExpected {
            link_incarnation: Some(first),
            event_version: version,
        });
        let error = agent_scene_event_mutate_impl(&db, unstamp, false)
            .expect_err("a re-created link is not the approved one");
        assert!(error.to_string().contains("version conflict"), "{error:#}");
        assert!(!error.to_string().contains(&second), "{error:#}");
        assert_eq!(scene_link_token(&db, &event_id, &scene_id), Some(second));
        assert_eq!(table_count(&db, "change_events"), changes_before);
    }

    #[test]
    fn scene_event_retry_with_a_different_expected_state_is_an_idempotency_conflict() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "retried scene", vec![], vec![]);
        let version = event_version(&db, &event_id);
        let mut stamp = scene_payload(&project_id, &scene_id, &event_id);
        stamp.request_id = "scene-expected-retry".to_string();
        stamp.expected = Some(AgentSceneEventExpected {
            link_incarnation: None,
            event_version: version,
        });
        agent_scene_event_mutate_impl(&db, stamp.clone(), true).expect("first request");
        let changes_before = table_count(&db, "change_events");

        stamp.expected = None;
        let error = agent_scene_event_mutate_impl(&db, stamp, true)
            .expect_err("the expected state is part of the request");
        assert!(
            error
                .to_string()
                .contains("AGENT_SCENE_EVENT_IDEMPOTENCY_CONFLICT"),
            "{error:#}"
        );
        assert_eq!(table_count(&db, "change_events"), changes_before);
    }

    fn event_delete_fixture() -> (Database, String, String) {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex_a = insert_codex(&db, &project_id, "Delete participant A");
        let codex_b = insert_codex(&db, &project_id, "Delete participant B");
        let scene_a = insert_scene(&db, &project_id);
        let scene_b = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(
            &db,
            &project_id,
            "Expected delete",
            vec![codex_a.clone(), codex_b.clone()],
            vec![scene_a, scene_b],
        );
        replace_event_delete_fixture_participants(
            &db,
            &project_id,
            &event_id,
            vec![
                AgentEventDeleteParticipantExpected {
                    codex_entry_id: codex_a,
                    role: Some("hero".to_string()),
                },
                AgentEventDeleteParticipantExpected {
                    codex_entry_id: codex_b,
                    role: None,
                },
            ],
        );
        for name in ["Effect A", "Effect B"] {
            let (effect_id, _) = create_event(&db, &project_id, name, vec![], vec![]);
            agent_event_relation_mutate_impl(
                &db,
                relation_payload(&project_id, &event_id, &effect_id),
                true,
            )
            .expect("seed effect relation");
        }
        for name in ["Cause A", "Cause B"] {
            let (cause_id, _) = create_event(&db, &project_id, name, vec![], vec![]);
            agent_event_relation_mutate_impl(
                &db,
                relation_payload(&project_id, &cause_id, &event_id),
                true,
            )
            .expect("seed cause relation");
        }
        (db, project_id, event_id)
    }

    fn replace_event_delete_fixture_participants(
        db: &Database,
        project_id: &str,
        event_id: &str,
        participants: Vec<AgentEventDeleteParticipantExpected>,
    ) {
        agent_event_set_participants_impl(
            db,
            AgentEventParticipantsPayload {
                project_id: project_id.to_string(),
                session_id: "delete-expected-test".to_string(),
                surface: None,
                event_id: event_id.to_string(),
                base_version: event_version(db, event_id),
                codex_entry_ids: participants
                    .iter()
                    .map(|participant| participant.codex_entry_id.clone())
                    .collect(),
                participant_roles: Some(
                    participants
                        .iter()
                        .map(|participant| participant.role.clone())
                        .collect(),
                ),
            },
        )
        .expect("replace delete fixture participants");
    }

    fn event_delete_expected_from_snapshot(
        db: &Database,
        event_id: &str,
    ) -> AgentEventDeleteExpected {
        let snapshot = db
            .with_conn(|conn| collect_event_snapshot(conn, event_id))
            .expect("collect event snapshot");
        let scene_links = snapshot["sceneLinks"]
            .as_array()
            .expect("scene links")
            .iter()
            .map(|link| {
                json!({
                    "sceneId": link["sceneId"].clone(),
                    "linkIncarnation": link["incarnationToken"].clone(),
                })
            })
            .collect::<Vec<_>>();
        let effect_event_ids = snapshot["relations"]["asCause"]
            .as_array()
            .expect("relations as cause")
            .iter()
            .map(|relation| relation["effectEventId"].clone())
            .collect::<Vec<_>>();
        let cause_event_ids = snapshot["relations"]["asEffect"]
            .as_array()
            .expect("relations as effect")
            .iter()
            .map(|relation| relation["causeEventId"].clone())
            .collect::<Vec<_>>();
        serde_json::from_value(json!({
            "participants": snapshot["participants"].clone(),
            "sceneLinks": scene_links,
            "effectEventIds": effect_event_ids,
            "causeEventIds": cause_event_ids,
        }))
        .expect("deserialize event delete expected state")
    }

    fn event_delete_side_effect_counts(db: &Database) -> [i64; 7] {
        [
            "events",
            "event_participants",
            "scene_events",
            "event_relations",
            "undo_journal",
            "change_events",
            "narrative_proposal_decisions",
        ]
        .map(|table| table_count(db, table))
    }

    fn assert_event_delete_mismatch(
        expected_kind: &str,
        mutate: impl FnOnce(&Database, &str, &str, &AgentEventDeleteExpected),
    ) {
        let (db, project_id, event_id) = event_delete_fixture();
        let expected = event_delete_expected_from_snapshot(&db, &event_id);
        mutate(&db, &project_id, &event_id, &expected);
        let base_version = event_version(&db, &event_id);
        let before_snapshot = db
            .with_conn(|conn| collect_event_snapshot(conn, &event_id))
            .expect("snapshot before rejected delete");
        let before_counts = event_delete_side_effect_counts(&db);
        let error = agent_event_delete_impl(
            &db,
            AgentEventIdPayload {
                project_id,
                session_id: "delete-expected-test".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version,
                expected: Some(expected),
            },
        )
        .expect_err("stale expected event state must reject delete");
        assert_eq!(
            error.to_string(),
            format!("event version conflict: {expected_kind}")
        );
        let after_snapshot = db
            .with_conn(|conn| collect_event_snapshot(conn, &event_id))
            .expect("snapshot after rejected delete");
        assert_eq!(after_snapshot, before_snapshot);
        assert_eq!(event_delete_side_effect_counts(&db), before_counts);
    }

    #[test]
    fn association_expected_state_rejects_missing_and_unknown_fields() {
        let parse_scene = |expected: serde_json::Value| {
            serde_json::from_value::<AgentSceneEventExpected>(expected)
        };
        assert!(parse_scene(json!({ "linkIncarnation": null, "eventVersion": 1 })).is_ok());
        assert!(parse_scene(json!({})).is_err());
        assert!(parse_scene(json!({ "eventVersion": 1 })).is_err());
        assert!(parse_scene(
            json!({ "linkIncarnation": null, "eventVersion": 1, "sceneVersion": 1 })
        )
        .is_err());

        let parse_relation = |expected: serde_json::Value| {
            serde_json::from_value::<AgentEventRelationExpected>(expected)
        };
        assert!(
            parse_relation(json!({ "related": false, "causeVersion": 1, "effectVersion": 1 }))
                .is_ok()
        );
        assert!(parse_relation(json!({})).is_err());
        assert!(parse_relation(json!({ "causeVersion": 1, "effectVersion": 1 })).is_err());
        assert!(parse_relation(
            json!({ "related": false, "causeVersion": 1, "effectVersion": 1, "x": 1 })
        )
        .is_err());
    }

    #[test]
    fn event_delete_expected_requires_all_fields_and_rejects_unknown_or_duplicate_items() {
        let parse = |expected: serde_json::Value| {
            serde_json::from_value::<AgentEventDeleteExpected>(expected)
        };
        let empty = json!({
            "participants": [],
            "sceneLinks": [],
            "effectEventIds": [],
            "causeEventIds": [],
        });
        assert!(parse(empty.clone()).is_ok());
        for field in [
            "participants",
            "sceneLinks",
            "effectEventIds",
            "causeEventIds",
        ] {
            let mut missing = empty.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert!(parse(missing).is_err(), "missing {field}");
        }
        assert!(parse(json!({
            "participants": [{ "codexEntryId": "codex" }],
            "sceneLinks": [], "effectEventIds": [], "causeEventIds": [],
        }))
        .is_err());
        assert!(parse(json!({
            "participants": [{ "codexEntryId": "codex", "role": null, "extra": 1 }],
            "sceneLinks": [], "effectEventIds": [], "causeEventIds": [],
        }))
        .is_err());
        assert!(parse(json!({
            "participants": [],
            "sceneLinks": [{ "sceneId": "scene", "linkIncarnation": "inc", "extra": 1 }],
            "effectEventIds": [], "causeEventIds": [],
        }))
        .is_err());
        let mut unknown = empty.clone();
        unknown["unexpected"] = json!(true);
        assert!(parse(unknown).is_err());
        assert!(parse(json!({
            "participants": [
                { "codexEntryId": "codex", "role": null },
                { "codexEntryId": "codex", "role": "hero" }
            ],
            "sceneLinks": [], "effectEventIds": [], "causeEventIds": [],
        }))
        .is_err());
        assert!(parse(json!({
            "participants": [],
            "sceneLinks": [
                { "sceneId": "scene", "linkIncarnation": "one" },
                { "sceneId": "scene", "linkIncarnation": "two" }
            ],
            "effectEventIds": [], "causeEventIds": [],
        }))
        .is_err());
        for field in ["effectEventIds", "causeEventIds"] {
            let mut duplicate = empty.clone();
            duplicate[field] = json!(["event", "event"]);
            assert!(parse(duplicate).is_err(), "duplicate {field}");
        }
    }

    #[test]
    fn event_delete_expected_matches_full_state_without_ordering_requirements() {
        let (db, project_id, event_id) = event_delete_fixture();
        let mut expected = event_delete_expected_from_snapshot(&db, &event_id);
        assert_eq!(expected.participants.len(), 2);
        assert_eq!(expected.scene_links.len(), 2);
        assert_eq!(expected.effect_event_ids.len(), 2);
        assert_eq!(expected.cause_event_ids.len(), 2);
        expected.participants.reverse();
        expected.scene_links.reverse();
        expected.effect_event_ids.reverse();
        expected.cause_event_ids.reverse();

        agent_event_delete_impl(
            &db,
            AgentEventIdPayload {
                project_id,
                session_id: "delete-expected-test".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: event_version(&db, &event_id),
                expected: Some(expected),
            },
        )
        .expect("matching expected state deletes event");
        assert_eq!(event_count(&db, &event_id), 0);
    }

    #[test]
    fn event_delete_expected_mismatches_reject_without_mutation() {
        assert_event_delete_mismatch("participants", |db, project_id, event_id, expected| {
            let mut participants = expected.participants.clone();
            participants.push(AgentEventDeleteParticipantExpected {
                codex_entry_id: insert_codex(db, project_id, "Added participant"),
                role: None,
            });
            replace_event_delete_fixture_participants(db, project_id, event_id, participants);
        });
        assert_event_delete_mismatch("participants", |db, project_id, event_id, expected| {
            let mut participants = expected.participants.clone();
            participants.remove(0);
            replace_event_delete_fixture_participants(db, project_id, event_id, participants);
        });
        assert_event_delete_mismatch("participants", |db, project_id, event_id, expected| {
            let mut participants = expected.participants.clone();
            participants[0].role = Some("changed role".to_string());
            replace_event_delete_fixture_participants(db, project_id, event_id, participants);
        });

        assert_event_delete_mismatch("scene links", |db, project_id, event_id, _| {
            let scene_id = insert_scene(db, project_id);
            agent_scene_event_mutate_impl(db, scene_payload(project_id, &scene_id, event_id), true)
                .expect("add scene link");
        });
        assert_event_delete_mismatch("scene links", |db, project_id, event_id, expected| {
            let scene_id = &expected.scene_links[0].scene_id;
            agent_scene_event_mutate_impl(db, scene_payload(project_id, scene_id, event_id), false)
                .expect("remove scene link");
        });
        assert_event_delete_mismatch("scene links", |db, project_id, event_id, expected| {
            let scene_id = &expected.scene_links[0].scene_id;
            agent_scene_event_mutate_impl(db, scene_payload(project_id, scene_id, event_id), false)
                .expect("remove scene link before reattach");
            agent_scene_event_mutate_impl(db, scene_payload(project_id, scene_id, event_id), true)
                .expect("reattach scene link");
        });

        assert_event_delete_mismatch("relations", |db, project_id, event_id, _| {
            let (effect_id, _) = create_event(db, project_id, "Added effect", vec![], vec![]);
            agent_event_relation_mutate_impl(
                db,
                relation_payload(project_id, event_id, &effect_id),
                true,
            )
            .expect("add effect relation");
        });
        assert_event_delete_mismatch("relations", |db, project_id, event_id, expected| {
            let effect_id = &expected.effect_event_ids[0];
            agent_event_relation_mutate_impl(
                db,
                relation_payload(project_id, event_id, effect_id),
                false,
            )
            .expect("remove effect relation");
        });
        assert_event_delete_mismatch("relations", |db, project_id, event_id, _| {
            let (cause_id, _) = create_event(db, project_id, "Added cause", vec![], vec![]);
            agent_event_relation_mutate_impl(
                db,
                relation_payload(project_id, &cause_id, event_id),
                true,
            )
            .expect("add cause relation");
        });
        assert_event_delete_mismatch("relations", |db, project_id, event_id, expected| {
            let cause_id = &expected.cause_event_ids[0];
            agent_event_relation_mutate_impl(
                db,
                relation_payload(project_id, cause_id, event_id),
                false,
            )
            .expect("remove cause relation");
        });
    }

    #[test]
    fn event_delete_expected_rejects_child_cascade_after_codex_delete_without_event_version_change()
    {
        let (db, project_id, event_id) = event_delete_fixture();
        let expected = event_delete_expected_from_snapshot(&db, &event_id);
        let codex_id = expected.participants[0].codex_entry_id.clone();
        let event_version_before = event_version(&db, &event_id);
        agent_codex_delete_impl(
            &db,
            AgentCodexDeletePayload {
                project_id: project_id.clone(),
                session_id: "delete-expected-test".to_string(),
                surface: None,
                entry_id: codex_id.clone(),
                base_version: 1,
            },
        )
        .expect("delete participant Codex entry through its writer");
        assert_eq!(event_version(&db, &event_id), event_version_before);
        assert!(!participant_has(&db, &event_id, &codex_id));

        let before_snapshot = db
            .with_conn(|conn| collect_event_snapshot(conn, &event_id))
            .expect("snapshot after Codex cascade");
        let before_counts = event_delete_side_effect_counts(&db);
        let error = agent_event_delete_impl(
            &db,
            AgentEventIdPayload {
                project_id,
                session_id: "delete-expected-test".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: event_version_before,
                expected: Some(expected),
            },
        )
        .expect_err("stale participant snapshot rejects delete");
        assert_eq!(error.to_string(), "event version conflict: participants");
        assert_eq!(
            db.with_conn(|conn| collect_event_snapshot(conn, &event_id))
                .expect("snapshot after rejected delete"),
            before_snapshot
        );
        assert_eq!(event_delete_side_effect_counts(&db), before_counts);
    }

    #[test]
    fn event_delete_expected_is_optional_and_participates_in_idempotency() {
        let no_expected = AgentEventIdPayload {
            project_id: "project".to_string(),
            session_id: "session".to_string(),
            surface: None,
            event_id: "event".to_string(),
            base_version: 7,
            expected: None,
        };
        let serialized = serde_json::to_value(&no_expected).expect("serialize delete payload");
        assert!(serialized.get("expected").is_none());
        let legacy_hash = idempotency_hash(
            "agent_event_delete",
            &json!({
                "projectId": "project",
                "sessionId": "",
                "surface": null,
                "eventId": "event",
                "baseVersion": 7,
            }),
        )
        .expect("legacy request hash");
        assert_eq!(
            event_delete_request_hash(&no_expected).unwrap(),
            legacy_hash
        );

        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "Idempotent delete", vec![], vec![]);
        let expected = event_delete_expected_from_snapshot(&db, &event_id);
        let payload = AgentEventIdPayload {
            project_id,
            session_id: "delete-expected-test".to_string(),
            surface: None,
            event_id,
            base_version: 1,
            expected: Some(expected.clone()),
        };
        let request_id = "event-delete-expected-replay";
        let first = agent_event_delete_with_request_impl(&db, payload.clone(), Some(request_id))
            .expect("first expected delete");
        assert_eq!(
            agent_event_delete_with_request_impl(&db, payload.clone(), Some(request_id))
                .expect("same expected delete replays"),
            first
        );
        let mut changed_payload = payload;
        changed_payload
            .expected
            .as_mut()
            .unwrap()
            .effect_event_ids
            .push("changed-only-in-expected".to_string());
        let error = agent_event_delete_with_request_impl(&db, changed_payload, Some(request_id))
            .expect_err("changed expected state conflicts with idempotency receipt");
        assert!(
            error
                .to_string()
                .contains("AGENT_EVENT_DELETE_IDEMPOTENCY_CONFLICT"),
            "{error:#}"
        );
    }

    #[test]
    fn scene_event_expected_treats_the_empty_legacy_incarnation_as_linked() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        // 識別子を持つ前の行は change feed の履歴も持たないので、writer を通さずに置く。
        let event_id = "legacy-linked-event".to_string();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO events (id, project_id, title, ordinal, created_at, updated_at)
                 VALUES (?1, ?2, 'Legacy link', 'a0', datetime('now'), datetime('now'))",
                rusqlite::params![event_id, project_id],
            )?;
            conn.execute(
                "INSERT INTO scene_events (scene_id, event_id) VALUES (?1, ?2)",
                rusqlite::params![scene_id, event_id],
            )?;
            Ok(())
        })
        .expect("seed a link without an incarnation");
        let version = event_version(&db, &event_id);
        assert_eq!(
            scene_link_token(&db, &event_id, &scene_id),
            Some(String::new())
        );
        let unstamp = |link_incarnation: Option<String>| {
            let mut payload = scene_payload(&project_id, &scene_id, &event_id);
            payload.expected = Some(AgentSceneEventExpected {
                link_incarnation,
                event_version: version,
            });
            agent_scene_event_mutate_impl(&db, payload, false)
        };

        let error = unstamp(None).expect_err("an empty incarnation is still a link");
        assert!(error.to_string().contains("version conflict"), "{error:#}");
        assert_eq!(
            scene_link_token(&db, &event_id, &scene_id),
            Some(String::new())
        );
        unstamp(Some(String::new())).expect("the empty incarnation matches itself");
        assert_eq!(scene_link_token(&db, &event_id, &scene_id), None);
    }

    #[test]
    fn scene_event_expected_state_matches_stamp_unstamp_and_replay() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "expected scene", vec![], vec![]);
        let version = event_version(&db, &event_id);

        let mut stamp = scene_payload(&project_id, &scene_id, &event_id);
        stamp.request_id = "scene-expected-stamp".to_string();
        stamp.expected = Some(AgentSceneEventExpected {
            link_incarnation: None,
            event_version: version,
        });
        let changes_before = table_count(&db, "change_events");
        let stamped = agent_scene_event_mutate_impl(&db, stamp.clone(), true)
            .expect("matching expected state stamps scene");
        let incarnation = scene_link_token(&db, &event_id, &scene_id).expect("stamped link");
        assert_eq!(table_count(&db, "change_events"), changes_before + 1);
        assert_eq!(
            agent_scene_event_mutate_impl(&db, stamp, true).expect("stale expected stamp retry"),
            stamped
        );
        assert_eq!(table_count(&db, "change_events"), changes_before + 1);

        let mut unstamp = scene_payload(&project_id, &scene_id, &event_id);
        unstamp.request_id = "scene-expected-unstamp".to_string();
        unstamp.expected = Some(AgentSceneEventExpected {
            link_incarnation: Some(incarnation),
            event_version: version,
        });
        let unstamp_changes_before = table_count(&db, "change_events");
        let unstamped = agent_scene_event_mutate_impl(&db, unstamp.clone(), false)
            .expect("matching expected state un-stamps scene");
        assert_eq!(scene_link_token(&db, &event_id, &scene_id), None);
        assert_eq!(
            agent_scene_event_mutate_impl(&db, unstamp, false)
                .expect("stale expected unstamp retry"),
            unstamped
        );
        assert_eq!(
            table_count(&db, "change_events"),
            unstamp_changes_before + 1
        );
    }

    #[test]
    fn scene_event_expected_mismatches_reject_without_mutation() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "expected scene", vec![], vec![]);
        let version = event_version(&db, &event_id);
        let assert_rejected_without_mutation = |payload: AgentSceneEventPayload, link: bool| {
            let link_before = scene_link_token(&db, &event_id, &scene_id);
            let changes_before = table_count(&db, "change_events");
            let journals_before = table_count(&db, "undo_journal");
            let error = agent_scene_event_mutate_impl(&db, payload, link)
                .expect_err("expected state mismatch rejects");
            assert!(error.to_string().contains("version conflict"), "{error:#}");
            assert_eq!(scene_link_token(&db, &event_id, &scene_id), link_before);
            assert_eq!(table_count(&db, "change_events"), changes_before);
            assert_eq!(table_count(&db, "undo_journal"), journals_before);
            assert_eq!(event_version(&db, &event_id), version);
        };

        let mut stale_stamp = scene_payload(&project_id, &scene_id, &event_id);
        stale_stamp.expected = Some(AgentSceneEventExpected {
            link_incarnation: None,
            event_version: version + 1,
        });
        assert_rejected_without_mutation(stale_stamp, true);

        let mut seed_link = scene_payload(&project_id, &scene_id, &event_id);
        seed_link.request_id = "scene-expected-seed-link".to_string();
        agent_scene_event_mutate_impl(&db, seed_link, true).expect("seed scene link");
        let incarnation = scene_link_token(&db, &event_id, &scene_id).expect("seed incarnation");

        let mut changed_stamp = scene_payload(&project_id, &scene_id, &event_id);
        changed_stamp.expected = Some(AgentSceneEventExpected {
            link_incarnation: None,
            event_version: version,
        });
        assert_rejected_without_mutation(changed_stamp, true);

        let mut stale_unstamp = scene_payload(&project_id, &scene_id, &event_id);
        stale_unstamp.expected = Some(AgentSceneEventExpected {
            link_incarnation: Some(incarnation.clone()),
            event_version: version + 1,
        });
        assert_rejected_without_mutation(stale_unstamp, false);

        let mut seed_unlink = scene_payload(&project_id, &scene_id, &event_id);
        seed_unlink.request_id = "scene-expected-seed-unlink".to_string();
        agent_scene_event_mutate_impl(&db, seed_unlink, false).expect("seed absent scene link");
        let mut changed_unstamp = scene_payload(&project_id, &scene_id, &event_id);
        changed_unstamp.expected = Some(AgentSceneEventExpected {
            link_incarnation: Some(incarnation),
            event_version: version,
        });
        assert_rejected_without_mutation(changed_unstamp, false);
    }

    #[test]
    fn event_relation_expected_state_matches_add_remove_and_replay() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (cause, _) = create_event(&db, &project_id, "expected cause", vec![], vec![]);
        let (effect, _) = create_event(&db, &project_id, "expected effect", vec![], vec![]);
        let cause_version = event_version(&db, &cause);
        let effect_version = event_version(&db, &effect);

        let mut add = relation_payload(&project_id, &cause, &effect);
        add.request_id = "relation-expected-add".to_string();
        add.expected = Some(AgentEventRelationExpected {
            related: false,
            cause_version,
            effect_version,
        });
        let changes_before = table_count(&db, "change_events");
        let added = agent_event_relation_mutate_impl(&db, add.clone(), true)
            .expect("matching expected state adds relation");
        assert_eq!(relation_count(&db, &cause, &effect), 1);
        assert_eq!(table_count(&db, "change_events"), changes_before + 1);
        assert_eq!(
            agent_event_relation_mutate_impl(&db, add, true).expect("stale expected add retry"),
            added
        );
        assert_eq!(table_count(&db, "change_events"), changes_before + 1);

        let mut remove = relation_payload(&project_id, &cause, &effect);
        remove.request_id = "relation-expected-remove".to_string();
        remove.expected = Some(AgentEventRelationExpected {
            related: true,
            cause_version,
            effect_version,
        });
        let removed = agent_event_relation_mutate_impl(&db, remove.clone(), false)
            .expect("matching expected state removes relation");
        assert_eq!(relation_count(&db, &cause, &effect), 0);
        assert_eq!(
            agent_event_relation_mutate_impl(&db, remove, false)
                .expect("stale expected remove retry"),
            removed
        );
        assert_eq!(table_count(&db, "change_events"), changes_before + 2);
    }

    #[test]
    fn event_relation_expected_mismatches_reject_without_mutation() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (cause, _) = create_event(&db, &project_id, "expected cause", vec![], vec![]);
        let (effect, _) = create_event(&db, &project_id, "expected effect", vec![], vec![]);
        let cause_version = event_version(&db, &cause);
        let effect_version = event_version(&db, &effect);
        let assert_rejected_without_mutation = |payload: AgentEventRelationPayload, add: bool| {
            let related_before = relation_count(&db, &cause, &effect);
            let changes_before = table_count(&db, "change_events");
            let journals_before = table_count(&db, "undo_journal");
            let error = agent_event_relation_mutate_impl(&db, payload, add)
                .expect_err("expected relation mismatch rejects");
            assert!(error.to_string().contains("version conflict"), "{error:#}");
            assert_eq!(relation_count(&db, &cause, &effect), related_before);
            assert_eq!(table_count(&db, "change_events"), changes_before);
            assert_eq!(table_count(&db, "undo_journal"), journals_before);
            assert_eq!(event_version(&db, &cause), cause_version);
            assert_eq!(event_version(&db, &effect), effect_version);
        };

        let mut stale_add = relation_payload(&project_id, &cause, &effect);
        stale_add.expected = Some(AgentEventRelationExpected {
            related: false,
            cause_version: cause_version + 1,
            effect_version,
        });
        assert_rejected_without_mutation(stale_add, true);

        let mut seed_add = relation_payload(&project_id, &cause, &effect);
        seed_add.request_id = "relation-expected-seed-add".to_string();
        agent_event_relation_mutate_impl(&db, seed_add, true).expect("seed relation");
        let mut changed_add = relation_payload(&project_id, &cause, &effect);
        changed_add.expected = Some(AgentEventRelationExpected {
            related: false,
            cause_version,
            effect_version,
        });
        assert_rejected_without_mutation(changed_add, true);

        let mut stale_remove = relation_payload(&project_id, &cause, &effect);
        stale_remove.expected = Some(AgentEventRelationExpected {
            related: true,
            cause_version,
            effect_version: effect_version + 1,
        });
        assert_rejected_without_mutation(stale_remove, false);

        let mut seed_remove = relation_payload(&project_id, &cause, &effect);
        seed_remove.request_id = "relation-expected-seed-remove".to_string();
        agent_event_relation_mutate_impl(&db, seed_remove, false).expect("seed absent relation");
        let mut changed_remove = relation_payload(&project_id, &cause, &effect);
        changed_remove.expected = Some(AgentEventRelationExpected {
            related: true,
            cause_version,
            effect_version,
        });
        assert_rejected_without_mutation(changed_remove, false);
    }

    #[test]
    fn scene_event_link_batch_is_idempotent_and_canonicalizes_scene_ids() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_a = insert_scene(&db, &project_id);
        let scene_b = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "Batch", vec![], vec![]);
        let event_version_before = event_version(&db, &event_id);
        let journals_before = table_count(&db, "undo_journal");
        let changes_before = table_count(&db, "change_events");

        let empty_error = agent_scene_event_link_batch_impl(
            &db,
            batch_scene_payload("scene-link-batch-empty", &project_id, &event_id, Vec::new()),
        )
        .expect_err("empty sceneIds must be rejected");
        assert!(empty_error
            .to_string()
            .contains("sceneIds must not be empty"));
        assert_eq!(table_count(&db, "undo_journal"), journals_before);
        assert_eq!(table_count(&db, "change_events"), changes_before);

        let oversized_error = agent_scene_event_link_batch_impl(
            &db,
            batch_scene_payload(
                "scene-link-batch-oversized",
                &project_id,
                &event_id,
                vec![scene_a.clone(); 10_001],
            ),
        )
        .expect_err("oversized sceneIds must be rejected before deduplication");
        assert!(oversized_error.to_string().contains("at most 10000"));
        assert_eq!(table_count(&db, "undo_journal"), journals_before);
        assert_eq!(table_count(&db, "change_events"), changes_before);

        let request_id = "scene-link-batch-idempotent";
        let first = agent_scene_event_link_batch_impl(
            &db,
            batch_scene_payload(
                request_id,
                &project_id,
                &event_id,
                vec![scene_b.clone(), scene_a.clone(), scene_a.clone()],
            ),
        )
        .expect("first batch link");
        let mut retry_payload = batch_scene_payload(
            request_id,
            &project_id,
            &event_id,
            vec![scene_a.clone(), scene_b.clone()],
        );
        retry_payload.session_id = "sess-after-restart".to_string();
        retry_payload.surface = Some("manual".to_string());
        let retry = agent_scene_event_link_batch_impl(&db, retry_payload).expect("batch retry");
        assert_eq!(retry, first);
        assert_eq!(first["version"], event_version_before);
        assert_eq!(event_version(&db, &event_id), event_version_before);
        assert_eq!(table_count(&db, "undo_journal"), journals_before + 1);
        assert_eq!(table_count(&db, "change_events"), changes_before + 1);

        let mut expected_scene_ids = vec![scene_a.clone(), scene_b.clone()];
        expected_scene_ids.sort();
        assert_eq!(scene_link_ids(&db, &event_id), expected_scene_ids);
        db.with_conn(|conn| {
            let event_uid = first["changeEventUid"].as_str().expect("changeEventUid");
            let (scene_id, domain, op_type, raw_payload): (Option<String>, String, String, String) =
                conn.query_row(
                    "SELECT scene_id, domain, op_type, payload
                 FROM change_events WHERE event_uid = ?1",
                    rusqlite::params![event_uid],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
            assert_eq!(scene_id, None);
            assert_eq!(domain, "event");
            assert_eq!(op_type, "event.stamp");
            let change_payload: Value = serde_json::from_str(&raw_payload)?;
            assert_eq!(change_payload["sceneIds"], json!(expected_scene_ids));
            assert!(change_payload["requestHash"]
                .as_str()
                .is_some_and(|hash| hash.len() == 64));
            Ok(())
        })
        .expect("inspect batch change event");

        let conflict = agent_scene_event_link_batch_impl(
            &db,
            batch_scene_payload(request_id, &project_id, &event_id, vec![scene_a.clone()]),
        )
        .expect_err("requestId reuse with a different batch must conflict");
        assert!(conflict
            .to_string()
            .contains("AGENT_SCENE_EVENT_LINK_BATCH_IDEMPOTENCY_CONFLICT"));
        assert_eq!(scene_link_ids(&db, &event_id), expected_scene_ids);
        assert_eq!(table_count(&db, "undo_journal"), journals_before + 1);
        assert_eq!(table_count(&db, "change_events"), changes_before + 1);
    }

    #[test]
    fn scene_event_link_batch_undo_redo_replays_only_the_added_delta() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_existing = insert_scene(&db, &project_id);
        let scene_new = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "Mixed", vec![], vec![]);
        let mut seed_existing = scene_payload(&project_id, &scene_existing, &event_id);
        seed_existing.request_id = "scene-link-batch-mixed-existing".to_string();
        agent_scene_event_mutate_impl(&db, seed_existing, true).expect("seed existing scene link");
        let event_version_before = event_version(&db, &event_id);
        let journals_before = table_count(&db, "undo_journal");
        let changes_before = table_count(&db, "change_events");

        let result = agent_scene_event_link_batch_impl(
            &db,
            batch_scene_payload(
                "scene-link-batch-mixed",
                &project_id,
                &event_id,
                vec![scene_new.clone(), scene_existing.clone(), scene_new.clone()],
            ),
        )
        .expect("link mixed batch");
        let journal_id = result["undoJournalId"]
            .as_str()
            .expect("undoJournalId")
            .to_string();
        assert_eq!(journal_id, "scene-link-batch-mixed");
        assert_eq!(table_count(&db, "undo_journal"), journals_before + 1);
        assert_eq!(table_count(&db, "change_events"), changes_before + 1);
        assert_eq!(event_version(&db, &event_id), event_version_before);
        assert!(scene_link_has(&db, &event_id, &scene_existing));
        assert!(scene_link_has(&db, &event_id, &scene_new));
        let forward_change = latest_change_payload(&db, "event.stamp");
        assert_eq!(forward_change["sceneIds"], json!([scene_new.clone()]));

        db.with_conn(|conn| {
            let (before_json, after_json, base_version, result_version): (
                String,
                String,
                i64,
                i64,
            ) = conn.query_row(
                "SELECT before_json, after_json, base_version, result_version
                 FROM undo_journal WHERE id = ?1",
                rusqlite::params![journal_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            let before: Value = serde_json::from_str(&before_json)?;
            let after: Value = serde_json::from_str(&after_json)?;
            assert_eq!(before["snapshotKind"], SCENE_EVENT_LINK_BATCH_SNAPSHOT_KIND);
            assert_eq!(before["eventId"], event_id);
            assert_eq!(before["sceneIds"], json!([scene_new.clone()]));
            assert_eq!(before["linked"], false);
            assert_eq!(after["snapshotKind"], SCENE_EVENT_LINK_BATCH_SNAPSHOT_KIND);
            assert_eq!(after["eventId"], event_id);
            assert_eq!(after["sceneIds"], json!([scene_new.clone()]));
            assert_eq!(after["linked"], true);
            assert!(after["incarnationTokens"][scene_new.as_str()]
                .as_str()
                .is_some_and(|token| !token.is_empty()));
            assert_eq!(base_version, event_version_before);
            assert_eq!(result_version, event_version_before);
            Ok(())
        })
        .expect("inspect batch delta journal snapshots");

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("undo batch scene links");
        assert!(scene_link_has(&db, &event_id, &scene_existing));
        assert!(!scene_link_has(&db, &event_id, &scene_new));
        assert_eq!(event_version(&db, &event_id), event_version_before);
        let undo_change = latest_change_payload(&db, "event.unstamp");
        assert_eq!(undo_change["direction"], "undo");
        assert_eq!(undo_change["sceneIds"], json!([scene_new.clone()]));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo"))
            .expect("redo batch scene links");
        assert!(scene_link_has(&db, &event_id, &scene_existing));
        assert!(scene_link_has(&db, &event_id, &scene_new));
        assert_eq!(event_version(&db, &event_id), event_version_before);
        assert_eq!(table_count(&db, "undo_journal"), journals_before + 1);
        let redo_change = latest_change_payload(&db, "event.stamp");
        assert_eq!(redo_change["direction"], "redo");
        assert_eq!(redo_change["sceneIds"], json!([scene_new]));
    }

    #[test]
    fn scene_event_link_batch_undo_redo_preserves_interleaved_link_changes() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_existing = insert_scene(&db, &project_id);
        let scene_batch = insert_scene(&db, &project_id);
        let scene_later = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "Interleaved", vec![], vec![]);
        let mut seed_existing = scene_payload(&project_id, &scene_existing, &event_id);
        seed_existing.request_id = "scene-link-batch-interleaved-existing".to_string();
        agent_scene_event_mutate_impl(&db, seed_existing, true).expect("seed existing scene link");

        let result = agent_scene_event_link_batch_impl(
            &db,
            batch_scene_payload(
                "scene-link-batch-interleaved",
                &project_id,
                &event_id,
                vec![scene_existing.clone(), scene_batch.clone()],
            ),
        )
        .expect("link batch delta");
        let journal_id = result["undoJournalId"]
            .as_str()
            .expect("undoJournalId")
            .to_string();

        let mut interleave_unlink = scene_payload(&project_id, &scene_existing, &event_id);
        interleave_unlink.request_id = "scene-link-batch-interleaved-unlink".to_string();
        agent_scene_event_mutate_impl(&db, interleave_unlink, false)
            .expect("interleave unrelated unlink");
        let mut interleave_link = scene_payload(&project_id, &scene_later, &event_id);
        interleave_link.request_id = "scene-link-batch-interleaved-later".to_string();
        agent_scene_event_mutate_impl(&db, interleave_link, true)
            .expect("interleave unrelated link");

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("undo batch delta");
        assert!(!scene_link_has(&db, &event_id, &scene_existing));
        assert!(!scene_link_has(&db, &event_id, &scene_batch));
        assert!(scene_link_has(&db, &event_id, &scene_later));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo"))
            .expect("redo batch delta");
        assert!(!scene_link_has(&db, &event_id, &scene_existing));
        assert!(scene_link_has(&db, &event_id, &scene_batch));
        assert!(scene_link_has(&db, &event_id, &scene_later));
    }

    #[test]
    fn scene_event_link_batch_stale_undo_rejects_aba_without_mutation() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_batch = insert_scene(&db, &project_id);
        let scene_unrelated = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "ABA", vec![], vec![]);

        let batch = agent_scene_event_link_batch_impl(
            &db,
            batch_scene_payload(
                "scene-link-batch-aba",
                &project_id,
                &event_id,
                vec![scene_batch.clone()],
            ),
        )
        .expect("link batch association");
        let batch_journal = batch["undoJournalId"]
            .as_str()
            .expect("undoJournalId")
            .to_string();
        let first_token =
            scene_link_token(&db, &event_id, &scene_batch).expect("batch link incarnation token");
        assert!(!first_token.is_empty());

        agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &scene_batch, &event_id),
            false,
        )
        .expect("interleaved unlink");
        agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &scene_batch, &event_id),
            true,
        )
        .expect("interleaved relink");
        agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &scene_unrelated, &event_id),
            true,
        )
        .expect("unrelated interleaved link");

        let replacement_token =
            scene_link_token(&db, &event_id, &scene_batch).expect("replacement incarnation token");
        assert!(!replacement_token.is_empty());
        assert_ne!(replacement_token, first_token);
        let unrelated_token = scene_link_token(&db, &event_id, &scene_unrelated)
            .expect("unrelated incarnation token");
        let journals_before = table_count(&db, "undo_journal");
        let changes_before = table_count(&db, "change_events");

        let error = agent_undo_journal_impl(&db, undo_payload(&project_id, &batch_journal, "undo"))
            .expect_err("stale batch undo must reject an ABA relink");
        assert!(error.to_string().contains("incarnation"));
        assert_eq!(
            scene_link_token(&db, &event_id, &scene_batch),
            Some(replacement_token)
        );
        assert_eq!(
            scene_link_token(&db, &event_id, &scene_unrelated),
            Some(unrelated_token)
        );
        assert_eq!(table_count(&db, "undo_journal"), journals_before);
        assert_eq!(table_count(&db, "change_events"), changes_before);
    }

    #[test]
    fn scene_event_link_batch_rolls_back_all_chunks_on_insert_failure() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "Atomic", vec![], vec![]);
        let scene_ids: Vec<String> = (0..=INSERT_CHUNK_ROWS)
            .map(|index| format!("atomic-scene-{index:03}"))
            .collect();
        db.with_conn(|conn| {
            for scene_id in &scene_ids {
                conn.execute(
                    "INSERT INTO tree_nodes
                     (id, project_id, node_type, title, content, sort_order)
                     VALUES (?1, ?2, 'scene', ?1, '{}', 'a0')",
                    rusqlite::params![scene_id, project_id],
                )?;
            }
            conn.execute_batch(
                "CREATE TRIGGER fail_last_batch_scene_link
                 BEFORE INSERT ON scene_events
                 WHEN NEW.scene_id = 'atomic-scene-100'
                 BEGIN
                   SELECT RAISE(ABORT, 'forced batch scene link failure');
                 END;",
            )?;
            Ok(())
        })
        .expect("seed atomic batch scenes and failure trigger");
        let event_version_before = event_version(&db, &event_id);
        let journals_before = table_count(&db, "undo_journal");
        let changes_before = table_count(&db, "change_events");

        let error = agent_scene_event_link_batch_impl(
            &db,
            batch_scene_payload("scene-link-batch-atomic", &project_id, &event_id, scene_ids),
        )
        .expect_err("second insert chunk must fail");
        assert!(error
            .to_string()
            .contains("forced batch scene link failure"));
        assert_eq!(scene_link_count(&db, &event_id), 0);
        assert_eq!(event_version(&db, &event_id), event_version_before);
        assert_eq!(table_count(&db, "undo_journal"), journals_before);
        assert_eq!(table_count(&db, "change_events"), changes_before);
    }

    #[test]
    fn scene_event_link_batch_rejects_cross_project_scene_before_writing() {
        let db = test_db();
        let project_id = insert_project(&db);
        let foreign_project_id = insert_project(&db);
        let local_scene = insert_scene(&db, &project_id);
        let foreign_scene = insert_scene(&db, &foreign_project_id);
        let (event_id, _) = create_event(&db, &project_id, "Scoped", vec![], vec![]);
        let event_version_before = event_version(&db, &event_id);
        let journals_before = table_count(&db, "undo_journal");
        let changes_before = table_count(&db, "change_events");

        let error = agent_scene_event_link_batch_impl(
            &db,
            batch_scene_payload(
                "scene-link-batch-cross-project",
                &project_id,
                &event_id,
                vec![local_scene.clone(), foreign_scene.clone()],
            ),
        )
        .expect_err("cross-project scene must reject the whole batch");
        assert!(error.to_string().contains(&foreign_scene));
        assert!(!scene_link_has(&db, &event_id, &local_scene));
        assert!(!scene_link_has(&db, &event_id, &foreign_scene));
        assert_eq!(event_version(&db, &event_id), event_version_before);
        assert_eq!(table_count(&db, "undo_journal"), journals_before);
        assert_eq!(table_count(&db, "change_events"), changes_before);
    }

    fn legacy_event_snapshot(db: &Database, event_id: &str) -> Value {
        db.with_conn(|conn| {
            let mut snapshot = collect_event_snapshot(conn, event_id)?;
            snapshot["eventData"]
                .as_object_mut()
                .expect("eventData object")
                .remove("version");
            Ok(snapshot)
        })
        .expect("legacy snapshot")
    }

    fn legacy_participants_snapshot(db: &Database, event_id: &str) -> Value {
        db.with_conn(|conn| {
            let mut snapshot = collect_participants_json(conn, event_id)?;
            snapshot
                .as_object_mut()
                .expect("participants snapshot object")
                .remove("version");
            Ok(snapshot)
        })
        .expect("legacy participants snapshot")
    }

    fn insert_legacy_event_journal(
        db: &Database,
        project_id: &str,
        event_id: &str,
        op_kind: &str,
        before: Option<&Value>,
        after: Option<&Value>,
    ) -> String {
        let journal_id = uuid::Uuid::new_v4().to_string();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO undo_journal
                 (id, project_id, surface, entity_kind, entity_id, op_kind,
                  before_json, after_json, base_version, result_version)
                 VALUES (?1, ?2, 'legacy', 'event', ?3, ?4, ?5, ?6, 1, 1)",
                rusqlite::params![
                    journal_id,
                    project_id,
                    event_id,
                    op_kind,
                    before.map(Value::to_string),
                    after.map(Value::to_string),
                ],
            )?;
            Ok(())
        })
        .expect("insert legacy journal");
        journal_id
    }

    #[test]
    fn legacy_scene_event_journal_only_matches_the_empty_migration_incarnation() {
        let db = test_db();
        let project_id = insert_project(&db);
        let legacy_scene = insert_scene(&db, &project_id);
        let modern_scene = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "legacy links", vec![], vec![]);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO scene_events (scene_id, event_id) VALUES (?1, ?2)",
                rusqlite::params![legacy_scene, event_id],
            )?;
            conn.execute(
                "INSERT INTO scene_events (scene_id, event_id, incarnation_token)
                 VALUES (?1, ?2, 'modern-incarnation')",
                rusqlite::params![modern_scene, event_id],
            )?;
            Ok(())
        })
        .expect("seed migrated and modern associations");

        let unlinked =
            |scene_id: &str| json!({ "sceneId": scene_id, "eventId": event_id, "linked": false });
        let legacy_linked =
            |scene_id: &str| json!({ "sceneId": scene_id, "eventId": event_id, "linked": true });
        let legacy_journal = insert_legacy_event_journal(
            &db,
            &project_id,
            &event_id,
            "update",
            Some(&unlinked(&legacy_scene)),
            Some(&legacy_linked(&legacy_scene)),
        );
        agent_undo_journal_impl(&db, undo_payload(&project_id, &legacy_journal, "undo"))
            .expect("tokenless journal may consume the migrated empty incarnation");
        assert!(!scene_link_has(&db, &event_id, &legacy_scene));

        let stale_journal = insert_legacy_event_journal(
            &db,
            &project_id,
            &event_id,
            "update",
            Some(&unlinked(&modern_scene)),
            Some(&legacy_linked(&modern_scene)),
        );
        let changes_before = table_count(&db, "change_events");
        let error = agent_undo_journal_impl(&db, undo_payload(&project_id, &stale_journal, "undo"))
            .expect_err("tokenless journal must not consume a modern incarnation");
        assert!(error.to_string().contains("incarnation"));
        assert_eq!(
            scene_link_token(&db, &event_id, &modern_scene),
            Some("modern-incarnation".to_string())
        );
        assert_eq!(table_count(&db, "change_events"), changes_before);
    }

    fn journal_surface(db: &Database, journal_id: &str) -> String {
        db.with_conn(|conn| {
            let s: String = conn.query_row(
                "SELECT surface FROM undo_journal WHERE id = ?1",
                rusqlite::params![journal_id],
                |r| r.get(0),
            )?;
            Ok(s)
        })
        .expect("journal_surface")
    }

    #[test]
    fn event_write_records_surface_from_payload() {
        let db = test_db();
        let project_id = insert_project(&db);

        // surface 省略（既存 AI/JS 経路）→ in-app-agent 互換にフォールバック。
        let (_id, journal_default) = create_event(&db, &project_id, "auto", vec![], vec![]);
        assert_eq!(journal_surface(&db, &journal_default), "in-app-agent");

        // surface = "manual"（UI 手動編集）→ そのまま undo_journal へ記録される
        // （AI 書き込みと混同されない provenance）。
        let res = agent_event_create_impl(
            &db,
            AgentEventCreatePayload {
                request_id: "event-manual-create".to_string(),
                event_id: None,
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: Some("manual".to_string()),
                title: Some("手動作成".to_string()),
                note: None,
                detail: None,
                ordinal: None,
                primary_codex_id: None,
                lane_group: None,
                location_codex_id: None,
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                precision: None,
                kind: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .expect("create with manual surface");
        let journal_manual = res["undoJournalId"].as_str().unwrap().to_string();
        assert_eq!(journal_surface(&db, &journal_manual), "manual");

        let imported = agent_event_create_impl(
            &db,
            AgentEventCreatePayload {
                request_id: "event-import-create".to_string(),
                event_id: None,
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: Some("import".to_string()),
                title: Some("Imported event".to_string()),
                note: None,
                detail: None,
                ordinal: None,
                primary_codex_id: None,
                lane_group: None,
                location_codex_id: None,
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                precision: None,
                kind: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .expect("create with import surface");
        let journal_import = imported["undoJournalId"].as_str().unwrap().to_string();
        assert_eq!(journal_surface(&db, &journal_import), "import");
        db.with_conn(|conn| {
            let origins = conn
                .prepare(
                    "SELECT origin FROM narrative_change_transactions
                      WHERE project_id = ?1
                      ORDER BY source_change_event_sequence",
                )?
                .query_map(rusqlite::params![project_id], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(origins, vec!["ai-apply", "human", "import"]);
            Ok(())
        })
        .unwrap();
    }

    fn scalar_count(db: &Database, sql: &str, a: &str, b: Option<&str>) -> i64 {
        db.with_conn(|conn| {
            let n: i64 = match b {
                Some(b) => conn.query_row(sql, rusqlite::params![a, b], |r| r.get(0))?,
                None => conn.query_row(sql, rusqlite::params![a], |r| r.get(0))?,
            };
            Ok(n)
        })
        .expect("scalar_count")
    }

    fn event_count(db: &Database, event_id: &str) -> i64 {
        scalar_count(
            db,
            "SELECT COUNT(*) FROM events WHERE id = ?1",
            event_id,
            None,
        )
    }

    fn participant_count(db: &Database, event_id: &str) -> i64 {
        scalar_count(
            db,
            "SELECT COUNT(*) FROM event_participants WHERE event_id = ?1",
            event_id,
            None,
        )
    }

    fn scene_link_count(db: &Database, event_id: &str) -> i64 {
        scalar_count(
            db,
            "SELECT COUNT(*) FROM scene_events WHERE event_id = ?1",
            event_id,
            None,
        )
    }

    fn scene_link_has(db: &Database, event_id: &str, scene_id: &str) -> bool {
        scalar_count(
            db,
            "SELECT COUNT(*) FROM scene_events WHERE event_id = ?1 AND scene_id = ?2",
            event_id,
            Some(scene_id),
        ) > 0
    }

    fn scene_link_ids(db: &Database, event_id: &str) -> Vec<String> {
        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT scene_id FROM scene_events WHERE event_id = ?1 ORDER BY scene_id",
            )?;
            let rows =
                statement.query_map(rusqlite::params![event_id], |row| row.get::<_, String>(0))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .expect("scene_link_ids")
    }

    fn scene_link_token(db: &Database, event_id: &str, scene_id: &str) -> Option<String> {
        db.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT incarnation_token FROM scene_events
                     WHERE event_id = ?1 AND scene_id = ?2",
                    rusqlite::params![event_id, scene_id],
                    |row| row.get(0),
                )
                .optional()?)
        })
        .expect("scene_link_token")
    }

    fn relation_count(db: &Database, cause: &str, effect: &str) -> i64 {
        scalar_count(
            db,
            "SELECT COUNT(*) FROM event_relations WHERE cause_event_id = ?1 AND effect_event_id = ?2",
            cause,
            Some(effect),
        )
    }

    fn participant_has(db: &Database, event_id: &str, codex_id: &str) -> bool {
        scalar_count(
            db,
            "SELECT COUNT(*) FROM event_participants WHERE event_id = ?1 AND codex_entry_id = ?2",
            event_id,
            Some(codex_id),
        ) > 0
    }

    fn participant_role(db: &Database, event_id: &str, codex_id: &str) -> Option<String> {
        db.with_conn(|conn| {
            let r: Option<String> = conn.query_row(
                "SELECT role FROM event_participants WHERE event_id = ?1 AND codex_entry_id = ?2",
                rusqlite::params![event_id, codex_id],
                |row| row.get(0),
            )?;
            Ok(r)
        })
        .expect("participant_role")
    }

    fn event_title(db: &Database, event_id: &str) -> Option<String> {
        db.with_conn(|conn| {
            match conn.query_row(
                "SELECT title FROM events WHERE id = ?1",
                rusqlite::params![event_id],
                |row| row.get::<_, String>(0),
            ) {
                Ok(t) => Ok(Some(t)),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(e) => Err(e.into()),
            }
        })
        .expect("event_title")
    }

    fn event_secret(db: &Database, event_id: &str) -> i64 {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT secret FROM events WHERE id = ?1",
                rusqlite::params![event_id],
                |row| row.get(0),
            )?)
        })
        .expect("event_secret")
    }

    fn event_start(db: &Database, event_id: &str) -> Option<i64> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT start_time FROM events WHERE id = ?1",
                rusqlite::params![event_id],
                |row| row.get::<_, Option<i64>>(0),
            )?)
        })
        .expect("event_start")
    }

    fn event_end(db: &Database, event_id: &str) -> Option<i64> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT end_time FROM events WHERE id = ?1",
                rusqlite::params![event_id],
                |row| row.get::<_, Option<i64>>(0),
            )?)
        })
        .expect("event_end")
    }

    fn event_primary_codex(db: &Database, event_id: &str) -> Option<String> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT primary_codex_id FROM events WHERE id = ?1",
                rusqlite::params![event_id],
                |row| row.get::<_, Option<String>>(0),
            )?)
        })
        .expect("event_primary_codex")
    }

    fn event_scalar_references(
        db: &Database,
        event_id: &str,
    ) -> (Option<String>, Option<String>, Option<String>) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT primary_codex_id, location_codex_id, reveal_scene_id
                 FROM events WHERE id = ?1",
                rusqlite::params![event_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?)
        })
        .expect("event_scalar_references")
    }

    fn seed_mcp_event_authority(db: &Database, project_id: &str, event_id: &str, fields: &[&str]) {
        db.with_conn(|conn| {
            for field in fields {
                conn.execute(
                    "INSERT INTO narrative_field_authority
                        (project_id, entity_kind, entity_id, field_path, owner_kind,
                         explicit_lock, version, updated_at)
                     VALUES (?1, 'event', ?2, ?3, 'ai', 0, 0, 'fixture')",
                    rusqlite::params![project_id, event_id, field],
                )?;
            }
            Ok(())
        })
        .expect("seed MCP AI field authority");
    }

    fn set_event_codex_patch(
        payload: &mut AgentEventUpdatePayload,
        field: &str,
        value: Option<String>,
    ) {
        match field {
            "primaryCodexId" => payload.primary_codex_id = value,
            "locationCodexId" => payload.location_codex_id = value,
            _ => panic!("unknown event Codex field: {field}"),
        }
    }

    fn seed_event_codex_reference(
        db: &Database,
        project_id: &str,
        event_id: &str,
        field: &str,
        value: &str,
    ) {
        let mut update = empty_update(project_id, event_id);
        update.surface = Some("in-app-agent".to_string());
        set_event_codex_patch(&mut update, field, Some(value.to_string()));
        agent_event_update_impl(db, update).expect("seed event Codex reference through writer");
    }

    fn event_detail(db: &Database, event_id: &str) -> Option<String> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT detail FROM events WHERE id = ?1",
                rusqlite::params![event_id],
                |row| row.get::<_, Option<String>>(0),
            )?)
        })
        .expect("event_detail")
    }

    fn event_version(db: &Database, event_id: &str) -> i64 {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT version FROM events WHERE id = ?1",
                rusqlite::params![event_id],
                |row| row.get(0),
            )?)
        })
        .expect("event_version")
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct EventDateState {
        start_time: Option<i64>,
        end_time: Option<i64>,
        start_minute: Option<i64>,
        end_minute: Option<i64>,
        start_granularity: String,
        end_granularity: String,
        version: i64,
    }

    fn event_date_state(db: &Database, event_id: &str) -> EventDateState {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT start_time, end_time, start_minute, end_minute,
                        start_granularity, end_granularity, version
                 FROM events WHERE id = ?1",
                rusqlite::params![event_id],
                |row| {
                    Ok(EventDateState {
                        start_time: row.get(0)?,
                        end_time: row.get(1)?,
                        start_minute: row.get(2)?,
                        end_minute: row.get(3)?,
                        start_granularity: row.get(4)?,
                        end_granularity: row.get(5)?,
                        version: row.get(6)?,
                    })
                },
            )?)
        })
        .expect("event_date_state")
    }

    fn latest_change_payload(db: &Database, op_type: &str) -> Value {
        db.with_conn(|conn| {
            let raw: String = conn.query_row(
                "SELECT payload FROM change_events
                 WHERE op_type = ?1 ORDER BY sequence DESC LIMIT 1",
                rusqlite::params![op_type],
                |row| row.get(0),
            )?;
            Ok(serde_json::from_str(&raw)?)
        })
        .expect("latest_change_payload")
    }

    #[test]
    fn event_mutation_payloads_require_base_version() {
        let shared = json!({
            "projectId": "p1",
            "sessionId": "s1",
            "eventId": "e1",
        });
        assert!(
            serde_json::from_value::<AgentEventUpdatePayload>(shared.clone()).is_err(),
            "update must reject a missing baseVersion"
        );
        assert!(
            serde_json::from_value::<AgentEventIdPayload>(shared.clone()).is_err(),
            "delete must reject a missing baseVersion"
        );
        let mut participants = shared;
        participants["codexEntryIds"] = json!([]);
        assert!(
            serde_json::from_value::<AgentEventParticipantsPayload>(participants).is_err(),
            "participant replacement must reject a missing baseVersion"
        );
    }

    #[test]
    fn event_update_rejects_stale_base_without_journal_or_change_event() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);

        let mut first = empty_update(&project_id, &event_id);
        first.base_version = 1;
        first.title = Some("fresh".to_string());
        let result = agent_event_update_impl(&db, first).expect("fresh update");
        assert_eq!(result["version"], 2);

        let journals_before = scalar_count(
            &db,
            "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
            &event_id,
            None,
        );
        let changes_before = scalar_count(
            &db,
            "SELECT COUNT(*) FROM change_events WHERE entity_id = ?1",
            &event_id,
            None,
        );
        let mut stale = empty_update(&project_id, &event_id);
        stale.base_version = 1;
        stale.title = Some("stale".to_string());
        let error = agent_event_update_impl(&db, stale).expect_err("stale update");

        assert!(error.to_string().contains("version conflict"));
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("fresh"));
        assert_eq!(event_version(&db, &event_id), 2);
        assert_eq!(
            scalar_count(
                &db,
                "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
                &event_id,
                None,
            ),
            journals_before,
        );
        assert_eq!(
            scalar_count(
                &db,
                "SELECT COUNT(*) FROM change_events WHERE entity_id = ?1",
                &event_id,
                None,
            ),
            changes_before,
        );
    }

    #[test]
    fn event_create_rejects_invalid_chronicle_dates_without_side_effects() {
        let db = test_db();
        let project_id = insert_project(&db);

        let mut negative_minute = empty_create(&project_id, "negative minute");
        negative_minute.start_time = Some(10);
        negative_minute.start_minute = Some(-1);
        negative_minute.start_granularity = Some("time".to_string());

        let mut overflow_minute = empty_create(&project_id, "overflow minute");
        overflow_minute.start_time = Some(10);
        overflow_minute.start_minute = Some(0);
        overflow_minute.start_granularity = Some("time".to_string());
        overflow_minute.end_time = Some(11);
        overflow_minute.end_minute = Some(1440);
        overflow_minute.end_granularity = Some("time".to_string());

        let mut reversed = empty_create(&project_id, "reversed");
        reversed.start_time = Some(10);
        reversed.start_minute = Some(18 * 60);
        reversed.start_granularity = Some("time".to_string());
        reversed.end_time = Some(10);
        reversed.end_minute = Some(12 * 60);
        reversed.end_granularity = Some("time".to_string());

        let mut coarse_without_day = empty_create(&project_id, "coarse without day");
        coarse_without_day.start_time = None;
        coarse_without_day.start_granularity = Some("day".to_string());

        let mut end_without_start = empty_create(&project_id, "end without start");
        end_without_start.start_time = None;
        end_without_start.end_time = Some(10);
        end_without_start.end_granularity = Some("day".to_string());

        let mut explicitly_undated = empty_create(&project_id, "day with none");
        explicitly_undated.start_granularity = Some("none".into());
        for (payload, expected) in [
            (
                explicitly_undated,
                grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (negative_minute, "minute must be between 0 and 1439"),
            (overflow_minute, "minute must be between 0 and 1439"),
            (reversed, "must not precede start timestamp"),
            (
                coarse_without_day,
                grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED,
            ),
            (
                end_without_start,
                grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED,
            ),
        ] {
            let error = agent_event_create_impl(&db, payload).expect_err("invalid date must fail");
            assert!(error.to_string().contains(expected), "{error:#}");
            assert_eq!(table_count(&db, "events"), 0);
            assert_eq!(table_count(&db, "undo_journal"), 0);
            assert_eq!(table_count(&db, "change_events"), 0);
        }
    }

    #[test]
    fn event_create_normalizes_non_time_endpoint_components() {
        let db = test_db();
        let project_id = insert_project(&db);
        let mut payload = empty_create(&project_id, "canonical");
        payload.start_time = Some(10);
        payload.start_minute = Some(18 * 60);
        payload.start_granularity = Some("day".to_string());
        payload.end_time = Some(11);
        payload.end_minute = Some(20 * 60);
        payload.end_granularity = Some("none".to_string());

        let created = agent_event_create_impl(&db, payload).expect("canonical create");
        let event_id = created["entityId"].as_str().expect("entity id");
        assert_eq!(
            event_date_state(&db, event_id),
            EventDateState {
                start_time: Some(10),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: "day".to_string(),
                end_granularity: "none".to_string(),
                version: 1,
            }
        );
    }

    #[test]
    fn event_update_fields_include_explicit_granularity_but_skip_unchanged_day_and_minute() {
        let current = CurrentChronicleRange {
            version: 1,
            start_time: Some(10),
            end_time: None,
            start_minute: Some(60),
            end_minute: None,
            start_granularity: "time".to_string(),
            end_granularity: "none".to_string(),
            precision: "exact".to_string(),
        };
        let canonical = ChronicleDateRange {
            start: ChronicleTimestamp {
                day: current.start_time,
                minute: current.start_minute,
                granularity: &current.start_granularity,
            },
            end: ChronicleTimestamp {
                day: current.end_time,
                minute: current.end_minute,
                granularity: &current.end_granularity,
            },
        };
        let mut patch = empty_update("p1", "e1");
        patch.start_time = current.start_time;
        patch.start_minute = current.start_minute;
        patch.start_granularity = Some(current.start_granularity.clone());
        patch.precision = Some(current.precision.clone());

        let derived = derive_event_update_fields(&patch, &current, canonical, false, None)
            .expect("derive update fields");
        assert_eq!(derived.fields, ["startGranularity", "precision"]);
        assert_eq!(derived.authority_paths, ["/startGranularity", "/precision"]);

        let empty =
            derive_event_update_fields(&empty_update("p1", "e1"), &current, canonical, false, None)
                .expect("derive empty update fields");
        assert!(empty.fields.is_empty());
        assert!(empty.authority_paths.is_empty());
    }

    #[test]
    fn event_update_time_to_day_clears_minute() {
        let db = test_db();
        let project_id = insert_project(&db);
        let mut seed = empty_create(&project_id, "timed");
        seed.start_time = Some(10);
        seed.start_minute = Some(18 * 60);
        seed.start_granularity = Some("time".to_string());
        let created = agent_event_create_impl(&db, seed).expect("timed create");
        let event_id = created["entityId"].as_str().expect("entity id");

        let mut patch = empty_update(&project_id, event_id);
        patch.start_granularity = Some("day".to_string());
        let updated = agent_event_update_impl(&db, patch).expect("time to day");
        assert_eq!(updated["version"], 2);
        assert_eq!(
            event_date_state(&db, event_id),
            EventDateState {
                start_time: Some(10),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: "day".to_string(),
                end_granularity: "none".to_string(),
                version: 2,
            }
        );
    }

    #[test]
    fn event_update_omitted_granularity_promotes_minute_to_time() {
        let db = test_db();
        let project_id = insert_project(&db);
        let mut seed = empty_create(&project_id, "coarse");
        seed.start_time = Some(10);
        seed.start_granularity = Some("day".to_string());
        let created = agent_event_create_impl(&db, seed).expect("coarse create");
        let event_id = created["entityId"].as_str().expect("entity id");

        let mut patch = empty_update(&project_id, event_id);
        patch.start_minute = Some(18 * 60);
        let updated = agent_event_update_impl(&db, patch).expect("minute promotion");
        assert_eq!(updated["version"], 2);
        assert_eq!(
            event_date_state(&db, event_id),
            EventDateState {
                start_time: Some(10),
                end_time: None,
                start_minute: Some(18 * 60),
                end_minute: None,
                start_granularity: "time".to_string(),
                end_granularity: "none".to_string(),
                version: 2,
            }
        );
    }

    #[test]
    fn event_unrelated_update_preserves_legacy_coarse_minute() {
        let db = test_db();
        let project_id = insert_project(&db);
        let mut seed = empty_create(&project_id, "legacy");
        seed.start_time = Some(10);
        seed.start_granularity = Some("day".to_string());
        seed.end_time = Some(10);
        seed.end_granularity = Some("day".to_string());
        let created = agent_event_create_impl(&db, seed).expect("coarse create");
        let event_id = created["entityId"].as_str().expect("entity id").to_string();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE events
                 SET start_minute = ?1, end_minute = ?2
                 WHERE id = ?3",
                rusqlite::params![18 * 60, 12 * 60, event_id],
            )?;
            Ok(())
        })
        .expect("seed legacy minute");

        let mut patch = empty_update(&project_id, &event_id);
        patch.title = Some("renamed".to_string());
        let updated = agent_event_update_impl(&db, patch).expect("unrelated title update");
        assert_eq!(updated["version"], 2);
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("renamed"));
        assert_eq!(
            event_date_state(&db, &event_id),
            EventDateState {
                start_time: Some(10),
                end_time: Some(10),
                start_minute: Some(18 * 60),
                end_minute: Some(12 * 60),
                start_granularity: "day".to_string(),
                end_granularity: "day".to_string(),
                version: 2,
            }
        );
    }

    #[test]
    fn event_update_checks_date_changes_before_normalization() {
        let db = test_db();
        let project = insert_project(&db);
        // 変更の記録の無い行を直接作る（作成の後に SQL で書き換えると、記録の連なりが切れる）。
        let id = uuid::Uuid::new_v4().to_string();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO events
                 (id, project_id, title, ordinal, start_time, start_granularity,
                  precision, kind, created_at, updated_at, version)
                 VALUES (?1, ?2, 'legacy', 'a0', 0, 'day', 'exact', 'generic',
                         datetime('now'), datetime('now'), 1)",
                rusqlite::params![id, project],
            )?;
            Ok(())
        })
        .unwrap();
        let mut clear = empty_update(&project, &id);
        clear.start_granularity = Some("none".into());
        assert_eq!(
            agent_event_update_impl(&db, clear).unwrap_err().to_string(),
            grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED
        );
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE events SET start_time = NULL, start_granularity = 'none' WHERE id = ?1",
                [&id],
            )?;
            Ok(())
        })
        .unwrap();

        let mut patch = empty_update(&project, &id);
        patch.start_time = Some(5);
        patch.start_granularity = Some("none".into());
        assert_eq!(
            agent_event_update_impl(&db, patch.clone())
                .unwrap_err()
                .to_string(),
            grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED
        );
        patch.start_time = None;
        patch.precision = Some("unknown".into());
        assert_eq!(
            agent_event_update_impl(&db, patch.clone()).unwrap_err().to_string(),
            grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED
        );
        patch.title = Some("edited".into());
        patch.precision = Some("exact".into());
        let updated = agent_event_update_impl(&db, patch).unwrap();
        let journal = updated["undoJournalId"].as_str().unwrap();
        for (direction, title, start) in [("undo", "legacy", None), ("redo", "edited", Some(0))] {
            agent_undo_journal_impl(&db, undo_payload(&project, journal, direction)).unwrap();
            assert_eq!(event_title(&db, &id).as_deref(), Some(title));
            assert_eq!(event_start(&db, &id), start);
        }
    }

    #[test]
    fn n4a_typed_writers_preserve_locked_ownership_and_clear_orphan_end() {
        for surface in ["manual", "in-app-agent", "mcp"] {
            let db = test_db();
            let project = insert_project(&db);
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO events (id, project_id, title, end_time, end_granularity, version)
                     VALUES ('legacy', ?1, 'before', 99, 'day', 1)", [&project],
                )?;
                conn.execute(
                    "INSERT INTO narrative_field_authority
                     (project_id, entity_kind, entity_id, field_path, owner_kind, explicit_lock, version, updated_at)
                     VALUES (?1, 'event', 'legacy', '/startTime', 'human', 1, 7, 'locked'),
                            (?1, 'event', 'legacy', '/precision', 'human', 0, 3, 'old')", [&project],
                )?;
                Ok(())
            }).unwrap();
            seed_mcp_event_authority(&db, &project, "legacy", &["/title"]);
            let mut patch = empty_update(&project, "legacy");
            patch.surface = Some(surface.into());
            patch.title = Some("after".into());
            if surface == "mcp" {
                patch.precision = Some("exact".into());
                agent_event_update_with_request_impl(&db, patch, Some("update"), None).unwrap();
            } else {
                let mut context = renderer_agent_context("update", "event-update");
                if surface == "manual" {
                    context.origin = NarrativeChangeOrigin::Human;
                    context.authority_route = "human-direct".into();
                    context.caller = "human-ui".into();
                    context.controls = renderer_authority_fields("human-direct", "human-ui").2;
                    context.provenance = None;
                }
                agent_event_update_with_authority_impl(&db, patch, context).unwrap();
            }
            if surface == "manual" {
                let mut later = empty_update(&project, "legacy");
                later.base_version = 2;
                later.surface = Some("manual".into());
                later.note = Some("another edit".into());
                agent_event_update_impl(&db, later).unwrap();
            }
            db.with_conn(|conn| {
                let updated: bool = conn.query_row(
                    "SELECT title = 'after' AND version = ?1 AND start_time = 0 AND start_minute IS NULL
                        AND start_granularity = 'day' AND end_time IS NULL AND end_minute IS NULL
                        AND end_granularity = 'none' AND precision = 'unknown' FROM events WHERE id = 'legacy'",
                    [if surface == "manual" { 3 } else { 2 }], |r| r.get(0),
                )?;
                assert!(updated, "{surface}");
                for path in crate::narrative_extraction::TEMPORAL_FIELD_PATHS {
                    let (owner, locked, version, when): (String, bool, i64, String) = conn.query_row(
                        "SELECT owner_kind, explicit_lock, version, updated_at FROM narrative_field_authority
                          WHERE project_id = ?1 AND entity_kind = 'event' AND entity_id = 'legacy' AND field_path = ?2",
                        rusqlite::params![project, path], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )?;
                    if *path == "/startTime" {
                        assert_eq!((owner.as_str(), locked, version, when.as_str()), ("human", true, 7, "locked"));
                    } else {
                        assert_eq!((owner.as_str(), locked), ("system", false), "{surface} {path}");
                    }
                }
                Ok(())
            }).unwrap();
        }
    }

    #[test]
    fn n4a_title_edit_repairs_only_start_granularity() {
        for (minute, granularity, locked) in [(None, "day", false), (Some(0), "time", true)] {
            let db = test_db();
            let project = insert_project(&db);
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO events (id, project_id, title, version, start_time, start_minute,
                         start_granularity, end_time, end_minute, end_granularity, precision)
                     VALUES ('legacy', ?1, 'before', 1, 2, ?2, 'none', 5, 45, 'time', 'approx')",
                    rusqlite::params![project, minute],
                )?;
                conn.execute(
                    "INSERT INTO narrative_field_authority (project_id, entity_kind, entity_id,
                         field_path, owner_kind, explicit_lock, version, updated_at)
                     VALUES (?1, 'event', 'legacy', '/startGranularity', 'human', ?2, 7, 'old')",
                    rusqlite::params![project, locked],
                )?;
                Ok(())
            }).unwrap();
            let mut patch = empty_update(&project, "legacy");
            patch.title = Some("after".into());
            agent_event_update_impl(&db, patch).unwrap();
            db.with_conn(|conn| {
                let repaired: bool = conn.query_row(
                    "SELECT title = 'after' AND version = 2 AND start_time = 2 AND start_minute IS ?1
                        AND start_granularity = ?2 AND end_time = 5 AND end_minute = 45
                        AND end_granularity = 'time' AND precision = 'approx' FROM events WHERE id = 'legacy'",
                    rusqlite::params![minute, granularity], |r| r.get(0),
                )?;
                assert!(repaired);
                let (owner, lock, version, when): (String, bool, i64, String) = conn.query_row(
                    "SELECT owner_kind, explicit_lock, version, updated_at FROM narrative_field_authority
                      WHERE entity_id = 'legacy' AND field_path = '/startGranularity'",
                    [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
                if locked {
                    assert_eq!((owner.as_str(), lock, version, when.as_str()), ("human", true, 7, "old"));
                } else {
                    assert_eq!((owner.as_str(), lock, version), ("system", false, 8));
                }
                let system_fields: i64 = conn.query_row(
                    "SELECT count(*) FROM narrative_field_authority WHERE entity_id = 'legacy' AND owner_kind = 'system'",
                    [], |r| r.get(0),
                )?;
                assert_eq!(system_fields, if locked { 0 } else { 1 });
                Ok(())
            }).unwrap();
        }
    }

    #[test]
    fn n4a_association_writes_leave_undated_events_alone() {
        let db = test_db();
        let project = insert_project(&db);
        let codex = insert_codex(&db, &project, "Participant");
        let scene = insert_scene(&db, &project);
        db.with_conn(|conn| {
            conn.execute("INSERT INTO events (id, project_id, title, version)
                          VALUES ('left', ?1, 'left', 1), ('right', ?1, 'right', 1)", [&project])?;
            Ok(())
        }).unwrap();
        agent_event_set_participants_impl(&db, AgentEventParticipantsPayload {
            project_id: project.clone(), session_id: "session".into(), surface: None,
            event_id: "left".into(), base_version: 1, codex_entry_ids: vec![codex], participant_roles: None,
        }).unwrap();
        agent_scene_event_mutate_impl(&db, scene_payload(&project, &scene, "left"), true).unwrap();
        agent_event_relation_mutate_impl(&db, relation_payload(&project, "left", "right"), true).unwrap();
        assert_eq!(event_start(&db, "left"), None);
        assert_eq!(event_start(&db, "right"), None);
    }

    #[test]
    fn event_update_validates_merged_chronicle_dates_without_mutation() {
        let db = test_db();
        let project_id = insert_project(&db);
        let mut seed = empty_create(&project_id, "interval");
        seed.start_time = Some(10);
        seed.start_minute = Some(18 * 60);
        seed.start_granularity = Some("time".to_string());
        seed.end_time = Some(10);
        seed.end_minute = Some(20 * 60);
        seed.end_granularity = Some("time".to_string());
        let created = agent_event_create_impl(&db, seed).expect("valid interval");
        let event_id = created["entityId"].as_str().expect("entity id").to_string();
        let before = event_date_state(&db, &event_id);
        let journals_before = table_count(&db, "undo_journal");
        let changes_before = table_count(&db, "change_events");

        let mut negative_minute = empty_update(&project_id, &event_id);
        negative_minute.start_minute = Some(-1);

        let mut overflow_minute = empty_update(&project_id, &event_id);
        overflow_minute.end_minute = Some(1440);

        let mut reversed = empty_update(&project_id, &event_id);
        reversed.end_minute = Some(12 * 60);

        for (payload, expected) in [
            (negative_minute, "minute must be between 0 and 1439"),
            (overflow_minute, "minute must be between 0 and 1439"),
            (reversed, "must not precede start timestamp"),
        ] {
            let error = agent_event_update_impl(&db, payload).expect_err("invalid date must fail");
            assert!(error.to_string().contains(expected), "{error:#}");
            assert_eq!(event_date_state(&db, &event_id), before);
            assert_eq!(table_count(&db, "undo_journal"), journals_before);
            assert_eq!(table_count(&db, "change_events"), changes_before);
        }
    }

    #[test]
    fn event_participants_reject_stale_base_and_preserve_aggregate() {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex_a = insert_codex(&db, &project_id, "A");
        let codex_b = insert_codex(&db, &project_id, "B");
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);

        let first = agent_event_set_participants_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: 1,
                codex_entry_ids: vec![codex_a.clone()],
                participant_roles: None,
            },
        )
        .expect("fresh participants");
        assert_eq!(first["version"], 2);

        let stale = agent_event_set_participants_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: 1,
                codex_entry_ids: vec![codex_b.clone()],
                participant_roles: None,
            },
        )
        .expect_err("stale participants");

        assert!(stale.to_string().contains("version conflict"));
        assert!(participant_has(&db, &event_id, &codex_a));
        assert!(!participant_has(&db, &event_id, &codex_b));
        assert_eq!(event_version(&db, &event_id), 2);
    }

    #[test]
    fn event_participants_preserve_base_hidden_for_both_agent_surfaces_and_journal() {
        for surface in ["in-app-agent", "mcp"] {
            let db = test_db();
            let project_id = insert_project(&db);
            let codex_a = insert_codex(&db, &project_id, "A");
            let codex_b = insert_codex(&db, &project_id, "B");
            let hidden = insert_codex(&db, &project_id, "Hidden");
            let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE codex_entries SET context_mode = ?1 WHERE id = ?2",
                    rusqlite::params!["hidden", hidden],
                )?;
                Ok(())
            })
            .expect("set base hidden mode");

            agent_event_set_participants_impl(
                &db,
                AgentEventParticipantsPayload {
                    project_id: project_id.clone(),
                    session_id: "sess".to_string(),
                    surface: Some("in-app-agent".to_string()),
                    event_id: event_id.clone(),
                    base_version: 1,
                    codex_entry_ids: vec![codex_a.clone(), hidden.clone()],
                    participant_roles: Some(vec![None, Some("ally".to_string())]),
                },
            )
            .expect("seed participants through the writer");
            seed_mcp_event_authority(&db, &project_id, &event_id, &["/participants"]);

            let request_id = format!("set-hidden-{surface}");
            let result = agent_event_set_participants_with_request_impl(
                &db,
                AgentEventParticipantsPayload {
                    project_id: project_id.clone(),
                    session_id: "sess".to_string(),
                    surface: Some(surface.to_string()),
                    event_id: event_id.clone(),
                    base_version: 2,
                    codex_entry_ids: vec![codex_b.clone()],
                    participant_roles: None,
                },
                Some(&request_id),
            )
            .expect("replace participants");

            assert_eq!(participant_count(&db, &event_id), 2, "surface {surface}");
            assert!(
                !participant_has(&db, &event_id, &codex_a),
                "surface {surface}"
            );
            assert!(
                participant_has(&db, &event_id, &codex_b),
                "surface {surface}"
            );
            assert!(
                participant_has(&db, &event_id, &hidden),
                "surface {surface}"
            );
            assert_eq!(
                participant_role(&db, &event_id, &hidden).as_deref(),
                Some("ally"),
                "surface {surface}"
            );
            assert!(
                !result.to_string().contains(&hidden),
                "the write result must not expose the hidden id"
            );

            let journal_id = result["undoJournalId"]
                .as_str()
                .expect("undo journal id")
                .to_string();
            let (before, after): (String, String) = db
                .with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT before_json, after_json FROM undo_journal WHERE id = ?1",
                        rusqlite::params![journal_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )?)
                })
                .expect("read undo journal");
            let before: Value = serde_json::from_str(&before).expect("before snapshot");
            let after: Value = serde_json::from_str(&after).expect("after snapshot");
            for (snapshot, expected_ids) in [
                (&before, [&codex_a, &hidden]),
                (&after, [&codex_b, &hidden]),
            ] {
                let participants = snapshot["participants"]
                    .as_array()
                    .expect("participant snapshot");
                assert_eq!(participants.len(), 2, "surface {surface}");
                for expected_id in expected_ids {
                    assert!(participants
                        .iter()
                        .any(|participant| participant["codexEntryId"].as_str()
                            == Some(expected_id.as_str())));
                }
            }
            assert!(after["participants"]
                .as_array()
                .unwrap()
                .iter()
                .any(|participant| {
                    participant["codexEntryId"].as_str() == Some(hidden.as_str())
                        && participant["role"].as_str() == Some("ally")
                }));
        }
    }

    #[test]
    fn event_participants_request_role_overrides_hidden_role() {
        let db = test_db();
        let project_id = insert_project(&db);
        let hidden = insert_codex(&db, &project_id, "Hidden");
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET context_mode = ?1 WHERE id = ?2",
                rusqlite::params!["hidden", hidden],
            )?;
            Ok(())
        })
        .expect("set base hidden mode");

        agent_event_set_participants_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: Some("in-app-agent".to_string()),
                event_id: event_id.clone(),
                base_version: 1,
                codex_entry_ids: vec![hidden.clone()],
                participant_roles: Some(vec![Some("ally".to_string())]),
            },
        )
        .expect("seed base hidden participant through the writer");

        agent_event_set_participants_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id,
                session_id: "sess".to_string(),
                surface: Some("in-app-agent".to_string()),
                event_id: event_id.clone(),
                base_version: 2,
                codex_entry_ids: vec![hidden.clone()],
                participant_roles: Some(vec![Some("enemy".to_string())]),
            },
        )
        .expect("replace hidden participant role");

        assert_eq!(participant_count(&db, &event_id), 1);
        assert_eq!(
            participant_role(&db, &event_id, &hidden).as_deref(),
            Some("enemy")
        );
    }

    /// 作者自身の操作（画面の手動編集 = manual、import）は、hidden の参加者も含めて、要求のとおりに
    /// 置き換える（残すと、作者が hidden の参加者を外せない）。省略時（旧経路の in-app-agent 互換）は
    /// AI の書き込みとして、hidden の参加者を残す。
    #[test]
    fn event_participants_author_surfaces_replace_exactly_and_default_surface_preserves() {
        for (surface, hidden_remains) in [
            (Some("manual"), false),
            (Some("import"), false),
            (None, true),
        ] {
            let db = test_db();
            let project_id = insert_project(&db);
            let codex_a = insert_codex(&db, &project_id, "A");
            let codex_b = insert_codex(&db, &project_id, "B");
            let hidden = insert_codex(&db, &project_id, "Hidden");
            let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?1",
                    rusqlite::params![hidden],
                )?;
                Ok(())
            })
            .expect("set base hidden mode");
            agent_event_set_participants_impl(
                &db,
                AgentEventParticipantsPayload {
                    project_id: project_id.clone(),
                    session_id: "sess".to_string(),
                    surface: Some("in-app-agent".to_string()),
                    event_id: event_id.clone(),
                    base_version: 1,
                    codex_entry_ids: vec![codex_a.clone(), hidden.clone()],
                    participant_roles: Some(vec![None, Some("ally".to_string())]),
                },
            )
            .expect("seed participants through the writer");

            agent_event_set_participants_impl(
                &db,
                AgentEventParticipantsPayload {
                    project_id: project_id.clone(),
                    session_id: "sess".to_string(),
                    surface: surface.map(str::to_string),
                    event_id: event_id.clone(),
                    base_version: 2,
                    codex_entry_ids: vec![codex_b.clone()],
                    participant_roles: None,
                },
            )
            .expect("replace participants");

            assert!(
                participant_has(&db, &event_id, &codex_b),
                "surface {surface:?}"
            );
            assert!(
                !participant_has(&db, &event_id, &codex_a),
                "surface {surface:?}"
            );
            assert_eq!(
                participant_has(&db, &event_id, &hidden),
                hidden_remains,
                "surface {surface:?}: the author's own edit must be able to remove a hidden participant; \
                 the default (AI-compatible) surface must keep it"
            );
            assert_eq!(
                participant_count(&db, &event_id),
                if hidden_remains { 2 } else { 1 },
                "surface {surface:?}"
            );
        }
    }

    #[test]
    fn event_participants_preserve_phase_only_hidden_entries_only_for_unknown_surfaces() {
        // hidden の Phase だけを持つ項目は、MCP の読みで見える（Phase の内容だけを隠す。DR-PHC-1）。
        // 参加者の置き換えでも、MCP は残さない。未知の surface だけが従来の強い判定のまま。
        for (surface, hidden_remains) in [
            (Some("mcp"), false),
            (Some("future-ai-surface"), true),
            (Some("in-app-agent"), false),
            (None, false),
        ] {
            let db = test_db();
            let project_id = insert_project(&db);
            let phase_hidden = insert_codex(&db, &project_id, "Phase hidden");
            let requested = insert_codex(&db, &project_id, "Requested");
            let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE codex_entries SET context_mode = 'mentioned' WHERE id = ?1",
                    rusqlite::params![phase_hidden],
                )?;
                conn.execute(
                    "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
                     VALUES ('phase-hidden', ?1, 'Hidden phase', 'hidden')",
                    rusqlite::params![phase_hidden],
                )?;
                Ok(())
            })
            .expect("seed phase-only hidden mode");

            agent_event_set_participants_impl(
                &db,
                AgentEventParticipantsPayload {
                    project_id: project_id.clone(),
                    session_id: "sess".to_string(),
                    surface: surface.map(str::to_string),
                    event_id: event_id.clone(),
                    base_version: 1,
                    codex_entry_ids: vec![phase_hidden.clone()],
                    participant_roles: Some(vec![Some("ally".to_string())]),
                },
            )
            .expect("seed phase-only hidden participant through the writer");

            agent_event_set_participants_impl(
                &db,
                AgentEventParticipantsPayload {
                    project_id,
                    session_id: "sess".to_string(),
                    surface: surface.map(str::to_string),
                    event_id: event_id.clone(),
                    base_version: 2,
                    codex_entry_ids: vec![requested.clone()],
                    participant_roles: None,
                },
            )
            .expect("replace participants");

            assert_eq!(
                participant_count(&db, &event_id),
                if hidden_remains { 2 } else { 1 }
            );
            assert!(participant_has(&db, &event_id, &requested));
            assert_eq!(
                participant_has(&db, &event_id, &phase_hidden),
                hidden_remains,
                "surface {surface:?}"
            );
            if hidden_remains {
                assert_eq!(
                    participant_role(&db, &event_id, &phase_hidden).as_deref(),
                    Some("ally"),
                    "surface {surface:?}"
                );
            }
        }
    }

    #[test]
    fn event_participants_mcp_retains_unknown_override_entries() {
        // MCP の読みは、hidden でない不明な値の override の Phase を持つ項目を閉じる（防御。DR-PHC-1）。
        // 書き込みも同じ項目を「見えない」側として残す。アプリ内の Agent は base だけを見る。
        for (surface, retained) in [(Some("mcp"), true), (Some("in-app-agent"), false)] {
            let db = test_db();
            let project_id = insert_project(&db);
            let unknown_override = insert_codex(&db, &project_id, "Unknown override");
            let requested = insert_codex(&db, &project_id, "Requested");
            let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE codex_entries SET context_mode = 'mentioned' WHERE id = ?1",
                    rusqlite::params![unknown_override],
                )?;
                // schema の CHECK は不明な値を通さない。防御の判定を試すので、この挿入の間だけ外す。
                conn.execute_batch("PRAGMA ignore_check_constraints = ON")?;
                conn.execute(
                    "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
                     VALUES ('phase-unknown', ?1, 'Unknown phase', 'unknown')",
                    rusqlite::params![unknown_override],
                )?;
                conn.execute_batch("PRAGMA ignore_check_constraints = OFF")?;
                Ok(())
            })
            .expect("seed unknown override");

            agent_event_set_participants_impl(
                &db,
                AgentEventParticipantsPayload {
                    project_id: project_id.clone(),
                    session_id: "sess".to_string(),
                    surface: Some("in-app-agent".to_string()),
                    event_id: event_id.clone(),
                    base_version: 1,
                    codex_entry_ids: vec![unknown_override.clone()],
                    participant_roles: Some(vec![Some("ally".to_string())]),
                },
            )
            .expect("seed unknown override participant through the writer");
            seed_mcp_event_authority(&db, &project_id, &event_id, &["/participants"]);

            agent_event_set_participants_impl(
                &db,
                AgentEventParticipantsPayload {
                    project_id,
                    session_id: "sess".to_string(),
                    surface: surface.map(str::to_string),
                    event_id: event_id.clone(),
                    base_version: 2,
                    codex_entry_ids: vec![requested.clone()],
                    participant_roles: None,
                },
            )
            .expect("replace participants");

            assert!(participant_has(&db, &event_id, &requested));
            assert_eq!(
                participant_has(&db, &event_id, &unknown_override),
                retained,
                "surface {surface:?}"
            );
        }
    }

    #[derive(Clone, Copy, Debug)]
    enum EventCodexReferenceWrite {
        CreatePrimary,
        CreateLocation,
        CreateParticipant,
        UpdatePrimary,
        UpdateLocation,
        SetParticipants,
    }

    fn event_codex_reference_write(
        db: &Database,
        project_id: &str,
        event_id: &str,
        reference: EventCodexReferenceWrite,
        codex_id: &str,
        surface: Option<&str>,
    ) -> anyhow::Result<Value> {
        match reference {
            EventCodexReferenceWrite::CreatePrimary
            | EventCodexReferenceWrite::CreateLocation
            | EventCodexReferenceWrite::CreateParticipant => {
                let mut payload = empty_create(project_id, "Referenced");
                payload.event_id = Some(event_id.to_string());
                payload.surface = surface.map(str::to_string);
                match reference {
                    EventCodexReferenceWrite::CreatePrimary => {
                        payload.primary_codex_id = Some(codex_id.to_string());
                    }
                    EventCodexReferenceWrite::CreateLocation => {
                        payload.location_codex_id = Some(codex_id.to_string());
                    }
                    EventCodexReferenceWrite::CreateParticipant => {
                        payload.participant_codex_ids = Some(vec![codex_id.to_string()]);
                    }
                    _ => unreachable!(),
                }
                agent_event_create_impl(db, payload)
            }
            EventCodexReferenceWrite::UpdatePrimary | EventCodexReferenceWrite::UpdateLocation => {
                let mut payload = empty_update(project_id, event_id);
                payload.surface = surface.map(str::to_string);
                payload.base_version = event_version(db, event_id);
                set_event_codex_patch(&mut payload, match reference {
                    EventCodexReferenceWrite::UpdatePrimary => "primaryCodexId",
                    _ => "locationCodexId",
                }, Some(codex_id.to_string()));
                agent_event_update_impl(db, payload)
            }
            EventCodexReferenceWrite::SetParticipants => {
                agent_event_set_participants_impl(
                    db,
                    AgentEventParticipantsPayload {
                        project_id: project_id.to_string(),
                        session_id: "sess".to_string(),
                        surface: surface.map(str::to_string),
                        event_id: event_id.to_string(),
                        base_version: event_version(db, event_id),
                        codex_entry_ids: vec![codex_id.to_string()],
                        participant_roles: None,
                    },
                )
            }
        }
    }

    fn assert_event_codex_reference_written(
        db: &Database,
        event_id: &str,
        reference: EventCodexReferenceWrite,
        codex_id: &str,
    ) {
        match reference {
            EventCodexReferenceWrite::CreatePrimary | EventCodexReferenceWrite::UpdatePrimary => {
                assert_eq!(event_primary_codex(db, event_id).as_deref(), Some(codex_id));
            }
            EventCodexReferenceWrite::CreateLocation | EventCodexReferenceWrite::UpdateLocation => {
                assert_eq!(event_scalar_references(db, event_id).1.as_deref(), Some(codex_id));
            }
            EventCodexReferenceWrite::CreateParticipant
            | EventCodexReferenceWrite::SetParticipants => {
                assert!(participant_has(db, event_id, codex_id));
            }
        }
    }

    #[derive(Clone, Copy, Debug)]
    enum EventCodexVisibility {
        BaseHidden,
        UnknownOverride,
        HiddenPhaseOnly,
        Public,
        Missing,
    }

    fn seed_event_reference_codex(
        db: &Database,
        project_id: &str,
        visibility: EventCodexVisibility,
    ) -> String {
        if matches!(visibility, EventCodexVisibility::Missing) {
            return "missing-codex".to_string();
        }
        let codex_id = insert_codex(db, project_id, "Reference target");
        db.with_conn(|conn| {
            match visibility {
                EventCodexVisibility::BaseHidden => {
                    conn.execute(
                        "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?1",
                        rusqlite::params![codex_id],
                    )?;
                }
                EventCodexVisibility::UnknownOverride => {
                    conn.execute(
                        "UPDATE codex_entries SET context_mode = 'mentioned' WHERE id = ?1",
                        rusqlite::params![codex_id],
                    )?;
                    conn.execute_batch("PRAGMA ignore_check_constraints = ON")?;
                    conn.execute(
                        "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
                         VALUES ('unknown-override-phase', ?1, 'Unknown override', 'future-mode')",
                        rusqlite::params![codex_id],
                    )?;
                    conn.execute_batch("PRAGMA ignore_check_constraints = OFF")?;
                }
                EventCodexVisibility::HiddenPhaseOnly => {
                    conn.execute(
                        "UPDATE codex_entries SET context_mode = 'always' WHERE id = ?1",
                        rusqlite::params![codex_id],
                    )?;
                    conn.execute(
                        "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
                         VALUES ('hidden-phase-only', ?1, 'Hidden phase', 'hidden')",
                        rusqlite::params![codex_id],
                    )?;
                }
                EventCodexVisibility::Public => {
                    conn.execute(
                        "UPDATE codex_entries SET context_mode = 'always' WHERE id = ?1",
                        rusqlite::params![codex_id],
                    )?;
                }
                EventCodexVisibility::Missing => unreachable!(),
            }
            Ok(())
        })
        .expect("seed event reference visibility");
        codex_id
    }

    fn seed_mcp_event_reference_authority(
        db: &Database,
        project_id: &str,
        event_id: &str,
        reference: EventCodexReferenceWrite,
    ) {
        let field = match reference {
            EventCodexReferenceWrite::UpdatePrimary => Some("/primaryCodexId"),
            EventCodexReferenceWrite::UpdateLocation => Some("/locationCodexId"),
            EventCodexReferenceWrite::SetParticipants => Some("/participants"),
            _ => None,
        };
        if let Some(field) = field {
            seed_mcp_event_authority(db, project_id, event_id, &[field]);
        }
    }

    fn event_reference_effect_counts(db: &Database, event_id: &str) -> (i64, i64, i64) {
        (
            event_count(db, event_id),
            scalar_count(
                db,
                "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
                event_id,
                None,
            ),
            scalar_count(
                db,
                "SELECT COUNT(*) FROM change_events WHERE entity_id = ?1",
                event_id,
                None,
            ),
        )
    }

    fn assert_mcp_codex_reference_is_not_found(
        db: &Database,
        project_id: &str,
        event_id: &str,
        reference: EventCodexReferenceWrite,
        codex_id: &str,
    ) -> String {
        let before_counts = event_reference_effect_counts(db, event_id);
        let before_snapshot = if before_counts.0 == 0 {
            None
        } else {
            Some(
                db.with_conn(|conn| collect_event_snapshot(conn, event_id))
                    .expect("snapshot before rejected reference"),
            )
        };
        let message = event_codex_reference_write(
            db,
            project_id,
            event_id,
            reference,
            codex_id,
            Some("mcp"),
        )
        .expect_err("hidden or missing MCP Codex reference must be rejected")
        .to_string();
        assert_eq!(
            message,
            format!("codex entry '{codex_id}' not found in project '{project_id}'")
        );
        assert_eq!(event_reference_effect_counts(db, event_id), before_counts);
        if let Some(before) = before_snapshot {
            assert_eq!(
                db.with_conn(|conn| collect_event_snapshot(conn, event_id))
                    .expect("snapshot after rejected reference"),
                before
            );
        }
        message
    }

    fn normalize_reference_id(message: &str, codex_id: &str) -> String {
        message.replace(codex_id, "<codex-id>")
    }

    #[test]
    fn event_mcp_hidden_and_missing_codex_references_are_indistinguishable_and_atomic() {
        for reference in [
            EventCodexReferenceWrite::CreatePrimary,
            EventCodexReferenceWrite::CreateLocation,
            EventCodexReferenceWrite::CreateParticipant,
            EventCodexReferenceWrite::UpdatePrimary,
            EventCodexReferenceWrite::UpdateLocation,
            EventCodexReferenceWrite::SetParticipants,
        ] {
            let db = test_db();
            let project_id = insert_project(&db);
            let hidden = seed_event_reference_codex(
                &db,
                &project_id,
                EventCodexVisibility::BaseHidden,
            );
            let unknown_override = seed_event_reference_codex(
                &db,
                &project_id,
                EventCodexVisibility::UnknownOverride,
            );
            let missing = seed_event_reference_codex(
                &db,
                &project_id,
                EventCodexVisibility::Missing,
            );
            let is_create = matches!(
                reference,
                EventCodexReferenceWrite::CreatePrimary
                    | EventCodexReferenceWrite::CreateLocation
                    | EventCodexReferenceWrite::CreateParticipant
            );
            let event_id = if is_create {
                "candidate-event".to_string()
            } else {
                create_event(&db, &project_id, "Seed", vec![], vec![]).0
            };
            seed_mcp_event_reference_authority(&db, &project_id, &event_id, reference);

            let hidden_error = assert_mcp_codex_reference_is_not_found(
                &db,
                &project_id,
                &event_id,
                reference,
                &hidden,
            );
            let unknown_error = assert_mcp_codex_reference_is_not_found(
                &db,
                &project_id,
                &event_id,
                reference,
                &unknown_override,
            );
            let missing_error = assert_mcp_codex_reference_is_not_found(
                &db,
                &project_id,
                &event_id,
                reference,
                &missing,
            );
            assert_eq!(
                normalize_reference_id(&hidden_error, &hidden),
                normalize_reference_id(&missing_error, &missing),
                "base-hidden reference: {reference:?}"
            );
            assert_eq!(
                normalize_reference_id(&unknown_error, &unknown_override),
                normalize_reference_id(&missing_error, &missing),
                "unknown override reference: {reference:?}"
            );
        }
    }

    #[test]
    fn event_mcp_can_reference_public_and_hidden_phase_only_codex() {
        for visibility in [
            EventCodexVisibility::Public,
            EventCodexVisibility::HiddenPhaseOnly,
        ] {
            for reference in [
                EventCodexReferenceWrite::CreatePrimary,
                EventCodexReferenceWrite::CreateLocation,
                EventCodexReferenceWrite::CreateParticipant,
                EventCodexReferenceWrite::UpdatePrimary,
                EventCodexReferenceWrite::UpdateLocation,
                EventCodexReferenceWrite::SetParticipants,
            ] {
                let db = test_db();
                let project_id = insert_project(&db);
                let codex_id = seed_event_reference_codex(&db, &project_id, visibility);
                let event_id = if matches!(
                    reference,
                    EventCodexReferenceWrite::CreatePrimary
                        | EventCodexReferenceWrite::CreateLocation
                        | EventCodexReferenceWrite::CreateParticipant
                ) {
                    "candidate-event".to_string()
                } else {
                    create_event(&db, &project_id, "Seed", vec![], vec![]).0
                };
                seed_mcp_event_reference_authority(&db, &project_id, &event_id, reference);

                event_codex_reference_write(
                    &db,
                    &project_id,
                    &event_id,
                    reference,
                    &codex_id,
                    Some("mcp"),
                )
                .unwrap_or_else(|error| {
                    panic!("{visibility:?} reference {reference:?} must be allowed: {error}")
                });
                assert_event_codex_reference_written(&db, &event_id, reference, &codex_id);
            }
        }
    }

    #[test]
    fn event_writes_do_not_add_hidden_codex_rejections_to_other_surfaces() {
        for surface in [
            Some("in-app-agent"),
            Some("manual"),
            Some("import"),
            None,
            Some("future-surface"),
        ] {
            for reference in [
                EventCodexReferenceWrite::CreatePrimary,
                EventCodexReferenceWrite::CreateLocation,
                EventCodexReferenceWrite::CreateParticipant,
                EventCodexReferenceWrite::UpdatePrimary,
                EventCodexReferenceWrite::UpdateLocation,
                EventCodexReferenceWrite::SetParticipants,
            ] {
                let db = test_db();
                let project_id = insert_project(&db);
                let hidden = insert_codex(&db, &project_id, "Hidden");
                db.with_conn(|conn| {
                    conn.execute(
                        "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?1",
                        rusqlite::params![hidden],
                    )?;
                    Ok(())
                })
                .expect("seed base-hidden Codex");

                let event_id = if matches!(
                    reference,
                    EventCodexReferenceWrite::CreatePrimary
                        | EventCodexReferenceWrite::CreateLocation
                        | EventCodexReferenceWrite::CreateParticipant
                ) {
                    "candidate-event".to_string()
                } else {
                    create_event(&db, &project_id, "Seed", vec![], vec![]).0
                };

                let result = event_codex_reference_write(
                    &db,
                    &project_id,
                    &event_id,
                    reference,
                    &hidden,
                    surface,
                );
                result.unwrap_or_else(|error| {
                    panic!(
                        "surface {surface:?}, {reference:?} must retain current behavior: {error}"
                    )
                });
                assert_event_codex_reference_written(&db, &event_id, reference, &hidden);
            }
        }
    }

    #[test]
    fn event_participants_schema_rejects_missing_codex_foreign_key() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);
        db.with_conn(|conn| {
            let foreign_keys: i64 = conn.query_row("PRAGMA foreign_keys", [], |row| row.get(0))?;
            assert_eq!(foreign_keys, 1, "test_db must enforce schema foreign keys");
            let error = conn
                .execute(
                    "INSERT INTO event_participants (event_id, codex_entry_id)
                     VALUES (?1, 'missing-codex-entry')",
                    rusqlite::params![event_id],
                )
                .expect_err("missing codex entry must violate the foreign key");
            assert!(
                error.to_string().contains("FOREIGN KEY constraint failed"),
                "{error}"
            );
            Ok(())
        })
        .expect("verify event_participants foreign key");
    }

    #[test]
    fn event_detail_create_update_and_undo_round_trip() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "e", vec![], vec![]);
        // 新規作成時は detail 未指定 → NULL。
        assert_eq!(event_detail(&db, &event_id), None);

        // 詳細をセット（ProseMirror JSON 文字列）。
        let doc_a = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"詳細A"}]}]}"#;
        let mut p1 = empty_update(&project_id, &event_id);
        p1.detail = Some(doc_a.to_string());
        agent_event_update_impl(&db, p1).unwrap();
        assert_eq!(event_detail(&db, &event_id).as_deref(), Some(doc_a));

        // 別の詳細へ更新し、戻りスナップショットで undo すると detailA に戻る。
        let doc_b = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"詳細B"}]}]}"#;
        let mut p2 = empty_update(&project_id, &event_id);
        p2.base_version = 2;
        p2.detail = Some(doc_b.to_string());
        let res = agent_event_update_impl(&db, p2).unwrap();
        assert_eq!(event_detail(&db, &event_id).as_deref(), Some(doc_b));

        let journal_id = res["undoJournalId"].as_str().unwrap().to_string();
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo")).unwrap();
        assert_eq!(event_detail(&db, &event_id).as_deref(), Some(doc_a));
    }

    #[test]
    fn event_update_empty_primary_codex_clears_to_null() {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex = insert_codex(&db, &project_id, "Alice");
        let (event_id, _) = create_event(&db, &project_id, "e", vec![], vec![]);
        // レーン割当。
        let mut p1 = empty_update(&project_id, &event_id);
        p1.primary_codex_id = Some(codex.clone());
        agent_event_update_impl(&db, p1).unwrap();
        assert_eq!(event_primary_codex(&db, &event_id), Some(codex));
        // "" で未割当へ戻す（D&D で未割当レーンへ移動）。NULL クリアされる。
        let mut p2 = empty_update(&project_id, &event_id);
        p2.base_version = 2;
        p2.primary_codex_id = Some(String::new());
        agent_event_update_impl(&db, p2).unwrap();
        assert_eq!(event_primary_codex(&db, &event_id), None);
    }

    #[test]
    fn event_create_rejects_cross_project_scalar_references_atomically() {
        let db = test_db();
        let local_project = insert_project(&db);
        let foreign_project = insert_project(&db);
        let foreign_codex = insert_codex(&db, &foreign_project, "Foreign");
        let foreign_scene = insert_scene(&db, &foreign_project);

        let mut primary = empty_create(&local_project, "foreign primary");
        primary.primary_codex_id = Some(foreign_codex.clone());
        let error =
            agent_event_create_impl(&db, primary).expect_err("foreign primary must be rejected");
        assert!(error.to_string().contains("not found in project"));

        let mut location = empty_create(&local_project, "foreign location");
        location.location_codex_id = Some(foreign_codex);
        let error =
            agent_event_create_impl(&db, location).expect_err("foreign location must be rejected");
        assert!(error.to_string().contains("not found in project"));

        let mut reveal = empty_create(&local_project, "foreign reveal");
        reveal.reveal_scene_id = Some(foreign_scene);
        let error =
            agent_event_create_impl(&db, reveal).expect_err("foreign reveal must be rejected");
        assert!(error.to_string().contains("not found in project"));

        db.with_conn(|conn| {
            let events: i64 = conn.query_row(
                "SELECT COUNT(*) FROM events WHERE project_id = ?1",
                rusqlite::params![local_project],
                |row| row.get(0),
            )?;
            let journals: i64 =
                conn.query_row("SELECT COUNT(*) FROM undo_journal", [], |row| row.get(0))?;
            let changes: i64 =
                conn.query_row("SELECT COUNT(*) FROM change_events", [], |row| row.get(0))?;
            assert_eq!(events, 0, "invalid creates must not leave an event row");
            assert_eq!(journals, 0, "invalid creates must not leave a journal row");
            assert_eq!(changes, 0, "invalid creates must not emit a change event");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn event_create_allows_same_project_and_null_scalar_references() {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex = insert_codex(&db, &project_id, "Local");
        let scene = insert_scene(&db, &project_id);

        let mut local = empty_create(&project_id, "local references");
        local.primary_codex_id = Some(codex.clone());
        local.location_codex_id = Some(codex.clone());
        local.reveal_scene_id = Some(scene.clone());
        let local_result = agent_event_create_impl(&db, local).expect("local references");
        let local_id = local_result["entityId"].as_str().expect("entityId");
        assert_eq!(
            event_scalar_references(&db, local_id),
            (Some(codex.clone()), Some(codex), Some(scene))
        );

        let null_result =
            agent_event_create_impl(&db, empty_create(&project_id, "null references"))
                .expect("null references");
        let null_id = null_result["entityId"].as_str().expect("entityId");
        assert_eq!(event_scalar_references(&db, null_id), (None, None, None));
    }

    fn assert_ai_cannot_change_base_hidden_event_reference(field: &str, field_path: &str) {
        for surface in ["mcp", "in-app-agent"] {
            let db = test_db();
            let project_id = insert_project(&db);
            let hidden = insert_codex(&db, &project_id, "Hidden");
            let replacement = insert_codex(&db, &project_id, "Replacement");
            let (event_id, _) = create_event(&db, &project_id, "Unchanged", vec![], vec![]);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?1",
                    rusqlite::params![hidden],
                )?;
                Ok(())
            })
            .expect("seed base hidden event reference");
            seed_event_codex_reference(&db, &project_id, &event_id, field, &hidden);
            if surface == "mcp" {
                seed_mcp_event_authority(&db, &project_id, &event_id, &[field_path, "/title"]);
            }

            for requested in [replacement.clone(), String::new()] {
                let mut update = empty_update(&project_id, &event_id);
                update.surface = Some(surface.to_string());
                update.base_version = 2;
                set_event_codex_patch(&mut update, field, Some(requested));
                let before = db
                    .with_conn(|conn| collect_event_snapshot(conn, &event_id))
                    .expect("snapshot before protected update");
                let journals_before = scalar_count(
                    &db,
                    "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
                    &event_id,
                    None,
                );
                let changes_before = scalar_count(
                    &db,
                    "SELECT COUNT(*) FROM change_events WHERE entity_id = ?1",
                    &event_id,
                    None,
                );

                let error = agent_event_update_impl(&db, update)
                    .expect_err("AI cannot change a base-hidden event reference");
                assert_eq!(
                    error.to_string(),
                    [field, "cannot", "be changed", "on this event"].join(" "),
                    "surface {surface}, field {field}"
                );
                assert_eq!(
                    db.with_conn(|conn| collect_event_snapshot(conn, &event_id))
                        .expect("snapshot after protected update"),
                    before,
                    "surface {surface}, field {field}: event row and links stay unchanged"
                );
                assert_eq!(
                    scalar_count(
                        &db,
                        "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
                        &event_id,
                        None,
                    ),
                    journals_before,
                    "surface {surface}, field {field}: no undo journal"
                );
                assert_eq!(
                    scalar_count(
                        &db,
                        "SELECT COUNT(*) FROM change_events WHERE entity_id = ?1",
                        &event_id,
                        None,
                    ),
                    changes_before,
                    "surface {surface}, field {field}: no change event"
                );
            }

            let mut same_value = empty_update(&project_id, &event_id);
            same_value.surface = Some(surface.to_string());
            same_value.base_version = 2;
            set_event_codex_patch(&mut same_value, field, Some(hidden.clone()));
            let unchanged = agent_event_update_impl(&db, same_value);
            let base_version = if surface == "mcp" {
                let error = unchanged.expect_err("MCP must not expose a hidden reference id");
                assert_eq!(
                    error.to_string(),
                    format!(
                        "codex entry '{hidden}' not found in project '{project_id}'"
                    )
                );
                2
            } else {
                assert_eq!(unchanged.unwrap()["version"], 3);
                3
            };

            let mut title_only = empty_update(&project_id, &event_id);
            title_only.surface = Some(surface.to_string());
            title_only.base_version = base_version;
            title_only.title = Some("Title updated".to_string());
            agent_event_update_impl(&db, title_only)
                .expect("title-only update leaves hidden reference untouched");
            assert_eq!(
                event_title(&db, &event_id).as_deref(),
                Some("Title updated")
            );
            assert_eq!(event_version(&db, &event_id), base_version + 1);
            assert_eq!(
                if field == "primaryCodexId" {
                    event_primary_codex(&db, &event_id)
                } else {
                    event_scalar_references(&db, &event_id).1
                },
                Some(hidden)
            );
        }
    }

    #[test]
    fn event_update_rejects_ai_changes_to_base_hidden_primary() {
        assert_ai_cannot_change_base_hidden_event_reference("primaryCodexId", "/primaryCodexId");
    }

    #[test]
    fn event_update_rejects_ai_changes_to_base_hidden_location() {
        assert_ai_cannot_change_base_hidden_event_reference("locationCodexId", "/locationCodexId");
    }

    #[test]
    fn event_update_applies_surface_specific_phase_hidden_guard() {
        // hidden の Phase だけを持つ項目は、MCP の読みで見える（DR-PHC-1）ので、MCP も差し替えられる。
        // 未知の surface だけが従来の強い判定のまま。
        for (surface, rejects) in [
            (Some("mcp"), false),
            (Some("future-ai-surface"), true),
            (Some("in-app-agent"), false),
            (None, false),
        ] {
            let db = test_db();
            let project_id = insert_project(&db);
            let phase_hidden = insert_codex(&db, &project_id, "Phase hidden");
            let replacement = insert_codex(&db, &project_id, "Replacement");
            let (event_id, _) = create_event(&db, &project_id, "Unchanged", vec![], vec![]);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE codex_entries SET context_mode = 'mentioned' WHERE id = ?1",
                    rusqlite::params![phase_hidden],
                )?;
                conn.execute(
                    "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
                     VALUES ('event-phase-hidden', ?1, 'Hidden phase', 'hidden')",
                    rusqlite::params![phase_hidden],
                )?;
                Ok(())
            })
            .expect("seed phase-only hidden primary reference");
            seed_event_codex_reference(
                &db,
                &project_id,
                &event_id,
                "primaryCodexId",
                &phase_hidden,
            );
            if surface == Some("mcp") {
                seed_mcp_event_authority(&db, &project_id, &event_id, &["/primaryCodexId"]);
            }

            let mut update = empty_update(&project_id, &event_id);
            update.surface = surface.map(str::to_string);
            update.base_version = 2;
            update.primary_codex_id = Some(replacement.clone());
            let before = db
                .with_conn(|conn| collect_event_snapshot(conn, &event_id))
                .expect("snapshot before phase-only hidden update");
            let journals_before = scalar_count(
                &db,
                "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
                &event_id,
                None,
            );
            let changes_before = scalar_count(
                &db,
                "SELECT COUNT(*) FROM change_events WHERE entity_id = ?1",
                &event_id,
                None,
            );

            let result = agent_event_update_impl(&db, update);
            assert_eq!(result.is_err(), rejects, "surface {surface:?}");
            if rejects {
                let error = result.expect_err("MCP must protect a phase-only hidden reference");
                assert_eq!(
                    error.to_string(),
                    ["primaryCodexId", "cannot", "be changed", "on this event"].join(" ")
                );
                assert_eq!(
                    db.with_conn(|conn| collect_event_snapshot(conn, &event_id))
                        .expect("snapshot after blocked phase-only update"),
                    before
                );
                assert_eq!(
                    scalar_count(
                        &db,
                        "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
                        &event_id,
                        None,
                    ),
                    journals_before
                );
                assert_eq!(
                    scalar_count(
                        &db,
                        "SELECT COUNT(*) FROM change_events WHERE entity_id = ?1",
                        &event_id,
                        None,
                    ),
                    changes_before
                );
            } else {
                assert_eq!(result.unwrap()["version"], 3, "surface {surface:?}");
                assert_eq!(event_primary_codex(&db, &event_id), Some(replacement));
            }
        }
    }

    #[test]
    fn event_update_author_surfaces_can_change_base_hidden_primary_and_location() {
        for surface in ["manual", "import"] {
            for field in ["primaryCodexId", "locationCodexId"] {
                let db = test_db();
                let project_id = insert_project(&db);
                let hidden = insert_codex(&db, &project_id, "Hidden");
                let replacement = insert_codex(&db, &project_id, "Replacement");
                let (event_id, _) = create_event(&db, &project_id, "Unchanged", vec![], vec![]);
                db.with_conn(|conn| {
                    conn.execute(
                        "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?1",
                        rusqlite::params![hidden],
                    )?;
                    Ok(())
                })
                .expect("seed base hidden author reference");
                seed_event_codex_reference(&db, &project_id, &event_id, field, &hidden);

                let mut update = empty_update(&project_id, &event_id);
                update.surface = Some(surface.to_string());
                update.base_version = 2;
                set_event_codex_patch(&mut update, field, Some(replacement.clone()));
                agent_event_update_impl(&db, update)
                    .expect("author surfaces can replace a base-hidden reference");
                assert_eq!(
                    event_version(&db, &event_id),
                    3,
                    "surface {surface}, field {field}"
                );
                assert_eq!(
                    if field == "primaryCodexId" {
                        event_primary_codex(&db, &event_id)
                    } else {
                        event_scalar_references(&db, &event_id).1
                    },
                    Some(replacement),
                    "surface {surface}, field {field}"
                );
            }
        }
    }

    #[test]
    fn event_update_ai_can_change_visible_and_null_primary_and_location() {
        for surface in ["mcp", "in-app-agent"] {
            for field in ["primaryCodexId", "locationCodexId"] {
                for current_is_visible in [true, false] {
                    let db = test_db();
                    let project_id = insert_project(&db);
                    let visible = insert_codex(&db, &project_id, "Visible");
                    let replacement = insert_codex(&db, &project_id, "Replacement");
                    let (event_id, _) = create_event(&db, &project_id, "Seed", vec![], vec![]);
                    if current_is_visible {
                        seed_event_codex_reference(&db, &project_id, &event_id, field, &visible);
                    }
                    if surface == "mcp" {
                        let field_path = if field == "primaryCodexId" {
                            "/primaryCodexId"
                        } else {
                            "/locationCodexId"
                        };
                        seed_mcp_event_authority(&db, &project_id, &event_id, &[field_path]);
                    }

                    let mut update = empty_update(&project_id, &event_id);
                    update.surface = Some(surface.to_string());
                    if current_is_visible {
                        update.base_version = 2;
                    }
                    set_event_codex_patch(&mut update, field, Some(replacement.clone()));
                    let result = agent_event_update_impl(&db, update)
                        .expect("AI can change a visible or unassigned reference");
                    assert_eq!(
                        result["version"],
                        if current_is_visible { 3 } else { 2 },
                        "surface {surface}, field {field}"
                    );
                    assert_eq!(
                        if field == "primaryCodexId" {
                            event_primary_codex(&db, &event_id)
                        } else {
                            event_scalar_references(&db, &event_id).1
                        },
                        Some(replacement),
                        "surface {surface}, field {field}, current visible={current_is_visible}"
                    );
                }
            }
        }
    }

    #[test]
    fn event_update_idempotent_retry_precedes_hidden_reference_guard() {
        let db = test_db();
        let project_id = insert_project(&db);
        let initial = insert_codex(&db, &project_id, "Initial");
        let requested = insert_codex(&db, &project_id, "Requested");
        let (event_id, _) = create_event(&db, &project_id, "Seed", vec![], vec![]);
        seed_event_codex_reference(&db, &project_id, &event_id, "primaryCodexId", &initial);
        seed_mcp_event_authority(&db, &project_id, &event_id, &["/primaryCodexId"]);

        let mut update = empty_update(&project_id, &event_id);
        update.surface = Some("mcp".to_string());
        update.base_version = 2;
        update.primary_codex_id = Some(requested.clone());
        let first =
            agent_event_update_with_request_impl(&db, update.clone(), Some("hidden-retry"), None)
                .expect("first update");
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = ?1",
                rusqlite::params![initial],
            )?;
            Ok(())
        })
        .expect("make the initial reference hidden before retry");
        let mut restore = empty_update(&project_id, &event_id);
        restore.surface = Some("manual".to_string());
        restore.base_version = 3;
        restore.primary_codex_id = Some(initial.clone());
        agent_event_update_impl(&db, restore)
            .expect("make a different hidden reference current before retry");

        let retry = agent_event_update_with_request_impl(&db, update, Some("hidden-retry"), None)
            .expect("successful request retry replays before the hidden-reference check");
        assert_eq!(retry, first);
        assert_eq!(event_primary_codex(&db, &event_id), Some(initial));
        assert_eq!(event_version(&db, &event_id), 4);
        assert_ne!(requested, event_primary_codex(&db, &event_id).unwrap());
    }

    #[test]
    fn event_update_rejects_cross_project_scalar_references_atomically() {
        let db = test_db();
        let local_project = insert_project(&db);
        let foreign_project = insert_project(&db);
        let local_codex = insert_codex(&db, &local_project, "Local");
        let foreign_codex = insert_codex(&db, &foreign_project, "Foreign");
        let local_scene = insert_scene(&db, &local_project);
        let foreign_scene = insert_scene(&db, &foreign_project);
        let (event_id, _) = create_event(&db, &local_project, "unchanged", vec![], vec![]);

        let journals_before = scalar_count(
            &db,
            "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
            &event_id,
            None,
        );
        let changes_before = scalar_count(
            &db,
            "SELECT COUNT(*) FROM change_events WHERE entity_id = ?1",
            &event_id,
            None,
        );

        let mut primary = empty_update(&local_project, &event_id);
        primary.base_version = 1;
        primary.title = Some("invalid primary".to_string());
        primary.primary_codex_id = Some(foreign_codex.clone());
        let error =
            agent_event_update_impl(&db, primary).expect_err("foreign primary must be rejected");
        assert!(error.to_string().contains("not found in project"));

        let mut location = empty_update(&local_project, &event_id);
        location.base_version = 1;
        location.title = Some("invalid location".to_string());
        location.location_codex_id = Some(foreign_codex);
        let error =
            agent_event_update_impl(&db, location).expect_err("foreign location must be rejected");
        assert!(error.to_string().contains("not found in project"));

        let mut reveal = empty_update(&local_project, &event_id);
        reveal.base_version = 1;
        reveal.title = Some("invalid reveal".to_string());
        reveal.reveal_scene_id = Some(foreign_scene);
        let error =
            agent_event_update_impl(&db, reveal).expect_err("foreign reveal must be rejected");
        assert!(error.to_string().contains("not found in project"));

        assert_eq!(event_title(&db, &event_id).as_deref(), Some("unchanged"));
        assert_eq!(event_version(&db, &event_id), 1);
        assert_eq!(event_scalar_references(&db, &event_id), (None, None, None));
        assert_eq!(
            scalar_count(
                &db,
                "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
                &event_id,
                None,
            ),
            journals_before
        );
        assert_eq!(
            scalar_count(
                &db,
                "SELECT COUNT(*) FROM change_events WHERE entity_id = ?1",
                &event_id,
                None,
            ),
            changes_before
        );

        let mut local = empty_update(&local_project, &event_id);
        local.base_version = 1;
        local.primary_codex_id = Some(local_codex.clone());
        local.location_codex_id = Some(local_codex.clone());
        local.reveal_scene_id = Some(local_scene.clone());
        let local_result = agent_event_update_impl(&db, local).expect("local references");
        assert_eq!(local_result["version"], 2);
        assert_eq!(
            event_scalar_references(&db, &event_id),
            (
                Some(local_codex.clone()),
                Some(local_codex),
                Some(local_scene)
            )
        );

        let mut clear = empty_update(&local_project, &event_id);
        clear.base_version = 2;
        clear.primary_codex_id = Some(String::new());
        clear.location_codex_id = Some(String::new());
        clear.reveal_scene_id = Some(String::new());
        let clear_result = agent_event_update_impl(&db, clear).expect("clear references");
        assert_eq!(clear_result["version"], 3);
        assert_eq!(event_scalar_references(&db, &event_id), (None, None, None));
    }

    #[test]
    fn event_update_end_granularity_none_clears_end_time() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "interval", vec![], vec![]);
        // 期間化: start/end に値を入れる。
        let mut mk = empty_update(&project_id, &event_id);
        mk.start_time = Some(100);
        mk.start_granularity = Some("day".to_string());
        mk.end_time = Some(160);
        mk.end_granularity = Some("day".to_string());
        agent_event_update_impl(&db, mk).unwrap();
        assert_eq!(event_end(&db, &event_id), Some(160));
        // 「点にする」: UI と同じく end_time:null(=None) ＋ end_granularity:"none"。
        // Option<i64> では null と未指定を区別できないが、粒度 none をシグナルに end_time を
        // クリアする（期間→点が永続し、点へ変更後に期間へ戻らない）。
        let mut pt = empty_update(&project_id, &event_id);
        pt.base_version = 2;
        pt.end_time = None;
        pt.end_granularity = Some("none".to_string());
        agent_event_update_impl(&db, pt).unwrap();
        assert_eq!(event_end(&db, &event_id), None);
    }

    fn set_role(db: &Database, event_id: &str, codex_id: &str, role: &str) {
        let project_id: String = db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT project_id FROM events WHERE id = ?1",
                    rusqlite::params![event_id],
                    |row| row.get(0),
                )
                .map_err(Into::into)
            })
            .expect("event project");
        let base_version = event_version(db, event_id);
        agent_event_set_participants_impl(
            db,
            AgentEventParticipantsPayload {
                project_id,
                session_id: "role-test".to_string(),
                surface: None,
                event_id: event_id.to_string(),
                base_version,
                codex_entry_ids: vec![codex_id.to_string()],
                participant_roles: Some(vec![Some(role.to_string())]),
            },
        )
        .expect("set role");
    }

    // ---- Round-trip tests -------------------------------------------------

    #[test]
    fn event_create_undo_redo_round_trip() {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex_id = insert_codex(&db, &project_id, "Alice");
        let scene_id = insert_scene(&db, &project_id);

        let (event_id, journal_id) = create_event(
            &db,
            &project_id,
            "戦い",
            vec![codex_id.clone()],
            vec![scene_id.clone()],
        );
        assert_eq!(event_count(&db, &event_id), 1);
        assert_eq!(event_version(&db, &event_id), 1);
        assert_eq!(participant_count(&db, &event_id), 1);
        assert_eq!(scene_link_count(&db, &event_id), 1);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo")).unwrap();
        assert_eq!(event_count(&db, &event_id), 0, "undo create deletes event");
        assert_eq!(
            participant_count(&db, &event_id),
            0,
            "cascade clears participants"
        );
        assert_eq!(
            scene_link_count(&db, &event_id),
            0,
            "cascade clears scene links"
        );

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo")).unwrap();
        assert_eq!(event_count(&db, &event_id), 1, "redo recreates event");
        assert_eq!(
            event_version(&db, &event_id),
            2,
            "redo create must not reuse the pre-undo version"
        );
        assert_eq!(participant_count(&db, &event_id), 1);
        assert_eq!(scene_link_count(&db, &event_id), 1);

        let mut stale = empty_update(&project_id, &event_id);
        stale.base_version = 1;
        stale.title = Some("stale editor".to_string());
        assert!(
            agent_event_update_impl(&db, stale).is_err(),
            "a pre-undo editor token must not pass after redo create"
        );

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo")).unwrap();
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo")).unwrap();
        assert_eq!(
            event_version(&db, &event_id),
            3,
            "repeated create replay must remain monotonic"
        );
    }

    #[test]
    fn event_delete_undo_restores_full_cascade() {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex_a = insert_codex(&db, &project_id, "A");
        let scene_id = insert_scene(&db, &project_id);

        let (main_id, _) = create_event(
            &db,
            &project_id,
            "main",
            vec![codex_a.clone()],
            vec![scene_id.clone()],
        );
        let (other_id, _) = create_event(&db, &project_id, "other", vec![], vec![]);
        set_role(&db, &main_id, &codex_a, "hero");

        agent_event_relation_mutate_impl(
            &db,
            relation_payload(&project_id, &main_id, &other_id),
            true,
        )
        .unwrap();
        agent_event_relation_mutate_impl(
            &db,
            relation_payload(&project_id, &other_id, &main_id),
            true,
        )
        .unwrap();
        assert_eq!(relation_count(&db, &main_id, &other_id), 1);
        assert_eq!(relation_count(&db, &other_id, &main_id), 1);

        let del = agent_event_delete_impl(
            &db,
            AgentEventIdPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: main_id.clone(),
                base_version: event_version(&db, &main_id),
                expected: None,
            },
        )
        .unwrap();
        let journal_id = del["undoJournalId"].as_str().unwrap().to_string();
        assert_eq!(
            latest_change_payload(&db, "event.delete")["relatedEventIds"],
            json!([other_id.clone()]),
            "delete notification must name relation counterparts"
        );

        assert_eq!(event_count(&db, &main_id), 0);
        assert_eq!(event_count(&db, &other_id), 1, "sibling event survives");
        assert_eq!(participant_count(&db, &main_id), 0);
        assert_eq!(scene_link_count(&db, &main_id), 0);
        assert_eq!(relation_count(&db, &main_id, &other_id), 0);
        assert_eq!(relation_count(&db, &other_id, &main_id), 0);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo")).unwrap();
        assert_eq!(
            latest_change_payload(&db, "event.create")["relatedEventIds"],
            json!([other_id.clone()]),
            "undo delete notification must name restored relation counterparts"
        );
        assert_eq!(event_count(&db, &main_id), 1, "undo delete restores event");
        assert_eq!(participant_count(&db, &main_id), 1);
        assert_eq!(
            participant_role(&db, &main_id, &codex_a),
            Some("hero".to_string()),
            "participant role restored from cascade snapshot"
        );
        assert_eq!(scene_link_count(&db, &main_id), 1);
        assert_eq!(
            relation_count(&db, &main_id, &other_id),
            1,
            "asCause relation restored"
        );
        assert_eq!(
            relation_count(&db, &other_id, &main_id),
            1,
            "asEffect relation restored"
        );

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo")).unwrap();
        assert_eq!(
            latest_change_payload(&db, "event.delete")["relatedEventIds"],
            json!([other_id.clone()]),
            "redo delete notification must name cascaded relation counterparts"
        );
        assert_eq!(event_count(&db, &main_id), 0, "redo delete removes again");
        assert_eq!(relation_count(&db, &main_id, &other_id), 0);
        assert_eq!(relation_count(&db, &other_id, &main_id), 0);
    }

    #[test]
    fn event_delete_undo_redo_uses_fresh_versions_and_rejects_stale_editor() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "tracked", vec![], vec![]);
        let deleted = agent_event_delete_impl(
            &db,
            AgentEventIdPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: 1,
                expected: None,
            },
        )
        .expect("delete event");
        let journal_id = deleted["undoJournalId"]
            .as_str()
            .expect("undoJournalId")
            .to_string();

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("undo delete");
        assert_eq!(
            event_version(&db, &event_id),
            2,
            "undo delete must restore with a fresh version"
        );
        let mut stale = empty_update(&project_id, &event_id);
        stale.base_version = 1;
        stale.title = Some("stale editor".to_string());
        assert!(
            agent_event_update_impl(&db, stale).is_err(),
            "a pre-delete editor token must not pass after undo delete"
        );

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo"))
            .expect("redo delete");
        assert_eq!(event_count(&db, &event_id), 0);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("second undo delete");
        assert_eq!(
            event_version(&db, &event_id),
            3,
            "repeated delete replay must remain monotonic"
        );
    }

    #[test]
    fn stacked_event_update_and_delete_replay_keep_the_journal_chain_connected() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);
        let mut update = empty_update(&project_id, &event_id);
        update.base_version = 1;
        update.title = Some("edited".to_string());
        let updated = agent_event_update_impl(&db, update).expect("update event");
        let update_journal = updated["undoJournalId"]
            .as_str()
            .expect("update undoJournalId")
            .to_string();
        let deleted = agent_event_delete_impl(
            &db,
            AgentEventIdPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: 2,
                expected: None,
            },
        )
        .expect("delete event");
        let delete_journal = deleted["undoJournalId"]
            .as_str()
            .expect("delete undoJournalId")
            .to_string();

        agent_undo_journal_impl(&db, undo_payload(&project_id, &delete_journal, "undo"))
            .expect("undo delete");
        assert_eq!(event_version(&db, &event_id), 3);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &update_journal, "undo"))
            .expect("undo update before delete");
        assert_eq!(event_version(&db, &event_id), 4);
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("seed"));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &update_journal, "redo"))
            .expect("redo update before delete");
        assert_eq!(event_version(&db, &event_id), 5);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &delete_journal, "redo"))
            .expect("redo delete after replayed update");
        assert_eq!(event_count(&db, &event_id), 0);
    }

    #[test]
    fn event_delete_undo_rejects_recreated_id_non_destructively() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "tracked", vec![], vec![]);

        let deleted = agent_event_delete_impl(
            &db,
            AgentEventIdPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: 1,
                expected: None,
            },
        )
        .expect("delete event");
        let journal_id = deleted["undoJournalId"]
            .as_str()
            .expect("undoJournalId")
            .to_string();

        db.execute(
            "INSERT INTO events (id, project_id, title, version) VALUES (?, ?, ?, 7)",
            &[
                Value::String(event_id.clone()),
                Value::String(project_id.clone()),
                Value::String("external".to_string()),
            ],
            "run",
        )
        .expect("recreate event externally");

        let error = agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect_err("stale delete undo");
        assert!(error.to_string().contains("version conflict"));
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("external"));
        assert_eq!(event_version(&db, &event_id), 7);
    }

    #[test]
    fn event_delete_rejects_stale_base_without_journal_or_change_event() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);

        let mut update = empty_update(&project_id, &event_id);
        update.base_version = 1;
        update.title = Some("fresh".to_string());
        agent_event_update_impl(&db, update).expect("fresh update");

        let error = agent_event_delete_impl(
            &db,
            AgentEventIdPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: 1,
                expected: None,
            },
        )
        .expect_err("stale delete");
        assert!(error.to_string().contains("version conflict"));
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("fresh"));
        assert_eq!(event_version(&db, &event_id), 2);

        let delete_journals = db
            .execute(
                "SELECT COUNT(*) AS n FROM undo_journal
                 WHERE entity_id = ? AND op_kind = 'delete'",
                &[Value::String(event_id.clone())],
                "all",
            )
            .expect("journal count");
        assert_eq!(delete_journals[0]["n"], Value::Number(0.into()));
        let delete_events = db
            .execute(
                "SELECT COUNT(*) AS n FROM change_events
                 WHERE entity_id = ? AND op_type = 'event.delete'",
                &[Value::String(event_id)],
                "all",
            )
            .expect("change event count");
        assert_eq!(delete_events[0]["n"], Value::Number(0.into()));
    }

    #[test]
    fn event_update_undo_restores_old_values() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);

        let mut p1 = empty_update(&project_id, &event_id);
        p1.title = Some("old".to_string());
        p1.start_time = Some(100);
        p1.start_granularity = Some("day".to_string());
        agent_event_update_impl(&db, p1).unwrap();

        let mut p2 = empty_update(&project_id, &event_id);
        p2.base_version = 2;
        p2.title = Some("new".to_string());
        p2.start_time = Some(200);
        let res = agent_event_update_impl(&db, p2).unwrap();
        let journal_id = res["undoJournalId"].as_str().unwrap().to_string();

        assert_eq!(event_title(&db, &event_id), Some("new".to_string()));
        assert_eq!(event_start(&db, &event_id), Some(200));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo")).unwrap();
        assert_eq!(event_title(&db, &event_id), Some("old".to_string()));
        assert_eq!(event_start(&db, &event_id), Some(100));
        assert_eq!(
            event_version(&db, &event_id),
            4,
            "undo must allocate a fresh version instead of restoring version 2"
        );

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo")).unwrap();
        assert_eq!(event_title(&db, &event_id), Some("new".to_string()));
        assert_eq!(event_start(&db, &event_id), Some(200));
        assert_eq!(
            event_version(&db, &event_id),
            5,
            "redo must allocate another fresh version instead of restoring version 3"
        );

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo")).unwrap();
        assert_eq!(event_title(&db, &event_id), Some("old".to_string()));
        assert_eq!(
            event_version(&db, &event_id),
            6,
            "repeated replay must remain monotonic"
        );
    }

    #[test]
    fn stacked_event_field_and_participant_replay_share_monotonic_state_tokens() {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex_a = insert_codex(&db, &project_id, "A");
        let codex_b = insert_codex(&db, &project_id, "B");
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![codex_a.clone()], vec![]);

        let mut field_update = empty_update(&project_id, &event_id);
        field_update.base_version = 1;
        field_update.title = Some("edited".to_string());
        let field_result =
            agent_event_update_impl(&db, field_update).expect("field update succeeds");
        let field_journal = field_result["undoJournalId"]
            .as_str()
            .expect("field undoJournalId")
            .to_string();

        let participants_result = agent_event_set_participants_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: 2,
                codex_entry_ids: vec![codex_b.clone()],
                participant_roles: None,
            },
        )
        .expect("participant update succeeds");
        let participants_journal = participants_result["undoJournalId"]
            .as_str()
            .expect("participants undoJournalId")
            .to_string();
        assert_eq!(event_version(&db, &event_id), 3);

        agent_undo_journal_impl(
            &db,
            undo_payload(&project_id, &participants_journal, "undo"),
        )
        .expect("undo participants");
        assert_eq!(event_version(&db, &event_id), 4);
        assert!(participant_has(&db, &event_id, &codex_a));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &field_journal, "undo"))
            .expect("undo preceding field update");
        assert_eq!(event_version(&db, &event_id), 5);
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("seed"));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &field_journal, "redo"))
            .expect("redo field update");
        assert_eq!(event_version(&db, &event_id), 6);
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("edited"));

        agent_undo_journal_impl(
            &db,
            undo_payload(&project_id, &participants_journal, "redo"),
        )
        .expect("redo participants");
        assert_eq!(event_version(&db, &event_id), 7);
        assert!(participant_has(&db, &event_id, &codex_b));
        assert!(!participant_has(&db, &event_id, &codex_a));
    }

    #[test]
    fn event_update_undo_rejects_version_drift_non_destructively() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);

        let mut update = empty_update(&project_id, &event_id);
        update.base_version = 1;
        update.title = Some("tracked".to_string());
        let result = agent_event_update_impl(&db, update).expect("tracked update");
        let journal_id = result["undoJournalId"].as_str().unwrap().to_string();

        db.execute(
            "UPDATE events SET title = ?, version = 3 WHERE id = ?",
            &[
                Value::String("external".to_string()),
                Value::String(event_id.clone()),
            ],
            "run",
        )
        .expect("external write");

        let error = agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect_err("stale undo");
        assert!(error.to_string().contains("version 2 conflict"));
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("external"));
        assert_eq!(event_version(&db, &event_id), 3);
    }

    #[test]
    fn event_update_undo_preserves_later_scene_links_and_relations() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "seed", vec![], vec![]);
        let (other_id, _) = create_event(&db, &project_id, "other", vec![], vec![]);

        let mut update = empty_update(&project_id, &event_id);
        update.base_version = 1;
        update.title = Some("tracked".to_string());
        let updated = agent_event_update_impl(&db, update).expect("tracked update");
        let journal_id = updated["undoJournalId"]
            .as_str()
            .expect("undoJournalId")
            .to_string();

        let linked = agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &scene_id, &event_id),
            true,
        )
        .expect("link scene");
        let related = agent_event_relation_mutate_impl(
            &db,
            relation_payload(&project_id, &event_id, &other_id),
            true,
        )
        .expect("add relation");
        assert_eq!(linked["version"], 2);
        assert_eq!(related["version"], 2);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("undo row update");

        assert_eq!(event_title(&db, &event_id).as_deref(), Some("seed"));
        assert_eq!(event_version(&db, &event_id), 3);
        assert_eq!(
            scene_link_count(&db, &event_id),
            1,
            "row update undo must not remove a later scene link"
        );
        assert_eq!(
            relation_count(&db, &event_id, &other_id),
            1,
            "row update undo must not remove a later relation"
        );
    }

    #[test]
    fn legacy_event_update_journal_modernizes_monotonically_and_rejects_drift() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "before", vec![], vec![]);
        db.execute(
            "UPDATE events SET version = 0 WHERE id = ?",
            &[Value::String(event_id.clone())],
            "run",
        )
        .expect("simulate migrated legacy event");
        let before = legacy_event_snapshot(&db, &event_id);

        db.execute(
            "UPDATE events SET title = 'legacy-after' WHERE id = ?",
            &[Value::String(event_id.clone())],
            "run",
        )
        .expect("simulate legacy update");
        let after = legacy_event_snapshot(&db, &event_id);
        let journal_id = insert_legacy_event_journal(
            &db,
            &project_id,
            &event_id,
            "update",
            Some(&before),
            Some(&after),
        );

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("legacy undo");
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("before"));
        assert_eq!(event_version(&db, &event_id), 1);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo"))
            .expect("legacy redo");
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("legacy-after"));
        assert_eq!(event_version(&db, &event_id), 2);

        let mut v2_update = empty_update(&project_id, &event_id);
        v2_update.base_version = 2;
        v2_update.title = Some("fresh-v2".to_string());
        agent_event_update_impl(&db, v2_update).expect("v2 update");

        let error = agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect_err("legacy replay after v2 drift");
        assert!(error.to_string().contains("version 2 conflict"));
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("fresh-v2"));
        assert_eq!(event_version(&db, &event_id), 3);
    }

    #[test]
    fn stacked_legacy_event_field_and_participant_replay_modernizes_as_a_chain() {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex_a = insert_codex(&db, &project_id, "A");
        let codex_b = insert_codex(&db, &project_id, "B");
        let event_id = uuid::Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO events (id, project_id, title, version) VALUES (?, ?, 'seed', 0)",
            &[
                Value::String(event_id.clone()),
                Value::String(project_id.clone()),
            ],
            "run",
        )
        .expect("insert legacy event");
        db.execute(
            "INSERT INTO event_participants (event_id, codex_entry_id) VALUES (?, ?)",
            &[
                Value::String(event_id.clone()),
                Value::String(codex_a.clone()),
            ],
            "run",
        )
        .expect("insert legacy participant");

        let before_field = legacy_event_snapshot(&db, &event_id);
        db.execute(
            "UPDATE events SET title = 'edited' WHERE id = ?",
            &[Value::String(event_id.clone())],
            "run",
        )
        .expect("simulate legacy field update");
        let after_field = legacy_event_snapshot(&db, &event_id);
        let field_journal = insert_legacy_event_journal(
            &db,
            &project_id,
            &event_id,
            "update",
            Some(&before_field),
            Some(&after_field),
        );

        let before_participants = legacy_participants_snapshot(&db, &event_id);
        db.execute(
            "DELETE FROM event_participants WHERE event_id = ?",
            &[Value::String(event_id.clone())],
            "run",
        )
        .expect("clear legacy participants");
        db.execute(
            "INSERT INTO event_participants (event_id, codex_entry_id) VALUES (?, ?)",
            &[
                Value::String(event_id.clone()),
                Value::String(codex_b.clone()),
            ],
            "run",
        )
        .expect("replace legacy participant");
        let after_participants = legacy_participants_snapshot(&db, &event_id);
        let participants_journal = insert_legacy_event_journal(
            &db,
            &project_id,
            &event_id,
            "update",
            Some(&before_participants),
            Some(&after_participants),
        );

        agent_undo_journal_impl(
            &db,
            undo_payload(&project_id, &participants_journal, "undo"),
        )
        .expect("undo legacy participants");
        assert_eq!(event_version(&db, &event_id), 1);
        assert!(participant_has(&db, &event_id, &codex_a));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &field_journal, "undo"))
            .expect("undo preceding legacy field update");
        assert_eq!(event_version(&db, &event_id), 2);
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("seed"));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &field_journal, "redo"))
            .expect("redo legacy field update");
        assert_eq!(event_version(&db, &event_id), 3);
        agent_undo_journal_impl(
            &db,
            undo_payload(&project_id, &participants_journal, "redo"),
        )
        .expect("redo legacy participants");
        assert_eq!(event_version(&db, &event_id), 4);
        assert!(participant_has(&db, &event_id, &codex_b));
    }

    #[test]
    fn legacy_event_create_replay_allocates_fresh_versions() {
        let db = test_db();
        let project_id = insert_project(&db);
        let event_id = uuid::Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO events (id, project_id, title, version)
             VALUES (?, ?, 'legacy create', 0)",
            &[
                Value::String(event_id.clone()),
                Value::String(project_id.clone()),
            ],
            "run",
        )
        .expect("insert legacy event");
        let after = legacy_event_snapshot(&db, &event_id);
        let journal_id =
            insert_legacy_event_journal(&db, &project_id, &event_id, "create", None, Some(&after));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("undo legacy create");
        assert_eq!(event_count(&db, &event_id), 0);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo"))
            .expect("redo legacy create");
        assert_eq!(event_version(&db, &event_id), 1);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("second undo legacy create");
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo"))
            .expect("second redo legacy create");
        assert_eq!(event_version(&db, &event_id), 2);
    }

    #[test]
    fn legacy_event_delete_replay_allocates_fresh_versions() {
        let db = test_db();
        let project_id = insert_project(&db);
        let event_id = uuid::Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO events (id, project_id, title, version)
             VALUES (?, ?, 'legacy delete', 0)",
            &[
                Value::String(event_id.clone()),
                Value::String(project_id.clone()),
            ],
            "run",
        )
        .expect("insert legacy event");
        let before = legacy_event_snapshot(&db, &event_id);
        db.execute(
            "DELETE FROM events WHERE id = ?",
            &[Value::String(event_id.clone())],
            "run",
        )
        .expect("simulate legacy delete");
        let journal_id =
            insert_legacy_event_journal(&db, &project_id, &event_id, "delete", Some(&before), None);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("undo legacy delete");
        assert_eq!(event_version(&db, &event_id), 1);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo"))
            .expect("redo legacy delete");
        assert_eq!(event_count(&db, &event_id), 0);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect("second undo legacy delete");
        assert_eq!(event_version(&db, &event_id), 2);
    }

    #[test]
    fn legacy_event_delete_undo_rejects_cross_project_id_reuse() {
        let db = test_db();
        let project_id = insert_project(&db);
        let other_project_id = insert_project(&db);
        let (event_id, _) = create_event(&db, &project_id, "deleted", vec![], vec![]);
        db.execute(
            "UPDATE events SET version = 0 WHERE id = ?",
            &[Value::String(event_id.clone())],
            "run",
        )
        .expect("simulate migrated legacy event");
        let before = legacy_event_snapshot(&db, &event_id);
        db.execute(
            "DELETE FROM events WHERE id = ?",
            &[Value::String(event_id.clone())],
            "run",
        )
        .expect("simulate legacy delete");
        let journal_id =
            insert_legacy_event_journal(&db, &project_id, &event_id, "delete", Some(&before), None);

        db.execute(
            "INSERT INTO events (id, project_id, title, version) VALUES (?, ?, 'external', 0)",
            &[
                Value::String(event_id.clone()),
                Value::String(other_project_id),
            ],
            "run",
        )
        .expect("reuse id in another project");

        let error = agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo"))
            .expect_err("legacy delete undo must not overwrite reused id");
        assert!(error.to_string().contains("another project"), "{error:#}");
        assert_eq!(event_title(&db, &event_id).as_deref(), Some("external"));
    }

    #[test]
    fn event_set_participants_undo_restores_set_and_roles() {
        let db = test_db();
        let project_id = insert_project(&db);
        let codex_a = insert_codex(&db, &project_id, "A");
        let codex_b = insert_codex(&db, &project_id, "B");
        let codex_c = insert_codex(&db, &project_id, "C");
        let (event_id, _) = create_event(&db, &project_id, "e", vec![codex_a.clone()], vec![]);
        set_role(&db, &event_id, &codex_a, "hero");

        let res = agent_event_set_participants_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: event_version(&db, &event_id),
                codex_entry_ids: vec![codex_b.clone(), codex_c.clone()],
                participant_roles: None,
            },
        )
        .unwrap();
        let journal_id = res["undoJournalId"].as_str().unwrap().to_string();

        assert_eq!(participant_count(&db, &event_id), 2);
        assert!(participant_has(&db, &event_id, &codex_b));
        assert!(participant_has(&db, &event_id, &codex_c));
        assert!(!participant_has(&db, &event_id, &codex_a));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo")).unwrap();
        assert_eq!(participant_count(&db, &event_id), 1);
        assert!(participant_has(&db, &event_id, &codex_a));
        assert_eq!(
            participant_role(&db, &event_id, &codex_a),
            Some("hero".to_string()),
            "old role restored"
        );

        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo")).unwrap();
        assert_eq!(participant_count(&db, &event_id), 2);
        assert!(participant_has(&db, &event_id, &codex_b));
        assert!(!participant_has(&db, &event_id, &codex_a));
    }

    #[test]
    fn batched_inserts_chunk_past_100_rows() {
        // Multi-row INSERT batching must stay correct across the
        // INSERT_CHUNK_ROWS (=100) boundary on every write path.
        let db = test_db();
        let project_id = insert_project(&db);
        let codex_ids: Vec<String> = (0..120)
            .map(|i| insert_codex(&db, &project_id, &format!("C{i}")))
            .collect();
        let scene_ids: Vec<String> = (0..120).map(|_| insert_scene(&db, &project_id)).collect();

        // create path (participants + scene links).
        let (event_id, journal_id) = create_event(
            &db,
            &project_id,
            "big",
            codex_ids.clone(),
            scene_ids.clone(),
        );
        assert_eq!(participant_count(&db, &event_id), 120);
        assert_eq!(scene_link_count(&db, &event_id), 120);

        // undo → redo (composite snapshot restore path).
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "undo")).unwrap();
        assert_eq!(participant_count(&db, &event_id), 0);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &journal_id, "redo")).unwrap();
        assert_eq!(participant_count(&db, &event_id), 120);
        assert_eq!(scene_link_count(&db, &event_id), 120);

        // set_participants → undo (restore_event_participants_snapshot path).
        let res = agent_event_set_participants_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id: project_id.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: 2,
                codex_entry_ids: codex_ids[..3].to_vec(),
                participant_roles: None,
            },
        )
        .unwrap();
        let set_journal = res["undoJournalId"].as_str().unwrap().to_string();
        assert_eq!(participant_count(&db, &event_id), 3);
        agent_undo_journal_impl(&db, undo_payload(&project_id, &set_journal, "undo")).unwrap();
        assert_eq!(
            participant_count(&db, &event_id),
            120,
            "chunked participants snapshot fully restored"
        );
    }

    #[test]
    fn event_create_rejects_cross_project_participant_and_writes_nothing() {
        let db = test_db();
        let p1 = insert_project(&db);
        let p2 = insert_project(&db);
        // A codex entry that lives in a *different* project.
        let foreign_codex = insert_codex(&db, &p2, "Foreign");

        // Attempt to create a P1 event whose participant belongs to P2.
        let res = agent_event_create_impl(
            &db,
            AgentEventCreatePayload {
                request_id: "event-xproj-participant".to_string(),
                event_id: None,
                project_id: p1.clone(),
                session_id: "sess".to_string(),
                surface: None,
                title: Some("xproj".to_string()),
                note: None,
                detail: None,
                ordinal: None,
                primary_codex_id: None,
                lane_group: None,
                location_codex_id: None,
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                precision: None,
                kind: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: Some(vec![foreign_codex.clone()]),
                scene_ids: None,
            },
        );

        assert!(res.is_err(), "cross-project participant must be rejected");
        // Transaction rolled back: no event row, no cross-project link, no
        // change-event side effects leaked.
        assert_eq!(
            scalar_count(
                &db,
                "SELECT COUNT(*) FROM events WHERE project_id = ?1",
                &p1,
                None
            ),
            0,
            "event row rolled back"
        );
        assert_eq!(
            scalar_count(
                &db,
                "SELECT COUNT(*) FROM event_participants WHERE codex_entry_id = ?1",
                &foreign_codex,
                None
            ),
            0,
            "no cross-project participant link written"
        );
        db.with_conn(|conn| {
            let changes: i64 =
                conn.query_row("SELECT COUNT(*) FROM change_events", [], |r| r.get(0))?;
            assert_eq!(changes, 0, "no change events leaked");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn event_create_rejects_cross_project_scene_link() {
        let db = test_db();
        let p1 = insert_project(&db);
        let p2 = insert_project(&db);
        let foreign_scene = insert_scene(&db, &p2);

        let res = agent_event_create_impl(
            &db,
            AgentEventCreatePayload {
                request_id: "event-xproj-scene".to_string(),
                event_id: None,
                project_id: p1.clone(),
                session_id: "sess".to_string(),
                surface: None,
                title: Some("xproj-scene".to_string()),
                note: None,
                detail: None,
                ordinal: None,
                primary_codex_id: None,
                lane_group: None,
                location_codex_id: None,
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                precision: None,
                kind: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: Some(vec![foreign_scene.clone()]),
            },
        );

        assert!(res.is_err(), "cross-project scene link must be rejected");
        assert_eq!(
            scalar_count(
                &db,
                "SELECT COUNT(*) FROM events WHERE project_id = ?1",
                &p1,
                None
            ),
            0,
            "event row rolled back"
        );
        assert_eq!(
            scalar_count(
                &db,
                "SELECT COUNT(*) FROM scene_events WHERE scene_id = ?1",
                &foreign_scene,
                None
            ),
            0,
            "no cross-project scene link written"
        );
    }

    #[test]
    fn set_participants_rejects_cross_project_codex_and_preserves_existing() {
        let db = test_db();
        let p1 = insert_project(&db);
        let p2 = insert_project(&db);
        let local = insert_codex(&db, &p1, "Local");
        let foreign = insert_codex(&db, &p2, "Foreign");
        let (event_id, _) = create_event(&db, &p1, "e", vec![local.clone()], vec![]);

        // Replace the participant set with one containing a foreign-project codex.
        let res = agent_event_set_participants_impl(
            &db,
            AgentEventParticipantsPayload {
                project_id: p1.clone(),
                session_id: "sess".to_string(),
                surface: None,
                event_id: event_id.clone(),
                base_version: 1,
                codex_entry_ids: vec![foreign.clone()],
                participant_roles: None,
            },
        );

        assert!(res.is_err(), "cross-project participant must be rejected");
        // Rollback preserves the pre-existing valid participant — the DELETE that
        // precedes the re-insert is inside the same rolled-back transaction.
        assert_eq!(
            participant_count(&db, &event_id),
            1,
            "existing set preserved on rollback"
        );
        assert!(participant_has(&db, &event_id, &local));
        assert!(!participant_has(&db, &event_id, &foreign));
    }

    #[test]
    fn event_scene_references_reject_same_project_folders_atomically() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        let next_scene_id = insert_scene(&db, &project_id);
        let folder_id = "folder-1";
        db.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
             VALUES (?, ?, 'folder', 'Folder', 'a1')",
            &[json!(folder_id), json!(project_id)],
            "run",
        )
        .expect("insert folder");
        let expected_error = format!("scene '{folder_id}' not found in project '{project_id}'");

        let mut create = empty_create(&project_id, "invalid sceneIds");
        create.scene_ids = Some(vec![scene_id.clone(), folder_id.to_string()]);
        let error = agent_event_create_impl(&db, create).expect_err("folder in sceneIds");
        assert_eq!(error.to_string(), expected_error);
        assert_eq!(table_count(&db, "events"), 0);
        assert_eq!(table_count(&db, "scene_events"), 0);

        let mut create = empty_create(&project_id, "invalid revealSceneId");
        create.reveal_scene_id = Some(folder_id.to_string());
        let error =
            agent_event_create_impl(&db, create).expect_err("folder in create revealSceneId");
        assert_eq!(error.to_string(), expected_error);
        assert_eq!(table_count(&db, "events"), 0);
        assert_eq!(table_count(&db, "scene_events"), 0);
        assert_eq!(table_count(&db, "undo_journal"), 0);
        assert_eq!(table_count(&db, "change_events"), 0);

        let mut create = empty_create(&project_id, "valid scene references");
        create.scene_ids = Some(vec![scene_id.clone()]);
        create.reveal_scene_id = Some(scene_id.clone());
        let created = agent_event_create_impl(&db, create).expect("create with a scene");
        let event_id = created["entityId"].as_str().expect("entityId");
        assert!(scene_link_has(&db, event_id, &scene_id));
        assert_eq!(event_scalar_references(&db, event_id).2, Some(scene_id));
        let before = event_update_state(&db, event_id);

        let mut update = empty_update(&project_id, event_id);
        update.reveal_scene_id = Some(folder_id.to_string());
        let error =
            agent_event_update_impl(&db, update).expect_err("folder in update revealSceneId");
        assert_eq!(error.to_string(), expected_error);
        assert_eq!(event_update_state(&db, event_id), before);

        let error = agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, folder_id, event_id),
            true,
        )
        .expect_err("folder in scene_event_link");
        assert_eq!(error.to_string(), expected_error);
        assert_eq!(event_update_state(&db, event_id), before);
        assert_eq!(table_count(&db, "events"), 1);
        assert_eq!(table_count(&db, "scene_events"), 1);

        // An association with a non-scene node left by an earlier version can
        // still be removed. Earlier versions wrote it through this same path,
        // so link it as a scene first and then retype the node.
        let legacy_id = insert_scene(&db, &project_id);
        let legacy_link = scene_payload(&project_id, &legacy_id, event_id);
        let legacy_request_id = legacy_link.request_id.clone();
        let linked = agent_scene_event_mutate_impl(&db, legacy_link, true)
            .expect("link before retyping");
        db.execute(
            "UPDATE tree_nodes SET node_type = 'folder' WHERE id = ?",
            &[json!(legacy_id)],
            "run",
        )
        .expect("retype the linked node");
        let mut replay = scene_payload(&project_id, &legacy_id, event_id);
        replay.request_id = legacy_request_id;
        let replayed = agent_scene_event_mutate_impl(&db, replay, true)
            .expect("replay the applied link request");
        assert_eq!(replayed, linked);
        agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &legacy_id, event_id),
            false,
        )
        .expect("unlink a legacy non-scene link");
        assert!(!scene_link_has(&db, event_id, &legacy_id));
        assert_eq!(table_count(&db, "scene_events"), 1);

        let mut update = empty_update(&project_id, event_id);
        update.reveal_scene_id = Some(next_scene_id.clone());
        agent_event_update_impl(&db, update).expect("update revealSceneId with a scene");
        assert_eq!(
            event_scalar_references(&db, event_id).2,
            Some(next_scene_id.clone())
        );
        agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &next_scene_id, event_id),
            true,
        )
        .expect("link a scene");
        assert!(scene_link_has(&db, event_id, &next_scene_id));
    }

    #[test]
    fn scene_event_link_and_unlink_round_trip() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "e", vec![], vec![]);

        let res = agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &scene_id, &event_id),
            true,
        )
        .unwrap();
        let link_journal = res["undoJournalId"].as_str().unwrap().to_string();
        assert_eq!(scene_link_count(&db, &event_id), 1);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &link_journal, "undo")).unwrap();
        assert_eq!(scene_link_count(&db, &event_id), 0, "undo link removes");
        agent_undo_journal_impl(&db, undo_payload(&project_id, &link_journal, "redo")).unwrap();
        assert_eq!(scene_link_count(&db, &event_id), 1, "redo link restores");

        // Now unlink and round-trip the unlink.
        let res2 = agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &scene_id, &event_id),
            false,
        )
        .unwrap();
        let unlink_journal = res2["undoJournalId"].as_str().unwrap().to_string();
        assert_eq!(scene_link_count(&db, &event_id), 0);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &unlink_journal, "undo")).unwrap();
        assert_eq!(
            scene_link_count(&db, &event_id),
            1,
            "undo unlink restores link"
        );
        agent_undo_journal_impl(&db, undo_payload(&project_id, &unlink_journal, "redo")).unwrap();
        assert_eq!(
            scene_link_count(&db, &event_id),
            0,
            "redo unlink removes again"
        );
    }

    #[test]
    fn scene_event_stacked_link_unlink_replay_rewrites_incarnation_chain() {
        let db = test_db();
        let project_id = insert_project(&db);
        let scene_id = insert_scene(&db, &project_id);
        let (event_id, _) = create_event(&db, &project_id, "stacked", vec![], vec![]);

        let link = agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &scene_id, &event_id),
            true,
        )
        .expect("link");
        let link_journal = link["undoJournalId"]
            .as_str()
            .expect("link journal")
            .to_string();
        let first_token = scene_link_token(&db, &event_id, &scene_id).expect("first token");

        let unlink = agent_scene_event_mutate_impl(
            &db,
            scene_payload(&project_id, &scene_id, &event_id),
            false,
        )
        .expect("unlink");
        let unlink_journal = unlink["undoJournalId"]
            .as_str()
            .expect("unlink journal")
            .to_string();

        agent_undo_journal_impl(&db, undo_payload(&project_id, &unlink_journal, "undo"))
            .expect("undo unlink with a fresh incarnation");
        let second_token = scene_link_token(&db, &event_id, &scene_id).expect("second token");
        assert_ne!(second_token, first_token);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &link_journal, "undo"))
            .expect("older link journal follows the rewritten incarnation chain");
        assert!(!scene_link_has(&db, &event_id, &scene_id));

        agent_undo_journal_impl(&db, undo_payload(&project_id, &link_journal, "redo"))
            .expect("redo link with another fresh incarnation");
        let third_token = scene_link_token(&db, &event_id, &scene_id).expect("third token");
        assert_ne!(third_token, second_token);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &unlink_journal, "redo"))
            .expect("newer unlink journal follows the rewritten incarnation chain");
        assert!(!scene_link_has(&db, &event_id, &scene_id));
    }

    #[test]
    fn event_relation_add_and_remove_round_trip() {
        let db = test_db();
        let project_id = insert_project(&db);
        let (e1, _) = create_event(&db, &project_id, "e1", vec![], vec![]);
        let (e2, _) = create_event(&db, &project_id, "e2", vec![], vec![]);

        let res =
            agent_event_relation_mutate_impl(&db, relation_payload(&project_id, &e1, &e2), true)
                .unwrap();
        let add_journal = res["undoJournalId"].as_str().unwrap().to_string();
        assert_eq!(relation_count(&db, &e1, &e2), 1);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &add_journal, "undo")).unwrap();
        assert_eq!(
            relation_count(&db, &e1, &e2),
            0,
            "undo add removes relation"
        );
        agent_undo_journal_impl(&db, undo_payload(&project_id, &add_journal, "redo")).unwrap();
        assert_eq!(
            relation_count(&db, &e1, &e2),
            1,
            "redo add restores relation"
        );

        let res2 =
            agent_event_relation_mutate_impl(&db, relation_payload(&project_id, &e1, &e2), false)
                .unwrap();
        let remove_journal = res2["undoJournalId"].as_str().unwrap().to_string();
        assert_eq!(relation_count(&db, &e1, &e2), 0);

        agent_undo_journal_impl(&db, undo_payload(&project_id, &remove_journal, "undo")).unwrap();
        assert_eq!(
            relation_count(&db, &e1, &e2),
            1,
            "undo remove restores relation"
        );
        agent_undo_journal_impl(&db, undo_payload(&project_id, &remove_journal, "redo")).unwrap();
        assert_eq!(
            relation_count(&db, &e1, &e2),
            0,
            "redo remove removes again"
        );
    }

    #[test]
    fn event_writes_enforce_xproj_and_self_loop() {
        let db = test_db();
        let p1 = insert_project(&db);
        let p2 = insert_project(&db);
        let (event_p1, _) = create_event(&db, &p1, "p1-event", vec![], vec![]);
        let scene_p2 = insert_scene(&db, &p2);
        let (event_p2, _) = create_event(&db, &p2, "p2-event", vec![], vec![]);

        // Update claiming the wrong project: error, no mutation.
        let mut bad_update = empty_update(&p2, &event_p1);
        bad_update.title = Some("hacked".to_string());
        assert!(agent_event_update_impl(&db, bad_update).is_err());
        assert_eq!(event_title(&db, &event_p1), Some("p1-event".to_string()));

        // Scene link with a scene from another project: error, no link.
        let cross =
            agent_scene_event_mutate_impl(&db, scene_payload(&p1, &scene_p2, &event_p1), true);
        assert!(cross.is_err(), "cross-project scene link must fail");
        assert_eq!(scene_link_count(&db, &event_p1), 0);

        // Self-loop relation: forbidden.
        assert!(agent_event_relation_mutate_impl(
            &db,
            relation_payload(&p1, &event_p1, &event_p1),
            true
        )
        .is_err());

        // Relation whose effect lives in another project: error, no edge.
        assert!(agent_event_relation_mutate_impl(
            &db,
            relation_payload(&p1, &event_p1, &event_p2),
            true
        )
        .is_err());
        assert_eq!(relation_count(&db, &event_p1, &event_p2), 0);
    }

    #[test]
    fn replay_related_event_ids_collect_both_relation_endpoints() {
        let snapshot = json!({
            "relations": {
                "asCause": [{
                    "causeEventId": "cause",
                    "effectEventId": "effect",
                }],
                "asEffect": [{
                    "causeEventId": "cause",
                    "effectEventId": "effect",
                }],
            },
        });
        assert_eq!(
            event_snapshot_related_ids(&snapshot),
            vec!["cause".to_string(), "effect".to_string()]
        );
    }

    // ---- X1-2 S3: POV NULL-ing and method J1 on the undo-journal paths ----

    fn j1_bind_scene(db: &Database, project_id: &str) -> String {
        let scene_id = insert_scene(db, project_id);
        db.with_conn(|conn| {
            crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                conn,
                project_id,
                &scene_id,
                "2026-10-17T00:00:00.000Z",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )
        })
        .expect("bind scene");
        scene_id
    }

    fn j1_scope(
        db: &Database,
        project_id: &str,
        scene_id: &str,
    ) -> crate::narrative_extraction::NarrativeSceneScopeReadV1 {
        db.with_read_transaction(|conn| {
            crate::narrative_extraction::read_narrative_scene_scope(conn, project_id, scene_id)
        })
        .expect("read scene scope")
    }

    fn j1_scope_event_count(db: &Database, project_id: &str, scene_id: &str) -> i64 {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_change_events event
                   JOIN narrative_change_transactions tx ON tx.id = event.transaction_id
                  WHERE tx.project_id = ?1
                    AND json_extract(event.object_key_json, '$.kind') = 'scene-scope'
                    AND json_extract(event.object_key_json, '$.sceneId') = ?2",
                rusqlite::params![project_id, scene_id],
                |row| row.get(0),
            )?)
        })
        .expect("count scene-scope events")
    }

    fn j1_set_pov(db: &Database, scene_id: &str, entry_id: &str) {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET pov_character_id = ?1 WHERE id = ?2",
                rusqlite::params![entry_id, scene_id],
            )?;
            Ok(())
        })
        .expect("set POV");
    }

    fn j1_pov(db: &Database, scene_id: &str) -> Option<String> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT pov_character_id FROM tree_nodes WHERE id = ?1",
                rusqlite::params![scene_id],
                |row| row.get(0),
            )?)
        })
        .expect("read POV")
    }

    /// Name the character as the Scene's knowledge holder through the real
    /// Scope writer (the Codex entry must exist and be a character).
    fn j1_set_holder(db: &Database, project_id: &str, scene_id: &str, entry_id: &str) {
        let current = j1_scope(db, project_id, scene_id);
        crate::narrative_extraction::update_narrative_scene_scope(
            db,
            crate::narrative_extraction::NarrativeSceneScopeUpdatePayload {
                project_id: project_id.to_string(),
                scene_id: scene_id.to_string(),
                request_id: format!("j1-holder-{}", uuid::Uuid::new_v4()),
                session_id: "j1-session".to_string(),
                event_uid: uuid::Uuid::new_v4().to_string(),
                base_version: current.binding.version,
                updated_at: chrono::Utc::now().to_rfc3339(),
                scope: crate::narrative_extraction::NarrativeSceneScopeUpdateV1 {
                    schema_version: 1,
                    compatibility_marker:
                        grimodex_core::narrative_scene_scope::NarrativeScopeCompatibilityMarkerV1::Explicit,
                    query_identity: current.binding.query_identity.clone(),
                    material_constraint: current.binding.material_constraint.clone(),
                    knowledge_holder:
                        grimodex_core::narrative_scene_scope::NarrativeScopePrincipalV1::Character {
                            reference: entry_id.to_string(),
                        },
                    audience: current.binding.audience.clone(),
                },
            },
        )
        .expect("name the character as holder");
    }

    /// Raw binding row; the typed read fails closed on a stale character
    /// reference, which is exactly the state these tests set up.
    fn j1_raw_binding(db: &Database, scene_id: &str) -> (i64, String, String) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT version, source_token, knowledge_holder_json
                   FROM narrative_scene_scope_bindings WHERE scene_id = ?1",
                rusqlite::params![scene_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?)
        })
        .expect("read raw binding")
    }

    fn j1_entry_type(db: &Database, entry_id: &str) -> Option<String> {
        db.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT type FROM codex_entries WHERE id = ?1",
                    rusqlite::params![entry_id],
                    |row| row.get(0),
                )
                .optional()?)
        })
        .expect("read entry type")
    }

    fn j1_force_type(db: &Database, entry_id: &str, type_slug: &str) {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET type = ?1 WHERE id = ?2",
                rusqlite::params![type_slug, entry_id],
            )?;
            Ok(())
        })
        .expect("force entry type (test setup)");
    }

    fn j1_native_delete(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        base_version: i64,
    ) -> anyhow::Result<Value> {
        agent_codex_delete_impl(
            db,
            AgentCodexDeletePayload {
                project_id: project_id.to_string(),
                session_id: "sess".to_string(),
                surface: None,
                entry_id: entry_id.to_string(),
                base_version,
            },
        )
    }

    fn j1_native_type_update(
        db: &Database,
        project_id: &str,
        entry_id: &str,
        base_version: i64,
        type_slug: &str,
    ) -> anyhow::Result<Value> {
        let mut payload =
            tracked_codex_update_payload(project_id, entry_id, base_version, "retyped", 4);
        payload.type_slug = Some(type_slug.to_string());
        agent_codex_update_impl(db, payload)
    }

    struct J1Snapshot {
        version: i64,
        source_token: String,
        events: i64,
        entry_type: Option<String>,
        entry_rows: i64,
    }

    fn j1_snapshot(db: &Database, project_id: &str, scene_id: &str, entry_id: &str) -> J1Snapshot {
        let scope = j1_scope(db, project_id, scene_id);
        J1Snapshot {
            version: scope.binding.version,
            source_token: scope.binding.source_token,
            events: j1_scope_event_count(db, project_id, scene_id),
            entry_type: j1_entry_type(db, entry_id),
            entry_rows: table_count(db, "narrative_change_events"),
        }
    }

    fn assert_j1_unchanged(before: &J1Snapshot, after: &J1Snapshot, context: &str) {
        assert_eq!(before.version, after.version, "{context}: binding version");
        assert_eq!(before.source_token, after.source_token, "{context}: token");
        assert_eq!(before.events, after.events, "{context}: scope events");
        assert_eq!(before.entry_type, after.entry_type, "{context}: entry type");
        assert_eq!(before.entry_rows, after.entry_rows, "{context}: feed rows");
    }

    fn assert_referenced(error: anyhow::Error, context: &str) {
        assert!(
            error
                .to_string()
                .contains("NEX_SCENE_SCOPE_CHARACTER_REFERENCED"),
            "{context}: {error}"
        );
    }

    #[test]
    fn pov_only_character_delete_advances_scope_generation() {
        // Native writer, Codex entry delete.
        {
            let db = test_db();
            let project_id = insert_project(&db);
            let created = tracked_codex_create(&db, &project_id, "pov-native", "Pov", 3);
            assert_eq!(created["version"], 1);
            let scene_id = j1_bind_scene(&db, &project_id);
            j1_set_pov(&db, &scene_id, "pov-native");
            let other_scene = j1_bind_scene(&db, &project_id);
            let before = j1_scope(&db, &project_id, &scene_id).binding;
            let other_before = j1_scope(&db, &project_id, &other_scene).binding;
            j1_native_delete(&db, &project_id, "pov-native", 1).expect("POV-only delete passes");
            assert_eq!(j1_pov(&db, &scene_id), None);
            let after = j1_scope(&db, &project_id, &scene_id).binding;
            assert_eq!(after.version, before.version + 1);
            assert_ne!(after.source_token, before.source_token);
            assert_eq!(j1_scope_event_count(&db, &project_id, &scene_id), 1);
            let other_after = j1_scope(&db, &project_id, &other_scene).binding;
            assert_eq!(other_after.version, other_before.version);
            assert_eq!(j1_scope_event_count(&db, &project_id, &other_scene), 0);
        }
        // C1-form delete journal redo (delete_codex_entry_cascade from the journal).
        {
            let db = test_db();
            let project_id = insert_project(&db);
            tracked_codex_create(&db, &project_id, "pov-redo", "Pov", 3);
            let deleted = j1_native_delete(&db, &project_id, "pov-redo", 1).expect("delete");
            let journal = deleted["undoJournalId"].as_str().unwrap().to_string();
            agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "undo"))
                .expect("undo delete");
            let scene_id = j1_bind_scene(&db, &project_id);
            j1_set_pov(&db, &scene_id, "pov-redo");
            let before = j1_scope(&db, &project_id, &scene_id).binding;
            agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "redo"))
                .expect("redo delete");
            assert_eq!(j1_pov(&db, &scene_id), None);
            let after = j1_scope(&db, &project_id, &scene_id).binding;
            assert_eq!(after.version, before.version + 1);
            assert_eq!(j1_scope_event_count(&db, &project_id, &scene_id), 1);
        }
        // Create journal undo (grimodex-core revert on the db-side guard).
        {
            let db = test_db();
            let project_id = insert_project(&db);
            let created = tracked_codex_create(&db, &project_id, "pov-create", "Pov", 3);
            let journal = created["undoJournalId"].as_str().unwrap().to_string();
            let scene_id = j1_bind_scene(&db, &project_id);
            j1_set_pov(&db, &scene_id, "pov-create");
            let before = j1_scope(&db, &project_id, &scene_id).binding;
            agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "undo"))
                .expect("undo create");
            assert_eq!(j1_entry_type(&db, "pov-create"), None);
            assert_eq!(j1_pov(&db, &scene_id), None);
            let after = j1_scope(&db, &project_id, &scene_id).binding;
            assert_eq!(after.version, before.version + 1);
            assert_eq!(j1_scope_event_count(&db, &project_id, &scene_id), 1);
        }
        // Pre-C1 (root-only) delete journal: undo re-inserts; redo rolls back atomically.
        {
            let db = test_db();
            let project_id = insert_project(&db);
            tracked_codex_create(&db, &project_id, "pov-legacy", "Pov", 3);
            let deleted = j1_native_delete(&db, &project_id, "pov-legacy", 1).expect("delete");
            let journal = deleted["undoJournalId"].as_str().unwrap().to_string();
            db.with_conn(|conn| {
                let raw: String = conn.query_row(
                    "SELECT before_json FROM undo_journal WHERE id = ?1",
                    rusqlite::params![journal],
                    |row| row.get(0),
                )?;
                let snapshot: Value = serde_json::from_str(&raw)?;
                conn.execute(
                    "UPDATE undo_journal SET before_json = ?1 WHERE id = ?2",
                    rusqlite::params![snapshot["entry"].to_string(), journal],
                )?;
                Ok(())
            })
            .expect("rewrite as a pre-C1 journal");
            agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "undo"))
                .expect("legacy undo delete");
            let scene_id = j1_bind_scene(&db, &project_id);
            j1_set_pov(&db, &scene_id, "pov-legacy");
            let before = j1_snapshot(&db, &project_id, &scene_id, "pov-legacy");
            // A pre-C1 delete redo has never been able to build its Feed event
            // (no before/after canonical snapshot), so it fails closed. The
            // whole transaction, including the POV generation, rolls back.
            let error = agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "redo"))
                .expect_err("pre-C1 delete redo fails closed");
            assert!(
                error.to_string().contains("no before or after state"),
                "{error}"
            );
            assert_j1_unchanged(
                &before,
                &j1_snapshot(&db, &project_id, &scene_id, "pov-legacy"),
                "failed pre-C1 delete redo",
            );
            assert_eq!(j1_pov(&db, &scene_id).as_deref(), Some("pov-legacy"));
        }
        // The shared cascade helper hands back the events itself.
        {
            let db = test_db();
            let project_id = insert_project(&db);
            tracked_codex_create(&db, &project_id, "pov-direct", "Pov", 3);
            let scene_id = j1_bind_scene(&db, &project_id);
            j1_set_pov(&db, &scene_id, "pov-direct");
            let events = db
                .with_conn(|conn| {
                    delete_codex_entry_cascade(conn, &project_id, "pov-direct", Some(1), None)
                })
                .expect("direct cascade delete");
            assert_eq!(events.len(), 2);
            assert_eq!(
                events[0].object_key,
                json!({ "kind": "scene-scope", "sceneId": scene_id })
            );
            assert_eq!(
                events[1].object_key,
                json!({ "kind": "scene", "sceneId": scene_id })
            );
        }
    }

    #[test]
    fn character_reference_journal_paths_reject_and_invalidate() {
        // (1) Referenced character: every Native and journal route that would
        // delete it or change its type is refused with no partial state.
        {
            let db = test_db();
            let project_id = insert_project(&db);
            let created = tracked_codex_create(&db, &project_id, "j1-char", "Holder", 3);
            let create_journal = created["undoJournalId"].as_str().unwrap().to_string();
            let scene_id = j1_bind_scene(&db, &project_id);
            j1_set_holder(&db, &project_id, &scene_id, "j1-char");
            j1_set_pov(&db, &scene_id, "j1-char");
            let before = j1_snapshot(&db, &project_id, &scene_id, "j1-char");
            assert_referenced(
                j1_native_delete(&db, &project_id, "j1-char", 1).unwrap_err(),
                "native delete",
            );
            assert_referenced(
                j1_native_type_update(&db, &project_id, "j1-char", 1, "location").unwrap_err(),
                "native type change",
            );
            assert_referenced(
                agent_undo_journal_impl(&db, undo_payload(&project_id, &create_journal, "undo"))
                    .unwrap_err(),
                "journal create undo",
            );
            assert_j1_unchanged(
                &before,
                &j1_snapshot(&db, &project_id, &scene_id, "j1-char"),
                "referenced character",
            );
            // A refused route leaves the POV, too.
            assert_eq!(j1_pov(&db, &scene_id).as_deref(), Some("j1-char"));
        }
        // (2) A journal update whose undo / redo moves a referenced character to
        // another type is refused; moving a non-character back to character
        // invalidates every binding that names it (A1).
        {
            let db = test_db();
            let project_id = insert_project(&db);
            tracked_codex_create(&db, &project_id, "j1-typed", "Typed", 3);
            // character -> location is journaled as an update (before=character).
            let updated = j1_native_type_update(&db, &project_id, "j1-typed", 1, "location")
                .expect("retype before any reference");
            let update_journal = updated["undoJournalId"].as_str().unwrap().to_string();
            assert_eq!(j1_entry_type(&db, "j1-typed").as_deref(), Some("location"));
            let scene_id = j1_bind_scene(&db, &project_id);
            // Simulate a reference that predates the guard (stale binding): the
            // entry is a character only while the holder is written.
            j1_force_type(&db, "j1-typed", "character");
            j1_set_holder(&db, &project_id, &scene_id, "j1-typed");
            j1_force_type(&db, "j1-typed", "location");
            let stale = j1_raw_binding(&db, &scene_id);
            assert!(stale.2.contains("j1-typed"), "{}", stale.2);
            // Undo writes `character` back: A1 is invalidated, generation advances.
            agent_undo_journal_impl(&db, undo_payload(&project_id, &update_journal, "undo"))
                .expect("undo type change back to character");
            assert_eq!(j1_entry_type(&db, "j1-typed").as_deref(), Some("character"));
            let invalidated = j1_scope(&db, &project_id, &scene_id).binding;
            assert_eq!(
                invalidated.knowledge_holder,
                grimodex_core::narrative_scene_scope::NarrativeScopePrincipalV1::Reader {}
            );
            assert_eq!(
                invalidated.compatibility_marker,
                grimodex_core::narrative_scene_scope::NarrativeScopeCompatibilityMarkerV1::Unknown
            );
            assert!(invalidated.version > stale.0);
            assert_ne!(invalidated.source_token, stale.1);
            assert_eq!(j1_scope_event_count(&db, &project_id, &scene_id), 2);
            // The old reference does not come back by itself: the next holder
            // needs a fresh approval, and the redo (character -> location) is
            // allowed again only while nothing references the character.
            j1_set_holder(&db, &project_id, &scene_id, "j1-typed");
            let before_redo = j1_snapshot(&db, &project_id, &scene_id, "j1-typed");
            assert_referenced(
                agent_undo_journal_impl(&db, undo_payload(&project_id, &update_journal, "redo"))
                    .unwrap_err(),
                "journal update redo away from character",
            );
            assert_j1_unchanged(
                &before_redo,
                &j1_snapshot(&db, &project_id, &scene_id, "j1-typed"),
                "refused redo",
            );
        }
        // (3) A journal update undo moves a referenced character away.
        {
            let db = test_db();
            let project_id = insert_project(&db);
            let mut create_payload =
                tracked_codex_create_payload(&project_id, "j1-loc", "Place", 3);
            create_payload.type_slug = "location".to_string();
            agent_codex_create_impl(&db, create_payload).expect("create a location");
            let updated = j1_native_type_update(&db, &project_id, "j1-loc", 1, "character")
                .expect("location -> character");
            let update_journal = updated["undoJournalId"].as_str().unwrap().to_string();
            let scene_id = j1_bind_scene(&db, &project_id);
            j1_set_holder(&db, &project_id, &scene_id, "j1-loc");
            let before = j1_snapshot(&db, &project_id, &scene_id, "j1-loc");
            assert_referenced(
                agent_undo_journal_impl(&db, undo_payload(&project_id, &update_journal, "undo"))
                    .unwrap_err(),
                "journal update undo away from character",
            );
            assert_j1_unchanged(
                &before,
                &j1_snapshot(&db, &project_id, &scene_id, "j1-loc"),
                "refused undo",
            );
        }
        // (4) Re-inserting a character (create redo) invalidates a stale reference.
        {
            let db = test_db();
            let project_id = insert_project(&db);
            let created = tracked_codex_create(&db, &project_id, "j1-reinsert", "Again", 3);
            let create_journal = created["undoJournalId"].as_str().unwrap().to_string();
            let scene_id = j1_bind_scene(&db, &project_id);
            j1_set_holder(&db, &project_id, &scene_id, "j1-reinsert");
            let saved = db
                .with_conn(|conn| {
                    Ok(conn.query_row(
                        "SELECT compatibility_marker, knowledge_holder_json, version,
                                source_token, updated_at
                           FROM narrative_scene_scope_bindings WHERE scene_id = ?1",
                        rusqlite::params![scene_id],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, i64>(2)?,
                                row.get::<_, String>(3)?,
                                row.get::<_, String>(4)?,
                            ))
                        },
                    )?)
                })
                .expect("save the referenced binding");
            // Reproduce a reference that outlived its character (a state older
            // builds could leave): clear the holder, undo the create, then put
            // the saved binding row back.
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_scene_scope_bindings
                        SET knowledge_holder_json = '{\"kind\":\"reader\"}'
                      WHERE scene_id = ?1",
                    rusqlite::params![scene_id],
                )?;
                Ok(())
            })
            .expect("detach the holder (test setup)");
            agent_undo_journal_impl(&db, undo_payload(&project_id, &create_journal, "undo"))
                .expect("undo create once nothing references the character");
            assert_eq!(j1_entry_type(&db, "j1-reinsert"), None);
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_scene_scope_bindings
                        SET compatibility_marker = ?1, knowledge_holder_json = ?2,
                            version = ?3, source_token = ?4, updated_at = ?5
                      WHERE scene_id = ?6",
                    rusqlite::params![saved.0, saved.1, saved.2, saved.3, saved.4, scene_id],
                )?;
                Ok(())
            })
            .expect("restore the stale reference (test setup)");
            agent_undo_journal_impl(&db, undo_payload(&project_id, &create_journal, "redo"))
                .expect("redo create re-inserts the character");
            assert_eq!(
                j1_entry_type(&db, "j1-reinsert").as_deref(),
                Some("character")
            );
            let after = j1_scope(&db, &project_id, &scene_id).binding;
            assert_eq!(
                after.knowledge_holder,
                grimodex_core::narrative_scene_scope::NarrativeScopePrincipalV1::Reader {}
            );
            assert!(after.version > saved.2);
            assert_ne!(after.source_token, saved.3);
        }
        // (5) Pre-C1 delete journal: undo re-inserts (invalidates), redo is refused
        // while referenced.
        {
            let db = test_db();
            let project_id = insert_project(&db);
            tracked_codex_create(&db, &project_id, "j1-legacy", "Legacy", 3);
            let deleted = j1_native_delete(&db, &project_id, "j1-legacy", 1).expect("delete");
            let journal = deleted["undoJournalId"].as_str().unwrap().to_string();
            db.with_conn(|conn| {
                let raw: String = conn.query_row(
                    "SELECT before_json FROM undo_journal WHERE id = ?1",
                    rusqlite::params![journal],
                    |row| row.get(0),
                )?;
                let snapshot: Value = serde_json::from_str(&raw)?;
                conn.execute(
                    "UPDATE undo_journal SET before_json = ?1 WHERE id = ?2",
                    rusqlite::params![snapshot["entry"].to_string(), journal],
                )?;
                Ok(())
            })
            .expect("rewrite as a pre-C1 journal");
            agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "undo"))
                .expect("legacy undo delete");
            let scene_id = j1_bind_scene(&db, &project_id);
            j1_set_holder(&db, &project_id, &scene_id, "j1-legacy");
            let before = j1_snapshot(&db, &project_id, &scene_id, "j1-legacy");
            assert_referenced(
                agent_undo_journal_impl(&db, undo_payload(&project_id, &journal, "redo"))
                    .unwrap_err(),
                "legacy delete redo",
            );
            assert_j1_unchanged(
                &before,
                &j1_snapshot(&db, &project_id, &scene_id, "j1-legacy"),
                "refused legacy redo",
            );
        }
    }
}

#[cfg(test)]
#[path = "reference_cascade_feed_tests.rs"]
mod reference_cascade_feed_tests;
