// Two people's asks side by side, read from the thread, above the Concierge's proposed reading.
import { h } from "../dom";
import type { Project } from "../logic";
import type { Ask, ReadingCard } from "../readingLogic";
import { authorPlace } from "../thread";
import { beadChip } from "./beadChip";
import { messagePill } from "./messageReference";
import { personPill } from "./personPill";

const when = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function side(p: Project, label: string, ask: Ask, show: (id: string) => void): HTMLElement {
  const pill = messagePill(ask.id, show);
  if (!ask.found) {
    return h("div", { class: "reading-ask missing" },
      h("h4", {}, label),
      h("p", { class: "reading-who" }, "Can't show this ask ", pill),
      h("p", { class: "muted" }, "Its message isn't in this chat, so its own words can't be shown here."));
  }
  return h("div", { class: "reading-ask" },
    h("h4", {}, label),
    h("p", { class: "reading-who" }, personPill(p, ask.author, `${p.id}:reading:${ask.id}`), h("span", {}, `${authorPlace(ask.author)}, ${when(ask.at)}`), pill),
    h("p", { class: "reading-words" }, ask.text));
}

/** Who holds the bead back, said only as far as Yoke knows it. */
function holdLine(card: ReadingCard): string {
  if (!card.held) return "Agents aren't held from this task.";
  const held = "Agents won't claim it until one reading is agreed.";
  return card.owner ? `${held} ${card.owner} has it; Yoke can't tell whether it has paused.` : held;
}

/** The card above a Concierge's word that flags two asks for one reading. `who` is the agent
 *  whose proposal follows it. */
export function readingCard(p: Project, card: ReadingCard, who: string, show: (id: string) => void): HTMLElement {
  const closed = card.closed === "resolved" ? "A reading was settled for " : card.closed === "done" ? "Closed before a reading was agreed: " : null;
  return h("section", { class: `reading-card${closed ? " closed" : ""}`, "aria-label": "Two asks that need one reading" },
    h("div", { class: "reading-head" },
      closed
        ? h("p", {}, closed, beadChip(card.bead, p.id))
        : h("p", {}, h("b", {}, "Two asks need one reading"), " for ", beadChip(card.bead, p.id))),
    h("div", { class: "reading-asks" }, side(p, "Ask A", card.a, show), side(p, "Ask B", card.b, show)),
    closed ? null : h("p", { class: "reading-hold" }, holdLine(card)),
    h("h4", { class: "reading-proposal" }, `Proposed reading, from ${who}`));
}
