//! `codex_state_changes` v56 の列と型の変換のみ。DB には接続しない。

use grimodex_core::state_change::{valid_state_id, InvalidStateChange, StateChange};

const MAX_STATE_JSON_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
struct StateHistoryEntry {
    change_id: String,
    entry_id: String,
    version: i64,
    state: StateChange,
}

#[derive(Clone)]
struct StateChangeRow {
    change_id: String,
    entry_id: String,
    occurrence_key: String,
    version: i64,
    state_json: String,
}

impl StateHistoryEntry {
    fn validated_key(&self) -> Result<String, InvalidStateChange> {
        if !valid_state_id(&self.change_id) || !valid_state_id(&self.entry_id) || self.version < 1 {
            return Err(InvalidStateChange);
        }
        self.state.validate()?;
        self.state.first.key()
    }
}

impl TryFrom<StateHistoryEntry> for StateChangeRow {
    type Error = InvalidStateChange;

    fn try_from(entry: StateHistoryEntry) -> Result<Self, Self::Error> {
        let occurrence_key = entry.validated_key()?;
        let state_json = serde_json::to_string(&entry.state).map_err(|_| InvalidStateChange)?;
        if state_json.len() > MAX_STATE_JSON_BYTES {
            return Err(InvalidStateChange);
        }
        Ok(Self {
            change_id: entry.change_id,
            entry_id: entry.entry_id,
            occurrence_key,
            version: entry.version,
            state_json,
        })
    }
}

impl TryFrom<StateChangeRow> for StateHistoryEntry {
    type Error = InvalidStateChange;

    fn try_from(row: StateChangeRow) -> Result<Self, Self::Error> {
        if row.state_json.len() > MAX_STATE_JSON_BYTES {
            return Err(InvalidStateChange);
        }
        // 直接デコードして重複欄を拒む。serde が構造体として受け付ける位置配列も除外する。
        let state = serde_json::from_str(&row.state_json).map_err(|_| InvalidStateChange)?;
        let shape: serde_json::Value =
            serde_json::from_str(&row.state_json).map_err(|_| InvalidStateChange)?;
        if !shape["first"].is_object()
            || !shape["aliases"]
                .as_array()
                .is_some_and(|aliases| aliases.iter().all(|a| a.is_object()))
        {
            return Err(InvalidStateChange);
        }
        let entry = Self {
            change_id: row.change_id,
            entry_id: row.entry_id,
            version: row.version,
            state,
        };
        if entry.validated_key()? != row.occurrence_key {
            return Err(InvalidStateChange);
        }
        Ok(entry)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grimodex_core::state_change::{Occurrence, StateValue};
    use serde_json::{json, Value};

    fn entry() -> StateHistoryEntry {
        StateHistoryEntry {
            change_id: "change:1".into(),
            entry_id: "entry:1".into(),
            version: 1,
            state: StateChange {
                schema_version: 1,
                first: Occurrence::from_verified_quote("role.current", "s:1", "一節", "default")
                    .unwrap(),
                aliases: vec![],
                before: StateValue::Unknown {},
                after: StateValue::Ended {},
                start_utf16: 0,
                end_utf16: 2,
                revision_token: "v0@2026-01-01T00:00:00Z".into(),
                proposal_id: "proposal".into(),
                revision_id: "child".into(),
                phase_id: None,
                deleted: false,
                updated_at: "2026-01-02T00:00:00Z".into(),
            },
        }
    }

    #[test]
    fn scene_revision_round_trips_without_reformatting_the_timestamp() {
        for token in ["v3@2026-12-15 01:02:03", "v3@2026-12-15T01:02:03+00:00"] {
            let mut original = entry();
            original.state.revision_token = token.into();
            let row = StateChangeRow::try_from(original.clone()).unwrap();
            assert_eq!(StateHistoryEntry::try_from(row).unwrap(), original);
        }
    }

    #[test]
    fn unknown_and_ended_survive_round_trip_and_order_does_not_define_identity() {
        let initial = entry();
        let row = StateChangeRow::try_from(initial.clone()).unwrap();
        let key = row.occurrence_key.clone();
        assert_eq!(StateHistoryEntry::try_from(row).unwrap(), initial);

        let mut corrected = initial.clone();
        corrected.version += 1;
        corrected.state.before = StateValue::Ended {};
        corrected.state.after = StateValue::Text {
            text: "隊長".into(),
        };
        corrected.state.start_utf16 += 4;
        corrected.state.end_utf16 += 4;
        corrected.state.revision_token = "v1@2026-02-01T00:00:00Z".into();
        corrected.state.updated_at = "2026-02-02T00:00:00Z".into();
        corrected.state.phase_id = Some("phase".into());
        let mut other = entry();
        other.state.first =
            Occurrence::from_verified_quote("role.current", "s:2", "一節", "default").unwrap();
        let key_of = |item| StateChangeRow::try_from(item).unwrap().occurrence_key;
        let ordered = [initial, other.clone()].map(key_of);
        let mut reordered = [other, corrected.clone()].map(key_of);
        reordered.reverse();
        assert_eq!(ordered, reordered);
        assert_ne!(ordered[0], ordered[1]);
        let mut row = StateChangeRow::try_from(corrected.clone()).unwrap();
        assert_eq!(row.occurrence_key, key);
        let fields: serde_json::Map<String, Value> = serde_json::from_str(&row.state_json).unwrap();
        row.state_json = Value::Object(fields.into_iter().rev().collect()).to_string();
        assert_eq!(StateHistoryEntry::try_from(row).unwrap(), corrected);

        corrected.state.aliases.push(
            Occurrence::from_verified_quote("role.current", "s:3", "改稿", "default").unwrap(),
        );
        corrected.state.deleted = true;
        let row = StateChangeRow::try_from(corrected.clone()).unwrap();
        assert_eq!(row.occurrence_key, key);
        assert_eq!(StateHistoryEntry::try_from(row).unwrap(), corrected);
    }

    #[test]
    fn rejects_corrupt_columns_and_invalid_typed_changes() {
        let row = StateChangeRow::try_from(entry()).unwrap();
        for bad in [
            StateChangeRow {
                change_id: "".into(),
                ..row.clone()
            },
            StateChangeRow {
                entry_id: "　".into(),
                ..row.clone()
            },
            StateChangeRow {
                version: 0,
                ..row.clone()
            },
            StateChangeRow {
                version: -1,
                ..row.clone()
            },
            StateChangeRow {
                occurrence_key: format!("0{}", row.occurrence_key),
                ..row.clone()
            },
            StateChangeRow {
                state_json: format!("{}{}", " ".repeat(MAX_STATE_JSON_BYTES), row.state_json),
                ..row.clone()
            },
            StateChangeRow {
                state_json: "{".into(),
                ..row.clone()
            },
            StateChangeRow {
                state_json: row.state_json.replacen('{', "{\"deleted\":true,", 1),
                ..row
            },
        ] {
            assert!(StateHistoryEntry::try_from(bad).is_err());
        }
        let mut bad = entry();
        bad.state.after = StateValue::Text {
            text: String::new(),
        };
        assert!(StateChangeRow::try_from(bad).is_err());
    }

    #[test]
    fn rejects_extra_fields_bad_tags_and_inconsistent_values_on_either_side() {
        let row = StateChangeRow::try_from(entry()).unwrap();
        let original: Value = serde_json::from_str(&row.state_json).unwrap();
        let reject = |value: Value| {
            let bad = StateChangeRow {
                state_json: value.to_string(),
                ..row.clone()
            };
            assert!(
                StateHistoryEntry::try_from(bad).is_err(),
                "accepted {value}"
            );
        };
        let mut positional = original.clone();
        positional["first"] = json!([
            "role.current",
            "s:1",
            original["first"]["quoteDigest"],
            "default"
        ]);
        reject(positional);
        for side in ["before", "after"] {
            let mut missing = original.clone();
            missing.as_object_mut().unwrap().remove(side);
            reject(missing);
            for invalid in [
                json!(null),
                json!({}),
                json!({"kind":"other"}),
                json!({"kind":"unknown","value":"x"}),
                json!({"kind":"ended","text":null}),
                json!({"kind":"text"}),
                json!({"kind":"text","text":""}),
                json!({"kind":"text","text":"x","extra":false}),
            ] {
                let mut value = original.clone();
                value[side] = invalid;
                reject(value);
            }
        }
        for (path, invalid) in [
            ("schemaVersion", json!(2)),
            ("before", original["after"].clone()),
            ("after", json!({"kind":"text", "text":"x".repeat(4097)})),
            ("startUtf16", json!(2)),
            ("endUtf16", json!(-1)),
            ("proposalId", json!("")),
            ("revisionId", json!("\u{feff}")),
            ("phaseId", json!("")),
            ("revisionToken", json!("bad")),
            ("updatedAt", json!("bad")),
            ("deleted", json!(1)),
            ("quote", json!(null)),
            ("aliases", json!([original["first"]])),
        ] {
            let mut value = original.clone();
            value[path] = invalid;
            reject(value);
        }
        for (field, invalid) in [
            ("facetKey", "other"),
            ("discriminator", "other"),
            ("quoteDigest", "bad"),
        ] {
            let mut value = original.clone();
            let mut alias = original["first"].clone();
            alias["sceneId"] = json!("s:2");
            alias[field] = json!(invalid);
            value["aliases"] = json!([alias]);
            reject(value);
        }
        for (field, invalid) in [("sceneId", "s:2"), ("quoteDigest", "bad"), ("quote", "no")] {
            let mut value = original.clone();
            value["first"][field] = json!(invalid);
            reject(value);
        }
    }
}
