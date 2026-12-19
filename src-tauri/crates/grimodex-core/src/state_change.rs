//! 変化の初出と現在値。引用本文の照合と提案版の解決は呼び手の責務。

use crate::contract_string::{is_contract_non_empty, is_contract_trimmed_non_empty};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

#[derive(Debug, thiserror::Error)]
#[error("invalid state change")]
pub struct InvalidStateChange;

/// 同じ根拠で別件を明示した場合以外は共通の札を使う。
pub const DEFAULT_DISCRIMINATOR: &str = "default";

const MAX_STATE_ID_BYTES: usize = 256;

pub fn valid_state_id(id: &str) -> bool {
    id.len() <= MAX_STATE_ID_BYTES
        && is_contract_trimmed_non_empty(id)
        && !id.chars().any(char::is_control)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Occurrence {
    pub facet_key: String,
    pub scene_id: String,
    pub quote_digest: String,
    pub discriminator: String,
}

impl Occurrence {
    /// 正文で検証済みの引用をそのままハッシュし、本文は保持しない。
    pub fn from_verified_quote(
        facet_key: &str,
        scene_id: &str,
        quote: &str,
        discriminator: &str,
    ) -> Result<Self, InvalidStateChange> {
        if !is_contract_non_empty(quote) {
            return Err(InvalidStateChange);
        }
        let occurrence = Self {
            facet_key: facet_key.into(),
            scene_id: scene_id.into(),
            quote_digest: format!("sha256:{}", hex::encode(Sha256::digest(quote.as_bytes()))),
            discriminator: discriminator.into(),
        };
        occurrence.validate()?;
        Ok(occurrence)
    }

    fn validate(&self) -> Result<(), InvalidStateChange> {
        if !valid_state_id(&self.facet_key)
            || !valid_state_id(&self.scene_id)
            || !valid_state_id(&self.discriminator)
            || !self
                .quote_digest
                .strip_prefix("sha256:")
                .is_some_and(|hex| {
                    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                })
        {
            return Err(InvalidStateChange);
        }
        Ok(())
    }

    /// 項目内で照合する。各部分は UTF-8 バイト長（十進）:値。
    pub fn key(&self) -> Result<String, InvalidStateChange> {
        self.validate()?;
        let mut key = String::new();
        for part in [
            &self.facet_key,
            &self.scene_id,
            &self.quote_digest,
            &self.discriminator,
        ] {
            key.push_str(&part.len().to_string());
            key.push(':');
            key.push_str(part);
        }
        Ok(key)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum StateValue {
    // 空の構造体にして、値を伴う不明・終了も拒む。
    Unknown {},
    Ended {},
    Text { text: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StateChange {
    pub schema_version: u8,
    pub first: Occurrence,
    /// 初出以外の照合先。以前の根拠に戻しても残す。
    pub aliases: Vec<Occurrence>,
    /// 現在の位置・本文版が指す根拠。0 は初出、1 以降は別名の追加順。
    pub current_index: u8,
    pub before: StateValue,
    pub after: StateValue,
    pub start_utf16: u32,
    pub end_utf16: u32,
    pub revision_token: String,
    pub proposal_id: String,
    pub revision_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase_id: Option<String>,
    pub deleted: bool,
    pub updated_at: String,
}

// grimodex-db の domain_writes::parse_updated_at_instant と同じ保存形式を判定する。
fn valid_revision_timestamp(stamp: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(stamp).is_ok()
        || ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"]
            .iter()
            .any(|format| chrono::NaiveDateTime::parse_from_str(stamp, format).is_ok())
}

impl StateChange {
    pub fn validate(&self) -> Result<(), InvalidStateChange> {
        // 本文版は tree_nodes.updated_at の保存表記そのものを識別に使う。
        let revision = self
            .revision_token
            .strip_prefix('v')
            .and_then(|s| s.split_once('@'));
        if self.schema_version != 1
            || self.start_utf16 >= self.end_utf16
            || self.revision_token.len() > MAX_STATE_ID_BYTES
            || !revision.is_some_and(|(version, stamp)| {
                version
                    .parse::<i64>()
                    .is_ok_and(|v| v >= 0 && v.to_string() == version)
                    && valid_state_id(stamp)
                    && valid_revision_timestamp(stamp)
            })
            || !valid_state_id(&self.proposal_id)
            || !valid_state_id(&self.revision_id)
            || self
                .phase_id
                .as_deref()
                .is_some_and(|id| !valid_state_id(id))
            || chrono::DateTime::parse_from_rfc3339(&self.updated_at).is_err()
            || self.before == self.after
            || self.aliases.len() > 32
            || usize::from(self.current_index) > self.aliases.len()
        {
            return Err(InvalidStateChange);
        }
        for value in [&self.before, &self.after] {
            if matches!(value, StateValue::Text { text } if text.len() > 4096
                || !is_contract_non_empty(text) || text.contains('\0'))
            {
                return Err(InvalidStateChange);
            }
        }
        let mut seen = HashSet::new();
        for occurrence in std::iter::once(&self.first).chain(&self.aliases) {
            occurrence.validate()?;
            if occurrence.facet_key != self.first.facet_key
                || occurrence.discriminator != self.first.discriminator
                || !seen.insert(occurrence)
            {
                return Err(InvalidStateChange);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract_string::CONTRACT_WHITESPACE_CODE_POINTS;

    #[test]
    fn scene_revision_validates_the_stored_timestamp_without_reformatting() {
        let mut change = StateChange {
            schema_version: 1,
            first: Occurrence::from_verified_quote("role.current", "s", "q", "default").unwrap(),
            aliases: vec![],
            current_index: 0,
            before: StateValue::Unknown {},
            after: StateValue::Ended {},
            start_utf16: 0,
            end_utf16: 1,
            revision_token: "v3@2026-12-15 01:02:03".into(),
            proposal_id: "proposal".into(),
            revision_id: "child".into(),
            phase_id: None,
            deleted: false,
            updated_at: "2026-12-15T01:02:03Z".into(),
        };
        change.validate().unwrap();
        change.revision_token = "v3@2026-12-15T01:02:03+00:00".into();
        change.validate().unwrap();
        change.revision_token = format!("v0@2026-12-15 01:02:03.{}", "0".repeat(233));
        assert_eq!(change.revision_token.len(), 256);
        change.validate().unwrap();
        change.revision_token.push('0');
        assert_eq!(change.revision_token.len(), 257);
        assert!(change.validate().is_err());
        for prefix in ["v", "v-1", "v01", "v+1", "3"] {
            change.revision_token = format!("{prefix}@2026-12-15 01:02:03");
            assert!(change.validate().is_err(), "accepted {prefix}");
        }
        for token in [
            "v3@", "v@t", "v-1@t", "v01@t", "v+1@t", "3@t", "v3", "v3@ t", "v3@t　", "v3@a\nb",
        ] {
            change.revision_token = token.into();
            assert!(change.validate().is_err(), "accepted {token:?}");
        }
        change.revision_token = "v3@2026-12-15 01:02:03".into();
        change.updated_at = "2026-12-15 01:02:03".into();
        assert!(change.validate().is_err());
    }

    #[test]
    fn key_uses_utf8_byte_lengths_and_the_verified_quote_only() {
        let occurrence =
            Occurrence::from_verified_quote("role.current", "場:1", "abc", DEFAULT_DISCRIMINATOR)
                .unwrap();
        assert_eq!(
            occurrence.key().unwrap(),
            concat!(
                "12:role.current5:場:171:sha256:",
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad7:default"
            )
        );
        assert!(!serde_json::to_string(&occurrence)
            .unwrap()
            .contains("\"abc\""));
    }

    #[test]
    fn each_component_matters_and_embedded_delimiters_cannot_shift_boundaries() {
        let key = |facet, scene, quote, tag| {
            Occurrence::from_verified_quote(facet, scene, quote, tag)
                .unwrap()
                .key()
                .unwrap()
        };
        let original = key("a:b", "c", "一節", "x:y");
        for other in [
            key("a", "b:c", "一節", "x:y"),
            key("a", "c", "一節", "x:y"),
            key("a:b", "d", "一節", "x:y"),
            key("a:b", "c", "別の一節", "x:y"),
            key("a:b", "c", "一節", "y"),
        ] {
            assert_ne!(original, other);
        }
    }

    #[test]
    fn rejects_missing_occurrence_material_before_hashing() {
        for (facet, scene, quote, tag) in [
            ("", "s", "q", "d"),
            ("a", " \u{feff}", "q", "d"),
            ("a", "s", "　", "d"),
            ("a", "s", "q", ""),
        ] {
            assert!(Occurrence::from_verified_quote(facet, scene, quote, tag).is_err());
        }
    }

    #[test]
    fn state_id_refuses_contract_whitespace_at_either_edge_or_alone() {
        for code_point in CONTRACT_WHITESPACE_CODE_POINTS.iter().copied() {
            let whitespace =
                char::from_u32(code_point).expect("contract whitespace is a scalar value");
            assert!(
                !valid_state_id(&whitespace.to_string()),
                "U+{code_point:04X} alone"
            );
            assert!(
                !valid_state_id(&format!("{whitespace}c")),
                "U+{code_point:04X} leading"
            );
            assert!(
                !valid_state_id(&format!("c{whitespace}")),
                "U+{code_point:04X} trailing"
            );
        }
        assert!(valid_state_id("c"));
    }
}
