//! 比較用。製品の書き込みを順に流し、版・生値・出典・履歴を両基点で観測する。
mod cases;

use super::*;
use crate::mastra_memory::{message_write, resource_write, thread_write};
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
// main の StarterKit は codeBlock の本文に mark を入れず、出典は別の行に書く。
const CODE: &str = r#"{"type":"doc","content":[{"type":"codeBlock","attrs":{"language":null},"content":[{"type":"text","text":"ab","marks":[]}]}]}"#;
const EMPTY: &str = r#"{"type":"doc","content":[{"type":"paragraph"}]}"#;
const T1: &str = "2026-01-01T00:00:01.000Z";
const T2: &str = "2026-01-01T00:00:02.000Z";
const T3: &str = "2026-01-01T00:00:03.000Z";

struct Run {
    db: Database,
    case: &'static str,
}

struct Saved {
    id: String,
    root: Value,
    spans: Value,
}

impl Run {
    fn new(case: &'static str) -> Self {
        let db = test_db();
        crate::domain_writes::project_create(&db, serde_json::from_value(json!({
            "projectId":PROJECT, "requestId":"project", "sessionId":"sess", "eventUid":"start",
            "origin":"human", "title":"Test", "createdAt":T1, "updatedAt":T1
        })).unwrap()).unwrap();
        resource_write(&db, serde_json::from_value(json!({
            "operation":"save", "id":"resource", "projectId":PROJECT
        })).unwrap()).unwrap();
        thread_write(&db, serde_json::from_value(json!({
            "operation":"save", "thread":{"id":"thread", "resourceId":"resource", "createdAt":T1}
        })).unwrap()).unwrap();
        let run = Self { db, case };
        let context = run.assistant("reach", T1);
        renderer_codex_create_impl(&run.db, serde_json::from_value(json!({
            "projectId":PROJECT, "sessionId":"sess", "requestId":context.request_id,
            "entryId":ENTRY, "typeSlug":"character", "name":"A", "surface":"in-app-agent",
            "sourceChatMessageId":"reach:message", "authorshipSpans":[]
        })).unwrap(), context).unwrap();
        run.show("create");
        run
    }

    fn assistant(&self, id: &str, time: &str) -> RendererCanonicalWriteContext {
        let context = renderer_agent_context(id, &format!("{id}:event"));
        let message_id = &context.provenance.as_ref().unwrap().chat_message_id;
        message_write(&self.db, serde_json::from_value(json!({
            "operation":"save", "messages":[{
                "id":message_id, "threadId":"thread", "role":"assistant", "createdAt":time,
                "content":{"format":2, "content":id, "parts":[{"type":"text","text":id}]}
            }]
        })).unwrap()).unwrap();
        context
    }

    fn root(&self) -> Value {
        self.db.with_conn(|c| collect_codex_entry_snapshot(c, ENTRY)).unwrap()
    }

    fn version(&self) -> i64 {
        self.root()["version"].as_i64().unwrap()
    }

    fn spans(&self) -> Value {
        self.db.with_conn(|c| {
            let raw: String = c.query_row(
                "SELECT json_group_array(json_array(model,source,from_pos,to_pos,chat_msg_id,
                 trace_id,timestamp,id)) FROM (SELECT * FROM authorship_spans
                 WHERE codex_entry_id=?1 ORDER BY model,id)", [ENTRY], |r| r.get(0),
            )?;
            Ok(serde_json::from_str(&raw)?)
        }).unwrap()
    }

    fn show(&self, op: &str) {
        let root = if table_count(&self.db, "codex_entries") == 0 { Value::Null } else { self.root() };
        let state = json!([root["id"], root["version"], root["name"], root["content"], root["summary"],
            self.spans(), codex_journal_tokens(&self.db, ENTRY)]);
        eprintln!("CASE {} {op} {state}", self.case);
    }

    fn tables(&self, names: &[&str]) -> Vec<Vec<Vec<rusqlite::types::Value>>> {
        self.db.with_conn(|c| {
            let mut all = Vec::new();
            for table in names {
                let mut stmt = c.prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))?;
                let count = stmt.column_count();
                let rows = stmt.query_map([], |r| {
                    (0..count).map(|i| r.get(i)).collect::<rusqlite::Result<Vec<_>>>()
                })?;
                all.push(rows.collect::<rusqlite::Result<Vec<_>>>()?);
            }
            Ok(all)
        }).unwrap()
    }

    fn save(&self, name: &str) -> Saved {
        let root = self.root();
        let content = root["content"].as_str().unwrap();
        let body = (content != "{}").then(|| create_revision(&self.db, CreateRevisionRequest {
            project_id: PROJECT.into(), entity_type: RevisionEntityType::CodexEntry,
            entity_id: ENTRY.into(), content: content.into(), snapshot_type: RevisionSnapshotType::Manual,
        }).unwrap().id);
        let updated: String = self.db.with_conn(|c| Ok(c.query_row(
            "SELECT updated_at FROM codex_entries WHERE id=?1", [ENTRY], |r| r.get(0),
        )?)).unwrap();
        let row = json!({
            "snapshot_id":name, "entry_id":root["id"], "type":root["type"], "name":root["name"],
            "parent_id":root["parentId"], "aliases":root["aliases"], "excluded_aliases":root["excludedAliases"],
            "summary":root["summary"], "icon":root["icon"], "context_mode":root["contextMode"],
            "children_budget":root["childrenBudget"], "notes":root["notes"], "body_version_id":body,
            "created_at":root["createdAt"], "updated_at":updated
        });
        create_project_snapshot(&self.db, CreateProjectSnapshotPayload {
            project_id: PROJECT.into(), snapshot_id: name.into(), name: name.into(), description: None,
            created_at: chrono::Utc::now().to_rfc3339(), tree_rows: vec![], snippet_rows: vec![],
            codex_rows: vec![serde_json::from_value(row).unwrap()], version_ids: body.into_iter().collect(),
        }).unwrap();
        self.show(&format!("save:{name}"));
        Saved { id: name.into(), root, spans: self.spans() }
    }

    fn restore(&self, target: &Saved) {
        let scopes = vec![RestoreScope::Codex];
        let context = project_snapshot_restore_context(
            &self.db, PROJECT.into(), target.id.clone(), scopes.clone(),
        ).unwrap();
        assert!(context.structural);
        let journal = self.tables(&["undo_journal"]);
        self.save(&format!("safety-{}", table_count(&self.db, "project_snapshots")));
        let selected = scopes.iter().copied().collect();
        let plan = self.db.with_conn(|c| {
            build_canonical_restore_plan(c, PROJECT, &target.id, &selected)
        }).unwrap();
        let result = apply_project_snapshot_restore(&self.db, ApplyProjectSnapshotRestorePayload {
            request_id: uuid::Uuid::new_v4().to_string(), session_id: "restore-window".into(),
            project_id: PROJECT.into(), snapshot_id: target.id.clone(), scopes, inserts: plan.inserts,
        }).unwrap();
        self.show(&format!("restore:{}:noop={}", target.id, result.no_op));
        let root = self.root();
        for field in ["id", "projectId", "content", "summary", "name"] {
            assert_eq!(root[field], target.root[field], "{field}");
        }
        assert_eq!(root["version"], 0);
        assert_eq!(self.spans(), target.spans);
        assert_eq!(self.tables(&["undo_journal"]), journal);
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
        if !lanes.is_empty() {
            patch["authorshipSpans"] = json!(spans);
            patch["authorshipSpanLanes"] = json!(lanes);
        }
        let result = renderer_codex_update_impl(&self.db, serde_json::from_value(patch).unwrap(), context).unwrap();
        self.show(id);
        result
    }

    fn ui(
        &self,
        version: i64,
        fields: Value,
        origin: NarrativeChangeOrigin,
        receipt: Option<&Value>,
    ) -> anyhow::Result<Value> {
        let mut payload = json!({"projectId":PROJECT, "entryId":ENTRY, "sessionId":"sess",
            "surface":"manual", "baseVersion":version});
        payload.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        renderer_codex_update_wire_impl(&self.db, serde_json::from_value(payload)?,
            codex_history_renderer_context(&self.db, origin, receipt))
    }

    fn edit(&self, fields: Value) -> Value {
        let result = self.ui(self.version(), fields, Human, None).unwrap();
        self.show("edit");
        result
    }

    fn delete_undo(&self) -> Value {
        let before = self.root();
        let deleted = codex_history_renderer_delete(&self.db, PROJECT, ENTRY, self.version(), Human, None).unwrap();
        self.show("delete");
        assert_eq!(table_count(&self.db, "codex_entries"), 0);
        assert_eq!(self.spans(), json!([]));
        let mut context = codex_history_renderer_context(&self.db, Undo, Some(&deleted));
        context.context_mode = before["contextMode"].as_str().map(str::to_owned);
        context.children_budget = before["childrenBudget"].as_str().map(str::to_owned);
        renderer_codex_create_wire_impl(&self.db, serde_json::from_value(json!({
            "projectId":PROJECT, "entryId":ENTRY, "sessionId":"sess", "requestId":context.request_id,
            "surface":"manual", "typeSlug":before["type"], "name":before["name"],
            "content":before["content"], "summary":before["summary"], "authorshipSpans":[],
            "sourceChatMessageId":before["sourceChatMessageId"]
        })).unwrap(), context).unwrap();
        self.show("undo-delete");
        let restored = self.root();
        for field in ["id", "name", "content", "summary"] {
            assert_eq!(restored[field], before[field], "{field}");
        }
        assert_eq!(self.version(), before["version"].as_i64().unwrap() + 1);
        deleted
    }
}
