use grimodex_ai::{AiProvider, AiSettings};
use serde::de::{DeserializeSeed, Error, MapAccess, SeqAccess, Visitor};
use serde::Deserialize;
use serde_json::Value;

use super::{PostEffectAiResolvedRoute, PostEffectReject, PostEffectReject::BodyNotAuthorized};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: String,
    content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    messages: [Message; 2],
    caller_identity: Value,
    model: Option<String>,
    provider: Option<AiProvider>,
    endpoint_id: Option<String>,
    api_variant: Option<String>,
    request_max_output_tokens: Option<u32>,
}

pub(super) struct Checked {
    pub caller: Value,
    pub wire: String,
    pub prepared: grimodex_ai::PreparedPostEffectRequest,
}

pub(super) fn build(
    args: Value,
    settings: &AiSettings,
    frozen: &AiSettings,
    system: &str,
    codex: Option<&str>,
    scene: &str,
) -> Result<Checked, PostEffectReject> {
    use grimodex_ai::prepare_post_effect_request;
    let req: Request = serde_json::from_value(args).map_err(|_| BodyNotAuthorized)?;
    let [prompt, user] = req.messages;
    let route = PostEffectAiResolvedRoute::from_settings(frozen);
    let expected =
        prepare_post_effect_request(frozen, system, codex, scene).map_err(|_| BodyNotAuthorized)?;
    if prompt.role != "system"
        || user.role != "user"
        || req.provider.is_some_and(|p| p != frozen.provider)
        || req.model.is_some_and(|m| m != frozen.model)
        || req.endpoint_id.is_some() && req.endpoint_id != route.endpoint_id
        || req.api_variant.is_some() && req.api_variant != route.api_variant
        || req.request_max_output_tokens.is_some()
            && req.request_max_output_tokens != expected.output_token_limit.value
    {
        return Err(BodyNotAuthorized);
    }
    // 送信直前に除外した Codex は Main に渡さず、両方の組み立てに使う。
    let prepared = prepare_post_effect_request(settings, &prompt.content, codex, &user.content)
        .map_err(|_| BodyNotAuthorized)?;
    let wire = serde_json::to_string(&prepared.body).map_err(|_| BodyNotAuthorized)?;
    if prepared.route != expected.route || !matches_body(&wire, expected.body) {
        return Err(BodyNotAuthorized);
    }
    Ok(Checked {
        caller: req.caller_identity,
        wire,
        prepared,
    })
}

// 信頼した Native の雛形から key を一度ずつ取り除く。Value 化してからの比較では
// 同名 key が一つにまとまり、入れ子の重複を検出できない。
struct Expected(Value);

pub(super) fn matches_body(wire: &str, expected: Value) -> bool {
    let mut parser = serde_json::Deserializer::from_str(wire);
    Expected(expected).deserialize(&mut parser).is_ok() && parser.end().is_ok()
}

impl<'de> DeserializeSeed<'de> for Expected {
    type Value = ();
    fn deserialize<D: serde::Deserializer<'de>>(self, parser: D) -> Result<(), D::Error> {
        match self.0 {
            Value::Object(_) => parser.deserialize_map(self),
            Value::Array(_) => parser.deserialize_seq(self),
            v if Value::deserialize(parser)? == v => Ok(()),
            _ => Err(D::Error::custom("value mismatch")),
        }
    }
}

impl<'de> Visitor<'de> for Expected {
    type Value = ();
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("exact post-effect body")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let Value::Object(mut fields) = self.0 else {
            return Err(A::Error::custom("unexpected object"));
        };
        while let Some(key) = map.next_key::<String>()? {
            let value = fields
                .remove(&key)
                .ok_or_else(|| A::Error::custom("unexpected key"))?;
            map.next_value_seed(Expected(value))?;
        }
        if !fields.is_empty() {
            return Err(A::Error::custom("missing key"));
        }
        Ok(())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        let Value::Array(items) = self.0 else {
            return Err(A::Error::custom("unexpected array"));
        };
        for item in items {
            seq.next_element_seed(Expected(item))?
                .ok_or_else(|| A::Error::custom("missing item"))?;
        }
        if seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
            return Err(A::Error::custom("extra item"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn model_limit_pin_and_cache_are_frozen() {
        let frozen = AiSettings {
            provider: AiProvider::OpenRouter,
            model: "test".into(),
            model_api_variant: None,
            openrouter_provider_pin: Some("pin".into()),
            ..Default::default()
        };
        let args = json!({"callerIdentity":{}, "messages":[{"role":"system","content":"system"},{"role":"user","content":"scene"}]});
        let check = |args, settings: &AiSettings| {
            build(args, settings, &frozen, "system", Some("codex"), "scene")
        };
        let checked = check(args.clone(), &frozen).unwrap();
        let expected = checked.prepared.body;
        for (field, replacement) in [
            ("pin", "other"),
            ("ephemeral", "permanent"),
            ("4096", "1"),
            ("\"type\":\"text\"", "\"type\":\"file\""),
        ] {
            let changed = checked.wire.replacen(field, replacement, 1);
            assert!(!matches_body(&changed, expected.clone()));
        }
        let mut settings = frozen.clone();
        settings.openrouter_provider_pin = None;
        assert!(matches!(
            check(args.clone(), &settings),
            Err(BodyNotAuthorized)
        ));
        for (key, value) in [
            ("model", json!("other")),
            ("requestMaxOutputTokens", json!(1)),
            ("tools", json!([])),
        ] {
            let mut changed = args.clone();
            changed[key] = value;
            assert!(matches!(check(changed, &frozen), Err(BodyNotAuthorized)));
        }
    }

    #[test]
    fn rejects_duplicate_keys_and_non_frozen_parts() {
        for provider in [
            AiProvider::Anthropic,
            AiProvider::OpenRouter,
            AiProvider::OpenAI,
        ] {
            let settings = AiSettings {
                provider,
                model: "test".into(),
                model_api_variant: Some("responses".into()),
                openrouter_provider_pin: Some("pin".into()),
                ..Default::default()
            };
            let body = grimodex_ai::prepare_post_effect_request(
                &settings,
                "system",
                Some("codex"),
                "scene",
            )
            .unwrap()
            .body;
            let wire = body.to_string();
            assert!(matches_body(&wire, body.clone()));
            for (key, replacement) in [
                ("model", "\"model\":\"test\""),
                ("text", "\"text\":\"changed\""),
                ("type", "\"url\":\"file:\""),
            ] {
                let field = format!("\"{key}\":");
                assert!(!matches_body(
                    &wire.replacen(&field, &format!("{replacement},{field}"), 1),
                    body.clone()
                ));
            }
            let mut extra = body.clone();
            let messages = if body.get("input").is_some() {
                "input"
            } else {
                "messages"
            };
            extra[messages]
                .as_array_mut()
                .unwrap()
                .push(json!({"role":"user", "content":"extra"}));
            assert!(!matches_body(&extra.to_string(), body));
        }
    }
}
