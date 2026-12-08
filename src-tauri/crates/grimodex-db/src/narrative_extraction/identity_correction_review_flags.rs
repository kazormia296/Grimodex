use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

use super::identity_correction_apply::SCENE_SPLIT_HOLD_REASON;
use super::identity_correction_reapply::unbind::bound_entry;
use crate::identity_correction_resolve::{
    normalize_surface, resolve_surfaces, SurfaceInput, SurfaceResolution,
};

const ENTITY_BIND_KIND: &str = "codex.entity.bind";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum EventKind {
    Bound,
    Unbound,
    SceneSplitHold,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct BindingTarget {
    kind: String,
    entity_ref: Option<String>,
}

#[derive(Debug)]
struct ApplicationRow {
    proposal_id: String,
    input_revision_id: String,
    output_revision_id: Option<String>,
    rule_revision_id: String,
    batch_id: String,
    route: String,
    reason_code: String,
    revision_number: i64,
    created_at: String,
    rowid: i64,
    kind: Option<EventKind>,
    version_target: Option<BindingTarget>,
    output_target: Option<BindingTarget>,
}

#[derive(Default)]
struct ReviewExclusions {
    blocked: HashSet<usize>,
    impacted: HashSet<usize>,
}

pub(super) fn attach_identity_correction_review_flags(
    conn: &Connection,
    project_id: &str,
    proposal_set_id: &str,
    summary: &Value,
    proposals: &mut [Value],
) -> anyhow::Result<()> {
    let mut proposals_by_id = HashMap::new();
    let mut create_new_names = HashMap::<String, usize>::new();
    for (index, proposal) in proposals.iter().enumerate() {
        if proposal.get("kind").and_then(Value::as_str) != Some(ENTITY_BIND_KIND) {
            continue;
        }
        let Some(proposal_id) = proposal.get("proposalId").and_then(Value::as_str) else {
            continue;
        };
        let payload = proposal.get("payloadJson");
        let target = payload.and_then(binding_target);
        let name = payload
            .and_then(|payload| payload.pointer("/reviewPayload/canonicalName"))
            .and_then(Value::as_str)
            .map(normalize_surface);
        if target
            .as_ref()
            .is_some_and(|target| target.kind == "create-new")
        {
            if let Some(name) = name.as_ref() {
                *create_new_names.entry(name.clone()).or_default() += 1;
            }
        }
        proposals_by_id.insert(proposal_id.to_owned(), (index, target, name));
    }
    if proposals_by_id.is_empty() {
        return Ok(());
    }

    let mut origin_surfaces = load_origin_surfaces(conn, proposal_set_id)?;
    let excluded = excluded_proposals(conn, project_id, summary, proposals)?;
    let mut records = load_application_rows(conn, project_id, proposal_set_id)?;
    let current_rule_revisions = if records.is_empty() {
        HashSet::new()
    } else {
        crate::identity_correction::list_current_rule_revisions(conn, project_id)?
            .into_iter()
            .filter_map(|revision| {
                revision
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .collect()
    };
    records.sort_by(|left, right| {
        left.proposal_id
            .cmp(&right.proposal_id)
            .then_with(|| left.revision_number.cmp(&right.revision_number))
            .then_with(|| left.created_at.cmp(&right.created_at))
            .then_with(|| left.rowid.cmp(&right.rowid))
    });

    let mut records_by_proposal = HashMap::<String, Vec<ApplicationRow>>::new();
    for record in records {
        records_by_proposal
            .entry(record.proposal_id.clone())
            .or_default()
            .push(record);
    }

    for (proposal_id, (index, current_target, name)) in proposals_by_id {
        let history = records_by_proposal.remove(&proposal_id).unwrap_or_default();
        let last = history.iter().rev().find(|record| match record.kind {
            Some(EventKind::SceneSplitHold) => record
                .version_target
                .as_ref()
                .is_some_and(|target| current_target.as_ref() == Some(target)),
            kind => kind.is_some(),
        });
        let scene_split_held =
            last.is_some_and(|event| event.kind == Some(EventKind::SceneSplitHold));
        let identity_rule_bound = last.is_some_and(|event| {
            matches!(event.kind, Some(EventKind::Bound | EventKind::SceneSplitHold))
                && event
                    .version_target
                    .as_ref()
                    .is_some_and(|target| current_target.as_ref() == Some(target))
        });
        let changed_rule_version = identity_rule_bound
            && last.is_some_and(|event| {
                history
                    .iter()
                    .filter(|record| same_application_group(record, event))
                    .any(|record| !current_rule_revisions.contains(&record.rule_revision_id))
            });
        let restored_new_with_duplicate = last.is_some_and(|event| {
            is_restored_reason(&event.reason_code)
                && event.route == "reapply"
                && event.output_revision_id.is_some()
                && event.output_target.as_ref().is_some_and(|target| {
                    target.kind == "create-new" && current_target.as_ref() == Some(target)
                })
                && name
                    .as_ref()
                    .and_then(|name| create_new_names.get(name))
                    .is_some_and(|count| *count > 1)
        });
        let identity_rule_changed =
            scene_split_held || changed_rule_version || restored_new_with_duplicate;

        let proposal = proposals
            .get_mut(index)
            .and_then(Value::as_object_mut)
            .ok_or_else(|| anyhow::anyhow!("identity correction proposal is not an object"))?;
        if let Some(surface) = origin_surfaces.remove(&proposal_id) {
            proposal.insert("identityOriginSurface".to_string(), Value::String(surface));
        }
        proposal.insert(
            "identityRuleBound".to_string(),
            Value::Bool(identity_rule_bound),
        );
        proposal.insert(
            "identityRuleChanged".to_string(),
            Value::Bool(identity_rule_changed),
        );
        proposal.insert(
            "identityRuleExcluded".to_string(),
            Value::Bool(excluded.blocked.contains(&index)),
        );
        proposal.insert(
            "identityRuleExclusionApplied".to_string(),
            Value::Bool(
                excluded.impacted.contains(&index)
                    || history
                        .iter()
                        .any(|record| record.reason_code == "surface-entry-excluded"),
            ),
        );
    }

    Ok(())
}

fn exclusion_target<'a>(summary: &'a Value, payload: &'a Value) -> Option<(&'a str, SurfaceInput)> {
    let review = payload.get("reviewPayload").unwrap_or(payload);
    let binding = review.get("binding")?;
    if binding.get("kind")?.as_str()? != "bind-existing" {
        return None;
    }
    let entity_ref = binding.get("entityRef")?.as_str()?;
    let entry_id = bound_entry(summary, binding).unwrap_or(entity_ref);
    Some((entry_id, review_surface_input(review)?))
}

fn review_surface_input(review: &Value) -> Option<SurfaceInput> {
    Some(SurfaceInput {
        surface: review.get("canonicalName")?.as_str()?.to_owned(),
        // Check the project-wide exclusions even when every scene has a positive binding.
        scene_ids: Vec::new(),
    })
}

fn excludes_entry(resolution: &SurfaceResolution, entry_id: &str) -> bool {
    resolution
        .excluded_entries
        .iter()
        .any(|entry| entry.entry_id == entry_id)
}

fn excluded_proposals(
    conn: &Connection,
    project_id: &str,
    summary: &Value,
    proposals: &[Value],
) -> anyhow::Result<ReviewExclusions> {
    let roster_entries: HashSet<_> = summary
        .pointer("/catalog/entities")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entity| entity["sourceKey"].as_str())
        .collect();
    let (targets, inputs): (Vec<_>, Vec<_>) = proposals
        .iter()
        .enumerate()
        .filter(|(_, proposal)| {
            proposal["kind"].as_str() == Some(ENTITY_BIND_KIND)
                && proposal["status"].as_str() != Some("approved")
                && proposal["application"].is_null()
        })
        .filter_map(|(index, proposal)| {
            let payload = &proposal["payloadJson"];
            let waiting = matches!(
                proposal["status"].as_str(),
                Some("unreviewed" | "held" | "deferred")
            ) && !roster_entries.is_empty();
            if let Some((entry, input)) = exclusion_target(summary, payload) {
                return Some(((index, Some(entry), waiting), input));
            }
            if !waiting {
                return None;
            }
            let input = review_surface_input(payload.get("reviewPayload").unwrap_or(payload))?;
            Some(((index, None, waiting), input))
        })
        .unzip();
    let mut excluded = ReviewExclusions::default();
    if inputs.is_empty() {
        return Ok(excluded);
    }
    let resolved = resolve_surfaces(conn, project_id, &inputs)?;
    for ((index, entry, waiting), resolution) in targets.into_iter().zip(&resolved.resolutions) {
        if entry.is_some_and(|entry| excludes_entry(resolution, entry)) {
            excluded.blocked.insert(index);
        }
        if waiting
            && resolution
                .excluded_entries
                .iter()
                .any(|entry| roster_entries.contains(entry.entry_id.as_str()))
        {
            excluded.impacted.insert(index);
        }
    }
    Ok(excluded)
}

// A rule can be saved after the renderer read the review. The existing decision
// transaction checks the pair again against the revision it is about to approve.
pub(super) fn ensure_binding_can_be_approved(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    proposal_id: &str,
    current_revision_id: &str,
    new_payload: Option<&Value>,
) -> anyhow::Result<()> {
    let candidate: Option<(String, String)> = conn
        .query_row(
            "SELECT proposal.payload_json, proposal_set.summary_json
               FROM narrative_proposals proposal
               JOIN narrative_proposal_sets proposal_set ON proposal_set.id = proposal.proposal_set_id
              WHERE proposal.id = ?1 AND proposal_set.project_id = ?2
                AND proposal_set.run_id = ?3 AND proposal.current_revision_id = ?4
                AND proposal.kind = ?5 AND (?6 OR proposal.status <> 'approved')",
            params![
                proposal_id,
                project_id,
                run_id,
                current_revision_id,
                ENTITY_BIND_KIND,
                new_payload.is_some()
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((payload, summary)) = candidate {
        let stored_payload;
        let payload = if let Some(payload) = new_payload {
            payload
        } else {
            stored_payload = serde_json::from_str(&payload)?;
            &stored_payload
        };
        let summary = serde_json::from_str(&summary)?;
        if let Some((entry_id, surface)) = exclusion_target(&summary, payload) {
            let resolved = resolve_surfaces(conn, project_id, &[surface])?;
            anyhow::ensure!(
                !excludes_entry(&resolved.resolutions[0], entry_id),
                "NEX_CODEX_IDENTITY_RULE_EXCLUDED"
            );
        }
    }
    Ok(())
}

fn load_origin_surfaces(
    conn: &Connection,
    proposal_set_id: &str,
) -> anyhow::Result<HashMap<String, String>> {
    let mut statement = conn.prepare(
        "SELECT p.id, origin.payload_json
           FROM narrative_proposals p
           JOIN narrative_proposal_revisions origin
             ON origin.proposal_id = p.id AND origin.revision_number = 1
          WHERE p.proposal_set_id = ?1 AND p.kind = ?2",
    )?;
    let rows = statement.query_map(params![proposal_set_id, ENTITY_BIND_KIND], |row| {
        // An unreadable first revision drops only this field, never the whole review.
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1).ok()))
    })?;
    let mut surfaces = HashMap::new();
    for row in rows {
        let (id, payload) = row?;
        let Some(Ok(payload)) = payload.map(|text| serde_json::from_str::<Value>(&text)) else {
            continue;
        };
        let review = payload.get("reviewPayload").unwrap_or(&payload);
        if let Some(surface) = review.get("canonicalName").and_then(Value::as_str) {
            surfaces.insert(id, surface.to_owned());
        }
    }
    Ok(surfaces)
}

fn load_application_rows(
    conn: &Connection,
    project_id: &str,
    proposal_set_id: &str,
) -> anyhow::Result<Vec<ApplicationRow>> {
    let mut statement = conn.prepare(
        "WITH run_revisions AS (
             SELECT revision.id
               FROM narrative_proposals proposal
               JOIN narrative_proposal_revisions revision
                 ON revision.proposal_id = proposal.id
              WHERE proposal.proposal_set_id = ?1
                AND proposal.kind = ?2
         )
         SELECT proposal.id,
                application.input_proposal_revision_id,
                application.output_proposal_revision_id,
                application.rule_revision_id,
                application.reapply_batch_id,
                application.route,
                application.reason_code,
                COALESCE(output.revision_number, input.revision_number),
                application.created_at,
                application.rowid,
                input.payload_json,
                output.payload_json
           FROM identity_correction_applications application
                INDEXED BY idx_identity_correction_applications_input_revision
           JOIN narrative_proposal_revisions input
             ON input.id = application.input_proposal_revision_id
           JOIN narrative_proposals proposal
             ON proposal.id = input.proposal_id
           LEFT JOIN narrative_proposal_revisions output
             ON output.id = application.output_proposal_revision_id
            AND output.proposal_id = proposal.id
          WHERE application.project_id = ?3
            AND application.input_proposal_revision_id IN (SELECT id FROM run_revisions)",
    )?;
    let rows = statement.query_map(
        params![proposal_set_id, ENTITY_BIND_KIND, project_id],
        |row| {
            let route: String = row.get(5)?;
            let reason_code: String = row.get(6)?;
            let input_payload: String = row.get(10)?;
            let output_payload: Option<String> = row.get(11)?;
            let input_target = serde_json::from_str::<Value>(&input_payload)
                .ok()
                .and_then(|payload| binding_target(&payload));
            let output_target = output_payload
                .as_deref()
                .and_then(|payload| serde_json::from_str::<Value>(payload).ok())
                .and_then(|payload| binding_target(&payload));
            let kind = event_kind(&route, &reason_code, output_payload.is_some());
            let version_target = match reason_code.as_str() {
                "rule-bound" => output_target.as_ref(),
                "already-bound" | SCENE_SPLIT_HOLD_REASON => input_target.as_ref(),
                _ => None,
            }
            .cloned();
            Ok(ApplicationRow {
                proposal_id: row.get(0)?,
                input_revision_id: row.get(1)?,
                output_revision_id: row.get(2)?,
                rule_revision_id: row.get(3)?,
                batch_id: row.get(4)?,
                route,
                reason_code,
                revision_number: row.get(7)?,
                created_at: row.get(8)?,
                rowid: row.get(9)?,
                kind,
                version_target,
                output_target,
            })
        },
    )?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn event_kind(route: &str, reason_code: &str, has_output: bool) -> Option<EventKind> {
    match reason_code {
        "rule-bound" | "already-bound" => Some(EventKind::Bound),
        SCENE_SPLIT_HOLD_REASON if route == "reapply" && !has_output => {
            Some(EventKind::SceneSplitHold)
        }
        "rule-unbound" if route == "reapply" && has_output => Some(EventKind::Unbound),
        "restored-no-rule"
        | "restored-conflict"
        | "restored-scene-split"
        | "restored-entry-unavailable"
        | "no-rule"
        | "entry-unavailable"
        | "rule-conflict"
        | "scene-split"
            if route == "reapply" =>
        {
            Some(EventKind::Unbound)
        }
        _ => None,
    }
}

fn is_restored_reason(reason_code: &str) -> bool {
    matches!(
        reason_code,
        "restored-no-rule"
            | "restored-conflict"
            | "restored-scene-split"
            | "restored-entry-unavailable"
    )
}

fn same_application_group(left: &ApplicationRow, right: &ApplicationRow) -> bool {
    left.proposal_id == right.proposal_id
        && left.batch_id == right.batch_id
        && left.input_revision_id == right.input_revision_id
}

fn binding_target(payload: &Value) -> Option<BindingTarget> {
    let binding = payload.pointer("/reviewPayload/binding")?;
    let kind = binding.get("kind")?.as_str()?.to_owned();
    let entity_ref = if kind == "bind-existing" {
        Some(binding.get("entityRef")?.as_str()?.to_owned())
    } else {
        None
    };
    Some(BindingTarget { kind, entity_ref })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Database;
    use rusqlite::params;
    use serde_json::json;
    use std::collections::BTreeSet;

    const PROJECT_ID: &str = "identity-correction-reapply-project";
    const RUN_ID: &str = "identity-correction-reapply-run-one";
    const SET_ID: &str = "identity-correction-reapply-run-one-set";
    const NOW: &str = "2026-01-01T00:00:00.000Z";

    fn entity_payload(surface: &str, binding: Value) -> Value {
        json!({
            "version": 1,
            "reviewPayload": {
                "narrativeEntityId": "entity-1",
                "canonicalName": surface,
                "binding": binding,
            },
            "compiledOperation": null,
        })
    }

    fn create_new(surface: &str) -> Value {
        entity_payload(
            surface,
            json!({
                "kind": "create-new",
                "entry": {"name": surface, "aliases": [], "summary": null},
            }),
        )
    }

    fn bound_to(surface: &str, entity_ref: &str) -> Value {
        entity_payload(
            surface,
            json!({
                "kind": "bind-existing",
                "entityRef": entity_ref,
                "enrichment": {"aliasesToAdd": [], "summary": {"kind": "leave"}},
            }),
        )
    }

    fn fixture() -> Database {
        let db = crate::test_support::current_schema_memory().expect("current-schema fixture");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES (?1, 'Identity correction reapply')",
                [PROJECT_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_extraction_runs
                    (id, project_id, surface_path_id, scope_json, spec_json, spec_digest,
                     status, created_at)
                 VALUES (?1, ?2, 'codex/structure-extract', '{}', '{}', 'test', 'running', ?3)",
                params![RUN_ID, PROJECT_ID, NOW],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposal_sets
                    (id, run_id, project_id, set_kind, summary_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'test', '{}', ?4, ?4)",
                params![SET_ID, RUN_ID, PROJECT_ID, NOW],
            )?;
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name)
                 VALUES ('entry-2', ?1, 'character', 'Mira')",
                [PROJECT_ID],
            )?;
            insert_rule(conn, "rule-current", "rule-current", 1, None)?;
            Ok(())
        })
        .expect("seed fixture");
        db
    }

    fn insert_rule(
        conn: &Connection,
        revision_id: &str,
        rule_id: &str,
        revision_number: i64,
        supersedes: Option<&str>,
    ) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO identity_correction_rule_revisions
                (id, project_id, rule_id, revision_no, supersedes_revision_id, state, kind,
                 scope_kind, surface_text, entry_id, reason, provenance_kind, actor_id,
                 created_at, request_id)
             VALUES (?1, ?2, ?3, ?4, ?5, 'active', 'must-link-surface', 'any', 'Mira',
                     'entry-2', 'PRIVATE RULE TEXT', 'test', 'test', ?6, ?1)",
            params![
                revision_id,
                PROJECT_ID,
                rule_id,
                revision_number,
                supersedes,
                NOW
            ],
        )?;
        Ok(())
    }

    fn insert_proposal(
        conn: &Connection,
        proposal_id: &str,
        kind: &str,
        status: &str,
        payload: &Value,
    ) -> anyhow::Result<String> {
        let revision_id = format!("{proposal_id}-r1");
        conn.execute(
            "INSERT INTO narrative_proposals
                (id, proposal_set_id, proposal_key, kind, status, payload_json,
                 current_revision_id, created_at, updated_at)
             VALUES (?1, ?2, ?1, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![
                proposal_id,
                SET_ID,
                kind,
                status,
                payload.to_string(),
                revision_id,
                NOW
            ],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id, proposal_id, revision_number, payload_json, origin_kind, created_at,
                 created_by)
             VALUES (?1, ?2, 1, ?3, 'legacy-unbound', ?4, 'test')",
            params![revision_id, proposal_id, payload.to_string(), NOW],
        )?;
        Ok(revision_id)
    }

    fn append_revision(
        conn: &Connection,
        proposal_id: &str,
        revision_id: &str,
        revision_number: i64,
        payload: &Value,
    ) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id, proposal_id, revision_number, payload_json, origin_kind, created_at,
                 created_by)
             VALUES (?1, ?2, ?3, ?4, 'legacy-unbound', ?5, 'test')",
            params![
                revision_id,
                proposal_id,
                revision_number,
                payload.to_string(),
                NOW
            ],
        )?;
        conn.execute(
            "UPDATE narrative_proposals
                SET payload_json = ?1, current_revision_id = ?2, updated_at = ?3
              WHERE id = ?4",
            params![payload.to_string(), revision_id, NOW, proposal_id],
        )?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)] // Application rows have several independent persisted fields.
    fn insert_application(
        conn: &Connection,
        application_id: &str,
        input_revision_id: &str,
        output_revision_id: Option<&str>,
        rule_revision_id: &str,
        route: &str,
        reason_code: &str,
        batch_id: &str,
    ) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO identity_correction_applications
                (id, project_id, origin_proposal_revision_id, input_proposal_revision_id,
                 output_proposal_revision_id, rule_revision_id, route, outcome, reason_code,
                 reapply_batch_id, created_at)
             VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                application_id,
                PROJECT_ID,
                input_revision_id,
                output_revision_id,
                rule_revision_id,
                route,
                if output_revision_id.is_some() {
                    "applied"
                } else {
                    "unchanged"
                },
                reason_code,
                batch_id,
                NOW,
            ],
        )?;
        Ok(())
    }

    fn bundle_proposals(db: &Database) -> anyhow::Result<Vec<Value>> {
        let bundle = super::super::repository::get_run_review_bundle(
            db,
            RUN_ID.to_string(),
            PROJECT_ID.to_string(),
        )?;
        Ok(bundle["proposals"]
            .as_array()
            .expect("proposal bundle array")
            .clone())
    }

    fn insert_exclusion(conn: &Connection) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO identity_correction_rule_revisions
                (id, project_id, rule_id, revision_no, state, kind, scope_kind,
                 surface_text, entry_id, provenance_kind, actor_id, created_at, request_id)
             VALUES ('exclude-nelu', ?1, 'exclude-nelu', 1, 'active', 'cannot-link-surface',
                     'any', 'Nelu', 'entry-2', 'test', 'test', ?2, 'exclude-nelu')",
            params![PROJECT_ID, NOW],
        )?;
        Ok(())
    }

    #[test]
    fn approved_revision_cannot_be_edited_and_approved_with_an_excluded_binding(
    ) -> anyhow::Result<()> {
        use super::super::{models::ReviseAndDecidePayload, repository};

        let db = fixture();
        db.with_conn(|conn| {
            insert_exclusion(conn)?;
            conn.execute(
                "UPDATE narrative_proposal_sets SET summary_json = ?1 WHERE id = ?2",
                params![
                    json!({"catalog": {"entities": [
                        {"ref": "K0001", "sourceKey": "entry-2"},
                    ]}})
                    .to_string(),
                    SET_ID
                ],
            )?;
            insert_proposal(
                conn,
                "approved",
                ENTITY_BIND_KIND,
                "approved",
                &create_new("Nelu"),
            )
        })?;
        let before = bundle_proposals(&db)?;

        let result = repository::revise_and_decide_as_human(
            &db,
            ReviseAndDecidePayload {
                run_id: RUN_ID.into(),
                project_id: PROJECT_ID.into(),
                proposal_id: "approved".into(),
                payload_json: bound_to("Nelu", "K0001"),
                reconciliation_envelope: None,
                inherit_reconciliation_envelope: None,
                expected_current_revision_id: "approved-r1".into(),
                decision: "approved".into(),
                decision_json: None,
                created_by: None,
            },
        );
        assert_eq!(
            result.expect_err("excluded new revision").to_string(),
            "NEX_CODEX_IDENTITY_RULE_EXCLUDED"
        );
        assert_eq!(bundle_proposals(&db)?, before);
        Ok(())
    }

    #[test]
    fn legacy_payload_is_excluded_on_read_and_decision() -> anyhow::Result<()> {
        assert_binding_excluded_on_read_and_decision(&bound_to("Nelu", "K0001")["reviewPayload"])
    }

    #[test]
    fn direct_entry_id_is_excluded_on_read_and_decision() -> anyhow::Result<()> {
        assert_binding_excluded_on_read_and_decision(&bound_to("Nelu", "entry-2"))
    }

    fn assert_binding_excluded_on_read_and_decision(payload: &Value) -> anyhow::Result<()> {
        use super::super::{models::AppendDecisionPayload, repository};

        let db = fixture();
        db.with_conn(|conn| {
            insert_exclusion(conn)?;
            conn.execute(
                "UPDATE narrative_proposal_sets SET summary_json = ?1 WHERE id = ?2",
                params![
                    json!({"catalog": {"entities": [
                        {"ref": "K0001", "sourceKey": "entry-2"},
                    ]}})
                    .to_string(),
                    SET_ID
                ],
            )?;
            insert_proposal(conn, "bound", ENTITY_BIND_KIND, "unreviewed", payload)?;
            for (id, payload) in [
                ("new", create_new("Nelu")),
                (
                    "unresolved",
                    entity_payload(
                        "Nelu",
                        json!({
                            "kind": "unresolved",
                            "candidates": [{"ref": "K0001"}],
                            "allowCreateNew": true,
                        }),
                    ),
                ),
            ] {
                insert_proposal(conn, id, ENTITY_BIND_KIND, "unreviewed", &payload)?;
            }
            Ok(())
        })?;
        let before = bundle_proposals(&db)?;
        let result = repository::append_human_decision(
            &db,
            AppendDecisionPayload {
                run_id: RUN_ID.into(),
                project_id: PROJECT_ID.into(),
                proposal_id: "bound".into(),
                revision_id: "bound-r1".into(),
                decision: "approved".into(),
                decision_json: None,
                created_by: None,
            },
        );
        let mut flags: Vec<_> = before
            .iter()
            .map(|row| {
                (
                    row["proposalId"].as_str(),
                    row["identityRuleExcluded"].as_bool(),
                )
            })
            .collect();
        flags.sort_unstable();
        assert_eq!(
            (flags, result.map_err(|error| error.to_string())),
            (
                vec![
                    (Some("bound"), Some(true)),
                    (Some("new"), Some(false)),
                    (Some("unresolved"), Some(false))
                ],
                Err("NEX_CODEX_IDENTITY_RULE_EXCLUDED".into()),
            )
        );
        assert_eq!(bundle_proposals(&db)?, before);
        Ok(())
    }

    #[test]
    fn current_roster_exclusion_blocks_bulk_without_application_history() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            insert_exclusion(conn)?;
            conn.execute(
                "UPDATE narrative_proposal_sets SET summary_json = ?1 WHERE id = ?2",
                params![
                    json!({"catalog": {"entities": [{"ref": "K0001", "sourceKey": "entry-2"}]}})
                        .to_string(),
                    SET_ID
                ],
            )?;
            for (id, status, payload) in [
                ("new", "unreviewed", create_new("  NELU ")),
                ("held", "held", create_new("Nelu")),
                ("bound", "unreviewed", bound_to("Nelu", "K0001")),
                ("rejected", "rejected", create_new("Nelu")),
                ("other", "unreviewed", create_new("Vilu")),
            ] {
                insert_proposal(conn, id, ENTITY_BIND_KIND, status, &payload)?;
            }
            Ok(())
        })?;
        let proposals = bundle_proposals(&db)?;
        assert_eq!(proposals.len(), 5);
        for row in proposals {
            let id = row["proposalId"].as_str().expect("proposal id");
            assert_eq!(row["identityRuleExcluded"], id == "bound", "{id}");
            assert_eq!(
                row["identityRuleExclusionApplied"],
                matches!(id, "new" | "held" | "bound"),
                "{id}"
            );
        }
        Ok(())
    }

    #[test]
    fn exclusion_applied_follows_proposal_history_after_rule_retirement() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            insert_exclusion(conn)?;
            insert_proposal(conn, "other", ENTITY_BIND_KIND, "unreviewed", &create_new("Vilu"))?;
            let revision = insert_proposal(
                conn, "filtered", ENTITY_BIND_KIND, "unreviewed", &create_new("Nelu"),
            )?;
            insert_application(
                conn, "exclusion", &revision, None, "exclude-nelu", "extraction",
                "surface-entry-excluded", "batch",
            )?;
            append_revision(conn, "filtered", "filtered-r2", 2, &create_new("Nelu"))?;
            conn.execute(
                "INSERT INTO identity_correction_rule_revisions
                    (id, project_id, rule_id, revision_no, supersedes_revision_id, state, kind,
                     scope_kind, surface_text, entry_id, provenance_kind, actor_id, created_at, request_id)
                 SELECT 'retired-nelu', project_id, rule_id, 2, id, 'retired', kind, scope_kind,
                        surface_text, entry_id, provenance_kind, actor_id, created_at, 'retired-nelu'
                   FROM identity_correction_rule_revisions WHERE id = 'exclude-nelu'",
                [],
            )?;
            Ok(())
        })?;
        for row in bundle_proposals(&db)? {
            assert_eq!(row["identityRuleExcluded"], false);
            assert_eq!(
                row["identityRuleExclusionApplied"],
                row["proposalId"] == "filtered"
            );
        }
        Ok(())
    }

    #[test]
    #[allow(clippy::too_many_lines)] // Keep the rule lifecycle and review assertions together.
    fn review_excludes_current_name_and_alias_binds_without_application_history() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name)
                 VALUES ('entry-3', ?1, 'character', 'Ren')",
                [PROJECT_ID],
            )?;
            conn.execute(
                "UPDATE codex_entries SET aliases = '[\"Rin\"]' WHERE id = 'entry-2'",
                [],
            )?;
            conn.execute(
                "UPDATE narrative_proposal_sets SET summary_json = ?1 WHERE id = ?2",
                params![json!({"catalog": {"entities": [
                    {"ref": "K0001", "sourceKey": "entry-2"},
                    {"ref": "K0002", "sourceKey": "entry-3"},
                ]}}).to_string(), SET_ID],
            )?;
            for (id, status, surface, entity_ref) in [
                ("name", "unreviewed", "  MIRA ", "K0001"),
                ("alias", "held", "Rin", "K0001"),
                ("other-target", "unreviewed", "Mira", "K0002"),
                ("other-surface", "unreviewed", "Ren", "K0001"),
                ("approved", "approved", "Mira", "K0001"),
                ("applied", "unreviewed", "Mira", "K0001"),
            ] {
                insert_proposal(conn, id, ENTITY_BIND_KIND, status, &bound_to(surface, entity_ref))?;
            }
            conn.execute(
                "INSERT INTO narrative_proposal_applications
                    (id, commit_id, proposal_id, revision_id, applied_entity_kind,
                     applied_entity_id, created_at)
                 VALUES ('application', 'commit', 'applied', 'applied-r1', 'codex.entry', 'entry-2', ?1)",
                [NOW],
            )?;
            Ok(())
        })
        .expect("seed bound proposals");

        let assert_excluded = |expected: &[&str]| {
            let proposals = bundle_proposals(&db).expect("read review bundle");
            assert_eq!(proposals.len(), 6);
            for row in proposals {
                let id = row["proposalId"].as_str().expect("proposal id");
                assert_eq!(
                    row["identityRuleExcluded"].as_bool(),
                    Some(expected.contains(&id)),
                    "{id}"
                );
            }
        };
        assert_excluded(&[]);

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO identity_correction_rule_revisions
                    (id, project_id, rule_id, revision_no, state, kind, scope_kind, scope_scene_id,
                     surface_text, entry_id, provenance_kind, actor_id, created_at, request_id)
                 VALUES ('exclude-name', ?1, 'exclude-name', 1, 'active', 'cannot-link-surface', 'any', NULL, 'Mira', 'entry-2', 'test', 'test', ?2, 'exclude-name'),
                        ('exclude-alias', ?1, 'exclude-alias', 1, 'active', 'cannot-link-surface', 'any', NULL, 'Rin', 'entry-2', 'test', 'test', ?2, 'exclude-alias'),
                        ('scene-rule', ?1, 'scene-rule', 1, 'active', 'must-link-surface', 'exact', 'scene-a', 'Mira', 'entry-3', 'test', 'test', ?2, 'scene-rule')",
                params![PROJECT_ID, NOW],
            )?;
            Ok(())
        })
        .expect("seed live rules");
        assert_excluded(&["name", "alias"]);

        let stale_approval = super::super::repository::revise_and_decide_as_human(
            &db,
            super::super::models::ReviseAndDecidePayload {
                run_id: RUN_ID.into(),
                project_id: PROJECT_ID.into(),
                proposal_id: "name".into(),
                payload_json: bound_to("Mira", "K0001"),
                reconciliation_envelope: None,
                inherit_reconciliation_envelope: None,
                expected_current_revision_id: "name-r1".into(),
                decision: "approved".into(),
                decision_json: None,
                created_by: None,
            },
        );
        assert_eq!(
            stale_approval.expect_err("stale approval").to_string(),
            "NEX_CODEX_IDENTITY_RULE_EXCLUDED"
        );
        let proposals = bundle_proposals(&db).expect("read after rejected approval");
        let row = proposals
            .iter()
            .find(|row| row["proposalId"] == "name")
            .expect("name proposal");
        assert_eq!(row["currentRevisionId"], "name-r1");
        assert_eq!(row["status"], "unreviewed");
        assert!(row["latestDecision"].is_null());

        for (rule, state, expected) in [
            ("exclude-name", "active", &["name", "alias"][..]),
            ("exclude-alias", "retired", &["name"][..]),
        ] {
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO identity_correction_rule_revisions
                        (id, project_id, rule_id, revision_no, supersedes_revision_id, state, kind,
                         scope_kind, surface_text, entry_id, provenance_kind, actor_id, created_at, request_id)
                     SELECT id || '-r2', project_id, rule_id, 2, id, ?2, kind,
                            scope_kind, surface_text, entry_id, provenance_kind, actor_id, created_at, id || '-r2'
                       FROM identity_correction_rule_revisions WHERE id = ?1",
                    params![rule, state],
                )?;
                Ok(())
            })
            .expect("advance rule");
            assert_excluded(expected);
        }
    }

    #[test]
    fn review_unbound_event_clears_an_older_rule_bound_mark() {
        let db = fixture();
        let bound = bound_to("Mira", "K0001");
        db.with_conn(|conn| {
            let first = insert_proposal(conn, "entity", ENTITY_BIND_KIND, "unreviewed", &bound)?;
            insert_application(
                conn,
                "positive",
                &first,
                None,
                "rule-current",
                "extract",
                "already-bound",
                "extract",
            )?;
            Ok(())
        })
        .expect("seed proposal with a positive rule");
        let read = || bundle_proposals(&db).expect("read review bundle").remove(0);
        assert_eq!(read()["identityRuleBound"], true);
        db.with_conn(|conn| {
            insert_application(
                conn,
                "skipped-unbind",
                "entity-r1",
                None,
                "rule-current",
                "reapply",
                "rule-unbound",
                "skipped-reapply",
            )
        })
        .expect("record a reapply without an output revision");
        assert_eq!(read()["identityRuleBound"], true);
        db.with_conn(|conn| {
            let unresolved = entity_payload(
                "Mira",
                json!({"kind": "unresolved", "candidates": [], "allowCreateNew": false}),
            );
            append_revision(conn, "entity", "entity-r2", 2, &unresolved)?;
            insert_application(
                conn,
                "negative",
                "entity-r1",
                Some("entity-r2"),
                "rule-current",
                "reapply",
                "rule-unbound",
                "reapply",
            )?;
            Ok(())
        })
        .expect("record the unbind");
        assert_eq!(read()["identityRuleBound"], false);
        db.with_conn(|conn| append_revision(conn, "entity", "entity-r3", 3, &bound))
            .expect("author reselects the same binding");
        assert_eq!(read()["identityRuleBound"], false);
    }

    #[test]
    #[allow(clippy::too_many_lines)] // Keep the multi-step contract scenario in one reviewable test.
    fn review_flags_follow_binding_history_and_rule_currentness() {
        let db = fixture();
        db.with_conn(|conn| {
            let already_bound = bound_to("Mira", "K0001");
            let already_bound_revision = insert_proposal(
                conn,
                "already-bound",
                ENTITY_BIND_KIND,
                "approved",
                &already_bound,
            )?;
            insert_application(
                conn,
                "already-bound-application",
                &already_bound_revision,
                None,
                "rule-current",
                "extraction",
                "already-bound",
                "already-bound-batch",
            )?;

            let restored_bound = bound_to("Ren", "K0001");
            let restored_input = insert_proposal(
                conn,
                "restored-bound",
                ENTITY_BIND_KIND,
                "unreviewed",
                &restored_bound,
            )?;
            let restored_output = "restored-bound-r2";
            append_revision(conn, "restored-bound", restored_output, 2, &restored_bound)?;
            insert_application(
                conn,
                "restored-bound-application",
                &restored_input,
                Some(restored_output),
                "rule-current",
                "reapply",
                "restored-no-rule",
                "restored-bound-batch",
            )?;

            let create_new_payload = create_new("Mira");
            let bound_input = insert_proposal(
                conn,
                "rule-bound",
                ENTITY_BIND_KIND,
                "unreviewed",
                &create_new_payload,
            )?;
            let bound_output = "rule-bound-r2";
            let bound_payload = bound_to("Mira", "K0001");
            append_revision(conn, "rule-bound", bound_output, 2, &bound_payload)?;
            insert_application(
                conn,
                "rule-bound-application",
                &bound_input,
                Some(bound_output),
                "rule-current",
                "extraction",
                "rule-bound",
                "rule-bound-batch",
            )?;
            let mut edited_payload = bound_to("Mira", "K0001");
            edited_payload["reviewPayload"]["canonicalName"] = json!("Ren");
            edited_payload["reviewPayload"]["binding"]["enrichment"]["aliasesToAdd"] =
                json!(["Mira"]);
            append_revision(conn, "rule-bound", "rule-bound-r3", 3, &edited_payload)?;

            let changed_input = insert_proposal(
                conn,
                "changed-binding",
                ENTITY_BIND_KIND,
                "unreviewed",
                &create_new_payload,
            )?;
            let changed_output = "changed-binding-r2";
            append_revision(conn, "changed-binding", changed_output, 2, &bound_payload)?;
            insert_application(
                conn,
                "changed-binding-application",
                &changed_input,
                Some(changed_output),
                "rule-current",
                "extraction",
                "rule-bound",
                "changed-binding-batch",
            )?;
            append_revision(
                conn,
                "changed-binding",
                "changed-binding-r3",
                3,
                &bound_to("Mira", "K0002"),
            )?;

            Ok(())
        })
        .expect("seed application history");

        let initial_proposals = bundle_proposals(&db).expect("read review bundle");
        let initial_flags = initial_proposals
            .iter()
            .map(|proposal| {
                (
                    proposal["proposalId"].as_str().expect("proposal id"),
                    (
                        proposal["identityRuleBound"].as_bool().expect("bound flag"),
                        proposal["identityRuleChanged"]
                            .as_bool()
                            .expect("changed flag"),
                    ),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(initial_flags["already-bound"], (true, false));
        assert_eq!(initial_flags["restored-bound"], (false, false));
        assert_eq!(initial_flags["rule-bound"], (true, false));
        assert_eq!(initial_flags["changed-binding"], (false, false));

        db.with_conn(|conn| {
            insert_rule(conn, "rule-next", "rule-current", 2, Some("rule-current"))
        })
        .expect("supersede rule revision");
        let proposals = bundle_proposals(&db).expect("read review bundle after supersede");
        let flags = proposals
            .iter()
            .map(|proposal| {
                (
                    proposal["proposalId"].as_str().expect("proposal id"),
                    (
                        proposal["identityRuleBound"].as_bool().expect("bound flag"),
                        proposal["identityRuleChanged"]
                            .as_bool()
                            .expect("changed flag"),
                    ),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(flags["already-bound"], (true, true));
        assert_eq!(flags["restored-bound"], (false, false));
        assert_eq!(flags["rule-bound"], (true, true));
        assert_eq!(flags["changed-binding"], (false, false));
    }

    #[test]
    fn review_flags_mark_only_one_restored_same_name_create_new_proposal() {
        let db = fixture();
        db.with_conn(|conn| {
            let bound = bound_to("Mira", "K0001");
            let input = insert_proposal(
                conn,
                "restored-create-new",
                ENTITY_BIND_KIND,
                "unreviewed",
                &bound,
            )?;
            let output = "restored-create-new-r2";
            let create_new_payload = create_new("Mira");
            append_revision(conn, "restored-create-new", output, 2, &create_new_payload)?;
            insert_application(
                conn,
                "restored-create-new-application",
                &input,
                Some(output),
                "rule-current",
                "reapply",
                "restored-no-rule",
                "restored-create-new-batch",
            )?;
            insert_proposal(
                conn,
                "same-name-create-new",
                ENTITY_BIND_KIND,
                "unreviewed",
                &create_new("MIRA"),
            )?;
            Ok(())
        })
        .expect("seed same-name proposals");

        let proposals = bundle_proposals(&db).expect("read restored proposals");
        let changed = proposals
            .iter()
            .filter(|proposal| proposal["identityRuleChanged"].as_bool() == Some(true))
            .map(|proposal| proposal["proposalId"].as_str().expect("proposal id"))
            .collect::<Vec<_>>();
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0], "restored-create-new");

        db.with_conn(|conn| {
            let input = "restored-create-new-r2";
            let output = "restored-create-new-r3";
            let bound = bound_to("Mira", "K0001");
            append_revision(conn, "restored-create-new", output, 3, &bound)?;
            insert_application(
                conn,
                "restored-create-new-rule-bound-application",
                input,
                Some(output),
                "rule-current",
                "reapply",
                "rule-bound",
                "restored-create-new-rebound-batch",
            )?;
            Ok(())
        })
        .expect("rebind restored proposal");
        let proposals = bundle_proposals(&db).expect("read rebound proposals");
        let changed_count = proposals
            .iter()
            .filter(|proposal| proposal["identityRuleChanged"].as_bool() == Some(true))
            .count();
        assert_eq!(changed_count, 0);
        assert!(proposals.iter().any(|proposal| {
            proposal["proposalId"] == "restored-create-new"
                && proposal["identityRuleBound"].as_bool() == Some(true)
        }));
    }

    #[test]
    fn review_origin_surface_uses_revision_one_in_both_payload_formats() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            let origin = bound_to("Test Name", "K0001");
            for (id, payload) in [
                ("envelope", &origin),
                ("legacy", &origin["reviewPayload"]),
                ("missing", &json!({})),
            ] {
                insert_proposal(conn, id, ENTITY_BIND_KIND, "unreviewed", payload)?;
                append_revision(conn, id, &format!("{id}-r2"), 2, &bound_to("Test", "K0001"))?;
            }
            Ok(())
        })?;
        let rows = bundle_proposals(&db)?;
        assert_eq!(rows.len(), 3);
        for row in rows {
            assert_eq!(row["payloadJson"]["reviewPayload"]["canonicalName"], "Test");
            match row["proposalId"].as_str() {
                Some("envelope" | "legacy") => {
                    assert_eq!(row["identityOriginSurface"], "Test Name");
                }
                Some("missing") => assert!(row.get("identityOriginSurface").is_none()),
                id => panic!("unexpected proposal id: {id:?}"),
            }
        }
        Ok(())
    }

    #[test]
    fn an_unreadable_first_revision_only_drops_its_origin_surface() -> anyhow::Result<()> {
        let db = fixture();
        db.with_conn(|conn| {
            for (id, unreadable) in [("blob", "X'7B7D'"), ("utf8", "CAST(X'FF' AS TEXT)")] {
                insert_proposal(conn, id, ENTITY_BIND_KIND, "unreviewed", &json!({}))?;
                append_revision(conn, id, &format!("{id}-r2"), 2, &bound_to("Test", "K0001"))?;
                conn.execute(
                    &format!(
                        "UPDATE narrative_proposal_revisions SET payload_json = {unreadable}
                          WHERE id = ?1"
                    ),
                    [format!("{id}-r1")],
                )?;
            }
            Ok(())
        })?;
        let rows = bundle_proposals(&db)?;
        assert_eq!(rows.len(), 2);
        for row in rows {
            assert_eq!(row["payloadJson"]["reviewPayload"]["canonicalName"], "Test");
            assert!(row.get("identityOriginSurface").is_none());
        }
        Ok(())
    }

    #[test]
    fn review_flags_are_only_added_to_entity_bind_proposals() {
        let db = fixture();
        db.with_conn(|conn| {
            insert_proposal(
                conn,
                "entity-bind",
                ENTITY_BIND_KIND,
                "unreviewed",
                &create_new("Mira"),
            )?;
            insert_proposal(
                conn,
                "entry-create",
                "codex.entry.create",
                "unreviewed",
                &create_new("Mira"),
            )?;
            Ok(())
        })
        .expect("seed proposals");

        let proposals = bundle_proposals(&db).expect("read review bundle");
        let expected_base_keys = [
            "application",
            "createdAt",
            "currentRevisionId",
            "kind",
            "latestDecision",
            "originKind",
            "payloadJson",
            "proposalId",
            "proposalKey",
            "proposalSetId",
            "reconciliationEnvelopeDigest",
            "reconciliationEnvelopeSchemaVersion",
            "status",
            "updatedAt",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect::<BTreeSet<_>>();
        let mut bind_keys = expected_base_keys.clone();
        bind_keys.insert("identityOriginSurface".to_string());
        bind_keys.insert("identityRuleBound".to_string());
        bind_keys.insert("identityRuleChanged".to_string());
        bind_keys.insert("identityRuleExcluded".to_string());
        bind_keys.insert("identityRuleExclusionApplied".to_string());
        for proposal in proposals {
            let keys = proposal
                .as_object()
                .expect("proposal object")
                .keys()
                .cloned()
                .collect::<BTreeSet<_>>();
            match proposal["proposalId"].as_str() {
                Some("entity-bind") => {
                    assert_eq!(keys, bind_keys);
                    assert_eq!(proposal["identityRuleBound"].as_bool(), Some(false));
                    assert_eq!(proposal["identityRuleChanged"].as_bool(), Some(false));
                    assert_eq!(proposal["identityRuleExcluded"].as_bool(), Some(false));
                    assert_eq!(
                        proposal["identityRuleExclusionApplied"].as_bool(),
                        Some(false)
                    );
                }
                Some("entry-create") => assert_eq!(keys, expected_base_keys),
                other => panic!("unexpected proposal id: {other:?}"),
            }
        }
    }

    #[test]
    fn review_flags_use_the_latest_event_and_every_rule_of_that_application() {
        let db = fixture();
        db.with_conn(|conn| {
            insert_rule(conn, "rule-other", "rule-other", 1, None)?;
            let bound = bound_to("Mira", "K0001");
            // 同じ版の出来事は記録した順で、後の出来事が勝つ。
            let released = insert_proposal(
                conn,
                "released-later",
                ENTITY_BIND_KIND,
                "unreviewed",
                &bound,
            )?;
            insert_application(
                conn,
                "released-1",
                &released,
                None,
                "rule-current",
                "extraction",
                "already-bound",
                "released-batch-1",
            )?;
            insert_application(
                conn,
                "released-2",
                &released,
                None,
                "rule-current",
                "reapply",
                "rule-conflict",
                "released-batch-2",
            )?;
            // 抽出の経路の「当たらない」理由は、外した出来事に数えない。
            let ignored = insert_proposal(
                conn,
                "extraction-conflict",
                ENTITY_BIND_KIND,
                "unreviewed",
                &bound,
            )?;
            insert_application(
                conn,
                "ignored-1",
                &ignored,
                None,
                "rule-current",
                "extraction",
                "already-bound",
                "ignored-batch-1",
            )?;
            insert_application(
                conn,
                "ignored-2",
                &ignored,
                None,
                "rule-current",
                "extraction",
                "rule-conflict",
                "ignored-batch-2",
            )?;
            // 1 回の適用の規則が 2 つで、片方だけが古くなる。
            let two_rules =
                insert_proposal(conn, "two-rules", ENTITY_BIND_KIND, "unreviewed", &bound)?;
            insert_application(
                conn,
                "two-1",
                &two_rules,
                None,
                "rule-current",
                "extraction",
                "already-bound",
                "two-batch",
            )?;
            insert_application(
                conn,
                "two-2",
                &two_rules,
                None,
                "rule-other",
                "extraction",
                "already-bound",
                "two-batch",
            )?;
            insert_rule(conn, "rule-other-next", "rule-other", 2, Some("rule-other"))?;
            // 戻して新規作成になっても、同じ名前の相手がいなければ印を付けない。
            let alone = insert_proposal(
                conn,
                "restored-alone",
                ENTITY_BIND_KIND,
                "unreviewed",
                &bound_to("Solo", "K0001"),
            )?;
            append_revision(
                conn,
                "restored-alone",
                "restored-alone-r2",
                2,
                &create_new("Solo"),
            )?;
            insert_application(
                conn,
                "alone-1",
                &alone,
                Some("restored-alone-r2"),
                "rule-current",
                "reapply",
                "restored-no-rule",
                "alone-batch",
            )?;
            // 版の id の並びが版の順と逆でも、版の順で後の出来事を使う。
            let ordered = insert_proposal(
                conn,
                "ordered",
                ENTITY_BIND_KIND,
                "unreviewed",
                &bound_to("Order", "K0001"),
            )?;
            append_revision(conn, "ordered", "a-ordered-r2", 2, &create_new("Order"))?;
            append_revision(
                conn,
                "ordered",
                "ordered-r3",
                3,
                &bound_to("Order", "K0001"),
            )?;
            insert_application(
                conn,
                "ordered-1",
                &ordered,
                Some("a-ordered-r2"),
                "rule-current",
                "reapply",
                "restored-no-rule",
                "ordered-batch-1",
            )?;
            insert_application(
                conn,
                "ordered-2",
                "a-ordered-r2",
                Some("ordered-r3"),
                "rule-current",
                "reapply",
                "rule-bound",
                "ordered-batch-2",
            )?;
            Ok(())
        })
        .expect("seed latest-event cases");

        let proposals = bundle_proposals(&db).expect("read review bundle");
        let flags = proposals
            .iter()
            .map(|proposal| {
                (
                    proposal["proposalId"].as_str().expect("proposal id"),
                    (
                        proposal["identityRuleBound"].as_bool().expect("bound flag"),
                        proposal["identityRuleChanged"]
                            .as_bool()
                            .expect("changed flag"),
                    ),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(flags["released-later"], (false, false));
        assert_eq!(flags["extraction-conflict"], (true, false));
        assert_eq!(flags["two-rules"], (true, true));
        assert_eq!(flags["restored-alone"], (false, false));
        assert_eq!(flags["ordered"], (true, false));
    }
}
