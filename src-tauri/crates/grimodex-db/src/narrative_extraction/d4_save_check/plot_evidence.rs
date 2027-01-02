use std::collections::HashMap;

use anyhow::{anyhow, ensure, Result};
use rusqlite::Connection;
use serde_json::{json, Map, Value};

use super::{
    cited_scene, rows, text, CitedScene, EvidenceFreshness, DIGESTS, ENVELOPE, PLOT, PLOT_SCHEMA,
};

/// 読み取り取引ごとに、引用元の場面単位で本文の照合値を共有する。
#[derive(Default)]
pub(crate) struct PlotEvidence {
    scenes: HashMap<String, Option<CitedScene>>,
    pub(crate) by_revision: Map<String, Value>,
}

impl PlotEvidence {
    // 破棄の判定では場面を読まない。引用元が消えても封筒の破損ではない。
    pub(crate) fn check_envelope(kind: &str, digest: &[u8], envelope: &Value) -> Result<()> {
        if kind == PLOT {
            ensure!(
                envelope["proposalSchemaId"] == PLOT_SCHEMA
                    && digest == grimodex_core::canonical_json_digest(envelope)?.as_bytes(),
                ENVELOPE
            );
            for evidence in rows(envelope, "evidenceSet")? {
                let id = text(evidence, "sourceKey")?
                    .strip_prefix("project:scene:")
                    .ok_or_else(|| anyhow!(ENVELOPE))?;
                ensure!(!id.is_empty(), ENVELOPE);
                for field in ["documentRef", "evidenceRef", "quote"] {
                    text(evidence, field)?;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn collect(
        &mut self,
        conn: &Connection,
        project: &str,
        proposal: &Value,
        envelope: &Value,
    ) -> Result<()> {
        if proposal["kind"] != PLOT {
            return Ok(());
        }
        let mut freshness = EvidenceFreshness::Fresh;
        let mut quotes = Vec::new();
        for evidence in rows(envelope, "evidenceSet")? {
            let key = text(evidence, "sourceKey")?;
            let id = key
                .strip_prefix("project:scene:")
                .ok_or_else(|| anyhow!(ENVELOPE))?;
            if !self.scenes.contains_key(id) {
                self.scenes
                    .insert(id.to_owned(), cited_scene(conn, project, id)?);
            }
            let scene = self.scenes[id].as_ref();
            // 場面名や掲載順は本文の照合に使わない。
            freshness = match (scene, envelope[DIGESTS][key].as_str()) {
                (None, _) => EvidenceFreshness::SourceMissing,
                _ if freshness == EvidenceFreshness::SourceMissing => freshness,
                (Some(scene), Some(expected)) if scene.digest.as_deref() != Some(expected) => {
                    EvidenceFreshness::Stale
                }
                (_, None) if freshness == EvidenceFreshness::Fresh => EvidenceFreshness::Unknown,
                _ => freshness,
            };
            quotes.push(json!({
                "sceneId": id, "sceneTitle": scene.and_then(|s| s.title.as_deref()),
                "documentRef": text(evidence, "documentRef")?,
                "evidenceRef": text(evidence, "evidenceRef")?,
                "quote": text(evidence, "quote")?,
            }));
        }
        self.by_revision.insert(
            text(proposal, "currentRevisionId")?.to_owned(),
            json!({"quotes": quotes, "freshness": freshness}),
        );
        Ok(())
    }
}
