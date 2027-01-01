//! Reduced replies from two local OpenAI-compatible servers (DT-5a), run through
//! the wire reader. Each sample keeps the fields of the response head, the first
//! events, the window where the reply switches from reasoning to text, and the
//! terminal events. The CRLF line ends of the head and the chunked framing are
//! added here; the kept events are the received bytes, except that the `model`
//! field of the llama.cpp sample holds the file name only.

use super::*;

const OLLAMA_HEAD: &str = include_str!("fixtures/dt5a/ollama-stop.headers");
const OLLAMA_BODY: &str = include_str!("fixtures/dt5a/ollama-stop.sse");
const LLAMA_HEAD: &str = include_str!("fixtures/dt5a/llama-stop.headers");
const LLAMA_BODY: &str = include_str!("fixtures/dt5a/llama-stop.sse");

/// The saved head with CRLF line ends and the blank line that closes the head.
fn head_bytes(saved: &str) -> Vec<u8> {
    let mut out = String::new();
    for line in saved.split('\n') {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    out.push_str("\r\n");
    out.into_bytes()
}

/// The body framed as chunked transfer coding, `size` bytes per chunk.
fn chunked(body: &[u8], size: usize) -> Vec<u8> {
    let mut out = Vec::new();
    for piece in body.chunks(size) {
        out.extend_from_slice(format!("{:x}\r\n", piece.len()).as_bytes());
        out.extend_from_slice(piece);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"0\r\n\r\n");
    out
}

fn response(head: &str, body: &str) -> Vec<u8> {
    let mut bytes = head_bytes(head);
    bytes.extend(chunked(body.as_bytes(), 4096));
    bytes
}

/// Feed the response in pieces of `step` bytes. The reader must finish, and
/// nothing may follow the end.
fn replay(response: &[u8], step: usize) -> Vec<WireEvent> {
    let mut parser = ResponseParser::new(Limits::DEFAULT);
    let mut out = Vec::new();
    let mut last = Progress::NeedMore;
    for piece in response.chunks(step) {
        last = parser
            .push(piece, &mut out)
            .unwrap_or_else(|failure| panic!("reader refused the sample: {failure:?}"));
        if last == Progress::Finished {
            break;
        }
    }
    assert_eq!(last, Progress::Finished, "the framed body must end");
    parser
        .finish_eof()
        .expect("the peer closes after the end without error");
    out
}

fn check_sample(server: &str, head: &str, body: &str, want_thinking: usize, want_text: usize) {
    let bytes = response(head, body);

    // One push for everything, and one byte per push: the same events.
    let whole = replay(&bytes, bytes.len());
    let bytewise = replay(&bytes, 1);
    assert_eq!(
        whole, bytewise,
        "{server}: split points must not change the events"
    );

    let terminals: Vec<&WireEvent> = whole
        .iter()
        .filter(|event| matches!(event, WireEvent::Terminal(_)))
        .collect();
    assert_eq!(
        terminals,
        vec![&WireEvent::Terminal(ProviderTerminal::Complete)],
        "{server}: exactly one `stop` terminal"
    );
    assert_eq!(
        whole.last(),
        Some(&WireEvent::Done),
        "{server}: `[DONE]` closes it"
    );
    assert_eq!(
        whole
            .iter()
            .filter(|e| matches!(e, WireEvent::Done))
            .count(),
        1,
        "{server}: one `[DONE]`"
    );

    // The switch from reasoning to text is inside the sample.
    assert!(
        whole
            .windows(2)
            .any(|pair| matches!(pair, [WireEvent::Thinking(_), WireEvent::Text(_)])),
        "{server}: the sample keeps the reasoning-to-text switch"
    );

    let thinking = whole
        .iter()
        .filter(|e| matches!(e, WireEvent::Thinking(_)))
        .count();
    let text = whole
        .iter()
        .filter(|e| matches!(e, WireEvent::Text(_)))
        .count();
    assert_eq!(thinking, want_thinking, "{server}: thinking events");
    assert_eq!(text, want_text, "{server}: text events");
}

#[test]
fn ollama_reduced_reply_passes_the_reader() {
    check_sample("ollama", OLLAMA_HEAD, OLLAMA_BODY, 29, 12);
}

#[test]
fn llama_reduced_reply_passes_the_reader() {
    check_sample("llama", LLAMA_HEAD, LLAMA_BODY, 28, 5);
}
