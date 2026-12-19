import { h, type Child } from "../dom";

/** "Needs you" waits on an answer now, so it starts open; "Only you can do" is a longer checklist
 *  the person works through when they choose, so it starts closed. */
export const NEEDS_YOU_TITLE = "Needs you";
export const ONLY_YOU_TITLE = "Only you can do";
const STARTS_OPEN: Record<string, boolean> = { [NEEDS_YOU_TITLE]: true, [ONLY_YOU_TITLE]: false };

/** Where the person opened or closed each section this session, by place. Views redraw on every
 *  poll, so the element is new each time and only this keeps a section the way they left it. */
const chosen = new Map<string, boolean>();

function show(section: HTMLElement, open: boolean) {
  section.classList.toggle("collapsed", !open);
  section.querySelector(":scope > :first-child > .needs-toggle")?.setAttribute("aria-expanded", String(open));
}

/** A collapsible "Needs you" or "Only you can do" section. `place` tells apart the views that show
 *  the same title (the Inbox, a task, a person), so each keeps its own open state. `heading` is the
 *  section's heading (an h2 or h3); its content, the count included, becomes the toggle, so the
 *  count still shows while the section is closed. `content` stays the section's direct children,
 *  hidden while it is closed. */
export function needsDisclosure(place: string, title: string, attrs: Record<string, string>, heading: HTMLElement, ...content: Child[]): HTMLElement {
  const key = `${place} ${title}`;
  const toggle = h("button", { type: "button", class: "needs-toggle" }, ...heading.childNodes);
  heading.replaceChildren(toggle);
  const section = h("section", { "aria-label": title, ...attrs, class: `${attrs.class ?? ""} needs-disclosure`.trim() }, heading, ...content);
  show(section, chosen.get(key) ?? STARTS_OPEN[title] ?? true);
  toggle.addEventListener("click", () => {
    const open = section.classList.contains("collapsed");
    chosen.set(key, open);
    show(section, open);
  });
  return section;
}

/** Open a closed section so a search's matches in it show, without remembering it as opened. */
export function revealNeedsDisclosure(section: Element) {
  if (section instanceof HTMLElement && section.classList.contains("needs-disclosure")) show(section, true);
}

/** Forget every choice, for tests. */
export function resetNeedsDisclosures() { chosen.clear(); }
