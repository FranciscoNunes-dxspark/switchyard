//! The helper Claude Code runs for Switchyard: `hook` hands one hook event to the
//! running app and prints its answer; `mcp` is the conductor's MCP server, whose tool
//! calls go the same way. Built as its own small program (this crate) and also compiled
//! into the app (`src/bridge.rs` includes this file), which describes the protocol.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::{json, Value};

/// A conductor's tool call may start sessions or read diffs.
pub(crate) const TOOL_WAIT: Duration = Duration::from_secs(120);


/// Sends one request to the app and returns its reply line (without the newline).
/// `None` when the app can't be reached or closes without answering. Connecting gives
/// up after a second; the wait for the reply is as long as the app keeps the
/// connection open (it has its own limits), unless `read_timeout` is given.
pub(crate) fn request(port: u16, token: &str, session: u32, kind: &str, payload: &Value, read_timeout: Option<Duration>) -> Option<String> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(1)).ok()?;
    stream.set_read_timeout(read_timeout).ok()?;
    let line = json!({ "token": token, "session": session, "kind": kind, "payload": payload }).to_string();
    stream.write_all(line.as_bytes()).ok()?;
    stream.write_all(b"\n").ok()?;
    stream.flush().ok()?;
    let mut reply = String::new();
    BufReader::new(stream).read_line(&mut reply).ok()?;
    let reply = reply.trim_end_matches(['\n', '\r']).to_string();
    Some(reply)
}

/// Where the app is, from the environment `pty_spawn` gave Claude.
fn target() -> Option<(u16, String, u32)> {
    let port = std::env::var("SWITCHYARD_PORT").ok()?.parse().ok().filter(|&p| p != 0)?;
    let token = std::env::var("SWITCHYARD_TOKEN").ok()?;
    let session = std::env::var("SWITCHYARD_SESSION").ok()?.parse().ok()?;
    Some((port, token, session))
}

/// Runs as a helper instead of the app; returns the exit code. A hook always
/// succeeds and stays silent when anything goes wrong: it must never break Claude.
pub fn helper(mode: &str) -> i32 {
    match mode {
        "hook" => {
            let mut input = String::new();
            let _ = std::io::stdin().read_to_string(&mut input);
            let payload = serde_json::from_str::<Value>(&input).unwrap_or(Value::Null);
            if let Some((port, token, session)) = target() {
                if let Some(reply) = request(port, &token, session, "hook", &payload, None).filter(|r| !r.trim().is_empty()) {
                    println!("{reply}");
                }
            }
            0
        }
        "mcp" => {
            let call = |name: &str, args: &Value| {
                let (port, token, session) = target()?;
                let payload = json!({ "name": name, "arguments": args });
                request(port, &token, session, "tool", &payload, Some(TOOL_WAIT + Duration::from_secs(5)))
            };
            let stdin = std::io::stdin();
            let mut out = std::io::stdout();
            for line in stdin.lock().lines().map_while(Result::ok) {
                let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                if let Some(reply) = mcp_handle(&msg, &call) {
                    if writeln!(out, "{reply}").and_then(|_| out.flush()).is_err() {
                        break;
                    }
                }
            }
            0
        }
        _ => 2,
    }
}

/// The tools a conductor session gets.
fn mcp_tools() -> Value {
    let session = json!({ "type": "integer", "description": "The session's id, from list_sessions." });
    json!([
        {
            "name": "list_sessions",
            "description": "List the Claude Code sessions open in Switchyard with their id, name, folder, branch, status and to-do progress.",
            "inputSchema": { "type": "object", "properties": {} },
        },
        {
            "name": "spawn_session",
            "description": "Start a new Claude Code session in Switchyard (optionally in its own git worktree) and give it its first prompt. The user sees it as a tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "A short name for the session's tab." },
                    "prompt": { "type": "string", "description": "The session's first prompt: everything it needs to know." },
                    "cwd": { "type": "string", "description": "The folder to run in. Defaults to this session's project folder." },
                    "worktree": { "type": "boolean", "description": "Run in a new git worktree and branch, so its edits don't touch other sessions' files." },
                    "model": { "type": "string", "description": "The model to use (e.g. sonnet, opus). Defaults to the project's usual one." },
                },
                "required": ["name", "prompt"],
            },
        },
        {
            "name": "send_prompt",
            "description": "Send a prompt to another session. It is queued and delivered when that session is ready.",
            "inputSchema": {
                "type": "object",
                "properties": { "session": session, "prompt": { "type": "string" } },
                "required": ["session", "prompt"],
            },
        },
        {
            "name": "read_status",
            "description": "A session's status, current task, to-do list and its latest reply.",
            "inputSchema": { "type": "object", "properties": { "session": session }, "required": ["session"] },
        },
        {
            "name": "read_diff",
            "description": "The files a session has changed and the diff (truncated).",
            "inputSchema": { "type": "object", "properties": { "session": session }, "required": ["session"] },
        },
    ])
}

/// Answers one JSON-RPC message of the MCP server; `None` for notifications.
/// `call` forwards a tool call to the app and returns its reply line.
pub(crate) fn mcp_handle(msg: &Value, call: &dyn Fn(&str, &Value) -> Option<String>) -> Option<Value> {
    let id = msg.get("id").filter(|v| !v.is_null())?.clone();
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let result = match msg.get("method").and_then(Value::as_str).unwrap_or("") {
        "initialize" => json!({
            "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or("2025-06-18"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "switchyard", "version": env!("CARGO_PKG_VERSION") },
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": mcp_tools() }),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let reply = call(name, &args).and_then(|r| serde_json::from_str::<Value>(&r).ok());
            match reply.as_ref().and_then(|r| r.get("text")).and_then(Value::as_str) {
                Some(text) => json!({
                    "content": [{ "type": "text", "text": text }],
                    "isError": reply.as_ref().and_then(|r| r.get("isError")).and_then(Value::as_bool).unwrap_or(false),
                }),
                None => json!({ "content": [{ "type": "text", "text": "Switchyard didn't answer" }], "isError": true }),
            }
        }
        method => {
            return Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Method not found: {method}") } }));
        }
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}
