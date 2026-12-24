use grimodex_core::summary_document::{normalize_summary_for_storage, SummaryOrigin};
use serde::Deserialize;

#[derive(Deserialize)]
struct Fixture {
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    value: String,
    expected: String,
}

#[test]
fn 改名の前後の値は正規化を通しても変わらない() {
    let fixture: Fixture = serde_json::from_str(include_str!(
        "fixtures/codex_summary_rename_cases.json"
    ))
    .expect("fixture JSON is valid");
    for case in fixture.cases {
        assert_eq!(
            normalize_summary_for_storage(&case.value, &SummaryOrigin::Unmarked, None),
            case.value
        );
        assert_eq!(
            normalize_summary_for_storage(&case.expected, &SummaryOrigin::Unmarked, None),
            case.expected
        );
    }
}
