//! The review bundle reads one snapshot. A commit from another connection that
//! lands after the candidates are read must not split `existingEvents` from
//! `application` for the same proposal.

use std::cell::{Cell, RefCell};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use flate2::read::GzDecoder;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::repository::get_run_review_bundle;
use crate::Database;

const MANIFEST: &str = include_str!("../../tests/support/nir1-multi-window-cold.json");
const COLD_DATABASE_GZ: &[u8] = include_bytes!("../../tests/support/nir1-multi-window-cold.db.gz");
const RUN_KEY: &str = "three";
const TITLE: &str = "Signal fire on the quay";

type Hook = Box<dyn FnOnce()>;

thread_local! {
    static AFTER_CANDIDATES: RefCell<Option<Hook>> = const { RefCell::new(None) };
}

/// The bundle read calls this after it has computed the candidates and before it
/// reads each proposal's application. It runs a hook only when a test set one.
pub(super) fn after_candidates_before_application_reads() {
    let hook = AFTER_CANDIDATES.with(|slot| slot.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
}

/// A private, decompressed copy of the multi-window cold fixture, removed on drop.
struct ColdCopy(PathBuf);

impl ColdCopy {
    fn open() -> Self {
        let mut bytes = Vec::new();
        GzDecoder::new(COLD_DATABASE_GZ)
            .read_to_end(&mut bytes)
            .expect("cold fixture bytes");
        let path = std::env::temp_dir().join(format!(
            "grimodex-review-bundle-snapshot-{}.db",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, bytes).expect("private cold fixture copy");
        Self(path)
    }
}

impl Drop for ColdCopy {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm"] {
            let mut name = self.0.clone().into_os_string();
            name.push(suffix);
            let _ = std::fs::remove_file(PathBuf::from(name));
        }
    }
}

fn manifest_proposal(manifest: &Value, title: &str) -> (String, String) {
    let row = manifest["runs"][RUN_KEY]["proposals"]
        .as_array()
        .expect("manifest proposals")
        .iter()
        .find(|row| row["title"] == title)
        .expect("manifest proposal");
    (
        row["proposalId"].as_str().expect("proposal id").to_owned(),
        row["revisionId"].as_str().expect("revision id").to_owned(),
    )
}

fn proposal_row<'a>(bundle: &'a Value, proposal: &str) -> &'a Value {
    bundle["proposals"]
        .as_array()
        .expect("bundle proposals")
        .iter()
        .find(|row| row["proposalId"] == proposal)
        .expect("bundle proposal row")
}

/// Another connection imports `revision` as the event `race-event`, in its own
/// autocommit statements.
fn commit_import_on_another_connection(path: &Path, proposal: &str, revision: &str) {
    let other = Connection::open(path).expect("second connection");
    other
        .execute(
            "INSERT INTO narrative_apply_commits
                (id,project_id,run_id,proposal_set_id,request_id,plan_digest,status,created_at)
             SELECT 'race-commit',s.project_id,s.run_id,s.id,'race-commit','digest','applied','1'
               FROM narrative_proposals p JOIN narrative_proposal_sets s ON s.id=p.proposal_set_id
              WHERE p.id=?1",
            [proposal],
        )
        .expect("commit row");
    other
        .execute(
            "INSERT INTO narrative_proposal_applications
                (id,commit_id,proposal_id,revision_id,applied_entity_kind,applied_entity_id,created_at)
             VALUES ('race-application','race-commit',?1,?2,'event','race-event','1')",
            params![proposal, revision],
        )
        .expect("application row");
    other
        .execute(
            "INSERT INTO narrative_application_contributions
                (id,project_id,application_id,commit_id,proposal_id,revision_id,
                 target_object_identity,field_path,target_state,created_at)
             SELECT 'race-application',project_id,'race-application','race-commit',?1,?2,
                    'race-event','title','unchanged','1'
               FROM narrative_apply_commits WHERE id='race-commit'",
            params![proposal, revision],
        )
        .expect("contribution row");
}

#[test]
fn review_bundle_reads_one_snapshot_when_another_connection_commits_mid_read() {
    let manifest: Value = serde_json::from_str(MANIFEST).expect("manifest");
    let project = manifest["projectId"]
        .as_str()
        .expect("project id")
        .to_owned();
    let run = manifest["runs"][RUN_KEY]["runId"]
        .as_str()
        .expect("run id")
        .to_owned();
    let (proposal, revision) = manifest_proposal(&manifest, TITLE);
    let copy = ColdCopy::open();
    let db = Database::new(&copy.0).expect("open the cold copy");
    db.migrate().expect("migrate the cold copy");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO events (id, project_id, title) VALUES ('race-event', ?1, ?2)",
            params![project, TITLE],
        )?;
        Ok(())
    })
    .expect("seed the candidate event");
    let read = || get_run_review_bundle(&db, run.clone(), project.clone()).expect("review bundle");
    let candidate = json!([{"eventId": "race-event", "reasons": ["same-title"]}]);

    // Before any commit: a candidate, and not applied.
    let before = read();
    let row = proposal_row(&before, &proposal);
    assert_eq!(row["currentRevisionId"], revision.as_str());
    assert_eq!(row["existingEvents"], candidate);
    assert_eq!(row["application"], Value::Null);
    let verdicts: serde_json::Map<String, Value> = before["proposals"]
        .as_array()
        .expect("bundle proposals")
        .iter()
        .map(|row| {
            (
                row["proposalId"].as_str().expect("proposal id").to_owned(),
                row["bulkApproval"].clone(),
            )
        })
        .collect();
    // bulkApproval is judged from the same snapshot; these verdicts are the HEAD
    // reasons, plus candidate-events (h) for the proposal with the same-title
    // candidate. A nested transaction would replace every reason with the
    // unavailable verdict, so this also guards the bulk judgement.
    assert_eq!(
        Value::Object(verdicts),
        json!({
            "303134c6-b892-4efb-8391-b7509372bf9c": {
                "eligible": false,
                "reasons": ["approved", "edited", "r3-significance"]
            },
            "cde5d226-8626-4829-a3af-bbd38ff52f62": {
                "eligible": false,
                "reasons": ["approved", "edited", "r3-significance", "candidate-events"]
            }
        })
    );

    // The other connection commits between the candidate read and the
    // application read of the same bundle.
    let fired = Rc::new(Cell::new(false));
    let (path, hook_fired) = (copy.0.clone(), Rc::clone(&fired));
    let (hook_proposal, hook_revision) = (proposal.clone(), revision.clone());
    AFTER_CANDIDATES.with(|slot| {
        *slot.borrow_mut() = Some(Box::new(move || {
            commit_import_on_another_connection(&path, &hook_proposal, &hook_revision);
            hook_fired.set(true);
        }));
    });
    let racing = read();
    assert!(
        fired.get(),
        "the other connection must commit between the two reads"
    );
    let row = proposal_row(&racing, &proposal);
    assert_eq!(row["existingEvents"], candidate);
    assert_eq!(row["application"], Value::Null);

    // A read after the commit sees the import as applied, with no candidates.
    let after = read();
    let row = proposal_row(&after, &proposal);
    assert_eq!(row["existingEvents"], json!([]));
    assert_ne!(row["application"], Value::Null);
}
