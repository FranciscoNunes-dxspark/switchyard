// The changes panel: what a session changed (git), compared with a checkpoint or with
// the last commit; reverting, review comments, commit and push.
import { invoke } from "@tauri-apps/api/core";

import type { Session } from "./main";
import { $, type WorktreeInfo, askToConfirm, basename, dirOf, displayName, icon, store, toast } from "./ui";
import { hunkPatch } from "./yard";
import type { LaunchOptions, Yard } from "./yard/index";

/** What the panel needs from the shell. */
export interface ChangesDeps {
  sessions: Session[];
  active(): Session | null;
  /** The window is in front. */
  focused(): boolean;
  yard(): Yard;
  startSession(opts: LaunchOptions, background?: boolean): Session;
  defaultsFor(cwd: string): Omit<LaunchOptions, "cwd" | "resumeId" | "resumeTitle">;
  docsOpen(): boolean;
  toggleDocs(force?: boolean): void;
}
let deps: ChangesDeps;

// ---------- changes panel (git) ----------

interface GitChange {
  path: string;
  status: string;
  added: number | null;
  removed: number | null;
  binary: boolean;
}

interface GitChanges {
  branch: string | null;
  files: GitChange[];
  upstream: string | null;
  ahead: number;
  hasRemote: boolean;
}

/** A comment on one line of a diff, waiting to be sent to the session. */
interface ReviewComment {
  file: string;
  /** "42" for the new file's line 42, "-17" for the old file's (a removed line). */
  line: string;
  code: string;
  text: string;
}

/** Review comments per session, until they're sent or discarded. */
const reviews = new WeakMap<Session, ReviewComment[]>();
/** The last `git_changes` result shown, for the commit and push buttons. */
let changesState: GitChanges | null = null;
let shipBusy = false;

let changesFor: Session | null = null;
let changesSelected: string | null = null;

/** A point the files can be compared with, or taken back to: saved before each prompt. */
interface Checkpoint {
  sha: string;
  seq: number;
  label: string;
  atMs: number;
}
/** The checkpoint the panel compares with ("" = everything not committed yet). */
let changesScope = "";
/** The snapshot of the files as they are now, which a checkpoint is compared with. */
let changesHead = "";
let checkpointsShown = "";
/** The diff on screen, for undoing one of its hunks. */
let diffText = "";
/** What the list and diff currently show, so unchanged refreshes skip rebuilding the DOM
 *  (re-rendering a large diff takes a few hundred ms on the UI thread). */
let changesShown = "";
let diffShown = "";
let changesTimer = 0;
let changesBusy = false;
/** How long the last `git status` took; refreshes back off on big repositories. */
let changesCostMs = 0;
let changesLast = 0;

export const changesOpen = () => document.body.classList.contains("changes-open");

export function toggleChanges(force?: boolean) {
  const open = force ?? !changesOpen();
  if (open && deps.docsOpen()) deps.toggleDocs(false);
  document.body.classList.toggle("changes-open", open);
  $("#changes").hidden = !open;
  $("#tb-changes").classList.toggle("on", open);
  store.set("ui2", { changesOpen: open });
  if (open) void refreshChanges(true);
  requestAnimationFrame(() => deps.sessions.forEach((s) => s.refit()));
}

export function scheduleChangesRefresh(ms = 0) {
  clearTimeout(changesTimer);
  changesTimer = window.setTimeout(() => void refreshChanges(false), ms);
}

const STATUS_NAMES: Record<string, string> = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", C: "Copied", U: "Conflict", "?": "New" };

async function refreshChanges(reset: boolean) {
  if (!changesOpen() || changesBusy) return;
  const s = deps.active();
  const list = $("#ch-files");
  const info = $("#ch-info");
  if (!s) {
    list.innerHTML = "";
    info.textContent = "No session";
    return;
  }
  if (reset || changesFor !== s) {
    changesFor = s;
    changesSelected = null;
    changesShown = "";
    diffShown = "";
    changesState = null;
    changesScope = "";
    checkpointsShown = "";
    renderShip();
    renderReview();
    showShipMsg("");
    $("#ch-diff").textContent = "";
    $("#ch-diff").hidden = true;
  }
  changesBusy = true;
  const t0 = performance.now();
  try {
    let res = await invoke<GitChanges>("git_changes", { dir: dirOf(s.opts) });
    changesCostMs = performance.now() - t0;
    changesLast = performance.now();
    if (changesFor !== s) return;
    changesState = res;
    renderShip();
    $("#ch-title").textContent = `Changes · ${displayName(s.opts)}`;
    await showCheckpoints(s);
    // Compared with a checkpoint: what changed since that prompt, committed or not.
    let files = res.files;
    let since = "";
    if (changesScope) {
      const r = await invoke<{ head: string; files: GitChange[] } | null>("git_changes_since", { dir: dirOf(s.opts), sha: changesScope }).catch(() => null);
      if (changesFor !== s) return;
      if (r) {
        files = r.files;
        changesHead = r.head;
        since = " since that prompt";
      } else changesScope = "";
      renderScope();
    }
    // The checkpoint queries count too: the next refresh waits 20x what this one took.
    changesCostMs = performance.now() - t0;
    info.textContent = files.length
      ? `${files.length} file${files.length === 1 ? "" : "s"} changed${since}${res.branch ? ` on ${res.branch}` : ""}`
      : `No changes${since}${res.branch ? ` on ${res.branch}` : ""}`;
    res = { ...res, files };
    const shown = changesScope + JSON.stringify(res.files);
    const listChanged = shown !== changesShown;
    changesShown = shown;
    if (listChanged) {
      const frag = document.createDocumentFragment();
      for (const f of res.files) {
        const code = f.status === "??" ? "?" : (f.status.trim()[0] ?? "M");
        const li = document.createElement("li");
        li.className = f.path === changesSelected ? "on" : "";
        li.innerHTML = `<span class="st st-${code === "?" ? "new" : code}"></span><span class="file"><span class="fname"></span><span class="fdir"></span></span><span class="nums"></span>`;
        li.querySelector(".st")!.textContent = code === "?" ? "U" : code;
        (li.querySelector(".st") as HTMLElement).title = STATUS_NAMES[code] ?? f.status;
        const slash = f.path.lastIndexOf("/");
        li.querySelector(".fname")!.textContent = f.path.slice(slash + 1);
        li.querySelector(".fdir")!.textContent = slash > 0 ? f.path.slice(0, slash) : "";
        li.querySelector(".nums")!.innerHTML = f.binary
          ? `<span class="bin">binary</span>`
          : `<span class="add">+${f.added ?? 0}</span><span class="del">−${f.removed ?? 0}</span>`;
        li.title = changesScope ? f.path : `${f.path}\nRight-click to discard its changes`;
        li.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          if (!changesScope) void discardFile(s, f);
        });
        li.addEventListener("click", () => {
          changesSelected = f.path;
          list.querySelectorAll("li").forEach((x) => x.classList.toggle("on", x === li));
          void showDiff(s, f);
        });
        frag.appendChild(li);
      }
      list.replaceChildren(frag);
    }
    if (changesSelected) {
      const f = res.files.find((x) => x.path === changesSelected);
      if (f) void showDiff(s, f);
      else {
        changesSelected = null;
        $("#ch-diff").hidden = true;
      }
    }
  } catch (err) {
    if (changesFor === s) {
      list.innerHTML = "";
      changesShown = "";
      const msg = String(err);
      info.textContent = /not a git repository/i.test(msg) ? "This folder isn't a git repository." : msg;
      changesState = null;
      renderShip();
    }
  } finally {
    changesBusy = false;
  }
}

async function showDiff(s: Session, f: GitChange) {
  const pre = $("#ch-diff");
  pre.hidden = false;
  const text = await (changesScope
    ? invoke<string>("git_diff_since", { dir: dirOf(s.opts), from: changesScope, to: changesHead, path: f.path })
    : invoke<string>("git_diff", { dir: dirOf(s.opts), path: f.path, untracked: f.status === "??" })
  ).catch((e) => `Couldn't load the diff: ${e}`);
  if (changesFor !== s || changesSelected !== f.path) return;
  const key = `${f.path}\0${text}`;
  if (key === diffShown) return; // unchanged since the last refresh
  diffShown = key;
  diffText = text;
  let lineNo = -1;
  const frag = document.createDocumentFragment();
  // Line numbers, from each hunk's header, so a comment can say where it is.
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of text.split("\n")) {
    lineNo++;
    const div = document.createElement("div");
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      [oldNo, newNo, inHunk] = [Number(hunk[1]), Number(hunk[2]), true];
      div.className = "hunk";
    } else if (!inHunk || line.startsWith("diff ") || line.startsWith("\\")) {
      div.className = line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("+++") || line.startsWith("---") ? "meta" : "";
      if (line.startsWith("diff ")) inHunk = false;
    } else if (line.startsWith("+")) {
      div.className = "add";
      div.dataset.ln = String(newNo++);
    } else if (line.startsWith("-")) {
      div.className = "del";
      div.dataset.ln = `-${oldNo++}`;
    } else {
      div.dataset.ln = String(newNo++);
      oldNo++;
    }
    div.textContent = line || " ";
    if (hunk) {
      const undo = document.createElement("button");
      undo.type = "button";
      undo.className = "hunk-revert";
      undo.textContent = "Revert";
      undo.title = "Undo this part of the change (a checkpoint is saved first)";
      undo.dataset.at = String(lineNo);
      div.appendChild(undo);
    }
    frag.appendChild(div);
  }
  pre.replaceChildren(frag);
  showSavedComments(s, f.path);
}

// ---------- checkpoints, reverting a hunk, discarding a file ----------
// A checkpoint is the files as they were before a prompt (the yard saves one each time
// you send a prompt). The panel can compare with one, roll the files back to it, or
// start a new work tree from it.

async function showCheckpoints(s: Session) {
  const list = (await invoke<Checkpoint[] | null>("git_checkpoints", { dir: dirOf(s.opts), key: deps.yard().key(s) }).catch(() => null)) ?? [];
  if (changesFor !== s) return;
  const shown = JSON.stringify(list.map((c) => c.sha));
  if (shown !== checkpointsShown) {
    checkpointsShown = shown;
    const sel = $<HTMLSelectElement>("#ch-scope");
    sel.replaceChildren(new Option("All uncommitted changes", ""));
    for (const c of list) {
      const time = new Date(c.atMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const label = c.label.length > 46 ? `${c.label.slice(0, 45)}…` : c.label;
      sel.append(new Option(`Since ${time} · ${label}`, c.sha));
    }
    if (!list.some((c) => c.sha === changesScope)) changesScope = "";
    sel.value = changesScope;
    $("#ch-scope-row").hidden = !list.length;
  }
  renderScope();
}

function renderScope() {
  $("#ch-rollback").hidden = $("#ch-fork").hidden = !changesScope;
  $<HTMLSelectElement>("#ch-scope").value = changesScope;
}

async function discardFile(s: Session, f: GitChange) {
  if (!(await askToConfirm(`Discard the changes to ${f.path}? A checkpoint is saved first, so they can be brought back.`, "Discard"))) return;
  try {
    await deps.yard().snapshot(s, `Before discarding ${basename(f.path)}`);
    await invoke("git_discard_file", { dir: dirOf(s.opts), path: f.path, untracked: f.status === "??" });
  } catch (err) {
    showShipMsg(`Couldn't discard it: ${String(err).split("\n")[0]}`, true);
  }
  checkpointsShown = "";
  void refreshChanges(false);
}

// ---------- review comments on the diff ----------
// Hover a line and click + to comment on it; the comments go to the session as one prompt.

const commentBtn = document.createElement("button");
commentBtn.className = "cmt-add";
commentBtn.type = "button";
commentBtn.title = "Comment on this line";
commentBtn.textContent = "+";

const lineLabel = (ln: string) => (ln.startsWith("-") ? `${ln.slice(1)} (removed)` : ln);
const lineCode = (line: HTMLElement) => (line.lastChild?.textContent ?? line.textContent ?? "").slice(1);

function openCommentEditor(line: HTMLElement) {
  const s = changesFor;
  const file = changesSelected;
  if (!s || !file) return;
  line.parentElement?.querySelector(".cmt-editor")?.remove();
  const box = document.createElement("div");
  box.className = "cmt-editor";
  box.innerHTML = `<textarea rows="3" placeholder="Comment for Claude on line ${lineLabel(line.dataset.ln!)}"></textarea><span class="cmt-btns"><button type="button" class="btn small">Cancel</button><button type="button" class="btn small primary">Add comment</button></span>`;
  const ta = box.querySelector("textarea")!;
  const [cancel, add] = box.querySelectorAll("button");
  const save = () => {
    const text = ta.value.trim();
    if (!text) return;
    const list = reviews.get(s) ?? [];
    list.push({ file, line: line.dataset.ln!, code: lineCode(line), text });
    reviews.set(s, list);
    box.remove();
    showSavedComments(s, file);
    renderReview();
  };
  cancel.addEventListener("click", () => box.remove());
  add.addEventListener("click", save);
  ta.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      save();
    } else if (e.key === "Escape") box.remove();
  });
  line.after(box);
  ta.focus();
}

/** Shows the saved comments of `file` under their lines. */
function showSavedComments(s: Session, file: string) {
  const pre = $("#ch-diff");
  pre.querySelectorAll(".cmt-saved").forEach((x) => x.remove());
  const list = (reviews.get(s) ?? []).filter((c) => c.file === file);
  for (const c of list) {
    const line = pre.querySelector<HTMLElement>(`div[data-ln="${CSS.escape(c.line)}"]`);
    if (!line) continue;
    const box = document.createElement("div");
    box.className = "cmt-saved";
    const text = document.createElement("span");
    text.textContent = c.text;
    const del = document.createElement("button");
    del.className = "icon-btn";
    del.title = "Remove comment";
    del.innerHTML = icon("x");
    del.addEventListener("click", () => {
      reviews.set(s, (reviews.get(s) ?? []).filter((x) => x !== c));
      box.remove();
      renderReview();
    });
    box.append(text, del);
    // After the line and any comments already under it.
    let at: Element = line;
    while (at.nextElementSibling?.classList.contains("cmt-saved")) at = at.nextElementSibling;
    at.after(box);
  }
}

function renderReview() {
  const n = changesFor ? (reviews.get(changesFor)?.length ?? 0) : 0;
  $("#ch-review").hidden = n === 0;
  $("#ch-review-count").textContent = `${n} comment${n === 1 ? "" : "s"} for Claude`;
}

/** The comments as one prompt: where each is, the line it's about, and what to do. */
function reviewPrompt(list: ReviewComment[]): string {
  const parts = list.map((c, i) => `${i + 1}. ${c.file}:${lineLabel(c.line)}\n   > ${c.code.trim()}\n   ${c.text.replace(/\n/g, "\n   ")}`);
  return `Please address these review comments on your changes:\n\n${parts.join("\n\n")}`;
}

// ---------- commit, push, pull request ----------

function showShipMsg(text: string, error = false) {
  const el = $("#ch-msg");
  el.hidden = !text;
  el.textContent = text;
  el.classList.toggle("error", error);
}

function renderShip() {
  const st = changesState;
  const s = changesFor;
  const commit = $<HTMLButtonElement>("#ch-commit");
  const push = $<HTMLButtonElement>("#ch-push");
  const pr = $<HTMLButtonElement>("#ch-pr");
  commit.disabled = shipBusy || !st?.files.length;
  push.hidden = !st?.hasRemote || !st.ahead;
  push.disabled = shipBusy;
  push.textContent = st ? `Push ↑${st.ahead}` : "Push";
  push.title = st?.upstream ? `Push ${st.ahead} commit${st.ahead === 1 ? "" : "s"} to ${st.upstream}` : "Push this branch (first push sets its upstream)";
  pr.hidden = !st?.hasRemote;
  pr.disabled = !s?.running;
}

async function pushNow(s: Session) {
  shipBusy = true;
  renderShip();
  showShipMsg("Pushing…");
  try {
    await invoke<string>("git_push", { dir: dirOf(s.opts) });
    if (changesFor === s) showShipMsg("Pushed.");
  } catch (err) {
    if (changesFor === s) showShipMsg(`Push failed: ${String(err) || "unknown error"}`, true);
  } finally {
    shipBusy = false;
    renderShip();
    void refreshChanges(false);
  }
}

export function initChanges(d: ChangesDeps) {
  deps = d;

  $("#ch-scope").addEventListener("change", () => {
    changesScope = $<HTMLSelectElement>("#ch-scope").value;
    changesSelected = null;
    changesShown = "";
    diffShown = "";
    $("#ch-diff").hidden = true;
    renderScope();
    void refreshChanges(false);
  });

  $("#ch-rollback").addEventListener("click", async () => {
    const s = changesFor;
    const sha = changesScope;
    if (!s || !sha) return;
    if (!(await askToConfirm("Roll the files back to how they were before this prompt? What they are now is saved as a checkpoint first, so you can come back.", "Roll back"))) return;
    try {
      await invoke("git_rollback", { dir: dirOf(s.opts), key: deps.yard().key(s), sha });
      toast(s.el, "Rolled back. Tell Claude: its picture of the files is now out of date.");
    } catch (err) {
      showShipMsg(`Couldn't roll back: ${String(err)}`, true);
    }
    changesScope = "";
    checkpointsShown = "";
    void refreshChanges(false);
  });

  $("#ch-fork").addEventListener("click", async () => {
    const s = changesFor;
    const sha = changesScope;
    if (!s || !sha) return;
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const name = `fork-${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    // The conversation comes along, as it was before that prompt: the new session
    // remembers everything up to there and nothing after.
    let resumeId: string | undefined;
    try {
      await invoke("git_worktree_add", { cwd: s.opts.cwd, name, from: sha });
      const [list, wt] = await Promise.all([
        invoke<Checkpoint[]>("git_checkpoints", { dir: dirOf(s.opts), key: deps.yard().key(s) }).catch(() => []),
        invoke<WorktreeInfo | null>("worktree_info", { cwd: s.opts.cwd, name }).catch(() => null),
      ]);
      const at = list.find((c) => c.sha === sha)?.atMs;
      const id = crypto.randomUUID();
      if (at && wt && s.opts.conversationId) {
        const copied = await invoke<boolean>("conversation_fork", { cwd: dirOf(s.opts), id: s.opts.conversationId, toCwd: wt.path, newId: id, beforeMs: at }).catch(() => false);
        if (copied) resumeId = id;
      }
    } catch (err) {
      return showShipMsg(`Couldn't branch off: ${String(err)}`, true);
    }
    deps.startSession({
      ...deps.defaultsFor(s.opts.cwd),
      cwd: s.opts.cwd,
      conversation: resumeId ? "resume" : "new",
      resumeId,
      worktree: name,
      name: `${displayName(s.opts)} · fork`,
      color: s.opts.color,
    });
  });

  $("#ch-diff").addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".hunk-revert");
    const s = changesFor;
    if (!btn || !s || !changesSelected) return;
    const patch = hunkPatch(diffText, Number(btn.dataset.at));
    if (!patch) return showShipMsg("This part can't be reverted on its own.", true);
    btn.disabled = true;
    try {
      await deps.yard().snapshot(s, `Before reverting part of ${basename(changesSelected)}`);
      await invoke("git_revert_hunk", { dir: dirOf(s.opts), patch });
      showShipMsg("Reverted that part. A checkpoint from just before is in the list above.");
    } catch (err) {
      showShipMsg(`Couldn't revert it: ${String(err).split("\n")[0]}`, true);
    }
    diffShown = "";
    checkpointsShown = "";
    void refreshChanges(false);
  });

  $("#ch-diff").addEventListener("mouseover", (e) => {
    const line = (e.target as HTMLElement).closest<HTMLElement>("div[data-ln]");
    if (line && commentBtn.parentElement !== line && changesFor?.running) line.prepend(commentBtn);
  });
  commentBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const line = commentBtn.parentElement;
    if (line) openCommentEditor(line);
  });

  $("#ch-review-send").addEventListener("click", () => {
    const s = changesFor;
    const list = s ? reviews.get(s) : undefined;
    if (!s || !list?.length || !s.running) return;
    s.sendPrompt(reviewPrompt(list));
    reviews.delete(s);
    $("#ch-diff").querySelectorAll(".cmt-saved").forEach((x) => x.remove());
    renderReview();
    toast(s.el, `Sent ${list.length} comment${list.length === 1 ? "" : "s"} to Claude`);
  });
  $("#ch-review-discard").addEventListener("click", () => {
    if (changesFor) reviews.delete(changesFor);
    $("#ch-diff").querySelectorAll(".cmt-saved").forEach((x) => x.remove());
    renderReview();
  });

  $("#ch-commit").addEventListener("click", () => {
    const st = changesState;
    if (!st?.files.length || !changesFor) return;
    $("#cm-hint").textContent = `Commits all ${st.files.length} changed file${st.files.length === 1 ? "" : "s"}${st.branch ? ` on ${st.branch}` : ""}.`;
    $<HTMLInputElement>("#cm-push").disabled = !st.hasRemote;
    if (!st.hasRemote) $<HTMLInputElement>("#cm-push").checked = false;
    const dlg = $<HTMLDialogElement>("#commit-dialog");
    dlg.returnValue = "";
    dlg.showModal();
    $<HTMLTextAreaElement>("#cm-text").focus();
  });
  $<HTMLTextAreaElement>("#cm-text").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      $<HTMLFormElement>("#commit-form").requestSubmit($("#commit-form button.primary"));
    }
  });
  $<HTMLDialogElement>("#commit-dialog").addEventListener("close", async () => {
    const dlg = $<HTMLDialogElement>("#commit-dialog");
    const s = changesFor;
    const message = $<HTMLTextAreaElement>("#cm-text").value;
    if (dlg.returnValue !== "ok" || !s || !message.trim()) return;
    const andPush = $<HTMLInputElement>("#cm-push").checked;
    store.set("commit", { push: andPush });
    shipBusy = true;
    renderShip();
    showShipMsg("Committing…");
    try {
      const summary = await invoke<string>("git_commit", { dir: dirOf(s.opts), message });
      $<HTMLTextAreaElement>("#cm-text").value = "";
      if (changesFor === s) showShipMsg(`Committed ${summary}`);
      shipBusy = false;
      if (andPush) await pushNow(s);
    } catch (err) {
      if (changesFor === s) showShipMsg(`Commit failed: ${String(err)}`, true);
    } finally {
      shipBusy = false;
      renderShip();
      void refreshChanges(false);
    }
  });
  $("#ch-push").addEventListener("click", () => changesFor && void pushNow(changesFor));
  $("#ch-pr").addEventListener("click", () => {
    const s = changesFor;
    if (!s?.running) return;
    s.sendPrompt(
      "Open a pull request for this branch: commit anything still outstanding, push the branch, then create the PR with a clear title and a description of what changed and why. Reply with its link.",
    );
    toast(s.el, "Asked Claude to open a pull request");
  });
  $<HTMLInputElement>("#cm-push").checked = store.get("commit", { push: false }).push;

  // Refresh while open and the window is in front: every 4 s, or at least 20x as long as
  // the last refresh took, so a very large repository doesn't keep git busy.
  setInterval(() => {
    if (!changesOpen() || document.hidden || !deps.focused()) return;
    if (performance.now() - changesLast >= Math.max(4000, changesCostMs * 20)) void refreshChanges(false);
  }, 1000);
  $("#tb-changes").addEventListener("click", () => toggleChanges());
  $("#ch-close").addEventListener("click", () => toggleChanges(false));
  $("#ch-refresh").addEventListener("click", () => void refreshChanges(false));
}
