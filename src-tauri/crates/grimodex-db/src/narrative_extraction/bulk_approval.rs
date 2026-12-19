//! Chronicle "bulk approve" operation (BAO/1).
//!
//! One Native-owned judgement decides whether a Chronicle proposal may be
//! bulk-approved ([`evaluate`]).  The review read ([`attach_bulk_approval`])
//! and the write path ([`narrative_extraction_chronicle_bulk_approve`]) call
//! the same function, so the screen never computes the condition itself.
//!
//! The write path composes two existing bodies in one transaction per
//! proposal: the Human-derived child creation (only `/disclosure/secret`
//! changes, true -> false) and the Human approval of that child.  Neither
//! body's checks are skipped or loosened here.

use std::cell::{Cell, OnceCell};
use std::collections::{BTreeSet, HashMap};

use anyhow::anyhow;
use grimodex_core::canonical_json_digest;
use grimodex_core::narrative_ir::CHRONICLE_EVENT_PROPOSAL_KIND;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{json, Value};

use super::chronicle_event_hints::EventHintTargets;
use super::declaration_storage::{
    read_active_dependency_declaration_set_in_tx, ActiveDependencyDeclarationSetRead,
};
use super::human_materialization::{
    classify_reveal_mappings,
    create_human_derived_revision_with_c2b_projection_materialization_in_tx_reusing,
    reveal_scene_ref, RevealMappingMatch, SealedRunDocuments,
};
use super::models::{
    AppendDecisionPayload, CreateHumanDerivedRevisionRequest, NarrativeAdapterIdentity,
};
use super::project_scope_authority::load_live_project_scope_authority;
use super::repository::{
    append_human_decision_in_tx_with_reuse, current_chronicle_run_spec_for_run,
    load_verified_chronicle_revision_review_authority, ChronicleDecisionReuse,
    ChroniclePlanAuthority, ChronicleReuseWitness, CurrentChronicleProposalPlanAuthority,
    VerifiedChronicleRevisionReviewAuthority,
};
use super::scope_authority_runtime::{
    load_sealed_snapshot_document_bindings_in_tx, SealedSnapshotDocumentBinding,
};
use super::task_leases::with_immediate_transaction;
use crate::narrative_runtime_policy::require_narrative_extraction_allowed;
use crate::Database;

const PROPOSAL_REVISION_CONSUMER_KIND: &str = "proposal-revision";
const EVIDENCE_RESOLVED_ARTIFACT_KIND: &str = "evidence.resolved@1";
const EVIDENCE_RESOLVE_TASK_KIND: &str = "evidence.resolve@1";
/// The review surface id the lineage verification reads (`human_derivation.rs`).
const REVIEW_SURFACE_ID: &str = "chronicle-review";
/// Same `createdBy` label the review screen records for a Human decision.
const REVIEW_DECISION_CREATED_BY: &str = "chronicle-extract-dialog";
/// Upper bound on one request's target list.
pub const BULK_APPROVE_MAX_TARGETS: usize = 4096;

/// Why a proposal is not (or no longer) a bulk-approval target. Serialized as
/// stable kebab-case codes; the review screen shows them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum BulkApprovalReason {
    // (a) review state
    Approved,
    Rejected,
    Held,
    Deferred,
    StatusOther,
    Applied,
    // (b) the current revision is not the AI interpretation root
    Edited,
    // (c) sealed duplicate judgement
    ProbableDuplicate,
    // PlanUnavailable は (h) の候補の読みが失敗した時（CandidateReading::Unreadable）も入る。
    // 読めなかった候補は candidate-events に数えず、承認の対象からも外す。
    PlanUnavailable,
    // (d) evidence correspondence
    EvidenceUnverified,
    // (e)(f) review reasons (RR/1)
    R0MaterialUnavailable,
    R1NarrativeFrame,
    R2Attribution,
    R3Significance,
    R4Actuality,
    // (g) the unsealed child cannot be created now
    AlreadyNonSecret,
    RevealSceneUnresolved,
    ScopeAuthorityUnavailable,
    SemanticEpochMissing,
    ParentSealMissing,
    // (h) a current Chronicle candidate (現在の年表の候補)
    CandidateEvents,
    // command-only
    ProposalNotFound,
    RevisionChanged,
}

impl BulkApprovalReason {
    pub fn code(self) -> &'static str {
        match self {
            Self::Approved => "approved",
            Self::Rejected => "rejected",
            Self::Held => "held",
            Self::Deferred => "deferred",
            Self::StatusOther => "status-other",
            Self::Applied => "applied",
            Self::Edited => "edited",
            Self::ProbableDuplicate => "probable-duplicate",
            Self::PlanUnavailable => "plan-unavailable",
            Self::EvidenceUnverified => "evidence-unverified",
            Self::R0MaterialUnavailable => "r0-material-unavailable",
            Self::R1NarrativeFrame => "r1-narrative-frame",
            Self::R2Attribution => "r2-attribution",
            Self::R3Significance => "r3-significance",
            Self::R4Actuality => "r4-actuality",
            Self::AlreadyNonSecret => "already-nonsecret",
            Self::RevealSceneUnresolved => "reveal-scene-unresolved",
            Self::ScopeAuthorityUnavailable => "scope-authority-unavailable",
            Self::SemanticEpochMissing => "semantic-epoch-missing",
            Self::ParentSealMissing => "parent-seal-missing",
            Self::CandidateEvents => "candidate-events",
            Self::ProposalNotFound => "proposal-not-found",
            Self::RevisionChanged => "revision-changed",
        }
    }
}

impl Serialize for BulkApprovalReason {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.code())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BulkApprovalVerdict {
    pub eligible: bool,
    pub reasons: Vec<BulkApprovalReason>,
}

impl BulkApprovalVerdict {
    fn from_reasons(reasons: BTreeSet<BulkApprovalReason>) -> Self {
        Self {
            eligible: reasons.is_empty(),
            reasons: reasons.into_iter().collect(),
        }
    }

    pub fn to_value(&self) -> Value {
        json!({
            "eligible": self.eligible,
            "reasons": self.reasons,
        })
    }
}

/// How the sealed Plan is read. The review bundle has already verified the
/// Plan binding of the Run for exactly one (Task, Attempt) pair, so it does not
/// pay for the same verification a second time.
pub(crate) enum PlanSource {
    /// Verify the whole binding again (the write path has no earlier proof).
    Verify,
    /// The caller verified the binding for this Task / Attempt just before.
    Verified { task_id: String, attempt_id: String },
}

/// The `evidence.resolved@1` anchors of the Run, indexed by anchor id.
pub(crate) struct EvidenceAnchors {
    anchors: Vec<Value>,
    by_id: HashMap<String, Vec<usize>>,
}

impl EvidenceAnchors {
    fn new(anchors: Vec<Value>) -> Self {
        let mut by_id: HashMap<String, Vec<usize>> = HashMap::new();
        for (index, anchor) in anchors.iter().enumerate() {
            if let Some(id) = anchor.get("id").and_then(Value::as_str) {
                by_id.entry(id.to_owned()).or_default().push(index);
            }
        }
        Self { anchors, by_id }
    }
}

/// Run-level material. Every part is read at most once per call, the first time
/// a judgement needs it, and a part that cannot be read is `None`: the judgement
/// then reports it as a reason instead of failing the caller.  The sealed parts
/// (Plan, evidence, Snapshot documents) are immutable.  The live parts (Scope
/// authority, Semantic Epoch) are advisory pre-checks of the writer, which
/// re-reads them itself inside its own transaction, so a stale value can only
/// make the write path skip a proposal or fail it (never write one the writer
/// would refuse).  Values that change per proposal (status, current Revision,
/// Application, parent seal) are never held here.
///
/// The sealed plan roster and the Snapshot/catalog proof are also handed to the
/// Decision writer ([`BulkApprovalContext::decision_reuse`]) so that it does not
/// verify them again for every proposal (DR-BAO-10).  Only the write path's
/// `PlanSource::Verify` roster, which is the writer's own full verification, can
/// be handed over.
pub(crate) struct BulkApprovalContext {
    project_id: String,
    run_id: String,
    proposal_set_id: String,
    plan_source: PlanSource,
    plan: OnceCell<Option<ChroniclePlanAuthority>>,
    /// The Snapshot/catalog proof of the Decision writer (sealed records).
    review_authority: OnceCell<Option<VerifiedChronicleRevisionReviewAuthority>>,
    /// What the sealed rows held when the plan and the Snapshot were verified.
    reuse_witness: OnceCell<Option<ChronicleReuseWitness>>,
    /// A transaction found the sealed rows different from the verified ones:
    /// nothing is reused for the rest of the command.
    reuse_abandoned: Cell<bool>,
    evidence: OnceCell<Option<EvidenceAnchors>>,
    sealed_documents: OnceCell<Option<Vec<SealedSnapshotDocumentBinding>>>,
    /// `scene_ref` of every live Scope authority mapping.
    mapping_scene_refs: OnceCell<Option<Vec<String>>>,
    epoch_present: OnceCell<bool>,
}

impl BulkApprovalContext {
    pub(crate) fn new(
        project_id: &str,
        run_id: &str,
        proposal_set_id: &str,
        plan_source: PlanSource,
    ) -> Self {
        Self {
            project_id: project_id.to_owned(),
            run_id: run_id.to_owned(),
            proposal_set_id: proposal_set_id.to_owned(),
            plan_source,
            plan: OnceCell::new(),
            review_authority: OnceCell::new(),
            reuse_witness: OnceCell::new(),
            reuse_abandoned: Cell::new(false),
            evidence: OnceCell::new(),
            sealed_documents: OnceCell::new(),
            mapping_scene_refs: OnceCell::new(),
            epoch_present: OnceCell::new(),
        }
    }

    /// The Chronicle ProposalSet of the Run. `None` when the Run is not a
    /// current Chronicle Run or does not own exactly one ProposalSet.
    pub(crate) fn proposal_set_id(
        conn: &Connection,
        project_id: &str,
        run_id: &str,
    ) -> anyhow::Result<Option<String>> {
        if !current_chronicle_run_spec_for_run(conn, project_id, run_id)? {
            return Ok(None);
        }
        let ids = conn
            .prepare(
                "SELECT id FROM narrative_proposal_sets
                  WHERE run_id = ?1 AND project_id = ?2",
            )?
            .query_map(params![run_id, project_id], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(match ids.as_slice() {
            [only] => Some(only.clone()),
            _ => None,
        })
    }

    /// `conn` must be inside a caller-owned transaction (the sealed Snapshot
    /// lookup requires one).
    fn plan_authority(&self, conn: &Connection) -> Option<&ChroniclePlanAuthority> {
        self.plan
            .get_or_init(|| match &self.plan_source {
                PlanSource::Verify => ChroniclePlanAuthority::load_verified(
                    conn,
                    &self.project_id,
                    &self.run_id,
                    &self.proposal_set_id,
                )
                .ok(),
                PlanSource::Verified {
                    task_id,
                    attempt_id,
                } => ChroniclePlanAuthority::from_bundle_verified(
                    conn,
                    &self.project_id,
                    &self.run_id,
                    &self.proposal_set_id,
                    task_id,
                    attempt_id,
                )
                .ok(),
            })
            .as_ref()
    }

    /// `conn` must be inside a caller-owned transaction (the sealed Snapshot
    /// lookup requires one).
    fn plan(
        &self,
        conn: &Connection,
    ) -> Option<&HashMap<String, CurrentChronicleProposalPlanAuthority>> {
        self.plan_authority(conn)
            .map(ChroniclePlanAuthority::matches)
    }

    fn review_authority(
        &self,
        conn: &Connection,
    ) -> Option<&VerifiedChronicleRevisionReviewAuthority> {
        self.review_authority
            .get_or_init(|| {
                load_verified_chronicle_revision_review_authority(
                    conn,
                    &self.project_id,
                    &self.run_id,
                )
                .ok()
            })
            .as_ref()
    }

    /// What the Decision writer may reuse instead of verifying it again, or
    /// `None` (the writer then verifies everything itself, exactly as the
    /// one-Decision path does) when either part could not be verified up front
    /// or the roster was not the writer's own full verification.
    fn decision_reuse(&self, conn: &Connection) -> Option<ChronicleDecisionReuse<'_>> {
        let plan = self.plan_authority(conn)?;
        if !plan.is_fully_verified() {
            return None;
        }
        let review = self.review_authority(conn)?;
        Some(ChronicleDecisionReuse { plan, review })
    }

    /// Whether the verified plan roster and Snapshot proof may still be reused
    /// by the transaction `conn` is in: the rows they were verified from still
    /// hold what they held then (one primary-key SELECT, see
    /// [`ChronicleReuseWitness`]). On a difference, or when there was nothing
    /// verified up front, it is `false` for the rest of the command and the
    /// writer verifies everything itself, exactly as the one-Decision path does.
    fn reuse_still_holds(&self, conn: &Connection) -> bool {
        if self.reuse_abandoned.get() {
            return false;
        }
        let holds = self.decision_reuse(conn).is_some()
            && self
                .reuse_witness
                .get()
                .and_then(Option::as_ref)
                .is_some_and(|witness| witness.still_holds(conn, &self.project_id, &self.run_id));
        if !holds {
            self.reuse_abandoned.set(true);
        }
        holds
    }

    fn evidence(&self, conn: &Connection) -> Option<&EvidenceAnchors> {
        self.evidence
            .get_or_init(|| {
                load_resolved_evidence_anchors(conn, &self.run_id)
                    .ok()
                    .map(EvidenceAnchors::new)
            })
            .as_ref()
    }

    fn sealed_documents(&self, conn: &Connection) -> Option<&[SealedSnapshotDocumentBinding]> {
        self.sealed_documents
            .get_or_init(|| {
                load_sealed_snapshot_document_bindings_in_tx(conn, &self.project_id, &self.run_id)
                    .ok()
            })
            .as_deref()
    }

    /// The sealed Snapshot documents of the Run, for the child writer.
    fn sealed_run_documents(&self, conn: &Connection) -> Option<SealedRunDocuments<'_>> {
        Some(SealedRunDocuments {
            project_id: &self.project_id,
            run_id: &self.run_id,
            documents: self.sealed_documents(conn)?,
        })
    }

    fn mapping_scene_refs(&self, conn: &Connection) -> Option<&[String]> {
        self.mapping_scene_refs
            .get_or_init(|| {
                load_live_project_scope_authority(
                    conn,
                    &self.project_id,
                    &format!("project:scope-authority:{}", self.project_id),
                )
                .ok()
                .map(|authority| {
                    authority
                        .mappings
                        .iter()
                        .map(|mapping| mapping.scene_ref.clone())
                        .collect()
                })
            })
            .as_deref()
    }

    fn epoch_present(&self, conn: &Connection) -> bool {
        *self.epoch_present.get_or_init(|| {
            matches!(
                super::semantic_epoch::get_current_epoch(conn, &self.project_id),
                Ok(Some(_))
            )
        })
    }

    /// Read every part now. The write path does this once, in one short
    /// transaction, so the per-proposal transactions only read per-proposal
    /// values.
    fn warm(&self, conn: &Connection) {
        self.plan(conn);
        self.review_authority(conn);
        // Only when both were verified: the witness is what a later transaction
        // compares the rows with, and it is read in this same transaction.
        if self.decision_reuse(conn).is_some() {
            self.reuse_witness.get_or_init(|| {
                ChronicleReuseWitness::capture(conn, &self.project_id, &self.run_id).ok()
            });
        }
        self.evidence(conn);
        self.sealed_documents(conn);
        self.mapping_scene_refs(conn);
        self.epoch_present(conn);
    }
}

/// The current `evidence.resolved@1` anchors of the Run: the artifact of the
/// completed current Attempt of the evidence task, with a verified canonical
/// digest.
fn load_resolved_evidence_anchors(conn: &Connection, run_id: &str) -> anyhow::Result<Vec<Value>> {
    let rows = conn
        .prepare(
            "SELECT a.payload_storage, a.payload_json, a.payload_digest
               FROM narrative_extraction_artifacts a
               JOIN narrative_extraction_tasks t
                 ON t.id = a.task_id AND t.run_id = a.run_id
               JOIN narrative_extraction_attempts attempt
                 ON attempt.id = a.attempt_id
                AND attempt.task_id = t.id
                AND attempt.attempt_number = t.attempt_count
                AND attempt.status = 'completed'
              WHERE a.run_id = ?1
                AND a.artifact_kind = ?2
                AND t.task_kind = ?3
                AND t.status = 'completed'",
        )?
        .query_map(
            params![
                run_id,
                EVIDENCE_RESOLVED_ARTIFACT_KIND,
                EVIDENCE_RESOLVE_TASK_KIND
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let [(storage, payload, digest)] = rows.as_slice() else {
        return Err(anyhow!(
            "NEX_BULK_APPROVE_EVIDENCE_UNAVAILABLE: Run needs exactly one current evidence artifact"
        ));
    };
    anyhow::ensure!(
        storage == "inline-json",
        "NEX_BULK_APPROVE_EVIDENCE_UNAVAILABLE: evidence artifact is not inline-json"
    );
    let payload: Value = serde_json::from_str(
        payload
            .as_deref()
            .ok_or_else(|| anyhow!("NEX_BULK_APPROVE_EVIDENCE_UNAVAILABLE: no payload"))?,
    )?;
    anyhow::ensure!(
        digest.as_deref() == Some(canonical_json_digest(&payload)?.as_str()),
        "NEX_BULK_APPROVE_EVIDENCE_UNAVAILABLE: evidence artifact digest is not canonical"
    );
    Ok(payload
        .get("anchors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

/// Stored values of one proposal and its current revision.
pub(crate) struct ProposalFacts {
    pub(crate) proposal_id: String,
    pub(crate) proposal_set_id: String,
    pub(crate) project_id: String,
    pub(crate) run_id: String,
    proposal_key: String,
    kind: String,
    status: String,
    pub(crate) current_revision_id: Option<String>,
    origin_kind: Option<String>,
    envelope_digest: Option<String>,
    payload: Option<Value>,
    envelope: Option<Value>,
    /// `revision_number` of the current Revision row.
    revision_number: Option<i64>,
    application_count: i64,
}

pub(crate) fn load_facts(
    conn: &Connection,
    proposal_id: &str,
) -> anyhow::Result<Option<ProposalFacts>> {
    #[allow(clippy::type_complexity)]
    let row: Option<(
        String,
        String,
        String,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<i64>,
        i64,
    )> = conn
        .query_row(
            "SELECT p.proposal_set_id, s.project_id, s.run_id, p.proposal_key, p.kind,
                    p.status, p.current_revision_id, r.origin_kind,
                    r.reconciliation_envelope_digest, r.payload_json,
                    r.reconciliation_envelope_json,
                    r.revision_number,
                    (SELECT COUNT(*) FROM narrative_proposal_applications
                      WHERE proposal_id = p.id)
               FROM narrative_proposals p
               JOIN narrative_proposal_sets s ON s.id = p.proposal_set_id
               LEFT JOIN narrative_proposal_revisions r
                 ON r.id = p.current_revision_id AND r.proposal_id = p.id
              WHERE p.id = ?1",
            params![proposal_id],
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
                    row.get(8)?,
                    row.get(9)?,
                    row.get(10)?,
                    row.get(11)?,
                    row.get(12)?,
                ))
            },
        )
        .optional()?;
    let Some((
        proposal_set_id,
        project_id,
        run_id,
        proposal_key,
        kind,
        status,
        current_revision_id,
        origin_kind,
        envelope_digest,
        payload,
        envelope,
        revision_number,
        application_count,
    )) = row
    else {
        return Ok(None);
    };
    Ok(Some(ProposalFacts {
        proposal_id: proposal_id.to_owned(),
        proposal_set_id,
        project_id,
        run_id,
        proposal_key,
        kind,
        status,
        current_revision_id,
        origin_kind,
        envelope_digest,
        payload: payload.and_then(|text| serde_json::from_str(&text).ok()),
        envelope: envelope.and_then(|text| serde_json::from_str(&text).ok()),
        revision_number,
        application_count,
    }))
}

/// (e): RR/1. Only `story-world` / `narrator` / `scene-level` / `actual` give no
/// reason; any other known value is its own reason; an unknown or missing value
/// is R0 (shown, never silently passed).
fn review_reasons(assertion_payload: &Value, reasons: &mut BTreeSet<BulkApprovalReason>) {
    let field = |name: &str| assertion_payload.get(name).and_then(Value::as_str);
    match field("narrativeFrame") {
        Some("story-world") => {}
        Some("flashback" | "dream" | "reported" | "hypothetical" | "unknown") => {
            reasons.insert(BulkApprovalReason::R1NarrativeFrame);
        }
        _ => {
            reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
        }
    }
    match field("attribution") {
        Some("narrator") => {}
        Some(other)
            if other == "unknown"
                || other
                    .strip_prefix("character:")
                    .is_some_and(|id| !id.trim().is_empty()) =>
        {
            reasons.insert(BulkApprovalReason::R2Attribution);
        }
        _ => {
            reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
        }
    }
    match field("significance") {
        Some("scene-level") => {}
        Some("major") => {
            reasons.insert(BulkApprovalReason::R3Significance);
        }
        _ => {
            reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
        }
    }
    match field("actuality") {
        Some("actual") => {}
        Some("attempted" | "prevented") => {
            reasons.insert(BulkApprovalReason::R4Actuality);
        }
        _ => {
            reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
        }
    }
}

/// (d): the Envelope evidence set is non-empty and each entry corresponds to
/// exactly one sealed `evidence.resolved@1` anchor (id, document, quote, quote
/// digest) whose resolution `method` is `exact` or `exact-with-context` (the
/// same proposals the review screen counts as exactly evidenced).
fn evidence_corresponds(envelope: &Value, evidence_anchors: &EvidenceAnchors) -> bool {
    let Some(evidence) = envelope
        .pointer("/effectiveMaterialBasis/evidenceSet")
        .and_then(Value::as_array)
    else {
        return false;
    };
    if evidence.is_empty() {
        return false;
    }
    let mut seen = BTreeSet::new();
    for entry in evidence {
        let text = |name: &str| entry.get(name).and_then(Value::as_str);
        let (Some(evidence_ref), Some(document_ref), Some(quote), Some(quote_digest)) = (
            text("evidenceRef"),
            text("documentRef"),
            text("quote"),
            text("quoteDigest"),
        ) else {
            return false;
        };
        if evidence_ref.is_empty() || !seen.insert(evidence_ref) {
            return false;
        }
        let matching = evidence_anchors
            .by_id
            .get(evidence_ref)
            .map(|indexes| {
                indexes
                    .iter()
                    .map(|index| &evidence_anchors.anchors[*index])
                    .filter(|anchor| {
                        anchor.get("documentRef").and_then(Value::as_str) == Some(document_ref)
                            && anchor.get("quote").and_then(Value::as_str) == Some(quote)
                            && anchor.get("quoteDigest").and_then(Value::as_str)
                                == Some(quote_digest)
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let [anchor] = matching.as_slice() else {
            return false;
        };
        if !matches!(
            anchor.get("method").and_then(Value::as_str),
            Some("exact" | "exact-with-context")
        ) {
            return false;
        }
    }
    true
}

/// The sealed duplicate judgement of extraction time for one proposal: `Some(true)`
/// when the sealed Plan marked it a probable duplicate or its current title is not
/// the title the Plan sealed (Native has no second title normalizer), `Some(false)`
/// when it is neither, `None` when the Plan cannot be read. The one rule behind the
/// bulk-approval reason (c) and the Scene read's duplicate flag.
pub(crate) fn sealed_probable_duplicate(
    conn: &Connection,
    ctx: &BulkApprovalContext,
    proposal_key: &str,
    title: Option<&str>,
) -> Option<bool> {
    let plan = ctx.plan(conn).and_then(|plan| plan.get(proposal_key))?;
    let status = plan.match_value.get("status").and_then(Value::as_str);
    Some(status != Some("none") || title != Some(plan.planned_title.as_str()))
}

/// 候補の読みの結果（(h) の入力）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CandidateReading {
    Candidate,
    /// 正規化した題が空で、DB を読まない場合も含む。
    NoCandidate,
    /// 候補を読めなかったので plan-unavailable で外す。
    Unreadable,
    /// 取り込み済み、または材料なし。(a)(b)(c) で外す。
    NotRead,
}

/// facts の位置を保って一度だけ読む。失敗を空に変えるカードの結果は使わない。
fn candidate_readings(
    conn: &Connection,
    ctx: &BulkApprovalContext,
    facts: &[Option<&ProposalFacts>],
) -> Vec<CandidateReading> {
    let mut readings = vec![CandidateReading::NotRead; facts.len()];
    let mut targets = EventHintTargets::default();
    let mut registered = Vec::new();
    for (i, row) in facts.iter().enumerate() {
        let Some(row) = row else { continue };
        let (0, Some(payload), Some(envelope)) =
            (row.application_count, &row.payload, &row.envelope)
        else {
            continue;
        };
        let title = payload.get("title").and_then(Value::as_str);
        if targets.include(i, &row.proposal_id, &row.run_id, title, envelope) {
            registered.push(i);
        } else {
            readings[i] = CandidateReading::NoCandidate;
        }
    }
    if registered.is_empty() {
        return readings;
    }
    #[cfg(test)]
    candidate_reading_tests::HINT_READS.set(candidate_reading_tests::HINT_READS.get() + 1);
    let hints = targets.event_hints(conn, &ctx.project_id, facts.len());
    for i in registered {
        readings[i] = match &hints {
            Ok(hints) if hints[i].is_empty() => CandidateReading::NoCandidate,
            Ok(_) => CandidateReading::Candidate,
            Err(_) => CandidateReading::Unreadable,
        };
    }
    readings
}

/// The one judgement. `conn` must be inside a transaction.
pub(crate) fn evaluate(
    conn: &Connection,
    ctx: &BulkApprovalContext,
    facts: &ProposalFacts,
    candidate: CandidateReading,
) -> BulkApprovalVerdict {
    let mut reasons = BTreeSet::new();

    // (a) review state; this Proposal has no Application.
    match facts.status.as_str() {
        "unreviewed" => {}
        "approved" => {
            reasons.insert(BulkApprovalReason::Approved);
        }
        "rejected" => {
            reasons.insert(BulkApprovalReason::Rejected);
        }
        "held" => {
            reasons.insert(BulkApprovalReason::Held);
        }
        "deferred" => {
            reasons.insert(BulkApprovalReason::Deferred);
        }
        _ => {
            reasons.insert(BulkApprovalReason::StatusOther);
        }
    }
    if facts.application_count > 0 {
        reasons.insert(BulkApprovalReason::Applied);
    }
    if facts.kind != CHRONICLE_EVENT_PROPOSAL_KIND
        || facts.project_id != ctx.project_id
        || facts.run_id != ctx.run_id
        || facts.proposal_set_id != ctx.proposal_set_id
    {
        reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
    }

    // (b)(e)(f): the sealed Envelope of the current revision.
    let envelope = facts.envelope.as_ref().filter(|envelope| {
        facts.origin_kind.as_deref() == Some("enveloped")
            && facts.envelope_digest.is_some()
            && envelope.get("schemaVersion") == Some(&json!(2))
    });
    match envelope {
        None => {
            reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
        }
        Some(envelope) => {
            let basis = envelope
                .pointer("/revisionBasis/kind")
                .and_then(Value::as_str);
            let has_parent = envelope
                .pointer("/revisionBasis/parentRevisionId")
                .is_some_and(|parent| !parent.is_null());
            match basis {
                // The row must agree with the Envelope's own claim: the AI
                // interpretation root is the first Revision of the Proposal.
                Some("interpretation") if !has_parent && facts.revision_number == Some(1) => {}
                Some("human-derived") => {
                    reasons.insert(BulkApprovalReason::Edited);
                }
                _ => {
                    reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
                }
            }
            match envelope.pointer("/assertion/payload") {
                Some(payload) if payload.is_object() => review_reasons(payload, &mut reasons),
                _ => {
                    reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
                }
            }
            // (d)
            let corresponds = ctx
                .evidence(conn)
                .is_some_and(|anchors| evidence_corresponds(envelope, anchors));
            if !corresponds {
                reasons.insert(BulkApprovalReason::EvidenceUnverified);
            }
        }
    }

    // (c) the sealed duplicate judgement of extraction time.
    let title = facts
        .payload
        .as_ref()
        .and_then(|payload| payload.get("title"))
        .and_then(Value::as_str);
    match sealed_probable_duplicate(conn, ctx, &facts.proposal_key, title) {
        None => {
            reasons.insert(BulkApprovalReason::PlanUnavailable);
        }
        Some(true) => {
            reasons.insert(BulkApprovalReason::ProbableDuplicate);
        }
        Some(false) => {}
    }

    // (h) 現在の年表の候補。取り込み済みは読まない。
    if facts.application_count == 0 {
        match candidate {
            CandidateReading::Candidate => {
                reasons.insert(BulkApprovalReason::CandidateEvents);
            }
            CandidateReading::Unreadable => {
                reasons.insert(BulkApprovalReason::PlanUnavailable);
            }
            CandidateReading::NoCandidate | CandidateReading::NotRead => {}
        }
    }

    // (g) can the unsealed child be created now? Only read-only prerequisites;
    // everything else surfaces as the writer's own failure.
    if reasons.is_empty() {
        child_prerequisites(conn, ctx, facts, &mut reasons);
    }
    BulkApprovalVerdict::from_reasons(reasons)
}

fn child_prerequisites(
    conn: &Connection,
    ctx: &BulkApprovalContext,
    facts: &ProposalFacts,
    reasons: &mut BTreeSet<BulkApprovalReason>,
) {
    let Some(payload) = facts.payload.as_ref() else {
        reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
        return;
    };
    match payload
        .pointer("/disclosure/secret")
        .and_then(Value::as_bool)
    {
        Some(true) => {}
        Some(false) => {
            reasons.insert(BulkApprovalReason::AlreadyNonSecret);
        }
        None => {
            reasons.insert(BulkApprovalReason::R0MaterialUnavailable);
        }
    }
    // The reveal document resolves to exactly one sealed Snapshot document, and
    // its Scene to exactly one live mapping (same rule as the ScopeOverride
    // authority resolution of the child writer).
    let reveal_ref = payload
        .pointer("/disclosure/revealDocumentRef")
        .and_then(Value::as_str)
        .filter(|reference| !reference.trim().is_empty() && reference.trim() == *reference);
    match (reveal_ref, ctx.sealed_documents(conn)) {
        (Some(reveal_ref), Some(documents)) => {
            let nodes = documents
                .iter()
                .filter(|document| document.document_ref == reveal_ref)
                .map(|document| document.node_id.as_str())
                .collect::<Vec<_>>();
            match nodes.as_slice() {
                [node] => match ctx.mapping_scene_refs(conn) {
                    Some(scene_refs) => {
                        let scene_ref = reveal_scene_ref(node);
                        // The writer's own classification: exactly one mapping.
                        if !matches!(
                            classify_reveal_mappings(
                                scene_refs.iter().filter(|r| **r == scene_ref)
                            ),
                            RevealMappingMatch::Unique(_)
                        ) {
                            reasons.insert(BulkApprovalReason::RevealSceneUnresolved);
                        }
                    }
                    None => {
                        reasons.insert(BulkApprovalReason::ScopeAuthorityUnavailable);
                    }
                },
                _ => {
                    reasons.insert(BulkApprovalReason::RevealSceneUnresolved);
                }
            }
        }
        _ => {
            reasons.insert(BulkApprovalReason::RevealSceneUnresolved);
        }
    }
    if !ctx.epoch_present(conn) {
        reasons.insert(BulkApprovalReason::SemanticEpochMissing);
    }
    let sealed = facts
        .current_revision_id
        .as_deref()
        .is_some_and(|revision_id| {
            matches!(
                read_active_dependency_declaration_set_in_tx(
                    conn,
                    &facts.project_id,
                    PROPOSAL_REVISION_CONSUMER_KIND,
                    revision_id,
                ),
                Ok(ActiveDependencyDeclarationSetRead::Active(_))
            )
        });
    if !sealed {
        reasons.insert(BulkApprovalReason::ParentSealMissing);
    }
}

/// Add `bulkApproval: { eligible, reasons }` to every proposal of a current
/// Chronicle review bundle. Never fails the bundle: material that cannot be
/// read is reported as reasons.
///
/// `verified_plan` is the (Task, Attempt) pair whose Plan binding the bundle has
/// just verified. Run-level material is read the first time a judgement needs
/// it (the Snapshot documents, Scope authority and Semantic Epoch only when a
/// proposal passes every earlier condition).
pub(crate) fn attach_bulk_approval(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
    proposal_set_id: &str,
    verified_plan: Option<(&str, &str)>,
    proposals: &mut [Value],
) {
    let unavailable = || {
        BulkApprovalVerdict::from_reasons(BTreeSet::from([
            BulkApprovalReason::R0MaterialUnavailable,
        ]))
    };
    // A nested BEGIN fails, and that would mark every proposal unavailable. Read
    // inside the caller's transaction when there is one; open our own only when the
    // connection is idle.
    let own_transaction;
    let reader: &Connection = if conn.is_autocommit() {
        let Ok(tx) = conn.unchecked_transaction() else {
            for proposal in proposals {
                if let Some(object) = proposal.as_object_mut() {
                    object.insert("bulkApproval".to_owned(), unavailable().to_value());
                }
            }
            return;
        };
        own_transaction = tx;
        &own_transaction
    } else {
        conn
    };
    let plan_source = match verified_plan {
        Some((task_id, attempt_id)) => PlanSource::Verified {
            task_id: task_id.to_owned(),
            attempt_id: attempt_id.to_owned(),
        },
        None => PlanSource::Verify,
    };
    let ctx = BulkApprovalContext::new(project_id, run_id, proposal_set_id, plan_source);
    let facts: Vec<_> = proposals
        .iter()
        .map(|proposal| {
            let id = proposal.get("proposalId")?.as_str()?;
            load_facts(reader, id).ok().flatten()
        })
        .collect();
    let refs: Vec<_> = facts.iter().map(Option::as_ref).collect();
    let readings = candidate_readings(reader, &ctx, &refs);
    for (i, proposal) in proposals.iter_mut().enumerate() {
        let verdict = refs[i]
            .map(|facts| evaluate(reader, &ctx, facts, readings[i]))
            .unwrap_or_else(unavailable);
        if let Some(object) = proposal.as_object_mut() {
            object.insert("bulkApproval".to_owned(), verdict.to_value());
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChronicleBulkApproveTarget {
    pub proposal_id: String,
    pub revision_id: String,
}

/// The renderer shows these targets; it never supplies content, a secret value,
/// an actor or a request identity.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChronicleBulkApprovePayload {
    pub project_id: String,
    pub run_id: String,
    pub targets: Vec<ChronicleBulkApproveTarget>,
}

fn validate_payload(payload: &ChronicleBulkApprovePayload) -> anyhow::Result<()> {
    let trimmed = |value: &str| !value.is_empty() && value.trim() == value;
    anyhow::ensure!(
        trimmed(&payload.project_id) && trimmed(&payload.run_id),
        "NEX_BULK_APPROVE_INVALID: projectId and runId must be trimmed and non-empty"
    );
    anyhow::ensure!(
        !payload.targets.is_empty() && payload.targets.len() <= BULK_APPROVE_MAX_TARGETS,
        "NEX_BULK_APPROVE_INVALID: targets must hold 1..={BULK_APPROVE_MAX_TARGETS} entries"
    );
    let mut seen = BTreeSet::new();
    for target in &payload.targets {
        anyhow::ensure!(
            trimmed(&target.proposal_id) && trimmed(&target.revision_id),
            "NEX_BULK_APPROVE_INVALID: target ids must be trimmed and non-empty"
        );
        anyhow::ensure!(
            seen.insert(target.proposal_id.as_str()),
            "NEX_BULK_APPROVE_INVALID: duplicate target proposal"
        );
    }
    Ok(())
}

pub(super) enum Outcome<R = BulkApprovalReason> {
    Approved {
        proposal_id: String,
        revision_id: String,
        decision_id: String,
    },
    Skipped(Vec<R>),
}

/// One proposal, inside the caller's transaction: re-judge, build the child
/// payload from the stored parent payload (only `/disclosure/secret` changes),
/// write the child with the existing writer body, approve it with the existing
/// decision body.
fn approve_one(
    conn: &mut Connection,
    ctx: &BulkApprovalContext,
    target: &ChronicleBulkApproveTarget,
) -> anyhow::Result<Outcome> {
    require_narrative_extraction_allowed(conn)?;
    let Some(facts) = load_facts(conn, &target.proposal_id)? else {
        return Ok(Outcome::Skipped(vec![BulkApprovalReason::ProposalNotFound]));
    };
    if facts.project_id != ctx.project_id
        || facts.run_id != ctx.run_id
        || facts.proposal_set_id != ctx.proposal_set_id
    {
        return Ok(Outcome::Skipped(vec![BulkApprovalReason::ProposalNotFound]));
    }
    if facts.current_revision_id.as_deref() != Some(target.revision_id.as_str()) {
        return Ok(Outcome::Skipped(vec![BulkApprovalReason::RevisionChanged]));
    }
    let candidate = candidate_readings(conn, ctx, &[Some(&facts)])[0];
    let verdict = evaluate(conn, ctx, &facts, candidate);
    if !verdict.eligible {
        return Ok(Outcome::Skipped(verdict.reasons));
    }
    let (Some(mut payload), Some(parent_digest)) =
        (facts.payload.clone(), facts.envelope_digest.clone())
    else {
        return Ok(Outcome::Skipped(vec![
            BulkApprovalReason::R0MaterialUnavailable,
        ]));
    };
    payload["disclosure"]["secret"] = Value::Bool(false);
    // Inside this transaction: do the rows the plan roster and the Snapshot proof
    // were verified from still hold what they held then? If not, the child
    // writer and the Decision writer verify everything themselves.
    let reusable = ctx.reuse_still_holds(conn);
    let sealed_run_documents = if reusable {
        ctx.sealed_run_documents(conn)
    } else {
        None
    };
    let saved = create_human_derived_revision_with_c2b_projection_materialization_in_tx_reusing(
        conn,
        &ctx.project_id,
        &CreateHumanDerivedRevisionRequest {
            proposal_id: facts.proposal_id.clone(),
            expected_current_revision_id: target.revision_id.clone(),
            parent_revision_id: target.revision_id.clone(),
            expected_parent_envelope_digest: parent_digest,
            proposal_payload: payload,
            adapter: NarrativeAdapterIdentity {
                id: "chronicle.scene-event".to_owned(),
                version: "1".to_owned(),
            },
            surface_id: REVIEW_SURFACE_ID.to_owned(),
        },
        None,
        sealed_run_documents.as_ref(),
    )?;
    let child_revision_id = saved
        .get("revisionId")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("NEX_BULK_APPROVE_CHILD_RECEIPT_INVALID: no child revisionId"))?
        .to_owned();
    // The sealed plan roster and Snapshot proof were verified in full when the
    // run-level material was warmed. The writer still reads, for this
    // proposal and inside this transaction, everything that can change between
    // two proposals (this Proposal's Applications, the Run spec, current
    // Revision and status, and the child's title).
    let reuse = if reusable {
        ctx.decision_reuse(conn)
    } else {
        None
    };
    let decision = append_human_decision_in_tx_with_reuse(
        conn,
        &AppendDecisionPayload {
            run_id: ctx.run_id.clone(),
            project_id: ctx.project_id.clone(),
            proposal_id: facts.proposal_id.clone(),
            revision_id: child_revision_id.clone(),
            decision: "approved".to_owned(),
            decision_json: None,
            created_by: Some(REVIEW_DECISION_CREATED_BY.to_owned()),
        },
        reuse.as_ref(),
    )?;
    let decision_id = decision
        .get("decisionId")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("NEX_BULK_APPROVE_DECISION_RECEIPT_INVALID: no decisionId"))?
        .to_owned();
    Ok(Outcome::Approved {
        proposal_id: facts.proposal_id,
        revision_id: child_revision_id,
        decision_id,
    })
}

/// The stable `NEX_...` code at the head of an error chain.
pub(super) fn failure_code(error: &anyhow::Error, fallback: &str) -> String {
    for cause in error.chain() {
        let text = cause.to_string();
        let head = text.split(':').next().unwrap_or("");
        if head.starts_with("NEX_")
            && head
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        {
            return head.to_owned();
        }
    }
    fallback.to_owned()
}

/// Bulk approval. One transaction per proposal; a failed proposal is rolled
/// back and reported, the rest continue. `should_stop` is asked between
/// proposals (shutdown / workspace switch): the results so far are returned.
///
/// The Database connection is one mutex shared with every other write (the
/// manuscript autosave among them), so it is held only for one short read of
/// the run-level material and then for one proposal at a time: the lock is
/// released between proposals, and `should_stop` runs without it.
pub fn chronicle_bulk_approve(
    db: &Database,
    payload: ChronicleBulkApprovePayload,
    should_stop: &mut dyn FnMut() -> bool,
) -> anyhow::Result<Value> {
    validate_payload(&payload)?;
    let ctx = db.with_conn(|conn| {
        require_narrative_extraction_allowed(conn)?;
        let tx = conn.unchecked_transaction()?;
        let proposal_set_id =
            BulkApprovalContext::proposal_set_id(&tx, &payload.project_id, &payload.run_id)?
                .ok_or_else(|| {
                    anyhow!(
                        "NEX_BULK_APPROVE_RUN_UNSUPPORTED: run is not a current Chronicle review with one ProposalSet"
                    )
                })?;
        let ctx = BulkApprovalContext::new(
            &payload.project_id,
            &payload.run_id,
            &proposal_set_id,
            PlanSource::Verify,
        );
        ctx.warm(&tx);
        Ok(ctx)
    })?;
    run_targets(&payload.targets, should_stop, &mut |target| {
        let outcome = db.with_conn_mut(|conn| {
            Ok(with_immediate_transaction(conn, |conn| {
                approve_one(conn, &ctx, target)
            }))
        })?;
        #[cfg(test)]
        candidate_reading_tests::after_target();
        Ok(outcome)
    })
}

/// The per-proposal loop of [`chronicle_bulk_approve`]. `attempt` runs one
/// proposal: the outer `Err` means the connection itself is unavailable, the inner
/// result is the proposal's own outcome. Split out so the order of outcomes can be
/// tested with a substitute for the database work.
fn run_targets(
    targets: &[ChronicleBulkApproveTarget],
    should_stop: &mut dyn FnMut() -> bool,
    attempt: &mut dyn FnMut(&ChronicleBulkApproveTarget) -> anyhow::Result<anyhow::Result<Outcome>>,
) -> anyhow::Result<Value> {
    run_approval_targets(targets, should_stop, attempt, |error| {
        failure_code(error, "NEX_BULK_APPROVE_FAILED")
    })
}

pub(super) fn run_approval_targets<R: Serialize>(
    targets: &[ChronicleBulkApproveTarget],
    should_stop: &mut dyn FnMut() -> bool,
    attempt: &mut dyn FnMut(
        &ChronicleBulkApproveTarget,
    ) -> anyhow::Result<anyhow::Result<Outcome<R>>>,
    code: impl Fn(&anyhow::Error) -> String,
) -> anyhow::Result<Value> {
    let mut approved = Vec::new();
    let mut skipped = Vec::new();
    let mut failed = Vec::new();
    let mut stopped = false;
    for target in targets {
        if should_stop() {
            stopped = true;
            break;
        }
        let attempt = match attempt(target) {
            Ok(attempt) => attempt,
            Err(error) => {
                // The connection itself is unavailable (closed, switching
                // workspace): nothing after this proposal can run either.
                failed.push(json!({
                    "proposalId": target.proposal_id,
                    "code": code(&error),
                }));
                stopped = true;
                break;
            }
        };
        match attempt {
            Ok(Outcome::Approved {
                proposal_id,
                revision_id,
                decision_id,
            }) => approved.push(json!({
                "proposalId": proposal_id,
                "revisionId": revision_id,
                "decisionId": decision_id,
            })),
            Ok(Outcome::Skipped(reasons)) => skipped.push(json!({
                "proposalId": target.proposal_id,
                "reasons": reasons,
            })),
            Err(error) => {
                // An unproven rollback leaves the connection unreliable:
                // never continue on it.
                if format!("{error:#}").contains("NEX_DB_TRANSACTION_CLEANUP_UNPROVEN") {
                    return Err(error);
                }
                failed.push(json!({
                    "proposalId": target.proposal_id,
                    "code": code(&error),
                }));
            }
        }
    }
    Ok(json!({
        "approved": approved,
        "skipped": skipped,
        "failed": failed,
        "stopped": stopped,
    }))
}

#[cfg(test)]
mod run_targets_tests {
    use super::*;

    fn target(id: &str) -> ChronicleBulkApproveTarget {
        ChronicleBulkApproveTarget {
            proposal_id: id.to_owned(),
            revision_id: format!("{id}-rev"),
        }
    }

    fn approved(id: &str) -> anyhow::Result<anyhow::Result<Outcome>> {
        Ok(Ok(Outcome::Approved {
            proposal_id: id.to_owned(),
            revision_id: format!("{id}-child"),
            decision_id: format!("{id}-decision"),
        }))
    }

    /// A proposal that fails (rolled back) does not stop the next one: failed, then approved.
    #[test]
    fn a_failed_proposal_is_reported_and_the_next_one_is_approved() {
        let targets = [target("a"), target("b")];
        let mut ran = Vec::new();
        let result = run_targets(&targets, &mut || false, &mut |t| {
            ran.push(t.proposal_id.clone());
            if t.proposal_id == "a" {
                Ok(Err(anyhow!("NEX_TEST_FAILURE: boom")))
            } else {
                approved(&t.proposal_id)
            }
        })
        .expect("results");
        assert_eq!(ran, ["a", "b"]);
        assert_eq!(result["failed"], json!([{"proposalId": "a", "code": "NEX_TEST_FAILURE"}]));
        assert_eq!(result["approved"][0]["proposalId"], "b");
        assert_eq!(result["skipped"], json!([]));
        assert_eq!(result["stopped"], false);
    }

    /// The connection itself being unavailable fails that proposal, stops, and runs nothing after.
    #[test]
    fn an_unavailable_connection_fails_that_proposal_and_stops() {
        let targets = [target("a"), target("b"), target("c")];
        let mut ran = Vec::new();
        let result = run_targets(&targets, &mut || false, &mut |t| {
            ran.push(t.proposal_id.clone());
            if t.proposal_id == "b" {
                Err(anyhow!("NEX_DB_CONNECTION_UNUSABLE: quarantined"))
            } else {
                approved(&t.proposal_id)
            }
        })
        .expect("results");
        assert_eq!(ran, ["a", "b"], "nothing after the unavailable connection runs");
        assert_eq!(result["approved"][0]["proposalId"], "a");
        assert_eq!(
            result["failed"],
            json!([{"proposalId": "b", "code": "NEX_DB_CONNECTION_UNUSABLE"}])
        );
        assert_eq!(result["stopped"], true);
    }

    /// An unproven rollback is never continued on.
    #[test]
    fn an_unproven_rollback_aborts_the_whole_run() {
        let targets = [target("a"), target("b")];
        let mut ran = 0;
        let result = run_targets(&targets, &mut || false, &mut |_| {
            ran += 1;
            Ok(Err(anyhow!("NEX_DB_TRANSACTION_CLEANUP_UNPROVEN: x")))
        });
        assert!(result.is_err());
        assert_eq!(ran, 1);
    }
}

#[cfg(test)]
mod candidate_reading_tests {
    use super::*;
    use crate::narrative_extraction::nir1_chronicle_index::test_support::Fixture;
    use std::cell::RefCell;

    type Hook = Box<dyn FnOnce()>;

    thread_local! {
        pub(super) static HINT_READS: Cell<usize> = const { Cell::new(0) };
        static AFTER_TARGET: RefCell<Option<Hook>> = const { RefCell::new(None) };
    }

    pub(super) fn after_target() {
        let hook = AFTER_TARGET.with(|slot| slot.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }

    fn two_targets(fixture: &Fixture) -> ChronicleBulkApprovePayload {
        let run = &fixture.manifest["runs"]["three"];
        ChronicleBulkApprovePayload {
            project_id: fixture.project().to_owned(),
            run_id: run["runId"].as_str().unwrap().to_owned(),
            targets: run["proposals"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| ChronicleBulkApproveTarget {
                    proposal_id: row["proposalId"].as_str().unwrap().to_owned(),
                    revision_id: row["revisionId"].as_str().unwrap().to_owned(),
                })
                .collect(),
        }
    }

    #[test]
    fn approval_rereads_candidates_after_the_previous_transaction() -> anyhow::Result<()> {
        let fixture = Fixture::multi_window();
        let payload = two_targets(&fixture);
        let before = chronicle_bulk_approve(&fixture.db, payload.clone(), &mut || false)?;
        let second = &payload.targets[1];
        assert_eq!(before["skipped"][1]["proposalId"], second.proposal_id);
        let mut expected = before["skipped"][1].clone();
        let reasons = expected["reasons"].as_array_mut().unwrap();
        assert!(!reasons.contains(&json!("candidate-events")));
        reasons.push(json!("candidate-events"));
        let path = fixture.path().to_owned();
        let id = second.proposal_id.clone();
        AFTER_TARGET.with(|slot| {
            *slot.borrow_mut() = Some(Box::new(move || {
                let conn = Connection::open(path).unwrap();
                let added = conn.execute(
                    "INSERT INTO events (id, project_id, title)
                     SELECT 'late',s.project_id,json_extract(r.payload_json,'$.title')
                       FROM narrative_proposals p JOIN narrative_proposal_sets s ON s.id=p.proposal_set_id
                       JOIN narrative_proposal_revisions r ON r.id=p.current_revision_id WHERE p.id=?1",
                    [id],
                ).unwrap();
                assert_eq!(added, 1);
            }));
        });
        let after = chronicle_bulk_approve(&fixture.db, payload, &mut || false)?;
        assert_eq!(after["skipped"][0], before["skipped"][0]);
        assert_eq!(after["skipped"][1], expected);
        assert_eq!(after["approved"], json!([]));
        assert_eq!(after["failed"], json!([]));
        Ok(())
    }

    // Break only current children: the Plan is bound to the intact first revisions.
    // Malformed payload JSON cannot pass the public bundle decoder, so call its
    // bulk judgement directly, with the same stored rows as the command.
    #[test]
    fn missing_material_is_refused_on_read_and_write() -> anyhow::Result<()> {
        let fixture = Fixture::multi_window();
        let payload = two_targets(&fixture);
        let [no_envelope, no_payload] = &payload.targets[..] else {
            panic!("two proposals");
        };
        let mut rows = [
            json!({"proposalId": no_envelope.proposal_id}),
            json!({"proposalId": no_payload.proposal_id}),
        ];
        fixture.db.with_conn(|conn| {
            conn.execute_batch(
                "DROP TRIGGER narrative_revision_envelope_immutable_update;
                 DROP TRIGGER narrative_proposal_revisions_v2_immutable_update_guard;",
            )?;
            conn.execute(
                "UPDATE narrative_proposal_revisions SET reconciliation_envelope_json = NULL WHERE id = ?1",
                [&no_envelope.revision_id],
            )?;
            conn.execute(
                "UPDATE narrative_proposal_revisions SET payload_json = 'not json' WHERE id = ?1",
                [&no_payload.revision_id],
            )?;
            let tx = conn.unchecked_transaction()?;
            let set = BulkApprovalContext::proposal_set_id(&tx, fixture.project(), &payload.run_id)?
                .expect("Chronicle Plan");
            let ctx = BulkApprovalContext::new(
                fixture.project(),
                &payload.run_id,
                &set,
                PlanSource::Verify,
            );
            assert!(ctx.plan(&tx).is_some());
            attach_bulk_approval(&tx, fixture.project(), &payload.run_id, &set, None, &mut rows);
            Ok(())
        })?;
        let result = chronicle_bulk_approve(&fixture.db, payload, &mut || false)?;
        assert_eq!(result["approved"], json!([]));
        assert_eq!(result["failed"], json!([]));
        for (i, row) in rows.iter().enumerate() {
            let verdict = &row["bulkApproval"];
            assert_eq!(verdict["eligible"], false);
            assert_eq!(result["skipped"][i]["proposalId"], row["proposalId"]);
            assert_eq!(result["skipped"][i]["reasons"], verdict["reasons"]);
        }
        assert_eq!(
            rows[0]["bulkApproval"]["reasons"],
            json!(["approved", "r0-material-unavailable"])
        );
        assert_eq!(
            rows[1]["bulkApproval"]["reasons"],
            json!([
                "approved",
                "edited",
                "probable-duplicate",
                "r3-significance"
            ])
        );
        Ok(())
    }

    fn ctx() -> BulkApprovalContext {
        BulkApprovalContext::new("project", "run", "set", PlanSource::Verify)
    }

    fn facts(payload: Option<Value>, envelope: Option<Value>) -> ProposalFacts {
        ProposalFacts {
            proposal_id: "proposal".to_owned(),
            proposal_set_id: "set".to_owned(),
            project_id: "project".to_owned(),
            run_id: "run".to_owned(),
            proposal_key: "key".to_owned(),
            kind: CHRONICLE_EVENT_PROPOSAL_KIND.to_owned(),
            status: "unreviewed".to_owned(),
            current_revision_id: Some("revision".to_owned()),
            origin_kind: Some("enveloped".to_owned()),
            envelope_digest: Some("digest".to_owned()),
            payload,
            envelope,
            revision_number: Some(1),
            application_count: 0,
        }
    }

    fn seed_candidates(conn: &Connection) -> anyhow::Result<()> {
        conn.execute_batch(
            r#"INSERT INTO projects (id,title) VALUES ('project','test');
               INSERT INTO events (id,project_id,title) VALUES
                   ('t','project','title'),('q','project','imported'),
                   ('s','project','renamed'),('d','project','different'),
                   ('a1','project','many'),('a2','project','many'),
                   ('a3','project','many'),('a4','project','many');
               INSERT INTO narrative_proposal_sets (id,project_id,run_id,set_kind,created_at,updated_at)
                   VALUES ('prior','project','other-run','chronicle.extract.review@1','1','1');
               INSERT INTO narrative_proposals
                   (id,proposal_set_id,proposal_key,kind,status,payload_json,current_revision_id,created_at,updated_at)
                   VALUES ('origin','prior','q','chronicle.create-event@1','approved','{}','q','1','1'),
                          ('same','prior','s','chronicle.create-event@1','rejected','{}','s','1','1'),
                          ('different','prior','d','chronicle.create-event@1','approved','{}','d','1','1');
               INSERT INTO narrative_proposal_revisions
                   (id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
                   VALUES ('q','origin',1,'{"title":"imported"}',
                           '{"effectiveMaterialBasis":{"evidenceSet":[{"sourceKey":"project:scene:x","quoteDigest":"digest"}]}}','1','test'),
                          ('s','same',1,'{"title":"same"}','{}','1','test'),
                          ('d','different',1,'{"title":"different"}','{}','1','test');
               INSERT INTO narrative_proposal_decisions
                   (id,proposal_id,revision_id,decision,decision_json,actor_kind,created_at,created_by)
                   VALUES ('s','same','s','rejected','{"probableDuplicateChoice":"skip-as-same","existingEventId":"s"}','human','1','test'),
                          ('d','different','d','approved','{"probableDuplicateChoice":"create-as-new","differentEventIds":["d"]}','human','1','test');
               INSERT INTO narrative_apply_commits
                   (id,project_id,run_id,proposal_set_id,request_id,plan_digest,status,created_at)
                   VALUES ('c','project','other-run','prior','c','digest','applied','1');
               INSERT INTO narrative_proposal_applications
                   (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,created_at)
                   VALUES ('a','c','origin','q','event','q','1');
               INSERT INTO narrative_application_contributions
                   (id,project_id,application_id,commit_id,proposal_id,revision_id,
                    target_object_identity,field_path,target_state,created_at)
                   VALUES ('a','project','a','c','origin','q','q','title','unchanged','1');"#,
        )?;
        Ok(())
    }

    fn hints(conn: &Connection, rows: &[&ProposalFacts]) -> anyhow::Result<Value> {
        let mut targets = EventHintTargets::default();
        for (i, row) in rows.iter().enumerate() {
            if let (0, Some(payload), Some(envelope)) =
                (row.application_count, &row.payload, &row.envelope)
            {
                targets.include(
                    i,
                    &row.proposal_id,
                    &row.run_id,
                    payload["title"].as_str(),
                    envelope,
                );
            }
        }
        Ok(json!(targets.event_hints(conn, "project", rows.len())?))
    }

    fn titled(title: &str) -> ProposalFacts {
        facts(Some(json!({"title": title})), Some(json!({})))
    }

    #[test]
    fn batch_matches_single_readings_and_ordered_hints() -> anyhow::Result<()> {
        use CandidateReading::*;
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            seed_candidates(conn)?;
            let quote = json!({"effectiveMaterialBasis": {"evidenceSet": [
                {"sourceKey": "project:scene:x", "quoteDigest": "digest"}
            ]}});
            let mut rows = [
                titled("TITLE"),
                titled("unmatched"),
                facts(Some(json!({"title":"other title"})), Some(quote.clone())),
                titled("same"),
                facts(Some(json!({"title":"  "})), Some(quote.clone())),
                titled("different"),
                titled("many"),
                titled("imported"),
                facts(None, Some(json!({}))),
                facts(Some(json!({"title":"title"})), None),
                // 同じ題（大文字小文字だけ違う）の登録対象 2 件と、同じ引用の組（題は違う）。
                titled("title"),
                titled("Title"),
                facts(Some(json!({"title":"quoted one"})), Some(quote.clone())),
                facts(Some(json!({"title":"quoted two"})), Some(quote)),
            ];
            rows[7].application_count = 1;
            for (i, row) in rows.iter_mut().enumerate() {
                row.proposal_id = format!("target-{i}");
            }
            let refs: Vec<_> = rows.iter().map(Some).collect();
            let readings = candidate_readings(conn, &ctx(), &refs);
            assert_eq!(
                readings,
                [
                    Candidate,
                    NoCandidate,
                    Candidate,
                    Candidate,
                    NoCandidate,
                    Candidate,
                    Candidate,
                    NotRead,
                    NotRead,
                    NotRead,
                    Candidate,
                    Candidate,
                    Candidate,
                    Candidate,
                ]
            );
            let batch = hints(conn, &rows.iter().collect::<Vec<_>>())?;
            assert_eq!(
                batch,
                json!([
                    [{"eventId":"t","reasons":["same-title"]}], [],
                    [{"eventId":"q","reasons":["same-quote"]}],
                    [{"eventId":"s","reasons":["previously-same"]}], [],
                    [{"eventId":"d","reasons":["same-title","previously-different"]}],
                    [{"eventId":"a1","reasons":["same-title"]},
                     {"eventId":"a2","reasons":["same-title"]},
                     {"eventId":"a3","reasons":["same-title"]}], [], [], [], [{"eventId":"t","reasons":["same-title"]}],
                     [{"eventId":"t","reasons":["same-title"]}],
                     [{"eventId":"q","reasons":["same-quote"]}],
                     [{"eventId":"q","reasons":["same-quote"]}]
                ])
            );
            for (i, row) in rows.iter().enumerate() {
                assert_eq!(
                    readings[i],
                    candidate_readings(conn, &ctx(), &[Some(row)])[0]
                );
                assert_eq!(batch[i], hints(conn, &[row])?[0]);
            }
            conn.execute_batch("DROP TABLE events")?;
            let failed = candidate_readings(conn, &ctx(), &refs);
            for (i, row) in rows.iter().enumerate() {
                assert_eq!(failed[i], candidate_readings(conn, &ctx(), &[Some(row)])[0]);
                match i {
                    4 => assert_eq!(failed[i], NoCandidate),
                    7..=9 => assert_eq!(failed[i], NotRead),
                    _ => assert_eq!(failed[i], Unreadable),
                }
            }
            Ok(())
        })
    }

    #[test]
    fn reads_once_for_any_nonempty_batch_and_never_for_no_targets() -> anyhow::Result<()> {
        HINT_READS.set(0);
        let db = crate::test_support::current_schema_memory()?;
        db.with_conn(|conn| {
            seed_candidates(conn)?;
            let mut applied = titled("imported");
            applied.application_count = 1;
            let empty = titled("\u{feff} ");
            let missing = facts(None, None);
            let skipped = [None, Some(&applied), Some(&empty), Some(&missing)];
            candidate_readings(conn, &ctx(), &skipped);
            assert_eq!(HINT_READS.get(), 0);
            for count in [2, 10, 300] {
                HINT_READS.set(0);
                let rows: Vec<_> = (0..count).map(|i| titled(&format!("event-{i}"))).collect();
                let refs: Vec<_> = rows.iter().map(Some).collect();
                assert_eq!(
                    candidate_readings(conn, &ctx(), &refs),
                    vec![CandidateReading::NoCandidate; count]
                );
                assert_eq!(HINT_READS.get(), 1);
            }

            HINT_READS.set(0);
            let mut proposals = [
                json!({"proposalId":"same"}),
                json!({"proposalId":"missing"}),
                json!({"proposalId":"different"}),
            ];
            attach_bulk_approval(conn, "project", "other-run", "prior", None, &mut proposals);
            assert_eq!(HINT_READS.get(), 1);
            assert_eq!(
                proposals[1]["bulkApproval"],
                json!({"eligible": false, "reasons": ["r0-material-unavailable"]})
            );
            Ok(())
        })
    }
}
