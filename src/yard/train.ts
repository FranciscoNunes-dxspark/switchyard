// Merge train: rebase, check and fast-forward finished work trees, one after another.
import { invoke } from "@tauri-apps/api/core";

import { $, call, h, plural } from "./core";
import { checkFeedback } from "./chains";
import { NO_PROJECT, project } from "./project";
import type { Ctx, Sess } from "./types";

interface LandInfo {
  branch: string;
  root: string;
  target: string;
  clean: boolean;
  ahead: number;
  behind: number;
}

export function initTrain(y: Ctx): Pick<Ctx, "openTrain" | "landable" | "hasTrain"> {
  const { host, X } = y;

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
    host.sessions.forEach(y.renderChips);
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
      const turn = y.waitTurn(s);
      y.enqueue(s, prompt);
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
        const r = await y.runCheck(s);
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
        y.scheduleForecast(1000);
        return;
      } catch (err) {
        throw `${info.target} couldn't be fast-forwarded: ${String(err).split("\n")[0]}`;
      }
    }
    throw "Gave up after several rounds.";
  }

  const hasTrain = () => !!train;

  return { openTrain, landable, hasTrain };
}
