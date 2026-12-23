use super::*;
use crate::narrative_extraction::project_scope_authority::{
    load_live_project_scope_authority_with_scene_bindings, registered_scope::RegisteredScope,
};

#[test]
fn registered_reads_round_trip_the_authority_and_bindings() -> Result<()> {
    let fixture = same_entity_product_fixture_with_shaped_scenes(
        1,
        0,
        5,
        SceneShape {
            character_principals: true,
            ..Default::default()
        },
    )?;
    fixture.authority.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE tree_nodes SET story_time_order='章:一' WHERE id='s000';
             UPDATE tree_nodes SET story_time_order='重複' WHERE id IN ('x00000','x00001');
             UPDATE tree_nodes SET archived_at='2026-09-18T00:00:00Z' WHERE id='x00002';
             UPDATE narrative_scene_scope_bindings SET source_token='sha256:' || hex(zeroblob(32))
              WHERE scene_id='x00003';",
        )?;
        Ok(())
    })?;
    let load = || {
        fixture.authority.with_read_transaction(|conn| {
            load_live_project_scope_authority_with_scene_bindings(
                conn,
                PROJECT,
                &format!("project:scope-authority:{PROJECT}"),
            )
        })
    };
    // A binding can outlive its live mapping, and a mapping can lack a valid binding.
    let copy = RegisteredScope::encode(&load()?).expect("scope fits");
    let decoded = copy.decode()?;
    let expected = load()?;
    let mapped = |id: &str| {
        expected
            .authority
            .mappings
            .iter()
            .any(|mapping| mapping.scene_ref == format!("scene:{id}"))
    };
    assert!(!mapped("x00002") && expected.scene_bindings.contains_key("x00002"));
    assert!(mapped("x00003") && !expected.scene_bindings.contains_key("x00003"));
    assert_eq!(decoded.authority, expected.authority);
    assert_eq!(decoded.scene_bindings, expected.scene_bindings);
    Ok(())
}
