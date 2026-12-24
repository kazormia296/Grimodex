use super::*;
use grimodex_core::codex_matching::{CachedMatcher, MatchEntry};

const MAX_SCENES: usize = 200;
const MAX_BYTES: i64 = 8 * 1024 * 1024;

struct Dictionary {
    matcher: CachedMatcher,
    ambiguous: HashSet<String>,
    skipped: HashSet<String>,
}

fn dictionary(conn: &Connection, project: &str) -> anyhow::Result<Dictionary> {
    let mut query = conn.prepare(
        "SELECT id, name, type, aliases, excluded_aliases FROM codex_entries WHERE project_id=?1",
    )?;
    let mut rows = query.query([project])?;
    let mut entries = Vec::new();
    let mut owners = HashMap::new();
    let mut ambiguous = HashSet::new();
    let mut skipped = HashSet::new();
    while let Some(row) = rows.next()? {
        let parse_aliases = |column: usize| -> rusqlite::Result<Option<Vec<String>>> {
            Ok(match row.get_ref(column)? {
                ValueRef::Null => Some(Vec::new()),
                ValueRef::Text(raw)
                    if std::str::from_utf8(raw)
                        .ok()
                        .is_some_and(|raw| raw.trim_matches(whitespace).is_empty()) =>
                {
                    Some(Vec::new())
                }
                ValueRef::Text(raw) => serde_json::from_slice(raw).ok(),
                _ => None,
            })
        };
        let id: String = row.get(0)?;
        let aliases = parse_aliases(3)?;
        let excluded_aliases = parse_aliases(4)?;
        if aliases.is_none() || excluded_aliases.is_none() {
            skipped.insert(id.clone());
        }
        let entry = MatchEntry {
            id,
            name: row.get(1)?,
            entry_type: row.get(2)?,
            aliases: aliases
                .unwrap_or_default()
                .into_iter()
                .filter(|s| !s.trim_matches(whitespace).is_empty())
                .collect(),
            excluded_aliases: excluded_aliases
                .unwrap_or_default()
                .into_iter()
                .filter(|s| !s.trim_matches(whitespace).is_empty())
                .collect(),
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
        skipped,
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

pub(crate) struct Appearances {
    found: HashMap<String, String>,
    limited: HashSet<String>,
    pub(super) ambiguous: HashSet<String>,
    pub(super) skipped_names: HashSet<String>,
}

impl Appearances {
    pub(super) fn get(&self, id: &str) -> Result<&str, InitialSceneReason> {
        if let Some(scene) = self.found.get(id) {
            Ok(scene)
        } else if self.ambiguous.contains(id) {
            Err(InitialSceneReason::NameAmbiguous)
        } else if self.limited.contains(id) {
            Err(InitialSceneReason::BodyLimit)
        } else if self.skipped_names.contains(id) {
            Err(InitialSceneReason::MissingNameRecord)
        } else {
            Err(InitialSceneReason::EndpointAbsent)
        }
    }

    pub(super) fn is_unresolved_ambiguous(&self, id: &str) -> bool {
        self.ambiguous.contains(id) && !self.found.contains_key(id)
    }
}

/// Resolve first appearances for the supplied entries in one live reading order.
pub(crate) fn first_appearances(
    conn: &Connection,
    project: &str,
    ranks: &HashMap<&str, u64>,
    entries: &HashSet<&str>,
) -> anyhow::Result<Appearances> {
    let names = dictionary(conn, project)?;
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
            let id: String = row.get(1)?;
            let source: String = row.get(2)?;
            // Keep the whole dictionary for longest matches, but never spend
            // a scene or byte on an ineligible name alone.
            if source == "body" && (names.ambiguous.contains(&id) || names.skipped.contains(&id)) {
                continue;
            }
            candidates
                .entry((*rank, scene))
                .or_insert_with(Vec::new)
                .push((id, source));
        }
    }
    let mut found = HashMap::new();
    let mut uncertain = HashSet::new();
    let mut remaining = MAX_BYTES;
    let mut scanned = 0;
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
            for hit in names.matcher.match_text(&words.join(" "), &[]) {
                matched.insert(hit.entry_id);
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
    Ok(Appearances {
        found,
        limited: uncertain,
        ambiguous: names.ambiguous,
        skipped_names: names.skipped,
    })
}
