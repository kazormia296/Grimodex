use super::*;
use grimodex_ai::{PostEffectOutputTokenLimit, PostEffectRequestRoute};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

pub(super) fn read<T: DeserializeOwned>(value: Value) -> Result<T, Reject> {
    serde_json::from_value(value).map_err(|_| Reject::InvalidResult)
}

pub(super) fn identity(value: Value) -> Result<CallerIdentity, Reject> {
    if value.get("workspaceId").is_none() {
        return Err(Reject::OwnerInvalid);
    }
    let c: CallerIdentity = read(value).map_err(|_| Reject::OwnerInvalid)?;
    if c.sender_id >= 1 << 53
        || c.caller_epoch >= 1 << 53
        || [&c.profile_id, &c.caller_id, &c.session_id]
            .iter()
            .any(|s| s.trim().is_empty())
    {
        return Err(Reject::OwnerInvalid);
    }
    Ok(c)
}

pub(super) fn caller(c: &CallerIdentity) -> Caller {
    Caller {
        profile_id: c.profile_id.clone(),
        caller_id: c.caller_id.clone(),
        session_id: c.session_id.clone(),
        caller_epoch: c.caller_epoch,
        sender_id: c.sender_id,
        workspace_id: c.workspace_id.clone(),
    }
}

pub(super) fn start(args: Value) -> Result<Start, Reject> {
    if args.get("scenes").is_some() {
        if ["scene_text", "codex_payload_json", "live", "persona"]
            .iter()
            .any(|k| args.get(k).is_some())
        {
            return Err(Reject::InvalidResult);
        }
        Ok(Start::Multi(read(args)?))
    } else {
        Ok(Start::Single(read(args)?))
    }
}

#[napi(object)]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PostEffectSceneKey {
    pub index: u32,
    pub scene_id: String,
}

pub(super) fn key(value: Value) -> Result<SceneKey, Reject> {
    let PostEffectSceneKey { index, scene_id } = read(value)?;
    Ok(SceneKey { index, scene_id })
}

#[napi(object)]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostEffectScenePlan {
    pub key: PostEffectSceneKey,
    pub effect_type: String,
    pub live: bool,
    pub system_prompt: String,
    pub scene_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codex_content: Option<String>,
    pub material_ref: String,
    pub filtered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub non_dispatch: Option<String>,
}

pub(super) fn plan(p: ScenePlan) -> PostEffectScenePlan {
    PostEffectScenePlan {
        key: PostEffectSceneKey {
            index: p.key.index,
            scene_id: p.key.scene_id,
        },
        effect_type: p.effect_type,
        live: p.live,
        system_prompt: p.system_prompt,
        scene_text: p.scene_text,
        codex_content: p.codex_content,
        material_ref: p.material_ref,
        filtered: p.filtered,
        non_dispatch: p.non_dispatch.map(str::to_owned),
    }
}

#[napi(object)]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PostEffectDispatchRoute {
    pub provider: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_variant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<String>,
    pub destination: String,
    #[napi(ts_type = "'POST'")]
    pub method: String,
    #[napi(ts_type = "'anthropic_messages' | 'responses' | 'chat_completions'")]
    pub wire_route: String,
    #[napi(
        ts_type = "{ field: string | null; value: number | null; source: string; omitted: boolean }"
    )]
    pub output_token_limit: Value,
}

pub(super) fn route(r: Route) -> PostEffectDispatchRoute {
    PostEffectDispatchRoute {
        provider: r.provider,
        model: r.model,
        api_variant: r.api_variant,
        endpoint_id: r.endpoint_id,
        destination: r.destination,
        method: r.method,
        wire_route: match r.wire_route {
            PostEffectRequestRoute::AnthropicMessages => "anthropic_messages",
            PostEffectRequestRoute::Responses => "responses",
            PostEffectRequestRoute::ChatCompletions => "chat_completions",
        }
        .into(),
        output_token_limit: json!(r.output_token_limit),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireEnvelope {
    route: PostEffectDispatchRoute,
    material_ref: String,
    body_utf8: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Limit {
    field: Option<String>,
    value: Option<u32>,
    source: String,
    omitted: bool,
}

pub(super) fn envelope(value: Value) -> Result<Envelope, Reject> {
    let WireEnvelope {
        route: r,
        material_ref,
        body_utf8,
    } = read(value)?;
    let limit: Limit = read(r.output_token_limit)?;
    let wire_route = match r.wire_route.as_str() {
        "anthropic_messages" => PostEffectRequestRoute::AnthropicMessages,
        "responses" => PostEffectRequestRoute::Responses,
        "chat_completions" => PostEffectRequestRoute::ChatCompletions,
        _ => return Err(Reject::DestinationMismatch),
    };
    Ok(Envelope {
        route: Route {
            provider: r.provider,
            model: r.model,
            api_variant: r.api_variant,
            endpoint_id: r.endpoint_id,
            destination: r.destination,
            method: r.method,
            wire_route,
            output_token_limit: PostEffectOutputTokenLimit {
                field: limit.field,
                value: limit.value,
                source: limit.source,
                omitted: limit.omitted,
            },
        },
        material_ref,
        body_utf8: body_utf8.into_bytes(),
    })
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Action {
    Issue,
    Consume { authorization: String },
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Response {
    Success {
        raw_response: String,
        detected_model: String,
    },
    Failure {
        message: String,
    },
}

pub(super) fn outcome(value: Value) -> Result<Outcome, Reject> {
    Ok(match read(value)? {
        Response::Success {
            raw_response,
            detected_model,
        } => Outcome::Success(PostEffectAiOutput {
            raw_response,
            detected_model,
        }),
        Response::Failure { message } => Outcome::Failure { message },
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Parsed {
    effect_type: String,
    live: bool,
    data: Value,
}

pub(super) fn parsed(value: Value) -> Result<Save, Reject> {
    let Parsed {
        effect_type,
        live,
        data,
    } = read(value)?;
    Ok(Save {
        effect_type,
        live,
        data,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Abnormal {
    pub message: String,
}
