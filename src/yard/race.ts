// Race: one prompt in several work trees; keep the best.
import { stamp } from "../yard";
import { $, button, call, h, icon, LETTERS, MAX_SESSIONS, plural, sleep } from "./core";
import type { Ctx, GitChange, Sess } from "./types";

export function initRace(y: Ctx): Pick<Ctx, "openRace" | "openRaceResults" | "renderRaces" | "racesOf"> {
  const { host, X } = y;

  // ---------- race ----------

  const raceDlg = $<HTMLDialogElement>("#race-dialog");
  const MODELS: [string, string][] = [["", "Default model"], ["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]];
  const LANE_COLORS = ["blue", "orange", "green", "purple"];

  function laneRow(model = ""): HTMLElement {
    const row = h("div", "rc-lane");
    const sel = h("select", "select");
    for (const [v, label] of MODELS) sel.append(new Option(label, v));
    sel.value = model;
    const del = button("", "icon-btn", () => {
      if ($("#rc-lanes").children.length > 2) row.remove();
      labelLanes();
    }, "Remove this lane");
    del.innerHTML = icon("x");
    row.append(h("span", "rc-letter"), sel, del);
    return row;
  }

  function labelLanes() {
    [...$("#rc-lanes").children].forEach((r, i) => (r.querySelector(".rc-letter")!.textContent = `Lane ${LETTERS[i].toUpperCase()}`));
    $<HTMLButtonElement>("#rc-add").disabled = $("#rc-lanes").children.length >= 4;
  }

  function openRace() {
    if (document.querySelector("dialog[open]")) return;
    $<HTMLInputElement>("#rc-cwd").value = host.active()?.opts.cwd ?? "";
    $("#rc-lanes").replaceChildren(laneRow(), laneRow());
    labelLanes();
    $("#rc-hint").textContent = "";
    raceDlg.returnValue = "";
    raceDlg.showModal();
    $<HTMLTextAreaElement>("#rc-text").focus();
  }

  $("#rc-add").addEventListener("click", () => {
    $("#rc-lanes").append(laneRow());
    labelLanes();
  });
  $<HTMLTextAreaElement>("#rc-text").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      $<HTMLFormElement>("#race-form").requestSubmit($("#race-form button.primary"));
    }
  });
  $("#race-form").addEventListener("submit", (e) => {
    if (((e as SubmitEvent).submitter as HTMLButtonElement | null)?.value !== "ok") return;
    const lanes = $("#rc-lanes").children.length;
    const problem = !$<HTMLInputElement>("#rc-cwd").value.trim()
      ? "Choose the project folder."
      : !$<HTMLTextAreaElement>("#rc-text").value.trim()
        ? "Write the prompt every lane gets."
        : host.sessions.length + lanes > MAX_SESSIONS
          ? `That would be more than ${MAX_SESSIONS} sessions.`
          : "";
    if (problem) {
      e.preventDefault();
      $("#rc-hint").textContent = problem;
    }
  });
  raceDlg.addEventListener("close", async () => {
    if (raceDlg.returnValue !== "ok") return;
    const cwd = $<HTMLInputElement>("#rc-cwd").value.trim();
    const prompt = $<HTMLTextAreaElement>("#rc-text").value.trim();
    if (!(await call("worktree_info", { cwd, name: "x" }))) {
      const a = host.active();
      if (a) host.toast(a.el, "A race needs a git repository: each lane runs in its own work tree.");
      return;
    }
    const id = `race-${stamp()}`;
    const models = [...$("#rc-lanes").querySelectorAll("select")].map((s) => s.value);
    models.forEach((model, i) => {
      const letter = LETTERS[i];
      host.start(
        {
          ...host.defaultsFor(cwd),
          cwd,
          model: model || host.defaultsFor(cwd).model,
          conversation: "new",
          worktree: `${id}-${letter}`,
          name: `Race ${letter.toUpperCase()}${model ? ` · ${model}` : ""}`,
          color: LANE_COLORS[i],
          race: id,
          prompt,
        },
        i > 0,
      );
    });
    $<HTMLTextAreaElement>("#rc-text").value = "";
    host.setLayout(models.length > 3 ? "grid" : "columns");
  });

  const racesOf = () => [...new Set(host.sessions.map((s) => s.opts.race).filter((r): r is string => !!r))];
  const resultsDlg = $<HTMLDialogElement>("#race-results");

  function openRaceResults() {
    if (document.querySelector("dialog[open]")) return;
    resultsDlg.showModal();
    renderRaces();
  }

  let raceRender = 0;
  async function renderRaces() {
    if (!resultsDlg.open) return;
    const turn = ++raceRender;
    const body = $("#rr-body");
    const races = racesOf();
    if (!races.length) {
      body.replaceChildren(h("p", "hint", "No race is running. Start one from the command palette: the same prompt goes to several work trees, and you keep the best result."));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const id of races) {
      const lanes = host.sessions.filter((s) => s.opts.race === id);
      const table = h("div", "rr-race");
      table.append(h("div", "lp-head", id));
      for (const s of lanes) {
        const ch = await call<{ files: GitChange[] }>("git_changes", { dir: host.dir(s) });
        const add = ch?.files.reduce((n, f) => n + (f.added ?? 0), 0) ?? 0;
        const del = ch?.files.reduce((n, f) => n + (f.removed ?? 0), 0) ?? 0;
        const x = X(s);
        const row = h("div", "rr-lane");
        const color = s.opts.color ? host.colors[s.opts.color] : "";
        if (color) row.style.setProperty("--session-color", color);
        const stats = h("span", "rr-stats");
        stats.innerHTML = ch ? `${plural(ch.files.length, "file")} <span class="add">+${add}</span> <span class="del">−${del}</span>` : "";
        const check = h("span", `rr-check ${x.check?.state ?? ""}`, x.check ? (x.check.state === "ok" ? "Check passed" : x.check.state === "failed" ? "Check failed" : "Checking…") : "");
        const acts = h("span", "rr-acts");
        acts.append(
          button("View", "btn small", () => {
            resultsDlg.close();
            host.activate(s);
            host.openChanges();
          }),
          button("Keep this one", "btn small primary", () => void pickWinner(s)),
        );
        row.append(h("span", "dot"), h("span", "rr-name", host.name(s)), h("span", "rr-state", host.stateLabel(s) || (s.running ? "Starting…" : "Ended")), stats, check, acts);
        table.append(row);
      }
      frag.append(table);
    }
    if (turn === raceRender) body.replaceChildren(frag);
  }

  async function pickWinner(winner: Sess) {
    const id = winner.opts.race;
    const losers = host.sessions.filter((s) => s.opts.race === id && s !== winner);
    const ok = await host.confirm(
      `Keep "${host.name(winner)}" and end ${losers.length === 1 ? "the other lane" : `the other ${losers.length} lanes`}? Their work trees and branches are deleted, including anything they changed.`,
      "Keep this one",
    );
    if (!ok) return;
    for (const s of losers) {
      const name = s.opts.worktree;
      const cwd = s.opts.cwd;
      await host.close(s, true);
      // The process has to let go of the folder before git can remove it.
      await sleep(400);
      if (name) await call("git_worktree_remove", { cwd, name, deleteBranch: true });
    }
    delete winner.opts.race;
    host.save();
    host.setLayout("tabs");
    host.activate(winner);
    host.toast(winner.el, "Kept. Land it with the merge train when you're happy with it.");
    if (resultsDlg.open) resultsDlg.close();
  }

  setInterval(() => resultsDlg.open && void renderRaces(), 5000);

  return { openRace, openRaceResults, renderRaces, racesOf };
}
