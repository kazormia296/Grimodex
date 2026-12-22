use super::super::chronicle_event_origin::chronicle_event_origin;
use super::*;
use FieldMark::{AuthorChanged, NotChanged, Undeterminable};

struct Edge {
    base: i64,
    result: i64,
    create: bool,
    manual: bool,
    before: Value,
    after: Value,
}

fn history(conn: &Connection, project: &str, event: &str) -> Result<Vec<Edge>> {
    let mut stmt = conn.prepare(
        "SELECT base_version, result_version, op_kind='create' AND before_json IS NULL,
                surface='manual', before_json, after_json
           FROM undo_journal WHERE project_id=?1 AND entity_kind='event' AND entity_id=?2
          ORDER BY created_at, id",
    )?;
    let rows = stmt.query_map([project, event], |r| {
        let snapshot = |i: usize| -> rusqlite::Result<Value> {
            Ok(r.get_ref(i)?
                .as_str()
                .ok()
                .and_then(|text| serde_json::from_str(text).ok())
                .unwrap_or(Value::Null))
        };
        Ok(Edge {
            base: r.get(0)?,
            result: r.get(1)?,
            create: r.get(2)?,
            manual: r.get(3)?,
            before: snapshot(4)?,
            after: snapshot(5)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn event_data<'a>(snapshot: &'a Value, project: &str, event: &str) -> Option<&'a Value> {
    let data = snapshot.get("eventData")?;
    (data["id"] == event
        && data["projectId"] == project
        && data["title"].is_string()
        && matches!(data.get("note"), Some(Value::String(_) | Value::Null)))
    .then_some(data)
}

// None は両欄を確定する失敗。値の不一致と旧形式は、その欄だけで止める。
fn marks(
    edges: &[Edge],
    project: &str,
    event: &str,
    version: i64,
    title: &Value,
    note: &Value,
) -> Option<[FieldMark; 2]> {
    let mut steps = HashMap::new();
    let creations = edges.iter().filter(|e| e.create).count();
    for edge in edges {
        if edge.create || edge.base != edge.result {
            steps
                .entry(edge.result)
                .and_modify(|step| *step = None)
                .or_insert(Some(edge));
        }
    }
    let walk = |key: &str, current: &Value, placeholder: bool| {
        let mut v = version;
        loop {
            let edge = steps.get(&v).copied().flatten()?;
            let (before, after) = if edge.create {
                if creations != 1 {
                    return None;
                }
                (None, Some(event_data(&edge.after, project, event)?))
            } else if edge.before.get("eventData").is_some()
                || edge.after.get("eventData").is_some()
            {
                let before = event_data(&edge.before, project, event)?;
                let after = event_data(&edge.after, project, event)?;
                if before.get("version").is_none() || after.get("version").is_none() {
                    return Some(Undeterminable);
                }
                (Some(before), Some(after))
            } else {
                if edge.before["eventId"] != event
                    || edge.after["eventId"] != event
                    || !edge.before["participants"].is_array()
                    || !edge.after["participants"].is_array()
                {
                    return None;
                }
                (None, None)
            };
            if !edge.create && edge.base >= v {
                return None;
            }
            if let Some(after) = after {
                if &after[key] != current {
                    return Some(Undeterminable);
                }
                let Some(before) = before else {
                    return Some(NotChanged);
                };
                if before[key] != after[key] {
                    return Some(if edge.manual && !placeholder {
                        AuthorChanged
                    } else {
                        NotChanged
                    });
                }
            }
            v = edge.base;
        }
    };
    Some([
        walk(
            "title",
            title,
            matches!(title.as_str(), Some("新しいイベント" | "New event" | "")),
        )?,
        walk("note", note, note.is_null() || note == "")?,
    ])
}

pub(super) fn events(conn: &Connection, project: &str) -> Result<Vec<AuthorEventInput>> {
    let restored: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM narrative_semantic_epochs WHERE project_id=?1 AND reason='restore')
             OR EXISTS(SELECT 1 FROM narrative_change_transactions t
                       JOIN narrative_change_events m ON m.project_id=t.project_id AND m.transaction_id=t.id
                         AND m.canonical_sequence=t.source_change_event_sequence
                      WHERE t.project_id=?1 AND t.origin='restore' AND t.source_domain='project.snapshot.restore'
                        AND json_extract(m.object_key_json,'$.kind')='project'
                        AND json_extract(m.structural_impact_json,'$.event')='project-restored')",
        [project], |r| r.get(0)).optional()?.unwrap_or_default();
    let mut stmt =
        conn.prepare("SELECT id,title,note,version FROM events WHERE project_id=?1 ORDER BY id")?;
    let rows = stmt.query_map([project], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<String>>(2)?,
            r.get::<_, i64>(3)?,
        ))
    })?;
    let mut links = conn.prepare(
        "SELECT l.scene_id FROM scene_events l JOIN tree_nodes n ON l.scene_id=n.id
          WHERE n.project_id=?1 AND n.node_type='scene' AND l.event_id=?2 ORDER BY l.scene_id",
    )?;
    let mut events = Vec::new();
    for row in rows {
        let (id, title, note, version) = row?;
        let edges = history(conn, project, &id)?;
        let hand_made = match chronicle_event_origin(conn, project, &id) {
            Ok(Some(_)) => HandMadeVerdict::NotHandMade,
            Err(e) if conversion(&e) => HandMadeVerdict::Undeterminable,
            Err(e) => return Err(e.into()),
            Ok(None) => match edges.iter().find(|edge| edge.create) {
                None => HandMadeVerdict::Undeterminable,
                Some(edge) if edge.manual => HandMadeVerdict::HandMade,
                Some(_) => HandMadeVerdict::NotHandMade,
            },
        };
        let [title, note] = if restored {
            None
        } else {
            marks(
                &edges,
                project,
                &id,
                version,
                &Value::String(title),
                &Value::from(note),
            )
        }
        .unwrap_or([Undeterminable; 2]);
        let scene_ids = links
            .query_map([project, &id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        events.push(AuthorEventInput {
            event_id: id,
            hand_made,
            title,
            note,
            scene_ids,
        });
    }
    Ok(events)
}
