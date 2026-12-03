// The command palette's dialog: fuzzy matching, the list, running a command.
import { $ } from "./ui";

// ---------- command palette ----------

export interface PaletteItem {
  label: string;
  hint?: string;
  run: () => void;
}
let paletteItems: PaletteItem[] = [];
let palettePick = 0;

/** What the palette offers right now (the shell knows). */
let paletteCommands: () => PaletteItem[] = () => [];

/** Subsequence match with a score that prefers word starts and contiguous runs. */
function fuzzyScore(text: string, query: string): number {
  if (!query) return 1;
  const t = text.toLowerCase();
  let score = 0;
  let ti = 0;
  let run = 0;
  for (const ch of query.toLowerCase()) {
    if (ch === " ") continue;
    const found = t.indexOf(ch, ti);
    if (found < 0) return 0;
    run = found === ti ? run + 1 : 0;
    score += 1 + run * 2 + (found === 0 || /[\s·“(:/-]/.test(t[found - 1]) ? 3 : 0);
    ti = found + 1;
  }
  return score;
}

export function openPalette() {
  if (document.querySelector("dialog[open]")) return;
  paletteItems = paletteCommands();
  palettePick = 0;
  const input = $<HTMLInputElement>("#pal-q");
  input.value = "";
  renderPalette();
  const dlg = $<HTMLDialogElement>("#palette-dialog");
  dlg.showModal();
  input.focus();
}

function paletteMatches(): PaletteItem[] {
  const q = $<HTMLInputElement>("#pal-q").value.trim();
  return paletteItems
    .map((item, i) => ({ item, i, score: fuzzyScore(item.label, q) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.item);
}

function renderPalette() {
  const items = paletteMatches();
  palettePick = Math.min(palettePick, Math.max(0, items.length - 1));
  const frag = document.createDocumentFragment();
  items.forEach((item, i) => {
    const li = document.createElement("li");
    li.className = i === palettePick ? "on" : "";
    li.innerHTML = `<span class="pal-label"></span><span class="pal-hint"></span>`;
    li.querySelector(".pal-label")!.textContent = item.label;
    li.querySelector(".pal-hint")!.textContent = item.hint ?? "";
    li.addEventListener("mousemove", () => {
      if (palettePick === i) return;
      palettePick = i;
      $("#pal-list").querySelectorAll("li").forEach((x, j) => x.classList.toggle("on", j === i));
    });
    li.addEventListener("click", () => runPalette(item));
    frag.appendChild(li);
  });
  if (!items.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No matching commands";
    frag.appendChild(li);
  }
  $("#pal-list").replaceChildren(frag);
}

function runPalette(item: PaletteItem) {
  $<HTMLDialogElement>("#palette-dialog").close();
  // Let the palette close (and focus return) before the command opens anything.
  requestAnimationFrame(() => item.run());
}

export function initPalette(commands: () => PaletteItem[]) {
  paletteCommands = commands;

  $("#pal-q").addEventListener("input", () => {
    palettePick = 0;
    renderPalette();
  });
  $("#pal-q").addEventListener("keydown", (e) => {
    const items = paletteMatches();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      palettePick = (palettePick + (e.key === "ArrowDown" ? 1 : -1) + items.length) % Math.max(1, items.length);
      renderPalette();
      $("#pal-list").querySelector("li.on")?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (items[palettePick]) runPalette(items[palettePick]);
    }
  });
  $("#palette-dialog").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) $<HTMLDialogElement>("#palette-dialog").close();
  });
}
