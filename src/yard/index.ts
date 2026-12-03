// The yard: what Switchyard adds on top of side-by-side sessions so that many of them
// can run without you watching each one.
//
//   bridge        Claude Code's hooks (and, for a conductor session, its tools) reach the
//                 app through the backend (src-tauri/src/bridge.rs); every request is
//                 answered here
//   inbox         everything waiting on you, in one list, answered from the keyboard
//   rules         "always allow" answers that hold in every session of a project
//   queue         prompts sent when a session finishes its turn; held while the plan's
//                 limit is used up
//   chains        after a turn: run the project's check and send failures back; hand
//                 the changes to another session for review
//   interlocking  two sessions never edit the same file at the same time; a session can
//                 be given a territory
//   forecast      sessions in different work trees that are heading for a merge conflict
//   race          one prompt in several work trees; keep the best
//   merge train   rebase, check and fast-forward finished work trees, one after another
//   conductor     a session that can start and steer other sessions
//   recipe        what a fresh work tree needs before it runs (.env, dependencies, a port)
//   watchdog      stuck, looping, or nearly out of context
//   board, crews, "while you were away", standup
//
// main.ts owns the sessions and calls in through the object `initYard` returns.
import { listen } from "@tauri-apps/api/event";

import { initAway } from "./away";
import { initBoard } from "./board";
import { initBridge } from "./bridge";
import { initChains } from "./chains";
import { initChips } from "./chips";
import { call, initCore } from "./core";
import { initCrews } from "./crews";
import { initForecast } from "./forecast";
import { initInbox } from "./inbox";
import { initPalette } from "./palette";
import { initProject, project } from "./project";
import { initQueue } from "./queue";
import { initRace } from "./race";
import { initTrain } from "./train";
import type { BridgeRequest, Core, Ctx, Host, Yard } from "./types";
import { initWatchdog } from "./watchdog";

export type { ConversationMode, Host, LaunchOptions, PaletteEntry, ProgramState, Project, Sess, Yard } from "./types";

export function initYard(host: Host): Yard {
  const y = initCore(host);
  const { X, key, envFor, refreshViews, closePop, snapshot } = y;
  // Each feature gets the shared context and hands back what the others may call.
  const features: Omit<Ctx, keyof Core> = {
    ...initChips(y),
    ...initQueue(y),
    ...initChains(y),
    ...initBridge(y),
    ...initInbox(y),
    ...initForecast(y),
    ...initProject(y),
    ...initRace(y),
    ...initTrain(y),
    ...initWatchdog(y),
    ...initAway(y),
    ...initBoard(y),
    ...initCrews(y),
  };
  Object.assign(y, features);
  const { enqueue, openInbox, openBoard, openQueue, dismissAway } = y;
  const palette = initPalette(y);

  void listen<BridgeRequest>("bridge-request", (e) => void y.onBridge(e.payload)).catch(() => {});

  setInterval(() => {
    for (const s of host.sessions) y.pump(s);
    const a = host.active();
    if (a && host.focused() && !document.hidden) X(a).lastSeen = Date.now();
  }, 2000);
  setInterval(() => y.watch(), 20_000);
  setInterval(() => void y.forecast(), 60_000);
  y.renderInbox();

  return {
    key,
    enqueue,
    snapshot,
    palette,
    openInbox,
    openBoard,
    openQueue,
    prepare(opts) {
      opts.ck ??= crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      const base = project(opts.cwd).port;
      if (opts.worktree && base && !opts.port) {
        const used = new Set(host.sessions.map((s) => s.opts.port));
        let port = base;
        while (used.has(port)) port++;
        opts.port = port;
      }
    },
    spawnExtras: (s) => ({ env: envFor(s), conductor: !!s.opts.conductor }),
    onStarted(s) {
      const x = X(s);
      x.lastHook = x.turnStart = Date.now();
      x.inTurn = false;
      x.stopped = false;
      x.lastSeen ||= Date.now();
      y.renderChips(s);
      void y.runRecipe(s);
      y.scheduleForecast(5000);
    },
    onState(s, prev, next) {
      const x = X(s);
      if (next === "working" && !x.inTurn) {
        x.inTurn = true;
        x.turnStart = Date.now();
      }
      if ((prev === "working" || prev === "blocked") && (next === "idle" || next === "done")) y.turnEnded(s);
      y.pump(s);
      refreshViews();
    },
    onExit(s) {
      const x = X(s);
      x.perm?.answer("");
      x.perm = null;
      y.showPermission(s);
      x.inTurn = false;
      x.held.clear();
      x.check = null;
      for (const w of x.waiters.splice(0)) w();
      y.renderChips(s);
    },
    onClose(s) {
      const x = X(s);
      x.perm?.answer("");
      x.perm = null;
      for (const w of x.waiters.splice(0)) w();
      for (const o of host.sessions) {
        const ox = X(o);
        if (ox.clashes.some((c) => c.other === s)) {
          ox.clashes = ox.clashes.filter((c) => c.other !== s);
          y.renderChips(o);
        }
      }
      if (y.popAnchor && s.el.contains(y.popAnchor)) closePop();
      // Its checkpoints go with it: nothing could roll back to them any more.
      if (s.opts.ck) void call("git_drop_checkpoints", { dir: s.opts.cwd, key: s.opts.ck });
      refreshViews();
    },
    onActivate(s) {
      if (host.focused()) y.seen(s);
      for (const o of host.sessions) if (o !== s) dismissAway(o);
    },
    onFocus() {
      const a = host.active();
      if (a) y.seen(a);
    },
    onInput: dismissAway,
    onAttention: refreshViews,
  };
}
