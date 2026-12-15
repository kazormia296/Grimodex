//! `codex_state_changes` v56 の行変換と、呼び手の取引内での同一性の照合。

use grimodex_core::state_change::{
    valid_state_id, InvalidStateChange, Occurrence, StateChange, StateValue,
};
use rusqlite::{params, OptionalExtension, Transaction};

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
        if !shape.is_object()
            || !shape["first"].is_object()
            || !shape["before"].is_object()
            || !shape["after"].is_object()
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

const PAGE_SIZE: i64 = 64;

#[derive(Debug, PartialEq, Eq)]
struct ChangeRef {
    change_id: String,
    version: i64,
    deleted: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Identity {
    Same {
        change: ChangeRef,
        same_values: bool,
    },
    Deleted(ChangeRef),
    Choice(Vec<ChangeRef>),
    New,
}

#[derive(Debug, PartialEq, Eq)]
enum IdentityError {
    MissingEntry,
    WrongProject,
    Unknown,
}

impl From<rusqlite::Error> for IdentityError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Unknown
    }
}

/// 検証済みの観測を取込済みの履歴と照合する。途中の一致だけでは確定しない。
fn identify_change(
    tx: &Transaction<'_>,
    project_id: &str,
    entry_id: &str,
    observed: &Occurrence,
    before: &StateValue,
    after: &StateValue,
) -> Result<Identity, IdentityError> {
    let belongs: bool = tx
        .query_row(
            "SELECT project_id = ?2 FROM codex_entries WHERE id = ?1",
            [entry_id, project_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or(IdentityError::MissingEntry)?;
    if !belongs {
        return Err(IdentityError::WrongProject);
    }

    let mut query = tx.prepare(
        "SELECT change_id, entry_id, occurrence_key, version, state_json
         FROM codex_state_changes WHERE entry_id = ?1 AND occurrence_key >= ?2
         ORDER BY occurrence_key LIMIT ?3 OFFSET ?4",
    )?;
    let mut cursor = None::<String>;
    let mut candidates = Vec::new();
    let mut exact = None;
    let mut ambiguous = false;
    loop {
        // 初回は壊れた空キーも読む。次からは一意な前ページ末尾の1行だけを飛ばす。
        let mut rows = query.query(params![
            entry_id,
            cursor.as_deref().unwrap_or_default(),
            PAGE_SIZE,
            cursor.is_some()
        ])?;
        let mut count = 0;
        while let Some(row) = rows.next()? {
            count += 1;
            let raw = StateChangeRow {
                change_id: row.get(0)?,
                entry_id: row.get(1)?,
                occurrence_key: row.get(2)?,
                version: row.get(3)?,
                state_json: row.get(4)?,
            };
            if count == PAGE_SIZE {
                cursor = Some(raw.occurrence_key.clone());
            }
            let entry = StateHistoryEntry::try_from(raw).map_err(|_| IdentityError::Unknown)?;
            let state = entry.state;
            if state.first.facet_key != observed.facet_key {
                continue;
            }
            let same_values = state.before == *before && state.after == *after;
            let mut related = same_values;
            for known in std::iter::once(&state.first).chain(&state.aliases) {
                let scene = known.scene_id == observed.scene_id;
                let quote = known.quote_digest == observed.quote_digest;
                related |= scene || quote;
                if known == observed {
                    ambiguous |= exact.is_some();
                    exact = Some((candidates.len(), same_values));
                } else if scene && quote {
                    // 同所の別件は、他に完全一致があっても選択を要する。
                    ambiguous = true;
                }
            }
            if related {
                candidates.push(ChangeRef {
                    change_id: entry.change_id,
                    version: entry.version,
                    deleted: state.deleted,
                });
            }
        }
        if count < PAGE_SIZE {
            break;
        }
    }
    if let Some((index, same_values)) = exact.filter(|_| !ambiguous) {
        let change = candidates.swap_remove(index);
        return Ok(if change.deleted {
            Identity::Deleted(change)
        } else {
            Identity::Same {
                change,
                same_values,
            }
        });
    }
    Ok(if candidates.is_empty() {
        Identity::New
    } else {
        Identity::Choice(candidates)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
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
                current_index: 0,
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

    fn history(rows: &[StateChangeRow]) -> rusqlite::Connection {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        let data: Vec<_> = rows
            .iter()
            .map(|r| {
                json!([
                    r.change_id,
                    r.entry_id,
                    r.occurrence_key,
                    r.version,
                    r.state_json
                ])
            })
            .collect();
        db.execute(
            "CREATE TEMP TABLE codex_state_changes AS
             SELECT value ->> 0 AS change_id, value ->> 1 AS entry_id,
                    value ->> 2 AS occurrence_key, value ->> 3 AS version,
                    value ->> 4 AS state_json FROM json_each(?1)",
            [json!(data).to_string()],
        )
        .unwrap();
        db.execute_batch(
            "CREATE UNIQUE INDEX by_occurrence ON codex_state_changes(entry_id, occurrence_key);
             CREATE TEMP VIEW codex_entries AS SELECT 'entry:1' AS id, 'p' AS project_id
                UNION ALL SELECT 'entry:2', 'p';
             PRAGMA query_only = ON;",
        )
        .unwrap();
        db
    }

    fn lookup(rows: &[StateChangeRow], observed: &StateChange) -> Result<Identity, IdentityError> {
        identify_change(
            &history(rows).transaction().unwrap(),
            "p",
            "entry:1",
            &observed.first,
            &observed.before,
            &observed.after,
        )
    }

    fn reference(item: &StateHistoryEntry) -> ChangeRef {
        ChangeRef {
            change_id: item.change_id.clone(),
            version: item.version,
            deleted: item.state.deleted,
        }
    }

    #[test]
    fn reextraction_checks_both_values_and_retains_inactive_aliases() {
        let mut item = entry();
        item.version = 7;
        let alias =
            Occurrence::from_verified_quote("role.current", "s:2", "改稿", "default").unwrap();
        item.state.aliases.push(alias.clone());
        let rows = [StateChangeRow::try_from(item.clone()).unwrap()];
        let same = |same_values| {
            Ok(Identity::Same {
                change: reference(&item),
                same_values,
            })
        };
        let mut observed = entry().state;
        assert_eq!(lookup(&rows, &observed), same(true));
        observed.first = alias;
        assert_eq!(lookup(&rows, &observed), same(true));
        observed.before = StateValue::Text {
            text: "訂正".into(),
        };
        assert_eq!(lookup(&rows, &observed), same(false));
        observed.before = StateValue::Unknown {};
        observed.after = StateValue::Text {
            text: "訂正".into(),
        };
        assert_eq!(lookup(&rows, &observed), same(false));
    }

    #[test]
    fn deleted_match_is_not_restored_and_near_matches_require_choice() {
        let mut item = entry();
        item.state.deleted = true;
        item.state.aliases.push(
            Occurrence::from_verified_quote("role.current", "s:2", "改稿", "default").unwrap(),
        );
        let rows = [StateChangeRow::try_from(item.clone()).unwrap()];
        let mut observed = entry().state;
        assert_eq!(
            lookup(&rows, &observed),
            Ok(Identity::Deleted(reference(&item)))
        );
        for (scene, quote, same_values, related) in [
            ("s:1", "改訂", false, true),
            ("s:2", "改訂", false, true),
            ("s:3", "改稿", false, true),
            ("s:3", "別", true, true),
            ("s:3", "別", false, false),
        ] {
            observed.first =
                Occurrence::from_verified_quote("role.current", scene, quote, "default").unwrap();
            observed.after = if same_values {
                StateValue::Ended {}
            } else {
                StateValue::Text { text: "別".into() }
            };
            let expected = if related {
                Identity::Choice(vec![reference(&item)])
            } else {
                Identity::New
            };
            assert_eq!(lookup(&rows, &observed), Ok(expected));
        }
        observed = entry().state;
        observed.first.facet_key = "other".into();
        assert_eq!(lookup(&rows, &observed), Ok(Identity::New));
    }

    #[test]
    fn grouped_discriminators_or_multiple_exact_changes_override_a_single_match() {
        let first = entry();
        let mut other = entry();
        other.change_id = "change:2".into();
        other.version = 3;
        other.state.deleted = true;
        other.state.first.discriminator = "another".into();
        let row = StateChangeRow::try_from(first.clone()).unwrap();
        let tagged = StateChangeRow::try_from(other.clone()).unwrap();
        assert_eq!(
            lookup(&[tagged.clone(), row.clone()], &first.state),
            Ok(Identity::Choice(vec![reference(&other), reference(&first)]))
        );
        assert_eq!(
            lookup(&[tagged], &first.state),
            Ok(Identity::Choice(vec![reference(&other)]))
        );
        other.state.first =
            Occurrence::from_verified_quote("role.current", "s:2", "別", "default").unwrap();
        other.state.aliases.push(first.state.first.clone());
        let aliased = StateChangeRow::try_from(other.clone()).unwrap();
        assert_eq!(
            lookup(&[row, aliased], &first.state),
            Ok(Identity::Choice(vec![reference(&first), reference(&other)]))
        );
    }

    #[test]
    fn only_a_complete_entry_scan_can_establish_identity() {
        let mut rows = Vec::new();
        for n in 1..=2 * PAGE_SIZE + 1 {
            let mut item = entry();
            item.change_id = format!("change:{n}");
            item.state.first.scene_id = format!("s:{n:04}");
            rows.push(StateChangeRow::try_from(item.clone()).unwrap());
            if [PAGE_SIZE - 1, PAGE_SIZE, PAGE_SIZE + 1, 2 * PAGE_SIZE + 1].contains(&n) {
                assert_eq!(
                    lookup(&rows, &item.state),
                    Ok(Identity::Same {
                        change: reference(&item),
                        same_values: true,
                    })
                );
            }
        }
        let mut observed = entry().state;
        observed.first.scene_id = "s:0001".into();
        rows.last_mut().unwrap().version = 0;
        assert_eq!(lookup(&rows, &observed), Err(IdentityError::Unknown));
        rows.last_mut().unwrap().entry_id = "entry:2".into();
        assert!(matches!(
            lookup(&rows, &observed),
            Ok(Identity::Same { .. })
        ));
        rows[0].occurrence_key.clear();
        assert_eq!(lookup(&rows, &observed), Err(IdentityError::Unknown));
    }

    #[test]
    fn empty_history_is_new_only_for_the_requested_project_and_entry() {
        let mut db = history(&[]);
        let tx = db.transaction().unwrap();
        let state = entry().state;
        let check = |project, id| {
            identify_change(&tx, project, id, &state.first, &state.before, &state.after)
        };
        assert_eq!(check("p", "entry:1"), Ok(Identity::New));
        assert_eq!(check("other", "entry:1"), Err(IdentityError::WrongProject));
        assert_eq!(check("p", "missing"), Err(IdentityError::MissingEntry));
        let mut unavailable = rusqlite::Connection::open_in_memory().unwrap();
        assert_eq!(
            identify_change(
                &unavailable.transaction().unwrap(),
                "p",
                "entry:1",
                &state.first,
                &state.before,
                &state.after
            ),
            Err(IdentityError::Unknown)
        );
    }

    #[test]
    fn scene_revision_round_trips_without_reformatting_the_timestamp() {
        for token in [
            "v3@2026-12-15 01:02:03",
            "v3@2026-12-15 01:02:03.123",
            "v3@2026-12-15T01:02:03.123",
            "v3@2026-12-15T01:02:03+00:00",
        ] {
            let mut original = entry();
            original.state.revision_token = token.into();
            let row = StateChangeRow::try_from(original.clone()).unwrap();
            assert_eq!(StateHistoryEntry::try_from(row).unwrap(), original);
        }
    }

    #[test]
    fn rejects_malformed_revision_timestamps() {
        let mut row = StateChangeRow::try_from(entry()).unwrap();
        let mut value: Value = serde_json::from_str(&row.state_json).unwrap();
        for token in ["v3@abc", "v3@2026-13-40 99:00:00"] {
            value["revisionToken"] = json!(token);
            row.state_json = value.to_string();
            assert!(StateHistoryEntry::try_from(row.clone()).is_err(), "{token}");
        }
    }

    #[test]
    fn rejects_positional_values_on_both_sides() {
        let mut row = StateChangeRow::try_from(entry()).unwrap();
        let mut value: Value = serde_json::from_str(&row.state_json).unwrap();
        for (side, other) in [("before", "after"), ("after", "before")] {
            value[other] = json!({"kind":"text", "text":"y"});
            for array in [json!(["unknown"]), json!(["ended"]), json!(["text", "x"])] {
                value[side] = array;
                row.state_json = value.to_string();
                assert!(
                    StateHistoryEntry::try_from(row.clone()).is_err(),
                    "accepted {side}: {}",
                    value[side]
                );
            }
        }
    }

    #[test]
    fn returning_to_first_keeps_the_alias_and_occurrence_key() {
        let initial = entry();
        let mut row = StateChangeRow::try_from(initial.clone()).unwrap();
        let key = row.occurrence_key.clone();
        let alias =
            Occurrence::from_verified_quote("role.current", "s:2", "改稿", "default").unwrap();
        let mut value: Value = serde_json::from_str(&row.state_json).unwrap();
        value["aliases"] = json!([alias]);
        for (index, start, token) in [
            (1, 4, "v1@2026-02-01T00:00:00Z"),
            (0, 0, "v2@2026-03-01T00:00:00Z"),
        ] {
            value["currentIndex"] = json!(index);
            value["startUtf16"] = json!(start);
            value["endUtf16"] = json!(start + 2);
            value["revisionToken"] = json!(token);
            row.state_json = value.to_string();
            row.version += 1;
            let restored = StateHistoryEntry::try_from(row).unwrap();
            assert_eq!(restored.state.first, initial.state.first);
            assert_eq!(restored.state.aliases, std::slice::from_ref(&alias));
            row = StateChangeRow::try_from(restored).unwrap();
            assert_eq!(row.occurrence_key, key);
            value = serde_json::from_str(&row.state_json).unwrap();
            assert_eq!(value["currentIndex"], index);
            assert_eq!(value["startUtf16"], start);
            assert_eq!(value["endUtf16"], start + 2);
            assert_eq!(value["revisionToken"], token);
        }
        value["currentIndex"] = json!(2);
        row.state_json = value.to_string();
        assert!(StateHistoryEntry::try_from(row).is_err());
    }

    #[test]
    fn omitted_phase_round_trips_at_the_json_limit() {
        let mut row = StateChangeRow::try_from(entry()).unwrap();
        let mut value: Value = serde_json::from_str(&row.state_json).unwrap();
        value.as_object_mut().unwrap().remove("phaseId");
        let base = value.to_string().len();
        for size in [MAX_STATE_JSON_BYTES - 1, MAX_STATE_JSON_BYTES] {
            value["updatedAt"] = json!(format!(
                "2026-01-02T00:00:00.{}Z",
                "0".repeat(size - base - 1)
            ));
            row.state_json = value.to_string();
            assert_eq!(row.state_json.len(), size);
            let restored = StateHistoryEntry::try_from(row.clone()).unwrap();
            let rewritten = StateChangeRow::try_from(restored.clone()).unwrap();
            assert_eq!(rewritten.state_json.len(), size);
            assert_eq!(StateHistoryEntry::try_from(rewritten).unwrap(), restored);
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
        corrected.state.current_index = 1;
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
        let mut complete = entry().state;
        complete.phase_id = Some("phase".into());
        let fields = serde_json::to_value(complete).unwrap();
        reject(Value::Array(
            fields.as_object().unwrap().values().cloned().collect(),
        ));
        let mut positional = original.clone();
        positional["first"] = json!([
            "role.current",
            "s:1",
            original["first"]["quoteDigest"],
            "default"
        ]);
        reject(positional);
        let mut alias = original.clone();
        alias["aliases"] = json!([[
            "role.current",
            "s:2",
            original["first"]["quoteDigest"],
            "default"
        ]]);
        reject(alias);
        for field in ["currentIndex", "before", "after"] {
            let mut missing = original.clone();
            missing.as_object_mut().unwrap().remove(field);
            reject(missing);
        }
        for side in ["before", "after"] {
            for invalid in [
                json!(null),
                json!({}),
                json!({"kind":"other"}),
                json!({"kind":0}),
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
            ("currentIndex", json!([0])),
            ("currentIndex", json!(1)),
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
