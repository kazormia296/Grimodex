use super::{fixture, tree_create_payload, tree_delete_payload};
use crate::domain_writes::{
    tree_node_create, tree_node_delete, TreeNodeCreatePayload, TreeNodeDeletePayload,
};
use crate::narrative_extraction::change_feed::NarrativeChangeOrigin;
use crate::Database;
use serde_json::Value;

fn create(db: &Database, id: &str, kind: &str, order: &str, parent: Option<&str>) {
    tree_node_create(db, tree_create_payload(id, kind, order, parent)).unwrap();
}

/// フォルダ（シーンとノート入り）を削除し、取り消しで戻した状態を作る。
fn deleted_and_restored() -> (Database, Value) {
    let db = fixture();
    let nodes = [
        ("f", "folder", "z1", None),
        ("s", "scene", "z2", Some("f")),
        ("n", "note", "z3", Some("f")),
    ];
    for (id, kind, order, parent) in nodes {
        create(&db, id, kind, order, parent);
    }
    let deleted = tree_node_delete(&db, tree_delete_payload("f")).unwrap();
    for (id, kind, order, parent) in nodes {
        let restore: TreeNodeCreatePayload = replay_of(
            &deleted,
            NarrativeChangeOrigin::Undo,
            tree_create_payload(id, kind, order, parent),
        );
        tree_node_create(&db, restore).unwrap();
    }
    (db, deleted)
}

fn replay_of<T: Replay>(deleted: &Value, origin: NarrativeChangeOrigin, mut payload: T) -> T {
    let text = |key: &str| Some(deleted[key].as_str().unwrap().to_owned());
    payload.replay(
        origin,
        text("maintenanceTransactionId"),
        text("undoJournalId"),
    );
    payload
}

trait Replay {
    fn replay(
        &mut self,
        origin: NarrativeChangeOrigin,
        tx: Option<String>,
        journal: Option<String>,
    );
}

macro_rules! replay {
    ($payload:ty) => {
        impl Replay for $payload {
            fn replay(
                &mut self,
                origin: NarrativeChangeOrigin,
                tx: Option<String>,
                journal: Option<String>,
            ) {
                self.request_id.push_str("-replay");
                self.event_uid.push_str("-replay");
                self.origin = origin;
                self.original_transaction_id = tx;
                self.undo_journal_id = journal;
            }
        }
    };
}
replay!(TreeNodeCreatePayload);
replay!(TreeNodeDeletePayload);

fn redo(db: &Database, deleted: &Value) -> anyhow::Result<Value> {
    tree_node_delete(
        db,
        replay_of(
            deleted,
            NarrativeChangeOrigin::Redo,
            tree_delete_payload("f"),
        ),
    )
}

fn node_count(db: &Database) -> i64 {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT count(*) FROM tree_nodes WHERE project_id = 'p1'",
            [],
            |row| row.get(0),
        )?)
    })
    .unwrap()
}

fn assert_refused(db: &Database, deleted: &Value, reason: &str) {
    let before = node_count(db);
    let error = redo(db, deleted).unwrap_err().to_string();
    assert_eq!(
        error,
        format!("TREE_DELETE_REDO_CONTENT_ADDED: version conflict: {reason}")
    );
    assert_eq!(node_count(db), before);
}

#[test]
fn redo_deletes_a_restored_subtree_that_gained_nothing() {
    let (db, deleted) = deleted_and_restored();
    let before = node_count(&db);
    let response = redo(&db, &deleted).unwrap();
    assert_eq!(response["deletedIds"].as_array().unwrap().len(), 3);
    assert_eq!(node_count(&db), before - 3);
}

#[test]
fn redo_is_refused_after_a_node_was_added_inside() {
    let (db, deleted) = deleted_and_restored();
    create(&db, "added", "scene", "z4", Some("f"));
    assert_refused(&db, &deleted, "child node");
}

#[test]
fn redo_is_refused_after_a_user_annotation_but_not_an_ai_one() {
    let annotate = |db: &Database, role: &str| {
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO post_effect_annotations
                   (id, project_id, scene_id, category, content, author_role)
                 VALUES (?1, 'p1', 's', 'review', 'text', ?2)",
                [format!("a-{role}"), role.to_owned()],
            )?;
            Ok(())
        })
        .unwrap();
    };
    let (db, deleted) = deleted_and_restored();
    annotate(&db, "user");
    assert_refused(&db, &deleted, "annotation reply");

    let (db, deleted) = deleted_and_restored();
    annotate(&db, "ai");
    redo(&db, &deleted).unwrap();
}
