use super::*;
#[path = "ordering_tests.rs"]
mod ordering_tests;
use crate::narrative_extraction::{
    models::{ClaimTaskPayload, CreateRunPayload, CreateTaskSeed},
    repository::{self, CHRONICLE_EXTRACT_TASK_CHAIN_V3},
};
use rusqlite::types::ValueRef;
use serde_json::Value;
use std::collections::BTreeMap;

const PROJECT: &str = "context-project";
const ENTRY: &str = "entry-a";
const RUN: &str = "context-run";
const OWNER: &str = "context-lease";
const MARKS: [&str; 3] = [
    "name-雪-03ab9d",
    "summary-雨-77f050",
    concat!(
        "content-霧-029d38-abcdefghijklmnopqrstuvwxyz-0123456789-",
        "abcdefghijklmnopqrstuvwxyz-0123456789-abcdefghijklmnopqrstuvwxyz-0123456789-",
        "abcdefghijklmnopqrstuvwxyz-0123456789-abcdefghijklmnopqrstuvwxyz-0123456789-",
        "abcdefghijklmnopqrstuvwxyz-0123456789-abcdefghijklmnopqrstuvwxyz-0123456789-",
        "abcdefghijklmnopqrstuvwxyz-0123456789-abcdefghijklmnopqrstuvwxyz-0123456789-end"
    ),
];

pub(crate) fn markers() -> Vec<String> {
    MARKS
        .iter()
        .flat_map(|m| [m.to_string(), digest(m)])
        .collect()
}

fn hits(bytes: &[u8], needles: &[String]) -> usize {
    needles
        .iter()
        .map(|m| {
            bytes
                .windows(m.len())
                .filter(|w| *w == m.as_bytes())
                .count()
        })
        .sum()
}

pub(crate) fn assert_clean(bytes: &[u8]) {
    assert_eq!(hits(bytes, &markers()), 0);
}

fn all_columns<'a>(conn: &'a Connection, table: &str) -> rusqlite::Result<rusqlite::Statement<'a>> {
    let table = grimodex_core::write_clock::quote_identifier(table);
    conn.prepare(&format!("SELECT * FROM {table}"))
}

pub(crate) fn assert_all_tables_clean(conn: &Connection) -> anyhow::Result<()> {
    let needles = markers();
    let mut tables = conn.prepare("SELECT name FROM sqlite_master WHERE type='table'")?;
    let mut found = 0;
    for table in tables.query_map([], |r| r.get::<_, String>(0))? {
        let mut stmt = all_columns(conn, &table?)?;
        let columns = stmt.column_count();
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            for column in 0..columns {
                let value = row.get_ref(column)?;
                if let ValueRef::Text(bytes) | ValueRef::Blob(bytes) = value {
                    found += hits(bytes, &needles);
                }
            }
        }
    }
    assert_eq!(found, 0);
    Ok(())
}

fn state(db: &Database) -> anyhow::Result<BTreeMap<String, [u8; 32]>> {
    db.with_conn(crate::migrate::table_digests_for_test)
}

fn rejected(db: &Database, f: impl FnOnce() -> anyhow::Result<()>) -> anyhow::Result<()> {
    let before = state(db)?;
    let error = f().expect_err("rejected before commit");
    assert_clean(format!("{error:#}").as_bytes());
    assert_eq!(before, state(db)?);
    Ok(())
}

fn fixture() -> anyhow::Result<Database> {
    let db = crate::test_support::current_schema_memory()?;
    db.with_conn(|conn| {
        conn.execute_batch("INSERT INTO projects (id,title) VALUES ('context-project','P'),('other','Q');
            INSERT INTO codex_entries (id,project_id) VALUES ('entry-a','context-project'),('entry-b','context-project'),('foreign','other');
            INSERT INTO tree_nodes (id,project_id,node_type) VALUES ('scene','context-project','scene'),('foreign-scene','other','scene');
            INSERT INTO codex_entry_phases (id,entry_id,label,context_mode_override) VALUES ('phase','entry-a','A','hidden'),('other-phase','entry-b','B',NULL);")?;
        Ok(())
    })?;
    Ok(db)
}

fn claim(db: &Database, project: &str, run: &str) -> anyhow::Result<Attempt> {
    let claimed = repository::claim_resolve_participants(
        db,
        ClaimTaskPayload {
            project_id: project.into(),
            run_id: run.into(),
            lease_owner: OWNER.into(),
            lease_duration_secs: Some(300),
            task_kinds: Some(vec![RESOLVE_PARTICIPANTS.into()]),
        },
    )?;
    Ok(attempt(project, run, OWNER, &claimed["task"]))
}

fn attempt(project: &str, run: &str, owner: &str, task: &Value) -> Attempt {
    Attempt {
        project_id: project.into(),
        run_id: run.into(),
        task_id: task["taskId"].as_str().unwrap().into(),
        attempt_id: task["attemptId"].as_str().unwrap().into(),
        attempt_number: task["attemptNumber"].as_i64().unwrap(),
        lease_owner: owner.into(),
    }
}

fn start(db: &Database, project: &str, run: &str) -> anyhow::Result<Attempt> {
    let catalog =
        canonical_json_digest(&json!({"kind":"chronicle.existing-events-catalog@1","events":[]}))?;
    let spec = json!({"kind":CHRONICLE_RUN_SPEC_V3_KIND, "version":3, "domain":"chronicle",
        "taskChain":CHRONICLE_EXTRACT_TASK_CHAIN_V3, "executionMode":"deterministic-fallback",
        "existingEventsCatalogDigest":catalog, "coordinatorContractDigest":catalog});
    repository::create_chronicle_run_v3(
        db,
        CreateRunPayload {
            run_id: Some(run.into()),
            project_id: project.into(),
            surface_path_id: "chronicle.extract".into(),
            scope_json: json!({"sceneIds":["scene"]}),
            spec_digest: canonical_json_digest(&spec)?,
            spec_json: spec,
            catalog_digest: Some(catalog.clone()),
            snapshot_digest: Some(catalog),
            registry_digest: None,
            coverage_json: None,
            tasks: CHRONICLE_EXTRACT_TASK_CHAIN_V3
                .iter()
                .enumerate()
                .map(|(i, kind)| CreateTaskSeed {
                    task_id: Some(format!("{run}-task-{i}")),
                    task_kind: kind.to_string(),
                    input_json: None,
                    priority: None,
                })
                .collect(),
        },
    )?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE narrative_extraction_tasks SET status='completed'
              WHERE run_id=? AND task_kind NOT IN (?, 'chronicle.plan-proposals@1')",
            params![run, RESOLVE_PARTICIPANTS],
        )?;
        Ok(())
    })?;
    claim(db, project, run)
}

fn input(a: &Attempt, entry: &str) -> (Record, Vec<Field<'static>>) {
    let record = Record {
        kind: CODEX_CONTEXT_RECORD.into(),
        extraction_kind: "chronicle".into(),
        project_id: a.project_id.clone(),
        run_id: a.run_id.clone(),
        task_id: a.task_id.clone(),
        calls: vec![Call {
            call_ordinal: 0,
            items: vec![Item {
                item_ordinal: 0,
                codex_entry_id: entry.into(),
                entry_version: 12,
                mode: "always".into(),
                applied_phase_ids: vec![],
                anchor_scene_ids: vec![],
            }],
        }],
    };
    let fields = ["name", "summary", "content"]
        .into_iter()
        .zip(MARKS)
        .map(|(name, text)| Field {
            call: 0,
            item: 0,
            name,
            text,
        })
        .collect();
    (record, fields)
}

fn finish(db: &Database, a: &Attempt, entry: &str) -> anyhow::Result<()> {
    let ticket = read_codex_context_send_ticket(db, a)?;
    let (record, fields) = input(a, entry);
    complete_resolve_participants_with_records(db, a, Some(&ticket), &record, &fields)
}

pub(crate) fn seed_record(
    db: &Database,
    project: &str,
    run: &str,
    entry: &str,
) -> anyhow::Result<()> {
    finish(db, &start(db, project, run)?, entry)
}

pub(crate) fn finish_marked(
    db: &Database,
    project: &str,
    run: &str,
    owner: &str,
    task: &Value,
) -> anyhow::Result<()> {
    let entry = format!("{run}-codex");
    db.with_conn(|c| {
        c.execute(
            "INSERT INTO codex_entries(id,project_id) VALUES (?1,?2)",
            params![entry, project],
        )?;
        Ok(())
    })?;
    finish(db, &attempt(project, run, owner, task), &entry)
}

fn read(db: &Database, run: &str) -> anyhow::Result<Vec<StoredField>> {
    let mut records = read_codex_context_records_for_run(db, PROJECT, run)?;
    assert_eq!(records.len(), 1);
    let (record, fields) = records.remove(0);
    let value = serde_json::to_value(record)?;
    assert_clean(value.to_string().as_bytes());
    assert_eq!(value["kind"], CODEX_CONTEXT_RECORD);
    Ok(fields)
}

#[test]
fn all_field_sets_are_verified_after_the_last_insert() -> anyhow::Result<()> {
    let db = fixture()?;
    let a = start(&db, PROJECT, RUN)?;
    let ticket = read_codex_context_send_ticket(&db, &a)?;
    let (mut record, mut fields) = input(&a, ENTRY);
    let mut later = record.calls[0].clone();
    later.call_ordinal = 1;
    record.calls.push(later);
    fields.push(Field {
        call: 1,
        item: 0,
        name: "name",
        text: MARKS[0],
    });
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TEMP TRIGGER change_previous_field AFTER INSERT ON narrative_codex_context_texts
             WHEN NEW.call_ordinal = 1 BEGIN
               UPDATE narrative_codex_context_texts SET field_name='unexpected'
                WHERE call_ordinal=0 AND field_name='name';
             END;",
        )?;
        Ok(())
    })?;
    rejected(&db, || {
        complete_resolve_participants_with_records(&db, &a, Some(&ticket), &record, &fields)
    })
}

#[test]
fn record_shape_and_field_set_are_closed() -> anyhow::Result<()> {
    let db = fixture()?;
    let a = start(&db, PROJECT, RUN)?;
    let ticket = read_codex_context_send_ticket(&db, &a)?;
    assert_eq!(ticket.seq, 0);
    let (mut record, mut fields) = input(&a, ENTRY);
    let complete = |r: &Record, f: &[Field<'_>]| {
        complete_resolve_participants_with_records(&db, &a, Some(&ticket), r, f)
    };
    let json = serde_json::to_value(&record)?;
    assert_eq!(
        json,
        json!({"kind":"codex.context-record@1","extractionKind":"chronicle","projectId":PROJECT,"runId":RUN,"taskId":a.task_id,
        "calls":[{"callOrdinal":0,"items":[{"itemOrdinal":0,"codexEntryId":ENTRY,"entryVersion":12,"mode":"always","appliedPhaseIds":[],"anchorSceneIds":[]}]}]})
    );
    for (path, key) in [
        ("", "projectId"),
        ("", "runId"),
        ("/calls/0/items/0", "codexEntryId"),
        ("/calls/0/items/0", "itemOrdinal"),
    ] {
        let mut bad = json.clone();
        bad.pointer_mut(path)
            .unwrap()
            .as_object_mut()
            .unwrap()
            .remove(key);
        assert!(serde_json::from_value::<Record>(bad).is_err());
    }
    for (path, value) in [
        ("/kind", json!("other")),
        ("/extractionKind", json!("other")),
        ("/projectId", json!("other")),
        ("/runId", json!("other")),
        ("/taskId", json!("other")),
        ("/calls/0/items/0/codexEntryId", json!("foreign")),
        ("/calls/0/items/0/appliedPhaseIds", json!(["other-phase"])),
        ("/calls/0/items/0/anchorSceneIds", json!(["foreign-scene"])),
    ] {
        let mut bad = json.clone();
        *bad.pointer_mut(path).unwrap() = value;
        let r = serde_json::from_value(bad)?;
        rejected(&db, || complete(&r, &fields))?;
    }
    for mode in ["hidden", "suppress", "", "other"] {
        record.calls[0].items[0].mode = mode.into();
        rejected(&db, || complete(&record, &fields))?;
    }
    let item = &mut record.calls[0].items[0];
    item.mode = "mentioned".into();
    item.applied_phase_ids.push("phase".into());
    item.anchor_scene_ids.push("scene".into());
    rejected(&db, || complete(&record, &[]))?;
    rejected(&db, || complete(&record, &fields[1..]))?;
    for name in ["unknown", "name"] {
        fields[1].name = name;
        rejected(&db, || complete(&record, &fields))?;
    }
    fields[1].name = "summary";
    db.with_conn(|c| {
        c.pragma_update(None, "secure_delete", "FAST")?;
        c.execute_batch(
            "CREATE TEMP TRIGGER skip_summary BEFORE INSERT ON narrative_codex_context_texts
             WHEN NEW.field_name='summary' BEGIN SELECT RAISE(IGNORE); END;",
        )?;
        Ok(())
    })?;
    rejected(&db, || complete(&record, &fields))?;
    db.with_conn(|c| {
        assert_eq!(
            c.pragma_query_value(None, "secure_delete", |r| r.get::<_, i64>(0))?,
            2
        );
        c.execute_batch("DROP TRIGGER skip_summary")?;
        Ok(())
    })?;
    fields[1].text = "";
    complete(&record, &fields[..2])?;
    let saved = read(&db, RUN)?;
    assert_eq!(saved.len(), 2);
    assert!(saved
        .iter()
        .any(|f| f.name == "summary" && f.text.as_deref() == Some("")));
    assert!(!saved.iter().any(|f| f.name == "content"));
    db.with_conn(|c| {
        c.execute(
            "UPDATE narrative_codex_context_texts SET field_text=field_text||'x' WHERE field_name='summary'",
            [],
        )?;
        Ok(())
    })?;
    assert!(read_codex_context_records_for_run(&db, PROJECT, RUN).is_err());
    Ok(())
}

#[test]
fn ai_and_mcp_surfaces_do_not_name_the_context_record() -> std::io::Result<()> {
    fn check(path: &std::path::Path) -> std::io::Result<()> {
        assert!(!path.is_symlink(), "{}", path.display());
        if path.is_dir() {
            for entry in std::fs::read_dir(path)? {
                check(&entry?.path())?;
            }
            return Ok(());
        }
        let text = std::fs::read_to_string(path)?;
        for name in [
            "codex.context-record",
            "narrative_codex_context_texts",
            "narrative_codex_context_clear_marks",
            "read_codex_context_records_for_run",
            "count_codex_context_items",
            "clear_codex_context_for_entry",
            "clear_codex_context_for_run",
        ] {
            assert!(!text.contains(name), "{}: {name}", path.display());
        }
        Ok(())
    }

    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    check(&root.join("src-tauri/crates/grimodex-mcp/src"))?;
    check(&root.join("agent-tool-manifest.json"))
}

#[test]
fn read_rejects_a_record_item_without_its_name_row() -> anyhow::Result<()> {
    let db = fixture()?;
    seed_record(&db, PROJECT, RUN, ENTRY)?;
    db.with_conn(|conn| {
        let deleted = conn.execute(
            "DELETE FROM narrative_codex_context_texts WHERE run_id=?1 AND field_name='name'",
            [RUN],
        )?;
        assert_eq!(deleted, 1);
        Ok(())
    })?;
    assert!(read_codex_context_records_for_run(&db, PROJECT, RUN).is_err());
    Ok(())
}
