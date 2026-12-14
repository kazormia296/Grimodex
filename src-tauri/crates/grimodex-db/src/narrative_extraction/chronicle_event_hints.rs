use std::collections::{HashMap, HashSet};

use rusqlite::Connection;
use serde::Serialize;

use super::chronicle_duplicate_recheck::normalize_title;
use super::scene_proposals::SceneProposalItem;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChronicleEventHint {
    pub event_id: String,
    pub reasons: &'static [&'static str],
}

// Contributions index Applications by project, once per touched field. Deduplicate
// before looking up Applications by primary key, then group all origins per event.
const EVENTS_SQL: &str = "
WITH imports AS (
    SELECT a.applied_entity_id AS event_id,
           json_group_array(json_array(a.proposal_id,
               CASE WHEN json_valid(r.payload_json) THEN
                    CASE WHEN json_type(r.payload_json, '$.title') = 'text'
                         THEN json_extract(r.payload_json, '$.title') END END)) AS origins
      FROM (SELECT DISTINCT application_id FROM narrative_application_contributions
             WHERE project_id = ?1) ids
      CROSS JOIN narrative_proposal_applications a ON a.id = ids.application_id
      CROSS JOIN narrative_apply_commits c ON c.id = a.commit_id AND c.project_id = ?1
      CROSS JOIN narrative_proposals p ON p.id = a.proposal_id
      CROSS JOIN narrative_proposal_sets s ON s.id = p.proposal_set_id AND s.project_id = c.project_id
           AND (c.proposal_set_id IS NULL OR c.proposal_set_id = s.id)
      LEFT JOIN narrative_proposal_revisions r ON r.id = a.revision_id AND r.proposal_id = a.proposal_id
     WHERE a.application_kind = 'normal' AND a.applied_entity_kind = 'event'
       AND NOT EXISTS (SELECT 1 FROM narrative_proposal_applications undo
                        WHERE undo.application_kind = 'compensation'
                          AND undo.compensates_application_id = a.id)
     GROUP BY a.applied_entity_id
)
SELECT e.id, e.title, coalesce(i.origins, '[]')
  FROM events e LEFT JOIN imports i ON i.event_id = e.id
 WHERE e.project_id = ?1 ORDER BY e.id";

pub(super) fn add_event_hints<'a>(
    conn: &Connection,
    project_id: &str,
    unapplied: impl Iterator<Item = &'a mut SceneProposalItem>,
) -> anyhow::Result<()> {
    let mut targets = HashMap::new();
    for item in unapplied {
        let title = normalize_title(item.title.as_deref().unwrap_or_default());
        if !title.is_empty() {
            targets.entry(title).or_insert_with(Vec::new).push(item);
        }
    }
    if targets.is_empty() {
        return Ok(());
    }

    let mut statement = conn.prepare(EVENTS_SQL)?;
    let mut rows = statement.query([project_id])?;
    while let Some(row) = rows.next()? {
        let current = normalize_title(row.get_ref(1)?.as_str()?);
        let origins: Vec<(String, Option<String>)> =
            serde_json::from_str(row.get_ref(2)?.as_str()?)?;
        let mut imported: HashSet<_> = origins
            .iter()
            .filter_map(|(_, title)| title.as_deref().map(normalize_title))
            .collect();
        let both = imported.remove(&current);
        for title in imported.iter().chain([&current]) {
            let Some(items) = targets.get_mut(title) else {
                continue;
            };
            let reasons: &[_] = if title != &current {
                &["same-imported-title"]
            } else if both {
                &["same-title", "same-imported-title"]
            } else {
                &["same-title"]
            };
            for item in items {
                if origins.iter().any(|(id, _)| id == &item.proposal_id) {
                    continue;
                }
                let hints = &mut item.existing_events;
                hints.push(ChronicleEventHint {
                    event_id: row.get(0)?,
                    reasons,
                });
                // Stable within each rank: the query visits events in id order.
                hints.sort_by_key(|hint| hint.reasons[0] != "same-title");
                hints.truncate(3);
            }
        }
    }
    Ok(())
}
