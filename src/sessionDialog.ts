// The dialog that names a session and gives it a colour.
import type { Session } from "./main";
import { $, SESSION_COLORS, dirOf, displayName } from "./ui";

// ---------- session name & colour ----------

let editing: Session | null = null;

export function openSessionDialog(s: Session) {
  editing = s;
  $<HTMLInputElement>("#ss-name").value = s.opts.name ?? "";
  $<HTMLInputElement>("#ss-name").placeholder = displayName({ ...s.opts, name: undefined });
  $("#ss-path").textContent = dirOf(s.opts);
  const sw = $("#ss-colors");
  sw.innerHTML = "";
  for (const key of ["", ...Object.keys(SESSION_COLORS)]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "swatch" + ((s.opts.color ?? "") === key ? " on" : "");
    b.dataset.v = key;
    b.title = key ? key[0].toUpperCase() + key.slice(1) : "No colour";
    if (key) b.style.background = SESSION_COLORS[key];
    b.addEventListener("click", () => sw.querySelectorAll(".swatch").forEach((x) => x.classList.toggle("on", x === b)));
    sw.appendChild(b);
  }
  const dlg = $<HTMLDialogElement>("#session-dialog");
  dlg.returnValue = "";
  dlg.showModal();
  $<HTMLInputElement>("#ss-name").select();
}

/** `saved` stores the workspace once a session's name or colour changed. */
export function initSessionDialog(saved: () => void) {
  $<HTMLDialogElement>("#session-dialog").addEventListener("close", () => {
    const s = editing;
    editing = null;
    if (!s || $<HTMLDialogElement>("#session-dialog").returnValue !== "ok") return;
    const name = $<HTMLInputElement>("#ss-name").value.trim();
    s.opts.name = name || undefined;
    s.opts.color = $("#ss-colors").querySelector<HTMLButtonElement>(".swatch.on")?.dataset.v || undefined;
    s.applyIdentity();
    saved();
  });
}
