//! Main-only memory and AgentRun commands capture the workspace instance at the JS call,
//! before napi-rs can enqueue a future on Tokio. A queued command holds no DB,
//! WAL lease or lifecycle participant, so Open, Restore and Shutdown can drain.
//! Once running, the normal workspace snapshot protects the SQL through return.

use std::future::Future;
use std::sync::Arc;

use grimodex_db::state::{active_workspace_snapshot, WorkspaceAuthority};
use grimodex_db::{AppError, AppResult, Database};
use napi::{Env, JsObject, Result};
use serde::{de::DeserializeOwned, Serialize};

use crate::{convert::from_wire, run_blocking, state::AppState};

pub(super) fn pending_memory_work<P, T>(
    state: &Arc<AppState>,
    decode: impl FnOnce() -> AppResult<P> + Send + 'static,
    operation: impl FnOnce(&WorkspaceAuthority, P) -> anyhow::Result<T> + Send + 'static,
) -> impl Future<Output = Result<String>> + Send + 'static
where
    P: Send + 'static,
    T: Serialize + Send + 'static,
{
    pending_workspace_work(state, decode, move |workspace, payload| {
        let value = operation(workspace, payload)?;
        Ok(serde_json::to_string(&value).map_err(anyhow::Error::from)?)
    })
}

pub(super) fn pending_workspace_work<P, T>(
    state: &Arc<AppState>,
    decode: impl FnOnce() -> AppResult<P> + Send + 'static,
    operation: impl FnOnce(&WorkspaceAuthority, P) -> AppResult<T> + Send + 'static,
) -> impl Future<Output = Result<T>> + Send + 'static
where
    P: Send + 'static,
    T: Send + 'static,
{
    let expected = state.ws.lifecycle_core().queued_workspace_instance();
    let state = Arc::clone(state);
    run_blocking(move || {
        // Keep wire validation (including integer normalization) and its error
        // precedence on the worker, even when admission found no workspace.
        let payload = decode()?;
        let snapshot = active_workspace_snapshot(&state.ws)?;
        if Some(snapshot.authority.identity()) != expected {
            return Err(AppError::WorkspaceSwitching);
        }
        operation(&snapshot.authority, payload)
    })
}

/// Pin the requested workspace at admission; serialize the final SQLite commit
/// with profile revocation. No policy lock is held while acquiring a DB lock.
pub(super) fn run_author_memory(
    env: Env,
    state: &Arc<AppState>,
    expected_path: String,
    project_id: String,
    decode: impl FnOnce() -> AppResult<grimodex_db::mastra_memory::author::Command> + Send + 'static,
) -> Result<JsObject> {
    let permit = state.profile_egress.begin_dispatch(None);
    let owner = Arc::clone(state);
    env.spawn_future(pending_memory_work(
        state,
        move || Ok((permit?, decode()?)),
        move |workspace, (permit, command)| {
            owner
                .profile_egress
                .reauthorize_dispatch(&permit, None, None)?;
            let path = std::path::Path::new(&expected_path);
            anyhow::ensure!(
                path.is_absolute()
                    && expected_path.trim() == expected_path
                    && path
                        .canonicalize()
                        .ok()
                        .zip(workspace.path().canonicalize().ok())
                        .is_some_and(|(expected, active)| expected == active),
                "AUTHOR_MEMORY_WORKSPACE_CHANGED"
            );
            grimodex_db::mastra_memory::author::execute(
                workspace.db(),
                &project_id,
                command,
                |tx| {
                    owner
                        .profile_egress
                        .with_authorized_dispatch(&permit, None, None, || Ok(tx.commit()?))
                },
            )
        },
    ))
}

pub(super) fn run_memory_operation<T>(
    env: Env,
    state: &Arc<AppState>,
    operation: impl FnOnce(&Database) -> anyhow::Result<T> + Send + 'static,
) -> Result<JsObject>
where
    T: Serialize + Send + 'static,
{
    env.spawn_future(pending_memory_work(
        state,
        || Ok(()),
        move |workspace, ()| operation(workspace.db()),
    ))
}

pub(super) fn run_memory_payload<P, T>(
    env: Env,
    state: &Arc<AppState>,
    payload: serde_json::Value,
    operation: impl FnOnce(&Database, P) -> anyhow::Result<T> + Send + 'static,
) -> Result<JsObject>
where
    P: DeserializeOwned + Send + 'static,
    T: Serialize + Send + 'static,
{
    env.spawn_future(pending_memory_work(
        state,
        move || from_wire("payload", payload),
        move |workspace, payload| operation(workspace.db(), payload),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Backend;
    use grimodex_db::{mastra_memory, state::active_database};
    use serde_json::json;
    use std::time::Duration;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn queued_memory_work_cannot_read_or_write_a_replacement_workspace() {
        let root =
            std::env::temp_dir().join(format!("grimodex-memory-scope-{}", uuid::Uuid::new_v4()));
        let backend = Arc::new(
            Backend::new(
                root.join("app-data").to_string_lossy().into_owned(),
                None,
                None,
            )
            .unwrap(),
        );
        let workspace_a = root.join("a");
        let workspace_b = root.join("b");
        backend
            .open_workspace(workspace_a.to_string_lossy().into_owned())
            .await
            .unwrap();

        // Construct the same futures handed to napi-rs but leave them queued
        // until a different Tokio worker has completed a real workspace Open.
        let read_indexes = || {
            pending_memory_work(
                &backend.state,
                || Ok(()),
                |workspace, ()| mastra_memory::vector_list_indexes(workspace.db()),
            )
        };
        let queued_read = read_indexes();
        let queued_write = pending_memory_work(
            &backend.state,
            || Ok(()),
            |workspace, ()| mastra_memory::vector_delete_index(workspace.db(), "private-index"),
        );
        // Under the parallel full run, a fresh-DB open took 10-13 s; run alone, the
        // database setup takes about 1.3 s. A 60 s bound still fails a real hang.
        let wait_limit = Duration::from_secs(60);
        let started = std::time::Instant::now();
        let opener = Arc::clone(&backend);
        let open = tokio::spawn(async move {
            opener
                .open_workspace(workspace_b.to_string_lossy().into_owned())
                .await
        });
        tokio::time::timeout(wait_limit, open)
            .await
            .unwrap_or_else(|_| {
                panic!(
                    "workspace B open did not finish within {wait_limit:?} (elapsed {:?})",
                    started.elapsed()
                )
            })
            .unwrap()
            .unwrap();
        let create_private_index = pending_memory_work(
            &backend.state,
            || Ok(()),
            |workspace, ()| mastra_memory::vector_create_index(workspace.db(), "private-index", 3),
        );
        create_private_index.await.unwrap();

        for result in [queued_read.await, queued_write.await] {
            assert_eq!(
                result.unwrap_err().reason,
                AppError::WorkspaceSwitching.to_string()
            );
        }
        let current: serde_json::Value =
            serde_json::from_str(&read_indexes().await.unwrap()).unwrap();
        assert_eq!(current, json!(["private-index"]));

        // A restore reuses the same path and workspace ID but replaces the
        // SQLite authority. It needs exclusive ownership of the DB and WAL.
        let backups = root.join("b/backups");
        std::fs::create_dir_all(&backups).unwrap();
        let filename = "grimodex-memory-scope.db";
        active_database(&backend.state.ws)
            .unwrap()
            .backup_to(&backups.join(filename))
            .unwrap();
        let before_restore = read_indexes();
        let restored: serde_json::Value = serde_json::from_str(
            &tokio::time::timeout(
                Duration::from_secs(10),
                backend.restore_backup(filename.into()),
            )
            .await
            .unwrap()
            .unwrap(),
        )
        .unwrap();
        assert_eq!(restored["status"], "restored");
        assert_eq!(
            before_restore.await.unwrap_err().reason,
            AppError::WorkspaceSwitching.to_string()
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&read_indexes().await.unwrap()).unwrap(),
            current
        );

        // A queued operation must not keep an old participant/SQLite/WAL
        // handle alive through a shutdown. Check the real terminal receipt
        // before letting that operation enter the worker.
        let at_shutdown = read_indexes();
        let closed: serde_json::Value = serde_json::from_str(
            &tokio::time::timeout(
                Duration::from_secs(10),
                backend.shutdown_workspace_lifecycle(),
            )
            .await
            .unwrap()
            .unwrap(),
        )
        .unwrap();
        assert_eq!(closed["status"], "closed");
        assert!(at_shutdown.await.is_err());
        drop(backend);
        std::fs::remove_dir_all(root).unwrap();
    }
}
