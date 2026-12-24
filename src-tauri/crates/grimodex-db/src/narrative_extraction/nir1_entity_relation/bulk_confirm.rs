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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row<'a> {
    #[serde(flatten)]
    relation: &'a Relation,
    status: &'static str,
    current_scenes: Vec<Scene<'a>>,
    earlier_approved_scene_id: Option<&'a str>,
    initial_scene: Option<Scene<'a>>,
    approved_revision_ids: &'a [String],
}

pub fn read_nir1_entity_relation_bulk_review_list(
    conn: &Connection,
    project: &str,
    cursor: Option<&str>,
    limit: usize,
) -> anyhow::Result<Value> {
    let page = catalog::page(conn, project, cursor, limit)?;
    let scope = load_live_project_scope_authority_with_scene_bindings(
        conn,
        project,
        &format!("project:scope-authority:{project}"),
    )?;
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
    let reviews = page
        .rows
        .iter()
        .map(|r| revisions::review(conn, project, &r.relation_id, &mut cache))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let approved = reviews
        .iter()
        .flat_map(|r| r.approved.iter().map(String::as_str))
        .collect();
    let (affected, excluded) = revisions::impacts(conn, project, approved, &mut cache)?;
    let scene = |id| Scene {
        scene_id: id,
        scope_unset: scope.scene_bindings.get(id).is_none_or(|s| {
            s.compatibility_marker != NarrativeScopeCompatibilityMarkerV1::Explicit
        }),
    };
    let mut rows = Vec::new();
    for (relation, review) in page.rows.iter().zip(&reviews) {
        let ordered = |ids: &[String]| {
            ids.iter()
                .flat_map(|id| &cache[id].scenes)
                .filter_map(|id| Some((*ranks.get(id.as_str())?, id.as_str())))
                .collect::<BTreeMap<_, _>>()
        };
        let starts = ordered(&review.approved);
        let earlier = if starts.len() > 1 {
            starts.into_values().next()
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
        rows.push(Row {
            relation,
            status,
            current_scenes: ordered(&review.available)
                .into_values()
                .map(scene)
                .collect(),
            earlier_approved_scene_id: earlier,
            initial_scene: review
                .initial_scene(relation, &first, &ranks, &cache)
                .map(scene),
            approved_revision_ids: &review.approved,
        });
    }
    Ok(json!({
        "rows": rows, "nextCursor": page.next, "excludedRelationCount": page.excluded,
        "affectedRelations": affected, "excludedByRevision": excluded,
    }))
}
