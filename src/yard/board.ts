// Board: sessions by status, and the GitHub issues that could be started.
import { invoke } from "@tauri-apps/api/core";

import { excerpt } from "../yard";
import { $, button, h, MAX_SESSIONS } from "./core";
import type { Ctx, Sess } from "./types";

interface Issue {
  number: number;
  title: string;
  url: string;
  body: string;
  labels: string[];
}

export function initBoard(y: Ctx): Pick<Ctx, "renderBoard" | "openBoard"> {
  const { host, X } = y;

  // ---------- board ----------

  const boardDlg = $<HTMLDialogElement>("#board-dialog");
  const COLUMNS = ["Needs you", "Working", "Review", "Idle", "Landed"] as const;
  let issues: Issue[] | null = null;
  let issuesError = "";
  let issuesFor = "";

  function columnOf(s: Sess): (typeof COLUMNS)[number] {
    if (X(s).perm || s.state === "blocked") return "Needs you";
    if (s.state === "working") return "Working";
    if (s.opts.landed) return "Landed";
    if (s.attention || s.state === "done" || !s.running) return "Review";
    return "Idle";
  }

  function renderBoard() {
    if (!boardDlg.open) return;
    const cols = $("#bd-cols");
    const frag = document.createDocumentFragment();
    for (const name of COLUMNS) {
      const list = host.sessions.filter((s) => columnOf(s) === name);
      const col = h("section", "bd-col");
      col.dataset.col = name;
      const head = h("header");
      head.append(h("span", "", name), h("span", "bd-n", list.length ? String(list.length) : ""));
      col.append(head);
      for (const s of list) {
        const x = X(s);
        const card = button("", "bd-card", () => {
          boardDlg.close();
          host.activate(s);
        });
        const color = s.opts.color ? host.colors[s.opts.color] : "";
        if (color) card.style.setProperty("--session-color", color);
        card.classList.toggle("colored", !!color);
        const done = s.todos.filter((t) => t.status === "completed").length;
        const sub = x.perm ? `Wants to use ${x.perm.tool}` : (s.statusDetail() ?? (host.stateLabel(s) || (s.running ? "Starting…" : "Ended")));
        const foot = h("span", "bd-foot");
        if (s.branch) foot.append(h("span", "bd-branch", s.branch));
        if (s.todos.length) foot.append(h("span", "", `${done}/${s.todos.length}`));
        if (s.opts.queue?.length) foot.append(h("span", "", `${s.opts.queue.length} queued`));
        if (x.clashes.length) foot.append(h("span", "bd-warn", "clash"));
        if (x.warn.loop || x.warn.stuck) foot.append(h("span", "bd-warn", x.warn.loop ? "looping?" : "stuck?"));
        if (x.check && x.check.state !== "running") foot.append(h("span", x.check.state === "ok" ? "bd-ok" : "bd-warn", x.check.state === "ok" ? "check ✓" : "check ✗"));
        card.append(h("span", "bd-name", host.name(s)), h("span", "bd-sub", excerpt(sub, 110)), foot);
        col.append(card);
      }
      frag.append(col);
    }
    // Issues: the work that hasn't started yet.
    const col = h("section", "bd-col bd-issues");
    const head = h("header");
    head.append(h("span", "", "Issues"), h("span", "bd-n", issues?.length ? String(issues.length) : ""));
    col.append(head);
    if (issues === null) col.append(h("p", "hint", issuesError || (issuesFor ? "Loading…" : "Open a session in a GitHub repository to list its issues.")));
    else if (!issues.length) col.append(h("p", "hint", "No open issues."));
    for (const it of issues ?? []) {
      const taken = host.sessions.some((s) => s.opts.worktree === `issue-${it.number}` && s.opts.cwd === issuesFor);
      const card = h("div", "bd-card bd-issue");
      const foot = h("span", "bd-foot");
      for (const l of it.labels.slice(0, 3)) foot.append(h("span", "", l));
      const start = button(taken ? "Started" : "Start", "btn small", () => startIssue(it));
      start.disabled = taken;
      foot.append(start);
      card.append(h("span", "bd-name", `#${it.number} ${it.title}`), foot);
      col.append(card);
    }
    frag.append(col);
    cols.replaceChildren(frag);
  }

  function startIssue(it: Issue) {
    if (host.sessions.length >= MAX_SESSIONS) return;
    const cwd = issuesFor;
    boardDlg.close();
    host.start({
      ...host.defaultsFor(cwd),
      cwd,
      conversation: "new",
      worktree: `issue-${it.number}`,
      name: excerpt(`#${it.number} ${it.title}`, 48),
      prompt: `Work on GitHub issue #${it.number}: ${it.title}\n\n${it.body.trim() || "(The issue has no description.)"}\n\n${it.url}\n\nRead the issue's discussion with \`gh issue view ${it.number} --comments\` if you need more. Make the change, run the project's tests, and commit with a message that references #${it.number}. Don't push or open a pull request until I ask.`,
    });
  }

  function openBoard() {
    if (boardDlg.open) return boardDlg.close();
    if (document.querySelector("dialog[open]")) return;
    boardDlg.showModal();
    const cwd = host.active()?.opts.cwd ?? host.sessions[0]?.opts.cwd ?? "";
    if (cwd && cwd !== issuesFor) {
      issuesFor = cwd;
      issues = null;
      issuesError = "";
      void invoke<Issue[] | null>("gh_issues", { dir: cwd })
        .then((list) => {
          if (issuesFor !== cwd) return;
          if (list) issues = list;
          else issuesError = "Issues aren't available here.";
        })
        .catch((err) => issuesFor === cwd && (issuesError = String(err).split("\n")[0].slice(0, 200)))
        .finally(renderBoard);
    }
    renderBoard();
  }
  $("#tb-board").addEventListener("click", openBoard);
  boardDlg.addEventListener("click", (e) => e.target === boardDlg && boardDlg.close());

  return { renderBoard, openBoard };
}
