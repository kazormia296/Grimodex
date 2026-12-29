//! get_project, get_project_stats, list_projects, select_project tools.

use rmcp::model::CallToolResult;
use rmcp::ErrorData;
use serde::Deserialize;

use crate::db;
use crate::server::{internal_err, GrimodexServer, AI_POLICY_OFF_DENIAL};

pub async fn get_project(server: &GrimodexServer) -> Result<CallToolResult, ErrorData> {
    let pid = server.project_id();
    let conn = server.conn.lock().map_err(internal_err)?;
    let project = db::get_project(&conn, &pid).map_err(internal_err)?;
    let json = serde_json::to_string_pretty(&project).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

pub async fn get_project_stats(server: &GrimodexServer) -> Result<CallToolResult, ErrorData> {
    let pid = server.project_id();
    let conn = server.conn.lock().map_err(internal_err)?;
    let stats = db::get_project_stats(&conn, &pid).map_err(internal_err)?;
    let json = serde_json::to_string_pretty(&stats).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

/// List projects. In pinned mode (default) returns only the bound project so
/// it never leaks other projects' ids/titles across the pin boundary (XPROJ).
/// With --all-projects, enumerates the whole workspace.
pub async fn list_projects(server: &GrimodexServer) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;
    let mut summaries = if server.all_projects {
        db::list_all_projects(&conn).map_err(internal_err)?
    } else {
        let pid = server.project_id();
        match db::fetch_project_title(&conn, &pid).map_err(internal_err)? {
            Some(title) => vec![db::ProjectSummary { id: pid, title }],
            None => vec![],
        }
    };
    summaries.retain(|project| {
        match grimodex_core::policy::load_policy(&conn, &project.id) {
            Ok(policy) => {
                let toggles = policy.toggles;
                !(policy.state == grimodex_core::policy::AiPolicyState::Valid
                    && !toggles.chat
                    && !toggles.body_write
                    && !toggles.analysis
                    && !toggles.structure_write
                    && !toggles.knowledge_write)
            }
            Err(grimodex_core::policy::PolicyLoadError::ProjectNotFound) => false,
            Err(error) => {
                tracing::error!("failed to load project policy for MCP listing: {error}");
                false
            }
        }
    });
    let json = serde_json::to_string_pretty(&summaries).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct SelectProjectParams {
    /// The project id to switch to. Must exist in this workspace.
    pub project_id: String,
}

/// Switch the active project. Rejected in pinned mode (the single enforcement
/// point for the per-connection scope guarantee). In --all-projects mode the
/// target id is validated against the `projects` table before switching.
pub async fn select_project(
    server: &GrimodexServer,
    params: SelectProjectParams,
) -> Result<CallToolResult, ErrorData> {
    if !server.all_projects {
        return Err(ErrorData::invalid_params(
            format!(
                "server is pinned to a single project ({}); start it with --all-projects to enable switching",
                server.project_id()
            ),
            None,
        ));
    }
    let conn = server.conn.lock().map_err(internal_err)?;
    let title = db::fetch_project_title(&conn, &params.project_id)
        .map_err(internal_err)?
        .ok_or_else(|| {
            ErrorData::invalid_params(format!("no such project: {}", params.project_id), None)
        })?;
    let policy = grimodex_core::policy::load_policy(&conn, &params.project_id)
        .map_err(internal_err)?;
    let toggles = policy.toggles;
    if policy.state == grimodex_core::policy::AiPolicyState::Valid
        && !toggles.chat
        && !toggles.body_write
        && !toggles.analysis
        && !toggles.structure_write
        && !toggles.knowledge_write
    {
        return Err(ErrorData::invalid_params(AI_POLICY_OFF_DENIAL, None));
    }
    drop(conn);
    server.set_current_project(params.project_id.clone());
    let body = serde_json::json!({ "selected": params.project_id, "title": title });
    let json = serde_json::to_string_pretty(&body).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::GrimodexServer;
    use rusqlite::Connection;

    /// Two-project in-memory DB + a server. `select_project`/`list_projects`
    /// only touch the `projects` table, so a minimal schema suffices.
    fn make_server(all_projects: bool) -> GrimodexServer {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                ai_policy TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO projects (id, title) VALUES ('p1', 'Novel A');
            INSERT INTO projects (id, title) VALUES ('p2', 'Novel B');",
        )
        .unwrap();
        let policy = grimodex_core::policy::load_policy(&conn, "p1")
            .unwrap()
            .toggles;
        GrimodexServer::new(
            conn,
            "p1".to_string(),
            all_projects,
            true,
            "sess".to_string(),
            policy,
        )
    }

    #[tokio::test]
    async fn list_projects_excludes_projects_with_ai_policy_off() {
        let conn = Connection::open_in_memory().expect("open in-memory DB");
        conn.execute_batch(
            "CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                ai_policy TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            INSERT INTO projects (id, title, ai_policy) VALUES
                ('p1', 'Allowed', '{\"preset\":\"full\",\"toggles\":{\"chat\":true,\"bodyWrite\":true,\"analysis\":true}}'),
                ('p2', 'Disabled', '{\"preset\":\"off\",\"toggles\":{\"chat\":false,\"bodyWrite\":false,\"analysis\":false}}');",
        )
        .expect("seed projects");
        let policy = grimodex_core::policy::load_policy(&conn, "p1")
            .expect("load policy")
            .toggles;
        let server = GrimodexServer::new(
            conn,
            "p1".to_string(),
            true,
            false,
            "sess".to_string(),
            policy,
        );
        let result = list_projects(&server).await.expect("list projects");
        let text = match &result.content[0] {
            rmcp::model::ContentBlock::Text(text) => &text.text,
            _ => panic!("expected text result"),
        };
        let summaries: Vec<db::ProjectSummary> =
            serde_json::from_str(text).expect("project summary JSON");
        assert_eq!(summaries.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["p1"]);
    }

    // The single security guarantee: pinned mode refuses to switch projects,
    // so the per-connection scope stays fixed (XPROJ defense not regressed).
    #[tokio::test]
    async fn select_project_rejected_when_pinned() {
        let server = make_server(false);
        let res = select_project(
            &server,
            SelectProjectParams {
                project_id: "p2".to_string(),
            },
        )
        .await;
        assert!(res.is_err());
        assert_eq!(server.project_id(), "p1"); // current unchanged
    }

    #[tokio::test]
    async fn select_project_switches_in_all_projects_mode() {
        let server = make_server(true);
        let res = select_project(
            &server,
            SelectProjectParams {
                project_id: "p2".to_string(),
            },
        )
        .await;
        assert!(res.is_ok());
        assert_eq!(server.project_id(), "p2");
    }

    #[tokio::test]
    async fn select_project_unknown_id_rejected() {
        let server = make_server(true);
        let res = select_project(
            &server,
            SelectProjectParams {
                project_id: "ghost".to_string(),
            },
        )
        .await;
        assert!(res.is_err());
        assert_eq!(server.project_id(), "p1"); // unchanged on invalid target
    }
}
