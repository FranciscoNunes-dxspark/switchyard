// The yard's types: what main.ts provides (Host, Sess), what it gets back (Yard), and
// what the yard's own modules share (Ctx).
import type { Todo } from "../docs";
import type { Rule } from "../yard";

// ---------- what main.ts provides ----------

export type ConversationMode = "new" | "continue" | "resume";

export interface LaunchOptions {
  cwd: string;
  model: string;
  permissionMode: string;
  conversation: ConversationMode;
  resumeId?: string;
  resumeTitle?: string;
  /** Claude Code's id for this session's conversation, so it can be reopened exactly. */
  conversationId?: string;
  extra: string;
  /** Display name chosen by the user (also passed to Claude Code as --name). */
  name?: string;
  /** Colour tag (a SESSION_COLORS key). */
  color?: string;
  /** Run in a git worktree of this name (Claude Code's --worktree). */
  worktree?: string;
  /** Where the session actually runs: the worktree's folder, once known. */
  workdir?: string;
  /** Names this session's checkpoints (and other sessions' references to it). */
  ck?: string;
  /** The prompt a new session starts with (given to `claude` itself). */
  prompt?: string;
  /** Prompts waiting for the session to finish its turn. */
  queue?: string[];
  /** After each turn, run the project's check and send failures back. */
  autoCheck?: boolean;
  /** `ck` of the session asked to review this one's changes when it finishes. */
  reviewer?: string;
  /** May start and steer other sessions (Switchyard's tools are added to it). */
  conductor?: boolean;
  /** The PORT this session's dev servers get. */
  port?: number;
  /** The race it's a lane of. */
  race?: string;
  /** Its branch was landed by the merge train. */
  landed?: boolean;
  /** Folders (relative, comma-separated) it may edit; everything when empty. */
  territory?: string;
  /** The work tree's setup recipe has run. */
  setupDone?: boolean;
}

export type ProgramState = "working" | "blocked" | "idle" | "done";

/** A session, as the yard sees it (main.ts's Session). */
export interface Sess {
  readonly uid: number;
  readonly opts: LaunchOptions;
  readonly el: HTMLDivElement;
  readonly tab: HTMLLIElement;
  readonly pty: number | null;
  readonly running: boolean;
  state: ProgramState | null;
  statusSupported: boolean;
  attention: boolean;
  branch: string | null;
  todos: Todo[];
  sendPrompt(text: string): void;
  flagAttention(what: string, detail?: string): void;
  clearAttention(): void;
  blockedKind(): string | undefined;
  /** What Claude says it's doing, or is asking. */
  statusDetail(): string | undefined;
  focus(): void;
  /** Claude just did something (a hook said so): re-read its status, usage and documents soon. */
  nudge(branch: boolean): void;
}

interface LimitWindow {
  used_percentage: number;
  resets_at: number;
}

export interface Host {
  sessions: Sess[];
  active(): Sess | null;
  focused(): boolean;
  activate(s: Sess): void;
  start(opts: LaunchOptions, background?: boolean): Sess;
  close(s: Sess, force?: boolean): Promise<void>;
  save(): void;
  toast(where: HTMLElement, message: string): void;
  confirm(message: string, okLabel: string): Promise<boolean>;
  name(s: Sess): string;
  dir(s: Sess): string;
  defaultsFor(cwd: string): Pick<LaunchOptions, "model" | "permissionMode" | "extra">;
  stateLabel(s: Sess): string;
  limits(): { five_hour?: LimitWindow; seven_day?: LimitWindow } | null;
  /** The `claude` program set in Settings, if any. */
  binary(): string | null;
  notify(title: string, body: string): void;
  openChanges(): void;
  setLayout(layout: string): void;
  interlock(): boolean;
  /** How full the session's context is (0–100), when known. */
  contextPct(s: Sess): number | null;
  colors: Record<string, string>;
}

export interface PaletteEntry {
  label: string;
  hint?: string;
  run: () => void;
}

export interface Yard {
  /** Fills in what a new session needs before it exists (its key, its port). */
  prepare(opts: LaunchOptions): void;
  spawnExtras(s: Sess): { env: Record<string, string>; conductor: boolean };
  onStarted(s: Sess): void;
  onState(s: Sess, prev: ProgramState | null, next: ProgramState | null): void;
  onExit(s: Sess): void;
  onClose(s: Sess): void;
  onActivate(s: Sess): void;
  onFocus(): void;
  onInput(s: Sess): void;
  onAttention(): void;
  enqueue(s: Sess, text: string): void;
  snapshot(s: Sess, label: string): Promise<void>;
  key(s: Sess): string;
  palette(): PaletteEntry[];
  openInbox(): void;
  openBoard(): void;
  openQueue(s: Sess): void;
}
export interface Project {
  /** The command that says whether the work is good (tests, a build). */
  check: string;
  /** Run in each new work tree before it's used. */
  setup: string;
  /** Untracked files copied into each new work tree. */
  copy: string;
  /** Work tree sessions get PORT = this + n; 0 leaves PORT alone. */
  port: number;
}
export interface ScriptResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

export interface GitChange {
  path: string;
  status: string;
  added: number | null;
  removed: number | null;
  binary: boolean;
}
/** What the yard keeps about a session while the app runs. */
export interface Extra {
  /** A permission request waiting for the user's answer. */
  perm: { tool: string; input: unknown; at: number; answer: (reply: string) => void } | null;
  /** Files edited in the turn it's in (see `editRefusal`). */
  held: Set<string>;
  inTurn: boolean;
  /** Claude's Stop hook fired and nothing was sent since. */
  stopped: boolean;
  lastHook: number;
  turnStart: number;
  commands: Map<string, number>;
  /** Rounds of check → feedback in the current chain. */
  tries: number;
  /** The prompt in flight came from the yard (check feedback), not the user. */
  auto: boolean;
  sentAt: number;
  holdUntil: number;
  lastSeen: number;
  clashes: { other: Sess; files: string[] }[];
  warn: { stuck?: boolean; context?: boolean; loop?: string };
  setup: { state: "running" | "ok" | "failed"; output: string } | null;
  check: { state: "running" | "ok" | "failed"; output: string } | null;
  /** The merge train is driving it: chains stay out of the way. */
  train: boolean;
  waiters: (() => void)[];
  bar: HTMLElement | null;
  away: HTMLElement | null;
}

export interface Crew {
  name: string;
  members: Pick<LaunchOptions, "cwd" | "model" | "permissionMode" | "extra" | "name" | "color" | "conductor">[];
}

export type ItemKind = "permission" | "question" | "blocked" | "finished" | "warning" | "ended";
export interface Item {
  s: Sess;
  kind: ItemKind;
  title: string;
  detail: string;
}

export interface BridgeRequest {
  id: number;
  session: number;
  kind: "hook" | "tool";
  payload: Record<string, unknown> | null;
}

// ---------- what the yard's modules share ----------

/** What core.ts sets up before any feature: the per-session state and the popover. */
export interface Core {
  host: Host;
  /** What the yard keeps about a session (made on first use). */
  X(s: Sess): Extra;
  key(s: Sess): string;
  byKey(ck?: string): Sess | undefined;
  envFor(s: Sess): Record<string, string>;
  /** The one small card anchored to what opened it. */
  pop: HTMLElement;
  readonly popAnchor: HTMLElement | null;
  closePop(): void;
  openPop(anchor: HTMLElement, render: () => void): void;
  refreshPop(): void;
  /** Redraws the inbox, the board and the popover on the next frame. */
  refreshViews(): void;
  snapshot(s: Sess, label: string): Promise<void>;
}

/** Everything one feature needs from another. index.ts fills it in before anything
 *  runs, so a module calls the others through it (`y.renderChips(s)`) rather than
 *  importing them: no module depends on the order they were set up in. */
export interface Ctx extends Core {
  // chips.ts
  renderChips(s: Sess): void;
  // queue.ts
  pump(s: Sess): void;
  send(s: Sess, text: string): void;
  enqueue(s: Sess, text: string): void;
  openQueue(s: Sess): void;
  // chains.ts
  runCheck(s: Sess): Promise<ScriptResult | null>;
  turnEnded(s: Sess): void;
  waitTurn(s: Sess, timeoutMs?: number): Promise<void>;
  // bridge.ts
  onBridge(req: BridgeRequest): Promise<void>;
  // inbox.ts
  rules(): Rule[];
  showPermission(s: Sess): void;
  inboxItems(): Item[];
  renderInbox(): void;
  openInbox(): void;
  // forecast.ts
  scheduleForecast(ms: number): void;
  forecast(): Promise<void>;
  // project.ts
  runRecipe(s: Sess): Promise<void>;
  openProject(cwd: string): void;
  // race.ts
  openRace(): void;
  openRaceResults(): void;
  renderRaces(): Promise<void>;
  racesOf(): string[];
  // train.ts
  openTrain(): Promise<void>;
  landable(): Sess[];
  hasTrain(): boolean;
  // watchdog.ts
  watch(): void;
  // away.ts
  seen(s: Sess): void;
  dismissAway(s: Sess): void;
  openStandup(): Promise<void>;
  // board.ts
  renderBoard(): void;
  openBoard(): void;
  // crews.ts
  crews(): Crew[];
  openCrew(): void;
  launchCrew(c: Crew): void;
  launchPair(cwd: string): void;
}
