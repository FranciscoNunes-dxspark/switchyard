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
