//! 製品の書き手で保存・復元し、復元後の新しい履歴だけを再生する。
mod cases;
mod other_routes;

use super::*;
use crate::mastra_memory::{message_write_with_owner, resource_write, thread_write};
use crate::project_snapshots::{
    apply_project_snapshot_restore, build_canonical_restore_plan, create_project_snapshot,
    project_snapshot_restore_context, ApplyProjectSnapshotRestorePayload, CreateProjectSnapshotPayload,
    RestoreScope,
};
use crate::revision_writes::{
    create_revision, CreateRevisionRequest, RevisionEntityType, RevisionSnapshotType,
};
use NarrativeChangeOrigin::{Human, Redo, Undo};

const PROJECT: &str = "reach-project";
const ENTRY: &str = "codex-entry:reach";
// main は codeBlock の本文に mark を入れず、別の会話でも生値が一致する。
const CODE: &str = r#"{"type":"doc","content":[{"type":"codeBlock","attrs":{"language":null},"content":[{"type":"text","text":"ab","marks":[]}]}]}"#;
const EMPTY: &str = r#"{"type":"doc","content":[{"type":"paragraph"}]}"#;
const T1: &str = "2026-01-01T00:00:01.000Z";
const T2: &str = "2026-01-01T00:00:02.000Z";
const T3: &str = "2026-01-01T00:00:03.000Z";

struct Run<'a>(&'a Database);

struct Saved {
    id: String,
    root: Value,
    spans: Value,
}

impl<'a> Run<'a> {
    fn new(db: &'a Database) -> Self {
        Self::create(db).0
    }

    fn setup(db: &'a Database) -> Self {
        crate::domain_writes::project_create(db, serde_json::from_value(json!({
            "projectId":PROJECT, "requestId":"project", "sessionId":"sess", "eventUid":"start",
            "origin":"human", "title":"Test", "createdAt":T1, "updatedAt":T1
        })).unwrap()).unwrap();
        resource_write(db, serde_json::from_value(json!({
            "operation":"save", "id":"resource", "projectId":PROJECT
        })).unwrap()).unwrap();
        thread_write(db, serde_json::from_value(json!({
            "operation":"save", "thread":{"id":"thread", "resourceId":"resource", "createdAt":T1}
        })).unwrap()).unwrap();
        Self(db)
    }

    fn create(db: &'a Database) -> (Self, Value) {
        let run = Self::setup(db);
        let context = run.assistant("reach", T1);
        let receipt = renderer_codex_create_impl(db, serde_json::from_value(json!({
            "projectId":PROJECT, "sessionId":"sess", "requestId":context.request_id,
            "entryId":ENTRY, "typeSlug":"character", "name":"A", "surface":"in-app-agent",
            "sourceChatMessageId":"reach:message", "authorshipSpans":[]
        })).unwrap(), context).unwrap();
        (run, receipt)
    }

    fn assistant(&self, id: &str, time: &str) -> RendererCanonicalWriteContext {
        let context = renderer_agent_context(id, &format!("{id}:event"));
        let message_id = context
            .provenance
            .as_ref()
            .unwrap()
            .chat_message_id
            .as_deref()
            .unwrap();
        crate::mastra_memory::tests::start_memory_run(self.0, PROJECT, "thread", id);
        let saved = message_write_with_owner(
            self.0,
            serde_json::from_value(json!({
                "operation":"save", "runId":id, "turnId":"turn", "messages":[{
                    "id":message_id, "threadId":"thread", "role":"assistant", "createdAt":time,
                    "content":{"format":2, "content":id, "parts":[{"type":"text","text":id}]}
                }]
            }))
            .unwrap(),
            Some("owner"),
        )
        .unwrap();
        assert_eq!(saved["messages"][0]["id"], message_id);
        crate::agent_runs::finish_run_without_messages(
            self.0,
            id,
            "owner",
            0,
            crate::agent_runs::TerminalOutcome::Completed,
        )
        .unwrap();
        context
    }

    fn root(&self) -> Value {
        self.0.with_conn(|c| collect_codex_entry_snapshot(c, ENTRY)).unwrap()
    }

    fn version(&self) -> i64 {
        self.root()["version"].as_i64().unwrap()
    }

    fn spans(&self) -> Value {
        self.0.with_conn(|c| {
            let raw: String = c.query_row(
                "SELECT json_group_array(json_array(model,source,from_pos,to_pos,chat_msg_id,
                 trace_id,timestamp)) FROM (SELECT * FROM authorship_spans
                 WHERE codex_entry_id=?1 ORDER BY model,id)", [ENTRY], |r| r.get(0),
            )?;
            Ok(serde_json::from_str(&raw)?)
        }).unwrap()
    }

    fn save(&self, name: &str) -> Saved {
        let root = self.root();
        let content = root["content"].as_str().unwrap();
        let body = (content != "{}").then(|| create_revision(self.0, CreateRevisionRequest {
            project_id: PROJECT.into(), entity_type: RevisionEntityType::CodexEntry,
            entity_id: ENTRY.into(), content: content.into(), snapshot_type: RevisionSnapshotType::Manual,
        }).unwrap().id);
        let updated: String = self.0.with_conn(|c| Ok(c.query_row(
            "SELECT updated_at FROM codex_entries WHERE id=?1", [ENTRY], |r| r.get(0),
        )?)).unwrap();
        let row = json!({
            "snapshot_id":name, "entry_id":root["id"], "type":root["type"], "name":root["name"],
            "parent_id":root["parentId"], "aliases":root["aliases"], "excluded_aliases":root["excludedAliases"],
            "summary":root["summary"], "icon":root["icon"], "context_mode":root["contextMode"],
            "children_budget":root["childrenBudget"], "notes":root["notes"], "body_version_id":body,
            "created_at":root["createdAt"], "updated_at":updated
        });
        create_project_snapshot(self.0, CreateProjectSnapshotPayload {
            project_id: PROJECT.into(), snapshot_id: name.into(), name: name.into(), description: None,
            created_at: chrono::Utc::now().to_rfc3339(), tree_rows: vec![], snippet_rows: vec![],
            codex_rows: vec![serde_json::from_value(row).unwrap()], version_ids: body.into_iter().collect(),
        }).unwrap();
        Saved { id: name.into(), root, spans: self.spans() }
    }

    fn restore_scope(&self, target: &Saved, scope: RestoreScope) -> bool {
        let scopes = vec![scope];
        let context = project_snapshot_restore_context(
            self.0, PROJECT.into(), target.id.clone(), scopes.clone(),
        ).unwrap();
        assert!(context.structural);
        self.save(&format!("safety-{}", table_count(self.0, "project_snapshots")));
        let selected = scopes.iter().copied().collect();
        let plan = self.0.with_conn(|c| {
            build_canonical_restore_plan(c, PROJECT, &target.id, &selected)
        }).unwrap();
        let result = apply_project_snapshot_restore(self.0, ApplyProjectSnapshotRestorePayload {
            request_id: uuid::Uuid::new_v4().to_string(), session_id: "restore-window".into(),
            project_id: PROJECT.into(), snapshot_id: target.id.clone(), scopes, inserts: plan.inserts,
        }).unwrap();
        !result.no_op
    }

    fn restore(&self, target: &Saved) {
        let before = self.root();
        let spans_before = self.spans();
        let applied = self.restore_scope(target, RestoreScope::Codex);
        let root = self.root();
        // 内容か出典の印が変わる行の版は進み、変わらない行の版は同じ。
        let version = before["version"].as_i64().unwrap();
        let changed = ["content", "summary", "name"].iter().any(|field| before[*field] != target.root[*field])
            || spans_before != target.spans;
        if changed {
            assert!(applied);
            assert!(self.version() > version, "{} <= {version}", self.version());
        } else {
            assert_eq!(self.version(), version);
        }
        for field in ["id", "projectId", "content", "summary", "name"] {
            assert_eq!(root[field], target.root[field], "{field}");
        }
        assert_eq!(self.spans(), target.spans);
        // 今ある項目の会話への結び付きは、今の値のまま。
        assert_eq!(root["sourceChatMessageId"], before["sourceChatMessageId"]);
    }

    fn ai(&self, id: &str, time: &str, fields: Value) -> Value {
        let context = self.assistant(id, time);
        let provenance = context.provenance.as_ref().unwrap();
        let mut patch = json!({
            "projectId":PROJECT, "sessionId":"sess", "surface":"in-app-agent", "entryId":ENTRY,
            "baseVersion":self.version(), "chatMessageId":provenance.chat_message_id,
            "traceId":provenance.main_owned_provenance_id, "model":"test-model"
        });
        patch.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        let mut spans = vec![];
        let mut lanes = vec![];
        for lane in ["summary", "content"] {
            if let Some(raw) = fields[lane].as_str() {
                let text = if lane == "content" {
                    assert_eq!(raw, CODE);
                    "ab"
                } else {
                    raw
                };
                spans.push(json!({"fromPos":0, "toPos":text.encode_utf16().count(), "source":"ai",
                    "model":"test-model", "timestamp":time, "chatMsgId":provenance.chat_message_id,
                    "traceId":provenance.main_owned_provenance_id}));
                lanes.push(lane);
            }
        }
        patch["authorshipSpans"] = json!(spans);
        patch["authorshipSpanLanes"] = json!(lanes);
        renderer_codex_update_impl(self.0, serde_json::from_value(patch).unwrap(), context).unwrap()
    }

    fn replay(&self, receipt: &Value, direction: &str) {
        let id = receipt["undoJournalId"].as_str().unwrap();
        agent_undo_journal_impl(self.0, undo_payload(PROJECT, id, direction)).unwrap();
    }

    fn ui(&self, fields: Value, origin: NarrativeChangeOrigin, receipt: Option<&Value>) -> Value {
        let mut payload = json!({"projectId":PROJECT, "entryId":ENTRY, "sessionId":"sess",
            "surface":"manual", "baseVersion":self.version()});
        payload.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        renderer_codex_update_wire_impl(self.0, serde_json::from_value(payload).unwrap(),
            codex_history_renderer_context(self.0, origin, receipt)).unwrap()
    }

    fn edit(&self, fields: Value) -> Value {
        self.ui(fields, Human, None)
    }

    fn delete_undo(&self) -> Value {
        let before = self.root();
        let deleted = codex_history_renderer_delete(self.0, PROJECT, ENTRY, self.version(), Human, None).unwrap();
        assert_eq!(table_count(self.0, "codex_entries"), 0);
        assert_eq!(self.spans(), json!([]));
        let mut context = codex_history_renderer_context(self.0, Undo, Some(&deleted));
        context.context_mode = before["contextMode"].as_str().map(str::to_owned);
        context.children_budget = before["childrenBudget"].as_str().map(str::to_owned);
        renderer_codex_create_wire_impl(self.0, serde_json::from_value(json!({
            "projectId":PROJECT, "entryId":ENTRY, "sessionId":"sess", "requestId":context.request_id,
            "surface":"manual", "typeSlug":before["type"], "name":before["name"],
            "content":before["content"], "summary":before["summary"], "authorshipSpans":[],
            "sourceChatMessageId":before["sourceChatMessageId"]
        })).unwrap(), context).unwrap();
        let restored = self.root();
        for field in ["id", "name", "content", "summary"] {
            assert_eq!(restored[field], before[field], "{field}");
        }
        assert_eq!(self.version(), before["version"].as_i64().unwrap() + 1);
        deleted
    }
}
