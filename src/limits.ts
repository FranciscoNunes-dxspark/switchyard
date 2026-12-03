// Plan usage limits: the sidebar's bars and rings, and the card with the details.
import { type LimitSample, fmtMinutes, minutesToFull, pushSample } from "./yard";
import { $ } from "./ui";

export interface LimitWindow {
  used_percentage: number;
  resets_at: number;
}
export interface RateLimits {
  five_hour?: LimitWindow;
  seven_day?: LimitWindow;
}

// ---------- plan usage limits ----------
// Claude Code reports the subscription's 5-hour and weekly usage to its status line;
// they're the account's, so the sidebar shows the latest any session reported.

export let limits: RateLimits | null = null;
/** When Claude Code last reported the limits (ms). */
let limitsAt = 0;

/** Readings of the 5-hour limit over the last hour, for its pace. */
let limitSamples: LimitSample[] = [];
let paceWarned = 0;
let desktopNotify: (title: string, body: string) => void = () => {};

export function noteLimits(l: RateLimits) {
  limits = l;
  limitsAt = Date.now();
  if (l.five_hour) limitSamples = pushSample(limitSamples, limitsAt, l.five_hour.used_percentage);
  renderLimits();
  // Once per window: the limit will be hit well before it resets.
  const pace = limitPace();
  if (pace && pace.mins <= 20 && l.five_hour && paceWarned !== l.five_hour.resets_at) {
    paceWarned = l.five_hour.resets_at;
    void desktopNotify("Plan limit ahead", `At this pace the 5-hour limit is used up in about ${fmtMinutes(pace.mins)}. Queued prompts wait for the reset.`);
  }
}

/** When the 5-hour limit fills at the current pace, if that's before it resets. */
function limitPace(): { mins: number } | null {
  const w = limits?.five_hour;
  const mins = minutesToFull(limitSamples, Date.now());
  if (!w || mins == null || Date.now() + mins * 60_000 >= w.resets_at * 1000) return null;
  return { mins };
}

type LimitRow = { label: string; cls: "five" | "week"; pct: number; resetsAt: number };

/** The limit windows to show: those Claude Code reported and that haven't reset yet. */
function limitRows(): LimitRow[] {
  const now = Date.now() / 1000;
  const rows: LimitRow[] = [];
  for (const [label, cls, w] of [["5-hour", "five", limits?.five_hour], ["Weekly", "week", limits?.seven_day]] as const) {
    if (w && w.resets_at > now) rows.push({ label, cls, pct: Math.max(0, Math.min(100, w.used_percentage)), resetsAt: w.resets_at });
  }
  return rows;
}

/** "in 2 h 5 min" / "in 2 d 21 h" until `at` (s), and the clock time: "11:25", "tomorrow 09:25", "Sat 09:25". */
function resetWhen(at: number): { left: string; clock: string } {
  const secs = Math.max(0, at - Date.now() / 1000);
  const left =
    secs < 3600
      ? `${Math.max(1, Math.round(secs / 60))} min`
      : secs < 86400
        ? `${Math.floor(secs / 3600)} h ${Math.floor((secs % 3600) / 60)} min`
        : `${Math.floor(secs / 86400)} d ${Math.floor((secs % 86400) / 3600)} h`;
  const d = new Date(at * 1000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const tomorrow = new Date(Date.now() + 86400_000).toDateString();
  const clock =
    d.toDateString() === new Date().toDateString()
      ? time
      : d.toDateString() === tomorrow
        ? `tomorrow ${time}`
        : `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
  return { left: `in ${left}`, clock };
}

const limitLevel = (pct: number) => (pct >= 90 ? "full" : pct >= 70 ? "high" : "ok");

function renderLimits() {
  const el = $("#limits");
  const rows = limitRows();
  el.hidden = !rows.length;
  el.replaceChildren(
    ...rows.map((r) => {
      const row = document.createElement("div");
      row.className = `limit ${r.cls}`;
      row.dataset.level = limitLevel(r.pct);
      row.innerHTML = `<span class="l-name"></span><span class="meter"><i></i></span><span class="l-pct"></span>`;
      row.querySelector(".l-name")!.textContent = r.label;
      row.querySelector<HTMLElement>(".meter i")!.style.width = `${r.pct}%`;
      row.querySelector(".l-pct")!.textContent = `${Math.round(r.pct)}%`;
      return row;
    }),
  );
  // The collapsed sidebar's version: 5-hour as the outer ring, weekly inside it.
  const box = $("#limit-rings");
  box.hidden = !rows.length;
  for (const cls of ["five", "week"] as const) {
    const arc = box.querySelector<SVGCircleElement>(`.arc.${cls}`)!;
    const pct = rows.find((r) => r.cls === cls)?.pct ?? 0;
    arc.style.display = pct > 0 ? "" : "none"; // a round cap would still draw a dot at 0
    arc.style.strokeDasharray = `${pct} 100`;
    arc.dataset.level = limitLevel(pct);
  }
  if (limitPopFor) {
    if (rows.length) renderLimitPop();
    else closeLimitPop();
  }
}

// ---------- plan limits: details card ----------
// Hovering or focusing the limits (rings or bars) opens a card with each limit's use,
// when it resets, and how fresh the numbers are.

const limitPop = $("#limit-pop");
let limitPopFor: HTMLElement | null = null;
let limitPopClose = 0;

function renderLimitPop() {
  const anchor = limitPopFor;
  if (!anchor) return;
  const rows = limitRows();
  const ago = Math.round((Date.now() - limitsAt) / 60000);
  limitPop.innerHTML = `<div class="lp-head">Plan usage</div>`;
  for (const r of rows) {
    const { left, clock } = resetWhen(r.resetsAt);
    const row = document.createElement("div");
    row.className = `lp-row ${r.cls}`;
    row.dataset.level = limitLevel(r.pct);
    row.innerHTML = `<svg class="lp-ring" viewBox="0 0 20 20" aria-hidden="true"><circle class="track" cx="10" cy="10" r="7" /><circle class="arc" cx="10" cy="10" r="7" pathLength="100" /></svg>
      <div class="lp-main"><div class="lp-top"><span class="lp-name"></span><span class="lp-pct"></span></div>
      <div class="lp-bar"><i></i></div><div class="lp-reset"></div></div>`;
    row.querySelector(".lp-name")!.textContent = `${r.label} limit`;
    row.querySelector(".lp-pct")!.textContent = `${Math.round(r.pct)}% used`;
    row.querySelector<SVGCircleElement>(".arc")!.style.strokeDasharray = `${r.pct} 100`;
    row.querySelector<HTMLElement>(".lp-bar i")!.style.width = `${r.pct}%`;
    row.querySelector(".lp-reset")!.textContent = `Resets ${left} · ${clock}`;
    const pace = r.cls === "five" ? limitPace() : null;
    if (pace) {
      const p = document.createElement("div");
      p.className = "lp-pace";
      p.textContent = `At this pace: used up in about ${fmtMinutes(pace.mins)}`;
      row.querySelector(".lp-main")!.appendChild(p);
    }
    limitPop.appendChild(row);
  }
  const foot = document.createElement("div");
  foot.className = "lp-foot";
  foot.textContent = ago < 1 ? "Updated just now" : `Updated ${ago} min ago`;
  if (anchor.id === "limit-rings") {
    const legend = document.createElement("div");
    legend.textContent = "Outer ring 5-hour · inner ring weekly";
    foot.prepend(legend);
  }
  limitPop.appendChild(foot);
  // Beside the anchor, vertically centred on it and kept inside the window.
  limitPop.hidden = false;
  const a = anchor.getBoundingClientRect();
  const h = limitPop.offsetHeight;
  limitPop.style.left = `${Math.round(a.right + 10)}px`;
  limitPop.style.top = `${Math.round(Math.max(8, Math.min(innerHeight - h - 8, a.top + a.height / 2 - h / 2)))}px`;
}

function openLimitPop(anchor: HTMLElement) {
  clearTimeout(limitPopClose);
  if (!limitRows().length) return;
  limitPopFor = anchor;
  renderLimitPop();
}

function closeLimitPop() {
  clearTimeout(limitPopClose);
  limitPopFor = null;
  limitPop.hidden = true;
}

/** Wires the limits to their card; `notify` is the desktop notification. */
export function initLimits(notify: (title: string, body: string) => void) {
  desktopNotify = notify;
  for (const anchor of [$("#limits"), $("#limit-rings")]) {
    anchor.addEventListener("mouseenter", () => openLimitPop(anchor));
    anchor.addEventListener("focus", () => openLimitPop(anchor));
    // A short grace period lets the pointer travel onto the card without it closing.
    anchor.addEventListener("mouseleave", () => (limitPopClose = window.setTimeout(closeLimitPop, 150)));
    anchor.addEventListener("blur", closeLimitPop);
    anchor.addEventListener("keydown", (e) => e.key === "Escape" && closeLimitPop());
  }
  limitPop.addEventListener("mouseenter", () => clearTimeout(limitPopClose));
  limitPop.addEventListener("mouseleave", closeLimitPop);
  // Keep the times current while it's open.
  setInterval(() => limitPopFor && renderLimitPop(), 30_000);

  setInterval(renderLimits, 60_000); // drop a window once it has reset
}
