//! 校閲専用。監査した文字列を JSON に変換し直さず、一度だけ送る。
use super::*;

pub fn destination(settings: &AiSettings) -> anyhow::Result<String> {
    anyhow::ensure!(
        !matches!(settings.provider, AiProvider::AiNovelist | AiProvider::Cli),
        "unsupported post-effect provider"
    );
    let variant = resolve_api_variant(None, settings, &settings.model);
    settings.provider.disclosed_chat_destination(
        settings.endpoints(),
        &settings.model,
        variant.as_deref(),
    )
}

/// `anyhow::Error::is::<Cancelled>()` で通信エラーと区別する。
#[derive(Debug)]
pub struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("post-effect request cancelled")
    }
}

impl std::error::Error for Cancelled {}

pub(crate) async fn send_json(
    send: impl Future<Output = reqwest::Result<reqwest::Response>>,
    error_body_url: Option<&str>,
    cancel: impl Future<Output = ()>,
) -> anyhow::Result<serde_json::Value> {
    let exchange = async {
        let response = send.await?;
        let response = match error_body_url {
            Some(url) => error_with_response_body(response, url).await?,
            None => reject_redirect(response)?.error_for_status()?,
        };
        Ok(response.json().await?)
    };
    tokio::select! {
        biased;
        () = cancel => Err(Cancelled.into()),
        result = exchange => result,
    }
}

pub async fn send(
    settings: &AiSettings,
    route: PostEffectRequestRoute,
    api_key: &str,
    body: String,
    cancel: impl Future<Output = ()>,
) -> anyhow::Result<String> {
    let url = destination(settings)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()?;
    let request = client.post(&url).header("content-type", "application/json");
    let request = match settings.provider {
        AiProvider::Anthropic => request
            .header("x-api-key", api_key)
            .header("anthropic-version", "2023-06-01")
            .header("anthropic-beta", "prompt-caching-2024-07-31"),
        AiProvider::Ollama => request,
        AiProvider::OpenaiCompatible if api_key.is_empty() => request,
        AiProvider::OpenRouter => request
            .bearer_auth(api_key)
            .header("HTTP-Referer", "https://github.com/kazormia296/Grimodex")
            .header("X-Title", "Grimodex"),
        _ => request.bearer_auth(api_key),
    };
    let value = send_json(request.body(body).send(), Some(&url), cancel).await?;
    let result = match route {
        PostEffectRequestRoute::AnthropicMessages => parse_anthropic_response(&value)?,
        PostEffectRequestRoute::Responses => ai_responses::parse_output(
            &value,
            &ai_responses::ParseResponsesOptions {
                block_mutating_on_native: true,
            },
        )?,
        PostEffectRequestRoute::ChatCompletions => parse_openai_response(
            &value,
            &ParseOpenAIOptions {
                resolved_protocol: ResolvedToolProtocol::Native,
                allowed_tool_names: Vec::new(),
                block_mutating_on_native: true,
            },
        )?,
    };
    Ok(serde_json::to_string(&result)?)
}
