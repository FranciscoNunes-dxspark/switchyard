// How much work the web view does: `node tests/perf.mjs` (prints timings; nothing passes or fails).
// The app runs in headless Chromium against the scripted backend of ui.mjs, with 8 sessions.
import { readFileSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright";

const src = readFileSync(new URL("./ui.mjs", import.meta.url), "utf8");
const from = src.indexOf("function fakeBackend()");
const fakeBackend = src.slice(from, src.indexOf("\n}\n", from) + 2);
const SESSIONS = ["a", "b", "c", "d", "e", "f", "g", "h"];

const server = await createServer({ server: { port: 0, strictPort: false }, logLevel: "error" });
await server.listen();
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.addInitScript(`window.__sessions = ${JSON.stringify(SESSIONS)}; window.__sessionOpts = {}; window.__storage = {}; (${fakeBackend})();`);
await page.goto(server.resolvedUrls.local[0]);
await page.waitForTimeout(2500);
const cdp = await page.context().newCDPSession(page);
await cdp.send("Performance.enable");
const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
const row = (name, value) => console.log(`${name.padEnd(46)} ${value}`);
const hooks = await page.evaluate(() => typeof window.__hook === "function");
const sessions = await page.evaluate(() => document.querySelectorAll("#tabs li").length);
row("sessions open", sessions);

// 1. Doing nothing for 10 seconds.
{
  await page.evaluate(() => { window.__log = []; window.__n = {}; const inv = window.__TAURI_INTERNALS__.invoke; window.__TAURI_INTERNALS__.invoke = (c, a) => ((window.__n[c] = (window.__n[c] ?? 0) + 1), inv(c, a)); });
  const m0 = await metrics();
  await page.waitForTimeout(10_000);
  const m1 = await metrics();
  const n = await page.evaluate(() => window.__n);
  row("idle 10 s: main thread busy", `${((m1.TaskDuration - m0.TaskDuration) * 1000).toFixed(0)} ms (script ${((m1.ScriptDuration - m0.ScriptDuration) * 1000).toFixed(0)} ms, layout ${((m1.LayoutDuration - m0.LayoutDuration) * 1000).toFixed(0)} ms)`);
  row("idle 10 s: backend calls", Object.entries(n).sort((a, b) => b[1] - a[1]).map(([c, k]) => `${c} ${k}`).join(", "));
}

// 1b. The same once every session has reported through a hook.
if (hooks) {
  await page.evaluate(() => { for (let s = 1; s <= 8; s++) window.__hook(900000 + s, s, "Stop"); });
  await page.waitForTimeout(1500);
  await page.evaluate(() => { window.__n = {}; });
  await page.waitForTimeout(10_000);
  const n = await page.evaluate(() => window.__n);
  row("idle 10 s, sessions with hooks: backend calls", Object.entries(n).sort((a, b) => b[1] - a[1]).map(([c, k]) => `${c} ${k}`).join(", "));
}

// 2. A lot of terminal output into the session on screen.
{
  const r = await page.evaluate(async () => {
    const line = "\x1b[32mcompiling\x1b[0m src/some/module/file.ts ... ok 0123456789 abcdefghij\r\n";
    const chunk = line.repeat(Math.ceil(65536 / line.length));
    const total = 16 * 1024 * 1024;
    let acked = 0;
    const inv = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (c, a) => { if (c === "pty_ack" && a.id === 1) acked += a.bytes; return inv(c, a); };
    const t = performance.now();
    let sent = 0;
    while (sent < total) {
      window.__send(1, chunk);
      sent += chunk.length;
      // The backend stops sending when too much is unacknowledged.
      while (sent - acked > 1024 * 1024) await new Promise((r) => setTimeout(r, 1));
    }
    while (acked < sent) await new Promise((r) => setTimeout(r, 1));
    return { ms: performance.now() - t, mb: sent / 1048576 };
  });
  row("terminal output", `${r.mb.toFixed(0)} MB in ${r.ms.toFixed(0)} ms (${(r.mb / (r.ms / 1000)).toFixed(1)} MB/s)`);
}

// 3. Sessions changing state again and again (each change redraws tabs, headers, chips).
{
  const r = await page.evaluate(async () => {
    const n = 2000;
    const t = performance.now();
    for (let i = 0; i < n; i++) {
      window.__send(1 + (i % 8), `\x1b]7501;state=${i % 16 < 8 ? "working" : "idle"}\x07`);
      if (i % 50 === 49) await new Promise((r) => setTimeout(r, 0));
    }
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    return (performance.now() - t) / n;
  });
  row("a session's state change", `${r.toFixed(3)} ms each`);
}

if (hooks) {
  // 4. Hook events: every edit and shell command of every session passes through here.
  const r = await page.evaluate(async () => {
    const n = 4000;
    let replies = 0;
    const inv = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (c, a) => { if (c === "bridge_reply") replies++; return inv(c, a); };
    for (let s = 1; s <= 8; s++) window.__hook(100000 + s, s, "UserPromptSubmit", { prompt: "go" });
    const t = performance.now();
    for (let i = 0; i < n; i++) {
      const s = 1 + (i % 8);
      if (i % 2) window.__hook(i, s, "PreToolUse", { tool_name: "Bash", tool_input: { command: `npm test -- file${i}` } });
      else window.__hook(i, s, "PreToolUse", { tool_name: "Edit", tool_input: { file_path: `/w/${"abcdefgh"[s - 1]}/src/dir${i % 40}/file${i}.ts` } });
      if (i % 100 === 99) await new Promise((r) => setTimeout(r, 0));
    }
    while (replies < n + 8) await new Promise((r) => setTimeout(r, 1));
    return (performance.now() - t) / n;
  });
  row("a hook event (edit or command), answered", `${r.toFixed(3)} ms each, with 8 sessions mid-turn holding 250 files each`);

  // 5. Permission requests arriving with the inbox open.
  const p = await page.evaluate(async () => {
    document.querySelector("#tb-inbox").click();
    const n = 400;
    const t = performance.now();
    for (let i = 0; i < n; i++) {
      window.__hook(200000 + i, 1 + (i % 8), "PermissionRequest", { tool_name: "Bash", tool_input: { command: `make target-${i}` } });
      if (i % 20 === 19) await new Promise((r) => requestAnimationFrame(r));
    }
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    return (performance.now() - t) / n;
  });
  row("a permission request, inbox open", `${p.toFixed(3)} ms each`);
}

await cdp.send("HeapProfiler.collectGarbage");
const end = await metrics();
row("JS heap in use", `${(end.JSHeapUsedSize / 1048576).toFixed(1)} MB`);
row("DOM nodes kept (after a collection)", `${end.Nodes}, of which ${await page.evaluate(() => document.querySelectorAll("*").length)} in the page`);
await browser.close();
await server.close();
process.exit(0);
