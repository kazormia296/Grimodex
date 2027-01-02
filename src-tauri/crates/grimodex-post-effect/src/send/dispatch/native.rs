use super::*;
use std::time::{Duration, SystemTime};
use tokio::task::spawn_blocking;

pub const SEND_DEADLINE: Duration = Duration::from_secs(30 * 60);
const DEADLINE_ERROR: &str = "send_deadline_exceeded";

#[derive(Default)]
pub struct Credentials {
    pub api_key: Option<String>,
    pub api_key_error: Option<String>,
}

pub fn resolve_api_key(
    settings: &AiSettings,
    key: Option<&str>,
    error: Option<&str>,
) -> anyhow::Result<String> {
    // 鍵を使わない提供元では、ストア側の読込み失敗も無視する。
    if matches!(settings.provider, AiProvider::Ollama | AiProvider::Cli) {
        return Ok(String::new());
    }
    if let Some(error) = error {
        anyhow::bail!("{error}");
    }
    match key {
        Some(key) => Ok(key.into()),
        None if settings.provider == AiProvider::OpenaiCompatible => Ok(String::new()),
        None => anyhow::bail!("No API key configured for {}", settings.provider),
    }
}

pub enum SendDisposition {
    Continue,
    Ended,
    Recover,
}

#[derive(Debug)]
pub enum SentScene {
    Empty,
    Sent {
        raw_response: String,
        response: Value,
    },
}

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
    #[serde(rename = "callerIdentity")]
    _identity: serde::de::IgnoredAny,
    provider: Option<AiProvider>,
    model: Option<String>,
    endpoint_id: Option<String>,
    api_variant: Option<String>,
    request_max_output_tokens: Option<u32>,
}

impl Run {
    pub(super) fn build(&self, i: usize, args: &Value) -> Result<Envelope, Reject> {
        let req = Request::deserialize(args).map_err(|_| BodyNotAuthorized)?;
        let [system, user] = req.messages;
        let slot = &self.slots[i];
        if system.role != "system"
            || system.content != self.system
            || user.role != "user"
            || user.content != slot.input.scene_text
            || req.provider.is_some_and(|p| p != self.settings.provider)
            || req.model.is_some_and(|m| m != self.route.model)
            || req.endpoint_id.is_some() && req.endpoint_id != self.route.endpoint_id
            || req.api_variant.is_some() && req.api_variant != self.route.api_variant
            || req.request_max_output_tokens.is_some()
                && req.request_max_output_tokens != self.route.output_token_limit.value
        {
            return Err(BodyNotAuthorized);
        }
        let prepared = prepare_post_effect_request(
            &self.settings,
            &system.content,
            slot.material.codex(),
            &user.content,
        )
        .map_err(|_| BodyNotAuthorized)?;
        Ok(Envelope {
            route: self.route.clone(),
            material_ref: slot.version.clone(),
            body_utf8: serde_json::to_vec(&prepared.body).map_err(|_| BodyNotAuthorized)?,
        })
    }
}

fn any_string(value: &Value, matches: &impl Fn(&str) -> bool) -> bool {
    match value {
        Value::String(s) => matches(s),
        Value::Array(items) => items.iter().any(|item| any_string(item, matches)),
        Value::Object(fields) => fields.values().any(|v| any_string(v, matches)),
        _ => false,
    }
}

struct Flight {
    settings: AiSettings,
    route: PostEffectRequestRoute,
    body: String,
    authorization: String,
}

enum Turn {
    Wait,
    Empty,
    Send(Box<Flight>),
}

impl<H: DispatchHost> Entry<H> {
    fn begin(&self, key: &SceneKey, request: Option<&Value>) -> Result<Turn, Reject> {
        self.scene(key, |run, i| {
            if matches!(
                self.host.current(&self.caller, &self.db, Check::Dispatch),
                Err(OwnerInvalid)
            ) {
                return Err(OwnerInvalid);
            }
            if run.closing || *self.signal.borrow() {
                return Err(Cancelled);
            }
            if run.stop.is_some() {
                return Err(StateChanged);
            }
            if request.is_some_and(|v| v["callerIdentity"] != serde_json::json!(self.caller)) {
                return Err(OwnerInvalid);
            }
            if i > run.next_issue {
                return Ok(Turn::Wait);
            }
            let authorization = loop {
                let build = |run: &Run| request.map(|args| run.build(i, args)).transpose();
                match self.confirm(run, i, build, Step::Issue, true)? {
                    Confirmation::Empty => return Ok(Turn::Empty),
                    Confirmation::Refresh { .. } => continue,
                    Confirmation::Authorized { authorization } => break authorization,
                    Confirmation::DispatchNow => return Err(InvalidResult),
                }
            };
            let slot = &run.slots[i];
            let State::Authorized(_, bytes) = &slot.state else {
                return Err(InvalidResult);
            };
            let body = String::from_utf8(bytes.clone()).map_err(|_| BodyNotAuthorized)?;
            let envelope = Envelope {
                material_ref: slot.version.clone(),
                route: run.route.clone(),
                body_utf8: bytes.clone(),
            };
            let step = Step::Consume {
                authorization: authorization.clone(),
            };
            self.confirm(run, i, |_| Ok(Some(envelope)), step, true)?;
            Ok(Turn::Send(Box::new(Flight {
                settings: run.settings.clone(),
                route: run.route.wire_route,
                body,
                authorization,
            })))
        })
    }

    pub(super) fn record(
        &self,
        owner: &str,
        key: &SceneKey,
        authorization: &str,
        outcome: Outcome,
        api_key: &str,
    ) -> Result<SentScene, Reject> {
        self.scene(key, |run, i| {
            let s = &run.slots[i];
            if !matches!(s.state, State::InFlight(_)) || authorization != s.token {
                return Err(InvalidResult);
            }
            #[cfg(test)]
            if matches!(&s.state, State::InFlight(d) if d.native)
                && matches!(outcome, Outcome::Success(_))
            {
                return Err(InvalidResult);
            }
            if matches!(outcome, Outcome::PermitRevoked) {
                let State::InFlight(mut d) = std::mem::replace(
                    &mut run.slots[i].state,
                    State::Failed(Phase::Permit, PermitRejected.message().into()),
                ) else {
                    unreachable!()
                };
                d.guard
                    .reject_uncalled(&PermitRejected)
                    .map_err(|_| AuditRejected)?;
                return Err(PermitRejected);
            }
            // 中止の終端は active workspace を引き直さず、開始時の guard に書く。
            let cancelled = || {
                self.rt.is_aborted(&self.id)
                    || self.stopping()
                    || self.host.stop_requested()
                    || self.host.revoked(Check::Reply)
                    || *self.signal.borrow()
            };
            let deadline = matches!(outcome, Outcome::Deadline);
            let mut interrupted = matches!(outcome, Outcome::Cancelled) || cancelled();
            if !interrupted && !deadline {
                let valid = self.validate(true, Check::Reply);
                // 照合中に切り替えが始まれば、古い作業場の拒否より切断の記録を優先する。
                interrupted = cancelled();
                if !interrupted {
                    valid.inspect_err(|error| {
                        if matches!(outcome, Outcome::Reply { .. } | Outcome::Failure { .. }) {
                            run.stop = Some(error.kind().into());
                        }
                    })?;
                }
            }
            if interrupted || deadline {
                let state = &mut run.slots[i].state;
                let next = if interrupted {
                    State::Cancelled { unreported: false }
                } else {
                    State::Failed(Phase::ProviderCall, DEADLINE_ERROR.into())
                };
                let State::InFlight(mut d) = std::mem::replace(state, next) else {
                    unreachable!()
                };
                d.guard
                    .interrupted((!interrupted).then_some(DEADLINE_ERROR))
                    .map_err(|_| AuditRejected)?;
                return Err(if interrupted {
                    Cancelled
                } else {
                    ProviderFailed(DEADLINE_ERROR.into())
                });
            }
            let (output, response) = match outcome {
                Outcome::Reply {
                    raw_response,
                    response,
                } => {
                    let key = results::credential(api_key);
                    // owner・token・version は前と同じ範囲（生本文と応答の JSON 全体。object の key を含む）で見る。
                    // 鍵は 16 文字以上の時だけ、生本文と応答の文字列の値で見る。
                    let owner_private = |s: &str| run.contains_private(owner, s);
                    let key_private = |s: &str| key.is_some_and(|k| s.contains(k));
                    if owner_private(&raw_response)
                        || key_private(&raw_response)
                        || owner_private(&response.to_string())
                        || any_string(&response, &key_private)
                    {
                        (
                            Err(run.diagnostic(owner, InvalidResult.message())),
                            Value::Null,
                        )
                    } else {
                        (
                            Ok(PostEffectAiOutput {
                                raw_response,
                                detected_model: run.route.model.clone(),
                            }),
                            response,
                        )
                    }
                }
                #[cfg(test)]
                Outcome::Success(output)
                    if output.detected_model == run.route.model
                        && !run.contains_private(owner, &output.raw_response) =>
                {
                    (Ok(output), Value::Null)
                }
                Outcome::Failure { message } => (
                    Err(run.provider_diagnostic(owner, api_key, &message)),
                    Value::Null,
                ),
                _ => return Err(InvalidResult),
            };
            let state = &mut run.slots[i].state;
            let State::InFlight(mut d) = std::mem::replace(
                state,
                State::Failed(Phase::ResponseAudit, AuditRejected.message().into()),
            ) else {
                unreachable!()
            };
            match output {
                Ok(output) => {
                    d.guard
                        .append(Ok::<_, AuditDiagnostic>(&output))
                        .map_err(|_| AuditRejected)?;
                    *state = State::Audited;
                    Ok(SentScene::Sent {
                        raw_response: output.raw_response,
                        response,
                    })
                }
                Err(error) => {
                    let message = error.message.clone();
                    d.guard.append(Err(error)).map_err(|_| AuditRejected)?;
                    *state = State::Failed(Phase::ProviderCall, message.clone());
                    Err(ProviderFailed(message))
                }
            }
        })
    }

    fn now(&self) -> (tokio::time::Instant, SystemTime) {
        #[cfg(test)]
        return self.host.now();
        #[cfg(not(test))]
        (tokio::time::Instant::now(), SystemTime::now())
    }

    async fn exchange(&self, flight: Flight, key: &str, limit: Duration) -> Outcome {
        let mut signal = self.signal.subscribe();
        if self.host.stop_requested() {
            return Outcome::Cancelled;
        }
        if self.host.revoked(Check::Dispatch) {
            return Outcome::PermitRevoked;
        }
        let (start, wall) = self.now();
        let deadline = async {
            let interval = if cfg!(test) {
                Duration::from_millis(15)
            } else {
                Duration::from_secs(15)
            };
            loop {
                let (now, current_wall) = self.now();
                let elapsed = now
                    .duration_since(start)
                    .max(current_wall.duration_since(wall).unwrap_or_default());
                if elapsed >= limit {
                    return;
                }
                tokio::time::sleep(interval.min(limit - elapsed)).await;
            }
        };
        // 呼び手の入れ替えなど、stop の通知を伴わない取消しでも通信を閉じる。
        let revoked = async {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                if self.host.revoked(Check::Reply) {
                    break;
                }
            }
        };
        let send = post_effect_wire::send(
            &flight.settings,
            flight.route,
            key,
            flight.body,
            std::future::pending(),
        );
        #[cfg(test)]
        tokio::pin!(send);
        #[cfg(test)]
        let send = std::future::poll_fn(|cx| {
            if self.host.hold_read() {
                return std::task::Poll::Pending;
            }
            send.as_mut().poll(cx)
        });
        // 既に読み終えた答えは期限より優先。中止は記録時にも再確認する。
        tokio::select! {
            biased;
            _ = signal.wait_for(|stop| *stop) => Outcome::Cancelled,
            result = send => match result {
                Ok((raw_response, response)) => Outcome::Reply { raw_response, response },
                Err(e) => Outcome::Failure { message: e.to_string() },
            },
            () = deadline => Outcome::Deadline,
            () = revoked => Outcome::Cancelled,
        }
    }
}

impl<H: DispatchHost> Registry<H> {
    pub fn send_disposition(&self, owner: &str, key: &SceneKey, error: &Reject) -> SendDisposition {
        let Ok(entry) = self.entry(owner) else {
            return SendDisposition::Ended;
        };
        let Ok(run) = entry.run.lock() else {
            return SendDisposition::Recover;
        };
        if run.stop.is_some()
            || run.index(key).is_ok_and(|i| {
                !run.slots[i].state.terminal()
                    && matches!(error, StateChanged | Reject::Database(_))
            })
        {
            SendDisposition::Recover
        } else if run.finished
            || run.closing
            || *entry.signal.borrow()
            || entry.stopping()
            || matches!(error, Cancelled)
        {
            SendDisposition::Ended
        } else {
            SendDisposition::Continue
        }
    }

    #[cfg(test)]
    pub(crate) fn in_flight_token(&self, owner: &str, i: usize) -> String {
        self.entry(owner).unwrap().run.lock().unwrap().slots[i]
            .token
            .clone()
    }

    pub async fn send_post_effect_scene(
        &self,
        owner: &str,
        key: &SceneKey,
        request: Option<Value>,
        caller: &Caller,
        credentials: Credentials,
        limit: Duration,
    ) -> Result<SentScene, Reject> {
        let entry = self.entry(owner)?;
        if caller != &entry.caller {
            return Err(OwnerInvalid);
        }
        // 順番待ちに blocking pool のスレッドを使わない。判定前に購読し、通知の取り逃しを防ぐ。
        let mut signal = entry.signal.subscribe();
        let request = Arc::new(request);
        let flight = loop {
            let (entry, key, request) = (entry.clone(), key.clone(), request.clone());
            match spawn_blocking(move || entry.begin(&key, request.as_ref().as_ref()))
                .await
                .map_err(|_| StateChanged)??
            {
                Turn::Wait => signal.changed().await.map_err(|_| StateChanged)?,
                Turn::Empty => return Ok(SentScene::Empty),
                Turn::Send(flight) => break flight,
            }
        };
        let authorization = flight.authorization.clone();
        let resolved = resolve_api_key(
            &flight.settings,
            credentials.api_key.as_deref(),
            credentials.api_key_error.as_deref(),
        );
        let outcome = match &resolved {
            Ok(api_key) => entry.exchange(*flight, api_key, limit).await,
            Err(e) => Outcome::Failure {
                message: e.to_string(),
            },
        };
        // 診断では未使用の長い入力鍵も隠すが、返信を拒否するのは送った鍵だけ。
        let secret = if matches!(outcome, Outcome::Reply { .. }) {
            resolved.unwrap_or_default()
        } else {
            credentials.api_key.unwrap_or_default()
        };
        let (owner, key) = (owner.to_owned(), key.clone());
        spawn_blocking(move || entry.record(&owner, &key, &authorization, outcome, &secret))
            .await
            .map_err(|_| StateChanged)?
    }
}
