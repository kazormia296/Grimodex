#![cfg(debug_assertions)]

//! 標準エラーの試験。旗が無効の時は基準と同じ出力、旗が有効の時は場合ごとの固定の並び。
//! 子 process は実 binary（`CARGO_BIN_EXE_grimodex-mcp`）で、環境変数は子の `Command` にだけ付ける。

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const ENTRY: &str = "GRIMODEX_MCP_DEV_ENTRY";
const PANIC: &str = "GRIMODEX_MCP_TEST_PANIC_AFTER_START";
const DEADLINE: Duration = Duration::from_secs(20);

/// 試験ごとの専用の dir。終わったら消す。
struct Dir(PathBuf);

impl Dir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn work(&self) -> PathBuf {
        self.0.join("work")
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 作品を作る。`old_version` は版を読み取り専用の側へ落とし、`project` が偽ならプロジェクトを消す。
fn seed(work: &Path, old_version: bool, project: bool) {
    std::fs::create_dir_all(work).unwrap();
    let db = grimodex_db::Database::new(&work.join("grimodex.db")).unwrap();
    db.migrate().unwrap();
    db.with_conn(|conn| {
        conn.execute("DELETE FROM projects WHERE id = 'default-project'", [])?;
        if project {
            conn.execute(
                "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
                [r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#],
            )?;
        }
        if old_version {
            conn.pragma_update(None, "user_version", 0)?;
        }
        Ok(())
    })
    .unwrap();
}

/// 子の `Command`。HOME は `home` にし、表示を変える環境変数は外す。
fn command(home: &Path, args: &[String], entry: Option<&str>) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_grimodex-mcp"));
    cmd.args(args)
        .env("HOME", home)
        .env_remove("RUST_LOG")
        .env_remove("RUST_BACKTRACE")
        .env_remove("RUST_LIB_BACKTRACE")
        .env_remove(ENTRY)
        .env_remove(PANIC)
        .env_remove("NO_COLOR");
    if let Some(value) = entry {
        cmd.env(ENTRY, value);
    }
    cmd
}

/// 既定の引数（作品・プロファイル・ライセンスの path は試験の dir の中）。
fn standard_args(dir: &Dir, work: &Path) -> Vec<String> {
    vec![
        "--workspace".into(),
        work.display().to_string(),
        "--profile-egress-file".into(),
        dir.0.join("profile-egress.json").display().to_string(),
        "--license-file".into(),
        dir.0.join("license.json").display().to_string(),
    ]
}

fn initialize() -> Value {
    json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{
        "protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}
    }})
}

fn initialized() -> Value {
    json!({"jsonrpc":"2.0","method":"notifications/initialized"})
}

fn get_project() -> Value {
    json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_project","arguments":{}}})
}

/// 握手だけして、標準入力を閉じる。書けなくても（子が先に終わっても）よい。
fn handshake_only(mut cmd: Command) -> (ExitStatus, String) {
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let stdin = child.stdin.as_mut().unwrap();
        let _ = writeln!(stdin, "{}", initialize());
        let _ = writeln!(stdin, "{}", initialized());
    }
    drop(child.stdin.take());
    let output = child.wait_with_output().unwrap();
    (output.status, String::from_utf8(output.stderr).unwrap())
}

/// 応答を 1 つずつ読みながら進める子。標準エラーは別 thread で読み切る（詰まって止まらないように）。
struct Live {
    child: Child,
    stdin: Option<ChildStdin>,
    replies: Receiver<String>,
    stderr: JoinHandle<Vec<u8>>,
}

impl Live {
    fn start(mut cmd: Command) -> Self {
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let (tx, replies) = mpsc::channel();
        std::thread::spawn(move || loop {
            let mut line = String::new();
            match stdout.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            }
        });
        let mut err = child.stderr.take().unwrap();
        let stderr = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = err.read_to_end(&mut buf);
            buf
        });
        Self {
            child,
            stdin,
            replies,
            stderr,
        }
    }

    fn send(&mut self, message: Value) {
        writeln!(self.stdin.as_mut().unwrap(), "{message}").unwrap();
    }

    fn reply(&self) -> Value {
        let line = self.replies.recv_timeout(DEADLINE).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn finish(mut self) -> (ExitStatus, String) {
        drop(self.stdin.take());
        let start = Instant::now();
        let status = loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                break status;
            }
            assert!(start.elapsed() < DEADLINE);
            std::thread::sleep(Duration::from_millis(5));
        };
        let stderr = self.stderr.join().unwrap();
        (status, String::from_utf8(stderr).unwrap())
    }
}

/// 握手の後に最初の tools/call を 1 つ送り、その応答を読んでから閉じる。
fn first_call(cmd: Command) -> (ExitStatus, String, Value) {
    let mut live = Live::start(cmd);
    live.send(initialize());
    assert!(live.reply().get("result").is_some());
    live.send(initialized());
    live.send(get_project());
    let reply = live.reply();
    let (status, stderr) = live.finish();
    (status, stderr, reply)
}

#[derive(Clone, Copy, PartialEq)]
enum Mask {
    Timestamp,
    Uuid,
    Location,
    DbTimestamp,
}

/// 置き換える欄（時刻・session の番号・一時 dir・panic の行と桁・OS の文言）を固定の文字に替える。
fn normalize(text: &str, dir: &Dir) -> String {
    let root = dir.0.to_string_lossy();
    let text = text.replace(root.as_ref(), "<DIR>");
    let text = mask(&text, Mask::Timestamp, "<TIME>");
    let text = mask(&text, Mask::DbTimestamp, "<TIME>");
    let text = mask(&text, Mask::Uuid, "<UUID>");
    let text = mask(&text, Mask::Location, "lib.rs:<LOC>");
    mask_thread_id(&mask_os_text(&text))
}

fn mask(text: &str, kind: Mask, token: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut i, mut last) = (0, 0);
    while i < bytes.len() {
        let matched = match kind {
            Mask::Timestamp => timestamp_len(&bytes[i..]),
            Mask::Uuid => uuid_len(&bytes[i..]),
            Mask::Location => location_len(&bytes[i..]),
            Mask::DbTimestamp => db_timestamp_len(&bytes[i..]),
        };
        match matched {
            Some(len) => {
                out.push_str(&text[last..i]);
                out.push_str(token);
                i += len;
                last = i;
            }
            None => i += 1,
        }
    }
    out.push_str(&text[last..]);
    out
}

/// `2026-12-24T12:34:56.123456Z` の形なら長さを返す。
fn timestamp_len(b: &[u8]) -> Option<usize> {
    const SHAPE: &[u8] = b"dddd-dd-ddTdd:dd:dd";
    if b.len() < SHAPE.len() {
        return None;
    }
    let fits = SHAPE.iter().zip(b).all(|(s, c)| match *s {
        b'd' => c.is_ascii_digit(),
        other => other == *c,
    });
    if !fits {
        return None;
    }
    let mut n = SHAPE.len();
    if b.get(n) == Some(&b'.') {
        n += 1;
        while b.get(n).is_some_and(u8::is_ascii_digit) {
            n += 1;
        }
    }
    (b.get(n) == Some(&b'Z')).then_some(n + 1)
}

/// 日付と時刻を空白で区切った形（作品の行の時刻）なら長さを返す。
fn db_timestamp_len(b: &[u8]) -> Option<usize> {
    const SHAPE: &[u8] = b"dddd-dd-dd dd:dd:dd";
    if b.len() < SHAPE.len() {
        return None;
    }
    let fits = SHAPE.iter().zip(b).all(|(s, c)| match *s {
        b'd' => c.is_ascii_digit(),
        other => other == *c,
    });
    fits.then_some(SHAPE.len())
}

/// `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` の形（16 進）なら 36 を返す。
fn uuid_len(b: &[u8]) -> Option<usize> {
    const SHAPE: &[u8] = b"xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx";
    if b.len() < SHAPE.len() {
        return None;
    }
    let fits = SHAPE.iter().zip(b).all(|(s, c)| match *s {
        b'x' => c.is_ascii_hexdigit(),
        other => other == *c,
    });
    fits.then_some(SHAPE.len())
}

/// `lib.rs:行:桁` の形なら長さを返す。
fn location_len(b: &[u8]) -> Option<usize> {
    let rest = b.strip_prefix(b"lib.rs:")?;
    let line = rest.iter().take_while(|c| c.is_ascii_digit()).count();
    if line == 0 || rest.get(line) != Some(&b':') {
        return None;
    }
    let column = rest[line + 1..]
        .iter()
        .take_while(|c| c.is_ascii_digit())
        .count();
    (column > 0).then_some(b"lib.rs:".len() + line + 1 + column)
}

/// 初期化の失敗の OS の文言（`log dir setup failed (…); file logging disabled`）を置き換える。
fn mask_os_text(text: &str) -> String {
    const HEAD: &str = "log dir setup failed (";
    const TAIL: &str = "); file logging disabled";
    match (text.find(HEAD), text.find(TAIL)) {
        (Some(start), Some(end)) if end > start => {
            format!("{}{}<OS>{}", &text[..start], HEAD, &text[end..])
        }
        _ => text.to_owned(),
    }
}

/// rmcp が出す行のうち、出るかどうかが揺れるもの。
/// client initialized の trace 行は出力の有無が一定でないため、比較の前に両側の出力から除く。
fn without_racy_lines(text: &str) -> String {
    text.split_inclusive('\n')
        .filter(|line| {
            !line.contains("ResponseSendTaskResult") && !line.contains("client initialized")
        })
        .collect()
}

/// 行を並べ替えてから比べるための形。行の順は問わず、行の内容と数を比べる。
fn sorted_lines(text: &str) -> String {
    let mut lines: Vec<&str> = text.lines().collect();
    lines.sort_unstable();
    lines.join("\n")
}

/// 比較の対象は panic の thread 行と message 行だけ。note 行は tracing の行との前後が一定でないので除く。
fn panic_block(text: &str) -> String {
    let start = text
        .find("thread 'main' (")
        .expect("the default panic message");
    let mut lines = text[start..].split('\n');
    let thread = lines.next().expect("the thread line");
    let message = lines.next().expect("the message line");
    format!("{thread}\n{message}\n")
}

/// panic の文の thread の番号（実行ごとに変わる）を置き換える。
fn mask_thread_id(text: &str) -> String {
    const HEAD: &str = "thread 'main' (";
    let Some(start) = text.find(HEAD) else {
        return text.to_owned();
    };
    let digits_at = start + HEAD.len();
    let bytes = text.as_bytes();
    let digits = bytes[digits_at..]
        .iter()
        .take_while(|c| c.is_ascii_digit())
        .count();
    if digits == 0 || bytes.get(digits_at + digits) != Some(&b')') {
        return text.to_owned();
    }
    format!("{}<TID>{}", &text[..digits_at], &text[digits_at + digits..])
}

#[test]
fn entry_off_stderr_matches_baseline_with_trace_and_verbose() {
    let dir = Dir::new();
    seed(&dir.work(), false, true);
    let mut args = standard_args(&dir, &dir.work());
    args.push("--verbose".into());
    let mut cmd = command(&dir.0, &args, None);
    cmd.env("RUST_LOG", "trace");
    let (status, stderr, reply) = first_call(cmd);
    assert!(status.success());
    assert!(reply["result"].to_string().contains("Novel"), "{reply}");
    assert_eq!(sorted_lines(&without_racy_lines(&normalize(&stderr, &dir))), sorted_lines(&without_racy_lines("\u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[2mgrimodex_mcp\u{1b}[0m\u{1b}[2m:\u{1b}[0m Starting Grimodex MCP server \u{1b}[3mproject_id\u{1b}[0m\u{1b}[2m=\u{1b}[0mp1 \u{1b}[3mworkspace\u{1b}[0m\u{1b}[2m=\u{1b}[0m<DIR>/work \u{1b}[3mreadonly\u{1b}[0m\u{1b}[2m=\u{1b}[0mfalse \u{1b}[3mall_projects\u{1b}[0m\u{1b}[2m=\u{1b}[0mfalse \u{1b}[3msession_id\u{1b}[0m\u{1b}[2m=\u{1b}[0m<UUID> \u{1b}[3mknowledge_write\u{1b}[0m\u{1b}[2m=\u{1b}[0mtrue \u{1b}[3mprofile_paths_resolved\u{1b}[0m\u{1b}[2m=\u{1b}[0mtrue\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m Service started as server \u{1b}[3mpeer_info\u{1b}[0m\u{1b}[2m=\u{1b}[0mSome(InitializeRequestParams { meta: None, protocol_version: ProtocolVersion(\"2025-11-25\"), capabilities: ClientCapabilities { experimental: None, extensions: None, roots: None, sampling: None, elicitation: None, extra: {} }, client_info: Implementation { name: \"test\", title: None, version: \"1\", description: None, icons: None, website_url: None } })\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[35mTRACE\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m new event \u{1b}[3mevt\u{1b}[0m\u{1b}[2m=\u{1b}[0mPeerMessage(Notification(JsonRpcNotification { jsonrpc: JsonRpcVersion2_0, notification: InitializedNotification(NotificationNoParam { method: InitializedNotificationMethod, extensions: Extensions }) }))\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[34mDEBUG\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m received notification \u{1b}[3mmethod\u{1b}[0m\u{1b}[2m=\u{1b}[0m\"notifications/initialized\"\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[35mTRACE\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m received notification payload \u{1b}[3mnotification\u{1b}[0m\u{1b}[2m=\u{1b}[0mInitializedNotification(NotificationNoParam { method: InitializedNotificationMethod, extensions: Extensions })\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[35mTRACE\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m new event \u{1b}[3mevt\u{1b}[0m\u{1b}[2m=\u{1b}[0mPeerMessage(Request(JsonRpcRequest { jsonrpc: JsonRpcVersion2_0, id: Number(1), request: CallToolRequest(Request { method: CallToolRequestMethod, params: CallToolRequestParams { meta: None, name: \"get_project\", arguments: Some({}), input_responses: None, request_state: None }, extensions: Extensions }) }))\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[34mDEBUG\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m received request \u{1b}[3mid\u{1b}[0m\u{1b}[2m=\u{1b}[0m1 \u{1b}[3mmethod\u{1b}[0m\u{1b}[2m=\u{1b}[0m\"tools/call\"\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[35mTRACE\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m received request payload \u{1b}[3mid\u{1b}[0m\u{1b}[2m=\u{1b}[0m1 \u{1b}[3mrequest\u{1b}[0m\u{1b}[2m=\u{1b}[0mCallToolRequest(Request { method: CallToolRequestMethod, params: CallToolRequestParams { meta: None, name: \"get_project\", arguments: Some({}), input_responses: None, request_state: None }, extensions: Extensions })\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::handler::server\u{1b}[0m\u{1b}[2m:\u{1b}[0m client initialized\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[34mDEBUG\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m response message \u{1b}[3mid\u{1b}[0m\u{1b}[2m=\u{1b}[0m1\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[35mTRACE\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m response message payload \u{1b}[3mid\u{1b}[0m\u{1b}[2m=\u{1b}[0m1 \u{1b}[3mresult\u{1b}[0m\u{1b}[2m=\u{1b}[0mCallToolResult(CallToolResult { result_type: None, content: [Text(TextContent { text: \"{\\n  \\\"id\\\": \\\"p1\\\",\\n  \\\"title\\\": \\\"Novel\\\",\\n  \\\"genre\\\": null,\\n  \\\"pov\\\": null,\\n  \\\"tense\\\": null,\\n  \\\"language\\\": \\\"ja\\\",\\n  \\\"style_guide\\\": null,\\n  \\\"ai_instructions\\\": null,\\n  \\\"created_at\\\": \\\"<TIME>\\\",\\n  \\\"updated_at\\\": \\\"<TIME>\\\"\\n}\", meta: None, annotations: None })], structured_content: None, is_error: Some(false), meta: None })\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[35mTRACE\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m new event \u{1b}[3mevt\u{1b}[0m\u{1b}[2m=\u{1b}[0mToSink(Response(JsonRpcResponse { jsonrpc: JsonRpcVersion2_0, id: Number(1), result: CallToolResult(CallToolResult { result_type: None, content: [Text(TextContent { text: \"{\\n  \\\"id\\\": \\\"p1\\\",\\n  \\\"title\\\": \\\"Novel\\\",\\n  \\\"genre\\\": null,\\n  \\\"pov\\\": null,\\n  \\\"tense\\\": null,\\n  \\\"language\\\": \\\"ja\\\",\\n  \\\"style_guide\\\": null,\\n  \\\"ai_instructions\\\": null,\\n  \\\"created_at\\\": \\\"<TIME>\\\",\\n  \\\"updated_at\\\": \\\"<TIME>\\\"\\n}\", meta: None, annotations: None })], structured_content: None, is_error: Some(false), meta: None }) }))\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m input stream terminated\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[35mTRACE\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m new event \u{1b}[3mevt\u{1b}[0m\u{1b}[2m=\u{1b}[0mQuit(Closed, 5s)\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m: \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m serve finished \u{1b}[3mquit_reason\u{1b}[0m\u{1b}[2m=\u{1b}[0mClosed\n\
        ")));
}

#[test]
fn entry_on_stderr_shows_only_the_start_line_with_trace_and_verbose() {
    let dir = Dir::new();
    seed(&dir.work(), false, true);
    let mut args = standard_args(&dir, &dir.work());
    args.push("--verbose".into());
    let mut cmd = command(&dir.0, &args, Some("1"));
    cmd.env("RUST_LOG", "trace");
    let (status, stderr, reply) = first_call(cmd);
    assert!(status.success());
    assert!(reply["result"].to_string().contains("Novel"), "{reply}");
    assert_eq!(stderr, "grimodex-mcp: started\n");
}

#[test]
fn entry_off_stderr_matches_baseline_when_the_work_is_absent() {
    let dir = Dir::new();
    let args = standard_args(&dir, &dir.work());
    let (status, stderr) = handshake_only(command(&dir.0, &args, None));
    assert_eq!(status.code(), Some(1));
    assert_eq!(
        normalize(&stderr, &dir),
        "Error: grimodex.db not found in workspace: <DIR>/work\n\
        "
    );
}

#[test]
fn entry_on_reports_the_absent_work_on_the_first_call() {
    let dir = Dir::new();
    let args = standard_args(&dir, &dir.work());
    let (status, stderr, reply) = first_call(command(&dir.0, &args, Some("1")));
    assert!(status.success());
    assert!(reply.get("error").is_some(), "{reply}");
    assert_eq!(
        sorted_lines(&stderr),
        sorted_lines("grimodex-mcp: started\ngrimodex-mcp: could not open the work\n")
    );
}

#[test]
fn entry_off_stderr_matches_baseline_after_a_panic() {
    let dir = Dir::new();
    seed(&dir.work(), false, true);
    let args = standard_args(&dir, &dir.work());
    let mut cmd = command(&dir.0, &args, None);
    cmd.env(PANIC, "1");
    let (status, stderr) = handshake_only(cmd);
    assert_eq!(status.code(), Some(101));
    assert!(
        !normalize(&stderr, &dir).contains("grimodex-mcp: "),
        "a fixed line reached the flag-off output: {stderr}"
    );
    assert_eq!(
        panic_block(&normalize(&stderr, &dir)),
        "thread 'main' (<TID>) panicked at crates/grimodex-mcp/src/lib.rs:<LOC>:\ntest panic\n"
    );
    assert!(
        normalize(&stderr, &dir).contains("Starting Grimodex MCP server"),
        "the start line is missing from the flag-off output: {stderr}"
    );
    assert!(
        normalize(&stderr, &dir).contains(
            "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n"
        ),
        "{stderr}"
    );
}

#[test]
fn entry_on_reports_a_panic_as_an_internal_failure() {
    let dir = Dir::new();
    seed(&dir.work(), false, true);
    let args = standard_args(&dir, &dir.work());
    let mut cmd = command(&dir.0, &args, Some("1"));
    cmd.env(PANIC, "1");
    let (status, stderr) = handshake_only(cmd);
    assert_eq!(status.code(), Some(101));
    assert_eq!(
        stderr,
        "grimodex-mcp: started\ngrimodex-mcp: internal failure\n"
    );
}

#[cfg(unix)]
#[test]
fn entry_off_stderr_matches_baseline_when_the_log_dir_fails() {
    let dir = Dir::new();
    seed(&dir.work(), false, true);
    let home = dir.0.join("home-is-a-file");
    std::fs::write(&home, b"not a directory").unwrap();
    let args = standard_args(&dir, &dir.work());
    let (status, stderr) = handshake_only(command(&home, &args, None));
    assert!(status.success());
    assert!(normalize(&stderr, &dir)
        .starts_with("grimodex-mcp: log dir setup failed (<OS>); file logging disabled\n"));
    assert_eq!(sorted_lines(&without_racy_lines(&normalize(&stderr, &dir))), sorted_lines(&without_racy_lines("grimodex-mcp: log dir setup failed (<OS>); file logging disabled\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[2mgrimodex_mcp\u{1b}[0m\u{1b}[2m:\u{1b}[0m Starting Grimodex MCP server \u{1b}[3mproject_id\u{1b}[0m\u{1b}[2m=\u{1b}[0mp1 \u{1b}[3mworkspace\u{1b}[0m\u{1b}[2m=\u{1b}[0m<DIR>/work \u{1b}[3mreadonly\u{1b}[0m\u{1b}[2m=\u{1b}[0mfalse \u{1b}[3mall_projects\u{1b}[0m\u{1b}[2m=\u{1b}[0mfalse \u{1b}[3msession_id\u{1b}[0m\u{1b}[2m=\u{1b}[0m<UUID> \u{1b}[3mknowledge_write\u{1b}[0m\u{1b}[2m=\u{1b}[0mtrue \u{1b}[3mprofile_paths_resolved\u{1b}[0m\u{1b}[2m=\u{1b}[0mtrue\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m\u{1b}[2m:\u{1b}[0m \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m Service started as server \u{1b}[3mpeer_info\u{1b}[0m\u{1b}[2m=\u{1b}[0mSome(InitializeRequestParams { meta: None, protocol_version: ProtocolVersion(\"2025-11-25\"), capabilities: ClientCapabilities { experimental: None, extensions: None, roots: None, sampling: None, elicitation: None, extra: {} }, client_info: Implementation { name: \"test\", title: None, version: \"1\", description: None, icons: None, website_url: None } })\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m\u{1b}[2m:\u{1b}[0m \u{1b}[2mrmcp::handler::server\u{1b}[0m\u{1b}[2m:\u{1b}[0m client initialized\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m\u{1b}[2m:\u{1b}[0m \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m input stream terminated\n\
        \u{1b}[2m<TIME>\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m \u{1b}[1mserve_inner\u{1b}[0m\u{1b}[2m:\u{1b}[0m \u{1b}[2mrmcp::service\u{1b}[0m\u{1b}[2m:\u{1b}[0m serve finished \u{1b}[3mquit_reason\u{1b}[0m\u{1b}[2m=\u{1b}[0mClosed\n\
        ")));
}

#[cfg(unix)]
#[test]
fn entry_on_replaces_the_log_dir_error_with_the_fixed_line() {
    let dir = Dir::new();
    seed(&dir.work(), false, true);
    let home = dir.0.join("home-is-a-file");
    std::fs::write(&home, b"not a directory").unwrap();
    let args = standard_args(&dir, &dir.work());
    let (status, stderr) = handshake_only(command(&home, &args, Some("1")));
    assert!(status.success());
    assert_eq!(
        stderr,
        "grimodex-mcp: log directory setup failed; file logging is off\ngrimodex-mcp: started\n"
    );
}

#[test]
fn entry_off_stderr_matches_baseline_for_an_invalid_command_line() {
    let dir = Dir::new();
    let args = vec!["--no-such-option".to_owned()];
    let (status, stderr) = handshake_only(command(&dir.0, &args, None));
    assert_eq!(status.code(), Some(2));
    assert_eq!(
        normalize(&stderr, &dir),
        "error: unexpected argument '--no-such-option' found\n\
        \n\
        Usage: grimodex-mcp [OPTIONS] --workspace <WORKSPACE>\n\
        \n\
        For more information, try '--help'.\n\
        "
    );
}

#[test]
fn entry_on_reports_an_invalid_command_line_with_the_fixed_line() {
    let dir = Dir::new();
    let args = vec!["--no-such-option".to_owned()];
    let (status, stderr) = handshake_only(command(&dir.0, &args, Some("1")));
    assert_eq!(status.code(), Some(2));
    assert_eq!(stderr, "grimodex-mcp: invalid command line\n");
}

#[test]
fn entry_off_stderr_matches_baseline_for_a_relative_profile_path() {
    let dir = Dir::new();
    seed(&dir.work(), false, true);
    let args = vec![
        "--workspace".to_owned(),
        dir.work().display().to_string(),
        "--profile-egress-file".to_owned(),
        "relative/profile-egress.json".to_owned(),
    ];
    let (status, stderr) = handshake_only(command(&dir.0, &args, None));
    assert_eq!(status.code(), Some(1));
    assert_eq!(
        normalize(&stderr, &dir),
        "Error: --profile-egress-file must be an absolute path\n\
        "
    );
}

#[test]
fn entry_on_reports_a_failed_start_without_the_error_display() {
    let dir = Dir::new();
    seed(&dir.work(), false, true);
    let args = vec![
        "--workspace".to_owned(),
        dir.work().display().to_string(),
        "--profile-egress-file".to_owned(),
        "relative/profile-egress.json".to_owned(),
    ];
    let (status, stderr) = handshake_only(command(&dir.0, &args, Some("1")));
    assert_eq!(status.code(), Some(1));
    assert_eq!(stderr, "grimodex-mcp: failed to start\n");
}

#[test]
fn entry_on_reports_read_only_only_after_the_work_opens() {
    let dir = Dir::new();
    seed(&dir.work(), true, true);
    let args = standard_args(&dir, &dir.work());
    let (status, stderr, reply) = first_call(command(&dir.0, &args, Some("1")));
    assert!(status.success());
    assert!(reply["result"].to_string().contains("Novel"), "{reply}");
    assert_eq!(
        sorted_lines(&stderr),
        sorted_lines("grimodex-mcp: started\ngrimodex-mcp: this work is open read-only\n")
    );
}

#[test]
fn entry_on_stays_silent_about_read_only_when_the_open_fails() {
    let dir = Dir::new();
    seed(&dir.work(), true, false);
    let args = standard_args(&dir, &dir.work());
    let (status, stderr, reply) = first_call(command(&dir.0, &args, Some("1")));
    assert!(status.success());
    assert!(reply.get("error").is_some(), "{reply}");
    assert_eq!(
        sorted_lines(&stderr),
        sorted_lines("grimodex-mcp: started\ngrimodex-mcp: could not open the work\n")
    );
}
