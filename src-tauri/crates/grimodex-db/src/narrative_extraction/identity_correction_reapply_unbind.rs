use anyhow::Context;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::identity_correction_resolve::{normalize_surface, ExcludedEntry};

pub(super) enum Trigger {
    SurfaceLineage(String),
    Exclusion(Option<ExclusionPair>),
}

pub(super) struct ExclusionPair {
    pub(super) surface_key: String,
    pub(super) entry_id: String,
}

// This lookup and the proposal writes share the immediate transaction. Only the
// active head's pair is actionable; superseded and retired pairs never restore.
pub(super) fn load_trigger(
    conn: &Connection,
    project_id: &str,
    revision_id: &str,
) -> anyhow::Result<Trigger> {
    conn.query_row(
        "SELECT revision.rule_id, revision.kind, revision.surface_text, revision.entry_id,
                revision.state = 'active' AND target.project_id IS NOT NULL
                AND NOT EXISTS (
                    SELECT 1 FROM identity_correction_rule_revisions successor
                     WHERE successor.project_id = revision.project_id
                       AND successor.supersedes_revision_id = revision.id
                )
           FROM identity_correction_rule_revisions revision
           LEFT JOIN codex_entries target
             ON target.id = revision.entry_id AND target.project_id = revision.project_id
          WHERE revision.id = ?1 AND revision.project_id = ?2",
        params![revision_id, project_id],
        |row| {
            if row.get::<_, String>(1)? != "cannot-link-surface" {
                return Ok(Trigger::SurfaceLineage(row.get(0)?));
            }
            Ok(Trigger::Exclusion(if row.get(4)? {
                Some(ExclusionPair {
                    surface_key: normalize_surface(&row.get::<_, String>(2)?),
                    entry_id: row.get(3)?,
                })
            } else {
                None
            }))
        },
    )
    .optional()?
    .context("identity correction rule revision is unavailable")
}

fn saved_entry_for_ref<'a>(summary: &'a Value, entity_ref: &str) -> Option<&'a str> {
    summary
        .pointer("/catalog/entities")?
        .as_array()?
        .iter()
        .find(|entry| entry.get("ref").and_then(Value::as_str) == Some(entity_ref))?
        .get("sourceKey")?
        .as_str()
}

pub(in crate::narrative_extraction) fn bound_entry<'a>(
    summary: &'a Value,
    binding: &Value,
) -> Option<&'a str> {
    if binding.get("kind")?.as_str()? != "bind-existing" {
        return None;
    }
    saved_entry_for_ref(summary, binding.get("entityRef")?.as_str()?)
}

pub(super) fn unresolved_binding(
    summary: &Value,
    initial: &Value,
    excluded_entries: &[ExcludedEntry],
) -> Option<Value> {
    let (candidates, allow_create_new) = match initial.get("kind")?.as_str()? {
        "unresolved" => {
            let candidates = initial
                .get("candidates")?
                .as_array()?
                .iter()
                .filter(|candidate| {
                    candidate
                        .get("ref")
                        .and_then(Value::as_str)
                        .and_then(|reference| saved_entry_for_ref(summary, reference))
                        .is_some_and(|entry_id| {
                            !excluded_entries
                                .iter()
                                .any(|entry| entry.entry_id == entry_id)
                        })
                })
                .cloned()
                .collect();
            (candidates, initial.get("allowCreateNew")?.as_bool()?)
        }
        "create-new" => (
            Vec::new(),
            initial
                .pointer("/entry/name")
                .and_then(Value::as_str)
                .is_some_and(|name| !name.trim().is_empty()),
        ),
        "bind-existing" => (Vec::new(), false),
        _ => return None,
    };
    Some(json!({
        "kind": "unresolved",
        "candidates": candidates,
        "allowCreateNew": allow_create_new,
    }))
}

pub(super) fn endpoint_relation_ids(
    conn: &Connection,
    proposal_set_id: &str,
    entity_id: &str,
) -> anyhow::Result<Vec<String>> {
    let mut stmt = conn.prepare_cached(
        "SELECT p.id
           FROM narrative_proposals p
           JOIN narrative_proposal_revisions r
             ON r.proposal_id = p.id AND r.id = p.current_revision_id
          WHERE p.proposal_set_id = ?1 AND p.kind = 'codex.relation.create'
            AND CASE WHEN json_valid(r.payload_json) THEN ?2 IN (
                json_extract(r.payload_json, '$.reviewPayload.subjectEntityId'),
                json_extract(r.payload_json, '$.reviewPayload.objectEntityId')
            ) END",
    )?;
    let ids = stmt
        .query_map(params![proposal_set_id, entity_id], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(ids)
}
