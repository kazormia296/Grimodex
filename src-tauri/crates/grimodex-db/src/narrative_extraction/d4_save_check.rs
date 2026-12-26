use std::collections::{HashMap, HashSet};

use anyhow::{anyhow, ensure, Result};
use grimodex_core::narrative_d4::{
    validate_d4_foreshadow_review_payload, validate_d4_plot_review_payload,
    D4_REVIEW_SCHEMA_VERSION,
};
use rusqlite::{params, types::ValueRef, Connection, OptionalExtension};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::{
    change_feed::try_scene_canonical_text,
    consumer_identity::PROPOSAL_REVISION_CONSUMER_KIND,
    dependency_edges::find_edges_by_consumer,
    evaluator::EvidenceFreshness,
    models::{AppendDecisionPayload, AppendRevisionPayload, ProposalSeed, SaveProposalSetPayload},
    nir1_entity_relation_index::{GraphWorkControl, GraphWorkStage},
    publish_runtime::publish_complete_runless_freshness_in_tx,
    reconciliation_envelope::ValidatedReconciliationEnvelope,
    restore_rebuild::evaluate_owned_edges_from_db_in_tx_with_control,
    semantic_epoch::get_current_epoch,
    source_revision::{
        is_validation_terminated, parse_leading_version, resolve_scene_body_by_id,
        resolve_source_revision_with_control,
    },
};

const SURFACE: &str = "d4.review";
const DIGESTS: &str = "citedSceneDigests";
const PLOT_SET: &str = "d4.plot-thread.review@1";
const FORESHADOW_SET: &str = "d4.foreshadow.review@1";
const PLOT: &str = "plot.thread.review";
const FORESHADOW: &str = "foreshadow.thread.review";
const PLOT_SCHEMA: &str = "narrative.plot-thread.review";
const FORESHADOW_SCHEMA: &str = "narrative.foreshadow.review";
const PLOT_TASK: &str = "d4.review.plot-thread";
const FORESHADOW_TASK: &str = "d4.review.foreshadow";
const KEY: &str = "NEX_D4_SAVE_KEY_MISMATCH";
const ENVELOPE: &str = "NEX_D4_SAVE_ENVELOPE_INVALID";
const PAYLOAD: &str = "NEX_D4_SAVE_PAYLOAD_INVALID";
const READ: &str = "NEX_D4_SAVE_READ_SET_INVALID";

pub(super) fn is_review_envelope(envelope: &Value) -> bool {
    matches!(
        envelope["proposalSchemaId"].as_str(),
        Some(PLOT_SCHEMA | FORESHADOW_SCHEMA)
    )
}

/// D4 の版の本文は JSON の object。解析できない物は読めない本文とする。
/// 再開の一覧、破棄、承認、版の追加が、この 1 つで判定する。
pub(super) fn readable_body(value: ValueRef<'_>) -> Option<Value> {
    match value {
        ValueRef::Text(bytes) => serde_json::from_slice(bytes).ok().filter(Value::is_object),
        _ => None,
    }
}

pub(super) fn review_run(conn: &Connection, run: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT surface_path_id = ?2 FROM narrative_extraction_runs WHERE id = ?1",
        [run, SURFACE],
        |r| r.get(0),
    )?)
}

fn check_keys(review_run: bool, set: &str, kind: &str, envelope: Option<&Value>) -> Result<()> {
    if !review_run {
        ensure!(
            !matches!(set, PLOT_SET | FORESHADOW_SET)
                && !matches!(kind, PLOT | FORESHADOW)
                && !envelope.is_some_and(is_review_envelope),
            KEY
        );
        return Ok(());
    }
    let schema = match (set, kind) {
        (PLOT_SET, PLOT) => PLOT_SCHEMA,
        (FORESHADOW_SET, FORESHADOW) => FORESHADOW_SCHEMA,
        _ => anyhow::bail!(KEY),
    };
    let envelope = envelope.ok_or_else(|| anyhow!(ENVELOPE))?;
    ensure!(
        envelope["proposalSchemaId"] == schema
            && envelope["proposalSchemaVersion"] == D4_REVIEW_SCHEMA_VERSION,
        KEY
    );
    ensure!(envelope["schemaVersion"] == 1, ENVELOPE);
    Ok(())
}

pub(super) fn check_set(conn: &Connection, input: &SaveProposalSetPayload) -> Result<()> {
    let review = review_run(conn, &input.run_id)?;
    ensure!(
        review == matches!(input.set_kind.as_str(), PLOT_SET | FORESHADOW_SET),
        KEY
    );
    for seed in &input.proposals {
        check_keys(
            review,
            &input.set_kind,
            &seed.kind,
            seed.reconciliation_envelope.as_ref(),
        )?;
    }
    if review {
        ensure!(
            input.summary_json.is_none() && !input.proposals.is_empty(),
            "NEX_D4_SAVE_SET_INVALID"
        );
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM narrative_proposal_sets WHERE run_id=?1)",
            [&input.run_id],
            |r| r.get(0),
        )?;
        ensure!(!exists, "NEX_D4_SAVE_SET_DUPLICATE");
    }
    Ok(())
}

// V1 の汎用エラーには入力値を含むものがある。D4 の失敗記録には残さない。
pub(super) fn envelope_error(kind: &str, error: anyhow::Error) -> anyhow::Error {
    if matches!(kind, PLOT | FORESHADOW) {
        anyhow!(ENVELOPE)
    } else {
        error
    }
}

pub(super) fn check_seed_identity(conn: &Connection, run: &str, seed: &ProposalSeed) -> Result<()> {
    if !matches!(seed.kind.as_str(), PLOT | FORESHADOW) {
        return Ok(());
    }
    let domain = if seed.kind == PLOT {
        "plot-thread"
    } else {
        "foreshadow"
    };
    let task = if seed.kind == PLOT {
        PLOT_TASK
    } else {
        FORESHADOW_TASK
    };
    let task_id = seed
        .reconciliation_envelope
        .as_ref()
        .and_then(|envelope| envelope["taskId"].as_str())
        .filter(|task_id| !task_id.is_empty())
        .ok_or_else(|| anyhow!(ENVELOPE))?;
    let matches: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM narrative_extraction_runs r
           JOIN narrative_extraction_tasks t ON t.run_id = r.id
          WHERE r.id = ?1 AND json_extract(r.spec_json, '$.domain') = ?2
            AND t.id = ?3 AND t.task_kind = ?4)",
        [run, domain, task_id, task],
        |r| r.get(0),
    )?;
    ensure!(matches, KEY);
    Ok(())
}

pub(super) fn check_seed(conn: &Connection, run: &str, seed: &ProposalSeed) -> Result<()> {
    if matches!(seed.kind.as_str(), PLOT | FORESHADOW) {
        check_review(
            conn,
            run,
            &seed.kind,
            seed.reconciliation_envelope.as_ref(),
            &seed.payload_json,
        )?;
    }
    Ok(())
}

pub(super) fn check_revision(
    conn: &Connection,
    input: &AppendRevisionPayload,
    set: &str,
    kind: &str,
    envelope: Option<&Value>,
    current_envelope_json: Option<&str>,
) -> Result<()> {
    let review = review_run(conn, &input.run_id)?;
    check_keys(review, set, kind, envelope)?;
    if review {
        check_review(conn, &input.run_id, kind, envelope, &input.payload_json)?;
        // 継承時は現行版そのもの。差し替える封筒でも AI に渡した読み取り範囲は変えない。
        if let Some(next) = &input.reconciliation_envelope {
            let current: Value =
                serde_json::from_str(current_envelope_json.ok_or_else(|| anyhow!(READ))?)
                    .map_err(|_| anyhow!(READ))?;
            ensure!(
                next["readSet"] == current["readSet"]
                    && next["readSetDigest"] == current["readSetDigest"],
                READ
            );
        }
        let current = conn.query_row(
            "SELECT payload_json
               FROM narrative_proposal_revisions WHERE id = ?1 AND proposal_id = ?2",
            [&input.expected_current_revision_id, &input.proposal_id],
            |r| Ok(readable_body(r.get_ref(0)?)),
        )?;
        let current = current.ok_or_else(|| anyhow!(PAYLOAD))?;
        ensure!(
            current["thread"]["threadHypothesisId"].as_str()
                == input.payload_json["thread"]["threadHypothesisId"].as_str(),
            "NEX_D4_SAVE_ROOT_CHANGED: threadHypothesisId"
        );
    }
    Ok(())
}

fn closed(object: &Value, fields: &[&str]) -> Result<()> {
    ensure!(
        object.as_object().is_some_and(
            |map| map.len() == fields.len() && fields.iter().all(|key| map.contains_key(*key))
        ),
        ENVELOPE
    );
    Ok(())
}

fn rows<'a>(envelope: &'a Value, field: &str) -> Result<&'a [Value]> {
    envelope[field]
        .as_array()
        .map(Vec::as_slice)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| anyhow!(ENVELOPE))
}

fn text<'a>(row: &'a Value, key: &str) -> Result<&'a str> {
    row[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!(ENVELOPE))
}

fn check_review(
    conn: &Connection,
    run: &str,
    kind: &str,
    envelope: Option<&Value>,
    body: &Value,
) -> Result<()> {
    let e = envelope.ok_or_else(|| anyhow!(ENVELOPE))?;
    let mut fields = vec![
        "schemaVersion",
        "runId",
        "taskId",
        "reconcilerId",
        "reconcilerVersion",
        "proposalSchemaId",
        "proposalSchemaVersion",
        "sourceBasis",
        "evidenceSet",
        "readSet",
        "readSetDigest",
        "changeKind",
    ];
    if e.get(DIGESTS).is_some() {
        fields.push(DIGESTS);
    }
    closed(e, &fields)?;
    ensure!(
        e["changeKind"] == "add"
            && e["reconcilerId"] == "grimodex.extraction"
            && e["reconcilerVersion"] == "1",
        ENVELOPE
    );
    let (domain, task) = if kind == PLOT {
        ("plot-thread", PLOT_TASK)
    } else {
        ("foreshadow", FORESHADOW_TASK)
    };
    let matches: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM narrative_extraction_runs r
           JOIN narrative_extraction_tasks t ON t.run_id = r.id
          WHERE r.id = ?1 AND json_extract(r.spec_json, '$.domain') = ?2
            AND t.id = ?3 AND t.task_kind = ?4)",
        [run, domain, text(e, "taskId")?, task],
        |r| r.get(0),
    )?;
    ensure!(matches, KEY);

    let mut tokens = HashMap::new();
    for row in rows(e, "readSet")? {
        closed(row, &["inputRef", "kind", "sourceKind", "revisionToken"])?;
        tokens.insert(text(row, "inputRef")?, text(row, "revisionToken")?);
    }
    let mut basis = HashSet::new();
    for row in rows(e, "sourceBasis")? {
        closed(row, &["sourceKind", "sourceKey", "revisionToken"])?;
        let key = text(row, "sourceKey")?;
        ensure!(
            row["sourceKind"] == "scene-body"
                && tokens.get(key).copied() == Some(text(row, "revisionToken")?),
            ENVELOPE
        );
        basis.insert(key);
    }
    let mut documents = HashMap::new();
    for row in rows(e, "evidenceSet")? {
        ensure!(
            row.get("fromPos").is_none() == row.get("toPos").is_none(),
            ENVELOPE
        );
        if let (Some(start), Some(end)) = (row.get("fromPos"), row.get("toPos")) {
            let start = start.as_u64().ok_or_else(|| anyhow!(ENVELOPE))?;
            let end = end.as_u64().ok_or_else(|| anyhow!(ENVELOPE))?;
            ensure!(start < end, ENVELOPE);
            let key = text(row, "sourceKey")?;
            let scene_id = key
                .strip_prefix("project:scene:")
                .ok_or_else(|| anyhow!(ENVELOPE))?;
            let storage: String = conn.query_row(
                "SELECT content FROM tree_nodes WHERE id=?1 AND project_id=(SELECT project_id FROM narrative_extraction_runs WHERE id=?2) AND node_type='scene' AND (context_mode IS NULL OR context_mode <> 'hidden')",
                [scene_id, run],
                |r| r.get(0),
            )?;
            ensure!(
                canonical_quote_matches(&storage, start, end, text(row, "quote")?),
                ENVELOPE
            );
        }
        let mut evidence_fields = vec![
            "evidenceRef",
            "documentRef",
            "quote",
            "quoteDigest",
            "sourceKey",
            "revisionToken",
        ];
        if row.get("fromPos").is_some() {
            evidence_fields.extend(["fromPos", "toPos"]);
        }
        closed(row, &evidence_fields)?;
        let id = text(row, "evidenceRef")?;
        ensure!(
            id != "ev:stub" && basis.contains(text(row, "sourceKey")?),
            ENVELOPE
        );
        documents.insert(id, text(row, "documentRef")?);
    }
    let check_refs = |ids: &[String], document: Option<&str>| -> Result<()> {
        ensure!(
            ids.iter().all(|id| documents
                .get(id.as_str())
                .is_some_and(|actual| document.is_none_or(|expected| expected == *actual))),
            PAYLOAD
        );
        Ok(())
    };
    if kind == PLOT {
        let review = validate_d4_plot_review_payload(body).map_err(|_| anyhow!(PAYLOAD))?;
        for marker in review.markers {
            check_refs(&marker.evidence_anchor_ids, Some(&marker.document_ref))?;
        }
    } else {
        let review = validate_d4_foreshadow_review_payload(body).map_err(|_| anyhow!(PAYLOAD))?;
        for setup in review.setups {
            check_refs(&setup.evidence_anchor_ids, Some(&setup.document_ref))?;
        }
        for payoff in review.payoffs {
            check_refs(&payoff.evidence_anchor_ids, Some(&payoff.document_ref))?;
        }
        for link in review.links {
            check_refs(&link.evidence_anchor_ids, None)?;
        }
    }
    Ok(())
}

fn canonical_quote_matches(storage: &str, start: u64, end: u64, quote: &str) -> bool {
    let Some(canonical) = try_scene_canonical_text(storage) else {
        return false;
    };
    let mut utf16 = 0_u64;
    let mut byte_start = None;
    let mut byte_end = None;
    for (byte, ch) in canonical.char_indices() {
        if utf16 == start {
            byte_start = Some(byte);
        }
        if utf16 == end {
            byte_end = Some(byte);
        }
        utf16 += ch.len_utf16() as u64;
    }
    if utf16 == start {
        byte_start = Some(canonical.len());
    }
    if utf16 == end {
        byte_end = Some(canonical.len());
    }
    let (Some(a), Some(b)) = (byte_start, byte_end) else {
        return false;
    };
    if a >= b {
        return false;
    }
    let selected = &canonical[a..b];
    if selected.contains('\n') || selected != quote {
        return false;
    }
    let Ok(document) = serde_json::from_str::<Value>(storage) else {
        return false;
    };
    let mut ruby_ranges = Vec::new();
    let mut offset = 0;
    let mut blocks = 0;
    collect_ruby_ranges(&document, &mut blocks, &mut offset, &mut ruby_ranges);
    ruby_ranges.into_iter().all(|(ruby_start, ruby_end)| {
        !(ruby_start < start && start < ruby_end || ruby_start < end && end < ruby_end)
    })
}

fn collect_ruby_ranges(
    value: &Value,
    blocks: &mut usize,
    offset: &mut u64,
    output: &mut Vec<(u64, u64)>,
) {
    match value.get("type").and_then(Value::as_str) {
        Some("doc") => collect_child_content(value, blocks, offset, output),
        Some("paragraph") | Some("heading") | Some("codeBlock") | Some("sceneBeat") => {
            begin_ruby_block(blocks, offset);
            collect_ruby_inline_children(value, offset, output);
        }
        Some("horizontalRule") | Some("sceneBreak") => begin_ruby_block(blocks, offset),
        Some("image") => {
            begin_ruby_block(blocks, offset);
            *offset += 1;
        }
        _ => {
            let before = *blocks;
            collect_child_content(value, blocks, offset, output);
            if *blocks == before {
                begin_ruby_block(blocks, offset);
            }
        }
    }
}

fn begin_ruby_block(blocks: &mut usize, offset: &mut u64) {
    if *blocks > 0 {
        *offset += 1;
    }
    *blocks += 1;
}

fn collect_ruby_inline(value: &Value, offset: &mut u64, output: &mut Vec<(u64, u64)>) {
    match value.get("type").and_then(Value::as_str) {
        Some("text") => {
            if let Some(text) = value.get("text").and_then(Value::as_str) {
                *offset += canonical_fragment(text).encode_utf16().count() as u64;
            }
        }
        Some("ruby") => {
            let base = value
                .get("attrs")
                .and_then(|attrs| attrs.get("base"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let start = *offset;
            *offset += canonical_fragment(base).encode_utf16().count() as u64;
            output.push((start, *offset));
        }
        Some("hardBreak") | Some("image") => *offset += 1,
        Some("mention") => {
            let attrs = value.get("attrs");
            let label = attrs
                .and_then(|attrs| attrs.get("label"))
                .and_then(Value::as_str)
                .or_else(|| attrs.and_then(|attrs| attrs.get("id")).and_then(Value::as_str))
                .unwrap_or("");
            *offset += 1 + canonical_fragment(label).encode_utf16().count() as u64;
        }
        _ => collect_ruby_inline_children(value, offset, output),
    }
}

fn collect_ruby_inline_children(value: &Value, offset: &mut u64, output: &mut Vec<(u64, u64)>) {
    if let Some(children) = value.get("content").and_then(Value::as_array) {
        for child in children {
            collect_ruby_inline(child, offset, output);
        }
    }
}

fn collect_child_content(
    value: &Value,
    blocks: &mut usize,
    offset: &mut u64,
    output: &mut Vec<(u64, u64)>,
) {
    if let Some(children) = value.get("content").and_then(Value::as_array) {
        for child in children {
            collect_ruby_ranges(child, blocks, offset, output);
        }
    }
}

fn canonical_fragment(value: &str) -> String {
    value.replace("\r\n", "\n").replace('\r', "\n")
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod position_tests {
    use super::canonical_quote_matches;

    #[test]
    fn utf16_positions_match_and_reject_surrogate_splits_and_paragraph_crossings() {
        let emoji = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a😀b"}]}]}"#;
        assert!(canonical_quote_matches(emoji, 1, 3, "😀"));
        assert!(!canonical_quote_matches(emoji, 2, 3, ""));
        let paragraphs = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"one"}]},{"type":"paragraph","content":[{"type":"text","text":"two"}]}]}"#;
        assert!(!canonical_quote_matches(paragraphs, 1, 6, "ne\ntw"));
        let ruby = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","reading":"かんじ"}}]}]}"#;
        assert!(canonical_quote_matches(ruby, 0, 2, "漢字"));
        assert!(!canonical_quote_matches(ruby, 0, 1, "漢"));
    }

    #[test]
    fn ruby_ranges_follow_node_positions_including_empty_and_repeated_bases() {
        let ruby = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"あ"},{"type":"ruby","attrs":{"base":"ああ","reading":""}},{"type":"text","text":"あ"},{"type":"ruby","attrs":{"base":"","reading":""}}]}]}"#;
        assert!(canonical_quote_matches(ruby, 0, 1, "あ"));
        assert!(!canonical_quote_matches(ruby, 1, 2, "あ"));
        assert!(canonical_quote_matches(ruby, 3, 4, "あ"));
    }

    #[test]
    fn ruby_ranges_follow_canonical_blocks_and_inline_placeholders() {
        let after_empty_paragraph = r#"{"type":"doc","content":[{"type":"paragraph","content":[]},{"type":"heading","content":[{"type":"mention","attrs":{"label":"M"}},{"type":"image"},{"type":"ruby","attrs":{"base":"漢字"}}]}]}"#;
        assert!(canonical_quote_matches(after_empty_paragraph, 4, 6, "漢字"));
        assert!(!canonical_quote_matches(after_empty_paragraph, 4, 5, "漢"));

        let after_special_blocks = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]},{"type":"sceneBeat","content":[{"type":"ruby","attrs":{"base":"漢字"}}]},{"type":"sceneBreak"},{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"語句"}}]}]}"#;
        assert!(canonical_quote_matches(after_special_blocks, 2, 4, "漢字"));
        assert!(canonical_quote_matches(after_special_blocks, 6, 8, "語句"));
    }
}

fn cited_scene_digest(conn: &Connection, project: &str, id: &str) -> Result<String> {
    ensure!(
        crate::domain_writes::is_live_scene(conn, project, id)?,
        "NEX_SOURCE_MISSING: sourceKey"
    );
    let storage: String = conn
        .prepare_cached(
            "SELECT content FROM tree_nodes WHERE id=?1 AND project_id=?2 AND node_type='scene'
             AND (context_mode IS NULL OR context_mode <> 'hidden')",
        )?
        .query_row([id, project], |r| r.get(0))
        .optional()?
        .ok_or_else(|| anyhow!("NEX_SOURCE_MISSING: sourceKey"))?;
    // D4 の Source View と同じく、本文中の sceneBeat も含める。
    let body = try_scene_canonical_text(&storage).ok_or_else(|| anyhow!(ENVELOPE))?;
    Ok(format!("sha256:{}", hex::encode(Sha256::digest(body))))
}

// 版と範囲の検証後、同じ書き込み取引で引用元だけを封筒に結び付ける。
pub(super) fn seal_cited_scenes(
    conn: &Connection,
    project: &str,
    e: &Value,
    validated: Option<&mut ValidatedReconciliationEnvelope>,
    control: &mut dyn GraphWorkControl,
) -> Result<()> {
    if !is_review_envelope(e) {
        return Ok(());
    }
    let validated = validated.ok_or_else(|| anyhow!(ENVELOPE))?;
    let mut digests = Map::new();
    for evidence in rows(e, "evidenceSet")? {
        let key = text(evidence, "sourceKey")?;
        if !digests.contains_key(key) {
            control.check(GraphWorkStage::Source)?;
            let id = key
                .strip_prefix("project:scene:")
                .ok_or_else(|| anyhow!(ENVELOPE))?;
            digests.insert(
                key.to_owned(),
                Value::String(cited_scene_digest(conn, project, id)?),
            );
        }
    }
    let digests = Value::Object(digests);
    if let Some(supplied) = e.get(DIGESTS) {
        ensure!(supplied == &digests, ENVELOPE);
    } else {
        let mut sealed = e.clone();
        sealed[DIGESTS] = digests;
        validated.canonical_json = grimodex_core::canonical_json_string(&sealed)?;
        validated.digest = grimodex_core::canonical_json_digest(&sealed)?;
    }
    Ok(())
}

pub(super) enum TokenCheck<'a> {
    Write(&'a mut dyn GraphWorkControl),
    Approval,
}

// 引用は必ず現行と照合し、未引用の変更は抽出時の印を依存辺に残す。
pub(super) fn check_source_tokens(
    conn: &mut Connection,
    project: &str,
    run: &str,
    e: &Value,
    mut mode: TokenCheck<'_>,
) -> Result<()> {
    let raw: String = conn
        .query_row(
            "SELECT scope_json FROM narrative_extraction_runs
          WHERE id = ?1 AND project_id = ?2 AND surface_path_id = ?3",
            [run, project, SURFACE],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| anyhow!(KEY))?;
    let scope: Value = serde_json::from_str(&raw).map_err(|_| anyhow!(ENVELOPE))?;
    let mut scenes = HashMap::new();
    for (index, id) in rows(&scope, "sceneIds")?.iter().enumerate() {
        let id = id
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!(ENVELOPE))?;
        ensure!(scenes.insert(id, index + 1).is_none(), ENVELOPE);
    }
    let mut cited = HashSet::new();
    for evidence in rows(e, "evidenceSet")? {
        let key = text(evidence, "sourceKey")?;
        let index = key
            .strip_prefix("project:scene:")
            .and_then(|id| scenes.get(id))
            .ok_or_else(|| anyhow!(ENVELOPE))?;
        ensure!(
            *index <= 999999 && evidence["documentRef"] == format!("D{index:06}"),
            ENVELOPE
        );
        cited.insert(key);
    }
    for row in rows(e, "readSet")? {
        let key = text(row, "inputRef")?;
        let quoted = cited.remove(key);
        if !quoted && matches!(mode, TokenCheck::Approval) {
            continue;
        }
        let expected = text(row, "revisionToken")?;
        let source = text(row, "sourceKind")?;
        if let TokenCheck::Write(control) = &mut mode {
            control.check(GraphWorkStage::Source)?;
            if source != "scene-body" {
                // 場面以外には未引用の例外を適用しない。一致しても D4 には保存しない。
                let current =
                    resolve_source_revision_with_control(conn, project, run, source, key, *control)
                        .map_err(|error| {
                            if is_validation_terminated(&error) {
                                error
                            } else {
                                anyhow!(ENVELOPE)
                            }
                        })?
                        .revision_token;
                ensure!(
                    current == expected,
                    "NEX_READ_SET_STALE: input '{key}' expected '{expected}' but found '{current}'"
                );
                anyhow::bail!(ENVELOPE);
            }
        }
        ensure!(
            source == "scene-body" && row["kind"] == "snapshot-document",
            ENVELOPE
        );
        let id = key
            .strip_prefix("project:scene:")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!(ENVELOPE))?;
        if matches!(mode, TokenCheck::Approval) {
            let current = cited_scene_digest(conn, project, id)?;
            if let Some(digests) = e.get(DIGESTS) {
                ensure!(digests[key] == current, "NEX_READ_SET_STALE: sourceKey");
                continue;
            }
            // 旧封筒には保存時の本文の証明がないため、従来どおり版の一致を要求する。
        }
        let present = conn
            .prepare_cached(
                "SELECT 1 FROM tree_nodes WHERE id=?1 AND project_id=?2 AND node_type='scene'",
            )?
            .query_row([id, project], |_| Ok(()))
            .optional()?;
        if present.is_some() {
            let current = resolve_scene_body_by_id(conn, project, id)?.revision_token;
            if current == expected {
                continue;
            }
            ensure!(
                !quoted,
                "NEX_READ_SET_STALE: input '{}' expected '{}' but found '{}'",
                key,
                expected,
                current
            );
        } else {
            ensure!(!quoted, "NEX_SOURCE_MISSING: sourceKey");
        }
        let foreign: bool = conn
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM tree_nodes
              WHERE id = ?1 AND project_id <> ?2 AND node_type = 'scene')",
            )?
            .query_row([id, project], |r| r.get(0))?;
        ensure!(scenes.contains_key(id) && !foreign, READ);
        ensure!(
            parse_leading_version(expected).is_some() && !expected.ends_with('@'),
            ENVELOPE
        );
    }
    ensure!(cited.is_empty(), ENVELOPE);
    if matches!(mode, TokenCheck::Write(_)) {
        let basis = rows(e, "sourceBasis")?;
        // V1 が両側の重複と basis ⊆ readSet を検査済み。未引用の場面にも辺が必要。
        ensure!(basis.len() == rows(e, "readSet")?.len(), READ);
        for row in basis {
            ensure!(
                text(row, "sourceKey")?
                    .strip_prefix("project:scene:")
                    .is_some_and(|id| scenes.contains_key(id)),
                ENVELOPE
            );
        }
    }
    Ok(())
}

// 変更通知が先に消化されていても、新しい版の全辺を同じ取引で評価する。
pub(super) fn publish_drift_in_tx(
    conn: &mut Connection,
    project: &str,
    kind: &str,
    revision: &str,
    created_at: &str,
    control: &mut dyn GraphWorkControl,
) -> Result<()> {
    if !matches!(kind, PLOT | FORESHADOW) {
        return Ok(());
    }
    let edges = find_edges_by_consumer(conn, project, PROPOSAL_REVISION_CONSUMER_KIND, revision)?;
    let observations =
        evaluate_owned_edges_from_db_in_tx_with_control(conn, project, &edges, control)?;
    if observations
        .iter()
        .all(|o| o.freshness == EvidenceFreshness::Fresh)
    {
        return Ok(());
    }
    let epoch = get_current_epoch(conn, project)?.ok_or_else(|| anyhow!(READ))?;
    let results = edges
        .into_iter()
        .map(|edge| edge.id)
        .zip(observations)
        .collect::<Vec<_>>();
    publish_complete_runless_freshness_in_tx(
        conn,
        project,
        PROPOSAL_REVISION_CONSUMER_KIND,
        revision,
        &results,
        &epoch.id,
        created_at,
    )
}

pub(super) fn check_approval(
    conn: &mut Connection,
    input: &AppendDecisionPayload,
    revised: bool,
) -> Result<()> {
    // D4 以外の承認では版の本文・封筒を読み出さない。
    let binding: Option<(String, String, bool)> = conn
        .query_row(
            "SELECT s.set_kind, p.kind, run.surface_path_id = ?5
               FROM narrative_proposals p JOIN narrative_proposal_sets s ON s.id = p.proposal_set_id
               JOIN narrative_extraction_runs run ON run.id = s.run_id AND run.project_id = s.project_id
               JOIN narrative_proposal_revisions v ON v.id = p.current_revision_id AND v.proposal_id = p.id
              WHERE s.project_id = ?1 AND s.run_id = ?2 AND p.id = ?3 AND v.id = ?4",
            params![
                input.project_id,
                input.run_id,
                input.proposal_id,
                input.revision_id,
                SURFACE
            ],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((set, kind, review)) = binding else {
        return Ok(());
    };
    if !review {
        return check_keys(false, &set, &kind, None);
    }
    let (body, raw, digest): (Option<Value>, Option<String>, Option<String>) = conn.query_row(
        "SELECT payload_json, reconciliation_envelope_json, reconciliation_envelope_digest
           FROM narrative_proposal_revisions WHERE id = ?1 AND proposal_id = ?2",
        [&input.revision_id, &input.proposal_id],
        |r| Ok((readable_body(r.get_ref(0)?), r.get(1)?, r.get(2)?)),
    )?;
    let body = body.ok_or_else(|| anyhow!(PAYLOAD))?;
    let envelope = raw.as_deref().and_then(|s| serde_json::from_str(s).ok());
    check_keys(true, &set, &kind, envelope.as_ref())?;
    if kind == FORESHADOW {
        ensure!(
            body["links"].as_array().is_some_and(Vec::is_empty),
            "NEX_D4_LINKS_APPROVAL_UNSUPPORTED: links"
        );
    }
    if !revised {
        let envelope = envelope.as_ref().ok_or_else(|| anyhow!(ENVELOPE))?;
        ensure!(
            digest == Some(grimodex_core::canonical_json_digest(envelope)?),
            ENVELOPE
        );
        check_source_tokens(
            conn,
            &input.project_id,
            &input.run_id,
            envelope,
            TokenCheck::Approval,
        )?;
    }
    Ok(())
}
