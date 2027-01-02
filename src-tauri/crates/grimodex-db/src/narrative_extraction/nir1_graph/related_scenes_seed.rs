use super::super::{
    c_query_worker::REQUEST_BYTES, candidates::read_candidate_page_with_admission, traversed,
    SCENE_BODY_READ_MAX_BYTES,
};
use super::*;
use crate::narrative_extraction::nir1_entity_relation::{
    bulk_confirm::appearances::collect, seed_visibility,
};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;
use std::time::Duration;

// provisional: to be set from measurement
pub(super) const BEGIN: Duration = Duration::from_millis(40);
pub(super) const RECHECK: Duration = Duration::from_millis(100);
pub(super) const ROWS: usize = 2048;
pub(super) const CANDIDATES: usize = 8;

impl GraphRequalificationInput<'_> {
    /// The caller owns the transaction and starts the clock before acquiring it.
    pub fn select_seed(
        conn: &Connection,
        project: &str,
        scene: &str,
        started: Instant,
        check: &mut dyn FnMut() -> Result<()>,
    ) -> Result<Option<(String, &'static str)>> {
        // 開始時だけ、読み取れない候補を理由に通常の一覧を止めない。
        let mut control = || {
            check().map_err(|error| {
                if error.is::<ValidationTerminated>() {
                    error
                } else {
                    error.context(ValidationTerminated::new(
                        ValidationTerminationReason::Cancelled,
                        "RELATED_SCENES_INVALIDATED",
                    ))
                }
            })
        };
        match select(conn, project, scene, started + BEGIN, &mut control) {
            Ok(seed) => Ok(seed.map(|s| (s.entity_id, s.stage))),
            Err(error) if error.is::<ValidationTerminated>() => Err(error),
            Err(_) => Ok(None),
        }
    }
}

fn actors<'a>(node: &'a Value, ids: &mut BTreeSet<&'a str>) {
    let Some(children) = node["content"].as_array() else {
        return;
    };
    let beat = node["type"] == "sceneBeat"
        && node["attrs"]["id"]
            .as_str()
            .is_some_and(|id| !id.is_empty());
    for child in children {
        if beat && child["type"] == "mention" && child["attrs"]["role"] == "actor" {
            if let Some(id) = child["attrs"]["id"].as_str() {
                ids.insert(id);
            }
        }
        actors(child, ids);
    }
}

/// Only the read for validating author marks is size limited. A3 independently
/// qualifies the query scene once, including its source and viewpoint.
fn marked_body(conn: &Connection, project: &str, scene: &str) -> Result<Option<Value>> {
    let body: Option<String> = conn
        .query_row(
            "SELECT content FROM tree_nodes WHERE project_id=?1 AND id=?2 AND node_type='scene'
         AND archived_at IS NULL AND octet_length(content)<=?3",
            params![project, scene, i64::try_from(SCENE_BODY_READ_MAX_BYTES)?],
            |row| row.get(0),
        )
        .optional()?;
    Ok(body.and_then(|body| serde_json::from_str(&body).ok()))
}

struct SeedEvaluator<'a> {
    conn: &'a Connection,
    project: &'a str,
    scene: &'a str,
    shared: Nir1ProjectReads,
    remaining: usize,
}

impl SeedEvaluator<'_> {
    // Do not retain the revisions or use the cache that supplies attachment text.
    fn has_edge(
        &mut self,
        id: &str,
        within_budget: &mut dyn FnMut() -> Result<bool>,
    ) -> Result<bool> {
        let mut cursor = 0;
        while self.remaining > 0 && within_budget()? {
            let page = match read_candidate_page_with_admission(
                self.conn,
                self.project,
                id,
                cursor,
                self.remaining,
                usize::MAX,
                |_, _| Ok(()),
            ) {
                Ok(page) => page,
                Err(error) if error_chain_contains(&error, "NIR1_GRAPH_CANDIDATE_INPUT_LIMIT") => {
                    self.remaining = 0;
                    return Ok(false);
                }
                Err(error) => return Err(error),
            };
            if page.is_empty() {
                break;
            }
            self.remaining -= page.len();
            for row in page {
                cursor = row.cursor;
                if row.consumer_kind != "proposal-revision" {
                    continue;
                }
                if !within_budget()? {
                    return Ok(false);
                }
                let read = evaluate_nir1_entity_relation_disclosure_for_graph(
                    self.conn,
                    self.project,
                    &row.revision_id,
                    self.scene,
                    Some(&self.shared),
                )?;
                if !within_budget()? {
                    return Ok(false);
                }
                if let Nir1EntityRelationDisclosureRead::Eligible(disclosure) = read {
                    if disclosure
                        .revision
                        .bundle
                        .relations
                        .iter()
                        .any(|edge| traversed(edge, id).is_some())
                    {
                        return Ok(true);
                    }
                }
            }
        }
        Ok(false)
    }
}

pub(super) struct SelectedSeed {
    pub(super) entity_id: String,
    pub(super) stage: &'static str,
    pub(super) reads: Nir1ProjectReads,
}

pub(super) fn select(
    conn: &Connection,
    project: &str,
    scene: &str,
    deadline: Instant,
    check: &mut dyn FnMut() -> Result<()>,
) -> Result<Option<SelectedSeed>> {
    let mut within_budget = || -> Result<bool> {
        check()?;
        Ok(now() < deadline)
    };
    if !within_budget()? {
        return Ok(None);
    }
    let pin = read_nir1_graph_seed_in_tx(conn, project, scene)?;
    if pin == Nir1GraphSeedRead::TooLarge || !within_budget()? {
        return Ok(None);
    }
    let shared = Nir1ProjectReads::load(conn, project, scene)?;
    if !within_budget()? {
        return Ok(None);
    }
    if let Nir1GraphSeedRead::Pinned(id) = pin {
        return Ok((!id.trim().is_empty()
            && seed_visibility::visible(conn, project, &id, &shared)?
            && within_budget()?)
        .then_some(SelectedSeed {
            entity_id: id,
            stage: "pin",
            reads: shared,
        }));
    }
    // The shared pin reader treats an empty first ID as NoPin, not a fallback.
    if conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM scene_codex_pins WHERE scene_id=?1 AND entry_id='')",
        [scene],
        |row| row.get::<_, bool>(0),
    )? {
        return Ok(None);
    }
    let pov = seed_visibility::viewpoint(&shared).map(str::to_owned);
    let mut evaluator = SeedEvaluator {
        conn,
        project,
        scene,
        shared,
        remaining: ROWS,
    };
    let mut candidates = CANDIDATES;
    let mut seen = HashSet::new();
    let mut body = None;
    for stage in ["pov", "beat-actor", "link"] {
        if !within_budget()? {
            return Ok(None);
        }
        let mut ids = BTreeSet::new();
        if stage == "pov" {
            ids.extend(pov.as_deref());
        } else if stage == "beat-actor" {
            body = marked_body(conn, project, scene)?;
            let Some(doc) = &body else { return Ok(None) };
            actors(doc, &mut ids);
        } else if let Some(doc) = &body {
            let mut links = HashSet::new();
            collect(doc, &mut Vec::new(), &mut links);
            ids.extend(links);
        }
        for id in ids {
            if !within_budget()? {
                return Ok(None);
            }
            if id.trim().is_empty() || id.len() > REQUEST_BYTES || seen.contains(id) {
                continue;
            }
            if stage != "pov"
                && !conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM scene_codex_mentions m
                 JOIN codex_entries e ON e.id=m.codex_entry_id AND e.project_id=?1
                 WHERE m.scene_id=?2 AND m.codex_entry_id=?3 AND
                 ((?4='beat-actor' AND m.source='beat' AND m.role='actor') OR
                  (?4='link' AND m.source='semantic')))",
                    params![project, scene, id, stage],
                    |row| row.get::<_, bool>(0),
                )?
            {
                continue;
            }
            seen.insert(id.to_owned());
            if !seed_visibility::visible(conn, project, id, &evaluator.shared)? {
                continue;
            }
            candidates -= 1;
            if evaluator.has_edge(id, &mut within_budget)? && within_budget()? {
                return Ok(Some(SelectedSeed {
                    entity_id: id.to_owned(),
                    stage,
                    reads: evaluator.shared,
                }));
            }
            if candidates == 0 || evaluator.remaining == 0 {
                return Ok(None);
            }
        }
    }
    Ok(None)
}
