// A card at the end of the thread for each agent stopped at a numbered choice
// on its screen: what it asks, what about, and one button per option.

import { answerPrompt, prompts } from "../agentPrompts";
import { agentName } from "../agentLogic";
import { agents } from "../agents";
import { state } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import type { AgentPrompt } from "../promptLogic";
import { liveCook, openLive } from "./liveView";
import { isGuestIn } from "../role";

export function promptCards(p: Project, beforeOpenLive?: () => void): HTMLElement[] {
  if (isGuestIn(p.id)) return [];
  const list = prompts.open.get(p.id) ?? [];
  const note = prompts.note.get(p.id);
  const cards = list.map((ask) => card(p, ask, beforeOpenLive));
  return note ? [...cards, h("p", { class: "prompt-note", role: "status" }, note)] : cards;
}

function card(p: Project, ask: AgentPrompt, beforeOpenLive?: () => void): HTMLElement {
  const st = state.status.get(p.id);
  const role = st && typeof st === "object" && "agents" in st ? (st.agents.find((a) => a.name === ask.agent)?.role ?? "") : "";
  const who = agentName(p, { name: ask.agent, role }, agents.aliases[p.id]);
  if (ask.optional) {
    // The offer's own first line names it ("Teach auto mode about your environment?").
    const title = (ask.subject ?? "").split("\n").find((l) => l.trim())?.trim() || ask.question;
    return h(
      "section",
      { class: "agent-prompt agent-offer", "aria-label": `${who}'s optional tip`, "data-ask": ask.id },
      h("p", { class: "offer" }, `${who}'s terminal shows an optional tip: \u201c${title}\u201d Nothing is waiting on you, and it closes by itself.`),
    );
  }
  const sending = prompts.sending.has(ask.id);
  // The lines above the question say what it is about (the command, the file).
  const about = (ask.subject ?? "").split("\n").filter((l) => l.trim() && l.trim() !== ask.question.trim());
  return h(
    "section",
    { class: "agent-prompt", "aria-label": `${who} is waiting on you`, "data-ask": ask.id },
    h("h3", {}, `${who} is waiting on you`),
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
