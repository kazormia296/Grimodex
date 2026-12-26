//! Native-only Graph Index binding for the reviewed NIR-1 Entity/Relation
//! surface.
//!
//! The binding is a sealed cache over the existing metadata, D1, V1 and
//! canonical Freshness authorities. It never persists adjacency or exposes a
//! product query. Adjacency remains the request-local `nir1_graph` primitive.

use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet, HashSet},
    io::{self, Write},
    sync::{
        atomic::{AtomicU64, Ordering as AtomicOrdering},
        Arc,
    },
    time::Duration,
};

use anyhow::{ensure, Result};
use chrono::{SecondsFormat, Utc};
use grimodex_core::narrative_dependency::{DependencyRole, DependencySelector};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::declaration_storage::{
    read_active_dependency_declaration_set_in_tx, write_dependency_declaration_set_in_tx,
    ActiveDependencyDeclarationSetRead, DependencyDeclaration, DependencyDeclarationSetRequest,
};
use super::dependency_edges::{
    consumer_dependency_set_digest, delete_edges_for_consumer_in_tx, find_edges_by_consumer,
    record_dependency_edge_in_tx, DependencyEdge,
};
use super::evaluator::{
    evaluate_edge, BuildAction, EdgeComparisonInput, EdgeObservation, EvidenceFreshness,
};
use super::nir1_capacity::{self, with_capacity_scope, CapacityBudget};
use super::nir1_chronicle_index::NirChronicleIndexRuntime;
use super::nir1_entity_relation::{
    read_nir1_entity_relation_revision_current_for_graph_index, Nir1EntityRelationRevision,
    RegistrationProjectReads,
};
#[cfg(feature = "nir1-c-query-test-seam")]
use super::project_scope_authority::registered_scope::RegisteredScope;
use super::publish_runtime::publish_complete_runless_graph_freshness_in_tx;
use super::semantic_epoch::get_current_epoch;
use super::source_revision::ForegroundValidationControl;
use grimodex_core::narrative_nir1::{
    self, ENTITY_RELATION_INDEX_KEY, ENTITY_RELATION_PRODUCER, ENTITY_RELATION_SOURCE_KIND,
};

pub(crate) const PRODUCER_ID: &str = ENTITY_RELATION_PRODUCER;
pub(crate) const PRODUCER_VERSION: &str = "nir1-reviewed-entity-relation/v1";
pub(crate) const INDEX_KEY: &str = ENTITY_RELATION_INDEX_KEY;
pub(crate) const SOURCE_KIND: &str = ENTITY_RELATION_SOURCE_KIND;
const CONSUMER_KIND: &str = "semantic-index";

// These limits remain the per-Revision validation envelope.  They are not
// whole-project roster/build limits. Whole-set limits live in nir1_capacity.
const REVISION_RECORD_ADMISSION: usize = narrative_nir1::MAX_GRAPH_RECORDS;
const REVISION_INPUT_BYTE_LIMIT: usize = narrative_nir1::MAX_GRAPH_INPUT_BYTES;
/// Test-only SQL cancellation cadence shared by the cancellation tests below.
#[cfg(test)]
const GRAPH_SQL_CHECK_INTERVAL: i32 = 1_000;
const GRAPH_SOURCE_PAGE_SIZE: i64 = 64;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GraphWorkStage {
    Page,
    Row,
    A2,
    Material,
    Source,
    CompleteRegistration,
    Coverage,
    Restore,
    ColdReopen,
    Sort,
    Digest,
    Serialization,
    ResultAssembly,
    D1,
    Edge,
    Publish,
}

/// A callback-safe owner observation used while SQLite is inside a long
/// statement. It must capture only process-local, lock-safe state and may not
/// re-enter the database or borrow the owner. The return value requests an
/// interrupt; the Rust boundary then preserves the owner's typed reason.
pub(crate) type GraphProgressCallback = Arc<dyn Fn() -> bool + Send + Sync>;

/// Request-local work control for the full-set producer.
///
/// This is intentionally a small internal seam rather than a generic
/// resource framework. The maintenance lane can provide a finite owner and
/// cancellation policy while the index keeps all checks in the caller-owned
/// transaction.
pub trait GraphWorkControl {
    fn check(&mut self, stage: GraphWorkStage) -> Result<()>;

    /// Optional complete callback-safe stop observation for nested SQLite
    /// work. Full registration owners must provide this when their dynamic
    /// lifecycle state can change while a statement is executing; otherwise
    /// the reader fails closed before opening the registration transaction.
    fn progress_callback(&self) -> Option<GraphProgressCallback> {
        None
    }

    /// Optional callback-safe cancellation source.  Long SQLite statements
    /// cannot borrow the owner back through `check`; a phase owner that has a
    /// shared stop latch exposes it here so nested readers preserve the same
    /// cancellation while the VM is executing.
    fn stop_signal(&self) -> Option<Arc<std::sync::atomic::AtomicBool>> {
        None
    }

    /// Optional callback-safe owner deadline for nested SQLite work.  The
    /// finalization grant, when present, masks this deadline exactly as it
    /// masks `check` in the owning maintenance control.
    fn progress_deadline(&self) -> Option<std::time::Instant> {
        None
    }

    /// A whole-project eligibility read must be backed by an owner that
    /// explicitly opts into the enclosing foreground or maintenance
    /// operation. Short bounded readers may use a no-op control, but a new
    /// control must never silently become a full-roster authority.
    fn allows_full_eligibility(&self) -> bool {
        false
    }

    /// A capacity deadline follows the existing exact finalization grant.
    fn finalization_signal(&self) -> Option<Arc<std::sync::atomic::AtomicBool>> {
        None
    }
}

pub(crate) struct NeverStopGraphWorkControl;

impl GraphWorkControl for NeverStopGraphWorkControl {
    fn check(&mut self, _stage: GraphWorkStage) -> Result<()> {
        Ok(())
    }

    fn allows_full_eligibility(&self) -> bool {
        false
    }
}

fn check_graph_work(
    control: &mut Option<&mut dyn GraphWorkControl>,
    stage: GraphWorkStage,
) -> Result<()> {
    if let Some(control) = control.as_deref_mut() {
        control.check(stage)?;
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    static GRAPH_TEST_CANCEL_AFTER_FIRST_ROSTER_ROW: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub(crate) fn cancel_next_native_prepare_after_first_roster_row_for_test() {
    GRAPH_TEST_CANCEL_AFTER_FIRST_ROSTER_ROW.with(|cancel| cancel.set(true));
}

#[cfg(test)]
fn take_native_prepare_test_cancellation() -> bool {
    GRAPH_TEST_CANCEL_AFTER_FIRST_ROSTER_ROW.with(std::cell::Cell::take)
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GraphObjectRosterEntry {
    pub material_kind: String,
    pub material_id: String,
    pub source_object_identity: String,
    pub revision_id: String,
    pub decision_id: String,
    pub source_token: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct GraphEligibilitySource {
    pub digest: String,
    pub roster: Vec<GraphObjectRosterEntry>,
}

/// Opaque persisted Graph binding state returned after a successful publish.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredBinding {
    pub(crate) generation: i64,
    pub(crate) source_digest: String,
    pub(crate) dependency_set_digest: String,
    pub(crate) dirty: bool,
    pub(crate) declaration_set_id: String,
    pub(crate) head_version: i64,
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum BindingRead {
    Missing,
    Registered(StoredBinding),
    Reserved,
}

/// Opaque sealed Graph build snapshot passed from preparation to publication.
pub struct GraphIndexBuildSnapshot {
    project: String,
    semantic_epoch: String,
    source: GraphEligibilitySource,
    prior: Option<StoredBinding>,
    edges: Vec<DependencyEdge>,
    runtime_owner: u64,
    runtime_epoch: u64,
    capacity: Arc<CapacityBudget>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg(any(test, feature = "nir1-material-diagnostics"))]
pub(crate) struct GraphSnapshotCapacity {
    pub(crate) qualified_revisions: usize,
    pub(crate) roster_records: usize,
    pub(crate) dependency_edges: usize,
    pub(crate) roster_serialized_bytes: usize,
    pub(crate) edge_serialized_bytes: usize,
}

struct GraphReadAdmission<'a> {
    runtime: &'a NirChronicleIndexRuntime,
    owner: u64,
    epoch: u64,
    cancellation_epoch: Arc<AtomicU64>,
}

impl GraphReadAdmission<'_> {
    fn ensure_current(&self, conn: &Connection) -> Result<()> {
        ensure!(
            self.cancellation_epoch.load(AtomicOrdering::Acquire) == self.epoch
                && self
                    .runtime
                    .native_build_is_current(conn, self.owner, self.epoch)?,
            "NIR1_GRAPH_ROSTER_CANCELLED"
        );
        Ok(())
    }
}

#[cfg(test)]
impl GraphIndexBuildSnapshot {
    pub(crate) fn edges_for_test(&self) -> Vec<DependencyEdge> {
        self.edges.clone()
    }

    pub(crate) fn replace_edges_for_test(&mut self, edges: Vec<DependencyEdge>) {
        self.edges = edges;
    }
}

#[cfg(any(test, feature = "nir1-material-diagnostics"))]
impl GraphIndexBuildSnapshot {
    pub(crate) fn capacity_shape_with_control(
        &self,
        control: &mut dyn GraphWorkControl,
    ) -> Result<GraphSnapshotCapacity> {
        let roster_bytes = serialized_json_array_len_with_control(&self.source.roster, control)?;
        // DependencyEdge is an internal DB projection and intentionally does
        // not implement Serialize.  Serialize the same request-local edge
        // container shape explicitly so both reported byte fields have the
        // same meaning; neither is presented as retained/live memory.
        let edge_bytes = {
            let mut edge_bytes = CountingJsonWriter::new(control);
            edge_bytes.write_bytes(b"[")?;
            for edge in &self.edges {
                edge_bytes.check(GraphWorkStage::Serialization)?;
                if edge_bytes.item_count > 0 {
                    edge_bytes.write_bytes(b",")?;
                }
                let payload = serde_json::json!({
                    "id": edge.id,
                    "projectId": edge.project_id,
                    "consumerKind": edge.consumer_kind,
                    "consumerKey": edge.consumer_key,
                    "sourceObjectIdentity": edge.source_object_identity,
                    "readSetJson": edge.read_set_json,
                    "generatedByTransactionId": edge.generated_by_transaction_id,
                    "createdAt": edge.created_at,
                    "owningRunId": edge.owning_run_id,
                });
                edge_bytes.write_json(&payload)?;
                edge_bytes.item_count += 1;
            }
            edge_bytes.write_bytes(b"]")?;
            edge_bytes.len
        };
        control.check(GraphWorkStage::Serialization)?;
        let mut qualified_revision_ids = BTreeSet::new();
        for entry in &self.source.roster {
            control.check(GraphWorkStage::ResultAssembly)?;
            qualified_revision_ids.insert(entry.revision_id.as_str());
        }
        let qualified_revisions = qualified_revision_ids.len();
        control.check(GraphWorkStage::ResultAssembly)?;
        Ok(GraphSnapshotCapacity {
            qualified_revisions,
            roster_records: self.source.roster.len(),
            dependency_edges: self.edges.len(),
            roster_serialized_bytes: roster_bytes,
            edge_serialized_bytes: edge_bytes,
        })
    }
}

#[cfg(any(test, feature = "nir1-material-diagnostics"))]
struct CountingJsonWriter<'a> {
    len: usize,
    item_count: usize,
    control: &'a mut dyn GraphWorkControl,
    error: Option<anyhow::Error>,
}

#[cfg(any(test, feature = "nir1-material-diagnostics"))]
impl<'a> CountingJsonWriter<'a> {
    fn new(control: &'a mut dyn GraphWorkControl) -> Self {
        Self {
            len: 0,
            item_count: 0,
            control,
            error: None,
        }
    }

    fn check(&mut self, stage: GraphWorkStage) -> Result<()> {
        self.control.check(stage)
    }

    fn write_bytes(&mut self, bytes: &[u8]) -> Result<()> {
        let result = self.write_all(bytes);
        self.finish_io(result)
    }

    fn write_json<T: Serialize>(&mut self, value: &T) -> Result<()> {
        let result = serde_json::to_writer(&mut *self, value);
        self.finish_serde(result)
    }

    fn finish_io<T>(&mut self, result: io::Result<T>) -> Result<T> {
        if let Some(error) = self.error.take() {
            return Err(error);
        }
        Ok(result?)
    }

    fn finish_serde<T>(&mut self, result: serde_json::Result<T>) -> Result<T> {
        if let Some(error) = self.error.take() {
            return Err(error);
        }
        Ok(result?)
    }
}

#[cfg(any(test, feature = "nir1-material-diagnostics"))]
impl Write for CountingJsonWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if let Err(error) = self.control.check(GraphWorkStage::Serialization) {
            let message = error.to_string();
            self.error = Some(error);
            return Err(io::Error::other(message));
        }
        self.len = self
            .len
            .checked_add(bytes.len())
            .ok_or_else(|| io::Error::other("JSON length overflow"))?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(any(test, feature = "nir1-material-diagnostics"))]
fn serialized_json_array_len_with_control<T: Serialize>(
    values: &[T],
    control: &mut dyn GraphWorkControl,
) -> Result<usize> {
    let mut writer = CountingJsonWriter::new(control);
    writer.write_bytes(b"[")?;
    for (index, value) in values.iter().enumerate() {
        writer.check(GraphWorkStage::Serialization)?;
        if index > 0 {
            writer.write_bytes(b",")?;
        }
        writer.write_json(value)?;
        writer.check(GraphWorkStage::Serialization)?;
    }
    writer.write_bytes(b"]")?;
    writer.check(GraphWorkStage::Serialization)?;
    Ok(writer.len)
}

pub(crate) fn source_key(project: &str) -> String {
    format!("project:nir1-entity-relation-eligibility:{project}")
}

#[derive(Serialize)]
struct GraphSourceDigestInput<'a> {
    contract: &'static str,
    #[serde(rename = "projectId")]
    project_id: &'a str,
    #[serde(rename = "qualifiedCurrentRevisionRoster")]
    roster: &'a [GraphObjectRosterEntry],
}

struct GraphDigestSink<'a> {
    hasher: Sha256,
    len: usize,
    control: &'a mut dyn GraphWorkControl,
    error: Option<anyhow::Error>,
}

impl Write for GraphDigestSink<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if let Err(error) = self.control.check(GraphWorkStage::Digest) {
            let message = error.to_string();
            self.error = Some(error);
            return Err(io::Error::other(message));
        }
        self.hasher.update(bytes);
        self.len = self
            .len
            .checked_add(bytes.len())
            .ok_or_else(|| io::Error::other("JSON length overflow"))?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn graph_source_digest_input(
    project: &str,
    roster: &[GraphObjectRosterEntry],
    control: &mut dyn GraphWorkControl,
) -> Result<String> {
    let input = GraphSourceDigestInput {
        contract: "nir1-entity-relation-eligibility/1",
        project_id: project,
        roster,
    };
    let mut sink = GraphDigestSink {
        hasher: Sha256::new(),
        len: 0,
        control,
        error: None,
    };
    let (write_result, sink_error, digest) = {
        let write_result = serde_json::to_writer(&mut sink, &input);
        let sink_error = sink.error.take();
        let digest = sink.hasher.finalize();
        (write_result, sink_error, digest)
    };
    if let Some(error) = sink_error {
        return Err(error);
    }
    write_result?;
    control.check(GraphWorkStage::Digest)?;
    Ok(format!("sha256:{}", hex::encode(digest)))
}

struct RevisionInputStats {
    material_records: usize,
}

/// The worker's registration refuses a project whose approved Revision has more
/// A2 admission bytes than the per-Revision preflight allows (CQ-LIM-2). It is
/// raised from the length query, before any JSON function runs or any of the
/// Revision is parsed, so the registration never loads that Revision into Q.
/// Registration cannot be proven complete without it: the stored source digest
/// covers the roster of every qualified Revision, and that roster comes from
/// the parsed bundle. The worker therefore ends before READY with a typed
/// refusal instead of reaching an allocation failure.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub struct RegistrationRevisionInputLimit {
    pub limit: usize,
}

impl std::fmt::Display for RegistrationRevisionInputLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "NIR1_GRAPH_REGISTRATION_REVISION_INPUT_LIMIT: A2 admission bytes exceed {}",
            self.limit
        )
    }
}

impl std::error::Error for RegistrationRevisionInputLimit {}

pub(crate) fn graph_source_from_roster(
    project: &str,
    roster: Vec<GraphObjectRosterEntry>,
) -> Result<GraphEligibilitySource> {
    let mut control = NeverStopGraphWorkControl;
    graph_source_from_roster_with_control(project, roster, &mut control)
}

pub(crate) fn graph_source_from_roster_with_control(
    project: &str,
    mut roster: Vec<GraphObjectRosterEntry>,
    control: &mut dyn GraphWorkControl,
) -> Result<GraphEligibilitySource> {
    ensure!(!project.trim().is_empty() && project.trim() == project);
    let mut material_tuples = HashSet::with_capacity(roster.len());
    for entry in &roster {
        control.check(GraphWorkStage::Row)?;
        ensure!(
            matches!(
                entry.material_kind.as_str(),
                "entity" | "relation" | "evidence"
            ),
            "NIR1_GRAPH_ROSTER_MATERIAL_KIND_INVALID"
        );
        for value in [
            &entry.material_id,
            &entry.source_object_identity,
            &entry.revision_id,
            &entry.decision_id,
            &entry.source_token,
        ] {
            ensure!(!value.trim().is_empty() && value.trim() == value);
        }
        ensure!(
            (entry.material_kind == "entity" && entry.source_object_identity.starts_with("codex:"))
                || (entry.material_kind == "relation"
                    && entry.source_object_identity.starts_with("codex-relation:"))
                || entry.material_kind == "evidence",
            "NIR1_GRAPH_ROSTER_SOURCE_IDENTITY_INVALID"
        );
        ensure!(
            material_tuples.insert((
                entry.material_kind.clone(),
                entry.material_id.clone(),
                entry.revision_id.clone(),
                entry.decision_id.clone(),
            )),
            "NIR1_GRAPH_ROSTER_DUPLICATE_MATERIAL"
        );
    }
    sort_roster_with_control(&mut roster, control)?;
    let digest = graph_source_digest_input(project, &roster, control)?;
    Ok(GraphEligibilitySource { digest, roster })
}

fn compare_roster_entries(
    left: &GraphObjectRosterEntry,
    right: &GraphObjectRosterEntry,
) -> Ordering {
    (
        &left.material_kind,
        &left.material_id,
        &left.source_object_identity,
        &left.revision_id,
        &left.decision_id,
        &left.source_token,
    )
        .cmp(&(
            &right.material_kind,
            &right.material_id,
            &right.source_object_identity,
            &right.revision_id,
            &right.decision_id,
            &right.source_token,
        ))
}

/// Sort in bounded chunks so cancellation is observed between comparator-heavy
/// sections.  The merge is deliberately local to the Graph roster and does
/// not introduce a reusable sorting framework or persistent staging table.
fn sort_roster_with_control(
    roster: &mut Vec<GraphObjectRosterEntry>,
    control: &mut dyn GraphWorkControl,
) -> Result<()> {
    const CHUNK: usize = 128;
    const MERGE_CHECK_INTERVAL: usize = 64;

    if roster.len() < 2 {
        control.check(GraphWorkStage::Sort)?;
        return Ok(());
    }
    for chunk in roster.chunks_mut(CHUNK) {
        control.check(GraphWorkStage::Sort)?;
        chunk.sort_by(compare_roster_entries);
        control.check(GraphWorkStage::Sort)?;
    }

    let mut width = CHUNK;
    while width < roster.len() {
        let mut merged = Vec::with_capacity(roster.len());
        let mut start = 0;
        while start < roster.len() {
            control.check(GraphWorkStage::Sort)?;
            let middle = (start + width).min(roster.len());
            let end = (middle + width).min(roster.len());
            let mut left = start;
            let mut right = middle;
            let mut since_check = 0;
            while left < middle || right < end {
                if since_check == MERGE_CHECK_INTERVAL {
                    control.check(GraphWorkStage::Sort)?;
                    since_check = 0;
                }
                match (left < middle, right < end) {
                    (true, true)
                        if compare_roster_entries(&roster[left], &roster[right])
                            != Ordering::Greater =>
                    {
                        merged.push(roster[left].clone());
                        left += 1;
                    }
                    (true, true) => {
                        merged.push(roster[right].clone());
                        right += 1;
                    }
                    (true, false) => {
                        merged.push(roster[left].clone());
                        left += 1;
                    }
                    (false, true) => {
                        merged.push(roster[right].clone());
                        right += 1;
                    }
                    (false, false) => break,
                }
                since_check += 1;
            }
            start = end;
        }
        *roster = merged;
        control.check(GraphWorkStage::Sort)?;
        width = width.saturating_mul(2);
    }
    Ok(())
}

/// Read exactly the qualified current typed revisions. The A2 reader performs
/// the immutable revision, Decision, source, epoch and canonical Freshness
/// checks; this layer only projects the already-qualified bundle to a sorted
/// object/token roster.
#[allow(dead_code)]
pub(crate) fn read_eligibility_source(
    conn: &mut Connection,
    project: &str,
) -> Result<GraphEligibilitySource> {
    // This compatibility entry point represents the foreground Graph owner.
    // It supplies an explicit validation owner instead of silently entering
    // the no-context whole-eligibility path.
    let mut control = ForegroundValidationControl;
    read_eligibility_source_with_control(conn, project, &mut control)
}

pub(crate) fn read_eligibility_source_with_control(
    conn: &mut Connection,
    project: &str,
    control: &mut dyn GraphWorkControl,
) -> Result<GraphEligibilitySource> {
    with_capacity_scope(conn, None, control, |conn, _, control| {
        read_eligibility_source_bounded(conn, project, None, Some(control))
    })
}

/// `registration_a2_limit` is `Some` only for the worker's registration. B's
/// build, publish, Verify and Rebuild pass `None` and behave as before.
#[cfg(test)]
pub(crate) fn read_eligibility_source_with_control_and_scratch(
    conn: &mut Connection,
    project: &str,
    control: &mut dyn GraphWorkControl,
    scratch_scope: &mut dyn FnMut(&mut dyn FnMut()) -> bool,
    registration_a2_limit: Option<usize>,
) -> Result<GraphEligibilitySource> {
    read_registration_source(
        conn,
        project,
        control,
        scratch_scope,
        registration_a2_limit,
        #[cfg(feature = "nir1-c-query-test-seam")]
        None,
    )
}

fn read_registration_source(
    conn: &mut Connection,
    project: &str,
    control: &mut dyn GraphWorkControl,
    scratch_scope: &mut dyn FnMut(&mut dyn FnMut()) -> bool,
    registration_a2_limit: Option<usize>,
    #[cfg(feature = "nir1-c-query-test-seam")] scope_copy: Option<&mut Option<RegisteredScope>>,
) -> Result<GraphEligibilitySource> {
    with_capacity_scope(conn, None, control, |conn, _, control| {
        read_eligibility_source_counted(
            conn,
            project,
            None,
            Some(control),
            Some(scratch_scope),
            &mut SourceCapacity {
                registration_a2_limit,
                ..SourceCapacity::default()
            },
            #[cfg(feature = "nir1-c-query-test-seam")]
            scope_copy,
        )
    })
}

fn read_eligibility_source_for_native_build(
    conn: &Connection,
    project: &str,
    runtime: &NirChronicleIndexRuntime,
    owner: u64,
    epoch: u64,
    control: &mut dyn GraphWorkControl,
) -> Result<GraphEligibilitySource> {
    let admission = GraphReadAdmission {
        runtime,
        owner,
        epoch,
        cancellation_epoch: runtime.native_build_cancellation_epoch(),
    };
    admission.ensure_current(conn)?;
    // The outer NarrativeMaintenanceConnection scope owns the SQLite
    // progress hook and busy-timeout. Installing a second hook here would
    // replace that owner and clearing it on return would leave the outer
    // scope unable to interrupt the next statement. Runtime epochs are still
    // checked at every page/row/material boundary below; the outer hook
    // handles prompt stop-flag interruption while SQL is executing.
    read_eligibility_source_bounded(conn, project, Some(&admission), Some(control))
}

/// Test-only helper exercising SQL cancellation cadences.
#[cfg(test)]
fn with_graph_sql_cancellation<T, F>(
    conn: &mut Connection,
    cancellation_epoch: Option<(&Arc<AtomicU64>, u64)>,
    operation: F,
) -> Result<T>
where
    F: FnOnce(&mut Connection) -> Result<T>,
{
    let Some((cancellation_epoch, expected_epoch)) = cancellation_epoch else {
        return operation(conn);
    };
    let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancelled_for_hook = Arc::clone(&cancelled);
    let cancellation_epoch = Arc::clone(cancellation_epoch);
    crate::set_sqlite_progress_handler(
        conn,
        GRAPH_SQL_CHECK_INTERVAL,
        Some(move || {
            if cancellation_epoch.load(AtomicOrdering::Acquire) != expected_epoch {
                cancelled_for_hook.store(true, AtomicOrdering::Release);
                return true;
            }
            false
        }),
    )?;
    let result = operation(conn);
    let reset = crate::set_sqlite_progress_handler(conn, 0, None::<fn() -> bool>);
    if let Err(error) = reset {
        return Err(anyhow::anyhow!(
            "NIR1_GRAPH_SQL_PROGRESS_HANDLER_RESET_FAILED: {error}"
        ));
    }
    if cancelled.load(AtomicOrdering::Acquire) {
        anyhow::bail!("NIR1_GRAPH_ROSTER_CANCELLED");
    }
    result
}

fn with_graph_no_wait<T, F>(conn: &mut Connection, operation: F) -> Result<T>
where
    F: FnOnce(&mut Connection) -> Result<T>,
{
    let original_timeout_ms: i64 =
        conn.pragma_query_value(None, "busy_timeout", |row| row.get(0))?;
    ensure!(
        original_timeout_ms >= 0,
        "SQLite returned a negative busy_timeout"
    );
    conn.busy_timeout(Duration::ZERO)?;
    let operation_result = operation(conn);
    let restore_result = conn.busy_timeout(Duration::from_millis(original_timeout_ms as u64));
    match (operation_result, restore_result) {
        (Err(error), _) => Err(error),
        (Ok(_), Err(error)) => Err(error.into()),
        (Ok(value), Ok(())) => Ok(value),
    }
}

fn read_eligibility_source_bounded(
    conn: &Connection,
    project: &str,
    admission: Option<&GraphReadAdmission<'_>>,
    control: Option<&mut dyn GraphWorkControl>,
) -> Result<GraphEligibilitySource> {
    read_eligibility_source_counted(
        conn,
        project,
        admission,
        control,
        None,
        &mut SourceCapacity::default(),
        #[cfg(feature = "nir1-c-query-test-seam")]
        None,
    )
}

type ScratchScopeCallback<'a> = &'a mut dyn FnMut(&mut dyn FnMut()) -> bool;

/// Run `work` in the worker's scratch scope S when there is one, and directly
/// otherwise (the ordinary allocator). Rust allocations made by `work` land in S
/// and must be freed before the worker seals S; SQLite's own allocations stay in
/// Q either way. S memory cannot be reallocated from outside a scope, so a
/// container whose buffer is in S may only grow inside one.
///
/// The owner checks of the `control` argument run outside the scope, in Q. The
/// SQLite progress handler and `check_active_work` (which the A2 reader calls
/// while it parses) still invoke the installed owner's callbacks inside it; on
/// the success path they leave nothing allocated.
fn in_scratch<T>(
    scratch_scope: &mut Option<ScratchScopeCallback<'_>>,
    work: impl FnOnce() -> T,
) -> Result<T> {
    let Some(scratch_scope) = scratch_scope.as_deref_mut() else {
        return Ok(work());
    };
    let mut work = Some(work);
    let mut result = None;
    let mut run = || {
        if let Some(work) = work.take() {
            result = Some(work());
        }
    };
    ensure!(scratch_scope(&mut run), "NIR1_GRAPH_SCRATCH_SCOPE_REFUSED");
    result.ok_or_else(|| anyhow::anyhow!("NIR1_GRAPH_SCRATCH_SCOPE_SKIPPED"))
}

/// The predicate of a Graph roster candidate over the aliases `proposal_set`
/// and `extraction_run`: the reserved typed ProposalSet kind and the typed
/// review surface. The roster's candidate page and the Freshness hook's
/// classification (X1-5, `invalidate::classify_current_revision_in_tx`) both
/// use this one fragment, so a change that widens the roster widens the
/// Graph side of the classification too. The constants are literals with no
/// quote, so the fragment carries no outside input.
pub(crate) fn roster_candidate_predicate_sql() -> String {
    format!(
        "(proposal_set.set_kind = '{}' AND extraction_run.surface_path_id = '{}')",
        super::nir1_entity_relation::NIR1_ENTITY_RELATION_SET_KIND,
        super::nir1_entity_relation::NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
    )
}

/// One keyset page of Graph roster candidates (`?1` project, `?2` cursor,
/// `?3` page size), before A2 qualification.
pub(crate) fn roster_candidate_page_sql() -> String {
    format!(
        "SELECT
                length(CAST(proposal.id AS BLOB)),
                length(CAST(proposal.current_revision_id AS BLOB)),
                proposal.id,
                proposal.current_revision_id
           FROM narrative_proposal_sets proposal_set
           JOIN narrative_extraction_runs extraction_run
             ON extraction_run.id = proposal_set.run_id
            AND extraction_run.project_id = proposal_set.project_id
           JOIN narrative_proposals proposal
             ON proposal.proposal_set_id = proposal_set.id
          WHERE proposal_set.project_id = ?1
            AND {}
            AND proposal.current_revision_id IS NOT NULL
            AND proposal.id > ?2
          ORDER BY proposal.id ASC
          LIMIT ?3",
        roster_candidate_predicate_sql()
    )
}

/// One prepared statement that the per-Revision loop reuses (DR-GRW-3).
///
/// It is prepared on the first use, at the call site that always prepared it,
/// so a failing prepare (a missing table, a refused authorizer) reports at the
/// same point as before. Each later use binds the same program again. The row
/// reader that `query_row` creates resets the statement when it drops, on
/// success, on an error and on an unwind, so no use leaves a running VM, an
/// ephemeral table or a bound cursor behind, and the bindings are cleared after
/// every use, so the values of the last Revision are not kept either.
///
/// `prepare_cached` is deliberately not used: its cache is one per connection,
/// and its keys and list nodes are Rust allocations that would land in the
/// worker's scratch area S and outlive the scope.
struct ReusedStatement<'conn> {
    statement: Option<rusqlite::Statement<'conn>>,
    /// How often this slot prepared its statement.
    #[cfg(test)]
    prepares: usize,
    /// How often the slot was used, including a use whose prepare failed.
    #[cfg(test)]
    attempts: usize,
    /// The SQL of the first use: every later use of the slot must be the same.
    #[cfg(test)]
    first_sql: Option<String>,
}

impl<'conn> ReusedStatement<'conn> {
    const fn new() -> Self {
        Self {
            statement: None,
            #[cfg(test)]
            prepares: 0,
            #[cfg(test)]
            attempts: 0,
            #[cfg(test)]
            first_sql: None,
        }
    }

    /// `Connection::query_row` over a statement kept in this slot. Every
    /// parameter of the five statements is positional (`?N`), so rebinding is a
    /// plain bind and rusqlite's parameter-name cache stays empty.
    fn query_row<T, P, F>(
        &mut self,
        conn: &'conn Connection,
        sql: &str,
        params: P,
        map: F,
    ) -> rusqlite::Result<T>
    where
        P: rusqlite::Params,
        F: FnOnce(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
    {
        #[cfg(test)]
        {
            self.attempts += 1;
            let first = self.first_sql.get_or_insert_with(|| sql.to_owned());
            assert_eq!(first, sql, "a slot was used with a different SQL");
        }
        if self.statement.is_none() {
            self.statement = Some(conn.prepare(sql)?);
            #[cfg(test)]
            {
                self.prepares += 1;
            }
        }
        let statement = self
            .statement
            .as_mut()
            .expect("the statement was prepared above");
        let result = statement.query_row(params, map);
        // The row reader has reset the statement. rusqlite binds a `&str` as a
        // copy that SQLite keeps until the next bind, and a Revision id can be
        // up to the input limit long, so release the copies too: between uses a
        // slot holds its compiled program and nothing the last Revision named.
        // Bind NULL to every parameter instead of `sqlite3_clear_bindings`: since
        // SQLite 3.54 the planner registers a parameter of an extra `x = ?` term
        // for reprepare-on-bind (only a change to or from the integers 0 and 1
        // expires the statement), and `sqlite3_clear_bindings` expires every such
        // statement, which would reprepare it at each use and undo the reuse
        // (DR-DBC-4). A bind of NULL frees the copy and keeps the program. A bind
        // that fails only leaves the previous copy until the next use.
        // This is weaker than it reads: 3.54 also expires the statement when the
        // value being overwritten is the integer 0 or 1 (the bind sees a change
        // from 0/1 to NULL). Every slot here binds a Revision id (text) only, so
        // no parameter ever holds 0 or 1; a slot that bound such an integer would
        // reprepare at this call instead of at the next use (DR-DBC-4, P3-8).
        for index in 1..=statement.parameter_count() {
            let _ = statement.raw_bind_parameter(index, rusqlite::types::Null);
        }
        #[cfg(test)]
        if fresh_statements() {
            // The oracle form: one statement per use, finalized right after it.
            self.statement = None;
        }
        result
    }

    #[cfg(test)]
    fn observe(&self) -> (usize, usize, i32, i32, i32) {
        use rusqlite::StatementStatus::{MemUsed, RePrepare, Run};
        let status = |what| self.statement.as_ref().map_or(0, |s| s.get_status(what));
        (
            self.prepares,
            self.attempts,
            status(MemUsed),
            status(RePrepare),
            status(Run),
        )
    }
}

/// The five statements `read_eligibility_source_counted` runs once per
/// Revision: the input lengths and the JSON counts of
/// [`read_revision_input_stats`], the Entity and Relation statements of
/// [`preflight_revision_source_basis`], and the live lengths of
/// [`preflight_live_source_lengths`]. The holder is a local of that function and
/// drops (finalizes) its statements on return and on unwind.
struct RevisionStatements<'conn> {
    input_lengths: ReusedStatement<'conn>,
    input_counts: ReusedStatement<'conn>,
    basis_entity: ReusedStatement<'conn>,
    basis_relation: ReusedStatement<'conn>,
    live_lengths: ReusedStatement<'conn>,
}

impl<'conn> RevisionStatements<'conn> {
    fn new(_conn: &'conn Connection) -> Self {
        Self {
            input_lengths: ReusedStatement::new(),
            input_counts: ReusedStatement::new(),
            basis_entity: ReusedStatement::new(),
            basis_relation: ReusedStatement::new(),
            live_lengths: ReusedStatement::new(),
        }
    }

    /// `MemUsed` of the statements held now.
    #[cfg(test)]
    fn mem_used_sum(&self) -> i32 {
        [
            &self.input_lengths,
            &self.input_counts,
            &self.basis_entity,
            &self.basis_relation,
            &self.live_lengths,
        ]
        .into_iter()
        .map(|slot| slot.observe().2)
        .sum()
    }
}

/// What the five statements of one `read_eligibility_source_counted` showed
/// when its holder dropped (on return, error or unwind), in the order input
/// lengths, input counts, basis Entity, basis Relation, live lengths.
#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct RevisionStatementsObservation {
    /// How often each slot prepared its statement.
    pub(crate) prepares: [usize; 5],
    /// How often each slot was used (a use whose prepare failed counts).
    pub(crate) attempts: [usize; 5],
    /// `StatementStatus::MemUsed` of each statement still held.
    pub(crate) mem_used: [i32; 5],
    /// `StatementStatus::RePrepare`: SQLite's own re-prepares of a held statement.
    pub(crate) reprepares: [i32; 5],
    /// `StatementStatus::Run`: how often a held statement ran.
    pub(crate) runs: [i32; 5],
}

#[cfg(test)]
impl Drop for RevisionStatements<'_> {
    fn drop(&mut self) {
        let slots = [
            &self.input_lengths,
            &self.input_counts,
            &self.basis_entity,
            &self.basis_relation,
            &self.live_lengths,
        ];
        let mut seen = RevisionStatementsObservation::default();
        for (index, slot) in slots.into_iter().enumerate() {
            let (prepares, attempts, mem_used, reprepares, runs) = slot.observe();
            seen.prepares[index] = prepares;
            seen.attempts[index] = attempts;
            seen.mem_used[index] = mem_used;
            seen.reprepares[index] = reprepares;
            seen.runs[index] = runs;
        }
        LAST_STATEMENTS.with(|cell| cell.set(Some(seen)));
    }
}

#[cfg(test)]
thread_local! {
    static FRESH_STATEMENTS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static UNSHARED_PROJECT_READS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static LAST_STATEMENTS: std::cell::Cell<Option<RevisionStatementsObservation>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn fresh_statements() -> bool {
    FRESH_STATEMENTS.with(std::cell::Cell::get)
}

/// Test-only oracle: run `operation` with one statement per use, prepared at the
/// same call site and finalized right after it, which is the form before
/// DR-GRW-3.
#[cfg(test)]
pub(crate) fn with_fresh_statements<T>(operation: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            FRESH_STATEMENTS.with(|cell| cell.set(self.0));
        }
    }
    let _restore = Restore(FRESH_STATEMENTS.with(|cell| cell.replace(true)));
    operation()
}

#[cfg(test)]
fn unshared_project_reads() -> bool {
    UNSHARED_PROJECT_READS.with(std::cell::Cell::get)
}

/// Test-only oracle (DR-GRW-4): run `operation` with the registration reading the
/// project-level reads of each Revision itself, at each use, which is the form
/// before the change. The typed reader's unshared branch is the code every other
/// caller still runs, so this is the form before the change by identity.
#[cfg(test)]
pub(crate) fn with_unshared_project_reads<T>(operation: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            UNSHARED_PROJECT_READS.with(|cell| cell.set(self.0));
        }
    }
    let _restore = Restore(UNSHARED_PROJECT_READS.with(|cell| cell.replace(true)));
    operation()
}

/// Test-only: take what the last holder of this thread showed when it dropped.
#[cfg(test)]
pub(crate) fn take_revision_statements_observation() -> Option<RevisionStatementsObservation> {
    LAST_STATEMENTS.with(std::cell::Cell::take)
}

/// Test-only measurement (DR-GRW-3): run the first three steps of the Revision
/// loop `repeat` times over one Revision with one holder, and return, for each
/// run and step (input stats, source basis, live lengths), the high water of the
/// SQLite heap in bytes (`SQLITE_STATUS_MEMORY_USED`, reset before the step), and
/// the heap in use when the step ended. Wrap it in `with_fresh_statements` for
/// the form before the change.
#[cfg(test)]
pub(crate) fn measure_statement_peaks(
    conn: &Connection,
    project: &str,
    revision_id: &str,
    repeat: usize,
) -> Result<Vec<[(i64, i64); 3]>> {
    fn heap(reset: bool) -> (i64, i64) {
        let (mut current, mut high) = (0i64, 0i64);
        // SAFETY: plain out-parameters of a SQLite status read.
        unsafe {
            rusqlite::ffi::sqlite3_status64(
                rusqlite::ffi::SQLITE_STATUS_MEMORY_USED,
                &mut current,
                &mut high,
                i32::from(reset),
            );
        }
        (current, high)
    }
    let mut statements = RevisionStatements::new(conn);
    let mut capacity = SourceCapacity {
        registration_a2_limit: Some(REVISION_INPUT_BYTE_LIMIT),
        ..SourceCapacity::default()
    };
    let mut peaks = Vec::new();
    for _ in 0..repeat {
        let mut row = [(0, 0); 3];
        heap(true);
        let stats = read_revision_input_stats(
            conn,
            project,
            revision_id,
            None,
            &mut capacity,
            &mut statements,
        )?;
        ensure!(stats.is_some(), "the Revision must pass the input stats");
        row[0] = (heap(false).1, heap(false).0);
        heap(true);
        ensure!(preflight_revision_source_basis(
            conn,
            project,
            revision_id,
            None,
            &mut statements
        )?);
        row[1] = (heap(false).1, heap(false).0);
        heap(true);
        ensure!(
            preflight_live_source_lengths(conn, project, revision_id, None, &mut statements)?
                .is_some()
        );
        row[2] = (heap(false).1, heap(false).0);
        peaks.push(row);
    }
    Ok(peaks)
}

/// Test-only: run the first three steps of the Revision loop over `revision_ids`
/// in order with one holder, as the loop does (a step runs only if the one before
/// it let the Revision through). Returns, per id, what the steps answered (a
/// string that names each answer, so a value carried over from an earlier
/// Revision shows) and the `MemUsed` of the held statements after it. Wrap it in
/// `with_fresh_statements` for the form before the change.
#[cfg(test)]
pub(crate) fn stage_trace(
    conn: &Connection,
    project: &str,
    revision_ids: &[String],
) -> Vec<(String, i32)> {
    let mut statements = RevisionStatements::new(conn);
    let mut capacity = SourceCapacity::default();
    let mut trace = Vec::new();
    for revision_id in revision_ids {
        let mut answer = String::new();
        match read_revision_input_stats(
            conn,
            project,
            revision_id,
            None,
            &mut capacity,
            &mut statements,
        ) {
            Err(error) => answer.push_str(&format!("stats=Err({error:#})")),
            Ok(None) => answer.push_str("stats=None"),
            Ok(Some(stats)) => {
                answer.push_str(&format!("stats=Some({})", stats.material_records));
                match preflight_revision_source_basis(
                    conn,
                    project,
                    revision_id,
                    None,
                    &mut statements,
                ) {
                    Err(error) => answer.push_str(&format!(" basis=Err({error:#})")),
                    Ok(false) => answer.push_str(" basis=false"),
                    Ok(true) => {
                        answer.push_str(" basis=true");
                        match preflight_live_source_lengths(
                            conn,
                            project,
                            revision_id,
                            None,
                            &mut statements,
                        ) {
                            Err(error) => answer.push_str(&format!(" live=Err({error:#})")),
                            Ok(live) => answer.push_str(&format!(" live={live:?}")),
                        }
                    }
                }
            }
        }
        trace.push((answer, statements.mem_used_sum()));
    }
    trace
}

fn read_eligibility_source_counted(
    conn: &Connection,
    project: &str,
    admission: Option<&GraphReadAdmission<'_>>,
    mut control: Option<&mut dyn GraphWorkControl>,
    mut scratch_scope: Option<ScratchScopeCallback<'_>>,
    capacity: &mut SourceCapacity,
    #[cfg(feature = "nir1-c-query-test-seam")] scope_copy: Option<&mut Option<RegisteredScope>>,
) -> Result<GraphEligibilitySource> {
    ensure!(
        !conn.is_autocommit(),
        "NIR1 Graph Source requires a read transaction"
    );
    ensure!(!project.trim().is_empty() && project.trim() == project);
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",
        params![project],
        |row| row.get(0),
    )?;
    ensure!(
        exists,
        "NEX_SOURCE_MISSING: eligibility project does not exist"
    );

    if let Some(admission) = admission {
        admission.ensure_current(conn)?;
    }
    let mut roster = Vec::new();
    let mut cursor = String::new();
    let mut seen_revision_ids = HashSet::new();
    let page_sql = roster_candidate_page_sql();
    // The five per-Revision statements are prepared on first use and reused
    // for every later Revision (DR-GRW-3). The holder is a local of this call:
    // it finalizes them on every exit, return or unwind, before the caller
    // reads the source index, runs the postflight or ends the transaction.
    let mut statements = RevisionStatements::new(conn);
    // The Graph registration (and only it: `registration_a2_limit` is `Some`
    // for no other reader) reads the project-level facts every Revision's A2
    // read needs once, at the first Revision that needs them, and keeps them
    // for the rest (DR-GRW-4). The memo is empty until then, is filled inside
    // the third scratch scope below and never grown, and drops after the loop
    // with the statements, before the source index is built and S is sealed.
    let registration_reads = {
        let enabled = capacity.registration_a2_limit.is_some();
        #[cfg(test)]
        let enabled = enabled && !unshared_project_reads();
        enabled.then(|| RegistrationProjectReads::new(project))
    };
    loop {
        check_graph_work(&mut control, GraphWorkStage::Page)?;
        if let Some(admission) = admission {
            admission.ensure_current(conn)?;
        }
        let mut statement = conn.prepare(&page_sql)?;
        let mut rows = statement.query(params![project, &cursor, GRAPH_SOURCE_PAGE_SIZE])?;
        // LIMIT bounds pushes. Tuple slots and row strings use S for workers and Q otherwise.
        let mut page = Vec::new();
        if let Some(scratch_scope) = scratch_scope.as_deref_mut() {
            let mut reserve_page = || page.reserve_exact(GRAPH_SOURCE_PAGE_SIZE as usize);
            ensure!(
                scratch_scope(&mut reserve_page),
                "NIR1_GRAPH_SCRATCH_SCOPE_REFUSED"
            );
        } else {
            page.reserve_exact(GRAPH_SOURCE_PAGE_SIZE as usize);
        }
        while let Some(row) = rows.next()? {
            // Check the caller-owned stop boundary and both scalar byte
            // lengths before asking rusqlite to allocate either key. The
            // proposal primary key is the existing indexed keyset cursor;
            // revision IDs are request-local values and may be repeated by
            // multiple proposals.
            check_graph_work(&mut control, GraphWorkStage::Row)?;
            if let Some(admission) = admission {
                admission.ensure_current(conn)?;
            }
            admit_capacity(
                &mut capacity.candidates,
                1,
                nir1_capacity::CANDIDATE_LIMIT,
                "candidate-rows",
            )?;
            let proposal_id_bytes = usize::try_from(row.get::<_, i64>(0)?)
                .map_err(|_| anyhow::anyhow!("NIR1_GRAPH_ROSTER_INPUT_LIMIT"))?;
            ensure!(
                proposal_id_bytes <= REVISION_INPUT_BYTE_LIMIT,
                "NIR1_GRAPH_ROSTER_INPUT_LIMIT"
            );
            let revision_id_bytes = usize::try_from(row.get::<_, i64>(1)?)
                .map_err(|_| anyhow::anyhow!("NIR1_GRAPH_ROSTER_INPUT_LIMIT"))?;
            ensure!(
                revision_id_bytes <= REVISION_INPUT_BYTE_LIMIT,
                "NIR1_GRAPH_ROSTER_INPUT_LIMIT"
            );
            capacity.input(proposal_id_bytes)?;
            capacity.input(revision_id_bytes)?;
            // Lengths are charged above; only String materialization enters S.
            let (proposal_id, revision_id) = if let Some(scratch_scope) =
                scratch_scope.as_deref_mut()
            {
                let mut decoded_row: Option<rusqlite::Result<(String, String)>> = None;
                let mut decode_row = || {
                    decoded_row = Some((|| -> rusqlite::Result<(String, String)> {
                        let proposal_id = row.get::<_, String>(2)?;
                        let revision_id = row.get::<_, String>(3)?;
                        Ok((proposal_id, revision_id))
                    })());
                };
                ensure!(
                    scratch_scope(&mut decode_row),
                    "NIR1_GRAPH_SCRATCH_SCOPE_REFUSED"
                );
                decoded_row.ok_or_else(|| anyhow::anyhow!("NIR1_GRAPH_SCRATCH_SCOPE_SKIPPED"))??
            } else {
                (row.get::<_, String>(2)?, row.get::<_, String>(3)?)
            };
            page.push((proposal_id, revision_id));
        }
        drop(rows);
        drop(statement);
        if page.is_empty() {
            break;
        }
        for (proposal_id, revision_id) in page {
            // Advance by every scanned proposal, including an ineligible one.
            // This keyset boundary is the existing primary key, so an
            // all-ineligible page cannot be mistaken for end-of-input. A
            // revision can be pointed to by multiple proposals; validate it
            // once per request-local source build.
            cursor = proposal_id;
            if !seen_revision_ids.insert(revision_id.clone()) {
                continue;
            }
            if let Some(admission) = admission {
                admission.ensure_current(conn)?;
            }
            // Each step below reads one Revision's documents. In the worker the
            // Rust side of that work is allocated in S. The A2 reader's payload
            // and envelope and the qualified Revision are freed when their scope
            // ends, so Q keeps what only SQLite may use.
            // The five statements of the first three steps are kept in
            // `statements`, a local of this call that allocates nothing in S (a
            // prepare makes no Rust allocation, and every parameter is
            // positional). Each is reset and its bindings are cleared after its
            // use, so between steps it holds only its compiled program.
            // The roster is the other thing that stays: its buffer and its row
            // strings are allocated in S by the first push and stay there until
            // the source is dropped (a roster of more than 128 rows moves to Q
            // when the sort merges it), which happens before the worker seals S.
            // The roster may only grow inside a scope. Owner checks of `control`
            // run between the steps, in Q.
            let Some(input_stats) = in_scratch(&mut scratch_scope, || {
                read_revision_input_stats(
                    conn,
                    project,
                    &revision_id,
                    admission,
                    capacity,
                    &mut statements,
                )
            })??
            else {
                continue;
            };
            check_graph_work(&mut control, GraphWorkStage::A2)?;
            let Some(live_bytes) = in_scratch(&mut scratch_scope, || -> Result<Option<usize>> {
                if !preflight_revision_source_basis(
                    conn,
                    project,
                    &revision_id,
                    admission,
                    &mut statements,
                )? {
                    return Ok(None);
                }
                preflight_live_source_lengths(
                    conn,
                    project,
                    &revision_id,
                    admission,
                    &mut statements,
                )
            })??
            else {
                continue;
            };
            capacity.input(live_bytes)?;
            #[cfg(test)]
            if let Some(admission) = admission {
                if take_native_prepare_test_cancellation() {
                    admission.runtime.pause()?;
                }
            }
            check_graph_work(&mut control, GraphWorkStage::A2)?;
            let Some(appended) = in_scratch(&mut scratch_scope, || -> Result<Option<usize>> {
                let Some((revision, decision_id)) =
                    read_nir1_entity_relation_revision_current_for_graph_index(
                        conn,
                        project,
                        &revision_id,
                        registration_reads.as_ref(),
                    )?
                else {
                    return Ok(None);
                };
                if let Some(admission) = admission {
                    admission.ensure_current(conn)?;
                }
                let material_records = revision
                    .bundle
                    .entities
                    .len()
                    .checked_add(revision.bundle.relations.len())
                    .and_then(|count| count.checked_add(revision.material_basis.evidence_set.len()))
                    .ok_or_else(|| anyhow::anyhow!("NIR1_GRAPH_REVISION_RECORD_LIMIT"))?;
                ensure!(
                    material_records == input_stats.material_records,
                    "NIR1_GRAPH_ROSTER_RECORD_MISMATCH"
                );
                admit_capacity(
                    &mut capacity.qualified_revisions,
                    1,
                    nir1_capacity::REVISION_LIMIT,
                    "qualified-revisions",
                )?;
                admit_capacity(
                    &mut capacity.materials,
                    material_records,
                    nir1_capacity::MATERIAL_LIMIT,
                    "qualified-materials",
                )?;
                admit_roster_bytes(capacity, &revision, &decision_id)?;
                append_revision_roster(&mut roster, &revision, &decision_id);
                Ok(Some(material_records))
            })??
            else {
                continue;
            };
            // One owner check per appended record, as the append used to make
            // between records; they cannot run inside the scope.
            for _ in 0..appended {
                check_graph_work(&mut control, GraphWorkStage::Material)?;
            }
            if let Some(admission) = admission {
                admission.ensure_current(conn)?;
            }
        }
    }
    // Nothing below reads a Revision, so the statements and the shared reads end
    // here (the statements hold only their compiled programs once reset).
    drop(statements);
    #[cfg(feature = "nir1-c-query-test-seam")]
    if let Some(slot) = scope_copy {
        // Outside S, before its memo drops. Never trigger a new read here.
        if let Some(read) = registration_reads
            .as_ref()
            .and_then(RegistrationProjectReads::loaded_scope)
        {
            *slot = RegisteredScope::capture(read)?;
        }
    }
    drop(registration_reads);
    if let Some(admission) = admission {
        admission.ensure_current(conn)?;
    }
    let source = if let Some(control) = control {
        graph_source_from_roster_with_control(project, roster, control)?
    } else {
        graph_source_from_roster(project, roster)?
    };
    if let Some(admission) = admission {
        admission.ensure_current(conn)?;
    }
    Ok(source)
}

fn read_revision_input_stats<'conn>(
    conn: &'conn Connection,
    project: &str,
    revision_id: &str,
    admission: Option<&GraphReadAdmission<'_>>,
    capacity: &mut SourceCapacity,
    statements: &mut RevisionStatements<'conn>,
) -> Result<Option<RevisionInputStats>> {
    // Lengths are deliberately selected without invoking any JSON function.
    // The size guard below therefore runs before SQLite starts parsing the
    // payload or walking its material arrays.
    let lengths: Option<(i64, i64, i64)> = statements
        .input_lengths
        .query_row(
            conn,
            "SELECT COALESCE(octet_length(revision.payload_json), 0),
                    COALESCE(octet_length(revision.reconciliation_envelope_json), 0),
                    COALESCE(octet_length(proposal_set.id), 0) +
                    COALESCE(octet_length(proposal_set.run_id), 0) +
                    COALESCE(octet_length(proposal.id), 0) +
                    COALESCE(octet_length(proposal.current_revision_id), 0) +
                    COALESCE(octet_length(proposal.status), 0) +
                    COALESCE(octet_length(revision.origin_kind), 0) +
                    COALESCE(octet_length(revision.reconciliation_envelope_digest), 0) +
                    COALESCE(octet_length(revision.created_at), 0) +
                    COALESCE((SELECT SUM(COALESCE(octet_length(d.id), 0) + COALESCE(octet_length(d.revision_id), 0) + COALESCE(octet_length(d.decision), 0) + COALESCE(octet_length(d.decision_json), 0) + COALESCE(octet_length(d.created_at), 0) + COALESCE(octet_length(d.created_by), 0) + COALESCE(octet_length(d.actor_kind), 0) + COALESCE(octet_length(d.actor_id), 0) + COALESCE(octet_length(d.authority_scope), 0) + COALESCE(octet_length(d.override_field_paths_json), 0))
                        FROM narrative_proposal_decisions d WHERE d.proposal_id=proposal.id AND d.revision_id=revision.id), 0)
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
                project,
                super::nir1_entity_relation::NIR1_ENTITY_RELATION_SET_KIND,
                super::nir1_entity_relation::NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
            ],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((payload_bytes, envelope_bytes, metadata_bytes)) = lengths else {
        return Ok(None);
    };
    let payload_bytes = usize::try_from(payload_bytes)
        .map_err(|_| anyhow::anyhow!("NIR1_GRAPH_ROSTER_INPUT_LIMIT"))?;
    let envelope_bytes = usize::try_from(envelope_bytes)
        .map_err(|_| anyhow::anyhow!("NIR1_GRAPH_ROSTER_INPUT_LIMIT"))?;
    let metadata_bytes = usize::try_from(metadata_bytes)?;
    capacity.input(payload_bytes)?;
    capacity.input(envelope_bytes)?;
    capacity.input(metadata_bytes)?;
    // B admits each stored Revision component up to 6 MiB
    // (MAX_GRAPH_INPUT_BYTES); the whole-set scan is separately charged above
    // against the 16 MiB INPUT_BYTES budget. The 2 MiB figure is only the
    // C-query per-Revision preflight (nir1_graph/input.rs), not this build.
    // The persisted envelope carries basis and provenance JSON in addition to
    // the bundle, so guard each stored component independently before the A2
    // reader allocates both strings.
    //
    // What an oversized component means depends on whether the roster has to
    // account for the Revision. An approved Revision is expected in a complete
    // roster, and B cannot read it within the limit, so no complete roster can
    // be built. That is an operational resource failure, not an ordinary
    // ineligible Revision: refuse the whole build with a typed capacity
    // failure, which keeps the sealed generation and can never publish a
    // partial roster as complete. A Revision that is not approved (a draft, a
    // rejection, a hold) is never qualified whatever its size, so it is not
    // part of any roster: skip it before any of its bytes is parsed or
    // allocated and let the build continue. The bytes of every scanned
    // candidate, approved or not, were already charged to the whole-set Source
    // input above, as the B-close contract counts them.
    if !persisted_revision_components_within_limit(payload_bytes, envelope_bytes) {
        if revision_is_approved(conn, revision_id)? {
            return Err(capacity_exceeded(
                "persisted-revision-component-bytes",
                REVISION_INPUT_BYTE_LIMIT,
            ));
        }
        return Ok(None);
    }
    if let Some(limit) = capacity.registration_a2_limit {
        // The worker's registration counts the A2 admission bytes (the scalar
        // lengths of the C-query preflight's first query, no JSON) before any JSON
        // function runs or any of the Revision is parsed, after B's component
        // guard above has handled a component over 6 MiB as it always has.
        // Checked arithmetic: an overflow is over the limit. An approved Revision
        // over the limit cannot be loaded into Q, and the registration cannot be
        // proven without it, so it refuses (CQ-LIM-2). A Revision that is not
        // approved is never part of a roster: skip it, as the guard above does.
        let a2_bytes = payload_bytes
            .checked_add(envelope_bytes)
            .and_then(|bytes| bytes.checked_add(metadata_bytes));
        if a2_bytes.is_none_or(|bytes| bytes > limit) {
            if revision_is_approved(conn, revision_id)? {
                return Err(anyhow::Error::new(RegistrationRevisionInputLimit { limit }));
            }
            return Ok(None);
        }
    }
    if let Some(admission) = admission {
        admission.ensure_current(conn)?;
    }
    // The scope row of a version-2 Revision is one Scene Scope projection per
    // distinct anchor Scene, so the scope term of the record admission is the
    // anchor count (a version-1 Revision carried one project-token row).
    let (entity_count, relation_count, evidence_count, anchor_count): (i64, i64, i64, i64) = statements.input_counts.query_row(
        conn,
        "SELECT CASE WHEN json_valid(revision.payload_json)
                         THEN COALESCE(
                              CASE WHEN json_type(
                                             revision.payload_json,
                                             '$.bundle.entities'
                                        ) = 'array'
                                   THEN json_array_length(
                                            revision.payload_json,
                                            '$.bundle.entities'
                                        )
                                   ELSE json_array_length(
                                            json_extract(
                                                revision.payload_json,
                                                '$.bundle.entities'
                                            )
                                        )
                              END,
                              0
                         )
                         ELSE 0 END,
                    CASE WHEN json_valid(revision.payload_json)
                         THEN COALESCE(json_array_length(
                                  json_extract(revision.payload_json, '$.bundle.relations')
                              ), 0)
                         ELSE 0 END,
                    CASE WHEN json_valid(revision.payload_json)
                         THEN COALESCE((
                              SELECT SUM(
                                  CASE WHEN json_valid(entity.value)
                                       THEN COALESCE(json_array_length(
                                            json_extract(entity.value, '$.evidence')
                                        ), 0)
                                       ELSE 0 END
                              )
                                FROM json_each(
                                    CASE WHEN json_valid(revision.payload_json)
                                              AND json_type(
                                               revision.payload_json,
                                               '$.bundle.entities'
                                         ) = 'array'
                                         THEN jsonb_extract(
                                               revision.payload_json,
                                               '$.bundle.entities'
                                         )
                                         ELSE '[]' END
                                ) AS entity
                         ), 0)
                         ELSE 0 END,
                    CASE WHEN json_valid(revision.payload_json)
                         THEN COALESCE((
                              SELECT COUNT(DISTINCT CASE
                                  WHEN json_valid(entity.value)
                                   AND json_extract(entity.value, '$.scope.reading.kind') = 'exact'
                                  THEN CASE
                                      WHEN substr(json_extract(entity.value, '$.scope.reading.value'), 1, 6) = 'scene:'
                                       AND length(json_extract(entity.value, '$.scope.reading.value')) > 6
                                      THEN substr(json_extract(entity.value, '$.scope.reading.value'), 7)
                                      WHEN substr(json_extract(entity.value, '$.scope.reading.value'), 1, 8) = 'reading:'
                                       AND length(json_extract(entity.value, '$.scope.reading.value')) > 8
                                      THEN substr(json_extract(entity.value, '$.scope.reading.value'), 9)
                                  END
                              END)
                                FROM json_each(
                                    CASE WHEN json_type(
                                               revision.payload_json,
                                               '$.bundle.entities'
                                         ) = 'array'
                                         THEN jsonb_extract(
                                               revision.payload_json,
                                               '$.bundle.entities'
                                         )
                                         ELSE '[]' END
                                ) AS entity
                         ), 0)
                         ELSE 0 END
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
            project,
            super::nir1_entity_relation::NIR1_ENTITY_RELATION_SET_KIND,
            super::nir1_entity_relation::NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
        ],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    if let Some(admission) = admission {
        admission.ensure_current(conn)?;
    }
    let entity_count = usize::try_from(entity_count)
        .map_err(|_| anyhow::anyhow!("NIR1_GRAPH_ROSTER_RECORD_LIMIT"))?;
    let relation_count = usize::try_from(relation_count)
        .map_err(|_| anyhow::anyhow!("NIR1_GRAPH_ROSTER_RECORD_LIMIT"))?;
    let evidence_count = usize::try_from(evidence_count)
        .map_err(|_| anyhow::anyhow!("NIR1_GRAPH_ROSTER_RECORD_LIMIT"))?;
    let anchor_count = usize::try_from(anchor_count)
        .map_err(|_| anyhow::anyhow!("NIR1_GRAPH_ROSTER_RECORD_LIMIT"))?;
    let material_records = entity_count
        .checked_add(relation_count)
        .and_then(|count| count.checked_add(evidence_count))
        .ok_or_else(|| anyhow::anyhow!("NIR1_GRAPH_ROSTER_RECORD_LIMIT"))?;
    if material_records
        .checked_add(anchor_count)
        .is_none_or(|count| count > REVISION_RECORD_ADMISSION)
    {
        return Ok(None);
    }
    Ok(Some(RevisionInputStats { material_records }))
}

fn persisted_revision_components_within_limit(payload_bytes: usize, envelope_bytes: usize) -> bool {
    payload_bytes <= REVISION_INPUT_BYTE_LIMIT && envelope_bytes <= REVISION_INPUT_BYTE_LIMIT
}

/// Scalar approval probe for one Revision. It reads the proposal status and
/// the latest Decision's verdict only, never the payload or the envelope, so
/// it can run before the size guard decides whether those documents may be
/// loaded at all.
///
/// `true` means the Revision may belong in the roster: the proposal status is
/// `approved`, or the latest Decision approves it. Either signal is enough, so
/// the probe fails closed if they ever disagree. `false` means both say the
/// Revision is not approved (a draft, a rejection, a hold). The A2 reader
/// qualifies a Revision only with the `approved` status (a draft is read on
/// as a Draft, which no roster includes), so it can never qualify such a
/// Revision and the roster is complete without it.
///
/// The reader's registration checks the payload of every current Revision
/// whose status is `approved` (`nir1_graph::candidates::verify_complete_source_index`)
/// and has no size check of its own. This probe answers `true` whenever that
/// status holds, so such a Revision always meets the component guard first.
/// Since CQ-MEM that check builds the set of approved, current Revisions first
/// and reaches each one by its primary key, so the payload of a draft, a
/// rejection or a non-current Revision is never passed to a JSON function there.
fn revision_is_approved(conn: &Connection, revision_id: &str) -> Result<bool> {
    let approved: Option<bool> = conn
        .query_row(
            "SELECT COALESCE(proposal.status = 'approved', 0)
                 OR EXISTS (
                     SELECT 1
                       FROM narrative_proposal_decisions decision
                      WHERE decision.proposal_id = proposal.id
                        AND decision.revision_id = revision.id
                        AND decision.decision = 'approved'
                        AND decision.created_at = (
                            SELECT MAX(latest.created_at)
                              FROM narrative_proposal_decisions latest
                             WHERE latest.proposal_id = proposal.id
                               AND latest.revision_id = revision.id
                        )
                 )
               FROM narrative_proposal_revisions revision
               JOIN narrative_proposals proposal
                 ON proposal.id = revision.proposal_id
              WHERE revision.id = ?1",
            params![revision_id],
            |row| row.get(0),
        )
        .optional()?;
    // A Revision the probe cannot resolve is not proven unapproved.
    Ok(approved.unwrap_or(true))
}

/// The Entity statement of [`preflight_revision_source_basis`].
///
/// The statement is reused across Revisions (DR-GRW-3). Resetting it after each
/// row releases the ephemeral `entity_items` table and the Entity-sized values
/// below, so at most one Revision's copy is in Q at a time, as when it was
/// finalized each time; what stays between Revisions is its compiled program.
///
/// `entity_items` is MATERIALIZED: each Entity's scalars (ids, tokens, the
/// anchor key and the JSON types) are extracted from the payload once into a
/// small ephemeral table, and the rollup, the two LEFT JOINs and the
/// correlated `EXISTS` subqueries read those scalars. Left NOT MATERIALIZED,
/// SQLite substitutes the whole per-Entity expression (each `json_extract` of
/// `entity.value`, a copy of the Entity subtree) into every use site, so the
/// anchor key of X1-3 (seven references to `entity.value`, used at three
/// sites) kept that many more Entity-sized copies alive in Q during
/// registration (CQ-LIM DR-CQL-13: for the payload-shaped Revision of A2
/// 1,434,267 B this statement reached 14,096,880 B of Q, and 8,093,806 B
/// materialized). The values and the verdict are the same either way.
const SOURCE_BASIS_ENTITY_PREFLIGHT_SQL: &str = "WITH payload_root AS MATERIALIZED (
    SELECT CASE WHEN json_valid(revision.payload_json)
                THEN jsonb(revision.payload_json)
                ELSE '[]' END AS payload_json
      FROM narrative_proposal_revisions revision
     WHERE revision.id = ?1
), entity_items AS MATERIALIZED (
    SELECT entity.type AS element_type,
           CASE WHEN entity.type = 'object'
                THEN json_extract(entity.value, '$.entityId') END AS material_id,
           CASE WHEN entity.type = 'object'
                THEN json_extract(entity.value, '$.sourceToken') END AS source_token,
           CASE WHEN entity.type = 'object'
                THEN json_extract(entity.value, '$.scope.authorityRevision') END AS scope_token,
           CASE WHEN entity.type = 'object'
                 AND json_extract(entity.value, '$.scope.reading.kind') = 'exact'
                THEN CASE
                    WHEN substr(json_extract(entity.value, '$.scope.reading.value'), 1, 6) = 'scene:'
                     AND length(json_extract(entity.value, '$.scope.reading.value')) > 6
                    THEN 'project:scene-scope-projection:'
                         || substr(json_extract(entity.value, '$.scope.reading.value'), 7)
                    WHEN substr(json_extract(entity.value, '$.scope.reading.value'), 1, 8) = 'reading:'
                     AND length(json_extract(entity.value, '$.scope.reading.value')) > 8
                    THEN 'project:scene-scope-projection:'
                         || substr(json_extract(entity.value, '$.scope.reading.value'), 9)
                END
           END AS anchor_key,
           CASE WHEN entity.type = 'object'
                THEN json_type(entity.value, '$.entityId') END AS material_id_type,
           CASE WHEN entity.type = 'object'
                THEN json_type(entity.value, '$.sourceToken') END AS source_token_type,
           CASE WHEN entity.type = 'object'
                THEN json_type(entity.value, '$.scope.authorityRevision') END AS scope_token_type
      FROM payload_root revision
      JOIN jsonb_each(
           CASE WHEN json_type(revision.payload_json, '$.bundle.entities') = 'array'
                THEN revision.payload_json
                ELSE '[]' END,
           '$.bundle.entities'
      ) AS entity
), entity_rollup AS (
    SELECT COUNT(*) AS payload_count,
           COUNT(*) FILTER (
               WHERE COALESCE(element_type, '') <> 'object'
                  OR COALESCE(material_id_type, '') <> 'text'
                  OR COALESCE(source_token_type, '') <> 'text'
                  OR COALESCE(scope_token_type, '') <> 'text'
           ) AS invalid_count,
           COUNT(scope_token) AS scope_count,
           COUNT(DISTINCT anchor_key) AS anchor_count,
           COUNT(*) FILTER (WHERE material_match.rowid IS NOT NULL) AS matched_payload_count,
           (SELECT COUNT(*)
          FROM narrative_revision_source_basis basis
         WHERE basis.revision_id = ?1
           AND basis.source_kind = 'codex-entry'
           AND EXISTS (
               SELECT 1 FROM entity_items item
                WHERE basis.source_key = 'codex:' || item.material_id
                  AND basis.revision_token = item.source_token
           )) AS matched_basis_count,
           (SELECT COUNT(*)
          FROM narrative_revision_source_basis basis
         WHERE basis.revision_id = ?1
           AND basis.source_kind = 'scene-scope-projection-v1'
           AND EXISTS (
               SELECT 1 FROM entity_items item
                WHERE basis.source_key = item.anchor_key
                  AND basis.revision_token = item.scope_token
           )) AS matched_projection_basis_count,
           COUNT(*) FILTER (WHERE scope_match.rowid IS NOT NULL) AS matched_scope_count
      FROM entity_items entity
      LEFT JOIN narrative_revision_source_basis AS material_match
        ON material_match.revision_id = ?1
       AND material_match.source_kind = 'codex-entry'
       AND material_match.source_key = 'codex:' || entity.material_id
       AND material_match.revision_token = entity.source_token
      LEFT JOIN narrative_revision_source_basis AS scope_match
        ON scope_match.revision_id = ?1
       AND scope_match.source_kind = 'scene-scope-projection-v1'
       AND scope_match.source_key = entity.anchor_key
       AND scope_match.revision_token = entity.scope_token
)
SELECT entity.payload_count,
       (SELECT COUNT(*)
          FROM narrative_revision_source_basis
         WHERE revision_id = ?1),
       (SELECT COUNT(*)
          FROM narrative_revision_source_basis
         WHERE revision_id = ?1
           AND source_kind = 'scene-scope-projection-v1'),
       (SELECT COUNT(*)
          FROM narrative_revision_source_basis
         WHERE revision_id = ?1
           AND source_kind = 'project-scope-authority'),
       entity.matched_payload_count,
       entity.matched_basis_count,
       entity.anchor_count,
       entity.scope_count,
       entity.matched_scope_count,
       entity.matched_projection_basis_count,
       entity.invalid_count
  FROM entity_rollup AS entity";

/// Confirm that the sealed payload names exactly the material Sources bound by
/// the persisted basis before any live Source body is read. SQLite's JSON
/// operators inspect only the already-size-bounded payload and return scalar
/// ids/tokens; the Rust A2 reader therefore cannot allocate a large live body
/// for a Source whose basis row was deleted or replaced.
fn preflight_revision_source_basis<'conn>(
    conn: &'conn Connection,
    _project: &str,
    revision_id: &str,
    admission: Option<&GraphReadAdmission<'_>>,
    statements: &mut RevisionStatements<'conn>,
) -> Result<bool> {
    if let Some(admission) = admission {
        admission.ensure_current(conn)?;
    }
    // A version-2 basis binds one Scene Scope projection row per distinct anchor
    // Scene and no `project-scope-authority` row. A version-1 basis (the old
    // project-token row) is an ordinary A2-unavailable Revision: it is skipped
    // here and never read as a project token.
    // Each statement is reset (not finalized) when its row is read, which frees
    // the ephemeral tables and buffers the Entity statement built before the
    // relation statement runs (DR-GRW-3, DR-CQL-13).
    let (
        entity_payload_count,
        basis_count,
        projection_basis_count,
        legacy_authority_basis_count,
        entity_matched_payload_count,
        entity_matched_basis_count,
        anchor_count,
        payload_scope_count,
        matched_scope_count,
        matched_projection_basis_count,
        invalid_entity_count,
    ): (i64, i64, i64, i64, i64, i64, i64, i64, i64, i64, i64) =
        statements.basis_entity.query_row(
            conn,
            SOURCE_BASIS_ENTITY_PREFLIGHT_SQL,
            params![revision_id],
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
                ))
            },
        )?;
    let (relation_payload_count, relation_matched_payload_count, relation_matched_basis_count, invalid_relation_count): (i64, i64, i64, i64) = statements.basis_relation.query_row(
        conn,
        "WITH payload_root AS MATERIALIZED (
    SELECT CASE WHEN json_valid(revision.payload_json)
                THEN jsonb(revision.payload_json)
                ELSE '[]' END AS payload_json
      FROM narrative_proposal_revisions revision
     WHERE revision.id = ?1
), relation_items AS NOT MATERIALIZED (
    SELECT relation.type AS element_type,
           CASE WHEN relation.type = 'object'
                THEN json_extract(relation.value, '$.edgeId') END AS material_id,
           CASE WHEN relation.type = 'object'
                THEN json_extract(relation.value, '$.sourceToken') END AS source_token,
           CASE WHEN relation.type = 'object'
                THEN json_type(relation.value, '$.edgeId') END AS material_id_type,
           CASE WHEN relation.type = 'object'
                THEN json_type(relation.value, '$.sourceToken') END AS source_token_type
      FROM payload_root revision
      JOIN jsonb_each(
           CASE WHEN json_type(revision.payload_json, '$.bundle.relations') = 'array'
                THEN revision.payload_json
                ELSE '[]' END,
           '$.bundle.relations'
      ) AS relation
), relation_rollup AS (
    SELECT COUNT(*) AS payload_count,
           COUNT(*) FILTER (
               WHERE COALESCE(element_type, '') <> 'object'
                  OR COALESCE(material_id_type, '') <> 'text'
                  OR COALESCE(source_token_type, '') <> 'text'
           ) AS invalid_count,
           COUNT(*) FILTER (WHERE material_match.rowid IS NOT NULL) AS matched_payload_count,
           (SELECT COUNT(*)
          FROM narrative_revision_source_basis basis
         WHERE basis.revision_id = ?1
           AND basis.source_kind = 'codex-relation'
           AND EXISTS (
               SELECT 1 FROM relation_items item
                WHERE basis.source_key = 'codex-relation:' || item.material_id
                  AND basis.revision_token = item.source_token
           )) AS matched_basis_count
      FROM relation_items relation
      LEFT JOIN narrative_revision_source_basis AS material_match
        ON material_match.revision_id = ?1
       AND material_match.source_kind = 'codex-relation'
       AND material_match.source_key = 'codex-relation:' || relation.material_id
       AND material_match.revision_token = relation.source_token
)
SELECT relation.payload_count,
       relation.matched_payload_count,
       relation.matched_basis_count,
       relation.invalid_count
  FROM relation_rollup AS relation",
        params![revision_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    if let Some(admission) = admission {
        admission.ensure_current(conn)?;
    }
    let payload_source_count = entity_payload_count + relation_payload_count;
    let matched_payload_count = entity_matched_payload_count + relation_matched_payload_count;
    let matched_basis_count = entity_matched_basis_count + relation_matched_basis_count;
    Ok(legacy_authority_basis_count == 0
        && anchor_count >= 1
        && projection_basis_count == anchor_count
        && matched_projection_basis_count == anchor_count
        && basis_count == payload_source_count + projection_basis_count
        && matched_payload_count == payload_source_count
        && matched_basis_count == payload_source_count
        && matched_scope_count == payload_scope_count
        && payload_scope_count == entity_payload_count
        && invalid_entity_count == 0
        && invalid_relation_count == 0)
}

/// Preflight the live Source values that the A2 reader will resolve. The
/// query returns only counts and lengths, so source payloads and JSON are not
/// allocated until the per-Revision envelope has passed its admission check.
/// `None` means this candidate is no longer a valid typed Source; callers
/// skip it as an ordinary A2-unavailable Revision.
fn preflight_live_source_lengths<'conn>(
    conn: &'conn Connection,
    project: &str,
    revision_id: &str,
    admission: Option<&GraphReadAdmission<'_>>,
    statements: &mut RevisionStatements<'conn>,
) -> Result<Option<usize>> {
    if let Some(admission) = admission {
        admission.ensure_current(conn)?;
    }
    let (basis_count, matched_count, bytes): (i64, i64, i64) = statements.live_lengths.query_row(
        conn,
        "SELECT COUNT(*),
                SUM(CASE
                    WHEN basis.source_kind = 'codex-entry'
                     AND entry.id IS NOT NULL
                     AND basis.revision_token = 'codex:' || entry.id || '@' || entry.updated_at THEN 1
                    WHEN basis.source_kind = 'codex-relation'
                     AND relation.id IS NOT NULL
                     AND basis.revision_token = 'v' || relation.version || '@'
                         || relation.updated_at || ':relation:' || relation.id THEN 1
                    WHEN basis.source_kind = 'scene-scope-projection-v1'
                     AND substr(basis.source_key, 1, 31) = 'project:scene-scope-projection:'
                     AND length(basis.source_key) > 31 THEN 1
                    ELSE 0
                END),
                COALESCE(SUM(
                    COALESCE(octet_length(basis.source_key), 0)
                  + COALESCE(octet_length(basis.revision_token), 0)
                  + COALESCE(octet_length(entry.id), 0)
                  + COALESCE(octet_length(entry.type), 0)
                  + COALESCE(octet_length(entry.name), 0)
                  + COALESCE(octet_length(entry.summary), 0)
                  + COALESCE(octet_length(entry.updated_at), 0)
                  + COALESCE(octet_length(relation.id), 0)
                  + COALESCE(octet_length(relation.from_codex_id), 0)
                  + COALESCE(octet_length(relation.to_codex_id), 0)
                  + COALESCE(octet_length(relation.relation_type), 0)
                  + COALESCE(octet_length(relation.directionality), 0)
                  + COALESCE(octet_length(relation.version), 0)
                  + COALESCE(octet_length(relation.updated_at), 0)
                ), 0)
           FROM narrative_revision_source_basis basis
           LEFT JOIN codex_entries entry
             ON basis.source_kind = 'codex-entry'
            AND substr(basis.source_key, 1, 6) = 'codex:'
            AND entry.id = substr(basis.source_key, 7)
            AND entry.project_id = ?1
            AND entry.context_mode NOT IN ('hidden', 'suppress')
           LEFT JOIN codex_relations relation
             ON basis.source_kind = 'codex-relation'
            AND substr(basis.source_key, 1, 15) = 'codex-relation:'
            AND relation.id = substr(basis.source_key, 16)
            AND relation.project_id = ?1
          WHERE basis.revision_id = ?2",
        params![project, revision_id],
        |row| Ok((row.get(0)?, row.get::<_, Option<i64>>(1)?.unwrap_or(0), row.get(2)?)),
    )?;
    if basis_count == 0 || basis_count != matched_count {
        return Ok(None);
    }
    let bytes =
        usize::try_from(bytes).map_err(|_| anyhow::anyhow!("NIR1_GRAPH_REVISION_INPUT_LIMIT"))?;
    if bytes > REVISION_INPUT_BYTE_LIMIT {
        return Ok(None);
    }
    if let Some(admission) = admission {
        admission.ensure_current(conn)?;
    }
    Ok(Some(bytes))
}

#[cfg(feature = "nir1-material-diagnostics")]
pub(crate) fn source_capacity_usage(conn: &mut Connection, project: &str) -> Result<(usize, usize)> {
    let mut usage = SourceCapacity::default();
    with_capacity_scope(
        conn,
        None,
        &mut ForegroundValidationControl,
        |conn, _, control| {
            read_eligibility_source_counted(
                conn,
                project,
                None,
                Some(control),
                None,
                &mut usage,
                #[cfg(feature = "nir1-c-query-test-seam")]
                None,
            )
        },
    )?;
    Ok((usage.input_bytes, usage.roster_bytes))
}

#[derive(Default)]
struct SourceCapacity {
    candidates: usize,
    qualified_revisions: usize,
    materials: usize,
    input_bytes: usize,
    roster_bytes: usize,
    /// The worker registration's per-Revision A2 admission limit. `None` for
    /// every other reader, including all of B.
    registration_a2_limit: Option<usize>,
}

/// The typed capacity failure of the whole-project build. `field` names the
/// exceeded bound; the maintenance route reads it back as the refusal's
/// `limit`, so it stays one lowercase kebab-case token.
fn capacity_exceeded(field: &str, maximum: usize) -> anyhow::Error {
    super::source_revision::validation_terminated(
        super::source_revision::ValidationTerminationReason::CapacityExceeded,
        format!("NIR1_GRAPH_CAPACITY_EXCEEDED: {field} exceeds {maximum}"),
    )
}

fn admit_capacity(value: &mut usize, additional: usize, maximum: usize, field: &str) -> Result<()> {
    let total = value
        .checked_add(additional)
        .filter(|total| *total <= maximum)
        .ok_or_else(|| capacity_exceeded(field, maximum))?;
    *value = total;
    Ok(())
}

impl SourceCapacity {
    fn input(&mut self, bytes: usize) -> Result<()> {
        admit_capacity(
            &mut self.input_bytes,
            bytes,
            nir1_capacity::INPUT_BYTES,
            "input-bytes",
        )
    }
}

fn admit_roster_bytes(
    capacity: &mut SourceCapacity,
    revision: &Nir1EntityRelationRevision,
    decision_id: &str,
) -> Result<()> {
    let mut admit = |kind: &str, id: &str, identity_bytes: usize, token: &str| {
        for bytes in [
            std::mem::size_of::<GraphObjectRosterEntry>(),
            kind.len(),
            id.len(),
            identity_bytes,
            revision.revision_id.len(),
            decision_id.len(),
            token.len(),
        ] {
            admit_capacity(
                &mut capacity.roster_bytes,
                bytes,
                nir1_capacity::ROSTER_BYTES,
                "retained-roster-bytes",
            )?;
        }
        Ok::<_, anyhow::Error>(())
    };
    for entity in &revision.bundle.entities {
        admit(
            "entity",
            &entity.entity_id,
            "codex:".len() + entity.entity_id.len(),
            &entity.source_token,
        )?;
    }
    for relation in &revision.bundle.relations {
        admit(
            "relation",
            &relation.edge_id,
            "codex-relation:".len() + relation.edge_id.len(),
            &relation.source_token,
        )?;
    }
    for evidence in &revision.material_basis.evidence_set {
        admit(
            "evidence",
            &evidence.evidence_ref,
            evidence.source_key.len(),
            &evidence.revision_token,
        )?;
    }
    Ok(())
}

/// Append one Revision's roster rows. This only pushes; the owner checks that
/// belong with it run in Q, after the scratch scope that calls this.
fn append_revision_roster(
    roster: &mut Vec<GraphObjectRosterEntry>,
    revision: &Nir1EntityRelationRevision,
    decision_id: &str,
) {
    for entity in &revision.bundle.entities {
        roster.push(GraphObjectRosterEntry {
            material_kind: "entity".to_owned(),
            material_id: entity.entity_id.clone(),
            source_object_identity: format!("codex:{}", entity.entity_id),
            revision_id: revision.revision_id.clone(),
            decision_id: decision_id.to_owned(),
            source_token: entity.source_token.clone(),
        });
    }
    for relation in &revision.bundle.relations {
        roster.push(GraphObjectRosterEntry {
            material_kind: "relation".to_owned(),
            material_id: relation.edge_id.clone(),
            source_object_identity: format!("codex-relation:{}", relation.edge_id),
            revision_id: revision.revision_id.clone(),
            decision_id: decision_id.to_owned(),
            source_token: relation.source_token.clone(),
        });
    }
    for evidence in &revision.material_basis.evidence_set {
        roster.push(GraphObjectRosterEntry {
            material_kind: "evidence".to_owned(),
            material_id: evidence.evidence_ref.clone(),
            source_object_identity: evidence.source_key.clone(),
            revision_id: revision.revision_id.clone(),
            decision_id: decision_id.to_owned(),
            source_token: evidence.revision_token.clone(),
        });
    }
}

/// Capacity-diagnostics-only binding read: production readers enter through
/// `read_with_control` so cancellation and foreground preemption stay owned.
#[cfg(any(test, feature = "nir1-material-diagnostics"))]
pub(crate) fn read(conn: &mut Connection, project: &str) -> Result<BindingRead> {
    read_internal(conn, project, true, true, None)
}

fn read_with_control(
    conn: &mut Connection,
    project: &str,
    control: &mut dyn GraphWorkControl,
) -> Result<BindingRead> {
    read_internal(conn, project, true, true, Some(control))
}

/// The Graph producer calls the canonical Freshness writer after it has
/// materialised the new metadata/D1/V1 surfaces but before the Freshness row
/// exists. This narrow admission recognizes only that exact in-progress
/// binding; all ordinary registration, Verify, Restore, and query reads still
/// require the Freshness row.
pub(crate) fn is_publish_target(conn: &mut Connection, project: &str, key: &str) -> Result<bool> {
    if key != INDEX_KEY
        || conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? < 35
    {
        return Ok(false);
    }
    Ok(matches!(
        read_internal(conn, project, false, false, None)?,
        BindingRead::Registered(_)
    ))
}

/// Guard the complete stored Graph collections before any reader loads their
/// strings. Scalar SQL work is charged to the enclosing owner budget.
pub(crate) fn preflight_stored_graph_capacity(conn: &Connection, project: &str) -> Result<()> {
    if conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? < 35 {
        return Ok(());
    }
    let (rows, bytes): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(COALESCE(length(CAST(id AS BLOB)),0) + COALESCE(length(CAST(project_id AS BLOB)),0) + COALESCE(length(CAST(consumer_kind AS BLOB)),0) + COALESCE(length(CAST(consumer_key AS BLOB)),0) + COALESCE(length(CAST(source_object_identity AS BLOB)),0) + COALESCE(length(CAST(read_set_json AS BLOB)),0) + COALESCE(length(CAST(generated_by_transaction_id AS BLOB)),0) + COALESCE(length(CAST(created_at AS BLOB)),0) + COALESCE(length(CAST(owning_run_id AS BLOB)),0)),0) FROM narrative_dependency_edges WHERE project_id=?1 AND consumer_kind=?2 AND consumer_key=?3", params![project, CONSUMER_KIND, INDEX_KEY],
        |row| Ok((row.get(0)?, row.get(1)?)))?;
    admit_capacity(
        &mut 0,
        usize::try_from(rows)?,
        nir1_capacity::STORED_COLLECTION_LIMIT,
        "stored-edge-rows",
    )?;
    let mut bytes = usize::try_from(bytes)?;
    admit_capacity(
        &mut bytes,
        0,
        nir1_capacity::INPUT_BYTES,
        "stored-edge-bytes",
    )?;
    let (rows, bytes): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(COALESCE(length(CAST(e.id AS BLOB)),0) + COALESCE(length(CAST(e.declaration_set_id AS BLOB)),0) + COALESCE(length(CAST(e.source_object_identity AS BLOB)),0) + COALESCE(length(CAST(e.dependency_key AS BLOB)),0) + COALESCE(length(CAST(e.dependency_role AS BLOB)),0) + COALESCE(length(CAST(e.role_contract_version AS BLOB)),0) + COALESCE(length(CAST(e.selector_json AS BLOB)),0) + COALESCE(length(CAST(e.selector_digest AS BLOB)),0) + COALESCE(length(CAST(e.created_at AS BLOB)),0)),0) FROM narrative_dependency_declaration_entries e JOIN narrative_dependency_declaration_heads h ON h.active_declaration_set_id=e.declaration_set_id WHERE h.project_id=?1 AND h.consumer_kind=?2 AND h.consumer_key=?3", params![project, CONSUMER_KIND, INDEX_KEY],
        |row| Ok((row.get(0)?, row.get(1)?)))?;
    admit_capacity(
        &mut 0,
        usize::try_from(rows)?,
        nir1_capacity::STORED_COLLECTION_LIMIT,
        "stored-D1-rows",
    )?;
    let mut bytes = usize::try_from(bytes)?;
    let headers: i64 = conn.query_row(
        "SELECT COALESCE(SUM(COALESCE(length(CAST(h.active_declaration_set_id AS BLOB)),0) + COALESCE(length(CAST(h.producer_id AS BLOB)),0) + COALESCE(length(CAST(h.updated_at AS BLOB)),0) + COALESCE(length(CAST(d.id AS BLOB)),0) + COALESCE(length(CAST(d.project_id AS BLOB)),0) + COALESCE(length(CAST(d.consumer_kind AS BLOB)),0) + COALESCE(length(CAST(d.consumer_key AS BLOB)),0) + COALESCE(length(CAST(d.producer_id AS BLOB)),0) + COALESCE(length(CAST(d.dependency_set_digest AS BLOB)),0) + COALESCE(length(CAST(d.state AS BLOB)),0) + COALESCE(length(CAST(d.created_at AS BLOB)),0)),0) FROM narrative_dependency_declaration_heads h
         LEFT JOIN narrative_dependency_declaration_sets d ON d.id=h.active_declaration_set_id
         WHERE h.project_id=?1 AND h.consumer_kind=?2 AND h.consumer_key=?3",
        params![project, CONSUMER_KIND, INDEX_KEY], |row| row.get(0))?;
    admit_capacity(
        &mut bytes,
        usize::try_from(headers)?,
        nir1_capacity::INPUT_BYTES,
        "stored-D1-header-bytes",
    )?;
    let metadata: i64 = conn.query_row(
        "SELECT COALESCE(SUM(COALESCE(length(CAST(source_digest AS BLOB)),0) + COALESCE(length(CAST(dependency_set_digest AS BLOB)),0) + COALESCE(length(CAST(producer_id AS BLOB)),0) + COALESCE(length(CAST(producer_version AS BLOB)),0) + COALESCE(length(CAST(built_at AS BLOB)),0)),0) FROM narrative_semantic_index_metadata WHERE project_id=?1 AND index_key=?2",
        params![project, INDEX_KEY], |row| row.get(0))?;
    admit_capacity(
        &mut bytes,
        usize::try_from(metadata)?,
        nir1_capacity::INPUT_BYTES,
        "stored-Graph-metadata-bytes",
    )?;
    admit_capacity(&mut bytes, 0, nir1_capacity::INPUT_BYTES, "stored-D1-bytes")?;
    Ok(())
}

fn read_internal(
    conn: &mut Connection,
    project: &str,
    require_freshness: bool,
    require_current_freshness: bool,
    control: Option<&mut dyn GraphWorkControl>,
) -> Result<BindingRead> {
    // Structural registration also loads the complete stored Graph sets.
    // Nested publish/Verify reads inherit their budget; standalone Freshness
    // admission gets the same bound without gaining full-Source authority.
    let mut structural = NeverStopGraphWorkControl;
    with_capacity_scope(
        conn,
        None,
        control.unwrap_or(&mut structural),
        |conn, _, control| {
            read_internal_bounded(
                conn,
                project,
                require_freshness,
                require_current_freshness,
                Some(control),
            )
        },
    )
}

fn read_internal_bounded(
    conn: &Connection,
    project: &str,
    require_freshness: bool,
    require_current_freshness: bool,
    mut control: Option<&mut dyn GraphWorkControl>,
) -> Result<BindingRead> {
    check_graph_work(&mut control, GraphWorkStage::Coverage)?;
    preflight_stored_graph_capacity(conn, project)?;
    let row = conn
        .query_row(
            "SELECT generation,source_digest,dependency_set_digest,dirty_cache_flag,producer_id,producer_version,built_at
               FROM narrative_semantic_index_metadata
              WHERE project_id=?1 AND index_key=?2",
            params![project, INDEX_KEY],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, String>(6)?,
                ))
            },
        )
        .optional()?;
    check_graph_work(&mut control, GraphWorkStage::Coverage)?;
    let declaration =
        read_active_dependency_declaration_set_in_tx(conn, project, CONSUMER_KIND, INDEX_KEY)?;
    check_graph_work(&mut control, GraphWorkStage::D1)?;
    let Some((generation, source_digest, dependency_digest, dirty, producer, version, built_at)) =
        row
    else {
        let residue: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM narrative_dependency_edges WHERE project_id=?1 AND consumer_kind=?2 AND consumer_key=?3)
               OR EXISTS(SELECT 1 FROM narrative_consumer_freshness WHERE project_id=?1 AND consumer_kind=?2 AND consumer_key=?3)",
            params![project, CONSUMER_KIND, INDEX_KEY],
            |row| row.get(0),
        )?;
        check_graph_work(&mut control, GraphWorkStage::Coverage)?;
        return Ok(
            if !residue && declaration == ActiveDependencyDeclarationSetRead::Missing {
                BindingRead::Missing
            } else {
                BindingRead::Reserved
            },
        );
    };
    let ActiveDependencyDeclarationSetRead::Active(declaration) = declaration else {
        return Ok(BindingRead::Reserved);
    };
    let (Some(source_digest), Some(dependency_set_digest)) = (source_digest, dependency_digest)
    else {
        return Ok(BindingRead::Reserved);
    };
    let current_dependency_digest =
        consumer_dependency_set_digest(conn, project, CONSUMER_KIND, INDEX_KEY)?;
    check_graph_work(&mut control, GraphWorkStage::Digest)?;
    if generation <= 0
        || !matches!(dirty, 0 | 1)
        || !is_digest(&source_digest)
        || !canonical_instant(&built_at)
        || producer.as_deref() != Some(PRODUCER_ID)
        || version.as_deref() != Some(PRODUCER_VERSION)
        || declaration.producer_id != PRODUCER_ID
        || declaration.producer_generation != generation
        || declaration.dependency_set_digest != dependency_set_digest
        || declaration.entries.is_empty()
    {
        return Ok(BindingRead::Reserved);
    }
    let head_version: i64 = conn
        .query_row(
            "SELECT version FROM narrative_dependency_declaration_heads
              WHERE project_id=?1 AND consumer_kind=?2 AND consumer_key=?3",
            params![project, CONSUMER_KIND, INDEX_KEY],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0);
    check_graph_work(&mut control, GraphWorkStage::D1)?;
    if head_version <= 0 {
        return Ok(BindingRead::Reserved);
    }
    let freshness = conn
        .query_row(
            "SELECT evidence_freshness,build_action,semantic_epoch_id,dependency_set_digest,updated_at
               FROM narrative_consumer_freshness
              WHERE project_id=?1 AND consumer_kind=?2 AND consumer_key=?3",
            params![project, CONSUMER_KIND, INDEX_KEY],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )
        .optional()?;
    check_graph_work(&mut control, GraphWorkStage::Coverage)?;
    match freshness {
        Some((freshness, action, semantic_epoch, freshness_digest, updated_at)) => {
            let freshness_digest_matches =
                freshness_digest.as_deref() == Some(current_dependency_digest.as_str());
            if EvidenceFreshness::try_from(freshness.as_str()).is_err()
                || BuildAction::try_from(action.as_str()).is_err()
                || semantic_epoch.trim().is_empty()
                || !canonical_instant(&updated_at)
                || (!freshness_digest_matches && (require_current_freshness || dirty == 0))
            {
                return Ok(BindingRead::Reserved);
            }
        }
        None if require_freshness => {
            return Ok(BindingRead::Reserved);
        }
        None => {}
    }
    let edges = find_edges_by_consumer(conn, project, CONSUMER_KIND, INDEX_KEY)?;
    check_graph_work(&mut control, GraphWorkStage::Edge)?;
    let source_identity = source_key(project);
    let mut declaration_tuples = HashSet::with_capacity(declaration.entries.len());
    for entry in &declaration.entries {
        check_graph_work(&mut control, GraphWorkStage::D1)?;
        if entry.dependency_role != DependencyRole::RankingOnly
            || entry.selector_json != "{\"kind\":\"whole-source\"}"
            || !declaration_tuples.insert((
                entry.source_object_identity.clone(),
                entry.dependency_role.as_str().to_owned(),
                entry.selector_json.clone(),
            ))
        {
            return Ok(BindingRead::Reserved);
        }
    }
    let mut edge_tuples = HashSet::with_capacity(edges.len());
    for edge in &edges {
        check_graph_work(&mut control, GraphWorkStage::Edge)?;
        edge_tuples.insert((
            edge.source_object_identity.clone(),
            DependencyRole::RankingOnly.as_str().to_owned(),
            "{\"kind\":\"whole-source\"}".to_owned(),
        ));
    }
    if edges.len() != declaration.entries.len()
        || declaration_tuples != edge_tuples
        || !declaration_tuples
            .iter()
            .any(|(identity, _, _)| identity == &source_identity)
    {
        return Ok(BindingRead::Reserved);
    }
    for edge in &edges {
        check_graph_work(&mut control, GraphWorkStage::Edge)?;
        let Ok(tokens) = serde_json::from_str::<Vec<String>>(&edge.read_set_json) else {
            return Ok(BindingRead::Reserved);
        };
        let mut canonical_token_set = BTreeSet::new();
        for token in &tokens {
            check_graph_work(&mut control, GraphWorkStage::Edge)?;
            canonical_token_set.insert(token.clone());
        }
        let mut canonical_tokens = Vec::with_capacity(canonical_token_set.len());
        for token in canonical_token_set {
            check_graph_work(&mut control, GraphWorkStage::Sort)?;
            canonical_tokens.push(token);
        }
        if tokens.is_empty()
            || tokens.iter().any(|token| token.trim().is_empty())
            || canonical_tokens.len() != tokens.len()
            || tokens != canonical_tokens
            || (edge.source_object_identity == source_identity
                && (tokens.len() != 1
                    || tokens[0] != source_digest
                    || edge.owning_run_id.is_some()))
        {
            return Ok(BindingRead::Reserved);
        }
    }
    Ok(BindingRead::Registered(StoredBinding {
        generation,
        source_digest,
        dependency_set_digest,
        dirty: dirty == 1,
        declaration_set_id: declaration.declaration_set_id,
        head_version,
    }))
}

pub(crate) fn is_registered(conn: &mut Connection, project: &str, key: &str) -> Result<bool> {
    let mut control = NeverStopGraphWorkControl;
    is_registered_with_control(conn, project, key, &mut control)
}

pub(crate) fn is_registered_with_control(
    conn: &mut Connection,
    project: &str,
    key: &str,
    control: &mut dyn GraphWorkControl,
) -> Result<bool> {
    control.check(GraphWorkStage::Coverage)?;
    if conn.is_autocommit() {
        let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
        return is_registered_with_control(&mut tx, project, key, control);
    }
    if key != INDEX_KEY
        || conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? < 35
    {
        return Ok(false);
    }
    control.check(GraphWorkStage::Coverage)?;
    Ok(matches!(
        read_internal(conn, project, true, true, Some(control))?,
        BindingRead::Registered(_)
    ))
}

/// GDV/1: how Verify, the completed-Verify digest and the Rebuild V2 shadow
/// classify the Graph binding without reading the whole-project eligibility.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum GraphBindingClass {
    /// No binding (or a schema older than the Graph surfaces).
    Absent,
    /// The reader's structural read says `Reserved`: incoherent or unknown.
    /// Stays manual-terminal.
    Incoherent,
    /// Structurally coherent and current: the existing full validation decides.
    Current,
    /// GDV/1 revision 5 (M-1): structurally coherent but there is no current
    /// Semantic Epoch, whether or not the binding is dirty. Left as is: callers
    /// treat it like `Current` and hand it to the existing full validation
    /// (`is_complete_registered` returns false before it reads the eligibility).
    NoCurrentEpoch,
    /// Structurally coherent but dirty, or Freshness/epoch is not current.
    /// `rebuildable-not-query-usable`; B is the producer that repairs it.
    RecognizedNotCurrent,
}

/// Two-stage classification (GDV/1 section 3.1). Stage one is exactly the
/// reader's structural read; stage two is the subset of `is_complete_registered`
/// that B repairs and that does not read the eligibility Source. The full
/// eligibility is never read, under any control.
pub(crate) fn classify_graph_binding_with_control(
    conn: &mut Connection,
    project: &str,
    control: &mut dyn GraphWorkControl,
) -> Result<GraphBindingClass> {
    control.check(GraphWorkStage::Coverage)?;
    if conn.is_autocommit() {
        let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
        return classify_graph_binding_with_control(&mut tx, project, control);
    }
    if conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? < 35 {
        return Ok(GraphBindingClass::Absent);
    }
    let binding = match read_internal(conn, project, true, true, Some(&mut *control))? {
        BindingRead::Missing => return Ok(GraphBindingClass::Absent),
        BindingRead::Reserved => return Ok(GraphBindingClass::Incoherent),
        BindingRead::Registered(binding) => binding,
    };
    control.check(GraphWorkStage::Coverage)?;
    // Revision 5 order (M-1): the current Semantic Epoch first. Without one the
    // binding is left as is, dirty or not; only then dirty, then Freshness.
    let Some(epoch) = get_current_epoch(conn, project)? else {
        return Ok(GraphBindingClass::NoCurrentEpoch);
    };
    if binding.dirty {
        return Ok(GraphBindingClass::RecognizedNotCurrent);
    }
    let current = graph_freshness_is_current(conn, project, &epoch.id)?;
    control.check(GraphWorkStage::Coverage)?;
    Ok(if current {
        GraphBindingClass::Current
    } else {
        GraphBindingClass::RecognizedNotCurrent
    })
}

/// `classify_graph_binding_with_control(..) == RecognizedNotCurrent`, without
/// the structural read when the single-row evidence already rules it out.
///
/// GDV/1 callers (S-1 to S-5) act on exactly one class: recognized not-current.
/// `Absent`, `Incoherent`, `Current` and `NoCurrentEpoch` all keep today's
/// behaviour. The structural read of stage one materializes every Graph Edge
/// and the whole active declaration set, so it runs only when the cheap rows
/// leave recognized not-current possible: a current Semantic Epoch exists, and
/// the binding is dirty or its Freshness is not current. A fresh, clean binding
/// (the common case, and the one Rebuild sees) never reads its Edges here, so
/// the decision cannot read the stored Graph past the capacity admission of the
/// phase that called it (DR-PUBG-5-16, "capacity boundary"). When the structural
/// read does run it admits the stored Graph first (`read_internal_bounded`), and
/// a capacity or control Err is returned as is.
pub(crate) fn is_graph_binding_recognized_not_current_with_control(
    conn: &mut Connection,
    project: &str,
    control: &mut dyn GraphWorkControl,
) -> Result<bool> {
    control.check(GraphWorkStage::Coverage)?;
    if conn.is_autocommit() {
        let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
        return is_graph_binding_recognized_not_current_with_control(&mut tx, project, control);
    }
    if conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? < 35 {
        return Ok(false);
    }
    let Some(epoch) = get_current_epoch(conn, project)? else {
        return Ok(false);
    };
    let dirty: Option<i64> = conn
        .query_row(
            "SELECT dirty_cache_flag FROM narrative_semantic_index_metadata
              WHERE project_id=?1 AND index_key=?2",
            params![project, INDEX_KEY],
            |row| row.get(0),
        )
        .optional()?;
    // No metadata row: `Absent` or `Incoherent`, never recognized not-current.
    let Some(dirty) = dirty else {
        return Ok(false);
    };
    control.check(GraphWorkStage::Coverage)?;
    if dirty == 0 && graph_freshness_is_current(conn, project, &epoch.id)? {
        // Clean and current: `Current` or `Incoherent`, never recognized
        // not-current. The structural read is not needed to decide that.
        return Ok(false);
    }
    Ok(classify_graph_binding_with_control(conn, project, control)?
        == GraphBindingClass::RecognizedNotCurrent)
}

/// The Freshness row is `fresh` / `none` at the current Semantic Epoch.
/// Shared by the classification and its single-row pre-screen so the two can
/// never disagree.
fn graph_freshness_is_current(conn: &Connection, project: &str, epoch_id: &str) -> Result<bool> {
    let freshness = conn
        .query_row(
            "SELECT evidence_freshness,build_action,semantic_epoch_id
               FROM narrative_consumer_freshness
              WHERE project_id=?1 AND consumer_kind=?2 AND consumer_key=?3",
            params![project, CONSUMER_KIND, INDEX_KEY],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(matches!(
        &freshness,
        Some((freshness, action, semantic_epoch))
            if matches!(EvidenceFreshness::try_from(freshness.as_str()), Ok(EvidenceFreshness::Fresh))
                && matches!(BuildAction::try_from(action.as_str()), Ok(BuildAction::None))
                && semantic_epoch == epoch_id
    ))
}

/// Check whether the exact Graph binding is completely registered and live
/// across the whole project.
pub fn is_complete_registered(conn: &mut Connection, project: &str, key: &str) -> Result<bool> {
    let mut control = ForegroundValidationControl;
    is_complete_registered_with_control(conn, project, key, &mut control)
}

/// Controlled complete-registration verification for whole-project
/// maintenance. Structural `is_registered` remains a separate cheap check;
/// this path re-resolves the exact roster and live freshness under the caller
/// owned control.
pub(crate) fn is_complete_registered_with_control(
    conn: &mut Connection,
    project: &str,
    key: &str,
    control: &mut dyn GraphWorkControl,
) -> Result<bool> {
    let mut current_heap = |operation: &mut dyn FnMut()| {
        operation();
        true
    };
    is_complete_registered_with_scratch(
        conn,
        project,
        key,
        control,
        &mut current_heap,
        None,
        #[cfg(feature = "nir1-c-query-test-seam")]
        None,
    )
}

/// Worker variant whose callback scopes temporary source-page and comparison allocations.
/// `registration_a2_limit` is `Some` only for the Graph reader's registration
/// (CQ-LIM-2); every other caller passes `None`.
pub(crate) fn is_complete_registered_with_scratch(
    conn: &mut Connection,
    project: &str,
    key: &str,
    control: &mut dyn GraphWorkControl,
    scratch_scope: &mut dyn FnMut(&mut dyn FnMut()) -> bool,
    registration_a2_limit: Option<usize>,
    #[cfg(feature = "nir1-c-query-test-seam")] scope_copy: Option<&mut Option<RegisteredScope>>,
) -> Result<bool> {
    if conn.is_autocommit() {
        let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
        return is_complete_registered_with_scratch(
            &mut tx,
            project,
            key,
            control,
            scratch_scope,
            registration_a2_limit,
            #[cfg(feature = "nir1-c-query-test-seam")]
            scope_copy,
        );
    }
    with_capacity_scope(conn, None, control, |conn, _, control| {
        is_complete_registered_with_control_unmetered(
            conn,
            project,
            key,
            control,
            scratch_scope,
            registration_a2_limit,
            #[cfg(feature = "nir1-c-query-test-seam")]
            scope_copy,
        )
    })
}

fn is_complete_registered_with_control_unmetered(
    conn: &mut Connection,
    project: &str,
    key: &str,
    control: &mut dyn GraphWorkControl,
    scratch_scope: &mut dyn FnMut(&mut dyn FnMut()) -> bool,
    registration_a2_limit: Option<usize>,
    #[cfg(feature = "nir1-c-query-test-seam")] scope_copy: Option<&mut Option<RegisteredScope>>,
) -> Result<bool> {
    if key != INDEX_KEY {
        return Ok(false);
    }
    if conn.is_autocommit() {
        let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
        return is_complete_registered_with_scratch(
            &mut tx,
            project,
            key,
            control,
            scratch_scope,
            registration_a2_limit,
            #[cfg(feature = "nir1-c-query-test-seam")]
            scope_copy,
        );
    }
    control.check(GraphWorkStage::CompleteRegistration)?;
    let BindingRead::Registered(binding) = read_with_control(conn, project, control)? else {
        return Ok(false);
    };
    drop(binding.dependency_set_digest);
    drop(binding.declaration_set_id);
    let Some(epoch) = get_current_epoch(conn, project)? else {
        return Ok(false);
    };
    control.check(GraphWorkStage::Source)?;
    let source = read_registration_source(
        conn,
        project,
        control,
        scratch_scope,
        registration_a2_limit,
        #[cfg(feature = "nir1-c-query-test-seam")]
        scope_copy,
    )?;
    if binding.source_digest != source.digest {
        return Ok(false);
    }
    let edges = find_edges_by_consumer(conn, project, CONSUMER_KIND, key)?;
    if !edges_match_source_with_control(&edges, project, &source, control, scratch_scope)? {
        return Ok(false);
    }
    control.check(GraphWorkStage::Coverage)?;
    let freshness = conn
        .query_row(
            "SELECT f.evidence_freshness,f.build_action,f.semantic_epoch_id,
                    f.dependency_set_digest,f.updated_at,m.built_at
               FROM narrative_consumer_freshness f
               JOIN narrative_semantic_index_metadata m
                 ON m.project_id=f.project_id AND m.index_key=f.consumer_key
              WHERE f.project_id=?1 AND f.consumer_kind=?2 AND f.consumer_key=?3",
            params![project, CONSUMER_KIND, key],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((freshness, action, semantic_epoch, dependency_digest, updated_at, built_at)) =
        freshness
    else {
        return Ok(false);
    };
    if !matches!(
        EvidenceFreshness::try_from(freshness.as_str()),
        Ok(EvidenceFreshness::Fresh)
    ) || !matches!(
        BuildAction::try_from(action.as_str()),
        Ok(BuildAction::None)
    ) || semantic_epoch != epoch.id
        || !canonical_instant(&updated_at)
        || !canonical_instant(&built_at)
        || dependency_digest.as_deref()
            != Some(&consumer_dependency_set_digest(
                conn,
                project,
                CONSUMER_KIND,
                key,
            )?)
    {
        return Ok(false);
    }
    let mut statement = conn.prepare(
        "SELECT s.evidence_freshness,s.build_action,s.evaluated_at_epoch_id
           FROM narrative_dependency_edge_states s
           JOIN narrative_dependency_edges e ON e.id=s.edge_id
          WHERE e.project_id=?1 AND e.consumer_kind=?2 AND e.consumer_key=?3",
    )?;
    let states = statement
        .query_map(params![project, CONSUMER_KIND, key], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if states.len() != edges.len()
        || states.iter().any(|(freshness, action, state_epoch)| {
            freshness != EvidenceFreshness::Fresh.as_str()
                || action != BuildAction::None.as_str()
                || state_epoch != &epoch.id
        })
    {
        return Ok(false);
    }
    control.check(GraphWorkStage::CompleteRegistration)?;
    Ok(!binding.dirty)
}

fn edges_match_source_with_control(
    edges: &[DependencyEdge],
    project: &str,
    source: &GraphEligibilitySource,
    control: &mut dyn GraphWorkControl,
    scratch_scope: &mut dyn FnMut(&mut dyn FnMut()) -> bool,
) -> Result<bool> {
    // Only tree nodes enter S. Every key and token is borrowed and never grown
    // here: the roster's are in S while it holds 128 rows or fewer and in Q after
    // the sort has merged it; the edges' are in Q.
    let mut expected = BTreeMap::<&str, BTreeSet<&str>>::new();
    let project_key = source_key(project);
    let mut insert_project = || {
        expected
            .entry(project_key.as_str())
            .or_default()
            .insert(source.digest.as_str());
    };
    ensure!(
        scratch_scope(&mut insert_project),
        "NIR1_GRAPH_SCRATCH_SCOPE_REFUSED"
    );
    for entry in &source.roster {
        control.check(GraphWorkStage::Coverage)?;
        let mut insert_entry = || {
            expected
                .entry(entry.source_object_identity.as_str())
                .or_default()
                .insert(entry.source_token.as_str());
        };
        ensure!(
            scratch_scope(&mut insert_entry),
            "NIR1_GRAPH_SCRATCH_SCOPE_REFUSED"
        );
    }
    control.check(GraphWorkStage::Coverage)?;
    if expected.len() != edges.len() {
        return Ok(false);
    }
    for edge in edges {
        control.check(GraphWorkStage::Coverage)?;
        let Some(tokens) = expected.get(edge.source_object_identity.as_str()) else {
            return Ok(false);
        };
        let actual = serde_json::from_str::<Vec<String>>(&edge.read_set_json).ok();
        let Some(actual) = actual else {
            return Ok(false);
        };
        let mut actual_tokens = BTreeSet::new();
        for token in &actual {
            control.check(GraphWorkStage::Coverage)?;
            let mut insert_token = || {
                actual_tokens.insert(token.as_str());
            };
            ensure!(
                scratch_scope(&mut insert_token),
                "NIR1_GRAPH_SCRATCH_SCOPE_REFUSED"
            );
        }
        control.check(GraphWorkStage::Coverage)?;
        if &actual_tokens != tokens {
            return Ok(false);
        }
    }
    Ok(true)
}

fn is_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(is_hex_digest)
}

fn is_hex_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn canonical_instant(value: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(value).is_ok_and(|instant| {
        instant
            .with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
            == value
    })
}

/// Prepare an opaque, bounded Graph snapshot in a caller-owned read transaction.
pub fn prepare_graph_index_build(
    conn: &mut Connection,
    runtime: &NirChronicleIndexRuntime,
    project: &str,
) -> Result<GraphIndexBuildSnapshot> {
    // Native maintenance uses the controlled variant and supplies its
    // lifecycle owner directly; this adapter is the foreground owner.
    let mut control = ForegroundValidationControl;
    prepare_graph_index_build_with_control(conn, runtime, project, &mut control)
}

pub(crate) fn prepare_graph_index_build_with_control(
    conn: &mut Connection,
    runtime: &NirChronicleIndexRuntime,
    project: &str,
    control: &mut dyn GraphWorkControl,
) -> Result<GraphIndexBuildSnapshot> {
    with_capacity_scope(conn, None, control, |conn, budget, control| {
        prepare_graph_index_build_in_tx(conn, runtime, project, control, Arc::clone(budget))
    })
}

fn prepare_graph_index_build_in_tx(
    conn: &mut Connection,
    runtime: &NirChronicleIndexRuntime,
    project: &str,
    control: &mut dyn GraphWorkControl,
    capacity: Arc<CapacityBudget>,
) -> Result<GraphIndexBuildSnapshot> {
    ensure!(
        !conn.is_autocommit(),
        "NIR1 Graph preparation requires a read transaction"
    );
    let semantic_epoch = get_current_epoch(conn, project)?
        .map(|epoch| epoch.id)
        .ok_or_else(|| anyhow::anyhow!("NIR1_GRAPH_CURRENT_EPOCH_UNAVAILABLE"))?;
    let (runtime_owner, runtime_epoch) = runtime
        .admit_native_build(conn)?
        .ok_or_else(|| anyhow::anyhow!("NIR1_GRAPH_RUNTIME_UNAVAILABLE"))?;
    control.check(GraphWorkStage::Page)?;
    let source = read_eligibility_source_for_native_build(
        conn,
        project,
        runtime,
        runtime_owner,
        runtime_epoch,
        control,
    )?;
    let prior = match read_with_control(conn, project, control)? {
        BindingRead::Missing => None,
        BindingRead::Registered(binding) => Some(binding),
        BindingRead::Reserved => anyhow::bail!("NIR1_GRAPH_BINDING_RESERVED"),
    };
    let edges = input_edges_with_control(project, &source, control)?;
    Ok(GraphIndexBuildSnapshot {
        project: project.to_owned(),
        semantic_epoch,
        source,
        prior,
        edges,
        runtime_owner,
        runtime_epoch,
        capacity,
    })
}

/// Test-only entry point: production snapshots are compared through
/// `snapshot_current_with_control` so cancellation stays owned.
#[cfg(test)]
fn input_edges(project: &str, source: &GraphEligibilitySource) -> Result<Vec<DependencyEdge>> {
    let mut control = NeverStopGraphWorkControl;
    input_edges_with_control(project, source, &mut control)
}

fn input_edges_with_control(
    project: &str,
    source: &GraphEligibilitySource,
    control: &mut dyn GraphWorkControl,
) -> Result<Vec<DependencyEdge>> {
    let mut sources = BTreeMap::<String, BTreeSet<String>>::new();
    sources.insert(
        source_key(project),
        [source.digest.clone()].into_iter().collect(),
    );
    for entry in &source.roster {
        control.check(GraphWorkStage::Edge)?;
        sources
            .entry(entry.source_object_identity.clone())
            .or_default()
            .insert(entry.source_token.clone());
    }
    let mut edges = Vec::with_capacity(sources.len());
    for (identity, tokens) in sources {
        control.check(GraphWorkStage::Edge)?;
        let mut ordered_tokens = Vec::with_capacity(tokens.len());
        for token in tokens {
            control.check(GraphWorkStage::Sort)?;
            ordered_tokens.push(token);
        }
        control.check(GraphWorkStage::Serialization)?;
        let read_set_json = serde_json::to_string(&ordered_tokens)?;
        control.check(GraphWorkStage::Serialization)?;
        edges.push(DependencyEdge {
            id: String::new(),
            project_id: project.to_owned(),
            consumer_kind: CONSUMER_KIND.to_owned(),
            consumer_key: INDEX_KEY.to_owned(),
            source_object_identity: identity,
            read_set_json,
            generated_by_transaction_id: None,
            created_at: String::new(),
            owning_run_id: None,
        });
    }
    control.check(GraphWorkStage::ResultAssembly)?;
    Ok(edges)
}

fn snapshot_current_with_control(
    conn: &mut Connection,
    runtime: &NirChronicleIndexRuntime,
    snapshot: &GraphIndexBuildSnapshot,
    control: &mut dyn GraphWorkControl,
) -> Result<bool> {
    if !runtime.native_build_is_current(conn, snapshot.runtime_owner, snapshot.runtime_epoch)? {
        return Ok(false);
    }
    let Some(epoch) = get_current_epoch(conn, &snapshot.project)? else {
        return Ok(false);
    };
    if epoch.id != snapshot.semantic_epoch {
        return Ok(false);
    }
    let prior = match read_with_control(conn, &snapshot.project, control)? {
        BindingRead::Missing => None,
        BindingRead::Registered(binding) => Some(binding),
        BindingRead::Reserved => return Ok(false),
    };
    if prior != snapshot.prior {
        return Ok(false);
    }
    let source = read_eligibility_source_for_native_build(
        conn,
        &snapshot.project,
        runtime,
        snapshot.runtime_owner,
        snapshot.runtime_epoch,
        control,
    )?;
    Ok(source == snapshot.source
        && input_edges_with_control(&snapshot.project, &source, control)? == snapshot.edges)
}

fn ensure_snapshot_edges_are_sealed_with_control(
    snapshot: &GraphIndexBuildSnapshot,
    control: &mut dyn GraphWorkControl,
) -> Result<()> {
    ensure!(
        input_edges_with_control(&snapshot.project, &snapshot.source, control)? == snapshot.edges,
        "NIR1_GRAPH_SNAPSHOT_EDGES_MISMATCH"
    );
    Ok(())
}

/// Publish a sealed Graph snapshot in a caller-owned write transaction.
// NARRATIVE_DEPENDENCY_PRODUCER: nir1-reviewed-entity-relation-v1
pub fn publish_nir1_entity_relation_index_in_tx(
    conn: &mut Connection,
    runtime: &NirChronicleIndexRuntime,
    snapshot: GraphIndexBuildSnapshot,
) -> Result<StoredBinding> {
    let mut control = ForegroundValidationControl;
    with_graph_no_wait(conn, |conn| {
        publish_nir1_entity_relation_index_in_tx_inner(conn, runtime, snapshot, &mut control)
    })
}

/// Owned-control publication for the gated maintenance route and the
/// capacity diagnostics. The caller owns the write transaction, the no-wait
/// connection scope and the finalization grant; this writer is unchanged.
pub(crate) fn publish_nir1_entity_relation_index_in_tx_with_control(
    conn: &mut Connection,
    runtime: &NirChronicleIndexRuntime,
    snapshot: GraphIndexBuildSnapshot,
    control: &mut dyn GraphWorkControl,
) -> Result<StoredBinding> {
    publish_nir1_entity_relation_index_in_tx_inner(conn, runtime, snapshot, control)
}

/// Recheck a complete registration after a workspace reopen using the new
/// runtime's caller-owned transaction. This keeps cold-reopen validation under
/// the same cancellation and foreground-preemption owner as build/publish.
///
/// Used by the gated maintenance route (closed until PUB-G) and the capacity
/// diagnostics. No query or renderer path reaches it.
pub(crate) fn cold_reopen_graph_index_with_control(
    conn: &mut Connection,
    project: &str,
    control: &mut dyn GraphWorkControl,
) -> Result<bool> {
    control.check(GraphWorkStage::ColdReopen)?;
    is_complete_registered_with_control(conn, project, INDEX_KEY, control)
}

fn publish_nir1_entity_relation_index_in_tx_inner(
    conn: &mut Connection,
    runtime: &NirChronicleIndexRuntime,
    snapshot: GraphIndexBuildSnapshot,
    control: &mut dyn GraphWorkControl,
) -> Result<StoredBinding> {
    let budget = Arc::clone(&snapshot.capacity);
    with_capacity_scope(conn, Some(budget), control, |conn, _, control| {
        ensure!(
            !conn.is_autocommit(),
            "NIR1 Graph publication requires a write transaction"
        );
        // This is deliberately before the first D1/V1/metadata write. The
        // snapshot is opaque in production, and the exact deterministic edge
        // set is recomputed from its sealed roster so partial, extra, or
        // field-tampered input cannot advance a generation.
        control.check(GraphWorkStage::Publish)?;
        ensure_snapshot_edges_are_sealed_with_control(&snapshot, control)?;
        ensure!(
            snapshot_current_with_control(conn, runtime, &snapshot, control)?,
            "NIR1_GRAPH_SNAPSHOT_STALE"
        );
        let generation = snapshot
            .prior
            .as_ref()
            .map_or(0, |binding| binding.generation)
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("NIR1 Graph generation exhausted"))?;
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let mut declarations = Vec::with_capacity(snapshot.edges.len());
        for edge in &snapshot.edges {
            control.check(GraphWorkStage::D1)?;
            declarations.push(DependencyDeclaration {
                source_object_identity: edge.source_object_identity.clone(),
                role: DependencyRole::RankingOnly,
                selector: DependencySelector::WholeSource,
            });
        }
        let d1 = write_dependency_declaration_set_in_tx(
            conn,
            DependencyDeclarationSetRequest {
                project_id: snapshot.project.clone(),
                consumer_kind: CONSUMER_KIND.to_owned(),
                consumer_key: INDEX_KEY.to_owned(),
                producer_id: PRODUCER_ID.to_owned(),
                producer_generation: generation,
                expected_head_version: snapshot
                    .prior
                    .as_ref()
                    .map_or(0, |binding| binding.head_version),
                declarations,
                created_at: now.clone(),
            },
        )?;
        control.check(GraphWorkStage::Edge)?;
        delete_edges_for_consumer_in_tx(conn, &snapshot.project, CONSUMER_KIND, INDEX_KEY)?;
        for edge in &snapshot.edges {
            control.check(GraphWorkStage::Edge)?;
            record_dependency_edge_in_tx(
                conn,
                &snapshot.project,
                CONSUMER_KIND,
                INDEX_KEY,
                &edge.source_object_identity,
                &edge.read_set_json,
                None,
                None,
                &now,
            )?;
        }
        control.check(GraphWorkStage::Publish)?;
        conn.execute(
        "INSERT INTO narrative_semantic_index_metadata
            (project_id,index_key,generation,built_at,source_digest,dependency_set_digest,dirty_cache_flag,producer_id,producer_version)
         VALUES (?1,?2,?3,?4,?5,?6,0,?7,?8)
         ON CONFLICT(project_id,index_key) DO UPDATE SET
            generation=excluded.generation,built_at=excluded.built_at,
            source_digest=excluded.source_digest,dependency_set_digest=excluded.dependency_set_digest,
            dirty_cache_flag=1,producer_id=excluded.producer_id,producer_version=excluded.producer_version",
        params![
            snapshot.project,
            INDEX_KEY,
            generation,
            now,
            snapshot.source.digest,
            d1.dependency_set_digest,
            PRODUCER_ID,
            PRODUCER_VERSION,
        ],
    )?;

        // The write transaction still owns the snapshot. Re-read the qualified
        // roster immediately before Freshness publication; any mismatch aborts
        // the caller's transaction and therefore cannot leave a partial proof.
        control.check(GraphWorkStage::Publish)?;
        ensure!(
            runtime.native_build_is_current(
                conn,
                snapshot.runtime_owner,
                snapshot.runtime_epoch
            )? && get_current_epoch(conn, &snapshot.project)?
                .is_some_and(|epoch| epoch.id == snapshot.semantic_epoch)
                && read_eligibility_source_for_native_build(
                    conn,
                    &snapshot.project,
                    runtime,
                    snapshot.runtime_owner,
                    snapshot.runtime_epoch,
                    control,
                )? == snapshot.source,
            "NIR1_GRAPH_SNAPSHOT_CHANGED_DURING_PUBLISH"
        );
        let edges = find_edges_by_consumer(conn, &snapshot.project, CONSUMER_KIND, INDEX_KEY)?;
        let mut observations = Vec::with_capacity(edges.len());
        for edge in &edges {
            control.check(GraphWorkStage::Edge)?;
            observations.push((
                edge.id.clone(),
                evaluate_graph_edge(conn, &snapshot.project, edge)?,
            ));
        }
        ensure!(
            observations.iter().all(|(_, observation)| {
                observation.freshness == EvidenceFreshness::Fresh
                    && observation.build_action == BuildAction::None
                    && observation.reason_code.is_none()
            }),
            "NIR1_GRAPH_SOURCE_CHANGED_DURING_PUBLISH"
        );
        let freshness_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        control.check(GraphWorkStage::Publish)?;
        publish_complete_runless_graph_freshness_in_tx(
            conn,
            &snapshot.project,
            CONSUMER_KIND,
            INDEX_KEY,
            &observations,
            &snapshot.semantic_epoch,
            &freshness_at,
        )?;
        conn.execute(
            "UPDATE narrative_semantic_index_metadata
            SET dirty_cache_flag=0
          WHERE project_id=?1 AND index_key=?2 AND generation=?3",
            params![snapshot.project, INDEX_KEY, generation],
        )?;
        control.check(GraphWorkStage::Publish)?;
        let final_read = read_with_control(conn, &snapshot.project, control)?;
        match final_read {
            BindingRead::Registered(binding)
                if binding.generation == generation && !binding.dirty =>
            {
                Ok(binding)
            }
            other => anyhow::bail!("NIR1_GRAPH_PUBLISHED_BINDING_INCOHERENT: {other:?}"),
        }
    })
}

fn evaluate_graph_edge(
    conn: &Connection,
    project: &str,
    edge: &DependencyEdge,
) -> Result<EdgeObservation> {
    let stored = serde_json::from_str::<Vec<String>>(&edge.read_set_json)?;
    ensure!(stored.len() == 1, "NIR1_GRAPH_V1_READ_SET_INVALID");
    let current = if edge.source_object_identity == source_key(project) {
        Some(stored[0].clone())
    } else {
        super::nir1_entity_relation::typed_source_token_for_incremental(
            conn,
            project,
            &edge.source_object_identity,
        )?
    };
    Ok(evaluate_edge(&EdgeComparisonInput {
        stored_revision_token: Some(stored[0].clone()),
        current_revision_token: current.clone(),
        current_source_exists: current.is_some(),
        comparison_available: current.is_some(),
        ..EdgeComparisonInput::default()
    }))
}

#[cfg(all(test, feature = "nir1-material-diagnostics"))]
#[path = "nir1_capacity_boundary_tests.rs"]
mod capacity_boundaries;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persisted_revision_components_are_guarded_independently() {
        assert!(persisted_revision_components_within_limit(
            REVISION_INPUT_BYTE_LIMIT,
            REVISION_INPUT_BYTE_LIMIT,
        ));
        assert!(!persisted_revision_components_within_limit(
            REVISION_INPUT_BYTE_LIMIT + 1,
            0,
        ));
        assert!(!persisted_revision_components_within_limit(
            0,
            REVISION_INPUT_BYTE_LIMIT + 1,
        ));
    }

    /// The smallest schema `read_revision_input_stats` reads: one typed
    /// review Run and ProposalSet of `project-1`, and no proposal yet.
    fn stats_connection() -> Result<Connection> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE narrative_proposal_revisions (
                 id TEXT, proposal_id TEXT, payload_json TEXT,
                 reconciliation_envelope_json TEXT, origin_kind TEXT,
                 reconciliation_envelope_digest TEXT, created_at TEXT
             );
             CREATE TABLE narrative_proposals (
                 id TEXT, proposal_set_id TEXT, current_revision_id TEXT, status TEXT
             );
             CREATE TABLE narrative_proposal_sets (
                 id TEXT, run_id TEXT, project_id TEXT, set_kind TEXT
             );
             CREATE TABLE narrative_extraction_runs (
                 id TEXT, project_id TEXT, surface_path_id TEXT
             );
             CREATE TABLE narrative_proposal_decisions (
                 id TEXT, proposal_id TEXT, revision_id TEXT, decision TEXT,
                 decision_json TEXT, created_at TEXT, created_by TEXT, actor_kind TEXT,
                 actor_id TEXT, authority_scope TEXT, override_field_paths_json TEXT
             );",
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_runs VALUES ('run-1', 'project-1', ?1)",
            [crate::narrative_extraction::nir1_entity_relation::NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_sets VALUES ('set-1', 'run-1', 'project-1', ?1)",
            [crate::narrative_extraction::nir1_entity_relation::NIR1_ENTITY_RELATION_SET_KIND],
        )?;
        Ok(conn)
    }

    /// One current Revision of `project-1` with the given proposal status and
    /// Decisions (`(verdict, created_at)`, in insertion order). `column` is
    /// stored as `bytes` filler characters; the other document is `{}`.
    fn insert_stats_revision(
        conn: &Connection,
        status: &str,
        decisions: &[(&str, &str)],
        column: &str,
        bytes: usize,
    ) -> Result<()> {
        conn.execute(
            "INSERT INTO narrative_proposals VALUES ('proposal-1', 'set-1', 'revision-1', ?1)",
            [status],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
             VALUES ('revision-1', 'proposal-1', '{}', '{}', 'human', 'digest', 'now')",
            [],
        )?;
        conn.execute(
            &format!("UPDATE narrative_proposal_revisions SET {column} = printf('%.*c', ?1, 'x')"),
            [i64::try_from(bytes)?],
        )?;
        for (index, (verdict, created_at)) in decisions.iter().enumerate() {
            conn.execute(
                "INSERT INTO narrative_proposal_decisions
                 VALUES (?1, 'proposal-1', 'revision-1', ?2, '{}', ?3, 'test', 'human',
                         'electron:human-review', 'human-review', '[]')",
                params![format!("decision-{index}"), verdict, created_at],
            )?;
        }
        Ok(())
    }

    // B-GUARD: an oversized stored component refuses the whole build only
    // when the roster has to account for the Revision, that is when it is
    // approved. A draft, a rejection or a hold can never be qualified, so it
    // is skipped before any of its bytes is parsed and the build goes on.
    // Either way its stored bytes were charged to the whole-set Source input.
    #[test]
    fn oversized_component_refuses_the_build_only_for_an_approved_revision() -> Result<()> {
        use crate::narrative_extraction::source_revision::is_validation_capacity_exceeded;

        const T1: &str = "2026-10-14T00:00:00.001Z";
        const T2: &str = "2026-10-14T00:00:00.002Z";
        // (case, proposal status, Decisions, approved)
        type Case<'a> = (&'a str, &'a str, &'a [(&'a str, &'a str)], bool);
        let cases: [Case<'_>; 9] = [
            ("approved", "approved", &[("approved", T1)], true),
            ("approved status alone", "approved", &[], true),
            (
                "approving Decision alone",
                "unreviewed",
                &[("approved", T1)],
                true,
            ),
            ("draft", "unreviewed", &[], false),
            ("rejected", "rejected", &[("rejected", T1)], false),
            (
                "approval cancelled",
                "rejected",
                &[("approved", T1), ("rejected", T2)],
                false,
            ),
            ("held", "held", &[("held", T1)], false),
            ("deferred", "deferred", &[("deferred", T1)], false),
            ("unknown status", "accepted", &[], false),
        ];
        for column in ["payload_json", "reconciliation_envelope_json"] {
            for (name, status, decisions, approved) in cases {
                let conn = stats_connection()?;
                insert_stats_revision(
                    &conn,
                    status,
                    decisions,
                    column,
                    REVISION_INPUT_BYTE_LIMIT + 1,
                )?;
                let mut capacity = SourceCapacity::default();
                let result = read_revision_input_stats(
                    &conn,
                    "project-1",
                    "revision-1",
                    None,
                    &mut capacity,
                    &mut RevisionStatements::new(&conn),
                );
                if approved {
                    let error = result
                        .err()
                        .unwrap_or_else(|| panic!("{name}/{column}: must refuse the build"));
                    assert!(
                        is_validation_capacity_exceeded(&error),
                        "{name}/{column}: {error:#}"
                    );
                    assert!(
                        format!("{error:#}").contains(&format!(
                            "NIR1_GRAPH_CAPACITY_EXCEEDED: persisted-revision-component-bytes exceeds {REVISION_INPUT_BYTE_LIMIT}"
                        )),
                        "{name}/{column}: {error:#}"
                    );
                } else {
                    assert!(
                        result?.is_none(),
                        "{name}/{column}: an unapproved Revision is skipped, not refused"
                    );
                }
                assert!(
                    capacity.input_bytes > REVISION_INPUT_BYTE_LIMIT,
                    "{name}/{column}: the stored bytes count toward the whole set either way"
                );
            }
        }
        Ok(())
    }

    #[test]
    fn component_exactly_at_the_limit_is_inside_the_guard_whatever_the_approval() -> Result<()> {
        for column in ["payload_json", "reconciliation_envelope_json"] {
            for (status, decisions) in [
                ("approved", &[("approved", "2026-10-14T00:00:00.001Z")][..]),
                ("unreviewed", &[][..]),
            ] {
                let conn = stats_connection()?;
                insert_stats_revision(&conn, status, decisions, column, REVISION_INPUT_BYTE_LIMIT)?;
                let stats = read_revision_input_stats(
                    &conn,
                    "project-1",
                    "revision-1",
                    None,
                    &mut SourceCapacity::default(),
                    &mut RevisionStatements::new(&conn),
                )?;
                assert!(
                    stats.is_some(),
                    "{status}/{column}: N bytes must stay inside the component guard"
                );
            }
        }
        Ok(())
    }

    #[test]
    fn revision_input_stats_use_jsonb_for_arrays_and_preserve_string_counts() -> Result<()> {
        let conn = stats_connection()?;

        for (revision_id, proposal_id, payload, expected_records) in [
            (
                "array",
                "proposal-array",
                r#"{"bundle":{"entities":[{"evidence":[1,2]},{"evidence":[]}],"relations":[]}}"#,
                4,
            ),
            (
                "string-array",
                "proposal-string-array",
                r#"{"bundle":{"entities":"[1,2]"}}"#,
                2,
            ),
        ] {
            conn.execute(
                "INSERT INTO narrative_proposals VALUES (?1, 'set-1', ?2, 'accepted')",
                params![proposal_id, revision_id],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposal_revisions
                 VALUES (?1, ?2, ?3, '{}', 'human', 'digest', 'now')",
                params![revision_id, proposal_id, payload],
            )?;
            let stats = read_revision_input_stats(
                &conn,
                "project-1",
                revision_id,
                None,
                &mut SourceCapacity::default(),
                &mut RevisionStatements::new(&conn),
            )?
            .expect("revision is in scope");
            assert_eq!(stats.material_records, expected_records);
        }

        Ok(())
    }

    // X1-3: the scope term of the record admission is one projection row per
    // distinct anchor Scene (`scene:<id>` and `reading:<id>` name the same
    // anchor), not a fixed 1. 512 stays the limit.
    #[test]
    fn revision_record_admission_counts_one_scope_row_per_distinct_anchor() -> Result<()> {
        let conn = stats_connection()?;
        let payload = |entities: usize, anchors: usize| -> String {
            let items: Vec<String> = (0..entities)
                .map(|index| {
                    let anchor = index % anchors;
                    let prefix = if index % 2 == 0 { "scene" } else { "reading" };
                    format!(
                        r#"{{"entityId":"e{index}","scope":{{"reading":{{"kind":"exact","value":"{prefix}:s{anchor}"}}}}}}"#
                    )
                })
                .collect();
            format!(r#"{{"bundle":{{"entities":[{}],"relations":[]}}}}"#, items.join(","))
        };
        // (case, entities, distinct anchors, admitted)
        for (name, entities, anchors, admitted) in [
            ("one anchor", 511, 1, true),
            ("one anchor over", 512, 1, false),
            ("256 entities with 256 anchors", 256, 256, true),
            ("257 entities with 257 anchors", 257, 257, false),
            ("257 entities with 255 anchors", 257, 255, true),
            ("512 entities with 2 anchors", 512, 2, false),
        ] {
            let revision_id = format!("revision-{name}");
            let proposal_id = format!("proposal-{name}");
            conn.execute(
                "INSERT INTO narrative_proposals VALUES (?1, 'set-1', ?2, 'accepted')",
                params![proposal_id, revision_id],
            )?;
            conn.execute(
                "INSERT INTO narrative_proposal_revisions
                 VALUES (?1, ?2, ?3, '{}', 'human', 'digest', 'now')",
                params![revision_id, proposal_id, payload(entities, anchors)],
            )?;
            let stats = read_revision_input_stats(
                &conn,
                "project-1",
                &revision_id,
                None,
                &mut SourceCapacity::default(),
                &mut RevisionStatements::new(&conn),
            )?;
            assert_eq!(stats.is_some(), admitted, "{name}");
        }
        Ok(())
    }

    // CQ-LIM DR-CQL-13: the Entity statement of the source-basis preflight
    // extracts each Entity's scalars once. A NOT MATERIALIZED `entity_items`
    // copied the Entity subtree into Q at every use site of the anchor key.
    #[test]
    fn source_basis_preflight_materializes_the_entity_items_once() -> Result<()> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE narrative_proposal_revisions (id TEXT, payload_json TEXT);
             CREATE TABLE narrative_revision_source_basis (
                 revision_id TEXT, source_kind TEXT, source_key TEXT, revision_token TEXT
             );",
        )?;
        let mut statement = conn.prepare(&format!(
            "EXPLAIN QUERY PLAN {SOURCE_BASIS_ENTITY_PREFLIGHT_SQL}"
        ))?;
        let plan = statement
            .query_map(params!["revision-1"], |row| row.get::<_, String>(3))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        assert!(
            plan.iter().any(|line| line == "MATERIALIZE entity_items"),
            "{plan:#?}"
        );
        Ok(())
    }

    #[test]
    fn source_basis_preflight_keeps_guarded_json_array_semantics() -> Result<()> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE narrative_proposal_revisions (
                 id TEXT, proposal_id TEXT, payload_json TEXT
             );
             CREATE TABLE narrative_proposals (
                 id TEXT, proposal_set_id TEXT
             );
             CREATE TABLE narrative_proposal_sets (
                 id TEXT, run_id TEXT, project_id TEXT, set_kind TEXT
             );
             CREATE TABLE narrative_extraction_runs (
                 id TEXT, project_id TEXT, surface_path_id TEXT
             );
             CREATE TABLE narrative_revision_source_basis (
                 revision_id TEXT, source_kind TEXT, source_key TEXT, revision_token TEXT
             );",
        )?;
        conn.execute(
            "INSERT INTO narrative_extraction_runs VALUES ('run-1', 'project-1', ?1)",
            [crate::narrative_extraction::nir1_entity_relation::NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_sets VALUES ('set-1', 'run-1', 'project-1', ?1)",
            [crate::narrative_extraction::nir1_entity_relation::NIR1_ENTITY_RELATION_SET_KIND],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposals VALUES ('proposal-1', 'set-1')",
            [],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_revisions VALUES ('revision-1', 'proposal-1', '')",
            [],
        )?;

        // A version-2 basis binds one Scene Scope projection row per distinct
        // anchor Scene; a version-1 basis (`project-scope-authority`) is not
        // read as a project token.
        let projection = (
            "scene-scope-projection-v1",
            "project:scene-scope-projection:scene-1",
            "scope-token",
        );
        let entity = |id: &str, token: &str, reading: &str| {
            format!(
                r#"{{"entityId":"{id}","sourceToken":"{token}","scope":{{"authorityRevision":"scope-token","reading":{reading}}}}}"#
            )
        };
        let scene_one = r#"{"kind":"exact","value":"scene:scene-1"}"#;
        let reading_one = r#"{"kind":"exact","value":"reading:scene-1"}"#;
        let scene_two = r#"{"kind":"exact","value":"scene:scene-2"}"#;
        let valid_basis = [
            ("codex-entry", "codex:entity-1", "entity-token"),
            (
                "codex-relation",
                "codex-relation:relation-1",
                "relation-token",
            ),
            projection,
        ];
        let duplicate_basis = [
            ("codex-entry", "codex:entity-1", "entity-token"),
            projection,
        ];
        let entity_only_basis = [("codex-entry", "codex:entity-1", "entity-token"), projection];
        let legacy_basis = [
            ("codex-entry", "codex:entity-1", "entity-token"),
            (
                "project-scope-authority",
                "project:scope-authority:project-1",
                "scope-token",
            ),
        ];
        let mixed_basis = [
            ("codex-entry", "codex:entity-1", "entity-token"),
            projection,
            (
                "project-scope-authority",
                "project:scope-authority:project-1",
                "scope-token",
            ),
        ];
        let wrong_token_basis = [
            ("codex-entry", "codex:entity-1", "entity-token"),
            (projection.0, projection.1, "other-token"),
        ];
        let two_anchor_basis = [
            ("codex-entry", "codex:entity-1", "entity-token"),
            ("codex-entry", "codex:entity-2", "entity-token-2"),
            projection,
            (
                "scene-scope-projection-v1",
                "project:scene-scope-projection:scene-2",
                "scope-token",
            ),
        ];
        let extra_anchor_basis = [
            ("codex-entry", "codex:entity-1", "entity-token"),
            projection,
            (
                "scene-scope-projection-v1",
                "project:scene-scope-projection:scene-2",
                "scope-token",
            ),
        ];
        let no_scope_basis = [("codex-entry", "codex:entity-1", "entity-token")];
        let relation = r#""relations":[{"edgeId":"relation-1","sourceToken":"relation-token"}]"#;
        let normal = format!(
            r#"{{"bundle":{{"entities":[{}],{relation}}}}}"#,
            entity("entity-1", "entity-token", scene_one)
        );
        let reading_prefix = format!(
            r#"{{"bundle":{{"entities":[{}],"relations":[]}}}}"#,
            entity("entity-1", "entity-token", reading_one)
        );
        let two_anchors = format!(
            r#"{{"bundle":{{"entities":[{},{}],"relations":[]}}}}"#,
            entity("entity-1", "entity-token", scene_one),
            entity("entity-2", "entity-token-2", scene_two)
        );
        let any_reading = format!(
            r#"{{"bundle":{{"entities":[{}],"relations":[]}}}}"#,
            entity("entity-1", "entity-token", r#"{"kind":"any","purpose":"p"}"#)
        );
        let empty_prefix = format!(
            r#"{{"bundle":{{"entities":[{}],"relations":[]}}}}"#,
            entity(
                "entity-1",
                "entity-token",
                r#"{"kind":"exact","value":"scene:"}"#
            )
        );
        let other_prefix = format!(
            r#"{{"bundle":{{"entities":[{}],"relations":[]}}}}"#,
            entity(
                "entity-1",
                "entity-token",
                r#"{"kind":"exact","value":"note:scene-1"}"#
            )
        );
        let one_entity = format!(
            r#"{{"bundle":{{"entities":[{}],"relations":[]}}}}"#,
            entity("entity-1", "entity-token", scene_one)
        );
        let duplicate_members = format!(
            r#"{{"bundle":{{"entities":[{0},{0}],"relations":[]}}}}"#,
            entity("entity-1", "entity-token", scene_one)
        );
        type SourceBasisPreflightCase<'a> =
            (&'a str, &'a str, &'a [(&'a str, &'a str, &'a str)], bool);
        let cases: Vec<SourceBasisPreflightCase<'_>> = vec![
            ("normal arrays", &normal, &valid_basis, true),
            ("reading prefix", &reading_prefix, &entity_only_basis, true),
            ("two anchors", &two_anchors, &two_anchor_basis, true),
            ("an anchor without a projection row", &two_anchors, &entity_only_basis, false),
            ("a projection row of no anchor", &one_entity, &extra_anchor_basis, false),
            ("a projection token that differs", &one_entity, &wrong_token_basis, false),
            ("no projection row", &one_entity, &no_scope_basis, false),
            ("version-1 basis", &one_entity, &legacy_basis, false),
            ("mixed basis", &one_entity, &mixed_basis, false),
            ("Any reading", &any_reading, &entity_only_basis, false),
            ("empty Scene prefix", &empty_prefix, &entity_only_basis, false),
            ("non-Scene prefix", &other_prefix, &entity_only_basis, false),
            ("empty arrays", r#"{"bundle":{"entities":[],"relations":[]}}"#, &no_scope_basis[..0], false),
            ("missing entities", r#"{"bundle":{"relations":[]}}"#, &no_scope_basis[..0], false),
            ("missing relations", r#"{"bundle":{"entities":[]}}"#, &no_scope_basis[..0], false),
            ("null arrays", r#"{"bundle":{"entities":null,"relations":null}}"#, &no_scope_basis[..0], false),
            ("wrong array types", r#"{"bundle":{"entities":"[]","relations":{"x":1}}}"#, &no_scope_basis[..0], false),
            ("malformed root", r#"{"bundle":{"entities":["#, &no_scope_basis[..0], false),
            ("duplicate member", &duplicate_members, &duplicate_basis, false),
            ("non-object entity", r#"{"bundle":{"entities":[null],"relations":[]}}"#, &duplicate_basis, false),
            ("missing entity fields", r#"{"bundle":{"entities":[{"sourceToken":"entity-token","scope":{"authorityRevision":"scope-token"}}],"relations":[]}}"#, &duplicate_basis, false),
            ("null entity fields", r#"{"bundle":{"entities":[{"entityId":null,"sourceToken":null,"scope":{"authorityRevision":null}}],"relations":[]}}"#, &duplicate_basis, false),
            ("wrong relation field types", r#"{"bundle":{"entities":[],"relations":[{"edgeId":42,"sourceToken":"relation-token"}]}}"#, &duplicate_basis, false),
        ];

        for (name, payload, basis_rows, expected) in cases {
            conn.execute(
                "UPDATE narrative_proposal_revisions SET payload_json = ?1 WHERE id = 'revision-1'",
                [payload],
            )?;
            conn.execute(
                "DELETE FROM narrative_revision_source_basis WHERE revision_id = 'revision-1'",
                [],
            )?;
            for (source_kind, source_key, revision_token) in basis_rows {
                conn.execute(
                    "INSERT INTO narrative_revision_source_basis
                     VALUES ('revision-1', ?1, ?2, ?3)",
                    params![source_kind, source_key, revision_token],
                )?;
            }
            assert_eq!(
                preflight_revision_source_basis(
                    &conn,
                    "project-1",
                    "revision-1",
                    None,
                    &mut RevisionStatements::new(&conn)
                )?,
                expected,
                "unexpected source-basis eligibility for {name}"
            );
        }

        Ok(())
    }

    struct StopAt(GraphWorkStage);

    impl GraphWorkControl for StopAt {
        fn check(&mut self, stage: GraphWorkStage) -> Result<()> {
            if stage == self.0 {
                anyhow::bail!("NIR1_GRAPH_TEST_CANCELLED_{stage:?}");
            }
            Ok(())
        }
    }

    struct StopAfter {
        stage: GraphWorkStage,
        remaining: usize,
    }

    impl GraphWorkControl for StopAfter {
        fn check(&mut self, stage: GraphWorkStage) -> Result<()> {
            if stage == self.stage {
                if self.remaining == 0 {
                    anyhow::bail!("NIR1_GRAPH_TEST_CANCELLED_AFTER_{stage:?}");
                }
                self.remaining -= 1;
            }
            Ok(())
        }
    }

    struct OutsideScratch<'a>(&'a std::cell::Cell<bool>);

    impl GraphWorkControl for OutsideScratch<'_> {
        fn check(&mut self, _stage: GraphWorkStage) -> Result<()> {
            assert!(!self.0.get(), "control checks must remain in Q");
            Ok(())
        }
    }

    struct TypedStop(GraphWorkStage);

    impl GraphWorkControl for TypedStop {
        fn check(&mut self, stage: GraphWorkStage) -> Result<()> {
            if stage == self.0 {
                return Err(crate::narrative_extraction::source_revision::validation_terminated(
                    crate::narrative_extraction::source_revision::ValidationTerminationReason::Cancelled,
                    "typed graph cancellation",
                ));
            }
            Ok(())
        }
    }

    fn roster_entry(
        material_kind: &str,
        material_id: &str,
        source_object_identity: &str,
        revision_id: &str,
        decision_id: &str,
        source_token: &str,
    ) -> GraphObjectRosterEntry {
        GraphObjectRosterEntry {
            material_kind: material_kind.to_owned(),
            material_id: material_id.to_owned(),
            source_object_identity: source_object_identity.to_owned(),
            revision_id: revision_id.to_owned(),
            decision_id: decision_id.to_owned(),
            source_token: source_token.to_owned(),
        }
    }

    #[test]
    fn graph_source_sorts_qualified_roster_and_has_stable_digest() {
        let unsorted = vec![
            roster_entry(
                "relation",
                "r-2",
                "codex-relation:r-2",
                "revision-2",
                "decision-2",
                "token-2",
            ),
            roster_entry(
                "entity",
                "e-1",
                "codex:e-1",
                "revision-1",
                "decision-1",
                "token-1",
            ),
        ];

        let source = graph_source_from_roster("project-1", unsorted).expect("source");
        assert_eq!(source.roster[0].material_id, "e-1");
        assert_eq!(source.roster[1].material_id, "r-2");
        assert_eq!(
            source,
            graph_source_from_roster("project-1", source.roster.clone()).expect("source")
        );
        assert!(source.digest.starts_with("sha256:"));
    }

    #[test]
    fn edge_comparison_scopes_only_borrowed_set_insertions() -> Result<()> {
        let project = "project-1";
        let source = graph_source_from_roster(
            project,
            vec![roster_entry(
                "entity",
                "entity-1",
                "codex:entity-1",
                "revision-1",
                "decision-1",
                "token-1",
            )],
        )?;
        let mut input_control = NeverStopGraphWorkControl;
        let edges = input_edges_with_control(project, &source, &mut input_control)?;

        let mut ordinary_control = NeverStopGraphWorkControl;
        let mut ordinary_scope = |operation: &mut dyn FnMut()| {
            operation();
            true
        };
        assert!(edges_match_source_with_control(
            &edges,
            project,
            &source,
            &mut ordinary_control,
            &mut ordinary_scope,
        )?);

        let scratch_active = std::cell::Cell::new(false);
        let scope_count = std::cell::Cell::new(0);
        let mut control = OutsideScratch(&scratch_active);
        let mut scratch_scope = |operation: &mut dyn FnMut()| {
            assert!(
                !scratch_active.replace(true),
                "scratch scopes must not nest"
            );
            scope_count.set(scope_count.get() + 1);
            operation();
            scratch_active.set(false);
            true
        };
        assert!(edges_match_source_with_control(
            &edges,
            project,
            &source,
            &mut control,
            &mut scratch_scope,
        )?);
        assert_eq!(scope_count.get(), 4);
        assert!(!scratch_active.get());

        let mut refused_control = NeverStopGraphWorkControl;
        let mut refused_scope = |_operation: &mut dyn FnMut()| false;
        let error = edges_match_source_with_control(
            &edges,
            project,
            &source,
            &mut refused_control,
            &mut refused_scope,
        )
        .expect_err("scratch refusal must fail closed");
        assert!(error
            .to_string()
            .contains("NIR1_GRAPH_SCRATCH_SCOPE_REFUSED"));
        Ok(())
    }

    #[test]
    fn graph_source_accepts_more_than_512_and_streams_all_material_fields() {
        let roster = (0..513)
            .map(|index| {
                roster_entry(
                    "entity",
                    &format!("entity-{index}"),
                    &format!("codex:entity-{index}"),
                    "revision-1",
                    "decision-1",
                    &format!("source-token-{index}"),
                )
            })
            .collect();
        let source = graph_source_from_roster("project-1", roster).expect("source");
        assert_eq!(source.roster.len(), 513);
        let changed = source
            .roster
            .iter()
            .cloned()
            .map(|mut entry| {
                if entry.material_id == "entity-512" {
                    entry.source_object_identity = "codex:entity-changed".to_owned();
                }
                entry
            })
            .collect();
        let changed = graph_source_from_roster("project-1", changed).expect("changed source");
        assert_ne!(source.digest, changed.digest);
    }

    #[test]
    fn graph_source_rejects_duplicate_material_tuple_even_when_source_binding_differs() {
        let roster = vec![
            roster_entry(
                "evidence",
                "evidence-1",
                "codex:entity-1",
                "revision-1",
                "decision-1",
                "token-1",
            ),
            roster_entry(
                "evidence",
                "evidence-1",
                "codex:entity-1",
                "revision-1",
                "decision-1",
                "token-2",
            ),
        ];
        let error = graph_source_from_roster("project-1", roster)
            .expect_err("duplicate material tuples must fail closed")
            .to_string();
        assert!(
            error.contains("NIR1_GRAPH_ROSTER_DUPLICATE_MATERIAL"),
            "{error}"
        );
    }

    #[test]
    fn graph_work_control_cancels_streamed_digest() {
        let mut control = StopAt(GraphWorkStage::Digest);
        let error = graph_source_from_roster_with_control(
            "project-1",
            vec![roster_entry(
                "entity",
                "entity-1",
                "codex:entity-1",
                "revision-1",
                "decision-1",
                "token-1",
            )],
            &mut control,
        )
        .expect_err("digest cancellation must be terminal")
        .to_string();
        assert!(
            error.contains("NIR1_GRAPH_TEST_CANCELLED_Digest"),
            "{error}"
        );
    }

    #[test]
    fn graph_work_control_cancels_long_serialization_and_hash() {
        let roster = (0..1024)
            .map(|index| {
                roster_entry(
                    "entity",
                    &format!("entity-{index}"),
                    &format!("codex:entity-{index}"),
                    "revision-1",
                    "decision-1",
                    &format!("source-token-{index}"),
                )
            })
            .collect::<Vec<_>>();
        let source = GraphEligibilitySource {
            digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                .to_owned(),
            roster: roster.clone(),
        };
        let snapshot = GraphIndexBuildSnapshot {
            project: "project-1".to_owned(),
            semantic_epoch: "epoch-1".to_owned(),
            source,
            prior: None,
            edges: Vec::new(),
            runtime_owner: 0,
            runtime_epoch: 0,
            capacity: CapacityBudget::supported(),
        };
        let mut serialization_control = StopAfter {
            stage: GraphWorkStage::Serialization,
            remaining: 4,
        };
        let serialization_error = snapshot
            .capacity_shape_with_control(&mut serialization_control)
            .expect_err("long JSON serialization must remain cancellable")
            .to_string();
        assert!(serialization_error.contains("NIR1_GRAPH_TEST_CANCELLED_AFTER_Serialization"));

        let mut digest_control = StopAfter {
            stage: GraphWorkStage::Digest,
            remaining: 12,
        };
        let digest_error =
            graph_source_from_roster_with_control("project-1", roster, &mut digest_control)
                .expect_err("long digest serialization must remain cancellable")
                .to_string();
        assert!(digest_error.contains("NIR1_GRAPH_TEST_CANCELLED_AFTER_Digest"));
    }

    #[test]
    fn counting_json_writer_preserves_typed_termination() {
        let values = vec![roster_entry(
            "entity",
            "entity-1",
            "codex:entity-1",
            "revision-1",
            "decision-1",
            "token-1",
        )];
        let mut control = TypedStop(GraphWorkStage::Serialization);
        let error = serialized_json_array_len_with_control(&values, &mut control)
            .expect_err("writer cancellation must remain typed");
        assert!(crate::narrative_extraction::source_revision::is_validation_terminated(&error));
    }

    #[test]
    fn input_edges_group_evidence_by_existing_source_identity() -> Result<()> {
        let source = GraphEligibilitySource {
            digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                .into(),
            roster: vec![
                roster_entry(
                    "entity",
                    "entity-1",
                    "codex:entity-1",
                    "revision-1",
                    "decision-1",
                    "token-1",
                ),
                roster_entry(
                    "evidence",
                    "evidence-1",
                    "codex:entity-1",
                    "revision-1",
                    "decision-1",
                    "token-1",
                ),
            ],
        };
        let edges = input_edges("project-1", &source)?;
        assert_eq!(edges.len(), 2);
        assert!(edges
            .iter()
            .all(|edge| !edge.source_object_identity.starts_with("codex-evidence:")));
        let entity_edge = edges
            .iter()
            .find(|edge| edge.source_object_identity == "codex:entity-1")
            .expect("entity source edge");
        assert_eq!(entity_edge.read_set_json, "[\"token-1\"]");
        Ok(())
    }

    #[test]
    fn graph_sql_cancellation_clears_the_progress_handler_without_a_build_budget() -> Result<()> {
        let mut connection = Connection::open_in_memory()?;
        let query = "WITH RECURSIVE sequence(value) AS (
                         SELECT 1
                         UNION ALL
                         SELECT value + 1 FROM sequence WHERE value < 1000000
                     )
                     SELECT sum(value) FROM sequence";
        with_graph_sql_cancellation(&mut connection, None, |connection| {
            connection
                .query_row(query, [], |row| row.get::<_, i64>(0))
                .map(|sum| assert_eq!(sum, 500_000_500_000))
                .map_err(Into::into)
        })?;

        let cancellation_epoch = Arc::new(AtomicU64::new(2));
        let cancellation_error =
            with_graph_sql_cancellation(&mut connection, Some((&cancellation_epoch, 1)), |connection| {
                connection
                    .query_row(query, [], |row| row.get::<_, i64>(0))
                    .map(|_| ())
                    .map_err(Into::into)
            })
            .expect_err("the cancellation epoch must interrupt the recursive query")
            .to_string();
        assert!(
            cancellation_error.contains("NIR1_GRAPH_ROSTER_CANCELLED"),
            "{cancellation_error}"
        );
        let reusable: i64 = connection.query_row("SELECT 1", [], |row| row.get(0))?;
        assert_eq!(reusable, 1);
        Ok(())
    }

    #[test]
    fn graph_no_wait_restores_busy_timeout_after_locked_write() -> Result<()> {
        let path = std::env::temp_dir().join(format!(
            "grimodex-nir1-graph-no-wait-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let result = (|| -> Result<()> {
            let mut primary = Connection::open(&path)?;
            let locker = Connection::open(&path)?;
            primary.busy_timeout(Duration::from_millis(5_000))?;
            primary.execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE graph_no_wait_test (id INTEGER PRIMARY KEY, value TEXT);",
            )?;
            locker.execute_batch("BEGIN EXCLUSIVE;")?;

            let started = std::time::Instant::now();
            let error = with_graph_no_wait(&mut primary, |primary| {
                primary
                    .execute(
                        "INSERT INTO graph_no_wait_test (value) VALUES ('blocked')",
                        [],
                    )
                    .map(|_| ())
                    .map_err(Into::into)
            })
            .expect_err("Graph publication must fail immediately on an incompatible lock")
            .to_string();
            assert!(started.elapsed() < Duration::from_secs(1), "{error}");
            assert!(error.contains("locked"), "{error}");
            let timeout_ms: i64 =
                primary.pragma_query_value(None, "busy_timeout", |row| row.get(0))?;
            assert_eq!(timeout_ms, 5_000);

            locker.execute_batch("ROLLBACK;")?;
            primary.execute(
                "INSERT INTO graph_no_wait_test (value) VALUES ('reusable')",
                [],
            )?;
            let count: i64 =
                primary.query_row("SELECT COUNT(*) FROM graph_no_wait_test", [], |row| {
                    row.get(0)
                })?;
            assert_eq!(count, 1);
            Ok(())
        })();
        for suffix in ["", "-wal", "-shm"] {
            let mut candidate = path.as_os_str().to_owned();
            candidate.push(suffix);
            let _ = std::fs::remove_file(std::path::PathBuf::from(candidate));
        }
        result
    }

    // U6 safe failure: every stored component of the one approved candidate is
    // exactly at its 6 MiB limit, but the whole-set 16 MiB scan budget is
    // exhausted. The candidate is approved on purpose. The component guard
    // refuses only a Revision that the roster has to hold (B-GUARD), so only an
    // approved candidate puts the exact limit in play, in the control and in
    // the refusal alike. The last part takes the approval away and shows that
    // an unapproved candidate one byte over is skipped, yet still counted.
    #[test]
    fn whole_set_input_limit_refuses_without_replacing_the_sealed_generation() -> Result<()> {
        use crate::narrative_extraction::incremental_freshness::run_incremental_freshness_cycle;
        use crate::narrative_extraction::nir1_entity_relation::{
            create_nir1_entity_relation_revision,
            tests::{approve_typed_revision, request, seed_run_and_catalog},
        };
        use crate::narrative_extraction::source_revision::is_validation_capacity_exceeded;

        const PROJECT: &str = "default-project";
        const STORED_TABLES: &[&str] = &[
            "narrative_semantic_index_metadata",
            "narrative_dependency_declaration_heads",
            "narrative_dependency_declaration_sets",
            "narrative_dependency_declaration_entries",
            "narrative_consumer_freshness",
            "narrative_projection_freshness",
            "narrative_nir1_chronicle_vectors",
        ];
        fn stored_rows(conn: &Connection) -> Result<Vec<String>> {
            let mut rows = Vec::new();
            for table in STORED_TABLES {
                let mut statement =
                    conn.prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))?;
                let columns = statement.column_count();
                let mut cursor = statement.query([])?;
                while let Some(row) = cursor.next()? {
                    let values = (0..columns)
                        .map(|index| row.get::<_, rusqlite::types::Value>(index))
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    rows.push(format!("{table}:{values:?}"));
                }
            }
            Ok(rows)
        }
        fn padded_json(prefix: &str, bytes: usize) -> String {
            let padding = bytes - prefix.len() - "\"}".len();
            format!("{prefix}{}\"}}", "x".repeat(padding))
        }

        let directory = std::env::temp_dir().join(format!("nir1-u6-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory)?;
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(directory.clone());
        let db = crate::Database::new(&directory.join("grimodex.db"))?;
        db.migrate()?;
        seed_run_and_catalog(&db)?;
        run_incremental_freshness_cycle(&db)?;
        let created = create_nir1_entity_relation_revision(&db, request(&db))?;
        approve_typed_revision(&db, "nir1-run", &created)?;
        let authority =
            crate::state::WorkspaceAuthority::from_database_for_test(db, directory.clone())?;
        let runtime = authority.nir_chronicle_index_runtime();
        let snapshot = authority
            .with_read_transaction(|conn| prepare_graph_index_build(conn, runtime, PROJECT))?;
        authority.with_conn_mut(|conn| {
            let mut tx = crate::scoped_tx::ScopedTransaction::begin(conn)?;
            publish_nir1_entity_relation_index_in_tx(&mut tx, runtime, snapshot)?;
            tx.commit()?;
            Ok(())
        })?;
        let sealed = authority.with_read_transaction(|conn| {
            ensure!(is_registered(conn, PROJECT, INDEX_KEY)?);
            Ok((read(conn, PROJECT)?, stored_rows(conn)?))
        })?;
        assert!(matches!(sealed.0, BindingRead::Registered(_)));

        // One unrelated candidate whose payload and envelope are each exactly
        // at REVISION_INPUT_BYTE_LIMIT, on an approved proposal so that the
        // component guard applies to it. JSON validity is irrelevant: the
        // scalar length gate runs before any JSON function. It has no Source
        // basis, so past the guard the build skips it as ineligible and it
        // never reaches the A2 reader.
        let revision_id = "u6-whole-set-revision";
        authority.with_conn(|conn| {
            let proposal_set: String = conn.query_row(
                "SELECT proposal.proposal_set_id FROM narrative_proposal_revisions revision
                   JOIN narrative_proposals proposal ON proposal.id=revision.proposal_id
                  WHERE revision.id=?1",
                [created["revisionId"].as_str().unwrap()],
                |row| row.get(0),
            )?;
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO narrative_proposals
                    (id, proposal_set_id, proposal_key, kind, status, payload_json,
                     current_revision_id, created_at, updated_at)
                 VALUES ('u6-whole-set-proposal', ?1, 'u6', 'u6', 'approved', '{}', ?2,
                         '2026-09-22T00:00:00Z', '2026-09-22T00:00:00Z')",
                params![proposal_set, revision_id],
            )?;
            tx.execute(
                "INSERT INTO narrative_proposal_revisions
                    (id, proposal_id, revision_number, payload_json,
                     reconciliation_envelope_json, created_at, created_by)
                 VALUES (?1, 'u6-whole-set-proposal', 1, ?2, ?3, '2026-09-22T00:00:00Z', 'u6')",
                params![
                    revision_id,
                    padded_json(
                        r#"{"bundle":{"entities":[],"relations":[]},"padding":""#,
                        REVISION_INPUT_BYTE_LIMIT
                    ),
                    padded_json(r#"{"padding":""#, REVISION_INPUT_BYTE_LIMIT),
                ],
            )?;
            tx.commit()?;
            Ok(())
        })?;
        let stored_bytes = |conn: &Connection| -> Result<(i64, i64)> {
            Ok(conn.query_row(
                "SELECT octet_length(payload_json), octet_length(reconciliation_envelope_json)
                   FROM narrative_proposal_revisions WHERE id=?1",
                [revision_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        };
        let at_limit = (
            REVISION_INPUT_BYTE_LIMIT as i64,
            REVISION_INPUT_BYTE_LIMIT as i64,
        );
        // The whole set refuses the build as a typed capacity failure, and the
        // component guard is not the bound that spoke.
        let assert_whole_set_refusal = || {
            let error = authority
                .with_read_transaction(|conn| prepare_graph_index_build(conn, runtime, PROJECT))
                .err()
                .expect("whole-set input over 16 MiB must refuse the build");
            assert!(is_validation_capacity_exceeded(&error), "{error:#}");
            let text = format!("{error:#}");
            assert!(
                text.contains(&format!(
                    "input-bytes exceeds {}",
                    nir1_capacity::INPUT_BYTES
                )),
                "{text}"
            );
            assert!(
                !text.contains("persisted-revision-component-bytes"),
                "{text}"
            );
        };
        // No partial generation reached storage; the old sealed binding and
        // every stored Graph surface are byte-identical and still registered.
        let assert_sealed_intact = || {
            authority.with_read_transaction(|conn| {
                ensure!(is_registered(conn, PROJECT, INDEX_KEY)?);
                assert_eq!(read(conn, PROJECT)?, sealed.0);
                assert_eq!(stored_rows(conn)?, sealed.1);
                Ok(())
            })
        };

        // Control: 12 MiB of components is still inside the 16 MiB whole set.
        // The candidate is approved and each component is exactly at the
        // limit, so the component guard has to let N bytes through. A guard
        // that refused the limit itself (`<` for `<=`) would fail this build
        // with persisted-revision-component-bytes. Past the guard the
        // candidate is skipped as ineligible.
        authority.with_read_transaction(|conn| {
            assert_eq!(stored_bytes(conn)?, at_limit);
            prepare_graph_index_build(conn, runtime, PROJECT).map(drop)
        })?;

        // A 5 MiB Decision for the same Revision pushes only the sum over:
        // payload and envelope are still exactly at the limit, so the whole set
        // is the only bound that refuses.
        authority.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_proposal_decisions
                    (id, proposal_id, revision_id, decision, decision_json, created_at, created_by)
                 VALUES ('u6-whole-set-decision', 'u6-whole-set-proposal', ?1, 'approved', ?2,
                         '2026-09-22T00:00:00Z', 'u6')",
                params![revision_id, padded_json(r#"{"padding":""#, 5 * 1024 * 1024)],
            )?;
            Ok(())
        })?;
        authority.with_read_transaction(|conn| {
            assert_eq!(stored_bytes(conn)?, at_limit);
            Ok(())
        })?;
        assert_whole_set_refusal();
        assert_sealed_intact()?;

        // B-GUARD: take the approval away from the same candidate (the
        // proposal and its Decision both say rejected) and put its payload one
        // byte over the component limit. The roster can never hold a Revision
        // that is not approved, so the component guard has nothing to refuse.
        // The candidate's bytes are still counted: the 5 MiB Decision pushes
        // the sum over the whole set just as before.
        authority.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposals SET status = 'rejected'
                  WHERE id = 'u6-whole-set-proposal'",
                [],
            )?;
            conn.execute(
                "UPDATE narrative_proposal_decisions SET decision = 'rejected'
                  WHERE id = 'u6-whole-set-decision'",
                [],
            )?;
            conn.execute(
                "UPDATE narrative_proposal_revisions SET payload_json = payload_json || ' '
                  WHERE id = ?1",
                [revision_id],
            )?;
            Ok(())
        })?;
        authority.with_read_transaction(|conn| {
            assert_eq!(stored_bytes(conn)?.0, REVISION_INPUT_BYTE_LIMIT as i64 + 1);
            Ok(())
        })?;
        assert_whole_set_refusal();

        // Shrinking only the Decision brings the sum back inside the whole
        // set, and the build goes on: the oversized payload is skipped, not
        // refused.
        authority.with_conn(|conn| {
            conn.execute(
                "UPDATE narrative_proposal_decisions SET decision_json = '{}'
                  WHERE id = 'u6-whole-set-decision'",
                [],
            )?;
            Ok(())
        })?;
        authority.with_read_transaction(|conn| {
            prepare_graph_index_build(conn, runtime, PROJECT).map(drop)
        })?;
        assert_sealed_intact()?;
        Ok(())
    }
}
