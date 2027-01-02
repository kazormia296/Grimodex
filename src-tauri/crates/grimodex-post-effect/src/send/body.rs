use serde::de::{DeserializeSeed, Error, MapAccess, SeqAccess, Visitor};
use serde::Deserialize;
use serde_json::Value;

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
    use grimodex_ai::{prepare_post_effect_request, AiProvider, AiSettings};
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
        let body = |settings: &AiSettings| {
            prepare_post_effect_request(settings, "system", Some("codex"), "scene")
                .unwrap()
                .body
        };
        let expected = body(&frozen);
        let wire = expected.to_string();
        assert!(matches_body(&wire, expected.clone()));
        for (field, replacement) in [
            ("pin", "other"),
            ("ephemeral", "permanent"),
            ("4096", "1"),
            ("\"type\":\"text\"", "\"type\":\"file\""),
        ] {
            let changed = wire.replacen(field, replacement, 1);
            assert!(!matches_body(&changed, expected.clone()));
        }
        let mut settings = frozen;
        settings.openrouter_provider_pin = None;
        assert!(!matches_body(
            &body(&settings).to_string(),
            expected.clone()
        ));
        for (key, value) in [
            ("model", json!("other")),
            ("requestMaxOutputTokens", json!(1)),
            ("tools", json!([])),
        ] {
            let mut changed = expected.clone();
            changed[key] = value;
            assert!(!matches_body(&changed.to_string(), expected.clone()));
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
