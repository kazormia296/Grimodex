use super::*;

const RELATIONS: &str = "FROM codex_relations r
    JOIN codex_entries a ON a.id=r.from_codex_id AND a.project_id=r.project_id
    JOIN codex_entries b ON b.id=r.to_codex_id AND b.project_id=r.project_id
    WHERE r.project_id=?1";
const VISIBLE: &str =
    "a.context_mode NOT IN ('hidden','suppress') AND b.context_mode NOT IN ('hidden','suppress')";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Endpoint {
    pub id: String,
    name: String,
    #[serde(rename = "type")]
    kind: String,
    summary: Option<String>,
    updated_at: String,
}

fn endpoint(row: &rusqlite::Row<'_>, start: usize) -> rusqlite::Result<Endpoint> {
    Ok(Endpoint {
        id: row.get(start)?,
        name: row.get(start + 1)?,
        kind: row.get(start + 2)?,
        summary: summary_plain_opt(row.get::<_, Option<String>>(start + 3)?.as_deref()),
        updated_at: row.get(start + 4)?,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Relation {
    pub relation_id: String,
    #[serde(skip)]
    created_at: String,
    version: i64,
    updated_at: String,
    relation_type: String,
    label: Option<String>,
    inverse_label: Option<String>,
    directionality: String,
    pub from: Endpoint,
    pub to: Endpoint,
}

pub(super) struct Page {
    pub rows: Vec<Relation>,
    pub next: Option<String>,
    pub excluded: i64,
}

pub(super) fn page(
    conn: &Connection,
    project: &str,
    cursor: Option<&str>,
    limit: usize,
) -> anyhow::Result<Page> {
    anyhow::ensure!(
        !conn.is_autocommit(),
        "NIR1_ENTITY_RELATION_REQUIRES_READ_TRANSACTION"
    );
    anyhow::ensure!(
        !project.is_empty() && project.trim() == project && (1..=50).contains(&limit),
        "NIR1_ENTITY_RELATION_INVALID_READ_REQUEST"
    );
    let key = if let Some(raw) = cursor {
        let (owner, at, id): (String, String, String) = serde_json::from_str(raw)
            .map_err(|_| anyhow::anyhow!("NIR1_ENTITY_RELATION_INVALID_CURSOR"))?;
        anyhow::ensure!(
            owner == project && raw.trim() == raw,
            "NIR1_ENTITY_RELATION_INVALID_CURSOR"
        );
        (Some(at), Some(id))
    } else {
        (None, None)
    };
    let excluded = conn.query_row(
        &format!("SELECT COUNT(*) {RELATIONS} AND NOT ({VISIBLE})"),
        [project],
        |row| row.get(0),
    )?;
    let mut query = conn.prepare(&format!(
        "SELECT r.id,r.created_at,r.version,r.updated_at,r.relation_type,r.label,r.inverse_label,r.directionality,
                a.id,a.name,a.type,a.summary,a.updated_at,b.id,b.name,b.type,b.summary,b.updated_at
           {RELATIONS} AND ({VISIBLE}) AND (?2 IS NULL OR (r.created_at,r.id)>(?2,?3))
          ORDER BY r.created_at,r.id LIMIT ?4"))?;
    let mut rows = query
        .query_map(params![project, key.0, key.1, limit as i64 + 1], |row| {
            Ok(Relation {
                relation_id: row.get(0)?,
                created_at: row.get(1)?,
                version: row.get(2)?,
                updated_at: row.get(3)?,
                relation_type: row.get(4)?,
                label: row.get(5)?,
                inverse_label: row.get(6)?,
                directionality: row.get(7)?,
                from: endpoint(row, 8)?,
                to: endpoint(row, 13)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next = if rows.len() > limit {
        rows.pop();
        let last = &rows[limit - 1];
        Some(serde_json::to_string(&(
            project,
            &last.created_at,
            &last.relation_id,
        ))?)
    } else {
        None
    };
    Ok(Page {
        rows,
        next,
        excluded,
    })
}

pub(super) fn visibility(
    conn: &Connection,
    project: &str,
    ids: &BTreeSet<&str>,
) -> anyhow::Result<BTreeMap<String, bool>> {
    let mut query = conn.prepare(&format!(
        "SELECT r.id, ({VISIBLE}) {RELATIONS} AND r.id IN (SELECT value FROM json_each(?2))"
    ))?;
    let rows = query.query_map(params![project, serde_json::to_string(ids)?], |row| {
        Ok((row.get(0)?, row.get(1)?))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
