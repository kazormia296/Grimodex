use super::*;
use grimodex_core::codex_matching::{CachedMatcher, MatchEntry};

const MAX_SCENES: usize = 200;
const MAX_BYTES: i64 = 8 * 1024 * 1024;

struct Dictionary {
    matcher: CachedMatcher,
    ambiguous: HashSet<String>,
}

fn dictionary(conn: &Connection, project: &str) -> anyhow::Result<Dictionary> {
    let mut query = conn.prepare(
        "SELECT id, name, type, aliases, excluded_aliases FROM codex_entries WHERE project_id=?1",
    )?;
    let mut rows = query.query([project])?;
    let mut entries = Vec::new();
    let mut owners = HashMap::new();
    let mut ambiguous = HashSet::new();
    while let Some(row) = rows.next()? {
        let aliases = |column: usize| -> anyhow::Result<Vec<String>> {
            let raw = row.get::<_, Option<String>>(column)?.unwrap_or_default();
            if raw.is_empty() {
                return Ok(Vec::new());
            }
            Ok(serde_json::from_str(&raw)?)
        };
        let entry = MatchEntry {
            id: row.get(0)?,
            name: row.get(1)?,
            entry_type: row.get(2)?,
            aliases: aliases(3)?,
            excluded_aliases: aliases(4)?,
        };
        for name in std::iter::once(&entry.name)
            .chain(&entry.aliases)
            .filter(|s| !s.is_empty())
        {
            if let Some(previous) = owners.insert(name.to_lowercase(), entry.id.clone()) {
                if previous != entry.id {
                    ambiguous.insert(previous);
                    ambiguous.insert(entry.id.clone());
                }
            }
        }
        entries.push(entry);
    }
    Ok(Dictionary {
        matcher: CachedMatcher::build(&entries)?,
        ambiguous,
    })
}

// Match JavaScript's trim and /\s+/ in the editor's text and mark extractors.
fn whitespace(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

// Names use the text fields only; author marks also cover ruby and mention atoms.
fn collect<'a>(node: &'a Value, words: &mut Vec<&'a str>, links: &mut HashSet<&'a str>) {
    if let Some(text) = node["text"].as_str() {
        words.extend(text.split(whitespace).filter(|word| !word.is_empty()));
    }
    let has_text = match node["type"].as_str() {
        Some("text") => node["text"]
            .as_str()
            .is_some_and(|s| !s.trim_matches(whitespace).is_empty()),
        Some("ruby") => node["attrs"]["base"]
            .as_str()
            .is_some_and(|s| !s.trim_matches(whitespace).is_empty()),
        // The editor prefixes a mention with @ when either attribute is present.
        Some("mention") => ["label", "id"]
            .iter()
            .any(|key| node["attrs"][*key].as_str().is_some_and(|s| !s.is_empty())),
        _ => false,
    };
    if has_text {
        if let Some(id) = node["marks"]
            .as_array()
            .and_then(|marks| marks.iter().find(|m| m["type"] == "codexSemanticLink"))
            .and_then(|mark| mark["attrs"]["entryId"].as_str())
        {
            links.insert(id.trim_matches(whitespace));
        }
    }
    if let Some(children) = node["content"].as_array() {
        for child in children {
            collect(child, words, links);
        }
    }
}

/// Resolve first appearances for the supplied entries in one live reading order.
/// A missing result includes an unverified first appearance, not proof of absence.
pub(crate) fn first_appearances(
    conn: &Connection,
    project: &str,
    ranks: &HashMap<&str, u64>,
    entries: &HashSet<&str>,
) -> anyhow::Result<HashMap<String, String>> {
    let mut query = conn.prepare(
        "SELECT scene_id,entry_id,'pin' FROM scene_codex_pins WHERE entry_id IN (SELECT value FROM json_each(?1))
         UNION ALL SELECT scene_id,codex_entry_id,source FROM scene_codex_mentions
          WHERE codex_entry_id IN (SELECT value FROM json_each(?1)) AND source IN ('body','semantic')",
    )?;
    let mut candidates = BTreeMap::new();
    let mut rows = query.query([serde_json::to_string(entries)?])?;
    while let Some(row) = rows.next()? {
        let scene: String = row.get(0)?;
        if let Some(rank) = ranks.get(scene.as_str()) {
            candidates
                .entry((*rank, scene))
                .or_insert_with(Vec::new)
                .push((row.get::<_, String>(1)?, row.get::<_, String>(2)?));
        }
    }
    let mut found = HashMap::new();
    let mut uncertain = HashSet::new();
    let mut remaining = MAX_BYTES;
    let mut scanned = 0;
    let names = std::cell::OnceCell::new();
    for ((_, scene), mut hits) in candidates {
        hits.retain(|(id, source)| {
            if source == "pin" && !uncertain.contains(id) {
                found.entry(id.clone()).or_insert_with(|| scene.clone());
            }
            source != "pin"
        });
        hits.retain(|(id, _)| !found.contains_key(id) && !uncertain.contains(id));
        if hits.is_empty() {
            continue;
        }
        let bytes: i64 = conn.query_row(
            "SELECT coalesce(octet_length(content),0) FROM tree_nodes WHERE project_id=?1 AND id=?2",
            params![project, scene], |row| row.get(0),
        )?;
        if scanned >= MAX_SCENES || bytes > remaining {
            uncertain.extend(hits.into_iter().map(|(id, _)| id));
            continue;
        }
        scanned += 1;
        remaining -= bytes;
        let doc: Option<Value> = conn.query_row(
            "SELECT content FROM tree_nodes WHERE project_id=?1 AND id=?2",
            params![project, scene],
            |row| {
                Ok(row
                    .get_ref(0)?
                    .as_bytes()
                    .ok()
                    .and_then(|raw| serde_json::from_slice(raw).ok()))
            },
        )?;
        let Some(doc) = doc else {
            continue;
        };
        let mut words = Vec::new();
        let mut links = HashSet::new();
        collect(&doc, &mut words, &mut links);
        let mut matched = HashSet::new();
        if hits.iter().any(|(_, source)| source == "body") {
            // Without a complete dictionary, longest-match resolution is unknown.
            if let Some(dict) = names.get_or_init(|| dictionary(conn, project).ok()) {
                for hit in dict.matcher.match_text(&words.join(" "), &[]) {
                    if !dict.ambiguous.contains(&hit.entry_id) {
                        matched.insert(hit.entry_id);
                    }
                }
            }
        }
        for (id, source) in hits {
            if (source == "semantic" && links.contains(id.as_str()))
                || (source == "body" && matched.contains(&id))
            {
                found.insert(id, scene.clone());
            }
        }
    }
    Ok(found)
}
