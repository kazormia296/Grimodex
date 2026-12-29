//! SRA/1 R1-R3: the Scene -> Proposals read, against exact cold storage and the
//! Native writers. Fixtures are the real cold databases the retrieval admission
//! tests use (reviewed child, two window, multi window); a private copy is made
//! for every test, and the read itself writes nothing.
use std::io::Read;
use std::path::PathBuf;

use flate2::read::GzDecoder;
use grimodex_db::domain_writes::{tree_node_patch, TreeNodePatchPayload};
use grimodex_db::narrative_extraction::change_feed::NarrativeChangeOrigin;
use grimodex_db::narrative_extraction::{
    effective_scene_proposals_limit, narrative_extraction_append_decision,
    narrative_extraction_append_human_decision, narrative_extraction_apply_commit,
    narrative_extraction_create_human_derived_revision_with_c2b_projection_materialization_auto,
    narrative_extraction_list_scene_proposals, narrative_extraction_prepare_commit,
    read_narrative_scene_scope, read_revision_retrieval_eligibility, update_narrative_scene_scope,
    AppendDecisionPayload, ApplyCommitPayload, CommitApplicationRef, CommitOperation,
    CreateHumanDerivedRevisionRequest, ListSceneProposalsPayload, NarrativeAdapterIdentity,
    NarrativeSceneScopeUpdatePayload, PrepareCommitPayload, RevisionEligibilityRead,
    SceneProposalChronicleState, SceneProposalDuplicateSuspicion, SceneProposalItem,
    SceneProposalPage, SceneProposalReviewState, SceneProposalSourceState,
    SCENE_PROPOSALS_EVIDENCE_MAX, SCENE_PROPOSALS_PAGE_DEFAULT, SCENE_PROPOSALS_PAGE_MAX,
};
use grimodex_db::narrative_extraction::{
    narrative_extraction_get_run_review_bundle, RunRefPayload,
};
use grimodex_db::{
    load_narrative_runtime_policy_from_db, set_narrative_runtime_policy, Database,
    SetNarrativeRuntimePolicyInput,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

struct Fixture {
    path: PathBuf,
    manifest: Value,
}

impl Fixture {
    fn reviewed_child() -> Self {
        let manifest: Value =
            serde_json::from_str(include_str!("support/nir1-reviewed-child-cold.json"))
                .expect("reviewed child manifest");
        Self::open(
            manifest,
            include_bytes!("support/nir1-reviewed-child-cold.db.gz"),
        )
    }

    /// run 4a2327c6: an unreviewed secret interpretation whose evidence is
    /// `en-distractor-gift`, and an approved child whose evidence is
    /// `en-distractor-rumor-fact`; both READ both scenes.
    fn two_window() -> Self {
        let mut manifest: Value =
            serde_json::from_str(include_str!("support/nir1-two-window-cold.json"))
                .expect("two window manifest");
        manifest["runId"] = json!("4a2327c6-8d14-4234-aae9-72ce858186a0");
        Self::open(
            manifest,
            include_bytes!("support/nir1-two-window-cold.db.gz"),
        )
    }

    /// "Signal fire on the quay" cites mw-scene-1 and mw-scene-3 and reads
    /// mw-scene-2; "Writ delivered to the quay" cites mw-scene-2 only.
    fn multi_window() -> Self {
        let manifest: Value =
            serde_json::from_str(include_str!("support/nir1-multi-window-cold.json"))
                .expect("multi window manifest");
        Self::open(
            manifest,
            include_bytes!("support/nir1-multi-window-cold.db.gz"),
        )
    }

    fn open(manifest: Value, compressed: &[u8]) -> Self {
        assert_eq!(
            hex::encode(Sha256::digest(compressed)),
            manifest["compressedDatabaseSha256"]
        );
        let mut bytes = Vec::new();
        GzDecoder::new(compressed)
            .read_to_end(&mut bytes)
            .expect("exact cold fixture bytes");
        assert_eq!(
            hex::encode(Sha256::digest(&bytes)),
            manifest["uncompressedDatabaseSha256"]
        );
        let path =
            std::env::temp_dir().join(format!("grimodex-scene-proposals-{}.db", Uuid::new_v4()));
        std::fs::write(&path, bytes).expect("private cold fixture copy");
        Self { path, manifest }
    }

    fn db(&self) -> Database {
        let db = Database::new(&self.path).expect("Native private fixture");
        // The older cold copies predate the Scene Scope tables; the product
        // always migrates on open.
        db.migrate().expect("migrate the private copy");
        db
    }
    fn project(&self) -> &str {
        self.manifest["projectId"].as_str().expect("project")
    }
    fn s1(&self) -> &str {
        self.manifest["s1"].as_str().expect("s1")
    }
    fn s2(&self) -> &str {
        self.manifest["s2"].as_str().expect("s2")
    }
    fn run_id(&self) -> &str {
        self.manifest["runId"].as_str().expect("run")
    }
    fn child_revisions(&self) -> Vec<String> {
        self.manifest["revisionIds"]
            .as_array()
            .expect("revision ids")
            .iter()
            .map(|id| id.as_str().expect("id").to_owned())
            .collect()
    }
    fn root_revisions(&self) -> Vec<String> {
        self.manifest["rootRevisionIds"]
            .as_array()
            .expect("root ids")
            .iter()
            .map(|id| id.as_str().expect("id").to_owned())
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        for suffix in ["-wal", "-shm"] {
            let mut path = self.path.as_os_str().to_os_string();
            path.push(suffix);
            let _ = std::fs::remove_file(PathBuf::from(path));
        }
    }
}

fn list(
    db: &Database,
    project: &str,
    scene: &str,
    cursor: Option<&str>,
    limit: Option<u32>,
) -> SceneProposalPage {
    narrative_extraction_list_scene_proposals(
        db,
        ListSceneProposalsPayload {
            project_id: project.to_owned(),
            scene_id: scene.to_owned(),
            cursor: cursor.map(str::to_owned),
            limit,
        },
    )
    .expect("Scene Proposals read")
}

fn titles(page: &SceneProposalPage) -> Vec<String> {
    let mut titles: Vec<String> = page
        .items
        .iter()
        .map(|item| item.title.clone().expect("proposal title"))
        .collect();
    titles.sort();
    titles
}

fn item_titled<'a>(page: &'a SceneProposalPage, title: &str) -> &'a SceneProposalItem {
    page.items
        .iter()
        .find(|item| item.title.as_deref() == Some(title))
        .unwrap_or_else(|| panic!("no item titled {title}: {:?}", titles(page)))
}

/// (proposal id, current revision id) of the proposal whose current revision has `title`.
fn proposal_titled(db: &Database, title: &str) -> (String, String) {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT p.id, p.current_revision_id FROM narrative_proposals p
               JOIN narrative_proposal_revisions r ON r.id = p.current_revision_id
              WHERE json_extract(r.payload_json, '$.title') = ?1",
            [title],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })
    .expect("proposal by title")
}

fn row_counts(db: &Database) -> Vec<i64> {
    db.with_conn(|conn| {
        [
            "narrative_proposals",
            "narrative_proposal_revisions",
            "narrative_proposal_decisions",
            "narrative_proposal_applications",
            "events",
            "narrative_dependency_edges",
            "narrative_consumer_freshness",
        ]
        .iter()
        .map(|table| {
            Ok(
                conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })?,
            )
        })
        .collect()
    })
    .expect("row counts")
}

fn enable_manual_apply(db: &Database) {
    let before = load_narrative_runtime_policy_from_db(db).expect("runtime policy");
    set_narrative_runtime_policy(
        db,
        SetNarrativeRuntimePolicyInput {
            expected_version: before.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: before.maintenance_enabled,
            generic_import_enabled: before.generic_import_enabled,
            background_ai_enabled: before.background_ai_enabled,
        },
    )
    .expect("enable manual-apply");
}

#[path = "support/chronicle_apply_revisions.rs"]
mod chronicle_apply_revisions;

fn prepare_and_apply_all(db: &Database, fixture: &Fixture, request_id: &str) {
    chronicle_apply_revisions::prepare_and_apply_revisions(
        db,
        fixture.project(),
        fixture.run_id(),
        &fixture.child_revisions(),
        request_id,
    );
}

fn create_native_child(
    db: &Database,
    fixture: &Fixture,
    parent: &str,
    edit: impl FnOnce(&mut Value),
) -> String {
    let (proposal_id, envelope_digest, payload): (String, String, String) = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT proposal_id, reconciliation_envelope_digest, payload_json
                   FROM narrative_proposal_revisions WHERE id = ?1",
                [parent],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?)
        })
        .expect("parent request inputs");
    let mut payload: Value = serde_json::from_str(&payload).expect("parent payload");
    edit(&mut payload);
    let saved =
        narrative_extraction_create_human_derived_revision_with_c2b_projection_materialization_auto(
            db,
            fixture.project(),
            CreateHumanDerivedRevisionRequest {
                proposal_id,
                expected_current_revision_id: parent.to_owned(),
                parent_revision_id: parent.to_owned(),
                expected_parent_envelope_digest: envelope_digest,
                proposal_payload: payload,
                adapter: NarrativeAdapterIdentity {
                    id: "chronicle.scene-event".to_owned(),
                    version: "1".to_owned(),
                },
                surface_id: "chronicle-review".to_owned(),
            },
        )
        .expect("production Native child creation");
    saved["revisionId"].as_str().expect("child id").to_owned()
}

fn patch_scene_content(db: &Database, fixture: &Fixture, scene: &str) {
    let id = Uuid::new_v4().to_string();
    tree_node_patch(
        db,
        TreeNodePatchPayload {
            project_id: fixture.project().to_owned(),
            request_id: format!("scene-proposals-{id}"),
            session_id: "scene-proposals-session".to_owned(),
            event_uid: id,
            node_id: scene.to_owned(),
            patch: json!({"content":"The Native source has changed."})
                .as_object()
                .expect("patch")
                .clone(),
            base_version: None,
            bump_version: true,
            updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            change_event: None,
            timelapse_doc_step_coverage: None,
            origin: NarrativeChangeOrigin::Human,
            original_transaction_id: None,
            undo_journal_id: None,
            source_domain: None,
            op_type: None,
            canonical_payload: None,
        },
    )
    .expect("production Native Scene patch");
}

// ---------------------------------------------------------------------------

#[test]
fn chronicle_lists_scene_kind_filter_excludes_d4_proposals() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let source_page = list(&db, fixture.project(), fixture.s1(), None, None);
    let source = &source_page.items[0];
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_proposal_sets (id,run_id,project_id,set_kind,created_at,updated_at)
             SELECT 'd4-list-set','d4-list-run',project_id,'d4.review@1','3','3'
               FROM narrative_proposal_sets
              WHERE id=(SELECT proposal_set_id FROM narrative_proposals WHERE id=?1)",
            [&source.proposal_id],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposals
                (id,proposal_set_id,proposal_key,kind,payload_json,current_revision_id,created_at,updated_at)
             SELECT 'd4-list-proposal','d4-list-set','d4-list-proposal','plot.thread.review',
                    payload_json,'d4-list-revision','3','3'
               FROM narrative_proposals WHERE id=?1",
            [&source.proposal_id],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
             SELECT 'd4-list-revision','d4-list-proposal',1,payload_json,reconciliation_envelope_json,'3','test'
               FROM narrative_proposal_revisions WHERE id=?1",
            [&source.revision_id],
        )?;
        conn.execute(
            "INSERT INTO narrative_dependency_edges
                (id,project_id,consumer_kind,consumer_key,source_object_identity,created_at)
             VALUES ('d4-list-edge',?1,'proposal-revision','d4-list-revision','project:scene:'||?2,'3')",
            [fixture.project(), fixture.s1()],
        )?;
        Ok::<_, anyhow::Error>(())
    })
    .expect("seed D4-kind Proposal and matching Scene evidence");

    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(titles(&page), titles(&source_page));
    assert!(page.items.iter().all(|item| item.proposal_id != "d4-list-proposal"));
}

#[test]
fn a_scene_returns_the_current_revisions_of_the_proposals_that_cite_it() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(page.next_cursor, None);
    assert_eq!(page.limit as usize, SCENE_PROPOSALS_PAGE_DEFAULT);

    let mut revisions: Vec<String> = page.items.iter().map(|i| i.revision_id.clone()).collect();
    revisions.sort();
    let mut expected = fixture.child_revisions();
    expected.sort();
    assert_eq!(
        revisions, expected,
        "the two current children, nothing else"
    );
    assert_eq!(titles(&page), vec!["鐘が鳴った", "門が開いた"]);

    // Older revisions of the same proposals also declared Edges on the Scene;
    // the read must not return them.
    for root in fixture.root_revisions() {
        let edges: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM narrative_dependency_edges
                      WHERE consumer_kind='proposal-revision' AND consumer_key=?1
                        AND source_object_identity=?2",
                    rusqlite::params![root, format!("project:scene:{}", fixture.s1())],
                    |row| row.get(0),
                )?)
            })
            .expect("root edge count");
        assert_eq!(edges, 1, "the historical root did read the Scene");
        assert!(
            page.items.iter().all(|item| item.revision_id != root),
            "a historical revision is never returned"
        );
    }

    for item in &page.items {
        assert!(!item.evidence.is_empty(), "the Scene's own evidence quotes");
        assert!(item.evidence.iter().all(|e| !e.quote.is_empty()));
        assert!(item.other_scene_ids.is_empty());
        assert_eq!(item.review_state, SceneProposalReviewState::Approved);
        assert_eq!(item.source_state, SceneProposalSourceState::Fresh);
        assert_eq!(
            item.chronicle_state,
            SceneProposalChronicleState::NotApplied
        );
        assert!(
            item.related_use.likely && item.related_use.reasons.is_empty(),
            "an approved non-secret current child: {:?}",
            item.related_use
        );
    }

    // The other scene of the fixture is not cited by any proposal.
    assert!(list(&db, fixture.project(), fixture.s2(), None, None)
        .items
        .is_empty());
}

fn insert_event(db: &Database, project: &str, id: &str, title: &str) {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO events (id, project_id, title) VALUES (?1, ?2, ?3)",
            [id, project, title],
        )?;
        Ok(())
    })
    .expect("seed event");
}

#[test]
fn the_read_writes_nothing() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "bell", "鐘が鳴った");
    let before = row_counts(&db);
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(
        json!(item_titled(&page, "鐘が鳴った"))["existingEvents"],
        json!([{"eventId": "bell", "reasons": ["same-title"]}])
    );
    for scene in [fixture.s1(), fixture.s2()] {
        list(&db, fixture.project(), scene, None, Some(1));
    }
    assert_eq!(row_counts(&db), before);
}

#[test]
fn title_hints_normalize_titles_and_limit_matches_in_project_by_event_id() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    db.with_conn(|conn| {
        conn.execute("INSERT INTO projects (id) VALUES ('other')", [])?;
        Ok(())
    })
    .expect("another project");
    let title = "  HARBOUR bell at Dusk\t";
    insert_event(&db, "other", "0", title);
    for id in ["d", "b", "a", "c"] {
        insert_event(&db, fixture.project(), id, title);
    }
    let page = list(&db, fixture.project(), "mw-long-scene", None, None);
    assert_eq!(
        json!(item_titled(&page, "Harbour bell at dusk"))["existingEvents"],
        json!([
            {"eventId": "a", "reasons": ["same-title"]},
            {"eventId": "b", "reasons": ["same-title"]},
            {"eventId": "c", "reasons": ["same-title"]}
        ])
    );
    assert_eq!(
        json!(item_titled(&page, "Ledger seals at the gate"))["existingEvents"],
        json!([])
    );
}

fn set_commit_proposal_set(db: &Database, request: &str, set: Option<&str>) {
    db.with_conn(|conn| {
        let updated = conn.execute(
            "UPDATE narrative_apply_commits SET proposal_set_id=?1 WHERE request_id=?2",
            rusqlite::params![set, request],
        )?;
        assert_eq!(updated, 1);
        Ok(())
    })
    .expect("change the applied commit's proposal set");
}

fn import_with_matching_proposal(db: &Database, fixture: &Fixture) -> (String, String, String) {
    enable_manual_apply(db);
    let (source, revision) = proposal_titled(db, "門が開いた");
    let (_, other) = proposal_titled(db, "鐘が鳴った");
    chronicle_apply_revisions::prepare_and_apply_revisions(
        db,
        fixture.project(),
        fixture.run_id(),
        &[revision],
        "title-hints",
    );
    let target = create_native_child(db, fixture, &other, |payload| {
        payload["title"] = json!("門が開いた");
    });
    let id: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT applied_entity_id FROM narrative_proposal_applications WHERE proposal_id=?1",
                [&source],
                |row| row.get(0),
            )?)
        })
        .expect("imported event");
    (source, target, id)
}

fn retitled_event_hints_with_commit_set(set: Option<&str>) -> (String, Value) {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let (_, target, id) = import_with_matching_proposal(&db, &fixture);
    set_commit_proposal_set(&db, "title-hints", set);
    db.with_conn(|conn| {
        conn.execute("UPDATE events SET title='edited' WHERE id=?1", [&id])?;
        Ok(())
    })
    .expect("retitle event");
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    let item = page.items.iter().find(|i| i.revision_id == target).unwrap();
    (id, json!(item)["existingEvents"].clone())
}

#[test]
fn a_commit_without_a_set_keeps_the_imported_title_hint() {
    let (id, hints) = retitled_event_hints_with_commit_set(None);
    assert_eq!(
        hints,
        json!([{"eventId": id, "reasons": ["same-imported-title"]}])
    );
}

#[test]
fn a_commit_with_a_mismatched_set_does_not_supply_an_imported_title() {
    let (_, hints) = retitled_event_hints_with_commit_set(Some("another-set"));
    assert_eq!(hints, json!([]));
}

#[test]
fn imported_title_hints_follow_live_events_and_uncompensated_imports() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let (source, target, id) = import_with_matching_proposal(&db, &fixture);
    let hints = || {
        let page = list(&db, fixture.project(), fixture.s1(), None, None);
        let item = page.items.iter().find(|i| i.revision_id == target).unwrap();
        json!(item)["existingEvents"].clone()
    };
    assert_eq!(
        hints(),
        json!([{"eventId": id, "reasons": ["same-title", "same-imported-title"]}])
    );
    db.with_conn(|conn| {
        conn.execute("UPDATE events SET title='edited' WHERE id=?1", [&id])?;
        Ok(())
    })
    .expect("retitle event");
    let imported_only = json!([{"eventId": id, "reasons": ["same-imported-title"]}]);
    assert_eq!(hints(), imported_only);
    db.with_conn(|conn| {
        conn.execute("DELETE FROM events WHERE id=?1", [&id])?;
        Ok(())
    })
    .expect("delete event");
    assert_eq!(hints(), json!([]));
    insert_event(&db, fixture.project(), &id, "restored");
    assert_eq!(hints(), imported_only);
    insert_event(&db, fixture.project(), "zzz", "門が開いた");
    assert_eq!(
        hints(),
        json!([{"eventId": "zzz", "reasons": ["same-title"]}, imported_only[0]])
    );
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    let applied = page.items.iter().find(|i| i.proposal_id == source).unwrap();
    assert_eq!(
        applied.chronicle_state,
        SceneProposalChronicleState::Applied
    );
    assert_eq!(json!(applied)["existingEvents"], json!([]));
    assert_eq!(bundle_hints(&db, &fixture, applied), json!([]));
    let edited = page.items.iter().find(|i| i.revision_id == target).unwrap();
    assert_eq!(bundle_hints(&db, &fixture, edited), hints());
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_proposal_applications
                (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,
                 created_at,application_kind,compensates_application_id)
             SELECT 'undo',commit_id,proposal_id,revision_id,'event',applied_entity_id,
                    created_at,'compensation',id FROM narrative_proposal_applications
              WHERE proposal_id=?1",
            [&source],
        )?;
        Ok(())
    })
    .expect("compensate import");
    assert_eq!(
        bundle_hints(&db, &fixture, applied),
        json!([{"eventId": "zzz", "reasons": ["same-title"]}])
    );
    assert_eq!(
        hints(),
        json!([{"eventId": "zzz", "reasons": ["same-title"]}])
    );
}

const SIGNAL: &str = "Signal fire on the quay";
const SAME_RUN: &str = "Writ delivered to the quay";
const OTHER_RUN: &str = "Harbour bell at dusk";

fn signal_quote(db: &Database) -> Value {
    let (_, revision) = proposal_titled(db, SIGNAL);
    let digest: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT json_extract(ev.value, '$.quoteDigest')
                   FROM narrative_proposal_revisions r,
                        json_each(r.reconciliation_envelope_json, '$.effectiveMaterialBasis.evidenceSet') ev
                  WHERE r.id=?1 AND json_extract(ev.value, '$.sourceKey')='project:scene:mw-scene-3'",
                [revision],
                |row| row.get(0),
            )?)
        })
        .expect("sealed quote from the other scene");
    json!({"sourceKey": "project:scene:mw-scene-3", "quoteDigest": digest})
}

fn envelope(entries: Value) -> String {
    json!({"effectiveMaterialBasis": {"evidenceSet": entries}}).to_string()
}

fn seed_proposal(db: &Database, id: &str, peer: &str, evidence: Option<&str>) {
    let (source, _) = proposal_titled(db, peer);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_proposals
                (id,proposal_set_id,proposal_key,kind,payload_json,current_revision_id,created_at,updated_at)
             SELECT ?1,proposal_set_id,?1,kind,'{}',?1||'-current','1','1'
               FROM narrative_proposals WHERE id=?2",
            [id, &source],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
             VALUES (?1||'-current',?1,2,json_object('title',?1),?2,'2','test')",
            rusqlite::params![id, evidence],
        )?;
        Ok(())
    })
    .expect("seed proposal in the peer's set");
}

// Import a non-current revision so a lookup via the proposal's current revision cannot match.
fn seed_import(
    db: &Database,
    id: &str,
    source: &str,
    event: &str,
    title: &str,
    envelope: Option<&str>,
) {
    seed_proposal(db, id, source, None);
    let payload = json!({"title": title}).to_string();
    seed_import_revision(db, id, event, &payload, envelope);
}

fn seed_import_revision(
    db: &Database,
    id: &str,
    event: &str,
    payload: &str,
    envelope: Option<&str>,
) {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
             VALUES (?1,?1,1,?2,?3,'1','test')",
            rusqlite::params![id, payload, envelope],
        )?;
        conn.execute(
            "INSERT INTO narrative_apply_commits
                (id,project_id,run_id,proposal_set_id,request_id,plan_digest,status,created_at)
             SELECT ?1,s.project_id,s.run_id,s.id,?1,'digest','applied','1'
               FROM narrative_proposals p JOIN narrative_proposal_sets s ON s.id=p.proposal_set_id
              WHERE p.id=?1",
            [id],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_applications
                (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,created_at)
             VALUES (?1,?1,?1,?1,'event',?2,'1')",
            [id, event],
        )?;
        conn.execute(
            "INSERT INTO narrative_application_contributions
                (id,project_id,application_id,commit_id,proposal_id,revision_id,
                 target_object_identity,field_path,target_state,created_at)
             SELECT ?1,project_id,?1,?1,?1,?1,?2,'title','unchanged','1'
               FROM narrative_apply_commits WHERE id=?1",
            [id, event],
        )?;
        Ok(())
    })
    .expect("seed a contributed import");
}

fn signal_hints(db: &Database, fixture: &Fixture, scene: &str) -> Value {
    let page = list(db, fixture.project(), scene, None, None);
    json!(item_titled(&page, SIGNAL))["existingEvents"].clone()
}

fn same_answer(item: &SceneProposalItem, project: &str, event: &str) -> AppendDecisionPayload {
    AppendDecisionPayload {
        project_id: project.into(),
        run_id: item.run_id.clone(),
        proposal_id: item.proposal_id.clone(),
        revision_id: item.revision_id.clone(),
        decision: "rejected".into(),
        decision_json: Some(
            json!({"probableDuplicateChoice":"skip-as-same", "existingEventId":event}),
        ),
        created_by: None,
    }
}

fn different_answer(item: &SceneProposalItem, project: &str, ids: Value) -> AppendDecisionPayload {
    AppendDecisionPayload {
        project_id: project.into(),
        run_id: item.run_id.clone(),
        proposal_id: item.proposal_id.clone(),
        revision_id: item.revision_id.clone(),
        decision: "approved".into(),
        decision_json: Some(
            json!({"probableDuplicateChoice":"create-as-new", "differentEventIds":ids}),
        ),
        created_by: None,
    }
}

#[test]
fn different_answer_after_import_is_forgotten_on_delete_even_after_reapproval() {
    use grimodex_db::agent_writes::{
        agent_event_delete_with_authority_impl, agent_undo_journal_impl,
    };
    use grimodex_db::narrative_extraction::{
        narrative_extraction_reapprove_applied_proposals, ChronicleBulkApproveTarget,
        ReapproveAppliedProposalsPayload,
    };
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    enable_manual_apply(&db);
    let project = fixture.project();
    let title = "門が開いた";
    insert_event(&db, project, "E", title);
    let page = list(&db, project, fixture.s1(), None, None);
    let source = item_titled(&page, title);
    narrative_extraction_append_human_decision(
        &db,
        different_answer(source, project, json!(["E"])),
    )
    .unwrap();
    prepare_and_apply_all(&db, &fixture, "different-import");

    // A later run cites the same scene with the same sealed quote.
    let (event, version): (String, i64) = db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_proposal_sets (id,run_id,project_id,set_kind,created_at,updated_at)
             SELECT 'next-set','next-run',project_id,set_kind,'3','3' FROM narrative_proposal_sets
              WHERE id=(SELECT proposal_set_id FROM narrative_proposals WHERE id=?1)", [&source.proposal_id])?;
        conn.execute(
            "INSERT INTO narrative_proposals
                (id,proposal_set_id,proposal_key,kind,payload_json,current_revision_id,created_at,updated_at)
             SELECT 'next','next-set','next',kind,'{}','next-current','3','3'
               FROM narrative_proposals WHERE id=?1", [&source.proposal_id])?;
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
             SELECT 'next-current','next',1,payload_json,reconciliation_envelope_json,'3','test'
               FROM narrative_proposal_revisions WHERE id=?1", [&source.revision_id])?;
        conn.execute(
            "INSERT INTO narrative_dependency_edges
                (id,project_id,consumer_kind,consumer_key,source_object_identity,created_at)
             VALUES ('next',?1,'proposal-revision','next-current','project:scene:'||?2,'3')",
            [project,fixture.s1()])?;
        Ok(conn.query_row(
            "SELECT e.id,e.version FROM narrative_proposal_applications a JOIN events e ON e.id=a.applied_entity_id
              WHERE a.revision_id=?1", [&source.revision_id], |r| Ok((r.get(0)?,r.get(1)?)))?)
    }).unwrap();
    let hints = || {
        let page = list(&db, project, fixture.s1(), None, None);
        let next = page
            .items
            .iter()
            .find(|item| item.proposal_id == "next")
            .unwrap();
        json!(next)["existingEvents"].clone()
    };
    let changes = || db.with_conn(|conn| Ok(conn.total_changes())).unwrap();
    let before = changes();
    assert_eq!(
        hints(),
        json!([
            {"eventId":event, "reasons":["same-title", "same-imported-title", "same-quote"]},
            {"eventId":"E", "reasons":["same-title", "previously-different"]}
        ])
    );
    assert_eq!(changes(), before);
    let journal = agent_event_delete_with_authority_impl(&db,
        serde_json::from_value(json!({"projectId":project,"sessionId":"session","surface":"manual",
            "eventId":event,"baseVersion":version})).unwrap(),
        serde_json::from_value(json!({
            "requestId":"screen", "eventUid":"screen-event", "origin":"human",
            "authorityRoute":"human-direct", "caller":"human-ui",
            "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
        })).unwrap()).unwrap();
    let plain = json!({"eventId":"E", "reasons":["same-title"]});
    assert_eq!(hints(), json!([plain]));
    agent_undo_journal_impl(&db, serde_json::from_value(json!({
        "projectId":project,"sessionId":"session","journalId":journal["undoJournalId"],
        "requestId":"restore","direction":"undo","origin":"undo",
        "authorityRoute":"history-replay","caller":"undo-redo-command",
        "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"]
    })).unwrap()).unwrap();
    let result = narrative_extraction_reapprove_applied_proposals(
        &db,
        ReapproveAppliedProposalsPayload {
            project_id: project.into(),
            targets: vec![ChronicleBulkApproveTarget {
                proposal_id: source.proposal_id.clone(),
                revision_id: source.revision_id.clone(),
            }],
        },
        &mut || false,
    )
    .unwrap();
    assert_eq!(result["approved"].as_array().unwrap().len(), 1, "{result}");
    assert_eq!(hints()[1], plain);
}

#[test]
fn different_answer_never_creates_or_promotes_a_hint_or_matches_itself() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let project = fixture.project();
    let (_, parent) = proposal_titled(&db, SAME_RUN);
    create_native_child(&db, &fixture, &parent, |payload| {
        payload["title"] = json!(SIGNAL.to_uppercase())
    });
    for id in ["a", "b", "c", "d"] {
        insert_event(&db, project, id, SIGNAL);
    }
    let page = list(&db, project, "mw-scene-2", None, None);
    let source = item_titled(&page, &SIGNAL.to_uppercase());
    let answer = || different_answer(source, project, json!(["c", "d"]));
    let hints = || signal_hints(&db, &fixture, "mw-scene-1");
    let before = hints();
    narrative_extraction_append_decision(&db, answer()).unwrap();
    assert_eq!(hints(), before);
    narrative_extraction_append_human_decision(&db, answer()).unwrap();
    let own = list(&db, project, "mw-scene-2", None, None);
    assert_eq!(
        json!(item_titled(&own, &SIGNAL.to_uppercase()))["existingEvents"],
        before
    );
    let mut annotated = before.clone();
    annotated[2]["reasons"] = json!(["same-title", "previously-different"]);
    assert_eq!(hints(), annotated);
    execute_sql(&db, "UPDATE events SET title='Other' WHERE id='c'");
    let target_page = list(&db, project, "mw-scene-1", None, None);
    let target = item_titled(&target_page, SIGNAL);
    assert_eq!(
        json!(target)["existingEvents"][2],
        json!({"eventId":"d","reasons":["same-title","previously-different"]})
    );
    for (payload, prefix) in [
        (
            different_answer(target, project, json!(["a", "c"])),
            "NEX_CHRONICLE_DIFFERENT_EVENT_INVALID:",
        ),
        (
            same_answer(target, project, "c"),
            "NEX_CHRONICLE_EXISTING_EVENT_INVALID:",
        ),
    ] {
        let err = narrative_extraction_append_human_decision(&db, payload).unwrap_err();
        assert!(err.to_string().starts_with(prefix), "{err:#}");
    }
}

// The scene's one-row 「作る」 sends that row's id as a different event, as the chronicle's card does.
#[test]
fn a_scene_one_row_different_answer_saves_and_marks_the_same_titled_scene() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let project = fixture.project();
    let (_, parent) = proposal_titled(&db, SAME_RUN);
    create_native_child(&db, &fixture, &parent, |payload| {
        payload["title"] = json!(SIGNAL.to_uppercase())
    });
    insert_event(&db, project, "c", SIGNAL);
    let page = list(&db, project, "mw-scene-2", None, None);
    let source = item_titled(&page, &SIGNAL.to_uppercase());
    let reasons_of_c = |hints: &Value| {
        hints
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["eventId"] == "c"))
            .map(|row| row["reasons"].clone())
    };
    let before = signal_hints(&db, &fixture, "mw-scene-1");
    assert_eq!(reasons_of_c(&before), Some(json!(["same-title"])));
    narrative_extraction_append_human_decision(
        &db,
        different_answer(source, project, json!(["c"])),
    )
    .unwrap();
    let after = signal_hints(&db, &fixture, "mw-scene-1");
    assert_eq!(
        reasons_of_c(&after),
        Some(json!(["same-title", "previously-different"]))
    );
    // The answering scene does not match its own answer.
    let own = list(&db, project, "mw-scene-2", None, None);
    let own_hints = json!(item_titled(&own, &SIGNAL.to_uppercase()))["existingEvents"].to_string();
    assert!(!own_hints.contains("previously-different"), "{own_hints}");
    let target_page = list(&db, project, "mw-scene-1", None, None);
    let target = item_titled(&target_page, SIGNAL);
    let err = narrative_extraction_append_human_decision(
        &db,
        different_answer(target, project, json!(["x"])),
    )
    .unwrap_err();
    assert!(
        err.to_string()
            .starts_with("NEX_CHRONICLE_DIFFERENT_EVENT_INVALID:"),
        "{err:#}"
    );
}

#[test]
fn same_answer_accepts_every_hint_before_the_page_cut_and_not_an_unrelated_event() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    for id in ["a", "b", "c", "d"] {
        insert_event(&db, fixture.project(), id, SIGNAL);
    }
    for id in ["imported", "quoted", "unrelated"] {
        insert_event(&db, fixture.project(), id, "Different");
    }
    seed_import(&db, "title", OTHER_RUN, "imported", SIGNAL, None);
    let evidence = envelope(json!([signal_quote(&db)]));
    seed_import(&db, "quote", OTHER_RUN, "quoted", "Other", Some(&evidence));
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    let item = item_titled(&page, SIGNAL);
    assert_eq!(
        item.probable_duplicate,
        SceneProposalDuplicateSuspicion::None
    );
    assert!(!item.existing_events.iter().any(|hint| hint.event_id == "d"));
    let answer = |id| {
        narrative_extraction_append_human_decision(&db, same_answer(item, fixture.project(), id))
    };
    let err = answer("unrelated").unwrap_err();
    assert!(
        err.to_string()
            .starts_with("NEX_CHRONICLE_EXISTING_EVENT_INVALID:"),
        "{err:#}"
    );
    for id in ["d", "imported", "quoted"] {
        answer(id).unwrap();
    }
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1")[0]["reasons"],
        json!(["same-quote"])
    );
}

#[test]
fn same_answer_by_a_human_alone_supplies_a_candidate_for_another_human_answer() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let project = fixture.project();
    let (_, parent) = proposal_titled(&db, SAME_RUN);
    create_native_child(&db, &fixture, &parent, |payload| {
        payload["title"] = json!(SIGNAL.to_uppercase())
    });
    insert_event(&db, project, "z", SIGNAL);
    let page = list(&db, project, "mw-scene-2", None, None);
    let other = item_titled(&page, &SIGNAL.to_uppercase());
    let answer = || same_answer(other, project, "z");
    narrative_extraction_append_decision(&db, answer()).unwrap();
    let hints = || signal_hints(&db, &fixture, "mw-scene-1");
    assert_eq!(hints()[0]["reasons"], json!(["same-title"]));
    narrative_extraction_append_human_decision(&db, answer()).unwrap();
    execute_sql(&db, "UPDATE events SET title='Retitled' WHERE id='z'");
    for id in ["a", "b", "c"] {
        insert_event(&db, project, id, SIGNAL);
    }
    let changes = || db.with_conn(|conn| Ok(conn.total_changes())).unwrap();
    let before = changes();
    assert_eq!(
        hints(),
        json!([
            {"eventId":"z", "reasons":["previously-same"]},
            {"eventId":"a", "reasons":["same-title"]},
            {"eventId":"b", "reasons":["same-title"]}
        ])
    );
    let target_page = list(&db, project, "mw-scene-1", None, None);
    assert_eq!(changes(), before);
    let target = item_titled(&target_page, SIGNAL);
    narrative_extraction_append_human_decision(&db, same_answer(target, project, "z")).unwrap();
    let mut approval = answer();
    approval.decision = "approved".into();
    approval.decision_json = Some(json!({"probableDuplicateChoice":"create-as-new"}));
    narrative_extraction_append_human_decision(&db, approval).unwrap();
    assert_eq!(
        hints()[0]["eventId"],
        "a",
        "neither an old nor one's own answer counts"
    );
}

fn execute_sql(db: &Database, sql: &str) {
    db.with_conn(|conn| Ok(conn.execute_batch(sql)?)).unwrap();
}

fn seed_same(
    db: &Database,
    id: &str,
    peer: &str,
    title: &str,
    evidence: Option<&str>,
    event: &str,
) {
    seed_proposal(db, id, peer, evidence);
    db.with_conn(|conn| {
        conn.execute("UPDATE narrative_proposals SET status='rejected' WHERE id=?1", [id])?;
        conn.execute("UPDATE narrative_proposal_revisions SET payload_json=json_object('title',?2) WHERE proposal_id=?1", [id, title])?;
        conn.execute(
            "INSERT INTO narrative_proposal_decisions
                (id, proposal_id, revision_id, decision, decision_json, created_at, created_by, actor_kind)
             VALUES (?1, ?1, ?1||'-current', 'rejected',
                json_object('probableDuplicateChoice','skip-as-same','existingEventId',?2), '2', 'test', 'human')",
            [id, event],
        )?;
        Ok(())
    }).unwrap();
}

fn seed_approved(db: &Database, id: &str, peer: &str, evidence: Option<&str>, raw: &str) {
    seed_proposal(db, id, peer, evidence);
    db.with_conn(|conn| {
        conn.execute("UPDATE narrative_proposals SET status='approved' WHERE id=?1", [id])?;
        conn.execute(
            "INSERT INTO narrative_proposal_decisions
                (id, proposal_id, revision_id, decision, decision_json, created_at, created_by, actor_kind)
             VALUES (?1, ?1, ?1||'-current', 'approved', ?2, '2', 'test', 'human')",
            [id, raw],
        )?;
        Ok(())
    }).unwrap();
}

fn bundle_hints(db: &Database, fixture: &Fixture, item: &SceneProposalItem) -> Value {
    let changes = || db.with_conn(|conn| Ok(conn.total_changes())).unwrap();
    let before = changes();
    let bundle = narrative_extraction_get_run_review_bundle(
        db,
        RunRefPayload {
            run_id: item.run_id.clone(),
            project_id: fixture.project().to_owned(),
            chronicle_blocked_discard: None,
        },
    )
    .expect("read review bundle");
    assert_eq!(changes(), before);
    let proposal = bundle["proposals"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["proposalId"] == item.proposal_id)
        .unwrap();
    assert_eq!(proposal["currentRevisionId"], item.revision_id);
    proposal["existingEvents"].clone()
}

#[test]
fn review_bundle_matches_scene_ranking_and_skips_broken_hint_rows() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let evidence = envelope(json!([signal_quote(&db)]));
    for id in ["a", "b", "c", "d"] {
        insert_event(&db, fixture.project(), id, SIGNAL);
    }
    seed_import(&db, "import", OTHER_RUN, "c", SIGNAL, Some(&evidence));
    seed_same(&db, "same", OTHER_RUN, SIGNAL, None, "d");
    seed_approved(
        &db,
        "different",
        OTHER_RUN,
        Some(&evidence),
        r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":["c"]}"#,
    );
    insert_unreadable_event_ids(&db, fixture.project(), SIGNAL);
    execute_sql(
        &db,
        "INSERT INTO events (id, project_id, title) SELECT '0', project_id, CAST(X'FF' AS TEXT) FROM events WHERE id='a'",
    );
    seed_approved(
        &db,
        "broken",
        OTHER_RUN,
        Some(&evidence),
        r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":["a"]"#,
    );
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    let item = item_titled(&page, SIGNAL);
    let hints = bundle_hints(&db, &fixture, item);
    assert_eq!(hints, json!(item)["existingEvents"]);
    assert_eq!(
        hints,
        json!([
            {"eventId":"d", "reasons":["same-title", "previously-same"]},
            {"eventId":"c", "reasons":["same-title", "same-imported-title", "same-quote", "previously-different"]},
            {"eventId":"a", "reasons":["same-title"]}
        ])
    );
}

// An import whose proposal set has a non-text run id: a copy of the peer's set
// with the run id replaced by a BLOB. Its quote cannot be attributed to a run.
fn seed_import_in_blob_run(
    db: &Database,
    id: &str,
    peer: &str,
    event: &str,
    title: &str,
    envelope: &str,
) {
    let (source, _) = proposal_titled(db, peer);
    let set = format!("{id}-set");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_proposal_sets
                (id,run_id,project_id,set_kind,status,summary_json,created_at,updated_at,version)
             SELECT ?2,CAST(X'FF' AS BLOB),s.project_id,s.set_kind,s.status,s.summary_json,
                    s.created_at,s.updated_at,s.version
               FROM narrative_proposals p JOIN narrative_proposal_sets s ON s.id=p.proposal_set_id
              WHERE p.id=?1",
            [source.as_str(), set.as_str()],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposals
                (id,proposal_set_id,proposal_key,kind,payload_json,current_revision_id,created_at,updated_at)
             SELECT ?1,?2,?1,kind,'{}',?1,'1','1' FROM narrative_proposals WHERE id=?3",
            [id, set.as_str(), source.as_str()],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
             VALUES (?1,?1,1,?2,?3,'1','test')",
            rusqlite::params![id, json!({ "title": title }).to_string(), envelope],
        )?;
        conn.execute(
            "INSERT INTO narrative_apply_commits
                (id,project_id,run_id,proposal_set_id,request_id,plan_digest,status,created_at)
             SELECT ?1,s.project_id,s.run_id,s.id,?1,'digest','applied','1'
               FROM narrative_proposals p JOIN narrative_proposal_sets s ON s.id=p.proposal_set_id
              WHERE p.id=?1",
            [id],
        )?;
        conn.execute(
            "INSERT INTO narrative_proposal_applications
                (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,created_at)
             VALUES (?1,?1,?1,?1,'event',?2,'1')",
            [id, event],
        )?;
        conn.execute(
            "INSERT INTO narrative_application_contributions
                (id,project_id,application_id,commit_id,proposal_id,revision_id,
                 target_object_identity,field_path,target_state,created_at)
             SELECT ?1,project_id,?1,?1,?1,?1,?2,'title','unchanged','1'
               FROM narrative_apply_commits WHERE id=?1",
            [id, event],
        )?;
        Ok(())
    })
    .expect("seed an import in a run with a non-text id");
}

#[test]
fn review_bundle_and_scene_keep_healthy_hints_beside_a_non_text_run_import() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let evidence = envelope(json!([signal_quote(&db)]));
    insert_event(&db, fixture.project(), "d", SIGNAL);
    seed_import_in_blob_run(
        &db,
        "blob-import",
        OTHER_RUN,
        "c",
        "Bell rung in a damaged run",
        &evidence,
    );
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    let item = item_titled(&page, SIGNAL);
    let expected = json!([{"eventId": "d", "reasons": ["same-title"]}]);
    assert_eq!(bundle_hints(&db, &fixture, item), expected);
    assert_eq!(json!(item)["existingEvents"], expected);
}

#[test]
fn review_bundle_and_scene_keep_healthy_hints_beside_a_non_text_decision() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let evidence = envelope(json!([signal_quote(&db)]));
    insert_event(&db, fixture.project(), "c", SIGNAL);
    insert_event(&db, fixture.project(), "d", SIGNAL);
    seed_approved(
        &db,
        "blob-decision",
        OTHER_RUN,
        Some(&evidence),
        r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":["c"]}"#,
    );
    // While the answer is a valid, approved human Decision, it annotates `c`.
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    let item = item_titled(&page, SIGNAL);
    assert_eq!(
        bundle_hints(&db, &fixture, item),
        json!([
            {"eventId": "c", "reasons": ["same-title", "previously-different"]},
            {"eventId": "d", "reasons": ["same-title"]}
        ])
    );
    // Once its JSON is a BLOB, the read skips that Decision and keeps both candidates.
    execute_sql(
        &db,
        "UPDATE narrative_proposal_decisions
            SET decision_json = CAST(X'FF' AS BLOB)
          WHERE id = 'blob-decision'",
    );
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    let item = item_titled(&page, SIGNAL);
    let expected = json!([
        {"eventId": "c", "reasons": ["same-title"]},
        {"eventId": "d", "reasons": ["same-title"]}
    ]);
    assert_eq!(bundle_hints(&db, &fixture, item), expected);
    assert_eq!(json!(item)["existingEvents"], expected);
}

#[test]
fn different_answer_keeps_valid_siblings_and_follows_same_after_shared_quote() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let evidence = envelope(json!([signal_quote(&db)]));
    for id in ["42", "b", "c"] {
        insert_event(&db, fixture.project(), id, SIGNAL);
    }
    seed_import(&db, "import", OTHER_RUN, "b", SIGNAL, Some(&evidence));
    seed_same(&db, "same", OTHER_RUN, "Other", Some(&evidence), "b");
    for (id, raw) in [
        (
            "broken",
            r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":["42"]"#,
        ),
        (
            "scalar",
            r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":"42"}"#,
        ),
        (
            "object",
            r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":{"x":"42"}}"#,
        ),
        (
            "bad-choice",
            r#"{"probableDuplicateChoice":"hold","differentEventIds":["42"]}"#,
        ),
        (
            "mixed",
            r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":["\uD800","c"]}"#,
        ),
        (
            "types",
            r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":[null,42,"b"]}"#,
        ),
    ] {
        seed_approved(&db, id, OTHER_RUN, Some(&evidence), raw);
    }
    seed_approved(
        &db,
        "same-run",
        SAME_RUN,
        Some(&evidence),
        r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":["42"]}"#,
    );
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([
            {"eventId":"b","reasons":["same-title","same-imported-title","same-quote","previously-same","previously-different"]},
            {"eventId":"42","reasons":["same-title"]},
            {"eventId":"c","reasons":["same-title","previously-different"]}
        ])
    );
}

#[test]
fn different_answer_only_uses_the_current_approved_proposals_latest_human_approval() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "event", SIGNAL);
    let before = signal_hints(&db, &fixture, "mw-scene-1");
    for id in [
        "foreign",
        "kind",
        "status",
        "revised",
        "superseded",
        "older",
    ] {
        let peer = if id == "foreign" { OTHER_RUN } else { SAME_RUN };
        seed_approved(
            &db,
            id,
            peer,
            None,
            r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":["event"]}"#,
        );
    }
    execute_sql(&db, "UPDATE narrative_proposal_revisions SET payload_json=json_object('title','SIGNAL FIRE ON THE QUAY')
           WHERE proposal_id IN ('foreign','kind','status','revised','superseded','older');
         INSERT INTO projects (id) VALUES ('another');
         UPDATE narrative_proposal_sets SET project_id='another' WHERE id=(SELECT proposal_set_id FROM narrative_proposals WHERE id='foreign');
         UPDATE narrative_proposals SET kind='other' WHERE id='kind';
         UPDATE narrative_proposals SET status='held' WHERE id='status';
         INSERT INTO narrative_proposal_revisions (id,proposal_id,revision_number,payload_json,created_at,created_by)
           SELECT 'new','revised',3,payload_json,'3','test' FROM narrative_proposal_revisions WHERE proposal_id='revised';
         UPDATE narrative_proposals SET current_revision_id='new' WHERE id='revised';
         INSERT INTO narrative_proposal_decisions (id,proposal_id,revision_id,decision,decision_json,created_at,created_by,actor_kind)
           VALUES ('z','superseded','superseded-current','rejected','{}','2','test','human'),
                  ('a','older','older-current','approved','{}','3','test','human');");
    assert_eq!(signal_hints(&db, &fixture, "mw-scene-1"), before);
}

#[test]
fn different_answer_page_with_approvals_and_previous_answers() {
    let different = r#"{"probableDuplicateChoice":"create-as-new","differentEventIds":["event"]}"#;
    for (count, raw, expected) in [
        (2000, "{}", json!(["same-title"])),
        (
            200,
            different,
            json!(["same-title", "previously-different"]),
        ),
    ] {
        let fixture = Fixture::multi_window();
        let db = fixture.db();
        insert_event(&db, fixture.project(), "event", SIGNAL);
        let evidence = envelope(json!([signal_quote(&db)]));
        for n in 0..count {
            seed_approved(
                &db,
                &format!("approval-{n}"),
                OTHER_RUN,
                Some(&evidence),
                raw,
            );
        }
        let start = std::time::Instant::now();
        let page = list(&db, fixture.project(), "mw-scene-1", None, None);
        eprintln!("Scene page with {count} approvals: {:?}", start.elapsed());
        assert_eq!(
            json!(item_titled(&page, SIGNAL))["existingEvents"][0]["reasons"],
            expected
        );
    }
}

#[test]
fn same_answer_uses_cross_run_quotes_and_any_run_title_once_after_import_reasons() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let evidence = envelope(json!([signal_quote(&db)]));
    for id in ["a", "b", "c"] {
        insert_event(&db, fixture.project(), id, "Different");
    }
    insert_event(&db, fixture.project(), "z", SIGNAL);
    seed_import(&db, "import", OTHER_RUN, "z", SIGNAL, Some(&evidence));
    seed_same(&db, "same-run", SAME_RUN, "Other", Some(&evidence), "a");
    seed_same(&db, "other-run", OTHER_RUN, "Other", Some(&evidence), "b");
    seed_same(&db, "title", OTHER_RUN, &SIGNAL.to_uppercase(), None, "c");
    seed_same(
        &db,
        "both",
        OTHER_RUN,
        &SIGNAL.to_uppercase(),
        Some(&evidence),
        "z",
    );
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([
            {"eventId":"z", "reasons":["same-title", "same-imported-title", "same-quote", "previously-same"]},
            {"eventId":"b", "reasons":["previously-same"]},
            {"eventId":"c", "reasons":["previously-same"]}
        ])
    );
}

#[test]
fn same_answer_requires_a_live_event_and_the_latest_decision_on_the_current_revision_in_project() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    for id in [
        "foreign",
        "gone",
        "revised",
        "superseded",
        "older",
        "wrong-choice",
    ] {
        insert_event(&db, fixture.project(), id, "Different");
        let peer = if id == "foreign" { OTHER_RUN } else { SAME_RUN };
        seed_same(&db, id, peer, &SIGNAL.to_uppercase(), None, id);
    }
    execute_sql(&db,
        "INSERT INTO projects (id) VALUES ('another');
         UPDATE narrative_proposal_sets SET project_id='another' WHERE id=(SELECT proposal_set_id FROM narrative_proposals WHERE id='foreign');
         DELETE FROM events WHERE id='gone';
         INSERT INTO narrative_proposal_revisions (id,proposal_id,revision_number,payload_json,created_at,created_by)
           SELECT 'new','revised',3,payload_json,'3','test' FROM narrative_proposal_revisions WHERE proposal_id='revised';
         UPDATE narrative_proposals SET current_revision_id='new' WHERE id='revised';
         INSERT INTO narrative_proposal_decisions (id,proposal_id,revision_id,decision,decision_json,created_at,created_by,actor_kind)
           VALUES ('z','superseded','superseded-current','rejected','{}','2','test','human'),
                  ('a','older','older-current','rejected','{}','3','test','human');
         UPDATE narrative_proposal_decisions SET decision_json=json_set(decision_json,'$.probableDuplicateChoice','hold') WHERE id='wrong-choice';"
    );
    assert_eq!(signal_hints(&db, &fixture, "mw-scene-1"), json!([]));
}

#[test]
fn same_answer_never_suggests_the_targets_own_import_or_a_hint_for_a_missing_title() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let evidence =
        envelope(json!([{"sourceKey":"project:scene:mw-scene-1","quoteDigest":"shared"}]));
    seed_extra_proposal(&db, &fixture, &evidence);
    for id in ["own", "other"] {
        insert_event(&db, fixture.project(), id, "Retitled");
        seed_same(&db, id, OTHER_RUN, "Different", Some(&evidence), id);
    }
    seed_import_revision(&db, "extra", "own", "{}", None);
    let hints = || {
        let page = list(&db, fixture.project(), "mw-scene-1", None, None);
        let extra = page
            .items
            .iter()
            .find(|item| item.proposal_id == "extra")
            .unwrap();
        json!(extra)["existingEvents"].clone()
    };
    assert_eq!(
        hints(),
        json!([{"eventId":"other", "reasons":["previously-same"]}])
    );
    execute_sql(
        &db,
        "UPDATE narrative_proposal_revisions SET payload_json='{}' WHERE id='extra-current'",
    );
    assert_eq!(hints(), json!([]));
}

fn insert_unreadable_event_ids(db: &Database, project: &str, title: &str) {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO events (id, project_id, title)
             VALUES (NULL, ?1, ?2), (CAST(X'FF' AS TEXT), ?1, ?2)",
            [project, title],
        )?;
        Ok(())
    })
    .expect("seed events with NULL and invalid UTF-8 ids");
}

fn seed_unreadable_event_titles(db: &Database, project: &str) {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO events (id, project_id, title)
             VALUES ('text', ?1, CAST(X'FF' AS TEXT)), ('blob', ?1, CAST(?2 AS BLOB))",
            [project, SIGNAL],
        )?;
        Ok(())
    })
    .unwrap();
    seed_import(db, "import", OTHER_RUN, "text", SIGNAL, None);
    let evidence = envelope(json!([signal_quote(db)]));
    seed_import(db, "quote", OTHER_RUN, "blob", "Other", Some(&evidence));
    seed_same(db, "previous", OTHER_RUN, SIGNAL, None, "text");
}

#[test]
fn broken_row_event_titles_skip_only_the_current_title_match() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "valid", SIGNAL);
    seed_unreadable_event_titles(&db, fixture.project());
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([
            {"eventId":"text", "reasons":["same-imported-title", "previously-same"]},
            {"eventId":"blob", "reasons":["same-quote"]},
            {"eventId":"valid", "reasons":["same-title"]}
        ])
    );
}

#[test]
fn broken_row_event_titles_allow_hint_based_decisions() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let project = fixture.project();
    let page = list(&db, project, "mw-scene-1", None, None);
    let item = item_titled(&page, SIGNAL);
    seed_unreadable_event_titles(&db, project);
    for event in ["text", "blob"] {
        narrative_extraction_append_human_decision(&db, same_answer(item, project, event)).unwrap();
    }
}

#[test]
fn same_answer_unreadable_event_ids_leave_hints_unchanged_without_previous_answers() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "valid", SIGNAL);
    let hints = || signal_hints(&db, &fixture, "mw-scene-1");
    let before = hints();
    assert_eq!(
        before,
        json!([{"eventId":"valid", "reasons":["same-title"]}])
    );
    insert_unreadable_event_ids(&db, fixture.project(), "Unrelated");
    assert_eq!(hints(), before);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE events SET title=?1 WHERE title='Unrelated'",
            [SIGNAL],
        )?;
        Ok(())
    })
    .unwrap();
    assert_eq!(hints(), before);
}

#[test]
fn same_answer_unreadable_event_ids_do_not_block_a_hint_based_decision() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let project = fixture.project();
    insert_event(&db, project, "valid", SIGNAL);
    let page = list(&db, project, "mw-scene-1", None, None);
    let item = item_titled(&page, SIGNAL);
    assert_eq!(
        item.probable_duplicate,
        SceneProposalDuplicateSuspicion::None
    );
    insert_unreadable_event_ids(&db, project, SIGNAL);
    narrative_extraction_append_human_decision(&db, same_answer(item, project, "valid")).unwrap();
}

#[test]
fn same_answer_unreadable_event_ids_preserve_previous_answers() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "valid", "Retitled");
    seed_same(&db, "previous", OTHER_RUN, SIGNAL, None, "valid");
    insert_unreadable_event_ids(&db, fixture.project(), SIGNAL);
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([{"eventId":"valid", "reasons":["previously-same"]}])
    );
}

#[test]
fn same_answer_unreadable_proposal_and_run_ids_skip_only_their_answers() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    for (id, peer) in [
        ("bad-proposal", SAME_RUN),
        ("bad-run", OTHER_RUN),
        ("valid", SAME_RUN),
    ] {
        insert_event(&db, fixture.project(), id, "Retitled");
        seed_same(&db, id, peer, &SIGNAL.to_uppercase(), None, id);
    }
    execute_sql(
        &db,
        "UPDATE narrative_proposals SET id=CAST(X'FF' AS TEXT) WHERE id='bad-proposal';
         UPDATE narrative_proposal_revisions SET proposal_id=CAST(X'FF' AS TEXT) WHERE proposal_id='bad-proposal';
         UPDATE narrative_proposal_decisions SET proposal_id=CAST(X'FF' AS TEXT) WHERE proposal_id='bad-proposal';
         UPDATE narrative_proposal_sets SET run_id=CAST(X'FE' AS TEXT)
          WHERE id=(SELECT proposal_set_id FROM narrative_proposals WHERE id='bad-run');",
    );
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([{"eventId":"valid", "reasons":["previously-same"]}])
    );
}

#[test]
fn same_answer_discards_damaged_ids_titles_and_quote_pairs_individually() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let good = signal_quote(&db);
    let evidence = format!(
        r#"{{"effectiveMaterialBasis":{{"evidenceSet":[
        {{"sourceKey":"project:scene:\uD800","quoteDigest":"q"}},
        {{"sourceKey":"project:scene:mw-scene-3","quoteDigest":"\uD800"}}, {good}]}}}}"#
    );
    for id in ["bad-id", "numeric", "broken", "bad-title", "bad-envelope"] {
        insert_event(&db, fixture.project(), id, "Retitled");
        seed_same(
            &db,
            id,
            OTHER_RUN,
            &SIGNAL.to_uppercase(),
            Some(if id == "bad-envelope" { "{" } else { &evidence }),
            id,
        );
    }
    insert_event(&db, fixture.project(), "42", "Different");
    execute_sql(
        &db,
        r#"
        UPDATE narrative_proposal_decisions SET decision_json='{"probableDuplicateChoice":"skip-as-same","existingEventId":"\uD800"}' WHERE id='bad-id';
        UPDATE narrative_proposal_decisions SET decision_json='{"probableDuplicateChoice":"skip-as-same","existingEventId":42}' WHERE id='numeric';
        UPDATE narrative_proposal_decisions SET decision_json='{' WHERE id='broken';
        UPDATE narrative_proposal_revisions SET payload_json='{"title":"\uD800"}' WHERE proposal_id='bad-title';
    "#,
    );
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([
            {"eventId":"bad-envelope", "reasons":["previously-same"]},
            {"eventId":"bad-title", "reasons":["previously-same"]}
        ])
    );
}

#[test]
fn same_answer_page_with_two_hundred_previous_answers() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "event", "Retitled");
    let evidence = envelope(json!([signal_quote(&db)]));
    for n in 0..200 {
        seed_same(
            &db,
            &format!("answer-{n}"),
            OTHER_RUN,
            "Other",
            Some(&evidence),
            "event",
        );
    }
    let start = std::time::Instant::now();
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    eprintln!("Scene page with 200 answers: {:?}", start.elapsed());
    assert_eq!(
        json!(item_titled(&page, SIGNAL))["existingEvents"],
        json!([
            {"eventId":"event", "reasons":["previously-same"]}
        ])
    );
}

#[test]
fn quote_hints_use_all_scenes_rank_before_titles_and_write_nothing() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    for id in ["c", "b", "a"] {
        insert_event(&db, fixture.project(), id, SIGNAL);
    }
    insert_event(&db, fixture.project(), "z", "edited");
    let evidence = envelope(
        json!([{"sourceKey": "project:scene:other", "quoteDigest": "q"}, signal_quote(&db)]),
    );
    seed_import(&db, "import", OTHER_RUN, "z", "original", Some(&evidence));
    let changes = || db.with_conn(|conn| Ok(conn.total_changes())).unwrap();
    let before = changes();
    for scene in ["mw-scene-1", "mw-scene-3"] {
        assert_eq!(
            signal_hints(&db, &fixture, scene),
            json!([
                {"eventId": "z", "reasons": ["same-quote"]},
                {"eventId": "a", "reasons": ["same-title"]},
                {"eventId": "b", "reasons": ["same-title"]}
            ])
        );
    }
    assert_eq!(changes(), before);

    insert_event(&db, fixture.project(), "zz", SIGNAL);
    seed_import(&db, "both", OTHER_RUN, "zz", "original", Some(&evidence));
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([
            {"eventId": "zz", "reasons": ["same-title", "same-quote"]},
            {"eventId": "z", "reasons": ["same-quote"]},
            {"eventId": "a", "reasons": ["same-title"]}
        ])
    );
}

fn seed_extra_proposal(db: &Database, fixture: &Fixture, evidence: &str) {
    seed_proposal(db, "extra", SIGNAL, Some(evidence));
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_dependency_edges
                (id,project_id,consumer_kind,consumer_key,source_object_identity,created_at)
             VALUES ('extra',?1,'proposal-revision','extra-current','project:scene:mw-scene-1','1')",
            [fixture.project()],
        )?;
        Ok(())
    })
    .expect("seed current revision with mixed evidence");
}

#[test]
fn broken_row_object_evidence_does_not_consume_a_page_slot_or_cursor() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let object = envelope(json!({"a": {"sourceKey": "project:scene:mw-scene-1"}}));
    seed_extra_proposal(&db, &fixture, &object);
    seed_proposal(&db, "!first", SIGNAL, Some(&object));
    execute_sql(
        &db,
        "INSERT INTO narrative_dependency_edges
            (id,project_id,consumer_kind,consumer_key,source_object_identity,created_at)
         SELECT '!first',project_id,consumer_kind,'!first-current',source_object_identity,created_at
           FROM narrative_dependency_edges WHERE id='extra'",
    );
    let page = list(&db, fixture.project(), "mw-scene-1", None, Some(1));
    assert_eq!(page.limit, 1);
    assert_eq!(titles(&page), [SIGNAL]);
    assert_eq!(page.next_cursor, None);
}

fn check_unreadable_revision(bad_payload: bool) {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let project = fixture.project();
    let (proposal, _) = proposal_titled(&db, SAME_RUN);
    insert_event(&db, project, "valid", SIGNAL);
    insert_event(&db, project, "other", SAME_RUN);
    let before = list(&db, project, "mw-scene-1", None, None);
    let original = item_titled(&before, SIGNAL);
    let evidence = json!({"schemaVersion": 2, "effectiveMaterialBasis": {"evidenceSet": [
        {"sourceKey":"project:scene:mw-scene-1", "quote":"here"},
        {"sourceKey":"project:scene:mw-scene-3"}
    ]}})
    .to_string();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_proposal_revisions
                (id,proposal_id,revision_number,origin_kind,payload_json,reconciliation_envelope_json,created_at,created_by)
             VALUES ('broken',?1,99,'enveloped',
                     CASE WHEN ?2 THEN CAST(X'7B227469746C65223A22FF227D' AS TEXT)
                          ELSE json_object('title',?3) END,
                     CASE WHEN ?2 THEN ?4 ELSE replace(?4,'here',CAST(X'FF' AS TEXT)) END,
                     '2','test')",
            rusqlite::params![proposal, bad_payload, SAME_RUN, evidence],
        )?;
        conn.execute(
            "UPDATE narrative_proposals SET current_revision_id='broken', status='held' WHERE id=?1",
            [&proposal],
        )?;
        conn.execute(
            "INSERT INTO narrative_dependency_edges
                (id,project_id,consumer_kind,consumer_key,source_object_identity,created_at)
             VALUES ('broken',?1,'proposal-revision','broken','project:scene:mw-scene-1','1')",
            [project],
        )?;
        Ok(())
    })
    .unwrap();

    let page = list(&db, project, "mw-scene-1", None, None);
    assert_eq!(page.items.len(), 2);
    let good = item_titled(&page, SIGNAL);
    assert!(!good.evidence.is_empty());
    assert_eq!(json!(good.evidence), json!(original.evidence));
    assert_eq!(
        json!(good)["existingEvents"],
        json!([{"eventId":"valid", "reasons":["same-title"]}])
    );
    eprintln!(
        "healthy proposal duplicate: {:?} -> {:?}",
        original.probable_duplicate, good.probable_duplicate
    );
    let broken = page
        .items
        .iter()
        .find(|i| i.proposal_id == proposal)
        .unwrap();
    assert_eq!(broken.revision_id, "broken");
    assert_eq!(broken.title.as_deref(), (!bad_payload).then_some(SAME_RUN));
    assert!(!broken.evidence_truncated);
    if bad_payload {
        assert_eq!(broken.evidence.len(), 1);
        assert_eq!(broken.evidence[0].quote, "here");
        assert_eq!(broken.other_scene_ids, ["mw-scene-3"]);
    } else {
        assert!(broken.evidence.is_empty());
        assert!(broken.other_scene_ids.is_empty());
    }
    assert_eq!(broken.source_state, SceneProposalSourceState::Unknown);
    assert!(!broken.related_use.likely);
    assert_eq!(broken.related_use.reasons, ["material-unavailable"]);
    assert_eq!(
        broken.probable_duplicate,
        SceneProposalDuplicateSuspicion::Unknown
    );
    assert!(broken.existing_events.is_empty());
    assert_eq!(broken.review_state, SceneProposalReviewState::Held);
    assert_eq!(
        broken.chronicle_state,
        SceneProposalChronicleState::NotApplied
    );
    assert_eq!(broken.redecide.reapproval.reason, Some("no-application"));
}

#[test]
fn broken_row_unreadable_payload_keeps_evidence_and_healthy_peer() {
    check_unreadable_revision(true);
}

#[test]
fn broken_row_unreadable_envelope_keeps_title_and_healthy_peer() {
    check_unreadable_revision(false);
}

#[test]
fn quote_hints_skip_non_scene_and_non_object_entries_but_not_truncated_quotes() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let note = json!({"sourceKey": "project:note:1", "quoteDigest": "shared"});
    let last = json!({"sourceKey": "project:scene:mw-scene-1", "quoteDigest": "last"});
    let mut entries = vec![json!("invalid entry"), note.clone()];
    for n in 0..SCENE_PROPOSALS_EVIDENCE_MAX {
        entries
            .push(json!({"sourceKey": "project:scene:mw-scene-1", "quoteDigest": n.to_string()}));
    }
    entries.push(last.clone());
    seed_extra_proposal(&db, &fixture, &envelope(json!(entries)));
    for (id, entry) in [("note", note), ("last", last)] {
        insert_event(&db, fixture.project(), id, "different");
        let evidence = envelope(json!([entry]));
        seed_import(&db, id, OTHER_RUN, id, "original", Some(&evidence));
    }
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    let extra = item_titled(&page, "extra");
    assert!(extra.evidence_truncated);
    assert_eq!(
        json!(extra)["existingEvents"],
        json!([{"eventId": "last", "reasons": ["same-quote"]}])
    );
}

#[test]
fn quote_hints_filter_each_import_by_run_commit_and_compensation() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let evidence = envelope(json!([signal_quote(&db)]));
    for id in ["a", "b"] {
        insert_event(&db, fixture.project(), id, SIGNAL);
        seed_import(&db, id, SAME_RUN, id, SIGNAL, Some(&evidence));
    }
    let hints = || signal_hints(&db, &fixture, "mw-scene-1");
    let titles = json!([
        {"eventId": "a", "reasons": ["same-title", "same-imported-title"]},
        {"eventId": "b", "reasons": ["same-title", "same-imported-title"]}
    ]);
    assert_eq!(hints(), titles);
    seed_import(&db, "other", OTHER_RUN, "b", "different", Some(&evidence));
    let mixed = json!([
        {"eventId": "b", "reasons": ["same-title", "same-imported-title", "same-quote"]},
        titles[0]
    ]);
    assert_eq!(hints(), mixed);
    set_commit_proposal_set(&db, "other", Some("mismatch"));
    assert_eq!(hints(), titles);
    set_commit_proposal_set(&db, "other", None);
    assert_eq!(hints(), mixed);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO narrative_proposal_applications
                (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,
                 created_at,application_kind,compensates_application_id)
             SELECT 'undo',commit_id,proposal_id,revision_id,'event',applied_entity_id,
                    '2','compensation',id FROM narrative_proposal_applications WHERE id='other'",
            [],
        )?;
        Ok(())
    })
    .expect("compensate only the other run");
    assert_eq!(hints(), titles);
}

#[test]
fn quote_hints_require_a_pair_and_skip_unreadable_or_misshapen_imports() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let quote = signal_quote(&db);
    let disjoint = envelope(json!([
        {"sourceKey": quote["sourceKey"], "quoteDigest": "different"},
        {"sourceKey": "project:scene:elsewhere", "quoteDigest": quote["quoteDigest"]}
    ]));
    let bad_shape = envelope(json!({"entry": quote}));
    let bad_entries =
        envelope(json!(["not JSON", 3, null, {"sourceKey": quote["sourceKey"], "quoteDigest": 1}]));
    for (id, data) in [
        // Each new id sorts first, even after reaching the three-event limit.
        ("object", Some(bad_shape.as_str())),
        ("null", None),
        ("entries", Some(bad_entries.as_str())),
        ("disjoint", Some(disjoint.as_str())),
        ("broken", Some("{")),
    ] {
        insert_event(&db, fixture.project(), id, "edited");
        seed_import(&db, id, OTHER_RUN, id, SIGNAL, data);
        assert_eq!(
            signal_hints(&db, &fixture, "mw-scene-1")[0],
            json!({"eventId": id, "reasons": ["same-imported-title"]}),
            "{id} must not match any quote"
        );
    }
}

const BAD_DIGEST: &str = r#"{"effectiveMaterialBasis":{"evidenceSet":[
    {"sourceKey":"project:scene:mw-scene-3","quoteDigest":"\uD800"}
]}}"#;

#[test]
fn import_json_keeps_a_matching_pair_next_to_a_lone_surrogate() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "mixed", "edited");
    let mixed = format!(
        r#"{{"effectiveMaterialBasis":{{"evidenceSet":[
            {{"sourceKey":"project:scene:mw-scene-3","quoteDigest":"\uD800"}}, {}
        ]}}}}"#,
        signal_quote(&db)
    );
    seed_import(&db, "mixed", OTHER_RUN, "mixed", SIGNAL, Some(&mixed));
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([{"eventId": "mixed", "reasons": ["same-imported-title", "same-quote"]}])
    );
}

#[test]
fn import_json_bad_digest_keeps_only_title_reasons() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "bad", SIGNAL);
    seed_import(&db, "bad", OTHER_RUN, "bad", SIGNAL, Some(BAD_DIGEST));
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([{"eventId": "bad", "reasons": ["same-title", "same-imported-title"]}])
    );
}

#[test]
fn import_json_bad_source_keeps_only_title_reasons() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "bad", SIGNAL);
    let bad = r#"{"effectiveMaterialBasis":{"evidenceSet":[
        {"sourceKey":"project:scene:\uD800","quoteDigest":"shared"}
    ]}}"#;
    seed_import(&db, "bad", OTHER_RUN, "bad", SIGNAL, Some(bad));
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([{"eventId": "bad", "reasons": ["same-title", "same-imported-title"]}])
    );
}

#[test]
fn import_json_keeps_a_matching_import_from_another_run_of_the_same_event() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "both", "edited");
    seed_import(&db, "bad", SAME_RUN, "both", SIGNAL, Some(BAD_DIGEST));
    let good = envelope(json!([signal_quote(&db)]));
    seed_import(&db, "good", OTHER_RUN, "both", "other", Some(&good));
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([{"eventId": "both", "reasons": ["same-imported-title", "same-quote"]}])
    );
}

#[test]
fn import_json_matches_decoded_digests_but_never_replacement_characters() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let current = r#"{"effectiveMaterialBasis":{"evidenceSet":[
        {"sourceKey":"project:scene:mw-scene-1","quoteDigest":"shared"},
        {"sourceKey":"project:scene:mw-scene-1","quoteDigest":"\uFFFD"},
        {"sourceKey":"project:scene:\uFFFD","quoteDigest":"shared"}
    ]}}"#;
    seed_extra_proposal(&db, &fixture, current);
    let escaped = r#"{"effectiveMaterialBasis":{"evidenceSet":[
        {"sourceKey":"project:scene:mw-scene-1","quoteDigest":"\u0073hared"}
    ]}}"#;
    let replacements = r#"{"effectiveMaterialBasis":{"evidenceSet":[
        {"sourceKey":"project:scene:mw-scene-1","quoteDigest":"\uFFFD"},
        {"sourceKey":"project:scene:\uFFFD","quoteDigest":"shared"}
    ]}}"#;
    for (id, data) in [("escaped", escaped), ("replacements", replacements)] {
        insert_event(&db, fixture.project(), id, "edited");
        seed_import(&db, id, OTHER_RUN, id, "other", Some(data));
    }
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    assert_eq!(
        json!(item_titled(&page, "extra"))["existingEvents"],
        json!([{"eventId": "escaped", "reasons": ["same-quote"]}])
    );
}

#[test]
fn import_json_bad_title_preserves_other_hints_and_excludes_the_origin_proposal() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let current = r#"{"effectiveMaterialBasis":{"evidenceSet":[
        {"sourceKey":"project:scene:mw-scene-1","quoteDigest":"shared"}
    ]}}"#;
    seed_extra_proposal(&db, &fixture, current);
    insert_event(&db, fixture.project(), "other", "extra");
    insert_event(&db, fixture.project(), "own", "extra");
    seed_import_revision(&db, "extra", "own", r#"{"title":"\uD800"}"#, None);
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    let extra = item_titled(&page, "extra");
    assert_eq!(
        extra.chronicle_state,
        SceneProposalChronicleState::NotApplied
    );
    assert_eq!(
        json!(extra)["existingEvents"],
        json!([{"eventId": "other", "reasons": ["same-title"]}])
    );
}

#[test]
fn quote_hints_limit_only_the_newest_two_thousand_contributed_imports() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    insert_event(&db, fixture.project(), "original", "edited");
    insert_event(&db, fixture.project(), "filler", "unrelated");
    let matching = envelope(json!([signal_quote(&db)]));
    let disjoint = envelope(json!([{"sourceKey": "project:scene:other", "quoteDigest": "other"}]));
    seed_import(&db, "match", OTHER_RUN, "original", SIGNAL, Some(&matching));
    // Same timestamp as 'match', but lower id: this template sorts behind it.
    seed_import(&db, "base", OTHER_RUN, "filler", "other", Some(&disjoint));
    let copy_newer = |first: u32, last: u32| {
        db.with_conn(|conn| {
            let count = conn.execute(
                "WITH RECURSIVE copies(n) AS (VALUES (?1) UNION ALL SELECT n+1 FROM copies WHERE n<?2)
                 INSERT INTO narrative_proposal_applications
                    (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,created_at)
                 SELECT 'copy-'||n,commit_id,proposal_id,revision_id,'event',applied_entity_id,'2'
                   FROM copies,narrative_proposal_applications WHERE id='base'",
                [first, last],
            )?;
            // Two fields still count as one Application.
            let contributions = conn.execute(
                "INSERT INTO narrative_application_contributions
                    (id,project_id,application_id,commit_id,proposal_id,revision_id,
                     target_object_identity,field_path,target_state,created_at)
                 SELECT a.id||field,c.project_id,a.id,a.commit_id,a.proposal_id,a.revision_id,
                        c.target_object_identity,field,'unchanged',a.created_at
                   FROM narrative_proposal_applications a, narrative_application_contributions c,
                        (SELECT 'title' field UNION ALL SELECT 'description')
                  WHERE c.id='base' AND a.id LIKE 'copy-%'
                    AND CAST(substr(a.id,6) AS INTEGER) BETWEEN ?1 AND ?2",
                [first, last],
            )?;
            assert_eq!(count, (last - first + 1) as usize);
            assert_eq!(contributions, count * 2);
            Ok(())
        })
        .expect("duplicate only the disjoint import");
    };
    copy_newer(1, 1999);
    assert_eq!(
        signal_hints(&db, &fixture, "mw-scene-1"),
        json!([{"eventId": "original", "reasons": ["same-imported-title", "same-quote"]}])
    );
    copy_newer(2000, 2000);
    let start = std::time::Instant::now();
    let page = list(&db, fixture.project(), "mw-scene-1", None, None);
    eprintln!("scene read with 2,000 newer imports: {:?}", start.elapsed());
    assert_eq!(
        json!(item_titled(&page, SIGNAL))["existingEvents"],
        json!([{"eventId": "original", "reasons": ["same-imported-title"]}])
    );
}

#[test]
fn a_scene_that_was_only_read_is_not_evidence() {
    let fixture = Fixture::two_window();
    let db = fixture.db();
    // "The jeweller" cites the gift scene; "The signed deed" cites the rumor-fact
    // scene; both READ both scenes.
    let gift = list(&db, fixture.project(), "en-distractor-gift", None, None);
    assert_eq!(titles(&gift), vec!["The jeweller"]);
    let rumor = list(
        &db,
        fixture.project(),
        "en-distractor-rumor-fact",
        None,
        None,
    );
    assert_eq!(titles(&rumor), vec!["The signed deed"]);

    // The Edge index does hold the read-only Edges, so the narrowing is real.
    let read_only: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM narrative_dependency_edges
                  WHERE consumer_kind='proposal-revision'
                    AND source_object_identity='project:scene:en-distractor-gift'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("edges on the gift scene");
    assert!(read_only > 1, "more Edges than evidence: {read_only}");
}

#[test]
fn a_proposal_that_spans_scenes_is_returned_for_each_scene_it_cites() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let one = list(&db, fixture.project(), "mw-scene-1", None, None);
    let three = list(&db, fixture.project(), "mw-scene-3", None, None);
    let two = list(&db, fixture.project(), "mw-scene-2", None, None);

    let signal_from_one = item_titled(&one, "Signal fire on the quay");
    let signal_from_three = item_titled(&three, "Signal fire on the quay");
    assert_eq!(signal_from_one.proposal_id, signal_from_three.proposal_id);
    assert_eq!(signal_from_one.revision_id, signal_from_three.revision_id);
    assert_eq!(signal_from_one.other_scene_ids, vec!["mw-scene-3"]);
    assert_eq!(signal_from_three.other_scene_ids, vec!["mw-scene-1"]);
    assert!(!signal_from_one.evidence.is_empty() && !signal_from_three.evidence.is_empty());
    assert_ne!(
        signal_from_one.evidence[0].quote, signal_from_three.evidence[0].quote,
        "each scene shows its own quote"
    );

    // It read mw-scene-2 but does not cite it.
    assert_eq!(titles(&two), vec!["Writ delivered to the quay"]);

    // The static reason of a proposal whose evidence spans two scenes (SRA/1 1.4).
    assert!(!signal_from_one.related_use.likely);
    assert!(
        signal_from_one
            .related_use
            .reasons
            .contains(&"evidence-mismatch"),
        "{:?}",
        signal_from_one.related_use
    );
}

#[test]
fn another_projects_unknown_or_non_scene_ids_give_an_empty_page() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    assert_eq!(
        list(&db, fixture.project(), fixture.s1(), None, None)
            .items
            .len(),
        2
    );
    // The Scene id is real but the project is not its project.
    assert!(list(&db, "some-other-project", fixture.s1(), None, None)
        .items
        .is_empty());
    // Unknown scene id.
    assert!(list(&db, fixture.project(), "no-such-scene", None, None)
        .items
        .is_empty());
    // A node of the project that is not a scene.
    let folder: Option<String> = db
        .with_conn(|conn| {
            use rusqlite::OptionalExtension;
            Ok(conn
                .query_row(
                    "SELECT id FROM tree_nodes WHERE project_id=?1 AND node_type<>'scene' LIMIT 1",
                    [fixture.project()],
                    |row| row.get(0),
                )
                .optional()?)
        })
        .expect("a non-scene node");
    if let Some(folder) = folder {
        assert!(list(&db, fixture.project(), &folder, None, None)
            .items
            .is_empty());
    }

    // A second project holding a scene of its own: the first project's scene id
    // does not resolve there, and the second project's scene does not resolve in
    // the first.
    db.with_conn(|conn| {
        conn.execute("INSERT INTO projects (id) VALUES ('second-project')", [])?;
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('second-scene', 'second-project', 'scene')",
            [],
        )?;
        Ok(())
    })
    .expect("a second project with its own scene");
    assert!(list(&db, "second-project", fixture.s1(), None, None)
        .items
        .is_empty());
    assert!(list(&db, fixture.project(), "second-scene", None, None)
        .items
        .is_empty());
    assert!(list(&db, "second-project", "second-scene", None, None)
        .items
        .is_empty());
}

#[test]
fn pages_are_keyed_on_the_proposal_and_mark_the_next_page_only_when_one_exists() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    // mw-long-scene is cited by exactly two proposals.
    let all = list(&db, fixture.project(), "mw-long-scene", None, Some(10));
    assert_eq!(all.items.len(), 2);
    assert_eq!(all.next_cursor, None);
    assert_eq!(all.limit, 10);

    // N items exist and N are asked for: no next page.
    let exact = list(&db, fixture.project(), "mw-long-scene", None, Some(2));
    assert_eq!(exact.items.len(), 2);
    assert_eq!(exact.next_cursor, None, "N of N is the last page");

    // N+1 items exist and N are asked for: a next page.
    let first = list(&db, fixture.project(), "mw-long-scene", None, Some(1));
    assert_eq!(first.items.len(), 1);
    let cursor = first.next_cursor.clone().expect("a mark for the next page");
    assert_eq!(cursor, first.items[0].proposal_id);

    let second = list(
        &db,
        fixture.project(),
        "mw-long-scene",
        Some(&cursor),
        Some(1),
    );
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.next_cursor, None);
    assert!(second.items[0].proposal_id > first.items[0].proposal_id);

    let mut walked = vec![
        first.items[0].revision_id.clone(),
        second.items[0].revision_id.clone(),
    ];
    walked.sort();
    let mut whole: Vec<String> = all.items.iter().map(|i| i.revision_id.clone()).collect();
    whole.sort();
    assert_eq!(walked, whole, "the pages tile the whole answer");

    // Past the end.
    let past = list(
        &db,
        fixture.project(),
        "mw-long-scene",
        Some(&second.items[0].proposal_id),
        Some(5),
    );
    assert!(past.items.is_empty() && past.next_cursor.is_none());
}

#[test]
fn a_requested_page_size_is_cut_to_the_native_cap() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    assert_eq!(
        list(&db, fixture.project(), fixture.s1(), None, Some(u32::MAX)).limit as usize,
        SCENE_PROPOSALS_PAGE_MAX
    );
    assert_eq!(
        list(&db, fixture.project(), fixture.s1(), None, Some(1_000)).limit as usize,
        SCENE_PROPOSALS_PAGE_MAX
    );
    assert_eq!(
        list(&db, fixture.project(), fixture.s1(), None, Some(3)).limit,
        3
    );
    assert_eq!(effective_scene_proposals_limit(Some(51)).expect("cut"), 50);
    assert_eq!(SCENE_PROPOSALS_PAGE_MAX, 50);
}

#[test]
fn malformed_input_is_refused_and_reads_nothing() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let refused = |project: &str, scene: &str, cursor: Option<&str>, limit: Option<u32>| {
        let error = narrative_extraction_list_scene_proposals(
            &db,
            ListSceneProposalsPayload {
                project_id: project.to_owned(),
                scene_id: scene.to_owned(),
                cursor: cursor.map(str::to_owned),
                limit,
            },
        )
        .expect_err("malformed input is refused");
        assert!(
            format!("{error:#}").contains("NEX_SCENE_PROPOSALS_INPUT_INVALID"),
            "{error:#}"
        );
    };
    refused("", fixture.s1(), None, None);
    refused(fixture.project(), "", None, None);
    refused(" padded", fixture.s1(), None, None);
    refused(fixture.project(), "padded ", None, None);
    refused(fixture.project(), &"s".repeat(257), None, None);
    refused(fixture.project(), fixture.s1(), Some(""), None);
    refused(
        fixture.project(),
        fixture.s1(),
        Some(&"c".repeat(257)),
        None,
    );
    refused(fixture.project(), fixture.s1(), None, Some(0));

    // The wire shape rejects unknown fields.
    let error = serde_json::from_value::<ListSceneProposalsPayload>(
        json!({"projectId":"p","sceneId":"s","extra":1}),
    )
    .expect_err("unknown field");
    assert!(error.to_string().contains("unknown field"), "{error}");
    let ok: ListSceneProposalsPayload =
        serde_json::from_value(json!({"projectId":"p","sceneId":"s"})).expect("minimal payload");
    assert!(ok.cursor.is_none() && ok.limit.is_none());
}

#[test]
fn an_unreviewed_secret_revision_is_returned_with_its_reasons() {
    let fixture = Fixture::two_window();
    let db = fixture.db();
    let page = list(&db, fixture.project(), "en-distractor-gift", None, None);
    let jeweller = item_titled(&page, "The jeweller");
    // SRA/1 1.4: the first interpretation carries the Secret flag, so it is shown
    // with that reason (it would not be used for Related Scenes), not hidden.
    assert_eq!(jeweller.review_state, SceneProposalReviewState::Unreviewed);
    assert!(!jeweller.related_use.likely);
    assert!(
        jeweller.related_use.reasons.contains(&"secret"),
        "{:?}",
        jeweller.related_use
    );
    assert!(
        jeweller.related_use.reasons.contains(&"not-approved"),
        "{:?}",
        jeweller.related_use
    );
    assert_eq!(
        jeweller.chronicle_state,
        SceneProposalChronicleState::NotApplied
    );
    assert_eq!(
        jeweller.probable_duplicate,
        SceneProposalDuplicateSuspicion::None
    );
    assert!(!jeweller.evidence.is_empty());
}

#[test]
fn rejecting_a_proposal_shows_in_its_review_state_and_reasons() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let revision = fixture.child_revisions()[0].clone();
    let proposal: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT proposal_id FROM narrative_proposal_revisions WHERE id = ?1",
                [&revision],
                |row| row.get(0),
            )?)
        })
        .expect("proposal");
    narrative_extraction_append_human_decision(
        &db,
        AppendDecisionPayload {
            run_id: fixture.run_id().to_owned(),
            project_id: fixture.project().to_owned(),
            proposal_id: proposal.clone(),
            revision_id: revision.clone(),
            decision: "rejected".to_owned(),
            decision_json: Some(json!({"probableDuplicateChoice":"skip-as-same"})),
            created_by: Some("scene-proposals-test".to_owned()),
        },
    )
    .expect("reject the current revision");
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    let rejected = page
        .items
        .iter()
        .find(|item| item.proposal_id == proposal)
        .expect("the rejected proposal is still shown");
    assert_eq!(rejected.review_state, SceneProposalReviewState::Rejected);
    assert!(!rejected.related_use.likely);
    assert!(rejected.related_use.reasons.contains(&"not-approved"));
    let other = page
        .items
        .iter()
        .find(|item| item.proposal_id != proposal)
        .expect("the other proposal");
    assert_eq!(other.review_state, SceneProposalReviewState::Approved);
}

#[test]
fn the_chronicle_state_follows_the_import() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    enable_manual_apply(&db);
    let before = list(&db, fixture.project(), fixture.s1(), None, None);
    assert!(before
        .items
        .iter()
        .all(|item| item.chronicle_state == SceneProposalChronicleState::NotApplied));

    prepare_and_apply_all(&db, &fixture, "scene-proposals-apply");
    let after = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(after.items.len(), 2);
    for item in &after.items {
        assert_eq!(item.chronicle_state, SceneProposalChronicleState::Applied);
        assert_eq!(item.review_state, SceneProposalReviewState::Approved);
        // An import does not change what the revision's own record says about
        // Related Scenes (SRA/1 1.4: the approved non-secret child stays usable).
        assert!(item.related_use.likely, "{:?}", item.related_use);
    }
}

#[test]
fn a_changed_scene_makes_the_source_state_stale() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    patch_scene_content(&db, &fixture, fixture.s1());
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(page.items.len(), 2);
    for item in &page.items {
        assert_eq!(
            item.source_state,
            SceneProposalSourceState::Stale,
            "{item:?}"
        );
        assert!(!item.related_use.likely);
        assert!(
            item.related_use.reasons.contains(&"source-stale"),
            "{:?}",
            item.related_use
        );
    }
}

#[test]
fn an_edited_title_is_a_probable_duplicate_and_the_new_revision_replaces_the_old() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let (proposal, parent) = proposal_titled(&db, "門が開いた");
    let before = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(
        item_titled(&before, "門が開いた").probable_duplicate,
        SceneProposalDuplicateSuspicion::None
    );

    let child = create_native_child(&db, &fixture, &parent, |payload| {
        payload["title"] = json!("門がゆっくり開いた");
    });
    let after = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(after.items.len(), 2);
    let edited = item_titled(&after, "門がゆっくり開いた");
    assert_eq!(edited.proposal_id, proposal);
    assert_eq!(
        edited.revision_id, child,
        "the newest revision is the one shown"
    );
    assert_ne!(edited.revision_id, parent);
    assert!(after.items.iter().all(|item| item.revision_id != parent));
    assert_eq!(
        edited.probable_duplicate,
        SceneProposalDuplicateSuspicion::Probable
    );
    // The untouched proposal is unchanged.
    assert_eq!(
        item_titled(&after, "鐘が鳴った").probable_duplicate,
        SceneProposalDuplicateSuspicion::None
    );
}

#[test]
fn wire_shape_is_camel_case_with_kebab_states() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let page = list(&db, fixture.project(), fixture.s1(), None, Some(1));
    let wire = serde_json::to_value(&page).expect("wire");
    assert!(wire["nextCursor"].is_string());
    assert_eq!(wire["limit"], 1);
    let item = &wire["items"][0];
    for key in [
        "proposalId",
        "runId",
        "revisionId",
        "title",
        "evidence",
        "evidenceTruncated",
        "otherSceneIds",
        "reviewState",
        "sourceState",
        "chronicleState",
        "probableDuplicate",
        "relatedUse",
    ] {
        assert!(item.get(key).is_some(), "missing {key}: {item}");
    }
    assert_eq!(item["reviewState"], "approved");
    assert_eq!(item["runId"], fixture.run_id());
    assert_eq!(item["sourceState"], "fresh");
    assert_eq!(item["chronicleState"], "not-applied");
    assert_eq!(item["probableDuplicate"], "none");
    assert_eq!(item["relatedUse"]["likely"], true);
    assert_eq!(item["evidence"][0]["sceneId"], fixture.s1());
    assert!(item["evidence"][0]["quote"].is_string());
    assert!(item.get("proposalSetId").is_none());
    assert!(item["evidence"][0].get("evidenceRef").is_none());
    // No scene body, only the sealed quotes and ids.
    assert!(item.get("content").is_none() && item.get("body").is_none());
}

#[test]
fn a_scene_page_returns_the_run_of_each_proposal_across_sets() {
    let fixture = Fixture::multi_window();
    let db = fixture.db();
    let (proposal, _) = proposal_titled(&db, "Harbour bell at dusk");
    let (other_proposal, _) = proposal_titled(&db, "Signal fire on the quay");
    // Put one of the scene's two indexed proposals in the other fixture run.
    db.with_conn(|conn| {
        let updated = conn.execute(
            "UPDATE narrative_proposals SET proposal_set_id =
                (SELECT proposal_set_id FROM narrative_proposals WHERE id = ?1)
              WHERE id = ?2",
            [&other_proposal, &proposal],
        )?;
        assert_eq!(updated, 1);
        Ok(())
    })
    .expect("seed a scene page spanning two sets");

    let page = list(&db, fixture.project(), "mw-long-scene", None, None);
    assert_eq!(page.items.len(), 2);
    assert_eq!(
        item_titled(&page, "Harbour bell at dusk").run_id,
        fixture.manifest["runs"]["three"]["runId"]
            .as_str()
            .expect("three-scene run")
    );
    assert_eq!(
        item_titled(&page, "Ledger seals at the gate").run_id,
        fixture.manifest["runs"]["long"]["runId"]
            .as_str()
            .expect("long-scene run")
    );
}

/// Rewrite one Scene's Scope row with `edit` (the Native writer; the marker may
/// go to `unknown` but never back to `legacy-absent`).
fn update_scene_scope(
    db: &Database,
    fixture: &Fixture,
    scene: &str,
    edit: impl FnOnce(&mut Value),
) {
    let current = db
        .with_read_transaction(|conn| read_narrative_scene_scope(conn, fixture.project(), scene))
        .expect("read the Scene Scope");
    let mut scope = json!({
        "schemaVersion": current.binding.schema_version,
        "compatibilityMarker": current.binding.compatibility_marker,
        "queryIdentity": current.binding.query_identity,
        "materialConstraint": current.binding.material_constraint,
        "knowledgeHolder": current.binding.knowledge_holder,
        "audience": current.binding.audience,
    });
    edit(&mut scope);
    let id = Uuid::new_v4().to_string();
    update_narrative_scene_scope(
        db,
        NarrativeSceneScopeUpdatePayload {
            project_id: fixture.project().to_owned(),
            scene_id: scene.to_owned(),
            request_id: format!("scene-proposals-scope-{id}"),
            session_id: "scene-proposals-session".to_owned(),
            event_uid: format!("scene-proposals-scope-{id}-event"),
            base_version: current.binding.version,
            updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            scope: serde_json::from_value(scope).expect("typed Scene Scope"),
        },
    )
    .expect("Native Scene Scope update");
}

fn query_bound(db: &Database, fixture: &Fixture, revision: &str, query_scene: &str) -> String {
    let project = fixture.project().to_owned();
    let revision = revision.to_owned();
    let query_scene = query_scene.to_owned();
    db.with_conn_mut(|conn| {
        let mut tx = grimodex_db::ScopedTransaction::begin(conn)?;
        Ok(
            match read_revision_retrieval_eligibility(&mut tx, &project, &revision, &query_scene)? {
                RevisionEligibilityRead::Unavailable { reason } => format!("{reason:?}"),
                RevisionEligibilityRead::Eligible(_) => "eligible".to_owned(),
            },
        )
    })
    .expect("query-bound eligibility")
}

/// Append a Human decision to the current revision of the first child.
fn decide(db: &Database, fixture: &Fixture, revision: &str, decision: &str, choice: &str) {
    let proposal: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT proposal_id FROM narrative_proposal_revisions WHERE id = ?1",
                [revision],
                |row| row.get(0),
            )?)
        })
        .expect("proposal");
    narrative_extraction_append_human_decision(
        db,
        AppendDecisionPayload {
            run_id: fixture.run_id().to_owned(),
            project_id: fixture.project().to_owned(),
            proposal_id: proposal,
            revision_id: revision.to_owned(),
            decision: decision.to_owned(),
            decision_json: Some(json!({"probableDuplicateChoice": choice})),
            created_by: Some("scene-proposals-test".to_owned()),
        },
    )
    .expect("Human decision");
}

/// The Scope-derived reasons are decided by the same parts as the query-bound
/// admission reader, so each one is compared with what that reader answers for
/// another Scene. The expected values are literals, not `scene_proposal_reason_code`.
#[test]
fn a_scene_with_an_unset_scope_is_scope_unsupported_like_the_query_bound_reader() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    // SRA/1 1.4: the Scope of the evidence Scene is unset (`unknown`).
    update_scene_scope(&db, &fixture, fixture.s1(), |scope| {
        scope["compatibilityMarker"] = json!("unknown");
        let unresolved = json!({"kind":"unresolved","reason":"legacy-axis-unknown"});
        for axis in ["timeline", "worldline", "narrativeLayer"] {
            scope["queryIdentity"][axis] = unresolved.clone();
        }
    });
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(page.items.len(), 2);
    for item in &page.items {
        assert!(!item.related_use.likely, "{:?}", item.related_use);
        assert!(
            item.related_use.reasons.contains(&"scope-unsupported"),
            "{:?}",
            item.related_use
        );
        assert_eq!(
            query_bound(&db, &fixture, &item.revision_id, fixture.s2()),
            "ScopeUnsupported"
        );
    }
}

#[test]
fn an_unresolved_material_constraint_is_scope_unsupported_like_the_query_bound_reader() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    update_scene_scope(&db, &fixture, fixture.s1(), |scope| {
        scope["materialConstraint"]["timeline"] = json!({"kind":"unresolved","reason":"x"});
    });
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(page.items.len(), 2);
    for item in &page.items {
        assert!(!item.related_use.likely);
        assert!(
            item.related_use.reasons.contains(&"scope-unsupported"),
            "{:?}",
            item.related_use
        );
        assert_eq!(
            query_bound(&db, &fixture, &item.revision_id, fixture.s2()),
            "ScopeUnsupported"
        );
    }
}

#[test]
fn a_scene_without_a_scope_row_is_material_authority_unavailable_like_the_query_bound_reader() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    db.with_conn(|conn| {
        let removed = conn.execute(
            "DELETE FROM narrative_scene_scope_bindings WHERE project_id = ?1 AND scene_id = ?2",
            rusqlite::params![fixture.project(), fixture.s1()],
        )?;
        assert_eq!(removed, 1, "the Scope row of the evidence Scene");
        Ok(())
    })
    .expect("remove the Scope row");
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(page.items.len(), 2);
    for item in &page.items {
        assert!(!item.related_use.likely);
        assert_eq!(
            item.related_use.reasons,
            vec!["material-authority-unavailable"]
        );
        assert_eq!(
            query_bound(&db, &fixture, &item.revision_id, fixture.s2()),
            "MaterialAuthorityUnavailable"
        );
    }
}

#[test]
fn a_missing_freshness_row_is_source_unverified_not_stale() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    db.with_conn(|conn| {
        conn.execute("DELETE FROM narrative_consumer_freshness", [])?;
        Ok(())
    })
    .expect("remove the Freshness rows");
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    assert_eq!(page.items.len(), 2);
    for item in &page.items {
        assert_eq!(item.source_state, SceneProposalSourceState::Unknown);
        assert_eq!(item.related_use.reasons, vec!["source-unverified"]);
        assert_eq!(
            query_bound(&db, &fixture, &item.revision_id, fixture.s2()),
            "CanonicalFreshness(CanonicalRowUnavailable)"
        );
    }
}

#[test]
fn held_and_deferred_decisions_show_in_the_review_state_and_reasons() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let revisions = fixture.child_revisions();
    decide(&db, &fixture, &revisions[0], "held", "hold");
    decide(&db, &fixture, &revisions[1], "deferred", "hold");
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    let held = page
        .items
        .iter()
        .find(|item| item.revision_id == revisions[0])
        .expect("held item");
    let deferred = page
        .items
        .iter()
        .find(|item| item.revision_id == revisions[1])
        .expect("deferred item");
    assert_eq!(held.review_state, SceneProposalReviewState::Held);
    assert_eq!(deferred.review_state, SceneProposalReviewState::Deferred);
    for item in [held, deferred] {
        assert!(!item.related_use.likely);
        assert_eq!(item.related_use.reasons, vec!["not-approved"]);
    }
}

#[test]
fn a_revised_proposal_keeps_its_place_between_two_pages() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    let first = list(&db, fixture.project(), fixture.s1(), None, Some(1));
    let seen = first.items[0].clone();
    let cursor = first.next_cursor.clone().expect("a second page");
    // The proposal of the first page is revised after that page was read.
    create_native_child(&db, &fixture, &seen.revision_id, |payload| {
        payload["title"] = json!("改めた題");
    });
    let second = list(&db, fixture.project(), fixture.s1(), Some(&cursor), Some(1));
    assert_eq!(second.items.len(), 1);
    assert_ne!(
        second.items[0].proposal_id, seen.proposal_id,
        "the revised proposal is not returned a second time"
    );
    assert_eq!(second.next_cursor, None);
}

#[test]
fn the_chronicle_state_is_bound_to_the_current_revision() {
    let fixture = Fixture::reviewed_child();
    let db = fixture.db();
    enable_manual_apply(&db);
    prepare_and_apply_all(&db, &fixture, "scene-proposals-apply-bound");
    let (proposal, imported) = proposal_titled(&db, "門が開いた");
    // The product refuses to revise an imported proposal, so the case "the
    // current revision is not the one that was imported" is set up in storage:
    // the proposal points back at its root revision, which was never imported.
    let root: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT r.id FROM narrative_proposal_revisions r
                  WHERE r.proposal_id = ?1 AND r.id <> ?2",
                rusqlite::params![proposal, imported],
                |row| row.get(0),
            )?)
        })
        .expect("the root revision of the proposal");
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE narrative_proposals SET current_revision_id = ?2 WHERE id = ?1",
            rusqlite::params![proposal, root],
        )?;
        Ok(())
    })
    .expect("point the proposal at a revision that was not imported");
    let page = list(&db, fixture.project(), fixture.s1(), None, None);
    let revised = page
        .items
        .iter()
        .find(|item| item.proposal_id == proposal)
        .expect("the proposal with another current revision");
    assert_eq!(revised.revision_id, root);
    assert_eq!(
        revised.chronicle_state,
        SceneProposalChronicleState::NotApplied,
        "only the other revision was imported"
    );
    let other = page
        .items
        .iter()
        .find(|item| item.proposal_id != proposal)
        .expect("the untouched proposal");
    assert_eq!(other.chronicle_state, SceneProposalChronicleState::Applied);

    // A different revision of the same proposal created this matching event.
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE events SET title=?1 WHERE id IN
                (SELECT applied_entity_id FROM narrative_proposal_applications WHERE proposal_id=?2)",
            [revised.title.as_deref().unwrap(), &proposal],
        )?;
        Ok(())
    })
    .expect("match the current title");
    let hints = || {
        let page = list(&db, fixture.project(), fixture.s1(), None, None);
        let revised = page.items.iter().find(|i| i.proposal_id == proposal).unwrap();
        assert_eq!(
            revised.chronicle_state,
            SceneProposalChronicleState::NotApplied
        );
        json!(revised)["existingEvents"].clone()
    };
    assert_eq!(hints(), json!([]));
    set_commit_proposal_set(&db, "scene-proposals-apply-bound", None);
    assert_eq!(hints(), json!([]));
    insert_event(
        &db,
        fixture.project(),
        "peer",
        revised.title.as_deref().unwrap(),
    );
    assert_eq!(
        bundle_hints(&db, &fixture, revised),
        json!([{"eventId":"peer", "reasons":["same-title"]}])
    );
}
