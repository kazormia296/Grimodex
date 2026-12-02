use super::*;
use std::collections::{BTreeSet, HashSet};

const PHASE_HIDDEN_FIXTURE: &str =
    include_str!("../../../tests/fixtures/phase-hidden-scope-cases.json");

#[test]
fn mcp_reads_match_shared_phase_hidden_fixture() -> Result<()> {
    let fixture: serde_json::Value = serde_json::from_str(PHASE_HIDDEN_FIXTURE)?;
    assert_eq!(fixture["schemaVersion"], 1);
    let cases = fixture["cases"].as_array().context("fixture cases array")?;
    let expected_cases: Vec<_> = cases
        .iter()
        .filter(|case| case["expectedMcp"].is_object())
        .collect();
    assert!(expected_cases.len() >= 14);

    let database = grimodex_db::Database::new(std::path::Path::new(":memory:"))?;
    database.migrate()?;
    database.with_conn(|conn| {
        // Fixture anchors and projects are not resolved by MCP reads; load their stored IDs
        // without requiring unrelated project or scene rows, then restore production FK mode.
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        let mut missing_phase_entries = Vec::new();
        for case in expected_cases {
            let case_id = case["id"].as_str().context("case id")?;
            let entries = case["entries"].as_array().context("entries array")?;
            let phases = case["phases"].as_array().context("phases array")?;
            let expected = &case["expectedMcp"];
            let known_entry_ids: HashSet<&str> = entries
                .iter()
                .map(|entry| entry["id"].as_str().context("entry id"))
                .collect::<Result<_>>()?;

            conn.execute_batch("DELETE FROM codex_entry_phases; DELETE FROM codex_entries;")?;
            for entry in entries {
                conn.execute(
                    "INSERT INTO codex_entries
                     (id, project_id, type, name, context_mode, summary, content)
                     VALUES (?1, 'p1', 'character', ?1, ?2, ?3, ?4)",
                    params![
                        entry["id"].as_str().context("entry id")?,
                        entry["contextMode"].as_str().context("entry contextMode")?,
                        entry["summary"].as_str().context("entry summary")?,
                        entry["content"].as_str().context("entry content")?,
                    ],
                )?;
            }
            for phase in phases {
                let entry_id = phase["entryId"].as_str().context("phase entryId")?;
                if !known_entry_ids.contains(entry_id) {
                    missing_phase_entries.push(case_id.to_owned());
                    continue;
                }
                conn.execute(
                    "INSERT INTO codex_entry_phases
                     (id, entry_id, anchor_node_id, created_at, label,
                      context_mode_override, summary_override)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        phase["id"].as_str().context("phase id")?,
                        entry_id,
                        phase["anchorNodeId"].as_str(),
                        phase["createdAt"].as_str().context("phase createdAt")?,
                        phase["label"].as_str().context("phase label")?,
                        phase["contextModeOverride"].as_str(),
                        phase["summaryOverride"].as_str(),
                    ],
                )?;
            }

            let expected_list: BTreeSet<String> = expected["list"]
                .as_array()
                .context("expectedMcp.list array")?
                .iter()
                .map(|id| {
                    id.as_str()
                        .context("expected list entry id")
                        .map(str::to_owned)
                })
                .collect::<Result<_>>()?;
            let actual_list: BTreeSet<String> =
                list_codex_entries(conn, "p1", &CodexFilter::default())?
                    .into_iter()
                    .map(|entry| entry.id)
                    .collect();
            assert_eq!(actual_list, expected_list, "list for {case_id}");

            for (entry_id, expected_phases) in expected["get"]
                .as_object()
                .context("expectedMcp.get object")?
            {
                if expected_phases.is_null() {
                    assert!(
                        get_codex_entry_full(conn, "p1", entry_id).is_err(),
                        "get for {entry_id} in {case_id}"
                    );
                    continue;
                }
                let expected_ids: Vec<String> = expected_phases
                    .as_array()
                    .context("expected phase id array")?
                    .iter()
                    .map(|id| id.as_str().context("expected phase id").map(str::to_owned))
                    .collect::<Result<_>>()?;
                let actual_ids: Vec<String> = get_codex_entry_full(conn, "p1", entry_id)?
                    .phases
                    .into_iter()
                    .map(|phase| phase.id)
                    .collect();
                assert_eq!(actual_ids, expected_ids, "get for {entry_id} in {case_id}");
            }
        }
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        if !missing_phase_entries.is_empty() {
            eprintln!("Fixture phases skipped for missing entries in: {missing_phase_entries:?}");
        }
        Ok(())
    })?;
    Ok(())
}
