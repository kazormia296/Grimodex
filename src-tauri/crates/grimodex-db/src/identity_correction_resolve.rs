use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceInput {
    pub surface: String,
    pub scene_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveSurfacesResult {
    pub resolutions: Vec<SurfaceResolution>,
    pub unmatched_rule_counts: UnmatchedRuleCounts,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceResolution {
    pub by_scene: Vec<SceneResolution>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub excluded_entries: Vec<ExcludedEntry>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcludedEntry {
    pub entry_id: String,
    pub rule_revision_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneResolution {
    pub scene_id: Option<String>,
    pub outcome: BindingResolution,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnmatchedRuleCounts {
    pub deleted_entry: usize,
    pub other_project_entry: usize,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BindingScope {
    Scene,
    Project,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum BindingResolution {
    Bound {
        entry_id: String,
        rule_revision_id: String,
        scope: BindingScope,
    },
    Conflict {
        rule_revision_ids: Vec<String>,
    },
    None,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RuleScope {
    Project,
    Scene,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TargetEntry {
    Present,
    Deleted,
    OtherProject,
}

struct Rule {
    revision_id: String,
    scope: RuleScope,
    scene_id: Option<String>,
    entry_id: String,
    target: TargetEntry,
    excludes_entry: bool,
}

/// Current surface rules for one project, loaded for a single read request.
pub struct SurfaceRules {
    by_surface: HashMap<String, Vec<Rule>>,
}

impl SurfaceRules {
    pub fn load(conn: &Connection, project_id: &str) -> anyhow::Result<Self> {
        let mut statement = conn.prepare(
            "SELECT revision.id,
                    revision.scope_kind,
                    revision.scope_scene_id,
                    revision.surface_text,
                    revision.entry_id,
                    target.project_id AS target_project_id,
                    revision.kind
               FROM identity_correction_rule_revisions revision
               LEFT JOIN codex_entries target ON target.id = revision.entry_id
              WHERE revision.project_id = ?1
                AND revision.state = 'active'
                AND revision.kind IN ('must-link-surface', 'cannot-link-surface')
                AND NOT EXISTS (
                    SELECT 1
                      FROM identity_correction_rule_revisions successor
                     WHERE successor.project_id = revision.project_id
                       AND successor.supersedes_revision_id = revision.id
                )
              ORDER BY revision.id",
        )?;
        let rows = statement.query_map(params![project_id], |row| {
            let scope_kind: String = row.get(1)?;
            let target_project_id: Option<String> = row.get(5)?;
            let revision_id = row.get(0)?;
            let scene_id = row.get(2)?;
            let surface_key = normalize_surface(&row.get::<_, String>(3)?);
            Ok((
                surface_key,
                Rule {
                    revision_id,
                    scope: if scope_kind == "exact" {
                        RuleScope::Scene
                    } else {
                        RuleScope::Project
                    },
                    scene_id,
                    entry_id: row.get(4)?,
                    target: match target_project_id.as_deref() {
                        None => TargetEntry::Deleted,
                        Some(target_project) if target_project == project_id => {
                            TargetEntry::Present
                        }
                        Some(_) => TargetEntry::OtherProject,
                    },
                    excludes_entry: row.get::<_, String>(6)? == "cannot-link-surface",
                },
            ))
        })?;

        let mut by_surface: HashMap<String, Vec<Rule>> = HashMap::new();
        for row in rows {
            let (surface_key, rule) = row?;
            by_surface.entry(surface_key).or_default().push(rule);
        }
        Ok(Self { by_surface })
    }

    /// Resolve positive rules only. The caller verifies that a supplied scene belongs to the project.
    pub fn resolve_binding(&self, surface: &str, scene_id: Option<&str>) -> BindingResolution {
        resolve_binding(self.matching(surface).iter(), scene_id, |_| {})
    }

    pub(crate) fn surface_keys(&self) -> impl Iterator<Item = &str> {
        self.by_surface.keys().map(String::as_str)
    }

    fn matching(&self, surface: &str) -> &[Rule] {
        self.by_surface
            .get(&normalize_surface(surface))
            .map(Vec::as_slice)
            .unwrap_or_default()
    }
}

/// Resolves surface bindings and exclusions. Results are positionally aligned with inputs and their
/// scene IDs; stored surface text and reasons remain inside the native database layer.
pub fn resolve_surfaces(
    conn: &Connection,
    project_id: &str,
    inputs: &[SurfaceInput],
) -> anyhow::Result<ResolveSurfacesResult> {
    let rules = SurfaceRules::load(conn, project_id)?;
    let mut deleted_rule_ids = BTreeSet::new();
    let mut other_project_rule_ids = BTreeSet::new();
    let mut resolutions = Vec::with_capacity(inputs.len());

    for input in inputs {
        let contexts: Vec<Option<&str>> = if input.scene_ids.is_empty() {
            vec![None]
        } else {
            input
                .scene_ids
                .iter()
                .map(|scene| Some(scene.as_str()))
                .collect()
        };
        let mut by_scene = Vec::with_capacity(contexts.len());
        let surface_rules = rules.matching(&input.surface);
        let mut excluded_entry_ids = BTreeSet::new();
        let excluded_entries = surface_rules
            .iter()
            .filter(|rule| {
                rule.excludes_entry
                    && rule.target == TargetEntry::Present
                    && excluded_entry_ids.insert(rule.entry_id.as_str())
            })
            .map(|rule| ExcludedEntry {
                entry_id: rule.entry_id.clone(),
                rule_revision_id: rule.revision_id.clone(),
            })
            .collect();

        for scene_id in contexts {
            let outcome = resolve_binding(
                surface_rules
                    .iter()
                    .filter(|rule| !excluded_entry_ids.contains(rule.entry_id.as_str())),
                scene_id,
                |rule| match rule.target {
                    TargetEntry::Deleted => {
                        deleted_rule_ids.insert(rule.revision_id.as_str());
                    }
                    TargetEntry::OtherProject => {
                        other_project_rule_ids.insert(rule.revision_id.as_str());
                    }
                    TargetEntry::Present => {}
                },
            );
            by_scene.push(SceneResolution {
                scene_id: scene_id.map(str::to_owned),
                outcome,
            });
        }
        resolutions.push(SurfaceResolution {
            by_scene,
            excluded_entries,
        });
    }

    Ok(ResolveSurfacesResult {
        resolutions,
        unmatched_rule_counts: UnmatchedRuleCounts {
            deleted_entry: deleted_rule_ids.len(),
            other_project_entry: other_project_rule_ids.len(),
        },
    })
}

fn resolve_binding<'a>(
    rules: impl Iterator<Item = &'a Rule>,
    scene_id: Option<&str>,
    mut on_unmatched: impl FnMut(&'a Rule),
) -> BindingResolution {
    let mut candidates = Vec::new();
    // A scene exception overrides the project rule even when its target
    // is gone: the scene then stays unbound instead of falling back.
    let mut scene_exception = false;
    for rule in rules.filter(|rule| !rule.excludes_entry && applies_to_scene(rule, scene_id)) {
        scene_exception |= rule.scope == RuleScope::Scene;
        if rule.target == TargetEntry::Present {
            candidates.push(rule);
        } else {
            on_unmatched(rule);
        }
    }

    if scene_exception {
        candidates.retain(|rule| rule.scope == RuleScope::Scene);
    }
    if candidates.is_empty() {
        BindingResolution::None
    } else {
        let entries = candidates
            .iter()
            .map(|rule| rule.entry_id.as_str())
            .collect::<BTreeSet<_>>();
        if entries.len() > 1 {
            let mut rule_revision_ids = candidates
                .iter()
                .map(|rule| rule.revision_id.clone())
                .collect::<Vec<_>>();
            rule_revision_ids.sort();
            BindingResolution::Conflict { rule_revision_ids }
        } else if let Some(rule) = candidates
            .iter()
            .min_by_key(|rule| rule.revision_id.as_str())
        {
            BindingResolution::Bound {
                entry_id: rule.entry_id.clone(),
                rule_revision_id: rule.revision_id.clone(),
                scope: if scene_exception {
                    BindingScope::Scene
                } else {
                    BindingScope::Project
                },
            }
        } else {
            BindingResolution::None
        }
    }
}

fn applies_to_scene(rule: &Rule, scene_id: Option<&str>) -> bool {
    match (rule.scope, scene_id) {
        (RuleScope::Project, _) => true,
        (RuleScope::Scene, Some(scene_id)) => rule.scene_id.as_deref() == Some(scene_id),
        (RuleScope::Scene, None) => false,
    }
}

pub(crate) fn normalize_surface(surface: &str) -> String {
    surface
        .trim_matches(is_ecmascript_trim_char)
        .nfc()
        .map(|ch| {
            if ch.is_ascii_uppercase() {
                ch.to_ascii_lowercase()
            } else {
                ch
            }
        })
        .collect()
}

pub(crate) const ECMASCRIPT_TRIM_CHARS: &str = concat!(
    "\u{0009}\u{000A}\u{000B}\u{000C}\u{000D}\u{0020}\u{00A0}\u{1680}",
    "\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}",
    "\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}",
);

pub(crate) fn is_ecmascript_trim_char(ch: char) -> bool {
    ECMASCRIPT_TRIM_CHARS.contains(ch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{test_support::current_schema_memory, Database};
    use rusqlite::Connection;

    const NORMALIZATION_FIXTURE: &str = include_str!(
        "../../../../policies/narrative/fixtures/identity-correction-normalization-v1.json"
    );

    #[derive(Deserialize)]
    struct NormalizationFixture {
        cases: Vec<NormalizationCase>,
    }

    #[derive(Deserialize)]
    struct NormalizationCase {
        id: String,
        input: String,
        expected: String,
    }

    struct RuleFixture<'a> {
        id: &'a str,
        rule_id: &'a str,
        project_id: &'a str,
        revision_no: i64,
        supersedes: Option<&'a str>,
        state: &'a str,
        kind: &'a str,
        scope_kind: &'a str,
        scene_id: Option<&'a str>,
        surface: &'a str,
        entry_id: &'a str,
        reason: &'a str,
    }

    fn test_db() -> Database {
        current_schema_memory().expect("current schema fixture")
    }

    fn seed_projects(db: &Database) {
        db.with_conn(|conn| {
            for project_id in ["p", "q"] {
                conn.execute(
                    "INSERT INTO projects (id, title) VALUES (?1, ?1)",
                    params![project_id],
                )?;
            }
            for (id, project_id) in [("entry-a", "p"), ("entry-b", "p"), ("entry-foreign", "q")] {
                conn.execute(
                    "INSERT INTO codex_entries (id, project_id, type) VALUES (?1, ?2, 'character')",
                    params![id, project_id],
                )?;
            }
            Ok(())
        })
        .expect("seed projects and entries");
    }

    fn insert_rule(conn: &Connection, rule: RuleFixture<'_>) {
        conn.execute(
            "INSERT INTO identity_correction_rule_revisions
                (id, project_id, rule_id, revision_no, supersedes_revision_id, state, kind,
                 scope_kind, scope_scene_id, surface_text, entry_id, reason, provenance_kind,
                 actor_id, created_at, request_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                     'manual', 'author', 'now', ?1)",
            params![
                rule.id,
                rule.project_id,
                rule.rule_id,
                rule.revision_no,
                rule.supersedes,
                rule.state,
                rule.kind,
                rule.scope_kind,
                rule.scene_id,
                rule.surface,
                rule.entry_id,
                rule.reason,
            ],
        )
        .expect("insert rule fixture");
    }

    fn rule<'a>(id: &'a str, surface: &'a str, entry_id: &'a str) -> RuleFixture<'a> {
        RuleFixture {
            id,
            rule_id: id,
            project_id: "p",
            revision_no: 1,
            supersedes: None,
            state: "active",
            kind: "must-link-surface",
            scope_kind: "any",
            scene_id: None,
            surface,
            entry_id,
            reason: "private reason",
        }
    }

    fn input(surface: &str, scene_ids: &[&str]) -> SurfaceInput {
        SurfaceInput {
            surface: surface.to_owned(),
            scene_ids: scene_ids.iter().map(|scene| (*scene).to_owned()).collect(),
        }
    }

    #[test]
    fn surface_exclusions_match_normalized_current_rules_and_keep_scene_bindings() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            let exclusion = |id, surface, entry_id| RuleFixture {
                kind: "cannot-link-surface",
                ..rule(id, surface, entry_id)
            };
            insert_rule(conn, exclusion("live", "  CAFé ", "entry-a"));
            insert_rule(conn, exclusion("missing", "Café", "missing-entry"));
            insert_rule(conn, exclusion("foreign-target", "Café", "entry-foreign"));
            insert_rule(
                conn,
                RuleFixture {
                    project_id: "q",
                    ..exclusion("foreign", "Café", "entry-foreign")
                },
            );
            insert_rule(
                conn,
                RuleFixture {
                    state: "retired",
                    ..exclusion("retired", "Café", "entry-b")
                },
            );
            insert_rule(conn, exclusion("old", "Café", "entry-b"));
            insert_rule(
                conn,
                RuleFixture {
                    rule_id: "old",
                    revision_no: 2,
                    supersedes: Some("old"),
                    ..exclusion("new", "Renamed", "entry-b")
                },
            );
            insert_rule(
                conn,
                RuleFixture {
                    scope_kind: "exact",
                    scene_id: Some("scene-a"),
                    ..rule("scene-rule", "Café", "entry-b")
                },
            );

            let result = resolve_surfaces(
                conn,
                "p",
                &[
                    input("Cafe\u{301}", &["scene-a", "scene-b"]),
                    input("Renamed", &[]),
                    input("Other", &[]),
                ],
            )?;
            let first = &result.resolutions[0];
            assert_eq!(first.excluded_entries.len(), 1);
            assert_eq!(first.excluded_entries[0].entry_id, "entry-a");
            assert_eq!(first.excluded_entries[0].rule_revision_id, "live");
            assert!(matches!(
                &first.by_scene[0].outcome,
                BindingResolution::Bound { entry_id, scope: BindingScope::Scene, .. }
                    if entry_id == "entry-b"
            ));
            assert!(matches!(first.by_scene[1].outcome, BindingResolution::None));
            assert_eq!(
                result.resolutions[1].excluded_entries[0].rule_revision_id,
                "new"
            );
            assert!(result.resolutions[2].excluded_entries.is_empty());
            let wire = serde_json::to_value(result)?;
            assert_eq!(
                wire["resolutions"][0]["excludedEntries"],
                serde_json::json!([{"entryId": "entry-a", "ruleRevisionId": "live"}])
            );
            Ok(())
        })
        .expect("resolve current surface exclusions");
    }

    #[test]
    fn surface_exclusions_override_positive_rules_for_the_same_entry() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            insert_rule(
                conn,
                RuleFixture {
                    kind: "cannot-link-surface",
                    ..rule("exclude-project", "Mira", "entry-a")
                },
            );
            insert_rule(conn, rule("bind-project", "Mira", "entry-a"));
            insert_rule(
                conn,
                RuleFixture {
                    kind: "cannot-link-surface",
                    ..rule("exclude-scene", "Ren", "entry-a")
                },
            );
            insert_rule(
                conn,
                RuleFixture {
                    scope_kind: "exact",
                    scene_id: Some("scene-a"),
                    ..rule("bind-scene", "Ren", "entry-a")
                },
            );
            insert_rule(conn, rule("bind-other-project-wide", "Ren", "entry-b"));

            let result = resolve_surfaces(
                conn,
                "p",
                &[input("Mira", &[]), input("Ren", &["scene-a", "scene-b"])],
            )?;
            let project = &result.resolutions[0];
            assert_eq!(project.excluded_entries[0].entry_id, "entry-a");
            assert!(matches!(
                project.by_scene[0].outcome,
                BindingResolution::None
            ));
            let scene = &result.resolutions[1];
            assert_eq!(scene.excluded_entries[0].entry_id, "entry-a");
            for resolution in &scene.by_scene {
                assert!(matches!(
                    &resolution.outcome,
                    BindingResolution::Bound { entry_id, scope: BindingScope::Project, .. }
                        if entry_id == "entry-b"
                ));
            }
            Ok(())
        })
        .expect("ignore positive rules for excluded entries");
    }

    #[test]
    fn surface_exclusions_include_the_seventeenth_entry_and_are_unique_per_entry() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            for n in 0..17 {
                let entry = format!("entry-{n:02}");
                let revision = format!("exclude-{n:02}");
                conn.execute(
                    "INSERT INTO codex_entries (id, project_id, type, name)
                     VALUES (?1, 'p', 'character', ?2)",
                    params![entry, if n == 16 { "Mira" } else { "Other" }],
                )?;
                insert_rule(
                    conn,
                    RuleFixture {
                        kind: "cannot-link-surface",
                        ..rule(&revision, "Mira", &entry)
                    },
                );
            }
            insert_rule(
                conn,
                RuleFixture {
                    kind: "cannot-link-surface",
                    ..rule("exclude-00-duplicate", "MIRA", "entry-00")
                },
            );
            let result = resolve_surfaces(conn, "p", &[input("Mira", &[])])?;
            let resolution = &result.resolutions[0];
            let entries = &resolution.excluded_entries;
            assert_eq!(entries.len(), 17);
            assert_eq!(entries[0].rule_revision_id, "exclude-00");
            let exact_entry: String = conn.query_row(
                "SELECT id FROM codex_entries WHERE project_id = 'p' AND name = 'Mira'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(entries[16].entry_id, exact_entry);
            assert_eq!(entries[16].rule_revision_id, "exclude-16");
            assert!(matches!(
                resolution.by_scene[0].outcome,
                BindingResolution::None
            ));
            Ok(())
        })
        .expect("resolve all seventeen unique excluded entries");
    }

    #[test]
    fn identity_correction_normalization_matches_shared_fixture() {
        let fixture: NormalizationFixture =
            serde_json::from_str(NORMALIZATION_FIXTURE).expect("normalization fixture JSON");
        assert!(fixture.cases.len() >= 20);
        for case in fixture.cases {
            assert_eq!(normalize_surface(&case.input), case.expected, "{}", case.id);
        }
    }

    #[test]
    fn identity_correction_no_rules_returns_none_for_each_context() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            let result = resolve_surfaces(
                conn,
                "p",
                &[
                    input("unknown", &[]),
                    input("also unknown", &["scene-a", "scene-b"]),
                ],
            )?;
            assert!(matches!(
                &result.resolutions[0].by_scene[0].outcome,
                BindingResolution::None
            ));
            assert_eq!(result.resolutions[1].by_scene.len(), 2);
            assert!(result.resolutions[1]
                .by_scene
                .iter()
                .all(|row| matches!(&row.outcome, BindingResolution::None)));
            Ok(())
        })
        .expect("resolve no-rule inputs");
    }

    #[test]
    fn identity_correction_scene_scope_overrides_project_scope() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            insert_rule(conn, rule("project-rule", "Alice", "entry-a"));
            let mut scene_rule = rule("scene-rule", "Alice", "entry-b");
            scene_rule.scope_kind = "exact";
            scene_rule.scene_id = Some("scene-a");
            insert_rule(conn, scene_rule);

            let result = resolve_surfaces(conn, "p", &[input("ALICE", &["scene-a", "scene-b"])])?;
            assert!(matches!(
                &result.resolutions[0].by_scene[0].outcome,
                BindingResolution::Bound { entry_id, rule_revision_id, scope: BindingScope::Scene }
                    if entry_id == "entry-b" && rule_revision_id == "scene-rule"
            ));
            assert!(matches!(
                &result.resolutions[0].by_scene[1].outcome,
                BindingResolution::Bound { entry_id, rule_revision_id, scope: BindingScope::Project }
                    if entry_id == "entry-a" && rule_revision_id == "project-rule"
            ));

            let project_wide = resolve_surfaces(conn, "p", &[input("ALICE", &[])])?;
            assert!(matches!(
                &project_wide.resolutions[0].by_scene[0].outcome,
                BindingResolution::Bound { entry_id, rule_revision_id, scope: BindingScope::Project }
                    if entry_id == "entry-a" && rule_revision_id == "project-rule"
            ));
            Ok(())
        })
        .expect("resolve scoped rules");
    }

    #[test]
    fn identity_correction_same_priority_conflicts_and_preferred_is_not_applied() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            insert_rule(conn, rule("rule-a", "Alex", "entry-a"));
            insert_rule(conn, rule("rule-b", "Alex", "entry-b"));
            insert_rule(conn, rule("rule-c", "Alex", "entry-a"));
            insert_rule(conn, rule("same-a", "Same", "entry-a"));
            insert_rule(conn, rule("same-b", "Same", "entry-a"));
            // Applied only among several exact candidates (ADR 015); not yet implemented.
            let mut preferred = rule("preferred-a", "Maybe", "entry-a");
            preferred.kind = "preferred-binding";
            insert_rule(conn, preferred);

            let result = resolve_surfaces(
                conn,
                "p",
                &[input("Alex", &[]), input("Same", &[]), input("Maybe", &[])],
            )?;
            assert!(matches!(
                &result.resolutions[0].by_scene[0].outcome,
                BindingResolution::Conflict { rule_revision_ids }
                    if rule_revision_ids == &["rule-a", "rule-b", "rule-c"]
            ));
            assert!(matches!(
                &result.resolutions[1].by_scene[0].outcome,
                BindingResolution::Bound { entry_id, rule_revision_id, scope: BindingScope::Project }
                    if entry_id == "entry-a" && rule_revision_id == "same-a"
            ));
            assert!(matches!(
                &result.resolutions[2].by_scene[0].outcome,
                BindingResolution::None
            ));
            Ok(())
        })
        .expect("resolve conflicting rules");
    }

    #[test]
    fn identity_correction_counts_deleted_and_foreign_entries_and_ignores_foreign_rules() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            insert_rule(conn, rule("deleted-rule", "Gone", "deleted-entry"));
            insert_rule(
                conn,
                rule("foreign-target-rule", "Elsewhere", "entry-foreign"),
            );
            let mut foreign_rule = rule("foreign-rule", "Foreign only", "entry-foreign");
            foreign_rule.project_id = "q";
            insert_rule(conn, foreign_rule);

            let result = resolve_surfaces(
                conn,
                "p",
                &[
                    input("Gone", &[]),
                    input("Elsewhere", &[]),
                    input("Foreign only", &[]),
                ],
            )?;
            assert!(result
                .resolutions
                .iter()
                .all(|row| matches!(&row.by_scene[0].outcome, BindingResolution::None)));
            assert_eq!(result.unmatched_rule_counts.deleted_entry, 1);
            assert_eq!(result.unmatched_rule_counts.other_project_entry, 1);
            Ok(())
        })
        .expect("resolve invalid targets");
    }

    #[test]
    fn identity_correction_broken_scene_exception_does_not_fall_back_to_the_project_rule() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            insert_rule(conn, rule("project-rule", "Sensei", "entry-a"));
            let mut gone = rule("gone-exception", "Sensei", "deleted-entry");
            gone.scope_kind = "exact";
            gone.scene_id = Some("scene-a");
            insert_rule(conn, gone);

            let result = resolve_surfaces(conn, "p", &[input("Sensei", &["scene-a", "scene-b"])])?;
            assert!(matches!(
                &result.resolutions[0].by_scene[0].outcome,
                BindingResolution::None
            ));
            assert!(matches!(
                &result.resolutions[0].by_scene[1].outcome,
                BindingResolution::Bound { entry_id, .. } if entry_id == "entry-a"
            ));
            assert_eq!(result.unmatched_rule_counts.deleted_entry, 1);
            Ok(())
        })
        .expect("resolve a broken scene exception");
    }

    #[test]
    fn identity_correction_ignores_retired_and_superseded_revisions() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            let mut retired = rule("retired-rule", "Retired", "entry-a");
            retired.state = "retired";
            insert_rule(conn, retired);
            insert_rule(conn, RuleFixture {
                id: "old-revision",
                rule_id: "lineage",
                project_id: "p",
                revision_no: 1,
                supersedes: None,
                state: "active",
                kind: "must-link-surface",
                scope_kind: "any",
                scene_id: None,
                surface: "Old name",
                entry_id: "entry-a",
                reason: "old reason",
            });
            insert_rule(conn, RuleFixture {
                id: "new-revision",
                rule_id: "lineage",
                project_id: "p",
                revision_no: 2,
                supersedes: Some("old-revision"),
                state: "active",
                kind: "must-link-surface",
                scope_kind: "any",
                scene_id: None,
                surface: "New name",
                entry_id: "entry-a",
                reason: "new reason",
            });

            let result = resolve_surfaces(
                conn,
                "p",
                &[input("Retired", &[]), input("Old name", &[]), input("New name", &[])],
            )?;
            assert!(matches!(&result.resolutions[0].by_scene[0].outcome, BindingResolution::None));
            assert!(matches!(&result.resolutions[1].by_scene[0].outcome, BindingResolution::None));
            assert!(matches!(
                &result.resolutions[2].by_scene[0].outcome,
                BindingResolution::Bound { rule_revision_id, .. } if rule_revision_id == "new-revision"
            ));
            Ok(())
        })
        .expect("resolve revision lineage");
    }

    #[test]
    fn identity_correction_result_does_not_serialize_surface_or_reason() {
        let db = test_db();
        seed_projects(&db);
        db.with_conn(|conn| {
            let private_surface = "private original surface";
            let private_reason = "private author reason";
            let mut private_rule = rule("private-rule", private_surface, "entry-a");
            private_rule.reason = private_reason;
            insert_rule(conn, private_rule);

            let result = resolve_surfaces(conn, "p", &[input(private_surface, &[])])?;
            let serialized = serde_json::to_string(&result)?;
            assert!(serialized.contains("entry-a"));
            assert!(serialized.contains("private-rule"));
            assert!(!serialized.contains(private_surface));
            assert!(!serialized.contains(private_reason));
            Ok(())
        })
        .expect("serialize result without rule contents");
    }

    // renderer の契約（ipcContract.ts の IdentityCorrectionSurfaceOutcome）と同じ key。
    #[test]
    fn identity_correction_outcome_keys_match_the_ipc_contract() {
        assert_eq!(
            serde_json::to_value(BindingResolution::Bound {
                entry_id: "entry-1".into(),
                rule_revision_id: "rule-1".into(),
                scope: BindingScope::Scene,
            })
            .expect("serialize a bound outcome"),
            serde_json::json!({
                "kind": "bound",
                "entryId": "entry-1",
                "ruleRevisionId": "rule-1",
                "scope": "scene",
            })
        );
        assert_eq!(
            serde_json::to_value(BindingResolution::Conflict {
                rule_revision_ids: vec!["rule-1".into(), "rule-2".into()],
            })
            .expect("serialize a conflict outcome"),
            serde_json::json!({"kind": "conflict", "ruleRevisionIds": ["rule-1", "rule-2"]})
        );
    }
}
