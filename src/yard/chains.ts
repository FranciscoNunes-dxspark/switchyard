// Chains: after a turn, run the project's check and send failures back; hand the
// changes to another session for review.
import { call } from "./core";
import { project } from "./project";
import type { Ctx, GitChange, ScriptResult, Sess } from "./types";

export const checkFeedback = (cmd: string, r: ScriptResult) =>
  `The project's check failed (\`${cmd}\`, ${r.timedOut ? "timed out" : `exit code ${r.code ?? "unknown"}`}). Find the cause and fix it; don't weaken or skip the check. The end of its output:\n\n${r.output.slice(-6000).trim() || "(no output)"}`;

export function initChains(y: Ctx): Pick<Ctx, "runCheck" | "turnEnded" | "waitTurn"> {
  const { host, X, byKey, envFor } = y;

  // ---------- chains: what happens when a turn ends ----------

  async function runCheck(s: Sess): Promise<ScriptResult | null> {
    const cmd = project(s.opts.cwd).check;
    if (!cmd) return null;
    const x = X(s);
    x.check = { state: "running", output: "" };
    y.renderChips(s);
    const r = await call<ScriptResult>("run_script", { dir: host.dir(s), script: cmd, env: envFor(s), timeoutSecs: 900 });
    x.check = r ? { state: r.code === 0 ? "ok" : "failed", output: r.timedOut ? `${r.output}\n(timed out after 15 minutes)` : r.output } : null;
    y.renderChips(s);
    return r;
  }

  function turnEnded(s: Sess) {
    const x = X(s);
    if (!x.inTurn) return;
    x.inTurn = false;
    x.held.clear();
    for (const w of x.waiters.splice(0)) w();
    void afterTurn(s);
    // What it just changed may now clash with another work tree.
    y.scheduleForecast(2000);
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
          y.send(s, checkFeedback(proj.check, r));
          return;
        }
        s.flagAttention("couldn't get the check to pass", `${proj.check} still fails after 3 rounds`);
      }
    }
    if (s.opts.queue?.length) return y.pump(s);
    const reviewer = byKey(s.opts.reviewer);
    if (reviewer && reviewer !== s && reviewer.running) {
      const ch = await call<{ files: GitChange[]; branch: string | null }>("git_changes", { dir: host.dir(s) });
      if (ch?.files.length) {
        const files = ch.files.slice(0, 40).map((f) => `- ${f.path}`).join("\n");
        y.enqueue(
          reviewer,
          `Please review the changes another Claude session ("${host.name(s)}") just made in ${host.dir(s)}${ch.branch ? ` (branch ${ch.branch})` : ""}. Changed files:\n${files}\n\nRead them with \`git -C ${host.dir(s)} diff HEAD\` (and the new files directly). Don't edit anything there. Reply with concrete findings, most important first: bugs, missed cases, anything that doesn't do what it claims.`,
        );
        host.toast(s.el, `Asked ${host.name(reviewer)} to review`);
      }
    }
    y.scheduleForecast(2000);
    y.renderRaces();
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

  return { runCheck, turnEnded, waitTurn };
}
