use grimodex_core::SCHEMA_VERSION;
use grimodex_db::open::{open_workspace_sync, OpenDeps};
use grimodex_db::recovery::{export_safe_mode_diagnostics, WorkspaceOpenOutcome};
use grimodex_db::state::{GlobalSettingsPath, WorkspaceState};
use grimodex_db::{
    narrative_extraction::author_declaration_summary::{summary, READ_FAILED},
    Database,
};
use std::path::Path;
use std::{fs, sync::Mutex};

#[test]
fn safe_mode_diagnostics_file_excludes_the_summary() -> anyhow::Result<()> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_nanos();
    let root = std::env::temp_dir().join(format!("grim-diagnostics-{stamp}"));
    let workspace = root.join("workspace");
    fs::create_dir_all(&workspace)?;
    let path = workspace.join("grimodex.db");
    exercise_summary(&path)?;
    rusqlite::Connection::open(&path)?.pragma_update(None, "user_version", SCHEMA_VERSION + 1)?;
    let state = WorkspaceState {
        inner: Mutex::new(None),
        safe_mode: Default::default(),
        switching: grimodex_db::WorkspaceLifecycleCompatibilityView::new(false),
        open_lock: Mutex::new(Default::default()),
    };
    let settings = GlobalSettingsPath {
        path: root.join("global-settings.json"),
        write_lock: Mutex::new(()),
    };
    let mut deps = OpenDeps {
        gs_path: &settings,
        on_swapped: &mut || {},
    };
    let outcome = open_workspace_sync(&state, &mut deps, &workspace.to_string_lossy())?;
    assert!(matches!(outcome, WorkspaceOpenOutcome::SafeMode { .. }));
    let text = fs::read_to_string(export_safe_mode_diagnostics(&state)?)?;
    let data: serde_json::Value = serde_json::from_str(&text)?;
    assert!(text.contains("\"version\""));
    assert!(data["workspacePath"]
        .as_str()
        .unwrap()
        .contains(workspace.to_str().unwrap()));
    assert_eq!(traces(&text, 1543), Vec::<String>::new());
    drop(state);
    fs::remove_dir_all(root)?;
    Ok(())
}

fn exercise_summary(path: &Path) -> anyhow::Result<()> {
    let db = Database::new(path)?;
    db.migrate()?;
    let execute = |sql: &str| db.with_conn(|conn| Ok(conn.execute_batch(sql)?));
    execute("INSERT INTO projects(id, title) VALUES ('output-project', 'Output project');
        INSERT INTO events(id, project_id, title)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1543)
        SELECT 'output-event-' || printf('%06d', i), 'output-project', 'output-title-' || printf('%06d', i) FROM n;
        UPDATE events SET id='private-marker-diagnostics-id', title='private-marker-diagnostics-title',
            note='private-marker-diagnostics-note', detail='private-marker-diagnostics-detail' WHERE id='output-event-000001';")?;
    let read = || summary(&db, "output-project");
    let success = read()?;
    assert_eq!(success["undeterminable"], 1543);
    let found = traces(&success.to_string(), 1543);
    assert!(found.contains(&"undeterminable".to_owned()) && found.contains(&"1543".to_owned()));
    execute("ALTER TABLE undo_journal RENAME TO undo_journal_unavailable")?;
    let failure = read().unwrap_err();
    execute("ALTER TABLE undo_journal_unavailable RENAME TO undo_journal")?;
    assert_eq!(failure.to_string(), READ_FAILED);
    assert_eq!(read()?, success);
    Ok(())
}

const WORDS: &[&str] = &[
    "author_declaration_summary",
    "authorDeclarationSummary",
    "AUTHOR_DECLARATION_SUMMARY_FAILED",
    "notHandMade",
    "undeterminable",
    "notCounted",
    "fieldsUndeterminable",
    "matchedConfirmed",
    "matchedNotConfirmed",
    "textSame",
    "titleOnlyDiffers",
    "noteOnlyDiffers",
    "titleAndNoteDiffer",
    "textNotComparable",
    "titleCompared",
    "noteCompared",
    "private-marker-",
    "candidatePending",
    "notComparable",
    "notComparableByReason",
    "declarationOnly",
    "sceneNotInScope",
    "runNotCompleted",
    "sceneNotInSnapshot",
    "bodyVersionMismatch",
    "noBoundScene",
];

#[test]
fn detects_text_keys_and_work_marker() {
    let keys = [
        "textSame",
        "titleOnlyDiffers",
        "noteOnlyDiffers",
        "titleAndNoteDiffer",
        "textNotComparable",
        "titleCompared",
        "noteCompared",
    ];
    assert_eq!(traces(&serde_json::json!(keys).to_string(), 1543), keys);
    assert_eq!(
        traces(r#""private-marker-diagnostics-note""#, 1543),
        ["private-marker-"]
    );
}

fn traces(text: &str, count: i64) -> Vec<String> {
    // 元の JSON の数値に加え、鍵と文字列のエスケープを解いた形も調べる。
    fn decode(value: &serde_json::Value, out: &mut String) {
        match value {
            serde_json::Value::Object(map) => {
                for (key, value) in map {
                    out.push('\n');
                    out.push_str(key);
                    decode(value, out);
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    decode(item, out);
                }
            }
            serde_json::Value::String(s) => {
                out.push('\n');
                out.push_str(s);
            }
            _ => (),
        }
    }
    let mut both = text.to_owned();
    let body = text.split_once("\r\n\r\n").map_or(text, |(_, body)| body);
    decode(&serde_json::from_str(body).expect("JSON"), &mut both);
    let mut found: Vec<_> = WORDS
        .iter()
        .filter(|word| both.contains(**word))
        .map(|word| (*word).to_owned())
        .collect();
    let joined = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    for number in [
        count.to_string(),
        format!("{},{:03}", count / 1000, count % 1000),
    ] {
        if both.match_indices(number.as_str()).any(|(at, _)| {
            !joined(both[..at].chars().next_back())
                && !joined(both[at + number.len()..].chars().next())
        }) {
            found.push(count.to_string());
            break;
        }
    }
    found
}
