use super::*;
use crate::{test_support::current_schema_memory, Database};
use grimodex_core::summary_document::summary_doc_from_plain;

fn setup() -> Database {
    let db = current_schema_memory().expect("current schema");
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('p', 'Vexa'), ('q', 'Zylar');
             INSERT INTO codex_entries (id, project_id, name, summary)
             VALUES ('bound', 'p', 'Kavor', 'Zylar'),
                    ('other', 'p', 'Nélon', NULL),
                    ('foreign', 'q', 'Vexa-7', NULL);",
        )?;
        Ok(())
    })
    .unwrap();
    db
}

fn rule(conn: &Connection, id: &str, project: &str, surface: &str, entry: &str) {
    conn.execute(
        "INSERT INTO identity_correction_rule_revisions
            (id, project_id, rule_id, revision_no, state, kind, scope_kind,
             surface_text, entry_id, reason, provenance_kind, actor_id, created_at, request_id)
         VALUES (?1, ?2, ?1, 1, 'active', 'must-link-surface', 'any',
                 ?3, ?4, 'Kav-priv', 'manual', 'author', 'now', ?1)",
        params![id, project, surface, entry],
    )
    .unwrap();
}

fn ids(rows: &[Value], kind: &str) -> Vec<String> {
    ordinary_ids(rows, kind)
        .into_iter()
        .map(str::to_owned)
        .collect()
}

fn assert_no_additions(db: &Database, query: &str) {
    let ordinary: Vec<_> = ["scenes", "codex", "snippets"]
        .into_iter()
        .flat_map(|scope| db.search_fts("p", query, scope, 20).unwrap())
        .collect();
    assert_eq!(
        db.search_fts("p", query, "all", 20).unwrap(),
        ordinary,
        "{query}"
    );
}

#[test]
fn surface_candidates_are_exact_unique_and_bounded() {
    assert_eq!(
        search_surfaces("\u{FEFF}Vexa-7\u{3000}VEXA-7\tA B C D E F G H I "),
        vec![
            "Vexa-7\u{3000}VEXA-7\tA B C D E F G H I",
            "Vexa-7",
            "A",
            "B",
            "C",
            "D",
            "E",
            "F",
            "G",
        ]
    );
    assert!(search_surfaces(" \t\u{FEFF}").is_empty());
    let boundary = "𐀀".repeat(256);
    let long_word = format!("{boundary}A");
    assert_eq!(search_surfaces(&boundary), vec![boundary.as_str()]);
    assert!(search_surfaces(&long_word).is_empty());
}

#[test]
fn all_uses_current_unambiguous_rules_and_preserves_other_scopes() {
    let db = setup();
    let query = "Vexa-7";
    let all = |query| db.search_fts("p", query, "all", 20).unwrap();
    let scopes = [
        "codex",
        "scenes",
        "scenes_live",
        "snippets",
        "chat",
        "chat_history",
        "unknown",
    ];
    let normal: Vec<_> = scopes
        .iter()
        .map(|scope| db.search_fts("p", query, scope, 20).unwrap())
        .collect();
    db.with_conn(|conn| {
        rule(conn, "positive", "p", query, "bound");
        rule(conn, "compound", "p", "Vexa Sirol", "bound");
        rule(conn, "nfc", "p", "Juré-3", "bound");
        rule(conn, "nfd", "p", "Ve\u{301}xa-8", "bound");
        rule(conn, "duplicate-one", "p", "Zil-5", "bound");
        rule(conn, "duplicate-two", "p", "ZIL-5", "other");
        rule(conn, "other-project", "q", "Quar-5", "foreign");
        rule(conn, "foreign-target", "p", "Zuvar-7", "foreign");
        rule(conn, "name-conflict", "p", "NÉLON", "bound");
        rule(conn, "alias-conflict", "p", "DÜRO-7", "bound");
        rule(conn, "deleted", "p", "Pavin-6", "deleted-entry");
        rule(conn, "short", "p", "QX", "bound");
        rule(conn, "not-exact", "p", "Cén-1", "bound");
        rule(conn, "superseded", "p", "Revik-8", "bound");
        conn.execute_batch(
            r#"UPDATE codex_entries SET aliases = '[null,"  Düro-7  "]' WHERE id = 'other';
               INSERT INTO identity_correction_rule_revisions
                   (id, project_id, rule_id, revision_no, supersedes_revision_id, state, kind,
                    scope_kind, surface_text, entry_id, provenance_kind, actor_id, created_at, request_id)
               VALUES ('retired', 'p', 'superseded', 2, 'superseded', 'retired',
                       'must-link-surface', 'any', 'Revik-8', 'bound', 'manual', 'author', 'now', 'retired'),
                      ('ignored-exclusion', 'p', 'ignored-exclusion', 1, NULL, 'active',
                       'cannot-link-surface', 'any', 'Vexa-7', 'bound', 'manual', 'author', 'now', 'exclude');
               INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('scene', 'p', 'scene');
               INSERT INTO identity_correction_rule_revisions
                   (id, project_id, rule_id, revision_no, state, kind, scope_kind,
                    scope_scene_id, surface_text, entry_id, provenance_kind, actor_id, created_at, request_id)
               VALUES ('scene-exception', 'p', 'scene-exception', 1, 'active', 'must-link-surface',
                       'exact', 'scene', 'Vexa-7', 'other', 'manual', 'author', 'now', 'scene-exception');"#,
        )?;
        Ok(())
    })
    .unwrap();

    assert_eq!(
        all(query),
        vec![json!({"sourceType": "codex", "id": "bound", "title": "Kavor", "excerpt": "Zylar"})]
    );
    for query in [
        " Vexa Sirol ",
        "Nox VEXA-7",
        "Jure\u{301}-3",
        "Véxa-8",
        "qx",
    ] {
        assert_eq!(ids(&all(query), "codex"), ["bound"], "{query}");
    }
    for query in [
        "Zil-5", "Quar-5", "Zuvar-7", "NÉLON", "DÜRO-7", "Pavin-6", "CÉN-1", "Vexa-7x", "Revik-8",
        "   ",
    ] {
        assert_no_additions(&db, query);
    }
    for (scope, expected) in scopes.into_iter().zip(normal) {
        assert_eq!(
            db.search_fts("p", query, scope, 20).unwrap(),
            expected,
            "{scope}"
        );
    }
}

#[test]
fn summary_document_is_plain_in_identity_excerpt() {
    let db = setup();
    let summary = "テストの概要";
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE codex_entries SET summary = ? WHERE id IN ('bound', 'foreign')",
            [summary_doc_from_plain(summary)],
        )?;
        rule(conn, "local", "p", "Test-1", "bound");
        rule(conn, "foreign-target", "p", "Test-2", "foreign");
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, archived_at)
             VALUES ('archived', 'p', 'scene', 'now');
             INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
             VALUES ('archived', 'bound', 'now');",
        )?;
        Ok(())
    })
    .unwrap();

    assert!(db
        .search_fts("p", "Test-1", "codex", 20)
        .unwrap()
        .is_empty());
    let rows = db.search_fts("p", "Test-1", "all", 20).unwrap();
    assert!(ids(&rows, "scene").is_empty());
    assert!(db.search_fts("p", "Test-2", "all", 20).unwrap().is_empty());
    assert_eq!(
        rows,
        vec![json!({"sourceType": "codex", "id": "bound", "title": "Kavor", "excerpt": summary})]
    );
}

#[test]
fn malformed_aliases_with_a_matching_surface_prevent_additions() {
    let db = setup();
    db.with_conn(|conn| {
        rule(conn, "positive", "p", "Vexa-7", "bound");
        conn.execute(
            r#"UPDATE codex_entries SET aliases = '["Vexa-7","\ud800"]' WHERE id = 'other'"#,
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert_no_additions(&db, "Vexa-7");
}

#[test]
fn scene_candidates_require_independent_evidence_within_the_project() {
    let db = setup();
    db.with_conn(|conn| {
        rule(conn, "positive", "p", "Vexa-7", "bound");
        conn.execute_batch(
            r#"INSERT INTO tree_nodes (id, project_id, node_type, title, synopsis, content)
               VALUES ('pin', 'p', 'scene', 'Qirin', 'Zylar', '{}'),
                      ('semantic', 'p', 'scene', 'Suven', NULL, '{}'),
                      ('link', 'p', 'scene', 'Zylar', NULL,
                       '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text",
                         "text":"Norel","marks":[{"type":"codexSemanti\u0063Link","attrs":{"entryId":"\u3000bound "}}]}]}]}'),
                      ('unindexed-link', 'p', 'scene', 'Sirel', NULL, '{}'),
                      ('stale-body', 'p', 'scene', 'Pavin', NULL, '{"type":"text","text":"Kavor"}'),
                      ('fake-pin', 'p', 'scene', 'Revik', NULL, '{}'),
                      ('malformed-link', 'p', 'scene', 'Norel', NULL, 'codexSemanticLink bound'),
                      ('archived', 'p', 'scene', 'Norel', NULL, '{}'),
                      ('note', 'p', 'note', 'Norel', NULL, '{}'),
                      ('foreign-scene', 'q', 'scene', 'Torix', NULL, '{}');
               UPDATE tree_nodes SET content = (SELECT content FROM tree_nodes WHERE id = 'link')
                WHERE id = 'unindexed-link';
               UPDATE tree_nodes SET archived_at = 'now' WHERE id = 'archived';
               INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
               VALUES ('pin', 'bound', 'now'), ('archived', 'bound', 'now'),
                      ('foreign-scene', 'bound', 'now'), ('note', 'bound', 'now');
               INSERT INTO scene_codex_mentions (scene_id, codex_entry_id, source)
               VALUES ('semantic', 'bound', 'semantic'), ('link', 'bound', 'semantic'),
                      ('malformed-link', 'bound', 'semantic'),
                      ('stale-body', 'bound', 'body'), ('fake-pin', 'bound', 'pin');
               INSERT INTO project_settings (project_id, key, value)
               VALUES ('p', 'internal.codex.bodyMentionIndex.v3',
                       '{"format":1,"matcherHash":"stale","scenes":{"stale-body":{"version":0,"updatedAt":"old"}}}');"#,
        )?;
        Ok(())
    })
    .unwrap();
    let rows = db.search_fts("p", "Vexa-7", "all", 20).unwrap();
    assert_eq!(ids(&rows, "scene"), ["link", "pin"]);
    assert_eq!(
        rows[1],
        json!({"sourceType": "scene", "id": "pin", "title": "Qirin", "excerpt": "Zylar"})
    );
    for scope in ["scenes", "scenes_live"] {
        assert!(db.search_fts("p", "Vexa-7", scope, 20).unwrap().is_empty());
    }
}

#[test]
fn all_keeps_ordinary_order_and_separate_fetch_and_replacement_limits() {
    let db = setup();
    let query = "Vexa-7 Qirin-2 Norel-3 Suven-4 Torix-5";
    db.with_conn(|conn| {
        for (n, surface) in query.split_whitespace().enumerate() {
            let hit = format!("ordinary-{n}");
            let extra = format!("extra-{n}");
            let label = format!("Vexa-7 {}", "Zylar ".repeat(n + 1));
            for (id, title) in [(&hit, &label), (&extra, &format!("Kav-{n}"))] {
                conn.execute(
                    "INSERT INTO codex_entries (id, project_id, name) VALUES (?1, 'p', ?2)",
                    params![id, title],
                )?;
                conn.execute(
                    "INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES (?1, 'p', 'scene', ?2)",
                    params![id, title],
                )?;
            }
            rule(conn, &format!("rule-{n}"), "p", surface, &extra);
            conn.execute(
                "INSERT INTO scene_codex_pins (scene_id, entry_id, created_at) VALUES (?1, ?1, 'now')",
                [&extra],
            )?;
        }
        rule(conn, "already-ordinary", "p", query, "ordinary-0");
        conn.execute(
            "INSERT INTO scene_codex_pins (scene_id, entry_id, created_at) VALUES ('ordinary-0', 'extra-0', 'now')",
            [],
        )?;
        conn.execute(
            "INSERT INTO snippets (id, project_id, title) VALUES ('snippet', 'p', 'Vexa-7')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let search = |scope, limit| db.search_fts("p", query, scope, limit).unwrap();
    let full = search("all", 5);
    let roomy = search("all", 50);
    assert_eq!(ids(&full, "snippet"), ["snippet"]);
    assert_eq!(ids(&roomy, "snippet"), ["snippet"]);
    for (scope, kind) in [("scenes", "scene"), ("codex", "codex")] {
        let ordinary = ids(&search(scope, 5), kind);
        assert_eq!(ordinary.len(), 5);
        assert_eq!(&ids(&full, kind)[..3], &ordinary[..3]);
        assert_eq!(&ids(&full, kind)[3..], ["extra-0", "extra-1"]);
        assert_eq!(&ids(&roomy, kind)[..5], &ordinary);
        assert_eq!(
            &ids(&roomy, kind)[5..],
            ["extra-0", "extra-1", "extra-2", "extra-3"]
        );
        assert_eq!(ids(&search("all", 1), kind), ordinary[..1]);
    }
    assert_eq!(full[6]["id"], "snippet");
    assert!(search("all", 0).is_empty());
}

#[test]
fn make_room_counts_open_slots_toward_the_addition_limit() {
    let rows: Vec<_> = (0..12)
        .map(|id| json!({"sourceType": "scene", "id": id.to_string()}))
        .collect();
    let mut ordinary = rows[..9].to_vec();
    let additions = rows[9..].to_vec();
    let extra = make_room(&mut ordinary, "scene", additions, 10, SCENE_REPLACE_LIMIT);
    assert_eq!(ordinary, rows[..8]);
    assert_eq!(extra, rows[9..11]);
}

#[test]
fn related_rules_use_only_the_current_body_and_boundaries() -> anyhow::Result<()> {
    let db = setup();
    db.with_conn(|conn| {
        rule(conn, "vexa", "p", "Vexa-7", "bound");
        rule(conn, "glass", "p", "星玻璃", "bound");
        rule(conn, "foo", "p", "foo", "bound");
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, sort_order, content)
             VALUES ('past', 'p', 'scene', 'a', 'Vexa-7 星玻璃'),
                    ('current', 'p', 'scene', 'b', 'XVexa-7Y');
             INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
             VALUES ('past', 'bound', 'now');",
        )?;
        let read = |body: &str| -> anyhow::Result<Vec<RelatedRuleScene>> {
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "UPDATE tree_nodes SET content = ?1 WHERE id = 'current'",
                [body],
            )?;
            let rows = rules_for_current(&tx)?;
            tx.rollback()?;
            Ok(rows)
        };
        for body in [
            "XVexa-7Y",
            "Vexa-7Y",
            "XVexa-7",
            "Norel",
            "Ａfoo",
            "A\u{0301}foo",
            "foo１",
            "foo\u{0301}",
        ] {
            assert!(read(body)?.is_empty(), "{body}");
        }
        for body in ["(VEXA-7)", "前星玻璃後", "のfooは", "のVexa-7は"] {
            assert_eq!(read(body)?[0].scene_id, "past");
        }
        assert!(surface_in_body("xab-ab-ab", "ab-ab", true));
        assert!(!surface_in_body("xqirin", "qirin", true));
        assert!(!surface_in_body("のfoo", "foo", false));
        Ok(())
    })
}

#[test]
fn related_rules_prefer_the_scene_exception_and_cap_independent_matches() -> anyhow::Result<()> {
    let db = setup();
    db.with_conn(|conn| {
        rule(conn, "vexa", "p", "Vexa-7", "bound");
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, sort_order, content)
             VALUES ('a-project-rule', 'p', 'scene', 'a', '{}'),
                    ('b-stale', 'p', 'scene', 'b', 'Norel'),
                    ('c-actual-mark', 'p', 'scene', 'c',
                     '{\"type\":\"text\",\"text\":\"Norel\",\"marks\":[{\"type\":\"codexSemanticLink\",\"attrs\":{\"entryId\":\"other\"}}]}'),
                    ('d-pin', 'p', 'scene', 'd', '{}'),
                    ('e-pin', 'p', 'scene', 'e', '{}'),
                    ('current', 'p', 'scene', 'f', 'Vexa-7'),
                    ('a-future', 'p', 'scene', 'g', '{}');
             INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
             VALUES ('a-project-rule', 'bound', 'now'), ('d-pin', 'other', 'now'),
                    ('e-pin', 'other', 'now'), ('current', 'other', 'now'),
                    ('a-future', 'other', 'now');
             INSERT INTO scene_codex_mentions (scene_id, codex_entry_id, source)
             VALUES ('b-stale', 'other', 'semantic'), ('c-actual-mark', 'other', 'semantic');
             INSERT INTO identity_correction_rule_revisions
                 (id, project_id, rule_id, revision_no, state, kind, scope_kind, scope_scene_id,
                  surface_text, entry_id, provenance_kind, actor_id, created_at, request_id)
             VALUES ('exception', 'p', 'exception', 1, 'active', 'must-link-surface', 'exact',
                     'current', 'Vexa-7', 'other', 'manual', 'author', 'now', 'exception');",
        )?;
        let tx = conn.unchecked_transaction()?;
        let ids: Vec<_> = rules_for_current(&tx)?.into_iter().map(|row| row.scene_id).collect();
        assert_eq!(ids, ["c-actual-mark", "d-pin"]);
        Ok(())
    })
}

fn rules_for_current(conn: &Connection) -> anyhow::Result<Vec<RelatedRuleScene>> {
    related_rule_scenes(conn, &source_for_current(conn)?)
}

fn source_for_current(
    conn: &Connection,
) -> anyhow::Result<crate::narrative_extraction::RetrievalSceneSource> {
    use crate::narrative_extraction::{read_retrieval_scene_source, RetrievalSceneSourceRead};

    let RetrievalSceneSourceRead::Available(source) =
        read_retrieval_scene_source(conn, "p", "current")?
    else {
        anyhow::bail!("missing fixture source");
    };
    Ok(source)
}

#[test]
fn related_past_scenes_use_renderer_story_coverage_and_inheritance() -> anyhow::Result<()> {
    use crate::narrative_extraction::related_past_scene_ids;

    let db = setup();
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO tree_nodes
                 (id, project_id, node_type, parent_id, sort_order, story_time_order, archived_at)
             VALUES ('past', 'p', 'scene', NULL, 'a', ' z ', NULL),
                    ('current', 'p', 'scene', NULL, 'c', 'a', NULL),
                    ('folder', 'p', 'folder', NULL, 'd', NULL, 'now');
             INSERT INTO tree_nodes
                 (id, project_id, node_type, parent_id, sort_order, story_time_order)
             VALUES ('hidden', 'p', 'scene', 'folder', 'a', 'm');",
        )?;
        let past = |id, mode| related_past_scene_ids(conn, "p", id, mode);
        assert_eq!(past("current", "reading")?, ["past"]);
        assert!(past("current", "auto")?.is_empty());
        assert_eq!(past("past", "auto")?, ["current"]);
        conn.execute_batch(
            "INSERT INTO tree_nodes (id, project_id, node_type, sort_order)
             VALUES ('inherits', 'p', 'scene', 'b');",
        )?;
        assert_eq!(past("current", "auto")?, ["past", "inherits"]);
        assert_eq!(past("inherits", "story")?, ["current", "past"]);
        conn.execute_batch("UPDATE tree_nodes SET story_time_order = NULL WHERE id = 'past';")?;
        assert_eq!(past("current", "story")?, ["past", "inherits"]);
        Ok(())
    })
}

#[test]
fn related_rules_bound_body_surfaces_matches_targets_and_scenes() -> anyhow::Result<()> {
    let db = setup();
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO codex_entries (id, project_id, name)
             VALUES ('extra1', 'p', 'Kavor-1'), ('extra2', 'p', 'Kavor-2'),
                    ('extra3', 'p', 'Kavor-3');
             INSERT INTO tree_nodes (id, project_id, node_type, sort_order, content)
             VALUES ('past-bound', 'p', 'scene', 'a', '{}'),
                    ('past-other', 'p', 'scene', 'b', '{}'),
                    ('current', 'p', 'scene', 'z', 'Vexa-7');
             INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
             VALUES ('past-bound', 'bound', 'now'), ('past-other', 'other', 'now');",
        )?;
        for i in (0..500).rev() {
            let surface = format!("tag-{i:03}");
            let target = match i {
                0 => "missing",
                9 | 14 | 301 => "other",
                11 => "extra1",
                12 => "extra2",
                13 => "extra3",
                _ => "bound",
            };
            rule(conn, &surface, "p", &surface, target);
        }
        conn.execute_batch("BEGIN")?;
        let read = |body: &str| -> anyhow::Result<Vec<String>> {
            let mut source = source_for_current(conn)?;
            source.canonical_source_text = body.to_owned();
            let rows = related_rule_scenes_before(
                conn,
                &source,
                Instant::now() + Duration::from_secs(60),
            )?;
            Ok(rows.into_iter().map(|row| row.scene_id).collect())
        };
        let ending = "のtag-300は tag-301 ";
        let long = format!(
            "{}{ending}tag-009",
            "星".repeat(RULE_BODY_CHARS - ending.chars().count()),
        );
        for _ in 0..2 {
            assert_eq!(read(&long)?, ["past-bound"]);
        }
        assert_eq!(
            read("tag-001 tag-002 tag-003 tag-004 tag-005 tag-006 tag-007 tag-008 tag-009")?,
            ["past-bound"],
        );
        assert_eq!(
            read("tag-010 tag-011 tag-012 tag-013 tag-014")?,
            ["past-bound"]
        );
        assert_eq!(read("tag-014")?, ["past-other"]);
        for i in 0..4 {
            let id = format!("candidate-{i}");
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, sort_order, content)
                 VALUES (?1, 'p', 'scene', ?1, '{}')",
                [&id],
            )?;
            conn.execute(
                "INSERT INTO scene_codex_mentions (scene_id, codex_entry_id, source)
                 VALUES (?1, 'other', 'semantic')",
                [&id],
            )?;
        }
        assert!(read("tag-014")?.is_empty());
        conn.execute_batch("COMMIT")?;
        Ok(())
    })
}
