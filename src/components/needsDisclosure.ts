import { h, type Child } from "../dom";

/** "Needs you" waits on an answer now, so it starts open; "Only you can do" is a longer checklist
 *  the person works through when they choose, so it starts closed. */
export const NEEDS_YOU_TITLE = "Needs you";
export const ONLY_YOU_TITLE = "Only you can do";
/** Questions that wait on someone else: nothing here is the person's to do, so it starts closed. */
export const WITH_OTHERS_TITLE = "With others";
/** A task's Needs you ? explains the section. */
export const NEEDS_YOU_HELP = "This task waits on something only you can do. Below are what blocks it, the fix the agent proposes and what you can do. It stays in Blocked until then.";
const STARTS_OPEN: Record<string, boolean> = { [NEEDS_YOU_TITLE]: true, [ONLY_YOU_TITLE]: false, [WITH_OTHERS_TITLE]: false };
const STORE_KEY = "yoke.needs.open";

/** Where the person opened or closed each section, by place and title. Views redraw on every poll,
 *  so the element is new each time; this keeps a section the way they left it, across launches too. */
function readChosen(): Map<string, boolean> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}");
    if (saved && typeof saved === "object") return new Map(Object.entries(saved).filter((e): e is [string, boolean] => typeof e[1] === "boolean"));
  } catch { /* an unreadable entry starts every section at its default */ }
  return new Map();
}
let chosen: Map<string, boolean> | null = null;
const choices = () => (chosen ??= readChosen());
function choose(key: string, open: boolean) {
  choices().set(key, open);
  try { localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(choices()))); } catch { /* kept for this session */ }
}
/** Sections the person closed while a search had opened them: later redraws of that search leave them closed. */
const closedInSearch = new Set<string>();

function show(section: HTMLElement, open: boolean) {
  section.classList.toggle("collapsed", !open);
  section.querySelector(":scope > :first-child > .needs-toggle")?.setAttribute("aria-expanded", String(open));
}

/** Children of a section that stay shown while it is closed: a notice the person must see (an
 *  error that carries no count) goes in with this class. */
export const KEEP_SHOWN = "needs-keep";

/** A collapsible "Needs you" or "Only you can do" section. `place` tells apart the views that show
 *  the same title (the Inbox, a task, a person), so each keeps its own open state. `heading` is the
 *  section's heading (an h2 or h3); its content, the count included, becomes the toggle, so the
 *  count still shows while the section is closed. `content` stays the section's direct children,
 *  hidden while it is closed except those with the KEEP_SHOWN class. */
export function needsDisclosure(place: string, title: string, attrs: Record<string, string>, heading: HTMLElement, ...content: Child[]): HTMLElement {
  const key = `${place} ${title}`;
  // A space between the title and its count, so the toggle reads "Only you can do 3".
  const parts = [...heading.childNodes].flatMap((n, i) => (i ? [" ", n] : [n]));
  const toggle = h("button", { type: "button", class: "needs-toggle", "data-focus-key": `needs-toggle ${key}` }, ...parts);
  heading.replaceChildren(toggle);
  const section = h("section", { "aria-label": title, ...attrs, class: `${attrs.class ?? ""} needs-disclosure`.trim(), "data-needs-key": key }, heading, ...content);
  show(section, choices().get(key) ?? STARTS_OPEN[title] ?? true);
  toggle.addEventListener("click", () => {
    const open = section.classList.contains("collapsed");
    if (section.classList.contains("search-opened")) {
      // A search opened it: closing it holds for this search only, and the saved choice stays.
      section.classList.remove("search-opened");
      if (!open) closedInSearch.add(key);
    } else choose(key, open);
    show(section, open);
  });
  return section;
}

/** Open a closed section so a search's matches in it show, without saving it as opened, unless the
 *  person closed it during this search. */
export function revealNeedsDisclosure(section: Element) {
  if (!(section instanceof HTMLElement) || !section.classList.contains("needs-disclosure") || !section.classList.contains("collapsed")) return;
  if (closedInSearch.has(section.dataset.needsKey ?? "")) return;
  section.classList.add("search-opened");
  show(section, true);
}

/** A search ended: the next one opens sections again. */
export function endNeedsSearch() { closedInSearch.clear(); }

/** Forget every choice, for tests. */
export function resetNeedsDisclosures() {
  chosen = null;
  closedInSearch.clear();
  try { localStorage.removeItem(STORE_KEY); } catch { /* nothing saved */ }
}
