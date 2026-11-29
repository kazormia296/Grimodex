use std::collections::{hash_map::Entry, HashMap, HashSet};

use grimodex_core::contract_string::{
    is_contract_trimmed_non_empty, is_contract_whitespace_code_point,
};
use rusqlite::{params, Connection, OptionalExtension, Statement};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::Database;

const REVIEW_SET_KIND: &str = "codex.structure.extract.review@1";
const ENTITY_PROPOSAL_KIND: &str = "codex.entity.bind";
const REVIEW_ARTIFACT_KIND: &str = "codex.structure.review-projection@1";
const MAX_RUNS: usize = 20;
const MAX_PROPOSALS: usize = 2_000;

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

    let mut runs_stmt = conn.prepare(&format!(
        "WITH scoped_runs AS ({SCOPED_RUNS})
         SELECT r.id FROM scoped_runs r
         WHERE EXISTS (
             SELECT 1 FROM narrative_proposal_sets s
             JOIN narrative_proposals p ON p.proposal_set_id = s.id
             WHERE s.run_id = r.id AND s.project_id = ?1 AND s.set_kind = ?3 AND p.kind = ?4
         )
         ORDER BY r.created_at DESC, r.id DESC LIMIT ?5"
    ))?;
    let run_ids = runs_stmt
        .query_map(
            params![
                payload.project_id,
                payload.folder_id,
                REVIEW_SET_KIND,
                ENTITY_PROPOSAL_KIND,
                (max_runs + 1) as i64,
            ],
            |row| row.get::<_, String>(0),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut truncated = run_ids.len() > max_runs;
    let mut remaining = max_proposals;
    let mut used_keys = HashSet::new();
    let mut judgments = Vec::new();

    let mut proposals = conn.prepare(
        "SELECT p.id, p.current_revision_id, s.id
         FROM narrative_proposal_sets s
         JOIN narrative_proposals p ON p.proposal_set_id = s.id
         WHERE s.run_id = ?1 AND s.project_id = ?2 AND s.set_kind = ?3 AND p.kind = ?4
         ORDER BY p.created_at ASC, p.id ASC LIMIT ?5",
    )?;
    let mut catalogs =
        conn.prepare("SELECT summary_json FROM narrative_proposal_sets WHERE id = ?1")?;
    let mut revisions = conn.prepare(
        "SELECT revision_number, created_by, payload_json
         FROM narrative_proposal_revisions WHERE proposal_id = ?1 ORDER BY revision_number ASC",
    )?;
    let mut decisions = conn.prepare(
        "SELECT revision_id, decision, actor_kind, decision_json
         FROM narrative_proposal_decisions WHERE proposal_id = ?1 ORDER BY created_at DESC, id DESC",
    )?;

    for run_id in run_ids.into_iter().take(max_runs) {
        let mut proposals = proposals.query(params![
            run_id,
            payload.project_id,
            REVIEW_SET_KIND,
            ENTITY_PROPOSAL_KIND,
            (remaining + 1) as i64,
        ])?;
        let mut run_catalogs = HashMap::new();
        while let Some(row) = proposals.next()? {
            if remaining == 0 {
                truncated = true;
                break;
            }
            remaining -= 1;
            let proposal_id: String = row.get(0)?;
            let current_revision_id: Option<String> = row.get(1)?;
            let set_id: String = row.get(2)?;
            let decision =
                read_decision(&mut decisions, &proposal_id, current_revision_id.as_deref())?;
            let catalog = match run_catalogs.entry(set_id) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => {
                    let catalog = catalogs.query_row([entry.key()], |row| {
                        Ok(row
                            .get_ref(0)?
                            .as_str()
                            .ok()
                            .map_or_else(Catalog::default, Catalog::from_summary))
                    })?;
                    entry.insert(catalog)
                }
            };
            let Some((key, edits)) = read_revisions(&mut revisions, &proposal_id, catalog)? else {
                continue;
            };
            if let Some(judgment) =
                collect_judgment(key, edits, decision, &mut used_keys, &run_id, proposal_id)
            {
                judgments.push(judgment);
            }
        }
        if remaining == 0 && truncated {
            break;
        }
    }

    Ok(CodexCarryoverSourceResult {
        latest_run_id,
        judgments,
        truncated,
    })
}

#[derive(Deserialize)]
struct DecisionMetadata {
    source: Option<Value>,
    reason: Option<Value>,
}

fn read_decision(
    stmt: &mut Statement<'_>,
    proposal_id: &str,
    current_revision_id: Option<&str>,
) -> rusqlite::Result<Option<(Decision, bool)>> {
    let mut rows = stmt.query([proposal_id])?;
    let mut latest = None;
    while let Some(row) = rows.next()? {
        if latest.is_none() && Some(row.get::<_, String>(0)?.as_str()) == current_revision_id {
            let metadata = row
                .get_ref(3)?
                .as_str()
                .ok()
                .and_then(|json| serde_json::from_str(json).ok());
            latest = Some((row.get::<_, String>(1)?, row.get::<_, String>(2)?, metadata));
        }
    }
    Ok(latest.and_then(|(decision, actor, metadata)| {
        let metadata: DecisionMetadata = metadata?;
        let carried = metadata.source.as_ref().and_then(Value::as_str) == Some("carryover");
        let automatic = matches!(
            metadata.reason.as_ref().and_then(Value::as_str),
            Some("stale-bind" | "already-satisfied")
        );
        if !carried && (actor != "human" || automatic) {
            return None;
        }
        let decision = match decision.as_str() {
            "approved" => Decision::Approved,
            "rejected" => Decision::Rejected,
            "deferred" => Decision::Deferred,
            "held" => Decision::Held,
            _ => return None,
        };
        Some((decision, carried))
    }))
}

#[derive(Deserialize)]
struct CatalogSummary {
    catalog: SavedCatalog,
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
    fn from_summary(json: &str) -> Self {
        let Ok(CatalogSummary { catalog }) = serde_json::from_str::<CatalogSummary>(json) else {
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
struct ReviewEnvelope {
    review_payload: ReviewPayload,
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
    stmt: &mut Statement<'_>,
    proposal_id: &str,
    catalog: &Catalog,
) -> rusqlite::Result<Option<(JudgmentKey, TrackedEdits)>> {
    let mut rows = stmt.query([proposal_id])?;
    let mut key = None;
    let mut previous = None;
    let mut edits = TrackedEdits::default();
    let mut valid = true;
    while let Some(row) = rows.next()? {
        let payload = row
            .get_ref(2)?
            .as_str()
            .ok()
            .and_then(|json| serde_json::from_str(json).ok());
        let Some(ReviewEnvelope { review_payload }) = payload else {
            valid = false;
            continue;
        };
        let fields = RevisionFields::from_payload(review_payload, catalog);
        if let Some(previous) = &previous {
            let created_by: String = row.get(1)?;
            edits.compare(previous, &fields, &created_by);
        } else if row.get::<_, i64>(0)? == 1 {
            key = (|| {
                Some(JudgmentKey {
                    surface: fields.canonical_name.clone(),
                    binding: fields.binding.clone().into_resolved()?,
                    type_resolution: fields.type_resolution.clone().into_resolved()?,
                })
            })();
        }
        previous = Some(fields);
    }
    Ok(key.filter(|_| valid).map(|key| (key, edits)))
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
