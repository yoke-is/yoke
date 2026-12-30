// Reactions on a chat message: the chips under it, and the toolbar's Add reaction picker. A
// reaction is only recorded in the thread, so acknowledging a message costs no one a turn.
import { SmilePlus } from "lucide";
import { chat, react } from "../chat";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { reactable, reactionLabel, reactionsOn, REACTIONS } from "../reactionLogic";
import { read } from "../messageReads";
import { sourceAt } from "../replySources";
import { roleIn, viewerIn } from "../role";
import { maskUrl } from "./icons";
import { toast } from "./toast";

// The icon is a CSS mask (--reaction-icon): one element per message, not an SVG.
document.documentElement.style.setProperty("--reaction-icon", maskUrl(SmilePlus));

/** The reply source of the message at `anchor` (a turn id, or `turn#n` for a reply), when it takes reactions. */
function target(p: Project, anchor: string): string | null {
  const source = read(() => sourceAt(chat.threads.get(p.id) ?? [], anchor)?.source);
  return source && reactable(source) ? source : null;
}

/** React, saying so when it couldn't be saved; a toast, so it never hides a failed send's error. */
async function reactOrSay(p: Project, target: string, emoji: string, on: boolean) {
  const failed = await react(p, target, emoji, on);
  if (failed) toast(failed);
}

/** Reactions are kept in the host's thread file; a room doesn't carry them yet. */
const canReact = (p: Project) => roleIn(p.id) === "host";

/** The chips under the message at `anchor`; null when it has none. Pressing one adds or takes back the viewer's. */
export function reactionRow(p: Project, anchor: string): HTMLElement | null {
  const source = target(p, anchor);
  if (!source) return null;
  const counts = read(() => reactionsOn(chat.threads.get(p.id) ?? [], source, viewerIn(p.id)));
  if (!counts.length) return null;
  const mayReact = canReact(p);
  return h("div", { class: "reactions" }, ...counts.map((r) => {
    const label = reactionLabel(r);
    const chip = button([h("span", { class: "reaction-emoji", "aria-hidden": "true" }, r.emoji), h("span", { class: "reaction-count" }, String(r.names.length))], () => void reactOrSay(p, source, r.emoji, !r.mine), "reaction-chip");
    chip.setAttribute("aria-label", mayReact ? `${label}. ${r.mine ? "Take back yours" : "Add yours"}` : label);
    chip.setAttribute("aria-pressed", String(r.mine));
    chip.title = label;
    chip.disabled = !mayReact;
    return chip;
  }));
}

/** The toolbar's Add reaction picker for the message at `anchor`; null where the viewer can't react to it. */
export function reactionAdd(p: Project, anchor: string): HTMLElement | null {
  if (!canReact(p)) return null;
  const source = target(p, anchor);
  if (!source) return null;
  const mine = new Set(read(() => reactionsOn(chat.threads.get(p.id) ?? [], source, viewerIn(p.id)).filter((r) => r.mine).map((r) => r.emoji)));
  const summary = h("summary", { "aria-label": "Add reaction", title: "Add reaction" });
  const menu = h("details", { class: "reaction-add" }, summary);
  // A long thread has a picker per message: its buttons are made on first opening.
  menu.addEventListener("toggle", () => {
    if (!menu.open || menu.querySelector(".reaction-picker")) return;
    menu.append(h("div", { class: "reaction-picker", role: "group", "aria-label": "Reactions" }, ...REACTIONS.map((emoji) => {
      const pick = button(emoji, () => {
        menu.open = false;
        void reactOrSay(p, source, emoji, !mine.has(emoji));
      }, "reaction-pick");
      pick.setAttribute("aria-label", mine.has(emoji) ? `Take back ${emoji}` : `React ${emoji}`);
      pick.setAttribute("aria-pressed", String(mine.has(emoji)));
      return pick;
    })));
  });
  menu.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !menu.open) return;
    e.stopPropagation();
    menu.open = false;
    summary.focus();
  });
  // WebKit doesn't focus a clicked button: in a thread, focus would go to the message list, which
  // closes the picker below before the click lands.
  menu.addEventListener("mousedown", (e) => {
    if (e.target instanceof Element && e.target.closest(".reaction-picker")) e.preventDefault();
  });
  menu.addEventListener("focusout", (e) => {
    if (e.relatedTarget instanceof Node && !menu.contains(e.relatedTarget)) menu.open = false;
  });
  return menu;
}

// One picker open at a time; a click anywhere else closes it.
document.addEventListener("click", (e) => {
  for (const m of document.querySelectorAll<HTMLDetailsElement>("details.reaction-add[open]")) {
    if (!(e.target instanceof Node && m.contains(e.target))) m.open = false;
  }
});
