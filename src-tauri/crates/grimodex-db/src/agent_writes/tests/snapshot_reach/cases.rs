use super::*;

impl Run {
    fn replay(&self, receipt: &Value, direction: &str) -> anyhow::Result<Value> {
        let id = receipt["undoJournalId"].as_str().unwrap();
        agent_undo_journal_impl(&self.db, undo_payload(PROJECT, id, direction))
    }

    fn redo_delete(&self, receipt: &Value, held: i64) -> anyhow::Result<Value> {
        codex_history_renderer_delete(&self.db, PROJECT, ENTRY, held, Redo, Some(receipt))
    }

    fn probe(&self, op: &str, action: impl FnOnce() -> anyhow::Result<Value>) {
        let tables = [
            "codex_entries", "authorship_spans", "undo_journal", "change_events",
            "narrative_change_transactions", "narrative_change_events", "narrative_change_object_heads",
            "narrative_change_cursors", "narrative_change_sets",
        ];
        let before = self.tables(&tables);
        match action() {
            Ok(_) => self.show(&format!("{op}:ok")),
            Err(error) => {
                let message = format!("{error:#}");
                eprintln!("REFUSAL {} {op}: {message}", self.case);
                let reason = if message.contains("NARRATIVE_CHANGE_FEED_REPLAY_SUPERSEDED_BY_RESTORE") {
                    "restore"
                } else {
                    assert!(message.contains("conflict"), "{message}");
                    "conflict"
                };
                assert_eq!(self.tables(&tables), before);
                self.show(&format!("{op}:{reason}"));
            }
        }
    }

    // 以下の二つは製品経路外。旧記録・時刻だけが異なる場合の切り分け専用。
    fn legacy(&self, receipt: &Value, path: &str) {
        self.db.with_conn(|c| {
            assert_eq!(c.execute(
                "UPDATE undo_journal SET before_json=json_remove(before_json,?1),
                 after_json=json_remove(after_json,?1) WHERE id=?2",
                [path, receipt["undoJournalId"].as_str().unwrap()],
            )?, 1);
            Ok(())
        }).unwrap();
        self.show("legacy");
    }

    fn set_time(&self, time: &str) {
        self.db.with_conn(|c| {
            assert_eq!(c.execute(
                "UPDATE authorship_spans SET timestamp=?1 WHERE codex_entry_id=?2 AND model='__lane_summary__'",
                [time, ENTRY],
            )?, 1);
            Ok(())
        }).unwrap();
        self.show("synthetic-time");
    }
}

#[test]
fn same_code_after_returning_to_an_earlier_snapshot() {
    for (case, fields) in [
        ("future", json!({"content":CODE})),
        ("summary-filter", json!({"content":CODE,"summary":"別"})),
        ("body-filter", json!({"content":CODE})),
        ("split", json!({"content":CODE})),
    ] {
        let r = Run::new(case);
        r.ai("first", T1, json!({"content":CODE}));
        let early = r.save("early");
        r.ai("later", T2, fields);
        if case == "body-filter" {
            r.edit(json!({"content":EMPTY}));
        }
        let late = r.save("late");
        assert_eq!(early.spans[0][5], "first:main");
        assert_eq!(late.spans[0][5], "later:main");
        r.restore(&late);
        r.edit(json!({"name":"B"}));
        r.restore(&early);
        if case == "split" {
            r.edit(json!({"name":"B"}));
        }
        r.delete_undo();
    }
}

#[test]
fn x1_after_removing_the_ai_text_and_returning_to_an_empty_lane() {
    for undo_rename in [false, true] {
        let r = Run::new(if undo_rename { "X1" } else { "erased" });
        r.ai("first", T1, json!({"content":CODE}));
        r.edit(json!({"content":EMPTY}));
        let marked = r.save("marked");
        assert_eq!(marked.spans[0][5], "first:main");
        r.restore(&marked);
        r.delete_undo();
        let clean = r.save("clean");
        assert_eq!(clean.spans, json!([]));
        assert_eq!(marked.root["content"], clean.root["content"]);
        r.restore(&marked);
        let rename = r.edit(json!({"name":"B"}));
        if undo_rename {
            r.ui(1, json!({"name":"A"}), Undo, Some(&rename)).unwrap();
            r.show("undo-rename");
        }
        r.restore(&clean);
        r.delete_undo();
        if undo_rename {
            // X1 本来の最終段の結果を残した上で、新しい削除だけで版 2 まで進める。
            r.delete_undo();
            r.delete_undo();
        }
    }
}

#[test]
fn new_summary_update_and_delete_round_trip() {
    let r = Run::new("new");
    r.ai("first", T1, json!({"content":CODE,"summary":"甲"}));
    let first = r.save("first");
    assert_eq!(first.spans[1][6], T1);
    r.ai("later", T2, json!({"summary":"乙"}));
    r.restore(&first);
    let fresh = r.ai("fresh", T3, json!({"summary":"丙"}));
    assert_eq!(r.spans()[1][6], T3);
    r.replay(&fresh, "undo").unwrap();
    assert_eq!(r.root()["summary"], "甲");
    r.show("undo-ai");
    r.replay(&fresh, "redo").unwrap();
    assert_eq!(r.root()["summary"], "丙");
    r.show("redo-ai");
    let deleted = r.delete_undo();
    r.redo_delete(&deleted, 4).unwrap();
    r.show("redo-delete");
    assert_eq!(table_count(&r.db, "codex_entries"), 0);
}

#[test]
fn fresh_manual_summary_and_name_replays() {
    let r = Run::new("manual");
    r.ai("first", T1, json!({"summary":"甲"}));
    let first = r.save("first");
    r.ai("later", T2, json!({"summary":"乙"}));
    r.restore(&first);
    let patch = r.edit(json!({"typeSlug":"character","summary":"丙"}));
    r.ui(1, json!({"summary":"甲"}), Undo, Some(&patch)).unwrap();
    r.show("undo-summary");
    r.ui(2, json!({"summary":"丙"}), Redo, Some(&patch)).unwrap();
    r.show("redo-summary");
    let rename = r.edit(json!({"name":"B"}));
    r.ui(4, json!({"name":"A"}), Undo, Some(&rename)).unwrap();
    r.show("undo-rename");
    assert_eq!(r.root()["summary"], "丙");
    r.delete_undo();
}

#[test]
fn retained_window_or_mastra_step() {
    for (case, ai, last_name) in [
        ("W0", false, None), ("W2", false, Some("D")),
        ("M0", true, None), ("M2", true, Some("B")), ("M2-other", true, Some("D")),
    ] {
        let r = Run::new(case);
        let start = r.save("start");
        let old = if ai {
            r.ai("rename", T1, json!({"name":"B"}))
        } else {
            r.edit(json!({"name":"B"}))
        };
        r.restore(&start);
        if let Some(name) = last_name {
            r.edit(json!({"name":"C"}));
            r.edit(json!({"name":name}));
        }
        r.probe("old-undo", || {
            if ai {
                r.replay(&old, "undo")
            } else {
                r.ui(2, json!({"name":"A"}), Undo, Some(&old))
            }
        });
    }
}

#[test]
fn x4_snapshot_adds_summary_attribution_before_redo() {
    for (case, legacy, advance) in [
        ("X4", true, false), ("X4-3", true, true), ("current-3", false, true),
    ] {
        let r = Run::new(case);
        let empty = r.save("empty");
        r.ai("first", T1, json!({"summary":"甲"}));
        let target = r.save("marked");
        r.restore(&empty);
        r.edit(json!({"typeSlug":"character","summary":"甲"}));
        let old = r.edit(json!({"typeSlug":"character","summary":"乙"}));
        if legacy {
            r.legacy(&old, "$.authorshipSpans");
        }
        r.ui(2, json!({"summary":"甲"}), Undo, Some(&old)).unwrap();
        r.show("undo-summary");
        r.restore(&target);
        if advance {
            for name in ["B", "C", "A"] {
                r.edit(json!({"name":name}));
            }
        }
        r.probe("old-redo", || r.ui(3, json!({"summary":"乙"}), Redo, Some(&old)));
    }
}

#[test]
fn h4_snapshot_changes_summary_attribution_before_delete_redo() {
    for (case, advance, time_only) in [
        ("H4", false, false), ("H4-4", true, false), ("H4-time", true, true),
        ("H4-ai", true, true),
    ] {
        let r = Run::new(case);
        r.ai("first", T1, json!({"summary":"甲"}));
        let target = r.save("first");
        if time_only {
            r.set_time(T2);
        } else {
            r.ai("later", T2, json!({"summary":"甲"}));
        }
        // H4 の AI 削除は前回と同じ内部対照。現行 chat からの呼び手はない。
        let deleted = if case == "H4-ai" {
            let d = agent_codex_delete_impl(&r.db, AgentCodexDeletePayload {
                project_id: PROJECT.into(), session_id: "sess".into(), surface: None,
                entry_id: ENTRY.into(), base_version: r.version(),
            }).unwrap();
            r.show("ai-delete");
            r.replay(&d, "undo").unwrap();
            r.show("undo-ai-delete");
            d
        } else {
            r.delete_undo()
        };
        let held = r.version();
        r.restore(&target);
        if advance {
            for i in 1..=held {
                let name = if i == held { "A".to_string() } else { format!("B{i}") };
                r.edit(json!({"name":name}));
            }
        }
        r.probe("old-redo-delete", || {
            if case == "H4-ai" {
                r.replay(&deleted, "redo")
            } else {
                r.redo_delete(&deleted, held)
            }
        });
    }
}

#[test]
fn missing_time_in_a_simulated_legacy_record() {
    for drift in [false, true] {
        let r = Run::new(if drift { "old-drift" } else { "old-time" });
        r.ai("first", T1, json!({"summary":"甲"}));
        if drift {
            r.set_time(T2);
        }
        let target = r.save("target");
        r.restore(&target);
        let fresh = r.ai("fresh", T3, json!({"summary":"丙"}));
        r.legacy(&fresh, "$.authorshipSpans[0].timestamp");
        r.replay(&fresh, "undo").unwrap();
        r.show("undo-legacy");
        assert_eq!(r.root()["summary"], "甲");
    }
}
