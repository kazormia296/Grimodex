mod text {
    use super::*;

    fn has_marker(text: &str) -> bool {
        text.contains("private-marker-")
    }

    pub(super) fn counts(value: &Value) -> [u64; 7] {
        let numbers = [
            "textSame",
            "titleOnlyDiffers",
            "noteOnlyDiffers",
            "titleAndNoteDiffer",
            "textNotComparable",
            "titleCompared",
            "noteCompared",
        ]
        .map(|key| {
            value[key]
                .as_u64()
                .unwrap_or_else(|| panic!("invalid count: {key}"))
        });
        let [same, title, note, both, outside, titles, notes] = numbers;
        let comparable = same + title + note + both;
        assert_eq!(
            comparable + outside,
            value["matchedConfirmed"].as_u64().unwrap()
                + value["matchedNotConfirmed"].as_u64().unwrap()
        );
        assert!((title + both..=comparable).contains(&titles));
        assert!((note + both..=comparable).contains(&notes));
        numbers
    }

    fn check(db: &Database, old: &str, expected: [u64; 7]) -> anyhow::Result<()> {
        let result = summary(db, PROJECT)?;
        assert!(!has_marker(&result.to_string()));
        assert_eq!(counts(&result), expected);
        let [same, title, note, both, outside, titles, notes] = expected;
        let mut full = json!({
            "notHandMade":0,"undeterminable":0,"notCounted":0,"fieldsUndeterminable":0,
            "matchedConfirmed":0,"matchedNotConfirmed":0,"candidatePending":0,"notComparable":0,
            "notComparableByReason":{"sceneNotInScope":0,"runNotCompleted":0,"sceneNotInSnapshot":0,
                "bodyVersionMismatch":0,"unknown":0,"noBoundScene":0},"declarationOnly":0,
            "textSame":same,"titleOnlyDiffers":title,"noteOnlyDiffers":note,"titleAndNoteDiffer":both,
            "textNotComparable":outside,"titleCompared":titles,"noteCompared":notes
        });
        if !old.is_empty() {
            full[old] = json!(1);
        }
        assert_eq!(result, full);
        Ok(())
    }

    fn marked(name: &str) -> anyhow::Result<Database> {
        let db = database()?;
        let marker = |field: &str| format!("private-marker-{name}-{field}");
        let e = marker("event-id");
        assert!(has_marker(&e));
        let p = marker("proposal-id");
        let note = marker("note");
        scene(&db, "s1")?;
        event(&db, &e, &marker("title"), &["s1"])?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE events SET note=?1,detail=?2 WHERE id=?3",
                params![note, marker("detail"), e],
            )?;
            conn.execute(
                "UPDATE undo_journal SET after_json=json_set(after_json,'$.eventData.note',?1),
                before_json=json_set(before_json,'$.eventData.note',?1) WHERE entity_id=?2",
                params![note, e],
            )?;
            Ok(())
        })?;
        run(&db, "R", &["s1"], OLD)?;
        plan(
            &db,
            "R",
            &[proposal(&p, &marker("proposal-title"), &["s1"], false)],
            None,
        )?;
        db.with_conn(|conn| {
            conn.execute("INSERT INTO narrative_proposal_revisions(id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
                SELECT 'current',proposal_id,2,json_set(payload_json,'$.note',?1,'$.eventId',?2),reconciliation_envelope_json,?3,'test'
                FROM narrative_proposal_revisions WHERE proposal_id=?4",params![note,marker("proposal-event"),NEW,p])?;
            conn.execute("UPDATE narrative_proposals SET current_revision_id='current' WHERE id=?1",[&p])?;
            Ok(())
        })?;
        same(&db, &p, &e)?;
        Ok(db)
    }

    case!(title_only_differs, db, marked("title"), {
        check(&db, "matchedConfirmed", [0, 1, 0, 0, 0, 1, 0])?;
    });
    case!(other_project_is_separate, db, marked("separate"), {
        answers::other_project(&db, "project-2", "s2")?;
        answers::project_answer(&db, "project-2", "s2", "E2", "R2", "Q2")?;
        check(&db, "matchedConfirmed", [0, 1, 0, 0, 0, 1, 0])?;
    });
    case!(
        unreadable_event_returns_fixed_error,
        db,
        marked("failure"),
        {
            sql(&db, "UPDATE events SET note=CAST(note AS BLOB)")?;
            let error = summary(&db, PROJECT).unwrap_err().to_string();
            assert!(!has_marker(&error));
            assert_eq!(error, "AUTHOR_DECLARATION_SUMMARY_FAILED");
        }
    );

    fn change_note(db: &Database, surface: &str, note: Option<&str>) -> anyhow::Result<()> {
        db.with_conn(|conn| {
            conn.execute("INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,before_json,after_json,base_version,result_version,created_at)
                SELECT 'note-'||version,project_id,?1,'event',id,'update',
                json_object('eventData',json_object('id',id,'projectId',project_id,'title',title,'note',note,'version',version)),
                json_object('eventData',json_object('id',id,'projectId',project_id,'title',title,'note',?2,'version',version+1)),
                version,version+1,?3 FROM events WHERE id='E'",params![surface,note,NEW])?;
            conn.execute("UPDATE events SET note=?1,version=version+1 WHERE id='E'",[note])?;
            Ok(())
        })
    }

    fn current(title: &str, note: &str) -> anyhow::Result<Database> {
        let db = with_p("X", false, false)?;
        revise(&db, title)?;
        db.with_conn(|conn| Ok(conn.execute("UPDATE narrative_proposal_revisions SET payload_json=json_set(payload_json,'$.note',?1) WHERE id='revised'",[note])?))?;
        same(&db, "P", "E")?;
        Ok(db)
    }

    case!(note_only_differs, db, current("B", "other"), {
        sql(&db, "UPDATE undo_journal SET after_json=json_set(after_json,'$.eventData.title','B') WHERE op_kind='create';
            UPDATE undo_journal SET before_json=json_set(before_json,'$.eventData.title','B') WHERE op_kind='update';")?;
        change_note(&db, "manual", Some("changed"))?;
        check(&db, "matchedConfirmed", [0, 0, 1, 0, 0, 0, 1])?;
    });
    case!(both_differ, db, current("C", "other"), {
        change_note(&db, "manual", Some("changed"))?;
        check(&db, "matchedConfirmed", [0, 0, 0, 1, 0, 1, 1])?;
    });
    case!(both_same, db, current("B", "changed"), {
        change_note(&db, "manual", Some("changed"))?;
        check(&db, "matchedConfirmed", [1, 0, 0, 0, 0, 1, 1])?;
    });
    case!(missing_current_revision, db, current("B", "N"), {
        sql(
            &db,
            "DELETE FROM narrative_proposal_revisions WHERE id='revised'",
        )?;
        check(&db, "declarationOnly", [0; 7])?;
    });
    case!(cleared_note_is_not_compared, db, current("B", "other"), {
        change_note(&db, "manual", None)?;
        check(&db, "matchedConfirmed", [1, 0, 0, 0, 0, 1, 0])?;
    });
    case!(unchanged_note_is_not_compared, db, current("B", "other"), {
        check(&db, "matchedConfirmed", [1, 0, 0, 0, 0, 1, 0])?;
    });
    case!(current_title_is_used, db, current("B", "N"), {
        check(&db, "matchedConfirmed", [1, 0, 0, 0, 0, 1, 0])?;
    });
    case!(previous_answer_is_not_used, db, with_p("X", false, true), {
        revise(&db, "B")?;
        check(&db, "candidatePending", [0; 7])?;
    });
    case!(
        invalid_initial_payload_excludes_set,
        db,
        current("B", "N"),
        {
            sql(
                &db,
                "UPDATE narrative_proposal_revisions SET payload_json='{' WHERE revision_number=1",
            )?;
            check(&db, "declarationOnly", [0; 7])?;
        }
    );
    case!(empty_project, db, database(), {
        check(&db, "", [0; 7])?;
    });
    case!(agent_note_after_manual, db, current("B", "other"), {
        change_note(&db, "manual", Some("changed"))?;
        change_note(&db, "in-app-agent", Some("agent"))?;
        check(&db, "matchedConfirmed", [1, 0, 0, 0, 0, 1, 0])?;
    });
    case!(mcp_note_after_manual_title, db, current("B", "other"), {
        change_note(&db, "mcp", Some("mcp"))?;
        check(&db, "matchedConfirmed", [1, 0, 0, 0, 0, 1, 0])?;
    });
    case!(absent_creation_is_undeterminable, db, current("B", "N"), {
        sql(&db, "DELETE FROM undo_journal WHERE op_kind='create'")?;
        check(&db, "undeterminable", [0; 7])?;
    });

    fn two(second: &str) -> anyhow::Result<Database> {
        let db = basic()?;
        plan(
            &db,
            "R",
            &[
                proposal("P", "B", &["s1"], false),
                proposal("Q", second, &["s1"], false),
            ],
            None,
        )?;
        revise(&db, "B")?;
        same(&db, "P", "E")?;
        same(&db, "Q", "E")?;
        Ok(db)
    }
    case!(second_title_differs, db, two("C"), {
        check(&db, "matchedConfirmed", [0, 1, 0, 0, 0, 1, 0])?;
    });
    case!(usable_pair_alongside_blob, db, two("C"), {
        sql(&db,"UPDATE narrative_proposal_revisions SET payload_json=CAST(payload_json AS BLOB) WHERE id='revised'")?;
        check(&db, "matchedConfirmed", [0, 1, 0, 0, 0, 1, 0])?;
    });
    case!(two_undeclared_notes, db, two("B"), {
        sql(&db,"UPDATE narrative_proposal_revisions SET payload_json=json_set(payload_json,'$.note','other') WHERE id='revised';
            INSERT INTO narrative_proposal_revisions(id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,created_at,created_by)
            SELECT 'second','Q',2,json_set(payload_json,'$.note','N'),reconciliation_envelope_json,created_at,'test' FROM narrative_proposal_revisions WHERE proposal_id='Q';
            UPDATE narrative_proposals SET current_revision_id='second' WHERE id='Q';
            UPDATE narrative_proposal_decisions SET revision_id='second' WHERE proposal_id='Q'")?;
        check(&db, "matchedConfirmed", [1, 0, 0, 0, 0, 1, 0])?;
    });
    macro_rules! unreadable {
        ($name:ident, $value:literal) => {
            case!($name, db, current("B", "N"), {
                sql(
                    &db,
                    concat!(
                        "UPDATE narrative_proposal_revisions SET payload_json=",
                        $value,
                        " WHERE id='revised'"
                    ),
                )?;
                check(&db, "matchedConfirmed", [0, 0, 0, 0, 1, 0, 0])?;
            });
        };
    }
    unreadable!(malformed_json, "'{'");
    unreadable!(numeric_title, "json_set(payload_json,'$.title',5)");
    unreadable!(array_payload, "'[]'");
    unreadable!(blob_payload, "CAST(payload_json AS BLOB)");
    unreadable!(invalid_utf8, "CAST(x'ff' AS TEXT)");
    unreadable!(invalid_undeclared_note, "json_set(payload_json,'$.note',5)");
}
