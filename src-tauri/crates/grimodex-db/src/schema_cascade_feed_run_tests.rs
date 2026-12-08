//! Runs cascading deletes that a product operation reaches, then edits and
//! deletes what stays. A refused save after one of them means a missing report.
//! The control at the end shows which of these edits can be refused at all.

use super::*;
use crate::plot_threads;

fn rows(db: &Database, sql: &str) -> Result<Vec<Value>> {
    db.with_conn(|conn| {
        let mut statement = conn.prepare(sql)?;
        let names = statement
            .column_names()
            .map(|name| {
                let mut parts = name.split('_');
                let head = parts.next().unwrap_or_default().to_string();
                parts.fold(head, |out, part| {
                    out + &part[..1].to_ascii_uppercase() + &part[1..]
                })
            })
            .collect::<Vec<_>>();
        let found = statement
            .query_map([], |row| {
                let mut object = serde_json::Map::new();
                for (index, name) in names.iter().enumerate() {
                    let value = match row.get::<_, rusqlite::types::Value>(index)? {
                        rusqlite::types::Value::Integer(number) => json!(number),
                        rusqlite::types::Value::Real(number) => json!(number),
                        rusqlite::types::Value::Text(text) => json!(text),
                        _ => Value::Null,
                    };
                    object.insert(name.clone(), value);
                }
                Ok(Value::Object(object))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(found)
    })
}

/// The rows of `table`, so that a case cannot pass without its cascade.
fn count(db: &Database, table: &str) -> Result<usize> {
    Ok(rows(db, &format!("SELECT * FROM {table}"))?.len())
}

fn call(fields: Value) -> Value {
    let mut payload = foreshadow_context();
    payload
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    payload
}

fn thread(db: &Database, id: &str, order: &str) -> Result<()> {
    plot_threads::create(
        db,
        dto(call(json!({"id": id, "name": id, "sortOrder": order}))),
    )?;
    Ok(())
}

fn marker(db: &Database, id: &str, thread_id: &str, node: &str) -> Result<()> {
    plot_threads::link_create(
        db,
        dto(call(
            json!({"id": id, "threadId": thread_id, "nodeId": node, "phaseType": "turn"}),
        )),
    )?;
    Ok(())
}

fn branch(db: &Database, id: &str, from: &str, to: &str, node: &str) -> Result<()> {
    plot_threads::branch_create(
        db,
        dto(call(json!({
            "id": id, "fromThreadId": from, "toThreadId": to, "atNodeId": node, "kind": "branch",
        }))),
    )?;
    Ok(())
}

fn rename_thread(db: &Database, id: &str) -> Result<()> {
    let version = stamp(db, "plot_threads", id)?.0;
    plot_threads::update(
        db,
        id.to_string(),
        dto(call(json!({"name": "renamed", "baseVersion": version}))),
    )?;
    Ok(())
}

fn edit_marker(db: &Database, id: &str) -> Result<()> {
    let version = stamp(db, "plot_thread_scene_links", id)?.0;
    plot_threads::link_update(
        db,
        id.to_string(),
        dto(call(json!({"note": "edited", "baseVersion": version}))),
    )?;
    Ok(())
}

fn thread_snapshot(db: &Database, id: &str) -> Result<Value> {
    Ok(json!({
        "thread": rows(db, &format!("SELECT * FROM plot_threads WHERE id = '{id}'"))?[0],
        "links": rows(db, &format!("SELECT * FROM plot_thread_scene_links WHERE thread_id = '{id}'"))?,
        "branches": rows(db, &format!(
            "SELECT * FROM plot_thread_branches WHERE from_thread_id = '{id}' OR to_thread_id = '{id}'"
        ))?,
    }))
}

/// The delete the Plot screen sends: the thread with its markers and branches.
fn delete_thread(db: &Database, id: &str) -> Result<(Value, Value)> {
    let snapshot = thread_snapshot(db, id)?;
    let receipt = plot_threads::delete_snapshot(db, dto(call(snapshot.clone())))?;
    Ok((snapshot, receipt))
}

fn plot_after_scene_delete() -> Result<()> {
    let db = db()?;
    create_node(&db, "gone", "scene", None, "a0")?;
    create_node(&db, "kept", "scene", None, "a1")?;
    thread(&db, "A", "a0")?;
    thread(&db, "B", "a1")?;
    marker(&db, "on-gone", "A", "gone")?;
    marker(&db, "on-kept", "A", "kept")?;
    branch(&db, "at-gone", "A", "B", "gone")?;
    delete_node(&db, "gone")?;
    assert_eq!(count(&db, "plot_thread_scene_links")?, 1);
    assert_eq!(count(&db, "plot_thread_branches")?, 0);
    rename_thread(&db, "A")?;
    rename_thread(&db, "B")?;
    edit_marker(&db, "on-kept")?;
    delete_thread(&db, "A")?;
    delete_thread(&db, "B")?;
    Ok(())
}

fn plot_after_thread_delete_and_undo() -> Result<()> {
    let db = db()?;
    create_node(&db, "scene", "scene", None, "a0")?;
    thread(&db, "A", "a0")?;
    thread(&db, "B", "a1")?;
    marker(&db, "m", "A", "scene")?;
    branch(&db, "br", "A", "B", "scene")?;
    let (mut snapshot, receipt) = delete_thread(&db, "A")?;
    assert_eq!(count(&db, "plot_thread_scene_links")?, 0);
    assert_eq!(count(&db, "plot_thread_branches")?, 0);
    rename_thread(&db, "B")?;
    snapshot["origin"] = json!("undo");
    snapshot["originalTransactionId"] = receipt["maintenanceTransactionId"].clone();
    plot_threads::restore_snapshot(&db, dto(call(snapshot.clone())))?;
    rename_thread(&db, "A")?;
    edit_marker(&db, "m")?;
    delete_thread(&db, "A")?;
    delete_thread(&db, "B")?;
    Ok(())
}

fn mutate(db: &Database, operation: &str, fields: Value) -> Result<Value> {
    let mut payload = call(fields);
    payload["operation"] = json!(operation);
    payload["surface"] = json!("manual");
    crate::codex_writes::agent_codex_mutate_impl(db, dto(payload))
}

fn edit_entry(db: &Database) -> Result<()> {
    let version = stamp(db, "codex_entries", "codex")?.0;
    agent_codex_update_impl(
        db,
        dto(json!({
            "projectId": PROJECT, "sessionId": SESSION, "entryId": "codex",
            "baseVersion": version, "name": "renamed",
        })),
    )?;
    Ok(())
}

fn tagged_entry(db: &Database) -> Result<()> {
    create_codex(db, "character", human())?;
    mutate(db, "tag.create", json!({"tagId": "tag", "name": "t"}))?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entry_tags (entry_id, tag_id) VALUES ('codex', 'tag')",
            [],
        )?;
        Ok(())
    })
}

fn tag_after_entry_delete() -> Result<()> {
    let db = db()?;
    tagged_entry(&db)?;
    delete_codex(&db, human())?;
    assert_eq!(count(&db, "codex_entry_tags")?, 0);
    mutate(&db, "tag.update", json!({"tagId": "tag", "name": "u"}))?;
    mutate(&db, "tag.delete", json!({"tagId": "tag"}))?;
    Ok(())
}

fn entry_after_tag_delete() -> Result<()> {
    let db = db()?;
    tagged_entry(&db)?;
    mutate(&db, "tag.delete", json!({"tagId": "tag"}))?;
    assert_eq!(count(&db, "codex_entry_tags")?, 0);
    edit_entry(&db)?;
    delete_codex(&db, human())?;
    Ok(())
}

fn entry_after_definition_delete() -> Result<()> {
    let db = db()?;
    create_codex(&db, "character", human())?;
    let definition = json!({"definitionId": "def", "typeSlug": "character", "name": "d"});
    mutate(&db, "detail.definition.create", definition)?;
    let value = json!({"entryId": "codex", "definitionId": "def", "value": "v"});
    mutate(&db, "detail.value.upsert", value)?;
    assert_eq!(count(&db, "codex_detail_values")?, 1);
    mutate(
        &db,
        "detail.definition.delete",
        json!({"definitionId": "def"}),
    )?;
    assert_eq!(count(&db, "codex_detail_values")?, 0);
    edit_entry(&db)?;
    delete_codex(&db, human())?;
    Ok(())
}

fn entry_after_phase_delete_and_undo() -> Result<()> {
    let db = db()?;
    create_codex(&db, "character", human())?;
    let definition = json!({"definitionId": "def", "typeSlug": "character", "name": "d"});
    mutate(&db, "detail.definition.create", definition)?;
    let phase = json!({
        "phaseId": "phase", "entryId": "codex", "label": "p",
        "detailOverrides": [{"definitionId": "def", "value": "o"}],
    });
    mutate(&db, "phase.create", phase.clone())?;
    assert_eq!(count(&db, "codex_phase_detail_overrides")?, 1);
    let version = stamp(&db, "codex_entry_phases", "phase")?.0;
    mutate(
        &db,
        "phase.delete",
        json!({"phaseId": "phase", "expectedVersion": version}),
    )?;
    assert_eq!(count(&db, "codex_phase_detail_overrides")?, 0);
    edit_entry(&db)?;
    mutate(&db, "phase.create", phase)?;
    edit_entry(&db)?;
    delete_codex(&db, human())?;
    mutate(
        &db,
        "detail.definition.delete",
        json!({"definitionId": "def"}),
    )?;
    Ok(())
}

fn edit_foreshadow(db: &Database, title: &str) -> Result<()> {
    let version = foreshadow_version(db)?;
    crate::foreshadow::update(
        db,
        "f".to_string(),
        dto(call(json!({"title": title, "baseVersion": version}))),
    )?;
    Ok(())
}

fn foreshadow_after_scene_delete_with_a_support_link() -> Result<()> {
    for gone in ["setup-scene", "payoff-scene"] {
        let db = db()?;
        create_node(&db, "setup-scene", "scene", None, "a0")?;
        create_node(&db, "payoff-scene", "scene", None, "a1")?;
        // The only product writer of a support link is the extraction apply, so
        // the rows are seeded before the foreshadow has a feed head.
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO foreshadows (id, project_id, title, created_at, updated_at)
                 VALUES ('f', ?1, 'F', 1, 1)",
                [PROJECT],
            )?;
            conn.execute_batch(
                "INSERT INTO foreshadow_setups
                   (id, foreshadow_id, scene_id, from_pos, to_pos, kind, created_at, updated_at)
                 VALUES ('s', 'f', 'setup-scene', 1, 2, 'mention', 1, 1);
                 INSERT INTO foreshadow_payoffs (id, foreshadow_id, scene_id, created_at, updated_at)
                 VALUES ('p', 'f', 'payoff-scene', 1, 1);
                 INSERT INTO foreshadow_setup_payoff_links
                   (foreshadow_id, setup_id, payoff_id, created_at)
                 VALUES ('f', 's', 'p', 1);",
            )?;
            Ok(())
        })?;
        // The first edit gives the foreshadow a head with the link in it.
        edit_foreshadow(&db, "G")?;
        delete_node(&db, gone)?;
        assert_eq!(count(&db, "foreshadow_setup_payoff_links")?, 0);
        edit_foreshadow(&db, "H")?;
        let version = foreshadow_version(&db)?;
        crate::foreshadow::delete(&db, dto(call(json!({"id": "f", "baseVersion": version}))))?;
    }
    Ok(())
}

type Case = fn() -> Result<()>;

#[test]
fn what_stays_after_a_cascading_delete_is_still_writable() {
    let cases: [(&str, Case); 7] = [
        ("scene delete > plot threads", plot_after_scene_delete),
        (
            "thread delete and undo > threads",
            plot_after_thread_delete_and_undo,
        ),
        ("entry delete > tag", tag_after_entry_delete),
        ("tag delete > entry", entry_after_tag_delete),
        ("definition delete > entry", entry_after_definition_delete),
        (
            "phase delete and undo > entry",
            entry_after_phase_delete_and_undo,
        ),
        (
            "scene delete > foreshadow",
            foreshadow_after_scene_delete_with_a_support_link,
        ),
    ];
    let refused = cases
        .iter()
        .filter_map(|(label, run)| run().err().map(|error| format!("{label}: {error:#}")))
        .collect::<Vec<_>>();
    assert!(refused.is_empty(), "{}", refused.join("\n"));
}

/// What the cases above can catch. The Codex writers compare the row with the
/// feed head and refuse an unreported change. The Plot and Foreshadow writers
/// take an update's `before` from the head, so their edits do not.
#[test]
fn which_of_those_edits_refuse_an_unreported_change() -> Result<()> {
    let db = db()?;
    create_node(&db, "scene", "scene", None, "a0")?;
    thread(&db, "A", "a0")?;
    marker(&db, "m", "A", "scene")?;
    tagged_entry(&db)?;
    create_foreshadow(&db)?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE plot_threads SET description = 'x' WHERE id = 'A';
             UPDATE plot_thread_scene_links SET note = 'x' WHERE id = 'm';
             UPDATE codex_tags SET name = 'x' WHERE id = 'tag';
             UPDATE codex_entries SET summary = 'x' WHERE id = 'codex';
             UPDATE foreshadows SET notes = 'x' WHERE id = 'f';",
        )?;
        Ok(())
    })?;
    let tag = mutate(&db, "tag.update", json!({"tagId": "tag", "name": "u"})).map(drop);
    for (label, result) in [("tag", tag), ("entry", edit_entry(&db))] {
        let error = format!("{:#}", result.expect_err(label));
        assert!(
            error.contains("NARRATIVE_CHANGE_FEED_DISCONTINUITY"),
            "{label}: {error}"
        );
    }
    rename_thread(&db, "A")?;
    edit_marker(&db, "m")?;
    edit_foreshadow(&db, "G")?;
    Ok(())
}
