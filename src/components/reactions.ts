// Reactions on a chat message: the chips under it, the Add reaction picker, and the Approve and
// Reject thumbs under an agent's response. A reaction is only recorded in the thread, so
// acknowledging a message costs no one a turn, and a thumb answers or approves nothing else.
import { SmilePlus, ThumbsDown, ThumbsUp } from "lucide";
import { chat, react } from "../chat";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { browserGuest } from "../platform";
import { reactable, reactionLabel, reactionsOn, REACTIONS } from "../reactionLogic";
import { read } from "../messageReads";
import { sourceAt } from "../replySources";
import { isGuestIn, joinedIn, onServer, roleIn, viewerIn } from "../role";
import { mayCancel } from "../steerLogic";
import { maskUrl } from "./icons";
import { toast } from "./toast";

// The icons are CSS masks: one element per button, not an SVG for each message.
for (const [name, node] of [["--reaction-icon", SmilePlus], ["--thumb-up-icon", ThumbsUp], ["--thumb-down-icon", ThumbsDown]] as const) document.documentElement.style.setProperty(name, maskUrl(node));

/** The reply source of the message at `anchor` (a turn id, or `turn#n` for a reply), when it takes reactions. */
function target(p: Project, anchor: string): string | null {
  const source = read(() => sourceAt(chat.threads.get(p.id) ?? [], anchor)?.source);
  return source && reactable(source) ? source : null;
}

/** The reactions still being saved, by project, reply source and emoji. */
const saving = new Set<string>();

/** Save each `[emoji, on]` in turn, saying so when one couldn't be; a toast, so it never hides a
 *  failed send's error. While one is being saved, another press on it is ignored: it would be
 *  decided from a mark about to change. 👍 and 👎 count as one, since a thumb can change both. */
async function reactOrSay(p: Project, target: string, ...changes: [emoji: string, on: boolean][]) {
  const key = `${p.id}|${target}|${["👍", "👎"].includes(changes[0][0]) ? "thumb" : changes[0][0]}`;
  if (saving.has(key)) return;
  saving.add(key);
  try {
    for (const [emoji, on] of changes) {
      const failed = await react(p, target, emoji, on);
      if (failed) return void toast(failed);
    }
  } finally {
    saving.delete(key);
  }
}

/** Who may react is who may cancel their own message: the host, and the Owners and Collaborators
 *  they let in, whose reactions the host's app records. A project on the server keeps none. */
export const canReact = (p: Project) => mayCancel(roleIn(p.id), isGuestIn(p.id) ? joinedIn(p.id) : null, browserGuest) && !onServer(p.id);

const THUMBS = [
  { emoji: "👍", other: "👎", label: "Approve", kind: "up" },
  { emoji: "👎", other: "👍", label: "Reject", kind: "down" },
] as const;

const onThumbs = THUMBS.map((t) => t.emoji);

/** What stands under an agent's response: its chips, then, at the right, Add reaction and the
 *  Approve and Reject thumbs, which carry the counts of 👍 and 👎. `asks`: the response waits on
 *  an answer, which a thumb doesn't give. Just the chips for someone who can't react. */
export function responseFoot(p: Project, anchor: string, asks: boolean): HTMLElement | null {
  const source = target(p, anchor);
  if (!source || !canReact(p)) return reactionRow(p, anchor);
  const counts = read(() => reactionsOn(chat.threads.get(p.id) ?? [], source, viewerIn(p.id)));
  const standing = (emoji: string) => counts.find((r) => r.emoji === emoji);
  // The buttons are the footer's own children: a long thread draws this for every response.
  return h("div", { class: "response-foot", role: "group", "aria-label": "Reactions to this response" },
    reactionRow(p, anchor, onThumbs),
    reactionAdd(p, anchor, onThumbs), ...THUMBS.map(({ emoji, other, label, kind }) => {
      const now = standing(emoji);
      const thumb = button(now ? [h("span", { class: "reaction-count" }, String(now.names.length))] : [], () => void reactOrSay(p, source, [emoji, !now?.mine],
        // One person's marks don't say both.
        ...(!now?.mine && standing(other)?.mine ? [[other, false] as [string, boolean]] : [])), `response-thumb ${kind}`);
      const said = `${label}${asks ? " (marks this response only, doesn't answer it)" : ""}${now ? `. ${reactionLabel(now)}` : ""}`;
      thumb.setAttribute("aria-label", said);
      thumb.setAttribute("aria-pressed", String(!!now?.mine));
      thumb.title = said;
      return focusKeyed(thumb, `react:${p.id}:${anchor}:${emoji}`);
    }));
}

/** The chips under the message at `anchor`, but for the emoji in `elsewhere`; null when it has none. Pressing one adds or takes back the viewer's. */
export function reactionRow(p: Project, anchor: string, elsewhere: readonly string[] = []): HTMLElement | null {
  const source = target(p, anchor);
  if (!source) return null;
  const counts = read(() => reactionsOn(chat.threads.get(p.id) ?? [], source, viewerIn(p.id))).filter((r) => !elsewhere.includes(r.emoji));
  if (!counts.length) return null;
  const mayReact = canReact(p);
  return h("div", { class: "reactions" }, ...counts.map((r) => {
    const label = reactionLabel(r);
    const chip = button([h("span", { class: "reaction-emoji", "aria-hidden": "true" }, r.emoji), h("span", { class: "reaction-count" }, String(r.names.length))], () => void reactOrSay(p, source, [r.emoji, !r.mine]), "reaction-chip");
    chip.setAttribute("aria-label", mayReact ? `${label}. ${r.mine ? "Take back yours" : "Add yours"}` : label);
    chip.setAttribute("aria-pressed", String(r.mine));
    chip.title = label;
    chip.disabled = !mayReact;
    return chip;
  }));
}

/** The Add reaction picker for the message at `anchor`, but for the emoji in `elsewhere`; null where the viewer can't react to it. */
export function reactionAdd(p: Project, anchor: string, elsewhere: readonly string[] = []): HTMLElement | null {
  if (!canReact(p)) return null;
  const source = target(p, anchor);
  if (!source) return null;
  const mine = new Set(read(() => reactionsOn(chat.threads.get(p.id) ?? [], source, viewerIn(p.id)).filter((r) => r.mine).map((r) => r.emoji)));
  const summary = h("summary", { "aria-label": "Add reaction", title: "Add reaction" });
  const menu = h("details", { class: "reaction-add" }, summary);
  // A long thread has a picker per message: its buttons are made on first opening.
  menu.addEventListener("toggle", () => {
    if (!menu.open || menu.querySelector(".reaction-picker")) return;
    menu.append(h("div", { class: "reaction-picker", role: "group", "aria-label": "Reactions" }, ...REACTIONS.filter((emoji) => !elsewhere.includes(emoji)).map((emoji) => {
      const pick = button(emoji, () => {
        menu.open = false;
        void reactOrSay(p, source, [emoji, !mine.has(emoji)]);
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
