use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use grimodex_db::profile_lease::ProfileLease;

#[derive(Clone, Default)]
pub(crate) struct ReplySlot(Arc<Mutex<Reply>>);

#[derive(Default)]
struct Reply {
    executed: bool,
    cancelled: bool,
    lease: Option<ProfileLease>,
}

impl ReplySlot {
    pub(crate) fn mark_executed(&self) {
        lock(&self.0).executed = true;
    }

    pub(crate) fn finish(&self, lease: ProfileLease) {
        let mut reply = lock(&self.0);
        if !reply.cancelled {
            reply.lease = Some(lease);
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) use transport::LeasedTransport;

mod transport {
    use super::*;
    use crate::server::D2A_EGRESS_DENIED_MARKER;
    use rmcp::model::{
        ClientNotification, ClientRequest, ErrorData, JsonRpcMessage, RequestId, ServerResult,
    };
    use rmcp::service::{RxJsonRpcMessage, TxJsonRpcMessage};
    use rmcp::transport::Transport;
    use rmcp::RoleServer;
    use std::collections::{HashMap, HashSet};
    use std::future::Future;
    use std::mem::ManuallyDrop;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const RESULT_NOT_SENT: &str = "D2A_EGRESS_DENIED: Grimodex did not send the result of this call. If this call was a write, it may already have been saved; do not repeat it. Ask the user to check in Grimodex.";
    const REFUSED_LIMIT: usize = 1024;
    pub(super) const REFUSAL_PENDING_LIMIT: usize = 64;

    #[derive(Default)]
    struct Writes {
        ids: HashSet<RequestId>,
        // Shared holds on one profile. Only a completed write releases one;
        // the OS owns final cleanup even if the transport ends first.
        holds: Vec<ManuallyDrop<ProfileLease>>,
    }

    pub(crate) struct LeasedTransport<T> {
        inner: T,
        requests: HashMap<RequestId, Option<ReplySlot>>,
        cancelled: HashSet<RequestId>,
        pending: Arc<AtomicUsize>,
        writes: Arc<Mutex<Writes>>,
    }

    impl<T> LeasedTransport<T> {
        pub(crate) fn new(inner: T) -> Self {
            Self {
                inner,
                requests: HashMap::new(),
                cancelled: HashSet::new(),
                pending: Arc::default(),
                writes: Arc::default(),
            }
        }

        fn cancel(&mut self, id: &RequestId) {
            if let Some(slot) = self.requests.remove(id) {
                self.cancelled.insert(id.clone());
                if let Some(slot) = slot {
                    let mut reply = lock(&slot.0);
                    reply.cancelled = true;
                    reply.lease = None;
                }
            }
        }
    }

    impl<T: Transport<RoleServer> + Send> Transport<RoleServer> for LeasedTransport<T> {
        type Error = T::Error;

        async fn close(&mut self) -> Result<(), Self::Error> {
            self.inner.close().await
        }

        async fn receive(&mut self) -> Option<RxJsonRpcMessage<RoleServer>> {
            while self.cancelled.len() < REFUSED_LIMIT
                && self.pending.load(Ordering::Relaxed) < REFUSAL_PENDING_LIMIT
            {
                let mut message = self.inner.receive().await?;
                match &mut message {
                    JsonRpcMessage::Request(request) => {
                        let id = &request.id;
                        if self.requests.contains_key(id)
                            || self.cancelled.contains(id)
                            || lock(&self.writes).ids.contains(id)
                        {
                            // The reader can be suspended independently of the writer.
                            let write = self.inner.send(JsonRpcMessage::error(
                                ErrorData::invalid_request(D2A_EGRESS_DENIED_MARKER, None),
                                Some(id.clone()),
                            ));
                            let pending = self.pending.clone();
                            pending.fetch_add(1, Ordering::Relaxed);
                            tokio::spawn(async move {
                                if let Err(error) = write.await {
                                    tracing::debug!(%error, "request refusal write failed");
                                }
                                pending.fetch_sub(1, Ordering::Relaxed);
                            });
                            continue;
                        }
                        let slot = match &mut request.request {
                            ClientRequest::CallToolRequest(call) => {
                                let slot = ReplySlot::default();
                                call.extensions.insert(slot.clone());
                                Some(slot)
                            }
                            _ => None,
                        };
                        self.requests.insert(id.clone(), slot);
                    }
                    JsonRpcMessage::Notification(notification) => {
                        if let ClientNotification::CancelledNotification(cancel) =
                            &notification.notification
                        {
                            if let Some(id) = &cancel.params.request_id {
                                self.cancel(id);
                            }
                        }
                    }
                    _ => {}
                }
                return Some(message);
            }
            None
        }

        fn send(
            &mut self,
            mut message: TxJsonRpcMessage<RoleServer>,
        ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'static {
            let id = match &message {
                JsonRpcMessage::Response(reply) => Some(reply.id.clone()),
                JsonRpcMessage::Error(error) => error.id.clone(),
                _ => None,
            };
            let writes = self.writes.clone();
            let mut leased = false;
            if let Some(id) = &id {
                let slot = self.requests.remove(id).flatten();
                let (executed, lease) = slot
                    .map(|slot| {
                        let mut reply = lock(&slot.0);
                        (reply.executed, reply.lease.take())
                    })
                    .unwrap_or_default();
                let mut writing = lock(&writes);
                writing.ids.insert(id.clone());
                if let Some(lease) = lease {
                    writing.holds.push(ManuallyDrop::new(lease));
                    leased = true;
                } else if executed
                    || matches!(&message, JsonRpcMessage::Response(r) if matches!(r.result, ServerResult::CallToolResult(_)))
                {
                    message = JsonRpcMessage::error(
                        ErrorData::invalid_params(RESULT_NOT_SENT, None),
                        Some(id.clone()),
                    );
                }
            }
            let write = self.inner.send(message);
            async move {
                write.await?;
                if let Some(id) = id {
                    let mut writing = lock(&writes);
                    writing.ids.remove(&id);
                    if leased {
                        drop(writing.holds.pop().map(ManuallyDrop::into_inner));
                    }
                }
                Ok(())
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{
        transport::{LeasedTransport, REFUSAL_PENDING_LIMIT},
        ReplySlot,
    };
    use grimodex_db::profile_lease::{
        try_acquire_exclusive, try_acquire_shared, ProfileLeaseError,
    };
    use rmcp::model::{CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock};
    use rmcp::model::{ClientRequest, JsonRpcMessage, RequestId, ServerResult};
    use rmcp::service::RequestContext;
    use rmcp::service::TxJsonRpcMessage;
    use rmcp::transport::async_rw::AsyncRwTransport;
    use rmcp::transport::Transport;
    use rmcp::{ErrorData, RoleServer, ServerHandler};
    use serde_json::{json, Value};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::io::{
        duplex, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream,
    };
    use tokio::sync::Notify;
    use tokio::time::timeout;

    struct Profile(PathBuf);

    impl Profile {
        fn new() -> Self {
            let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Profile {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    pub(crate) fn busy(path: &Path) {
        assert!(matches!(
            try_acquire_exclusive(path),
            Err(ProfileLeaseError::Busy)
        ));
    }

    pub(crate) struct Wire {
        input: DuplexStream,
        pub(crate) output: BufReader<DuplexStream>,
    }

    impl Wire {
        pub(crate) fn start(handler: impl ServerHandler + 'static) -> Self {
            Self::with_capacity(handler, 16)
        }

        pub(crate) fn with_capacity(
            handler: impl ServerHandler + 'static,
            capacity: usize,
        ) -> Self {
            let (input, reader) = duplex(16384);
            let (writer, output) = duplex(capacity);
            let transport = LeasedTransport::new(AsyncRwTransport::new_server(reader, writer));
            tokio::spawn(async move {
                if let Ok(service) = rmcp::serve_server(handler, transport).await {
                    service.waiting().await.unwrap();
                }
            });
            Self {
                input,
                output: BufReader::new(output),
            }
        }

        async fn send(&mut self, request: Value) {
            self.input
                .write_all(format!("{request}\n").as_bytes())
                .await
                .unwrap();
        }

        pub(crate) async fn close(mut self) {
            self.input.shutdown().await.unwrap();
            assert!(self.output.fill_buf().await.unwrap().is_empty());
        }

        pub(crate) async fn initialize(&mut self) {
            self.send(json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{
                "protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}
            }})).await;
            assert!(self.reply().await.get("result").is_some());
            self.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
                .await;
        }

        pub(crate) async fn call(&mut self, id: i64, name: &str, arguments: Value) {
            self.send(json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}})).await;
        }

        pub(crate) async fn started(&mut self) {
            let bytes = timeout(Duration::from_secs(10), self.output.fill_buf())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(bytes.first(), Some(&b'{'));
        }

        pub(crate) async fn reply(&mut self) -> Value {
            let mut line = String::new();
            timeout(Duration::from_secs(10), self.output.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            serde_json::from_str(&line).unwrap()
        }
    }

    #[derive(Default)]
    struct Progress {
        count: AtomicUsize,
        entered: Notify,
        resume: Notify,
        finished: Notify,
    }

    struct Probe(PathBuf, Arc<Progress>);

    impl ServerHandler for Probe {
        async fn call_tool(
            &self,
            request: CallToolRequestParams,
            context: RequestContext<RoleServer>,
        ) -> Result<CallToolResponse, ErrorData> {
            let lease = try_acquire_shared(&self.0).unwrap();
            let slot = context.extensions.get::<ReplySlot>().unwrap().clone();
            slot.mark_executed();
            self.1.count.fetch_add(1, Ordering::SeqCst);
            self.1.entered.notify_one();
            match request.name.as_ref() {
                "wait" => self.1.resume.notified().await,
                "panic" => panic!("test handler"),
                _ => {}
            }
            slot.finish(lease);
            self.1.finished.notify_one();
            Ok(CallToolResult::success(vec![ContentBlock::text("answer")]).into())
        }
    }

    async fn ready() -> (Profile, Arc<Progress>, Wire) {
        let profile = Profile::new();
        let progress = Arc::new(Progress::default());
        let mut wire = Wire::start(Probe(profile.0.clone(), progress.clone()));
        wire.initialize().await;
        (profile, progress, wire)
    }

    #[tokio::test]
    async fn reply_lease_holds_until_the_reply_is_written() {
        let (profile, _, mut wire) = ready().await;
        wire.call(1, "read", json!({})).await;
        wire.started().await;
        busy(&profile.0);
        assert_eq!(wire.reply().await["id"], 1);
        try_acquire_exclusive(&profile.0).unwrap();
    }

    fn list(id: i64) -> Value {
        json!({"jsonrpc":"2.0","id":id,"method":"tools/list"})
    }

    fn cancel(id: i64) -> Value {
        json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id}})
    }

    #[tokio::test]
    async fn successive_replies_each_hold_a_lease() {
        let (profile, progress, mut wire) = ready().await;
        wire.call(1, "read", json!({})).await;
        wire.started().await;
        progress.finished.notified().await;
        wire.call(2, "read", json!({})).await;
        progress.finished.notified().await;
        assert_eq!(wire.reply().await["id"], 1);
        busy(&profile.0);
        assert_eq!(wire.reply().await["id"], 2);
        try_acquire_exclusive(&profile.0).unwrap();
    }

    #[tokio::test]
    async fn list_and_call_use_independent_leases() {
        let (profile, progress, mut wire) = ready().await;
        wire.send(list(1)).await;
        wire.started().await;
        wire.call(2, "read", json!({})).await;
        progress.finished.notified().await;
        assert_eq!(wire.reply().await["id"], 1);
        busy(&profile.0);
        assert_eq!(wire.reply().await["id"], 2);
        try_acquire_exclusive(&profile.0).unwrap();
    }

    #[tokio::test]
    async fn cancellation_waits_for_the_handler() {
        let (profile, progress, mut wire) = ready().await;
        wire.call(1, "wait", json!({})).await;
        progress.entered.notified().await;
        wire.send(cancel(1)).await;
        wire.send(list(2)).await;
        assert_eq!(wire.reply().await["id"], 2);
        busy(&profile.0);
        progress.resume.notify_one();
        progress.finished.notified().await;
        try_acquire_exclusive(&profile.0).unwrap();
        wire.input.shutdown().await.unwrap();
        assert!(wire.output.fill_buf().await.unwrap().is_empty());
    }

    async fn concurrent_id(second: Value) {
        let (profile, progress, mut wire) = ready().await;
        wire.call(1, "wait", json!({})).await;
        progress.entered.notified().await;
        wire.send(second).await;
        let refusal = wire.reply().await;
        assert_eq!(refusal["id"], 1);
        assert_eq!(refusal["error"]["code"], -32600);
        assert!(refusal["error"]["message"]
            .as_str()
            .unwrap()
            .starts_with(crate::server::D2A_EGRESS_DENIED_MARKER));
        busy(&profile.0);
        progress.resume.notify_one();
        wire.started().await;
        busy(&profile.0);
        let reply = wire.reply().await;
        assert_eq!(reply["id"], 1);
        assert!(reply.get("result").is_some());
        try_acquire_exclusive(&profile.0).unwrap();
        wire.input.shutdown().await.unwrap();
        assert!(wire.output.fill_buf().await.unwrap().is_empty());
        assert_eq!(progress.count.load(Ordering::SeqCst), 1);
    }

    fn read_call(id: i64) -> Value {
        json!({"jsonrpc":"2.0","method":"tools/call","id":id,"params":{"name":"read"}})
    }

    #[tokio::test]
    async fn concurrent_call_id_is_admitted_once() {
        concurrent_id(read_call(1)).await;
    }

    #[tokio::test]
    async fn list_and_call_share_request_ids() {
        concurrent_id(list(1)).await;
    }

    #[tokio::test]
    async fn handler_unwind_allows_the_next_call() {
        let (profile, progress, mut wire) = ready().await;
        wire.call(1, "panic", json!({})).await;
        progress.entered.notified().await;
        try_acquire_exclusive(&profile.0).unwrap();
        wire.call(2, "read", json!({})).await;
        wire.input.shutdown().await.unwrap();
        let mut responses = String::new();
        wire.output.read_to_string(&mut responses).await.unwrap();
        let replies: Vec<Value> = responses
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        eprintln!(
            "handler reply observed: {}",
            replies.iter().any(|reply| reply["id"] == 1)
        );
        assert!(replies
            .iter()
            .any(|reply| reply["id"] == 2 && reply.get("result").is_some()));
    }

    #[tokio::test]
    async fn inline_request_uses_the_same_admission_path() {
        use rmcp::model::{Implementation, ProtocolVersion, RequestMetaObject};
        let profile = Profile::new();
        let progress = Arc::new(Progress::default());
        let mut wire = Wire::start(Probe(profile.0.clone(), progress.clone()));
        let mut call = read_call(1);
        let mut meta = RequestMetaObject::new();
        meta.set_protocol_version(ProtocolVersion::LATEST);
        meta.set_client_info(Implementation::new("test", "1"));
        meta.set_client_capabilities(Default::default());
        call["params"]["_meta"] = json!(meta);
        wire.send(call).await;
        wire.started().await;
        busy(&profile.0);
        assert!(wire.reply().await.get("result").is_some());
        try_acquire_exclusive(&profile.0).unwrap();
        let mut plain = Wire::start(Probe(profile.0.clone(), progress.clone()));
        plain.send(read_call(2)).await;
        let error = plain.reply().await;
        assert!(error.get("error").is_some());
        assert_ne!(
            error["error"]["message"],
            crate::server::D2A_EGRESS_DENIED_MARKER
        );
        assert_eq!(progress.count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn drain_writes_the_pending_response() {
        let (profile, progress, mut wire) = ready().await;
        wire.call(1, "wait", json!({})).await;
        progress.entered.notified().await;
        wire.input.shutdown().await.unwrap();
        tokio::task::yield_now().await;
        progress.resume.notify_one();
        wire.started().await;
        busy(&profile.0);
        assert_eq!(wire.reply().await["id"], 1);
        try_acquire_exclusive(&profile.0).unwrap();
    }

    type Pipe = LeasedTransport<AsyncRwTransport<RoleServer, DuplexStream, DuplexStream>>;

    fn pipe() -> (Pipe, Wire) {
        let (input, reader) = duplex(16384);
        let (writer, output) = duplex(16);
        (
            LeasedTransport::new(AsyncRwTransport::new_server(reader, writer)),
            Wire {
                input,
                output: BufReader::new(output),
            },
        )
    }

    async fn queued(profile: &Profile) -> (Pipe, Wire, ReplySlot) {
        let (mut pipe, mut wire) = pipe();
        wire.send(read_call(1)).await;
        let Some(JsonRpcMessage::Request(request)) = pipe.receive().await else {
            panic!("expected a request");
        };
        let ClientRequest::CallToolRequest(call) = request.request else {
            panic!("expected a tool call");
        };
        let slot = call.extensions.get::<ReplySlot>().unwrap().clone();
        slot.mark_executed();
        slot.finish(try_acquire_shared(&profile.0).unwrap());
        (pipe, wire, slot)
    }

    #[tokio::test]
    async fn cancellation_releases_a_queued_reply() {
        let profile = Profile::new();
        let (mut pipe, mut wire, _slot) = queued(&profile).await;
        busy(&profile.0);
        wire.send(cancel(1)).await;
        assert!(matches!(
            pipe.receive().await,
            Some(JsonRpcMessage::Notification(_))
        ));
        try_acquire_exclusive(&profile.0).unwrap();
    }

    fn answer() -> TxJsonRpcMessage<RoleServer> {
        JsonRpcMessage::response(
            ServerResult::CallToolResult(CallToolResult::success(vec![ContentBlock::text(
                "answer",
            )])),
            RequestId::Number(1),
        )
    }

    #[tokio::test]
    async fn executed_call_without_a_hold_returns_the_write_notice() {
        let profile = Profile::new();
        let (mut pipe, mut wire, slot) = queued(&profile).await;
        super::lock(&slot.0).lease = None;
        let write = tokio::spawn(pipe.send(answer()));
        let reply = wire.reply().await;
        write.await.unwrap().unwrap();
        assert_eq!(reply["id"], 1);
        assert!(reply.get("result").is_none());
        assert_eq!(
            reply["error"],
            json!({
                "code": -32602,
                "message": "D2A_EGRESS_DENIED: Grimodex did not send the result of this call. If this call was a write, it may already have been saved; do not repeat it. Ask the user to check in Grimodex."
            })
        );
    }

    #[tokio::test]
    async fn write_error_preserves_the_hold() {
        let profile = Profile::new();
        let (mut pipe, mut wire, _) = queued(&profile).await;
        let write = tokio::spawn(pipe.send(answer()));
        wire.started().await;
        drop(wire);
        assert!(write.await.unwrap().is_err());
        drop(pipe);
        busy(&profile.0);
    }

    #[tokio::test]
    async fn interrupted_write_keeps_the_hold_across_transport_drop() {
        let profile = Profile::new();
        let (mut pipe, mut wire, _) = queued(&profile).await;
        let write = tokio::spawn(pipe.send(answer()));
        wire.started().await;
        write.abort();
        assert!(write.await.unwrap_err().is_cancelled());
        busy(&profile.0);
        drop(pipe);
        busy(&profile.0);
    }

    #[tokio::test]
    async fn interrupted_write_keeps_the_hold_during_further_io() {
        let profile = Profile::new();
        let (mut pipe, mut wire, _) = queued(&profile).await;
        {
            let write = pipe.send(answer());
            tokio::select! {
                result = write => panic!("unexpected write: {result:?}"),
                _ = wire.started() => {}
            }
        }
        wire.send(list(2)).await;
        assert!(pipe.receive().await.is_some());
        busy(&profile.0);
    }

    #[tokio::test]
    async fn pending_refusals_bound_admission() {
        let (mut pipe, mut wire) = pipe();
        wire.send(list(1)).await;
        assert!(pipe.receive().await.is_some());
        for _ in 1..REFUSAL_PENDING_LIMIT {
            wire.send(list(1)).await;
        }
        wire.send(list(2)).await;
        let message = timeout(Duration::from_secs(5), pipe.receive())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(message, JsonRpcMessage::Request(r) if r.id == RequestId::Number(2)));
        wire.send(list(1)).await;
        wire.send(list(3)).await;
        assert!(pipe.receive().await.is_none());
    }
}
