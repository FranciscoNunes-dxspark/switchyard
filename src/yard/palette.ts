// The yard's entries in the command palette.
import { basename, plural, store } from "./core";
import type { Ctx, PaletteEntry } from "./types";

export function initPalette(y: Ctx): () => PaletteEntry[] {
  const { host, snapshot } = y;

  // ---------- palette ----------

  function palette(): PaletteEntry[] {
    const mod = navigator.platform.toUpperCase().includes("MAC") ? "⌘" : "Ctrl+Shift+";
    const items: PaletteEntry[] = [];
    const a = host.active();
    const n = y.inboxItems().length;
    items.push({ label: "Inbox: everything waiting on you", hint: [n ? `${n} waiting` : "", `${mod}I`].filter(Boolean).join(" · "), run: y.openInbox });
    items.push({ label: "Board: sessions by status, and issues to start", hint: `${mod}Y`, run: y.openBoard });
    if (a) items.push({ label: `Queue a prompt for “${host.name(a)}” · automation`, hint: `${mod}E`, run: () => y.openQueue(a) });
    items.push({ label: "Race: one prompt in parallel work trees…", run: y.openRace });
    if (y.racesOf().length) items.push({ label: "Race results: compare the lanes and keep one", run: y.openRaceResults });
    if (y.landable().length || y.hasTrain()) items.push({ label: "Merge train: land finished work trees…", run: () => void y.openTrain() });
    items.push({ label: "Standup: what each session did today", run: () => void y.openStandup() });
    if (a) {
      items.push({ label: `Project settings for ${basename(a.opts.cwd)}: check, work tree setup, ports…`, run: () => y.openProject(a.opts.cwd) });
      items.push({ label: `Crew: implementer + reviewer in ${basename(a.opts.cwd)}`, run: () => y.launchPair(a.opts.cwd) });
      items.push({ label: "Crew: save the open sessions as a crew…", run: y.openCrew });
      items.push({ label: "Checkpoint the files now", run: () => void snapshot(a, "Manual checkpoint").then(() => host.toast(a.el, "Checkpoint saved")) });
    }
    for (const c of y.crews()) {
      items.push({ label: `Crew: launch “${c.name}”`, hint: plural(c.members.length, "session"), run: () => y.launchCrew(c) });
      items.push({ label: `Crew: delete “${c.name}”`, run: () => store.set("crews", y.crews().filter((x) => x.name !== c.name)) });
    }
    return items;
  }

  return palette;
}
