// The to-do popover: Claude's checklist for a session, under its pane header's chip.
import { todoSummary } from "./docs";
import type { Session } from "./main";
import { $ } from "./ui";

// ---------- to-do list ----------
// Claude's checklist (TodoWrite / TaskCreate / TaskUpdate), from the pane header's chip.

const todoPop = $("#todo-pop");
export let todoPopFor: Session | null = null;
let todoPopAnchor: HTMLElement | null = null;

/** Status marks, drawn so they look the same in every font. */
const TODO_MARK: Record<string, string> = {
  completed: `<svg viewBox="0 0 12 12"><path d="M2.5 6.2l2.3 2.3 4.7-5" /></svg>`,
  in_progress: `<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.25" /><path class="fill" d="M6 1.75a4.25 4.25 0 0 1 0 8.5z" /></svg>`,
  pending: `<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.25" /></svg>`,
};

export function renderTodoPop() {
  const s = todoPopFor;
  if (!s || !s.todos.length || !todoPopAnchor?.isConnected) return closeTodoPop();
  const sum = todoSummary(s.todos)!;
  const head = document.createElement("div");
  head.className = "lp-head";
  head.textContent = `To-do · ${sum.done} of ${sum.total} done`;
  const list = document.createElement("ol");
  list.className = "todo-list";
  for (const t of s.todos) {
    const li = document.createElement("li");
    li.dataset.status = t.status;
    const mark = document.createElement("span");
    mark.className = "tm";
    mark.innerHTML = TODO_MARK[t.status] ?? TODO_MARK.pending;
    const text = document.createElement("span");
    text.textContent = t.status === "in_progress" && t.activeForm ? t.activeForm : t.subject;
    li.append(mark, text);
    list.append(li);
  }
  todoPop.replaceChildren(head, list);
  const r = todoPopAnchor.getBoundingClientRect();
  todoPop.hidden = false;
  const w = todoPop.offsetWidth;
  todoPop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  todoPop.style.top = `${r.bottom + 6}px`;
}

export function toggleTodoPop(s: Session, anchor: HTMLElement) {
  if (todoPopFor === s && !todoPop.hidden) return closeTodoPop();
  todoPopFor = s;
  todoPopAnchor = anchor;
  renderTodoPop();
}

function closeTodoPop() {
  todoPopFor = null;
  todoPopAnchor = null;
  todoPop.hidden = true;
}

export function initTodoPop() {
  document.addEventListener("pointerdown", (e) => {
    if (!todoPop.hidden && !todoPop.contains(e.target as Node) && !(e.target as HTMLElement).closest(".todo-chip")) closeTodoPop();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !todoPop.hidden) closeTodoPop();
  });
  window.addEventListener("resize", closeTodoPop);
}
