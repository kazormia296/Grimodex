use super::*;

/// 画面の集計（`knowledgeSummaryStats.test.ts`）と共有する、保存された状態と期待値の表。
const SUMMARY_ATTRIBUTION_CASES: &str =
    include_str!("../../../tests/fixtures/summary-attribution-cases.json");

fn insert_case_rows(conn: &Connection, case: &serde_json::Value) -> Result<()> {
    for entry in case["entries"].as_array().context("entries array")? {
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, context_mode, summary)
             VALUES (?1, 'p1', ?2, ?3)",
            params![
                entry["id"].as_str().context("entry id")?,
                entry["contextMode"].as_str().context("entry contextMode")?,
                entry["summary"].as_str().context("entry summary")?,
            ],
        )?;
    }
    for phase in case["phases"].as_array().context("phases array")? {
        conn.execute(
            "INSERT INTO codex_entry_phases
             (id, entry_id, context_mode_override, summary_override)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                phase["id"].as_str().context("phase id")?,
                phase["entryId"].as_str().context("phase entryId")?,
                phase["contextModeOverride"].as_str(),
                phase["summaryOverride"]
                    .as_str()
                    .context("phase summaryOverride")?,
            ],
        )?;
    }
    for (index, span) in case["spans"]
        .as_array()
        .context("spans array")?
        .iter()
        .enumerate()
    {
        conn.execute(
            "INSERT INTO authorship_spans
             (id, codex_entry_id, phase_id, source, model, from_pos, to_pos)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                format!("span-{index}"),
                span["entryId"].as_str().context("span entryId")?,
                span["phaseId"].as_str(),
                span["source"].as_str().context("span source")?,
                span["model"].as_str(),
                span["fromPos"].as_i64().context("span fromPos")?,
                span["toPos"].as_i64().context("span toPos")?,
            ],
        )?;
    }
    Ok(())
}

#[test]
fn get_attribution_report_matches_shared_summary_cases() -> Result<()> {
    let fixture: serde_json::Value = serde_json::from_str(SUMMARY_ATTRIBUTION_CASES)?;
    assert_eq!(fixture["schemaVersion"], 1);
    let cases = fixture["cases"].as_array().context("fixture cases array")?;

    let mut actual = Vec::new();
    let mut expected = Vec::new();
    for case in cases {
        let id = case["id"].as_str().context("case id")?;
        let conn = make_simple_db();
        insert_case_rows(&conn, case)?;
        let report = get_attribution_report(&conn, "p1", None)?;
        let ai = report.by_source.iter().find(|row| row.source == "ai");
        let (chars, spans) = ai.map_or((0, 0), |row| (row.char_count, row.span_count));
        actual.push((id, chars, spans, report.total_char_count));

        let chars = case["expected"]["ai"].as_i64().context("expected ai")?;
        let spans = case["expected"]["mcpSpans"]
            .as_i64()
            .context("expected mcpSpans")?;
        // この表の場合は AI の行だけを数えるので、全体の文字数も同じ値になる。
        expected.push((id, chars, spans, chars));
    }

    // 画面の AI が作る形と、比較の 2 つの形は表に必ず置く。
    for id in [
        "marks-without-summary-row",
        "summary-sentinel-row-with-marks",
        "model-named-row-with-marks",
    ] {
        assert!(actual.iter().any(|row| row.0 == id), "{id}");
    }
    // (case, AI の文字数, AI の件数, 全体の文字数)
    assert_eq!(actual, expected);
    Ok(())
}
