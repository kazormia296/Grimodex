use rusqlite::{Connection, OptionalExtension};

pub const CODEX_STATE_CHANGES: &str = "codex_state_changes";
pub const CODEX_STATE_CAPTURES: &str = "codex_state_captures";
pub const CODEX_STATE_V56_DDL: &str = include_str!("codex_state_v56.sql");

pub fn has_v56_codex_state_storage(conn: &Connection) -> anyhow::Result<bool> {
    let mut query =
        conn.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?1")?;
    let mut definitions = CODEX_STATE_V56_DDL.split_terminator(';');
    for name in [CODEX_STATE_CHANGES, CODEX_STATE_CAPTURES] {
        let Some(ddl) = definitions.next() else {
            return Ok(false);
        };
        let expected = ddl.trim().replacen(" IF NOT EXISTS", "", 1);
        let actual: Option<String> = query.query_row([name], |row| row.get(0)).optional()?;
        if !actual.is_some_and(|sql| {
            sql.split_ascii_whitespace()
                .eq(expected.split_ascii_whitespace())
        }) {
            return Ok(false);
        }
    }
    Ok(definitions.all(|ddl| ddl.trim().is_empty()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::ffi::{SQLITE_CONSTRAINT_CHECK, SQLITE_CONSTRAINT_UNIQUE};

    fn database(ddl: &str) -> rusqlite::Result<Connection> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE codex_entries(id TEXT PRIMARY KEY);
             CREATE TABLE projects(id TEXT PRIMARY KEY);
             INSERT INTO codex_entries VALUES ('entry');
             INSERT INTO projects VALUES ('project');",
        )?;
        conn.execute_batch(ddl)?;
        Ok(conn)
    }

    #[test]
    fn missing_tables_are_rejected() -> anyhow::Result<()> {
        assert!(!has_v56_codex_state_storage(&database("")?)?);
        Ok(())
    }

    #[test]
    fn accepts_ddl_before_and_after_reapplication() -> anyhow::Result<()> {
        let conn = database(CODEX_STATE_V56_DDL)?;
        assert!(has_v56_codex_state_storage(&conn)?);
        conn.execute_batch(CODEX_STATE_V56_DDL)?;
        assert!(has_v56_codex_state_storage(&conn)?);
        Ok(())
    }

    #[test]
    fn whitespace_and_if_not_exists_do_not_affect_the_shape() -> anyhow::Result<()> {
        let ddl = CODEX_STATE_V56_DDL
            .replace(" IF NOT EXISTS", "")
            .replace('\n', " ");
        assert!(has_v56_codex_state_storage(&database(&ddl)?)?);
        Ok(())
    }

    #[test]
    fn ideographic_space_between_column_name_and_type_is_rejected() -> anyhow::Result<()> {
        let ddl = CODEX_STATE_V56_DDL
            .replacen("state_json TEXT", "state_json\u{3000}TEXT", 1)
            .replacen("body_json TEXT", "body_json\u{3000}TEXT", 1);
        assert!(ddl.contains("state_json\u{3000}TEXT"));
        assert!(ddl.contains("body_json\u{3000}TEXT"));
        assert!(!has_v56_codex_state_storage(&database(&ddl)?)?);
        Ok(())
    }

    #[test]
    fn missing_capture_column_is_rejected() -> anyhow::Result<()> {
        let ddl = CODEX_STATE_V56_DDL.replace("body_json TEXT NOT NULL,", "");
        assert!(!has_v56_codex_state_storage(&database(&ddl)?)?);
        Ok(())
    }

    #[test]
    fn missing_occurrence_uniqueness_is_rejected() -> anyhow::Result<()> {
        let ddl = CODEX_STATE_V56_DDL.replace(",\n    UNIQUE (entry_id, occurrence_key)", "");
        assert!(!has_v56_codex_state_storage(&database(&ddl)?)?);
        Ok(())
    }

    #[test]
    fn non_cascading_entry_reference_is_rejected() -> anyhow::Result<()> {
        let ddl =
            CODEX_STATE_V56_DDL.replace("codex_entries(id) ON DELETE CASCADE", "codex_entries(id)");
        assert!(!has_v56_codex_state_storage(&database(&ddl)?)?);
        Ok(())
    }

    const INSERT_CHANGE: &str =
        "INSERT INTO codex_state_changes VALUES (?1, 'entry', 'key', ?2, '{}')";

    #[test]
    fn duplicate_occurrence_for_same_entry_fails() -> rusqlite::Result<()> {
        let conn = database(CODEX_STATE_V56_DDL)?;
        conn.execute(INSERT_CHANGE, ("first", 1))?;
        let err = conn.execute(INSERT_CHANGE, ("second", 1)).unwrap_err();
        assert_eq!(
            err.sqlite_error().map(|e| e.extended_code),
            Some(SQLITE_CONSTRAINT_UNIQUE)
        );
        Ok(())
    }

    #[test]
    fn zero_and_text_versions_fail() -> rusqlite::Result<()> {
        let conn = database(CODEX_STATE_V56_DDL)?;
        for result in [
            conn.execute(INSERT_CHANGE, ("zero", 0)),
            conn.execute(INSERT_CHANGE, ("text", "invalid")),
        ] {
            let err = result.unwrap_err();
            assert_eq!(
                err.sqlite_error().map(|e| e.extended_code),
                Some(SQLITE_CONSTRAINT_CHECK)
            );
        }
        Ok(())
    }

    #[test]
    fn deleting_parents_cascades_to_their_own_rows() -> rusqlite::Result<()> {
        let conn = database(CODEX_STATE_V56_DDL)?;
        conn.execute(INSERT_CHANGE, ("first", 1))?;
        conn.execute_batch(
            "INSERT INTO codex_state_captures VALUES ('project', 'edit', 'owner', 'part', '{}');
             DELETE FROM codex_entries;",
        )?;
        let changes = "SELECT count(*) FROM codex_state_changes";
        let captures = "SELECT count(*) FROM codex_state_captures";
        assert_eq!(conn.query_row(changes, [], |r| r.get::<_, i64>(0))?, 0);
        assert_eq!(conn.query_row(captures, [], |r| r.get::<_, i64>(0))?, 1);
        conn.execute_batch("DELETE FROM projects;")?;
        assert_eq!(conn.query_row(captures, [], |r| r.get::<_, i64>(0))?, 0);
        Ok(())
    }
}
