// Changing a task in a project on the server, with controls that work by touch: the Board's own pickers
// read the host's Mac, and a phone can't drag a card.
import { COLUMNS, type Column } from "../boardLogic";
import { h } from "../dom";

/** What is typed in the New task box, kept while the Board redraws around it. */
let draft = "";
let adding = false;

export function newTask(create: (title: string) => Promise<boolean>): HTMLElement {
  const title = h("input", { type: "text", name: "new-task", class: "new-task-title", placeholder: "New task…", "aria-label": "New task", maxlength: "500" }) as HTMLInputElement;
  title.value = draft;
  title.addEventListener("input", () => (draft = title.value));
  const add = h("button", { type: "submit", class: "btn new-task-add" }, "Add task") as HTMLButtonElement;
  add.disabled = adding;
  const form = h("form", { class: "new-task" }, title, add);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const words = draft.trim();
    if (!words || adding) return;
    adding = add.disabled = true;
    const typed = draft;
    const done = await create(words);
    adding = add.disabled = false;
    // Words typed meanwhile stay.
    if (done && draft === typed) title.value = draft = "";
  });
  return form;
}

function picker(cls: string, label: string, options: [string, string][], now: string, pick: (value: string) => void): HTMLSelectElement {
  const s = h("select", { class: cls, "aria-label": label }, ...options.map(([value, text]) => h("option", { value }, text))) as HTMLSelectElement;
  s.value = now;
  s.addEventListener("change", () => {
    const to = s.value;
    // It shows what the server has until the change is made.
    s.value = now;
    pick(to);
  });
  return s;
}

export const statusPicker = (now: Column, pick: (to: Column) => void) =>
  picker("server-task-status", "Status", COLUMNS.map((c) => [c.key, c.title]), now, (to) => pick(to as Column));

export const holderPicker = (now: string, people: readonly string[], pick: (to: string) => void) =>
  picker("server-task-holder", "Responsible", [["", "Nobody yet"], ...[...new Set([now, ...people])].filter(Boolean).map((p): [string, string] => [p, p])], now, pick);
