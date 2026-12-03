// What every feature of the yard stands on: small DOM helpers, the store, what's kept
// about each session while the app runs, and the popover.
import { invoke } from "@tauri-apps/api/core";

import { excerpt } from "../yard";
import type { Core, Ctx, Extra, Host, Sess } from "./types";

// ---------- small helpers ----------

export const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
export const icon = (name: string) => `<svg class="ic"><use href="#i-${name}" /></svg>`;
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const basename = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
export const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
}

export function button(label: string, cls: string, run: (e: MouseEvent) => void, title = ""): HTMLButtonElement {
  const b = h("button", cls, label);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", run);
  return b;
}

/** A backend command; `null` when it fails (not a git repository, an old git, …). */
export async function call<T>(cmd: string, args: Record<string, unknown>): Promise<T | null> {
  try {
    return ((await invoke<T>(cmd, args)) ?? null) as T | null;
  } catch {
    return null;
  }
}

export const store = {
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

export const MAX_SESSIONS = 12;
export const LETTERS = "abcdefgh";

/** The shared context, with the core in place; index.ts adds the features to it. */
export function initCore(host: Host): Ctx {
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
  // ---------- checkpoints ----------

  async function snapshot(s: Sess, label: string) {
    await call("git_snapshot", { dir: host.dir(s), key: key(s), label: excerpt(label.replace(/\s+/g, " "), 120) || "Checkpoint" });
  }
  // ---------- keeping the views current ----------

  let viewsQueued = false;
  function refreshViews() {
    if (viewsQueued) return;
    viewsQueued = true;
    requestAnimationFrame(() => {
      viewsQueued = false;
      y.renderInbox();
      y.renderBoard();
      refreshPop();
    });
  }

  const core: Core = {
    host,
    X,
    key,
    byKey,
    envFor,
    pop,
    get popAnchor() {
      return popAnchor;
    },
    closePop,
    openPop,
    refreshPop,
    refreshViews,
    snapshot,
  };
  // The features are added by index.ts; nothing here calls one before that.
  const y = core as Ctx;
  return y;
}
