// The documents panel: plans, markdown files and artifacts of the active session.
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";

import { type Doc, docDetail, docKey, docName, firstHeading, isArtifactUrl, needsClaudeRuntime, pageTitle, pageTitles, previewUrl, renderMarkdown } from "./docs";
import type { Session } from "./main";
import { $, dirOf, displayName, icon, isWindows, store, timeAgo } from "./ui";

// ---------- documents panel ----------
// Plans, markdown files and artifacts the active session's conversations produced.

/** What the panel needs from the shell. */
export interface DocumentsDeps {
  sessions: Session[];
  active(): Session | null;
  changesOpen(): boolean;
  toggleChanges(force?: boolean): void;
}
let deps: DocumentsDeps;

export let docsFor: Session | null = null;
let docSelected: string | null = null;
/** What the viewer shows (document and its file's modification time), so a refresh
 *  that finds nothing new leaves it alone (and an artifact's preview keeps its state). */
let docShown = "";
let docBusy = false;

export const docsOpen = () => document.body.classList.contains("docs-open");

export function toggleDocs(force?: boolean) {
  const open = force ?? !docsOpen();
  if (open && deps.changesOpen()) deps.toggleChanges(false);
  document.body.classList.toggle("docs-open", open);
  $("#docs").hidden = !open;
  $("#tb-docs").classList.toggle("on", open);
  store.set("ui3", { docsOpen: open, docsWide: document.body.classList.contains("docs-wide") });
  if (open) renderDocs(true);
  requestAnimationFrame(() => deps.sessions.forEach((s) => s.refit()));
}

export function toggleDocsWide() {
  const wide = document.body.classList.toggle("docs-wide");
  $("#dc-wide").innerHTML = icon(wide ? "restore" : "max");
  $("#dc-wide").title = wide ? "Narrow" : "Widen";
  store.set("ui3", { docsOpen: docsOpen(), docsWide: wide });
  requestAnimationFrame(() => deps.sessions.forEach((s) => s.refit()));
}

const KIND_LABEL: Record<Doc["kind"], string> = { plan: "Plan", markdown: "Markdown", artifact: "Artifact" };

/** Rebuilds the list for the active session; `reset` when the session changed. */
export function renderDocs(reset: boolean) {
  if (!docsOpen()) return;
  const s = deps.active();
  if (reset || docsFor !== s) {
    docsFor = s;
    docSelected = null;
    docShown = "";
  }
  const list = $("#dc-list");
  const info = $("#dc-info");
  if (!s) {
    list.replaceChildren();
    info.textContent = "No session";
    $("#dc-view").hidden = true;
    return;
  }
  $("#dc-title").textContent = `Documents · ${displayName(s.opts)}`;
  const docs = s.docs;
  s.seeDocs();
  info.textContent = docs.length
    ? `${docs.length} document${docs.length === 1 ? "" : "s"} from this session`
    : "Plans, markdown files and artifacts Claude writes in this session appear here.";
  if (!docSelected && docs.length) docSelected = docKey(docs[0]);
  const frag = document.createDocumentFragment();
  for (const d of docs) {
    const li = document.createElement("li");
    li.className = docKey(d) === docSelected ? "on" : "";
    li.dataset.kind = d.kind;
    li.innerHTML = `<span class="dk"></span><span class="file"><span class="fname"></span><span class="fdir"></span></span><span class="when"></span>`;
    li.querySelector(".dk")!.textContent = KIND_LABEL[d.kind];
    li.querySelector(".fname")!.textContent = docName(d);
    li.querySelector(".fdir")!.textContent = docDetail(d, dirOf(s.opts));
    li.querySelector(".when")!.textContent = d.at && !Number.isNaN(Date.parse(d.at)) ? timeAgo(Date.parse(d.at)) : "";
    li.title = d.path ?? d.url ?? "";
    li.addEventListener("click", () => {
      docSelected = docKey(d);
      list.querySelectorAll("li").forEach((x) => x.classList.toggle("on", x === li));
      void refreshDocView();
    });
    frag.appendChild(li);
  }
  list.replaceChildren(frag);
  void refreshDocView();
}

/** Shows the selected document, re-reading its file (it may have changed since). */
export async function refreshDocView() {
  const s = docsFor;
  const view = $("#dc-view");
  const d = s?.docs.find((x) => docKey(x) === docSelected);
  if (!s || !d) {
    view.hidden = true;
    docShown = "";
    return;
  }
  if (docBusy) return;
  docBusy = true;
  try {
    view.hidden = false;
    let text = d.text ?? "";
    let modified = 0;
    let error = "";
    if (d.path) {
      const r = await invoke<{ text: string; modified: number }>("read_document", { path: d.path }).catch((e) => String(e));
      if (typeof r === "string") error = r;
      else ({ text, modified } = r);
    }
    if (docsFor !== s || docKey(d) !== docSelected) return;
    const key = `${docKey(d)}\0${modified}\0${d.text ?? ""}\0${error}`;
    if (key === docShown) return;
    docShown = key;
    const body = $("#dc-body");
    const note = $("#dc-note");
    note.hidden = true;
    const acts: HTMLElement[] = [];
    const act = (label: string, run: () => void, title = "") => {
      const b = document.createElement("button");
      b.className = "btn small";
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", run);
      acts.push(b);
    };
    if (d.url && isArtifactUrl(d.url)) act("Open on claude.ai", () => void openUrl(d.url!), d.url);
    if (d.path) act("Copy path", () => void invoke("write_clipboard_text", { text: d.path }).catch(() => {}), d.path);
    act("Copy text", () => void invoke("write_clipboard_text", { text }).catch(() => {}), "Copy the document's text");
    $("#dc-actions").replaceChildren(...acts);
    $("#dc-name").textContent = docName(d);
    if (error) {
      body.className = "dc-body dc-error";
      body.textContent = error;
      return;
    }
    if (d.kind === "artifact" && d.path) {
      const title = pageTitle(text);
      if (title && pageTitles.get(d.path) !== title) {
        pageTitles.set(d.path, title);
        $("#dc-name").textContent = docName(d);
        renderDocsListNames(s);
      }
      if (needsClaudeRuntime(text)) {
        note.hidden = false;
        note.textContent = "Local preview: what this page saves, and who's viewing it, only works on claude.ai.";
      }
      const frame = document.createElement("iframe");
      // Scripts run (artifacts are usually interactive), but in an opaque origin:
      // no access to the app, its storage or its commands.
      frame.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox");
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.title = docName(d);
      frame.src = `${previewUrl(d.path, isWindows)}?v=${modified}`;
      body.className = "dc-body dc-frame";
      body.replaceChildren(frame);
      return;
    }
    if (d.kind === "plan" && d.path) {
      const title = firstHeading(text);
      if (title && pageTitles.get(d.path) !== title) {
        pageTitles.set(d.path, title);
        $("#dc-name").textContent = docName(d);
        renderDocsListNames(s);
      }
    }
    const top = body.scrollTop;
    body.className = "dc-body md";
    body.innerHTML = renderMarkdown(text);
    body.scrollTop = top; // an update (Claude editing the plan) keeps your place
  } finally {
    docBusy = false;
  }
}

/** Relabels the list after an artifact's title was read from its page. */
function renderDocsListNames(s: Session) {
  const items = $("#dc-list").querySelectorAll<HTMLElement>("li");
  s.docs.forEach((d, i) => {
    const name = items[i]?.querySelector(".fname");
    if (name) name.textContent = docName(d);
  });
}

export function initDocuments(d: DocumentsDeps) {
  deps = d;

  // Links in a rendered document open in the browser, never inside the app.
  $("#dc-body").addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href)) void openUrl(href);
  });
  $("#tb-docs").addEventListener("click", () => toggleDocs());
  $("#dc-close").addEventListener("click", () => toggleDocs(false));
  $("#dc-wide").addEventListener("click", toggleDocsWide);
}
