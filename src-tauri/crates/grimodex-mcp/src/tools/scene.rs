//! read_scene, read_scenes_batch tools.

use rmcp::model::CallToolResult;
use rmcp::ErrorData;
use schemars;
use serde::{Deserialize, Serialize};

use rusqlite::Connection;

use crate::db::{self, TreeFilter, TreeNode};
use crate::mention_names::MentionNames;
use crate::server::{internal_err, GrimodexServer};

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ReadSceneParams {
    /// Scene ID (UUID). Takes priority over title.
    pub scene_id: Option<String>,
    /// Partial title match (LIKE search). Used when scene_id is not provided.
    pub title: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ReadScenesBatchParams {
    /// List of scene IDs to read (max 50).
    pub scene_ids: Option<Vec<String>>,
    /// Read all scenes under this parent folder ID.
    pub parent_id: Option<String>,
    /// Filter by status ("outline", "draft", "complete", "revision", "final").
    pub status: Option<String>,
}

#[derive(Debug, Serialize)]
struct SceneResult {
    id: String,
    title: String,
    synopsis: Option<String>,
    status: Option<String>,
    parent_id: Option<String>,
    sort_order: String,
    created_at: String,
    updated_at: String,
    content: String,
}

/// 場面の本文を、言及を今の名前にした Markdown で読む。名前は全部の場面の分をまとめて引く。
fn load_scenes(conn: &Connection, project_id: &str, nodes: &[TreeNode]) -> Vec<SceneResult> {
    let bodies: Vec<String> = nodes
        .iter()
        .map(|node| db::get_scene_content(conn, &node.project_id, &node.id).unwrap_or_default())
        .collect();
    let texts: Vec<&str> = bodies.iter().map(String::as_str).collect();
    let names = MentionNames::load(conn, project_id, &texts);
    nodes
        .iter()
        .zip(bodies)
        .map(|(node, body)| SceneResult {
            id: node.id.clone(),
            title: node.title.clone(),
            synopsis: node.synopsis.clone(),
            status: node.status.clone(),
            parent_id: node.parent_id.clone(),
            sort_order: node.sort_order.clone(),
            created_at: node.created_at.clone(),
            updated_at: node.updated_at.clone(),
            content: names.body_markdown(body),
        })
        .collect()
}

pub async fn read_scene(
    server: &GrimodexServer,
    params: ReadSceneParams,
) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;

    let nodes: Vec<TreeNode> = if let Some(id) = &params.scene_id {
        vec![db::get_scene_meta(&conn, &server.project_id(), id).map_err(internal_err)?]
    } else if let Some(title) = &params.title {
        db::find_scene_by_title(&conn, &server.project_id(), title).map_err(internal_err)?
    } else {
        return Err(ErrorData::invalid_params(
            "Provide either scene_id or title",
            None,
        ));
    };

    let results = load_scenes(&conn, &server.project_id(), &nodes);
    drop(conn);

    let json = serde_json::to_string_pretty(&results).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

pub async fn read_scenes_batch(
    server: &GrimodexServer,
    params: ReadScenesBatchParams,
) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;

    let nodes: Vec<TreeNode> = if let Some(ids) = &params.scene_ids {
        let ids: Vec<String> = ids.iter().take(50).cloned().collect();
        ids.iter()
            .filter_map(|id| db::get_scene_meta(&conn, &server.project_id(), id).ok())
            .collect()
    } else {
        let filter = TreeFilter {
            node_type: Some("scene".to_string()),
            status: params.status.clone(),
        };
        let mut all =
            db::list_tree_nodes(&conn, &server.project_id(), &filter).map_err(internal_err)?;
        if let Some(pid) = &params.parent_id {
            all.retain(|n| n.parent_id.as_deref() == Some(pid.as_str()));
        }
        all.truncate(50);
        all
    };

    let results = load_scenes(&conn, &server.project_id(), &nodes);
    drop(conn);

    let json = serde_json::to_string_pretty(&results).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ProposeSceneBodyParams {
    /// Target scene UUID.
    pub scene_id: String,
    /// Plain-text prose to stage for user accept/reject in the app.
    pub text: String,
    /// "append" (default, end of scene) or "insert" (mid-scene; requires
    /// anchor_text to be applied headlessly).
    pub mode: Option<String>,
    /// For mode="insert": a UNIQUE substring of an existing block in the scene
    /// (read it via read_scene). Copy it exactly as read, including names and
    /// any "@" before them. The prose is inserted before/after the block
    /// containing it. If it matches zero or multiple blocks, the proposal is
    /// left for manual review instead of guessing. Without it, an "insert"
    /// proposal can only be placed by a human in the app (no headless cursor).
    pub anchor_text: Option<String>,
    /// "after" (default) or "before" the anchored block.
    pub anchor_position: Option<String>,
}

#[derive(Debug, Serialize)]
struct ProposeSceneBodyResult {
    staging_id: String,
    scene_id: String,
    status: String,
}

fn is_file_backed_scene(source_uri: Option<&str>) -> bool {
    match source_uri {
        None => false,
        Some(uri) if uri.ends_with("/.mount") => false,
        Some(_) => true,
    }
}

/// Stage plain-text body prose for accept/reject in the app (bodyWrite gate).
pub async fn propose_scene_body(
    server: &GrimodexServer,
    params: ProposeSceneBodyParams,
) -> Result<CallToolResult, ErrorData> {
    if server.readonly {
        return Err(ErrorData::invalid_params(
            "Server is running in readonly mode; write tools are disabled",
            None,
        ));
    }
    server.ensure_license_allows_write()?;
    let policy = server.reload_policy()?;
    if !policy.body_write {
        return Err(ErrorData::invalid_params(
            "bodyWrite policy is off for this project",
            None,
        ));
    }

    let text = params.text.trim();
    if text.is_empty() {
        return Err(ErrorData::invalid_params("text is required", None));
    }
    // Cap staged prose at the same 1 MB limit codex/snippet content uses. With
    // headless auto-apply on, this row is drained and written into the scene
    // body unattended, so an unbounded MCP-supplied string would otherwise
    // bloat the scene + change-event/timelapse chain with no guard.
    crate::sanitize::validate_content_size(text)
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;

    let mode = match params.mode.as_deref() {
        Some("insert") => "insert",
        _ => "append",
    };

    let anchor_text = params
        .anchor_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let anchor_position = match params.anchor_position.as_deref() {
        Some("before") => "before",
        _ => "after",
    };

    let staging_id = uuid::Uuid::new_v4().to_string();
    let event_uid = uuid::Uuid::new_v4().to_string();
    let timestamp = chrono::Utc::now().timestamp_millis();
    let now = chrono::Utc::now().to_rfc3339();

    let conn = server.conn.lock().map_err(internal_err)?;

    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(internal_err)?;
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(internal_err)?;

    let result = (|| -> Result<ProposeSceneBodyResult, ErrorData> {
        let (base_version, source_uri): (i64, Option<String>) = conn
            .query_row(
                "SELECT version, source_uri FROM tree_nodes
                 WHERE id = ?1 AND project_id = ?2 AND node_type = 'scene'",
                rusqlite::params![params.scene_id, server.project_id()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|_| ErrorData::invalid_params("scene not found in project", None))?;

        if is_file_backed_scene(source_uri.as_deref()) {
            return Err(ErrorData::invalid_params(
                "file-backed scenes are excluded from headless prose staging (v1)",
                None,
            ));
        }

        let content_json = match anchor_text {
            Some(at) => serde_json::json!({
                "mode": mode,
                "text": text,
                "anchorText": at,
                "anchorPosition": anchor_position,
            }),
            None => serde_json::json!({
                "mode": mode,
                "text": text,
            }),
        };

        conn.execute(
            "INSERT INTO prose_staging
             (id, project_id, scene_id, proposed_content, base_version, status,
              source_surface, source_session_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'proposed', 'mcp', ?6, ?7, ?7)",
            rusqlite::params![
                staging_id,
                server.project_id(),
                params.scene_id,
                content_json.to_string(),
                base_version,
                server.session_id,
                now,
            ],
        )
        .map_err(internal_err)?;

        let change_payload = serde_json::json!({
            "stagingId": staging_id,
            "sceneId": params.scene_id,
            "mode": mode,
            "preview": text.chars().take(200).collect::<String>(),
        });

        grimodex_core::change_events::append_change_events_in_tx(
            &conn,
            &server.project_id(),
            &server.session_id,
            &[grimodex_core::change_events::AppendChangeEvent {
                event_uid: event_uid.clone(),
                scene_id: Some(params.scene_id.clone()),
                domain: "prose".to_string(),
                op_type: "prose.propose".to_string(),
                entity_type: Some("prose_staging".to_string()),
                entity_id: Some(staging_id.clone()),
                payload: change_payload.to_string(),
                timestamp,
            }],
        )
        .map_err(internal_err)?;

        Ok(ProposeSceneBodyResult {
            staging_id: staging_id.clone(),
            scene_id: params.scene_id.clone(),
            status: "proposed".to_string(),
        })
    })();

    match result {
        Ok(res) => {
            grimodex_core::commit_or_rollback(&conn).map_err(internal_err)?;
            let json = serde_json::to_string_pretty(&res).map_err(internal_err)?;
            Ok(CallToolResult::success(vec![
                rmcp::model::ContentBlock::text(json),
            ]))
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tests::make_simple_db;
    use crate::server::GrimodexServer;

    /// Same contract snapshot the in-app mirror (agent_writes.rs) asserts.
    const PROSE_FIXTURE: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../src/features/agent-writes/parity/proseStaging.fixture.json"
    ));

    fn make_writable_server(ai_policy: Option<&str>) -> GrimodexServer {
        let conn = make_simple_db();
        conn.execute(
            "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
            rusqlite::params![ai_policy],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES ('s1', 'p1', 'scene', 'Scene')",
            [],
        )
        .unwrap();
        let policy = grimodex_core::policy::load_policy(&conn, "p1")
            .unwrap()
            .toggles;
        GrimodexServer::new(
            conn,
            "p1".to_string(),
            false,
            false,
            "sess-mcp".to_string(),
            policy,
        )
    }

    #[tokio::test]
    async fn read_scene_includes_task_text_and_prose_next_to_an_image() {
        let server = make_writable_server(None);
        let doc = serde_json::json!({"type":"doc", "content":[
            {"type":"taskList", "content":[
                {"type":"taskItem", "attrs":{"checked":true}, "content":[
                    {"type":"paragraph", "content":[{"type":"text", "text":"原稿"}]}
                ]}
            ]},
            {"type":"paragraph", "content":[
                {"type":"image", "attrs":{"src":"page.png"}}, {"type":"text", "text":"挿絵"}
            ]}
        ]});
        server
            .conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE tree_nodes SET content=?1 WHERE id='s1'",
                [doc.to_string()],
            )
            .unwrap();
        let result = read_scene(
            &server,
            ReadSceneParams {
                scene_id: Some("s1".into()),
                title: None,
            },
        )
        .await
        .unwrap();
        let value = serde_json::to_value(result).unwrap();
        let scenes: serde_json::Value =
            serde_json::from_str(value["content"][0]["text"].as_str().unwrap()).unwrap();
        let body = scenes[0]["content"].as_str().unwrap();
        assert!(body.contains("原稿") && body.contains("挿絵"), "{body}");
    }

    fn mention_doc(ids: &[(&str, &str)]) -> String {
        let mut inline = vec![serde_json::json!({"type":"text","text":"前"})];
        inline.extend(ids.iter().map(|(id, kind)| {
            serde_json::json!({"type":"mention","attrs":{"id":id,"kind":kind,"label":"旧名"}})
        }));
        inline.push(serde_json::json!({"type":"text","text":"後"}));
        serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":inline}]})
            .to_string()
    }

    fn seed_mention_targets(server: &GrimodexServer) {
        server
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO codex_types (id, project_id, slug, label)
                 VALUES ('c', 'p1', 'character', 'Character');
                 INSERT INTO codex_entries (id, project_id, name, type, context_mode) VALUES
                    ('shown', 'p1', '今の名', 'character', 'mentioned'),
                    ('hid', 'p1', '秘密', 'character', 'hidden');
                 INSERT INTO tree_nodes (id, project_id, node_type, title)
                 VALUES ('s2', 'p1', 'scene', '今の場面');",
            )
            .unwrap();
    }

    fn scene_bodies(result: CallToolResult) -> Vec<String> {
        let value = serde_json::to_value(result).unwrap();
        let scenes: Vec<serde_json::Value> =
            serde_json::from_str(value["content"][0]["text"].as_str().unwrap()).unwrap();
        scenes
            .iter()
            .map(|scene| scene["content"].as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn scene_bodies_read_mentions_as_current_names() {
        let server = make_writable_server(None);
        seed_mention_targets(&server);
        {
            let conn = server.conn.lock().unwrap();
            for (id, doc) in [
                ("s1", mention_doc(&[("shown", "codex"), ("hid", "codex")])),
                ("s2", mention_doc(&[("s2", "scene"), ("gone", "codex")])),
            ] {
                conn.execute(
                    "UPDATE tree_nodes SET content = ?1 WHERE id = ?2",
                    [doc.as_str(), id],
                )
                .unwrap();
            }
        }
        let one = read_scene(
            &server,
            ReadSceneParams {
                scene_id: Some("s1".into()),
                title: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(scene_bodies(one), ["前@今の名後"]);
        let batch = read_scenes_batch(
            &server,
            ReadScenesBatchParams {
                scene_ids: Some(vec!["s1".into(), "s2".into()]),
                parent_id: None,
                status: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(scene_bodies(batch), ["前@今の名後", "前@今の場面後"]);
    }

    #[tokio::test]
    async fn html_body_tools_only_show_current_visible_names() {
        use crate::tools::context::{get_writing_context, GetWritingContextParams};

        let server = make_writable_server(None);
        seed_mention_targets(&server);
        let html: String = ["shown", "hid", "gone", "foreign", "shown"]
            .map(|id| {
                format!("<span data-id='{id}' data-type='mention' data-label='旧名'>旧名</span>")
            })
            .concat();
        {
            let conn = server.conn.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO projects (id, title) VALUES ('p2', 'Other');
                 INSERT INTO codex_types (id, project_id, slug, label)
                 VALUES ('c2', 'p2', 'character', 'Character');
                 INSERT INTO codex_entries (id, project_id, name, type, context_mode)
                 VALUES ('foreign', 'p2', '別作品', 'character', 'always');",
            )
            .unwrap();
            conn.execute("UPDATE tree_nodes SET content = ?1", [format!("{html}後")])
                .unwrap();
        }
        let expected = "@今の名@今の名後";
        let one = read_scene(
            &server,
            ReadSceneParams {
                scene_id: Some("s1".into()),
                title: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(scene_bodies(one), [expected]);
        let before = crate::mention_names::QUERIES.with(std::cell::Cell::get);
        let batch = read_scenes_batch(
            &server,
            ReadScenesBatchParams {
                scene_ids: Some(vec!["s1".into(), "s2".into()]),
                parent_id: None,
                status: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(scene_bodies(batch), [expected; 2]);
        assert_eq!(
            crate::mention_names::QUERIES.with(std::cell::Cell::get) - before,
            1
        );
        let context = get_writing_context(
            &server,
            GetWritingContextParams {
                scene_id: "s1".into(),
            },
        )
        .await
        .unwrap();
        let value = serde_json::to_value(context).unwrap();
        let text = value["content"][0]["text"].as_str().unwrap();
        let ctx: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(ctx["scene"]["content"], expected);
        for omitted in ["秘密", "別作品", "旧名", "hid", "gone", "foreign"] {
            assert!(!text.contains(omitted), "{omitted}");
        }
    }

    #[tokio::test]
    async fn many_mentions_across_scenes_are_named_in_one_lookup() {
        let server = make_writable_server(None);
        seed_mention_targets(&server);
        let ids: Vec<String> = {
            let conn = server.conn.lock().unwrap();
            let doc = mention_doc(&[("shown", "codex"); 200]);
            (0..50)
                .map(|n| {
                    let id = format!("many{n}");
                    conn.execute(
                        "INSERT INTO tree_nodes (id, project_id, node_type, title, content)
                         VALUES (?1, 'p1', 'scene', ?1, ?2)",
                        [id.as_str(), doc.as_str()],
                    )
                    .unwrap();
                    id
                })
                .collect()
        };
        let before = crate::mention_names::QUERIES.with(std::cell::Cell::get);
        let result = read_scenes_batch(
            &server,
            ReadScenesBatchParams {
                scene_ids: Some(ids),
                parent_id: None,
                status: None,
            },
        )
        .await
        .unwrap();
        let after = crate::mention_names::QUERIES.with(std::cell::Cell::get);
        assert_eq!(after - before, 1);
        let expected = format!("前{}後", "@今の名".repeat(200));
        assert_eq!(scene_bodies(result), vec![expected; 50]);
    }

    #[tokio::test]
    async fn read_scenes_batch_by_parent_id_returns_live_children_of_an_archived_folder() {
        // 行単位の規則：archived の folder の下の live の場面 s4 は読める（a-s2 は archived で出ない）。
        let conn = make_simple_db();
        crate::db::tests::archived_reads::seed_archive_tree(&conn);
        let policy = grimodex_core::policy::load_policy(&conn, "p1")
            .unwrap()
            .toggles;
        let server = GrimodexServer::new(
            conn,
            "p1".to_string(),
            false,
            false,
            "sess-mcp".to_string(),
            policy,
        );
        let ids_for = |parent: &str| {
            let parent = parent.to_string();
            let server = &server;
            async move {
                let result = read_scenes_batch(
                    server,
                    ReadScenesBatchParams {
                        scene_ids: None,
                        parent_id: Some(parent),
                        status: None,
                    },
                )
                .await
                .unwrap();
                let value = serde_json::to_value(&result).unwrap();
                let text = value["content"][0]["text"].as_str().unwrap().to_string();
                let scenes: serde_json::Value = serde_json::from_str(&text).unwrap();
                let mut ids: Vec<String> = scenes
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|s| s["id"].as_str().unwrap().to_string())
                    .collect();
                ids.sort();
                ids
            }
        };
        assert_eq!(ids_for("a-fold").await, ["s4"]);
        assert_eq!(ids_for("f-live").await, ["s1", "s3"]);
    }

    fn json_keys(v: &serde_json::Value) -> Vec<String> {
        let mut keys: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    }

    fn fixture_keys(v: &serde_json::Value) -> Vec<String> {
        let mut keys: Vec<String> = v
            .as_array()
            .unwrap()
            .iter()
            .map(|k| k.as_str().unwrap().to_string())
            .collect();
        keys.sort();
        keys
    }

    #[tokio::test]
    async fn propose_scene_body_matches_parity_fixture() {
        let fixture: serde_json::Value = serde_json::from_str(PROSE_FIXTURE).unwrap();
        let server = make_writable_server(None);
        assert!(
            fixture["sourceSurfaces"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s.as_str() == Some("mcp")),
            "surface 'mcp' must be declared in the parity fixture"
        );

        // append + anchored insert — both shapes the MCP writer can emit.
        propose_scene_body(
            &server,
            ProposeSceneBodyParams {
                scene_id: "s1".to_string(),
                text: "appended prose".to_string(),
                mode: None,
                anchor_text: None,
                anchor_position: None,
            },
        )
        .await
        .unwrap();
        propose_scene_body(
            &server,
            ProposeSceneBodyParams {
                scene_id: "s1".to_string(),
                text: "inserted prose".to_string(),
                mode: Some("insert".to_string()),
                anchor_text: Some("unique anchor".to_string()),
                anchor_position: Some("before".to_string()),
            },
        )
        .await
        .unwrap();

        let conn = server.conn.lock().unwrap();
        let required = fixture_keys(&fixture["proposedContent"]["requiredKeys"]);
        let optional = fixture_keys(&fixture["proposedContent"]["optionalKeys"]);
        let mut stmt = conn
            .prepare("SELECT status, source_surface, proposed_content FROM prose_staging")
            .unwrap();
        let rows: Vec<(String, String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(rows.len(), 2);
        for (status, surface, content) in &rows {
            assert_eq!(status, fixture["status"].as_str().unwrap());
            assert_eq!(surface, "mcp");
            let content: serde_json::Value = serde_json::from_str(content).unwrap();
            let keys = json_keys(&content);
            for key in &required {
                assert!(keys.contains(key), "required key '{key}' missing: {keys:?}");
            }
            for key in &keys {
                assert!(
                    required.contains(key) || optional.contains(key),
                    "MCP proposed_content emits unknown key '{key}' — \
                     update the parity fixture AND the in-app mirror together"
                );
            }
        }

        // changeEvent contract (two events, same shape).
        let ce = &fixture["changeEvent"];
        let mut stmt = conn
            .prepare("SELECT domain, op_type, entity_type, payload FROM change_events")
            .unwrap();
        let events: Vec<(String, String, String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(events.len(), 2);
        for (domain, op_type, entity_type, payload) in &events {
            assert_eq!(domain, ce["domain"].as_str().unwrap());
            assert_eq!(op_type, ce["opType"].as_str().unwrap());
            assert_eq!(entity_type, ce["entityType"].as_str().unwrap());
            let payload: serde_json::Value = serde_json::from_str(payload).unwrap();
            assert_eq!(json_keys(&payload), fixture_keys(&ce["payloadKeys"]));
        }
    }

    #[tokio::test]
    async fn propose_scene_body_respects_fixture_policy_gate() {
        let fixture: serde_json::Value = serde_json::from_str(PROSE_FIXTURE).unwrap();
        let gate = fixture["policyGate"].as_str().unwrap();
        // Build a custom policy with exactly the fixture's gate turned off.
        let mut toggles = serde_json::json!({
            "chat": true, "bodyWrite": true, "analysis": true,
            "structureWrite": true, "knowledgeWrite": true,
        });
        toggles[gate] = serde_json::Value::Bool(false);
        let policy_json = serde_json::json!({ "preset": "custom", "toggles": toggles }).to_string();

        let server = make_writable_server(Some(&policy_json));
        let res = propose_scene_body(
            &server,
            ProposeSceneBodyParams {
                scene_id: "s1".to_string(),
                text: "blocked".to_string(),
                mode: None,
                anchor_text: None,
                anchor_position: None,
            },
        )
        .await;
        assert!(
            res.is_err(),
            "fixture gate '{gate}'=off must block the write"
        );
        let conn = server.conn.lock().unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM prose_staging", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    #[tokio::test]
    async fn propose_scene_body_rejects_scene_from_another_project() {
        // XPROJ 書込経路の lock-in: p1 に pin されたサーバは、別プロジェクト p2 が
        // 所有する scene へは提案できない。propose_scene_body は scope を
        // server.project_id() から取り `WHERE id=? AND project_id=?` で pre-read
        // するため、他プロジェクトの scene_id は 0 行 = エラーになる。read-by-id の
        // project_id フィルタが将来外れたら (XPROJ 書込漏れ) ここで赤くなる。
        let server = make_writable_server(None); // p1 + scene s1(p1)、bodyWrite 許可
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO projects (id, title, ai_policy) VALUES ('p2', 'Other', NULL)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES ('s2', 'p2', 'scene', 'Foreign')",
                [],
            )
            .unwrap();
        }
        let res = propose_scene_body(
            &server,
            ProposeSceneBodyParams {
                scene_id: "s2".to_string(), // p2 の scene — p1 pin のサーバからは不可視
                text: "cross-project write".to_string(),
                mode: None,
                anchor_text: None,
                anchor_position: None,
            },
        )
        .await;
        assert!(
            res.is_err(),
            "他プロジェクトが所有する scene への提案は拒否されること (XPROJ 書込防御)"
        );
        let conn = server.conn.lock().unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM prose_staging", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0, "XPROJ 拒否時は prose_staging 行を作らないこと");
    }
}
