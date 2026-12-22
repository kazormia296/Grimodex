use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

use super::{
    field_authority::TrustedDecisionActor,
    models::{AppendDecisionPayload, AppendRevisionPayload, ReconciliationEnvelopeInheritance},
    nir1_entity_relation_index::GraphWorkControl,
    repository::{append_decision_on_conn, append_revision_on_conn},
};

pub(super) fn has_non_noop_decision(
    conn: &Connection,
    proposal_id: &str,
    revision_id: &str,
) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM narrative_proposal_decisions
          WHERE proposal_id = ?1 AND revision_id = ?2
            AND (decision <> 'deferred' OR json_extract(decision_json, '$.reason') IS NOT 'already-satisfied'))",
        params![proposal_id, revision_id],
        |row| row.get(0),
    )
}

/// 作者が却下・保留した版か。承認の後で自動の適用不要になった版は含めない
/// （合わなくなれば開き直して、もう一度確かめてもらう）。
fn has_declined_decision(
    conn: &Connection,
    proposal_id: &str,
    revision_id: &str,
) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM narrative_proposal_decisions
          WHERE proposal_id = ?1 AND revision_id = ?2
            AND (decision IN ('rejected', 'held') OR (decision = 'deferred'
                 AND json_extract(decision_json, '$.reason') IS NOT 'already-satisfied')))",
        params![proposal_id, revision_id],
        |row| row.get(0),
    )
}

fn existing_ref<'a>(
    conn: &Connection,
    project_id: &str,
    set_id: &str,
    summary: &'a Value,
    relation_id: &str,
    review: &Value,
) -> anyhow::Result<Option<&'a str>> {
    let Some(existing) = summary["existingRelations"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    else {
        return Ok(None);
    };
    let deps = json!(summary["relationDependencies"][relation_id].as_array()).to_string();
    let catalog = summary["catalog"]["entities"].to_string();
    // 画面と同じ順で端点を選び、選んだ項目が未解決でも別の依存項目には進まない。
    let mut statement = conn.prepare_cached(
        "WITH entities AS (
             SELECT id, created_at, COALESCE(json_extract(payload_json, '$.reviewPayload'), payload_json) AS payload
               FROM narrative_proposals WHERE proposal_set_id = ?1 AND kind = 'codex.entity.bind'
         ), endpoint AS (
             SELECT payload ->> '$.binding.entityRef' AS ref, payload ->> '$.binding.kind' AS binding
               FROM entities
              WHERE payload ->> '$.narrativeEntityId' = ?2 OR id IN (
                    SELECT value ->> 'proposalId' FROM json_each(?3)
                     WHERE type = 'object' AND json_type(value, '$.kind') = 'text')
              ORDER BY (payload ->> '$.narrativeEntityId' IS ?2) DESC, created_at, id LIMIT 1
         )
         SELECT COALESCE((SELECT value ->> 'sourceKey' FROM json_each(?4)
                           WHERE type = 'object' AND value ->> 'ref' = endpoint.ref LIMIT 1), endpoint.ref)
           FROM endpoint WHERE binding = 'bind-existing' AND endpoint.ref IS NOT NULL",
    )?;
    let mut endpoint = |field: &str| -> anyhow::Result<Option<String>> {
        let Some(id) = review[field].as_str() else {
            return Ok(None);
        };
        let entry = statement
            .query_row(params![set_id, id, deps, catalog], |row| {
                row.get::<_, String>(0)
            })
            .optional()?;
        Ok(entry.filter(|id| !id.is_empty()))
    };
    let (Some(from), Some(to)) = (endpoint("subjectEntityId")?, endpoint("objectEntityId")?) else {
        return Ok(None);
    };
    let relation = &review["relation"];
    let (Some(kind), Some(direction), Some(label)) = (
        relation["relationType"].as_str(),
        relation["directionality"].as_str(),
        relation["forwardLabel"].as_str(),
    ) else {
        return Ok(None);
    };
    // 保存済みキーはそのまま使い、照合する側だけ画面の空白・端点順に揃える。
    let normalize = |text: &str| {
        let nfc: String = text.nfc().collect();
        nfc.split(|ch: char| ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}'))
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    };
    let kind = normalize(kind);
    let forward = normalize(label);
    let inverse = normalize(relation["inverseLabel"].as_str().unwrap_or(""));
    let key = if direction == "symmetric" {
        let (left, right) = if from.encode_utf16().le(to.encode_utf16()) {
            (from, to)
        } else {
            (to, from)
        };
        let label = if forward.is_empty() { inverse } else { forward };
        format!("s\t{project_id}\t{left}\t{right}\t{kind}\t{label}")
    } else {
        format!("d\t{project_id}\t{from}\t{to}\t{kind}\t{forward}\t{inverse}")
    };
    Ok(existing
        .iter()
        .find(|row| row["semanticKey"].as_str() == Some(key.as_str()))
        .and_then(|row| row["ref"].as_str()))
}

pub(super) fn record_reapplied_relation_match(
    conn: &Connection,
    mut decision: AppendDecisionPayload,
    set_id: &str,
    summary: &Value,
    review: &Value,
) -> anyhow::Result<()> {
    if let Some(reference) = existing_ref(
        conn,
        &decision.project_id,
        set_id,
        summary,
        &decision.proposal_id,
        review,
    )? {
        decision.decision_json =
            Some(json!({"reason": "already-satisfied", "existingRelationRef": reference}));
        append_decision_on_conn(
            conn,
            &decision,
            &TrustedDecisionActor::Automated {
                actor_id: "electron:automated-review".to_owned(),
            },
        )?;
    }
    Ok(())
}

pub(super) fn reopen_after_entity_rebind(
    conn: &mut Connection,
    edit: &AppendRevisionPayload,
    control: &mut dyn GraphWorkControl,
) -> anyhow::Result<()> {
    let next = &edit.payload_json["reviewPayload"];
    let (Some(reference), Some(entity_id)) = (
        next["binding"]["entityRef"].as_str(),
        next["narrativeEntityId"].as_str(),
    ) else {
        return Ok(());
    };
    if next["binding"]["kind"] != "bind-existing" {
        return Ok(());
    }
    let set: Option<(String, Option<String>)> = conn.query_row(
        "SELECT s.id, s.summary_json FROM narrative_proposals p
           JOIN narrative_proposal_sets s ON s.id = p.proposal_set_id
           JOIN narrative_proposal_revisions old ON old.proposal_id = p.id AND old.id = ?2
          WHERE p.id = ?1 AND p.kind = 'codex.entity.bind' AND s.set_kind = 'codex.structure.extract.review@1'
            AND COALESCE(old.payload_json ->> '$.reviewPayload.binding.kind', old.payload_json ->> '$.binding.kind') = 'bind-existing'
            AND COALESCE(old.payload_json ->> '$.reviewPayload.binding.entityRef', old.payload_json ->> '$.binding.entityRef') <> ?3",
        params![edit.proposal_id, edit.expected_current_revision_id, reference],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?;
    let Some((set_id, summary)) = set else {
        return Ok(());
    };
    let summary: Value = serde_json::from_str(summary.as_deref().unwrap_or("null"))?;
    let deps = summary["relationDependencies"].to_string();
    let rows = conn.prepare(
        "SELECT p.id, r.id, r.payload_json, r.reconciliation_envelope_digest
           FROM narrative_proposals p JOIN narrative_proposal_revisions r ON r.id = p.current_revision_id AND r.proposal_id = p.id
           JOIN narrative_proposal_decisions d ON d.id = (
               SELECT id FROM narrative_proposal_decisions
                WHERE proposal_id = p.id AND revision_id = r.id ORDER BY created_at DESC, id DESC LIMIT 1
           )
          WHERE p.proposal_set_id = ?1 AND p.kind = 'codex.relation.create' AND p.status = 'deferred'
            AND d.decision = 'deferred' AND json_extract(d.decision_json, '$.reason') = 'already-satisfied'
            AND (?2 IN (
                p.payload_json ->> '$.reviewPayload.subjectEntityId', p.payload_json ->> '$.reviewPayload.objectEntityId',
                p.payload_json ->> '$.subjectEntityId', p.payload_json ->> '$.objectEntityId'
            ) OR EXISTS (
                SELECT 1 FROM json_each(?3) edges
                JOIN json_each(CASE edges.type WHEN 'array' THEN edges.value END) dep
                 WHERE edges.key = p.id AND edges.type = 'array' AND dep.type = 'object'
                   AND json_type(dep.value, '$.kind') = 'text' AND dep.value ->> 'proposalId' = ?4
            ))
            AND NOT EXISTS (SELECT 1 FROM narrative_proposal_applications a WHERE a.proposal_id = p.id)",
    )?.query_map(params![set_id, entity_id, deps, edit.proposal_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?))
    })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (proposal_id, revision_id, payload, digest) in rows {
        if has_declined_decision(conn, &proposal_id, &revision_id)? {
            continue;
        }
        let payload: Value = serde_json::from_str(&payload)?;
        let review = payload.get("reviewPayload").unwrap_or(&payload);
        if existing_ref(
            conn,
            &edit.project_id,
            &set_id,
            &summary,
            &proposal_id,
            review,
        )?
        .is_none()
        {
            append_revision_on_conn(
                conn,
                &AppendRevisionPayload {
                    run_id: edit.run_id.clone(),
                    project_id: edit.project_id.clone(),
                    proposal_id,
                    payload_json: json!({"version": 1, "reviewPayload": review, "compiledOperation": null}),
                    reconciliation_envelope: None,
                    inherit_reconciliation_envelope: digest.map(|expected_envelope_digest| {
                        ReconciliationEnvelopeInheritance {
                            parent_revision_id: revision_id.clone(),
                            expected_envelope_digest,
                        }
                    }),
                    expected_current_revision_id: revision_id,
                    created_by: edit.created_by.clone(),
                },
                control,
            )?;
        }
    }
    Ok(())
}
