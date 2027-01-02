use super::*;
use crate::narrative_extraction::change_feed::restore_fixture_tests::insert_restore_fixture;
use crate::narrative_extraction::chronicle_event_origin::chronicle_event_origin;
use ExtractionStatus::Confirmed;
use FieldMark::Undeterminable;
use HandMadeVerdict::{HandMade, NotHandMade};

const PLACEHOLDER: &str = "新しいイベント";
const AGENT: &str = "in-app-agent";

// 各ケースで 1 になるキーだけを指定する。提案の件数は公開しない。
pub(super) fn response(
    db: &Database,
    project: &str,
    ones: &[&str],
    reason: Option<&str>,
) -> anyhow::Result<()> {
    let mut expected = json!({
        "notHandMade":0, "undeterminable":0, "notCounted":0, "fieldsUndeterminable":0,
        "matchedConfirmed":0, "matchedNotConfirmed":0, "candidatePending":0,
        "notComparable":0, "declarationOnly":0,
        "textSame":0, "titleOnlyDiffers":0, "noteOnlyDiffers":0, "titleAndNoteDiffer":0,
        "textNotComparable":0, "titleCompared":0, "noteCompared":0,
        "notComparableByReason":{
            "sceneNotInScope":0, "runNotCompleted":0, "sceneNotInSnapshot":0,
            "bodyVersionMismatch":0, "unknown":0, "noBoundScene":0
        }
    });
    for key in ones {
        expected[*key] = json!(1);
    }
    if let Some(key) = reason {
        expected["notComparable"] = json!(1);
        expected["notComparableByReason"][key] = json!(1);
    }
    let result = summary(db, project)?;
    text::counts(&result);
    assert_eq!(result, expected);
    Ok(())
}

fn bound(
    id: &str,
    hand_made: HandMadeVerdict,
    title: FieldMark,
    note: FieldMark,
) -> AuthorEventInput {
    AuthorEventInput {
        event_id: id.into(),
        hand_made,
        title,
        note,
        scene_ids: vec!["s1".into()],
    }
}

fn confirmed(input: WorkInput, events: &[AuthorEventInput]) {
    assert_eq!(input.events, events);
    assert_eq!(
        input.scenes,
        [SceneInput {
            scene_id: "s1".into(),
            extraction: Confirmed
        }]
    );
    assert!(input.proposals.is_empty());
    assert!(input.pairs.is_empty());
}

macro_rules! verify {
    ($db:ident, $field:ident, $title:expr, $note:expr) => {{
        let input = check!($db,ZERO,None,$field:1);
        let (key, verdict) = match stringify!($field) {
            "declaration_only" => ("declarationOnly", HandMade),
            "not_counted" => ("notCounted", HandMade),
            "fields_undeterminable" => ("fieldsUndeterminable", HandMade),
            "not_hand_made" => ("notHandMade", NotHandMade),
            "undeterminable" => ("undeterminable", HandMadeVerdict::Undeterminable),
            _ => unreachable!(),
        };
        response(&$db, PROJECT, &[key], None)?;
        confirmed(input, &[bound("E", verdict, $title, $note)]);
    }};
}

struct Entry {
    base: i64,
    result: i64,
    op: &'static str,
    surface: &'static str,
    before: Value,
    after: Value,
}

fn data(title: &str, note: &str, version: i64) -> Value {
    json!({"eventData":{"id":"E","projectId":PROJECT,"title":title,"note":note,"version":version}})
}

fn create(result: i64, title: &str, note: &str) -> Entry {
    Entry {
        base: 0,
        result,
        op: "create",
        surface: "manual",
        before: Value::Null,
        after: data(title, note, result),
    }
}

fn edit(base: i64, result: i64, from: (&str, &str), to: (&str, &str)) -> Entry {
    Entry {
        base,
        result,
        op: "update",
        surface: "manual",
        before: data(from.0, from.1, base),
        after: data(to.0, to.1, result),
    }
}

fn title(base: i64, result: i64, from: &str, to: &str) -> Entry {
    edit(base, result, (from, "N"), (to, "N"))
}

fn participants(base: i64, result: i64) -> Entry {
    Entry {
        base,
        result,
        op: "update",
        surface: "manual",
        before: json!({"eventId":"E","version":base,"participants":[]}),
        after: json!({"eventId":"E","version":result,"participants":[{"codexEntryId":"person","role":"actor"}]}),
    }
}

fn insert(db: &Database, id: &str, at: &str, row: Entry) -> anyhow::Result<()> {
    let text = |value: Value| (!value.is_null()).then(|| value.to_string());
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,
            before_json,after_json,base_version,result_version,created_at)
            VALUES(?1,?2,?3,'event','E',?4,?5,?6,?7,?8,?9)",
            params![
                id,
                PROJECT,
                row.surface,
                row.op,
                text(row.before),
                text(row.after),
                row.base,
                row.result,
                at
            ],
        )?;
        Ok(())
    })
}

fn history(
    version: i64,
    title: &str,
    note: &str,
    rows: impl IntoIterator<Item = Entry>,
) -> anyhow::Result<Database> {
    let db = basic()?;
    db.with_conn(|conn| {
        conn.execute("DELETE FROM undo_journal WHERE entity_id='E'", [])?;
        conn.execute(
            "UPDATE events SET version=?1,title=?2,note=?3 WHERE id='E'",
            params![version, title, note],
        )?;
        Ok(())
    })?;
    for (i, row) in rows.into_iter().enumerate() {
        insert(&db, &i.to_string(), OLD, row)?;
    }
    Ok(db)
}

case!(
    undo_only_edit,
    db,
    history(3, "A", "N", [create(3, "A", "N"), title(3, 2, "A", "B")]),
    {
        verify!(db, not_counted, NotChanged, NotChanged);
    }
);
case!(
    undo_second_edit,
    db,
    history(
        4,
        "B",
        "N",
        [
            create(1, "A", "N"),
            title(1, 4, "A", "B"),
            title(4, 3, "B", "C")
        ]
    ),
    {
        verify!(db, declaration_only, AuthorChanged, NotChanged);
    }
);
case!(
    redo_second_edit,
    db,
    history(
        5,
        "C",
        "N",
        [
            create(1, "A", "N"),
            title(1, 4, "A", "B"),
            title(4, 5, "B", "C")
        ]
    ),
    {
        verify!(db, declaration_only, AuthorChanged, NotChanged);
    }
);

fn two_edits(first: &'static str, second: &'static str) -> anyhow::Result<Database> {
    history(
        3,
        "C",
        "N",
        [
            create(1, "A", "N"),
            Entry {
                surface: first,
                ..title(1, 2, "A", "B")
            },
            Entry {
                surface: second,
                ..title(2, 3, "B", "C")
            },
        ],
    )
}
case!(agent_after_manual, db, two_edits("manual", AGENT), {
    verify!(db, not_counted, NotChanged, NotChanged);
});
case!(manual_prefix, db, two_edits("manual", "manual-like"), {
    verify!(db, not_counted, NotChanged, NotChanged);
});
case!(manual_after_agent, db, two_edits(AGENT, "manual"), {
    verify!(db, declaration_only, AuthorChanged, NotChanged);
});
case!(creation_without_edit, db, basic(), {
    sql(&db, "DELETE FROM undo_journal WHERE op_kind='update'")?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(edit_without_creation, db, basic(), {
    sql(&db, "DELETE FROM undo_journal WHERE op_kind='create'")?;
    verify!(db, undeterminable, Undeterminable, Undeterminable);
});
case!(
    undo_two_manual_edits,
    db,
    history(
        6,
        "B",
        "N",
        [
            create(1, "A", "N"),
            Entry {
                surface: AGENT,
                ..title(1, 6, "A", "B")
            },
            title(6, 5, "B", "C"),
            title(5, 4, "C", "D")
        ]
    ),
    {
        verify!(db, not_counted, NotChanged, NotChanged);
    }
);
case!(
    participants_between_edits,
    db,
    history(
        4,
        "B",
        "M",
        [
            create(1, "A", "N"),
            title(1, 2, "A", "B"),
            participants(2, 3),
            edit(3, 4, ("B", "N"), ("B", "M"))
        ]
    ),
    {
        verify!(db, declaration_only, AuthorChanged, AuthorChanged);
    }
);

fn bulk_date(db: &Database) -> anyhow::Result<()> {
    crate::chronicle_bulk::agent_chronicle_bulk_mutate_impl(
        db,
        serde_json::from_value(json!({
            "projectId":PROJECT,"sessionId":"test","requestId":"date","surface":"manual",
            "operations":[{"kind":"eventSetDate","eventId":"E","baseVersion":2,"startTime":30,
                "startGranularity":"day","endGranularity":"none"}]
        }))?,
    )?;
    Ok(())
}
case!(bulk_after_title, db, basic(), {
    bulk_date(&db)?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(bulk_undo_restores_the_title_verdict, db, basic(), {
    bulk_date(&db)?;
    let journal: String = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT id FROM undo_journal WHERE entity_kind='chronicle_bulk'",
            [],
            |r| r.get(0),
        )?)
    })?;
    crate::agent_writes::agent_undo_journal_impl(
        &db,
        serde_json::from_value(json!({
            "projectId":PROJECT,"sessionId":"test","requestId":"undo-date","journalId":journal,
            "direction":"undo","origin":"undo","authorityRoute":"history-replay",
            "caller":"undo-redo-command",
            "controls":["original-transaction","journal-lineage","typed-writer","occ",
                "change-event","change-feed"]
        }))?,
    )?;
    verify!(db, declaration_only, AuthorChanged, NotChanged);
});
case!(title_after_bulk, db, basic(), {
    bulk_date(&db)?;
    insert(&db, "last", NEW, title(3, 4, "B", "C"))?;
    sql(&db, "UPDATE events SET version=4,title='C'")?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(
    note_after_bulk,
    db,
    history(
        2,
        "B",
        "N1",
        [create(1, "B", "N0"), edit(1, 2, ("B", "N0"), ("B", "N1"))]
    ),
    {
        bulk_date(&db)?;
        insert(&db, "last", NEW, edit(3, 4, ("B", "N1"), ("B", "N2")))?;
        sql(&db, "UPDATE events SET version=4,note='N2'")?;
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);

fn legacy(mut row: Entry) -> Entry {
    for snapshot in [&mut row.before, &mut row.after] {
        if let Some(data) = snapshot.get_mut("eventData").and_then(Value::as_object_mut) {
            data.remove("version");
        }
    }
    row
}
case!(
    legacy_title_edit,
    db,
    history(
        2,
        "B",
        "N",
        [create(1, "A", "N"), legacy(title(1, 2, "A", "B"))]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    legacy_unchanged_fields,
    db,
    history(
        3,
        "B",
        "N",
        [
            create(1, "A", "N"),
            title(1, 2, "A", "B"),
            legacy(title(2, 3, "B", "B"))
        ]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    title_after_reverse_edge,
    db,
    history(
        3,
        "C",
        "N",
        [
            create(1, "A", "N"),
            title(4, 2, "A", "A"),
            title(2, 3, "A", "C")
        ]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    reverse_edge_with_path_to_creation,
    db,
    history(
        3,
        "C",
        "N",
        [
            create(1, "A", "N"),
            title(1, 4, "A", "A"),
            title(4, 2, "A", "A"),
            title(2, 3, "A", "C")
        ]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    legacy_creation,
    db,
    history(0, "B", "N", [legacy(create(0, "B", "N"))]),
    {
        verify!(db, not_counted, NotChanged, NotChanged);
    }
);
case!(
    simultaneous_edits,
    db,
    history(3, "C", "N", [create(1, "A", "N")]),
    {
        insert(&db, "2", NEW, title(1, 2, "A", "B"))?;
        insert(&db, "1", NEW, title(2, 3, "B", "C"))?;
        verify!(db, declaration_only, AuthorChanged, NotChanged);
    }
);

fn restored() -> anyhow::Result<Database> {
    let db = database()?;
    scene(&db, "s1")?;
    sql(
        &db,
        "INSERT INTO narrative_semantic_epochs(id,project_id,epoch_number,reason,created_at)
        VALUES('restored','project-1',1,'restore','2026-12-01T10:00:00Z')",
    )?;
    event(&db, "E", "B", &["s1"])?;
    sql(
        &db,
        "UPDATE undo_journal SET created_at='2026-12-01T10:00:01Z' WHERE op_kind='update'",
    )?;
    run(&db, "R", &["s1"], NEW)?;
    Ok(db)
}
case!(restore_epoch, db, restored(), {
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});

case!(restore_covers_edits_before_and_after, db, restored(), {
    event(&db, "F", "D", &["s1"])?;
    db.with_conn(|conn| {
        let edits: (String, String) = conn.query_row(
            "SELECT early.entity_id, late.entity_id FROM narrative_semantic_epochs e
             JOIN undo_journal early ON early.project_id=e.project_id AND early.created_at<e.created_at
             JOIN undo_journal late ON late.project_id=e.project_id AND late.created_at>e.created_at
             WHERE e.reason='restore' AND early.op_kind='update' AND late.op_kind='update'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(edits, ("F".into(), "E".into()));
        Ok(())
    })?;
    let input = check!(db,ZERO,None,fields_undeterminable:2);
    assert_eq!(summary(&db, PROJECT)?["fieldsUndeterminable"], 2);
    confirmed(
        input,
        &[
            bound("E", HandMade, Undeterminable, Undeterminable),
            bound("F", HandMade, Undeterminable, Undeterminable),
        ],
    );
});

fn marker(db: &Database, project: &str, sequence: Option<i64>) -> anyhow::Result<()> {
    db.with_conn(|conn| insert_restore_fixture(conn, project, sequence, OLD))
}
case!(restore_marker, db, basic(), {
    marker(&db, PROJECT, Some(1))?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(different_marker_sequence, db, basic(), {
    marker(&db, PROJECT, Some(2))?;
    verify!(db, declaration_only, AuthorChanged, NotChanged);
});
case!(another_project_marker, db, basic(), {
    sql(
        &db,
        "INSERT INTO projects(id,title) VALUES('project-2','Other')",
    )?;
    marker(&db, "project-2", Some(1))?;
    verify!(db, declaration_only, AuthorChanged, NotChanged);
});
case!(restore_transaction_only, db, basic(), {
    marker(&db, PROJECT, None)?;
    verify!(db, declaration_only, AuthorChanged, NotChanged);
});
case!(later_manual_title, db, restored(), {
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    db.with_conn(|conn| {
        let times:(String,String)=conn.query_row("SELECT e.created_at,j.created_at FROM narrative_semantic_epochs e
            JOIN undo_journal j ON j.project_id=e.project_id WHERE e.reason='restore' AND j.op_kind='update' AND j.surface='manual'",
            [],|r|Ok((r.get(0)?,r.get(1)?)))?;
        assert_eq!(times,(OLD.into(),NEW.into()));
        Ok(())
    })?;
});

case!(
    legacy_equal_versions,
    db,
    history(
        0,
        "B",
        "N",
        [legacy(create(0, "A", "N")), legacy(title(0, 0, "A", "B"))]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, NotChanged);
    }
);
fn normalized(row: Entry) -> Entry {
    Entry {
        base: 1,
        result: 1,
        ..row
    }
}
case!(
    edit_after_normalization,
    db,
    history(
        2,
        "C",
        "N",
        [
            normalized(create(0, "A", "N")),
            normalized(title(0, 0, "A", "A")),
            title(1, 2, "A", "C")
        ]
    ),
    {
        verify!(db, declaration_only, AuthorChanged, NotChanged);
    }
);
case!(
    normalized_creation_same_title,
    db,
    history(1, "B", "N", [normalized(create(0, "B", "N"))]),
    {
        verify!(db, not_counted, NotChanged, NotChanged);
    }
);
case!(
    normalized_creation_other_title,
    db,
    history(1, "B", "N", [normalized(create(0, "A", "N"))]),
    {
        verify!(db, fields_undeterminable, Undeterminable, NotChanged);
    }
);
case!(
    scene_link_after_participants,
    db,
    history(
        3,
        "B",
        "N",
        [
            create(1, "A", "N"),
            title(1, 2, "A", "B"),
            participants(2, 3)
        ]
    ),
    {
        let link = |linked| json!({"snapshotKind":"sceneEventLinkBatch","eventId":"E","sceneIds":["s1"],"linked":linked});
        insert(
            &db,
            "link",
            NEW,
            Entry {
                base: 3,
                result: 3,
                op: "update",
                surface: "manual",
                before: link(false),
                after: link(true),
            },
        )?;
        verify!(db, declaration_only, AuthorChanged, NotChanged);
    }
);
case!(before_without_note, db, basic(), {
    sql(&db,"UPDATE undo_journal SET before_json=json_remove(before_json,'$.eventData.note') WHERE op_kind='update'")?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(
    participants_after_title,
    db,
    history(
        3,
        "B",
        "N",
        [
            create(1, "A", "N"),
            title(1, 2, "A", "B"),
            participants(2, 3)
        ]
    ),
    {
        verify!(db, declaration_only, AuthorChanged, NotChanged);
    }
);
case!(
    placeholder_with_partial_history,
    db,
    history(
        3,
        PLACEHOLDER,
        "N1",
        [
            create(1, PLACEHOLDER, "N0"),
            edit(1, 2, (PLACEHOLDER, "N0"), (PLACEHOLDER, "N0")),
            edit(2, 3, (PLACEHOLDER, "N0"), (PLACEHOLDER, "N1"))
        ]
    ),
    {
        sql(&db,"UPDATE undo_journal SET before_json=json_remove(before_json,'$.eventData.note') WHERE result_version=2")?;
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    unchanged_cycle,
    db,
    history(
        3,
        "B",
        "N",
        [
            create(1, "B", "N"),
            title(2, 3, "B", "B"),
            title(3, 2, "B", "B")
        ]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    nondecreasing_base,
    db,
    history(
        3,
        "B",
        "N",
        [
            create(1, "B", "N"),
            title(5, 3, "B", "B"),
            title(1, 5, "B", "B")
        ]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    reverse_manual_edit,
    db,
    history(
        2,
        "B",
        "N1",
        [create(1, "A", "N0"), edit(3, 2, ("A", "N0"), ("B", "N1"))]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    multiple_creations,
    db,
    history(3, "B", "N", [create(1, "B", "N"), create(3, "B", "N")]),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    multiple_creations_before_manual_edit_of_both_fields,
    db,
    history(
        3,
        "B",
        "N",
        [
            create(1, "A", "M"),
            create(2, "A", "M"),
            edit(2, 3, ("A", "M"), ("B", "N"))
        ]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    creation_event_identity,
    db,
    history(1, "B", "N", [create(1, "B", "N")]),
    {
        sql(
            &db,
            "UPDATE undo_journal SET after_json=json_set(after_json,'$.eventData.id','E2')",
        )?;
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    creation_project_identity,
    db,
    history(1, "B", "N", [create(1, "B", "N")]),
    {
        sql(
            &db,
            "UPDATE undo_journal SET after_json=json_set(after_json,'$.eventData.projectId','P2')",
        )?;
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(simultaneous_creations, db, history(1, "B", "N", []), {
    let mut agent = create(1, "B", "N");
    agent.surface = AGENT;
    insert(&db, "1", OLD, agent)?;
    insert(&db, "0", OLD, create(1, "B", "N"))?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(
    placeholder_after_value,
    db,
    history(
        2,
        PLACEHOLDER,
        "N",
        [
            create(1, PLACEHOLDER, "N"),
            title(1, 2, PLACEHOLDER, "New event")
        ]
    ),
    {
        verify!(db, fields_undeterminable, Undeterminable, NotChanged);
    }
);
case!(edit_event_identity, db, basic(), {
    sql(&db,"UPDATE undo_journal SET after_json=json_set(after_json,'$.eventData.id','E2') WHERE op_kind='update'")?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(edit_project_identity, db, basic(), {
    sql(&db,"UPDATE undo_journal SET after_json=json_set(after_json,'$.eventData.projectId','P2') WHERE op_kind='update'")?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(edit_before_event_identity, db, basic(), {
    sql(&db,"UPDATE undo_journal SET before_json=json_set(before_json,'$.eventData.id','E2') WHERE op_kind='update'")?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(edit_before_project_identity, db, basic(), {
    sql(&db,"UPDATE undo_journal SET before_json=json_set(before_json,'$.eventData.projectId','P2') WHERE op_kind='update'")?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(numeric_before_note, db, basic(), {
    sql(&db,"UPDATE undo_journal SET before_json=json_set(before_json,'$.eventData.note',3) WHERE op_kind='update'")?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(
    participant_after_identity,
    db,
    history(2, "A", "N", [create(1, "A", "N"), participants(1, 2)]),
    {
        sql(&db,"UPDATE undo_journal SET after_json=json_set(after_json,'$.eventId','E2') WHERE op_kind='update'")?;
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(
    participant_before_identity,
    db,
    history(2, "A", "N", [create(1, "A", "N"), participants(1, 2)]),
    {
        sql(&db,"UPDATE undo_journal SET before_json=json_set(before_json,'$.eventId','E2') WHERE op_kind='update'")?;
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(imported_creation, db, basic(), {
    sql(
        &db,
        "UPDATE undo_journal SET surface='import' WHERE op_kind='create'",
    )?;
    verify!(db, not_hand_made, AuthorChanged, NotChanged);
});

// 適用元は旧い run の提案であり、今の提案には含めない。
fn application(db: &Database, event_id: &str, blob: bool) -> anyhow::Result<()> {
    run(db, "source", &["s1"], OLD)?;
    let set = plan(
        db,
        "source",
        &[proposal("P", "Other", &["s1"], false)],
        None,
    )?;
    decision(db, "P", "approved", "{}")?;
    db.with_conn(|conn| {
        conn.execute("INSERT INTO narrative_apply_commits(id,project_id,run_id,proposal_set_id,request_id,plan_digest,status,created_at,completed_at)
            VALUES('commit',?1,'source',?2,'request','digest','committed',?3,?3)",params![PROJECT,set,OLD])?;
        assert_eq!(conn.execute("INSERT INTO narrative_proposal_applications(id,commit_id,proposal_id,revision_id,
            applied_entity_kind,applied_entity_id,created_at,application_kind)
            SELECT 'application','commit',id,CASE WHEN ?1 THEN CAST(current_revision_id AS BLOB) ELSE current_revision_id END,
            'event',?2,?3,'normal' FROM narrative_proposals WHERE id='P'",params![blob,event_id,OLD])?,1);
        Ok(())
    })?;
    run(db, "current", &["s1"], NEW)?;
    Ok(())
}
case!(applied_event, db, database(), {
    scene(&db, "s1")?;
    event(&db, "E", "B", &["s1"])?;
    sql(&db, "DELETE FROM undo_journal WHERE op_kind='create'")?;
    application(&db, "E", false)?;
    verify!(db, not_hand_made, Undeterminable, Undeterminable);
    db.with_conn(|conn| {
        assert_eq!(
            chronicle_event_origin(conn, PROJECT, "E")?
                .unwrap()
                .proposal_id,
            "P"
        );
        Ok(())
    })?;
});
case!(agent_creation_manual_edit, db, basic(), {
    sql(
        &db,
        "UPDATE undo_journal SET surface='in-app-agent' WHERE op_kind='create'",
    )?;
    verify!(db, not_hand_made, AuthorChanged, NotChanged);
});
case!(
    two_placeholders,
    db,
    history(
        2,
        "New event",
        "N",
        [
            create(1, PLACEHOLDER, "N"),
            title(1, 2, PLACEHOLDER, "New event")
        ]
    ),
    {
        verify!(db, not_counted, NotChanged, NotChanged);
    }
);
case!(
    placeholder_to_title,
    db,
    history(
        2,
        "B",
        "N",
        [create(1, PLACEHOLDER, "N"), title(1, 2, PLACEHOLDER, "B")]
    ),
    {
        verify!(db, declaration_only, AuthorChanged, NotChanged);
    }
);
case!(
    placeholder_with_note_edit,
    db,
    history(
        2,
        PLACEHOLDER,
        "N1",
        [
            create(1, PLACEHOLDER, "N0"),
            edit(1, 2, (PLACEHOLDER, "N0"), (PLACEHOLDER, "N1"))
        ]
    ),
    {
        verify!(db, declaration_only, NotChanged, AuthorChanged);
    }
);
case!(journal_retention, db, basic(), {
    sql(&db,"UPDATE undo_journal SET created_at=CASE op_kind WHEN 'create' THEN datetime('now','-91 days') ELSE datetime('now') END")?;
    let removed = db.prune_old_logs(90)?;
    verify!(db, undeterminable, Undeterminable, Undeterminable);
    assert_eq!(removed, 1);
});

fn empty(input: WorkInput) {
    assert!(input.events.is_empty());
    assert!(input.scenes.is_empty());
    assert!(input.proposals.is_empty());
    assert!(input.pairs.is_empty());
}
case!(deleted_event, db, basic(), {
    sql(&db, "DELETE FROM events WHERE id='E'")?;
    let input = check!(db, ZERO, None);
    response(&db, PROJECT, &[], None)?;
    empty(input);
});
case!(bulk_json_versions, db, basic(), {
    bulk_date(&db)?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    db.with_conn(|conn| {
        let count:i64=conn.query_row("SELECT count(*) FROM undo_journal j JOIN events e ON e.project_id=j.project_id
            WHERE j.entity_kind='chronicle_bulk' AND j.entity_id=j.id AND j.base_version=0 AND j.result_version=1
              AND json_extract(j.before_json,'$.events[0].eventId')=e.id AND json_extract(j.after_json,'$.events[0].eventId')=e.id
              AND json_extract(j.before_json,'$.events[0].fields.version')=2 AND json_extract(j.after_json,'$.events[0].fields.version')=3
              AND json_extract(j.after_json,'$.events[0].fields.startTime')=30 AND e.start_time=30 AND e.title='B' AND e.version=3",
            [],|r|r.get(0))?;
        assert_eq!(count,1);
        Ok(())
    })?;
});
case!(absent_project, db, database(), {
    for project in ["project-absent", PROJECT] {
        let input = check_project(&db, project, ReconcileCounts::default(), None, ZERO)?;
        response(&db, project, &[], None)?;
        empty(input);
    }
});
case!(
    same_title_input,
    db,
    history(2, "A", "N", [create(1, "A", "N"), title(1, 2, "A", "A")]),
    {
        verify!(db, not_counted, NotChanged, NotChanged);
    }
);
case!(
    undo_deletion,
    db,
    history(
        2,
        "A",
        "N",
        [
            create(2, "A", "N"),
            Entry {
                base: 2,
                result: 0,
                op: "delete",
                surface: "manual",
                before: data("A", "N", 2),
                after: Value::Null
            }
        ]
    ),
    {
        verify!(db, not_counted, NotChanged, NotChanged);
    }
);
case!(null_note, db, basic(), {
    sql(
        &db,
        "UPDATE events SET note=NULL;
        UPDATE undo_journal SET after_json=json_set(after_json,'$.eventData.note',NULL),
            before_json=json_set(before_json,'$.eventData.note',NULL)",
    )?;
    verify!(db, declaration_only, AuthorChanged, NotChanged);
});
case!(missing_after_note_with_null_before, db, basic(), {
    sql(
        &db,
        "UPDATE events SET note=NULL;
        UPDATE undo_journal SET after_json=json_set(after_json,'$.eventData.note',NULL) WHERE op_kind='create';
        UPDATE undo_journal SET before_json=json_set(before_json,'$.eventData.note',NULL),
            after_json=json_remove(after_json,'$.eventData.note') WHERE op_kind='update'",
    )?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(edit_without_note_key, db, basic(), {
    sql(
        &db,
        "UPDATE undo_journal SET before_json=json_remove(before_json,'$.eventData.note'),
        after_json=json_remove(after_json,'$.eventData.note') WHERE op_kind='update'",
    )?;
    verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
});
case!(
    participant_base_gap,
    db,
    history(3, "A", "N", [create(1, "A", "N"), participants(2, 3)]),
    {
        verify!(db, fields_undeterminable, Undeterminable, Undeterminable);
    }
);
case!(origin_type_per_event, db, database(), {
    scene(&db, "s1")?;
    event(&db, "E1", "B", &["s1"])?;
    event(&db, "E2", "B", &["s1"])?;
    application(&db, "E1", true)?;
    response(&db, PROJECT, &["undeterminable", "declarationOnly"], None)?;
    let input = check!(db,ZERO,None,undeterminable:1,declaration_only:1);
    confirmed(
        input,
        &[
            bound(
                "E1",
                HandMadeVerdict::Undeterminable,
                AuthorChanged,
                NotChanged,
            ),
            bound("E2", HandMade, AuthorChanged, NotChanged),
        ],
    );
    db.with_conn(|conn| {
        assert!(matches!(
            chronicle_event_origin(conn, PROJECT, "E1"),
            Err(rusqlite::Error::InvalidColumnType(
                1,
                _,
                rusqlite::types::Type::Blob
            ))
        ));
        assert!(chronicle_event_origin(conn, PROJECT, "E2")?.is_none());
        Ok(())
    })?;
});
