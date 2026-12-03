// The history dialog: past conversations of every project, to reopen one.
import { invoke } from "@tauri-apps/api/core";

import type { Session } from "./main";
import { $, type Conversation, basename, icon, timeAgo } from "./ui";
import type { LaunchOptions } from "./yard/index";

// ---------- conversation history (every project) ----------

/** What the dialog needs from the shell. */
export interface HistoryDeps {
  startSession(opts: LaunchOptions, background?: boolean): Session;
  defaultsFor(cwd: string): Omit<LaunchOptions, "cwd" | "resumeId" | "resumeTitle">;
}
let deps: HistoryDeps;

interface HistoryItem extends Conversation {
  cwd?: string;
}
let history: HistoryItem[] = [];
let historyPick = 0;

export async function openHistory() {
  const dlg = $<HTMLDialogElement>("#history-dialog");
  const input = $<HTMLInputElement>("#hist-q");
  input.value = "";
  $("#hist-list").innerHTML = "";
  $("#hist-hint").textContent = "Loading…";
  dlg.returnValue = "";
  dlg.showModal();
  input.focus();
  history = await invoke<HistoryItem[]>("list_all_conversations", { limit: 400 }).catch(() => []);
  renderHistory();
}

function historyMatches(): HistoryItem[] {
  const q = $<HTMLInputElement>("#hist-q").value.trim().toLowerCase();
  if (!q) return history;
  const words = q.split(/\s+/);
  return history.filter((h) => {
    const hay = `${h.title} ${h.cwd ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

function renderHistory() {
  const items = historyMatches();
  historyPick = Math.min(historyPick, Math.max(0, items.length - 1));
  $("#hist-hint").textContent = history.length
    ? `${items.length} of ${history.length} conversations`
    : "No conversations found in ~/.claude/projects.";
  const frag = document.createDocumentFragment();
  items.slice(0, 200).forEach((h, i) => {
    const li = document.createElement("li");
    li.className = i === historyPick ? "on" : "";
    li.innerHTML = `${icon("history")}<span class="meta"><span class="name"></span><span class="sub"></span></span>`;
    li.querySelector(".name")!.textContent = h.title;
    li.querySelector(".sub")!.textContent = `${h.cwd ? basename(h.cwd) : "unknown folder"} · ${timeAgo(h.modifiedMs)}${h.cwd ? ` · ${h.cwd}` : ""}`;
    li.addEventListener("click", () => {
      historyPick = i;
      $("#hist-list").querySelectorAll("li").forEach((x, j) => x.classList.toggle("on", j === i));
    });
    li.addEventListener("dblclick", () => openHistoryItem(h));
    frag.appendChild(li);
  });
  $("#hist-list").replaceChildren(frag);
}

function openHistoryItem(h: HistoryItem) {
  $<HTMLDialogElement>("#history-dialog").close("cancel");
  if (!h.cwd) return;
  deps.startSession({ ...deps.defaultsFor(h.cwd), cwd: h.cwd, conversation: "resume", resumeId: h.id, resumeTitle: h.title });
}

export function initHistory(d: HistoryDeps) {
  deps = d;

  $("#hist-q").addEventListener("input", () => {
    historyPick = 0;
    renderHistory();
  });
  $("#hist-q").addEventListener("keydown", (e) => {
    const items = historyMatches();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      historyPick = Math.max(0, Math.min(items.length - 1, historyPick + (e.key === "ArrowDown" ? 1 : -1)));
      renderHistory();
      $("#hist-list").querySelector("li.on")?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (items[historyPick]) openHistoryItem(items[historyPick]);
    }
  });
  $("#history-btn").addEventListener("click", () => void openHistory());
}
