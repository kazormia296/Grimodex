// agent-tool-manifest.json の一件ごとの検査。build.rs と、この crate の試験（src/lib.rs の
// `#[path]`）が同じ規則を読む。手順の効果（`plan`、段 2・DR-RB-4・ADR 008 の追補）は、名指しの
// 1 本（update_session_plan）だけに付けられる。ほかの道具に付くと、ここで拒む。
use serde::Deserialize;

/// 手順の効果 `plan` を付けてよい、唯一の道具の名前。TS の toolManifest.ts と同じ値。
const SESSION_PLAN_UPDATE_TOOL: &str = "update_session_plan";

#[derive(Debug, Deserialize)]
// A misspelled key must fail the build, not be skipped as an unknown field.
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Tool {
    pub(crate) name: String,
    pub(crate) capability: String,
    pub(crate) effect: Effect,
    pub(crate) approval_mode: ApprovalMode,
    pub(crate) required_policy: Option<String>,
    pub(crate) allowed_channels: Vec<String>,
    pub(crate) requires_user_confirmation: bool,
    #[serde(default, deserialize_with = "deserialize_confirmation_resolver")]
    pub(crate) confirmation_resolver: Option<String>,
}

fn deserialize_confirmation_resolver<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    String::deserialize(deserializer)
        .map(Some)
        .map_err(|error| serde::de::Error::custom(format!("invalid confirmationResolver: {error}")))
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Effect {
    Read,
    Stage,
    Ui,
    Mutate,
    Destructive,
    Plan,
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ApprovalMode {
    None,
    TaskScope,
    Always,
}

/// 一件の検査。名前の重複は、全件を読む呼び手（build.rs）が見る。
pub(crate) fn check_tool(tool: &Tool) -> Result<(), String> {
    if tool.name.is_empty()
        || !tool
            .name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    {
        return Err(format!("invalid tool name in manifest: {}", tool.name));
    }
    if !matches!(tool.capability.as_str(), "read" | "write" | "destructive") {
        return Err(format!("invalid capability for {}", tool.name));
    }
    let expected_approval = match tool.effect {
        Effect::Read | Effect::Stage | Effect::Ui | Effect::Plan => ApprovalMode::None,
        Effect::Mutate => ApprovalMode::TaskScope,
        Effect::Destructive => ApprovalMode::Always,
    };
    if tool.approval_mode != expected_approval {
        return Err(format!(
            "invalid approvalMode for {}: {:?} requires {:?}",
            tool.name, tool.effect, expected_approval
        ));
    }
    if (tool.effect == Effect::Read) != (tool.capability == "read")
        || (tool.effect == Effect::Destructive) != (tool.capability == "destructive")
    {
        return Err(format!("effect and capability disagree for {}", tool.name));
    }
    if tool.effect == Effect::Ui
        && !matches!(
            tool.name.as_str(),
            "run_app_command" | "apply_layout_preset" | "propose_setting_change"
        )
    {
        return Err(format!("ui effect is not allowed for {}", tool.name));
    }
    if tool.effect == Effect::Plan {
        if tool.name != SESSION_PLAN_UPDATE_TOOL || tool.capability != "write" {
            return Err(format!("plan effect is not allowed for {}", tool.name));
        }
    } else if tool.name == SESSION_PLAN_UPDATE_TOOL {
        return Err(format!("{} must use the plan effect", tool.name));
    }
    if tool.capability == "read" && tool.required_policy.is_some() {
        return Err(format!("read tool {} must not require a policy", tool.name));
    }
    if tool.capability != "read" && tool.required_policy.is_none() {
        return Err(format!("mutating tool {} must require a policy", tool.name));
    }
    if tool.allowed_channels.is_empty() {
        return Err(format!("tool {} has no allowed channels", tool.name));
    }
    if tool.requires_user_confirmation && tool.capability == "read" {
        return Err(format!(
            "read tool {} cannot require confirmation",
            tool.name
        ));
    }
    if let Some(resolver) = &tool.confirmation_resolver {
        if resolver != "field-authority" {
            return Err(format!(
                "invalid confirmationResolver for {}: expected field-authority, got {resolver:?}",
                tool.name
            ));
        }
        if tool.capability == "read" {
            return Err(format!(
                "read tool {} cannot set confirmationResolver",
                tool.name
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(json: serde_json::Value) -> Tool {
        serde_json::from_value(json).expect("manifest entry deserializes")
    }

    fn plan_tool(name: &str, capability: &str) -> serde_json::Value {
        serde_json::json!({
            "name": name,
            "capability": capability,
            "effect": "plan",
            "approvalMode": "none",
            "requiredPolicy": "chat",
            "allowedChannels": ["agent"],
            "requiresUserConfirmation": false
        })
    }

    #[test]
    fn update_session_plan_accepts_the_plan_effect() {
        assert_eq!(
            check_tool(&tool(plan_tool("update_session_plan", "write"))),
            Ok(())
        );
    }

    #[test]
    fn plan_effect_is_refused_for_every_other_tool() {
        for name in [
            "get_session_plan",
            "propose_scene_body",
            "create_codex_entry",
            "run_app_command",
            "request_task_grant",
        ] {
            assert!(
                check_tool(&tool(plan_tool(name, "write"))).is_err(),
                "plan effect must be refused for {name}"
            );
        }
    }

    #[test]
    fn update_session_plan_refuses_any_other_effect() {
        let json = serde_json::json!({
            "name": "update_session_plan",
            "capability": "write",
            "effect": "stage",
            "approvalMode": "none",
            "requiredPolicy": "chat",
            "allowedChannels": ["agent"],
            "requiresUserConfirmation": false
        });
        assert!(check_tool(&tool(json)).is_err());
    }

    #[test]
    fn plan_effect_needs_the_write_capability_and_no_approval() {
        assert!(check_tool(&tool(plan_tool("update_session_plan", "read"))).is_err());
        assert!(check_tool(&tool(plan_tool("update_session_plan", "destructive"))).is_err());
        let mut json = plan_tool("update_session_plan", "write");
        json["approvalMode"] = serde_json::json!("task-scope");
        assert!(check_tool(&tool(json)).is_err());
    }
}
