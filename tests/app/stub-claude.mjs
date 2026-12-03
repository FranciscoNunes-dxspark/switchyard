#!/usr/bin/env node
// A stand-in for `claude`, for tests/app.mjs: it speaks the parts of Claude Code that
// Switchyard relies on, for real. It runs the hooks from the --settings file it is given
// (so the app's hook helper and bridge are exercised), reports its state (OSC 7501),
// creates the work tree for --worktree, and "works" by following the prompt as a script:
//
//   write <file> <text>   an Edit tool call: PreToolUse hook, the write, PostToolUse hook
//   bash <command>        a Bash tool call, same hooks around it
//   ask <command>         a Bash tool call that first asks permission (PermissionRequest hook)
//   sleep <seconds>
//
// Steps are separated by " ;; ". Everything it does is appended to $STUB_LOG as JSON lines.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  console.log("2.1.0 (Claude Code)");
  process.exit(0);
}
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const first = argv.includes("--") ? argv.slice(argv.indexOf("--") + 1).join(" ") : "";
const session = process.env.SWITCHYARD_SESSION ?? "?";
const log = (entry) => process.env.STUB_LOG && appendFileSync(process.env.STUB_LOG, JSON.stringify({ session, cwd: process.cwd(), ...entry }) + "\n");

const worktree = opt("--worktree");
if (worktree) {
  const dir = join(process.cwd(), ".claude", "worktrees", worktree);
  if (!existsSync(dir)) execFileSync("git", ["worktree", "add", "-q", "-b", `worktree-${worktree}`, dir]);
  process.chdir(dir);
}
const settingsArg = opt("--settings");
const settings = settingsArg ? JSON.parse(settingsArg.trim().startsWith("{") ? settingsArg : readFileSync(settingsArg, "utf8")) : {};
log({ event: "start", args: argv, hooks: Object.keys(settings.hooks ?? {}) });

/** Runs the hooks registered for `event`, as Claude Code does; returns what they printed (parsed). */
function hook(event, extra = {}) {
  const out = [];
  for (const entry of settings.hooks?.[event] ?? []) {
    if (entry.matcher && extra.tool_name && !new RegExp(`^(${entry.matcher})$`).test(extra.tool_name)) continue;
    for (const h of entry.hooks ?? []) {
      const input = JSON.stringify({ hook_event_name: event, session_id: opt("--session-id") ?? opt("--resume") ?? "", cwd: process.cwd(), ...extra });
      const t = Date.now();
      const r = spawnSync(h.command, { shell: true, input, encoding: "utf8" });
      const text = (r.stdout ?? "").trim();
      log({ event: "hook", hook: event, tool: extra.tool_name, ms: Date.now() - t, reply: text.slice(0, 300) });
      if (text) {
        try {
          out.push(JSON.parse(text).hookSpecificOutput ?? {});
        } catch {
          // Not JSON: ignored, as Claude Code does.
        }
      }
    }
  }
  return out;
}

const say = (text) => process.stdout.write(text.replace(/\n/g, "\r\n") + "\r\n");
const state = (s) => process.stdout.write(`\x1b]7501;state=${s}\x07`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tool(name, input, run, needsPermission = false) {
  const denied = hook("PreToolUse", { tool_name: name, tool_input: input }).find((o) => o.permissionDecision === "deny");
  if (denied) {
    say(`DENIED ${name}: ${denied.permissionDecisionReason}`);
    return log({ event: "denied", tool: name, input, reason: denied.permissionDecisionReason });
  }
  if (needsPermission) {
    state("blocked:kind=permission");
    const answer = hook("PermissionRequest", { tool_name: name, tool_input: input }).map((o) => o.decision?.behavior).find(Boolean);
    state("working");
    log({ event: "permission", tool: name, input, answer: answer ?? "none" });
    if (answer !== "allow") return say(`NOT ALLOWED ${name}`);
  }
  let result = "";
  try {
    result = String(run() ?? "");
  } catch (err) {
    result = `error: ${err.message}`;
  }
  log({ event: "tool", tool: name, input, result: result.slice(0, 300) });
  hook("PostToolUse", { tool_name: name, tool_input: input });
  say(`${name} done`);
}

async function turn(prompt) {
  hook("UserPromptSubmit", { prompt });
  state("working");
  log({ event: "prompt", prompt });
  for (const step of prompt.split(" ;; ")) {
    const [verb, ...rest] = step.trim().split(" ");
    if (verb === "write") {
      const file = isAbsolute(rest[0]) ? rest[0] : join(process.cwd(), rest[0]);
      await tool("Edit", { file_path: file }, () => {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, rest.slice(1).join(" ") + "\n");
      });
    } else if (verb === "bash" || verb === "ask") {
      const command = rest.join(" ");
      await tool("Bash", { command }, () => spawnSync(command, { shell: true, encoding: "utf8" }).stdout, verb === "ask");
    } else if (verb === "sleep") await sleep(Number(rest[0]) * 1000);
    else say(`(stub: nothing to do for "${step}")`);
  }
  hook("Stop");
  log({ event: "turn-end", prompt });
  state("idle");
  say("> ");
}

// Prompts arrive as typed text ending in Enter, possibly as a bracketed paste.
let typed = "";
let busy = Promise.resolve();
process.stdin.setRawMode?.(true);
process.stdin.on("data", (chunk) => {
  for (const ch of chunk.toString("utf8").replace(/\x1b\[20[01]~/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")) {
    if (ch === "\x03") process.exit(0);
    if (ch !== "\r") typed += ch;
    else if (typed.trim()) {
      const prompt = typed.trim();
      typed = "";
      busy = busy.then(() => turn(prompt));
    }
  }
});
process.stdout.write("\x1b[?2004h\x1b]7501;?\x07");
say(`stub claude in ${process.cwd()}`);
state("idle");
if (first) busy = busy.then(() => turn(first));
