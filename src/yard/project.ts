// Per-project settings (check, work tree setup, ports) and the recipe a fresh work
// tree needs before it runs (.env, dependencies, a port).
import { territoryParts } from "../yard";
import { $, call, sleep, store } from "./core";
import type { Ctx, Project, ScriptResult, Sess } from "./types";

export const NO_PROJECT: Project = { check: "", setup: "", copy: ".env, .env.local", port: 0 };

export function project(cwd: string): Project {
  return { ...NO_PROJECT, ...store.get<Record<string, Partial<Project>>>("projects", {})[cwd] };
}

export function initProject(y: Ctx): Pick<Ctx, "runRecipe" | "openProject"> {
  const { host, X, envFor } = y;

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
    y.renderChips(s);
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
    y.renderChips(s);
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
    host.sessions.forEach(y.renderChips);
  });

  return { runRecipe, openProject };
}
