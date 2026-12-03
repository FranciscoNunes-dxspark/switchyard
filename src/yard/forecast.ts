// Conflict forecast: sessions in different work trees that are heading for a merge conflict.
import { call } from "./core";
import type { Ctx } from "./types";

export function initForecast(y: Ctx): Pick<Ctx, "scheduleForecast" | "forecast"> {
  const { host, X } = y;

  // ---------- conflict forecast ----------

  let forecastTimer = 0;
  let forecasting = false;

  function scheduleForecast(ms: number) {
    clearTimeout(forecastTimer);
    forecastTimer = window.setTimeout(() => void forecast(), ms);
  }

  /** Finds sessions in different work trees of one repository that changed the same lines. */
  async function forecast() {
    if (forecasting) return;
    const list = host.sessions.filter((s) => s.running && !s.opts.landed);
    const dirs = [...new Set(list.map((s) => host.dir(s)))];
    const before = new Map(host.sessions.map((s) => [s, JSON.stringify(X(s).clashes.map((c) => [c.other.uid, c.files]))]));
    let found: { a: number; b: number; files: string[] }[] = [];
    if (dirs.length > 1) {
      forecasting = true;
      found = (await call<typeof found>("git_forecast", { dirs })) ?? [];
      forecasting = false;
    }
    for (const s of host.sessions) X(s).clashes = [];
    for (const f of found) {
      const as = list.filter((s) => host.dir(s) === dirs[f.a]);
      const bs = list.filter((s) => host.dir(s) === dirs[f.b]);
      for (const a of as) for (const b of bs) {
        // Lanes of one race are alternatives: only one of them lands.
        if (a.opts.race && a.opts.race === b.opts.race) continue;
        X(a).clashes.push({ other: b, files: f.files });
        X(b).clashes.push({ other: a, files: f.files });
      }
    }
    for (const s of host.sessions) {
      const now = JSON.stringify(X(s).clashes.map((c) => [c.other.uid, c.files]));
      if (now !== before.get(s)) y.renderChips(s);
    }
  }

  return { scheduleForecast, forecast };
}
