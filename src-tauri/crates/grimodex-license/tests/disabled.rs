#![cfg(not(feature = "licensing"))]

use grimodex_license::{
    activate_license, deactivate_license, get_license_state, revalidate_license,
    run_validate_cycle, LicenseRuntime, LicenseStateDto,
};

fn exact_disabled_dto() -> LicenseStateDto {
    LicenseStateDto {
        licensing_enabled: false,
        has_prior_activation: false,
        status: "disabled".to_string(),
        trial_days_remaining: None,
        grace_days_remaining: None,
        key_tail: None,
        activated_at: None,
        last_validated_at: None,
    }
}

#[tokio::test]
async fn disabled_build_has_exact_dto_never_touches_disk_and_rejects_writes() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("nested/license.json");
    let runtime = LicenseRuntime::new(path.clone());

    assert_eq!(
        get_license_state(&runtime).expect("disabled get"),
        exact_disabled_dto()
    );
    assert!(!path.exists());
    assert!(activate_license(&runtime, "GRIM-KEY".to_string())
        .await
        .expect_err("activate disabled")
        .to_string()
        .contains("無効"));
    assert!(revalidate_license(&runtime)
        .await
        .expect_err("revalidate disabled")
        .to_string()
        .contains("無効"));
    assert!(deactivate_license(&runtime)
        .await
        .expect_err("deactivate disabled")
        .to_string()
        .contains("無効"));
    assert_eq!(run_validate_cycle(&runtime).await, None);
    assert!(!path.exists());
}

#[test]
fn only_a_saved_non_revoked_activation_adds_a_display_flag() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("license.json");
    let runtime = LicenseRuntime::new(path.clone());
    let read = || {
        let state = grimodex_license::get_license_state_with_prior_activation(&runtime)
            .expect("desktop state");
        serde_json::to_value(state).expect("wire state")
    };
    let disabled = serde_json::to_value(exact_disabled_dto()).expect("disabled");
    assert_eq!(read(), disabled);
    assert!(!path.exists());
    for contents in [
        "{",
        r#"{"trial_used_dates":["2025-01-01"]}"#,
        r#"{"license":null}"#,
        r#"{"license":{"key":"k","activation_id":" "}}"#,
        r#"{"license":{"key":"","activation_id":"a"}}"#,
        r#"{"license":{"key":"k","activation_id":"a","revoked_at":"2025-06-01T00:00:00Z"}}"#,
    ] {
        std::fs::write(&path, contents).expect("write fixture");
        assert_eq!(read(), disabled);
        assert_eq!(std::fs::read_to_string(&path).expect("unchanged"), contents);
    }

    let saved =
        r#"{"license":{"key":"k","activation_id":"a","last_validated_at":"2025-01-01T00:00:00Z"}}"#;
    std::fs::write(&path, saved).expect("write activation");
    let mut expected = disabled;
    expected["hasPriorActivation"] = serde_json::json!(true);
    assert_eq!(read(), expected);
    assert_eq!(std::fs::read_to_string(&path).expect("unchanged"), saved);
}
