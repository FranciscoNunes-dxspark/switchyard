// The yard's rules, as plain functions (no DOM, no backend): which permission requests
// a saved rule answers, when two sessions would collide on a file, how fast the plan's
// limit is being used, and the small formats shared by the features in features.ts.

// ---------- permission rules ----------

/** "Always allow": a tool (and, for Bash, a command) the user never wants to be asked about. */
export interface Rule {
  tool: string;
  /** Bash: the exact command, or a prefix ending in `*`. Other tools: `*`, or a path (prefix with `*`). */
  pattern: string;
  /** The project folder it applies to; everywhere when absent. */
  cwd?: string;
}

/** What a tool call is about, in one line: the command, the file, or the first argument. */
export function toolSubject(tool: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
  if (tool === "Bash") return s("command");
  return s("file_path") || s("notebook_path") || s("path") || s("url") || s("pattern") || s("query") || s("description") || "";
}

/** A prefix rule must not let a second command ride along ("npm test; rm -rf ~"). */
const CHAINS = /[;&|<>`\n\r]|\$\(/;

export function ruleMatches(rule: Rule, tool: string, input: unknown, cwd: string): boolean {
  if (rule.tool !== tool) return false;
  if (rule.cwd && rule.cwd !== cwd) return false;
  const subject = toolSubject(tool, input);
  const p = rule.pattern.trim();
  if (p === "*") return tool !== "Bash";
  if (p.endsWith("*")) {
    const prefix = p.slice(0, -1);
    if (!prefix || !subject.startsWith(prefix)) return false;
    return tool !== "Bash" || !CHAINS.test(subject);
  }
  return subject === p;
}

export const matchRule = (rules: Rule[], tool: string, input: unknown, cwd: string) =>
  rules.find((r) => ruleMatches(r, tool, input, cwd)) ?? null;

/** The rule "Always allow" saves for a request: this exact command, or this tool in this project. */
export function ruleFor(tool: string, input: unknown, cwd: string): Rule {
  return { tool, pattern: tool === "Bash" ? toolSubject(tool, input) : "*", cwd };
}

export const ruleLabel = (r: Rule) => (r.pattern === "*" ? r.tool : `${r.tool}: ${r.pattern}`);

/** A hook's answer to Claude Code's permission request. */
export function permissionReply(allow: boolean, message?: string): string {
  const decision = allow ? { behavior: "allow" } : { behavior: "deny", message: message ?? "Denied in Switchyard." };
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
}

/** A hook's refusal of a tool call, with the reason Claude is told. */
export function denyToolReply(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  });
}

// ---------- interlocking ----------

export const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

/** A path as the yard compares them: absolute (against `cwd`), forward slashes, no `.`/`..`. */
export function normalPath(path: string, cwd: string): string {
  let p = path.replace(/\\/g, "/");
  const abs = p.startsWith("/") || /^[A-Za-z]:\//.test(p);
  if (!abs) p = `${cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/${p}`;
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "..") out.pop();
    else if (part !== "." && (part !== "" || out.length === 0)) out.push(part);
  }
  return out.join("/") || "/";
}

/** `path` relative to `dir`, or null when it's outside. */
export function relativeTo(path: string, dir: string): string | null {
  const d = normalPath(dir, dir).replace(/\/+$/, "");
  const p = normalPath(path, dir);
  if (p === d) return "";
  return p.startsWith(`${d}/`) ? p.slice(d.length + 1) : null;
}

/** "src/api, docs" → ["src/api", "docs"]. */
export const territoryParts = (t?: string) =>
  (t ?? "").split(/[,\n]/).map((x) => x.trim().replace(/^\.?\/+/, "").replace(/\/+$/, "")).filter(Boolean);

export interface Lane {
  name: string;
  /** In the middle of a turn (working, or waiting on the user inside one). */
  busy: boolean;
  /** Files (normal paths) it has edited in the turn it's in. */
  held: Set<string>;
}

/**
 * Whether a session may edit `file` now. Refused when the file is outside the session's
 * territory, or another session in the same folder is mid-turn and has already changed
 * it: two Claudes editing one file from different conversations overwrite each other.
 * Returns the reason for Claude, or null to let the edit through.
 */
export function editRefusal(file: string, dir: string, territory: string | undefined, others: Lane[]): string | null {
  const path = normalPath(file, dir);
  const parts = territoryParts(territory);
  if (parts.length) {
    const rel = relativeTo(path, dir);
    const inside = rel != null && parts.some((t) => rel === t || rel.startsWith(`${t}/`));
    if (!inside) {
      return `This session's territory in Switchyard is limited to: ${parts.join(", ")}. ${rel ?? path} is outside it, so leave it alone; tell the user if the task needs a change there.`;
    }
  }
  const holder = others.find((o) => o.busy && o.held.has(path));
  if (holder) {
    return `Another Claude session in Switchyard ("${holder.name}") is changing ${relativeTo(path, dir) ?? path} right now. Don't edit it (or work around this with a shell command): do the other parts of your task first and come back to it, or stop and say you're waiting for that session.`;
  }
  return null;
}

/** Splits a shell command into its simple commands' words (quotes removed). */
function shellWords(cmd: string): string[][] {
  const out: string[][] = [[]];
  let word = "";
  let has = false;
  let quote = "";
  const end = () => {
    if (has) out[out.length - 1].push(word);
    word = "";
    has = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && i + 1 < cmd.length) word += cmd[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < cmd.length) {
      word += cmd[++i];
      has = true;
    } else if (/\s/.test(c)) {
      end();
      if (c === "\n") out.push([]);
    } else if (c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
      // "2>&1" and ">&2" are redirections, not the end of a command.
      if (c === "&" && (word.endsWith(">") || cmd[i + 1] === ">")) {
        word += c;
        continue;
      }
      end();
      out.push([]);
    } else {
      word += c;
      has = true;
    }
  }
  end();
  return out.filter((w) => w.length);
}

const plainPath = (w: string) => !!w && !/[$*?`{}~]/.test(w) && !w.startsWith("/dev/") && !w.startsWith("&");

/**
 * The files a shell command would write, as far as its text says: where output is
 * redirected, and what `sed -i`, `perl -i`, `tee`, `rm`, `mv`, `cp`, `touch`, `truncate`
 * and `git checkout --` / `restore` / `rm` / `mv` are pointed at. It's a reading of the
 * command, not a guarantee: a script's own writes, variables and globs aren't seen.
 */
export function shellWrites(cmd: string): string[] {
  const out = new Set<string>();
  for (const all of shellWords(cmd)) {
    const words: string[] = [];
    for (let i = 0; i < all.length; i++) {
      const m = /^\d*>>?(.*)$/.exec(all[i]);
      if (!m) words.push(all[i]);
      else {
        const target = m[1] || all[++i] || "";
        if (plainPath(target)) out.add(target);
      }
    }
    // "FOO=1 sudo sed …": the command is the first word that isn't a setting or a wrapper.
    let at = 0;
    while (at < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at]) || ["sudo", "command", "env", "nice", "time", "xargs"].includes(words[at]))) at++;
    const name = (words[at] ?? "").split("/").pop()!;
    const rest = words.slice(at + 1);
    const flags = rest.filter((w) => w.startsWith("-"));
    const args = rest.filter((w) => !w.startsWith("-"));
    let files: string[] = [];
    if (name === "sed" || name === "perl") {
      const inPlace = flags.some((f) => (name === "sed" ? /^-[a-zA-Z]*i|^--in-place/.test(f) : /^-[a-zA-Z]*i/.test(f)));
      // Without -e the first word is the script, with it each -e is followed by one.
      if (inPlace) {
        const scripts = new Set<number>();
        rest.forEach((w, i) => (w === "-e" || w === "-f" || w === "--expression") && scripts.add(i + 1));
        const named = rest.filter((w, i) => !w.startsWith("-") && !scripts.has(i));
        files = scripts.size ? named : named.slice(1);
      }
    } else if (["tee", "rm", "mv", "touch", "truncate", "unlink"].includes(name)) files = args;
    else if (name === "cp") files = args.slice(-1);
    else if (name === "git") {
      const sub = args[0];
      if (sub === "restore" || sub === "rm" || sub === "mv") files = args.slice(1);
      else if (sub === "checkout" && rest.includes("--")) files = rest.slice(rest.indexOf("--") + 1);
    }
    for (const f of files) if (plainPath(f)) out.add(f);
  }
  return [...out];
}

// ---------- plan limits: pace ----------

export interface LimitSample {
  /** ms */
  t: number;
  pct: number;
}

/**
 * Minutes until a limit is full at the pace of the last half hour, or null when it
 * isn't rising (or there's too little to go on: under 4 minutes or 1 point of change).
 */
export function minutesToFull(samples: LimitSample[], now: number): number | null {
  const recent = samples.filter((s) => now - s.t <= 30 * 60_000);
  if (recent.length < 2) return null;
  const first = recent[0];
  const last = recent[recent.length - 1];
  const mins = (last.t - first.t) / 60_000;
  const rise = last.pct - first.pct;
  if (mins < 4 || rise < 1 || last.pct >= 100) return null;
  return (100 - last.pct) / (rise / mins);
}

/** Adds a reading, keeping an hour of them; a drop (the window reset) starts over. */
export function pushSample(samples: LimitSample[], t: number, pct: number): LimitSample[] {
  const last = samples[samples.length - 1];
  if (last && pct < last.pct) return [{ t, pct }];
  if (last && pct === last.pct && t - last.t < 60_000) return samples;
  return [...samples.filter((s) => t - s.t <= 60 * 60_000), { t, pct }];
}

/** When queued prompts may go again (ms), if a limit is used up right now; else null. */
export function limitHoldUntil(
  limits: { five_hour?: { used_percentage: number; resets_at: number }; seven_day?: { used_percentage: number; resets_at: number } } | null,
  now: number,
): number | null {
  let until = 0;
  for (const w of [limits?.five_hour, limits?.seven_day]) {
    if (w && w.used_percentage >= 100 && w.resets_at * 1000 > now) until = Math.max(until, w.resets_at * 1000 + 60_000);
  }
  return until || null;
}

export function fmtMinutes(m: number): string {
  if (m < 1) return "under a minute";
  if (m < 60) return `${Math.round(m)} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${Math.round(m - h * 60)} min`;
}

// ---------- diffs ----------

/**
 * The patch that undoes one hunk: the file's header from `diff` and the hunk that
 * starts at line `at` (its `@@` line), ready for `git apply -R`.
 */
export function hunkPatch(diff: string, at: number): string | null {
  const lines = diff.split("\n");
  if (!lines[at]?.startsWith("@@")) return null;
  // The diff is of one file: its header is everything before the first hunk.
  const header: string[] = [];
  for (let i = 0; i < lines.length && !lines[i].startsWith("@@"); i++) header.push(lines[i]);
  if (!header.some((l) => l.startsWith("+++ "))) return null;
  const body = [lines[at]];
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("@@") || l.startsWith("diff ") || l.startsWith("… (diff truncated)")) break;
    body.push(l);
  }
  while (body.length > 1 && body[body.length - 1] === "") body.pop();
  return [...header, ...body].join("\n") + "\n";
}

// ---------- digests ----------

export interface Digest {
  turns: number;
  prompts: string[];
  tools: number;
  commands: number;
  errors: number;
  edits: string[];
  lastMessage: string | null;
  /** What Claude said along the way, cut short. */
  notes?: string[];
  lastAtMs: number;
}

/** The request for a written summary of what one or more sessions did. */
export function summaryPrompt(sessions: { name: string; d: Digest }[], standup: boolean): string {
  const parts = sessions.map(({ name, d }) =>
    [
      `## Session: ${name}`,
      `Counts: ${digestLine(d) || "nothing"}`,
      d.prompts.length ? `What the user asked:\n${d.prompts.map((p) => `- ${p}`).join("\n")}` : "",
      d.edits.length ? `Files edited: ${d.edits.join(", ")}` : "",
      d.notes?.length ? `What Claude said along the way (oldest first):\n${d.notes.map((n) => `- ${n.replace(/\s+/g, " ")}`).join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  const ask = standup
    ? "Below are notes from today's Claude Code sessions. Write a standup update for the person who ran them: for each session, one or two plain sentences on what got done and what is still open or blocked."
    : "Below are notes from a Claude Code session that ran while its user was away. In at most three short plain sentences, tell them what was done, whether it worked, and anything they need to decide or look at.";
  return `${ask} Use only what the notes say; if they don't say whether something worked, don't guess. No preamble, no headings${standup ? " other than each session's name" : ""}.\n\n${parts.join("\n\n")}`.slice(0, 24_000);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const base = (p: string) => p.split(/[\\/]/).pop() || p;

/** "2 prompts · 14 tool calls · 3 files edited (a.ts, b.ts, c.ts) · 1 error". */
export function digestLine(d: Digest): string {
  const parts: string[] = [];
  if (d.turns) parts.push(plural(d.turns, "prompt"));
  if (d.tools) parts.push(plural(d.tools, "tool call"));
  if (d.commands) parts.push(plural(d.commands, "command"));
  if (d.edits.length) {
    const names = d.edits.slice(0, 3).map(base).join(", ");
    parts.push(`${plural(d.edits.length, "file")} edited (${names}${d.edits.length > 3 ? ", …" : ""})`);
  }
  if (d.errors) parts.push(plural(d.errors, "tool error"));
  return parts.join(" · ");
}

export const digestEmpty = (d: Digest | null) => !d || (!d.turns && !d.tools && !d.lastMessage);

/** Cuts `text` to about `max` characters at a word, with an ellipsis. */
export function excerpt(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return `${cut.slice(0, sp > max * 0.6 ? sp : max).trimEnd()}…`;
}

// ---------- names ----------

/** A worktree-safe name from free text: "Fix login (again)!" → "fix-login-again". */
export function slug(text: string, max = 40): string {
  return (
    text
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max)
      .replace(/-+$/, "") || "session"
  );
}

export function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
