use anyhow::{anyhow, Context};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use uuid::Uuid;

use crate::Database;

use super::change_feed::{
    append_canonical_and_narrative_change_in_tx, AppendNarrativeChangeTransactionInput,
    NarrativeChangeCauseKind, NarrativeChangeEventInput, NarrativeChangeOrigin,
};
use super::models::{AppendRevisionPayload, ReconciliationEnvelopeInheritance};
use super::nir1_entity_relation_index::{GraphWorkControl, GraphWorkStage};
use super::reconciliation_envelope::CatalogTokenMemo;
use super::repository::{append_revision_on_conn_with_catalog_tokens, ensure_run_project};
use super::source_revision::ForegroundValidationControl;
use super::with_immediate_transaction;
use crate::change_events::AppendChangeEvent;
use crate::identity_correction_resolve::{
    resolve_surfaces, BindingResolution, SceneResolution, SurfaceInput,
};
use crate::narrative_runtime_policy::require_narrative_extraction_allowed;

const MAX_ITEMS: usize = 2_000;
const MAX_RULE_REVISIONS_PER_ITEM: usize = 16;
const MAX_PAYLOAD_JSON_BYTES: usize = 256 * 1024;
const MAX_SURFACE_CHARS: usize = 512;
const MAX_SCENE_IDS_PER_ITEM: usize = 2_000;
// Why a Native-owned `stale` record did not append.
const STALE_REVISION: &str = "revision-stale";
const STALE_RULES: &str = "rules-changed";
const STALE_DECIDED: &str = "proposal-decided";
const APPEND_SAVEPOINT: &str = "identity_correction_extraction_item";
const APPLICATION_ROUTE: &str = "extraction";
const APPLICATION_EVENT_KIND: &str = "identity-correction-application";
const APPLICATION_OP_TYPE: &str = "identity-correction.application";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IdentityCorrectionExtractionApplyPayload {
    pub project_id: String,
    pub run_id: String,
    pub items: Vec<Value>,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub(super) enum Outcome {
    Applied,
    Unchanged,
    Conflict,
    SceneSplit,
    Stale,
}

impl Outcome {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Applied => "applied",
            Self::Unchanged => "unchanged",
            Self::Conflict => "conflict",
            Self::SceneSplit => "scene-split",
            Self::Stale => "stale",
        }
    }

    pub(super) fn reason_code(self) -> &'static str {
        match self {
            Self::Applied => "rule-bound",
            Self::Unchanged => "already-bound",
            Self::Conflict => "rule-conflict",
            Self::SceneSplit => "scene-split",
            Self::Stale => STALE_REVISION,
        }
    }

    fn from_input(outcome: &str, reason_code: &str) -> anyhow::Result<Self> {
        let parsed = match outcome {
            "applied" => Self::Applied,
            "unchanged" => Self::Unchanged,
            "conflict" => Self::Conflict,
            "scene-split" => Self::SceneSplit,
            "stale" => anyhow::bail!("identity correction outcome 'stale' is Native-owned"),
            _ => anyhow::bail!("unsupported identity correction outcome"),
        };
        anyhow::ensure!(
            reason_code == parsed.reason_code(),
            "identity correction outcome and reasonCode do not match"
        );
        Ok(parsed)
    }
}

#[derive(Debug)]
struct ApplyItem {
    proposal_id: String,
    expected_revision_id: String,
    surface: String,
    scene_ids: Vec<String>,
    rule_revision_ids: Vec<String>,
    outcome: Outcome,
    payload_json: Option<Value>,
    inheritance: Option<ReconciliationEnvelopeInheritance>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ItemResult {
    proposal_id: String,
    outcome: OutcomeWire,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reconciliation_envelope_digest: Option<String>,
}

#[derive(Debug)]
struct ProposalLineage {
    current_revision_id: String,
    origin_revision_id: String,
    expected_payload_json: String,
    status: String,
    proposal_set_id: String,
    expected_envelope_json: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
enum OutcomeWire {
    Applied,
    Unchanged,
    Conflict,
    SceneSplit,
    Stale,
}

impl From<Outcome> for OutcomeWire {
    fn from(value: Outcome) -> Self {
        match value {
            Outcome::Applied => Self::Applied,
            Outcome::Unchanged => Self::Unchanged,
            Outcome::Conflict => Self::Conflict,
            Outcome::SceneSplit => Self::SceneSplit,
            Outcome::Stale => Self::Stale,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplyResult {
    items: Vec<ItemResult>,
    outcome_counts: BTreeMap<String, usize>,
}

pub fn identity_correction_extraction_apply(
    db: &Database,
    payload: IdentityCorrectionExtractionApplyPayload,
) -> anyhow::Result<Value> {
    let mut control = ForegroundValidationControl;
    identity_correction_extraction_apply_with_control(db, payload, &mut control)
}

pub fn identity_correction_extraction_apply_with_control(
    db: &Database,
    payload: IdentityCorrectionExtractionApplyPayload,
    control: &mut dyn GraphWorkControl,
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !payload.project_id.trim().is_empty() && !payload.run_id.trim().is_empty(),
        "projectId and runId must be non-empty"
    );
    anyhow::ensure!(
        payload.items.len() <= MAX_ITEMS,
        "identity correction items exceed the maximum of {MAX_ITEMS}"
    );
    let items = payload
        .items
        .iter()
        .map(parse_item)
        .collect::<anyhow::Result<Vec<_>>>()?;
    let mut seen_proposals = HashSet::with_capacity(items.len());
    anyhow::ensure!(
        items
            .iter()
            .all(|item| seen_proposals.insert(item.proposal_id.as_str())),
        "identity correction items must not repeat a proposalId"
    );

    db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            require_narrative_extraction_allowed(conn)?;
            ensure_run_project(conn, &payload.run_id, &payload.project_id)?;

            let mut results = Vec::with_capacity(items.len());
            let mut application_ids = Vec::new();
            let mut outcome_counts = BTreeMap::from([
                ("applied".to_string(), 0),
                ("unchanged".to_string(), 0),
                ("conflict".to_string(), 0),
                ("scene-split".to_string(), 0),
                ("stale".to_string(), 0),
            ]);

            // ADR 015 §5: re-check scope, project and conflicts with the rules
            // as they are now, inside the write transaction.
            let resolutions = resolve_surfaces(
                conn,
                &payload.project_id,
                &items
                    .iter()
                    .map(|item| SurfaceInput {
                        surface: item.surface.clone(),
                        scene_ids: item.scene_ids.clone(),
                    })
                    .collect::<Vec<_>>(),
            )?
            .resolutions;
            let mut set_summaries: HashMap<String, Value> = HashMap::new();
            // This transaction writes proposal revisions and records only.
            let mut catalog_tokens = CatalogTokenMemo::new();

            for (item, resolution) in items.iter().zip(&resolutions) {
                control.check(GraphWorkStage::Source)?;
                require_known_binding_rules(conn, &payload.project_id, &item.rule_revision_ids)?;
                let lineage = proposal_lineage(
                    conn,
                    &payload.project_id,
                    &payload.run_id,
                    item,
                )?;
                let expected: Value = serde_json::from_str(&lineage.expected_payload_json)
                    .context("expected revision payload is not JSON")?;
                anyhow::ensure!(
                    expected
                        .pointer("/reviewPayload/canonicalName")
                        .and_then(Value::as_str)
                        == Some(item.surface.as_str()),
                    "identity correction surface does not match the proposal"
                );
                require_evidence_scenes(
                    lineage.expected_envelope_json.as_deref(),
                    &item.scene_ids,
                )?;

                let claim = resolve_claim(
                    item.outcome,
                    &item.rule_revision_ids,
                    &resolution.by_scene,
                );
                // The author decided on this proposal; never reopen it.
                let stale_reason = if lineage.status != "unreviewed" {
                    Some(STALE_DECIDED)
                } else if lineage.current_revision_id != item.expected_revision_id {
                    Some(STALE_REVISION)
                } else if claim.is_none() {
                    Some(STALE_RULES)
                } else {
                    None
                };
                if stale_reason.is_none() {
                    if let Some(Some(entry_id)) = claim {
                        if !set_summaries.contains_key(&lineage.proposal_set_id) {
                            let summary = proposal_set_summary(conn, &lineage.proposal_set_id)?;
                            set_summaries.insert(lineage.proposal_set_id.clone(), summary);
                        }
                        require_binding_to_rule_entry(
                            item,
                            &expected,
                            &set_summaries[&lineage.proposal_set_id],
                            entry_id,
                        )?;
                    }
                }

                let (outcome, appended) = if stale_reason.is_some() {
                    (Outcome::Stale, None)
                } else if item.outcome == Outcome::Applied {
                    let append_payload = AppendRevisionPayload {
                        run_id: payload.run_id.clone(),
                        project_id: payload.project_id.clone(),
                        proposal_id: item.proposal_id.clone(),
                        payload_json: item
                            .payload_json
                            .clone()
                            .context("applied outcome is missing payloadJson")?,
                        reconciliation_envelope: None,
                        inherit_reconciliation_envelope: item.inheritance.clone(),
                        expected_current_revision_id: item.expected_revision_id.clone(),
                        created_by: Some("identity-correction-extraction".to_string()),
                    };
                    conn.execute_batch(&format!("SAVEPOINT {APPEND_SAVEPOINT}"))?;
                    match append_revision_on_conn_with_catalog_tokens(
                        conn,
                        &append_payload,
                        control,
                        Some(&mut catalog_tokens),
                    ) {
                        Ok(revision) => {
                            conn.execute_batch(&format!("RELEASE SAVEPOINT {APPEND_SAVEPOINT}"))?;
                            let revision_id = revision
                                .get("revisionId")
                                .and_then(Value::as_str)
                                .context("append revision result is missing revisionId")?
                                .to_string();
                            let digest = revision
                                .get("reconciliationEnvelopeDigest")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            (Outcome::Applied, Some((revision_id, digest)))
                        }
                        Err(error) if is_stale_append_error(&error) => {
                            conn.execute_batch(&format!(
                                "ROLLBACK TO SAVEPOINT {APPEND_SAVEPOINT}; RELEASE SAVEPOINT {APPEND_SAVEPOINT}"
                            ))?;
                            (Outcome::Stale, None)
                        }
                        Err(error) => return Err(error),
                    }
                } else {
                    (item.outcome, None)
                };
                let (revision_id, envelope_digest) = match appended {
                    Some((revision_id, digest)) => (Some(revision_id), digest),
                    None => (None, None),
                };

                *outcome_counts
                    .get_mut(outcome.as_str())
                    .expect("all Native outcomes have a count") += 1;
                let input_revision_id = item.expected_revision_id.clone();
                for rule_revision_id in &item.rule_revision_ids {
                    application_ids.push(insert_application_record(
                        conn,
                        &ApplicationRecord {
                            project_id: &payload.project_id,
                            origin_proposal_revision_id: &lineage.origin_revision_id,
                            input_proposal_revision_id: &input_revision_id,
                            output_proposal_revision_id: revision_id.as_deref(),
                            rule_revision_id,
                            route: APPLICATION_ROUTE,
                            outcome,
                            reason_code: stale_reason.unwrap_or_else(|| outcome.reason_code()),
                            reapply_batch_id: &payload.run_id,
                        },
                    )?);
                }

                results.push(ItemResult {
                    proposal_id: item.proposal_id.clone(),
                    outcome: outcome.into(),
                    revision_id,
                    reconciliation_envelope_digest: envelope_digest,
                });
            }

            if !application_ids.is_empty() {
                append_application_change_feed(
                    conn,
                    &payload.project_id,
                    &payload.run_id,
                    &application_ids,
                )?;
            }

            Ok(serde_json::to_value(ApplyResult {
                items: results,
                outcome_counts,
            })?)
        })
    })
}

fn parse_item(value: &Value) -> anyhow::Result<ApplyItem> {
    let object = value
        .as_object()
        .context("identity correction item must be an object")?;
    let proposal_id = required_string(object, "proposalId")?;
    let expected_revision_id = required_string(object, "expectedRevisionId")?;
    let outcome_name = required_string(object, "outcome")?;
    let reason_code = required_string(object, "reasonCode")?;
    let outcome = Outcome::from_input(&outcome_name, &reason_code)?;
    const COMMON_KEYS: [&str; 7] = [
        "proposalId",
        "expectedRevisionId",
        "surface",
        "sceneIds",
        "ruleRevisionIds",
        "outcome",
        "reasonCode",
    ];
    anyhow::ensure!(
        object.keys().all(|key| COMMON_KEYS.contains(&key.as_str())
            || (outcome == Outcome::Applied
                && (key == "payloadJson" || key == "inheritReconciliationEnvelope"))),
        "identity correction item contains unsupported fields"
    );
    let surface = required_string(object, "surface")?;
    anyhow::ensure!(
        surface.chars().count() <= MAX_SURFACE_CHARS,
        "surface exceeds the maximum of {MAX_SURFACE_CHARS} characters"
    );
    let scene_ids = object
        .get("sceneIds")
        .and_then(Value::as_array)
        .context("sceneIds must be an array")?;
    anyhow::ensure!(
        scene_ids.len() <= MAX_SCENE_IDS_PER_ITEM,
        "sceneIds exceed the maximum of {MAX_SCENE_IDS_PER_ITEM}"
    );
    let scene_ids = scene_ids
        .iter()
        .map(|value| {
            value
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .map(str::to_owned)
                .context("sceneIds entries must be non-empty strings")
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    let rule_revision_ids = object
        .get("ruleRevisionIds")
        .and_then(Value::as_array)
        .context("ruleRevisionIds must be an array")?;
    anyhow::ensure!(
        !rule_revision_ids.is_empty() && rule_revision_ids.len() <= MAX_RULE_REVISIONS_PER_ITEM,
        "ruleRevisionIds must contain between 1 and {MAX_RULE_REVISIONS_PER_ITEM} ids"
    );
    let mut seen_rule_ids = HashSet::with_capacity(rule_revision_ids.len());
    let rule_revision_ids = rule_revision_ids
        .iter()
        .map(|value| {
            let rule_id = value
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .context("ruleRevisionIds entries must be non-empty strings")?;
            anyhow::ensure!(
                seen_rule_ids.insert(rule_id),
                "ruleRevisionIds must not contain duplicates"
            );
            Ok(rule_id.to_string())
        })
        .collect::<anyhow::Result<Vec<_>>>()?;

    let (payload_json, inheritance) = if outcome == Outcome::Applied {
        let payload_json = object
            .get("payloadJson")
            .filter(|value| value.is_object())
            .context("applied outcome requires an object payloadJson")?;
        anyhow::ensure!(
            serde_json::to_vec(payload_json)?.len() <= MAX_PAYLOAD_JSON_BYTES,
            "payloadJson exceeds the maximum of {MAX_PAYLOAD_JSON_BYTES} bytes"
        );
        let inheritance = object
            .get("inheritReconciliationEnvelope")
            .and_then(Value::as_object)
            .context("applied outcome requires inheritReconciliationEnvelope")?;
        anyhow::ensure!(
            inheritance.len() == 2
                && inheritance.contains_key("parentRevisionId")
                && inheritance.contains_key("expectedEnvelopeDigest"),
            "inheritReconciliationEnvelope contains unsupported fields"
        );
        let parent_revision_id = required_string(inheritance, "parentRevisionId")?;
        anyhow::ensure!(
            parent_revision_id == expected_revision_id,
            "NEX_REVISION_ENVELOPE_PARENT_CONFLICT: inheritance parent must match expectedRevisionId"
        );
        let expected_envelope_digest = required_string(inheritance, "expectedEnvelopeDigest")?;
        (
            Some(payload_json.clone()),
            Some(ReconciliationEnvelopeInheritance {
                parent_revision_id,
                expected_envelope_digest,
            }),
        )
    } else {
        anyhow::ensure!(
            !object.contains_key("payloadJson")
                && !object.contains_key("inheritReconciliationEnvelope"),
            "non-applied outcomes must omit payloadJson and inheritReconciliationEnvelope"
        );
        (None, None)
    };

    Ok(ApplyItem {
        proposal_id,
        expected_revision_id,
        surface,
        scene_ids,
        rule_revision_ids,
        outcome,
        payload_json,
        inheritance,
    })
}

fn required_string(
    object: &serde_json::Map<String, Value>,
    key: &str,
) -> anyhow::Result<String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(|| anyhow!("{key} must be a non-empty string"))
}

/// A rule revision that is not a `must-link-surface` of this project is a caller
/// error (the whole call fails). Retired or superseded ones are caught by the
/// re-resolution and recorded as `stale`.
fn require_known_binding_rules(
    conn: &Connection,
    project_id: &str,
    rule_revision_ids: &[String],
) -> anyhow::Result<()> {
    for rule_revision_id in rule_revision_ids {
        let known: bool = conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM identity_correction_rule_revisions
                 WHERE id = ?1 AND project_id = ?2 AND kind = 'must-link-surface'
            )",
            params![rule_revision_id, project_id],
            |row| row.get(0),
        )?;
        anyhow::ensure!(
            known,
            "identity correction rule revision is not a binding rule of the project"
        );
    }
    Ok(())
}

/// Compares the caller's claim with the current resolution (the renderer folds
/// scenes the same way). `None` means the claim no longer holds. For `applied`
/// and `unchanged` the single entry every scene binds is returned.
fn resolve_claim<'a>(
    outcome: Outcome,
    rule_revision_ids: &[String],
    by_scene: &'a [SceneResolution],
) -> Option<Option<&'a str>> {
    let mut current_rule_ids = HashSet::new();
    let mut entries = BTreeSet::new();
    let mut bound = 0;
    let mut conflict = false;
    for scene in by_scene {
        match &scene.outcome {
            BindingResolution::Bound {
                entry_id,
                rule_revision_id,
                ..
            } => {
                bound += 1;
                entries.insert(entry_id.as_str());
                current_rule_ids.insert(rule_revision_id.as_str());
            }
            BindingResolution::Conflict { rule_revision_ids } => {
                conflict = true;
                current_rule_ids.extend(rule_revision_ids.iter().map(String::as_str));
            }
            BindingResolution::None => {}
        }
    }
    if !rule_revision_ids
        .iter()
        .all(|id| current_rule_ids.contains(id.as_str()))
    {
        return None;
    }
    let single = if !conflict && bound == by_scene.len() && entries.len() == 1 {
        entries.first().copied()
    } else {
        None
    };
    match outcome {
        Outcome::Applied | Outcome::Unchanged => single.map(Some),
        Outcome::Conflict => conflict.then_some(None),
        Outcome::SceneSplit => (!conflict && bound > 0 && single.is_none()).then_some(None),
        Outcome::Stale => None,
    }
}

fn proposal_lineage(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    item: &ApplyItem,
) -> anyhow::Result<ProposalLineage> {
    conn.query_row(
        "SELECT proposal.current_revision_id,
                (SELECT revision.id
                   FROM narrative_proposal_revisions revision
                  WHERE revision.proposal_id = proposal.id
                  ORDER BY revision.revision_number ASC
                  LIMIT 1),
                expected.payload_json,
                proposal.status,
                proposal.proposal_set_id,
                expected.reconciliation_envelope_json
           FROM narrative_proposals proposal
           JOIN narrative_proposal_sets proposal_set
             ON proposal_set.id = proposal.proposal_set_id
           JOIN narrative_proposal_revisions expected
             ON expected.proposal_id = proposal.id AND expected.id = ?4
          WHERE proposal.id = ?1
            AND proposal_set.project_id = ?2
            AND proposal_set.run_id = ?3",
        params![
            item.proposal_id,
            project_id,
            run_id,
            item.expected_revision_id
        ],
        |row| {
            Ok(ProposalLineage {
                current_revision_id: row.get(0)?,
                origin_revision_id: row.get(1)?,
                expected_payload_json: row.get(2)?,
                status: row.get(3)?,
                proposal_set_id: row.get(4)?,
                expected_envelope_json: row.get(5)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| anyhow!("proposal or expected revision is not in the requested project and run"))
}

/// The rules are re-resolved for the scenes the caller read them for. When the
/// proposal's envelope names the scenes of its evidence, they must be the same
/// set, so a rule from another scene cannot be applied and a scene cannot be
/// left out of the resolution.
fn require_evidence_scenes(
    envelope_json: Option<&str>,
    scene_ids: &[String],
) -> anyhow::Result<()> {
    let Some(envelope_json) = envelope_json else {
        return Ok(());
    };
    let envelope: Value = serde_json::from_str(envelope_json)
        .context("expected revision envelope is not JSON")?;
    let evidence_scenes = envelope
        .get("evidenceSet")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.get("sourceKey")?.as_str()?.strip_prefix("project:scene:"))
        .collect::<BTreeSet<_>>();
    anyhow::ensure!(
        evidence_scenes.is_empty()
            || evidence_scenes == scene_ids.iter().map(String::as_str).collect(),
        "identity correction scenes do not match the proposal evidence"
    );
    Ok(())
}

pub(super) fn proposal_set_summary(
    conn: &Connection,
    proposal_set_id: &str,
) -> anyhow::Result<Value> {
    let summary: Option<String> = conn.query_row(
        "SELECT summary_json FROM narrative_proposal_sets WHERE id = ?1",
        [proposal_set_id],
        |row| row.get(0),
    )?;
    Ok(serde_json::from_str(
        &summary.context("proposal set has no saved catalog")?,
    )?)
}

/// Native check that the record cannot claim a binding the rules did not name.
/// `applied`: the next revision is the expected one with only `binding` replaced
/// by a bind-existing to the rule entry (no alias or summary write, no compiled
/// operation). `unchanged`: the expected revision already binds that entry.
/// The entry is resolved through the catalog saved with the proposal set.
fn require_binding_to_rule_entry(
    item: &ApplyItem,
    expected: &Value,
    set_summary: &Value,
    rule_entry_id: &str,
) -> anyhow::Result<()> {
    let next = item.payload_json.as_ref().unwrap_or(expected);
    let entity_ref = next
        .pointer("/reviewPayload/binding/entityRef")
        .and_then(Value::as_str)
        .filter(|_| {
            next.pointer("/reviewPayload/binding/kind")
                .and_then(Value::as_str)
                == Some("bind-existing")
        })
        .context("identity correction binding must be bind-existing")?;
    let entities = set_summary
        .pointer("/catalog/entities")
        .and_then(Value::as_array)
        .context("proposal set has no saved catalog")?;
    let bound_entry = entities
        .iter()
        .find(|entity| entity.get("ref").and_then(Value::as_str) == Some(entity_ref))
        .and_then(|entity| entity.get("sourceKey"))
        .and_then(Value::as_str);
    anyhow::ensure!(
        bound_entry == Some(rule_entry_id),
        "identity correction binding does not name the rule entry"
    );
    if item.payload_json.is_some() {
        let replaced = bind_payload_to_rule_entry(expected, entity_ref)
            .context("expected revision has no reviewPayload")?;
        anyhow::ensure!(
            next == &replaced,
            "identity correction payload may only replace the binding of the expected revision"
        );
    }
    Ok(())
}

/// The exact binding rewrite shared with `bindPayloadToRuleEntry` in TypeScript.
pub(super) fn bind_payload_to_rule_entry(
    payload: &Value,
    entity_ref: &str,
) -> Option<Value> {
    let mut review = payload
        .get("reviewPayload")
        .filter(|value| value.is_object())
        .cloned()?;
    review["binding"] = json!({
        "kind": "bind-existing",
        "entityRef": entity_ref,
        "enrichment": {"aliasesToAdd": [], "summary": {"kind": "leave"}},
    });
    Some(json!({"version": 1, "reviewPayload": review, "compiledOperation": null}))
}

pub(super) fn saved_catalog_ref_for_entry<'a>(
    set_summary: &'a Value,
    entry_id: &str,
) -> Option<&'a str> {
    set_summary
        .pointer("/catalog/entities")?
        .as_array()?
        .iter()
        .find(|entity| entity.get("sourceKey").and_then(Value::as_str) == Some(entry_id))?
        .get("ref")?
        .as_str()
}

/// `identity_correction_applications` の 1 行。同じ型の ID が並ぶので名前で渡す。
pub(super) struct ApplicationRecord<'a> {
    pub(super) project_id: &'a str,
    pub(super) origin_proposal_revision_id: &'a str,
    pub(super) input_proposal_revision_id: &'a str,
    pub(super) output_proposal_revision_id: Option<&'a str>,
    pub(super) rule_revision_id: &'a str,
    pub(super) route: &'a str,
    pub(super) outcome: Outcome,
    pub(super) reason_code: &'a str,
    pub(super) reapply_batch_id: &'a str,
}

pub(super) fn insert_application_record(
    conn: &Connection,
    record: &ApplicationRecord<'_>,
) -> anyhow::Result<String> {
    let application_id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO identity_correction_applications
            (id, project_id, origin_proposal_revision_id,
             input_proposal_revision_id, output_proposal_revision_id,
             rule_revision_id, route, outcome, reason_code,
             reapply_batch_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            application_id,
            record.project_id,
            record.origin_proposal_revision_id,
            record.input_proposal_revision_id,
            record.output_proposal_revision_id,
            record.rule_revision_id,
            record.route,
            record.outcome.as_str(),
            record.reason_code,
            record.reapply_batch_id,
            Utc::now().to_rfc3339(),
        ],
    )?;
    Ok(application_id)
}

pub(super) fn is_stale_append_error(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        let message = cause.to_string();
        message.contains("NEX_PROPOSAL_REVISION_CONFLICT:")
            || message.contains("NEX_READ_SET_STALE:")
    })
}

pub(super) fn append_application_change_feed(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    application_ids: &[String],
) -> anyhow::Result<()> {
    let occurred_at = Utc::now().to_rfc3339();
    let event_uid = Uuid::new_v4().to_string();
    let canonical_event = AppendChangeEvent {
        event_uid: event_uid.clone(),
        scene_id: None,
        domain: "identity-correction".to_string(),
        op_type: APPLICATION_OP_TYPE.to_string(),
        entity_type: Some("identity_correction_application_batch".to_string()),
        entity_id: Some(run_id.to_string()),
        payload: json!({ "kind": APPLICATION_EVENT_KIND, "runId": run_id }).to_string(),
        timestamp: Utc::now().timestamp_millis(),
    };
    // ADR 015 v5: a correction record carries an ID and a kind only. The
    // proposal revision and the rule revision are read back from the row.
    let events = application_ids
        .iter()
        .map(|application_id| NarrativeChangeEventInput {
            object_key: json!({
                "kind": APPLICATION_EVENT_KIND,
                "applicationId": application_id,
            }),
            change_kind: "policy".to_string(),
            mutation_kind: "create".to_string(),
            before_version: None,
            before_digest: None,
            after_version: Some(1),
            after_digest: None,
            changed_paths: vec!["/identity-correction-applications".to_string()],
            text_impact: None,
            structural_impact: None,
        })
        .collect();
    let narrative_input = AppendNarrativeChangeTransactionInput {
        project_id: project_id.to_string(),
        request_id: format!("identity-correction-application-{}", Uuid::new_v4()),
        source_domain: APPLICATION_OP_TYPE.to_string(),
        source_change_event_uid: event_uid,
        cause_kind: NarrativeChangeCauseKind::Forward,
        origin: NarrativeChangeOrigin::AiApply,
        original_transaction_id: None,
        commit_id: None,
        journal_id: None,
        undo_journal_id: None,
        application_ids: Vec::new(),
        occurred_at,
        events,
    };
    append_canonical_and_narrative_change_in_tx(
        conn,
        project_id,
        run_id,
        &canonical_event,
        &narrative_input,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROJECT_ID: &str = "identity-correction-apply-project";
    const RUN_ID: &str = "identity-correction-apply-run";
    // Saved with the proposal set: K0001 is the rule entry, K0002 another one.
    const SET_SUMMARY: &str = r#"{"catalog":{"entities":[{"ref":"K0001","sourceKey":"entry-1"},{"ref":"K0002","sourceKey":"entry-2"}],"types":[]}}"#;

    fn review_payload(surface: &str, binding: Value) -> Value {
        json!({
            "version": 1,
            "reviewPayload": {"narrativeEntityId": "ne-1", "canonicalName": surface, "binding": binding},
            "compiledOperation": null,
        })
    }

    fn create_new() -> Value {
        review_payload(
            "Mira",
            json!({"kind": "create-new", "entry": {"name": "Mira", "aliases": [], "summary": null}}),
        )
    }

    fn bound_to(surface: &str, entity_ref: &str) -> Value {
        review_payload(
            surface,
            json!({
                "kind": "bind-existing",
                "entityRef": entity_ref,
                "enrichment": {"aliasesToAdd": [], "summary": {"kind": "leave"}},
            }),
        )
    }

    fn fixture() -> Database {
        let db = Database::new(std::path::Path::new(":memory:")).expect("open test database");
        db.migrate().expect("migrate test database");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects (id, title) VALUES (?1, 'Identity correction apply')",
                [PROJECT_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_extraction_runs
                    (id, project_id, surface_path_id, scope_json, spec_json, spec_digest,
                     status, created_at)
                 VALUES (?1, ?2, 'test', '{}', '{}', 'test', 'running', '2026-01-01T00:00:00.000Z')",
                params![RUN_ID, PROJECT_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_extraction_tasks
                    (id, run_id, task_kind, status, created_at)
                 VALUES ('task-1', ?1, 'test', 'completed', '2026-01-01T00:00:00.000Z')",
                [RUN_ID],
            )?;
            conn.execute(
                "INSERT INTO projects (id, title) VALUES ('other-project', 'Other project')",
                [],
            )?;
            conn.execute(
                "INSERT INTO narrative_extraction_runs
                    (id, project_id, surface_path_id, scope_json, spec_json, spec_digest,
                     status, created_at)
                 VALUES ('other-run', ?1, 'test', '{}', '{}', 'test', 'running', '2026-01-01T00:00:00.000Z'),
                        ('foreign-run', 'other-project', 'test', '{}', '{}', 'test', 'running', '2026-01-01T00:00:00.000Z')",
                [PROJECT_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposal_sets
                    (id, run_id, project_id, set_kind, summary_json, created_at, updated_at)
                 VALUES ('set-1', ?1, ?2, 'test', ?3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                params![RUN_ID, PROJECT_ID, SET_SUMMARY],
            )?;
            for (proposal, current) in [
                ("proposal-1", "revision-2"),
                ("proposal-2", "revision-3"),
                ("proposal-3", "revision-4"),
                ("proposal-4", "revision-5"),
            ] {
                conn.execute(
                    "INSERT INTO narrative_proposals
                        (id, proposal_set_id, proposal_key, kind, payload_json,
                         current_revision_id, created_at, updated_at)
                     VALUES (?1, 'set-1', ?1, 'test', '{}', ?2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                    params![proposal, current],
                )?;
            }
            conn.execute(
                "INSERT INTO narrative_proposal_sets
                    (id, run_id, project_id, set_kind, created_at, updated_at)
                 VALUES ('foreign-set', ?1, 'other-project', 'test', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                [RUN_ID],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposals
                    (id, proposal_set_id, proposal_key, kind, payload_json,
                     current_revision_id, created_at, updated_at)
                 VALUES ('foreign-proposal', 'foreign-set', 'foreign', 'test', '{}',
                         'foreign-revision', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
                [],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposal_revisions
                    (id, proposal_id, revision_number, payload_json, created_at, created_by)
                 VALUES ('foreign-revision', 'foreign-proposal', 1, '{}', '2026-01-01T00:00:00.000Z', 'test')",
                [],
            )?;
            for (entry, name) in [("entry-1", "Mira"), ("entry-2", "Ren")] {
                conn.execute(
                    "INSERT INTO codex_entries (id, project_id, type, name)
                     VALUES (?1, ?2, 'character', ?3)",
                    params![entry, PROJECT_ID, name],
                )?;
            }
            let source_key = format!("project:codex-catalog:{PROJECT_ID}");
            let source = super::super::source_revision::resolve_source_revision(
                conn,
                PROJECT_ID,
                RUN_ID,
                "codex-catalog",
                &source_key,
            )?;
            let read_set = json!([{
                "kind": "projection",
                "inputRef": source_key,
                "sourceKind": "codex-catalog",
                "revisionToken": source.revision_token
            }]);
            let envelope = json!({
                "changeKind": "revise",
                "readSetDigest": format!("sha256:{}", super::super::commit::digest_plan(&read_set)),
                "readSet": read_set,
                "evidenceSet": [],
                "sourceBasis": [{
                    "revisionToken": source.revision_token,
                    "sourceKey": format!("project:codex-catalog:{PROJECT_ID}"),
                    "sourceKind": "codex-catalog"
                }],
                "proposalSchemaVersion": "1",
                "proposalSchemaId": "test.proposal",
                "reconcilerVersion": "1.0.0",
                "reconcilerId": "test.reconciler",
                "taskId": "task-1",
                "runId": RUN_ID,
                "schemaVersion": 1
            });
            let validated = super::super::reconciliation_envelope::validate_reconciliation_envelope(
                conn,
                PROJECT_ID,
                RUN_ID,
                Some(&envelope),
            )?
            .expect("valid codex-catalog envelope");
            for (id, proposal, number) in [
                ("revision-1", "proposal-1", 1),
                ("revision-2", "proposal-1", 2),
                ("revision-3", "proposal-2", 1),
                ("revision-4", "proposal-3", 1),
                ("revision-5", "proposal-4", 1),
            ] {
                conn.execute(
                    "INSERT INTO narrative_proposal_revisions
                        (id, proposal_id, revision_number, payload_json, origin_kind,
                         reconciliation_envelope_json, reconciliation_envelope_digest,
                         created_at, created_by)
                     VALUES (?1, ?2, ?3, ?7, ?4, ?5, ?6, '2026-01-01T00:00:00.000Z', 'test')",
                    params![
                        id,
                        proposal,
                        number,
                        if id == "revision-2" { "enveloped" } else { "legacy-unbound" },
                        (id == "revision-2").then_some(&validated.canonical_json),
                        (id == "revision-2").then_some(&validated.digest),
                        // proposal-1 is still create-new; the others already bind K0001.
                        match proposal {
                            "proposal-1" => create_new(),
                            "proposal-2" => bound_to("Mira", "K0001"),
                            "proposal-3" => bound_to("Conflict", "K0001"),
                            _ => bound_to("Split", "K0001"),
                        }
                        .to_string(),
                    ],
                )?;
            }
            // The reason column is the private text that must never leave the table.
            insert_rule(conn, PROJECT_ID, "rule-1", None, "Mira", "entry-1")?;
            insert_rule(conn, PROJECT_ID, "rule-2", Some("scene-2"), "Mira", "entry-1")?;
            insert_rule(conn, PROJECT_ID, "rule-c1", None, "Conflict", "entry-1")?;
            insert_rule(conn, PROJECT_ID, "rule-c2", None, "Conflict", "entry-2")?;
            insert_rule(conn, PROJECT_ID, "rule-s", Some("scene-2"), "Split", "entry-1")?;
            insert_rule(conn, "other-project", "foreign-rule", None, "Mira", "entry-1")?;
            Ok(())
        })
        .expect("seed fixture");
        db
    }

    fn insert_rule(
        conn: &Connection,
        project_id: &str,
        rule_id: &str,
        scene_id: Option<&str>,
        surface: &str,
        entry_id: &str,
    ) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO identity_correction_rule_revisions
                (id, project_id, rule_id, revision_no, state, kind, scope_kind,
                 scope_scene_id, surface_text, entry_id, reason, provenance_kind, actor_id,
                 created_at, request_id)
             VALUES (?1, ?2, ?1, 1, 'active', 'must-link-surface', ?3, ?4, ?5, ?6,
                     'PRIVATE RULE TEXT', 'test', 'test', '2026-01-01T00:00:00.000Z', ?1)",
            params![
                rule_id,
                project_id,
                if scene_id.is_some() { "exact" } else { "any" },
                scene_id,
                surface,
                entry_id
            ],
        )?;
        Ok(())
    }

    // What the renderer read for each fixture proposal.
    fn item(proposal_id: &str, expected_revision_id: &str, outcome: &str, reason: &str) -> Value {
        let (surface, scene_ids, rule_ids): (&str, &[&str], &[&str]) = match proposal_id {
            "proposal-3" => ("Conflict", &["scene-1"], &["rule-c1", "rule-c2"]),
            "proposal-4" => ("Split", &["scene-1", "scene-2"], &["rule-s"]),
            _ => ("Mira", &["scene-1"], &["rule-1"]),
        };
        json!({
            "proposalId": proposal_id,
            "expectedRevisionId": expected_revision_id,
            "surface": surface,
            "sceneIds": scene_ids,
            "ruleRevisionIds": rule_ids,
            "outcome": outcome,
            "reasonCode": reason,
        })
    }

    fn reason_codes(db: &Database) -> Vec<String> {
        db.with_conn(|conn| {
            Ok(conn
                .prepare("SELECT reason_code FROM identity_correction_applications ORDER BY rowid")?
                .query_map([], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        })
        .expect("read reason codes")
    }

    fn apply(db: &Database, items: Vec<Value>) -> anyhow::Result<Value> {
        apply_in(db, PROJECT_ID, RUN_ID, items)
    }

    fn apply_in(
        db: &Database,
        project_id: &str,
        run_id: &str,
        items: Vec<Value>,
    ) -> anyhow::Result<Value> {
        identity_correction_extraction_apply(
            db,
            IdentityCorrectionExtractionApplyPayload {
                project_id: project_id.to_owned(),
                run_id: run_id.to_owned(),
                items,
            },
        )
    }

    fn application_count(db: &Database) -> i64 {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM identity_correction_applications",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("count application records")
    }

    fn catalog_token(db: &Database) -> String {
        db.with_conn(|conn| {
            Ok(super::super::source_revision::resolve_source_revision(
                conn,
                PROJECT_ID,
                RUN_ID,
                "codex-catalog",
                &format!("project:codex-catalog:{PROJECT_ID}"),
            )?
            .revision_token)
        })
        .expect("read codex-catalog token")
    }

    #[test]
    fn applied_appends_revision_and_one_record_per_rule() {
        let db = fixture();
        let envelope_digest: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT reconciliation_envelope_digest
                       FROM narrative_proposal_revisions WHERE id = 'revision-2'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("read saved envelope digest");
        let mut applied = applied_item(&db);
        applied["sceneIds"] = json!(["scene-1", "scene-2"]);
        applied["ruleRevisionIds"] = json!(["rule-1", "rule-2"]);
        let result = apply(&db, vec![applied]).expect("append under inherited envelope");
        let revision_id = result["items"][0]["revisionId"]
            .as_str()
            .expect("applied revision id");
        assert_eq!(result["outcomeCounts"]["applied"], 1);
        assert_eq!(application_count(&db), 2);
        let appended_digest: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT reconciliation_envelope_digest
                       FROM narrative_proposal_revisions WHERE id = ?1",
                    [revision_id],
                    |row| row.get(0),
                )?)
            })
            .expect("read appended envelope digest");
        assert_eq!(result["items"][0]["reconciliationEnvelopeDigest"], appended_digest);
        assert_eq!(appended_digest, envelope_digest, "inherited envelope keeps its digest");
        db.with_conn(|conn| {
            let rows: Vec<(String, String, String, String)> = conn
                .prepare(
                    "SELECT origin_proposal_revision_id, input_proposal_revision_id,
                            output_proposal_revision_id, route
                       FROM identity_correction_applications ORDER BY rowid",
                )?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
                .collect::<rusqlite::Result<_>>()?;
            assert_eq!(rows.len(), 2);
            assert!(rows.iter().all(|row| {
                row.0 == "revision-1" && row.1 == "revision-2"
                    && row.2 == revision_id && row.3 == APPLICATION_ROUTE
            }));
            Ok(())
        })
        .expect("inspect applied records");
        assert!(result.to_string().find("PRIVATE RULE TEXT").is_none());
    }

    #[test]
    fn rule_revisions_leave_catalog_token_and_saved_append_read_set_fresh() {
        let db = fixture();
        let before = catalog_token(&db);
        for (id, rule_id, revision_no, supersedes, state) in [
            ("rule-3", "rule-3", 1, None, "active"),
            ("rule-1-r2", "rule-1", 2, Some("rule-1"), "active"),
            ("rule-1-r3", "rule-1", 3, Some("rule-1-r2"), "retired"),
        ] {
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO identity_correction_rule_revisions
                        (id, project_id, rule_id, revision_no, supersedes_revision_id,
                         state, kind, scope_kind, surface_text, entry_id, provenance_kind,
                         actor_id, created_at, request_id)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'must-link-surface',
                             'any', 'Other', 'entry-1', 'test', 'test',
                             '2026-01-01T00:00:00.000Z', ?1)",
                    params![id, PROJECT_ID, rule_id, revision_no, supersedes, state],
                )?;
                Ok(())
            })
            .expect("create, replace, or retire one rule revision");
            assert_eq!(catalog_token(&db), before);
        }

        // rule-1 is now retired; scene-2 still binds through rule-2.
        let mut applied = applied_item(&db);
        applied["sceneIds"] = json!(["scene-2"]);
        applied["ruleRevisionIds"] = json!(["rule-2"]);
        let result = apply(&db, vec![applied]).expect("catalog read-set remains current");
        assert_eq!(result["outcomeCounts"]["applied"], 1);
        assert_eq!(catalog_token(&db), before);
    }

    #[test]
    fn records_non_applied_outcomes_once_per_rule_without_exposing_rule_text() {
        let db = fixture();
        let mut unchanged = item("proposal-2", "revision-3", "unchanged", "already-bound");
        unchanged["sceneIds"] = json!(["scene-1", "scene-2"]);
        unchanged["ruleRevisionIds"] = json!(["rule-1", "rule-2"]);
        let result = apply(
            &db,
            vec![
                unchanged,
                item("proposal-3", "revision-4", "conflict", "rule-conflict"),
                item("proposal-4", "revision-5", "scene-split", "scene-split"),
            ],
        )
        .expect("record non-applied outcomes");

        assert_eq!(result["outcomeCounts"]["unchanged"], 1);
        assert_eq!(result["outcomeCounts"]["conflict"], 1);
        assert_eq!(result["outcomeCounts"]["scene-split"], 1);
        assert_eq!(application_count(&db), 5);
        assert!(result.to_string().find("PRIVATE RULE TEXT").is_none());
        db.with_conn(|conn| {
            let records: Vec<(String, String, Option<String>, String)> = conn
                .prepare(
                    "SELECT origin_proposal_revision_id, input_proposal_revision_id,
                            output_proposal_revision_id, reapply_batch_id
                       FROM identity_correction_applications ORDER BY rowid",
                )?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
                .collect::<rusqlite::Result<_>>()?;
            assert_eq!(
                records
                    .iter()
                    .map(|record| (record.0.as_str(), record.1.as_str()))
                    .collect::<Vec<_>>(),
                [
                    ("revision-3", "revision-3"),
                    ("revision-3", "revision-3"),
                    ("revision-4", "revision-4"),
                    ("revision-4", "revision-4"),
                    ("revision-5", "revision-5"),
                ]
            );
            assert!(records
                .iter()
                .all(|record| record.2.is_none() && record.3 == RUN_ID));
            let application_ids: Vec<String> = conn
                .prepare("SELECT id FROM identity_correction_applications ORDER BY rowid")?
                .query_map([], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            let object_keys: Vec<Value> = conn
                .prepare("SELECT object_key_json FROM narrative_change_events ORDER BY rowid")?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
                .into_iter()
                .map(|raw| serde_json::from_str(&raw))
                .collect::<Result<_, _>>()?;
            assert_eq!(
                object_keys,
                application_ids
                    .iter()
                    .map(|id| json!({"kind": APPLICATION_EVENT_KIND, "applicationId": id}))
                    .collect::<Vec<_>>(),
                "the feed object key carries the application ID and the kind only"
            );
            let canonical: String = conn.query_row(
                "SELECT payload FROM change_events WHERE op_type = ?1",
                [APPLICATION_OP_TYPE],
                |row| row.get(0),
            )?;
            assert_eq!(
                serde_json::from_str::<Value>(&canonical)?,
                json!({"kind": APPLICATION_EVENT_KIND, "runId": RUN_ID}),
                "the canonical payload carries the run ID and the kind only"
            );
            Ok(())
        })
        .expect("inspect records and feed");
    }

    #[test]
    fn stale_item_is_recorded_and_later_items_continue() {
        let db = fixture();
        let result = apply(
            &db,
            vec![
                item("proposal-1", "revision-1", "conflict", "rule-conflict"),
                item("proposal-2", "revision-3", "unchanged", "already-bound"),
            ],
        )
        .expect("stale item does not stop the batch");
        assert_eq!(result["outcomeCounts"]["stale"], 1);
        assert_eq!(result["outcomeCounts"]["unchanged"], 1);
        assert_eq!(application_count(&db), 2);
        let stale_reason: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT reason_code FROM identity_correction_applications
                      WHERE input_proposal_revision_id = 'revision-1'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("read stale record");
        assert_eq!(stale_reason, STALE_REVISION);
    }

    #[test]
    fn invalid_vocab_foreign_project_and_run_fail_without_writes() {
        for invalid in [
            item("proposal-1", "revision-2", "stale", "revision-stale"),
            item("proposal-1", "revision-2", "other", "rule-bound"),
            item("proposal-1", "revision-2", "applied", "already-bound"),
            item("proposal-1", "revision-2", "conflict", "unknown-reason"),
        ] {
            let db = fixture();
            assert!(apply(&db, vec![invalid]).is_err());
            assert_eq!(application_count(&db), 0);
        }

        let db = fixture();
        let mut foreign = item("proposal-1", "revision-2", "unchanged", "already-bound");
        foreign["proposalId"] = json!("missing-proposal");
        assert!(apply(&db, vec![foreign]).is_err());
        assert!(apply_in(
            &db,
            PROJECT_ID,
            "other-run",
            vec![item("proposal-1", "revision-2", "unchanged", "already-bound")],
        )
        .is_err());
        assert!(apply(
            &db,
            vec![item(
                "foreign-proposal",
                "foreign-revision",
                "unchanged",
                "already-bound",
            )],
        )
        .is_err());
        assert!(apply_in(
            &db,
            "other-project",
            "foreign-run",
            vec![{
                let mut item = item("proposal-1", "revision-2", "unchanged", "already-bound");
                item["ruleRevisionIds"] = json!(["foreign-rule"]);
                item
            }],
        )
        .is_err());
        assert_eq!(application_count(&db), 0);
    }

    fn envelope_digest(db: &Database) -> String {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT reconciliation_envelope_digest
                   FROM narrative_proposal_revisions WHERE id = 'revision-2'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("read saved envelope digest")
    }

    fn proposal_one_state(db: &Database) -> (String, i64) {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT p.current_revision_id,
                        (SELECT COUNT(*) FROM narrative_proposal_revisions r
                          WHERE r.proposal_id = p.id)
                   FROM narrative_proposals p WHERE p.id = 'proposal-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
        .expect("read proposal-1")
    }

    fn applied_item(db: &Database) -> Value {
        let mut applied = item("proposal-1", "revision-2", "applied", "rule-bound");
        applied["payloadJson"] = bound_to("Mira", "K0001");
        applied["inheritReconciliationEnvelope"] = json!({
            "parentRevisionId": "revision-2",
            "expectedEnvelopeDigest": envelope_digest(db),
        });
        applied
    }

    // expectedRevisionId は今の版のままで、親の envelope の source だけが古い：
    // append 自身が NEX_READ_SET_STALE を返し、savepoint を戻して次の item に進む。
    #[test]
    fn a_stale_read_set_is_recorded_without_a_revision_and_later_items_continue() {
        let db = fixture();
        let before = catalog_token(&db);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name)
                 VALUES ('entry-added-later', ?1, 'character', 'Added after the save')",
                [PROJECT_ID],
            )?;
            Ok(())
        })
        .expect("change the codex catalog");
        assert_ne!(catalog_token(&db), before);

        let applied = applied_item(&db);
        let result = apply(
            &db,
            vec![
                applied,
                item("proposal-2", "revision-3", "unchanged", "already-bound"),
            ],
        )
        .expect("a stale read set does not stop the batch");

        assert_eq!(result["items"][0]["outcome"], "stale");
        assert!(result["items"][0].get("revisionId").is_none());
        assert_eq!(result["items"][1]["outcome"], "unchanged");
        assert_eq!(proposal_one_state(&db), ("revision-2".to_string(), 2));
        assert_eq!(application_count(&db), 2);
    }

    #[test]
    fn a_repeated_proposal_is_rejected_without_writes() {
        let db = fixture();
        let error = apply(
            &db,
            vec![
                applied_item(&db),
                item("proposal-1", "revision-2", "conflict", "rule-conflict"),
            ],
        )
        .expect_err("one proposal per call");
        assert!(error.to_string().contains("must not repeat a proposalId"));
        assert_eq!(proposal_one_state(&db), ("revision-2".to_string(), 2));
        assert_eq!(application_count(&db), 0);
    }

    // 同じ run の再送は冪等にしない：UNIQUE に当たって全体が失敗し、何も増えない。
    #[test]
    fn resending_the_same_run_fails_without_new_writes() {
        for first in ["unchanged", "applied"] {
            let db = fixture();
            let request = if first == "applied" {
                applied_item(&db)
            } else {
                item("proposal-2", "revision-3", "unchanged", "already-bound")
            };
            apply(&db, vec![request.clone()]).expect("first call");
            let state = proposal_one_state(&db);
            assert!(apply(&db, vec![request]).is_err(), "resend of {first}");
            assert_eq!(proposal_one_state(&db), state);
            assert_eq!(application_count(&db), 1);
        }
    }

    #[test]
    fn only_binding_rules_can_ground_an_application() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO identity_correction_rule_revisions
                    (id, project_id, rule_id, revision_no, state, kind, scope_kind,
                     entry_id, other_entry_id, provenance_kind, actor_id, created_at, request_id)
                 VALUES ('cannot-link', ?1, 'cannot-link', 1, 'active', 'cannot-link-entries',
                         'any', 'entry-1', 'entry-2', 'test', 'test', '2026-01-01T00:00:00.000Z', 'cannot-link')",
                [PROJECT_ID],
            )?;
            Ok(())
        })
        .expect("seed a cannot-link rule");
        let mut request = item("proposal-1", "revision-2", "conflict", "rule-conflict");
        request["ruleRevisionIds"] = json!(["cannot-link"]);
        assert!(apply(&db, vec![request]).is_err());
        assert_eq!(application_count(&db), 0);
    }

    #[test]
    fn an_application_cannot_claim_a_binding_the_rules_did_not_name() {
        let db = fixture();
        for (pointer, value) in [
            ("/reviewPayload/binding/entityRef", json!("K0002")),
            ("/reviewPayload/binding/entityRef", json!("entry-1")),
            ("/reviewPayload/binding/enrichment/aliasesToAdd", json!(["Mi"])),
            ("/reviewPayload/binding/kind", json!("create-new")),
            ("/reviewPayload/canonicalName", json!("Other")),
            ("/compiledOperation", json!({"kind": "codex.entry.create"})),
        ] {
            let mut applied = applied_item(&db);
            *applied["payloadJson"]
                .pointer_mut(pointer)
                .expect("field in the fixture payload") = value.clone();
            assert!(apply(&db, vec![applied]).is_err(), "{pointer} = {value}");
        }
        // unchanged claims that the expected revision already binds the entry.
        assert!(apply(
            &db,
            vec![item("proposal-1", "revision-2", "unchanged", "already-bound")],
        )
        .is_err());
        // A surface that is not the proposal's is a caller error.
        let mut other_surface = applied_item(&db);
        other_surface["surface"] = json!("Conflict");
        assert!(apply(&db, vec![other_surface]).is_err());

        assert_eq!(proposal_one_state(&db), ("revision-2".to_string(), 2));
        assert_eq!(application_count(&db), 0);
    }

    // TS の bindPayloadToRuleEntry と同じ試験値を受け付ける。
    #[test]
    fn the_shared_rule_binding_shape_is_accepted() {
        let shared: Value = serde_json::from_str(include_str!(
            "../../../../../policies/narrative/fixtures/identity-correction-rule-binding-v1.json"
        ))
        .expect("parse the shared fixture");
        let mut applied = item("proposal", "revision", "applied", "rule-bound");
        applied["payloadJson"] = shared["applied"].clone();
        applied["inheritReconciliationEnvelope"] =
            json!({"parentRevisionId": "revision", "expectedEnvelopeDigest": "digest"});
        require_binding_to_rule_entry(
            &parse_item(&applied).expect("parse the applied item"),
            &shared["parent"],
            &serde_json::from_str(SET_SUMMARY).expect("parse the saved catalog"),
            shared["entryId"].as_str().expect("entryId"),
        )
        .expect("Native accepts the shape the renderer builds");
    }

    // 呼び手が読んだ後に状況が変わった：版を足さず、理由を分けて stale に記録する。
    #[test]
    fn a_claim_that_no_longer_holds_is_recorded_as_stale() {
        type Change = fn(&Connection) -> anyhow::Result<()>;
        let cases: [(&str, Change, &str); 4] = [
            (
                "rules-changed",
                |conn| insert_rule(conn, PROJECT_ID, "late-rule", None, "Mira", "entry-2"),
                "a competing rule appeared",
            ),
            (
                "rules-changed",
                |conn| {
                    conn.execute(
                        "INSERT INTO identity_correction_rule_revisions
                            (id, project_id, rule_id, revision_no, supersedes_revision_id, state,
                             kind, scope_kind, surface_text, entry_id, provenance_kind, actor_id,
                             created_at, request_id)
                         VALUES ('rule-1-retired', ?1, 'rule-1', 2, 'rule-1', 'retired',
                                 'must-link-surface', 'any', 'Mira', 'entry-1', 'test', 'test',
                                 '2026-01-01T00:00:00.000Z', 'rule-1-retired')",
                        [PROJECT_ID],
                    )?;
                    Ok(())
                },
                "the rule was retired",
            ),
            (
                "rules-changed",
                |conn| {
                    conn.execute("DELETE FROM codex_entries WHERE id = 'entry-1'", [])?;
                    Ok(())
                },
                "the entry was deleted",
            ),
            (
                "proposal-decided",
                |conn| {
                    conn.execute(
                        "UPDATE narrative_proposals SET status = 'approved' WHERE id = 'proposal-1'",
                        [],
                    )?;
                    Ok(())
                },
                "the author approved the proposal",
            ),
        ];
        for (reason, change, label) in cases {
            let db = fixture();
            let applied = applied_item(&db);
            db.with_conn(change).expect(label);
            let result = apply(&db, vec![applied]).expect(label);
            assert_eq!(result["items"][0]["outcome"], "stale", "{label}");
            assert_eq!(reason_codes(&db), [reason], "{label}");
            assert_eq!(proposal_one_state(&db), ("revision-2".to_string(), 2), "{label}");
        }
    }

    // The writer checks the scenes before it records anything.
    #[test]
    fn a_call_with_other_scenes_than_the_evidence_is_rejected() {
        let db = fixture();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_proposal_revisions
                    (id, proposal_id, revision_number, payload_json, origin_kind,
                     reconciliation_envelope_json, reconciliation_envelope_digest,
                     created_at, created_by)
                 VALUES ('revision-3b', 'proposal-2', 2, ?1, 'enveloped', ?2, 'digest',
                         '2026-01-01T00:00:00.000Z', 'test')",
                params![
                    bound_to("Mira", "K0001").to_string(),
                    json!({"evidenceSet": [{"sourceKey": "project:scene:scene-9"}]}).to_string(),
                ],
            )?;
            conn.execute(
                "UPDATE narrative_proposals SET current_revision_id = 'revision-3b'
                  WHERE id = 'proposal-2'",
                [],
            )?;
            Ok(())
        })
        .expect("name another evidence scene");
        let error = apply(
            &db,
            vec![item("proposal-2", "revision-3b", "unchanged", "already-bound")],
        )
        .expect_err("scenes differ");
        assert!(error.to_string().contains("proposal evidence"), "{error:#}");
        assert_eq!(application_count(&db), 0);
    }

    #[test]
    fn scenes_must_be_the_proposal_evidence_scenes() {
        let envelope = json!({"evidenceSet": [
            {"evidenceRef": "a", "sourceKey": "project:scene:scene-1"},
            {"evidenceRef": "b", "sourceKey": "project:scene:scene-2"},
        ]})
        .to_string();
        let scenes = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();
        require_evidence_scenes(Some(&envelope), &scenes(&["scene-2", "scene-1"]))
            .expect("the same set");
        for other in [&["scene-1"][..], &["scene-1", "scene-2", "scene-3"], &[]] {
            assert!(require_evidence_scenes(Some(&envelope), &scenes(other)).is_err());
        }
        require_evidence_scenes(None, &scenes(&["scene-3"])).expect("no envelope to check");
    }

    // 適用の記録の event は誰の Source でもない。周期が止まらないことを固定する。
    #[test]
    fn application_events_advance_the_freshness_cursor() {
        use super::super::incremental_freshness::{
            run_incremental_freshness_cycle, IncrementalFreshnessCycleOutcome,
        };
        let db = fixture();
        // The cycle only observes the Feed of a project that has a Semantic Epoch.
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_semantic_epochs
                    (id, project_id, epoch_number, reason, created_at)
                 VALUES ('epoch-0', ?1, 0, 'initial', '2026-01-01T00:00:00.000Z')",
                [PROJECT_ID],
            )?;
            Ok(())
        })
        .expect("seed the semantic epoch");
        apply(&db, vec![applied_item(&db)]).expect("apply one rule");
        let outcome = run_incremental_freshness_cycle(&db)
            .expect("cycle accepts identity correction application events");
        assert!(
            matches!(outcome, IncrementalFreshnessCycleOutcome::Processed(_)),
            "the application event should be processed: {outcome:?}"
        );
    }

    #[test]
    fn a_late_validation_error_rolls_back_earlier_application_rows() {
        let db = fixture();
        let invalid = item("missing-proposal", "revision-1", "unchanged", "already-bound");
        assert!(apply(
            &db,
            vec![
                item("proposal-1", "revision-2", "conflict", "rule-conflict"),
                invalid,
            ],
        )
        .is_err());
        assert_eq!(application_count(&db), 0);
    }
}
