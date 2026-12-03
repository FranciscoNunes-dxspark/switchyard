//! The bridge between Claude Code and the app: structured events instead of reading
//! the terminal.
//!
//! Each session's Claude gets hooks (in the settings file `pty` passes with
//! `--settings`) whose command is this same program started as `switchyard hook`.
//! That helper hands the hook's input to the running app over a loopback socket and
//! prints the app's answer, which is how the web view sees prompts, tool calls and
//! permission requests as they happen, and can answer them (allow, deny, block an edit).
//! A conductor session also gets an MCP server, `switchyard mcp`, whose tool calls
//! travel the same way.
//!
//! The wire protocol is one line each way: the helper sends
//! `{"token", "session", "kind": "hook"|"tool", "payload"}` and reads one reply line.
//! The backend only relays: the request goes to the web view as a `bridge-request`
//! event and the web view answers with the `bridge_reply` command, so the decisions
//! live in one place (and are tested there).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

/// The longest request line read from a helper.
const MAX_REQUEST: u64 = 4 * 1024 * 1024;
/// A hook holds Claude up while it waits, so the web view gets this long to answer.
const HOOK_WAIT: Duration = Duration::from_secs(4);
/// ...unless it just failed to answer one in that time (a frozen or suspended window):
/// until it answers again, hooks wait only this long, so every tool call of every
/// session isn't held up for seconds.
const HOOK_WAIT_STALLED: Duration = Duration::from_millis(250);
/// A permission request waits for a person (the inbox answers it). After this the
/// reply is empty and Claude falls back to its own dialog.
const PERMISSION_WAIT: Duration = Duration::from_secs(30 * 60);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// One request from a helper, as the web view receives it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub id: u64,
    /// The pty id of the session whose Claude sent it.
    pub session: u32,
    /// "hook" or "tool".
    pub kind: String,
    pub payload: Value,
}

struct Inner {
    port: u16,
    token: String,
    pending: Mutex<HashMap<u64, mpsc::Sender<String>>>,
    next: AtomicU64,
    /// The web view let a hook time out and hasn't answered anything since.
    stalled: AtomicBool,
}

/// The listening side, kept as managed state.
pub struct Bridge {
    inner: Arc<Inner>,
}

/// 32 hex characters nobody else can guess: the std hasher's keys come from the
/// operating system's random source.
fn random_token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    (0..2u8)
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(nanos);
            h.write_u32(std::process::id());
            h.write_u8(i);
            format!("{:016x}", h.finish())
        })
        .collect()
}

fn same_token(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

impl Bridge {
    /// Starts listening on a free loopback port. `emit` delivers each request to
    /// whoever answers it (the web view). If no port can be opened the bridge is simply
    /// off: helpers fail to connect and stay silent, and sessions run as before.
    pub fn start(emit: impl Fn(Request) + Send + Sync + 'static) -> Bridge {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).ok();
        let port = listener.as_ref().and_then(|l| l.local_addr().ok()).map_or(0, |a| a.port());
        let inner = Arc::new(Inner { port, token: random_token(), pending: Mutex::default(), next: AtomicU64::new(0), stalled: AtomicBool::new(false) });
        if let Some(listener) = listener {
            let inner = inner.clone();
            let emit = Arc::new(emit);
            std::thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    let (inner, emit) = (inner.clone(), emit.clone());
                    std::thread::spawn(move || serve(stream, &inner, &*emit));
                }
            });
        }
        Bridge { inner }
    }

    pub fn port(&self) -> u16 {
        self.inner.port
    }

    pub fn token(&self) -> &str {
        &self.inner.token
    }

    /// Hands the web view's answer to the helper waiting for request `id`.
    pub fn reply(&self, id: u64, reply: String) {
        // Any answer, even a late one, says the web view is awake.
        self.inner.stalled.store(false, Ordering::Relaxed);
        if let Some(tx) = lock(&self.inner.pending).remove(&id) {
            let _ = tx.send(reply);
        }
    }
}

/// One helper's connection: a request line in, a reply line out.
fn serve(stream: TcpStream, inner: &Inner, emit: &dyn Fn(Request)) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut line = String::new();
    let Ok(read_half) = stream.try_clone() else { return };
    if BufReader::new(read_half.take(MAX_REQUEST)).read_line(&mut line).is_err() {
        return;
    }
    let Ok(req) = serde_json::from_str::<Value>(&line) else { return };
    // Anything without the token is some other local program: no answer at all.
    if !req.get("token").and_then(Value::as_str).is_some_and(|t| same_token(t, &inner.token)) {
        return;
    }
    let kind = req.get("kind").and_then(Value::as_str).unwrap_or("");
    let payload = req.get("payload").cloned().unwrap_or(Value::Null);
    let wait = match kind {
        "hook" if payload.get("hook_event_name").and_then(Value::as_str) == Some("PermissionRequest") => PERMISSION_WAIT,
        "hook" if inner.stalled.load(Ordering::Relaxed) => HOOK_WAIT_STALLED,
        "hook" => HOOK_WAIT,
        "tool" => TOOL_WAIT,
        _ => return,
    };
    let session = req.get("session").and_then(Value::as_u64).unwrap_or(0) as u32;
    let id = inner.next.fetch_add(1, Ordering::Relaxed) + 1;
    // A tool call about to happen and a permission request can be answered, and a prompt
    // waits for its checkpoint. The rest (a tool finished, a turn ended) is news: passed
    // on, and Claude isn't kept waiting for a reply nobody will give.
    let event = payload.get("hook_event_name").and_then(Value::as_str).unwrap_or("");
    if kind == "hook" && !matches!(event, "PreToolUse" | "PermissionRequest" | "UserPromptSubmit") {
        emit(Request { id, session, kind: kind.to_string(), payload });
        let mut stream = stream;
        let _ = stream.write_all(b"\n");
        return;
    }
    let (tx, rx) = mpsc::channel();
    lock(&inner.pending).insert(id, tx);
    emit(Request { id, session, kind: kind.to_string(), payload });
    let reply = match rx.recv_timeout(wait) {
        Ok(reply) => reply,
        Err(_) => {
            if wait <= HOOK_WAIT {
                inner.stalled.store(true, Ordering::Relaxed);
            }
            String::new()
        }
    };
    lock(&inner.pending).remove(&id);
    let mut stream = stream;
    // The reply is one line whatever the web view sent.
    let _ = stream.write_all(reply.replace(['\n', '\r'], " ").as_bytes());
    let _ = stream.write_all(b"\n");
    let _ = stream.flush();
}

/// The web view's answer to a `bridge-request` event.
#[tauri::command]
pub fn bridge_reply(bridge: State<'_, Bridge>, id: u64, reply: String) {
    bridge.reply(id, reply);
}

// ---------- what Claude Code is told ----------

/// The shell command that runs this program as a helper. The path is quoted, and on
/// Windows written with forward slashes, which both cmd.exe and Git Bash accept.
pub(crate) fn helper_command(exe: &str, mode: &str) -> String {
    let exe = if cfg!(windows) { exe.replace('\\', "/") } else { exe.to_string() };
    format!("\"{}\" {mode}", exe.replace('"', "\\\""))
}

/// The hooks registered for every session: edits and shell commands before they run
/// (interlocking, the watchdog), permission requests (the inbox and its rules), and the
/// start and end of each turn (checkpoints, the prompt queue). A permission request may
/// wait for the user, so its hook has an hour; the others must be quick.
pub(crate) fn hook_settings(exe: &str) -> Value {
    let hook = |timeout: u32| json!([{ "type": "command", "command": helper_command(exe, "hook"), "timeout": timeout }]);
    json!({
        "PreToolUse": [{ "matcher": "Edit|Write|MultiEdit|NotebookEdit|Bash", "hooks": hook(10) }],
        "PermissionRequest": [{ "hooks": hook(3600) }],
        "UserPromptSubmit": [{ "hooks": hook(10) }],
        "PostToolUse": [{ "hooks": hook(10) }],
        "Stop": [{ "hooks": hook(10) }],
    })
}

/// The `--mcp-config` file that gives a conductor session Switchyard's tools.
pub(crate) fn mcp_config(exe: &str, port: u16, token: &str, session: u32) -> Value {
    json!({ "mcpServers": { "switchyard": {
        "command": exe,
        "args": ["mcp"],
        "env": {
            "SWITCHYARD_PORT": port.to_string(),
            "SWITCHYARD_TOKEN": token,
            "SWITCHYARD_SESSION": session.to_string(),
        },
    } } })
}

/// Writes a file only this user can read: these carry the bridge's token.
pub(crate) fn write_private(path: &Path, contents: &str) -> std::io::Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)?.write_all(contents.as_bytes())
}

// ---------- the helper ----------
// What Claude Code runs: `switchyard-hook hook|mcp`, a small program of its own so a
// hook costs a couple of milliseconds, not the time the app's libraries take to load.
// The same code is in this program too (`switchyard hook`), for when that file is missing.

#[path = "../hook/src/helper.rs"]
mod helper;
pub use helper::helper;
#[cfg(test)]
use helper::{mcp_handle, request};
use helper::TOOL_WAIT;

/// The helper program next to this one, if it's there.
pub(crate) fn helper_program(exe: &str) -> Option<String> {
    let name = if cfg!(windows) { "switchyard-hook.exe" } else { "switchyard-hook" };
    let path = Path::new(exe).parent()?.join(name);
    path.is_file().then(|| path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A bridge whose "web view" is the returned channel: the test answers requests.
    fn bridge() -> (Arc<Bridge>, mpsc::Receiver<Request>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        (Arc::new(Bridge::start(move |r| drop(lock(&tx).send(r)))), rx)
    }

    #[test]
    fn a_helper_request_reaches_the_web_view_and_gets_its_answer() {
        let (b, rx) = bridge();
        assert_ne!(b.port(), 0);
        assert_eq!(b.token().len(), 32);
        let answering = b.clone();
        let web_view = std::thread::spawn(move || {
            let r = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!((r.session, r.kind.as_str()), (7, "hook"));
            assert_eq!(r.payload["tool_name"], "Edit");
            answering.reply(r.id, "{\"ok\":\ntrue}".into());
            answering.reply(r.id + 100, "nobody is waiting for this".into());
        });
        let payload = json!({ "hook_event_name": "PreToolUse", "tool_name": "Edit" });
        let reply = request(b.port(), b.token(), 7, "hook", &payload, None);
        web_view.join().unwrap();
        // One line, whatever the answer contained.
        assert_eq!(reply.as_deref(), Some("{\"ok\": true}"));
    }

    #[test]
    fn the_wrong_token_gets_no_answer() {
        let (b, rx) = bridge();
        let reply = request(b.port(), "not-the-token", 1, "hook", &Value::Null, Some(Duration::from_secs(5)));
        assert_eq!(reply.as_deref(), Some(""), "closed without a reply");
        assert!(rx.try_recv().is_err(), "the web view never hears of it");
        // Nor an unknown kind of request.
        assert_eq!(request(b.port(), b.token(), 1, "other", &Value::Null, Some(Duration::from_secs(5))).as_deref(), Some(""));
        // And nothing is listening on a port that's closed.
        let free = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
        assert_eq!(request(free, b.token(), 1, "hook", &Value::Null, None), None);
    }

    #[test]
    fn hooks_wait_less_while_the_web_view_is_not_answering() {
        let (b, rx) = bridge();
        let payload = json!({ "hook_event_name": "PreToolUse", "tool_name": "Edit" });
        // As if one had just timed out.
        b.inner.stalled.store(true, Ordering::Relaxed);
        let t = std::time::Instant::now();
        assert_eq!(request(b.port(), b.token(), 1, "hook", &payload, None).as_deref(), Some(""));
        assert!(t.elapsed() < Duration::from_secs(2), "{:?}", t.elapsed());
        // A late answer shows it's awake again: the next hook gets the full wait.
        b.reply(rx.recv().unwrap().id, String::new());
        let answering = b.clone();
        let web_view = std::thread::spawn(move || {
            let r = rx.recv().unwrap();
            std::thread::sleep(HOOK_WAIT_STALLED * 3);
            answering.reply(r.id, "late but in time".into());
        });
        assert_eq!(request(b.port(), b.token(), 1, "hook", &payload, None).as_deref(), Some("late but in time"));
        web_view.join().unwrap();
    }

    #[test]
    fn an_unanswered_hook_gets_an_empty_reply_in_time() {
        let (b, _rx) = bridge();
        let t = std::time::Instant::now();
        let reply = request(b.port(), b.token(), 1, "hook", &json!({ "hook_event_name": "PreToolUse" }), None);
        let _ = _rx.try_recv();
        assert_eq!(reply.as_deref(), Some(""));
        assert!(t.elapsed() >= HOOK_WAIT && t.elapsed() < HOOK_WAIT + Duration::from_secs(3), "{:?}", t.elapsed());
        // News that can't be answered isn't waited for at all, even with nobody listening.
        for event in ["Stop", "PostToolUse"] {
            let t = std::time::Instant::now();
            assert_eq!(request(b.port(), b.token(), 1, "hook", &json!({ "hook_event_name": event }), None).as_deref(), Some(""));
            assert!(t.elapsed() < Duration::from_secs(1), "{event}: {:?}", t.elapsed());
            assert_eq!(_rx.recv_timeout(Duration::from_secs(1)).ok().and_then(|r| r.payload["hook_event_name"].as_str().map(String::from)).as_deref(), Some(event));
        }
    }

    #[test]
    fn a_permission_request_waits_for_the_user() {
        let (b, rx) = bridge();
        let answering = b.clone();
        std::thread::spawn(move || {
            let r = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            std::thread::sleep(HOOK_WAIT + Duration::from_millis(700)); // longer than any other hook may take
            answering.reply(r.id, "allowed".into());
        });
        let payload = json!({ "hook_event_name": "PermissionRequest", "tool_name": "Bash" });
        assert_eq!(request(b.port(), b.token(), 1, "hook", &payload, None).as_deref(), Some("allowed"));
    }

    #[test]
    fn the_mcp_server_speaks_json_rpc() {
        let no_app = |_: &str, _: &Value| None;
        let init = mcp_handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2024-11-05" } }), &no_app).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(init["result"]["serverInfo"]["name"], "switchyard");
        assert!(init["result"]["capabilities"]["tools"].is_object());
        assert!(mcp_handle(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }), &no_app).is_none());
        assert_eq!(mcp_handle(&json!({ "id": "p", "method": "ping" }), &no_app).unwrap()["result"], json!({}));
        let list = mcp_handle(&json!({ "id": 2, "method": "tools/list" }), &no_app).unwrap();
        let names: Vec<&str> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["list_sessions", "spawn_session", "send_prompt", "read_status", "read_diff"]);
        for t in list["result"]["tools"].as_array().unwrap() {
            assert_eq!(t["inputSchema"]["type"], "object", "{t}");
            assert!(t["description"].as_str().is_some_and(|d| !d.is_empty()));
        }
        assert_eq!(mcp_handle(&json!({ "id": 3, "method": "resources/list" }), &no_app).unwrap()["error"]["code"], -32601);

        // A tool call goes to the app; its answer comes back as the tool's text.
        let app = |name: &str, args: &Value| Some(json!({ "text": format!("{name} {}", args["session"]), "isError": false }).to_string());
        let call = json!({ "id": 4, "method": "tools/call", "params": { "name": "read_status", "arguments": { "session": 3 } } });
        let ok = mcp_handle(&call, &app).unwrap();
        assert_eq!(ok["result"]["content"][0]["text"], "read_status 3");
        assert_eq!(ok["result"]["isError"], false);
        let failed = mcp_handle(&call, &no_app).unwrap();
        assert_eq!((failed["result"]["isError"].clone(), failed["result"]["content"][0]["text"].clone()), (json!(true), json!("Switchyard didn't answer")));
    }

    #[test]
    fn a_tool_call_travels_the_bridge() {
        let (b, rx) = bridge();
        let answering = b.clone();
        std::thread::spawn(move || {
            let r = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!((r.kind.as_str(), r.payload["name"].as_str()), ("tool", Some("list_sessions")));
            answering.reply(r.id, json!({ "text": "1 session", "isError": false }).to_string());
        });
        let (port, token) = (b.port(), b.token().to_string());
        let call = move |name: &str, args: &Value| request(port, &token, 2, "tool", &json!({ "name": name, "arguments": args }), Some(Duration::from_secs(10)));
        let out = mcp_handle(&json!({ "id": 1, "method": "tools/call", "params": { "name": "list_sessions" } }), &call).unwrap();
        assert_eq!(out["result"]["content"][0]["text"], "1 session");
    }

    #[test]
    fn hooks_and_mcp_config_name_this_program() {
        let exe = if cfg!(windows) { "C:\\Program Files\\Switchyard\\switchyard.exe" } else { "/Applications/Switch yard.app/switchyard" };
        let hooks = hook_settings(exe);
        let cmd = hooks["PreToolUse"][0]["hooks"][0]["command"].as_str().unwrap();
        assert!(cmd.starts_with('"') && cmd.ends_with("\" hook") && !cmd.contains('\\'), "{cmd}");
        assert_eq!(hooks["PreToolUse"][0]["matcher"], "Edit|Write|MultiEdit|NotebookEdit|Bash");
        assert_eq!(hooks["PreToolUse"][0]["hooks"][0]["timeout"], 10);
        for event in ["PermissionRequest", "UserPromptSubmit", "Stop"] {
            assert!(hooks[event][0].get("matcher").is_none());
            assert_eq!(hooks[event][0]["hooks"][0]["type"], "command");
            assert_eq!(hooks[event][0]["hooks"][0]["command"], cmd);
            assert_eq!(hooks[event][0]["hooks"][0]["timeout"], if event == "PermissionRequest" { 3600 } else { 10 });
        }
        let mcp = mcp_config(exe, 4321, "tok", 9);
        let server = &mcp["mcpServers"]["switchyard"];
        assert_eq!((server["command"].as_str(), server["args"][0].as_str()), (Some(exe), Some("mcp")));
        assert_eq!(server["env"], json!({ "SWITCHYARD_PORT": "4321", "SWITCHYARD_TOKEN": "tok", "SWITCHYARD_SESSION": "9" }));
    }

    #[cfg(unix)]
    #[test]
    fn private_files_are_only_the_users() {
        use std::os::unix::fs::PermissionsExt;
        let path = std::env::temp_dir().join(format!("switchyard-private-test-{}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        write_private(&path, "secret").unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "secret");
        let _ = std::fs::remove_file(&path);
    }
}
