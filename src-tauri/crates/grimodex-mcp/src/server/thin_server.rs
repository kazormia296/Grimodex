use std::mem::ManuallyDrop;
use std::path::PathBuf;

use grimodex_db::workspace_lease::{try_acquire_shared, WorkspaceLease};
use rmcp::handler::server::tool::ToolCallContext;
use rmcp::model::{CallToolRequestParams, CallToolResponse, ServerConfig};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer};
use tokio::sync::OnceCell;

use super::{deny_unadmitted_call, GrimodexServer};
use crate::profile_gate::{self, AdmissionDenied, ProfilePaths};
use crate::reply_lease::ReplySlot;

#[derive(Debug)]
enum OpenFailure {
    MigrationBusy,
    LeaseIo,
    NoDatabaseFile,
    DatabaseUnavailable,
    NoProject,
    Other,
}

impl OpenFailure {
    fn into_error(self) -> ErrorData {
        tracing::error!("grimodex-mcp internal error: {self:?}");
        if crate::dev_entry_enabled() {
            // 仮の文
            crate::write_fixed_stderr_line("grimodex-mcp: could not open the work");
        }
        let message = match self {
            Self::MigrationBusy => "Grimodex is running maintenance on this work (migration, restore or recovery). Try again after it finishes.",
            Self::LeaseIo => "Grimodex could not check the state of this work. Try again later.",
            Self::NoDatabaseFile => "Grimodex could not find the data for this work.",
            Self::DatabaseUnavailable => "Grimodex could not open the database for this work. Restart Grimodex and try again.",
            Self::NoProject => "This work has no project. Create one in Grimodex.",
            Self::Other => "Grimodex could not open this work. Check Grimodex.",
        };
        ErrorData::internal_error(message, None)
    }
}

pub(crate) struct ThinServer {
    profile_paths: Option<ProfilePaths>,
    workspace: PathBuf,
    project: Option<String>,
    all_projects: bool,
    readonly: bool,
    license_file: Option<PathBuf>,
    opened: OnceCell<(GrimodexServer, ManuallyDrop<WorkspaceLease>)>,
    #[cfg(test)]
    before_handoff: Option<Box<dyn Fn() + Send + Sync>>,
}

impl ThinServer {
    pub(crate) fn new(
        profile_paths: Option<ProfilePaths>,
        workspace: PathBuf,
        project: Option<String>,
        all_projects: bool,
        readonly: bool,
        license_file: Option<PathBuf>,
    ) -> Self {
        Self {
            profile_paths,
            workspace,
            project,
            all_projects,
            readonly,
            license_file,
            opened: OnceCell::new(),
            #[cfg(test)]
            before_handoff: None,
        }
    }

    fn open(&self) -> Result<(GrimodexServer, ManuallyDrop<WorkspaceLease>), OpenFailure> {
        // Keep in sync with grimodex_db::workspace_lease::LOCK_FILE_NAME.
        const LOCK_FILE_NAME: &str = ".grimodex-workspace.lock";
        let path = self.workspace.join("grimodex.db");
        // Avoid creating a missing work, but let the lease report existing lock state.
        if !path.exists()
            && self
                .workspace
                .join(LOCK_FILE_NAME)
                .symlink_metadata()
                .is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound)
        {
            return Err(OpenFailure::NoDatabaseFile);
        }
        let workspace_lease =
            try_acquire_shared(&self.workspace).map_err(|error| match error.code() {
                "WORKSPACE_MIGRATION_BUSY" => OpenFailure::MigrationBusy,
                "WORKSPACE_LEASE_IO" => OpenFailure::LeaseIo,
                _ => OpenFailure::Other,
            })?;
        // Recheck under the lease because open_connection can create a missing DB.
        if !path.exists() {
            return Err(OpenFailure::NoDatabaseFile);
        }
        let (conn, readonly, forced_readonly) = crate::open_connection(&path, self.readonly)
            .map_err(|_| OpenFailure::DatabaseUnavailable)?;
        let project = match self.project.clone() {
            Some(id) => id,
            None => crate::db::get_first_project_id(&conn).map_err(|error| {
                let cause = error.downcast_ref::<rusqlite::Error>();
                match cause {
                    Some(rusqlite::Error::QueryReturnedNoRows) => OpenFailure::NoProject,
                    _ => OpenFailure::Other,
                }
            })?,
        };
        let policy =
            crate::startup_policy_snapshot(&conn, &project).map_err(|_| OpenFailure::Other)?;
        let server = GrimodexServer::new_with_license_file(
            conn,
            project,
            self.all_projects,
            readonly,
            uuid::Uuid::new_v4().to_string(),
            policy,
            self.license_file.clone(),
        );
        if forced_readonly && crate::dev_entry_enabled() {
            // 仮の文。作品を開けた後にだけ出す。
            crate::write_fixed_stderr_line("grimodex-mcp: this work is open read-only");
        }
        // Only a successful open commits the workspace hold to the process lifetime.
        Ok((server, ManuallyDrop::new(workspace_lease)))
    }
}

#[rmcp::tool_handler(router = GrimodexServer::tool_router())]
impl rmcp::ServerHandler for ThinServer {
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let lease = match profile_gate::admit(self.profile_paths.as_ref()) {
            Ok(lease) => lease,
            Err(denied) => {
                if let AdmissionDenied::Profile(reason) = denied {
                    tracing::debug!(?reason, "MCP profile state denied admission");
                }
                return deny_unadmitted_call().map(CallToolResponse::from);
            }
        };
        let slot = context.extensions.get::<ReplySlot>().cloned();
        if let Some(slot) = &slot {
            slot.mark_executed();
        }
        let result = match self.opened.get_or_try_init(|| async { self.open() }).await {
            Ok((server, _)) => {
                let call = ToolCallContext::new(server, request, context);
                GrimodexServer::tool_router().call(call).await
            }
            Err(reason) => Err(reason.into_error()),
        };
        #[cfg(test)]
        if let Some(hook) = &self.before_handoff {
            hook();
        }
        if let Some(slot) = slot {
            slot.finish(lease);
        }
        result
    }

    fn get_info(&self) -> ServerConfig {
        GrimodexServer::server_config()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reply_lease::tests::{busy, Wire};
    use crate::server::tool_route_tests::{profile_paths, test_database};
    use grimodex_db::migration_supervisor::{open_or_migrate_workspace_db, WorkspaceOpenDbOutcome};
    use grimodex_db::profile_lease::try_acquire_exclusive;
    use serde_json::{json, Value};
    use std::path::Path;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use tokio::io::AsyncReadExt;

    fn fixture() -> (PathBuf, ThinServer) {
        let (root, path) = test_database();
        std::fs::rename(path, root.join("grimodex.db")).unwrap();
        let paths = profile_paths(&root, "client");
        let server = ThinServer::new(
            Some(paths),
            root.clone(),
            Some("p1".into()),
            false,
            false,
            None,
        );
        (root, server)
    }

    #[test]
    fn open_does_not_create_a_missing_workspace() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&root).unwrap();
        let workspace = root.join("missing");
        let server = ThinServer::new(None, workspace.clone(), None, false, false, None);
        assert!(matches!(server.open(), Err(OpenFailure::NoDatabaseFile)));
        assert!(!workspace.exists());

        assert!(matches!(
            open_or_migrate_workspace_db(&workspace).unwrap(),
            WorkspaceOpenDbOutcome::Ready { from_schema: 0, .. }
        ));
        let maintenance =
            grimodex_db::workspace_lease::acquire_exclusive_for_migration(&workspace).unwrap();
        assert!(matches!(server.open(), Err(OpenFailure::MigrationBusy)));
        drop(maintenance);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn open_leaves_a_directory_without_a_database_empty() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&root).unwrap();
        let server = ThinServer::new(None, root.clone(), None, false, false, None);
        assert!(matches!(server.open(), Err(OpenFailure::NoDatabaseFile)));
        assert!(std::fs::read_dir(&root).unwrap().next().is_none());
        std::fs::remove_dir(root).unwrap();
    }

    #[tokio::test]
    async fn tool_outcomes_hold_the_profile_until_written() {
        let (root, server) = fixture();
        let profile = root.join("client");
        let mut wire = Wire::start(server);
        wire.initialize().await;
        for (id, name, args) in [
            (1, "get_project", json!({})),
            (2, "read_scene", json!({})),
            (3, "read_scene", json!({"scene_id":7})),
        ] {
            wire.call(id, name, args).await;
            wire.started().await;
            busy(&profile);
            let reply = wire.reply().await;
            assert_eq!(reply["id"], id);
            match id {
                1 => assert!(reply["result"].to_string().contains("Novel"), "{reply}"),
                2 => assert_eq!(
                    reply["error"]["message"],
                    "Provide either scene_id or title"
                ),
                _ => assert_eq!(reply["result"]["isError"], true),
            }
            try_acquire_exclusive(&profile).unwrap();
        }
        wire.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    fn probe(profile: &Path) {
        std::thread::scope(|scope| scope.spawn(|| busy(profile)).join().unwrap());
    }

    #[tokio::test]
    async fn write_holds_the_profile_at_handoff_and_at_the_frame_boundary() {
        let (root, mut server) = fixture();
        let profile = root.join("client");
        let handoff = Arc::new(AtomicBool::new(false));
        let observed = handoff.clone();
        let path = profile.clone();
        server.before_handoff = Some(Box::new(move || {
            probe(&path);
            observed.store(true, Ordering::SeqCst);
        }));
        let mut wire = Wire::with_capacity(server, 1);
        wire.initialize().await;
        let exclusive = try_acquire_exclusive(&profile).unwrap();
        wire.call(
            1,
            "create_snippet",
            json!({"request_id":"first","title":"first"}),
        )
        .await;
        assert_eq!(wire.reply().await["error"]["code"], -32602);
        drop(exclusive);
        assert!(!handoff.load(Ordering::SeqCst));
        wire.call(
            2,
            "create_snippet",
            json!({"request_id":"second","title":"second"}),
        )
        .await;
        // A one-byte pipe on the current thread pauses the writer before the newline.
        let mut body = Vec::new();
        let reply: Value = loop {
            let byte = wire.output.read_u8().await.unwrap();
            assert_ne!(byte, b'\n');
            body.push(byte);
            if byte == b'}' {
                if let Ok(reply) = serde_json::from_slice(&body) {
                    break reply;
                }
            }
        };
        probe(&profile);
        assert!(handoff.load(Ordering::SeqCst));
        assert!(reply["result"].to_string().contains("second"), "{reply}");
        assert_eq!(wire.output.read_u8().await.unwrap(), b'\n');
        try_acquire_exclusive(&profile).unwrap();
        let conn = rusqlite::Connection::open(root.join("grimodex.db")).unwrap();
        for (title, expected) in [("first", 0), ("second", 1)] {
            let rows: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM snippets WHERE title=?1",
                    [title],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(rows, expected);
        }
        drop(conn);
        wire.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }
}
