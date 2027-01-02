// Tests for mcp-write 9 (a retried delete reports "not found"), 6 (a short prefix of a tag
// name is not searchable) and 7 (search matches storage keys of the editor format).
// The first red tests were ported from the hunt branch 404712b6d.
use super::*;

fn new_event(c: &mut Client, key: &str) -> Value {
    c.ok(
        "create_event",
        json!({"request_id":key,"title":key,"start_time":1,"precision":"exact"}),
    )
}

#[test]
fn retry_completed_delete() {
    let w = Work::new();
    let mut a = w.start();
    let e = new_event(&mut a, "new");
    let args = json!({"request_id":"del","event_id":e["id"],"base_version":e["version"]});
    let first = a.ok("delete_event", args.clone());
    assert!(a
        .ok("get_event_detail", json!({"event_id":e["id"]}))
        .is_null());
    let before = row_counts(&w);
    let retry = a.call("delete_event", args);
    assert_eq!(retry, Ok(first));
    assert_eq!(row_counts(&w), before, "a replay must not write");
}

#[test]
fn short_prefix_of_tag_is_searchable() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Test","tags":["魔法使い"]}),
    );
    let long = c.ok("search_project", json!({"scope":"codex","query":"魔法使"}));
    let short = c.ok("search_project", json!({"scope":"codex","query":"魔法"}));
    assert_eq!(long[0]["id"], e["id"]);
    assert_eq!(
        short.as_array().unwrap().len(),
        1,
        "3文字で1件、2文字で {short}"
    );
}

#[test]
fn search_does_not_match_editor_metadata() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Probe","content":"普通の文"}),
    );
    let detail = c.ok("get_codex_entry", json!({"entry_id":e["id"]}));
    assert_eq!(detail[0]["content"], "普通の文");
    let mut hits = vec![];
    for term in ["AI", "paragraph", "authorship"] {
        let results = c.ok("search_project", json!({"scope":"codex","query":term}));
        if results[0]["id"] == e["id"] {
            hits.push(term);
        }
    }
    assert!(
        hits.is_empty(),
        "matched only storage keys/attributes: {hits:?}"
    );
}

#[test]
fn retry_with_a_different_event_is_refused_and_deletes_nothing() {
    let w = Work::new();
    let mut a = w.start();
    let first = new_event(&mut a, "new1");
    let second = new_event(&mut a, "new2");
    a.ok(
        "delete_event",
        json!({"request_id":"del","event_id":first["id"],"base_version":first["version"]}),
    );
    let retry = a.call(
        "delete_event",
        json!({"request_id":"del","event_id":second["id"],"base_version":second["version"]}),
    );
    let error = retry.unwrap_err();
    assert_eq!(error["code"], json!(-32603), "{error}");
    assert!(!a
        .ok("get_event_detail", json!({"event_id":second["id"]}))
        .is_null());
}

#[test]
fn retry_from_another_project_does_not_return_the_stored_result() {
    let w = Work::new();
    w.db()
        .execute(
            "INSERT INTO projects(id,title,ai_policy) VALUES(?1,?1,?2)",
            [
                "p2",
                r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#,
            ],
        )
        .unwrap();
    let mut a = w.start();
    let e = new_event(&mut a, "new");
    let args = json!({"request_id":"del","event_id":e["id"],"base_version":e["version"]});
    let first = a.ok("delete_event", args.clone());
    let mut b = w.start_project("p2");
    let retry = b.call("delete_event", args).expect_err(&format!(
        "another project got the stored result; first was {first}"
    ));
    assert_eq!(retry["code"], -32602);
    assert_eq!(retry["message"], "event not found");
}

#[test]
fn retry_with_another_base_version_after_delete_reports_not_found() {
    let w = Work::new();
    let mut a = w.start();
    let e = new_event(&mut a, "new");
    a.ok(
        "delete_event",
        json!({"request_id":"del","event_id":e["id"],"base_version":e["version"]}),
    );
    let version = e["version"].as_i64().unwrap();
    let retry = a.call(
        "delete_event",
        json!({"request_id":"del","event_id":e["id"],"base_version":version + 1}),
    );
    let error = retry.unwrap_err();
    assert_eq!(error["code"], json!(-32602), "{error}");
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("event not found"),
        "{error}"
    );
}

#[test]
fn tag_storage_keys_do_not_match() {
    let w = Work::new();
    let mut c = w.start();
    c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Probe","content":"普通の文","tags":["古文書"]}),
    );
    for term in ["color", "name"] {
        let hits = c.ok("search_project", json!({"scope":"codex","query":term}));
        assert!(hits.as_array().unwrap().is_empty(), "{term}: {hits}");
    }
}

#[test]
fn non_ascii_case_difference_still_matches() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"École","content":"普通の文"}),
    );
    let hits = c.ok("search_project", json!({"scope":"codex","query":"école"}));
    assert_eq!(hits.as_array().unwrap().len(), 1, "{hits}");
    assert_eq!(hits[0]["id"], e["id"]);
}

#[test]
fn search_sends_one_text_block_when_not_truncated() {
    let w = Work::new();
    let mut c = w.start();
    c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Probe","content":"普通の文"}),
    );
    let reply = c.request(
        "tools/call",
        json!({"name":"search_project","arguments":{"scope":"codex","query":"Probe"}}),
    );
    let blocks = reply["result"]["content"].as_array().unwrap();
    assert_eq!(blocks.len(), 1, "{reply}");
    let hits: Value = serde_json::from_str(blocks[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(hits.as_array().unwrap().len(), 1, "{hits}");
}

#[test]
fn tag_match_lists_each_entry_once() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Test","tags":["魔法使い","魔法少女"]}),
    );
    let two = c.ok("search_project", json!({"scope":"codex","query":"魔法"}));
    assert_eq!(two.as_array().unwrap().len(), 1, "{two}");
    assert_eq!(two[0]["id"], e["id"]);
    let three = c.ok("search_project", json!({"scope":"codex","query":"魔法使"}));
    assert_eq!(three.as_array().unwrap().len(), 1, "{three}");
    assert_eq!(three[0]["id"], e["id"]);
}

#[test]
fn tag_with_sql_wildcard_characters_is_found_like_names() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Test","tags":["100%割引","a_b"]}),
    );
    for term in ["100%割引", "a_b"] {
        let hits = c.ok("search_project", json!({"scope":"codex","query":term}));
        assert_eq!(hits.as_array().unwrap().len(), 1, "{term}: {hits}");
        assert_eq!(hits[0]["id"], e["id"]);
    }
}

#[test]
fn name_and_tag_hits_stay_without_a_body_match() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"魔法帳","content":"普通の文","tags":["古文書"]}),
    );
    for term in ["魔法", "魔法帳", "古文書"] {
        let hits = c.ok("search_project", json!({"scope":"codex","query":term}));
        assert_eq!(hits.as_array().unwrap().len(), 1, "{term}: {hits}");
        assert_eq!(hits[0]["id"], e["id"]);
    }
}

#[test]
fn body_text_is_found_in_the_visible_text() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Probe","content":"本文の語句がここにある"}),
    );
    for term in ["語句", "本文の"] {
        let hits = c.ok("search_project", json!({"scope":"codex","query":term}));
        assert_eq!(hits.as_array().unwrap().len(), 1, "{term}: {hits}");
        assert_eq!(hits[0]["id"], e["id"]);
    }
}

#[test]
fn search_finds_hits_beyond_the_first_candidate_page() {
    let w = Work::new();
    let mut c = w.start();
    let mut hit_ids = Vec::new();
    for i in 0..210 {
        let content = if i >= 205 {
            "AI の例"
        } else {
            "普通の文"
        };
        let e = c.ok(
            "create_codex_entry",
            json!({"request_id": format!("new{i}"),"type_slug":"character","name": format!("Probe{i}"),"content":content}),
        );
        if i >= 205 {
            hit_ids.push(e["id"].as_str().unwrap().to_string());
        }
    }
    let hits = c.ok("search_project", json!({"scope":"codex","query":"AI"}));
    let mut found: Vec<String> = hits
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["id"].as_str().unwrap().to_string())
        .collect();
    found.sort();
    hit_ids.sort();
    assert_eq!(found, hit_ids, "{hits}");
}

/// サーバーの CPU 時間（utime + stime）を ms で返す。clock tick は 100 Hz（Linux の既定）。
fn server_cpu_ms(pid: u32) -> u64 {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    // 名前の括弧の後から数える。state が先頭で、utime と stime は 14・15 番目。
    let fields: Vec<&str> = stat
        .rsplit(')')
        .next()
        .unwrap()
        .split_whitespace()
        .collect();
    let utime: u64 = fields[11].parse().unwrap();
    let stime: u64 = fields[12].parse().unwrap();
    (utime + stime) * 10
}

#[test]
#[ignore = "manual timing: 2,000 entries of about 10,000 characters each; measures the server's CPU time"]
fn search_over_2000_long_entries_stays_under_one_second() {
    let w = Work::new();
    let mut c = w.start();
    let body: String = "普通の文、".repeat(2_000);
    for i in 0..2_000 {
        c.ok(
            "create_codex_entry",
            json!({"request_id": format!("p{i}"),"type_slug":"character","name": format!("Long{i}"),"content": body}),
        );
    }
    // paragraph は索引の経路、AI は LIKE の経路。どちらも全件が候補になり、本文で外れる。
    for term in ["paragraph", "AI"] {
        let cpu_before = server_cpu_ms(c.child.id());
        let started = std::time::Instant::now();
        let hits = c.ok("search_project", json!({"scope":"codex","query":term}));
        let wall = started.elapsed();
        let cpu = server_cpu_ms(c.child.id()) - cpu_before;
        eprintln!("{term} over 2000 entries: server cpu {cpu} ms, wall {wall:?}, hits {hits}");
        assert!(hits.as_array().unwrap().is_empty(), "{term}: {hits}");
        // 上限は release の組み立てで測る時だけ。debug は数倍遅く、上限の対象ではない。
        if !cfg!(debug_assertions) {
            assert!(cpu < 1_000, "{term}: server cpu {cpu} ms");
        }
    }
}

#[test]
#[ignore = "manual timing: works of 50 and 20,000 entries side by side; measures the server's CPU time"]
fn search_in_works_of_very_different_sizes_stays_under_one_second() {
    let w = Work::new();
    let text = "普通の文、".repeat(200);
    let body = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]});
    w.db()
        .execute_batch(
            "INSERT INTO projects(id,title,ai_policy)
             SELECT 'p2','p2',ai_policy FROM projects WHERE id = 'p1'",
        )
        .unwrap();
    // 探す作品の項目を、ほかの作品の項目の間に散らす。
    w.db()
        .execute(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20050)
             INSERT INTO codex_entries(id, project_id, type, name, content)
             SELECT 'e' || i, CASE WHEN i % 401 = 0 THEN 'p1' ELSE 'p2' END, 'character', 'Entry' || i, ?1 FROM n",
            [body.to_string()],
        )
        .unwrap();
    // 1 回は測れる最小の 10 ms より短い事があるので、くり返した合計を見る。
    for (project, query, searches) in [("p1", "AI", 100), ("p2", "AI", 5), ("p2", "普通", 5)] {
        let mut c = w.start_project(project);
        let cpu_before = server_cpu_ms(c.child.id());
        for _ in 0..searches {
            let hits = c.ok("search_project", json!({"scope":"codex","query":query}));
            assert_eq!(hits.as_array().unwrap().is_empty(), query == "AI", "{hits}");
        }
        let cpu = server_cpu_ms(c.child.id()) - cpu_before;
        eprintln!("{project} {query}: server cpu {cpu} ms for {searches} searches");
        if !cfg!(debug_assertions) {
            assert!(cpu < 1_000, "{project} {query}: server cpu {cpu} ms");
        }
    }
}

fn row_counts(w: &Work) -> Vec<i64> {
    let c = w.db();
    ["undo_journal", "change_events", "idempotency_requests"]
        .iter()
        .map(|table| {
            c.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        })
        .collect()
}

#[test]
fn retry_after_a_manual_delete_with_the_same_arguments_is_not_found() {
    let w = Work::new();
    let mut a = w.start();
    let e = new_event(&mut a, "new");
    let id = e["id"].as_str().unwrap().to_string();
    let version = e["version"].as_i64().unwrap();
    // 画面側の削除を、同じ番号・同じ引数で先に行う。
    let db = grimodex_db::Database::new(&w.0.join("grimodex.db")).unwrap();
    grimodex_db::agent_writes::agent_event_delete_with_request_impl(
        &db,
        grimodex_db::agent_writes::AgentEventIdPayload {
            project_id: "p1".to_string(),
            session_id: "manual-session".to_string(),
            surface: Some("manual".to_string()),
            event_id: id.clone(),
            base_version: version,
            expected: None,
        },
        Some("del"),
    )
    .unwrap();
    let retry = a
        .call(
            "delete_event",
            json!({"request_id":"del","event_id":id,"base_version":version}),
        )
        .expect_err("a manual delete must not be replayed to MCP");
    assert_eq!(retry["code"], -32602);
    assert_eq!(retry["message"], "event not found");
}

#[test]
fn delete_of_a_missing_event_with_a_new_request_is_not_found() {
    let w = Work::new();
    let mut a = w.start();
    let err = a
        .call(
            "delete_event",
            json!({"request_id":"fresh","event_id":"no-such-event","base_version":1}),
        )
        .expect_err("a missing event must be refused");
    assert_eq!(err["code"], -32602);
    assert_eq!(err["message"], "event not found");
}

#[test]
fn retry_of_a_restored_event_returns_the_stored_result() {
    let w = Work::new();
    let mut a = w.start();
    let e = new_event(&mut a, "new");
    let id = e["id"].as_str().unwrap().to_string();
    let args = json!({"request_id":"del","event_id":id,"base_version":e["version"]});
    // 削除の前に行を控え、削除の後に同じ行を戻す（在る出来事への同じ番号の再送）。
    let conn = w.db();
    conn.execute(
        "CREATE TEMP TABLE kept_event AS SELECT * FROM events WHERE id = ?1",
        [&id],
    )
    .unwrap();
    let first = a.ok("delete_event", args.clone());
    conn.execute("INSERT INTO events SELECT * FROM kept_event", [])
        .unwrap();
    assert!(!a.ok("get_event_detail", json!({"event_id":id})).is_null());
    let retry = a.call("delete_event", args);
    assert_eq!(retry, Ok(first));
}
