// Search in a session's terminal: the bar sits in the pane it searches.
import type { Session } from "./main";
import { SEARCH_DECORATIONS, type ThemeName } from "./themes";
import { $ } from "./ui";

/** What the search bar needs from the shell. */
export interface SearchDeps {
  active(): Session | null;
  resolvedTheme(): ThemeName;
}
let deps: SearchDeps;

// ---------- search ----------

const searchInput = $<HTMLInputElement>("#search-input");
export const searchBar = $("#searchbar");
/** Where the search bar lives while no pane holds it. */
export const searchHome = searchBar.parentElement!;

export function openSearch() {
  const active = deps.active();
  if (!active) return;
  const bar = searchBar;
  active.el.appendChild(bar);
  bar.hidden = false;
  const sel = active.term.getSelection();
  if (sel && !sel.includes("\n")) searchInput.value = sel;
  searchInput.select();
  searchInput.focus();
  if (searchInput.value) runSearch(true, true);
}

export function closeSearch() {
  const active = deps.active();
  searchBar.hidden = true;
  $("#search-count").textContent = "";
  active?.search.clearDecorations();
  active?.term.clearSelection();
  active?.term.focus();
}

export function moveSearchTo(s: Session, prev: Session | null) {
  prev?.search.clearDecorations();
  s.el.appendChild(searchBar);
  runSearch(true, true);
}

function runSearch(forward: boolean, incremental = false) {
  const active = deps.active();
  if (!active) return;
  const q = searchInput.value;
  if (!q) {
    active.search.clearDecorations();
    $("#search-count").textContent = "";
    return;
  }
  const opts = { decorations: SEARCH_DECORATIONS[deps.resolvedTheme()], incremental };
  if (forward) active.search.findNext(q, opts);
  else active.search.findPrevious(q, opts);
}

export function initSearch(d: SearchDeps) {
  deps = d;

  searchInput.addEventListener("input", () => runSearch(true, true));
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runSearch(!e.shiftKey);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeSearch();
    }
  });
  $("#search-next").addEventListener("click", () => runSearch(true));
  $("#search-prev").addEventListener("click", () => runSearch(false));
  $("#search-close").addEventListener("click", closeSearch);
  $("#tb-search").addEventListener("click", openSearch);
}
