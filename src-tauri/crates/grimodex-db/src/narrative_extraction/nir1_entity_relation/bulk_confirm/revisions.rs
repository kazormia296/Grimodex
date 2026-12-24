use super::*;

// Cache membership and anchors, never the evidence or Decision body.
#[derive(Default)]
pub(super) struct Revision {
    pub members: BTreeSet<String>,
    pub scenes: Vec<String>,
    pub available: bool,
}

fn load(conn: &Connection, project: &str, id: &str, approved: bool) -> anyhow::Result<Revision> {
    if approved {
        if let Nir1EntityRelationRevisionRead::Available(revision) =
            read_nir1_entity_relation_revision(conn, project, id)?
        {
            return Ok(Revision::from_bundle(revision.bundle, true));
        }
    }
    // Historical decisions include revoked and pre-restore Revisions.
    let payload = read_stored_revision_document::<StoredNir1EntityRelationPayload>(
        conn,
        id,
        STORED_PAYLOAD_SQL,
    )?;
    match payload {
        StoredDocument::Parsed(Ok(p))
            if p.schema_version == 1
                && p.kind == NIR1_ENTITY_RELATION_PROPOSAL_KIND
                && p.producer == ENTITY_RELATION_PRODUCER
                && p.project_id == project
                && p.bundle.project_id == project
                && p.revision_id == id
                && p.bundle.revision_id == id =>
        {
            Ok(Revision::from_bundle(p.bundle, false))
        }
        StoredDocument::Parsed(Err(error)) if is_validation_terminated(&error) => Err(error),
        _ => Ok(Revision::default()),
    }
}

impl Revision {
    fn from_bundle(bundle: EntityRelationBundle, available: bool) -> Self {
        let scenes = typed_anchor_scene_ids(&bundle)
            .unwrap_or_default()
            .into_iter()
            .map(str::to_owned)
            .collect();
        Self {
            members: bundle
                .relations
                .into_iter()
                .map(|edge| edge.edge_id)
                .collect(),
            scenes,
            available,
        }
    }
}

#[derive(Default)]
pub(super) struct Review {
    pub approved: Vec<String>,
    pub available: Vec<String>,
    pub latest: BTreeSet<Option<String>>,
}

pub(super) fn review(
    conn: &Connection,
    project: &str,
    relation: &str,
    cache: &mut HashMap<String, Revision>,
) -> anyhow::Result<Review> {
    let mut query = conn.prepare_cached(
        "SELECT r.id, p.status='approved' AND p.current_revision_id=r.id AS approved, MAX(d.created_at) AS last_at
           FROM narrative_dependency_edges e
           JOIN narrative_proposal_revisions r ON r.id=e.consumer_key
           JOIN narrative_proposals p ON p.id=r.proposal_id
           JOIN narrative_proposal_sets s ON s.id=p.proposal_set_id AND s.project_id=e.project_id
           JOIN narrative_extraction_runs run ON run.id=s.run_id AND run.project_id=s.project_id
           LEFT JOIN narrative_proposal_decisions d ON d.proposal_id=p.id AND d.revision_id=r.id
            AND d.decision='approved' AND d.actor_kind='human' AND d.actor_id='electron:human-review'
          WHERE e.project_id=?1 AND e.source_object_identity=?2 AND e.consumer_kind='proposal-revision'
            AND s.set_kind=?3 AND run.surface_path_id=?4 AND r.origin_kind=?5
          GROUP BY r.id HAVING approved OR last_at IS NOT NULL
          ORDER BY approved DESC, last_at DESC, r.id",
    )?;
    let mut rows = query.query(params![
        project,
        format!("codex-relation:{relation}"),
        NIR1_ENTITY_RELATION_SET_KIND,
        NIR1_ENTITY_RELATION_REVIEW_SURFACE_PATH,
        NIR1_ENTITY_RELATION_REVISION_ORIGIN
    ])?;
    let mut result = Review::default();
    let mut latest = None;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let approved: bool = row.get(1)?;
        let at: Option<String> = row.get(2)?;
        if !approved && (!result.approved.is_empty() || (latest.is_some() && at != latest)) {
            break;
        }
        if !cache.contains_key(&id) {
            cache.insert(id.clone(), load(conn, project, &id, approved)?);
        }
        let rev = &cache[&id];
        if (!rev.members.is_empty() || !rev.scenes.is_empty()) && !rev.members.contains(relation) {
            continue;
        }
        if approved && rev.members.contains(relation) {
            if rev.available {
                result.available.push(id.clone());
            }
            result.approved.push(id);
        } else if at.is_some() {
            // An unreadable candidate may block a suggestion, but never grants membership.
            let scene = match rev.scenes.as_slice() {
                [scene] => Some(scene.clone()),
                _ => None,
            };
            result.latest.insert(scene);
            latest = at;
        }
    }
    result.approved.sort();
    result.available.sort();
    Ok(result)
}

impl Review {
    pub(super) fn initial_scene<'a>(
        &'a self,
        relation: &catalog::Relation,
        first: &'a HashMap<String, String>,
        ranks: &HashMap<&str, u64>,
        cache: &'a HashMap<String, Revision>,
    ) -> Option<&'a str> {
        let from = first.get(&relation.from.id)?;
        let to = first.get(&relation.to.id)?;
        if !self.approved.is_empty() {
            // No fallback to a remaining or computed start if an anchor disappeared.
            let mut last = None;
            for id in &self.approved {
                let anchors = &cache[id].scenes;
                if anchors.is_empty() {
                    return None;
                }
                for scene in anchors {
                    let rank = *ranks.get(scene.as_str())?;
                    last = last.max(Some((rank, scene.as_str())));
                }
            }
            return last.map(|(_, scene)| scene);
        }
        match self.latest.len() {
            0 => Some(if ranks[from.as_str()] > ranks[to.as_str()] {
                from
            } else {
                to
            }),
            1 => self
                .latest
                .first()?
                .as_deref()
                .filter(|id| ranks.contains_key(*id)),
            _ => None,
        }
    }
}

/// The union is page-local; available alternatives for each member may be off-page.
pub(super) fn impacts(
    conn: &Connection,
    project: &str,
    approved: BTreeSet<&str>,
    cache: &mut HashMap<String, Revision>,
) -> anyhow::Result<(Vec<Value>, Vec<Value>)> {
    let members = approved
        .iter()
        .flat_map(|id| cache[*id].members.iter().map(String::as_str))
        .collect();
    let visibility = catalog::visibility(conn, project, &members)?;
    let mut excluded = Vec::new();
    for id in approved {
        let count = cache[id]
            .members
            .iter()
            .filter(|member| visibility.get(*member) == Some(&false))
            .count();
        excluded.push(json!({"revisionId":id, "excludedRelationCount":count}));
    }
    let mut affected = Vec::new();
    for (id, visible) in visibility {
        if visible {
            let versions = review(conn, project, &id, cache)?;
            affected.push(json!({"relationId":id,"availableRevisionIds":versions.available}));
        }
    }
    Ok((affected, excluded))
}
