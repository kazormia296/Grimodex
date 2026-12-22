use crate::narrative_extraction::{
    narrative_extraction_apply_commit,
    narrative_extraction_create_human_derived_revision_with_c2b_projection_materialization_auto,
    narrative_extraction_prepare_commit, nir1_chronicle_index::test_support::Fixture,
    ApplyCommitPayload, CommitApplicationRef, CommitOperation, CreateHumanDerivedRevisionRequest,
    NarrativeAdapterIdentity, PrepareCommitPayload,
};
use crate::{
    load_narrative_runtime_policy_from_db, set_narrative_runtime_policy, Database,
    SetNarrativeRuntimePolicyInput,
};
use rusqlite::Connection;
use serde_json::{json, Value};

#[path = "../../tests/support/chronicle_apply_revisions.rs"]
mod chronicle_apply_revisions;

#[test]
fn current_chronicle_can_derive_a_v2_child_after_sibling_apply() -> anyhow::Result<()> {
    let fixture = Fixture::new();
    let db = &fixture.db;
    let project_id = fixture.project();
    let run_id = fixture.manifest["runId"].as_str().unwrap();
    let revisions = fixture.manifest["revisionIds"].as_array().unwrap();
    let applied_revision = revisions[0].as_str().unwrap();
    let sibling_revision = revisions[1].as_str().unwrap();
    let policy = load_narrative_runtime_policy_from_db(db)?;
    set_narrative_runtime_policy(
        db,
        SetNarrativeRuntimePolicyInput {
            expected_version: policy.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: policy.maintenance_enabled,
            generic_import_enabled: policy.generic_import_enabled,
            background_ai_enabled: policy.background_ai_enabled,
        },
    )?;
    chronicle_apply_revisions::prepare_and_apply_revisions(
        db,
        project_id,
        run_id,
        &[applied_revision.to_owned()],
        "sra-v2-first",
    );
    let (sibling_id, envelope_digest, payload): (String, String, String) = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT p.id, r.reconciliation_envelope_digest, r.payload_json
               FROM narrative_proposal_revisions r JOIN narrative_proposals p ON p.id = r.proposal_id
              WHERE r.id = ?1 AND p.current_revision_id = r.id
                AND EXISTS (
                    SELECT 1 FROM narrative_proposals applied
                      JOIN narrative_proposal_applications a ON a.proposal_id = applied.id
                     WHERE a.revision_id = ?2 AND applied.proposal_set_id = p.proposal_set_id
                )",
            [sibling_revision, applied_revision],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?)
    })?;
    let mut payload: Value = serde_json::from_str(&payload)?;
    payload["title"] = json!("題を変更した");
    let derived = narrative_extraction_create_human_derived_revision_with_c2b_projection_materialization_auto(
        db,
        project_id,
        CreateHumanDerivedRevisionRequest {
            proposal_id: sibling_id.clone(),
            expected_current_revision_id: sibling_revision.into(),
            parent_revision_id: sibling_revision.into(),
            expected_parent_envelope_digest: envelope_digest,
            proposal_payload: payload,
            adapter: NarrativeAdapterIdentity { id: "chronicle.scene-event".into(), version: "1".into() },
            surface_id: "chronicle-review".into(),
        },
    )?;
    let current: String = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT current_revision_id FROM narrative_proposals WHERE id = ?1",
            [&sibling_id],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(derived["revisionId"].as_str(), Some(current.as_str()));
    assert_ne!(current, sibling_revision);
    Ok(())
}
