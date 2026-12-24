use super::super::{
    author_declaration_text_diff::{same_text, PairText},
    chronicle_event_hints::{bundle_event_hints, revision_fields},
    repository::{load_current_chronicle_proposal_matches, CurrentChronicleProposalPlanAuthority},
    scene_proposals::{evidence_entries, SCENE_SOURCE_PREFIX},
};
use super::*;
use grimodex_core::narrative_ir::CHRONICLE_EVENT_PROPOSAL_KIND;
use rusqlite::params;

#[derive(Debug, PartialEq)]
enum Answer {
    Same(String),
    New(Vec<String>),
}

fn answer(conn: &Connection, status: &str, raw: &str) -> Result<Option<Answer>> {
    let fields = conn
        .query_row(
            "SELECT json_extract(?1,'$.probableDuplicateChoice'),json_type(?1,'$.existingEventId'),
                json_extract(?1,'$.existingEventId'),json_type(?1,'$.differentEventIds'),
                json_array_length(?1,'$.differentEventIds') WHERE json_valid(?1)",
            [raw],
            |r| {
                let text = |i: usize| -> rusqlite::Result<_> {
                    Ok(r.get_ref(i)?.as_str().ok().map(str::to_owned))
                };
                Ok((
                    text(0)?,
                    text(1)?,
                    text(2)?,
                    text(3)?,
                    r.get::<_, Option<i64>>(4)?,
                ))
            },
        )
        .optional()?;
    let Some((choice, same, id, different, len)) = fields else {
        return Ok(None);
    };
    match (
        status,
        choice.as_deref(),
        same.as_deref(),
        different.as_deref(),
    ) {
        ("rejected", Some("skip-as-same"), Some("text"), None) => {
            Ok(id.filter(|s| !s.is_empty()).map(Answer::Same))
        }
        ("approved", Some("create-as-new"), None, None) => Ok(Some(Answer::New(vec![]))),
        ("approved", Some("create-as-new"), None, Some("array")) if len.is_some_and(|n| n <= 3) => {
            // SQLite は単独のサロゲートを不正な UTF-8 として返す。兄弟の ID は残す。
            let mut stmt = conn.prepare(
                "SELECT type, CAST(value AS BLOB) FROM json_each(?1,'$.differentEventIds')",
            )?;
            let mut ids = HashSet::new();
            let mut valid = true;
            for item in stmt.query_map([raw], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<Vec<u8>>>(1)?))
            })? {
                let (kind, id) = item?;
                let id = id.unwrap_or_default();
                valid &= kind == "text" && !id.is_empty();
                if !ids.insert(id) {
                    return Ok(None);
                }
            }
            Ok(valid.then(|| {
                Answer::New(
                    ids.into_iter()
                        .filter_map(|id| String::from_utf8(id).ok())
                        .collect(),
                )
            }))
        }
        _ => Ok(None),
    }
}

fn evidence(envelope: &Value) -> impl Iterator<Item = &str> {
    evidence_entries(envelope).iter().filter_map(|entry| {
        entry["sourceKey"]
            .as_str()?
            .strip_prefix(SCENE_SOURCE_PREFIX)
            .filter(|id| !id.is_empty())
    })
}

const ROWS:&str = "SELECT p.id, p.proposal_key, p.status, r.id, r.payload_json, r.reconciliation_envelope_json,
       CASE WHEN d.actor_kind='human' AND d.decision=p.status THEN d.decision_json END,
       EXISTS(SELECT 1 FROM narrative_proposal_applications a JOIN narrative_apply_commits c
                 ON c.id=a.commit_id AND c.project_id=s.project_id AND (c.proposal_set_id IS NULL OR c.proposal_set_id=s.id)
               WHERE a.proposal_id=p.id)
  FROM narrative_proposal_sets s JOIN narrative_proposals p ON p.proposal_set_id=s.id
  JOIN narrative_proposal_revisions r ON r.id=p.current_revision_id AND r.proposal_id=p.id
  LEFT JOIN narrative_proposal_decisions d ON d.id=(
      SELECT latest.id FROM narrative_proposal_decisions latest
       WHERE latest.proposal_id=p.id AND latest.revision_id=r.id
       ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)
 WHERE s.project_id=?1 AND s.run_id=?2 AND s.id=?3 AND p.kind=?4 ORDER BY p.id";

struct RevisionText {
    title: Option<String>,
    note: Option<String>,
}

fn revision_text(payload: rusqlite::types::ValueRef<'_>) -> Option<RevisionText> {
    let Value::Object(mut fields) = serde_json::from_str(payload.as_str().ok()?).ok()? else {
        return None;
    };
    let mut field = |key: &str| match fields.remove(key) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(text)) => Some(Some(text)),
        _ => None,
    };
    Some(RevisionText {
        title: field("title")?,
        note: field("note")?,
    })
}

struct Row {
    id: String,
    key: String,
    status: String,
    card: Value,
    text: Option<RevisionText>,
    envelope: Value,
    decision: Option<String>,
    applied: bool,
}

fn rows(conn: &Connection, project: &str, run: &str, set: &str) -> Result<Vec<Row>> {
    let mut stmt = conn.prepare(ROWS)?;
    let mut result = vec![];
    let rows=stmt.query_map(params![project,run,set,CHRONICLE_EVENT_PROPOSAL_KIND],|r| {
        let id:String=r.get(0)?;
        let revision:String=r.get(3)?;
        let (title,envelope) = revision_fields(r.get_ref(4)?.as_str().unwrap_or_default(),r.get_ref(5)?.as_str().unwrap_or_default());
        Ok(Row {
            card: json!({"proposalId":id,"currentRevisionId":revision,"payloadJson":{"title":title}}),
            text: revision_text(r.get_ref(4)?),
            id,
            key: r.get(1)?,
            status: r.get(2)?,
            envelope,
            decision: r.get_ref(6)?.as_str().ok().map(str::to_owned),
            applied: r.get(7)?,
        })
    })?;
    for row in rows {
        match row {
            Ok(row) => result.push(row),
            Err(e) if conversion(&e) => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(result)
}

struct Roster<'a> {
    project: &'a str,
    runs: &'a HashMap<String, String>,
    events: HashMap<String, journal::EventText>,
    texts: Vec<PairText>,
}

impl Roster<'_> {
    fn append(
        &mut self,
        conn: &Connection,
        run: &str,
        set: &str,
        plan: &HashMap<String, CurrentChronicleProposalPlanAuthority>,
        input: &mut WorkInput,
    ) -> Result<()> {
        let mut initial = conn.prepare(
            "SELECT r.reconciliation_envelope_json FROM narrative_proposal_sets s
               JOIN narrative_proposals p ON p.proposal_set_id=s.id
               JOIN narrative_proposal_revisions r ON r.proposal_id=p.id AND r.revision_number=1
              WHERE s.project_id=?1 AND s.run_id=?2 AND s.id=?3",
        )?;
        for item in initial.query_map([self.project, run, set], |r| {
            Ok(r.get_ref(0)?
                .as_str()
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(s).ok()))
        })? {
            if !item?.is_some_and(|env| evidence(&env).next().is_some()) {
                return Ok(());
            }
        }
        let mut cards = vec![];
        let mut envelopes = vec![];
        let mut answered = HashSet::new();
        for row in rows(conn, self.project, run, set)? {
            let Some(authority) = plan.get(&row.key) else {
                continue;
            };
            if !evidence(&row.envelope)
                .any(|scene| self.runs.get(scene).is_some_and(|owner| owner == run))
            {
                continue;
            }
            let state = match row.status.as_str() {
                "unreviewed" => ProposalState::Unreviewed,
                "approved" => ProposalState::Approved,
                "rejected" => ProposalState::Rejected,
                "held" => ProposalState::Held,
                "deferred" => ProposalState::Deferred,
                _ => ProposalState::Other,
            };
            input.proposals.push(ProposalInput {
                proposal_id: row.id.clone(),
                state,
            });
            let decision = match row.decision {
                Some(raw) => answer(conn, &row.status, &raw)?,
                None => None,
            };
            let create = matches!(decision, Some(Answer::New(_)));
            let (relation, ids) = match decision {
                Some(Answer::Same(id)) => (PairRelation::Same, vec![id]),
                Some(Answer::New(ids)) => (PairRelation::Different, ids),
                None => (PairRelation::Candidate, vec![]),
            };
            for event_id in ids {
                if let Some(event) = self.events.get(&event_id) {
                    if let (PairRelation::Same, Some(text)) = (relation, &row.text) {
                        self.texts.push(PairText {
                            proposal_id: row.id.clone(),
                            event_id: event_id.clone(),
                            title_same: same_text(Some(&event.title), text.title.as_deref()),
                            note_same: same_text(event.note.as_deref(), text.note.as_deref()),
                        });
                    }
                    answered.insert((row.id.clone(), event_id.clone()));
                    input.pairs.push(PairInput {
                        proposal_id: row.id.clone(),
                        event_id,
                        relation,
                    });
                }
            }
            let status = authority.match_value["status"].as_str();
            if !row.applied
                && (status == Some("probable-duplicate") || (status == Some("none") && !create))
            {
                cards.push(row.card);
                envelopes.push(row.envelope);
            }
        }
        if cards.is_empty() {
            return Ok(());
        }
        let hints = match local(
            bundle_event_hints(conn, self.project, run, &cards, &envelopes),
            false,
        )? {
            Some(all) => all,
            None => {
                let mut all = vec![];
                for i in 0..cards.len() {
                    let one = local(
                        bundle_event_hints(
                            conn,
                            self.project,
                            run,
                            &cards[i..=i],
                            &envelopes[i..=i],
                        ),
                        false,
                    )?;
                    all.push(one.and_then(|mut v| v.pop()).unwrap_or_default());
                }
                all
            }
        };
        for (card, hints) in cards.iter().zip(hints) {
            let proposal_id = card["proposalId"].as_str().unwrap_or_default();
            for hint in hints {
                if !answered.contains(&(proposal_id.to_owned(), hint.event_id.clone())) {
                    input.pairs.push(PairInput {
                        proposal_id: proposal_id.to_owned(),
                        event_id: hint.event_id,
                        relation: PairRelation::Candidate,
                    });
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
pub(super) fn collect(
    conn: &Connection,
    project: &str,
    runs: &HashMap<String, String>,
    input: &mut WorkInput,
) -> Result<()> {
    collect_with_texts(conn, project, runs, input).map(|_| ())
}

pub(super) fn collect_with_texts(
    conn: &Connection,
    project: &str,
    runs: &HashMap<String, String>,
    input: &mut WorkInput,
) -> Result<Vec<PairText>> {
    let mut roster = Roster {
        project,
        runs,
        events: journal::event_texts(conn, project)?,
        texts: vec![],
    };
    let mut stmt = conn.prepare(
        "SELECT run_id,id FROM narrative_proposal_sets WHERE project_id=?1 ORDER BY run_id,id",
    )?;
    for row in stmt.query_map([project], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })? {
        let (run, set) = row?;
        if !runs.values().any(|owner| owner == &run) {
            continue;
        }
        if let Some(plan) = local(
            load_current_chronicle_proposal_matches(conn, project, &run, &set),
            true,
        )? {
            roster.append(conn, &run, &set, &plan, input)?;
        }
    }
    Ok(roster.texts)
}
