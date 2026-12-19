use rusqlite::{Connection, OptionalExtension, Row};
use serde_json::Value;

pub struct ChronicleEventOrigin {
    pub proposal_id: String,
    pub revision_id: String,
    pub title: Option<String>,
    pub commit_id: String,
}

const ORIGIN_SQL: &str = "
SELECT a.proposal_id, a.revision_id,
       CASE WHEN json_valid(r.payload_json) THEN
            CASE WHEN json_type(r.payload_json, '$.title') = 'text'
                 THEN json_extract(r.payload_json, '$.title') END END, a.commit_id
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
        // Contract: the application columns are read strictly. A proposal, revision or commit ID
        // that is not TEXT (a BLOB, say) makes this function return Err, and the comparison of
        // this one event fails as a whole. Callers treat Err as "cannot compare". This reads a
        // single event, never a list. Only the title below is read leniently.
        Ok(ChronicleEventOrigin {
            proposal_id: row.get(0)?,
            revision_id: row.get(1)?,
            // json_extract can return invalid UTF-8 for a lone surrogate.
            title: row.get_ref(2)?.as_str().ok().map(str::to_owned),
            commit_id: row.get(3)?,
        })
    })
    .optional()
}

/// The renderer reads this as JSON (camelCase keys); the shape is part of the N-API contract.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChronicleEventRecordComparison {
    pub title: ItemComparison<String>,
    pub date: ItemComparison<EventDateFields>,
    pub participant_ids: ItemComparison<Vec<String>>,
    pub scene_ids: ItemComparison<Vec<String>>,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDateFields {
    pub start_time: Option<i64>,
    pub start_minute: Option<i64>,
    pub start_granularity: String,
    pub end_time: Option<i64>,
    pub end_minute: Option<i64>,
    pub end_granularity: String,
    pub precision: String,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ItemComparison<T> {
    Same { value: T },
    Changed { then: T, now: T },
    NotComparable { reason: NotComparableReason },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NotComparableReason {
    NoRecord,
    AmbiguousRecord,
    RecordUnreadable,
    MissingField,
    /// The applied revision gives no usable title: it has none, it is not a string, or it cannot
    /// be read (the payload is not JSON, it holds invalid UTF-8, or the revision row is missing).
    /// These cases are not told apart. "Record" here means the revision, not the commit journal.
    NoTitleInRecord,
}

fn compare<T: Eq>(then: Result<T, NotComparableReason>, now: T) -> ItemComparison<T> {
    match then {
        Ok(value) if value == now => ItemComparison::Same { value },
        Ok(then) => ItemComparison::Changed { then, now },
        Err(reason) => ItemComparison::NotComparable { reason },
    }
}

// Only project the comparison fields. SQLite's -> preserves JSON null as "null"
// and returns SQL NULL for a missing key. json_valid accepts lone surrogates;
// json_tree decodes those to invalid UTF-8 (ED A0..BF xx), even in unused fields.
// The json_tree scan runs only when the raw text contains a \ud8xx-\udfxx escape
// (valid pairs included). Measured with a synthetic 2.4 MB journal of 5,000 entries
// on SQLite 3.55.0 (Python sqlite3): about 37 ms on the plain path, 2,283 ms on the scan.
// Only projected columns are read. Raw invalid UTF-8 without a \u escape is not
// checked here; a projected value that holds it reads as None (as_str().ok()) and
// is reported as MissingField, or NoTitleInRecord for the title.
// The CTEs hold each entity's whole snapshot inside SQLite, note, detail and secret included.
// Only the final SELECT crosses into Rust: the seven date values, and the participants and
// sceneLinks arrays (whole, so their role and incarnationToken come along and are ignored).
const RECORD_SQL: &str = r"
WITH RECURSIVE latest AS (
    SELECT after_json FROM narrative_commit_journals
     WHERE commit_id = ?1 AND project_id = ?2 ORDER BY created_at DESC LIMIT 1
), surrogate_prefix(byte) AS (
    VALUES(160) UNION ALL SELECT byte + 1 FROM surrogate_prefix WHERE byte < 191
), journal AS MATERIALIZED (
    SELECT CASE WHEN typeof(after_json) = 'text' AND json_valid(after_json) THEN
        CASE WHEN after_json NOT GLOB '*\u[dD][89a-fA-F]*' THEN after_json
             WHEN NOT EXISTS (
            SELECT 1 FROM json_tree(after_json) t CROSS JOIN surrogate_prefix p
             WHERE instr(CAST(t.atom AS BLOB), unhex(printf('ED%02X', p.byte)))
                OR instr(CAST(t.key AS BLOB), unhex(printf('ED%02X', p.byte)))
        ) THEN after_json END END AS doc FROM latest
), entities AS (
    SELECT e.key AS position, e.value AS entity
      FROM journal CROSS JOIN json_each(doc, '$.entities') e
     WHERE typeof(e.key) = 'integer' AND CASE WHEN e.type = 'object' THEN
           e.value ->> '$.entityId' = ?3 END
), snapshots AS (
    SELECT position, entity -> '$.snapshot' AS snapshot,
           CASE WHEN entity ->> '$.entityKind' = 'event' AND entity ->> '$.opKind' = 'create' THEN 'create'
                WHEN entity ->> '$.entityKind' = 'temporal_event_chronicle' AND entity ->> '$.opKind' = 'patch' THEN 'patch'
           END AS operation FROM entities
), records AS (
    SELECT position, operation, snapshot,
           CASE operation WHEN 'create' THEN snapshot -> '$.eventData' ELSE snapshot END AS dates
      FROM snapshots WHERE operation IS NOT NULL
)
SELECT doc IS NOT NULL, operation,
       dates -> '$.startTime', dates -> '$.startMinute', dates -> '$.startGranularity',
       dates -> '$.endTime', dates -> '$.endMinute', dates -> '$.endGranularity', dates -> '$.precision',
       snapshot -> '$.participants', snapshot -> '$.sceneLinks'
  FROM journal LEFT JOIN records ON true ORDER BY position";

fn recorded_date(row: &Row<'_>) -> Option<EventDateFields> {
    fn field<T: serde::de::DeserializeOwned>(row: &Row<'_>, i: usize) -> Option<T> {
        serde_json::from_str(row.get_ref(i).ok()?.as_str().ok()?).ok()
    }
    Some(EventDateFields {
        start_time: field(row, 2)?,
        start_minute: field(row, 3)?,
        start_granularity: field(row, 4)?,
        end_time: field(row, 5)?,
        end_minute: field(row, 6)?,
        end_granularity: field(row, 7)?,
        precision: field(row, 8)?,
    })
}

fn recorded_ids(raw: Option<&str>, key: &str) -> Option<Vec<String>> {
    let entries: Vec<Value> = serde_json::from_str(raw?).ok()?;
    let mut ids = entries
        .iter()
        .map(|entry| entry.get(key)?.as_str().map(str::to_owned))
        .collect::<Option<Vec<_>>>()?;
    ids.sort_unstable();
    ids.dedup();
    Some(ids)
}

// Strict like the other current-side reads: an ID that is not TEXT is an Err for the whole
// comparison, not a row to skip.
fn current_ids(conn: &Connection, sql: &str, event_id: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([event_id], |row| row.get(0))?;
    rows.collect()
}

/// Compare against the applied revision and its commit journal in the caller's read transaction.
pub fn chronicle_event_record_comparison(
    conn: &Connection,
    project_id: &str,
    event_id: &str,
) -> rusqlite::Result<Option<ChronicleEventRecordComparison>> {
    use NotComparableReason::*;
    let Some(origin) = chronicle_event_origin(conn, project_id, event_id)? else {
        return Ok(None);
    };
    // Contract for the current-side reads (events here, event_participants and scene_events
    // below): a row of an unexpected type, such as TEXT in a date column or a BLOB ID, makes this
    // function return Err, and the comparison of this one event fails as a whole instead of
    // marking one item not comparable. Callers treat Err as "cannot compare". This reads a
    // single event, never a list.
    let current = conn.query_row(
        "SELECT title, start_time, start_minute, start_granularity, end_time, end_minute, end_granularity, precision
           FROM events WHERE id = ?1 AND project_id = ?2",
        [event_id, project_id], |row| Ok((row.get(0)?, EventDateFields {
            start_time: row.get(1)?, start_minute: row.get(2)?, start_granularity: row.get(3)?,
            end_time: row.get(4)?, end_minute: row.get(5)?, end_granularity: row.get(6)?, precision: row.get(7)?,
        })),
    ).optional()?;
    let Some((title, date)) = current else {
        return Ok(None);
    };
    // The two reads below have no project_id: events.id is the table's primary key, and the
    // events read above already matched this event to the project. They only return IDs.
    let participants = current_ids(
        conn,
        "SELECT codex_entry_id FROM event_participants WHERE event_id = ?1 ORDER BY codex_entry_id",
        event_id,
    )?;
    let scenes = current_ids(
        conn,
        "SELECT scene_id FROM scene_events WHERE event_id = ?1 ORDER BY scene_id",
        event_id,
    )?;

    let mut stmt = conn.prepare(RECORD_SQL)?;
    let mut rows = stmt.query([&origin.commit_id, project_id, event_id])?;
    let mut creation = None;
    let mut patch = None;
    let mut reason = NoRecord;
    while let Some(row) = rows.next()? {
        if !row.get::<_, bool>(0)? {
            reason = RecordUnreadable;
            break;
        }
        match row.get_ref(1)?.as_str().ok() {
            Some("create") if creation.is_some() => {
                reason = AmbiguousRecord;
                creation = None;
                break;
            }
            Some("create") => {
                creation = Some((
                    recorded_date(row),
                    recorded_ids(row.get_ref(9)?.as_str().ok(), "codexEntryId"),
                    recorded_ids(row.get_ref(10)?.as_str().ok(), "sceneId"),
                ))
            }
            Some("patch") => patch = Some(recorded_date(row)),
            _ => (),
        }
    }
    let (then_date, then_participants, then_scenes) = match creation {
        Some((created, participants, scenes)) => (
            patch.unwrap_or(created).ok_or(MissingField),
            participants.ok_or(MissingField),
            scenes.ok_or(MissingField),
        ),
        None => (Err(reason), Err(reason), Err(reason)),
    };
    Ok(Some(ChronicleEventRecordComparison {
        title: compare(origin.title.ok_or(NoTitleInRecord), title),
        date: compare(then_date, date),
        participant_ids: compare(then_participants, participants),
        scene_ids: compare(then_scenes, scenes),
    }))
}

#[cfg(test)]
mod shape_tests {
    use super::*;

    #[test]
    fn comparison_json_uses_camel_case_keys_and_status_tags() {
        let comparison = ChronicleEventRecordComparison {
            title: ItemComparison::Changed {
                then: "旧題".to_owned(),
                now: "今の題".to_owned(),
            },
            date: ItemComparison::NotComparable {
                reason: NotComparableReason::NoRecord,
            },
            participant_ids: ItemComparison::Same {
                value: vec!["p1".to_owned()],
            },
            scene_ids: ItemComparison::NotComparable {
                reason: NotComparableReason::NoTitleInRecord,
            },
        };
        let json = serde_json::to_value(&comparison).expect("serialize");
        assert_eq!(json["title"]["status"], "changed");
        assert_eq!(json["title"]["then"], "旧題");
        assert_eq!(json["title"]["now"], "今の題");
        assert_eq!(json["date"]["status"], "notComparable");
        assert_eq!(json["date"]["reason"], "noRecord");
        assert_eq!(json["participantIds"]["status"], "same");
        assert_eq!(json["participantIds"]["value"][0], "p1");
        assert_eq!(json["sceneIds"]["reason"], "noTitleInRecord");
    }

    #[test]
    fn missing_origin_serializes_as_null() {
        let none: Option<ChronicleEventRecordComparison> = None;
        assert_eq!(serde_json::to_string(&none).expect("serialize"), "null");
    }
}
