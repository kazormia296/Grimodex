//! 送信時の言及を、封印した写しの UTF-16 位置にだけ適用する。
use super::repository::{load_current_completed_chronicle_artifact_payload, SENT_MENTIONS};
use anyhow::{ensure, Result};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

const INVALID: &str = "NEX_CHRONICLE_RESUME_ARTIFACT_INCONSISTENT: invalid sent mentions";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Payload {
    mentions: Vec<Mention>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Mention {
    stage_execution_id: String,
    document_ref: String,
    start: usize,
    end: usize,
    text: String,
}

struct Span {
    end: usize,
    original: String,
}

type Changes = HashMap<String, HashMap<usize, String>>;
type Stage = HashMap<String, Changes>;

#[derive(Default)]
pub(super) struct SentMentions {
    documents: HashMap<String, BTreeMap<usize, Span>>,
    observation: Option<Stage>,
    synthesis: Option<Stage>,
    empty_windows: HashSet<String>,
}

pub(super) fn blank(text: &str) -> bool {
    text.chars()
        .all(|c| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

impl SentMentions {
    pub(super) fn load(conn: &Connection, run: &str) -> Result<Self> {
        // LEFT JOIN で別の段、古い試行、所有者のない行も検査対象に残す。
        let mut stmt = conn.prepare("SELECT t.task_kind, a.id, f.task_id, f.payload_storage, f.payload_ref IS NULL
            FROM narrative_extraction_artifacts f
            LEFT JOIN narrative_extraction_tasks t ON t.run_id=f.run_id AND t.id=f.task_id AND t.status='completed'
            LEFT JOIN narrative_extraction_attempts a ON a.task_id=t.id AND a.id=f.attempt_id
                AND a.attempt_number=t.attempt_count AND a.status='completed'
            WHERE f.run_id=?1 AND f.artifact_kind=?2")?;
        let mut rows = stmt.query(params![run, SENT_MENTIONS])?;
        let mut sent = Self::default();
        while let Some(row) = rows.next()? {
            let task = row
                .get::<_, Option<String>>(0)?
                .ok_or_else(|| anyhow::anyhow!(INVALID))?;
            let attempt = row
                .get::<_, Option<String>>(1)?
                .ok_or_else(|| anyhow::anyhow!(INVALID))?;
            let task_id: String = row.get(2)?;
            ensure!(
                row.get::<_, String>(3)? == "inline-json" && row.get::<_, bool>(4)?,
                INVALID
            );
            let observation = match task.as_str() {
                "chronicle.observe-events@1" => true,
                "chronicle.synthesize-event@1" => false,
                _ => anyhow::bail!(INVALID),
            };
            let payload =
                load_current_completed_chronicle_artifact_payload(conn, run, &task, SENT_MENTIONS)
                    .map_err(|_| anyhow::anyhow!(INVALID))?;
            if sent.observation.is_none() && sent.synthesis.is_none() {
                let snapshot = load_current_completed_chronicle_artifact_payload(
                    conn,
                    run,
                    "source.snapshot@1",
                    "source.snapshot@1",
                )?;
                sent.project(&snapshot)?;
            }
            let mut receipts = conn.prepare("SELECT r.stage_execution_id, r.terminal_status='skipped', EXISTS (
                SELECT 1 FROM ai_audit_events e WHERE e.scope_id='project:' || r.project_id AND e.project_id=r.project_id
                    AND e.operation_id=r.run_id || ':' || r.task_id || ':' || r.attempt_id
                    AND e.execution_id=r.stage_execution_id AND e.event_type='execution.skipped'
                    AND json_extract(e.payload,'$.metadata.chronicleStage.stageExecutionReceiptDigest')=r.receipt_digest
                    AND json_extract(e.payload,'$.reason')='narrative-observation-preflight-empty')
                FROM narrative_extraction_stage_receipts r WHERE r.run_id=?1 AND r.task_id=?2 AND r.attempt_id=?3")?;
            let mut executions = HashSet::new();
            let mut records = receipts.query(params![run, task_id, attempt])?;
            while let Some(record) = records.next()? {
                let id: String = record.get(0)?;
                if record.get::<_, bool>(1)? {
                    if !observation || !record.get::<_, bool>(2)? {
                        continue;
                    }
                    sent.empty_windows.insert(id.clone());
                }
                executions.insert(id);
            }
            let changes = sent.parse(payload, &executions)?;
            let slot = if observation {
                &mut sent.observation
            } else {
                &mut sent.synthesis
            };
            ensure!(slot.replace(changes).is_none(), INVALID);
        }
        Ok(sent)
    }

    fn project(&mut self, snapshot: &Value) -> Result<()> {
        let invalid = || anyhow::anyhow!(INVALID);
        for doc in snapshot["snapshot"]["documents"]
            .as_array()
            .ok_or_else(invalid)?
        {
            let canonical = &doc["canonical"];
            let units: Vec<_> = canonical["text"]
                .as_str()
                .ok_or_else(invalid)?
                .encode_utf16()
                .collect();
            let mut spans = BTreeMap::new();
            let mut previous = 0;
            for s in canonical["projection"]["segments"]
                .as_array()
                .ok_or_else(invalid)?
            {
                if s["nodeType"] != "mention" {
                    continue;
                }
                let start = s["canonicalStart"].as_u64().ok_or_else(invalid)? as usize;
                let end = s["canonicalEnd"].as_u64().ok_or_else(invalid)? as usize;
                ensure!(
                    s["kind"] == "atomic" && previous <= start && start < end && end <= units.len(),
                    INVALID
                );
                let original = String::from_utf16(&units[start..end])?;
                spans.insert(start, Span { end, original });
                previous = end;
            }
            let key = doc["ref"].as_str().ok_or_else(invalid)?;
            ensure!(self.documents.insert(key.into(), spans).is_none(), INVALID);
        }
        Ok(())
    }

    fn parse(&self, payload: Value, executions: &HashSet<String>) -> Result<Stage> {
        ensure!(
            payload["mentions"]
                .as_array()
                .is_some_and(|rows| rows.iter().all(Value::is_object)),
            INVALID
        );
        let payload: Payload =
            serde_json::from_value(payload).map_err(|_| anyhow::anyhow!(INVALID))?;
        let mut stage = Stage::new();
        for m in payload.mentions {
            let span = self
                .documents
                .get(&m.document_ref)
                .and_then(|d| d.get(&m.start))
                .ok_or_else(|| anyhow::anyhow!(INVALID))?;
            ensure!(
                span.end == m.end
                    && span.original != m.text
                    && executions.contains(&m.stage_execution_id)
                    && (m.text.is_empty() || !self.allows_skip(&m.stage_execution_id)),
                INVALID
            );
            ensure!(
                m.text.is_empty()
                    || m.text
                        .strip_prefix('@')
                        .is_some_and(|name| name.chars().count() <= 256
                            && !name.chars().any(char::is_control)),
                INVALID
            );
            let changes = stage
                .entry(m.stage_execution_id)
                .or_default()
                .entry(m.document_ref)
                .or_default();
            ensure!(changes.insert(m.start, m.text).is_none(), INVALID);
        }
        Ok(stage)
    }

    pub(super) fn allows_skip(&self, id: &str) -> bool {
        self.empty_windows.contains(id)
    }

    pub(super) fn request(&self, synthesis: bool, id: &str) -> Request<'_> {
        let stage = if synthesis {
            &self.synthesis
        } else {
            &self.observation
        };
        Request {
            projection: stage.as_ref().map(|_| self),
            changes: stage.as_ref().and_then(|s| s.get(id)),
            used: HashSet::new(),
        }
    }
}

pub(super) struct Request<'a> {
    projection: Option<&'a SentMentions>,
    changes: Option<&'a Changes>,
    used: HashSet<(&'a str, usize)>,
}

impl Request<'_> {
    pub(super) fn render(&mut self, document: &str, start: usize, content: &str) -> Result<String> {
        let Some(sent) = self.projection else {
            return Ok(content.into());
        };
        let (key, spans) = sent
            .documents
            .get_key_value(document)
            .ok_or_else(|| anyhow::anyhow!(INVALID))?;
        let units: Vec<_> = content.encode_utf16().collect();
        let end = start + units.len();
        let first = spans
            .range(..=start)
            .next_back()
            .map_or(start, |(&pos, _)| pos);
        let mut cursor = start;
        let mut result = String::new();
        for (&pos, span) in spans.range(first..end) {
            if span.end <= start {
                continue;
            }
            if pos >= start {
                result.push_str(&String::from_utf16(&units[cursor - start..pos - start])?);
                if let Some(text) = self
                    .changes
                    .and_then(|c| c.get(key))
                    .and_then(|d| d.get(&pos))
                {
                    self.used.insert((key, pos));
                    result.push_str(text);
                } else {
                    result.push_str(&span.original);
                }
            }
            cursor = span.end.min(end);
        }
        result.push_str(&String::from_utf16(&units[cursor - start..])?);
        Ok(result)
    }

    pub(super) fn finish(self) -> Result<()> {
        if let Some(changes) = self.changes {
            ensure!(
                changes.values().map(HashMap::len).sum::<usize>() == self.used.len(),
                INVALID
            );
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "sent_mentions_tests.rs"]
mod tests;
