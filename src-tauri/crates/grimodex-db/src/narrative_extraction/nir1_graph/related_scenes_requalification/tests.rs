//! CP-3a S1: the requalification of a worker's Graph for one Related Scenes
//! response (acceptance R-1 to R-10 of the CP-3a TASK, and the P1-1 and P2
//! rules of its integrator addendum).
//!
//! The world is the A3 fixture of the packing tests (two approved typed
//! Revisions of `Alice knows Bob`, a query Scene `a3-future`) with four more
//! live Scenes `g1` to `g4` before the query, each pinned to Bob. The worker's
//! Graph is built from the A3 results the way the worker records them
//! (`evaluate_nir1_entity_relation_disclosure_for_graph`), so a change of the
//! database after the Graph was built is what makes it stale.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use grimodex_core::narrative_nir1::EntityInput;
use grimodex_core::narrative_scene_scope::{
    NarrativeSceneMaterialConstraintV1, NarrativeSceneQueryIdentityV1,
    NarrativeScopeCompatibilityMarkerV1, NarrativeScopeConstraintV1, NarrativeScopePrincipalV1,
};
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::{params, OptionalExtension};
use serde_json::json;

use super::super::{Nir1GraphEdge, Nir1GraphMaterialBinding, Nir1GraphNode, Nir1QualifiedGraph};
use super::*;
use crate::narrative_extraction::incremental_freshness::run_incremental_freshness_cycle;
use crate::narrative_extraction::nir1_entity_relation::create_nir1_entity_relation_revision;
use crate::narrative_extraction::nir1_entity_relation::tests::{
    approve_typed_revision, create_typed_run, prepare_a3_scope_fixture, request_for_run,
    seed_run_and_catalog,
};
use crate::narrative_extraction::nir1_packing::tests::di1a_graph::{write_seal, GENERATION};
use crate::narrative_extraction::nir1_packing::tests::{
    PreparedWorkspace, RAW_SOURCE_PROJECT as PROJECT, RAW_SOURCE_SCENE as QUERY,
};
use crate::narrative_extraction::{
    ensure_scene_scope_binding_in_tx, read_narrative_scene_scope, read_retrieval_query_context,
    update_narrative_scene_scope, NarrativeSceneScopeUpdatePayload, NarrativeSceneScopeUpdateV1,
    RetrievalQueryContextRead,
};
use crate::state::ActiveWorkspaceSnapshot;
use crate::test_support::current_schema_memory;
use crate::Database;

const SEED: &str = "nir1-alice";
const REACHED: &str = "nir1-bob";
/// Live Scenes before the query, each pinned to the reached Entity. Their
/// relation to the Revisions: `g1` and `g3` are reached through the first
/// Revision's edge, `g2` and `g4` through the second's.
const SCENES: [&str; 4] = ["g1", "g2", "g3", "g4"];

fn body(text: &str) -> String {
    json!({
        "type": "doc",
        "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": text }] }],
    })
    .to_string()
}

fn add_scene(db: &Database, id: &str, sort_order: &str) -> Result<()> {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, content, sort_order)
             VALUES (?1, ?2, 'scene', ?3, ?4, ?5)",
            params![
                id,
                PROJECT,
                format!("Title of {id}"),
                body(&format!("The first line of {id}.")),
                sort_order
            ],
        )?;
        ensure_scene_scope_binding_in_tx(
            conn,
            PROJECT,
            id,
            "2026-09-17T00:00:00.000Z",
            crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
        )?;
        Ok(())
    })?;
    let current = db.with_read_transaction(|conn| read_narrative_scene_scope(conn, PROJECT, id))?;
    let exact = |reference: &str| NarrativeScopeConstraintV1::Exact {
        reference: reference.into(),
    };
    update_narrative_scene_scope(
        db,
        NarrativeSceneScopeUpdatePayload {
            project_id: PROJECT.into(),
            scene_id: id.into(),
            request_id: format!("req-scope-request-{id}"),
            session_id: "req-scope-session".into(),
            event_uid: format!("req-scope-event-{id}"),
            base_version: current.binding.version,
            updated_at: "2026-09-17T00:01:00.000Z".into(),
            scope: NarrativeSceneScopeUpdateV1 {
                schema_version: 1,
                compatibility_marker: NarrativeScopeCompatibilityMarkerV1::Explicit,
                query_identity: NarrativeSceneQueryIdentityV1 {
                    timeline: exact("timeline:main"),
                    worldline: exact("worldline:prime"),
                    narrative_layer: exact("layer:manuscript"),
                },
                material_constraint: NarrativeSceneMaterialConstraintV1 {
                    timeline: exact("timeline:main"),
                    worldline: exact("worldline:prime"),
                    narrative_layer: exact("layer:manuscript"),
                },
                knowledge_holder: NarrativeScopePrincipalV1::Reader {},
                audience: NarrativeScopePrincipalV1::Reader {},
            },
        },
    )?;
    Ok(())
}

struct World {
    _workspace: PreparedWorkspace,
    snapshot: ActiveWorkspaceSnapshot,
    revisions: Vec<String>,
}

impl World {
    fn new() -> Result<Self> {
        Self::with_relation("directed", true)
    }

    fn with_relation(direction: &str, approved: bool) -> Result<Self> {
        TEST_NOW.with(|now| now.set(None));
        TEST_TEXT_LIMIT.with(|limit| limit.set(None));
        EVALUATED.with(|log| log.borrow_mut().clear());
        let db = current_schema_memory()?;
        seed_run_and_catalog(&db)?;
        prepare_a3_scope_fixture(&db)?;
        if direction != "directed" {
            db.with_conn(|conn| {
                conn.execute("UPDATE codex_relations SET directionality=?1", [direction])?;
                Ok(())
            })?;
        }
        // The Scenes are made before the Revisions: adding a Scene changes the
        // project's Scope authority, which the Revisions are bound to.
        for (index, scene) in SCENES.iter().enumerate() {
            add_scene(&db, scene, &format!("a1{}", (b'b' + index as u8) as char))?;
        }
        run_incremental_freshness_cycle(&db)?;
        let mut revisions = Vec::new();
        for index in 0..2 {
            let run_id = format!("req-run-{index}");
            create_typed_run(&db, &run_id)?;
            let mut request = request_for_run(&db, &run_id, &format!("req-proposal-{index}"));
            request.bundle.relations[0].directionality = direction.into();
            let created = create_nir1_entity_relation_revision(&db, request)?;
            if approved {
                approve_typed_revision(&db, &run_id, &created)?;
            }
            revisions.push(created["revisionId"].as_str().unwrap().to_owned());
        }
        // B's seal at GENERATION, and the seed Entity pinned to the query Scene.
        write_seal(&db, GENERATION, false)?;
        db.with_conn(|conn| {
            for (index, scene) in SCENES.iter().enumerate() {
                conn.execute(
                    "INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
                     VALUES (?1, ?2, ?3)",
                    params![scene, REACHED, format!("2026-10-23T00:00:0{index}Z")],
                )?;
            }
            Ok(())
        })?;
        let workspace = PreparedWorkspace::new(db)?;
        let snapshot = workspace.snapshot()?;
        Ok(Self {
            _workspace: workspace,
            snapshot,
            revisions,
        })
    }

    fn db(&self) -> &Database {
        self.snapshot.db().db()
    }

    fn execute(&self, sql: &str) {
        self.db()
            .with_conn(|conn| {
                conn.execute_batch(sql)?;
                Ok(())
            })
            .unwrap();
    }

    fn workspace(&self) -> GraphDisclosureWorkspace {
        GraphDisclosureWorkspace::from_snapshot(&self.snapshot)
    }

    fn query(&self) -> GraphDisclosureQuery {
        let context = self
            .db()
            .with_read_transaction(|conn| {
                match read_retrieval_query_context(conn, PROJECT, QUERY)? {
                    RetrievalQueryContextRead::Available(context) => Ok(context),
                    other => anyhow::bail!("query context: {other:?}"),
                }
            })
            .unwrap();
        GraphDisclosureQuery::from_retrieval_query_context(&context)
    }

    /// The worker's Graph as of before `change`, with the tokens of the
    /// database as they are after it: its edges are current and its Scene
    /// associations are stale. (A write that reaches the change feed moves the
    /// Revisions' freshness, so a change made after the Graph was built would
    /// stale every path; this isolates the association.)
    fn projection_with_stale_scenes(&self, change: impl FnOnce()) -> Nir1GraphProjection {
        let before = self.projection();
        change();
        let mut after = self.projection();
        after.graph.scenes = before.graph.scenes;
        after
    }

    /// The worker's Graph as it is now: one edge per Revision (Alice to Bob),
    /// each Scene pinned to Bob with a one-edge path.
    fn projection(&self) -> Nir1GraphProjection {
        self.db()
            .with_read_transaction(|conn| {
                let mut edges = Vec::new();
                let mut scope_revision = None;
                let mut entities: Vec<Arc<EntityInput>> = Vec::new();
                for revision_id in &self.revisions {
                    let read = evaluate_nir1_entity_relation_disclosure_for_graph(
                        conn,
                        PROJECT,
                        revision_id,
                        QUERY,
                        None,
                    )?;
                    let Nir1EntityRelationDisclosureRead::Eligible(disclosure) = read else {
                        anyhow::bail!("the Revision is not eligible: {read:?}");
                    };
                    let bundle = &disclosure.revision.bundle;
                    if entities.is_empty() {
                        entities = bundle.entities.iter().cloned().map(Arc::new).collect();
                    }
                    let entity = |id: &str| {
                        Arc::clone(
                            entities
                                .iter()
                                .find(|entity| entity.entity_id == id)
                                .unwrap(),
                        )
                    };
                    let relation = &bundle.relations[0];
                    scope_revision = Some(disclosure.scope_authority_revision.clone());
                    edges.push(Nir1GraphEdge {
                        relation: Arc::new(relation.clone()),
                        from: entity(&relation.from_entity_id),
                        to: entity(&relation.to_entity_id),
                        binding: Arc::new(Nir1GraphMaterialBinding {
                            revision_id: disclosure.revision.revision_id.clone(),
                            decision_id: disclosure
                                .revision
                                .decision
                                .as_ref()
                                .unwrap()
                                .id()
                                .to_owned(),
                            decision_token: disclosure.decision_token.clone(),
                            freshness_token: disclosure.freshness_token.clone(),
                            scope_authority_revision: disclosure.scope_authority_revision.clone(),
                            query_scene_source_token: disclosure.query_scene_source_token.clone(),
                            query_scene_scope_token: disclosure.query_scene_scope_token.clone(),
                            query_scene_incarnation_id: disclosure
                                .query_scene_incarnation_id
                                .clone(),
                            reveal_state_token: disclosure.reveal_state_token.clone(),
                        }),
                    });
                }
                let nodes = entities
                    .iter()
                    .map(|entity| Nir1GraphNode {
                        entity: Arc::clone(entity),
                        hop: u8::from(entity.entity_id != SEED),
                        bindings: Vec::new(),
                        binding_scopes: Vec::new(),
                    })
                    .collect();
                let mut scenes = Vec::new();
                for (index, scene) in SCENES.iter().enumerate() {
                    // A Scene whose pin or row is gone has no association.
                    let Some((incarnation, scope_token, version, updated_at, rowid, created_at)) =
                        conn.query_row(
                            "SELECT b.scene_incarnation_id, b.source_token, n.version,
                                    n.updated_at, p.rowid, p.created_at
                               FROM scene_codex_pins p
                               JOIN tree_nodes n ON n.id = p.scene_id
                               JOIN narrative_scene_scope_bindings b ON b.scene_id = p.scene_id
                              WHERE p.scene_id = ?1 AND p.entry_id = ?2",
                            params![scene, REACHED],
                            |row| {
                                Ok((
                                    row.get::<_, Option<String>>(0)?,
                                    row.get::<_, Option<String>>(1)?,
                                    row.get::<_, i64>(2)?,
                                    row.get::<_, String>(3)?,
                                    row.get::<_, i64>(4)?,
                                    row.get::<_, String>(5)?,
                                ))
                            },
                        )
                        .optional()?
                    else {
                        continue;
                    };
                    scenes.push(Nir1GraphSceneAssociation {
                        scene_id: (*scene).to_owned(),
                        scene_incarnation_id: incarnation,
                        scene_source_token: format!("v{version}@{updated_at}"),
                        scene_scope_token: scope_token,
                        pin_rowid: rowid,
                        pin_entry_id: REACHED.to_owned(),
                        pin_created_at: created_at,
                        path_hop: 1,
                        path_edge_indices: vec![u16::try_from(index % 2).unwrap()],
                    });
                }
                Ok(Nir1GraphProjection {
                    project_id: PROJECT.to_owned(),
                    query_scene_id: QUERY.to_owned(),
                    scope_revision,
                    graph: Nir1QualifiedGraph {
                        seed_entity_id: SEED.to_owned(),
                        generation: GENERATION,
                        nodes,
                        edges,
                        scene_total: scenes.len(),
                        scenes,
                    },
                    elapsed: Duration::ZERO,
                })
            })
            .unwrap()
    }
}

const OPEN: AppendSlot = AppendSlot {
    ir_uses_common_slot: false,
    raw_count: 3,
};

fn transaction_budget() -> ParticipantSqlOperationBudget {
    ParticipantSqlOperationBudget::new(
        Arc::new(AtomicBool::new(false)),
        Instant::now() + Duration::from_secs(60),
        Duration::from_secs(5),
    )
}

fn ample() -> GraphOnlyBudget {
    GraphOnlyBudget::new(u64::MAX / 2, None)
}

fn set(scenes: &[&str]) -> BTreeSet<String> {
    scenes.iter().map(|scene| (*scene).to_owned()).collect()
}

struct Call<'a> {
    expected_seed: Option<(&'a str, &'a str)>,
    world: &'a World,
    projection: &'a Nir1GraphProjection,
    displayed: BTreeSet<String>,
    slot: AppendSlot,
    budget: GraphOnlyBudget,
}

impl<'a> Call<'a> {
    fn new(world: &'a World, projection: &'a Nir1GraphProjection, displayed: &[&str]) -> Self {
        Self {
            expected_seed: None,
            world,
            projection,
            displayed: set(displayed),
            slot: OPEN,
            budget: ample(),
        }
    }

    fn with_budget(mut self, budget: GraphOnlyBudget) -> Self {
        self.budget = budget;
        self
    }

    fn with_slot(mut self, slot: AppendSlot) -> Self {
        self.slot = slot;
        self
    }

    fn run_with(
        &self,
        transaction: ParticipantSqlOperationBudget,
        check: &mut dyn FnMut() -> Result<()>,
    ) -> Result<GraphRequalification> {
        let workspace = self.world.workspace();
        let query = self.world.query();
        let input = GraphRequalificationInput {
            expected_seed: self.expected_seed,
            project_id: PROJECT,
            query_scene_id: QUERY,
            projection: self.projection,
            displayed_scene_ids: &self.displayed,
            slot: self.slot,
            workspace: &workspace,
            query: &query,
            graph_only_budget: &self.budget,
        };
        with_graph_requalification_read(&self.world.snapshot, transaction, |conn| {
            requalify_graph_for_related_scenes(conn, &input, check)
        })
    }

    fn run(&self) -> GraphRequalification {
        self.run_with(transaction_budget(), &mut || Ok(())).unwrap()
    }
}

mod related_scenes_seed_tests {
    use super::related_scenes_seed::{BEGIN, CANDIDATES, RECHECK, ROWS};
    use super::*;
    use crate::narrative_extraction::nir1_capacity::project_read_probe::{recording, Read};
    use crate::narrative_extraction::nir1_graph::SCENE_BODY_READ_MAX_BYTES;

    impl World {
        fn unpin(&self) {
            self.execute("DELETE FROM scene_codex_pins WHERE scene_id='a3-future'");
        }

        fn scene(&self, pov: Option<&str>, actors: &[&str], links: &[&str], text: &str) {
            let mut content = vec![json!({"type":"sceneBeat","attrs":{"id":"beat"},"content":
                actors.iter().map(|id|json!({"type":"mention","attrs":{"id":id,"role":"actor"}})).collect::<Vec<_>>()})];
            content.push(json!({"type":"paragraph","content":[{"type":"text","text":text}]}));
            content.extend(links.iter().map(|id| {
                json!({"type":"text","text":"link","marks":[
                {"type":"codexSemanticLink","attrs":{"entryId":id}}]})
            }));
            self.db().with_conn(|conn| {
                conn.execute("UPDATE tree_nodes SET pov_character_id=?1,content=?2 WHERE id=?3",
                    params![pov,json!({"type":"doc","content":content}).to_string(),QUERY])?;
                for (source, ids) in [("beat",actors),("semantic",links)] {
                    for id in ids {
                        conn.execute("INSERT OR IGNORE INTO scene_codex_mentions VALUES (?1,?2,?3,'actor')",params![QUERY,id,source])?;
                    }
                }
                Ok(())
            }).unwrap();
        }

        fn choose(&self) -> Option<(String, &'static str)> {
            self.db()
                .with_read_transaction(|conn| {
                    let before = conn.total_changes();
                    let seed = GraphRequalificationInput::select_seed(
                        conn,
                        PROJECT,
                        QUERY,
                        now(),
                        &mut || Ok(()),
                    )?;
                    assert_eq!(conn.total_changes(), before);
                    Ok(seed)
                })
                .unwrap()
        }

        fn count(&self) -> u64 {
            self.db()
                .with_conn(|conn| Ok(conn.total_changes()))
                .unwrap()
        }
    }

    fn automatic() -> World {
        let world = World::new().unwrap();
        world.unpin();
        TEST_NOW.set(Some(Instant::now()));
        world
    }

    #[test]
    fn current_roles_rank_before_links_and_break_ties_by_id() {
        let w = World::with_relation("symmetric", true).unwrap();
        w.unpin();
        TEST_NOW.set(Some(Instant::now()));
        let both = &[REACHED, SEED];
        for (pov, actors, links, id, stage) in [
            (Some(REACHED), &both[..], &both[..], REACHED, "pov"),
            (None, &[REACHED][..], &both[..], REACHED, "beat-actor"),
            (None, &both[..], &both[..], SEED, "beat-actor"),
            (None, &[][..], &both[..], SEED, "link"),
        ] {
            w.scene(pov, actors, links, "scene");
            assert_eq!(w.choose(), Some((id.into(), stage)));
        }
    }

    #[test]
    fn skip_incoming_and_missing_relations_and_read_the_query_once() {
        let w = automatic();
        w.execute("INSERT INTO codex_entries(id,project_id) VALUES ('empty','default-project')");
        w.scene(Some(REACHED), &["empty"], &[SEED], "scene");
        let (seed, reads) = recording(|| w.choose());
        assert_eq!(seed, Some((SEED.into(), "link")));
        assert_eq!(reads.get(&Read::QueryScene), Some(&1));
        w.db()
            .with_read_transaction(|conn| {
                assert_eq!(
                    read_nir1_graph_seed_in_tx(conn, PROJECT, QUERY)?,
                    Nir1GraphSeedRead::NoPin
                );
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn unapproved_relations_are_not_evidence() {
        let w = World::with_relation("directed", false).unwrap();
        w.unpin();
        w.scene(Some(SEED), &[], &[], "scene");
        assert_eq!(w.choose(), None);
    }

    #[test]
    fn long_body_keeps_only_disclosed_viewpoint() {
        let w = automatic();
        let text = "x".repeat(SCENE_BODY_READ_MAX_BYTES + 1);
        w.scene(None, &[SEED], &[SEED], &text);
        assert_eq!(w.choose(), None);
        w.scene(Some(SEED), &[SEED], &[SEED], &text);
        assert_eq!(w.choose(), Some((SEED.into(), "pov")));
        w.execute("UPDATE codex_entries SET context_mode='hidden' WHERE id='nir1-bob'");
        assert_eq!(w.choose(), None);
    }

    #[test]
    fn saved_marks_must_back_the_index_and_names_do_not_count() {
        let w = automatic();
        w.scene(None, &[SEED], &[SEED], "Alice");
        w.scene(None, &[], &[], "Alice");
        w.execute(
            "INSERT INTO scene_codex_mentions VALUES ('a3-future','nir1-alice','body','mentioned')",
        );
        assert_eq!(w.choose(), None);
        w.execute(r#"UPDATE tree_nodes SET content='{"type":"doc","content":[{"type":"sceneBeat","attrs":{"id":""},"content":[{"type":"mention","attrs":{"id":"nir1-alice","role":"actor"}}]}]}' WHERE id='a3-future'"#);
        assert_eq!(w.choose(), None);
        w.execute("UPDATE tree_nodes SET content='not json' WHERE id='a3-future'");
        assert_eq!(w.choose(), None);
    }

    #[test]
    fn only_visible_distinct_entries_count_towards_the_candidate_limit() {
        let w = automatic();
        let ids = (0..=CANDIDATES)
            .map(|i| format!("early-{i}"))
            .collect::<Vec<_>>();
        for id in &ids {
            w.execute(&format!(
                "INSERT INTO codex_entries(id,project_id) VALUES ('{id}','default-project')"
            ));
        }
        w.execute("UPDATE codex_entries SET context_mode='hidden' WHERE id='early-0'");
        let entries = ids.iter().map(String::as_str).collect::<Vec<_>>();
        w.scene(Some(entries[1]), &entries[..CANDIDATES], &[SEED], "scene");
        assert_eq!(w.choose(), Some((SEED.into(), "link")));
        w.scene(Some(entries[1]), &entries, &[SEED], "scene");
        assert_eq!(w.choose(), None);
    }

    #[test]
    fn first_pin_never_falls_back_and_excluded_entries_stay_out() {
        let w = World::new().unwrap();
        TEST_NOW.set(Some(Instant::now()));
        w.scene(Some(SEED), &[], &[], "scene");
        w.execute(
            "INSERT INTO codex_entries(id,project_id) VALUES ('first','default-project');
            INSERT INTO scene_codex_pins VALUES ('a3-future','first','2001-01-01')",
        );
        assert_eq!(w.choose(), Some(("first".into(), "pin")));
        for mode in ["hidden", "suppress"] {
            w.execute(&format!(
                "UPDATE codex_entries SET context_mode='{mode}' WHERE id='first'"
            ));
            assert_eq!(w.choose(), None);
            w.execute(&format!("UPDATE codex_entries SET context_mode='always' WHERE id='first';
              INSERT INTO codex_entry_phases(id,entry_id,anchor_node_id,context_mode_override) VALUES ('phase','first','a3-source','{mode}')"));
            assert_eq!(w.choose(), None);
            w.execute("DELETE FROM codex_entry_phases WHERE id='phase'");
            assert_eq!(w.choose(), Some(("first".into(), "pin")));
        }
        w.unpin();
        for mode in ["hidden", "suppress"] {
            w.execute(&format!(
                "UPDATE codex_entries SET context_mode='{mode}' WHERE id='nir1-alice'"
            ));
            assert_eq!(w.choose(), None);
            w.execute("UPDATE codex_entries SET context_mode='mentioned' WHERE id='nir1-alice'");
            assert_eq!(w.choose(), Some((SEED.into(), "pov")));
        }
    }

    #[test]
    fn excluded_viewpoint_is_skipped_before_reading_the_edge_index() {
        let w = automatic();
        w.scene(Some(SEED), &[], &[], "scene");
        let read = Arc::new(AtomicBool::new(false));
        let observed = Arc::clone(&read);
        w.db()
            .with_conn_mut(|conn| {
                conn.authorizer(Some(move |context: AuthContext<'_>| {
                    if matches!(
                        context.action,
                        AuthAction::Read {
                            table_name: "narrative_dependency_edges",
                            ..
                        }
                    ) {
                        observed.store(true, Ordering::SeqCst);
                    }
                    Authorization::Allow
                }))?;
                Ok(())
            })
            .unwrap();
        assert_eq!(w.choose(), Some((SEED.into(), "pov")));
        assert!(read.swap(false, Ordering::SeqCst));
        // 基本設定で除外すると視点の取得で止まるため、時期の設定だけで除外する。
        w.execute(
            "INSERT INTO codex_entry_phases(id,entry_id,anchor_node_id)
            VALUES ('phase','nir1-alice','a3-source')",
        );
        for mode in ["hidden", "suppress"] {
            w.execute(&format!(
                "UPDATE codex_entry_phases SET context_mode_override='{mode}' WHERE id='phase'"
            ));
            read.store(false, Ordering::SeqCst);
            assert_eq!(w.choose(), None);
            assert!(!read.load(Ordering::SeqCst), "{mode}");
        }
    }

    #[test]
    fn unreadable_pin_phase_leaves_the_begin_without_a_seed() {
        let w = World::new().unwrap();
        TEST_NOW.set(Some(Instant::now()));
        w.scene(None, &[], &[], "Vexa-7");
        w.execute(
            "INSERT INTO identity_correction_rule_revisions
             (id,project_id,rule_id,revision_no,state,kind,scope_kind,surface_text,entry_id,
              reason,provenance_kind,actor_id,created_at,request_id)
             VALUES ('rule','default-project','rule',1,'active','must-link-surface','any',
                     'Vexa-7','nir1-bob','test','manual','author','now','rule')",
        );
        let usual = || {
            use crate::narrative_extraction::{
                read_retrieval_scene_source, RetrievalSceneSourceRead,
            };
            w.db()
                .with_read_transaction(|conn| {
                    let RetrievalSceneSourceRead::Available(source) =
                        read_retrieval_scene_source(conn, PROJECT, QUERY)?
                    else {
                        panic!("場面が必要")
                    };
                    Ok(json!(crate::related_rule_scenes(conn, &source)?))
                })
                .unwrap()
        };
        let before = usual();
        assert!(!before.as_array().unwrap().is_empty());
        assert_eq!(w.choose(), Some((SEED.into(), "pin")));
        w.execute(
            "INSERT INTO codex_entry_phases(id,entry_id,anchor_node_id,label)
            VALUES ('phase','nir1-alice','a3-source',CAST(x'ff' AS TEXT))",
        );
        assert_eq!(w.choose(), None);
        assert_eq!(usual(), before);
    }

    #[test]
    fn an_unusable_first_pin_blocks_all_lower_choices() {
        use crate::narrative_extraction::nir1_graph::c_query_worker::REQUEST_BYTES;
        let w = World::new().unwrap();
        TEST_NOW.set(Some(Instant::now()));
        w.scene(Some(SEED), &[], &[], "scene");
        for id in ["  ".to_owned(), "x".repeat(REQUEST_BYTES + 1)] {
            w.db()
                .with_conn(|conn| {
                    conn.execute(
                        "INSERT INTO codex_entries(id,project_id) VALUES (?1,?2)",
                        params![id, PROJECT],
                    )?;
                    conn.execute(
                        "INSERT INTO scene_codex_pins VALUES (?1,?2,'2001-01-01')",
                        params![QUERY, id],
                    )?;
                    Ok(())
                })
                .unwrap();
            assert_eq!(w.choose(), None);
            w.execute("DELETE FROM scene_codex_pins WHERE created_at='2001-01-01'");
        }
        assert_eq!(w.choose(), Some((SEED.into(), "pin")));
    }

    #[test]
    fn time_expires_immediately_after_the_shared_query_read() {
        let w = automatic();
        w.scene(Some(SEED), &[], &[], "scene");
        let start = now();
        let mut calls = 0;
        let (seed, reads) = recording(|| {
            w.db()
                .with_read_transaction(|conn| {
                    GraphRequalificationInput::select_seed(conn, PROJECT, QUERY, start, &mut || {
                        calls += 1;
                        if calls == 3 {
                            TEST_NOW.set(Some(start + BEGIN));
                        }
                        Ok(())
                    })
                })
                .unwrap()
        });
        assert_eq!(seed, None);
        assert_eq!(reads.get(&Read::QueryScene), Some(&1));
        assert_eq!(calls, 3);
    }

    #[test]
    fn recheck_compares_both_stage_and_id_and_visibility() {
        let w = automatic();
        w.scene(None, &[], &[SEED], "scene");
        let projection = w.projection();
        let mut call = Call::new(&w, &projection, &[]);
        call.expected_seed = Some((SEED, "link"));
        assert_eq!(w.choose(), Some((SEED.into(), "link")));
        w.scene(Some(SEED), &[], &[SEED], "scene");
        assert_eq!(dropped(call.run()), GraphRequalificationDrop::SeedChanged);
        w.execute("INSERT INTO scene_codex_pins VALUES ('a3-future','nir1-bob','2001-01-01')");
        call.expected_seed = Some((SEED, "pin"));
        assert_eq!(dropped(call.run()), GraphRequalificationDrop::SeedChanged);
        w.unpin();
        w.scene(None, &[], &[SEED], "scene");
        call.expected_seed = Some((SEED, "link"));
        w.execute("UPDATE codex_entries SET context_mode='suppress' WHERE id='nir1-alice'");
        assert_eq!(dropped(call.run()), GraphRequalificationDrop::SeedChanged);
    }

    #[test]
    fn automatic_projection_is_list_only_on_each_use() {
        let w = automatic();
        w.scene(Some(SEED), &[], &[], "scene");
        let projection = w.projection();
        let mut call = Call::new(&w, &projection, &["g1"]);
        call.expected_seed = Some((SEED, "pov"));
        let before = w.count();
        for _ in 0..2 {
            let out = qualified(call.run());
            assert!(out.attachments.is_empty());
            assert!(out.graph_only_row.is_none());
            assert_eq!(list_ids(&out), ["g2", "g3", "g4"]);
            let (entity, stage) = out.seed.unwrap();
            assert_eq!(
                (entity.entity_id.as_str(), entity.label.as_str(), stage),
                (SEED, "Alice", "pov")
            );
        }
        assert_eq!(w.count(), before);
    }

    #[test]
    fn automatic_list_reuses_the_seed_read_in_its_transaction() {
        let w = automatic();
        w.scene(Some(SEED), &[], &[], "scene");
        let projection = w.projection();
        let mut call = Call::new(&w, &projection, &[]);
        call.expected_seed = Some((SEED, "pov"));
        let (out, reads) = recording(|| qualified(call.run()));
        assert!(!out.graph_only_list.is_empty());
        assert_eq!(reads.get(&Read::QueryScene), Some(&1));
    }

    #[test]
    fn pinned_paths_and_list_reuse_the_seed_read_in_their_transaction() {
        let w = World::new().unwrap();
        TEST_NOW.set(Some(Instant::now()));
        let projection = w.projection();
        let mut call = Call::new(&w, &projection, &["g1"]);
        call.expected_seed = Some((SEED, "pin"));
        let (out, reads) = recording(|| qualified(call.run()));
        assert!(!out.attachments.is_empty());
        assert!(!out.graph_only_list.is_empty());
        assert_eq!(reads.get(&Read::QueryScene), Some(&1));
    }

    #[test]
    fn pinned_click_reuses_the_seed_read_in_a_fresh_transaction() {
        let w = World::new().unwrap();
        TEST_NOW.set(Some(Instant::now()));
        let projection = w.projection();
        let mut call = Call::new(&w, &projection, &[]);
        call.expected_seed = Some((SEED, "pin"));
        let out = qualified(call.run());
        let GraphOnlySceneDisclosure::Eligible(scene) = &out.graph_only else {
            panic!("押せる行が必要")
        };
        let (result, reads) = recording(|| click(&w, scene.binding(), &row_of(&out).click_path));
        assert!(matches!(result.unwrap(), GraphOnlyClick::Allowed(_)));
        assert_eq!(reads.get(&Read::QueryScene), Some(&1));
    }

    #[test]
    fn seed_name_counts_towards_the_attachment_text_limit() {
        let w = automatic();
        w.scene(Some(SEED), &[], &[], "scene");
        let projection = w.projection();
        let mut call = Call::new(&w, &projection, &[]);
        call.expected_seed = Some((SEED, "pov"));
        TEST_TEXT_LIMIT.set(Some("Alice".len()));
        assert_eq!(qualified(call.run()).seed.unwrap().0.label, "Alice");
        TEST_TEXT_LIMIT.set(Some("Alice".len() - 1));
        assert_eq!(
            dropped(call.run()),
            GraphRequalificationDrop::AttachmentLimit
        );
    }

    #[test]
    fn pin_keeps_paths_row_and_list() {
        let w = World::new().unwrap();
        TEST_NOW.set(Some(Instant::now()));
        let projection = w.projection();
        let mut call = Call::new(&w, &projection, &["g1"]);
        let old = qualified(call.run());
        call.expected_seed = Some((SEED, "pin"));
        let current = qualified(call.run());
        assert_eq!(current.attachments, old.attachments);
        assert!(!current.attachments.is_empty());
        assert_eq!(row_of(&current).path, row_of(&old).path);
        assert_eq!(list_ids(&current), list_ids(&old));
        assert_eq!(current.seed.as_ref().unwrap().1, "pin");
        let GraphOnlySceneDisclosure::Eligible(scene) = &current.graph_only else {
            panic!("eligible")
        };
        let path = &row_of(&current).click_path;
        assert!(matches!(
            click(&w, scene.binding(), path).unwrap(),
            GraphOnlyClick::Allowed(_)
        ));
        w.unpin();
        assert!(matches!(
            click(&w, scene.binding(), path).unwrap(),
            GraphOnlyClick::Refused(_)
        ));
    }

    #[test]
    fn other_index_kinds_also_spend_the_row_budget() {
        let w = automatic();
        w.scene(Some(SEED), &[], &[], "scene");
        w.execute(&format!("WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<{ROWS})
            INSERT INTO narrative_dependency_edges(rowid,id,project_id,consumer_kind,consumer_key,source_object_identity,created_at)
            SELECT i+100000,'decoy'||i,'default-project','other','key'||i,'codex:nir1-alice','now' FROM r;
            UPDATE narrative_dependency_edges SET rowid=rowid+200000 WHERE consumer_kind='proposal-revision' AND source_object_identity='codex:nir1-alice'"));
        assert_eq!(w.choose(), None);
        w.execute("DELETE FROM narrative_dependency_edges WHERE id='decoy1'");
        assert_eq!(w.choose(), Some((SEED.into(), "pov")));
    }

    #[test]
    fn an_over_limit_index_page_is_not_a_database_failure() {
        let w = automatic();
        w.scene(Some(SEED), &[], &[], "scene");
        w.execute("INSERT INTO narrative_dependency_edges(id,project_id,consumer_kind,consumer_key,source_object_identity,created_at)
            VALUES('decoy','default-project','other',hex(zeroblob(1048576)),'codex:nir1-alice','now')");
        assert_eq!(w.choose(), None);
    }

    #[test]
    fn deadlines_and_cancellation_are_distinct() {
        let w = automatic();
        w.scene(Some(SEED), &[], &[], "scene");
        let start = now();
        w.db()
            .with_read_transaction(|conn| {
                TEST_NOW.set(Some(start + BEGIN));
                assert_eq!(
                    GraphRequalificationInput::select_seed(
                        conn,
                        PROJECT,
                        QUERY,
                        start,
                        &mut || Ok(())
                    )?,
                    None
                );
                assert!(GraphRequalificationInput::select_seed(
                    conn,
                    PROJECT,
                    QUERY,
                    start,
                    &mut || anyhow::bail!("cancel")
                )
                .is_err());
                Ok(())
            })
            .unwrap();
        TEST_NOW.set(Some(start));
        let projection = w.projection();
        let mut call = Call::new(&w, &projection, &[]);
        call.expected_seed = Some((SEED, "pov"));
        let mut checks = 0;
        let result = call
            .run_with(transaction_budget(), &mut || {
                checks += 1;
                if checks == 2 {
                    TEST_NOW.set(Some(start + RECHECK));
                }
                Ok(())
            })
            .unwrap();
        assert_eq!(dropped(result), GraphRequalificationDrop::SeedChanged);
    }
}

fn qualified(result: GraphRequalification) -> Box<QualifiedGraphForRelatedScenes> {
    match result {
        GraphRequalification::Qualified(qualified) => qualified,
        GraphRequalification::Dropped(reason) => panic!("the Graph was dropped: {reason:?}"),
    }
}

fn dropped(result: GraphRequalification) -> GraphRequalificationDrop {
    match result {
        GraphRequalification::Dropped(reason) => reason,
        GraphRequalification::Qualified(_) => panic!("the Graph was expected to be dropped"),
    }
}

fn scene_ids(attachments: &[GraphPathAttachment]) -> Vec<&str> {
    attachments
        .iter()
        .map(|attachment| attachment.scene_id.as_str())
        .collect()
}

fn graph_only_scene(qualified: &QualifiedGraphForRelatedScenes) -> Option<&str> {
    match &qualified.graph_only {
        GraphOnlySceneDisclosure::Eligible(scene) => Some(scene.scene_id()),
        GraphOnlySceneDisclosure::NotAppended(_) => None,
    }
}

fn list_ids(result: &QualifiedGraphForRelatedScenes) -> Vec<&str> {
    result
        .graph_only_list
        .iter()
        .map(|row| row.path.scene_id.as_str())
        .collect()
}

#[test]
fn graph_list_is_separate_ranked_and_never_judges_a_fourth_candidate() {
    let world = World::new().unwrap();
    let mut projection = world.projection();
    let result = qualified(Call::new(&world, &projection, &[]).run());
    assert_eq!(graph_only_scene(&result), Some("g1"));
    assert_eq!(list_ids(&result), ["g2", "g3", "g4"]);
    assert_eq!(result.graph_only_list[0].title, "Title of g2");
    assert_eq!(
        result.graph_only_list[0].path.edges[0].evidence[0].quote,
        "Alice"
    );
    let full = AppendSlot {
        ir_uses_common_slot: false,
        raw_count: 8,
    };
    let run = |projection: &Nir1GraphProjection| {
        let budget = ample();
        let result = qualified(
            Call::new(&world, projection, &[])
                .with_slot(full)
                .with_budget(budget.clone())
                .run(),
        );
        assert_eq!(graph_only_scene(&result), None);
        assert_eq!(list_ids(&result), ["g1", "g2", "g3"]);
        budget.vm_steps_used()
    };
    let with_four = run(&projection);
    projection.graph.scenes.truncate(3);
    assert_eq!(run(&projection), with_four);
}

#[test]
fn graph_list_uses_one_disclosure_for_the_same_title_and_path_as_the_original_row() {
    let world = World::new().unwrap();
    let mut projection = world.projection();
    projection.graph.scenes.truncate(1);
    let budget = ample();
    let original = qualified(
        Call::new(&world, &projection, &[])
            .with_budget(budget.clone())
            .run(),
    );
    let GraphOnlySceneDisclosure::Eligible(scene) = &original.graph_only else {
        panic!("expected the original row");
    };
    // Give the list exactly the SQL budget used by one disclosure.
    let listed = qualified(
        Call::new(&world, &projection, &[])
            .with_slot(AppendSlot {
                raw_count: 8,
                ..OPEN
            })
            .with_budget(GraphOnlyBudget::new(budget.vm_steps_used(), None))
            .run(),
    );
    assert_eq!(list_ids(&listed), [scene.scene_id()]);
    assert_eq!(listed.graph_only_list[0].title, scene.title());
    assert_eq!(
        listed.graph_only_list[0].path,
        original.graph_only_row.unwrap().path
    );
}

// Give only g2 a different relation, so hiding its target cannot stale
// the paths used by the other three scenes.
fn separate_g2_path(world: &mut World) -> Nir1GraphProjection {
    world.execute("INSERT INTO codex_entries (id, project_id, type, name, summary, updated_at)
                   VALUES ('eve', 'default-project', 'character', 'Eve', 'Eve', '2026-09-12T00:00:00Z');
                   INSERT INTO codex_relations (id, project_id, from_codex_id, to_codex_id, relation_type,
                       directionality, version, updated_at)
                   VALUES ('eve-edge', 'default-project', 'nir1-alice', 'eve', 'knows', 'directed', 1, '2026-09-12T00:00:00Z');");
    let db = world.db();
    run_incremental_freshness_cycle(db).unwrap();
    create_typed_run(db, "eve-run").unwrap();
    let mut request = request_for_run(db, "eve-run", "eve-proposal");
    let entity = &mut request.bundle.entities[1];
    entity.entity_id = "eve".into();
    entity.label = "Eve".into();
    entity.source_token = "codex:eve@2026-09-12T00:00:00Z".into();
    entity.evidence[0].source_ref = "codex:eve".into();
    entity.evidence[0].quote = "Eve".into();
    let relation = &mut request.bundle.relations[0];
    relation.edge_id = "eve-edge".into();
    relation.to_entity_id = "eve".into();
    relation.source_token = "v1@2026-09-12T00:00:00Z:relation:eve-edge".into();
    let created = create_nir1_entity_relation_revision(db, request).unwrap();
    approve_typed_revision(db, "eve-run", &created).unwrap();
    write_seal(db, GENERATION, false).unwrap();
    let mut projection = world.projection();
    world.execute("UPDATE scene_codex_pins SET entry_id='eve' WHERE scene_id='g2';");
    let eve = created["revisionId"].as_str().unwrap().to_owned();
    let revisions = std::mem::replace(&mut world.revisions, vec![eve]);
    let edge = world.projection().graph.edges.remove(0);
    world.revisions = revisions;
    projection.graph.edges = world.projection().graph.edges;
    projection.graph.edges.push(edge);
    projection.graph.scenes[1].pin_entry_id = "eve".into();
    projection.graph.scenes[1].path_edge_indices = vec![2];
    projection
}

#[test]
fn graph_list_drops_only_the_hidden_unrevealed_late_or_deleted_row_at_each_position() {
    const CONTROL: &str = "UPDATE codex_entries SET context_mode = context_mode WHERE id = 'eve';";
    for (change, rejection) in [
        (CONTROL, None),
        (
            "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'eve';",
            Some("source-revision-changed"),
        ),
        (
            "INSERT INTO foreshadows (id, project_id, title, secret, abandoned, payoff_confirmed, created_at, updated_at)
               VALUES ('secret', 'default-project', 'F', 1, 0, 0, 0, 0);
             INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id) VALUES ('secret', 'eve');",
            Some("a3-reveal-unavailable"),
        ),
        ("UPDATE tree_nodes SET sort_order='a3' WHERE id='g2';", None),
        ("DELETE FROM tree_nodes WHERE id = 'g2';", None),
    ] {
        let mut world = World::new().unwrap();
        let mut projection = separate_g2_path(&mut world);
        assert_eq!(list_ids(&qualified(Call::new(&world, &projection, &[]).run())), ["g2", "g3", "g4"]);
        world.execute(change);
        // Keep the other paths current even when the project generation changes.
        write_seal(world.db(), GENERATION, false).unwrap();
        let current = world.projection();
        projection.scope_revision = current.scope_revision;
        for (at, edge) in current.graph.edges.into_iter().enumerate() {
            projection.graph.edges[at] = edge;
        }
        // Hidden and unrevealed revisions fail disclosure before edge tokens are compared.
        if let Some(expected) = rejection {
            let revision = &projection.graph.edges[2].binding.revision_id;
            let read = world.db().with_read_transaction(|conn| {
                evaluate_nir1_entity_relation_disclosure_for_graph(conn, PROJECT, revision, QUERY, None)
            }).unwrap();
            let Nir1EntityRelationDisclosureRead::Unavailable { reason } = read else {
                panic!("expected disclosure to reject {change}");
            };
            assert_eq!(reason, expected);
        }
        for pos in 1..=3 {
            projection.graph.scenes.swap(1, pos);
            let result = qualified(Call::new(&world, &projection, &[]).run());
            assert_eq!(graph_only_scene(&result), Some("g1"));
            let mut expected = vec!["g2", "g3", "g4"];
            expected.swap(0, pos - 1);
            if change != CONTROL {
                expected.remove(pos - 1);
            }
            assert_eq!(list_ids(&result), expected, "{change} at {pos}");
            projection.graph.scenes.swap(1, pos);
        }
        if change == CONTROL {
            Arc::make_mut(&mut projection.graph.edges[2].binding).freshness_token.clear();
            let result = qualified(Call::new(&world, &projection, &[]).run());
            assert_eq!(list_ids(&result), ["g3", "g4"], "only the edge token differs");
        }
    }
}

#[test]
fn graph_list_budget_and_deadline_are_shared_with_the_original_row() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let run = |budget: GraphOnlyBudget| {
        qualified(
            Call::new(&world, &projection, &[])
                .with_budget(budget)
                .run(),
        )
    };
    let budget = ample();
    assert_eq!(list_ids(&run(budget.clone())), ["g2", "g3", "g4"]);
    let total = budget.vm_steps_used();
    let limited = GraphOnlyBudget::new(total - 1, None);
    let short = run(limited.clone());
    assert_eq!(limited.vm_steps_used(), total - 1);
    assert_eq!(graph_only_scene(&short), Some("g1"));
    assert_eq!(list_ids(&short), ["g2", "g3"]);
    assert_eq!(list_ids(&run(GraphOnlyBudget::new(total, None))).len(), 3);
    let deadline = Instant::now() + Duration::from_secs(10);
    let budget = GraphOnlyBudget::standard(Some(deadline));
    let result = Call::new(&world, &projection, &[])
        .with_budget(budget.clone())
        .run_with(transaction_budget(), &mut || {
            if budget.vm_steps_used() >= total - 1 {
                TEST_NOW.with(|clock| clock.set(Some(deadline)));
            }
            Ok(())
        })
        .unwrap();
    TEST_NOW.with(|clock| clock.set(None));
    let result = qualified(result);
    assert_eq!(graph_only_scene(&result), Some("g1"));
    assert_eq!(list_ids(&result), ["g2", "g3"]);
}

fn evaluated() -> Vec<String> {
    EVALUATED.with(|log| log.borrow().clone())
}

fn is_validation_terminated_error(error: &anyhow::Error) -> bool {
    error
        .chain()
        .any(|cause| cause.is::<ValidationTerminated>())
}

// ---- the whole response --------------------------------------------------------

#[test]
fn a_current_graph_attaches_the_displayed_paths_and_discloses_one_graph_only_scene() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
    assert_eq!(scene_ids(&result.attachments), ["g1", "g2"]);
    // The displayed Scenes are not Graph-only candidates; the first candidate
    // in tuple order that is eligible is.
    assert_eq!(graph_only_scene(&result), Some("g3"));
    let GraphOnlySceneDisclosure::Eligible(scene) = &result.graph_only else {
        unreachable!()
    };
    assert_eq!(scene.title(), "Title of g3");
    assert_eq!(scene.excerpt(), "The first line of g3.");

    // The path additions carry the text of the Revision, one or two edges.
    let first = &result.attachments[0];
    assert_eq!(first.hop, 1);
    assert_eq!(first.edges.len(), 1);
    let edge = &first.edges[0];
    assert_eq!(edge.edge_id, "nir1-edge");
    assert_eq!(edge.relation_type, "knows");
    assert_eq!(
        edge.directionality,
        projection.graph.edges[0].relation.directionality
    );
    assert_eq!(
        (edge.from.entity_id.as_str(), edge.from.label.as_str()),
        (SEED, "Alice")
    );
    assert_eq!(
        (edge.to.entity_id.as_str(), edge.to.label.as_str()),
        (REACHED, "Bob")
    );
    assert_eq!(
        edge.evidence
            .iter()
            .map(|evidence| (evidence.evidence_id.as_str(), evidence.quote.as_str()))
            .collect::<Vec<_>>(),
        [
            ("nir1-evidence-alice", "Alice"),
            ("nir1-evidence-bob", "Bob")
        ]
    );
}

#[test]
fn the_graph_a3_version_gives_the_tokens_of_the_complete_version() {
    // The worker made its tokens with the Graph's A3 (the Decision read for who
    // approved it); D-final derives them with the complete one. Equal tokens
    // are what lets one comparison serve both (DR-CP3A-6).
    let world = World::new().unwrap();
    world
        .db()
        .with_read_transaction(|conn| {
            let reads = Nir1ProjectReads::load(conn, PROJECT, QUERY)?;
            for revision_id in &world.revisions {
                let graph = evaluate_nir1_entity_relation_disclosure_for_graph(
                    conn,
                    PROJECT,
                    revision_id,
                    QUERY,
                    Some(&reads),
                )?;
                let complete =
                    crate::narrative_extraction::evaluate_nir1_entity_relation_disclosure(
                        conn,
                        PROJECT,
                        revision_id,
                        QUERY,
                    )?;
                let (
                    Nir1EntityRelationDisclosureRead::Eligible(graph),
                    Nir1EntityRelationDisclosureRead::Eligible(complete),
                ) = (graph, complete)
                else {
                    panic!("both versions qualify the Revision");
                };
                assert_eq!(graph.decision_token, complete.decision_token);
                assert_eq!(graph.freshness_token, complete.freshness_token);
                assert_eq!(
                    graph.scope_authority_revision,
                    complete.scope_authority_revision
                );
                assert_eq!(
                    graph.query_scene_source_token,
                    complete.query_scene_source_token
                );
                assert_eq!(
                    graph.query_scene_scope_token,
                    complete.query_scene_scope_token
                );
                assert_eq!(
                    graph.query_scene_incarnation_id,
                    complete.query_scene_incarnation_id
                );
                assert_eq!(graph.reveal_state_token, complete.reveal_state_token);
                assert_eq!(
                    graph.revision.decision.as_ref().unwrap().id(),
                    complete.revision.decision.as_ref().unwrap().id()
                );
            }
            Ok(())
        })
        .unwrap();
}

// ---- R-1, R-2: the seal and the seed ---------------------------------------------

#[test]
fn requalification_seal_mismatch_drops_the_whole_graph() {
    let world = World::new().unwrap();
    let projection = world.projection();
    // Another generation.
    write_seal(world.db(), GENERATION + 1, false).unwrap();
    assert_eq!(
        dropped(Call::new(&world, &projection, &["g1"]).run()),
        GraphRequalificationDrop::SealMismatch
    );
    // Dirty: B has no current seal.
    write_seal(world.db(), GENERATION, true).unwrap();
    assert_eq!(
        dropped(Call::new(&world, &projection, &["g1"]).run()),
        GraphRequalificationDrop::SealUnavailable
    );
    // Neither reached step 2: no Revision was evaluated.
    assert!(evaluated().is_empty());
    // The seal as the Graph was made under holds.
    write_seal(world.db(), GENERATION, false).unwrap();
    assert!(matches!(
        Call::new(&world, &projection, &["g1"]).run(),
        GraphRequalification::Qualified(_)
    ));
}

#[test]
fn requalification_seed_change_drops_the_whole_graph() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let call = || Call::new(&world, &projection, &["g1"]);
    // A pin of the query Scene that sorts before the seed's moves the seed.
    world.execute(&format!(
        "INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
         VALUES ('{QUERY}', '{REACHED}', '2000-01-01T00:00:00Z');"
    ));
    assert_eq!(dropped(call().run()), GraphRequalificationDrop::SeedChanged);
    world.execute(&format!(
        "DELETE FROM scene_codex_pins WHERE scene_id = '{QUERY}' AND entry_id = '{REACHED}';"
    ));
    assert!(matches!(call().run(), GraphRequalification::Qualified(_)));
    // Deleted and inserted again: the rule reads the same Entity, so it holds.
    world.execute(&format!(
        "DELETE FROM scene_codex_pins WHERE scene_id = '{QUERY}' AND entry_id = '{SEED}';
         INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
         VALUES ('{QUERY}', '{SEED}', '2026-10-19T00:00:00Z');"
    ));
    assert!(matches!(call().run(), GraphRequalification::Qualified(_)));
    // No pin at all.
    world.execute(&format!(
        "DELETE FROM scene_codex_pins WHERE scene_id = '{QUERY}';"
    ));
    assert_eq!(dropped(call().run()), GraphRequalificationDrop::SeedChanged);
    // Another Graph's seed.
    world.execute(&format!(
        "INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
         VALUES ('{QUERY}', '{SEED}', '2026-10-19T00:00:00Z');"
    ));
    let mut other_seed = world.projection();
    other_seed.graph.seed_entity_id = REACHED.to_owned();
    assert_eq!(
        dropped(Call::new(&world, &other_seed, &["g1"]).run()),
        GraphRequalificationDrop::SeedChanged
    );
}

#[test]
fn a_graph_made_for_another_project_or_scene_is_dropped_before_anything_is_read() {
    let world = World::new().unwrap();
    let mut projection = world.projection();
    projection.query_scene_id = "another-scene".to_owned();
    assert_eq!(
        dropped(Call::new(&world, &projection, &["g1"]).run()),
        GraphRequalificationDrop::ProjectOrSceneMismatch
    );
    let mut projection = world.projection();
    projection.project_id = "another-project".to_owned();
    assert_eq!(
        dropped(Call::new(&world, &projection, &["g1"]).run()),
        GraphRequalificationDrop::ProjectOrSceneMismatch
    );
    assert!(evaluated().is_empty());
}

// ---- R-3: the nine tokens and the scope revision ------------------------------------

type Tamper = Box<dyn Fn(&mut Nir1GraphMaterialBinding)>;

fn token_tamperings() -> Vec<(&'static str, Tamper)> {
    vec![
        ("revision", Box::new(|b| b.revision_id = "other".into())),
        ("decision id", Box::new(|b| b.decision_id = "other".into())),
        (
            "decision token",
            Box::new(|b| b.decision_token = "sha256:x".into()),
        ),
        (
            "freshness",
            Box::new(|b| b.freshness_token = "sha256:x".into()),
        ),
        (
            "scope authority revision",
            Box::new(|b| b.scope_authority_revision = "other".into()),
        ),
        (
            "query source",
            Box::new(|b| b.query_scene_source_token = "v0@x".into()),
        ),
        (
            "query scope",
            Box::new(|b| b.query_scene_scope_token = "other".into()),
        ),
        (
            "query incarnation",
            Box::new(|b| b.query_scene_incarnation_id = "other".into()),
        ),
        (
            "reveal state",
            Box::new(|b| b.reveal_state_token = "other".into()),
        ),
    ]
}

#[test]
fn any_single_path_token_mismatch_drops_every_attachment() {
    let world = World::new().unwrap();
    for (name, tamper) in token_tamperings() {
        let mut projection = world.projection();
        // Only the second edge (the path of `g2`) is changed; `g1`'s is intact.
        let mut binding = (*projection.graph.edges[1].binding).clone();
        tamper(&mut binding);
        projection.graph.edges[1].binding = Arc::new(binding);
        assert_eq!(
            dropped(Call::new(&world, &projection, &["g1", "g2"]).run()),
            GraphRequalificationDrop::PathNotCurrent,
            "{name}"
        );
    }
    // The scope revision of the frame.
    let mut projection = world.projection();
    projection.scope_revision = Some("other".to_owned());
    assert_eq!(
        dropped(Call::new(&world, &projection, &["g1", "g2"]).run()),
        GraphRequalificationDrop::PathNotCurrent
    );
    projection.scope_revision = None;
    assert_eq!(
        dropped(Call::new(&world, &projection, &["g1", "g2"]).run()),
        GraphRequalificationDrop::PathNotCurrent
    );
    // An edge the Revision does not have.
    let mut projection = world.projection();
    let mut relation = (*projection.graph.edges[1].relation).clone();
    relation.edge_id = "no-such-edge".to_owned();
    projection.graph.edges[1].relation = Arc::new(relation);
    assert_eq!(
        dropped(Call::new(&world, &projection, &["g1", "g2"]).run()),
        GraphRequalificationDrop::PathNotCurrent
    );
    // Intact, the same call qualifies.
    let projection = world.projection();
    assert!(matches!(
        Call::new(&world, &projection, &["g1", "g2"]).run(),
        GraphRequalification::Qualified(_)
    ));
}

#[test]
fn a_change_of_the_database_after_the_graph_was_made_drops_the_attachments() {
    for (name, sql) in [
        (
            "the query Scene's body",
            "UPDATE tree_nodes SET content = '{\"type\":\"doc\",\"content\":[]}',
                    version = version + 1, updated_at = '2026-10-23T00:00:00.000Z'
              WHERE id = 'a3-future';",
        ),
        (
            // Archiving a Scene changes the project's Scope authority, which
            // every Revision's tokens are bound to: the Graph made before it
            // is stale as a whole.
            "a Scene archived",
            "UPDATE tree_nodes SET archived_at = '2026-10-23 00:00:00' WHERE id = 'g3';",
        ),
    ] {
        let world = World::new().unwrap();
        let projection = world.projection();
        world.execute(sql);
        let outcome = Call::new(&world, &projection, &["g1", "g2"])
            .run_with(transaction_budget(), &mut || Ok(()));
        match outcome {
            Ok(GraphRequalification::Dropped(reason)) => {
                assert!(
                    matches!(
                        reason,
                        GraphRequalificationDrop::PathNotCurrent
                            | GraphRequalificationDrop::SeedChanged
                    ),
                    "{name}: {reason:?}"
                );
            }
            Ok(GraphRequalification::Qualified(_)) => panic!("{name}: the Graph still holds"),
            Err(error) => panic!("{name}: {error:#}"),
        }
    }
}

// ---- R-4: the pin -----------------------------------------------------------------------

#[test]
fn attached_scene_pin_move_delete_reinsert_or_archive_drops_the_graph() {
    type Change = (&'static str, &'static str);
    let changes: [Change; 5] = [
        (
            "moved",
            "UPDATE scene_codex_pins SET created_at = '2030-01-01T00:00:00Z' WHERE scene_id = 'g2';",
        ),
        (
            "deleted",
            "DELETE FROM scene_codex_pins WHERE scene_id = 'g2';",
        ),
        (
            "reinserted",
            "DELETE FROM scene_codex_pins WHERE scene_id = 'g2';
             INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
             VALUES ('g2', 'nir1-bob', '2026-10-23T00:00:01Z');",
        ),
        (
            "archived",
            "UPDATE tree_nodes SET archived_at = '2026-10-23 00:00:00' WHERE id = 'g2';",
        ),
        (
            "to another Entity",
            "UPDATE scene_codex_pins SET entry_id = 'nir1-alice' WHERE scene_id = 'g2';",
        ),
    ];
    for (name, sql) in changes {
        let world = World::new().unwrap();
        let projection = world.projection_with_stale_scenes(|| world.execute(sql));
        assert_eq!(
            dropped(Call::new(&world, &projection, &["g1", "g2"]).run()),
            GraphRequalificationDrop::PathNotCurrent,
            "{name}"
        );
        // The same change to a Scene that is not displayed does not touch the
        // path additions (it can only keep that Scene from being Graph-only).
        let world = World::new().unwrap();
        let projection = world.projection_with_stale_scenes(|| world.execute(sql));
        let result = qualified(Call::new(&world, &projection, &["g1"]).run());
        assert_eq!(scene_ids(&result.attachments), ["g1"], "{name}");
    }
}

// ---- R-5, R-6: the Graph-only candidate -----------------------------------------------------

#[test]
fn graph_only_failure_changes_neither_the_state_nor_the_attachments() {
    let baseline = {
        let world = World::new().unwrap();
        let projection = world.projection();
        let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
        assert_eq!(graph_only_scene(&result), Some("g3"));
        result.attachments
    };

    type Change = (&'static str, &'static str);
    let changes: [Change; 4] = [
        (
            "the pin moved",
            "UPDATE scene_codex_pins SET created_at = '2031-01-01T00:00:00Z' WHERE scene_id = 'g3';",
        ),
        (
            "the body was saved after the Graph was built",
            "UPDATE tree_nodes SET content = '{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"Rewritten.\"}]}]}', version = version + 1, updated_at = '2026-10-23T01:00:00.000Z' WHERE id = 'g3';",
        ),
        (
            "the Scene was archived",
            "UPDATE tree_nodes SET archived_at = '2026-10-23 00:00:00' WHERE id = 'g3';",
        ),
        (
            "the pin was deleted",
            "DELETE FROM scene_codex_pins WHERE scene_id = 'g3';",
        ),
    ];
    for (name, sql) in changes {
        let world = World::new().unwrap();
        let projection = world.projection_with_stale_scenes(|| world.execute(sql));
        let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
        // The first candidate failed; the next one (`g4`) is the one adopted,
        // and the path additions are the same as without any failure.
        assert_eq!(result.attachments, baseline, "{name}");
        assert_eq!(graph_only_scene(&result), Some("g4"), "{name}");
    }

    // Every candidate failing: still `Qualified`, the same attachments, and
    // nothing in the value says which candidate failed or why.
    let world = World::new().unwrap();
    let projection = world.projection_with_stale_scenes(|| {
        world.execute("DELETE FROM scene_codex_pins WHERE scene_id IN ('g3', 'g4');")
    });
    let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
    assert_eq!(result.attachments, baseline);
    assert_eq!(graph_only_scene(&result), None);
    assert!(matches!(
        result.graph_only,
        GraphOnlySceneDisclosure::NotAppended(NotAppended)
    ));

    // A candidate's path that no longer holds is the same answer. `g4`'s is the
    // second edge; `g3`'s (the first edge) is intact and adopted.
    let world = World::new().unwrap();
    let mut projection = world.projection();
    let mut binding = (*projection.graph.edges[1].binding).clone();
    binding.freshness_token = "sha256:stale".into();
    projection.graph.edges[1].binding = Arc::new(binding);
    let result = qualified(Call::new(&world, &projection, &["g1"]).run());
    assert_eq!(scene_ids(&result.attachments), ["g1"]);
    assert_eq!(graph_only_scene(&result), Some("g3"));
    let result = qualified(Call::new(&world, &projection, &["g1", "g3"]).run());
    assert_eq!(graph_only_scene(&result), None, "g4's path is stale");
}

#[test]
fn graph_only_slot_closed_reads_only_the_separate_list_candidates() {
    let world = World::new().unwrap();
    let projection = world.projection();
    // Both cases judge three list rows. Only the open slot may judge a
    // fourth scene for the original excerpt; neither reads declarations.
    let declaration_reads = Arc::new(AtomicUsize::new(0));
    let content_reads = Arc::new(AtomicUsize::new(0));
    let pin_reads = Arc::new(AtomicUsize::new(0));
    let scope_reads = Arc::new(AtomicUsize::new(0));
    let (declarations, contents) = (Arc::clone(&declaration_reads), Arc::clone(&content_reads));
    let (pins, scopes) = (Arc::clone(&pin_reads), Arc::clone(&scope_reads));
    world
        .db()
        .with_conn_mut(|conn| {
            conn.authorizer(Some(move |context: AuthContext<'_>| {
                if let AuthAction::Read {
                    table_name,
                    column_name,
                } = context.action
                {
                    if column_name == "body_declaration_json"
                        || column_name == "body_declaration_token"
                    {
                        declarations.fetch_add(1, Ordering::SeqCst);
                    }
                    if table_name == "tree_nodes" && column_name == "content" {
                        contents.fetch_add(1, Ordering::SeqCst);
                    }
                    if table_name == "scene_codex_pins" {
                        pins.fetch_add(1, Ordering::SeqCst);
                    }
                    if table_name == "narrative_scene_scope_bindings" {
                        scopes.fetch_add(1, Ordering::SeqCst);
                    }
                }
                Authorization::Allow
            }))?;
            Ok(())
        })
        .unwrap();
    let counters = [&content_reads, &pin_reads, &scope_reads];
    let mut closed_reads = Vec::new();
    for slot in [
        AppendSlot {
            ir_uses_common_slot: true,
            raw_count: 3,
        },
        AppendSlot {
            ir_uses_common_slot: false,
            raw_count: 8,
        },
    ] {
        counters
            .iter()
            .for_each(|counter| counter.store(0, Ordering::SeqCst));
        let budget = ample();
        let result = qualified(
            Call::new(&world, &projection, &[])
                .with_slot(slot)
                .with_budget(budget.clone())
                .run(),
        );
        assert_eq!(graph_only_scene(&result), None);
        assert_eq!(list_ids(&result), ["g1", "g2", "g3"]);
        closed_reads.push(counters.map(|counter| counter.load(Ordering::SeqCst)));
        assert!(budget.vm_steps_used() > 0);
    }
    // With the slot open the candidates' body, pins and scope rows are read,
    // each more often than a closed slot reads them.
    counters
        .iter()
        .for_each(|counter| counter.store(0, Ordering::SeqCst));
    let result = qualified(Call::new(&world, &projection, &[]).run());
    assert_eq!(graph_only_scene(&result), Some("g1"));
    assert_eq!(list_ids(&result), ["g2", "g3", "g4"]);
    let open_reads = counters.map(|counter| counter.load(Ordering::SeqCst));
    for closed in &closed_reads {
        for (index, name) in [
            "tree_nodes.content",
            "scene_codex_pins",
            "narrative_scene_scope_bindings",
        ]
        .iter()
        .enumerate()
        {
            assert!(
                closed[index] < open_reads[index],
                "{name}: closed {closed:?} against open {open_reads:?}"
            );
        }
    }
    assert_eq!(
        declaration_reads.load(Ordering::SeqCst),
        0,
        "no declaration cell is read, with the slot closed or open"
    );
    world
        .db()
        .with_conn_mut(|conn| {
            conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            Ok(())
        })
        .unwrap();
}

// ---- R-7: the Graph-only budget and the real cancel -----------------------------------------------

#[test]
fn graph_only_sql_budget_n_and_n_plus_one() {
    let world = World::new().unwrap();
    // Isolate the original slot's exact cost from the following list.
    let mut projection = world.projection();
    projection.graph.scenes.truncate(3);
    let displayed = ["g1", "g2"];
    let used = {
        let budget = ample();
        let result = qualified(
            Call::new(&world, &projection, &displayed)
                .with_budget(budget.clone())
                .run(),
        );
        assert_eq!(graph_only_scene(&result), Some("g3"));
        budget.vm_steps_used()
    };
    assert!(used > 0);
    println!("GRAPH_ONLY_VM_STEPS g3 eligible (2 Revisions, 2 candidates): {used}");

    let baseline = qualified(Call::new(&world, &projection, &displayed).run()).attachments;
    // N steps are within the budget; N + 1 is not. (The count is exact: the
    // progress handler runs at every VM instruction.)
    let at = |max: u64| {
        let budget = GraphOnlyBudget::new(max, None);
        qualified(
            Call::new(&world, &projection, &displayed)
                .with_budget(budget)
                .run(),
        )
    };
    let within = at(used);
    assert_eq!(graph_only_scene(&within), Some("g3"));
    let over = at(used - 1);
    // Over the budget: no Graph-only Scene, the Graph's state and the path
    // additions are untouched, and it is a `Qualified`, never a failure.
    assert_eq!(graph_only_scene(&over), None);
    assert_eq!(over.attachments, baseline);
    assert!(matches!(
        over.graph_only,
        GraphOnlySceneDisclosure::NotAppended(NotAppended)
    ));
    // However early it runs out, the answer is the same.
    for max in [0, 1, 7, 100, used / 4, used / 2, used - 1] {
        let result = at(max);
        assert_eq!(graph_only_scene(&result), None, "budget {max}");
        assert_eq!(result.attachments, baseline, "budget {max}");
    }
}

#[test]
fn graph_only_deadline_before_and_after() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let base = Instant::now();
    let deadline = base + Duration::from_millis(100);
    let run = |now: Instant| {
        TEST_NOW.with(|clock| clock.set(Some(now)));
        let result = qualified(
            Call::new(&world, &projection, &["g1", "g2"])
                .with_budget(GraphOnlyBudget::new(u64::MAX / 2, Some(deadline)))
                .run(),
        );
        TEST_NOW.with(|clock| clock.set(None));
        result
    };
    let before = run(base + Duration::from_millis(99));
    assert_eq!(graph_only_scene(&before), Some("g3"));
    let at = run(deadline);
    assert_eq!(graph_only_scene(&at), None);
    let after = run(base + Duration::from_millis(101));
    assert_eq!(graph_only_scene(&after), None);
    // The path additions are the same on both sides of the deadline.
    assert_eq!(at.attachments, before.attachments);
    assert_eq!(after.attachments, before.attachments);
}

#[test]
fn the_budget_is_not_in_force_outside_the_graph_only_judgement() {
    // A budget of zero steps stops only the Graph-only judgement: the path
    // additions and the seal and seed reads run under the transaction.
    let world = World::new().unwrap();
    let projection = world.projection();
    let budget = GraphOnlyBudget::new(0, None);
    let result = qualified(
        Call::new(&world, &projection, &["g1", "g2"])
            .with_budget(budget.clone())
            .run(),
    );
    assert_eq!(scene_ids(&result.attachments), ["g1", "g2"]);
    assert_eq!(graph_only_scene(&result), None);
    // The progress owner is the participant's again: the budget no longer counts.
    let counted = budget.vm_steps_used();
    world
        .db()
        .with_read_transaction(|conn| {
            let _: i64 = conn.query_row("SELECT count(*) FROM tree_nodes", [], |row| row.get(0))?;
            Ok(())
        })
        .unwrap();
    assert_eq!(budget.vm_steps_used(), counted);
}

#[test]
fn a_real_cancel_inside_the_graph_only_judgement_is_an_error() {
    let world = World::new().unwrap();
    let projection = world.projection();
    // How many checkpoints a whole requalification calls.
    let total = {
        let calls = AtomicUsize::new(0);
        let mut check = || {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        };
        Call::new(&world, &projection, &["g1", "g2"])
            .run_with(transaction_budget(), &mut check)
            .unwrap();
        calls.load(Ordering::SeqCst)
    };
    assert!(total > 10);
    // A cancel at any checkpoint is an `Err` (never a result without the
    // Graph-only Scene, and never a `NotAppended` standing in for it).
    for cancel_at in 1..=total {
        let calls = AtomicUsize::new(0);
        let mut check = || {
            if calls.fetch_add(1, Ordering::SeqCst) + 1 >= cancel_at {
                anyhow::bail!("the lease was cancelled");
            }
            Ok(())
        };
        let outcome = Call::new(&world, &projection, &["g1", "g2"])
            .run_with(transaction_budget(), &mut check);
        let error = outcome.expect_err("a cancel is an error");
        assert!(
            error.to_string().contains("the lease was cancelled"),
            "cancel at {cancel_at}: {error:#}"
        );
    }
}

#[test]
fn a_cancel_during_a_budgeted_judgement_wins_over_the_budget() {
    // The budget runs out and the lease is cancelled: the cancel is the answer.
    let world = World::new().unwrap();
    let projection = world.projection();
    let calls = AtomicUsize::new(0);
    let mut check = || {
        // Cancel only from the Graph-only judgement on (after the path
        // additions' checkpoints).
        if calls.fetch_add(1, Ordering::SeqCst) >= 12 {
            anyhow::bail!("the lease was cancelled");
        }
        Ok(())
    };
    let outcome = Call::new(&world, &projection, &["g1", "g2"])
        .with_budget(GraphOnlyBudget::new(0, None))
        .run_with(transaction_budget(), &mut check);
    assert!(outcome.is_err(), "a cancel is not hidden by the budget");
}

#[test]
fn the_participant_stop_and_deadline_are_errors_not_a_budget() {
    let world = World::new().unwrap();
    let projection = world.projection();
    // The participant's stop flag, raised while the Graph-only judgement runs
    // (by a checkpoint late in the call), stops SQLite with a typed error.
    let stop = Arc::new(AtomicBool::new(false));
    let budget = ParticipantSqlOperationBudget::new(
        Arc::clone(&stop),
        Instant::now() + Duration::from_secs(60),
        Duration::from_secs(5),
    );
    let calls = AtomicUsize::new(0);
    let mut check = || {
        if calls.fetch_add(1, Ordering::SeqCst) >= 14 {
            stop.store(true, Ordering::Release);
        }
        Ok(())
    };
    let outcome = Call::new(&world, &projection, &["g1", "g2"]).run_with(budget, &mut check);
    let error = outcome.expect_err("the participant stop is an error");
    assert!(is_validation_terminated_error(&error), "{error:#}");

    // The transaction's own deadline in the past is a timeout of the Graph.
    let expired = ParticipantSqlOperationBudget::new(
        Arc::new(AtomicBool::new(false)),
        Instant::now() - Duration::from_millis(1),
        Duration::from_secs(1),
    );
    let outcome = Call::new(&world, &projection, &["g1", "g2"]).run_with(expired, &mut || Ok(()));
    let error = outcome.expect_err("an elapsed transaction deadline is an error");
    assert!(is_validation_terminated_error(&error), "{error:#}");
}

// ---- R-8, R-9: the text, and the work ----------------------------------------------------------------

#[test]
fn path_text_comes_from_the_parent_read_not_the_worker() {
    let world = World::new().unwrap();
    let mut projection = world.projection();
    // The worker's text is altered (its tokens are not): nothing of it may
    // reach the output.
    for edge in &mut projection.graph.edges {
        let mut relation = (*edge.relation).clone();
        relation.relation_type = "WORKER-RELATION-TYPE".into();
        relation.evidence_ids = vec!["worker-evidence".into()];
        edge.relation = Arc::new(relation);
        let mut from = (*edge.from).clone();
        from.label = "WORKER-LABEL".into();
        from.evidence[0].quote = "WORKER-QUOTE".into();
        edge.from = Arc::new(from);
    }
    for node in &mut projection.graph.nodes {
        let mut entity = (*node.entity).clone();
        entity.label = "WORKER-NODE-LABEL".into();
        node.entity = Arc::new(entity);
    }
    let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
    let text = result
        .attachments
        .iter()
        .flat_map(|attachment| &attachment.edges)
        .flat_map(|edge| {
            [
                edge.relation_type.clone(),
                edge.from.label.clone(),
                edge.to.label.clone(),
            ]
            .into_iter()
            .chain(edge.evidence.iter().map(|evidence| evidence.quote.clone()))
        })
        .collect::<Vec<_>>();
    assert!(!text.is_empty());
    assert!(
        text.iter().all(|text| !text.contains("WORKER")),
        "no worker text in {text:?}"
    );
    assert!(text.contains(&"knows".to_owned()));
    assert!(text.contains(&"Alice".to_owned()));
}

#[test]
fn requalification_reads_each_revision_once_and_bounds_the_work() {
    let world = World::new().unwrap();
    let projection = world.projection();
    // Four displayed paths over two Revisions, and the Graph-only candidate
    // path over the same two: each Revision is evaluated once.
    let displayed = ["g1", "g2", "g3", "g4"];
    let result = qualified(Call::new(&world, &projection, &displayed).run());
    assert_eq!(result.attachments.len(), 4);
    let mut revisions = evaluated();
    assert_eq!(revisions.len(), 2, "{revisions:?}");
    revisions.sort();
    revisions.dedup();
    assert_eq!(revisions.len(), 2);
    // At most 8 Scenes of at most 2 edges.
    assert!(result.attachments.len() <= MAX_GRAPH_SCENES);
    assert!(result
        .attachments
        .iter()
        .all(|attachment| (1..=MAX_PATH_EDGES).contains(&attachment.edges.len())));

    // A Revision only the Graph-only candidate needs is evaluated once, by it.
    EVALUATED.with(|log| log.borrow_mut().clear());
    let result = qualified(Call::new(&world, &projection, &["g1", "g3"]).run());
    assert_eq!(scene_ids(&result.attachments), ["g1", "g3"]);
    assert_eq!(graph_only_scene(&result), Some("g2"));
    assert_eq!(evaluated().len(), 2, "{:?}", evaluated());
}

#[test]
fn the_text_of_the_path_additions_is_bounded_before_it_is_copied() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let edge_bytes = |edge: &GraphPathEdge| {
        edge.edge_id.len()
            + edge.relation_type.len()
            + edge.directionality.len()
            + edge.from.entity_id.len()
            + edge.from.label.len()
            + edge.to.entity_id.len()
            + edge.to.label.len()
            + edge
                .evidence
                .iter()
                .map(|evidence| evidence.evidence_id.len() + evidence.quote.len())
                .sum::<usize>()
    };
    let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
    // Each Revision's edge is charged once, however many Scenes use it: `g1`
    // uses the first Revision's edge, `g2` the second's.
    let once: usize = result
        .attachments
        .iter()
        .map(|attachment| edge_bytes(&attachment.edges[0]))
        .sum();
    let more = qualified(Call::new(&world, &projection, &["g1", "g2", "g3", "g4"]).run());
    assert_eq!(more.attachments.len(), 4);
    TEST_TEXT_LIMIT.with(|limit| limit.set(Some(once)));
    assert!(matches!(
        Call::new(&world, &projection, &["g1", "g2", "g3", "g4"]).run(),
        GraphRequalification::Qualified(_)
    ));
    TEST_TEXT_LIMIT.with(|limit| limit.set(Some(once - 1)));
    assert_eq!(
        dropped(Call::new(&world, &projection, &["g1", "g2"]).run()),
        GraphRequalificationDrop::AttachmentLimit
    );
    let mut extended = Call::new(&world, &projection, &["g1", "g2"]);
    extended.expected_seed = Some((SEED, "pin"));
    TEST_NOW.set(Some(Instant::now()));
    TEST_TEXT_LIMIT.set(Some(once + "Alice".len()));
    assert_eq!(qualified(extended.run()).attachments.len(), 2);
    TEST_TEXT_LIMIT.set(Some(once + "Alice".len() - 1));
    assert_eq!(
        dropped(extended.run()),
        GraphRequalificationDrop::AttachmentLimit
    );
    TEST_TEXT_LIMIT.with(|limit| limit.set(None));
}

#[test]
fn a_malformed_association_is_not_current() {
    let world = World::new().unwrap();
    type Change = (&'static str, Box<dyn Fn(&mut Nir1GraphSceneAssociation)>);
    let changes: Vec<Change> = vec![
        ("no edge", Box::new(|a| a.path_edge_indices.clear())),
        (
            "three edges",
            Box::new(|a| a.path_edge_indices = vec![0, 1, 0]),
        ),
        ("hop differs from the count", Box::new(|a| a.path_hop = 2)),
        (
            "index outside the frame",
            Box::new(|a| a.path_edge_indices = vec![9]),
        ),
        (
            "pin at another Entity",
            Box::new(|a| a.pin_entry_id = "elsewhere".into()),
        ),
    ];
    for (name, change) in changes {
        let mut projection = world.projection();
        change(&mut projection.graph.scenes[0]);
        assert_eq!(
            dropped(Call::new(&world, &projection, &["g1"]).run()),
            GraphRequalificationDrop::PathNotCurrent,
            "{name}"
        );
    }
}

#[test]
fn the_output_types_print_without_their_contents() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
    let printed = format!("{result:?}");
    for secret in ["Alice", "Bob", "knows", "Title of g3", "g4", "first line"] {
        assert!(!printed.contains(secret), "{secret} in {printed}");
    }
}

#[test]
fn the_default_step_budget_is_the_graph_querys() {
    assert_eq!(GRAPH_ONLY_VM_STEPS, super::super::QUERY_SQL_STEPS);
    assert_eq!(GRAPH_ONLY_VM_STEPS, 600_000);
}

/// K1b rule 5: the VM steps of the Graph-only judgement, for the record in
/// DR-CP3A-4. The counts are exact and do not depend on the build or the
/// machine. Run with `--nocapture`.
#[test]
fn measure_graph_only_vm_steps() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let steps = |displayed: &[&str], budget: GraphOnlyBudget| {
        let result = qualified(
            Call::new(&world, &projection, displayed)
                .with_budget(budget.clone())
                .run(),
        );
        (
            graph_only_scene(&result).map(str::to_owned),
            budget.vm_steps_used(),
        )
    };
    // The Revisions already evaluated by the path additions.
    let cached = steps(&["g1", "g2"], ample());
    // Nothing displayed: the judgement evaluates both Revisions itself.
    let uncached = steps(&[], ample());
    println!("MEASURE graph-only, Revisions cached by the path additions: {cached:?}");
    println!("MEASURE graph-only, Revisions evaluated inside the budget: {uncached:?}");
    assert!(cached.0.is_some() && uncached.0.is_some());
    assert!(uncached.1 > cached.1);
    assert!(uncached.1 < GRAPH_ONLY_VM_STEPS / 4);
}

// ---- S2b: the Graph-only row's path, and the click ----------------------------------------

fn row_of(result: &QualifiedGraphForRelatedScenes) -> &GraphOnlyRow {
    result.graph_only_row.as_ref().expect("an eligible row")
}

fn click(
    world: &World,
    binding: &GraphOnlySceneBinding,
    path: &GraphClickPath,
) -> Result<GraphOnlyClick> {
    click_with(world, binding, path, &mut || Ok(()))
}

fn click_with(
    world: &World,
    binding: &GraphOnlySceneBinding,
    path: &GraphClickPath,
    check: &mut dyn FnMut() -> Result<()>,
) -> Result<GraphOnlyClick> {
    let workspace = world.workspace();
    let query = world.query();
    with_graph_requalification_read(&world.snapshot, transaction_budget(), |conn| {
        requalify_graph_only_click(conn, &workspace, &query, binding, path, check)
    })
}

#[test]
fn the_graph_only_row_carries_the_path_text_and_the_pin_of_its_scene() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
    assert_eq!(graph_only_scene(&result), Some("g3"));
    let row = row_of(&result);
    assert_eq!(row.path.scene_id, "g3");
    assert_eq!(row.path.hop, 1);
    // The pin's correspondence is part of the path: Bob, the path's end.
    assert_eq!(row.path.pin_entity_id, REACHED);
    // g3 is reached through the first Revision's edge, as g1 is; the text is
    // the same Relation, read once.
    assert_eq!(row.path.edges, result.attachments[0].edges);
    assert_eq!(row.path.edges[0].relation_type, "knows");
    assert_eq!(evaluated().len(), 2, "each Revision is evaluated once");
}

#[test]
fn the_graph_only_path_text_is_made_even_when_no_displayed_path_read_that_revision() {
    // Nothing is displayed, so the path additions evaluated no Revision; the
    // judgement does, and the row's text is made from what it read.
    let world = World::new().unwrap();
    let mut projection = world.projection();
    for edge in &mut projection.graph.edges {
        let mut relation = (*edge.relation).clone();
        relation.relation_type = "WORKER-RELATION-TYPE".into();
        edge.relation = Arc::new(relation);
    }
    let result = qualified(Call::new(&world, &projection, &[]).run());
    assert!(result.attachments.is_empty());
    assert_eq!(graph_only_scene(&result), Some("g1"));
    let row = row_of(&result);
    assert_eq!(row.path.edges.len(), 1);
    assert_eq!(row.path.edges[0].relation_type, "knows");
    assert_eq!(row.path.edges[0].from.label, "Alice");
    assert_eq!(row.path.edges[0].to.label, "Bob");
    assert!(row
        .path
        .edges
        .iter()
        .flat_map(|edge| &edge.evidence)
        .all(|evidence| !evidence.quote.contains("WORKER")));
    assert_eq!(
        evaluated().len(),
        2,
        "the list also needs the second Revision"
    );
    for item in &result.graph_only_list {
        assert_eq!(item.path.edges, row.path.edges);
    }
}

#[test]
fn a_graph_only_row_exists_exactly_when_the_disclosure_is_eligible() {
    let world = World::new().unwrap();
    let projection = world.projection();
    // Eligible: a row.
    let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
    assert!(result.graph_only_row.is_some());
    // A closed slot: no row, one answer.
    let closed = AppendSlot {
        ir_uses_common_slot: true,
        raw_count: 3,
    };
    let result = qualified(
        Call::new(&world, &projection, &["g1", "g2"])
            .with_slot(closed)
            .run(),
    );
    assert!(result.graph_only_row.is_none());
    assert!(matches!(
        result.graph_only,
        GraphOnlySceneDisclosure::NotAppended(NotAppended)
    ));
    // No candidate that is not displayed has a pin left: no row, one answer.
    let world = World::new().unwrap();
    let projection = world.projection_with_stale_scenes(|| {
        world.execute("DELETE FROM scene_codex_pins WHERE scene_id IN ('g3', 'g4');")
    });
    let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
    assert!(result.graph_only_row.is_none());
}

#[test]
fn a_graph_only_path_text_over_the_limit_is_not_appended_and_changes_nothing_else() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let baseline = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
    let one_scene_text: usize = baseline.attachments[0]
        .edges
        .iter()
        .map(|edge| {
            edge.edge_id.len()
                + edge.relation_type.len()
                + edge.directionality.len()
                + edge.from.entity_id.len()
                + edge.from.label.len()
                + edge.to.entity_id.len()
                + edge.to.label.len()
                + edge
                    .evidence
                    .iter()
                    .map(|evidence| evidence.evidence_id.len() + evidence.quote.len())
                    .sum::<usize>()
        })
        .sum();
    assert!(one_scene_text > 0);
    // g1 and g2 use both Revisions' Relations; g1's path is the first
    // Revision's Relation. A displayed set that charges nothing leaves the
    // judgement to read g1's own text (the first candidate), and a limit one
    // byte short of it refuses that text only.
    TEST_TEXT_LIMIT.with(|limit| limit.set(Some(one_scene_text - 1)));
    let result = qualified(Call::new(&world, &projection, &[]).run());
    assert!(result.attachments.is_empty());
    assert!(matches!(
        result.graph_only,
        GraphOnlySceneDisclosure::NotAppended(NotAppended)
    ));
    assert!(result.graph_only_row.is_none());
    // At the limit exactly, the row is made.
    TEST_TEXT_LIMIT.with(|limit| limit.set(Some(one_scene_text)));
    let result = qualified(Call::new(&world, &projection, &[]).run());
    assert_eq!(graph_only_scene(&result), Some("g1"));
    assert!(result.graph_only_row.is_some());
    TEST_TEXT_LIMIT.with(|limit| limit.set(None));
}

#[test]
fn a_clicked_graph_only_row_is_requalified_without_the_projection() {
    let world = World::new().unwrap();
    let result = {
        let projection = world.projection();
        qualified(Call::new(&world, &projection, &["g1", "g2"]).run())
    };
    // The projection is gone; the retained identifiers and tokens are enough.
    let GraphOnlySceneDisclosure::Eligible(scene) = &result.graph_only else {
        panic!("eligible")
    };
    let row = row_of(&result);
    match click(&world, scene.binding(), &row.click_path).unwrap() {
        GraphOnlyClick::Allowed(range) => assert_eq!(range, scene.range()),
        GraphOnlyClick::Refused(_) => panic!("the click was refused"),
    }
    // Nothing of the path's text is retained.
    let retained = format!("{:?}", row.click_path);
    assert!(!retained.contains("Alice") && !retained.contains("knows"));
}

#[test]
fn a_click_is_refused_after_any_change_the_response_did_not_see() {
    type Change = (&'static str, &'static str);
    let changes: [Change; 5] = [
        (
            "the body was saved again",
            "UPDATE tree_nodes SET content = '{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"Rewritten.\"}]}]}', version = version + 1, updated_at = '2026-10-23T01:00:00.000Z' WHERE id = 'g3';",
        ),
        (
            "the title changed",
            "UPDATE tree_nodes SET title = 'Another title' WHERE id = 'g3';",
        ),
        (
            "the pin moved",
            "UPDATE scene_codex_pins SET created_at = '2031-01-01T00:00:00Z' WHERE scene_id = 'g3';",
        ),
        (
            "the pin was deleted",
            "DELETE FROM scene_codex_pins WHERE scene_id = 'g3';",
        ),
        (
            "the Scene was archived",
            "UPDATE tree_nodes SET archived_at = '2026-10-23 00:00:00' WHERE id = 'g3';",
        ),
    ];
    for (name, sql) in changes {
        let world = World::new().unwrap();
        let result = {
            let projection = world.projection();
            qualified(Call::new(&world, &projection, &["g1", "g2"]).run())
        };
        let GraphOnlySceneDisclosure::Eligible(scene) = &result.graph_only else {
            panic!("{name}: eligible")
        };
        let row = row_of(&result);
        world.execute(sql);
        assert!(
            matches!(
                click(&world, scene.binding(), &row.click_path).unwrap(),
                GraphOnlyClick::Refused(_)
            ),
            "{name}"
        );
    }
}

#[test]
fn a_click_is_refused_when_the_retained_path_no_longer_holds() {
    // Everything else is intact: only the path's tokens differ. Each token the
    // frame was qualified under is compared again, as at the response.
    type Tamper = (&'static str, fn(&mut Nir1GraphMaterialBinding));
    let tampers: [Tamper; 4] = [
        ("freshness", |b| b.freshness_token = "sha256:stale".into()),
        ("decision", |b| b.decision_token = "sha256:stale".into()),
        ("scope authority", |b| {
            b.scope_authority_revision = "stale".into()
        }),
        ("reveal state", |b| {
            b.reveal_state_token = "sha256:stale".into()
        }),
    ];
    for (name, tamper) in tampers {
        let world = World::new().unwrap();
        let result = {
            let projection = world.projection();
            qualified(Call::new(&world, &projection, &["g1", "g2"]).run())
        };
        let GraphOnlySceneDisclosure::Eligible(scene) = &result.graph_only else {
            panic!("{name}: eligible")
        };
        let mut path = row_of(&result).click_path.clone();
        // The untouched path passes.
        assert!(
            matches!(
                click(&world, scene.binding(), &path).unwrap(),
                GraphOnlyClick::Allowed(_)
            ),
            "{name}: control"
        );
        tamper(&mut path.edges[0].1.binding);
        assert!(
            matches!(
                click(&world, scene.binding(), &path).unwrap(),
                GraphOnlyClick::Refused(_)
            ),
            "{name}"
        );
    }
    // A path that lost an edge, or whose scope revision changed, is refused.
    let world = World::new().unwrap();
    let result = {
        let projection = world.projection();
        qualified(Call::new(&world, &projection, &["g1", "g2"]).run())
    };
    let GraphOnlySceneDisclosure::Eligible(scene) = &result.graph_only else {
        panic!("eligible")
    };
    let mut path = row_of(&result).click_path.clone();
    path.edges.clear();
    assert!(matches!(
        click(&world, scene.binding(), &path).unwrap(),
        GraphOnlyClick::Refused(_)
    ));
    let mut path = row_of(&result).click_path.clone();
    path.scope_revision = Some("another-scope-revision".into());
    assert!(matches!(
        click(&world, scene.binding(), &path).unwrap(),
        GraphOnlyClick::Refused(_)
    ));
}

#[test]
fn a_real_cancel_during_a_click_is_an_error_not_a_refusal() {
    let world = World::new().unwrap();
    let result = {
        let projection = world.projection();
        qualified(Call::new(&world, &projection, &["g1", "g2"]).run())
    };
    let GraphOnlySceneDisclosure::Eligible(scene) = &result.graph_only else {
        panic!("eligible")
    };
    let row = row_of(&result);
    let calls = AtomicUsize::new(0);
    let outcome = click_with(&world, scene.binding(), &row.click_path, &mut || {
        if calls.fetch_add(1, Ordering::SeqCst) >= 1 {
            Err(crate::narrative_extraction::validation_terminated(
                ValidationTerminationReason::Cancelled,
                "TEST_CANCELLED",
            ))
        } else {
            Ok(())
        }
    });
    assert!(outcome.is_err(), "a cancel is not a refused click");
}

#[test]
fn a_declaration_a_secret_record_or_the_writers_quarantine_changes_neither_the_row_nor_the_click() {
    use crate::narrative_extraction::scene_body_declaration::{
        clear_scene_body_declaration_workspace_quarantine_for_test,
        quarantine_scene_body_declaration_workspace_for_test,
    };
    // K2/5: the response is made without a declaration, a veto record or a
    // quarantine, and none of them added after it refuses the click.
    let world = World::new().unwrap();
    let result = {
        let projection = world.projection();
        qualified(Call::new(&world, &projection, &["g1", "g2"]).run())
    };
    let GraphOnlySceneDisclosure::Eligible(scene) = &result.graph_only else {
        panic!("eligible without any declaration")
    };
    assert!(result.graph_only_row.is_some());
    let row = row_of(&result);
    world.execute(&format!(
        "UPDATE tree_nodes SET pov_character_id = 'nir1-bob' WHERE id = 'g3';
         INSERT INTO foreshadows (id, project_id, title, payoff_scene_id, secret, abandoned,
                                  payoff_confirmed, created_at, updated_at)
         VALUES ('f-secret', '{PROJECT}', 'F', 'g3', 1, 0, 1, 0, 0);
         INSERT INTO events (id, project_id, secret, reveal_scene_id)
         VALUES ('e-secret', '{PROJECT}', 1, 'g3');
         UPDATE narrative_scene_scope_bindings
            SET body_declaration_json = '{{}}', body_declaration_token = 'not-a-token'
          WHERE scene_id = 'g3';"
    ));
    quarantine_scene_body_declaration_workspace_for_test(&world.snapshot);
    let clicked = click(&world, scene.binding(), &row.click_path).unwrap();
    clear_scene_body_declaration_workspace_quarantine_for_test(&world.snapshot);
    match clicked {
        GraphOnlyClick::Allowed(range) => assert_eq!(range, scene.range()),
        GraphOnlyClick::Refused(_) => panic!("the click was refused"),
    }
}

/// R-3 of the TASK (does the requalification fit the merge window?): the time of
/// one whole requalification, for the record in DR-CP3A-29. Run with
/// `--nocapture`, in debug and with `--release`. The world is small (two
/// Revisions, four Scenes, a body of one sentence): the conditions are part of
/// the record.
#[test]
fn measure_requalification_time() {
    let world = World::new().unwrap();
    let projection = world.projection();
    let mut times = Vec::new();
    for _ in 0..21 {
        let started = Instant::now();
        let result = qualified(Call::new(&world, &projection, &["g1", "g2"]).run());
        times.push(started.elapsed());
        assert_eq!(graph_only_scene(&result), Some("g3"));
    }
    times.sort();
    println!(
        "MEASURE requalification (2 paths + 1 Graph-only row, query context read included): \
         median {:?}, max {:?}",
        times[10], times[20]
    );
    assert!(times[20] < Duration::from_secs(2));
}

#[test]
fn every_reason_there_is_no_graph_only_row_leaves_the_same_value_for_the_response() {
    // N-8 (Mandatory defense 9, DR-CP3A-50). Native's response
    // keeps the original row and path attachments independent of the new
    // list. For those fields, equal values give equal bytes. No
    // candidate, candidates refused at steps 3 and 4, a Graph-only budget that
    // runs out and a closed slot all leave the same values.
    let displayed = ["g1", "g2"];
    let absent = |name: &str, result: Box<QualifiedGraphForRelatedScenes>| {
        assert!(
            matches!(
                result.graph_only,
                GraphOnlySceneDisclosure::NotAppended(NotAppended)
            ),
            "{name}"
        );
        assert!(result.graph_only_row.is_none(), "{name}");
        result.attachments
    };

    // No candidate: the projection reaches the displayed Scenes only.
    let world = World::new().unwrap();
    let mut reduced = world.projection();
    reduced
        .graph
        .scenes
        .retain(|scene| displayed.contains(&scene.scene_id.as_str()));
    let no_candidate = absent(
        "no candidate",
        qualified(Call::new(&world, &reduced, &displayed).run()),
    );
    assert!(
        !no_candidate.is_empty(),
        "the comparison needs path additions to compare"
    );

    // The same world with its candidates: one is eligible, and the
    // path additions are the same as without any candidate.
    let projection = world.projection();
    let eligible = qualified(Call::new(&world, &projection, &displayed).run());
    assert_eq!(graph_only_scene(&eligible), Some("g3"));
    assert_eq!(eligible.attachments, no_candidate);

    // The Graph-only budget runs out at once, or after one step.
    for max in [0, 1] {
        let result = qualified(
            Call::new(&world, &projection, &displayed)
                .with_budget(GraphOnlyBudget::new(max, None))
                .run(),
        );
        assert_eq!(absent("budget", result), no_candidate, "budget {max}");
    }

    // The slot is closed: the IR took it, or Raw is full.
    for slot in [
        AppendSlot {
            ir_uses_common_slot: true,
            raw_count: 3,
        },
        AppendSlot {
            ir_uses_common_slot: false,
            raw_count: 8,
        },
    ] {
        let result = qualified(
            Call::new(&world, &projection, &displayed)
                .with_slot(slot)
                .run(),
        );
        assert_eq!(absent("closed slot", result), no_candidate);
    }

    // Steps 3 and 4: every candidate refused (the pins are gone; the body
    // was saved after the Graph was built).
    let refusals = [
        "DELETE FROM scene_codex_pins WHERE scene_id IN ('g3', 'g4');",
        "UPDATE tree_nodes SET content = '{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"Rewritten.\"}]}]}', version = version + 1, updated_at = '2026-10-23T01:00:00.000Z' WHERE id IN ('g3', 'g4');",
    ];
    for sql in refusals {
        let world = World::new().unwrap();
        let projection = world.projection_with_stale_scenes(|| world.execute(sql));
        let result = qualified(Call::new(&world, &projection, &displayed).run());
        assert_eq!(absent(sql, result), no_candidate, "{sql}");
    }
}
