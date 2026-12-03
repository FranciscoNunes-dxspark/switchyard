# Switchyard

A workspace for running [Claude Code](https://docs.claude.com/en/docs/claude-code) sessions side by side,
built with Tauri 2. (Formerly Claude Desk.)

It runs the real `claude` binary in a pseudo-terminal (via `portable-pty`) and renders it with xterm.js.
Every Claude Code feature — slash commands, permission prompts, plan mode, MCP, hooks — works the same as in your terminal.
The app adds a window around it:

- **Tabs or split view** – run several sessions, one at a time or side by side, stacked, or in a grid
  (switcher in the header bar, or ⌘\\ / Ctrl+Shift+\\ to cycle). Drag the dividers to resize panes
  (double-click a divider to even them out); double-click a pane's header or press ⌘↵ / Ctrl+Shift+↵ to
  maximise it.
- **Exact session status** – each tab and pane shows *Working…*, *Needs permission*, *Has a question*,
  *Done* or *Ready*, straight from Claude Code (its OSC 7501 status reports), with the task's title.
- **Worktree per session** – start a session in its own git worktree and branch (Claude Code's
  `--worktree`), so parallel sessions on one repository don't edit the same files.
- **Changes panel** – the files the active session has changed, with +/− counts and a diff view
  (⌘G / Ctrl+Shift+G). Hover a diff line and click **+** to leave Claude a comment on it; **Send to
  Claude** sends all of them as one prompt, with each file, line and the code it's about. **Commit…**
  commits every change (optionally pushing it), **Push** sends unpushed commits (the first push sets
  the upstream; it never stops to ask for a password), and **Open PR with Claude** asks the session to
  push the branch and open a pull request.
- **To-do list** – Claude's checklist (TodoWrite, or its task tools) as a progress count on each tab and
  a chip in the pane header showing the current step; click it for the whole list.
- **Documents panel** – the plans, markdown files and claude.ai artifacts the session's conversation
  produced, newest first: plans and markdown rendered (and kept current while Claude edits them),
  artifacts previewed in a sandboxed frame with a link to claude.ai. A session that writes a new one
  gets a badge (⌘D / Ctrl+Shift+D).
- **Broadcast** – send one prompt to several sessions at once (⌘J / Ctrl+Shift+J).
- **Command palette** – ⌘K / Ctrl+Shift+K to jump to a session or run any command. Rename sessions and
  give them a colour (double-click or right-click a tab); drag tabs to reorder them.
- **Conversation history** – search and reopen conversations from every project (⌘O / Ctrl+Shift+O).
- **Per-project defaults** – each folder remembers the model, permission mode and extra arguments you
  last used there.
- **Needs-attention alerts** – when a session you're not looking at finishes working (or rings the
  terminal bell / sends a notification), its tab and pane are badged and, if the window isn't focused,
  you get a desktop notification. Turn notifications off in Settings.
- **Resume conversations** – the New session dialog can start fresh, continue the latest conversation,
  or pick any earlier conversation in that folder (read from `~/.claude/projects`).
- **Paste images** – paste a screenshot (⌘V, or Ctrl+Shift+V) and it's saved to a temp file and its path
  is typed into the prompt, which Claude Code reads as an image.
- **Search** – ⌘F / Ctrl+Shift+F searches the terminal's scrollback.
- **Git branch** – each session's header shows the current branch.
- **Appearance** – dark, light or system theme; a choice of 13 bundled coding fonts — Cascadia Mono (default, 12 px), JetBrains Mono, Fira Code, Geist Mono, IBM Plex Mono, Source Code Pro, Iosevka, Commit Mono, Monaspace Neon, Victor Mono, Maple Mono, Roboto Mono, Ubuntu Mono — or any font installed on your computer; compact, normal or relaxed line spacing. All in Settings.
- **Reopens your workspace** – sessions, layout and the active session come back when the app starts,
  each continuing its own conversation (turn off in Settings).
- **Updates itself** – checks shortly after starting; when a new version is out, a toast offers
  **Install and restart**, and your sessions reopen afterwards. Settings → *Check for updates*.
- **Launch options** – folder picker, recent folders, model, permission mode, any extra args
- **Exit / restart** – a banner when Claude exits; Restart (or press Enter) to start again
- **Drag & drop** – drop files onto a session to insert their paths; drop a folder with no session running to start one there
- **CLI status** – shows the detected Claude Code version, or "CLI not found"
- **Shift+Enter** inserts a newline in the prompt; links are clickable

### Running many sessions at once

Switchyard also listens to each session (through Claude Code's own hooks, see
[How the app hears from Claude](#how-the-app-hears-from-claude)), which is what these are built on:

- **Inbox** (⌘I / Ctrl+Shift+I) – every permission request and alert from every session in one list.
  Answer without switching: **Y** allow, **A** always allow, **N** deny, **↵** open the session. The
  same request also shows as a bar in its pane. *Always allow* saves a rule (this exact command, or this
  tool, in this project) that answers the same request in any session from then on; the rules are
  listed, and removable, at the bottom of the inbox, where you can also write one by hand: a tool and
  a command or its start (`npm run *`), for this project or everywhere. A command with `;`, `&&`, a
  pipe or a redirect never matches a prefix rule.
- **Prompt queue** (⌘E / Ctrl+Shift+E) – line up prompts for a session; each is sent when the turn
  before it ends. With a **check command** set for the project, the session can run it after every
  turn and hand a failure straight back to Claude (up to three times in a row), and pass a finished
  turn to a **reviewer** session.
- **Night shift** – the plan-limit popover shows how long the limit lasts at the current pace. When
  a limit is used up, queued prompts wait and go out a minute after it resets.
- **Race** – one prompt in two to four work trees at once, optionally on different models. *Race
  results* compares what each lane changed (and its check result); keeping one closes the others and
  deletes their work trees.
- **Merge train** – lands finished work trees one after another: rebase onto the main work tree's
  branch, run the check, fast-forward. When something is in the way (uncommitted changes, a conflict,
  a failing check), that session's Claude is asked to sort it out and the train tries again.
- **Conductor** – a session started with *Conductor* on gets tools to list the other sessions, start
  new ones (in work trees), send them prompts and read their status and changes.
- **Interlocking** – two sessions in the same folder can't edit the same file during overlapping
  turns: the second is refused and told who has it. A session can also be given a **territory**
  (folders it may edit). Shell commands count as far as their text says what they write (a
  redirection, `sed -i`, `tee`, `rm`, `mv`, `cp`, `git checkout --`/`restore`); what a script does
  inside isn't seen. Turn interlocking off in Settings.
- **Conflict forecast** – work trees of one repository are test-merged against each other in the
  background; a session whose changes would conflict with another's gets a chip naming the files.
- **Checkpoints** – the files are snapshotted before every prompt (hidden git refs; your branch and
  index aren't touched). In the Changes panel, pick *Since <prompt>* to see what one turn did,
  **Roll back** to it, or **Branch off**: a new work tree with the files as they were, and a new
  session that remembers the conversation up to that prompt and nothing after. Untracked files
  over 50 MB are left out of checkpoints, and a session's checkpoints go when it's closed.
- **Revert one part** – hover a hunk in the Changes panel and click **Revert**; right-click a file to
  discard all its changes. A checkpoint is taken first.
- **Stuck watchdog** – flags a session that has worked for 10 minutes without a tool call, has run
  the same command five times, or whose context is 90% full.
- **While you were away** – come back to a session after a few minutes and a card says what it did
  meanwhile: prompts, tool calls, files edited, errors and Claude's last message. *Standup* (command
  palette) gives the same for every session today, ready to copy. **Summarise** / **Write it up**
  asks Claude's small model for a few written sentences instead (only when clicked: it uses a
  little of your plan).
- **Board** (⌘Y / Ctrl+Shift+Y) – sessions in columns (Needs you, Working, Review, Idle, Landed) and
  the repository's open GitHub issues (needs the `gh` CLI); **Start** opens a session on an issue in
  its own work tree.
- **Work tree setup** – per project: files to copy into a new work tree (`.env`…), a setup command
  (`npm install`), and a base port so each work tree gets its own `PORT`. In the command palette:
  *Project settings*.
- **Crews** – save the open sessions as a crew and launch them together later, or start an
  implementer + reviewer pair in one step.

## Requirements

- Claude Code installed and logged in (`claude` works in your terminal)
- Rust (stable) and Node.js 18+
- Tauri platform prerequisites: https://v2.tauri.app/start/prerequisites/
  (Linux: `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev`)

## Run

```bash
npm install
npm run tauri dev
```

Build an installer (`.dmg` / `.msi` / `.deb` / `.AppImage`, depending on the OS):

```bash
npm run tauri build
```

## Tests

CI (`.github/workflows/ci.yml`) runs these on every pull request; the Rust tests on
Linux, Windows and macOS.

```bash
npm run build:hook                     # once: the hook helper the Rust build bundles
cd src-tauri && cargo test --release   # backend: pty I/O, flow control, status line, usage, git
npm run test:ui                        # the app in headless Chromium against a scripted backend
```

`npm run test:ui` needs Playwright's Chromium once: `npx playwright install chromium`.
Its scenarios are ways a session used to freeze, ignore input or end up in a wrong
state (each one fails on the code before its fix), and the features above driven by
the events Claude Code's hooks send. `node tests/ui.mjs "merge train"` runs the scenarios
whose name contains that text; `SHOTS=<folder>` saves screenshots along the way.

`npm run test:app` (Linux) drives the built app itself: the real window under WebDriver, on a
virtual display, in a throwaway git repository, with a stand-in for `claude`
(`tests/app/stub-claude.mjs`) that runs the app's real hooks and follows prompts as small scripts.
It covers what the scripted backend can't: the hook helper and bridge, checkpoints, interlocking,
the inbox, the queue, the conflict forecast, the merge train and a race, against real git. It needs
`npx tauri build --no-bundle` first, plus `tauri-driver` (`cargo install tauri-driver`), WebKit's
driver and `xvfb` (`apt install webkit2gtk-driver xvfb`). `REAL=1 npm run test:app` uses your real,
signed-in Claude Code instead for one permission round trip (it spends a little of your plan).

`node tests/perf.mjs` prints how much work the web view does with 8 sessions (idle, terminal
output, state changes, hook events). For the backend,
`BENCH_DIR=<a repository> cargo test --release -- --ignored snapshot_speed --nocapture` times
checkpoints and the conflict forecast there, and `BENCH_FILE=<a transcript> … digest_speed` the
"while you were away" digest.

## Releases and updates

**Renamed from Claude Desk.** Installed copies of Claude Desk update to Switchyard like to any
other release. The identifier changed too (`com.dxspark.claudedesk` → `com.dxspark.switchyard`):
on its first launch the app copies its data (settings, open sessions, recent folders) from the
old identifier's folders before any window opens (`src-tauri/src/migrate.rs`); the old folders
are left as they were. On Windows the installer keys an install by its name, so Switchyard's
installer removes the old Claude Desk folder, shortcuts, uninstall entry and `claude-desk.exe`
(`src-tauri/windows/hooks.nsh`); a pinned taskbar shortcut may need pinning again.

Updates are looked for in this repository under its new name first, then its old one
(`claude-desk`), so renaming the repository on GitHub doesn't strand installed copies.

Releases work like Fleet's desktop window:

1. **Building.** Every push to `main` that changes the app runs the Release workflow, which builds the
   installers on macOS (Apple Silicon and Intel), Windows and Linux. *Actions → Release → Run workflow*
   runs it by hand.
2. **Versioning.** The version is the last `v…` release's patch plus one, or `tauri.conf.json`'s
   version when that's higher; raise it there for a minor or major version.
3. **Releasing.** Each run on `main` publishes `v<version>` as the latest release, with the installers,
   their signatures, and `latest.json`, which names the newest version and the file each platform installs.
4. **Checking.** Ten seconds after starting (and every 6 hours), the app reads
   `releases/latest/download/latest.json` (`tauri.conf.json` → `plugins.updater`). If it names a newer
   version, a toast says so.
5. **Installing.** *Install and restart* downloads it, checks its signature against the public key built
   into the app, refuses anything not signed with the matching private key, installs it and restarts.

The private key is the repository secret `TAURI_SIGNING_PRIVATE_KEY` (no password). Until that secret
exists, the workflow still builds the installers (download them from the run's *Artifacts*) but doesn't
release them, and says so in its log. **Losing the private key means installed copies can't be updated
any more**: they'd need reinstalling with a build that has a new key pair
(`npx tauri signer generate`, and the new public key in `tauri.conf.json`).

The app downloads updates without a GitHub login, so **the releases must be public** — as with Fleet,
whose repository is public. On Linux, only the AppImage updates itself; `.deb`/`.rpm` installs are
updated with the package manager.

The builds aren't code-signed, so the first launch shows a warning:

- **macOS:** right-click the app → **Open** → **Open**. If it says the app is "damaged", run
  `xattr -cr "/Applications/Switchyard.app"`.
- **Windows:** SmartScreen → **More info** → **Run anyway**.

## Shortcuts

| Action | macOS | Linux / Windows |
| --- | --- | --- |
| New session | ⌘T | Ctrl+Shift+T |
| Close session | ⌘W | Ctrl+Shift+W |
| Settings | ⌘, | Ctrl+Shift+, |
| Search terminal | ⌘F | Ctrl+Shift+F |
| Collapse / expand sidebar | ⌘B | Ctrl+Shift+B |
| Command palette | ⌘K | Ctrl+Shift+K |
| Changes panel | ⌘G | Ctrl+Shift+G |
| Documents panel | ⌘D | Ctrl+Shift+D |
| Broadcast a prompt | ⌘J | Ctrl+Shift+J |
| Conversation history | ⌘O | Ctrl+Shift+O |
| Inbox | ⌘I | Ctrl+Shift+I |
| Board | ⌘Y | Ctrl+Shift+Y |
| Queue a prompt | ⌘E | Ctrl+Shift+E |
| Maximise / restore pane | ⌘↵ | Ctrl+Shift+↵ |
| Cycle layout (tabs → side by side → stacked → grid) | ⌘\\ | Ctrl+Shift+\\ |
| Switch tab | Ctrl+Tab / Ctrl+Shift+Tab | same |
| Jump to tab N | ⌘1–9 | Ctrl+Shift+1–9 |
| Copy / paste (text or image) | ⌘C / ⌘V | Windows: Ctrl+C (with a selection) / Ctrl+V, or Ctrl+Shift+C / Ctrl+Shift+V. Linux: Ctrl+Shift+C / Ctrl+Shift+V |

Plain Ctrl+T, Ctrl+C and the like go to Claude Code itself.

## How `claude` is found

Apps launched from the Dock or Start menu don't inherit your shell's `PATH`, so the app:

1. uses the path set in **Settings → Claude binary**, if any; otherwise
2. on macOS/Linux, runs `claude` through your login shell (`$SHELL -l -c 'exec claude "$@"'`), so nvm/asdf/Homebrew paths apply;
   on Windows, through `cmd /C claude`;
3. and also adds the usual install locations (`~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin`, `/usr/local/bin`, npm global) to `PATH`.

If the sidebar says **CLI not found**, run `which claude` (or `where claude`) in a terminal and paste the result into Settings.

## How the app hears from Claude

Each session is started with a small `--settings` file that registers five Claude Code hooks
(`UserPromptSubmit`, `PreToolUse` for edits and shell commands, `PermissionRequest`, `PostToolUse`,
`Stop`). The hook command is a small helper program installed beside the app (`switchyard-hook`,
about 2 ms a call; the app's own executable does the same job as `switchyard hook` if that file is
missing). It passes the event to the running app over a loopback socket (a random port and token
per run) and prints the app's answer. That answer is how a permission is allowed or denied from the
inbox and how an edit is refused by interlocking; an empty answer leaves Claude Code to do what it
normally does, which is also what happens if the app is gone or doesn't answer. A prompt waits for
its checkpoint (three seconds at most); a finished tool call and the end of a turn are only passed
on, without waiting. A conductor session gets one more thing: an MCP server (`switchyard-hook mcp`)
whose tool calls take the same route.

The same events tell the app when to re-read a session's status, usage and documents, so sessions
aren't polled every two seconds (only every ten, as a safety net).

Your own settings and hooks still apply. A `--settings` file (or JSON) you pass in a session's
extra arguments is merged with these: your status line and hooks keep working, with the app's
hooks added after yours.

## Layout

```
src/main.ts            UI: tabs, layouts, the new-session dialog, xterm.js sessions
src/ui.ts              what main.ts and its panels share: DOM helpers, the store, session names
src/settings.ts        the stored settings and their dialog
src/changes.ts         changes panel: diffs, checkpoints, review comments, commit and push
src/documents.ts       documents panel: plans, markdown files, artifact previews
src/docs.ts            its plain functions: document names, markdown rendering, to-do summary
src/todos.ts           to-do popover
src/limits.ts          plan usage limits: bars, rings and the details card
src/search.ts          search in a terminal
src/broadcast.ts       one prompt to several sessions
src/sessionDialog.ts   a session's name and colour
src/history.ts         conversation history of every project
src/palette.ts         command palette dialog
src/updater.ts         update check, download and restart
src/yard/index.ts      the yard: sets up the features below, and what main.ts calls
src/yard/types.ts      what main.ts provides, and what the features share
src/yard/core.ts       helpers, per-session state, the popover
src/yard/chips.ts      chips on a pane's header
src/yard/queue.ts      prompt queue
src/yard/chains.ts     after a turn: the project's check, a reviewer
src/yard/bridge.ts     hooks (interlocking, checkpoints, permission requests) and the conductor's tools
src/yard/inbox.ts      permission prompt, always-allow rules, inbox
src/yard/forecast.ts   conflict forecast
src/yard/project.ts    per-project settings, work tree setup
src/yard/race.ts       race
src/yard/train.ts      merge train
src/yard/watchdog.ts   stuck, looping, nearly out of context
src/yard/away.ts       "while you were away", standup
src/yard/board.ts      board, GitHub issues
src/yard/crews.ts      crews
src/yard/palette.ts    the yard's palette commands
src/yard.ts            their rules as plain functions: permission rules, interlocking, limit pace
src/style.css
src-tauri/src/pty.rs   PTY spawn / write / resize / kill, flow control, `claude --version`
src-tauri/src/extras.rs  conversations (per folder and across projects), git branch, clipboard images
src-tauri/src/git.rs     worktree paths, changed files and diffs for the changes panel
src-tauri/src/bridge.rs  the loopback bridge that hooks and the conductor's tools report to
src-tauri/hook/          the helper program Claude Code runs for each hook (also compiled into the app)
scripts/build-hook.mjs   builds it where the app's build expects it (`npm run build:hook`)
tests/ui.mjs, perf.mjs   the web view against a scripted backend: scenarios, and timings
tests/app.mjs            the built app under WebDriver, with tests/app/stub-claude.mjs for `claude`
src-tauri/src/yard.rs    checkpoints, rollback, hunk revert, conflict forecast, rebase and fast-forward
src-tauri/src/tasks.rs   check and setup scripts, file copies into work trees, GitHub issues
src-tauri/src/digest.rs  what a conversation did since a given time
src-tauri/src/docs.rs    plans, markdown files and artifacts a conversation produced; artifact previews
scripts/                 release version and latest.json (used by the Release workflow)
src/themes.ts          terminal colours for dark and light
src-tauri/src/lib.rs   Tauri setup
```

`src-tauri/src/extras.rs` lists past conversations, reads the git branch and saves pasted images.

Output streams from Rust to the webview as raw bytes over a Tauri `Channel`; keystrokes go back through the `pty_write` command.
Closing the app kills any running sessions.
