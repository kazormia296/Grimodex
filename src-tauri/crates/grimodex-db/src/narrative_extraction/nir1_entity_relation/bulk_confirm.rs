//! Read-only projection of relation review decisions in a single workspace snapshot.
use super::*;
use catalog::Relation;
use revisions::Revision;

pub(crate) mod appearances;
mod catalog;
mod revisions;
#[cfg(test)]
mod tests;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Scene<'a> {
    scene_id: &'a str,
    scope_unset: bool,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum InitialSceneReason {
    EndpointAbsent,
    BodyLimit,
    MissingNameRecord,
    NameAmbiguous,
    Unverifiable,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum StaleReason {
    ContentChanged,
    SceneDeleted,
    SceneMoved,
    Unverifiable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row<'a> {
    #[serde(flatten)]
    relation: &'a Relation,
    status: &'static str,
    current_scenes: Vec<Scene<'a>>,
    earlier_approved_scene_id: Option<&'a str>,
    initial_scene: Option<Scene<'a>>,
    initial_scene_reason: Option<InitialSceneReason>,
    stale_reason: Option<StaleReason>,
    approved_revision_ids: &'a [String],
}

pub fn read_nir1_entity_relation_bulk_review_list(
    conn: &Connection,
    project: &str,
    cursor: Option<&str>,
    limit: usize,
) -> anyhow::Result<Value> {
    let page = catalog::page(conn, project, cursor, limit)?;
    let reads = RegistrationProjectReads::new(project);
    let scope = reads.scope(conn)?;
    let ranks = scope
        .authority
        .mappings
        .iter()
        .filter_map(|mapping| {
            Some((
                mapping.scene_ref.strip_prefix("scene:")?,
                mapping.reading_rank,
            ))
        })
        .collect::<HashMap<_, _>>();
    let entries = page
        .rows
        .iter()
        .flat_map(|r| [r.from.id.as_str(), r.to.id.as_str()])
        .collect();
    let first = appearances::first_appearances(conn, project, &ranks, &entries)?;
    let mut cache = HashMap::<String, Revision>::new();
    let mut reviews = BTreeMap::new();
    for relation in &page.rows {
        let id = relation.relation_id.as_str();
        reviews.insert(
            id,
            revisions::review(conn, project, id, &reads, &mut cache)?,
        );
    }
    let (affected, excluded) = revisions::impacts(conn, project, &reviews, &reads, &mut cache)?;
    let scene = |id| Scene {
        scene_id: id,
        scope_unset: scope.scene_bindings.get(id).is_none_or(|s| {
            s.compatibility_marker != NarrativeScopeCompatibilityMarkerV1::Explicit
        }),
    };
    let mut rows = Vec::new();
    for relation in &page.rows {
        let review = &reviews[relation.relation_id.as_str()];
        let starts = review
            .available
            .iter()
            .flat_map(|id| &cache[id].scenes)
            .filter_map(|id| Some((*ranks.get(id.as_str())?, id.as_str())))
            .collect::<BTreeMap<_, _>>();
        let earlier = if starts.len() > 1 {
            starts.values().next().copied()
        } else {
            None
        };
        let status = if review.approved.is_empty() {
            "unconfirmed"
        } else if review.available.is_empty() || earlier.is_some() {
            "needsReview"
        } else {
            "confirmed"
        };
        let initial = review.initial_scene(relation, &first, &ranks, &cache);
        let stale_reason = if status != "needsReview" {
            None
        } else if review.approved.iter().any(|id| cache[id].scenes.is_empty()) {
            Some(StaleReason::Unverifiable)
        } else if let Some(scene) = review
            .approved
            .iter()
            .flat_map(|id| &cache[id].scenes)
            .find(|id| !ranks.contains_key(id.as_str()))
        {
            Some(if revisions::scene_exists(conn, project, scene)? {
                StaleReason::SceneMoved
            } else {
                StaleReason::SceneDeleted
            })
        } else if review
            .approved
            .iter()
            .any(|id| cache[id].content_changed_relations.contains(&relation.relation_id))
        {
            Some(StaleReason::ContentChanged)
        } else if earlier.is_some() {
            Some(StaleReason::SceneMoved)
        } else {
            Some(StaleReason::Unverifiable)
        };
        rows.push(Row {
            relation,
            status,
            current_scenes: starts.into_values().map(scene).collect(),
            earlier_approved_scene_id: earlier,
            initial_scene: initial.ok().map(scene),
            initial_scene_reason: initial.err(),
            stale_reason,
            approved_revision_ids: &review.approved,
        });
    }
    Ok(json!({
        "rows": rows, "nextCursor": page.next, "excludedRelationCount": page.excluded,
        "skippedNameRecordCount": first.skipped_names.len(),
        "affectedRelations": affected, "excludedByRevision": excluded,
    }))
}
