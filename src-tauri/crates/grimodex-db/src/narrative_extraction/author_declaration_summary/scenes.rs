use super::super::{
    get_current_epoch,
    repository::{
        current_chronicle_run_spec_for_run, load_verified_chronicle_snapshot_payload,
        CHRONICLE_EXTRACT_SURFACE_PATH,
    },
};
use super::*;
use ExtractionStatus::{Confirmed, NotConfirmed};
use NotConfirmedReason::*;

pub(super) struct Adoption {
    pub scenes: Vec<SceneInput>,
    pub runs: HashMap<String, String>,
}

fn check(
    snapshot: &Value,
    project: &str,
    id: &str,
    version: Option<i64>,
    updated: Option<&str>,
    epoch_matches: bool,
) -> ExtractionStatus {
    let origin = &snapshot["origin"];
    if origin["kind"] != "grimodex-project" || origin["projectId"] != project {
        return NotConfirmed(Unknown);
    }
    let key = format!("project:scene:{id}");
    let mut docs = snapshot["documents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|doc| doc["sourceKey"] == key);
    let Some(doc) = docs.next() else {
        return NotConfirmed(SceneNotInSnapshot);
    };
    if docs.next().is_some() {
        return NotConfirmed(SceneNotInSnapshot);
    }
    let origin = &doc["origin"];
    if origin["kind"] != "project-node" || origin["projectId"] != project || origin["nodeId"] != id
    {
        return NotConfirmed(Unknown);
    }
    if version.is_none()
        || origin["sourceVersion"].as_i64() != version
        || updated.is_none()
        || origin["sourceUpdatedAt"].as_str() != updated
        || !epoch_matches
    {
        return NotConfirmed(BodyVersionMismatch);
    }
    Confirmed
}

pub(super) fn adopt(
    conn: &Connection,
    project: &str,
    events: &[AuthorEventInput],
) -> Result<Adoption> {
    let bound: std::collections::BTreeSet<_> =
        events.iter().flat_map(|e| e.scene_ids.iter()).collect();
    let live: HashSet<String> =
        crate::chronicle_read::map_live_scenes(conn, project, |r| r.get(0))?
            .into_iter()
            .collect();
    let epoch = local(get_current_epoch(conn, project), false)?
        .flatten()
        .map(|e| e.id);
    let mut runs = HashMap::new();
    let mut status = HashMap::new();
    let mut stmt = conn.prepare(
        "SELECT r.id,r.status,r.semantic_epoch_id FROM narrative_extraction_runs r
          WHERE r.project_id=?1 AND r.surface_path_id=?2
          ORDER BY julianday(COALESCE(r.completed_at,r.started_at,r.created_at)) DESC, r.id DESC",
    )?;
    let mut scope = conn.prepare(
        "SELECT n.id,n.version,n.updated_at FROM narrative_extraction_runs r
          JOIN json_each(CASE WHEN typeof(r.scope_json)='text' AND json_valid(r.scope_json)
                               AND json_type(r.scope_json,'$.sceneIds')='array'
                              THEN r.scope_json END, '$.sceneIds') j ON j.type='text'
          JOIN tree_nodes n ON n.id=j.value AND n.project_id=r.project_id AND n.node_type='scene'
         WHERE r.project_id=?1 AND r.id=?2",
    )?;
    let rows = stmt.query_map([project, CHRONICLE_EXTRACT_SURFACE_PATH], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get_ref(2)?.as_str().ok().map(str::to_owned),
        ))
    })?;
    for row in rows {
        let (id, state, run_epoch) = row?;
        let mut remaining = Vec::new();
        for item in scope.query_map([project, &id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get_ref(1)?.as_i64().ok(),
                r.get_ref(2)?.as_str().ok().map(str::to_owned),
            ))
        })? {
            let item = item?;
            if !runs.contains_key(&item.0) && status.get(&item.0) != Some(&NotConfirmed(Unknown)) {
                remaining.push(item);
            }
        }
        if remaining.is_empty() {
            continue;
        }
        let spec = local(
            current_chronicle_run_spec_for_run(conn, project, &id),
            false,
        )?;
        let mut payload = None;
        for (scene, version, updated) in remaining {
            let mark = match spec {
                None => NotConfirmed(Unknown),
                Some(true) if state == "completed" => {
                    runs.insert(scene.clone(), id.clone());
                    if !bound.contains(&scene) || !live.contains(&scene) {
                        continue;
                    }
                    if payload.is_none() {
                        payload = Some(
                            local(load_verified_chronicle_snapshot_payload(conn, &id), false)?
                                .unwrap_or_default(),
                        );
                    }
                    check(
                        &payload.as_ref().expect("loaded snapshot")["snapshot"],
                        project,
                        &scene,
                        version,
                        updated.as_deref(),
                        epoch.is_some() && epoch == run_epoch,
                    )
                }
                _ => NotConfirmed(RunNotCompleted),
            };
            status.insert(scene, mark);
        }
    }
    let scenes = bound
        .into_iter()
        .map(|id| SceneInput {
            scene_id: id.clone(),
            extraction: if live.contains(id) {
                status.remove(id).unwrap_or(NotConfirmed(SceneNotInScope))
            } else {
                NotConfirmed(SceneNotInScope)
            },
        })
        .collect();
    Ok(Adoption { scenes, runs })
}
