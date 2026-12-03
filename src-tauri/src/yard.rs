//! Git for running sessions side by side: checkpoints of a session's files at each
//! prompt (and rolling back to one), forecasting merge conflicts between sessions,
//! landing a worktree's branch, and creating and removing worktrees.
//!
//! The building block is a *snapshot*: a commit object holding the working tree as it
//! is right now (tracked and untracked files, minus ignored ones), made with a
//! temporary index so the real index, HEAD and the files themselves are never touched.
//! A checkpoint is a snapshot kept under `refs/switchyard/<key>/<number>`.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;

use crate::git::{git, git_command, numstat_counts, repo_root, run_git, truncate_diff, Change, WorktreeInfo};

/// How many checkpoints a session keeps.
const KEEP: usize = 60;

fn text(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).trim().to_string()
}

/// A commit id as git prints it, and nothing that could be read as an option.
fn is_sha(s: &str) -> bool {
    (4..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn check_sha(s: &str) -> Result<(), String> {
    if is_sha(s) { Ok(()) } else { Err("That isn't a checkpoint.".into()) }
}

fn check_key(key: &str) -> Result<(), String> {
    let ok = (1..=80).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if ok { Ok(()) } else { Err("Invalid checkpoint key.".into()) }
}

fn check_worktree_name(name: &str) -> Result<(), String> {
    let ok = (1..=60).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && !name.starts_with(['-', '.']);
    if ok { Ok(()) } else { Err("Use letters, digits, '.', '_' or '-' for the worktree name.".into()) }
}

/// A branch or commit name that can't be mistaken for an option.
fn check_rev(rev: &str) -> Result<(), String> {
    if rev.is_empty() || rev.starts_with('-') || rev.contains(char::is_whitespace) { Err(format!("Invalid branch name: {rev:?}")) } else { Ok(()) }
}

/// A path inside `dir`: relative, and never climbing out of it.
fn inside(dir: &str, path: &str) -> Result<PathBuf, String> {
    let p = Path::new(path);
    if path.is_empty() || p.is_absolute() || p.components().any(|c| !matches!(c, std::path::Component::Normal(_) | std::path::Component::CurDir)) {
        return Err(format!("Not a path in this folder: {path}"));
    }
    Ok(Path::new(dir).join(p))
}

/// Runs git with `input` on its standard input.
fn git_stdin(dir: &str, args: &[&str], input: &[u8]) -> Result<Vec<u8>, String> {
    let mut cmd = git_command(dir, args);
    cmd.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("couldn't run git: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input);
    }
    let out = child.wait_with_output().map_err(|e| format!("couldn't run git: {e}"))?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(text(out.stderr))
    }
}

/// The commit `rev` names, if it exists.
fn resolve(dir: &str, rev: &str) -> Option<String> {
    git(dir, &["rev-parse", "--verify", "-q", &format!("{rev}^{{commit}}")]).ok().map(text).filter(|s| !s.is_empty())
}

/// The top folder of the work tree `dir` is in.
fn toplevel(dir: &str) -> Result<String, String> {
    git(dir, &["rev-parse", "--show-toplevel"]).map(text)
}

/// Untracked files bigger than this are left out of snapshots: reading one takes
/// seconds and a copy of it would land in `.git`.
const BIG_FILE: u64 = if cfg!(test) { 64 * 1024 } else { 50 * 1024 * 1024 };
/// At most this many are named to git as exceptions.
const BIG_FILES_MAX: usize = 100;

/// One snapshot at a time per work tree: they share its snapshot index.
fn snapshot_lock(index: &Path) -> std::sync::Arc<Mutex<()>> {
    static LOCKS: Mutex<Option<HashMap<PathBuf, std::sync::Arc<Mutex<()>>>>> = Mutex::new(None);
    let mut locks = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    locks.get_or_insert_with(HashMap::new).entry(index.to_path_buf()).or_default().clone()
}

/// A commit of the working tree as it is now. Its parent is HEAD (when there is one),
/// so a diff against HEAD shows the uncommitted changes. Other sessions' worktrees,
/// which Claude Code keeps inside the repository under `.claude/worktrees`, are left
/// out: to git they'd look like embedded repositories.
///
/// The index used is the snapshots' own, kept in the git folder between calls
/// (`switchyard-index`, first copied from the real one). git then re-reads only the
/// files whose size or time changed since the last snapshot, untracked ones included:
/// with a copy of the real index every untracked file was read again each time.
///
/// `fixed` gives the commit a constant date, so the same files give the same commit:
/// for snapshots made over and over just to compare (the forecast).
fn snapshot_commit(dir: &str, message: &str, fixed: bool) -> Result<String, String> {
    let git_path = |name: &str| -> Result<PathBuf, String> {
        let p = text(git(dir, &["rev-parse", "--git-path", name])?);
        Ok(if Path::new(&p).is_absolute() { PathBuf::from(p) } else { Path::new(dir).join(p) })
    };
    let kept = git_path("switchyard-index")?;
    let lock = snapshot_lock(&kept);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let top = toplevel(dir)?;
    let with_index = |args: &[&str]| {
        let mut cmd = git_command(&top, args);
        cmd.env("GIT_INDEX_FILE", &kept);
        run_git(cmd)
    };
    let add = || -> Result<(), String> {
        if !kept.is_file() {
            let index = git_path("index")?;
            if index.is_file() {
                std::fs::copy(&index, &kept).map_err(|e| e.to_string())?;
            }
        }
        // Files not in a snapshot yet, which are about to be read in full.
        let fresh = with_index(&["ls-files", "-o", "--exclude-standard", "-z"])?;
        let mut args: Vec<String> = ["add", "-A", "--", ":/"].map(String::from).to_vec();
        // Naming a path that's ignored anyway makes `git add` refuse the lot, and many
        // projects ignore `.claude`: the exception is only spelled out where it's needed.
        if git(&top, &["check-ignore", "-q", ".claude/worktrees"]).is_err() {
            args.push(":(top,exclude).claude/worktrees".into());
        }
        args.extend(
            fresh
                .split(|&b| b == 0)
                .filter(|r| !r.is_empty())
                .filter_map(|r| std::str::from_utf8(r).ok())
                .filter(|rel| std::fs::metadata(Path::new(&top).join(rel)).is_ok_and(|m| m.len() > BIG_FILE))
                .take(BIG_FILES_MAX)
                .map(|rel| format!(":(top,exclude,literal){rel}")),
        );
        with_index(&args.iter().map(String::as_str).collect::<Vec<_>>()).map(|_| ())
    };
    if add().is_err() {
        // A damaged index, or a lock left by a run that was killed: start over once.
        let _ = std::fs::remove_file(&kept);
        let _ = std::fs::remove_file(kept.with_extension("lock"));
        add()?;
    }
    let tree = text(with_index(&["write-tree"])?);
    let parent = resolve(dir, "HEAD");
    let mut args = vec!["commit-tree", tree.as_str(), "-m", message];
    if let Some(p) = &parent {
        args.extend(["-p", p.as_str()]);
    }
    let mut cmd = git_command(dir, &args);
    // A fixed identity: this works where no user.name is configured.
    for who in ["AUTHOR", "COMMITTER"] {
        cmd.env(format!("GIT_{who}_NAME"), "Switchyard").env(format!("GIT_{who}_EMAIL"), "switchyard@localhost");
        if fixed {
            cmd.env(format!("GIT_{who}_DATE"), "1700000000 +0000");
        }
    }
    run_git(cmd).map(text)
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stored {
    sha: String,
    seq: u32,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    sha: String,
    seq: u32,
    label: String,
    at_ms: u64,
}

fn checkpoints(dir: &str, key: &str) -> Result<Vec<Checkpoint>, String> {
    let prefix = format!("refs/switchyard/{key}/");
    let out = git(dir, &["for-each-ref", "--sort=-refname", "--format=%(objectname)%00%(refname)%00%(committerdate:unix)%00%(contents:subject)", &prefix])?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .filter_map(|line| {
            let mut f = line.split('\0');
            let (sha, name, at, label) = (f.next()?, f.next()?, f.next()?, f.next().unwrap_or(""));
            Some(Checkpoint {
                sha: sha.to_string(),
                seq: name.strip_prefix(&prefix)?.parse().ok()?,
                label: label.to_string(),
                at_ms: at.trim().parse::<u64>().unwrap_or(0) * 1000,
            })
        })
        .collect())
}

fn store_snapshot(dir: &str, key: &str, label: &str) -> Result<Stored, String> {
    check_key(key)?;
    let label: String = label.lines().next().unwrap_or("").trim().chars().take(200).collect();
    let sha = snapshot_commit(dir, if label.is_empty() { "Checkpoint" } else { &label }, false)?;
    let existing = checkpoints(dir, key)?;
    let seq = existing.first().map_or(0, |c| c.seq) + 1;
    git(dir, &["update-ref", &format!("refs/switchyard/{key}/{seq:06}"), &sha])?;
    // The newest KEEP stay (this one included).
    for old in existing.iter().skip(KEEP - 1) {
        let _ = git(dir, &["update-ref", "-d", &format!("refs/switchyard/{key}/{:06}", old.seq)]);
    }
    Ok(Stored { sha, seq })
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Keeps a checkpoint of `dir`'s files as they are now, under `key` (a session's
/// conversation), labelled with what's about to happen (the prompt).
#[tauri::command]
pub async fn git_snapshot(dir: String, key: String, label: String) -> Result<Stored, String> {
    blocking(move || store_snapshot(&dir, &key, &label)).await
}

/// Forgets every checkpoint kept under `key`: its session was closed for good.
#[tauri::command]
pub async fn git_drop_checkpoints(dir: String, key: String) -> Result<(), String> {
    blocking(move || {
        check_key(&key)?;
        for c in checkpoints(&dir, &key)? {
            let _ = git(&dir, &["update-ref", "-d", &format!("refs/switchyard/{key}/{:06}", c.seq)]);
        }
        Ok(())
    })
    .await
}

/// The checkpoints kept under `key`, newest first.
#[tauri::command]
pub async fn git_checkpoints(dir: String, key: String) -> Result<Vec<Checkpoint>, String> {
    blocking(move || {
        check_key(&key)?;
        checkpoints(&dir, &key)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesSince {
    /// A snapshot of the files as they are now, to diff against.
    head: String,
    files: Vec<Change>,
}

fn changes_between(dir: &str, from: &str, to: &str) -> Result<Vec<Change>, String> {
    let names = git(dir, &["diff", "--name-status", "-z", "-M", from, to])?;
    let counts = numstat_counts(&git(dir, &["diff", "--numstat", "-z", "-M", from, to])?);
    let mut files = Vec::new();
    let mut recs = names.split(|&b| b == 0);
    while let Some(code) = recs.next() {
        if code.is_empty() {
            continue;
        }
        let letter = code[0] as char;
        if letter == 'R' || letter == 'C' {
            recs.next(); // the original path comes first
        }
        let Some(path) = recs.next().map(|p| String::from_utf8_lossy(p).into_owned()) else { break };
        let (added, removed) = counts.get(&path).copied().unwrap_or((None, None));
        files.push(Change { binary: added.is_none() && removed.is_none(), path, status: format!("{letter} "), added, removed });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

/// What changed in `dir` since the checkpoint `sha`.
#[tauri::command]
pub async fn git_changes_since(dir: String, sha: String) -> Result<ChangesSince, String> {
    blocking(move || {
        check_sha(&sha)?;
        let head = snapshot_commit(&dir, "now", true)?;
        let files = changes_between(&dir, &sha, &head)?;
        Ok(ChangesSince { head, files })
    })
    .await
}

/// The diff of one file between two snapshots.
#[tauri::command]
pub async fn git_diff_since(dir: String, from: String, to: String, path: String) -> Result<String, String> {
    blocking(move || {
        check_sha(&from)?;
        check_sha(&to)?;
        // Paths from `git_changes_since` are relative to the repository's top folder.
        let bytes = git(&dir, &["diff", "-M", &from, &to, "--", &format!(":(top,literal){path}")])?;
        Ok(truncate_diff(String::from_utf8_lossy(&bytes).into_owned()))
    })
    .await
}

fn rollback(dir: &str, key: &str, sha: &str) -> Result<Stored, String> {
    check_sha(sha)?;
    let target = resolve(dir, sha).ok_or("That checkpoint no longer exists.")?;
    // First keep what's there now, so rolling back can itself be undone.
    let before = store_snapshot(dir, key, "Before rolling back")?;
    let top = PathBuf::from(toplevel(dir)?);
    // Files that didn't exist at the checkpoint go...
    let added = git(dir, &["diff", "--name-only", "-z", "--diff-filter=A", "--no-renames", &target, &before.sha])?;
    for rec in added.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        let _ = std::fs::remove_file(top.join(String::from_utf8_lossy(rec).as_ref()));
    }
    // ...and every file it had comes back as it was. Only the files change: HEAD, the
    // branch and the index stay where they are.
    let changed = git(dir, &["diff", "--name-only", "-z", "--diff-filter=d", "--no-renames", &before.sha, &target])?;
    if !changed.is_empty() {
        git_stdin(dir, &["restore", &format!("--source={target}"), "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], &top_pathspecs(&changed))?;
    }
    Ok(before)
}

/// NUL-separated paths (relative to the top folder) as pathspecs that mean exactly
/// those files wherever git is run from.
fn top_pathspecs(paths: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    for rec in paths.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        out.extend_from_slice(b":(top,literal)");
        out.extend_from_slice(rec);
        out.push(0);
    }
    out
}

/// Puts `dir`'s files back as they were at the checkpoint `sha`. The state before is
/// kept as a new checkpoint (returned), so this can be undone the same way.
#[tauri::command]
pub async fn git_rollback(dir: String, key: String, sha: String) -> Result<Stored, String> {
    blocking(move || rollback(&dir, &key, &sha)).await
}

/// Undoes one hunk of the working tree's changes: `patch` is the file's diff header
/// and that hunk, as shown in the changes panel.
#[tauri::command]
pub async fn git_revert_hunk(dir: String, patch: String) -> Result<(), String> {
    blocking(move || {
        let patch = if patch.ends_with('\n') { patch } else { patch + "\n" };
        // From the top folder: run from a subfolder, git skips files outside it without a word.
        git_stdin(&toplevel(&dir)?, &["apply", "-R", "--whitespace=nowarn", "-"], patch.as_bytes()).map(|_| ())
    })
    .await
}

/// Throws away the changes to one file: back to HEAD's version, or gone if it's new.
/// `path` is as the changes panel lists it: relative to the repository's top folder,
/// which isn't `dir` when the session runs in a subfolder.
#[tauri::command]
pub async fn git_discard_file(dir: String, path: String, untracked: bool) -> Result<(), String> {
    blocking(move || {
        let dir = toplevel(&dir)?;
        let full = inside(&dir, &path)?;
        if untracked {
            return std::fs::remove_file(&full).map_err(|e| e.to_string());
        }
        if git(&dir, &["checkout", "-q", "HEAD", "--", &path]).is_ok() {
            return Ok(());
        }
        // Not in HEAD: a file added since. Out of the index, and off the disk.
        git(&dir, &["rm", "-q", "-f", "--", &path]).map(|_| ())
    })
    .await
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    /// Indices into the folders given.
    a: usize,
    b: usize,
    files: Vec<String>,
}

/// Which of these sessions' folders would conflict if their work were merged now:
/// every pair of different work trees of one repository is merged in memory (uncommitted
/// changes included). Pairs that can't be checked (not a repository, an old git) are
/// left out.
#[tauri::command]
pub async fn git_forecast(dirs: Vec<String>) -> Vec<Conflict> {
    tauri::async_runtime::spawn_blocking(move || forecast(&dirs)).await.unwrap_or_default()
}

fn forecast(dirs: &[String]) -> Vec<Conflict> {
    struct Tree {
        common: PathBuf,
        top: String,
        /// Made only when another work tree of the same repository is in the list.
        snapshot: Option<String>,
    }
    let mut trees: Vec<Option<Tree>> = dirs
        .iter()
        .map(|dir| {
            let common = text(git(dir, &["rev-parse", "--git-common-dir"]).ok()?);
            let common = Path::new(dir).join(common); // absolute stays absolute
            Some(Tree { common: common.canonicalize().unwrap_or(common), top: toplevel(dir).ok()?, snapshot: None })
        })
        .collect();
    let pairs: Vec<(usize, usize)> = (0..dirs.len())
        .flat_map(|a| (a + 1..dirs.len()).map(move |b| (a, b)))
        .filter(|&(a, b)| matches!((&trees[a], &trees[b]), (Some(x), Some(y)) if x.common == y.common && x.top != y.top))
        .collect();
    let mut out = Vec::new();
    for (a, b) in pairs {
        for i in [a, b] {
            if let Some(t) = trees[i].as_mut().filter(|t| t.snapshot.is_none()) {
                t.snapshot = snapshot_commit(&dirs[i], "forecast", true).ok();
            }
        }
        let (Some(x), Some(y)) = (trees[a].as_ref().and_then(|t| t.snapshot.clone()), trees[b].as_ref().and_then(|t| t.snapshot.clone())) else { continue };
        // The forecast runs every minute and mostly nothing has changed: the same two
        // snapshots merge the same way.
        /// Two snapshots, and the files that conflict between them.
        type Merges = HashMap<(String, String), Vec<String>>;
        static SEEN: Mutex<Option<Merges>> = Mutex::new(None);
        let known = SEEN.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).get(&(x.clone(), y.clone())).cloned();
        let files = match known {
            Some(files) => files,
            None => {
                let Ok(res) = git_command(&dirs[a], &["merge-tree", "--write-tree", "--name-only", "--no-messages", &x, &y]).output() else { continue };
                // 0: merges cleanly; 1: conflicts, named after the first line (the tree's id).
                let files: Vec<String> = match res.status.code() {
                    Some(0) => Vec::new(),
                    Some(1) => String::from_utf8_lossy(&res.stdout).lines().skip(1).map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect(),
                    _ => continue,
                };
                let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
                let seen = seen.get_or_insert_with(HashMap::new);
                if seen.len() >= 64 {
                    seen.clear();
                }
                seen.insert((x, y), files.clone());
                files
            }
        };
        if !files.is_empty() {
            out.push(Conflict { a, b, files });
        }
    }
    out
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LandInfo {
    /// The branch checked out in this folder (`None` when detached).
    branch: Option<String>,
    /// The repository's main work tree, where the branch would land.
    root: String,
    /// The branch checked out there.
    target: Option<String>,
    /// No uncommitted changes in this folder.
    clean: bool,
    /// Commits the branch has that the target doesn't, and the other way round.
    ahead: u32,
    behind: u32,
}

/// The main work tree's folder and the branch checked out in it.
fn main_worktree(dir: &str) -> Result<(String, Option<String>), String> {
    let list = String::from_utf8_lossy(&git(dir, &["worktree", "list", "--porcelain"])?).into_owned();
    let mut root = None;
    let mut branch = None;
    for line in list.lines() {
        if line.is_empty() {
            break; // only the first entry: the main work tree
        }
        if let Some(p) = line.strip_prefix("worktree ") {
            root = Some(p.to_string());
        } else if let Some(b) = line.strip_prefix("branch ") {
            branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b).to_string());
        }
    }
    Ok((root.ok_or("This folder isn't in a git repository.")?, branch))
}

fn current_branch(dir: &str) -> Option<String> {
    git(dir, &["rev-parse", "--abbrev-ref", "HEAD"]).ok().map(text).filter(|b| !b.is_empty() && b != "HEAD")
}

/// What landing this folder's branch would involve.
#[tauri::command]
pub async fn git_land_info(dir: String) -> Result<LandInfo, String> {
    blocking(move || {
        let (root, target) = main_worktree(&dir)?;
        let branch = current_branch(&dir);
        let clean = git(&dir, &["status", "--porcelain"])?.trim_ascii().is_empty();
        let (mut ahead, mut behind) = (0, 0);
        if let (Some(b), Some(t)) = (&branch, &target) {
            if let Ok(counts) = git(&dir, &["rev-list", "--left-right", "--count", &format!("{t}...{b}")]) {
                let counts = text(counts);
                let mut n = counts.split_whitespace().map(|v| v.parse().unwrap_or(0));
                behind = n.next().unwrap_or(0);
                ahead = n.next().unwrap_or(0);
            }
        }
        Ok(LandInfo { branch, root, target, clean, ahead, behind })
    })
    .await
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Rebase {
    ok: bool,
    /// The files that conflicted (the rebase was then abandoned).
    conflicts: Vec<String>,
    message: String,
}

/// Rebases this folder's branch onto `onto`. If it doesn't go through, the rebase is
/// abandoned and everything is left as it was; the conflicting files are reported, for
/// the session's Claude to resolve.
#[tauri::command]
pub async fn git_rebase(dir: String, onto: String) -> Result<Rebase, String> {
    blocking(move || {
        check_rev(&onto)?;
        let mut cmd = git_command(&dir, &["rebase", &onto]);
        cmd.env("GIT_EDITOR", "true").env("GIT_SEQUENCE_EDITOR", "true");
        let out = cmd.output().map_err(|e| format!("couldn't run git: {e}"))?;
        if out.status.success() {
            return Ok(Rebase { ok: true, conflicts: Vec::new(), message: String::new() });
        }
        let conflicts = git(&dir, &["diff", "--name-only", "--diff-filter=U"])
            .map(|b| String::from_utf8_lossy(&b).lines().map(String::from).collect())
            .unwrap_or_default();
        let _ = git(&dir, &["rebase", "--abort"]);
        let (stderr, stdout) = (text(out.stderr), text(out.stdout));
        Ok(Rebase { ok: false, conflicts, message: if stderr.is_empty() { stdout } else { stderr } })
    })
    .await
}

/// Fast-forwards the branch checked out in `dir` (the main work tree) to `branch`.
/// Returns the commit it is now at.
#[tauri::command]
pub async fn git_ff(dir: String, branch: String) -> Result<String, String> {
    blocking(move || {
        check_rev(&branch)?;
        git(&dir, &["merge", "--ff-only", "-q", &branch])?;
        git(&dir, &["log", "-1", "--format=%h %s"]).map(text)
    })
    .await
}

fn worktree_path(cwd: &str, name: &str) -> Result<(PathBuf, PathBuf), String> {
    check_worktree_name(name)?;
    let root = repo_root(Path::new(cwd)).ok_or("This folder isn't in a git repository.")?;
    let path = root.join(".claude").join("worktrees").join(name);
    Ok((root, path))
}

/// Creates the worktree Claude Code's `--worktree <name>` would (same folder, same
/// branch name), from HEAD. With `from`, a checkpoint, it starts where that checkpoint
/// was: on the commit it was made on, with its files as uncommitted changes.
#[tauri::command]
pub async fn git_worktree_add(cwd: String, name: String, from: Option<String>) -> Result<WorktreeInfo, String> {
    blocking(move || {
        let (root, path) = worktree_path(&cwd, &name)?;
        if path.exists() {
            return Err(format!("A worktree named {name} already exists."));
        }
        let root_s = root.to_string_lossy().into_owned();
        let path_s = path.to_string_lossy().into_owned();
        let base = match &from {
            Some(sha) => {
                check_sha(sha)?;
                let snap = resolve(&cwd, sha).ok_or("That checkpoint no longer exists.")?;
                resolve(&cwd, &format!("{snap}^")).unwrap_or(snap)
            }
            None => "HEAD".to_string(),
        };
        git(&cwd, &["worktree", "add", "-q", "-b", &format!("worktree-{name}"), &path_s, &base])?;
        if let Some(sha) = &from {
            git(&path_s, &["restore", &format!("--source={sha}"), "--worktree", "--", ":/"])?;
        }
        Ok(WorktreeInfo { root: root_s, path: path_s, exists: true })
    })
    .await
}

/// Removes the worktree `name` (with whatever is in it) and, if asked, its branch.
#[tauri::command]
pub async fn git_worktree_remove(cwd: String, name: String, delete_branch: bool) -> Result<(), String> {
    blocking(move || {
        let (root, path) = worktree_path(&cwd, &name)?;
        let root_s = root.to_string_lossy().into_owned();
        let path_s = path.to_string_lossy().into_owned();
        let branch = path.is_dir().then(|| current_branch(&path_s)).flatten();
        if path.exists() {
            git(&root_s, &["worktree", "remove", "--force", &path_s])?;
        }
        let _ = git(&root_s, &["worktree", "prune"]);
        if let (true, Some(branch)) = (delete_branch, branch) {
            // Never the branch the main work tree is on.
            let main = main_worktree(&root_s).ok().and_then(|(_, b)| b);
            if main.as_deref() != Some(branch.as_str()) {
                git(&root_s, &["branch", "-D", &branch])?;
            }
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use tauri::async_runtime::block_on;

    fn run(dir: &Path, args: &[&str]) {
        let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// A repository with one commit: a.txt (three lines), dir/b.txt and an ignored file.
    fn repo(name: &str) -> (PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("switchyard-yard-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("dir")).unwrap();
        run(&dir, &["init", "-q", "-b", "main"]);
        run(&dir, &["config", "user.email", "t@t"]);
        run(&dir, &["config", "user.name", "t"]);
        // The tests compare file contents; Git for Windows would check files out with CRLF.
        run(&dir, &["config", "core.autocrlf", "false"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        std::fs::write(dir.join("dir/b.txt"), "b\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "ignored.log\n").unwrap();
        std::fs::write(dir.join("ignored.log"), "noise\n").unwrap();
        run(&dir, &["add", "."]);
        run(&dir, &["commit", "-qm", "init"]);
        // Git reports paths with symlinks resolved (macOS's /var → /private/var).
        // On Windows that gives a `\\?\` path, which git can't use and the app never passes.
        let s = dir.canonicalize().unwrap().to_string_lossy().into_owned();
        let s = s.strip_prefix(r"\\?\").unwrap_or(&s).to_string();
        (PathBuf::from(&s), s)
    }

    fn read(p: PathBuf) -> String {
        std::fs::read_to_string(p).unwrap()
    }

    #[test]
    fn checkpoints_and_rolling_back() {
        let (dir, d) = repo("checkpoints");
        let status_before = git(&d, &["status", "--porcelain"]).unwrap();
        std::fs::write(dir.join("a.txt"), "one\n2\nthree\n").unwrap();
        let first = block_on(git_snapshot(d.clone(), "conv-1".into(), "Fix the bug\nsecond line".into())).unwrap();
        assert_eq!(first.seq, 1);
        // Taking it changed nothing git can see: not the index, not HEAD.
        assert_eq!(text(git(&d, &["status", "--porcelain"]).unwrap()), "M a.txt");
        assert!(text(status_before).is_empty());
        assert!(block_on(git_snapshot(d.clone(), "bad key".into(), "x".into())).is_err());

        // Since then: an edit, a new file, a deletion, and an ignored file's change.
        std::fs::write(dir.join("a.txt"), "one\n2\nthree\nfour\n").unwrap();
        std::fs::write(dir.join("dir/new file.txt"), "new\n").unwrap();
        std::fs::remove_file(dir.join("dir/b.txt")).unwrap();
        std::fs::write(dir.join("ignored.log"), "more noise\n").unwrap();
        let since = block_on(git_changes_since(d.clone(), first.sha.clone())).unwrap();
        let got: Vec<(&str, &str, Option<u64>, Option<u64>)> = since.files.iter().map(|f| (f.path.as_str(), f.status.as_str(), f.added, f.removed)).collect();
        assert_eq!(got, [("a.txt", "M ", Some(1), Some(0)), ("dir/b.txt", "D ", Some(0), Some(1)), ("dir/new file.txt", "A ", Some(1), Some(0))]);
        let diff = block_on(git_diff_since(d.clone(), first.sha.clone(), since.head.clone(), "a.txt".into())).unwrap();
        assert!(diff.contains("+four") && !diff.contains("-two"), "{diff}");
        assert!(block_on(git_diff_since(d.clone(), "--output=x".into(), since.head.clone(), "a.txt".into())).is_err());

        let second = block_on(git_snapshot(d.clone(), "conv-1".into(), "Add four".into())).unwrap();
        let list = block_on(git_checkpoints(d.clone(), "conv-1".into())).unwrap();
        assert_eq!(list.iter().map(|c| (c.seq, c.label.as_str())).collect::<Vec<_>>(), [(2, "Add four"), (1, "Fix the bug")]);
        assert!(list[0].at_ms > 1_600_000_000_000 && list[0].sha == second.sha);
        assert!(block_on(git_checkpoints(d.clone(), "other".into())).unwrap().is_empty());

        // Back to the first checkpoint: the files are as they were then.
        let head = text(git(&d, &["rev-parse", "HEAD"]).unwrap());
        let before = block_on(git_rollback(d.clone(), "conv-1".into(), first.sha.clone())).unwrap();
        assert_eq!(before.seq, 3);
        assert_eq!(read(dir.join("a.txt")), "one\n2\nthree\n");
        assert_eq!(read(dir.join("dir/b.txt")), "b\n");
        assert!(!dir.join("dir/new file.txt").exists());
        assert_eq!(read(dir.join("ignored.log")), "more noise\n", "ignored files are left alone");
        assert_eq!(text(git(&d, &["rev-parse", "HEAD"]).unwrap()), head);
        assert_eq!(text(git(&d, &["status", "--porcelain"]).unwrap()), "M a.txt");
        assert!(block_on(git_changes_since(d.clone(), first.sha.clone())).unwrap().files.is_empty());

        // And forward again, to the state kept just before rolling back.
        block_on(git_rollback(d.clone(), "conv-1".into(), before.sha.clone())).unwrap();
        assert_eq!(read(dir.join("a.txt")), "one\n2\nthree\nfour\n");
        assert_eq!(read(dir.join("dir/new file.txt")), "new\n");
        assert!(!dir.join("dir/b.txt").exists());
        assert_eq!(block_on(git_checkpoints(d.clone(), "conv-1".into())).unwrap().len(), 4);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn snapshots_keep_their_own_index_and_skip_huge_untracked_files() {
        let (dir, d) = repo("kept-index");
        std::fs::write(dir.join("notes.txt"), "untracked\n").unwrap();
        std::fs::write(dir.join("dump.bin"), vec![7u8; BIG_FILE as usize + 1]).unwrap();
        let first = snapshot_commit(&d, "x", true).unwrap();
        let files = text(git(&d, &["ls-tree", "-r", "--name-only", &first]).unwrap());
        assert!(files.contains("notes.txt") && !files.contains("dump.bin"), "{files}");
        // The same files give the same commit, and nothing new in the repository.
        assert_eq!(snapshot_commit(&d, "x", true).unwrap(), first);
        // A project that ignores .claude (most do) is snapshotted all the same.
        std::fs::write(dir.join(".gitignore"), ".claude/\n").unwrap();
        std::fs::create_dir_all(dir.join(".claude/worktrees/x")).unwrap();
        std::fs::write(dir.join(".claude/worktrees/x/file"), "theirs\n").unwrap();
        let ignoring = snapshot_commit(&d, "x", true).unwrap();
        let files = text(git(&d, &["ls-tree", "-r", "--name-only", &ignoring]).unwrap());
        assert!(files.contains(".gitignore") && !files.contains(".claude"), "{files}");
        std::fs::remove_file(dir.join(".gitignore")).unwrap();
        let first = snapshot_commit(&d, "x", true).unwrap();
        assert!(!text(git(&d, &["ls-tree", "-r", "--name-only", &first]).unwrap()).contains(".claude"));
        // The real index never hears of it.
        assert!(text(git(&d, &["status", "--porcelain"]).unwrap()).contains("?? notes.txt"));
        // A commit made since (the kept index is behind HEAD) and a removed file are followed.
        run(&dir, &["add", "notes.txt"]);
        run(&dir, &["commit", "-q", "-m", "notes"]);
        std::fs::remove_file(dir.join("notes.txt")).unwrap();
        let later = snapshot_commit(&d, "x", true).unwrap();
        assert!(!text(git(&d, &["ls-tree", "-r", "--name-only", &later]).unwrap()).contains("notes.txt"));
        // A lock left behind by a run that was killed doesn't stop the next snapshot.
        let kept = dir.join(".git/switchyard-index");
        assert!(kept.is_file());
        std::fs::write(dir.join(".git/switchyard-index.lock"), "").unwrap();
        std::fs::write(dir.join("after.txt"), "after\n").unwrap();
        let after = snapshot_commit(&d, "x", true).unwrap();
        assert!(text(git(&d, &["ls-tree", "-r", "--name-only", &after]).unwrap()).contains("after.txt"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `BENCH_DIR=<a repository> cargo test --release -- --ignored snapshot_speed --nocapture`
    #[test]
    #[ignore]
    fn snapshot_speed() {
        let Ok(d) = std::env::var("BENCH_DIR") else { return };
        for round in 0..4 {
            let t = std::time::Instant::now();
            snapshot_commit(&d, "bench", true).unwrap();
            println!("snapshot {round}: {} ms", t.elapsed().as_millis());
        }
        // The forecast over this folder and its work trees under .claude/worktrees.
        let mut dirs = vec![d.clone()];
        if let Ok(list) = std::fs::read_dir(Path::new(&d).join(".claude/worktrees")) {
            dirs.extend(list.flatten().map(|e| e.path().to_string_lossy().into_owned()));
        }
        for round in 0..3 {
            let t = std::time::Instant::now();
            let found = forecast(&dirs);
            println!("forecast {round} over {} folders: {} ms, {} clashes", dirs.len(), t.elapsed().as_millis(), found.len());
        }
        let t = std::time::Instant::now();
        store_snapshot(&d, "bench", "checkpoint").unwrap();
        println!("checkpoint: {} ms", t.elapsed().as_millis());
    }

    #[test]
    fn only_the_newest_checkpoints_are_kept() {
        let (dir, d) = repo("prune");
        let sha = snapshot_commit(&d, "old", false).unwrap();
        for seq in 1..=KEEP + 2 {
            run(&dir, &["update-ref", &format!("refs/switchyard/k/{seq:06}"), &sha]);
        }
        let stored = store_snapshot(&d, "k", "newest").unwrap();
        let list = checkpoints(&d, "k").unwrap();
        assert_eq!((stored.seq as usize, list.len()), (KEEP + 3, KEEP));
        assert_eq!((list[0].seq as usize, list[KEEP - 1].seq as usize), (KEEP + 3, 4));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_snapshot_works_from_a_subfolder_and_before_the_first_commit() {
        let (dir, _) = repo("subfolder");
        std::fs::write(dir.join("a.txt"), "changed\n").unwrap();
        let sub = dir.join("dir").to_string_lossy().into_owned();
        let sha = snapshot_commit(&sub, "from a subfolder", false).unwrap();
        let files = text(git(&sub, &["ls-tree", "-r", "--full-tree", "--name-only", &sha]).unwrap());
        assert_eq!(files.lines().collect::<Vec<_>>(), [".gitignore", "a.txt", "dir/b.txt"]);
        assert_eq!(text(git(&sub, &["show", &format!("{sha}:a.txt")]).unwrap()), "changed");
        let _ = std::fs::remove_dir_all(&dir);

        let empty = std::env::temp_dir().join(format!("switchyard-yard-empty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&empty);
        std::fs::create_dir_all(&empty).unwrap();
        run(&empty, &["init", "-q"]);
        std::fs::write(empty.join("x"), "x\n").unwrap();
        let e = empty.to_string_lossy().into_owned();
        let sha = snapshot_commit(&e, "no commits yet", false).unwrap();
        assert_eq!(text(git(&e, &["ls-tree", "--name-only", &sha]).unwrap()), "x");
        let _ = std::fs::remove_dir_all(&empty);
    }

    #[test]
    fn reverting_a_hunk_and_discarding_files() {
        let (dir, d) = repo("revert");
        std::fs::write(dir.join("a.txt"), "one\n2\nthree\n").unwrap();
        let diff = text(git(&d, &["diff", "HEAD", "--", "a.txt"]).unwrap());
        block_on(git_revert_hunk(d.clone(), diff)).unwrap();
        assert_eq!(read(dir.join("a.txt")), "one\ntwo\nthree\n");
        assert!(block_on(git_revert_hunk(d.clone(), "not a patch".into())).is_err());

        std::fs::write(dir.join("a.txt"), "gone wrong\n").unwrap();
        block_on(git_discard_file(d.clone(), "a.txt".into(), false)).unwrap();
        assert_eq!(read(dir.join("a.txt")), "one\ntwo\nthree\n");
        std::fs::write(dir.join("new.txt"), "n\n").unwrap();
        block_on(git_discard_file(d.clone(), "new.txt".into(), true)).unwrap();
        assert!(!dir.join("new.txt").exists());
        // A file that was staged but isn't in HEAD.
        std::fs::write(dir.join("staged.txt"), "s\n").unwrap();
        run(&dir, &["add", "staged.txt"]);
        block_on(git_discard_file(d.clone(), "staged.txt".into(), false)).unwrap();
        assert!(!dir.join("staged.txt").exists());
        assert!(text(git(&d, &["status", "--porcelain"]).unwrap()).is_empty());
        assert!(block_on(git_discard_file(d.clone(), "../outside".into(), true)).is_err());

        // A session in a subfolder: the panel's paths are still from the top folder.
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.txt"), "changed again\n").unwrap();
        let sub = dir.join("sub").to_string_lossy().into_owned();
        let diff = text(git(&d, &["diff", "--", "a.txt"]).unwrap());
        block_on(git_revert_hunk(sub.clone(), diff)).unwrap();
        assert!(text(git(&d, &["status", "--porcelain"]).unwrap()).is_empty(), "the hunk outside the subfolder was reverted");
        std::fs::write(dir.join("a.txt"), "changed again\n").unwrap();
        block_on(git_discard_file(sub, "a.txt".into(), false)).unwrap();
        assert!(text(git(&d, &["status", "--porcelain"]).unwrap()).is_empty());

        // Closing a session forgets its checkpoints, and only its own.
        block_on(git_snapshot(d.clone(), "mine".into(), "x".into())).unwrap();
        block_on(git_snapshot(d.clone(), "theirs".into(), "x".into())).unwrap();
        block_on(git_drop_checkpoints(d.clone(), "mine".into())).unwrap();
        assert!(block_on(git_checkpoints(d.clone(), "mine".into())).unwrap().is_empty());
        assert_eq!(block_on(git_checkpoints(d.clone(), "theirs".into())).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn worktrees_forecast_and_landing() {
        let (dir, d) = repo("land");
        let one = block_on(git_worktree_add(d.clone(), "one".into(), None)).unwrap();
        let two = block_on(git_worktree_add(d.clone(), "two".into(), None)).unwrap();
        assert!(one.exists && Path::new(&one.path).ends_with(".claude/worktrees/one"));
        assert_eq!(current_branch(&one.path).as_deref(), Some("worktree-one"));
        assert!(block_on(git_worktree_add(d.clone(), "one".into(), None)).is_err(), "already there");
        assert!(block_on(git_worktree_add(d.clone(), "../x".into(), None)).is_err());

        // The main work tree's snapshots don't swallow the worktrees inside it.
        let snap = snapshot_commit(&d, "main", false).unwrap();
        assert!(!text(git(&d, &["ls-tree", "-r", "--name-only", &snap]).unwrap()).contains("worktrees"));

        // Both change the same line (uncommitted); a third folder is unrelated.
        std::fs::write(Path::new(&one.path).join("a.txt"), "one\nTWO\nthree\n").unwrap();
        std::fs::write(Path::new(&two.path).join("a.txt"), "one\nzwei\nthree\n").unwrap();
        std::fs::write(Path::new(&two.path).join("dir/b.txt"), "b2\n").unwrap();
        let elsewhere = std::env::temp_dir().to_string_lossy().into_owned();
        let dirs = vec![d.clone(), one.path.clone(), elsewhere, two.path.clone()];
        assert_eq!(block_on(git_forecast(dirs.clone())), [Conflict { a: 1, b: 3, files: vec!["a.txt".into()] }]);
        // Once they don't overlap, nothing is forecast.
        std::fs::write(Path::new(&two.path).join("a.txt"), "one\ntwo\nthree\n").unwrap();
        assert!(block_on(git_forecast(dirs)).is_empty());

        // Landing "one": commit, rebase (nothing to do), fast-forward main.
        let info = block_on(git_land_info(one.path.clone())).unwrap();
        assert_eq!((info.branch.as_deref(), info.target.as_deref(), info.clean, info.ahead, info.behind), (Some("worktree-one"), Some("main"), false, 0, 0));
        assert_eq!(Path::new(&info.root), dir);
        run(Path::new(&one.path), &["commit", "-qam", "Shout two"]);
        let info = block_on(git_land_info(one.path.clone())).unwrap();
        assert_eq!((info.clean, info.ahead, info.behind), (true, 1, 0));
        assert!(block_on(git_rebase(one.path.clone(), "main".into())).unwrap().ok);
        let landed = block_on(git_ff(d.clone(), "worktree-one".into())).unwrap();
        assert!(landed.ends_with(" Shout two"), "{landed}");
        assert_eq!(read(dir.join("a.txt")), "one\nTWO\nthree\n");

        // "two" now conflicts with main: the rebase is abandoned and says where.
        std::fs::write(Path::new(&two.path).join("a.txt"), "one\nzwei\nthree\n").unwrap();
        run(Path::new(&two.path), &["commit", "-qam", "Zwei"]);
        let info = block_on(git_land_info(two.path.clone())).unwrap();
        assert_eq!((info.ahead, info.behind), (1, 1));
        let rebase = block_on(git_rebase(two.path.clone(), "main".into())).unwrap();
        assert_eq!((rebase.ok, rebase.conflicts.as_slice()), (false, ["a.txt".to_string()].as_slice()));
        assert!(!rebase.message.is_empty());
        assert!(text(git(&two.path, &["status", "--porcelain"]).unwrap()).is_empty(), "left as it was");
        assert_eq!(read(Path::new(&two.path).join("a.txt")), "one\nzwei\nthree\n");
        assert!(block_on(git_ff(d.clone(), "worktree-two".into())).is_err(), "not a fast-forward");
        assert!(block_on(git_rebase(two.path.clone(), "--exec=x".into())).is_err());

        // Removing them: the folder, and the branch when asked.
        block_on(git_worktree_remove(d.clone(), "two".into(), true)).unwrap();
        assert!(!Path::new(&two.path).exists());
        assert!(resolve(&d, "worktree-two").is_none());
        block_on(git_worktree_remove(d.clone(), "one".into(), false)).unwrap();
        assert!(!Path::new(&one.path).exists() && resolve(&d, "worktree-one").is_some());
        block_on(git_worktree_remove(d.clone(), "one".into(), true)).unwrap(); // already gone: fine
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_worktree_can_start_from_a_checkpoint() {
        let (dir, d) = repo("fork");
        std::fs::write(dir.join("a.txt"), "one\n2\nthree\n").unwrap();
        std::fs::write(dir.join("extra.txt"), "extra\n").unwrap();
        let at = store_snapshot(&d, "k", "then").unwrap();
        // Work goes on, and is committed, after the checkpoint.
        std::fs::write(dir.join("a.txt"), "later\n").unwrap();
        run(&dir, &["commit", "-qam", "later"]);
        let wt = block_on(git_worktree_add(d.clone(), "fork".into(), Some(at.sha.clone()))).unwrap();
        let p = Path::new(&wt.path);
        assert_eq!(read(p.join("a.txt")), "one\n2\nthree\n");
        assert_eq!(read(p.join("extra.txt")), "extra\n");
        // On the commit the checkpoint was made on, with its changes uncommitted.
        assert_eq!(text(git(&wt.path, &["log", "-1", "--format=%s"]).unwrap()), "init");
        let status = text(git(&wt.path, &["status", "--porcelain"]).unwrap());
        assert!(status.contains("M a.txt") && status.contains("?? extra.txt"), "{status}");
        block_on(git_worktree_remove(d.clone(), "fork".into(), true)).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
