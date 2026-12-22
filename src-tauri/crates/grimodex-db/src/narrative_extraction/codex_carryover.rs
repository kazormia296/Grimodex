use std::collections::{hash_map::Entry, HashMap, HashSet};

use grimodex_core::contract_string::{
    is_contract_trimmed_non_empty, is_contract_whitespace_code_point,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::Database;

const REVIEW_SET_KIND: &str = "codex.structure.extract.review@1";
const ENTITY_PROPOSAL_KIND: &str = "codex.entity.bind";
const REVIEW_ARTIFACT_KIND: &str = "codex.structure.review-projection@1";
const MAX_RUNS: usize = 20;
const MAX_PROPOSALS: usize = 2_000;

/// Proposals worth reading. An author's own decision or edit counts from any
/// Run. A copy written by a carryover counts only in the latest Run, whose
/// proposals the review marks: an older copy repeats a judgment that is still
/// read from its author or from a newer copy, and counting it would use up the
/// limits just by analyzing again. Each table is read once, and only rows after
/// the first revision reach the author column behind the stored JSON.
const JUDGED_CTES: &str = "
    later AS MATERIALIZED (
        SELECT proposal_id,
               MAX(created_by IN ('codex-structure-extract',
                                  'codex-structure-extract-dialog')) AS by_author
          FROM narrative_proposal_revisions
         WHERE revision_number > 1
         GROUP BY proposal_id),
    decided AS MATERIALIZED (
        SELECT proposal_id, MAX(actor_kind = 'human') AS by_author
          FROM narrative_proposal_decisions
         GROUP BY proposal_id)
";

const SCOPED_RUNS: &str = "
    SELECT r.id, r.created_at
    FROM narrative_extraction_runs r
    WHERE r.project_id = ?1
      AND r.surface_path_id = 'codex/structure-extract'
      AND r.status <> 'cancelled'
      AND CASE WHEN json_valid(r.scope_json) THEN
            json_type(r.scope_json, '$.folderId') = 'text'
            AND json_extract(r.scope_json, '$.folderId') = ?2
          END
";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodexCarryoverSourcePayload {
    pub project_id: String,
    pub folder_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexCarryoverSourceResult {
    latest_run_id: Option<String>,
    judgments: Vec<Judgment>,
    truncated: bool,
}

#[derive(Debug, Serialize)]
struct Judgment {
    key: JudgmentKey,
    decision: Option<Decision>,
    edits: Edits,
    source: JudgmentSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
struct JudgmentKey {
    surface: String,
    binding: Binding,
    #[serde(rename = "type")]
    type_resolution: TypeResolution,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JudgmentSource {
    run_id: String,
    proposal_id: String,
    carried: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
enum Decision {
    Approved,
    Rejected,
    Deferred,
    Held,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum Binding<R = String> {
    CreateNew,
    BindExisting { entry_id: R },
    Unresolved { entry_ids: Vec<R> },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum TypeResolution<R = String> {
    Resolved { slug: R },
    Ambiguous { slugs: Vec<R> },
    Unresolved,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Edits {
    #[serde(skip_serializing_if = "Option::is_none")]
    canonical_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<Option<String>>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    type_resolution: Option<TypeResolution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    aliases: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    add_surface_alias: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    binding: Option<Binding>,
}

pub fn narrative_extraction_codex_carryover_source(
    db: &Database,
    payload: CodexCarryoverSourcePayload,
) -> anyhow::Result<CodexCarryoverSourceResult> {
    for (field, value) in [
        ("projectId", &payload.project_id),
        ("folderId", &payload.folder_id),
    ] {
        anyhow::ensure!(
            is_contract_trimmed_non_empty(value),
            "NEX_SOURCE_KEY_INVALID: {field} must be a non-empty exact string"
        );
    }
    read_source(db, &payload, MAX_RUNS, MAX_PROPOSALS)
}

fn read_source(
    db: &Database,
    payload: &CodexCarryoverSourcePayload,
    max_runs: usize,
    max_proposals: usize,
) -> anyhow::Result<CodexCarryoverSourceResult> {
    db.with_read_transaction(|conn| read_snapshot(conn, payload, max_runs, max_proposals))
}

fn read_snapshot(
    conn: &Connection,
    payload: &CodexCarryoverSourcePayload,
    max_runs: usize,
    max_proposals: usize,
) -> anyhow::Result<CodexCarryoverSourceResult> {
    let latest_run_id = conn
        .query_row(
            &format!(
                "WITH scoped_runs AS ({SCOPED_RUNS})
                 SELECT r.id FROM scoped_runs r
                 WHERE EXISTS (
                     SELECT 1 FROM narrative_proposal_sets s
                     JOIN narrative_proposals p ON p.proposal_set_id = s.id
                     WHERE s.run_id = r.id AND s.project_id = ?1 AND s.set_kind = ?3
                 ) AND EXISTS (
                     SELECT 1 FROM narrative_extraction_artifacts a
                     WHERE a.run_id = r.id AND a.artifact_kind = ?4
                 )
                 ORDER BY r.created_at DESC, r.id DESC LIMIT 1"
            ),
            params![
                payload.project_id,
                payload.folder_id,
                REVIEW_SET_KIND,
                REVIEW_ARTIFACT_KIND
            ],
            |row| row.get(0),
        )
        .optional()?;

    // The limits count only Proposals that can carry an author judgment, so the
    // Runs the author never touched (including the one just analyzed) do not
    // use them up. Both limits are applied after the scope, with one row beyond
    // to tell whether anything was left unread.
    let mut judged = conn.prepare(&format!(
        "WITH scoped_runs AS ({SCOPED_RUNS}), {JUDGED_CTES}
         SELECT r.id, p.id, p.current_revision_id, s.id
         FROM scoped_runs r
         JOIN narrative_proposal_sets s
           ON s.run_id = r.id AND s.project_id = ?1 AND s.set_kind = ?3
         JOIN narrative_proposals p ON p.proposal_set_id = s.id AND p.kind = ?4
         WHERE p.id IN (SELECT proposal_id FROM later WHERE by_author
                        UNION SELECT proposal_id FROM decided WHERE by_author)
            OR (r.id = ?6
                AND p.id IN (SELECT proposal_id FROM later
                             UNION SELECT proposal_id FROM decided))
         ORDER BY r.created_at DESC, r.id DESC, p.created_at ASC, p.id ASC
         LIMIT ?5"
    ))?;
    let rows = judged
        .query_map(
            params![
                payload.project_id,
                payload.folder_id,
                REVIEW_SET_KIND,
                ENTITY_PROPOSAL_KIND,
                (max_proposals + 1) as i64,
                latest_run_id,
            ],
            |row| {
                Ok(JudgedProposal {
                    run_id: row.get(0)?,
                    proposal_id: row.get(1)?,
                    current_revision_id: row.get(2)?,
                    set_id: row.get(3)?,
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut truncated = false;
    let mut runs: HashSet<&str> = HashSet::new();
    let mut selected = Vec::new();
    for row in &rows {
        runs.insert(row.run_id.as_str());
        if runs.len() > max_runs || selected.len() == max_proposals {
            truncated = true;
            break;
        }
        selected.push(row);
    }

    let ids = serde_json::to_string(
        &selected
            .iter()
            .map(|row| row.proposal_id.as_str())
            .collect::<Vec<_>>(),
    )?;
    let mut catalogs = read_catalogs(conn, &selected)?;
    let mut decisions = read_decisions(conn, &ids, &selected)?;
    let mut histories = read_histories(conn, &ids)?;

    let mut used_keys = HashSet::new();
    let mut judgments = Vec::new();
    for row in selected {
        let catalog = catalogs.entry(row.set_id.clone()).or_default();
        let Some(history) = histories.remove(&row.proposal_id) else {
            continue;
        };
        let Some((key, edits)) = read_revisions(history, catalog) else {
            continue;
        };
        if let Some(judgment) = collect_judgment(
            key,
            edits,
            decisions.remove(&row.proposal_id),
            &mut used_keys,
            &row.run_id,
            row.proposal_id.clone(),
        ) {
            judgments.push(judgment);
        }
    }

    Ok(CodexCarryoverSourceResult {
        latest_run_id,
        judgments,
        truncated,
    })
}

struct JudgedProposal {
    run_id: String,
    proposal_id: String,
    current_revision_id: Option<String>,
    set_id: String,
}

/// The latest decision on each Proposal's current revision. It is picked first
/// and judged afterwards, so an older decision never comes back.
fn read_decisions(
    conn: &Connection,
    ids: &str,
    selected: &[&JudgedProposal],
) -> rusqlite::Result<HashMap<String, (Decision, bool)>> {
    let current: HashMap<&str, &str> = selected
        .iter()
        .filter_map(|row| {
            Some((
                row.proposal_id.as_str(),
                row.current_revision_id.as_deref()?,
            ))
        })
        .collect();
    let mut stmt = conn.prepare(
        "SELECT proposal_id, revision_id, decision, actor_kind, decision_json
         FROM narrative_proposal_decisions
         WHERE proposal_id IN (SELECT value FROM json_each(?1))
         ORDER BY proposal_id ASC, created_at DESC, id DESC",
    )?;
    let mut rows = stmt.query([ids])?;
    let mut seen = HashSet::new();
    let mut decisions = HashMap::new();
    while let Some(row) = rows.next()? {
        let proposal_id: String = row.get(0)?;
        let revision_id: String = row.get(1)?;
        if current.get(proposal_id.as_str()) != Some(&revision_id.as_str())
            || !seen.insert(proposal_id.clone())
        {
            continue;
        }
        let decision: String = row.get(2)?;
        let actor: String = row.get(3)?;
        let metadata = row
            .get_ref(4)?
            .as_str()
            .ok()
            .and_then(|json| serde_json::from_str::<Value>(json).ok());
        if let Some(judged) = judge_decision(&decision, &actor, metadata.as_ref()) {
            decisions.insert(proposal_id, judged);
        }
    }
    Ok(decisions)
}

fn judge_decision(
    decision: &str,
    actor: &str,
    metadata: Option<&Value>,
) -> Option<(Decision, bool)> {
    let metadata = metadata?.as_object()?;
    let text = |key: &str| metadata.get(key).and_then(Value::as_str);
    let carried = text("source") == Some("carryover");
    let automatic = matches!(text("reason"), Some("stale-bind" | "already-satisfied"));
    if !carried && (actor != "human" || automatic) {
        return None;
    }
    let decision = match decision {
        "approved" => Decision::Approved,
        "rejected" => Decision::Rejected,
        "deferred" => Decision::Deferred,
        "held" => Decision::Held,
        _ => return None,
    };
    Some((decision, carried))
}

fn read_catalogs(
    conn: &Connection,
    selected: &[&JudgedProposal],
) -> rusqlite::Result<HashMap<String, Catalog>> {
    let mut stmt = conn.prepare(
        "SELECT CASE WHEN json_valid(summary_json)
                     THEN json_extract(summary_json, '$.catalog') END
         FROM narrative_proposal_sets WHERE id = ?1",
    )?;
    let mut catalogs = HashMap::new();
    for row in selected {
        if let Entry::Vacant(entry) = catalogs.entry(row.set_id.clone()) {
            let catalog = stmt.query_row([row.set_id.as_str()], |value| {
                Ok(value
                    .get_ref(0)?
                    .as_str()
                    .ok()
                    .map_or_else(Catalog::default, Catalog::from_json))
            })?;
            entry.insert(catalog);
        }
    }
    Ok(catalogs)
}

struct StoredRevision {
    revision_number: i64,
    created_by: String,
    review_payload: Option<String>,
}

/// Only `reviewPayload` leaves the database: the compiled operation stored in
/// the same envelope is never read into this process.
fn read_histories(
    conn: &Connection,
    ids: &str,
) -> rusqlite::Result<HashMap<String, Vec<StoredRevision>>> {
    let mut stmt = conn.prepare(
        "SELECT proposal_id, revision_number, created_by,
                CASE WHEN json_valid(payload_json) THEN
                  CASE WHEN json_type(payload_json, '$.reviewPayload') = 'object'
                       THEN json_extract(payload_json, '$.reviewPayload') END
                END
         FROM narrative_proposal_revisions
         WHERE proposal_id IN (SELECT value FROM json_each(?1))
         ORDER BY proposal_id ASC, revision_number ASC",
    )?;
    let mut rows = stmt.query([ids])?;
    let mut histories: HashMap<String, Vec<StoredRevision>> = HashMap::new();
    while let Some(row) = rows.next()? {
        histories
            .entry(row.get(0)?)
            .or_default()
            .push(StoredRevision {
                revision_number: row.get(1)?,
                created_by: row.get(2)?,
                review_payload: row.get(3)?,
            });
    }
    Ok(histories)
}

#[derive(Deserialize)]
struct SavedCatalog {
    entities: Vec<SavedEntity>,
    types: Vec<SavedType>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedEntity {
    #[serde(rename = "ref")]
    reference: String,
    source_key: String,
}

#[derive(Deserialize)]
struct SavedType {
    #[serde(rename = "ref")]
    reference: String,
    slug: String,
}

#[derive(Default)]
struct Catalog {
    entities: HashMap<String, String>,
    types: HashMap<String, String>,
}

impl Catalog {
    fn from_json(json: &str) -> Self {
        let Ok(catalog) = serde_json::from_str::<SavedCatalog>(json) else {
            return Self::default();
        };
        Self {
            entities: catalog
                .entities
                .into_iter()
                .map(|e| (e.reference, e.source_key))
                .collect(),
            types: catalog
                .types
                .into_iter()
                .map(|t| (t.reference, t.slug))
                .collect(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewPayload {
    canonical_name: String,
    aliases: Vec<Alias>,
    type_resolution: SavedTypeResolution,
    binding: SavedBinding,
}

#[derive(Deserialize)]
struct Alias {
    status: AliasStatus,
    surface: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum AliasStatus {
    Explicit,
    CoreferenceOnly,
    UserConfirmationRequired,
}

#[derive(Deserialize)]
#[serde(
    tag = "status",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum SavedTypeResolution {
    Resolved { type_ref: String },
    Ambiguous { candidates: Vec<String> },
    Unresolved,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum SavedBinding {
    CreateNew {
        entry: SavedEntry,
    },
    BindExisting {
        entity_ref: String,
        enrichment: SavedEnrichment,
    },
    Unresolved {
        candidates: Vec<SavedCandidate>,
    },
}

#[derive(Deserialize)]
struct SavedEntry {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    summary: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedEnrichment {
    aliases_to_add: Vec<String>,
    summary: SavedSummary,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum SavedSummary {
    FillIfEmpty {
        value: String,
    },
    #[serde(other)]
    Leave,
}

#[derive(Deserialize)]
struct SavedCandidate {
    #[serde(rename = "ref")]
    reference: String,
}

// Missing references remain distinct during comparison so an unreturnable edit can still claim its key.
type CatalogRef = Result<String, String>;

fn lookup(catalog: &HashMap<String, String>, reference: String) -> CatalogRef {
    catalog
        .get(&reference)
        .filter(|value| !value.is_empty())
        .cloned()
        .ok_or(reference)
}

impl Binding<CatalogRef> {
    fn into_resolved(self) -> Option<Binding> {
        match self {
            Self::CreateNew => Some(Binding::CreateNew),
            Self::BindExisting { entry_id } => Some(Binding::BindExisting {
                entry_id: entry_id.ok()?,
            }),
            Self::Unresolved { entry_ids } => Some(Binding::Unresolved {
                entry_ids: entry_ids.into_iter().collect::<Result<_, _>>().ok()?,
            }),
        }
    }
}

impl TypeResolution<CatalogRef> {
    fn into_resolved(self) -> Option<TypeResolution> {
        match self {
            Self::Resolved { slug } => Some(TypeResolution::Resolved { slug: slug.ok()? }),
            Self::Ambiguous { slugs } => Some(TypeResolution::Ambiguous {
                slugs: slugs.into_iter().collect::<Result<_, _>>().ok()?,
            }),
            Self::Unresolved => Some(TypeResolution::Unresolved),
        }
    }
}

struct RevisionFields {
    canonical_name: String,
    summary: Option<Option<String>>,
    type_resolution: TypeResolution<CatalogRef>,
    aliases: Vec<String>,
    add_surface_alias: Option<bool>,
    binding: Binding<CatalogRef>,
}

fn trim_surface(surface: &str) -> &str {
    // Match String.trim() in hasSurfaceAlias, including BOM and excluding NEL.
    surface.trim_matches(|c| c != '\u{0085}' && is_contract_whitespace_code_point(c as u32))
}

impl RevisionFields {
    fn from_payload(payload: ReviewPayload, catalog: &Catalog) -> Self {
        let aliases: Vec<_> = payload
            .aliases
            .into_iter()
            .filter_map(|alias| {
                matches!(alias.status, AliasStatus::Explicit).then_some(alias.surface)
            })
            .collect();
        let type_resolution = match payload.type_resolution {
            SavedTypeResolution::Resolved { type_ref } => TypeResolution::Resolved {
                slug: lookup(&catalog.types, type_ref),
            },
            SavedTypeResolution::Ambiguous { candidates } => TypeResolution::Ambiguous {
                slugs: candidates
                    .into_iter()
                    .map(|reference| lookup(&catalog.types, reference))
                    .collect(),
            },
            SavedTypeResolution::Unresolved => TypeResolution::Unresolved,
        };
        let (binding, summary, add_surface_alias) = match payload.binding {
            SavedBinding::CreateNew { entry } => (Binding::CreateNew, Some(entry.summary), None),
            SavedBinding::BindExisting {
                entity_ref,
                enrichment,
            } => {
                let surface = trim_surface(&payload.canonical_name);
                let add = !surface.is_empty()
                    && enrichment
                        .aliases_to_add
                        .iter()
                        .any(|alias| alias == surface)
                    && !aliases.iter().any(|alias| alias == surface);
                let summary = match enrichment.summary {
                    SavedSummary::FillIfEmpty { value } => Some(value),
                    SavedSummary::Leave => None,
                };
                (
                    Binding::BindExisting {
                        entry_id: lookup(&catalog.entities, entity_ref),
                    },
                    Some(summary),
                    Some(add),
                )
            }
            SavedBinding::Unresolved { candidates } => {
                let mut entry_ids: Vec<_> = candidates
                    .into_iter()
                    .map(|candidate| lookup(&catalog.entities, candidate.reference))
                    .collect();
                entry_ids.sort_unstable();
                entry_ids.dedup();
                (Binding::Unresolved { entry_ids }, None, None)
            }
        };
        Self {
            canonical_name: payload.canonical_name,
            summary,
            type_resolution,
            aliases,
            add_surface_alias,
            binding,
        }
    }
}

struct Edit<T> {
    value: T,
    carried: bool,
}

fn record_edit<T>(slot: &mut Option<Edit<T>>, value: T, carried: bool) {
    // Keep the latest value while remembering any author edit to this field.
    let carried = carried && slot.as_ref().is_none_or(|edit| edit.carried);
    *slot = Some(Edit { value, carried });
}

#[derive(Default)]
struct TrackedEdits {
    canonical_name: Option<Edit<String>>,
    summary: Option<Edit<Option<String>>>,
    type_resolution: Option<Edit<TypeResolution<CatalogRef>>>,
    aliases: Option<Edit<Vec<String>>>,
    add_surface_alias: Option<Edit<bool>>,
    binding: Option<Edit<Binding<CatalogRef>>>,
}

impl TrackedEdits {
    fn has_any(&self) -> bool {
        self.canonical_name.is_some()
            || self.summary.is_some()
            || self.type_resolution.is_some()
            || self.aliases.is_some()
            || self.add_surface_alias.is_some()
            || self.binding.is_some()
    }

    fn compare(&mut self, previous: &RevisionFields, next: &RevisionFields, created_by: &str) {
        let name_changed = previous.canonical_name != next.canonical_name;
        let reset_surface_alias = name_changed
            && previous.add_surface_alias == Some(true)
            && next.add_surface_alias != Some(true);
        if reset_surface_alias {
            self.add_surface_alias = None;
        }

        let carried = created_by == "codex-structure-carryover";
        if (carried || created_by == "codex-structure-extract") && previous.binding != next.binding
        {
            record_edit(&mut self.binding, next.binding.clone(), carried);
        }
        if carried || created_by == "codex-structure-extract-dialog" {
            if name_changed {
                record_edit(
                    &mut self.canonical_name,
                    next.canonical_name.clone(),
                    carried,
                );
            }
            if let Some(summary) = &next.summary {
                if previous.summary.as_ref() != Some(summary)
                    && (summary.is_some() || previous.summary.is_some())
                {
                    record_edit(&mut self.summary, summary.clone(), carried);
                }
            }
            if previous.type_resolution != next.type_resolution {
                record_edit(
                    &mut self.type_resolution,
                    next.type_resolution.clone(),
                    carried,
                );
            }
            if previous.aliases != next.aliases {
                record_edit(&mut self.aliases, next.aliases.clone(), carried);
            }
            if let Some(add) = next.add_surface_alias {
                if !reset_surface_alias
                    && previous.add_surface_alias != Some(add)
                    && (add || previous.add_surface_alias.is_some())
                {
                    record_edit(&mut self.add_surface_alias, add, carried);
                }
            }
        }
    }
}

fn read_revisions(
    history: Vec<StoredRevision>,
    catalog: &Catalog,
) -> Option<(JudgmentKey, TrackedEdits)> {
    let mut key: Option<JudgmentKey> = None;
    let mut previous: Option<RevisionFields> = None;
    let mut edits = TrackedEdits::default();
    let mut edit_recorded = false;
    for revision in history {
        // A revision without a readable envelope drops the whole Proposal.
        let payload: ReviewPayload =
            serde_json::from_str(revision.review_payload.as_deref()?).ok()?;
        let fields = RevisionFields::from_payload(payload, catalog);
        if let Some(previous) = &previous {
            edits.compare(previous, &fields, &revision.created_by);
            edit_recorded |= edits.has_any();
            if !edit_recorded
                && revision.revision_number > 1
                && matches!(
                    revision.created_by.as_str(),
                    "identity-correction-extraction" | "identity-correction-reapply"
                )
            {
                if let (Some(key), Some(binding)) =
                    (key.as_mut(), fields.binding.clone().into_resolved())
                {
                    key.binding = binding;
                }
            }
        } else if revision.revision_number == 1 {
            key = Some(JudgmentKey {
                surface: fields.canonical_name.clone(),
                binding: fields.binding.clone().into_resolved()?,
                type_resolution: fields.type_resolution.clone().into_resolved()?,
            });
        }
        previous = Some(fields);
    }
    Some((key?, edits))
}

fn collect_judgment(
    key: JudgmentKey,
    edits: TrackedEdits,
    decision: Option<(Decision, bool)>,
    used_keys: &mut HashSet<JudgmentKey>,
    run_id: &str,
    proposal_id: String,
) -> Option<Judgment> {
    let carried_flags = [
        decision.as_ref().map(|(_, carried)| *carried),
        edits.canonical_name.as_ref().map(|edit| edit.carried),
        edits.summary.as_ref().map(|edit| edit.carried),
        edits.type_resolution.as_ref().map(|edit| edit.carried),
        edits.aliases.as_ref().map(|edit| edit.carried),
        edits.add_surface_alias.as_ref().map(|edit| edit.carried),
        edits.binding.as_ref().map(|edit| edit.carried),
    ];
    if carried_flags.iter().all(Option::is_none) {
        return None;
    }
    let mut normalized_key = key.clone();
    normalized_key.surface = trim_surface(&key.surface)
        .nfc()
        .collect::<String>()
        .to_ascii_lowercase();
    // The catalog order differs between Runs, so candidate slugs compare as a set.
    if let TypeResolution::Ambiguous { slugs } = &mut normalized_key.type_resolution {
        slugs.sort_unstable();
    }
    if !used_keys.insert(normalized_key) {
        return None;
    }
    let edits = Edits {
        canonical_name: edits.canonical_name.map(|edit| edit.value),
        summary: edits.summary.map(|edit| edit.value),
        type_resolution: match edits.type_resolution {
            Some(edit) => Some(edit.value.into_resolved()?),
            None => None,
        },
        aliases: edits.aliases.map(|edit| edit.value),
        add_surface_alias: edits.add_surface_alias.map(|edit| edit.value),
        binding: match edits.binding {
            Some(edit) => Some(edit.value.into_resolved()?),
            None => None,
        },
    };
    Some(Judgment {
        key,
        decision: decision.map(|(value, _)| value),
        edits,
        source: JudgmentSource {
            run_id: run_id.to_owned(),
            proposal_id,
            carried: carried_flags.into_iter().flatten().all(|carried| carried),
        },
    })
}

#[cfg(test)]
#[path = "codex_carryover_tests.rs"]
mod tests;
