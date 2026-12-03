// Broadcast: one prompt to several sessions at once.
import type { Session } from "./main";
import { $, dirOf, displayName, toast } from "./ui";

/** What the dialog needs from the shell. */
export interface BroadcastDeps {
  sessions: Session[];
  active(): Session | null;
}
let deps: BroadcastDeps;

// ---------- broadcast ----------

export function openBroadcast() {
  const { sessions } = deps;
  const list = $("#bc-sessions");
  list.innerHTML = "";
  const running = sessions.filter((s) => s.running);
  for (const s of sessions) {
    const label = document.createElement("label");
    label.className = "bc-item";
    label.innerHTML = `<input type="checkbox" /><span class="dot"></span><span class="bc-name"></span><span class="bc-path"></span>`;
    const box = label.querySelector("input")!;
    box.checked = s.running;
    box.disabled = !s.running;
    box.dataset.idx = String(sessions.indexOf(s));
    label.querySelector(".bc-name")!.textContent = displayName(s.opts);
    label.querySelector(".bc-path")!.textContent = s.running ? dirOf(s.opts) : "not running";
    if (s.state) label.dataset.state = s.state;
    list.appendChild(label);
  }
  $("#bc-hint").textContent = running.length ? "" : "No running sessions.";
  const dlg = $<HTMLDialogElement>("#broadcast-dialog");
  dlg.returnValue = "";
  dlg.showModal();
  $<HTMLTextAreaElement>("#bc-text").focus();
}

export function initBroadcast(d: BroadcastDeps) {
  deps = d;

  $<HTMLTextAreaElement>("#bc-text").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      $<HTMLFormElement>("#broadcast-form").requestSubmit($("#broadcast-form button.primary"));
    }
  });

  $<HTMLDialogElement>("#broadcast-dialog").addEventListener("close", () => {
    const { sessions } = deps;
    const active = deps.active();
    const dlg = $<HTMLDialogElement>("#broadcast-dialog");
    if (dlg.returnValue !== "ok") return;
    const text = $<HTMLTextAreaElement>("#bc-text").value;
    if (!text.trim()) return;
    const targets = [...document.querySelectorAll<HTMLInputElement>("#bc-sessions input:checked")]
      .map((b) => sessions[Number(b.dataset.idx)])
      .filter((s) => s?.running);
    for (const s of targets) s.sendPrompt(text);
    $<HTMLTextAreaElement>("#bc-text").value = "";
    if (active) toast(active.el, `Sent to ${targets.length} session${targets.length === 1 ? "" : "s"}`);
  });
}
