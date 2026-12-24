mod chronicle_snapshot;
mod convert;
mod db;
mod license_gate;
mod profile_gate;
mod profile_state;
mod reply_lease;
mod sanitize;
mod server;
mod tools;

// Re-export the `Parser` trait so the main app's `mcp` subcommand branch can
// call `grimodex_mcp::Cli::parse_from(...)` without taking a direct clap dep.
pub use clap::Parser;
use std::path::{Path, PathBuf};

#[derive(Parser, Debug)]
#[command(name = "grimodex-mcp", about = "Grimodex MCP server")]
pub struct Cli {
    #[arg(short, long, help = "Path to the Grimodex workspace directory")]
    pub workspace: PathBuf,
    #[arg(
        long,
        value_name = "ABSOLUTE_PATH",
        help = "Path to license.json (defaults to the legacy Grimodex app data directory)"
    )]
    pub license_file: Option<PathBuf>,
    #[arg(
        long,
        value_name = "ABSOLUTE_PATH",
        help = "Path to profile-egress.json (the profile restriction state; written by the Grimodex app)"
    )]
    pub profile_egress_file: Option<PathBuf>,
    #[arg(short, long, help = "Project ID (defaults to first project in DB)")]
    pub project: Option<String>,
    #[arg(long, help = "Read-only mode (disables write tools)")]
    pub readonly: bool,
    #[arg(
        long,
        help = "Allow switching between all projects in the workspace via select_project (local/trusted clients only; widens scope to the whole DB)"
    )]
    pub all_projects: bool,
    #[arg(long, help = "Enable verbose logging")]
    pub verbose: bool,
}

fn startup_policy_snapshot(
    conn: &rusqlite::Connection,
    project_id: &str,
) -> anyhow::Result<grimodex_core::policy::AiPolicyToggles> {
    match grimodex_core::policy::load_policy(conn, project_id) {
        Ok(policy) => Ok(policy.toggles),
        Err(grimodex_core::policy::PolicyLoadError::ProjectNotFound) => {
            Ok(grimodex_core::policy::ParsedAiPolicy::invalid().toggles)
        }
        Err(error) => Err(error.into()),
    }
}

#[cfg(debug_assertions)]
fn dev_entry_enabled() -> bool {
    std::env::var_os("GRIMODEX_MCP_DEV_ENTRY").as_deref() == Some(std::ffi::OsStr::new("1"))
}

#[cfg(debug_assertions)]
pub(crate) fn test_panic_enabled() -> bool {
    std::env::var_os("GRIMODEX_MCP_TEST_PANIC_AFTER_START").is_some()
}

#[cfg(not(debug_assertions))]
fn dev_entry_enabled() -> bool {
    false
}

/// 標準エラーの出し方を選ぶためだけに使う。
#[cfg(debug_assertions)]
pub fn fixed_stderr_enabled() -> bool {
    dev_entry_enabled()
}

#[cfg(not(debug_assertions))]
pub fn fixed_stderr_enabled() -> bool {
    false
}

/// 標準エラーの固定の 1 行を書く。書けなくても panic しない。
pub(crate) fn write_fixed_stderr_line(line: &str) {
    use std::io::Write;
    let _ = writeln!(std::io::stderr(), "{line}");
}

/// 試験の build だけの口。起動の後に panic を起こす（既定では何もしない）。
#[cfg(debug_assertions)]
fn panic_after_start() {
    if test_panic_enabled() {
        panic!("test panic");
    }
}

#[cfg(not(debug_assertions))]
fn panic_after_start() {}

/// 切断の種類の名前（file の log にだけ残す。詳細の文は残さない）。
fn waiting_kind(error: &tokio::task::JoinError) -> &'static str {
    if error.is_panic() {
        "ServicePanicked"
    } else {
        "ServiceCancelled"
    }
}

/// Run the stdio MCP server to completion.
///
/// Async entry point. The caller (either the standalone `[[bin]]` shim or the
/// main app's `mcp` subcommand branch) supplies the parsed [`Cli`]. The
/// `tracing-appender` worker guard is created and kept alive **inside this
/// function's scope** on purpose: callers that `std::process::exit` after this
/// returns would skip the guard's `Drop` (and thus skip the final log flush)
/// if it lived in their frame instead.
pub async fn run(cli: Cli) -> anyhow::Result<()> {
    let fixed_stderr = dev_entry_enabled();
    if cli
        .profile_egress_file
        .as_deref()
        .is_some_and(|path| !path.is_absolute())
    {
        if fixed_stderr {
            // 仮の文
            write_fixed_stderr_line("grimodex-mcp: failed to start");
        }
        anyhow::bail!("--profile-egress-file must be an absolute path");
    }

    // Logging: stderr (stdout is the MCP transport) plus a daily-rotated
    // file under `~/.grimodex/logs/lint-mcp-*.log`. The Linter design
    // doc requires Tauri and MCP to write to *separate* files because
    // they run in different processes and would clash on a shared one.
    let level = if cli.verbose { "debug" } else { "info" };
    let env_filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(level));

    // Keep the guard alive for this function's lifetime. Dropping it flushes
    // pending lines synchronously; binding to `_` would discard logs.
    let _log_guard = init_mcp_logging(env_filter, fixed_stderr);

    // Electron owns its userData directory, which can differ from Tauri's
    // historical app-data location. Resolve the optional main-process-owned
    // override once at startup; individual write calls still re-read the file
    // so activation changes take effect without restarting the MCP process.
    let profile_paths = profile_gate::resolve_profile_paths(
        cli.profile_egress_file.as_deref(),
        cli.license_file.as_deref(),
    );
    let license_file_path = license_gate::resolve_license_file_path(cli.license_file)
        .map_err(|error| startup_error(error, fixed_stderr, "LicenseFilePath"))?;

    if dev_entry_enabled() {
        let handler = server::thin_server::ThinServer::new(
            profile_paths,
            cli.workspace,
            cli.project,
            cli.all_projects,
            cli.readonly,
            license_file_path,
        );
        let (stdin, stdout) = rmcp::transport::io::stdio();
        let transport = rmcp::transport::async_rw::AsyncRwTransport::new_server(stdin, stdout);
        let service = rmcp::serve_server(handler, reply_lease::LeasedTransport::new(transport))
            .await
            .map_err(|error| startup_error(error.into(), fixed_stderr, "ServeStart"))?;
        if fixed_stderr {
            // 仮の文
            write_fixed_stderr_line("grimodex-mcp: started");
        }
        panic_after_start();
        service.waiting().await.inspect_err(|error| {
            if fixed_stderr {
                tracing::error!(
                    kind = waiting_kind(error),
                    "MCP service stopped with an error"
                );
                // 仮の文
                write_fixed_stderr_line("grimodex-mcp: stopped because of an error");
            }
        })?;
        return Ok(());
    }

    let OpenedWork {
        _workspace_lease,
        conn,
        readonly,
        project_id,
        policy,
    } = open_work(&cli.workspace, cli.project, cli.readonly)
        .map_err(|error| startup_error(error, fixed_stderr, "OpenWork"))?;
    let session_id = uuid::Uuid::new_v4().to_string();

    tracing::info!(
        project_id = %project_id,
        workspace = %cli.workspace.display(),
        readonly,
        all_projects = cli.all_projects,
        session_id = %session_id,
        knowledge_write = policy.knowledge_write,
        profile_paths_resolved = profile_paths.is_some(),
        "Starting Grimodex MCP server"
    );

    // Build and run server
    let handler = server::GrimodexServer::new_with_license_file(
        conn,
        project_id,
        cli.all_projects,
        readonly,
        session_id,
        policy,
        license_file_path,
    )
    .with_profile_paths(profile_paths);
    let (stdin, stdout) = rmcp::transport::io::stdio();
    let service = rmcp::serve_server(handler, (stdin, stdout))
        .await
        .map_err(|error| startup_error(error.into(), fixed_stderr, "ServeStart"))?;
    panic_after_start();
    service.waiting().await.inspect_err(|error| {
        if fixed_stderr {
            tracing::error!(
                kind = waiting_kind(error),
                "MCP service stopped with an error"
            );
            // 仮の文
            write_fixed_stderr_line("grimodex-mcp: stopped because of an error");
        }
    })?;

    Ok(())
}

struct OpenedWork {
    conn: rusqlite::Connection,
    readonly: bool,
    project_id: String,
    policy: grimodex_core::policy::AiPolicyToggles,
    _workspace_lease: grimodex_db::workspace_lease::WorkspaceLease,
}

fn open_work(
    workspace: &Path,
    project: Option<String>,
    readonly: bool,
) -> anyhow::Result<OpenedWork> {
    // Validate workspace
    let db_path = workspace.join("grimodex.db");
    if !db_path.exists() {
        anyhow::bail!(
            "grimodex.db not found in workspace: {}",
            workspace.display()
        );
    }
    // Hold a shared workspace lease for the MCP process lifetime so Electron
    // migration / restore cannot replace the live DB out from under us.
    let _workspace_lease =
        grimodex_db::workspace_lease::try_acquire_shared(workspace).map_err(|error| {
            anyhow::anyhow!(
                "failed to acquire workspace shared lease ({}): {error}",
                error.code()
            )
        })?;

    let (conn, readonly, _) = open_connection(&db_path, readonly)?;

    // Resolve the initial project. In --all-projects mode this is just the
    // starting "current" project (the agent can switch via select_project);
    // --project is honored as the initial selection when given.
    let project_id = match project {
        Some(id) => id,
        None => db::get_first_project_id(&conn)?,
    };

    let policy = startup_policy_snapshot(&conn, &project_id)?;
    Ok(OpenedWork {
        conn,
        readonly,
        project_id,
        policy,
        _workspace_lease,
    })
}

fn open_connection(
    db_path: &Path,
    mut readonly: bool,
) -> anyhow::Result<(rusqlite::Connection, bool, bool)> {
    let conn = db::open_db(db_path)?;

    // Schema skew guard: MCP opens the DB without the desktop migration
    // supervisor, so writes require the current SCHEMA_VERSION marker and a
    // complete current-schema checkpoint (including Native-owned tables such
    // as narrative_runtime_policy). Previous markers stay read-only until a
    // full desktop migration advances the stamp.
    let user_version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let schema_write_compatible = match schema_allows_writes(&conn, user_version) {
        Ok(compatible) => compatible,
        Err(error) => {
            tracing::warn!(
                user_version,
                expected = grimodex_core::SCHEMA_VERSION,
                error = %error,
                "Schema compatibility probe failed; forcing readonly mode"
            );
            false
        }
    };
    if !schema_write_compatible {
        tracing::warn!(
            user_version,
            expected = grimodex_core::SCHEMA_VERSION,
            "Schema version or checkpoint mismatch; forcing readonly mode"
        );
        readonly = true;
    }

    // 3 つ目は、版の確認で読み取り専用に落とした時だけ真。標準エラーの行は呼び手が出す。
    Ok((conn, readonly, !schema_write_compatible))
}

fn schema_allows_writes(conn: &rusqlite::Connection, user_version: i32) -> anyhow::Result<bool> {
    if user_version != grimodex_core::SCHEMA_VERSION {
        return Ok(false);
    }
    grimodex_core::workspace_schema::has_current_schema_checkpoint_invariants(conn)
}

/// Synchronous wrapper for callers without an async runtime: the standalone
/// `[[bin]]` shim and the main app's `mcp` subcommand branch (which runs
/// before any Tauri/tokio init). Replaces the old `#[tokio::main]`: rmcp's
/// stdio transport needs the I/O driver and a multi-thread runtime, so we
/// build `new_multi_thread().enable_all()` explicitly.
pub fn run_blocking(cli: Cli) -> anyhow::Result<()> {
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(_) if dev_entry_enabled() => {
            // 仮の文。runtime は log の guard より前に作るので、詳細は残らない。
            write_fixed_stderr_line("grimodex-mcp: failed to start");
            std::process::exit(1)
        }
        Err(error) => return Err(error.into()),
    };
    match rt.block_on(run(cli)) {
        Err(_) if dev_entry_enabled() => std::process::exit(1),
        result => result,
    }
}

#[cfg(test)]
mod profile_gate_cli_tests {
    use super::{run, Cli, Parser};

    #[tokio::test]
    async fn relative_profile_egress_file_is_rejected_before_startup() {
        let cli = Cli::try_parse_from([
            "grimodex-mcp",
            "--workspace",
            "unused",
            "--profile-egress-file",
            "relative/profile-egress.json",
        ])
        .expect("parse profile state flag");
        let error = run(cli)
            .await
            .expect_err("relative profile state path must be rejected");
        assert_eq!(
            error.to_string(),
            "--profile-egress-file must be an absolute path"
        );
    }
}

/// 起動の失敗を、旗が有効の時だけ固定の 1 行と、種類の名前（file の log）に残す。
fn startup_error(error: anyhow::Error, fixed_stderr: bool, kind: &'static str) -> anyhow::Error {
    if fixed_stderr {
        tracing::error!(kind, "MCP startup failed");
        // 仮の文
        write_fixed_stderr_line("grimodex-mcp: failed to start");
    }
    error
}

/// Daily-rotating file log under `~/.grimodex/logs/lint-mcp-*.log` plus
/// stderr. Returns `Some(WorkerGuard)` only when the file sink is wired
/// up — caller must keep it alive (drop = flush).
#[must_use = "drop the guard at process exit; binding to `_` discards file logs"]
fn init_mcp_logging(
    env_filter: tracing_subscriber::EnvFilter,
    fixed_stderr: bool,
) -> Option<tracing_appender::non_blocking::WorkerGuard> {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;
    use tracing_subscriber::{fmt, registry};

    let dir = dirs::home_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(".grimodex")
        .join("logs");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        // Stderr-only fallback so the server still starts under read-only
        // home dirs (CI sandboxes, hardened containers).
        if fixed_stderr {
            // 仮の文
            write_fixed_stderr_line(
                "grimodex-mcp: log directory setup failed; file logging is off",
            );
        } else {
            let _ = tracing_subscriber::fmt()
                .with_env_filter(env_filter)
                .with_writer(std::io::stderr)
                .try_init();
            eprintln!("grimodex-mcp: log dir setup failed ({e}); file logging disabled");
        }
        return None;
    }

    let appender = tracing_appender::rolling::daily(&dir, "lint-mcp.log");
    let (writer, guard) = tracing_appender::non_blocking(appender);

    let stderr_layer = (!fixed_stderr).then(|| fmt::layer().with_writer(std::io::stderr).compact());
    let file_layer = fmt::layer()
        .with_writer(writer)
        .with_ansi(false)
        .with_target(true);

    let _ = registry()
        .with(env_filter)
        .with(stderr_layer)
        .with(file_layer)
        .try_init();

    Some(guard)
}

#[cfg(test)]
mod schema_compatibility_tests {
    use super::*;
    use grimodex_db::Database;

    #[test]
    fn current_marker_with_complete_invariants_allows_mcp_writes() {
        let database =
            Database::new(std::path::Path::new(":memory:")).expect("open compatibility fixture");
        database.migrate().expect("create current schema");
        database
            .with_conn(|conn| {
                let user_version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(user_version, grimodex_core::SCHEMA_VERSION);
                assert!(schema_allows_writes(conn, user_version)?);
                Ok(())
            })
            .expect("verify current schema write mode");
    }

    #[test]
    fn previous_marker_forces_mcp_readonly_mode() {
        let database =
            Database::new(std::path::Path::new(":memory:")).expect("open compatibility fixture");
        database.migrate().expect("create current schema");
        database
            .with_conn(|conn| {
                conn.pragma_update(
                    None,
                    "user_version",
                    grimodex_core::PREVIOUS_COMPATIBLE_SCHEMA_VERSION,
                )?;
                assert!(!schema_allows_writes(
                    conn,
                    grimodex_core::PREVIOUS_COMPATIBLE_SCHEMA_VERSION
                )?);
                Ok(())
            })
            .expect("verify previous marker is read-only for MCP");
    }

    #[test]
    fn incomplete_context_storage_requires_read_only_access() -> anyhow::Result<()> {
        let database = Database::new(std::path::Path::new(":memory:"))?;
        database.migrate()?;
        database.with_conn(|conn| {
            for table in grimodex_core::workspace_schema::CODEX_CONTEXT_TABLES {
                conn.execute_batch(&format!("SAVEPOINT probe; DROP TABLE {table}"))?;
                assert!(!schema_allows_writes(conn, grimodex_core::SCHEMA_VERSION)?);
                conn.execute_batch("ROLLBACK TO probe; RELEASE probe")?;
            }
            Ok(())
        })
    }

    #[test]
    fn incomplete_author_order_storage_requires_read_only_access() -> anyhow::Result<()> {
        let database = Database::new(std::path::Path::new(":memory:"))?;
        database.migrate()?;
        database.with_conn(|conn| {
            let version = grimodex_core::SCHEMA_VERSION;
            assert!(schema_allows_writes(conn, version)?);
            for change in [
                "DROP TABLE narrative_author_orders",
                "ALTER TABLE narrative_author_orders DROP COLUMN row_version",
                "DROP INDEX uq_narrative_author_orders_semantic_key",
                "DROP INDEX idx_narrative_author_orders_project",
                "DROP TRIGGER grimodex_clock_narrative_author_orders_au",
                "ALTER TABLE events DROP COLUMN date_origin",
            ] {
                conn.execute_batch(&format!("SAVEPOINT probe; {change}"))?;
                assert!(!schema_allows_writes(conn, version)?, "{change}");
                conn.execute_batch("ROLLBACK TO probe; RELEASE probe")?;
            }
            Ok(())
        })
    }

    #[test]
    fn current_marker_missing_runtime_policy_forces_mcp_readonly_mode() {
        let database =
            Database::new(std::path::Path::new(":memory:")).expect("open compatibility fixture");
        database.migrate().expect("create current schema");
        database
            .with_conn(|conn| {
                conn.execute_batch("DROP TABLE narrative_runtime_policy")?;
                let user_version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(user_version, grimodex_core::SCHEMA_VERSION);
                assert!(!schema_allows_writes(conn, user_version)?);
                Ok(())
            })
            .expect("verify missing runtime policy forces read-only");
    }

    #[test]
    fn current_marker_with_v52_rule_checks_forces_mcp_readonly_mode() {
        let database =
            Database::new(std::path::Path::new(":memory:")).expect("open compatibility fixture");
        database.migrate().expect("create current schema");
        database
            .with_conn(|conn| {
                let marker = grimodex_core::SCHEMA_VERSION;
                assert!(schema_allows_writes(conn, marker)?);
                let objects = conn
                    .prepare(
                        "SELECT sql FROM sqlite_master
                      WHERE tbl_name = 'identity_correction_rule_revisions'
                        AND type IN ('trigger', 'index') AND sql IS NOT NULL",
                    )?
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                conn.execute("DROP TABLE identity_correction_rule_revisions", [])?;
                conn.execute_batch(include_str!(
                    "../../grimodex-db/tests/fixtures/identity_correction_rules_v52.sql"
                ))?;
                for sql in objects {
                    conn.execute_batch(&sql)?;
                }
                assert!(!schema_allows_writes(conn, marker)?);
                Ok(())
            })
            .expect("only the old rule CHECKs block MCP writes");
        database.migrate().expect("repair rule definition");
        database
            .with_conn(|conn| {
                assert!(schema_allows_writes(conn, grimodex_core::SCHEMA_VERSION)?);
                Ok(())
            })
            .expect("repaired workspace allows writes");
    }

    /// DB 段 1 PR-1（DR-DBC-3）：user_version が現行でも、clock の TRIGGER が 1 本欠けた
    /// DB は MCP が書込み不可（readonly）にする。
    #[test]
    fn current_marker_missing_clock_trigger_forces_mcp_readonly_mode() {
        let database =
            Database::new(std::path::Path::new(":memory:")).expect("open compatibility fixture");
        database.migrate().expect("create current schema");
        database
            .with_conn(|conn| {
                let user_version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(user_version, grimodex_core::SCHEMA_VERSION);
                assert!(schema_allows_writes(conn, user_version)?);
                conn.execute_batch("DROP TRIGGER grimodex_clock_projects_au")?;
                let user_version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(user_version, grimodex_core::SCHEMA_VERSION);
                assert!(!schema_allows_writes(conn, user_version)?);
                Ok(())
            })
            .expect("verify missing clock trigger forces read-only");
    }

    /// guard の TRIGGER と clock 表の欠けも同じく書込み不可。
    #[test]
    fn current_marker_missing_clock_guard_or_table_forces_mcp_readonly_mode() {
        for statement in [
            "DROP TRIGGER grimodex_clock_guard_star",
            "DROP TABLE grimodex_db_lineage",
            "DELETE FROM grimodex_db_lineage",
        ] {
            let database = Database::new(std::path::Path::new(":memory:"))
                .expect("open compatibility fixture");
            database.migrate().expect("create current schema");
            database
                .with_conn(|conn| {
                    conn.execute_batch(statement)?;
                    let user_version: i32 =
                        conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                    assert_eq!(user_version, grimodex_core::SCHEMA_VERSION);
                    assert!(
                        !schema_allows_writes(conn, user_version)?,
                        "{statement} must force read-only"
                    );
                    Ok(())
                })
                .expect("verify broken clock forces read-only");
        }
    }

    /// v45（user_version 45・clock なし）は書込み不可のまま。
    #[test]
    fn v45_database_without_clock_stays_mcp_readonly() {
        let database =
            Database::new(std::path::Path::new(":memory:")).expect("open compatibility fixture");
        database.migrate().expect("create current schema");
        database
            .with_conn(|conn| {
                let triggers: Vec<String> = conn
                    .prepare(
                        "SELECT name FROM sqlite_master
                          WHERE type = 'trigger' AND name GLOB 'grimodex_clock_*'",
                    )?
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                assert!(!triggers.is_empty());
                for name in triggers {
                    conn.execute_batch(&format!("DROP TRIGGER \"{name}\""))?;
                }
                conn.execute_batch(
                    "DROP TABLE grimodex_write_clock; DROP TABLE grimodex_db_lineage;",
                )?;
                conn.pragma_update(None, "user_version", 45)?;
                assert!(!schema_allows_writes(conn, 45)?);
                // user_version だけ現行に戻しても、clock が無ければ書込み不可。
                assert!(!schema_allows_writes(conn, grimodex_core::SCHEMA_VERSION)?);
                Ok(())
            })
            .expect("verify v45 stays read-only");
    }

    /// clock が揃った file DB は MCP が書込み可で開き、MCP の書込み（実際の
    /// `chronicle_create_event`）で別 connection から見た clock が進む。
    #[test]
    fn complete_clock_allows_mcp_writes_and_clock_advances() {
        let dir = std::env::temp_dir().join(format!("grimodex-mcp-clock-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create test directory");
        let path = dir.join("grimodex.db");
        {
            let database = Database::new(&path).expect("open fixture");
            database.migrate().expect("create current schema");
            database
                .with_conn(|conn| {
                    conn.execute(
                        "INSERT INTO projects (id, title) VALUES ('p1', 'Novel')",
                        [],
                    )?;
                    Ok(())
                })
                .expect("seed project");
        }

        let conn = db::open_db(&path).expect("open as MCP");
        let user_version: i32 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("user_version");
        assert!(schema_allows_writes(&conn, user_version).expect("probe"));

        let global = |conn: &rusqlite::Connection| -> i64 {
            conn.query_row(
                "SELECT seq FROM grimodex_write_clock WHERE name = '*'",
                [],
                |row| row.get(0),
            )
            .expect("read global clock")
        };
        let before = global(&conn);
        db::chronicle_create_event(
            &conn,
            db::ChronicleCreateInput {
                project_id: "p1",
                session_id: "sess",
                title: Some("clock"),
                note: None,
                ordinal: None,
                primary_codex_id: None,
                location_codex_id: None,
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                precision: None,
                kind: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: &[],
                scene_ids: &[],
            },
        )
        .expect("MCP write");
        let after = global(&conn);
        assert!(after > before, "{after} must advance from {before}");
        // 別 connection からも同じ値が見える（DB の中の連番）。
        let other = rusqlite::Connection::open(&path).expect("second connection");
        assert_eq!(global(&other), after);
        drop(other);
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod policy_snapshot_tests {
    use super::*;

    #[test]
    fn startup_snapshot_survives_invalid_value_and_missing_row() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE projects (id TEXT PRIMARY KEY, ai_policy TEXT);
             INSERT INTO projects VALUES ('invalid', '');
             INSERT INTO projects VALUES ('missing', NULL);",
        )
        .unwrap();
        let safe = grimodex_core::policy::ParsedAiPolicy::invalid().toggles;

        assert_eq!(startup_policy_snapshot(&conn, "invalid").unwrap(), safe);
        assert_eq!(startup_policy_snapshot(&conn, "absent").unwrap(), safe);
        assert_eq!(
            startup_policy_snapshot(&conn, "missing").unwrap(),
            grimodex_core::policy::ParsedAiPolicy::missing().toggles
        );
    }

    #[test]
    fn startup_snapshot_keeps_database_errors_fatal() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        assert!(startup_policy_snapshot(&conn, "p1").is_err());
    }
}

#[cfg(test)]
mod open_work_tests {
    use super::open_work;
    use grimodex_db::workspace_lease::{acquire_exclusive, LeaseError};
    use grimodex_db::Database;
    use std::{fs, path::PathBuf, time::Duration};

    fn empty_workspace() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("grimodex-mcp-work-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).expect("create test directory");
        dir
    }

    fn workspace_with_project() -> PathBuf {
        let workspace = empty_workspace();
        let database = Database::new(&workspace.join("grimodex.db")).expect("open fixture");
        database.migrate().expect("create current schema");
        database
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO projects (id, title) VALUES ('p1', 'Novel')",
                    [],
                )?;
                Ok(())
            })
            .expect("seed project");
        workspace
    }

    #[test]
    fn open_work_holds_the_workspace_lease_while_the_work_is_open() {
        let workspace = workspace_with_project();
        let work = open_work(&workspace, None, false).expect("open work");
        assert!(matches!(
            acquire_exclusive(&workspace, Duration::ZERO),
            Err(LeaseError::Busy { .. })
        ));
        drop(work);
        fs::remove_dir_all(workspace).expect("remove test directory");
    }

    #[test]
    fn open_work_releases_the_workspace_lease_when_dropped() {
        let workspace = workspace_with_project();
        let work = open_work(&workspace, None, false).expect("open work");
        drop(work);
        acquire_exclusive(&workspace, Duration::ZERO).expect("acquire exclusive lease");
        fs::remove_dir_all(workspace).expect("remove test directory");
    }

    #[test]
    fn open_work_leaves_no_lease_when_the_work_cannot_be_opened() {
        let workspace = empty_workspace();
        assert!(open_work(&workspace, None, false).is_err());
        acquire_exclusive(&workspace, Duration::ZERO).expect("acquire exclusive lease");
        fs::remove_dir_all(workspace).expect("remove test directory");
    }
}
