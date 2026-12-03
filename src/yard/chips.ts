// The chips on a pane's header: setup, check, clashes, warnings, the queue.
import { territoryParts } from "../yard";
import { clock, h, icon, plural } from "./core";
import { project } from "./project";
import type { Ctx, Sess } from "./types";

export function initChips(y: Ctx): Pick<Ctx, "renderChips"> {
  const { host, X, byKey, pop, openPop, refreshViews } = y;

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
      () => y.openQueue(s),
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

  return { renderChips };
}
