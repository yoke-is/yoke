// A card at the end of the thread for each agent stopped at a numbered choice
// on its screen: what it asks, what about, and one button per option.

import { answerPrompt, inOrder, prompts, shownName } from "../agentPrompts";
import { agentName } from "../agentLogic";
import { agents } from "../agents";
import { state } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { forPerson, type AgentPrompt } from "../promptLogic";
import { liveCook, openLive } from "./liveView";
import { isGuestIn } from "../role";

/** Prompts whose agent's screen the person folded open, by id: it stays open when its card is drawn again or closes. */
const unfolded = new Set<string>();

/** `What willow's screen shows`, folded away under the lead's own words. */
function screenFold(id: string, who: string, screen: (HTMLElement | null)[]): HTMLElement {
  const fold = h("details", {}, h("summary", {}, `What ${who}'s screen shows`), ...screen) as HTMLDetailsElement;
  fold.open = unfolded.has(id);
  fold.addEventListener("toggle", () => {
    if (!fold.isConnected) return;
    if (fold.open) unfolded.add(id);
    else unfolded.delete(id);
  });
  return fold;
}

/** The project's open prompts a person may see: optional tips and those that wait on them, never one the lead has. */
const openCards = (id: string): AgentPrompt[] => (prompts.open.get(id) ?? []).filter((x) => x.optional || forPerson(x));

/** The project's lead by its shown name, whose words an escalated prompt carries. */
function leadName(p: Project): string {
  const st = state.status.get(p.id);
  const lead = st && typeof st === "object" && "agents" in st ? st.agents.find((a) => a.role === "sous") : undefined;
  return lead ? agentName(p, lead, agents.aliases[p.id]) : "The lead";
}

/** The project's prompts, the same in every view. One that just closed on its own keeps its place
 *  (class `closed`, no buttons), so the others don't move; it no longer waits on anyone, so no count has it. */
export function promptCards(p: Project, beforeOpenLive?: () => void): HTMLElement[] {
  if (isGuestIn(p.id)) return [];
  const closed = prompts.closed.get(p.id) ?? [];
  const said = prompts.note.get(p.id);
  const late = prompts.tooLate.has(p.id) ? said : undefined;
  const note = (late ? undefined : said) ?? prompts.pressed.get(p.id)?.text;
  const cards = inOrder([...openCards(p.id), ...closed]).map((ask) => {
    const el = closed.includes(ask) ? closedCard(p, ask) : card(p, ask, beforeOpenLive);
    if (late && prompts.about.get(p.id)?.includes(ask.agent)) el.title = late;
    return el;
  });
  return note ? [...cards, h("p", { class: "prompt-note", role: "status" }, note)] : cards;
}

/** What one agent's live view shows of its own prompts, under its screen. */
function liveFacts(p: Project, cook: string) {
  if (isGuestIn(p.id)) return { list: [], note: undefined };
  const pressed = prompts.pressed.get(p.id);
  const note = prompts.about.get(p.id)?.includes(cook) ? prompts.note.get(p.id) : undefined;
  return { list: openCards(p.id).filter((x) => x.agent === cook), note: note ?? (pressed?.agent === cook ? pressed.text : undefined) };
}

/** Changes when `livePrompts` would draw something else: the view redraws only then, so a read never takes a button from under a press. */
export function livePromptsKey(p: Project, cook: string, who: string): string {
  const { list, note } = liveFacts(p, cook);
  return JSON.stringify([who, leadName(p), note, list.map((x) => [x, prompts.sending.has(x.id)])]);
}

/** The agent's prompts for its live view, every offered option a button, and what the last answer did. */
export function livePrompts(p: Project, cook: string): HTMLElement[] {
  const { list, note } = liveFacts(p, cook);
  return [...list.map((ask) => card(p, ask, undefined, true)), ...(note ? [h("p", { class: "live-prompt-note", role: "status" }, note)] : [])];
}

/** One button per option of `ask`, held while its answer is on the way. */
function optionButtons(p: Project, ask: AgentPrompt): HTMLElement {
  return h(
    "div",
    { class: "options" },
    ...(ask.options ?? []).map((label, i) => {
      const b = button(`${i + 1}. ${label}`, () => void answerPrompt(p, ask, i + 1), "btn");
      b.disabled = prompts.sending.has(ask.id);
      return b;
    }),
  );
}

/** The 1-based number of an offer's "Not now", else its "Don't show again"; 0 when it has neither. */
function dismissal(options: string[]): number {
  const norm = options.map((o) => o.replace(/\u2019/g, "'").trim().toLowerCase());
  const i = norm.indexOf("not now");
  return (i >= 0 ? i : norm.indexOf("don't show again")) + 1;
}

/** A question that left the agent's screen with no answer from here. How it ended isn't known, so it doesn't say.
 *  Its old heading and options keep their space, so it keeps its height and no button below moves under the pointer. */
function closedCard(p: Project, ask: AgentPrompt): HTMLElement {
  const who = shownName(p, ask.agent);
  const el = card(p, ask);
  el.classList.add("closed");
  el.setAttribute("aria-label", `${who}'s closed question`);
  // Shorter than the open heading, whose words the stylesheet still lays out unseen, for the lines a long name wraps to.
  const heading = el.querySelector("h3")!;
  heading.dataset.was = heading.textContent;
  heading.replaceChildren(h("span", { role: "status" }, `${who} stopped asking.`));
  for (const b of el.querySelectorAll("button")) b.replaceWith(h("span", { class: b.className }, b.textContent));
  return el;
}

/** `inLive`: drawn in the agent's own live view, which has its terminal button and no use for its own. */
function card(p: Project, ask: AgentPrompt, beforeOpenLive?: () => void, inLive = false): HTMLElement {
  const st = state.status.get(p.id);
  const role = st && typeof st === "object" && "agents" in st ? (st.agents.find((a) => a.name === ask.agent)?.role ?? "") : "";
  const who = agentName(p, { name: ask.agent, role }, agents.aliases[p.id]);
  if (ask.optional) {
    // The offer's own first line names it ("Teach auto mode about your environment?").
    const title = (ask.subject ?? "").split("\n").find((l) => l.trim())?.trim() || ask.question;
    if (inLive) {
      return h("section", { class: "live-prompt", "aria-label": `${who}'s optional tip`, "data-ask": ask.id }, h("p", { class: "question" }, `Optional tip: \u201c${title}\u201d`), optionButtons(p, ask));
    }
    // Pressing the tip's own way out lets an agent go on that the tip holds.
    const n = dismissal(ask.options ?? []);
    const label = n ? ask.options![n - 1] : null;
    const dismiss = label ? button(label, () => void answerPrompt(p, ask, n!), "btn offer-dismiss") : null;
    if (dismiss) dismiss.disabled = prompts.sending.has(ask.id);
    return h(
      "section",
      { class: "agent-prompt agent-offer", "aria-label": `${who}'s optional tip`, "data-ask": ask.id },
      h("p", { class: "offer" }, `${who}'s terminal shows an optional tip: \u201c${title}\u201d${label ? ` Press ${label} to dismiss it.` : ""}`),
      dismiss,
    );
  }
  // The lines above the question say what it is about (the command, the file).
  const about = (ask.subject ?? "").split("\n").filter((l) => l.trim() && l.trim() !== ask.question.trim());
  const said = ask.route?.at === "escalated" ? ask.route : null;
  const lead = leadName(p);
  // What the agent's own program shows, as it shows it.
  const screen = [about.length ? h("pre", { class: "about" }, about.join("\n")) : null, h("p", { class: "question" }, ask.question)];
  return h(
    "section",
    { class: inLive ? "live-prompt" : "agent-prompt", "aria-label": `${who} is waiting on you`, "data-ask": ask.id },
    h("h3", {}, `${who} is waiting on you`),
    said ? h("p", { class: "doing" }, said.doing) : null,
    said ? h("p", { class: "why" }, h("b", {}, "Why it needs you: "), said.why) : null,
    said ? h("p", { class: "recommends" }, h("b", {}, `${lead} recommends: `), said.recommendation) : null,
    // Says the program on that agent's screen asks this, so it isn't read as a message to another agent.
    said ? null : h("p", { class: "source" }, ask.options?.length ? `Asked on ${who}'s terminal. Pick an answer here and Yoke presses it there.` : `Asked on ${who}'s terminal.`),
    ...(said ? [screenFold(ask.id, who, screen)] : screen),
    ask.options?.length ? optionButtons(p, ask) : inLive ? h("p", { class: "cut-off" }, ask.multi_select
      ? `This question takes several answers, so it can't be answered with one press. Open ${who}'s terminal, at the top of this view, to tick them and submit.`
      : `The start of this prompt is off the agent's screen, so it has no buttons here. Open ${who}'s terminal, at the top of this view, to read all of it and answer.`,
    ) : h(
      "div",
      { class: "options" },
      h("p", { class: "cut-off" }, ask.multi_select
        ? `This question takes several answers, so it can't be answered from here. Open ${who}'s terminal from the live view to tick them and submit.`
        : `The start of this prompt is off the agent's screen, so it can't be answered from here. Open ${who}'s terminal from the live view to read all of it and answer.`),
      button("Open live view", () => {
        beforeOpenLive?.();
        // openLive closes the view that's already open.
        const live = liveCook();
        if (live?.project !== p.id || live.cook !== ask.agent) openLive(p, ask.agent);
      }, "btn"),
    ),
  );
}
