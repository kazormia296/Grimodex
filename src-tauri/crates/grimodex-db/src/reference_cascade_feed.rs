//! Bridge foreign-key changes to surviving objects in the deletion's Change Feed transaction.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::agent_writes::collect_event_snapshot;
use crate::canonical_feed_snapshots::{
    canonical_foreshadow_snapshot, canonical_snippet_snapshot, canonical_tree_node_snapshot,
    object_key_identity,
};
use crate::domain_writes::tree_object_key;
use crate::narrative_extraction::change_feed::{
    narrative_object_key, narrative_snapshot_digest, previous_event_after_state,
    NarrativeChangeEventInput,
};

#[derive(Clone, Copy)]
enum Target {
    TreeNode,
    Event,
    Snippet,
    Foreshadow,
}

impl Target {
    fn snapshot(self, conn: &Connection, project_id: &str, id: &str) -> anyhow::Result<Value> {
        match self {
            Self::TreeNode => canonical_tree_node_snapshot(conn, project_id, id),
            Self::Event => collect_event_snapshot(conn, id),
            Self::Snippet => canonical_snippet_snapshot(conn, project_id, id),
            Self::Foreshadow => canonical_foreshadow_snapshot(conn, project_id, id),
        }
    }

    fn version(self, snapshot: &Value) -> Option<i64> {
        match self {
            Self::Event => snapshot["eventData"]["version"].as_i64(),
            _ => snapshot["version"].as_i64(),
        }
    }
}

const ASSOCIATION_PATHS: [&str; 10] = [
    "/participants",
    "/sceneIds",
    "/relations",
    "/payoffSceneId",
    "/payoffFromPos",
    "/payoffToPos",
    "/setups",
    "/payoffs",
    "/supportEdges",
    "/codexEntryIds",
];

struct ReferenceBefore {
    target: Target,
    id: String,
    keys: Vec<Value>,
    version: Option<i64>,
    digest: String,
    // Keep the reference fields and digest instead of holding every affected scene body.
    fields: Vec<(&'static str, &'static str, Option<Value>)>,
}

#[derive(Default)]
pub(crate) struct ReferenceCascade(Vec<ReferenceBefore>);

impl ReferenceCascade {
    fn collect(
        &mut self,
        conn: &Connection,
        project_id: &str,
        ids: &[String],
        target: Target,
        fields: &[(&'static str, &'static str)],
    ) -> anyhow::Result<()> {
        self.collect_before(conn, project_id, ids, target, fields, None)
    }

    fn collect_before(
        &mut self,
        conn: &Connection,
        project_id: &str,
        ids: &[String],
        target: Target,
        fields: &[(&'static str, &'static str)],
        deleting_entry: Option<&str>,
    ) -> anyhow::Result<()> {
        for id in ids {
            let (snapshot, unreadable_role) = match (target, deleting_entry) {
                (Target::Event, Some(_)) => {
                    crate::agent_writes::collect_event_before_codex_delete(conn, id, deleting_entry)?
                }
                _ => (target.snapshot(conn, project_id, id)?, false),
            };
            let mut digest = narrative_snapshot_digest(&snapshot)?;
            let mut version = target.version(&snapshot);
            let mut keys = vec![match target {
                Target::TreeNode => tree_object_key(&snapshot, id),
                Target::Event => json!({ "kind": "chronicle-event", "eventId": id }),
                Target::Snippet => narrative_object_key("snippet", id),
                Target::Foreshadow => json!({ "kind": "foreshadow", "foreshadowId": id }),
            }];
            // Foreshadow writers chain from the Feed head, which may hold another
            // form of the row (see `normalize_foreshadow_feed_events_in_tx`).
            // 参加の指定を読めないときは直前の記録からつなぐ。
            if unreadable_role || matches!(target, Target::Foreshadow) {
                let identity = object_key_identity(&keys[0])?;
                if let Some((head_version, Some(head_digest))) =
                    previous_event_after_state(conn, project_id, &identity)?
                {
                    version = head_version;
                    digest = head_digest;
                }
            }
            let promotion_alias = match target {
                Target::TreeNode if snapshot["nodeType"] == "note" => Some("map-note"),
                Target::Snippet => Some("map-snippet"),
                _ => None,
            };
            if let Some(prefix) = promotion_alias {
                let key = json!({ "kind": "component", "componentId": format!("{prefix}:{id}") });
                // A promotion-only head may already have been left behind by ordinary edits.
                if previous_event_after_state(conn, project_id, &object_key_identity(&key)?)?
                    == Some((version, Some(digest.clone())))
                {
                    keys.push(key);
                }
            }
            self.0.push(ReferenceBefore {
                target,
                id: id.clone(),
                keys,
                version,
                digest,
                fields: fields
                    .iter()
                    .map(|&(path, pointer)| (path, pointer, snapshot.pointer(pointer).cloned()))
                    .collect(),
            });
        }
        Ok(())
    }

    pub(crate) fn update_events(
        self,
        conn: &Connection,
        project_id: &str,
    ) -> anyhow::Result<Vec<NarrativeChangeEventInput>> {
        let mut events = Vec::with_capacity(self.0.len());
        for before in self.0 {
            let after = before.target.snapshot(conn, project_id, &before.id)?;
            let changed_paths = before
                .fields
                .iter()
                .filter(|(_, pointer, value)| after.pointer(pointer) != value.as_ref())
                .map(|(path, _, _)| (*path).to_string())
                .collect::<Vec<_>>();
            if changed_paths.is_empty() {
                continue;
            }
            let after_digest = narrative_snapshot_digest(&after)?;
            let after_version = before.target.version(&after);
            let change_kind = if changed_paths
                .iter()
                .all(|path| ASSOCIATION_PATHS.contains(&path.as_str()))
            {
                "association"
            } else {
                "metadata"
            };
            for object_key in before.keys {
                events.push(NarrativeChangeEventInput {
                    object_key,
                    change_kind: change_kind.to_string(),
                    mutation_kind: "update".to_string(),
                    before_version: before.version,
                    before_digest: Some(before.digest.clone()),
                    after_version,
                    after_digest: Some(after_digest.clone()),
                    changed_paths: changed_paths.clone(),
                    text_impact: None,
                    structural_impact: Some(json!({ "changedPaths": changed_paths })),
                });
            }
        }
        Ok(events)
    }
}

fn select_ids(
    conn: &Connection,
    sql: &str,
    project_id: &str,
    key: &str,
) -> anyhow::Result<Vec<String>> {
    let mut stmt = conn.prepare(sql)?;
    let ids = stmt.query_map(params![project_id, key], |row| row.get(0))?;
    Ok(ids.collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn collect_for_codex(
    conn: &Connection,
    project_id: &str,
    entry_id: &str,
) -> anyhow::Result<ReferenceCascade> {
    let mut before = ReferenceCascade::default();
    let nodes = select_ids(
        conn,
        "SELECT id FROM tree_nodes
          WHERE project_id = ?1 AND (pov_character_id = ?2 OR location_id = ?2)
          ORDER BY id",
        project_id,
        entry_id,
    )?;
    let events = select_ids(
        conn,
        "SELECT id FROM events
          WHERE project_id = ?1 AND (primary_codex_id = ?2 OR location_codex_id = ?2
             OR id IN (SELECT event_id FROM event_participants WHERE codex_entry_id = ?2))
          ORDER BY id",
        project_id,
        entry_id,
    )?;
    let foreshadows = select_ids(
        conn,
        "SELECT id FROM foreshadows
          WHERE project_id = ?1 AND id IN (
                SELECT foreshadow_id FROM foreshadow_codex_links WHERE codex_entry_id = ?2)
          ORDER BY id",
        project_id,
        entry_id,
    )?;
    before.collect(
        conn,
        project_id,
        &foreshadows,
        Target::Foreshadow,
        &[("/codexEntryIds", "/codexEntryIds")],
    )?;
    before.collect(
        conn,
        project_id,
        &nodes,
        Target::TreeNode,
        &[
            ("/povCharacterId", "/povCharacterId"),
            ("/locationId", "/locationId"),
        ],
    )?;
    before.collect_before(
        conn,
        project_id,
        &events,
        Target::Event,
        &[
            ("/primaryCodexId", "/eventData/primaryCodexId"),
            ("/locationCodexId", "/eventData/locationCodexId"),
            ("/participants", "/participants"),
        ],
        Some(entry_id),
    )?;
    Ok(before)
}

/// Events causally linked to an event that a replay is about to remove. The
/// relations cascade with it and are part of each partner's digest. Partners the
/// replay already reports are skipped.
pub(crate) fn collect_for_event_partners(
    conn: &Connection,
    project_id: &str,
    event_id: &str,
    reported: &[String],
) -> anyhow::Result<ReferenceCascade> {
    let mut before = ReferenceCascade::default();
    let mut partners = select_ids(
        conn,
        "SELECT id FROM events
          WHERE project_id = ?1 AND id <> ?2
            AND id IN (SELECT effect_event_id FROM event_relations WHERE cause_event_id = ?2
                       UNION
                       SELECT cause_event_id FROM event_relations WHERE effect_event_id = ?2)
          ORDER BY id",
        project_id,
        event_id,
    )?;
    partners.retain(|id| !reported.contains(id));
    before.collect(
        conn,
        project_id,
        &partners,
        Target::Event,
        &[("/relations", "/relations")],
    )?;
    Ok(before)
}

pub(crate) fn collect_for_link_restore(
    conn: &Connection,
    project_id: &str,
    event_ids: &[&str],
    foreshadow_ids: &[&str],
) -> anyhow::Result<ReferenceCascade> {
    let mut before = ReferenceCascade::default();
    if !event_ids.is_empty() {
        let ids = select_ids(
            conn,
            "SELECT id FROM events WHERE project_id=?1 AND id IN (SELECT value FROM json_each(?2)) ORDER BY id",
            project_id,
            &serde_json::to_string(event_ids)?,
        )?;
        before.collect(
            conn,
            project_id,
            &ids,
            Target::Event,
            &[
                ("/participants", "/participants"),
                ("/primaryCodexId", "/eventData/primaryCodexId"),
                ("/locationCodexId", "/eventData/locationCodexId"),
                ("/sceneIds", "/sceneLinks"),
                ("/revealSceneId", "/eventData/revealSceneId"),
                ("/authorRevealSceneId", "/eventData/authorRevealSceneId"),
            ],
        )?;
    }
    if !foreshadow_ids.is_empty() {
        let ids = select_ids(
            conn,
            "SELECT id FROM foreshadows WHERE project_id=?1 AND id IN (SELECT value FROM json_each(?2)) ORDER BY id",
            project_id,
            &serde_json::to_string(foreshadow_ids)?,
        )?;
        before.collect(
            conn,
            project_id,
            &ids,
            Target::Foreshadow,
            &[
                ("/codexEntryIds", "/codexEntryIds"),
                ("/payoffSceneId", "/payoffSceneId"),
                ("/payoffFromPos", "/payoffFromPos"),
                ("/payoffToPos", "/payoffToPos"),
                ("/setups", "/setups"),
                ("/payoffs", "/payoffs"),
                ("/supportEdges", "/supportEdges"),
            ],
        )?;
    }
    Ok(before)
}

pub(crate) fn collect_for_tree(
    conn: &Connection,
    project_id: &str,
    root_ids: &[String],
) -> anyhow::Result<ReferenceCascade> {
    let mut before = ReferenceCascade::default();
    if root_ids.is_empty() {
        return Ok(before);
    }
    let root_ids = serde_json::to_string(root_ids)?;
    let subtree = "WITH RECURSIVE subtree(id) AS (
        SELECT id FROM tree_nodes
         WHERE project_id = ?1 AND id IN (SELECT value FROM json_each(?2))
        UNION
        SELECT child.id FROM tree_nodes child
          JOIN subtree parent ON child.parent_id = parent.id
         WHERE child.project_id = ?1
    )";
    let snippets = select_ids(
        conn,
        &format!(
            "{subtree}
         SELECT id FROM snippets WHERE project_id = ?1 AND scene_id IN (SELECT id FROM subtree)
         ORDER BY id"
        ),
        project_id,
        &root_ids,
    )?;
    let events = select_ids(conn, &format!(
        "{subtree}
         SELECT id FROM events
          WHERE project_id = ?1 AND (reveal_scene_id IN (SELECT id FROM subtree)
             OR author_reveal_scene_id IN (SELECT id FROM subtree)
             OR id IN (SELECT event_id FROM scene_events WHERE scene_id IN (SELECT id FROM subtree)))
          ORDER BY id"
    ), project_id, &root_ids)?;
    let foreshadows = select_ids(
        conn,
        &format!(
            "{subtree}
         SELECT id FROM foreshadows
          WHERE project_id = ?1 AND (payoff_scene_id IN (SELECT id FROM subtree)
             OR id IN (SELECT foreshadow_id FROM foreshadow_setups
                        WHERE scene_id IN (SELECT id FROM subtree))
             OR id IN (SELECT foreshadow_id FROM foreshadow_payoffs
                        WHERE scene_id IN (SELECT id FROM subtree)))
          ORDER BY id"
        ),
        project_id,
        &root_ids,
    )?;
    before.collect(
        conn,
        project_id,
        &foreshadows,
        Target::Foreshadow,
        &[
            ("/payoffSceneId", "/payoffSceneId"),
            ("/setups", "/setups"),
            ("/payoffs", "/payoffs"),
            ("/supportEdges", "/supportEdges"),
        ],
    )?;
    before.collect(
        conn,
        project_id,
        &snippets,
        Target::Snippet,
        &[("/sceneId", "/sceneId")],
    )?;
    before.collect(
        conn,
        project_id,
        &events,
        Target::Event,
        &[
            ("/revealSceneId", "/eventData/revealSceneId"),
            ("/authorRevealSceneId", "/eventData/authorRevealSceneId"),
            ("/sceneIds", "/sceneLinks"),
        ],
    )?;
    Ok(before)
}
