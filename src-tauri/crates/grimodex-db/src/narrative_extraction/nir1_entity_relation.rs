//! Native-owned persistence boundary for reviewed NIR-1 Entity/Relation input.
//!
//! This lane deliberately reuses the existing ProposalSet/Proposal/Revision/
//! Decision ledger.  The bundle is stored as a typed payload with a Native
//! generated revision identity; it is not a promotion of the mutable Codex
//! catalog and it does not create a Graph index or a product-facing reader.

use chrono::{DateTime, NaiveDateTime, SecondsFormat, Utc};
use grimodex_core::narrative_project_scope_authority::{
    compare_utf16, NarrativeProjectScopeAuthorityMappingV1, NarrativeProjectScopeAuthorityV1,
};
use grimodex_core::narrative_scene_scope::{
    NarrativeSceneScopeBindingV1, NarrativeScopeCompatibilityMarkerV1, NarrativeScopeConstraintV1,
    NarrativeScopePrincipalV1,
};
use grimodex_core::narrative_scope_authority_basis::{
    NarrativeScopeAuthorityStoryTimeOrderV2, NarrativeScopeAuthorityUnresolvedReasonV2,
};
use grimodex_core::summary_document::summary_plain_opt;
use grimodex_core::{
    canonical_json_digest, canonical_json_string,
    narrative_dependency::{canonicalize_dependency_selector, DependencyRole, DependencySelector},
    narrative_nir1, CanonicalJsonStream,
};
use narrative_nir1::{
    validate_entity_relation_bundle, validate_entity_relation_revision_envelope_v2, EntityInput,
    EntityRelationBundle, EvidenceInput, GraphEdgeInput, ScopeBinding, ScopeValue,
    ENTITY_RELATION_ADAPTER_ID, ENTITY_RELATION_ADAPTER_VERSION, ENTITY_RELATION_ASSERTION_KIND,
    ENTITY_RELATION_INDEX_KEY, ENTITY_RELATION_MATERIAL_CONTRACT_ID, ENTITY_RELATION_PRODUCER,
    ENTITY_RELATION_SOURCE_KIND,
};
use rusqlite::types::{FromSqlError, ValueRef};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use uuid::Uuid;

use super::c2zc_canonical_cutover::{
    current_c2zc_run_epoch_in_tx, is_generic_freshness_canonical,
    validate_current_evaluation_run_reference,
};
use super::declaration_storage::{
    read_active_dependency_declaration_set_in_tx, write_dependency_declaration_set_in_tx,
    ActiveDependencyDeclarationSetRead, DependencyDeclaration, DependencyDeclarationSetRequest,
};
use super::dependency_edges::{
    consumer_dependency_set_digest, find_edges_by_consumer, record_dependency_edge_in_tx,
    DependencyEdge,
};
use super::evaluator::{evaluate_edge, BuildAction, EdgeComparisonInput, EvidenceFreshness};
use super::execution_state::next_run_lifecycle_timestamp_in_tx;
use super::human_material_basis::{
    D1DeclarationProjection, MaterialBasis, MaterialDependencyEntry, MaterialEvidenceEntry,
    MaterialSourceBasisEntry,
};
use super::nir1_capacity::{check_active_work, parse_json_with_active_work};
use super::project_scope_authority::load_live_project_scope_authority_with_scene_bindings;
use super::publish_runtime::{
    publish_complete_runless_freshness_in_tx, worst_edge_state_for_consumer,
};
use super::reconciliation_envelope::{
    load_source_basis_rows, validate_v2_nested_digest_fields, SourceBasisRow,
};
use super::repository::{
    current_chronicle_run_spec_for_run, ensure_run_project, insert_source_basis_rows,
    REVIEW_RESUMABLE_RUN_PREDICATE_SQL,
};
use super::revision_eligibility::pending;
use super::scene_scope_projection as projection;
use super::semantic_epoch::{get_current_epoch, CurrentEpoch};
use super::source_revision::is_validation_terminated;
use super::task_leases::with_immediate_transaction;
use crate::narrative_runtime_policy::require_narrative_extraction_allowed;
use crate::Database;

#[cfg(test)]
mod a3_axis_reason_tests;
pub(super) mod bulk_confirm;
mod project_reads;
pub(super) mod seed_visibility;
use project_reads::{load_a3_query_context, A3QueryOutcome, SceneScopes};
#[cfg(feature = "native-current-human-capture")]
pub(crate) use project_reads::{
    load_history_facts, HistoryStoryFact, HistoryViewpointFact, Nir1HistoryFacts,
};
#[cfg(all(test, feature = "native-current-human-capture"))]
pub(crate) use project_reads::{HistoryAutoFacts, HistoryMappingFacts};
pub(crate) use project_reads::{Nir1ProjectReads, RegistrationProjectReads};

/// Reserved ProposalSet kind. Generic proposal persistence cannot use this
/// value; the typed adapter below is the only writer for this contract.
pub const NIR1_ENTITY_RELATION_SET_KIND: &str = "nir1.entity-relation.revision@1";
pub const NIR1_ENTITY_RELATION_PROPOSAL_KIND: &str = "nir1.entity-relation@1";
pub const NIR1_ENTITY_RELATION_REVISION_ORIGIN: &str = "nir1-typed";
pub const NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH: &str = "nir1/entity-relation-review";
pub const NIR1_ENTITY_RELATION_DECISION_LOCKED: &str = "NEX_NIR1_ENTITY_RELATION_DECISION_LOCKED";
pub const NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_IDS: usize = 64;
pub const NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_EDGE_CANDIDATES_PER_ID: usize = 16;
const NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_ID_UTF16_UNITS: usize = 512;

type TypedCanonicalFreshnessRow = (
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    String,
);
/// Identity and approval columns of one typed Revision. The payload and the
/// envelope are deliberately not here: they are the large parts, read later.
type TypedRevisionCoreRow = (
    String,
    String,
    String,
    String,
    String,
    String,
    Option<String>,
    String,
);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Nir1EntityRelationRevisionRequest {
    pub run_id: String,
    pub project_id: String,
    pub proposal_key: String,
    /// `revisionId` is replaced by the Native-generated immutable Revision
    /// identity at persistence time. The field remains part of the shared
    /// bundle shape so the same type can be consumed by the graph primitive.
    pub bundle: EntityRelationBundle,
}

/// Renderer supplies only the live object identities selected for review. The
/// Native adapter resolves labels, type, Relation endpoints/version, summary
/// or name Evidence, and the current Scope authority in the same transaction.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Nir1EntityRelationRevisionPrepareRequest {
    pub project_id: String,
    pub scene_id: String,
    pub proposal_key: Option<String>,
    pub entity_ids: Vec<String>,
    pub relation_ids: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Nir1EntityRelationRevision {
    pub project_id: String,
    pub run_id: String,
    pub proposal_set_id: String,
    pub proposal_id: String,
    pub revision_id: String,
    pub bundle_digest: String,
    pub eligibility_source: &'static str,
    pub index_key: &'static str,
    /// The sealed source/dependency references that A3/B/D1 may consume. It
    /// contains no transitive closure bodies beyond the typed Evidence quote
    /// already present in the bundle.
    pub material_basis: MaterialBasis,
    pub canonical_freshness: Nir1EntityRelationFreshness,
    pub bundle: EntityRelationBundle,
    /// The exact current Decision is Native-only.  It is retained for
    /// request-local consumers (such as D1 packing) and deliberately omitted
    /// from renderer-facing serialization.
    #[serde(skip)]
    pub(crate) decision: Option<Nir1EntityRelationDecision>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Nir1EntityRelationHistoricalRevision {
    pub revision_id: String,
    pub bundle: EntityRelationBundle,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Nir1EntityRelationFreshness {
    pub semantic_epoch_id: String,
    pub dependency_set_digest: String,
    pub declaration_set_id: String,
    pub declaration_set_digest: String,
    pub last_evaluated_run_id: Option<String>,
    pub edge_count: usize,
    pub feed_acknowledged_through_sequence: i64,
    pub feed_head_sequence: i64,
}

/// How much of the current Decision row a typed read keeps.
///
/// The Graph never uses the free-form columns, and `decision_json` can be as
/// large as a whole Revision may be (2 MiB in the C-query). A reader that only
/// needs to know who approved asks for [`DecisionRead::Approval`], which selects
/// the identifying columns and leaves the rest in SQLite; D1 packing asks for
/// [`DecisionRead::Complete`] because it binds and counts every column.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum DecisionRead {
    Complete,
    Approval,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Nir1EntityRelationDecision {
    id: String,
    revision_id: String,
    decision: String,
    created_at: String,
    actor_kind: String,
    actor_id: String,
    /// The free-form columns; present only for a [`DecisionRead::Complete`] read.
    detail: Option<Nir1EntityRelationDecisionDetail>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Nir1EntityRelationDecisionDetail {
    decision_json: String,
    created_by: String,
    authority_scope: Option<String>,
    override_field_paths_json: String,
}

impl Nir1EntityRelationDecision {
    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn revision_id(&self) -> &str {
        &self.revision_id
    }

    pub(crate) fn decision(&self) -> &str {
        &self.decision
    }

    pub(crate) fn created_at(&self) -> &str {
        &self.created_at
    }

    pub(crate) fn actor_kind(&self) -> &str {
        &self.actor_kind
    }

    pub(crate) fn actor_id(&self) -> &str {
        &self.actor_id
    }

    /// `None` when the read asked only for [`DecisionRead::Approval`].
    pub(crate) fn detail(&self) -> Option<&Nir1EntityRelationDecisionDetail> {
        self.detail.as_ref()
    }
}

impl Nir1EntityRelationDecisionDetail {
    pub(crate) fn decision_json(&self) -> &str {
        &self.decision_json
    }

    pub(crate) fn created_by(&self) -> &str {
        &self.created_by
    }

    pub(crate) fn authority_scope(&self) -> Option<&str> {
        self.authority_scope.as_deref()
    }

    pub(crate) fn override_field_paths_json(&self) -> &str {
        &self.override_field_paths_json
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", content = "result", rename_all = "camelCase")]
pub enum Nir1EntityRelationRevisionRead {
    Available(Box<Nir1EntityRelationRevision>),
    Unavailable { reason: String },
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", content = "result", rename_all = "camelCase")]
pub enum Nir1EntityRelationRevisionCurrentRead {
    Draft(Box<Nir1EntityRelationRevision>),
    Available(Box<Nir1EntityRelationRevision>),
    Unavailable { reason: String },
}

/// A request-local L6 disclosure proof. This is deliberately transient: it
/// carries the exact current Revision plus the live Scope
/// tokens needed by a caller to consume the result in the same read snapshot,
/// but it is not another persisted authority or renderer response shape.
#[derive(Debug)]
pub struct Nir1EntityRelationDisclosure {
    pub revision: Box<Nir1EntityRelationRevision>,
    pub decision_token: String,
    pub freshness_token: String,
    pub query_scene_id: String,
    pub query_scene_source_token: String,
    pub query_scene_incarnation_id: String,
    pub query_scene_scope_token: String,
    pub scope_authority_revision: String,
    pub effective_axis: String,
    pub axis_fallback_reason: Option<String>,
    pub reveal_state_token: String,
    pub material_scene_proofs: Vec<Nir1EntityRelationMaterialSceneProof>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Nir1EntityRelationMaterialSceneProof {
    pub scene_id: String,
    pub scene_incarnation_id: String,
    pub scene_scope_token: String,
}

#[derive(Debug)]
pub enum Nir1EntityRelationDisclosureRead {
    Eligible(Box<Nir1EntityRelationDisclosure>),
    Unavailable { reason: String },
}

/// Renderer-safe projection of a qualified typed revision.  The Native
/// reader above remains the full A3/B/D1 authority; this DTO deliberately
/// omits material basis, canonical Freshness, source tokens, and Scope.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Nir1EntityRelationRevisionReviewEvidence {
    pub evidence_id: String,
    pub source_ref: String,
    pub quote: String,
    pub start_utf16: usize,
    pub end_utf16: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Nir1EntityRelationRevisionReviewEntity {
    pub entity_id: String,
    pub entity_type: String,
    pub label: String,
    pub evidence: Vec<Nir1EntityRelationRevisionReviewEvidence>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Nir1EntityRelationRevisionReviewRelation {
    pub edge_id: String,
    pub from_entity_id: String,
    pub to_entity_id: String,
    pub relation_type: String,
    pub directionality: String,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Nir1EntityRelationRevisionReviewResult {
    pub project_id: String,
    pub run_id: String,
    pub proposal_set_id: String,
    pub proposal_id: String,
    pub revision_id: String,
    pub scene_id: String,
    pub entities: Vec<Nir1EntityRelationRevisionReviewEntity>,
    pub relations: Vec<Nir1EntityRelationRevisionReviewRelation>,
}

fn typed_review_scene_id(bundle: &EntityRelationBundle) -> String {
    let scene_ids = bundle
        .entities
        .iter()
        .filter_map(|entity| match &entity.scope.reading {
            ScopeValue::Exact { value } => value.strip_prefix("scene:"),
            _ => None,
        })
        .filter(|scene_id| !scene_id.is_empty())
        .collect::<HashSet<_>>();
    if scene_ids.len() == 1 {
        scene_ids.into_iter().next().unwrap_or_default().to_owned()
    } else {
        String::new()
    }
}

fn typed_review_result(
    revision: &Nir1EntityRelationRevision,
) -> Nir1EntityRelationRevisionReviewResult {
    Nir1EntityRelationRevisionReviewResult {
        project_id: revision.project_id.clone(),
        run_id: revision.run_id.clone(),
        proposal_set_id: revision.proposal_set_id.clone(),
        proposal_id: revision.proposal_id.clone(),
        revision_id: revision.revision_id.clone(),
        scene_id: typed_review_scene_id(&revision.bundle),
        entities: revision
            .bundle
            .entities
            .iter()
            .map(|entity| Nir1EntityRelationRevisionReviewEntity {
                entity_id: entity.entity_id.clone(),
                entity_type: entity.entity_type.clone(),
                label: entity.label.clone(),
                evidence: entity
                    .evidence
                    .iter()
                    .map(|evidence| Nir1EntityRelationRevisionReviewEvidence {
                        evidence_id: evidence.evidence_id.clone(),
                        source_ref: evidence.source_ref.clone(),
                        quote: evidence.quote.clone(),
                        start_utf16: evidence.start_utf16,
                        end_utf16: evidence.end_utf16,
                    })
                    .collect(),
            })
            .collect(),
        relations: revision
            .bundle
            .relations
            .iter()
            .map(|relation| Nir1EntityRelationRevisionReviewRelation {
                edge_id: relation.edge_id.clone(),
                from_entity_id: relation.from_entity_id.clone(),
                to_entity_id: relation.to_entity_id.clone(),
                relation_type: relation.relation_type.clone(),
                directionality: relation.directionality.clone(),
                evidence_ids: relation.evidence_ids.clone(),
            })
            .collect(),
    }
}

pub fn nir1_entity_relation_revision_read_for_renderer(
    response: Nir1EntityRelationRevisionRead,
) -> anyhow::Result<Value> {
    Ok(match response {
        Nir1EntityRelationRevisionRead::Available(revision) => json!({
            "status": "available",
            "result": typed_review_result(&revision),
        }),
        Nir1EntityRelationRevisionRead::Unavailable { reason } => json!({
            "status": "unavailable",
            "result": { "reason": reason },
        }),
    })
}

pub fn nir1_entity_relation_revision_current_read_for_renderer(
    response: Nir1EntityRelationRevisionCurrentRead,
) -> anyhow::Result<Value> {
    Ok(match response {
        Nir1EntityRelationRevisionCurrentRead::Draft(revision) => json!({
            "status": "draft",
            "result": typed_review_result(&revision),
        }),
        Nir1EntityRelationRevisionCurrentRead::Available(revision) => json!({
            "status": "available",
            "result": typed_review_result(&revision),
        }),
        Nir1EntityRelationRevisionCurrentRead::Unavailable { reason } => json!({
            "status": "unavailable",
            "result": { "reason": reason },
        }),
    })
}

/// Reduce the Native prepare response to an opaque durable receipt.  The
/// nested full Revision is intentionally never serialized across this
/// mutation boundary; callers must use a separately gated current reader.
pub fn nir1_entity_relation_revision_prepare_receipt(value: Value) -> anyhow::Result<Value> {
    let run_id = value
        .get("runId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_RECEIPT_INVALID"))?;
    let result = value
        .get("result")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_RECEIPT_INVALID"))?;
    let proposal_set_id = result
        .get("proposalSetId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_RECEIPT_INVALID"))?;
    let proposal_id = result
        .get("proposalId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_RECEIPT_INVALID"))?;
    let revision_id = result
        .get("revisionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_RECEIPT_INVALID"))?;
    Ok(json!({
        "runId": run_id,
        "status": "draft",
        "receipt": {
            "proposalSetId": proposal_set_id,
            "proposalId": proposal_id,
            "revisionId": revision_id,
            "status": "unreviewed",
        },
    }))
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredNir1EntityRelationPayload {
    schema_version: u64,
    kind: String,
    producer: String,
    project_id: String,
    revision_id: String,
    bundle: EntityRelationBundle,
}

const NIR1_ENTITY_RELATION_CONTEXT_STAGE: &str = "nir1-entity-relation-native";
const NIR1_ENTITY_RELATION_CONTEXT_VERSION: &str = "chronicle.context-set/1";

fn digest_bytes(value: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(value)))
}

/// The live project Scope authority and the validated Scene bindings of one
/// read snapshot. A Scene Scope projection resolves from this pair, so an
/// anchor never costs a read of its own; the token of an anchor is computed
/// once per snapshot.
struct LiveScope<'a> {
    authority: Cow<'a, NarrativeProjectScopeAuthorityV1>,
    scene_bindings: Cow<'a, BTreeMap<String, NarrativeSceneScopeBindingV1>>,
    anchor_tokens: RefCell<HashMap<String, String>>,
}

impl<'a> LiveScope<'a> {
    fn new(
        authority: Cow<'a, NarrativeProjectScopeAuthorityV1>,
        scene_bindings: Cow<'a, BTreeMap<String, NarrativeSceneScopeBindingV1>>,
    ) -> Self {
        Self {
            authority,
            scene_bindings,
            anchor_tokens: RefCell::new(HashMap::new()),
        }
    }

    fn from_read(read: super::project_scope_authority::LiveProjectScopeRead) -> LiveScope<'static> {
        LiveScope::new(Cow::Owned(read.authority), Cow::Owned(read.scene_bindings))
    }

    fn authority(&self) -> &NarrativeProjectScopeAuthorityV1 {
        &self.authority
    }

    /// The token of the Scene Scope projection of `scene_id`. Failures keep
    /// the projection's own closed codes (`NEX_SOURCE_MISSING`, `_STALE`,
    /// `_PROJECT_MISMATCH`, `_KEY_INVALID`).
    fn projection_token(&self, project_id: &str, scene_id: &str) -> anyhow::Result<String> {
        anyhow::ensure!(
            project_id == self.authority.project_id,
            "NEX_SOURCE_PROJECT_MISMATCH: projection project is not the live authority's project"
        );
        if let Some(token) = self.anchor_tokens.borrow().get(scene_id) {
            return Ok(token.clone());
        }
        let key = projection::source_key(scene_id)?;
        let token = projection::resolve_with_authority(
            project_id,
            &key,
            &self.authority,
            &self.scene_bindings,
        )?;
        self.anchor_tokens
            .borrow_mut()
            .insert(scene_id.to_owned(), token.clone());
        Ok(token)
    }
}

/// The component contract version the writer seals new Revisions with.
/// Version 1 bound the whole project Scope authority; it is read only to be
/// declared unavailable (see [`classify_typed_material_contract`]).
const TYPED_MATERIAL_CONTRACT_VERSION: &str = "2";
#[cfg(test)]
const TYPED_MATERIAL_CONTRACT_LEGACY_VERSION: &str = "1";

fn typed_component_contract_digest(version: &str) -> anyhow::Result<String> {
    Ok(canonical_json_digest(&json!({
        "contractId": ENTITY_RELATION_MATERIAL_CONTRACT_ID,
        "version": version,
    }))?)
}

fn typed_component_contract_dependency_id(version: &str) -> String {
    format!("nir1:component-contract:{version}")
}

/// The distinct anchor Scenes of the bundle's Entities: the Scene each
/// Entity's `scope.reading` names, in Scene id order. An Entity without an
/// anchor (not `Exact`, or not a Scene) is not a valid typed input.
fn typed_anchor_scene_ids(bundle: &EntityRelationBundle) -> anyhow::Result<BTreeSet<&str>> {
    bundle
        .entities
        .iter()
        .map(|entity| {
            projection::anchor_scene_id(&entity.scope.reading).ok_or_else(|| {
                anyhow::anyhow!(
                    "NIR1_SCOPE_ANCHOR_INVALID: Entity '{}' reading does not name a Scene",
                    entity.entity_id
                )
            })
        })
        .collect()
}

fn build_typed_material_basis(
    conn: &Connection,
    project_id: &str,
    bundle: &EntityRelationBundle,
    scope: &LiveScope<'_>,
    observed_at: &str,
) -> anyhow::Result<MaterialBasis> {
    let mut anchors = Vec::new();
    for scene_id in typed_anchor_scene_ids(bundle)? {
        check_active_work(conn)?;
        anchors.push((
            scene_id,
            projection::source_key(scene_id)?,
            scope.projection_token(project_id, scene_id)?,
        ));
    }
    let source_basis = typed_source_basis(bundle, observed_at, |source_basis| {
        for (_, key, token) in &anchors {
            source_basis.push(MaterialSourceBasisEntry {
                source_kind: projection::SOURCE_KIND.into(),
                source_key: key.clone(),
                revision_token: token.clone(),
                revision_observed_at: Some(observed_at.into()),
            });
        }
    });
    let scope_dependencies = anchors
        .iter()
        .map(|(scene_id, key, _)| (format!("nir1:scope:{scene_id}"), key.clone()))
        .collect::<Vec<_>>();
    assemble_typed_material(
        conn,
        bundle,
        source_basis,
        scope_dependencies,
        TYPED_MATERIAL_CONTRACT_VERSION,
    )
}

/// The Codex Sources of the bundle plus the Scope Sources `add_scope` pushes,
/// sorted by Source key.
fn typed_source_basis(
    bundle: &EntityRelationBundle,
    observed_at: &str,
    add_scope: impl FnOnce(&mut Vec<MaterialSourceBasisEntry>),
) -> Vec<MaterialSourceBasisEntry> {
    let mut source_basis = bundle
        .entities
        .iter()
        .map(|entity| MaterialSourceBasisEntry {
            source_kind: "codex-entry".into(),
            source_key: format!("codex:{}", entity.entity_id),
            revision_token: entity.source_token.clone(),
            revision_observed_at: Some(observed_at.into()),
        })
        .chain(
            bundle
                .relations
                .iter()
                .map(|relation| MaterialSourceBasisEntry {
                    source_kind: "codex-relation".into(),
                    source_key: format!("codex-relation:{}", relation.edge_id),
                    revision_token: relation.source_token.clone(),
                    revision_observed_at: Some(observed_at.into()),
                }),
        )
        .collect::<Vec<_>>();
    add_scope(&mut source_basis);
    source_basis.sort_by(|left, right| left.source_key.cmp(&right.source_key));
    source_basis
}

/// Seal the Evidence, dependency set and digests of one material basis.
/// `scope_dependencies` is `(dependency id, Source key)` of every Scope
/// Source already in `source_basis`; `contract_version` names the component
/// contract.
fn assemble_typed_material(
    conn: &Connection,
    bundle: &EntityRelationBundle,
    source_basis: Vec<MaterialSourceBasisEntry>,
    scope_dependencies: Vec<(String, String)>,
    contract_version: &str,
) -> anyhow::Result<MaterialBasis> {
    let mut evidence_set = bundle
        .entities
        .iter()
        .flat_map(|entity| {
            entity
                .evidence
                .iter()
                .map(|evidence| MaterialEvidenceEntry {
                    evidence_ref: evidence.evidence_id.clone(),
                    document_ref: evidence.source_ref.clone(),
                    quote: evidence.quote.clone(),
                    quote_digest: digest_bytes(evidence.quote.as_bytes()),
                    source_key: format!("codex:{}", entity.entity_id),
                    revision_token: entity.source_token.clone(),
                })
        })
        .collect::<Vec<_>>();
    evidence_set.sort_by(|left, right| left.evidence_ref.cmp(&right.evidence_ref));

    let context_id = "context:nir1.entity-relation".to_string();
    let mut dependency_set = Vec::new();
    for entity in &bundle.entities {
        check_active_work(conn)?;
        let source_key = format!("codex:{}", entity.entity_id);
        for evidence in &entity.evidence {
            check_active_work(conn)?;
            dependency_set.push(MaterialDependencyEntry {
                dependency_id: format!("nir1:evidence:{}", evidence.evidence_id),
                input_ref: source_key.clone(),
                context_ids: vec![context_id.clone()],
                role: DependencyRole::DirectEvidence,
                selector: DependencySelector::WholeSource,
            });
        }
        dependency_set.push(MaterialDependencyEntry {
            dependency_id: format!("nir1:entity:{}", entity.entity_id),
            input_ref: source_key,
            context_ids: vec![context_id.clone()],
            role: DependencyRole::EntityResolution,
            selector: DependencySelector::WholeSource,
        });
    }
    for relation in &bundle.relations {
        check_active_work(conn)?;
        dependency_set.push(MaterialDependencyEntry {
            dependency_id: format!("nir1:relation:{}", relation.edge_id),
            input_ref: format!("codex-relation:{}", relation.edge_id),
            context_ids: vec![context_id.clone()],
            role: DependencyRole::EntityResolution,
            selector: DependencySelector::WholeSource,
        });
    }
    for (dependency_id, input_ref) in scope_dependencies {
        dependency_set.push(MaterialDependencyEntry {
            dependency_id,
            input_ref,
            context_ids: vec![context_id.clone()],
            role: DependencyRole::ScopeResolution,
            selector: DependencySelector::WholeSource,
        });
    }
    let component_contract_digest = typed_component_contract_digest(contract_version)?;
    let component_input_ref = source_basis
        .first()
        .map(|source| source.source_key.clone())
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_MATERIAL_SOURCE_EMPTY"))?;
    dependency_set.push(MaterialDependencyEntry {
        dependency_id: typed_component_contract_dependency_id(contract_version),
        input_ref: component_input_ref,
        context_ids: vec![context_id],
        role: DependencyRole::ComponentContract,
        selector: DependencySelector::ComponentContract {
            contract_id: ENTITY_RELATION_MATERIAL_CONTRACT_ID.into(),
            contract_digest: component_contract_digest,
        },
    });
    dependency_set.sort_by(|left, right| left.dependency_id.cmp(&right.dependency_id));

    let dependency_set_digest = canonical_json_digest(&serde_json::to_value(&dependency_set)?)?;
    let material_basis_digest = canonical_json_digest(&json!({
        "sourceBasis": source_basis,
        "evidenceSet": evidence_set,
        "dependencySet": dependency_set,
    }))?;
    Ok(MaterialBasis {
        source_basis,
        evidence_set,
        dependency_set,
        dependency_set_digest,
        material_basis_digest,
    })
}

/// How a stored material basis relates to the component contract this build
/// writes. Decided from the material alone (the contract dependency, its
/// selector digest and the envelope's `componentContractDigest`), never
/// inferred from which Sources the basis happens to hold.
#[derive(Debug, Eq, PartialEq)]
enum TypedMaterialContract {
    /// Version 2: the Scope is bound by one Scene Scope projection per anchor.
    Current,
    /// Version 1: the Scope was the whole project Scope authority. It is never
    /// rewritten and never re-checked against the project token.
    Superseded,
    /// The declarations disagree with each other or with the Sources held.
    Mixed,
    /// A version, contract id or shape this build does not know.
    Unsupported,
}

fn classify_typed_material_contract(
    material: &MaterialBasis,
    envelope_component_digest: Option<&str>,
) -> anyhow::Result<TypedMaterialContract> {
    let digest_v1 = typed_component_contract_digest("1")?;
    let digest_v2 = typed_component_contract_digest("2")?;
    let digest_version = |digest: &str| -> Option<u8> {
        if digest == digest_v1 {
            Some(1)
        } else if digest == digest_v2 {
            Some(2)
        } else {
            None
        }
    };
    let mut components = material
        .dependency_set
        .iter()
        .filter(|dependency| dependency.role == DependencyRole::ComponentContract);
    let (Some(component), None) = (components.next(), components.next()) else {
        return Ok(TypedMaterialContract::Unsupported);
    };
    let id_version = match component.dependency_id.as_str() {
        "nir1:component-contract:1" => Some(1),
        "nir1:component-contract:2" => Some(2),
        _ => None,
    };
    let selector_version = match &component.selector {
        DependencySelector::ComponentContract {
            contract_id,
            contract_digest,
        } if contract_id == ENTITY_RELATION_MATERIAL_CONTRACT_ID => digest_version(contract_digest),
        _ => None,
    };
    let envelope_version = envelope_component_digest.and_then(digest_version);
    let (Some(id_version), Some(selector_version), Some(envelope_version)) =
        (id_version, selector_version, envelope_version)
    else {
        return Ok(TypedMaterialContract::Unsupported);
    };
    if id_version != selector_version || selector_version != envelope_version {
        return Ok(TypedMaterialContract::Mixed);
    }
    let holds = |kind: &str| {
        material
            .source_basis
            .iter()
            .any(|source| source.source_kind == kind)
    };
    Ok(match id_version {
        1 if holds(projection::SOURCE_KIND) => TypedMaterialContract::Mixed,
        1 => TypedMaterialContract::Superseded,
        _ if holds("project-scope-authority") => TypedMaterialContract::Mixed,
        _ => TypedMaterialContract::Current,
    })
}

fn typed_assertion_scope() -> Value {
    let any = || json!({"kind": "any"});
    json!({
        "schemaVersion": 2,
        "registryVersion": "narrative-scope/2",
        "timeline": any(),
        "worldline": any(),
        "scene": any(),
        "viewpoint": any(),
        "knowledgeHolder": any(),
        "audience": any(),
        "narrativeLayer": any(),
        "storyTime": any(),
        "readingOrder": any(),
    })
}

fn build_typed_envelope(
    run_id: &str,
    revision_id: &str,
    payload: &Value,
    bundle_digest: &str,
    material: &MaterialBasis,
    component_contract_digest: &str,
) -> anyhow::Result<Value> {
    let producer = json!({
        "kind": "reconciler-proposal",
        "id": ENTITY_RELATION_PRODUCER,
        "version": "1",
    });
    let assertion_scope = typed_assertion_scope();
    let assertion_payload = json!({
        "bundleDigest": bundle_digest,
        "revisionId": revision_id,
    });
    let assertion_core = canonical_json_digest(&json!({
        "assertionKind": ENTITY_RELATION_ASSERTION_KIND,
        "payloadSchemaRef": {
            "id": narrative_nir1::ENTITY_RELATION_ASSERTION_SCHEMA_ID,
            "version": narrative_nir1::ENTITY_RELATION_ASSERTION_SCHEMA_VERSION,
        },
        "typedSemanticPayload": assertion_payload,
        "modality": "modality-inference",
        "polarity": "affirmative",
        "supportClass": "direct-source",
        "producer": producer,
    }))?;
    let scope_digest = canonical_json_digest(&assertion_scope)?;
    let assertion_digest = canonical_json_digest(&json!({
        "assertionCoreDigest": assertion_core,
        "scopeDigest": scope_digest,
    }))?;
    let context_set = json!([{
        "contextId": "context:nir1.entity-relation",
        "inputRef": material.source_basis[0].source_key,
        "stageId": NIR1_ENTITY_RELATION_CONTEXT_STAGE,
        "exposure": "deterministic-stage",
        "selector": {"kind": "whole-source"},
    }]);
    let context_set_digest = canonical_json_digest(&json!({
        "version": NIR1_ENTITY_RELATION_CONTEXT_VERSION,
        "entries": context_set,
    }))?;
    let value = json!({
        "schemaVersion": 2,
        "assertion": {
            "assertionId": Value::Null,
            "assertionKind": ENTITY_RELATION_ASSERTION_KIND,
            "payloadSchemaRef": {
                "id": narrative_nir1::ENTITY_RELATION_ASSERTION_SCHEMA_ID,
                "version": narrative_nir1::ENTITY_RELATION_ASSERTION_SCHEMA_VERSION,
            },
            "payload": assertion_payload,
            "scope": assertion_scope,
            "modality": "modality-inference",
            "polarity": "affirmative",
            "supportClass": "direct-source",
            "producer": producer,
        },
        "assertionDigests": {
            "assertionCoreDigest": assertion_core,
            "scopeDigest": scope_digest,
            "assertionDigest": assertion_digest,
        },
        "changeIntent": {"changeKind": "add"},
        "effectiveMaterialBasis": material,
        "revisionBasis": {
            "kind": "interpretation",
            "runId": run_id,
            "taskId": format!("nir1.entity-relation:{revision_id}"),
            "producer": producer,
            "contextSet": context_set,
            "contextSetDigest": context_set_digest,
            "componentContractDigest": component_contract_digest,
            "finalRequestDigest": canonical_json_digest(payload)?,
        },
        "projectionBinding": {
            "proposalKind": ENTITY_RELATION_ASSERTION_KIND,
            "proposalSchemaRef": {
                "id": narrative_nir1::ENTITY_RELATION_ASSERTION_SCHEMA_ID,
                "version": narrative_nir1::ENTITY_RELATION_ASSERTION_SCHEMA_VERSION,
            },
            "proposalPayloadDigest": canonical_json_digest(payload)?,
            "adapterContractId": ENTITY_RELATION_ADAPTER_ID,
            "adapterContractVersion": ENTITY_RELATION_ADAPTER_VERSION,
        },
    });
    validate_entity_relation_revision_envelope_v2(&value)
        .map_err(|error| anyhow::anyhow!("NIR1_ENTITY_RELATION_ENVELOPE_INVALID: {error}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_ENVELOPE_INVALID"))?;
    validate_v2_nested_digest_fields(object).map_err(|error| {
        anyhow::anyhow!("NIR1_ENTITY_RELATION_ENVELOPE_DIGEST_INVALID: {error}")
    })?;
    Ok(value)
}

fn source_basis_rows(material: &MaterialBasis) -> Vec<SourceBasisRow> {
    material
        .source_basis
        .iter()
        .enumerate()
        .map(|(ordinal, source)| SourceBasisRow {
            ordinal: ordinal as i64,
            source_kind: source.source_kind.clone(),
            source_key: source.source_key.clone(),
            revision_token: source.revision_token.clone(),
            observed_at: source.revision_observed_at.clone(),
        })
        .collect()
}

/// Codex Entity/Relation identities stay inside this adapter and are written
/// verbatim to the existing V1/D1 authorities; the Scene Scope projection is
/// a registered Source whose key grammar `scene_scope_projection` owns.
fn typed_source_identity(
    source: &MaterialSourceBasisEntry,
    #[cfg_attr(not(test), allow(unused_variables))] project_id: &str,
) -> anyhow::Result<String> {
    let expected = match source.source_kind.as_str() {
        "codex-entry" => {
            anyhow::ensure!(
                source.source_key.starts_with("codex:")
                    && source.source_key.len() > "codex:".len(),
                "NIR1_ENTITY_RELATION_SOURCE_IDENTITY_INVALID"
            );
            source.source_key.clone()
        }
        "codex-relation" => {
            anyhow::ensure!(
                source.source_key.starts_with("codex-relation:")
                    && source.source_key.len() > "codex-relation:".len(),
                "NIR1_ENTITY_RELATION_SOURCE_IDENTITY_INVALID"
            );
            source.source_key.clone()
        }
        kind if kind == projection::SOURCE_KIND => {
            let scene_id = projection::scene_id_from_source_key(&source.source_key)
                .map_err(|_| anyhow::anyhow!("NIR1_ENTITY_RELATION_SCOPE_SOURCE_IDENTITY_INVALID"))?;
            anyhow::ensure!(
                projection::source_key(scene_id)? == source.source_key,
                "NIR1_ENTITY_RELATION_SCOPE_SOURCE_IDENTITY_INVALID"
            );
            source.source_key.clone()
        }
        // Test only: the version 1 builder that proves a superseded Revision
        // is read as unavailable. Production never writes or checks this kind.
        #[cfg(test)]
        "project-scope-authority" => {
            let expected = format!("project:scope-authority:{project_id}");
            anyhow::ensure!(
                source.source_key == expected,
                "NIR1_ENTITY_RELATION_SCOPE_SOURCE_IDENTITY_INVALID"
            );
            expected
        }
        other => anyhow::bail!(
            "NIR1_ENTITY_RELATION_SOURCE_KIND_UNSUPPORTED: typed source kind '{other}' is not allowed"
        ),
    };
    Ok(expected)
}

/// Project the typed dependency set into the existing D1 declaration
/// authority. Multiple Evidence entries can name one Entity Source; D1 is a
/// set of `(source, role, selector)` rows, so those declarations are emitted
/// once while every Evidence and dependency id remains in the sealed basis.
fn typed_d1_declaration_set(
    material: &MaterialBasis,
    project_id: &str,
    revision_id: &str,
) -> anyhow::Result<D1DeclarationProjection> {
    let source_keys = material
        .source_basis
        .iter()
        .map(|source| typed_source_identity(source, project_id))
        .collect::<anyhow::Result<HashSet<_>>>()?;
    let mut seen = HashSet::new();
    let mut declarations = Vec::new();
    for dependency in &material.dependency_set {
        anyhow::ensure!(
            source_keys.contains(&dependency.input_ref),
            "NIR1_ENTITY_RELATION_DEPENDENCY_SOURCE_MISSING"
        );
        let selector_json = canonicalize_dependency_selector(&dependency.selector)?;
        let key = (
            dependency.input_ref.clone(),
            dependency.role.as_str().to_owned(),
            selector_json,
        );
        if seen.insert(key) {
            declarations.push(DependencyDeclaration {
                source_object_identity: dependency.input_ref.clone(),
                role: dependency.role,
                selector: dependency.selector.clone(),
            });
        }
    }
    anyhow::ensure!(
        !declarations.is_empty(),
        "NIR1_ENTITY_RELATION_DECLARATION_SET_EMPTY"
    );
    Ok(D1DeclarationProjection {
        project_id: project_id.to_owned(),
        consumer_kind: "proposal-revision".to_owned(),
        consumer_key: revision_id.to_owned(),
        producer_id: "proposal-revision-source-basis".to_owned(),
        producer_generation: 1,
        declarations,
    })
}

fn record_typed_dependency_edges_in_tx(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    revision_id: &str,
    rows: &[SourceBasisRow],
    created_at: &str,
) -> anyhow::Result<()> {
    for row in rows {
        let source = MaterialSourceBasisEntry {
            source_kind: row.source_kind.clone(),
            source_key: row.source_key.clone(),
            revision_token: row.revision_token.clone(),
            revision_observed_at: row.observed_at.clone(),
        };
        let source_object_identity = typed_source_identity(&source, project_id)?;
        let read_set_json = serde_json::to_string(&[row.revision_token.as_str()])?;
        record_dependency_edge_in_tx(
            conn,
            project_id,
            "proposal-revision",
            revision_id,
            &source_object_identity,
            &read_set_json,
            None,
            Some(run_id),
            created_at,
        )?;
    }
    Ok(())
}

fn materialize_typed_authorities_in_tx(
    conn: &mut Connection,
    project_id: &str,
    _run_id: &str,
    revision_id: &str,
    material: &MaterialBasis,
    scope: &LiveScope<'_>,
    created_at: &str,
) -> anyhow::Result<()> {
    let epoch_id = get_current_epoch(conn, project_id)?
        .map(|epoch| epoch.id)
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_CURRENT_EPOCH_UNAVAILABLE"))?;
    let projection = typed_d1_declaration_set(material, project_id, revision_id)?;
    write_dependency_declaration_set_in_tx(
        conn,
        DependencyDeclarationSetRequest {
            project_id: projection.project_id,
            consumer_kind: projection.consumer_kind,
            consumer_key: projection.consumer_key,
            producer_id: projection.producer_id,
            producer_generation: projection.producer_generation,
            expected_head_version: 0,
            declarations: projection.declarations,
            created_at: created_at.into(),
        },
    )?;
    let edges = find_edges_by_consumer(conn, project_id, "proposal-revision", revision_id)?;
    let observations = edges
        .iter()
        .map(|edge| {
            Ok((
                edge.id.clone(),
                evaluate_typed_edge(conn, project_id, edge, Some(scope))?,
            ))
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    publish_complete_runless_freshness_in_tx(
        conn,
        project_id,
        "proposal-revision",
        revision_id,
        &observations,
        &epoch_id,
        created_at,
    )?;
    Ok(())
}

/// Re-derive and compare every persisted authority for one typed Revision in
/// the caller's read snapshot. This is deliberately a typed-local check:
/// generic material membership remains unable to classify this family.
fn validate_typed_persisted_material(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    revision_id: &str,
    material: &MaterialBasis,
) -> anyhow::Result<()> {
    let expected_sources = source_basis_rows(material);
    let persisted_sources = load_source_basis_rows(conn, revision_id)?;
    anyhow::ensure!(
        persisted_sources == expected_sources,
        "NIR1_ENTITY_RELATION_SOURCE_BASIS_MISMATCH"
    );

    let edges = find_edges_by_consumer(conn, project_id, "proposal-revision", revision_id)?;
    anyhow::ensure!(
        edges.len() == expected_sources.len(),
        "NIR1_ENTITY_RELATION_V1_EDGE_SET_MISMATCH"
    );
    for source in &expected_sources {
        check_active_work(conn)?;
        let matching = edges
            .iter()
            .filter(|edge| edge.source_object_identity == source.source_key)
            .collect::<Vec<_>>();
        anyhow::ensure!(
            matching.len() == 1,
            "NIR1_ENTITY_RELATION_V1_EDGE_SOURCE_MISMATCH"
        );
        let edge = matching[0];
        let read_set: Vec<String> = parse_json_with_active_work(conn, &edge.read_set_json)
            .map_err(|error| {
                if is_validation_terminated(&error) {
                    error
                } else {
                    anyhow::anyhow!("NIR1_ENTITY_RELATION_V1_READ_SET_INVALID")
                }
            })?;
        anyhow::ensure!(
            edge.project_id == project_id
                && edge.consumer_kind == "proposal-revision"
                && edge.consumer_key == revision_id
                && edge.owning_run_id.as_deref() == Some(run_id)
                && read_set == vec![source.revision_token.clone()],
            "NIR1_ENTITY_RELATION_V1_EDGE_BINDING_MISMATCH"
        );
    }

    let expected_d1 = typed_d1_declaration_set(material, project_id, revision_id)?;
    let ActiveDependencyDeclarationSetRead::Active(actual_d1) =
        read_active_dependency_declaration_set_in_tx(
            conn,
            project_id,
            "proposal-revision",
            revision_id,
        )?
    else {
        anyhow::bail!("NIR1_ENTITY_RELATION_D1_UNAVAILABLE");
    };
    anyhow::ensure!(
        actual_d1.project_id == expected_d1.project_id
            && actual_d1.consumer_kind == expected_d1.consumer_kind
            && actual_d1.consumer_key == expected_d1.consumer_key
            && actual_d1.producer_id == expected_d1.producer_id
            && actual_d1.producer_generation == expected_d1.producer_generation
            && actual_d1.entries.len() == expected_d1.declarations.len(),
        "NIR1_ENTITY_RELATION_D1_BINDING_MISMATCH"
    );
    let mut expected_declarations = expected_d1
        .declarations
        .iter()
        .map(|declaration| {
            check_active_work(conn)?;
            Ok((
                declaration.source_object_identity.clone(),
                declaration.role.as_str().to_owned(),
                canonicalize_dependency_selector(&declaration.selector)?,
            ))
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    let mut actual_declarations = actual_d1
        .entries
        .iter()
        .map(|entry| {
            check_active_work(conn)?;
            Ok((
                entry.source_object_identity.clone(),
                entry.dependency_role.as_str().to_owned(),
                canonicalize_dependency_selector(&parse_json_with_active_work(
                    conn,
                    &entry.selector_json,
                )?)?,
            ))
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    expected_declarations.sort();
    actual_declarations.sort();
    anyhow::ensure!(
        actual_declarations == expected_declarations,
        "NIR1_ENTITY_RELATION_D1_DECLARATION_SET_MISMATCH"
    );
    Ok(())
}

fn canonical_instant(value: &str) -> bool {
    DateTime::parse_from_rfc3339(value).is_ok_and(|instant| {
        instant
            .with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
            == value
    })
}

/// Resolve the Source shapes admitted by `nir1.entity-relation@1`: the two
/// Codex shapes (not registered with the generic Source resolver; the typed
/// reader is their sole consumer) and the Scene Scope projection. `scope` is
/// the caller's read of the same snapshot; without it the projection reads
/// the Scope authority itself.
fn resolve_typed_source_token(
    conn: &Connection,
    project_id: &str,
    source_object_identity: &str,
    scope: Option<&LiveScope<'_>>,
) -> anyhow::Result<Option<String>> {
    if let Some(entity_id) = source_object_identity.strip_prefix("codex:") {
        if entity_id.trim().is_empty() {
            return Ok(None);
        }
        return conn
            .query_row(
                "SELECT updated_at
                   FROM codex_entries
                  WHERE id = ?1 AND project_id = ?2
                    AND context_mode NOT IN ('hidden', 'suppress')",
                params![entity_id, project_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map(|updated_at| updated_at.map(|value| format!("codex:{entity_id}@{value}")))
            .map_err(Into::into);
    }
    if let Some(relation_id) = source_object_identity.strip_prefix("codex-relation:") {
        if relation_id.trim().is_empty() {
            return Ok(None);
        }
        return conn
            .query_row(
                "SELECT version, updated_at
                   FROM codex_relations
                  WHERE id = ?1 AND project_id = ?2",
                params![relation_id, project_id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map(|value| {
                value.map(|(version, updated_at)| {
                    format!("v{version}@{updated_at}:relation:{relation_id}")
                })
            })
            .map_err(Into::into);
    }
    if source_object_identity.starts_with(projection::SOURCE_PREFIX) {
        // A Scene that is missing or no longer live has no projection (`None`,
        // the same "absent Source" the Codex arms return); a malformed key or
        // a project mismatch stays an error.
        let resolved = match scope {
            Some(scope) => projection::scene_id_from_source_key(source_object_identity)
                .and_then(|scene_id| scope.projection_token(project_id, scene_id)),
            None => projection::resolve(conn, project_id, source_object_identity),
        };
        return projection::token_or_absent(resolved);
    }
    // Test only: a version 1 edge still names the whole project Scope
    // authority. Production does not resolve it: a superseded Revision is
    // unavailable by its contract, never by the project token.
    #[cfg(test)]
    if source_object_identity == format!("project:scope-authority:{project_id}") {
        return super::project_scope_authority::load_live_project_scope_authority(
            conn,
            project_id,
            source_object_identity,
        )
        .map(|authority| Some(authority.source.revision_token));
    }
    Ok(None)
}

fn evaluate_typed_edge(
    conn: &Connection,
    project_id: &str,
    edge: &DependencyEdge,
    scope: Option<&LiveScope<'_>>,
) -> anyhow::Result<super::evaluator::EdgeObservation> {
    Ok(evaluate_typed_edge_with_token(conn, project_id, edge, scope)?.0)
}

/// The edge's observation and the current token it was decided from: one
/// resolution, so the two cannot disagree.
fn evaluate_typed_edge_with_token(
    conn: &Connection,
    project_id: &str,
    edge: &DependencyEdge,
    scope: Option<&LiveScope<'_>>,
) -> anyhow::Result<(super::evaluator::EdgeObservation, Option<String>)> {
    let read_set: Vec<String> =
        parse_json_with_active_work(conn, &edge.read_set_json).map_err(|error| {
            if is_validation_terminated(&error) {
                error
            } else {
                anyhow::anyhow!("NIR1_ENTITY_RELATION_V1_READ_SET_INVALID")
            }
        })?;
    anyhow::ensure!(
        read_set.len() == 1,
        "NIR1_ENTITY_RELATION_V1_READ_SET_INVALID"
    );
    let current_revision_token =
        resolve_typed_source_token(conn, project_id, &edge.source_object_identity, scope)?;
    let observation = evaluate_edge(&EdgeComparisonInput {
        stored_revision_token: read_set.into_iter().next(),
        current_revision_token: current_revision_token.clone(),
        current_source_exists: current_revision_token.is_some(),
        comparison_available: current_revision_token.is_some(),
        ..EdgeComparisonInput::default()
    });
    Ok((observation, current_revision_token))
}

pub(crate) fn is_typed_revision_edge(
    conn: &Connection,
    project_id: &str,
    edge: &DependencyEdge,
) -> anyhow::Result<bool> {
    if edge.consumer_kind != "proposal-revision" {
        return Ok(false);
    }
    Ok(conn.query_row(
        "SELECT EXISTS(
             SELECT 1
               FROM narrative_proposal_revisions revision
               JOIN narrative_proposals proposal
                 ON proposal.id = revision.proposal_id
               JOIN narrative_proposal_sets proposal_set
                 ON proposal_set.id = proposal.proposal_set_id
              WHERE revision.id = ?1
                AND proposal_set.project_id = ?2
                AND proposal_set.set_kind = ?3
         )",
        params![edge.consumer_key, project_id, NIR1_ENTITY_RELATION_SET_KIND],
        |row| row.get(0),
    )?)
}

/// The incremental evaluation of one typed edge and the token it was decided
/// from. A projection edge reads the Scope authority once for both.
pub(crate) fn evaluate_typed_edge_for_incremental(
    conn: &Connection,
    project_id: &str,
    edge: &DependencyEdge,
) -> anyhow::Result<(super::evaluator::EdgeObservation, Option<String>)> {
    evaluate_typed_edge_with_token(conn, project_id, edge, None)
}

pub(crate) fn typed_source_token_for_incremental(
    conn: &Connection,
    project_id: &str,
    source_object_identity: &str,
) -> anyhow::Result<Option<String>> {
    resolve_typed_source_token(conn, project_id, source_object_identity, None)
}

/// The project Scope read one transaction shares across the typed Sources it
/// resolves. It is loaded by the first projection Source and kept for the
/// rest, so K anchors cost one authority read, not K. Only a caller that
/// resolves inside one write or read transaction may hold it: the read is
/// that transaction's snapshot and must not outlive it.
#[derive(Default)]
pub(crate) struct SharedTypedScope(Option<LiveScope<'static>>);

impl SharedTypedScope {
    pub(crate) fn new() -> Self {
        Self::default()
    }
}

/// [`typed_source_token_for_incremental`] for a caller that resolves several
/// Sources in one transaction. The results are the same; a projection Source
/// resolves from `shared`, so a malformed key costs no read and a Scene that
/// is missing or no longer live is `None`, as without it.
pub(crate) fn typed_source_token_with_shared_scope(
    conn: &Connection,
    project_id: &str,
    source_object_identity: &str,
    shared: &mut SharedTypedScope,
) -> anyhow::Result<Option<String>> {
    if !source_object_identity.starts_with(projection::SOURCE_PREFIX) {
        return resolve_typed_source_token(conn, project_id, source_object_identity, None);
    }
    projection::scene_id_from_source_key(source_object_identity)?;
    if shared.0.is_none() {
        match projection::load_scope_read(conn, project_id) {
            Ok(read) => shared.0 = Some(LiveScope::from_read(read)),
            // A project that is not found has no projection, as `resolve`.
            Err(error) => return projection::token_or_absent(Err(error)),
        }
    }
    resolve_typed_source_token(conn, project_id, source_object_identity, shared.0.as_ref())
}

/// The project's latest Semantic Epoch. A Graph query reads it once for all
/// its Revisions ([`Nir1ProjectReads`]); every other caller reads it here.
fn read_current_epoch(conn: &Connection, project_id: &str) -> anyhow::Result<Option<CurrentEpoch>> {
    #[cfg(test)]
    super::nir1_capacity::project_read_probe::record(
        super::nir1_capacity::project_read_probe::Read::CurrentEpoch,
    );
    get_current_epoch(conn, project_id)
}

/// Where a typed read gets the project-level reads (the live Scope authority,
/// the latest Semantic Epoch, the C2-ZC marker): every one of them is about the
/// project, not the Revision, so inside one read snapshot they cannot change.
#[derive(Clone, Copy)]
enum ProjectReadSource<'a> {
    /// Read them here, at each use, as every caller but the two below does.
    Unshared,
    /// The ones a Graph query read once for all its Revisions.
    Query(&'a Nir1ProjectReads),
    /// The ones a Graph registration reads at the first use and keeps for the
    /// rest of its Revisions (DR-GRW-4).
    Registration(&'a RegistrationProjectReads<'a>),
}

impl<'a> From<Option<&'a Nir1ProjectReads>> for ProjectReadSource<'a> {
    fn from(shared: Option<&'a Nir1ProjectReads>) -> Self {
        shared.map_or(Self::Unshared, Self::Query)
    }
}

/// The marker read of the C2-ZC cutover, behind a name the read probe counts (the
/// registration's reads and the unshared ones; a query's are not counted).
fn read_generic_freshness_canonical(conn: &Connection) -> anyhow::Result<bool> {
    #[cfg(test)]
    super::nir1_capacity::project_read_probe::record(
        super::nir1_capacity::project_read_probe::Read::C2zcMarker,
    );
    is_generic_freshness_canonical(conn)
}

/// The live Scope authority and the validated Scene bindings of the project,
/// read in the caller's snapshot.
fn read_live_project_scope(
    conn: &Connection,
    project_id: &str,
) -> anyhow::Result<super::project_scope_authority::LiveProjectScopeRead> {
    load_live_project_scope_authority_with_scene_bindings(
        conn,
        project_id,
        &format!("project:scope-authority:{project_id}"),
    )
}

fn typed_run_matches_current_epoch(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    shared: ProjectReadSource<'_>,
) -> anyhow::Result<bool> {
    let read_epoch;
    let epoch = match shared {
        ProjectReadSource::Query(shared) => shared.epoch(),
        ProjectReadSource::Registration(reads) => reads.epoch(conn)?.as_ref(),
        ProjectReadSource::Unshared => {
            read_epoch = read_current_epoch(conn, project_id)?;
            read_epoch.as_ref()
        }
    };
    let Some(epoch) = epoch else {
        return Ok(false);
    };
    let run_epoch: Option<String> = conn
        .query_row(
            "SELECT semantic_epoch_id FROM narrative_extraction_runs
              WHERE id = ?1 AND project_id = ?2",
            params![run_id, project_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(run_epoch.as_deref() == Some(epoch.id.as_str()))
}

/// Read the existing canonical V1/D1 Freshness authority for the typed
/// consumer. The generic reader is intentionally not called because its
/// membership and Source resolvers must remain family-scoped deny paths. Reuse
/// the caller's validated Scope read for the same SQLite read snapshot.
fn read_typed_canonical_freshness(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    revision_id: &str,
    material: &MaterialBasis,
    scope: &LiveScope<'_>,
    shared: ProjectReadSource<'_>,
) -> anyhow::Result<Option<Nir1EntityRelationFreshness>> {
    let canonical = match shared {
        ProjectReadSource::Registration(reads) => reads.generic_freshness_canonical(conn)?,
        // A query reads the marker for every Revision, as it always has. Its read
        // probe does not count it (it is not one of the reads a query shares).
        ProjectReadSource::Query(_) => is_generic_freshness_canonical(conn)?,
        ProjectReadSource::Unshared => read_generic_freshness_canonical(conn)?,
    };
    if !canonical {
        return Ok(None);
    }
    let read_epoch;
    let epoch = match shared {
        ProjectReadSource::Query(shared) => shared.epoch(),
        ProjectReadSource::Registration(reads) => reads.epoch(conn)?.as_ref(),
        ProjectReadSource::Unshared => {
            read_epoch = read_current_epoch(conn, project_id)?;
            read_epoch.as_ref()
        }
    };
    let Some(epoch) = epoch else {
        return Ok(None);
    };
    // A restore/migration creates a new Epoch and invalidates every old Run.
    // This check is deliberately tied to the existing Run/Epoch authority,
    // so rebuilding the old rows cannot make this Revision eligible again.
    if !typed_run_matches_current_epoch(conn, project_id, run_id, shared)? {
        return Ok(None);
    }

    let row: Option<TypedCanonicalFreshnessRow> = conn
        .query_row(
            "SELECT evidence_freshness, build_action, semantic_epoch_id,
                    last_evaluated_run_id, dependency_set_digest, updated_at
               FROM narrative_consumer_freshness
              WHERE project_id = ?1
                AND consumer_kind = 'proposal-revision'
                AND consumer_key = ?2",
            params![project_id, revision_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()?;
    let Some((freshness, action, evaluated_epoch, publisher, digest, updated_at)) = row else {
        return Ok(None);
    };
    if evaluated_epoch != epoch.id
        || !canonical_instant(&updated_at)
        || EvidenceFreshness::try_from(freshness.as_str()).ok() != Some(EvidenceFreshness::Fresh)
        || BuildAction::try_from(action.as_str()).ok() != Some(BuildAction::None)
    {
        return Ok(None);
    }

    let edges = find_edges_by_consumer(conn, project_id, "proposal-revision", revision_id)?;
    if edges.is_empty() || edges.len() != material.source_basis.len() {
        return Ok(None);
    }
    let expected_digest =
        consumer_dependency_set_digest(conn, project_id, "proposal-revision", revision_id)?;
    if digest.as_deref() != Some(expected_digest.as_str()) {
        return Ok(None);
    }

    let ActiveDependencyDeclarationSetRead::Active(declaration) =
        read_active_dependency_declaration_set_in_tx(
            conn,
            project_id,
            "proposal-revision",
            revision_id,
        )?
    else {
        return Ok(None);
    };
    let mut edge_state_statement = conn.prepare(
        "SELECT s.evidence_freshness, s.reason_code, s.build_action,
                s.evaluated_at_epoch_id, s.evaluated_at
           FROM narrative_dependency_edges e
           LEFT JOIN narrative_dependency_edge_states s ON s.edge_id = e.id
          WHERE e.project_id = ?1
            AND e.consumer_kind = 'proposal-revision'
            AND e.consumer_key = ?2
          ORDER BY e.id",
    )?;
    let states = edge_state_statement
        .query_map(params![project_id, revision_id], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if states.len() != edges.len()
        || states
            .iter()
            .any(|(freshness, reason, action, state_epoch, evaluated_at)| {
                freshness.as_deref() != Some("fresh")
                    || reason.is_some()
                    || action.as_deref() != Some("none")
                    || state_epoch.as_deref() != Some(epoch.id.as_str())
                    || evaluated_at
                        .as_deref()
                        .is_none_or(|value| !canonical_instant(value))
            })
    {
        return Ok(None);
    }

    let aggregate = worst_edge_state_for_consumer(
        conn,
        project_id,
        "proposal-revision",
        revision_id,
        &epoch.id,
    )?;
    if aggregate.as_ref().is_none_or(|observation| {
        observation.freshness != EvidenceFreshness::Fresh
            || observation.build_action != BuildAction::None
            || observation.reason_code.is_some()
    }) {
        return Ok(None);
    }
    if let Some(publisher) = publisher.as_deref() {
        if let Err(error) = validate_current_evaluation_run_reference(
            conn,
            project_id,
            &epoch.id,
            revision_id,
            publisher,
        ) {
            if is_validation_terminated(&error) {
                return Err(error);
            }
            return Ok(None);
        }
    }
    let feed = match pending::read(conn, project_id, &edges)? {
        Ok(feed) => feed,
        Err(_) => return Ok(None),
    };
    for edge in &edges {
        check_active_work(conn)?;
        if edge.owning_run_id.as_deref() != Some(run_id) {
            return Ok(None);
        }
        let observation = evaluate_typed_edge(conn, project_id, edge, Some(scope))?;
        if observation.freshness != EvidenceFreshness::Fresh
            || observation.build_action != BuildAction::None
            || observation.reason_code.is_some()
        {
            return Ok(None);
        }
    }
    Ok(Some(Nir1EntityRelationFreshness {
        semantic_epoch_id: epoch.id.clone(),
        dependency_set_digest: expected_digest,
        declaration_set_id: declaration.declaration_set_id,
        declaration_set_digest: declaration.dependency_set_digest,
        last_evaluated_run_id: publisher,
        edge_count: edges.len(),
        feed_acknowledged_through_sequence: feed.acknowledged,
        feed_head_sequence: feed.head,
    }))
}

pub fn create_nir1_entity_relation_revision(
    db: &Database,
    request: Nir1EntityRelationRevisionRequest,
) -> anyhow::Result<Value> {
    db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            require_narrative_extraction_allowed(conn)?;
            create_in_tx(conn, request)
        })
    })
}

/// RB-1 (proposal/7): the writer refuses a typed Revision whose stored
/// `payload_json` or `reconciliation_envelope_json` is over the same
/// 6,291,456 B that B's component guard applies to what is stored. The counted
/// input check in `validate_entity_relation_bundle` stays as it is; this one
/// measures the stored form, which the counted bytes do not bound (the envelope
/// repeats Evidence identifiers and quotes). Nothing has been written when it
/// refuses.
fn ensure_stored_component_within_limit(
    code: &str,
    column: &str,
    stored_bytes: usize,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        stored_bytes <= narrative_nir1::MAX_GRAPH_INPUT_BYTES,
        "{code}: stored {column} is {stored_bytes} B, over {} B",
        narrative_nir1::MAX_GRAPH_INPUT_BYTES
    );
    Ok(())
}

fn create_in_tx(
    conn: &mut Connection,
    request: Nir1EntityRelationRevisionRequest,
) -> anyhow::Result<Value> {
    create_in_tx_with(
        conn,
        request,
        build_typed_material_basis,
        &typed_component_contract_digest(TYPED_MATERIAL_CONTRACT_VERSION)?,
    )
}

/// `build_material` and `component_contract_digest` are the writer's material
/// contract. Production passes the current contract; the test-only version 1
/// builder passes the superseded one to seal a Revision this reader refuses.
fn create_in_tx_with(
    conn: &mut Connection,
    request: Nir1EntityRelationRevisionRequest,
    build_material: impl FnOnce(
        &Connection,
        &str,
        &EntityRelationBundle,
        &LiveScope<'_>,
        &str,
    ) -> anyhow::Result<MaterialBasis>,
    component_contract_digest: &str,
) -> anyhow::Result<Value> {
    if request.project_id.trim().is_empty()
        || request.run_id.trim().is_empty()
        || request.proposal_key.trim().is_empty()
        || request.proposal_key.len() > 256
    {
        anyhow::bail!("NIR1_ENTITY_RELATION_INVALID_REQUEST");
    }
    anyhow::ensure!(
        request.bundle.project_id == request.project_id,
        "NIR1_ENTITY_PROJECT_MISMATCH: bundle project differs from trusted project"
    );
    ensure_run_project(conn, &request.run_id, &request.project_id)?;
    let surface_path_id: String = conn.query_row(
        "SELECT surface_path_id
           FROM narrative_extraction_runs
          WHERE id = ?1 AND project_id = ?2",
        params![request.run_id, request.project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(
        surface_path_id == NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
        "NIR1_ENTITY_RELATION_REVIEW_SURFACE_REQUIRED: typed revisions require the dedicated review surface"
    );
    anyhow::ensure!(
        !current_chronicle_run_spec_for_run(conn, &request.project_id, &request.run_id)?,
        "NIR1_ENTITY_RELATION_CHRONICLE_FINISH_REQUIRED: current Chronicle Runs must persist typed output through their terminal Task"
    );

    let revision_id = Uuid::new_v4().to_string();
    let mut bundle = request.bundle;
    // The renderer/request supplies material, never the identity of the
    // immutable Revision. This assignment is the actual identity binding.
    bundle.revision_id = revision_id.clone();
    validate_entity_relation_bundle(&bundle)
        .map_err(|error| anyhow::anyhow!("NIR1_ENTITY_RELATION_INPUT_INVALID: {error}"))?;
    let scope = validate_live_sources(conn, &request.project_id, &bundle, None)?;

    let payload = StoredNir1EntityRelationPayload {
        schema_version: 1,
        kind: NIR1_ENTITY_RELATION_PROPOSAL_KIND.into(),
        producer: ENTITY_RELATION_PRODUCER.into(),
        project_id: request.project_id.clone(),
        revision_id: revision_id.clone(),
        bundle: bundle.clone(),
    };
    let payload_value = serde_json::to_value(&payload)?;
    let payload_json = serde_json::to_string(&payload_value)?;
    // RB-1: the stored form is what B and the readers later measure, so it is
    // checked here, before anything is written.
    ensure_stored_component_within_limit(
        "NIR1_ENTITY_RELATION_STORED_PAYLOAD_LIMIT",
        "payload_json",
        payload_json.len(),
    )?;
    let payload_digest = canonical_json_digest(&payload_value)?;
    let bundle_digest = canonical_json_digest(&serde_json::to_value(&bundle)?)?;
    let proposal_set_id = Uuid::new_v4().to_string();
    let proposal_id = Uuid::new_v4().to_string();
    let created_at = Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    let material = build_material(conn, &request.project_id, &bundle, &scope, &created_at)?;
    let envelope = build_typed_envelope(
        &request.run_id,
        &revision_id,
        &payload_value,
        &bundle_digest,
        &material,
        component_contract_digest,
    )?;
    let envelope_json = canonical_json_string(&envelope)?;
    ensure_stored_component_within_limit(
        "NIR1_ENTITY_RELATION_STORED_ENVELOPE_LIMIT",
        "reconciliation_envelope_json",
        envelope_json.len(),
    )?;
    let envelope_digest = canonical_json_digest(&envelope)?;
    let summary_json = serde_json::to_string(&json!({
        "kind": "nir1.entity-relation.revision-summary@1",
        "producer": ENTITY_RELATION_PRODUCER,
        "bundleDigest": bundle_digest,
        "entityCount": bundle.entities.len(),
        "relationCount": bundle.relations.len(),
    }))?;

    conn.execute(
        "INSERT INTO narrative_proposal_sets
            (id, run_id, project_id, set_kind, status, summary_json,
             created_at, updated_at, version)
         VALUES (?1, ?2, ?3, ?4, 'draft', ?5, ?6, ?6, 0)",
        params![
            proposal_set_id,
            request.run_id,
            request.project_id,
            NIR1_ENTITY_RELATION_SET_KIND,
            summary_json,
            created_at,
        ],
    )?;
    conn.execute(
        "INSERT INTO narrative_proposals
            (id, proposal_set_id, proposal_key, kind, status, payload_json,
             current_revision_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'unreviewed', ?5, ?6, ?7, ?7)",
        params![
            proposal_id,
            proposal_set_id,
            request.proposal_key,
            NIR1_ENTITY_RELATION_PROPOSAL_KIND,
            payload_json,
            revision_id,
            created_at,
        ],
    )?;
    conn.execute(
        "INSERT INTO narrative_proposal_revisions
            (id, proposal_id, revision_number, payload_json, origin_kind,
             reconciliation_envelope_json, reconciliation_envelope_digest,
             created_at, created_by)
         VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            revision_id,
            proposal_id,
            serde_json::to_string(&payload_value)?,
            NIR1_ENTITY_RELATION_REVISION_ORIGIN,
            envelope_json,
            envelope_digest,
            created_at,
            "nir1-native-adapter",
        ],
    )?;

    let source_rows = source_basis_rows(&material);
    insert_source_basis_rows(conn, &revision_id, &source_rows)?;
    record_typed_dependency_edges_in_tx(
        conn,
        &request.project_id,
        &request.run_id,
        &revision_id,
        &source_rows,
        &created_at,
    )?;
    materialize_typed_authorities_in_tx(
        conn,
        &request.project_id,
        &request.run_id,
        &revision_id,
        &material,
        &scope,
        &created_at,
    )?;

    super::nir1_chronicle_index::invalidate::suspend_project_in_tx(conn, &request.project_id)?;
    Ok(json!({
        "proposalSetId": proposal_set_id,
        "proposalId": proposal_id,
        "revisionId": revision_id,
        "originKind": NIR1_ENTITY_RELATION_REVISION_ORIGIN,
        "producer": ENTITY_RELATION_PRODUCER,
        "indexKey": ENTITY_RELATION_INDEX_KEY,
        "eligibilitySource": ENTITY_RELATION_SOURCE_KIND,
        "payloadDigest": payload_digest,
        "status": "unreviewed",
    }))
}

/// Prepare a dedicated typed review Run and its unreviewed Revision in one
/// Native transaction.  If live source resolution or any authority write
/// fails, both rows roll back together so cold discovery cannot surface an
/// orphan resumable Run.
pub fn prepare_nir1_entity_relation_revision(
    db: &Database,
    request: Nir1EntityRelationRevisionPrepareRequest,
) -> anyhow::Result<Value> {
    db.with_conn_mut(|conn| {
        with_immediate_transaction(conn, |conn| {
            require_narrative_extraction_allowed(conn)?;
            let bundle = build_live_typed_bundle(conn, &request)?;
            let run_id = create_typed_run_in_tx(
                conn,
                &request.project_id,
                &request.scene_id,
                &request.entity_ids,
                &request.relation_ids,
            )?;
            let proposal_key = request
                .proposal_key
                .clone()
                .unwrap_or_else(|| format!("nir1:review:{run_id}"));
            let created = create_in_tx(
                conn,
                Nir1EntityRelationRevisionRequest {
                    run_id: run_id.clone(),
                    project_id: request.project_id.clone(),
                    proposal_key,
                    bundle,
                },
            )?;
            let revision_id = created
                .get("revisionId")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_REVISION_MISSING"))?;
            let result = match read_typed_revision_core(
                conn,
                &request.project_id,
                revision_id,
                true,
                DecisionRead::Complete,
            )? {
                Nir1EntityRelationRevisionCurrentRead::Draft(revision) => *revision,
                Nir1EntityRelationRevisionCurrentRead::Available(_) => {
                    anyhow::bail!("NIR1_ENTITY_RELATION_PREPARE_UNEXPECTED_APPROVAL")
                }
                Nir1EntityRelationRevisionCurrentRead::Unavailable { reason } => {
                    anyhow::bail!("NIR1_ENTITY_RELATION_PREPARE_READER_REJECTED: {reason}")
                }
            };
            Ok(json!({
                "runId": run_id,
                "status": "draft",
                "result": result,
            }))
        })
    })
}

/// Re-open one approved typed Revision from a caller-owned read snapshot.
/// Approval is intentionally checked here, not inferred from Proposal status
/// alone: the exact current Decision must be the Native human-review actor.
pub fn read_nir1_entity_relation_revision(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
) -> anyhow::Result<Nir1EntityRelationRevisionRead> {
    match read_typed_revision_core(conn, project_id, revision_id, false, DecisionRead::Complete)? {
        Nir1EntityRelationRevisionCurrentRead::Available(revision) => {
            Ok(Nir1EntityRelationRevisionRead::Available(revision))
        }
        Nir1EntityRelationRevisionCurrentRead::Draft(_) => {
            Ok(Nir1EntityRelationRevisionRead::Unavailable {
                reason: "revision-not-human-approved".into(),
            })
        }
        Nir1EntityRelationRevisionCurrentRead::Unavailable { reason } => {
            Ok(Nir1EntityRelationRevisionRead::Unavailable { reason })
        }
    }
}

/// Return the input Codex IDs which belong to at least one current, human-
/// approved typed Revision whose persisted Codex dependency token is live.
pub fn read_nir1_entity_relation_approved_codex_filter(
    conn: &Connection,
    project_id: &str,
    codex_entry_ids: &[String],
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !conn.is_autocommit(),
        "NIR1_ENTITY_RELATION_REQUIRES_READ_TRANSACTION"
    );
    anyhow::ensure!(
        !project_id.is_empty() && project_id.trim() == project_id,
        "NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_INVALID_PROJECT_ID"
    );
    anyhow::ensure!(
        !codex_entry_ids.is_empty()
            && codex_entry_ids.len() <= NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_IDS,
        "NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_INVALID_ID_COUNT"
    );
    let mut seen = HashSet::with_capacity(codex_entry_ids.len());
    for id in codex_entry_ids {
        anyhow::ensure!(
            !id.is_empty()
                && id.trim() == id
                && id.encode_utf16().count()
                    <= NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_ID_UTF16_UNITS,
            "NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_INVALID_ID"
        );
        anyhow::ensure!(
            seen.insert(id.as_str()),
            "NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_DUPLICATE_ID"
        );
    }

    let mut approved_codex_entry_ids = Vec::new();
    let mut revision_entities = HashMap::<String, Option<HashSet<String>>>::new();
    for id in codex_entry_ids {
        let source_identity = format!("codex:{id}");
        let Some(current_token) =
            resolve_typed_source_token(conn, project_id, &source_identity, None)?
        else {
            continue;
        };
        let candidates = {
            let mut statement = conn.prepare(
                "SELECT consumer_key, read_set_json
                   FROM narrative_dependency_edges
                  WHERE project_id = ?1
                    AND source_object_identity = ?2
                    AND consumer_kind = 'proposal-revision'
                  ORDER BY created_at DESC, id
                  LIMIT ?3",
            )?;
            let candidates = statement
                .query_map(
                    params![
                        project_id,
                        source_identity,
                        NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_EDGE_CANDIDATES_PER_ID as i64
                    ],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            candidates
        };
        for (revision_id, read_set_json) in candidates {
            let Ok(read_set) = serde_json::from_str::<Vec<String>>(&read_set_json) else {
                continue;
            };
            if read_set.len() != 1 || read_set[0] != current_token {
                continue;
            }
            if !revision_entities.contains_key(&revision_id) {
                let entities = match read_typed_revision_core(
                    conn,
                    project_id,
                    &revision_id,
                    false,
                    DecisionRead::Approval,
                )? {
                    Nir1EntityRelationRevisionCurrentRead::Available(revision) => Some(
                        revision
                            .bundle
                            .entities
                            .into_iter()
                            .map(|entity| entity.entity_id)
                            .collect(),
                    ),
                    _ => None,
                };
                revision_entities.insert(revision_id.clone(), entities);
            }
            if revision_entities[&revision_id]
                .as_ref()
                .is_some_and(|entities| entities.contains(id))
            {
                approved_codex_entry_ids.push(id.clone());
                break;
            }
        }
    }
    Ok(json!({
        "status": "available",
        "approvedCodexEntryIds": approved_codex_entry_ids,
    }))
}

/// Read the current typed Revision for a dedicated Entity/Relation review
/// Run.  This is the only cold-reopen lookup for the typed surface; generic
/// review bundles never participate in this projection.
pub fn read_nir1_entity_relation_revision_current(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
) -> anyhow::Result<Nir1EntityRelationRevisionCurrentRead> {
    if conn.is_autocommit() {
        anyhow::bail!("NIR1_ENTITY_RELATION_REQUIRES_READ_TRANSACTION");
    }
    if project_id.trim().is_empty() || run_id.trim().is_empty() {
        anyhow::bail!("NIR1_ENTITY_RELATION_INVALID_READ_REQUEST");
    }
    let revision_id: Option<String> = conn
        .query_row(
            "SELECT proposal.current_revision_id
               FROM narrative_proposal_sets proposal_set
               JOIN narrative_extraction_runs extraction_run
                 ON extraction_run.id = proposal_set.run_id
                AND extraction_run.project_id = proposal_set.project_id
               JOIN narrative_proposals proposal
                 ON proposal.proposal_set_id = proposal_set.id
              WHERE proposal_set.run_id = ?1
                AND proposal_set.project_id = ?2
                AND proposal_set.set_kind = ?3
                AND extraction_run.surface_path_id = ?4
              ORDER BY proposal_set.created_at DESC, proposal_set.id DESC
              LIMIT 1",
            params![
                run_id,
                project_id,
                NIR1_ENTITY_RELATION_SET_KIND,
                NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
            ],
            |row| row.get(0),
        )
        .optional()?;
    let Some(revision_id) = revision_id else {
        return Ok(Nir1EntityRelationRevisionCurrentRead::Unavailable {
            reason: "revision-not-found".into(),
        });
    };
    read_typed_revision_core(conn, project_id, &revision_id, true, DecisionRead::Complete)
}

/// Read one exact Revision selected by a target-aware restore lookup. The
/// current-by-Run reader above intentionally keeps its historical newest-set
/// behavior for generic callers; restore must instead send this immutable
/// Revision identity through the existing current/decision/source/Freshness
/// validation core.
pub fn read_nir1_entity_relation_revision_current_for_revision(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
) -> anyhow::Result<Nir1EntityRelationRevisionCurrentRead> {
    read_typed_revision_core(conn, project_id, revision_id, true, DecisionRead::Complete)
}

/// Crate-private projection for the Native Graph Index producer. The exact
/// A2 reader above remains the qualification authority; this accessor only
/// attaches the unique latest Decision id that the Graph roster records.
///
/// `reads` is `Some` only for the Graph registration: it holds the project-level
/// reads its Revisions share (DR-GRW-4). Every other caller passes `None` and
/// reads them itself, at each use.
pub(crate) fn read_nir1_entity_relation_revision_current_for_graph_index(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
    reads: Option<&RegistrationProjectReads<'_>>,
) -> anyhow::Result<Option<(Nir1EntityRelationRevision, String)>> {
    let source = match reads {
        Some(reads) => {
            anyhow::ensure!(
                reads.is_for(project_id),
                "NIR1_ENTITY_RELATION_REGISTRATION_READS_MISMATCH"
            );
            ProjectReadSource::Registration(reads)
        }
        None => ProjectReadSource::Unshared,
    };
    // Registration reads every approved Revision of the project, so the
    // Decision is read for who approved it only; its free-form body stays in
    // SQLite.
    let response = read_typed_revision_core_from(
        conn,
        project_id,
        revision_id,
        true,
        source,
        DecisionRead::Approval,
    )?;
    let Nir1EntityRelationRevisionCurrentRead::Available(revision) = response else {
        return Ok(None);
    };
    let decision_id: Option<String> = conn
        .query_row(
            "SELECT id
               FROM narrative_proposal_decisions
              WHERE proposal_id = ?1 AND revision_id = ?2
              ORDER BY created_at DESC, id DESC
              LIMIT 1",
            params![revision.proposal_id, revision.revision_id],
            |row| row.get(0),
        )
        .optional()?;
    let decision_id =
        decision_id.ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_DECISION_MISSING"))?;
    Ok(Some((*revision, decision_id)))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Nir1EntityRelationRevisionRestoreMatch {
    pub run_id: String,
    pub revision_id: String,
}

/// Find the current typed review Run for one launcher target inside Native.
///
/// The generic resumable-run list is intentionally not target-aware: applying
/// its page limit before a renderer-side filter can hide an older launcher
/// revision. This query filters the sealed current typed payload first, then
/// applies the same canonical resumability predicate and ordering. A matching
/// stale Run is still returned so the current reader can report its exact
/// unavailable reason instead of falling back to an unrelated Run.
pub fn find_nir1_entity_relation_revision_run(
    conn: &Connection,
    project_id: &str,
    entity_id: &str,
    relation_id: Option<&str>,
) -> anyhow::Result<Option<Nir1EntityRelationRevisionRestoreMatch>> {
    if conn.is_autocommit() {
        anyhow::bail!("NIR1_ENTITY_RELATION_REQUIRES_READ_TRANSACTION");
    }
    for (field, value) in [("projectId", project_id), ("entityId", entity_id)] {
        anyhow::ensure!(
            !value.trim().is_empty() && value.trim() == value,
            "NIR1_ENTITY_RELATION_RESTORE_INVALID: {field} must be non-empty and unpadded"
        );
    }
    if let Some(relation_id) = relation_id {
        anyhow::ensure!(
            !relation_id.trim().is_empty() && relation_id.trim() == relation_id,
            "NIR1_ENTITY_RELATION_RESTORE_INVALID: relationId must be non-empty and unpadded"
        );
    }

    let sql = format!(
        r#"
        SELECT r.id, revision.id
          FROM narrative_extraction_runs r
          JOIN narrative_proposal_sets ps
            ON ps.run_id = r.id
           AND ps.project_id = r.project_id
          JOIN narrative_proposals p
            ON p.proposal_set_id = ps.id
          JOIN narrative_proposal_revisions revision
            ON revision.id = p.current_revision_id
           AND revision.proposal_id = p.id
         WHERE r.project_id = ?1
           AND r.surface_path_id = ?2
           AND ps.set_kind = ?3
           AND p.kind = ?4
           AND revision.origin_kind = ?5
           AND json_valid(revision.payload_json)
           AND json_extract(
                 CASE WHEN json_valid(revision.payload_json)
                      THEN revision.payload_json ELSE '{{}}' END,
                 '$.schemaVersion'
               ) = 1
           AND json_extract(
                 CASE WHEN json_valid(revision.payload_json)
                      THEN revision.payload_json ELSE '{{}}' END,
                 '$.kind'
               ) = ?4
           AND json_extract(
                 CASE WHEN json_valid(revision.payload_json)
                      THEN revision.payload_json ELSE '{{}}' END,
                 '$.producer'
               ) = ?6
           AND json_extract(
                 CASE WHEN json_valid(revision.payload_json)
                      THEN revision.payload_json ELSE '{{}}' END,
                 '$.projectId'
               ) = ?1
           AND json_extract(
                 CASE WHEN json_valid(revision.payload_json)
                      THEN revision.payload_json ELSE '{{}}' END,
                 '$.revisionId'
               ) = revision.id
           AND EXISTS (
                 SELECT 1
                   FROM json_each(
                     CASE
                       WHEN json_type(
                              CASE WHEN json_valid(revision.payload_json)
                                   THEN revision.payload_json ELSE '{{}}' END,
                              '$.bundle.entities'
                            ) = 'array'
                       THEN json_extract(
                              CASE WHEN json_valid(revision.payload_json)
                                   THEN revision.payload_json ELSE '{{}}' END,
                              '$.bundle.entities'
                            )
                       ELSE '[]'
                     END
                   ) AS entity
                  WHERE json_extract(
                          CASE WHEN json_valid(entity.value)
                               THEN entity.value ELSE '{{}}' END,
                          '$.entityId'
                        ) = ?7
               )
           AND (
                 ?8 IS NULL
                 OR EXISTS (
                      SELECT 1
                        FROM json_each(
                          CASE
                            WHEN json_type(
                                   CASE WHEN json_valid(revision.payload_json)
                                        THEN revision.payload_json ELSE '{{}}' END,
                                   '$.bundle.relations'
                                 ) = 'array'
                            THEN json_extract(
                                   CASE WHEN json_valid(revision.payload_json)
                                        THEN revision.payload_json ELSE '{{}}' END,
                                   '$.bundle.relations'
                                 )
                            ELSE '[]'
                          END
                        ) AS relation
                       WHERE json_extract(
                               CASE WHEN json_valid(relation.value)
                                    THEN relation.value ELSE '{{}}' END,
                               '$.edgeId'
                             ) = ?8
                         AND (
                           json_extract(
                             CASE WHEN json_valid(relation.value)
                                  THEN relation.value ELSE '{{}}' END,
                             '$.fromEntityId'
                           ) = ?7
                           OR json_extract(
                             CASE WHEN json_valid(relation.value)
                                  THEN relation.value ELSE '{{}}' END,
                             '$.toEntityId'
                           ) = ?7
                         )
                    )
               )
           AND {REVIEW_RESUMABLE_RUN_PREDICATE_SQL}
         ORDER BY julianday(COALESCE(r.completed_at, r.started_at, r.created_at)) DESC,
                  COALESCE(r.completed_at, r.started_at, r.created_at) DESC,
                  r.id DESC,
                  ps.created_at DESC,
                  ps.id DESC
         LIMIT 1
        "#,
    );
    conn.query_row(
        &sql,
        params![
            project_id,
            NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
            NIR1_ENTITY_RELATION_SET_KIND,
            NIR1_ENTITY_RELATION_PROPOSAL_KIND,
            NIR1_ENTITY_RELATION_REVISION_ORIGIN,
            ENTITY_RELATION_PRODUCER,
            entity_id,
            relation_id,
        ],
        |row| {
            Ok(Nir1EntityRelationRevisionRestoreMatch {
                run_id: row.get(0)?,
                revision_id: row.get(1)?,
            })
        },
    )
    .optional()
    .map_err(Into::into)
}

enum TypedRevisionCoreRead<T> {
    Draft {
        revision: Box<Nir1EntityRelationRevision>,
    },
    Available(T),
    Unavailable {
        reason: String,
    },
}

impl TypedRevisionCoreRead<Box<Nir1EntityRelationRevision>> {
    fn into_current_read(self) -> Nir1EntityRelationRevisionCurrentRead {
        match self {
            Self::Draft { revision } => Nir1EntityRelationRevisionCurrentRead::Draft(revision),
            Self::Available(revision) => Nir1EntityRelationRevisionCurrentRead::Available(revision),
            Self::Unavailable { reason } => {
                Nir1EntityRelationRevisionCurrentRead::Unavailable { reason }
            }
        }
    }
}

fn read_typed_revision_core(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
    allow_draft: bool,
    decision_read: DecisionRead,
) -> anyhow::Result<Nir1EntityRelationRevisionCurrentRead> {
    read_typed_revision_core_from(
        conn,
        project_id,
        revision_id,
        allow_draft,
        ProjectReadSource::Unshared,
        decision_read,
    )
}

fn read_typed_revision_core_from(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
    allow_draft: bool,
    source: ProjectReadSource<'_>,
    decision_read: DecisionRead,
) -> anyhow::Result<Nir1EntityRelationRevisionCurrentRead> {
    Ok(read_typed_revision_core_with_scope_authority(
        conn,
        project_id,
        (revision_id, None),
        allow_draft,
        source,
        decision_read,
        |revision, _scope| Ok(revision),
    )?
    .into_current_read())
}

/// A TEXT column as the bytes SQLite holds for it, with the errors that
/// `Row::get::<String>` reports for a column of another type or invalid UTF-8.
fn borrowed_text<'row>(row: &'row rusqlite::Row<'_>, index: usize) -> rusqlite::Result<&'row str> {
    let value = row.get_ref(index)?;
    value.as_str().map_err(|error| match error {
        FromSqlError::InvalidType => rusqlite::Error::InvalidColumnType(
            index,
            row.as_ref()
                .column_name(index)
                .unwrap_or_default()
                .to_owned(),
            value.data_type(),
        ),
        FromSqlError::OutOfRange(value) => rusqlite::Error::IntegralValueOutOfRange(index, value),
        FromSqlError::Utf8Error(error) => rusqlite::Error::Utf8Error(index, error),
        FromSqlError::Other(error) => {
            rusqlite::Error::FromSqlConversionFailure(index, value.data_type(), error)
        }
        error => {
            rusqlite::Error::FromSqlConversionFailure(index, value.data_type(), Box::new(error))
        }
    })
}

/// One stored JSON document of a Revision.
enum StoredDocument<T> {
    /// The Revision row is gone. It cannot happen inside the caller's snapshot.
    Missing,
    /// The column is NULL.
    Absent,
    Parsed(anyhow::Result<T>),
}

const STORED_PAYLOAD_SQL: &str =
    "SELECT payload_json FROM narrative_proposal_revisions WHERE id = ?1";
const STORED_ENVELOPE_SQL: &str =
    "SELECT reconciliation_envelope_json FROM narrative_proposal_revisions WHERE id = ?1";

/// Parse one stored document straight from the bytes SQLite holds for its
/// column. The text is never copied into a Rust `String`: SQLite's own buffer
/// and the parsed value exist together, and the buffer is released when this
/// returns. The two large documents of a Revision are read this way, each only
/// when the caller needs it.
fn read_stored_revision_document<T: serde::de::DeserializeOwned>(
    conn: &Connection,
    revision_id: &str,
    sql: &str,
) -> rusqlite::Result<StoredDocument<T>> {
    let document = conn
        .query_row(sql, params![revision_id], |row| {
            if matches!(row.get_ref(0)?, ValueRef::Null) {
                return Ok(StoredDocument::Absent);
            }
            let text = borrowed_text(row, 0)?;
            Ok(StoredDocument::Parsed(parse_json_with_active_work(
                conn, text,
            )))
        })
        .optional()?;
    Ok(document.unwrap_or(StoredDocument::Missing))
}

/// Read an approved typed Revision's immutable stored bundle without checking
/// its current live Scope, sources, or Freshness.
pub(crate) fn read_nir1_entity_relation_revision_historical(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
) -> anyhow::Result<Option<Nir1EntityRelationHistoricalRevision>> {
    if conn.is_autocommit() {
        anyhow::bail!("NIR1_ENTITY_RELATION_REQUIRES_READ_TRANSACTION");
    }
    if project_id.trim().is_empty() || revision_id.trim().is_empty() {
        anyhow::bail!("NIR1_ENTITY_RELATION_INVALID_READ_REQUEST");
    }

    let row: Option<(String, String, String, String, Option<String>)> = conn
        .query_row(
            "SELECT proposal_set.run_id, proposal.id, proposal.status, revision.origin_kind,
                    revision.reconciliation_envelope_digest
               FROM narrative_proposal_revisions revision
               JOIN narrative_proposals proposal
                 ON proposal.id = revision.proposal_id
               JOIN narrative_proposal_sets proposal_set
                 ON proposal_set.id = proposal.proposal_set_id
               JOIN narrative_extraction_runs extraction_run
                 ON extraction_run.id = proposal_set.run_id
                AND extraction_run.project_id = proposal_set.project_id
              WHERE revision.id = ?1
                AND proposal_set.project_id = ?2
                AND proposal_set.set_kind = ?3
                AND extraction_run.surface_path_id = ?4",
            params![
                revision_id,
                project_id,
                NIR1_ENTITY_RELATION_SET_KIND,
                NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
            ],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()?;
    let Some((run_id, proposal_id, status, origin, envelope_digest)) = row else {
        return Ok(None);
    };
    if origin != NIR1_ENTITY_RELATION_REVISION_ORIGIN || status != "approved" {
        return Ok(None);
    }

    let latest_decision_at: Option<String> = conn
        .query_row(
            "SELECT MAX(created_at)
               FROM narrative_proposal_decisions
              WHERE proposal_id = ?1 AND revision_id = ?2",
            params![proposal_id, revision_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let Some(created_at) = latest_decision_at else {
        return Ok(None);
    };
    let latest_count: i64 = conn.query_row(
        "SELECT COUNT(*)
           FROM narrative_proposal_decisions
          WHERE proposal_id = ?1 AND revision_id = ?2 AND created_at = ?3",
        params![proposal_id, revision_id, created_at],
        |row| row.get(0),
    )?;
    if latest_count != 1 {
        return Ok(None);
    }
    let decision: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT revision_id, decision, actor_kind, actor_id
               FROM narrative_proposal_decisions
              WHERE proposal_id = ?1 AND revision_id = ?2 AND created_at = ?3",
            params![proposal_id, revision_id, created_at],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    if !decision.is_some_and(|(decision_revision_id, decision, actor_kind, actor_id)| {
        decision_revision_id == revision_id
            && decision == "approved"
            && actor_kind == "human"
            && actor_id == "electron:human-review"
    }) {
        return Ok(None);
    }
    // Restore is the one live authority that invalidates an otherwise immutable revision.
    if !typed_run_matches_current_epoch(conn, project_id, &run_id, ProjectReadSource::Unshared)? {
        return Ok(None);
    }

    let payload: StoredNir1EntityRelationPayload =
        match read_stored_revision_document(conn, revision_id, STORED_PAYLOAD_SQL)? {
            StoredDocument::Parsed(Ok(payload)) => payload,
            StoredDocument::Parsed(Err(error)) if is_validation_terminated(&error) => {
                return Err(error)
            }
            StoredDocument::Parsed(Err(_)) | StoredDocument::Absent | StoredDocument::Missing => {
                return Ok(None)
            }
        };
    if payload.schema_version != 1
        || payload.kind != NIR1_ENTITY_RELATION_PROPOSAL_KIND
        || payload.producer != ENTITY_RELATION_PRODUCER
        || payload.project_id != project_id
        || payload.revision_id != revision_id
        || payload.bundle.project_id != project_id
        || payload.bundle.revision_id != revision_id
        || validate_entity_relation_bundle(&payload.bundle).is_err()
    {
        return Ok(None);
    }

    let payload_value = serde_json::to_value(&payload)?;
    let bundle_value = payload_value
        .get("bundle")
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_PAYLOAD_BUNDLE_MISSING"))?;
    let bundle_digest = canonical_json_digest(bundle_value)?;
    let payload_digest = canonical_json_digest(&payload_value)?;
    check_active_work(conn)?;
    drop(payload_value);
    let envelope: Value =
        match read_stored_revision_document(conn, revision_id, STORED_ENVELOPE_SQL)? {
            StoredDocument::Parsed(Ok(envelope)) => envelope,
            StoredDocument::Parsed(Err(error)) if is_validation_terminated(&error) => {
                return Err(error)
            }
            StoredDocument::Parsed(Err(_)) | StoredDocument::Absent | StoredDocument::Missing => {
                return Ok(None)
            }
        };
    if validate_entity_relation_revision_envelope_v2(&envelope).is_err()
        || envelope
            .as_object()
            .is_none_or(|object| validate_v2_nested_digest_fields(object).is_err())
    {
        return Ok(None);
    }
    check_active_work(conn)?;
    let expected_envelope_digest = canonical_json_digest(&envelope)?;
    check_active_work(conn)?;
    if envelope_digest.as_deref() != Some(expected_envelope_digest.as_str())
        || envelope.pointer("/assertion/payload/bundleDigest")
            != Some(&Value::String(bundle_digest))
        || envelope.pointer("/assertion/payload/revisionId")
            != Some(&Value::String(revision_id.to_owned()))
        || envelope.pointer("/projectionBinding/proposalPayloadDigest")
            != Some(&Value::String(payload_digest))
    {
        return Ok(None);
    }
    check_active_work(conn)?;

    Ok(Some(Nir1EntityRelationHistoricalRevision {
        revision_id: revision_id.to_owned(),
        bundle: payload.bundle,
    }))
}

/// The typed current reader. `shared` is the project-level reads a Graph query
/// made once for all its Revisions; without it this reads them itself, as
/// every other caller does.
fn read_typed_revision_core_with_scope_authority<T>(
    conn: &Connection,
    project_id: &str,
    (revision_id, preloaded): (&str, Option<StoredNir1EntityRelationPayload>),
    allow_draft: bool,
    shared: ProjectReadSource<'_>,
    decision_read: DecisionRead,
    on_available: impl FnOnce(Box<Nir1EntityRelationRevision>, &LiveScope<'_>) -> anyhow::Result<T>,
) -> anyhow::Result<TypedRevisionCoreRead<T>> {
    if conn.is_autocommit() {
        anyhow::bail!("NIR1_ENTITY_RELATION_REQUIRES_READ_TRANSACTION");
    }
    if project_id.trim().is_empty() || revision_id.trim().is_empty() {
        anyhow::bail!("NIR1_ENTITY_RELATION_INVALID_READ_REQUEST");
    }
    // Identity and approval come first, from small columns. The payload and the
    // envelope are the large parts of a Revision: they are not read until the
    // Revision is known to be the current typed Revision of this project in a
    // state this reader accepts, so a rejected, stale or foreign Revision never
    // costs its body.
    let row: Option<TypedRevisionCoreRow> = conn
        .query_row(
            "SELECT proposal_set.id, proposal_set.run_id, proposal.id,
                    proposal.current_revision_id, proposal.status,
                    revision.origin_kind, revision.reconciliation_envelope_digest,
                    revision.created_at
               FROM narrative_proposal_revisions revision
               JOIN narrative_proposals proposal
                 ON proposal.id = revision.proposal_id
               JOIN narrative_proposal_sets proposal_set
                 ON proposal_set.id = proposal.proposal_set_id
               JOIN narrative_extraction_runs extraction_run
                 ON extraction_run.id = proposal_set.run_id
                AND extraction_run.project_id = proposal_set.project_id
              WHERE revision.id = ?1
                AND proposal_set.project_id = ?2
                AND proposal_set.set_kind = ?3
                AND extraction_run.surface_path_id = ?4",
            params![
                revision_id,
                project_id,
                NIR1_ENTITY_RELATION_SET_KIND,
                NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
            ],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                ))
            },
        )
        .optional()?;
    let Some((
        proposal_set_id,
        run_id,
        proposal_id,
        current_revision_id,
        status,
        origin,
        envelope_digest,
        revision_created_at,
    )) = row
    else {
        return Ok(unavailable("revision-not-found"));
    };
    if current_revision_id != revision_id {
        return Ok(unavailable("revision-not-current"));
    }
    if origin != NIR1_ENTITY_RELATION_REVISION_ORIGIN {
        return Ok(unavailable("revision-kind-mismatch"));
    }
    if status != "approved" && !(allow_draft && status == "unreviewed") {
        return Ok(unavailable("revision-not-human-approved"));
    }
    // `created_at` is the only logical ordering field in the existing
    // Decision authority. Never break a same-millisecond tie with UUID or
    // SQLite rowid order: if the latest timestamp is ambiguous, fail closed
    // until a new explicit Decision is recorded at a distinct instant.
    let latest_decision_at: Option<String> = conn
        .query_row(
            "SELECT MAX(created_at)
               FROM narrative_proposal_decisions
              WHERE proposal_id = ?1 AND revision_id = ?2",
            params![proposal_id, revision_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let decision: Option<Nir1EntityRelationDecision> = if let Some(created_at) = latest_decision_at
    {
        let latest_count: i64 = conn.query_row(
            "SELECT COUNT(*)
               FROM narrative_proposal_decisions
              WHERE proposal_id = ?1 AND revision_id = ?2 AND created_at = ?3",
            params![proposal_id, revision_id, created_at],
            |row| row.get(0),
        )?;
        if latest_count != 1 {
            return Ok(unavailable("revision-decision-ambiguous"));
        }
        match decision_read {
            DecisionRead::Complete => conn
                .query_row(
                    "SELECT id, revision_id, decision, decision_json, created_at, created_by,
                            actor_kind, actor_id, authority_scope, override_field_paths_json
                       FROM narrative_proposal_decisions
                      WHERE proposal_id = ?1 AND revision_id = ?2 AND created_at = ?3",
                    params![proposal_id, revision_id, created_at],
                    |row| {
                        Ok(Nir1EntityRelationDecision {
                            id: row.get(0)?,
                            revision_id: row.get(1)?,
                            decision: row.get(2)?,
                            created_at: row.get(4)?,
                            actor_kind: row.get(6)?,
                            actor_id: row.get(7)?,
                            detail: Some(Nir1EntityRelationDecisionDetail {
                                decision_json: row.get(3)?,
                                created_by: row.get(5)?,
                                authority_scope: row.get(8)?,
                                override_field_paths_json: row.get(9)?,
                            }),
                        })
                    },
                )
                .optional()?,
            // The free-form columns stay in SQLite: `decision_json` alone can be
            // most of a Revision's 2 MiB, and nothing on this path reads it.
            DecisionRead::Approval => conn
                .query_row(
                    "SELECT id, revision_id, decision, created_at, actor_kind, actor_id
                       FROM narrative_proposal_decisions
                      WHERE proposal_id = ?1 AND revision_id = ?2 AND created_at = ?3",
                    params![proposal_id, revision_id, created_at],
                    |row| {
                        Ok(Nir1EntityRelationDecision {
                            id: row.get(0)?,
                            revision_id: row.get(1)?,
                            decision: row.get(2)?,
                            created_at: row.get(3)?,
                            actor_kind: row.get(4)?,
                            actor_id: row.get(5)?,
                            detail: None,
                        })
                    },
                )
                .optional()?,
        }
    } else {
        None
    };
    let human_approved = status == "approved"
        && decision.as_ref().is_some_and(|decision| {
            decision.revision_id() == revision_id
                && decision.decision() == "approved"
                && decision.actor_kind() == "human"
                && decision.actor_id() == "electron:human-review"
        });
    if !human_approved && (!allow_draft || status != "unreviewed" || decision.is_some()) {
        return Ok(unavailable("revision-not-human-approved"));
    }
    // Epoch rotation is an irreversible invalidation boundary. Even if an
    // old Freshness row is rebuilt in place and the old decision remains in
    // the ledger, the old Run cannot qualify this Revision after restore.
    if !typed_run_matches_current_epoch(conn, project_id, &run_id, shared)? {
        return Ok(unavailable("revision-restore-invalidated"));
    }
    // A review page also needs the stored anchors of unavailable approvals.
    // Reuse its same-snapshot document, keeping all binding checks below.
    let document = match preloaded {
        Some(payload) => StoredDocument::Parsed(Ok(payload)),
        None => read_stored_revision_document(conn, revision_id, STORED_PAYLOAD_SQL)?,
    };
    let payload = match document {
        StoredDocument::Parsed(Ok(payload)) => payload,
        StoredDocument::Parsed(Err(error)) if is_validation_terminated(&error) => {
            return Err(error)
        }
        StoredDocument::Parsed(Err(_)) | StoredDocument::Absent => {
            return Ok(unavailable("revision-payload-invalid"))
        }
        StoredDocument::Missing => return Ok(unavailable("revision-not-found")),
    };
    if payload.schema_version != 1
        || payload.kind != NIR1_ENTITY_RELATION_PROPOSAL_KIND
        || payload.producer != ENTITY_RELATION_PRODUCER
        || payload.project_id != project_id
        || payload.revision_id != revision_id
        || payload.bundle.project_id != project_id
        || payload.bundle.revision_id != revision_id
    {
        return Ok(unavailable("revision-payload-binding-invalid"));
    }
    // The payload's digests are taken now and its value tree is released before
    // the envelope is read, so the two large trees are never alive together. The
    // envelope is compared with them below, in the same order as before.
    let payload_value = serde_json::to_value(&payload)?;
    let bundle_value = payload_value
        .get("bundle")
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_PAYLOAD_BUNDLE_MISSING"))?;
    let bundle_digest = canonical_json_digest(bundle_value)?;
    let payload_digest = canonical_json_digest(&payload_value)?;
    check_active_work(conn)?;
    drop(payload_value);
    let mut envelope: Value =
        match read_stored_revision_document(conn, revision_id, STORED_ENVELOPE_SQL)? {
            StoredDocument::Parsed(Ok(envelope)) => envelope,
            StoredDocument::Absent => return Ok(unavailable("canonical-freshness-unavailable")),
            StoredDocument::Parsed(Err(error)) if is_validation_terminated(&error) => {
                return Err(error)
            }
            StoredDocument::Parsed(Err(_)) => return Ok(unavailable("revision-envelope-invalid")),
            StoredDocument::Missing => return Ok(unavailable("revision-not-found")),
        };
    if validate_entity_relation_revision_envelope_v2(&envelope).is_err()
        || envelope
            .as_object()
            .is_none_or(|object| validate_v2_nested_digest_fields(object).is_err())
    {
        return Ok(unavailable("revision-envelope-invalid"));
    }
    check_active_work(conn)?;
    let expected_envelope_digest = canonical_json_digest(&envelope)?;
    check_active_work(conn)?;
    if envelope_digest.as_deref() != Some(expected_envelope_digest.as_str()) {
        return Ok(unavailable("revision-envelope-invalid"));
    }
    if envelope.pointer("/assertion/payload/bundleDigest")
        != Some(&Value::String(bundle_digest.clone()))
        || envelope.pointer("/assertion/payload/revisionId")
            != Some(&Value::String(revision_id.to_owned()))
        || envelope.pointer("/projectionBinding/proposalPayloadDigest")
            != Some(&Value::String(payload_digest))
    {
        return Ok(unavailable("revision-payload-binding-invalid"));
    }
    check_active_work(conn)?;
    let envelope_component_digest = envelope
        .pointer("/revisionBasis/componentContractDigest")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let material_basis: MaterialBasis = match envelope
        .get_mut("effectiveMaterialBasis")
        .map(Value::take)
        .map(serde_json::from_value)
    {
        Some(Ok(material)) => material,
        _ => return Ok(unavailable("revision-envelope-invalid")),
    };
    drop(envelope);
    check_active_work(conn)?;
    // The material's own contract decides how it is read. A Revision sealed
    // under a superseded contract (version 1 bound the whole project Scope
    // authority) is never rewritten and never checked against the project
    // token: it stays unavailable until a new one is prepared and approved.
    match classify_typed_material_contract(&material_basis, envelope_component_digest.as_deref())? {
        TypedMaterialContract::Current => {}
        TypedMaterialContract::Superseded => {
            return Ok(unavailable("revision-material-contract-superseded"))
        }
        TypedMaterialContract::Mixed => return Ok(unavailable("revision-material-contract-mixed")),
        TypedMaterialContract::Unsupported => {
            return Ok(unavailable("revision-material-contract-unsupported"))
        }
    }
    if validate_entity_relation_bundle(&payload.bundle).is_err() {
        return Ok(unavailable("source-revision-changed"));
    }
    let scope = match validate_live_sources_from(conn, project_id, &payload.bundle, shared) {
        Ok(scope) => scope,
        Err(error) if is_validation_terminated(&error) => return Err(error),
        Err(_) => return Ok(unavailable("source-revision-changed")),
    };
    let expected_material = match build_typed_material_basis(
        conn,
        project_id,
        &payload.bundle,
        &scope,
        &revision_created_at,
    ) {
        Ok(material) => material,
        Err(error) if is_validation_terminated(&error) => return Err(error),
        Err(_) => return Ok(unavailable("revision-material-mismatch")),
    };
    if expected_material != material_basis {
        return Ok(unavailable("revision-material-mismatch"));
    }
    if let Err(error) = validate_typed_persisted_material(
        conn,
        project_id,
        &run_id,
        revision_id,
        &expected_material,
    ) {
        if is_validation_terminated(&error) {
            return Err(error);
        }
        return Ok(unavailable("revision-material-authority-mismatch"));
    }
    let freshness = match read_typed_canonical_freshness(
        conn,
        project_id,
        &run_id,
        revision_id,
        &expected_material,
        &scope,
        shared,
    )? {
        Some(snapshot) => snapshot,
        None => return Ok(unavailable("canonical-freshness-unavailable")),
    };
    let revision = Box::new(Nir1EntityRelationRevision {
        project_id: project_id.into(),
        run_id,
        proposal_set_id,
        proposal_id,
        revision_id: revision_id.into(),
        bundle_digest,
        eligibility_source: ENTITY_RELATION_SOURCE_KIND,
        index_key: ENTITY_RELATION_INDEX_KEY,
        material_basis,
        canonical_freshness: freshness,
        bundle: payload.bundle,
        decision,
    });
    if human_approved {
        Ok(TypedRevisionCoreRead::Available(on_available(
            revision, &scope,
        )?))
    } else {
        Ok(TypedRevisionCoreRead::Draft { revision })
    }
}

/// Evaluate the extended L6 disclosure profile for one exact typed Revision.
///
/// The caller owns the read transaction.  The first read is the existing
/// typed current reader, which revalidates the immutable Revision, human
/// Decision, live Sources, Evidence, dependency authorities, and canonical
/// Freshness.  The rest of this function only adds a transient disclosure
/// check against the live project/scene authorities; it does not create a new
/// source, consumer, schema, or persistence path.
pub fn evaluate_nir1_entity_relation_disclosure(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
    query_scene_id: &str,
) -> anyhow::Result<Nir1EntityRelationDisclosureRead> {
    evaluate_disclosure(
        conn,
        project_id,
        revision_id,
        query_scene_id,
        None,
        DecisionRead::Complete,
    )
}

/// The Graph's A3: the same qualification as
/// [`evaluate_nir1_entity_relation_disclosure`], with the Revision's Decision
/// read for who approved it only. The Graph binds the Decision by its id and by
/// the token over every Decision row, never by the free-form columns. A caller
/// that evaluates several Revisions against one query Scene in one read
/// snapshot passes the project-level reads in `shared`, made once, so this
/// reads only what belongs to the Revision; the result is the one the unshared
/// evaluation gives.
pub(crate) fn evaluate_nir1_entity_relation_disclosure_for_graph(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
    query_scene_id: &str,
    shared: Option<&Nir1ProjectReads>,
) -> anyhow::Result<Nir1EntityRelationDisclosureRead> {
    if let Some(shared) = shared {
        anyhow::ensure!(
            shared.is_for(project_id, query_scene_id),
            "NIR1_ENTITY_RELATION_A3_SHARED_READS_MISMATCH"
        );
    }
    evaluate_disclosure(
        conn,
        project_id,
        revision_id,
        query_scene_id,
        shared,
        DecisionRead::Approval,
    )
}

fn evaluate_disclosure(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
    query_scene_id: &str,
    shared: Option<&Nir1ProjectReads>,
    decision_read: DecisionRead,
) -> anyhow::Result<Nir1EntityRelationDisclosureRead> {
    anyhow::ensure!(
        !conn.is_autocommit(),
        "NIR1_ENTITY_RELATION_A3_REQUIRES_READ_TRANSACTION"
    );
    anyhow::ensure!(
        !project_id.trim().is_empty()
            && !revision_id.trim().is_empty()
            && !query_scene_id.trim().is_empty(),
        "NIR1_ENTITY_RELATION_A3_INVALID_READ_REQUEST"
    );

    // Keep the exact typed A2 current reader as the mandatory first gate. Its
    // validated Scope authority goes directly to A3, preserving the same
    // caller-owned snapshot without reloading or allocating a carrier.
    let result = read_typed_revision_core_with_scope_authority(
        conn,
        project_id,
        (revision_id, None),
        false,
        shared.into(),
        decision_read,
        |revision, scope| {
            evaluate_nir1_entity_relation_disclosure_with_authority(
                conn,
                project_id,
                revision_id,
                query_scene_id,
                revision,
                scope,
                shared,
            )
        },
    )?;
    match result {
        TypedRevisionCoreRead::Available(disclosure) => Ok(disclosure),
        TypedRevisionCoreRead::Draft { .. } => Ok(Nir1EntityRelationDisclosureRead::Unavailable {
            reason: "revision-not-human-approved".into(),
        }),
        TypedRevisionCoreRead::Unavailable { reason } => {
            Ok(Nir1EntityRelationDisclosureRead::Unavailable { reason })
        }
    }
}

fn evaluate_nir1_entity_relation_disclosure_with_authority(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
    query_scene_id: &str,
    revision: Box<Nir1EntityRelationRevision>,
    scope: &LiveScope<'_>,
    shared: Option<&Nir1ProjectReads>,
) -> anyhow::Result<Nir1EntityRelationDisclosureRead> {
    let authority = scope.authority();
    anyhow::ensure!(
        revision.project_id == project_id && revision.revision_id == revision_id,
        "NIR1_ENTITY_RELATION_A3_REVISION_IDENTITY_MISMATCH"
    );
    let decision_token = read_a3_decision_token(conn, &revision.proposal_id, revision_id)?;
    let freshness_token =
        canonical_json_digest(&serde_json::to_value(&revision.canonical_freshness)?)?;

    // Story inheritance is derived once for this read snapshot and reused by
    // the query-axis guard, phase resolver, explicit Scope checks, and reveal
    // comparator. Recomputing it per pair would both waste work and make it
    // too easy for callers to accidentally mix axes.
    check_active_work(conn)?;
    let own_story_statuses;
    let story_statuses = match shared {
        Some(shared) => shared.story_statuses(),
        None => {
            own_story_statuses = build_a3_story_status_index(authority);
            &own_story_statuses
        }
    };
    check_active_work(conn)?;

    // The gates on the query Scene do not depend on the Revision: a query that
    // evaluates several of them decided them once, and each meets that outcome
    // at the place the gates run.
    let scenes = match shared {
        Some(shared) => shared.scene_scopes(),
        None => SceneScopes::Read { conn, project_id },
    };
    let own_query;
    let query = match shared {
        Some(shared) => shared.query()?,
        None => {
            own_query = load_a3_query_context(
                conn,
                project_id,
                query_scene_id,
                authority,
                story_statuses,
                &scenes,
            )?;
            &own_query
        }
    };
    let query = match query {
        A3QueryOutcome::Ready(query) => query,
        A3QueryOutcome::Unavailable(reason) => {
            return Ok(Nir1EntityRelationDisclosureRead::Unavailable {
                reason: (*reason).into(),
            });
        }
    };
    let query_mapping = &authority.mappings[query.mapping_index];
    let effective_axis = query.effective_axis.as_str();
    let query_scope = &query.scope;
    let query_viewpoint = query.viewpoint.as_deref();
    let query_scope_authority_revision = authority.source.revision_token.clone();
    let mut material_scene_proofs = Vec::new();
    let mut proof_by_scene = HashMap::<String, usize>::new();
    let mut reveal_state = Vec::with_capacity(revision.bundle.entities.len());
    let mut phase_state = Vec::with_capacity(revision.bundle.entities.len());

    for entity in &revision.bundle.entities {
        check_active_work(conn)?;
        // The Entity's Scope token is the projection of its own anchor Scene,
        // not the project's token (which is the request's context below).
        // A2 (`validate_live_sources`) already compares every Entity's token with
        // the same `LiveScope` snapshot and answers `source-revision-changed`
        // first, so this branch is a second, defensive gate (DR-X1-3-4).
        let anchor_matches = projection::anchor_scene_id(&entity.scope.reading)
            .and_then(|anchor| scope.projection_token(project_id, anchor).ok())
            .is_some_and(|token| token == entity.scope.authority_revision);
        if !anchor_matches {
            return Ok(Nir1EntityRelationDisclosureRead::Unavailable {
                reason: "a3-scope-authority-stale".into(),
            });
        }
        let Some(source_mapping) = find_reading_mapping(authority, &entity.scope.reading) else {
            return Ok(Nir1EntityRelationDisclosureRead::Unavailable {
                reason: "a3-reading-scope-unavailable".into(),
            });
        };
        if source_mapping.reading_rank >= query_mapping.reading_rank {
            // All Entity/Relation material is strict reading-before-S2.  The
            // equality boundary is intentionally denied.
            return Ok(Nir1EntityRelationDisclosureRead::Unavailable {
                reason: "a3-reading-before-query-violation".into(),
            });
        }
        let Some(source_scene_id) = source_mapping.scene_ref.strip_prefix("scene:") else {
            return Ok(Nir1EntityRelationDisclosureRead::Unavailable {
                reason: "a3-reading-scope-unavailable".into(),
            });
        };
        if !proof_by_scene.contains_key(source_scene_id) {
            let source_scope = match scenes.binding(source_scene_id) {
                Ok(scope) => scope,
                Err(error) if is_validation_terminated(&error) => return Err(error),
                Err(_) => {
                    return Ok(Nir1EntityRelationDisclosureRead::Unavailable {
                        reason: "a3-material-scope-unavailable".into(),
                    });
                }
            };
            if source_scope.compatibility_marker != NarrativeScopeCompatibilityMarkerV1::Explicit
                || !material_constraints_match_query(&source_scope, query_scope)
                || !principal_matches(
                    &source_scope.knowledge_holder,
                    &query_scope.knowledge_holder,
                )
                || !principal_matches(&source_scope.audience, &query_scope.audience)
            {
                return Ok(Nir1EntityRelationDisclosureRead::Unavailable {
                    reason: "a3-material-scope-mismatch".into(),
                });
            }
            let index = material_scene_proofs.len();
            material_scene_proofs.push(Nir1EntityRelationMaterialSceneProof {
                scene_id: source_scene_id.to_owned(),
                scene_incarnation_id: source_scope.scene_incarnation_id,
                scene_scope_token: source_scope.source_token,
            });
            proof_by_scene.insert(source_scene_id.to_owned(), index);
        }

        let reveal = read_a3_reveal_state(
            conn,
            project_id,
            &entity.entity_id,
            authority,
            query_mapping,
            effective_axis,
            story_statuses,
        )?;
        if let Some(reason) = reveal.failure_reason {
            return Ok(Nir1EntityRelationDisclosureRead::Unavailable {
                reason: reason.into(),
            });
        }
        reveal_state.push(json!({
            "entityId": entity.entity_id,
            "foreshadows": reveal.saved,
        }));
        let phases = load_a3_phases(conn, project_id, &entity.entity_id)?;
        check_active_work(conn)?;
        let phase_resolution = evaluate_a3_phase(
            &entity.scope.phase,
            authority,
            query_mapping,
            &query.phase_resolution_mode,
            effective_axis,
            &phases,
            story_statuses,
        );
        check_active_work(conn)?;
        if let Some(reason) = evaluate_a3_entity_scope(
            conn,
            project_id,
            entity,
            authority,
            query_mapping,
            query_viewpoint,
            effective_axis,
            &reveal,
            story_statuses,
            &phase_resolution,
        )? {
            return Ok(Nir1EntityRelationDisclosureRead::Unavailable {
                reason: reason.into(),
            });
        }
        phase_state.push(json!({
            "entityId": entity.entity_id,
            "baseContextMode": phases.base_context_mode,
            "phases": phases
                .phases
                .iter()
                .map(|phase| {
                    check_active_work(conn)?;
                    Ok(json!({
                        "id": &phase.id,
                        "anchorSceneId": &phase.anchor_scene_id,
                        "label": &phase.label,
                        "createdAt": &phase.created_at,
                        "contextModeOverride": &phase.context_mode_override,
                        "version": phase.version,
                    }))
                })
                .collect::<anyhow::Result<Vec<_>>>()?,
            "applicablePhaseIds": phase_resolution
                .applicable
                .iter()
                .map(|phase| phase.id.as_str())
                .collect::<Vec<_>>(),
            "effectiveContextMode": phase_resolution.effective_context_mode,
        }));
    }

    check_active_work(conn)?;
    let reveal_state_token = canonical_json_digest(&json!({
        "projectId": project_id,
        "querySceneId": query_scene_id,
        "phaseResolutionMode": query.phase_resolution_mode,
        "effectiveAxis": effective_axis,
        "scopeAuthorityRevision": query_scope_authority_revision,
        "queryViewpoint": query_viewpoint,
        "phaseState": phase_state,
        "entities": reveal_state,
    }))?;

    Ok(Nir1EntityRelationDisclosureRead::Eligible(Box::new(
        Nir1EntityRelationDisclosure {
            revision,
            decision_token,
            freshness_token,
            query_scene_id: query_scene_id.to_owned(),
            query_scene_source_token: query.source_token.clone(),
            query_scene_incarnation_id: query_scope.scene_incarnation_id.clone(),
            query_scene_scope_token: query_scope.source_token.clone(),
            scope_authority_revision: query_scope_authority_revision,
            effective_axis: effective_axis.to_owned(),
            axis_fallback_reason: query.axis_fallback_reason.clone(),
            reveal_state_token,
            material_scene_proofs,
        },
    )))
}

/// Revalidate one previously qualified disclosure before a caller returns it
/// or follows one of its Evidence references. The exact immutable Revision
/// identity is reused; a Run lookup or a legacy profile is never substituted.
pub fn revalidate_nir1_entity_relation_disclosure(
    conn: &Connection,
    expected: &Nir1EntityRelationDisclosure,
) -> anyhow::Result<bool> {
    anyhow::ensure!(
        !conn.is_autocommit(),
        "NIR1_ENTITY_RELATION_A3_REQUIRES_READ_TRANSACTION"
    );
    // The two readings compare equal only if the Decision is read alike.
    let decision_read = match expected.revision.decision.as_ref() {
        Some(decision) if decision.detail().is_none() => DecisionRead::Approval,
        _ => DecisionRead::Complete,
    };
    let current = evaluate_disclosure(
        conn,
        &expected.revision.project_id,
        &expected.revision.revision_id,
        &expected.query_scene_id,
        None,
        decision_read,
    )?;
    let Nir1EntityRelationDisclosureRead::Eligible(current) = current else {
        return Ok(false);
    };
    Ok(disclosure_identity_matches(expected, &current))
}

fn disclosure_identity_matches(
    expected: &Nir1EntityRelationDisclosure,
    current: &Nir1EntityRelationDisclosure,
) -> bool {
    expected.revision.as_ref() == current.revision.as_ref()
        && expected.revision.revision_id == current.revision.revision_id
        && expected.decision_token == current.decision_token
        && expected.freshness_token == current.freshness_token
        && expected.query_scene_id == current.query_scene_id
        && expected.query_scene_source_token == current.query_scene_source_token
        && expected.query_scene_incarnation_id == current.query_scene_incarnation_id
        && expected.query_scene_scope_token == current.query_scene_scope_token
        && expected.scope_authority_revision == current.scope_authority_revision
        && expected.effective_axis == current.effective_axis
        && expected.axis_fallback_reason == current.axis_fallback_reason
        && expected.reveal_state_token == current.reveal_state_token
        && expected.material_scene_proofs.len() == current.material_scene_proofs.len()
        && expected
            .material_scene_proofs
            .iter()
            .zip(&current.material_scene_proofs)
            .all(|(left, right)| {
                left.scene_id == right.scene_id
                    && left.scene_incarnation_id == right.scene_incarnation_id
                    && left.scene_scope_token == right.scene_scope_token
            })
}

/// The digest of every Decision row of one Revision, in `created_at, id` order.
///
/// The canonical form is `{"decisions":[{...}],"proposalId":..,"revisionId":..}`
/// with each Decision object's keys sorted. It is streamed from the values
/// SQLite holds for the current row straight into the hasher, so a large
/// `decision_json` is neither copied into a `String` nor into a JSON value tree,
/// and no escaped copy of it is made.
fn read_a3_decision_token(
    conn: &Connection,
    proposal_id: &str,
    revision_id: &str,
) -> anyhow::Result<String> {
    // Result column positions of the SELECT below, in canonical key order.
    const DECISION_KEYS: [(&str, usize); 9] = [
        ("actorId", 6),
        ("actorKind", 5),
        ("authorityScope", 7),
        ("createdAt", 3),
        ("createdBy", 4),
        ("decision", 1),
        ("decisionJson", 2),
        ("id", 0),
        ("overrideFieldPathsJson", 8),
    ];
    let mut statement = conn.prepare(
        "SELECT id, decision, decision_json, created_at, created_by,
                actor_kind, actor_id, authority_scope, override_field_paths_json
           FROM narrative_proposal_decisions
          WHERE proposal_id = ?1 AND revision_id = ?2
          ORDER BY created_at, id",
    )?;
    let mut stream = CanonicalJsonStream::digest();
    stream.begin_object()?;
    stream.key("decisions")?;
    stream.begin_array()?;
    let mut rows = statement.query(params![proposal_id, revision_id])?;
    while let Some(row) = rows.next()? {
        stream.begin_object()?;
        for (key, column) in DECISION_KEYS {
            stream.key(key)?;
            stream.string(borrowed_text(row, column)?)?;
        }
        stream.end_object()?;
    }
    stream.end_array()?;
    stream.key("proposalId")?;
    stream.string(proposal_id)?;
    stream.key("revisionId")?;
    stream.string(revision_id)?;
    stream.end_object()?;
    Ok(stream.finish_digest()?)
}

fn query_identity_is_resolved(
    identity: &grimodex_core::narrative_scene_scope::NarrativeSceneQueryIdentityV1,
) -> bool {
    [
        &identity.timeline,
        &identity.worldline,
        &identity.narrative_layer,
    ]
    .into_iter()
    .all(|constraint| {
        matches!(
            constraint,
            NarrativeScopeConstraintV1::Exact { reference }
                if !reference.trim().is_empty()
        )
    })
}

fn material_constraint_matches(
    constraint: &NarrativeScopeConstraintV1,
    query: &NarrativeScopeConstraintV1,
) -> bool {
    match constraint {
        NarrativeScopeConstraintV1::Any => true,
        NarrativeScopeConstraintV1::Exact { reference } => {
            matches!(query, NarrativeScopeConstraintV1::Exact { reference: query_ref } if reference == query_ref)
        }
        NarrativeScopeConstraintV1::Unresolved { .. } => false,
    }
}

fn material_constraints_match_query(
    material: &NarrativeSceneScopeBindingV1,
    query: &NarrativeSceneScopeBindingV1,
) -> bool {
    material_constraint_matches(
        &material.material_constraint.timeline,
        &query.query_identity.timeline,
    ) && material_constraint_matches(
        &material.material_constraint.worldline,
        &query.query_identity.worldline,
    ) && material_constraint_matches(
        &material.material_constraint.narrative_layer,
        &query.query_identity.narrative_layer,
    )
}

fn principal_matches(
    material: &NarrativeScopePrincipalV1,
    query: &NarrativeScopePrincipalV1,
) -> bool {
    match (material, query) {
        (NarrativeScopePrincipalV1::Reader {}, NarrativeScopePrincipalV1::Reader {}) => true,
        (
            NarrativeScopePrincipalV1::Character { reference: left },
            NarrativeScopePrincipalV1::Character { reference: right },
        ) => left == right,
        _ => false,
    }
}

fn find_reading_mapping<'a>(
    authority: &'a NarrativeProjectScopeAuthorityV1,
    value: &ScopeValue,
) -> Option<&'a NarrativeProjectScopeAuthorityMappingV1> {
    let ScopeValue::Exact { value } = value else {
        return None;
    };
    authority
        .mappings
        .iter()
        .find(|mapping| mapping.scene_ref == *value || mapping.reading_order_ref == *value)
}

fn find_story_mapping<'a>(
    authority: &'a NarrativeProjectScopeAuthorityV1,
    value: &ScopeValue,
) -> Option<&'a NarrativeProjectScopeAuthorityMappingV1> {
    let ScopeValue::Exact { value } = value else {
        return None;
    };
    authority.mappings.iter().find(|mapping| {
        mapping.story_time_ref == *value
            && matches!(
                &mapping.story_time_order,
                NarrativeScopeAuthorityStoryTimeOrderV2::Resolved { .. }
            )
    })
}

fn find_auto_mapping<'a>(
    authority: &'a NarrativeProjectScopeAuthorityV1,
    value: &ScopeValue,
) -> Option<&'a NarrativeProjectScopeAuthorityMappingV1> {
    let ScopeValue::Exact { value } = value else {
        return None;
    };
    authority.mappings.iter().find(|mapping| {
        mapping.scene_ref == *value
            || mapping.reading_order_ref == *value
            || (mapping.story_time_ref == *value
                && matches!(
                    &mapping.story_time_order,
                    NarrativeScopeAuthorityStoryTimeOrderV2::Resolved { .. }
                ))
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum A3StoryKeyStatus {
    Resolved(String),
    Unresolved,
    Ambiguous,
}

#[derive(Clone, Debug, Default)]
struct A3StoryStatusIndex {
    by_scene: HashMap<String, A3StoryKeyStatus>,
}

impl A3StoryStatusIndex {
    fn status(&self, scene_ref: &str) -> A3StoryKeyStatus {
        self.by_scene
            .get(scene_ref)
            .cloned()
            .unwrap_or(A3StoryKeyStatus::Unresolved)
    }
}

fn build_a3_story_status_index(authority: &NarrativeProjectScopeAuthorityV1) -> A3StoryStatusIndex {
    let mut mappings = authority.mappings.iter().collect::<Vec<_>>();
    mappings.sort_by(|left, right| {
        left.reading_rank
            .cmp(&right.reading_rank)
            .then_with(|| compare_utf16(&left.scene_ref, &right.scene_ref))
    });
    let mut index = A3StoryStatusIndex::default();
    let mut current = A3StoryKeyStatus::Unresolved;
    for mapping in mappings {
        match &mapping.story_time_order {
            NarrativeScopeAuthorityStoryTimeOrderV2::Resolved { raw_story_key, .. } => {
                current = A3StoryKeyStatus::Resolved(raw_story_key.clone())
            }
            NarrativeScopeAuthorityStoryTimeOrderV2::Unresolved {
                reason: NarrativeScopeAuthorityUnresolvedReasonV2::Ambiguous,
                ..
            } => {
                current = A3StoryKeyStatus::Ambiguous;
            }
            NarrativeScopeAuthorityStoryTimeOrderV2::Unresolved { .. } => {}
        }
        index
            .by_scene
            .insert(mapping.scene_ref.clone(), current.clone());
    }
    index
}

#[cfg(test)]
fn inherited_story_key(
    authority: &NarrativeProjectScopeAuthorityV1,
    scene_ref: &str,
) -> A3StoryKeyStatus {
    build_a3_story_status_index(authority).status(scene_ref)
}

fn temporal_position_cached(
    source: &NarrativeProjectScopeAuthorityMappingV1,
    query: &NarrativeProjectScopeAuthorityMappingV1,
    story_statuses: &A3StoryStatusIndex,
    axis: &str,
) -> Option<Ordering> {
    if axis == "reading" {
        return Some(source.reading_rank.cmp(&query.reading_rank));
    }
    let source_story = story_statuses.status(&source.scene_ref);
    let query_story = story_statuses.status(&query.scene_ref);
    match (source_story, query_story) {
        (A3StoryKeyStatus::Resolved(source_key), A3StoryKeyStatus::Resolved(query_key)) => Some(
            compare_utf16(&source_key, &query_key)
                .then(source.reading_rank.cmp(&query.reading_rank)),
        ),
        // An explicit duplicate story key is a distinct unresolved authority
        // state. Never carry an earlier key through it.
        _ => None,
    }
}

#[cfg(test)]
fn temporal_position(
    source: &NarrativeProjectScopeAuthorityMappingV1,
    query: &NarrativeProjectScopeAuthorityMappingV1,
    authority: &NarrativeProjectScopeAuthorityV1,
    axis: &str,
) -> Option<Ordering> {
    let story_statuses = build_a3_story_status_index(authority);
    temporal_position_cached(source, query, &story_statuses, axis)
}

/// Reveal timing follows the existing TypeScript pair-wise comparator. An
/// ordinary unresolved pair is safe to compare in Reading order, while an
/// ambiguous authority remains unavailable. This fallback is intentionally
/// reveal-only; explicit Story Scope and phase resolution stay strict.
fn reveal_temporal_position(
    source: &NarrativeProjectScopeAuthorityMappingV1,
    query: &NarrativeProjectScopeAuthorityMappingV1,
    story_statuses: &A3StoryStatusIndex,
    axis: &str,
) -> Option<Ordering> {
    if axis == "reading" {
        return Some(source.reading_rank.cmp(&query.reading_rank));
    }
    let source_story = story_statuses.status(&source.scene_ref);
    let query_story = story_statuses.status(&query.scene_ref);
    match (source_story, query_story) {
        (A3StoryKeyStatus::Ambiguous, _) | (_, A3StoryKeyStatus::Ambiguous) => None,
        (A3StoryKeyStatus::Resolved(source_key), A3StoryKeyStatus::Resolved(query_key)) => Some(
            compare_utf16(&source_key, &query_key)
                .then(source.reading_rank.cmp(&query.reading_rank)),
        ),
        _ => Some(source.reading_rank.cmp(&query.reading_rank)),
    }
}

fn scope_value_is_unavailable(value: &ScopeValue) -> bool {
    matches!(
        value,
        ScopeValue::Unavailable { .. } | ScopeValue::LegacyAbsent | ScopeValue::Unresolved
    )
}

struct A3RevealState {
    saved: Value,
    failure_reason: Option<&'static str>,
}

fn temporal_order_label(order: Option<Ordering>) -> Option<&'static str> {
    match order {
        Some(Ordering::Less) => Some("before"),
        Some(Ordering::Equal) => Some("equal"),
        Some(Ordering::Greater) => Some("after"),
        None => None,
    }
}

/// Read the saved linked foreshadow state in the same snapshot as the typed
/// Revision and query Scope.  The saved row is the sole reveal boundary: a
/// secret, non-abandoned item is visible only once its payoff is at or before
/// S2, or when it is the explicitly confirmed orphan payoff.  Missing or
/// unresolved payoff order is never treated as revealed.
fn read_a3_reveal_state(
    conn: &Connection,
    project_id: &str,
    entity_id: &str,
    authority: &NarrativeProjectScopeAuthorityV1,
    query_mapping: &NarrativeProjectScopeAuthorityMappingV1,
    effective_axis: &str,
    story_statuses: &A3StoryStatusIndex,
) -> anyhow::Result<A3RevealState> {
    let mut statement = conn.prepare(
        "SELECT foreshadow.id, foreshadow.secret, foreshadow.abandoned,
                foreshadow.payoff_confirmed, foreshadow.payoff_scene_id
           FROM foreshadow_codex_links link
           JOIN foreshadows foreshadow ON foreshadow.id = link.foreshadow_id
          WHERE link.codex_entry_id = ?1
            AND foreshadow.project_id = ?2
          ORDER BY foreshadow.id",
    )?;
    let rows = statement
        .query_map(params![entity_id, project_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut failure_reason = None;
    let mut saved = Vec::with_capacity(rows.len());
    for (id, secret, abandoned, payoff_confirmed, payoff_scene_id) in rows {
        check_active_work(conn)?;
        let payoff_mapping = payoff_scene_id.as_deref().and_then(|scene_id| {
            authority
                .mappings
                .iter()
                .find(|mapping| mapping.scene_ref == format!("scene:{scene_id}"))
        });
        let payoff_order = payoff_mapping.and_then(|mapping| {
            reveal_temporal_position(mapping, query_mapping, story_statuses, effective_axis)
        });
        let disclosed = if secret == 0 || abandoned != 0 {
            true
        } else if payoff_scene_id.is_none() {
            payoff_confirmed != 0
        } else {
            payoff_order.is_some_and(|order| order != Ordering::Greater)
        };
        if !disclosed && failure_reason.is_none() {
            failure_reason = Some("a3-reveal-unavailable");
        }
        saved.push(json!({
            "id": id,
            "secret": secret != 0,
            "abandoned": abandoned != 0,
            "payoffConfirmed": payoff_confirmed != 0,
            "payoffSceneId": payoff_scene_id,
            "payoffSceneReadingRank": payoff_mapping.map(|mapping| mapping.reading_rank),
            "payoffOrder": temporal_order_label(payoff_order),
            "disclosed": disclosed,
        }));
    }
    Ok(A3RevealState {
        saved: Value::Array(saved),
        failure_reason,
    })
}

#[allow(clippy::too_many_arguments)]
fn evaluate_a3_entity_scope(
    conn: &Connection,
    project_id: &str,
    entity: &EntityInput,
    authority: &NarrativeProjectScopeAuthorityV1,
    query_mapping: &NarrativeProjectScopeAuthorityMappingV1,
    query_viewpoint: Option<&str>,
    effective_axis: &str,
    reveal: &A3RevealState,
    story_statuses: &A3StoryStatusIndex,
    phase_resolution: &A3PhaseResolution<'_>,
) -> anyhow::Result<Option<&'static str>> {
    let scope = &entity.scope;
    if scope_value_is_unavailable(&scope.reading) {
        return Ok(Some("a3-reading-scope-unavailable"));
    }
    let Some(reading_mapping) = find_reading_mapping(authority, &scope.reading) else {
        return Ok(Some("a3-reading-scope-unavailable"));
    };
    if reading_mapping.reading_rank >= query_mapping.reading_rank {
        return Ok(Some("a3-reading-before-query-violation"));
    }

    if scope_value_is_unavailable(&scope.story) || scope_value_is_unavailable(&scope.auto) {
        return Ok(Some("a3-scope-axis-unavailable"));
    }
    if let ScopeValue::Exact { .. } = &scope.story {
        let Some(story_mapping) = find_story_mapping(authority, &scope.story) else {
            return Ok(Some("a3-story-scope-unavailable"));
        };
        // An explicit Story constraint remains a Story-authority check even
        // when ADR002 selected Reading for the phase/auto axis.  Fallback on
        // one axis must never reinterpret another explicit axis.
        match temporal_position_cached(story_mapping, query_mapping, story_statuses, "story") {
            None => return Ok(Some("a3-story-scope-unavailable")),
            Some(Ordering::Greater) => return Ok(Some("a3-story-scope-future")),
            Some(Ordering::Less | Ordering::Equal) => {}
        }
    }
    if let ScopeValue::Exact { .. } = &scope.auto {
        let Some(auto_mapping) = find_auto_mapping(authority, &scope.auto) else {
            return Ok(Some("a3-auto-scope-unavailable"));
        };
        match temporal_position_cached(auto_mapping, query_mapping, story_statuses, effective_axis)
        {
            None => return Ok(Some("a3-auto-scope-unavailable")),
            Some(Ordering::Greater) => return Ok(Some("a3-auto-scope-future")),
            Some(Ordering::Less | Ordering::Equal) => {}
        }
    }

    if !authority
        .scope_registry
        .reserved_audience_refs
        .iter()
        .any(|audience| audience == &scope.reveal)
    {
        return Ok(Some("a3-reveal-unavailable"));
    }
    if reveal.failure_reason.is_some() {
        return Ok(Some("a3-reveal-unavailable"));
    }
    if let Some(pov) = scope.pov.as_deref() {
        let visible = conn
            .query_row(
                "SELECT type FROM codex_entries
                  WHERE id = ?1 AND project_id = ?2
                    AND context_mode NOT IN ('hidden', 'suppress')",
                params![pov, project_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if visible.as_deref() != Some("character") {
            return Ok(Some("a3-pov-unavailable"));
        }
        if query_viewpoint != Some(pov) {
            return Ok(Some("a3-pov-mismatch"));
        }
    }

    Ok(phase_resolution.reason)
}

#[derive(Clone, Debug)]
struct A3PhaseRow {
    id: String,
    anchor_scene_id: Option<String>,
    label: String,
    created_at: String,
    context_mode_override: Option<String>,
    version: i64,
}

#[derive(Clone, Debug)]
struct A3PhaseSet {
    base_context_mode: String,
    phases: Vec<A3PhaseRow>,
}

struct A3PhaseResolution<'a> {
    reason: Option<&'static str>,
    applicable: Vec<&'a A3PhaseRow>,
    effective_context_mode: String,
}

fn load_a3_phases(
    conn: &Connection,
    project_id: &str,
    entity_id: &str,
) -> anyhow::Result<A3PhaseSet> {
    let mut statement = conn.prepare(
        "SELECT entry.context_mode,
                phase.id, phase.anchor_node_id, phase.label, phase.created_at,
                phase.context_mode_override, phase.version
           FROM codex_entries entry
           LEFT JOIN codex_entry_phases phase
             ON phase.entry_id = entry.id
          WHERE entry.id = ?2 AND entry.project_id = ?1
          ORDER BY phase.id",
    )?;
    let rows = statement
        .query_map(params![project_id, entity_id], |row| {
            let phase_id = row.get::<_, Option<String>>(1)?;
            let phase = if let Some(id) = phase_id {
                Some(A3PhaseRow {
                    id,
                    anchor_scene_id: row.get(2)?,
                    label: row.get(3)?,
                    created_at: row.get(4)?,
                    context_mode_override: row.get(5)?,
                    version: row.get(6)?,
                })
            } else {
                None
            };
            Ok::<_, rusqlite::Error>((row.get::<_, String>(0)?, phase))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let Some(base_context_mode) = rows.first().map(|(mode, _)| mode.clone()) else {
        anyhow::bail!("a3-entity-unavailable");
    };
    Ok(A3PhaseSet {
        base_context_mode,
        phases: rows.into_iter().filter_map(|(_, phase)| phase).collect(),
    })
}

fn phase_matches<'a>(phases: &'a [A3PhaseRow], phase_value: &str) -> Vec<&'a A3PhaseRow> {
    phases
        .iter()
        .filter(|phase| phase.id == phase_value || phase.label == phase_value)
        .collect()
}

fn is_sqlite_utc_timestamp_shape(value: &str) -> bool {
    let bytes = value.as_bytes();
    let valid_digit = |index: usize| bytes.get(index).is_some_and(u8::is_ascii_digit);
    let valid_base_shape = bytes.len() >= 19
        && [4, 7].into_iter().all(|index| bytes[index] == b'-')
        && bytes[10] == b' '
        && [13, 16].into_iter().all(|index| bytes[index] == b':')
        && (0..4).all(valid_digit)
        && (5..7).all(valid_digit)
        && (8..10).all(valid_digit)
        && (11..13).all(valid_digit)
        && (14..16).all(valid_digit)
        && (17..19).all(valid_digit);
    if !valid_base_shape {
        return false;
    }
    if bytes.len() == 19 {
        return true;
    }
    (21..=29).contains(&bytes.len()) && bytes[19] == b'.' && (20..bytes.len()).all(valid_digit)
}

fn parse_phase_created_at(value: &str) -> Option<i64> {
    let value = value.trim();
    if let Ok(parsed) = DateTime::parse_from_rfc3339(value) {
        return Some(parsed.timestamp_millis());
    }
    if !is_sqlite_utc_timestamp_shape(value) {
        return None;
    }
    NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f")
        .or_else(|_| NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S"))
        .ok()
        .map(|parsed| DateTime::<Utc>::from_naive_utc_and_offset(parsed, Utc).timestamp_millis())
}

struct A3RankedPhase<'phase, 'authority> {
    phase: &'phase A3PhaseRow,
    mapping: &'authority NarrativeProjectScopeAuthorityMappingV1,
    story_key: Option<String>,
    created_at_millis: i64,
}

pub(crate) fn is_a3_visible_context_mode(context_mode: &str) -> bool {
    matches!(context_mode, "always" | "mentioned")
}

/// Resolve an explicit stored phase, never the A3 `draft` selector.
pub(super) fn a3_phase_context_mode_at_scene(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
    phase_id: &str,
    scene_id: &str,
    mode: &str,
) -> anyhow::Result<Option<String>> {
    use super::retrieval_admission::{read_static_scope_authority, scene_axis};

    let phases = load_a3_phases(conn, project_id, entry_id)?;
    if phase_id == "draft" || matches!(phases.base_context_mode.as_str(), "hidden" | "suppress") {
        return Ok(None);
    }
    let Some(authority) = read_static_scope_authority(conn, project_id)? else {
        return Ok(None);
    };
    let Some(axis) = scene_axis::resolve(&authority, mode, scene_id)?.axis_used else {
        return Ok(None);
    };
    let scene_ref = format!("scene:{scene_id}");
    let Some(query) = authority.mappings.iter().find(|m| m.scene_ref == scene_ref) else {
        return Ok(None);
    };
    let resolution = resolve_a3_phase_set(
        &phases,
        phase_id,
        &authority,
        query,
        mode,
        &axis,
        &build_a3_story_status_index(&authority),
    );
    // A3 keeps applicable phases only after validating the target and axis.
    let Some(target) = resolution.applicable.iter().find(|phase| phase.id == phase_id) else {
        return Ok(None);
    };
    if let Some(mode) = &target.context_mode_override {
        if !is_a3_visible_context_mode(mode) {
            return Ok(None);
        }
        // At its own anchor, the field follows its phase, not a sibling created later.
        if target.anchor_scene_id.as_deref() == Some(scene_id) {
            return Ok(Some(mode.clone()));
        }
    }
    Ok(resolution
        .reason
        .is_none()
        .then_some(resolution.effective_context_mode))
}

fn resolve_a3_phase_set<'a>(
    phase_set: &'a A3PhaseSet,
    phase_value: &str,
    authority: &NarrativeProjectScopeAuthorityV1,
    query_mapping: &NarrativeProjectScopeAuthorityMappingV1,
    phase_resolution_mode: &str,
    effective_axis: &str,
    story_statuses: &A3StoryStatusIndex,
) -> A3PhaseResolution<'a> {
    let unavailable = |reason| A3PhaseResolution {
        reason: Some(reason),
        applicable: Vec::new(),
        effective_context_mode: phase_set.base_context_mode.clone(),
    };
    if phase_value.trim().is_empty() {
        return unavailable("a3-phase-unavailable");
    }
    let target: Option<&'a A3PhaseRow> = if phase_value == "draft" {
        None
    } else {
        let matches = phase_matches(&phase_set.phases, phase_value);
        if matches.is_empty() {
            return unavailable("a3-phase-unavailable");
        }
        if matches.len() != 1 {
            return unavailable("a3-phase-ambiguous");
        }
        Some(matches[0])
    };

    let valid_phase_mappings = phase_set
        .phases
        .iter()
        .filter_map(|phase| {
            let scene_id = phase.anchor_scene_id.as_deref()?;
            let mapping = authority
                .mappings
                .iter()
                .find(|mapping| mapping.scene_ref == format!("scene:{scene_id}"))?;
            Some((phase, mapping))
        })
        .collect::<Vec<_>>();
    if let Some(target) = target {
        let Some(anchor_scene_id) = target.anchor_scene_id.as_deref() else {
            return unavailable("a3-phase-anchor-unavailable");
        };
        if !authority
            .mappings
            .iter()
            .any(|mapping| mapping.scene_ref == format!("scene:{anchor_scene_id}"))
        {
            return unavailable("a3-phase-anchor-unavailable");
        }
    }

    // A valid anchored phase must have a timestamp that can participate in
    // deterministic cumulative ordering.  Invalid/null anchors are not part
    // of this set and retain the existing skip behavior.
    let Some(valid_phase_entries) = valid_phase_mappings
        .iter()
        .map(|&(phase, mapping)| {
            parse_phase_created_at(&phase.created_at)
                .map(|created_at_millis| (phase, mapping, created_at_millis))
        })
        .collect::<Option<Vec<_>>>()
    else {
        return unavailable("a3-phase-unavailable");
    };

    // Match resolveApplicablePhases: invalid/null anchors are removed before
    // deciding whether an explicit story request must fall back to reading.
    // An ambiguous explicit story key is never silently inherited.
    let mut phase_axis = effective_axis;
    if phase_axis == "story" && phase_resolution_mode == "story" {
        let query_story_resolved = match story_statuses.status(&query_mapping.scene_ref) {
            A3StoryKeyStatus::Ambiguous => return unavailable("a3-phase-story-unavailable"),
            A3StoryKeyStatus::Unresolved => {
                phase_axis = "reading";
                false
            }
            A3StoryKeyStatus::Resolved(_) => true,
        };
        if query_story_resolved {
            let mut has_unresolved_anchor = false;
            for &(_, mapping, _) in &valid_phase_entries {
                match story_statuses.status(&mapping.scene_ref) {
                    A3StoryKeyStatus::Ambiguous => {
                        return unavailable("a3-phase-story-unavailable")
                    }
                    A3StoryKeyStatus::Unresolved => has_unresolved_anchor = true,
                    A3StoryKeyStatus::Resolved(_) => {}
                }
            }
            if has_unresolved_anchor {
                phase_axis = "reading";
            }
        }
    } else if phase_axis == "story" && phase_resolution_mode == "auto" {
        if matches!(
            story_statuses.status(&query_mapping.scene_ref),
            A3StoryKeyStatus::Ambiguous
        ) {
            return unavailable("a3-phase-story-unavailable");
        }
        if valid_phase_entries.iter().any(|(_, mapping, _)| {
            matches!(
                story_statuses.status(&mapping.scene_ref),
                A3StoryKeyStatus::Ambiguous
            )
        }) {
            return unavailable("a3-phase-story-unavailable");
        }
    }

    let mut ranked = valid_phase_entries
        .iter()
        .filter_map(|&(phase, mapping, created_at_millis)| {
            let story_key = match phase_axis {
                "story" => match story_statuses.status(&mapping.scene_ref) {
                    A3StoryKeyStatus::Resolved(story_key) => Some(story_key),
                    A3StoryKeyStatus::Unresolved | A3StoryKeyStatus::Ambiguous => return None,
                },
                _ => None,
            };
            Some(A3RankedPhase {
                phase,
                mapping,
                story_key,
                created_at_millis,
            })
        })
        .collect::<Vec<_>>();
    ranked.sort_by(|left, right| {
        let story_order = match (&left.story_key, &right.story_key) {
            (Some(left), Some(right)) => compare_utf16(left, right),
            _ => Ordering::Equal,
        };
        story_order
            .then_with(|| left.mapping.reading_rank.cmp(&right.mapping.reading_rank))
            .then_with(|| left.created_at_millis.cmp(&right.created_at_millis))
            .then_with(|| left.phase.id.cmp(&right.phase.id))
    });

    let applicable: Vec<&'a A3PhaseRow> = ranked
        .iter()
        .filter(|ranked| {
            temporal_position_cached(ranked.mapping, query_mapping, story_statuses, phase_axis)
                .is_some_and(|order| order != Ordering::Greater)
        })
        .map(|ranked| ranked.phase)
        .collect::<Vec<_>>();
    if let Some(target) = target {
        let Some(target_ranked) = ranked.iter().find(|ranked| ranked.phase.id == target.id) else {
            return unavailable("a3-phase-anchor-unavailable");
        };
        match temporal_position_cached(
            target_ranked.mapping,
            query_mapping,
            story_statuses,
            phase_axis,
        ) {
            None => return unavailable("a3-phase-unavailable"),
            Some(Ordering::Greater) => return unavailable("a3-phase-future"),
            Some(Ordering::Less | Ordering::Equal) => {}
        }
    }

    let mut effective_context_mode = phase_set.base_context_mode.clone();
    for phase in &applicable {
        if let Some(context_mode) = phase.context_mode_override.as_deref() {
            effective_context_mode = context_mode.to_owned();
        }
    }
    let reason = (!is_a3_visible_context_mode(&effective_context_mode))
        .then_some("a3-phase-context-unavailable");
    A3PhaseResolution {
        reason,
        applicable,
        effective_context_mode,
    }
}

#[cfg(test)]
fn resolve_a3_phase_value(
    phases: &[A3PhaseRow],
    phase_value: &str,
    authority: &NarrativeProjectScopeAuthorityV1,
    query_mapping: &NarrativeProjectScopeAuthorityMappingV1,
    phase_resolution_mode: &str,
    effective_axis: &str,
) -> Option<&'static str> {
    let phase_set = A3PhaseSet {
        base_context_mode: "mentioned".into(),
        phases: phases.to_owned(),
    };
    let story_statuses = build_a3_story_status_index(authority);
    resolve_a3_phase_set(
        &phase_set,
        phase_value,
        authority,
        query_mapping,
        phase_resolution_mode,
        effective_axis,
        &story_statuses,
    )
    .reason
}

fn evaluate_a3_phase<'a>(
    phase_value: &str,
    authority: &NarrativeProjectScopeAuthorityV1,
    query_mapping: &NarrativeProjectScopeAuthorityMappingV1,
    phase_resolution_mode: &str,
    effective_axis: &str,
    phase_set: &'a A3PhaseSet,
    story_statuses: &A3StoryStatusIndex,
) -> A3PhaseResolution<'a> {
    resolve_a3_phase_set(
        phase_set,
        phase_value,
        authority,
        query_mapping,
        phase_resolution_mode,
        effective_axis,
        story_statuses,
    )
}

fn read_scene_viewpoint(
    conn: &Connection,
    project_id: &str,
    scene_id: &str,
) -> anyhow::Result<Option<String>> {
    let viewpoint: Option<Option<String>> = conn
        .query_row(
            "SELECT pov_character_id
               FROM tree_nodes
              WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
            params![scene_id, project_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(viewpoint) = viewpoint else {
        anyhow::bail!("query scene is not in project");
    };
    if let Some(character_id) = viewpoint.as_deref() {
        let kind: Option<String> = conn
            .query_row(
                "SELECT type FROM codex_entries
                  WHERE id = ?1 AND project_id = ?2
                    AND context_mode NOT IN ('hidden', 'suppress')",
                params![character_id, project_id],
                |row| row.get(0),
            )
            .optional()?;
        anyhow::ensure!(
            kind.as_deref() == Some("character"),
            "query POV is unavailable"
        );
    }
    Ok(viewpoint)
}

fn unavailable<T>(reason: &str) -> TypedRevisionCoreRead<T> {
    TypedRevisionCoreRead::Unavailable {
        reason: reason.into(),
    }
}

/// Bind the typed input to the real current Codex/Relation rows. This is a
/// source observation, not a new authority: a later edit makes cold reopen
/// unavailable until a new immutable typed Revision is reviewed.
fn validate_live_sources<'a>(
    conn: &Connection,
    project_id: &str,
    bundle: &EntityRelationBundle,
    shared: Option<&'a Nir1ProjectReads>,
) -> anyhow::Result<LiveScope<'a>> {
    validate_live_sources_from(conn, project_id, bundle, shared.into())
}

fn validate_live_sources_from<'a>(
    conn: &Connection,
    project_id: &str,
    bundle: &EntityRelationBundle,
    source: ProjectReadSource<'a>,
) -> anyhow::Result<LiveScope<'a>> {
    let scope = match source {
        // The query's own read of the same snapshot; the failure to load it is
        // the failure each Revision would have met loading it itself.
        ProjectReadSource::Query(shared) => LiveScope::new(
            Cow::Borrowed(shared.authority().ok_or_else(|| {
                anyhow::anyhow!("NIR1_ENTITY_RELATION_SCOPE_AUTHORITY_UNAVAILABLE")
            })?),
            Cow::Borrowed(shared.scene_bindings()),
        ),
        // The registration's read of the same snapshot, made by the first
        // Revision that got here. A load that failed was not kept, so it is
        // made again here and fails as it does for any Revision.
        ProjectReadSource::Registration(reads) => {
            let read = reads.scope(conn)?;
            LiveScope::new(
                Cow::Borrowed(&read.authority),
                Cow::Borrowed(&read.scene_bindings),
            )
        }
        ProjectReadSource::Unshared => {
            LiveScope::from_read(read_live_project_scope(conn, project_id)?)
        }
    };
    for entity in &bundle.entities {
        check_active_work(conn)?;
        let current: Option<(String, String, Option<String>, String)> = conn
            .query_row(
                "SELECT type, name, summary, updated_at
                   FROM codex_entries
                  WHERE id = ?1 AND project_id = ?2
                    AND context_mode NOT IN ('hidden', 'suppress')",
                params![entity.entity_id, project_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let Some((entity_type, name, summary, updated_at)) = current else {
            anyhow::bail!(
                "NIR1_ENTITY_SOURCE_MISSING: entity '{}' is not a visible project Codex entry",
                entity.entity_id
            );
        };
        anyhow::ensure!(
            entity.entity_type == entity_type,
            "NIR1_ENTITY_TYPE_STALE: entity '{}' type does not match current Codex entry",
            entity.entity_id
        );
        anyhow::ensure!(
            entity.label == name,
            "NIR1_ENTITY_LABEL_STALE: entity '{}' label does not match current Codex entry",
            entity.entity_id
        );
        let expected = format!("codex:{}@{}", entity.entity_id, updated_at);
        anyhow::ensure!(
            entity.source_token == expected,
            "NIR1_ENTITY_SOURCE_STALE: entity '{}' source token does not match current Codex revision",
            entity.entity_id
        );
        validate_scope_binding(conn, project_id, &entity.scope, &scope)?;
        let canonical_text = canonical_codex_text(summary.as_deref(), &name);
        for evidence in &entity.evidence {
            check_active_work(conn)?;
            anyhow::ensure!(
                evidence.source_ref == format!("codex:{}", entity.entity_id),
                "NIR1_ENTITY_EVIDENCE_SOURCE_MISMATCH: Evidence '{}' is not bound to its Entity",
                evidence.evidence_id
            );
            anyhow::ensure!(
                exact_utf16_quote(
                    &canonical_text,
                    &evidence.quote,
                    evidence.start_utf16,
                    evidence.end_utf16,
                ),
                "NIR1_ENTITY_EVIDENCE_ANCHOR_MISMATCH: Evidence '{}' does not match the current canonical Codex text",
                evidence.evidence_id
            );
        }
    }
    for relation in &bundle.relations {
        check_active_work(conn)?;
        let current: Option<(String, String, String, String, i64, String)> = conn
            .query_row(
                "SELECT from_codex_id, to_codex_id, relation_type, directionality,
                        version, updated_at
                   FROM codex_relations
                  WHERE id = ?1 AND project_id = ?2",
                params![relation.edge_id, project_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .optional()?;
        let Some((from_id, to_id, relation_type, directionality, version, updated_at)) = current
        else {
            anyhow::bail!(
                "NIR1_RELATION_SOURCE_MISSING: relation '{}' is not a project Relation",
                relation.edge_id
            );
        };
        anyhow::ensure!(
            relation.from_entity_id == from_id
                && relation.to_entity_id == to_id
                && relation.relation_type == relation_type,
            "NIR1_RELATION_ENDPOINT_STALE: relation '{}' no longer matches its endpoints/type",
            relation.edge_id
        );
        anyhow::ensure!(
            relation.directionality == directionality,
            "NIR1_RELATION_SOURCE_STALE: relation '{}' directionality changed",
            relation.edge_id
        );
        let expected = format!("v{}@{}:relation:{}", version, updated_at, relation.edge_id);
        anyhow::ensure!(
            relation.source_token == expected,
            "NIR1_RELATION_SOURCE_STALE: relation '{}' source token does not match current Relation revision",
            relation.edge_id
        );
    }
    Ok(scope)
}

fn validate_scope_binding(
    conn: &Connection,
    project_id: &str,
    scope: &ScopeBinding,
    live: &LiveScope<'_>,
) -> anyhow::Result<()> {
    let authority = live.authority();
    anyhow::ensure!(
        authority.project_id == project_id,
        "NIR1_SCOPE_PROJECT_MISMATCH: live Scope authority belongs to another project"
    );
    ensure_prepare_scope_shape(scope)?;
    validate_scope_value(&scope.reading, "reading", authority)?;
    validate_scope_value(&scope.story, "story", authority)?;
    validate_scope_value(&scope.auto, "auto", authority)?;
    // The Scope token is the projection of the Entity's anchor Scene, which
    // Native resolves here; nothing the caller names is a source of it.
    let anchor = projection::anchor_scene_id(&scope.reading).ok_or_else(|| {
        anyhow::anyhow!("NIR1_SCOPE_ANCHOR_INVALID: reading Scope does not name a Scene")
    })?;
    let current = live
        .projection_token(project_id, anchor)
        .map_err(|error| anyhow::anyhow!("NIR1_SCOPE_ANCHOR_UNAVAILABLE: {error}"))?;
    anyhow::ensure!(
        scope.authority_revision == current,
        "NIR1_SCOPE_AUTHORITY_STALE: Scope binding does not match the current Scene Scope projection of its anchor"
    );

    anyhow::ensure!(
        authority
            .scope_registry
            .reserved_audience_refs
            .iter()
            .any(|audience| audience == &scope.reveal),
        "NIR1_SCOPE_REVEAL_UNAVAILABLE: reveal audience is not reserved by the current Scope authority"
    );
    if let Some(pov) = scope.pov.as_deref() {
        let visible_pov = conn
            .query_row(
                "SELECT 1
                   FROM codex_entries
                  WHERE id = ?1 AND project_id = ?2
                    AND context_mode NOT IN ('hidden', 'suppress')",
                params![pov, project_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()?
            .is_some();
        anyhow::ensure!(
            visible_pov,
            "NIR1_SCOPE_POV_UNAVAILABLE: POV '{}' is not a visible project Codex entry",
            pov
        );
    }
    Ok(())
}

/// The Scene Scope projection binds one non-secret Scope: the shape
/// `nir1.entity-relation@1` prepare builds (reading `Exact` Scene, story `Any`,
/// auto `NotApplicable`, reveal `reader`, no POV). A Scope outside it carries a
/// story key, a secret reveal or a POV the projection does not bind, so a
/// version 2 writer rejects it and a version 2 reader declares it unavailable
/// (the validation failure reads as `source-revision-changed`).
fn ensure_prepare_scope_shape(scope: &ScopeBinding) -> anyhow::Result<()> {
    #[cfg(test)]
    if tests_scope_shape::relaxed() {
        return Ok(());
    }
    anyhow::ensure!(
        matches!(scope.story, ScopeValue::Any { .. }),
        "NIR1_SCOPE_SHAPE_UNSUPPORTED: story Scope is not 'any' (the Scene Scope projection binds no story key)"
    );
    anyhow::ensure!(
        matches!(scope.auto, ScopeValue::NotApplicable { .. }),
        "NIR1_SCOPE_SHAPE_UNSUPPORTED: auto Scope is not 'not applicable'"
    );
    anyhow::ensure!(
        scope.pov.is_none(),
        "NIR1_SCOPE_SHAPE_UNSUPPORTED: a Scope with a POV is not bound by the Scene Scope projection"
    );
    anyhow::ensure!(
        scope.reveal == projection::REVEAL_READER_REF,
        "NIR1_SCOPE_SHAPE_UNSUPPORTED: reveal audience is not the reader"
    );
    Ok(())
}

/// Tests that exercise A3's story, auto and POV rules need a Scope outside the
/// prepare shape; they hold this guard so the shape check stands aside. No
/// production path can hold it.
#[cfg(test)]
pub(crate) mod tests_scope_shape {
    use std::cell::Cell;

    thread_local! {
        static RELAXED: Cell<bool> = const { Cell::new(false) };
    }

    pub(super) fn relaxed() -> bool {
        RELAXED.with(Cell::get)
    }

    pub(crate) struct RelaxedScopeShape(());

    impl RelaxedScopeShape {
        pub(crate) fn hold() -> Self {
            RELAXED.with(|flag| flag.set(true));
            Self(())
        }
    }

    impl Drop for RelaxedScopeShape {
        fn drop(&mut self) {
            RELAXED.with(|flag| flag.set(false));
        }
    }
}

fn validate_scope_value(
    value: &ScopeValue,
    field: &str,
    authority: &grimodex_core::narrative_project_scope_authority::NarrativeProjectScopeAuthorityV1,
) -> anyhow::Result<()> {
    let ScopeValue::Exact { value } = value else {
        return Ok(());
    };
    let known = authority.mappings.iter().any(|mapping| {
        if field == "reading" {
            mapping.scene_ref == *value || mapping.reading_order_ref == *value
        } else if field == "story" {
            mapping.story_time_ref == *value
                && matches!(
                    &mapping.story_time_order,
                    NarrativeScopeAuthorityStoryTimeOrderV2::Resolved { .. }
                )
        } else {
            mapping.scene_ref == *value
                || mapping.reading_order_ref == *value
                || (mapping.story_time_ref == *value
                    && matches!(
                        &mapping.story_time_order,
                        NarrativeScopeAuthorityStoryTimeOrderV2::Resolved { .. }
                    ))
        }
    });
    anyhow::ensure!(
        known,
        "NIR1_SCOPE_REFERENCE_UNAVAILABLE: {field} Scope reference '{}' is not resolved by the current project Scope authority",
        value
    );
    Ok(())
}

fn canonical_codex_text(summary: Option<&str>, name: &str) -> String {
    summary_plain_opt(summary)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| name.to_owned())
}

fn exact_utf16_quote(text: &str, quote: &str, start: usize, end: usize) -> bool {
    if quote.is_empty() || start >= end || end - start != quote.encode_utf16().count() {
        return false;
    }
    let units = text.encode_utf16().collect::<Vec<_>>();
    units
        .get(start..end)
        .is_some_and(|range| String::from_utf16(range).is_ok_and(|value| value == quote))
}

fn validate_prepare_ids(ids: &[String], field: &str) -> anyhow::Result<()> {
    let mut seen = HashSet::with_capacity(ids.len());
    for value in ids {
        anyhow::ensure!(
            !value.trim().is_empty() && value.trim() == value,
            "NIR1_ENTITY_RELATION_PREPARE_INVALID: {field} contains an empty or padded identity"
        );
        anyhow::ensure!(
            seen.insert(value),
            "NIR1_ENTITY_RELATION_PREPARE_INVALID: {field} contains a duplicate identity"
        );
    }
    Ok(())
}

/// Resolve a review bundle from live Native rows. Renderer callers provide
/// only identities; labels, source tokens, summary/name Evidence, Relation
/// endpoints and the Scope binding are all derived under the same DB snapshot
/// that persists the typed Revision.
fn build_live_typed_bundle(
    conn: &Connection,
    request: &Nir1EntityRelationRevisionPrepareRequest,
) -> anyhow::Result<EntityRelationBundle> {
    if request.project_id.trim().is_empty()
        || request.project_id.trim() != request.project_id
        || request.scene_id.trim().is_empty()
        || request.scene_id.trim() != request.scene_id
    {
        anyhow::bail!("NIR1_ENTITY_RELATION_PREPARE_INVALID: project or scene identity");
    }
    validate_prepare_ids(&request.entity_ids, "entityIds")?;
    validate_prepare_ids(&request.relation_ids, "relationIds")?;
    if let Some(proposal_key) = request.proposal_key.as_deref() {
        anyhow::ensure!(
            !proposal_key.trim().is_empty()
                && proposal_key.trim() == proposal_key
                && proposal_key.len() <= 256,
            "NIR1_ENTITY_RELATION_PREPARE_INVALID: proposalKey"
        );
    }
    anyhow::ensure!(
        !request.entity_ids.is_empty() || !request.relation_ids.is_empty(),
        "NIR1_ENTITY_RELATION_PREPARE_EMPTY: at least one Entity or Relation is required"
    );
    anyhow::ensure!(
        request.entity_ids.len() + request.relation_ids.len() <= narrative_nir1::MAX_GRAPH_RECORDS,
        "NIR1_ENTITY_RELATION_PREPARE_TOO_LARGE"
    );

    let live = LiveScope::from_read(load_live_project_scope_authority_with_scene_bindings(
        conn,
        &request.project_id,
        &format!("project:scope-authority:{}", request.project_id),
    )?);
    let authority = live.authority();
    let scene_ref = format!("scene:{}", request.scene_id);
    anyhow::ensure!(
        authority
            .mappings
            .iter()
            .any(|mapping| mapping.scene_ref == scene_ref),
        "NIR1_ENTITY_RELATION_PREPARE_SCENE_UNAVAILABLE: scene is not present in the current Scope authority"
    );
    let reveal = authority
        .scope_registry
        .reserved_audience_refs
        .first()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_SCOPE_UNAVAILABLE"))?;
    let scope = ScopeBinding {
        reading: ScopeValue::Exact { value: scene_ref },
        story: ScopeValue::Any {
            purpose: Some("nir1-entity-relation-review".into()),
        },
        auto: ScopeValue::NotApplicable {
            reason: "typed-review-input".into(),
        },
        phase: "draft".into(),
        reveal,
        pov: None,
        // The anchor is the Scene under review; its projection is the token the
        // Revision binds (never the project's).
        authority_revision: live
            .projection_token(&request.project_id, &request.scene_id)
            .map_err(|error| {
                anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_SCENE_UNAVAILABLE: {error}")
            })?,
    };

    let mut relation_rows = Vec::with_capacity(request.relation_ids.len());
    let mut entity_ids = request.entity_ids.iter().cloned().collect::<HashSet<_>>();
    for relation_id in &request.relation_ids {
        let row: Option<(String, String, String, String, i64, String)> = conn
            .query_row(
                "SELECT from_codex_id, to_codex_id, relation_type, directionality,
                        version, updated_at
                   FROM codex_relations
                  WHERE id = ?1 AND project_id = ?2",
                params![relation_id, request.project_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .optional()?;
        let Some((
            from_entity_id,
            to_entity_id,
            relation_type,
            directionality,
            version,
            updated_at,
        )) = row
        else {
            anyhow::bail!(
                "NIR1_ENTITY_RELATION_PREPARE_RELATION_MISSING: relation '{relation_id}'"
            );
        };
        anyhow::ensure!(
            directionality == "directed" || directionality == "symmetric",
            "NIR1_ENTITY_RELATION_PREPARE_RELATION_INVALID: relation '{relation_id}' directionality"
        );
        entity_ids.insert(from_entity_id.clone());
        entity_ids.insert(to_entity_id.clone());
        relation_rows.push((
            relation_id.clone(),
            from_entity_id,
            to_entity_id,
            relation_type,
            directionality,
            version,
            updated_at,
        ));
    }
    anyhow::ensure!(
        entity_ids.len() + relation_rows.len() <= narrative_nir1::MAX_GRAPH_RECORDS,
        "NIR1_ENTITY_RELATION_PREPARE_TOO_LARGE"
    );

    let mut sorted_entity_ids = entity_ids.into_iter().collect::<Vec<_>>();
    sorted_entity_ids.sort();
    let mut entities = Vec::with_capacity(sorted_entity_ids.len());
    for entity_id in sorted_entity_ids {
        let row: Option<(String, String, Option<String>, String)> = conn
            .query_row(
                "SELECT type, name, summary, updated_at
                   FROM codex_entries
                  WHERE id = ?1 AND project_id = ?2
                    AND context_mode NOT IN ('hidden', 'suppress')",
                params![entity_id, request.project_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let Some((entity_type, name, summary, updated_at)) = row else {
            anyhow::bail!("NIR1_ENTITY_RELATION_PREPARE_ENTITY_MISSING: entity '{entity_id}'");
        };
        let quote = canonical_codex_text(summary.as_deref(), &name);
        let evidence_id = format!("nir1:evidence:codex:{entity_id}");
        entities.push(EntityInput {
            entity_id: entity_id.clone(),
            entity_type,
            label: name,
            source_token: format!("codex:{entity_id}@{updated_at}"),
            scope: scope.clone(),
            evidence: vec![EvidenceInput {
                evidence_id,
                source_ref: format!("codex:{entity_id}"),
                start_utf16: 0,
                end_utf16: quote.encode_utf16().count(),
                quote,
            }],
        });
    }
    let evidence_by_entity = entities
        .iter()
        .map(|entity| {
            (
                entity.entity_id.clone(),
                entity.evidence[0].evidence_id.clone(),
            )
        })
        .collect::<std::collections::HashMap<_, _>>();
    relation_rows.sort_by(|left, right| left.0.cmp(&right.0));
    let relations = relation_rows
        .into_iter()
        .map(
            |(
                edge_id,
                from_entity_id,
                to_entity_id,
                relation_type,
                directionality,
                version,
                updated_at,
            )| {
                let from_evidence = evidence_by_entity
                    .get(&from_entity_id)
                    .cloned()
                    .ok_or_else(|| {
                        anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_EVIDENCE_MISSING")
                    })?;
                let to_evidence =
                    evidence_by_entity
                        .get(&to_entity_id)
                        .cloned()
                        .ok_or_else(|| {
                            anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_EVIDENCE_MISSING")
                        })?;
                Ok(GraphEdgeInput {
                    edge_id: edge_id.clone(),
                    from_entity_id,
                    to_entity_id,
                    relation_type,
                    directionality,
                    source_token: format!("v{version}@{updated_at}:relation:{edge_id}"),
                    evidence_ids: vec![from_evidence, to_evidence],
                })
            },
        )
        .collect::<anyhow::Result<Vec<_>>>()?;

    let bundle = EntityRelationBundle {
        project_id: request.project_id.clone(),
        revision_id: "native-preparation-placeholder".into(),
        producer: ENTITY_RELATION_PRODUCER.into(),
        entities,
        relations,
    };
    validate_entity_relation_bundle(&bundle)
        .map_err(|error| anyhow::anyhow!("NIR1_ENTITY_RELATION_PREPARE_BUNDLE_INVALID: {error}"))?;
    Ok(bundle)
}

fn create_typed_run_in_tx(
    conn: &Connection,
    project_id: &str,
    scene_id: &str,
    entity_ids: &[String],
    relation_ids: &[String],
) -> anyhow::Result<String> {
    let semantic_epoch_id = current_c2zc_run_epoch_in_tx(conn, project_id)?
        .ok_or_else(|| anyhow::anyhow!("NIR1_ENTITY_RELATION_CURRENT_EPOCH_UNAVAILABLE"))?;
    let run_id = Uuid::new_v4().to_string();
    let lifecycle_at = next_run_lifecycle_timestamp_in_tx(conn, project_id)?;
    let scope_json = serde_json::to_string(&json!({
        "sceneId": scene_id,
        "entityIds": entity_ids,
        "relationIds": relation_ids,
    }))?;
    let spec_json = serde_json::to_string(&json!({
        "kind": "nir1.entity-relation.review@1",
        "version": 1,
    }))?;
    let spec_digest = canonical_json_digest(&json!({
        "kind": "nir1.entity-relation.review@1",
        "version": 1,
    }))?;
    conn.execute(
        "INSERT INTO narrative_extraction_runs
            (id, project_id, surface_path_id, scope_json, spec_json, spec_digest,
             snapshot_digest, catalog_digest, registry_digest, semantic_epoch_id,
             status, coverage_json, created_at, started_at, version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL, NULL, ?7,
                 'pending', '{}', ?8, NULL, 0)",
        params![
            run_id,
            project_id,
            NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
            scope_json,
            spec_json,
            spec_digest,
            semantic_epoch_id,
            lifecycle_at,
        ],
    )?;
    Ok(run_id)
}

#[cfg(test)]
pub(super) mod tests {
    use super::{
        create_nir1_entity_relation_revision, evaluate_nir1_entity_relation_disclosure,
        find_nir1_entity_relation_revision_run, prepare_nir1_entity_relation_revision,
        read_nir1_entity_relation_approved_codex_filter, read_nir1_entity_relation_revision,
        read_nir1_entity_relation_revision_current,
        read_nir1_entity_relation_revision_current_for_revision, resolve_a3_phase_value,
        resolve_typed_source_token, revalidate_nir1_entity_relation_disclosure, A3PhaseRow,
        Nir1EntityRelationDisclosureRead, Nir1EntityRelationRevisionCurrentRead,
        Nir1EntityRelationRevisionPrepareRequest, Nir1EntityRelationRevisionRead,
        Nir1EntityRelationRevisionRequest,
        NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_EDGE_CANDIDATES_PER_ID,
        NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_IDS, NIR1_ENTITY_RELATION_DECISION_LOCKED,
        NIR1_ENTITY_RELATION_PROPOSAL_KIND, NIR1_ENTITY_RELATION_REVISION_ORIGIN,
        NIR1_ENTITY_RELATION_SET_KIND,
    };
    use crate::domain_writes::{tree_node_patch, TreeNodePatchPayload};
    use crate::narrative_extraction::change_feed::get_changes_since;
    use crate::narrative_extraction::change_feed::NarrativeChangeOrigin;
    use crate::narrative_extraction::incremental_freshness::{
        run_incremental_freshness_cycle, IncrementalFreshnessCycleOutcome,
    };
    use crate::narrative_extraction::material_membership::{
        read_revision_material_membership, MaterialMembershipRead,
    };
    use crate::narrative_extraction::nir1_entity_relation_index;
    use crate::narrative_extraction::project_scope_authority::{
        load_live_project_scope_authority, load_live_project_scope_authority_with_scene_bindings,
    };
    use crate::narrative_extraction::revision_eligibility::RevisionFreshnessReason;
    use crate::narrative_extraction::scene_scope_projection;
    use crate::narrative_extraction::{
        narrative_extraction_append_human_decision, narrative_extraction_append_revision,
        narrative_extraction_create_run, narrative_extraction_save_proposal_set,
        read_and_pack_native_a2_context, update_narrative_scene_scope,
        update_narrative_scene_scope_registry, AppendDecisionPayload, AppendRevisionPayload,
        CreateRunPayload, NarrativeSceneScopeRegistryUpdatePayload,
        NarrativeSceneScopeUpdatePayload, NativeNir1PackingRequest, NativeNir1RawContextItem,
        SaveProposalSetPayload,
    };
    use crate::test_support::current_schema_memory;
    use crate::Database;
    use grimodex_core::narrative_nir1::{
        AtomicPart, ContextItemKind, EntityInput, EntityRelationBundle, EvidenceInput,
        GraphEdgeInput, PackingPurpose, ScopeBinding, ScopeValue, MAX_GRAPH_INPUT_BYTES,
        MAX_PACKING_INPUT_BYTES, MAX_PACKING_ITEMS,
    };
    use grimodex_core::narrative_project_scope_authority::{
        build_narrative_project_scope_authority_v1, NarrativeProjectScopeAuthoritySceneInputV1,
    };
    use grimodex_core::narrative_scene_scope::{
        NarrativeSceneMaterialConstraintV1, NarrativeSceneQueryIdentityV1,
        NarrativeScopeCompatibilityMarkerV1, NarrativeScopeConstraintV1, NarrativeScopePrincipalV1,
        NARRATIVE_SCENE_SCOPE_REGISTRY_CONTRACT_ID,
    };
    use grimodex_core::{canonical_json_digest, canonical_json_string};
    use rusqlite::params;
    use serde_json::{json, Value};

    use super::{
        build_typed_envelope, build_typed_material_basis, validate_live_sources,
        StoredNir1EntityRelationPayload, ENTITY_RELATION_PRODUCER,
    };

    fn valid_bundle(project_id: &str, authority_revision: String) -> EntityRelationBundle {
        EntityRelationBundle {
            project_id: project_id.to_owned(),
            revision_id: "renderer-must-not-own-this".into(),
            producer: "nir1-reviewed-entity-relation-v1".into(),
            entities: vec![
                EntityInput {
                    entity_id: "nir1-alice".into(),
                    entity_type: "character".into(),
                    label: "Alice".into(),
                    source_token: "codex:nir1-alice@2026-09-12T00:00:00Z".into(),
                    scope: scope(authority_revision.clone()),
                    evidence: vec![EvidenceInput {
                        evidence_id: "nir1-evidence-alice".into(),
                        source_ref: "codex:nir1-alice".into(),
                        start_utf16: 0,
                        end_utf16: 5,
                        quote: "Alice".into(),
                    }],
                },
                EntityInput {
                    entity_id: "nir1-bob".into(),
                    entity_type: "character".into(),
                    label: "Bob".into(),
                    source_token: "codex:nir1-bob@2026-09-12T00:00:00Z".into(),
                    scope: scope(authority_revision),
                    evidence: vec![EvidenceInput {
                        evidence_id: "nir1-evidence-bob".into(),
                        source_ref: "codex:nir1-bob".into(),
                        start_utf16: 0,
                        end_utf16: 3,
                        quote: "Bob".into(),
                    }],
                },
            ],
            relations: vec![GraphEdgeInput {
                edge_id: "nir1-edge".into(),
                from_entity_id: "nir1-alice".into(),
                to_entity_id: "nir1-bob".into(),
                relation_type: "knows".into(),
                directionality: "directed".into(),
                source_token: "v1@2026-09-12T00:00:00Z:relation:nir1-edge".into(),
                evidence_ids: vec!["nir1-evidence-alice".into(), "nir1-evidence-bob".into()],
            }],
        }
    }

    fn scope(authority_revision: String) -> ScopeBinding {
        ScopeBinding {
            reading: ScopeValue::Exact {
                value: "scene:nir1".into(),
            },
            story: ScopeValue::Any {
                purpose: Some("nir1-review".into()),
            },
            auto: ScopeValue::NotApplicable {
                reason: "review-input".into(),
            },
            phase: "draft".into(),
            reveal: "reader".into(),
            pov: None,
            authority_revision,
        }
    }

    pub(crate) fn seed_run_and_catalog(db: &crate::Database) -> anyhow::Result<()> {
        db.with_conn(|conn| {
            super::super::create_epoch_in_tx(conn, "default-project", "initial", None)
        })?;
        db.with_conn(|conn| {
            crate::Database::record_c2zc_cutover_marker(conn, "2026-09-15T00:00:00.000Z")
        })?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_change_cursors
                    (project_id, consumer_id, acknowledged_through_sequence,
                     last_error, updated_at)
                 VALUES (?1, ?2, 0, NULL, '2026-09-15T00:00:00.000Z')",
                params![
                    "default-project",
                    super::super::INCREMENTAL_FRESHNESS_CURSOR_CONSUMER_ID
                ],
            )?;
            Ok(())
        })?;
        crate::narrative_extraction::narrative_extraction_create_run(
            db,
            CreateRunPayload {
                run_id: Some("nir1-run".into()),
                project_id: "default-project".into(),
                surface_path_id: super::NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH.into(),
                scope_json: json!({}),
                spec_json: json!({}),
                spec_digest: "spec-nir1".into(),
                snapshot_digest: None,
                catalog_digest: None,
                registry_digest: None,
                coverage_json: None,
                tasks: vec![],
            },
        )?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, content, sort_order)
                 VALUES ('nir1', 'default-project', 'scene', 'NIR1', '{}', 'a0')",
                [],
            )?;
            // A Scene made through a writer has its binding; a typed Revision
            // anchored here needs one for its Scene Scope projection.
            super::super::ensure_scene_scope_binding_in_tx(
                conn,
                "default-project",
                "nir1",
                "2026-09-15T00:00:00.000Z",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )?;
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name, summary, updated_at)
                 VALUES ('nir1-alice', 'default-project', 'character', 'Alice', 'Alice', '2026-09-12T00:00:00Z')",
                [],
            )?;
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name, summary, updated_at)
                 VALUES ('nir1-bob', 'default-project', 'character', 'Bob', 'Bob', '2026-09-12T00:00:00Z')",
                [],
            )?;
            conn.execute(
                "INSERT INTO codex_relations
                    (id, project_id, from_codex_id, to_codex_id, relation_type,
                     directionality, version, updated_at)
                 VALUES ('nir1-edge', 'default-project', 'nir1-alice', 'nir1-bob',
                         'knows', 'directed', 1, '2026-09-12T00:00:00Z')",
                [],
            )?;
            Ok(())
        })
    }

    pub(crate) fn prepare_a3_scope_fixture(db: &crate::Database) -> anyhow::Result<()> {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, content, sort_order)
                 VALUES ('a3-source', 'default-project', 'scene', 'A3 source', '{}', 'a0')",
                [],
            )?;
            conn.execute(
                "INSERT INTO tree_nodes
                    (id, project_id, node_type, title, content, sort_order)
                 VALUES ('a3-future', 'default-project', 'scene', 'A3 future', '{}', 'a2')",
                [],
            )?;
            conn.execute(
                "UPDATE tree_nodes SET sort_order = 'a1' WHERE id = 'nir1'
                 AND project_id = 'default-project'",
                [],
            )?;
            super::super::ensure_scene_scope_binding_in_tx(
                conn,
                "default-project",
                "a3-source",
                "2026-09-17T00:00:00.000Z",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )?;
            super::super::ensure_scene_scope_binding_in_tx(
                conn,
                "default-project",
                "nir1",
                "2026-09-17T00:00:00.000Z",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )?;
            super::super::ensure_scene_scope_binding_in_tx(
                conn,
                "default-project",
                "a3-future",
                "2026-09-17T00:00:00.000Z",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )?;
            Ok(())
        })?;

        let registry = db.with_read_transaction(|conn| {
            super::super::scene_scope::read_narrative_scene_scope(conn, "default-project", "nir1")
        })?;
        update_narrative_scene_scope_registry(
            db,
            NarrativeSceneScopeRegistryUpdatePayload {
                project_id: "default-project".into(),
                request_id: "a3-scope-registry-request".into(),
                session_id: "a3-scope-session".into(),
                event_uid: "a3-scope-registry-event".into(),
                base_version: registry.registry_revision,
                updated_at: "2026-09-17T00:00:01.000Z".into(),
                registry: grimodex_core::narrative_scene_scope::NarrativeSceneScopeRegistryV1 {
                    registry_version: NARRATIVE_SCENE_SCOPE_REGISTRY_CONTRACT_ID.into(),
                    timeline_refs: vec!["timeline:main".into(), "timeline:other".into()],
                    worldline_refs: vec!["worldline:prime".into(), "worldline:other".into()],
                    narrative_layer_refs: vec!["layer:manuscript".into(), "layer:other".into()],
                },
            },
        )?;

        for (index, scene_id) in ["a3-source", "nir1", "a3-future"].into_iter().enumerate() {
            let current = db.with_read_transaction(|conn| {
                super::super::scene_scope::read_narrative_scene_scope(
                    conn,
                    "default-project",
                    scene_id,
                )
            })?;
            update_narrative_scene_scope(
                db,
                NarrativeSceneScopeUpdatePayload {
                    project_id: "default-project".into(),
                    scene_id: scene_id.into(),
                    request_id: format!("a3-scope-request-{index}"),
                    session_id: "a3-scope-session".into(),
                    event_uid: format!("a3-scope-event-{index}"),
                    base_version: current.binding.version,
                    updated_at: format!("2026-09-17T00:00:0{}.000Z", index + 2),
                    scope: super::super::scene_scope::NarrativeSceneScopeUpdateV1 {
                        schema_version: 1,
                        compatibility_marker: NarrativeScopeCompatibilityMarkerV1::Explicit,
                        query_identity: NarrativeSceneQueryIdentityV1 {
                            timeline: NarrativeScopeConstraintV1::Exact {
                                reference: "timeline:main".into(),
                            },
                            worldline: NarrativeScopeConstraintV1::Exact {
                                reference: "worldline:prime".into(),
                            },
                            narrative_layer: NarrativeScopeConstraintV1::Exact {
                                reference: "layer:manuscript".into(),
                            },
                        },
                        material_constraint: NarrativeSceneMaterialConstraintV1 {
                            timeline: NarrativeScopeConstraintV1::Exact {
                                reference: "timeline:main".into(),
                            },
                            worldline: NarrativeScopeConstraintV1::Exact {
                                reference: "worldline:prime".into(),
                            },
                            narrative_layer: NarrativeScopeConstraintV1::Exact {
                                reference: "layer:manuscript".into(),
                            },
                        },
                        knowledge_holder: NarrativeScopePrincipalV1::Reader {},
                        audience: NarrativeScopePrincipalV1::Reader {},
                    },
                },
            )?;
        }
        Ok(())
    }

    /// The token of the Scene Scope projection of `scene_id`: what a typed
    /// Revision whose Entities anchor to that Scene binds as its Scope token.
    pub(crate) fn scene_scope_projection_token_for_test(
        db: &crate::Database,
        project_id: &str,
        scene_id: &str,
    ) -> anyhow::Result<String> {
        db.with_read_transaction(|conn| {
            scene_scope_projection::resolve(
                conn,
                project_id,
                &scene_scope_projection::source_key(scene_id)?,
            )
        })
    }

    /// After a test moved Entities' readings to other Scenes, bind each
    /// Entity's Scope token to the live projection of the Scene it now names.
    pub(crate) fn rebind_scope_tokens(
        db: &crate::Database,
        request: &mut Nir1EntityRelationRevisionRequest,
    ) -> anyhow::Result<()> {
        let project_id = request.project_id.clone();
        for entity in &mut request.bundle.entities {
            let anchor = scene_scope_projection::anchor_scene_id(&entity.scope.reading)
                .expect("the test reading names a Scene")
                .to_owned();
            entity.scope.authority_revision =
                scene_scope_projection_token_for_test(db, &project_id, &anchor)?;
        }
        Ok(())
    }

    pub(crate) fn request(db: &crate::Database) -> Nir1EntityRelationRevisionRequest {
        let authority_revision =
            scene_scope_projection_token_for_test(db, "default-project", "nir1")
                .expect("live fixture Scene Scope projection");
        Nir1EntityRelationRevisionRequest {
            run_id: "nir1-run".into(),
            project_id: "default-project".into(),
            proposal_key: "nir1:review:1".into(),
            bundle: valid_bundle("default-project", authority_revision),
        }
    }

    pub(crate) fn request_for_run(
        db: &crate::Database,
        run_id: &str,
        proposal_key: &str,
    ) -> Nir1EntityRelationRevisionRequest {
        let mut request = request(db);
        request.run_id = run_id.to_owned();
        request.proposal_key = proposal_key.to_owned();
        request
    }

    pub(crate) fn create_typed_run(db: &crate::Database, run_id: &str) -> anyhow::Result<()> {
        narrative_extraction_create_run(
            db,
            CreateRunPayload {
                run_id: Some(run_id.to_owned()),
                project_id: "default-project".into(),
                surface_path_id: super::NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH.into(),
                scope_json: json!({}),
                spec_json: json!({}),
                spec_digest: "spec-nir1-recovery".into(),
                snapshot_digest: None,
                catalog_digest: None,
                registry_digest: None,
                coverage_json: None,
                tasks: vec![],
            },
        )?;
        Ok(())
    }

    pub(crate) fn approve_typed_revision(
        db: &crate::Database,
        run_id: &str,
        created: &serde_json::Value,
    ) -> anyhow::Result<()> {
        narrative_extraction_append_human_decision(
            db,
            AppendDecisionPayload {
                run_id: run_id.into(),
                project_id: "default-project".into(),
                proposal_id: created["proposalId"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("created typed proposal id missing"))?
                    .into(),
                revision_id: created["revisionId"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("created typed revision id missing"))?
                    .into(),
                decision: "approved".into(),
                decision_json: None,
                created_by: Some("renderer-reviewer".into()),
            },
        )?;
        Ok(())
    }

    pub(crate) fn append_typed_decision(
        db: &crate::Database,
        run_id: &str,
        created: &serde_json::Value,
        decision: &str,
    ) -> anyhow::Result<serde_json::Value> {
        narrative_extraction_append_human_decision(
            db,
            AppendDecisionPayload {
                run_id: run_id.into(),
                project_id: "default-project".into(),
                proposal_id: created["proposalId"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("typed proposal id missing"))?
                    .into(),
                revision_id: created["revisionId"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
                    .into(),
                decision: decision.into(),
                decision_json: None,
                created_by: Some("renderer-reviewer".into()),
            },
        )
    }

    fn approved_codex_fixture() -> anyhow::Result<(Database, Value)> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        Ok((db, created))
    }

    fn filter_codex_ids(db: &Database, project_id: &str, ids: &[String]) -> anyhow::Result<Value> {
        db.with_read_transaction(|conn| {
            read_nir1_entity_relation_approved_codex_filter(conn, project_id, ids)
        })
    }

    #[test]
    fn approved_codex_filter_returns_current_human_approved_ids_in_input_order(
    ) -> anyhow::Result<()> {
        let (db, _) = approved_codex_fixture()?;
        let ids = vec![
            "nir1-bob".to_owned(),
            "missing-entry".to_owned(),
            "nir1-alice".to_owned(),
        ];

        assert_eq!(
            filter_codex_ids(&db, "default-project", &ids)?,
            json!({
                "status": "available",
                "approvedCodexEntryIds": ["nir1-bob", "nir1-alice"],
            })
        );
        Ok(())
    }

    #[test]
    fn approved_codex_filter_requires_entity_membership_in_approved_revision() -> anyhow::Result<()>
    {
        let (db, created) = approved_codex_fixture()?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, type, name, summary, updated_at)
                 VALUES ('nir1-carol', 'default-project', 'character', 'Carol', 'Carol',
                         '2026-09-12T00:00:00Z')",
                [],
            )?;
            let token =
                resolve_typed_source_token(conn, "default-project", "codex:nir1-carol", None)?
                    .expect("inserted Carol has a live source token");
            conn.execute(
                "INSERT INTO narrative_dependency_edges
                    (id, project_id, consumer_kind, consumer_key,
                     source_object_identity, read_set_json, created_at)
                 VALUES ('carol-edge', 'default-project', 'proposal-revision', ?1,
                         'codex:nir1-carol', ?2, '9999-12-31T23:59:59.000Z')",
                params![
                    created["revisionId"].as_str().unwrap(),
                    json!([token]).to_string()
                ],
            )?;
            Ok(())
        })?;
        assert_eq!(
            filter_codex_ids(&db, "default-project", &["nir1-carol".to_owned()])?,
            json!({ "status": "available", "approvedCodexEntryIds": [] })
        );
        Ok(())
    }

    #[test]
    fn approved_codex_filter_rejects_unreviewed_and_automated_decisions() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let ids = vec!["nir1-alice".to_owned()];
        assert_eq!(
            filter_codex_ids(&db, "default-project", &ids)?,
            json!({ "status": "available", "approvedCodexEntryIds": [] })
        );

        approve_typed_revision(&db, "nir1-run", &created)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_decisions
                    SET actor_kind = 'automated', actor_id = 'electron:automated-review'
                  WHERE revision_id = ?1",
                [created["revisionId"].as_str().unwrap()],
            )?;
            Ok(())
        })?;
        assert_eq!(
            filter_codex_ids(&db, "default-project", &ids)?,
            json!({ "status": "available", "approvedCodexEntryIds": [] })
        );
        Ok(())
    }

    #[test]
    fn approved_codex_filter_rejects_changed_and_hidden_sources() -> anyhow::Result<()> {
        for (update, label) in [
            (
                "UPDATE codex_entries SET summary = 'Edited', updated_at = '2026-09-18T00:00:00Z' WHERE id = 'nir1-alice'",
                "changed token",
            ),
            (
                "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'nir1-alice'",
                "hidden source",
            ),
        ] {
            let (db, _) = approved_codex_fixture()?;
            db.with_conn(|conn| {
                conn.execute(update, [])?;
                Ok(())
            })?;
            let ids = vec!["nir1-alice".to_owned()];
            assert_eq!(
                filter_codex_ids(&db, "default-project", &ids)?,
                json!({ "status": "available", "approvedCodexEntryIds": [] }),
                "{label}"
            );
        }
        Ok(())
    }

    #[test]
    fn approved_codex_filter_does_not_read_edges_from_another_project() -> anyhow::Result<()> {
        let (db, _) = approved_codex_fixture()?;
        db.with_conn(|conn| {
            conn.execute("INSERT INTO projects (id) VALUES ('other-project')", [])?;
            for index in 0..NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_EDGE_CANDIDATES_PER_ID {
                conn.execute(
                    "INSERT INTO narrative_dependency_edges
                        (id, project_id, consumer_kind, consumer_key,
                         source_object_identity, read_set_json, created_at)
                     VALUES (?1, 'other-project', 'proposal-revision', ?2,
                             'codex:nir1-alice',
                             '[\"codex:nir1-alice@2026-09-12T00:00:00Z\"]',
                             '9999-12-31T23:59:59.000Z')",
                    params![
                        format!("foreign-project-edge-{index}"),
                        format!("foreign-revision-{index}"),
                    ],
                )?;
            }
            Ok(())
        })?;
        let ids = vec!["nir1-alice".to_owned()];

        assert_eq!(
            filter_codex_ids(&db, "default-project", &ids)?,
            json!({ "status": "available", "approvedCodexEntryIds": ["nir1-alice"] })
        );
        Ok(())
    }

    #[test]
    fn approved_codex_filter_rejects_empty_duplicate_and_oversized_input() -> anyhow::Result<()> {
        let (db, _) = approved_codex_fixture()?;
        let invalid = [
            Vec::new(),
            vec!["same".to_owned(), "same".to_owned()],
            (0..=NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_IDS)
                .map(|index| format!("entry-{index}"))
                .collect(),
        ];

        for ids in invalid {
            assert!(
                filter_codex_ids(&db, "default-project", &ids).is_err(),
                "accepted {} IDs",
                ids.len()
            );
        }
        Ok(())
    }

    #[test]
    fn approved_codex_filter_looks_at_only_the_newest_sixteen_edges_per_id() -> anyhow::Result<()> {
        let (db, _) = approved_codex_fixture()?;
        db.with_conn(|conn| {
            for index in 0..NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_EDGE_CANDIDATES_PER_ID {
                conn.execute(
                    "INSERT INTO narrative_dependency_edges
                        (id, project_id, consumer_kind, consumer_key,
                         source_object_identity, read_set_json, created_at)
                     VALUES (?1, 'default-project', 'proposal-revision', ?2,
                             'codex:nir1-alice', ?3, '9999-12-31T23:59:59.000Z')",
                    params![
                        format!("newer-edge-{index}"),
                        format!("missing-revision-{index}"),
                        r#"["codex:nir1-alice@2026-09-12T00:00:00Z"]"#,
                    ],
                )?;
            }
            Ok(())
        })?;
        let ids = vec!["nir1-alice".to_owned()];

        assert_eq!(
            filter_codex_ids(&db, "default-project", &ids)?,
            json!({ "status": "available", "approvedCodexEntryIds": [] })
        );
        Ok(())
    }

    #[test]
    fn approved_codex_filter_includes_the_sixteenth_edge_candidate() -> anyhow::Result<()> {
        let (db, _) = approved_codex_fixture()?;
        db.with_conn(|conn| {
            for index in 0..NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_EDGE_CANDIDATES_PER_ID - 1 {
                conn.execute(
                    "INSERT INTO narrative_dependency_edges
                        (id, project_id, consumer_kind, consumer_key,
                         source_object_identity, read_set_json, created_at)
                     VALUES (?1, 'default-project', 'proposal-revision', ?2,
                             'codex:nir1-alice', ?3, '9999-12-31T23:59:59.000Z')",
                    params![
                        format!("newer-edge-{index}"),
                        format!("missing-revision-{index}"),
                        r#"["codex:nir1-alice@2026-09-12T00:00:00Z"]"#,
                    ],
                )?;
            }
            Ok(())
        })?;
        assert_eq!(
            filter_codex_ids(&db, "default-project", &["nir1-alice".to_owned()])?,
            json!({ "status": "available", "approvedCodexEntryIds": ["nir1-alice"] })
        );
        Ok(())
    }

    #[test]
    fn approved_codex_filter_validates_ids_and_project_id() -> anyhow::Result<()> {
        let (db, _) = approved_codex_fixture()?;
        for id in [String::new(), " leading".into(), "trailing ".into()] {
            assert!(filter_codex_ids(&db, "default-project", &[id]).is_err());
        }
        assert!(filter_codex_ids(&db, "", &["missing".into()]).is_err());
        assert!(filter_codex_ids(&db, " default-project", &["missing".into()]).is_err());

        let valid_512 = format!("{}😀", "a".repeat(510));
        assert_eq!(valid_512.encode_utf16().count(), 512);
        assert!(filter_codex_ids(&db, "default-project", &[valid_512]).is_ok());
        let invalid_513 = format!("{}😀", "a".repeat(511));
        assert_eq!(invalid_513.encode_utf16().count(), 513);
        assert!(filter_codex_ids(&db, "default-project", &[invalid_513]).is_err());
        Ok(())
    }

    fn evaluate_a3_with_reloaded_scope_reference(
        conn: &rusqlite::Connection,
        project_id: &str,
        revision_id: &str,
        query_scene_id: &str,
    ) -> anyhow::Result<Nir1EntityRelationDisclosureRead> {
        let revision =
            match super::read_nir1_entity_relation_revision(conn, project_id, revision_id)? {
                Nir1EntityRelationRevisionRead::Available(revision) => revision,
                Nir1EntityRelationRevisionRead::Unavailable { reason } => {
                    return Ok(Nir1EntityRelationDisclosureRead::Unavailable { reason });
                }
            };
        let scope =
            super::LiveScope::from_read(load_live_project_scope_authority_with_scene_bindings(
                conn,
                project_id,
                &format!("project:scope-authority:{project_id}"),
            )?);
        super::evaluate_nir1_entity_relation_disclosure_with_authority(
            conn,
            project_id,
            revision_id,
            query_scene_id,
            revision,
            &scope,
            None,
        )
    }

    fn assert_disclosure_reads_equivalent(
        reused: &Nir1EntityRelationDisclosureRead,
        reloaded: &Nir1EntityRelationDisclosureRead,
    ) {
        match (reused, reloaded) {
            (
                Nir1EntityRelationDisclosureRead::Eligible(reused),
                Nir1EntityRelationDisclosureRead::Eligible(reloaded),
            ) => assert!(
                super::disclosure_identity_matches(reused, reloaded),
                "reused and reloaded A3 proofs differ"
            ),
            (
                Nir1EntityRelationDisclosureRead::Unavailable { reason: reused },
                Nir1EntityRelationDisclosureRead::Unavailable { reason: reloaded },
            ) => assert_eq!(reused, reloaded),
            _ => panic!("reused and reloaded A3 results differ"),
        }
    }

    #[test]
    fn typed_entity_relation_product_journey_cold_reopens_only_after_human_approval(
    ) -> anyhow::Result<()> {
        let path =
            std::env::temp_dir().join(format!("grimodex-nir1-a2-{}.sqlite", uuid::Uuid::new_v4()));
        let result = (|| -> anyhow::Result<()> {
            let db = Database::new(&path)?;
            db.migrate()?;
            seed_run_and_catalog(&db)?;
            let created = create_nir1_entity_relation_revision(&db, request(&db))?;
            let revision_id = created["revisionId"].as_str().unwrap().to_owned();
            let proposal_id = created["proposalId"].as_str().unwrap().to_owned();

            let prepared = db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
            })?;
            assert!(matches!(
                prepared,
                Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                    if reason == "revision-not-human-approved"
            ));

            narrative_extraction_append_human_decision(
                &db,
                AppendDecisionPayload {
                    run_id: "nir1-run".into(),
                    project_id: "default-project".into(),
                    proposal_id,
                    revision_id: revision_id.clone(),
                    decision: "approved".into(),
                    decision_json: None,
                    created_by: Some("renderer-reviewer".into()),
                },
            )?;
            let approved = db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
            })?;
            let approved_digest = match approved {
                Nir1EntityRelationRevisionRead::Available(result) => {
                    assert_eq!(result.bundle.entities[0].evidence[0].quote, "Alice");
                    assert_eq!(result.material_basis.source_basis.len(), 4);
                    result.bundle_digest
                }
                Nir1EntityRelationRevisionRead::Unavailable { reason } => {
                    anyhow::bail!("approved typed journey row unavailable: {reason}")
                }
            };
            drop(db);

            let reopened_db = Database::new(&path)?;
            reopened_db.migrate()?;
            let cold = reopened_db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
            })?;
            match cold {
                Nir1EntityRelationRevisionRead::Available(result) => {
                    assert_eq!(result.bundle_digest, approved_digest);
                    assert_eq!(result.revision_id, revision_id);
                    assert_eq!(result.bundle.entities.len(), 2);
                    assert_eq!(result.bundle.relations.len(), 1);
                    assert_eq!(result.canonical_freshness.edge_count, 4);
                }
                Nir1EntityRelationRevisionRead::Unavailable { reason } => {
                    anyhow::bail!("cold typed journey row unavailable: {reason}")
                }
            }
            Ok(())
        })();
        for suffix in ["", "-wal", "-shm"] {
            let mut candidate = path.as_os_str().to_owned();
            candidate.push(suffix);
            let _ = std::fs::remove_file(std::path::PathBuf::from(candidate));
        }
        result
    }

    #[test]
    fn native_prepare_creates_a_dedicated_draft_and_current_reader_reopens_it() -> anyhow::Result<()>
    {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let prepared = prepare_nir1_entity_relation_revision(
            &db,
            Nir1EntityRelationRevisionPrepareRequest {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                proposal_key: Some("nir1:review:prepared".into()),
                entity_ids: vec!["nir1-alice".into()],
                relation_ids: vec!["nir1-edge".into()],
            },
        )?;
        let prepared = super::nir1_entity_relation_revision_prepare_receipt(prepared)?;
        assert_eq!(prepared["status"], "draft");
        assert!(prepared.get("result").is_none());
        let run_id = prepared["runId"]
            .as_str()
            .expect("Native prepare run id")
            .to_owned();

        let current = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
        })?;
        let draft_revision = match current {
            Nir1EntityRelationRevisionCurrentRead::Draft(revision) => {
                assert_eq!(revision.run_id, run_id);
                assert_eq!(revision.bundle.entities.len(), 2);
                revision
            }
            Nir1EntityRelationRevisionCurrentRead::Available(_) => {
                anyhow::bail!("prepare must not approve its own Revision")
            }
            Nir1EntityRelationRevisionCurrentRead::Unavailable { reason } => {
                anyhow::bail!("prepared typed draft unavailable: {reason}")
            }
        };
        approve_typed_revision(
            &db,
            &run_id,
            &json!({
                "proposalId": draft_revision.proposal_id,
                "revisionId": draft_revision.revision_id,
            }),
        )?;
        let approved = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
        })?;
        assert!(matches!(
            approved,
            Nir1EntityRelationRevisionCurrentRead::Available(_)
        ));
        Ok(())
    }

    #[test]
    fn native_entity_relation_prepare_approve_current_reader_packs_closed_accepted_ir(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;

        let prepared = prepare_nir1_entity_relation_revision(
            &db,
            Nir1EntityRelationRevisionPrepareRequest {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                proposal_key: Some("nir1:packing:typed-positive".into()),
                entity_ids: vec!["nir1-alice".into(), "nir1-bob".into()],
                relation_ids: vec!["nir1-edge".into()],
            },
        )?;
        let run_id = prepared["runId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed packing run id missing"))?
            .to_owned();
        let (proposal_set_id, proposal_id, revision_id) =
            match db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
            })? {
                Nir1EntityRelationRevisionCurrentRead::Draft(revision) => (
                    revision.proposal_set_id.clone(),
                    revision.proposal_id.clone(),
                    revision.revision_id.clone(),
                ),
                other => anyhow::bail!("typed packing preparation was not a draft: {other:?}"),
            };

        narrative_extraction_append_human_decision(
            &db,
            AppendDecisionPayload {
                run_id: run_id.clone(),
                project_id: "default-project".into(),
                proposal_id: proposal_id.clone(),
                revision_id: revision_id.clone(),
                decision: "approved".into(),
                decision_json: Some(json!({
                    "reviewerNote": "private arbitrary reviewer note",
                    "probableDuplicateChoice": "create-as-new",
                })),
                created_by: Some("renderer-reviewer".into()),
            },
        )?;

        let current = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
        })?;
        match &current {
            Nir1EntityRelationRevisionCurrentRead::Available(revision) => {
                assert_eq!(revision.revision_id, revision_id);
                assert_eq!(
                    revision
                        .decision
                        .as_ref()
                        .map(|decision| decision.decision()),
                    Some("approved")
                );
            }
            other => anyhow::bail!("approved typed packing revision unavailable: {other:?}"),
        }

        let packed = read_and_pack_native_a2_context(
            &db,
            NativeNir1PackingRequest {
                project_id: "default-project".into(),
                revision_id: revision_id.clone(),
                query_scene_id: "a3-future".into(),
                budget_tokens: 100_000,
                purpose: PackingPurpose::Writing,
                // Typed groups derive identity from the Revision and record;
                // this caller label must not become their authority binding.
                atomic_group: "caller-supplied-label".into(),
                raw_items: vec![NativeNir1RawContextItem {
                    id: "typed-packing-raw".into(),
                    text: "Raw context".into(),
                    tokens: 1,
                }],
            },
        )?;
        assert_eq!(packed.binding().revision_id(), revision_id);
        assert_eq!(packed.binding().revision().project_id, "default-project");
        assert_eq!(packed.binding().revision().revision_id, revision_id);
        assert_eq!(packed.binding().revision().proposal_set_id, proposal_set_id);
        assert_eq!(
            packed.binding().revision().bundle.producer,
            "nir1-reviewed-entity-relation-v1"
        );
        assert!(!packed
            .binding()
            .revision()
            .material_basis
            .source_basis
            .is_empty());
        assert!(!packed
            .binding()
            .revision()
            .material_basis
            .dependency_set
            .is_empty());
        assert_eq!(
            packed
                .binding()
                .revision()
                .material_basis
                .evidence_set
                .len(),
            2
        );
        assert_eq!(packed.binding().decision().decision(), "approved");
        assert_eq!(packed.binding().scope().query_scene_id(), "a3-future");
        assert_eq!(packed.selected_items().len(), 16);

        let mut accepted_ir_count = 0;
        let mut qualification_count = 0;
        let mut relation_statement = None;
        let mut relation_evidence = None;
        let selected_snapshot = packed.selected_items().to_vec();
        for selected in packed.selected_items() {
            match selected.item() {
                ContextItemKind::Raw { id, .. } => assert_eq!(id, "typed-packing-raw"),
                ContextItemKind::AcceptedIr {
                    id,
                    text,
                    atomic_group,
                    ..
                } => {
                    assert!(selected.candidate_binding().is_some());
                    accepted_ir_count += 1;
                    assert!(atomic_group.starts_with(&format!("nir1:accepted-ir:{revision_id}:")));
                    assert_ne!(atomic_group, "caller-supplied-label");
                    if selected.atomic_part() == Some(AtomicPart::Qualification) {
                        qualification_count += 1;
                        assert!(text.contains("human-approved"));
                        assert!(text.contains("\"decision\":\"approved\""));
                        assert!(!text.contains("private arbitrary reviewer note"));
                        assert!(!text.contains("probableDuplicateChoice"));
                    }
                    if id.contains(":relation:") && id.ends_with(":statement") {
                        assert!(text.contains("\"from\":"));
                        assert!(text.contains("\"to\":"));
                        relation_statement = Some(text.as_str());
                    }
                    if id.contains(":relation:") && id.ends_with(":evidence") {
                        relation_evidence = Some(text.as_str());
                    }
                }
                ContextItemKind::GraphEvidence { .. } => {
                    anyhow::bail!("ordinary typed Entity/Relation IR must not be GraphEvidence")
                }
                other => anyhow::bail!("unexpected selected Native item: {other:?}"),
            }
        }
        assert_eq!(accepted_ir_count, 15);
        assert_eq!(qualification_count, 3);
        assert!(relation_statement.is_some());
        let relation_evidence = relation_evidence
            .ok_or_else(|| anyhow::anyhow!("relation evidence was not selected"))?;
        assert!(
            relation_evidence.contains("nir1:evidence:codex:nir1-alice"),
            "relation evidence: {relation_evidence}"
        );
        assert!(
            relation_evidence.contains("nir1:evidence:codex:nir1-bob"),
            "relation evidence: {relation_evidence}"
        );
        assert_eq!(selected_snapshot, packed.selected_items());

        let relabeled = read_and_pack_native_a2_context(
            &db,
            NativeNir1PackingRequest {
                project_id: "default-project".into(),
                revision_id: revision_id.clone(),
                query_scene_id: "a3-future".into(),
                budget_tokens: 100_000,
                purpose: PackingPurpose::Writing,
                // The legacy request field is intentionally irrelevant to
                // typed group identity, including when it is empty.
                atomic_group: String::new(),
                raw_items: vec![NativeNir1RawContextItem {
                    id: "typed-packing-raw".into(),
                    text: "Raw context".into(),
                    tokens: 1,
                }],
            },
        )?;
        assert_eq!(relabeled.selected_items(), packed.selected_items());
        assert_eq!(relabeled.binding(), packed.binding());

        let typed_group_count = 3;
        let boundary_raw_count = MAX_PACKING_ITEMS - 5 * typed_group_count;
        let raw_items_for = |count: usize| {
            (0..count)
                .map(|index| NativeNir1RawContextItem {
                    id: format!("boundary-raw-{index}"),
                    text: "boundary raw".into(),
                    tokens: 1,
                })
                .collect::<Vec<_>>()
        };
        let boundary = read_and_pack_native_a2_context(
            &db,
            NativeNir1PackingRequest {
                project_id: "default-project".into(),
                revision_id: revision_id.clone(),
                query_scene_id: "a3-future".into(),
                budget_tokens: 100_000,
                purpose: PackingPurpose::Writing,
                atomic_group: String::new(),
                raw_items: raw_items_for(boundary_raw_count),
            },
        )?;
        assert_eq!(boundary.selected_ids.len(), MAX_PACKING_ITEMS);
        assert!(boundary.omitted_ids.is_empty());
        assert_eq!(boundary.selected_items().len(), MAX_PACKING_ITEMS);

        let over_limit_error = read_and_pack_native_a2_context(
            &db,
            NativeNir1PackingRequest {
                project_id: "default-project".into(),
                revision_id: revision_id.clone(),
                query_scene_id: "a3-future".into(),
                budget_tokens: 100_000,
                purpose: PackingPurpose::Writing,
                atomic_group: String::new(),
                raw_items: raw_items_for(boundary_raw_count + 1),
            },
        )
        .expect_err("the 513-item projected request must fail before adaptation");
        assert!(over_limit_error
            .to_string()
            .contains("projected item count 513 exceeds MAX_PACKING_ITEMS 512"));

        let budget_limited = read_and_pack_native_a2_context(
            &db,
            NativeNir1PackingRequest {
                project_id: "default-project".into(),
                revision_id: revision_id.clone(),
                query_scene_id: "a3-future".into(),
                budget_tokens: 1,
                purpose: PackingPurpose::Writing,
                atomic_group: "caller-supplied-label".into(),
                raw_items: vec![NativeNir1RawContextItem {
                    id: "typed-packing-raw".into(),
                    text: "Raw context".into(),
                    tokens: 1,
                }],
            },
        )?;
        assert_eq!(budget_limited.selected_ids, vec!["typed-packing-raw"]);
        assert_eq!(budget_limited.omitted_ids.len(), 15);
        assert_eq!(budget_limited.used_tokens, 1);

        append_typed_decision(
            &db,
            &run_id,
            &json!({
                "proposalId": proposal_id,
                "revisionId": revision_id,
            }),
            "rejected",
        )?;
        let drifted = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
        })?;
        assert!(matches!(
            drifted,
            Nir1EntityRelationRevisionCurrentRead::Unavailable { .. }
        ));
        assert_eq!(packed.selected_items(), selected_snapshot.as_slice());
        assert_eq!(
            packed.binding().revision_id(),
            packed.binding().revision().revision_id
        );
        assert!(read_and_pack_native_a2_context(
            &db,
            NativeNir1PackingRequest {
                project_id: "default-project".into(),
                revision_id,
                query_scene_id: "a3-future".into(),
                budget_tokens: 100_000,
                purpose: PackingPurpose::Writing,
                atomic_group: "caller-supplied-label".into(),
                raw_items: vec![NativeNir1RawContextItem {
                    id: "typed-packing-raw".into(),
                    text: "Raw context".into(),
                    tokens: 1,
                }],
            },
        )
        .is_err());
        Ok(())
    }

    fn pack_decision_metadata_fixture(
        decision_json: Value,
        created_by: Option<String>,
    ) -> anyhow::Result<(crate::narrative_extraction::NativeNir1PackedContext, String)> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;

        let prepared = prepare_nir1_entity_relation_revision(
            &db,
            Nir1EntityRelationRevisionPrepareRequest {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                proposal_key: Some("nir1:packing:decision-metadata".into()),
                entity_ids: vec!["nir1-alice".into(), "nir1-bob".into()],
                relation_ids: vec!["nir1-edge".into()],
            },
        )?;
        let run_id = prepared["runId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("decision metadata run id missing"))?
            .to_owned();
        let (proposal_id, revision_id) = match db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
        })? {
            Nir1EntityRelationRevisionCurrentRead::Draft(revision) => {
                (revision.proposal_id.clone(), revision.revision_id.clone())
            }
            other => anyhow::bail!("decision metadata preparation was not a draft: {other:?}"),
        };

        narrative_extraction_append_human_decision(
            &db,
            AppendDecisionPayload {
                run_id,
                project_id: "default-project".into(),
                proposal_id,
                revision_id: revision_id.clone(),
                decision: "approved".into(),
                decision_json: Some(decision_json),
                created_by,
            },
        )?;

        let packed = read_and_pack_native_a2_context(
            &db,
            NativeNir1PackingRequest {
                project_id: "default-project".into(),
                revision_id: revision_id.clone(),
                query_scene_id: "a3-future".into(),
                budget_tokens: 100_000,
                purpose: PackingPurpose::Writing,
                atomic_group: String::new(),
                raw_items: vec![NativeNir1RawContextItem {
                    id: "decision-metadata-raw".into(),
                    text: "Raw context".into(),
                    tokens: 1,
                }],
            },
        )?;
        Ok((packed, revision_id))
    }

    #[test]
    fn native_a2_packing_accepts_empty_created_by_and_preserves_object_metadata_bytes(
    ) -> anyhow::Result<()> {
        let (packed, revision_id) = pack_decision_metadata_fixture(
            json!({"reviewerNote": "empty creator"}),
            Some("".into()),
        )?;
        assert!(!packed.selected_items().is_empty());
        assert_eq!(packed.binding().revision_id(), revision_id);
        assert_eq!(
            packed.binding().decision().decision_json(),
            r#"{"reviewerNote":"empty creator"}"#
        );
        assert_eq!(packed.binding().decision().created_by(), "");
        assert_eq!(
            packed.binding().decision().override_field_paths_json(),
            "[]"
        );
        Ok(())
    }

    #[test]
    fn native_a3_packing_accepts_array_decision_json_and_preserves_metadata_bytes(
    ) -> anyhow::Result<()> {
        let (packed, revision_id) =
            pack_decision_metadata_fixture(json!([]), Some("renderer-reviewer".into()))?;
        assert!(!packed.selected_items().is_empty());
        assert_eq!(packed.binding().revision_id(), revision_id);
        assert_eq!(packed.binding().decision().decision_json(), "[]");
        assert_eq!(
            packed.binding().decision().created_by(),
            "renderer-reviewer"
        );
        assert_eq!(
            packed.binding().decision().override_field_paths_json(),
            "[]"
        );
        Ok(())
    }

    #[test]
    fn native_a2_preserves_duplicate_relation_refs_but_deduplicates_material_projection(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;

        let mut request = request(&db);
        request.proposal_key = "nir1:packing:duplicate-relation-evidence".into();
        request.bundle.relations[0].evidence_ids = vec!["nir1-evidence-alice".into(); 1_000];
        let created = create_nir1_entity_relation_revision(&db, request)?;
        approve_typed_revision(&db, "nir1-run", &created)?;

        let packed = read_and_pack_native_a2_context(
            &db,
            NativeNir1PackingRequest {
                project_id: "default-project".into(),
                revision_id: created["revisionId"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("duplicate-evidence revision id missing"))?
                    .into(),
                query_scene_id: "a3-future".into(),
                budget_tokens: 100_000,
                purpose: PackingPurpose::Writing,
                atomic_group: String::new(),
                raw_items: vec![NativeNir1RawContextItem {
                    id: "duplicate-evidence-raw".into(),
                    text: "Raw context".into(),
                    tokens: 1,
                }],
            },
        )?;

        let mut relation_statement = None;
        let mut relation_evidence = None;
        for selected in packed.selected_items() {
            if let ContextItemKind::AcceptedIr { id, text, .. } = selected.item() {
                assert!(selected.candidate_binding().is_some());
                if id.contains(":relation:") && id.ends_with(":statement") {
                    relation_statement = Some(text.as_str());
                }
                if id.contains(":relation:") && id.ends_with(":evidence") {
                    relation_evidence = Some(text.as_str());
                }
            }
        }
        let relation_statement = relation_statement
            .ok_or_else(|| anyhow::anyhow!("repeated relation Statement was not selected"))?;
        let relation_statement: Value = serde_json::from_str(relation_statement)?;
        let relation_ids = relation_statement["relation"]["evidenceIds"]
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("relation Statement evidenceIds are not an array"))?;
        assert_eq!(relation_ids.len(), 1_000);
        assert!(relation_ids
            .iter()
            .all(|id| id.as_str() == Some("nir1-evidence-alice")));
        let projected_material = relation_statement["materialEvidence"]
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("relation materialEvidence is not an array"))?;
        assert_eq!(projected_material.len(), 1);
        assert_eq!(projected_material[0]["evidenceRef"], "nir1-evidence-alice");

        let relation_evidence = relation_evidence
            .ok_or_else(|| anyhow::anyhow!("repeated relation Evidence item was not selected"))?;
        let relation_evidence: Value = serde_json::from_str(relation_evidence)?;
        let projected_evidence = relation_evidence["materialEvidence"]
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("relation Evidence materialEvidence is not an array"))?;
        assert_eq!(projected_evidence.len(), 1);
        assert_eq!(projected_evidence[0]["evidenceRef"], "nir1-evidence-alice");
        Ok(())
    }

    #[test]
    fn native_a2_budget_rejects_repeated_relation_large_endpoint_evidence() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;

        let relation_ids = (0..100)
            .map(|index| format!("nir1-fanout-edge-{index:03}"))
            .collect::<Vec<_>>();
        let large_endpoint_quote = "A".repeat(600_000);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET summary = ?1
                   WHERE id = 'nir1-alice' AND project_id = 'default-project'",
                [&large_endpoint_quote],
            )?;
            for relation_id in &relation_ids {
                conn.execute(
                    "INSERT INTO codex_relations
                        (id, project_id, from_codex_id, to_codex_id, relation_type,
                         directionality, version, updated_at)
                     VALUES (?1, 'default-project', 'nir1-alice', 'nir1-bob',
                             'knows', 'directed', 1, '2026-09-12T00:00:00Z')",
                    [relation_id],
                )?;
            }
            Ok(())
        })?;

        let prepared = prepare_nir1_entity_relation_revision(
            &db,
            Nir1EntityRelationRevisionPrepareRequest {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                proposal_key: Some("nir1:packing:large-relation-fanout".into()),
                entity_ids: vec!["nir1-alice".into(), "nir1-bob".into()],
                relation_ids,
            },
        )?;
        let run_id = prepared["runId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("large fan-out run id missing"))?
            .to_owned();
        let (proposal_id, revision_id) = match db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
        })? {
            Nir1EntityRelationRevisionCurrentRead::Draft(revision) => {
                (revision.proposal_id.clone(), revision.revision_id.clone())
            }
            other => anyhow::bail!("large fan-out revision was not a draft: {other:?}"),
        };
        narrative_extraction_append_human_decision(
            &db,
            AppendDecisionPayload {
                run_id,
                project_id: "default-project".into(),
                proposal_id,
                revision_id: revision_id.clone(),
                decision: "approved".into(),
                decision_json: None,
                created_by: Some("renderer-reviewer".into()),
            },
        )?;

        let error = read_and_pack_native_a2_context(
            &db,
            NativeNir1PackingRequest {
                project_id: "default-project".into(),
                revision_id,
                query_scene_id: "a3-future".into(),
                budget_tokens: 100_000,
                purpose: PackingPurpose::Writing,
                atomic_group: String::new(),
                raw_items: vec![NativeNir1RawContextItem {
                    id: "large-fanout-raw".into(),
                    text: "Raw context".into(),
                    tokens: 1,
                }],
            },
        )
        .expect_err("511 projected items with repeated large Evidence must hit the byte envelope");
        assert!(
            error.to_string().contains(&format!(
                "MAX_PACKING_INPUT_BYTES {MAX_PACKING_INPUT_BYTES}"
            )),
            "expected the Native byte envelope, got: {error:#}"
        );
        assert!(
            !error.to_string().contains("projected item count 511"),
            "the 511-item request should pass the item-count preflight: {error:#}"
        );
        Ok(())
    }

    #[test]
    fn target_lookup_filters_before_newer_unrelated_runs_and_keeps_stale_target_bound(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let target = prepare_nir1_entity_relation_revision(
            &db,
            Nir1EntityRelationRevisionPrepareRequest {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                proposal_key: Some("nir1:lookup:target".into()),
                entity_ids: vec!["nir1-alice".into()],
                relation_ids: vec!["nir1-edge".into()],
            },
        )?;
        let target_run = target["runId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("target typed run id missing"))?
            .to_owned();
        let target_draft = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &target_run)
        })?;
        let (target_proposal_id, target_revision_id) = match target_draft {
            Nir1EntityRelationRevisionCurrentRead::Draft(revision) => {
                (revision.proposal_id.clone(), revision.revision_id.clone())
            }
            other => anyhow::bail!("target typed preparation was not a draft: {other:?}"),
        };
        approve_typed_revision(
            &db,
            &target_run,
            &json!({
                "proposalId": target_proposal_id,
                "revisionId": target_revision_id,
            }),
        )?;

        for index in 0..8 {
            prepare_nir1_entity_relation_revision(
                &db,
                Nir1EntityRelationRevisionPrepareRequest {
                    project_id: "default-project".into(),
                    scene_id: "nir1".into(),
                    proposal_key: Some(format!("nir1:lookup:unrelated-{index}")),
                    entity_ids: vec!["nir1-bob".into()],
                    relation_ids: vec![],
                },
            )?;
        }
        let corrupt = prepare_nir1_entity_relation_revision(
            &db,
            Nir1EntityRelationRevisionPrepareRequest {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                proposal_key: Some("nir1:lookup:corrupt-unrelated".into()),
                entity_ids: vec!["nir1-bob".into()],
                relation_ids: vec![],
            },
        )?;
        let corrupt_revision = corrupt["result"]["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("corrupt typed revision id missing"))?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_revisions
                    SET payload_json = '{not-json'
                  WHERE id = ?1",
                [corrupt_revision],
            )?;
            Ok(())
        })?;
        let malformed_shape = prepare_nir1_entity_relation_revision(
            &db,
            Nir1EntityRelationRevisionPrepareRequest {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                proposal_key: Some("nir1:lookup:malformed-shape-unrelated".into()),
                entity_ids: vec!["nir1-bob".into()],
                relation_ids: vec![],
            },
        )?;
        let malformed_shape_revision = malformed_shape["result"]["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("malformed shape revision id missing"))?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_revisions
                    SET payload_json = ?1
                  WHERE id = ?2",
                params![
                    json!({
                        "schemaVersion": 1,
                        "kind": NIR1_ENTITY_RELATION_PROPOSAL_KIND,
                        "producer": "nir1-reviewed-entity-relation-v1",
                        "projectId": "default-project",
                        "revisionId": malformed_shape_revision,
                        "bundle": {
                            "entities": ["not-json"],
                            "relations": "not-json",
                        },
                    })
                    .to_string(),
                    malformed_shape_revision,
                ],
            )?;
            Ok(())
        })?;

        let found = db.with_read_transaction(|conn| {
            find_nir1_entity_relation_revision_run(
                conn,
                "default-project",
                "nir1-alice",
                Some("nir1-edge"),
            )
        })?;
        let found = found.ok_or_else(|| anyhow::anyhow!("target typed revision not found"))?;
        assert_eq!(found.run_id, target_run);
        let current = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current_for_revision(
                conn,
                "default-project",
                &found.revision_id,
            )
        })?;
        assert!(matches!(
            current,
            Nir1EntityRelationRevisionCurrentRead::Available(_)
        ));

        let base_version: i64 = db.with_read_transaction(|conn| {
            conn.query_row(
                "SELECT version FROM codex_entries
                  WHERE id = 'nir1-alice' AND project_id = 'default-project'",
                [],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })?;
        super::super::codex_operations::test_agent_codex_update_for_change_feed(
            &db,
            "default-project",
            "nir1-lookup-stale",
            "nir1-alice",
            base_version,
            "Alice changed after target lookup",
        )?;
        let stale_found = db.with_read_transaction(|conn| {
            find_nir1_entity_relation_revision_run(
                conn,
                "default-project",
                "nir1-alice",
                Some("nir1-edge"),
            )
        })?;
        let stale_found =
            stale_found.ok_or_else(|| anyhow::anyhow!("stale target typed revision not found"))?;
        assert_eq!(stale_found.run_id, target_run);
        let stale_current = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current_for_revision(
                conn,
                "default-project",
                &stale_found.revision_id,
            )
        })?;
        assert!(matches!(
            stale_current,
            Nir1EntityRelationRevisionCurrentRead::Unavailable { ref reason }
                if reason == "source-revision-changed"
        ));
        Ok(())
    }

    #[test]
    fn target_lookup_keeps_exact_revision_when_newer_typed_set_shares_run() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let a = create_nir1_entity_relation_revision(
            &db,
            request_for_run(&db, "nir1-run", "nir1:lookup:same-run-a"),
        )?;
        let a_revision_id = a["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("A typed revision id missing"))?
            .to_owned();
        approve_typed_revision(&db, "nir1-run", &a)?;

        let mut b_request = request_for_run(&db, "nir1-run", "nir1:lookup:same-run-b");
        b_request
            .bundle
            .entities
            .retain(|entity| entity.entity_id == "nir1-bob");
        b_request.bundle.relations.clear();
        let b = create_nir1_entity_relation_revision(&db, b_request)?;
        let b_revision_id = b["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("B typed revision id missing"))?
            .to_owned();
        approve_typed_revision(&db, "nir1-run", &b)?;

        let a_set_id = a["proposalSetId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("A typed proposal set id missing"))?;
        let b_set_id = b["proposalSetId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("B typed proposal set id missing"))?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_sets
                    SET created_at = '2026-09-15T00:00:00.001Z'
                  WHERE id = ?1",
                [a_set_id],
            )?;
            conn.execute(
                "UPDATE narrative_proposal_sets
                    SET created_at = '2026-09-15T00:00:00.002Z'
                  WHERE id = ?1",
                [b_set_id],
            )?;
            Ok(())
        })?;

        let generic = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", "nir1-run")
        })?;
        match generic {
            Nir1EntityRelationRevisionCurrentRead::Available(revision) => {
                assert_eq!(revision.revision_id, b_revision_id);
            }
            other => anyhow::bail!("newer same-Run typed set was not current: {other:?}"),
        }

        let found = db.with_read_transaction(|conn| {
            find_nir1_entity_relation_revision_run(conn, "default-project", "nir1-alice", None)
        })?;
        let found = found.ok_or_else(|| anyhow::anyhow!("A target typed revision not found"))?;
        assert_eq!(found.run_id, "nir1-run");
        assert_eq!(found.revision_id, a_revision_id);

        let exact = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current_for_revision(
                conn,
                "default-project",
                &found.revision_id,
            )
        })?;
        match exact {
            Nir1EntityRelationRevisionCurrentRead::Available(revision) => {
                assert_eq!(revision.revision_id, a_revision_id);
                assert!(revision
                    .bundle
                    .entities
                    .iter()
                    .any(|entity| entity.entity_id == "nir1-alice"));
            }
            other => anyhow::bail!("A target typed revision was not available: {other:?}"),
        }
        Ok(())
    }

    #[test]
    fn target_lookup_prefers_newest_matching_set_within_one_run() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let old = create_nir1_entity_relation_revision(
            &db,
            request_for_run(&db, "nir1-run", "nir1:lookup:same-target-old"),
        )?;
        let old_revision_id = old["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("old target typed revision id missing"))?
            .to_owned();
        append_typed_decision(&db, "nir1-run", &old, "rejected")?;

        let new = create_nir1_entity_relation_revision(
            &db,
            request_for_run(&db, "nir1-run", "nir1:lookup:same-target-new"),
        )?;
        let new_revision_id = new["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("new target typed revision id missing"))?
            .to_owned();
        approve_typed_revision(&db, "nir1-run", &new)?;

        let old_set_id = old["proposalSetId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("old target proposal set id missing"))?;
        let new_set_id = new["proposalSetId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("new target proposal set id missing"))?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_sets
                    SET created_at = '2026-09-15T00:00:00.001Z'
                  WHERE id = ?1",
                [old_set_id],
            )?;
            conn.execute(
                "UPDATE narrative_proposal_sets
                    SET created_at = '2026-09-15T00:00:00.002Z'
                  WHERE id = ?1",
                [new_set_id],
            )?;
            Ok(())
        })?;

        let found = db.with_read_transaction(|conn| {
            find_nir1_entity_relation_revision_run(conn, "default-project", "nir1-alice", None)
        })?;
        let found = found.ok_or_else(|| anyhow::anyhow!("new target typed revision not found"))?;
        assert_eq!(found.run_id, "nir1-run");
        assert_eq!(found.revision_id, new_revision_id);
        assert_ne!(found.revision_id, old_revision_id);

        let exact = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current_for_revision(
                conn,
                "default-project",
                &found.revision_id,
            )
        })?;
        assert!(matches!(
            exact,
            Nir1EntityRelationRevisionCurrentRead::Available(ref revision)
                if revision.revision_id == new_revision_id
        ));
        Ok(())
    }

    #[test]
    fn typed_decisions_are_terminal_after_rejection_or_defer() -> anyhow::Result<()> {
        for first_decision in ["rejected", "deferred"] {
            let db = current_schema_memory()?;
            seed_run_and_catalog(&db)?;
            let created = create_nir1_entity_relation_revision(&db, request(&db))?;
            append_typed_decision(&db, "nir1-run", &created, first_decision)?;

            let replay = append_typed_decision(&db, "nir1-run", &created, "approved")
                .expect_err("a rejected/deferred typed Revision must not be approved later");
            assert!(replay
                .to_string()
                .contains(NIR1_ENTITY_RELATION_DECISION_LOCKED));
            let (status, decision_count): (String, i64) = db.with_read_transaction(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT status FROM narrative_proposals WHERE id = ?1",
                        [created["proposalId"].as_str()],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM narrative_proposal_decisions
                          WHERE proposal_id = ?1 AND revision_id = ?2",
                        params![
                            created["proposalId"].as_str(),
                            created["revisionId"].as_str()
                        ],
                        |row| row.get(0),
                    )?,
                ))
            })?;
            assert_eq!(status, first_decision);
            assert_eq!(decision_count, 1);
        }

        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let revoked = create_nir1_entity_relation_revision(&db, request(&db))?;
        append_typed_decision(&db, "nir1-run", &revoked, "approved")?;
        append_typed_decision(&db, "nir1-run", &revoked, "rejected")
            .expect("the existing explicit approval cancellation remains supported");
        let replay = append_typed_decision(&db, "nir1-run", &revoked, "approved")
            .expect_err("a revoked typed Revision must not be approved again");
        assert!(replay
            .to_string()
            .contains(NIR1_ENTITY_RELATION_DECISION_LOCKED));

        let new_revision = create_nir1_entity_relation_revision(
            &db,
            request_for_run(&db, "nir1-run", "nir1:review:new-after-revocation"),
        )?;
        append_typed_decision(&db, "nir1-run", &new_revision, "approved")
            .expect("a new immutable Revision remains decidable");
        let reopened = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", "nir1-run")
        })?;
        assert!(matches!(
            reopened,
            Nir1EntityRelationRevisionCurrentRead::Available(_)
        ));
        Ok(())
    }

    #[test]
    fn real_codex_update_feed_invalidates_approved_typed_revision_until_incremental_cycle(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
            .to_owned();
        let run_id = created["runId"].as_str().unwrap_or("nir1-run").to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;

        let initial = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
        })?;
        assert!(matches!(
            initial,
            Nir1EntityRelationRevisionCurrentRead::Available(_)
        ));
        let initial_freshness: String = db.with_read_transaction(|conn| {
            conn.query_row(
                "SELECT evidence_freshness
                   FROM narrative_consumer_freshness
                  WHERE project_id = 'default-project'
                    AND consumer_kind = 'proposal-revision'
                    AND consumer_key = ?1",
                [&revision_id],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(initial_freshness, "fresh");

        let base_version: i64 = db.with_read_transaction(|conn| {
            conn.query_row(
                "SELECT version FROM codex_entries
                  WHERE id = 'nir1-alice' AND project_id = 'default-project'",
                [],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })?;
        super::super::codex_operations::test_agent_codex_update_for_change_feed(
            &db,
            "default-project",
            "nir1-feed-e2e",
            "nir1-alice",
            base_version,
            "Alice after a real Codex mutation",
        )?;

        let feed_events =
            db.with_read_transaction(|conn| get_changes_since(conn, "default-project", 0, 500))?;
        assert!(feed_events.iter().any(|event| {
            event.object_key == json!({"kind": "codex-entry", "entryId": "nir1-alice"})
        }));
        let selected_sources = super::super::incremental_freshness::affected_source_identities(
            "default-project",
            &feed_events,
        )?;
        assert!(selected_sources.contains(&"codex:nir1-alice".to_owned()));
        assert!(selected_sources.contains(&"project:codex-catalog:default-project".to_owned()));

        let immediately_unavailable = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
        })?;
        assert!(
            matches!(
                immediately_unavailable,
                Nir1EntityRelationRevisionCurrentRead::Unavailable { .. }
            ),
            "unexpected immediate current read: {immediately_unavailable:?}"
        );
        let pending_feed = db.with_read_transaction(|conn| {
            let edges = super::find_edges_by_consumer(
                conn,
                "default-project",
                "proposal-revision",
                &revision_id,
            )?;
            super::super::revision_eligibility::pending::read(conn, "default-project", &edges)
        })?;
        assert!(matches!(
            pending_feed,
            Err(RevisionFreshnessReason::PendingRelevantChange)
        ));
        let immediately_unavailable_approved = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(matches!(
            immediately_unavailable_approved,
            Nir1EntityRelationRevisionRead::Unavailable { .. }
        ));

        let outcome = run_incremental_freshness_cycle(&db)?;
        let IncrementalFreshnessCycleOutcome::Processed(summary) = outcome else {
            anyhow::bail!("real Codex Change Feed must produce a processed cycle");
        };
        assert!(summary.affected_edge_count >= 1);
        assert!(summary.affected_consumer_count >= 1);

        let final_freshness: (String, String) = db.with_read_transaction(|conn| {
            conn.query_row(
                "SELECT evidence_freshness, build_action
                   FROM narrative_consumer_freshness
                  WHERE project_id = 'default-project'
                    AND consumer_kind = 'proposal-revision'
                    AND consumer_key = ?1",
                [&revision_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(final_freshness, ("stale".into(), "rebuild-required".into()));
        let final_current = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current(conn, "default-project", &run_id)
        })?;
        assert!(matches!(
            final_current,
            Nir1EntityRelationRevisionCurrentRead::Unavailable { ref reason }
                if reason == "source-revision-changed"
        ));
        let final_approved = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(matches!(
            final_approved,
            Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                if reason == "source-revision-changed"
        ));
        Ok(())
    }

    #[test]
    fn native_prepare_rejects_missing_live_input_without_creating_a_review_run(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let before = db.with_read_transaction(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*)
                   FROM narrative_extraction_runs
                  WHERE project_id = ?1 AND surface_path_id = ?2",
                params![
                    "default-project",
                    super::NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH
                ],
                |row| row.get::<_, i64>(0),
            )?)
        })?;
        let error = prepare_nir1_entity_relation_revision(
            &db,
            Nir1EntityRelationRevisionPrepareRequest {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                proposal_key: None,
                entity_ids: vec!["nir1-missing".into()],
                relation_ids: vec![],
            },
        )
        .expect_err("missing live Entity must fail before a Run is discoverable");
        assert!(error
            .to_string()
            .contains("NIR1_ENTITY_RELATION_PREPARE_ENTITY_MISSING"));
        let after = db.with_read_transaction(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*)
                   FROM narrative_extraction_runs
                  WHERE project_id = ?1 AND surface_path_id = ?2",
                params![
                    "default-project",
                    super::NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH
                ],
                |row| row.get::<_, i64>(0),
            )?)
        })?;
        assert_eq!(after, before);
        Ok(())
    }

    #[test]
    fn typed_material_basis_matches_independently_loaded_scope_authority() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let bundle = request(&db).bundle;
        let observed_at = "2026-09-15T00:00:00.000Z";
        let (reused_material, reloaded_material) = db.with_read_transaction(|conn| {
            let scope = super::validate_live_sources(conn, "default-project", &bundle, None)?;
            let reused_material = super::build_typed_material_basis(
                conn,
                "default-project",
                &bundle,
                &scope,
                observed_at,
            )?;
            let independently_loaded =
                super::LiveScope::from_read(load_live_project_scope_authority_with_scene_bindings(
                    conn,
                    "default-project",
                    "project:scope-authority:default-project",
                )?);
            let reloaded_material = super::build_typed_material_basis(
                conn,
                "default-project",
                &bundle,
                &independently_loaded,
                observed_at,
            )?;
            Ok((reused_material, reloaded_material))
        })?;

        assert_eq!(reused_material, reloaded_material);
        // Version 2: the Scope is one projection row for the one anchor Scene,
        // and the project's token is not in the basis at all.
        let projection_token =
            scene_scope_projection_token_for_test(&db, "default-project", "nir1")?;
        assert!(reused_material
            .source_basis
            .iter()
            .all(|source| source.source_kind != "project-scope-authority"));
        let scope_rows = reused_material
            .source_basis
            .iter()
            .filter(|source| source.source_kind == "scene-scope-projection-v1")
            .collect::<Vec<_>>();
        assert_eq!(scope_rows.len(), 1);
        assert_eq!(
            scope_rows[0].source_key,
            "project:scene-scope-projection:nir1"
        );
        assert_eq!(scope_rows[0].revision_token, projection_token);
        assert!(reused_material
            .dependency_set
            .iter()
            .any(|dependency| dependency.dependency_id == "nir1:scope:nir1"
                && dependency.input_ref == "project:scene-scope-projection:nir1"));
        assert!(reused_material
            .dependency_set
            .iter()
            .any(|dependency| dependency.dependency_id == "nir1:component-contract:2"));
        Ok(())
    }

    #[test]
    fn typed_revision_is_native_bound_and_requires_explicit_human_approval() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let revision_id = created["revisionId"]
            .as_str()
            .expect("Native revision id")
            .to_owned();

        let before_approval = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(matches!(
            before_approval,
            Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                if reason == "revision-not-human-approved"
        ));

        narrative_extraction_append_human_decision(
            &db,
            AppendDecisionPayload {
                run_id: "nir1-run".into(),
                project_id: "default-project".into(),
                proposal_id: created["proposalId"].as_str().unwrap().into(),
                revision_id: revision_id.clone(),
                decision: "approved".into(),
                decision_json: None,
                created_by: Some("renderer-reviewer".into()),
            },
        )?;

        let reopened = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        match reopened {
            Nir1EntityRelationRevisionRead::Available(result) => {
                assert_eq!(result.revision_id, revision_id);
                assert_eq!(result.bundle.project_id, "default-project");
                assert_eq!(result.bundle.revision_id, result.revision_id);
                assert_eq!(result.bundle.entities.len(), 2);
                assert_eq!(result.bundle.relations.len(), 1);
                assert_eq!(
                    result.eligibility_source,
                    "nir1-entity-relation-eligibility-set"
                );
            }
            Nir1EntityRelationRevisionRead::Unavailable { reason } => {
                anyhow::bail!("approved typed revision unavailable: {reason}")
            }
        }

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries
                    SET updated_at = '2026-09-12T00:01:00Z'
                  WHERE id = 'nir1-alice'",
                [],
            )?;
            Ok(())
        })?;
        let stale = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(matches!(
            stale,
            Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                if reason == "source-revision-changed"
        ));
        Ok(())
    }

    #[test]
    fn typed_revision_rejects_fake_or_cross_project_source_rows() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let mut payload = request(&db);
        payload.bundle.entities[0].source_token = "codex:nir1-alice@stale".into();
        let error = create_nir1_entity_relation_revision(&db, payload)
            .expect_err("source token must be tied to current Codex row");
        assert!(error.to_string().contains("NIR1_ENTITY_SOURCE_STALE"));

        let mut stale_relation = request(&db);
        stale_relation.bundle.relations[0].source_token = "stale-relation-token".into();
        let error = create_nir1_entity_relation_revision(&db, stale_relation)
            .expect_err("Relation source token must be tied to current Relation row");
        assert!(error.to_string().contains("NIR1_RELATION_SOURCE_STALE"));

        let mut cross_project = request(&db);
        cross_project.bundle.project_id = "other-project".into();
        let error = create_nir1_entity_relation_revision(&db, cross_project)
            .expect_err("bundle project must match trusted project");
        assert!(error.to_string().contains("NIR1_ENTITY_PROJECT_MISMATCH"));
        Ok(())
    }

    /// Writer-level typed Revision for the proposal/6 limits. The writer counts
    /// `1 + Entities + Relations + Evidence` records. `alice_evidence` sets
    /// Alice's Evidence count (Bob keeps one). `id_padding` grows only the last
    /// Alice Evidence identifier, which no Relation references, so every padding
    /// byte is counted exactly once. Every quote stays a live Codex anchor.
    pub(crate) fn bounded_writer_bundle(
        template: &EntityRelationBundle,
        alice_evidence: usize,
        id_padding: usize,
    ) -> EntityRelationBundle {
        assert!(
            alice_evidence >= 2,
            "the padded Evidence must be unreferenced by any Relation"
        );
        let mut bundle = template.clone();
        // The writer replaces this with a 36-byte UUID before validation.
        bundle.revision_id = "r".repeat(36);
        let anchor = bundle.entities[0].evidence[0].clone();
        let mut evidence: Vec<EvidenceInput> = (0..alice_evidence)
            .map(|index| EvidenceInput {
                evidence_id: format!("nir1-evidence-alice-{index}"),
                ..anchor.clone()
            })
            .collect();
        let unreferenced = alice_evidence - 1;
        evidence[unreferenced]
            .evidence_id
            .push_str(&"p".repeat(id_padding));
        bundle.relations[0].evidence_ids =
            vec![evidence[0].evidence_id.clone(), "nir1-evidence-bob".into()];
        bundle.entities[0].evidence = evidence;
        bundle
    }

    /// Mirrors the validator's counted Revision input (proposal/5's counting):
    /// project, revision, and producer identities, every Entity field and Scope
    /// value, every Evidence field, and every Relation field.
    pub(crate) fn writer_input_bytes(bundle: &EntityRelationBundle) -> usize {
        fn scope_value(value: &ScopeValue) -> usize {
            match value {
                ScopeValue::Any { purpose } => purpose.as_deref().map_or(0, str::len),
                ScopeValue::Exact { value } => value.len(),
                ScopeValue::NotApplicable { reason } | ScopeValue::Unavailable { reason } => {
                    reason.len()
                }
                ScopeValue::LegacyAbsent | ScopeValue::Unresolved => 0,
            }
        }
        fn scope_binding(scope: &ScopeBinding) -> usize {
            scope_value(&scope.reading)
                + scope_value(&scope.story)
                + scope_value(&scope.auto)
                + scope.phase.len()
                + scope.reveal.len()
                + scope.pov.as_deref().map_or(0, str::len)
                + scope.authority_revision.len()
        }
        let mut total = bundle.project_id.len() + bundle.revision_id.len() + bundle.producer.len();
        for entity in &bundle.entities {
            total += entity.entity_id.len()
                + entity.entity_type.len()
                + entity.label.len()
                + entity.source_token.len()
                + scope_binding(&entity.scope);
            for item in &entity.evidence {
                total += item.evidence_id.len() + item.source_ref.len() + item.quote.len();
            }
        }
        for relation in &bundle.relations {
            total += relation.edge_id.len()
                + relation.from_entity_id.len()
                + relation.to_entity_id.len()
                + relation.relation_type.len()
                + relation.directionality.len()
                + relation.source_token.len()
                + relation.evidence_ids.iter().map(String::len).sum::<usize>();
        }
        total
    }

    /// The validator's record count: the Revision object plus every Entity,
    /// Relation, and Evidence item.
    fn writer_record_count(bundle: &EntityRelationBundle) -> usize {
        1 + bundle.entities.len()
            + bundle.relations.len()
            + bundle
                .entities
                .iter()
                .map(|entity| entity.evidence.len())
                .sum::<usize>()
    }

    /// Row counts for every user table, so a refused writer call can prove it
    /// left no partial rows behind.
    fn writer_table_counts(
        db: &crate::Database,
    ) -> anyhow::Result<std::collections::BTreeMap<String, i64>> {
        db.with_conn(|conn| {
            let tables: Vec<String> = conn
                .prepare(
                    "SELECT name FROM sqlite_master
                      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
                      ORDER BY name",
                )?
                .query_map([], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            let mut counts = std::collections::BTreeMap::new();
            for table in tables {
                let count: i64 =
                    conn.query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |row| {
                        row.get(0)
                    })?;
                counts.insert(table, count);
            }
            Ok(counts)
        })
    }

    fn writer_stored_payload(db: &crate::Database, revision_id: &str) -> anyhow::Result<String> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT payload_json FROM narrative_proposal_revisions WHERE id = ?1",
                [revision_id],
                |row| row.get(0),
            )?)
        })
    }

    // proposal/6 RB-1 (G-1): the writer admits exactly 512 records. The counted
    // 6,291,456 B limit is still checked by `validate_entity_relation_bundle`,
    // but since proposal/7 (RB-1) a stored payload or envelope over 6,291,456 B
    // is refused too, and the stored payload is always larger than the counted
    // bytes, so a Revision at exactly 6,291,456 counted bytes is no longer
    // stored (`typed_writer_refuses_the_counted_limit_because_the_stored_payload_is_larger`).
    #[test]
    fn typed_writer_saves_512_records() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let template = request(&db).bundle;
        let at_limit = bounded_writer_bundle(&template, 507, 0);
        assert_eq!(writer_record_count(&at_limit), 512);
        grimodex_core::narrative_nir1::validate_entity_relation_bundle(&at_limit)
            .expect("512 records are admitted");

        let mut payload = request(&db);
        payload.bundle = at_limit;
        let created = create_nir1_entity_relation_revision(&db, payload)
            .expect("the 512-record typed Revision is saved");
        let revision_id = created["revisionId"]
            .as_str()
            .expect("the 512-record Revision has an identity")
            .to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;
        let read = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(
            matches!(read, Nir1EntityRelationRevisionRead::Available(_)),
            "the 512-record Revision must be readable by the A2 reader"
        );
        Ok(())
    }

    // proposal/7 RB-1: the counted limit still admits 6,291,456 B in the core
    // validator, and the writer then refuses the Revision, because the stored
    // payload (the counted strings plus the JSON around them) is over the same
    // number. Nothing is written.
    #[test]
    fn typed_writer_refuses_the_counted_limit_because_the_stored_payload_is_larger(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let template = request(&db).bundle;
        let base = writer_input_bytes(&bounded_writer_bundle(&template, 507, 0));
        let at_limit = bounded_writer_bundle(&template, 507, MAX_GRAPH_INPUT_BYTES - base);
        assert_eq!(writer_record_count(&at_limit), 512);
        assert_eq!(writer_input_bytes(&at_limit), MAX_GRAPH_INPUT_BYTES);
        grimodex_core::narrative_nir1::validate_entity_relation_bundle(&at_limit)
            .expect("512 records at the exact counted limit pass the counted check");
        let before = writer_table_counts(&db)?;

        let mut payload = request(&db);
        payload.bundle = at_limit;
        let error = create_nir1_entity_relation_revision(&db, payload)
            .expect_err("the counted limit leaves a stored payload over the limit");
        assert!(
            error
                .to_string()
                .contains("NIR1_ENTITY_RELATION_STORED_PAYLOAD_LIMIT"),
            "{error}"
        );
        assert_eq!(writer_table_counts(&db)?, before);
        Ok(())
    }

    // proposal/6 RB-1 (G-1): 513 records, or one counted byte over the limit,
    // is refused with a typed error. The refused call leaves every table and
    // the existing typed Revision unchanged.
    #[test]
    fn typed_writer_refuses_over_limit_revisions_without_partial_rows() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let template = request(&db).bundle;
        let existing = create_nir1_entity_relation_revision(&db, request(&db))?;
        let existing_id = existing["revisionId"].as_str().unwrap().to_owned();
        let existing_payload = writer_stored_payload(&db, &existing_id)?;
        let before = writer_table_counts(&db)?;

        let over_records = bounded_writer_bundle(&template, 508, 0);
        assert_eq!(writer_record_count(&over_records), 513);
        let mut payload = request(&db);
        payload.bundle = over_records;
        let error = create_nir1_entity_relation_revision(&db, payload)
            .expect_err("513 records must not be saved");
        assert!(
            error
                .to_string()
                .contains("NIR1_ENTITY_RELATION_INPUT_INVALID"),
            "{error}"
        );
        assert!(
            error.to_string().contains("exceeds the request envelope"),
            "{error}"
        );

        let base = writer_input_bytes(&bounded_writer_bundle(&template, 507, 0));
        let over_bytes = bounded_writer_bundle(&template, 507, MAX_GRAPH_INPUT_BYTES - base + 1);
        assert_eq!(writer_record_count(&over_bytes), 512);
        assert_eq!(writer_input_bytes(&over_bytes), MAX_GRAPH_INPUT_BYTES + 1);
        let mut payload = request(&db);
        payload.bundle = over_bytes;
        let error = create_nir1_entity_relation_revision(&db, payload)
            .expect_err("one counted byte over the input limit must not be saved");
        assert!(
            error
                .to_string()
                .contains("NIR1_ENTITY_RELATION_INPUT_INVALID"),
            "{error}"
        );
        assert!(
            error
                .to_string()
                .contains("graph input exceeds the request memory envelope"),
            "{error}"
        );

        assert_eq!(
            writer_table_counts(&db)?,
            before,
            "a refused writer call leaves no partial rows"
        );
        assert_eq!(writer_stored_payload(&db, &existing_id)?, existing_payload);
        db.with_conn(|conn| {
            assert!(conn.is_autocommit(), "a refused writer call must roll back");
            Ok(())
        })?;
        Ok(())
    }

    /// The `payload_json` the writer would store for `bundle`: the writer
    /// replaces the Revision identity with a 36-byte UUID, so a 36-byte stand-in
    /// has the same length.
    fn stored_payload_len(bundle: &EntityRelationBundle) -> anyhow::Result<usize> {
        let mut bundle = bundle.clone();
        bundle.revision_id = "r".repeat(36);
        let payload = StoredNir1EntityRelationPayload {
            schema_version: 1,
            kind: NIR1_ENTITY_RELATION_PROPOSAL_KIND.into(),
            producer: ENTITY_RELATION_PRODUCER.into(),
            project_id: bundle.project_id.clone(),
            revision_id: bundle.revision_id.clone(),
            bundle,
        };
        Ok(serde_json::to_string(&serde_json::to_value(&payload)?)?.len())
    }

    /// The `reconciliation_envelope_json` the writer would store for `bundle`
    /// under `run_id`, built by the writer's own functions.
    fn stored_envelope_len(
        db: &crate::Database,
        run_id: &str,
        bundle: &EntityRelationBundle,
    ) -> anyhow::Result<usize> {
        let mut bundle = bundle.clone();
        bundle.revision_id = "r".repeat(36);
        let payload = StoredNir1EntityRelationPayload {
            schema_version: 1,
            kind: NIR1_ENTITY_RELATION_PROPOSAL_KIND.into(),
            producer: ENTITY_RELATION_PRODUCER.into(),
            project_id: bundle.project_id.clone(),
            revision_id: bundle.revision_id.clone(),
            bundle: bundle.clone(),
        };
        let payload_value = serde_json::to_value(&payload)?;
        let bundle_digest = canonical_json_digest(&serde_json::to_value(&bundle)?)?;
        db.with_conn(|conn| {
            let authority = validate_live_sources(conn, "default-project", &bundle, None)?;
            let material = build_typed_material_basis(
                conn,
                "default-project",
                &bundle,
                &authority,
                "2026-10-18T00:00:00.000Z",
            )?;
            let envelope = build_typed_envelope(
                run_id,
                &bundle.revision_id,
                &payload_value,
                &bundle_digest,
                &material,
                &super::typed_component_contract_digest(super::TYPED_MATERIAL_CONTRACT_VERSION)?,
            )?;
            Ok(canonical_json_string(&envelope)?.len())
        })
    }

    /// Grows Alice's label by `padding` bytes, and her Codex name with it (the
    /// writer requires the label to equal the live name). The label is in the
    /// stored payload and nowhere in the envelope, and every padding byte is
    /// counted once.
    fn pad_alice_label(
        db: &crate::Database,
        bundle: &mut EntityRelationBundle,
        padding: usize,
    ) -> anyhow::Result<()> {
        bundle.entities[0].label.push_str(&"p".repeat(padding));
        let (label, entity_id) = (
            bundle.entities[0].label.clone(),
            bundle.entities[0].entity_id.clone(),
        );
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET name = ?1 WHERE id = ?2",
                params![label, entity_id],
            )?;
            Ok(())
        })
    }

    /// A run identity and a bundle whose stored envelope is exactly `target`
    /// bytes. The padded Evidence identifier is stored twice in the envelope
    /// (the Evidence reference and the dependency identifier), so a padding step
    /// moves the envelope by two; the run identity, stored once and outside the
    /// payload, fixes the parity.
    pub(crate) fn envelope_bundle_of(
        db: &crate::Database,
        template: &EntityRelationBundle,
        target: usize,
    ) -> anyhow::Result<(String, EntityRelationBundle)> {
        create_typed_run(db, "nir1-runx")?;
        for run_id in ["nir1-run", "nir1-runx"] {
            let base = stored_envelope_len(db, run_id, &bounded_writer_bundle(template, 2, 0))?;
            let stepped =
                stored_envelope_len(db, run_id, &bounded_writer_bundle(template, 2, 1000))?;
            assert_eq!(
                stepped - base,
                2000,
                "an Evidence identifier is stored twice"
            );
            if (target - base).is_multiple_of(2) {
                let bundle = bounded_writer_bundle(template, 2, (target - base) / 2);
                assert_eq!(stored_envelope_len(db, run_id, &bundle)?, target);
                return Ok((run_id.to_owned(), bundle));
            }
        }
        anyhow::bail!("no run identity reaches an envelope of {target} B")
    }

    fn stored_lengths(db: &crate::Database, revision_id: &str) -> anyhow::Result<(i64, i64)> {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT octet_length(payload_json), octet_length(reconciliation_envelope_json)
                   FROM narrative_proposal_revisions WHERE id = ?1",
                [revision_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        })
    }

    // proposal/7 RB-1 (C1): a stored payload one byte over 6,291,456 B is not
    // saved, although the counted bytes and records are inside their limits.
    // The refused call leaves every table and the existing Revision unchanged.
    #[test]
    fn writer_rejects_a_stored_payload_over_6291456_bytes() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let existing = create_nir1_entity_relation_revision(&db, request(&db))?;
        let existing_id = existing["revisionId"].as_str().unwrap().to_owned();
        let existing_payload = writer_stored_payload(&db, &existing_id)?;

        let mut bundle = request(&db).bundle;
        let base = stored_payload_len(&bundle)?;
        pad_alice_label(&db, &mut bundle, MAX_GRAPH_INPUT_BYTES + 1 - base)?;
        assert_eq!(stored_payload_len(&bundle)?, MAX_GRAPH_INPUT_BYTES + 1);
        assert!(writer_input_bytes(&bundle) <= MAX_GRAPH_INPUT_BYTES);
        assert!(writer_record_count(&bundle) <= 512);
        let before = writer_table_counts(&db)?;

        let mut payload = request(&db);
        payload.bundle = bundle;
        let error = create_nir1_entity_relation_revision(&db, payload)
            .expect_err("a stored payload over the limit must not be saved");
        assert!(
            error
                .to_string()
                .contains("NIR1_ENTITY_RELATION_STORED_PAYLOAD_LIMIT"),
            "{error}"
        );
        assert_eq!(writer_table_counts(&db)?, before, "no partial rows");
        assert_eq!(writer_stored_payload(&db, &existing_id)?, existing_payload);
        db.with_conn(|conn| {
            assert!(conn.is_autocommit(), "a refused writer call must roll back");
            Ok(())
        })?;
        Ok(())
    }

    // proposal/7 RB-1 (C1): a stored envelope one byte over 6,291,456 B is not
    // saved. The payload of this shape is about half the limit.
    #[test]
    fn writer_rejects_a_stored_envelope_over_6291456_bytes() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let existing = create_nir1_entity_relation_revision(&db, request(&db))?;
        let existing_id = existing["revisionId"].as_str().unwrap().to_owned();
        let existing_payload = writer_stored_payload(&db, &existing_id)?;

        let template = request(&db).bundle;
        let (run_id, bundle) = envelope_bundle_of(&db, &template, MAX_GRAPH_INPUT_BYTES + 1)?;
        assert!(stored_payload_len(&bundle)? <= MAX_GRAPH_INPUT_BYTES);
        assert!(writer_input_bytes(&bundle) <= MAX_GRAPH_INPUT_BYTES);
        let before = writer_table_counts(&db)?;

        let mut payload = request_for_run(&db, &run_id, "nir1:review:envelope-over");
        payload.bundle = bundle;
        let error = create_nir1_entity_relation_revision(&db, payload)
            .expect_err("a stored envelope over the limit must not be saved");
        assert!(
            error
                .to_string()
                .contains("NIR1_ENTITY_RELATION_STORED_ENVELOPE_LIMIT"),
            "{error}"
        );
        assert_eq!(writer_table_counts(&db)?, before, "no partial rows");
        assert_eq!(writer_stored_payload(&db, &existing_id)?, existing_payload);
        db.with_conn(|conn| {
            assert!(conn.is_autocommit(), "a refused writer call must roll back");
            Ok(())
        })?;
        Ok(())
    }

    // proposal/7 RB-1 (C2): a Revision whose stored payload and stored envelope
    // are each exactly 6,291,456 B is saved, and the A2 reader reads it.
    #[test]
    fn writer_stores_a_payload_and_envelope_at_exactly_6291456_bytes() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let template = request(&db).bundle;
        let (run_id, mut bundle) = envelope_bundle_of(&db, &template, MAX_GRAPH_INPUT_BYTES)?;
        let base = stored_payload_len(&bundle)?;
        assert!(base <= MAX_GRAPH_INPUT_BYTES);
        pad_alice_label(&db, &mut bundle, MAX_GRAPH_INPUT_BYTES - base)?;
        assert_eq!(stored_payload_len(&bundle)?, MAX_GRAPH_INPUT_BYTES);
        assert_eq!(
            stored_envelope_len(&db, &run_id, &bundle)?,
            MAX_GRAPH_INPUT_BYTES,
            "the label is not in the envelope"
        );
        assert!(writer_input_bytes(&bundle) <= MAX_GRAPH_INPUT_BYTES);

        let mut payload = request_for_run(&db, &run_id, "nir1:review:exact");
        payload.bundle = bundle;
        let created = create_nir1_entity_relation_revision(&db, payload)
            .expect("a payload and envelope of exactly the limit are saved");
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        assert_eq!(
            stored_lengths(&db, &revision_id)?,
            (
                i64::try_from(MAX_GRAPH_INPUT_BYTES)?,
                i64::try_from(MAX_GRAPH_INPUT_BYTES)?
            )
        );
        approve_typed_revision(&db, &run_id, &created)?;
        let read = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(
            matches!(read, Nir1EntityRelationRevisionRead::Available(_)),
            "the exact-limit Revision must be readable by the A2 reader"
        );
        Ok(())
    }

    #[test]
    fn generic_revision_append_cannot_mutate_a_typed_revision() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let error = narrative_extraction_append_revision(
            &db,
            AppendRevisionPayload {
                run_id: "nir1-run".into(),
                project_id: "default-project".into(),
                proposal_id: created["proposalId"].as_str().unwrap().into(),
                payload_json: json!({"kind":"mutation"}),
                reconciliation_envelope: None,
                inherit_reconciliation_envelope: None,
                expected_current_revision_id: created["revisionId"].as_str().unwrap().into(),
                created_by: None,
            },
        )
        .expect_err("typed revision is immutable");
        assert!(error
            .to_string()
            .contains("NIR1_ENTITY_RELATION_REVISION_IMMUTABLE"));
        Ok(())
    }

    #[test]
    fn generic_proposal_writer_cannot_create_the_reserved_typed_set() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        let error = narrative_extraction_save_proposal_set(
            &db,
            SaveProposalSetPayload {
                run_id: "nir1-run".into(),
                project_id: "default-project".into(),
                proposal_set_id: None,
                set_kind: NIR1_ENTITY_RELATION_SET_KIND.into(),
                summary_json: None,
                proposals: vec![],
            },
        )
        .expect_err("reserved typed set must use the Native adapter");
        assert!(error
            .to_string()
            .contains("NIR1_ENTITY_RELATION_TYPED_ADAPTER_REQUIRED"));
        Ok(())
    }

    #[test]
    fn typed_revision_binds_entity_type_to_the_live_codex_object() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let mut payload = request(&db);
        payload.bundle.entities[0].entity_type = "location".into();
        let error = create_nir1_entity_relation_revision(&db, payload)
            .expect_err("typed Entity type must match the live Codex object");
        assert!(error.to_string().contains("NIR1_ENTITY_TYPE_STALE"));
        Ok(())
    }

    #[test]
    fn typed_revision_rejects_a_quote_that_is_not_in_the_live_codex_text() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let mut payload = request(&db);
        payload.bundle.entities[0].evidence[0].quote = "Zebra".into();
        let error = create_nir1_entity_relation_revision(&db, payload)
            .expect_err("current source identity must not authorize a fabricated quote");
        assert!(error
            .to_string()
            .contains("NIR1_ENTITY_EVIDENCE_ANCHOR_MISMATCH"));
        Ok(())
    }

    fn codex_summary_prepare_request() -> Nir1EntityRelationRevisionPrepareRequest {
        Nir1EntityRelationRevisionPrepareRequest {
            project_id: "default-project".into(),
            scene_id: "nir1".into(),
            proposal_key: None,
            entity_ids: vec!["nir1-alice".into()],
            relation_ids: vec![],
        }
    }

    fn set_evidence_test_summary(conn: &rusqlite::Connection, summary: &str) -> anyhow::Result<()> {
        conn.execute(
            "UPDATE codex_entries SET summary = ?1 WHERE id = 'nir1-alice'",
            [summary],
        )?;
        Ok(())
    }

    #[test]
    fn codex_summary_evidence_round_trips_plain_and_document_as_utf16() -> anyhow::Result<()> {
        use grimodex_core::summary_document::summary_doc_from_plain;

        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let request = codex_summary_prepare_request();
        let plain = " テストの概要😀\n次の段落 ";
        db.with_conn(|conn| {
            for stored in [plain, &summary_doc_from_plain(plain)] {
                set_evidence_test_summary(conn, stored)?;
                let bundle = super::build_live_typed_bundle(conn, &request)?;
                let evidence = &bundle.entities[0].evidence[0];
                assert_eq!(evidence.quote, plain);
                assert_eq!(evidence.start_utf16, 0);
                assert_eq!(evidence.end_utf16, plain.encode_utf16().count());
                super::validate_live_sources(conn, &request.project_id, &bundle, None)?;
            }
            Ok(())
        })
    }

    #[test]
    fn codex_summary_evidence_uses_name_for_an_empty_document() -> anyhow::Result<()> {
        use grimodex_core::summary_document::summary_doc_from_plain;

        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let request = codex_summary_prepare_request();
        db.with_conn(|conn| {
            set_evidence_test_summary(conn, &summary_doc_from_plain(""))?;
            let bundle = super::build_live_typed_bundle(conn, &request)?;
            let evidence = &bundle.entities[0].evidence[0];
            assert_eq!(evidence.quote, "Alice");
            assert_eq!((evidence.start_utf16, evidence.end_utf16), (0, 5));
            super::validate_live_sources(conn, &request.project_id, &bundle, None)?;
            Ok(())
        })
    }

    #[test]
    fn codex_summary_evidence_rejects_raw_document_quote() -> anyhow::Result<()> {
        use grimodex_core::summary_document::summary_doc_from_plain;

        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let request = codex_summary_prepare_request();
        db.with_conn(|conn| {
            let document = summary_doc_from_plain("テストの概要");
            set_evidence_test_summary(conn, &document)?;
            let mut bundle = super::build_live_typed_bundle(conn, &request)?;
            let evidence = &mut bundle.entities[0].evidence[0];
            evidence.end_utf16 = document.encode_utf16().count();
            evidence.quote = document;
            let error = super::validate_live_sources(conn, &request.project_id, &bundle, None)
                .map(|_| ())
                .expect_err("the stored document is not canonical evidence");
            assert!(error
                .to_string()
                .contains("NIR1_ENTITY_EVIDENCE_ANCHOR_MISMATCH"));
            Ok(())
        })
    }

    #[test]
    fn codex_summary_evidence_excludes_hidden_and_suppressed_documents() -> anyhow::Result<()> {
        use grimodex_core::summary_document::summary_doc_from_plain;

        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let request = codex_summary_prepare_request();
        let plain = "テストの概要";
        db.with_conn(|conn| {
            set_evidence_test_summary(conn, &summary_doc_from_plain(plain))?;
            let visible_bundle = super::build_live_typed_bundle(conn, &request)?;
            super::validate_live_sources(conn, &request.project_id, &visible_bundle, None)?;
            for mode in ["hidden", "suppress"] {
                conn.execute(
                    "UPDATE codex_entries SET context_mode = ?1 WHERE id = 'nir1-alice'",
                    [mode],
                )?;
                let prepare_error = super::build_live_typed_bundle(conn, &request)
                    .expect_err("non-visible summary must not be prepared");
                assert!(prepare_error
                    .to_string()
                    .contains("NIR1_ENTITY_RELATION_PREPARE_ENTITY_MISSING"));
                let verify_error =
                    super::validate_live_sources(conn, &request.project_id, &visible_bundle, None)
                        .map(|_| ())
                        .expect_err("evidence prepared while visible must not verify");
                assert!(verify_error
                    .to_string()
                    .contains("NIR1_ENTITY_SOURCE_MISSING"));
            }
            assert_eq!(visible_bundle.entities[0].evidence[0].quote, plain);
            Ok(())
        })
    }

    #[test]
    fn typed_revision_accepts_nonzero_utf16_evidence_after_a_surrogate_prefix() -> anyhow::Result<()>
    {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries SET summary = ?1 WHERE id = 'nir1-alice'",
                ["😀Alice waits"],
            )?;
            Ok(())
        })?;

        let mut payload = request(&db);
        payload.bundle.entities[0].evidence[0].start_utf16 = 2;
        payload.bundle.entities[0].evidence[0].end_utf16 = 7;
        payload.bundle.entities[0].evidence[0].quote = "Alice".into();
        create_nir1_entity_relation_revision(&db, payload)
            .expect("an exact non-zero UTF-16 source range must be accepted");
        Ok(())
    }

    #[test]
    fn typed_revision_rejects_unknown_and_stale_scope_bindings() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;

        let mut unknown_scope = request(&db);
        unknown_scope.bundle.entities[0].scope.reading = ScopeValue::Exact {
            value: "scene:not-live".into(),
        };
        let error = create_nir1_entity_relation_revision(&db, unknown_scope)
            .expect_err("unknown Scope references must not be persisted");
        assert!(error
            .to_string()
            .contains("NIR1_SCOPE_REFERENCE_UNAVAILABLE"));

        let mut stale_scope = request(&db);
        stale_scope.bundle.entities[0].scope.authority_revision =
            format!("sha256:{}", "a".repeat(64));
        let error = create_nir1_entity_relation_revision(&db, stale_scope)
            .expect_err("Scope revision must be bound to the live authority");
        assert!(error.to_string().contains("NIR1_SCOPE_AUTHORITY_STALE"));
        Ok(())
    }

    /// Change one Scene field through the real tree writer (it appends the
    /// Scope event and advances the Scope generation exactly as production does).
    fn patch_scene_field(
        db: &crate::Database,
        scene_id: &str,
        tag: &str,
        field: &str,
        value: serde_json::Value,
    ) -> anyhow::Result<()> {
        let mut patch = serde_json::Map::new();
        patch.insert(field.to_owned(), value);
        tree_node_patch(
            db,
            TreeNodePatchPayload {
                project_id: "default-project".into(),
                request_id: format!("x13-patch-{tag}-request"),
                session_id: "x13-patch-session".into(),
                event_uid: format!("x13-patch-{tag}-event"),
                node_id: scene_id.into(),
                patch,
                base_version: None,
                bump_version: true,
                updated_at: "2026-10-17T02:00:00.000Z".into(),
                change_event: None,
                timelapse_doc_step_coverage: None,
                origin: NarrativeChangeOrigin::Human,
                original_transaction_id: None,
                undo_journal_id: None,
                source_domain: None,
                op_type: None,
                canonical_payload: None,
            },
        )?;
        Ok(())
    }

    fn approved_revision(db: &crate::Database) -> anyhow::Result<String> {
        let created = create_nir1_entity_relation_revision(db, request(db))?;
        approve_typed_revision(db, "nir1-run", &created)?;
        Ok(created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
            .to_owned())
    }

    fn a2_reason(db: &crate::Database, revision_id: &str) -> anyhow::Result<Option<String>> {
        Ok(
            match db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision(conn, "default-project", revision_id)
            })? {
                Nir1EntityRelationRevisionRead::Available(_) => None,
                Nir1EntityRelationRevisionRead::Unavailable { reason } => Some(reason),
            },
        )
    }

    #[test]
    fn typed_revision_reopen_is_invalidated_by_scope_authority_change() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let revision_id = approved_revision(&db)?;
        assert_eq!(a2_reason(&db, &revision_id)?, None);
        // The real writer for the anchor's story key: the anchor's Scope
        // generation advances, so its projection (and the Revision) moves.
        patch_scene_field(
            &db,
            "nir1",
            "anchor-story",
            "storyTimeOrder",
            json!("story-nir1"),
        )?;
        assert_eq!(
            a2_reason(&db, &revision_id)?.as_deref(),
            Some("source-revision-changed")
        );
        Ok(())
    }

    /// Test 16 (other direction): another Scene's story key, and a Scene that
    /// is not the anchor at all, leave the version 2 Revision available.
    #[test]
    fn x13_other_scene_story_change_keeps_v2_revision() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;
        let revision_id = approved_revision(&db)?;
        let project_before = db.with_read_transaction(|conn| {
            Ok(load_live_project_scope_authority(
                conn,
                "default-project",
                "project:scope-authority:default-project",
            )?
            .source
            .revision_token)
        })?;
        let projection_before =
            scene_scope_projection_token_for_test(&db, "default-project", "nir1")?;
        patch_scene_field(
            &db,
            "a3-future",
            "other-story",
            "storyTimeOrder",
            json!("story-other"),
        )?;
        let project_after = db.with_read_transaction(|conn| {
            Ok(load_live_project_scope_authority(
                conn,
                "default-project",
                "project:scope-authority:default-project",
            )?
            .source
            .revision_token)
        })?;
        assert_ne!(
            project_before, project_after,
            "the project token does move for another Scene's story key"
        );
        assert_eq!(
            projection_before,
            scene_scope_projection_token_for_test(&db, "default-project", "nir1")?
        );
        assert_eq!(a2_reason(&db, &revision_id)?, None);
        Ok(())
    }

    /// Test only: seal a Revision under the superseded version 1 contract
    /// (the whole project Scope authority as the Scope Source). Production has
    /// no writer or checker for it; this exists to prove the reader refuses it.
    pub(crate) fn create_version_one_revision_for_test(
        db: &crate::Database,
        request: Nir1EntityRelationRevisionRequest,
    ) -> anyhow::Result<serde_json::Value> {
        fn build_version_one_material(
            conn: &rusqlite::Connection,
            project_id: &str,
            bundle: &EntityRelationBundle,
            scope: &super::LiveScope<'_>,
            observed_at: &str,
        ) -> anyhow::Result<super::MaterialBasis> {
            let source = &scope.authority().source;
            let source_basis = super::typed_source_basis(bundle, observed_at, |rows| {
                rows.push(super::MaterialSourceBasisEntry {
                    source_kind: "project-scope-authority".into(),
                    source_key: source.source_key.clone(),
                    revision_token: source.revision_token.clone(),
                    revision_observed_at: Some(observed_at.into()),
                });
            });
            super::assemble_typed_material(
                conn,
                bundle,
                source_basis,
                vec![(
                    format!("nir1:scope:{project_id}"),
                    source.source_key.clone(),
                )],
                super::TYPED_MATERIAL_CONTRACT_LEGACY_VERSION,
            )
        }
        db.with_conn_mut(|conn| {
            super::with_immediate_transaction(conn, |conn| {
                super::create_in_tx_with(
                    conn,
                    request,
                    build_version_one_material,
                    &super::typed_component_contract_digest(
                        super::TYPED_MATERIAL_CONTRACT_LEGACY_VERSION,
                    )?,
                )
            })
        })
    }

    /// Every durable row of one Revision that the reader must never rewrite.
    fn revision_rows_snapshot(
        db: &crate::Database,
        revision_id: &str,
    ) -> anyhow::Result<Vec<Option<String>>> {
        db.with_read_transaction(|conn| {
            [
                "SELECT payload_json || char(10) || COALESCE(reconciliation_envelope_json, '')
                        || char(10) || COALESCE(reconciliation_envelope_digest, '')
                   FROM narrative_proposal_revisions WHERE id = ?1",
                "SELECT group_concat(ordinal || source_kind || source_key || revision_token
                                     || COALESCE(observed_at, ''), char(10))
                   FROM (SELECT * FROM narrative_revision_source_basis
                          WHERE revision_id = ?1 ORDER BY ordinal)",
                "SELECT group_concat(id || source_object_identity || read_set_json, char(10))
                   FROM (SELECT * FROM narrative_dependency_edges
                          WHERE consumer_kind = 'proposal-revision' AND consumer_key = ?1
                          ORDER BY source_object_identity)",
                "SELECT group_concat(source_object_identity || dependency_role || selector_json,
                                     char(10))
                   FROM (SELECT * FROM narrative_dependency_declaration_entries
                          WHERE declaration_set_id = (
                                SELECT active_declaration_set_id
                                  FROM narrative_dependency_declaration_heads
                                 WHERE project_id = 'default-project'
                                   AND consumer_kind = 'proposal-revision'
                                   AND consumer_key = ?1)
                          ORDER BY source_object_identity, dependency_role)",
                "SELECT group_concat(id || decision || created_at || actor_id, char(10))
                   FROM (SELECT * FROM narrative_proposal_decisions
                          WHERE revision_id = ?1 ORDER BY id)",
            ]
            .into_iter()
            .map(|sql| {
                Ok(conn.query_row(sql, [revision_id], |row| row.get::<_, Option<String>>(0))?)
            })
            .collect()
        })
    }

    fn rewrite_envelope(
        db: &crate::Database,
        revision_id: &str,
        mutate: impl FnOnce(&mut serde_json::Value),
    ) -> anyhow::Result<()> {
        db.with_conn(|conn| {
            let stored: String = conn.query_row(
                "SELECT reconciliation_envelope_json FROM narrative_proposal_revisions
                  WHERE id = ?1",
                [revision_id],
                |row| row.get(0),
            )?;
            let mut value: serde_json::Value = serde_json::from_str(&stored)?;
            mutate(&mut value);
            // Keep the forged material internally consistent so that only the
            // contract declarations are what the reader can object to.
            let material = &mut value["effectiveMaterialBasis"];
            material["dependencySetDigest"] = json!(grimodex_core::canonical_json_digest(
                &material["dependencySet"]
            )?);
            material["materialBasisDigest"] =
                json!(grimodex_core::canonical_json_digest(&json!({
                    "sourceBasis": material["sourceBasis"],
                    "evidenceSet": material["evidenceSet"],
                    "dependencySet": material["dependencySet"],
                }))?);
            // A sealed envelope is immutable. The test lifts that guard on its
            // own throwaway database to forge the stored material.
            conn.execute_batch("DROP TRIGGER narrative_revision_envelope_immutable_update")?;
            conn.execute(
                "UPDATE narrative_proposal_revisions
                    SET reconciliation_envelope_json = ?1, reconciliation_envelope_digest = ?2
                  WHERE id = ?3",
                params![
                    grimodex_core::canonical_json_string(&value)?,
                    grimodex_core::canonical_json_digest(&value)?,
                    revision_id
                ],
            )?;
            Ok(())
        })
    }

    /// Test 12: a version 1 Revision is read as unavailable by its contract and
    /// every row it owns stays byte for byte as it was written.
    #[test]
    fn x13_version_one_revision_is_unavailable_and_not_rewritten() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_version_one_revision_for_test(&db, request(&db))?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        // A draft (not yet decided) version 1 Revision is unavailable too.
        let draft = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision_current_for_revision(
                conn,
                "default-project",
                &revision_id,
            )
        })?;
        assert!(matches!(
            draft,
            Nir1EntityRelationRevisionCurrentRead::Unavailable { ref reason }
                if reason == "revision-material-contract-superseded"
        ));
        approve_typed_revision(&db, "nir1-run", &created)?;
        let before = revision_rows_snapshot(&db, &revision_id)?;
        assert!(before.iter().all(Option::is_some), "{before:?}");

        assert_eq!(
            a2_reason(&db, &revision_id)?.as_deref(),
            Some("revision-material-contract-superseded")
        );
        let a3 = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", &revision_id, "nir1")
        })?;
        assert!(matches!(
            a3,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "revision-material-contract-superseded"
        ));
        // The project token moving does not matter and nothing re-checks it.
        patch_scene_field(
            &db,
            "nir1",
            "v1-anchor",
            "storyTimeOrder",
            json!("story-v1"),
        )?;
        run_incremental_freshness_cycle(&db)?;
        assert_eq!(
            a2_reason(&db, &revision_id)?.as_deref(),
            Some("revision-material-contract-superseded")
        );
        assert_eq!(before, revision_rows_snapshot(&db, &revision_id)?);
        Ok(())
    }

    /// Test 12: version 1 and version 2 declarations mixed in one basis, and a
    /// contract this build does not know, are unavailable and never repaired.
    #[test]
    fn x13_mixed_basis_is_unavailable() -> anyhow::Result<()> {
        for (case, expected) in [
            (
                "v2-with-project-scope-row",
                "revision-material-contract-mixed",
            ),
            ("id-one-selector-two", "revision-material-contract-mixed"),
            ("v1-with-projection-row", "revision-material-contract-mixed"),
            ("unknown-version", "revision-material-contract-unsupported"),
        ] {
            let db = current_schema_memory()?;
            seed_run_and_catalog(&db)?;
            let revision_id = approved_revision(&db)?;
            assert_eq!(a2_reason(&db, &revision_id)?, None, "{case}");
            let digest_v1 = super::typed_component_contract_digest("1")?;
            rewrite_envelope(&db, &revision_id, |envelope| {
                let material = &mut envelope["effectiveMaterialBasis"];
                match case {
                    "v2-with-project-scope-row" => {
                        material["sourceBasis"].as_array_mut().unwrap().push(json!({
                            "sourceKind": "project-scope-authority",
                            "sourceKey": "project:scope-authority:default-project",
                            "revisionToken": "sha256:legacy",
                            "revisionObservedAt": "2026-09-15T00:00:00.000Z",
                        }));
                    }
                    "id-one-selector-two" => {
                        for dependency in material["dependencySet"].as_array_mut().unwrap() {
                            if dependency["role"] == "component-contract" {
                                dependency["dependencyId"] = json!("nir1:component-contract:1");
                            }
                        }
                    }
                    "v1-with-projection-row" => {
                        for dependency in material["dependencySet"].as_array_mut().unwrap() {
                            if dependency["role"] == "component-contract" {
                                dependency["dependencyId"] = json!("nir1:component-contract:1");
                                dependency["selector"]["contractDigest"] = json!(digest_v1);
                            }
                        }
                        envelope["revisionBasis"]["componentContractDigest"] = json!(digest_v1);
                    }
                    _ => {
                        for dependency in material["dependencySet"].as_array_mut().unwrap() {
                            if dependency["role"] == "component-contract" {
                                dependency["dependencyId"] = json!("nir1:component-contract:3");
                            }
                        }
                    }
                }
            })?;
            let before = revision_rows_snapshot(&db, &revision_id)?;
            assert_eq!(
                a2_reason(&db, &revision_id)?.as_deref(),
                Some(expected),
                "{case}"
            );
            assert_eq!(before, revision_rows_snapshot(&db, &revision_id)?, "{case}");
        }
        Ok(())
    }

    /// Test 12: an unavailable version 1 Revision is replaced by preparing a
    /// new Revision and approving it explicitly; the old Decision stays.
    #[test]
    fn x13_unavailable_v1_can_be_replaced_by_a_new_prepare_and_approval() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_version_one_revision_for_test(&db, request(&db))?;
        let v1_id = created["revisionId"].as_str().unwrap().to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;
        let v1_before = revision_rows_snapshot(&db, &v1_id)?;
        assert_eq!(
            a2_reason(&db, &v1_id)?.as_deref(),
            Some("revision-material-contract-superseded")
        );

        let prepared = prepare_nir1_entity_relation_revision(
            &db,
            Nir1EntityRelationRevisionPrepareRequest {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                proposal_key: Some("nir1:review:replacement".into()),
                entity_ids: vec!["nir1-alice".into()],
                relation_ids: vec!["nir1-edge".into()],
            },
        )?;
        let run_id = prepared["runId"].as_str().unwrap().to_owned();
        let new_id = prepared["result"]["revisionId"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(new_id, v1_id);
        assert_eq!(
            a2_reason(&db, &new_id)?.as_deref(),
            Some("revision-not-human-approved")
        );
        approve_typed_revision(
            &db,
            &run_id,
            &json!({
                "proposalId": prepared["result"]["proposalId"],
                "revisionId": new_id,
            }),
        )?;
        assert_eq!(a2_reason(&db, &new_id)?, None);
        // The superseded Revision and its Decision are history, untouched.
        assert_eq!(v1_before, revision_rows_snapshot(&db, &v1_id)?);
        assert_eq!(
            a2_reason(&db, &v1_id)?.as_deref(),
            Some("revision-material-contract-superseded")
        );
        Ok(())
    }

    /// Test 13: nothing the caller names is a source of the Scope token. A
    /// token from anywhere but the live projection of the anchor, an anchor
    /// that is not a live Scene of this project, and a reading that is not an
    /// exact Scene are all refused by the writer.
    #[test]
    fn x13_forged_projection_inputs_are_rejected() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        let refused = |payload: Nir1EntityRelationRevisionRequest| -> String {
            create_nir1_entity_relation_revision(&db, payload)
                .expect_err("the forged Scope input must be refused")
                .to_string()
        };

        // Another token: invented, the project's own token, and another
        // Scene's projection token all differ from the anchor's projection.
        let project_token = db.with_read_transaction(|conn| {
            Ok(load_live_project_scope_authority(
                conn,
                "default-project",
                "project:scope-authority:default-project",
            )?
            .source
            .revision_token)
        })?;
        let other_scene =
            scene_scope_projection_token_for_test(&db, "default-project", "a3-source")?;
        for forged in [
            format!("sha256:{}", "a".repeat(64)),
            project_token,
            other_scene,
        ] {
            let mut payload = request(&db);
            payload.bundle.entities[0].scope.authority_revision = forged;
            assert!(refused(payload).contains("NIR1_SCOPE_AUTHORITY_STALE"));
        }

        // An anchor that is not a Scene of this project (never existed).
        let mut payload = request(&db);
        payload.bundle.entities[0].scope.reading = ScopeValue::Exact {
            value: "scene:not-live".into(),
        };
        assert!(refused(payload).contains("NIR1_SCOPE_REFERENCE_UNAVAILABLE"));

        // A project key is not a Scene; neither is a reading that is not exact.
        for reading in [
            ScopeValue::Exact {
                value: "project:scene:nir1".into(),
            },
            ScopeValue::Exact {
                value: "scene:".into(),
            },
            ScopeValue::Any {
                purpose: Some("nir1-review".into()),
            },
            ScopeValue::NotApplicable {
                reason: "review-input".into(),
            },
            ScopeValue::LegacyAbsent,
            ScopeValue::Unresolved,
        ] {
            let mut payload = request(&db);
            payload.bundle.entities[0].scope.reading = reading;
            let message = refused(payload);
            assert!(
                message.contains("NIR1_SCOPE_ANCHOR_INVALID")
                    || message.contains("NIR1_SCOPE_REFERENCE_UNAVAILABLE")
                    || message.contains("NIR1_ENTITY_RELATION_INPUT_INVALID"),
                "{message}"
            );
        }

        // A Scope outside the prepare shape binds a story key, a secret reveal
        // or a POV that the projection does not: the writer refuses each.
        type Reshape = fn(&mut ScopeBinding);
        let shapes: [(&str, Reshape); 4] = [
            ("story", |scope| {
                scope.story = ScopeValue::Exact {
                    value: "story:a3-future".into(),
                }
            }),
            ("auto", |scope| {
                scope.auto = ScopeValue::Exact {
                    value: "scene:a3-source".into(),
                }
            }),
            ("pov", |scope| scope.pov = Some("nir1-alice".into())),
            ("reveal", |scope| scope.reveal = "author".into()),
        ];
        for (field, reshape) in shapes {
            let mut payload = request(&db);
            for entity in &mut payload.bundle.entities {
                reshape(&mut entity.scope);
            }
            let message = refused(payload);
            assert!(
                message.contains("NIR1_SCOPE_SHAPE_UNSUPPORTED"),
                "{field}: {message}"
            );
        }

        // Another project: the projection resolver refuses the live read.
        let error = db.with_read_transaction(|conn| {
            let scope =
                super::LiveScope::from_read(load_live_project_scope_authority_with_scene_bindings(
                    conn,
                    "default-project",
                    "project:scope-authority:default-project",
                )?);
            // The memo of an anchor never answers for another project.
            scope.projection_token("default-project", "nir1")?;
            Ok(scope
                .projection_token("other-project", "nir1")
                .expect_err("a Scene of another project has no projection here")
                .to_string())
        })?;
        assert!(error.contains("NEX_SOURCE_PROJECT_MISMATCH"), "{error}");

        // The one valid anchor still creates; `reading:<id>` normalizes to the
        // same anchor and projection.
        let mut by_reading = request(&db);
        for entity in &mut by_reading.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "reading:nir1".into(),
            };
        }
        create_nir1_entity_relation_revision(&db, by_reading)?;
        Ok(())
    }

    /// The reader holds the same shape: a Revision whose Scope carries a POV
    /// (written only while the shape check stood aside) is unavailable, and
    /// its rows are not rewritten.
    #[test]
    fn x13_reader_declares_a_scope_outside_the_prepare_shape_unavailable() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;
        let created = {
            let _relaxed = super::tests_scope_shape::RelaxedScopeShape::hold();
            let mut payload = request(&db);
            for entity in &mut payload.bundle.entities {
                entity.scope.pov = Some("nir1-alice".into());
            }
            let created = create_nir1_entity_relation_revision(&db, payload)?;
            approve_typed_revision(&db, "nir1-run", &created)?;
            let revision_id = created["revisionId"].as_str().unwrap().to_owned();
            assert_eq!(a2_reason(&db, &revision_id)?, None);
            created
        };
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        let before = revision_rows_snapshot(&db, &revision_id)?;
        assert_eq!(
            a2_reason(&db, &revision_id)?.as_deref(),
            Some("source-revision-changed")
        );
        assert_eq!(revision_rows_snapshot(&db, &revision_id)?, before);
        Ok(())
    }

    /// A Revision whose Entities anchor to different Scenes binds one
    /// projection per anchor, and any one of them moving retires all of it.
    #[test]
    fn x13_multi_anchor_revision_binds_one_projection_per_anchor() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;
        let mut payload = request(&db);
        payload.bundle.entities[1].scope.reading = ScopeValue::Exact {
            value: "scene:a3-source".into(),
        };
        payload.bundle.entities[1].scope.authority_revision =
            scene_scope_projection_token_for_test(&db, "default-project", "a3-source")?;
        let created = create_nir1_entity_relation_revision(&db, payload)?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        assert_eq!(a2_reason(&db, &revision_id)?, None);
        let snapshot = revision_rows_snapshot(&db, &revision_id)?;
        let sources = snapshot[1].clone().unwrap();
        assert!(
            sources.contains("scene-scope-projection-v1project:scene-scope-projection:a3-source")
        );
        assert!(sources.contains("scene-scope-projection-v1project:scene-scope-projection:nir1"));
        assert!(!sources.contains("project-scope-authority"));
        // 2 Entities + 1 Relation + 2 anchors: one V1 edge per Source.
        let edges = snapshot[2].clone().unwrap();
        assert_eq!(edges.lines().count(), 5, "{edges}");

        // Moving the second anchor alone retires the whole Revision.
        patch_scene_field(
            &db,
            "a3-source",
            "second-anchor",
            "storyTimeOrder",
            json!("story-a"),
        )?;
        assert_eq!(
            a2_reason(&db, &revision_id)?.as_deref(),
            Some("source-revision-changed")
        );
        Ok(())
    }

    #[test]
    fn typed_reader_rederives_exact_source_edge_d1_and_evidence_sets() -> anyhow::Result<()> {
        for mutation in 0..5 {
            let db = current_schema_memory()?;
            seed_run_and_catalog(&db)?;
            let created = create_nir1_entity_relation_revision(&db, request(&db))?;
            let revision_id = created["revisionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
                .to_owned();
            approve_typed_revision(&db, "nir1-run", &created)?;

            db.with_conn(|conn| {
                match mutation {
                    // Missing source basis must not be repaired by the reader.
                    0 => {
                        conn.execute(
                            "DELETE FROM narrative_revision_source_basis
                              WHERE revision_id = ?1 AND source_key = 'codex:nir1-alice'",
                            [&revision_id],
                        )?;
                    }
                    // An extra source is also a different closure, even when
                    // the original source rows remain intact.
                    1 => {
                        conn.execute(
                            "INSERT OR REPLACE INTO narrative_revision_source_basis
                                (revision_id, ordinal, source_kind, source_key,
                                 revision_token, observed_at)
                             VALUES (?1, 99, 'codex-entry', 'codex:unexpected',
                                     'codex:unexpected@2026-09-12T00:00:00Z',
                                     '2026-09-15T00:00:00.000Z')",
                            [&revision_id],
                        )?;
                    }
                    // A different Source at the same ordinal cannot stand in
                    // for the declared Entity, even if its token looks valid.
                    2 => {
                        conn.execute(
                            "DELETE FROM narrative_revision_source_basis
                              WHERE revision_id = ?1 AND source_key = 'codex:nir1-alice'",
                            [&revision_id],
                        )?;
                        conn.execute(
                            "INSERT OR REPLACE INTO narrative_revision_source_basis
                                (revision_id, ordinal, source_kind, source_key,
                                 revision_token, observed_at)
                             VALUES (?1, 0, 'codex-entry', 'codex:unexpected',
                                     'codex:unexpected@2026-09-12T00:00:00Z',
                                     '2026-09-15T00:00:00.000Z')",
                            [&revision_id],
                        )?;
                    }
                    // The V1 closure is independently checked; dropping an
                    // Edge cannot be hidden by a still-fresh aggregate row.
                    3 => {
                        conn.execute(
                            "DELETE FROM narrative_dependency_edges
                              WHERE project_id = 'default-project'
                                AND consumer_kind = 'proposal-revision'
                                AND consumer_key = ?1
                                AND source_object_identity = 'codex:nir1-alice'",
                            [&revision_id],
                        )?;
                    }
                    // D1 is an independent sealed set. Removing one entry
                    // leaves the head present but makes the exact set fail.
                    4 => {
                        conn.execute(
                            "DELETE FROM narrative_dependency_declaration_entries
                              WHERE declaration_set_id = (
                                  SELECT active_declaration_set_id
                                    FROM narrative_dependency_declaration_heads
                                   WHERE project_id = 'default-project'
                                     AND consumer_kind = 'proposal-revision'
                                     AND consumer_key = ?1
                              )
                              AND source_object_identity = 'codex:nir1-alice'",
                            [&revision_id],
                        )?;
                    }
                    _ => unreachable!(),
                }
                Ok(())
            })?;

            let reopened = db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
            })?;
            assert!(
                matches!(
                    reopened,
                    Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                        if reason == "revision-material-authority-mismatch"
                ),
                "mutation {mutation} unexpectedly reopened as {reopened:?}"
            );
        }
        Ok(())
    }

    #[test]
    fn typed_reader_rejects_evidence_substitution_without_new_revision() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_revisions
                    SET payload_json = json_set(
                        payload_json,
                        '$.bundle.entities[0].evidence[0].quote',
                        'Bob'
                    )
                  WHERE id = ?1",
                [&revision_id],
            )?;
            Ok(())
        })?;
        let reopened = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(matches!(
            reopened,
            Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                if reason == "revision-payload-binding-invalid"
        ));
        Ok(())
    }

    #[test]
    fn typed_reader_invalidation_matrix_never_reuses_stale_approval() -> anyhow::Result<()> {
        for mutation in 0..4 {
            let db = current_schema_memory()?;
            seed_run_and_catalog(&db)?;
            let created = create_nir1_entity_relation_revision(&db, request(&db))?;
            let revision_id = created["revisionId"].as_str().unwrap().to_owned();
            approve_typed_revision(&db, "nir1-run", &created)?;

            let expected_reason = match mutation {
                // Evidence drift after save, without changing the source's
                // identity token, must still invalidate the cold reader.
                0 => {
                    db.with_conn(|conn| {
                        conn.execute(
                            "UPDATE codex_entries
                                SET summary = 'Alicia'
                              WHERE id = 'nir1-alice' AND project_id = 'default-project'",
                            [],
                        )?;
                        Ok::<_, anyhow::Error>(())
                    })?;
                    "source-revision-changed"
                }
                // Endpoint changes are Source changes for the Relation, not
                // merely a display/catalog update.
                1 => {
                    db.with_conn(|conn| {
                        conn.execute(
                            "UPDATE codex_relations
                                SET from_codex_id = 'nir1-bob'
                              WHERE id = 'nir1-edge' AND project_id = 'default-project'",
                            [],
                        )?;
                        Ok::<_, anyhow::Error>(())
                    })?;
                    "source-revision-changed"
                }
                // The old immutable Revision ceases to be current as soon as
                // its Proposal pointer is replaced.
                2 => {
                    db.with_conn(|conn| {
                        conn.execute(
                            "UPDATE narrative_proposals
                                SET current_revision_id = 'replacement-revision'
                              WHERE id = ?1",
                            params![created["proposalId"].as_str().unwrap()],
                        )?;
                        Ok::<_, anyhow::Error>(())
                    })?;
                    "revision-not-current"
                }
                // A human cancellation is a new explicit Decision and must
                // not leave the old approval usable.
                3 => {
                    narrative_extraction_append_human_decision(
                        &db,
                        AppendDecisionPayload {
                            run_id: "nir1-run".into(),
                            project_id: "default-project".into(),
                            proposal_id: created["proposalId"].as_str().unwrap().into(),
                            revision_id: revision_id.clone(),
                            decision: "rejected".into(),
                            decision_json: None,
                            created_by: Some("renderer-reviewer".into()),
                        },
                    )?;
                    "revision-not-human-approved"
                }
                _ => unreachable!(),
            };
            let reopened = db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
            })?;
            assert!(
                matches!(
                    reopened,
                    Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                        if reason == expected_reason
                ),
                "mutation {mutation} expected {expected_reason}, got {reopened:?}"
            );
        }
        Ok(())
    }

    #[test]
    fn typed_revision_keeps_all_evidence_but_deduplicates_d1_whole_source_declarations(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let mut request = request(&db);
        request.bundle.entities[0].evidence.push(EvidenceInput {
            evidence_id: "nir1-evidence-alice-second".into(),
            source_ref: "codex:nir1-alice".into(),
            start_utf16: 0,
            end_utf16: 5,
            quote: "Alice".into(),
        });
        let created = create_nir1_entity_relation_revision(&db, request)?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;

        let (source_count, d1_count, evidence_count) = db.with_conn(|conn| {
            Ok::<_, anyhow::Error>((
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_revision_source_basis
                      WHERE revision_id = ?1",
                    [&revision_id],
                    |row| row.get::<_, i64>(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_dependency_declaration_entries
                      WHERE declaration_set_id = (
                          SELECT active_declaration_set_id
                            FROM narrative_dependency_declaration_heads
                           WHERE project_id = 'default-project'
                             AND consumer_kind = 'proposal-revision'
                             AND consumer_key = ?1
                      )",
                    [&revision_id],
                    |row| row.get::<_, i64>(0),
                )?,
                conn.query_row(
                    "SELECT json_array_length(json_extract(payload_json,
                             '$.bundle.entities[0].evidence'))
                       FROM narrative_proposal_revisions
                      WHERE id = ?1",
                    [&revision_id],
                    |row| row.get::<_, i64>(0),
                )?,
            ))
        })?;
        assert_eq!(
            source_count, 4,
            "source identity closure stays deduplicated"
        );
        assert_eq!(d1_count, 7, "one D1 declaration per Source/role/selector");
        assert_eq!(
            evidence_count, 2,
            "all Evidence remains in the typed payload"
        );

        let reopened = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        match reopened {
            Nir1EntityRelationRevisionRead::Available(result) => {
                assert_eq!(result.bundle.entities[0].evidence.len(), 2);
                assert_eq!(result.material_basis.evidence_set.len(), 3);
            }
            Nir1EntityRelationRevisionRead::Unavailable { reason } => {
                anyhow::bail!("deduplicated D1 typed revision unavailable: {reason}")
            }
        }
        Ok(())
    }

    #[test]
    fn restore_epoch_invalidates_old_typed_revision_until_new_revision_and_decision(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let old = create_nir1_entity_relation_revision(&db, request(&db))?;
        let old_revision_id = old["revisionId"].as_str().unwrap().to_owned();
        approve_typed_revision(&db, "nir1-run", &old)?;

        let restore_epoch = db.with_conn(|conn| {
            super::super::semantic_epoch::create_epoch_in_tx(
                conn,
                "default-project",
                "restore",
                Some("restore-event-nir1"),
            )
        })?;
        // Rebuild the old V1 Freshness row in the new Epoch to model the
        // tempting but forbidden recovery shortcut. The old Run remains
        // stamped with the pre-restore Epoch, so the typed reader must still
        // reject it.
        db.with_conn_mut(|conn| {
            let edges = super::find_edges_by_consumer(
                conn,
                "default-project",
                "proposal-revision",
                &old_revision_id,
            )?;
            let observations = edges
                .iter()
                .map(|edge| {
                    Ok((
                        edge.id.clone(),
                        super::evaluate_typed_edge(conn, "default-project", edge, None)?,
                    ))
                })
                .collect::<anyhow::Result<Vec<_>>>()?;
            super::super::task_leases::with_immediate_transaction(conn, |conn| {
                super::publish_complete_runless_freshness_in_tx(
                    conn,
                    "default-project",
                    "proposal-revision",
                    &old_revision_id,
                    &observations,
                    &restore_epoch,
                    "2026-09-15T00:00:01.000Z",
                )?;
                Ok(())
            })
        })?;
        let old_after_restore = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &old_revision_id)
        })?;
        assert!(matches!(
            old_after_restore,
            Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                if reason == "revision-restore-invalidated"
        ));

        let new_run_id = "nir1-run-after-restore";
        create_typed_run(&db, new_run_id)?;
        let new = create_nir1_entity_relation_revision(
            &db,
            request_for_run(&db, new_run_id, "nir1:review:after-restore"),
        )?;
        let new_revision_id = new["revisionId"].as_str().unwrap().to_owned();
        let before_new_decision = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &new_revision_id)
        })?;
        assert!(matches!(
            before_new_decision,
            Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                if reason == "revision-not-human-approved"
        ));
        approve_typed_revision(&db, new_run_id, &new)?;
        let new_after_approval = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &new_revision_id)
        })?;
        assert!(matches!(
            new_after_approval,
            Nir1EntityRelationRevisionRead::Available(_)
        ));
        Ok(())
    }

    #[test]
    fn generic_review_bundle_does_not_publish_typed_evidence() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let error = super::super::repository::get_run_review_bundle(
            &db,
            "nir1-run".into(),
            "default-project".into(),
        )
        .expect_err("generic review bundle must not expose typed Evidence plaintext");
        assert!(error
            .to_string()
            .contains("NIR1_ENTITY_RELATION_REVIEW_BUNDLE_UNAVAILABLE"));
        assert!(created["revisionId"].as_str().is_some());
        Ok(())
    }

    #[test]
    fn renderer_sql_cannot_read_typed_revision_payloads_from_either_table() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        let proposal_id = created["proposalId"].as_str().unwrap().to_owned();

        for (table, id) in [
            ("narrative_proposals", proposal_id.as_str()),
            ("narrative_proposal_revisions", revision_id.as_str()),
        ] {
            let error = db
                .execute_renderer(
                    &format!("SELECT payload_json FROM {table} WHERE id = ?1"),
                    &[json!(id)],
                    "get",
                )
                .expect_err("renderer db_execute must not expose typed Evidence");
            assert!(
                error.to_string().contains("RENDERER_SQL_TYPED_PAYLOAD"),
                "unexpected single-statement error for {table}: {error}"
            );

            let error = db
                .execute_batch_tx_renderer(&[crate::BatchStatement {
                    sql: format!("SELECT payload_json FROM {table} WHERE id = ?1"),
                    params: vec![json!(id)],
                    method: "get".into(),
                }])
                .expect_err("renderer db_execute_batch must not expose typed Evidence");
            assert!(
                error.to_string().contains("RENDERER_SQL_TYPED_PAYLOAD"),
                "unexpected batch error for {table}: {error}"
            );
        }

        // 同じ内容（Evidence の識別子と quote）を繰り返す envelope も、typed の run では
        // review bundle が無い（NIR1_ENTITY_RELATION_REVIEW_BUNDLE_UNAVAILABLE）ので
        // generic SQL でも読めてはならない（DR-GSQLENV-1）。
        let envelope_sql =
            "SELECT reconciliation_envelope_json FROM narrative_proposal_revisions WHERE id = ?1";
        let error = db
            .execute_renderer(envelope_sql, &[json!(revision_id)], "get")
            .expect_err("renderer db_execute must not expose the typed envelope");
        assert!(
            error.to_string().contains("RENDERER_SQL_TYPED_PAYLOAD")
                && error.to_string().contains("reconciliation_envelope_json"),
            "unexpected single-statement envelope error: {error}"
        );
        let error = db
            .execute_batch_tx_renderer(&[crate::BatchStatement {
                sql: envelope_sql.to_string(),
                params: vec![json!(revision_id)],
                method: "get".into(),
            }])
            .expect_err("renderer db_execute_batch must not expose the typed envelope");
        assert!(
            error.to_string().contains("RENDERER_SQL_TYPED_PAYLOAD")
                && error.to_string().contains("reconciliation_envelope_json"),
            "unexpected batch envelope error: {error}"
        );
        Ok(())
    }

    #[test]
    fn typed_reader_requires_a_read_transaction() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        let error = db
            .with_conn(|conn| read_nir1_entity_relation_revision(conn, "default-project", "r"))
            .expect_err("autocommit reader must be rejected");
        assert!(error
            .to_string()
            .contains("NIR1_ENTITY_RELATION_REQUIRES_READ_TRANSACTION"));
        Ok(())
    }

    #[test]
    fn typed_revision_persists_v2_material_edges_and_canonical_freshness() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();

        let (schema_version, envelope, source_count, edge_count, freshness_count): (
            Option<i64>,
            Option<String>,
            i64,
            i64,
            i64,
        ) = db.with_conn(|conn| {
            Ok((
                conn.query_row(
                    "SELECT json_extract(reconciliation_envelope_json, '$.schemaVersion')
                       FROM narrative_proposal_revisions WHERE id = ?1",
                    [&revision_id],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT reconciliation_envelope_json
                       FROM narrative_proposal_revisions WHERE id = ?1",
                    [&revision_id],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_revision_source_basis WHERE revision_id = ?1",
                    [&revision_id],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_dependency_edges
                       WHERE project_id = 'default-project'
                         AND consumer_kind = 'proposal-revision'
                         AND consumer_key = ?1",
                    [&revision_id],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_consumer_freshness
                       WHERE project_id = 'default-project'
                         AND consumer_kind = 'proposal-revision'
                         AND consumer_key = ?1",
                    [&revision_id],
                    |row| row.get(0),
                )?,
            ))
        })?;
        assert_eq!(schema_version, Some(2));
        assert!(
            envelope.is_some(),
            "typed revisions need a sealed Envelope V2"
        );
        assert_eq!(
            source_count, 4,
            "two Entities, one Relation and Scope are closed"
        );
        assert_eq!(edge_count, source_count);
        assert_eq!(freshness_count, 1);

        let before_approval = db.with_read_transaction(|conn| {
            super::super::read_revision_canonical_freshness(conn, "default-project", &revision_id)
        })?;
        assert!(matches!(
            before_approval,
            super::super::RevisionFreshnessRead::Unavailable {
                reason: super::super::RevisionFreshnessReason::MembershipUnavailable
            }
        ));
        let generic_membership = db.with_read_transaction(|conn| {
            read_revision_material_membership(conn, "default-project", &revision_id)
        })?;
        assert!(
            matches!(
                generic_membership,
                MaterialMembershipRead::Unavailable { .. }
            ),
            "generic material membership must deny the typed family"
        );
        Ok(())
    }

    #[test]
    fn typed_reader_rejects_missing_canonical_freshness_even_when_approved() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        narrative_extraction_append_human_decision(
            &db,
            AppendDecisionPayload {
                run_id: "nir1-run".into(),
                project_id: "default-project".into(),
                proposal_id: created["proposalId"].as_str().unwrap().into(),
                revision_id: revision_id.clone(),
                decision: "approved".into(),
                decision_json: None,
                created_by: Some("renderer-reviewer".into()),
            },
        )?;
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_consumer_freshness
                  WHERE project_id = 'default-project'
                    AND consumer_kind = 'proposal-revision'
                    AND consumer_key = ?1",
                [&revision_id],
            )?;
            Ok(())
        })?;
        let reopened = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(matches!(
            reopened,
            Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                if reason == "canonical-freshness-unavailable"
        ));
        Ok(())
    }

    #[test]
    fn legacy_null_envelope_rows_remain_unavailable_without_retroactive_qualification(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let revision_id = "legacy-null-typed-revision";
        let proposal_id = "legacy-null-typed-proposal";
        let proposal_set_id = "legacy-null-typed-set";
        let mut bundle = request(&db).bundle;
        bundle.revision_id = revision_id.into();
        let payload_json = serde_json::to_string(&json!({
            "schemaVersion": 1,
            "kind": NIR1_ENTITY_RELATION_PROPOSAL_KIND,
            "producer": "nir1-reviewed-entity-relation-v1",
            "projectId": "default-project",
            "revisionId": revision_id,
            "bundle": bundle,
        }))?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_proposal_sets
                    (id, run_id, project_id, set_kind, status, summary_json,
                     created_at, updated_at, version)
                 VALUES (?1, 'nir1-run', 'default-project', ?2, 'approved', '{}',
                         '2026-09-15T00:00:00.000Z', '2026-09-15T00:00:00.000Z', 0)",
                params![proposal_set_id, NIR1_ENTITY_RELATION_SET_KIND],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposals
                    (id, proposal_set_id, proposal_key, kind, status, payload_json,
                     current_revision_id, created_at, updated_at)
                 VALUES (?1, ?2, 'legacy-null', ?3, 'approved', ?4, ?5,
                         '2026-09-15T00:00:00.000Z', '2026-09-15T00:00:00.000Z')",
                params![
                    proposal_id,
                    proposal_set_id,
                    NIR1_ENTITY_RELATION_PROPOSAL_KIND,
                    payload_json,
                    revision_id,
                ],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposal_revisions
                    (id, proposal_id, revision_number, payload_json, origin_kind,
                     reconciliation_envelope_json, reconciliation_envelope_digest,
                     created_at, created_by)
                 VALUES (?1, ?2, 1, ?3, ?4, NULL, NULL,
                         '2026-09-15T00:00:00.000Z', 'legacy-import')",
                params![
                    revision_id,
                    proposal_id,
                    payload_json,
                    NIR1_ENTITY_RELATION_REVISION_ORIGIN,
                ],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposal_decisions
                    (id, proposal_id, revision_id, decision, decision_json,
                     created_at, created_by, actor_kind, actor_id, authority_scope,
                     override_field_paths_json)
                 VALUES ('legacy-null-decision', ?1, ?2, 'approved', '{}',
                         '2026-09-15T00:00:00.000Z', 'legacy-import', 'human',
                         'electron:human-review', 'legacy-null', '[]')",
                params![proposal_id, revision_id],
            )?;
            Ok(())
        })?;

        let reopened = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", revision_id)
        })?;
        assert!(matches!(
            reopened,
            Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                if reason == "canonical-freshness-unavailable"
        ));
        let (envelope, decision_count): (Option<String>, i64) = db.with_conn(|conn| {
            Ok((
                conn.query_row(
                    "SELECT reconciliation_envelope_json
                       FROM narrative_proposal_revisions WHERE id = ?1",
                    [revision_id],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM narrative_proposal_decisions WHERE revision_id = ?1",
                    [revision_id],
                    |row| row.get(0),
                )?,
            ))
        })?;
        assert!(envelope.is_none(), "legacy row must not be retrofitted");
        assert_eq!(decision_count, 1, "legacy decision remains displayable");
        Ok(())
    }

    #[test]
    fn typed_reader_rejects_ambiguous_same_timestamp_current_decision() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        let proposal_id = created["proposalId"].as_str().unwrap().to_owned();
        narrative_extraction_append_human_decision(
            &db,
            AppendDecisionPayload {
                run_id: "nir1-run".into(),
                project_id: "default-project".into(),
                proposal_id: proposal_id.clone(),
                revision_id: revision_id.clone(),
                decision: "approved".into(),
                decision_json: None,
                created_by: Some("renderer-reviewer".into()),
            },
        )?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_decisions
                    SET created_at = '2026-09-15T00:00:00.000Z'
                  WHERE proposal_id = ?1 AND revision_id = ?2",
                params![proposal_id, revision_id],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposal_decisions
                    (id, proposal_id, revision_id, decision, decision_json, created_at,
                     created_by, actor_kind, actor_id, authority_scope, override_field_paths_json)
                 VALUES ('00000000-0000-0000-0000-000000000001', ?1, ?2, 'approved', '{}',
                         '2026-09-15T00:00:00.000Z', 'automation', 'automated',
                         'electron:automated-review', 'automated', '[]')",
                params![proposal_id, revision_id],
            )?;
            Ok(())
        })?;
        let reopened = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(matches!(
            reopened,
            Nir1EntityRelationRevisionRead::Unavailable { ref reason }
                if reason == "revision-decision-ambiguous"
        ));
        Ok(())
    }

    #[test]
    fn a3_extended_disclosure_denies_unknown_scene_scope_without_fallback() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
            .to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;

        let read = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", &revision_id, "nir1")
        })?;
        assert!(matches!(
            read,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "a3-query-scope-unavailable"
        ));
        Ok(())
    }

    #[test]
    fn graph_index_publishes_sealed_roster_and_reopens_complete() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;

        let snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let source = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
        })?;
        let evidence = source
            .roster
            .iter()
            .filter(|entry| entry.material_kind == "evidence")
            .map(|entry| {
                (
                    entry.material_id.as_str(),
                    entry.source_object_identity.as_str(),
                )
            })
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(source.roster.len(), 5);
        assert_eq!(
            evidence,
            [
                ("nir1-evidence-alice", "codex:nir1-alice"),
                ("nir1-evidence-bob", "codex:nir1-bob"),
            ]
            .into_iter()
            .collect()
        );
        let binding = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let binding = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx, &runtime, snapshot,
            )?;
            tx.commit()?;
            Ok(binding)
        })?;
        assert_eq!(binding.generation, 1);
        let repeated = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let repeated_binding = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let binding = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx, &runtime, repeated,
            )?;
            tx.commit()?;
            Ok(binding)
        })?;
        assert_eq!(repeated_binding.generation, 2);
        assert!(db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_complete_registered(
                conn,
                "default-project",
                nir1_entity_relation_index::INDEX_KEY,
            )
        })?);
        let report = db.with_read_transaction(|conn| {
            super::super::restore_rebuild::verify_narrative_dependency_graph_for_project(
                conn,
                "default-project",
            )
        })?;
        assert!(report.edge_ids_with_malformed_keys.is_empty());
        assert!(report.edge_ids_with_missing_source.is_empty());
        assert!(report.edge_ids_with_unresolvable_consumer_scope.is_empty());
        let counts = db.with_conn(|conn| {
            let edge_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM narrative_dependency_edges
                  WHERE project_id='default-project' AND consumer_kind='semantic-index'
                    AND consumer_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| row.get(0),
            )?;
            let generation: i64 = conn.query_row(
                "SELECT generation FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| row.get(0),
            )?;
            let graph_dirty: i64 = conn.query_row(
                "SELECT dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| row.get(0),
            )?;
            let chronicle_dirty: i64 = conn.query_row(
                "SELECT COALESCE((SELECT dirty_cache_flag
                                    FROM narrative_semantic_index_metadata
                                   WHERE project_id='default-project'
                                     AND index_key='nir1-reviewed-chronicle:v1'), 0)",
                [],
                |row| row.get(0),
            )?;
            Ok((edge_count, generation, graph_dirty, chronicle_dirty))
        })?;
        assert_eq!(counts, (4, 2, 0, 0));
        Ok(())
    }

    #[test]
    fn graph_index_keyset_scans_ineligible_pages_past_512_candidates() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;

        // These candidates intentionally have no Source basis or Decision.
        // The first payload is syntactically malformed and the second has a
        // non-object entity to prove that bounded ineligible rows cannot abort
        // the scan.
        // They are ordered before the valid UUID revision so the first eight
        // fixed-size pages contain only ineligible rows. The final page still
        // has to advance past them and discover the qualified revision.
        db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let valid_proposal_id = created["proposalId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("valid Graph proposal id missing"))?;
            let valid_revision_id = created["revisionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("valid Graph revision id missing"))?;
            let valid_proposal_set_id: String = tx.query_row(
                "SELECT proposal_set_id FROM narrative_proposals WHERE id=?1",
                [valid_proposal_id],
                |row| row.get(0),
            )?;
            for index in 0..513 {
                let set_id = format!("graph-keyset-decoy-set-{index:03}");
                let proposal_id = format!("graph-keyset-decoy-proposal-{index:03}");
                let revision_id = format!("000-graph-keyset-decoy-revision-{index:03}");
                let proposal_key = format!("graph-keyset-decoy-{index:03}");
                tx.execute(
                    "INSERT INTO narrative_proposal_sets
                        (id, run_id, project_id, set_kind, status, summary_json,
                         created_at, updated_at, version)
                     VALUES (?1, 'nir1-run', 'default-project', ?2, 'draft', '{}',
                             '2026-09-17T00:00:00.000Z', '2026-09-17T00:00:00.000Z', 0)",
                    params![set_id, NIR1_ENTITY_RELATION_SET_KIND],
                )?;
                tx.execute(
                    "INSERT INTO narrative_proposals
                        (id, proposal_set_id, proposal_key, kind, status, payload_json,
                         current_revision_id, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, 'unreviewed', '{}', ?5,
                             '2026-09-17T00:00:00.000Z', '2026-09-17T00:00:00.000Z')",
                    params![
                        proposal_id,
                        set_id,
                        proposal_key,
                        NIR1_ENTITY_RELATION_PROPOSAL_KIND,
                        revision_id,
                    ],
                )?;
                tx.execute(
                    "INSERT INTO narrative_proposal_revisions
                        (id, proposal_id, revision_number, payload_json, origin_kind,
                         created_at, created_by)
                     VALUES (?1, ?2, 1, '{}', ?3,
                             '2026-09-17T00:00:00.000Z', 'keyset-test')",
                    params![
                        revision_id,
                        proposal_id,
                        NIR1_ENTITY_RELATION_REVISION_ORIGIN
                    ],
                )?;
            }
            tx.execute(
                "UPDATE narrative_proposal_revisions
                    SET payload_json=?1
                  WHERE id='000-graph-keyset-decoy-revision-000'",
                ["{malformed"],
            )?;
            tx.execute(
                "UPDATE narrative_proposal_revisions
                    SET payload_json=?1
                  WHERE id='000-graph-keyset-decoy-revision-001'",
                [r#"{"bundle":{"entities":["bad"],"relations":[]}}"#],
            )?;
            // A second proposal may point at the same exact Revision. The
            // proposal primary-key cursor must advance past it while the
            // request-local roster keeps the Revision single-counted.
            tx.execute(
                "INSERT INTO narrative_proposals
                    (id, proposal_set_id, proposal_key, kind, status, payload_json,
                     current_revision_id, created_at, updated_at)
                 VALUES ('graph-keyset-duplicate-valid', ?1, 'graph-keyset-duplicate-valid', ?2,
                         'approved', '{}', ?3,
                         '2026-09-17T00:00:00.000Z', '2026-09-17T00:00:00.000Z')",
                params![
                    valid_proposal_set_id,
                    NIR1_ENTITY_RELATION_PROPOSAL_KIND,
                    valid_revision_id,
                ],
            )?;
            tx.commit()?;
            Ok::<_, anyhow::Error>(())
        })?;

        let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
        db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let source = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
        })?;
        assert_eq!(source.roster.len(), 5);
        assert!(source
            .roster
            .iter()
            .all(|entry| !entry.revision_id.starts_with("000-graph-keyset-decoy")));
        Ok(())
    }

    #[test]
    fn a3_positive_read_revalidates_exact_revision_scope_and_reveal_state() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;

        let mut typed_request = request(&db);
        for entity in &mut typed_request.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "scene:a3-source".into(),
            };
        }
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
            .to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;

        let (proof, reloaded_reference) = db.with_read_transaction(|conn| {
            Ok((
                evaluate_nir1_entity_relation_disclosure(
                    conn,
                    "default-project",
                    &revision_id,
                    "nir1",
                )?,
                evaluate_a3_with_reloaded_scope_reference(
                    conn,
                    "default-project",
                    &revision_id,
                    "nir1",
                )?,
            ))
        })?;
        assert_disclosure_reads_equivalent(&proof, &reloaded_reference);
        let mut proof = match proof {
            Nir1EntityRelationDisclosureRead::Eligible(proof) => proof,
            Nir1EntityRelationDisclosureRead::Unavailable { reason } => {
                anyhow::bail!("positive A3 fixture was unavailable: {reason}")
            }
        };
        assert!(db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);

        let original_label = proof.revision.bundle.entities[0].label.clone();
        proof.revision.bundle.entities[0].label = "mutated label".into();
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        proof.revision.bundle.entities[0].label = original_label;

        let original_material_quote = proof.revision.material_basis.evidence_set[0].quote.clone();
        proof.revision.material_basis.evidence_set[0].quote = "mutated material".into();
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        proof.revision.material_basis.evidence_set[0].quote = original_material_quote;

        let original_run_id = proof.revision.run_id.clone();
        proof.revision.run_id = "mutated-run".into();
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        proof.revision.run_id = original_run_id;

        let original_edge_count = proof.revision.canonical_freshness.edge_count;
        proof.revision.canonical_freshness.edge_count += 1;
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        proof.revision.canonical_freshness.edge_count = original_edge_count;

        let original_query_node: (i64, String) = db.with_read_transaction(|conn| {
            conn.query_row(
                "SELECT version, updated_at FROM tree_nodes
                  WHERE id = 'nir1' AND project_id = 'default-project'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(Into::into)
        })?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes
                    SET version = version + 1, updated_at = '2026-09-17T00:00:03.000Z'
                  WHERE id = 'nir1' AND project_id = 'default-project'",
                [],
            )?;
            Ok(())
        })?;
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET version = ?1, updated_at = ?2
                  WHERE id = 'nir1' AND project_id = 'default-project'",
                params![original_query_node.0, original_query_node.1],
            )?;
            Ok(())
        })?;

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO foreshadows
                    (id, project_id, title, payoff_confirmed, abandoned, secret,
                     payoff_scene_id, created_at, updated_at)
                 VALUES ('a3-reveal', 'default-project', 'A3 reveal', 0, 0, 1,
                         'a3-future', 0, 0)",
                [],
            )?;
            conn.execute(
                "INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id)
                 VALUES ('a3-reveal', 'nir1-alice')",
                [],
            )?;
            Ok(())
        })?;
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        let reveal_blocked = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", &revision_id, "nir1")
        })?;
        assert!(
            matches!(
                reveal_blocked,
                Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                    if reason == "a3-reveal-unavailable"
            ),
            "reveal_blocked={reveal_blocked:?}"
        );

        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM foreshadow_codex_links WHERE foreshadow_id = 'a3-reveal'",
                [],
            )?;
            conn.execute("DELETE FROM foreshadows WHERE id = 'a3-reveal'", [])?;
            Ok(())
        })?;
        let worldline_proof = match db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", &revision_id, "nir1")
        })? {
            Nir1EntityRelationDisclosureRead::Eligible(proof) => proof,
            Nir1EntityRelationDisclosureRead::Unavailable { reason } => {
                anyhow::bail!("worldline fixture was unavailable after reveal removal: {reason}")
            }
        };
        assert!(db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &worldline_proof)
        })?);

        let source = db.with_read_transaction(|conn| {
            super::super::scene_scope::read_narrative_scene_scope(
                conn,
                "default-project",
                "a3-source",
            )
        })?;
        let mut material = source.binding.material_constraint.clone();
        material.worldline = NarrativeScopeConstraintV1::Exact {
            reference: "worldline:other".into(),
        };
        update_narrative_scene_scope(
            &db,
            NarrativeSceneScopeUpdatePayload {
                project_id: "default-project".into(),
                scene_id: "a3-source".into(),
                request_id: "a3-scope-mismatch-request".into(),
                session_id: "a3-scope-session".into(),
                event_uid: "a3-scope-mismatch-event".into(),
                base_version: source.binding.version,
                updated_at: "2026-09-17T00:00:05.000Z".into(),
                scope: super::super::scene_scope::NarrativeSceneScopeUpdateV1 {
                    schema_version: source.binding.schema_version,
                    compatibility_marker: source.binding.compatibility_marker,
                    query_identity: source.binding.query_identity.clone(),
                    material_constraint: material,
                    knowledge_holder: source.binding.knowledge_holder.clone(),
                    audience: source.binding.audience.clone(),
                },
            },
        )?;
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &worldline_proof)
        })?);
        append_typed_decision(&db, "nir1-run", &created, "rejected")?;
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        Ok(())
    }

    #[test]
    fn a3_reveal_story_axis_falls_back_to_reading_for_unresolved_pair() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE projects SET phase_resolution_mode = 'story'
                  WHERE id = 'default-project'",
                [],
            )?;
            conn.execute(
                "UPDATE tree_nodes SET story_time_order = CASE id
                    WHEN 'nir1' THEN 'a0'
                    ELSE NULL
                  END
                  WHERE project_id = 'default-project'
                    AND id IN ('a3-source', 'nir1', 'a3-future')",
                [],
            )?;
            Ok(())
        })?;
        run_incremental_freshness_cycle(&db)?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO foreshadows
                    (id, project_id, title, payoff_confirmed, abandoned, secret,
                     payoff_scene_id, created_at, updated_at)
                 VALUES ('a3-story-fallback', 'default-project', 'Story fallback', 0, 0, 1,
                         'a3-source', 0, 0)",
                [],
            )?;
            conn.execute(
                "INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id)
                 VALUES ('a3-story-fallback', 'nir1-alice')",
                [],
            )?;
            Ok(())
        })?;

        let mut typed_request = request(&db);
        for entity in &mut typed_request.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "scene:a3-source".into(),
            };
        }
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
            .to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;
        let a2 = db.with_read_transaction(|conn| {
            read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
        })?;
        assert!(matches!(a2, Nir1EntityRelationRevisionRead::Available(_)));

        let read = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", &revision_id, "nir1")
        })?;
        assert!(
            matches!(read, Nir1EntityRelationDisclosureRead::Eligible(_)),
            "story reveal pair should fall back to Reading order: {read:?}"
        );
        Ok(())
    }

    #[test]
    fn a3_all_material_entities_must_be_strictly_before_query() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;

        let mut typed_request = request(&db);
        typed_request.bundle.entities[0].scope.reading = ScopeValue::Exact {
            value: "scene:a3-source".into(),
        };
        typed_request.bundle.entities[1].scope.reading = ScopeValue::Exact {
            value: "scene:a3-future".into(),
        };
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?;

        let (read, reloaded_reference) = db.with_read_transaction(|conn| {
            Ok((
                evaluate_nir1_entity_relation_disclosure(
                    conn,
                    "default-project",
                    revision_id,
                    "nir1",
                )?,
                evaluate_a3_with_reloaded_scope_reference(
                    conn,
                    "default-project",
                    revision_id,
                    "nir1",
                )?,
            ))
        })?;
        assert_disclosure_reads_equivalent(&read, &reloaded_reference);
        assert!(matches!(
            read,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "a3-reading-before-query-violation"
        ));
        Ok(())
    }

    #[test]
    fn a3_explicit_story_constraint_remains_story_axis_on_reading_fallback() -> anyhow::Result<()> {
        // A3 reads a Scope the prepare never builds (story key, POV); the shape
        // check stands aside for this test only.
        let _relaxed = super::tests_scope_shape::RelaxedScopeShape::hold();
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes
                    SET story_time_order = CASE id
                        WHEN 'a3-source' THEN 'z0'
                        WHEN 'nir1' THEN 'a0'
                        WHEN 'a3-future' THEN 'z1'
                    END
                  WHERE project_id = 'default-project'
                    AND id IN ('a3-source', 'nir1', 'a3-future')",
                [],
            )?;
            conn.execute(
                "UPDATE projects SET phase_resolution_mode = 'reading'
                  WHERE id = 'default-project'",
                [],
            )?;
            Ok(())
        })?;
        run_incremental_freshness_cycle(&db)?;

        let mut typed_request = request(&db);
        for entity in &mut typed_request.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "scene:a3-source".into(),
            };
            entity.scope.story = ScopeValue::Exact {
                value: "story:a3-source".into(),
            };
        }
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?;

        let read = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        assert!(matches!(
            read,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "a3-story-scope-future"
        ));
        Ok(())
    }

    #[test]
    fn a3_persisted_story_keys_use_canonical_utf16_order() -> anyhow::Result<()> {
        // A3 reads a Scope the prepare never builds (story key, POV); the shape
        // check stands aside for this test only.
        let _relaxed = super::tests_scope_shape::RelaxedScopeShape::hold();
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        db.with_conn(|conn| {
            for (scene_id, story_key) in [
                ("a3-source", "\u{E000}"),
                ("nir1", "\u{1F600}"),
                ("a3-future", "\u{10FFFF}"),
            ] {
                conn.execute(
                    "UPDATE tree_nodes SET story_time_order = ?1
                      WHERE id = ?2 AND project_id = 'default-project'",
                    params![story_key, scene_id],
                )?;
            }
            conn.execute(
                "UPDATE projects SET phase_resolution_mode = 'story'
                  WHERE id = 'default-project'",
                [],
            )?;
            Ok(())
        })?;
        run_incremental_freshness_cycle(&db)?;

        let mut typed_request = request(&db);
        for entity in &mut typed_request.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "scene:a3-source".into(),
            };
            entity.scope.story = ScopeValue::Exact {
                value: "story:a3-source".into(),
            };
        }
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?;

        let read = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        assert!(matches!(
            read,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "a3-story-scope-future"
        ));
        Ok(())
    }

    #[test]
    fn a3_auto_duplicate_story_authority_is_unavailable_at_query() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        db.with_conn(|conn| {
            for (scene_id, story_key) in [("a3-source", "a0"), ("nir1", "a0"), ("a3-future", "a1")]
            {
                conn.execute(
                    "UPDATE tree_nodes SET story_time_order = ?1
                      WHERE id = ?2 AND project_id = 'default-project'",
                    params![story_key, scene_id],
                )?;
            }
            conn.execute(
                "UPDATE projects SET phase_resolution_mode = 'auto'
                  WHERE id = 'default-project'",
                [],
            )?;
            Ok(())
        })?;
        run_incremental_freshness_cycle(&db)?;

        let mut typed_request = request(&db);
        for entity in &mut typed_request.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "scene:a3-source".into(),
            };
        }
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?;
        let read = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        assert!(matches!(
            read,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "a3-query-axis-unavailable"
        ));
        Ok(())
    }

    #[test]
    fn a3_live_phase_rows_are_bound_to_the_material_entity() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entry_phases
                    (id, entry_id, anchor_node_id, label, created_at, updated_at, version)
                 VALUES ('a3-alice-same', 'nir1-alice', 'a3-source', 'same',
                         '2026-09-17T00:00:10.000Z', '2026-09-17T00:00:10.000Z', 0),
                        ('a3-bob-same', 'nir1-bob', 'a3-future', 'same',
                         '2026-09-17T00:00:11.000Z', '2026-09-17T00:00:11.000Z', 0)",
                [],
            )?;
            Ok(())
        })?;

        let mut typed_request = request(&db);
        typed_request.bundle.entities[0].scope.reading = ScopeValue::Exact {
            value: "scene:a3-source".into(),
        };
        typed_request.bundle.entities[0].scope.phase = "same".into();
        typed_request.bundle.entities[1].scope.reading = ScopeValue::Exact {
            value: "scene:a3-source".into(),
        };
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?;
        let initial = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        let proof = match initial {
            Nir1EntityRelationDisclosureRead::Eligible(proof) => proof,
            Nir1EntityRelationDisclosureRead::Unavailable { reason } => {
                anyhow::bail!("entity-bound phase fixture was unavailable: {reason}")
            }
        };

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entry_phases
                    SET context_mode_override = 'hidden', version = version + 1
                  WHERE id = 'a3-alice-same' AND entry_id = 'nir1-alice'",
                [],
            )?;
            Ok(())
        })?;
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        let hidden = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        assert!(matches!(
            hidden,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "a3-phase-context-unavailable"
        ));

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entry_phases
                    SET context_mode_override = 'always', version = version + 1
                  WHERE id = 'a3-alice-same' AND entry_id = 'nir1-alice'",
                [],
            )?;
            Ok(())
        })?;
        let visible = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        let visible_proof = match visible {
            Nir1EntityRelationDisclosureRead::Eligible(proof) => proof,
            Nir1EntityRelationDisclosureRead::Unavailable { reason } => {
                anyhow::bail!("visible phase override was unavailable: {reason}")
            }
        };
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entry_phases
                    SET anchor_node_id = 'a3-future', version = version + 1
                  WHERE id = 'a3-alice-same' AND entry_id = 'nir1-alice'",
                [],
            )?;
            Ok(())
        })?;
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &visible_proof)
        })?);
        let future = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        assert!(matches!(
            future,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "a3-phase-future"
        ));
        Ok(())
    }

    #[test]
    fn a3_saved_foreshadow_state_uses_before_equal_after_and_fail_closed_unknowns(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO foreshadows
                    (id, project_id, title, payoff_confirmed, abandoned, secret,
                     payoff_scene_id, created_at, updated_at)
                 VALUES
                    ('a3-open', 'default-project', 'open', 0, 0, 0, 'a3-future', 0, 0),
                    ('a3-abandoned', 'default-project', 'abandoned', 0, 1, 1, 'a3-future', 0, 0),
                    ('a3-orphan', 'default-project', 'orphan', 1, 0, 1, NULL, 0, 0),
                    ('a3-before', 'default-project', 'before', 0, 0, 1, 'a3-source', 0, 0),
                    ('a3-equal', 'default-project', 'equal', 0, 0, 1, 'nir1', 0, 0),
                    ('a3-after', 'default-project', 'after', 0, 0, 1, 'a3-future', 0, 0),
                    ('a3-missing', 'default-project', 'missing', 0, 0, 1, NULL, 0, 0),
                    ('a3-ambiguous', 'default-project', 'ambiguous', 0, 0, 1, 'a3-future', 0, 0);
                 INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id)
                 SELECT id, 'nir1-alice' FROM foreshadows WHERE id LIKE 'a3-%';",
            )?;
            Ok(())
        })?;

        let authority = db.with_read_transaction(|conn| {
            load_live_project_scope_authority(
                conn,
                "default-project",
                "project:scope-authority:default-project",
            )
        })?;
        let query_mapping = authority
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:nir1")
            .ok_or_else(|| anyhow::anyhow!("query mapping missing"))?;
        let story_statuses = super::build_a3_story_status_index(&authority);
        let reading_state = db.with_read_transaction(|conn| {
            super::read_a3_reveal_state(
                conn,
                "default-project",
                "nir1-alice",
                &authority,
                query_mapping,
                "reading",
                &story_statuses,
            )
        })?;
        let saved = reading_state
            .saved
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("saved reveal state is not an array"))?;
        let disclosed = |id: &str| {
            saved
                .iter()
                .find(|row| row["id"] == id)
                .and_then(|row| row["disclosed"].as_bool())
        };
        assert_eq!(disclosed("a3-open"), Some(true));
        assert_eq!(disclosed("a3-abandoned"), Some(true));
        assert_eq!(disclosed("a3-orphan"), Some(true));
        assert_eq!(disclosed("a3-before"), Some(true));
        assert_eq!(disclosed("a3-equal"), Some(true));
        assert_eq!(disclosed("a3-after"), Some(false));
        assert_eq!(disclosed("a3-missing"), Some(false));
        assert_eq!(reading_state.failure_reason, Some("a3-reveal-unavailable"));

        let story_authority = build_narrative_project_scope_authority_v1(
            "default-project",
            &[
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "a3-source".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "nir1".into(),
                    raw_story_key: Some("b0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "a3-future".into(),
                    raw_story_key: Some("z0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "a3-peer".into(),
                    raw_story_key: Some("z0".into()),
                },
            ],
        )?;
        let story_query_mapping = story_authority
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:nir1")
            .ok_or_else(|| anyhow::anyhow!("story query mapping missing"))?;
        let story_statuses = super::build_a3_story_status_index(&story_authority);
        let story_state = db.with_read_transaction(|conn| {
            super::read_a3_reveal_state(
                conn,
                "default-project",
                "nir1-alice",
                &story_authority,
                story_query_mapping,
                "story",
                &story_statuses,
            )
        })?;
        let story_saved = story_state
            .saved
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("story reveal state is not an array"))?;
        let story_ambiguous = story_saved
            .iter()
            .find(|row| row["id"] == "a3-ambiguous")
            .ok_or_else(|| anyhow::anyhow!("ambiguous reveal row missing"))?;
        assert_eq!(story_ambiguous["payoffOrder"], Value::Null);
        assert_eq!(story_ambiguous["disclosed"], false);
        assert_eq!(story_state.failure_reason, Some("a3-reveal-unavailable"));
        Ok(())
    }

    #[test]
    fn graph_index_dirty_keeps_generation_and_invalidates_usability() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx, &runtime, snapshot,
            )?;
            tx.commit()?;
            Ok(())
        })?;

        append_typed_decision(&db, "nir1-run", &created, "rejected")?;
        let metadata = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation,dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(metadata, (1, 1));
        assert!(db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_registered(
                conn,
                "default-project",
                nir1_entity_relation_index::INDEX_KEY,
            )
        })?);
        assert!(!db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_complete_registered(
                conn,
                "default-project",
                nir1_entity_relation_index::INDEX_KEY,
            )
        })?);
        // GDV/1 (GDV-R7, GDV-R1): a coherent but not-current Graph binding is a
        // recognized `rebuildable-not-query-usable` binding. Verify counts its
        // footprint as declared and leaves its Edges out of the unresolvable and
        // missing-Source checks; it stays visible in the report's
        // `consumers_excluded_not_current` field.
        assert_graph_verify_excludes_not_current_graph(&db)?;

        let rebuilt = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let rebuilt_binding = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let binding = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx, &runtime, rebuilt,
            )?;
            tx.commit()?;
            Ok(binding)
        })?;
        assert_eq!(rebuilt_binding.generation, 2);
        assert!(db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_complete_registered(
                conn,
                "default-project",
                nir1_entity_relation_index::INDEX_KEY,
            )
        })?);
        let rebuilt_edge_count: i64 = db.with_conn(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM narrative_dependency_edges
                  WHERE project_id='default-project' AND consumer_kind='semantic-index'
                    AND consumer_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(
            rebuilt_edge_count, 1,
            "revoked roster rebuilds to source-only Graph"
        );
        Ok(())
    }

    #[test]
    fn graph_index_real_source_and_scope_writers_dirty_and_reject_old_snapshot(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let initial_source_snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &runtime,
                initial_source_snapshot,
            )?;
            tx.commit()?;
            Ok::<_, anyhow::Error>(())
        })?;
        let source_snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let source_before = db.with_read_transaction(|conn| graph_surface_snapshot(conn))?;
        let event_uid = uuid::Uuid::new_v4().to_string();
        tree_node_patch(
            &db,
            TreeNodePatchPayload {
                project_id: "default-project".into(),
                request_id: format!("graph-source-{event_uid}"),
                session_id: "graph-source-session".into(),
                event_uid: event_uid.clone(),
                node_id: "nir1".into(),
                // A title is outside the body paths, so the patch is not a
                // body-only transaction and dirties B (X1-5). A content-only
                // patch leaves B clean (`graph_index_dirty_tests`).
                patch: json!({"title":"graph source writer mutation"})
                    .as_object()
                    .cloned()
                    .ok_or_else(|| anyhow::anyhow!("source patch must be an object"))?,
                base_version: None,
                bump_version: true,
                updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                change_event: None,
                timelapse_doc_step_coverage: None,
                origin: NarrativeChangeOrigin::Human,
                original_transaction_id: None,
                undo_journal_id: None,
                source_domain: None,
                op_type: None,
                canonical_payload: None,
            },
        )?;
        let source_after_mutation =
            db.with_read_transaction(|conn| graph_surface_snapshot(conn))?;
        assert_ne!(source_before, source_after_mutation);
        let source_metadata: (i64, i64) = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation,dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(source_metadata, (1, 1));
        assert_graph_verify_excludes_not_current_graph(&db)?;
        let source_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = match nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &runtime,
                source_snapshot,
            ) {
                Ok(_) => anyhow::bail!("source writer must reject the old Graph snapshot"),
                Err(error) => error.to_string(),
            };
            tx.rollback()?;
            Ok::<_, anyhow::Error>(error)
        })?;
        assert!(
            source_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"),
            "{source_error}"
        );
        assert_eq!(
            db.with_read_transaction(|conn| graph_surface_snapshot(conn))?,
            source_after_mutation,
            "source rejection must roll back Graph writes"
        );

        let db = current_schema_memory()?;
        let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let initial_scope_snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &runtime,
                initial_scope_snapshot,
            )?;
            tx.commit()?;
            Ok::<_, anyhow::Error>(())
        })?;
        let scope_snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let scope_before = db.with_read_transaction(|conn| graph_surface_snapshot(conn))?;
        let current_scope = db.with_read_transaction(|conn| {
            super::super::scene_scope::read_narrative_scene_scope(conn, "default-project", "nir1")
        })?;
        let mut material_constraint = current_scope.binding.material_constraint.clone();
        material_constraint.timeline = NarrativeScopeConstraintV1::Unresolved {
            reason: "graph-scope-writer-test".into(),
        };
        update_narrative_scene_scope(
            &db,
            NarrativeSceneScopeUpdatePayload {
                project_id: "default-project".into(),
                scene_id: "nir1".into(),
                request_id: "graph-scope-writer-request".into(),
                session_id: "graph-scope-writer-session".into(),
                event_uid: "graph-scope-writer-event".into(),
                base_version: current_scope.binding.version,
                updated_at: "2026-09-17T00:00:02.000Z".into(),
                scope: super::super::scene_scope::NarrativeSceneScopeUpdateV1 {
                    schema_version: current_scope.binding.schema_version,
                    compatibility_marker: current_scope.binding.compatibility_marker,
                    query_identity: current_scope.binding.query_identity.clone(),
                    material_constraint,
                    knowledge_holder: current_scope.binding.knowledge_holder.clone(),
                    audience: current_scope.binding.audience.clone(),
                },
            },
        )?;
        let scope_after_mutation = db.with_read_transaction(|conn| graph_surface_snapshot(conn))?;
        assert_ne!(scope_before, scope_after_mutation);
        let scope_metadata: (i64, i64) = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation,dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(scope_metadata, (1, 1));
        assert_graph_verify_excludes_not_current_graph(&db)?;
        let scope_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = match nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &runtime,
                scope_snapshot,
            ) {
                Ok(_) => anyhow::bail!("scope writer must reject the old Graph snapshot"),
                Err(error) => error.to_string(),
            };
            tx.rollback()?;
            Ok::<_, anyhow::Error>(error)
        })?;
        assert!(
            scope_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"),
            "{scope_error}"
        );
        assert_eq!(
            db.with_read_transaction(|conn| graph_surface_snapshot(conn))?,
            scope_after_mutation,
            "scope rejection must roll back Graph writes"
        );
        Ok(())
    }

    #[test]
    fn a3_pov_requires_an_explicit_visible_query_viewpoint_match() -> anyhow::Result<()> {
        // A3 reads a Scope the prepare never builds (story key, POV); the shape
        // check stands aside for this test only.
        let _relaxed = super::tests_scope_shape::RelaxedScopeShape::hold();
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET pov_character_id = 'nir1-alice'
                  WHERE id = 'nir1' AND project_id = 'default-project'",
                [],
            )
            .map_err(|error| anyhow::anyhow!("set initial POV: {error}"))?;
            Ok(())
        })?;

        let mut typed_request = request(&db);
        for entity in &mut typed_request.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "scene:a3-source".into(),
            };
            entity.scope.pov = Some("nir1-alice".into());
        }
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?;
        let initial = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        let proof = match initial {
            Nir1EntityRelationDisclosureRead::Eligible(proof) => proof,
            Nir1EntityRelationDisclosureRead::Unavailable { reason } => {
                anyhow::bail!("positive POV fixture was unavailable: {reason}")
            }
        };

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET pov_character_id = 'nir1-bob'
                  WHERE id = 'nir1' AND project_id = 'default-project'",
                [],
            )?;
            Ok(())
        })?;
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        let mismatch = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        assert!(matches!(
            mismatch,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "a3-pov-mismatch"
        ));

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries
                    (id, project_id, type, name, summary, context_mode, updated_at)
                 VALUES ('missing-character', 'default-project', 'character',
                         'Missing', 'Missing', 'hidden', '2026-09-17T00:00:00Z')",
                [],
            )?;
            conn.execute(
                "UPDATE tree_nodes SET pov_character_id = 'missing-character'
                  WHERE id = 'nir1' AND project_id = 'default-project'",
                [],
            )?;
            Ok(())
        })?;
        let unknown = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        assert!(matches!(
            unknown,
            Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                if reason == "a3-query-viewpoint-unavailable"
        ));
        Ok(())
    }

    #[test]
    fn graph_index_rejects_tampered_snapshot_before_generation_write() -> anyhow::Result<()> {
        let (db, runtime, _) = published_graph_fixture()?;
        let before = db.with_read_transaction(|conn| graph_surface_snapshot(conn))?;

        for tamper in 0..3 {
            let mut snapshot = db.with_read_transaction(|conn| {
                nir1_entity_relation_index::prepare_graph_index_build(
                    conn,
                    &runtime,
                    "default-project",
                )
            })?;
            let mut edges = snapshot.edges_for_test();
            match tamper {
                0 => {
                    edges.pop();
                }
                1 => {
                    let mut extra = edges
                        .first()
                        .cloned()
                        .ok_or_else(|| anyhow::anyhow!("Graph fixture has no edges"))?;
                    extra.id.clear();
                    extra.source_object_identity = "codex:graph-extra".into();
                    extra.read_set_json = "[\"graph-extra-token\"]".into();
                    edges.push(extra);
                }
                2 => {
                    let first = edges
                        .first_mut()
                        .ok_or_else(|| anyhow::anyhow!("Graph fixture has no edges"))?;
                    first.read_set_json = "[\"graph-tampered-token\"]".into();
                }
                _ => unreachable!("bounded tamper cases"),
            }
            snapshot.replace_edges_for_test(edges);

            let (error, during, after) = db.with_conn_mut(|conn| {
                let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
                let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                    &mut tx, &runtime, snapshot,
                )
                .expect_err("tampered Graph V1 set must be denied before D1 write")
                .to_string();
                let during = graph_surface_snapshot(&tx)?;
                tx.rollback()?;
                let after = graph_surface_snapshot(conn)?;
                Ok::<_, anyhow::Error>((error, during, after))
            })?;
            assert!(error.contains("NIR1_GRAPH_SNAPSHOT_EDGES_MISMATCH"));
            assert_eq!(during, before, "rejection must precede every surface write");
            assert_eq!(after, before, "rollback must preserve every Graph surface");
        }
        Ok(())
    }

    #[test]
    fn graph_index_work_control_cancels_before_d1_publish() -> anyhow::Result<()> {
        let (db, runtime, _) = published_graph_fixture()?;
        let before = db.with_read_transaction(|conn| graph_surface_snapshot(conn))?;
        let snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;

        struct StopAt(nir1_entity_relation_index::GraphWorkStage);

        impl nir1_entity_relation_index::GraphWorkControl for StopAt {
            fn check(
                &mut self,
                stage: nir1_entity_relation_index::GraphWorkStage,
            ) -> anyhow::Result<()> {
                if stage == self.0 {
                    anyhow::bail!("NIR1_GRAPH_TEST_CANCELLED_{stage:?}");
                }
                Ok(())
            }
        }

        let (error, during, after) = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let mut control = StopAt(nir1_entity_relation_index::GraphWorkStage::D1);
            let error =
                nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx_with_control(
                    &mut tx,
                    &runtime,
                    snapshot,
                    &mut control,
                )
                .expect_err("D1 work cancellation must abort publication")
                .to_string();
            let during = graph_surface_snapshot(&tx)?;
            tx.rollback()?;
            let after = graph_surface_snapshot(conn)?;
            Ok::<_, anyhow::Error>((error, during, after))
        })?;
        assert!(error.contains("NIR1_GRAPH_TEST_CANCELLED_D1"), "{error}");
        assert_eq!(during, before);
        assert_eq!(after, before);
        Ok(())
    }

    #[test]
    fn a3_revalidation_tracks_registry_and_scene_incarnation_mutations() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;
        let mut typed_request = request(&db);
        for entity in &mut typed_request.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "scene:a3-source".into(),
            };
        }
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?;
        let proof = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        let proof = match proof {
            Nir1EntityRelationDisclosureRead::Eligible(proof) => proof,
            Nir1EntityRelationDisclosureRead::Unavailable { reason } => {
                anyhow::bail!("positive registry fixture was unavailable: {reason}")
            }
        };
        let registry_before = db.with_read_transaction(|conn| {
            super::super::scene_scope::read_narrative_scene_scope(conn, "default-project", "nir1")
        })?;
        let mut registry = registry_before.registry.clone();
        registry
            .timeline_refs
            .push("timeline:registry-mutation".into());
        update_narrative_scene_scope_registry(
            &db,
            NarrativeSceneScopeRegistryUpdatePayload {
                project_id: "default-project".into(),
                request_id: "a3-registry-mutation-request".into(),
                session_id: "a3-registry-session".into(),
                event_uid: "a3-registry-mutation-event".into(),
                base_version: registry_before.registry_revision,
                updated_at: "2026-09-17T00:00:06.000Z".into(),
                registry,
            },
        )?;
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);

        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;
        let mut typed_request = request(&db);
        for entity in &mut typed_request.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "scene:a3-source".into(),
            };
        }
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?;
        let proof = db.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure(conn, "default-project", revision_id, "nir1")
        })?;
        let proof = match proof {
            Nir1EntityRelationDisclosureRead::Eligible(proof) => proof,
            Nir1EntityRelationDisclosureRead::Unavailable { reason } => {
                anyhow::bail!("positive incarnation fixture was unavailable: {reason}")
            }
        };
        let old_incarnation = proof.query_scene_incarnation_id.clone();
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_scene_scope_bindings
                  WHERE project_id = 'default-project' AND scene_id = 'nir1'",
                [],
            )?;
            super::super::ensure_scene_scope_binding_in_tx(
                conn,
                "default-project",
                "nir1",
                "2026-09-17T00:00:07.000Z",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )?;
            Ok(())
        })?;
        let current_incarnation = db.with_read_transaction(|conn| {
            super::super::scene_scope::read_narrative_scene_scope(conn, "default-project", "nir1")
                .map(|scope| scope.binding.scene_incarnation_id)
        })?;
        assert_ne!(old_incarnation, current_incarnation);
        assert!(!db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &proof)
        })?);
        Ok(())
    }

    #[test]
    fn a3_cold_reopen_keeps_exact_revision_and_requires_new_approval_after_rejection(
    ) -> anyhow::Result<()> {
        let path = std::env::temp_dir().join(format!(
            "grimodex-nir1-a3-cold-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let result = (|| -> anyhow::Result<()> {
            let db = Database::new(&path)?;
            db.migrate()?;
            seed_run_and_catalog(&db)?;
            prepare_a3_scope_fixture(&db)?;
            run_incremental_freshness_cycle(&db)?;
            let mut typed_request = request(&db);
            for entity in &mut typed_request.bundle.entities {
                entity.scope.reading = ScopeValue::Exact {
                    value: "scene:a3-source".into(),
                };
            }
            rebind_scope_tokens(&db, &mut typed_request)?;
            let created = create_nir1_entity_relation_revision(&db, typed_request)?;
            approve_typed_revision(&db, "nir1-run", &created)?;
            let revision_id = created["revisionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
                .to_owned();
            let warm = db.with_read_transaction(|conn| {
                evaluate_nir1_entity_relation_disclosure(
                    conn,
                    "default-project",
                    &revision_id,
                    "nir1",
                )
            })?;
            assert!(matches!(
                warm,
                Nir1EntityRelationDisclosureRead::Eligible(_)
            ));
            drop(db);

            let reopened = Database::new(&path)?;
            reopened.migrate()?;
            let cold = reopened.with_read_transaction(|conn| {
                evaluate_nir1_entity_relation_disclosure(
                    conn,
                    "default-project",
                    &revision_id,
                    "nir1",
                )
            })?;
            assert!(matches!(
                cold,
                Nir1EntityRelationDisclosureRead::Eligible(_)
            ));

            append_typed_decision(&reopened, "nir1-run", &created, "rejected")?;
            let old = reopened.with_read_transaction(|conn| {
                evaluate_nir1_entity_relation_disclosure(
                    conn,
                    "default-project",
                    &revision_id,
                    "nir1",
                )
            })?;
            assert!(matches!(
                old,
                Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                    if reason == "revision-not-human-approved"
            ));

            let mut new_request =
                request_for_run(&reopened, "nir1-run", "nir1:a3:cold-new-revision");
            for entity in &mut new_request.bundle.entities {
                entity.scope.reading = ScopeValue::Exact {
                    value: "scene:a3-source".into(),
                };
            }
            rebind_scope_tokens(&reopened, &mut new_request)?;
            let new_created = create_nir1_entity_relation_revision(&reopened, new_request)?;
            approve_typed_revision(&reopened, "nir1-run", &new_created)?;
            let new_revision_id = new_created["revisionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("new typed revision id missing"))?;
            let recovered = reopened.with_read_transaction(|conn| {
                evaluate_nir1_entity_relation_disclosure(
                    conn,
                    "default-project",
                    new_revision_id,
                    "nir1",
                )
            })?;
            assert!(matches!(
                recovered,
                Nir1EntityRelationDisclosureRead::Eligible(_)
            ));
            Ok(())
        })();
        for suffix in ["", "-wal", "-shm"] {
            let mut candidate = path.as_os_str().to_owned();
            candidate.push(suffix);
            let _ = std::fs::remove_file(std::path::PathBuf::from(candidate));
        }
        result
    }

    #[test]
    fn graph_index_publish_failpoint_rolls_back_and_cold_reopens() -> anyhow::Result<()> {
        let path = std::env::temp_dir().join(format!(
            "grimodex-nir1-graph-failpoint-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let result = (|| -> anyhow::Result<()> {
            let db = Database::new(&path)?;
            db.migrate()?;
            let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
            seed_run_and_catalog(&db)?;
            let created = create_nir1_entity_relation_revision(&db, request(&db))?;
            approve_typed_revision(&db, "nir1-run", &created)?;

            let first = db.with_read_transaction(|conn| {
                nir1_entity_relation_index::prepare_graph_index_build(
                    conn,
                    &runtime,
                    "default-project",
                )
            })?;
            db.with_conn_mut(|conn| {
                let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
                nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                    &mut tx, &runtime, first,
                )?;
                tx.commit()?;
                Ok::<_, anyhow::Error>(())
            })?;
            let before = db.with_read_transaction(|conn| graph_surface_snapshot(conn))?;
            let second = db.with_read_transaction(|conn| {
                nir1_entity_relation_index::prepare_graph_index_build(
                    conn,
                    &runtime,
                    "default-project",
                )
            })?;
            db.with_conn(|conn| {
                conn.execute_batch(
                    "CREATE TEMP TRIGGER nir1_graph_failpoint
                       BEFORE UPDATE OF generation
                         ON narrative_semantic_index_metadata
                        WHEN OLD.project_id='default-project'
                         AND OLD.index_key='nir1-reviewed-entity-relation:v1'
                         AND NEW.generation=2
                     BEGIN
                       SELECT RAISE(ABORT, 'NIR1_GRAPH_FAILPOINT');
                     END;",
                )?;
                Ok::<_, anyhow::Error>(())
            })?;

            db.with_conn_mut(|conn| {
                let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
                let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                    &mut tx, &runtime, second,
                )
                .expect_err("metadata failpoint must abort the publication")
                .to_string();
                assert!(error.contains("NIR1_GRAPH_FAILPOINT"), "{error}");
                let during = graph_surface_snapshot(&tx)?;
                assert_ne!(
                    during, before,
                    "D1/V1 writes must be observable before the failpoint rollback"
                );
                tx.rollback()?;
                let after = graph_surface_snapshot(conn)?;
                assert_eq!(after, before, "rollback must remove all partial surfaces");
                Ok::<_, anyhow::Error>(())
            })?;
            drop(runtime);
            drop(db);

            let cold_db = Database::new(&path)?;
            cold_db.migrate()?;
            let cold = cold_db.with_read_transaction(|conn| graph_surface_snapshot(conn))?;
            assert_eq!(
                cold, before,
                "cold reopen must retain the prior generation only"
            );
            assert_graph_binding_usable(&cold_db)?;
            Ok(())
        })();
        for suffix in ["", "-wal", "-shm"] {
            let mut candidate = path.as_os_str().to_owned();
            candidate.push(suffix);
            let _ = std::fs::remove_file(std::path::PathBuf::from(candidate));
        }
        result
    }

    #[test]
    fn a3_principal_and_material_axes_require_constrained_positive_matches() {
        let reader = NarrativeScopePrincipalV1::Reader {};
        let alice = NarrativeScopePrincipalV1::Character {
            reference: "nir1-alice".into(),
        };
        let bob = NarrativeScopePrincipalV1::Character {
            reference: "nir1-bob".into(),
        };
        assert!(super::principal_matches(&reader, &reader));
        assert!(super::principal_matches(&alice, &alice));
        assert!(!super::principal_matches(&alice, &bob));
        assert!(!super::principal_matches(&alice, &reader));

        let exact = |reference: &str| NarrativeScopeConstraintV1::Exact {
            reference: reference.into(),
        };
        let query = grimodex_core::narrative_scene_scope::NarrativeSceneScopeBindingV1 {
            schema_version: 1,
            project_id: "p".into(),
            scene_id: "s2".into(),
            scene_incarnation_id: "i2".into(),
            compatibility_marker: NarrativeScopeCompatibilityMarkerV1::Explicit,
            query_identity: NarrativeSceneQueryIdentityV1 {
                timeline: exact("timeline:main"),
                worldline: exact("worldline:prime"),
                narrative_layer: exact("layer:manuscript"),
            },
            material_constraint: NarrativeSceneMaterialConstraintV1 {
                timeline: NarrativeScopeConstraintV1::Any,
                worldline: NarrativeScopeConstraintV1::Any,
                narrative_layer: NarrativeScopeConstraintV1::Any,
            },
            knowledge_holder: reader.clone(),
            audience: reader,
            version: 1,
            source_token: "token".into(),
            updated_at: "now".into(),
        };
        let mut material = query.clone();
        material.material_constraint = NarrativeSceneMaterialConstraintV1 {
            timeline: exact("timeline:main"),
            worldline: exact("worldline:prime"),
            narrative_layer: exact("layer:manuscript"),
        };
        assert!(super::material_constraints_match_query(&material, &query));
        for (axis, replacement) in [
            ("timeline", "timeline:other"),
            ("worldline", "worldline:other"),
            ("narrative_layer", "layer:other"),
        ] {
            let mut mismatch = material.clone();
            match axis {
                "timeline" => mismatch.material_constraint.timeline = exact(replacement),
                "worldline" => mismatch.material_constraint.worldline = exact(replacement),
                _ => mismatch.material_constraint.narrative_layer = exact(replacement),
            }
            assert!(!super::material_constraints_match_query(&mismatch, &query));
        }
    }

    #[test]
    fn a3_fresh_approved_revision_rejects_all_material_scope_axis_mismatches() -> anyhow::Result<()>
    {
        for mismatch in ["timeline", "worldline", "layer", "holder", "audience"] {
            let db = current_schema_memory()?;
            seed_run_and_catalog(&db)?;
            prepare_a3_scope_fixture(&db)?;
            run_incremental_freshness_cycle(&db)?;

            let source = db.with_read_transaction(|conn| {
                super::super::scene_scope::read_narrative_scene_scope(
                    conn,
                    "default-project",
                    "a3-source",
                )
            })?;
            let mut updated = source.binding.clone();
            let exact = |reference: &str| NarrativeScopeConstraintV1::Exact {
                reference: reference.into(),
            };
            match mismatch {
                "timeline" => updated.material_constraint.timeline = exact("timeline:other"),
                "worldline" => updated.material_constraint.worldline = exact("worldline:other"),
                "layer" => updated.material_constraint.narrative_layer = exact("layer:other"),
                "holder" => {
                    updated.knowledge_holder = NarrativeScopePrincipalV1::Character {
                        reference: "nir1-alice".into(),
                    }
                }
                "audience" => {
                    updated.audience = NarrativeScopePrincipalV1::Character {
                        reference: "nir1-alice".into(),
                    }
                }
                _ => unreachable!(),
            }
            update_narrative_scene_scope(
                &db,
                NarrativeSceneScopeUpdatePayload {
                    project_id: "default-project".into(),
                    scene_id: "a3-source".into(),
                    request_id: format!("a3-{mismatch}-mismatch-request"),
                    session_id: "a3-scope-session".into(),
                    event_uid: format!("a3-{mismatch}-mismatch-event"),
                    base_version: source.binding.version,
                    updated_at: "2026-09-17T00:00:06.000Z".into(),
                    scope: super::super::scene_scope::NarrativeSceneScopeUpdateV1 {
                        schema_version: updated.schema_version,
                        compatibility_marker: updated.compatibility_marker,
                        query_identity: updated.query_identity,
                        material_constraint: updated.material_constraint,
                        knowledge_holder: updated.knowledge_holder,
                        audience: updated.audience,
                    },
                },
            )?;
            run_incremental_freshness_cycle(&db)?;

            let mut typed_request = request(&db);
            for entity in &mut typed_request.bundle.entities {
                entity.scope.reading = ScopeValue::Exact {
                    value: "scene:a3-source".into(),
                };
            }
            rebind_scope_tokens(&db, &mut typed_request)?;
            let created = create_nir1_entity_relation_revision(&db, typed_request)?;
            let revision_id = created["revisionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
                .to_owned();
            approve_typed_revision(&db, "nir1-run", &created)?;
            let a2 = db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
            })?;
            assert!(
                matches!(a2, Nir1EntityRelationRevisionRead::Available(_)),
                "A2 must be available for fresh {mismatch} mismatch revision"
            );
            let fresh_a3 = db.with_read_transaction(|conn| {
                evaluate_nir1_entity_relation_disclosure(
                    conn,
                    "default-project",
                    &revision_id,
                    "nir1",
                )
            })?;
            assert!(
                matches!(
                    fresh_a3,
                    Nir1EntityRelationDisclosureRead::Unavailable { ref reason }
                        if reason == "a3-material-scope-mismatch"
                ),
                "fresh A3 must reject {mismatch} mismatch: {fresh_a3:?}"
            );
        }
        Ok(())
    }

    #[test]
    fn a3_scope_axes_fail_closed_and_keep_strict_reading_boundaries() -> anyhow::Result<()> {
        let authority = build_narrative_project_scope_authority_v1(
            "a3-axes",
            &[
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s1".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s2".into(),
                    raw_story_key: Some("a1".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s3".into(),
                    raw_story_key: Some("a2".into()),
                },
            ],
        )?;
        let s1 = authority
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:s1")
            .expect("s1 mapping");
        let s2 = authority
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:s2")
            .expect("s2 mapping");
        let s3 = authority
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:s3")
            .expect("s3 mapping");
        assert_eq!(
            super::temporal_position(s1, s2, &authority, "reading"),
            Some(std::cmp::Ordering::Less)
        );
        assert_eq!(
            super::temporal_position(s2, s2, &authority, "reading"),
            Some(std::cmp::Ordering::Equal)
        );
        assert_eq!(
            super::temporal_position(s3, s2, &authority, "reading"),
            Some(std::cmp::Ordering::Greater)
        );

        for value in [
            ScopeValue::LegacyAbsent,
            ScopeValue::Unresolved,
            ScopeValue::Unavailable {
                reason: "unknown".into(),
            },
        ] {
            assert!(super::scope_value_is_unavailable(&value));
            assert!(super::find_reading_mapping(&authority, &value).is_none());
            assert!(super::find_story_mapping(&authority, &value).is_none());
            assert!(super::find_auto_mapping(&authority, &value).is_none());
        }
        assert!(super::find_reading_mapping(
            &authority,
            &ScopeValue::Any {
                purpose: Some("a3-test".into()),
            }
        )
        .is_none());

        let ambiguous = build_narrative_project_scope_authority_v1(
            "a3-ambiguous",
            &[
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s1".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s2".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s3".into(),
                    raw_story_key: None,
                },
            ],
        )?;
        let ambiguous_s2 = ambiguous
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:s2")
            .expect("ambiguous s2 mapping");
        let ambiguous_s3 = ambiguous
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:s3")
            .expect("ambiguous s3 mapping");
        assert_eq!(
            super::inherited_story_key(&ambiguous, &ambiguous_s2.scene_ref),
            super::A3StoryKeyStatus::Ambiguous
        );
        assert_eq!(
            super::temporal_position(ambiguous_s2, ambiguous_s3, &ambiguous, "story"),
            None
        );
        Ok(())
    }

    #[test]
    fn a3_phase_resolver_matches_shared_ts_fixture() -> anyhow::Result<()> {
        let cases: Value = serde_json::from_str(include_str!("phase-cases.json"))?;
        for case in cases
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("phase cases must be an array"))?
        {
            let mut scene_values = case["scenes"]
                .as_array()
                .ok_or_else(|| anyhow::anyhow!("phase case scenes missing"))?
                .iter()
                .map(|scene| {
                    Ok((
                        scene["sortOrder"]
                            .as_str()
                            .ok_or_else(|| anyhow::anyhow!("phase sort order missing"))?
                            .to_owned(),
                        scene["sceneId"]
                            .as_str()
                            .ok_or_else(|| anyhow::anyhow!("phase scene id missing"))?
                            .to_owned(),
                        scene["rawStoryKey"].as_str().map(str::to_owned),
                    ))
                })
                .collect::<anyhow::Result<Vec<_>>>()?;
            scene_values.sort_by(|left, right| left.0.cmp(&right.0).then(left.1.cmp(&right.1)));
            let scenes = scene_values
                .into_iter()
                .map(
                    |(_, scene_id, raw_story_key)| NarrativeProjectScopeAuthoritySceneInputV1 {
                        scene_id,
                        raw_story_key,
                    },
                )
                .collect::<Vec<_>>();
            let authority = build_narrative_project_scope_authority_v1("phase-parity", &scenes)?;
            let query_scene_id = case["querySceneId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("phase query scene missing"))?;
            let query_mapping = authority
                .mappings
                .iter()
                .find(|mapping| mapping.scene_ref == format!("scene:{query_scene_id}"))
                .ok_or_else(|| anyhow::anyhow!("phase query mapping missing"))?;
            let mode = case["mode"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("phase mode missing"))?;
            let axis = super::super::retrieval_admission::scene_axis::resolve(
                &authority,
                mode,
                query_scene_id,
            )?;
            let phase_rows = case["phases"]
                .as_array()
                .ok_or_else(|| anyhow::anyhow!("phase rows missing"))?
                .iter()
                .map(|phase| {
                    Ok(A3PhaseRow {
                        id: phase["id"]
                            .as_str()
                            .ok_or_else(|| anyhow::anyhow!("phase id missing"))?
                            .to_owned(),
                        label: phase["label"]
                            .as_str()
                            .ok_or_else(|| anyhow::anyhow!("phase label missing"))?
                            .to_owned(),
                        anchor_scene_id: phase["anchorNodeId"].as_str().map(str::to_owned),
                        created_at: phase["createdAt"]
                            .as_str()
                            .ok_or_else(|| anyhow::anyhow!("phase createdAt missing"))?
                            .to_owned(),
                        context_mode_override: None,
                        version: 0,
                    })
                })
                .collect::<anyhow::Result<Vec<_>>>()?;
            let phase_value = case["phaseValue"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("phase value missing"))?;
            let result = resolve_a3_phase_value(
                &phase_rows,
                phase_value,
                &authority,
                query_mapping,
                mode,
                axis.axis_used.as_deref().unwrap_or("reading"),
            );
            assert_eq!(
                json!({ "eligible": result.is_none(), "reason": result }),
                case["expected"],
                "{}",
                case["id"].as_str().unwrap_or("unknown")
            );
        }
        Ok(())
    }

    #[test]
    fn a3_phase_visibility_folds_base_and_applicable_overrides() -> anyhow::Result<()> {
        let authority = build_narrative_project_scope_authority_v1(
            "a3-phase-visibility",
            &[
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s1".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s2".into(),
                    raw_story_key: Some("a1".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s3".into(),
                    raw_story_key: Some("a2".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s4".into(),
                    raw_story_key: Some("a3".into()),
                },
            ],
        )?;
        let query = |scene_id: &str| {
            authority
                .mappings
                .iter()
                .find(|mapping| mapping.scene_ref == format!("scene:{scene_id}"))
                .expect("phase fixture query mapping")
        };
        let phase = |id: &str,
                     anchor: &str,
                     label: &str,
                     created_at: &str,
                     context_mode_override: Option<&str>,
                     version: i64| A3PhaseRow {
            id: id.into(),
            anchor_scene_id: Some(anchor.into()),
            label: label.into(),
            created_at: created_at.into(),
            context_mode_override: context_mode_override.map(str::to_owned),
            version,
        };
        let phase_set = super::A3PhaseSet {
            base_context_mode: "mentioned".into(),
            phases: vec![
                phase(
                    "p-hidden",
                    "s1",
                    "Hidden",
                    "2026-09-17T00:00:01.000Z",
                    Some("hidden"),
                    1,
                ),
                phase(
                    "p-inherit",
                    "s2",
                    "Inherit",
                    "2026-09-17T00:00:02.000Z",
                    None,
                    2,
                ),
                phase(
                    "p-visible",
                    "s3",
                    "Visible",
                    "2026-09-17T00:00:03.000Z",
                    Some("always"),
                    3,
                ),
                phase(
                    "p-future-hidden",
                    "s4",
                    "Future hidden",
                    "2026-09-17T00:00:04.000Z",
                    Some("hidden"),
                    4,
                ),
            ],
        };
        let statuses = super::build_a3_story_status_index(&authority);

        let before_visible = super::resolve_a3_phase_set(
            &phase_set,
            "draft",
            &authority,
            query("s2"),
            "reading",
            "reading",
            &statuses,
        );
        assert_eq!(before_visible.reason, Some("a3-phase-context-unavailable"));
        assert_eq!(before_visible.effective_context_mode, "hidden");
        assert_eq!(
            before_visible
                .applicable
                .iter()
                .map(|phase| phase.id.as_str())
                .collect::<Vec<_>>(),
            ["p-hidden", "p-inherit"]
        );

        let later_visible = super::resolve_a3_phase_set(
            &phase_set,
            "draft",
            &authority,
            query("s3"),
            "reading",
            "reading",
            &statuses,
        );
        assert_eq!(later_visible.reason, None);
        assert_eq!(later_visible.effective_context_mode, "always");
        assert_eq!(
            later_visible
                .applicable
                .iter()
                .map(|phase| phase.id.as_str())
                .collect::<Vec<_>>(),
            ["p-hidden", "p-inherit", "p-visible"]
        );

        let future_hidden = super::resolve_a3_phase_set(
            &phase_set,
            "draft",
            &authority,
            query("s4"),
            "reading",
            "reading",
            &statuses,
        );
        assert_eq!(future_hidden.reason, Some("a3-phase-context-unavailable"));
        assert_eq!(future_hidden.effective_context_mode, "hidden");

        let explicit_future = super::resolve_a3_phase_set(
            &phase_set,
            "p-future-hidden",
            &authority,
            query("s2"),
            "reading",
            "reading",
            &statuses,
        );
        assert_eq!(explicit_future.reason, Some("a3-phase-future"));

        let base_hidden_set = super::A3PhaseSet {
            base_context_mode: "hidden".into(),
            phases: Vec::new(),
        };
        let base_hidden = super::resolve_a3_phase_set(
            &base_hidden_set,
            "draft",
            &authority,
            query("s2"),
            "reading",
            "reading",
            &statuses,
        );
        assert_eq!(base_hidden.reason, Some("a3-phase-context-unavailable"));
        assert_eq!(base_hidden.effective_context_mode, "hidden");
        Ok(())
    }

    #[test]
    fn a3_phase_created_at_matches_ts_mixed_timestamp_ordering() -> anyhow::Result<()> {
        let authority = build_narrative_project_scope_authority_v1(
            "a3-phase-created-at",
            &[NarrativeProjectScopeAuthoritySceneInputV1 {
                scene_id: "s1".into(),
                raw_story_key: Some("a0".into()),
            }],
        )?;
        let query = authority
            .mappings
            .first()
            .expect("phase timestamp query mapping");
        let statuses = super::build_a3_story_status_index(&authority);
        let phase_set = super::A3PhaseSet {
            base_context_mode: "mentioned".into(),
            phases: vec![
                super::A3PhaseRow {
                    id: "phase-old-sqlite".into(),
                    anchor_scene_id: Some("s1".into()),
                    label: "Old SQLite timestamp".into(),
                    created_at: "2026-09-17 00:00:01.000".into(),
                    context_mode_override: Some("always".into()),
                    version: 1,
                },
                super::A3PhaseRow {
                    id: "phase-new-rfc3339".into(),
                    anchor_scene_id: Some("s1".into()),
                    label: "New RFC3339 timestamp".into(),
                    created_at: "2026-09-17T00:00:02.000Z".into(),
                    context_mode_override: Some("hidden".into()),
                    version: 2,
                },
            ],
        };
        let resolution = super::resolve_a3_phase_set(
            &phase_set, "draft", &authority, query, "reading", "reading", &statuses,
        );
        assert_eq!(resolution.reason, Some("a3-phase-context-unavailable"));
        assert_eq!(resolution.effective_context_mode, "hidden");
        assert_eq!(
            resolution
                .applicable
                .iter()
                .map(|phase| phase.id.as_str())
                .collect::<Vec<_>>(),
            ["phase-old-sqlite", "phase-new-rfc3339"]
        );

        assert_eq!(
            super::parse_phase_created_at("2026-09-17 00:00:01.000"),
            super::parse_phase_created_at("2026-09-17T00:00:01.000Z")
        );
        assert!(super::is_sqlite_utc_timestamp_shape(
            "2026-09-17 00:00:01.1"
        ));
        assert!(super::parse_phase_created_at("2026-09-17 00:00:01.1").is_some());
        assert!(super::is_sqlite_utc_timestamp_shape(
            "2026-09-17 00:00:01.123456789"
        ));
        assert!(super::parse_phase_created_at("2026-09-17 00:00:01.123456789").is_some());
        assert!(!super::is_sqlite_utc_timestamp_shape(
            "2026-09-17 00:00:01."
        ));
        assert!(!super::is_sqlite_utc_timestamp_shape(
            "2026-09-17 00:00:01.1234567890"
        ));
        assert!(!super::is_sqlite_utc_timestamp_shape(
            "2026-9-17 00:00:01.000"
        ));
        assert!(super::parse_phase_created_at("2026-9-17 00:00:01.000").is_none());

        let invalid_phase_set = super::A3PhaseSet {
            base_context_mode: "mentioned".into(),
            phases: vec![
                super::A3PhaseRow {
                    id: "phase-invalid-hidden".into(),
                    anchor_scene_id: Some("s1".into()),
                    label: "Invalid hidden timestamp".into(),
                    created_at: "invalid-Z".into(),
                    context_mode_override: Some("hidden".into()),
                    version: 1,
                },
                super::A3PhaseRow {
                    id: "phase-invalid-visible".into(),
                    anchor_scene_id: Some("s1".into()),
                    label: "Invalid visible timestamp".into(),
                    created_at: "invalid-a".into(),
                    context_mode_override: Some("always".into()),
                    version: 2,
                },
            ],
        };
        let invalid_resolution = super::resolve_a3_phase_set(
            &invalid_phase_set,
            "draft",
            &authority,
            query,
            "reading",
            "reading",
            &statuses,
        );
        assert_eq!(invalid_resolution.reason, Some("a3-phase-unavailable"));

        let unpadded_phase_set = super::A3PhaseSet {
            base_context_mode: "mentioned".into(),
            phases: vec![
                super::A3PhaseRow {
                    id: "phase-unpadded-hidden".into(),
                    anchor_scene_id: Some("s1".into()),
                    label: "Unpadded hidden timestamp".into(),
                    created_at: "2026-9-17 00:00:01.000".into(),
                    context_mode_override: Some("hidden".into()),
                    version: 1,
                },
                super::A3PhaseRow {
                    id: "phase-padded-visible".into(),
                    anchor_scene_id: Some("s1".into()),
                    label: "Padded visible timestamp".into(),
                    created_at: "2026-09-17 00:00:02.000".into(),
                    context_mode_override: Some("always".into()),
                    version: 2,
                },
            ],
        };
        let unpadded_resolution = super::resolve_a3_phase_set(
            &unpadded_phase_set,
            "draft",
            &authority,
            query,
            "reading",
            "reading",
            &statuses,
        );
        assert_eq!(unpadded_resolution.reason, Some("a3-phase-unavailable"));
        Ok(())
    }

    #[test]
    fn a3_auto_duplicate_story_authority_fails_closed_before_phase_fold() -> anyhow::Result<()> {
        let authority = build_narrative_project_scope_authority_v1(
            "a3-auto-duplicate",
            &[
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s1".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "s2".into(),
                    raw_story_key: Some("a0".into()),
                },
            ],
        )?;
        let query = authority
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:s2")
            .expect("duplicate story query mapping");
        let statuses = super::build_a3_story_status_index(&authority);
        assert_eq!(
            statuses.status(&query.scene_ref),
            super::A3StoryKeyStatus::Ambiguous
        );
        let phase_set = super::A3PhaseSet {
            base_context_mode: "mentioned".into(),
            phases: Vec::new(),
        };
        let resolution = super::resolve_a3_phase_set(
            &phase_set, "draft", &authority, query, "auto", "story", &statuses,
        );
        assert_eq!(resolution.reason, Some("a3-phase-story-unavailable"));
        Ok(())
    }

    #[test]
    fn a3_auto_story_rejects_an_ambiguous_phase_anchor_for_a_resolved_query() -> anyhow::Result<()>
    {
        let authority = build_narrative_project_scope_authority_v1(
            "a3-auto-phase-duplicate",
            &[
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "duplicate-a".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "duplicate-b".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "query".into(),
                    raw_story_key: Some("b0".into()),
                },
            ],
        )?;
        let query = authority
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:query")
            .expect("resolved query mapping");
        let statuses = super::build_a3_story_status_index(&authority);
        assert_eq!(
            statuses.status(&query.scene_ref),
            super::A3StoryKeyStatus::Resolved("b0".into())
        );
        let phase_set = super::A3PhaseSet {
            base_context_mode: "mentioned".into(),
            phases: vec![super::A3PhaseRow {
                id: "phase-ambiguous".into(),
                anchor_scene_id: Some("duplicate-a".into()),
                label: "Ambiguous anchor".into(),
                created_at: "2026-09-17T00:00:01.000Z".into(),
                context_mode_override: None,
                version: 1,
            }],
        };
        let resolution = super::resolve_a3_phase_set(
            &phase_set, "draft", &authority, query, "auto", "story", &statuses,
        );
        assert_eq!(resolution.reason, Some("a3-phase-story-unavailable"));
        Ok(())
    }

    #[test]
    fn a3_auto_story_ignores_unrelated_duplicate_story_scenes() -> anyhow::Result<()> {
        let authority = build_narrative_project_scope_authority_v1(
            "a3-auto-unrelated-duplicate",
            &[
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "duplicate-a".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "duplicate-b".into(),
                    raw_story_key: Some("a0".into()),
                },
                NarrativeProjectScopeAuthoritySceneInputV1 {
                    scene_id: "query".into(),
                    raw_story_key: Some("b0".into()),
                },
            ],
        )?;
        let query = authority
            .mappings
            .iter()
            .find(|mapping| mapping.scene_ref == "scene:query")
            .expect("resolved query mapping");
        let statuses = super::build_a3_story_status_index(&authority);
        let phase_set = super::A3PhaseSet {
            base_context_mode: "mentioned".into(),
            phases: vec![super::A3PhaseRow {
                id: "phase-query".into(),
                anchor_scene_id: Some("query".into()),
                label: "Query phase".into(),
                created_at: "2026-09-17T00:00:01.000Z".into(),
                context_mode_override: None,
                version: 1,
            }],
        };
        let resolution = super::resolve_a3_phase_set(
            &phase_set, "draft", &authority, query, "auto", "story", &statuses,
        );
        assert_eq!(resolution.reason, None);
        assert_eq!(resolution.effective_context_mode, "mentioned");
        assert_eq!(
            resolution
                .applicable
                .iter()
                .map(|phase| phase.id.as_str())
                .collect::<Vec<_>>(),
            ["phase-query"]
        );
        Ok(())
    }

    #[test]
    fn a3_reveal_pair_order_matches_shared_ts_fixture() -> anyhow::Result<()> {
        let cases: Value = serde_json::from_str(include_str!("reveal-cases.json"))?;
        for case in cases
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("reveal cases must be an array"))?
        {
            let mut scene_values = case["scenes"]
                .as_array()
                .ok_or_else(|| anyhow::anyhow!("reveal case scenes missing"))?
                .iter()
                .map(|scene| {
                    Ok((
                        scene["sortOrder"]
                            .as_str()
                            .ok_or_else(|| anyhow::anyhow!("reveal sort order missing"))?
                            .to_owned(),
                        scene["sceneId"]
                            .as_str()
                            .ok_or_else(|| anyhow::anyhow!("reveal scene id missing"))?
                            .to_owned(),
                        scene["rawStoryKey"].as_str().map(str::to_owned),
                    ))
                })
                .collect::<anyhow::Result<Vec<_>>>()?;
            scene_values.sort_by(|left, right| left.0.cmp(&right.0).then(left.1.cmp(&right.1)));
            let scenes = scene_values
                .into_iter()
                .map(
                    |(_, scene_id, raw_story_key)| NarrativeProjectScopeAuthoritySceneInputV1 {
                        scene_id,
                        raw_story_key,
                    },
                )
                .collect::<Vec<_>>();
            let authority = build_narrative_project_scope_authority_v1("reveal-parity", &scenes)?;
            let left_scene_id = case["leftSceneId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("reveal left scene missing"))?;
            let right_scene_id = case["rightSceneId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("reveal right scene missing"))?;
            let left = authority
                .mappings
                .iter()
                .find(|mapping| mapping.scene_ref == format!("scene:{left_scene_id}"))
                .ok_or_else(|| anyhow::anyhow!("reveal left mapping missing"))?;
            let right = authority
                .mappings
                .iter()
                .find(|mapping| mapping.scene_ref == format!("scene:{right_scene_id}"))
                .ok_or_else(|| anyhow::anyhow!("reveal right mapping missing"))?;
            let mode = case["mode"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("reveal mode missing"))?;
            let axis = super::super::retrieval_admission::scene_axis::resolve(
                &authority,
                mode,
                right_scene_id,
            )?;
            let axis = axis.axis_used.as_deref().unwrap_or("reading");
            let statuses = super::build_a3_story_status_index(&authority);
            let actual = super::reveal_temporal_position(left, right, &statuses, axis)
                .map(|order| order as i32)
                .ok_or_else(|| anyhow::anyhow!("reveal order unavailable"))?;
            let expected = case["expected"]
                .as_i64()
                .ok_or_else(|| anyhow::anyhow!("reveal expected order missing"))?;
            assert_eq!(
                actual.signum(),
                (expected as i32).signum(),
                "{}",
                case["id"]
            );
        }
        Ok(())
    }

    fn published_graph_fixture() -> anyhow::Result<(
        crate::Database,
        super::super::nir1_chronicle_index::NirChronicleIndexRuntime,
        serde_json::Value,
    )> {
        let db = current_schema_memory()?;
        let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx, &runtime, snapshot,
            )?;
            tx.commit()?;
            Ok::<_, anyhow::Error>(())
        })?;
        Ok((db, runtime, created))
    }

    fn assert_graph_binding_usable(db: &crate::Database) -> anyhow::Result<()> {
        assert!(db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_registered(
                conn,
                "default-project",
                nir1_entity_relation_index::INDEX_KEY,
            )
        })?);
        assert!(db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_complete_registered(
                conn,
                "default-project",
                nir1_entity_relation_index::INDEX_KEY,
            )
        })?);
        Ok(())
    }

    /// GDV/1: what Verify reports for a coherent Graph binding that is dirty (or
    /// whose Freshness is not current). Before GDV/1 it counted such a binding as
    /// incomplete reserved footprint and put its Edges in
    /// `edge_ids_with_unresolvable_consumer_scope`.
    fn assert_graph_verify_excludes_not_current_graph(db: &crate::Database) -> anyhow::Result<()> {
        let (digest_check, generation_check) = db.with_read_transaction(|conn| {
            super::super::verify_coverage::verify_semantic_index_checks(conn, "default-project")
        })?;
        assert!(
            digest_check.is_consistent() && generation_check.is_consistent(),
            "a recognized not-current Graph is a declared footprint (GDV-R7)"
        );
        assert!(digest_check.incomplete.is_empty());
        assert!(generation_check.incomplete.is_empty());
        let report = db.with_read_transaction(|conn| {
            super::super::restore_rebuild::verify_narrative_dependency_graph_for_project(
                conn,
                "default-project",
            )
        })?;
        assert!(
            report.edge_ids_with_unresolvable_consumer_scope.is_empty(),
            "a recognized not-current Graph's Edges are outside the unresolvable-scope check"
        );
        assert!(report.edge_ids_with_missing_source.is_empty());
        // "Visible to Verify" is kept by the excluded-consumer field.
        let graph_edge_count: i64 = db.with_conn(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM narrative_dependency_edges
                  WHERE project_id='default-project' AND consumer_kind='semantic-index'
                    AND consumer_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })?;
        assert!(graph_edge_count > 0);
        assert_eq!(
            report.consumers_excluded_not_current,
            vec![super::super::restore_rebuild::VerifyExcludedConsumer {
                consumer_kind: "semantic-index".to_string(),
                consumer_key: nir1_entity_relation_index::INDEX_KEY.to_string(),
                edge_count: usize::try_from(graph_edge_count)?,
            }],
            "the excluded Graph stays visible to Verify"
        );
        Ok(())
    }

    #[derive(Debug, PartialEq)]
    struct GraphSurfaceSnapshot(Vec<Vec<Vec<rusqlite::types::Value>>>);

    fn graph_surface_snapshot(conn: &rusqlite::Connection) -> anyhow::Result<GraphSurfaceSnapshot> {
        const QUERIES: [&str; 7] = [
            "SELECT project_id,index_key,generation,built_at,source_digest,
                    dependency_set_digest,dirty_cache_flag,producer_id,producer_version
               FROM narrative_semantic_index_metadata
              WHERE project_id='default-project'
                AND index_key='nir1-reviewed-entity-relation:v1'",
            "SELECT id,project_id,consumer_kind,consumer_key,producer_id,
                    producer_generation,dependency_set_digest,state,created_at
               FROM narrative_dependency_declaration_sets
              WHERE project_id='default-project'
                AND consumer_kind='semantic-index'
                AND consumer_key='nir1-reviewed-entity-relation:v1'
              ORDER BY producer_generation,id",
            "SELECT entry.id,entry.declaration_set_id,entry.source_object_identity,
                    entry.dependency_key,entry.dependency_role,
                    entry.role_contract_version,entry.selector_json,
                    entry.selector_digest,entry.created_at
               FROM narrative_dependency_declaration_entries entry
               JOIN narrative_dependency_declaration_sets set_row
                 ON set_row.id=entry.declaration_set_id
              WHERE set_row.project_id='default-project'
                AND set_row.consumer_kind='semantic-index'
                AND set_row.consumer_key='nir1-reviewed-entity-relation:v1'
              ORDER BY entry.declaration_set_id,entry.source_object_identity,entry.id",
            "SELECT project_id,consumer_kind,consumer_key,
                    active_declaration_set_id,producer_id,producer_generation,
                    version,updated_at
               FROM narrative_dependency_declaration_heads
              WHERE project_id='default-project'
                AND consumer_kind='semantic-index'
                AND consumer_key='nir1-reviewed-entity-relation:v1'",
            "SELECT id,project_id,consumer_kind,consumer_key,
                    source_object_identity,read_set_json,
                    generated_by_transaction_id,created_at,owning_run_id
               FROM narrative_dependency_edges
              WHERE project_id='default-project'
                AND consumer_kind='semantic-index'
                AND consumer_key='nir1-reviewed-entity-relation:v1'
              ORDER BY source_object_identity,id",
            "SELECT state.edge_id,state.project_id,state.evidence_freshness,
                    state.reason_code,state.build_action,
                    state.evaluated_at_epoch_id,state.evaluated_at
               FROM narrative_dependency_edge_states state
               JOIN narrative_dependency_edges edge ON edge.id=state.edge_id
              WHERE edge.project_id='default-project'
                AND edge.consumer_kind='semantic-index'
                AND edge.consumer_key='nir1-reviewed-entity-relation:v1'
              ORDER BY state.edge_id",
            "SELECT project_id,consumer_kind,consumer_key,evidence_freshness,
                    build_action,semantic_epoch_id,last_evaluated_run_id,
                    dependency_set_digest,updated_at
               FROM narrative_consumer_freshness
              WHERE project_id='default-project'
                AND consumer_kind='semantic-index'
                AND consumer_key='nir1-reviewed-entity-relation:v1'",
        ];
        let mut surfaces = Vec::with_capacity(QUERIES.len());
        for query in QUERIES {
            let mut statement = conn.prepare(query)?;
            let column_count = statement.column_count();
            let rows = statement
                .query_map([], |row| {
                    (0..column_count)
                        .map(|index| row.get(index))
                        .collect::<rusqlite::Result<Vec<_>>>()
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            surfaces.push(rows);
        }
        Ok(GraphSurfaceSnapshot(surfaces))
    }

    #[test]
    fn graph_index_runtime_cancellation_and_replacement_preserve_generation() -> anyhow::Result<()>
    {
        let (db, runtime, created) = published_graph_fixture()?;
        let stale_source = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let before_source_failure = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation,dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(before_source_failure, (1, 0));
        append_typed_decision(&db, "nir1-run", &created, "rejected")?;
        let stale_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &runtime,
                stale_source,
            )
            .expect_err("source mutation must invalidate Graph publication");
            tx.rollback()?;
            Ok(error.to_string())
        })?;
        assert!(stale_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"));
        let source_failure_state = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation,dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(source_failure_state, (1, 1));

        let (db, runtime, _) = published_graph_fixture()?;
        let freshness_failure = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_consumer_freshness
                  WHERE project_id='default-project'
                    AND consumer_kind='semantic-index'
                    AND consumer_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
            )?;
            Ok::<_, anyhow::Error>(())
        })?;
        let freshness_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &runtime,
                freshness_failure,
            )
            .expect_err("missing Graph Freshness must abort publication");
            tx.rollback()?;
            Ok::<_, anyhow::Error>(error.to_string())
        })?;
        assert!(freshness_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"));
        let freshness_state = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation,dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(freshness_state, (1, 0));

        let (db, runtime, _) = published_graph_fixture()?;
        let paused = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        runtime.pause()?;
        let paused_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx, &runtime, paused,
            )
            .expect_err("paused runtime must cancel Graph publication");
            tx.rollback()?;
            Ok::<_, anyhow::Error>(error.to_string())
        })?;
        assert!(paused_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"));
        assert_graph_binding_usable(&db)?;

        runtime.resume()?;
        let resumed_old = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        runtime.pause()?;
        runtime.resume()?;
        let resumed_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &runtime,
                resumed_old,
            )
            .expect_err("pause/resume epoch rotation must invalidate old Graph publication");
            tx.rollback()?;
            Ok::<_, anyhow::Error>(error.to_string())
        })?;
        assert!(resumed_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"));
        assert_graph_binding_usable(&db)?;
        let resumed_new = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let resumed_binding = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let binding = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &runtime,
                resumed_new,
            )?;
            tx.commit()?;
            Ok::<_, anyhow::Error>(binding)
        })?;
        assert_eq!(resumed_binding.generation, 2);

        let (db, runtime, _) = published_graph_fixture()?;
        let stopped = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        runtime.stop()?;
        let stopped_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx, &runtime, stopped,
            )
            .expect_err("stopped runtime must cancel Graph publication");
            tx.rollback()?;
            Ok::<_, anyhow::Error>(error.to_string())
        })?;
        assert!(stopped_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"));
        assert_graph_binding_usable(&db)?;

        let (db, runtime, _) = published_graph_fixture()?;
        let embedding_replaced = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        runtime.bind_embedding_generation(7)?;
        let embedding_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &runtime,
                embedding_replaced,
            )
            .expect_err("embedding runtime replacement must invalidate Graph publication");
            tx.rollback()?;
            Ok::<_, anyhow::Error>(error.to_string())
        })?;
        assert!(embedding_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"));
        assert_graph_binding_usable(&db)?;

        let (db, runtime, _) = published_graph_fixture()?;
        let owner_replaced = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let replacement_runtime =
            super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 2);
        let owner_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &replacement_runtime,
                owner_replaced,
            )
            .expect_err("runtime owner replacement must invalidate Graph publication");
            tx.rollback()?;
            Ok::<_, anyhow::Error>(error.to_string())
        })?;
        assert!(owner_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"));
        assert_graph_binding_usable(&db)?;

        let (db, runtime, _) = published_graph_fixture()?;
        let connection_replaced = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let replacement_db = current_schema_memory()?;
        let replacement_connection_runtime =
            super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&replacement_db, 1);
        let cancellation_error = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let error = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx,
                &replacement_connection_runtime,
                connection_replaced,
            )
            .expect_err("connection replacement must invalidate Graph publication");
            tx.rollback()?;
            Ok::<_, anyhow::Error>(error.to_string())
        })?;
        assert!(cancellation_error.contains("NIR1_GRAPH_SNAPSHOT_STALE"));
        assert_graph_binding_usable(&db)?;
        let metadata = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation,dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(metadata, (1, 0));
        Ok(())
    }

    #[test]
    fn graph_index_roster_skips_revoked_ambiguous_and_stale_revisions() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let revoked = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &revoked)?;
        let approved = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
        })?;
        assert_eq!(approved.roster.len(), 5);
        append_typed_decision(&db, "nir1-run", &revoked, "rejected")?;
        let revoked_source = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
        })?;
        assert!(revoked_source.roster.is_empty());
        assert_ne!(approved.digest, revoked_source.digest);

        let ambiguous = create_nir1_entity_relation_revision(
            &db,
            request_for_run(&db, "nir1-run", "nir1:review:ambiguous-graph"),
        )?;
        approve_typed_revision(&db, "nir1-run", &ambiguous)?;
        let proposal_id = ambiguous["proposalId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("ambiguous proposal id missing"))?;
        let revision_id = ambiguous["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("ambiguous revision id missing"))?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_decisions
                    SET created_at='2026-09-17T00:00:00.000Z'
                  WHERE proposal_id=?1 AND revision_id=?2",
                params![proposal_id, revision_id],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposal_decisions
                    (id,proposal_id,revision_id,decision,decision_json,created_at,created_by,
                     actor_kind,actor_id,authority_scope,override_field_paths_json)
                 VALUES ('graph-ambiguous-decision',?1,?2,'approved','{}',
                         '2026-09-17T00:00:00.000Z','test','human',
                         'electron:human-review','human-review','[]')",
                params![proposal_id, revision_id],
            )?;
            Ok(())
        })?;
        let ambiguous_source = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
        })?;
        assert!(ambiguous_source.roster.is_empty());

        let stale = create_nir1_entity_relation_revision(
            &db,
            request_for_run(&db, "nir1-run", "nir1:review:stale-graph"),
        )?;
        approve_typed_revision(&db, "nir1-run", &stale)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries
                    SET updated_at='2026-09-18T00:00:00Z'
                  WHERE id='nir1-alice' AND project_id='default-project'",
                [],
            )?;
            Ok(())
        })?;
        let stale_source = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
        })?;
        assert!(stale_source.roster.is_empty());
        Ok(())
    }

    #[test]
    fn graph_index_rejects_oversized_revision_before_parse_and_reuses_connection(
    ) -> anyhow::Result<()> {
        let (db, runtime, created) = published_graph_fixture()?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Graph revision id missing"))?
            .to_owned();
        let original_payload: String = db.with_conn(|conn| {
            conn.query_row(
                "SELECT payload_json FROM narrative_proposal_revisions WHERE id=?1",
                [&revision_id],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })?;
        let oversized_payload = format!(
            "{}{}",
            original_payload,
            " ".repeat(MAX_GRAPH_INPUT_BYTES + 1)
        );
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_revisions SET payload_json=?1 WHERE id=?2",
                params![oversized_payload, revision_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })?;

        // The Revision is approved, so the roster has to account for it. B
        // cannot read it within the limit, which is a typed capacity refusal of
        // the whole build (never an ordinary ineligible Revision), whichever
        // reader of the full roster meets it.
        let expected =
            format!("persisted-revision-component-bytes exceeds {MAX_GRAPH_INPUT_BYTES}");
        let prepare_error = match db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        }) {
            Ok(_) => anyhow::bail!("an oversized persisted component must abort Graph preparation"),
            Err(error) => error,
        };
        assert!(
            crate::narrative_extraction::source_revision::is_validation_capacity_exceeded(
                &prepare_error
            ),
            "persisted-size overflow must remain distinct from ordinary ineligibility: {prepare_error:#}"
        );
        assert!(
            format!("{prepare_error:#}").contains(&expected),
            "{prepare_error:#}"
        );
        let source_error = match db.with_read_transaction(|conn| {
            nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
        }) {
            Ok(_) => anyhow::bail!("an oversized persisted component must abort source reading"),
            Err(error) => error,
        };
        assert!(
            crate::narrative_extraction::source_revision::is_validation_capacity_exceeded(
                &source_error
            ),
            "source reading must not publish a partial roster: {source_error:#}"
        );
        assert!(
            format!("{source_error:#}").contains(&expected),
            "{source_error:#}"
        );
        let registration_error = match db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_complete_registered(
                conn,
                "default-project",
                nir1_entity_relation_index::INDEX_KEY,
            )
        }) {
            Ok(_) => anyhow::bail!("an oversized persisted component must abort registration"),
            Err(error) => error,
        };
        assert!(
            crate::narrative_extraction::source_revision::is_validation_capacity_exceeded(
                &registration_error
            ),
            "registration must refuse the same way as the build: {registration_error:#}"
        );
        assert!(
            format!("{registration_error:#}").contains(&expected),
            "{registration_error:#}"
        );
        let generation: i64 = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(generation, 1);
        let reusable: i64 = db.with_conn(|conn| {
            conn.query_row("SELECT 1", [], |row| row.get(0))
                .map_err(Into::into)
        })?;
        assert_eq!(reusable, 1);

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_revisions SET payload_json=?1 WHERE id=?2",
                params![original_payload, revision_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })?;
        let snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let binding = db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            let binding = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx, &runtime, snapshot,
            )?;
            tx.commit()?;
            Ok::<_, anyhow::Error>(binding)
        })?;
        assert_eq!(binding.generation, 2);
        assert_graph_binding_usable(&db)
    }

    // B-GUARD: the roster never holds a Revision that is not approved, so an
    // oversized draft or rejection must not stop the build or the registration.
    // The component guard refuses the whole build only for an approved
    // Revision, and cancelling that approval lifts the refusal.
    #[test]
    fn graph_index_builds_around_oversized_drafts_and_rejections_until_one_is_approved(
    ) -> anyhow::Result<()> {
        use crate::narrative_extraction::source_revision::is_validation_capacity_exceeded;

        let (db, runtime, _approved) = published_graph_fixture()?;
        let roster = |db: &crate::Database| {
            db.with_read_transaction(|conn| {
                nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
            })
        };
        let rebuild = |db: &crate::Database| -> anyhow::Result<i64> {
            let snapshot = db.with_read_transaction(|conn| {
                nir1_entity_relation_index::prepare_graph_index_build(
                    conn,
                    &runtime,
                    "default-project",
                )
            })?;
            db.with_conn_mut(|conn| {
                let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
                let binding = nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                    &mut tx, &runtime, snapshot,
                )?;
                tx.commit()?;
                Ok::<_, anyhow::Error>(binding.generation)
            })
        };
        // The stored envelope is immutable, so only a payload can be padded.
        let pad_payload = |revision_id: &str| -> anyhow::Result<()> {
            db.with_conn(|conn| {
                conn.execute(
                    "UPDATE narrative_proposal_revisions
                        SET payload_json = payload_json || printf('%.*c', ?1, ' ')
                      WHERE id = ?2",
                    params![i64::try_from(MAX_GRAPH_INPUT_BYTES)? + 1, revision_id],
                )?;
                Ok::<_, anyhow::Error>(())
            })
        };
        let revision_id = |created: &serde_json::Value| -> anyhow::Result<String> {
            Ok(created["revisionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
                .to_owned())
        };
        let baseline = roster(&db)?;
        assert!(!baseline.roster.is_empty());

        // A draft whose payload is over the component limit, and a rejected
        // Revision whose stored envelope is over it. Neither is ever
        // qualified, whatever its size. The writer no longer produces either
        // shape (RB-1 refuses a stored payload or envelope over the limit), so
        // both stand for Revisions stored before that check: the payload is
        // padded by `pad_payload`, and the envelope, which a trigger keeps
        // immutable, is padded with the trigger removed from this database.
        let draft = create_nir1_entity_relation_revision(
            &db,
            request_for_run(&db, "nir1-run", "nir1:review:oversized-draft"),
        )?;
        pad_payload(&revision_id(&draft)?)?;
        let rejected = create_nir1_entity_relation_revision(
            &db,
            request_for_run(&db, "nir1-run", "nir1:review:oversized-rejected"),
        )?;
        db.with_conn(|conn| {
            conn.execute_batch("DROP TRIGGER narrative_revision_envelope_immutable_update")?;
            conn.execute(
                "UPDATE narrative_proposal_revisions
                    SET reconciliation_envelope_json =
                        reconciliation_envelope_json || printf('%.*c', ?1, ' ')
                  WHERE id = ?2",
                params![
                    i64::try_from(MAX_GRAPH_INPUT_BYTES)? + 1,
                    revision_id(&rejected)?
                ],
            )?;
            Ok::<_, anyhow::Error>(())
        })?;
        let (payload_bytes, envelope_bytes): (i64, i64) = db.with_conn(|conn| {
            conn.query_row(
                "SELECT octet_length(payload_json), octet_length(reconciliation_envelope_json)
                   FROM narrative_proposal_revisions WHERE id=?1",
                [revision_id(&rejected)?],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(Into::into)
        })?;
        let limit = i64::try_from(MAX_GRAPH_INPUT_BYTES)?;
        assert!(
            payload_bytes <= limit && envelope_bytes > limit,
            "fixture premise: payload {payload_bytes} B within, envelope {envelope_bytes} B over {limit} B"
        );
        append_typed_decision(&db, "nir1-run", &rejected, "rejected")?;

        assert_eq!(
            roster(&db)?,
            baseline,
            "an oversized draft or rejection is not part of the roster"
        );
        assert_eq!(rebuild(&db)?, 2);
        assert_graph_binding_usable(&db)?;

        // Approving the oversized draft makes the roster responsible for it.
        // The whole build is refused with a typed capacity failure, and the
        // sealed generation is left alone.
        approve_typed_revision(&db, "nir1-run", &draft)?;
        let error = match db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        }) {
            Ok(_) => anyhow::bail!("an approved oversized Revision must refuse the build"),
            Err(error) => error,
        };
        assert!(is_validation_capacity_exceeded(&error), "{error:#}");
        let generation: i64 = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(generation, 2);

        // Cancelling the approval takes the draft out of the roster again.
        append_typed_decision(&db, "nir1-run", &draft, "rejected")?;
        assert_eq!(roster(&db)?, baseline);
        assert_eq!(rebuild(&db)?, 3);
        assert_graph_binding_usable(&db)
    }

    // A cancellation recorded in the same millisecond as the approval would
    // leave the latest Decision ambiguous, and the terminal Revision could
    // never be decided again. The writer always moves past the latest one.
    #[test]
    fn typed_cancellation_is_stamped_after_an_approval_in_the_same_or_a_later_millisecond(
    ) -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("typed revision id missing"))?
            .to_owned();
        // The wall clock cannot pass this approval during the test.
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_decisions
                    SET created_at = '2999-01-01T00:00:00.000Z'
                  WHERE revision_id = ?1",
                [&revision_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })?;
        append_typed_decision(&db, "nir1-run", &created, "rejected")?;
        let decisions: Vec<(String, String)> = db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT decision, created_at FROM narrative_proposal_decisions
                  WHERE revision_id = ?1 ORDER BY rowid",
            )?;
            let rows = statement
                .query_map([&revision_id], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok::<_, anyhow::Error>(rows)
        })?;
        assert_eq!(
            decisions,
            vec![
                ("approved".to_owned(), "2999-01-01T00:00:00.000Z".to_owned()),
                ("rejected".to_owned(), "2999-01-01T00:00:00.001Z".to_owned()),
            ]
        );
        Ok(())
    }

    #[test]
    fn graph_index_wrong_tuple_or_partial_surface_is_reserved() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        db.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                &mut tx, &runtime, snapshot,
            )?;
            tx.commit()?;
            Ok(())
        })?;
        assert!(db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_registered(
                conn,
                "default-project",
                nir1_entity_relation_index::INDEX_KEY,
            )
        })?);
        assert!(!db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_registered(
                conn,
                "other-project",
                nir1_entity_relation_index::INDEX_KEY,
            )
        })?);
        assert!(!db.with_read_transaction(|conn| {
            nir1_entity_relation_index::is_registered(conn, "default-project", "wrong-key")
        })?);

        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_semantic_index_metadata
                    SET producer_version='wrong-version'
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
            )?;
            Ok(())
        })?;
        assert!(matches!(
            db.with_read_transaction(|conn| {
                nir1_entity_relation_index::read(conn, "default-project")
            })?,
            nir1_entity_relation_index::BindingRead::Reserved
        ));
        Ok(())
    }

    #[test]
    fn graph_index_rejects_wrong_producer_and_partial_d1_v1_or_freshness() -> anyhow::Result<()> {
        let published = || -> anyhow::Result<crate::Database> {
            let db = current_schema_memory()?;
            let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
            seed_run_and_catalog(&db)?;
            let created = create_nir1_entity_relation_revision(&db, request(&db))?;
            approve_typed_revision(&db, "nir1-run", &created)?;
            let snapshot = db.with_read_transaction(|conn| {
                nir1_entity_relation_index::prepare_graph_index_build(
                    conn,
                    &runtime,
                    "default-project",
                )
            })?;
            db.with_conn_mut(|conn| {
                let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
                nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                    &mut tx, &runtime, snapshot,
                )?;
                tx.commit()?;
                Ok(())
            })?;
            Ok(db)
        };

        let db = published()?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_semantic_index_metadata
                    SET producer_id='wrong-producer'
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
            )?;
            Ok(())
        })?;
        assert!(matches!(
            db.with_read_transaction(|conn| {
                nir1_entity_relation_index::read(conn, "default-project")
            })?,
            nir1_entity_relation_index::BindingRead::Reserved
        ));

        let db = published()?;
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_dependency_declaration_entries
                  WHERE declaration_set_id=(
                      SELECT active_declaration_set_id
                        FROM narrative_dependency_declaration_heads
                       WHERE project_id='default-project'
                         AND consumer_kind='semantic-index'
                         AND consumer_key=?1
                  )
                  AND source_object_identity <> ?2",
                params![
                    nir1_entity_relation_index::INDEX_KEY,
                    nir1_entity_relation_index::source_key("default-project"),
                ],
            )?;
            Ok(())
        })?;
        assert!(matches!(
            db.with_read_transaction(|conn| {
                nir1_entity_relation_index::read(conn, "default-project")
            })?,
            nir1_entity_relation_index::BindingRead::Reserved
        ));

        let db = published()?;
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_dependency_edges
                  WHERE project_id='default-project'
                    AND consumer_kind='semantic-index'
                    AND consumer_key=?1
                    AND source_object_identity <> ?2",
                params![
                    nir1_entity_relation_index::INDEX_KEY,
                    nir1_entity_relation_index::source_key("default-project"),
                ],
            )?;
            Ok(())
        })?;
        assert!(matches!(
            db.with_read_transaction(|conn| {
                nir1_entity_relation_index::read(conn, "default-project")
            })?,
            nir1_entity_relation_index::BindingRead::Reserved
        ));

        let db = published()?;
        db.with_conn(|conn| {
            conn.execute(
                "DELETE FROM narrative_consumer_freshness
                  WHERE project_id='default-project'
                    AND consumer_kind='semantic-index'
                    AND consumer_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
            )?;
            Ok(())
        })?;
        assert!(matches!(
            db.with_read_transaction(|conn| {
                nir1_entity_relation_index::read(conn, "default-project")
            })?,
            nir1_entity_relation_index::BindingRead::Reserved
        ));
        Ok(())
    }

    #[test]
    fn graph_index_structural_freshness_corruption_is_reserved_and_reported() -> anyhow::Result<()>
    {
        let corruptions = [
            (
                "freshness-digest",
                "UPDATE narrative_consumer_freshness
                    SET dependency_set_digest='0000000000000000000000000000000000000000000000000000000000000000'
                  WHERE project_id='default-project'
                    AND consumer_kind='semantic-index'
                    AND consumer_key=?1",
                true,
            ),
            (
                "freshness-updated-at",
                "UPDATE narrative_consumer_freshness
                    SET updated_at='2026-09-17T00:00:00Z'
                  WHERE project_id='default-project'
                    AND consumer_kind='semantic-index'
                    AND consumer_key=?1",
                true,
            ),
            (
                "metadata-built-at",
                "UPDATE narrative_semantic_index_metadata
                    SET built_at='2026-09-17T00:00:00Z'
                  WHERE project_id='default-project' AND index_key=?1",
                true,
            ),
        ];

        for (label, mutation, target_is_reserved) in corruptions {
            let (db, _runtime, _) = published_graph_fixture()?;
            db.with_conn(|conn| {
                conn.execute(mutation, [nir1_entity_relation_index::INDEX_KEY])?;
                Ok::<_, anyhow::Error>(())
            })?;
            assert!(
                matches!(
                    db.with_read_transaction(|conn| {
                        nir1_entity_relation_index::read(conn, "default-project")
                    })?,
                    nir1_entity_relation_index::BindingRead::Reserved
                ),
                "{label} must deny structural registration"
            );

            let (digest_check, generation_check) = db.with_read_transaction(|conn| {
                super::super::verify_coverage::verify_semantic_index_checks(conn, "default-project")
            })?;
            assert!(
                !digest_check.incomplete.is_empty(),
                "{label} must remain in the reserved Verify footprint"
            );
            assert!(!generation_check.incomplete.is_empty(), "{label}");
            let report = db.with_read_transaction(|conn| {
                super::super::restore_rebuild::verify_narrative_dependency_graph_for_project(
                    conn,
                    "default-project",
                )
            })?;
            assert!(
                !report.edge_ids_with_unresolvable_consumer_scope.is_empty(),
                "{label} must be surfaced by Restore/Verify consumer scope"
            );

            let error = db.with_conn_mut(|conn| {
                let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
                let epoch_id: String = tx.query_row(
                    "SELECT id FROM narrative_semantic_epochs
                      WHERE project_id='default-project'
                      ORDER BY epoch_number DESC LIMIT 1",
                    [],
                    |row| row.get(0),
                )?;
                let error =
                    super::super::publish_runtime::publish_complete_runless_graph_freshness_in_tx(
                        &mut tx,
                        "default-project",
                        "semantic-index",
                        nir1_entity_relation_index::INDEX_KEY,
                        &[],
                        &epoch_id,
                        "2026-09-17T00:00:00.000Z",
                    )
                    .expect_err("corrupted Graph structure must not be a normal Freshness target")
                    .to_string();
                tx.rollback()?;
                Ok::<_, anyhow::Error>(error)
            })?;
            if target_is_reserved {
                assert!(
                    error.contains("NEX_PUBLISH_RUNTIME_RESERVED_CONSUMER"),
                    "{label}: {error}"
                );
            } else {
                unreachable!("all structural corruptions must be reserved: {label}: {error}");
            }
        }
        Ok(())
    }

    #[test]
    fn graph_index_skips_missing_basis_before_live_source_body_read() -> anyhow::Result<()> {
        let (db, runtime, created) = published_graph_fixture()?;
        let revision_id = created["revisionId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Graph revision id missing"))?
            .to_owned();
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE codex_entries
                    SET summary=?1
                  WHERE id='nir1-alice' AND project_id='default-project'",
                ["x".repeat(8 * 1024 * 1024)],
            )?;
            conn.execute(
                "DELETE FROM narrative_revision_source_basis
                  WHERE revision_id=?1
                    AND source_kind='codex-entry'
                    AND source_key='codex:nir1-alice'",
                [&revision_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })?;

        db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let source = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
        })?;
        assert!(source.roster.is_empty());
        Ok(())
    }

    #[test]
    fn graph_prepare_native_material_admission_is_project_wide() -> anyhow::Result<()> {
        for extra_relation in [false, true] {
            let db = current_schema_memory()?;
            seed_run_and_catalog(&db)?;
            let entity_ids = (0..254)
                .map(|index| format!("nir1-admission-entity-{index:03}"))
                .collect::<Vec<_>>();
            db.with_conn(|conn| {
                for (index, entity_id) in entity_ids.iter().enumerate() {
                    let name = format!("Admission {index:03}");
                    conn.execute(
                        "INSERT INTO codex_entries
                            (id, project_id, type, name, summary, updated_at)
                         VALUES (?1, 'default-project', 'character', ?2, ?2,
                                 '2026-09-12T00:00:00Z')",
                        params![entity_id, name],
                    )?;
                }
                if extra_relation {
                    conn.execute(
                        "INSERT INTO codex_relations
                            (id, project_id, from_codex_id, to_codex_id, relation_type,
                             directionality, version, updated_at)
                         VALUES ('nir1-admission-edge', 'default-project', ?1, ?2,
                                 'knows', 'directed', 1, '2026-09-12T00:00:00Z')",
                        params![entity_ids[0], entity_ids[1]],
                    )?;
                }
                Ok::<_, anyhow::Error>(())
            })?;

            let relation_ids = if extra_relation {
                vec!["nir1-admission-edge".to_owned()]
            } else {
                Vec::new()
            };
            let first = prepare_nir1_entity_relation_revision(
                &db,
                Nir1EntityRelationRevisionPrepareRequest {
                    project_id: "default-project".into(),
                    scene_id: "nir1".into(),
                    proposal_key: Some(format!("nir1:graph-admission:first:{extra_relation}")),
                    entity_ids: entity_ids.clone(),
                    relation_ids,
                },
            )?;
            let first = super::nir1_entity_relation_revision_prepare_receipt(first)?;
            let first_run = first["runId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("first Graph admission run missing"))?;
            let first_revision = db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision_current(conn, "default-project", first_run)
            })?;
            let first_revision = match first_revision {
                Nir1EntityRelationRevisionCurrentRead::Draft(revision) => revision,
                other => anyhow::bail!("first Graph admission revision was not draft: {other:?}"),
            };
            approve_typed_revision(
                &db,
                first_run,
                &json!({
                    "proposalId": first_revision.proposal_id,
                    "revisionId": first_revision.revision_id,
                }),
            )?;

            let second = prepare_nir1_entity_relation_revision(
                &db,
                Nir1EntityRelationRevisionPrepareRequest {
                    project_id: "default-project".into(),
                    scene_id: "nir1".into(),
                    proposal_key: Some(format!("nir1:graph-admission:second:{extra_relation}")),
                    entity_ids: entity_ids[..3].to_vec(),
                    relation_ids: vec![],
                },
            )?;
            let second = super::nir1_entity_relation_revision_prepare_receipt(second)?;
            let second_run = second["runId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("second Graph admission run missing"))?;
            let second_revision = db.with_read_transaction(|conn| {
                read_nir1_entity_relation_revision_current(conn, "default-project", second_run)
            })?;
            let second_revision = match second_revision {
                Nir1EntityRelationRevisionCurrentRead::Draft(revision) => revision,
                other => anyhow::bail!("second Graph admission revision was not draft: {other:?}"),
            };
            approve_typed_revision(
                &db,
                second_run,
                &json!({
                    "proposalId": second_revision.proposal_id,
                    "revisionId": second_revision.revision_id,
                }),
            )?;

            let eligible_revision_ids = [
                first_revision.revision_id.clone(),
                second_revision.revision_id.clone(),
            ];
            for revision_id in &eligible_revision_ids {
                assert!(matches!(
                    db.with_read_transaction(|conn| {
                        read_nir1_entity_relation_revision(conn, "default-project", revision_id)
                    })?,
                    Nir1EntityRelationRevisionRead::Available(_)
                ));
            }

            let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
            let graph_result = db.with_read_transaction(|conn| {
                nir1_entity_relation_index::prepare_graph_index_build(
                    conn,
                    &runtime,
                    "default-project",
                )
            });
            let snapshot = graph_result
                .expect("project-wide valid Revisions must not use the per-Revision admission");
            let source = db.with_read_transaction(|conn| {
                nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
            })?;
            assert!(eligible_revision_ids.iter().all(|revision_id| {
                source
                    .roster
                    .iter()
                    .any(|entry| &entry.revision_id == revision_id)
            }));
            assert_eq!(
                source.roster.len(),
                if extra_relation { 515 } else { 514 },
                "individually valid revisions may exceed the former project-wide 512 roster cap"
            );
            assert_eq!(
                snapshot.edges_for_test().len(),
                1 + source
                    .roster
                    .iter()
                    .map(|entry| entry.source_object_identity.clone())
                    .collect::<std::collections::BTreeSet<_>>()
                    .len()
            );
        }
        Ok(())
    }

    #[test]
    fn graph_prepare_counts_ineligible_revision_material_before_qualification() -> anyhow::Result<()>
    {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let entity_ids = (0..254)
            .map(|index| format!("nir1-admission-ineligible-{index:03}"))
            .collect::<Vec<_>>();
        db.with_conn(|conn| {
            for (index, entity_id) in entity_ids.iter().enumerate() {
                let name = format!("Ineligible {index:03}");
                conn.execute(
                    "INSERT INTO codex_entries
                        (id, project_id, type, name, summary, updated_at)
                     VALUES (?1, 'default-project', 'character', ?2, ?2,
                             '2026-09-12T00:00:00Z')",
                    params![entity_id, name],
                )?;
            }
            Ok::<_, anyhow::Error>(())
        })?;

        let prepare = |proposal_key: &str, ids: Vec<String>| -> anyhow::Result<(Value, String)> {
            let created = super::nir1_entity_relation_revision_prepare_receipt(
                prepare_nir1_entity_relation_revision(
                    &db,
                    Nir1EntityRelationRevisionPrepareRequest {
                        project_id: "default-project".into(),
                        scene_id: "nir1".into(),
                        proposal_key: Some(proposal_key.into()),
                        entity_ids: ids,
                        relation_ids: vec![],
                    },
                )?,
            )?;
            let run_id = created["runId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Graph admission run missing"))?
                .to_owned();
            let decision = json!({
                "proposalId": created["receipt"]["proposalId"].clone(),
                "revisionId": created["receipt"]["revisionId"].clone(),
            });
            approve_typed_revision(&db, &run_id, &decision)?;
            Ok((decision, run_id))
        };

        let (_eligible, _eligible_run) = prepare(
            "nir1:graph-admission:ineligible-boundary:eligible",
            entity_ids.clone(),
        )?;
        let (ineligible, ineligible_run) = prepare(
            "nir1:graph-admission:ineligible-boundary:rejected",
            entity_ids[..2].to_vec(),
        )?;
        append_typed_decision(&db, &ineligible_run, &ineligible, "rejected")?;

        let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
        let _snapshot = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        let source = db.with_read_transaction(|conn| {
            nir1_entity_relation_index::read_eligibility_source(conn, "default-project")
        })?;
        assert_eq!(source.roster.len(), 508);
        Ok(())
    }

    #[test]
    fn graph_prepare_cancels_during_native_roster_read_and_reuses_connection() -> anyhow::Result<()>
    {
        let (db, runtime, _) = published_graph_fixture()?;
        let before = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation,dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(before, (1, 0));

        nir1_entity_relation_index::cancel_next_native_prepare_after_first_roster_row_for_test();
        let error = match db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        }) {
            Ok(_) => anyhow::bail!("native Graph preparation must observe the rotated epoch"),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("NIR1_GRAPH_ROSTER_CANCELLED"), "{error}");

        let after = db.with_conn(|conn| {
            conn.query_row(
                "SELECT generation,dirty_cache_flag FROM narrative_semantic_index_metadata
                  WHERE project_id='default-project' AND index_key=?1",
                [nir1_entity_relation_index::INDEX_KEY],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(
            after, before,
            "cancelled prepare must not mutate Graph metadata"
        );
        let reusable: i64 = db.with_conn(|conn| {
            conn.query_row(
                "WITH RECURSIVE steps(value) AS (
                     SELECT 1
                     UNION ALL
                     SELECT value + 1 FROM steps WHERE value < 1500
                 )
                 SELECT SUM(value) FROM steps",
                [],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })?;
        assert_eq!(
            reusable, 1_125_750,
            "the progress handler must be cleared after cancellation"
        );

        runtime.resume()?;
        db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        })?;
        Ok(())
    }

    #[test]
    fn graph_prepare_rejects_oversized_current_revision_id_before_owned_read() -> anyhow::Result<()>
    {
        let (db, runtime, created) = published_graph_fixture()?;
        let proposal_id = created["proposalId"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("published Graph proposal id missing"))?;
        let oversized_revision_id = "r".repeat(MAX_GRAPH_INPUT_BYTES + 1);
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposals
                    SET current_revision_id=?1
                  WHERE id=?2",
                params![oversized_revision_id, proposal_id],
            )?;
            Ok::<_, anyhow::Error>(())
        })?;

        struct StopAtRow;

        impl nir1_entity_relation_index::GraphWorkControl for StopAtRow {
            fn check(
                &mut self,
                stage: nir1_entity_relation_index::GraphWorkStage,
            ) -> anyhow::Result<()> {
                if stage == nir1_entity_relation_index::GraphWorkStage::Row {
                    return Err(crate::narrative_extraction::source_revision::validation_terminated(
                        crate::narrative_extraction::source_revision::ValidationTerminationReason::Cancelled,
                        "controlled stop before current revision ID allocation",
                    ));
                }
                Ok(())
            }
        }

        let control_error = match db.with_read_transaction(|conn| {
            let mut control = StopAtRow;
            nir1_entity_relation_index::read_eligibility_source_with_control(
                conn,
                "default-project",
                &mut control,
            )
        }) {
            Ok(_) => anyhow::bail!("Graph source read must observe the controlled Row stop"),
            Err(error) => error,
        };
        assert!(
            crate::narrative_extraction::source_revision::is_validation_terminated(&control_error),
            "control cancellation must propagate before ID allocation: {control_error}"
        );

        let size_error = match db.with_read_transaction(|conn| {
            nir1_entity_relation_index::prepare_graph_index_build(conn, &runtime, "default-project")
        }) {
            Ok(_) => anyhow::bail!("an oversized dangling revision ID must be rejected"),
            Err(error) => error,
        };
        assert!(
            size_error
                .to_string()
                .contains("NIR1_GRAPH_ROSTER_INPUT_LIMIT"),
            "size admission must reject before owned read: {size_error}"
        );
        Ok(())
    }

    #[test]
    fn graph_index_file_backed_cold_reopen_revalidates_binding() -> anyhow::Result<()> {
        let path = std::env::temp_dir().join(format!(
            "grimodex-nir1-graph-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let result = (|| -> anyhow::Result<()> {
            let db = Database::new(&path)?;
            db.migrate()?;
            let runtime = super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&db, 1);
            seed_run_and_catalog(&db)?;
            let created = create_nir1_entity_relation_revision(&db, request(&db))?;
            approve_typed_revision(&db, "nir1-run", &created)?;
            let snapshot = db.with_read_transaction(|conn| {
                nir1_entity_relation_index::prepare_graph_index_build(
                    conn,
                    &runtime,
                    "default-project",
                )
            })?;
            db.with_conn_mut(|conn| {
                let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
                nir1_entity_relation_index::publish_nir1_entity_relation_index_in_tx(
                    &mut tx, &runtime, snapshot,
                )?;
                tx.commit()?;
                Ok(())
            })?;
            drop(runtime);
            drop(db);

            let cold_db = Database::new(&path)?;
            cold_db.migrate()?;
            let cold_runtime =
                super::super::nir1_chronicle_index::NirChronicleIndexRuntime::new(&cold_db, 2);
            assert!(cold_db.with_read_transaction(|conn| {
                nir1_entity_relation_index::is_registered(
                    conn,
                    "default-project",
                    nir1_entity_relation_index::INDEX_KEY,
                )
            })?);
            assert!(cold_db.with_read_transaction(|conn| {
                nir1_entity_relation_index::is_complete_registered(
                    conn,
                    "default-project",
                    nir1_entity_relation_index::INDEX_KEY,
                )
            })?);
            let report = cold_db.with_read_transaction(|conn| {
                super::super::restore_rebuild::verify_narrative_dependency_graph_for_project(
                    conn,
                    "default-project",
                )
            })?;
            assert!(report.edge_ids_with_unresolvable_consumer_scope.is_empty());
            assert!(report.edge_ids_with_missing_source.is_empty());
            drop(cold_runtime);
            drop(cold_db);
            Ok(())
        })();
        for suffix in ["", "-wal", "-shm"] {
            let mut candidate = path.as_os_str().to_owned();
            candidate.push(suffix);
            let _ = std::fs::remove_file(std::path::PathBuf::from(candidate));
        }
        result
    }

    // ---- CQ-MEM: what the Graph reads of a Revision, and how --------------------

    /// The A3 Decision token as it was computed before it was streamed: every
    /// column of every Decision row as an owned `String` inside a `json!` tree,
    /// canonicalized, then hashed.
    fn legacy_a3_decision_token(
        conn: &rusqlite::Connection,
        proposal_id: &str,
        revision_id: &str,
    ) -> anyhow::Result<String> {
        let mut statement = conn.prepare(
            "SELECT id, decision, decision_json, created_at, created_by,
                    actor_kind, actor_id, authority_scope, override_field_paths_json
               FROM narrative_proposal_decisions
              WHERE proposal_id = ?1 AND revision_id = ?2
              ORDER BY created_at, id",
        )?;
        let decisions = statement
            .query_map(params![proposal_id, revision_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "decision": row.get::<_, String>(1)?,
                    "decisionJson": row.get::<_, String>(2)?,
                    "createdAt": row.get::<_, String>(3)?,
                    "createdBy": row.get::<_, String>(4)?,
                    "actorKind": row.get::<_, String>(5)?,
                    "actorId": row.get::<_, String>(6)?,
                    "authorityScope": row.get::<_, String>(7)?,
                    "overrideFieldPathsJson": row.get::<_, String>(8)?,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(grimodex_core::canonical_json_digest(&json!({
            "proposalId": proposal_id,
            "revisionId": revision_id,
            "decisions": decisions,
        }))?)
    }

    fn insert_decision_row(
        conn: &rusqlite::Connection,
        proposal_id: &str,
        revision_id: &str,
        id: &str,
        created_at: &str,
        decision_json: &str,
    ) -> anyhow::Result<()> {
        conn.execute(
            "INSERT INTO narrative_proposal_decisions
                (id, proposal_id, revision_id, decision, decision_json, created_at,
                 created_by, actor_kind, actor_id, authority_scope, override_field_paths_json)
             VALUES (?1, ?2, ?3, 'approved', ?4, ?5, 'テスト', 'human', 'a\"b',
                     'scope\\x', '[\"a\"]')",
            params![id, proposal_id, revision_id, decision_json, created_at],
        )?;
        Ok(())
    }

    #[test]
    fn a3_decision_token_is_the_legacy_canonical_digest_of_every_decision_row() -> anyhow::Result<()>
    {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let proposal_id = created["proposalId"].as_str().unwrap().to_owned();
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        let tokens = |db: &Database| {
            db.with_read_transaction(|conn| {
                Ok((
                    super::read_a3_decision_token(conn, &proposal_id, &revision_id)?,
                    legacy_a3_decision_token(conn, &proposal_id, &revision_id)?,
                ))
            })
        };

        let (streamed, legacy) = tokens(&db)?;
        assert_eq!(streamed, legacy, "the real approval row");

        // Text that JSON escapes, and one body of about 3 MB. The two rows share a
        // timestamp, so the id decides their order.
        let awkward = "line1\nline2\t\"q\" \\ \u{1}\u{1f}\u{7f} 日本語 \u{1F600}";
        let large = "{\"k\":\"v\\\\\"}\n".repeat(250_000);
        db.with_conn(|conn| {
            insert_decision_row(
                conn,
                &proposal_id,
                &revision_id,
                "z-awkward",
                "2026-09-16T00:00:00.000Z",
                awkward,
            )?;
            insert_decision_row(
                conn,
                &proposal_id,
                &revision_id,
                "a-large",
                "2026-09-16T00:00:00.000Z",
                &large,
            )?;
            Ok(())
        })?;
        let (streamed, legacy) = tokens(&db)?;
        assert_eq!(streamed, legacy);

        // Every column is part of the token, whatever its size.
        let mut previous = streamed;
        for (column, value) in [
            ("decision", "rejected"),
            ("decision_json", "{}"),
            ("created_by", "someone else"),
            ("actor_kind", "automated"),
            ("actor_id", "x"),
            ("authority_scope", "other-scope"),
            ("override_field_paths_json", "[]"),
        ] {
            db.with_conn(|conn| {
                conn.execute(
                    &format!(
                        "UPDATE narrative_proposal_decisions SET {column} = ?1
                          WHERE id = 'z-awkward'"
                    ),
                    [value],
                )?;
                Ok(())
            })?;
            let (streamed, legacy) = tokens(&db)?;
            assert_eq!(streamed, legacy, "{column}");
            assert_ne!(streamed, previous, "{column} is part of the token");
            previous = streamed;
        }

        // A Revision with no Decision row has the digest of an empty list.
        let (empty, legacy_empty) = db.with_read_transaction(|conn| {
            Ok((
                super::read_a3_decision_token(conn, &proposal_id, "no-such-revision")?,
                legacy_a3_decision_token(conn, &proposal_id, "no-such-revision")?,
            ))
        })?;
        assert_eq!(empty, legacy_empty);
        Ok(())
    }

    // The digest below was produced by an independent implementation (Python's
    // json.dumps with sorted keys, no ASCII escaping and compact separators), so
    // the token's canonical form is pinned by more than its own predecessor.
    #[test]
    fn a3_decision_token_has_the_pinned_canonical_form() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        db.with_conn(|conn| {
            for (id, decision, decision_json, created_at, created_by, scope, paths) in [
                (
                    "d-1",
                    "approved",
                    "{\"note\":\"line1\\nline2 \\\"q\\\" 日本語\"}",
                    "2026-09-15T00:00:00.000Z",
                    "renderer-reviewer",
                    "project/default-project/proposal/p-1/revision/r-1",
                    "[]",
                ),
                (
                    "d-2",
                    "rejected",
                    "{}",
                    "2026-09-15T00:00:01.000Z",
                    "テスト\ttab",
                    "s",
                    "[\"/entities/0/label\"]",
                ),
            ] {
                conn.execute(
                    "INSERT INTO narrative_proposal_decisions
                        (id, proposal_id, revision_id, decision, decision_json, created_at,
                         created_by, actor_kind, actor_id, authority_scope,
                         override_field_paths_json)
                     VALUES (?1, 'p-1', 'r-1', ?2, ?3, ?4, ?5, 'human',
                             'electron:human-review', ?6, ?7)",
                    params![
                        id,
                        decision,
                        decision_json,
                        created_at,
                        created_by,
                        scope,
                        paths
                    ],
                )?;
            }
            Ok(())
        })?;
        let token =
            db.with_read_transaction(|conn| super::read_a3_decision_token(conn, "p-1", "r-1"))?;
        assert_eq!(
            token,
            "sha256:446601ad118cfb3e37630c049d105b0fee16ca15f2512c684e952a5404e00b98"
        );
        Ok(())
    }

    /// Bytes that are not text: a reader that loads the column as a `String` fails
    /// on them, one that does not read the column does not.
    const NOT_TEXT: &str = "X'FF00FE'";

    #[test]
    fn a2_leaves_the_payload_and_envelope_unread_until_the_revision_is_accepted(
    ) -> anyhow::Result<()> {
        let set_up = || -> anyhow::Result<(Database, serde_json::Value)> {
            let db = current_schema_memory()?;
            seed_run_and_catalog(&db)?;
            let created = create_nir1_entity_relation_revision(&db, request(&db))?;
            db.with_conn(|conn| {
                conn.execute_batch(
                    "DROP TRIGGER IF EXISTS narrative_revision_envelope_immutable_update",
                )?;
                conn.execute_batch(&format!(
                    "UPDATE narrative_proposal_revisions
                        SET payload_json = {NOT_TEXT}, reconciliation_envelope_json = {NOT_TEXT}"
                ))?;
                Ok(())
            })?;
            Ok((db, created))
        };
        let read = |db: &Database, revision_id: &str, allow_draft: bool| {
            db.with_read_transaction(|conn| {
                if allow_draft {
                    read_nir1_entity_relation_revision_current_for_revision(
                        conn,
                        "default-project",
                        revision_id,
                    )
                    .map(|read| match read {
                        Nir1EntityRelationRevisionCurrentRead::Unavailable { reason } => reason,
                        other => format!("{other:?}"),
                    })
                } else {
                    read_nir1_entity_relation_revision(conn, "default-project", revision_id).map(
                        |read| match read {
                            Nir1EntityRelationRevisionRead::Unavailable { reason } => reason,
                            Nir1EntityRelationRevisionRead::Available(_) => "available".into(),
                        },
                    )
                }
            })
        };

        // A draft is not accepted by the plain reader, so its body is never read;
        // the reader that accepts a draft does read it.
        let (db, created) = set_up()?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        assert_eq!(
            read(&db, &revision_id, false)?,
            "revision-not-human-approved"
        );
        assert!(read(&db, &revision_id, true).is_err());

        // A rejected Revision is not accepted by either.
        append_typed_decision(&db, "nir1-run", &created, "rejected")?;
        assert_eq!(
            read(&db, &revision_id, false)?,
            "revision-not-human-approved"
        );
        assert_eq!(
            read(&db, &revision_id, true)?,
            "revision-not-human-approved"
        );

        // A Revision that is not the proposal's current one is not accepted.
        let (db, created) = set_up()?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposals SET current_revision_id = 'another-revision'",
                [],
            )?;
            Ok(())
        })?;
        assert_eq!(read(&db, &revision_id, false)?, "revision-not-current");

        // Control: an approved, current Revision is read, and its payload is then
        // the first thing that fails.
        let (db, created) = set_up()?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;
        assert!(read(&db, &revision_id, false).is_err());
        Ok(())
    }

    #[test]
    fn graph_index_read_leaves_the_decision_body_in_sqlite() -> anyhow::Result<()> {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        db.with_conn(|conn| {
            conn.execute_batch(&format!(
                "UPDATE narrative_proposal_decisions SET decision_json = {NOT_TEXT}"
            ))?;
            Ok(())
        })?;

        let (revision, decision_id) = db
            .with_read_transaction(|conn| {
                super::read_nir1_entity_relation_revision_current_for_graph_index(
                    conn,
                    "default-project",
                    &revision_id,
                    None,
                )
            })?
            .expect("the approved Revision is read without its decision body");
        let decision = revision.decision.as_ref().expect("the approving Decision");
        assert_eq!(decision.id(), decision_id);
        assert_eq!(decision.decision(), "approved");
        assert!(decision.detail().is_none());

        // The readers that return the whole Decision need the body, and refuse it.
        assert!(db
            .with_read_transaction(|conn| {
                read_nir1_entity_relation_revision(conn, "default-project", &revision_id)
            })
            .is_err());
        Ok(())
    }

    #[test]
    fn graph_disclosure_reads_the_decision_for_approval_and_binds_it_by_token() -> anyhow::Result<()>
    {
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        run_incremental_freshness_cycle(&db)?;
        let mut typed_request = request(&db);
        for entity in &mut typed_request.bundle.entities {
            entity.scope.reading = ScopeValue::Exact {
                value: "scene:a3-source".into(),
            };
        }
        rebind_scope_tokens(&db, &mut typed_request)?;
        let created = create_nir1_entity_relation_revision(&db, typed_request)?;
        let revision_id = created["revisionId"].as_str().unwrap().to_owned();
        approve_typed_revision(&db, "nir1-run", &created)?;
        // An approval with a large body: the token covers it, the Revision does not hold it.
        let body = format!("{{\"note\":\"{}\"}}", "x".repeat(200_000));
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_decisions SET decision_json = ?1",
                [&body],
            )?;
            Ok(())
        })?;

        let (complete, graph) = db.with_read_transaction(|conn| {
            Ok((
                evaluate_nir1_entity_relation_disclosure(
                    conn,
                    "default-project",
                    &revision_id,
                    "nir1",
                )?,
                super::evaluate_nir1_entity_relation_disclosure_for_graph(
                    conn,
                    "default-project",
                    &revision_id,
                    "nir1",
                    None,
                )?,
            ))
        })?;
        let (
            Nir1EntityRelationDisclosureRead::Eligible(complete),
            Nir1EntityRelationDisclosureRead::Eligible(graph),
        ) = (complete, graph)
        else {
            anyhow::bail!("the positive A3 fixture was unavailable");
        };
        let complete_decision = complete.revision.decision.as_ref().unwrap();
        let graph_decision = graph.revision.decision.as_ref().unwrap();
        assert_eq!(
            complete_decision
                .detail()
                .map(|detail| detail.decision_json()),
            Some(body.as_str())
        );
        assert!(graph_decision.detail().is_none());
        assert_eq!(graph_decision.id(), complete_decision.id());
        assert_eq!(graph_decision.created_at(), complete_decision.created_at());
        // What the Graph binds is the same either way.
        assert_eq!(graph.decision_token, complete.decision_token);
        assert_eq!(graph.freshness_token, complete.freshness_token);
        assert_eq!(graph.reveal_state_token, complete.reveal_state_token);
        assert_eq!(
            graph.revision.bundle_digest,
            complete.revision.bundle_digest
        );
        // Each reading revalidates against itself.
        assert!(db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &graph)
        })?);
        assert!(db.with_read_transaction(|conn| {
            revalidate_nir1_entity_relation_disclosure(conn, &complete)
        })?);
        Ok(())
    }

    #[test]
    fn registration_reads_each_revision_in_the_scratch_scope_and_checks_outside_it(
    ) -> anyhow::Result<()> {
        use crate::narrative_extraction::nir1_entity_relation_index::{
            GraphWorkControl, GraphWorkStage,
        };
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex};

        struct OutsideScope(Arc<AtomicBool>);
        impl GraphWorkControl for OutsideScope {
            fn check(&mut self, _stage: GraphWorkStage) -> anyhow::Result<()> {
                assert!(
                    !self.0.load(Ordering::SeqCst),
                    "owner checks must run in Q, outside the scratch scope"
                );
                Ok(())
            }

            fn allows_full_eligibility(&self) -> bool {
                true
            }
        }

        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        // Three Revisions: the statements of the first three steps are prepared for
        // the first and reused for the other two (DR-GRW-3), so a prepare-time
        // authorizer sees only the first. The runtime observer below sees all three.
        let revisions = 3usize;
        for serial in 0..revisions {
            let mut typed = request(&db);
            typed.proposal_key = format!("nir1:review:scope-{serial}");
            rebind_scope_tokens(&db, &mut typed)?;
            let created = create_nir1_entity_relation_revision(&db, typed)?;
            approve_typed_revision(&db, "nir1-run", &created)?;
        }

        // Record, for every statement the registration prepares that mentions one
        // of the two large documents, whether it was prepared inside the scope.
        let active = Arc::new(AtomicBool::new(false));
        // And, at every VM step of every statement that mentions one of them, whether
        // the statement runs inside the scope, with how often that statement has run.
        let running = Arc::new(Mutex::new(Vec::<(String, bool, i32)>::new()));
        let db_handle = db.with_conn(|conn| {
            // SAFETY: the pointer is only used to walk this connection's statement
            // list from its progress callback, on the thread that runs the read.
            Ok(unsafe { conn.handle() } as usize)
        })?;
        db.with_conn_mut(|conn| {
            let active = Arc::clone(&active);
            let running = Arc::clone(&running);
            crate::narrative_extraction::nir1_capacity::set_progress_owner(
                conn,
                1,
                Some(move || {
                    use rusqlite::ffi;
                    let in_scope = active.load(Ordering::SeqCst);
                    // SAFETY: a read-only walk of the connection's statements while one
                    // of them is running; SQLite allows it from a progress callback.
                    unsafe {
                        let db = db_handle as *mut ffi::sqlite3;
                        let mut statement = ffi::sqlite3_next_stmt(db, std::ptr::null_mut());
                        while !statement.is_null() {
                            if ffi::sqlite3_stmt_busy(statement) != 0 {
                                let sql = std::ffi::CStr::from_ptr(ffi::sqlite3_sql(statement))
                                    .to_string_lossy()
                                    .into_owned();
                                if sql.contains("payload_json")
                                    || sql.contains("reconciliation_envelope_json")
                                {
                                    let runs = ffi::sqlite3_stmt_status(
                                        statement,
                                        ffi::SQLITE_STMTSTATUS_RUN,
                                        0,
                                    );
                                    running.lock().unwrap().push((sql, in_scope, runs));
                                }
                            }
                            statement = ffi::sqlite3_next_stmt(db, statement);
                        }
                    }
                    false
                }),
            )?;
            Ok(())
        })?;
        let scopes = Arc::new(AtomicUsize::new(0));
        let reads = Arc::new(Mutex::new(Vec::<(String, bool)>::new()));
        db.with_conn_mut(|conn| {
            let active = Arc::clone(&active);
            let reads = Arc::clone(&reads);
            conn.authorizer(Some(move |context: AuthContext<'_>| {
                if let AuthAction::Read {
                    table_name: "narrative_proposal_revisions",
                    column_name,
                } = context.action
                {
                    if matches!(column_name, "payload_json" | "reconciliation_envelope_json") {
                        reads
                            .lock()
                            .unwrap()
                            .push((column_name.to_owned(), active.load(Ordering::SeqCst)));
                    }
                }
                Authorization::Allow
            }))?;
            Ok(())
        })?;
        crate::narrative_extraction::nir1_entity_relation_index::take_revision_statements_observation();
        let source = db.with_read_transaction(|conn| {
            let mut control = OutsideScope(Arc::clone(&active));
            let mut scope = |operation: &mut dyn FnMut()| {
                assert!(
                    !active.swap(true, Ordering::SeqCst),
                    "scratch scopes must not nest"
                );
                scopes.fetch_add(1, Ordering::SeqCst);
                operation();
                active.store(false, Ordering::SeqCst);
                true
            };
            nir1_entity_relation_index::read_eligibility_source_with_control_and_scratch(
                conn,
                "default-project",
                &mut control,
                &mut scope,
                None,
            )
        })?;
        db.with_conn_mut(|conn| {
            conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            crate::narrative_extraction::nir1_capacity::set_progress_owner(
                conn,
                0,
                None::<fn() -> bool>,
            )?;
            Ok(())
        })?;

        assert_eq!(source.roster.len(), 5 * revisions);
        // The five statements were prepared once and ran once per Revision.
        let held = crate::narrative_extraction::nir1_entity_relation_index::take_revision_statements_observation()
            .expect("the read held its statements");
        assert_eq!(held.prepares, [1; 5], "{held:?}");
        assert_eq!(held.runs, [revisions as i32; 5], "{held:?}");
        assert_eq!(held.reprepares, [0; 5], "{held:?}");
        // What a statement does at run time is what the scope must cover, not only
        // where it was prepared: every step of a statement over a large document ran
        // inside the scope, and the statements reused for the later Revisions did too.
        let running = running.lock().unwrap();
        assert!(
            running.iter().all(|(_, in_scope, _)| *in_scope),
            "a statement over a large document ran outside the scratch scope: {:?}",
            running
                .iter()
                .filter(|(_, in_scope, _)| !*in_scope)
                .map(|(sql, _, runs)| (sql.chars().take(60).collect::<String>(), *runs))
                .collect::<Vec<_>>()
        );
        for (name, marker) in [
            (
                "input lengths",
                "COALESCE(octet_length(revision.payload_json), 0)",
            ),
            ("input counts", "json_array_length"),
            ("basis entity", "entity_items"),
            ("basis relation", "relation_items"),
        ] {
            let latest_run = running
                .iter()
                .filter(|(sql, _, _)| sql.contains(marker))
                .map(|(_, _, runs)| *runs)
                .max();
            assert_eq!(
                latest_run,
                Some(revisions as i32),
                "{name}: the reused statement must run in the scope for the last Revision too"
            );
        }
        drop(running);
        assert!(!active.load(Ordering::SeqCst));
        // The page, its rows, the stats, the source basis and live lengths, and the
        // A2 read of the one Revision.
        assert!(scopes.load(Ordering::SeqCst) >= 5);
        let reads = reads.lock().unwrap();
        for column in ["payload_json", "reconciliation_envelope_json"] {
            assert!(
                reads.iter().any(|(read, _)| read == column),
                "the registration never touched {column}"
            );
        }
        assert!(
            reads.iter().all(|(_, in_scope)| *in_scope),
            "a statement over a large document was prepared outside the scratch scope: {reads:?}"
        );
        Ok(())
    }
}
