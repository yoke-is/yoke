// A card at the end of the thread for each agent stopped at a numbered choice
// on its screen: what it asks, what about, and one button per option.

import { answerPrompt, inOrder, prompts, shownName } from "../agentPrompts";
import { agentName } from "../agentLogic";
import { agents } from "../agents";
import { state } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import type { AgentPrompt } from "../promptLogic";
import { liveCook, openLive } from "./liveView";
import { isGuestIn } from "../role";

/** The project's prompts, the same in every view. One that just closed on its own keeps its place
 *  (class `closed`, no buttons), so the others don't move; it no longer waits on anyone, so no count has it. */
export function promptCards(p: Project, beforeOpenLive?: () => void): HTMLElement[] {
  if (isGuestIn(p.id)) return [];
  const closed = prompts.closed.get(p.id) ?? [];
  const note = prompts.note.get(p.id);
  const cards = inOrder([...(prompts.open.get(p.id) ?? []), ...closed]).map((ask) => (closed.includes(ask) ? closedCard(p, ask) : card(p, ask, beforeOpenLive)));
  return note ? [...cards, h("p", { class: "prompt-note", role: "status" }, note)] : cards;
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

function card(p: Project, ask: AgentPrompt, beforeOpenLive?: () => void): HTMLElement {
  const st = state.status.get(p.id);
  const role = st && typeof st === "object" && "agents" in st ? (st.agents.find((a) => a.name === ask.agent)?.role ?? "") : "";
  const who = agentName(p, { name: ask.agent, role }, agents.aliases[p.id]);
  if (ask.optional) {
    // The offer's own first line names it ("Teach auto mode about your environment?").
    const title = (ask.subject ?? "").split("\n").find((l) => l.trim())?.trim() || ask.question;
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
  const sending = prompts.sending.has(ask.id);
  // The lines above the question say what it is about (the command, the file).
  const about = (ask.subject ?? "").split("\n").filter((l) => l.trim() && l.trim() !== ask.question.trim());
  return h(
    "section",
    { class: "agent-prompt", "aria-label": `${who} is waiting on you`, "data-ask": ask.id },
    h("h3", {}, `${who} is waiting on you`),
    // Says the program on that agent's screen asks this, so it isn't read as a message to another agent.
    h("p", { class: "source" }, ask.options?.length ? `Asked on ${who}'s terminal. Pick an answer here and Yoke presses it there.` : `Asked on ${who}'s terminal.`),
    about.length ? h("pre", { class: "about" }, about.join("\n")) : null,
    h("p", { class: "question" }, ask.question),
    ask.options?.length ? h(
      "div",
      { class: "options" },
      ...ask.options.map((label, i) => {
        const b = button(`${i + 1}. ${label}`, () => void answerPrompt(p, ask, i + 1), "btn");
        b.disabled = sending;
        return b;
      }),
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
