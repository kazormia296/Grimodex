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
) -> anyhow::Result<(String, serde_json::Value)> {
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
    let error_url = (route != PostEffectRequestRoute::Responses).then_some(url.as_str());
    let value = send_json(request.body(body).send(), error_url, cancel).await?;
    parse_reply(route, &value)
}

fn parse_reply(
    route: PostEffectRequestRoute,
    value: &serde_json::Value,
) -> anyhow::Result<(String, serde_json::Value)> {
    let raw = match route {
        PostEffectRequestRoute::AnthropicMessages => extract_first_text_block_anthropic(value)?,
        PostEffectRequestRoute::Responses => ai_responses::extract_first_output_text(value)?,
        PostEffectRequestRoute::ChatCompletions => extract_first_text_block_openai(value)?,
    };
    let result = match route {
        PostEffectRequestRoute::AnthropicMessages => parse_anthropic_response(value),
        PostEffectRequestRoute::Responses => ai_responses::parse_output(
            value,
            &ai_responses::ParseResponsesOptions {
                block_mutating_on_native: true,
            },
        ),
        PostEffectRequestRoute::ChatCompletions => parse_openai_response(
            value,
            &ParseOpenAIOptions {
                resolved_protocol: ResolvedToolProtocol::Native,
                allowed_tool_names: Vec::new(),
                block_mutating_on_native: true,
            },
        ),
    };
    let response = result
        .ok()
        .filter(|reply| {
            reply.blocks.iter().any(
                |block| matches!(block, ResponseBlock::Text { content } if !content.is_empty()),
            )
        })
        .unwrap_or_else(|| connection_reply(raw.clone()));
    Ok((raw, serde_json::to_value(response)?))
}

#[test]
fn first_text_is_separate_from_chat_blocks() -> anyhow::Result<()> {
    use serde_json::json;
    use PostEffectRequestRoute::*;
    for (route, value) in [
        (
            AnthropicMessages,
            json!({"content":[{"type":"text","text":"one"},{"type":"text","text":"two"}]}),
        ),
        (
            Responses,
            json!({"output":[{"type":"message","content":[{"type":"output_text","text":"one"},{"type":"output_text","text":"two"}]}]}),
        ),
        (
            ChatCompletions,
            json!({"choices":[{"message":{"content":"one"}},{"message":{"content":"two"}}]}),
        ),
    ] {
        let (raw, response) = parse_reply(route, &value)?;
        assert_eq!(raw, "one");
        assert_eq!(response["blocks"][0]["content"], "one");
        if route != ChatCompletions {
            assert_eq!(response["blocks"][1]["content"], "two");
        }
        let missing = json!({});
        let expected = match route {
            AnthropicMessages => extract_first_text_block_anthropic(&missing),
            Responses => ai_responses::extract_first_output_text(&missing),
            ChatCompletions => extract_first_text_block_openai(&missing),
        };
        assert_eq!(
            parse_reply(route, &missing).unwrap_err().to_string(),
            expected.unwrap_err().to_string()
        );
    }
    Ok(())
}

#[tokio::test]
async fn exact_bytes_without_retry_or_redirect() -> anyhow::Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    for status in ["429 Too Many Requests", "307 Temporary Redirect", "200 OK"] {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = format!("http://{}", listener.local_addr()?);
        let settings = AiSettings {
            provider: AiProvider::Ollama,
            ollama_endpoint: endpoint.clone(),
            ..Default::default()
        };
        let prepared = prepare_post_effect_request(&settings, "system", None, "scene")?;
        let body = serde_json::to_string_pretty(&prepared.body)?;
        let server = async {
            let (mut socket, _) = listener.accept().await?;
            let mut reader = BufReader::new(&mut socket);
            let mut len = None;
            loop {
                let mut line = String::new();
                anyhow::ensure!(reader.read_line(&mut line).await? > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = Some(n.trim().parse::<usize>()?);
                }
            }
            let mut bytes = vec![0; len.unwrap()];
            reader.read_exact(&mut bytes).await?;
            assert_eq!(bytes, body.as_bytes());
            let reply = r#"{"choices":[{"message":{"content":"ok"}}]}"#;
            let response = format!("HTTP/1.1 {status}\r\nLocation: {endpoint}/redirect\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len());
            socket.write_all(response.as_bytes()).await?;
            Ok::<_, anyhow::Error>(())
        };
        let request = send(
            &settings,
            prepared.route,
            "fixture-key",
            body.clone(),
            std::future::pending(),
        );
        let (result, served) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(request, server)
        })
        .await?;
        served?;
        if status == "200 OK" {
            let (raw, response) = result?;
            assert_eq!(raw, "ok");
            assert_eq!(response["blocks"][0]["content"], "ok");
        } else {
            assert!(result.unwrap_err().to_string().contains(&status[..3]));
        }
        assert_eq!(
            listener.into_std()?.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
    Ok(())
}
