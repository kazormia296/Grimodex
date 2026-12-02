use grimodex_ai::{call_post_effect_api, AiProvider, AiSettings};
use serde_json::Value;

fn live_settings() -> AiSettings {
    AiSettings {
        provider: AiProvider::OpenRouter,
        model: std::env::var("OPENROUTER_MODEL")
            .unwrap_or_else(|_| "openai/gpt-4o-mini".to_string()),
        ..Default::default()
    }
}

fn run_one(label: &str, system_prompt: &str, codex: Option<&str>, scene: &str) {
    let key = std::env::var("OPENROUTER_API_KEY")
        .ok()
        .filter(|key| !key.is_empty())
        .expect("OPENROUTER_API_KEY is required for live qualification");
    let settings = live_settings();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let raw = runtime
        .block_on(call_post_effect_api(
            &settings,
            &key,
            system_prompt,
            codex,
            scene,
        ))
        .unwrap_or_else(|error| panic!("{label}: API 呼び出し失敗: {error:#}"));
    let json = grimodex_post_effect::extract_json(&raw);
    let parsed: Value = serde_json::from_str(json)
        .unwrap_or_else(|error| panic!("{label}: JSON parse 失敗: {error}"));
    assert!(parsed.is_object(), "{label}: 応答が JSON object でない");
}

const SCENE: &str =
    "朱音は棚の奥で古い真鍮の鍵を見つけた。なぜか胸騒ぎがして、誰にも言わずポケットにしまった。";

#[test]
#[ignore = "live qualification requires a billed OpenRouter model"]
fn intent_drift_live() {
    run_one(
        "intent",
        "JSON objectでfindingsを返してください",
        None,
        SCENE,
    );
}

#[test]
#[ignore = "live qualification requires a billed OpenRouter model"]
fn review_live() {
    run_one(
        "review",
        "JSON objectでcommentsを返してください",
        None,
        SCENE,
    );
}

#[test]
#[ignore = "live qualification requires a billed OpenRouter model"]
fn consistency_with_codex_live() {
    run_one(
        "consistency",
        "JSON objectでviolationsを返してください",
        Some("{\"name\":\"朱音\",\"note\":\"鍵が苦手\"}"),
        SCENE,
    );
}

#[test]
#[ignore = "live qualification requires a billed OpenRouter model"]
fn impact_review_with_diff_live() {
    run_one(
        "impact",
        "JSON objectでjudgmentsを返してください",
        Some("{\"change_id\":\"chg-1\",\"entry_id\":\"e1\"}"),
        SCENE,
    );
}
