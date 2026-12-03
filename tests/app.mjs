// The real app, end to end: `node tests/app.mjs` (Linux; see README, Tests).
//
// It starts the built app under WebDriver (tauri-driver + WebKitWebDriver, on a virtual
// display when there's none), with a stand-in for `claude` (tests/app/stub-claude.mjs)
// that runs the app's real hooks and follows prompts as small scripts, in a throwaway
// git repository. So the real window, pty, hook helper, bridge and git all take part;
// only Claude itself is scripted.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const app = process.env.APP ?? join(here, "..", "src-tauri", "target", "release", "switchyard");
const stub = join(here, "app", "stub-claude.mjs");
const root = mkdtempSync(join(tmpdir(), "switchyard-app-"));
const repo = join(root, "project");
const stubLog = join(root, "stub.log");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

// ---------- a project to work in ----------
mkdirSync(join(repo, "src"), { recursive: true });
writeFileSync(join(repo, "src", "app.txt"), "one\ntwo\nthree\n");
writeFileSync(join(repo, "shared.txt"), "original\n");
writeFileSync(join(repo, ".gitignore"), ".claude/\n");
git(repo, "init", "-q", "-b", "main");
git(repo, "add", "-A");
git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "Start");
git(repo, "config", "user.name", "Test");
git(repo, "config", "user.email", "test@example.com");

// ---------- the app, under WebDriver ----------
const env = { ...process.env, STUB_LOG: stubLog, XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), WEBKIT_DISABLE_DMABUF_RENDERER: "1" };
const display = process.env.DISPLAY ? [] : ["xvfb-run", "-a", "-s", "-screen 0 1400x900x24"];
const driverCmd = [...display, "tauri-driver", "--port", "4455", "--native-port", "4456"];
const driver = spawn(driverCmd[0], driverCmd.slice(1), { env, stdio: process.env.DEBUG ? "inherit" : "ignore", detached: true });
const base = "http://127.0.0.1:4455";
const wd = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json();
  if (j.value?.error) throw new Error(`${j.value.error}: ${j.value.message}`);
  return j.value;
};
let sid = "";
let failed = 0;
const cleanup = async () => {
  if (sid) await wd("DELETE", `/session/${sid}`).catch(() => {});
  try {
    process.kill(-driver.pid, "SIGTERM");
  } catch {
    // already gone
  }
  if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
};
try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(base + "/status").then((r) => r.ok, () => false)) break;
    await sleep(100);
  }
  sid = (await wd("POST", "/session", { capabilities: { alwaysMatch: { browserName: "wry", "tauri:options": { application: app } } } })).sessionId;
  /** Runs `fn` (a function's source) in the app's page. */
  const js = (fn, ...args) => wd("POST", `/session/${sid}/execute/sync`, { script: `return (${fn}).apply(null, arguments)`, args });
  /** The same for a function that returns a promise. */
  const jsAsync = (fn, ...args) => wd("POST", `/session/${sid}/execute/async`, { script: `const done = arguments[arguments.length - 1]; Promise.resolve((${fn}).apply(null, [...arguments].slice(0, -1))).then((v) => done({ ok: v }), (e) => done({ error: String(e) }))`, args }).then((r) => {
    if (r.error) throw new Error(r.error);
    return r.ok;
  });
  const invoke = (cmd, args = {}) => jsAsync((cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args), cmd, args);
  const until = async (what, check, ms = 15000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await check();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(150);
    }
  };
  const shot = async (name) => process.env.SHOTS && writeFileSync(join(process.env.SHOTS, `app-${name}.png`), Buffer.from(await wd("GET", `/session/${sid}/screenshot`), "base64"));
  const log = () => (existsSync(stubLog) ? readFileSync(stubLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const read = (...p) => (existsSync(join(...p)) ? readFileSync(join(...p), "utf8") : null);
  const check = (name, ok, detail = "") => {
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  };
  /** Queues a prompt for the session in tab `n` (1-based) through the pane's queue card. */
  const prompt = async (n, text) => {
    await js((n, text) => {
      const pane = document.querySelectorAll("#terminals .term")[n - 1];
      pane.querySelector(".ychip.queue").click();
      const ta = document.querySelector("#yard-pop textarea");
      ta.value = text;
      [...document.querySelectorAll("#yard-pop .q-add .btn")].pop().click();
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    }, n, text);
  };
  const turnEnded = (text) => until(`the turn "${text.slice(0, 30)}" to end`, () => log().some((e) => e.event === "turn-end" && e.prompt === text), 30000);

  // REAL=1: the real Claude Code instead of the stand-in (needs a signed-in `claude`, and
  // spends a little of its plan). One session; Claude asks to write a file; the app answers.
  if (process.env.REAL) {
    await until("the app's page", () => js(() => location.protocol !== "about:" && !!document.querySelector("#tabs")).catch(() => false));
    await js((repo) => {
      localStorage.setItem("settings", JSON.stringify({ binary: "", notifications: false }));
      const session = { cwd: repo, name: "real", model: "haiku", permissionMode: "", conversation: "new", extra: "", prompt: "Use the Write tool to create the file real.txt containing exactly: ok. Then stop." };
      localStorage.setItem("workspace", JSON.stringify({ active: 0, sessions: [session] }));
      setTimeout(() => location.reload(), 50);
    }, repo);
    await sleep(1500);
    // A machine where Claude Code never ran interactively gets its first-run questions
    // (text style, security notes), and a folder it hasn't seen is asked about: Enter
    // accepts each until the prompt is under way.
    await until("Claude to get to work", async () => {
      if (await js(() => !!document.querySelector(".perm-bar"))) return true;
      // (The terminal is drawn, not text in the page, so the questions can't be read: Enter
      // every few seconds. Once Claude wants a tool, the app's bar is up and this stops.)
      await sleep(3000);
      if (!(await js(() => !!document.querySelector(".perm-bar")))) for (let id = 1; id <= 4; id++) await invoke("pty_write", { id, data: "\x1b[B\r" }).catch(() => {}); // Down, Enter: "Yes, I trust this folder" is the second choice
      return false;
    }, 150000).catch(async (e) => {
      await shot("real-stuck");
      throw e;
    });
    const bar = await until("Claude's permission request in the app", () => js(() => document.querySelector(".perm-bar")?.textContent ?? ""), 90000);
    await shot("real-permission");
    check("the real Claude Code's permission request shows in the app", /Write/.test(bar) && bar.includes("real.txt") && !existsSync(join(repo, "real.txt")), bar.slice(0, 80));
    await js(() => document.querySelector(".perm-bar .btn.primary").click());
    await until("the file", () => existsSync(join(repo, "real.txt")), 60000);
    check("allowing it in the app lets Claude write the file", read(repo, "real.txt").trim() === "ok");
    const cps = await invoke("git_checkpoints", { dir: repo, key: (await js(() => JSON.parse(localStorage.getItem("workspace")).sessions))[0].ck });
    check("and the prompt was checkpointed", cps.length === 1, cps[0]?.label.slice(0, 50));
    await shot("real-done");
    throw "done";
  }

  // Sessions a and c share the project folder; b has a work tree of its own.
  await until("the app's page", () => js(() => document.readyState === "complete" && location.protocol !== "about:" && !!window.__TAURI_INTERNALS__ && !!document.querySelector("#tabs")).catch(() => false));
  await js((stub, repo) => {
    localStorage.setItem("settings", JSON.stringify({ binary: stub, notifications: false }));
    const s = (name, more = {}) => ({ cwd: repo, name, model: "", permissionMode: "", conversation: "new", extra: "", ...more });
    localStorage.setItem("workspace", JSON.stringify({ active: 0, sessions: [s("a"), s("b", { worktree: "feat" }), s("c")] }));
    localStorage.setItem("layout", JSON.stringify(["grid"]));
    setTimeout(() => location.reload(), 50);
  }, stub, repo);
  await sleep(500);
  await until("three sessions to start", () => log().filter((e) => e.event === "start").length >= 3, 30000);
  await until("their states", () => js(() => [...document.querySelectorAll("#tabs li")].length === 3));
  const starts = log().filter((e) => e.event === "start");
  check("sessions start with the app's hooks", starts.every((e) => ["PreToolUse", "PermissionRequest", "UserPromptSubmit", "PostToolUse", "Stop"].every((h) => e.hooks.includes(h))), `hooks: ${starts[0].hooks.join(", ")}`);
  const wt = join(repo, ".claude", "worktrees", "feat");
  check("a work tree session runs in its work tree", starts.some((e) => e.cwd === wt) && existsSync(wt));
  await shot("started");

  const opts = () => js(() => JSON.parse(localStorage.getItem("workspace")).sessions);
  const sessionOf = (name) => starts.find((e) => e.args[e.args.indexOf("--name") + 1] === name).session;
  const [a, b, c] = ["a", "b", "c"].map(sessionOf);
  const mine = (session) => log().filter((e) => e.session === session);
  /** Opens the command palette and runs the first command matching `text`. */
  const palette = (text) => js((text) => {
    document.querySelector("#palette-btn").click();
    const q = document.querySelector("#pal-q");
    q.value = text;
    q.dispatchEvent(new Event("input", { bubbles: true }));
    q.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
  }, text);

  // ---- a prompt: hooks around each tool call, a checkpoint before it ----
  const p1 = "write src/new.txt hello ;; bash echo ran > ran.txt";
  await prompt(1, p1);
  await turnEnded(p1);
  const kinds = mine(a).filter((e) => e.event === "hook").map((e) => `${e.hook}${e.tool ? `:${e.tool}` : ""}`).join(" ");
  check("a turn runs its tools between hooks", read(repo, "src", "new.txt") === "hello\n" && read(repo, "ran.txt") === "ran\n" && kinds === "UserPromptSubmit PreToolUse:Edit PostToolUse:Edit PreToolUse:Bash PostToolUse:Bash Stop", kinds);
  const hookMs = mine(a).filter((e) => e.event === "hook").map((e) => e.ms);
  check("a hook's round trip through the real window is quick", Math.max(...hookMs) < 500, `${hookMs.join(", ")} ms`);
  const ck = (await opts())[0].ck;
  const cps = await until("the checkpoint", async () => (await invoke("git_checkpoints", { dir: repo, key: ck })).length && invoke("git_checkpoints", { dir: repo, key: ck }));
  const since = await invoke("git_changes_since", { dir: repo, sha: cps[cps.length - 1].sha });
  check("the files were checkpointed before the prompt changed them", cps[0].label === p1 && since.files.map((f) => f.path).join() === "ran.txt,src/new.txt", `"${cps[0].label}", changed since: ${since.files.map((f) => f.path).join(", ")}`);

  // ---- interlocking: two sessions in one folder, one file ----
  const pa = "write shared.txt from-a ;; sleep 4";
  const pc = "write shared.txt from-c ;; bash echo sneaky >> shared.txt ;; write other.txt fine";
  await prompt(1, pa);
  await until("a's edit", () => mine(a).some((e) => e.event === "tool" && e.input.file_path?.endsWith("shared.txt")));
  await prompt(3, pc);
  await turnEnded(pc);
  const denied = mine(c).filter((e) => e.event === "denied");
  check("a second session can't change a file another is changing (by edit or by shell)", denied.length === 2 && denied[0].tool === "Edit" && denied[1].tool === "Bash" && denied[0].reason.includes('"a"') && read(repo, "shared.txt") === "from-a\n" && read(repo, "other.txt") === "fine\n", `${denied.map((d) => d.tool).join(" and ")} refused; shared.txt is "${read(repo, "shared.txt")?.trim()}"`);
  await turnEnded(pa);
  const pc2 = "write shared.txt from-c";
  await prompt(3, pc2);
  await turnEnded(pc2);
  check("…and can once that turn is over", read(repo, "shared.txt") === "from-c\n");

  // ---- permissions: the pane's bar, the inbox, a rule ----
  const ask = async (file) => {
    const text = `ask touch ${file}`;
    await prompt(1, text);
    return text;
  };
  let t = await ask("allowed.txt");
  await until("the permission bar", () => js(() => Number(document.querySelector("#inbox-count").textContent) >= 1 && !!document.querySelector(".perm-bar")));
  await shot("permission");
  await js(() => document.querySelector(".perm-bar .btn.primary").click());
  await turnEnded(t);
  check("a permission request is allowed from the pane", existsSync(join(repo, "allowed.txt")));
  t = await ask("denied.txt");
  await until("the request in the inbox", () => js(() => !!document.querySelector(".perm-bar")));
  await js(() => document.querySelector("#tb-inbox").click());
  await sleep(300);
  await shot("inbox");
  await js(() => [...document.querySelectorAll("#in-list li .in-acts button")].find((b) => b.textContent.includes("Deny")).click());
  await turnEnded(t);
  await js(() => document.querySelector("#inbox-dialog").close());
  check("…and denied from the inbox", !existsSync(join(repo, "denied.txt")) && mine(a).filter((e) => e.event === "permission").pop().answer === "deny");
  t = await ask("always.txt");
  await until("the permission bar", () => js(() => !!document.querySelector(".perm-bar")));
  await js(() => document.querySelectorAll(".perm-bar .btn")[1].click());
  await turnEnded(t);
  execFileSync("rm", [join(repo, "always.txt")]);
  const before = Date.now();
  await prompt(3, t); // another session of the same project
  await until("c's turn", () => mine(c).some((e) => e.event === "turn-end" && e.prompt === t));
  check("\"Always allow\" answers the same request in another session without asking", existsSync(join(repo, "always.txt")) && Date.now() - before < 5000 && mine(c).filter((e) => e.event === "permission").pop().answer === "allow");

  // ---- the queue: prompts wait their turn ----
  await prompt(1, "sleep 2");
  await prompt(1, "write queued.txt later");
  await turnEnded("write queued.txt later");
  const order = mine(a).filter((e) => e.event === "prompt" || e.event === "turn-end").map((e) => `${e.event}:${e.prompt}`).slice(-4).join(" | ");
  check("a queued prompt is sent when the turn before it ends", order === "prompt:sleep 2 | turn-end:sleep 2 | prompt:write queued.txt later | turn-end:write queued.txt later", order);

  // ---- conflict forecast between work trees ----
  const pb = "write shared.txt from-b";
  await prompt(2, pb);
  await turnEnded(pb);
  const clash = await until("the clash chip", () => js(() => document.querySelectorAll("#terminals .term")[1].querySelector(".ychip.warn")?.textContent ?? ""), 20000);
  const forecast = await invoke("git_forecast", { dirs: [repo, wt] });
  check("work trees heading for a conflict are flagged", /1 clash/.test(clash) && forecast[0]?.files.join() === "shared.txt", `chip "${clash.trim()}", files ${forecast[0]?.files}`);
  await shot("clash");

  // ---- merge train: rebase, then fast-forward ----
  const commitB = "bash git add -A && git commit -q -m feat-work";
  const commitA = "bash git checkout -- shared.txt ;; bash git add -A && git commit -q -m main-work";
  await prompt(2, commitB);
  await prompt(1, commitA);
  await turnEnded(commitB);
  await turnEnded(commitA);
  const info = await invoke("git_land_info", { dir: wt });
  await palette("Merge train");
  await until("the train's list", () => js(() => !!document.querySelector("#tr-list .tr-status")));
  await shot("train");
  await js(() => document.querySelector("#tr-go").click());
  await until("the branch to land", () => git(repo, "log", "--format=%s", "main").split("\n")[0] === "feat-work", 30000);
  const trainState = await until("the train to say so", () => js(() => document.querySelector("#tr-list li")?.dataset.state === "landed" && document.querySelector("#tr-list .tr-status").textContent));
  check("the merge train rebases a work tree and lands it", info.ahead === 1 && info.behind === 1 && git(repo, "log", "--format=%s", "main") === "feat-work\nmain-work\nStart" && read(repo, "shared.txt") === "from-b\n", `was ${info.ahead} ahead, ${info.behind} behind; main is now: ${git(repo, "log", "--format=%s", "main").split("\n").join(" < ")}; "${trainState}"`);
  await js(() => document.querySelector("#train-dialog").close());
  const after = await until("the headers to catch up", () => js(() => {
    const panes = [...document.querySelectorAll("#terminals .term")];
    const branch = panes[1].querySelector(".branch")?.textContent.trim();
    return !panes.some((p) => p.querySelector(".ychip.warn")) && branch === "worktree-feat" && branch;
  }), 10000).catch(() => null);
  check("after landing, the branch and the clash warnings are up to date", after === "worktree-feat");

  // ---- race: one prompt, several work trees ----
  await palette("Race: one prompt");
  await until("the race form", () => js(() => document.querySelector("#race-dialog").open));
  await js(() => {
    document.querySelector("#rc-text").value = "write race.txt mine";
    document.querySelector("#race-form button.primary").click();
  });
  const lanes = await until("both lanes to finish", () => {
    const done = log().filter((e) => e.event === "turn-end" && e.prompt === "write race.txt mine");
    return done.length === 2 && done;
  }, 40000);
  check("a race runs one prompt in separate work trees", lanes[0].cwd !== lanes[1].cwd && lanes.every((l) => l.cwd.includes("/.claude/worktrees/race-") && read(l.cwd, "race.txt") === "mine\n") && !existsSync(join(repo, "race.txt")), lanes.map((l) => l.cwd.split("/").pop()).join(", "));
  await sleep(500);
  await shot("race");

  // ---- closing a session forgets its checkpoints ----
  await js(() => { document.querySelector("#tabs li").click(); });
  check("a session's checkpoints exist while it's open", (await invoke("git_checkpoints", { dir: repo, key: ck })).length > 3);
} catch (err) {
  if (err !== "done") {
    failed++;
    console.log(`FAIL  ${err.message}`);
  }
} finally {
  await cleanup();
}
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
