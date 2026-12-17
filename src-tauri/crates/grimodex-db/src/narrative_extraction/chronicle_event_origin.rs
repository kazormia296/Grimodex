use rusqlite::{Connection, OptionalExtension};

pub struct ChronicleEventOrigin {
    pub proposal_id: String,
    pub revision_id: String,
    pub title: Option<String>,
}

const ORIGIN_SQL: &str = "
SELECT a.proposal_id, a.revision_id,
       CASE WHEN json_valid(r.payload_json) THEN
            CASE WHEN json_type(r.payload_json, '$.title') = 'text'
                 THEN json_extract(r.payload_json, '$.title') END END
  FROM narrative_proposal_applications a
  CROSS JOIN narrative_apply_commits c ON c.id = a.commit_id AND c.project_id = ?1
  CROSS JOIN narrative_proposals p ON p.id = a.proposal_id
  CROSS JOIN narrative_proposal_sets s ON s.id = p.proposal_set_id AND s.project_id = c.project_id
       AND (c.proposal_set_id IS NULL OR c.proposal_set_id = s.id)
  LEFT JOIN narrative_proposal_revisions r ON r.id = a.revision_id AND r.proposal_id = a.proposal_id
 WHERE a.application_kind = 'normal' AND a.applied_entity_kind = 'event'
   AND a.applied_entity_id = ?2
   AND NOT EXISTS (SELECT 1 FROM narrative_proposal_applications undo
                    WHERE undo.application_kind = 'compensation'
                      AND undo.compensates_application_id = a.id)
 ORDER BY a.created_at ASC, a.id ASC LIMIT 1";

/// Return the first uncompensated creation and its applied (not current) revision.
pub fn chronicle_event_origin(
    conn: &Connection,
    project_id: &str,
    event_id: &str,
) -> rusqlite::Result<Option<ChronicleEventOrigin>> {
    conn.query_row(ORIGIN_SQL, [project_id, event_id], |row| {
        Ok(ChronicleEventOrigin {
            proposal_id: row.get(0)?,
            revision_id: row.get(1)?,
            // json_extract can return invalid UTF-8 for a lone surrogate.
            title: row.get_ref(2)?.as_str().ok().map(str::to_owned),
        })
    })
    .optional()
}
