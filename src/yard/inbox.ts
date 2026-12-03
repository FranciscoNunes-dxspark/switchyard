// Permissions (rules, the pane's prompt) and the inbox: everything waiting on you, in
// one list, answered from the keyboard.
import { type Rule, excerpt, matchRule, permissionReply, ruleFor, ruleLabel, toolSubject } from "../yard";
import { $, basename, button, h, icon, store } from "./core";
import type { Ctx, Item, ItemKind, Sess } from "./types";

export function initInbox(y: Ctx): Pick<Ctx, "rules" | "showPermission" | "inboxItems" | "renderInbox" | "openInbox"> {
  const { host, X, refreshViews } = y;

  // ---------- permissions: rules, the pane's prompt ----------

  const rules = () => store.get<Rule[]>("rules", []);

  type Answer = "allow" | "always" | "deny" | "terminal";

  function answerPermission(s: Sess, how: Answer) {
    const x = X(s);
    const perm = x.perm;
    if (!perm) return;
    x.perm = null;
    if (how === "always") {
      const rule = ruleFor(perm.tool, perm.input, s.opts.cwd);
      if (!rules().some((r) => JSON.stringify(r) === JSON.stringify(rule))) store.set("rules", [...rules(), rule]);
    }
    perm.answer(how === "terminal" ? "" : permissionReply(how !== "deny", "The user said no to this in Switchyard. Ask what they'd like instead."));
    showPermission(s);
    s.clearAttention();
    refreshViews();
  }

  /** The pane's own prompt for a waiting permission request (or its removal). */
  function showPermission(s: Sess) {
    const x = X(s);
    x.bar?.remove();
    x.bar = null;
    const waiting = !!x.perm;
    for (const el of [s.el, s.tab]) el.classList.toggle("perm-wait", waiting);
    if (!x.perm) return;
    const { tool, input } = x.perm;
    const bar = h("div", "perm-bar");
    const text = h("div", "perm-text");
    text.append(h("b", "", `Claude wants to use ${tool}`), h("code", "", excerpt(toolSubject(tool, input), 400) || "(no details)"));
    const btns = h("div", "perm-btns");
    btns.append(
      button("Allow", "btn small primary", () => answerPermission(s, "allow")),
      button("Always allow", "btn small", () => answerPermission(s, "always"), tool === "Bash" ? "Never ask about this exact command in this project again" : `Never ask about ${tool} in this project again`),
      button("Deny", "btn small", () => answerPermission(s, "deny")),
      button("Answer in terminal", "btn small ghost", () => answerPermission(s, "terminal"), "Show Claude Code's own prompt, with all its options"),
    );
    bar.append(text, btns);
    s.el.append(bar);
    x.bar = bar;
  }

  // ---------- inbox ----------

  function inboxItems(): Item[] {
    const items: Item[] = [];
    for (const s of host.sessions) {
      const x = X(s);
      const name = host.name(s);
      if (x.perm) items.push({ s, kind: "permission", title: `${name} wants to use ${x.perm.tool}`, detail: toolSubject(x.perm.tool, x.perm.input) });
      else if (s.state === "blocked") {
        const q = s.blockedKind() === "question";
        items.push({ s, kind: q ? "question" : "blocked", title: q ? `${name} has a question` : `${name} is waiting for an answer in its terminal`, detail: s.statusDetail() ?? "" });
      } else if (x.warn.loop || x.warn.stuck) {
        items.push({ s, kind: "warning", title: `${name} may be ${x.warn.loop ? "going in circles" : "stuck"}`, detail: x.warn.loop ?? "No tool call for 10 minutes" });
      } else if (s.attention && s.running) {
        items.push({ s, kind: "finished", title: `${name} finished`, detail: s.statusDetail() ?? "" });
      } else if (s.attention) items.push({ s, kind: "ended", title: `${name} ended`, detail: host.dir(s) });
    }
    const order: ItemKind[] = ["permission", "question", "blocked", "warning", "finished", "ended"];
    return items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  }

  const inboxDlg = $<HTMLDialogElement>("#inbox-dialog");
  let inboxPick = 0;

  function renderInbox() {
    const items = inboxItems();
    const count = $("#inbox-count");
    count.textContent = items.length ? String(items.length) : "";
    count.hidden = !items.length;
    $("#tb-inbox").classList.toggle("news", items.some((i) => i.kind !== "finished" && i.kind !== "ended"));
    if (!inboxDlg.open) return;
    inboxPick = Math.max(0, Math.min(inboxPick, items.length - 1));
    const list = $("#in-list");
    const frag = document.createDocumentFragment();
    items.forEach((it, i) => {
      const li = h("li", i === inboxPick ? "on" : "");
      li.dataset.kind = it.kind;
      const color = it.s.opts.color ? host.colors[it.s.opts.color] : "";
      if (color) li.style.setProperty("--session-color", color);
      const meta = h("div", "in-meta");
      meta.append(h("span", "in-title", it.title));
      if (it.detail) meta.append(h(it.kind === "permission" ? "code" : "span", "in-detail", excerpt(it.detail, 300)));
      const acts = h("div", "in-acts");
      const act = (label: string, k: string, run: () => void, cls = "btn small") => {
        const b = button(label, cls, (e) => (e.stopPropagation(), run()));
        b.append(h("kbd", "", k));
        acts.append(b);
      };
      if (it.kind === "permission") {
        act("Allow", "Y", () => inboxAct(it, "allow"), "btn small primary");
        act("Always", "A", () => inboxAct(it, "always"));
        act("Deny", "N", () => inboxAct(it, "deny"));
      } else if (it.kind === "finished" || it.kind === "ended" || it.kind === "warning") {
        act("Dismiss", "D", () => inboxAct(it, "dismiss"));
      }
      act("Open", "↵", () => inboxAct(it, "open"));
      li.append(h("span", "dot"), meta, acts);
      li.addEventListener("click", () => {
        inboxPick = i;
        renderInbox();
      });
      li.addEventListener("dblclick", () => inboxAct(it, "open"));
      frag.append(li);
    });
    if (!items.length) frag.append(h("li", "empty", "Nothing needs you."));
    list.replaceChildren(frag);
    list.querySelector("li.on")?.scrollIntoView({ block: "nearest" });
    renderRules();
  }

  function renderRules() {
    const all = rules();
    $("#in-rules-count").textContent = all.length ? `Always-allow rules (${all.length})` : "No always-allow rules yet";
    const list = $("#in-rules-list");
    list.replaceChildren(
      ...all.map((r, i) => {
        const li = h("li");
        const del = button("", "icon-btn", () => {
          store.set("rules", rules().filter((_, j) => j !== i));
          renderRules();
        }, "Remove this rule");
        del.innerHTML = icon("x");
        li.append(h("code", "", ruleLabel(r)), h("span", "hint", r.cwd ? `in ${basename(r.cwd)}` : "everywhere"), del);
        return li;
      }),
    );
    const cwd = (host.active() ?? host.sessions[0])?.opts.cwd;
    const here = $<HTMLOptionElement>("#in-rule-here");
    here.hidden = !cwd;
    here.textContent = cwd ? `Only in ${basename(cwd)}` : "";
    if (!cwd) $<HTMLSelectElement>("#in-rule-scope").value = "";
  }

  // A rule written by hand: a tool, and for Bash a command or a prefix ("npm run *").
  $<HTMLFormElement>("#in-rule-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const tool = $<HTMLInputElement>("#in-rule-tool").value.trim();
    const input = $<HTMLInputElement>("#in-rule-pattern");
    const pattern = input.value.trim() || "*";
    const hint = $("#in-rule-hint");
    hint.textContent = !tool ? "Name the tool: Bash, Edit, WebFetch…" : tool === "Bash" && pattern === "*" ? "For Bash, give the command, or the start of it followed by *." : "";
    if (hint.textContent) return;
    const cwd = $<HTMLSelectElement>("#in-rule-scope").value ? (host.active() ?? host.sessions[0])?.opts.cwd : undefined;
    const rule: Rule = { tool, pattern, ...(cwd ? { cwd } : {}) };
    store.set("rules", [...rules().filter((r) => !(r.tool === rule.tool && r.pattern === rule.pattern && r.cwd === rule.cwd)), rule]);
    input.value = "";
    renderRules();
    // Requests already waiting that the new rule covers are answered.
    for (const s of host.sessions) {
      const perm = X(s).perm;
      if (perm && matchRule([rule], perm.tool, perm.input, s.opts.cwd)) answerPermission(s, "allow");
    }
    renderInbox();
  });

  function inboxAct(it: Item, what: Answer | "dismiss" | "open") {
    if (what === "open") {
      inboxDlg.close();
      host.activate(it.s);
      return;
    }
    if (what === "dismiss") {
      const x = X(it.s);
      x.warn.loop = undefined;
      x.warn.stuck = undefined;
      it.s.clearAttention();
      y.renderChips(it.s);
    } else if (it.kind === "permission") answerPermission(it.s, what);
    renderInbox();
  }

  function openInbox() {
    if (inboxDlg.open) return inboxDlg.close();
    if (document.querySelector("dialog[open]")) return;
    inboxPick = 0;
    inboxDlg.showModal();
    renderInbox();
    inboxDlg.focus();
  }

  inboxDlg.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).matches("input, select")) return;
    const items = inboxItems();
    const it = items[inboxPick];
    const k = e.key.toLowerCase();
    if (k === "arrowdown" || k === "j" || k === "arrowup" || k === "k") {
      inboxPick = Math.max(0, Math.min(items.length - 1, inboxPick + (k === "arrowdown" || k === "j" ? 1 : -1)));
      renderInbox();
    } else if (!it) return;
    else if (k === "enter") inboxAct(it, "open");
    else if (k === "y" && it.kind === "permission") inboxAct(it, "allow");
    else if (k === "a" && it.kind === "permission") inboxAct(it, "always");
    else if (k === "n" && it.kind === "permission") inboxAct(it, "deny");
    else if (k === "d" && it.kind !== "permission") inboxAct(it, "dismiss");
    else return;
    e.preventDefault();
  });
  $("#tb-inbox").addEventListener("click", openInbox);

  return { rules, showPermission, inboxItems, renderInbox, openInbox };
}
