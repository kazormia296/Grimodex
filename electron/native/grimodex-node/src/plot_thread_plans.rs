//! 作者の予定だけを扱う。汎用 SQL やエージェントの書き込みには渡さない。
use crate::{from_wire, run_blocking, with_db_state, AppError, Backend};
use grimodex_db::agent_writes::RendererCanonicalWriteContext;
use grimodex_db::plot_threads::{plans, PlotThreadDeleteSnapshotPayload};
use grimodex_db::Database;
use napi::Result;
use napi_derive::napi;
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Write<T> {
    project_id: String,
    #[serde(flatten)]
    context: RendererCanonicalWriteContext,
    #[serde(flatten)]
    fields: T,
}

#[derive(Deserialize)]
struct Create {
    plan: plans::PlanInput,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Update {
    plan: plans::PlanInput,
    base_version: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delete {
    id: String,
    base_version: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Detach {
    #[serde(flatten)]
    attachment: plans::Attachment,
    attach_request_id: String,
}

#[derive(Deserialize)]
struct History {
    deletion: PlotThreadDeleteSnapshotPayload,
    plans: Value,
}

impl Backend {
    async fn author_plan_write<T: serde::de::DeserializeOwned + 'static>(
        &self,
        payload: Value,
        write: fn(&Database, &str, T, &RendererCanonicalWriteContext) -> anyhow::Result<Value>,
    ) -> Result<String> {
        let state = Arc::clone(&self.state);
        run_blocking(move || {
            let _operation = state
                .begin_workspace_operation()
                .map_err(AppError::Anyhow)?;
            let input: Write<T> = from_wire("payload", payload)?;
            with_db_state(&state.ws, |db| {
                let result = write(db, &input.project_id, input.fields, &input.context)?;
                Ok(serde_json::to_string(&result)?)
            })
        })
        .await
    }
}

#[napi]
impl Backend {
    #[napi]
    pub async fn plot_thread_plan_list(&self, project_id: String) -> Result<String> {
        let state = Arc::clone(&self.state);
        run_blocking(move || {
            with_db_state(&state.ws, |db| {
                Ok(serde_json::to_string(&plans::list(db, &project_id)?)?)
            })
        })
        .await
    }

    #[napi]
    pub async fn plot_thread_plan_create(&self, payload: Value) -> Result<String> {
        self.author_plan_write(payload, |db, project, input: Create, ctx| {
            plans::create(db, project, &input.plan, ctx)
        })
        .await
    }

    #[napi]
    pub async fn plot_thread_plan_update(&self, payload: Value) -> Result<String> {
        self.author_plan_write(payload, |db, project, input: Update, ctx| {
            plans::update(db, project, &input.plan, input.base_version, ctx)
        })
        .await
    }

    #[napi]
    pub async fn plot_thread_plan_delete(&self, payload: Value) -> Result<String> {
        self.author_plan_write(payload, |db, project, input: Delete, ctx| {
            plans::delete(db, project, &input.id, input.base_version, ctx)?;
            Ok(Value::Null)
        })
        .await
    }

    #[napi]
    pub async fn plot_thread_plan_attach(&self, payload: Value) -> Result<String> {
        self.author_plan_write(payload, |db, project, input: plans::Attachment, ctx| {
            plans::attach(db, project, &input, ctx)
        })
        .await
    }

    #[napi]
    pub async fn plot_thread_plan_detach(&self, payload: Value) -> Result<String> {
        self.author_plan_write(payload, |db, project, input: Detach, ctx| {
            plans::detach(
                db,
                project,
                &input.attachment,
                &input.attach_request_id,
                ctx,
            )
        })
        .await
    }

    #[napi]
    pub async fn plot_thread_plan_delete_snapshot(&self, payload: Value) -> Result<String> {
        self.author_plan_write(payload, |db, project, input: History, ctx| {
            input
                .deletion
                .apply_plan_history(db, project, input.plans, false, ctx)
        })
        .await
    }

    #[napi]
    pub async fn plot_thread_plan_restore_snapshot(&self, payload: Value) -> Result<String> {
        self.author_plan_write(payload, |db, project, input: History, ctx| {
            input
                .deletion
                .apply_plan_history(db, project, input.plans, true, ctx)
        })
        .await
    }
}
