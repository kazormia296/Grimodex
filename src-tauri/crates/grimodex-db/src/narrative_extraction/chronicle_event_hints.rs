use std::collections::{HashMap, HashSet};

use grimodex_core::narrative_ir::CHRONICLE_EVENT_PROPOSAL_KIND;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;

use super::chronicle_duplicate_recheck::normalize_title;
use super::models::AppendDecisionPayload;
use super::scene_proposals::{applied_proposals, evidence_entries, SCENE_SOURCE_PREFIX};

const QUOTE_IMPORT_LIMIT: i64 = 2_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChronicleEventHint {
    pub event_id: String,
    pub reasons: Vec<&'static str>,
}

// Contributions index Applications by project, once per touched field. Deduplicate
// before looking up Applications by primary key. Only quote extraction is bounded:
// titles and the exclusion of an event's own proposals need every origin.
const EVENTS_SQL: &str = "
WITH eligible AS MATERIALIZED (
    SELECT a.id, a.created_at, a.applied_entity_id AS event_id,
           a.proposal_id, a.revision_id, s.run_id
      FROM (SELECT DISTINCT application_id FROM narrative_application_contributions
             WHERE project_id = ?1) ids
      CROSS JOIN narrative_proposal_applications a ON a.id = ids.application_id
      CROSS JOIN narrative_apply_commits c ON c.id = a.commit_id AND c.project_id = ?1
      CROSS JOIN narrative_proposals p ON p.id = a.proposal_id
      CROSS JOIN narrative_proposal_sets s ON s.id = p.proposal_set_id AND s.project_id = c.project_id
           AND (c.proposal_set_id IS NULL OR c.proposal_set_id = s.id)
     WHERE a.application_kind = 'normal' AND a.applied_entity_kind = 'event'
       AND NOT EXISTS (SELECT 1 FROM narrative_proposal_applications undo
                        WHERE undo.application_kind = 'compensation'
                          AND undo.compensates_application_id = a.id)
), imports AS (
    SELECT a.event_id,
           json_group_array(json_array(a.proposal_id,
               CASE WHEN json_valid(r.payload_json) THEN
                    CASE WHEN json_type(r.payload_json, '$.title') = 'text'
                         THEN json_extract(r.payload_json, '$.title') END END)) AS origins
      FROM eligible a
      LEFT JOIN narrative_proposal_revisions r ON r.id = a.revision_id AND r.proposal_id = a.proposal_id
     WHERE typeof(a.proposal_id) = 'text'
     GROUP BY a.event_id
), recent AS (
    SELECT * FROM eligible ORDER BY created_at DESC, id DESC LIMIT ?2
), quotes AS (
    SELECT a.event_id, json_group_array(json_array(a.run_id,
               json_extract(ev.value, '$.sourceKey'), json_extract(ev.value, '$.quoteDigest'))) AS pairs
      FROM recent a
      CROSS JOIN narrative_proposal_revisions r ON r.id = a.revision_id AND r.proposal_id = a.proposal_id
      CROSS JOIN json_each(CASE WHEN json_valid(r.reconciliation_envelope_json)
                                THEN r.reconciliation_envelope_json END,
                           '$.effectiveMaterialBasis.evidenceSet') ev
     WHERE typeof(ev.key) = 'integer' -- array elements only
       AND typeof(a.run_id) = 'text' -- a run id that is not text cannot name its quotes
       AND CASE WHEN ev.type = 'object' THEN
                json_extract(ev.value, '$.sourceKey') GLOB 'project:scene:*'
                AND json_type(ev.value, '$.quoteDigest') = 'text' END
     GROUP BY a.event_id
)
SELECT e.id, e.title, coalesce(i.origins, '[]'), coalesce(q.pairs, '[]')
  FROM events e LEFT JOIN imports i ON i.event_id = e.id
                LEFT JOIN quotes q ON q.event_id = e.id
 WHERE e.project_id = ?1 ORDER BY e.id";

// Select the latest Decision before filtering its actor or contents. A bad or
// absent evidence list must not discard a title match (and vice versa).
pub(super) const PREVIOUS_ANSWERS_SQL: &str = "
SELECT p.id, s.run_id, answer.value,
       CASE WHEN json_valid(r.payload_json) THEN
            CASE WHEN json_type(r.payload_json, '$.title') = 'text'
                 THEN json_extract(r.payload_json, '$.title') END END,
       CASE WHEN json_type(ev.value, '$.sourceKey') = 'text' THEN json_extract(ev.value, '$.sourceKey') END,
       CASE WHEN json_type(ev.value, '$.quoteDigest') = 'text' THEN json_extract(ev.value, '$.quoteDigest') END,
       p.status = 'approved'
  FROM narrative_proposal_sets s
  JOIN narrative_proposals p ON p.proposal_set_id = s.id
  JOIN narrative_proposal_revisions r ON r.id = p.current_revision_id AND r.proposal_id = p.id
  JOIN narrative_proposal_decisions d ON d.id = (
       SELECT latest.id FROM narrative_proposal_decisions latest
              INDEXED BY idx_narrative_decisions_proposal_created_id
        WHERE latest.proposal_id = p.id AND latest.revision_id = r.id
        ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)
  CROSS JOIN json_each(CASE WHEN json_valid(d.decision_json) THEN d.decision_json END,
                       CASE p.status WHEN 'approved' THEN '$.differentEventIds'
                                     ELSE '$.existingEventId' END) answer
  LEFT JOIN json_each(CASE WHEN json_valid(r.reconciliation_envelope_json)
                           THEN r.reconciliation_envelope_json END,
                      '$.effectiveMaterialBasis.evidenceSet') ev
         ON typeof(ev.key) = 'integer' AND ev.type = 'object'
 WHERE s.project_id = ?1 AND p.kind = ?2 AND p.status IN ('rejected', 'approved')
   AND d.decision = p.status AND d.actor_kind = 'human' AND answer.type = 'text'
   AND CASE WHEN json_valid(d.decision_json) THEN
            CASE p.status WHEN 'approved' THEN
                 json_extract(d.decision_json, '$.probableDuplicateChoice') = 'create-as-new'
                 AND json_type(d.decision_json, '$.differentEventIds') = 'array'
            ELSE json_extract(d.decision_json, '$.probableDuplicateChoice') = 'skip-as-same'
                 AND json_type(d.decision_json, '$.existingEventId') = 'text' END END";

pub(super) fn revision_fields(payload_json: &str, envelope_json: &str) -> (Option<String>, Value) {
    let payload: Value = serde_json::from_str(payload_json).unwrap_or(Value::Null);
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_owned);
    (
        title,
        serde_json::from_str(envelope_json).unwrap_or(Value::Null),
    )
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Target<'a> {
    index: usize,
    proposal_id: &'a str,
    run_id: &'a str,
}

#[derive(Default)]
struct PreviousAnswers<'a> {
    same: HashMap<String, HashSet<Target<'a>>>,
    different: HashMap<String, HashSet<Target<'a>>>,
}

/// Page positions keyed by the full sealed evidence, not the displayed excerpts.
#[derive(Default)]
pub(super) struct EventHintTargets<'a> {
    titles: HashMap<String, Vec<Target<'a>>>,
    quotes: HashMap<(String, String), Vec<Target<'a>>>,
}

impl<'a> EventHintTargets<'a> {
    pub(super) fn include(
        &mut self,
        index: usize,
        proposal_id: &'a str,
        run_id: &'a str,
        title: Option<&str>,
        envelope: &Value,
    ) -> bool {
        let title = normalize_title(title.unwrap_or_default());
        if title.is_empty() {
            return false;
        }
        let target = Target {
            index,
            proposal_id,
            run_id,
        };
        self.titles.entry(title).or_default().push(target);
        for entry in evidence_entries(envelope) {
            let (Some(source), Some(digest)) =
                (entry["sourceKey"].as_str(), entry["quoteDigest"].as_str())
            else {
                continue;
            };
            if source.starts_with(SCENE_SOURCE_PREFIX) {
                self.quotes
                    .entry((source.to_owned(), digest.to_owned()))
                    .or_default()
                    .push(target);
            }
        }
        true
    }

    fn by_title(&self, title: &str) -> &[Target<'a>] {
        self.titles
            .get(&normalize_title(title))
            .map_or(&[], Vec::as_slice)
    }

    fn by_quote<'b>(
        &'b self,
        run: &'b str,
        pair: (String, String),
    ) -> impl Iterator<Item = Target<'a>> + 'b {
        self.quotes
            .get(&pair)
            .into_iter()
            .flatten()
            .copied()
            .filter(move |target| target.run_id != run)
    }

    fn previous_answers(
        &self,
        conn: &Connection,
        project_id: &str,
    ) -> anyhow::Result<PreviousAnswers<'a>> {
        let mut answers = PreviousAnswers::default();
        let mut statement = conn.prepare(PREVIOUS_ANSWERS_SQL)?;
        let mut rows = statement.query(params![project_id, CHRONICLE_EVENT_PROPOSAL_KIND])?;
        while let Some(row) = rows.next()? {
            // json_extract can return invalid UTF-8 for a lone surrogate. Decode
            // each field separately so one broken pair cannot hide its siblings.
            let Ok(event) = row.get_ref(2)?.as_str() else {
                continue;
            };
            if event.is_empty() {
                continue;
            }
            let (Ok(proposal), Ok(run)) = (row.get_ref(0)?.as_str(), row.get_ref(1)?.as_str())
            else {
                continue;
            };
            let by_event = if row.get::<_, bool>(6)? {
                &mut answers.different
            } else {
                &mut answers.same
            };
            let mut record = |target: Target<'a>| {
                if target.proposal_id != proposal {
                    by_event.entry(event.to_owned()).or_default().insert(target);
                }
            };
            if let Ok(title) = row.get_ref(3)?.as_str() {
                for &target in self.by_title(title) {
                    record(target);
                }
            }
            if let (Ok(source), Ok(digest)) = (row.get_ref(4)?.as_str(), row.get_ref(5)?.as_str()) {
                for target in self.by_quote(run, (source.to_owned(), digest.to_owned())) {
                    record(target);
                }
            }
        }
        Ok(answers)
    }

    fn visit_matches(
        self,
        conn: &Connection,
        project_id: &str,
        mut visit: impl FnMut(usize, &str, Vec<&'static str>),
    ) -> anyhow::Result<()> {
        if self.titles.is_empty() {
            return Ok(());
        }
        let mut previous = self.previous_answers(conn, project_id)?;
        let mut statement = conn.prepare(EVENTS_SQL)?;
        let mut rows = statement.query(params![project_id, QUOTE_IMPORT_LIMIT])?;
        while let Some(row) = rows.next()? {
            let Ok(event_id) = row.get_ref(0)?.as_str() else {
                continue;
            };
            // SQLite can emit invalid UTF-8 for lone JSON surrogates. Keep origin IDs
            // for self-exclusion and reject damaged quote pairs individually below.
            let origins: Vec<(String, Option<String>)> =
                serde_json::from_str(&String::from_utf8_lossy(row.get_ref(2)?.as_bytes()?))?;
            let quotes: Vec<(String, String, String)> =
                serde_json::from_str(&String::from_utf8_lossy(row.get_ref(3)?.as_bytes()?))?;
            let mut matches = HashMap::<Target, Vec<&'static str>>::new();
            let mut record = |target, reason| {
                let reasons = matches.entry(target).or_default();
                if !reasons.contains(&reason) {
                    reasons.push(reason);
                }
            };
            if let Ok(current) = row.get_ref(1)?.as_str() {
                for &target in self.by_title(current) {
                    record(target, "same-title");
                }
            }
            for title in origins.iter().filter_map(|(_, title)| title.as_deref()) {
                for &target in self.by_title(title) {
                    record(target, "same-imported-title");
                }
            }
            for (run, source, digest) in quotes {
                if source.contains(char::REPLACEMENT_CHARACTER)
                    || digest.contains(char::REPLACEMENT_CHARACTER)
                {
                    continue;
                }
                for target in self.by_quote(&run, (source, digest)) {
                    record(target, "same-quote");
                }
            }
            // Only events still present in this project reach this point.
            if let Some(targets) = previous.same.remove(event_id) {
                for target in targets {
                    record(target, "previously-same");
                }
            }
            // A different answer only annotates a match; it never creates one.
            let different = previous.different.remove(event_id);
            for (target, mut reasons) in matches {
                if different.as_ref().is_some_and(|set| set.contains(&target)) {
                    reasons.push("previously-different");
                }
                if !origins.iter().any(|(id, _)| id == target.proposal_id) {
                    visit(target.index, event_id, reasons);
                }
            }
        }
        Ok(())
    }

    pub(super) fn event_hints(
        self,
        conn: &Connection,
        project_id: &str,
        count: usize,
    ) -> anyhow::Result<Vec<Vec<ChronicleEventHint>>> {
        let mut results = vec![Vec::new(); count];
        self.visit_matches(conn, project_id, |index, event_id, reasons| {
            let hints = &mut results[index];
            hints.push(ChronicleEventHint {
                event_id: event_id.to_owned(),
                reasons,
            });
            // Stable within each rank: the query visits events in id order.
            hints.sort_by_key(|hint| {
                (
                    !hint.reasons.contains(&"previously-same"),
                    !hint.reasons.contains(&"same-quote"),
                    !hint.reasons.contains(&"same-title"),
                )
            });
            hints.truncate(3);
        })?;
        Ok(results)
    }
}

pub(super) fn bundle_event_hints(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    proposals: &[Value],
    envelopes: &[Value],
) -> anyhow::Result<Vec<Vec<ChronicleEventHint>>> {
    let current = proposals
        .iter()
        .map(|row| {
            Some((
                row["proposalId"].as_str()?,
                row["currentRevisionId"].as_str()?,
            ))
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| anyhow::anyhow!("missing review proposal or revision id"))?;
    let applied = applied_proposals(conn, &current)?;
    let mut targets = EventHintTargets::default();
    for (index, (proposal_id, _)) in current.into_iter().enumerate() {
        if !applied.contains(proposal_id) {
            targets.include(
                index,
                proposal_id,
                run_id,
                proposals[index]["payloadJson"]["title"].as_str(),
                &envelopes[index],
            );
        }
    }
    targets.event_hints(conn, project_id, proposals.len())
}

pub(super) fn matches_event_hints(
    conn: &Connection,
    payload: &AppendDecisionPayload,
    mut pending: HashSet<&str>,
) -> anyhow::Result<bool> {
    let revision = conn
        .query_row(
            "SELECT payload_json, coalesce(reconciliation_envelope_json, '')
               FROM narrative_proposal_revisions WHERE id = ?1 AND proposal_id = ?2",
            params![payload.revision_id, payload.proposal_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((payload_json, envelope_json)) = revision else {
        return Ok(false);
    };
    let (title, envelope) = revision_fields(&payload_json, &envelope_json);
    let mut targets = EventHintTargets::default();
    targets.include(
        0,
        &payload.proposal_id,
        &payload.run_id,
        title.as_deref(),
        &envelope,
    );
    targets.visit_matches(conn, &payload.project_id, |_, id, _| {
        pending.remove(id);
    })?;
    Ok(pending.is_empty())
}
