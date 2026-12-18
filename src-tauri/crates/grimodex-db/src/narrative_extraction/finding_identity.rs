//! Versioned, bundled Finding Rule Registry and stable Finding identity.
//!
//! This module deliberately keeps the rule contract in the repository rather
//! than in workspace data.  A workspace may contain derived observations, but
//! it must not be able to replace the executable meaning of a Finding rule.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const BUNDLED_FINDING_RULE_ID: &str = "narrative.consumer-freshness";
pub const BUNDLED_FINDING_RULE_VERSION: u32 = 1;
pub const MAINTENANCE_FAILURE_FINDING_RULE_ID: &str = "narrative.maintenance-contract-failure";
pub const MAINTENANCE_FAILURE_FINDING_RULE_VERSION: u32 = 2;

const EDGE_IDENTITY_SCOPE: &str = "edge";
const MAINTENANCE_WORK_IDENTITY_SCOPE: &str = "maintenance-work";
const AMBIGUOUS_IDENTITY_RULE_ID: &str = "narrative.health.ambiguous-identity";
const ENTRY_SURFACE_IDENTITY_SCOPE: &str = "entry-surface";
const ENTRY_SURFACE_REASON: &str = "surface-matches-multiple-entries";
const ENTRY_SURFACE_FIELDS: &[&str] = &["stableSubject", "reasonCode", "evidenceDetailDigest"];
const DURABLE_DERIVED_HISTORY_STORAGE_CLASS: &str = "durable-derived-history";
const MAINTENANCE_RUN_FINALIZATION_AUTHORITY: &str = "maintenance-run-finalization-transaction";
const EDGE_REQUIRED_FIELDS: &[&str] =
    &["stableSubject", "edgeId", "reasonCode", "evidenceFreshness"];
const MAINTENANCE_WORK_REQUIRED_FIELDS: &[&str] = &[
    "stableSubject",
    "failureCode",
    "reasonCode",
    "evidenceFreshness",
    "evidenceDetailDigest",
];
const EDGE_REQUIRED_MATERIAL_BASIS_FIELDS: &[&str] =
    &["stableSubject", "edgeId", "reasonCode", "evidenceFreshness"];
const MAINTENANCE_WORK_REQUIRED_MATERIAL_BASIS_FIELDS: &[&str] = &[
    "stableSubject",
    "failureCode",
    "reasonCode",
    "evidenceFreshness",
    "evidenceDetailDigest",
];

const BUNDLED_FINDING_CONTRACT: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../policies/narrative/narrative-finding-contract.json"
));

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct FindingRule {
    #[serde(rename = "ruleId")]
    pub rule_id: String,
    pub version: u32,
    #[serde(rename = "identityScope")]
    pub identity_scope: String,
    #[serde(rename = "observationFields")]
    pub observation_fields: Vec<String>,
    #[serde(rename = "materialBasisFields")]
    pub material_basis_fields: Vec<String>,
    /// Durable rules declare their own storage class and writer.
    #[serde(rename = "observationStorageClass")]
    pub observation_storage_class: Option<String>,
    #[serde(rename = "writerAuthority")]
    pub writer_authority: Option<String>,
    #[serde(
        rename = "reasonCodes",
        default,
        deserialize_with = "deserialize_reason_codes",
        skip_serializing_if = "Option::is_none"
    )]
    pub reason_codes: Option<Vec<String>>,
}

// A missing list preserves the legacy canonical form; an explicit null is invalid.
fn deserialize_reason_codes<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Vec<String>>, D::Error> {
    Vec::deserialize(deserializer).map(Some)
}

impl FindingRule {
    pub(crate) fn validate_reason_code(&self, reason: &str) -> anyhow::Result<()> {
        if let Some(codes) = &self.reason_codes {
            anyhow::ensure!(
                codes.iter().any(|code| code == reason),
                "NEX_FINDING_REASON_INVALID: reason is not declared by '{}@{}'",
                self.rule_id,
                self.version
            );
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize)]
struct FindingContractDocument {
    #[serde(rename = "schemaVersion")]
    schema_version: u32,
    contract: String,
    rules: Vec<FindingRule>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FindingRuleRegistry {
    rules: Vec<FindingRule>,
}

impl FindingRuleRegistry {
    pub fn resolve(&self, rule_id: &str, version: u32) -> anyhow::Result<&FindingRule> {
        self.rules
            .iter()
            .find(|rule| rule.rule_id == rule_id && rule.version == version)
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "NEX_FINDING_RULE_UNKNOWN: no bundled Finding rule '{rule_id}' version {version}"
                )
            })
    }

    /// Canonical value used by the maintenance contract coordinate. Rules
    /// are sorted by `(ruleId, version)` so policy file ordering cannot alter
    /// the digest.
    pub fn canonical_value(&self) -> anyhow::Result<serde_json::Value> {
        let mut rules = self.rules.clone();
        rules.sort_by(|left, right| {
            left.rule_id
                .cmp(&right.rule_id)
                .then(left.version.cmp(&right.version))
        });
        Ok(serde_json::to_value(rules)?)
    }
}

fn validate_declared_fields(
    rule: &FindingRule,
    fields: &[String],
    required: &[&str],
    field_kind: &str,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        !fields.is_empty(),
        "NEX_FINDING_RULE_REGISTRY_INVALID: rule '{}@{}' has no {field_kind}",
        rule.rule_id,
        rule.version
    );
    anyhow::ensure!(
        fields
            .iter()
            .all(|field| required.contains(&field.as_str())),
        "NEX_FINDING_RULE_REGISTRY_INVALID: rule '{}@{}' has an unsupported {field_kind} field",
        rule.rule_id,
        rule.version
    );
    anyhow::ensure!(
        fields
            .iter()
            .all(|field| { fields.iter().filter(|other| *other == field).count() == 1 }),
        "NEX_FINDING_RULE_REGISTRY_INVALID: rule '{}@{}' has duplicate {field_kind} fields",
        rule.rule_id,
        rule.version
    );
    for field in required {
        anyhow::ensure!(
            fields.iter().any(|declared| declared == field),
            "NEX_FINDING_RULE_REGISTRY_INVALID: rule '{}@{}' is missing {field_kind} field '{field}'",
            rule.rule_id,
            rule.version
        );
    }
    Ok(())
}

fn validate_finding_rule(rule: &FindingRule, index: usize) -> anyhow::Result<()> {
    anyhow::ensure!(
        !rule.rule_id.trim().is_empty()
            && rule.rule_id.chars().all(|character| {
                character.is_ascii_lowercase()
                    || character.is_ascii_digit()
                    || matches!(character, '.' | '-' | '_')
            }),
        "NEX_FINDING_RULE_REGISTRY_INVALID: rule {index} has an invalid ruleId"
    );
    anyhow::ensure!(
        rule.version > 0,
        "NEX_FINDING_RULE_REGISTRY_INVALID: rule {index} has an invalid version"
    );
    let (observation_fields, basis_fields) = match rule.identity_scope.as_str() {
        EDGE_IDENTITY_SCOPE => (EDGE_REQUIRED_FIELDS, EDGE_REQUIRED_MATERIAL_BASIS_FIELDS),
        MAINTENANCE_WORK_IDENTITY_SCOPE => (
            MAINTENANCE_WORK_REQUIRED_FIELDS,
            MAINTENANCE_WORK_REQUIRED_MATERIAL_BASIS_FIELDS,
        ),
        ENTRY_SURFACE_IDENTITY_SCOPE => (ENTRY_SURFACE_FIELDS, ENTRY_SURFACE_FIELDS),
        _ => anyhow::bail!(
            "NEX_FINDING_RULE_REGISTRY_INVALID: rule '{}@{}' has unsupported identityScope '{}'",
            rule.rule_id,
            rule.version,
            rule.identity_scope
        ),
    };
    if rule.identity_scope != ENTRY_SURFACE_IDENTITY_SCOPE {
        anyhow::ensure!(
            rule.reason_codes.is_none() && rule.rule_id != AMBIGUOUS_IDENTITY_RULE_ID,
            "NEX_FINDING_RULE_REGISTRY_INVALID: ambiguous identity and rule-local reasonCodes require entry-surface"
        );
    }
    validate_declared_fields(
        rule,
        &rule.observation_fields,
        observation_fields,
        "observationFields",
    )?;
    validate_declared_fields(
        rule,
        &rule.material_basis_fields,
        basis_fields,
        "materialBasisFields",
    )?;
    match rule.identity_scope.as_str() {
        EDGE_IDENTITY_SCOPE => {
            anyhow::ensure!(
                rule.observation_storage_class.is_none(),
                "NEX_FINDING_RULE_REGISTRY_INVALID: edge rule '{}@{}' must not override observationStorageClass",
                rule.rule_id,
                rule.version
            );
            anyhow::ensure!(
                rule.writer_authority.is_none(),
                "NEX_FINDING_RULE_REGISTRY_INVALID: edge rule '{}@{}' must not override writerAuthority",
                rule.rule_id,
                rule.version
            );
        }
        MAINTENANCE_WORK_IDENTITY_SCOPE => {
            anyhow::ensure!(
                rule.observation_storage_class.as_deref()
                    == Some(DURABLE_DERIVED_HISTORY_STORAGE_CLASS),
                "NEX_FINDING_RULE_REGISTRY_INVALID: maintenance-work rule '{}@{}' must declare observationStorageClass '{}'",
                rule.rule_id,
                rule.version,
                DURABLE_DERIVED_HISTORY_STORAGE_CLASS
            );
            anyhow::ensure!(
                rule.writer_authority.as_deref() == Some(MAINTENANCE_RUN_FINALIZATION_AUTHORITY),
                "NEX_FINDING_RULE_REGISTRY_INVALID: maintenance-work rule '{}@{}' must declare writerAuthority '{}'",
                rule.rule_id,
                rule.version,
                MAINTENANCE_RUN_FINALIZATION_AUTHORITY
            );
        }
        ENTRY_SURFACE_IDENTITY_SCOPE => {
            anyhow::ensure!(
                rule.rule_id == AMBIGUOUS_IDENTITY_RULE_ID && rule.version == 1,
                "NEX_FINDING_RULE_REGISTRY_INVALID: unsupported entry-surface rule"
            );
            anyhow::ensure!(
                rule.observation_storage_class.as_deref()
                    == Some(DURABLE_DERIVED_HISTORY_STORAGE_CLASS)
                    && rule.writer_authority.as_deref()
                        == Some("structure-health-detector-transaction"),
                "NEX_FINDING_RULE_REGISTRY_INVALID: invalid entry-surface storage or writer"
            );
            anyhow::ensure!(
                matches!(rule.reason_codes.as_deref(), Some([code]) if code == ENTRY_SURFACE_REASON),
                "NEX_FINDING_RULE_REGISTRY_INVALID: invalid entry-surface reasonCodes"
            );
        }
        _ => unreachable!("identity scope validated above"),
    }
    Ok(())
}

/// Parse the executable registry from the bundled policy on every call. The
/// policy is compiled into the binary, so a workspace cannot replace it; a
/// malformed or incomplete bundle is an explicit fail-closed error.
pub fn bundled_finding_rule_registry() -> anyhow::Result<FindingRuleRegistry> {
    parse_finding_rule_registry(BUNDLED_FINDING_CONTRACT)
}

fn parse_finding_rule_registry(contract: &str) -> anyhow::Result<FindingRuleRegistry> {
    let document: FindingContractDocument = serde_json::from_str(contract)
        .map_err(|error| anyhow::anyhow!("NEX_FINDING_RULE_REGISTRY_INVALID: {error}"))?;
    anyhow::ensure!(
        document.schema_version == 1,
        "NEX_FINDING_RULE_REGISTRY_INVALID: unsupported schemaVersion {}",
        document.schema_version
    );
    anyhow::ensure!(
        document.contract == "narrative-finding-contract",
        "NEX_FINDING_RULE_REGISTRY_INVALID: unexpected contract"
    );
    anyhow::ensure!(
        !document.rules.is_empty(),
        "NEX_FINDING_RULE_REGISTRY_INVALID: no rules are bundled"
    );

    for (index, rule) in document.rules.iter().enumerate() {
        validate_finding_rule(rule, index)?;
        anyhow::ensure!(
            !rule.identity_scope.trim().is_empty(),
            "NEX_FINDING_RULE_REGISTRY_INVALID: rule {index} has no identityScope"
        );
        anyhow::ensure!(
            !document.rules[..index].iter().any(|previous| {
                previous.rule_id == rule.rule_id && previous.version == rule.version
            }),
            "NEX_FINDING_RULE_REGISTRY_INVALID: duplicate rule '{}@{}'",
            rule.rule_id,
            rule.version
        );
    }
    Ok(FindingRuleRegistry {
        rules: document.rules,
    })
}

#[derive(Clone, Debug, Serialize)]
pub struct ObservationDigestInput<'a> {
    pub stable_subject: &'a str,
    pub edge_id: Option<&'a str>,
    pub failure_code: Option<&'a str>,
    pub reason_code: &'a str,
    pub evidence_freshness: &'a str,
    /// Rule-declared detail evidence (for example the sealed Verify
    /// reportDigest + graph-state coordinate for graph-repair Findings).
    /// Rules that do not declare `evidenceDetailDigest` ignore it.
    pub evidence_detail_digest: Option<&'a str>,
}

/// The durable result fields that make an Attention disposition stale. Run
/// id, Semantic Epoch, and wall-clock time are intentionally absent: those
/// identify an evaluation, not the material basis of the Finding.
#[derive(Clone, Debug, Serialize)]
pub struct MaterialBasisInput<'a> {
    pub stable_subject: &'a str,
    pub edge_id: Option<&'a str>,
    pub failure_code: Option<&'a str>,
    pub reason_code: &'a str,
    pub evidence_freshness: &'a str,
    /// See [`ObservationDigestInput::evidence_detail_digest`].
    pub evidence_detail_digest: Option<&'a str>,
}

fn resolve_bundled_rule(rule_id: &str, version: u32) -> anyhow::Result<FindingRule> {
    let registry = bundled_finding_rule_registry()?;
    Ok(registry.resolve(rule_id, version)?.clone())
}

fn declared_field_values(
    fields: &[String],
    mut value_for: impl FnMut(&str) -> Option<serde_json::Value>,
) -> anyhow::Result<Vec<serde_json::Value>> {
    fields
        .iter()
        .map(|field| {
            value_for(field).ok_or_else(|| {
                anyhow::anyhow!(
                    "NEX_FINDING_RULE_REGISTRY_INVALID: unsupported declared digest field '{field}'"
                )
            })
        })
        .collect()
}

pub fn stable_finding_identity(
    rule_id: &str,
    version: u32,
    stable_subject: &str,
) -> anyhow::Result<String> {
    let rule = resolve_bundled_rule(rule_id, version)?;
    anyhow::ensure!(
        !stable_subject.trim().is_empty(),
        "NEX_FINDING_IDENTITY_INVALID: stable subject is required"
    );
    let canonical = format!(
        "{}|{}|{}|{}",
        rule.rule_id, rule.version, rule.identity_scope, stable_subject
    );
    Ok(format!(
        "sha256:{}",
        hex::encode(Sha256::digest(canonical.as_bytes()))
    ))
}

pub fn observation_digest(
    rule_id: &str,
    version: u32,
    input: &ObservationDigestInput<'_>,
) -> anyhow::Result<String> {
    let rule = resolve_bundled_rule(rule_id, version)?;
    anyhow::ensure!(
        !input.stable_subject.trim().is_empty(),
        "NEX_FINDING_DIGEST_INVALID: stable subject is required"
    );
    rule.validate_reason_code(input.reason_code)?;
    let declared_values = declared_field_values(&rule.observation_fields, |field| match field {
        "stableSubject" => Some(serde_json::json!(input.stable_subject)),
        "edgeId" => Some(serde_json::json!(input.edge_id)),
        "failureCode" => Some(serde_json::json!(input.failure_code)),
        "reasonCode" => Some(serde_json::json!(input.reason_code)),
        "evidenceFreshness" => Some(serde_json::json!(input.evidence_freshness)),
        "evidenceDetailDigest" => Some(serde_json::json!(input.evidence_detail_digest)),
        _ => None,
    })?;
    let canonical = serde_json::to_vec(&(
        "narrative-finding-observation",
        rule.rule_id,
        rule.version,
        rule.observation_fields,
        declared_values,
    ))?;
    Ok(format!("sha256:{}", hex::encode(Sha256::digest(canonical))))
}

pub fn material_basis_digest(
    rule_id: &str,
    version: u32,
    input: &MaterialBasisInput<'_>,
) -> anyhow::Result<String> {
    let rule = resolve_bundled_rule(rule_id, version)?;
    anyhow::ensure!(
        !input.stable_subject.trim().is_empty(),
        "NEX_FINDING_DIGEST_INVALID: stable subject is required"
    );
    rule.validate_reason_code(input.reason_code)?;
    let declared_values =
        declared_field_values(&rule.material_basis_fields, |field| match field {
            "stableSubject" => Some(serde_json::json!(input.stable_subject)),
            "edgeId" => Some(serde_json::json!(input.edge_id)),
            "failureCode" => Some(serde_json::json!(input.failure_code)),
            "reasonCode" => Some(serde_json::json!(input.reason_code)),
            "evidenceFreshness" => Some(serde_json::json!(input.evidence_freshness)),
            "evidenceDetailDigest" => Some(serde_json::json!(input.evidence_detail_digest)),
            _ => None,
        })?;
    let canonical = serde_json::to_vec(&(
        "narrative-finding-material-basis",
        rule.rule_id,
        rule.version,
        rule.identity_scope,
        rule.material_basis_fields,
        declared_values,
    ))?;
    Ok(format!("sha256:{}", hex::encode(Sha256::digest(canonical))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const HEALTH_RULE: &str = "narrative.health.ambiguous-identity";
    const SURFACE_REASON: &str = "surface-matches-multiple-entries";

    #[test]
    fn entry_surface_rule_is_bundled_with_its_own_reason() -> anyhow::Result<()> {
        let registry = bundled_finding_rule_registry()?;
        let rule = registry.resolve(HEALTH_RULE, 1)?;
        assert_eq!(rule.identity_scope, "entry-surface");
        assert_eq!(
            rule.observation_storage_class.as_deref(),
            Some("durable-derived-history")
        );
        assert_eq!(
            rule.writer_authority.as_deref(),
            Some("structure-health-detector-transaction")
        );
        assert_eq!(
            serde_json::to_value(rule)?["reasonCodes"],
            json!([SURFACE_REASON])
        );
        assert_eq!(
            rule.observation_fields,
            ["stableSubject", "reasonCode", "evidenceDetailDigest"]
        );
        assert_eq!(rule.material_basis_fields, rule.observation_fields);
        let contract: Value = serde_json::from_str(BUNDLED_FINDING_CONTRACT)?;
        let reasons = contract["reasonCodes"].as_array().expect("global codes");
        assert_eq!(reasons.len(), 11);
        assert!(!reasons.contains(&json!(SURFACE_REASON)));
        Ok(())
    }

    #[test]
    fn entry_surface_rejects_invalid_rules_and_mixed_scopes() -> anyhow::Result<()> {
        let registry = bundled_finding_rule_registry()?;
        let original = serde_json::to_value(registry.resolve(HEALTH_RULE, 1)?)?;
        let invalid = |rule: Value| {
            let document = json!({
                "schemaVersion": 1, "contract": "narrative-finding-contract", "rules": [rule]
            });
            assert!(
                parse_finding_rule_registry(&document.to_string()).is_err(),
                "{rule}"
            );
        };
        let mut duplicate: Value = serde_json::from_str(BUNDLED_FINDING_CONTRACT)?;
        duplicate["rules"]
            .as_array_mut()
            .expect("rules")
            .push(original.clone());
        assert!(parse_finding_rule_registry(&duplicate.to_string()).is_err());
        for (key, value) in [
            ("ruleId", json!("narrative.health.other")),
            ("version", json!(2)),
            ("identityScope", json!("unknown")),
            ("reasonCodes", json!(["source-missing"])),
            ("reasonCodes", json!([])),
            ("reasonCodes", json!([SURFACE_REASON, SURFACE_REASON])),
            ("writerAuthority", json!("other-transaction")),
            (
                "observationStorageClass",
                json!("rebuildable-derived-state"),
            ),
        ] {
            let mut rule = original.clone();
            rule[key] = value;
            invalid(rule);
        }
        for key in original.as_object().expect("rule").keys() {
            let mut rule = original.clone();
            rule.as_object_mut().expect("rule").remove(key);
            invalid(rule);
        }
        for key in ["observationFields", "materialBasisFields"] {
            for field in ["edgeId", "failureCode", "stableSubject"] {
                let mut rule = original.clone();
                rule[key][1] = json!(field);
                invalid(rule);
            }
        }
        for rule in registry
            .rules
            .iter()
            .filter(|rule| rule.rule_id != HEALTH_RULE)
        {
            let mut legacy = serde_json::to_value(rule)?;
            assert!(legacy.get("reasonCodes").is_none());
            for reasons in [json!([SURFACE_REASON]), json!([]), Value::Null] {
                legacy["reasonCodes"] = reasons;
                invalid(legacy.clone());
            }
        }
        Ok(())
    }

    fn basis_for<'a>(input: &ObservationDigestInput<'a>) -> MaterialBasisInput<'a> {
        MaterialBasisInput {
            stable_subject: input.stable_subject,
            edge_id: input.edge_id,
            failure_code: input.failure_code,
            reason_code: input.reason_code,
            evidence_freshness: input.evidence_freshness,
            evidence_detail_digest: input.evidence_detail_digest,
        }
    }

    #[test]
    fn entry_surface_digests_reject_a_global_reason() {
        for reason_code in [SURFACE_REASON, "source-missing"] {
            let observation = ObservationDigestInput {
                stable_subject: "surface:1",
                edge_id: None,
                failure_code: None,
                reason_code,
                evidence_freshness: "",
                evidence_detail_digest: Some("sha256:detail"),
            };
            let basis = basis_for(&observation);
            let allowed = reason_code == SURFACE_REASON;
            assert_eq!(
                observation_digest(HEALTH_RULE, 1, &observation).is_ok(),
                allowed
            );
            assert_eq!(
                material_basis_digest(HEALTH_RULE, 1, &basis).is_ok(),
                allowed
            );
        }
    }

    fn entry_surface_registry_digests() -> anyhow::Result<(String, String)> {
        let mut registry = bundled_finding_rule_registry()?;
        // Hold the other two inputs to the Verify coordinate constant.
        let roles: Value = serde_json::from_str(include_str!(
            "../../../../../policies/narrative/narrative-dependency-role-registry.json"
        ))?;
        let digest = |registry: &FindingRuleRegistry| -> anyhow::Result<String> {
            let bytes = serde_json::to_vec(&(
                "grimodex:narrative:maintenance-rule-contracts:v2",
                json!({
                    "findingRuleRegistry": registry.canonical_value()?,
                    "dependencyRoleRegistry": roles,
                    "textNormalizerWhitespaceCodePoints":
                        grimodex_core::contract_string::CONTRACT_WHITESPACE_CODE_POINTS,
                }),
            ))?;
            Ok(format!("sha256:{}", hex::encode(Sha256::digest(bytes))))
        };
        let with_rule = digest(&registry)?;
        registry.rules.retain(|rule| rule.rule_id != HEALTH_RULE);
        Ok((with_rule, digest(&registry)?))
    }

    #[test]
    fn entry_surface_changes_rule_registry_digest() -> anyhow::Result<()> {
        let current = crate::narrative_extraction::current_maintenance_coordinates()?;
        let (with_rule, without_rule) = entry_surface_registry_digests()?;
        assert_eq!(current.rule_registry_digest, with_rule);
        assert_ne!(current.rule_registry_digest, without_rule);
        Ok(())
    }

    #[test]
    fn entry_surface_rule_absence_restores_the_previous_rule_registry_digest(
    ) -> anyhow::Result<()> {
        let (_, without_rule) = entry_surface_registry_digests()?;
        // The digest covers every byte of the canonical JSON, so matching the baseline
        // also checks the canonical form of both pre-existing rules.
        assert_eq!(
            without_rule,
            "sha256:5d096d7627174d7637107143c90fa05809dbbc0a8bc55172f7333aa7cc854f2a"
        );
        Ok(())
    }

    #[test]
    fn entry_surface_preserves_existing_observation_and_material_digests() -> anyhow::Result<()> {
        // Verified against the two-rule bundle before registering entry-surface.
        for (id, version, input, observation, material) in [
            (
                BUNDLED_FINDING_RULE_ID,
                1,
                ObservationDigestInput {
                    stable_subject: "edge:edge-1",
                    edge_id: Some("edge-1"),
                    failure_code: None,
                    reason_code: "source-missing",
                    evidence_freshness: "source-missing",
                    evidence_detail_digest: None,
                },
                "sha256:81ec12e12a84c5bd4277f614fe15d900f68bd11ab63d863f1d094e49052df2cf",
                "sha256:b60defb79fd8d2e5459fc9016f5381b6f749b4a21552f83858c176853b67eac5",
            ),
            (
                MAINTENANCE_FAILURE_FINDING_RULE_ID,
                2,
                ObservationDigestInput {
                    stable_subject: "work:verify",
                    edge_id: None,
                    failure_code: Some("verify-failed"),
                    reason_code: "component-incompatible",
                    evidence_freshness: "stale",
                    evidence_detail_digest: Some("sha256:detail"),
                },
                "sha256:3408fe79ed2f1bff57f78955707517487eaca516fd75cd8e7b01526e8ae627b9",
                "sha256:7b5ab4dcfd6b690831e0d03027410f825209f026482011c9c087c844b07a24c4",
            ),
        ] {
            assert_eq!(observation_digest(id, version, &input)?, observation);
            assert_eq!(
                material_basis_digest(id, version, &basis_for(&input))?,
                material
            );
        }
        Ok(())
    }

    #[test]
    fn bundled_registry_has_a_versioned_rule_and_rejects_unknown_versions() {
        let registry = bundled_finding_rule_registry().expect("bundled registry");
        let rule = registry
            .resolve(BUNDLED_FINDING_RULE_ID, BUNDLED_FINDING_RULE_VERSION)
            .expect("bundled rule");
        assert_eq!(rule.rule_id, BUNDLED_FINDING_RULE_ID);
        assert_eq!(rule.version, BUNDLED_FINDING_RULE_VERSION);
        assert!(registry
            .resolve("narrative.unknown", BUNDLED_FINDING_RULE_VERSION)
            .is_err());
        assert!(registry
            .resolve(BUNDLED_FINDING_RULE_ID, BUNDLED_FINDING_RULE_VERSION + 1)
            .is_err());
    }

    #[test]
    fn bundled_rule_registry_rejects_unsupported_missing_and_duplicate_contract_fields() {
        let registry = bundled_finding_rule_registry().expect("bundled registry");
        let bundled = registry
            .resolve(BUNDLED_FINDING_RULE_ID, BUNDLED_FINDING_RULE_VERSION)
            .expect("bundled rule")
            .clone();

        let mut unsupported_scope = bundled.clone();
        unsupported_scope.identity_scope = "project".to_string();
        assert!(validate_finding_rule(&unsupported_scope, 0).is_err());

        let mut missing_observation = bundled.clone();
        missing_observation.observation_fields.pop();
        assert!(validate_finding_rule(&missing_observation, 0).is_err());

        let mut duplicate_observation = bundled.clone();
        duplicate_observation.observation_fields[1] = "stableSubject".to_string();
        assert!(validate_finding_rule(&duplicate_observation, 0).is_err());

        let mut unsupported_material = bundled.clone();
        unsupported_material.material_basis_fields[0] = "runId".to_string();
        assert!(validate_finding_rule(&unsupported_material, 0).is_err());

        let mut missing_material = bundled.clone();
        missing_material.material_basis_fields.pop();
        assert!(validate_finding_rule(&missing_material, 0).is_err());

        let mut duplicate_material = bundled;
        duplicate_material.material_basis_fields[1] = "stableSubject".to_string();
        assert!(validate_finding_rule(&duplicate_material, 0).is_err());
    }

    #[test]
    fn bundled_rule_registry_requires_terminal_storage_and_writer_authority_overrides() {
        let registry = bundled_finding_rule_registry().expect("bundled registry");
        let maintenance = registry
            .resolve(
                MAINTENANCE_FAILURE_FINDING_RULE_ID,
                MAINTENANCE_FAILURE_FINDING_RULE_VERSION,
            )
            .expect("maintenance rule")
            .clone();

        let mut missing_storage_class = maintenance.clone();
        missing_storage_class.observation_storage_class = None;
        assert!(validate_finding_rule(&missing_storage_class, 0).is_err());

        let mut wrong_storage_class = maintenance.clone();
        wrong_storage_class.observation_storage_class =
            Some("rebuildable-derived-state".to_string());
        assert!(validate_finding_rule(&wrong_storage_class, 0).is_err());

        let mut missing_writer_authority = maintenance.clone();
        missing_writer_authority.writer_authority = None;
        assert!(validate_finding_rule(&missing_writer_authority, 0).is_err());

        let mut edge = registry
            .resolve(BUNDLED_FINDING_RULE_ID, BUNDLED_FINDING_RULE_VERSION)
            .expect("edge rule")
            .clone();
        edge.observation_storage_class = Some(DURABLE_DERIVED_HISTORY_STORAGE_CLASS.to_string());
        assert!(validate_finding_rule(&edge, 0).is_err());
    }

    #[test]
    fn stable_identity_is_independent_of_run_and_epoch() {
        let first = stable_finding_identity(
            BUNDLED_FINDING_RULE_ID,
            BUNDLED_FINDING_RULE_VERSION,
            "edge:edge-1",
        )
        .expect("identity");
        let second = stable_finding_identity(
            BUNDLED_FINDING_RULE_ID,
            BUNDLED_FINDING_RULE_VERSION,
            "edge:edge-1",
        )
        .expect("identity");
        assert_eq!(first, second);
        assert_ne!(
            first,
            stable_finding_identity(
                BUNDLED_FINDING_RULE_ID,
                BUNDLED_FINDING_RULE_VERSION,
                "edge:edge-2",
            )
            .expect("identity")
        );
    }

    #[test]
    fn observation_digest_excludes_run_epoch_and_wall_clock() {
        let input = ObservationDigestInput {
            stable_subject: "edge:edge-1",
            edge_id: Some("edge-1"),
            failure_code: None,
            reason_code: "source-missing",
            evidence_freshness: "source-missing",
            evidence_detail_digest: None,
        };
        let first = observation_digest(
            BUNDLED_FINDING_RULE_ID,
            BUNDLED_FINDING_RULE_VERSION,
            &input,
        )
        .expect("digest");
        let second = observation_digest(
            BUNDLED_FINDING_RULE_ID,
            BUNDLED_FINDING_RULE_VERSION,
            &input,
        )
        .expect("digest");
        assert_eq!(first, second);
        assert!(!first.contains("run-"));
        assert!(!first.contains("epoch-"));
        assert!(!first.contains("2026-"));
    }

    #[test]
    fn material_basis_digest_tracks_material_inputs_but_not_run_context() {
        let stable_subject = "edge:edge-1";
        let first_input = MaterialBasisInput {
            stable_subject,
            edge_id: Some("edge-1"),
            failure_code: None,
            reason_code: "source-missing",
            evidence_freshness: "source-missing",
            evidence_detail_digest: None,
        };
        // Run id, Semantic Epoch, and wall-clock time are deliberately not
        // arguments to this digest. Two evaluations with only that context
        // changed therefore have the same material basis.
        let first = material_basis_digest(
            BUNDLED_FINDING_RULE_ID,
            BUNDLED_FINDING_RULE_VERSION,
            &first_input,
        )
        .expect("material basis");
        let harmless_rerun = material_basis_digest(
            BUNDLED_FINDING_RULE_ID,
            BUNDLED_FINDING_RULE_VERSION,
            &first_input,
        )
        .expect("material basis");
        assert_eq!(first, harmless_rerun);

        let reason_changed = material_basis_digest(
            BUNDLED_FINDING_RULE_ID,
            BUNDLED_FINDING_RULE_VERSION,
            &MaterialBasisInput {
                reason_code: "source-revision-changed",
                ..first_input.clone()
            },
        )
        .expect("material basis");
        assert_ne!(first, reason_changed);

        let freshness_changed = material_basis_digest(
            BUNDLED_FINDING_RULE_ID,
            BUNDLED_FINDING_RULE_VERSION,
            &MaterialBasisInput {
                evidence_freshness: "stale",
                evidence_detail_digest: None,
                ..first_input.clone()
            },
        )
        .expect("material basis");
        assert_ne!(first, freshness_changed);

        let observation = observation_digest(
            BUNDLED_FINDING_RULE_ID,
            BUNDLED_FINDING_RULE_VERSION,
            &ObservationDigestInput {
                stable_subject,
                edge_id: Some("edge-1"),
                failure_code: None,
                reason_code: "source-missing",
                evidence_freshness: "source-missing",
                evidence_detail_digest: None,
            },
        )
        .expect("observation digest");
        // The two digests are domain-separated and cannot be accidentally
        // substituted when an observation changes.
        assert_ne!(first, observation);
    }
}
