// What the shell (main.ts) and its panels share: small DOM helpers, the store, how a
// session is named.
import { ask } from "@tauri-apps/plugin-dialog";

import type { LaunchOptions } from "./yard/index";

export const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
export const isMac = navigator.platform.toUpperCase().includes("MAC");
export const isWindows = navigator.platform.toUpperCase().startsWith("WIN");
export const icon = (name: string) => `<svg class="ic"><use href="#i-${name}" /></svg>`;

export function basename(p: string) {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** The folder a session runs in: its worktree if it has one, else the chosen folder. */
export const dirOf = (o: LaunchOptions) => o.workdir ?? o.cwd;

/** How a session is labelled: its custom name, else the folder (and worktree). */
export const displayName = (o: LaunchOptions) =>
  o.name?.trim() || (o.worktree ? `${basename(o.cwd)} · ${o.worktree}` : basename(o.cwd));

export const SESSION_COLORS: Record<string, string> = {
  red: "#e5736a",
  orange: "#e0975a",
  yellow: "#e0b86b",
  green: "#8fbf7f",
  teal: "#70c0b1",
  blue: "#7aa6da",
  purple: "#c397d8",
  pink: "#e58fb5",
};

export interface Conversation {
  id: string;
  title: string;
  prompts: number;
  modifiedMs: number;
}

export interface WorktreeInfo {
  root: string;
  path: string;
  exists: boolean;
}

export const store = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
    } catch {
      return fallback;
    }
  },
  getList(key: string): string[] {
    try {
      const v = JSON.parse(localStorage.getItem(key) ?? "[]");
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage unavailable: settings just won't persist */
    }
  },
};

export function timeAgo(ms: number) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(ms).toLocaleDateString();
}

/**
 * Asks before something destructive. (The web view's `confirm()` is replaced by the
 * dialog plugin with an async version, so it can't be used as a yes/no answer.)
 * If the dialog can't be shown, goes ahead rather than leaving the action stuck.
 */
export async function askToConfirm(message: string, okLabel: string): Promise<boolean> {
  try {
    return await ask(message, { title: "Switchyard", kind: "warning", okLabel, cancelLabel: "Cancel" });
  } catch {
    return true;
  }
}

export function toast(where: HTMLElement, message: string) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = message;
  where.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

export function setSegment(sel: string, value: string) {
  for (const b of $(sel).querySelectorAll<HTMLButtonElement>("button")) {
    b.classList.toggle("on", b.dataset.v === value);
  }
}
export function getSegment(sel: string): string {
  return $(sel).querySelector<HTMLButtonElement>("button.on")?.dataset.v ?? "";
}
