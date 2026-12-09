use std::collections::HashSet;

use rusqlite::{params, Connection, Row};
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

use crate::identity_correction_resolve::{
    is_ecmascript_trim_char, normalize_surface, BindingResolution, SurfaceRules,
    ECMASCRIPT_TRIM_CHARS,
};

#[cfg(test)]
mod tests;

const MAX_WORDS: usize = 8;
const MAX_SURFACE_UTF16: usize = 512;
const CODEX_FETCH_LIMIT: i64 = 4;
const SCENE_FETCH_LIMIT: i64 = 4;
const CODEX_REPLACE_LIMIT: usize = 2;
const SCENE_REPLACE_LIMIT: usize = 2;

pub(super) fn augment(
    conn: &Connection,
    project_id: &str,
    query: &str,
    limit: usize,
    ordinary: &mut Vec<Value>,
) {
    let surfaces = search_surfaces(query);
    if surfaces.is_empty() {
        return;
    }
    // An optional lookup failure leaves ordinary results intact and keeps diagnostics local.
    let Ok((scenes, codex)) = additional_rows(conn, project_id, &surfaces, ordinary) else {
        return;
    };
    let scenes = make_room(ordinary, "scene", scenes, limit, SCENE_REPLACE_LIMIT);
    let codex = make_room(ordinary, "codex", codex, limit, CODEX_REPLACE_LIMIT);
    ordinary.extend(scenes);
    ordinary.extend(codex);
}

fn search_surfaces(query: &str) -> Vec<&str> {
    let query = query.trim_matches(is_ecmascript_trim_char);
    let mut seen = HashSet::new();
    let mut include = |surface: &&str| {
        !surface.is_empty()
            && surface.encode_utf16().take(MAX_SURFACE_UTF16 + 1).count() <= MAX_SURFACE_UTF16
            && seen.insert(normalize_surface(surface))
    };
    let mut surfaces = Vec::new();
    if include(&query) {
        surfaces.push(query);
    }
    surfaces.extend(
        query
            .split(is_ecmascript_trim_char)
            .filter(include)
            .take(MAX_WORDS),
    );
    surfaces
}

fn additional_rows(
    conn: &Connection,
    project_id: &str,
    surfaces: &[&str],
    ordinary: &[Value],
) -> anyhow::Result<(Vec<Value>, Vec<Value>)> {
    let tx = conn.unchecked_transaction()?;
    let targets = resolve_targets(&tx, project_id, surfaces)?;
    if targets.is_empty() {
        tx.commit()?;
        return Ok((Vec::new(), Vec::new()));
    }

    let targets = serde_json::to_string(&targets)?;
    let ordinary_codex = serde_json::to_string(&ordinary_ids(ordinary, "codex"))?;
    let ordinary_scenes = serde_json::to_string(&ordinary_ids(ordinary, "scene"))?;
    let codex = codex_rows(&tx, project_id, &targets, &ordinary_codex)?;
    let scenes = scene_rows(&tx, project_id, &targets, &ordinary_scenes)?;
    tx.commit()?;
    Ok((scenes, codex))
}

fn ordinary_ids<'a>(ordinary: &'a [Value], kind: &str) -> Vec<&'a str> {
    ordinary
        .iter()
        .filter(|row| row["sourceType"] == kind)
        .filter_map(|row| row["id"].as_str())
        .collect()
}

fn resolve_targets(
    conn: &Connection,
    project_id: &str,
    surfaces: &[&str],
) -> anyhow::Result<Vec<String>> {
    let rules = SurfaceRules::load(conn, project_id)?;
    let mut bindings: Vec<_> = surfaces
        .iter()
        .filter_map(|surface| match rules.resolve_binding(surface, None) {
            BindingResolution::Bound { entry_id, .. } => Some((name_key(surface), entry_id)),
            _ => None,
        })
        .collect();
    if !bindings.is_empty() {
        let mut statement =
            conn.prepare("SELECT id, name, aliases FROM codex_entries WHERE project_id = ?1")?;
        let mut entries = statement.query([project_id])?;
        while let Some(row) = entries.next()? {
            let id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let aliases: Option<String> = row.get(2)?;
            let name = name_key(&name);
            bindings.retain(|(surface, target)| *surface != name || *target == id);
            if let Some(raw) = aliases.filter(|raw| !raw.is_empty()) {
                match serde_json::from_str::<Vec<Value>>(&raw) {
                    Ok(aliases) => {
                        for alias in aliases.iter().filter_map(Value::as_str) {
                            let key = name_key(alias);
                            bindings.retain(|(surface, target)| *surface != key || *target == id);
                        }
                    }
                    Err(_) => {
                        let key = name_key(&raw);
                        bindings.retain(|(surface, target)| {
                            *target == id || !key.contains(surface.as_str())
                        });
                    }
                }
            }
            if bindings.is_empty() {
                break;
            }
        }
    }
    let mut seen = HashSet::new();
    Ok(bindings
        .into_iter()
        .map(|(_, entry_id)| entry_id)
        .filter(|entry_id| seen.insert(entry_id.clone()))
        .collect())
}

fn name_key(name: &str) -> String {
    // Match codexIntegrity.normalizeSurface, including Unicode lowercasing before NFC.
    name.trim_matches(is_ecmascript_trim_char)
        .to_lowercase()
        .nfc()
        .collect()
}

fn codex_rows(
    conn: &Connection,
    project_id: &str,
    targets: &str,
    ordinary: &str,
) -> rusqlite::Result<Vec<Value>> {
    let mut statement = conn.prepare(
        "SELECT entry.id, entry.name, COALESCE(entry.summary, '')
           FROM json_each(?2) target
           JOIN codex_entries entry ON entry.id = target.value
          WHERE entry.project_id = ?1
            AND entry.id NOT IN (SELECT value FROM json_each(?3))
          ORDER BY target.key LIMIT ?4",
    )?;
    let rows = statement.query_map(
        params![project_id, targets, ordinary, CODEX_FETCH_LIMIT],
        |row| search_row(row, "codex"),
    )?;
    rows.collect()
}

fn scene_rows(
    conn: &Connection,
    project_id: &str,
    targets: &str,
    ordinary: &str,
) -> rusqlite::Result<Vec<Value>> {
    // Actual pins are independent evidence. Semantic index hits only nominate candidates;
    // verify the explicit mark for the indexed target in the current body.
    let mut statement = conn.prepare(
        "WITH targets AS (SELECT value AS id FROM json_each(?2)),
              pinned_scenes AS (
                  SELECT pin.scene_id FROM targets
                  JOIN scene_codex_pins pin ON pin.entry_id = targets.id
              ),
              semantic_links AS (
                  SELECT mention.scene_id, mention.codex_entry_id FROM targets
                  JOIN scene_codex_mentions mention ON mention.codex_entry_id = targets.id
                  WHERE mention.source = 'semantic'
              ),
              candidates AS (
                  SELECT scene_id FROM pinned_scenes
                  UNION
                  SELECT scene_id FROM semantic_links
              )
         SELECT scene.id, scene.title, COALESCE(scene.synopsis, '')
           FROM candidates
           CROSS JOIN tree_nodes scene ON scene.id = candidates.scene_id
          WHERE scene.project_id = ?1 AND scene.node_type = 'scene'
            AND scene.archived_at IS NULL
            AND scene.id NOT IN (SELECT value FROM json_each(?3))
            AND CASE WHEN scene.id IN pinned_scenes THEN 1
                     WHEN (instr(scene.content, 'codexSemanticLink') > 0
                            OR instr(scene.content, char(92) || 'u') > 0)
                            AND json_valid(scene.content) THEN EXISTS (
                     WITH RECURSIVE nodes(node) AS (
                         SELECT scene.content
                         UNION ALL
                         SELECT child.value FROM nodes, json_each(nodes.node, '$.content') child
                          WHERE json_type(nodes.node, '$.content') = 'array' AND child.type = 'object'
                     )
                     SELECT 1 FROM nodes, json_each(nodes.node, '$.marks') mark
                      WHERE json_type(nodes.node, '$.marks') = 'array'
                        AND CASE WHEN mark.type = 'object' THEN
                            json_extract(mark.value, '$.type') = 'codexSemanticLink'
                            AND json_type(mark.value, '$.attrs.entryId') = 'text'
                            AND trim(json_extract(mark.value, '$.attrs.entryId'), ?5) IN (
                                SELECT codex_entry_id FROM semantic_links WHERE scene_id = scene.id
                            )
                        END
                        AND trim(CASE json_extract(nodes.node, '$.type')
                            WHEN 'text' THEN json_extract(nodes.node, '$.text')
                            WHEN 'ruby' THEN json_extract(nodes.node, '$.attrs.base')
                            WHEN 'mention' THEN COALESCE(json_extract(nodes.node, '$.attrs.label'),
                                                         json_extract(nodes.node, '$.attrs.id'))
                        END, ?5) <> ''
                 ) ELSE 0 END
          ORDER BY scene.id LIMIT ?4",
    )?;
    let rows = statement.query_map(
        params![
            project_id,
            targets,
            ordinary,
            SCENE_FETCH_LIMIT,
            ECMASCRIPT_TRIM_CHARS,
        ],
        |row| search_row(row, "scene"),
    )?;
    rows.collect()
}

fn search_row(row: &Row<'_>, kind: &str) -> rusqlite::Result<Value> {
    Ok(json!({
        "sourceType": kind,
        "id": row.get::<_, String>(0)?,
        "title": row.get::<_, String>(1)?,
        "excerpt": row.get::<_, String>(2)?,
    }))
}

fn make_room(
    ordinary: &mut Vec<Value>,
    kind: &str,
    mut additions: Vec<Value>,
    limit: usize,
    replace_limit: usize,
) -> Vec<Value> {
    let count = ordinary
        .iter()
        .filter(|row| row["sourceType"] == kind)
        .count();
    let open_slots = limit.saturating_sub(count);
    let extras = additions
        .len()
        .min(open_slots.max(replace_limit.min(open_slots + count.saturating_sub(1))));
    let dropped = extras.saturating_sub(open_slots);
    additions.truncate(extras);
    let mut keep = count - dropped;
    ordinary.retain(|row| {
        if row["sourceType"] != kind {
            return true;
        }
        let retain = keep > 0;
        keep = keep.saturating_sub(1);
        retain
    });
    additions
}
