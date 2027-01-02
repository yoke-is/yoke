// Messages from a joined project to this person's own agents, which wait on their Mac for their
// Approve: a card at the end of the project's chat for each, and a row in the Inbox. The one who
// runs the project approves none of these; the agent's own person does.
import { call, render, type GuestView } from "../app";
import { tellAboutRequest } from "../attention";
import { readJoined } from "../chat";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { heldAgo } from "../heldLogic";
import type { Project, UiError } from "../logic";
import type { AgentAsk } from "../ownerAgentsLogic";
import { joinedIn } from "../role";
import { spelled } from "../spelledName";
import { heldWords } from "./heldWords";

/** Someone the project has no name for, as the host's held messages call them. */
export const askedBy = (a: AgentAsk) => spelled(a.name) || "Someone who joined";

/** The messages that wait for this person in joined project `p`, oldest first. */
export function waitingAgentAsks(p: Project): AgentAsk[] {
  return (joinedIn(p.id)?.agent_asks ?? []).filter((a) => a.waiting).sort((x, y) => x.at - y.at);
}

/** Answers on their way, so a second press can't send one twice, and why the last one didn't go. */
const answering = new Set<string>();
const errors = new Map<string, string>();
const keyOf = (p: Project, a: AgentAsk) => `${p.id} ${a.id}`;

export async function answerAgentAsk(p: Project, a: AgentAsk, yes: boolean): Promise<string | null> {
  if (!waitingAgentAsks(p).some((now) => JSON.stringify(now) === JSON.stringify(a))) return "This request is no longer waiting. Refresh the Inbox.";
  const key = keyOf(p, a);
  if (answering.has(key)) return "This request is already being answered.";
  answering.add(key);
  errors.delete(key);
  render();
  let why: string | null = null;
  try {
    await call("guest_answer_agent_ask", { id: p.id, ask: a.id, yes });
  } catch (e) {
    why = (e as UiError)?.message || "That didn't go through. Try again.";
    errors.set(key, why);
  }
  // Read before the buttons come back: it may be answered, or withdrawn by its sender meanwhile.
  await readJoined(p.id);
  answering.delete(key);
  render();
  return why;
}

function buttons(p: Project, a: AgentAsk): { approve: HTMLButtonElement; deny: HTMLButtonElement; why: string | undefined } {
  const key = keyOf(p, a);
  const approve = button("Approve", () => void answerAgentAsk(p, a, true), "btn primary");
  approve.title = `Send it to ${a.agent}. ${a.agent} runs on this Mac, on your login.`;
  const deny = button("Deny", () => void answerAgentAsk(p, a, false), "btn");
  deny.title = `Don't send it; ${askedBy(a)} is told you declined it`;
  approve.disabled = deny.disabled = answering.has(key);
  withContext(approve, controlContext(`Approve ${askedBy(a)}'s message for ${a.agent}, your agent`, p));
  withContext(deny, controlContext(`Deny ${askedBy(a)}'s message for ${a.agent}, your agent`, p));
  return { approve, deny, why: errors.get(key) };
}

const since = (a: AgentAsk) => h("span", { class: "muted", "data-held-at": String(a.at) }, heldAgo(a.at));

/** One card for each at the end of `p`'s chat. */
export function agentAskCards(p: Project): HTMLElement[] {
  return waitingAgentAsks(p).map((a) => {
    const { approve, deny, why } = buttons(p, a);
    return h(
      "section",
      { class: "agent-prompt agent-ask", "aria-label": `${askedBy(a)} wrote to ${a.agent}, your agent` },
      h("h3", {}, `${askedBy(a)} wrote to ${a.agent}, your agent`),
      h("div", { class: "question" }, ...heldWords(a.text, p.id, `chat ${a.id}`)),
      h("p", { class: "source" }, `${a.agent} starts on it only once you approve · `, since(a)),
      h("div", { class: "options" }, approve, deny),
      why ? h("p", { class: "room-note", role: "alert" }, why) : null,
    );
  });
}

/** What an Inbox row shows of one: the Inbox draws the row. */
export function agentAskRow(p: Project, a: AgentAsk): { who: string; actions: HTMLElement[]; why: string | undefined } {
  const { approve, deny, why } = buttons(p, a);
  return { who: `${askedBy(a)} → @${a.agent}`, actions: [since(a), approve, deny], why };
}

/** When this window opened: what was sent before then is on its card, and isn't news. */
const openedAt = Date.now();
const toldOf = new Set<string>();

/** Tell the person once of each message that came to wait for them since this window opened. */
export function tellOfAgentAsks(v: GuestView) {
  for (const a of v.agent_asks ?? []) {
    const key = `${v.room} ${a.id}`;
    if (!a.waiting || a.at < openedAt || toldOf.has(key)) continue;
    toldOf.add(key);
    tellAboutRequest(v.room, `${askedBy(a)} wrote to ${a.agent}, your agent`, true);
  }
}
