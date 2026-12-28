//! Mastra の段は通常の会話履歴と分離し、実行中の回の持ち主だけが読み書きする。
use super::{
    immediate, require_nonterminal_state, AnalysisReadBasisEntryV1, AnalysisReadBasisRevision,
    RunRoute, RunStart, MAX_CHECKPOINT_BYTES, MAX_CHECKPOINT_DIGEST_BYTES,
};
use crate::mastra_tool_result::digest_value;
use crate::Database;
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

pub(super) const FORMAT: &str = "mastra-resume-1";
const MAX_TEXT_BYTES: usize = 256 * 1024;
const MAX_PARTS_BYTES: usize = 8 * 1024 * 1024;
const INVALID: &str = "MASTRA_CHECKPOINT_INVALID";
const REPLAY: &str = "MASTRA_STEP_REPLAY_MISMATCH";
const NUMBER: &str = "MASTRA_STEP_NUMBER_MISMATCH";
const BODY: &str = "MASTRA_STEP_BODY_INVALID";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppliedPhase {
    phase_id: String,
    phase_version: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExposureItem {
    entry_id: String,
    entry_version: u64,
    applied_phases: Vec<AppliedPhase>,
    released: bool,
}

fn valid_items(items: &[ExposureItem]) -> bool {
    let id = |s: &str| !s.is_empty() && s.trim() == s && s.encode_utf16().count() <= 512;
    items.len() <= 4096
        && items.iter().all(|item| {
            id(&item.entry_id)
                && item.entry_version <= 9_007_199_254_740_991
                && item.applied_phases.len() <= 512
                && item
                    .applied_phases
                    .iter()
                    .all(|p| id(&p.phase_id) && p.phase_version <= 9_007_199_254_740_991)
        })
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Limits {
    token_budget: u64,
    max_tool_calls: u64,
    max_user_questions: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Origin {
    request: String,
    active_scene_id: Option<String>,
    effective_scene_id: Option<String>,
    language: String,
    limits: Limits,
    #[serde(skip_serializing_if = "Option::is_none")]
    injected_items: Option<Vec<ExposureItem>>,
}

impl Origin {
    fn valid(&self) -> bool {
        self.request.len() <= MAX_TEXT_BYTES
            && matches!(self.language.as_str(), "ja" | "en")
            && self.injected_items.as_deref().is_none_or(valid_items)
            && [&self.active_scene_id, &self.effective_scene_id]
                .into_iter()
                .flatten()
                .all(|s| !s.trim().is_empty())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Counts {
    tokens_used: u64,
    #[serde(deserialize_with = "Option::deserialize")]
    limit_notice_send: Option<u64>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Checkpoint {
    #[serde(skip_serializing_if = "Option::is_none")]
    format: Option<String>,
    turn_id: String,
    last_step: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<Origin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    counts: Option<Counts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    written_message_ids: Option<Vec<String>>,
}

impl Checkpoint {
    fn empty(turn_id: String) -> Self {
        Self {
            format: None,
            turn_id,
            last_step: 0,
            origin: None,
            counts: None,
            written_message_ids: None,
        }
    }

    fn load(conn: &Connection, run_id: &str) -> Result<Self> {
        let (turn, step, body, digest): (String, i64, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT turn_id, checkpoint_step, checkpoint, checkpoint_digest
                   FROM agent_runs WHERE run_id=?1",
                [run_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|_| anyhow::anyhow!(INVALID))?;
        let Some(body) = body else {
            ensure!(step == 0 && digest.is_none(), INVALID);
            return Ok(Self::empty(turn));
        };
        ensure!(body.len() <= MAX_CHECKPOINT_BYTES, INVALID);
        let cp: Self = decode_exact(&body).context(INVALID)?;
        ensure!(
            cp.turn_id == turn
                && cp.last_step == step
                && cp.origin.as_ref().is_none_or(Origin::valid)
                && cp.format.as_deref() == cp.origin.as_ref().map(|_| FORMAT)
                && (cp.counts.is_none() || cp.origin.is_some())
                && cp.written_message_ids.as_ref().is_none_or(|ids| {
                    let mut seen = HashSet::new();
                    ids.iter().all(|id| !id.is_empty() && seen.insert(id))
                })
                && digest == Some(digest_value(&serde_json::to_value(&cp)?)),
            INVALID
        );
        Ok(cp)
    }

    fn save(&self, conn: &Connection, run_id: &str, activity: bool) -> Result<()> {
        let value = serde_json::to_value(self)?;
        let encoded = serde_json::to_string(&value)?;
        ensure!(
            encoded.len() <= MAX_CHECKPOINT_BYTES,
            "MASTRA_CHECKPOINT_TOO_LARGE"
        );
        conn.execute(
            "UPDATE agent_runs SET checkpoint=?1,checkpoint_digest=?2,checkpoint_step=?3,
            activity_at=CASE WHEN ?4 THEN datetime('now') ELSE activity_at END WHERE run_id=?5",
            params![
                encoded,
                digest_value(&value),
                self.last_step,
                activity,
                run_id
            ],
        )?;
        Ok(())
    }
}

pub(super) fn written_message_ids(conn: &Connection, run_id: &str) -> Option<Vec<String>> {
    Checkpoint::load(conn, run_id)
        .ok()
        .map(|cp| cp.written_message_ids.unwrap_or_default())
}

pub(super) fn retain_message_ids(conn: &Connection, run_id: &str, ids: Vec<String>) -> Result<()> {
    let turn = Checkpoint::load(conn, run_id)?.turn_id;
    Checkpoint {
        written_message_ids: Some(ids),
        ..Checkpoint::empty(turn)
    }
    .save(conn, run_id, false)
}

pub(super) fn prepare_origin<'a>(
    run: &RunStart<'a>,
    input: &Value,
    digest: &str,
) -> Result<impl FnOnce(&Transaction<'_>) -> Result<()> + 'a> {
    const ERROR: &str = "AGENT_RUN_CHECKPOINT_INVALID";
    ensure!(
        run.route == RunRoute::Mastra
            && !digest.is_empty()
            && digest.len() <= MAX_CHECKPOINT_DIGEST_BYTES
            && input.as_object().is_some_and(|obj| obj.len() == 2)
            && input["format"] == FORMAT,
        ERROR
    );
    let origin = Origin::deserialize(&input["origin"]).ok().context(ERROR)?;
    ensure!(
        origin.valid() && serde_json::to_value(&origin)? == input["origin"],
        ERROR
    );
    let cp = Checkpoint {
        format: Some(FORMAT.into()),
        origin: Some(origin),
        ..Checkpoint::empty(run.turn_id.into())
    };
    ensure!(
        serde_json::to_vec(&cp)?.len() <= MAX_CHECKPOINT_BYTES,
        "AGENT_RUN_CHECKPOINT_TOO_LARGE"
    );
    let id = run.run_id;
    Ok(move |tx: &Transaction<'_>| cp.save(tx, id, true))
}

// 新規行の照合と書込み、控えの更新は同じ即時取引内で行う。
#[cfg(any(test, feature = "native-current-human-capture"))]
pub(crate) fn allows_new_message(
    conn: &Connection,
    run_id: &str,
    turn_id: &str,
    owner: Option<&str>,
    project: &str,
    session: &str,
) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_runs
          WHERE run_id=?1 AND turn_id=?2 AND execution_owner=?3
            AND project_id=?4 AND chat_session_id=?5
            AND route='mastra' AND mastra_memory_turn=1
            AND status='running')",
        params![run_id, turn_id, owner, project, session],
        |row| row.get(0),
    )?)
}

#[cfg(any(test, feature = "native-current-human-capture"))]
pub(crate) fn record_written_message(
    conn: &Connection,
    project: &str,
    session: &str,
    message: &str,
    role: &str,
    save_run: Option<&str>,
) -> Result<()> {
    let run: Option<String> = conn
        .query_row(
            "SELECT r.run_id FROM agent_runs r WHERE r.project_id=?1 AND r.chat_session_id=?2
        AND r.route='mastra' AND r.mastra_memory_turn=1
        AND r.status IN ('running','waiting_user','waiting_approval','finalizing')
        AND (r.run_id=?3 OR (?3 IS NULL AND (
             (?4='user' AND r.origin_user_message_id=?5) OR
             (?4='assistant' AND (r.origin_assistant_message_id=?5 OR EXISTS(
                SELECT 1 FROM mastra_message_parts p WHERE p.run_id=r.run_id AND p.sdk_message_id=?5))))))",
            params![project, session, save_run, role, message],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(run) = run {
        let mut cp = Checkpoint::load(conn, &run)?;
        let ids = cp.written_message_ids.get_or_insert_default();
        if !ids.iter().any(|id| id == message) {
            ids.push(message.into());
            cp.save(conn, &run, false)?;
        }
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MastraStepRead {
    pub run_id: String,
    pub project_id: String,
    pub chat_session_id: String,
    pub turn_id: String,
    pub step_number: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Block {
    Text {
        content: String,
    },
    Thinking {
        content: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
    ToolUse {
        id: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Response {
    blocks: Vec<Block>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenCall {
    tool_call_id: String,
    tool_name: String,
    args: Map<String, Value>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MastraStepOpen {
    #[serde(flatten)]
    scope: MastraStepRead,
    sdk_message_id: String,
    calls: Vec<OpenCall>,
    response: Response,
    #[serde(skip_serializing_if = "Option::is_none")]
    counts: Option<Counts>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MastraStepFill {
    #[serde(flatten)]
    scope: MastraStepRead,
    tool_call_id: String,
    result: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_basis: Option<Vec<AnalysisReadBasisEntryV1>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exposure: Option<Vec<ExposureItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    counts: Option<Counts>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Call,
    Result,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MastraStepCall {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    state: Option<State>,
    pub tool_call_id: String,
    pub tool_name: String,
    pub args: Map<String, Value>,
    pub result: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_basis: Option<Vec<AnalysisReadBasisEntryV1>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    exposure: Option<Vec<ExposureItem>>,
}

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MastraStepWrite {
    pub run_id: String,
    pub project_id: String,
    pub chat_session_id: String,
    pub turn_id: String,
    pub step_number: i64,
    pub sdk_message_id: String,
    pub calls: Vec<MastraStepCall>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    response: Option<Response>,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MastraStepReceipt {
    pub run_id: String,
    pub step_number: i64,
    pub sdk_message_id: String,
}

impl MastraStepRead {
    fn receipt(self, sdk_message_id: String) -> MastraStepReceipt {
        MastraStepReceipt {
            run_id: self.run_id,
            step_number: self.step_number,
            sdk_message_id,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredParts {
    format: u8,
    parts: Vec<StoredPart>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response: Option<Response>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredPart {
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "toolInvocation")]
    invocation: MastraStepCall,
}

impl StoredPart {
    fn new(invocation: MastraStepCall) -> Self {
        Self {
            kind: "tool-invocation".into(),
            invocation,
        }
    }

    fn terminal_digest(self) -> Value {
        let call = self.invocation;
        let mut invocation = json!({
            "state": call.state,
            "toolCallId": call.tool_call_id,
            "toolName": call.tool_name,
            "args": digest_value(&Value::Object(call.args)),
            "result": digest_value(&call.result),
        });
        if let Some(basis) = call.source_basis {
            invocation["sourceBasis"] = json!(basis);
        }
        if let Some(exposure) = call.exposure {
            invocation["exposure"] = json!(exposure);
        }
        json!({"type": self.kind, "toolInvocation": invocation})
    }
}

// serde が構造体の代わりに受ける配列や、欠落と null の取り違えも壊れた行とする。
fn decode_exact<T: serde::de::DeserializeOwned + Serialize>(body: &str) -> Option<T> {
    let value: Value = serde_json::from_str(body).ok()?;
    let input = T::deserialize(&value).ok()?;
    (serde_json::to_value(&input).ok()? == value).then_some(input)
}

impl StoredParts {
    fn validate(&self) -> Result<()> {
        ensure!(
            matches!((self.format, &self.response), (2, None) | (3, Some(_))),
            BODY
        );
        ensure!(
            !self.parts.is_empty() && (self.format == 2 || self.parts.len() <= 512),
            "MASTRA_STEP_CALLS_INVALID"
        );
        let mut ids = HashSet::new();
        for part in &self.parts {
            let call = &part.invocation;
            ensure!(
                part.kind == "tool-invocation"
                    && match call.state {
                        Some(State::Call) =>
                            self.format == 3
                                && call.result.is_null()
                                && call.source_basis.is_none()
                                && call.exposure.is_none(),
                        Some(State::Result) => self.format == 3 || call.exposure.is_none(),
                        None => false,
                    },
                BODY
            );
            ensure!(
                !call.tool_call_id.trim().is_empty()
                    && !call.tool_name.trim().is_empty()
                    && ids.insert(&call.tool_call_id),
                "MASTRA_STEP_CALLS_INVALID"
            );
            if self.format == 3 {
                ensure!(
                    serde_json::to_vec(&call.args)?.len() <= MAX_TEXT_BYTES
                        && call.exposure.as_deref().is_none_or(valid_items),
                    "MASTRA_STEP_CALLS_INVALID"
                );
            }
            for source in call.source_basis.iter().flatten() {
                let revision = match &source.revision {
                    AnalysisReadBasisRevision::Version(v)
                    | AnalysisReadBasisRevision::ContentHash(v) => v,
                };
                ensure!(
                    !source.source_id.trim().is_empty()
                        && !source.source_kind.trim().is_empty()
                        && !revision.trim().is_empty(),
                    "MASTRA_STEP_SOURCE_BASIS_INVALID"
                );
            }
        }
        if let Some(response) = &self.response {
            let ids = response.blocks.iter().filter_map(|b| match b {
                Block::ToolUse { id } => Some(id),
                _ => None,
            });
            ensure!(
                ids.eq(self.parts.iter().map(|p| &p.invocation.tool_call_id)),
                "MASTRA_STEP_CALLS_INVALID"
            );
        }
        Ok(())
    }

    fn encode(&self) -> Result<String> {
        self.validate()?;
        let encoded = serde_json::to_string(self)?;
        if self.format == 3 {
            ensure!(encoded.len() <= MAX_PARTS_BYTES, "MASTRA_STEP_TOO_LARGE");
            // 引数・結果が格納用の外枠を足した深さでも読み戻せることを確かめる。
            serde_json::from_str::<Value>(&encoded).map_err(|_| anyhow::anyhow!(BODY))?;
        }
        Ok(encoded)
    }

    fn decode(body: &str) -> Option<Self> {
        let stored: Self = decode_exact(body)?;
        stored.validate().ok()?;
        (stored.format == 2 || body.len() <= MAX_PARTS_BYTES).then_some(stored)
    }

    fn complete(&self) -> bool {
        self.parts
            .iter()
            .all(|part| part.invocation.state == Some(State::Result))
    }
}

fn require_scope(conn: &Connection, owner: &str, scope: &MastraStepRead) -> Result<i64> {
    let state = require_nonterminal_state(conn, &scope.run_id, owner)?;
    ensure!(
        state.status == "running",
        "AGENT_RUN_VERSION_OR_STATUS_MISMATCH"
    );
    ensure!(scope.step_number > 0, "MASTRA_STEP_NUMBER_INVALID");
    conn.query_row(
        "SELECT r.checkpoint_step FROM agent_runs r
           JOIN chat_sessions s ON s.id=r.chat_session_id AND s.project_id=r.project_id
          WHERE r.run_id=?1 AND r.project_id=?2 AND r.chat_session_id=?3
            AND r.turn_id=?4 AND r.route='mastra' AND r.mastra_memory_turn=1
            AND s.id NOT LIKE 'nir1-local-%'",
        params![
            scope.run_id,
            scope.project_id,
            scope.chat_session_id,
            scope.turn_id
        ],
        |row| row.get(0),
    )
    .optional()?
    .context("MASTRA_STEP_SCOPE_MISMATCH")
}

fn existing_step(conn: &Connection, scope: &MastraStepRead) -> Result<Option<(String, String)>> {
    conn.query_row(
        "SELECT sdk_message_id, parts_json FROM mastra_message_parts
          WHERE run_id=?1 AND project_id=?2 AND chat_session_id=?3 AND step_number=?4",
        params![
            scope.run_id,
            scope.project_id,
            scope.chat_session_id,
            scope.step_number
        ],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
    .map_err(|_| anyhow::anyhow!(BODY))
}

fn insert_step(
    tx: &Transaction<'_>,
    scope: &MastraStepRead,
    sdk_message_id: &str,
    encoded: &str,
) -> Result<()> {
    let conflict: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM mastra_message_parts WHERE sdk_message_id=?1 AND run_id<>?2)
             OR EXISTS(SELECT 1 FROM agent_runs WHERE run_id=?2 AND origin_user_message_id=?1)
             OR EXISTS(SELECT 1 FROM chat_messages m
                WHERE m.id=?1 AND (m.role<>'assistant' OR m.session_id<>?3 OR (
                  NOT EXISTS(SELECT 1 FROM mastra_message_parts WHERE sdk_message_id=?1 AND run_id=?2)
                  AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE run_id=?2 AND origin_assistant_message_id=?1))))",
        params![sdk_message_id,scope.run_id,scope.chat_session_id], |r| r.get(0),
    )?;
    ensure!(!conflict, "MASTRA_STEP_MESSAGE_SCOPE_MISMATCH");
    tx.execute(
        "INSERT INTO mastra_message_parts (run_id,project_id,chat_session_id,step_number,sdk_message_id,parts_json)
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![scope.run_id,scope.project_id,scope.chat_session_id,scope.step_number,sdk_message_id,encoded],
    )?;
    Ok(())
}

fn merge_step(
    tx: &Transaction<'_>,
    scope: &MastraStepRead,
    counts: Option<Counts>,
    advance: bool,
) -> Result<()> {
    let mut cp = Checkpoint::load(tx, &scope.run_id)?;
    if counts.is_some() {
        ensure!(cp.origin.is_some(), INVALID);
        cp.counts = counts;
    }
    if advance {
        cp.last_step = scope.step_number;
    }
    cp.save(tx, &scope.run_id, true)
}

pub fn persist_mastra_step(
    db: &Database,
    owner: &str,
    step: MastraStepWrite,
) -> Result<MastraStepReceipt> {
    let MastraStepWrite {
        run_id,
        project_id,
        chat_session_id,
        turn_id,
        step_number,
        sdk_message_id,
        calls,
        response,
    } = step;
    let scope = MastraStepRead {
        run_id,
        project_id,
        chat_session_id,
        turn_id,
        step_number,
    };
    ensure!(
        !sdk_message_id.trim().is_empty(),
        "MASTRA_STEP_MESSAGE_ID_INVALID"
    );
    ensure!(
        response.is_none()
            && calls
                .iter()
                .all(|c| c.exposure.is_none() && c.state.is_none()),
        "MASTRA_STEP_CALLS_INVALID"
    );
    let parts = calls
        .into_iter()
        .map(|mut call| {
            call.state = Some(State::Result);
            StoredPart::new(call)
        })
        .collect();
    let encoded = StoredParts {
        format: 2,
        parts,
        response: None,
    }
    .encode()?;
    immediate(db, |tx| {
        let current = require_scope(tx, owner, &scope)?;
        if let Some((id, parts)) = existing_step(tx, &scope)? {
            ensure!(
                current == step_number && id == sdk_message_id && parts == encoded,
                REPLAY
            );
        } else {
            ensure!(current.checked_add(1) == Some(step_number), NUMBER);
            insert_step(tx, &scope, &sdk_message_id, &encoded)?;
            merge_step(tx, &scope, None, true)?;
        }
        Ok(scope.receipt(sdk_message_id))
    })
}

fn incremental_step(
    tx: &Transaction<'_>,
    scope: &MastraStepRead,
    current: i64,
) -> Result<Option<(String, StoredParts)>> {
    ensure!(
        scope.step_number == current || current.checked_add(1) == Some(scope.step_number),
        NUMBER
    );
    let Some((id, body)) = existing_step(tx, scope)? else {
        return Ok(None);
    };
    let stored = StoredParts::decode(&body).context(BODY)?;
    ensure!(stored.format == 3, REPLAY);
    ensure!(scope.step_number != current || stored.complete(), BODY);
    Ok(Some((id, stored)))
}

pub fn open_mastra_step(
    db: &Database,
    owner: &str,
    input: MastraStepOpen,
) -> Result<MastraStepReceipt> {
    let MastraStepOpen {
        scope,
        sdk_message_id,
        calls,
        response,
        counts,
    } = input;
    immediate(db, |tx| {
        let current = require_scope(tx, owner, &scope)?;
        if let Some((id, stored)) = incremental_step(tx, &scope, current)? {
            ensure!(
                id == sdk_message_id
                    && stored.response.as_ref() == Some(&response)
                    && calls.len() == stored.parts.len()
                    && calls.iter().zip(&stored.parts).all(|(call, part)| {
                        let saved = &part.invocation;
                        call.tool_call_id == saved.tool_call_id
                            && call.tool_name == saved.tool_name
                            && call.args == saved.args
                    }),
                REPLAY
            );
        } else {
            ensure!(current.checked_add(1) == Some(scope.step_number), NUMBER);
            let assistant: Option<String> = tx.query_row(
                "SELECT origin_assistant_message_id FROM agent_runs WHERE run_id=?1",
                [&scope.run_id],
                |r| r.get(0),
            )?;
            ensure!(
                !sdk_message_id.trim().is_empty() && assistant.as_deref() == Some(&sdk_message_id),
                "MASTRA_STEP_MESSAGE_SCOPE_MISMATCH"
            );
            let parts = calls
                .into_iter()
                .map(|call| {
                    StoredPart::new(MastraStepCall {
                        state: Some(State::Call),
                        tool_call_id: call.tool_call_id,
                        tool_name: call.tool_name,
                        args: call.args,
                        result: Value::Null,
                        source_basis: None,
                        exposure: None,
                    })
                })
                .collect();
            let encoded = StoredParts {
                format: 3,
                parts,
                response: Some(response),
            }
            .encode()?;
            insert_step(tx, &scope, &sdk_message_id, &encoded)?;
            merge_step(tx, &scope, counts, false)?;
        }
        Ok(scope.receipt(sdk_message_id))
    })
}

pub fn fill_mastra_step(
    db: &Database,
    owner: &str,
    input: MastraStepFill,
) -> Result<MastraStepReceipt> {
    let MastraStepFill {
        scope,
        tool_call_id,
        result,
        source_basis,
        exposure,
        counts,
    } = input;
    immediate(db, |tx| {
        let current = require_scope(tx, owner, &scope)?;
        let (id, mut stored) = incremental_step(tx, &scope, current)?.context(NUMBER)?;
        let call = &mut stored
            .parts
            .iter_mut()
            .find(|part| part.invocation.tool_call_id == tool_call_id)
            .context(REPLAY)?
            .invocation;
        if call.state == Some(State::Result) {
            ensure!(
                call.result == result
                    && call.source_basis == source_basis
                    && call.exposure == exposure,
                REPLAY
            );
        } else {
            call.state = Some(State::Result);
            call.result = result;
            call.source_basis = source_basis;
            call.exposure = exposure;
            let encoded = stored.encode()?;
            tx.execute(
                "UPDATE mastra_message_parts SET parts_json=?1 WHERE run_id=?2 AND step_number=?3",
                params![encoded, scope.run_id, scope.step_number],
            )?;
            merge_step(tx, &scope, counts, false)?;
        }
        Ok(scope.receipt(id))
    })
}

pub fn close_mastra_step(
    db: &Database,
    owner: &str,
    scope: MastraStepRead,
) -> Result<MastraStepReceipt> {
    immediate(db, |tx| {
        let current = require_scope(tx, owner, &scope)?;
        let (id, stored) = incremental_step(tx, &scope, current)?.context(NUMBER)?;
        if scope.step_number != current {
            ensure!(stored.complete(), "MASTRA_STEP_INCOMPLETE");
            merge_step(tx, &scope, None, true)?;
        }
        Ok(scope.receipt(id))
    })
}

pub fn read_open_mastra_step(
    db: &Database,
    owner: &str,
    scope: MastraStepRead,
) -> Result<Option<MastraStepWrite>> {
    read_step(db, owner, scope, true)
}

pub fn read_mastra_step(
    db: &Database,
    owner: &str,
    scope: MastraStepRead,
) -> Result<Option<MastraStepWrite>> {
    read_step(db, owner, scope, false)
}

fn read_step(
    db: &Database,
    owner: &str,
    scope: MastraStepRead,
    open: bool,
) -> Result<Option<MastraStepWrite>> {
    immediate(db, |tx| {
        let current = require_scope(tx, owner, &scope)?;
        if open {
            ensure!(current.checked_add(1) == Some(scope.step_number), NUMBER);
        } else if scope.step_number > current {
            return Ok(None);
        }
        let Some((sdk_message_id, body)) = existing_step(tx, &scope)? else {
            return Ok(None);
        };
        let stored = StoredParts::decode(&body).context(BODY)?;
        ensure!(
            if open {
                stored.format == 3
            } else {
                stored.complete()
            },
            BODY
        );
        let calls = stored
            .parts
            .into_iter()
            .map(|part| {
                let mut call = part.invocation;
                if stored.format == 2 {
                    call.state = None;
                }
                call
            })
            .collect();
        Ok(Some(MastraStepWrite {
            run_id: scope.run_id,
            project_id: scope.project_id,
            chat_session_id: scope.chat_session_id,
            turn_id: scope.turn_id,
            step_number: scope.step_number,
            sdk_message_id,
            calls,
            response: stored.response,
        }))
    })
}

pub(super) fn digest_finished_steps(tx: &Transaction<'_>, run_id: &str) -> Result<()> {
    // 更新しても順序が変わらない段番号を使い、本文は一段ずつ処理する。
    let mut next = tx.prepare(
        "SELECT step_number, parts_json FROM mastra_message_parts
        WHERE run_id=?1 AND step_number>?2 ORDER BY step_number LIMIT 1",
    )?;
    let mut update = tx.prepare(
        "UPDATE mastra_message_parts SET parts_json=?1 WHERE run_id=?2 AND step_number=?3",
    )?;
    let mut last = 0_i64;
    while let Some((step, stored)) = next
        .query_row(params![run_id, last], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get_ref(1)?.as_str().ok().and_then(StoredParts::decode),
            ))
        })
        .optional()?
    {
        let content = if let Some(stored) = stored {
            let parts: Vec<_> = stored
                .parts
                .into_iter()
                .map(StoredPart::terminal_digest)
                .collect();
            json!({"format":stored.format,"parts":parts})
        } else {
            json!({"format":0,"parts":[]})
        };
        update.execute(params![serde_json::to_string(&content)?, run_id, step])?;
        last = step;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
