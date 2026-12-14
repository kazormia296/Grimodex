use std::collections::HashSet;

use grimodex_core::narrative_object_identity::ObjectIdentityKind;
use grimodex_db::narrative_extraction::maintenance_contracts::bundled_dependency_producer_registry;
use serde_json::Value;

const DECLARATIONS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../policies/narrative/narrative-object-identity-declarations.json"
));
const ENTITY_RELATION_INDEX_SOURCE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/narrative_extraction/nir1_entity_relation_index.rs"
));

#[test]
fn declared_producers_exist_and_use_the_allowed_kind() {
    let declarations: Value = serde_json::from_str(DECLARATIONS).expect("declarations JSON");
    let registry = bundled_dependency_producer_registry().expect("producer registry");
    let entries = declarations
        .get("entries")
        .and_then(Value::as_array)
        .expect("declaration entries");

    for entry in entries {
        let producer_id = entry
            .get("producerId")
            .and_then(Value::as_str)
            .expect("producerId");
        assert!(
            registry
                .entries()
                .iter()
                .any(|producer| producer.id == producer_id),
            "unknown producerId: {producer_id}"
        );
        assert_eq!(
            entry.get("kind").and_then(Value::as_str),
            Some("producer-declared-object-key")
        );
    }
}

#[test]
fn declared_objects_and_identity_kinds_match_in_both_directions() {
    let mut declared = HashSet::new();
    let declarations: Value = serde_json::from_str(DECLARATIONS).expect("declarations JSON");
    let entries = declarations
        .get("entries")
        .and_then(Value::as_array)
        .expect("declaration entries");

    for object in entries.iter().flat_map(|entry| {
        entry
            .get("objects")
            .and_then(Value::as_array)
            .expect("objects")
    }) {
        let material = object["materialKind"].as_str().expect("materialKind");
        let kind = ObjectIdentityKind::ALL
            .into_iter()
            .find(|kind| kind.material_kind() == material)
            .unwrap_or_else(|| panic!("no ObjectIdentityKind for materialKind: {material}"));
        assert!(declared.insert(kind), "duplicate materialKind: {material}");

        let template = object["keyTemplate"].as_str().expect("keyTemplate");
        let (prefix, slot) = template.split_once('{').expect("keyTemplate placeholder");
        assert_eq!(prefix, kind.key_prefix(), "keyTemplate: {template}");
        let name = slot
            .strip_suffix('}')
            .expect("closing brace in keyTemplate");
        assert!(
            !name.is_empty() && !name.contains(['{', '}']),
            "unexpected keyTemplate: {template}"
        );
        assert_eq!(kind.key("x1"), format!("{prefix}x1"));
    }

    for kind in ObjectIdentityKind::ALL {
        assert!(
            declared.contains(&kind),
            "missing declaration for materialKind: {}",
            kind.material_kind()
        );
    }
}

#[test]
fn entity_relation_index_uses_the_expected_identity_formats() {
    for source_format in ["format!(\"codex:{}\"", "format!(\"codex-relation:{}\""] {
        assert!(
            ENTITY_RELATION_INDEX_SOURCE.contains(source_format),
            "index source is missing {source_format}"
        );
    }
}
