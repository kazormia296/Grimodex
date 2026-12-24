use grimodex_db::narrative_extraction::change_feed::{narrative_object_key, NarrativeChangeOrigin};
use grimodex_db::project_snapshots::{
    apply_project_snapshot_restore, create_project_snapshot, project_snapshot_restore_context,
    ApplyProjectSnapshotRestorePayload, CreateProjectSnapshotPayload, RawRow, RestoreScope,
    RestoreScope::{Body, Codex, Snippet},
    SnapshotInsertMode, SnapshotInsertPlan, SnapshotRestoreTable,
};
use grimodex_db::revision_writes::{create_revision, CreateRevisionRequest, RevisionSnapshotType};
use grimodex_db::scene_body::{save_scene_body_bundle, SaveSceneBodyBundlePayload};
use grimodex_db::{agent_writes, domain_writes, snippet_writes, Database};
use rusqlite::{types::FromSql, Params};
use serde_json::{from_value, json, Value};

const TREE: &str = "tree_nodes";
const ENTRY: &str = "codex_entries";
const SNIP: &str = "snippets";

fn sql(db: &Database, statement: &str, args: impl Params) {
    db.with_conn(|c| Ok(c.execute(statement, args)?)).unwrap();
}

fn get<T: FromSql>(db: &Database, statement: &str, args: impl Params) -> T {
    db.with_conn(|c| Ok(c.query_row(statement, args, |r| r.get(0))?))
        .unwrap()
}

fn rows(db: &Database, statement: &str) -> Vec<RawRow> {
    db.execute(statement, &[], "all").unwrap()
}

fn database() -> Database {
    let db = Database::new(std::path::Path::new(":memory:")).unwrap();
    db.migrate().unwrap();
    sql(
        &db,
        "INSERT INTO projects(id,title) VALUES ('p','Project')",
        [],
    );
    sql(
        &db,
        "INSERT INTO narrative_semantic_epochs(id,project_id,epoch_number,reason,created_at)
              VALUES ('epoch','p',0,'initial','2026-08-23T00:00:00Z')",
        [],
    );
    sql(
        &db,
        "INSERT INTO chat_sessions(id,project_id,title) VALUES ('session','p','Local session')",
        [],
    );
    db
}

fn version(db: &Database, table: &str, id: &str) -> i64 {
    get(db, &format!("SELECT version FROM {table} WHERE id=?"), [id])
}

fn tail(db: &Database) -> i64 {
    get(
        db,
        "SELECT coalesce(max(sequence),0) FROM change_events WHERE project_id='p'",
        [],
    )
}

fn terms(db: &Database, table: &str, key: Value) -> [i64; 4] {
    let kinds = match table {
        TREE => "'tree_node','tree_batch'",
        ENTRY => "'codex_entry'",
        SNIP => "'snippet'",
        _ => unreachable!(),
    };
    let head = get(
        db,
        "SELECT coalesce(max(coalesce(h.after_version,e.before_version)),0)
             FROM narrative_change_object_heads h JOIN narrative_change_events e ON e.id=h.event_id
             WHERE h.project_id='p' AND e.object_key_json=?",
        [key.to_string()],
    );
    let live = get(
        db,
        &format!("SELECT coalesce(max(version),0) FROM {table} WHERE project_id='p'"),
        [],
    );
    let journal = get(
        db,
        &format!(
            "SELECT coalesce(max(max(base_version+1,result_version)),0)
            FROM undo_journal WHERE project_id='p' AND entity_kind IN ({kinds})"
        ),
        [],
    );
    [head, tail(db), live, journal]
}

fn snapshot(db: &Database) {
    let mut version_ids = vec![];
    let mut capture = |table: &str, key: &str, kind: &str| {
        let columns = rows(db, &format!("PRAGMA table_info(project_snapshot_{table})"));
        let mut records = rows(db, &format!("SELECT * FROM {table} WHERE project_id='p'"));
        for row in &mut records {
            let id = row.remove("id").unwrap();
            let entity = row.get("node_type").cloned().unwrap_or(json!(kind));
            if entity != "folder" {
                let revision = create_revision(
                    db,
                    CreateRevisionRequest {
                        project_id: "p".into(),
                        entity_type: from_value(entity).unwrap(),
                        entity_id: id.as_str().unwrap().into(),
                        content: row["content"].as_str().unwrap().into(),
                        snapshot_type: RevisionSnapshotType::Manual,
                    },
                )
                .unwrap();
                row.insert("body_version_id".into(), json!(revision.id));
                version_ids.push(revision.id);
            }
            row.insert(key.into(), id);
            row.insert("snapshot_id".into(), json!("S"));
            row.retain(|name, _| columns.iter().any(|col| col["name"] == *name));
        }
        records
    };
    create_project_snapshot(
        db,
        CreateProjectSnapshotPayload {
            project_id: "p".into(),
            snapshot_id: "S".into(),
            name: "Snapshot".into(),
            description: None,
            created_at: "2026-08-23T00:00:00Z".into(),
            tree_rows: capture(TREE, "node_id", ""),
            codex_rows: capture(ENTRY, "entry_id", "codex_entry"),
            snippet_rows: capture(SNIP, "snippet_id", "snippet"),
            version_ids,
        },
    )
    .unwrap();
}

fn restore(db: &Database, scopes: &[RestoreScope]) -> anyhow::Result<bool> {
    restore_request(db, scopes, uuid::Uuid::new_v4().to_string())
}

fn restore_request(
    db: &Database,
    scopes: &[RestoreScope],
    request_id: String,
) -> anyhow::Result<bool> {
    restore_named(db, scopes, request_id, "S")
}

fn restore_named(
    db: &Database,
    scopes: &[RestoreScope],
    request_id: String,
    snapshot_id: &str,
) -> anyhow::Result<bool> {
    let ctx = project_snapshot_restore_context(db, "p".into(), snapshot_id.into(), scopes.to_vec())?;
    let mut inserts = vec![];
    for (scope, table, key, records, defaults) in [
        (
            Body,
            SnapshotRestoreTable::TreeNodes,
            "node_id",
            ctx.tree_rows,
            json!({"placed_beat_preview":null,"unplaced_beat_preview":null}),
        ),
        (
            Codex,
            SnapshotRestoreTable::CodexEntries,
            "entry_id",
            ctx.codex_rows,
            json!({"tags_cache":null,"source_chat_message_id":null}),
        ),
        (
            Snippet,
            SnapshotRestoreTable::Snippets,
            "snippet_id",
            ctx.snippet_rows,
            json!({"tags_cache":null,"content_source":null,"usage_count":0,"version":0}),
        ),
    ] {
        if !scopes.contains(&scope) {
            continue;
        }
        for mut row in records {
            row.remove("snapshot_id");
            let id = row.remove(key).unwrap();
            let body = row.remove("body_version_id").unwrap();
            let content = if body.is_null() {
                "{}"
            } else {
                &ctx.content_rows
                    .iter()
                    .find(|r| body == r.id)
                    .unwrap()
                    .content
            };
            row.insert("id".into(), id);
            row.insert("project_id".into(), json!("p"));
            row.insert("content".into(), json!(content));
            row.extend(defaults.as_object().unwrap().clone());
            inserts.push(SnapshotInsertPlan {
                table,
                row,
                mode: SnapshotInsertMode::Insert,
            });
        }
    }
    for aux in ctx.aux_rows {
        let payload: Value = serde_json::from_str(&aux.payload_json)?;
        for row in payload["rows"].as_array().unwrap() {
            let table = from_value(json!(aux.scope))?;
            let mode = if table == SnapshotRestoreTable::CodexTypes {
                SnapshotInsertMode::Replace
            } else {
                SnapshotInsertMode::Insert
            };
            inserts.push(SnapshotInsertPlan {
                table,
                row: row.as_object().unwrap().clone(),
                mode,
            });
        }
    }
    Ok(apply_project_snapshot_restore(
        db,
        ApplyProjectSnapshotRestorePayload {
            request_id,
            session_id: "session".into(),
            project_id: "p".into(),
            snapshot_id: snapshot_id.into(),
            scopes: scopes.to_vec(),
            inserts,
        },
    )?
    .no_op)
}

fn doc(text: &str) -> String {
    json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]})
        .to_string()
}

fn body_payload(id: &str, base: i64, text: &str) -> SaveSceneBodyBundlePayload {
    let request_id = uuid::Uuid::new_v4().to_string();
    SaveSceneBodyBundlePayload {
        scene_id: id.into(),
        project_id: "p".into(),
        event_uid: format!("uid-{request_id}"),
        request_id,
        session_id: "session".into(),
        origin: NarrativeChangeOrigin::Human,
        timelapse_steps: None,
        timelapse_doc_step_coverage: None,
        include_sidecars: false,
        base_version: Some(base),
        updated_at: "2026-11-22T00:00:00Z".into(),
        content_json: doc(text),
        char_count: text.chars().count() as i64,
        placed_beat_preview: None,
        unplaced_beats_doc: "[]".into(),
        unplaced_beat_preview: None,
        authorship_spans: vec![],
        foreshadow_setups: vec![],
        foreshadow_payoffs: vec![],
        foreshadow_base_versions: Default::default(),
        annotation_anchors: vec![],
        beat_mentions: vec![],
        beat_pov_overrides: vec![],
        doc_content_size: 2 + text.chars().count() as i64,
    }
}

fn save_body(db: &Database, id: &str, base: i64, text: &str) -> anyhow::Result<()> {
    save_scene_body_bundle(db, body_payload(id, base, text)).map(|_| ())
}

#[test]
fn restored_scene_body_rejects_base_from_before_restore() {
    let db = database();
    sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type,content,char_count) VALUES ('t1','p','scene',?,1)", [doc("A")]);
    assert_eq!(version(&db, TREE, "t1"), 0);
    snapshot(&db);
    assert_eq!(get::<String>(&db,"SELECT content FROM content_versions v JOIN project_snapshot_tree_nodes s ON s.body_version_id=v.id WHERE node_id='t1'",[]),doc("A"));
    let base = version(&db, TREE, "t1");
    let current = || {
        (
            version(&db, TREE, "t1"),
            get::<String>(&db, "SELECT content FROM tree_nodes WHERE id='t1'", []),
        )
    };
    save_body(&db, "t1", 0, "B").unwrap();
    assert_eq!(current(), (1, doc("B")));
    save_body(&db, "t1", 1, "C").unwrap();
    assert_eq!(current(), (2, doc("C")));
    let bounds = terms(&db, TREE, narrative_object_key("scene", "t1"));
    restore(&db, &[Body]).unwrap();
    let restored = current();
    assert_eq!(restored.1, doc("A"));
    let result = save_body(&db, "t1", base, "D");
    assert_eq!(current(), restored, "save outcome: {result:?}");
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("scene content conflict"));
    assert_eq!(restored.0, bounds.into_iter().max().unwrap() + 1);
}

fn context() -> Value {
    let req = uuid::Uuid::new_v4().to_string();
    json!({"projectId":"p", "sessionId":"session", "requestId":req, "eventUid":format!("uid-{req}"),
        "origin":"human", "authorityRoute":"human-direct", "caller":"human-ui",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"],
        "writesAuthorityProtectedField":false})
}

fn undo(db: &Database, journal: &str) -> anyhow::Result<Value> {
    agent_writes::agent_undo_journal_impl(
        db,
        from_value(json!({
            "requestId":uuid::Uuid::new_v4().to_string(),"projectId":"p","sessionId":"session",
            "journalId":journal,"direction":"undo","authorityRoute":"history-replay","origin":"undo",
            "caller":"undo-redo-command","controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"]
        }))?,
    )
}

fn entry(db: &Database, id: &str) {
    sql(
        db,
        "INSERT INTO codex_entries(id,project_id,name,summary) VALUES (?1,'p',?1,'A')",
        [id],
    );
}

fn snippet(db: &Database, id: &str, v: i64) {
    sql(
        db,
        "INSERT INTO snippets(id,project_id,title,version) VALUES (?,'p','A',?)",
        (id, v),
    );
}

fn create_entry(db: &Database, id: &str) {
    let ctx = context();
    agent_writes::renderer_codex_create_wire_impl(db, from_value(json!({
        "requestId":ctx["requestId"],"projectId":"p","sessionId":"session","surface":"manual",
        "entryId":id,"typeSlug":"character","name":id,"summary":"A","content":"{}","authorshipSpans":[]
    })).unwrap(),from_value(ctx).unwrap()).unwrap();
    assert_eq!(version(db, ENTRY, id), 1);
}

fn delete_entry(db: &Database, id: &str) -> String {
    let deleted = agent_writes::agent_codex_delete_impl(db, from_value(json!({
        "projectId":"p","sessionId":"session","surface":"codex-editor","entryId":id,"baseVersion":version(db,ENTRY,id)
    })).unwrap()).unwrap();
    deleted["undoJournalId"].as_str().unwrap().into()
}

fn create_snippet(db: &Database, id: &str) -> String {
    let mut payload = context();
    payload["snippetId"] = json!(id);
    payload["title"] = json!("A");
    payload["content"] = json!("{}");
    payload["canonicalPayload"] = json!({"title":"A"});
    let created = snippet_writes::create(db, from_value(payload).unwrap()).unwrap();
    assert_eq!(version(db, SNIP, id), 1);
    created["undoJournalId"].as_str().unwrap().into()
}

fn node(db: &Database, id: &str, kind: &str, v: i64) {
    sql(
        db,
        "INSERT INTO tree_nodes(id,project_id,node_type,title,version) VALUES (?,'p',?,'A',?)",
        (id, kind, v),
    );
}

fn create_scene(db: &Database, id: &str) {
    domain_writes::tree_node_create(
        db,
        from_value(json!({
            "projectId":"p","id":id,"sessionId":"session","requestId":format!("create-{id}"),
            "eventUid":format!("uid-create-{id}"),"origin":"human","nodeType":"scene",
            "title":"A","sortOrder":"a0"
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(version(db, TREE, id), 0);
}

fn rename(db: &Database, id: &str, base: i64, title: &str) -> anyhow::Result<Value> {
    let req = uuid::Uuid::new_v4().to_string();
    domain_writes::tree_node_patch(
        db,
        from_value(json!({
            "projectId":"p","sessionId":"session","requestId":req,"eventUid":format!("uid-{req}"),
            "nodeId":id,"origin":"human","patch":{"title":title},"baseVersion":base,
            "bumpVersion":true,"updatedAt":"2026-11-22T00:00:00Z"
        }))?,
    )
}

fn codex_payload(id: &str, base: i64, text: &str) -> Value {
    json!({"projectId":"p", "sessionId":"session", "surface":"codex-editor", "entryId":id,
        "baseVersion":base, "summary":text, "name":null, "content":null, "aliases":null,
        "model":null, "chatMessageId":null, "traceId":null, "authorshipSpans":null, "authorshipSpanLanes":null})
}

fn edit(db: &Database, id: &str, base: i64, text: &str) -> anyhow::Result<Value> {
    agent_writes::renderer_codex_update_wire_impl(
        db,
        from_value::<agent_writes::RendererCodexUpdateWire>(codex_payload(id, base, text))?,
        from_value(context())?,
    )
}

fn save_snippet(db: &Database, id: &str, base: i64, title: &str) -> anyhow::Result<Value> {
    let mut payload = context();
    payload["snippetId"] = json!(id);
    payload["title"] = json!(title);
    payload["baseVersion"] = json!(base);
    payload["canonicalPayload"] = json!({"fields":["title"]});
    snippet_writes::update(db, from_value(payload)?)
}

fn events(db: &Database) -> i64 {
    get(db, "SELECT count(*) FROM change_events", [])
}

fn markers(db: &Database) -> i64 {
    get(db,"SELECT count(*) FROM narrative_change_events WHERE json_extract(structural_impact_json,'$.event')='project-restored'",[])
}

fn stamp(db: &Database, table: &str, id: &str) -> (i64, String) {
    (
        version(db, table, id),
        get(
            db,
            &format!("SELECT updated_at FROM {table} WHERE id=?"),
            [id],
        ),
    )
}

fn later(after: &str, before: &str) {
    let instant = |s: &str| {
        chrono::DateTime::parse_from_rfc3339(s)
            .map(|dt| dt.naive_utc())
            .or_else(|_| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f"))
            .unwrap()
    };
    assert!(
        instant(after) > instant(before),
        "{after} must follow {before}"
    );
}

fn absent(db: &Database, table: &str, id: &str) {
    assert_eq!(
        get::<i64>(
            db,
            &format!("SELECT count(*) FROM {table} WHERE id=?"),
            [id]
        ),
        0
    );
}

fn conflict(result: anyhow::Result<Value>) {
    let error = result.unwrap_err();
    assert!(error.to_string().contains("version conflict"), "{error:#}");
}

#[test]
fn restored_codex_entry_rejects_base_from_before_restore() {
    let db = database();
    entry(&db, "E");
    let base = version(&db, ENTRY, "E");
    assert_eq!(base, 0);
    snapshot(&db);
    edit(&db, "E", 0, "B").unwrap();
    edit(&db, "E", 1, "C").unwrap();
    assert_eq!(version(&db, ENTRY, "E"), 2);
    restore(&db, &[Codex]).unwrap();
    let current = || {
        (
            version(&db, ENTRY, "E"),
            get::<String>(&db, "SELECT summary FROM codex_entries WHERE id='E'", []),
        )
    };
    let restored = current();
    assert_eq!(restored.1, "A");
    let result = edit(&db, "E", base, "D");
    assert_eq!(current(), restored, "save succeeded: {}", result.is_ok());
    conflict(result);
    assert!(restored.0 > 2);
}

#[test]
fn restored_snippet_rejects_base_from_before_restore() {
    let db = database();
    snippet(&db, "N", 0);
    let base = version(&db, SNIP, "N");
    assert_eq!(base, 0);
    snapshot(&db);
    save_snippet(&db, "N", 0, "B").unwrap();
    save_snippet(&db, "N", 1, "C").unwrap();
    assert_eq!(version(&db, SNIP, "N"), 2);
    restore(&db, &[Snippet]).unwrap();
    let current = || {
        (
            version(&db, SNIP, "N"),
            get::<String>(&db, "SELECT title FROM snippets WHERE id='N'", []),
        )
    };
    let restored = current();
    assert_eq!(restored.1, "A");
    let result = save_snippet(&db, "N", base, "D");
    assert_eq!(current(), restored, "save succeeded: {}", result.is_ok());
    conflict(result);
    assert!(restored.0 > 2);
}

#[test]
fn saving_a_reread_snippet_after_restore_advances_its_version_once() {
    let db = database();
    snippet(&db, "N", 0);
    snapshot(&db);
    save_snippet(&db, "N", 0, "B").unwrap();
    let before = version(&db, SNIP, "N");
    assert!(!restore(&db, &[Snippet]).unwrap());
    let restored = version(&db, SNIP, "N");
    assert!(restored > before);
    assert_eq!(
        get::<String>(&db, "SELECT title FROM snippets WHERE id='N'", []),
        "A"
    );
    save_snippet(&db, "N", restored, "C").unwrap();
    assert_eq!(version(&db, SNIP, "N"), restored + 1);
    assert_eq!(
        get::<String>(&db, "SELECT title FROM snippets WHERE id='N'", []),
        "C"
    );
}

#[test]
fn restored_scene_structure_rejects_base_from_before_restore() {
    let db = database();
    let nodes = ["scene", "note", "folder"];
    for id in nodes {
        node(&db, id, id, 0);
    }
    snapshot(&db);
    for id in nodes {
        rename(&db, id, 0, "B").unwrap();
        rename(&db, id, 1, "C").unwrap();
        assert_eq!(version(&db, TREE, id), 2);
    }
    restore(&db, &[Body]).unwrap();
    for id in nodes {
        let err = rename(&db, id, 0, "D").unwrap_err();
        assert!(
            err.to_string().contains("TREE_NODE_VERSION_MISMATCH"),
            "{err:#}"
        );
        assert_eq!(
            get::<String>(&db, "SELECT title FROM tree_nodes WHERE id=?", [id]),
            "A"
        );
        assert!(version(&db, TREE, id) > 2);
    }
}

fn entry_head(db: &Database, id: &str) -> Vec<RawRow> {
    db.execute("SELECT h.* FROM narrative_change_object_heads h JOIN narrative_change_events e ON h.event_id=e.id
                WHERE json_extract(e.object_key_json,'$.entryId')=?",&[json!(id)],"all").unwrap()
}

#[test]
fn changed_rows_advance_and_unchanged_rows_keep_their_version() {
    let db = database();
    create_entry(&db, "A");
    entry(&db, "U");
    snippet(&db, "K", 0);
    node(&db, "t1", "scene", 0);
    snapshot(&db);
    let unchanged = || [(ENTRY, "U"), (SNIP, "K"), (TREE, "t1")].map(|(t, id)| stamp(&db, t, id));
    let original = unchanged();
    assert!(original.iter().all(|s| s.0 == 0));
    assert!(entry_head(&db, "U").is_empty());
    let summary = || get::<String>(&db, "SELECT summary FROM codex_entries WHERE id='A'", []);
    let captured = summary();
    edit(&db, "A", 1, "B").unwrap();
    let before = stamp(&db, ENTRY, "A");
    let head = entry_head(&db, "A");
    assert_eq!(head[0]["after_version"], 2);
    restore(&db, &[Codex, Snippet, Body]).unwrap();
    assert_eq!(summary(), captured);
    assert_eq!(entry_head(&db, "A"), head);
    assert_eq!(unchanged(), original);
    let after = stamp(&db, ENTRY, "A");
    assert!(after.0 > 2);
    later(&after.1, &before.1);
}

fn pov_fixture(keep_parent: bool, other_character: bool) -> Database {
    let db = database();
    if other_character {
        entry(&db, "E4");
    }
    if keep_parent {
        entry(&db, "E3");
    }
    snapshot(&db);
    if !keep_parent {
        entry(&db, "E3");
    }
    if other_character {
        create_scene(&db, "t3");
        domain_writes::tree_node_patch(&db,from_value(json!({
            "projectId":"p","sessionId":"session","requestId":"set-pov","eventUid":"uid-set-pov",
            "nodeId":"t3","origin":"human","patch":{"povCharacterId":"E3"},"baseVersion":0,
            "bumpVersion":true,"updatedAt":"2026-11-22T00:00:00Z"
        })).unwrap()).unwrap();
    } else {
        node(&db, "t3", "scene", 1);
        sql(
            &db,
            "UPDATE tree_nodes SET pov_character_id='E3' WHERE id='t3'",
            [],
        );
    }
    node(&db, "t4", "scene", 1);
    assert_eq!(version(&db, TREE, "t3"), 1);
    assert_eq!(pov(&db).as_deref(), Some("E3"));
    db
}

fn pov(db: &Database) -> Option<String> {
    get(
        db,
        "SELECT pov_character_id FROM tree_nodes WHERE id='t3'",
        [],
    )
}

#[test]
fn partially_restored_rows_whose_reference_is_cleared_advance_and_unchanged_rows_stay() {
    let db = database();
    snapshot(&db);
    node(&db, "t2", "scene", 3);
    for (id, v) in [("N", 3), ("M", 2), ("K", 200)] {
        snippet(&db, id, v);
    }
    sql(&db, "UPDATE snippets SET scene_id='t2' WHERE id='N'", []);
    let before = stamp(&db, SNIP, "N");
    let stable = || ["M", "K"].map(|id| stamp(&db, SNIP, id));
    let original = stable();
    assert_eq!(
        terms(&db, SNIP, narrative_object_key("snippet", "N")),
        [0, 0, 200, 0]
    );
    restore(&db, &[Body]).unwrap();
    absent(&db, TREE, "t2");
    assert_eq!(
        get::<Option<String>>(&db, "SELECT scene_id FROM snippets WHERE id='N'", []),
        None
    );
    assert_eq!(stable(), original);
    let after = stamp(&db, SNIP, "N");
    assert_eq!(after.0, 201);
    later(&after.1, &before.1);
}

#[test]
fn partially_restored_rows_whose_reference_is_cleared_advance_and_unchanged_rows_stay_codex() {
    for keep in [true, false] {
        let db = pov_fixture(keep, false);
        let before = stamp(&db, TREE, "t3");
        let other = stamp(&db, TREE, "t4");
        assert_eq!(
            terms(&db, TREE, narrative_object_key("scene", "t3")),
            [0, 0, 1, 0]
        );
        restore(&db, &[Codex]).unwrap();
        assert_eq!(stamp(&db, TREE, "t4"), other);
        let after = stamp(&db, TREE, "t3");
        if keep {
            assert_eq!(pov(&db).as_deref(), Some("E3"));
            assert_eq!(after, before);
        } else {
            assert_eq!(pov(&db), None);
            assert_eq!(after.0, 2);
            later(&after.1, &before.1);
        }
    }
}

#[test]
fn restore_keeps_the_record_judgement_and_advances_only_rewritten_rows_unchanged() {
    let db = database();
    entry(&db, "U1");
    snippet(&db, "K1", 0);
    snapshot(&db);
    let state = || (stamp(&db, ENTRY, "U1"), stamp(&db, SNIP, "K1"), events(&db));
    let before = state();
    assert!(restore(&db, &[Codex, Snippet]).unwrap());
    assert_eq!(state(), before);
    edit(&db, "U1", 0, "B").unwrap();
}

#[test]
fn restore_keeps_the_record_judgement_and_advances_only_rewritten_rows() {
    let db = database();
    create_entry(&db, "A");
    snapshot(&db);
    edit(&db, "A", 1, "B").unwrap();
    assert_eq!(entry_head(&db, "A")[0]["after_version"], 2);
    let before = stamp(&db, ENTRY, "A");
    let count = markers(&db);
    assert!(!restore(&db, &[Codex]).unwrap());
    let after = stamp(&db, ENTRY, "A");
    assert_eq!(markers(&db), count + 1);
    assert!(after.0 > 2);
    later(&after.1, &before.1);
    conflict(edit(&db, "A", 2, "old"));
    edit(&db, "A", after.0, "new").unwrap();
    assert_eq!(entry_head(&db, "A")[0]["after_version"], after.0 + 1);
}

#[test]
fn restore_keeps_the_record_judgement_and_advances_only_rewritten_rows_scene_scope() {
    let db = database();
    node(&db, "t1", "scene", 0);
    snippet(&db, "K1", 0);
    snapshot(&db);
    let stable = || (stamp(&db, TREE, "t1"), stamp(&db, SNIP, "K1"), markers(&db));
    let original = stable();
    let count = events(&db);
    assert!(!restore_request(&db, &[Body, Snippet], "scene-scope-restore".into()).unwrap());
    assert_eq!(stable(), original);
    assert_eq!(events(&db), count + 1);
    assert_eq!(get::<i64>(&db,"SELECT count(*) FROM narrative_change_events e JOIN narrative_change_transactions t ON e.transaction_id=t.id
         WHERE t.request_id='scene-scope-restore' AND json_extract(e.object_key_json,'$.kind')='scene-scope'",[]),1);
}

fn delete_node(db: &Database, id: &str) {
    domain_writes::tree_node_delete(
        db,
        from_value(json!({
            "projectId":"p","sessionId":"session","requestId":format!("delete-{id}"),
            "eventUid":format!("uid-delete-{id}"),"origin":"human","nodeId":id
        }))
        .unwrap(),
    )
    .unwrap();
}

fn scope_version(db: &Database) -> i64 {
    get(
        db,
        "SELECT version FROM narrative_scene_scope_bindings WHERE scene_id='s'",
        [],
    )
}

fn save_scope(db: &Database, base: i64) -> anyhow::Result<Value> {
    write_scope(db, base, "unknown")
}

fn write_scope(db: &Database, base: i64, marker: &str) -> anyhow::Result<Value> {
    use grimodex_db::narrative_extraction::{
        read_narrative_scene_scope, update_narrative_scene_scope, NarrativeSceneScopeUpdatePayload,
        NarrativeSceneScopeUpdateV1,
    };
    let b = db.with_conn(|c| Ok(read_narrative_scene_scope(c, "p", "s")?.binding))?;
    update_narrative_scene_scope(db, NarrativeSceneScopeUpdatePayload {
        project_id: "p".into(),
        scene_id: "s".into(),
        session_id: "session".into(),
        request_id: uuid::Uuid::new_v4().to_string(),
        event_uid: uuid::Uuid::new_v4().to_string(),
        base_version: base,
        updated_at: chrono::Utc::now().to_rfc3339(),
        scope: NarrativeSceneScopeUpdateV1 {
            schema_version: 1,
            compatibility_marker: from_value(json!(marker))?,
            query_identity: b.query_identity,
            material_constraint: b.material_constraint,
            knowledge_holder: b.knowledge_holder,
            audience: b.audience,
        },
    })
}

#[test]
fn recreate_scope_on_body_restore_rejects_the_previous_binding() -> anyhow::Result<()> {
    let db = database();
    create_scene(&db, "s");
    assert_eq!(scope_version(&db), 1);
    snapshot(&db);
    restore(&db, &[Body])?;
    let before = scope_version(&db);
    restore(&db, &[Body])?;
    assert!(scope_version(&db) > before);
    assert!(save_scope(&db, before)
        .unwrap_err()
        .to_string()
        .contains("NEX_SCENE_SCOPE_VERSION_MISMATCH"));
    Ok(())
}

fn scene_after_restore() -> anyhow::Result<(Database, Value)> {
    let db = database();
    create_project_snapshot(&db, CreateProjectSnapshotPayload {
        project_id: "p".into(), snapshot_id: "empty".into(), name: "Empty".into(),
        description: None, created_at: "2026-08-23T00:00:00Z".into(), tree_rows: vec![],
        codex_rows: vec![], snippet_rows: vec![], version_ids: vec![],
    })?;
    create_scene(&db, "s");
    for base in 0..3 {
        save_body(&db, "s", base, &format!("body {base}"))?;
    }
    snapshot(&db);
    let receipt = domain_writes::tree_node_delete(&db, from_value(json!({
        "projectId":"p","sessionId":"session","requestId":"delete-s",
        "eventUid":"uid-delete-s","origin":"human","nodeId":"s"
    }))?)?;
    restore(&db, &[Body])?;
    Ok((db, receipt))
}

fn undo_scene(db: &Database, receipt: &Value) -> anyhow::Result<i64> {
    let request = uuid::Uuid::new_v4().to_string();
    let reply = domain_writes::tree_node_create(db, from_value(json!({
        "projectId":"p","sessionId":"session","requestId":request,"eventUid":format!("uid-{request}"),
        "origin":"undo","originalTransactionId":receipt["maintenanceTransactionId"],
        "undoJournalId":receipt["undoJournalId"],"id":"s","nodeType":"scene",
        "title":"A","sortOrder":"a0","content":doc("body 2")
    }))?)?;
    assert_eq!(reply["version"], version(db, TREE, "s"));
    Ok(reply["version"].as_i64().unwrap())
}

#[test]
fn recreate_scene_respects_the_restore_boundary() -> anyhow::Result<()> {
    let (db, receipt) = scene_after_restore()?;
    let scene = version(&db, TREE, "s");
    let scope = scope_version(&db);
    restore_named(&db, &[Body], "restore-empty".into(), "empty")?;
    let error = undo_scene(&db, &receipt).unwrap_err();
    assert!(error
        .to_string()
        .contains("NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE"));
    assert!(save_body(&db, "s", scene, "other").is_err());
    assert!(save_scope(&db, scope).is_err());
    absent(&db, TREE, "s");
    assert!(rows(&db, "SELECT * FROM narrative_scene_scope_bindings").is_empty());
    Ok(())
}

fn delete_scene(db: &Database) -> anyhow::Result<Value> {
    domain_writes::tree_node_delete(db, from_value(json!({
        "projectId":"p","sessionId":"session","requestId":"delete-again",
        "eventUid":"uid-delete-again","origin":"human","nodeId":"s"
    }))?)
}

#[test]
fn recreate_scene_after_restore_rejects_the_other_window() -> anyhow::Result<()> {
    let (db, _) = scene_after_restore()?;
    let stale = version(&db, TREE, "s");
    let scope = scope_version(&db);
    let receipt = delete_scene(&db)?;
    let recreated = undo_scene(&db, &receipt)?;
    for base in recreated..stale.max(recreated + 1) {
        save_body(&db, "s", base, &format!("saved {base}"))?;
    }
    let saved = || rows(&db, "SELECT version,content FROM tree_nodes WHERE id='s'");
    let before = saved();
    let result = save_body(&db, "s", stale, "other");
    assert!(recreated > stale, "{recreated} <= {stale}; save: {result:?}");
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("scene content conflict"));
    assert_eq!(saved(), before);
    assert!(scope_version(&db) > scope);
    assert!(save_scope(&db, scope)
        .unwrap_err()
        .to_string()
        .contains("NEX_SCENE_SCOPE_VERSION_MISMATCH"));
    Ok(())
}

#[test]
fn recreate_scope_advances_on_every_undo_after_repeated_body_restores() -> anyhow::Result<()> {
    let db = database();
    create_scene(&db, "s");
    save_body(&db, "s", 0, "body 2")?;
    snapshot(&db);
    for _ in 0..4 {
        restore(&db, &[Body])?;
    }
    let mut previous = scope_version(&db);
    let receipt = delete_scene(&db)?;
    for index in 0..3 {
        undo_scene(&db, &receipt)?;
        assert!(scope_version(&db) > previous);
        previous = scope_version(&db);
        domain_writes::tree_node_delete(
            &db,
            from_value(json!({
                "projectId":"p", "sessionId":"session", "nodeId":"s", "origin":"redo",
                "requestId":format!("redo-{index}"), "eventUid":format!("uid-redo-{index}"),
                "originalTransactionId":receipt["maintenanceTransactionId"],
                "undoJournalId":receipt["undoJournalId"]
            }))?,
        )?;
    }
    restore(&db, &[Body])?;
    assert!(scope_version(&db) > previous);
    Ok(())
}

#[test]
fn recreate_scope_after_two_restores_rejects_the_other_window() -> anyhow::Result<()> {
    let (db, _) = scene_after_restore()?;
    save_scope(&db, scope_version(&db))?;
    let stale = scope_version(&db);
    restore_named(&db, &[Body], "restore-empty".into(), "empty")?;
    restore(&db, &[Body])?;
    let recreated = scope_version(&db);
    for base in recreated..stale.max(recreated + 1) {
        write_scope(&db, base, "explicit")?;
    }
    let saved = || rows(&db, "SELECT * FROM narrative_scene_scope_bindings WHERE scene_id='s'");
    let before = saved();
    assert_eq!(before[0]["compatibility_marker"], "explicit");
    let result = save_scope(&db, stale);
    assert!(recreated > stale, "{recreated} <= {stale}; save: {result:?}");
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("NEX_SCENE_SCOPE_VERSION_MISMATCH"));
    assert_eq!(saved(), before);
    Ok(())
}

#[test]
fn recreate_scene_with_other_non_integer_versions_accepts_a_new_scope() -> anyhow::Result<()> {
    let db = database();
    create_scene(&db, "other");
    create_scene(&db, "s");
    let receipt = delete_scene(&db)?;
    sql(&db, "UPDATE tree_nodes SET version='invalid' WHERE id='other'", []);
    sql(&db, "UPDATE narrative_scene_scope_bindings SET version='invalid' WHERE scene_id='other'", []);
    assert!(undo_scene(&db, &receipt)? > 0);
    let written = scope_version(&db);
    assert!(written > 1);
    write_scope(&db, written, "explicit")?;
    assert_eq!(scope_version(&db), written + 1);
    Ok(())
}

#[test]
fn recreate_scene_scope_save_is_all_or_nothing() -> anyhow::Result<()> {
    let db = database();
    create_scene(&db, "s");
    write_scope(&db, 1, "explicit")?;
    let receipt = delete_scene(&db)?;
    undo_scene(&db, &receipt)?;
    let saved = || {
        (
            rows(&db, "SELECT * FROM tree_nodes WHERE id='s'"),
            rows(&db, "SELECT * FROM narrative_scene_scope_bindings WHERE scene_id='s'"),
        )
    };
    let before = saved();
    if write_scope(&db, scope_version(&db), "explicit").is_err() {
        assert_eq!(saved(), before);
    }
    Ok(())
}

#[test]
fn recreate_scene_accepts_staging_revert_and_revision_writes() -> anyhow::Result<()> {
    use grimodex_db::revision_restore::{restore_scene_revision, RestoreSceneRevisionPayload};
    use grimodex_db::scene_body::{
        apply_prose_stage_with_scene_body, revert_prose_stage_with_scene_body, ApplyProseStagePayload,
    };
    let db = database();
    create_scene(&db, "s");
    let receipt = delete_scene(&db)?;
    let written = undo_scene(&db, &receipt)?;
    agent_writes::agent_propose_scene_body_impl(&db, from_value(json!({
        "projectId":"p","sessionId":"session","sceneId":"s","stagingId":"proposal",
        "mode":"append","proposedContent":"proposal","sourceSurface":"chat"
    }))?)?;
    let base: i64 = get(&db, "SELECT base_version FROM prose_staging WHERE id='proposal'", []);
    assert_eq!(base, written);
    let stage = |base, text| ApplyProseStagePayload {
        staging_id: "proposal".into(),
        body: body_payload("s", base, text),
    };
    let applied = apply_prose_stage_with_scene_body(&db, stage(base, "proposal"))?;
    let revision = create_revision(&db, CreateRevisionRequest {
        project_id: "p".into(), entity_id: "s".into(), entity_type: from_value(json!("scene"))?,
        content: doc("proposal"), snapshot_type: RevisionSnapshotType::Manual,
    })?;
    let reverted = revert_prose_stage_with_scene_body(&db, stage(applied.content_version, "body 2"))?;
    let restored = restore_scene_revision(&db, RestoreSceneRevisionPayload {
        request_id: "revision".into(), session_id: "session".into(), project_id: "p".into(),
        entity_type: "scene".into(), entity_id: "s".into(), revision_id: revision.id,
        content: doc("proposal"), current_content: doc("body 2"), expected_version: reverted.content_version,
        char_count: 8, placed_beat_preview: None,
    })?;
    assert_eq!(restored.version, written + 3);
    Ok(())
}

fn unique_max(bounds: [i64; 4], index: usize, expected: i64) {
    assert_eq!(bounds[index], expected);
    for (i, v) in bounds.into_iter().enumerate() {
        if i != index {
            assert!(v < expected, "{bounds:?}");
        }
    }
}

fn set_deleted_head(db: &Database, table: &str, kind: &str, id: &str) {
    let key = narrative_object_key(kind, id);
    absent(db, table, id);
    assert_eq!(terms(db, table, key.clone())[0], 3);
    sql(db,"UPDATE narrative_change_events SET before_version=40 WHERE object_key_json=? AND mutation_kind='delete'
          AND id IN (SELECT event_id FROM narrative_change_object_heads WHERE after_version IS NULL)",[key.to_string()]);
    unique_max(terms(db, table, key), 0, 40);
}

fn deleted_entry(db: &Database) -> String {
    create_entry(db, "E");
    edit(db, "E", 1, "B").unwrap();
    edit(db, "E", 2, "C").unwrap();
    snapshot(db);
    let captured = stamp(db, ENTRY, "E");
    assert_eq!(captured.0, 3);
    delete_entry(db, "E");
    absent(db, ENTRY, "E");
    assert_eq!(
        terms(db, ENTRY, narrative_object_key("codex_entry", "E"))[0],
        3
    );
    captured.1
}

fn check_return(db: &Database, table: &str, id: &str, expected: i64, captured: &str) {
    let after = stamp(db, table, id);
    assert_eq!(after.0, expected);
    later(&after.1, captured);
}

#[test]
fn row_deleted_before_restore_starts_above_its_recorded_history() {
    let db = database();
    let captured = deleted_entry(&db);
    set_deleted_head(&db, ENTRY, "codex_entry", "E");
    restore(&db, &[Codex]).unwrap();
    check_return(&db, ENTRY, "E", 41, &captured);
    for base in [3, 40] {
        conflict(edit(&db, "E", base, "old"));
    }
}

fn returned_node(kind: &str, id: &str) {
    let db = database();
    node(&db, id, kind, 0);
    for base in 0..3 {
        rename(&db, id, base, &format!("edit-{base}")).unwrap();
    }
    let captured = stamp(&db, TREE, id);
    assert_eq!(captured.0, 3);
    snapshot(&db);
    delete_node(&db, id);
    set_deleted_head(
        &db,
        TREE,
        if kind == "scene" {
            "scene"
        } else {
            "tree-node"
        },
        id,
    );
    restore(&db, &[Body]).unwrap();
    check_return(&db, TREE, id, 41, &captured.1);
    assert!(rename(&db, id, 3, "old")
        .unwrap_err()
        .to_string()
        .contains("TREE_NODE_VERSION_MISMATCH"));
    if kind == "scene" {
        assert!(save_body(&db, id, 3, "old")
            .unwrap_err()
            .to_string()
            .contains("scene content conflict"));
    }
}

#[test]
fn deleted_memo_and_folder_start_above_their_recorded_history() {
    returned_node("note", "n5");
    returned_node("folder", "f5");
}

#[test]
fn returned_scene_starts_above_its_recorded_history() {
    returned_node("scene", "t5");
}

#[test]
fn returned_snippet_starts_above_its_recorded_history() {
    let db = database();
    create_snippet(&db, "N6");
    save_snippet(&db, "N6", 1, "B").unwrap();
    save_snippet(&db, "N6", 2, "C").unwrap();
    let captured = stamp(&db, SNIP, "N6");
    assert_eq!(captured.0, 3);
    snapshot(&db);
    let mut payload = context();
    payload["snippetId"] = json!("N6");
    payload["baseVersion"] = json!(3);
    payload["canonicalPayload"] = json!({"title":"C"});
    snippet_writes::delete(&db, from_value(payload).unwrap()).unwrap();
    set_deleted_head(&db, SNIP, "snippet", "N6");
    restore(&db, &[Snippet]).unwrap();
    check_return(&db, SNIP, "N6", 41, &captured.1);
    conflict(save_snippet(&db, "N6", 3, "old"));
}

#[test]
fn restored_version_is_one_above_the_change_tail_read_before_restore() {
    let db = database();
    for i in 0..60 {
        create_snippet(&db, &format!("item-{i}"));
    }
    let captured = deleted_entry(&db);
    let t = tail(&db);
    assert!(t >= 60);
    unique_max(
        terms(&db, ENTRY, narrative_object_key("codex_entry", "E")),
        1,
        t,
    );
    restore(&db, &[Codex]).unwrap();
    check_return(&db, ENTRY, "E", t + 1, &captured);
}

#[test]
fn restore_refuses_a_version_past_the_safe_integer_range() {
    let db = database();
    node(&db, "t1", "scene", 0);
    snapshot(&db);
    let max = 9_007_199_254_740_991_i64;
    sql(&db, "UPDATE tree_nodes SET title='B',version=?", [max]);
    let state = || {
        (
            rows(&db, "SELECT * FROM tree_nodes"),
            events(&db),
            markers(&db),
        )
    };
    let before = state();
    assert!(restore(&db, &[Body]).is_err());
    assert_eq!(state(), before);
    sql(&db, "UPDATE tree_nodes SET version=?", [max - 1]);
    unique_max(
        terms(&db, TREE, narrative_object_key("scene", "t1")),
        2,
        max - 1,
    );
    restore(&db, &[Body]).unwrap();
    assert_eq!(version(&db, TREE, "t1"), max);
}

#[test]
fn repeated_restores_keep_the_version_after_the_first() {
    let db = database();
    entry(&db, "E");
    snapshot(&db);
    edit(&db, "E", 0, "B").unwrap();
    edit(&db, "E", 1, "C").unwrap();
    assert_eq!(entry_head(&db, "E")[0]["after_version"], 2);
    assert!(!restore(&db, &[Codex]).unwrap());
    let state = || (stamp(&db, ENTRY, "E"), events(&db));
    let first = state();
    assert!(restore(&db, &[Codex]).unwrap());
    assert_eq!(state(), first);
    assert!(version(&db, ENTRY, "E") > 2, "first and second: {first:?}");
}

#[test]
fn restored_version_follows_the_live_row_when_it_is_the_largest() {
    let db = database();
    entry(&db, "E");
    snapshot(&db);
    sql(
        &db,
        "UPDATE codex_entries SET version=200,summary='B',updated_at='2099-01-01T00:00:00Z'",
        [],
    );
    let before = stamp(&db, ENTRY, "E");
    assert_eq!(
        terms(&db, ENTRY, narrative_object_key("codex_entry", "E")),
        [0, 0, 200, 0]
    );
    restore(&db, &[Codex]).unwrap();
    check_return(&db, ENTRY, "E", 201, &before.1);
}

#[test]
fn restored_row_is_above_the_largest_live_version_in_its_table() {
    let db = database();
    let captured = deleted_entry(&db);
    entry(&db, "F");
    sql(&db, "UPDATE codex_entries SET version=200 WHERE id='F'", []);
    unique_max(
        terms(&db, ENTRY, narrative_object_key("codex_entry", "E")),
        2,
        200,
    );
    restore(&db, &[Codex]).unwrap();
    absent(&db, ENTRY, "F");
    check_return(&db, ENTRY, "E", 201, &captured);
}

#[test]
fn restored_version_is_above_the_undo_term_in_its_table() {
    let db = database();
    entry(&db, "E");
    sql(
        &db,
        "UPDATE codex_entries SET updated_at='2099-01-01T00:00:00Z'",
        [],
    );
    snapshot(&db);
    let captured = stamp(&db, ENTRY, "E");
    let journal = delete_entry(&db, "E");
    sql(
        &db,
        "UPDATE undo_journal SET base_version=300 WHERE id=? AND entity_kind='codex_entry'",
        [journal],
    );
    let bounds = terms(&db, ENTRY, narrative_object_key("codex_entry", "E"));
    assert!(bounds[..3].iter().all(|v| *v < 300));
    assert_eq!(bounds[3], 301);
    restore(&db, &[Codex]).unwrap();
    check_return(&db, ENTRY, "E", 302, &captured.1);
}

#[test]
fn undo_of_an_old_delete_does_not_lower_the_version_after_a_restore() {
    let db = database();
    // 場面作成時に、項目の取消しに使う作品のスコープ台帳を初期化する。
    create_scene(&db, "scene");
    create_entry(&db, "E");
    snapshot(&db);
    for i in 1..=4 {
        edit(&db, "E", version(&db, ENTRY, "E"), &format!("edit {i}")).unwrap();
    }
    assert_eq!(version(&db, ENTRY, "E"), 5);
    let old = delete_entry(&db, "E");
    assert_eq!(
        get::<i64>(
            &db,
            "SELECT base_version FROM undo_journal WHERE id=?",
            [&old]
        ),
        5
    );
    let bounds = terms(&db, ENTRY, narrative_object_key("codex_entry", "E"));
    assert_eq!(bounds[3], 6);
    restore(&db, &[Codex]).unwrap();
    let x = version(&db, ENTRY, "E");
    edit(&db, "E", x, "later").unwrap();
    let new = delete_entry(&db, "E");
    let y: i64 = get(&db,"SELECT before_version FROM narrative_change_events e JOIN undo_journal j ON e.canonical_change_event_uid=j.change_event_uid WHERE j.id=? AND e.mutation_kind='delete'",[&new]);
    assert_eq!(y, x + 1);
    let records = || {
        (
            rows(&db, "SELECT * FROM undo_journal ORDER BY id"),
            rows(&db, "SELECT * FROM change_events ORDER BY sequence"),
        )
    };
    let before = records();
    let result = undo(&db, &old);
    if result.is_ok() {
        assert!(
            version(&db, ENTRY, "E") > y,
            "old delete applied at or below {y}"
        );
    }
    let error = result.unwrap_err();
    assert!(
        error
            .to_string()
            .contains("NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE"),
        "{error:#}"
    );
    absent(&db, ENTRY, "E");
    assert_eq!(records(), before);
    assert!(x >= 7, "x={x}, y={y}, undo={error:#}");
    assert_eq!(x, bounds.into_iter().max().unwrap() + 1);
}

fn mcp_edit(db: &Database, id: &str, base: i64, text: &str) -> anyhow::Result<Value> {
    let mut payload = codex_payload(id, base, text);
    payload["surface"] = json!("mcp");
    agent_writes::agent_codex_update_with_request_impl(
        db,
        from_value(payload)?,
        Some(&uuid::Uuid::new_v4().to_string()),
        None,
    )
}

fn three_entries(db: &Database, ids: [&str; 3], base: i64) -> [anyhow::Result<Value>; 3] {
    let [ui, ai, mcp] = ids;
    [
        edit(db, ui, base, "UI"),
        agent_writes::agent_codex_update_impl(
            db,
            from_value(codex_payload(ai, base, "AI")).unwrap(),
        ),
        mcp_edit(db, mcp, base, "MCP"),
    ]
}

#[test]
fn rows_the_restore_removes_refuse_writes_from_before_the_restore_codex() {
    let db = database();
    snapshot(&db);
    create_entry(&db, "E4");
    restore(&db, &[Codex]).unwrap();
    let count = events(&db);
    for result in three_entries(&db, ["E4"; 3], 1) {
        result.unwrap_err();
    }
    absent(&db, ENTRY, "E4");
    assert_eq!(events(&db), count);
}

#[test]
fn rows_the_restore_removes_refuse_writes_from_before_the_restore_scene() {
    let db = database();
    snapshot(&db);
    create_scene(&db, "t7");
    rename(&db, "t7", 0, "B").unwrap();
    assert_eq!(version(&db, TREE, "t7"), 1);
    restore(&db, &[Body]).unwrap();
    let count = events(&db);
    rename(&db, "t7", 1, "C").unwrap_err();
    save_body(&db, "t7", 1, "C").unwrap_err();
    absent(&db, TREE, "t7");
    assert_eq!(events(&db), count);
}

#[test]
fn rows_the_restore_removes_refuse_writes_from_before_the_restore_snippet() {
    let db = database();
    snapshot(&db);
    create_snippet(&db, "N7");
    restore(&db, &[Snippet]).unwrap();
    let count = events(&db);
    save_snippet(&db, "N7", 1, "B").unwrap_err();
    absent(&db, SNIP, "N7");
    assert_eq!(events(&db), count);
}

#[test]
fn pre_restore_writes_from_three_entries_refuse_rewritten_rows_and_pass_unchanged_rows() {
    let db = database();
    // 三入口とも版の照合に届くよう、概要は MCP の経路で用意する。
    agent_writes::agent_codex_create_impl(
        &db,
        from_value(json!({
            "requestId":"create-E","projectId":"p","sessionId":"session","entryId":"E",
            "typeSlug":"character","name":"E","content":"{}","authorshipSpans":[]
        }))
        .unwrap(),
    )
    .unwrap();
    create_snippet(&db, "N");
    create_scene(&db, "t8");
    mcp_edit(&db, "E", 1, "B").unwrap();
    save_snippet(&db, "N", 1, "B").unwrap();
    save_body(&db, "t8", 0, "A").unwrap();
    save_body(&db, "t8", 1, "B").unwrap();
    let stable = ["U1", "U2", "U3"];
    for id in stable {
        sql(
            &db,
            "INSERT INTO codex_entries(id,project_id,name) VALUES (?1,'p',?1)",
            [id],
        );
    }
    snippet(&db, "U4", 0);
    for id in ["t9", "t10"] {
        node(&db, id, "scene", 0);
    }
    let versions =
        || [(ENTRY, "E"), (SNIP, "N"), (TREE, "t8")].map(|(table, id)| version(&db, table, id));
    assert_eq!(versions(), [2; 3]);
    snapshot(&db);
    mcp_edit(&db, "E", 2, "C").unwrap();
    save_snippet(&db, "N", 2, "C").unwrap();
    save_body(&db, "t8", 2, "C").unwrap();
    let [e, n, t] = versions();
    for (table, kind, id) in [
        (ENTRY, "codex_entry", "E"),
        (SNIP, "snippet", "N"),
        (TREE, "scene", "t8"),
    ] {
        assert_eq!(terms(&db, table, narrative_object_key(kind, id))[0], 3);
    }
    restore(&db, &[Codex, Snippet, Body]).unwrap();
    for result in three_entries(&db, ["E"; 3], e) {
        conflict(result);
    }
    conflict(save_snippet(&db, "N", n, "old"));
    save_body(&db, "t8", t, "old").unwrap_err();
    rename(&db, "t8", t, "old").unwrap_err();
    for result in three_entries(&db, stable, 0) {
        result.unwrap();
    }
    save_snippet(&db, "U4", 0, "new").unwrap();
    save_body(&db, "t9", 0, "new").unwrap();
    rename(&db, "t10", 0, "new").unwrap();
    let [new_e, new_n, new_t] = versions();
    edit(&db, "E", new_e, "new").unwrap();
    save_snippet(&db, "N", new_n, "new").unwrap();
    save_body(&db, "t8", new_t, "new").unwrap();
    rename(&db, "t8", version(&db, TREE, "t8"), "new").unwrap();
    assert!(new_e > e && new_n > n && new_t > t);
}

#[test]
fn unchanged_content_keeps_its_version_and_update_time() {
    let db = database();
    create_entry(&db, "A");
    snapshot(&db);
    let current = || {
        rows(&db, "SELECT * FROM codex_entries WHERE id='A'")
            .pop()
            .unwrap()
    };
    let captured = current();
    edit(&db, "A", 1, "B").unwrap();
    edit(&db, "A", 2, "A").unwrap();
    let before = current();
    assert_eq!(before["version"], 3);
    for (column, value) in &captured {
        if !matches!(column.as_str(), "version" | "updated_at") {
            assert_eq!(&before[column], value, "{column}");
        }
    }
    let count = events(&db);
    let no_op = restore(&db, &[Codex]).unwrap();
    assert_eq!(current(), before, "no_op={no_op}, markers={}", markers(&db));
    assert!(no_op);
    assert_eq!(events(&db), count);
}

fn time_only(v: i64) {
    let db = database();
    if v == 0 {
        entry(&db, "G");
    } else {
        create_entry(&db, "G");
    }
    let captured = stamp(&db, ENTRY, "G");
    snapshot(&db);
    sql(
        &db,
        "UPDATE codex_entries SET updated_at='2099-01-01T00:00:00Z'",
        [],
    );
    let before = stamp(&db, ENTRY, "G");
    assert_eq!(before.0, v);
    assert_ne!(before.1, captured.1);
    let count = markers(&db);
    let no_op = restore(&db, &[Codex]).unwrap();
    assert_eq!(
        stamp(&db, ENTRY, "G"),
        before,
        "no_op={no_op}, markers={}",
        markers(&db) - count
    );
    assert!(no_op);
    assert_eq!(markers(&db), count);
}

#[test]
fn unchanged_content_keeps_its_version_and_update_time_with_a_head() {
    time_only(1);
}

#[test]
fn unchanged_content_keeps_its_version_and_update_time_at_zero() {
    time_only(0);
}

#[test]
fn unchanged_content_keeps_its_version_and_update_time_but_summary_marks_count() {
    let db = database();
    entry(&db, "P");
    snapshot(&db);
    let mut marked: Value = serde_json::from_str(&doc("A")).unwrap();
    marked["content"][0]["content"][0]["marks"] = json!([{"type":"bold"}]);
    assert_eq!(
        grimodex_db::summary_document::summary_plain(&marked.to_string()),
        "A"
    );
    sql(
        &db,
        "UPDATE codex_entries SET summary=?",
        [marked.to_string()],
    );
    let before = stamp(&db, ENTRY, "P");
    let count = markers(&db);
    let no_op = restore(&db, &[Codex]).unwrap();
    assert_eq!(
        get::<String>(&db, "SELECT summary FROM codex_entries", []),
        "A"
    );
    assert!(!no_op, "markers={}", markers(&db) - count);
    assert_eq!(markers(&db), count + 1);
    let after = stamp(&db, ENTRY, "P");
    assert!(after.0 >= 1);
    later(&after.1, &before.1);
}

#[test]
fn unchanged_content_keeps_its_version_and_update_time_for_a_second_window() {
    let db = database();
    create_entry(&db, "A");
    create_entry(&db, "U");
    snapshot(&db);
    edit(&db, "A", 1, "B").unwrap();
    let [a, u] = ["A", "U"].map(|id| version(&db, ENTRY, id));
    restore(&db, &[Codex]).unwrap();
    conflict(edit(&db, "A", a, "old"));
    edit(&db, "U", u, "new").unwrap();
}

#[test]
fn unchanged_content_keeps_its_version_and_update_time_only_if_insert_defaults_match() {
    let db = database();
    entry(&db, "E");
    node(&db, "note", "note", 0);
    snippet(&db, "N", 0);
    snapshot(&db);
    sql(&db, "UPDATE codex_entries SET readings='[]'", []);
    sql(&db, "UPDATE tree_nodes SET aliases='[\"other\"]'", []);
    sql(&db, "UPDATE snippets SET usage_count=1", []);
    restore(&db, &[Codex, Body, Snippet]).unwrap();
    for (table, id) in [(ENTRY, "E"), (TREE, "note"), (SNIP, "N")] {
        assert!(version(&db, table, id) > 0, "{table}");
    }
}

#[test]
fn unchanged_content_keeps_its_version_and_update_time_but_clearing_a_pov_invalidates_the_time() {
    let db = pov_fixture(false, true);
    let base = stamp(&db, TREE, "t3").1;
    restore(&db, &[Codex]).unwrap();
    assert_eq!(
        get::<i64>(&db, "SELECT count(*) FROM codex_entries WHERE id='E4'", []),
        1
    );
    let result = grimodex_db::chronicle_bulk::agent_chronicle_bulk_mutate_impl(&db,from_value(json!({
        "projectId":"p","requestId":"pov","sessionId":"session","surface":"manual",
        "operations":[{"kind":"sceneSetPov","sceneId":"t3","baseUpdatedAt":base,"povCharacterId":"E4"}]
    })).unwrap());
    let error = result.unwrap_err();
    assert!(error.to_string().contains("update conflict"), "{error:#}");
    assert_eq!(pov(&db), None);
}

#[test]
fn undo_of_a_snippet_create_is_refused_after_a_restore() {
    let db = database();
    let journal = create_snippet(&db, "N");
    let result = version(&db, SNIP, "N");
    snapshot(&db);
    save_snippet(&db, "N", result, "B").unwrap();
    assert_eq!(version(&db, SNIP, "N"), 2);
    restore(&db, &[Snippet]).unwrap();
    let restored = version(&db, SNIP, "N");
    save_snippet(&db, "N", restored, "C").unwrap();
    let error = undo(&db, &journal).expect_err("refuse the earlier create");
    assert_eq!(version(&db, SNIP, "N"), restored + 1);
    assert_eq!(
        get::<String>(&db, "SELECT title FROM snippets WHERE id='N'", []),
        "C"
    );
    assert!(restored > result, "restored={restored}, undo={error:#}");
}

fn location_of(db: &Database, id: &str) -> Option<String> {
    get(db, "SELECT location_id FROM tree_nodes WHERE id=?", [id])
}

// 参照が外れた既存の行を式の版へ進めない、または同じ表の最大を式から外すと、版が 8 にならず赤になる。
#[test]
fn partially_restored_location_reference_cleared_advances_and_kept_reference_stays() {
    let db = database();
    entry(&db, "L1");
    snapshot(&db);
    entry(&db, "L2");
    node(&db, "t3", "scene", 1);
    node(&db, "t4", "scene", 7);
    sql(
        &db,
        "UPDATE tree_nodes SET location_id='L2' WHERE id='t3'",
        [],
    );
    sql(
        &db,
        "UPDATE tree_nodes SET location_id='L1' WHERE id='t4'",
        [],
    );
    let before = stamp(&db, TREE, "t3");
    let kept = stamp(&db, TREE, "t4");
    assert_eq!(
        terms(&db, TREE, narrative_object_key("scene", "t3")),
        [0, 0, 7, 0]
    );
    restore(&db, &[Codex]).unwrap();
    assert_eq!(location_of(&db, "t3"), None);
    assert_eq!(location_of(&db, "t4").as_deref(), Some("L1"));
    assert_eq!(stamp(&db, TREE, "t4"), kept);
    let after = stamp(&db, TREE, "t3");
    assert_eq!(after.0, 8);
    later(&after.1, &before.1);
}

// 式から tree_node の取消し記録の項（base_version + 1 と result_version）を外すと、復元後の版が 302 と 301 に届かず赤になる。
#[test]
fn restored_tree_node_is_above_the_undo_term_of_a_tree_node_record() {
    tree_undo_term("tree_node", "base_version", 301, 302);
    tree_undo_term("tree_node", "result_version", 300, 301);
}

// 式から tree_batch の取消し記録の項を外すと、復元後の版が 302 と 301 に届かず赤になる。
#[test]
fn restored_tree_node_is_above_the_undo_term_of_a_tree_batch_record() {
    tree_undo_term("tree_batch", "base_version", 301, 302);
    tree_undo_term("tree_batch", "result_version", 300, 301);
}

// 式から snippet の取消し記録の項を外すと、復元後の版が 302 と 301 に届かず赤になる。
#[test]
fn restored_snippet_is_above_the_undo_term_of_a_snippet_record() {
    snippet_undo_term("base_version", 301, 302);
    snippet_undo_term("result_version", 300, 301);
}

// 場面の削除の取消し記録を kind に付け替え、列を 300 にしてから復元する（項が唯一の最大であることを確かめる）。
fn tree_undo_term(kind: &str, column: &str, term: i64, expected: i64) {
    let db = database();
    node(&db, "t1", "scene", 0);
    sql(
        &db,
        "UPDATE tree_nodes SET updated_at='2099-01-01T00:00:00Z'",
        [],
    );
    snapshot(&db);
    let captured = stamp(&db, TREE, "t1");
    delete_node(&db, "t1");
    absent(&db, TREE, "t1");
    sql(
        &db,
        &format!(
            "UPDATE undo_journal SET entity_kind=?1, {column}=300
             WHERE project_id='p' AND entity_kind='tree_node'"
        ),
        [kind],
    );
    assert_eq!(get::<i64>(&db, "SELECT count(*) FROM undo_journal", []), 1);
    assert_eq!(
        get::<i64>(
            &db,
            "SELECT count(*) FROM undo_journal WHERE entity_kind=?1",
            [kind]
        ),
        1
    );
    unique_max(
        terms(&db, TREE, narrative_object_key("scene", "t1")),
        3,
        term,
    );
    restore(&db, &[Body]).unwrap();
    check_return(&db, TREE, "t1", expected, &captured.1);
}

// 断片の削除の取消し記録の列を 300 にしてから復元する（項が唯一の最大であることを確かめる）。
fn snippet_undo_term(column: &str, term: i64, expected: i64) {
    let db = database();
    snippet(&db, "N", 0);
    sql(
        &db,
        "UPDATE snippets SET updated_at='2099-01-01T00:00:00Z'",
        [],
    );
    snapshot(&db);
    let captured = stamp(&db, SNIP, "N");
    let mut payload = context();
    payload["snippetId"] = json!("N");
    payload["baseVersion"] = json!(0);
    payload["canonicalPayload"] = json!({"title":"A"});
    snippet_writes::delete(&db, from_value(payload).unwrap()).unwrap();
    absent(&db, SNIP, "N");
    sql(
        &db,
        &format!(
            "UPDATE undo_journal SET {column}=300
             WHERE project_id='p' AND entity_kind='snippet'"
        ),
        [],
    );
    assert_eq!(get::<i64>(&db, "SELECT count(*) FROM undo_journal", []), 1);
    unique_max(
        terms(&db, SNIP, narrative_object_key("snippet", "N")),
        3,
        term,
    );
    restore(&db, &[Snippet]).unwrap();
    check_return(&db, SNIP, "N", expected, &captured.1);
}

// 出典の印も行の内容。列が同じでも印が違えば版を進め、復元を記録する。
fn attribution_only_difference(table: &str, column: &str, scope: RestoreScope) {
    let db = database();
    match table {
        TREE => node(&db, "R", "scene", 0),
        ENTRY => entry(&db, "R"),
        SNIP => snippet(&db, "R", 0),
        _ => unreachable!(),
    }
    let spans = || -> i64 { get(&db, "SELECT count(*) FROM authorship_spans", []) };
    snapshot(&db);
    sql(
        &db,
        &format!(
            "INSERT INTO authorship_spans(id,{column},from_pos,to_pos,source)
             VALUES ('a','R',0,1,'ai')"
        ),
        [],
    );
    let before = stamp(&db, table, "R");
    let count = markers(&db);
    assert!(!restore(&db, &[scope]).unwrap());
    assert_eq!(spans(), 0);
    let after = stamp(&db, table, "R");
    assert!(after.0 > before.0, "{table}: {after:?} <= {before:?}");
    assert_ne!(after.1, before.1);
    assert_eq!(markers(&db), count + 1);
}

#[test]
fn restoring_only_scene_attribution_advances_the_version_and_is_recorded() {
    attribution_only_difference(TREE, "node_id", Body);
}

#[test]
fn restoring_only_entry_attribution_advances_the_version_and_is_recorded() {
    attribution_only_difference(ENTRY, "codex_entry_id", Codex);
}

#[test]
fn restoring_only_snippet_attribution_advances_the_version_and_is_recorded() {
    attribution_only_difference(SNIP, "snippet_id", Snippet);
}

// 印の中身が同じなら、行の id が違っても版を進めない。
#[test]
fn restoring_the_same_attribution_under_another_id_keeps_the_version() {
    let db = database();
    entry(&db, "R");
    sql(
        &db,
        "INSERT INTO authorship_spans(id,codex_entry_id,from_pos,to_pos,source)
         VALUES ('a','R',0,1,'ai')",
        [],
    );
    snapshot(&db);
    sql(&db, "UPDATE authorship_spans SET id='b'", []);
    let before = stamp(&db, ENTRY, "R");
    let count = markers(&db);
    assert!(restore(&db, &[Codex]).unwrap());
    assert_eq!(stamp(&db, ENTRY, "R"), before);
    assert_eq!(markers(&db), count);
}

// 控えの印を入れて控えを取り、今の印だけを書き換える。件数や持ち主が同じでも中身が違えば版を進める。
fn changed_spans_advance(prepare: &[&str], change: &str) {
    let db = database();
    entry(&db, "R");
    for statement in prepare {
        sql(&db, statement, []);
    }
    snapshot(&db);
    sql(&db, change, []);
    let before = stamp(&db, ENTRY, "R");
    let count = markers(&db);
    assert!(!restore(&db, &[Codex]).unwrap());
    let after = stamp(&db, ENTRY, "R");
    assert!(after.0 > before.0, "{after:?} <= {before:?}");
    assert_eq!(markers(&db), count + 1);
}

const ENTRY_SPAN: &str = "INSERT INTO authorship_spans(id,codex_entry_id,from_pos,to_pos,source)
     VALUES ('a','R',0,1,'ai')";

#[test]
fn restoring_a_different_span_with_the_same_count_advances_the_version() {
    changed_spans_advance(&[ENTRY_SPAN], "UPDATE authorship_spans SET to_pos=2");
}

#[test]
fn restoring_a_different_number_of_equal_spans_advances_the_version() {
    changed_spans_advance(
        &[
            ENTRY_SPAN,
            "INSERT INTO authorship_spans(id,codex_entry_id,from_pos,to_pos,source)
             VALUES ('b','R',0,1,'ai')",
        ],
        "DELETE FROM authorship_spans WHERE id='b'",
    );
}

#[test]
fn restoring_only_detail_value_attribution_advances_the_entry_version() {
    changed_spans_advance(
        &[
            "INSERT INTO codex_detail_definitions(id,project_id,type_slug,name)
             SELECT 'd','p',type,'detail' FROM codex_entries WHERE id='R'",
            "INSERT INTO codex_detail_values(id,entry_id,definition_id,value)
             VALUES ('v','R','d','x')",
            "INSERT INTO authorship_spans(id,detail_value_id,from_pos,to_pos,source)
             VALUES ('a','v',0,1,'ai')",
        ],
        "UPDATE authorship_spans SET to_pos=2",
    );
}
