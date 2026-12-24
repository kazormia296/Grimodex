use super::*;

// Cache membership and anchors, never the evidence or Decision body.
#[derive(Default)]
pub(super) struct Revision {
    pub members: BTreeSet<String>,
    pub scenes: Vec<String>,
    pub available: bool,
}

fn load(
    conn: &Connection,
    project: &str,
    id: &str,
    approved: bool,
    reads: &RegistrationProjectReads<'_>,
) -> anyhow::Result<Revision> {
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
            let mut revision = Revision::from_bundle(&p.bundle);
            revision.available = approved
                && matches!(
                    read_typed_revision_core_with_scope_authority(
                        conn,
                        project,
                        (id, Some(p)),
                        false,
                        ProjectReadSource::Registration(reads),
                        DecisionRead::Approval,
                        |_, _| Ok(()),
                    )?,
                    TypedRevisionCoreRead::Available(())
                );
            Ok(revision)
        }
        StoredDocument::Parsed(Err(error)) if is_validation_terminated(&error) => Err(error),
        _ => Ok(Revision::default()),
    }
}

impl Revision {
    fn from_bundle(bundle: &EntityRelationBundle) -> Self {
        let scenes = typed_anchor_scene_ids(bundle)
            .unwrap_or_default()
            .into_iter()
            .map(str::to_owned)
            .collect();
        Self {
            members: bundle
                .relations
                .iter()
                .map(|edge| edge.edge_id.clone())
                .collect(),
            scenes,
            available: false,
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
    reads: &RegistrationProjectReads<'_>,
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
        let rev = match cache.entry(id.clone()) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(load(conn, project, &id, approved, reads)?)
            }
        };
        if (!rev.members.is_empty() || !rev.scenes.is_empty()) && !rev.members.contains(relation) {
            continue;
        }
        // Keep an unreadable approval as a blocker, never as an available start.
        if approved {
            if rev.available {
                result.available.push(id.clone());
            }
            result.approved.push(id);
        } else if at.is_some() {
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
        first: &'a appearances::Appearances,
        ranks: &HashMap<&str, u64>,
        cache: &'a HashMap<String, Revision>,
    ) -> Result<&'a str, InitialSceneReason> {
        use InitialSceneReason::Unverifiable;
        if self.approved.iter().any(|id| cache[id].scenes.is_empty()) {
            return Err(Unverifiable);
        }
        let from = first.get(&relation.from.id)?;
        let to = first.get(&relation.to.id)?;
        if !self.approved.is_empty() {
            // No fallback to a remaining or computed start if an anchor disappeared.
            let mut last = None;
            for scene in self.approved.iter().flat_map(|id| &cache[id].scenes) {
                let rank = *ranks.get(scene.as_str()).ok_or(Unverifiable)?;
                last = last.max(Some((rank, scene.as_str())));
            }
            return last.map(|(_, scene)| scene).ok_or(Unverifiable);
        }
        match self.latest.len() {
            0 => Ok(if ranks[from] > ranks[to] { from } else { to }),
            1 => self
                .latest
                .first()
                .and_then(Option::as_deref)
                .filter(|id| ranks.contains_key(*id))
                .ok_or(Unverifiable),
            _ => Err(Unverifiable),
        }
    }
}

/// The union is page-local; available alternatives for each member may be off-page.
pub(super) fn impacts(
    conn: &Connection,
    project: &str,
    reviews: &BTreeMap<&str, Review>,
    reads: &RegistrationProjectReads<'_>,
    cache: &mut HashMap<String, Revision>,
) -> anyhow::Result<(Vec<Value>, Vec<Value>)> {
    let approved: BTreeSet<_> = reviews
        .values()
        .flat_map(|r| r.approved.iter().map(String::as_str))
        .collect();
    let mut visibility = BTreeMap::new();
    let mut off_page = BTreeSet::new();
    for member in approved.iter().flat_map(|id| &cache[*id].members) {
        if reviews.contains_key(member.as_str()) {
            visibility.insert(member.clone(), true);
        } else {
            off_page.insert(member.as_str());
        }
    }
    if !off_page.is_empty() {
        visibility.extend(catalog::visibility(conn, project, &off_page)?);
    }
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
            let other;
            let versions = match reviews.get(id.as_str()) {
                Some(row) => row,
                None => {
                    other = review(conn, project, &id, reads, cache)?;
                    &other
                }
            };
            affected.push(json!({"relationId":id,"availableRevisionIds":versions.available}));
        }
    }
    Ok((affected, excluded))
}
