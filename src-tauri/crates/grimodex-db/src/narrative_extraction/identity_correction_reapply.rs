use anyhow::{anyhow, Context};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use uuid::Uuid;

use crate::{
    identity_correction_resolve::{
        normalize_surface, resolve_surfaces, BindingResolution, SurfaceInput,
    },
    narrative_runtime_policy::require_narrative_extraction_allowed,
    Database,
};

use super::{
    codex_relation_review::{has_non_noop_decision, record_reapplied_relation_match},
    identity_correction_apply::{
        append_application_change_feed, bind_payload_to_rule_entry, insert_application_record,
        ApplicationRecord,
        is_stale_append_error, proposal_set_summary, saved_catalog_ref_for_entry, Outcome,
        SCENE_SPLIT_HOLD_REASON,
    },
    models::{AppendDecisionPayload, AppendRevisionPayload, ReconciliationEnvelopeInheritance},
    nir1_entity_relation_index::{GraphWorkControl, GraphWorkStage},
    reconciliation_envelope::CatalogTokenMemo,
    repository::{append_revision_on_conn_with_catalog_tokens, REVIEW_RESUMABLE_RUN_PREDICATE_SQL},
    source_revision::ForegroundValidationControl,
    with_immediate_transaction,
};

#[path = "identity_correction_reapply_unbind.rs"]
pub(super) mod unbind;

const MAX_RULE_SURFACES: usize = 16;
const APPEND_SAVEPOINT: &str = "identity_correction_reapply_item";
const APPLICATION_ROUTE: &str = "reapply";
/// TS の `CODEX_STRUCTURE_EXTRACT_SURFACE_PATH`。
const CODEX_STRUCTURE_SURFACE_PATH: &str = "codex/structure-extract";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IdentityCorrectionRuleReapplyPayload {
    pub project_id: String,
    pub rule_revision_id: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityCorrectionRuleReapplyCounts {
    pub bound: usize,
    pub unbound: usize,
    pub restored: usize,
    pub unchanged: usize,
    pub conflict: usize,
    pub scene_split: usize,
    pub stale: usize,
    pub author_edited: usize,
    pub held_by_author: usize,
    pub approved: usize,
    pub related_decided: usize,
    pub entry_unavailable: usize,
    pub unsupported: usize,
}

/// 1 回の命令で変わらない値。
struct ReapplyContext<'a> {
    project_id: &'a str,
    batch_id: &'a str,
}

/// 依存する関係の今の状態。
struct RelatedRow {
    status: String,
    current_revision_id: String,
    payload_json: Option<String>,
    origin_revision_id: Option<String>,
    envelope_digest: Option<String>,
    decision_json: Option<String>,
    is_applied: bool,
    origin_kind: Option<String>,
}

#[derive(Debug, Serialize)]
struct IdentityCorrectionRuleReapplyResult {
    counts: IdentityCorrectionRuleReapplyCounts,
}

#[derive(Debug)]
struct RawCandidate {
    run_id: String,
    proposal_set_id: String,
    proposal_id: String,
    status: String,
    current_revision_id: String,
    current_payload_json: String,
    current_origin_kind: String,
    current_envelope_json: Option<String>,
    current_envelope_digest: Option<String>,
    origin_revision_id: Option<String>,
    origin_payload_json: Option<String>,
    is_applied: bool,
    current_is_application_output: bool,
    current_is_rule_bound_output: bool,
    current_is_already_bound: bool,
}

#[derive(Debug)]
struct Candidate {
    run_id: String,
    proposal_set_id: String,
    proposal_id: String,
    surface: String,
    status: String,
    current_revision_id: String,
    current_payload: Value,
    current_origin_kind: String,
    current_envelope_json: Option<String>,
    current_envelope_digest: Option<String>,
    origin_revision_id: Option<String>,
    origin_payload: Option<Value>,
    is_applied: bool,
    current_is_application_output: bool,
    current_is_rule_bound_output: bool,
    current_is_already_bound: bool,
}

#[derive(Debug)]
struct ReapplyRelation {
    proposal_id: String,
    current_revision_id: String,
    current_payload: Value,
    origin_revision_id: String,
    current_envelope_digest: String,
}

#[derive(Debug)]
enum RelatedProposals {
    Decided,
    Unsupported,
    AutoSatisfied(Vec<ReapplyRelation>),
}

#[derive(Clone, Copy, Debug)]
enum RestoreReason {
    NoRule,
    Conflict,
    SceneSplit,
    EntryUnavailable,
}

impl RestoreReason {
    fn reason_code(self) -> &'static str {
        match self {
            Self::NoRule => "restored-no-rule",
            Self::Conflict => "restored-conflict",
            Self::SceneSplit => "restored-scene-split",
            Self::EntryUnavailable => "restored-entry-unavailable",
        }
    }
}

#[derive(Debug)]
enum Target {
    Unbind {
        rule_revision_id: String,
    },
    Bound {
        entity_ref: String,
        rule_revision_ids: Vec<String>,
    },
    Restore {
        reason: RestoreReason,
        rule_revision_ids: Vec<String>,
    },
}

#[derive(Clone, Copy, Debug)]
enum Rewrite {
    Bind,
    Restore(RestoreReason),
    Unbind,
}

pub fn identity_correction_rule_reapply(
    db: &Database,
    payload: IdentityCorrectionRuleReapplyPayload,
) -> anyhow::Result<Value> {
    let mut control = ForegroundValidationControl;
    identity_correction_rule_reapply_with_control(db, payload, &mut control)
}

pub fn identity_correction_rule_reapply_with_control(
    db: &Database,
    payload: IdentityCorrectionRuleReapplyPayload,
    control: &mut dyn GraphWorkControl,
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !payload.project_id.trim().is_empty() && !payload.rule_revision_id.trim().is_empty(),
        "identity correction reapply context is invalid"
    );

    let result = db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            require_narrative_extraction_allowed(conn)?;
            control.check(GraphWorkStage::Source)?;

            let (target_surfaces, exclusion) =
                match unbind::load_trigger(conn, &payload.project_id, &payload.rule_revision_id)? {
                    unbind::Trigger::SurfaceLineage(rule_id) => (
                        trigger_rule_surfaces(conn, &payload.project_id, &rule_id)?,
                        None,
                    ),
                    unbind::Trigger::Exclusion(Some(pair)) => {
                        (vec![pair.surface_key.clone()], Some(pair))
                    }
                    unbind::Trigger::Exclusion(None) => {
                        return to_value(IdentityCorrectionRuleReapplyCounts::default());
                    }
                };
            if target_surfaces.is_empty() {
                return to_value(IdentityCorrectionRuleReapplyCounts::default());
            }

            let mut candidates = load_candidates(conn, &payload.project_id)?;
            let target_surfaces = target_surfaces.into_iter().collect::<HashSet<_>>();
            // 名前を直した提案は、直す前（最初の版）の表記でも対象にする（版は足さない）。
            candidates.retain(|candidate| {
                let original = candidate
                    .origin_payload
                    .as_ref()
                    .and_then(|payload| payload.pointer("/reviewPayload/canonicalName"))
                    .and_then(Value::as_str);
                std::iter::once(candidate.surface.as_str())
                    .chain(original)
                    .any(|surface| target_surfaces.contains(&normalize_surface(surface)))
            });
            let batch_id = Uuid::new_v4().to_string();
            let context = ReapplyContext {
                project_id: &payload.project_id,
                batch_id: &batch_id,
            };
            let mut counts = IdentityCorrectionRuleReapplyCounts::default();
            let mut catalog_tokens = CatalogTokenMemo::new();
            let mut application_ids_by_run = BTreeMap::<String, Vec<String>>::new();
            let mut summaries = HashMap::<String, Value>::new();
            let mut revised_relations = Vec::new();

            for candidate in candidates {
                control.check(GraphWorkStage::Source)?;
                if candidate.is_applied || candidate.status == "rejected" {
                    continue;
                }
                if let Some(pair) = &exclusion {
                    let summary = cached_summary(conn, &mut summaries, &candidate.proposal_set_id)?;
                    if candidate
                        .current_payload
                        .pointer("/reviewPayload/binding")
                        .and_then(|binding| unbind::bound_entry(summary, binding))
                        != Some(pair.entry_id.as_str())
                    {
                        continue;
                    }
                }
                if candidate.status == "approved" {
                    counts.approved += 1;
                    continue;
                }
                let surface_matches =
                    target_surfaces.contains(&normalize_surface(&candidate.surface));
                let held_by_author = matches!(candidate.status.as_str(), "held" | "deferred")
                    && (exclusion.is_some() || !candidate.current_is_rule_bound_output);
                // 結び先が同じだった保留も、場面で分かれた時だけ承認を止める。
                if held_by_author
                    && (exclusion.is_some()
                        || !candidate.current_is_already_bound
                        || !surface_matches)
                {
                    counts.held_by_author += 1;
                    continue;
                }
                // 今の版の名前が規則の表記でない提案は名前を直したもの。結び先を変えず、
                // 手を加えた側に数える。
                if !surface_matches {
                    counts.author_edited += 1;
                    continue;
                }
                if candidate.status == "unreviewed"
                    && candidate.origin_revision_id.as_deref()
                        != Some(candidate.current_revision_id.as_str())
                    && !candidate.current_is_application_output
                {
                    counts.author_edited += 1;
                    continue;
                }
                if !matches!(candidate.status.as_str(), "unreviewed" | "held" | "deferred") {
                    counts.unsupported += 1;
                    continue;
                }

                let unsupported_count = if held_by_author {
                    &mut counts.held_by_author
                } else {
                    &mut counts.unsupported
                };
                let Some(scene_ids) = evidence_scene_ids(
                    candidate.current_origin_kind.as_str(),
                    candidate.current_envelope_json.as_deref(),
                ) else {
                    *unsupported_count += 1;
                    continue;
                };
                let Some(origin_payload) = candidate.origin_payload.as_ref() else {
                    *unsupported_count += 1;
                    continue;
                };
                let Some(origin_binding) = origin_payload
                    .pointer("/reviewPayload/binding")
                    .cloned()
                else {
                    *unsupported_count += 1;
                    continue;
                };
                let Some(current_binding) = candidate
                    .current_payload
                    .pointer("/reviewPayload/binding")
                    .cloned()
                else {
                    *unsupported_count += 1;
                    continue;
                };
                if candidate.current_envelope_digest.is_none() {
                    *unsupported_count += 1;
                    continue;
                }

                let resolution = resolve_surfaces(
                    conn,
                    &payload.project_id,
                    &[SurfaceInput {
                        surface: candidate.surface.clone(),
                        scene_ids: scene_ids.clone(),
                    }],
                )?;
                let summary = cached_summary(conn, &mut summaries, &candidate.proposal_set_id)?;
                let excluded_entries = &resolution.resolutions[0].excluded_entries;
                let target = if exclusion.is_some() {
                    Target::Unbind {
                        rule_revision_id: payload.rule_revision_id.clone(),
                    }
                } else {
                    // A positive rule's fallback must still honor a current exclusion.
                    let excluded_origin = unbind::bound_entry(summary, &origin_binding)
                        .and_then(|entry_id| {
                            excluded_entries.iter().find(|entry| entry.entry_id == entry_id)
                        });
                    match (resolve_target(&resolution, summary), excluded_origin) {
                        (Target::Restore { .. }, Some(entry)) => Target::Unbind {
                            rule_revision_id: entry.rule_revision_id.clone(),
                        },
                        (target, _) => target,
                    }
                };
                let keep_scene_split = matches!(
                    target,
                    Target::Restore {
                        reason: RestoreReason::SceneSplit,
                        ..
                    }
                ) && (candidate.current_is_rule_bound_output || candidate.current_is_already_bound)
                    && current_binding.get("kind").and_then(Value::as_str) == Some("bind-existing");
                let held_without_split = held_by_author && !keep_scene_split;
                let unsupported_count = if held_without_split {
                    &mut counts.held_by_author
                } else {
                    &mut counts.unsupported
                };
                let (desired_binding, desired_payload, rule_revision_ids, rewrite) =
                    match target {
                        Target::Unbind { rule_revision_id } => {
                            let Some(binding) =
                                unbind::unresolved_binding(summary, &origin_binding, excluded_entries)
                            else {
                                *unsupported_count += 1;
                                continue;
                            };
                            let mut next = candidate.current_payload.clone();
                            next["reviewPayload"]["binding"] = binding.clone();
                            next["compiledOperation"] = Value::Null;
                            (binding, next, vec![rule_revision_id], Rewrite::Unbind)
                        }
                        Target::Bound {
                            entity_ref,
                            rule_revision_ids,
                        } => {
                            let Some(next) = bind_payload_to_rule_entry(
                                &candidate.current_payload,
                                &entity_ref,
                            ) else {
                                *unsupported_count += 1;
                                continue;
                            };
                            let Some(binding) = next.pointer("/reviewPayload/binding").cloned()
                            else {
                                *unsupported_count += 1;
                                continue;
                            };
                            (binding, next, rule_revision_ids, Rewrite::Bind)
                        }
                        Target::Restore {
                            reason,
                            rule_revision_ids,
                        } => {
                            let binding = if !excluded_entries.is_empty()
                                && origin_binding.get("kind").and_then(Value::as_str)
                                    == Some("unresolved")
                            {
                                let Some(binding) = unbind::unresolved_binding(
                                    summary,
                                    &origin_binding,
                                    excluded_entries,
                                ) else {
                                    *unsupported_count += 1;
                                    continue;
                                };
                                binding
                            } else {
                                origin_binding
                            };
                            let mut next = candidate.current_payload.clone();
                            next["reviewPayload"]["binding"] = binding.clone();
                            (binding, next, rule_revision_ids, Rewrite::Restore(reason))
                        }
                    };
                if held_without_split {
                    let clears_scene_split_hold = current_binding == desired_binding
                        && conn.query_row(
                            "SELECT EXISTS(
                                SELECT 1 FROM identity_correction_applications
                                 WHERE origin_proposal_revision_id = ?1
                                   AND project_id = ?2
                                   AND reason_code = ?3
                            )",
                            params![
                                candidate.origin_revision_id,
                                payload.project_id,
                                SCENE_SPLIT_HOLD_REASON,
                            ],
                            |row| row.get::<_, bool>(0),
                        )?;
                    if !clears_scene_split_hold {
                        counts.held_by_author += 1;
                        continue;
                    }
                }
                let rule_revision_ids = if rule_revision_ids.is_empty() {
                    vec![payload.rule_revision_id.clone()]
                } else {
                    rule_revision_ids
                };

                // 場面の分かれで止める時は版を足さないので、関係の判断の有無に左右されない。
                if current_binding == desired_binding || keep_scene_split {
                    let (kind, outcome, reason) = match rewrite {
                        Rewrite::Bind | Rewrite::Unbind => ("unchanged", Outcome::Unchanged, Outcome::Unchanged.reason_code()),
                        // 版を足さない行は、2 本目の語に無い理由だけ固定の語で書く。
                        Rewrite::Restore(RestoreReason::NoRule) => ("unchanged", Outcome::Unchanged, "no-rule"),
                        Rewrite::Restore(RestoreReason::Conflict) => (
                            "conflict",
                            Outcome::Conflict,
                            Outcome::Conflict.reason_code(),
                        ),
                        Rewrite::Restore(RestoreReason::SceneSplit) => (
                            "scene_split",
                            Outcome::SceneSplit,
                            if keep_scene_split {
                                SCENE_SPLIT_HOLD_REASON
                            } else {
                                Outcome::SceneSplit.reason_code()
                            },
                        ),
                        Rewrite::Restore(RestoreReason::EntryUnavailable) => (
                            "entry_unavailable",
                            Outcome::Unchanged,
                            "entry-unavailable",
                        ),
                    };
                    increment_count(&mut counts, kind);
                    record_without_revision(
                        conn,
                        &context,
                        &candidate,
                        &rule_revision_ids,
                        outcome,
                        reason,
                        &mut application_ids_by_run,
                    )?;
                    continue;
                }

                let related = related_proposals(conn, &candidate, summary, rewrite)?;
                let related = match related {
                    RelatedProposals::Decided => {
                        counts.related_decided += 1;
                        continue;
                    }
                    RelatedProposals::Unsupported => {
                        counts.unsupported += 1;
                        continue;
                    }
                    RelatedProposals::AutoSatisfied(related) => related,
                };

                conn.execute_batch(&format!("SAVEPOINT {APPEND_SAVEPOINT}"))?;
                let appended = append_revisions(
                    conn,
                    &candidate,
                    &desired_payload,
                    &related,
                    &payload.project_id,
                    control,
                    &mut catalog_tokens,
                );
                match appended {
                    Ok(output_revision_ids) => {
                        let (reason_code, count_kind) = match rewrite {
                            Rewrite::Bind => (Outcome::Applied.reason_code(), "bound"),
                            Rewrite::Restore(reason) => (reason.reason_code(), "restored"),
                            Rewrite::Unbind => ("rule-unbound", "unbound"),
                        };
                        let mut new_application_ids = record_revision_outputs(
                            conn,
                            &context,
                            &candidate,
                            &related,
                            &rule_revision_ids,
                            &output_revision_ids,
                            reason_code,
                        )?;
                        conn.execute_batch(&format!("RELEASE SAVEPOINT {APPEND_SAVEPOINT}"))?;
                        for (relation, revision_id) in related.into_iter().zip(output_revision_ids.into_iter().skip(1)) {
                            revised_relations.push((candidate.proposal_set_id.clone(), relation.current_payload, AppendDecisionPayload {
                                run_id: candidate.run_id.clone(),
                                project_id: payload.project_id.clone(),
                                proposal_id: relation.proposal_id,
                                revision_id,
                                decision: "deferred".to_owned(),
                                decision_json: None,
                                created_by: Some("identity-correction-reapply".to_owned()),
                            }));
                        }
                        application_ids_by_run
                            .entry(candidate.run_id.clone())
                            .or_default()
                            .append(&mut new_application_ids);
                        increment_count(&mut counts, count_kind);
                    }
                    Err(error)
                        if is_stale_append_error(&error)
                            || error.chain().any(|cause| {
                                cause.to_string().starts_with("NEX_SOURCE_MISSING:")
                            }) =>
                    {
                        conn.execute_batch(&format!(
                            "ROLLBACK TO SAVEPOINT {APPEND_SAVEPOINT}; RELEASE SAVEPOINT {APPEND_SAVEPOINT}"
                        ))?;
                        counts.stale += 1;
                        record_without_revision(
                            conn,
                            &context,
                            &candidate,
                            &rule_revision_ids,
                            Outcome::Stale,
                            Outcome::Stale.reason_code(),
                            &mut application_ids_by_run,
                        )?;
                    }
                    Err(error) => {
                        let _ = conn.execute_batch(&format!(
                            "ROLLBACK TO SAVEPOINT {APPEND_SAVEPOINT}; RELEASE SAVEPOINT {APPEND_SAVEPOINT}"
                        ));
                        return Err(error);
                    }
                }
            }

            // 同じ関係の両端を当て直す場合も、最後に確定した組で照合する。
            for (set_id, relation_payload, decision) in revised_relations {
                control.check(GraphWorkStage::Source)?;
                record_reapplied_relation_match(
                    conn, decision, &set_id, cached_summary(conn, &mut summaries, &set_id)?,
                    relation_payload.get("reviewPayload").unwrap_or(&relation_payload),
                )?;
            }
            for (run_id, application_ids) in application_ids_by_run {
                if !application_ids.is_empty() {
                    append_application_change_feed(
                        conn,
                        &payload.project_id,
                        &run_id,
                        &application_ids,
                    )?;
                }
            }

            to_value(counts)
        })
    });
    result.map_err(|error| {
        if error.chain().any(|cause| {
            cause
                .to_string()
                .contains("NEX_DB_TRANSACTION_CLEANUP_UNPROVEN")
        }) {
            anyhow!("NEX_DB_TRANSACTION_CLEANUP_UNPROVEN: identity correction reapply failed")
        } else {
            anyhow!("identity correction reapply failed")
        }
    })
}

fn to_value(counts: IdentityCorrectionRuleReapplyCounts) -> anyhow::Result<Value> {
    Ok(serde_json::to_value(IdentityCorrectionRuleReapplyResult {
        counts,
    })?)
}

fn trigger_rule_surfaces(
    conn: &Connection,
    project_id: &str,
    rule_id: &str,
) -> anyhow::Result<Vec<String>> {
    let mut statement = conn.prepare(
        "SELECT surface_text FROM identity_correction_rule_revisions
          WHERE project_id = ?1 AND rule_id = ?2 AND kind = 'must-link-surface'
          ORDER BY revision_no",
    )?;
    let surfaces: Vec<String> = statement
        .query_map(params![project_id, rule_id], |row| {
            row.get::<_, Option<String>>(0)
        })?
        .filter_map(|row| row.transpose())
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .map(|surface| normalize_surface(&surface))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    anyhow::ensure!(
        surfaces.len() <= MAX_RULE_SURFACES,
        "identity correction rule lineage exceeds the surface limit"
    );
    Ok(surfaces)
}

fn load_candidates(conn: &Connection, project_id: &str) -> anyhow::Result<Vec<Candidate>> {
    let sql = format!(
        "SELECT r.id, ps.id, p.id, p.status, current_revision.id,
                current_revision.payload_json,
                current_revision.origin_kind,
                current_revision.reconciliation_envelope_json,
                current_revision.reconciliation_envelope_digest,
                origin_revision.id, origin_revision.payload_json,
                EXISTS(SELECT 1 FROM narrative_proposal_applications application
                        WHERE application.proposal_id = p.id),
                EXISTS(SELECT 1 FROM identity_correction_applications application
                        WHERE application.output_proposal_revision_id = current_revision.id),
                EXISTS(SELECT 1 FROM identity_correction_applications application
                        WHERE application.output_proposal_revision_id = current_revision.id
                          AND application.reason_code = 'rule-bound'),
                EXISTS(SELECT 1 FROM identity_correction_applications application
                        WHERE application.input_proposal_revision_id = current_revision.id
                          AND application.output_proposal_revision_id IS NULL
                          AND application.reason_code = 'already-bound')
           FROM narrative_extraction_runs r
           JOIN narrative_proposal_sets ps ON ps.run_id = r.id AND ps.project_id = r.project_id
           JOIN narrative_proposals p ON p.proposal_set_id = ps.id
           JOIN narrative_proposal_revisions current_revision
             ON current_revision.id = p.current_revision_id
            AND current_revision.proposal_id = p.id
           LEFT JOIN narrative_proposal_revisions origin_revision
             ON origin_revision.proposal_id = p.id AND origin_revision.revision_number = 1
          WHERE r.project_id = ?1
            AND r.surface_path_id = ?2
            AND ({})
            AND p.kind = 'codex.entity.bind'
          ORDER BY r.created_at, r.id, p.id",
        REVIEW_RESUMABLE_RUN_PREDICATE_SQL
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = statement
        .query_map(params![project_id, CODEX_STRUCTURE_SURFACE_PATH], |row| {
            Ok(RawCandidate {
                run_id: row.get(0)?,
                proposal_set_id: row.get(1)?,
                proposal_id: row.get(2)?,
                status: row.get(3)?,
                current_revision_id: row.get(4)?,
                current_payload_json: row.get(5)?,
                current_origin_kind: row.get(6)?,
                current_envelope_json: row.get(7)?,
                current_envelope_digest: row.get(8)?,
                origin_revision_id: row.get(9)?,
                origin_payload_json: row.get(10)?,
                is_applied: row.get(11)?,
                current_is_application_output: row.get(12)?,
                current_is_rule_bound_output: row.get(13)?,
                current_is_already_bound: row.get(14)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(|row| {
            let current_payload: Value = serde_json::from_str(&row.current_payload_json)
                .context("proposal revision payload is invalid")?;
            let origin_payload = row
                .origin_payload_json
                .map(|payload| serde_json::from_str(&payload))
                .transpose()
                .context("origin proposal revision payload is invalid")?;
            let surface = current_payload
                .pointer("/reviewPayload/canonicalName")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_default();
            Ok(Candidate {
                run_id: row.run_id,
                proposal_set_id: row.proposal_set_id,
                proposal_id: row.proposal_id,
                surface,
                status: row.status,
                current_revision_id: row.current_revision_id,
                current_payload,
                current_origin_kind: row.current_origin_kind,
                current_envelope_json: row.current_envelope_json,
                current_envelope_digest: row.current_envelope_digest,
                origin_revision_id: row.origin_revision_id,
                origin_payload,
                is_applied: row.is_applied,
                current_is_application_output: row.current_is_application_output,
                current_is_rule_bound_output: row.current_is_rule_bound_output,
                current_is_already_bound: row.current_is_already_bound,
            })
        })
        .collect()
}

fn evidence_scene_ids(origin_kind: &str, envelope_json: Option<&str>) -> Option<Vec<String>> {
    if origin_kind != "enveloped" {
        return None;
    }
    let envelope: Value = serde_json::from_str(envelope_json?).ok()?;
    if envelope.get("schemaVersion").and_then(Value::as_i64) != Some(1) {
        return None;
    }
    let scenes = envelope
        .get("evidenceSet")?
        .as_array()?
        .iter()
        .filter_map(|evidence| {
            evidence
                .get("sourceKey")
                .and_then(Value::as_str)?
                .strip_prefix("project:scene:")
                .filter(|scene_id| !scene_id.is_empty())
                .map(str::to_owned)
        })
        .collect::<BTreeSet<_>>();
    (!scenes.is_empty()).then(|| scenes.into_iter().collect())
}

fn resolve_target(
    resolution: &crate::identity_correction_resolve::ResolveSurfacesResult,
    summary: &Value,
) -> Target {
    let item = &resolution.resolutions[0];
    let mut rule_revision_ids = BTreeSet::new();
    let mut bound_entries = BTreeSet::new();
    let mut bound_scenes = 0;
    let mut has_conflict = false;
    for scene in &item.by_scene {
        match &scene.outcome {
            BindingResolution::Bound {
                entry_id,
                rule_revision_id,
                ..
            } => {
                bound_scenes += 1;
                bound_entries.insert(entry_id.clone());
                rule_revision_ids.insert(rule_revision_id.clone());
            }
            BindingResolution::Conflict {
                rule_revision_ids: conflicting_rules,
            } => {
                has_conflict = true;
                rule_revision_ids.extend(conflicting_rules.iter().cloned());
            }
            BindingResolution::None => {}
        }
    }
    let rule_revision_ids = rule_revision_ids.into_iter().collect::<Vec<_>>();
    if has_conflict {
        return Target::Restore {
            reason: RestoreReason::Conflict,
            rule_revision_ids,
        };
    }
    // 2 本目の summarizeRuleOutcome と同じ順。消えた項目の規則は、ほかに当たる規則が
    // 無い時だけ「結び先が無い」にする。
    if bound_scenes == 0 {
        let unmatched = &resolution.unmatched_rule_counts;
        let reason = if unmatched.deleted_entry > 0 || unmatched.other_project_entry > 0 {
            RestoreReason::EntryUnavailable
        } else {
            RestoreReason::NoRule
        };
        return Target::Restore {
            reason,
            rule_revision_ids,
        };
    }
    if bound_scenes != item.by_scene.len() || bound_entries.len() != 1 {
        return Target::Restore {
            reason: RestoreReason::SceneSplit,
            rule_revision_ids,
        };
    }
    let entry_id = bound_entries.into_iter().next().expect("one bound entry");
    let Some(entity_ref) = saved_catalog_ref_for_entry(summary, &entry_id) else {
        return Target::Restore {
            reason: RestoreReason::EntryUnavailable,
            rule_revision_ids,
        };
    };
    Target::Bound {
        entity_ref: entity_ref.to_owned(),
        rule_revision_ids,
    }
}

fn cached_summary<'a>(
    conn: &Connection,
    summaries: &'a mut HashMap<String, Value>,
    proposal_set_id: &str,
) -> anyhow::Result<&'a Value> {
    match summaries.entry(proposal_set_id.to_owned()) {
        std::collections::hash_map::Entry::Occupied(entry) => Ok(entry.into_mut()),
        std::collections::hash_map::Entry::Vacant(entry) => {
            Ok(entry.insert(proposal_set_summary(conn, proposal_set_id)?))
        }
    }
}

fn related_proposals(
    conn: &Connection,
    candidate: &Candidate,
    summary: &Value,
    rewrite: Rewrite,
) -> anyhow::Result<RelatedProposals> {
    let mut relation_ids = summary
        .get("relationDependencies")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(relation_id, values)| {
            values.as_array().and_then(|values| {
                values
                    .iter()
                    .any(|dependency| {
                        dependency.get("proposalId").and_then(Value::as_str)
                            == Some(candidate.proposal_id.as_str())
                    })
                    .then(|| relation_id.clone())
            })
        })
        .collect::<BTreeSet<_>>();
    let is_unbind = matches!(rewrite, Rewrite::Unbind);
    if is_unbind {
        if let Some(entity_id) = candidate
            .current_payload
            .pointer("/reviewPayload/narrativeEntityId")
            .and_then(Value::as_str)
        {
            relation_ids.extend(unbind::endpoint_relation_ids(
                conn,
                &candidate.proposal_set_id,
                entity_id,
            )?);
        }
    }
    let mut auto_satisfied = Vec::new();
    for relation_id in relation_ids {
        let row: Option<RelatedRow> = conn
            .query_row(
                "SELECT p.status, p.current_revision_id, current_revision.payload_json,
                        origin_revision.id, current_revision.reconciliation_envelope_digest,
                        decision.decision_json,
                        EXISTS(SELECT 1 FROM narrative_proposal_applications a
                                WHERE a.proposal_id = p.id),
                        current_revision.origin_kind
                   FROM narrative_proposals p
                   JOIN narrative_proposal_sets ps ON ps.id = p.proposal_set_id
                   LEFT JOIN narrative_proposal_revisions current_revision
                     ON current_revision.id = p.current_revision_id
                    AND current_revision.proposal_id = p.id
                   LEFT JOIN narrative_proposal_revisions origin_revision
                     ON origin_revision.proposal_id = p.id
                    AND origin_revision.revision_number = 1
                   LEFT JOIN narrative_proposal_decisions decision ON decision.rowid = (
                       SELECT d.rowid FROM narrative_proposal_decisions d
                        WHERE d.proposal_id = p.id AND d.revision_id = p.current_revision_id
                        ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1
                   )
                  WHERE p.id = ?1 AND p.proposal_set_id = ?2
                    AND ps.run_id = ?3 AND p.kind = 'codex.relation.create'",
                params![relation_id, candidate.proposal_set_id, candidate.run_id],
                |row| {
                    Ok(RelatedRow {
                        status: row.get(0)?,
                        current_revision_id: row.get(1)?,
                        payload_json: row.get(2)?,
                        origin_revision_id: row.get(3)?,
                        envelope_digest: row.get(4)?,
                        decision_json: row.get(5)?,
                        is_applied: row.get(6)?,
                        origin_kind: row.get(7)?,
                    })
                },
            )
            .optional()?;
        let Some(RelatedRow {
            status,
            current_revision_id,
            payload_json,
            origin_revision_id,
            envelope_digest: digest,
            decision_json: raw_decision_json,
            is_applied,
            origin_kind,
        }) = row
        else {
            continue;
        };
        let has_decision = raw_decision_json.is_some();
        let decision_json = raw_decision_json
            .as_deref()
            .and_then(|json| serde_json::from_str::<Value>(json).ok());
        let already_satisfied = status == "deferred"
            && decision_json
                .as_ref()
                .and_then(|decision| decision.get("reason"))
                .and_then(Value::as_str)
                == Some("already-satisfied");
        if is_applied
            || matches!(status.as_str(), "approved" | "rejected" | "held")
            || ((status == "deferred" || has_decision) && !already_satisfied)
            || (already_satisfied
                && has_non_noop_decision(conn, &relation_id, &current_revision_id)?)
        {
            return Ok(RelatedProposals::Decided);
        }
        if already_satisfied {
            let (Some(payload_json), Some(origin_revision_id), Some(current_envelope_digest)) =
                (payload_json, origin_revision_id, digest)
            else {
                return Ok(RelatedProposals::Unsupported);
            };
            if origin_kind.as_deref() != Some("enveloped") {
                return Ok(RelatedProposals::Unsupported);
            }
            let mut current_payload: Value = serde_json::from_str(&payload_json)
                .context("related proposal revision payload is invalid")?;
            if is_unbind {
                let Some(object) = current_payload.as_object_mut() else {
                    return Ok(RelatedProposals::Unsupported);
                };
                object.insert("compiledOperation".to_owned(), Value::Null);
            }
            auto_satisfied.push(ReapplyRelation {
                proposal_id: relation_id,
                current_revision_id,
                current_payload,
                origin_revision_id,
                current_envelope_digest,
            });
        }
    }
    Ok(RelatedProposals::AutoSatisfied(auto_satisfied))
}

fn append_revisions(
    conn: &mut Connection,
    candidate: &Candidate,
    next_payload: &Value,
    related: &[ReapplyRelation],
    project_id: &str,
    control: &mut dyn GraphWorkControl,
    catalog_tokens: &mut CatalogTokenMemo,
) -> anyhow::Result<Vec<String>> {
    let mut output_revision_ids = Vec::with_capacity(related.len() + 1);
    let run_id = candidate.run_id.clone();
    let input = AppendRevisionPayload {
        run_id: run_id.clone(),
        project_id: project_id.to_owned(),
        proposal_id: candidate.proposal_id.clone(),
        payload_json: next_payload.clone(),
        reconciliation_envelope: None,
        inherit_reconciliation_envelope: Some(ReconciliationEnvelopeInheritance {
            parent_revision_id: candidate.current_revision_id.clone(),
            expected_envelope_digest: candidate
                .current_envelope_digest
                .clone()
                .context("current proposal envelope digest is unavailable")?,
        }),
        expected_current_revision_id: candidate.current_revision_id.clone(),
        created_by: Some("identity-correction-reapply".to_string()),
    };
    control.check(GraphWorkStage::Source)?;
    output_revision_ids.push(appended_revision_id(
        append_revision_on_conn_with_catalog_tokens(conn, &input, control, Some(catalog_tokens))?,
    )?);
    for relation in related {
        control.check(GraphWorkStage::Source)?;
        let input = AppendRevisionPayload {
            run_id: run_id.clone(),
            project_id: project_id.to_owned(),
            proposal_id: relation.proposal_id.clone(),
            payload_json: relation.current_payload.clone(),
            reconciliation_envelope: None,
            inherit_reconciliation_envelope: Some(ReconciliationEnvelopeInheritance {
                parent_revision_id: relation.current_revision_id.clone(),
                expected_envelope_digest: relation.current_envelope_digest.clone(),
            }),
            expected_current_revision_id: relation.current_revision_id.clone(),
            created_by: Some("identity-correction-reapply".to_string()),
        };
        output_revision_ids.push(appended_revision_id(
            append_revision_on_conn_with_catalog_tokens(
                conn,
                &input,
                control,
                Some(catalog_tokens),
            )?,
        )?);
    }
    Ok(output_revision_ids)
}

fn appended_revision_id(result: Value) -> anyhow::Result<String> {
    result
        .get("revisionId")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .context("append revision result is missing revisionId")
}

fn record_without_revision(
    conn: &Connection,
    context: &ReapplyContext<'_>,
    candidate: &Candidate,
    rule_revision_ids: &[String],
    outcome: Outcome,
    reason_code: &str,
    application_ids_by_run: &mut BTreeMap<String, Vec<String>>,
) -> anyhow::Result<()> {
    let origin_revision_id = candidate
        .origin_revision_id
        .as_deref()
        .unwrap_or(candidate.current_revision_id.as_str());
    for rule_revision_id in rule_revision_ids {
        application_ids_by_run
            .entry(candidate.run_id.clone())
            .or_default()
            .push(insert_application_record(
                conn,
                &ApplicationRecord {
                    project_id: context.project_id,
                    origin_proposal_revision_id: origin_revision_id,
                    input_proposal_revision_id: &candidate.current_revision_id,
                    output_proposal_revision_id: None,
                    rule_revision_id,
                    route: APPLICATION_ROUTE,
                    outcome,
                    reason_code,
                    reapply_batch_id: context.batch_id,
                },
            )?);
    }
    Ok(())
}

fn record_revision_outputs(
    conn: &Connection,
    context: &ReapplyContext<'_>,
    candidate: &Candidate,
    related: &[ReapplyRelation],
    rule_revision_ids: &[String],
    output_revision_ids: &[String],
    reason_code: &str,
) -> anyhow::Result<Vec<String>> {
    anyhow::ensure!(
        output_revision_ids.len() == related.len() + 1,
        "identity correction reapply revision output is incomplete"
    );
    let origin_revision_id = candidate
        .origin_revision_id
        .as_deref()
        .unwrap_or(candidate.current_revision_id.as_str());
    let mut application_ids = Vec::new();
    for (input_revision_id, output_revision_id, origin_id) in std::iter::once((
        candidate.current_revision_id.as_str(),
        output_revision_ids[0].as_str(),
        origin_revision_id,
    ))
    .chain(related.iter().enumerate().map(|(index, relation)| {
        (
            relation.current_revision_id.as_str(),
            output_revision_ids[index + 1].as_str(),
            relation.origin_revision_id.as_str(),
        )
    })) {
        for rule_revision_id in rule_revision_ids {
            application_ids.push(insert_application_record(
                conn,
                &ApplicationRecord {
                    project_id: context.project_id,
                    origin_proposal_revision_id: origin_id,
                    input_proposal_revision_id: input_revision_id,
                    output_proposal_revision_id: Some(output_revision_id),
                    rule_revision_id,
                    route: APPLICATION_ROUTE,
                    outcome: Outcome::Applied,
                    reason_code,
                    reapply_batch_id: context.batch_id,
                },
            )?);
        }
    }
    Ok(application_ids)
}

fn increment_count(counts: &mut IdentityCorrectionRuleReapplyCounts, kind: &str) {
    match kind {
        "bound" => counts.bound += 1,
        "unbound" => counts.unbound += 1,
        "restored" => counts.restored += 1,
        "unchanged" => counts.unchanged += 1,
        "conflict" => counts.conflict += 1,
        "scene_split" => counts.scene_split += 1,
        "entry_unavailable" => counts.entry_unavailable += 1,
        _ => unreachable!("only count keys defined by the reapply response are used"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use anyhow::Context;
    use sha2::{Digest, Sha256};

    const PROJECT_ID: &str = "identity-correction-reapply-project";
    const RUN_ONE: &str = "identity-correction-reapply-run-one";
    const RUN_TWO: &str = "identity-correction-reapply-run-two";
    const SET_SUMMARY: &str = r#"{"catalog":{"entities":[{"ref":"K0001","sourceKey":"entry-1"},{"ref":"K0002","sourceKey":"entry-2"}],"types":[]}}"#;
    const NOW: &str = "2026-01-01T00:00:00.000Z";

    #[test]
    fn automatic_relation_noop_preserves_rejection_and_hold() {
        use super::super::repository::{
            append_decision, append_human_decision, is_run_resumable_for_review,
        };
        use super::super::{AppendDecisionPayload, IsRunResumableForReviewPayload};

        for decision in ["rejected", "deferred", "held", "approved"] {
            let db = fixture();
            let revision_id = db
                .with_conn(|conn| insert_relation(conn, RUN_ONE, "relation", "unreviewed", None))
                .expect("seed relation");
            let payload = |decision: &str, decision_json| AppendDecisionPayload {
                run_id: RUN_ONE.to_owned(),
                project_id: PROJECT_ID.to_owned(),
                proposal_id: "relation".to_owned(),
                revision_id: revision_id.clone(),
                decision: decision.to_owned(),
                decision_json,
                created_by: None,
            };
            let human =
                append_human_decision(&db, payload(decision, None)).expect("author decision");
            let automatic = append_decision(
                &db,
                payload(
                    "deferred",
                    Some(json!({"reason": "already-satisfied", "existingRelationRef": "R0001"})),
                ),
            );
            if decision == "approved" {
                assert!(automatic.is_ok());
                continue;
            }
            assert!(automatic.is_err(), "{decision}");
            assert_eq!(proposal_state(&db, "relation").0, decision);
            db.with_conn(|conn| {
                let ids = conn
                    .prepare("SELECT id FROM narrative_proposal_decisions WHERE proposal_id = 'relation'")?
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                assert_eq!(ids, [human["decisionId"].as_str().expect("decision ID")]);
                Ok(())
            })
            .expect("only the author's decision is present");
            let is_resumable = || {
                is_run_resumable_for_review(
                    &db,
                    IsRunResumableForReviewPayload {
                        project_id: PROJECT_ID.to_owned(),
                        run_id: RUN_ONE.to_owned(),
                        surface_path_id: CODEX_STRUCTURE_SURFACE_PATH.to_owned(),
                    },
                )
                .expect("check remaining review")
                .resumable
            };
            assert_eq!(is_resumable(), decision != "rejected");
            append_human_decision(&db, payload("rejected", None)).expect("finish review");
            assert!(!is_resumable());
        }
    }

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
            for scene_id in ["scene-1", "scene-2", "scene-3"] {
                conn.execute(
                    "INSERT INTO tree_nodes (id, project_id, node_type, content, version, updated_at)
                     VALUES (?1, ?2, 'scene', '{}', 1, ?3)",
                    params![scene_id, PROJECT_ID, NOW],
                )?;
            }
            for (entry_id, name) in [("entry-1", "Ren"), ("entry-2", "Mira") ] {
                conn.execute(
                    "INSERT INTO codex_entries (id, project_id, type, name)
                     VALUES (?1, ?2, 'character', ?3)",
                    params![entry_id, PROJECT_ID, name],
                )?;
            }
            create_run(conn, RUN_ONE, "running")?;
            insert_rule(
                conn,
                "rule-current",
                "rule-current",
                1,
                None,
                "active",
                "any",
                None,
                "Mira",
                "entry-2",
            )?;
            Ok(())
        })
        .expect("seed fixture");
        db
    }

    fn create_run(conn: &Connection, run_id: &str, status: &str) -> anyhow::Result<()> {
        let task_id = format!("task-{run_id}");
        let set_id = format!("{run_id}-set");
        conn.execute(
            "INSERT INTO narrative_extraction_runs
                (id, project_id, surface_path_id, scope_json, spec_json, spec_digest,
                 status, created_at)
             VALUES (?1, ?2, 'codex/structure-extract', '{}', '{}', 'test', ?3, ?4)",
            params![run_id, PROJECT_ID, status, NOW],
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_tasks
                (id, run_id, task_kind, status, created_at)
             VALUES (?1, ?2, 'test', 'completed', ?3)",
            params![task_id, run_id, NOW],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_sets
                (id, run_id, project_id, set_kind, summary_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'test', ?4, ?5, ?5)",
            params![set_id, run_id, PROJECT_ID, SET_SUMMARY, NOW],
        )?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)] // 試験の行を並べる補助
    fn insert_rule(
        conn: &Connection,
        revision_id: &str,
        rule_id: &str,
        revision_no: i64,
        supersedes: Option<&str>,
        state: &str,
        scope_kind: &str,
        scene_id: Option<&str>,
        surface: &str,
        entry_id: &str,
    ) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO identity_correction_rule_revisions
                (id, project_id, rule_id, revision_no, supersedes_revision_id, state, kind,
                 scope_kind, scope_scene_id, surface_text, entry_id, reason, provenance_kind,
                 actor_id, created_at, request_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'must-link-surface', ?7, ?8, ?9, ?10,
                     'PRIVATE RULE TEXT', 'test', 'test', ?11, ?1)",
            params![
                revision_id,
                PROJECT_ID,
                rule_id,
                revision_no,
                supersedes,
                state,
                scope_kind,
                scene_id,
                surface,
                entry_id,
                NOW,
            ],
        )?;
        Ok(())
    }

    fn proposal_envelope(
        conn: &Connection,
        run_id: &str,
        scene_ids: &[&str],
    ) -> anyhow::Result<(String, String)> {
        let catalog_key = format!("project:codex-catalog:{PROJECT_ID}");
        let catalog = super::super::source_revision::resolve_source_revision(
            conn,
            PROJECT_ID,
            run_id,
            "codex-catalog",
            &catalog_key,
        )?;
        let mut read_set = vec![json!({
            "kind": "projection",
            "inputRef": catalog_key,
            "sourceKind": "codex-catalog",
            "revisionToken": catalog.revision_token,
        })];
        let mut source_basis = vec![json!({
            "revisionToken": catalog.revision_token,
            "sourceKey": catalog_key,
            "sourceKind": "codex-catalog",
        })];
        let mut evidence_set = Vec::new();
        for scene_id in scene_ids {
            let scene_key = format!("project:scene:{scene_id}");
            let scene = super::super::source_revision::resolve_source_revision(
                conn,
                PROJECT_ID,
                run_id,
                "scene-body",
                &scene_key,
            )?;
            read_set.push(json!({
                "kind": "snapshot-document",
                "inputRef": scene_key,
                "sourceKind": "scene-body",
                "revisionToken": scene.revision_token,
            }));
            source_basis.push(json!({
                "revisionToken": scene.revision_token,
                "sourceKey": scene_key,
                "sourceKind": "scene-body",
            }));
            evidence_set.push(json!({
                "evidenceRef": scene_key,
                "documentRef": scene_key,
                "sourceKey": scene_key,
                "revisionToken": scene.revision_token,
                "quote": "Scene evidence.",
                "quoteDigest": format!(
                    "sha256:{}",
                    Sha256::digest(b"Scene evidence.")
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect::<String>()
                ),
            }));
        }
        let envelope = json!({
            "changeKind": "revise",
            "readSetDigest": format!(
                "sha256:{}",
                super::super::commit::digest_plan(&Value::Array(read_set.clone()))
            ),
            "readSet": read_set,
            "evidenceSet": evidence_set,
            "sourceBasis": source_basis,
            "proposalSchemaVersion": "1",
            "proposalSchemaId": "test.proposal",
            "reconcilerVersion": "1.0.0",
            "reconcilerId": "test.reconciler",
            "taskId": format!("task-{run_id}"),
            "runId": run_id,
            "schemaVersion": 1,
        });
        let validated = super::super::reconciliation_envelope::validate_reconciliation_envelope(
            conn,
            PROJECT_ID,
            run_id,
            Some(&envelope),
        )?
        .context("fixture envelope validates")?;
        Ok((validated.canonical_json, validated.digest))
    }

    #[allow(clippy::too_many_arguments)] // 試験の行を並べる補助
    fn insert_entity(
        conn: &Connection,
        run_id: &str,
        proposal_id: &str,
        surface: &str,
        status: &str,
        origin_binding: Value,
        current_binding: Value,
        current_revision_number: i64,
        rule_bound_output: bool,
        origin_kind: &str,
        scene_ids: &[&str],
    ) -> anyhow::Result<(String, String)> {
        let set_id = format!("{run_id}-set");
        let origin_revision_id = format!("{proposal_id}-r1");
        let current_revision_id = if current_revision_number == 1 {
            origin_revision_id.clone()
        } else {
            format!("{proposal_id}-r{current_revision_number}")
        };
        let origin_payload = entity_payload(surface, origin_binding);
        let current_payload = if current_revision_number == 1 {
            origin_payload.clone()
        } else {
            entity_payload(surface, current_binding)
        };
        let envelope = if origin_kind == "enveloped" {
            Some(proposal_envelope(conn, run_id, scene_ids)?)
        } else {
            None
        };
        let envelope_json = envelope.as_ref().map(|value| value.0.as_str());
        let envelope_digest = envelope.as_ref().map(|value| value.1.as_str());
        conn.execute(
            "INSERT INTO narrative_proposals
                (id, proposal_set_id, proposal_key, kind, status, payload_json,
                 current_revision_id, created_at, updated_at)
             VALUES (?1, ?2, ?1, 'codex.entity.bind', ?3, ?4, ?5, ?6, ?6)",
            params![
                proposal_id,
                set_id,
                status,
                current_payload.to_string(),
                current_revision_id,
                NOW,
            ],
        )?;
        for (revision_id, revision_number, payload) in [
            (origin_revision_id.as_str(), 1, &origin_payload),
            (
                current_revision_id.as_str(),
                current_revision_number,
                &current_payload,
            ),
        ]
        .into_iter()
        .take(if current_revision_number == 1 { 1 } else { 2 })
        {
            conn.execute(
                "INSERT INTO narrative_proposal_revisions
                    (id, proposal_id, revision_number, payload_json, origin_kind,
                     reconciliation_envelope_json, reconciliation_envelope_digest,
                     created_at, created_by)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'test')",
                params![
                    revision_id,
                    proposal_id,
                    revision_number,
                    payload.to_string(),
                    origin_kind,
                    envelope_json,
                    envelope_digest,
                    NOW,
                ],
            )?;
        }
        if rule_bound_output {
            conn.execute(
                "INSERT INTO identity_correction_applications
                    (id, project_id, origin_proposal_revision_id, input_proposal_revision_id,
                     output_proposal_revision_id, rule_revision_id, route, outcome, reason_code,
                     reapply_batch_id, created_at)
                 VALUES (?1, ?2, ?3, ?3, ?4, 'rule-current', 'extraction', 'applied',
                         'rule-bound', ?1, ?5)",
                params![
                    format!("seed-application-{proposal_id}"),
                    PROJECT_ID,
                    origin_revision_id,
                    current_revision_id,
                    NOW,
                ],
            )?;
        }
        Ok((origin_revision_id, current_revision_id))
    }

    fn insert_relation(
        conn: &Connection,
        run_id: &str,
        relation_id: &str,
        status: &str,
        decision_reason: Option<&str>,
    ) -> anyhow::Result<String> {
        let set_id = format!("{run_id}-set");
        let revision_id = format!("{relation_id}-r1");
        let payload = json!({"version": 1, "reviewPayload": {}, "compiledOperation": null});
        let (envelope_json, envelope_digest) = proposal_envelope(conn, run_id, &["scene-1"])?;
        conn.execute(
            "INSERT INTO narrative_proposals
                (id, proposal_set_id, proposal_key, kind, status, payload_json,
                 current_revision_id, created_at, updated_at)
             VALUES (?1, ?2, ?1, 'codex.relation.create', ?3, ?4, ?5, ?6, ?6)",
            params![
                relation_id,
                set_id,
                status,
                payload.to_string(),
                revision_id,
                NOW
            ],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id, proposal_id, revision_number, payload_json, origin_kind,
                 reconciliation_envelope_json, reconciliation_envelope_digest,
                 created_at, created_by)
             VALUES (?1, ?2, 1, ?3, 'enveloped', ?4, ?5, ?6, 'test')",
            params![
                revision_id,
                relation_id,
                payload.to_string(),
                envelope_json,
                envelope_digest,
                NOW
            ],
        )?;
        if let Some(reason) = decision_reason {
            conn.execute(
                "INSERT INTO narrative_proposal_decisions
                    (id, proposal_id, revision_id, decision, decision_json, created_at, created_by)
                 VALUES (?1, ?2, ?3, 'deferred', ?4, ?5, 'test')",
                params![
                    format!("decision-{relation_id}"),
                    relation_id,
                    revision_id,
                    json!({"reason": reason}).to_string(),
                    NOW,
                ],
            )?;
        }
        Ok(revision_id)
    }

    fn add_relation_dependency(
        conn: &Connection,
        run_id: &str,
        relation_id: &str,
        proposal_id: &str,
    ) -> anyhow::Result<()> {
        let set_id = format!("{run_id}-set");
        let raw: String = conn.query_row(
            "SELECT summary_json FROM narrative_proposal_sets WHERE id = ?1",
            [&set_id],
            |row| row.get(0),
        )?;
        let mut summary: Value = serde_json::from_str(&raw)?;
        if summary.get("relationDependencies").is_none() {
            summary["relationDependencies"] = json!({});
        }
        summary["relationDependencies"][relation_id] = json!([{"proposalId": proposal_id}]);
        conn.execute(
            "UPDATE narrative_proposal_sets SET summary_json = ?1 WHERE id = ?2",
            params![summary.to_string(), set_id],
        )?;
        Ok(())
    }

    /// 適用の記録の 1 行（project、origin、input、output、規則の版、route、outcome、理由、batch）。
    type ApplicationRow = (
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
    );

    fn reapply(db: &Database, rule_revision_id: &str) -> anyhow::Result<Value> {
        identity_correction_rule_reapply(
            db,
            IdentityCorrectionRuleReapplyPayload {
                project_id: PROJECT_ID.to_owned(),
                rule_revision_id: rule_revision_id.to_owned(),
            },
        )
    }

    fn reapply_application_count(db: &Database) -> i64 {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM identity_correction_applications WHERE route = 'reapply'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("count reapply records")
    }

    fn proposal_state(db: &Database, proposal_id: &str) -> (String, String, i64, Value) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT p.status, p.current_revision_id, revision.revision_number,
                        revision.payload_json
                   FROM narrative_proposals p
                   JOIN narrative_proposal_revisions revision
                     ON revision.id = p.current_revision_id
                  WHERE p.id = ?1",
                [proposal_id],
                |row| {
                    let payload: String = row.get(3)?;
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        serde_json::from_str(&payload).expect("proposal payload JSON"),
                    ))
                },
            )?)
        })
        .expect("read proposal state")
    }

    #[test]
    fn counts_bound_unchanged_and_protected_proposals() {
        let db = fixture();
        db.with_conn(|conn| {
            insert_entity(
                conn,
                RUN_ONE,
                "bound",
                "Mira",
                "unreviewed",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "unchanged",
                "Mira",
                "unreviewed",
                bound_to("Mira", "K0002")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "author-edited",
                "Mira",
                "unreviewed",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                bound_to("Mira", "K0001")["reviewPayload"]["binding"].clone(),
                2,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "held-by-author",
                "Mira",
                "held",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "deferred-by-author",
                "Mira",
                "deferred",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "held-by-rule",
                "Mira",
                "held",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                bound_to("Mira", "K0001")["reviewPayload"]["binding"].clone(),
                2,
                true,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "approved",
                "Mira",
                "approved",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "unsupported",
                "Mira",
                "unreviewed",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "legacy-unbound",
                &["scene-1"],
            )?;
            Ok(())
        })
        .expect("seed candidates");

        let result = reapply(&db, "rule-current").expect("reapply current rule");
        let counts = &result["counts"];
        assert_eq!(counts["bound"], 2);
        assert_eq!(counts["unchanged"], 1);
        assert_eq!(counts["authorEdited"], 1);
        assert_eq!(counts["heldByAuthor"], 2);
        assert_eq!(counts["approved"], 1);
        assert_eq!(counts["unsupported"], 1);
        assert_eq!(reapply_application_count(&db), 3);
        assert_eq!(proposal_state(&db, "held-by-rule").0, "unreviewed");
        assert_eq!(result.as_object().expect("response object").len(), 1);
    }

    #[test]
    fn restores_withdrawn_or_conflicted_bindings_to_the_origin() {
        let db = fixture();
        db.with_conn(|conn| {
            insert_rule(
                conn,
                "rule-current-r2",
                "rule-current",
                2,
                Some("rule-current"),
                "active",
                "any",
                None,
                "Mira-removed",
                "entry-1",
            )?;
            insert_rule(
                conn,
                "rule-current-r3",
                "rule-current",
                3,
                Some("rule-current-r2"),
                "active",
                "any",
                None,
                "Mira-current",
                "entry-2",
            )?;
            insert_rule(
                conn,
                "rule-conflict-a",
                "rule-conflict-a",
                1,
                None,
                "active",
                "any",
                None,
                "Mira",
                "entry-1",
            )?;
            insert_rule(
                conn,
                "rule-conflict-b",
                "rule-conflict-b",
                1,
                None,
                "active",
                "any",
                None,
                "Mira",
                "entry-2",
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "withdrawn",
                "Mira-removed",
                "unreviewed",
                create_new("Mira-removed")["reviewPayload"]["binding"].clone(),
                bound_to("Mira-removed", "K0001")["reviewPayload"]["binding"].clone(),
                2,
                true,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "conflicted",
                "Mira",
                "unreviewed",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                bound_to("Mira", "K0001")["reviewPayload"]["binding"].clone(),
                2,
                true,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "new-surface",
                "Mira-current",
                "unreviewed",
                create_new("Mira-current")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            Ok(())
        })
        .expect("seed revised and withdrawn rules");

        let result = reapply(&db, "rule-current-r3").expect("restore prior bindings");
        assert_eq!(result["counts"]["restored"], 2);
        assert_eq!(result["counts"]["bound"], 1);
        assert_eq!(
            proposal_state(&db, "withdrawn").3["reviewPayload"]["binding"]["kind"],
            "create-new"
        );
        assert_eq!(
            proposal_state(&db, "conflicted").3["reviewPayload"]["binding"]["kind"],
            "create-new"
        );
        let reasons: Vec<String> = db
            .with_conn(|conn| {
                Ok(conn
                    .prepare("SELECT reason_code FROM identity_correction_applications WHERE route = 'reapply' ORDER BY rowid")?
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .expect("read reapply reasons");
        let mut reasons = reasons;
        reasons.sort();
        assert_eq!(
            reasons,
            vec![
                "restored-conflict".to_owned(),
                "restored-conflict".to_owned(),
                "restored-no-rule".to_owned(),
                "rule-bound".to_owned(),
            ]
        );
    }

    #[test]
    fn retains_rule_bound_proposals_when_rule_changes_split_their_scenes() {
        for (trigger, original, state, replacement, scope, scene) in [
            (
                "retire-global",
                "rule-current",
                "retired",
                "entry-2",
                "any",
                None,
            ),
            (
                "retire-scene",
                "scene-2-rule",
                "retired",
                "entry-2",
                "exact",
                Some("scene-2"),
            ),
            (
                "replace-scene",
                "scene-2-rule",
                "active",
                "entry-1",
                "exact",
                Some("scene-2"),
            ),
        ] {
            let db = fixture();
            db.with_conn(|conn| {
                insert_rule(
                    conn,
                    "scene-2-rule",
                    "scene-2-rule",
                    1,
                    None,
                    "active",
                    "exact",
                    Some("scene-2"),
                    "Mira",
                    "entry-2",
                )?;
                for (id, status, revision, changed, scenes) in [
                    ("bound", "unreviewed", 2, true, &["scene-1", "scene-2"][..]),
                    (
                        "already-bound",
                        "unreviewed",
                        1,
                        false,
                        &["scene-1", "scene-2"],
                    ),
                    (
                        "held-already-bound",
                        "held",
                        1,
                        false,
                        &["scene-1", "scene-2"],
                    ),
                    ("held", "held", 2, true, &["scene-1", "scene-2"]),
                    ("approved", "approved", 2, true, &["scene-1", "scene-2"]),
                    ("applied", "approved", 1, false, &["scene-1", "scene-2"]),
                    ("edited", "unreviewed", 2, false, &["scene-1", "scene-2"]),
                    ("related", "unreviewed", 2, true, &["scene-1", "scene-2"]),
                    ("unsplit", "unreviewed", 2, true, &["scene-3"]),
                ] {
                    let bound = bound_to("Mira", "K0002")["reviewPayload"]["binding"].clone();
                    let origin = if revision == 1 {
                        bound.clone()
                    } else {
                        create_new("Mira")["reviewPayload"]["binding"].clone()
                    };
                    insert_entity(
                        conn,
                        RUN_ONE,
                        id,
                        "Mira",
                        status,
                        origin,
                        bound,
                        revision,
                        changed,
                        "enveloped",
                        scenes,
                    )?;
                }
                for revision in ["already-bound-r1", "held-already-bound-r1"] {
                    insert_application_record(
                        conn,
                        &ApplicationRecord {
                            project_id: PROJECT_ID,
                            origin_proposal_revision_id: revision,
                            input_proposal_revision_id: revision,
                            output_proposal_revision_id: None,
                            rule_revision_id: "rule-current",
                            route: "extraction",
                            outcome: Outcome::Unchanged,
                            reason_code: "already-bound",
                            reapply_batch_id: "already-bound-test",
                        },
                    )?;
                }
                mark_applied(conn, "applied")?;
                insert_relation(
                    conn,
                    RUN_ONE,
                    "auto-relation",
                    "deferred",
                    Some("already-satisfied"),
                )?;
                add_relation_dependency(conn, RUN_ONE, "auto-relation", "bound")?;
                insert_relation(conn, RUN_ONE, "decided-relation", "held", None)?;
                add_relation_dependency(conn, RUN_ONE, "decided-relation", "related")?;
                let scene_one_entry = if trigger == "replace-scene" {
                    "entry-2"
                } else {
                    "entry-1"
                };
                insert_rule(
                    conn,
                    "scene-1-rule",
                    "scene-1-rule",
                    1,
                    None,
                    "active",
                    "exact",
                    Some("scene-1"),
                    "Mira",
                    scene_one_entry,
                )?;
                insert_rule(
                    conn,
                    trigger,
                    original,
                    2,
                    Some(original),
                    state,
                    scope,
                    scene,
                    "Mira",
                    replacement,
                )?;
                Ok(())
            })
            .expect("場面例外と確認状態を用意");

            // 撤回・置き換え後も、項目と関係の現行版を維持する。
            let unchanged = [
                "bound",
                "already-bound",
                "held-already-bound",
                "held",
                "approved",
                "applied",
                "edited",
                "related",
                "auto-relation",
                "decided-relation",
            ];
            let before = unchanged.map(|id| proposal_state(&db, id));
            let result = reapply(&db, trigger).expect("規則の当て直し");
            assert_eq!(result["counts"]["sceneSplit"], 5, "{trigger}");
            assert_eq!(result["counts"]["bound"], 0, "{trigger}");
            assert_eq!(
                result["counts"]["restored"],
                if trigger == "retire-global" { 1 } else { 0 },
                "{trigger}"
            );
            assert_eq!(
                result["counts"]["unchanged"],
                if trigger == "retire-global" { 0 } else { 1 },
                "{trigger}"
            );
            assert_eq!(result["counts"]["approved"], 1, "{trigger}");
            assert_eq!(result["counts"]["authorEdited"], 1, "{trigger}");
            // 判断済みの関係があっても、分かれる提案は止める（関係の版は変えない）。
            assert_eq!(result["counts"]["relatedDecided"], 0, "{trigger}");
            assert_eq!(total_counts(&result), 8, "{trigger}");
            assert_eq!(
                unchanged.map(|id| proposal_state(&db, id)),
                before,
                "{trigger}"
            );
            assert_eq!(
                proposal_state(&db, "unsplit").3["reviewPayload"]["binding"]["kind"],
                if trigger == "retire-global" {
                    "create-new"
                } else {
                    "bind-existing"
                },
                "{trigger}"
            );

            let review = super::super::repository::get_run_review_bundle(
                &db,
                RUN_ONE.to_owned(),
                PROJECT_ID.to_owned(),
            )
            .expect("確認画面を読み直す");
            for id in [
                "bound",
                "already-bound",
                "held",
                "held-already-bound",
                "related",
            ] {
                let row = review["proposals"]
                    .as_array()
                    .expect("提案の一覧")
                    .iter()
                    .find(|row| row["proposalId"] == id)
                    .expect("対象の提案");
                assert_eq!(row["identityRuleBound"], true, "{trigger}: {id}");
                assert_eq!(row["identityRuleChanged"], true, "{trigger}: {id}");
            }
        }
    }

    fn scene_split_held_fixture() -> Database {
        let db = fixture();
        db.with_conn(|conn| {
            let binding = bound_to("Mira", "K0002")["reviewPayload"]["binding"].clone();
            let (_, revision_id) = insert_entity(
                conn,
                RUN_ONE,
                "held-already-bound",
                "Mira",
                "held",
                binding.clone(),
                binding,
                1,
                false,
                "enveloped",
                &["scene-1", "scene-2"],
            )?;
            insert_application_record(
                conn,
                &ApplicationRecord {
                    project_id: PROJECT_ID,
                    origin_proposal_revision_id: &revision_id,
                    input_proposal_revision_id: &revision_id,
                    output_proposal_revision_id: None,
                    rule_revision_id: "rule-current",
                    route: "extraction",
                    outcome: Outcome::Unchanged,
                    reason_code: "already-bound",
                    reapply_batch_id: "already-bound-test",
                },
            )?;
            insert_rule(
                conn,
                "scene-exception",
                "scene-exception",
                1,
                None,
                "active",
                "exact",
                Some("scene-1"),
                "Mira",
                "entry-1",
            )
        })
        .expect("保留中の提案と場面例外を用意");
        let result = reapply(&db, "scene-exception").expect("場面例外を当て直す");
        assert_eq!(result["counts"]["sceneSplit"], 1);
        assert_eq!(scene_split_held_review(&db)["identityRuleChanged"], true);
        db
    }

    fn scene_split_held_review(db: &Database) -> Value {
        let review = super::super::repository::get_run_review_bundle(
            db,
            RUN_ONE.to_owned(),
            PROJECT_ID.to_owned(),
        )
        .expect("確認画面を読み直す");
        review["proposals"]
            .as_array()
            .expect("提案の一覧")
            .iter()
            .find(|row| row["proposalId"] == "held-already-bound")
            .expect("保留にした提案")
            .clone()
    }

    #[test]
    fn clears_resolved_scene_split_hold_without_appending_revision() {
        let db = scene_split_held_fixture();
        let before = proposal_state(&db, "held-already-bound");
        assert_eq!(before.0, "held");
        assert_eq!(before.2, 1);
        db.with_conn(|conn| {
            insert_rule(
                conn,
                "retire-scene-exception",
                "scene-exception",
                2,
                Some("scene-exception"),
                "retired",
                "exact",
                Some("scene-1"),
                "Mira",
                "entry-1",
            )
        })
        .expect("残っていた場面例外を撤回");
        let result = reapply(&db, "retire-scene-exception").expect("撤回を当て直す");
        assert_eq!(scene_split_held_review(&db)["identityRuleChanged"], false);
        assert_eq!(proposal_state(&db, "held-already-bound"), before);
        assert_eq!(result["counts"]["unchanged"], 1);
        assert_eq!(result["counts"]["heldByAuthor"], 0);
    }

    #[test]
    fn keeps_scene_split_hold_for_summary_edit_until_binding_target_changes() {
        let db = scene_split_held_fixture();
        let (_, mut revision_id, _, mut payload) = proposal_state(&db, "held-already-bound");
        for (revision_number, field, value, blocked) in [
            (
                2,
                "/reviewPayload/binding/enrichment/summary",
                json!({"kind": "fill-if-empty", "value": "要約の追記"}),
                true,
            ),
            (3, "/reviewPayload/binding/entityRef", json!("K0001"), false),
        ] {
            *payload.pointer_mut(field).expect("編集する項目") = value;
            let appended = super::super::repository::append_revision(
                &db,
                AppendRevisionPayload {
                    run_id: RUN_ONE.to_owned(),
                    project_id: PROJECT_ID.to_owned(),
                    proposal_id: "held-already-bound".to_owned(),
                    payload_json: payload.clone(),
                    expected_current_revision_id: revision_id,
                    created_by: None,
                    reconciliation_envelope: None,
                    inherit_reconciliation_envelope: None,
                },
            )
            .expect("編集した版を追加");
            revision_id = appended["revisionId"]
                .as_str()
                .expect("追加した版の ID")
                .to_owned();
            assert_eq!(appended["revisionNumber"], revision_number);
            let row = scene_split_held_review(&db);
            assert_eq!(row["currentRevisionId"], revision_id);
            assert_eq!(row["identityRuleChanged"], blocked);
        }
    }

    #[test]
    fn counts_conflict_scene_split_and_unavailable_without_appending() {
        for (scenario, count_key, scenes) in [
            ("conflict", "conflict", vec!["scene-1"]),
            ("scene-split", "sceneSplit", vec!["scene-1", "scene-2"]),
            ("entry-unavailable", "entryUnavailable", vec!["scene-1"]),
        ] {
            let db = fixture();
            db.with_conn(|conn| {
                match scenario {
                    "conflict" => insert_rule(
                        conn,
                        "rule-conflict",
                        "rule-conflict",
                        1,
                        None,
                        "active",
                        "any",
                        None,
                        "Mira",
                        "entry-1",
                    )?,
                    "scene-split" => insert_rule(
                        conn,
                        "rule-scene-2",
                        "rule-scene-2",
                        1,
                        None,
                        "active",
                        "exact",
                        Some("scene-2"),
                        "Mira",
                        "entry-1",
                    )?,
                    "entry-unavailable" => {
                        conn.execute(
                            "INSERT INTO codex_entries (id, project_id, type, name)
                             VALUES ('entry-unlisted', ?1, 'character', 'Unlisted')",
                            [PROJECT_ID],
                        )?;
                        insert_rule(
                            conn,
                            "rule-current-unlisted",
                            "rule-current",
                            2,
                            Some("rule-current"),
                            "active",
                            "any",
                            None,
                            "Mira",
                            "entry-unlisted",
                        )?;
                    }
                    _ => unreachable!(),
                }
                insert_entity(
                    conn,
                    RUN_ONE,
                    "classification",
                    "Mira",
                    "unreviewed",
                    create_new("Mira")["reviewPayload"]["binding"].clone(),
                    Value::Null,
                    1,
                    false,
                    "enveloped",
                    &scenes,
                )?;
                Ok(())
            })
            .expect("seed classification case");

            let result = reapply(&db, "rule-current").expect("classify without revision");
            assert_eq!(result["counts"][count_key], 1, "{scenario}");
            assert_eq!(proposal_state(&db, "classification").1, "classification-r1");
            assert!(reapply_application_count(&db) >= 1, "{scenario}");
        }
    }

    #[test]
    fn a_deferred_related_proposal_without_auto_satisfied_reason_blocks_reapply() {
        let db = fixture();
        db.with_conn(|conn| {
            insert_entity(
                conn,
                RUN_ONE,
                "entity-dependent",
                "Mira",
                "unreviewed",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            insert_relation(conn, RUN_ONE, "relation-deferred", "deferred", None)?;
            add_relation_dependency(conn, RUN_ONE, "relation-deferred", "entity-dependent")?;
            Ok(())
        })
        .expect("seed deferred dependency");

        let result = reapply(&db, "rule-current").expect("preserve deferred relation");
        assert_eq!(result["counts"]["relatedDecided"], 1);
        assert_eq!(reapply_application_count(&db), 0);
        assert_eq!(
            proposal_state(&db, "entity-dependent").1,
            "entity-dependent-r1"
        );
    }

    #[test]
    fn already_satisfied_relation_is_revised_and_returns_to_unreviewed() {
        let db = fixture();
        let relation_payload =
            json!({"version": 1, "reviewPayload": {}, "compiledOperation": null});
        db.with_conn(|conn| {
            insert_entity(
                conn,
                RUN_ONE,
                "entity-dependent",
                "Mira",
                "unreviewed",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            insert_relation(
                conn,
                RUN_ONE,
                "relation-satisfied",
                "deferred",
                Some("already-satisfied"),
            )?;
            add_relation_dependency(conn, RUN_ONE, "relation-satisfied", "entity-dependent")?;
            Ok(())
        })
        .expect("seed already-satisfied dependency");

        let result = reapply(&db, "rule-current").expect("reapply and reset related proposal");
        assert_eq!(result["counts"]["bound"], 1);
        let relation = proposal_state(&db, "relation-satisfied");
        assert_eq!(relation.0, "unreviewed");
        assert_eq!(relation.2, 2);
        assert_eq!(relation.3, relation_payload);
        assert_eq!(reapply_application_count(&db), 2);
    }

    fn seed_relation_rematch(db: &Database, target_ref: &str, label: &str) {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name)
                 VALUES ('entry-3', ?1, 'character', 'Other')", [PROJECT_ID],
            )?;
            for (id, name, reference) in [("left", "Ren", "K0001"), ("target", "Mira", target_ref)] {
                insert_entity(
                    conn, RUN_ONE, id, name, "unreviewed",
                    bound_to(name, reference)["reviewPayload"]["binding"].clone(),
                    Value::Null, 1, false, "enveloped", &["scene-1"],
                )?;
                let json = format!("json_set(payload_json, '$.reviewPayload.narrativeEntityId', '{id}')");
                conn.execute(&format!("UPDATE narrative_proposals SET payload_json = {json} WHERE id = ?1"), [id])?;
                conn.execute(&format!("UPDATE narrative_proposal_revisions SET payload_json = {json} WHERE proposal_id = ?1"), [id])?;
            }
            insert_relation(conn, RUN_ONE, "relation", "deferred", Some("already-satisfied"))?;
            let relation = json!({
                "version": 1,
                "reviewPayload": {
                    "subjectEntityId": "target", "objectEntityId": "missing",
                    "relation": {"relationType": "knows", "directionality": "directed",
                        "forwardLabel": label, "inverseLabel": "知られる"}
                },
                "compiledOperation": {"kind": "codex.relation.create", "payload": {}}
            });
            conn.execute("UPDATE narrative_proposals SET payload_json = ?1 WHERE id = 'relation'", [relation.to_string()])?;
            conn.execute("UPDATE narrative_proposal_revisions SET payload_json = ?1 WHERE proposal_id = 'relation'", [relation.to_string()])?;
            let mut summary: Value = serde_json::from_str(SET_SUMMARY)?;
            summary["catalog"]["entities"].as_array_mut().expect("saved entries")
                .push(json!({"ref": "K0003", "sourceKey": "entry-3"}));
            summary["relationDependencies"] = json!({"relation": [
                {"kind": "requires-resolution", "proposalId": "target"},
                {"kind": "requires-resolution", "proposalId": "left"}
            ]});
            summary["existingRelations"] = json!([
                {"ref": "R0001", "semanticKey": format!("d\t{PROJECT_ID}\tentry-2\tentry-1\tknows\t知人\t知られる")},
                {"ref": "R0002", "semanticKey": format!("d\t{PROJECT_ID}\tentry-3\tentry-1\tknows\t知人\t知られる")}
            ]);
            conn.execute(
                "UPDATE narrative_proposal_sets SET set_kind = 'codex.structure.extract.review@1', summary_json = ?1",
                [summary.to_string()],
            )?;
            Ok(())
        }).expect("seed saved catalog and relation");
    }

    /// 開き直し（作者の選び直しの経路）は、規則の当て直しからは入らない。当て直しは、承認の後で
    /// 自動の適用不要になった関係も作者の判断があるものとして触らない。
    #[test]
    fn rule_reapply_never_reopens_an_approved_relation() {
        use super::super::repository::{append_decision, append_human_decision};

        let db = fixture();
        seed_relation_rematch(&db, "K0001", "知人");
        let decision = |status: &str, decision_json| AppendDecisionPayload {
            run_id: RUN_ONE.to_owned(),
            project_id: PROJECT_ID.to_owned(),
            proposal_id: "relation".to_owned(),
            revision_id: "relation-r1".to_owned(),
            decision: status.to_owned(),
            decision_json,
            created_by: None,
        };
        append_human_decision(&db, decision("approved", None)).expect("author approval");
        let noop = json!({"reason": "already-satisfied", "existingRelationRef": "R0001"});
        append_decision(&db, decision("deferred", Some(noop))).expect("automatic noop");
        let before = proposal_state(&db, "relation");
        reapply(&db, "rule-current").expect("reapply");
        assert_eq!(proposal_state(&db, "relation"), before);
        // 開き直しを呼ぶのは、作者の版の追加の入口の 1 か所だけ。
        let calls = include_str!("repository.rs")
            .matches("reopen_after_entity_rebind(")
            .count();
        assert_eq!(calls, 1);
    }

    #[test]
    fn reapplied_relation_matches_saved_catalog_after_binding() {
        for (label, expected_status) in [
            ("　知人  ", "deferred"),
            ("\u{feff}知人", "deferred"),
            ("\u{85}知人", "unreviewed"),
        ] {
            let db = fixture();
            seed_relation_rematch(&db, "K0001", label);
            assert_eq!(
                reapply(&db, "rule-current").expect("reapply")["counts"]["bound"],
                1
            );
            let (status, revision, number, _) = proposal_state(&db, "relation");
            assert_eq!(number, 2);
            assert_eq!(status, expected_status, "{label}");
            let decision = db.with_conn(|conn| Ok(conn.query_row(
                "SELECT json_extract(decision_json, '$.existingRelationRef')
                   FROM narrative_proposal_decisions WHERE revision_id = ?1 AND decision = 'deferred'",
                [&revision], |row| row.get::<_, String>(0),
            ).optional()?)).expect("read current decision");
            assert_eq!(
                decision.as_deref(),
                (expected_status == "deferred").then_some("R0001")
            );
        }
    }

    #[test]
    fn entity_rebind_reopens_only_automatic_relation_and_rejects_old_decision() {
        use super::super::repository::{
            append_decision, append_human_decision, append_revision, is_run_resumable_for_review,
        };
        use super::super::IsRunResumableForReviewPayload;

        for status in [
            "deferred",
            "held",
            "rejected",
            "approved",
            "approved-then-automatic",
            "still-matched",
            "applied",
        ] {
            let db = fixture();
            seed_relation_rematch(&db, "K0002", "　知人  ");
            // 選び直す提案に依存しない関係は、照合が合わなくても開き直さない。
            db.with_conn(|conn| {
                insert_relation(
                    conn,
                    RUN_ONE,
                    "unrelated",
                    "deferred",
                    Some("already-satisfied"),
                )?;
                let payload = json!({"version": 1, "reviewPayload": {
                    "subjectEntityId": "left", "objectEntityId": "missing"}});
                conn.execute(
                    "UPDATE narrative_proposals SET payload_json = ?1 WHERE id = 'unrelated'",
                    [payload.to_string()],
                )?;
                if status == "applied" {
                    mark_applied(conn, "relation")?;
                }
                Ok(())
            })
            .expect("seed unrelated and applied relations");
            let unrelated = proposal_state(&db, "unrelated");
            let decision = |status: &str| AppendDecisionPayload {
                run_id: RUN_ONE.to_owned(),
                project_id: PROJECT_ID.to_owned(),
                proposal_id: "relation".to_owned(),
                revision_id: "relation-r1".to_owned(),
                decision: status.to_owned(),
                decision_json: None,
                created_by: None,
            };
            if status == "approved-then-automatic" {
                append_human_decision(&db, decision("approved")).expect("author approval");
                append_decision(
                    &db,
                    AppendDecisionPayload {
                        decision_json: Some(
                            json!({"reason": "already-satisfied", "existingRelationRef": "R0001"}),
                        ),
                        ..decision("deferred")
                    },
                )
                .expect("existing approved-to-noop path");
            } else if !matches!(status, "deferred" | "still-matched" | "applied") {
                append_human_decision(&db, decision(status))
                    .expect("set protected author decision");
            }
            let before = proposal_state(&db, "relation");
            let digest = |revision_id: &str| {
                db.with_conn(|conn| Ok(conn.query_row(
                "SELECT reconciliation_envelope_digest FROM narrative_proposal_revisions WHERE id = ?1",
                [revision_id], |row| row.get::<_, String>(0),
            )?)).expect("read evidence digest")
            };
            let next_ref = if status == "still-matched" {
                "K0003"
            } else {
                "K0001"
            };
            let mut edited = bound_to("Mira", next_ref);
            edited["reviewPayload"]["narrativeEntityId"] = json!("target");
            append_revision(
                &db,
                AppendRevisionPayload {
                    run_id: RUN_ONE.to_owned(),
                    project_id: PROJECT_ID.to_owned(),
                    proposal_id: "target".to_owned(),
                    payload_json: edited,
                    reconciliation_envelope: None,
                    inherit_reconciliation_envelope: Some(ReconciliationEnvelopeInheritance {
                        parent_revision_id: "target-r1".to_owned(),
                        expected_envelope_digest: digest("target-r1"),
                    }),
                    expected_current_revision_id: "target-r1".to_owned(),
                    created_by: None,
                },
            )
            .expect("rebind endpoint");
            assert_eq!(proposal_state(&db, "unrelated"), unrelated);
            let after = proposal_state(&db, "relation");
            // 承認の後で自動の適用不要になった関係も、合わなくなれば未確認へ戻す。
            if !matches!(status, "deferred" | "approved-then-automatic") {
                assert_eq!(before, after);
                continue;
            }
            assert_eq!(after.0, "unreviewed");
            assert_eq!(after.2, 2);
            assert_eq!(after.3["reviewPayload"], before.3["reviewPayload"]);
            assert_eq!(after.3["compiledOperation"], Value::Null);
            assert_eq!(digest(&after.1), digest(&before.1));
            let stale = append_human_decision(&db, decision("rejected"))
                .expect_err("old revision must fail");
            assert!(stale.to_string().contains("NEX_PROPOSAL_REVISION_MISMATCH"));
            db.with_conn(|conn| {
                let old: String = conn.query_row(
                    "SELECT revision_id FROM narrative_proposal_decisions WHERE id = 'decision-relation'",
                    [], |row| row.get(0),
                )?;
                assert_eq!(old, "relation-r1");
                Ok(())
            }).expect("old decision preserved");
            // 開き直した関係は、他の提案を終えても「確認が残る」に数える。
            let resumable = || {
                is_run_resumable_for_review(
                    &db,
                    IsRunResumableForReviewPayload {
                        project_id: PROJECT_ID.to_owned(),
                        run_id: RUN_ONE.to_owned(),
                        surface_path_id: CODEX_STRUCTURE_SURFACE_PATH.to_owned(),
                    },
                )
                .expect("check remaining review")
                .resumable
            };
            let reject = |proposal_id: &str| {
                append_human_decision(
                    &db,
                    AppendDecisionPayload {
                        proposal_id: proposal_id.to_owned(),
                        revision_id: proposal_state(&db, proposal_id).1,
                        ..decision("rejected")
                    },
                )
                .expect("reject");
            };
            reject("target");
            reject("left");
            assert!(resumable());
            reject("relation");
            assert!(!resumable());
        }
    }

    #[test]
    fn stale_related_append_rolls_back_the_candidate_item() {
        let db = fixture();
        db.with_conn(|conn| {
            insert_relation(
                conn,
                RUN_ONE,
                "relation-stale",
                "deferred",
                Some("already-satisfied"),
            )?;
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name)
                 VALUES ('entry-added-later', ?1, 'character', 'Added later')",
                [PROJECT_ID],
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "entity-stale",
                "Mira",
                "unreviewed",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            add_relation_dependency(conn, RUN_ONE, "relation-stale", "entity-stale")?;
            Ok(())
        })
        .expect("seed stale related read set");

        let result = reapply(&db, "rule-current").expect("record stale item");
        assert_eq!(result["counts"]["stale"], 1);
        assert_eq!(proposal_state(&db, "entity-stale").1, "entity-stale-r1");
        assert_eq!(proposal_state(&db, "relation-stale").1, "relation-stale-r1");
        let rows: Vec<(String, Option<String>, String)> = db
            .with_conn(|conn| {
                Ok(conn
                    .prepare("SELECT project_id, output_proposal_revision_id, reason_code FROM identity_correction_applications WHERE route = 'reapply'")?
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .expect("read stale row");
        assert_eq!(
            rows,
            vec![(PROJECT_ID.to_owned(), None, "revision-stale".to_owned())]
        );
    }

    #[test]
    fn renamed_surface_reapplies_across_two_runs_without_leaking_surface_text() {
        let db = fixture();
        db.with_conn(|conn| {
            create_run(conn, RUN_TWO, "completed")?;
            insert_rule(
                conn,
                "rule-current-r2",
                "rule-current",
                2,
                Some("rule-current"),
                "active",
                "any",
                None,
                "Mira 2",
                "entry-2",
            )?;
            insert_entity(
                conn,
                RUN_ONE,
                "old-surface",
                "Mira",
                "unreviewed",
                create_new("Mira")["reviewPayload"]["binding"].clone(),
                bound_to("Mira", "K0001")["reviewPayload"]["binding"].clone(),
                2,
                true,
                "enveloped",
                &["scene-1"],
            )?;
            insert_entity(
                conn,
                RUN_TWO,
                "new-surface",
                "Mira 2",
                "unreviewed",
                create_new("Mira 2")["reviewPayload"]["binding"].clone(),
                bound_to("Mira 2", "K0001")["reviewPayload"]["binding"].clone(),
                2,
                true,
                "enveloped",
                &["scene-1"],
            )?;
            Ok(())
        })
        .expect("seed surface replacement across runs");

        let result = reapply(&db, "rule-current-r2").expect("apply current rule lineage");
        assert_eq!(result["counts"]["restored"], 1);
        assert_eq!(result["counts"]["bound"], 1);
        let records = db
            .with_conn(|conn| {
                let rows: Vec<ApplicationRow> = conn
                    .prepare(
                        "SELECT project_id, origin_proposal_revision_id, input_proposal_revision_id,
                                output_proposal_revision_id, rule_revision_id, route, outcome,
                                reason_code, reapply_batch_id
                           FROM identity_correction_applications WHERE route = 'reapply' ORDER BY rowid",
                    )?
                    .query_map([], |row| {
                        Ok((
                            row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?,
                            row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?,
                            row.get(8)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<_>>()?;
                Ok(rows)
            })
            .expect("read application rows");
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].0, PROJECT_ID);
        assert_eq!(records[1].0, PROJECT_ID);
        assert_eq!(records[0].1, "old-surface-r1");
        assert_eq!(records[0].2, "old-surface-r2");
        assert_eq!(records[0].3, proposal_state(&db, "old-surface").1);
        assert_eq!(records[1].1, "new-surface-r1");
        assert_eq!(records[1].2, "new-surface-r2");
        assert_eq!(records[1].3, proposal_state(&db, "new-surface").1);
        assert_eq!(records[0].5, "reapply");
        assert_eq!(records[1].5, "reapply");
        assert_eq!(records[0].4, "rule-current-r2");
        assert_eq!(records[1].4, "rule-current-r2");
        assert_eq!(records[0].6, "applied");
        assert_eq!(records[1].6, "applied");
        assert_eq!(records[0].7, "restored-no-rule");
        assert_eq!(records[1].7, "rule-bound");
        assert_eq!(records[0].8, records[1].8);

        let feed = db
            .with_conn(|conn| {
                let mut text = String::new();
                for table in ["change_events", "narrative_change_events"] {
                    let sql = if table == "change_events" {
                        "SELECT payload FROM change_events WHERE op_type = 'identity-correction.application'"
                    } else {
                        "SELECT object_key_json FROM narrative_change_events ORDER BY rowid"
                    };
                    for value in conn.prepare(sql)?.query_map([], |row| row.get::<_, String>(0))? {
                        text.push_str(&value?);
                    }
                }
                Ok(text)
            })
            .expect("read change feed payloads");
        let canonical_event_count: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM change_events
                      WHERE op_type = 'identity-correction.application'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("count per-run canonical events");
        assert_eq!(canonical_event_count, 2);
        assert!(feed.contains(RUN_ONE));
        assert!(feed.contains(RUN_TWO));
        let rendered = format!("{result}{records:?}{feed}");
        assert!(!rendered.contains("Mira"));
        assert!(!rendered.contains("PRIVATE RULE TEXT"));
        assert_eq!(
            proposal_state(&db, "old-surface").3["reviewPayload"]["binding"]["kind"],
            "create-new"
        );
        assert_eq!(
            proposal_state(&db, "new-surface").3["reviewPayload"]["binding"]["entityRef"],
            "K0002"
        );
    }

    fn insert_fresh_proposal(
        conn: &Connection,
        run_id: &str,
        proposal_id: &str,
    ) -> anyhow::Result<()> {
        insert_entity(
            conn,
            run_id,
            proposal_id,
            "Mira",
            "unreviewed",
            create_new("Mira")["reviewPayload"]["binding"].clone(),
            Value::Null,
            1,
            false,
            "enveloped",
            &["scene-1"],
        )?;
        Ok(())
    }

    #[test]
    fn leaves_other_surfaces_closed_runs_and_other_projects_untouched() {
        const OTHER_PATH_RUN: &str = "reapply-run-other-path";
        const CLOSED_RUN: &str = "reapply-run-closed";
        const OTHER_PROJECT_RUN: &str = "reapply-run-other-project";
        let outside = ["other-path", "closed-run", "other-project-run"];
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('other-project', 'Other')",
                [],
            )?;
            for run_id in [OTHER_PATH_RUN, CLOSED_RUN, OTHER_PROJECT_RUN] {
                create_run(conn, run_id, "running")?;
            }
            insert_fresh_proposal(conn, RUN_ONE, "in-scope")?;
            insert_fresh_proposal(conn, OTHER_PATH_RUN, outside[0])?;
            insert_fresh_proposal(conn, CLOSED_RUN, outside[1])?;
            insert_fresh_proposal(conn, OTHER_PROJECT_RUN, outside[2])?;
            conn.execute(
                "UPDATE narrative_extraction_runs SET surface_path_id = 'chronicle/extract'
                  WHERE id = ?1",
                [OTHER_PATH_RUN],
            )?;
            conn.execute(
                "UPDATE narrative_extraction_runs SET status = 'cancelled' WHERE id = ?1",
                [CLOSED_RUN],
            )?;
            conn.execute(
                "UPDATE narrative_proposal_sets SET project_id = 'other-project' WHERE run_id = ?1",
                [OTHER_PROJECT_RUN],
            )?;
            conn.execute(
                "UPDATE narrative_extraction_runs SET project_id = 'other-project' WHERE id = ?1",
                [OTHER_PROJECT_RUN],
            )?;
            Ok(())
        })
        .expect("seed proposals outside the target");
        let before = outside.map(|proposal_id| proposal_state(&db, proposal_id));

        let result = reapply(&db, "rule-current").expect("reapply inside the target only");

        assert_eq!(result["counts"]["bound"], 1);
        let total: u64 = result["counts"]
            .as_object()
            .expect("counts object")
            .values()
            .filter_map(Value::as_u64)
            .sum();
        assert_eq!(total, 1);
        assert_eq!(outside.map(|proposal_id| proposal_state(&db, proposal_id)), before);
        assert_eq!(reapply_application_count(&db), 1);
    }

    #[test]
    fn repeating_the_same_command_appends_no_revision() {
        let db = fixture();
        db.with_conn(|conn| insert_fresh_proposal(conn, RUN_ONE, "repeated"))
            .expect("seed proposal");
        let revision_count = |db: &Database| -> i64 {
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_revisions",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("count revisions")
        };

        let first = reapply(&db, "rule-current").expect("first reapply");
        assert_eq!(first["counts"]["bound"], 1);
        let state = proposal_state(&db, "repeated");
        let revisions = revision_count(&db);

        let second = reapply(&db, "rule-current").expect("second reapply");
        assert_eq!(second["counts"]["bound"], 0);
        assert_eq!(second["counts"]["unchanged"], 1);
        assert_eq!(second["counts"]["authorEdited"], 0);
        assert_eq!(proposal_state(&db, "repeated"), state);
        assert_eq!(revision_count(&db), revisions);
        // 版を足さない行の記録は、呼ぶたびに 1 行増える。
        assert_eq!(reapply_application_count(&db), 2);
    }

    fn mark_applied(conn: &Connection, proposal_id: &str) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO narrative_proposal_applications
                (id, commit_id, proposal_id, revision_id, applied_entity_kind,
                 applied_entity_id, created_at)
             VALUES (?1, 'test-commit', ?2, ?3, 'codex-entry', 'entry-1', ?4)",
            params![
                format!("applied-{proposal_id}"),
                proposal_id,
                format!("{proposal_id}-r1"),
                NOW
            ],
        )?;
        Ok(())
    }

    fn total_counts(result: &Value) -> u64 {
        result["counts"]
            .as_object()
            .expect("counts object")
            .values()
            .filter_map(Value::as_u64)
            .sum()
    }

    #[test]
    fn applied_and_rejected_proposals_are_neither_counted_nor_touched() {
        let db = fixture();
        db.with_conn(|conn| {
            // 確認待ちが 1 件ある run にする。適用済みと拒否だけの run は対象の run に入らない。
            insert_fresh_proposal(conn, RUN_ONE, "open-one")?;
            insert_fresh_proposal(conn, RUN_ONE, "applied-one")?;
            mark_applied(conn, "applied-one")?;
            insert_fresh_proposal(conn, RUN_ONE, "rejected-one")?;
            conn.execute(
                "UPDATE narrative_proposals SET status = 'rejected' WHERE id = 'rejected-one'",
                [],
            )?;
            Ok(())
        })
        .expect("seed excluded proposals");
        let before = ["applied-one", "rejected-one"].map(|id| proposal_state(&db, id));

        let result = reapply(&db, "rule-current").expect("skip excluded proposals");

        assert_eq!(result["counts"]["bound"], 1);
        assert_eq!(total_counts(&result), 1);
        assert_eq!(
            ["applied-one", "rejected-one"].map(|id| proposal_state(&db, id)),
            before
        );
        assert_eq!(reapply_application_count(&db), 1);
    }

    #[test]
    fn decided_or_applied_dependents_block_reapply() {
        let kinds = ["approved", "rejected", "held", "applied", "decided"];
        let db = fixture();
        db.with_conn(|conn| {
            for kind in kinds {
                let entity = format!("entity-{kind}");
                let relation = format!("relation-{kind}");
                insert_fresh_proposal(conn, RUN_ONE, &entity)?;
                let status = match kind {
                    "approved" | "rejected" | "held" => kind,
                    _ => "unreviewed",
                };
                // "decided" は、状態は確認待ちのまま今の版に作者の決定が残る場合。
                let reason = (kind == "decided").then_some("author-decided");
                insert_relation(conn, RUN_ONE, &relation, status, reason)?;
                if kind == "applied" {
                    mark_applied(conn, &relation)?;
                }
                add_relation_dependency(conn, RUN_ONE, &relation, &entity)?;
            }
            Ok(())
        })
        .expect("seed decided dependencies");

        let result = reapply(&db, "rule-current").expect("keep decided dependencies");

        assert_eq!(result["counts"]["relatedDecided"], 5);
        assert_eq!(total_counts(&result), 5);
        for kind in kinds {
            assert_eq!(
                proposal_state(&db, &format!("entity-{kind}")).1,
                format!("entity-{kind}-r1"),
                "{kind}"
            );
        }
        assert_eq!(reapply_application_count(&db), 0);
    }

    #[test]
    fn an_unavailable_entry_rule_only_counts_when_no_other_rule_binds() {
        let db = fixture();
        db.with_conn(|conn| {
            for (rule, surface) in [("mira-gone", "Mira"), ("gone-only", "Gone")] {
                insert_rule(
                    conn,
                    rule,
                    rule,
                    1,
                    None,
                    "active",
                    "any",
                    None,
                    surface,
                    "deleted-entry",
                )?;
            }
            insert_fresh_proposal(conn, RUN_ONE, "bindable")?;
            insert_entity(
                conn,
                RUN_ONE,
                "unbindable",
                "Gone",
                "unreviewed",
                create_new("Gone")["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            Ok(())
        })
        .expect("seed unavailable entry rules");

        let bindable = reapply(&db, "rule-current").expect("bind through the usable rule");
        assert_eq!(bindable["counts"]["bound"], 1);
        assert_eq!(bindable["counts"]["entryUnavailable"], 0);

        let unbindable = reapply(&db, "gone-only").expect("count the unusable rule");
        assert_eq!(unbindable["counts"]["entryUnavailable"], 1);
        assert_eq!(total_counts(&unbindable), 1);
        assert_eq!(proposal_state(&db, "unbindable").1, "unbindable-r1");
    }

    #[test]
    fn failures_are_folded_into_a_fixed_message() {
        let db = fixture();

        let error = reapply(&db, "no-such-rule-revision").expect_err("unknown rule revision");

        assert_eq!(format!("{error:#}"), "identity correction reapply failed");
    }

    /// 今の版の名前を直した状態を作る（版 2 を足して指す）。
    fn rename_proposal(conn: &Connection, proposal_id: &str) -> anyhow::Result<()> {
        let revision_id = format!("{proposal_id}-r2");
        let payload = bound_to("Someone else", "K0001").to_string();
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id, proposal_id, revision_number, payload_json, origin_kind,
                 reconciliation_envelope_json, reconciliation_envelope_digest,
                 created_at, created_by)
             SELECT ?1, proposal_id, 2, ?2, origin_kind, reconciliation_envelope_json,
                    reconciliation_envelope_digest, created_at, created_by
               FROM narrative_proposal_revisions WHERE id = ?3",
            params![revision_id, payload, format!("{proposal_id}-r1")],
        )?;
        conn.execute(
            "UPDATE narrative_proposals SET current_revision_id = ?1, payload_json = ?2
              WHERE id = ?3",
            params![revision_id, payload, proposal_id],
        )?;
        Ok(())
    }

    mod negative {
        use super::*;
        use super::super::super::{
            narrative_extraction_append_human_decision, AppendDecisionPayload,
        };

        fn rule(
            conn: &Connection,
            revision: &str,
            previous: Option<&str>,
            state: &str,
            surface: &str,
            entry: &str,
        ) -> anyhow::Result<()> {
            conn.execute(
                "INSERT INTO identity_correction_rule_revisions
                    (id, project_id, rule_id, revision_no, supersedes_revision_id, state,
                     kind, scope_kind, surface_text, entry_id, reason, provenance_kind,
                     actor_id, created_at, request_id)
                 SELECT ?1, ?2, COALESCE(previous.rule_id, ?1),
                        COALESCE(previous.revision_no + 1, 1), previous.id, ?4,
                        'cannot-link-surface', 'any', ?5, ?6, 'test', 'test', 'test', ?7, ?1
                   FROM (SELECT 1) LEFT JOIN identity_correction_rule_revisions previous
                     ON previous.id = ?3",
                params![revision, PROJECT_ID, previous, state, surface, entry, NOW],
            )?;
            Ok(())
        }

        fn insert_bound(
            conn: &Connection,
            id: &str,
            surface: &str,
            status: &str,
            reference: &str,
        ) -> anyhow::Result<()> {
            insert_entity(
                conn,
                RUN_ONE,
                id,
                surface,
                status,
                bound_to(surface, reference)["reviewPayload"]["binding"].clone(),
                Value::Null,
                1,
                false,
                "enveloped",
                &["scene-1"],
            )?;
            Ok(())
        }

        fn unresolved(candidates: &[Value], allow_create_new: bool) -> Value {
            json!({
                "kind": "unresolved",
                "candidates": candidates,
                "allowCreateNew": allow_create_new,
            })
        }

        #[test]
        fn unbinds_only_the_matching_pair_and_records_the_child() {
            let db = fixture();
            db.with_conn(|conn| {
                rule(conn, "negative", None, "active", "Ren", "entry-1")?;
                insert_bound(conn, "match", " REN ", "unreviewed", "K0001")?;
                insert_bound(conn, "other-entry", "Ren", "unreviewed", "K0002")?;
                insert_bound(conn, "other-name", "Sol", "unreviewed", "K0001")?;
                conn.execute(
                    "UPDATE narrative_proposal_revisions
                        SET payload_json = json_set(payload_json, '$.compiledOperation', json(?1))
                      WHERE id = 'match-r1'",
                    [json!({"kind": "codex.entity.bind-existing", "payload": {}}).to_string()],
                )?;
                Ok(())
            })
            .expect("seed matching and nonmatching pairs");

            let result = reapply(&db, "negative").expect("unbind matching proposal");
            let state = proposal_state(&db, "match");
            assert_eq!(state.3["reviewPayload"]["binding"], unresolved(&[], false));
            assert_eq!(result["counts"]["unbound"], 1);
            assert_eq!(total_counts(&result), 1);
            assert_eq!(state.0, "unreviewed");
            assert_eq!(state.2, 2);
            assert!(state.3["compiledOperation"].is_null());
            assert_eq!(proposal_state(&db, "other-entry").1, "other-entry-r1");
            assert_eq!(proposal_state(&db, "other-name").1, "other-name-r1");
            db.with_conn(|conn| {
                let history = conn.query_row(
                    "SELECT a.outcome, a.reason_code, a.rule_revision_id,
                            a.input_proposal_revision_id, a.output_proposal_revision_id,
                            input.reconciliation_envelope_digest = output.reconciliation_envelope_digest
                       FROM identity_correction_applications a
                       JOIN narrative_proposal_revisions input ON input.id = a.input_proposal_revision_id
                       JOIN narrative_proposal_revisions output ON output.id = a.output_proposal_revision_id
                      WHERE a.route = 'reapply'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
                )?;
                assert_eq!(history, (
                    "applied".to_owned(), "rule-unbound".to_owned(), "negative".to_owned(),
                    "match-r1".to_owned(), state.1.clone(), true,
                ));
                Ok(())
            })
            .expect("check history and inherited envelope");
            assert_eq!(total_counts(&reapply(&db, "negative").unwrap()), 0);
            assert_eq!(proposal_state(&db, "match"), state);
        }

        #[test]
        fn keeps_initial_candidates_with_saved_refs_and_respects_create_evidence() {
            let db = fixture();
            let keep = json!({"ref": "K0002", "score": 1.0, "methods": ["exact-name"]});
            db.with_conn(|conn| {
                rule(conn, "negative", None, "active", "Ren", "entry-1")?;
                let initial = [
                    json!({"ref": "K0001", "score": 1.0, "methods": ["exact-name"]}),
                    keep.clone(),
                    json!({"ref": "K9999", "score": 1.0, "methods": ["exact-name"]}),
                ];
                insert_entity(
                    conn,
                    RUN_ONE,
                    "from-candidates",
                    "Ren",
                    "unreviewed",
                    unresolved(&initial, true),
                    bound_to("Ren", "K0001")["reviewPayload"]["binding"].clone(),
                    2,
                    true,
                    "enveloped",
                    &["scene-1"],
                )?;
                Ok(())
            })
            .expect("seed initial candidates and rule-bound output");

            reapply(&db, "negative").expect("unbind with initial candidates");
            assert_eq!(
                proposal_state(&db, "from-candidates").3["reviewPayload"]["binding"],
                unresolved(&[keep], true)
            );
        }

        #[test]
        fn counts_protected_pairs_and_skips_rejected_and_applied() {
            let db = fixture();
            let unchanged = [
                "approved",
                "edited",
                "held",
                "related",
                "related-approved",
                "related-held",
                "related-rejected",
                "rejected",
                "applied",
                "other-held",
            ];
            db.with_conn(|conn| {
                rule(conn, "negative", None, "active", "Ren", "entry-1")?;
                for (id, status, reference) in [
                    ("approved", "approved", "K0001"),
                    ("held", "held", "K0001"),
                    ("related", "unreviewed", "K0001"),
                    ("related-human", "unreviewed", "K0001"),
                    ("rejected", "rejected", "K0001"),
                    ("applied", "unreviewed", "K0001"),
                    ("other-held", "held", "K0002"),
                ] {
                    insert_bound(conn, id, "Ren", status, reference)?;
                }
                mark_applied(conn, "applied")?;
                insert_entity(
                    conn,
                    RUN_ONE,
                    "edited",
                    "Ren",
                    "unreviewed",
                    unresolved(&[], false),
                    bound_to("Ren", "K0001")["reviewPayload"]["binding"].clone(),
                    2,
                    false,
                    "enveloped",
                    &["scene-1"],
                )?;
                insert_relation(conn, RUN_ONE, "decided-relation", "deferred", Some("author"))?;
                add_relation_dependency(conn, RUN_ONE, "decided-relation", "related")?;
                for status in ["approved", "held", "rejected"] {
                    let endpoint = format!("related-{status}");
                    let relation = format!("relation-{status}");
                    insert_bound(conn, &endpoint, "Ren", "unreviewed", "K0001")?;
                    insert_relation(conn, RUN_ONE, &relation, status, None)?;
                    add_relation_dependency(conn, RUN_ONE, &relation, &endpoint)?;
                }
                let human_revision = insert_relation(
                    conn, RUN_ONE, "human-relation", "deferred", Some("already-satisfied"),
                )?;
                conn.execute(
                    "UPDATE narrative_proposal_decisions SET actor_kind = 'human' WHERE revision_id = ?1",
                    [&human_revision],
                )?;
                add_relation_dependency(conn, RUN_ONE, "human-relation", "related-human")?;
                Ok(())
            })
            .expect("seed protected proposals and a decided relation");
            let before = unchanged.map(|id| proposal_state(&db, id));
            let relations = [
                "decided-relation",
                "relation-approved",
                "relation-held",
                "relation-rejected",
            ];
            let relation_states = relations.map(|id| proposal_state(&db, id));

            let result = reapply(&db, "negative").expect("count protected proposals");
            for reason in ["approved", "authorEdited", "heldByAuthor"] {
                assert_eq!(result["counts"][reason], 1, "{reason}");
            }
            assert_eq!(result["counts"]["relatedDecided"], 4);
            // 承認時の自動再照合は human の経路で保存されるため、already-satisfied は解除する。
            assert_eq!(result["counts"]["unbound"], 1);
            assert_eq!(
                proposal_state(&db, "related-human").3["reviewPayload"]["binding"],
                unresolved(&[], false)
            );
            let human_relation = proposal_state(&db, "human-relation");
            assert_eq!(human_relation.0, "unreviewed");
            assert_eq!(human_relation.2, 2);
            assert_eq!(total_counts(&result), 8);
            assert_eq!(unchanged.map(|id| proposal_state(&db, id)), before);
            assert_eq!(relations.map(|id| proposal_state(&db, id)), relation_states);
        }

        #[test]
        fn reopens_auto_satisfied_relations_via_dependencies_and_payload_endpoints() {
            let db = fixture();
            db.with_conn(|conn| {
                rule(conn, "negative", None, "active", "Ren", "entry-1")?;
                insert_bound(conn, "endpoint", "Ren", "unreviewed", "K0001")?;
                insert_relation(
                    conn,
                    RUN_ONE,
                    "by-dependency",
                    "deferred",
                    Some("already-satisfied"),
                )?;
                add_relation_dependency(conn, RUN_ONE, "by-dependency", "endpoint")?;
                let revision = insert_relation(
                    conn,
                    RUN_ONE,
                    "by-payload",
                    "deferred",
                    Some("already-satisfied"),
                )?;
                conn.execute(
                    "UPDATE narrative_proposal_decisions SET actor_kind = 'ai'
                      WHERE proposal_id IN ('by-dependency', 'by-payload')",
                    [],
                )?;
                let payload = json!({
                    "version": 1,
                    "reviewPayload": {"subjectEntityId": "entity-1", "objectEntityId": "entity-2"},
                    "compiledOperation": null,
                });
                conn.execute(
                    "UPDATE narrative_proposal_revisions SET payload_json = ?1 WHERE id = ?2",
                    params![payload.to_string(), revision],
                )?;
                conn.execute(
                    "UPDATE narrative_proposals SET payload_json = ?1 WHERE id = 'by-payload'",
                    [payload.to_string()],
                )?;
                Ok(())
            })
            .expect("seed two kinds of links to the endpoint");

            let result = reapply(&db, "negative").expect("reapply and reopen relations");
            for id in ["by-dependency", "by-payload"] {
                let state = proposal_state(&db, id);
                assert_eq!(state.0, "unreviewed");
                assert_eq!(state.2, 2);
                assert!(state.3["compiledOperation"].is_null());
            }
            assert_eq!(result["counts"]["unbound"], 1);
            assert_eq!(reapply_application_count(&db), 3);
        }

        #[test]
        fn replaces_and_retires_without_restoring_former_pairs() {
            let db = fixture();
            db.with_conn(|conn| {
                rule(conn, "negative", None, "active", "Ren", "entry-1")?;
                insert_bound(conn, "old-pair", "Ren", "unreviewed", "K0001")?;
                insert_bound(conn, "new-pair", "Ren", "unreviewed", "K0002")?;
                Ok(())
            })
            .expect("seed two pairs");

            reapply(&db, "negative").expect("unbind the first pair");
            let old = proposal_state(&db, "old-pair");
            assert_eq!(old.3["reviewPayload"]["binding"], unresolved(&[], false));
            db.with_conn(|conn| {
                rule(
                    conn,
                    "negative-r2",
                    Some("negative"),
                    "active",
                    "Ren",
                    "entry-2",
                )?;
                insert_bound(conn, "later-old-pair", "Ren", "unreviewed", "K0001")?;
                Ok(())
            })
            .expect("replace the rule");
            assert_eq!(total_counts(&reapply(&db, "negative").unwrap()), 0);
            assert_eq!(reapply(&db, "negative-r2").unwrap()["counts"]["unbound"], 1);
            assert_eq!(proposal_state(&db, "old-pair"), old);
            assert_eq!(proposal_state(&db, "later-old-pair").1, "later-old-pair-r1");
            let new = proposal_state(&db, "new-pair");
            assert_eq!(new.3["reviewPayload"]["binding"], unresolved(&[], false));

            db.with_conn(|conn| {
                rule(
                    conn,
                    "negative-r3",
                    Some("negative-r2"),
                    "retired",
                    "Ren",
                    "entry-2",
                )
            })
            .expect("retire the rule");
            assert_eq!(total_counts(&reapply(&db, "negative-r3").unwrap()), 0);
            assert_eq!(proposal_state(&db, "new-pair"), new);
        }

        #[test]
        fn records_a_stale_source_without_unbinding() {
            let db = fixture();
            db.with_conn(|conn| {
                rule(conn, "negative", None, "active", "Ren", "entry-1")?;
                insert_bound(conn, "old-source", "Ren", "unreviewed", "K0001")?;
                conn.execute(
                    "UPDATE tree_nodes SET version = version + 1 WHERE id = 'scene-1'",
                    [],
                )?;
                Ok(())
            })
            .expect("seed a proposal whose source has changed");

            let result = reapply(&db, "negative").expect("report stale source");
            assert_eq!(result["counts"]["stale"], 1);
            assert_eq!(result["counts"]["unbound"], 0);
            assert_eq!(proposal_state(&db, "old-source").1, "old-source-r1");
            assert_eq!(reapply_application_count(&db), 1);
        }

        #[test]
        fn deleted_source_is_stale_and_other_proposals_are_reapplied() {
            for (surface, revision, count, expected) in [
                ("Ren", "negative", "unbound", "unresolved"),
                ("Mira", "rule-current", "bound", "bind-existing"),
            ] {
                let db = fixture();
                db.with_conn(|conn| {
                    rule(conn, "negative", None, "active", "Ren", "entry-1")?;
                    let binding = if count == "unbound" {
                        bound_to(surface, "K0001")["reviewPayload"]["binding"].clone()
                    } else {
                        create_new(surface)["reviewPayload"]["binding"].clone()
                    };
                    for (id, scene) in [("a-live", "scene-1"), ("z-deleted", "scene-2")] {
                        insert_entity(
                            conn,
                            RUN_ONE,
                            id,
                            surface,
                            "unreviewed",
                            binding.clone(),
                            Value::Null,
                            1,
                            false,
                            "enveloped",
                            &[scene],
                        )?;
                    }
                    conn.execute("DELETE FROM tree_nodes WHERE id = 'scene-2'", [])?;
                    Ok(())
                })
                .expect("seed proposals and delete one source scene");
                let before = proposal_state(&db, "z-deleted");

                let result = reapply(&db, revision).expect("reapply with one deleted source");
                assert_eq!(result["counts"][count], 1);
                assert_eq!(result["counts"]["stale"], 1);
                assert_eq!(total_counts(&result), 2);
                let live = proposal_state(&db, "a-live");
                assert_eq!(live.2, 2);
                assert_eq!(live.3["reviewPayload"]["binding"]["kind"], expected);
                assert_eq!(proposal_state(&db, "z-deleted"), before);
                let history: Vec<(String, String, Option<String>)> = db
                    .with_conn(|conn| {
                        let mut statement = conn.prepare(
                            "SELECT outcome, reason_code, output_proposal_revision_id
                               FROM identity_correction_applications
                              WHERE route = 'reapply' AND input_proposal_revision_id = ?1",
                        )?;
                        let rows = statement.query_map([&before.1], |row| {
                            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                        })?;
                        Ok(rows.collect::<rusqlite::Result<_>>()?)
                    })
                    .expect("read history for the deleted source");
                assert_eq!(
                    history,
                    vec![("stale".into(), "revision-stale".into(), None)]
                );
            }
        }

        #[test]
        fn positive_restore_filters_current_exclusions_from_initial_candidates() {
            let excluded = json!({"ref": "K0001", "score": 1.0, "methods": ["exact-name"]});
            let kept = json!({"ref": "K0003", "score": 1.0, "methods": ["exact-name"]});
            let initial = unresolved(&[excluded, kept.clone()], true);
            for (exclude, expected) in [(true, unresolved(&[kept], true)), (false, initial.clone())]
            {
                let db = fixture();
                db.with_conn(|conn| {
                    conn.execute(
                        "INSERT INTO codex_entries (id, project_id, type, name)
                         VALUES ('entry-3', ?1, 'character', 'Ivo')",
                        [PROJECT_ID],
                    )?;
                    conn.execute(
                        "UPDATE narrative_proposal_sets
                            SET summary_json = json_insert(summary_json, '$.catalog.entities[#]',
                                json_object('ref', 'K0003', 'sourceKey', 'entry-3'))
                          WHERE run_id = ?1",
                        [RUN_ONE],
                    )?;
                    if exclude {
                        rule(conn, "negative", None, "active", "Mira", "entry-1")?;
                    }
                    insert_entity(
                        conn,
                        RUN_ONE,
                        "restore-candidates",
                        "Mira",
                        "unreviewed",
                        initial.clone(),
                        Value::Null,
                        1,
                        false,
                        "enveloped",
                        &["scene-1"],
                    )?;
                    Ok(())
                })
                .expect("seed initial candidates");
                let applied =
                    reapply(&db, "rule-current").expect("bind to the positive rule target");
                assert_eq!(applied["counts"]["bound"], 1);
                assert_eq!(
                    proposal_state(&db, "restore-candidates").3["reviewPayload"]["binding"]
                        ["entityRef"],
                    "K0002"
                );
                db.with_conn(|conn| {
                    insert_rule(
                        conn,
                        "positive-retired",
                        "rule-current",
                        2,
                        Some("rule-current"),
                        "retired",
                        "any",
                        None,
                        "Mira",
                        "entry-2",
                    )
                })
                .expect("retire the positive rule");

                let restored =
                    reapply(&db, "positive-retired").expect("restore initial candidates");
                assert_eq!(restored["counts"]["restored"], 1);
                assert_eq!(restored["counts"]["unbound"], 0);
                assert_eq!(
                    proposal_state(&db, "restore-candidates").3["reviewPayload"]["binding"],
                    expected
                );
            }
        }

        #[test]
        fn reopens_automatic_relation_recorded_by_the_human_decision_endpoint() {
            let db = fixture();
            let revision_id = db
                .with_conn(|conn| {
                    rule(conn, "negative", None, "active", "Ren", "entry-1")?;
                    insert_bound(conn, "endpoint", "Ren", "unreviewed", "K0001")?;
                    add_relation_dependency(conn, RUN_ONE, "relation-satisfied", "endpoint")?;
                    insert_relation(conn, RUN_ONE, "relation-satisfied", "unreviewed", None)
                })
                .expect("seed related proposal");
            narrative_extraction_append_human_decision(
                &db,
                AppendDecisionPayload {
                    run_id: RUN_ONE.to_owned(),
                    project_id: PROJECT_ID.to_owned(),
                    proposal_id: "relation-satisfied".to_owned(),
                    revision_id,
                    decision: "deferred".to_owned(),
                    decision_json: Some(
                        json!({"reason": "already-satisfied", "existingRelationRef": null}),
                    ),
                    created_by: Some("codex-structure-extract".to_owned()),
                },
            )
            .expect("record approval-time rematch through the human endpoint");
            assert_eq!(proposal_state(&db, "relation-satisfied").0, "deferred");

            let result =
                reapply(&db, "negative").expect("unbind and reopen the automatic relation");
            assert_eq!(result["counts"]["unbound"], 1);
            assert_eq!(result["counts"]["relatedDecided"], 0);
            assert_eq!(
                proposal_state(&db, "endpoint").3["reviewPayload"]["binding"],
                unresolved(&[], false)
            );
            let relation = proposal_state(&db, "relation-satisfied");
            assert_eq!(relation.0, "unreviewed");
            assert_eq!(relation.2, 2);
            assert_eq!(reapply_application_count(&db), 2);
        }

        #[test]
        fn positive_restore_cannot_restore_an_excluded_initial_entry() {
            let db = fixture();
            db.with_conn(|conn| {
                rule(conn, "negative", None, "active", "Mira", "entry-1")?;
                insert_entity(
                    conn,
                    RUN_ONE,
                    "previously-rebound",
                    "Mira",
                    "unreviewed",
                    bound_to("Mira", "K0001")["reviewPayload"]["binding"].clone(),
                    bound_to("Mira", "K0002")["reviewPayload"]["binding"].clone(),
                    2,
                    true,
                    "enveloped",
                    &["scene-1"],
                )?;
                insert_rule(
                    conn,
                    "positive-retired",
                    "rule-current",
                    2,
                    Some("rule-current"),
                    "retired",
                    "any",
                    None,
                    "Mira",
                    "entry-2",
                )
            })
            .expect("seed an excluded origin and a retired positive rule");

            reapply(&db, "positive-retired").expect("guard origin restoration");
            assert_eq!(
                proposal_state(&db, "previously-rebound").3["reviewPayload"]["binding"],
                unresolved(&[], false)
            );
        }
    }

    #[test]
    fn renamed_proposals_are_counted_by_their_original_surface_and_left_unchanged() {
        let ids = [
            "renamed-open",
            "renamed-approved",
            "renamed-held",
            "renamed-output",
        ];
        let db = fixture();
        db.with_conn(|conn| {
            for id in ids {
                insert_fresh_proposal(conn, RUN_ONE, id)?;
                rename_proposal(conn, id)?;
            }
            for (id, status) in [("renamed-approved", "approved"), ("renamed-held", "held")] {
                conn.execute(
                    "UPDATE narrative_proposals SET status = ?1 WHERE id = ?2",
                    params![status, id],
                )?;
            }
            // 今の版が適用の記録の output でも、名前が違えば結び先を変えない。
            conn.execute(
                "INSERT INTO identity_correction_applications
                    (id, project_id, origin_proposal_revision_id, input_proposal_revision_id,
                     output_proposal_revision_id, rule_revision_id, route, outcome, reason_code,
                     reapply_batch_id, created_at)
                 VALUES ('seed-renamed-output', ?1, 'renamed-output-r1', 'renamed-output-r1',
                         'renamed-output-r2', 'rule-current', 'extraction', 'applied',
                         'rule-bound', 'seed-batch', ?2)",
                params![PROJECT_ID, NOW],
            )?;
            Ok(())
        })
        .expect("seed renamed proposals");
        let before = ids.map(|id| proposal_state(&db, id));

        let result = reapply(&db, "rule-current").expect("count renamed proposals");

        assert_eq!(result["counts"]["authorEdited"], 2);
        assert_eq!(result["counts"]["approved"], 1);
        assert_eq!(result["counts"]["heldByAuthor"], 1);
        assert_eq!(total_counts(&result), 4);
        assert_eq!(ids.map(|id| proposal_state(&db, id)), before);
        assert_eq!(reapply_application_count(&db), 0);
    }
}
