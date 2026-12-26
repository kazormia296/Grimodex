//! Computed live project Scope/Order authority.
//!
//! The durable authority remains `tree_nodes`; this module owns no table or
//! mutable head. It reads one SQLite snapshot, derives the live Scene list in
//! persisted Reading DFS order, and delegates the three typed axis projections
//! and aggregate revision token to Core.
//!
//! The token deliberately does not fold in `tree_nodes.version` or
//! `tree_nodes.updated_at` (ADR009: titles, bodies and display labels, and
//! operations on empty folders and notes, never advance this Source). The live
//! Scene order and Story keys come from the base projection; monotonicity comes
//! from the per-Scene Scope binding generation, which a writer that changes
//! where live Scenes sit advances in the same transaction (a Scene patch
//! refreshes its own binding, a folder `parentId`/`sortOrder`/`archivedAt`
//! change refreshes every live Scene below it).

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use std::collections::BTreeMap;

use grimodex_core::narrative_project_scope_authority::{
    build_narrative_project_scope_authority_v1, NarrativeProjectScopeAuthoritySceneInputV1,
    NarrativeProjectScopeAuthorityV1,
};
use grimodex_core::narrative_scene_scope::NarrativeSceneScopeBindingV1;
use rusqlite::{params, Connection, OptionalExtension};

use super::scene_scope::{ProjectSceneIds, SceneOwnership};

const PROJECT_SCOPE_AUTHORITY_SOURCE_PREFIX: &str = "project:scope-authority:";
pub(crate) const PROJECT_SCOPE_AUTHORITY_SNAPSHOT: &str =
    "narrative_project_scope_authority_snapshot";

#[derive(Debug)]
struct PersistedProjectTreeNode {
    id: String,
    parent_id: Option<String>,
    node_type: String,
    sort_order: String,
    story_time_order: Option<String>,
    archived: bool,
}

enum Traversal {
    Enter(usize),
    Exit(usize),
}

fn compare_utf16(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn invalid_tree(reason: impl std::fmt::Display) -> anyhow::Error {
    anyhow::anyhow!("NEX_PROJECT_SCOPE_AUTHORITY_TREE_INVALID: {reason}")
}

#[derive(Clone, Copy)]
enum SiblingTies {
    Reject,
    OrderById,
}

fn sort_siblings(
    indices: &mut [usize],
    nodes: &[PersistedProjectTreeNode],
    owner: &str,
    ties: SiblingTies,
) -> anyhow::Result<()> {
    indices.sort_by(|left, right| {
        compare_utf16(&nodes[*left].sort_order, &nodes[*right].sort_order)
            .then_with(|| compare_utf16(&nodes[*left].id, &nodes[*right].id))
    });
    if matches!(ties, SiblingTies::OrderById) {
        return Ok(());
    }
    for pair in indices.windows(2) {
        anyhow::ensure!(
            compare_utf16(&nodes[pair[0]].sort_order, &nodes[pair[1]].sort_order)
                != Ordering::Equal,
            "NEX_PROJECT_SCOPE_AUTHORITY_TREE_INVALID: duplicate persisted sortOrder under {owner}"
        );
    }
    Ok(())
}

fn has_archived_ancestor(
    start: usize,
    nodes: &[PersistedProjectTreeNode],
    node_by_id: &HashMap<&str, usize>,
) -> anyhow::Result<bool> {
    let mut current = start;
    let mut seen = HashSet::new();
    loop {
        anyhow::ensure!(
            seen.insert(current),
            "NEX_PROJECT_SCOPE_AUTHORITY_TREE_INVALID: active tree contains a parent cycle"
        );
        let Some(parent_id) = nodes[current].parent_id.as_deref() else {
            return Ok(false);
        };
        let parent = node_by_id.get(parent_id).copied().ok_or_else(|| {
            invalid_tree(format!(
                "node '{}' has a missing or cross-project parent '{parent_id}'",
                nodes[current].id
            ))
        })?;
        if nodes[parent].archived {
            return Ok(true);
        }
        current = parent;
    }
}

fn derive_live_scene_projection(
    nodes: &[PersistedProjectTreeNode],
) -> anyhow::Result<Vec<NarrativeProjectScopeAuthoritySceneInputV1>> {
    derive_live_scene_projection_with_ties(nodes, SiblingTies::Reject)
}

fn derive_live_scene_projection_with_ties(
    nodes: &[PersistedProjectTreeNode],
    ties: SiblingTies,
) -> anyhow::Result<Vec<NarrativeProjectScopeAuthoritySceneInputV1>> {
    let node_by_id = nodes
        .iter()
        .enumerate()
        .map(|(index, node)| (node.id.as_str(), index))
        .collect::<HashMap<_, _>>();
    let mut roots = Vec::new();
    let mut children_by_parent = HashMap::<&str, Vec<usize>>::new();
    for (index, node) in nodes.iter().enumerate() {
        if node.archived {
            continue;
        }
        match node.parent_id.as_deref() {
            Some(parent_id) => children_by_parent.entry(parent_id).or_default().push(index),
            None => roots.push(index),
        }
    }
    sort_siblings(&mut roots, nodes, "the project root", ties)?;
    let mut traversal = Vec::with_capacity(roots.len());
    for root in roots.iter().rev() {
        traversal.push(Traversal::Enter(*root));
    }
    let mut visiting = HashSet::new();
    let mut visited = HashSet::new();
    let mut scenes = Vec::new();
    while let Some(frame) = traversal.pop() {
        match frame {
            Traversal::Exit(index) => {
                visiting.remove(&index);
                visited.insert(index);
            }
            Traversal::Enter(index) => {
                anyhow::ensure!(
                    visiting.insert(index),
                    "NEX_PROJECT_SCOPE_AUTHORITY_TREE_INVALID: live tree contains a cycle"
                );
                anyhow::ensure!(
                    !visited.contains(&index),
                    "NEX_PROJECT_SCOPE_AUTHORITY_TREE_INVALID: live node is reachable more than once"
                );
                let node = &nodes[index];
                let mut children = children_by_parent
                    .get(node.id.as_str())
                    .cloned()
                    .unwrap_or_default();
                sort_siblings(&mut children, nodes, &format!("parent '{}'", node.id), ties)?;
                if node.node_type != "folder" {
                    anyhow::ensure!(
                        children.is_empty(),
                        "NEX_PROJECT_SCOPE_AUTHORITY_TREE_INVALID: non-folder node '{}' owns live children",
                        node.id
                    );
                }
                traversal.push(Traversal::Exit(index));
                match node.node_type.as_str() {
                    "scene" => scenes.push(NarrativeProjectScopeAuthoritySceneInputV1 {
                        scene_id: node.id.clone(),
                        raw_story_key: node.story_time_order.clone(),
                    }),
                    "note" => {}
                    "folder" => {
                        for child in children.iter().rev() {
                            traversal.push(Traversal::Enter(*child));
                        }
                    }
                    other => {
                        return Err(invalid_tree(format!(
                            "live node '{}' has unsupported nodeType '{other}'",
                            node.id
                        )))
                    }
                }
            }
        }
    }

    // A non-archived row not reached from an active root is legitimate only
    // when an archived ancestor cuts off that whole subtree. Orphans,
    // cross-project parents, and active cycles fail closed.
    for (index, node) in nodes.iter().enumerate() {
        if node.archived || visited.contains(&index) {
            continue;
        }
        anyhow::ensure!(
            has_archived_ancestor(index, nodes, &node_by_id)?,
            "NEX_PROJECT_SCOPE_AUTHORITY_TREE_INVALID: active node '{}' is unreachable from the project root",
            node.id
        );
    }
    Ok(scenes)
}

/// The live Scope authority and, from the same read, the validated binding of
/// every Scene (see [`load_live_project_scope_authority_with_scene_bindings`]).
pub(crate) struct LiveProjectScopeRead {
    pub(crate) authority: NarrativeProjectScopeAuthorityV1,
    pub(crate) scene_bindings: BTreeMap<String, NarrativeSceneScopeBindingV1>,
}

/// Which `sceneOwned` rule the extension read runs under: the Scene-id set of
/// the nodes this read just loaded (production), or, in tests, the join of
/// `tree_nodes` the extension used before DR-CQA-6.
#[derive(Clone, Copy)]
enum ExtensionOwnership {
    SceneIds,
    #[cfg(test)]
    LegacyJoin,
}

/// The Scene nodes' ids of `nodes`, moved out of them: a Scene node's id is
/// reused and every other field of every node is freed here, so the set adds
/// one `Vec` to what the tree read held (DR-CQA-6).
fn scene_ids_of(nodes: &[PersistedProjectTreeNode]) -> ProjectSceneIds {
    ProjectSceneIds::from_unsorted(
        nodes
            .iter()
            .filter(|node| node.node_type == "scene")
            .map(|node| node.id.as_str()),
    )
}

fn read_project_tree(
    conn: &Connection,
    project_id: &str,
) -> rusqlite::Result<Vec<PersistedProjectTreeNode>> {
    let mut statement = conn.prepare(
        "SELECT id, parent_id, node_type, sort_order, story_time_order, archived_at
           FROM tree_nodes
          WHERE project_id = ?1
          ORDER BY id",
    )?;
    let nodes = statement
        .query_map(params![project_id], |row| {
            Ok(PersistedProjectTreeNode {
                id: row.get(0)?,
                parent_id: row.get(1)?,
                node_type: row.get(2)?,
                sort_order: row.get(3)?,
                story_time_order: row.get(4)?,
                archived: row.get::<_, Option<String>>(5)?.is_some(),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(nodes)
}

/// Past scenes under the Related Scenes reading/story setting. This uses the same
/// persisted tree projection as Scope authority, without opening Scope bindings.
pub(crate) fn related_past_scene_ids(
    conn: &Connection,
    project_id: &str,
    current_scene_id: &str,
    mode: &str,
) -> anyhow::Result<Vec<String>> {
    use crate::identity_correction_resolve::is_ecmascript_trim_char;

    let nodes = read_project_tree(conn, project_id)?;
    let scenes = derive_live_scene_projection(&nodes)?;
    fn story_key(key: Option<&str>) -> Option<&str> {
        key.map(|key| key.trim_matches(is_ecmascript_trim_char))
            .filter(|key| !key.is_empty())
    }
    let story = match mode {
        "reading" => false,
        "story" => scenes
            .first()
            .is_some_and(|scene| story_key(scene.raw_story_key.as_deref()).is_some()),
        // Coverage includes non-archived rows cut off by archived folders.
        "auto" => nodes
            .iter()
            .filter(|node| !node.archived && node.node_type == "scene")
            .all(|node| story_key(node.story_time_order.as_deref()).is_some()),
        _ => return Ok(Vec::new()),
    };
    let mut order = scenes
        .into_iter()
        .scan(String::new(), |inherited, scene| {
            if story {
                if let Some(key) = story_key(scene.raw_story_key.as_deref()) {
                    *inherited = key.to_owned();
                }
            }
            Some((inherited.clone(), scene.scene_id))
        })
        .collect::<Vec<_>>();
    if story {
        order.sort_by(|(left, _), (right, _)| compare_utf16(left, right));
    }
    let Some(current) = order.iter().position(|(_, id)| id == current_scene_id) else {
        return Ok(Vec::new());
    };
    Ok(order.into_iter().take(current).map(|(_, id)| id).collect())
}

fn load_live_project_scope_authority_in_snapshot(
    conn: &Connection,
    project_id: &str,
    collect_scene_bindings: bool,
    ownership: ExtensionOwnership,
    ties: SiblingTies,
) -> anyhow::Result<LiveProjectScopeRead> {
    #[cfg(test)]
    super::nir1_capacity::project_read_probe::record(
        super::nir1_capacity::project_read_probe::Read::AuthorityTree,
    );
    let project_exists = conn
        .query_row(
            "SELECT 1 FROM projects WHERE id = ?1",
            params![project_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    anyhow::ensure!(
        project_exists,
        "NEX_SOURCE_MISSING: project '{project_id}' was not found"
    );

    let nodes = read_project_tree(conn, project_id)?;
    let scenes = derive_live_scene_projection_with_ties(&nodes, ties)?;
    // The tree rows and the scene inputs are not read again; release them
    // before the extension digest so they are not live at the peak (DR-GRW-5).
    // What the extension needs of the tree, which ids are the project's
    // Scenes, stays as one packed copy (DR-CQA-6); the rows are freed.
    let scene_ids = scene_ids_of(&nodes);
    drop(nodes);
    let mut authority = build_narrative_project_scope_authority_v1(project_id, &scenes)?;
    drop(scenes);
    let extension = super::scene_scope::read_scope_extension(
        conn,
        project_id,
        collect_scene_bindings,
        match ownership {
            ExtensionOwnership::SceneIds => SceneOwnership::Set(&scene_ids),
            #[cfg(test)]
            ExtensionOwnership::LegacyJoin => SceneOwnership::LegacyJoin,
        },
    )?;
    authority.source.revision_token = grimodex_core::canonical_json_digest(&serde_json::json!({
        "baseRevisionToken": authority.source.revision_token,
        "sceneScopeExtensionDigest": extension.digest,
    }))?;
    Ok(LiveProjectScopeRead {
        authority,
        scene_bindings: extension.scene_bindings,
    })
}

pub(crate) fn load_live_project_scope_authority(
    conn: &Connection,
    project_id: &str,
    source_key: &str,
) -> anyhow::Result<NarrativeProjectScopeAuthorityV1> {
    Ok(load_live_project_scope_read(
        conn,
        project_id,
        source_key,
        false,
        ExtensionOwnership::SceneIds,
        SiblingTies::Reject,
    )?
    .authority)
}

/// [`load_live_project_scope_authority`] that also returns the Scene bindings
/// its extension digest validated, so the several Scenes' bindings one read
/// snapshot needs are read once with the authority and not Scene by Scene.
pub(crate) fn load_live_project_scope_authority_with_scene_bindings(
    conn: &Connection,
    project_id: &str,
    source_key: &str,
) -> anyhow::Result<LiveProjectScopeRead> {
    load_live_project_scope_read(
        conn,
        project_id,
        source_key,
        true,
        ExtensionOwnership::SceneIds,
        SiblingTies::Reject,
    )
}

/// 年表の順序は live_scenes の SQL が決めるため、同順位を許した読みからは束縛だけを返す。
pub(super) fn load_chronicle_scene_bindings(
    conn: &Connection,
    project_id: &str,
) -> anyhow::Result<BTreeMap<String, NarrativeSceneScopeBindingV1>> {
    Ok(load_live_project_scope_read(
        conn,
        project_id,
        &format!("{PROJECT_SCOPE_AUTHORITY_SOURCE_PREFIX}{project_id}"),
        true,
        ExtensionOwnership::SceneIds,
        SiblingTies::OrderById,
    )?
    .scene_bindings)
}

/// [`load_live_project_scope_authority_with_scene_bindings`] with the extension
/// deciding `sceneOwned` by the join it used before DR-CQA-6. Tests only: the
/// oracle the production read is checked against.
#[cfg(test)]
pub(crate) fn load_live_project_scope_authority_with_legacy_join(
    conn: &Connection,
    project_id: &str,
    source_key: &str,
    collect_scene_bindings: bool,
) -> anyhow::Result<LiveProjectScopeRead> {
    load_live_project_scope_read(
        conn,
        project_id,
        source_key,
        collect_scene_bindings,
        ExtensionOwnership::LegacyJoin,
        SiblingTies::Reject,
    )
}

fn load_live_project_scope_read(
    conn: &Connection,
    project_id: &str,
    source_key: &str,
    collect_scene_bindings: bool,
    ownership: ExtensionOwnership,
    ties: SiblingTies,
) -> anyhow::Result<LiveProjectScopeRead> {
    anyhow::ensure!(
        !project_id.is_empty() && project_id.trim() == project_id,
        "NEX_SOURCE_PROJECT_INVALID: projectId must be trimmed and non-empty"
    );
    let source_project_id = source_key
        .strip_prefix(PROJECT_SCOPE_AUTHORITY_SOURCE_PREFIX)
        .filter(|value| !value.is_empty() && value.trim() == *value)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "NEX_SOURCE_KEY_INVALID: project-scope-authority sourceKey must be project:scope-authority:<projectId>"
            )
        })?;
    anyhow::ensure!(
        source_project_id == project_id,
        "NEX_SOURCE_PROJECT_MISMATCH: project Scope authority does not belong to project"
    );

    conn.execute_batch(&format!("SAVEPOINT {PROJECT_SCOPE_AUTHORITY_SNAPSHOT}"))?;
    let result = load_live_project_scope_authority_in_snapshot(
        conn,
        project_id,
        collect_scene_bindings,
        ownership,
        ties,
    );
    match result {
        Ok(read) => {
            conn.execute_batch(&format!("RELEASE {PROJECT_SCOPE_AUTHORITY_SNAPSHOT}"))?;
            Ok(read)
        }
        Err(error) => {
            let _ = conn.execute_batch(&format!(
                "ROLLBACK TO {PROJECT_SCOPE_AUTHORITY_SNAPSHOT}; RELEASE {PROJECT_SCOPE_AUTHORITY_SNAPSHOT};"
            ));
            Err(error)
        }
    }
}

#[cfg(test)]
mod reading_order_tests;
#[cfg(any(test, feature = "nir1-c-query-test-seam"))]
pub(crate) mod registered_scope;
