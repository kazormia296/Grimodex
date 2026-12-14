use std::collections::HashMap;

use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::Value;

use super::chronicle_duplicate_recheck::normalize_title;
use super::scene_proposals::{evidence_entries, SceneProposalItem, SCENE_SOURCE_PREFIX};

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
       AND CASE WHEN ev.type = 'object' THEN
                json_extract(ev.value, '$.sourceKey') GLOB 'project:scene:*'
                AND json_type(ev.value, '$.quoteDigest') = 'text' END
     GROUP BY a.event_id
)
SELECT e.id, e.title, coalesce(i.origins, '[]'), coalesce(q.pairs, '[]')
  FROM events e LEFT JOIN imports i ON i.event_id = e.id
                LEFT JOIN quotes q ON q.event_id = e.id
 WHERE e.project_id = ?1 ORDER BY e.id";

/// Page positions keyed by the full sealed evidence, not the displayed excerpts.
#[derive(Default)]
pub(super) struct EventHintTargets {
    titles: HashMap<String, Vec<usize>>,
    quotes: HashMap<(String, String), Vec<usize>>,
}

impl EventHintTargets {
    pub(super) fn include(&mut self, index: usize, title: Option<&str>, envelope: &Value) {
        let title = normalize_title(title.unwrap_or_default());
        if title.is_empty() {
            return;
        }
        self.titles.entry(title).or_default().push(index);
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
                    .push(index);
            }
        }
    }

    pub(super) fn add_event_hints(
        self,
        conn: &Connection,
        project_id: &str,
        items: &mut [SceneProposalItem],
    ) -> anyhow::Result<()> {
        if self.titles.is_empty() {
            return Ok(());
        }
        let mut statement = conn.prepare(EVENTS_SQL)?;
        let mut rows = statement.query(params![project_id, QUOTE_IMPORT_LIMIT])?;
        while let Some(row) = rows.next()? {
            let current = normalize_title(row.get_ref(1)?.as_str()?);
            // SQLite can emit invalid UTF-8 for lone JSON surrogates. Keep origin IDs
            // for self-exclusion and reject damaged quote pairs individually below.
            let origins: Vec<(String, Option<String>)> =
                serde_json::from_str(&String::from_utf8_lossy(row.get_ref(2)?.as_bytes()?))?;
            let quotes: Vec<(String, String, String)> =
                serde_json::from_str(&String::from_utf8_lossy(row.get_ref(3)?.as_bytes()?))?;
            let mut matches = HashMap::<usize, Vec<&'static str>>::new();
            let mut record = |index, reason| {
                let reasons = matches.entry(index).or_default();
                if !reasons.contains(&reason) {
                    reasons.push(reason);
                }
            };
            if let Some(indices) = self.titles.get(&current) {
                for &index in indices {
                    record(index, "same-title");
                }
            }
            for title in origins.iter().filter_map(|(_, title)| title.as_deref()) {
                if let Some(indices) = self.titles.get(&normalize_title(title)) {
                    for &index in indices {
                        record(index, "same-imported-title");
                    }
                }
            }
            for (run, source, digest) in quotes {
                if source.contains(char::REPLACEMENT_CHARACTER)
                    || digest.contains(char::REPLACEMENT_CHARACTER)
                {
                    continue;
                }
                if let Some(indices) = self.quotes.get(&(source, digest)) {
                    for &index in indices {
                        if items[index].run_id != run {
                            record(index, "same-quote");
                        }
                    }
                }
            }
            for (index, reasons) in matches {
                let item = &mut items[index];
                if origins.iter().any(|(id, _)| id == &item.proposal_id) {
                    continue;
                }
                let hints = &mut item.existing_events;
                hints.push(ChronicleEventHint {
                    event_id: row.get(0)?,
                    reasons,
                });
                // Stable within each rank: the query visits events in id order.
                hints.sort_by_key(|hint| {
                    (
                        !hint.reasons.contains(&"same-quote"),
                        !hint.reasons.contains(&"same-title"),
                    )
                });
                hints.truncate(3);
            }
        }
        Ok(())
    }
}
