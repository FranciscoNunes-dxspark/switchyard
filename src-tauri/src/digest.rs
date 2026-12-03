//! "While you were away": what a session's conversation did since a given moment,
//! read from the file Claude Code writes (`~/.claude/projects/<folder>/<id>.jsonl`).
//! No model is asked: the prompts, the tool calls, the files edited and Claude's own
//! last reply are all in that file.

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use crate::extras::{claude_dir, project_key, prompt_text};

#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Digest {
    /// Prompts typed since then.
    turns: u32,
    /// The latest five of them.
    prompts: Vec<String>,
    /// Tool calls; how many of them shell commands; how many tool calls failed.
    tools: u32,
    commands: u32,
    errors: u32,
    /// The files edited, in the order first touched (at most 30).
    edits: Vec<String>,
    /// Claude's latest reply (the main thread's, not a subagent's).
    last_message: Option<String>,
    /// What Claude said along the way (the main thread's text, the latest twelve, each
    /// cut short): what a written summary is made from.
    notes: Vec<String>,
    /// When the newest entry was written (0 when there's none).
    last_at_ms: u64,
}

/// Days since 1970-01-01 of a proleptic Gregorian date.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Milliseconds since 1970 of an ISO 8601 time as Claude Code writes them
/// ("2026-11-13T10:05:00.123Z"; an offset like "+01:00" is honoured too).
pub(crate) fn parse_iso_ms(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |from: usize, to: usize| s.get(from..to)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, sec) = (num(0, 4)?, num(5, 7)?, num(8, 10)?, num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || sec > 60 {
        return None;
    }
    let mut rest = &s[19..];
    let mut ms = 0i64;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits = frac.bytes().take_while(u8::is_ascii_digit).count();
        ms = format!("{:0<3}", &frac[..digits.min(3)]).parse().ok()?;
        rest = &frac[digits..];
    }
    let mut offset_min = 0i64;
    if let Some(sign) = rest.chars().next().filter(|c| *c == '+' || *c == '-') {
        let hh: i64 = rest.get(1..3)?.parse().ok()?;
        let mm: i64 = rest.get(rest.len().checked_sub(2)?..)?.parse().ok()?;
        offset_min = (hh * 60 + mm) * if sign == '-' { -1 } else { 1 };
    }
    let total = ((days_from_civil(y, mo, d) * 24 + h) * 60 + mi - offset_min) * 60_000 + sec * 1000 + ms;
    u64::try_from(total).ok()
}

/// The entry's time without parsing the whole line (most are large).
fn line_time(line: &str) -> Option<u64> {
    const KEY: &str = "\"timestamp\":\"";
    let at = line.find(KEY)? + KEY.len();
    let end = line[at..].find('"')? + at;
    parse_iso_ms(&line[at..end])
}

fn clip(s: &str, max: usize) -> String {
    let t = s.trim();
    if t.chars().count() <= max {
        return t.to_string();
    }
    let mut out: String = t.chars().take(max).collect();
    out.push('…');
    out
}

fn digest_of(path: &Path, since_ms: u64) -> Digest {
    let mut d = Digest::default();
    let Ok(file) = fs::File::open(path) else { return d };
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Some(at) = line_time(&line) else { continue };
        if at <= since_ms {
            continue;
        }
        let Ok(e) = serde_json::from_str::<Value>(&line) else { continue };
        d.last_at_ms = d.last_at_ms.max(at);
        if let Some(p) = prompt_text(&e) {
            d.turns += 1;
            d.prompts.push(clip(&p, 200));
            if d.prompts.len() > 5 {
                d.prompts.remove(0);
            }
        }
        let main_thread = e.get("isSidechain").and_then(Value::as_bool) != Some(true);
        let assistant = e.get("type").and_then(Value::as_str) == Some("assistant");
        let Some(Value::Array(blocks)) = e.get("message").and_then(|m| m.get("content")) else { continue };
        for b in blocks {
            match b.get("type").and_then(Value::as_str) {
                Some("tool_use") => {
                    d.tools += 1;
                    let name = b.get("name").and_then(Value::as_str).unwrap_or("");
                    if name == "Bash" {
                        d.commands += 1;
                    }
                    if matches!(name, "Edit" | "Write" | "MultiEdit" | "NotebookEdit") {
                        let input = b.get("input");
                        let file = input.and_then(|i| i.get("file_path").or_else(|| i.get("notebook_path"))).and_then(Value::as_str);
                        if let Some(f) = file.filter(|f| d.edits.len() < 30 && !d.edits.iter().any(|x| x == f)) {
                            d.edits.push(f.to_string());
                        }
                    }
                }
                Some("tool_result") if b.get("is_error").and_then(Value::as_bool) == Some(true) => d.errors += 1,
                Some("text") if assistant && main_thread => {
                    if let Some(t) = b.get("text").and_then(Value::as_str).filter(|t| !t.trim().is_empty()) {
                        d.last_message = Some(clip(t, 1500));
                        d.notes.push(clip(t, 600));
                        if d.notes.len() > 12 {
                            d.notes.remove(0);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    d
}

/// What conversation `id` in `cwd` did after `since_ms` (0: from its start).
#[tauri::command]
pub async fn conversation_digest(cwd: String, id: String, since_ms: u64) -> Digest {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Digest::default();
    }
    let Some(path) = claude_dir().map(|d| d.join("projects").join(project_key(&cwd)).join(format!("{id}.jsonl"))) else {
        return Digest::default();
    };
    tauri::async_runtime::spawn_blocking(move || digest_of(&path, since_ms)).await.unwrap_or_default()
}

/// Copies a conversation's transcript as a new conversation: everything before the
/// last prompt typed at or before `before_ms` (all of it when that's 0), under the id
/// `new_id`. Returns false when nothing came before that prompt.
fn fork_transcript(from: &Path, to: &Path, id: &str, new_id: &str, before_ms: u64) -> std::io::Result<bool> {
    let text = fs::read_to_string(from)?;
    let mut lines: Vec<&str> = text.lines().collect();
    let is_prompt = |line: &str| serde_json::from_str::<Value>(line).ok().is_some_and(|e| prompt_text(&e).is_some());
    if before_ms > 0 {
        // The checkpoint is taken as the prompt is sent, a moment before or after the
        // transcript's own entry for it.
        let near = lines.iter().rposition(|l| line_time(l).is_some_and(|t| t.abs_diff(before_ms) <= 3000) && is_prompt(l));
        // A checkpoint that wasn't a prompt's (a manual one, one from a rollback): whole
        // turns are kept, up to the next prompt, so no tool call is left without its result.
        let cut = near.or_else(|| lines.iter().position(|l| line_time(l).is_some_and(|t| t > before_ms) && is_prompt(l))).unwrap_or(lines.len());
        lines.truncate(cut);
        // What announced that prompt (its place in the queue) goes with it.
        while lines.last().is_some_and(|l| l.contains("\"type\":\"queue-operation\"") || l.contains("\"type\":\"last-prompt\"")) {
            lines.pop();
        }
    }
    if !lines.iter().any(|l| is_prompt(l)) {
        return Ok(false);
    }
    if let Some(dir) = to.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut out = lines.join("\n").replace(id, new_id);
    out.push('\n');
    fs::write(to, out)?;
    Ok(true)
}

fn is_conversation_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Gives the folder `to_cwd` (a new work tree) its own copy of conversation `id` of
/// `cwd`, as it was before the prompt sent at `before_ms`, under `new_id`: a session
/// started there with `--resume <new_id>` carries on from that point. False when
/// there's nothing to carry over.
#[tauri::command]
pub async fn conversation_fork(cwd: String, id: String, to_cwd: String, new_id: String, before_ms: u64) -> Result<bool, String> {
    if !is_conversation_id(&id) || !is_conversation_id(&new_id) {
        return Err("Not a conversation id.".into());
    }
    let projects = claude_dir().ok_or("Claude Code's folder wasn't found.")?.join("projects");
    let from = projects.join(project_key(&cwd)).join(format!("{id}.jsonl"));
    let to = projects.join(project_key(&to_cwd)).join(format!("{new_id}.jsonl"));
    tauri::async_runtime::spawn_blocking(move || fork_transcript(&from, &to, &id, &new_id, before_ms).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// Asks Claude (the small, fast model, with no tools and nothing saved) to write
/// `prompt`'s answer: the "while you were away" and standup summaries. It runs outside
/// any project, so no project's settings, hooks or MCP servers come into it.
#[tauri::command]
pub async fn claude_summary(binary: Option<String>, prompt: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = std::env::temp_dir().join("switchyard").join("summary");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let args: Vec<String> = ["-p", "--model", "haiku", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--", &prompt].map(String::from).to_vec();
        let (program, argv) = crate::pty::launch_spec(binary.as_deref(), &args);
        let mut cmd = std::process::Command::new(program);
        cmd.args(argv).current_dir(&dir).env("PATH", crate::pty::augmented_path()).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn().map_err(|e| format!("couldn't run claude: {e}"))?;
        let started = std::time::Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if started.elapsed() > std::time::Duration::from_secs(120) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("Claude took too long to answer.".into());
                }
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(50)),
                Err(e) => return Err(e.to_string()),
            }
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if out.status.success() && !text.is_empty() {
            Ok(text)
        } else {
            Err(format!("Claude didn't answer: {}", String::from_utf8_lossy(&out.stderr).trim().chars().take(300).collect::<String>()))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `BENCH_FILE=<a transcript> cargo test --release -- --ignored digest_speed --nocapture`
    #[test]
    #[ignore]
    fn digest_speed() {
        let Ok(f) = std::env::var("BENCH_FILE") else { return };
        for since in [0, u64::MAX / 2] {
            let t = std::time::Instant::now();
            let d = digest_of(Path::new(&f), since);
            println!("since {since}: {} ms, {} tool calls", t.elapsed().as_millis(), d.tools);
        }
    }

    #[test]
    fn forks_a_conversation_before_a_prompt() {
        let dir = std::env::temp_dir().join(format!("switchyard-fork-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let from = dir.join("old-id.jsonl");
        let lines = [
            r#"{"type":"queue-operation","timestamp":"2026-11-13T10:00:00Z","sessionId":"old-id","content":"first"}"#,
            r#"{"type":"user","timestamp":"2026-11-13T10:00:01Z","sessionId":"old-id","message":{"role":"user","content":"first"}}"#,
            r#"{"type":"assistant","timestamp":"2026-11-13T10:00:05Z","sessionId":"old-id","message":{"content":[{"type":"text","text":"done one"}]}}"#,
            r#"{"type":"cost-state","sessionId":"old-id"}"#,
            r#"{"type":"queue-operation","timestamp":"2026-11-13T10:05:00Z","sessionId":"old-id","content":"second"}"#,
            r#"{"type":"user","timestamp":"2026-11-13T10:05:01Z","sessionId":"old-id","message":{"role":"user","content":"second"}}"#,
            r#"{"type":"assistant","timestamp":"2026-11-13T10:05:09Z","sessionId":"old-id","message":{"content":[{"type":"text","text":"done two"}]}}"#,
        ];
        std::fs::write(&from, lines.join("\n")).unwrap();
        let to = dir.join("other").join("new-id.jsonl");
        // The checkpoint of the second prompt: taken a moment before its entry was written.
        let at = parse_iso_ms("2026-11-13T10:05:00.400Z").unwrap();
        assert!(fork_transcript(&from, &to, "old-id", "new-id", at).unwrap());
        let copy = std::fs::read_to_string(&to).unwrap();
        assert_eq!(copy.lines().count(), 4, "{copy}");
        assert!(copy.contains("done one") && !copy.contains("second") && !copy.contains("old-id") && copy.contains("\"sessionId\":\"new-id\""));
        // Everything, when no moment is given; nothing to carry over before the first prompt.
        assert!(fork_transcript(&from, &to, "old-id", "new-id", 0).unwrap());
        assert_eq!(std::fs::read_to_string(&to).unwrap().lines().count(), 7);
        let first = parse_iso_ms("2026-11-13T10:00:01Z").unwrap();
        assert!(!fork_transcript(&from, &dir.join("none.jsonl"), "old-id", "x", first).unwrap());
        assert!(!dir.join("none.jsonl").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_iso_times() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-11-13T10:05:00.123Z"), Some(1_794_564_300_123));
        assert_eq!(parse_iso_ms("2026-11-13T10:05:00Z"), Some(1_794_564_300_000));
        assert_eq!(parse_iso_ms("2026-11-13T11:05:00.5+01:00"), Some(1_794_564_300_500));
        assert_eq!(parse_iso_ms("2024-02-29T23:59:59.999999Z"), Some(1_709_251_199_999));
        assert_eq!(parse_iso_ms("yesterday"), None);
        assert_eq!(parse_iso_ms("2026-13-01T00:00:00Z"), None);
    }

    #[test]
    fn digests_what_happened_since() {
        let path = std::env::temp_dir().join(format!("switchyard-digest-{}.jsonl", std::process::id()));
        let long = "é".repeat(1600);
        let lines = [
            r#"{"type":"user","timestamp":"2026-11-13T10:00:00.000Z","message":{"content":"Fix the login bug"}}"#.to_string(),
            r#"{"type":"assistant","timestamp":"2026-11-13T10:00:05.000Z","message":{"content":[{"type":"text","text":"Looking."},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test"}}]}}"#.into(),
            r#"{"type":"user","timestamp":"2026-11-13T10:00:09.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"1 failed"}]}}"#.into(),
            // ---- "since" falls here ----
            r#"{"type":"user","timestamp":"2026-11-13T10:10:00.000Z","message":{"content":"Now   add a test\nfor it"}}"#.into(),
            r#"{"type":"user","isMeta":true,"timestamp":"2026-11-13T10:10:01.000Z","message":{"content":"<system-reminder>not typed</system-reminder>"}}"#.into(),
            r#"{"type":"assistant","timestamp":"2026-11-13T10:10:05.000Z","message":{"content":[{"type":"tool_use","id":"t2","name":"Edit","input":{"file_path":"/w/a/src/login.ts"}},{"type":"tool_use","id":"t3","name":"Write","input":{"file_path":"/w/a/test/login.test.ts"}},{"type":"tool_use","id":"t4","name":"Edit","input":{"file_path":"/w/a/src/login.ts"}}]}}"#.into(),
            r#"{"type":"user","timestamp":"2026-11-13T10:10:06.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t2","content":"ok"},{"type":"tool_result","tool_use_id":"t3","is_error":true,"content":"no"}]}}"#.into(),
            r#"{"type":"assistant","timestamp":"2026-11-13T10:10:08.000Z","message":{"content":[{"type":"tool_use","id":"t5","name":"Bash","input":{"command":"npm test"}}]}}"#.into(),
            format!(r#"{{"type":"assistant","timestamp":"2026-11-13T10:10:20.000Z","message":{{"content":[{{"type":"text","text":"Done: {long}"}}]}}}}"#),
            r#"{"type":"assistant","isSidechain":true,"timestamp":"2026-11-13T10:10:30.000Z","message":{"content":[{"type":"text","text":"a subagent's note"}]}}"#.into(),
            r#"{"type":"summary","summary":"no timestamp here"}"#.into(),
            "half a line still being wri".into(),
        ];
        fs::write(&path, lines.join("\n")).unwrap();

        let since = parse_iso_ms("2026-11-13T10:05:00Z").unwrap();
        let d = digest_of(&path, since);
        assert_eq!((d.turns, d.tools, d.commands, d.errors), (1, 4, 1, 1));
        assert_eq!(d.prompts, ["Now add a test for it"]);
        assert_eq!(d.edits, ["/w/a/src/login.ts", "/w/a/test/login.test.ts"]);
        let last = d.last_message.unwrap();
        assert!(last.starts_with("Done: é") && last.chars().count() == 1501 && last.ends_with('…'));
        assert_eq!(d.last_at_ms, parse_iso_ms("2026-11-13T10:10:30Z").unwrap());

        let all = digest_of(&path, 0);
        assert_eq!((all.turns, all.tools, all.commands, all.errors), (2, 5, 2, 2));
        assert_eq!(all.prompts, ["Fix the login bug", "Now add a test for it"]);
        // Nothing new since the last entry; and a missing file is just empty.
        assert_eq!(digest_of(&path, d.last_at_ms), Digest::default());
        let _ = fs::remove_file(&path);
        assert_eq!(digest_of(&path, 0), Digest::default());
    }
}
