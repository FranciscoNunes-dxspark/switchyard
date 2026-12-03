// "While you were away": what a session did since you last looked; and the standup,
// what each session did today.
import { invoke } from "@tauri-apps/api/core";

import { type Digest, digestEmpty, digestLine, excerpt, summaryPrompt } from "../yard";
import { $, button, call, h, icon } from "./core";
import type { Ctx, Sess } from "./types";

const AWAY_MS = 3 * 60_000;

export function initAway(y: Ctx): Pick<Ctx, "seen" | "dismissAway" | "openStandup"> {
  const { host, X } = y;

  // ---------- while you were away ----------

  async function showAway(s: Sess, since: number) {
    const id = s.opts.conversationId;
    if (!id) return;
    const d = await call<Digest>("conversation_digest", { cwd: host.dir(s), id, sinceMs: since });
    if (!d || digestEmpty(d) || (!d.tools && !d.turns) || host.active() !== s) return;
    const x = X(s);
    x.away?.remove();
    const card = h("div", "away-card");
    const head = h("div", "away-head");
    const close = button("", "icon-btn", () => dismissAway(s), "Dismiss");
    close.innerHTML = icon("x");
    head.append(h("b", "", `While you were away · ${Math.max(1, Math.round((Date.now() - since) / 60_000))} min`), close);
    card.append(head, h("div", "away-line", digestLine(d)));
    const msg = h("div", "away-msg", d.lastMessage ? excerpt(d.lastMessage, 420) : "");
    if (d.lastMessage) card.append(msg);
    const acts = h("div", "away-acts");
    if (d.edits.length) acts.append(button("See the changes", "btn small", () => (dismissAway(s), host.openChanges())));
    // Written by Claude's small model, only when asked: it spends a little of the plan.
    const sum = button("Summarise", "btn small", async () => {
      sum.disabled = true;
      sum.textContent = "Summarising…";
      const text = await summarise(summaryPrompt([{ name: host.name(s), d }], false));
      sum.remove();
      if (!msg.isConnected) acts.before(msg);
      msg.textContent = text ?? "Claude couldn't be asked for a summary just now.";
      msg.classList.toggle("written", !!text);
    }, "Ask Claude for a short written summary (uses a little of your plan)");
    acts.append(sum);
    card.append(acts);
    s.el.append(card);
    x.away = card;
  }

  function dismissAway(s: Sess) {
    const x = X(s);
    x.away?.remove();
    x.away = null;
  }

  function seen(s: Sess) {
    const x = X(s);
    const last = x.lastSeen;
    x.lastSeen = Date.now();
    if (last && Date.now() - last > AWAY_MS) void showAway(s, last);
  }

  const summarise = (prompt: string) => invoke<string>("claude_summary", { binary: host.binary(), prompt }).catch(() => null);

  // ---------- standup ----------

  const standupDlg = $<HTMLDialogElement>("#standup-dialog");
  let standupText = "";

  async function openStandup() {
    if (document.querySelector("dialog[open]")) return;
    const body = $("#su-body");
    body.replaceChildren(h("p", "hint", "Reading today's conversations…"));
    standupDlg.showModal();
    const midnight = new Date().setHours(0, 0, 0, 0);
    const frag = document.createDocumentFragment();
    const md: string[] = [`# Standup · ${new Date().toLocaleDateString()}`];
    const did: { name: string; d: Digest }[] = [];
    for (const s of host.sessions) {
      const d = s.opts.conversationId ? await call<Digest>("conversation_digest", { cwd: host.dir(s), id: s.opts.conversationId, sinceMs: midnight }) : null;
      const sec = h("section", "su-item");
      const color = s.opts.color ? host.colors[s.opts.color] : "";
      if (color) sec.style.setProperty("--session-color", color);
      const state = host.stateLabel(s) || (s.running ? "" : "Ended");
      sec.append(h("h3", "", `${host.name(s)}${state ? ` · ${state}` : ""}`));
      md.push(`\n## ${host.name(s)}${s.branch ? ` (${s.branch})` : ""}`);
      if (!d || digestEmpty(d)) {
        sec.append(h("p", "hint", "Nothing today."));
        md.push("Nothing today.");
      } else {
        did.push({ name: host.name(s), d });
        sec.append(h("p", "su-line", digestLine(d)));
        md.push(digestLine(d));
        if (d.prompts.length) {
          const ul = h("ul");
          for (const p of d.prompts) ul.append(h("li", "", excerpt(p, 160)));
          sec.append(ul);
          md.push(...d.prompts.map((p) => `- ${excerpt(p, 160)}`));
        }
        if (d.lastMessage) {
          sec.append(h("p", "su-msg", excerpt(d.lastMessage, 500)));
          md.push(`\n> ${excerpt(d.lastMessage, 500).replace(/\n+/g, "\n> ")}`);
        }
      }
      frag.append(sec);
    }
    if (!host.sessions.length) frag.append(h("p", "hint", "No sessions are open."));
    standupText = md.join("\n");
    body.replaceChildren(frag);
    const write = $<HTMLButtonElement>("#su-write");
    write.hidden = !did.length;
    write.disabled = false;
    write.textContent = "Write it up";
    write.onclick = async () => {
      write.disabled = true;
      write.textContent = "Writing…";
      const text = await summarise(summaryPrompt(did, true));
      write.textContent = text ? "Written" : "Couldn't write it";
      if (!text || !standupDlg.open) return;
      body.querySelector(".su-written")?.remove();
      body.prepend(h("section", "su-item su-written", text));
      standupText = `${md[0]}\n\n${text}\n${md.slice(1).join("\n")}`;
    };
  }
  $("#su-copy").addEventListener("click", () => {
    void invoke("write_clipboard_text", { text: standupText }).catch(() => navigator.clipboard.writeText(standupText).catch(() => {}));
    $("#su-copy").textContent = "Copied";
    setTimeout(() => ($("#su-copy").textContent = "Copy as markdown"), 1500);
  });

  return { seen, dismissAway, openStandup };
}
