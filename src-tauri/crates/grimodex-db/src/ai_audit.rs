//! Forward-only AI execution audit ledger.
//!
//! Audit events deliberately have no scene/message foreign key. Content
//! deletion and project snapshot restore must not erase execution history.
//! Project chains cascade only with their owner; the workspace chain records
//! executions (such as pre-project connection probes) without a project FK.

use crate::narrative_extraction::nir1_chronicle_index::read_identity::{
    record_audit_only_commit, ReadIdentity,
};
use std::collections::BTreeMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Context;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::Database;

const GENESIS_HASH_HEX: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
pub const AI_AUDIT_SCHEMA_VERSION: i64 = 1;
pub const AI_AUDIT_CAPTURE_CONTRACT_VERSION: i64 = 1;
pub const AI_AUDIT_RECORDER: &str = "grimodex-ai-audit";
pub const AI_AUDIT_DEFAULT_PAGE_SIZE: i64 = 500;
pub const AI_AUDIT_MAX_PAGE_SIZE: i64 = 1_000;
const EVENT_TYPES: &[&str] = &[
    "execution.started",
    "request.prepared",
    "request.dispatched",
    "request.input.injected",
    "request.dispatch.claimed",
    "transport.attempt.started",
    "transport.attempt.finished",
    "response.partial",
    "response.completed",
    "execution.succeeded",
    "execution.failed",
    "execution.cancelled",
    "execution.skipped",
    "execution.cache_hit",
    "execution.retrying",
    "execution.fallback",
];

fn quoted_json_string_end(bytes: &[u8], opening_quote: usize) -> Option<usize> {
    if bytes.get(opening_quote) != Some(&b'"') {
        return None;
    }
    let mut escaped = false;
    for (index, byte) in bytes.iter().enumerate().skip(opening_quote + 1) {
        if escaped {
            escaped = false;
            continue;
        }
        match byte {
            b'\\' => escaped = true,
            b'"' => return Some(index),
            _ => {}
        }
    }
    None
}

fn normalized_credential_key(key: &str) -> String {
    key.chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn segmented_credential_key(key: &str) -> String {
    let mut segmented = String::new();
    let mut previous_was_lower_or_digit = false;
    let mut previous_was_separator = true;
    for character in key.trim().chars() {
        if character.is_ascii_alphanumeric() {
            if character.is_ascii_uppercase()
                && previous_was_lower_or_digit
                && !previous_was_separator
            {
                segmented.push('_');
            }
            segmented.push(character.to_ascii_lowercase());
            previous_was_lower_or_digit =
                character.is_ascii_lowercase() || character.is_ascii_digit();
            previous_was_separator = false;
        } else if !previous_was_separator && !segmented.is_empty() {
            segmented.push('_');
            previous_was_lower_or_digit = false;
            previous_was_separator = true;
        }
    }
    segmented.trim_matches('_').to_string()
}

const STRONG_CREDENTIAL_KEY_MARKERS: &[&str] = &[
    "authorization",
    "authentication",
    "headers",
    "cookie",
    "environment",
    "apikey",
    "accesstoken",
    "bearer",
    "accesskeyid",
    "secretaccesskey",
    "privatekey",
    "password",
    "passwd",
];

fn has_credential_marker_at_key_boundary(normalized: &str, marker: &str) -> bool {
    normalized == marker || normalized.starts_with(marker) || normalized.ends_with(marker)
}

fn safe_token_metric_key(normalized: &str) -> bool {
    const SUFFIXES: &[&str] = &[
        "usage",
        "count",
        "counts",
        "budget",
        "limit",
        "limits",
        "estimate",
        "estimated",
        "total",
        "totals",
        "used",
        "remaining",
        "input",
        "output",
        "cached",
        "reasoning",
        "billable",
    ];
    normalized == "tokens"
        || ["token", "tokens"].into_iter().any(|prefix| {
            normalized
                .strip_prefix(prefix)
                .is_some_and(|suffix| SUFFIXES.contains(&suffix))
        })
}

fn safe_semantic_token_contract_key(normalized: &str) -> bool {
    matches!(
        normalized,
        "tokenizeridentity"
            | "tokenizeridentitystatus"
            | "tokenizeraddsspecialtokens"
            | "tokenizermaytruncateat"
            | "tokenization"
            | "tokenizationcapture"
    )
}

fn is_transport_credential_key(key: &str) -> bool {
    let normalized = normalized_credential_key(key);
    let segmented = segmented_credential_key(key);
    if normalized == "auth"
        || normalized.ends_with("auth")
        || segmented.split('_').any(|segment| segment == "auth")
    {
        return true;
    }
    if STRONG_CREDENTIAL_KEY_MARKERS
        .iter()
        .any(|marker| has_credential_marker_at_key_boundary(&normalized, marker))
    {
        return true;
    }
    if normalized == "env"
        || normalized.starts_with("environment")
        || normalized.starts_with("processenv")
        || normalized.ends_with("env")
    {
        return true;
    }
    if normalized == "secret" || normalized.starts_with("secret") || normalized.ends_with("secret")
    {
        return true;
    }
    normalized == "token"
        || normalized.ends_with("token")
        || (normalized.starts_with("token")
            && !safe_token_metric_key(&normalized)
            && !safe_semantic_token_contract_key(&normalized))
}

const ARRAY_PATH_SEGMENT: &str = "[]";

fn is_declared_ai_visible_path(event_type: &str, path: &[String]) -> bool {
    if event_type == "request.prepared" {
        // Native semantic inference records its exact model input directly at
        // payload.input. Renderer and native provider requests record exact
        // request-body branches under payload.request. A same-named key below
        // metadata/error/diagnostic/options is intentionally not sufficient.
        if path.len() == 1 && path[0] == "input" {
            return true;
        }
        if path.first().is_some_and(|segment| segment == "request") {
            if path.len() == 2
                && ["body", "input", "tools", "modelVisibleContext"].contains(&path[1].as_str())
            {
                return true;
            }
            return path.len() == 3 && path[1] == "messages" && path[2] == ARRAY_PATH_SEGMENT;
        }
    }
    path.len() == 1
        && path[0] == "response"
        && matches!(
            event_type,
            "response.partial" | "response.completed" | "execution.cache_hit"
        )
}

fn is_generated_runtime_diagnostic_path(event_type: &str, path: &[String]) -> bool {
    event_type == "response.partial"
        && path.len() == 2
        && path[0] == "response"
        && path[1] == "runtimeDiagnostic"
}

fn validate_no_transport_credentials(
    value: &Value,
    path: &str,
    event_type: &str,
    json_path: &mut Vec<String>,
    ai_visible: bool,
) -> anyhow::Result<()> {
    match value {
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                json_path.push(ARRAY_PATH_SEGMENT.to_string());
                let child_is_ai_visible =
                    ai_visible || is_declared_ai_visible_path(event_type, json_path);
                validate_no_transport_credentials(
                    item,
                    &format!("{path}[{index}]"),
                    event_type,
                    json_path,
                    child_is_ai_visible,
                )?;
                json_path.pop();
            }
        }
        Value::Object(object) => {
            for (key, child) in object {
                if !ai_visible && is_transport_credential_key(key) {
                    anyhow::bail!("{path}.{key} contains excluded transport credentials");
                }
                json_path.push(key.to_string());
                let child_is_ai_visible =
                    if is_generated_runtime_diagnostic_path(event_type, json_path) {
                        false
                    } else {
                        ai_visible || is_declared_ai_visible_path(event_type, json_path)
                    };
                validate_no_transport_credentials(
                    child,
                    &format!("{path}.{key}"),
                    event_type,
                    json_path,
                    child_is_ai_visible,
                )?;
                json_path.pop();
            }
        }
        _ => {}
    }
    Ok(())
}

/// Redact string values of credential-shaped keys in JSON fragments embedded in a
/// diagnostic. The surrounding diagnostic need not itself be valid JSON. Model output
/// must never be passed here; this helper is only for error/diagnostic boundaries.
pub fn redact_quoted_json_credentials(input: &str) -> String {
    const REPLACEMENT: &str = "\"[REDACTED:credential]\"";
    let mut output = input.to_string();
    let mut search_from = 0usize;

    while search_from < output.len() {
        let Some(relative_quote) = output.as_bytes()[search_from..]
            .iter()
            .position(|byte| *byte == b'"')
        else {
            break;
        };
        let key_start = search_from + relative_quote;
        let Some(key_end) = quoted_json_string_end(output.as_bytes(), key_start) else {
            break;
        };
        let key_token = &output[key_start..=key_end];
        let Ok(key) = serde_json::from_str::<String>(key_token) else {
            search_from = key_end + 1;
            continue;
        };
        let mut cursor = key_end + 1;
        while output
            .as_bytes()
            .get(cursor)
            .is_some_and(u8::is_ascii_whitespace)
        {
            cursor += 1;
        }
        if output.as_bytes().get(cursor) != Some(&b':') {
            search_from = key_end + 1;
            continue;
        }
        cursor += 1;
        while output
            .as_bytes()
            .get(cursor)
            .is_some_and(u8::is_ascii_whitespace)
        {
            cursor += 1;
        }
        if !is_transport_credential_key(&key) || output.as_bytes().get(cursor) != Some(&b'"') {
            search_from = key_end + 1;
            continue;
        }
        let Some(value_end) = quoted_json_string_end(output.as_bytes(), cursor) else {
            break;
        };
        output.replace_range(cursor..=value_end, REPLACEMENT);
        search_from = cursor + REPLACEMENT.len();
    }

    output
}

fn sanitize_diagnostic_url_token(token: &str) -> String {
    let lowercase = token.to_ascii_lowercase();
    let Some(scheme_start) = lowercase
        .find("https://")
        .or_else(|| lowercase.find("http://"))
    else {
        return token.to_string();
    };
    let candidate = &token[scheme_start..];
    let trimmed = candidate.trim_end_matches([')', ']', '}', ',', ';', ':', '"', '\'']);
    let suffix = &candidate[trimmed.len()..];
    let Some(scheme_end) = trimmed.find("://").map(|index| index + 3) else {
        return token.to_string();
    };
    let authority_end = trimmed[scheme_end..]
        .find(['/', '?', '#'])
        .map(|index| scheme_end + index)
        .unwrap_or(trimmed.len());
    let authority = &trimmed[scheme_end..authority_end];
    if authority.is_empty() {
        return token.to_string();
    }
    let authority_without_userinfo = authority
        .rsplit_once('@')
        .map(|(_, host)| host)
        .unwrap_or(authority);
    if authority_without_userinfo.is_empty() {
        return token.to_string();
    }
    let remainder = &trimmed[authority_end..];
    let sensitive_start = remainder.find(['?', '#']).unwrap_or(remainder.len());
    format!(
        "{}{}{}{}{}",
        &token[..scheme_start],
        &trimmed[..scheme_end],
        authority_without_userinfo,
        &remainder[..sensitive_start],
        suffix
    )
}

fn assignment_key_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')
}

fn redact_assignment_credentials(mut input: String) -> String {
    let mut search_from = 0usize;
    while search_from < input.len() {
        let bytes = input.as_bytes();
        let Some(relative_start) = bytes[search_from..]
            .iter()
            .position(|byte| assignment_key_byte(*byte))
        else {
            break;
        };
        let key_start = search_from + relative_start;
        if key_start > 0 && assignment_key_byte(bytes[key_start - 1]) {
            search_from = key_start + 1;
            continue;
        }
        let key_end = bytes[key_start..]
            .iter()
            .position(|byte| !assignment_key_byte(*byte))
            .map(|relative_end| key_start + relative_end)
            .unwrap_or(input.len());
        let key = &input[key_start..key_end];
        let mut cursor = key_end;
        while input
            .as_bytes()
            .get(cursor)
            .is_some_and(u8::is_ascii_whitespace)
        {
            cursor += 1;
        }
        if !is_transport_credential_key(key) || input.as_bytes().get(cursor) != Some(&b'=') {
            search_from = key_end.max(key_start + 1);
            continue;
        }
        cursor += 1;
        while input
            .as_bytes()
            .get(cursor)
            .is_some_and(u8::is_ascii_whitespace)
        {
            cursor += 1;
        }
        let value_start = cursor;
        if value_start >= input.len() {
            break;
        }
        let quote = input.as_bytes()[value_start];
        let value_end = if matches!(quote, b'"' | b'\'') {
            let mut escaped = false;
            let mut end = input.len();
            for (relative, byte) in input.as_bytes()[value_start + 1..].iter().enumerate() {
                if escaped {
                    escaped = false;
                } else if *byte == b'\\' {
                    escaped = true;
                } else if *byte == quote {
                    end = value_start + relative + 2;
                    break;
                }
            }
            end
        } else {
            input.as_bytes()[value_start..]
                .iter()
                .position(|byte| {
                    byte.is_ascii_whitespace()
                        || matches!(*byte, b'&' | b';' | b',' | b')' | b']' | b'}')
                })
                .map(|relative_end| value_start + relative_end)
                .unwrap_or(input.len())
        };
        if value_end == value_start {
            search_from = value_start + 1;
            continue;
        }
        input.replace_range(value_start..value_end, "[REDACTED:credential]");
        search_from = value_start + "[REDACTED:credential]".len();
    }
    input
}

fn redact_marker_values(mut input: String, marker: &str) -> String {
    let mut search_from = 0usize;
    loop {
        let lowercase = input.to_ascii_lowercase();
        let Some(relative) = lowercase[search_from..].find(marker) else {
            break;
        };
        let marker_start = search_from + relative;
        let value_start = marker_start + marker.len();
        let value_end = input[value_start..]
            .find(|character: char| {
                character.is_whitespace() || matches!(character, '&' | ';' | ',' | ')' | ']' | '}')
            })
            .map(|relative_end| value_start + relative_end)
            .unwrap_or(input.len());
        if value_start == value_end {
            search_from = value_start;
            if search_from >= input.len() {
                break;
            }
            continue;
        }
        input.replace_range(marker_start..value_end, "[REDACTED:credential]");
        search_from = marker_start + "[REDACTED:credential]".len();
    }
    input
}

fn redact_credential_headers(mut input: String) -> String {
    let mut line_start = 0usize;
    while let Some(first) = input[line_start..].chars().next() {
        let line_end = input[line_start..]
            .find(['\r', '\n'])
            .map(|relative| line_start + relative)
            .unwrap_or(input.len());
        let Some(relative_colon) = input[line_start..line_end].find(':') else {
            line_start = (line_end + 1).min(input.len());
            continue;
        };
        let colon = line_start + relative_colon;
        let header_name = input[line_start..colon].trim();
        let header_shape = !header_name.is_empty()
            && header_name.chars().all(|character| {
                character.is_ascii_alphanumeric()
                    || character.is_ascii_whitespace()
                    || matches!(character, '-' | '_' | '.')
            });
        if header_shape && is_transport_credential_key(header_name) {
            let value_start = colon + 1;
            input.replace_range(value_start..line_end, " [REDACTED:credential]");
            line_start = value_start + " [REDACTED:credential]".len();
        } else {
            // A credential header can start after a diagnostic prefix on the same line.
            line_start += first.len_utf8();
        }
    }
    input
}

fn ascii_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn redact_api_key_tokens(mut input: String) -> String {
    const PREFIX: &[u8] = b"sk-";
    const REPLACEMENT: &str = "[REDACTED:credential]";
    let mut search_from = 0usize;

    while search_from + PREFIX.len() <= input.len() {
        let bytes = input.as_bytes();
        let Some(relative_start) = bytes[search_from..]
            .windows(PREFIX.len())
            .position(|window| window == PREFIX)
        else {
            break;
        };
        let token_start = search_from + relative_start;
        if token_start > 0 && ascii_word_byte(bytes[token_start - 1]) {
            search_from = token_start + PREFIX.len();
            continue;
        }

        let mut token_end = token_start + PREFIX.len();
        while input
            .as_bytes()
            .get(token_end)
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            token_end += 1;
        }
        while token_end > token_start + PREFIX.len()
            && !ascii_word_byte(input.as_bytes()[token_end - 1])
        {
            token_end -= 1;
        }
        if token_end - (token_start + PREFIX.len()) < 8 {
            search_from = token_start + PREFIX.len();
            continue;
        }

        input.replace_range(token_start..token_end, REPLACEMENT);
        search_from = token_start + REPLACEMENT.len();
    }

    input
}

/// Sanitize provider/transport diagnostics before they cross an IPC or durable
/// audit boundary. This strips URL user-info/query/fragment plus JSON,
/// assignment, bearer, provider API-key tokens, and header-shaped credentials.
/// Model output must never be passed to this diagnostic-only boundary.
pub fn sanitize_diagnostic_credentials(input: &str) -> String {
    let sanitized_urls: String = input
        .split_inclusive(char::is_whitespace)
        .map(|piece| {
            let content = piece.trim_end_matches(char::is_whitespace);
            let whitespace = &piece[content.len()..];
            format!("{}{}", sanitize_diagnostic_url_token(content), whitespace)
        })
        .collect();
    let sanitized_json = redact_quoted_json_credentials(&sanitized_urls);
    let sanitized_assignments = redact_assignment_credentials(sanitized_json);
    let sanitized_bearer = redact_marker_values(sanitized_assignments, "bearer ");
    let sanitized_api_key_tokens = redact_api_key_tokens(sanitized_bearer);
    redact_credential_headers(sanitized_api_key_tokens)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendAiAuditEvent {
    pub event_id: String,
    pub execution_id: String,
    pub operation_id: String,
    pub parent_execution_id: Option<String>,
    pub path_id: String,
    pub event_type: String,
    pub timestamp: i64,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiAuditAppendResult {
    pub inserted_count: usize,
    pub tail_sequence: i64,
    pub tail_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiAuditEvent {
    pub sequence: i64,
    pub event_id: String,
    pub scope_id: String,
    pub project_id: Option<String>,
    pub execution_id: String,
    pub operation_id: String,
    pub parent_execution_id: Option<String>,
    pub path_id: String,
    pub event_type: String,
    pub timestamp: i64,
    pub recorded_at: i64,
    pub payload: Value,
    pub payload_sha256: String,
    pub prev_hash: String,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiAuditSnapshot {
    pub scope_id: String,
    pub project_id: Option<String>,
    pub after_sequence: i64,
    pub high_water_sequence: i64,
    pub high_water_hash: String,
    pub next_after_sequence: Option<i64>,
    pub events: Vec<AiAuditEvent>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiAuditVerifyResult {
    pub ok: bool,
    pub verified_through_sequence: i64,
    pub broken_at_sequence: Option<i64>,
    pub reason: Option<String>,
    pub tail_hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HashInput<'a> {
    scope_id: &'a str,
    project_id: Option<&'a str>,
    sequence: i64,
    event_id: &'a str,
    execution_id: &'a str,
    operation_id: &'a str,
    parent_execution_id: Option<&'a str>,
    path_id: &'a str,
    event_type: &'a str,
    timestamp: i64,
    recorded_at: i64,
    payload_sha256: &'a str,
    prev_hash: &'a str,
}

fn canonical_json_value(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonical_json_value).collect()),
        Value::Object(map) => {
            let sorted: BTreeMap<_, _> = map
                .iter()
                .map(|(key, value)| (key.clone(), canonical_json_value(value)))
                .collect();
            Value::Object(sorted.into_iter().collect())
        }
        _ => value.clone(),
    }
}

fn canonical_payload_for_append(mut payload: Value) -> anyhow::Result<String> {
    let enriched = payload
        .as_object_mut()
        .context("payload must be a JSON object")?;
    enriched.insert(
        "auditSchemaVersion".to_string(),
        Value::from(AI_AUDIT_SCHEMA_VERSION),
    );
    enriched.insert(
        "captureContractVersion".to_string(),
        Value::from(AI_AUDIT_CAPTURE_CONTRACT_VERSION),
    );
    enriched.insert(
        "recorder".to_string(),
        Value::String(AI_AUDIT_RECORDER.to_string()),
    );
    let app_version = enriched
        .get("appVersion")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("unknown")
        .to_string();
    enriched.insert("appVersion".to_string(), Value::String(app_version));
    canonical_stored_payload(&payload)
}

fn canonical_stored_payload(payload: &Value) -> anyhow::Result<String> {
    payload
        .as_object()
        .context("payload must be a JSON object")?;
    serde_json::to_string(&canonical_json_value(payload)).context("serialize AI audit payload")
}

fn validate_stored_capture_contract(payload: &Value) -> anyhow::Result<()> {
    let payload = payload
        .as_object()
        .context("payload must be a JSON object")?;
    anyhow::ensure!(
        payload.get("auditSchemaVersion").and_then(Value::as_i64) == Some(AI_AUDIT_SCHEMA_VERSION),
        "payload.auditSchemaVersion is unsupported"
    );
    anyhow::ensure!(
        payload
            .get("captureContractVersion")
            .and_then(Value::as_i64)
            == Some(AI_AUDIT_CAPTURE_CONTRACT_VERSION),
        "payload.captureContractVersion is unsupported"
    );
    anyhow::ensure!(
        payload.get("recorder").and_then(Value::as_str) == Some(AI_AUDIT_RECORDER),
        "payload.recorder is unsupported"
    );
    anyhow::ensure!(
        payload
            .get("appVersion")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.trim().is_empty()),
        "payload.appVersion is required"
    );
    Ok(())
}

fn sha256_hex(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes.as_ref()))
}

fn compute_hash(input: HashInput<'_>) -> anyhow::Result<String> {
    let bytes = serde_json::to_vec(&input).context("serialize AI audit hash body")?;
    Ok(sha256_hex(bytes))
}

fn recorded_at_now_ms() -> anyhow::Result<i64> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .context("system clock is before Unix epoch")?
        .as_millis();
    i64::try_from(millis).context("system clock milliseconds exceed i64")
}

pub fn ai_audit_scope_id(project_id: Option<&str>) -> anyhow::Result<String> {
    match project_id {
        Some(project_id) => {
            anyhow::ensure!(!project_id.trim().is_empty(), "projectId must be non-empty");
            anyhow::ensure!(
                project_id == project_id.trim(),
                "projectId must not contain surrounding whitespace"
            );
            Ok(format!("project:{project_id}"))
        }
        None => Ok("workspace".to_string()),
    }
}

fn validate_event(event: &AppendAiAuditEvent) -> anyhow::Result<()> {
    for (name, value) in [
        ("eventId", event.event_id.as_str()),
        ("executionId", event.execution_id.as_str()),
        ("operationId", event.operation_id.as_str()),
        ("pathId", event.path_id.as_str()),
        ("eventType", event.event_type.as_str()),
    ] {
        anyhow::ensure!(!value.trim().is_empty(), "{name} is required");
    }
    anyhow::ensure!(event.timestamp >= 0, "timestamp must be non-negative");
    anyhow::ensure!(
        EVENT_TYPES.contains(&event.event_type.as_str()),
        "unsupported AI audit eventType"
    );
    let payload = event
        .payload
        .as_object()
        .context("payload must be a JSON object")?;
    let capture_state = payload
        .get("captureState")
        .and_then(Value::as_str)
        .context("payload.captureState is required")?;
    anyhow::ensure!(
        matches!(
            capture_state,
            "complete"
                | "partial"
                | "redacted"
                | "truncated"
                | "legacy_missing"
                | "unobservable_provider"
        ),
        "unsupported payload.captureState"
    );
    validate_no_transport_credentials(
        &event.payload,
        "payload",
        &event.event_type,
        &mut Vec::new(),
        false,
    )?;
    if event.event_type == "request.prepared" {
        anyhow::ensure!(
            payload.get("credentialsExcluded").and_then(Value::as_bool) == Some(true),
            "request.prepared requires payload.credentialsExcluded=true"
        );
    }
    if event.event_type == "request.input.injected" {
        const MAX_INJECTED_INPUT_ID_CHARS: usize = 128;
        anyhow::ensure!(
            payload.keys().all(|key| matches!(
                key.as_str(),
                "captureState" | "appVersion" | "conversationId" | "inputId" | "turnId" | "midTurn"
            )),
            "request.input.injected has an unexpected payload key"
        );
        for key in ["conversationId", "inputId", "turnId"] {
            let value = payload
                .get(key)
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .with_context(|| format!("request.input.injected requires payload.{key}"))?;
            if key == "inputId" {
                anyhow::ensure!(
                    value.chars().nth(MAX_INJECTED_INPUT_ID_CHARS).is_none(),
                    "request.input.injected payload.inputId is too long"
                );
            }
        }
        anyhow::ensure!(
            payload.get("midTurn").and_then(Value::as_bool) == Some(true),
            "request.input.injected requires payload.midTurn=true"
        );
    }
    if let Some(redactions) = payload.get("redactions") {
        let redactions = redactions
            .as_array()
            .context("payload.redactions must be an array")?;
        for redaction in redactions {
            let redaction = redaction
                .as_object()
                .context("payload.redactions entries must be objects")?;
            let non_empty_string = |key: &str| {
                redaction
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                    .with_context(|| format!("payload.redactions.{key} is required"))
            };
            let original_sha256 = non_empty_string("originalSha256")?;
            anyhow::ensure!(
                original_sha256.len() == 64
                    && original_sha256
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
                "payload.redactions.originalSha256 must be lowercase SHA-256 hex"
            );
            non_empty_string("path")?;
            non_empty_string("ruleId")?;
            anyhow::ensure!(
                redaction.get("category").and_then(Value::as_str) == Some("credential"),
                "payload.redactions.category must be credential"
            );
            anyhow::ensure!(
                redaction
                    .get("originalByteLength")
                    .and_then(Value::as_u64)
                    .is_some(),
                "payload.redactions.originalByteLength must be a non-negative integer"
            );
            anyhow::ensure!(
                redaction.get("placeholder").and_then(Value::as_str)
                    == Some("[REDACTED:credential]"),
                "payload.redactions.placeholder is invalid"
            );
            anyhow::ensure!(
                redaction.get("reversible").and_then(Value::as_bool) == Some(false),
                "payload.redactions.reversible must be false"
            );
        }
    }
    Ok(())
}

fn current_tail(conn: &Connection, scope_id: &str) -> anyhow::Result<(i64, String)> {
    Ok(conn
        .query_row(
            "SELECT sequence, hash FROM ai_audit_events
             WHERE scope_id = ? ORDER BY sequence DESC LIMIT 1",
            params![scope_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .unwrap_or_else(|| (0, GENESIS_HASH_HEX.to_string())))
}

#[derive(Debug, PartialEq, Eq)]
struct ExistingEventFingerprint {
    execution_id: String,
    operation_id: String,
    parent_execution_id: Option<String>,
    path_id: String,
    event_type: String,
    timestamp: i64,
    payload_sha256: String,
}

fn existing_event_fingerprint(
    conn: &Connection,
    scope_id: &str,
    event_id: &str,
) -> anyhow::Result<Option<ExistingEventFingerprint>> {
    Ok(conn
        .query_row(
            "SELECT execution_id, operation_id, parent_execution_id, path_id,
                    event_type, timestamp, payload_sha256
             FROM ai_audit_events WHERE scope_id = ? AND event_id = ?",
            params![scope_id, event_id],
            |row| {
                Ok(ExistingEventFingerprint {
                    execution_id: row.get(0)?,
                    operation_id: row.get(1)?,
                    parent_execution_id: row.get(2)?,
                    path_id: row.get(3)?,
                    event_type: row.get(4)?,
                    timestamp: row.get(5)?,
                    payload_sha256: row.get(6)?,
                })
            },
        )
        .optional()?)
}

#[derive(Debug, PartialEq, Eq)]
struct ExistingExecutionIdentity {
    operation_id: String,
    parent_execution_id: Option<String>,
    path_id: String,
    started: bool,
    prepared_before_dispatch: bool,
    dispatched: bool,
    response_completed: bool,
    terminal_event_type: Option<String>,
}

fn existing_execution_identity(
    conn: &Connection,
    scope_id: &str,
    execution_id: &str,
) -> anyhow::Result<Option<ExistingExecutionIdentity>> {
    let identity = conn
        .query_row(
            "SELECT operation_id, parent_execution_id, path_id
               FROM ai_audit_events
              WHERE scope_id = ? AND execution_id = ?
              ORDER BY sequence ASC LIMIT 1",
            params![scope_id, execution_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((operation_id, parent_execution_id, path_id)) = identity else {
        return Ok(None);
    };
    // Ignore the potentially large response.partial/transport-attempt stream;
    // only lifecycle boundary rows are needed to validate the next append.
    let mut statement = conn.prepare(
        "SELECT event_type
           FROM ai_audit_events
          WHERE scope_id = ? AND execution_id = ?
            AND event_type IN (
                'execution.started', 'request.prepared', 'request.dispatched',
                'response.completed', 'execution.succeeded', 'execution.failed',
                'execution.cancelled', 'execution.skipped', 'execution.cache_hit'
            )
          ORDER BY sequence ASC",
    )?;
    let mut rows = statement.query(params![scope_id, execution_id])?;
    let mut started = false;
    let mut prepared_before_dispatch = false;
    let mut dispatched = false;
    let mut response_completed = false;
    let mut terminal_event_type = None;
    let mut observe = |event_type: String| match event_type.as_str() {
        "execution.started" => started = true,
        "request.prepared" if !dispatched => prepared_before_dispatch = true,
        "request.dispatched" => dispatched = true,
        "response.completed" => response_completed = true,
        "execution.succeeded"
        | "execution.failed"
        | "execution.cancelled"
        | "execution.skipped"
        | "execution.cache_hit"
            if terminal_event_type.is_none() =>
        {
            terminal_event_type = Some(event_type);
        }
        _ => {}
    };
    while let Some(row) = rows.next()? {
        observe(row.get::<_, String>(0)?);
    }
    Ok(Some(ExistingExecutionIdentity {
        operation_id,
        parent_execution_id,
        path_id,
        started,
        prepared_before_dispatch,
        dispatched,
        response_completed,
        terminal_event_type,
    }))
}

fn validate_ai_audit_lifecycle_transition(
    existing: Option<&ExistingExecutionIdentity>,
    event: &AppendAiAuditEvent,
) -> anyhow::Result<()> {
    let Some(existing) = existing else {
        anyhow::ensure!(
            event.event_type == "execution.started",
            "AI audit execution must begin with execution.started: {}",
            event.execution_id
        );
        return Ok(());
    };
    anyhow::ensure!(
        existing.started,
        "AI audit execution has no leading execution.started event: {}",
        event.execution_id
    );

    match event.event_type.as_str() {
        "execution.started" => anyhow::bail!(
            "AI audit execution already has execution.started: {}",
            event.execution_id
        ),
        "request.prepared" => {
            if existing.dispatched {
                anyhow::ensure!(
                    event
                        .payload
                        .get("effectiveRequestReceipt")
                        .and_then(Value::as_bool)
                        == Some(true),
                    "post-dispatch request.prepared requires payload.effectiveRequestReceipt=true"
                );
            }
        }
        "request.dispatched" => {
            anyhow::ensure!(
                existing.prepared_before_dispatch,
                "request.dispatched requires a durable pre-dispatch request.prepared"
            );
            anyhow::ensure!(
                !existing.dispatched,
                "AI audit execution already has request.dispatched: {}",
                event.execution_id
            );
        }
        "request.dispatch.claimed" => {
            anyhow::ensure!(
                existing.dispatched,
                "request.dispatch.claimed requires a durable request.dispatched event"
            );
        }
        "request.input.injected"
        | "transport.attempt.started"
        | "transport.attempt.finished"
        | "response.partial"
        | "response.completed"
        | "execution.retrying"
        | "execution.fallback" => {
            anyhow::ensure!(
                existing.dispatched,
                "{} requires a durable request.dispatched event",
                event.event_type
            );
        }
        "execution.succeeded" => {
            anyhow::ensure!(
                existing.dispatched,
                "execution.succeeded requires a durable request.dispatched event"
            );
            anyhow::ensure!(
                existing.response_completed,
                "execution.succeeded requires a durable response.completed event"
            );
        }
        "execution.failed" | "execution.cancelled" => {
            // Provider setup, pre-dispatch persistence, cancellation, or unwind
            // can terminate after start without ever claiming a model dispatch.
        }
        "execution.skipped" | "execution.cache_hit" => {
            anyhow::ensure!(
                !existing.dispatched,
                "{} must not follow request.dispatched",
                event.event_type
            );
        }
        _ => unreachable!("validate_event rejects unsupported event types"),
    }
    Ok(())
}

const OMITTED_REASONING: &str = "[OMITTED:openai-reasoning-ciphertext]";
const REASONING_LIMITATION: &str = "openai-reasoning-ciphertext-omitted";

fn array_at<'a>(value: &'a mut Value, path: &str) -> &'a mut [Value] {
    match value.pointer_mut(path) {
        Some(Value::Array(items)) => items,
        _ => &mut [],
    }
}

fn omit_reasoning_signature(block: &mut Value) -> bool {
    let Some(Value::String(signature)) = block.get_mut("signature") else {
        return false;
    };
    // Responses の build_agent_input が再送する形式だけを対象にする。
    let Ok(mut meta) = serde_json::from_str::<Value>(signature) else {
        return false;
    };
    if !meta["id"].is_string() || !meta["ec"].is_string() {
        return false;
    }
    meta["ec"] = Value::from(OMITTED_REASONING);
    *signature = meta.to_string();
    true
}

fn omit_thinking_signatures(blocks: &mut [Value]) -> bool {
    let mut omitted = false;
    for block in blocks {
        if block["type"] == "thinking" {
            omitted |= omit_reasoning_signature(block);
        }
    }
    omitted
}

fn omit_body_reasoning(body: &mut Value) -> bool {
    let mut omitted = false;
    for item in array_at(body, "/input") {
        if item["type"] == "reasoning" && item["encrypted_content"].is_string() {
            item["encrypted_content"] = Value::from(OMITTED_REASONING);
            omitted = true;
        }
    }
    // Anthropic の最終 body では署名が assistant の content に移る。
    for message in array_at(body, "/messages") {
        if message["role"] == "assistant" {
            omitted |= omit_thinking_signatures(array_at(message, "/content"));
        }
    }
    omitted
}

fn omit_reasoning_ciphertext(payload: &mut Value) -> anyhow::Result<bool> {
    let mut omitted = omit_thinking_signatures(array_at(payload, "/response/blocks"));
    for message in array_at(payload, "/request/messages") {
        for block in array_at(message, "/thinkingBlocks") {
            omitted |= omit_reasoning_signature(block);
        }
    }
    if let Some(body) = payload.pointer_mut("/request/body") {
        if let Value::String(text) = body {
            if let Ok(mut parsed) = serde_json::from_str::<Value>(text) {
                if omit_body_reasoning(&mut parsed) {
                    *text = parsed.to_string();
                    omitted = true;
                }
            }
        } else {
            omitted |= omit_body_reasoning(body);
        }
    }
    if omitted {
        if payload["captureState"] == "complete" {
            payload["captureState"] = Value::from("partial");
        }
        if payload.get("limitations").is_none() {
            payload["limitations"] = Value::Array(Vec::new());
        }
        let limitations = payload["limitations"]
            .as_array_mut()
            .context("payload.limitations must be an array")?;
        if !limitations
            .iter()
            .any(|value| value == REASONING_LIMITATION)
        {
            limitations.push(Value::from(REASONING_LIMITATION));
        }
    }
    Ok(omitted)
}

pub(crate) fn append_ai_audit_events_in_transaction(
    conn: &Connection,
    project_id: Option<&str>,
    events: &[AppendAiAuditEvent],
) -> anyhow::Result<AiAuditAppendResult> {
    let scope_id = ai_audit_scope_id(project_id)?;
    let (mut sequence, mut prev_hash) = current_tail(conn, &scope_id)?;
    let mut inserted_count = 0usize;
    let mut preceding_dispatch = None;

    for event in events {
        let mut stored = event.clone();
        let omitted = omit_reasoning_ciphertext(&mut stored.payload)?;
        validate_event(&stored)?;
        let payload = canonical_payload_for_append(stored.payload)?;
        let payload_sha256 = sha256_hex(payload.as_bytes());
        if let Some(existing) = existing_event_fingerprint(conn, &scope_id, &event.event_id)? {
            // 省略前の行への再送でも、digest 以外の識別項目はすべて照合する。
            let retry_digest = if omitted && existing.payload_sha256 != payload_sha256 {
                sha256_hex(canonical_payload_for_append(event.payload.clone())?)
            } else {
                payload_sha256
            };
            let expected = ExistingEventFingerprint {
                execution_id: event.execution_id.clone(),
                operation_id: event.operation_id.clone(),
                parent_execution_id: event.parent_execution_id.clone(),
                path_id: event.path_id.clone(),
                event_type: event.event_type.clone(),
                timestamp: event.timestamp,
                payload_sha256: retry_digest,
            };
            anyhow::ensure!(
                existing == expected,
                "eventId collision with different AI audit payload: {}",
                event.event_id
            );
            continue;
        }

        let existing = existing_execution_identity(conn, &scope_id, &event.execution_id)?;
        if let Some(existing) = existing.as_ref() {
            anyhow::ensure!(
                existing.operation_id == event.operation_id
                    && existing.parent_execution_id == event.parent_execution_id
                    && existing.path_id == event.path_id,
                "execution identity mismatch for AI audit execution: {}",
                event.execution_id
            );
            anyhow::ensure!(
                existing.terminal_event_type.is_none(),
                "AI audit execution already reached terminal event {}: {}",
                existing.terminal_event_type.as_deref().unwrap_or("unknown"),
                event.execution_id
            );
        }
        validate_ai_audit_lifecycle_transition(existing.as_ref(), event)?;
        if event.event_type == "request.input.injected" {
            anyhow::ensure!(
                preceding_dispatch == Some(event.execution_id.as_str()),
                "request.input.injected must immediately follow request.dispatched in the same batch"
            );
        }

        sequence += 1;
        let recorded_at = recorded_at_now_ms()?;
        let hash = compute_hash(HashInput {
            scope_id: &scope_id,
            project_id,
            sequence,
            event_id: &event.event_id,
            execution_id: &event.execution_id,
            operation_id: &event.operation_id,
            parent_execution_id: event.parent_execution_id.as_deref(),
            path_id: &event.path_id,
            event_type: &event.event_type,
            timestamp: event.timestamp,
            recorded_at,
            payload_sha256: &payload_sha256,
            prev_hash: &prev_hash,
        })?;
        conn.execute(
            "INSERT INTO ai_audit_events
             (scope_id, project_id, sequence, event_id, execution_id, operation_id,
             parent_execution_id, path_id, event_type, timestamp, recorded_at,
              payload, payload_sha256, prev_hash, hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                scope_id,
                project_id,
                sequence,
                event.event_id,
                event.execution_id,
                event.operation_id,
                event.parent_execution_id,
                event.path_id,
                event.event_type,
                event.timestamp,
                recorded_at,
                payload,
                payload_sha256,
                prev_hash,
                hash,
            ],
        )?;
        prev_hash = hash;
        inserted_count += 1;
        // 既存行の再送はこの batch で新たに書いた送信の証拠にはしない。
        preceding_dispatch =
            (event.event_type == "request.dispatched").then_some(event.execution_id.as_str());
    }

    Ok(AiAuditAppendResult {
        inserted_count,
        tail_sequence: sequence,
        tail_hash: prev_hash,
    })
}

/// 監査行の commit をどこまで永続化するか。
///
/// 主 DB は WAL＋`synchronous=NORMAL` で開く（`Database::new`）。NORMAL の commit は
/// process の crash（kill -9 を含む）には耐えるが、commit ごとに WAL を fsync しないので、
/// 停電や OS の crash では最後の commit 群を失いうる。外部送信の前提になる行だけは、
/// その transaction の間だけ `synchronous=FULL` にして commit 時に WAL を fsync させる。
/// 他の writer の既定（NORMAL）は変えない。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AiAuditCommitDurability {
    /// 接続の既定（WAL＋NORMAL）のまま commit する。
    ConnectionDefault,
    /// commit の時点で WAL を fsync し、停電・OS の crash にも耐える。
    PowerLossDurable,
}

/// 外部送信の経路が書く batch を分類する。
///
/// `request.dispatched` を含む batch は、その commit の直後に provider への送信が起きうる
/// 「送信前の commit」なので durable にする。同じ execution の `execution.started`／
/// `request.prepared` が前の batch（NORMAL）で commit 済みでも、WAL は追記だけなので、
/// この commit の fsync がそれより前の frame もまとめて永続化する（checkpoint 済みの frame は、
/// NORMAL でも checkpoint の前に WAL、後に DB file が sync されている）。
/// `request.dispatched` より後の行（effective request の receipt、transport の attempt、
/// `response.partial` の microbatch、終端）は NORMAL のまま。送信の事実と送信前の要求は、
/// 先に durable にした `request.dispatched`（とそれより前の `request.prepared`）が持つ。
pub fn external_dispatch_commit_durability(
    events: &[AppendAiAuditEvent],
) -> AiAuditCommitDurability {
    if events
        .iter()
        .any(|event| event.event_type == "request.dispatched")
    {
        AiAuditCommitDurability::PowerLossDurable
    } else {
        AiAuditCommitDurability::ConnectionDefault
    }
}

/// SQLite の `synchronous` の値（0=OFF, 1=NORMAL, 2=FULL, 3=EXTRA）。
const SQLITE_SYNCHRONOUS_FULL: i64 = 2;

/// 試験用：AI 監査の各 COMMIT の直前に読んだ `PRAGMA synchronous` を thread ごとに記録する。
/// 下流の crate（post-effect）の試験は feature `ai-audit-commit-test-probe` で使う。
/// 製品の build では有効にしない。
#[cfg(any(test, feature = "ai-audit-commit-test-probe"))]
pub mod commit_test_probe {
    use std::cell::RefCell;

    use rusqlite::Connection;

    thread_local! {
        static OBSERVED_COMMIT_SYNCHRONOUS: RefCell<Vec<i64>> = const { RefCell::new(Vec::new()) };
    }

    /// この thread でこれまでに記録した COMMIT 時点の値を取り出して空にする。
    pub fn take_observed_commit_synchronous() -> Vec<i64> {
        OBSERVED_COMMIT_SYNCHRONOUS.with(|observed| std::mem::take(&mut *observed.borrow_mut()))
    }

    pub(super) fn record(conn: &Connection) {
        let level = conn
            .query_row("PRAGMA synchronous", [], |row| row.get::<_, i64>(0))
            .unwrap_or(-1);
        OBSERVED_COMMIT_SYNCHRONOUS.with(|observed| observed.borrow_mut().push(level));
    }
}

#[cfg(test)]
thread_local! {
    /// 試験用：次の restore を失敗させる。
    static FAIL_NEXT_DURABILITY_RESTORE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub(crate) fn fail_next_durability_restore_for_test() {
    FAIL_NEXT_DURABILITY_RESTORE.with(|fail| fail.set(true));
}

/// AI 監査の `BEGIN IMMEDIATE` … `COMMIT`／`ROLLBACK`。body が失敗すれば ROLLBACK する。
fn run_ai_audit_immediate_transaction<T>(
    conn: &Connection,
    body: impl FnOnce() -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    match body() {
        Ok(value) => {
            #[cfg(any(test, feature = "ai-audit-commit-test-probe"))]
            commit_test_probe::record(conn);
            if let Err(error) = conn.execute_batch("COMMIT") {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(error.into());
            }
            Ok(value)
        }
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

/// durable commit の後に接続の `synchronous`／`fullfsync` を元に戻せなかった。
///
/// 戻せないまま接続を使い続けると、以後の editor の保存などすべての commit に fsync が乗る。
/// この error を返す append は失敗として扱われ（送信しない側。commit 済みの行は FULL で
/// 永続化されている）、`Database` の method は既存の仕組みで接続を quarantine する。
#[derive(Debug)]
pub struct AiAuditDurabilityRestoreError {
    message: String,
}

impl std::fmt::Display for AiAuditDurabilityRestoreError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "AI_AUDIT_DURABILITY_RESTORE_FAILED: {}",
            self.message
        )
    }
}

impl std::error::Error for AiAuditDurabilityRestoreError {}

/// 1 つの transaction の間だけ `synchronous=FULL`（WAL では commit ごとに WAL を fsync）と
/// `fullfsync=ON`（macOS では fsync でなく F_FULLFSYNC。他の OS では効果なし）にする guard。
///
/// SQLite は transaction の中で safety level を変えられないので、BEGIN の前に作り、
/// COMMIT／ROLLBACK の後に [`Self::finish`] で戻す。主接続は `Mutex<Connection>` の下で使うので、
/// guard が生きている間に他の writer が同じ接続で commit することはない。
/// `finish` に届かなかった場合（panic）は drop が戻す。開いたままの transaction は commit せず
/// ROLLBACK してから戻す（panic の後の主接続は Mutex の poison で以後使われない）。
/// 元の値が FULL より強い（EXTRA）なら弱めない。
pub(crate) struct PowerLossDurableCommitGuard<'conn> {
    conn: &'conn Connection,
    previous_synchronous: i64,
    previous_fullfsync: i64,
    armed: bool,
}

impl<'conn> PowerLossDurableCommitGuard<'conn> {
    pub(crate) fn enable(conn: &'conn Connection) -> anyhow::Result<Self> {
        anyhow::ensure!(
            conn.is_autocommit(),
            "AI audit power-loss durable commit must start outside a transaction"
        );
        let previous_synchronous: i64 =
            conn.query_row("PRAGMA synchronous", [], |row| row.get(0))?;
        let previous_fullfsync: i64 = conn.query_row("PRAGMA fullfsync", [], |row| row.get(0))?;
        let guard = Self {
            conn,
            previous_synchronous,
            previous_fullfsync,
            armed: true,
        };
        if let Err(error) = guard.apply() {
            // 設定の途中で失敗した。戻せなければ戻し損ねの error を優先する。
            guard.finish()?;
            return Err(error);
        }
        Ok(guard)
    }

    fn apply(&self) -> anyhow::Result<()> {
        let target = self.previous_synchronous.max(SQLITE_SYNCHRONOUS_FULL);
        self.conn.execute_batch(&format!(
            "PRAGMA synchronous={target}; PRAGMA fullfsync=ON;"
        ))?;
        let synchronous: i64 = self
            .conn
            .query_row("PRAGMA synchronous", [], |row| row.get(0))?;
        let fullfsync: i64 = self
            .conn
            .query_row("PRAGMA fullfsync", [], |row| row.get(0))?;
        anyhow::ensure!(
            synchronous >= SQLITE_SYNCHRONOUS_FULL && fullfsync == 1,
            "AI audit power-loss durable commit could not enable synchronous=FULL"
        );
        Ok(())
    }

    fn restore(&mut self) -> anyhow::Result<()> {
        self.armed = false;
        if !self.conn.is_autocommit() {
            // COMMIT／ROLLBACK に届かなかった。開いたままの transaction を次の利用者に
            // 渡さず、commit もしない。
            let _ = self.conn.execute_batch("ROLLBACK");
        }
        #[cfg(test)]
        if FAIL_NEXT_DURABILITY_RESTORE.with(|fail| fail.replace(false)) {
            anyhow::bail!("simulated durability restore failure");
        }
        self.conn.execute_batch(&format!(
            "PRAGMA synchronous={}; PRAGMA fullfsync={};",
            self.previous_synchronous, self.previous_fullfsync
        ))?;
        let synchronous: i64 = self
            .conn
            .query_row("PRAGMA synchronous", [], |row| row.get(0))?;
        let fullfsync: i64 = self
            .conn
            .query_row("PRAGMA fullfsync", [], |row| row.get(0))?;
        anyhow::ensure!(
            synchronous == self.previous_synchronous && fullfsync == self.previous_fullfsync,
            "connection durability level did not return to synchronous={} fullfsync={}",
            self.previous_synchronous,
            self.previous_fullfsync
        );
        Ok(())
    }

    /// 元の値に戻す。戻せなければ [`AiAuditDurabilityRestoreError`]。
    pub(crate) fn finish(mut self) -> Result<(), AiAuditDurabilityRestoreError> {
        self.restore()
            .map_err(|error| AiAuditDurabilityRestoreError {
                message: format!("{error:#}"),
            })
    }
}

impl Drop for PowerLossDurableCommitGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            if let Err(error) = self.restore() {
                tracing::warn!(%error, "failed to restore SQLite synchronous after AI audit commit");
            }
        }
    }
}

fn guard_for_durability(
    conn: &Connection,
    durability: AiAuditCommitDurability,
) -> anyhow::Result<Option<PowerLossDurableCommitGuard<'_>>> {
    match durability {
        AiAuditCommitDurability::PowerLossDurable => {
            PowerLossDurableCommitGuard::enable(conn).map(Some)
        }
        AiAuditCommitDurability::ConnectionDefault => Ok(None),
    }
}

/// guard があれば戻し、戻せなければ戻し損ねの error を transaction の結果より優先して返す。
fn finish_durable_commit<T>(
    guard: Option<PowerLossDurableCommitGuard<'_>>,
    result: anyhow::Result<T>,
) -> anyhow::Result<T> {
    if let Some(guard) = guard {
        guard.finish()?;
    }
    result
}

/// 汎用の append。接続の既定（WAL＋NORMAL）で commit する。
///
/// local の推論（`grimodex-semantic` の embedding／reranker）と、`request.dispatched` より
/// 後の行（effective request の receipt、transport の attempt）を書く native の observer が
/// 使う。外部送信の経路は
/// [`append_external_ai_audit_events_for_scope`] を使う。
pub fn append_ai_audit_events_for_scope(
    conn: &Connection,
    project_id: Option<&str>,
    events: &[AppendAiAuditEvent],
) -> anyhow::Result<AiAuditAppendResult> {
    append_ai_audit_events_with_durability(
        conn,
        project_id,
        events,
        AiAuditCommitDurability::ConnectionDefault,
    )
}

/// 外部送信の経路（renderer の `ai_audit_append_batch`、post-effect）の append。
/// `request.dispatched` を含む送信前の batch だけを停電にも耐える commit にする
/// （[`external_dispatch_commit_durability`]）。durable にできなければ append は失敗し、
/// 呼出し側は送信しない（fail-closed）。
///
/// 注意：既定は汎用の append（NORMAL）で、durable にするかは呼出し側の選択に依る。
/// 外部送信の経路を新しく足すときは、必ずこちらを使う（汎用の append を使うと、
/// 送信前の `request.dispatched` が停電で失われうる）。
pub fn append_external_ai_audit_events_for_scope(
    conn: &Connection,
    project_id: Option<&str>,
    events: &[AppendAiAuditEvent],
) -> anyhow::Result<AiAuditAppendResult> {
    append_ai_audit_events_with_durability(
        conn,
        project_id,
        events,
        external_dispatch_commit_durability(events),
    )
}

fn append_ai_audit_events_with_durability(
    conn: &Connection,
    project_id: Option<&str>,
    events: &[AppendAiAuditEvent],
    durability: AiAuditCommitDurability,
) -> anyhow::Result<AiAuditAppendResult> {
    append_ai_audit_events_with_durability_and_busy(
        conn,
        project_id,
        events,
        durability,
        BUSY_TIMEOUT,
    )
}

/// The longest SQLite busy wait of the deadline-bound append, whatever time is
/// left. A connection already taken here is held while it waits for another
/// writer, so the wait is short (DR-CHATIR-S1-12). When it is not enough, a
/// pre-inference append is a connection-busy and a terminal one is deferred.
pub(crate) const BOUNDED_APPEND_MAX_BUSY_WAIT: Duration = Duration::from_secs(1);

/// The busy wait of the deadline-bound append: the time left, at most
/// [`BOUNDED_APPEND_MAX_BUSY_WAIT`].
pub(crate) fn bounded_append_busy_wait(remaining: Duration) -> Duration {
    remaining.min(BOUNDED_APPEND_MAX_BUSY_WAIT)
}

/// [`append_ai_audit_events_with_durability`] with the SQLite busy wait chosen
/// by the caller (the deadline-bound chat IR append clips it to the time left).
fn append_ai_audit_events_with_durability_and_busy(
    conn: &Connection,
    project_id: Option<&str>,
    events: &[AppendAiAuditEvent],
    durability: AiAuditCommitDurability,
    busy_timeout: Duration,
) -> anyhow::Result<AiAuditAppendResult> {
    // The NIR-1 local generation namespace is written only by the dedicated
    // Native append; the generic path (renderer, N-API, post-effect, semantic)
    // rejects the whole batch before any transaction opens.
    crate::nir1_local_audit::reject_reserved_events(events)?;
    conn.busy_timeout(busy_timeout)?;
    // BEGIN より前に作り、COMMIT／ROLLBACK の後に戻す。
    let durable_commit = guard_for_durability(conn, durability)?;
    // DR-CP4-V-6: both states are read under this transaction's write lock
    // (after BEGIN IMMEDIATE, before COMMIT), so no other commit falls between
    // them. A failed read only means nothing is recorded; it never fails the
    // append, and the append's SQL, order and content are unchanged.
    let mut audit_only = None;
    let result = run_ai_audit_immediate_transaction(conn, || {
        let before = ReadIdentity::read_in_audit_append(conn);
        let appended = append_ai_audit_events_in_transaction(conn, project_id, events)?;
        audit_only = before.zip(ReadIdentity::read_in_audit_append(conn));
        Ok(appended)
    });
    if result.is_ok() {
        if let Some((before, after)) = audit_only {
            record_audit_only_commit(conn, before, after);
        }
    }
    finish_durable_commit(durable_commit, result)
}

const CLI_DISPATCH_PATHS: &[&str] = &["cli_chat_stream", "codex_app_cli_fallback"];
const CLI_KINDS: &[&str] = &["claude", "codex", "opencode"];

fn cli_request_digest_value(request: &Value) -> anyhow::Result<Value> {
    let request = request
        .as_object()
        .context("request.prepared payload.request must be an object")?;
    anyhow::ensure!(
        request.get("provider").and_then(Value::as_str) == Some("cli"),
        "request.prepared CLI request.provider is invalid"
    );
    let options = request
        .get("options")
        .and_then(Value::as_object)
        .context("request.prepared CLI request.options is required")?;
    let cli = options
        .get("cli")
        .and_then(Value::as_str)
        .filter(|value| CLI_KINDS.contains(value))
        .context("request.prepared CLI request.options.cli is invalid")?;
    let messages = request
        .get("messages")
        .and_then(Value::as_array)
        .context("request.prepared CLI request.messages is required")?;
    anyhow::ensure!(
        messages.len() == 1,
        "request.prepared CLI request.messages must contain exactly one message"
    );
    let message = messages[0]
        .as_object()
        .context("request.prepared CLI request message must be an object")?;
    anyhow::ensure!(
        message.get("role").and_then(Value::as_str) == Some("user"),
        "request.prepared CLI request message role must be user"
    );
    let prompt = message
        .get("content")
        .and_then(Value::as_str)
        .context("request.prepared CLI request message content is required")?;
    let model = match request.get("model") {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(value)) if !value.is_empty() => Value::String(value.clone()),
        Some(_) => anyhow::bail!("request.prepared CLI request.model is invalid"),
    };
    Ok(canonical_json_value(&serde_json::json!({
        "cli": cli,
        "model": model,
        "prompt": prompt,
    })))
}

fn cli_request_digest_from_prepared_payload(payload: &Value) -> anyhow::Result<String> {
    let request = payload
        .get("request")
        .context("request.prepared payload.request is required")?;
    let canonical = cli_request_digest_value(request)?;
    Ok(sha256_hex(serde_json::to_vec(&canonical)?))
}

fn validate_sha256_hex(value: &str, name: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        value.len() == 64
            && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            && value == value.to_ascii_lowercase(),
        "{name} must be lowercase SHA-256 hex"
    );
    Ok(())
}

/// Atomically prove and claim one Electron CLI dispatch.
///
/// This intentionally queries only the indexed `(scope_id, execution_id)`
/// rows. It does not read a project-wide audit snapshot, and the claim is
/// appended while the same IMMEDIATE transaction still owns the lifecycle
/// validation lock. A second invoke for the same execution therefore cannot
/// pass the guard between validation and `runner.start`.
pub fn claim_cli_ai_audit_dispatch_for_scope(
    conn: &Connection,
    project_id: Option<&str>,
    execution_id: &str,
    operation_id: &str,
    parent_execution_id: Option<&str>,
    path_id: &str,
    expected_request_sha256: &str,
) -> anyhow::Result<AiAuditAppendResult> {
    claim_ai_audit_dispatch_for_scope(
        conn,
        project_id,
        execution_id,
        operation_id,
        parent_execution_id,
        DispatchAuditClaim {
            path_id,
            label: "CLI",
            allowed_paths: CLI_DISPATCH_PATHS,
            event_id_prefix: "cli-dispatch-claim",
            boundary: "before_cli_runner_start",
            expected_request_sha256,
            read_prepared_digest: cli_request_digest_from_prepared_payload,
        },
    )
}

struct DispatchAuditClaim<'a> {
    path_id: &'a str,
    label: &'static str,
    allowed_paths: &'static [&'static str],
    event_id_prefix: &'static str,
    boundary: &'static str,
    expected_request_sha256: &'a str,
    read_prepared_digest: fn(&Value) -> anyhow::Result<String>,
}

fn memory_embedding_digest_from_prepared_payload(payload: &Value) -> anyhow::Result<String> {
    Ok(payload["request"]["inputSha256"]
        .as_str()
        .context("request.prepared memory embedding request.inputSha256 is required")?
        .to_string())
}

fn claim_ai_audit_dispatch_for_scope(
    conn: &Connection,
    project_id: Option<&str>,
    execution_id: &str,
    operation_id: &str,
    parent_execution_id: Option<&str>,
    claim: DispatchAuditClaim<'_>,
) -> anyhow::Result<AiAuditAppendResult> {
    let path_id = claim.path_id;
    let expected_request_sha256 = claim.expected_request_sha256;
    anyhow::ensure!(
        project_id.is_some_and(|value| !value.trim().is_empty()),
        "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: {} dispatch requires a projectId",
        claim.label
    );
    anyhow::ensure!(
        claim.allowed_paths.contains(&path_id),
        "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: {} dispatch path is not allowed",
        claim.label
    );
    for (name, value) in [
        ("executionId", execution_id),
        ("operationId", operation_id),
        ("pathId", path_id),
    ] {
        anyhow::ensure!(
            !value.trim().is_empty() && value == value.trim(),
            "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: {name} is invalid"
        );
    }
    validate_sha256_hex(expected_request_sha256, "expectedRequestSha256")?;

    let scope_id = ai_audit_scope_id(project_id)?;
    conn.busy_timeout(BUSY_TIMEOUT)?;
    // claim は CLI／Codex の subprocess を起動する直前の commit なので、常に停電にも耐える
    // commit にする。前の batch の `request.dispatched` も同じ WAL の fsync で永続化される。
    let durable_commit = Some(PowerLossDurableCommitGuard::enable(conn)?);
    let result = run_ai_audit_immediate_transaction(conn, || {
        let mut statement = conn.prepare(
            "SELECT sequence, project_id, operation_id, parent_execution_id,
                    path_id, event_type, payload
               FROM ai_audit_events
              WHERE scope_id = ? AND execution_id = ?
              ORDER BY sequence ASC",
        )?;
        let rows = statement.query_map(params![scope_id, execution_id], |row| {
            let payload: String = row.get(6)?;
            let payload: Value = serde_json::from_str(&payload).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    6,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })?;
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                payload,
            ))
        })?;
        let mut lifecycle = Vec::new();
        for row in rows {
            lifecycle.push(row?);
        }
        anyhow::ensure!(
            !lifecycle.is_empty(),
            "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: durable {} lifecycle is missing",
            claim.label
        );

        let mut started = None;
        let mut prepared = None;
        let mut dispatched = None;
        let mut claimed = false;
        for (
            sequence,
            stored_project_id,
            stored_operation_id,
            stored_parent_execution_id,
            stored_path_id,
            event_type,
            payload,
        ) in &lifecycle
        {
            anyhow::ensure!(
                stored_project_id.as_deref() == project_id
                    && stored_operation_id == operation_id
                    && stored_parent_execution_id.as_deref() == parent_execution_id
                    && stored_path_id == path_id,
                "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: durable execution identity mismatch"
            );
            match event_type.as_str() {
                "execution.started" if started.is_none() => started = Some(*sequence),
                "request.prepared" if prepared.is_none() => {
                    prepared = Some((*sequence, payload.clone()))
                }
                "request.dispatched" if dispatched.is_none() => dispatched = Some(*sequence),
                "request.dispatch.claimed" => claimed = true,
                "execution.succeeded"
                | "execution.failed"
                | "execution.cancelled"
                | "execution.skipped"
                | "execution.cache_hit" => anyhow::bail!(
                    "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: execution already has a terminal event"
                ),
                _ => {}
            }
        }
        anyhow::ensure!(
            !claimed,
            "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: execution already has a {} dispatch claim",
            claim.label
        );
        let started = started
            .context("AI_AUDIT_DISPATCH_PRECONDITION_FAILED: execution.started is not durable")?;
        let (prepared_sequence, prepared_payload) = prepared
            .context("AI_AUDIT_DISPATCH_PRECONDITION_FAILED: request.prepared is not durable")?;
        let dispatched = dispatched
            .context("AI_AUDIT_DISPATCH_PRECONDITION_FAILED: request.dispatched is not durable")?;
        anyhow::ensure!(
            started < prepared_sequence && prepared_sequence < dispatched,
            "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: {} audit lifecycle is out of order",
            claim.label
        );
        anyhow::ensure!(
            (claim.read_prepared_digest)(&prepared_payload)? == expected_request_sha256,
            "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: {} request digest does not match request.prepared",
            claim.label
        );

        let claim = AppendAiAuditEvent {
            event_id: format!("{}:{execution_id}", claim.event_id_prefix),
            execution_id: execution_id.to_string(),
            operation_id: operation_id.to_string(),
            parent_execution_id: parent_execution_id.map(str::to_string),
            path_id: path_id.to_string(),
            event_type: "request.dispatch.claimed".to_string(),
            timestamp: recorded_at_now_ms()?,
            payload: serde_json::json!({
                "auditSchemaVersion": AI_AUDIT_SCHEMA_VERSION,
                "captureContractVersion": AI_AUDIT_CAPTURE_CONTRACT_VERSION,
                "captureState": "complete",
                "credentialsExcluded": true,
                "claimOwner": "electron-main",
                "dispatchBoundary": claim.boundary,
                "providerReceiptObserved": false,
                "requestSha256": expected_request_sha256,
            }),
        };
        append_ai_audit_events_in_transaction(conn, project_id, &[claim])
    });
    finish_durable_commit(durable_commit, result)
}

/// Fail-closed proof that a native provider dispatch is correlated to the
/// renderer's already-durable lifecycle precondition. Direct N-API callers
/// cannot create a second, unaudited execution by supplying correlation IDs
/// alone: the exact scope/execution identity and ordered start/prepared/
/// dispatched events must already exist in the pinned workspace database.
pub fn validate_ai_audit_dispatch_precondition(
    conn: &Connection,
    project_id: Option<&str>,
    execution_id: &str,
    operation_id: &str,
    parent_execution_id: Option<&str>,
    path_id: &str,
) -> anyhow::Result<()> {
    const REQUIRED: [&str; 3] = [
        "execution.started",
        "request.prepared",
        "request.dispatched",
    ];
    let scope_id = ai_audit_scope_id(project_id)?;
    let mut statement = conn.prepare(
        "SELECT event_type, operation_id, parent_execution_id, path_id
           FROM ai_audit_events
          WHERE scope_id = ? AND execution_id = ?
            AND event_type IN ('execution.started', 'request.prepared', 'request.dispatched')
          ORDER BY sequence ASC",
    )?;
    let rows = statement.query_map(params![scope_id, execution_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;

    let mut observed = Vec::new();
    for row in rows {
        let (event_type, stored_operation_id, stored_parent_execution_id, stored_path_id) = row?;
        anyhow::ensure!(
            stored_operation_id == operation_id
                && stored_parent_execution_id.as_deref() == parent_execution_id
                && stored_path_id == path_id,
            "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: durable execution identity mismatch"
        );
        observed.push(event_type);
    }
    anyhow::ensure!(
        observed == REQUIRED,
        "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: required durable lifecycle is missing or out of order"
    );
    Ok(())
}

fn event_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AiAuditEvent> {
    let payload: String = row.get(11)?;
    let payload = serde_json::from_str(&payload).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(11, rusqlite::types::Type::Text, Box::new(error))
    })?;
    Ok(AiAuditEvent {
        sequence: row.get(0)?,
        event_id: row.get(1)?,
        scope_id: row.get(2)?,
        project_id: row.get(3)?,
        execution_id: row.get(4)?,
        operation_id: row.get(5)?,
        parent_execution_id: row.get(6)?,
        path_id: row.get(7)?,
        event_type: row.get(8)?,
        timestamp: row.get(9)?,
        recorded_at: row.get(10)?,
        payload,
        payload_sha256: row.get(12)?,
        prev_hash: row.get(13)?,
        hash: row.get(14)?,
    })
}

pub fn read_ai_audit_snapshot_for_scope(
    conn: &Connection,
    project_id: Option<&str>,
    after_sequence: Option<i64>,
    high_water_sequence: Option<i64>,
    limit: Option<i64>,
) -> anyhow::Result<AiAuditSnapshot> {
    let scope_id = ai_audit_scope_id(project_id)?;
    let after_sequence = after_sequence.unwrap_or(0);
    let limit = limit.unwrap_or(AI_AUDIT_DEFAULT_PAGE_SIZE);
    anyhow::ensure!(after_sequence >= 0, "afterSequence must be non-negative");
    anyhow::ensure!(
        (1..=AI_AUDIT_MAX_PAGE_SIZE).contains(&limit),
        "limit must be between 1 and {AI_AUDIT_MAX_PAGE_SIZE}"
    );
    let (tail_sequence, tail_hash) = current_tail(conn, &scope_id)?;
    let high_water_sequence = high_water_sequence.unwrap_or(tail_sequence);
    anyhow::ensure!(
        high_water_sequence >= after_sequence,
        "highWaterSequence must be >= afterSequence"
    );
    anyhow::ensure!(
        high_water_sequence <= tail_sequence,
        "highWaterSequence exceeds current tail"
    );
    let high_water_hash = if high_water_sequence == tail_sequence {
        tail_hash
    } else if high_water_sequence == 0 {
        GENESIS_HASH_HEX.to_string()
    } else {
        conn.query_row(
            "SELECT hash FROM ai_audit_events WHERE scope_id = ? AND sequence = ?",
            params![scope_id, high_water_sequence],
            |row| row.get(0),
        )
        .optional()?
        .context("high-water event is missing")?
    };

    let mut statement = conn.prepare(
        "SELECT sequence, event_id, scope_id, project_id, execution_id, operation_id,
                parent_execution_id, path_id, event_type, timestamp, recorded_at,
                payload, payload_sha256, prev_hash, hash
         FROM ai_audit_events
         WHERE scope_id = ? AND sequence > ? AND sequence <= ?
         ORDER BY sequence ASC
         LIMIT ?",
    )?;
    let events = statement
        .query_map(
            params![scope_id, after_sequence, high_water_sequence, limit],
            event_from_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    let next_after_sequence = events.last().and_then(|event| {
        (events.len() == limit as usize && event.sequence < high_water_sequence)
            .then_some(event.sequence)
    });

    Ok(AiAuditSnapshot {
        scope_id,
        project_id: project_id.map(ToString::to_string),
        after_sequence,
        high_water_sequence,
        high_water_hash,
        next_after_sequence,
        events,
    })
}

pub fn verify_ai_audit_chain_for_scope(
    conn: &Connection,
    project_id: Option<&str>,
    high_water_sequence: Option<i64>,
) -> anyhow::Result<AiAuditVerifyResult> {
    verify_ai_audit_chain_with_plan(conn, project_id, high_water_sequence, None)
}

/// `plan` が None なら行数から決める。試験は plan を固定して、逐次と並列を比べる。
fn verify_ai_audit_chain_with_plan(
    conn: &Connection,
    project_id: Option<&str>,
    high_water_sequence: Option<i64>,
    plan: Option<VerifyPlan>,
) -> anyhow::Result<AiAuditVerifyResult> {
    let scope_id = ai_audit_scope_id(project_id)?;
    let (tail_sequence, tail_hash) = current_tail(conn, &scope_id)?;
    let high_water_sequence = high_water_sequence.unwrap_or(tail_sequence);
    anyhow::ensure!(
        (0..=tail_sequence).contains(&high_water_sequence),
        "highWaterSequence exceeds current tail"
    );
    let high_water_hash = if high_water_sequence == tail_sequence {
        tail_hash
    } else if high_water_sequence == 0 {
        GENESIS_HASH_HEX.to_string()
    } else {
        conn.query_row(
            "SELECT hash FROM ai_audit_events WHERE scope_id = ? AND sequence = ?",
            params![scope_id, high_water_sequence],
            |row| row.get(0),
        )
        .optional()?
        .context("high-water event is missing")?
    };
    verify_stored_chain(
        conn,
        &scope_id,
        high_water_sequence,
        high_water_hash,
        plan.unwrap_or_else(|| VerifyPlan::for_row_count(high_water_sequence)),
    )
}

/// 検証の並列度の計画。結果（ok・verified_through_sequence・broken_at_sequence・reason）は
/// 計画によらず、常に逐次の検証と同じになる。
#[derive(Debug, Clone, Copy)]
struct VerifyPlan {
    /// 行ごとの計算に使う thread の数（1 なら呼び出し側の thread で逐次に行う）。
    workers: usize,
    /// 1 回に読み出して検証する行数の上限。
    batch_rows: usize,
    /// 1 回に読み出して検証する payload の合計 bytes の上限（超えた行で batch を閉じる）。
    batch_bytes: usize,
}

/// 並列にする下限の行数。1 batch（1,024 行、約 15 ms の計算）以下では、読みと計算を重ねる
/// 利益も thread の起動の費用を上回らないので、逐次にする。
const VERIFY_PARALLEL_MIN_ROWS: i64 = 1_024;
const VERIFY_BATCH_ROWS: usize = 1_024;
/// batch の payload の合計の上限。payload の大きさに上限は無い（観測した最大は約 51 KB）ので、
/// 行数だけで切ると 1,024 行で 50 MB を超えうる。通常の payload（約 2 KB）では 1,024 行
/// （約 2 MB）が先に当たり、この上限は大きい payload が続くときだけ効く。memory の最悪は
/// batch 2 つ分（今の batch と先読みの batch）で、各 batch は上限に最後の 1 行を足した大きさ。
const VERIFY_BATCH_BYTES: usize = 4 * 1024 * 1024;
/// 行ごとの payload 以外の列の概算（batch の大きさの勘定に足す）。
const VERIFY_ROW_OVERHEAD_BYTES: usize = 512;
/// 前景の操作と CPU を取り合わないための上限。計測では 4 thread で wall が 1/3.5 になり、
/// 8 thread 以上は得が小さいのに CPU 時間だけ増える。読み出しを行う呼び出し側の thread を
/// 含めると、同時に動くのは最大 5 本。
const VERIFY_MAX_WORKERS: usize = 4;

impl VerifyPlan {
    fn for_row_count(rows: i64) -> Self {
        let workers = if rows > VERIFY_PARALLEL_MIN_ROWS {
            // 論理 CPU の半分まで（最低 1、最大 VERIFY_MAX_WORKERS）。
            std::thread::available_parallelism()
                .map(|n| n.get() / 2)
                .unwrap_or(1)
                .clamp(1, VERIFY_MAX_WORKERS)
        } else {
            1
        };
        Self {
            workers,
            batch_rows: VERIFY_BATCH_ROWS,
            batch_bytes: VERIFY_BATCH_BYTES,
        }
    }
}

/// 保存された行（payload は parse 前の text のまま）。
struct StoredAuditRow {
    sequence: i64,
    event_id: String,
    scope_id: String,
    project_id: Option<String>,
    execution_id: String,
    operation_id: String,
    parent_execution_id: Option<String>,
    path_id: String,
    event_type: String,
    timestamp: i64,
    recorded_at: i64,
    payload: String,
    payload_sha256: String,
    prev_hash: String,
    hash: String,
    /// payload 以外の列を読めなかった時の error（その時、他の列は空の値）。
    /// 逐次の検証と同じく、payload の parse の error が先に返る。
    column_error: Option<rusqlite::Error>,
}

/// 逐次の検証と同じ順（payload を先に読み、他の列はその後）で列を読む。
/// payload の text を読めなければ行ごと Err（parse まで進まない）。他の列を読めなければ、
/// payload を持った行に error を添えて返す。
fn stored_row_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredAuditRow> {
    let payload: String = row.get(11)?;
    let columns = || -> rusqlite::Result<StoredAuditRow> {
        Ok(StoredAuditRow {
            sequence: row.get(0)?,
            event_id: row.get(1)?,
            scope_id: row.get(2)?,
            project_id: row.get(3)?,
            execution_id: row.get(4)?,
            operation_id: row.get(5)?,
            parent_execution_id: row.get(6)?,
            path_id: row.get(7)?,
            event_type: row.get(8)?,
            timestamp: row.get(9)?,
            recorded_at: row.get(10)?,
            payload_sha256: row.get(12)?,
            prev_hash: row.get(13)?,
            hash: row.get(14)?,
            payload: String::new(),
            column_error: None,
        })
    };
    Ok(match columns() {
        Ok(mut stored) => {
            stored.payload = payload;
            stored
        }
        Err(error) => StoredAuditRow {
            sequence: 0,
            event_id: String::new(),
            scope_id: String::new(),
            project_id: None,
            execution_id: String::new(),
            operation_id: String::new(),
            parent_execution_id: None,
            path_id: String::new(),
            event_type: String::new(),
            timestamp: 0,
            recorded_at: 0,
            payload,
            payload_sha256: String::new(),
            prev_hash: String::new(),
            hash: String::new(),
            column_error: Some(error),
        },
    })
}

/// 行ごとの検証の結果。連番と `prev_hash` の連結の判定は、行の順に別に行う。
enum RowCheck {
    Passed,
    /// この行で chain が壊れている（reason は逐次の検証と同じ文面）。
    Broken(String),
    /// payload が JSON として読めない。逐次の検証では行を読む時の error で、
    /// 同じ行の連番・`prev_hash` の判定より先に返る。
    PayloadUnreadable(rusqlite::Error),
    /// payload 以外の列を読めなかった（error は行の `column_error`）。これも行を読む時の error。
    ColumnUnreadable,
    /// hash 本体の直列化に失敗した（逐次の検証では連結の判定の後の error）。
    Failed(anyhow::Error),
}

/// `canonical_stored_payload` の sha256 を、同じ値のまま安く求める。
/// 全 object の key が昇順なら、`canonical_json_value` は Value を変えない（clone も整列も
/// 要らない）ので、そのまま直列化した bytes が正規形の bytes と一致する。
/// 昇順でなければ従来の経路。
fn canonical_stored_payload_sha256(payload: &Value) -> anyhow::Result<String> {
    if payload.is_object() && json_keys_sorted(payload) {
        let bytes = serde_json::to_vec(payload).context("serialize AI audit payload")?;
        return Ok(sha256_hex(bytes));
    }
    Ok(sha256_hex(canonical_stored_payload(payload)?.as_bytes()))
}

fn json_keys_sorted(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().all(json_keys_sorted),
        Value::Object(map) => {
            let mut previous: Option<&str> = None;
            for (key, value) in map {
                if previous.is_some_and(|previous| previous >= key.as_str()) {
                    return false;
                }
                previous = Some(key);
                if !json_keys_sorted(value) {
                    return false;
                }
            }
            true
        }
        _ => true,
    }
}

/// 行 1 つ分の計算（他の行に依存しない。副作用も無い）。判定の順は逐次の検証と同じ。
fn check_stored_row(row: &StoredAuditRow) -> RowCheck {
    let payload = match serde_json::from_str::<Value>(&row.payload) {
        Ok(payload) => payload,
        Err(error) => {
            return RowCheck::PayloadUnreadable(rusqlite::Error::FromSqlConversionFailure(
                11,
                rusqlite::types::Type::Text,
                Box::new(error),
            ))
        }
    };
    if row.column_error.is_some() {
        return RowCheck::ColumnUnreadable;
    }
    if let Err(error) = validate_stored_capture_contract(&payload) {
        return RowCheck::Broken(format!("stored payload contract mismatch: {error}"));
    }
    let payload_sha256 = match canonical_stored_payload_sha256(&payload) {
        Ok(payload_sha256) => payload_sha256,
        Err(error) => return RowCheck::Broken(format!("stored payload is invalid: {error}")),
    };
    if row.payload_sha256 != payload_sha256 {
        return RowCheck::Broken("payloadSha256 mismatch".to_string());
    }
    match compute_hash(HashInput {
        scope_id: &row.scope_id,
        project_id: row.project_id.as_deref(),
        sequence: row.sequence,
        event_id: &row.event_id,
        execution_id: &row.execution_id,
        operation_id: &row.operation_id,
        parent_execution_id: row.parent_execution_id.as_deref(),
        path_id: &row.path_id,
        event_type: &row.event_type,
        timestamp: row.timestamp,
        recorded_at: row.recorded_at,
        payload_sha256: &row.payload_sha256,
        prev_hash: &row.prev_hash,
    }) {
        Ok(hash) if row.hash == hash => RowCheck::Passed,
        Ok(_) => RowCheck::Broken("hash mismatch".to_string()),
        Err(error) => RowCheck::Failed(error),
    }
}

/// 1 batch を読む。`rows.next()` が失敗したら、そこまでの行と error を返す。
/// payload 以外の列を読めない行は（error を添えた行として）batch に入れ、そこで読みを止める。
struct StoredBatch {
    rows: Vec<StoredAuditRow>,
    read_error: Option<rusqlite::Error>,
    exhausted: bool,
}

fn read_stored_batch(
    rows: &mut rusqlite::Rows<'_>,
    batch_rows: usize,
    batch_bytes: usize,
) -> StoredBatch {
    let mut batch = StoredBatch {
        rows: Vec::with_capacity(batch_rows.min(VERIFY_BATCH_ROWS)),
        read_error: None,
        exhausted: false,
    };
    let mut bytes = 0usize;
    while batch.rows.len() < batch_rows && bytes < batch_bytes {
        match rows.next() {
            Ok(Some(row)) => match stored_row_from_row(row) {
                Ok(row) => {
                    bytes += row.payload.len() + VERIFY_ROW_OVERHEAD_BYTES;
                    let unreadable = row.column_error.is_some();
                    batch.rows.push(row);
                    if unreadable {
                        batch.exhausted = true;
                        return batch;
                    }
                }
                Err(error) => {
                    batch.read_error = Some(error);
                    return batch;
                }
            },
            Ok(None) => {
                batch.exhausted = true;
                return batch;
            }
            Err(error) => {
                batch.read_error = Some(error);
                return batch;
            }
        }
    }
    batch
}

fn check_chunk(chunk: &[StoredAuditRow]) -> Vec<RowCheck> {
    chunk.iter().map(check_stored_row).collect()
}

/// thread を作れなかった chunk は、呼び出し側の thread で逐次に計算する
/// （OS が thread を作れないことで、`with_conn` の Mutex を握ったまま panic しない）。
enum PendingChunk<'scope, 'env> {
    Spawned(std::thread::ScopedJoinHandle<'scope, Vec<RowCheck>>),
    Inline(&'env [StoredAuditRow]),
}

fn spawn_chunk<'scope, 'env>(
    scope: &'scope std::thread::Scope<'scope, 'env>,
    chunk: &'env [StoredAuditRow],
) -> PendingChunk<'scope, 'env> {
    #[cfg(test)]
    if verify_spawn_test_hook::should_fail() {
        return PendingChunk::Inline(chunk);
    }
    match std::thread::Builder::new()
        .name("grimodex-audit-verify".to_string())
        .spawn_scoped(scope, move || check_chunk(chunk))
    {
        Ok(handle) => PendingChunk::Spawned(handle),
        Err(_) => PendingChunk::Inline(chunk),
    }
}

fn spawn_chunks<'scope, 'env>(
    scope: &'scope std::thread::Scope<'scope, 'env>,
    rows: &'env [StoredAuditRow],
    workers: usize,
) -> Vec<PendingChunk<'scope, 'env>> {
    let chunk_len = rows.len().div_ceil(workers.max(1)).max(1);
    rows.chunks(chunk_len)
        .map(|chunk| spawn_chunk(scope, chunk))
        .collect()
}

fn join_chunks(pending: Vec<PendingChunk<'_, '_>>) -> Vec<RowCheck> {
    pending
        .into_iter()
        .flat_map(|chunk| match chunk {
            PendingChunk::Spawned(handle) => match handle.join() {
                Ok(checks) => checks,
                Err(panic) => std::panic::resume_unwind(panic),
            },
            PendingChunk::Inline(chunk) => check_chunk(chunk),
        })
        .collect()
}

#[cfg(test)]
mod verify_spawn_test_hook {
    use std::cell::Cell;

    thread_local! {
        /// 試験：次の n 回の thread の作成を失敗させる（usize::MAX なら全部）。
        static FAIL_SPAWNS: Cell<usize> = const { Cell::new(0) };
    }

    pub(super) fn fail_next(count: usize) {
        FAIL_SPAWNS.with(|cell| cell.set(count));
    }

    pub(super) fn should_fail() -> bool {
        FAIL_SPAWNS.with(|cell| {
            let remaining = cell.get();
            if remaining == 0 {
                return false;
            }
            if remaining != usize::MAX {
                cell.set(remaining - 1);
            }
            true
        })
    }
}

fn check_stored_rows(rows: &[StoredAuditRow], workers: usize) -> Vec<RowCheck> {
    if workers <= 1 || rows.len() < workers * 2 {
        return check_chunk(rows);
    }
    std::thread::scope(|scope| join_chunks(spawn_chunks(scope, rows, workers)))
}

/// 連番と `prev_hash` の連結を、行の順に判定する。
struct ChainCursor {
    expected_sequence: i64,
    prev_hash: String,
    high_water_sequence: i64,
    high_water_hash: String,
}

impl ChainCursor {
    fn broken(&self, reason: String) -> AiAuditVerifyResult {
        AiAuditVerifyResult {
            ok: false,
            verified_through_sequence: self.expected_sequence - 1,
            broken_at_sequence: Some(self.expected_sequence),
            reason: Some(reason),
            tail_hash: self.high_water_hash.clone(),
        }
    }

    /// 終了するなら Some（壊れた位置の報告か error）。続けるなら None。
    fn consume(
        &mut self,
        rows: Vec<StoredAuditRow>,
        checks: Vec<RowCheck>,
    ) -> Option<anyhow::Result<AiAuditVerifyResult>> {
        for (mut row, check) in rows.into_iter().zip(checks) {
            // 行を読む時の error は、この行の連番・`prev_hash` の判定より先に返る。
            let check = match check {
                RowCheck::PayloadUnreadable(error) => return Some(Err(error.into())),
                RowCheck::ColumnUnreadable => {
                    let error = row.column_error.take().expect("column error");
                    return Some(Err(error.into()));
                }
                other => other,
            };
            if row.sequence != self.expected_sequence {
                return Some(Ok(self.broken(format!(
                    "sequence gap: expected {}, found {}",
                    self.expected_sequence, row.sequence
                ))));
            }
            if row.prev_hash != self.prev_hash {
                return Some(Ok(self.broken("prevHash mismatch".to_string())));
            }
            match check {
                RowCheck::Broken(reason) => return Some(Ok(self.broken(reason))),
                RowCheck::Failed(error) => return Some(Err(error)),
                RowCheck::Passed | RowCheck::PayloadUnreadable(_) | RowCheck::ColumnUnreadable => {}
            }
            self.prev_hash = row.hash;
            self.expected_sequence += 1;
        }
        None
    }

    fn finish(self) -> AiAuditVerifyResult {
        if self.expected_sequence - 1 != self.high_water_sequence {
            return AiAuditVerifyResult {
                ok: false,
                verified_through_sequence: self.expected_sequence - 1,
                broken_at_sequence: Some(self.expected_sequence),
                reason: Some("sequence gap before pinned high-water mark".to_string()),
                tail_hash: self.high_water_hash,
            };
        }
        AiAuditVerifyResult {
            ok: true,
            verified_through_sequence: self.high_water_sequence,
            broken_at_sequence: None,
            reason: None,
            tail_hash: self.high_water_hash,
        }
    }
}

/// 行を batch ごとに読み、行ごとの計算を `plan.workers` thread で並列に行う。
/// 次の batch の読み出し（呼び出し側の thread。`Connection` はここから出ない）は、
/// 今の batch の計算と重ねる。最初に壊れた行（行の順で）を報告するので、並列でも結果は
/// 逐次の検証と同じで、壊れた行より後の batch は読まない（先読みの 1 batch を除く）。
fn verify_stored_chain(
    conn: &Connection,
    scope_id: &str,
    high_water_sequence: i64,
    high_water_hash: String,
    plan: VerifyPlan,
) -> anyhow::Result<AiAuditVerifyResult> {
    let mut cursor = ChainCursor {
        expected_sequence: 1,
        prev_hash: GENESIS_HASH_HEX.to_string(),
        high_water_sequence,
        high_water_hash,
    };
    let mut statement = conn.prepare(
        "SELECT sequence, event_id, scope_id, project_id, execution_id, operation_id,
                parent_execution_id, path_id, event_type, timestamp, recorded_at,
                payload, payload_sha256, prev_hash, hash
         FROM ai_audit_events
         WHERE scope_id = ? AND sequence <= ?
         ORDER BY sequence ASC",
    )?;
    let mut rows = statement.query(params![scope_id, high_water_sequence])?;
    let batch_rows = plan.batch_rows.max(1);
    let batch_bytes = plan.batch_bytes.max(1);
    let mut current = read_stored_batch(&mut rows, batch_rows, batch_bytes);
    loop {
        let StoredBatch {
            rows: batch,
            read_error,
            exhausted,
        } = current;
        let overlap = plan.workers > 1 && read_error.is_none() && !exhausted;
        let (checks, next) = if overlap && batch.len() >= plan.workers * 2 {
            std::thread::scope(|scope| {
                let pending = spawn_chunks(scope, &batch, plan.workers);
                let next = read_stored_batch(&mut rows, batch_rows, batch_bytes);
                (join_chunks(pending), Some(next))
            })
        } else {
            (check_stored_rows(&batch, plan.workers), None)
        };
        if let Some(result) = cursor.consume(batch, checks) {
            return result;
        }
        if let Some(error) = read_error {
            return Err(error.into());
        }
        if exhausted {
            return Ok(cursor.finish());
        }
        current = next.unwrap_or_else(|| read_stored_batch(&mut rows, batch_rows, batch_bytes));
    }
}

impl Database {
    pub fn append_ai_audit_events(
        &self,
        project_id: &str,
        events: &[AppendAiAuditEvent],
    ) -> anyhow::Result<AiAuditAppendResult> {
        self.append_ai_audit_events_for_scope(Some(project_id), events)
    }

    pub fn append_ai_audit_events_for_scope(
        &self,
        project_id: Option<&str>,
        events: &[AppendAiAuditEvent],
    ) -> anyhow::Result<AiAuditAppendResult> {
        self.with_conn(|conn| append_ai_audit_events_for_scope(conn, project_id, events))
    }

    /// DR-CHATIR-S1-11（chat IR の S1-A0）。`append_ai_audit_events_for_scope` と同じ
    /// 検証・行・順序で、接続を **foreground waiter を名乗らずに期限まで** 取り、
    /// SQLite の busy の待ちも min(残り期限, 1 s) に切る（DR-CHATIR-S1-12）。`Ok(None)` は、期限までに接続を取れず
    /// 何も書かなかったこと。取れた後の書き込み（BEGIN IMMEDIATE の後の 1 回の短い
    /// transaction）は途中で止められないので、完了は期限を少し超えうる。その場合も
    /// 結果は `Some`（commit 済みの事実は消せない）。呼び手が期限を過ぎたかを見る。
    pub fn try_append_ai_audit_events_for_scope_until(
        &self,
        project_id: Option<&str>,
        events: &[AppendAiAuditEvent],
        deadline: std::time::Instant,
    ) -> anyhow::Result<Option<AiAuditAppendResult>> {
        self.try_with_conn_until(deadline, |conn| {
            let busy_wait = bounded_append_busy_wait(
                deadline.saturating_duration_since(std::time::Instant::now()),
            );
            self.with_busy_timeout_on(conn, busy_wait, |conn| {
                append_ai_audit_events_with_durability_and_busy(
                    conn,
                    project_id,
                    events,
                    AiAuditCommitDurability::ConnectionDefault,
                    busy_wait,
                )
            })
        })
    }

    /// 外部送信の経路の append（[`append_external_ai_audit_events_for_scope`]）。
    pub fn append_external_ai_audit_events(
        &self,
        project_id: &str,
        events: &[AppendAiAuditEvent],
    ) -> anyhow::Result<AiAuditAppendResult> {
        self.append_external_ai_audit_events_for_scope(Some(project_id), events)
    }

    /// 外部送信の経路の append（[`append_external_ai_audit_events_for_scope`]）。
    pub fn append_external_ai_audit_events_for_scope(
        &self,
        project_id: Option<&str>,
        events: &[AppendAiAuditEvent],
    ) -> anyhow::Result<AiAuditAppendResult> {
        let result = self
            .with_conn(|conn| append_external_ai_audit_events_for_scope(conn, project_id, events));
        self.quarantine_on_durability_restore_failure(result)
    }

    /// durable commit の後に接続の safety level を戻せなかったら、その接続を既存の
    /// quarantine の仕組みで以後使わせない（FULL のまま他の writer に渡さない）。
    fn quarantine_on_durability_restore_failure<T>(
        &self,
        result: anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        if let Err(error) = &result {
            if error
                .downcast_ref::<AiAuditDurabilityRestoreError>()
                .is_some()
            {
                self.quarantine_connection(format!("{error:#}"));
            }
        }
        result
    }

    pub fn claim_cli_ai_audit_dispatch(
        &self,
        project_id: Option<&str>,
        execution_id: &str,
        operation_id: &str,
        parent_execution_id: Option<&str>,
        path_id: &str,
        expected_request_sha256: &str,
    ) -> anyhow::Result<AiAuditAppendResult> {
        let result = self.with_conn(|conn| {
            claim_cli_ai_audit_dispatch_for_scope(
                conn,
                project_id,
                execution_id,
                operation_id,
                parent_execution_id,
                path_id,
                expected_request_sha256,
            )
        });
        self.quarantine_on_durability_restore_failure(result)
    }

    pub fn claim_memory_embedding_ai_audit_dispatch(
        &self,
        project_id: &str,
        execution_id: &str,
        operation_id: &str,
        parent_execution_id: Option<&str>,
        language: &str,
        texts: &[String],
    ) -> anyhow::Result<AiAuditAppendResult> {
        let expected_request_sha256 = sha256_hex(serde_json::to_vec(&(language, texts))?);
        let result = self.with_conn(|conn| {
            claim_ai_audit_dispatch_for_scope(
                conn,
                Some(project_id),
                execution_id,
                operation_id,
                parent_execution_id,
                DispatchAuditClaim {
                    path_id: "memory_embedding",
                    label: "memory embedding",
                    allowed_paths: &["memory_embedding"],
                    event_id_prefix: "memory-embedding-dispatch-claim",
                    boundary: "before_local_memory_embedding",
                    expected_request_sha256: &expected_request_sha256,
                    read_prepared_digest: memory_embedding_digest_from_prepared_payload,
                },
            )
        });
        self.quarantine_on_durability_restore_failure(result)
    }

    pub fn validate_ai_audit_dispatch_precondition(
        &self,
        project_id: Option<&str>,
        execution_id: &str,
        operation_id: &str,
        parent_execution_id: Option<&str>,
        path_id: &str,
    ) -> anyhow::Result<()> {
        self.with_conn(|conn| {
            validate_ai_audit_dispatch_precondition(
                conn,
                project_id,
                execution_id,
                operation_id,
                parent_execution_id,
                path_id,
            )
        })
    }

    pub fn read_ai_audit_snapshot(
        &self,
        project_id: &str,
        after_sequence: Option<i64>,
        high_water_sequence: Option<i64>,
        limit: Option<i64>,
    ) -> anyhow::Result<AiAuditSnapshot> {
        self.read_ai_audit_snapshot_for_scope(
            Some(project_id),
            after_sequence,
            high_water_sequence,
            limit,
        )
    }

    pub fn read_ai_audit_snapshot_for_scope(
        &self,
        project_id: Option<&str>,
        after_sequence: Option<i64>,
        high_water_sequence: Option<i64>,
        limit: Option<i64>,
    ) -> anyhow::Result<AiAuditSnapshot> {
        self.with_conn(|conn| {
            read_ai_audit_snapshot_for_scope(
                conn,
                project_id,
                after_sequence,
                high_water_sequence,
                limit,
            )
        })
    }

    pub fn verify_ai_audit_chain(
        &self,
        project_id: &str,
        high_water_sequence: Option<i64>,
    ) -> anyhow::Result<AiAuditVerifyResult> {
        self.verify_ai_audit_chain_for_scope(Some(project_id), high_water_sequence)
    }

    pub fn verify_ai_audit_chain_for_scope(
        &self,
        project_id: Option<&str>,
        high_water_sequence: Option<i64>,
    ) -> anyhow::Result<AiAuditVerifyResult> {
        self.with_conn(|conn| {
            verify_ai_audit_chain_for_scope(conn, project_id, high_water_sequence)
        })
    }
}

mod mastra_background;

#[cfg(test)]
mod durability_tests;

#[cfg(test)]
mod verify_tests;
