//! Typed persistence for Mastra memory. Its tables stay closed to generic
//! SQL; all access in this module is scoped and validated here.

pub mod author;

use std::collections::{BTreeSet, HashMap};
use std::fmt;

use anyhow::Result;
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::chat_typed_writes::{self, DeleteMessagesByIdsRequest, DeleteSessionRequest};
use crate::mastra_tool_result::digest_value;
use crate::Database;

const NIR1_LOCAL_PREFIX: &str = "nir1-local-";
const MAX_ID_CHARS: usize = 256;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MemoryRefusal {
    InvalidRequest,
    ScopeMismatch,
    GenerationPending,
    NotFound,
    Unsupported,
}

impl MemoryRefusal {
    fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "invalid-request",
            Self::ScopeMismatch => "scope-mismatch",
            Self::GenerationPending => "generation-pending",
            Self::NotFound => "not-found",
            Self::Unsupported => "unsupported-operation",
        }
    }
}

impl fmt::Display for MemoryRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "CHAT_WRITE_REFUSED:{}", self.code())
    }
}

impl std::error::Error for MemoryRefusal {}

fn refuse<T>(reason: MemoryRefusal) -> Result<T> {
    Err(anyhow::Error::new(reason))
}

fn require_id(value: &str) -> Result<()> {
    if value.is_empty() || value.chars().count() > MAX_ID_CHARS {
        return refuse(MemoryRefusal::InvalidRequest);
    }
    Ok(())
}

fn require_public_session(value: &str) -> Result<()> {
    require_id(value)?;
    if value.starts_with(NIR1_LOCAL_PREFIX) {
        return refuse(MemoryRefusal::ScopeMismatch);
    }
    Ok(())
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn normalized_time(value: &str) -> Result<String> {
    DateTime::parse_from_rfc3339(value)
        .map(|date| date.to_utc().to_rfc3339_opts(SecondsFormat::Millis, true))
        .map_err(|_| anyhow::Error::new(MemoryRefusal::InvalidRequest))
}

fn parsed_time(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .map(|date| date.timestamp_millis())
        .ok()
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S")
                .ok()
                .map(|date| date.and_utc().timestamp_millis())
        })
}

fn with_immediate_transaction<T>(
    db: &Database,
    operation: impl FnOnce(&Connection) -> Result<T>,
) -> Result<T> {
    db.with_conn(|conn| {
        conn.execute_batch("BEGIN IMMEDIATE")?;
        match operation(conn) {
            Ok(value) => match conn.execute_batch("COMMIT") {
                Ok(()) => Ok(value),
                Err(error) => {
                    let _ = conn.execute_batch("ROLLBACK");
                    Err(error.into())
                }
            },
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    })
}

fn json_object(value: &Value) -> Result<String> {
    if !value.is_object() {
        return refuse(MemoryRefusal::InvalidRequest);
    }
    Ok(serde_json::to_string(value)?)
}

fn deserialize_optional_patch<'de, D, T>(
    deserializer: D,
) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

fn resource_project(conn: &Connection, resource_id: &str) -> Result<String> {
    require_id(resource_id)?;
    conn.query_row(
        "SELECT project_id FROM mastra_resources WHERE id = ?1",
        params![resource_id],
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(|| anyhow::Error::new(MemoryRefusal::ScopeMismatch))
}

fn session_project(conn: &Connection, session_id: &str) -> Result<Option<String>> {
    require_public_session(session_id)?;
    Ok(conn
        .query_row(
            "SELECT project_id FROM chat_sessions WHERE id = ?1 AND id NOT LIKE 'nir1-local-%'",
            params![session_id],
            |row| row.get(0),
        )
        .optional()?)
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SortDirection {
    Asc,
    Desc,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThreadSortField {
    CreatedAt,
    UpdatedAt,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MessageSortField {
    CreatedAt,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortOrder<F> {
    pub field: Option<F>,
    pub direction: Option<SortDirection>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(untagged)]
pub enum PageLimit {
    Count(usize),
    Unlimited(bool),
}

impl PageLimit {
    fn resolve(self, default: usize) -> Result<Option<usize>> {
        match self {
            Self::Count(value) => Ok(Some(value)),
            Self::Unlimited(false) => Ok(None),
            Self::Unlimited(true) => refuse(MemoryRefusal::InvalidRequest),
        }
        .or_else(|error| {
            if matches!(
                error.downcast_ref::<MemoryRefusal>(),
                Some(MemoryRefusal::NotFound)
            ) {
                Ok(Some(default))
            } else {
                Err(error)
            }
        })
    }
}

fn page_window(page: usize, limit: Option<usize>) -> Result<(usize, usize)> {
    let limit = limit.unwrap_or(usize::MAX);
    let offset = page
        .checked_mul(limit)
        .ok_or_else(|| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
    Ok((offset, limit))
}

fn pagination(page: usize, limit: Option<usize>, total: usize) -> Value {
    let end = limit.map_or(total, |limit| page.saturating_add(1).saturating_mul(limit));
    json!({
        "total": total,
        "page": page,
        "perPage": limit.map_or(Value::Bool(false), |value| json!(value)),
        "hasMore": end < total,
    })
}

fn db_bool(value: bool) -> i64 {
    i64::from(value)
}

fn sql_usize(row: &Row<'_>, index: usize) -> rusqlite::Result<usize> {
    usize::try_from(row.get::<_, i64>(index)?).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Integer,
            Box::new(error),
        )
    })
}

const MAX_VECTOR_ROWS: usize = 100_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryVectorInput {
    pub id: String,
    pub vector: Vec<f32>,
    pub metadata: Option<Value>,
    pub message_id: String,
    pub project_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryVectorResult {
    pub id: String,
    pub score: f32,
    pub metadata: Value,
    pub message_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum MemoryVectorDeleteManyRequest {
    Ids(Vec<String>),
    MessageIds { message_ids: Vec<String> },
}

fn valid_vector(values: &[f32]) -> Result<()> {
    if values.is_empty() || values.len() > 65_536 || values.iter().any(|v| !v.is_finite()) {
        return refuse(MemoryRefusal::InvalidRequest);
    }
    Ok(())
}

fn vector_blob(values: &[f32]) -> Vec<u8> {
    values
        .iter()
        .flat_map(|value| value.to_le_bytes())
        .collect()
}

fn vector_values(bytes: &[u8]) -> Result<Vec<f32>> {
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return refuse(MemoryRefusal::InvalidRequest);
    }
    let (chunks, _) = bytes.as_chunks::<4>();
    let values = chunks
        .iter()
        .map(|chunk| f32::from_le_bytes(*chunk))
        .collect::<Vec<_>>();
    valid_vector(&values)?;
    Ok(values)
}

pub fn vector_create_index(db: &Database, index_name: &str, dimension: usize) -> Result<()> {
    require_id(index_name)?;
    if dimension == 0 || dimension > 65_536 {
        return refuse(MemoryRefusal::InvalidRequest);
    }
    let sql_dimension = i64::try_from(dimension)
        .map_err(|_| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
    with_immediate_transaction(db, |conn| {
        conn.execute("INSERT INTO mastra_memory_vector_indexes(index_name, dimension) VALUES (?1, ?2) ON CONFLICT(index_name) DO NOTHING", params![index_name, sql_dimension])?;
        let existing: usize = conn.query_row(
            "SELECT dimension FROM mastra_memory_vector_indexes WHERE index_name = ?1",
            [index_name],
            |row| sql_usize(row, 0),
        )?;
        if existing != dimension {
            return refuse(MemoryRefusal::InvalidRequest);
        }
        Ok(())
    })
}

pub fn vector_upsert(
    db: &Database,
    index_name: &str,
    vectors: &[MemoryVectorInput],
) -> Result<Vec<String>> {
    require_id(index_name)?;
    with_immediate_transaction(db, |conn| {
        let dimension: usize = conn
            .query_row(
                "SELECT dimension FROM mastra_memory_vector_indexes WHERE index_name = ?1",
                [index_name],
                |row| sql_usize(row, 0),
            )
            .optional()?
            .ok_or_else(|| anyhow::Error::new(MemoryRefusal::NotFound))?;
        for item in vectors {
            require_id(&item.id)?;
            require_id(&item.message_id)?;
            valid_vector(&item.vector)?;
            if item.vector.len() != dimension {
                return refuse(MemoryRefusal::InvalidRequest);
            }
            let message_project: Option<String> = conn
                .query_row(
                    "SELECT s.project_id FROM chat_messages m JOIN chat_sessions s ON s.id=m.session_id WHERE m.id=?1 AND s.id NOT LIKE 'nir1-local-%'",
                    [&item.message_id],
                    |row| row.get(0),
                )
                .optional()?;
            if message_project.as_deref() != Some(item.project_id.as_str()) {
                return refuse(MemoryRefusal::ScopeMismatch);
            }
            let local_message: bool = conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM chat_messages m JOIN chat_sessions s ON s.id = m.session_id WHERE m.id = ?1 AND s.id LIKE 'nir1-local-%')",
                [&item.message_id],
                |row| row.get(0),
            )?;
            if local_message {
                return refuse(MemoryRefusal::ScopeMismatch);
            }
            let metadata_json = match &item.metadata {
                Some(metadata) => json_object(metadata)?,
                None => "{}".into(),
            };
            conn.execute("INSERT INTO mastra_memory_vectors(index_name,id,vector,metadata_json,message_id) VALUES (?1,?2,?3,?4,?5) ON CONFLICT(index_name,id) DO UPDATE SET vector=excluded.vector, metadata_json=excluded.metadata_json, message_id=excluded.message_id WHERE vector IS NOT excluded.vector OR metadata_json IS NOT excluded.metadata_json OR message_id IS NOT excluded.message_id", params![index_name, item.id, vector_blob(&item.vector), metadata_json, item.message_id])?;
        }
        Ok(vectors.iter().map(|item| item.id.clone()).collect())
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRecallQueryScope {
    pub project_id: String,
    pub resource_id: String,
    pub current_thread_id: String,
    pub min_score: f64,
}

pub fn vector_query(
    db: &Database,
    index_name: &str,
    query: &[f32],
    top_k: usize,
    scope: Option<&MemoryRecallQueryScope>,
) -> Result<Vec<MemoryVectorResult>> {
    require_id(index_name)?;
    valid_vector(query)?;
    if top_k == 0 || top_k > MAX_VECTOR_ROWS {
        return refuse(MemoryRefusal::InvalidRequest);
    }
    db.with_read_transaction(|conn| {
        if let Some(scope) = scope {
            require_id(&scope.project_id)?;
            if !(0.0..=1.0).contains(&scope.min_score) {
                return refuse(MemoryRefusal::InvalidRequest);
            }
            if !index_name.starts_with(&format!("{}:", scope.project_id))
                || resource_project(conn, &scope.resource_id)? != scope.project_id
                || session_project(conn, &scope.current_thread_id)?.as_deref()
                    != Some(scope.project_id.as_str())
            {
                return refuse(MemoryRefusal::ScopeMismatch);
            }
        }
        let dimension = conn
            .query_row(
                "SELECT dimension FROM mastra_memory_vector_indexes WHERE index_name = ?1",
                [index_name],
                |row| sql_usize(row, 0),
            )
            .optional()?
            .ok_or_else(|| anyhow::Error::new(MemoryRefusal::NotFound))?;
        if query.len() != dimension {
            return refuse(MemoryRefusal::InvalidRequest);
        }

        // Build the SDK candidate identity from the message's actual owner. A scoped
        // query returns only these identifiers, even if an old chunk has stale metadata.
        let mut statement = conn.prepare(&format!(
            "SELECT v.id, v.vector, v.message_id,
                    CASE WHEN ?3 IS NULL THEN v.metadata_json
                    ELSE json_object('message_id', m.id, 'thread_id', s.id, 'resource_id', ?5) END
             FROM mastra_memory_vectors v
             JOIN chat_messages m ON m.id = v.message_id
             JOIN chat_sessions s ON s.id = m.session_id
             WHERE v.index_name = ?1 AND s.id NOT LIKE 'nir1-local-%'
               AND (?3 IS NULL OR (s.project_id = ?3 AND s.id <> ?4)) AND {VISIBLE_MESSAGE}
             LIMIT ?2",
        ))?;
        let mut rows = statement.query(params![
            index_name,
            MAX_VECTOR_ROWS as i64 + 1,
            scope.map(|s| &s.project_id),
            scope.map(|s| &s.current_thread_id),
            scope.map(|s| &s.resource_id),
        ])?;
        let mut results = Vec::new();
        let query_norm = query
            .iter()
            .map(|n| f64::from(*n).powi(2))
            .sum::<f64>()
            .sqrt();
        let mut scanned = 0;
        while let Some(row) = rows.next()? {
            if scanned == MAX_VECTOR_ROWS {
                return refuse(MemoryRefusal::InvalidRequest);
            }
            scanned += 1;
            let vector = vector_values(&row.get::<_, Vec<u8>>(1)?)?;
            if vector.len() != dimension {
                return refuse(MemoryRefusal::InvalidRequest);
            }
            let dot: f64 = query
                .iter()
                .zip(&vector)
                .map(|(a, b)| f64::from(*a) * f64::from(*b))
                .sum();
            let vector_norm = vector
                .iter()
                .map(|n| f64::from(*n).powi(2))
                .sum::<f64>()
                .sqrt();
            let score = if query_norm == 0.0 || vector_norm == 0.0 {
                0.0
            } else {
                (dot / (query_norm * vector_norm)) as f32
            };
            if scope.is_some_and(|scope| f64::from(score) < scope.min_score) {
                continue;
            }
            results.push(MemoryVectorResult {
                id: row.get(0)?,
                score,
                message_id: row.get(2)?,
                metadata: serde_json::from_str(&row.get::<_, String>(3)?)?,
            });
        }
        results.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
        results.truncate(top_k);
        Ok(results)
    })
}

pub fn vector_list_indexes(db: &Database) -> Result<Vec<String>> {
    db.with_conn(|conn| {
        let mut s = conn
            .prepare("SELECT index_name FROM mastra_memory_vector_indexes ORDER BY index_name")?;
        let indexes = s
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(indexes)
    })
}

pub fn vector_describe_index(db: &Database, index_name: &str) -> Result<Value> {
    require_id(index_name)?;
    db.with_conn(|conn| {
        let dimension: usize = conn
            .query_row(
                "SELECT dimension FROM mastra_memory_vector_indexes WHERE index_name=?1",
                [index_name],
                |r| sql_usize(r, 0),
            )
            .optional()?
            .ok_or_else(|| anyhow::Error::new(MemoryRefusal::NotFound))?;
        let count: usize = conn.query_row(
            "SELECT count(*) FROM mastra_memory_vectors WHERE index_name=?1",
            [index_name],
            |r| sql_usize(r, 0),
        )?;
        Ok(json!({"indexName":index_name,"dimension":dimension,"count":count}))
    })
}

pub fn vector_delete_index(db: &Database, index_name: &str) -> Result<()> {
    require_id(index_name)?;
    with_immediate_transaction(db, |conn| {
        conn.execute(
            "DELETE FROM mastra_memory_vectors WHERE index_name=?1",
            [index_name],
        )?;
        conn.execute(
            "DELETE FROM mastra_memory_vector_indexes WHERE index_name=?1",
            [index_name],
        )?;
        Ok(())
    })
}

pub fn vector_update(
    db: &Database,
    index_name: &str,
    id: &str,
    vector: Option<&[f32]>,
    metadata: Option<&Value>,
) -> Result<()> {
    require_id(index_name)?;
    require_id(id)?;
    with_immediate_transaction(db, |conn| {
        let dimension: usize = conn
            .query_row(
                "SELECT dimension FROM mastra_memory_vector_indexes WHERE index_name=?1",
                [index_name],
                |r| sql_usize(r, 0),
            )
            .optional()?
            .ok_or_else(|| anyhow::Error::new(MemoryRefusal::NotFound))?;
        if let Some(v) = vector {
            valid_vector(v)?;
            if v.len() != dimension {
                return refuse(MemoryRefusal::InvalidRequest);
            }
        }
        let metadata_json = metadata.map(json_object).transpose()?;
        let changed=conn.execute("UPDATE mastra_memory_vectors SET vector=COALESCE(?3,vector), metadata_json=COALESCE(?4,metadata_json) WHERE index_name=?1 AND id=?2",params![index_name,id,vector.map(vector_blob),metadata_json])?;
        if changed == 0 {
            return refuse(MemoryRefusal::NotFound);
        }
        Ok(())
    })
}

pub fn vector_delete(db: &Database, index_name: &str, id: &str) -> Result<()> {
    require_id(index_name)?;
    require_id(id)?;
    db.with_conn(|conn| {
        conn.execute(
            "DELETE FROM mastra_memory_vectors WHERE index_name=?1 AND id=?2",
            params![index_name, id],
        )?;
        Ok(())
    })
}

pub fn vector_delete_many(db: &Database, index_name: &str, ids: &[String]) -> Result<()> {
    require_id(index_name)?;
    if ids.iter().any(|id| require_id(id).is_err()) {
        return refuse(MemoryRefusal::InvalidRequest);
    }
    with_immediate_transaction(db, |conn| {
        for id in ids {
            conn.execute(
                "DELETE FROM mastra_memory_vectors WHERE index_name=?1 AND id=?2",
                params![index_name, id],
            )?;
        }
        Ok(())
    })
}

pub fn vector_delete_many_request(
    db: &Database,
    index_name: &str,
    request: MemoryVectorDeleteManyRequest,
) -> Result<()> {
    match request {
        MemoryVectorDeleteManyRequest::Ids(ids) => vector_delete_many(db, index_name, &ids),
        MemoryVectorDeleteManyRequest::MessageIds { message_ids } => {
            require_id(index_name)?;
            if message_ids.iter().any(|id| require_id(id).is_err()) {
                return refuse(MemoryRefusal::InvalidRequest);
            }
            with_immediate_transaction(db, |conn| {
                for message_id in message_ids {
                    conn.execute(
                        "DELETE FROM mastra_memory_vectors WHERE index_name=?1 AND message_id=?2",
                        params![index_name, message_id],
                    )?;
                }
                Ok(())
            })
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ThreadReadCommand {
    Get {
        thread_id: String,
        resource_id: Option<String>,
    },
    List {
        resource_id: String,
        page: Option<usize>,
        per_page: Option<PageLimit>,
        order_by: Option<SortOrder<ThreadSortField>>,
        metadata: Option<Map<String, Value>>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum ThreadWriteCommand {
    Save {
        thread: ThreadInput,
    },
    Update {
        id: String,
        title: Option<String>,
        metadata: Option<Value>,
        #[serde(rename = "expectedObservationId")]
        expected_observation_id: Option<String>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadInput {
    pub id: String,
    pub resource_id: String,
    pub title: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub metadata: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadDeleteRequest {
    pub thread_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum MessageReadCommand {
    List {
        thread_id: IdList,
        resource_id: Option<String>,
        #[serde(default)]
        include: Vec<IncludedMessage>,
        page: Option<usize>,
        per_page: Option<PageLimit>,
        order_by: Option<SortOrder<MessageSortField>>,
        date_range: Option<DateRange>,
        metadata: Option<Map<String, Value>>,
    },
    TurnHistory {
        project_id: String,
        thread_id: String,
        resource_id: String,
        page: usize,
        per_page: usize,
    },
    ById {
        message_ids: Vec<String>,
    },
    ByResource {
        resource_id: String,
        page: Option<usize>,
        per_page: Option<PageLimit>,
        order_by: Option<SortOrder<MessageSortField>>,
        date_range: Option<DateRange>,
        metadata: Option<Map<String, Value>>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IncludedMessage {
    id: String,
    thread_id: Option<String>,
    #[serde(default)]
    with_previous_messages: usize,
    #[serde(default)]
    with_next_messages: usize,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum IdList {
    One(String),
    Many(Vec<String>),
}

impl IdList {
    fn into_vec(self) -> Vec<String> {
        match self {
            Self::One(value) => vec![value],
            Self::Many(values) => values,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DateRange {
    pub start: Option<String>,
    pub end: Option<String>,
    pub start_exclusive: Option<bool>,
    pub end_exclusive: Option<bool>,
}

fn save_key<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum MessageWriteCommand {
    Save {
        messages: Vec<MemoryMessageInput>,
        #[serde(default, rename = "runId", deserialize_with = "save_key")]
        run_id: Option<String>,
        #[serde(default, rename = "turnId", deserialize_with = "save_key")]
        turn_id: Option<String>,
    },
    Update {
        messages: Vec<MemoryMessagePatch>,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMessageInput {
    pub id: String,
    pub thread_id: String,
    pub role: String,
    pub created_at: String,
    pub content: Value,
    #[serde(default)]
    pub is_injected: bool,
    #[serde(default)]
    pub previously_stored: bool,
    #[serde(default)]
    pub observation_cycles: HashMap<String, String>,
    pub expected_seed_digest: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMessagePatch {
    pub id: String,
    pub content: Option<Value>,
    #[serde(default)]
    pub observation_cycles: HashMap<String, String>,
    pub expected_seed_digest: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageDeleteRequest {
    pub message_ids: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryMessage {
    pub id: String,
    pub thread_id: String,
    pub resource_id: Option<String>,
    pub role: String,
    pub created_at: String,
    pub content: Value,
}

fn scalar_equal(left: &Value, right: &Value) -> bool {
    left == right
}

fn thread_row(conn: &Connection, thread_id: &str) -> Result<Option<Value>> {
    require_public_session(thread_id)?;
    let row = conn
        .query_row(
            "SELECT s.id, s.project_id, s.title, s.title_manual, s.created_at, s.updated_at,
                    r.id, tm.metadata_json
               FROM chat_sessions s
               LEFT JOIN mastra_resources r ON r.project_id = s.project_id
               LEFT JOIN mastra_thread_metadata tm ON tm.session_id = s.id
              WHERE s.id = ?1 AND s.id NOT LIKE 'nir1-local-%'",
            params![thread_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)? != 0,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                ))
            },
        )
        .optional()?;
    Ok(row.map(
        |(id, project_id, title, title_manual, created_at, updated_at, resource_id, raw_meta)| {
            let mut metadata = raw_meta
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .unwrap_or_else(|| json!({}));
            if title_manual {
                if let Some(object) = metadata.as_object_mut() {
                    object.insert("titlePinned".into(), Value::Bool(true));
                }
            }
            json!({
                "id": id,
                "projectId": project_id,
                "resourceId": resource_id,
                "title": title,
                "createdAt": created_at,
                "updatedAt": updated_at,
                "metadata": metadata,
            })
        },
    ))
}

pub fn thread_read(db: &Database, request: ThreadReadCommand) -> Result<Value> {
    db.with_read_transaction(|conn| match request {
        ThreadReadCommand::Get {
            thread_id,
            resource_id,
        } => {
            let Some(mut thread) = thread_row(conn, &thread_id)? else {
                return Ok(Value::Null);
            };
            if let Some(expected) = resource_id {
                require_id(&expected)?;
                if thread["resourceId"] != expected {
                    return Ok(Value::Null);
                }
            }
            // StorageThreadType does not expose the project's database id.
            if let Some(object) = thread.as_object_mut() {
                object.remove("projectId");
            }
            Ok(thread)
        }
        ThreadReadCommand::List {
            resource_id,
            page,
            per_page,
            order_by,
            metadata,
        } => {
            let project_id = resource_project(conn, &resource_id)?;
            let mut statement = conn.prepare(
                "SELECT s.id FROM chat_sessions s
                  WHERE s.project_id = ?1 AND s.id NOT LIKE 'nir1-local-%'
                  ORDER BY s.created_at ASC, s.id ASC",
            )?;
            let ids = statement
                .query_map(params![project_id], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut threads = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(thread) = thread_row(conn, &id)? {
                    let matches = metadata.as_ref().is_none_or(|filter| {
                        filter.iter().all(|(key, expected)| {
                            thread["metadata"]
                                .get(key)
                                .is_some_and(|value| scalar_equal(value, expected))
                        })
                    });
                    if matches {
                        threads.push(thread);
                    }
                }
            }
            let order = order_by.unwrap_or(SortOrder {
                field: Some(ThreadSortField::CreatedAt),
                direction: Some(SortDirection::Asc),
            });
            let field = match order.field.unwrap_or(ThreadSortField::CreatedAt) {
                ThreadSortField::CreatedAt => "createdAt",
                ThreadSortField::UpdatedAt => "updatedAt",
            };
            let direction = order.direction.unwrap_or(SortDirection::Asc);
            threads.sort_by(|left, right| {
                let time_order = parsed_time(left[field].as_str().unwrap_or_default())
                    .cmp(&parsed_time(right[field].as_str().unwrap_or_default()));
                let id_order = left["id"].as_str().cmp(&right["id"].as_str());
                match direction {
                    SortDirection::Asc => time_order.then(id_order),
                    SortDirection::Desc => time_order.reverse().then(id_order.reverse()),
                }
            });
            let total = threads.len();
            let page = page.unwrap_or(0);
            let limit = per_page.unwrap_or(PageLimit::Count(100)).resolve(100)?;
            let (offset, count) = page_window(page, limit)?;
            let threads = threads
                .into_iter()
                .skip(offset)
                .take(count)
                .collect::<Vec<_>>();
            let mut output = pagination(page, limit, total);
            output["threads"] = json!(threads);
            Ok(output)
        }
    })
}

fn save_thread_row(conn: &Connection, thread: ThreadInput) -> Result<Value> {
    require_public_session(&thread.id)?;
    let project_id = resource_project(conn, &thread.resource_id)?;
    let created_at = normalized_time(thread.created_at.as_deref().unwrap_or(&now_iso()))?;
    let updated_at = normalized_time(thread.updated_at.as_deref().unwrap_or(&created_at))?;
    let title_manual = thread
        .metadata
        .as_ref()
        .and_then(|value| value.get("titlePinned"))
        .and_then(Value::as_bool);
    let title = thread.title.unwrap_or_default();
    let metadata = thread
        .metadata
        .map(|value| json_object(&value))
        .transpose()?;
    if let Some(existing_project) = conn
        .query_row(
            "SELECT project_id FROM chat_sessions WHERE id = ?1 AND id NOT LIKE 'nir1-local-%'",
            params![thread.id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        if existing_project != project_id {
            return refuse(MemoryRefusal::ScopeMismatch);
        }
    }
    conn.execute(
        "INSERT INTO chat_sessions (id, project_id, title, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             updated_at = excluded.updated_at,
             title_manual = COALESCE(?6, chat_sessions.title_manual)
         WHERE chat_sessions.project_id = excluded.project_id
           AND (chat_sessions.title IS NOT excluded.title
             OR chat_sessions.updated_at IS NOT excluded.updated_at
             OR (?6 IS NOT NULL AND chat_sessions.title_manual IS NOT ?6))",
        params![
            thread.id,
            project_id,
            title,
            created_at,
            updated_at,
            title_manual.map(db_bool)
        ],
    )
    .map_err(|error| match error {
        rusqlite::Error::SqliteFailure(failure, _)
            if failure.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            anyhow::Error::new(MemoryRefusal::ScopeMismatch)
        }
        other => other.into(),
    })?;
    if let Some(metadata) = metadata {
        conn.execute(
            "INSERT INTO mastra_thread_metadata (session_id, metadata_json) VALUES (?1, ?2)
             ON CONFLICT(session_id) DO UPDATE SET metadata_json = excluded.metadata_json
             WHERE mastra_thread_metadata.metadata_json IS NOT excluded.metadata_json",
            params![thread.id, metadata],
        )?;
    }
    thread_row(conn, &thread.id)?.ok_or_else(|| anyhow::Error::new(MemoryRefusal::ScopeMismatch))
}

fn update_thread_row(
    conn: &Connection,
    id: String,
    title: Option<String>,
    metadata: Option<Value>,
    expected_observation_id: Option<String>,
) -> Result<Value> {
    require_public_session(&id)?;
    let Some(existing) = thread_row(conn, &id)? else {
        return refuse(MemoryRefusal::NotFound);
    };
    if let Some(record_id) = expected_observation_id {
        if !observation_generation_exists(conn, &id, &record_id)? {
            return Ok(existing);
        }
    }
    if let Some(title) = title {
        conn.execute(
            "UPDATE chat_sessions SET title = ?1, updated_at = ?2
              WHERE id = ?3 AND id NOT LIKE 'nir1-local-%' AND title IS NOT ?1",
            params![title, now_iso(), id],
        )?;
    }
    if let Some(metadata) = metadata {
        let encoded = json_object(&metadata)?;
        conn.execute(
            "INSERT INTO mastra_thread_metadata (session_id, metadata_json) VALUES (?1, ?2)
             ON CONFLICT(session_id) DO UPDATE SET metadata_json = excluded.metadata_json
             WHERE mastra_thread_metadata.metadata_json IS NOT excluded.metadata_json",
            params![id, encoded],
        )?;
        if let Some(pinned) = metadata.get("titlePinned").and_then(Value::as_bool) {
            conn.execute(
                "UPDATE chat_sessions SET title_manual = ?1, updated_at = ?2
                  WHERE id = ?3 AND id NOT LIKE 'nir1-local-%'
                    AND title_manual IS NOT ?1",
                params![db_bool(pinned), now_iso(), id],
            )?;
        }
    }
    Ok(thread_row(conn, &id)?.unwrap_or(existing))
}

pub fn thread_write(db: &Database, request: ThreadWriteCommand) -> Result<Value> {
    with_immediate_transaction(db, |conn| match request {
        ThreadWriteCommand::Save { thread } => save_thread_row(conn, thread),
        ThreadWriteCommand::Update {
            id,
            title,
            metadata,
            expected_observation_id,
        } => update_thread_row(conn, id, title, metadata, expected_observation_id),
    })
}

pub fn thread_delete(db: &Database, request: ThreadDeleteRequest) -> Result<Value> {
    require_public_session(&request.thread_id)?;
    let project_id = db.with_conn(|conn| session_project(conn, &request.thread_id))?;
    let Some(project_id) = project_id else {
        return Ok(json!({ "deleted": 0 }));
    };
    let deleted = chat_typed_writes::delete_session(
        db,
        DeleteSessionRequest {
            project_id,
            session_id: request.thread_id,
        },
    )?;
    Ok(serde_json::to_value(deleted)?)
}

fn text_content(content: &Value) -> String {
    content
        .get("content")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| {
            content
                .get("parts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
}

fn stored_tool_results(content: &Value) -> BTreeSet<(&str, &str)> {
    let parts = content["parts"].as_array().into_iter().flatten();
    let legacy = content["toolInvocations"].as_array().into_iter().flatten();
    let mut results = BTreeSet::new();
    let invocations = parts
        .clone()
        .filter_map(|part| part.get("toolInvocation"))
        .chain(legacy);
    let direct = parts.filter(|part| {
        matches!(
            part["type"].as_str(),
            Some("tool-result" | "tool-invocation")
        ) || part.get("toolInvocation").is_some()
    });
    for (call, invocation) in invocations
        .map(|v| (v, true))
        .chain(direct.map(|v| (v, false)))
    {
        let Some(id) = call["toolCallId"].as_str() else {
            continue;
        };
        for key in ["result", "output", "errorText"] {
            if key == "errorText" && (!invocation || call["state"] != "output-error") {
                continue;
            }
            if let Some(value) = call[key].as_str() {
                results.insert((id, value));
            }
        }
    }
    results
}

fn is_tool_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

#[derive(Clone, Copy, PartialEq)]
enum ResultScope {
    Content,
    Part,
    Invocation,
    Other,
}

fn redact_tool_result(
    value: &mut Value,
    scope: ResultScope,
    inherited_tool: bool,
    stored: &BTreeSet<(&str, &str)>,
) {
    use ResultScope::*;
    match value {
        Value::Array(items) => {
            for item in items {
                let next = if item.is_array() { Other } else { scope };
                redact_tool_result(item, next, inherited_tool, stored);
            }
        }
        Value::Object(object) => {
            if let Some(provider) = object
                .get_mut("providerMetadata")
                .and_then(Value::as_object_mut)
            {
                if let Some(mastra) = provider.get_mut("mastra").and_then(Value::as_object_mut) {
                    mastra.remove("modelOutput");
                }
            }
            let type_is_tool_result = matches!(
                object.get("type").and_then(Value::as_str),
                Some("tool-result" | "tool-invocation")
            );
            let in_tool =
                inherited_tool || type_is_tool_result || object.contains_key("toolInvocation");
            let redact_results = in_tool || scope == Invocation;
            let output_error = scope == Invocation
                && object.get("state").and_then(Value::as_str) == Some("output-error");
            let id = object
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            for (key, child) in object.iter_mut() {
                let is_result = redact_results && matches!(key.as_str(), "result" | "output");
                if (is_result && !child.is_null())
                    || (output_error && key == "errorText" && child.is_string())
                {
                    // Nested argument keys are redacted, but are not stored call results.
                    let known = matches!(scope, Part | Invocation)
                        && id.as_deref().zip(child.as_str()).is_some_and(|(id, text)| {
                            is_tool_digest(text) && stored.contains(&(id, text))
                        });
                    if !known {
                        *child = Value::String(digest_value(child));
                    }
                } else {
                    let next = match (scope, key.as_str()) {
                        (Content, "toolInvocations") if child.is_array() => Invocation,
                        (Content, "parts") if child.is_array() => Part,
                        (Part, "toolInvocation") if child.is_object() => Invocation,
                        _ => Other,
                    };
                    redact_tool_result(child, next, in_tool, stored);
                }
            }
        }
        _ => {}
    }
}

fn sanitized_content(mut content: Value, previous: &Value) -> Result<Value> {
    let Some(object) = content.as_object_mut() else {
        return refuse(MemoryRefusal::InvalidRequest);
    };
    object.remove("experimental_attachments");
    if let Some(parts) = object.get_mut("parts").and_then(Value::as_array_mut) {
        parts.retain(|part| {
            !matches!(
                part.get("type").and_then(Value::as_str),
                Some("image" | "file")
            )
        });
    }
    redact_tool_result(
        &mut content,
        ResultScope::Content,
        false,
        &stored_tool_results(previous),
    );
    Ok(content)
}

fn captured_message(conn: &Connection, message_id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM nir1_generation_message_versions WHERE message_id = ?1)
              OR EXISTS(SELECT 1 FROM nir1_chat_input_captures WHERE message_id = ?1)",
        params![message_id],
        |row| row.get(0),
    )?)
}

// ページを切り出す前に、出典の解除を待つ行を除く。
const VISIBLE_MESSAGE: &str = "NOT EXISTS (
    SELECT 1 FROM agent_runs r, json_each(CASE WHEN json_valid(r.checkpoint) THEN r.checkpoint END, '$.writtenMessageIds') ids
    WHERE r.chat_session_id=m.session_id AND r.status='discarded' AND r.route='mastra'
      AND r.mastra_memory_turn=1 AND r.checkpoint IS NOT NULL AND ids.value=m.id)";

fn message_value(conn: &Connection, message_id: &str) -> Result<Option<Value>> {
    stored_message(conn, message_id, None)
}

/// 行の部品の本文。部品の行が無い時は None、行はあるが読めない時は Some(None)。
fn stored_parts_text(conn: &Connection, message_id: &str) -> Result<Option<Option<String>>> {
    let raw: Option<Option<String>> = conn
        .query_row(
            "SELECT parts_json FROM mastra_message_parts WHERE message_id = ?1",
            params![message_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(raw.map(|raw| {
        raw.and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .map(|content| text_content(&content))
    }))
}

/// 行の部品が、行の本文と一致して保存されているか。
fn stored_parts_match(conn: &Connection, message_id: &str, body: &str) -> Result<bool> {
    Ok(stored_parts_text(conn, message_id)?.flatten().as_deref() == Some(body))
}

/// 作者が自分で止めた返答か。停止の表示は `stopped` だけで、中断（承認の期限切れ）と
/// 再開の印（resuming）は作者の停止として数えない。
fn is_author_stop(metadata: &serde_json::Map<String, Value>) -> bool {
    metadata.get("stopped") == Some(&json!(true))
        && metadata.get("stop_reason").and_then(Value::as_str) != Some("approval_timeout")
        && metadata.get("resuming") != Some(&json!(true))
}

fn author_stopped(conn: &Connection, message_id: &str) -> Result<bool> {
    let raw: Option<Option<String>> = conn
        .query_row(
            "SELECT metadata FROM chat_messages WHERE id = ?1",
            params![message_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(raw
        .flatten()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| match value {
            Value::Object(map) => Some(is_author_stop(&map)),
            _ => None,
        })
        .unwrap_or(false))
}

/// 同じ ID の保存・更新では、空でない assistant 行だけに finalized を足す。
/// 中断の印は本文が伸びるか完了が明示されるまで残し、作者の停止は常に守る。
fn merge_row_metadata(
    conn: &Connection,
    message_id: &str,
    body: &str,
    incoming: Option<&Value>,
    explicit_completion: bool,
) -> Result<Option<String>> {
    let (role, previous_body, raw): (String, String, Option<String>) = conn.query_row(
        "SELECT role, content, metadata FROM chat_messages WHERE id = ?1",
        params![message_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let mut merged = raw
        .as_deref()
        .and_then(|text| serde_json::from_str::<serde_json::Map<String, Value>>(text).ok())
        .unwrap_or_default();
    let was_author_stop = is_author_stop(&merged);
    let extra = incoming
        .map(|value| value.as_object().ok_or(MemoryRefusal::InvalidRequest))
        .transpose()?;
    let finalize = !was_author_stop && role == "assistant" && !body.is_empty();
    // finalized は途中の本文にも付くため、完了の通知には使わない。
    let grew = body.len() > previous_body.len() && body.contains(&previous_body);
    let clear_marks = finalize && (grew || explicit_completion);
    if clear_marks {
        if merged.get("stop_reason").and_then(Value::as_str) == Some("approval_timeout") {
            merged.remove("stop_reason");
        }
        merged.remove("stopped");
        merged.remove("resuming");
    }
    if let Some(extra) = extra {
        for (key, value) in extra {
            let keep = match key.as_str() {
                "finalized" => true,
                "stopped" | "resuming" => {
                    was_author_stop || clear_marks || merged.get(key) == Some(&Value::Bool(true))
                }
                "stop_reason" => {
                    was_author_stop
                        || merged.contains_key(key)
                        || (clear_marks && value == "approval_timeout")
                }
                _ => false,
            };
            if !keep {
                merged.insert(key.clone(), value.clone());
            }
        }
    }
    if finalize {
        merged.insert("finalized".into(), json!(true));
    }
    if merged.is_empty() {
        return Ok(raw);
    }
    Ok(Some(serde_json::to_string(&merged)?))
}

fn stored_message(
    conn: &Connection,
    message_id: &str,
    incoming: Option<&Value>,
) -> Result<Option<Value>> {
    let row = conn
        .query_row(
            &format!(
                "SELECT m.id, m.session_id, m.role, m.content, m.created_at, mp.parts_json,
                    m.metadata, r.id
               FROM chat_messages m
               JOIN chat_sessions s ON s.id = m.session_id
               LEFT JOIN mastra_message_parts mp ON mp.message_id = m.id
               LEFT JOIN mastra_resources r ON r.project_id = s.project_id
              WHERE m.id = ?1 AND s.id NOT LIKE 'nir1-local-%' AND {VISIBLE_MESSAGE}"
            ),
            params![message_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                ))
            },
        )
        .optional()?;
    Ok(row.and_then(|(id, thread_id, role, body, created_at, parts, metadata, resource_id)| {
        let parts = parts
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .filter(|content| text_content(content) == body);
        // 画面の本文と対応する部品がない行は、記憶から本文を差し替えない。
        if parts.is_none() && incoming.is_some_and(|content| text_content(content) != body) {
            return None;
        }
        let content = parts.unwrap_or_else(|| {
            let mut content = json!({ "format": 2, "parts": [{"type":"text", "text": body}], "content": body });
            if let Some(raw) = metadata.and_then(|value| serde_json::from_str::<Value>(&value).ok()) {
                content["metadata"] = raw;
            }
            content
        });
        Some(json!({
            "id": id,
            "threadId": thread_id,
            "resourceId": resource_id,
            "role": role,
            "createdAt": created_at,
            "content": content,
        }))
    }))
}

fn observation_generation_exists(
    conn: &Connection,
    thread_id: &str,
    record_id: &str,
) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM mastra_observational_memory om
            JOIN mastra_resources r ON r.id=om.resource_id
            JOIN chat_sessions s ON s.id=?1 AND s.project_id=r.project_id
            WHERE om.id=?2 AND ((om.scope='thread' AND om.thread_id=s.id)
                OR (om.scope='resource' AND om.project_id=s.project_id)))",
        params![thread_id, record_id],
        |row| row.get(0),
    )?)
}

fn marker_generation<'a>(part: &'a Value, cycles: &'a HashMap<String, String>) -> Option<&'a str> {
    if !is_observation_marker(part) {
        return None;
    }
    part.pointer("/data/recordId").and_then(Value::as_str).or_else(|| {
        if part["type"] != "data-om-thread-update" {
            return None;
        }
        part.pointer("/data/cycleId").and_then(Value::as_str)
            .and_then(|id| cycles.get(id).map(String::as_str))
    })
}

fn remove_expired_observation_markers(
    conn: &Connection,
    thread_id: &str,
    content: &mut Value,
    cycles: &HashMap<String, String>,
) -> Result<bool> {
    let Some(parts) = content.get_mut("parts").and_then(Value::as_array_mut) else {
        return Ok(false);
    };
    let mut generations = HashMap::new();
    for id in parts
        .iter()
        .filter_map(|part| marker_generation(part, cycles))
    {
        if !generations.contains_key(id) {
            generations.insert(
                id.to_owned(),
                observation_generation_exists(conn, thread_id, id)?,
            );
        }
    }
    if generations.values().all(|live| *live) {
        return Ok(false);
    }
    parts.retain(|part| {
        marker_generation(part, cycles).and_then(|id| generations.get(id)) != Some(&false)
    });
    Ok(true)
}

enum ObservationMessageWrite {
    Write(Option<String>),
    Keep(Option<Value>),
}

fn is_observation_marker(part: &Value) -> bool {
    matches!(
        part["type"].as_str(),
        Some(
            "data-om-observation-start"
                | "data-om-observation-end"
                | "data-om-observation-failed"
                | "data-om-buffering-start"
                | "data-om-buffering-end"
                | "data-om-buffering-failed"
                | "data-om-activation"
                | "data-om-status"
                | "data-om-thread-update"
        )
    )
}

// A seed identifies the SDK's reply body. Author metadata has its own typed
// writer and is carried forward from the authoritative chat row when appending.
fn ordinary_reply_body(content: &Value) -> Value {
    let mut body = content.clone();
    if let Some(object) = body.as_object_mut() {
        object.remove("metadata");
        if let Some(parts) = object.get_mut("parts").and_then(Value::as_array_mut) {
            parts.retain(|part| !is_observation_marker(part));
        }
    }
    body
}

struct ObservationMessageHints<'a> {
    cycles: &'a HashMap<String, String>,
    previously_stored: bool,
    expected_seed_digest: Option<&'a str>,
}

fn prepare_observation_message(
    conn: &Connection,
    id: &str,
    thread_id: &str,
    role: &str,
    content: &mut Value,
    hints: ObservationMessageHints<'_>,
) -> Result<ObservationMessageWrite> {
    let ObservationMessageHints {
        cycles,
        previously_stored,
        expected_seed_digest,
    } = hints;
    let parts = content["parts"].as_array();
    let has_marker = parts.is_some_and(|parts| parts.iter().any(is_observation_marker));
    if !has_marker && expected_seed_digest.is_none() {
        return Ok(ObservationMessageWrite::Write(None));
    }
    let start = parts.is_some_and(|parts| {
        parts.iter().any(|part| {
            part["type"] == "data-om-observation-start"
                && part
                    .pointer("/data/recordId")
                    .and_then(Value::as_str)
                    .is_some()
        })
    });
    let expired = remove_expired_observation_markers(conn, thread_id, content, cycles)?;
    if !expired && !start && expected_seed_digest.is_none() {
        return Ok(ObservationMessageWrite::Write(None));
    }
    let existing = message_value(conn, id)?;
    let ordinary = ordinary_reply_body(content);
    let previous = existing
        .as_ref()
        .map(|row| ordinary_reply_body(&row["content"]));
    let matches_seed = expected_seed_digest
        .zip(previous.as_ref())
        .is_some_and(|(expected, body)| digest_value(body) == expected);
    let parts = ordinary["parts"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let empty = parts.is_empty() && text_content(&ordinary).is_empty();
    // Step zero creates an empty assistant reply. The real model response is later
    // appended to that same ID, even if the observation between those writes expired.
    if expired && (previous.is_some() || previously_stored || empty) {
        let extends_seed = matches_seed
            && previous
                .as_ref()
                .and_then(|body| body["parts"].as_array())
                .is_some_and(|old| parts.len() > old.len() && parts.starts_with(old));
        if !extends_seed {
            return Ok(ObservationMessageWrite::Keep(existing));
        }
        // The typed metadata writer updates chat_messages without rewriting the SDK
        // parts. A delayed SDK snapshot cannot overwrite newer author metadata.
        let metadata: Option<String> = conn.query_row(
            "SELECT metadata FROM chat_messages WHERE id=?1",
            [id],
            |row| row.get(0),
        )?;
        match metadata {
            Some(metadata) => content["metadata"] = serde_json::from_str(&metadata)?,
            None => {
                content
                    .as_object_mut()
                    .expect("sanitized message object")
                    .remove("metadata");
            }
        }
    }
    let new_seed = !expired
        && expected_seed_digest.is_none()
        && role == "assistant"
        && start
        && empty
        && previous.as_ref().is_none_or(|body| body == &ordinary);
    let digest = (new_seed || matches_seed).then(|| digest_value(&ordinary));
    Ok(ObservationMessageWrite::Write(digest))
}

fn with_seed_digest(mut message: Option<Value>, digest: Option<String>) -> Option<Value> {
    if let (Some(row), Some(digest)) = (message.as_mut(), digest) {
        row["observationSeedDigest"] = Value::String(digest);
    }
    message
}

fn write_message(
    conn: &Connection,
    message: MemoryMessageInput,
    run: Option<(&str, &str)>,
    owner: Option<&str>,
    refused: &mut usize,
) -> Result<Option<Value>> {
    write_message_with_completion(conn, message, run, owner, refused, false)
}

fn write_message_with_completion(
    conn: &Connection,
    message: MemoryMessageInput,
    run: Option<(&str, &str)>,
    owner: Option<&str>,
    refused: &mut usize,
    explicit_completion: bool,
) -> Result<Option<Value>> {
    require_id(&message.id)?;
    require_public_session(&message.thread_id)?;
    if !matches!(message.role.as_str(), "user" | "assistant" | "system")
        || (message.role == "user" && message.is_injected)
    {
        return Ok(None);
    }
    let created_at = normalized_time(&message.created_at)?;
    let project_id = session_project(conn, &message.thread_id)?
        .ok_or_else(|| anyhow::Error::new(MemoryRefusal::ScopeMismatch))?;
    let existing = conn
        .query_row(
            "SELECT session_id, role FROM chat_messages WHERE id = ?1",
            params![message.id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let captured = captured_message(conn, &message.id)?;
    if captured && existing.is_none() {
        *refused += 1;
        return Ok(None);
    }
    let mut author_body: Option<String> = None;
    let previous = if let Some((session_id, role)) = &existing {
        if session_id != &message.thread_id || role != &message.role {
            return refuse(MemoryRefusal::ScopeMismatch);
        }
        let Some(current) = stored_message(conn, &message.id, None)? else {
            return Ok(None);
        };
        if !captured {
            let row_body = text_content(&current["content"]);
            let incoming_body = text_content(&message.content);
            if incoming_body != row_body && !stored_parts_match(conn, &message.id, &row_body)? {
                // 部品が画面の本文と合わず、本文も違う。完了の文を採るのは、途中で止めた
                // 返答の続きの時だけ（assistant、空でない本文、部品がまだ無い行、作者が
                // 作者の停止の印（stopped）が無い行）。それ以外で作者が本文を直していた行は、
                // 本文を画面のまま残し、部品と metadata だけを書く。
                // 空の本文と user の行は従来どおり飛ばす。
                let continues = message.role == "assistant"
                    && !row_body.is_empty()
                    && stored_parts_text(conn, &message.id)?.is_none()
                    && !author_stopped(conn, &message.id)?
                    && incoming_body.starts_with(&row_body);
                if !continues {
                    if row_body.is_empty() || message.role != "assistant" {
                        return Ok(None);
                    }
                    author_body = Some(row_body);
                }
            }
        }
        Some(current)
    } else {
        None
    };
    let mut content = sanitized_content(
        message.content,
        previous
            .as_ref()
            .map_or(&Value::Null, |row| &row["content"]),
    )?;
    let seed_digest = match prepare_observation_message(
        conn,
        &message.id,
        &message.thread_id,
        &message.role,
        &mut content,
        ObservationMessageHints {
            cycles: &message.observation_cycles,
            previously_stored: message.previously_stored,
            expected_seed_digest: message.expected_seed_digest.as_deref(),
        },
    )? {
        ObservationMessageWrite::Write(digest) => digest,
        ObservationMessageWrite::Keep(current) => return Ok(current),
    };
    let content_json = serde_json::to_string(&content)?;
    let body = author_body.unwrap_or_else(|| text_content(&content));
    let metadata = if existing.is_some() && !captured {
        merge_row_metadata(
            conn,
            &message.id,
            &body,
            content.get("metadata"),
            explicit_completion,
        )?
    } else {
        content.get("metadata").map(json_object).transpose()?
    };
    let conflicts_with_step: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM mastra_message_parts
            WHERE sdk_message_id=?1 AND run_id IS NOT NULL
              AND (chat_session_id<>?2 OR ?3<>'assistant'))",
        params![message.id, message.thread_id, message.role],
        |r| r.get(0),
    )?;
    if conflicts_with_step {
        return refuse(MemoryRefusal::ScopeMismatch);
    }
    if !captured {
        // A user row cannot supersede a live NIR-1 human capture.
        if message.role == "user"
            && conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM nir1_chat_input_captures
                               WHERE chat_session_id = ?1 AND state = 'current')",
                params![message.thread_id],
                |row| row.get::<_, bool>(0),
            )?
        {
            return Ok(None);
        }
        if existing.is_none() {
            let allowed = match run {
                Some((run_id, turn_id)) => crate::agent_runs::allows_new_message(
                    conn,
                    run_id,
                    turn_id,
                    owner,
                    &project_id,
                    &message.thread_id,
                )?,
                None => false,
            };
            if message.previously_stored || !allowed {
                *refused += 1;
                return Ok(None);
            }
        }
        let written = conn.execute(
            "INSERT INTO chat_messages (id, session_id, role, content, metadata, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
                 content = excluded.content,
                 metadata = excluded.metadata
             WHERE chat_messages.content IS NOT excluded.content
                OR chat_messages.metadata IS NOT excluded.metadata",
            params![
                message.id,
                message.thread_id,
                message.role,
                body,
                metadata,
                created_at
            ],
        )?;
        if existing.is_none() && written == 1 {
            crate::agent_runs::record_written_message(
                conn,
                &project_id,
                &message.thread_id,
                &message.id,
                &message.role,
                run.map(|(id, _)| id),
            )?;
        }
    }
    conn.execute(
        "INSERT INTO mastra_message_parts (message_id, parts_json) VALUES (?1, ?2)
         ON CONFLICT(message_id) DO UPDATE SET parts_json = excluded.parts_json
         WHERE mastra_message_parts.parts_json IS NOT excluded.parts_json",
        params![message.id, content_json],
    )?;
    // Ensure the session project still matches the resource read by this operation.
    if session_project(conn, &message.thread_id)?.as_deref() != Some(project_id.as_str()) {
        return refuse(MemoryRefusal::ScopeMismatch);
    }
    Ok(with_seed_digest(
        message_value(conn, &message.id)?,
        seed_digest,
    ))
}

fn patch_message(conn: &Connection, message: MemoryMessagePatch) -> Result<Option<Value>> {
    patch_message_with_completion(conn, message, false)
}

fn patch_message_with_completion(
    conn: &Connection,
    message: MemoryMessagePatch,
    explicit_completion: bool,
) -> Result<Option<Value>> {
    require_id(&message.id)?;
    let Some(content) = message.content else {
        return message_value(conn, &message.id);
    };
    let captured = captured_message(conn, &message.id)?;
    let Some(existing) = stored_message(conn, &message.id, (!captured).then_some(&content))? else {
        return Ok(None);
    };
    let mut content = sanitized_content(content, &existing["content"])?;
    let thread_id = existing["threadId"]
        .as_str()
        .ok_or(MemoryRefusal::ScopeMismatch)?;
    let seed_digest = match prepare_observation_message(
        conn,
        &message.id,
        thread_id,
        existing["role"].as_str().unwrap_or_default(),
        &mut content,
        ObservationMessageHints {
            cycles: &message.observation_cycles,
            previously_stored: true,
            expected_seed_digest: message.expected_seed_digest.as_deref(),
        },
    )? {
        ObservationMessageWrite::Write(digest) => digest,
        ObservationMessageWrite::Keep(current) => return Ok(current),
    };
    let encoded = serde_json::to_string(&content)?;
    if captured {
        conn.execute(
            "INSERT INTO mastra_message_parts (message_id, parts_json) VALUES (?1, ?2)
             ON CONFLICT(message_id) DO UPDATE SET parts_json = excluded.parts_json
             WHERE mastra_message_parts.parts_json IS NOT excluded.parts_json",
            params![message.id, encoded],
        )?;
    } else {
        let body = text_content(&content);
        let metadata = merge_row_metadata(
            conn,
            &message.id,
            &body,
            content.get("metadata"),
            explicit_completion,
        )?;
        conn.execute(
            "UPDATE chat_messages SET content = ?1, metadata = ?2
              WHERE id = ?3 AND session_id NOT LIKE 'nir1-local-%'
                AND (content IS NOT ?1 OR metadata IS NOT ?2)",
            params![body, metadata, message.id],
        )?;
        conn.execute(
            "INSERT INTO mastra_message_parts (message_id, parts_json) VALUES (?1, ?2)
             ON CONFLICT(message_id) DO UPDATE SET parts_json = excluded.parts_json
             WHERE mastra_message_parts.parts_json IS NOT excluded.parts_json",
            params![message.id, encoded],
        )?;
    }
    Ok(with_seed_digest(
        message_value(conn, &message.id)?.or(Some(existing)),
        seed_digest,
    ))
}

fn date_matches(value: &str, filter: Option<&DateRange>) -> Result<bool> {
    let Some(filter) = filter else {
        return Ok(true);
    };
    let created =
        parsed_time(value).ok_or_else(|| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
    if let Some(start) = filter.start.as_deref() {
        let start =
            parsed_time(start).ok_or_else(|| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
        if if filter.start_exclusive.unwrap_or(false) {
            created <= start
        } else {
            created < start
        } {
            return Ok(false);
        }
    }
    if let Some(end) = filter.end.as_deref() {
        let end =
            parsed_time(end).ok_or_else(|| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
        if if filter.end_exclusive.unwrap_or(false) {
            created >= end
        } else {
            created > end
        } {
            return Ok(false);
        }
    }
    Ok(true)
}

struct MessagePosition {
    id: String,
    thread_id: String,
    timestamp: Option<i64>,
    matches_filter: bool,
}

// Select positions without materializing message bodies in Rust.
fn message_positions(
    conn: &Connection,
    session_ids: &[String],
    date_range: Option<&DateRange>,
    metadata_filter: Option<&Map<String, Value>>,
) -> Result<Vec<MessagePosition>> {
    if session_ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = (1..=session_ids.len())
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(",");
    // message_value reads metadata from parts when present, otherwise from the chat row.
    let (join, metadata) = if metadata_filter.is_some() {
        (
            "LEFT JOIN mastra_message_parts mp ON mp.message_id = m.id",
            "CASE WHEN json_valid(mp.parts_json) THEN mp.parts_json -> '$.metadata' ELSE m.metadata END",
        )
    } else {
        ("", "NULL")
    };
    let query = format!(
        "SELECT m.id, m.session_id, m.created_at, {metadata}
           FROM chat_messages m JOIN chat_sessions s ON s.id = m.session_id {join}
          WHERE s.id NOT LIKE 'nir1-local-%' AND s.id IN ({placeholders}) AND {VISIBLE_MESSAGE}"
    );
    let mut statement = conn.prepare(&query)?;
    let mut rows = statement.query(params_from_iter(session_ids))?;
    let mut positions = Vec::new();
    while let Some(row) = rows.next()? {
        let created_at: String = row.get(2)?;
        let metadata: Option<String> = row.get(3)?;
        let metadata = metadata.and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
        let matches_filter = date_matches(&created_at, date_range)?
            && metadata_filter.is_none_or(|filter| {
                filter.iter().all(|(key, expected)| {
                    metadata
                        .as_ref()
                        .and_then(|v| v.get(key))
                        .is_some_and(|v| scalar_equal(v, expected))
                })
            });
        positions.push(MessagePosition {
            id: row.get(0)?,
            thread_id: row.get(1)?,
            timestamp: parsed_time(&created_at),
            matches_filter,
        });
    }
    positions.sort_unstable_by(|a, b| a.timestamp.cmp(&b.timestamp).then_with(|| a.id.cmp(&b.id)));
    Ok(positions)
}

fn add_included_positions(
    rows: &[MessagePosition],
    include: &[IncludedMessage],
    selected: &mut BTreeSet<usize>,
) -> Result<()> {
    let mut by_thread: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut by_id = HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        let in_thread = by_thread.entry(&row.thread_id).or_default();
        by_id.insert(row.id.as_str(), (row.thread_id.as_str(), in_thread.len()));
        in_thread.push(index);
    }
    for item in include {
        require_id(&item.id)?;
        let Some(&(thread_id, at)) = by_id.get(item.id.as_str()) else {
            continue;
        };
        if item.thread_id.as_deref().is_some_and(|id| id != thread_id) {
            continue;
        }
        let in_thread = &by_thread[thread_id];
        let start = at.saturating_sub(item.with_previous_messages);
        let end = at
            .saturating_add(item.with_next_messages)
            .saturating_add(1)
            .min(in_thread.len());
        selected.extend(&in_thread[start..end]);
    }
    Ok(())
}

fn sort_messages(messages: &mut [Value], direction: SortDirection) {
    messages.sort_by(|left, right| {
        let time_order = parsed_time(left["createdAt"].as_str().unwrap_or_default()).cmp(
            &parsed_time(right["createdAt"].as_str().unwrap_or_default()),
        );
        let id_order = left["id"].as_str().cmp(&right["id"].as_str());
        match direction {
            SortDirection::Asc => time_order.then(id_order),
            SortDirection::Desc => time_order.reverse().then(id_order.reverse()),
        }
    });
}

fn unreadable_history_rows(error: &anyhow::Error) -> bool {
    match error.downcast_ref::<rusqlite::Error>() {
        Some(
            rusqlite::Error::InvalidColumnType(..) | rusqlite::Error::FromSqlConversionFailure(..),
        ) => true,
        Some(rusqlite::Error::SqliteFailure(failure, _)) => matches!(
            failure.code,
            rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
        ),
        _ => false,
    }
}

// Order before loading bodies: an unreadable message outside the requested
// window must neither displace recent history nor mark this turn as degraded.
fn turn_history_page(
    conn: &Connection,
    thread_id: &str,
    page: usize,
    per_page: usize,
) -> Result<Value> {
    let (offset, count) = page_window(page, Some(per_page))?;
    let mut query = conn.prepare(&format!(
        "SELECT m.id,m.created_at FROM chat_messages m WHERE m.session_id=?1 AND {VISIBLE_MESSAGE}"
    ))?;
    let mut keys = query
        .query_map(params![thread_id], |row| {
            let created_at: String = row.get(1)?;
            Ok((parsed_time(&created_at), row.get::<_, String>(0)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // Match sort_messages' parsed instant and ID tie-break, newest first.
    keys.sort_unstable_by(|left, right| right.cmp(left));
    let mut output = pagination(page, Some(per_page), keys.len());
    let mut messages = Vec::new();
    for (_, id) in keys.into_iter().skip(offset).take(count) {
        match message_value(conn, &id) {
            Ok(Some(message)) => messages.push(message),
            Ok(None) => {}
            Err(error) if unreadable_history_rows(&error) => {
                output["historyUnavailable"] = json!(true);
            }
            Err(error) => return Err(error),
        }
    }
    output["messages"] = Value::Array(messages);
    Ok(output)
}

pub fn message_read(db: &Database, request: MessageReadCommand) -> Result<Value> {
    db.with_read_transaction(|conn| {
        let (session_ids, page, per_page, order_by, date_range, metadata, include) = match request {
            MessageReadCommand::TurnHistory { project_id, thread_id, resource_id, page, per_page } => {
                require_id(&project_id)?;
                if resource_project(conn, &resource_id)? != project_id
                    || session_project(conn, &thread_id)?.as_deref() != Some(project_id.as_str())
                {
                    return refuse(MemoryRefusal::ScopeMismatch);
                }
                return match turn_history_page(conn, &thread_id, page, per_page) {
                    Err(error) if unreadable_history_rows(&error) => {
                        let mut output = pagination(page, Some(per_page), 0);
                        output["messages"] = json!([]);
                        output["historyUnavailable"] = json!(true);
                        Ok(output)
                    }
                    result => result,
                };
            }
            MessageReadCommand::List {
                thread_id,
                resource_id,
                include,
                page,
                per_page,
                order_by,
                date_range,
                metadata,
            } => {
                let ids = thread_id.into_vec();
                if ids.is_empty() {
                    return refuse(MemoryRefusal::InvalidRequest);
                }
                for id in &ids {
                    require_public_session(id)?;
                }
                if let Some(resource_id) = resource_id {
                    let project_id = resource_project(conn, &resource_id)?;
                    for id in &ids {
                        if session_project(conn, id)?.as_deref().is_some_and(|project| project != project_id) {
                            return refuse(MemoryRefusal::ScopeMismatch);
                        }
                    }
                }
                (ids, page, per_page, order_by, date_range, metadata, include)
            }
            MessageReadCommand::ById { message_ids } => {
                let mut messages = Vec::new();
                for id in message_ids {
                    require_id(&id)?;
                    if let Some(message) = message_value(conn, &id)? {
                        messages.push(message);
                    }
                }
                sort_messages(&mut messages, SortDirection::Asc);
                let mut output = pagination(0, None, messages.len());
                output["messages"] = json!(messages);
                return Ok(output);
            }
            MessageReadCommand::ByResource {
                resource_id,
                page,
                per_page,
                order_by,
                date_range,
                metadata,
            } => {
                let project_id = resource_project(conn, &resource_id)?;
                let mut statement = conn.prepare(
                    "SELECT id FROM chat_sessions WHERE project_id = ?1 AND id NOT LIKE 'nir1-local-%' ORDER BY id",
                )?;
                let ids = statement
                    .query_map(params![project_id], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for id in &ids {
                    require_public_session(id)?;
                }
                (ids, page, per_page, order_by, date_range, metadata, Vec::new())
            }
        };
        let page = page.unwrap_or(0);
        let limit = per_page
            .map(|value| value.resolve(40))
            .transpose()?
            .unwrap_or(Some(40));
        let direction = order_by
            .and_then(|sort| sort.direction)
            .unwrap_or(SortDirection::Asc);
        let (offset, count) = page_window(page, limit)?;
        let metadata = metadata.filter(|filter| !filter.is_empty());
        let rows = message_positions(conn, &session_ids, date_range.as_ref(), metadata.as_ref())?;
        let mut matching: Vec<_> = rows
            .iter()
            .enumerate()
            .filter_map(|(i, row)| row.matches_filter.then_some(i))
            .collect();
        let total = if count == 0 && !include.is_empty() {
            0
        } else {
            matching.len()
        };
        if matches!(direction, SortDirection::Desc) {
            matching.reverse();
        }
        let mut selected: BTreeSet<usize> = matching.into_iter().skip(offset).take(count).collect();
        let mut output = pagination(page, limit, total);
        if !include.is_empty() {
            add_included_positions(&rows, &include, &mut selected)?;
            // With an include, the SDK also considers which history rows are
            // already returned, except when a metadata filter owns pagination.
            if metadata.is_none()
                && selected.iter().filter(|&&i| rows[i].matches_filter).count() >= total
            {
                output["hasMore"] = json!(false);
            }
        }
        let mut messages = Vec::with_capacity(selected.len());
        for i in selected {
            if let Some(message) = message_value(conn, &rows[i].id)? {
                messages.push(message);
            }
        }
        if matches!(direction, SortDirection::Desc) {
            messages.reverse();
        }
        output["messages"] = json!(messages);
        Ok(output)
    })
}

pub fn message_write(db: &Database, request: MessageWriteCommand) -> Result<Value> {
    message_write_with_owner(db, request, None)
}

pub fn message_write_with_owner(
    db: &Database,
    request: MessageWriteCommand,
    owner: Option<&str>,
) -> Result<Value> {
    with_immediate_transaction(db, |conn| match request {
        MessageWriteCommand::Save {
            messages,
            run_id,
            turn_id,
        } => {
            let run = match (run_id.as_deref(), turn_id.as_deref()) {
                (Some(run), Some(turn)) => Some((run, turn)),
                (None, None) => None,
                _ => return refuse(MemoryRefusal::InvalidRequest),
            };
            let mut saved = Vec::new();
            let mut refused = 0;
            for message in messages {
                if let Some(message) = write_message(conn, message, run, owner, &mut refused)? {
                    saved.push(message);
                }
            }
            let mut result = json!({ "messages": saved });
            if refused > 0 {
                result["refusedNewMessages"] = json!(refused);
            }
            Ok(result)
        }
        MessageWriteCommand::Update { messages } => {
            let mut updated = Vec::new();
            for message in messages {
                if let Some(message) = patch_message(conn, message)? {
                    updated.push(message);
                }
            }
            Ok(json!(updated))
        }
    })
}

pub fn message_delete(db: &Database, request: MessageDeleteRequest) -> Result<Value> {
    let result = chat_typed_writes::delete_messages_by_ids(
        db,
        DeleteMessagesByIdsRequest {
            message_ids: request.message_ids,
        },
    )?;
    Ok(serde_json::to_value(result)?)
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ResourceReadCommand {
    Get { project_id: String },
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ResourceWriteCommand {
    Save {
        id: String,
        project_id: String,
        working_memory: Option<String>,
        metadata: Option<Value>,
    },
    Update {
        id: String,
        #[serde(default, deserialize_with = "deserialize_optional_patch")]
        working_memory: Option<Option<String>>,
        metadata: Option<Value>,
    },
    MergeWorkingMemory {
        project_id: String,
        patch: Value,
    },
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ObservationalMemoryReadCommand {
    Get {
        thread_id: Option<String>,
        resource_id: String,
    },
    History {
        thread_id: Option<String>,
        resource_id: String,
        limit: Option<usize>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ObservationalMemoryWriteCommand {
    Save {
        record: Value,
    },
    Reflect(ReflectionGeneration),
    Observe(ActiveObservationCommit),
    Update {
        id: String,
        fields: Map<String, Value>,
    },
    Clear {
        thread_id: Option<String>,
        resource_id: String,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReflectionGeneration {
    id: String,
    thread_id: Option<String>,
    resource_id: String,
    snapshot_observations: String,
    snapshot_token_count: i64,
    reflection: String,
    token_count: i64,
    new_record_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActiveObservationCommit {
    id: String,
    project_id: String,
    observations: String,
    token_count: i64,
    last_observed_at: String,
    expected_active_observations: Option<String>,
    observed_message_ids: Option<Vec<String>>,
    observed_timezone: Option<String>,
    #[serde(default)]
    stored_sources: Vec<StoredObservationSource>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredObservationSource {
    id: String,
    thread_id: String,
}

pub fn resource_read(db: &Database, request: ResourceReadCommand) -> Result<Value> {
    let ResourceReadCommand::Get { project_id } = request;
    require_id(&project_id)?;
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT json_object('id',id,'projectId',project_id,'workingMemory',working_memory,'metadata',json(metadata_json),'createdAt',strftime('%Y-%m-%dT%H:%M:%fZ',created_at),'updatedAt',strftime('%Y-%m-%dT%H:%M:%fZ',updated_at)) FROM mastra_resources WHERE project_id=?1",
            params![project_id], |row| row.get::<_, String>(0),
        ).optional()?.map(|json| serde_json::from_str(&json)).transpose()?.unwrap_or(Value::Null))
    })
}

pub fn resource_write(db: &Database, request: ResourceWriteCommand) -> Result<Value> {
    match request {
        ResourceWriteCommand::Save {
            id,
            project_id,
            working_memory,
            metadata,
        } => {
            require_id(&id)?;
            require_id(&project_id)?;
            let metadata = json_object(&metadata.unwrap_or_else(|| json!({})))?;
            with_immediate_transaction(db, |conn| {
                let existing_id: Option<String> = conn
                    .query_row(
                        "SELECT id FROM mastra_resources WHERE project_id = ?1",
                        [&project_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                if existing_id.as_deref().is_some_and(|existing| existing != id) {
                    return refuse(MemoryRefusal::ScopeMismatch);
                }
                conn.execute(
                    "INSERT INTO mastra_resources(id,project_id,working_memory,metadata_json) VALUES (?1,?2,?3,?4) ON CONFLICT(project_id) DO UPDATE SET working_memory=excluded.working_memory,metadata_json=excluded.metadata_json,updated_at=datetime('now') WHERE (working_memory,metadata_json) IS NOT (excluded.working_memory,excluded.metadata_json)",
                    params![id, project_id, working_memory, metadata],
                )?;
                resource_json_by_project(conn, &project_id)
            })
        }
        ResourceWriteCommand::Update {
            id,
            working_memory,
            metadata,
        } => {
            require_id(&id)?;
            let metadata = metadata.map(|value| json_object(&value)).transpose()?;
            with_immediate_transaction(db, |conn| {
                let project_id: String = conn
                    .query_row(
                        "SELECT project_id FROM mastra_resources WHERE id=?1",
                        params![id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .ok_or_else(|| anyhow::Error::new(MemoryRefusal::NotFound))?;
                let (set_working, next_working) = match working_memory {
                    Some(value) => (true, value),
                    None => (false, None),
                };
                let changed = conn.execute("UPDATE mastra_resources SET working_memory=CASE WHEN ?2 THEN ?3 ELSE working_memory END, metadata_json=COALESCE(?4,metadata_json), updated_at=datetime('now') WHERE id=?1 AND ( (?2 AND working_memory IS NOT ?3) OR (?4 IS NOT NULL AND metadata_json IS NOT ?4) )", params![id, set_working, next_working, metadata])?;
                let _ = changed;
                resource_json_by_id(conn, &id).map(|mut value| {
                    if let Some(obj) = value.as_object_mut() {
                        obj.insert("projectId".into(), json!(project_id));
                    }
                    value
                })
            })
        }
        ResourceWriteCommand::MergeWorkingMemory { project_id, patch } => {
            require_id(&project_id)?;
            if !patch.is_object() {
                return refuse(MemoryRefusal::InvalidRequest);
            }
            with_immediate_transaction(db, |conn| {
                let current: Option<String> = conn
                    .query_row(
                        "SELECT working_memory FROM mastra_resources WHERE project_id=?1",
                        params![project_id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .flatten();
                let mut merged = match current {
                    Some(raw) => serde_json::from_str::<Value>(&raw)
                        .map_err(|_| anyhow::Error::new(MemoryRefusal::InvalidRequest))?,
                    None => Value::Object(Map::new()),
                };
                if !merged.is_object() {
                    return refuse(MemoryRefusal::InvalidRequest);
                }
                for (key, value) in patch.as_object().into_iter().flatten() {
                    merged[key] = value.clone();
                }
                let serialized = serde_json::to_string(&merged)?;
                conn.execute("UPDATE mastra_resources SET working_memory=?2,updated_at=datetime('now') WHERE project_id=?1 AND working_memory IS NOT ?2", params![project_id, serialized])?;
                resource_json_by_project(conn, &project_id)
            })
        }
    }
}

fn resource_json_by_id(conn: &Connection, id: &str) -> Result<Value> {
    let raw: String = conn.query_row("SELECT json_object('id',id,'projectId',project_id,'workingMemory',working_memory,'metadata',json(metadata_json),'createdAt',strftime('%Y-%m-%dT%H:%M:%fZ',created_at),'updatedAt',strftime('%Y-%m-%dT%H:%M:%fZ',updated_at)) FROM mastra_resources WHERE id=?1", params![id], |row| row.get(0)).optional()?.ok_or_else(|| anyhow::Error::new(MemoryRefusal::NotFound))?;
    Ok(serde_json::from_str(&raw)?)
}

fn resource_json_by_project(conn: &Connection, project_id: &str) -> Result<Value> {
    let raw: String = conn.query_row("SELECT json_object('id',id,'projectId',project_id,'workingMemory',working_memory,'metadata',json(metadata_json),'createdAt',strftime('%Y-%m-%dT%H:%M:%fZ',created_at),'updatedAt',strftime('%Y-%m-%dT%H:%M:%fZ',updated_at)) FROM mastra_resources WHERE project_id=?1", params![project_id], |row| row.get(0)).optional()?.ok_or_else(|| anyhow::Error::new(MemoryRefusal::NotFound))?;
    Ok(serde_json::from_str(&raw)?)
}

fn observational_scope(
    conn: &Connection,
    thread_id: Option<&str>,
    resource_id: &str,
) -> Result<(String, Option<String>, Option<String>)> {
    let project_id = resource_project(conn, resource_id)?;
    if let Some(thread_id) = thread_id {
        let thread_project = session_project(conn, thread_id)?
            .ok_or_else(|| anyhow::Error::new(MemoryRefusal::ScopeMismatch))?;
        if thread_project != project_id {
            return refuse(MemoryRefusal::ScopeMismatch);
        }
        Ok(("thread".into(), Some(thread_id.into()), None))
    } else {
        Ok(("resource".into(), None, Some(project_id)))
    }
}

const OM_COLUMNS: &[(&str, &str)] = &[
    ("id", "id"),
    ("scope", "scope"),
    ("threadId", "thread_id"),
    ("projectId", "project_id"),
    ("resourceId", "resource_id"),
    ("createdAt", "created_at"),
    ("updatedAt", "updated_at"),
    ("lastObservedAt", "last_observed_at"),
    ("originType", "origin_type"),
    ("generationCount", "generation_count"),
    ("supersededBy", "superseded_by"),
    ("activeObservations", "active_observations"),
    (
        "bufferedObservationChunks",
        "buffered_observation_chunks_json",
    ),
    ("bufferedObservations", "buffered_observations"),
    ("bufferedObservationTokens", "buffered_observation_tokens"),
    ("bufferedMessageIds", "buffered_message_ids_json"),
    ("bufferedReflection", "buffered_reflection"),
    ("bufferedReflectionTokens", "buffered_reflection_tokens"),
    (
        "bufferedReflectionInputTokens",
        "buffered_reflection_input_tokens",
    ),
    (
        "reflectedObservationLineCount",
        "reflected_observation_line_count",
    ),
    ("observedMessageIds", "observed_message_ids_json"),
    ("observedTimezone", "observed_timezone"),
    ("totalTokensObserved", "total_tokens_observed"),
    ("observationTokenCount", "observation_token_count"),
    ("pendingMessageTokens", "pending_message_tokens"),
    ("isReflecting", "is_reflecting"),
    ("isObserving", "is_observing"),
    ("isBufferingObservation", "is_buffering_observation"),
    ("isBufferingReflection", "is_buffering_reflection"),
    ("lastBufferedAtTokens", "last_buffered_at_tokens"),
    ("lastBufferedAtTime", "last_buffered_at_time"),
    ("config", "config_json"),
    ("metadata", "metadata_json"),
];

/// Keep single-record reads, history and initialization in the same Native order.
fn recent_om_records(
    conn: &Connection,
    scope: &str,
    owner: Option<&str>,
    resource_id: &str,
    limit: i64,
    include_history: bool,
) -> Result<Vec<Value>> {
    let predicate = if scope == "thread" {
        "scope='thread' AND thread_id=?1 AND resource_id=?2"
    } else {
        "scope='resource' AND project_id=?1 AND resource_id=?2"
    };
    let live = if include_history {
        ""
    } else {
        " AND superseded_by IS NULL"
    };
    let sql = format!(
        "SELECT {} FROM mastra_observational_memory WHERE {predicate}{live}
         ORDER BY generation_count DESC,updated_at DESC,id DESC LIMIT ?3",
        om_json_select(),
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![owner, resource_id, limit], |row| {
        row.get::<_, String>(0)
    })?;
    rows.map(|raw| Ok(serde_json::from_str(&raw?)?)).collect()
}

pub fn observational_memory_read(
    db: &Database,
    request: ObservationalMemoryReadCommand,
) -> Result<Value> {
    db.with_conn(|conn| {
        let (thread_id, resource_id, limit, history) = match request {
            ObservationalMemoryReadCommand::Get {
                thread_id,
                resource_id,
            } => (thread_id, resource_id, 1, false),
            ObservationalMemoryReadCommand::History {
                thread_id,
                resource_id,
                limit,
            } => (thread_id, resource_id, limit.unwrap_or(100).min(1000), true),
        };
        let (scope, thread, project) =
            observational_scope(conn, thread_id.as_deref(), &resource_id)?;
        let owner = thread.as_deref().or(project.as_deref());
        let limit =
            i64::try_from(limit).map_err(|_| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
        let records = recent_om_records(conn, &scope, owner, &resource_id, limit, history)?;
        if history {
            Ok(Value::Array(records))
        } else {
            Ok(records.into_iter().next().unwrap_or(Value::Null))
        }
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InitialObservationalMemory {
    thread_id: Option<String>,
    resource_id: String,
    scope: String,
    config: Map<String, Value>,
    observed_timezone: Option<String>,
}

/// The SDK's initialize request has no record ID. Reuse the latest record
/// and create generation zero, if needed, under one SQLite write reservation.
fn initialize_observational_memory(db: &Database, record: Value) -> Result<Value> {
    let input: InitialObservationalMemory = serde_json::from_value(record)
        .map_err(|_| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
    require_id(&input.resource_id)?;
    with_immediate_transaction(db, |conn| {
        let (scope, thread, project) =
            observational_scope(conn, input.thread_id.as_deref(), &input.resource_id)?;
        if scope != input.scope {
            return refuse(MemoryRefusal::ScopeMismatch);
        }
        let owner = thread.as_deref().or(project.as_deref());
        if let Some(record) =
            recent_om_records(conn, &scope, owner, &input.resource_id, 1, false)?.pop()
        {
            return Ok(record);
        }
        let sql = format!(
            "INSERT INTO mastra_observational_memory
                (id, scope, thread_id, project_id, resource_id, created_at, updated_at,
                 origin_type, generation_count, active_observations, config_json,
                 observed_timezone, metadata_json)
             VALUES (?1,?2,?3,?4,?5,?6,?6,'initial',0,'',?7,?8,'{{}}')
             RETURNING {}",
            om_json_select()
        );
        let raw: String = conn.query_row(
            &sql,
            params![
                uuid::Uuid::new_v4().to_string(),
                scope,
                thread,
                project,
                input.resource_id,
                now_iso(),
                serde_json::to_string(&input.config)?,
                input.observed_timezone
            ],
            |row| row.get(0),
        )?;
        Ok(serde_json::from_str(&raw)?)
    })
}

fn om_json_select() -> String {
    let props = OM_COLUMNS
        .iter()
        .map(|(json, column)| {
            format!(
                "'{json}',{}",
                if json.ends_with("Chunks")
                    || json.ends_with("Ids")
                    || *json == "config"
                    || *json == "metadata"
                {
                    format!("json({column})")
                } else {
                    (*column).to_string()
                }
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    format!("json_object({props})")
}

fn commit_active_observations(db: &Database, input: ActiveObservationCommit) -> Result<Value> {
    require_id(&input.id)?;
    require_id(&input.project_id)?;
    if input.token_count < 0 {
        return refuse(MemoryRefusal::InvalidRequest);
    }
    let new_cursor = normalized_time(&input.last_observed_at)?;
    let new_cursor_ms = parsed_time(&new_cursor).ok_or(MemoryRefusal::InvalidRequest)?;
    let ids = input
        .observed_message_ids
        .map(serde_json::to_value)
        .transpose()?;
    with_immediate_transaction(db, |conn| {
        let (thread, resource): (Option<String>, String) = conn
            .query_row(
                "SELECT m.thread_id,m.resource_id FROM mastra_observational_memory m
             JOIN mastra_resources r ON m.resource_id=r.id WHERE m.id=?1 AND r.project_id=?2",
                params![input.id, input.project_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or(MemoryRefusal::NotFound)?;
        let (scope, thread, project) = observational_scope(conn, thread.as_deref(), &resource)?;
        let owner = thread.as_deref().or(project.as_deref());
        let head = recent_om_records(conn, &scope, owner, &resource, 1, false)?.pop();
        let Some(head) = head.filter(|head| head["id"] == input.id) else {
            return Ok(json!({"applied":false,"reason":"retired"}));
        };
        if !input.stored_sources.is_empty() {
            // The observer may have been awaiting its model while a message was deleted.
            // Compare only sources the adapter actually obtained from durable storage.
            let missing: bool = conn.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM json_each(?1) w
                 WHERE (?2 IS NULL OR w.value->>'$.threadId'=?2)
                   AND NOT EXISTS (SELECT 1 FROM chat_messages m JOIN chat_sessions s ON m.session_id=s.id
                       WHERE m.id=w.value->>'$.id' AND m.session_id=w.value->>'$.threadId' AND s.project_id=?3
                         AND {VISIBLE_MESSAGE}))"),
                params![serde_json::to_string(&input.stored_sources)?,thread,input.project_id],
                |row| row.get(0),
            )?;
            if missing {
                return Ok(json!({"applied":false,"reason":"conflict"}));
            }
        }
        if input
            .expected_active_observations
            .as_deref()
            .is_some_and(|expected| head["activeObservations"] != expected)
        {
            return Ok(json!({"applied":false,"reason":"conflict"}));
        }
        let cursor = match head["lastObservedAt"].as_str() {
            Some(stored)
                if parsed_time(stored).ok_or(MemoryRefusal::InvalidRequest)? >= new_cursor_ms =>
            {
                stored
            }
            _ => &new_cursor,
        };
        if head["activeObservations"] == input.observations
            && head["observationTokenCount"] == input.token_count
            && head["lastObservedAt"] == cursor
            && head["pendingMessageTokens"] == 0
            && ids
                .as_ref()
                .is_none_or(|ids| head["observedMessageIds"] == *ids)
            && input
                .observed_timezone
                .as_deref()
                .is_none_or(|tz| head["observedTimezone"] == tz)
        {
            return Ok(json!({"applied": true}));
        }
        let total = head["totalTokensObserved"]
            .as_i64()
            .and_then(|n| n.checked_add(input.token_count))
            .ok_or(MemoryRefusal::InvalidRequest)?;
        conn.execute(
            "UPDATE mastra_observational_memory SET active_observations=?2, observation_token_count=?3,
             total_tokens_observed=?4, pending_message_tokens=0, last_observed_at=?5, updated_at=?6,
             observed_message_ids_json=coalesce(?7,observed_message_ids_json),
             observed_timezone=coalesce(?8,observed_timezone) WHERE id=?1",
            params![input.id,input.observations,input.token_count,total,cursor,now_iso(),
                    ids.as_ref().map(serde_json::to_string).transpose()?,input.observed_timezone],
        )?;
        Ok(json!({"applied":true}))
    })
}

fn reflect_observations(db: &Database, input: ReflectionGeneration) -> Result<Value> {
    require_id(&input.id)?;
    require_id(&input.resource_id)?;
    let next_id = input
        .new_record_id
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    require_id(&next_id)?;
    if next_id == input.id || input.snapshot_token_count < 0 || input.token_count < 0 {
        return refuse(MemoryRefusal::InvalidRequest);
    }
    with_immediate_transaction(db, |conn| {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM mastra_observational_memory
             WHERE id=?1 AND thread_id IS ?2 AND resource_id=?3)",
            params![input.id, input.thread_id, input.resource_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Ok(Value::Null);
        }
        let (scope, thread, project) =
            observational_scope(conn, input.thread_id.as_deref(), &input.resource_id)?;
        let owner = thread.as_deref().or(project.as_deref());
        let Some(head) =
            recent_om_records(conn, &scope, owner, &input.resource_id, 1, false)?.pop()
        else {
            return Ok(Value::Null);
        };
        if head["id"] != input.id {
            return Ok(head);
        }
        let stored = head["activeObservations"]
            .as_str()
            .ok_or(MemoryRefusal::InvalidRequest)?;
        let Some(tail) = stored.strip_prefix(&input.snapshot_observations) else {
            return Ok(head);
        };
        // ECMAScript trimStart includes the BOM and excludes NEL.
        let tail = tail
            .trim_start_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()));
        let (observations, tokens) = if tail.is_empty() {
            (input.reflection, input.token_count)
        } else {
            let stored_tokens = head["observationTokenCount"]
                .as_i64()
                .ok_or(MemoryRefusal::InvalidRequest)?;
            let extra_tokens = stored_tokens
                .saturating_sub(input.snapshot_token_count)
                .max(0);
            let tokens = input
                .token_count
                .checked_add(extra_tokens)
                .ok_or(MemoryRefusal::InvalidRequest)?;
            let observations = if input.reflection.is_empty() {
                tail.to_owned()
            } else {
                format!("{}\n\n{tail}", input.reflection)
            };
            (observations, tokens)
        };
        let generation = head["generationCount"]
            .as_i64()
            .and_then(|n| n.checked_add(1))
            .ok_or(MemoryRefusal::InvalidRequest)?;
        let now = now_iso();
        // Only the committed cursor, observation buffers and durable settings carry over.
        // Reflection buffers and in-progress flags start clear on the new generation.
        let sql = format!(
            "INSERT INTO mastra_observational_memory
             (id,scope,thread_id,project_id,resource_id,created_at,updated_at,last_observed_at,
              origin_type,generation_count,active_observations,observation_token_count,
              buffered_observation_chunks_json,config_json,metadata_json,total_tokens_observed,
              pending_message_tokens,is_buffering_observation,last_buffered_at_tokens,
              last_buffered_at_time,observed_timezone)
             SELECT ?2,scope,thread_id,project_id,resource_id,?3,?3,last_observed_at,
                    'reflection',?4,?5,?6,
                    buffered_observation_chunks_json,config_json,coalesce(metadata_json,'{{}}'),total_tokens_observed,
                    pending_message_tokens,is_buffering_observation,last_buffered_at_tokens,
                    last_buffered_at_time,observed_timezone
             FROM mastra_observational_memory WHERE id=?1
             RETURNING {}", om_json_select()
        );
        let raw: String = conn.query_row(
            &sql,
            params![input.id, next_id, now, generation, observations, tokens],
            |row| row.get(0),
        )?;
        conn.execute(
            "UPDATE mastra_observational_memory SET superseded_by=?2, updated_at=?3,
             buffered_observation_chunks_json=NULL, is_reflecting=0 WHERE id=?1",
            params![input.id, next_id, now],
        )?;
        Ok(serde_json::from_str(&raw)?)
    })
}

pub fn observational_memory_write(
    db: &Database,
    request: ObservationalMemoryWriteCommand,
) -> Result<Value> {
    match request {
        ObservationalMemoryWriteCommand::Reflect(input) => reflect_observations(db, input),
        ObservationalMemoryWriteCommand::Observe(input) => commit_active_observations(db, input),
        ObservationalMemoryWriteCommand::Save { record } => {
            if !record.is_object() {
                return refuse(MemoryRefusal::InvalidRequest);
            }
            if record.get("id").is_none() {
                return initialize_observational_memory(db, record);
            }
            let id = record
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
            let resource_id = record
                .get("resourceId")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
            require_id(id)?;
            require_id(resource_id)?;
            let thread_id = record.get("threadId").and_then(Value::as_str);
            for key in ["config", "metadata"] {
                if let Some(value) = record.get(key).filter(|v| !v.is_null()) {
                    json_object(value)?;
                }
            }
            let serialized = serde_json::to_string(&record)?;
            with_immediate_transaction(db, |conn| {
                let (scope, thread, project) = observational_scope(conn, thread_id, resource_id)?;
                let existing = conn
                    .query_row(
                        "SELECT scope,thread_id,project_id,resource_id,superseded_by IS NOT NULL
                         FROM mastra_observational_memory WHERE id=?1",
                        params![id],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, Option<String>>(1)?,
                                row.get::<_, Option<String>>(2)?,
                                row.get::<_, String>(3)?,
                                row.get::<_, bool>(4)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((old_scope, old_thread, old_project, old_resource, superseded)) =
                    existing
                {
                    if old_scope != scope
                        || old_thread != thread
                        || old_project != project
                        || old_resource != resource_id
                    {
                        return refuse(MemoryRefusal::ScopeMismatch);
                    }
                    if superseded {
                        return refuse(MemoryRefusal::InvalidRequest);
                    }
                }
                let insert_cols = OM_COLUMNS
                    .iter()
                    .map(|(_, column)| *column)
                    .collect::<Vec<_>>()
                    .join(",");
                let select_values = OM_COLUMNS
                    .iter()
                    .map(|(key, column)| {
                        let json_path = format!("$.{key}");
                        let extracted = format!("json_extract(?1,'{json_path}')");
                        match *column {
                            "scope" => "?2".into(),
                            "thread_id" => "?3".into(),
                            "project_id" => "?4".into(),
                            "resource_id" => "?5".into(),
                            "config_json" => format!("COALESCE({extracted},'{{}}')"),
                            "generation_count"
                            | "total_tokens_observed"
                            | "observation_token_count"
                            | "pending_message_tokens"
                            | "is_reflecting"
                            | "is_observing"
                            | "is_buffering_observation"
                            | "is_buffering_reflection"
                            | "last_buffered_at_tokens" => format!("COALESCE({extracted},0)"),
                            "created_at" | "updated_at" => {
                                format!("COALESCE({extracted},datetime('now'))")
                            }
                            _ => extracted,
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                let mutable = OM_COLUMNS
                    .iter()
                    .filter(|(_, col)| {
                        !matches!(
                            *col,
                            "id" | "scope"
                                | "thread_id"
                                | "project_id"
                                | "resource_id"
                                | "created_at"
                        )
                    })
                    .map(|(_, col)| *col)
                    .collect::<Vec<_>>();
                let update = mutable
                    .iter()
                    .map(|col| format!("{col}=excluded.{col}"))
                    .collect::<Vec<_>>()
                    .join(",");
                let changed = mutable
                    .iter()
                    .map(|col| format!("{col} IS NOT excluded.{col}"))
                    .collect::<Vec<_>>()
                    .join(" OR ");
                let sql = format!("INSERT INTO mastra_observational_memory({insert_cols}) SELECT {select_values} WHERE true ON CONFLICT(id) DO UPDATE SET {update} WHERE {changed}");
                conn.execute(
                    &sql,
                    params![serialized, scope, thread, project, resource_id],
                )?;
                let raw: String = conn.query_row(
                    &format!(
                        "SELECT {} FROM mastra_observational_memory WHERE id=?1",
                        om_json_select(),
                    ),
                    params![id],
                    |row| row.get(0),
                )?;
                Ok(serde_json::from_str(&raw)?)
            })
        }
        ObservationalMemoryWriteCommand::Update { id, fields } => {
            require_id(&id)?;
            with_immediate_transaction(db, |conn| {
                // The SDK releases this flag on the original ID in its finally block.
                // A late release must not clear a new, independently running reflector.
                let releasing_reflector = fields.len() == 1
                    && fields.get("isReflecting").and_then(Value::as_bool) == Some(false);
                let raw: Option<String> = conn
                    .query_row(
                        &format!(
                            "SELECT {} FROM mastra_observational_memory WHERE id=?1",
                            om_json_select()
                        ),
                        params![id],
                        |row| row.get(0),
                    )
                    .optional()?;
                let Some(raw) = raw else {
                    return if releasing_reflector {
                        Ok(Value::Null)
                    } else {
                        refuse(MemoryRefusal::NotFound)
                    };
                };
                let current: Value = serde_json::from_str(&raw)?;
                observational_scope(
                    conn,
                    current.get("threadId").and_then(Value::as_str),
                    current["resourceId"].as_str().unwrap_or_default(),
                )?;
                if !current["supersededBy"].is_null() {
                    if releasing_reflector {
                        return Ok(current);
                    }
                    return refuse(MemoryRefusal::InvalidRequest);
                }
                let mut assignments = Vec::new();
                let mut values = Vec::new();
                for (key, value) in fields {
                    let (_, column) = OM_COLUMNS
                        .iter()
                        .find(|(name, _)| *name == key)
                        .ok_or_else(|| anyhow::Error::new(MemoryRefusal::InvalidRequest))?;
                    if matches!(
                        *column,
                        "id" | "scope" | "thread_id" | "project_id" | "resource_id" | "created_at"
                    ) {
                        return refuse(MemoryRefusal::InvalidRequest);
                    }
                    if matches!(*column, "metadata_json" | "config_json") && !value.is_null() {
                        json_object(&value)?;
                    }
                    assignments.push(format!("{column}=?"));
                    values.push(
                        if matches!(
                            *column,
                            "buffered_observation_chunks_json"
                                | "buffered_message_ids_json"
                                | "observed_message_ids_json"
                                | "config_json"
                                | "metadata_json"
                        ) && !value.is_null()
                        {
                            SqlValue::Text(serde_json::to_string(&value)?)
                        } else {
                            match value {
                                Value::Null => SqlValue::Null,
                                Value::Bool(v) => SqlValue::Integer(i64::from(v)),
                                Value::Number(v) => v
                                    .as_i64()
                                    .map(SqlValue::Integer)
                                    .or_else(|| v.as_f64().map(SqlValue::Real))
                                    .unwrap_or(SqlValue::Null),
                                Value::String(v) => SqlValue::Text(v),
                                other => SqlValue::Text(serde_json::to_string(&other)?),
                            }
                        },
                    );
                }
                if !assignments.is_empty() {
                    let where_id = values.len() + 1;
                    values.push(SqlValue::Text(id.clone()));
                    let sql = format!(
                        "UPDATE mastra_observational_memory SET {} WHERE id=?{where_id}",
                        assignments.join(",")
                    );
                    conn.execute(&sql, params_from_iter(values))?;
                }
                let raw: String = conn.query_row(
                    &format!(
                        "SELECT {} FROM mastra_observational_memory WHERE id=?1",
                        om_json_select()
                    ),
                    params![id],
                    |row| row.get(0),
                )?;
                Ok(serde_json::from_str(&raw)?)
            })
        }
        ObservationalMemoryWriteCommand::Clear {
            thread_id,
            resource_id,
        } => with_immediate_transaction(db, |conn| {
            let (scope, thread, project) =
                observational_scope(conn, thread_id.as_deref(), &resource_id)?;
            let where_sql = if scope == "thread" {
                "scope='thread' AND thread_id=?1 AND resource_id=?2"
            } else {
                "scope='resource' AND project_id=?1 AND resource_id=?2"
            };
            conn.execute(
                &format!("DELETE FROM mastra_observational_memory WHERE {where_sql}"),
                params![thread.or(project), resource_id],
            )?;
            Ok(Value::Null)
        }),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::path::Path;

    // Commit through a separate WAL connection between ID selection and record
    // materialization. The authorizer is called before preparing the latter SELECT.
    fn update_at_record_read(
        reader: &Database,
        path: &Path,
        table: &'static str,
        column: &'static str,
        update: &'static str,
    ) -> Result<std::sync::mpsc::Receiver<rusqlite::Result<usize>>> {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
        let writer = Connection::open(path)?;
        let (send, done) = std::sync::mpsc::channel();
        let mut pending = Some((writer, send));
        reader.with_conn_mut(|conn| {
            conn.authorizer(Some(move |ctx: AuthContext<'_>| {
                if matches!(ctx.action, AuthAction::Read { table_name, column_name }
                    if table_name == table && column_name == column)
                {
                    if let Some((writer, send)) = pending.take() {
                        let _ = send.send(writer.execute(update, []));
                    }
                }
                Authorization::Allow
            }))?;
            Ok(())
        })?;
        Ok(done)
    }

    #[test]
    fn scoped_reads_keep_the_same_snapshot_through_ordering_and_pagination() -> Result<()> {
        let path = std::env::temp_dir().join(format!("mastra-read-{}.db", uuid::Uuid::new_v4()));
        let db = Database::new(&path)?;
        db.migrate()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects(id,title) VALUES ('p','Project');
                 INSERT INTO mastra_resources(id,project_id) VALUES ('r','p');
                 INSERT INTO chat_sessions(id,project_id,title) VALUES ('s','p','Original');
                 INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES
                    ('a','s','assistant','first','2026-11-01T00:00:00Z'),
                    ('b','s','assistant','second','2026-11-02T00:00:00Z');",
            )?;
            Ok(())
        })?;

        let threads = || {
            thread_read(
                &db,
                serde_json::from_value(json!({
                    "operation":"list", "resourceId":"r", "perPage":1,
                }))?,
            )
        };
        let done = update_at_record_read(
            &db,
            &path,
            "chat_sessions",
            "title",
            "UPDATE chat_sessions SET title='Revised' WHERE id='s'",
        )?;
        let page = threads()?;
        assert_eq!(done.try_recv()??, 1);
        assert_eq!(page["threads"][0]["title"], "Original");
        assert_eq!(threads()?["threads"][0]["title"], "Revised");

        let messages = || {
            message_read(
                &db,
                serde_json::from_value(json!({
                    "operation":"list", "threadId":"s", "resourceId":"r", "page":1, "perPage":1,
                    "orderBy":{"field":"createdAt","direction":"asc"},
                }))?,
            )
        };
        let done = update_at_record_read(
            &db,
            &path,
            "chat_messages",
            "content",
            "UPDATE chat_messages SET content='revised second' WHERE id='b'",
        )?;
        let page = messages()?;
        assert_eq!(done.try_recv()??, 1);
        assert_eq!(page["messages"][0]["id"], "b");
        assert_eq!(page["messages"][0]["content"]["content"], "second");
        assert_eq!(page["total"], 2);
        assert_eq!(page["page"], 1);
        assert_eq!(page["hasMore"], false);
        assert_eq!(
            messages()?["messages"][0]["content"]["content"],
            "revised second"
        );
        drop(db);
        std::fs::remove_file(path)?;
        Ok(())
    }

    const CREATED: &str = "2026-11-01T00:00:00.000Z";

    fn db() -> Database {
        let db = crate::test_support::current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects(id) VALUES ('p1'), ('p2');
                 INSERT INTO mastra_resources(id,project_id) VALUES ('r1','p1'), ('r2','p2');
                 INSERT INTO chat_sessions (id,project_id,created_at,updated_at) VALUES
                    ('s1','p1','2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z'),
                    ('s2','p1','2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z'),
                    ('s3','p2','2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z'),
                    ('nir1-local-private','p1','2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z');",
            )?;
            Ok(())
        })
        .unwrap();
        db
    }

    #[test]
    fn sql_usize_rejects_negative_integer_values() {
        let conn = Connection::open_in_memory().unwrap();
        assert_eq!(
            conn.query_row("SELECT 3", [], |row| sql_usize(row, 0))
                .unwrap(),
            3
        );
        assert!(conn
            .query_row("SELECT -1", [], |row| sql_usize(row, 0))
            .is_err());
    }

    fn input(id: &str, thread_id: &str, role: &str, content: &str) -> MemoryMessageInput {
        MemoryMessageInput {
            id: id.into(),
            thread_id: thread_id.into(),
            role: role.into(),
            created_at: CREATED.into(),
            content: json!({"format": 2, "content": content, "parts": [{"type":"text", "text":content}]}),
            is_injected: false,
            previously_stored: false,
            observation_cycles: Default::default(),
            expected_seed_digest: None,
        }
    }

    pub(crate) fn start_memory_run(db: &Database, project: &str, session: &str, run: &str) {
        use crate::agent_runs::{start_run, RunRoute, RunStart};
        start_run(
            db,
            &RunStart {
                run_id: run,
                project_id: project,
                chat_session_id: session,
                turn_id: "turn",
                route: RunRoute::Mastra,
                mastra_memory_turn: true,
                origin_user_message_id: "fixture-user",
                origin_assistant_message_id: None,
                model_provider_id: "provider",
                model_id: "model",
                endpoint_hash: "hash",
                execution_owner: "owner",
            },
        )
        .unwrap();
    }

    fn recording_db() -> Database {
        let db = db();
        start_memory_run(&db, "p1", "s1", "s1");
        db
    }

    fn save(db: &Database, run: &str, messages: Vec<MemoryMessageInput>) -> Result<Value> {
        message_write_with_owner(
            db,
            MessageWriteCommand::Save {
                run_id: Some(run.into()),
                turn_id: Some("turn".into()),
                messages,
            },
            Some("owner"),
        )
    }

    mod redaction;

    fn om_record(id: &str, resource_id: &str, thread_id: Option<&str>) -> Value {
        json!({
            "id": id, "resourceId": resource_id, "threadId": thread_id,
            "createdAt": CREATED, "updatedAt": CREATED, "originType": "initial",
            "generationCount": 0, "activeObservations": "memory", "config": {}, "metadata": {}
        })
    }

    #[test]
    fn resource_upsert_metadata_validation_and_working_memory_merge() {
        let clear: ResourceWriteCommand =
            serde_json::from_value(json!({"operation":"update","id":"r1","workingMemory":null}))
                .unwrap();
        assert!(matches!(
            clear,
            ResourceWriteCommand::Update {
                working_memory: Some(None),
                ..
            }
        ));
        let db = db();
        let saved = resource_write(
            &db,
            ResourceWriteCommand::Save {
                id: "r1".into(),
                project_id: "p1".into(),
                working_memory: None,
                metadata: Some(json!({"a":1})),
            },
        )
        .unwrap();
        assert!(saved["createdAt"].as_str().unwrap().ends_with('Z'));
        assert!(saved["updatedAt"].as_str().unwrap().ends_with('Z'));
        resource_write(
            &db,
            ResourceWriteCommand::MergeWorkingMemory {
                project_id: "p1".into(),
                patch: json!({"name":"Ada"}),
            },
        )
        .unwrap();
        resource_write(
            &db,
            ResourceWriteCommand::MergeWorkingMemory {
                project_id: "p1".into(),
                patch: json!({"role":"writer"}),
            },
        )
        .unwrap();
        let row = resource_read(
            &db,
            ResourceReadCommand::Get {
                project_id: "p1".into(),
            },
        )
        .unwrap();
        let working_memory: Value =
            serde_json::from_str(row["workingMemory"].as_str().unwrap()).unwrap();
        assert_eq!(working_memory["name"], "Ada");
        assert_eq!(working_memory["role"], "writer");
        assert_eq!(row["metadata"]["a"], 1);
        assert!(row["createdAt"].as_str().unwrap().ends_with('Z'));
        assert!(row["updatedAt"].as_str().unwrap().ends_with('Z'));
        let error = resource_write(
            &db,
            ResourceWriteCommand::Save {
                id: "replacement-id".into(),
                project_id: "p1".into(),
                working_memory: None,
                metadata: None,
            },
        )
        .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::ScopeMismatch)
        ));
        assert_eq!(resource_read(&db, ResourceReadCommand::Get { project_id: "p1".into() }).unwrap()["id"], "r1");
        let error = resource_write(
            &db,
            ResourceWriteCommand::Save {
                id: "r1".into(),
                project_id: "p1".into(),
                working_memory: None,
                metadata: Some(json!("invalid")),
            },
        )
        .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::InvalidRequest)
        ));
    }

    #[test]
    fn observational_memory_upsert_is_scoped_and_rejects_local_sessions() {
        let db = db();
        let first = om_record("om1", "r1", Some("s1"));
        observational_memory_write(&db, ObservationalMemoryWriteCommand::Save { record: first })
            .unwrap();
        let mut replacement = om_record("om2", "r1", Some("s1"));
        replacement["activeObservations"] = json!("updated");
        let saved = observational_memory_write(
            &db,
            ObservationalMemoryWriteCommand::Save {
                record: replacement,
            },
        )
        .unwrap();
        assert_eq!(saved["id"], "om2");
        assert_eq!(saved["activeObservations"], "updated");
        assert_eq!(
            observational_memory_read(
                &db,
                ObservationalMemoryReadCommand::Get {
                    thread_id: Some("s1".into()),
                    resource_id: "r1".into()
                }
            )
            .unwrap()["id"],
            "om2"
        );
        assert_eq!(
            observational_memory_read(
                &db,
                ObservationalMemoryReadCommand::History {
                    thread_id: Some("s1".into()),
                    resource_id: "r1".into(),
                    limit: None
                }
            )
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
            2
        );
        let err = observational_memory_write(
            &db,
            ObservationalMemoryWriteCommand::Save {
                record: om_record("private", "r1", Some("nir1-local-private")),
            },
        )
        .unwrap_err();
        assert!(matches!(
            err.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::ScopeMismatch)
        ));
        let err = observational_memory_write(
            &db,
            ObservationalMemoryWriteCommand::Save {
                record: om_record("wrong", "r2", Some("s1")),
            },
        )
        .unwrap_err();
        assert!(matches!(
            err.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::ScopeMismatch)
        ));
    }

    #[test]
    fn observational_memory_project_and_session_deletes_cascade() {
        let db = db();
        for (id, thread) in [("thread-om", Some("s1")), ("resource-om", None)] {
            observational_memory_write(
                &db,
                ObservationalMemoryWriteCommand::Save {
                    record: om_record(id, "r1", thread),
                },
            )
            .unwrap();
        }
        db.with_conn(|conn| {
            conn.execute("DELETE FROM chat_sessions WHERE id='s1'", [])?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            observational_memory_read(
                &db,
                ObservationalMemoryReadCommand::Get {
                    thread_id: None,
                    resource_id: "r1".into()
                }
            )
            .unwrap()["id"],
            "resource-om"
        );
        db.with_conn(|conn| {
            conn.execute("DELETE FROM projects WHERE id='p1'", [])?;
            Ok(())
        })
        .unwrap();
        let count: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT count(*) FROM mastra_observational_memory WHERE resource_id='r1'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn sql_has_no_replace_statement() {
        let forbidden = ["re", "place"].concat();
        let sql_is_clean = |source: &str| {
            !source
                .split("#[cfg(test)]")
                .next()
                .unwrap_or(source)
                .to_ascii_lowercase()
                .contains(&forbidden)
        };
        assert!(sql_is_clean(include_str!("mastra_memory.rs")));
        assert!(sql_is_clean(include_str!("chat_typed_writes.rs")));
    }

    #[test]
    fn thread_upsert_keeps_creation_time_and_rejects_cross_project_id() {
        let db = db();
        let save = |resource_id: &str, created_at: &str, title: &str| ThreadInput {
            id: "thread".into(),
            resource_id: resource_id.into(),
            title: Some(title.into()),
            created_at: Some(created_at.into()),
            updated_at: Some(CREATED.into()),
            metadata: None,
        };
        thread_write(
            &db,
            ThreadWriteCommand::Save {
                thread: save("r1", CREATED, "first"),
            },
        )
        .unwrap();
        thread_write(
            &db,
            ThreadWriteCommand::Save {
                thread: save("r1", "2026-11-02T00:00:00Z", "second"),
            },
        )
        .unwrap();
        let created_at: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT created_at FROM chat_sessions WHERE id='thread'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(created_at, CREATED);
        let error = thread_write(
            &db,
            ThreadWriteCommand::Save {
                thread: save("r2", CREATED, "wrong"),
            },
        )
        .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::ScopeMismatch)
        ));
    }

    #[test]
    fn thread_list_uses_id_to_break_created_at_ties_and_excludes_local_sessions() {
        let result = thread_read(
            &db(),
            ThreadReadCommand::List {
                resource_id: "r1".into(),
                page: None,
                per_page: None,
                order_by: None,
                metadata: None,
            },
        )
        .unwrap();
        let ids = result["threads"]
            .as_array()
            .unwrap()
            .iter()
            .map(|thread| thread["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(ids, vec!["s1", "s2"]);
    }

    #[test]
    fn message_save_skips_unsupported_and_injected_messages_and_preserves_identity() {
        let db = recording_db();
        let mut signal = input("signal", "s1", "signal", "skip");
        let mut injected = input("injected", "s1", "user", "skip");
        injected.is_injected = true;
        let result = save(&db, "s1", vec![signal.clone(), injected]).unwrap();
        assert_eq!(result["messages"].as_array().unwrap().len(), 0);
        signal = input("m1", "s1", "user", "first");
        save(&db, "s1", vec![signal]).unwrap();
        save(&db, "s1", vec![input("m1", "s1", "user", "changed")]).unwrap();
        let row: (String, String, String) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT session_id, role, created_at FROM chat_messages WHERE id='m1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?)
            })
            .unwrap();
        assert_eq!(row, ("s1".into(), "user".into(), CREATED.into()));
        let error = save(&db, "s1", vec![input("m1", "s2", "user", "collision")]).unwrap_err();
        assert!(matches!(
            error.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::ScopeMismatch)
        ));
    }

    fn row_metadata(conn: &Connection) -> Result<Value> {
        let raw: Option<String> = conn.query_row(
            "SELECT metadata FROM chat_messages WHERE id = 'm1'",
            [],
            |row| row.get(0),
        )?;
        Ok(serde_json::from_str(raw.as_deref().unwrap_or("null"))?)
    }

    fn patch(content: Value) -> MemoryMessagePatch {
        MemoryMessagePatch {
            id: "m1".into(),
            content: Some(content),
            observation_cycles: Default::default(),
            expected_seed_digest: None,
        }
    }

    fn patch_content(conn: &Connection, content: Value) -> Result<()> {
        patch_message(conn, patch(content))?.expect("message patched");
        Ok(())
    }

    #[test]
    fn same_id_empty_observation_seed_keeps_null_metadata() -> Result<()> {
        let db = recording_db();
        observational_memory_write(
            &db,
            ObservationalMemoryWriteCommand::Save {
                record: om_record("om1", "r1", Some("s1")),
            },
        )?;
        db.with_conn(|conn| {
            let mut seed = input("m1", "s1", "assistant", "");
            seed.content["parts"] = json!([{
                "type": "data-om-observation-start", "data": {"recordId": "om1"}
            }]);
            let saved = write_message(
                conn,
                seed.clone(),
                Some(("s1", "turn")),
                Some("owner"),
                &mut 0,
            )?
            .expect("seed");
            seed.expected_seed_digest =
                Some(saved["observationSeedDigest"].as_str().unwrap().into());
            seed.content["parts"][0]["type"] = json!("data-om-observation-end");
            let end = write_message(conn, seed, None, None, &mut 0)?.expect("end");
            assert_eq!(
                end["content"]["parts"][0]["type"],
                "data-om-observation-end"
            );
            assert!(conn.query_row(
                "SELECT metadata IS NULL FROM chat_messages WHERE id = 'm1'",
                [],
                |row| row.get::<_, bool>(0),
            )?);
            Ok(())
        })
    }

    #[test]
    fn same_id_save_and_patch_do_not_finalize_user_or_system_rows() -> Result<()> {
        for role in ["user", "system"] {
            recording_db().with_conn(|conn| {
                let first = input("m1", "s1", role, "first");
                write_message(conn, first, Some(("s1", "turn")), Some("owner"), &mut 0)?;
                let next = input("m1", "s1", role, "first continued");
                write_message(conn, next.clone(), None, None, &mut 0)?.expect("saved");
                assert_eq!(row_metadata(conn)?, Value::Null);
                patch_content(conn, next.content)?;
                assert_eq!(row_metadata(conn)?, Value::Null);
                Ok(())
            })?;
        }
        Ok(())
    }

    #[test]
    fn same_id_save_merges_metadata_with_matching_body_or_matching_parts() -> Result<()> {
        recording_db().with_conn(|conn| {
            let mut first = input("m1", "s1", "assistant", "answer");
            let original = json!({
                "tool_calls": [{"name": "lookup"}], "citations": ["source"], "revision": 1,
                "stopped": true, "stop_reason": "approval_timeout"
            });
            first.content["metadata"] = original.clone();
            write_message(conn, first, Some(("s1", "turn")), Some("owner"), &mut 0)?;
            assert_eq!(row_metadata(conn)?, original);

            let mut next = input("m1", "s1", "assistant", "answer");
            next.content["metadata"] = json!({"revision": 2, "resuming": true});
            write_message(conn, next, None, None, &mut 0)?;
            let expected = json!({
                "tool_calls": [{"name": "lookup"}], "citations": ["source"],
                "revision": 2, "finalized": true
            });
            let mut interrupted = expected.clone();
            interrupted["stopped"] = json!(true);
            interrupted["stop_reason"] = json!("approval_timeout");
            interrupted["resuming"] = json!(true);
            assert_eq!(row_metadata(conn)?, interrupted);
            let mut replay = input("m1", "s1", "assistant", "answer");
            replay.content["metadata"] = interrupted.clone();
            write_message(conn, replay, None, None, &mut 0)?.expect("metadata replay");
            assert_eq!(row_metadata(conn)?, interrupted);
            let extended = input("m1", "s1", "assistant", "answer continued");
            write_message(conn, extended, None, None, &mut 0)?.expect("matching parts allow save");
            assert_eq!(row_metadata(conn)?, expected);
            Ok(())
        })
    }

    #[test]
    fn same_id_patch_merges_metadata_and_preserves_marks_until_body_grows() -> Result<()> {
        recording_db().with_conn(|conn| {
            let mut first = input("m1", "s1", "assistant", "answer");
            first.content["metadata"] =
                json!({"citations": ["source"], "stopped": true, "resuming": true});
            write_message(conn, first, Some(("s1", "turn")), Some("owner"), &mut 0)?;
            let mut content = input("m1", "s1", "assistant", "answer").content;
            content["metadata"] = json!({
                "tool_calls": [{"name": "lookup"}], "stop_reason": "approval_timeout"
            });
            patch_content(conn, content)?;
            let interrupted = json!({
                "citations": ["source"], "tool_calls": [{"name": "lookup"}], "finalized": true,
                "stopped": true, "resuming": true, "stop_reason": "approval_timeout"
            });
            assert_eq!(row_metadata(conn)?, interrupted);
            patch_content(conn, input("m1", "s1", "assistant", "answer").content)?;
            assert_eq!(row_metadata(conn)?, interrupted);
            patch_content(
                conn,
                input("m1", "s1", "assistant", "answer continued").content,
            )?;
            assert_eq!(
                row_metadata(conn)?,
                json!({
                    "citations": ["source"], "tool_calls": [{"name": "lookup"}], "finalized": true
                })
            );
            Ok(())
        })
    }

    #[test]
    fn same_id_finalized_alone_keeps_interruption_marks() -> Result<()> {
        recording_db().with_conn(|conn| {
            let mut first = input("m1", "s1", "assistant", "answer");
            first.content["metadata"] = json!({
                "stopped": true, "stop_reason": "approval_timeout", "resuming": true
            });
            write_message(conn, first, Some(("s1", "turn")), Some("owner"), &mut 0)?;
            let mut next = input("m1", "s1", "assistant", "answer");
            next.content["metadata"] = json!({"finalized": true});
            let expected = json!({
                "stopped": true, "stop_reason": "approval_timeout", "resuming": true,
                "finalized": true
            });
            write_message(conn, next.clone(), None, None, &mut 0)?.expect("saved");
            assert_eq!(row_metadata(conn)?, expected);
            patch_content(conn, next.content)?;
            assert_eq!(row_metadata(conn)?, expected);
            Ok(())
        })
    }

    #[test]
    fn same_id_save_clears_marks_only_with_explicit_completion_for_unchanged_body() -> Result<()> {
        recording_db().with_conn(|conn| {
            let mut first = input("m1", "s1", "assistant", "answer");
            first.content["metadata"] = json!({
                "stopped": true, "stop_reason": "approval_timeout", "resuming": true
            });
            write_message(conn, first, Some(("s1", "turn")), Some("owner"), &mut 0)?;
            let next = input("m1", "s1", "assistant", "answer");
            write_message(conn, next.clone(), None, None, &mut 0)?.expect("saved");
            assert_eq!(
                row_metadata(conn)?,
                json!({
                    "stopped": true, "stop_reason": "approval_timeout", "resuming": true,
                    "finalized": true
                })
            );
            let saved =
                write_message_with_completion(conn, next.clone(), None, None, &mut 0, true)?
                    .expect("completed");
            assert_eq!(saved["content"], next.content);
            assert_eq!(row_metadata(conn)?, json!({"finalized": true}));
            Ok(())
        })
    }

    fn completion_recording_db() -> Result<Database> {
        use crate::agent_runs::{start_run, RunRoute, RunStart};

        let db = db();
        start_run(
            &db,
            &RunStart {
                run_id: "s1",
                project_id: "p1",
                chat_session_id: "s1",
                turn_id: "turn",
                route: RunRoute::Mastra,
                mastra_memory_turn: true,
                origin_user_message_id: "origin-user",
                origin_assistant_message_id: None,
                model_provider_id: "provider",
                model_id: "model",
                endpoint_hash: "hash",
                execution_owner: "owner",
            },
        )?;
        Ok(db)
    }

    #[test]
    fn same_id_completion_on_author_body_clears_marks() -> Result<()> {
        completion_recording_db()?.with_conn(|conn| {
            let mut first = input("m1", "s1", "assistant", "author edit");
            let interrupted = json!({
                "stopped": true, "stop_reason": "approval_timeout", "resuming": true
            });
            first.content["metadata"] = interrupted.clone();
            write_message(conn, first, Some(("s1", "turn")), Some("owner"), &mut 0)?
                .expect("saved");
            conn.execute(
                "DELETE FROM mastra_message_parts WHERE message_id = 'm1'",
                [],
            )?;
            assert_eq!(stored_parts_text(conn, "m1")?, None);
            assert_eq!(row_metadata(conn)?, interrupted);

            let next = input("m1", "s1", "assistant", "different reply");
            write_message_with_completion(conn, next, None, None, &mut 0, true)?
                .expect("completed");
            let body: String = conn.query_row(
                "SELECT content FROM chat_messages WHERE id = 'm1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(body, "author edit");
            assert_eq!(row_metadata(conn)?, json!({"finalized": true}));
            Ok(())
        })
    }

    #[test]
    fn same_id_replacement_keeps_marks_and_explicit_completion_keeps_other_reasons() -> Result<()> {
        recording_db().with_conn(|conn| {
            let mut first = input("m1", "s1", "assistant", "answer");
            first.content["metadata"] = json!({"stop_reason": "other", "resuming": true});
            write_message(conn, first, Some(("s1", "turn")), Some("owner"), &mut 0)?;
            let mut next = input("m1", "s1", "assistant", "different reply");
            write_message(conn, next.clone(), None, None, &mut 0)?.expect("replacement");
            assert_eq!(row_metadata(conn)?["resuming"], true);
            next.content["metadata"] = row_metadata(conn)?;
            patch_message_with_completion(conn, patch(next.content), true)?.expect("completed");
            assert_eq!(
                row_metadata(conn)?,
                json!({"stop_reason": "other", "finalized": true})
            );
            Ok(())
        })
    }

    #[test]
    fn same_id_save_and_patch_preserve_author_stop_marks() -> Result<()> {
        recording_db().with_conn(|conn| {
            let mut first = input("m1", "s1", "assistant", "answer");
            first.content["metadata"] = json!({"stopped": true, "stop_reason": "cancelled"});
            write_message(conn, first, Some(("s1", "turn")), Some("owner"), &mut 0)?;
            let mut next = input("m1", "s1", "assistant", "answer");
            next.content["metadata"] = json!({
                "stopped": false, "stop_reason": "approval_timeout", "resuming": true,
                "finalized": true, "citations": ["source"]
            });
            write_message(conn, next.clone(), None, None, &mut 0)?;
            let expected =
                json!({"stopped": true, "stop_reason": "cancelled", "citations": ["source"]});
            assert_eq!(row_metadata(conn)?, expected);
            patch_content(conn, next.content.clone())?;
            assert_eq!(row_metadata(conn)?, expected);
            write_message_with_completion(conn, next.clone(), None, None, &mut 0, true)?
                .expect("saved");
            assert_eq!(row_metadata(conn)?, expected);
            patch_message_with_completion(conn, patch(next.content), true)?.expect("patched");
            assert_eq!(row_metadata(conn)?, expected);
            Ok(())
        })
    }

    #[test]
    fn same_id_save_and_patch_still_reject_non_object_metadata() -> Result<()> {
        recording_db().with_conn(|conn| {
            let mut message = input("m1", "s1", "assistant", "answer");
            write_message(
                conn,
                message.clone(),
                Some(("s1", "turn")),
                Some("owner"),
                &mut 0,
            )?;
            message.content["metadata"] = json!([]);
            for error in [
                write_message(conn, message.clone(), None, None, &mut 0).unwrap_err(),
                patch_content(conn, message.content).unwrap_err(),
            ] {
                assert_eq!(
                    error.downcast_ref::<MemoryRefusal>(),
                    Some(&MemoryRefusal::InvalidRequest)
                );
            }
            assert_eq!(row_metadata(conn)?, Value::Null);
            Ok(())
        })
    }

    #[test]
    fn captured_message_save_updates_parts_without_changing_body() {
        let db = recording_db();
        save(&db, "s1", vec![input("captured", "s1", "user", "original")]).unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO nir1_generation_message_versions(id,project_id,session_id,message_id,origin,body_digest,created_at_ms) VALUES ('version-captured','p1','s1','captured','human','sha256:test',1)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        save(
            &db,
            "s1",
            vec![input("captured", "s1", "user", "replacement")],
        )
        .unwrap();
        let values: (String, String) = db.with_conn(|conn| Ok(conn.query_row(
            "SELECT m.content, p.parts_json FROM chat_messages m JOIN mastra_message_parts p ON p.message_id=m.id WHERE m.id='captured'",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        )?)).unwrap();
        assert_eq!(values.0, "original");
        assert!(values.1.contains("replacement"));
    }

    #[test]
    fn unfiltered_context_window_reads_body_and_parts_only_for_returned_messages() -> Result<()> {
        use rusqlite::functions::FunctionFlags;
        use std::sync::{Arc, Mutex};

        let db = db();
        let reads = Arc::new(Mutex::new(Vec::new()));
        db.with_conn(|conn| {
            conn.execute_batch(
                "WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<255)
                 INSERT INTO chat_messages(id,session_id,role,content,created_at)
                 SELECT printf('m%04d',i),'s1','assistant','body','2026-11-01T00:00:00Z' FROM seq;
                 INSERT INTO mastra_message_parts(message_id,parts_json)
                 SELECT id,json_object('format',2,'parts',json_array(json_object('type','text','text',content)))
                 FROM chat_messages;",
            )?;
            let reads = Arc::clone(&reads);
            conn.create_scalar_function(
                "record_message_read",
                3,
                FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_INNOCUOUS,
                move |ctx| {
                    let key = (ctx.get::<String>(0)?, ctx.get::<String>(1)?);
                    reads.lock().unwrap().push(key);
                    ctx.get::<String>(2)
                },
            )?;
            // SQLite evaluates the recording function only when a payload column is read.
            conn.execute_batch(
                "CREATE TEMP VIEW chat_messages AS
                 SELECT id,session_id,role,record_message_read('body',id,content) AS content,metadata,created_at
                 FROM main.chat_messages;
                 CREATE TEMP VIEW mastra_message_parts AS
                 SELECT message_id,record_message_read('parts',message_id,parts_json) AS parts_json
                 FROM main.mastra_message_parts;",
            )?;
            Ok(())
        })?;
        let result = message_read(
            &db,
            serde_json::from_value(json!({
                "operation":"list", "threadId":"s1", "perPage":2,
                "include":[{"id":"m0128","withPreviousMessages":1,"withNextMessages":1}],
            }))?,
        )?;
        let expected = ["m0000", "m0001", "m0127", "m0128", "m0129"];
        let ids: Vec<_> = result["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, expected);
        let mut actual_reads = reads.lock().unwrap().clone();
        actual_reads.sort();
        let expected_reads: Vec<_> = ["body", "parts"]
            .iter()
            .flat_map(|column| expected.map(|id| (column.to_string(), id.to_string())))
            .collect();
        assert_eq!(actual_reads, expected_reads);
        assert_eq!(result["total"], 256);
        Ok(())
    }

    #[test]
    fn message_reads_tie_break_by_id_and_never_expose_local_sessions() {
        let db = recording_db();
        db.with_conn(|conn| { conn.execute("INSERT INTO chat_messages (id,session_id,role,content,created_at) VALUES ('private','nir1-local-private','user','secret',?1)", [CREATED])?; Ok(()) }).unwrap();
        save(
            &db,
            "s1",
            vec![
                input("z", "s1", "assistant", "z"),
                input("a", "s1", "assistant", "a"),
            ],
        )
        .unwrap();
        let result = message_read(
            &db,
            MessageReadCommand::List {
                thread_id: IdList::One("s1".into()),
                resource_id: None,
                include: Vec::new(),
                page: None,
                per_page: None,
                order_by: None,
                date_range: None,
                metadata: None,
            },
        )
        .unwrap();
        let ids = result["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(ids, vec!["a", "z"]);
        assert!(message_read(
            &db,
            MessageReadCommand::ById {
                message_ids: vec!["private".into()]
            }
        )
        .unwrap()["messages"]
            .as_array()
            .unwrap()
            .is_empty());
        let collision =
            save(&db, "s1", vec![input("private", "s1", "user", "overwrite")]).unwrap_err();
        assert!(matches!(
            collision.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::ScopeMismatch)
        ));
        let error = save(
            &db,
            "s1",
            vec![input("private", "nir1-local-private", "user", "no")],
        )
        .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::ScopeMismatch)
        ));
    }

    #[test]
    fn turn_history_preserves_healthy_rows_and_only_marks_failures_in_its_window() {
        let db = db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES
                 ('older','s1','user',x'ff','2025-12-31T19:00:00-05:00'),
                 ('b','s1','user','b','2026-01-01T02:00:00+01:00'),
                 ('c','s1','assistant','c','2026-01-01 01:00:00');",
            )?;
            Ok(())
        })
        .unwrap();
        let read = |project: &str, thread: &str, resource: &str, page, per_page| {
            message_read(
                &db,
                MessageReadCommand::TurnHistory {
                    project_id: project.to_owned(),
                    thread_id: thread.to_owned(),
                    resource_id: resource.to_owned(),
                    page,
                    per_page,
                },
            )
        };
        let newest = read("p1", "s1", "r1", 0, 2).unwrap();
        assert_eq!(newest["messages"][0]["id"], "c");
        assert_eq!(newest["messages"][1]["id"], "b");
        assert_eq!(newest["total"], 3);
        assert_eq!(newest["hasMore"], true);
        assert!(newest.get("historyUnavailable").is_none());
        let all = read("p1", "s1", "r1", 0, 3).unwrap();
        assert_eq!(all["messages"], newest["messages"]);
        assert_eq!(all["historyUnavailable"], true);
        let tail = read("p1", "s1", "r1", 1, 2).unwrap();
        assert_eq!(tail["messages"], json!([]));
        assert_eq!(tail["historyUnavailable"], true);
        assert_eq!(tail["hasMore"], false);
        for (thread, resource) in [
            ("s1", "r2"),
            ("missing", "r1"),
            ("nir1-local-private", "r1"),
        ] {
            assert!(matches!(
                read("p1", thread, resource, 0, 2)
                    .unwrap_err()
                    .downcast_ref(),
                Some(MemoryRefusal::ScopeMismatch)
            ));
        }
        // This pair belongs together, but not to the accepted turn's project.
        assert!(read("p2", "s3", "r2", 0, 2).is_ok());
        assert!(matches!(
            read("p1", "s3", "r2", 0, 2).unwrap_err().downcast_ref(),
            Some(MemoryRefusal::ScopeMismatch)
        ));
    }

    #[test]
    fn delete_messages_groups_ids_and_refuses_pending_generation_atomically() {
        let db = recording_db();
        start_memory_run(&db, "p1", "s2", "s2");
        save(&db, "s1", vec![input("m1", "s1", "user", "one")]).unwrap();
        save(&db, "s2", vec![input("m2", "s2", "user", "two")]).unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO nir1_generation_attempts(id,project_id,session_id,binding_json,payload_digest,input_digest,created_at_ms,expires_at_ms) VALUES ('attempt-s2','p1','s2','{}','payload','input',1,2)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let error = message_delete(
            &db,
            MessageDeleteRequest {
                message_ids: vec!["m1".into(), "m2".into()],
            },
        )
        .unwrap_err();
        assert!(error
            .to_string()
            .starts_with("CHAT_WRITE_REFUSED:generation-pending"));
        let remaining: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row("SELECT count(*) FROM chat_messages", [], |row| row.get(0))?)
            })
            .unwrap();
        assert_eq!(remaining, 2);
        db.with_conn(|conn| {
            conn.execute("UPDATE nir1_generation_attempts SET terminal_json='{}',terminal_digest='terminal',completed_at_ms=2", [])?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            message_delete(
                &db,
                MessageDeleteRequest {
                    message_ids: vec!["m1".into(), "m2".into()]
                }
            )
            .unwrap()["deleted"],
            2
        );
    }

    #[test]
    fn separate_wal_writer_contends_with_observation_and_vector_transactions() -> Result<()> {
        let dir =
            std::env::temp_dir().join(format!("grimodex-mastra-wal-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir)?;
        let path = dir.join("workspace.db");
        let memory = Database::new(&path)?;
        memory.migrate()?;
        let foreground = Database::new(&path)?;
        memory.with_conn(|conn| {
            let mode: String = conn.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
            assert_eq!(mode, "wal");
            // Only this fixture fails immediately when the other connection holds its lock.
            conn.busy_timeout(std::time::Duration::ZERO)?;
            conn.execute_batch(
                "INSERT INTO projects(id) VALUES ('p');
                 INSERT INTO mastra_resources(id,project_id) VALUES ('r','p');
                 INSERT INTO chat_sessions(id,project_id) VALUES ('s','p');
                 INSERT INTO chat_messages(id,session_id,role,content) VALUES
                   ('kept','s','assistant','one'), ('removed','s','assistant','two');",
            )?;
            Ok(())
        })?;
        vector_create_index(&memory, "p:memory", 2)?;
        let save_om = || {
            observational_memory_write(
                &memory,
                ObservationalMemoryWriteCommand::Save {
                    record: om_record("observation", "r", Some("s")),
                },
            )
        };
        let save_vectors = |revision| {
            let batch = ["kept", "removed"].map(|id| MemoryVectorInput {
                id: format!("v-{id}"),
                vector: vec![1.0, 0.0],
                metadata: Some(json!({"revision": revision})),
                message_id: id.into(),
                project_id: "p".into(),
            });
            vector_upsert(&memory, "p:memory", &batch)
        };
        let assert_busy = |error: anyhow::Error| {
            assert_eq!(
                error
                    .downcast_ref::<rusqlite::Error>()
                    .and_then(|e| e.sqlite_error())
                    .map(|e| e.extended_code),
                Some(rusqlite::ffi::SQLITE_BUSY),
                "{error:#}",
            );
        };
        // The open foreground transaction itself synchronizes the two connections.
        // No scheduling delay is needed to hit the typed writers' BEGIN IMMEDIATE.
        foreground.with_conn_mut(|conn| {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            assert_eq!(
                tx.execute("DELETE FROM chat_messages WHERE id='removed'", [])?,
                1
            );
            assert_busy(save_om().unwrap_err());
            assert_busy(save_vectors(1).unwrap_err());
            let rows: (i64, i64) = tx.query_row(
                "SELECT (SELECT count(*) FROM mastra_observational_memory),
                        (SELECT count(*) FROM mastra_memory_vectors)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(rows, (0, 0));
            tx.rollback()?;
            Ok(())
        })?;

        // Retrying the same IDs after rollback must commit just one copy.
        for _ in 0..2 {
            save_om()?;
            assert_eq!(save_vectors(1)?, ["v-kept", "v-removed"]);
        }
        foreground.with_conn_mut(|conn| {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let rows: (String, i64, i64) = tx.query_row(
                "SELECT active_observations, (SELECT count(*) FROM mastra_observational_memory),
                        (SELECT count(*) FROM mastra_memory_vectors)
                 FROM mastra_observational_memory WHERE id='observation' AND resource_id='r' AND thread_id='s'",
                [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(rows, ("memory".into(), 1, 2));
            assert_eq!(tx.execute("DELETE FROM chat_messages WHERE id='removed'", [])?, 1);
            assert_busy(save_vectors(2).unwrap_err());
            tx.commit()?;
            Ok(())
        })?;

        // The deleted message makes the second item stale. The first update
        // must roll back with it, even though the first message still exists.
        assert_eq!(
            save_vectors(2).unwrap_err().downcast_ref::<MemoryRefusal>(),
            Some(&MemoryRefusal::ScopeMismatch),
        );
        memory.with_conn(|conn| {
            assert!(conn.is_autocommit(), "failed batch left its transaction open");
            // Inspect the table directly; vector_query's join would hide orphans.
            let mut stmt = conn.prepare(
                "SELECT id, message_id, json_extract(metadata_json, '$.revision') FROM mastra_memory_vectors",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(rows, [("v-kept".into(), "kept".into(), 1)]);
            assert!(!conn.prepare("PRAGMA foreign_key_check")?.exists([])?);
            Ok(())
        })?;
        drop(foreground);
        drop(memory);
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn vector_index_dimension_query_cascade_and_bulk_delete() {
        let db = db();
        db.with_conn(|conn| {
            conn.execute("INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES ('vm1','s1','assistant','a',?1),('vm2','s1','assistant','b',?1)", [CREATED])?;
            Ok(())
        }).unwrap();
        vector_create_index(&db, "memory", 2).unwrap();
        assert!(vector_upsert(
            &db,
            "memory",
            &[MemoryVectorInput {
                id: "bad".into(),
                vector: vec![1.0],
                metadata: None,
                message_id: "vm1".into(),
                project_id: "p1".into(),
            }]
        )
        .is_err());
        vector_upsert(
            &db,
            "memory",
            &[
                MemoryVectorInput {
                    id: "v1".into(),
                    vector: vec![1.0, 0.0],
                    metadata: Some(json!({"tag":"a"})),
                    message_id: "vm1".into(),
                    project_id: "p1".into(),
                },
                MemoryVectorInput {
                    id: "v2".into(),
                    vector: vec![0.0, 1.0],
                    metadata: None,
                    message_id: "vm2".into(),
                    project_id: "p1".into(),
                },
            ],
        )
        .unwrap();
        let results = vector_query(&db, "memory", &[0.9, 0.1], 2, None).unwrap();
        assert_eq!(results[0].id, "v1");
        let wrong_project = vector_upsert(
            &db,
            "memory",
            &[MemoryVectorInput {
                id: "cross-project".into(),
                vector: vec![1.0, 0.0],
                metadata: None,
                message_id: "vm1".into(),
                project_id: "p2".into(),
            }],
        )
        .unwrap_err();
        assert!(matches!(
            wrong_project.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::ScopeMismatch)
        ));
        assert!(vector_create_index(&db, "memory", 3).is_err());
        db.with_conn(|conn| {
            conn.execute("DELETE FROM chat_messages WHERE id='vm1'", [])?;
            Ok(())
        })
        .unwrap();
        assert_eq!(vector_describe_index(&db, "memory").unwrap()["count"], 1);
        vector_delete_many_request(
            &db,
            "memory",
            MemoryVectorDeleteManyRequest::MessageIds {
                message_ids: vec!["vm2".into()],
            },
        )
        .unwrap();
        assert_eq!(vector_describe_index(&db, "memory").unwrap()["count"], 0);
        vector_delete_many(&db, "memory", &["v2".into()]).unwrap();
        assert_eq!(vector_describe_index(&db, "memory").unwrap()["count"], 0);
        assert_eq!(vector_list_indexes(&db).unwrap(), vec!["memory"]);
    }

    #[test]
    fn vector_upsert_refuses_local_messages_and_query_hides_existing_vectors() {
        let db = db();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES ('local-message','nir1-local-private','assistant','private',?1)",
                [CREATED],
            )?;
            Ok(())
        })
        .unwrap();
        vector_create_index(&db, "memory", 2).unwrap();
        let error = vector_upsert(
            &db,
            "memory",
            &[MemoryVectorInput {
                id: "local-vector".into(),
                vector: vec![1.0, 0.0],
                metadata: None,
                message_id: "local-message".into(),
                project_id: "p1".into(),
            }],
        )
        .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<MemoryRefusal>(),
            Some(MemoryRefusal::ScopeMismatch)
        ));

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO mastra_memory_vectors(index_name,id,vector,metadata_json,message_id) VALUES ('memory','legacy-local',?1,'{}','local-message')",
                [vector_blob(&[1.0, 0.0])],
            )?;
            Ok(())
        })
        .unwrap();
        assert!(vector_query(&db, "memory", &[1.0, 0.0], 10, None)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn vector_query_breaks_score_ties_by_id_and_handles_zero_vectors() {
        let db = db();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES ('vector-message','s1','assistant','body',?1)",
                [CREATED],
            )?;
            Ok(())
        })
        .unwrap();
        vector_create_index(&db, "memory", 2).unwrap();
        vector_upsert(
            &db,
            "memory",
            &[
                MemoryVectorInput { id: "v-b".into(), vector: vec![1.0, 0.0], metadata: None, message_id: "vector-message".into(), project_id: "p1".into() },
                MemoryVectorInput { id: "v-a".into(), vector: vec![1.0, 0.0], metadata: None, message_id: "vector-message".into(), project_id: "p1".into() },
                MemoryVectorInput { id: "v-zero".into(), vector: vec![0.0, 0.0], metadata: None, message_id: "vector-message".into(), project_id: "p1".into() },
            ],
        )
        .unwrap();

        let tied = vector_query(&db, "memory", &[1.0, 0.0], 3, None).unwrap();
        assert_eq!(tied.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(), ["v-a", "v-b", "v-zero"]);
        assert_eq!(tied[2].score, 0.0);
        let zero_query = vector_query(&db, "memory", &[0.0, 0.0], 3, None).unwrap();
        assert!(zero_query.iter().all(|row| row.score == 0.0));
        assert_eq!(zero_query[0].id, "v-a");
    }
}
