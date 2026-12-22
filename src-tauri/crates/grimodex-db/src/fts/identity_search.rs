use std::collections::HashSet;
use std::time::{Duration, Instant};

use grimodex_core::summary_document::summary_plain;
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
const RULE_BODY_CHARS: usize = 200_000;
const RULE_SURFACE_LIMIT: usize = 300;
const RULE_MATCH_LIMIT: usize = 8;
const RULE_LOOKUP_TIMEOUT: Duration = Duration::from_millis(150);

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
    let scenes = scene_rows(&tx, project_id, &targets, &ordinary_scenes, None, |row| {
        search_row(row, "scene")
    })?;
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
    let bindings = surfaces
        .iter()
        .filter_map(|surface| match rules.resolve_binding(surface, None) {
            BindingResolution::Bound { entry_id, .. } => Some((name_key(surface), entry_id)),
            _ => None,
        })
        .collect();
    resolve_bindings(conn, project_id, bindings, None)
}

fn resolve_bindings(
    conn: &Connection,
    project_id: &str,
    mut bindings: Vec<(String, String)>,
    deadline: Option<Instant>,
) -> anyhow::Result<Vec<String>> {
    if !bindings.is_empty() {
        let mut statement =
            conn.prepare("SELECT id, name, aliases FROM codex_entries WHERE project_id = ?1")?;
        let mut entries = statement.query([project_id])?;
        while let Some(row) = entries.next()? {
            if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                return Ok(Vec::new());
            }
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
        |row| {
            Ok(json!({
                "sourceType": "codex",
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "excerpt": summary_plain(&row.get::<_, String>(2)?),
            }))
        },
    )?;
    rows.collect()
}

fn scene_rows<T>(
    conn: &Connection,
    project_id: &str,
    targets: &str,
    ordinary: &str,
    allowed: Option<&str>,
    map: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> rusqlite::Result<Vec<T>> {
    // Actual pins are independent evidence. Semantic index hits only nominate candidates;
    // verify the explicit mark for the indexed target in the current body.
    // The panel verifies marks only for its first eligible candidates.
    let candidate_limit = if allowed.is_some() {
        "ORDER BY scene.id LIMIT ?4"
    } else {
        ""
    };
    let mut statement = conn.prepare(&format!(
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
              ),
              eligible_scenes AS (
                  SELECT scene.id, scene.title, scene.synopsis, scene.content
                    FROM candidates
                    CROSS JOIN tree_nodes scene ON scene.id = candidates.scene_id
                   WHERE scene.project_id = ?1 AND scene.node_type = 'scene'
                     AND scene.archived_at IS NULL
                     AND scene.id NOT IN (SELECT value FROM json_each(?3))
                     AND (?6 IS NULL OR scene.id IN (SELECT value FROM json_each(?6)))
                   {candidate_limit}
              )
         SELECT scene.id, scene.title, COALESCE(scene.synopsis, '')
           FROM eligible_scenes scene
          WHERE CASE WHEN scene.id IN pinned_scenes THEN 1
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
    ))?;
    let rows = statement.query_map(
        params![
            project_id,
            targets,
            ordinary,
            SCENE_FETCH_LIMIT,
            ECMASCRIPT_TRIM_CHARS,
            allowed,
        ],
        map,
    )?;
    rows.collect()
}

const RULE_SCENE_ID_UTF16: usize = 200;
const RULE_SCENE_TITLE_UTF16: usize = 512;
const RULE_SCENE_SYNOPSIS_UTF16: usize = 2048;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedRuleScene {
    scene_id: String,
    scene_title: String,
    synopsis: String,
}

/// Read the display projection in the same transaction as the verified saved source.
pub fn related_rule_scenes(
    conn: &Connection,
    source: &crate::narrative_extraction::RetrievalSceneSource,
) -> anyhow::Result<Vec<RelatedRuleScene>> {
    related_rule_scenes_before(conn, source, Instant::now() + RULE_LOOKUP_TIMEOUT)
}

fn related_rule_scenes_before(
    conn: &Connection,
    source: &crate::narrative_extraction::RetrievalSceneSource,
    deadline: Instant,
) -> anyhow::Result<Vec<RelatedRuleScene>> {
    if source.archived {
        return Ok(Vec::new());
    }
    let project_id = &source.project_id;
    let rules = SurfaceRules::load(conn, project_id)?;
    let mut surfaces: Vec<_> = rules.surface_keys().collect();
    if surfaces.is_empty() || Instant::now() >= deadline {
        return Ok(Vec::new());
    }
    surfaces.sort_unstable();
    let text = &source.canonical_source_text;
    let cutoff = text.char_indices().nth(RULE_BODY_CHARS).map(|(at, _)| at);
    let prefix = &text[..cutoff.unwrap_or(text.len())];
    let body = normalize_surface(prefix);
    let end_of_body = cutoff.is_none() || prefix.ends_with(is_ecmascript_trim_char);
    let mut bindings: Vec<_> = surfaces
        .into_iter()
        .take_while(|_| Instant::now() < deadline)
        .filter_map(
            |surface| match rules.resolve_binding(surface, Some(&source.scene_id)) {
                BindingResolution::Bound { entry_id, .. } => Some((surface, entry_id)),
                _ => None,
            },
        )
        .take(RULE_SURFACE_LIMIT)
        .filter(|(surface, _)| surface_in_body(&body, surface, end_of_body))
        .take(RULE_MATCH_LIMIT)
        .map(|(surface, entry_id)| (name_key(surface), entry_id))
        .collect();
    if bindings.is_empty() || Instant::now() >= deadline {
        return Ok(Vec::new());
    }
    let mut entries = HashSet::new();
    bindings.retain(|(_, id)| {
        if entries.len() < CODEX_FETCH_LIMIT as usize {
            entries.insert(id.clone());
        }
        entries.contains(id)
    });
    let targets = resolve_bindings(conn, project_id, bindings, Some(deadline))?;
    if targets.is_empty() || Instant::now() >= deadline {
        return Ok(Vec::new());
    }
    let past = crate::narrative_extraction::related_past_scene_ids(
        conn,
        project_id,
        &source.scene_id,
        &source.phase_resolution_mode,
    )?;
    if past.is_empty() || Instant::now() >= deadline {
        return Ok(Vec::new());
    }
    let rows = scene_rows(
        conn,
        project_id,
        &serde_json::to_string(&targets)?,
        "[]",
        Some(&serde_json::to_string(&past)?),
        |row| {
            Ok(RelatedRuleScene {
                scene_id: row.get(0)?,
                scene_title: display_text(row.get_ref(1)?.as_str()?, RULE_SCENE_TITLE_UTF16),
                synopsis: display_text(row.get_ref(2)?.as_str()?, RULE_SCENE_SYNOPSIS_UTF16),
            })
        },
    )?;
    if Instant::now() >= deadline {
        return Ok(Vec::new());
    }
    Ok(rows
        .into_iter()
        .filter(|row| {
            !row.scene_id
                .trim_matches(is_ecmascript_trim_char)
                .is_empty()
                && row.scene_id.encode_utf16().count() <= RULE_SCENE_ID_UTF16
        })
        .take(SCENE_REPLACE_LIMIT)
        .collect())
}

fn display_text(text: &str, mut remaining: usize) -> String {
    text.chars()
        .take_while(|ch| {
            if let Some(next) = remaining.checked_sub(ch.len_utf16()) {
                remaining = next;
                true
            } else {
                false
            }
        })
        .collect()
}

fn surface_in_body(body: &str, surface: &str, end_of_body: bool) -> bool {
    if surface.is_empty() {
        return false;
    }
    // Hyphenated identifiers such as Vexa-7 have the same boundaries as ASCII words.
    if !surface
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        || !surface.bytes().any(|byte| byte.is_ascii_alphanumeric())
    {
        return body
            .find(surface)
            .is_some_and(|start| end_of_body || start + surface.len() < body.len());
    }
    let mut offset = 0;
    while let Some(found) = body[offset..].find(surface) {
        let start = offset + found;
        let left = body[..start].chars().next_back();
        let right = body[start + surface.len()..].chars().next();
        if !left.is_some_and(is_word_neighbor)
            && right.map_or(end_of_body, |ch| !is_word_neighbor(ch))
        {
            return true;
        }
        offset = start + 1;
    }
    false
}

fn is_word_neighbor(ch: char) -> bool {
    if ch.is_ascii() {
        return ch.is_ascii_alphanumeric();
    }
    if matches!(ch, '\u{0300}'..='\u{036F}' | '０'..='９' | 'Ａ'..='Ｚ' | 'ａ'..='ｚ') {
        return true;
    }
    // NFC can fold an ASCII base and combining mark into a single neighbor.
    let mut ascii_base = false;
    unicode_normalization::char::decompose_canonical(ch, |part| {
        ascii_base |= part.is_ascii_alphanumeric();
    });
    ascii_base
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
