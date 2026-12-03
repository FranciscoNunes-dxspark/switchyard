// Watchdog: stuck, looping, or nearly out of context.
import type { Ctx } from "./types";

const STUCK_MS = 10 * 60_000;

export function initWatchdog(y: Ctx): Pick<Ctx, "watch"> {
  const { host, X } = y;

  // ---------- watchdog ----------

  function watch() {
    for (const s of host.sessions) {
      if (!s.running) continue;
      const x = X(s);
      let changed = false;
      const stuck = s.state === "working" && !x.perm && Date.now() - Math.max(x.lastHook, x.turnStart) > STUCK_MS;
      if (stuck && !x.warn.stuck) {
        x.warn.stuck = changed = true;
        s.flagAttention("may be stuck", "Working, but no tool call for 10 minutes");
      } else if (!stuck && x.warn.stuck && s.state !== "working") {
        x.warn.stuck = undefined;
        changed = true;
      }
      const full = (host.contextPct(s) ?? 0) >= 90;
      if (full !== !!x.warn.context) {
        x.warn.context = full || undefined;
        changed = true;
        if (full) s.flagAttention("is nearly out of context", "Over 90% used: /compact frees room");
      }
      if (changed) y.renderChips(s);
    }
  }

  return { watch };
}
