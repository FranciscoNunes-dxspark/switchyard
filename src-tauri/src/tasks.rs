//! Things the app runs for a session outside Claude: a project's setup script in a new
//! worktree and its check command (tests) after a turn, copying untracked files
//! (`.env`) into a worktree, and listing GitHub issues with `gh`.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Component, Path};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

/// How much of a script's output is kept: the end, where the failure is.
const MAX_OUTPUT: usize = 16 * 1024;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScriptResult {
    /// The exit code (`None` if it was killed).
    code: Option<i32>,
    /// The last 16 KB of what it printed (standard output and error together).
    output: String,
    timed_out: bool,
}

/// The command that runs `script` the way the user's terminal would: through their
/// login shell, so nvm, asdf and the like apply (as for `claude` itself).
fn shell_command(script: &str) -> Command {
    #[cfg(windows)]
    let cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("cmd.exe");
        c.args(["/D", "/C", script]).creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        c
    };
    #[cfg(not(windows))]
    let cmd = {
        use std::os::unix::process::CommandExt;
        let shell = std::env::var("SHELL").unwrap_or_else(|_| if cfg!(target_os = "macos") { "/bin/zsh".into() } else { "/bin/sh".into() });
        let mut c = Command::new(shell);
        // Its own process group, so a timeout can end everything it started.
        c.args(["-l", "-c", script]).process_group(0);
        c
    };
    cmd
}

/// Ends the script and everything it started.
fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).creation_flags(0x0800_0000).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").args(["-KILL", "--", &format!("-{pid}")]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

fn run(dir: &str, script: &str, env: &HashMap<String, String>, timeout: Duration) -> Result<ScriptResult, String> {
    let mut cmd = shell_command(script);
    cmd.current_dir(dir)
        .env("PATH", crate::pty::augmented_path())
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("couldn't run the script: {e}"))?;
    // Both streams into one buffer as they arrive, keeping only its end.
    let buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let mut readers = 0;
    let streams: [Option<Box<dyn Read + Send>>; 2] = [child.stdout.take().map(|s| Box::new(s) as _), child.stderr.take().map(|s| Box::new(s) as _)];
    for mut stream in streams.into_iter().flatten() {
        readers += 1;
        let (buf, done) = (buf.clone(), done_tx.clone());
        std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(n) = stream.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let mut b = buf.lock().unwrap_or_else(|e| e.into_inner());
                b.extend_from_slice(&chunk[..n]);
                if b.len() > MAX_OUTPUT * 4 {
                    let cut = b.len() - MAX_OUTPUT;
                    b.drain(..cut);
                }
            }
            let _ = done.send(());
        });
    }
    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() >= deadline => {
                timed_out = true;
                kill_tree(child.id());
                let _ = child.kill();
                break child.wait().ok();
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(format!("couldn't wait for the script: {e}")),
        }
    };
    // The rest of the output. Something the script left running in the background can
    // keep the pipes open; don't wait for that.
    for _ in 0..readers {
        if done_rx.recv_timeout(Duration::from_millis(500)).is_err() {
            break;
        }
    }
    let bytes = buf.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let tail = &bytes[bytes.len().saturating_sub(MAX_OUTPUT)..];
    Ok(ScriptResult {
        code: if timed_out { None } else { status.and_then(|s| s.code()) },
        output: String::from_utf8_lossy(tail).into_owned(),
        timed_out,
    })
}

/// Runs a shell script in `dir` with extra environment variables, for at most
/// `timeout_secs` (then it, and everything it started, is killed).
#[tauri::command]
pub async fn run_script(dir: String, script: String, env: HashMap<String, String>, timeout_secs: u64) -> Result<ScriptResult, String> {
    tauri::async_runtime::spawn_blocking(move || run(&dir, &script, &env, Duration::from_secs(timeout_secs.clamp(1, 24 * 3600))))
        .await
        .map_err(|e| e.to_string())?
}

/// Copies files a new worktree doesn't get from git (`.env` and the like) from the
/// main folder: each relative path that exists in `from` and not yet in `to`.
/// Returns the ones copied.
#[tauri::command]
pub async fn copy_files(from: String, to: String, paths: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut copied = Vec::new();
        for rel in paths {
            let p = Path::new(rel.trim());
            // Only paths inside the folders: nothing absolute, nothing climbing out.
            if rel.trim().is_empty() || !p.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir)) {
                continue;
            }
            let (src, dst) = (Path::new(&from).join(p), Path::new(&to).join(p));
            if !src.is_file() || dst.exists() {
                continue;
            }
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{rel}: {e}"))?;
            }
            std::fs::copy(&src, &dst).map_err(|e| format!("{rel}: {e}"))?;
            copied.push(rel);
        }
        Ok(copied)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    number: u64,
    title: String,
    url: String,
    body: String,
    labels: Vec<String>,
}

/// `gh issue list --json …` output as issues, with long bodies cut.
fn parse_issues(json: &[u8]) -> Result<Vec<Issue>, String> {
    let list: Vec<Value> = serde_json::from_slice(json).map_err(|e| format!("couldn't read gh's answer: {e}"))?;
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    Ok(list
        .iter()
        .filter_map(|v| {
            Some(Issue {
                number: v.get("number")?.as_u64()?,
                title: s(v, "title"),
                url: s(v, "url"),
                body: s(v, "body").chars().take(4000).collect(),
                labels: v.get("labels").and_then(Value::as_array).map(|l| l.iter().map(|x| s(x, "name")).filter(|n| !n.is_empty()).collect()).unwrap_or_default(),
            })
        })
        .collect())
}

/// The repository's open GitHub issues, through the `gh` command line tool.
#[tauri::command]
pub async fn gh_issues(dir: String) -> Result<Vec<Issue>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("gh");
        cmd.args(["issue", "list", "--state", "open", "--limit", "50", "--json", "number,title,url,body,labels"])
            .current_dir(&dir)
            .env("PATH", crate::pty::augmented_path())
            .env("GH_PROMPT_DISABLED", "1")
            .env("NO_COLOR", "1")
            .stdin(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let out = cmd.output().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "GitHub's command line tool (gh) isn't installed. Install it from cli.github.com and run `gh auth login`.".to_string()
            } else {
                format!("couldn't run gh: {e}")
            }
        })?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() { "gh couldn't list the issues.".into() } else { err });
        }
        parse_issues(&out.stdout)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn scripts_run_with_their_environment_and_report_how_they_ended() {
        let dir = std::env::temp_dir().to_string_lossy().into_owned();
        let env = HashMap::from([("PORT".to_string(), "3105".to_string())]);
        let r = run(&dir, "echo \"port $PORT\"; echo oops >&2; pwd; exit 3", &env, Duration::from_secs(20)).unwrap();
        assert_eq!((r.code, r.timed_out), (Some(3), false));
        assert!(r.output.contains("port 3105") && r.output.contains("oops"), "{}", r.output);
        assert!(r.output.contains(std::env::temp_dir().canonicalize().unwrap().file_name().unwrap().to_str().unwrap()), "{}", r.output);

        // Only the end of a long output is kept.
        let r = run(&dir, "i=0; while [ $i -lt 3000 ]; do echo \"line $i of many many many\"; i=$((i+1)); done; echo THE END", &HashMap::new(), Duration::from_secs(30)).unwrap();
        assert_eq!(r.code, Some(0));
        assert!(r.output.len() <= MAX_OUTPUT && r.output.trim_end().ends_with("THE END") && !r.output.contains("line 0 of"), "{} bytes", r.output.len());
    }

    #[cfg(unix)]
    #[test]
    fn a_script_that_runs_too_long_is_killed_with_its_children() {
        let dir = std::env::temp_dir().to_string_lossy().into_owned();
        let t = Instant::now();
        let r = run(&dir, "echo started; sleep 30 & sleep 30; echo never", &HashMap::new(), Duration::from_secs(1)).unwrap();
        assert!(r.timed_out && r.code.is_none());
        assert!(r.output.contains("started") && !r.output.contains("never"), "{}", r.output);
        assert!(t.elapsed() < Duration::from_secs(10), "took {:?}", t.elapsed());
        // A script that leaves something running doesn't hold up its own result.
        let t = Instant::now();
        let r = run(&dir, "sleep 20 & echo done", &HashMap::new(), Duration::from_secs(10)).unwrap();
        assert_eq!(r.code, Some(0));
        assert!(t.elapsed() < Duration::from_secs(5), "took {:?}", t.elapsed());
    }

    #[test]
    fn copies_only_missing_files_inside_the_folders() {
        let root = std::env::temp_dir().join(format!("switchyard-copy-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (from, to) = (root.join("from"), root.join("to"));
        std::fs::create_dir_all(from.join("config")).unwrap();
        std::fs::create_dir_all(&to).unwrap();
        std::fs::write(from.join(".env"), "A=1\n").unwrap();
        std::fs::write(from.join("config/local.json"), "{}").unwrap();
        std::fs::write(from.join("kept.txt"), "theirs\n").unwrap();
        std::fs::write(to.join("kept.txt"), "mine\n").unwrap();
        std::fs::write(root.join("secret"), "s").unwrap();
        let paths = [".env", "config/local.json", "kept.txt", "missing", "../secret", "", "config"].map(String::from).to_vec();
        let abs = root.join("secret").to_string_lossy().into_owned();
        let copied = tauri::async_runtime::block_on(copy_files(from.to_string_lossy().into(), to.to_string_lossy().into(), [paths, vec![abs]].concat())).unwrap();
        assert_eq!(copied, [".env", "config/local.json"]);
        assert_eq!(std::fs::read_to_string(to.join("config/local.json")).unwrap(), "{}");
        assert_eq!(std::fs::read_to_string(to.join("kept.txt")).unwrap(), "mine\n");
        assert!(!to.join("secret").exists() && !root.join("to/../secret2").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_ghs_issue_list() {
        let json = format!(
            r#"[{{"number":12,"title":"Crash on start","url":"https://github.com/o/r/issues/12","body":"{}","labels":[{{"name":"bug"}},{{"name":"p1"}}]}},{{"number":13,"title":"No body","url":"u","body":null,"labels":[]}},{{"title":"no number"}}]"#,
            "x".repeat(5000)
        );
        let issues = parse_issues(json.as_bytes()).unwrap();
        assert_eq!(issues.len(), 2);
        assert_eq!((issues[0].number, issues[0].title.as_str(), issues[0].body.len()), (12, "Crash on start", 4000));
        assert_eq!(issues[0].labels, ["bug", "p1"]);
        assert_eq!(issues[1], Issue { number: 13, title: "No body".into(), url: "u".into(), body: String::new(), labels: vec![] });
        assert!(parse_issues(b"not json").is_err());
    }
}
