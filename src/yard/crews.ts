// Crews: a set of sessions saved to be launched together; implementer + reviewer.
import { $, h, MAX_SESSIONS, store } from "./core";
import type { Crew, Ctx } from "./types";

export function initCrews(y: Ctx): Pick<Ctx, "crews" | "openCrew" | "launchCrew" | "launchPair"> {
  const { host, key } = y;

  // ---------- crews ----------

  const crews = () => store.get<Crew[]>("crews", []);
  const crewDlg = $<HTMLDialogElement>("#crew-dialog");

  function openCrew() {
    if (document.querySelector("dialog[open]") || !host.sessions.length) return;
    $<HTMLInputElement>("#cw-name").value = "";
    $("#cw-list").replaceChildren(...host.sessions.map((s) => h("li", "", `${host.name(s)} · ${s.opts.cwd}`)));
    crewDlg.returnValue = "";
    crewDlg.showModal();
    $<HTMLInputElement>("#cw-name").focus();
  }

  crewDlg.addEventListener("close", () => {
    const name = $<HTMLInputElement>("#cw-name").value.trim();
    if (crewDlg.returnValue !== "ok" || !name) return;
    const members = host.sessions.map((s) => ({
      cwd: s.opts.cwd,
      model: s.opts.model,
      permissionMode: s.opts.permissionMode,
      extra: s.opts.extra,
      name: s.opts.name,
      color: s.opts.color,
      conductor: s.opts.conductor,
    }));
    store.set("crews", [...crews().filter((c) => c.name !== name), { name, members }]);
    const a = host.active();
    if (a) host.toast(a.el, `Saved the crew "${name}"`);
  });

  function launchCrew(c: Crew) {
    c.members.slice(0, MAX_SESSIONS - host.sessions.length).forEach((m, i) => host.start({ ...m, conversation: "new" }, i > 0));
  }

  /** Two sessions in the active one's folder: one builds, the other reviews each turn. */
  function launchPair(cwd: string) {
    const d = host.defaultsFor(cwd);
    const reviewer = host.start({ ...d, cwd, conversation: "new", name: "Reviewer", color: "purple", permissionMode: "plan" }, true);
    host.start({ ...d, cwd, conversation: "new", name: "Implementer", color: "blue", reviewer: key(reviewer) });
    host.setLayout("columns");
  }

  return { crews, openCrew, launchCrew, launchPair };
}
