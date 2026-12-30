// Two people's asks side by side, read from the thread, above the Concierge's proposed reading.
import { button, focusKeyed, h } from "../dom";
import { chat } from "../chat";
import { read } from "../messageReads";
import { hostOnlyMark } from "../imessageLogic";
import type { Project } from "../logic";
import { READING_CHOICES, answerLine, choiceRefusal, type Ask, type ReadingCard } from "../readingLogic";
import { answerReading, answersIn, answersUnread, loadAnswers, readingBusy, readingProblem, retryReading, undoReading } from "../readings";
import { stop } from "../stop";
import { beadChip } from "./beadChip";
import { messagePill } from "./messageReference";
import { placeBefore } from "./personPanel";
import { spelled } from "../spelledName";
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
  return h("div", { class: "reading-ask", ...read(() => hostOnlyMark(chat.threads.get(p.id), ask.id)) },
    h("h4", {}, label),
    h("p", { class: "reading-who" }, personPill(p, ask.author), h("span", {}, `${read(() => placeBefore(p, ask.author))}${when(ask.at)}`), pill),
    h("p", { class: "reading-words" }, ask.text));
}

/** Who holds the bead back, said only as far as Yoke knows it. */
function holdLine(card: ReadingCard): string {
  if (!card.held) return "Agents aren't held from this task.";
  const held = "Agents won't claim it until one reading is agreed.";
  return card.owner ? `${held} ${spelled(card.owner)} has it; Yoke can't tell whether it has paused.` : held;
}

/** The card above a Concierge's word that flags two asks for one reading. `who` is the agent
 *  whose proposal follows it. */
export function readingCard(p: Project, card: ReadingCard, who: string, show: (id: string) => void): HTMLElement {
  const closed = card.closed === "answered" ? (card.answer?.choice === "keep_both" ? "Kept apart as different work: " : "One reading chosen for ") : card.closed === "resolved" ? "A reading was settled for " : card.closed === "done" ? "Closed before a reading was agreed: " : null;
  return h("section", { class: `reading-card${closed ? " closed" : ""}`, "aria-label": "Two asks that need one reading" },
    h("div", { class: "reading-head" },
      closed
        ? h("p", {}, closed, beadChip(card.bead, p.id))
        : h("p", {}, h("b", {}, "Two asks need one reading"), " for ", beadChip(card.bead, p.id))),
    h("div", { class: "reading-asks" }, side(p, "Ask A", card.a, show), side(p, "Ask B", card.b, show)),
    closed ? null : h("p", { class: "reading-hold" }, holdLine(card)),
    h("h4", { class: "reading-proposal" }, `Proposed reading, from ${who}`));
}

/** Under the proposed reading, for the host: the answers with their keys or, once one is given,
 *  who chose what, what still waits, and Undo. `proposal` is the reading as the chat shows it.
 *  The keys work while the focus is in `msg`, the card's message. */
export function readingAnswers(p: Project, card: ReadingCard, proposal: string, msg: HTMLElement): HTMLElement | null {
  const { answer } = card;
  const answered = card.closed === "answered";
  if (card.closed && !answered) return null;
  if (!answersIn(p.id)) {
    if (!answersUnread(p.id)) return null;
    return h("div", { class: "reading-answers" }, h("p", { class: "reading-said" }, "Couldn't read the answers to this card. "), button("Try again", () => void loadAnswers(p.id), "link reading-reload"));
  }
  const busy = readingBusy(p.id, card);
  const stopped = !!stop.state?.stopped;
  const key = (what: string) => `reading:${p.id}:${card.message}:${card.at}:${what}`;
  const said = answer ? h("p", { class: "reading-said" }, answerLine(answer, stopped)) : null;
  const retry = answer?.waits && !stopped ? focusKeyed(button("Try again", () => void retryReading(p.id, card), "link reading-retry"), key("retry"), key("undo")) : null;
  const problem = readingProblem(p.id, card);
  const controls: HTMLButtonElement[] = [];
  if (answered && answer) {
    controls.push(focusKeyed(button("Undo", () => void undoReading(p.id, card, answer.id), "link reading-undo"), key("undo"), key("agree")));
  } else {
    const give = new Map<string, () => void>();
    for (const { key: digit, choice, label } of READING_CHOICES) {
      const refusal = choiceRefusal(card, choice, proposal);
      const act = () => void answerReading(p.id, card, choice, proposal);
      const b = focusKeyed(button([h("kbd", { class: "kbd-pill", "aria-hidden": "true" }, digit), label], act, "btn reading-choice"), key(choice), key("undo"));
      b.setAttribute("aria-keyshortcuts", digit);
      if (refusal) b.title = refusal;
      b.disabled = !!refusal;
      if (!refusal) give.set(digit, act);
      controls.push(b);
    }
    msg.tabIndex = -1;
    msg.addEventListener("keydown", (e) => {
      const act = e.metaKey || e.ctrlKey || e.altKey || e.repeat || (e.target as Element).closest("input, textarea, select, [contenteditable]") ? undefined : give.get(e.key);
      if (!act) return;
      e.preventDefault();
      act();
    });
  }
  if (retry) controls.push(retry);
  if (busy) for (const b of controls) b.disabled = true;
  return h("div", { class: "reading-answers" },
    said,
    h("div", { class: "reading-controls" }, ...controls, busy ? h("span", { class: "muted", role: "status" }, "Saving…") : null),
    problem ? h("p", { class: "reading-problem", role: "alert" }, problem) : null);
}
