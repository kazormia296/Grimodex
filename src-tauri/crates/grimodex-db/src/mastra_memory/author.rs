//! Narrow author controls for one project's memory. Settings express preferences;
//! authorization for background sends is checked separately by the sender.
use super::{require_id, session_project, MemoryRefusal};
use crate::Database;
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const SETTING_KEY: &str = "mastra.memory";

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthorMemorySettings {
    observational_memory: bool,
    semantic_recall: bool,
    working_memory: bool,
    memory_model: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "key",
    content = "value",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum SettingChange {
    ObservationalMemory(bool),
    SemanticRecall(bool),
    WorkingMemory(bool),
    MemoryModel(String),
}

fn require_project(conn: &Connection, project_id: &str) -> Result<()> {
    require_id(project_id)?;
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",
        [project_id],
        |row| row.get(0),
    )?;
    anyhow::ensure!(exists, MemoryRefusal::ScopeMismatch);
    Ok(())
}

fn check_settings(settings: &AuthorMemorySettings) -> Result<()> {
    let model = &settings.memory_model;
    anyhow::ensure!(
        model.trim() == model && !model.chars().any(char::is_control),
        MemoryRefusal::InvalidRequest
    );
    Ok(())
}

fn project_settings(conn: &Connection, project_id: &str) -> Result<AuthorMemorySettings> {
    require_project(conn, project_id)?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM project_settings WHERE project_id=?1 AND key=?2",
            params![project_id, SETTING_KEY],
            |row| row.get(0),
        )
        .optional()?;
    // Treat invalid persisted preferences as all off. An explicit author edit can repair them.
    Ok(raw
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .filter(|settings| check_settings(settings).is_ok())
        .unwrap_or_default())
}

fn setting_set(
    conn: &Connection,
    project_id: &str,
    change: SettingChange,
) -> Result<AuthorMemorySettings> {
    let mut settings = project_settings(conn, project_id)?;
    match change {
        SettingChange::ObservationalMemory(enabled) => settings.observational_memory = enabled,
        SettingChange::SemanticRecall(enabled) => settings.semantic_recall = enabled,
        SettingChange::WorkingMemory(enabled) => settings.working_memory = enabled,
        SettingChange::MemoryModel(model) => settings.memory_model = model,
    }
    check_settings(&settings)?;
    conn.execute(
        "INSERT INTO project_settings(project_id,key,value) VALUES(?1,?2,?3)
             ON CONFLICT(project_id,key) DO UPDATE SET value=excluded.value
             WHERE project_settings.value IS NOT excluded.value",
        params![project_id, SETTING_KEY, serde_json::to_string(&settings)?],
    )?;
    Ok(settings)
}

fn note_get(conn: &Connection, project_id: &str) -> Result<Option<String>> {
    require_project(conn, project_id)?;
    Ok(conn
        .query_row(
            "SELECT working_memory FROM mastra_resources WHERE project_id=?1",
            [project_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}

fn note_set(conn: &Connection, project_id: &str, note: Option<String>) -> Result<()> {
    require_project(conn, project_id)?;
    if let Some(note) = note.filter(|note| !note.is_empty()) {
        conn.execute(
                "INSERT INTO mastra_resources(id,project_id,working_memory) VALUES(?1,?2,?3)
                 ON CONFLICT(project_id) DO UPDATE SET working_memory=excluded.working_memory,
                 updated_at=datetime('now') WHERE mastra_resources.working_memory IS NOT excluded.working_memory",
                params![uuid::Uuid::new_v4().to_string(), project_id, note],
            )?;
    } else {
        conn.execute(
            "UPDATE mastra_resources SET working_memory=NULL,updated_at=datetime('now')
                 WHERE project_id=?1 AND working_memory IS NOT NULL",
            [project_id],
        )?;
    }
    Ok(())
}

fn observations_clear(conn: &Connection, project_id: &str, thread_id: &str) -> Result<()> {
    require_project(conn, project_id)?;
    anyhow::ensure!(
        session_project(conn, thread_id)?.as_deref() == Some(project_id),
        MemoryRefusal::ScopeMismatch
    );
    conn.execute(
        "DELETE FROM mastra_observational_memory WHERE scope='thread' AND thread_id=?1",
        [thread_id],
    )?;
    // @mastra/core also reads cursors and extracted values from this thread
    // metadata key. Preserve all non-OM metadata, including other SDK keys.
    conn.execute(
        "UPDATE mastra_thread_metadata
         SET metadata_json=json_remove(metadata_json,'$.mastra.om')
         WHERE session_id=?1 AND json_type(metadata_json,'$.mastra.om') IS NOT NULL",
        [thread_id],
    )?;
    Ok(())
}

pub enum Command {
    GetSettings,
    SetSetting(SettingChange),
    GetNote,
    SetNote(Option<String>),
    ClearObservations { thread_id: String },
}

/// Keep the workspace database transaction through the caller's profile check.
/// The policy lock is acquired only for the final commit, after the SQL work.
pub fn execute(
    db: &Database,
    project_id: &str,
    command: Command,
    commit: impl FnOnce(Transaction<'_>) -> Result<()>,
) -> Result<Value> {
    let behavior = match command {
        Command::GetSettings | Command::GetNote => TransactionBehavior::Deferred,
        _ => TransactionBehavior::Immediate,
    };
    db.with_conn_mut(|conn| {
        let tx = conn.transaction_with_behavior(behavior)?;
        let result = match command {
            Command::GetSettings => serde_json::to_value(project_settings(&tx, project_id)?)?,
            Command::SetSetting(change) => {
                serde_json::to_value(setting_set(&tx, project_id, change)?)?
            }
            Command::GetNote => serde_json::to_value(note_get(&tx, project_id)?)?,
            Command::SetNote(note) => {
                note_set(&tx, project_id, note)?;
                Value::Null
            }
            Command::ClearObservations { thread_id } => {
                observations_clear(&tx, project_id, &thread_id)?;
                Value::Null
            }
        };
        commit(tx)?;
        Ok(result)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::Path;

    #[test]
    fn invalid_stored_preferences_fail_closed_and_can_be_repaired_one_field_at_a_time() -> Result<()>
    {
        let db = Database::new(Path::new(":memory:"))?;
        db.migrate()?;
        db.with_conn(|conn| {
            conn.execute("INSERT INTO projects(id,title) VALUES ('p','P')", [])?;
            conn.execute(
                "INSERT INTO project_settings(project_id,key,value) VALUES('p',?1,?2)",
                params![SETTING_KEY, r#"{"observationalMemory":true,"workingMemory":true,"semanticRecall":true,"memoryModel":3}"#],
            )?;
            Ok(())
        })?;
        let run = |command| execute(&db, "p", command, |tx| Ok(tx.commit()?));
        let defaults = json!({
            "workingMemory": false, "observationalMemory": false, "semanticRecall": false, "memoryModel": ""
        });
        assert_eq!(run(Command::GetSettings)?, defaults);
        let mut fixed = defaults;
        fixed["semanticRecall"] = json!(true);
        assert_eq!(
            run(Command::SetSetting(SettingChange::SemanticRecall(true)))?,
            fixed
        );
        assert_eq!(run(Command::GetSettings)?, fixed);

        let revoked = execute(
            &db,
            "p",
            Command::SetNote(Some("synthetic".into())),
            |_tx| anyhow::bail!("revoked at commit"),
        );
        assert!(revoked.is_err());
        assert_eq!(run(Command::GetNote)?, Value::Null);
        Ok(())
    }
}
