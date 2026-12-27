use super::*;

// Cache membership and anchors, never the evidence or Decision body.
#[derive(Default)]
pub(super) struct Revision {
    pub members: BTreeSet<String>,
    pub scenes: Vec<String>,
    pub available: bool,
    pub move_candidate: bool,
    pub content_changed_relations: HashSet<String>,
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
            let mut members_unchanged = false;
            if approved {
                let changes = source_changes(conn, project, &p.bundle)?;
                members_unchanged = !changes.any_entity && changes.relations.is_empty();
                revision.content_changed_relations = changes.relations;
            }
            let typed = read_typed_revision_core_with_scope_authority(
                conn,
                project,
                (id, Some(p)),
                false,
                ProjectReadSource::Registration(reads),
                DecisionRead::Approval,
                |_, _| Ok(()),
            )?;
            // A Scope generation advance already fails the live source check.
            // Entry and Relation changes report the same reason, so no member
            // of the Revision may have changed.
            revision.move_candidate = members_unchanged
                && matches!(
                    &typed,
                    TypedRevisionCoreRead::Unavailable { reason }
                        if reason == "source-revision-changed"
                );
            revision.available = approved && matches!(typed, TypedRevisionCoreRead::Available(()));
            Ok(revision)
        }
        StoredDocument::Parsed(Err(error)) if is_validation_terminated(&error) => Err(error),
        _ => {
            let mut revision = Revision::default();
            let mut query = conn.prepare_cached(
                "SELECT source_object_identity FROM narrative_dependency_edges
                  WHERE project_id=?1 AND consumer_key=?2 AND consumer_kind='proposal-revision'
                    AND source_object_identity LIKE 'codex-relation:%'",
            )?;
            let rows = query.query_map(params![project, id], |row| row.get::<_, String>(0))?;
            for source in rows {
                if let Some(relation) = source?.strip_prefix("codex-relation:") {
                    revision.members.insert(relation.to_owned());
                }
            }
            Ok(revision)
        }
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
            move_candidate: false,
            content_changed_relations: HashSet::new(),
        }
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum SceneState {
    Deleted,
    Archived,
    Other,
}

pub(super) fn scene_state(
    conn: &Connection,
    project: &str,
    scene: &str,
) -> anyhow::Result<SceneState> {
    let (exists, archived): (bool, bool) = conn.query_row(
        "WITH RECURSIVE path(id,parent_id,archived_at) AS (
             SELECT id,parent_id,archived_at FROM tree_nodes
              WHERE project_id=?1 AND id=?2 AND node_type='scene'
             UNION ALL
             SELECT parent.id,parent.parent_id,parent.archived_at FROM tree_nodes parent
              JOIN path child ON parent.project_id=?1 AND parent.id=child.parent_id
         )
         SELECT EXISTS(SELECT 1 FROM path),
                EXISTS(SELECT 1 FROM path WHERE archived_at IS NOT NULL)",
        params![project, scene],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(if !exists {
        SceneState::Deleted
    } else if archived {
        SceneState::Archived
    } else {
        SceneState::Other
    })
}

struct SourceChanges {
    /// Includes an Entry that no Relation of the Revision names.
    any_entity: bool,
    relations: HashSet<String>,
}

fn source_changes(
    conn: &Connection,
    project: &str,
    bundle: &EntityRelationBundle,
) -> anyhow::Result<SourceChanges> {
    let expected_entities: HashMap<_, _> = bundle
        .entities
        .iter()
        .map(|entity| (entity.entity_id.as_str(), entity.source_token.as_str()))
        .collect();
    let entity_ids: BTreeSet<_> = expected_entities.keys().copied().collect();
    let mut current_entities = HashMap::new();
    let mut query = conn.prepare_cached(
        "SELECT id, updated_at FROM codex_entries
          WHERE project_id=?1 AND id IN (SELECT value FROM json_each(?2))",
    )?;
    let rows = query.query_map(
        params![project, serde_json::to_string(&entity_ids)?],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
    )?;
    for row in rows {
        let (id, updated_at) = row?;
        current_entities.insert(id, updated_at);
    }

    let relation_ids: BTreeSet<_> = bundle
        .relations
        .iter()
        .map(|relation| relation.edge_id.as_str())
        .collect();
    let mut current_relations = HashMap::new();
    let mut query = conn.prepare_cached(
        "SELECT id, version, updated_at FROM codex_relations
          WHERE project_id=?1 AND id IN (SELECT value FROM json_each(?2))",
    )?;
    let rows = query.query_map(
        params![project, serde_json::to_string(&relation_ids)?],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        },
    )?;
    for row in rows {
        let (id, version, updated_at) = row?;
        current_relations.insert(id, (version, updated_at));
    }

    let changed_entities: HashSet<_> = expected_entities
        .iter()
        .filter_map(|(id, token)| {
            let changed = current_entities
                .get(*id)
                .is_none_or(|current| *token != format!("codex:{id}@{current}"));
            changed.then_some(*id)
        })
        .collect();
    let relations = bundle
        .relations
        .iter()
        .filter(|relation| {
            changed_entities.contains(relation.from_entity_id.as_str())
                || changed_entities.contains(relation.to_entity_id.as_str())
                || current_relations
                    .get(&relation.edge_id)
                    .is_none_or(|(version, updated_at)| {
                        relation.source_token
                            != format!("v{version}@{updated_at}:relation:{}", relation.edge_id)
                    })
        })
        .map(|relation| relation.edge_id.clone())
        .collect();
    Ok(SourceChanges {
        any_entity: !changed_entities.is_empty(),
        relations,
    })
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
        use InitialSceneReason::{EndpointAbsent, NameAmbiguous, Unverifiable};
        if self.approved.iter().any(|id| cache[id].scenes.is_empty()) {
            return Err(Unverifiable);
        }
        let (from, to) = match (first.get(&relation.from.id), first.get(&relation.to.id)) {
            (Ok(from), Ok(to)) => (from, to),
            (Err(NameAmbiguous), Err(EndpointAbsent | NameAmbiguous))
            | (Err(EndpointAbsent), Err(NameAmbiguous)) => return Err(NameAmbiguous),
            (Err(NameAmbiguous), Err(reason)) | (Err(reason), Err(NameAmbiguous)) => {
                return Err(reason)
            }
            (Err(reason), _) | (_, Err(reason)) => return Err(reason),
        };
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

/// What the change feed holds for one Scope generation of a Scene.
#[derive(Default)]
struct Generation {
    records: HashSet<String>,
    changes: Vec<(Value, Vec<String>)>,
}

/// Find approvals whose Scope became unavailable solely through recorded tree placement edits.
pub(super) fn moved_revisions(
    conn: &Connection,
    project: &str,
    reviews: &BTreeMap<&str, Review>,
    cache: &HashMap<String, Revision>,
    scope: &super::super::super::project_scope_authority::LiveProjectScopeRead,
) -> anyhow::Result<HashSet<String>> {
    let candidates: BTreeSet<_> = reviews
        .values()
        .filter(|review| review.available.is_empty())
        .flat_map(|review| review.approved.iter())
        .filter(|id| {
            let revision = &cache[*id];
            revision.move_candidate && revision.scenes.len() == 1
        })
        .cloned()
        .collect();
    if candidates.is_empty() {
        return Ok(HashSet::new());
    }

    let mut origins = HashMap::new();
    for id in &candidates {
        let revision = &cache[id];
        let scene = &revision.scenes[0];
        let Some(binding) = scope.scene_bindings.get(scene) else {
            continue;
        };
        if !scope
            .authority
            .mappings
            .iter()
            .any(|mapping| mapping.scene_ref == format!("scene:{scene}"))
        {
            continue;
        }
        let saved: Option<String> = conn
            .query_row(
                "SELECT revision_token FROM narrative_revision_source_basis
                  WHERE revision_id=?1 AND source_kind=?2 AND source_key=?3",
                params![id, projection::SOURCE_KIND, projection::source_key(scene)?],
                |row| row.get(0),
            )
            .optional()?;
        let Some(saved) = saved else {
            continue;
        };
        let first_generation = binding.version.saturating_sub(1_024).max(1);
        let mut origin = None;
        for generation in (first_generation..binding.version).rev() {
            let mut probe = binding.clone();
            probe.version = generation;
            let Ok(token) = projection::build_projection(&probe, &scope.authority)
                .and_then(|value| projection::projection_token(&value))
            else {
                continue;
            };
            if token == saved {
                origin = Some(generation);
                break;
            }
        }
        if let Some(generation) = origin {
            origins.insert(id.clone(), (scene.clone(), generation, binding.version));
        }
    }
    if origins.is_empty() {
        return Ok(HashSet::new());
    }

    let scenes: BTreeSet<_> = origins
        .values()
        .map(|(scene, _, _)| scene.as_str())
        .collect();
    // A Scope record without a tree change still counts towards its generation.
    let mut query = conn.prepare_cached(
        "SELECT json_extract(s.object_key_json,'$.sceneId'), s.after_version, s.id,
                t.object_key_json, t.changed_paths_json
           FROM narrative_change_events s
           LEFT JOIN narrative_change_events t
             ON t.project_id=s.project_id AND t.transaction_id=s.transaction_id
            AND json_extract(t.object_key_json,'$.kind') IN ('scene','component')
          WHERE s.project_id=?1
            AND json_extract(s.object_key_json,'$.kind')='scene-scope'
            AND json_extract(s.object_key_json,'$.sceneId') IN (SELECT value FROM json_each(?2))",
    )?;
    let mut rows = query.query(params![project, serde_json::to_string(&scenes)?])?;
    let mut events = HashMap::<String, HashMap<i64, Generation>>::new();
    while let Some(row) = rows.next()? {
        let scene: String = row.get(0)?;
        let Some(version) = row.get::<_, Option<i64>>(1)? else {
            continue;
        };
        let recorded = events.entry(scene).or_default().entry(version).or_default();
        recorded.records.insert(row.get(2)?);
        let Some(key) = row.get::<_, Option<String>>(3)? else {
            continue;
        };
        let key: Value = serde_json::from_str(&key).unwrap_or(Value::Null);
        let paths: Vec<String> =
            serde_json::from_str(&row.get::<_, String>(4)?).unwrap_or_default();
        recorded.changes.push((key, paths));
    }

    let mut moved = HashSet::new();
    for (id, (scene, generation, current)) in origins {
        let mut ancestors = HashSet::new();
        let mut query = conn.prepare_cached(
            "WITH RECURSIVE path(id,parent_id) AS (
                 SELECT id,parent_id FROM tree_nodes
                  WHERE project_id=?1 AND id=?2 AND node_type='scene'
                 UNION ALL
                 SELECT parent.id,parent.parent_id FROM tree_nodes parent
                  JOIN path child ON parent.project_id=?1 AND parent.id=child.parent_id
             ) SELECT id FROM path",
        )?;
        let rows = query.query_map(params![project, scene], |row| row.get::<_, String>(0))?;
        for row in rows {
            ancestors.insert(row?);
        }
        let Some(scene_events) = events.get(&scene) else {
            continue;
        };
        let explained = (generation + 1..=current).all(|version| {
            let Some(recorded) = scene_events.get(&version) else {
                return false;
            };
            // A Scene created again under its old id restarts at generation 1.
            // With two records it is unknown which change this generation was.
            if recorded.records.len() != 1 {
                return false;
            }
            let placements: Vec<_> = recorded
                .changes
                .iter()
                .filter(|(key, _)| {
                    let target = match key["kind"].as_str() {
                        Some("scene") => key["sceneId"].as_str(),
                        Some("component") => key["componentId"]
                            .as_str()
                            .and_then(|id| id.strip_prefix("tree-node:")),
                        _ => None,
                    };
                    target.is_some_and(|target| ancestors.contains(target))
                })
                .collect();
            !placements.is_empty()
                && placements.iter().all(|(_, paths)| {
                    !paths.is_empty()
                        && paths
                            .iter()
                            .all(|path| matches!(path.as_str(), "/parentId" | "/sortOrder"))
                })
        });
        if explained {
            moved.insert(id);
        }
    }
    Ok(moved)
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
