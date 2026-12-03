// The bridge: Claude Code's hooks (and, for a conductor session, its tools) reach the
// app through the backend (src-tauri/src/bridge.rs); every request is answered here.
import { invoke } from "@tauri-apps/api/core";

import { type Digest, denyToolReply, EDIT_TOOLS, editRefusal, excerpt, matchRule, normalPath, permissionReply, relativeTo, shellWrites, slug, stamp, toolSubject } from "../yard";
import { basename, call, MAX_SESSIONS, plural, sleep } from "./core";
import type { BridgeRequest, Ctx, GitChange, Sess } from "./types";

export function initBridge(y: Ctx): Pick<Ctx, "onBridge"> {
  const { host, X, refreshViews, snapshot } = y;

  // ---------- the bridge: hooks and tools ----------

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
          y.renderChips(s);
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
            y.renderChips(s);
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
        if (matchRule(y.rules(), tool, input, s.opts.cwd)) return permissionReply(true);
        // Asked again before the last one was answered: that one goes to Claude's own dialog.
        x.perm?.answer("");
        return new Promise<string>((resolve) => {
          x.perm = { tool, input, at: Date.now(), answer: resolve };
          y.showPermission(s);
          s.flagAttention("needs your permission", `${tool}: ${excerpt(toolSubject(tool, input), 140)}`);
          refreshViews();
        });
      }
      case "Stop":
        x.stopped = true;
        if (!s.statusSupported) y.turnEnded(s);
        return "";
      default:
        return "";
    }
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
        y.enqueue(s, str("prompt"));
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

  return { onBridge };
}
