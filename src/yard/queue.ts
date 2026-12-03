// Prompts sent when a session finishes its turn; held while the plan's limit is used up.
// Its card also holds what happens when a turn ends (check, reviewer, territory).
import { excerpt, limitHoldUntil, territoryParts } from "../yard";
import { button, clock, h, icon } from "./core";
import { project } from "./project";
import type { Ctx, Sess } from "./types";

export function initQueue(y: Ctx): Pick<Ctx, "pump" | "send" | "enqueue" | "openQueue"> {
  const { host, X, key, byKey, pop, closePop, openPop, refreshPop } = y;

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
        y.renderChips(s);
      }
      return;
    }
    x.holdUntil = 0;
    const text = q.shift()!;
    if (!q.length) delete s.opts.queue;
    host.save();
    send(s, text);
    y.renderChips(s);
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
    y.renderChips(s);
    pump(s);
  }

  function openQueue(s: Sess) {
    const anchor = s.el.querySelector<HTMLElement>('.ychip[data-act="queue"]') ?? s.el.querySelector<HTMLElement>(".pane-head")!;
    if (y.popAnchor === anchor && !pop.hidden) return closePop();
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
          y.renderChips(s);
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
      y.renderChips(s);
    });
    const label = h("span");
    label.append(
      "Run the check and send failures back to Claude, up to 3 rounds",
      h("small", "", proj.check ? proj.check : "This project has no check command yet."),
    );
    check.append(box, label);
    pop.append(check);
    if (!proj.check) pop.append(button("Set a check command…", "btn small", () => (closePop(), y.openProject(s.opts.cwd))));

    const rev = h("label", "q-opt col");
    const sel = h("select", "select");
    sel.append(new Option("Nobody", ""));
    for (const o of host.sessions) if (o !== s) sel.append(new Option(host.name(o), key(o)));
    sel.value = byKey(s.opts.reviewer) ? s.opts.reviewer! : "";
    sel.addEventListener("change", () => {
      s.opts.reviewer = sel.value || undefined;
      host.save();
      y.renderChips(s);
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
      y.renderChips(s);
    });
    ter.append(h("span", "", "Territory: the only folders this session may edit"), tin);
    pop.append(ter);
  }

  return { pump, send, enqueue, openQueue };
}
