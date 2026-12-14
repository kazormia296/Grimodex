//! Standalone Phase proposal validation, independent of Envelope V2 and storage.

use serde_json::{Map, Value};

use crate::contract_string::is_contract_non_empty;
use crate::narrative_ir::{
    integer_json_u64, object, reject_unknown, require, validation_error, NarrativeIrValidationError,
};

#[derive(Debug, PartialEq, Eq)]
pub enum PhaseBinding<'a> {
    CreateNew {
        entry_id: &'a str,
        anchor_node_id: &'a str,
    },
    BindExisting {
        entry_id: &'a str,
        phase_id: &'a str,
        expected_version: u64,
    },
    Unresolved,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PhaseSummaryChange<'a> {
    Keep,
    Inherit,
    Empty,
    Text(&'a str),
}

#[derive(Debug, PartialEq, Eq)]
pub struct PhaseChanges<'a> {
    pub label: Option<&'a str>,
    pub summary: PhaseSummaryChange<'a>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct PhaseProposal<'a> {
    pub binding: PhaseBinding<'a>,
    pub changes: PhaseChanges<'a>,
}

fn required_text<'a>(
    fields: &'a Map<String, Value>,
    key: &str,
    path: &str,
) -> Result<&'a str, NarrativeIrValidationError> {
    require(fields, key, path)?
        .as_str()
        .filter(|text| is_contract_non_empty(text))
        .ok_or_else(|| validation_error("invalid-phase-string", format!("{path}.{key}")))
}

fn validate_binding(value: &Value) -> Result<PhaseBinding<'_>, NarrativeIrValidationError> {
    let path = "binding";
    let fields = object(value, path)?;
    match require(fields, "kind", path)?.as_str() {
        Some("create-new") => {
            reject_unknown(fields, &["kind", "entryId", "anchorNodeId"], path)?;
            Ok(PhaseBinding::CreateNew {
                entry_id: required_text(fields, "entryId", path)?,
                anchor_node_id: required_text(fields, "anchorNodeId", path)?,
            })
        }
        Some("bind-existing") => {
            reject_unknown(
                fields,
                &["kind", "entryId", "phaseId", "expectedVersion"],
                path,
            )?;
            // The reviewed version must round-trip exactly through JavaScript.
            let expected_version = integer_json_u64(require(fields, "expectedVersion", path)?)
                .filter(|version| *version <= 9_007_199_254_740_991)
                .ok_or_else(|| {
                    validation_error("invalid-phase-version", "binding.expectedVersion")
                })?;
            Ok(PhaseBinding::BindExisting {
                entry_id: required_text(fields, "entryId", path)?,
                phase_id: required_text(fields, "phaseId", path)?,
                expected_version,
            })
        }
        Some("unresolved") => {
            reject_unknown(fields, &["kind"], path)?;
            Ok(PhaseBinding::Unresolved)
        }
        _ => Err(validation_error("invalid-phase-binding", "binding.kind")),
    }
}

/// Validate the proposal shape only, without resolving IDs or comparing stored versions.
pub fn validate_phase_proposal(
    value: &Value,
) -> Result<PhaseProposal<'_>, NarrativeIrValidationError> {
    let phase = object(value, "phase")?;
    reject_unknown(phase, &["binding", "changes"], "phase")?;
    let binding = validate_binding(require(phase, "binding", "phase")?)?;
    let changes = object(require(phase, "changes", "phase")?, "changes")?;
    reject_unknown(changes, &["label", "summary"], "changes")?;
    if changes.is_empty() {
        return Err(validation_error("empty-phase-changes", "changes"));
    }
    let label =
        if matches!(binding, PhaseBinding::CreateNew { .. }) || changes.contains_key("label") {
            Some(required_text(changes, "label", "changes")?)
        } else {
            None
        };
    let summary = match changes.get("summary") {
        None => PhaseSummaryChange::Keep,
        Some(Value::Null) => PhaseSummaryChange::Inherit,
        Some(Value::String(text)) if text.is_empty() => PhaseSummaryChange::Empty,
        Some(Value::String(text)) => PhaseSummaryChange::Text(text),
        _ => return Err(validation_error("invalid-phase-summary", "changes.summary")),
    };
    Ok(PhaseProposal {
        binding,
        changes: PhaseChanges { label, summary },
    })
}

/// An approved operation must have a resolved target, unlike a proposal.
pub fn validate_approved_phase_operation(
    value: &Value,
) -> Result<PhaseProposal<'_>, NarrativeIrValidationError> {
    let proposal = validate_phase_proposal(value)?;
    if proposal.binding == PhaseBinding::Unresolved {
        return Err(validation_error("unresolved-phase-binding", "binding"));
    }
    Ok(proposal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn create() -> Value {
        json!({
            "binding": {"kind": "create-new", "entryId": "e", "anchorNodeId": "s"},
            "changes": {"label": "第一期"}
        })
    }

    fn existing() -> Value {
        json!({
            "binding": {"kind": "bind-existing", "entryId": "e", "phaseId": "p", "expectedVersion": 0},
            "changes": {"label": "改名"}
        })
    }

    fn rejected(value: &Value, expected_path: &str) {
        let err = validate_phase_proposal(value).unwrap_err();
        assert!(
            matches!(&err, NarrativeIrValidationError::Validation { path, .. } if path == expected_path),
            "{err} for {value}"
        );
    }

    #[test]
    fn resolved_bindings_preserve_ids_and_zero_version() {
        let value = create();
        let new = validate_approved_phase_operation(&value).unwrap();
        assert_eq!(
            new.binding,
            PhaseBinding::CreateNew {
                entry_id: "e",
                anchor_node_id: "s"
            }
        );
        assert_eq!(new.changes.label, Some("第一期"));
        assert_eq!(new.changes.summary, PhaseSummaryChange::Keep);

        let value = existing();
        let bound = validate_approved_phase_operation(&value).unwrap();
        assert_eq!(
            bound.binding,
            PhaseBinding::BindExisting {
                entry_id: "e",
                phase_id: "p",
                expected_version: 0
            }
        );
    }

    #[test]
    fn summary_is_sparse_and_only_takes_plain_text_or_null() {
        for (input, expected) in [
            (json!(null), PhaseSummaryChange::Inherit),
            (json!(""), PhaseSummaryChange::Empty),
            (json!(" 概要\n"), PhaseSummaryChange::Text(" 概要\n")),
            (
                json!(r#"{"type":"doc"}"#),
                PhaseSummaryChange::Text(r#"{"type":"doc"}"#),
            ),
        ] {
            let mut value = existing();
            value["changes"] = json!({"summary": input});
            let changes = validate_approved_phase_operation(&value).unwrap().changes;
            assert_eq!(changes.label, None);
            assert_eq!(changes.summary, expected);
        }
        for invalid in [json!({"type": "doc"}), json!([]), json!(false), json!(0)] {
            let mut value = create();
            value["changes"]["summary"] = invalid;
            rejected(&value, "changes.summary");
        }
    }

    #[test]
    fn unresolved_is_a_proposal_only() {
        let mut value = create();
        value["binding"] = json!({"kind": "unresolved"});
        assert_eq!(
            validate_phase_proposal(&value).unwrap().binding,
            PhaseBinding::Unresolved
        );
        assert!(matches!(
            validate_approved_phase_operation(&value),
            Err(NarrativeIrValidationError::Validation {
                reason: "unresolved-phase-binding",
                ..
            })
        ));
        for key in ["entryId", "phaseId", "anchorNodeId", "expectedVersion"] {
            let mut mixed = value.clone();
            mixed["binding"][key] = json!(null);
            rejected(&mixed, &format!("binding.{key}"));
        }
    }

    #[test]
    fn binding_fields_are_required_and_exclusive() {
        for (value, key) in [
            (create(), "entryId"),
            (create(), "anchorNodeId"),
            (existing(), "entryId"),
            (existing(), "phaseId"),
        ] {
            let mut missing = value.clone();
            missing["binding"].as_object_mut().unwrap().remove(key);
            rejected(&missing, &format!("binding.{key}"));
            for invalid in [json!(""), json!(" \u{feff}"), json!(null), json!(1)] {
                let mut bad = value.clone();
                bad["binding"][key] = invalid;
                rejected(&bad, &format!("binding.{key}"));
            }
        }
        for (mut value, key) in [
            (create(), "phaseId"),
            (create(), "expectedVersion"),
            (existing(), "anchorNodeId"),
        ] {
            value["binding"][key] = json!(null);
            rejected(&value, &format!("binding.{key}"));
        }
        let mut value = existing();
        value["binding"]["kind"] = json!("other");
        rejected(&value, "binding.kind");
    }

    #[test]
    fn expected_version_is_a_required_non_negative_safe_integer() {
        let mut value = existing();
        value["binding"]
            .as_object_mut()
            .unwrap()
            .remove("expectedVersion");
        rejected(&value, "binding.expectedVersion");
        for invalid in [
            json!(-1),
            json!(0.5),
            json!("0"),
            json!(false),
            json!(null),
            json!(9_007_199_254_740_992_u64),
        ] {
            value["binding"]["expectedVersion"] = invalid;
            rejected(&value, "binding.expectedVersion");
        }
        value["binding"]["expectedVersion"] = json!(7.0);
        assert!(matches!(
            validate_phase_proposal(&value).unwrap().binding,
            PhaseBinding::BindExisting {
                expected_version: 7,
                ..
            }
        ));
    }

    #[test]
    fn label_is_required_for_creation_and_empty_changes_are_invalid() {
        let mut value = create();
        value["changes"] = json!({"summary": "概要"});
        rejected(&value, "changes.label");
        let mut value = existing();
        value["changes"] = json!({});
        rejected(&value, "changes");
        for invalid in [json!(null), json!(""), json!("　"), json!(false)] {
            value["changes"] = json!({"summary": null, "label": invalid});
            rejected(&value, "changes.label");
        }
    }

    #[test]
    fn rejects_unrecognized_and_out_of_scope_fields_even_when_null() {
        for key in [
            "contentOverride",
            "contextModeOverride",
            "entryId",
            "anchorNodeId",
            "details",
            "other",
        ] {
            for mut value in [create(), existing()] {
                value["changes"][key] = json!(null);
                rejected(&value, &format!("changes.{key}"));
            }
        }
        let mut value = existing();
        value["extra"] = json!(true);
        rejected(&value, "phase.extra");
    }
}
