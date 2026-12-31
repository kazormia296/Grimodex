use grimodex_core::workspace_schema::SESSION_WORK_TABLES;
use rusqlite::{
    config::DbConfig,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    params_from_iter, Connection, ErrorCode,
};
use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Instant;

use super::protected_writers::{
    bundled_protected_writer_registry, classify_insert_columns, untrusted_mutation_rejection,
    PROTECTED_WRITER_SQL_ERROR,
};
use super::{BatchStatement, Database};

/// Phase 5 instrumentation: log when a single in-Rust DB call takes long
/// enough to plausibly cause a UI hitch. Split between `lock_wait` (time
/// blocked on `Database.conn.lock()`) and `sql` (time inside the connection
/// running the actual statements). The command-layer log adds a `total=`
/// figure so ws_state lock contention can be derived as
/// `total - lock_wait - sql`.
const SLOW_DB_CALL_MS: u128 = 50;

/// Stable prefix propagated through N-API and the Electron IPC envelope when
/// renderer-origin SQL attempts to cross the workspace/file/schema boundary.
pub const RENDERER_SQL_SECURITY_ERROR: &str = "RENDERER_SQL_SECURITY";

/// Stored typed NIR-1 Evidence shares the legacy proposal payload columns, and
/// the revision's reconciliation envelope repeats the IR statement and the
/// `evidenceSet[].quote` text. Renderer SQL has no row-safe publication
/// predicate, so these columns stay Native-only until the explicit D2a
/// plaintext publication gate exists (`TYPED_PAYLOAD_PROTECTED_COLUMNS`).
pub const RENDERER_TYPED_PAYLOAD_ERROR: &str = "RENDERER_SQL_TYPED_PAYLOAD";

/// (table, column) pairs whose generic SQL reads are rejected in every mode
/// (DR-GSQLENV-1). `plan_fragment_json` is deliberately absent: no writer
/// stores a value there (DR-GSQLENV-2); a change that starts writing it must
/// re-decide whether it carries IR text. Artifacts' `payload_json` and the
/// typed review bundle are public surfaces by design and stay readable.
const TYPED_PAYLOAD_PROTECTED_COLUMNS: &[(&str, &str)] = &[
    ("narrative_codex_context_texts", "field_text"),
    ("narrative_codex_context_texts", "field_digest"),
    ("narrative_proposals", "payload_json"),
    ("narrative_proposal_revisions", "payload_json"),
    (
        "narrative_proposal_revisions",
        "reconciliation_envelope_json",
    ),
];

/// Stable marker returned when D2a's Native SQL publication guard rejects a
/// protected read or a statement that would return DML result plaintext.
pub const RENDERER_PROFILE_EGRESS_ERROR: &str = "D2A_EGRESS_DENIED";

/// SQL caller classification shared by Electron, Tauri, and MCP.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SqlOrigin {
    /// Renderer generic SQL proxy (Drizzle / raw).
    Renderer,
    /// MCP generic／untrusted SQL surface.
    McpGeneric,
    /// Typed domain writers owned by Native.
    TrustedDomainWriter,
    /// Migration supervisor / schema upgrades.
    TrustedMigration,
}

/// Result metadata used by the Native profile-egress adapter.  SQLite's
/// prepared statement is the authority for whether the executed statement can
/// mutate the database; callers must not infer this from the SQL spelling or
/// the Drizzle method name.
#[derive(Debug)]
pub struct SqlExecutionResult {
    pub rows: Vec<serde_json::Map<String, Value>>,
    pub statement_may_mutate: bool,
}

impl SqlOrigin {
    pub fn is_untrusted(self) -> bool {
        matches!(self, Self::Renderer | Self::McpGeneric)
    }
}

thread_local! {
    static UNTRUSTED_SQL_ACTIVE: Cell<bool> = const { Cell::new(false) };
    static PENDING_INSERT_COLUMNS: RefCell<Option<Vec<String>>> = const { RefCell::new(None) };
    static DENY_SESSION_WORK_DELETE: Cell<bool> = const { Cell::new(true) };
    static DENY_AGENT_RECORD_DELETE: Cell<[bool; AGENT_RECORD_TABLES.len()]> =
        const { Cell::new([true; AGENT_RECORD_TABLES.len()]) };
    /// Set only while the Electron Native D2a generic-DB adapter is running.
    /// The ordinary renderer policy remains backwards-compatible; D2a adds a
    /// publication guard on top of the same SQLite authorizer.
    static PROFILE_EGRESS_SQL_ACTIVE: Cell<bool> = const { Cell::new(false) };
    /// Whether the active D2a authorizer lets generic SQL read the `read-open`
    /// ledger class.  Set from [`crate::profile_egress_policy::read_open_enabled`]
    /// each time the adapter starts (tests may override it).
    static PROFILE_EGRESS_READ_OPEN: Cell<bool> = const { Cell::new(false) };
    /// Test-only override of the read-open switch.
    static PROFILE_EGRESS_READ_OPEN_OVERRIDE: Cell<Option<bool>> = const { Cell::new(None) };
    /// The statement being prepared was classified `own-data-read` by Electron
    /// main: SQLite must report it read-only (`stmt.readonly()`) or it is
    /// rejected before execution.
    static PROFILE_EGRESS_READ_ONLY_REQUIRED: Cell<bool> = const { Cell::new(false) };
    /// Per-statement `own-data-read` classification of the running batch.
    static PROFILE_EGRESS_READ_ONLY_PLAN: RefCell<Option<Vec<bool>>> = const { RefCell::new(None) };
    /// Only the batch runner may issue transaction controls. Payload SQL is
    /// always evaluated with this disabled, even while the runner-owned
    /// BEGIN/COMMIT/ROLLBACK is executing under the same authorizer.
    static RUNNER_TRANSACTION_CONTROL_ALLOWED: Cell<bool> = const { Cell::new(false) };
}

const RENDERER_SQL_RESOURCE_ERROR: &str = "RENDERER_SQL_RESOURCE_LIMIT";
const RENDERER_SQL_LENGTH_LIMIT: i32 = 1_048_576;
const RENDERER_VDBE_OP_LIMIT: i32 = 250_000;
const RENDERER_PROGRESS_INTERVAL: i32 = 10_000;
const RENDERER_MAX_PROGRESS_CALLBACKS: usize = 5_000;

const RESERVED_PROJECT_SETTING_INSERT_TRIGGER: &str =
    "grimodex_guard_reserved_project_setting_insert";
const RESERVED_PROJECT_SETTING_UPDATE_TRIGGER: &str =
    "grimodex_guard_reserved_project_setting_update";
const RESERVED_PROJECT_SETTING_DELETE_TRIGGER: &str =
    "grimodex_guard_reserved_project_setting_delete";

const RESERVED_PROJECT_SETTING_GUARD_SQL: &str = r#"
CREATE TEMP TRIGGER grimodex_guard_reserved_project_setting_insert
BEFORE INSERT ON main.project_settings
WHEN NEW.key IN ('scan.import.state', 'timelapse.enabled', 'timelapse.resetSequence')
BEGIN
  SELECT RAISE(ABORT, 'PROTECTED_WRITER_SQL: denied mutation of reserved project setting');
END;
CREATE TEMP TRIGGER grimodex_guard_reserved_project_setting_update
BEFORE UPDATE ON main.project_settings
WHEN OLD.key IN ('scan.import.state', 'timelapse.enabled', 'timelapse.resetSequence')
  OR NEW.key IN ('scan.import.state', 'timelapse.enabled', 'timelapse.resetSequence')
BEGIN
  SELECT RAISE(ABORT, 'PROTECTED_WRITER_SQL: denied mutation of reserved project setting');
END;
CREATE TEMP TRIGGER grimodex_guard_reserved_project_setting_delete
BEFORE DELETE ON main.project_settings
WHEN OLD.key IN ('scan.import.state', 'timelapse.enabled', 'timelapse.resetSequence')
BEGIN
  SELECT RAISE(ABORT, 'PROTECTED_WRITER_SQL: denied mutation of reserved project setting');
END;
"#;

const SESSION_WORK_MUTATION_REASON: &str = "mutation of protected session work table";
const AGENT_RECORD_MUTATION_REASON: &str = "mutation of protected agent record table";
const AGENT_RECORD_TABLES: [&str; 8] = [
    "agent_runs",
    "agent_run_interactions",
    "mastra_message_parts",
    "mastra_thread_metadata",
    "mastra_resources",
    "mastra_observational_memory",
    "mastra_memory_vectors",
    "mastra_memory_vector_indexes",
];

fn drop_reserved_project_setting_guard(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(&format!(
        "DROP TRIGGER IF EXISTS temp.{RESERVED_PROJECT_SETTING_INSERT_TRIGGER};
         DROP TRIGGER IF EXISTS temp.{RESERVED_PROJECT_SETTING_UPDATE_TRIGGER};
         DROP TRIGGER IF EXISTS temp.{RESERVED_PROJECT_SETTING_DELETE_TRIGGER};"
    ))
}

fn install_reserved_project_setting_guard(conn: &Connection) -> rusqlite::Result<()> {
    let table_exists: bool = conn.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM main.sqlite_master
             WHERE type = 'table' AND name = 'project_settings'
         )",
        [],
        |row| row.get(0),
    )?;
    if !table_exists {
        return Ok(());
    }

    // Clear any partial installation before creating the complete set. The
    // policy cleanup repeats this after removing the authorizer, so a setup
    // error cannot strand a trigger on the shared connection.
    drop_reserved_project_setting_guard(conn)?;
    conn.execute_batch(RESERVED_PROJECT_SETTING_GUARD_SQL)
}

fn log_prefix(sql: &str) -> String {
    let trimmed = sql.trim_start();
    let head: String = trimmed.chars().take(80).collect();
    head.replace('\n', " ")
}

fn renderer_pragma_allowed(name: &str, value: Option<&str>) -> bool {
    if name.eq_ignore_ascii_case("defer_foreign_keys") {
        // Match the value exactly. SQLite reads a padded value such as ' 1' as
        // false, which drops the pending deferred foreign key violations and
        // lets the transaction commit with them.
        return value.is_some_and(|value| {
            ["1", "on", "true"]
                .iter()
                .any(|allowed| value.eq_ignore_ascii_case(allowed))
        });
    }

    // Read-only schema/query-planner introspection used by Drizzle contract
    // checks and source-revision reads. Their argument is an object name, not a
    // setting mutation.
    [
        "data_version",
        "foreign_key_list",
        "foreign_keys",
        "index_info",
        "index_list",
        "index_xinfo",
        "schema_version",
        "table_info",
        "table_xinfo",
        "user_version",
    ]
    .iter()
    .any(|allowed| name.eq_ignore_ascii_case(allowed))
        && (value.is_none()
            || [
                "foreign_key_list",
                "index_info",
                "index_list",
                "index_xinfo",
                "table_info",
                "table_xinfo",
            ]
            .iter()
            .any(|allowed| name.eq_ignore_ascii_case(allowed)))
}

fn renderer_function_denied(name: &str) -> bool {
    [
        "edit",
        "eval",
        "fts3_tokenizer",
        "load_extension",
        "readfile",
        "writefile",
    ]
    .iter()
    .any(|denied| name.eq_ignore_ascii_case(denied))
}

fn protected_writer_rejection(ctx: &AuthContext<'_>) -> Option<String> {
    // Only canonical Native lifecycle triggers may remove a capture as its
    // parent row is deleted. Renderer DDL cannot forge these accessors.
    if matches!(ctx.action, AuthAction::Delete { table_name }
        if table_name == "nir1_chat_input_captures")
        && matches!(
            ctx.accessor,
            Some(
                "nir1_chat_input_capture_project_delete"
                    | "nir1_chat_input_capture_session_delete"
                    | "nir1_chat_input_capture_message_delete"
            )
        )
    {
        return None;
    }
    // Parent deletion keeps the pre-existing source-nullification semantics
    // for Codex and Snippet rows through one canonical Native trigger. Their
    // direct source/provenance updates remain protected.
    if matches!(ctx.action, AuthAction::Update { table_name, column_name }
        if matches!(table_name, "codex_entries" | "snippets")
            && column_name == "source_chat_message_id")
        && ctx.accessor == Some("chat_message_source_provenance_delete")
    {
        return None;
    }
    // Canonical message mutation triggers can only revoke Native versions and
    // current Human captures. Renderer DDL is denied, so it cannot forge an accessor.
    // These exceptions grant no direct table writes or positive qualification.
    if matches!(ctx.action, AuthAction::Update { table_name, column_name }
        if table_name == "nir1_generation_message_versions" && column_name == "invalidated")
        && matches!(
            ctx.accessor,
            Some(
                "nir1_generation_invalidate_message_update"
                    | "nir1_generation_invalidate_message_delete"
                    | "nir1_generation_invalidate_message_insert"
            )
        )
    {
        return None;
    }
    // The canonical v40 trigger may only revoke an old capture after a new
    // Human row is inserted; it cannot grant or change any capture identity.
    if matches!(ctx.action, AuthAction::Update { table_name, column_name }
        if table_name == "nir1_chat_input_captures" && column_name == "state")
        && ctx.accessor == Some("nir1_chat_input_capture_new_human_invalidate")
    {
        return None;
    }
    let registry = bundled_protected_writer_registry();
    match &ctx.action {
        AuthAction::Delete { table_name } => {
            untrusted_mutation_rejection(registry, table_name, None, false, true, None)
        }
        AuthAction::Insert { table_name } => {
            let insert_columns = PENDING_INSERT_COLUMNS.with(|columns| columns.borrow().clone());
            untrusted_mutation_rejection(
                registry,
                table_name,
                None,
                true,
                false,
                insert_columns.as_deref(),
            )
        }
        AuthAction::Update {
            table_name,
            column_name,
        } => untrusted_mutation_rejection(
            registry,
            table_name,
            Some(column_name),
            false,
            false,
            None,
        ),
        _ => None,
    }
}

fn renderer_typed_payload_read_rejection(ctx: &AuthContext<'_>) -> Option<String> {
    let AuthAction::Read {
        table_name,
        column_name,
    } = &ctx.action
    else {
        return None;
    };

    let protected = TYPED_PAYLOAD_PROTECTED_COLUMNS
        .iter()
        .any(|(table, column)| {
            table_name.eq_ignore_ascii_case(table) && column_name.eq_ignore_ascii_case(column)
        });
    if protected {
        Some(format!(
            "{RENDERER_TYPED_PAYLOAD_ERROR}: {table_name}.{column_name} contains Native-only typed payload"
        ))
    } else {
        None
    }
}

/// write clock・lineage・`sqlite_sequence` の判定（DB 段 1 の PR-1、DR-DBC-3 の判断 7）。
///
/// - `grimodex_write_clock` への DML と **Read** は、SQLite が文を出した最内の trigger の名前
///   （authorizer の 4 番目の引数 = `ctx.accessor`）が `allowed_clock_accessors`
///   （`expected_clock_trigger_names(clock_target_tables(conn))`）に完全一致するときだけ通す。
///   top-level の SQL（accessor が無い）と期待外の trigger は、読みも拒否する（D2a で closed の
///   表の書込みの時刻と回数が renderer に見えないように）。trigger の本体は `seq` を読むので、
///   集合に一致する trigger の Read は通す。
/// - **Read だけ**は、accessor（最内の view 名）が接続ごとの TEMP view
///   `write_clock::CLOCK_READ_VIEW` のときも通す（DR-DBC-5。impact-review の guard が lineage と
///   `'*'` の seq を 1 文の中で比べるため）。view は `'*'` の行と lineage だけを返す。DML は
///   この accessor では通らない。既知の限界：SQLite は CTE や別名の subquery の名前も accessor として
///   渡すので、同名の CTE から clock を読む文は通る（読みだけ。書込みは通らない）。
/// - `grimodex_db_lineage` への DML は accessor に関わらず常に拒否する。Read は上の view の
///   accessor のときだけ通す。
/// - `sqlite_sequence` への DML は常に拒否する。AUTOINCREMENT の INSERT が内部で行う
///   `sqlite_sequence` の更新は authorizer を通らない（試験で固定）ので、これで壊れない。
///   `sqlite_sequence` の読みは判定しない。
fn clock_surface_rejection(
    ctx: &AuthContext<'_>,
    allowed_clock_accessors: &HashSet<String>,
) -> Option<String> {
    let (table_name, verb, is_read) = match &ctx.action {
        AuthAction::Delete { table_name }
        | AuthAction::Insert { table_name }
        | AuthAction::Update { table_name, .. } => (table_name, "mutation", false),
        AuthAction::Read { table_name, .. } => (table_name, "read", true),
        _ => return None,
    };
    let table = d2a_table_name(table_name);
    // 既知の限界（DR-DBC-5）：判定は accessor の名前だけ。同じ名前の CTE・別名の subquery、
    // main 側の同名の view からも clock の Read は通る。renderer の DDL は拒否されるので
    // main に view は作れず、読みだけで書込みは通らない。
    let via_read_view = is_read && ctx.accessor == Some(crate::write_clock::CLOCK_READ_VIEW);
    if table.eq_ignore_ascii_case(grimodex_core::write_clock::WRITE_CLOCK_TABLE) {
        let exact = ctx
            .accessor
            .is_some_and(|accessor| allowed_clock_accessors.contains(accessor));
        if exact || via_read_view {
            None
        } else {
            Some(format!("{verb} of {table}"))
        }
    } else if table.eq_ignore_ascii_case(grimodex_core::write_clock::DB_LINEAGE_TABLE) {
        if via_read_view {
            None
        } else {
            Some(format!("{verb} of {table}"))
        }
    } else if !is_read && table.eq_ignore_ascii_case("sqlite_sequence") {
        Some(format!("{verb} of {table}"))
    } else {
        None
    }
}

/// renderer の SQL で発火してよい clock の trigger 名の集合の、接続ごとの cache。
///
/// `Database` が接続を 1 本だけ持ち、その一生で入れ替えない（close で返った接続は
/// `retired_connections` に隔離され、通常の経路には戻らない）ので、`Database` の field が
/// 接続ごとの cache になる。鍵は `PRAGMA main.schema_version`（DDL のたびに変わる。TEMP の
/// guard trigger は temp schema だけを変えるので、main の値は動かない）。
/// 作れなかった結果（空集合）は cache しない（一時的な失敗が次の DDL まで続かないように）。
#[derive(Default)]
pub(crate) struct ClockAccessorCache {
    /// 接続ごとの TEMP view `grimodex_clock_read` を作り終えたか（DR-DBC-5）。
    read_view_ready: AtomicBool,
    slot: Mutex<Option<(i64, Arc<HashSet<String>>)>>,
    /// 集合を作り直した回数（試験が「schema が変わらなければ再構築しない」を確かめる）。
    rebuilds: std::sync::atomic::AtomicUsize,
}

impl ClockAccessorCache {
    #[cfg(test)]
    pub(crate) fn rebuild_count(&self) -> usize {
        self.rebuilds.load(Ordering::Relaxed)
    }

    /// 接続ごとの TEMP view `grimodex_clock_read` を（まだ無ければ）作る。
    ///
    /// clock の 2 表が **無い間は作らない**：TEMP view が存在しない表を参照したまま残ると、
    /// SQLite は `ALTER TABLE`（migration）のたびに全 view を解決しようとして失敗する
    /// （`error in view …: no such table`）。migration を終えた DB（2 表がある）で、最初の
    /// renderer の文の前に 1 回だけ作る。作れなければ view は無いまま（renderer の guard の
    /// 読みが失敗するだけで、fail-closed）。authorizer を付ける**前**に呼ぶ。
    pub(crate) fn ensure_read_view(&self, conn: &Connection) {
        // Never create it inside a transaction: a rollback would take the view with it
        // while the flag stayed set. The untrusted entry points run at autocommit
        // (`reject_stale_untrusted_transaction`), so this only guards the invariant.
        if self.read_view_ready.load(Ordering::Acquire) || !conn.is_autocommit() {
            return;
        }
        let tables: rusqlite::Result<i64> = conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master
              WHERE type = 'table' AND name IN (?1, ?2)",
            [
                grimodex_core::write_clock::WRITE_CLOCK_TABLE,
                grimodex_core::write_clock::DB_LINEAGE_TABLE,
            ],
            |row| row.get(0),
        );
        if tables.is_ok_and(|count| count == 2)
            && conn
                .execute_batch(crate::write_clock::CLOCK_READ_VIEW_DDL)
                .is_ok()
        {
            self.read_view_ready.store(true, Ordering::Release);
        }
    }

    /// 集合を返す。作れないときは空集合（fail-closed）。
    /// authorizer を付ける**前**に呼ぶ（schema の読みが authorizer を通らないように）。
    pub(crate) fn names(&self, conn: &Connection) -> Arc<HashSet<String>> {
        let Ok(version) = conn
            .prepare_cached("PRAGMA main.schema_version")
            .and_then(|mut statement| statement.query_row([], |row| row.get::<_, i64>(0)))
        else {
            return Arc::new(HashSet::new());
        };
        let Ok(mut slot) = self.slot.lock() else {
            return Arc::new(HashSet::new());
        };
        if let Some((cached_version, names)) = slot.as_ref() {
            if *cached_version == version {
                return Arc::clone(names);
            }
        }
        match build_clock_accessor_names(conn) {
            Some(names) => {
                self.rebuilds.fetch_add(1, Ordering::Relaxed);
                let names = Arc::new(names);
                *slot = Some((version, Arc::clone(&names)));
                names
            }
            None => {
                *slot = None;
                Arc::new(HashSet::new())
            }
        }
    }
}

/// 実表から clock の trigger 名の集合を作る（SQL は作らない）。作れなければ `None`。
fn build_clock_accessor_names(conn: &Connection) -> Option<HashSet<String>> {
    let tables = grimodex_core::write_clock::clock_target_tables(conn).ok()?;
    Some(
        grimodex_core::write_clock::expected_clock_trigger_names(&tables)
            .into_iter()
            .collect(),
    )
}

fn renderer_sql_rejection(ctx: AuthContext<'_>, origin: SqlOrigin) -> Option<String> {
    if !matches!(ctx.database_name, None | Some("main") | Some("temp")) {
        return Some("access to an attached database".to_string());
    }

    let mutates_ai_audit = match &ctx.action {
        AuthAction::Delete { table_name }
        | AuthAction::Insert { table_name }
        | AuthAction::Update { table_name, .. } => {
            table_name.eq_ignore_ascii_case("ai_audit_events")
        }
        _ => false,
    };
    if mutates_ai_audit {
        return Some("mutation of ai_audit_events".to_string());
    }

    let session_work_target = match &ctx.action {
        AuthAction::Insert { table_name } | AuthAction::Update { table_name, .. } => {
            Some(*table_name)
        }
        AuthAction::Delete { table_name } if DENY_SESSION_WORK_DELETE.with(Cell::get) => {
            Some(*table_name)
        }
        _ => None,
    };
    if session_work_target.is_some_and(|name| {
        SESSION_WORK_TABLES
            .iter()
            .any(|(table, _)| name.eq_ignore_ascii_case(table))
    }) {
        return Some(SESSION_WORK_MUTATION_REASON.to_string());
    }

    let agent_record_target = match &ctx.action {
        AuthAction::Insert { table_name } | AuthAction::Update { table_name, .. } => {
            Some((*table_name, false))
        }
        AuthAction::Delete { table_name } => Some((*table_name, true)),
        _ => None,
    };
    if agent_record_target.is_some_and(|(name, is_delete)| {
        AGENT_RECORD_TABLES
            .iter()
            .enumerate()
            .any(|(index, table)| {
                name.eq_ignore_ascii_case(table)
                    && (!is_delete || DENY_AGENT_RECORD_DELETE.with(|deny| deny.get()[index]))
            })
    }) {
        return Some(AGENT_RECORD_MUTATION_REASON.to_string());
    }

    if let Some(reason) = renderer_typed_payload_read_rejection(&ctx) {
        return Some(reason);
    }

    if matches!(ctx.action, AuthAction::Read { table_name, .. }
        if table_name.eq_ignore_ascii_case("narrative_codex_context_texts")
            || table_name.eq_ignore_ascii_case("narrative_codex_context_clear_marks"))
    {
        return Some("read from closed Codex context table".to_owned());
    }

    if matches!(ctx.action,
        AuthAction::Read { table_name, .. }
        | AuthAction::Insert { table_name }
        | AuthAction::Update { table_name, .. }
        | AuthAction::Delete { table_name }
        if table_name.eq_ignore_ascii_case("narrative_author_orders"))
    {
        return Some("access to closed author orders table".to_owned());
    }

    // 作者の年表は全列を取得してから表示用の項目を選ぶ。
    if origin == SqlOrigin::McpGeneric
        && matches!(ctx.action, AuthAction::Read { table_name, column_name }
            if table_name.eq_ignore_ascii_case("events")
                && column_name.eq_ignore_ascii_case("date_origin"))
    {
        return Some("read from events.date_origin".to_owned());
    }

    // 構造の健全性の照合値・判断は通常モードの汎用 SQL でも閉じる。
    if matches!(ctx.action, AuthAction::Read { table_name, .. }
        if table_name.eq_ignore_ascii_case(grimodex_core::workspace_schema::STRUCTURE_HEALTH_FINDINGS)
            || table_name.eq_ignore_ascii_case(grimodex_core::workspace_schema::STRUCTURE_HEALTH_CHANGES))
    {
        return Some("read from protected structure health table".to_owned());
    }

    if matches!(ctx.action, AuthAction::Read { table_name, .. }
        if table_name.eq_ignore_ascii_case(grimodex_core::codex_state_storage::CODEX_STATE_CHANGES)
            || table_name.eq_ignore_ascii_case(grimodex_core::codex_state_storage::CODEX_STATE_CAPTURES))
    {
        return Some("read from protected codex state history table".to_owned());
    }

    if matches!(ctx.action,
        AuthAction::Read { table_name, .. } | AuthAction::Insert { table_name }
        | AuthAction::Update { table_name, .. } | AuthAction::Delete { table_name }
        if grimodex_core::workspace_schema::TRASH_LINK_TABLES.iter()
            .any(|(name, _)| table_name.eq_ignore_ascii_case(name)))
    {
        return Some("access to protected trash links".to_owned());
    }

    if let Some(reason) = protected_writer_rejection(&ctx) {
        return Some(reason);
    }

    match ctx.action {
        AuthAction::Attach { .. } => Some("ATTACH or VACUUM".to_string()),
        AuthAction::Detach { .. } => Some("DETACH".to_string()),
        AuthAction::CreateIndex { .. }
        | AuthAction::CreateTable { .. }
        | AuthAction::CreateTempIndex { .. }
        | AuthAction::CreateTempTable { .. }
        | AuthAction::CreateTempTrigger { .. }
        | AuthAction::CreateTempView { .. }
        | AuthAction::CreateTrigger { .. }
        | AuthAction::CreateView { .. }
        | AuthAction::DropIndex { .. }
        | AuthAction::DropTable { .. }
        | AuthAction::DropTempIndex { .. }
        | AuthAction::DropTempTable { .. }
        | AuthAction::DropTempTrigger { .. }
        | AuthAction::DropTempView { .. }
        | AuthAction::DropTrigger { .. }
        | AuthAction::DropView { .. }
        | AuthAction::AlterTable { .. }
        | AuthAction::Reindex { .. }
        | AuthAction::Analyze { .. } => Some("schema operation".to_string()),
        AuthAction::CreateVtable { .. } | AuthAction::DropVtable { .. } => {
            Some("virtual table operation".to_string())
        }
        AuthAction::Pragma {
            pragma_name,
            pragma_value,
        } if !renderer_pragma_allowed(pragma_name, pragma_value) => {
            Some(format!("PRAGMA {pragma_name}"))
        }
        AuthAction::Function { function_name } if renderer_function_denied(function_name) => {
            Some(format!("function {function_name}"))
        }
        AuthAction::Transaction { .. } | AuthAction::Savepoint { .. }
            if !RUNNER_TRANSACTION_CONTROL_ALLOWED.with(Cell::get) =>
        {
            Some("transaction control".to_string())
        }
        AuthAction::Delete { .. }
        | AuthAction::Insert { .. }
        | AuthAction::Pragma { .. }
        | AuthAction::Read { .. }
        | AuthAction::Select
        | AuthAction::Transaction { .. }
        | AuthAction::Update { .. }
        | AuthAction::Function { .. }
        | AuthAction::Savepoint { .. }
        | AuthAction::Recursive => None,
        // rusqlite maps ATTACH/DETACH to `Unknown` when a bound parameter
        // means SQLite cannot provide arg1 during prepare.
        AuthAction::Unknown { code, .. } if code == rusqlite::ffi::SQLITE_ATTACH => {
            Some("ATTACH or VACUUM".to_string())
        }
        AuthAction::Unknown { code, .. } if code == rusqlite::ffi::SQLITE_DETACH => {
            Some("DETACH".to_string())
        }
        AuthAction::Unknown { code, arg1, arg2 } => Some(format!(
            "unknown SQLite operation code={code} arg1={arg1:?} arg2={arg2:?}"
        )),
        // Fail closed when a future SQLite/rusqlite release adds a new
        // authorizer action. It must be reviewed before renderer SQL can use it.
        _ => Some("unsupported SQLite operation".to_string()),
    }
}

fn d2a_table_name(table_name: &str) -> &str {
    let normalized = table_name
        .rsplit('.')
        .next()
        .unwrap_or(table_name)
        .trim_matches(|character| matches!(character, '`' | '"' | '[' | ']'));
    normalized
}

// The table inventory is Native-owned in profile_egress_policy and is also
// published to Electron main. SQLite authorizer callbacks are the authority;
// main's SQL classification is only an early, fail-closed advisory.
fn renderer_profile_egress_sql_rejection(ctx: &AuthContext<'_>) -> Option<String> {
    use crate::profile_egress_policy::{
        is_protected_table, is_read_open_column, is_write_protected_feed_table, table_class,
        ProfileEgressTableClass,
    };

    if !PROFILE_EGRESS_SQL_ACTIVE.with(Cell::get) {
        return None;
    }
    if !matches!(ctx.database_name, None | Some("main")) {
        return Some(format!(
            "{RENDERER_PROFILE_EGRESS_ERROR}: restricted or unknown database {:?}",
            ctx.database_name
        ));
    }
    let read_open = PROFILE_EGRESS_READ_OPEN.with(Cell::get);
    match &ctx.action {
        AuthAction::Read {
            table_name,
            column_name,
        } => {
            let table = d2a_table_name(table_name);
            // `closed` is never readable through generic SQL.  `read-open`
            // tables and columns are readable only once the opening switch is
            // on; until then they are rejected exactly like `closed`.
            let rejected = match table_class(table) {
                Some(ProfileEgressTableClass::Closed) => true,
                Some(ProfileEgressTableClass::ReadOpen) => !read_open,
                None => !read_open && is_read_open_column(table, column_name),
            };
            if rejected {
                if is_read_open_column(table, column_name) && table_class(table).is_none() {
                    Some(format!(
                        "{RENDERER_PROFILE_EGRESS_ERROR}: {table_name}.{column_name} is not published through generic SQL"
                    ))
                } else {
                    Some(format!(
                        "{RENDERER_PROFILE_EGRESS_ERROR}: protected plaintext read from {table_name}.{column_name}"
                    ))
                }
            } else {
                None
            }
        }
        // DML is rejected on every ledger table (closed and read-open) and on
        // the two feed tables as a whole, independent of the opening switch.
        AuthAction::Delete { table_name }
        | AuthAction::Insert { table_name }
        | AuthAction::Update { table_name, .. }
            if is_protected_table(d2a_table_name(table_name))
                || is_write_protected_feed_table(d2a_table_name(table_name)) =>
        {
            Some(format!(
                "{RENDERER_PROFILE_EGRESS_ERROR}: protected DML target {table_name}"
            ))
        }
        _ => None,
    }
}

fn with_profile_egress_sql<T>(operation: impl FnOnce() -> T) -> T {
    let previous = PROFILE_EGRESS_SQL_ACTIVE.with(|active| {
        let previous = active.get();
        active.set(true);
        previous
    });
    let previous_read_open = PROFILE_EGRESS_READ_OPEN.with(|read_open| {
        let previous = read_open.get();
        read_open.set(
            PROFILE_EGRESS_READ_OPEN_OVERRIDE
                .with(Cell::get)
                .unwrap_or_else(crate::profile_egress_policy::read_open_enabled),
        );
        previous
    });
    let result = operation();
    PROFILE_EGRESS_READ_OPEN.with(|read_open| read_open.set(previous_read_open));
    PROFILE_EGRESS_SQL_ACTIVE.with(|active| active.set(previous));
    result
}

/// Restores the previous `own-data-read` read-only requirement on drop.
struct ReadOnlyRequiredScope {
    previous_required: bool,
    previous_plan: Option<Vec<bool>>,
}

impl ReadOnlyRequiredScope {
    fn single(required: bool) -> Self {
        let previous_required =
            PROFILE_EGRESS_READ_ONLY_REQUIRED.with(|cell| cell.replace(required));
        let previous_plan = PROFILE_EGRESS_READ_ONLY_PLAN.with(|plan| plan.borrow_mut().take());
        Self {
            previous_required,
            previous_plan,
        }
    }

    fn batch(plan: Vec<bool>) -> Self {
        let previous_required = PROFILE_EGRESS_READ_ONLY_REQUIRED.with(|cell| cell.replace(false));
        let previous_plan =
            PROFILE_EGRESS_READ_ONLY_PLAN.with(|slot| slot.borrow_mut().replace(plan));
        Self {
            previous_required,
            previous_plan,
        }
    }
}

impl Drop for ReadOnlyRequiredScope {
    fn drop(&mut self) {
        PROFILE_EGRESS_READ_ONLY_REQUIRED.with(|cell| cell.set(self.previous_required));
        PROFILE_EGRESS_READ_ONLY_PLAN.with(|plan| *plan.borrow_mut() = self.previous_plan.take());
    }
}

/// Within a batch run, the `own-data-read` requirement for statement `index`.
fn read_only_required_for_batch_statement(index: usize) -> bool {
    PROFILE_EGRESS_READ_ONLY_PLAN.with(|plan| {
        plan.borrow()
            .as_ref()
            .and_then(|plan| plan.get(index).copied())
            .unwrap_or(false)
    })
}

fn with_runner_transaction_controls<T>(operation: impl FnOnce() -> T) -> T {
    let previous = RUNNER_TRANSACTION_CONTROL_ALLOWED.with(|allowed| {
        let previous = allowed.get();
        allowed.set(true);
        previous
    });
    let result = operation();
    RUNNER_TRANSACTION_CONTROL_ALLOWED.with(|allowed| allowed.set(previous));
    result
}

fn reject_stale_untrusted_transaction(conn: &Connection) -> anyhow::Result<()> {
    if conn.is_autocommit() {
        return Ok(());
    }
    let rollback = conn.execute_batch("ROLLBACK");
    match rollback {
        Ok(()) => anyhow::bail!(
            "{RENDERER_SQL_SECURITY_ERROR}: untrusted SQL connection had an open transaction; it was rolled back"
        ),
        Err(error) => anyhow::bail!(
            "{RENDERER_SQL_SECURITY_ERROR}: untrusted SQL connection had an open transaction and rollback failed: {error}"
        ),
    }
}

fn reject_untrusted_transaction_after<T>(
    conn: &Connection,
    result: anyhow::Result<T>,
) -> anyhow::Result<T> {
    if conn.is_autocommit() {
        return result;
    }
    let rollback = conn.execute_batch("ROLLBACK");
    match rollback {
        Ok(()) => anyhow::bail!(
            "{RENDERER_SQL_SECURITY_ERROR}: untrusted SQL left a transaction open; it was rolled back"
        ),
        Err(error) => anyhow::bail!(
            "{RENDERER_SQL_SECURITY_ERROR}: untrusted SQL left a transaction open and rollback failed: {error}"
        ),
    }
}

struct RendererSqlPolicyState {
    sql_length_limit: i32,
    vdbe_op_limit: i32,
    attached_limit: i32,
    attach_create_enabled: bool,
    attach_write_enabled: bool,
}

fn keep_first_cleanup_error<T>(
    first_error: &mut Option<anyhow::Error>,
    result: rusqlite::Result<T>,
) {
    if let Err(error) = result {
        if first_error.is_none() {
            *first_error = Some(error.into());
        }
    }
}

fn restore_renderer_sql_policy(
    conn: &mut Connection,
    state: &RendererSqlPolicyState,
    reserved_project_setting_guard_requested: bool,
) -> anyhow::Result<()> {
    let mut first_error = None;
    keep_first_cleanup_error(
        &mut first_error,
        crate::set_sqlite_progress_handler(conn, 0, None::<fn() -> bool>),
    );
    keep_first_cleanup_error(
        &mut first_error,
        crate::hook_registration::set_authorizer(
            conn,
            None::<fn(AuthContext<'_>) -> Authorization>,
        ),
    );
    if reserved_project_setting_guard_requested {
        keep_first_cleanup_error(&mut first_error, drop_reserved_project_setting_guard(conn));
    }
    keep_first_cleanup_error(
        &mut first_error,
        conn.set_db_config(
            DbConfig::SQLITE_DBCONFIG_ENABLE_ATTACH_CREATE,
            state.attach_create_enabled,
        ),
    );
    keep_first_cleanup_error(
        &mut first_error,
        conn.set_db_config(
            DbConfig::SQLITE_DBCONFIG_ENABLE_ATTACH_WRITE,
            state.attach_write_enabled,
        ),
    );
    keep_first_cleanup_error(
        &mut first_error,
        conn.set_limit(Limit::SQLITE_LIMIT_SQL_LENGTH, state.sql_length_limit),
    );
    keep_first_cleanup_error(
        &mut first_error,
        conn.set_limit(Limit::SQLITE_LIMIT_VDBE_OP, state.vdbe_op_limit),
    );
    keep_first_cleanup_error(
        &mut first_error,
        conn.set_limit(Limit::SQLITE_LIMIT_ATTACHED, state.attached_limit),
    );
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn sql_starts_with_keyword(sql: &str, keyword: &str) -> bool {
    let trimmed = sql.trim_start();
    let Some(prefix) = trimmed.get(..keyword.len()) else {
        return false;
    };
    prefix.eq_ignore_ascii_case(keyword)
        && trimmed[keyword.len()..]
            .chars()
            .next()
            .is_none_or(|character| !character.is_ascii_alphanumeric() && character != '_')
}

fn untrusted_sql_needs_reserved_project_setting_guard(sql: &str) -> bool {
    // Only an explicitly read-only first keyword skips the marker guard. A
    // leading comment, WITH clause, PRAGMA, malformed statement, or future
    // syntax stays fail-closed and receives the full untrusted policy.
    !["select", "values", "explain"]
        .iter()
        .any(|keyword| sql_starts_with_keyword(sql, keyword))
}

fn with_untrusted_sql_policy<T, F>(
    conn: &mut Connection,
    origin: SqlOrigin,
    clock_accessor_cache: &ClockAccessorCache,
    reserved_project_setting_guard_requested: bool,
    operation: F,
) -> anyhow::Result<T>
where
    F: FnOnce(&mut Connection) -> anyhow::Result<T>,
{
    let state = RendererSqlPolicyState {
        sql_length_limit: conn.limit(Limit::SQLITE_LIMIT_SQL_LENGTH)?,
        vdbe_op_limit: conn.limit(Limit::SQLITE_LIMIT_VDBE_OP)?,
        attached_limit: conn.limit(Limit::SQLITE_LIMIT_ATTACHED)?,
        attach_create_enabled: conn.db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_ATTACH_CREATE)?,
        attach_write_enabled: conn.db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_ATTACH_WRITE)?,
    };
    let denied_reason = Arc::new(Mutex::new(None::<String>));
    let budget_exhausted = Arc::new(AtomicBool::new(false));

    let denied_for_hook = Arc::clone(&denied_reason);
    let budget_for_hook = Arc::clone(&budget_exhausted);
    let setup_result = (|| -> rusqlite::Result<()> {
        if reserved_project_setting_guard_requested {
            install_reserved_project_setting_guard(conn)?;
        }
        conn.set_limit(Limit::SQLITE_LIMIT_SQL_LENGTH, RENDERER_SQL_LENGTH_LIMIT)?;
        conn.set_limit(Limit::SQLITE_LIMIT_VDBE_OP, RENDERER_VDBE_OP_LIMIT)?;
        conn.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_ATTACH_CREATE, false)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_ATTACH_WRITE, false)?;
        // 文の種類に依らず常に集合を渡す（`EXPLAIN` の DML や読み専用と判定された文でも、
        // trigger の本体の Read が空集合で拒否されないように）。cache が効けば schema_version
        // の読みだけ。
        clock_accessor_cache.ensure_read_view(conn);
        let allowed_clock_accessors = clock_accessor_cache.names(conn);
        let renderer_authorizer = move |ctx: AuthContext<'_>| {
            // SQLite の認可は列単位。予定と同じ列の JSON は式の評価前に NULL とし、
            // 公開できる scope の本文だけを型付きの復元確認から返す。件数は読める。
            let private_aux = matches!(ctx.action, AuthAction::Read { table_name, column_name }
                if table_name.eq_ignore_ascii_case("project_snapshot_aux")
                    && column_name.eq_ignore_ascii_case("payload_json"));
            let profile_reason = renderer_profile_egress_sql_rejection(&ctx);
            let clock_reason = || clock_surface_rejection(&ctx, allowed_clock_accessors.as_ref());
            if let Some(reason) = profile_reason
                .or_else(clock_reason)
                .or_else(|| renderer_sql_rejection(ctx, origin))
            {
                if let Ok(mut denied) = denied_for_hook.lock() {
                    // A direct mutation of a protected parent may also trigger
                    // an indirect legacy `ai_audit_events` cascade.  Preserve
                    // the audit-specific reason when SQLite reports the two
                    // authorizer actions in either order: the renderer must not
                    // be able to hide an audit mutation behind the parent's
                    // protected-writer error.
                    if denied.is_none()
                        || reason == "mutation of ai_audit_events"
                            && denied.as_deref() != Some("mutation of ai_audit_events")
                    {
                        *denied = Some(reason);
                    }
                }
                Authorization::Deny
            } else if private_aux {
                Authorization::Ignore
            } else {
                Authorization::Allow
            }
        };
        crate::hook_registration::set_authorizer(conn, Some(renderer_authorizer))?;
        let mut callbacks = 0usize;
        crate::set_sqlite_progress_handler(
            conn,
            RENDERER_PROGRESS_INTERVAL,
            Some(move || {
                callbacks += 1;
                if callbacks >= RENDERER_MAX_PROGRESS_CALLBACKS {
                    budget_for_hook.store(true, Ordering::Relaxed);
                    true
                } else {
                    false
                }
            }),
        )?;
        Ok(())
    })();
    if let Err(error) = setup_result {
        let _ = restore_renderer_sql_policy(conn, &state, reserved_project_setting_guard_requested);
        return Err(error.into());
    }

    UNTRUSTED_SQL_ACTIVE.with(|active| active.set(true));
    let result = operation(conn);
    UNTRUSTED_SQL_ACTIVE.with(|active| active.set(false));
    PENDING_INSERT_COLUMNS.with(|columns| {
        *columns.borrow_mut() = None;
    });

    let cleanup_result =
        restore_renderer_sql_policy(conn, &state, reserved_project_setting_guard_requested);
    if let Err(error) = cleanup_result {
        return Err(anyhow::anyhow!(
            "failed to restore SQLite policy after renderer SQL: {error}"
        ));
    }

    let denied = denied_reason.lock().ok().and_then(|reason| reason.clone());
    if let Some(reason) = denied {
        let code = if reason.starts_with(RENDERER_PROFILE_EGRESS_ERROR) {
            RENDERER_PROFILE_EGRESS_ERROR
        } else if reason.starts_with(RENDERER_TYPED_PAYLOAD_ERROR) {
            RENDERER_TYPED_PAYLOAD_ERROR
        } else if reason.contains("protected") {
            PROTECTED_WRITER_SQL_ERROR
        } else {
            RENDERER_SQL_SECURITY_ERROR
        };
        return Err(anyhow::anyhow!("{code}: denied {reason}"));
    }
    if budget_exhausted.load(Ordering::Relaxed) {
        return Err(anyhow::anyhow!(
            "{RENDERER_SQL_RESOURCE_ERROR}: execution budget exceeded"
        ));
    }

    if let Err(error) = &result {
        if error.to_string().contains(PROTECTED_WRITER_SQL_ERROR) {
            return Err(anyhow::anyhow!(
                "{PROTECTED_WRITER_SQL_ERROR}: denied mutation of reserved project setting"
            ));
        }
        if matches!(
            error.downcast_ref::<rusqlite::Error>(),
            Some(rusqlite::Error::SqliteFailure(failure, _))
                if failure.code == ErrorCode::AuthorizationForStatementDenied
        ) {
            return Err(anyhow::anyhow!(
                "{RENDERER_SQL_SECURITY_ERROR}: authorization denied"
            ));
        }
        if matches!(
            error.downcast_ref::<rusqlite::Error>(),
            Some(rusqlite::Error::SqliteFailure(failure, _))
                if failure.code == ErrorCode::OperationInterrupted
        ) {
            return Err(anyhow::anyhow!(
                "{RENDERER_SQL_RESOURCE_ERROR}: execution interrupted"
            ));
        }
    }
    result
}

#[must_use]
struct UntrustedStatementContext;

impl Drop for UntrustedStatementContext {
    fn drop(&mut self) {
        DENY_SESSION_WORK_DELETE.with(|deny| deny.set(true));
        DENY_AGENT_RECORD_DELETE.with(|deny| deny.set([true; AGENT_RECORD_TABLES.len()]));
    }
}

fn prepare_untrusted_statement_context(sql: &str) -> UntrustedStatementContext {
    let insert_columns = UNTRUSTED_SQL_ACTIVE.with(|active| {
        if !active.get() {
            return None;
        }
        let lowered = sql.trim_start().to_ascii_lowercase();
        // Parent cascades also report child DELETEs, so scope the denial to SQL naming session work.
        DENY_SESSION_WORK_DELETE.with(|deny| deny.set(lowered.contains("session_work")));
        // Apply the same cascade rule to each AgentRun and Mastra table.
        DENY_AGENT_RECORD_DELETE.with(|deny| {
            deny.set(AGENT_RECORD_TABLES.map(|table| lowered.contains(table)));
        });
        if lowered.starts_with("insert") {
            classify_insert_columns(sql)
        } else {
            None
        }
    });
    PENDING_INSERT_COLUMNS.with(|columns| {
        *columns.borrow_mut() = insert_columns;
    });
    UntrustedStatementContext
}

fn normalize_sql_identifier(token: &str) -> String {
    token
        .trim_end_matches(';')
        .rsplit('.')
        .next()
        .unwrap_or(token)
        .trim_matches(|character| matches!(character, '`' | '"' | '[' | ']'))
        .to_string()
}

/// SQLite's authorizer reports the parent DELETE before it reports a legacy
/// foreign-key cascade.  That means a protected `projects` delete could mask
/// the fact that it would also delete rows from the old `ai_audit_events`
/// ledger.  Preflight the simple DELETE form before preparing the statement so
/// the renderer receives the audit-specific denial and the operation never
/// starts.  The authorizer remains the authoritative guard for direct audit
/// mutations and less-common SQL forms.
fn renderer_indirect_ai_audit_cascade(conn: &Connection, sql: &str) -> rusqlite::Result<bool> {
    if !UNTRUSTED_SQL_ACTIVE.with(Cell::get) {
        return Ok(false);
    }

    let mut tokens = sql.split_whitespace();
    let Some(delete) = tokens.next() else {
        return Ok(false);
    };
    if !delete.eq_ignore_ascii_case("delete")
        || !tokens
            .next()
            .is_some_and(|token| token.eq_ignore_ascii_case("from"))
    {
        return Ok(false);
    }
    let Some(parent_token) = tokens.next() else {
        return Ok(false);
    };
    let parent_table = normalize_sql_identifier(parent_token);

    let mut statement = conn.prepare("PRAGMA foreign_key_list('ai_audit_events')")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let referenced_table: String = row.get(2)?;
        let on_delete: String = row.get(6)?;
        if on_delete.eq_ignore_ascii_case("CASCADE")
            && referenced_table.eq_ignore_ascii_case(&parent_table)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

impl Database {
    fn execute_batch_tx_with_conn(
        conn: &Connection,
        statements: &[BatchStatement],
    ) -> anyhow::Result<SqlExecutionResult> {
        // BEGIN IMMEDIATE acquires the write lock up front. A plain (deferred)
        // BEGIN only takes it on the first write, so a writer on the same DB
        // file (e.g. the MCP process) could slip in between and turn a later
        // statement into SQLITE_BUSY_SNAPSHOT — which busy_timeout cannot retry.
        with_runner_transaction_controls(|| conn.execute_batch("BEGIN IMMEDIATE"))?;
        let mut last_result = SqlExecutionResult {
            rows: Vec::new(),
            statement_may_mutate: false,
        };
        let result = (|| -> anyhow::Result<_> {
            let batch_plan_active =
                PROFILE_EGRESS_READ_ONLY_PLAN.with(|plan| plan.borrow().is_some());
            for (index, stmt) in statements.iter().enumerate() {
                if batch_plan_active {
                    PROFILE_EGRESS_READ_ONLY_REQUIRED
                        .with(|cell| cell.set(read_only_required_for_batch_statement(index)));
                }
                let execution =
                    Self::execute_with_conn_result(conn, &stmt.sql, &stmt.params, &stmt.method)?;
                last_result.statement_may_mutate |= execution.statement_may_mutate;
                last_result.rows = execution.rows;
            }
            Ok(last_result)
        })();
        match result {
            Ok(rows) => match with_runner_transaction_controls(|| conn.execute_batch("COMMIT")) {
                Ok(()) => Ok(rows),
                // A failed COMMIT (deferred FK check, busy, disk-full, ...) leaves
                // the transaction open on this shared single connection. Without
                // an explicit ROLLBACK the next caller inherits a zombie tx and
                // its writes silently ride on / get rolled back with it.
                Err(error) => {
                    let _ = with_runner_transaction_controls(|| conn.execute_batch("ROLLBACK"));
                    Err(error.into())
                }
            },
            Err(error) => {
                let _ = with_runner_transaction_controls(|| conn.execute_batch("ROLLBACK"));
                Err(error)
            }
        }
    }

    fn execute_batch_tx_impl(
        &self,
        statements: &[BatchStatement],
        origin: SqlOrigin,
    ) -> anyhow::Result<SqlExecutionResult> {
        let lock_started = Instant::now();
        let mut conn = self.lock_conn()?;
        let lock_wait_ms = lock_started.elapsed().as_millis();

        let sql_started = Instant::now();
        let result = if origin.is_untrusted() {
            match reject_stale_untrusted_transaction(&conn) {
                Ok(()) => {
                    let reserved_project_setting_guard_requested =
                        statements.iter().any(|statement| {
                            untrusted_sql_needs_reserved_project_setting_guard(&statement.sql)
                        });
                    let result = with_untrusted_sql_policy(
                        &mut conn,
                        origin,
                        &self.clock_accessor_cache,
                        reserved_project_setting_guard_requested,
                        |conn| Self::execute_batch_tx_with_conn(conn, statements),
                    );
                    reject_untrusted_transaction_after(&conn, result)
                }
                Err(error) => Err(error),
            }
        } else {
            Self::execute_batch_tx_with_conn(&conn, statements)
        };
        let sql_ms = sql_started.elapsed().as_millis();
        if lock_wait_ms + sql_ms >= SLOW_DB_CALL_MS {
            let first_sql = statements
                .first()
                .map(|s| log_prefix(&s.sql))
                .unwrap_or_default();
            tracing::warn!(
                "database.execute_batch_tx lock_wait={}ms sql={}ms stmts={} origin={:?} first_sql={:?}",
                lock_wait_ms,
                sql_ms,
                statements.len(),
                origin,
                first_sql
            );
        }
        result
    }

    /// Execute a list of SQL statements in a single transaction.
    /// Each item is `{ sql, params, method }`. Returns last statement's rows.
    /// Trusted backend API; renderer adapters must call
    /// [`Database::execute_batch_tx_renderer`] instead.
    pub fn execute_batch_tx(
        &self,
        statements: &[BatchStatement],
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        Ok(self
            .execute_batch_tx_impl(statements, SqlOrigin::TrustedDomainWriter)?
            .rows)
    }

    pub fn execute_batch_tx_with_origin(
        &self,
        origin: SqlOrigin,
        statements: &[BatchStatement],
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        Ok(self.execute_batch_tx_impl(statements, origin)?.rows)
    }

    /// Execute renderer-origin statements under the connection-local
    /// authorizer, defensive db-config, and resource limits.
    pub fn execute_batch_tx_renderer(
        &self,
        statements: &[BatchStatement],
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        Ok(self.execute_batch_tx_renderer_with_result(statements)?.rows)
    }

    pub fn execute_batch_tx_renderer_with_result(
        &self,
        statements: &[BatchStatement],
    ) -> anyhow::Result<SqlExecutionResult> {
        self.execute_batch_tx_impl(statements, SqlOrigin::Renderer)
    }

    /// Execute renderer-origin statements with the Native D2a plaintext
    /// publication guard layered onto the shared SQLite authorizer.
    pub fn execute_batch_tx_renderer_profile_egress(
        &self,
        statements: &[BatchStatement],
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        Ok(self
            .execute_batch_tx_renderer_profile_egress_with_result(statements)?
            .rows)
    }

    pub fn execute_batch_tx_renderer_profile_egress_with_result(
        &self,
        statements: &[BatchStatement],
    ) -> anyhow::Result<SqlExecutionResult> {
        with_profile_egress_sql(|| self.execute_batch_tx_impl(statements, SqlOrigin::Renderer))
    }

    pub fn execute_batch_tx_untrusted(
        &self,
        origin: SqlOrigin,
        statements: &[BatchStatement],
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        anyhow::ensure!(
            origin.is_untrusted(),
            "execute_batch_tx_untrusted requires an untrusted SqlOrigin"
        );
        Ok(self.execute_batch_tx_impl(statements, origin)?.rows)
    }

    pub fn execute_with_conn(
        conn: &Connection,
        sql: &str,
        params: &[Value],
        method: &str,
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        Ok(Self::execute_with_conn_result(conn, sql, params, method)?.rows)
    }

    fn execute_with_conn_result(
        conn: &Connection,
        sql: &str,
        params: &[Value],
        method: &str,
    ) -> anyhow::Result<SqlExecutionResult> {
        let _statement_context = prepare_untrusted_statement_context(sql);
        if renderer_indirect_ai_audit_cascade(conn, sql)? {
            return Err(anyhow::anyhow!(
                "{RENDERER_SQL_SECURITY_ERROR}: denied mutation of ai_audit_events"
            ));
        }
        let mut stmt = conn.prepare(sql)?;
        let statement_may_mutate = !stmt.readonly();
        // `own-data-read` (K3/2): Electron main classified this statement as a
        // read of the author's own data.  The authorizer cannot see that a
        // `WITH ... INSERT INTO <unlisted table>` writes, but SQLite's own
        // prepared statement can, so require it to be read-only before running.
        if PROFILE_EGRESS_SQL_ACTIVE.with(Cell::get)
            && PROFILE_EGRESS_READ_ONLY_REQUIRED.with(Cell::get)
            && statement_may_mutate
        {
            anyhow::bail!(
                "{RENDERER_PROFILE_EGRESS_ERROR}: own-data-read statement is not read-only"
            );
        }
        // SQLite itself is the parser for DML result shape. Checking
        // `readonly` plus `column_count` rejects every DML `RETURNING` form
        // (including CTE variants) before execution without a pseudo parser.
        if PROFILE_EGRESS_SQL_ACTIVE.with(Cell::get)
            && statement_may_mutate
            && stmt.column_count() > 0
        {
            anyhow::bail!("{RENDERER_PROFILE_EGRESS_ERROR}: DML result plaintext is not published");
        }
        let native_params: Vec<Box<dyn rusqlite::types::ToSql>> = params
            .iter()
            .map(|v| -> Box<dyn rusqlite::types::ToSql> {
                match v {
                    Value::Null => Box::new(Option::<String>::None),
                    Value::Bool(b) => Box::new(*b),
                    Value::Number(n) => {
                        if let Some(i) = n.as_i64() {
                            Box::new(i)
                        } else {
                            Box::new(n.as_f64().unwrap_or(0.0))
                        }
                    }
                    Value::String(s) => Box::new(s.clone()),
                    _ => Box::new(v.to_string()),
                }
            })
            .collect();
        let param_refs: Vec<&dyn rusqlite::types::ToSql> =
            native_params.iter().map(|p| p.as_ref()).collect();

        if method == "run" {
            stmt.execute(params_from_iter(param_refs.iter()))?;
            return Ok(SqlExecutionResult {
                rows: vec![],
                statement_may_mutate,
            });
        }

        let column_names: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
        let rows = stmt.query_map(params_from_iter(param_refs.iter()), |row| {
            let mut map = serde_json::Map::new();
            for (i, col_name) in column_names.iter().enumerate() {
                let val: Value = match row.get_ref(i) {
                    Ok(rusqlite::types::ValueRef::Null) => Value::Null,
                    Ok(rusqlite::types::ValueRef::Integer(n)) => Value::Number(n.into()),
                    Ok(rusqlite::types::ValueRef::Real(f)) => {
                        Value::Number(serde_json::Number::from_f64(f).unwrap_or_else(|| 0.into()))
                    }
                    Ok(rusqlite::types::ValueRef::Text(s)) => {
                        Value::String(String::from_utf8_lossy(s).to_string())
                    }
                    Ok(rusqlite::types::ValueRef::Blob(b)) => {
                        Value::String(format!("[blob {} bytes]", b.len()))
                    }
                    Err(_) => Value::Null,
                };
                // The proxy maps rows positionally on the JS side
                // (`Object.values(row)` in src/db/client.ts) over this
                // insertion-ordered map (serde_json `preserve_order`). A JOIN
                // that yields two columns with the same name would collide on
                // insert, dropping a value and shifting every later column. Keep
                // arity/order intact by suffixing duplicate keys; the key text is
                // irrelevant to the positional mapping.
                if map.contains_key(col_name) {
                    map.insert(format!("{col_name}\u{0}{i}"), val);
                } else {
                    map.insert(col_name.clone(), val);
                }
            }
            Ok(map)
        })?;

        let mut result = Vec::new();
        for row in rows {
            result.push(row?);
        }
        if method == "get" {
            return Ok(SqlExecutionResult {
                rows: result.into_iter().take(1).collect(),
                statement_may_mutate,
            });
        }
        Ok(SqlExecutionResult {
            rows: result,
            statement_may_mutate,
        })
    }

    pub fn execute(
        &self,
        sql: &str,
        params: &[Value],
        method: &str,
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        Ok(self
            .execute_impl(sql, params, method, SqlOrigin::TrustedDomainWriter)?
            .rows)
    }

    /// Execute one renderer-origin statement under the restricted policy.
    pub fn execute_renderer(
        &self,
        sql: &str,
        params: &[Value],
        method: &str,
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        Ok(self.execute_renderer_with_result(sql, params, method)?.rows)
    }

    pub fn execute_renderer_with_result(
        &self,
        sql: &str,
        params: &[Value],
        method: &str,
    ) -> anyhow::Result<SqlExecutionResult> {
        self.execute_impl(sql, params, method, SqlOrigin::Renderer)
    }

    /// Execute one renderer-origin statement with the Native D2a plaintext
    /// publication guard layered onto the shared SQLite authorizer.
    pub fn execute_renderer_profile_egress(
        &self,
        sql: &str,
        params: &[Value],
        method: &str,
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        Ok(self
            .execute_renderer_profile_egress_with_result(sql, params, method)?
            .rows)
    }

    pub fn execute_renderer_profile_egress_with_result(
        &self,
        sql: &str,
        params: &[Value],
        method: &str,
    ) -> anyhow::Result<SqlExecutionResult> {
        with_profile_egress_sql(|| self.execute_impl(sql, params, method, SqlOrigin::Renderer))
    }

    /// [`Self::execute_renderer_profile_egress_with_result`] for a statement
    /// whose `own-data-read` classification Electron main supplied.  When
    /// `read_only_required` is true the prepared statement must be read-only.
    pub fn execute_renderer_profile_egress_classified_with_result(
        &self,
        sql: &str,
        params: &[Value],
        method: &str,
        read_only_required: bool,
    ) -> anyhow::Result<SqlExecutionResult> {
        with_profile_egress_sql(|| {
            let _scope = ReadOnlyRequiredScope::single(read_only_required);
            self.execute_impl(sql, params, method, SqlOrigin::Renderer)
        })
    }

    /// Batch form of [`Self::execute_renderer_profile_egress_classified_with_result`]:
    /// `read_only_required[i]` is the classification of `statements[i]`.  A
    /// length mismatch is rejected before anything runs.
    pub fn execute_batch_tx_renderer_profile_egress_classified_with_result(
        &self,
        statements: &[BatchStatement],
        read_only_required: &[bool],
    ) -> anyhow::Result<SqlExecutionResult> {
        anyhow::ensure!(
            statements.len() == read_only_required.len(),
            "{RENDERER_PROFILE_EGRESS_ERROR}: own-data-read classification does not match the batch"
        );
        with_profile_egress_sql(|| {
            let _scope = ReadOnlyRequiredScope::batch(read_only_required.to_vec());
            self.execute_batch_tx_impl(statements, SqlOrigin::Renderer)
        })
    }

    pub fn execute_with_origin(
        &self,
        origin: SqlOrigin,
        sql: &str,
        params: &[Value],
        method: &str,
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        Ok(self.execute_impl(sql, params, method, origin)?.rows)
    }

    pub fn execute_untrusted(
        &self,
        origin: SqlOrigin,
        sql: &str,
        params: &[Value],
        method: &str,
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        anyhow::ensure!(
            origin.is_untrusted(),
            "execute_untrusted requires an untrusted SqlOrigin"
        );
        Ok(self.execute_impl(sql, params, method, origin)?.rows)
    }

    fn execute_impl(
        &self,
        sql: &str,
        params: &[Value],
        method: &str,
        origin: SqlOrigin,
    ) -> anyhow::Result<SqlExecutionResult> {
        let lock_started = Instant::now();
        let mut conn = self.lock_conn()?;
        let lock_wait_ms = lock_started.elapsed().as_millis();

        let sql_started = Instant::now();
        let result = if origin.is_untrusted() {
            match reject_stale_untrusted_transaction(&conn) {
                Ok(()) => {
                    let reserved_project_setting_guard_requested =
                        untrusted_sql_needs_reserved_project_setting_guard(sql);
                    let result = with_untrusted_sql_policy(
                        &mut conn,
                        origin,
                        &self.clock_accessor_cache,
                        reserved_project_setting_guard_requested,
                        |conn| Self::execute_with_conn_result(conn, sql, params, method),
                    );
                    reject_untrusted_transaction_after(&conn, result)
                }
                Err(error) => Err(error),
            }
        } else {
            Self::execute_with_conn_result(&conn, sql, params, method)
        };
        let sql_ms = sql_started.elapsed().as_millis();
        if lock_wait_ms + sql_ms >= SLOW_DB_CALL_MS {
            tracing::warn!(
                "database.execute lock_wait={}ms sql={}ms method={} origin={:?} sql={:?}",
                lock_wait_ms,
                sql_ms,
                method,
                origin,
                log_prefix(sql)
            );
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::super::foreshadow;
    use super::super::narrative_extraction::maintenance_runtime::SCAN_IMPORT_STATE_KEY;
    use super::*;
    use grimodex_core::codex_state_storage::{
        has_v56_codex_state_storage, CODEX_STATE_CAPTURES, CODEX_STATE_CHANGES,
    };
    use std::collections::BTreeSet;
    use std::path::PathBuf;

    fn test_db() -> Database {
        Database::new(std::path::Path::new(":memory:")).expect("open in-memory database")
    }

    fn current_schema_db() -> Database {
        crate::test_support::current_schema_memory().expect("current-schema fixture")
    }

    fn temp_sqlite_path(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "grimodex-renderer-sql-{label}-{}.db",
            uuid::Uuid::new_v4()
        ))
    }

    fn seed_renderer_chat_message(db: &Database, suffix: &str) -> (String, String) {
        let session_id = format!("renderer-cascade-session-{suffix}");
        let message_id = format!("renderer-cascade-message-{suffix}");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO chat_sessions(id,project_id) VALUES (?1,'default-project')",
                [&session_id],
            )?;
            conn.execute(
                "INSERT INTO chat_messages(id,session_id,role,content,created_at)
                 VALUES (?1,?2,'user','captured body','2026-09-29T08:00:00.000Z')",
                rusqlite::params![message_id, session_id],
            )?;
            Ok(())
        })
        .expect("seed renderer-delete chat row");
        (session_id, message_id)
    }

    fn seed_renderer_current_capture(db: &Database, suffix: &str) -> (String, String, String) {
        let (session_id, message_id) = seed_renderer_chat_message(db, suffix);
        let capture_id = format!("renderer-cascade-capture-{suffix}");
        let submission_id = format!("renderer-cascade-submission-{suffix}");
        let version = crate::nir1_generation::bind_human_message(
            db,
            "default-project",
            &session_id,
            &message_id,
            1_790_000_000_000,
        )
        .expect("bind captured Human version");
        let digest = format!("sha256:{}", "a".repeat(64));
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO nir1_chat_input_captures
                    (capture_id,project_id,chat_session_id,scene_id,submission_id,
                     submission_digest,message_id,message_version_id,owner_json,state,created_at_ms)
                 VALUES (?1,'default-project',?2,'renderer-cascade-scene',?3,?4,?5,?6,'{}','current',?7)",
                rusqlite::params![
                    capture_id,
                    session_id,
                    submission_id,
                    digest,
                    message_id,
                    version.id,
                    version.created_at_ms,
                ],
            )?;
            conn.execute(
                "INSERT INTO nir1_chat_input_submission_keys
                    (submission_id,capture_id,submission_digest,created_at_ms)
                 VALUES (?1,?2,?3,?4)",
                rusqlite::params![submission_id, capture_id, digest, version.created_at_ms],
            )?;
            Ok(())
        })
        .expect("seed current Human capture and durable tombstone");
        (session_id, message_id, capture_id)
    }

    fn observe_capture_delete_accessors(
        db: &Database,
        sql: &str,
        key: &str,
    ) -> Vec<Option<String>> {
        let observed = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed_for_authorizer = std::sync::Arc::clone(&observed);
        db.with_conn_mut(|conn| {
            conn.authorizer(Some(move |ctx: AuthContext<'_>| {
                if matches!(&ctx.action, AuthAction::Delete { table_name }
                    if *table_name == "nir1_chat_input_captures")
                {
                    observed_for_authorizer
                        .lock()
                        .expect("capture DELETE observation lock")
                        .push(ctx.accessor.map(str::to_owned));
                }
                Authorization::Allow
            }))?;
            let deletion = conn.execute(sql, [key]);
            let reset = conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
            deletion?;
            reset?;
            Ok(())
        })
        .expect("observe SQLite foreign-key/delete authorizer actions");
        let accessors = observed
            .lock()
            .expect("capture DELETE observation lock")
            .clone();
        accessors
    }

    #[test]
    fn renderer_sql_allows_normal_crud_but_not_schema_changes() {
        let db = test_db();
        db.execute(
            "CREATE TABLE renderer_crud (id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
            &[],
            "run",
        )
        .expect("trusted schema setup");

        db.execute_renderer(
            "INSERT INTO renderer_crud (id, value) VALUES (?1, ?2)",
            &[Value::from(1), Value::from("before")],
            "run",
        )
        .expect("renderer insert");
        db.execute_renderer(
            "UPDATE renderer_crud SET value = ?1 WHERE id = ?2",
            &[Value::from("after"), Value::from(1)],
            "run",
        )
        .expect("renderer update");
        let rows = db
            .execute_renderer(
                "SELECT value FROM renderer_crud WHERE id = ?1",
                &[Value::from(1)],
                "get",
            )
            .expect("renderer select");
        assert_eq!(rows[0]["value"], Value::from("after"));
        db.execute_renderer(
            "DELETE FROM renderer_crud WHERE id = ?1",
            &[Value::from(1)],
            "run",
        )
        .expect("renderer delete");

        let error = db
            .execute_renderer("CREATE TABLE blocked (id INTEGER)", &[], "run")
            .expect_err("renderer schema changes must be rejected");
        assert!(
            error
                .to_string()
                .contains("RENDERER_SQL_SECURITY: denied schema operation"),
            "unexpected error: {error}"
        );
        db.execute("CREATE TABLE trusted (id INTEGER)", &[], "run")
            .expect("trusted backend schema operation remains available");
    }

    #[test]
    fn renderer_parent_deletes_cleanup_captures_through_native_triggers() -> anyhow::Result<()> {
        let db = current_schema_db();
        let schema_version: i32 = db
            .with_conn(|conn| Ok(conn.query_row("PRAGMA user_version", [], |row| row.get(0))?))
            .expect("read migrated version");
        assert_eq!(schema_version, grimodex_core::SCHEMA_VERSION);

        let (_, empty_message) = seed_renderer_chat_message(&db, "empty");
        let codex_id = "renderer-cascade-codex-empty";
        let snippet_id = "renderer-cascade-snippet-empty";
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO codex_entries(id,project_id,type,name,source_chat_message_id)
                 VALUES (?1,'default-project','character','Source fixture',?2)",
                rusqlite::params![codex_id, empty_message],
            )?;
            conn.execute(
                "INSERT INTO snippets(id,project_id,title,content,source_chat_message_id)
                 VALUES (?1,'default-project','Source fixture','{}',?2)",
                rusqlite::params![snippet_id, empty_message],
            )?;
            Ok(())
        })?;
        for (sql, id) in [
            (
                "UPDATE codex_entries SET source_chat_message_id=NULL WHERE id=?1",
                codex_id,
            ),
            (
                "UPDATE snippets SET source_chat_message_id=NULL WHERE id=?1",
                snippet_id,
            ),
        ] {
            let error = db
                .execute_renderer(sql, &[Value::from(id)], "run")
                .expect_err("direct protected provenance update remains denied");
            assert!(error.to_string().contains(PROTECTED_WRITER_SQL_ERROR));
        }
        db.execute_renderer(
            "DELETE FROM chat_messages WHERE id=?1",
            &[Value::from(empty_message.as_str())],
            "run",
        )
        .expect("ordinary message DELETE without a capture remains allowed");
        let empty_message_count: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT count(*) FROM chat_messages WHERE id=?1",
                    [&empty_message],
                    |row| row.get(0),
                )?)
            })
            .expect("read deleted message");
        assert_eq!(empty_message_count, 0);
        let nulled_sources: (Option<String>, Option<String>) = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT source_chat_message_id FROM codex_entries WHERE id=?1",
                        [codex_id],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT source_chat_message_id FROM snippets WHERE id=?1",
                        [snippet_id],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("read nulled provenance references");
        assert_eq!(nulled_sources, (None, None));

        let (_, message_id, message_capture) = seed_renderer_current_capture(&db, "message");
        let direct_capture_error = db
            .execute_renderer(
                "DELETE FROM nir1_chat_input_captures WHERE capture_id=?1",
                &[Value::from(message_capture.as_str())],
                "run",
            )
            .expect_err("direct protected capture DELETE remains denied with a live row");
        assert!(direct_capture_error
            .to_string()
            .contains(PROTECTED_WRITER_SQL_ERROR));
        let message_version: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT message_version_id FROM nir1_chat_input_captures WHERE capture_id=?1",
                    [&message_capture],
                    |row| row.get(0),
                )?)
            })
            .expect("read version before parent delete");
        db.execute_renderer(
            "DELETE FROM chat_messages WHERE id=?1",
            &[Value::from(message_id.as_str())],
            "run",
        )
        .expect("renderer message DELETE cleans its capture");
        let message_cleanup: (i64, i64, i64, i64) = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT count(*) FROM chat_messages WHERE id=?1",
                        [&message_id],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT count(*) FROM nir1_chat_input_captures WHERE capture_id=?1",
                        [&message_capture],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT count(*) FROM nir1_chat_input_submission_keys WHERE capture_id=?1",
                        [&message_capture],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT invalidated FROM nir1_generation_message_versions WHERE id=?1",
                        [&message_version],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("verify message/capture cleanup and tombstone");
        assert_eq!(message_cleanup, (0, 0, 1, 1));

        let (session_id, session_message, session_capture) =
            seed_renderer_current_capture(&db, "session");
        db.execute_renderer(
            "DELETE FROM chat_sessions WHERE id=?1",
            &[Value::from(session_id.as_str())],
            "run",
        )
        .expect("renderer session DELETE cleans captures before message cascade");
        let session_cleanup: (i64, i64, i64) = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT count(*) FROM chat_sessions WHERE id=?1",
                        [&session_id],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT count(*) FROM chat_messages WHERE id=?1",
                        [&session_message],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT count(*) FROM nir1_chat_input_captures WHERE capture_id=?1",
                        [&session_capture],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("verify session cleanup");
        assert_eq!(session_cleanup, (0, 0, 0));

        let (history_session, history_message, history_capture) =
            seed_renderer_current_capture(&db, "history-clear");
        db.execute_renderer(
            "DELETE FROM chat_messages WHERE session_id=?1",
            &[Value::from(history_session.as_str())],
            "run",
        )
        .expect("renderer history-clear DELETE cleans captures");
        let history_cleanup: (i64, i64, i64) = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT count(*) FROM chat_sessions WHERE id=?1",
                        [&history_session],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT count(*) FROM chat_messages WHERE id=?1",
                        [&history_message],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT count(*) FROM nir1_chat_input_captures WHERE capture_id=?1",
                        [&history_capture],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("verify history clear cleanup");
        assert_eq!(history_cleanup, (1, 0, 0));

        let (_, project_session, project_message, project_capture, project_submission) = {
            let project = "renderer-native-project-delete";
            let session = "renderer-native-project-session";
            let message = "renderer-native-project-message";
            db.with_conn(|conn| {
                conn.execute("INSERT INTO projects(id,title) VALUES (?1,'Project')", [project])?;
                conn.execute("INSERT INTO chat_sessions(id,project_id) VALUES (?1,?2)", [session, project])?;
                conn.execute(
                    "INSERT INTO chat_messages(id,session_id,role,content,created_at) VALUES (?1,?2,'user','body','2026-09-29T08:00:00.000Z')",
                    [message, session],
                )?;
                Ok(())
            })?;
            let version = crate::nir1_generation::bind_human_message(
                &db,
                project,
                session,
                message,
                1_790_000_000_001,
            )?;
            let capture = "renderer-native-project-capture";
            let submission = "renderer-native-project-submission";
            let digest = format!("sha256:{}", "b".repeat(64));
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO nir1_chat_input_captures
                     (capture_id,project_id,chat_session_id,scene_id,submission_id,submission_digest,
                      message_id,message_version_id,owner_json,state,created_at_ms)
                     VALUES (?1,?2,?3,'project-scene',?4,?5,?6,?7,'{}','current',?8)",
                    rusqlite::params![capture, project, session, submission, digest, message, version.id, version.created_at_ms],
                )?;
                conn.execute(
                    "INSERT INTO nir1_chat_input_submission_keys
                     (submission_id,capture_id,submission_digest,created_at_ms) VALUES (?1,?2,?3,?4)",
                    rusqlite::params![submission, capture, digest, version.created_at_ms],
                )?;
                Ok(())
            })?;
            (
                project,
                session.to_owned(),
                message.to_owned(),
                capture.to_owned(),
                submission.to_owned(),
            )
        };
        db.execute(
            "DELETE FROM projects WHERE id=?1",
            &[Value::from("renderer-native-project-delete")],
            "run",
        )
        .expect("trusted project lifecycle deletion cleans captures");
        let project_cleanup: (i64, i64, i64, i64) = db.with_conn(|conn| {
            Ok((
                conn.query_row("SELECT count(*) FROM chat_sessions WHERE id=?1", [&project_session], |row| row.get(0))?,
                conn.query_row("SELECT count(*) FROM chat_messages WHERE id=?1", [&project_message], |row| row.get(0))?,
                conn.query_row("SELECT count(*) FROM nir1_chat_input_captures WHERE capture_id=?1", [&project_capture], |row| row.get(0))?,
                conn.query_row("SELECT count(*) FROM nir1_chat_input_submission_keys WHERE submission_id=?1", [&project_submission], |row| row.get(0))?,
            ))
        }).expect("verify trusted project cascade");
        assert_eq!(project_cleanup, (0, 0, 0, 1));
        let fk_violations: i64 = db
            .with_conn(|conn| {
                Ok(
                    conn.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
                        row.get(0)
                    })?,
                )
            })
            .expect("run foreign_key_check after parent cleanup");
        assert_eq!(fk_violations, 0);

        let observer_db = current_schema_db();
        let (_, observed_message, _) =
            seed_renderer_current_capture(&observer_db, "observer-trigger");
        let (_, _, direct_capture) = seed_renderer_current_capture(&observer_db, "observer-direct");
        let accessors = observe_capture_delete_accessors(
            &observer_db,
            "DELETE FROM chat_messages WHERE id=?1",
            &observed_message,
        );
        let direct_accessors = observe_capture_delete_accessors(
            &observer_db,
            "DELETE FROM nir1_chat_input_captures WHERE capture_id=?1",
            &direct_capture,
        );
        assert_eq!(
            accessors,
            vec![Some("nir1_chat_input_capture_message_delete".to_owned())]
        );
        assert_eq!(direct_accessors, vec![None]);
        Ok(())
    }

    #[test]
    fn renderer_v40_chat_insert_allows_only_canonical_capture_state_retirement() {
        let db = current_schema_db();
        let schema_version: i32 = db
            .with_conn(|conn| Ok(conn.query_row("PRAGMA user_version", [], |row| row.get(0))?))
            .expect("schema version");
        assert_eq!(schema_version, grimodex_core::SCHEMA_VERSION);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects(id,title) VALUES ('renderer-v40-project','Project')",
                [],
            )?;
            conn.execute(
                "INSERT INTO chat_sessions(id,project_id) VALUES ('renderer-v40-session','renderer-v40-project')",
                [],
            )?;
            Ok(())
        })
        .expect("seed chat scope");

        // Pin SQLite's actual nested trigger callback instead of assuming the
        // accessor name from the SQL declaration.
        let capture_updates = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let capture_updates_for_auth = std::sync::Arc::clone(&capture_updates);
        db.with_conn_mut(|conn| {
            conn.authorizer(Some(move |ctx: AuthContext<'_>| {
                if matches!(&ctx.action, AuthAction::Update { table_name, column_name }
                    if *table_name == "nir1_chat_input_captures" && *column_name == "state")
                {
                    capture_updates_for_auth
                        .lock()
                        .expect("authorizer observation lock")
                        .push(ctx.accessor.map(str::to_owned));
                }
                Authorization::Allow
            }))?;
            let insert = conn.execute(
                "INSERT INTO chat_messages(id,session_id,role,content,created_at)
                 VALUES ('renderer-v40-context-probe','renderer-v40-session','user','probe','2026-09-29T08:00:00.000Z')",
                [],
            );
            conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            insert?;
            Ok(())
        })
        .expect("observe the v40 trigger authorizer action");
        assert_eq!(
            *capture_updates.lock().expect("authorizer observation lock"),
            vec![Some(
                "nir1_chat_input_capture_new_human_invalidate".to_owned()
            )]
        );

        let ordinary_insert = "INSERT INTO chat_messages(id,session_id,role,content,created_at)
            VALUES (?1,?2,'user',?3,?4)";
        db.execute_renderer(
            ordinary_insert,
            &[
                Value::from("renderer-v40-legacy-human"),
                Value::from("renderer-v40-session"),
                Value::from("ordinary unrestricted chat"),
                Value::from("2026-09-29T08:01:00.000Z"),
            ],
            "run",
        )
        .expect("ordinary renderer chat insert without a capture");
        let persisted: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT count(*) FROM chat_messages WHERE id='renderer-v40-legacy-human'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("verify ordinary chat persistence");
        assert_eq!(persisted, 1);

        let restricted_error = db
            .execute_renderer_profile_egress(
                ordinary_insert,
                &[
                    Value::from("renderer-v40-restricted-human"),
                    Value::from("renderer-v40-session"),
                    Value::from("still protected from generic SQL"),
                    Value::from("2026-09-29T08:02:00.000Z"),
                ],
                "run",
            )
            .expect_err("profile-egress keeps generic chat DML protected");
        assert!(restricted_error
            .to_string()
            .contains(RENDERER_PROFILE_EGRESS_ERROR));
        let restricted_delete = db
            .execute_renderer_profile_egress(
                "DELETE FROM chat_messages WHERE id=?1",
                &[Value::from("renderer-v40-legacy-human")],
                "run",
            )
            .expect_err("profile-egress keeps generic chat deletes protected");
        assert!(restricted_delete
            .to_string()
            .contains(RENDERER_PROFILE_EGRESS_ERROR));

        let (_, _, _) = seed_renderer_current_capture(&db, "delete-spoof");
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TABLE renderer_capture_trigger_probe(id TEXT PRIMARY KEY);
                 CREATE TABLE renderer_capture_delete_probe(id TEXT PRIMARY KEY);
                 CREATE TRIGGER nir1_chat_input_capture_new_human_invalidate_spoof
                 AFTER INSERT ON renderer_capture_trigger_probe BEGIN
                   UPDATE nir1_chat_input_captures SET state='superseded'
                    WHERE capture_id='missing';
                 END;
                 CREATE TRIGGER renderer_capture_delete_spoof
                 AFTER INSERT ON renderer_capture_delete_probe BEGIN
                   DELETE FROM nir1_chat_input_captures
                    WHERE capture_id='renderer-cascade-capture-delete-spoof';
                 END;
                 CREATE VIEW renderer_capture_state AS
                   SELECT capture_id,state FROM nir1_chat_input_captures;
                 CREATE TRIGGER renderer_capture_state_update
                 INSTEAD OF UPDATE ON renderer_capture_state BEGIN
                   UPDATE nir1_chat_input_captures SET state=NEW.state
                    WHERE capture_id=OLD.capture_id;
                 END",
            )?;
            Ok(())
        })
        .expect("trusted negative-path trigger fixtures");

        for sql in [
            "UPDATE nir1_chat_input_captures SET state='superseded'",
            "UPDATE nir1_chat_input_captures SET owner_json='{}'",
            "UPDATE nir1_chat_input_captures AS c SET state='superseded' WHERE c.capture_id='missing'",
            "WITH chosen AS (SELECT 'missing' AS capture_id) UPDATE nir1_chat_input_captures SET state='superseded' WHERE capture_id=(SELECT capture_id FROM chosen)",
            "INSERT INTO nir1_chat_input_captures(capture_id) VALUES ('renderer-forged')",
            "DELETE FROM nir1_chat_input_captures",
            "INSERT INTO nir1_chat_input_submission_keys(submission_id) VALUES ('renderer-forged')",
            "UPDATE nir1_chat_input_submission_keys SET submission_digest='renderer-forged'",
            "DELETE FROM nir1_chat_input_submission_keys",
            "UPDATE renderer_capture_state SET state='superseded' WHERE capture_id='missing'",
            "INSERT INTO renderer_capture_trigger_probe(id) VALUES ('spoof')",
            "INSERT INTO renderer_capture_delete_probe(id) VALUES ('spoof')",
        ] {
            let error = db
                .execute_renderer(sql, &[], "run")
                .expect_err("noncanonical capture writer must remain denied");
            assert!(
                error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                "unexpected error for {sql}: {error}"
            );
        }
        let forged_ddl = db
            .execute_renderer(
                "CREATE TRIGGER renderer_forged_capture_trigger AFTER INSERT ON renderer_capture_trigger_probe BEGIN SELECT 1; END",
                &[],
                "run",
            )
            .expect_err("renderer DDL cannot create an authorized accessor");
        assert!(forged_ddl.to_string().contains("schema operation"));

        let restricted_row: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT count(*) FROM chat_messages WHERE id='renderer-v40-restricted-human'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("verify restricted insert did not persist");
        assert_eq!(restricted_row, 0);
    }

    /// agent の書き込み tool が出典にする assistant の行は、turn の完了前に空の行として
    /// 作り、完了時に同じ id へ UPSERT（drizzle の `on conflict … do update … where … returning`）
    /// で最終の内容にする。この SQL が renderer の generic SQL を通ること、user 行を上書き
    /// しないこと、NIR-1 の user INSERT trigger（capture の superseded）に触れないことを固定する。
    #[test]
    fn renderer_reserved_assistant_row_upsert_passes_generic_sql_without_the_user_trigger() {
        let db = current_schema_db();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects(id,title) VALUES ('reserved-project','Project')",
                [],
            )?;
            conn.execute(
                "INSERT INTO chat_sessions(id,project_id) VALUES ('reserved-session','reserved-project')",
                [],
            )?;
            conn.execute(
                "INSERT INTO chat_messages(id,session_id,role,content,created_at)
                 VALUES ('reserved-user','reserved-session','user','u','2026-11-18T10:00:00.000Z')",
                [],
            )?;
            Ok(())
        })
        .expect("seed chat scope");
        let upsert = "insert into \"chat_messages\" (\"id\", \"session_id\", \"role\", \"content\", \"model\", \"tokens_in\", \"tokens_out\", \"duration_ms\", \"metadata\", \"is_starred\", \"is_summarized\", \"created_at\") values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (\"chat_messages\".\"id\") do update set \"content\" = ?, \"model\" = ?, \"tokens_in\" = ?, \"tokens_out\" = ?, \"metadata\" = ? where (\"chat_messages\".\"session_id\" = ? and \"chat_messages\".\"role\" = ? and \"chat_messages\".\"content\" = ? and \"chat_messages\".\"metadata\" is null) returning \"id\", \"session_id\", \"role\", \"content\"";
        let params = |id: &str, role: &str, content: &str| {
            vec![
                Value::from(id),
                Value::from("reserved-session"),
                Value::from(role),
                Value::from(content),
                Value::Null,
                Value::Null,
                Value::Null,
                Value::Null,
                Value::Null,
                Value::from(0),
                Value::from(0),
                Value::from("2026-11-18T10:00:00.001Z"),
                Value::from(content),
                Value::from("model"),
                Value::from(1),
                Value::from(2),
                Value::from("{\"stopped\":true}"),
                Value::from("reserved-session"),
                Value::from("assistant"),
                Value::from(""),
            ]
        };

        // 予約（空の行）→ 完了時の UPSERT。
        db.execute_renderer(
            upsert,
            &params("reserved-assistant", "assistant", ""),
            "all",
        )
        .expect("reserve the assistant row");
        let finalized = db
            .execute_renderer(
                upsert,
                &params("reserved-assistant", "assistant", "final"),
                "all",
            )
            .expect("finalize the reserved assistant row");
        assert!(
            format!("{finalized:?}").contains("final"),
            "UPSERT must return the updated row: {finalized:?}"
        );
        // user 行には効かない（WHERE の role で弾かれ、行は変わらない）。
        db.execute_renderer(upsert, &params("reserved-user", "assistant", "x"), "all")
            .expect("conflicting user id is not updated");
        let (assistant, user): (String, String) = db
            .with_conn(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT content || '/' || model || '/' || tokens_out FROM chat_messages WHERE id='reserved-assistant'",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT content FROM chat_messages WHERE id='reserved-user'",
                        [],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("read rows");
        assert_eq!(assistant, "final/model/2");
        assert_eq!(user, "u");
        // 確定済み（本文あり、metadata あり）の行は WHERE に外れ、更新も返却もされない。
        let refused = db
            .execute_renderer(
                upsert,
                &params("reserved-assistant", "assistant", "overwrite"),
                "all",
            )
            .expect("a finalized row is left as is");
        assert!(
            !format!("{refused:?}").contains("overwrite"),
            "a finalized row must not be updated: {refused:?}"
        );
        let content: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT content FROM chat_messages WHERE id='reserved-assistant'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("read the finalized row");
        assert_eq!(content, "final");

        // NIR-1 の capture を更新する trigger は「AFTER INSERT かつ role='user'」だけ。
        // assistant の INSERT／UPSERT（UPDATE を含む）はこの trigger の対象外。
        let trigger_sql: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT sql FROM sqlite_master
                      WHERE type='trigger' AND tbl_name='chat_messages'
                        AND name='nir1_chat_input_capture_new_human_invalidate'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("read the NIR-1 new-human trigger");
        let trigger_sql = trigger_sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(trigger_sql.contains("AFTER INSERT ON chat_messages WHEN NEW.role = 'user'"));
    }

    #[test]
    fn renderer_sql_cannot_control_the_runner_transaction_or_leave_one_open() {
        let db = test_db();
        db.execute(
            "CREATE TABLE renderer_transaction_guard (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)",
            &[],
            "run",
        )
        .expect("trusted schema setup");
        db.execute(
            "INSERT INTO renderer_transaction_guard (id, value) VALUES (1, 0)",
            &[],
            "run",
        )
        .expect("trusted seed");

        for sql in [
            "BEGIN",
            "COMMIT",
            "END",
            "ROLLBACK",
            "SAVEPOINT renderer_savepoint",
            "RELEASE renderer_savepoint",
        ] {
            let error = db
                .execute_renderer(sql, &[], "run")
                .expect_err("renderer transaction control must be rejected");
            assert!(
                error.to_string().contains("transaction control"),
                "unexpected {sql} error: {error}"
            );
            db.with_conn(|conn| {
                anyhow::ensure!(
                    conn.is_autocommit(),
                    "renderer control left the shared connection in a transaction: {sql}"
                );
                Ok(())
            })
            .expect("inspect autocommit state");
        }

        db.with_conn(|conn| {
            conn.execute_batch("BEGIN")?;
            Ok(())
        })
        .expect("trusted fixture transaction");
        let error = db
            .execute_renderer("SELECT 1", &[], "get")
            .expect_err("an inherited transaction must not cross the renderer boundary");
        assert!(error.to_string().contains("open transaction"));
        db.with_conn(|conn| {
            anyhow::ensure!(conn.is_autocommit(), "stale transaction was not cleaned up");
            Ok(())
        })
        .expect("stale transaction cleanup");

        let error = db
            .execute_batch_tx_renderer(&[
                BatchStatement {
                    sql: "UPDATE renderer_transaction_guard SET value = 1 WHERE id = 1".into(),
                    params: vec![],
                    method: "run".into(),
                },
                BatchStatement {
                    sql: "COMMIT".into(),
                    params: vec![],
                    method: "run".into(),
                },
            ])
            .expect_err("payload COMMIT must not escape the runner rollback");
        assert!(error.to_string().contains("transaction control"));
        let rows = db
            .execute(
                "SELECT value FROM renderer_transaction_guard WHERE id = 1",
                &[],
                "get",
            )
            .expect("inspect rolled back value");
        assert_eq!(rows[0]["value"], Value::from(0));
        db.with_conn(|conn| {
            anyhow::ensure!(conn.is_autocommit(), "failed batch left a transaction open");
            Ok(())
        })
        .expect("failed batch cleanup");
    }

    #[test]
    fn profile_egress_protects_plaintext_replicas_in_the_idempotency_ledger() {
        let db = current_schema_db();
        let project_id = "idempotency-protected-project";
        let foreshadow_id = "idempotency-protected-foreshadow";
        db.execute(
            "INSERT INTO projects (id, title) VALUES (?, ?)",
            &[
                Value::String(project_id.to_string()),
                Value::String("Protected ledger test".to_string()),
            ],
            "run",
        )
        .expect("seed project");
        db.execute(
            "INSERT INTO foreshadows
                (id, project_id, title, notes, payoff_confirmed, abandoned, secret,
                 created_at, updated_at)
             VALUES (?, ?, ?, ?, 0, 0, 1, ?, ?)",
            &[
                Value::String(foreshadow_id.to_string()),
                Value::String(project_id.to_string()),
                Value::String("SECRET_FORESHADOW_TITLE".to_string()),
                Value::String("SECRET_FORESHADOW_NOTES".to_string()),
                Value::Number(1_i64.into()),
                Value::Number(1_i64.into()),
            ],
            "run",
        )
        .expect("seed foreshadow");

        // The no-op typed update intentionally stores the complete historical
        // row in the non-create idempotency receipt, reproducing the legacy
        // plaintext replica that D2a must cover independently of foreshadows.
        let patch: foreshadow::ForeshadowPatch = serde_json::from_value(serde_json::json!({
            "requestId": "idempotency-protected-request",
            "sessionId": "idempotency-protected-session",
            "eventUid": "idempotency-protected-event",
            "origin": "human",
            "projectId": project_id,
            "baseVersion": 0
        }))
        .expect("typed no-op update payload");
        let response =
            foreshadow::update(&db, foreshadow_id.to_string(), patch).expect("typed update");
        assert_eq!(
            response["notes"],
            Value::String("SECRET_FORESHADOW_NOTES".to_string())
        );

        let ledger = db
            .execute(
                "SELECT tombstone_json FROM idempotency_requests
                  WHERE domain = 'foreshadow_update'
                    AND request_id = 'idempotency-protected-request'",
                &[],
                "get",
            )
            .expect("read ledger through trusted Native path");
        assert!(ledger[0]["tombstone_json"]
            .as_str()
            .expect("ledger response")
            .contains("SECRET_FORESHADOW_NOTES"));

        let error = db
            .execute_renderer_profile_egress(
                "SELECT json_extract(tombstone_json, '$.notes')
                   FROM idempotency_requests
                  WHERE domain = 'foreshadow_update'",
                &[],
                "all",
            )
            .expect_err("D2a must deny the replicated plaintext read");
        assert!(
            error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
            "unexpected ledger read error: {error}"
        );

        for sql in [
            "UPDATE idempotency_requests SET tombstone_json = '{}'",
            "DELETE FROM idempotency_requests",
            "INSERT INTO idempotency_requests
                (domain, request_id, project_id, payload_hash, tombstone_json)
             VALUES ('tamper', 'tamper', 'idempotency-protected-project', 'hash', '{}')",
        ] {
            let error = db
                .execute_renderer(sql, &[], "run")
                .expect_err("renderer must not mutate the Native idempotency ledger");
            assert!(
                error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                "unexpected ledger mutation error for {sql}: {error}"
            );
        }
    }

    #[test]
    fn profile_egress_rejects_restricted_reads_and_dml_result_plaintext() {
        let db = test_db();
        db.execute(
            "CREATE TABLE projects (id INTEGER PRIMARY KEY, value TEXT)",
            &[],
            "run",
        )
        .expect("trusted local schema setup");
        db.execute(
            "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT)",
            &[],
            "run",
        )
        .expect("trusted settings schema setup");
        db.execute("CREATE TABLE messages (content TEXT NOT NULL)", &[], "run")
            .expect("trusted restricted schema setup");
        db.execute(
            "CREATE TABLE chat_summaries (id TEXT PRIMARY KEY, summary TEXT NOT NULL)",
            &[],
            "run",
        )
        .expect("trusted chat summary schema setup");
        db.execute(
            "CREATE TABLE chat_message_chunks (message_id TEXT PRIMARY KEY, text TEXT NOT NULL)",
            &[],
            "run",
        )
        .expect("trusted chat chunk schema setup");
        db.execute(
            "CREATE TABLE generation_logs (id TEXT PRIMARY KEY, prompt_full TEXT)",
            &[],
            "run",
        )
        .expect("trusted generation log schema setup");
        db.execute(
            "CREATE TABLE ab_comparisons (id TEXT PRIMARY KEY, response_a TEXT, response_b TEXT)",
            &[],
            "run",
        )
        .expect("trusted A/B comparison schema setup");
        db.execute(
            "CREATE TABLE ab_comparison_runs (id TEXT PRIMARY KEY, slots TEXT NOT NULL)",
            &[],
            "run",
        )
        .expect("trusted A/B run schema setup");
        db.execute("CREATE TABLE d2a_unknown (value TEXT)", &[], "run")
            .expect("trusted unknown schema setup");
        db.execute(
            "CREATE TABLE change_events (sequence INTEGER, domain TEXT, payload TEXT)",
            &[],
            "run",
        )
        .expect("trusted change event schema setup");
        db.execute(
            "CREATE TEMP TABLE app_settings (key TEXT PRIMARY KEY, value TEXT)",
            &[],
            "run",
        )
        .expect("trusted temporary settings schema setup");
        db.execute(
            "INSERT INTO messages (content) VALUES ('private')",
            &[],
            "run",
        )
        .expect("trusted restricted seed");
        db.execute(
            "INSERT INTO change_events (sequence, domain, payload) VALUES (1, 'editor', '{\"text\":\"private\"}')",
            &[],
            "run",
        )
        .expect("trusted change event seed");

        let rows = db
            .execute_renderer_profile_egress("SELECT id FROM projects", &[], "all")
            .expect("ordinary workspace reads remain available");
        assert!(rows.is_empty());
        let rows = db
            .execute_renderer_profile_egress(
                "SELECT domain, sequence FROM change_events",
                &[],
                "all",
            )
            .expect("change event metadata read remains available");
        assert_eq!(rows.len(), 1);

        let error = db
            .execute_renderer_profile_egress("SELECT content FROM messages", &[], "all")
            .expect_err("D2a must not publish restricted reads");
        assert!(
            error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
            "unexpected error: {error}"
        );

        let error = db
            .execute_renderer_profile_egress("SELECT value FROM temp.app_settings", &[], "all")
            .expect_err("D2a must not publish temporary or attached database reads");
        assert!(
            error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
            "unexpected error: {error}"
        );

        // The read-open class (the author's own chat summaries, chunks,
        // generation logs, A/B records and the change-feed payload) is
        // readable once the opening is on (the shipped default); writes to it
        // stay rejected.
        assert!(crate::profile_egress_policy::read_open_enabled());
        for sql in [
            "SELECT summary FROM chat_summaries",
            "SELECT text FROM chat_message_chunks",
            "SELECT prompt_full FROM generation_logs",
            "SELECT response_a, response_b FROM ab_comparisons",
            "SELECT slots FROM ab_comparison_runs",
            "SELECT payload FROM change_events",
            "SELECT * FROM change_events",
        ] {
            db.execute_renderer_profile_egress(sql, &[], "all")
                .unwrap_or_else(|error| panic!("read-open read must pass: {sql}: {error}"));
        }

        for sql in [
            "SELECT content FROM \"messages\"",
            "WITH source AS (SELECT content FROM messages) SELECT content FROM source",
            "SELECT value FROM (SELECT content AS value FROM messages)",
            "SELECT value FROM app_settings WHERE value IN (SELECT content FROM messages)",
            "UPDATE app_settings SET value = (SELECT content FROM messages)",
            "WITH source AS (SELECT content FROM messages) INSERT INTO app_settings (key, value) SELECT 'leak', value FROM source",
            "INSERT INTO change_events (sequence, domain, payload) VALUES (2, 'editor', 'private')",
            "DELETE FROM chat_summaries",
            "UPDATE ab_comparisons SET response_a = 'x'",
        ] {
            let error = db
                .execute_renderer_profile_egress(sql, &[], "all")
                .expect_err("D2a must reject protected plaintext access");
            assert!(
                error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
                "unexpected error for {sql}: {error}"
            );
        }

        // There is intentionally no workspace-table allowlist here. Main's
        // issued caller binding and route ledger decide whether a generic
        // renderer query is trusted; this layer closes known plaintext
        // surfaces and dangerous SQLite operations.
        db.execute_renderer_profile_egress(
            "INSERT INTO d2a_unknown (value) VALUES ('local')",
            &[],
            "run",
        )
        .expect("ordinary workspace DML remains available");

        let error = db
            .execute_renderer_profile_egress(
                "INSERT INTO d2a_unknown (value) VALUES ('local') RETURNING value",
                &[],
                "all",
            )
            .expect_err("D2a must not publish DML RETURNING rows");
        assert!(
            error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
            "unexpected error: {error}"
        );

        let error = db
            .execute_renderer_profile_egress(
                "INSERT INTO app_settings (key, value) SELECT 'leak', content FROM messages",
                &[],
                "run",
            )
            .expect_err("D2a must not read restricted sources during DML");
        assert!(
            error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn profile_egress_allows_non_plaintext_local_dml() {
        let db = test_db();
        db.execute(
            "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT)",
            &[],
            "run",
        )
        .expect("trusted local schema setup");

        db.execute_renderer_profile_egress(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2)",
            &[Value::from("local"), Value::from("setting")],
            "run",
        )
        .expect("non-model local DML remains available");
    }

    #[test]
    fn sqlite_prepared_statement_classifies_comments_and_ctes() {
        let db = test_db();
        db.execute(
            "CREATE TABLE renderer_statement_kind (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)",
            &[],
            "run",
        )
        .expect("trusted local schema setup");
        db.execute(
            "INSERT INTO renderer_statement_kind (id, value) VALUES (1, 1)",
            &[],
            "run",
        )
        .expect("trusted local seed");

        for sql in [
            "SELECT value FROM renderer_statement_kind WHERE id = 1",
            "/* leading comment */ SELECT value FROM renderer_statement_kind WHERE id = 1",
            "-- leading comment\nSELECT value FROM renderer_statement_kind WHERE id = 1",
            "WITH source AS (SELECT value FROM renderer_statement_kind) SELECT value FROM source",
        ] {
            let result = db
                .execute_renderer_profile_egress_with_result(sql, &[], "all")
                .expect("read-only statement should execute");
            assert!(
                !result.statement_may_mutate,
                "SQLite marked a read-only statement as mutable: {sql}"
            );
            assert_eq!(result.rows.len(), 1, "unexpected rows for {sql}");
        }

        let result = db
            .execute_renderer_profile_egress_with_result(
                "WITH next(value) AS (SELECT 2)
                 UPDATE renderer_statement_kind
                    SET value = (SELECT value FROM next)
                  WHERE id = 1",
                &[],
                "all",
            )
            .expect("CTE update should execute");
        assert!(result.statement_may_mutate);
        assert!(result.rows.is_empty());

        let batch = db
            .execute_batch_tx_renderer_profile_egress_with_result(&[BatchStatement {
                sql: "WITH source AS (SELECT value FROM renderer_statement_kind)
                           SELECT value FROM source"
                    .into(),
                params: vec![],
                method: "all".into(),
            }])
            .expect("read-only CTE batch should execute");
        assert!(!batch.statement_may_mutate);
        assert_eq!(batch.rows.len(), 1);
    }

    #[test]
    fn profile_egress_protects_every_native_inventory_table_in_a_real_database() {
        let db = test_db();
        for entry in crate::profile_egress_policy::PROFILE_EGRESS_TABLES {
            let table = entry.name;
            db.execute(&format!("CREATE TABLE {table} (value TEXT)"), &[], "run")
                .unwrap_or_else(|error| panic!("create protected table {table}: {error}"));
        }

        for entry in crate::profile_egress_policy::PROFILE_EGRESS_TABLES {
            let table = entry.name;
            let read =
                db.execute_renderer_profile_egress(&format!("SELECT * FROM {table}"), &[], "all");
            if crate::profile_egress_policy::is_read_open_table(table) {
                // The shipped default is open: read-open tables are readable.
                read.unwrap_or_else(|error| panic!("read-open table {table}: {error}"));
            } else {
                let error =
                    read.expect_err("every closed table must be denied through generic SQL");
                assert!(
                    error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
                    "unexpected error for protected table {table}: {error}"
                );
            }
            // Writes to either class are denied.
            let error = db
                .execute_renderer_profile_egress(
                    &format!("DELETE FROM {table} WHERE 0"),
                    &[],
                    "run",
                )
                .expect_err("every inventory table write must be denied");
            assert!(
                error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
                "unexpected DML error for protected table {table}: {error}"
            );
        }
    }

    #[test]
    fn profile_egress_protects_denied_route_tables_and_fts_shadow_content_in_migrated_db() {
        let db = current_schema_db();

        let existing_tables = db
            .with_conn(|conn| {
                let mut statement = conn.prepare(
                    "SELECT name FROM sqlite_master
                     WHERE type IN ('table', 'virtual') AND name NOT LIKE 'sqlite_%'",
                )?;
                let names = statement
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<BTreeSet<_>>>()?;
                Ok(names)
            })
            .expect("read migrated schema");

        let protected_tables = [
            "project_snapshot_tree_nodes",
            "project_snapshot_codex_entries",
            "project_snapshot_snippets",
            "project_snapshot_aux",
            "content_versions",
            "trash_items",
            "foreshadows",
            "foreshadow_setups",
            "foreshadow_payoffs",
            "foreshadow_setup_payoff_links",
            "foreshadow_codex_links",
            "plot_threads",
            "plot_thread_scene_links",
            "plot_thread_branches",
            "plot_thread_plans",
            "lint_ignored_diagnostics",
            "lint_term_dictionary",
            "narrative_consumer_freshness",
            "narrative_maintenance_finding_observations",
            "narrative_maintenance_finding_lifecycle",
            "narrative_maintenance_attention",
            "narrative_proposal_applications",
            "narrative_extraction_stage_model_bindings",
            "narrative_extraction_stage_receipts",
        ];
        for table in protected_tables {
            assert!(
                existing_tables.contains(table),
                "migrated schema is missing sentinel table {table}"
            );
            let read = db.execute_renderer_profile_egress(
                &format!("SELECT * FROM \"{table}\" LIMIT 0"),
                &[],
                "all",
            );
            if crate::profile_egress_policy::is_read_open_table(table) {
                read.unwrap_or_else(|error| panic!("read-open route table {table}: {error}"));
            } else {
                let error = read.expect_err("closed route table read must be denied");
                assert!(
                    error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
                    "unexpected read error for {table}: {error}"
                );
            }

            let error = db
                .execute_renderer_profile_egress(
                    &format!("DELETE FROM \"{table}\" WHERE 0"),
                    &[],
                    "run",
                )
                .expect_err("protected route table DML must be denied");
            assert!(
                error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
                "unexpected DML error for {table}: {error}"
            );
        }

        let fts_shadow_tables = [
            "chat_messages_fts_config",
            "chat_messages_fts_data",
            "chat_messages_fts_docsize",
            "chat_messages_fts_idx",
            "chat_messages_fts_en_config",
            "chat_messages_fts_en_content",
            "chat_messages_fts_en_data",
            "chat_messages_fts_en_docsize",
            "chat_messages_fts_en_idx",
            "post_effect_annotations_fts_config",
            "post_effect_annotations_fts_data",
            "post_effect_annotations_fts_docsize",
            "post_effect_annotations_fts_idx",
            "post_effect_annotations_fts_en_config",
            "post_effect_annotations_fts_en_content",
            "post_effect_annotations_fts_en_data",
            "post_effect_annotations_fts_en_docsize",
            "post_effect_annotations_fts_en_idx",
        ];
        for table in fts_shadow_tables {
            assert!(
                existing_tables.contains(table),
                "migrated schema is missing sentinel table {table}"
            );
            let read = db.execute_renderer_profile_egress(
                &format!("SELECT * FROM \"{table}\""),
                &[],
                "all",
            );
            if crate::profile_egress_policy::is_read_open_table(table) {
                read.unwrap_or_else(|error| panic!("read-open shadow table {table}: {error}"));
            } else {
                let error = read.expect_err("closed shadow table read must be denied");
                assert!(
                    error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR),
                    "unexpected read error for {table}: {error}"
                );
            }
        }

        db.execute_renderer_profile_egress(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2)",
            &[Value::from("d2a-test"), Value::from("local")],
            "run",
        )
        .expect("ordinary app settings insert remains available");
        let settings = db
            .execute_renderer_profile_egress(
                "SELECT value FROM app_settings WHERE key = ?1",
                &[Value::from("d2a-test")],
                "all",
            )
            .expect("ordinary app settings read remains available");
        assert_eq!(settings[0]["value"], Value::from("local"));
        db.execute_renderer_profile_egress(
            "UPDATE app_settings SET value = ?1 WHERE key = ?2",
            &[Value::from("updated"), Value::from("d2a-test")],
            "run",
        )
        .expect("ordinary app settings update remains available");
        db.execute_renderer_profile_egress(
            "DELETE FROM app_settings WHERE key = ?1",
            &[Value::from("d2a-test")],
            "run",
        )
        .expect("ordinary app settings delete remains available");
        db.execute_renderer_profile_egress(
            "SELECT id, title FROM projects ORDER BY id",
            &[],
            "all",
        )
        .expect("ordinary project read remains available");
    }

    #[test]
    fn profile_egress_snapshot_payload_is_read_open_and_metadata_stays_readable() {
        let db = test_db();
        db.execute(
            "CREATE TABLE state_snapshots (
                id INTEGER PRIMARY KEY,
                domain TEXT NOT NULL,
                anchor_sequence INTEGER NOT NULL,
                payload TEXT NOT NULL
            )",
            &[],
            "run",
        )
        .expect("trusted snapshot schema setup");
        db.execute(
            "INSERT INTO state_snapshots (id, domain, anchor_sequence, payload)
             VALUES (1, 'editor', 1, '{\"text\":\"private\"}')",
            &[],
            "run",
        )
        .expect("trusted snapshot seed");
        let rows = db
            .execute_renderer_profile_egress(
                "SELECT domain, anchor_sequence FROM state_snapshots",
                &[],
                "all",
            )
            .expect("snapshot metadata remains readable");
        assert_eq!(rows.len(), 1);
        // The snapshot payload is a read-open column once the opening is on.
        let rows = db
            .execute_renderer_profile_egress("SELECT payload FROM state_snapshots", &[], "all")
            .expect("snapshot payload is read-open");
        assert_eq!(rows.len(), 1);
        let error = db
            .execute_renderer_profile_egress(
                "INSERT INTO state_snapshots (id, domain, anchor_sequence, payload)
                 VALUES (2, 'editor', 2, 'private')",
                &[],
                "run",
            )
            .expect_err("snapshot payload writes stay Native-owned");
        assert!(error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR));
    }

    #[test]
    fn renderer_sql_rejects_attach_vacuum_into_and_file_functions() {
        let db = test_db();
        let attach_path = temp_sqlite_path("attach");
        let vacuum_path = temp_sqlite_path("vacuum");

        let attach_error = db
            .execute_renderer(
                "ATTACH DATABASE ?1 AS audit",
                &[Value::String(attach_path.to_string_lossy().into_owned())],
                "run",
            )
            .expect_err("renderer ATTACH must be rejected");
        assert!(
            attach_error
                .to_string()
                .contains("RENDERER_SQL_SECURITY: denied ATTACH or VACUUM"),
            "unexpected error: {attach_error}"
        );
        assert!(!attach_path.exists(), "ATTACH must not create a file");

        let vacuum_error = db
            .execute_renderer(
                "VACUUM INTO ?1",
                &[Value::String(vacuum_path.to_string_lossy().into_owned())],
                "run",
            )
            .expect_err("renderer VACUUM INTO must be rejected");
        assert!(
            vacuum_error
                .to_string()
                .contains("RENDERER_SQL_SECURITY: denied ATTACH or VACUUM"),
            "unexpected error: {vacuum_error}"
        );
        assert!(!vacuum_path.exists(), "VACUUM INTO must not create a file");

        let function_error = db
            .execute_renderer(
                "SELECT load_extension(?1)",
                &[Value::from("not-a-real-extension")],
                "get",
            )
            .expect_err("extension loading must be rejected by policy");
        assert!(
            function_error
                .to_string()
                .contains("RENDERER_SQL_SECURITY: denied function load_extension"),
            "unexpected error: {function_error}"
        );

        let _ = std::fs::remove_file(attach_path);
        let _ = std::fs::remove_file(vacuum_path);
    }

    #[test]
    fn renderer_sql_can_read_but_cannot_mutate_ai_audit_events() {
        let db = test_db();
        db.execute(
            "CREATE TABLE ai_audit_events (
                id INTEGER PRIMARY KEY,
                project_id TEXT NOT NULL,
                payload TEXT NOT NULL
             )",
            &[],
            "run",
        )
        .expect("trusted audit schema setup");
        db.execute(
            "INSERT INTO ai_audit_events (id, project_id, payload)
             VALUES (1, 'project-1', '{}')",
            &[],
            "run",
        )
        .expect("trusted audit append");

        let rows = db
            .execute_renderer(
                "SELECT payload FROM ai_audit_events WHERE project_id = ?1",
                &[Value::from("project-1")],
                "all",
            )
            .expect("renderer audit read remains available");
        assert_eq!(rows.len(), 1);

        for sql in [
            "INSERT INTO ai_audit_events (id, project_id, payload) VALUES (2, 'project-1', '{}')",
            "UPDATE ai_audit_events SET payload = '{\"tampered\":true}' WHERE id = 1",
            "DELETE FROM ai_audit_events WHERE id = 1",
        ] {
            let error = db
                .execute_renderer(sql, &[], "run")
                .expect_err("renderer audit mutation must be rejected");
            assert!(
                error
                    .to_string()
                    .contains("RENDERER_SQL_SECURITY: denied mutation of ai_audit_events"),
                "unexpected error: {error}"
            );
        }
    }

    #[test]
    fn renderer_rejects_indirect_legacy_ai_audit_cascade() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.pragma_update(None, "foreign_keys", true)?;
            conn.execute_batch(
                "CREATE TABLE projects (id TEXT PRIMARY KEY);
                 CREATE TABLE ai_audit_events (
                    id INTEGER PRIMARY KEY,
                    project_id TEXT NOT NULL
                      REFERENCES projects(id) ON DELETE CASCADE,
                    payload TEXT NOT NULL
                 );
                 INSERT INTO projects (id) VALUES ('project-1');
                 INSERT INTO ai_audit_events (id, project_id, payload)
                 VALUES (1, 'project-1', '{}');",
            )?;
            Ok(())
        })
        .expect("create legacy audit cascade fixture");

        let error = db
            .execute_renderer(
                "DELETE FROM projects WHERE id = ?1",
                &[Value::from("project-1")],
                "run",
            )
            .expect_err("renderer must reject an indirect audit cascade");
        assert!(
            error
                .to_string()
                .contains("RENDERER_SQL_SECURITY: denied mutation of ai_audit_events"),
            "unexpected error: {error}"
        );

        for table in ["projects", "ai_audit_events"] {
            let rows = db
                .execute(&format!("SELECT count(*) AS n FROM {table}"), &[], "get")
                .expect("read fixture after rejected cascade");
            assert_eq!(rows[0]["n"], Value::from(1));
        }
    }

    #[test]
    fn renderer_batch_audit_mutation_is_rejected_and_rolls_back_prior_writes() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TABLE renderer_batch_guard (id INTEGER PRIMARY KEY);
                 CREATE TABLE ai_audit_events (
                id INTEGER PRIMARY KEY,
                project_id TEXT NOT NULL,
                payload TEXT NOT NULL
             );
             INSERT INTO ai_audit_events (id, project_id, payload)
             VALUES (1, 'project-1', '{}');",
            )?;
            Ok(())
        })
        .expect("trusted schema setup");

        let error = db
            .execute_batch_tx_renderer(&[
                BatchStatement {
                    sql: "INSERT INTO renderer_batch_guard (id) VALUES (1)".into(),
                    params: vec![],
                    method: "run".into(),
                },
                BatchStatement {
                    sql: "UPDATE ai_audit_events SET payload = '{}' WHERE id = 1".into(),
                    params: vec![],
                    method: "run".into(),
                },
            ])
            .expect_err("audit mutation must reject the full renderer batch");
        assert!(error
            .to_string()
            .contains("RENDERER_SQL_SECURITY: denied mutation of ai_audit_events"));
        let rows = db
            .execute("SELECT count(*) AS n FROM renderer_batch_guard", &[], "get")
            .expect("query rollback result");
        assert_eq!(rows[0]["n"], Value::from(0));
    }

    #[test]
    fn typed_project_delete_cascades_protected_rows_and_retains_ai_audit_events() {
        let db = current_schema_db();
        db.execute(
            "INSERT INTO projects (id, title, created_at, updated_at)
             VALUES ('project-1', 'Project', datetime('now'), datetime('now'))",
            &[],
            "run",
        )
        .expect("seed project");
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO narrative_extraction_runs
                    (id, project_id, surface_path_id, scope_json, spec_json,
                     spec_digest, status, created_at)
                 VALUES ('run-delete', 'project-1', 'surface', '{}', '{}',
                         'digest', 'completed', datetime('now'));
                 INSERT INTO narrative_extraction_tasks
                    (id, run_id, task_kind, status, input_json, created_at)
                 VALUES ('task-delete', 'run-delete', 'task', 'completed', '{}', datetime('now'));
                 INSERT INTO narrative_extraction_attempts
                    (id, task_id, attempt_number, status, started_at)
                 VALUES ('attempt-delete', 'task-delete', 1, 'completed', datetime('now'));
                 INSERT INTO narrative_extraction_task_edges
                    (id, run_id, from_task_id, to_task_id, edge_kind, created_at)
                 VALUES ('edge-delete', 'run-delete', 'task-delete', 'task-delete', 'depends_on', datetime('now'));
                 INSERT INTO narrative_extraction_artifacts
                    (id, run_id, task_id, attempt_id, artifact_kind, payload_json, created_at)
                 VALUES ('artifact-delete', 'run-delete', 'task-delete', 'attempt-delete', 'test', '{}', datetime('now'));
                 INSERT INTO narrative_proposal_sets
                    (id, run_id, project_id, set_kind, status, summary_json, created_at, updated_at)
                 VALUES ('set-delete', 'run-delete', 'project-1', 'test', 'draft', '{}', datetime('now'), datetime('now'));
                 INSERT INTO narrative_proposals
                    (id, proposal_set_id, proposal_key, kind, payload_json, created_at, updated_at)
                 VALUES ('proposal-delete', 'set-delete', 'key-delete', 'test', '{}', datetime('now'), datetime('now'));
                 INSERT INTO narrative_proposal_revisions
                    (id, proposal_id, revision_number, payload_json, origin_kind, created_at, created_by)
                 VALUES ('revision-delete', 'proposal-delete', 1, '{}', 'legacy-unbound', datetime('now'), 'test');
                 UPDATE narrative_proposals
                    SET current_revision_id = 'revision-delete'
                  WHERE id = 'proposal-delete';
                 INSERT INTO narrative_revision_source_basis
                    (revision_id, ordinal, source_kind, source_key, revision_token)
                 VALUES ('revision-delete', 0, 'snapshot-document', 'source-delete', 'revision-1');
                 INSERT INTO narrative_proposal_decisions
                    (id, proposal_id, revision_id, decision, decision_json, created_at, created_by)
                 VALUES ('decision-delete', 'proposal-delete', 'revision-delete', 'deferred', '{}', datetime('now'), 'test');
                 INSERT INTO narrative_apply_commits
                    (id, project_id, run_id, proposal_set_id, request_id, plan_digest, status, created_at)
                 VALUES ('commit-delete', 'project-1', 'run-delete', 'set-delete', 'request-delete', 'plan-delete', 'prepared', datetime('now'));
                 INSERT INTO narrative_apply_operations
                    (id, commit_id, operation_index, operation_kind, payload_json, status, created_at)
                 VALUES ('operation-delete', 'commit-delete', 0, 'test', '{}', 'prepared', datetime('now'));
                 INSERT INTO narrative_commit_journals
                    (id, commit_id, project_id, after_json, created_at)
                 VALUES ('journal-delete', 'commit-delete', 'project-1', '{}', datetime('now'));
                 INSERT INTO narrative_field_authority
                    (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
                 VALUES ('project-1', 'codex-entry', 'entry-delete', '/summary', 'ai', datetime('now'));",
            )?;
            Ok(())
        })
        .expect("seed un-applied narrative graph");
        db.execute(
            "INSERT INTO lint_term_dictionary
             (id, project_id, preferred, variants, created_at, updated_at)
             VALUES ('term-1', 'project-1', 'preferred', '[]', 1, 1)",
            &[],
            "run",
        )
        .expect("seed project-scoped legacy cleanup row");
        db.execute(
            "INSERT INTO ai_audit_events
             (scope_id, project_id, sequence, event_id, execution_id, operation_id,
              path_id, event_type, timestamp, recorded_at, payload, payload_sha256,
              prev_hash, hash)
             VALUES ('project:project-1', 'project-1', 1, 'event-1', 'execution-1', 'operation-1',
                     'chat.direct', 'execution.started', 1, 1, '{}', 'payload-hash',
                     'prev-hash', 'hash')",
            &[],
            "run",
        )
        .expect("trusted audit append fixture");

        let renderer_error = db
            .execute_renderer(
                "DELETE FROM projects WHERE id = ?1",
                &[Value::from("project-1")],
                "run",
            )
            .expect_err("renderer project delete must not bypass protected cascades");
        assert!(renderer_error
            .to_string()
            .contains(PROTECTED_WRITER_SQL_ERROR));

        crate::domain_writes::project_delete(
            &db,
            crate::domain_writes::ProjectDeletePayload {
                project_id: "project-1".to_string(),
            },
        )
        .expect("trusted project delete without erasing audit ledger");

        let projects = db
            .execute(
                "SELECT count(*) AS n FROM projects WHERE id = 'project-1'",
                &[],
                "get",
            )
            .expect("query deleted project");
        assert_eq!(projects[0]["n"], Value::from(0));

        let lint_rows = db
            .execute(
                "SELECT count(*) AS n FROM lint_term_dictionary WHERE project_id = 'project-1'",
                &[],
                "get",
            )
            .expect("query deleted project dictionary rows");
        assert_eq!(lint_rows[0]["n"], Value::from(0));

        let rows = db
            .execute(
                "SELECT count(*) AS n FROM ai_audit_events WHERE project_id = 'project-1'",
                &[],
                "get",
            )
            .expect("query retained ledger");
        assert_eq!(rows[0]["n"], Value::from(1));

        for (table, predicate) in [
            ("narrative_extraction_runs", "id = 'run-delete'"),
            ("narrative_extraction_tasks", "id = 'task-delete'"),
            ("narrative_extraction_attempts", "id = 'attempt-delete'"),
            ("narrative_extraction_task_edges", "id = 'edge-delete'"),
            ("narrative_extraction_artifacts", "id = 'artifact-delete'"),
            ("narrative_proposal_sets", "id = 'set-delete'"),
            ("narrative_proposals", "id = 'proposal-delete'"),
            ("narrative_proposal_revisions", "id = 'revision-delete'"),
            (
                "narrative_revision_source_basis",
                "revision_id = 'revision-delete'",
            ),
            ("narrative_proposal_decisions", "id = 'decision-delete'"),
            ("narrative_apply_commits", "id = 'commit-delete'"),
            ("narrative_apply_operations", "id = 'operation-delete'"),
            ("narrative_commit_journals", "id = 'journal-delete'"),
            ("narrative_field_authority", "project_id = 'project-1'"),
        ] {
            let remaining = db
                .execute(
                    &format!("SELECT count(*) AS n FROM {table} WHERE {predicate}"),
                    &[],
                    "get",
                )
                .expect("query deleted narrative graph row");
            assert_eq!(
                remaining[0]["n"],
                Value::from(0),
                "project delete left rows in {table}"
            );
        }

        let missing = crate::domain_writes::project_delete(
            &db,
            crate::domain_writes::ProjectDeletePayload {
                project_id: "project-1".to_string(),
            },
        )
        .expect_err("repeated project delete must report not found");
        assert!(missing
            .to_string()
            .contains("project 'project-1' not found"));
    }

    #[test]
    fn renderer_batch_rejection_rolls_back_and_restores_trusted_connection_state() {
        let db = test_db();
        db.execute(
            "CREATE TABLE renderer_batch (id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
            &[],
            "run",
        )
        .expect("trusted schema setup");
        let attach_path = temp_sqlite_path("batch");
        let statements = vec![
            BatchStatement {
                sql: "INSERT INTO renderer_batch (id, value) VALUES (1, 'rolled back')".into(),
                params: vec![],
                method: "run".into(),
            },
            BatchStatement {
                sql: "ATTACH DATABASE ?1 AS audit".into(),
                params: vec![Value::String(attach_path.to_string_lossy().into_owned())],
                method: "run".into(),
            },
        ];

        let error = db
            .execute_batch_tx_renderer(&statements)
            .expect_err("renderer batch ATTACH must be rejected");
        assert!(
            error
                .to_string()
                .contains("RENDERER_SQL_SECURITY: denied ATTACH or VACUUM"),
            "unexpected error: {error}"
        );
        let rows = db
            .execute("SELECT count(*) AS n FROM renderer_batch", &[], "get")
            .expect("query rollback result");
        assert_eq!(rows[0]["n"], Value::from(0));
        assert!(!attach_path.exists(), "batch ATTACH must not create a file");

        // The renderer policy is temporary. Trusted maintenance still needs
        // SQLite's internal VACUUM attachment after every success/failure.
        db.vacuum()
            .expect("trusted VACUUM works after renderer policy cleanup");
        let _ = std::fs::remove_file(attach_path);
    }

    #[test]
    fn renderer_sql_only_allows_narrow_read_only_pragmas_and_deferred_fk_batch() {
        let db = test_db();
        db.with_conn(|conn| {
            conn.pragma_update(None, "foreign_keys", true)?;
            Ok(())
        })
        .expect("enable foreign key enforcement for pragma guard regression");
        let rows = db
            .execute_renderer("PRAGMA user_version", &[], "get")
            .expect("read-only pragma");
        assert!(rows[0].contains_key("user_version"));

        let error = db
            .execute_renderer("PRAGMA foreign_keys = OFF", &[], "run")
            .expect_err("connection-mutating pragma must be rejected");
        assert!(
            error
                .to_string()
                .contains("RENDERER_SQL_SECURITY: denied PRAGMA foreign_keys"),
            "unexpected error: {error}"
        );

        let foreign_keys: i64 = db
            .with_conn(|conn| Ok(conn.pragma_query_value(None, "foreign_keys", |row| row.get(0))?))
            .expect("read foreign key setting after rejected pragma");
        assert_eq!(
            foreign_keys, 1,
            "rejected PRAGMA must not change the connection"
        );

        db.execute(
            "CREATE TABLE pragma_batch (id INTEGER PRIMARY KEY)",
            &[],
            "run",
        )
        .expect("trusted schema setup");
        db.execute_batch_tx_renderer(&[
            BatchStatement {
                sql: "PRAGMA defer_foreign_keys = ON".into(),
                params: vec![],
                method: "run".into(),
            },
            BatchStatement {
                sql: "INSERT INTO pragma_batch (id) VALUES (1)".into(),
                params: vec![],
                method: "run".into(),
            },
        ])
        .expect("structural restore pragma remains available");
    }

    #[test]
    fn untrusted_defer_foreign_keys_rejects_padded_values() {
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            let db = test_db();
            for sql in [
                "CREATE TABLE pad_parent (id TEXT PRIMARY KEY)",
                "CREATE TABLE pad_child (parent_id TEXT NOT NULL REFERENCES pad_parent(id))",
                "INSERT INTO pad_parent VALUES ('a')",
                "INSERT INTO pad_child VALUES ('a')",
            ] {
                db.execute(sql, &[], "run").expect("trusted schema setup");
            }
            let batch = |statements: [&str; 3]| {
                db.execute_batch_tx_untrusted(
                    origin,
                    &statements.map(|sql| BatchStatement {
                        sql: sql.into(),
                        params: vec![],
                        method: "run".into(),
                    }),
                )
            };

            for value in ["' 1'", "'on '", "' true'", "'\ton'", "'1\n'"] {
                let padded = format!("PRAGMA defer_foreign_keys = {value}");
                let error = batch([
                    "PRAGMA defer_foreign_keys = ON",
                    "UPDATE pad_parent SET id = 'b'",
                    &padded,
                ])
                .expect_err("a padded value must not reach SQLite");
                assert!(
                    error
                        .to_string()
                        .contains("denied PRAGMA defer_foreign_keys"),
                    "{origin:?} {value:?}: {error}"
                );
                let rows = db
                    .execute("SELECT id FROM pad_parent", &[], "all")
                    .expect("inspect rolled-back parent");
                assert_eq!(rows[0]["id"], Value::from("a"), "{origin:?} {value:?}");
            }

            for value in ["1", "ON", "True", "'on'"] {
                let exact = format!("PRAGMA defer_foreign_keys = {value}");
                batch([
                    &exact,
                    "UPDATE pad_parent SET id = 'b'",
                    "UPDATE pad_parent SET id = 'a'",
                ])
                .unwrap_or_else(|error| panic!("{origin:?} {value:?}: {error}"));
            }
        }
    }

    #[test]
    fn renderer_can_read_but_cannot_write_change_event_scene_ref() {
        let db = current_schema_db();
        db.execute_renderer("SELECT scene_ref FROM change_events", &[], "all")
            .expect("renderer can read scene_ref");
        let error = db
            .execute_renderer("UPDATE change_events SET scene_ref = 'forged'", &[], "run")
            .expect_err("renderer cannot assign scene_ref");
        assert!(
            error.to_string().contains("PROTECTED_WRITER_SQL"),
            "{error}"
        );
    }

    #[test]
    fn renderer_rejects_active_protected_table_mutations_but_trusted_writer_passes() {
        let db = test_db();
        db.execute(
            "CREATE TABLE narrative_protected_fixture (
                id TEXT PRIMARY KEY,
                version INTEGER NOT NULL DEFAULT 1
             )",
            &[],
            "run",
        )
        .expect("trusted fixture schema");

        let insert_error = db
            .execute_renderer(
                "INSERT INTO narrative_protected_fixture (id, version) VALUES ('a', 1)",
                &[],
                "run",
            )
            .expect_err("renderer insert into protected fixture");
        assert!(
            insert_error
                .to_string()
                .contains("PROTECTED_WRITER_SQL: denied mutation of protected narrative table"),
            "unexpected error: {insert_error}"
        );

        db.execute(
            "INSERT INTO narrative_protected_fixture (id, version) VALUES ('a', 1)",
            &[],
            "run",
        )
        .expect("trusted domain writer may mutate protected tables");

        let update_error = db
            .execute_untrusted(
                SqlOrigin::McpGeneric,
                "UPDATE narrative_protected_fixture SET version = 2 WHERE id = 'a'",
                &[],
                "run",
            )
            .expect_err("mcp generic update denied");
        assert!(update_error.to_string().contains("PROTECTED_WRITER_SQL"));
    }

    /// The declaration columns of a Scene's scope binding are written only by
    /// the declaration writer (CB-2) and the clears. Generic SQL, the renderer
    /// and MCP can neither set nor change them, whatever the statement shape.
    #[test]
    fn generic_sql_and_renderer_cannot_write_declaration_columns() {
        let db = current_schema_db();
        db.execute(
            "INSERT INTO projects (id, title) VALUES ('p1', 'P')",
            &[],
            "run",
        )
        .expect("project");
        db.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
             VALUES ('s1', 'p1', 'scene', 'One', 'a0')",
            &[],
            "run",
        )
        .expect("scene");
        db.with_conn(|conn| {
            crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                conn,
                "p1",
                "s1",
                "2026-10-17T00:00:00.000Z",
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )
        })
        .expect("binding");
        for (label, sql) in [
            (
                "update both columns",
                "UPDATE narrative_scene_scope_bindings
                    SET body_declaration_json = '{}', body_declaration_token = 'sha256:x'
                  WHERE scene_id = 's1'",
            ),
            (
                "update one column",
                "UPDATE narrative_scene_scope_bindings
                    SET body_declaration_token = 'sha256:x' WHERE scene_id = 's1'",
            ),
            (
                "clear",
                "UPDATE narrative_scene_scope_bindings
                    SET body_declaration_json = NULL, body_declaration_token = NULL",
            ),
            (
                "upsert",
                "INSERT INTO narrative_scene_scope_bindings
                    (project_id, scene_id, scene_incarnation_id, compatibility_marker,
                     query_identity_json, material_constraint_json, knowledge_holder_json,
                     audience_json, version, source_token, updated_at, body_declaration_json,
                     body_declaration_token)
                 SELECT project_id, scene_id, scene_incarnation_id, compatibility_marker,
                        query_identity_json, material_constraint_json, knowledge_holder_json,
                        audience_json, version, source_token, updated_at, '{}', 'sha256:x'
                   FROM narrative_scene_scope_bindings WHERE 1
                 ON CONFLICT(project_id, scene_id) DO UPDATE SET body_declaration_json = '{}'",
            ),
            (
                "replace",
                "INSERT OR REPLACE INTO narrative_scene_scope_bindings
                    (project_id, scene_id, scene_incarnation_id, compatibility_marker,
                     query_identity_json, material_constraint_json, knowledge_holder_json,
                     audience_json, version, source_token, updated_at, body_declaration_json)
                 SELECT project_id, scene_id, scene_incarnation_id, compatibility_marker,
                        query_identity_json, material_constraint_json, knowledge_holder_json,
                        audience_json, version, source_token, updated_at, '{}'
                   FROM narrative_scene_scope_bindings",
            ),
        ] {
            let renderer = db
                .execute_renderer(sql, &[], "run")
                .expect_err("renderer must not reach the declaration columns");
            assert!(
                renderer.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                "renderer {label} was not denied: {renderer}"
            );
            let mcp = db
                .execute_untrusted(SqlOrigin::McpGeneric, sql, &[], "run")
                .expect_err("MCP generic must not reach the declaration columns");
            assert!(
                mcp.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                "MCP generic {label} was not denied: {mcp}"
            );
        }
        let stored: (Option<String>, Option<String>) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT body_declaration_json, body_declaration_token
                       FROM narrative_scene_scope_bindings WHERE scene_id = 's1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .expect("read back");
        assert_eq!(stored, (None, None), "no denied write may leave a value");
    }

    /// `schema_data_migrations` decides whether a data migration re-runs, so
    /// it is migration authority, not diagnostics. Left unprotected, generic
    /// SQL could raise `contract_version` to fake a migration that never ran,
    /// or delete the row to force every open to discard C2 derived state.
    /// Only a trusted migration may write it.
    #[test]
    fn generic_sql_cannot_forge_the_data_migration_marker() {
        let db = test_db();
        db.execute(
            "CREATE TABLE schema_data_migrations (
                migration_id     TEXT PRIMARY KEY,
                contract_version INTEGER NOT NULL,
                applied_at       TEXT NOT NULL
             )",
            &[],
            "run",
        )
        .expect("trusted migration may create the marker table");
        db.execute(
            "INSERT INTO schema_data_migrations
                (migration_id, contract_version, applied_at)
             VALUES ('narrative-c2-identity-v28', 2, '2026-08-17T00:00:00.000Z')",
            &[],
            "run",
        )
        .expect("trusted migration may record its own completion");

        for (label, sql) in [
            (
                "insert",
                "INSERT INTO schema_data_migrations (migration_id, contract_version, applied_at)
                 VALUES ('forged', 999, '2026-08-17T00:00:00.000Z')",
            ),
            (
                "update",
                "UPDATE schema_data_migrations SET contract_version = 999
                  WHERE migration_id = 'narrative-c2-identity-v28'",
            ),
            (
                "delete",
                "DELETE FROM schema_data_migrations
                  WHERE migration_id = 'narrative-c2-identity-v28'",
            ),
        ] {
            let renderer = db
                .execute_renderer(sql, &[], "run")
                .expect_err("renderer must not reach migration authority");
            assert!(
                renderer.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                "renderer {label} was not denied: {renderer}"
            );

            let mcp = db
                .execute_untrusted(SqlOrigin::McpGeneric, sql, &[], "run")
                .expect_err("MCP generic must not reach migration authority");
            assert!(
                mcp.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                "MCP generic {label} was not denied: {mcp}"
            );
        }

        let (version, count) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT
                        (SELECT contract_version FROM schema_data_migrations
                          WHERE migration_id = 'narrative-c2-identity-v28'),
                        (SELECT COUNT(*) FROM schema_data_migrations)",
                    [],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
                )?)
            })
            .expect("read the marker back");
        assert_eq!(version, 2, "the marker must survive every denied write");
        assert_eq!(count, 1, "no forged marker row may exist");
    }

    #[test]
    fn renderer_rejects_protected_shared_columns_and_structural_writes() {
        let db = test_db();
        db.execute(
            "CREATE TABLE narrative_protected_shared_fixture (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                protected_col TEXT DEFAULT 'from-default',
                version INTEGER NOT NULL DEFAULT 1
             )",
            &[],
            "run",
        )
        .expect("trusted shared fixture");
        db.execute(
            "INSERT INTO narrative_protected_shared_fixture (id, title, protected_col, version)
             VALUES ('a', 'old', 'secret', 9)",
            &[],
            "run",
        )
        .expect("trusted seed");

        let insert_error = db
            .execute_renderer(
                "INSERT INTO narrative_protected_shared_fixture (id, title) VALUES ('b', 'ok')",
                &[],
                "run",
            )
            .expect_err("shared-table insert must fail closed");
        assert!(
            insert_error
                .to_string()
                .contains("PROTECTED_WRITER_SQL: denied insert into protected shared table"),
            "unexpected error: {insert_error}"
        );

        let replace_error = db
            .execute_renderer(
                "INSERT OR REPLACE INTO narrative_protected_shared_fixture (id, title)
                 VALUES ('a', 'new')",
                &[],
                "run",
            )
            .expect_err("INSERT OR REPLACE must fail closed");
        assert!(
            replace_error.to_string().contains("PROTECTED_WRITER_SQL"),
            "unexpected error: {replace_error}"
        );

        let delete_error = db
            .execute_renderer(
                "DELETE FROM narrative_protected_shared_fixture WHERE id = 'a'",
                &[],
                "run",
            )
            .expect_err("shared-table delete must fail closed");
        assert!(
            delete_error
                .to_string()
                .contains("PROTECTED_WRITER_SQL: denied delete from protected shared table"),
            "unexpected error: {delete_error}"
        );

        let protected_update = db
            .execute_renderer(
                "UPDATE narrative_protected_shared_fixture SET protected_col = 'no' WHERE id = 'a'",
                &[],
                "run",
            )
            .expect_err("protected column update denied");
        assert!(
            protected_update
                .to_string()
                .contains("PROTECTED_WRITER_SQL: denied update of protected column"),
            "unexpected error: {protected_update}"
        );

        let version_update = db
            .execute_renderer(
                "UPDATE narrative_protected_shared_fixture SET version = 99 WHERE id = 'a'",
                &[],
                "run",
            )
            .expect_err("version column update denied");
        assert!(
            version_update.to_string().contains("PROTECTED_WRITER_SQL"),
            "unexpected error: {version_update}"
        );

        db.execute_renderer(
            "UPDATE narrative_protected_shared_fixture SET title = 'later' WHERE id = 'a'",
            &[],
            "run",
        )
        .expect("unprotected column update remains available");

        let rows = db
            .execute(
                "SELECT title, protected_col, version FROM narrative_protected_shared_fixture WHERE id = 'a'",
                &[],
                "get",
            )
            .expect("read preserved protected values");
        assert_eq!(rows[0]["title"], Value::from("later"));
        assert_eq!(rows[0]["protected_col"], Value::from("secret"));
        assert_eq!(rows[0]["version"], Value::from(9));
    }

    #[test]
    fn renderer_rejects_project_insert_delete_and_metadata_update() {
        let db = current_schema_db();

        for sql in [
            "INSERT INTO projects (id, title) VALUES ('forged-project', 'Forged')",
            "DELETE FROM projects WHERE id = 'default-project'",
        ] {
            let error = db
                .execute_renderer(sql, &[], "run")
                .expect_err("renderer project lifecycle mutation must be denied");
            assert!(
                error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                "unexpected project lifecycle error: {error}"
            );
        }

        let error = db
            .execute_renderer(
                "UPDATE projects SET title = 'Renamed' WHERE id = 'default-project'",
                &[],
                "run",
            )
            .expect_err("project metadata must use the typed Native writer");
        assert!(error.to_string().contains(PROTECTED_WRITER_SQL_ERROR));
        let rows = db
            .execute(
                "SELECT title FROM projects WHERE id = 'default-project'",
                &[],
                "get",
            )
            .expect("read updated project");
        assert_eq!(rows[0]["title"], Value::from("Untitled Project"));
    }

    #[test]
    fn renderer_and_mcp_generic_sql_cannot_mutate_maintenance_feed_tables() {
        let db = current_schema_db();
        db.execute(
            "INSERT INTO projects (id, title) VALUES ('feed-project', 'Feed')",
            &[],
            "run",
        )
        .expect("seed project");
        db.execute(
            "INSERT INTO narrative_change_cursors
             (project_id, consumer_id, acknowledged_through_sequence, updated_at)
             VALUES ('feed-project', 'native-consumer', 0, datetime('now'))",
            &[],
            "run",
        )
        .expect("trusted Native setup remains available");

        let feed_tables = [
            "narrative_change_transactions",
            "narrative_change_events",
            "narrative_change_cursors",
            "narrative_change_sets",
        ];
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            for table in feed_tables {
                let error = db
                    .execute_untrusted(
                        origin,
                        &format!("DELETE FROM \"{table}\" WHERE 0"),
                        &[],
                        "run",
                    )
                    .expect_err("generic SQL must not delete from a feed table");
                assert!(
                    error.to_string().contains("PROTECTED_WRITER_SQL"),
                    "unexpected {origin:?} error for {table}: {error}"
                );
            }
        }

        let insert_error = db
            .execute_renderer(
                "INSERT INTO narrative_change_cursors
                 (project_id, consumer_id, acknowledged_through_sequence, updated_at)
                 VALUES ('feed-project', 'renderer-consumer', 0, datetime('now'))",
                &[],
                "run",
            )
            .expect_err("renderer feed insert must be denied");
        assert!(insert_error.to_string().contains("PROTECTED_WRITER_SQL"));

        let update_error = db
            .execute_untrusted(
                SqlOrigin::McpGeneric,
                "UPDATE narrative_change_cursors
                 SET acknowledged_through_sequence = 1
                 WHERE project_id = 'feed-project' AND consumer_id = 'native-consumer'",
                &[],
                "run",
            )
            .expect_err("MCP feed update must be denied");
        assert!(update_error.to_string().contains("PROTECTED_WRITER_SQL"));

        db.execute(
            "UPDATE narrative_change_cursors
             SET acknowledged_through_sequence = 1
             WHERE project_id = 'feed-project' AND consumer_id = 'native-consumer'",
            &[],
            "run",
        )
        .expect("trusted Native mutation remains available");
    }

    #[test]
    fn active_domain_tables_reject_renderer_mutations_after_gate_b2_cutover() {
        let db = current_schema_db();
        db.execute(
            "INSERT INTO projects (id, title, created_at, updated_at)
             VALUES ('p1', 'P', datetime('now'), datetime('now'))",
            &[],
            "run",
        )
        .expect("seed project");
        let insert_error = db
            .execute_renderer(
                "INSERT INTO events (id, project_id, title, created_at, updated_at)
                 VALUES ('e1', 'p1', 'Event', datetime('now'), datetime('now'))",
                &[],
                "run",
            )
            .expect_err("renderer cannot mutate active domain events table");
        assert!(
            insert_error
                .to_string()
                .contains("PROTECTED_WRITER_SQL: denied mutation of protected narrative table"),
            "unexpected error: {insert_error}"
        );
    }

    #[test]
    fn renderer_and_mcp_generic_sql_cannot_update_tree_titles() {
        let db = current_schema_db();
        db.execute(
            "INSERT INTO projects (id, title, created_at, updated_at)
             VALUES ('tree-authority-project', 'Tree', datetime('now'), datetime('now'))",
            &[],
            "run",
        )
        .expect("seed project");
        db.execute(
            "INSERT INTO tree_nodes
             (id, project_id, node_type, title, sort_order, created_at, updated_at)
             VALUES ('tree-authority-node', 'tree-authority-project', 'scene', 'Before',
                     'a0', datetime('now'), datetime('now'))",
            &[],
            "run",
        )
        .expect("trusted Native seed");

        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            let error = db
                .execute_untrusted(
                    origin,
                    "UPDATE tree_nodes SET title = 'Bypassed' WHERE id = 'tree-authority-node'",
                    &[],
                    "run",
                )
                .expect_err("generic SQL cannot bypass the typed Tree writer");
            assert!(
                error.to_string().contains("PROTECTED_WRITER_SQL"),
                "unexpected {origin:?} error: {error}"
            );
        }

        let rows = db
            .execute(
                "SELECT title FROM tree_nodes WHERE id = 'tree-authority-node'",
                &[],
                "get",
            )
            .expect("read trusted seed");
        assert_eq!(rows[0]["title"], Value::from("Before"));
    }

    #[test]
    fn untrusted_read_only_sql_does_not_churn_reserved_project_setting_guard() {
        let db = current_schema_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TEMP TRIGGER grimodex_guard_reserved_project_setting_insert
                 AFTER INSERT ON main.project_settings
                 WHEN 0 BEGIN SELECT 1; END",
            )?;
            Ok(())
        })
        .expect("create benign temporary trigger sentinel");

        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            db.execute_untrusted(origin, "SELECT 1 AS value", &[], "all")
                .unwrap_or_else(|error| panic!("{origin:?} read-only SQL: {error}"));
            db.execute_batch_tx_untrusted(
                origin,
                &[
                    BatchStatement {
                        sql: "SELECT 1 AS value".to_string(),
                        params: vec![],
                        method: "all".to_string(),
                    },
                    BatchStatement {
                        sql: "SELECT 2 AS value".to_string(),
                        params: vec![],
                        method: "all".to_string(),
                    },
                ],
            )
            .unwrap_or_else(|error| panic!("{origin:?} read-only batch: {error}"));
        }

        let sentinel = db
            .execute(
                "SELECT count(*) AS count FROM temp.sqlite_master
                 WHERE type = 'trigger'
                   AND name = 'grimodex_guard_reserved_project_setting_insert'",
                &[],
                "get",
            )
            .expect("inspect read-only trigger sentinel");
        assert_eq!(sentinel[0]["count"], Value::from(1));
    }

    #[test]
    fn untrusted_sql_readonly_probe_fails_closed_for_non_readonly_statements() {
        let cases = [
            ("SELECT 1", false),
            ("-- leading comment\nSELECT 1", true),
            (
                "WITH values_cte AS (SELECT 1) SELECT * FROM values_cte",
                true,
            ),
            ("EXPLAIN SELECT 1", false),
            (
                "INSERT INTO project_settings (project_id, key, value) VALUES (?1, ?2, ?3)",
                true,
            ),
            (
                "UPDATE project_settings SET value = ?1 WHERE project_id = ?2 AND key = ?3",
                true,
            ),
            (
                "DELETE FROM project_settings WHERE project_id = ?1 AND key = ?2",
                true,
            ),
            (
                "WITH values_cte AS (SELECT 1) INSERT INTO project_settings
                 (project_id, key, value) VALUES (?1, ?2, ?3)",
                true,
            ),
            ("not valid SQLite", true),
        ];
        for (sql, expected_guard) in cases {
            assert_eq!(
                untrusted_sql_needs_reserved_project_setting_guard(sql),
                expected_guard,
                "unexpected readonly probe result for {sql:?}"
            );
        }
    }

    #[test]
    fn untrusted_sql_cannot_mutate_reserved_scan_marker_but_trusted_can() {
        let db = current_schema_db();
        for (name, operation) in [
            (RESERVED_PROJECT_SETTING_INSERT_TRIGGER, "AFTER INSERT"),
            (RESERVED_PROJECT_SETTING_UPDATE_TRIGGER, "AFTER UPDATE"),
            (RESERVED_PROJECT_SETTING_DELETE_TRIGGER, "AFTER DELETE"),
        ] {
            db.execute(
                &format!(
                    "CREATE TRIGGER {name} {operation} ON project_settings
                     WHEN 0 BEGIN SELECT 1; END"
                ),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("create persistent trigger {name}: {error}"));
        }
        db.execute(
            "INSERT OR IGNORE INTO projects (id, title, created_at, updated_at)
             VALUES ('scan-marker-guard', 'Scan marker guard', datetime('now'), datetime('now'))",
            &[],
            "run",
        )
        .expect("seed project");
        db.execute(
            "INSERT INTO project_settings (project_id, key, value)
             VALUES ('scan-marker-guard', 'ordinary.setting', 'before')",
            &[],
            "run",
        )
        .expect("trusted ordinary project setting");
        db.execute(
            "INSERT INTO project_settings (project_id, key, value)
             VALUES (?1, ?2, ?3)",
            &[
                Value::from("scan-marker-guard"),
                Value::from(SCAN_IMPORT_STATE_KEY),
                Value::from("staging"),
            ],
            "run",
        )
        .expect("trusted Native may create the Scan marker");

        let attempts = [
            (
                "insert-literal",
                "INSERT INTO project_settings (project_id, key, value)
                 VALUES ('scan-marker-guard', 'scan.import.state', 'forged')",
                vec![],
            ),
            (
                "insert-bound",
                "INSERT INTO project_settings (project_id, key, value)
                 VALUES (?1, ?2, ?3)",
                vec![
                    Value::from("scan-marker-guard"),
                    Value::from(SCAN_IMPORT_STATE_KEY),
                    Value::from("forged"),
                ],
            ),
            (
                "update-literal",
                "UPDATE project_settings SET value = 'forged'
                 WHERE project_id = 'scan-marker-guard' AND key = 'scan.import.state'",
                vec![],
            ),
            (
                "update-bound",
                "UPDATE project_settings SET value = ?1
                 WHERE project_id = ?2 AND key = ?3",
                vec![
                    Value::from("forged"),
                    Value::from("scan-marker-guard"),
                    Value::from(SCAN_IMPORT_STATE_KEY),
                ],
            ),
            (
                "update-expression",
                "UPDATE project_settings SET value = 'forged'
                 WHERE project_id = 'scan-marker-guard'
                   AND key = printf('%s', 'scan.import.state')",
                vec![],
            ),
            (
                "update-to-reserved-key",
                "UPDATE project_settings SET key = 'scan.import.state'
                 WHERE project_id = 'scan-marker-guard' AND key = 'ordinary.setting'",
                vec![],
            ),
            (
                "update-from-reserved-key",
                "UPDATE project_settings SET key = 'ordinary.renamed'
                 WHERE project_id = 'scan-marker-guard' AND key = 'scan.import.state'",
                vec![],
            ),
            (
                "delete-literal",
                "DELETE FROM project_settings
                 WHERE project_id = 'scan-marker-guard' AND key = 'scan.import.state'",
                vec![],
            ),
            (
                "delete-bound",
                "DELETE FROM project_settings WHERE project_id = ?1 AND key = ?2",
                vec![
                    Value::from("scan-marker-guard"),
                    Value::from(SCAN_IMPORT_STATE_KEY),
                ],
            ),
            (
                "replace",
                "INSERT OR REPLACE INTO project_settings (project_id, key, value)
                 VALUES ('scan-marker-guard', 'scan.import.state', 'forged')",
                vec![],
            ),
            (
                "upsert-reserved",
                "INSERT INTO project_settings (project_id, key, value)
                 VALUES ('scan-marker-guard', 'scan.import.state', 'forged')
                 ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value",
                vec![],
            ),
        ];

        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            for (label, sql, params) in &attempts {
                let error = db
                    .execute_untrusted(origin, sql, params, "run")
                    .expect_err("untrusted SQL must not mutate the Scan marker");
                assert!(
                    error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                    "unexpected {origin:?} {label} error: {error}"
                );
            }

            db.execute_untrusted(
                origin,
                "INSERT INTO project_settings (project_id, key, value)
                 VALUES ('scan-marker-guard', 'ordinary.insert', 'inserted')",
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("{origin:?} ordinary insert: {error}"));
            db.execute_untrusted(
                origin,
                "UPDATE project_settings SET value = 'updated'
                 WHERE project_id = 'scan-marker-guard' AND key = 'ordinary.setting'",
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("{origin:?} ordinary update: {error}"));
            db.execute_untrusted(
                origin,
                "DELETE FROM project_settings
                 WHERE project_id = 'scan-marker-guard' AND key = 'ordinary.insert'",
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("{origin:?} ordinary delete: {error}"));

            let batch = vec![
                BatchStatement {
                    sql: "INSERT INTO project_settings (project_id, key, value)
                          VALUES ('scan-marker-guard', 'ordinary.batch', 'inserted')"
                        .to_string(),
                    params: vec![],
                    method: "run".to_string(),
                },
                BatchStatement {
                    sql: "INSERT INTO project_settings (project_id, key, value)
                          VALUES (?1, ?2, ?3)"
                        .to_string(),
                    params: vec![
                        Value::from("scan-marker-guard"),
                        Value::from(SCAN_IMPORT_STATE_KEY),
                        Value::from("forged"),
                    ],
                    method: "run".to_string(),
                },
            ];
            let batch_error = db
                .execute_batch_tx_untrusted(origin, &batch)
                .expect_err("untrusted batch must roll back before the reserved marker");
            assert!(
                batch_error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                "unexpected {origin:?} batch error: {batch_error}"
            );
            let batch_rows = db
                .execute(
                    "SELECT count(*) AS count FROM project_settings
                     WHERE project_id = 'scan-marker-guard' AND key = 'ordinary.batch'",
                    &[],
                    "get",
                )
                .expect("inspect rolled-back ordinary batch row");
            assert_eq!(batch_rows[0]["count"], Value::from(0));
            db.execute_untrusted(
                origin,
                "INSERT INTO project_settings (project_id, key, value)
                 VALUES ('scan-marker-guard', 'ordinary.after_batch', 'inserted')",
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("{origin:?} policy cleanup: {error}"));
            db.execute_untrusted(
                origin,
                "DELETE FROM project_settings
                 WHERE project_id = 'scan-marker-guard' AND key = 'ordinary.after_batch'",
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("{origin:?} policy cleanup delete: {error}"));
        }

        let marker = db
            .execute(
                "SELECT value FROM project_settings
                 WHERE project_id = 'scan-marker-guard' AND key = 'scan.import.state'",
                &[],
                "get",
            )
            .expect("read preserved Scan marker");
        assert_eq!(marker[0]["value"], Value::from("staging"));

        db.execute(
            "UPDATE project_settings SET value = 'published'
             WHERE project_id = 'scan-marker-guard' AND key = 'scan.import.state'",
            &[],
            "run",
        )
        .expect("trusted Native may update the Scan marker");
        db.execute(
            "DELETE FROM project_settings
             WHERE project_id = 'scan-marker-guard' AND key = 'scan.import.state'",
            &[],
            "run",
        )
        .expect("trusted Native may remove the Scan marker");

        let persistent_triggers = db
            .execute(
                "SELECT count(*) AS count FROM main.sqlite_master
                 WHERE type = 'trigger'
                   AND name LIKE 'grimodex_guard_reserved_project_setting_%'",
                &[],
                "get",
            )
            .expect("read persistent guard trigger names");
        assert_eq!(persistent_triggers[0]["count"], Value::from(3));
    }

    #[test]
    fn untrusted_sql_cannot_mutate_native_timelapse_settings_in_single_or_batch_dml() {
        let db = current_schema_db();
        db.execute(
            "INSERT OR IGNORE INTO projects (id, title, created_at, updated_at)
             VALUES ('timelapse-setting-guard', 'Timelapse setting guard', datetime('now'), datetime('now'))",
            &[],
            "run",
        )
        .expect("seed project");

        for (key, initial_value) in [
            ("timelapse.enabled", "true"),
            ("timelapse.resetSequence", "42"),
        ] {
            db.execute(
                "INSERT INTO project_settings (project_id, key, value)
                 VALUES (?1, ?2, ?3)",
                &[
                    Value::from("timelapse-setting-guard"),
                    Value::from(key),
                    Value::from(initial_value),
                ],
                "run",
            )
            .expect("trusted Native may seed the timelapse setting");
            db.execute(
                "INSERT INTO project_settings (project_id, key, value)
                 VALUES ('timelapse-setting-guard', 'ordinary.setting', 'before')
                 ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value",
                &[],
                "run",
            )
            .expect("seed ordinary setting");

            let attempts = vec![
                (
                    "insert-literal".to_string(),
                    format!(
                        "INSERT INTO project_settings (project_id, key, value)
                         VALUES ('timelapse-setting-guard', '{key}', 'forged')"
                    ),
                    vec![],
                ),
                (
                    "insert-bound".to_string(),
                    "INSERT INTO project_settings (project_id, key, value)
                     VALUES (?1, ?2, ?3)"
                        .to_string(),
                    vec![
                        Value::from("timelapse-setting-guard"),
                        Value::from(key),
                        Value::from("forged"),
                    ],
                ),
                (
                    "update-literal".to_string(),
                    format!(
                        "UPDATE project_settings SET value = 'forged'
                         WHERE project_id = 'timelapse-setting-guard' AND key = '{key}'"
                    ),
                    vec![],
                ),
                (
                    "update-bound".to_string(),
                    "UPDATE project_settings SET value = ?1
                     WHERE project_id = ?2 AND key = ?3"
                        .to_string(),
                    vec![
                        Value::from("forged"),
                        Value::from("timelapse-setting-guard"),
                        Value::from(key),
                    ],
                ),
                (
                    "update-to-reserved-key".to_string(),
                    format!(
                        "UPDATE project_settings SET key = '{key}'
                         WHERE project_id = 'timelapse-setting-guard' AND key = 'ordinary.setting'"
                    ),
                    vec![],
                ),
                (
                    "update-from-reserved-key".to_string(),
                    format!(
                        "UPDATE project_settings SET key = 'ordinary.renamed'
                         WHERE project_id = 'timelapse-setting-guard' AND key = '{key}'"
                    ),
                    vec![],
                ),
                (
                    "delete-literal".to_string(),
                    format!(
                        "DELETE FROM project_settings
                         WHERE project_id = 'timelapse-setting-guard' AND key = '{key}'"
                    ),
                    vec![],
                ),
                (
                    "delete-bound".to_string(),
                    "DELETE FROM project_settings WHERE project_id = ?1 AND key = ?2".to_string(),
                    vec![Value::from("timelapse-setting-guard"), Value::from(key)],
                ),
                (
                    "replace".to_string(),
                    format!(
                        "INSERT OR REPLACE INTO project_settings (project_id, key, value)
                         VALUES ('timelapse-setting-guard', '{key}', 'forged')"
                    ),
                    vec![],
                ),
                (
                    "upsert-reserved".to_string(),
                    format!(
                        "INSERT INTO project_settings (project_id, key, value)
                         VALUES ('timelapse-setting-guard', '{key}', 'forged')
                         ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value"
                    ),
                    vec![],
                ),
            ];

            for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
                for (label, sql, params) in &attempts {
                    let error = db
                        .execute_untrusted(origin, sql, params, "run")
                        .expect_err("untrusted SQL must not mutate Native timelapse settings");
                    assert!(
                        error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                        "unexpected {origin:?} {key} {label} error: {error}"
                    );
                }

                let batch = vec![
                    BatchStatement {
                        sql: "INSERT INTO project_settings (project_id, key, value)
                              VALUES ('timelapse-setting-guard', 'ordinary.batch', 'inserted')"
                            .to_string(),
                        params: vec![],
                        method: "run".to_string(),
                    },
                    BatchStatement {
                        sql: format!(
                            "UPDATE project_settings SET value = 'forged'
                             WHERE project_id = 'timelapse-setting-guard' AND key = '{key}'"
                        ),
                        params: vec![],
                        method: "run".to_string(),
                    },
                ];
                let batch_error = db
                    .execute_batch_tx_untrusted(origin, &batch)
                    .expect_err("untrusted batch must roll back before Native setting mutation");
                assert!(
                    batch_error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                    "unexpected {origin:?} {key} batch error: {batch_error}"
                );
                let batch_rows = db
                    .execute(
                        "SELECT count(*) AS count FROM project_settings
                         WHERE project_id = 'timelapse-setting-guard' AND key = 'ordinary.batch'",
                        &[],
                        "get",
                    )
                    .expect("inspect rolled-back Native-setting batch");
                assert_eq!(batch_rows[0]["count"], Value::from(0));
            }

            let value = db
                .execute(
                    &format!(
                        "SELECT value FROM project_settings
                         WHERE project_id = 'timelapse-setting-guard' AND key = '{key}'"
                    ),
                    &[],
                    "get",
                )
                .expect("read preserved Native timelapse setting");
            assert_eq!(value[0]["value"], Value::from(initial_value));
        }

        // Typed Native code does not use the untrusted authorizer/trigger
        // path, so it remains able to update both reserved keys.
        db.execute(
            "UPDATE project_settings SET value = 'false'
             WHERE project_id = 'timelapse-setting-guard' AND key = 'timelapse.enabled'",
            &[],
            "run",
        )
        .expect("trusted Native may update timelapse.enabled");
        db.execute(
            "UPDATE project_settings SET value = '43'
             WHERE project_id = 'timelapse-setting-guard' AND key = 'timelapse.resetSequence'",
            &[],
            "run",
        )
        .expect("trusted Native may update timelapse.resetSequence");
    }

    #[test]
    fn c2zc_native_owned_tables_reject_all_untrusted_dml_but_allow_reads_and_trusted_writes() {
        let db = test_db();
        let tables = [
            "narrative_semantic_epochs",
            "narrative_extraction_runs",
            "narrative_dependency_edges",
            "narrative_dependency_edge_states",
            "narrative_consumer_freshness",
            "narrative_semantic_index_metadata",
            "narrative_nir1_chronicle_vectors",
            "narrative_maintenance_finding_lifecycle",
            "narrative_maintenance_finding_observations",
            "narrative_maintenance_repair_leases",
            "change_events",
            "state_snapshots",
        ];

        for table in tables {
            db.execute(
                &format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, value TEXT NOT NULL)"),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("create {table}: {error}"));
            db.execute(
                &format!("INSERT INTO {table} (id, value) VALUES ('trusted-seed', 'before')"),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("trusted insert {table}: {error}"));

            for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
                let rows = db
                    .execute_untrusted(
                        origin,
                        &format!("SELECT value FROM {table} WHERE id = 'trusted-seed'"),
                        &[],
                        "get",
                    )
                    .unwrap_or_else(|error| panic!("{origin:?} SELECT {table}: {error}"));
                assert_eq!(
                    rows[0]["value"],
                    Value::from("before"),
                    "{origin:?} {table}"
                );

                for (operation, sql) in [
                    (
                        "insert",
                        format!(
                            "INSERT INTO {table} (id, value) VALUES ('untrusted-insert', 'forged')"
                        ),
                    ),
                    (
                        "update",
                        format!("UPDATE {table} SET value = 'forged' WHERE id = 'trusted-seed'"),
                    ),
                    (
                        "delete",
                        format!("DELETE FROM {table} WHERE id = 'trusted-seed'"),
                    ),
                    (
                        "replace",
                        format!(
                            "REPLACE INTO {table} (id, value) VALUES ('trusted-seed', 'forged')"
                        ),
                    ),
                ] {
                    let error = db
                        .execute_untrusted(origin, &sql, &[], "run")
                        .expect_err("untrusted C2-ZC DML must be rejected");
                    assert!(
                        error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                        "{origin:?} {operation} {table} was not protected: {error}"
                    );
                }
            }

            db.execute(
                &format!("UPDATE {table} SET value = 'trusted-update' WHERE id = 'trusted-seed'"),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("trusted update {table}: {error}"));
            db.execute(
                &format!("INSERT INTO {table} (id, value) VALUES ('trusted-insert', 'trusted')"),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("trusted second insert {table}: {error}"));
            db.execute(
                &format!(
                    "REPLACE INTO {table} (id, value) VALUES ('trusted-seed', 'trusted-replace')"
                ),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("trusted replace {table}: {error}"));
            db.execute(
                &format!("DELETE FROM {table} WHERE id = 'trusted-insert'"),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("trusted delete {table}: {error}"));

            let rows = db
                .execute(
                    &format!("SELECT value FROM {table} WHERE id = 'trusted-seed'"),
                    &[],
                    "get",
                )
                .unwrap_or_else(|error| panic!("trusted SELECT {table}: {error}"));
            assert_eq!(rows[0]["value"], Value::from("trusted-replace"), "{table}");
        }
    }

    #[test]
    fn timelapse_canonical_tables_reject_renderer_and_mcp_batch_dml_but_allow_reads() {
        let db = test_db();
        db.execute(
            "CREATE TABLE renderer_batch_guard (id TEXT PRIMARY KEY, value TEXT NOT NULL)",
            &[],
            "run",
        )
        .expect("trusted batch guard schema");

        for table in ["change_events", "state_snapshots"] {
            db.execute(
                &format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, value TEXT NOT NULL)"),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("create {table}: {error}"));
            db.execute(
                &format!("INSERT INTO {table} (id, value) VALUES ('trusted-seed', 'before')"),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("trusted seed {table}: {error}"));

            for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
                let rows = db
                    .execute_untrusted(
                        origin,
                        &format!("SELECT value FROM {table} WHERE id = 'trusted-seed'"),
                        &[],
                        "get",
                    )
                    .unwrap_or_else(|error| panic!("{origin:?} SELECT {table}: {error}"));
                assert_eq!(rows[0]["value"], Value::from("before"));

                let single_sql =
                    format!("UPDATE {table} SET value = 'forged' WHERE id = 'trusted-seed'");
                let single_error = match origin {
                    SqlOrigin::Renderer => db
                        .execute_renderer(&single_sql, &[], "run")
                        .expect_err("renderer timelapse DML must be rejected"),
                    SqlOrigin::McpGeneric => db
                        .execute_untrusted(origin, &single_sql, &[], "run")
                        .expect_err("MCP timelapse DML must be rejected"),
                    _ => unreachable!("test only covers untrusted origins"),
                };
                assert!(
                    single_error
                        .to_string()
                        .contains(PROTECTED_WRITER_SQL_ERROR),
                    "{origin:?} single UPDATE {table} was not protected: {single_error}"
                );

                let batch = [
                    BatchStatement {
                        sql: "INSERT INTO renderer_batch_guard (id, value) VALUES ('rolled-back', 'temporary')"
                            .into(),
                        params: vec![],
                        method: "run".into(),
                    },
                    BatchStatement {
                        sql: format!(
                            "UPDATE {table} SET value = 'forged' WHERE id = 'trusted-seed'"
                        ),
                        params: vec![],
                        method: "run".into(),
                    },
                ];
                let error = match origin {
                    SqlOrigin::Renderer => db
                        .execute_batch_tx_renderer(&batch)
                        .expect_err("renderer timelapse batch DML must be rejected"),
                    SqlOrigin::McpGeneric => db
                        .execute_batch_tx_untrusted(origin, &batch)
                        .expect_err("MCP timelapse batch DML must be rejected"),
                    _ => unreachable!("test only covers untrusted origins"),
                };
                assert!(
                    error.to_string().contains(PROTECTED_WRITER_SQL_ERROR),
                    "{origin:?} batch UPDATE {table} was not protected: {error}"
                );

                let rows = db
                    .execute(
                        "SELECT value FROM renderer_batch_guard WHERE id = 'rolled-back'",
                        &[],
                        "get",
                    )
                    .unwrap_or_else(|error| panic!("inspect {origin:?} rollback {table}: {error}"));
                assert!(
                    rows.is_empty(),
                    "{origin:?} batch must roll back prior writes"
                );

                let rows = db
                    .execute_renderer(
                        &format!("SELECT value FROM {table} WHERE id = 'trusted-seed'"),
                        &[],
                        "get",
                    )
                    .unwrap_or_else(|error| panic!("renderer SELECT {table}: {error}"));
                assert_eq!(rows[0]["value"], Value::from("before"));
            }

            db.execute(
                &format!("UPDATE {table} SET value = 'trusted-update' WHERE id = 'trusted-seed'"),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("trusted update {table}: {error}"));
        }
    }

    fn session_work_seeded_db() -> Database {
        let db = current_schema_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects(id) VALUES ('work-project');
                 INSERT INTO chat_sessions(id, project_id) VALUES ('work-session','work-project');
                 INSERT INTO session_work_plans(plan_id, project_id, chat_session_id, status)
                     VALUES ('plan','work-project','work-session','active');
                 INSERT INTO session_work_tasks(task_id, plan_id, project_id, position, title, status)
                     VALUES ('task','plan','work-project',0,'Original','ready');
                 INSERT INTO session_work_task_links(task_id, kind, ref_id)
                     VALUES ('task','tool_call','ref');",
            )?;
            Ok(())
        })
        .expect("seed session work rows");
        db
    }

    fn run_generic_sql(
        db: &Database,
        origin: SqlOrigin,
        restricted: bool,
        batch: bool,
        sql: &str,
        method: &str,
    ) -> anyhow::Result<Vec<serde_json::Map<String, Value>>> {
        let execute = || {
            if batch {
                db.execute_batch_tx_untrusted(
                    origin,
                    &[BatchStatement {
                        sql: sql.into(),
                        params: vec![],
                        method: method.into(),
                    }],
                )
            } else {
                db.execute_untrusted(origin, sql, &[], method)
            }
        };
        if restricted {
            with_profile_egress_sql(execute)
        } else {
            execute()
        }
    }

    fn codex_state_history_db() -> anyhow::Result<Database> {
        let db = crate::test_support::fresh_migrated_memory()?;
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects(id) VALUES ('project');
                 INSERT INTO codex_entries(id, project_id, type, name)
                 VALUES ('entry', 'project', 'character', 'entry');",
            )?;
            Ok(())
        })?;
        db.execute(
            "INSERT INTO codex_state_changes VALUES ('change','entry','key',1,'{}')",
            &[],
            "run",
        )?;
        db.execute(
            "INSERT INTO codex_state_captures VALUES ('project','edit','owner','part','{}')",
            &[],
            "run",
        )?;
        Ok(db)
    }

    #[test]
    fn codex_state_history_cascades_by_entry_and_project() -> anyhow::Result<()> {
        use crate::domain_writes::{project_delete, ProjectDeletePayload};
        for delete_entry in [false, true] {
            let db = codex_state_history_db()?;
            if delete_entry {
                db.execute("DELETE FROM codex_entries WHERE id='entry'", &[], "run")?;
            } else {
                project_delete(
                    &db,
                    ProjectDeletePayload {
                        project_id: "project".into(),
                    },
                )?;
            }
            assert!(db
                .execute("SELECT * FROM codex_state_changes", &[], "all")?
                .is_empty());
            let captures = db.execute("SELECT * FROM codex_state_captures", &[], "all")?;
            assert_eq!(captures.len(), usize::from(delete_entry));
        }
        Ok(())
    }

    #[test]
    fn codex_state_history_registry_matches_ddl() -> anyhow::Result<()> {
        use crate::protected_writers::{WriterEnforcement, WriterProtection};

        let db = codex_state_history_db()?;
        assert!(db.with_conn(has_v56_codex_state_storage)?);
        for table in [CODEX_STATE_CHANGES, CODEX_STATE_CAPTURES] {
            let entry = bundled_protected_writer_registry().get(table).expect(table);
            assert_eq!(entry.table, table);
            assert_eq!(entry.aggregate, "codex-state-history");
            assert_eq!(entry.writer, "codex.state-history-storage");
            assert_eq!(entry.protection, WriterProtection::Table);
            assert_eq!(entry.enforcement, WriterEnforcement::Active);
        }
        Ok(())
    }

    #[test]
    fn codex_state_history_generic_reads_are_denied() -> anyhow::Result<()> {
        let db = codex_state_history_db()?;
        for (table, column, parent, key) in [
            (
                CODEX_STATE_CHANGES,
                "state_json",
                "codex_entries",
                "entry_id",
            ),
            (CODEX_STATE_CAPTURES, "body_json", "projects", "project_id"),
        ] {
            let control = format!("SELECT id FROM {parent}");
            let queries = [
                format!("SELECT {column} FROM {table}"),
                format!("SELECT * FROM {table}"),
                format!("SELECT count(*) FROM {table}"),
                format!("SELECT EXISTS (SELECT 1 FROM {table})"),
                format!("SELECT p.id FROM {parent} p JOIN {table} h ON h.{key} = p.id"),
            ];
            for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
                for batch in [false, true] {
                    let read = |sql: &str| run_generic_sql(&db, origin, false, batch, sql, "all");
                    assert_eq!(read(&control)?, db.execute(&control, &[], "all")?);
                    for sql in &queries {
                        let error = read(sql).expect_err(sql);
                        assert_eq!(
                            error.to_string(),
                            format!("{PROTECTED_WRITER_SQL_ERROR}: denied read from protected codex state history table"),
                            "{origin:?} batch={batch} {sql}"
                        );
                    }
                }
            }
        }
        Ok(())
    }

    #[test]
    fn codex_state_history_generic_writes_leave_rows_unchanged() -> anyhow::Result<()> {
        let db = codex_state_history_db()?;
        for (table, column, insert, replace) in [
            (
                CODEX_STATE_CHANGES,
                "state_json",
                "'new','entry','other',1,'{}'",
                "'change','entry','key',2,'[]'",
            ),
            (
                CODEX_STATE_CAPTURES,
                "body_json",
                "'project','edit','new','part','{}'",
                "'project','edit','owner','part','[]'",
            ),
        ] {
            let select = format!("SELECT * FROM {table}");
            let before = db.execute(&select, &[], "all")?;
            assert_eq!(before.len(), 1);
            assert_eq!(before[0][column], "{}");
            let attempts = [
                format!("INSERT INTO {table} VALUES ({insert})"),
                format!("UPDATE {table} SET {column} = '[]'"),
                format!("DELETE FROM {table}"),
                format!("INSERT OR REPLACE INTO {table} VALUES ({replace})"),
            ];
            for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
                for batch in [false, true] {
                    for sql in &attempts {
                        let error =
                            run_generic_sql(&db, origin, false, batch, sql, "run").expect_err(sql);
                        assert_eq!(
                            error.to_string(),
                            format!("{PROTECTED_WRITER_SQL_ERROR}: denied mutation of protected narrative table {table} (writer codex.state-history-storage)"),
                            "{origin:?} batch={batch} {sql}"
                        );
                        assert_eq!(db.execute(&select, &[], "all")?, before, "{sql}");
                    }
                }
            }
        }
        Ok(())
    }

    #[test]
    fn session_work_generic_sql_protects_live_rows() {
        let db = session_work_seeded_db();
        for (table, columns, insert_values, conflict_values, update) in [
            (
                "session_work_plans",
                "plan_id, project_id, chat_session_id, status",
                "'new-plan','work-project','work-session','closed'",
                "'plan','work-project','work-session','closed'",
                "status = 'closed'",
            ),
            (
                "session_work_tasks",
                "task_id, plan_id, project_id, position, title, status",
                "'new-task','plan','work-project',1,'Added','ready'",
                "'task','plan','work-project',0,'Changed','ready'",
                "title = 'Changed'",
            ),
            (
                "session_work_task_links",
                "task_id, kind, ref_id, effect",
                "'task','tool_call','new-ref','added'",
                "'task','tool_call','ref','changed'",
                "effect = 'changed'",
            ),
        ] {
            let select = format!("SELECT * FROM {table}");
            let before = db.execute(&select, &[], "all").expect("read trusted seed");
            assert_eq!(before.len(), 1, "{table}");
            let attempts = [
                format!("INSERT INTO {table} ({columns}) VALUES ({insert_values})"),
                format!("UPDATE {table} SET {update}"),
                format!("REPLACE INTO {table} ({columns}) VALUES ({conflict_values})"),
                format!(
                    "INSERT INTO {table} ({columns}) VALUES ({conflict_values})
                     ON CONFLICT DO UPDATE SET {update}"
                ),
                format!("DELETE FROM {table}"),
                format!("DELETE FROM \"{table}\""),
                format!("DELETE FROM [{table}]"),
                format!("DELETE FROM `{table}`"),
                format!("DELETE FROM '{table}'"),
                format!("DELETE FROM {}", table.to_ascii_uppercase()),
                format!("DELETE FROM main.{table}"),
                format!("WITH target AS (SELECT 1) DELETE FROM {table} WHERE EXISTS (SELECT 1 FROM target)"),
            ];

            for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
                for restricted in [false, true] {
                    for batch in [false, true] {
                        let run = |sql: &str, method: &str| {
                            run_generic_sql(&db, origin, restricted, batch, sql, method)
                        };
                        let read = run(&select, "all");
                        if restricted {
                            let error =
                                read.expect_err("restricted reads of session work must fail");
                            assert!(d2a_denied(&error), "{origin:?} {select}: {error}");
                        } else {
                            assert_eq!(
                                read.expect("normal reads of session work stay open"),
                                before
                            );
                        }
                        for sql in &attempts {
                            let error =
                                run(sql, "run").expect_err("session work mutation must fail");
                            if restricted {
                                assert!(
                                    d2a_denied(&error),
                                    "{origin:?} batch={batch} {sql}: {error}"
                                );
                            } else {
                                assert_eq!(
                                    error.to_string(),
                                    format!("{PROTECTED_WRITER_SQL_ERROR}: denied {SESSION_WORK_MUTATION_REASON}"),
                                    "{origin:?} batch={batch} {sql}"
                                );
                            }
                        }
                        assert_eq!(
                            db.execute(&select, &[], "all")
                                .expect("read after rejection"),
                            before
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn session_work_generic_parent_deletes_keep_existing_policy() {
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            for restricted in [false, true] {
                for batch in [false, true] {
                    let db = session_work_seeded_db();
                    let run =
                        |sql: &str| run_generic_sql(&db, origin, restricted, batch, sql, "run");
                    let error = run("DELETE FROM projects WHERE id = 'work-project'")
                        .expect_err("generic project deletion must stay denied");
                    assert!(
                        error
                            .to_string()
                            .contains("delete from protected shared table projects"),
                        "{origin:?} restricted={restricted} batch={batch}: {error}"
                    );

                    let count = |table: &str| {
                        db.execute(&format!("SELECT count(*) AS n FROM {table}"), &[], "get")
                            .expect("inspect parent and child rows")[0]["n"]
                            .clone()
                    };
                    assert_eq!(count("projects WHERE id = 'work-project'"), Value::from(1));
                    assert_eq!(
                        count("chat_sessions WHERE id = 'work-session'"),
                        Value::from(1)
                    );
                    for &(table, _) in SESSION_WORK_TABLES {
                        assert_eq!(count(table), Value::from(1), "{table}");
                    }

                    let result = run("DELETE FROM chat_sessions WHERE id = 'work-session'");
                    let expected = if restricted {
                        let error =
                            result.expect_err("restricted chat session deletion stays denied");
                        assert!(d2a_denied(&error), "{origin:?} batch={batch}: {error}");
                        Value::from(1)
                    } else {
                        result.expect(
                            "normal chat session deletion cascades through all three tables",
                        );
                        Value::from(0)
                    };
                    assert_eq!(count("chat_sessions WHERE id = 'work-session'"), expected);
                    for &(table, _) in SESSION_WORK_TABLES {
                        assert_eq!(count(table), expected, "{table}");
                    }
                }
            }
        }
    }

    #[test]
    fn session_work_guard_cleanup_preserves_trusted_writes_after_failures() {
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            let db = session_work_seeded_db();
            let missing_sql = "INSERT INTO missing_session_work_test_table VALUES (1)";
            db.execute_untrusted(origin, missing_sql, &[], "run")
                .expect_err("statement with missing target must fail");

            for sql in ["DELETE FROM session_work_plans", missing_sql] {
                db.execute_batch_tx_untrusted(
                    origin,
                    &[
                        BatchStatement {
                            sql: "INSERT INTO app_settings(key,value)
                                  VALUES ('session-work-batch','temporary')"
                                .into(),
                            params: vec![],
                            method: "run".into(),
                        },
                        BatchStatement {
                            sql: sql.into(),
                            params: vec![],
                            method: "run".into(),
                        },
                    ],
                )
                .expect_err("failed batch must roll back its earlier write");
                let rows = db
                    .execute(
                        "SELECT key FROM app_settings WHERE key = 'session-work-batch'",
                        &[],
                        "all",
                    )
                    .expect("inspect the earlier batch write");
                assert!(rows.is_empty(), "{origin:?} {sql} left a partial batch");
            }

            for sql in [
                "UPDATE session_work_tasks SET title = 'Trusted update'",
                "DELETE FROM session_work_task_links",
                "DELETE FROM session_work_tasks",
                "DELETE FROM session_work_plans",
            ] {
                db.execute(sql, &[], "run")
                    .expect("trusted mutation after failures");
            }
        }
    }

    #[test]
    fn session_work_delete_is_denied_in_deferred_fk_batches() {
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            let db = session_work_seeded_db();
            let statements = [
                // The parent is absent between the two id updates, so a guard
                // that only checks for the parent row would let the delete pass.
                "PRAGMA defer_foreign_keys = ON",
                "UPDATE chat_sessions SET id = 'moved-session' WHERE id = 'work-session'",
                "DELETE FROM SESSION_WORK_PLANS WHERE plan_id = 'plan'",
                "UPDATE chat_sessions SET id = 'work-session' WHERE id = 'moved-session'",
            ]
            .map(|sql| BatchStatement {
                sql: sql.into(),
                params: vec![],
                method: "run".into(),
            });
            let error = db
                .execute_batch_tx_untrusted(origin, &statements)
                .expect_err("deferred foreign keys do not allow a direct session work delete");
            assert_eq!(
                error.to_string(),
                format!("{PROTECTED_WRITER_SQL_ERROR}: denied {SESSION_WORK_MUTATION_REASON}"),
                "{origin:?}"
            );
            let session = db
                .execute(
                    "SELECT title FROM chat_sessions WHERE id = 'work-session'",
                    &[],
                    "get",
                )
                .expect("inspect rolled-back session");
            assert_eq!(session[0]["title"], Value::from("New session"));
            for &(table, _) in SESSION_WORK_TABLES {
                let rows = db
                    .execute(&format!("SELECT count(*) AS n FROM {table}"), &[], "get")
                    .expect("inspect preserved session work");
                assert_eq!(rows[0]["n"], Value::from(1), "{origin:?} {table}");
            }
        }
    }

    #[test]
    fn session_work_replace_of_chat_session_keeps_existing_cascade() {
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            let db = session_work_seeded_db();
            db.execute_batch_tx_untrusted(
                origin,
                &[
                    BatchStatement {
                        sql: "SELECT plan_id FROM session_work_plans".into(),
                        params: vec![],
                        method: "all".into(),
                    },
                    BatchStatement {
                        sql: "REPLACE INTO chat_sessions(id, project_id, title)
                          VALUES ('work-session', 'work-project', 'Replacement')"
                            .into(),
                        params: vec![],
                        method: "run".into(),
                    },
                ],
            )
            .expect("same-ID replacement cascades to session work");
            let rows = db
                .execute(
                    "SELECT title FROM chat_sessions WHERE id = 'work-session'",
                    &[],
                    "get",
                )
                .expect("read replacement session");
            assert_eq!(rows[0]["title"], Value::from("Replacement"));
            for &(table, _) in SESSION_WORK_TABLES {
                let rows = db
                    .execute(&format!("SELECT count(*) AS n FROM {table}"), &[], "get")
                    .expect("inspect session work after replacement");
                assert_eq!(rows[0]["n"], Value::from(0), "{origin:?} {table}");
            }
        }
    }

    #[test]
    fn session_work_project_cannot_drift_from_its_chat_session() {
        // The composite key holds only while deferred violations stay counted,
        // so both a commit and a padded pragma value must fail.
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            let db = session_work_seeded_db();
            db.execute(
                "INSERT INTO projects(id) VALUES ('other-project')",
                &[],
                "run",
            )
            .expect("seed another project");
            // Each case must fail for its own reason: the counted violation at
            // commit, or the padded value at the authorizer.
            for (last, reason) in [
                (
                    "PRAGMA defer_foreign_keys = ON",
                    "FOREIGN KEY constraint failed",
                ),
                (
                    "PRAGMA defer_foreign_keys = ' 1'",
                    "denied PRAGMA defer_foreign_keys",
                ),
            ] {
                let statements = [
                    "PRAGMA defer_foreign_keys = ON",
                    "UPDATE chat_sessions SET project_id = 'other-project'
                        WHERE id = 'work-session'",
                    last,
                ]
                .map(|sql| BatchStatement {
                    sql: sql.into(),
                    params: vec![],
                    method: "run".into(),
                });
                let error = db
                    .execute_batch_tx_untrusted(origin, &statements)
                    .expect_err(last);
                assert!(
                    format!("{error:#}").contains(reason),
                    "{origin:?} {last}: {error:#}"
                );
                let session = db
                    .execute(
                        "SELECT project_id FROM chat_sessions WHERE id = 'work-session'",
                        &[],
                        "get",
                    )
                    .expect("inspect the rolled-back session");
                assert_eq!(
                    session[0]["project_id"],
                    Value::from("work-project"),
                    "{origin:?} {last}"
                );
            }
        }
    }

    #[test]
    fn session_work_guard_cannot_be_sidestepped_by_schema_statements() {
        // A trigger body or a renamed table would not name session_work in the
        // statement that deletes, so the schema statements must stay denied.
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            let db = session_work_seeded_db();
            for sql in [
                "CREATE TEMP TRIGGER sidestep AFTER UPDATE ON chat_sessions
                    BEGIN DELETE FROM session_work_plans; END",
                "CREATE TRIGGER sidestep AFTER UPDATE ON chat_sessions
                    BEGIN DELETE FROM session_work_plans; END",
                "ALTER TABLE session_work_plans RENAME TO plans_elsewhere",
                "ALTER TABLE session_work_tasks RENAME TO tasks_elsewhere",
                "ALTER TABLE session_work_task_links RENAME TO links_elsewhere",
                "CREATE TEMP VIEW plans_view AS SELECT * FROM session_work_plans",
                "DROP TABLE session_work_task_links",
            ] {
                let error = db
                    .execute_untrusted(origin, sql, &[], "run")
                    .expect_err(sql);
                assert!(
                    error.to_string().contains("denied schema operation"),
                    "{origin:?} {sql}: {error}"
                );
            }
        }
    }

    #[test]
    fn session_work_delete_context_defaults_to_deny_between_statements() {
        let db = session_work_seeded_db();
        let mut conn = db.lock_conn().expect("lock test connection");
        let error = with_untrusted_sql_policy(
            &mut conn,
            SqlOrigin::Renderer,
            &db.clock_accessor_cache,
            false,
            |conn| {
                Database::execute_with_conn_result(conn, "SELECT 1", &[], "all")?;
                Ok(conn.execute("DELETE FROM session_work_plans", [])?)
            },
        )
        .expect_err("a DELETE without statement context must be denied");
        assert_eq!(
            error.to_string(),
            format!("{PROTECTED_WRITER_SQL_ERROR}: denied {SESSION_WORK_MUTATION_REASON}")
        );
    }

    #[test]
    fn session_work_guard_cleanup_after_failed_batch_commit() {
        let db = session_work_seeded_db();
        let error = db
            .execute_batch_tx_renderer(&[
                BatchStatement {
                    sql: "PRAGMA defer_foreign_keys = ON".into(),
                    params: vec![],
                    method: "run".into(),
                },
                BatchStatement {
                    sql: "INSERT INTO chat_sessions(id, project_id)
                          VALUES ('orphan-session', 'missing-project')"
                        .into(),
                    params: vec![],
                    method: "run".into(),
                },
            ])
            .expect_err("deferred foreign key violation must fail at commit");
        assert!(
            error.to_string().contains("FOREIGN KEY constraint failed"),
            "{error}"
        );
        assert!(db
            .lock_conn()
            .expect("lock test connection")
            .is_autocommit());
        db.execute("DELETE FROM session_work_plans", &[], "run")
            .expect("trusted delete after the batch runner rolls back");
    }

    fn agent_record_seeded_db() -> Database {
        let db = current_schema_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "INSERT INTO projects(id) VALUES ('record-project'), ('other-project');
                 INSERT INTO chat_sessions(id, project_id)
                     VALUES ('record-session','record-project'), ('other-session','other-project');
                 INSERT INTO chat_messages(id, session_id, role, content)
                     VALUES ('record-message','record-session','user','Hello'),
                            ('other-message','other-session','user','Hello');
                 INSERT INTO agent_runs(run_id, root_run_id, project_id, chat_session_id,
                     turn_id, route, origin_user_message_id, model_provider_id, model_id,
                     endpoint_hash, execution_owner, status, mastra_memory_turn)
                     VALUES ('run','run','record-project','record-session','turn','mastra',
                             'record-message','provider','model','endpoint','owner','running',1);
                 INSERT INTO agent_run_interactions(interaction_id, run_id, root_run_id,
                     chat_session_id, kind, tool_call_id, tool_name, args_digest, request, status)
                     VALUES ('interaction','run','run','record-session','ask_user',
                             'call','ask_user','digest','{}','resolved');
                 INSERT INTO mastra_message_parts(message_id, parts_json)
                     VALUES ('record-message','[]');
                 INSERT INTO mastra_message_parts(run_id, project_id, chat_session_id,
                     step_number, sdk_message_id, parts_json)
                     VALUES ('run','record-project','record-session',1,'step','[]');
                 INSERT INTO mastra_thread_metadata(session_id) VALUES ('record-session');
                 INSERT INTO mastra_resources(id, project_id) VALUES ('resource','record-project');
                 INSERT INTO mastra_observational_memory(id, scope, thread_id, resource_id,
                     created_at, updated_at, origin_type, generation_count, active_observations)
                     VALUES ('observation','thread','record-session','resource',
                             'now','now','initial',0,'');
                 INSERT INTO mastra_memory_vector_indexes(index_name, dimension) VALUES ('memory',1);
                 INSERT INTO mastra_memory_vectors(index_name, id, vector, message_id)
                     VALUES ('memory','vector',X'0000803f','record-message');",
            )?;
            Ok(())
        })
        .expect("seed AgentRun and Mastra records");
        db
    }

    #[test]
    fn agent_record_guard_lists_every_agent_record_table_in_the_schema() {
        // A table added later under these prefixes must join the guard.
        let db = current_schema_db();
        let mut schema = db
            .execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'
                    AND (name LIKE 'agent\\_run%' ESCAPE '\\' OR name LIKE 'mastra\\_%' ESCAPE '\\')",
                &[],
                "all",
            )
            .expect("list agent record tables")
            .into_iter()
            .map(|row| row["name"].as_str().expect("table name").to_string())
            .collect::<Vec<_>>();
        schema.sort();
        let mut listed = AGENT_RECORD_TABLES.map(str::to_string).to_vec();
        listed.sort();
        assert_eq!(schema, listed);
    }

    #[test]
    fn agent_record_generic_sql_protects_live_rows() {
        let db = agent_record_seeded_db();
        for (table, column, insert) in [
            (
                "agent_runs",
                "model_id",
                "(run_id,root_run_id,project_id,chat_session_id,turn_id,route,origin_user_message_id,
                  model_provider_id,model_id,endpoint_hash,execution_owner,status)
                 VALUES ('new-run','new-run','other-project','other-session','new-turn','legacy',
                         'other-message','provider','model','endpoint','owner','running')",
            ),
            (
                "agent_run_interactions",
                "request",
                "(interaction_id,run_id,root_run_id,chat_session_id,kind,tool_call_id,tool_name,
                  args_digest,request,status)
                 VALUES ('new-interaction','run','run','record-session','ask_user','new-call',
                         'ask_user','digest','{}','resolved')",
            ),
            (
                "mastra_message_parts",
                "parts_json",
                "(message_id,parts_json) VALUES ('other-message','[]')",
            ),
            (
                "mastra_thread_metadata",
                "metadata_json",
                "(session_id) VALUES ('other-session')",
            ),
            (
                "mastra_resources",
                "working_memory",
                "(id,project_id) VALUES ('other-resource','other-project')",
            ),
            (
                "mastra_observational_memory",
                "active_observations",
                "(id,scope,thread_id,resource_id,created_at,updated_at,origin_type,
                  generation_count,active_observations)
                 VALUES ('new-observation','thread','record-session','resource','now','now',
                         'initial',0,'')",
            ),
            (
                "mastra_memory_vectors",
                "metadata_json",
                "(index_name,id,vector,message_id) VALUES ('memory','new-vector',X'0000803f','record-message')",
            ),
            (
                "mastra_memory_vector_indexes",
                "dimension",
                "(index_name,dimension) VALUES ('other-index',1)",
            ),
        ] {
            let select = format!("SELECT * FROM {table}");
            let before = db.execute(&select, &[], "all").expect("read trusted seed");
            assert!(!before.is_empty(), "{table}");
            let qualified = format!("main.\"{}\"", table.to_ascii_uppercase());
            let attempts = [
                format!("INSERT INTO {qualified} {insert}"),
                format!("UPDATE {qualified} SET {column} = {column}"),
                format!("INSERT OR REPLACE INTO {table} SELECT * FROM {table}"),
                format!("INSERT INTO {table} SELECT * FROM {table} WHERE true
                         ON CONFLICT DO UPDATE SET {column} = excluded.{column}"),
                format!("DELETE FROM {table}"),
                format!("DELETE FROM {qualified}"),
                format!("DELETE FROM [{table}]"),
                format!("DELETE FROM `{table}`"),
                format!("DELETE FROM '{table}'"),
                format!("WITH target AS (SELECT 1) DELETE FROM {table} WHERE EXISTS (SELECT 1 FROM target)"),
            ];
            for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
                for restricted in [false, true] {
                    for batch in [false, true] {
                        let run = |sql: &str, method: &str| {
                            run_generic_sql(&db, origin, restricted, batch, sql, method)
                        };
                        let read = run(&select, "all");
                        if restricted {
                            let error = read.expect_err("restricted reads of agent records must fail");
                            assert!(d2a_denied(&error), "{origin:?} {select}: {error}");
                        } else {
                            assert_eq!(read.expect("normal reads of agent records stay open"), before);
                        }
                        for sql in &attempts {
                            let error = run(sql, "run").expect_err("agent record mutation must fail");
                            if restricted {
                                assert!(d2a_denied(&error), "{origin:?} batch={batch} {sql}: {error}");
                            } else {
                                assert_eq!(
                                    error.to_string(),
                                    format!("{PROTECTED_WRITER_SQL_ERROR}: denied {AGENT_RECORD_MUTATION_REASON}"),
                                    "{origin:?} batch={batch} {sql}"
                                );
                            }
                        }
                        assert_eq!(db.execute(&select, &[], "all").expect("read after rejection"), before);
                    }
                }
            }
        }
    }

    #[test]
    fn agent_record_generic_parent_deletes_keep_existing_policy() {
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            for restricted in [false, true] {
                for batch in [false, true] {
                    let db = agent_record_seeded_db();
                    let run =
                        |sql: &str| run_generic_sql(&db, origin, restricted, batch, sql, "run");
                    let count = |from: &str| {
                        db.execute(&format!("SELECT count(*) AS n FROM {from}"), &[], "get")
                            .expect("inspect parent and child rows")[0]["n"]
                            .as_i64()
                            .expect("row count")
                    };
                    let error = run("DELETE FROM projects WHERE id = 'record-project'")
                        .expect_err("generic project deletion must stay denied");
                    assert!(
                        error
                            .to_string()
                            .contains("delete from protected shared table projects"),
                        "{origin:?} restricted={restricted} batch={batch}: {error}"
                    );
                    assert_eq!(count("projects WHERE id = 'record-project'"), 1);

                    let result = run("DELETE FROM chat_messages WHERE id = 'record-message' /* mastra_resources */");
                    if restricted {
                        let error =
                            result.expect_err("restricted chat message deletion stays denied");
                        assert!(d2a_denied(&error), "{origin:?} batch={batch}: {error}");
                    } else {
                        result.expect(
                            "normal message deletion cascades to history parts and vectors",
                        );
                    }
                    for from in [
                        "chat_messages WHERE id = 'record-message'",
                        "mastra_message_parts WHERE message_id IS NOT NULL",
                        "mastra_memory_vectors",
                    ] {
                        assert_eq!(count(from), i64::from(restricted), "{origin:?} {from}");
                    }
                    assert_eq!(count("mastra_message_parts WHERE run_id IS NOT NULL"), 1);

                    let result = run("DELETE FROM chat_sessions WHERE id = 'record-session'");
                    if restricted {
                        let error =
                            result.expect_err("restricted chat session deletion stays denied");
                        assert!(d2a_denied(&error), "{origin:?} batch={batch}: {error}");
                    } else {
                        result.expect(
                            "normal session deletion cascades to AgentRun and Mastra records",
                        );
                    }
                    for from in [
                        "chat_sessions WHERE id = 'record-session'",
                        "agent_runs",
                        "agent_run_interactions",
                        "mastra_message_parts WHERE run_id IS NOT NULL",
                        "mastra_thread_metadata",
                        "mastra_observational_memory",
                    ] {
                        assert_eq!(count(from), i64::from(restricted), "{origin:?} {from}");
                    }
                    assert_eq!(count("mastra_resources"), 1);
                    assert_eq!(count("mastra_memory_vector_indexes"), 1);
                }
            }
        }
    }

    #[test]
    fn agent_record_delete_is_denied_in_deferred_fk_batches() {
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            let db = agent_record_seeded_db();
            let before = db
                .execute("SELECT * FROM agent_runs", &[], "all")
                .expect("read trusted seed");
            let statements = [
                "PRAGMA defer_foreign_keys = ON",
                "UPDATE chat_sessions SET id = 'moved-session' WHERE id = 'record-session'",
                "DELETE FROM AGENT_RUNS WHERE run_id = 'run'",
                "UPDATE chat_sessions SET id = 'record-session' WHERE id = 'moved-session'",
            ]
            .map(|sql| BatchStatement {
                sql: sql.into(),
                params: vec![],
                method: "run".into(),
            });
            let error = db
                .execute_batch_tx_untrusted(origin, &statements)
                .expect_err("deferred foreign keys do not allow a direct agent record delete");
            assert_eq!(
                error.to_string(),
                format!("{PROTECTED_WRITER_SQL_ERROR}: denied {AGENT_RECORD_MUTATION_REASON}"),
                "{origin:?}"
            );
            assert_eq!(
                db.execute("SELECT * FROM agent_runs", &[], "all")
                    .expect("inspect preserved run"),
                before
            );
            let rows = db
                .execute(
                    "SELECT id FROM chat_sessions WHERE id = 'record-session'",
                    &[],
                    "all",
                )
                .expect("inspect rolled-back session");
            assert_eq!(rows.len(), 1, "{origin:?} parent update must roll back");
        }
    }

    #[test]
    fn agent_record_guard_cannot_be_sidestepped_by_schema_statements() {
        let db = agent_record_seeded_db();
        for origin in [SqlOrigin::Renderer, SqlOrigin::McpGeneric] {
            for batch in [false, true] {
                for sql in [
                    "CREATE TRIGGER sidestep AFTER UPDATE ON chat_sessions
                         BEGIN DELETE FROM mastra_thread_metadata; END",
                    "CREATE TEMP TRIGGER sidestep AFTER UPDATE ON chat_sessions
                         BEGIN DELETE FROM agent_runs; END",
                    "ALTER TABLE main.agent_runs RENAME TO runs_elsewhere",
                    "ALTER TABLE main.mastra_thread_metadata RENAME TO metadata_elsewhere",
                ] {
                    let error =
                        run_generic_sql(&db, origin, false, batch, sql, "run").expect_err(sql);
                    assert!(
                        error.to_string().contains("denied schema operation"),
                        "{origin:?} batch={batch} {sql}: {error}"
                    );
                }
            }
        }
    }

    #[test]
    fn agent_record_guard_cleanup_preserves_trusted_writes_after_failures() {
        let db = agent_record_seeded_db();
        {
            let mut conn = db.lock_conn().expect("lock test connection");
            let error = with_untrusted_sql_policy(
                &mut conn,
                SqlOrigin::Renderer,
                &db.clock_accessor_cache,
                false,
                |conn| {
                    Database::execute_with_conn_result(
                        conn,
                        "SELECT * FROM missing_test_table",
                        &[],
                        "all",
                    )
                    .expect_err("statement with missing target must fail");
                    Ok(conn.execute("DELETE FROM agent_runs", [])?)
                },
            )
            .expect_err("a DELETE without statement context must be denied");
            assert_eq!(
                error.to_string(),
                format!("{PROTECTED_WRITER_SQL_ERROR}: denied {AGENT_RECORD_MUTATION_REASON}")
            );
        }
        crate::agent_runs::touch_activity(&db, "run", "owner")
            .expect("trusted Run update after failures");
        crate::mastra_memory::vector_create_index(&db, "trusted-memory", 1)
            .expect("trusted Mastra insert after failures");
    }

    // ---- D2a policy version 2 (K3/2 "表の台帳"): closed / read-open ----

    /// Runs `operation` with the read-open switch forced to `open` (the
    /// production switch is `PROFILE_EGRESS_READ_OPEN_ENABLED`).
    fn with_read_open<T>(open: bool, operation: impl FnOnce() -> T) -> T {
        let previous = PROFILE_EGRESS_READ_OPEN_OVERRIDE.with(|cell| cell.replace(Some(open)));
        let result = operation();
        PROFILE_EGRESS_READ_OPEN_OVERRIDE.with(|cell| cell.set(previous));
        result
    }

    fn d2a_denied(error: &anyhow::Error) -> bool {
        error.to_string().contains(RENDERER_PROFILE_EGRESS_ERROR)
    }

    /// A migrated database with one project / session / message so that the
    /// own-data reads and the DML probes have rows to touch.
    fn d2a_seeded_db() -> Database {
        let db = current_schema_db();
        // The legacy closed table is not created by the migrations; create it
        // as the older tests do so DML/read probes reach the authorizer.
        db.execute("CREATE TABLE messages (content TEXT NOT NULL)", &[], "run")
            .expect("legacy closed table");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO projects(id,title) VALUES ('d2a-project','Project')",
                [],
            )?;
            conn.execute(
                "INSERT INTO chat_sessions(id,project_id) VALUES ('d2a-session','d2a-project')",
                [],
            )?;
            conn.execute(
                "INSERT INTO chat_messages(id,session_id,role,content,created_at)
                 VALUES ('d2a-message','d2a-session','user','private chat body','2026-10-18T00:00:00.000Z')",
                [],
            )?;
            Ok(())
        })
        .expect("seed own data");
        db
    }

    fn migrated_table_names(db: &Database) -> BTreeSet<String> {
        db.with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT name FROM sqlite_master
                 WHERE type IN ('table', 'virtual') AND name NOT LIKE 'sqlite_%'",
            )?;
            let names = statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<BTreeSet<_>>>()?;
            Ok(names)
        })
        .expect("read migrated schema")
    }

    /// Tables of the current schema that the D2a ledger deliberately does not
    /// list ("上記以外の表"; K3/2 keeps them readable and, apart from the
    /// protected-writer layer, writable).  Pinned by name so that a schema
    /// change which adds a table fails here until its author decides whether
    /// the table belongs in the ledger as `closed` or `read-open`
    /// (profile_egress_policy.rs) or is pinned here as unlisted.
    const D2A_UNLISTED_SCHEMA_TABLES: &[&str] = &[
        "ai_usage",
        "app_settings",
        "authorship_spans",
        "change_events",
        "chat_session_pinned_codex",
        "chat_summary_messages",
        "codex_detail_definitions",
        "codex_detail_semantic_bindings",
        "codex_detail_values",
        "codex_dismissed_relations",
        "codex_entries",
        "codex_entry_phases",
        "codex_entry_tags",
        "codex_fts",
        "codex_fts_config",
        // Codex FTS の派生表。英語 FTS の shadow と同じく台帳外。
        "codex_fts_content",
        "codex_fts_data",
        "codex_fts_dirty",
        "codex_fts_docsize",
        "codex_fts_en",
        "codex_fts_en_config",
        "codex_fts_en_content",
        "codex_fts_en_data",
        "codex_fts_en_docsize",
        "codex_fts_en_idx",
        "codex_fts_idx",
        "codex_phase_detail_overrides",
        "codex_quick_pins",
        "codex_relations",
        "codex_tags",
        "codex_types",
        "editor_stickies",
        "event_participants",
        "event_relations",
        "events",
        "fts_meta",
        "generic_extraction_schemas",
        "grimodex_db_lineage",
        "grimodex_write_clock",
        "import_capture_blobs",
        "import_capture_entries",
        "import_captures",
        "import_commits",
        "import_decoded_resources",
        "import_evidence_bindings",
        "import_sessions",
        "import_source_baselines",
        "import_source_mappings",
        "import_source_packages",
        "labels",
        "lint_action_log",
        "map_ai_branches",
        "map_boards",
        "map_edges",
        "map_frames",
        "map_node_positions",
        "map_stickies",
        "narrative_application_contributions",
        "narrative_change_cursors",
        "narrative_change_events",
        "narrative_change_object_heads",
        "narrative_change_sets",
        "narrative_change_transactions",
        "narrative_dependency_declaration_entries",
        "narrative_dependency_declaration_heads",
        "narrative_dependency_declaration_sets",
        "narrative_dependency_edge_states",
        "narrative_dependency_edges",
        "narrative_extraction_task_edges",
        "narrative_field_authority",
        "narrative_maintenance_repair_leases",
        "narrative_maintenance_wake_outbox",
        "narrative_nir1_chronicle_vectors",
        "narrative_projection_dependencies",
        "narrative_projection_freshness",
        "narrative_revision_source_basis",
        "narrative_runtime_policy",
        "narrative_scene_scope_bindings",
        "narrative_scope_project_defaults",
        "narrative_scope_registries",
        "narrative_semantic_epochs",
        "narrative_semantic_index_metadata",
        "narrative_temporal_constraints",
        "narrative_temporal_nodes",
        "narrative_temporal_projections",
        "project_calendar",
        "project_settings",
        "project_snapshot_entries",
        "project_snapshots",
        "projects",
        "prompt_templates",
        "scene_beat_pov_cache",
        "scene_codex_mentions",
        "scene_codex_pins",
        "scene_events",
        "schema_data_migrations",
        "snippet_entry_tags",
        "snippets",
        "snippets_fts",
        "snippets_fts_config",
        "snippets_fts_data",
        "snippets_fts_docsize",
        "snippets_fts_en",
        "snippets_fts_en_config",
        "snippets_fts_en_content",
        "snippets_fts_en_data",
        "snippets_fts_en_docsize",
        "snippets_fts_en_idx",
        "snippets_fts_idx",
        "state_snapshots",
        "tree_node_labels",
        "tree_nodes",
        "tree_nodes_fts",
        "tree_nodes_fts_config",
        "tree_nodes_fts_data",
        "tree_nodes_fts_docsize",
        "tree_nodes_fts_en",
        "tree_nodes_fts_en_config",
        "tree_nodes_fts_en_content",
        "tree_nodes_fts_en_data",
        "tree_nodes_fts_en_docsize",
        "tree_nodes_fts_en_idx",
        "tree_nodes_fts_idx",
    ];

    #[test]
    fn profile_egress_ledger_declares_every_schema_table_or_pins_it_as_unlisted() {
        let db = current_schema_db();
        let existing = migrated_table_names(&db);

        // Every ledger entry names a table of the current schema, except the
        // legacy `messages` table: it is closed defensively (K3/2 "表の台帳")
        // although the migrated schema does not create it.
        let absent = crate::profile_egress_policy::PROFILE_EGRESS_TABLES
            .iter()
            .filter(|entry| !existing.contains(entry.name))
            .map(|entry| entry.name)
            .collect::<Vec<_>>();
        assert_eq!(
            absent,
            vec!["messages"],
            "ledger tables missing from the migrated schema"
        );

        // Everything else is pinned.  A table that is neither declared in the
        // ledger nor pinned here fails this test.
        let unlisted = existing
            .iter()
            .filter(|name| crate::profile_egress_policy::table_class(name).is_none())
            .cloned()
            .collect::<BTreeSet<_>>();
        let pinned = D2A_UNLISTED_SCHEMA_TABLES
            .iter()
            .map(|name| (*name).to_string())
            .collect::<BTreeSet<_>>();
        let undeclared = unlisted.difference(&pinned).collect::<Vec<_>>();
        let stale = pinned.difference(&unlisted).collect::<Vec<_>>();
        assert!(
            undeclared.is_empty(),
            "schema tables that are neither in the D2a ledger (closed / read-open) nor pinned as unlisted: {undeclared:?}"
        );
        assert!(
            stale.is_empty(),
            "pinned unlisted tables that no longer exist or are now in the ledger: {stale:?}"
        );
        assert_eq!(
            existing.len() + absent.len(),
            crate::profile_egress_policy::PROFILE_EGRESS_TABLES.len() + unlisted.len()
        );
    }

    #[test]
    fn profile_egress_ledger_keeps_the_confirmed_counts_and_does_not_widen_closed() {
        use crate::profile_egress_policy::{
            is_closed_table, is_read_open_table, PROFILE_EGRESS_TABLES,
        };
        let closed = PROFILE_EGRESS_TABLES
            .iter()
            .filter(|table| is_closed_table(table.name))
            .count();
        let read_open = PROFILE_EGRESS_TABLES
            .iter()
            .filter(|table| is_read_open_table(table.name))
            .count();
        assert_eq!((closed, read_open), (54, 58));
        for name in [
            "plot_thread_plans",
            "narrative_author_orders",
            "narrative_codex_context_texts",
            "narrative_codex_context_clear_marks",
            CODEX_STATE_CHANGES,
            CODEX_STATE_CAPTURES,
            "agent_run_interactions",
            "agent_runs",
            "chronicle_date_migration_events",
            "mastra_message_parts",
            "mastra_thread_metadata",
            "mastra_resources",
            "mastra_observational_memory",
            "mastra_memory_vectors",
            "mastra_memory_vector_indexes",
            "session_work_plans",
            "session_work_tasks",
            "session_work_task_links",
            "trash_link_snapshots",
            "trash_restored_ids",
            "trash_pending_links",
        ] {
            assert!(is_closed_table(name), "{name}");
        }

        // The `narrative_` tables outside the ledger stay
        // "unlisted" (K3/2: 27 at schema 41).  They are not closed by prefix
        // and are not widened into the ledger by this change.  SCHEMA 44
        // (SDEF/1, `nir1-scene-scope-default-proposal/1`) adds
        // `narrative_scope_project_defaults` here like the registry, so the
        // closed and read-open counts above are unchanged.
        let narrative_unlisted = D2A_UNLISTED_SCHEMA_TABLES
            .iter()
            .filter(|name| name.starts_with("narrative_"))
            .collect::<Vec<_>>();
        for name in &narrative_unlisted {
            assert!(!is_closed_table(name), "{name}");
            assert!(!is_read_open_table(name), "{name}");
        }
        assert_eq!(
            narrative_unlisted.len(),
            28,
            "K3/2 pins the 27 unlisted narrative_ tables, plus SDEF/1's default table"
        );

        // Unlisted tables stay readable and writable exactly as at a153743b.
        let db = d2a_seeded_db();
        for open in [false, true] {
            with_read_open(open, || {
                db.execute_renderer_profile_egress(
                    "INSERT INTO app_settings (key, value) VALUES ('d2a-ledger-regression', 'v')",
                    &[],
                    "run",
                )
                .expect("unlisted DML stays available");
                db.execute_renderer_profile_egress(
                    "SELECT value FROM app_settings WHERE key = 'd2a-ledger-regression'",
                    &[],
                    "all",
                )
                .expect("unlisted reads stay available");
                db.execute_renderer_profile_egress(
                    "DELETE FROM app_settings WHERE key = 'd2a-ledger-regression'",
                    &[],
                    "run",
                )
                .expect("unlisted DML stays available");
            });
        }
    }

    #[test]
    fn profile_egress_read_open_switch_is_open_by_default_and_closed_tables_stay_closed() {
        // The production switch is open (no `with_read_open` override here):
        // a read-open table or column is readable, the closed class is still
        // rejected, and DML is rejected for both classes.
        use crate::profile_egress_policy::{is_closed_table, is_read_open_table};
        assert!(crate::profile_egress_policy::read_open_enabled());
        let db = d2a_seeded_db();
        for entry in crate::profile_egress_policy::PROFILE_EGRESS_TABLES {
            let read = db.execute_renderer_profile_egress(
                &format!("SELECT * FROM \"{}\" LIMIT 0", entry.name),
                &[],
                "all",
            );
            if is_read_open_table(entry.name) {
                read.unwrap_or_else(|error| panic!("read-open read {}: {error}", entry.name));
            } else {
                assert!(is_closed_table(entry.name), "{}", entry.name);
                let error = read.expect_err("closed table read must stay rejected");
                assert!(d2a_denied(&error), "{}: {error}", entry.name);
            }
            let error = db
                .execute_renderer_profile_egress(
                    &format!("DELETE FROM \"{}\" WHERE 0", entry.name),
                    &[],
                    "run",
                )
                .expect_err("ledger DML stays rejected");
            let sqlite_shadow = entry.name.contains("_fts_");
            assert!(
                sqlite_shadow || d2a_denied(&error),
                "{}: {error}",
                entry.name
            );
        }
        for sql in [
            "SELECT payload FROM change_events",
            "SELECT * FROM change_events",
            "SELECT payload FROM state_snapshots",
            "SELECT domain FROM change_events",
        ] {
            db.execute_renderer_profile_egress(sql, &[], "all")
                .unwrap_or_else(|error| panic!("{sql}: {error}"));
        }
        for dml in [
            "DELETE FROM change_events WHERE 0",
            "UPDATE state_snapshots SET domain = domain WHERE 0",
        ] {
            let error = db
                .execute_renderer_profile_egress(dml, &[], "run")
                .expect_err("feed table DML stays rejected");
            assert!(d2a_denied(&error), "{dml}: {error}");
        }
    }

    #[test]
    fn profile_egress_open_switch_reads_read_open_and_still_rejects_closed_dml_returning_temp() {
        use crate::profile_egress_policy::{
            is_closed_table, is_read_open_table, PROFILE_EGRESS_TABLES,
        };
        let db = d2a_seeded_db();
        with_read_open(true, || {
            for entry in PROFILE_EGRESS_TABLES {
                let table = entry.name;
                let read = db.execute_renderer_profile_egress(
                    &format!("SELECT * FROM \"{table}\" LIMIT 0"),
                    &[],
                    "all",
                );
                let count = db.execute_renderer_profile_egress(
                    &format!("SELECT count(*) FROM \"{table}\""),
                    &[],
                    "all",
                );
                if is_read_open_table(table) {
                    read.unwrap_or_else(|error| panic!("read-open read {table}: {error}"));
                    count.unwrap_or_else(|error| panic!("read-open count {table}: {error}"));
                } else {
                    assert!(is_closed_table(table));
                    let error = read.expect_err("closed read must stay rejected");
                    assert!(d2a_denied(&error), "closed read {table}: {error}");
                    let error = count.expect_err("closed count must stay rejected");
                    assert!(d2a_denied(&error), "closed count {table}: {error}");
                }
                // DML is rejected for both classes, whatever the switch.
                for dml in [
                    format!("DELETE FROM \"{table}\" WHERE 0"),
                    format!("UPDATE \"{table}\" SET rowid = rowid WHERE 0"),
                    format!("INSERT INTO \"{table}\" SELECT * FROM \"{table}\" WHERE 0"),
                ] {
                    let error = db
                        .execute_renderer_profile_egress(&dml, &[], "run")
                        .expect_err("ledger DML must be rejected");
                    // SQLite itself refuses to modify FTS shadow tables before
                    // the authorizer runs; any rejection is the invariant.
                    let sqlite_shadow = table.contains("_fts_");
                    assert!(sqlite_shadow || d2a_denied(&error), "{dml}: {error}");
                }
            }

            // The two feed payload columns are read-open; the tables are
            // never writable through generic SQL.
            db.execute_renderer_profile_egress("SELECT payload FROM change_events", &[], "all")
                .expect("read-open column");
            db.execute_renderer_profile_egress("SELECT * FROM change_events", &[], "all")
                .expect("read-open column via *");
            db.execute_renderer_profile_egress("SELECT payload FROM state_snapshots", &[], "all")
                .expect("read-open column");
            for dml in [
                "DELETE FROM change_events WHERE 0",
                "UPDATE state_snapshots SET domain = domain WHERE 0",
            ] {
                let error = db
                    .execute_renderer_profile_egress(dml, &[], "run")
                    .expect_err("feed table DML must be rejected");
                assert!(d2a_denied(&error), "{dml}: {error}");
            }

            // RETURNING, temp and attached stay rejected (unchanged).
            let error = db
                .execute_renderer_profile_egress(
                    "INSERT INTO app_settings (key, value) VALUES ('r', 'v') RETURNING value",
                    &[],
                    "all",
                )
                .expect_err("RETURNING stays rejected");
            assert!(d2a_denied(&error), "{error}");
            let error = db
                .execute_renderer_profile_egress("SELECT * FROM temp.sqlite_master", &[], "all")
                .expect_err("temp stays rejected");
            assert!(d2a_denied(&error), "{error}");
            let attached = temp_sqlite_path("d2a-open-attach");
            let error = db
                .execute_renderer_profile_egress(
                    "ATTACH DATABASE ?1 AS other",
                    &[Value::String(attached.to_string_lossy().into_owned())],
                    "run",
                )
                .expect_err("attach stays rejected");
            assert!(!error.to_string().is_empty());
            assert!(!attached.exists());
        });
        // Forcing the switch off rejects, and neither override outlives its
        // scope: back at the shipped default (open).
        let error = with_read_open(false, || {
            db.execute_renderer_profile_egress("SELECT content FROM chat_messages", &[], "all")
        })
        .expect_err("a forced-off switch rejects the read");
        assert!(d2a_denied(&error));
        db.execute_renderer_profile_egress("SELECT content FROM chat_messages", &[], "all")
            .expect("override must not outlive its scope");
    }

    /// K3/2 Negative (18): DML on `chat_sessions` and UPDATE on `chat_messages`
    /// must be rejected by the DML arm, not by the (open) read arm.  Fixed with
    /// the read-open ledger open so the read arm lets the statement through to
    /// the DML arm.
    #[test]
    fn profile_egress_open_rejects_chat_dml_in_the_dml_arm() {
        let db = d2a_seeded_db();
        with_read_open(true, || {
            for sql in [
                "INSERT INTO chat_sessions(id,project_id) VALUES ('d2a-new','d2a-project')",
                "UPDATE chat_sessions SET project_id = project_id WHERE id = 'd2a-session'",
                "UPDATE chat_sessions SET project_id = 'other'",
                "DELETE FROM chat_sessions WHERE id = 'd2a-session'",
                "DELETE FROM chat_sessions",
                // SET and WHERE that read columns.
                "UPDATE chat_messages SET content = content || 'x' WHERE id = 'd2a-message'",
                "UPDATE chat_messages SET content = (SELECT content FROM chat_messages LIMIT 1)",
                // Constants only (no column read).
                "UPDATE chat_messages SET content = 'x'",
                "UPDATE chat_messages SET content = 'x' WHERE 1",
                "UPDATE chat_messages SET is_starred = 1",
                "UPDATE chat_messages SET is_starred = 1 - is_starred WHERE session_id = 'd2a-session'",
                // chat_sessions.node_id (the scene anchor), constant and
                // column-reading forms.
                "UPDATE chat_sessions SET node_id = NULL",
                "UPDATE chat_sessions SET node_id = 'n' WHERE id = 'd2a-session'",
                "UPDATE chat_sessions SET node_id = node_id WHERE id = 'd2a-session'",
            ] {
                let error = db
                    .execute_renderer_profile_egress(sql, &[], "run")
                    .expect_err("chat DML must be rejected");
                let message = error.to_string();
                assert!(d2a_denied(&error), "{sql}: {message}");
                assert!(
                    message.contains("protected DML target"),
                    "must be the DML arm for {sql}, got: {message}"
                );
            }
        });
        // Nothing changed.
        let rows = db
            .execute(
                "SELECT content FROM chat_messages WHERE id = 'd2a-message'",
                &[],
                "all",
            )
            .expect("trusted read");
        assert_eq!(rows[0]["content"], Value::from("private chat body"));
        let rows = db
            .execute("SELECT count(*) AS n FROM chat_sessions", &[], "all")
            .expect("trusted read");
        assert_eq!(rows[0]["n"], Value::from(1));
    }

    #[test]
    fn profile_egress_open_rejects_dml_through_cte_upsert_batch_and_trigger() {
        let db = d2a_seeded_db();
        // A trusted trigger on an unlisted table that writes a read-open table.
        db.execute(
            "CREATE TRIGGER d2a_probe_trigger AFTER INSERT ON app_settings
             BEGIN INSERT INTO chat_sessions(id,project_id) VALUES ('d2a-via-trigger','d2a-project'); END",
            &[],
            "run",
        )
        .expect("trusted trigger setup");
        with_read_open(true, || {
            for sql in [
                // CTE-prefixed DML on ledger tables.
                "WITH s AS (SELECT id FROM chat_sessions) DELETE FROM chat_sessions WHERE id IN (SELECT id FROM s)",
                "WITH s AS (SELECT 1 AS n) INSERT INTO chat_sessions(id,project_id) SELECT 'x','d2a-project' FROM s",
                "WITH s AS (SELECT 1 AS n) UPDATE chat_messages SET content = 'x' WHERE (SELECT n FROM s)",
                // Upsert.
                "INSERT INTO chat_sessions(id,project_id) VALUES ('d2a-session','d2a-project')
                 ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id",
                // Replace.
                "REPLACE INTO chat_sessions(id,project_id) VALUES ('d2a-session','d2a-project')",
                // A closed table, written from a read-open source.
                "INSERT INTO messages(content) SELECT content FROM chat_messages",
                // Through the trigger above.
                "INSERT INTO app_settings(key,value) VALUES ('d2a-trigger','v')",
            ] {
                let error = db
                    .execute_renderer_profile_egress(sql, &[], "run")
                    .expect_err("ledger DML must be rejected");
                assert!(d2a_denied(&error), "{sql}: {error}");
            }
            // A batch with a ledger DML anywhere rolls back as a whole.
            let error = db
                .execute_batch_tx_renderer_profile_egress_with_result(&[
                    BatchStatement {
                        sql: "INSERT INTO app_settings(key,value) VALUES ('d2a-batch','v')".into(),
                        params: vec![],
                        method: "run".into(),
                    },
                    BatchStatement {
                        sql: "DELETE FROM chat_sessions".into(),
                        params: vec![],
                        method: "run".into(),
                    },
                ])
                .expect_err("batch with ledger DML must be rejected");
            assert!(d2a_denied(&error), "{error}");
        });
        let rows = db
            .execute(
                "SELECT key FROM app_settings WHERE key LIKE 'd2a-%'",
                &[],
                "all",
            )
            .expect("trusted read");
        assert!(rows.is_empty(), "rejected statements must not persist");
        let rows = db
            .execute("SELECT count(*) AS n FROM chat_sessions", &[], "all")
            .expect("trusted read");
        assert_eq!(rows[0]["n"], Value::from(1));
    }

    #[test]
    fn profile_egress_own_data_read_requires_a_read_only_statement() {
        let db = d2a_seeded_db();
        let leak = "WITH s AS (SELECT content FROM chat_messages)
                    INSERT INTO app_settings(key,value) SELECT 'd2a-leak', content FROM s";
        with_read_open(true, || {
            // Unclassified (the comma-join form Main's table extraction cannot
            // see): the authorizer lets the write to an unlisted table through,
            // exactly as K3/2 documents.
            db.execute_renderer_profile_egress_classified_with_result(leak, &[], "run", false)
                .expect("unclassified statement is not the read-only check's business");
            db.execute(
                "DELETE FROM app_settings WHERE key = 'd2a-leak'",
                &[],
                "run",
            )
            .expect("cleanup");

            // Classified own-data-read: SQLite itself must call it read-only.
            let error = db
                .execute_renderer_profile_egress_classified_with_result(leak, &[], "run", true)
                .expect_err("a write cannot ride on an own-data-read classification");
            assert!(d2a_denied(&error), "{error}");
            assert!(error.to_string().contains("not read-only"), "{error}");
            let rows = db
                .execute(
                    "SELECT key FROM app_settings WHERE key = 'd2a-leak'",
                    &[],
                    "all",
                )
                .expect("trusted read");
            assert!(rows.is_empty(), "the write must not have run");

            // Every other write shape is rejected when classified, too.
            for sql in [
                "INSERT INTO app_settings(key,value) VALUES ('d2a-leak','v')",
                "UPDATE app_settings SET value = 'v'",
                "DELETE FROM app_settings",
                "REPLACE INTO app_settings(key,value) VALUES ('d2a-leak','v')",
                "WITH s AS (SELECT 1) DELETE FROM app_settings",
            ] {
                let error = db
                    .execute_renderer_profile_egress_classified_with_result(sql, &[], "run", true)
                    .expect_err("classified statement must be read-only");
                assert!(d2a_denied(&error), "{sql}: {error}");
            }

            // A real read passes and returns the author's own data.
            let result = db
                .execute_renderer_profile_egress_classified_with_result(
                    "WITH m AS (SELECT content FROM chat_messages) SELECT content FROM m",
                    &[],
                    "all",
                    true,
                )
                .expect("own-data-read");
            assert!(!result.statement_may_mutate);
            assert_eq!(result.rows[0]["content"], Value::from("private chat body"));
        });
        // The requirement does not leak into the next, unclassified call.
        with_read_open(true, || {
            db.execute_renderer_profile_egress_with_result(
                "INSERT INTO app_settings(key,value) VALUES ('d2a-after','v')",
                &[],
                "run",
            )
            .expect("requirement is scoped to its call");
        });
    }

    #[test]
    fn profile_egress_own_data_read_classification_applies_per_batch_statement() {
        fn stmt(sql: &str, method: &str) -> BatchStatement {
            BatchStatement {
                sql: sql.into(),
                params: vec![],
                method: method.into(),
            }
        }
        let select = "SELECT content FROM chat_messages";
        let leak = "WITH s AS (SELECT content FROM chat_messages)
                    INSERT INTO app_settings(key,value) SELECT 'd2a-batch-leak', content FROM s";
        let db = d2a_seeded_db();
        with_read_open(true, || {
            // The classified read and an unclassified, ordinary write share a
            // batch: only the classified statement is held to read-only.
            db.execute_batch_tx_renderer_profile_egress_classified_with_result(
                &[
                    stmt(
                        "INSERT INTO app_settings(key,value) VALUES ('d2a-batch-ok','v')",
                        "run",
                    ),
                    stmt(select, "all"),
                ],
                &[false, true],
            )
            .expect("mixed batch");

            // A classified statement that writes rolls the whole batch back.
            let error = db
                .execute_batch_tx_renderer_profile_egress_classified_with_result(
                    &[
                        stmt(
                            "INSERT INTO app_settings(key,value) VALUES ('d2a-batch-rolled','v')",
                            "run",
                        ),
                        stmt(leak, "run"),
                    ],
                    &[false, true],
                )
                .expect_err("classified write in a batch");
            assert!(error.to_string().contains("not read-only"), "{error}");

            // A classification that does not match the batch is rejected
            // before anything runs.
            let error = db
                .execute_batch_tx_renderer_profile_egress_classified_with_result(
                    &[stmt(select, "all"), stmt(select, "all")],
                    &[true],
                )
                .expect_err("length mismatch");
            assert!(d2a_denied(&error), "{error}");
        });
        let rows = db
            .execute(
                "SELECT key FROM app_settings WHERE key LIKE 'd2a-batch-%' ORDER BY key",
                &[],
                "all",
            )
            .expect("trusted read");
        let keys = rows
            .iter()
            .map(|row| row["key"].as_str().unwrap_or_default().to_string())
            .collect::<Vec<_>>();
        assert_eq!(keys, vec!["d2a-batch-ok".to_string()]);
    }

    /// FK parent-key and trigger-body reads happen inside DML statements on
    /// tables the ledger does not list; with the read-open class open they must
    /// still pass (S3 T3), which is why the read-only check is applied only to
    /// statements Main classified `own-data-read` and never to Native as a whole.
    #[test]
    fn profile_egress_open_allows_trigger_body_reads_inside_unlisted_dml() {
        let db = d2a_seeded_db();
        db.execute("CREATE TABLE d2a_probe_log (note TEXT)", &[], "run")
            .expect("trusted unlisted table");
        db.execute(
            "CREATE TRIGGER d2a_probe_read_trigger AFTER INSERT ON app_settings
             BEGIN INSERT INTO d2a_probe_log(note)
                   SELECT count(*) FROM chat_messages; END",
            &[],
            "run",
        )
        .expect("trusted trigger setup");

        // Closed: the trigger's read of a read-open table is rejected like any
        // other read of it.
        let error = with_read_open(false, || {
            db.execute_renderer_profile_egress(
                "INSERT INTO app_settings(key,value) VALUES ('d2a-trigger-read','v')",
                &[],
                "run",
            )
        })
        .expect_err("closed class: trigger read rejected");
        assert!(d2a_denied(&error), "{error}");

        // Open: the read passes, the unclassified DML is not held to read-only.
        with_read_open(true, || {
            db.execute_renderer_profile_egress(
                "INSERT INTO app_settings(key,value) VALUES ('d2a-trigger-read','v')",
                &[],
                "run",
            )
            .expect("trigger-body read of a read-open table is allowed in an unlisted DML");
        });
        let rows = db
            .execute("SELECT count(*) AS n FROM d2a_probe_log", &[], "all")
            .expect("trusted read");
        assert_eq!(rows[0]["n"], Value::from(1));
    }

    // ---- write clock の authorizer（DB 段 1 の PR-1、DR-DBC-3 の判断 7） ----

    fn clock_seq(db: &Database, key: &str) -> Option<i64> {
        db.execute(
            "SELECT seq FROM grimodex_write_clock WHERE name = ?1",
            &[Value::from(key)],
            "all",
        )
        .expect("trusted clock read")
        .first()
        .and_then(|row| row["seq"].as_i64())
    }

    fn clock_denied(error: &anyhow::Error) -> bool {
        let message = error.to_string();
        message.contains(RENDERER_SQL_SECURITY_ERROR)
            && (message.contains("mutation of ") || message.contains("read of "))
    }

    #[test]
    fn renderer_cannot_write_clock_directly() {
        let db = d2a_seeded_db();
        let before = clock_seq(&db, "*");
        for sql in [
            "INSERT INTO grimodex_write_clock(name, seq) VALUES ('renderer-forged', 1)",
            "INSERT INTO grimodex_write_clock(name, seq) VALUES ('*', 1)
             ON CONFLICT(name) DO UPDATE SET seq = excluded.seq",
            "UPDATE grimodex_write_clock SET seq = seq + 1 WHERE name = '*'",
            "UPDATE grimodex_write_clock SET seq = 0",
            "DELETE FROM grimodex_write_clock WHERE name = 'app_settings'",
            "DELETE FROM grimodex_write_clock WHERE name = '*'",
            "WITH s AS (SELECT 1 AS n) UPDATE grimodex_write_clock SET seq = (SELECT n FROM s)",
        ] {
            let error = db
                .execute_renderer(sql, &[], "run")
                .expect_err("direct clock DML must be rejected");
            assert!(clock_denied(&error), "{sql}: {error}");
            let error = db
                .execute_renderer_profile_egress(sql, &[], "run")
                .expect_err("direct clock DML must be rejected under D2a");
            assert!(clock_denied(&error), "{sql}: {error}");
        }
        // A batch with a direct clock write anywhere rolls back as a whole.
        let error = db
            .execute_batch_tx_renderer_with_result(&[
                BatchStatement {
                    sql: "INSERT INTO app_settings(key,value) VALUES ('clock-batch','v')".into(),
                    params: vec![],
                    method: "run".into(),
                },
                BatchStatement {
                    sql: "UPDATE grimodex_write_clock SET seq = 0".into(),
                    params: vec![],
                    method: "run".into(),
                },
            ])
            .expect_err("batch with a direct clock write must be rejected");
        assert!(clock_denied(&error), "{error}");
        assert_eq!(before, clock_seq(&db, "*"));
    }

    // ---- DbClock の読み（DB 段 1 の PR-2、DR-DBC-5） ----

    fn clock_view_row(db: &Database) -> (String, String) {
        let rows = db
            .execute_renderer(
                "SELECT lineage, CAST(seq AS TEXT) AS seq FROM grimodex_clock_read",
                &[],
                "all",
            )
            .expect("the clock read view is open to renderer SQL");
        let row = rows.first().expect("one row");
        (
            row["lineage"].as_str().expect("lineage").to_owned(),
            row["seq"].as_str().expect("seq").to_owned(),
        )
    }

    /// renderer は lineage と `'*'` の seq を、接続ごとの TEMP view 経由でだけ読める。
    #[test]
    fn renderer_reads_the_clock_only_through_the_read_view() {
        let db = d2a_seeded_db();
        let (lineage, seq) = clock_view_row(&db);
        let trusted = db.with_conn(crate::read_db_clock).expect("trusted clock");
        assert_eq!(
            (lineage.clone(), seq.clone()),
            (trusted.lineage, trusted.seq.to_string())
        );
        assert_eq!(lineage.len(), 32);
        // Under the restricted profile-egress policy any read of the `temp` database is
        // denied (the former `temp.grimodex_connection_meta` read was denied the same
        // way), so the view adds no new egress path.
        for open in [false, true] {
            with_read_open(open, || {
                let error = db
                    .execute_renderer_profile_egress(
                        "SELECT lineage, CAST(seq AS TEXT) AS seq FROM grimodex_clock_read",
                        &[],
                        "all",
                    )
                    .expect_err("the temp view stays outside the restricted policy");
                assert!(error.to_string().contains("D2A_EGRESS_DENIED"), "{error}");
            });
        }
        // The raw tables stay closed at top level (the view is the only path).
        for sql in [
            "SELECT seq FROM grimodex_write_clock WHERE name = '*'",
            "SELECT id FROM grimodex_db_lineage",
            "SELECT * FROM main.grimodex_write_clock",
        ] {
            let error = db
                .execute_renderer(sql, &[], "all")
                .expect_err("raw clock read stays denied");
            assert!(clock_denied(&error), "{sql}: {error}");
        }
        // The view exposes neither the audit keys nor any other table's keys.
        let columns = db
            .execute_renderer("SELECT * FROM grimodex_clock_read", &[], "all")
            .expect("view rows");
        assert_eq!(columns.len(), 1);
        assert_eq!(columns[0].len(), 2);
    }

    /// impact-review の guard の形：比較を 1 文の中で行う（旧い seq では 0 行になる）。
    #[test]
    fn the_guarded_statement_compares_the_clock_inside_one_statement() {
        let db = d2a_seeded_db();
        let (lineage, seq) = clock_view_row(&db);
        let guarded = |key: &str, lineage: &str, seq: &str| {
            db.execute_renderer(
                "INSERT INTO app_settings(key, value)
                 SELECT ?1, 'v' FROM grimodex_clock_read
                  WHERE (SELECT lineage FROM grimodex_clock_read) = ?2
                    AND (SELECT CAST(seq AS TEXT) FROM grimodex_clock_read) = ?3",
                &[Value::from(key), Value::from(lineage), Value::from(seq)],
                "run",
            )
            .expect("guarded insert")
        };
        let inserted = |key: &str| {
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    [key],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .expect("count")
        };
        guarded("guard-current", &lineage, &seq);
        assert_eq!(inserted("guard-current"), 1, "the current clock passes");
        // The insert advanced the clock: the same (now stale) guard no longer passes.
        guarded("guard-stale", &lineage, &seq);
        assert_eq!(inserted("guard-stale"), 0, "a stale sequence is refused");
        let (_, current) = clock_view_row(&db);
        guarded(
            "guard-other-lineage",
            "0123456789abcdef0123456789abcdef",
            &current,
        );
        assert_eq!(
            inserted("guard-other-lineage"),
            0,
            "another lineage is refused"
        );
        // The same shape as an UPDATE's WHERE (the baseline's CAS form).
        db.execute_renderer(
            "UPDATE app_settings SET value = 'u' WHERE key = 'guard-current'
               AND (SELECT lineage FROM grimodex_clock_read) = ?1
               AND (SELECT CAST(seq AS TEXT) FROM grimodex_clock_read) = ?2",
            &[Value::from(lineage), Value::from(current)],
            "run",
        )
        .expect("guarded update");
        let value: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT value FROM app_settings WHERE key = 'guard-current'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("value");
        assert_eq!(value, "u");
    }

    /// 最初の renderer の文が rollback される batch でも、view は残って読める
    /// （view は autocommit のときに作る。`ensure_read_view`）。
    #[test]
    fn the_read_view_survives_a_rolled_back_first_batch() {
        let db = d2a_seeded_db();
        let error = db
            .execute_batch_tx_renderer_with_result(&[
                BatchStatement {
                    sql: "INSERT INTO app_settings(key,value) VALUES ('first-batch','v')".into(),
                    params: vec![],
                    method: "run".into(),
                },
                BatchStatement {
                    sql: "INSERT INTO no_such_table(x) VALUES (1)".into(),
                    params: vec![],
                    method: "run".into(),
                },
            ])
            .expect_err("the batch fails and rolls back");
        assert!(!error.to_string().is_empty());
        let (lineage, _) = clock_view_row(&db);
        assert_eq!(lineage.len(), 32);
    }

    /// DDL は拒否されるので、renderer は view を作る・消す・差し替えることができない。
    #[test]
    fn renderer_cannot_create_or_drop_the_clock_read_view() {
        let db = d2a_seeded_db();
        for sql in [
            "CREATE TEMP VIEW grimodex_clock_read2 AS SELECT * FROM grimodex_write_clock",
            "CREATE VIEW grimodex_clock_read2 AS SELECT * FROM grimodex_write_clock",
            "DROP VIEW temp.grimodex_clock_read",
            "DROP VIEW grimodex_clock_read",
        ] {
            let error = db
                .execute_renderer(sql, &[], "run")
                .expect_err("view DDL must be rejected");
            assert!(
                error.to_string().contains(RENDERER_SQL_SECURITY_ERROR),
                "{sql}: {error}"
            );
        }
        clock_view_row(&db);
    }

    /// 既知の限界（DR-DBC-5 判断 7）：SQLite は CTE の名前も accessor として渡すので、
    /// view と同名の CTE から clock を読む文は通る。読みだけで、書込みは通らない。
    #[test]
    fn a_cte_named_like_the_view_can_read_but_never_write_the_clock() {
        let db = d2a_seeded_db();
        let rows = db
            .execute_renderer(
                "WITH grimodex_clock_read AS (SELECT name, seq FROM grimodex_write_clock)
                 SELECT name FROM grimodex_clock_read WHERE name = '*'",
                &[],
                "all",
            )
            .expect("the documented read-only limit");
        assert_eq!(rows.len(), 1);
        let before = clock_seq(&db, "*");
        for sql in [
            "WITH grimodex_clock_read AS (SELECT 1 AS n)
             UPDATE grimodex_write_clock SET seq = (SELECT n FROM grimodex_clock_read)",
            "WITH grimodex_clock_read AS (SELECT 1 AS n)
             INSERT INTO grimodex_write_clock(name, seq) SELECT 'forged', n FROM grimodex_clock_read",
            "WITH grimodex_clock_read AS (SELECT 1 AS n)
             DELETE FROM grimodex_write_clock WHERE name = '*'",
            "WITH grimodex_clock_read AS (SELECT 1 AS n)
             UPDATE grimodex_db_lineage SET id = 'forged'",
            "WITH grimodex_clock_read AS (SELECT id FROM grimodex_db_lineage)
             SELECT id FROM grimodex_clock_read",
        ] {
            let result = db.execute_renderer(sql, &[], "all");
            // The last statement reads the lineage through the same limit; only the
            // writes must be refused.
            if sql.contains("SELECT id FROM grimodex_clock_read") {
                assert!(result.is_ok(), "documented read-only limit: {sql}");
            } else {
                let error = result.expect_err("a write through the accessor must be refused");
                assert!(clock_denied(&error), "{sql}: {error}");
            }
        }
        assert_eq!(clock_seq(&db, "*"), before);
    }

    /// WITH … SELECT などの renderer の文は、identity を動かさない（旧い物差しでは
    /// temp schema の cookie が動き、W1 で 2,560 件が「変わった」になっていた）。
    #[test]
    fn renderer_statements_do_not_move_the_read_identity() {
        use crate::narrative_extraction::nir1_chronicle_index::read_identity::ReadIdentity;
        let db = d2a_seeded_db();
        let identity = |db: &Database| {
            db.with_conn(ReadIdentity::read_unpinned)
                .expect("identity")
                .expect("observable")
        };
        let temp_schema = |db: &Database| -> i64 {
            db.with_conn(|conn| {
                Ok(conn.pragma_query_value(Some("temp"), "schema_version", |r| r.get(0))?)
            })
            .expect("temp schema")
        };
        let mut temp_moved = false;
        for sql in [
            "SELECT 1",
            "WITH s AS (SELECT 1 AS n) SELECT n FROM s",
            "WITH s AS (SELECT key FROM app_settings) SELECT count(*) AS c FROM s",
            "WITH s AS (SELECT value FROM project_settings) SELECT count(*) AS c FROM s",
            "EXPLAIN SELECT 1",
            "SELECT lineage, seq FROM grimodex_clock_read",
        ] {
            let (before, temp_before) = (identity(&db), temp_schema(&db));
            db.execute_renderer(sql, &[], "all")
                .unwrap_or_else(|error| panic!("{sql}: {error}"));
            temp_moved |= temp_schema(&db) != temp_before;
            assert_eq!(identity(&db), before, "{sql}");
        }
        // The old measure read the TEMP schema cookie. These statements do move it
        // (so the old identity named them as a change); the identity no longer
        // follows it. Without this the assertions above would prove nothing.
        assert!(
            temp_moved,
            "a renderer statement must move the TEMP schema cookie, or the old measure is not reproduced"
        );
        // A real write still moves it.
        let before = identity(&db);
        db.execute_renderer(
            "INSERT INTO app_settings(key,value) VALUES ('identity-moves','1')",
            &[],
            "run",
        )
        .expect("write");
        assert_ne!(identity(&db), before);
    }

    /// 書込みの時刻と回数が renderer に見えないよう、clock と lineage の top-level の
    /// Read も拒否する（rev1 §1.2 の「常に拒否」）。読む側は接続ごとの TEMP view
    /// `grimodex_clock_read` だけ（DR-DBC-5。上の試験）。
    #[test]
    fn renderer_cannot_read_clock_or_lineage_at_top_level() {
        let db = d2a_seeded_db();
        for sql in [
            "SELECT seq FROM grimodex_write_clock WHERE name = '*'",
            "SELECT count(*) FROM grimodex_write_clock",
            "SELECT * FROM grimodex_write_clock",
            "SELECT id FROM grimodex_db_lineage",
            "SELECT count(*) FROM grimodex_db_lineage",
            "WITH c AS (SELECT seq FROM grimodex_write_clock) SELECT * FROM c",
            "SELECT 1 WHERE EXISTS (SELECT 1 FROM grimodex_write_clock)",
            "SELECT (SELECT seq FROM grimodex_write_clock WHERE name = '*')",
            "UPDATE app_settings SET value = (SELECT seq FROM grimodex_write_clock WHERE name = '*')",
            "INSERT INTO app_settings(key,value) SELECT 'leak', seq FROM grimodex_write_clock",
        ] {
            let error = db
                .execute_renderer(sql, &[], "all")
                .expect_err("clock/lineage reads must be rejected");
            assert!(clock_denied(&error), "{sql}: {error}");
            let error = db
                .execute_renderer_profile_egress(sql, &[], "all")
                .expect_err("clock/lineage reads must be rejected under D2a");
            assert!(clock_denied(&error), "{sql}: {error}");
        }
        // A batch with a read anywhere rolls back as a whole.
        let before = clock_seq(&db, "*");
        let error = db
            .execute_batch_tx_renderer_with_result(&[
                BatchStatement {
                    sql: "INSERT INTO app_settings(key,value) VALUES ('clock-read-batch','v')"
                        .into(),
                    params: vec![],
                    method: "run".into(),
                },
                BatchStatement {
                    sql: "SELECT seq FROM grimodex_write_clock".into(),
                    params: vec![],
                    method: "all".into(),
                },
            ])
            .expect_err("batch with a clock read must be rejected");
        assert!(clock_denied(&error), "{error}");
        assert_eq!(before, clock_seq(&db, "*"));
        // Schema introspection (PRAGMA) and sqlite_master are not reads of the table.
        db.execute_renderer("PRAGMA table_info('grimodex_write_clock')", &[], "all")
            .expect("table_info is not a clock read");
        // The trigger body reads `seq`; the exact accessor is allowed to.
        db.execute_renderer(
            "INSERT INTO app_settings(key,value) VALUES ('clock-read-ok','1')",
            &[],
            "run",
        )
        .expect("a clock trigger's own read passes");
        assert_eq!(clock_seq(&db, "*"), before.map(|seq| seq + 1));
    }

    /// 先頭が `EXPLAIN` の DML でも、集合が空にならず trigger の本体の Read が通る。
    #[test]
    fn explain_of_dml_sees_the_clock_accessor_set() {
        let db = d2a_seeded_db();
        let before = clock_seq(&db, "*");
        for sql in [
            "EXPLAIN QUERY PLAN UPDATE app_settings SET value = 'x' WHERE key = 'k'",
            "EXPLAIN QUERY PLAN INSERT INTO app_settings(key,value) VALUES ('e','1')",
            "EXPLAIN QUERY PLAN DELETE FROM app_settings WHERE key = 'k'",
            "EXPLAIN UPDATE app_settings SET value = 'x'",
        ] {
            db.execute_renderer(sql, &[], "all")
                .unwrap_or_else(|error| panic!("{sql}: {error}"));
        }
        assert_eq!(clock_seq(&db, "*"), before, "EXPLAIN does not execute");
    }

    #[test]
    fn renderer_writes_advance_clock_via_exact_accessors() {
        let db = d2a_seeded_db();
        let start = clock_seq(&db, "*").expect("global key");

        db.execute_renderer(
            "INSERT INTO app_settings(key,value) VALUES ('clock-a','1')",
            &[],
            "run",
        )
        .expect("renderer insert");
        let after_insert = clock_seq(&db, "*").expect("global key");
        assert_eq!(after_insert, start + 1);

        db.execute_renderer(
            "UPDATE app_settings SET value = '2' WHERE key = 'clock-a'",
            &[],
            "run",
        )
        .expect("renderer update");
        db.execute_renderer("DELETE FROM app_settings WHERE key = 'clock-a'", &[], "run")
            .expect("renderer delete");
        assert_eq!(clock_seq(&db, "*"), Some(start + 3));

        // D2a closed and open, and a batch, take the same route.
        for open in [false, true] {
            with_read_open(open, || {
                db.execute_renderer_profile_egress(
                    "INSERT INTO app_settings(key,value) VALUES (?1,'1')",
                    &[Value::from(format!("clock-b-{open}"))],
                    "run",
                )
                .expect("D2a insert into an unlisted table");
            });
        }
        assert_eq!(clock_seq(&db, "*"), Some(start + 5));
        db.execute_batch_tx_renderer_with_result(&[
            BatchStatement {
                sql: "UPDATE app_settings SET value = '3' WHERE key LIKE 'clock-b-%'".into(),
                params: vec![],
                method: "run".into(),
            },
            BatchStatement {
                sql: "DELETE FROM app_settings WHERE key LIKE 'clock-b-%'".into(),
                params: vec![],
                method: "run".into(),
            },
        ])
        .expect("renderer batch");
        assert_eq!(clock_seq(&db, "*"), Some(start + 9));

        // A rejected statement does not move the clock.
        let _ = db
            .execute_renderer(
                "INSERT INTO ai_audit_events(id) VALUES ('clock-denied')",
                &[],
                "run",
            )
            .expect_err("audit insert stays rejected");
        assert_eq!(clock_seq(&db, "*"), Some(start + 9));

        // Trusted Native writes still advance it too.
        db.execute(
            "INSERT INTO app_settings(key,value) VALUES ('clock-native','1')",
            &[],
            "run",
        )
        .expect("native insert");
        assert_eq!(clock_seq(&db, "*"), Some(start + 10));
    }

    #[test]
    fn renderer_cannot_mutate_lineage_or_sqlite_sequence() {
        let db = d2a_seeded_db();
        // Make sure `sqlite_sequence` has a row to aim at.
        db.execute(
            "INSERT INTO lint_action_log(rule_id, action, occurred_at) VALUES ('seed','x',0)",
            &[],
            "run",
        )
        .expect("native autoincrement insert");
        let lineage_before = db
            .execute("SELECT id FROM grimodex_db_lineage", &[], "all")
            .expect("lineage read");
        let sequence_before = db
            .execute(
                "SELECT name, seq FROM sqlite_sequence ORDER BY name",
                &[],
                "all",
            )
            .expect("sequence read");
        assert_eq!(lineage_before.len(), 1);
        assert!(!sequence_before.is_empty());
        let clock_before = clock_seq(&db, "*");

        for sql in [
            "INSERT INTO grimodex_db_lineage(singleton, id) VALUES (1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
             ON CONFLICT(singleton) DO UPDATE SET id = excluded.id",
            "UPDATE grimodex_db_lineage SET id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'",
            "DELETE FROM grimodex_db_lineage",
            "INSERT INTO sqlite_sequence(name, seq) VALUES ('forged', 1)",
            "UPDATE sqlite_sequence SET seq = 0",
            "DELETE FROM sqlite_sequence",
            "WITH s AS (SELECT 1 AS n) DELETE FROM sqlite_sequence WHERE (SELECT n FROM s)",
        ] {
            let error = db
                .execute_renderer(sql, &[], "run")
                .expect_err("lineage / sqlite_sequence DML must be rejected");
            assert!(clock_denied(&error), "{sql}: {error}");
            let error = db
                .execute_renderer_profile_egress(sql, &[], "run")
                .expect_err("lineage / sqlite_sequence DML must be rejected under D2a");
            assert!(clock_denied(&error), "{sql}: {error}");
        }
        assert_eq!(
            lineage_before,
            db.execute("SELECT id FROM grimodex_db_lineage", &[], "all")
                .expect("lineage read")
        );
        assert_eq!(
            sequence_before,
            db.execute(
                "SELECT name, seq FROM sqlite_sequence ORDER BY name",
                &[],
                "all"
            )
            .expect("sequence read")
        );
        assert_eq!(clock_before, clock_seq(&db, "*"));

        // The lineage is rejected at top level even for reads; `sqlite_sequence` reads pass.
        let error = db
            .execute_renderer("SELECT id FROM grimodex_db_lineage", &[], "all")
            .expect_err("lineage reads are rejected");
        assert!(clock_denied(&error), "{error}");
        db.execute_renderer(
            "SELECT name, seq FROM sqlite_sequence ORDER BY name",
            &[],
            "all",
        )
        .expect("sqlite_sequence reads stay available");
    }

    #[test]
    fn autoincrement_insert_still_passes() {
        let db = d2a_seeded_db();
        db.execute_renderer(
            "INSERT INTO lint_action_log(rule_id, action, occurred_at) VALUES ('r','a',1)",
            &[],
            "run",
        )
        .expect("AUTOINCREMENT insert updates sqlite_sequence internally");
        let rows = db
            .execute(
                "SELECT seq FROM sqlite_sequence WHERE name = 'lint_action_log'",
                &[],
                "all",
            )
            .expect("sequence read");
        assert_eq!(rows.len(), 1);
        let first = rows[0]["seq"].as_i64().expect("seq");
        db.execute_renderer(
            "INSERT INTO lint_action_log(rule_id, action, occurred_at) VALUES ('r','b',2)",
            &[],
            "run",
        )
        .expect("second AUTOINCREMENT insert");
        let rows = db
            .execute(
                "SELECT seq FROM sqlite_sequence WHERE name = 'lint_action_log'",
                &[],
                "all",
            )
            .expect("sequence read");
        assert_eq!(rows[0]["seq"].as_i64(), Some(first + 1));
        assert!(clock_seq(&db, "*").is_some());
    }

    #[test]
    fn native_trigger_into_closed_table_still_passes_with_clock() {
        // The clock triggers read and write only `grimodex_write_clock`
        // (never NEW / OLD), so a renderer write into an unlisted table is not
        // stopped by the closed-table read rejection, even while the read-open
        // class is closed and an existing Native trigger touches that table.
        let db = d2a_seeded_db();
        db.execute("CREATE TABLE d2a_probe_log (note TEXT)", &[], "run")
            .expect("trusted unlisted table");
        db.execute(
            "CREATE TRIGGER d2a_probe_native_trigger AFTER INSERT ON app_settings
             BEGIN INSERT INTO d2a_probe_log(note) VALUES ('native'); END",
            &[],
            "run",
        )
        .expect("trusted trigger setup");
        let start = clock_seq(&db, "*").expect("global key");
        with_read_open(false, || {
            db.execute_renderer_profile_egress(
                "INSERT INTO app_settings(key,value) VALUES ('clock-closed','1')",
                &[],
                "run",
            )
            .expect("clock triggers pass while the read-open class is closed");
        });
        assert_eq!(clock_seq(&db, "*"), Some(start + 1));
        // Writes into a closed table are still rejected, and do not move the clock.
        let error = with_read_open(false, || {
            db.execute_renderer_profile_egress(
                "INSERT INTO messages(content) VALUES ('x')",
                &[],
                "run",
            )
        })
        .expect_err("closed-table DML stays rejected");
        assert!(d2a_denied(&error), "{error}");
        assert_eq!(clock_seq(&db, "*"), Some(start + 1));
    }

    #[test]
    fn forged_clock_trigger_names_cannot_write_the_clock() {
        let db = d2a_seeded_db();
        db.execute("CREATE TABLE clock_forge_a (id TEXT)", &[], "run")
            .expect("probe table a");
        db.execute("CREATE TABLE clock_forge_b (id TEXT)", &[], "run")
            .expect("probe table b");
        // Prefix matches, but the name is not one of the accessors built from
        // the real tables; the other is an unrelated name.
        db.execute(
            "CREATE TRIGGER grimodex_clock_forged_ai AFTER INSERT ON clock_forge_a
             BEGIN UPDATE grimodex_write_clock SET seq = seq + 100 WHERE name = '*'; END",
            &[],
            "run",
        )
        .expect("native forged trigger a");
        db.execute(
            "CREATE TRIGGER clock_forge_bump AFTER INSERT ON clock_forge_b
             BEGIN UPDATE grimodex_write_clock SET seq = seq + 100 WHERE name = '*'; END",
            &[],
            "run",
        )
        .expect("native forged trigger b");
        let start = clock_seq(&db, "*").expect("global key");
        for sql in [
            "INSERT INTO clock_forge_a(id) VALUES ('a')",
            "INSERT INTO clock_forge_b(id) VALUES ('b')",
        ] {
            let error = db
                .execute_renderer(sql, &[], "run")
                .expect_err("a forged accessor must not write the clock");
            assert!(clock_denied(&error), "{sql}: {error}");
        }
        assert_eq!(clock_seq(&db, "*"), Some(start));
        let rows = db
            .execute("SELECT count(*) AS n FROM clock_forge_a", &[], "all")
            .expect("trusted read");
        assert_eq!(rows[0]["n"], Value::from(0));
    }

    /// 通常の表の trigger 経由でも、D2a の UPDATE と DELETE の経路でも `'*'` が進む。
    #[test]
    fn d2a_update_and_delete_paths_advance_the_clock() {
        let db = d2a_seeded_db();
        db.execute(
            "INSERT INTO app_settings(key,value) VALUES ('d2a-clock','1')",
            &[],
            "run",
        )
        .expect("seed");
        for open in [false, true] {
            with_read_open(open, || {
                let start = clock_seq(&db, "*").expect("global key");
                db.execute_renderer_profile_egress(
                    "UPDATE app_settings SET value = ?1 WHERE key = 'd2a-clock'",
                    &[Value::from(format!("v-{open}"))],
                    "run",
                )
                .expect("D2a update");
                assert_eq!(clock_seq(&db, "*"), Some(start + 1), "update, open={open}");
                db.execute_renderer_profile_egress(
                    "DELETE FROM app_settings WHERE key = 'd2a-clock'",
                    &[],
                    "run",
                )
                .expect("D2a delete");
                assert_eq!(clock_seq(&db, "*"), Some(start + 2), "delete, open={open}");
                db.execute(
                    "INSERT INTO app_settings(key,value) VALUES ('d2a-clock','1')",
                    &[],
                    "run",
                )
                .expect("reseed");
            });
        }
    }

    /// renderer の DELETE が `ON DELETE CASCADE` の子の削除を起こすとき、子の trigger（最内の
    /// accessor）も authorizer の集合に一致して通り、行ごとに `'*'` が進む。
    #[test]
    fn renderer_delete_with_cascade_advances_the_clock_per_row() {
        let db = d2a_seeded_db();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TABLE casc_parent (id TEXT PRIMARY KEY);
                 CREATE TABLE casc_child (
                    id TEXT PRIMARY KEY,
                    parent_id TEXT NOT NULL REFERENCES casc_parent(id) ON DELETE CASCADE);
                 INSERT INTO casc_parent VALUES ('p');
                 INSERT INTO casc_child VALUES ('c1', 'p'), ('c2', 'p'), ('c3', 'p');",
            )?;
            crate::write_clock::install_write_clock_in_tx(conn)
        })
        .expect("create the tables and install their triggers");
        let start = clock_seq(&db, "*").expect("global key");
        db.execute_renderer("DELETE FROM casc_parent WHERE id = 'p'", &[], "run")
            .expect("renderer delete with cascade");
        // 親 1 + 子 3。
        assert_eq!(clock_seq(&db, "*"), Some(start + 4));
        let rows = db
            .execute("SELECT count(*) AS n FROM casc_child", &[], "all")
            .expect("trusted read");
        assert_eq!(rows[0]["n"], Value::from(0));
    }

    /// 規則外の表名（大文字・空白・`"`・`'`・日本語）でも renderer の書込みが authorizer を通り、
    /// `'*'` が進む。
    #[test]
    fn renderer_writes_to_unusually_named_tables_advance_the_clock() {
        let db = d2a_seeded_db();
        let names = ["Notes", "weird name", "a\"b", "o'clock", "日本語の表"];
        db.with_conn(|conn| {
            for name in names {
                conn.execute_batch(&format!(
                    "CREATE TABLE {} (id TEXT PRIMARY KEY, v INTEGER)",
                    grimodex_core::write_clock::quote_identifier(name)
                ))?;
            }
            crate::write_clock::install_write_clock_in_tx(conn)?;
            assert!(grimodex_core::write_clock::has_v46_write_clock(conn)?);
            Ok(())
        })
        .expect("create the tables and install their triggers");
        for name in names {
            let quoted = grimodex_core::write_clock::quote_identifier(name);
            let start = clock_seq(&db, "*").expect("global key");
            db.execute_renderer(
                &format!("INSERT INTO {quoted}(id, v) VALUES ('x', 1)"),
                &[],
                "run",
            )
            .unwrap_or_else(|error| panic!("insert into {name}: {error}"));
            db.execute_renderer(&format!("UPDATE {quoted} SET v = 2"), &[], "run")
                .unwrap_or_else(|error| panic!("update {name}: {error}"));
            db.execute_renderer_profile_egress(&format!("DELETE FROM {quoted}"), &[], "run")
                .unwrap_or_else(|error| panic!("delete from {name}: {error}"));
            assert_eq!(clock_seq(&db, "*"), Some(start + 3), "{name}");
        }
    }

    /// 集合は schema_version が変わらない限り再構築しない（TEMP の guard trigger を毎回
    /// 作る書込みでも）。DDL の後は作り直され、新しい表の trigger が通る。
    #[test]
    fn clock_accessor_set_is_cached_until_the_schema_changes() {
        let db = d2a_seeded_db();
        let cache = &db.clock_accessor_cache;
        let write = |key: &str| {
            db.execute_renderer(
                "INSERT INTO app_settings(key,value) VALUES (?1,'1')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                &[Value::from(key)],
                "run",
            )
            .expect("renderer write")
        };
        write("cache-a");
        let after_first = cache.rebuild_count();
        assert!(after_first >= 1);
        for index in 0..5 {
            write(&format!("cache-{index}"));
            // 書込みでない文（読み専用と判定される文）でも集合は同じ cache から出る。
            db.execute_renderer("SELECT 1", &[], "all").expect("read");
        }
        db.execute_batch_tx_renderer_with_result(&[BatchStatement {
            sql: "UPDATE app_settings SET value = '2' WHERE key = 'cache-a'".into(),
            params: vec![],
            method: "run".into(),
        }])
        .expect("batch");
        assert_eq!(
            cache.rebuild_count(),
            after_first,
            "no rebuild while the main schema is unchanged"
        );

        // DDL（main の schema_version が変わる）。
        db.with_conn(|conn| {
            conn.execute_batch("CREATE TABLE cache_probe (id TEXT PRIMARY KEY, v INTEGER)")?;
            crate::write_clock::install_write_clock_in_tx(conn)
        })
        .expect("DDL and install");
        let start = clock_seq(&db, "*").expect("global key");
        db.execute_renderer("INSERT INTO cache_probe(id, v) VALUES ('x', 1)", &[], "run")
            .expect("the new table's trigger is accepted after the rebuild");
        assert_eq!(cache.rebuild_count(), after_first + 1);
        assert_eq!(clock_seq(&db, "*"), Some(start + 1));
        db.execute_renderer("INSERT INTO cache_probe(id, v) VALUES ('y', 1)", &[], "run")
            .expect("second write");
        assert_eq!(cache.rebuild_count(), after_first + 1);
    }

    /// 別の接続の DDL（schema_version の変化）も、次の書込みで拾う。
    #[test]
    fn clock_accessor_set_follows_ddl_from_another_connection() {
        let path =
            std::env::temp_dir().join(format!("grimodex-clock-cache-{}.db", uuid::Uuid::new_v4()));
        let db = Database::new(&path).expect("open");
        db.migrate().expect("migrate");
        db.execute_renderer(
            "INSERT INTO app_settings(key,value) VALUES ('a','1')",
            &[],
            "run",
        )
        .expect("renderer write");
        let first = db.clock_accessor_cache.rebuild_count();
        {
            let other = Connection::open(&path).expect("other connection");
            other
                .execute_batch("CREATE TABLE other_conn_table (id TEXT PRIMARY KEY)")
                .expect("ddl");
            for (_, sql) in grimodex_core::write_clock::expected_clock_triggers(&[
                "other_conn_table".to_string(),
            ])
            .into_iter()
            .filter(|(name, _)| name.contains("other_conn_table"))
            {
                other.execute_batch(&sql).expect("trigger");
            }
        }
        db.execute_renderer("INSERT INTO other_conn_table(id) VALUES ('x')", &[], "run")
            .expect("the other connection's table is accepted");
        assert_eq!(db.clock_accessor_cache.rebuild_count(), first + 1);
        drop(db);
        let _ = std::fs::remove_file(&path);
    }

    /// cache hit の費用（`schema_version` の読みだけ）と、再構築の費用の目安。
    /// `cargo test --release -p grimodex-db --lib clock_accessor_cache_cost -- --ignored --nocapture`
    #[test]
    #[ignore = "micro benchmark; run in release"]
    fn clock_accessor_cache_cost() {
        let db = d2a_seeded_db();
        let cache = ClockAccessorCache::default();
        let iterations = 2000u32;
        db.with_conn(|conn| {
            let first = cache.names(conn);
            assert!(first.len() > 400);
            let started = Instant::now();
            for _ in 0..iterations {
                assert!(!cache.names(conn).is_empty());
            }
            let hit = started.elapsed() / iterations;
            let started = Instant::now();
            for _ in 0..200 {
                build_clock_accessor_names(conn).expect("build");
            }
            let build = started.elapsed() / 200;
            eprintln!("clock accessor set: cache hit {hit:?}, rebuild {build:?}");
            assert!(
                hit.as_micros() < 50,
                "a cache hit must be microseconds: {hit:?}"
            );
            Ok(())
        })
        .expect("measure");
    }
}

#[cfg(test)]
#[path = "execute_envelope_tests.rs"]
mod envelope_tests;
