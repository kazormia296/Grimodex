use serde_json::json;

use super::*;

const PROJECT: &str = "project-1";
const FOLDER: &str = "folder-1";
const SURFACE: &str = "codex/structure-extract";
const OLD: &str = "2026-11-01T00:00:00.000Z";
const NEW: &str = "2026-11-02T00:00:00.000Z";
const DIALOG: &str = "codex-structure-extract-dialog";
const RESOLVE: &str = "codex-structure-extract";
const CARRYOVER: &str = "codex-structure-carryover";

fn fixture(seed: impl FnOnce(&Connection) -> anyhow::Result<()>) -> Database {
    let db = crate::test_support::current_schema_memory().expect("current-schema fixture");
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES (?1, 'One'), ('project-2', 'Two')",
            [PROJECT],
        )?;
        seed(conn)
    })
    .expect("seed database");
    db
}

fn run(
    conn: &Connection,
    id: &str,
    created: &str,
    scope: (&str, &str, &str, &str),
    set_kind: &str,
    artifact: bool,
) -> anyhow::Result<()> {
    let (project, surface, status, scope_json) = scope;
    let summary = json!({
        "catalog": {
            "entities": [
                {"ref":"K0001", "sourceKey":"entry-z", "name":"PRIVATE_CATALOG_NAME",
                 "aliases":["PRIVATE_CATALOG_ALIAS"], "typeRef":"T0001", "expectedVersion":1},
                {"ref":"K0002", "sourceKey":"entry-a", "name":"Other", "aliases":[]},
                {"ref":"K0003", "sourceKey":"entry-z", "name":"Same ID", "aliases":[]}
            ],
            "types": [
                {"ref":"T0001", "slug":"character", "label":"PRIVATE_TYPE_LABEL"},
                {"ref":"T0002", "slug":"place"},
                {"ref":"T0003", "slug":"character"}
            ]
        },
        "existingRelations": ["PRIVATE_RELATIONS"]
    });
    conn.execute(
        "INSERT INTO narrative_extraction_runs
            (id, project_id, surface_path_id, scope_json, spec_json, spec_digest, status, created_at)
         VALUES (?1, ?2, ?3, ?4, '{}', 'fixture', ?5, ?6)",
        params![id, project, surface, scope_json, status, created],
    )?;
    conn.execute(
        "INSERT INTO narrative_proposal_sets
            (id, run_id, project_id, set_kind, summary_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![
            format!("{id}-set"),
            id,
            project,
            set_kind,
            summary.to_string(),
            created
        ],
    )?;
    if artifact {
        conn.execute(
            "INSERT INTO narrative_extraction_artifacts
                (id, run_id, artifact_kind, payload_json, created_at)
             VALUES (?1, ?2, ?3, 'PRIVATE_ARTIFACT_WITH_INVALID_JSON', ?4)",
            params![format!("{id}-artifact"), id, REVIEW_ARTIFACT_KIND, created],
        )?;
    }
    Ok(())
}

fn target_run(conn: &Connection, id: &str, created: &str, artifact: bool) -> anyhow::Result<()> {
    run(
        conn,
        id,
        created,
        (
            PROJECT,
            SURFACE,
            "completed",
            r#"{"folderId":"folder-1","sceneIds":["scene-1"]}"#,
        ),
        REVIEW_SET_KIND,
        artifact,
    )
}

fn create_new(summary: Value) -> Value {
    json!({"kind":"create-new", "entry":{"name":"PRIVATE_ENTRY_NAME", "aliases":[], "summary":summary}})
}

fn bind_existing(reference: &str, aliases: &[&str], summary: Value) -> Value {
    json!({"kind":"bind-existing", "entityRef":reference,
           "enrichment":{"aliasesToAdd":aliases, "summary":summary}})
}

fn unresolved(refs: &[&str]) -> Value {
    json!({"kind":"unresolved", "allowCreateNew":true, "candidates":refs.iter().map(
        |reference| json!({"ref":reference, "score":1.0})
    ).collect::<Vec<_>>()})
}

fn payload(surface: &str, binding: Value) -> Value {
    json!({
        "version":1,
        "reviewPayload":{
            "narrativeEntityId":"PRIVATE_ENTITY",
            "canonicalName":surface,
            "aliases":[],
            "coarseClass":"person",
            "typeResolution":{"status":"resolved","typeRef":"T0001"},
            "binding":binding,
            "evidence":"PRIVATE_REVIEW_EVIDENCE",
            "body":"PRIVATE_BODY"
        },
        "compiledOperation":{"text":"PRIVATE_COMPILED"},
        "reconciliationEnvelope":{"evidence":"PRIVATE_ENVELOPE"}
    })
}

fn proposal(
    conn: &Connection,
    run: &str,
    id: &str,
    kind: &str,
    created: &str,
) -> anyhow::Result<()> {
    conn.execute(
        "INSERT INTO narrative_proposals
            (id, proposal_set_id, proposal_key, kind, payload_json, created_at, updated_at)
         VALUES (?1, ?2, ?1, ?3, '{}', ?4, ?4)",
        params![id, format!("{run}-set"), kind, created],
    )?;
    Ok(())
}

fn revision(
    conn: &Connection,
    id: &str,
    number: i64,
    by: &str,
    payload: &Value,
) -> anyhow::Result<()> {
    let revision_id = format!("{id}-r{number}");
    let json = payload.to_string();
    conn.execute(
        "INSERT INTO narrative_proposal_revisions
            (id, proposal_id, revision_number, payload_json, created_at, created_by,
             reconciliation_envelope_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            revision_id,
            id,
            number,
            json,
            NEW,
            by,
            json!({"evidence":"PRIVATE_RECONCILIATION"}).to_string()
        ],
    )?;
    conn.execute(
        "UPDATE narrative_proposals
         SET current_revision_id = ?2, payload_json = ?3, status = 'unreviewed' WHERE id = ?1",
        params![id, revision_id, json],
    )?;
    Ok(())
}

fn entity(
    conn: &Connection,
    run: &str,
    id: &str,
    created: &str,
    payload: &Value,
) -> anyhow::Result<()> {
    proposal(conn, run, id, ENTITY_PROPOSAL_KIND, created)?;
    revision(conn, id, 1, "system", payload)
}

fn decide(
    conn: &Connection,
    id: &str,
    number: i64,
    stamp: (&str, &str),
    decision: &str,
    actor: &str,
    metadata: Value,
) -> anyhow::Result<()> {
    let (created, suffix) = stamp;
    conn.execute(
        "INSERT INTO narrative_proposal_decisions
            (id, proposal_id, revision_id, decision, decision_json, created_at, created_by, actor_kind)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![format!("{id}-{suffix}"), id, format!("{id}-r{number}"),
                decision, metadata.to_string(), created, DIALOG, actor],
    )?;
    conn.execute(
        "UPDATE narrative_proposals SET status = ?2 WHERE id = ?1 AND current_revision_id = ?3",
        params![id, decision, format!("{id}-r{number}")],
    )?;
    Ok(())
}

fn input() -> CodexCarryoverSourcePayload {
    CodexCarryoverSourcePayload {
        project_id: PROJECT.into(),
        folder_id: FOLDER.into(),
    }
}

fn output(db: &Database) -> Value {
    serde_json::to_value(narrative_extraction_codex_carryover_source(db, input()).unwrap()).unwrap()
}

fn proposal_ids(value: &Value) -> Vec<&str> {
    value["judgments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|judgment| judgment["source"]["proposalId"].as_str().unwrap())
        .collect()
}

#[test]
fn serializes_only_the_contracted_fields_and_performs_no_writes() {
    let db = fixture(|conn| {
        target_run(conn, "run", NEW, true)?;
        entity(
            conn,
            "run",
            "entity",
            OLD,
            &payload("Original", create_new(json!("old summary"))),
        )?;
        let mut edited = payload(
            "Revised",
            bind_existing(
                "K0002",
                &["Revised", "PRIVATE_OTHER_ENRICHMENT"],
                json!({"kind":"leave"}),
            ),
        );
        edited["reviewPayload"]["typeResolution"] =
            json!({"status":"ambiguous","candidates":["T0002","T0001"]});
        edited["reviewPayload"]["aliases"] = json!([
            {"status":"explicit","surface":"Alias 2"},
            {"status":"coreference-only","surface":"PRIVATE_COREFERENCE"},
            {"status":"explicit","surface":"Alias 1"},
            {"status":"user-confirmation-required","surface":"PRIVATE_UNCONFIRMED"}
        ]);
        revision(conn, "entity", 2, CARRYOVER, &edited)?;
        decide(
            conn,
            "entity",
            2,
            (NEW, "a"),
            "held",
            "ai",
            json!({"source":"carryover","note":"PRIVATE_DECISION"}),
        )
    });
    let before = db
        .with_conn(|conn| {
            conn.execute_batch("PRAGMA query_only = ON")?;
            Ok(conn.total_changes())
        })
        .unwrap();

    let result = output(&db);
    assert_eq!(
        result,
        json!({
            "latestRunId":"run",
            "judgments":[{
                "key":{"surface":"Original","binding":{"kind":"create-new"},
                       "type":{"status":"resolved","slug":"character"}},
                "decision":"held",
                "edits":{"canonicalName":"Revised","summary":null,
                         "type":{"status":"ambiguous","slugs":["place","character"]},
                         "aliases":["Alias 2","Alias 1"],"addSurfaceAlias":true,
                         "binding":{"kind":"bind-existing","entryId":"entry-a"}},
                "source":{"runId":"run","proposalId":"entity","carried":true}
            }],
            "truncated":false
        })
    );
    assert!(!result.to_string().contains("PRIVATE_"));
    assert_eq!(
        db.with_conn(|conn| Ok(conn.total_changes())).unwrap(),
        before
    );
}

#[test]
fn validates_exact_camel_case_input() {
    assert!(
        serde_json::from_value::<CodexCarryoverSourcePayload>(json!({
            "projectId":PROJECT, "folderId":FOLDER
        }))
        .is_ok()
    );
    for invalid in [
        json!({"projectId":PROJECT,"folderId":FOLDER,"extra":false}),
        json!({"project_id":PROJECT,"folderId":FOLDER}),
        json!({"projectId":PROJECT,"folderId":42}),
    ] {
        assert!(serde_json::from_value::<CodexCarryoverSourcePayload>(invalid).is_err());
    }
    let db = fixture(|_| Ok(()));
    for (project_id, folder_id, field) in [
        ("", FOLDER, "projectId"),
        (" project-1", FOLDER, "projectId"),
        (PROJECT, "", "folderId"),
        (PROJECT, "folder-1\u{feff}", "folderId"),
    ] {
        let payload = CodexCarryoverSourcePayload {
            project_id: project_id.into(),
            folder_id: folder_id.into(),
        };
        assert_eq!(
            narrative_extraction_codex_carryover_source(&db, payload)
                .unwrap_err()
                .to_string(),
            format!("NEX_SOURCE_KEY_INVALID: {field} must be a non-empty exact string")
        );
    }
    assert_eq!(
        output(&db),
        json!({"latestRunId":null,"judgments":[],"truncated":false})
    );
}

#[test]
fn scopes_runs_before_limiting_and_finds_the_latest_reopenable_run() {
    let db = fixture(|conn| {
        target_run(conn, "a-rejected", OLD, true)?;
        entity(
            conn,
            "a-rejected",
            "rejected",
            OLD,
            &payload("Rejected", create_new(Value::Null)),
        )?;
        decide(
            conn,
            "rejected",
            1,
            (OLD, "a"),
            "rejected",
            "human",
            json!({}),
        )?;
        target_run(conn, "z-no-artifact", NEW, false)?;
        entity(
            conn,
            "z-no-artifact",
            "latest-edit",
            OLD,
            &payload("New", create_new(Value::Null)),
        )?;
        revision(
            conn,
            "latest-edit",
            2,
            DIALOG,
            &payload("New name", create_new(Value::Null)),
        )?;
        target_run(conn, "z-no-proposals", NEW, true)?;
        for (id, scope, set_kind) in [
            (
                "z-wrong-project",
                (
                    "project-2",
                    SURFACE,
                    "completed",
                    r#"{"folderId":"folder-1"}"#,
                ),
                REVIEW_SET_KIND,
            ),
            (
                "z-wrong-folder",
                (PROJECT, SURFACE, "completed", r#"{"folderId":"folder-10"}"#),
                REVIEW_SET_KIND,
            ),
            (
                "z-no-folder",
                (PROJECT, SURFACE, "completed", r#"{"note":"folder-1"}"#),
                REVIEW_SET_KIND,
            ),
            (
                "z-bad-json",
                (PROJECT, SURFACE, "completed", r#"{"folderId":"folder-1""#),
                REVIEW_SET_KIND,
            ),
            (
                "z-array-folder",
                (
                    PROJECT,
                    SURFACE,
                    "completed",
                    r#"{"folderId":["folder-1"]}"#,
                ),
                REVIEW_SET_KIND,
            ),
            (
                "z-cancelled",
                (PROJECT, SURFACE, "cancelled", r#"{"folderId":"folder-1"}"#),
                REVIEW_SET_KIND,
            ),
            (
                "z-wrong-surface",
                (
                    PROJECT,
                    "chronicle/extract",
                    "completed",
                    r#"{"folderId":"folder-1"}"#,
                ),
                REVIEW_SET_KIND,
            ),
            (
                "z-wrong-set",
                (PROJECT, SURFACE, "completed", r#"{"folderId":"folder-1"}"#),
                "other",
            ),
        ] {
            run(conn, id, NEW, scope, set_kind, true)?;
            entity(conn, id, id, OLD, &payload(id, create_new(Value::Null)))?;
            decide(conn, id, 1, (OLD, "a"), "rejected", "human", json!({}))?;
        }
        run(
            conn,
            "numeric-folder",
            NEW,
            (PROJECT, SURFACE, "completed", r#"{"folderId":12}"#),
            REVIEW_SET_KIND,
            true,
        )?;
        entity(
            conn,
            "numeric-folder",
            "numeric",
            OLD,
            &payload("Numeric", create_new(Value::Null)),
        )?;
        Ok(())
    });
    let result = output(&db);
    assert_eq!(proposal_ids(&result), ["latest-edit", "rejected"]);
    assert_eq!(result["latestRunId"], "a-rejected");
    let bounded = serde_json::to_value(read_source(&db, &input(), 1, 5).unwrap()).unwrap();
    assert_eq!(proposal_ids(&bounded), ["latest-edit"]);
    assert_eq!(bounded["latestRunId"], "a-rejected");
    assert_eq!(bounded["truncated"], true);
    let numeric = CodexCarryoverSourcePayload {
        folder_id: "12".into(),
        ..input()
    };
    assert_eq!(
        serde_json::to_value(narrative_extraction_codex_carryover_source(&db, numeric).unwrap())
            .unwrap(),
        json!({"latestRunId":null,"judgments":[],"truncated":false})
    );
}

#[test]
fn selects_the_current_revisions_latest_decision_before_filtering() {
    let db = fixture(|conn| {
        target_run(conn, "run", OLD, false)?;
        for id in [
            "stale", "already", "ai", "copied", "prior", "human", "unknown",
        ] {
            let entry = payload(id, create_new(Value::Null));
            entity(conn, "run", id, OLD, &entry)?;
            decide(conn, id, 1, (OLD, "a"), "approved", "human", json!({}))?;
            match id {
                "stale" => decide(
                    conn,
                    id,
                    1,
                    (OLD, "z"),
                    "deferred",
                    "human",
                    json!({"reason":"stale-bind"}),
                )?,
                "already" => decide(
                    conn,
                    id,
                    1,
                    (NEW, "b"),
                    "deferred",
                    "human",
                    json!({"reason":"already-satisfied"}),
                )?,
                "ai" => decide(conn, id, 1, (NEW, "b"), "held", "ai", json!({}))?,
                "copied" => decide(
                    conn,
                    id,
                    1,
                    (NEW, "b"),
                    "deferred",
                    "ai",
                    json!({"source":"carryover"}),
                )?,
                "prior" => revision(conn, id, 2, DIALOG, &entry)?,
                "human" => decide(
                    conn,
                    id,
                    1,
                    (NEW, "0"),
                    "held",
                    "human",
                    json!({"source":"bulk-exact-bind"}),
                )?,
                "unknown" => decide(conn, id, 1, (NEW, "b"), "unreviewed", "human", json!({}))?,
                _ => unreachable!(),
            }
        }
        Ok(())
    });
    let result = output(&db);
    assert_eq!(proposal_ids(&result), ["copied", "human"]);
    assert_eq!(result["judgments"][0]["decision"], "deferred");
    assert_eq!(result["judgments"][0]["source"]["carried"], true);
    assert_eq!(result["judgments"][1]["decision"], "held");
    assert_eq!(result["judgments"][1]["source"]["carried"], false);
    assert_eq!(result["judgments"][1]["edits"], json!({}));
}

#[test]
fn counts_fields_by_revision_author_and_compares_with_the_immediately_prior_revision() {
    let db = fixture(|conn| {
        target_run(conn, "run", NEW, true)?;
        let leave = json!({"kind":"leave"});
        let fill = json!({"kind":"fill-if-empty","value":"suggestion"});
        entity(
            conn,
            "run",
            "a-bind",
            OLD,
            &payload("Mira", unresolved(&["K0001", "K0002", "K0003"])),
        )?;
        let mut resolved = payload("Mira", bind_existing("K0002", &["Mira"], fill));
        resolved["reviewPayload"]["typeResolution"] =
            json!({"status":"resolved","typeRef":"T0002"});
        revision(conn, "a-bind", 2, RESOLVE, &resolved)?;
        let mut dialog = payload("Mira", bind_existing("K0001", &["Mira"], leave.clone()));
        dialog["reviewPayload"]["typeResolution"] =
            resolved["reviewPayload"]["typeResolution"].clone();
        revision(conn, "a-bind", 3, DIALOG, &dialog)?;

        let bound = payload("\u{feff} Ren ", bind_existing("K0001", &[], leave.clone()));
        entity(conn, "run", "b-rename", OLD, &bound)?;
        revision(
            conn,
            "b-rename",
            2,
            DIALOG,
            &payload(
                "\u{feff} Ren ",
                bind_existing("K0001", &["Ren"], leave.clone()),
            ),
        )?;
        revision(
            conn,
            "b-rename",
            3,
            DIALOG,
            &payload("Renamed", bind_existing("K0001", &[], leave.clone())),
        )?;
        decide(
            conn,
            "b-rename",
            3,
            (NEW, "a"),
            "held",
            "ai",
            json!({"source":"carryover"}),
        )?;

        entity(
            conn,
            "run",
            "c-explicit-alias",
            OLD,
            &payload(" Explicit ", bind_existing("K0001", &[], leave.clone())),
        )?;
        let mut explicit = payload(
            " Explicit ",
            bind_existing("K0001", &["Explicit"], leave.clone()),
        );
        explicit["reviewPayload"]["aliases"] = json!([{"status":"explicit","surface":"Explicit"}]);
        revision(conn, "c-explicit-alias", 2, DIALOG, &explicit)?;

        entity(
            conn,
            "run",
            "d-rules",
            OLD,
            &payload("Rules", create_new(json!("before"))),
        )?;
        for (index, by) in [
            "identity-correction-extraction",
            "identity-correction-reapply",
            "user",
            "system",
            "unknown",
        ]
        .into_iter()
        .enumerate()
        {
            revision(
                conn,
                "d-rules",
                index as i64 + 2,
                by,
                &payload(&format!("Rule {index}"), create_new(json!("after"))),
            )?;
        }
        revision(
            conn,
            "d-rules",
            7,
            DIALOG,
            &payload("Rule 4", create_new(Value::Null)),
        )?;

        entity(
            conn,
            "run",
            "e-absent-to-null",
            OLD,
            &payload("Absent", unresolved(&[])),
        )?;
        revision(
            conn,
            "e-absent-to-null",
            2,
            DIALOG,
            &payload("Absent", bind_existing("K0001", &[], leave.clone())),
        )?;
        entity(
            conn,
            "run",
            "f-unset",
            OLD,
            &payload("Unset", bind_existing("K0001", &["Unset"], leave.clone())),
        )?;
        let mut unset = payload("Unset", bind_existing("K0001", &[], leave));
        unset["reviewPayload"]["typeResolution"] = json!({"status":"unresolved"});
        revision(conn, "f-unset", 2, DIALOG, &unset)?;

        entity(
            conn,
            "run",
            "g-overwritten",
            OLD,
            &payload("First", create_new(Value::Null)),
        )?;
        revision(
            conn,
            "g-overwritten",
            2,
            DIALOG,
            &payload("Author", create_new(Value::Null)),
        )?;
        revision(
            conn,
            "g-overwritten",
            3,
            CARRYOVER,
            &payload("Copied", create_new(Value::Null)),
        )?;
        Ok(())
    });
    let result = output(&db);
    assert_eq!(
        proposal_ids(&result),
        [
            "a-bind",
            "b-rename",
            "c-explicit-alias",
            "d-rules",
            "f-unset",
            "g-overwritten"
        ]
    );
    assert_eq!(
        result["judgments"][0]["key"]["binding"],
        json!({"kind":"unresolved","entryIds":["entry-a","entry-z"]})
    );
    assert_eq!(
        result["judgments"][0]["edits"],
        json!({
            "binding":{"kind":"bind-existing","entryId":"entry-a"},
            "summary":null
        })
    );
    assert_eq!(
        result["judgments"][1]["edits"],
        json!({"canonicalName":"Renamed"})
    );
    assert_eq!(result["judgments"][1]["source"]["carried"], false);
    assert_eq!(
        result["judgments"][2]["edits"],
        json!({"aliases":["Explicit"]})
    );
    assert_eq!(result["judgments"][3]["edits"], json!({"summary":null}));
    assert_eq!(
        result["judgments"][4]["edits"],
        json!({"addSurfaceAlias":false, "type":{"status":"unresolved"}})
    );
    assert_eq!(
        result["judgments"][5]["edits"],
        json!({"canonicalName":"Copied"})
    );
    assert_eq!(result["judgments"][5]["source"]["carried"], false);
}

#[test]
fn rule_revisions_update_only_the_binding_key_until_an_edit_is_recorded() {
    let db = fixture(|conn| {
        target_run(conn, "run", NEW, true)?;
        let x = create_new(Value::Null);
        let y = bind_existing("K0002", &[], json!({"kind":"leave"}));
        let z = unresolved(&["K0001", "K0002"]);

        entity(conn, "run", "rule-y", OLD, &payload("Rule", x.clone()))?;
        revision(
            conn,
            "rule-y",
            2,
            "identity-correction-extraction",
            &payload("Rule", y.clone()),
        )?;
        decide(
            conn,
            "rule-y",
            2,
            (NEW, "rule-y"),
            "rejected",
            "human",
            json!({}),
        )?;

        entity(
            conn,
            "run",
            "rule-reapply",
            OLD,
            &payload("Reapply", x.clone()),
        )?;
        revision(
            conn,
            "rule-reapply",
            2,
            "identity-correction-extraction",
            &payload("Reapply", y.clone()),
        )?;
        revision(
            conn,
            "rule-reapply",
            3,
            "identity-correction-reapply",
            &payload("Reapply", x.clone()),
        )?;
        decide(
            conn,
            "rule-reapply",
            3,
            (NEW, "reapply"),
            "rejected",
            "human",
            json!({}),
        )?;

        entity(
            conn,
            "run",
            "rule-author-binding",
            OLD,
            &payload("Edit", x.clone()),
        )?;
        revision(
            conn,
            "rule-author-binding",
            2,
            "identity-correction-extraction",
            &payload("Edit", y.clone()),
        )?;
        revision(
            conn,
            "rule-author-binding",
            3,
            RESOLVE,
            &payload("Edit", z.clone()),
        )?;
        decide(
            conn,
            "rule-author-binding",
            3,
            (NEW, "author-binding"),
            "rejected",
            "human",
            json!({}),
        )?;

        entity(
            conn,
            "run",
            "rule-author-then-system",
            OLD,
            &payload("Author", x.clone()),
        )?;
        revision(
            conn,
            "rule-author-then-system",
            2,
            "identity-correction-extraction",
            &payload("Author", y.clone()),
        )?;
        revision(
            conn,
            "rule-author-then-system",
            3,
            DIALOG,
            &payload("Author edit", y.clone()),
        )?;
        revision(
            conn,
            "rule-author-then-system",
            4,
            "identity-correction-reapply",
            &payload("Author edit", x.clone()),
        )?;
        decide(
            conn,
            "rule-author-then-system",
            4,
            (NEW, "author-system"),
            "rejected",
            "human",
            json!({}),
        )?;

        for (id, binding) in [("sibling-rule", x.clone()), ("sibling-x", x.clone())] {
            entity(conn, "run", id, OLD, &payload("Sibling", binding.clone()))?;
            if id == "sibling-rule" {
                revision(
                    conn,
                    id,
                    2,
                    "identity-correction-extraction",
                    &payload(
                        "Sibling",
                        bind_existing("K0002", &[], json!({"kind":"leave"})),
                    ),
                )?;
            }
            let revision_number = if id == "sibling-rule" { 2 } else { 1 };
            decide(
                conn,
                id,
                revision_number,
                (NEW, id),
                "rejected",
                "human",
                json!({}),
            )?;
        }
        Ok(())
    });

    let result = output(&db);
    let by_id: HashMap<_, _> = result["judgments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|judgment| (judgment["source"]["proposalId"].as_str().unwrap(), judgment))
        .collect();
    assert_eq!(by_id["rule-y"]["key"]["binding"]["entryId"], "entry-a");
    assert_eq!(
        by_id["rule-reapply"]["key"]["binding"],
        json!({"kind":"create-new"})
    );
    assert_eq!(
        by_id["rule-author-binding"]["key"]["binding"]["entryId"],
        "entry-a"
    );
    assert_eq!(
        by_id["rule-author-binding"]["edits"]["binding"],
        json!({"kind":"unresolved","entryIds":["entry-a","entry-z"]})
    );
    assert_eq!(
        by_id["rule-author-then-system"]["key"]["binding"]["entryId"],
        "entry-a"
    );
    assert_ne!(
        by_id["sibling-rule"]["key"]["binding"],
        by_id["sibling-x"]["key"]["binding"]
    );
}

#[test]
fn reverted_rule_child_deduplicates_with_an_unchanged_sibling_key() {
    let db = fixture(|conn| {
        target_run(conn, "run", NEW, true)?;
        let x = create_new(Value::Null);
        let y = bind_existing("K0002", &[], json!({"kind":"leave"}));
        entity(conn, "run", "a-returned", OLD, &payload("Same", x.clone()))?;
        revision(
            conn,
            "a-returned",
            2,
            "identity-correction-extraction",
            &payload("Same", y),
        )?;
        revision(
            conn,
            "a-returned",
            3,
            "identity-correction-reapply",
            &payload("Same", x.clone()),
        )?;
        decide(
            conn,
            "a-returned",
            3,
            (NEW, "returned"),
            "rejected",
            "human",
            json!({}),
        )?;

        entity(conn, "run", "b-unchanged", OLD, &payload("Same", x))?;
        decide(
            conn,
            "b-unchanged",
            1,
            (NEW, "unchanged"),
            "rejected",
            "human",
            json!({}),
        )
    });

    let result = output(&db);
    assert_eq!(proposal_ids(&result), ["a-returned"]);
}

#[test]
fn deduplicates_resolved_keys_skips_nonjudgments_and_shadows_unreturnable_edits() {
    let db = fixture(|conn| {
        target_run(conn, "old", OLD, true)?;
        target_run(conn, "new", NEW, true)?;

        for (id, name) in [
            ("old-name", "Míra"),
            ("old-empty", "Empty"),
            ("old-bad-edit", "Missing type"),
            ("old-bad-binding", "Missing binding"),
            ("old-bad-first", "Missing first"),
            ("old-legacy", "Legacy"),
            ("old-malformed", "Malformed"),
        ] {
            entity(
                conn,
                "old",
                id,
                OLD,
                &payload(name, create_new(Value::Null)),
            )?;
            decide(conn, id, 1, (OLD, "a"), "rejected", "human", json!({}))?;
        }

        let mut same_key = payload("  Mi\u{0301}RA ", create_new(Value::Null));
        same_key["reviewPayload"]["typeResolution"]["typeRef"] = json!("T0003");
        entity(conn, "new", "new-name", OLD, &same_key)?;
        decide(conn, "new-name", 1, (NEW, "a"), "held", "human", json!({}))?;
        entity(
            conn,
            "new",
            "new-empty",
            OLD,
            &payload("empty", create_new(Value::Null)),
        )?;

        for (id, name) in [
            ("new-bad-edit", "Missing type"),
            ("new-bad-binding", "Missing binding"),
        ] {
            let mut value = payload(name, create_new(Value::Null));
            entity(conn, "new", id, OLD, &value)?;
            if id == "new-bad-edit" {
                value["reviewPayload"]["typeResolution"]["typeRef"] = json!("T4040");
            } else {
                value["reviewPayload"]["binding"] =
                    bind_existing("K4040", &[], json!({"kind":"leave"}));
            }
            revision(conn, id, 2, CARRYOVER, &value)?;
        }

        let mut missing_first = payload("Missing first", create_new(Value::Null));
        missing_first["reviewPayload"]["typeResolution"]["typeRef"] = json!("T4040");
        entity(conn, "new", "new-bad-first", OLD, &missing_first)?;
        decide(
            conn,
            "new-bad-first",
            1,
            (NEW, "a"),
            "rejected",
            "human",
            json!({}),
        )?;

        let legacy = payload("Legacy", create_new(Value::Null));
        entity(conn, "new", "new-legacy", OLD, &legacy)?;
        revision(conn, "new-legacy", 2, DIALOG, &legacy["reviewPayload"])?;
        decide(
            conn,
            "new-legacy",
            2,
            (NEW, "a"),
            "rejected",
            "human",
            json!({}),
        )?;

        let malformed = payload("Malformed", create_new(Value::Null));
        entity(conn, "new", "new-malformed", OLD, &malformed)?;
        let mut bad = malformed.clone();
        bad["reviewPayload"]["aliases"] = json!([{"surface":"Alias without a status"}]);
        revision(conn, "new-malformed", 2, "system", &bad)?;
        revision(conn, "new-malformed", 3, DIALOG, &malformed)?;
        decide(
            conn,
            "new-malformed",
            3,
            (NEW, "a"),
            "rejected",
            "human",
            json!({}),
        )?;
        Ok(())
    });
    let result = output(&db);
    assert_eq!(
        proposal_ids(&result),
        [
            "new-name",
            "old-bad-first",
            "old-empty",
            "old-legacy",
            "old-malformed"
        ]
    );
    assert_eq!(result["judgments"][0]["key"]["surface"], "  Mi\u{0301}RA ");
    assert_eq!(result["judgments"][0]["decision"], "held");
}

#[test]
fn treats_ambiguous_type_candidates_as_a_set_when_comparing_keys() {
    let db = fixture(|conn| {
        target_run(conn, "old", OLD, true)?;
        target_run(conn, "new", NEW, true)?;
        for (run, id, candidates) in [
            ("old", "old-order", ["T0001", "T0002"]),
            ("new", "new-order", ["T0002", "T0001"]),
        ] {
            let mut value = payload("Either", create_new(Value::Null));
            value["reviewPayload"]["typeResolution"] =
                json!({"status":"ambiguous","candidates":candidates});
            entity(conn, run, id, OLD, &value)?;
            decide(conn, id, 1, (NEW, "a"), "rejected", "human", json!({}))?;
        }
        Ok(())
    });
    assert_eq!(proposal_ids(&output(&db)), ["new-order"]);
}

#[test]
fn untouched_proposals_and_runs_do_not_use_up_the_limits() {
    let db = fixture(|conn| {
        target_run(conn, "old", OLD, true)?;
        target_run(conn, "new", NEW, true)?;
        entity(
            conn,
            "old",
            "judged",
            OLD,
            &payload("Judged", create_new(Value::Null)),
        )?;
        decide(
            conn,
            "judged",
            1,
            (OLD, "a"),
            "rejected",
            "human",
            json!({}),
        )?;
        for id in ["untouched-1", "untouched-2", "untouched-3"] {
            entity(conn, "new", id, OLD, &payload(id, create_new(Value::Null)))?;
        }
        Ok(())
    });
    let result = serde_json::to_value(read_source(&db, &input(), 1, 1).unwrap()).unwrap();
    assert_eq!(proposal_ids(&result), ["judged"]);
    assert_eq!(result["truncated"], false);
}

#[test]
fn copies_carried_into_older_runs_do_not_use_up_the_limits() {
    let db = fixture(|conn| {
        // 作者が 1 回判断し、その後の解析は引き継ぎの写しだけ。
        target_run(conn, "run-00", "2026-01-01T00:00:00.000Z", true)?;
        entity(
            conn,
            "run-00",
            "author",
            OLD,
            &payload("Same", create_new(Value::Null)),
        )?;
        decide(
            conn,
            "author",
            1,
            (OLD, "a"),
            "rejected",
            "human",
            json!({}),
        )?;
        for index in 1..=25 {
            let run = format!("run-{index:02}");
            let id = format!("copy-{index:02}");
            target_run(
                conn,
                &run,
                &format!("2026-01-01T00:{index:02}:00.000Z"),
                true,
            )?;
            entity(
                conn,
                &run,
                &id,
                OLD,
                &payload("Same", create_new(Value::Null)),
            )?;
            decide(
                conn,
                &id,
                1,
                (OLD, "a"),
                "rejected",
                "ai",
                json!({"source":"carryover"}),
            )?;
        }
        Ok(())
    });
    let result = output(&db);
    assert_eq!(result["truncated"], false);
    assert_eq!(proposal_ids(&result), ["copy-25"]);
    assert_eq!(result["judgments"][0]["source"]["carried"], true);
}

#[test]
fn detects_run_and_proposal_n_plus_one_with_stable_order() {
    let db = fixture(|conn| {
        for id in ["a-run", "z-run"] {
            target_run(conn, id, NEW, false)?;
        }
        target_run(conn, "relations-only", OLD, true)?;
        proposal(
            conn,
            "relations-only",
            "relation",
            "codex.relation.create",
            OLD,
        )?;
        for (run, id, created) in [
            ("z-run", "b-first", OLD),
            ("z-run", "c-tied", OLD),
            ("z-run", "a-later", NEW),
            ("a-run", "d-other-run", OLD),
        ] {
            entity(
                conn,
                run,
                id,
                created,
                &payload("Same key", create_new(Value::Null)),
            )?;
            decide(conn, id, 1, (NEW, "a"), "rejected", "human", json!({}))?;
        }
        Ok(())
    });
    for (runs, proposals, truncated) in [(2, 4, false), (1, 4, true), (2, 3, true), (2, 2, true)] {
        let result =
            serde_json::to_value(read_source(&db, &input(), runs, proposals).unwrap()).unwrap();
        assert_eq!(result["truncated"], truncated);
        assert_eq!(result["latestRunId"], "relations-only");
        assert_eq!(proposal_ids(&result), ["b-first"]);
    }
}
