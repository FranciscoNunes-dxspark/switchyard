// The yard: what Switchyard adds on top of side-by-side sessions so that many of them
// can run without you watching each one.
//
//   bridge        Claude Code's hooks (and, for a conductor session, its tools) reach the
//                 app through the backend (src-tauri/src/bridge.rs); every request is
//                 answered here
//   inbox         everything waiting on you, in one list, answered from the keyboard
//   rules         "always allow" answers that hold in every session of a project
//   queue         prompts sent when a session finishes its turn; held while the plan's
//                 limit is used up
//   chains        after a turn: run the project's check and send failures back; hand
//                 the changes to another session for review
//   interlocking  two sessions never edit the same file at the same time; a session can
//                 be given a territory
//   forecast      sessions in different work trees that are heading for a merge conflict
//   race          one prompt in several work trees; keep the best
//   merge train   rebase, check and fast-forward finished work trees, one after another
//   conductor     a session that can start and steer other sessions
//   recipe        what a fresh work tree needs before it runs (.env, dependencies, a port)
//   watchdog      stuck, looping, or nearly out of context
//   board, crews, "while you were away", standup
//
// main.ts owns the sessions and calls in through the object `initYard` returns.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import type { Todo } from "./docs";
import {
  type Digest,
  type Rule,
  EDIT_TOOLS,
  denyToolReply,
  digestEmpty,
  digestLine,
  editRefusal,
  excerpt,
  limitHoldUntil,
  matchRule,
  normalPath,
  permissionReply,
  relativeTo,
  ruleFor,
  shellWrites,
  summaryPrompt,
  ruleLabel,
  slug,
  stamp,
  territoryParts,
  toolSubject,
} from "./yard";

// ---------- what main.ts provides ----------

export type ConversationMode = "new" | "continue" | "resume";

export interface LaunchOptions {
  cwd: string;
  model: string;
  permissionMode: string;
  conversation: ConversationMode;
  resumeId?: string;
  resumeTitle?: string;
  /** Claude Code's id for this session's conversation, so it can be reopened exactly. */
  conversationId?: string;
  extra: string;
  /** Display name chosen by the user (also passed to Claude Code as --name). */
  name?: string;
  /** Colour tag (a SESSION_COLORS key). */
  color?: string;
  /** Run in a git worktree of this name (Claude Code's --worktree). */
  worktree?: string;
  /** Where the session actually runs: the worktree's folder, once known. */
  workdir?: string;
  /** Names this session's checkpoints (and other sessions' references to it). */
  ck?: string;
  /** The prompt a new session starts with (given to `claude` itself). */
  prompt?: string;
  /** Prompts waiting for the session to finish its turn. */
  queue?: string[];
  /** After each turn, run the project's check and send failures back. */
  autoCheck?: boolean;
  /** `ck` of the session asked to review this one's changes when it finishes. */
  reviewer?: string;
  /** May start and steer other sessions (Switchyard's tools are added to it). */
  conductor?: boolean;
  /** The PORT this session's dev servers get. */
  port?: number;
  /** The race it's a lane of. */
  race?: string;
  /** Its branch was landed by the merge train. */
  landed?: boolean;
  /** Folders (relative, comma-separated) it may edit; everything when empty. */
  territory?: string;
  /** The work tree's setup recipe has run. */
  setupDone?: boolean;
}

export type ProgramState = "working" | "blocked" | "idle" | "done";

/** A session, as the yard sees it (main.ts's Session). */
export interface Sess {
  readonly uid: number;
  readonly opts: LaunchOptions;
  readonly el: HTMLDivElement;
  readonly tab: HTMLLIElement;
  readonly pty: number | null;
  readonly running: boolean;
  state: ProgramState | null;
  statusSupported: boolean;
  attention: boolean;
  branch: string | null;
  todos: Todo[];
  sendPrompt(text: string): void;
  flagAttention(what: string, detail?: string): void;
  clearAttention(): void;
  blockedKind(): string | undefined;
  /** What Claude says it's doing, or is asking. */
  statusDetail(): string | undefined;
  focus(): void;
  /** Claude just did something (a hook said so): re-read its status, usage and documents soon. */
  nudge(branch: boolean): void;
}

interface LimitWindow {
  used_percentage: number;
  resets_at: number;
}

export interface Host {
  sessions: Sess[];
  active(): Sess | null;
  focused(): boolean;
  activate(s: Sess): void;
  start(opts: LaunchOptions, background?: boolean): Sess;
  close(s: Sess, force?: boolean): Promise<void>;
  save(): void;
  toast(where: HTMLElement, message: string): void;
  confirm(message: string, okLabel: string): Promise<boolean>;
  name(s: Sess): string;
  dir(s: Sess): string;
  defaultsFor(cwd: string): Pick<LaunchOptions, "model" | "permissionMode" | "extra">;
  stateLabel(s: Sess): string;
  limits(): { five_hour?: LimitWindow; seven_day?: LimitWindow } | null;
  /** The `claude` program set in Settings, if any. */
  binary(): string | null;
  notify(title: string, body: string): void;
  openChanges(): void;
  setLayout(layout: string): void;
  interlock(): boolean;
  /** How full the session's context is (0–100), when known. */
  contextPct(s: Sess): number | null;
  colors: Record<string, string>;
}

export interface PaletteEntry {
  label: string;
  hint?: string;
  run: () => void;
}

export interface Yard {
  /** Fills in what a new session needs before it exists (its key, its port). */
  prepare(opts: LaunchOptions): void;
  spawnExtras(s: Sess): { env: Record<string, string>; conductor: boolean };
  onStarted(s: Sess): void;
  onState(s: Sess, prev: ProgramState | null, next: ProgramState | null): void;
  onExit(s: Sess): void;
  onClose(s: Sess): void;
  onActivate(s: Sess): void;
  onFocus(): void;
  onInput(s: Sess): void;
  onAttention(): void;
  enqueue(s: Sess, text: string): void;
  snapshot(s: Sess, label: string): Promise<void>;
  key(s: Sess): string;
  palette(): PaletteEntry[];
  openInbox(): void;
  openBoard(): void;
  openQueue(s: Sess): void;
}

// ---------- small helpers ----------

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const icon = (name: string) => `<svg class="ic"><use href="#i-${name}" /></svg>`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const basename = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

function button(label: string, cls: string, run: (e: MouseEvent) => void, title = ""): HTMLButtonElement {
  const b = h("button", cls, label);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", run);
  return b;
}

/** A backend command; `null` when it fails (not a git repository, an old git, …). */
async function call<T>(cmd: string, args: Record<string, unknown>): Promise<T | null> {
  try {
    return ((await invoke<T>(cmd, args)) ?? null) as T | null;
  } catch {
    return null;
  }
}

const store = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage unavailable */
    }
  },
};

// ---------- per-project settings ----------

export interface Project {
  /** The command that says whether the work is good (tests, a build). */
  check: string;
  /** Run in each new work tree before it's used. */
  setup: string;
  /** Untracked files copied into each new work tree. */
  copy: string;
  /** Work tree sessions get PORT = this + n; 0 leaves PORT alone. */
  port: number;
}

const NO_PROJECT: Project = { check: "", setup: "", copy: ".env, .env.local", port: 0 };

function project(cwd: string): Project {
  return { ...NO_PROJECT, ...store.get<Record<string, Partial<Project>>>("projects", {})[cwd] };
}

interface ScriptResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

interface GitChange {
  path: string;
  status: string;
  added: number | null;
  removed: number | null;
  binary: boolean;
}

interface LandInfo {
  branch: string;
  root: string;
  target: string;
  clean: boolean;
  ahead: number;
  behind: number;
}

interface Issue {
  number: number;
  title: string;
  url: string;
  body: string;
  labels: string[];
}

interface Crew {
  name: string;
  members: Pick<LaunchOptions, "cwd" | "model" | "permissionMode" | "extra" | "name" | "color" | "conductor">[];
}

/** What the yard keeps about a session while the app runs. */
interface Extra {
  /** A permission request waiting for the user's answer. */
  perm: { tool: string; input: unknown; at: number; answer: (reply: string) => void } | null;
  /** Files edited in the turn it's in (see `editRefusal`). */
  held: Set<string>;
  inTurn: boolean;
  /** Claude's Stop hook fired and nothing was sent since. */
  stopped: boolean;
  lastHook: number;
  turnStart: number;
  commands: Map<string, number>;
  /** Rounds of check → feedback in the current chain. */
  tries: number;
  /** The prompt in flight came from the yard (check feedback), not the user. */
  auto: boolean;
  sentAt: number;
  holdUntil: number;
  lastSeen: number;
  clashes: { other: Sess; files: string[] }[];
  warn: { stuck?: boolean; context?: boolean; loop?: string };
  setup: { state: "running" | "ok" | "failed"; output: string } | null;
  check: { state: "running" | "ok" | "failed"; output: string } | null;
  /** The merge train is driving it: chains stay out of the way. */
  train: boolean;
  waiters: (() => void)[];
  bar: HTMLElement | null;
  away: HTMLElement | null;
}

const AWAY_MS = 3 * 60_000;
const STUCK_MS = 10 * 60_000;
const MAX_SESSIONS = 12;
const LETTERS = "abcdefgh";

export function initYard(host: Host): Yard {
  const extras = new WeakMap<Sess, Extra>();
  const X = (s: Sess): Extra => {
    let x = extras.get(s);
    if (!x) {
      x = {
        perm: null,
        held: new Set(),
        inTurn: false,
        stopped: false,
        lastHook: Date.now(),
        turnStart: Date.now(),
        commands: new Map(),
        tries: 0,
        auto: false,
        sentAt: 0,
        holdUntil: 0,
        lastSeen: 0,
        clashes: [],
        warn: {},
        setup: null,
        check: null,
        train: false,
        waiters: [],
        bar: null,
        away: null,
      };
      extras.set(s, x);
    }
    return x;
  };
  const key = (s: Sess) => (s.opts.ck ??= crypto.randomUUID().replace(/-/g, "").slice(0, 16));
  const byKey = (ck?: string) => (ck ? host.sessions.find((s) => s.opts.ck === ck) : undefined);
  const envFor = (s: Sess): Record<string, string> => ({
    SWITCHYARD_ROOT: s.opts.cwd,
    ...(s.opts.port ? { PORT: String(s.opts.port) } : {}),
  });

  // ---------- popover ----------
  // One small card anchored to what opened it: the queue, a clash, a failed setup.

  const pop = $("#yard-pop");
  let popAnchor: HTMLElement | null = null;
  let popRender: (() => void) | null = null;

  function closePop() {
    pop.hidden = true;
    popAnchor = null;
    popRender = null;
  }

  function placePop() {
    if (!popAnchor?.isConnected) return closePop();
    const r = popAnchor.getBoundingClientRect();
    pop.hidden = false;
    const w = pop.offsetWidth;
    const hgt = pop.offsetHeight;
    pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
    pop.style.top = `${r.bottom + 6 + hgt > innerHeight - 8 ? Math.max(8, r.top - hgt - 6) : r.bottom + 6}px`;
  }

  /** Opens the card under `anchor` (or closes it, if that's what is open). */
  function openPop(anchor: HTMLElement, render: () => void) {
    if (popAnchor === anchor && !pop.hidden) return closePop();
    popAnchor = anchor;
    popRender = render;
    render();
    placePop();
  }

  const refreshPop = () => {
    if (!popRender || pop.hidden) return;
    // Rebuilding the card under someone typing in it would take their text and focus.
    if (pop.contains(document.activeElement) && document.activeElement?.matches("textarea, input")) return;
    popRender();
    placePop();
  };

  document.addEventListener("pointerdown", (e) => {
    const t = e.target as HTMLElement;
    if (!pop.hidden && !pop.contains(t) && !popAnchor?.contains(t)) closePop();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !pop.hidden) {
      closePop();
      host.active()?.focus();
    }
  });
  window.addEventListener("resize", closePop);

  // ---------- chips on a pane's header ----------

  function renderChips(s: Sess) {
    const box = s.el.querySelector<HTMLElement>(".yard-chips");
    if (!box) return;
    const x = X(s);
    const chips: HTMLElement[] = [];
    const chip = (cls: string, html: string, title: string, run?: (e: MouseEvent) => void) => {
      const c = h(run ? "button" : "span", `ychip ${cls}`);
      c.innerHTML = html;
      c.title = title;
      if (run) c.addEventListener("click", (e) => (e.stopPropagation(), run(e as MouseEvent)));
      chips.push(c);
      return c;
    };
    const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

    if (x.setup && x.setup.state !== "ok") {
      const failed = x.setup.state === "failed";
      chip(failed ? "bad" : "busy", failed ? "Setup failed" : "Setting up…", failed ? "The work tree's setup failed: click for its output" : "Running the project's work tree setup", (e) =>
        showOutput(e.currentTarget as HTMLElement, "Work tree setup", x.setup?.output ?? ""),
      );
    }
    if (x.check) {
      const st = x.check.state;
      chip(st === "failed" ? "bad" : st === "ok" ? "ok" : "busy", st === "running" ? "Checking…" : st === "ok" ? "Check passed" : "Check failed", "The project's check: click for its output", (e) =>
        showOutput(e.currentTarget as HTMLElement, `Check: ${project(s.opts.cwd).check}`, x.check?.output ?? ""),
      );
    }
    if (x.clashes.length) {
      const n = new Set(x.clashes.flatMap((c) => c.files)).size;
      chip("warn", `${icon("warn")}${plural(n, "clash", "clashes")}`, "Heading for a merge conflict with another session: click for the files", (e) =>
        openPop(e.currentTarget as HTMLElement, () => {
          pop.className = "limit-pop yard-pop";
          pop.replaceChildren(h("div", "lp-head", "Conflict forecast"));
          for (const c of x.clashes) {
            const row = h("div", "yp-block");
            row.append(h("div", "yp-strong", `With ${host.name(c.other)}`), h("div", "yp-mono", c.files.join("\n")));
            pop.append(row);
          }
          pop.append(h("div", "hint", "Both sessions changed these files in different work trees. Whichever lands second will have to merge."));
        }),
      );
    }
    const warn = x.warn.loop ? "Looping?" : x.warn.stuck ? "Stuck?" : x.warn.context ? "Context nearly full" : "";
    if (warn) {
      chip(
        "warn",
        `${icon("warn")}${warn}`,
        x.warn.loop
          ? `It ran the same command 5 times this turn: ${x.warn.loop}`
          : x.warn.stuck
            ? "Working, but no tool call for 10 minutes. It may be waiting on a long command, or stuck."
            : "Over 90% of the context is used. /compact frees room before Claude has to.",
      );
    }
    if (s.opts.landed) chip("ok", "Landed", "The merge train landed this branch");
    if (s.opts.territory) chip("", esc(`Only ${territoryParts(s.opts.territory).join(", ")}`), "This session's territory: it can't edit files elsewhere");
    const q = s.opts.queue?.length ?? 0;
    const held = q > 0 && x.holdUntil > Date.now();
    const auto = !!s.opts.autoCheck || !!byKey(s.opts.reviewer);
    const qc = chip(
      `queue${q ? " has" : ""}${auto ? " auto" : ""}`,
      `${icon("queue")}${q ? `<b>${q}</b>` : ""}${held ? `<span>until ${clock(x.holdUntil)}</span>` : ""}`,
      held
        ? `${plural(q, "prompt")} queued; held until the plan's limit resets at ${clock(x.holdUntil)}`
        : q
          ? `${plural(q, "prompt")} queued for when Claude finishes`
          : "Queue a prompt for when Claude finishes · automation",
      () => openQueue(s),
    );
    qc.dataset.act = "queue";
    box.replaceChildren(...chips);
    s.tab.classList.toggle("warned", !!warn || x.clashes.length > 0);
    refreshViews();
  }

  function showOutput(anchor: HTMLElement, title: string, output: string) {
    openPop(anchor, () => {
      pop.className = "limit-pop yard-pop wide";
      pop.replaceChildren(h("div", "lp-head", title), h("pre", "yp-output", output.trim() || "(no output)"));
    });
  }

  // ---------- queue ----------

  function ready(s: Sess): boolean {
    const x = X(s);
    if (!s.running || x.perm || Date.now() - x.sentAt < 3000) return false;
    // An older Claude Code doesn't report its state: its Stop hook says a turn ended.
    return s.statusSupported ? s.state === "idle" || s.state === "done" : x.stopped;
  }

  /** Sends the next queued prompt if the session is ready for one. */
  function pump(s: Sess) {
    const q = s.opts.queue;
    if (!q?.length || !ready(s)) return;
    const x = X(s);
    const hold = limitHoldUntil(host.limits(), Date.now());
    if (hold) {
      if (x.holdUntil !== hold) {
        x.holdUntil = hold;
        renderChips(s);
      }
      return;
    }
    x.holdUntil = 0;
    const text = q.shift()!;
    if (!q.length) delete s.opts.queue;
    host.save();
    send(s, text);
    renderChips(s);
  }

  function send(s: Sess, text: string) {
    const x = X(s);
    x.sentAt = Date.now();
    x.stopped = false;
    s.sendPrompt(text);
  }

  function enqueue(s: Sess, text: string) {
    if (!text.trim()) return;
    (s.opts.queue ??= []).push(text.trim());
    host.save();
    renderChips(s);
    pump(s);
  }

  function openQueue(s: Sess) {
    const anchor = s.el.querySelector<HTMLElement>('.ychip[data-act="queue"]') ?? s.el.querySelector<HTMLElement>(".pane-head")!;
    if (popAnchor === anchor && !pop.hidden) return closePop();
    openPop(anchor, () => renderQueue(s));
    pop.querySelector("textarea")?.focus();
  }

  function renderQueue(s: Sess) {
    const x = X(s);
    const proj = project(s.opts.cwd);
    pop.className = "limit-pop yard-pop queue-pop";
    pop.replaceChildren(h("div", "lp-head", `Queue · ${host.name(s)}`));
    const q = s.opts.queue ?? [];
    if (q.length) {
      const list = h("ol", "q-list");
      q.forEach((text, i) => {
        const li = h("li");
        li.append(h("span", "", excerpt(text, 160)));
        const del = button("", "icon-btn", () => {
          q.splice(i, 1);
          if (!q.length) delete s.opts.queue;
          host.save();
          renderChips(s);
        }, "Remove");
        del.innerHTML = icon("x");
        li.append(del);
        list.append(li);
      });
      pop.append(list);
      if (x.holdUntil > Date.now()) pop.append(h("div", "yp-note", `The plan's limit is used up: held until it resets at ${clock(x.holdUntil)}.`));
    }
    const ta = h("textarea");
    ta.rows = 3;
    ta.placeholder = "Next prompt: sent when Claude finishes its turn";
    ta.spellcheck = false;
    const add = () => {
      const text = ta.value;
      ta.value = "";
      enqueue(s, text);
      ta.blur();
      refreshPop();
      pop.querySelector("textarea")?.focus();
    };
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        add();
      } else if (e.key === "Escape") {
        closePop();
        s.focus();
      }
    });
    const row = h("div", "q-add");
    row.append(h("span", "hint", navigator.platform.toUpperCase().includes("MAC") ? "⌘↵ to queue" : "Ctrl+↵ to queue"), button("Queue", "btn small primary", add));
    pop.append(ta, row, h("div", "lp-head", "When a turn ends"));

    const check = h("label", "q-opt");
    const box = h("input");
    box.type = "checkbox";
    box.checked = !!s.opts.autoCheck;
    box.disabled = !proj.check;
    box.addEventListener("change", () => {
      s.opts.autoCheck = box.checked || undefined;
      host.save();
      renderChips(s);
    });
    const label = h("span");
    label.append(
      "Run the check and send failures back to Claude, up to 3 rounds",
      h("small", "", proj.check ? proj.check : "This project has no check command yet."),
    );
    check.append(box, label);
    pop.append(check);
    if (!proj.check) pop.append(button("Set a check command…", "btn small", () => (closePop(), openProject(s.opts.cwd))));

    const rev = h("label", "q-opt col");
    const sel = h("select", "select");
    sel.append(new Option("Nobody", ""));
    for (const o of host.sessions) if (o !== s) sel.append(new Option(host.name(o), key(o)));
    sel.value = byKey(s.opts.reviewer) ? s.opts.reviewer! : "";
    sel.addEventListener("change", () => {
      s.opts.reviewer = sel.value || undefined;
      host.save();
      renderChips(s);
    });
    rev.append(h("span", "", "Then ask another session to review the changes"), sel);
    pop.append(rev);

    const ter = h("label", "q-opt col");
    const tin = h("input");
    tin.placeholder = "e.g. src/api, docs (empty: anywhere)";
    tin.spellcheck = false;
    tin.value = s.opts.territory ?? "";
    tin.addEventListener("keydown", (e) => e.stopPropagation());
    tin.addEventListener("change", () => {
      s.opts.territory = territoryParts(tin.value).join(", ") || undefined;
      host.save();
      renderChips(s);
    });
    ter.append(h("span", "", "Territory: the only folders this session may edit"), tin);
    pop.append(ter);
  }

  // ---------- chains: what happens when a turn ends ----------

  async function runCheck(s: Sess): Promise<ScriptResult | null> {
    const cmd = project(s.opts.cwd).check;
    if (!cmd) return null;
    const x = X(s);
    x.check = { state: "running", output: "" };
    renderChips(s);
    const r = await call<ScriptResult>("run_script", { dir: host.dir(s), script: cmd, env: envFor(s), timeoutSecs: 900 });
    x.check = r ? { state: r.code === 0 ? "ok" : "failed", output: r.timedOut ? `${r.output}\n(timed out after 15 minutes)` : r.output } : null;
    renderChips(s);
    return r;
  }

  const checkFeedback = (cmd: string, r: ScriptResult) =>
    `The project's check failed (\`${cmd}\`, ${r.timedOut ? "timed out" : `exit code ${r.code ?? "unknown"}`}). Find the cause and fix it; don't weaken or skip the check. The end of its output:\n\n${r.output.slice(-6000).trim() || "(no output)"}`;

  function turnEnded(s: Sess) {
    const x = X(s);
    if (!x.inTurn) return;
    x.inTurn = false;
    x.held.clear();
    for (const w of x.waiters.splice(0)) w();
    void afterTurn(s);
    // What it just changed may now clash with another work tree.
    scheduleForecast(2000);
  }

  async function afterTurn(s: Sess) {
    const x = X(s);
    if (x.train) return;
    const proj = project(s.opts.cwd);
    if (proj.check && (s.opts.autoCheck || s.opts.race)) {
      const r = await runCheck(s);
      if (!host.sessions.includes(s)) return;
      if (r && r.code !== 0 && s.opts.autoCheck && s.running && !x.inTurn) {
        if (x.tries < 3) {
          x.tries++;
          x.auto = true;
          send(s, checkFeedback(proj.check, r));
          return;
        }
        s.flagAttention("couldn't get the check to pass", `${proj.check} still fails after 3 rounds`);
      }
    }
    if (s.opts.queue?.length) return pump(s);
    const reviewer = byKey(s.opts.reviewer);
    if (reviewer && reviewer !== s && reviewer.running) {
      const ch = await call<{ files: GitChange[]; branch: string | null }>("git_changes", { dir: host.dir(s) });
      if (ch?.files.length) {
        const files = ch.files.slice(0, 40).map((f) => `- ${f.path}`).join("\n");
        enqueue(
          reviewer,
          `Please review the changes another Claude session ("${host.name(s)}") just made in ${host.dir(s)}${ch.branch ? ` (branch ${ch.branch})` : ""}. Changed files:\n${files}\n\nRead them with \`git -C ${host.dir(s)} diff HEAD\` (and the new files directly). Don't edit anything there. Reply with concrete findings, most important first: bugs, missed cases, anything that doesn't do what it claims.`,
        );
        host.toast(s.el, `Asked ${host.name(reviewer)} to review`);
      }
    }
    scheduleForecast(2000);
    renderRaces();
  }

  /** Resolves when the session's current (or next) turn ends, it exits, or time runs out. */
  function waitTurn(s: Sess, timeoutMs = 45 * 60_000): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      X(s).waiters.push(done);
    });
  }

  // ---------- the bridge: hooks and tools ----------

  interface BridgeRequest {
    id: number;
    session: number;
    kind: "hook" | "tool";
    payload: Record<string, unknown> | null;
  }

  async function onBridge(req: BridgeRequest) {
    const reply = (text: string) => void invoke("bridge_reply", { id: req.id, reply: text }).catch(() => {});
    const s = host.sessions.find((x) => x.pty === req.session);
    if (!s || !req.payload) return reply("");
    try {
      if (req.kind === "hook") reply(await onHook(s, req.payload));
      else reply(JSON.stringify(await onTool(s, req.payload)));
    } catch (err) {
      console.error("bridge request failed:", err);
      reply(req.kind === "tool" ? JSON.stringify({ text: `Switchyard couldn't do that: ${err}`, isError: true }) : "");
    }
  }

  /** Answers one hook; an empty answer leaves the decision to Claude Code. */
  function onHook(s: Sess, p: Record<string, unknown>): string | Promise<string> {
    const x = X(s);
    x.lastHook = Date.now();
    const tool = String(p.tool_name ?? "");
    // A shell command may have switched branches; anything may have moved the status on.
    if (p.hook_event_name !== "PreToolUse") s.nudge(p.hook_event_name !== "PostToolUse" || tool === "Bash");
    const input = p.tool_input;
    switch (p.hook_event_name) {
      case "UserPromptSubmit": {
        x.inTurn = true;
        x.stopped = false;
        x.turnStart = Date.now();
        x.held.clear();
        x.commands.clear();
        if (x.warn.loop || x.warn.stuck) {
          x.warn.loop = undefined;
          x.warn.stuck = undefined;
          renderChips(s);
        }
        if (!x.auto) x.tries = 0;
        x.auto = false;
        // The files as they are before this prompt changes them: Claude is held until
        // the checkpoint is taken (a moment; three seconds at most on a huge project).
        return Promise.race([snapshot(s, typeof p.prompt === "string" ? p.prompt : "Prompt").catch(() => {}), sleep(3000)]).then(() => "");
      }
      case "PreToolUse": {
        if (tool === "Bash") {
          const cmd = toolSubject(tool, input).trim();
          const n = (x.commands.get(cmd) ?? 0) + 1;
          x.commands.set(cmd, n);
          if (cmd && n === 5 && !x.warn.loop) {
            x.warn.loop = excerpt(cmd, 120);
            s.flagAttention("ran the same command 5 times", x.warn.loop);
            renderChips(s);
          }
        } else if (!EDIT_TOOLS.includes(tool)) return "";
        // The files it's about to change: the tool's own, or what a shell command's text names.
        const files = tool === "Bash" ? shellWrites(toolSubject(tool, input)) : [toolSubject(tool, input)].filter(Boolean);
        if (!files.length) return "";
        const cwd = typeof p.cwd === "string" ? p.cwd : host.dir(s);
        const paths = files.map((f) => normalPath(f, cwd));
        const others = host.interlock()
          ? host.sessions.filter((o) => o !== s).map((o) => ({ name: host.name(o), busy: X(o).inTurn, held: X(o).held }))
          : [];
        for (const path of paths) {
          // A command may write its scratch files anywhere outside the project.
          const scratch = tool === "Bash" && relativeTo(path, host.dir(s)) == null;
          const refusal = editRefusal(path, host.dir(s), scratch ? undefined : s.opts.territory, others);
          if (refusal) {
            host.toast(s.el, `Held back ${tool === "Bash" ? "a command that changes" : "an edit to"} ${basename(path)}`);
            return denyToolReply(refusal);
          }
        }
        for (const path of paths) x.held.add(path);
        return "";
      }
      case "PermissionRequest": {
        if (matchRule(rules(), tool, input, s.opts.cwd)) return permissionReply(true);
        // Asked again before the last one was answered: that one goes to Claude's own dialog.
        x.perm?.answer("");
        return new Promise<string>((resolve) => {
          x.perm = { tool, input, at: Date.now(), answer: resolve };
          showPermission(s);
          s.flagAttention("needs your permission", `${tool}: ${excerpt(toolSubject(tool, input), 140)}`);
          refreshViews();
        });
      }
      case "Stop":
        x.stopped = true;
        if (!s.statusSupported) turnEnded(s);
        return "";
      default:
        return "";
    }
  }

  // ---------- permissions: rules, the pane's prompt ----------

  const rules = () => store.get<Rule[]>("rules", []);

  type Answer = "allow" | "always" | "deny" | "terminal";

  function answerPermission(s: Sess, how: Answer) {
    const x = X(s);
    const perm = x.perm;
    if (!perm) return;
    x.perm = null;
    if (how === "always") {
      const rule = ruleFor(perm.tool, perm.input, s.opts.cwd);
      if (!rules().some((r) => JSON.stringify(r) === JSON.stringify(rule))) store.set("rules", [...rules(), rule]);
    }
    perm.answer(how === "terminal" ? "" : permissionReply(how !== "deny", "The user said no to this in Switchyard. Ask what they'd like instead."));
    showPermission(s);
    s.clearAttention();
    refreshViews();
  }

  /** The pane's own prompt for a waiting permission request (or its removal). */
  function showPermission(s: Sess) {
    const x = X(s);
    x.bar?.remove();
    x.bar = null;
    const waiting = !!x.perm;
    for (const el of [s.el, s.tab]) el.classList.toggle("perm-wait", waiting);
    if (!x.perm) return;
    const { tool, input } = x.perm;
    const bar = h("div", "perm-bar");
    const text = h("div", "perm-text");
    text.append(h("b", "", `Claude wants to use ${tool}`), h("code", "", excerpt(toolSubject(tool, input), 400) || "(no details)"));
    const btns = h("div", "perm-btns");
    btns.append(
      button("Allow", "btn small primary", () => answerPermission(s, "allow")),
      button("Always allow", "btn small", () => answerPermission(s, "always"), tool === "Bash" ? "Never ask about this exact command in this project again" : `Never ask about ${tool} in this project again`),
      button("Deny", "btn small", () => answerPermission(s, "deny")),
      button("Answer in terminal", "btn small ghost", () => answerPermission(s, "terminal"), "Show Claude Code's own prompt, with all its options"),
    );
    bar.append(text, btns);
    s.el.append(bar);
    x.bar = bar;
  }

  // ---------- inbox ----------

  type ItemKind = "permission" | "question" | "blocked" | "finished" | "warning" | "ended";
  interface Item {
    s: Sess;
    kind: ItemKind;
    title: string;
    detail: string;
  }

  function inboxItems(): Item[] {
    const items: Item[] = [];
    for (const s of host.sessions) {
      const x = X(s);
      const name = host.name(s);
      if (x.perm) items.push({ s, kind: "permission", title: `${name} wants to use ${x.perm.tool}`, detail: toolSubject(x.perm.tool, x.perm.input) });
      else if (s.state === "blocked") {
        const q = s.blockedKind() === "question";
        items.push({ s, kind: q ? "question" : "blocked", title: q ? `${name} has a question` : `${name} is waiting for an answer in its terminal`, detail: s.statusDetail() ?? "" });
      } else if (x.warn.loop || x.warn.stuck) {
        items.push({ s, kind: "warning", title: `${name} may be ${x.warn.loop ? "going in circles" : "stuck"}`, detail: x.warn.loop ?? "No tool call for 10 minutes" });
      } else if (s.attention && s.running) {
        items.push({ s, kind: "finished", title: `${name} finished`, detail: s.statusDetail() ?? "" });
      } else if (s.attention) items.push({ s, kind: "ended", title: `${name} ended`, detail: host.dir(s) });
    }
    const order: ItemKind[] = ["permission", "question", "blocked", "warning", "finished", "ended"];
    return items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  }

  const inboxDlg = $<HTMLDialogElement>("#inbox-dialog");
  let inboxPick = 0;

  function renderInbox() {
    const items = inboxItems();
    const count = $("#inbox-count");
    count.textContent = items.length ? String(items.length) : "";
    count.hidden = !items.length;
    $("#tb-inbox").classList.toggle("news", items.some((i) => i.kind !== "finished" && i.kind !== "ended"));
    if (!inboxDlg.open) return;
    inboxPick = Math.max(0, Math.min(inboxPick, items.length - 1));
    const list = $("#in-list");
    const frag = document.createDocumentFragment();
    items.forEach((it, i) => {
      const li = h("li", i === inboxPick ? "on" : "");
      li.dataset.kind = it.kind;
      const color = it.s.opts.color ? host.colors[it.s.opts.color] : "";
      if (color) li.style.setProperty("--session-color", color);
      const meta = h("div", "in-meta");
      meta.append(h("span", "in-title", it.title));
      if (it.detail) meta.append(h(it.kind === "permission" ? "code" : "span", "in-detail", excerpt(it.detail, 300)));
      const acts = h("div", "in-acts");
      const act = (label: string, k: string, run: () => void, cls = "btn small") => {
        const b = button(label, cls, (e) => (e.stopPropagation(), run()));
        b.append(h("kbd", "", k));
        acts.append(b);
      };
      if (it.kind === "permission") {
        act("Allow", "Y", () => inboxAct(it, "allow"), "btn small primary");
        act("Always", "A", () => inboxAct(it, "always"));
        act("Deny", "N", () => inboxAct(it, "deny"));
      } else if (it.kind === "finished" || it.kind === "ended" || it.kind === "warning") {
        act("Dismiss", "D", () => inboxAct(it, "dismiss"));
      }
      act("Open", "↵", () => inboxAct(it, "open"));
      li.append(h("span", "dot"), meta, acts);
      li.addEventListener("click", () => {
        inboxPick = i;
        renderInbox();
      });
      li.addEventListener("dblclick", () => inboxAct(it, "open"));
      frag.append(li);
    });
    if (!items.length) frag.append(h("li", "empty", "Nothing needs you."));
    list.replaceChildren(frag);
    list.querySelector("li.on")?.scrollIntoView({ block: "nearest" });
    renderRules();
  }

  function renderRules() {
    const all = rules();
    $("#in-rules-count").textContent = all.length ? `Always-allow rules (${all.length})` : "No always-allow rules yet";
    const list = $("#in-rules-list");
    list.replaceChildren(
      ...all.map((r, i) => {
        const li = h("li");
        const del = button("", "icon-btn", () => {
          store.set("rules", rules().filter((_, j) => j !== i));
          renderRules();
        }, "Remove this rule");
        del.innerHTML = icon("x");
        li.append(h("code", "", ruleLabel(r)), h("span", "hint", r.cwd ? `in ${basename(r.cwd)}` : "everywhere"), del);
        return li;
      }),
    );
    const cwd = (host.active() ?? host.sessions[0])?.opts.cwd;
    const here = $<HTMLOptionElement>("#in-rule-here");
    here.hidden = !cwd;
    here.textContent = cwd ? `Only in ${basename(cwd)}` : "";
    if (!cwd) $<HTMLSelectElement>("#in-rule-scope").value = "";
  }

  // A rule written by hand: a tool, and for Bash a command or a prefix ("npm run *").
  $<HTMLFormElement>("#in-rule-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const tool = $<HTMLInputElement>("#in-rule-tool").value.trim();
    const input = $<HTMLInputElement>("#in-rule-pattern");
    const pattern = input.value.trim() || "*";
    const hint = $("#in-rule-hint");
    hint.textContent = !tool ? "Name the tool: Bash, Edit, WebFetch…" : tool === "Bash" && pattern === "*" ? "For Bash, give the command, or the start of it followed by *." : "";
    if (hint.textContent) return;
    const cwd = $<HTMLSelectElement>("#in-rule-scope").value ? (host.active() ?? host.sessions[0])?.opts.cwd : undefined;
    const rule: Rule = { tool, pattern, ...(cwd ? { cwd } : {}) };
    store.set("rules", [...rules().filter((r) => !(r.tool === rule.tool && r.pattern === rule.pattern && r.cwd === rule.cwd)), rule]);
    input.value = "";
    renderRules();
    // Requests already waiting that the new rule covers are answered.
    for (const s of host.sessions) {
      const perm = X(s).perm;
      if (perm && matchRule([rule], perm.tool, perm.input, s.opts.cwd)) answerPermission(s, "allow");
    }
    renderInbox();
  });

  function inboxAct(it: Item, what: Answer | "dismiss" | "open") {
    if (what === "open") {
      inboxDlg.close();
      host.activate(it.s);
      return;
    }
    if (what === "dismiss") {
      const x = X(it.s);
      x.warn.loop = undefined;
      x.warn.stuck = undefined;
      it.s.clearAttention();
      renderChips(it.s);
    } else if (it.kind === "permission") answerPermission(it.s, what);
    renderInbox();
  }

  function openInbox() {
    if (inboxDlg.open) return inboxDlg.close();
    if (document.querySelector("dialog[open]")) return;
    inboxPick = 0;
    inboxDlg.showModal();
    renderInbox();
    inboxDlg.focus();
  }

  inboxDlg.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).matches("input, select")) return;
    const items = inboxItems();
    const it = items[inboxPick];
    const k = e.key.toLowerCase();
    if (k === "arrowdown" || k === "j" || k === "arrowup" || k === "k") {
      inboxPick = Math.max(0, Math.min(items.length - 1, inboxPick + (k === "arrowdown" || k === "j" ? 1 : -1)));
      renderInbox();
    } else if (!it) return;
    else if (k === "enter") inboxAct(it, "open");
    else if (k === "y" && it.kind === "permission") inboxAct(it, "allow");
    else if (k === "a" && it.kind === "permission") inboxAct(it, "always");
    else if (k === "n" && it.kind === "permission") inboxAct(it, "deny");
    else if (k === "d" && it.kind !== "permission") inboxAct(it, "dismiss");
    else return;
    e.preventDefault();
  });
  $("#tb-inbox").addEventListener("click", openInbox);

  // ---------- checkpoints ----------

  async function snapshot(s: Sess, label: string) {
    await call("git_snapshot", { dir: host.dir(s), key: key(s), label: excerpt(label.replace(/\s+/g, " "), 120) || "Checkpoint" });
  }

  // ---------- conflict forecast ----------

  let forecastTimer = 0;
  let forecasting = false;

  function scheduleForecast(ms: number) {
    clearTimeout(forecastTimer);
    forecastTimer = window.setTimeout(() => void forecast(), ms);
  }

  /** Finds sessions in different work trees of one repository that changed the same lines. */
  async function forecast() {
    if (forecasting) return;
    const list = host.sessions.filter((s) => s.running && !s.opts.landed);
    const dirs = [...new Set(list.map((s) => host.dir(s)))];
    const before = new Map(host.sessions.map((s) => [s, JSON.stringify(X(s).clashes.map((c) => [c.other.uid, c.files]))]));
    let found: { a: number; b: number; files: string[] }[] = [];
    if (dirs.length > 1) {
      forecasting = true;
      found = (await call<typeof found>("git_forecast", { dirs })) ?? [];
      forecasting = false;
    }
    for (const s of host.sessions) X(s).clashes = [];
    for (const f of found) {
      const as = list.filter((s) => host.dir(s) === dirs[f.a]);
      const bs = list.filter((s) => host.dir(s) === dirs[f.b]);
      for (const a of as) for (const b of bs) {
        // Lanes of one race are alternatives: only one of them lands.
        if (a.opts.race && a.opts.race === b.opts.race) continue;
        X(a).clashes.push({ other: b, files: f.files });
        X(b).clashes.push({ other: a, files: f.files });
      }
    }
    for (const s of host.sessions) {
      const now = JSON.stringify(X(s).clashes.map((c) => [c.other.uid, c.files]));
      if (now !== before.get(s)) renderChips(s);
    }
  }

  // ---------- work tree recipe ----------

  async function runRecipe(s: Sess) {
    const name = s.opts.worktree;
    if (!name || s.opts.setupDone) return;
    const proj = project(s.opts.cwd);
    const files = territoryParts(proj.copy);
    if (!proj.setup.trim() && !files.length) return;
    const x = X(s);
    if (x.setup?.state === "running") return;
    let wt: { root: string; path: string; exists: boolean } | null = null;
    // Claude Code creates the work tree as it starts.
    for (let i = 0; i < 90 && host.sessions.includes(s); i++) {
      wt = await call("worktree_info", { cwd: s.opts.cwd, name });
      if (!wt || wt.exists) break;
      await sleep(1000);
    }
    if (!wt?.exists || !host.sessions.includes(s)) return;
    x.setup = { state: "running", output: "" };
    renderChips(s);
    const copied = files.length ? ((await call<string[]>("copy_files", { from: wt.root, to: wt.path, paths: files })) ?? []) : [];
    let output = copied.length ? `Copied ${copied.join(", ")}\n` : "";
    let ok = true;
    if (proj.setup.trim()) {
      const r = await call<ScriptResult>("run_script", { dir: wt.path, script: proj.setup, env: { ...envFor(s), SWITCHYARD_WORKTREE: wt.path }, timeoutSecs: 900 });
      ok = r?.code === 0;
      output += r ? r.output + (r.timedOut ? "\n(timed out after 15 minutes)" : "") : "The setup couldn't be run.";
    }
    x.setup = { state: ok ? "ok" : "failed", output };
    if (ok) {
      s.opts.setupDone = true;
      host.save();
      host.toast(s.el, "Work tree set up");
    } else s.flagAttention("work tree setup failed", output.trim().split("\n").pop());
    renderChips(s);
  }

  // ---------- project settings ----------

  const projectDlg = $<HTMLDialogElement>("#project-dialog");
  let projectFor = "";

  function openProject(cwd: string) {
    if (document.querySelector("dialog[open]")) return;
    projectFor = cwd;
    const p = project(cwd);
    $("#pj-cwd").textContent = cwd;
    $<HTMLInputElement>("#pj-check").value = p.check;
    $<HTMLTextAreaElement>("#pj-setup").value = p.setup;
    $<HTMLInputElement>("#pj-copy").value = p.copy;
    $<HTMLInputElement>("#pj-port").value = p.port ? String(p.port) : "";
    projectDlg.returnValue = "";
    projectDlg.showModal();
  }

  projectDlg.addEventListener("close", () => {
    if (projectDlg.returnValue !== "ok" || !projectFor) return;
    const port = Math.round(Number($<HTMLInputElement>("#pj-port").value));
    const all = store.get<Record<string, Project>>("projects", {});
    all[projectFor] = {
      check: $<HTMLInputElement>("#pj-check").value.trim(),
      setup: $<HTMLTextAreaElement>("#pj-setup").value.trim(),
      copy: territoryParts($<HTMLInputElement>("#pj-copy").value).join(", "),
      port: port >= 1024 && port < 65000 ? port : 0,
    };
    store.set("projects", all);
    host.sessions.forEach(renderChips);
  });

  // ---------- race ----------

  const raceDlg = $<HTMLDialogElement>("#race-dialog");
  const MODELS: [string, string][] = [["", "Default model"], ["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]];
  const LANE_COLORS = ["blue", "orange", "green", "purple"];

  function laneRow(model = ""): HTMLElement {
    const row = h("div", "rc-lane");
    const sel = h("select", "select");
    for (const [v, label] of MODELS) sel.append(new Option(label, v));
    sel.value = model;
    const del = button("", "icon-btn", () => {
      if ($("#rc-lanes").children.length > 2) row.remove();
      labelLanes();
    }, "Remove this lane");
    del.innerHTML = icon("x");
    row.append(h("span", "rc-letter"), sel, del);
    return row;
  }

  function labelLanes() {
    [...$("#rc-lanes").children].forEach((r, i) => (r.querySelector(".rc-letter")!.textContent = `Lane ${LETTERS[i].toUpperCase()}`));
    $<HTMLButtonElement>("#rc-add").disabled = $("#rc-lanes").children.length >= 4;
  }

  function openRace() {
    if (document.querySelector("dialog[open]")) return;
    $<HTMLInputElement>("#rc-cwd").value = host.active()?.opts.cwd ?? "";
    $("#rc-lanes").replaceChildren(laneRow(), laneRow());
    labelLanes();
    $("#rc-hint").textContent = "";
    raceDlg.returnValue = "";
    raceDlg.showModal();
    $<HTMLTextAreaElement>("#rc-text").focus();
  }

  $("#rc-add").addEventListener("click", () => {
    $("#rc-lanes").append(laneRow());
    labelLanes();
  });
  $<HTMLTextAreaElement>("#rc-text").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      $<HTMLFormElement>("#race-form").requestSubmit($("#race-form button.primary"));
    }
  });
  $("#race-form").addEventListener("submit", (e) => {
    if (((e as SubmitEvent).submitter as HTMLButtonElement | null)?.value !== "ok") return;
    const lanes = $("#rc-lanes").children.length;
    const problem = !$<HTMLInputElement>("#rc-cwd").value.trim()
      ? "Choose the project folder."
      : !$<HTMLTextAreaElement>("#rc-text").value.trim()
        ? "Write the prompt every lane gets."
        : host.sessions.length + lanes > MAX_SESSIONS
          ? `That would be more than ${MAX_SESSIONS} sessions.`
          : "";
    if (problem) {
      e.preventDefault();
      $("#rc-hint").textContent = problem;
    }
  });
  raceDlg.addEventListener("close", async () => {
    if (raceDlg.returnValue !== "ok") return;
    const cwd = $<HTMLInputElement>("#rc-cwd").value.trim();
    const prompt = $<HTMLTextAreaElement>("#rc-text").value.trim();
    if (!(await call("worktree_info", { cwd, name: "x" }))) {
      const a = host.active();
      if (a) host.toast(a.el, "A race needs a git repository: each lane runs in its own work tree.");
      return;
    }
    const id = `race-${stamp()}`;
    const models = [...$("#rc-lanes").querySelectorAll("select")].map((s) => s.value);
    models.forEach((model, i) => {
      const letter = LETTERS[i];
      host.start(
        {
          ...host.defaultsFor(cwd),
          cwd,
          model: model || host.defaultsFor(cwd).model,
          conversation: "new",
          worktree: `${id}-${letter}`,
          name: `Race ${letter.toUpperCase()}${model ? ` · ${model}` : ""}`,
          color: LANE_COLORS[i],
          race: id,
          prompt,
        },
        i > 0,
      );
    });
    $<HTMLTextAreaElement>("#rc-text").value = "";
    host.setLayout(models.length > 3 ? "grid" : "columns");
  });

  const racesOf = () => [...new Set(host.sessions.map((s) => s.opts.race).filter((r): r is string => !!r))];
  const resultsDlg = $<HTMLDialogElement>("#race-results");

  function openRaceResults() {
    if (document.querySelector("dialog[open]")) return;
    resultsDlg.showModal();
    renderRaces();
  }

  let raceRender = 0;
  async function renderRaces() {
    if (!resultsDlg.open) return;
    const turn = ++raceRender;
    const body = $("#rr-body");
    const races = racesOf();
    if (!races.length) {
      body.replaceChildren(h("p", "hint", "No race is running. Start one from the command palette: the same prompt goes to several work trees, and you keep the best result."));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const id of races) {
      const lanes = host.sessions.filter((s) => s.opts.race === id);
      const table = h("div", "rr-race");
      table.append(h("div", "lp-head", id));
      for (const s of lanes) {
        const ch = await call<{ files: GitChange[] }>("git_changes", { dir: host.dir(s) });
        const add = ch?.files.reduce((n, f) => n + (f.added ?? 0), 0) ?? 0;
        const del = ch?.files.reduce((n, f) => n + (f.removed ?? 0), 0) ?? 0;
        const x = X(s);
        const row = h("div", "rr-lane");
        const color = s.opts.color ? host.colors[s.opts.color] : "";
        if (color) row.style.setProperty("--session-color", color);
        const stats = h("span", "rr-stats");
        stats.innerHTML = ch ? `${plural(ch.files.length, "file")} <span class="add">+${add}</span> <span class="del">−${del}</span>` : "";
        const check = h("span", `rr-check ${x.check?.state ?? ""}`, x.check ? (x.check.state === "ok" ? "Check passed" : x.check.state === "failed" ? "Check failed" : "Checking…") : "");
        const acts = h("span", "rr-acts");
        acts.append(
          button("View", "btn small", () => {
            resultsDlg.close();
            host.activate(s);
            host.openChanges();
          }),
          button("Keep this one", "btn small primary", () => void pickWinner(s)),
        );
        row.append(h("span", "dot"), h("span", "rr-name", host.name(s)), h("span", "rr-state", host.stateLabel(s) || (s.running ? "Starting…" : "Ended")), stats, check, acts);
        table.append(row);
      }
      frag.append(table);
    }
    if (turn === raceRender) body.replaceChildren(frag);
  }

  async function pickWinner(winner: Sess) {
    const id = winner.opts.race;
    const losers = host.sessions.filter((s) => s.opts.race === id && s !== winner);
    const ok = await host.confirm(
      `Keep "${host.name(winner)}" and end ${losers.length === 1 ? "the other lane" : `the other ${losers.length} lanes`}? Their work trees and branches are deleted, including anything they changed.`,
      "Keep this one",
    );
    if (!ok) return;
    for (const s of losers) {
      const name = s.opts.worktree;
      const cwd = s.opts.cwd;
      await host.close(s, true);
      // The process has to let go of the folder before git can remove it.
      await sleep(400);
      if (name) await call("git_worktree_remove", { cwd, name, deleteBranch: true });
    }
    delete winner.opts.race;
    host.save();
    host.setLayout("tabs");
    host.activate(winner);
    host.toast(winner.el, "Kept. Land it with the merge train when you're happy with it.");
    if (resultsDlg.open) resultsDlg.close();
  }

  // ---------- merge train ----------

  interface Car {
    s: Sess;
    state: "queued" | "busy" | "waiting" | "landed" | "failed";
    status: string;
  }
  const trainDlg = $<HTMLDialogElement>("#train-dialog");
  let train: { cars: Car[]; running: boolean } | null = null;
  let trainInfo = new Map<Sess, LandInfo | null>();

  const landable = () => host.sessions.filter((s) => s.opts.worktree && !s.opts.landed);

  async function openTrain() {
    if (document.querySelector("dialog[open]")) return;
    trainDlg.showModal();
    if (!train?.running) {
      train = null;
      trainInfo = new Map();
      renderTrain();
      for (const s of landable()) trainInfo.set(s, await call<LandInfo>("git_land_info", { dir: host.dir(s) }));
    }
    renderTrain();
  }

  function renderTrain() {
    if (!trainDlg.open) return;
    const list = $("#tr-list");
    const go = $<HTMLButtonElement>("#tr-go");
    const proj = host.active() ? project(host.active()!.opts.cwd) : NO_PROJECT;
    $<HTMLInputElement>("#tr-check").disabled = !!train?.running;
    $("#tr-check-label").textContent = proj.check ? `Run the check first (${proj.check})` : "Run the check first (set a check command in the project's settings)";
    if (train) {
      list.replaceChildren(
        ...train.cars.map((c) => {
          const li = h("li");
          li.dataset.state = c.state;
          const meta = h("span", "tr-meta");
          meta.append(h("span", "tr-name", host.name(c.s)), h("span", "tr-status", c.status));
          li.append(h("span", "dot"), meta);
          return li;
        }),
      );
      go.disabled = train.running;
      go.textContent = train.running ? "Running…" : "Done";
      return;
    }
    const cands = landable();
    go.textContent = "Start the train";
    list.replaceChildren(
      ...cands.map((s) => {
        const info = trainInfo.get(s);
        const li = h("li");
        const box = h("input");
        box.type = "checkbox";
        box.checked = !!info && info.branch !== info.target && (info.ahead > 0 || !info.clean);
        box.dataset.uid = String(s.uid);
        const meta = h("span", "tr-meta");
        const status = !trainInfo.has(s)
          ? "Reading…"
          : !info
            ? "Not a git work tree"
            : `${info.branch} → ${info.target} · ${plural(info.ahead, "commit")} to land${info.behind ? `, ${info.behind} behind` : ""}${info.clean ? "" : " · uncommitted changes"}`;
        meta.append(h("span", "tr-name", host.name(s)), h("span", "tr-status", status));
        const label = h("label", "tr-pick");
        label.append(box, meta);
        li.append(label);
        return li;
      }),
    );
    if (!cands.length) list.replaceChildren(h("li", "empty", "No work tree sessions to land. Start a session in its own work tree, and bring it here when its work is done."));
    go.disabled = !cands.length;
  }

  $("#tr-go").addEventListener("click", () => {
    if (train && !train.running) return trainDlg.close();
    if (train) return;
    const picked = [...$("#tr-list").querySelectorAll<HTMLInputElement>("input:checked")]
      .map((b) => host.sessions.find((s) => s.uid === Number(b.dataset.uid)))
      .filter((s): s is Sess => !!s);
    if (!picked.length) return;
    train = { cars: picked.map((s) => ({ s, state: "queued", status: "Waiting its turn" })), running: true };
    renderTrain();
    void runTrain($<HTMLInputElement>("#tr-check").checked);
  });

  async function runTrain(withCheck: boolean) {
    const t = train!;
    for (const car of t.cars) {
      const set = (state: Car["state"], status: string) => {
        car.state = state;
        car.status = status;
        renderTrain();
      };
      X(car.s).train = true;
      try {
        await land(car, withCheck, set);
      } catch (err) {
        set("failed", String(err));
        car.s.flagAttention("couldn't be landed", String(err));
        X(car.s).train = false;
        for (const rest of t.cars) if (rest.state === "queued") rest.status = "Not started: the train stopped";
        break;
      }
      X(car.s).train = false;
    }
    t.running = false;
    renderTrain();
    host.sessions.forEach(renderChips);
    const landed = t.cars.filter((c) => c.state === "landed").length;
    host.notify("Merge train finished", `${landed} of ${t.cars.length} landed`);
  }

  /** One car: commit what's loose, rebase onto the target, check, fast-forward. Claude
   *  is asked to sort out whatever stands in the way, a limited number of times. */
  async function land(car: Car, withCheck: boolean, set: (state: Car["state"], status: string) => void) {
    const s = car.s;
    const dir = host.dir(s);
    const asked = { commit: 0, rebase: 0, check: 0 };
    const ask = async (status: string, prompt: string) => {
      if (!s.running) throw "Its session isn't running, so Claude can't fix this.";
      set("waiting", status);
      const turn = waitTurn(s);
      enqueue(s, prompt);
      await turn;
    };
    for (let round = 0; round < 8; round++) {
      set("busy", "Reading the branch");
      const info = await call<LandInfo>("git_land_info", { dir });
      if (!info) throw "Couldn't read its branch (is it a git work tree?)";
      if (!info.target || info.branch === info.target) throw `It isn't on a branch of its own (it's on ${info.branch || "no branch"}).`;
      if (!info.clean) {
        if (asked.commit++ >= 2) throw "It still has uncommitted changes.";
        await ask("Asked Claude to commit its changes", "The merge train is about to land this branch. Commit everything that belongs to your work with a clear message (and remove anything that doesn't belong). Don't push.");
        continue;
      }
      if (info.behind > 0) {
        set("busy", `Rebasing onto ${info.target}`);
        const r = await call<{ ok: boolean; conflicts: string[]; message: string }>("git_rebase", { dir, onto: info.target });
        if (!r) throw "The rebase couldn't be run.";
        if (!r.ok) {
          if (asked.rebase++ >= 2) throw `Conflicts with ${info.target} remain${r.conflicts.length ? ` in ${r.conflicts.join(", ")}` : ""}.`;
          await ask(
            "Claude is resolving conflicts",
            `The merge train needs this branch rebased onto \`${info.target}\`, and it conflicts${r.conflicts.length ? ` in: ${r.conflicts.join(", ")}` : ""}. Run \`git rebase ${info.target}\`, resolve each conflict keeping what both sides intended, finish the rebase, and make sure the project still builds. Don't push.`,
          );
        }
        continue;
      }
      if (info.ahead === 0) throw `Nothing to land: it has no commits that ${info.target} lacks.`;
      const proj = project(s.opts.cwd);
      if (withCheck && proj.check) {
        set("busy", `Checking (${proj.check})`);
        const r = await runCheck(s);
        if (r && r.code !== 0) {
          if (asked.check++ >= 2) throw "The check still fails.";
          await ask("Check failed: Claude is fixing it", `${checkFeedback(proj.check, r)}\n\nCommit the fix when it passes. Don't push.`);
          continue;
        }
      }
      set("busy", `Landing on ${info.target}`);
      try {
        const summary = await invoke<string>("git_ff", { dir: info.root, branch: info.branch });
        s.opts.landed = true;
        host.save();
        set("landed", `Landed on ${info.target}: ${summary}`);
        // Branches moved under every session of this repository; what clashed may not any more.
        for (const o of host.sessions) if (o.opts.cwd === s.opts.cwd) o.nudge(true);
        scheduleForecast(1000);
        return;
      } catch (err) {
        throw `${info.target} couldn't be fast-forwarded: ${String(err).split("\n")[0]}`;
      }
    }
    throw "Gave up after several rounds.";
  }

  // ---------- conductor: tools a session can call ----------

  const sessionById = (id: unknown) => host.sessions.find((s) => s.uid === Number(id));
  const describe = (s: Sess) => {
    const done = s.todos.filter((t) => t.status === "completed").length;
    return {
      id: s.uid,
      name: host.name(s),
      folder: host.dir(s),
      branch: s.branch,
      status: !s.running ? "ended" : X(s).perm ? "waiting for the user's permission" : (s.state ?? "starting"),
      doing: s.statusDetail() ?? null,
      todo: s.todos.length ? `${done}/${s.todos.length}` : null,
      queued: s.opts.queue?.length ?? 0,
    };
  };

  async function onTool(caller: Sess, p: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
    const a = (p.arguments ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string).trim() : "");
    const fail = (text: string) => ({ text, isError: true });
    const target = () => sessionById(a.session);
    switch (p.name) {
      case "list_sessions":
        return { text: JSON.stringify(host.sessions.map((s) => ({ ...describe(s), you: s === caller || undefined })), null, 1) };
      case "spawn_session": {
        const prompt = str("prompt");
        const name = str("name").slice(0, 60);
        if (!prompt || !name) return fail("spawn_session needs a name and a prompt.");
        if (host.sessions.length >= MAX_SESSIONS) return fail(`Switchyard already has ${host.sessions.length} sessions open; that's the most a conductor may run. Reuse one with send_prompt.`);
        const cwd = str("cwd") || caller.opts.cwd;
        const s = host.start(
          {
            ...host.defaultsFor(cwd),
            cwd,
            conversation: "new",
            model: str("model") || host.defaultsFor(cwd).model,
            name,
            worktree: a.worktree === true ? `${slug(name, 30)}-${stamp()}` : undefined,
            prompt,
          },
          true,
        );
        return { text: `Started session ${s.uid} ("${name}")${s.opts.worktree ? ` in work tree ${s.opts.worktree}` : ""}. It's working on the prompt now; check on it with read_status.` };
      }
      case "send_prompt": {
        const s = target();
        if (!s) return fail("No session with that id. Use list_sessions.");
        if (s === caller) return fail("That's this session.");
        if (!str("prompt")) return fail("send_prompt needs a prompt.");
        if (!s.running) return fail("That session has ended.");
        enqueue(s, str("prompt"));
        return { text: s.opts.queue?.length ? "Queued: it's delivered when that session finishes its current turn." : "Sent." };
      }
      case "read_status": {
        const s = target();
        if (!s) return fail("No session with that id. Use list_sessions.");
        const d = s.opts.conversationId ? await call<Digest>("conversation_digest", { cwd: host.dir(s), id: s.opts.conversationId, sinceMs: 0 }) : null;
        return {
          text: JSON.stringify(
            { ...describe(s), todos: s.todos.map((t) => `[${t.status === "completed" ? "x" : t.status === "in_progress" ? "~" : " "}] ${t.subject}`), filesEdited: d?.edits ?? [], latestReply: d?.lastMessage ?? null },
            null,
            1,
          ),
        };
      }
      case "read_diff": {
        const s = target();
        if (!s) return fail("No session with that id. Use list_sessions.");
        const ch = await call<{ files: GitChange[]; branch: string | null }>("git_changes", { dir: host.dir(s) });
        if (!ch) return fail("That session's folder isn't a git repository.");
        let text = `${plural(ch.files.length, "changed file")}${ch.branch ? ` on ${ch.branch}` : ""} in ${host.dir(s)}\n`;
        for (const f of ch.files) {
          if (text.length > 24_000) {
            text += `\n… and more (${f.path} onwards left out)`;
            break;
          }
          const diff = f.binary ? "(binary)" : ((await call<string>("git_diff", { dir: host.dir(s), path: f.path, untracked: f.status === "??" })) ?? "");
          text += `\n${diff.slice(0, 8000)}`;
        }
        return { text };
      }
      default:
        return fail(`Unknown tool ${String(p.name)}.`);
    }
  }

  // ---------- watchdog ----------

  function watch() {
    for (const s of host.sessions) {
      if (!s.running) continue;
      const x = X(s);
      let changed = false;
      const stuck = s.state === "working" && !x.perm && Date.now() - Math.max(x.lastHook, x.turnStart) > STUCK_MS;
      if (stuck && !x.warn.stuck) {
        x.warn.stuck = changed = true;
        s.flagAttention("may be stuck", "Working, but no tool call for 10 minutes");
      } else if (!stuck && x.warn.stuck && s.state !== "working") {
        x.warn.stuck = undefined;
        changed = true;
      }
      const full = (host.contextPct(s) ?? 0) >= 90;
      if (full !== !!x.warn.context) {
        x.warn.context = full || undefined;
        changed = true;
        if (full) s.flagAttention("is nearly out of context", "Over 90% used: /compact frees room");
      }
      if (changed) renderChips(s);
    }
  }

  // ---------- while you were away ----------

  async function showAway(s: Sess, since: number) {
    const id = s.opts.conversationId;
    if (!id) return;
    const d = await call<Digest>("conversation_digest", { cwd: host.dir(s), id, sinceMs: since });
    if (!d || digestEmpty(d) || (!d.tools && !d.turns) || host.active() !== s) return;
    const x = X(s);
    x.away?.remove();
    const card = h("div", "away-card");
    const head = h("div", "away-head");
    const close = button("", "icon-btn", () => dismissAway(s), "Dismiss");
    close.innerHTML = icon("x");
    head.append(h("b", "", `While you were away · ${Math.max(1, Math.round((Date.now() - since) / 60_000))} min`), close);
    card.append(head, h("div", "away-line", digestLine(d)));
    const msg = h("div", "away-msg", d.lastMessage ? excerpt(d.lastMessage, 420) : "");
    if (d.lastMessage) card.append(msg);
    const acts = h("div", "away-acts");
    if (d.edits.length) acts.append(button("See the changes", "btn small", () => (dismissAway(s), host.openChanges())));
    // Written by Claude's small model, only when asked: it spends a little of the plan.
    const sum = button("Summarise", "btn small", async () => {
      sum.disabled = true;
      sum.textContent = "Summarising…";
      const text = await summarise(summaryPrompt([{ name: host.name(s), d }], false));
      sum.remove();
      if (!msg.isConnected) acts.before(msg);
      msg.textContent = text ?? "Claude couldn't be asked for a summary just now.";
      msg.classList.toggle("written", !!text);
    }, "Ask Claude for a short written summary (uses a little of your plan)");
    acts.append(sum);
    card.append(acts);
    s.el.append(card);
    x.away = card;
  }

  function dismissAway(s: Sess) {
    const x = X(s);
    x.away?.remove();
    x.away = null;
  }

  function seen(s: Sess) {
    const x = X(s);
    const last = x.lastSeen;
    x.lastSeen = Date.now();
    if (last && Date.now() - last > AWAY_MS) void showAway(s, last);
  }

  const summarise = (prompt: string) => invoke<string>("claude_summary", { binary: host.binary(), prompt }).catch(() => null);

  // ---------- standup ----------

  const standupDlg = $<HTMLDialogElement>("#standup-dialog");
  let standupText = "";

  async function openStandup() {
    if (document.querySelector("dialog[open]")) return;
    const body = $("#su-body");
    body.replaceChildren(h("p", "hint", "Reading today's conversations…"));
    standupDlg.showModal();
    const midnight = new Date().setHours(0, 0, 0, 0);
    const frag = document.createDocumentFragment();
    const md: string[] = [`# Standup · ${new Date().toLocaleDateString()}`];
    const did: { name: string; d: Digest }[] = [];
    for (const s of host.sessions) {
      const d = s.opts.conversationId ? await call<Digest>("conversation_digest", { cwd: host.dir(s), id: s.opts.conversationId, sinceMs: midnight }) : null;
      const sec = h("section", "su-item");
      const color = s.opts.color ? host.colors[s.opts.color] : "";
      if (color) sec.style.setProperty("--session-color", color);
      const state = host.stateLabel(s) || (s.running ? "" : "Ended");
      sec.append(h("h3", "", `${host.name(s)}${state ? ` · ${state}` : ""}`));
      md.push(`\n## ${host.name(s)}${s.branch ? ` (${s.branch})` : ""}`);
      if (!d || digestEmpty(d)) {
        sec.append(h("p", "hint", "Nothing today."));
        md.push("Nothing today.");
      } else {
        did.push({ name: host.name(s), d });
        sec.append(h("p", "su-line", digestLine(d)));
        md.push(digestLine(d));
        if (d.prompts.length) {
          const ul = h("ul");
          for (const p of d.prompts) ul.append(h("li", "", excerpt(p, 160)));
          sec.append(ul);
          md.push(...d.prompts.map((p) => `- ${excerpt(p, 160)}`));
        }
        if (d.lastMessage) {
          sec.append(h("p", "su-msg", excerpt(d.lastMessage, 500)));
          md.push(`\n> ${excerpt(d.lastMessage, 500).replace(/\n+/g, "\n> ")}`);
        }
      }
      frag.append(sec);
    }
    if (!host.sessions.length) frag.append(h("p", "hint", "No sessions are open."));
    standupText = md.join("\n");
    body.replaceChildren(frag);
    const write = $<HTMLButtonElement>("#su-write");
    write.hidden = !did.length;
    write.disabled = false;
    write.textContent = "Write it up";
    write.onclick = async () => {
      write.disabled = true;
      write.textContent = "Writing…";
      const text = await summarise(summaryPrompt(did, true));
      write.textContent = text ? "Written" : "Couldn't write it";
      if (!text || !standupDlg.open) return;
      body.querySelector(".su-written")?.remove();
      body.prepend(h("section", "su-item su-written", text));
      standupText = `${md[0]}\n\n${text}\n${md.slice(1).join("\n")}`;
    };
  }
  $("#su-copy").addEventListener("click", () => {
    void invoke("write_clipboard_text", { text: standupText }).catch(() => navigator.clipboard.writeText(standupText).catch(() => {}));
    $("#su-copy").textContent = "Copied";
    setTimeout(() => ($("#su-copy").textContent = "Copy as markdown"), 1500);
  });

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

  // ---------- crews ----------

  const crews = () => store.get<Crew[]>("crews", []);
  const crewDlg = $<HTMLDialogElement>("#crew-dialog");

  function openCrew() {
    if (document.querySelector("dialog[open]") || !host.sessions.length) return;
    $<HTMLInputElement>("#cw-name").value = "";
    $("#cw-list").replaceChildren(...host.sessions.map((s) => h("li", "", `${host.name(s)} · ${s.opts.cwd}`)));
    crewDlg.returnValue = "";
    crewDlg.showModal();
    $<HTMLInputElement>("#cw-name").focus();
  }

  crewDlg.addEventListener("close", () => {
    const name = $<HTMLInputElement>("#cw-name").value.trim();
    if (crewDlg.returnValue !== "ok" || !name) return;
    const members = host.sessions.map((s) => ({
      cwd: s.opts.cwd,
      model: s.opts.model,
      permissionMode: s.opts.permissionMode,
      extra: s.opts.extra,
      name: s.opts.name,
      color: s.opts.color,
      conductor: s.opts.conductor,
    }));
    store.set("crews", [...crews().filter((c) => c.name !== name), { name, members }]);
    const a = host.active();
    if (a) host.toast(a.el, `Saved the crew "${name}"`);
  });

  function launchCrew(c: Crew) {
    c.members.slice(0, MAX_SESSIONS - host.sessions.length).forEach((m, i) => host.start({ ...m, conversation: "new" }, i > 0));
  }

  /** Two sessions in the active one's folder: one builds, the other reviews each turn. */
  function launchPair(cwd: string) {
    const d = host.defaultsFor(cwd);
    const reviewer = host.start({ ...d, cwd, conversation: "new", name: "Reviewer", color: "purple", permissionMode: "plan" }, true);
    host.start({ ...d, cwd, conversation: "new", name: "Implementer", color: "blue", reviewer: key(reviewer) });
    host.setLayout("columns");
  }

  // ---------- palette ----------

  function palette(): PaletteEntry[] {
    const mod = navigator.platform.toUpperCase().includes("MAC") ? "⌘" : "Ctrl+Shift+";
    const items: PaletteEntry[] = [];
    const a = host.active();
    const n = inboxItems().length;
    items.push({ label: "Inbox: everything waiting on you", hint: [n ? `${n} waiting` : "", `${mod}I`].filter(Boolean).join(" · "), run: openInbox });
    items.push({ label: "Board: sessions by status, and issues to start", hint: `${mod}Y`, run: openBoard });
    if (a) items.push({ label: `Queue a prompt for “${host.name(a)}” · automation`, hint: `${mod}E`, run: () => openQueue(a) });
    items.push({ label: "Race: one prompt in parallel work trees…", run: openRace });
    if (racesOf().length) items.push({ label: "Race results: compare the lanes and keep one", run: openRaceResults });
    if (landable().length || train) items.push({ label: "Merge train: land finished work trees…", run: () => void openTrain() });
    items.push({ label: "Standup: what each session did today", run: () => void openStandup() });
    if (a) {
      items.push({ label: `Project settings for ${basename(a.opts.cwd)}: check, work tree setup, ports…`, run: () => openProject(a.opts.cwd) });
      items.push({ label: `Crew: implementer + reviewer in ${basename(a.opts.cwd)}`, run: () => launchPair(a.opts.cwd) });
      items.push({ label: "Crew: save the open sessions as a crew…", run: openCrew });
      items.push({ label: "Checkpoint the files now", run: () => void snapshot(a, "Manual checkpoint").then(() => host.toast(a.el, "Checkpoint saved")) });
    }
    for (const c of crews()) {
      items.push({ label: `Crew: launch “${c.name}”`, hint: plural(c.members.length, "session"), run: () => launchCrew(c) });
      items.push({ label: `Crew: delete “${c.name}”`, run: () => store.set("crews", crews().filter((x) => x.name !== c.name)) });
    }
    return items;
  }

  // ---------- keeping the views current ----------

  let viewsQueued = false;
  function refreshViews() {
    if (viewsQueued) return;
    viewsQueued = true;
    requestAnimationFrame(() => {
      viewsQueued = false;
      renderInbox();
      renderBoard();
      refreshPop();
    });
  }

  void listen<BridgeRequest>("bridge-request", (e) => void onBridge(e.payload)).catch(() => {});

  setInterval(() => {
    for (const s of host.sessions) pump(s);
    const a = host.active();
    if (a && host.focused() && !document.hidden) X(a).lastSeen = Date.now();
  }, 2000);
  setInterval(watch, 20_000);
  setInterval(() => void forecast(), 60_000);
  setInterval(() => resultsDlg.open && void renderRaces(), 5000);
  renderInbox();

  return {
    key,
    enqueue,
    snapshot,
    palette,
    openInbox,
    openBoard,
    openQueue,
    prepare(opts) {
      opts.ck ??= crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      const base = project(opts.cwd).port;
      if (opts.worktree && base && !opts.port) {
        const used = new Set(host.sessions.map((s) => s.opts.port));
        let port = base;
        while (used.has(port)) port++;
        opts.port = port;
      }
    },
    spawnExtras: (s) => ({ env: envFor(s), conductor: !!s.opts.conductor }),
    onStarted(s) {
      const x = X(s);
      x.lastHook = x.turnStart = Date.now();
      x.inTurn = false;
      x.stopped = false;
      x.lastSeen ||= Date.now();
      renderChips(s);
      void runRecipe(s);
      scheduleForecast(5000);
    },
    onState(s, prev, next) {
      const x = X(s);
      if (next === "working" && !x.inTurn) {
        x.inTurn = true;
        x.turnStart = Date.now();
      }
      if ((prev === "working" || prev === "blocked") && (next === "idle" || next === "done")) turnEnded(s);
      pump(s);
      refreshViews();
    },
    onExit(s) {
      const x = X(s);
      x.perm?.answer("");
      x.perm = null;
      showPermission(s);
      x.inTurn = false;
      x.held.clear();
      x.check = null;
      for (const w of x.waiters.splice(0)) w();
      renderChips(s);
    },
    onClose(s) {
      const x = X(s);
      x.perm?.answer("");
      x.perm = null;
      for (const w of x.waiters.splice(0)) w();
      for (const o of host.sessions) {
        const ox = X(o);
        if (ox.clashes.some((c) => c.other === s)) {
          ox.clashes = ox.clashes.filter((c) => c.other !== s);
          renderChips(o);
        }
      }
      if (popAnchor && s.el.contains(popAnchor)) closePop();
      // Its checkpoints go with it: nothing could roll back to them any more.
      if (s.opts.ck) void call("git_drop_checkpoints", { dir: s.opts.cwd, key: s.opts.ck });
      refreshViews();
    },
    onActivate(s) {
      if (host.focused()) seen(s);
      for (const o of host.sessions) if (o !== s) dismissAway(o);
    },
    onFocus() {
      const a = host.active();
      if (a) seen(a);
    },
    onInput: dismissAway,
    onAttention: refreshViews,
  };
}
