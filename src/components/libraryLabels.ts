// The Library's labels: the chips on an item, the filter, and renaming or removing a label.
import { Pencil, Tag, Trash2, X } from "lucide";
import { render } from "../app";
import { button, focusKeyed, h } from "../dom";
import { composing } from "../sendKey";
import { labelCounts, labelsOf, sameLabel, toggled, toRelabel, type LabelCount, type LibraryItem } from "../libraryLogic";
import { icon, iconButton } from "./icons";

/** The label filter of one project's Library, kept across redraws. */
export interface LabelFilter {
  chosen: string[];
  /** Whether the list of labels is open. */
  open: boolean;
  search: HTMLInputElement;
  renaming?: { from: string; to: HTMLInputElement };
  /** A rename or a removal is being saved. */
  saving: boolean;
}

export function labelFilter(): LabelFilter {
  const search = h("input", { type: "search", class: "lib-label-search", placeholder: "Find a label", "aria-label": "Find a label" }) as HTMLInputElement;
  search.addEventListener("input", () => render());
  return { chosen: [], open: false, search, saving: false };
}

const items = (n: number) => `${n} ${n === 1 ? "item" : "items"}`;

/** An item's labels, then `edit`. Pressing a label shows the items that have it. */
export function labelChips(f: LabelFilter, i: LibraryItem, edit: HTMLElement | null): HTMLElement | null {
  const labels = labelsOf(i);
  if (!labels.length && !edit) return null;
  return h("span", { class: "lib-labels" }, ...labels.map((l) => {
    const b = button(l, () => {
      if (!f.chosen.some((c) => c.toLowerCase() === l.toLowerCase())) f.chosen = [...f.chosen, l];
      render();
    }, "lib-label");
    b.title = `Show items labelled ${l}`;
    return focusKeyed(b, `library-label:${i.id}:${l}`);
  }), edit);
}

/** The button that opens the list of labels. */
export function labelsButton(f: LabelFilter): HTMLElement {
  const b = button([icon(Tag), "Labels"], () => {
    f.open = !f.open;
    f.renaming = undefined;
    f.search.value = "";
    render();
    if (f.open) f.search.focus();
  }, "lib-labels-open");
  b.setAttribute("aria-expanded", String(f.open));
  return focusKeyed(b, "library-labels");
}

/** The labels the list is narrowed to, each with a way to take it off. */
export function chosenLabels(f: LabelFilter): HTMLElement | null {
  if (!f.chosen.length) return null;
  const clear = (rest: string[]) => () => {
    f.chosen = rest;
    render();
  };
  return h("div", { class: "lib-chosen", role: "group", "aria-label": "Labels shown" }, h("span", { class: "lib-muted" }, "Labelled"),
    ...f.chosen.map((l) => {
      const b = button([l, icon(X, 12)], clear(toggled(f.chosen, l)), "lib-label");
      b.setAttribute("aria-label", `Stop showing only ${l}`);
      return b;
    }),
    f.chosen.length > 1 ? button("Clear", clear([]), "lib-clear") : null);
}

/** Every label, found by typing, to filter by. `relabel` renames one everywhere (null takes it
 *  off), offered only where the person `may` change every item it was given to. */
export function labelsPanel(f: LabelFilter, all: LibraryItem[], may: (i: LibraryItem) => boolean, relabel: (l: LabelCount, to: string | null) => void): HTMLElement | null {
  if (!f.open) return null;
  const labels = labelCounts(all);
  const typed = f.search.value.trim().toLowerCase();
  const found = labels.filter((l) => l.name.toLowerCase().includes(typed));
  const row = (l: LabelCount) => {
    if (f.renaming && sameLabel(f.renaming.from, l.name)) return h("li", {}, renameForm(f, l, relabel));
    const pick = button([h("span", { class: "lib-label" }, l.name), h("span", { class: "lib-muted" }, items(l.count))], () => {
      f.chosen = toggled(f.chosen, l.name);
      render();
    }, "lib-label-pick");
    pick.setAttribute("aria-pressed", String(f.chosen.some((c) => c.toLowerCase() === l.name.toLowerCase())));
    const change = l.given.length && l.given.every(may);
    const rename = change ? focusKeyed(iconButton(Pencil, `Rename the label ${l.name}`, () => {
      const to = h("input", { "aria-label": `New name for the label ${l.name}`, maxlength: "40" }) as HTMLInputElement;
      to.value = l.name;
      f.renaming = { from: l.name, to };
      render();
      to.select();
    }, "lib-icon"), `library-label-rename:${l.name}`) : null;
    const remove = change ? iconButton(Trash2, `Take the label ${l.name} off ${items(l.given.length)}`, () => relabel(l, null), "lib-icon lib-remove") : null;
    if (rename) rename.disabled = f.saving;
    if (remove) remove.disabled = f.saving;
    return h("li", {}, focusKeyed(pick, `library-label-pick:${l.name}`), rename, remove);
  };
  const none = labels.length ? "No label matches that." : "No labels yet. Edit an item to give it one.";
  const panel = h("div", { class: "lib-panel lib-labels-panel", role: "group", "aria-label": "Labels" }, f.search,
    found.length ? h("ul", {}, ...found.map(row)) : h("p", { class: "lib-muted" }, none));
  panel.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || composing(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    f.open = false;
    render();
    document.querySelector<HTMLElement>(".lib-labels-open")?.focus();
  });
  return panel;
}

function renameForm(f: LabelFilter, l: LabelCount, relabel: (l: LabelCount, to: string | null) => void): HTMLElement {
  const { to } = f.renaming!;
  const end = () => {
    f.renaming = undefined;
    render();
    document.querySelector<HTMLElement>(`[aria-label="Rename the label ${CSS.escape(l.name)}"]`)?.focus();
  };
  const submit = () => {
    const name = to.value.trim();
    if (!toRelabel(l, name).length) end();
    else relabel(l, name);
  };
  const save = button(f.saving ? "Saving…" : "Save", submit, "lib-btn primary");
  save.disabled = f.saving;
  const form = h("div", { class: "lib-row" }, to, save, button("Cancel", end, "lib-btn"));
  form.addEventListener("keydown", (ev) => {
    if (composing(ev)) return;
    if (ev.key === "Enter" && ev.target === to) {
      ev.preventDefault();
      save.click();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      end();
    }
  });
  return form;
}
