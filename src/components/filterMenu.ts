// One filter control for every view: an icon with a count of the filters that are on, and a menu that
// lists those first, then the rest. Pressing a filter turns it on or off and leaves the menu open.

import { button, focusKeyed, h, keepingFocus } from "../dom";
import { Check, ChevronLeft, ChevronRight, ListFilter, type IconNode } from "lucide";
import { icon } from "./icons";

/** One of a filter's values, for a filter that has several. */
export interface FilterOption { key: string; label: string; on: boolean; press: () => void }
export interface Filter {
  key: string;
  label: string;
  icon: IconNode;
  on: boolean;
  /** How many it would show by itself. */
  count?: number;
  /** Turns it on or off; or `options`, of which one is picked in a list of its own. */
  press?: () => void;
  options?: FilterOption[];
}

/** The open menu: whose it is, the words typed in it and the filter whose options it lists. */
let open: { key: string; query: string; into: string | null } | null = null;
/** Draws the control that `open` belongs to again. */
let redraw: (() => void) | null = null;

/** A change to the menu alone, which needs nothing else drawn again. */
function change(to: typeof open) {
  const was = open;
  open = to;
  redraw?.();
  if (!was || to) return;
  redraw = null;
  // The menu had the keyboard, and it is gone.
  if (document.activeElement === document.body) focusControl(was.key);
}
const focusControl = (key: string) => document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(`filter:${key}`)}"]`)?.focus({ preventScroll: true });
const focusField = () => document.querySelector<HTMLElement>(".filter-menu .filter-find")?.focus({ preventScroll: true });

// Capture, since a press in the control draws it again, which takes what was pressed off the page.
document.addEventListener("click", (e) => {
  if (open && !(e.target as Element).closest?.(".filter-control")) change(null);
}, true);
// Capture, so Escape closes the menu before anything under it sees the key.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.isComposing || !open || !document.querySelector(".filter-menu")) return;
  e.preventDefault();
  e.stopPropagation();
  if (!open.into) return change(null);
  change({ ...open, query: "", into: null });
  focusField();
}, true);

const fits = (label: string, query: string) => label.toLowerCase().includes(query.trim().toLowerCase());

function optionRow(o: FilterOption, key: string): HTMLButtonElement {
  const b = focusKeyed(button([h("span", { class: "filter-name" }, o.label), o.on ? icon(Check, 14) : null], () => {
    // Back at the whole list, which says what was picked.
    open = { key, query: "", into: null };
    o.press();
    focusField();
  }, "filter-row"), `filter:${key}:option:${o.key}`);
  b.setAttribute("aria-pressed", String(o.on));
  return b;
}

function filterRow(f: Filter, key: string): HTMLButtonElement {
  const picked = f.options?.find((o) => o.on)?.label;
  const b = focusKeyed(button([
    icon(f.icon, 14),
    h("span", { class: "filter-name" }, f.label),
    picked ? h("span", { class: "filter-value" }, picked) : f.count ? h("span", { class: "filter-value" }, String(f.count)) : null,
    f.options ? icon(ChevronRight, 14) : f.on ? icon(Check, 14) : null,
  ], () => {
    if (f.press) return f.press();
    change({ key, query: "", into: f.key });
    focusField();
  }, f.on ? "filter-row on" : "filter-row"), `filter:${key}:${f.key}`);
  if (f.press) b.setAttribute("aria-pressed", String(f.on));
  return b;
}

/** What the menu lists for the words typed in it. */
function rowsOf(key: string, filters: readonly Filter[], clear: () => void): HTMLElement[] {
  const { query, into } = open!;
  const none = h("p", { class: "filter-none" }, "No filter has that name.");
  const inside = filters.find((f) => f.key === into);
  if (inside) {
    const shown = inside.options!.filter((o) => fits(o.label, query));
    const back = focusKeyed(button([icon(ChevronLeft, 14), inside.label], () => {
      change({ key, query: "", into: null });
      focusField();
    }, "filter-back"), `filter:${key}:back`);
    back.setAttribute("aria-label", `Back from ${inside.label} to all filters`);
    return [back, ...(shown.length ? shown.map((o) => optionRow(o, key)) : [h("p", { class: "filter-none" }, inside.options!.length ? "No one has that name." : "No one has written here yet.")])];
  }
  const named = filters.filter((f) => fits(f.label, query));
  const on = named.filter((f) => f.on), off = named.filter((f) => !f.on);
  const count = filters.filter((f) => f.on).length;
  // Once nothing is on, Clear is gone, and the keyboard goes to the field.
  const clearAll = focusKeyed(button("Clear", clear, "link filter-clear"), `filter:${key}:clear`, `filter:${key}:find`);
  return [
    ...(count ? [h("div", { class: "filter-head" }, h("span", {}, count === 1 ? "1 filter on" : `${count} filters on`), clearAll)] : []),
    ...on.map((f) => filterRow(f, key)),
    ...(count && off.length ? [h("hr", {})] : []),
    ...(off.length ? [h("div", { class: "filter-head" }, h("span", {}, "Add a filter"))] : []),
    ...off.map((f) => filterRow(f, key)),
    ...(named.length ? [] : [none]),
  ];
}

function menu(key: string, filters: readonly Filter[], clear: () => void): HTMLElement {
  const list = h("div", { class: "filter-rows" }, ...rowsOf(key, filters, clear));
  const field = focusKeyed(h("input", { type: "text", class: "filter-find", placeholder: "Filter…", "aria-label": "Find a filter", autocomplete: "off", spellcheck: "false" }), `filter:${key}:find`);
  field.value = open!.query;
  field.addEventListener("input", () => {
    open = { ...open!, query: field.value };
    list.replaceChildren(...rowsOf(key, filters, clear));
  });
  const el = h("div", { class: "filter-menu", role: "dialog", "aria-label": "Filters" }, field, list);
  el.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const rows = [...list.querySelectorAll<HTMLElement>(".filter-row")];
    if (e.key === "Enter" && e.target === field) {
      e.preventDefault();
      if (field.value.trim()) rows[0]?.click();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const stops = [field, ...rows];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    stops[(at + (e.key === "ArrowDown" ? 1 : stops.length - 1)) % stops.length]?.focus();
  });
  return el;
}

/** The control for the view named `key`. `on` filters are on; `filters` is read only while the menu is
 *  open, since counting what each shows can take a while. */
export function filterControl(key: string, on: number, filters: () => Filter[], clear: () => void): HTMLElement {
  const el = h("div", { class: "filter-control" });
  const draw = () => {
    const shown = open?.key === key;
    const b = focusKeyed(button([icon(ListFilter, 16), on ? h("span", { class: "filter-count", "aria-hidden": "true" }, String(on)) : null], () => {
      if (open?.key === key) return change(null);
      change(null);
      redraw = draw;
      change({ key, query: "", into: null });
      focusField();
    }, "filter-open"), `filter:${key}`);
    b.title = "Filter";
    b.setAttribute("aria-label", on ? `Filter, ${on} on` : "Filter");
    b.setAttribute("aria-haspopup", "dialog");
    b.setAttribute("aria-expanded", String(shown));
    keepingFocus(() => el.replaceChildren(b, ...(shown ? [menu(key, filters(), clear)] : [])));
  };
  if (open?.key === key) redraw = draw;
  draw();
  return el;
}
