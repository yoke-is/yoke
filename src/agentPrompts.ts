// Agents stopped at a numbered choice on their screen, per project, read with
// each status light, and answering one from the thread.

import { call, render, state } from "./app";
import { agentName } from "./agentLogic";
import { agents } from "./agents";
import { answerFailed, forPerson, pressedTooLate, promptCandidates, withLead, type AgentPrompt, type PromptRead } from "./promptLogic";
import type { KitchenStatus, Project } from "./logic";
import { isGuestIn } from "./role";

export const prompts = {
  /** Each project's prompts, as last read. */
  open: new Map<string, AgentPrompt[]>(),
  /** Projects whose agents' screens have all been read since launch: what isn't open there isn't asked. */
  read: new Set<string>(),
  /** Prompts whose answer is on its way, by id. */
  sending: new Set<string>(),
  /** What answering a project's last prompt said, when it wasn't simply pressed. */
  note: new Map<string, string>(),
  /** Real prompts the last read of their project didn't show, by id: one more miss closes them. */
  missed: new Set<string>(),
  /** Each project's real prompts that left their screen with no answer from here, for `CLOSED_MS`. */
  closed: new Map<string, AgentPrompt[]>(),
  /** The order the prompts now shown were first read in, by id: a card keeps its place when
   *  another closes. */
  order: new Map<string, number>(),
  /** Each prompt just answered, by id: when, and on which project's agent. */
  answered: new Map<string, { at: number; project: string; agent: string }>(),
};

let firstSeen = 0;

/** `list` in the order its prompts were first read. */
export function inOrder(list: AgentPrompt[]): AgentPrompt[] {
  const at = (x: AgentPrompt) => prompts.order.get(x.id) ?? Infinity;
  return [...list].sort((a, b) => (at(a) === at(b) ? 0 : at(a) - at(b)));
}

/** Bumped by each read and each answer: a read that comes back after either is stale. */
const seq = new Map<string, number>();
const bump = (id: string) => {
  const n = (seq.get(id) ?? 0) + 1;
  seq.set(id, n);
  return n;
};
/** How long a prompt just answered stays hidden: the agent's screen may not have redrawn yet. */
export const ANSWERED_MS = 10_000;
/** How long a prompt that closed on its own stays on the thread, without its buttons. */
const CLOSED_MS = 60_000;

function setClosed(id: string, list: AgentPrompt[]) {
  if (list.length) prompts.closed.set(id, list);
  else prompts.closed.delete(id);
}

/** Projects whose read is still out: a slow host skips its next read instead of stacking them. */
const reading = new Set<string>();

/** Read the prompts on the screens of `st`'s agents that may be at one. */
export async function readPrompts(p: Project, st: KitchenStatus) {
  if (isGuestIn(p.id) || reading.has(p.id)) return;
  const cooks = promptCandidates(st.agents);
  const mine = bump(p.id);
  let found: AgentPrompt[] = [];
  let unread: string[] = [];
  // One a lead was sent is looked for until it is over, though its agent has gone on: the app keeps it.
  if (cooks.length || prompts.open.get(p.id)?.some((x) => x.route)) {
    reading.add(p.id);
    try {
      ({ prompts: found, unread } = await call<PromptRead>("agent_prompts", { id: p.id, cooks }));
    } catch {
      unread = cooks;
    } finally {
      reading.delete(p.id);
    }
  }
  if (seq.get(p.id) !== mine) return;
  const now = Date.now();
  // A hold ends after its time, or once a read of that agent no longer shows the
  // prompt: if the same prompt comes back after that, it is asking again.
  for (const [id, h] of prompts.answered) {
    const seen = h.project === p.id && cooks.includes(h.agent) && !unread.includes(h.agent);
    if (now - h.at > ANSWERED_MS || (seen && !found.some((x) => x.id === id))) prompts.answered.delete(id);
  }
  found = found.filter((x) => !prompts.answered.has(x.id));
  const was = prompts.open.get(p.id) ?? [];
  // An unreadable screen says nothing about a real ask, so it stays and no miss is counted. A
  // tip goes at once: its agent may be at a real approval by now, which must not pass for a tip.
  const kept = was.filter((x) => !x.optional && unread.includes(x.agent));
  // Real asks that left the screen with no answer pressed here: answered in the terminal, or
  // the agent went on. An answer sent from here takes its card off before this read.
  const gone = was.filter((x) => !x.optional && !kept.includes(x) && !prompts.sending.has(x.id) && !found.some((f) => f.id === x.id));
  // One read that misses an ask may have caught a redraw: it stays up until the next read misses it
  // too, unless that agent's one screen already asks something else.
  const asking = new Set(found.filter((x) => !x.optional).map((x) => x.agent));
  const closed = gone.filter((x) => prompts.missed.has(x.id) || asking.has(x.agent));
  for (const x of found) prompts.missed.delete(x.id);
  for (const x of closed) prompts.missed.delete(x.id);
  for (const x of gone) if (!closed.includes(x)) prompts.missed.add(x.id);
  found = [...found, ...kept, ...gone.filter((x) => !closed.includes(x))];
  if (!unread.length) prompts.read.add(p.id);
  // An agent's next question takes the place of its last one, so the cards below stay below it.
  // One the lead had was never shown here, so its end isn't either, and it has no place until it is.
  const before = [...(prompts.closed.get(p.id) ?? []), ...closed.filter(forPerson)];
  for (const x of found) {
    if (withLead(x) || prompts.order.has(x.id)) continue;
    const last = before.find((b) => b.agent === x.agent);
    prompts.order.set(x.id, (last && prompts.order.get(last.id)) ?? ++firstSeen);
  }
  if (found.length) prompts.open.set(p.id, found);
  else prompts.open.delete(p.id);
  // A miss counts only toward the next read of a prompt still shown, in any project.
  const shown = new Set([...prompts.open.values()].flat().map((x) => x.id));
  for (const id of [...prompts.missed]) if (!shown.has(id)) prompts.missed.delete(id);
  if (ids(was) !== ids(found)) {
    // What the last answer said was about prompts that have moved on.
    prompts.note.delete(p.id);
    // One the lead has takes no closed card's place: the person doesn't see it.
    const open = new Set(found.filter((x) => !withLead(x)).map((x) => x.agent));
    setClosed(p.id, before.filter((x) => !open.has(x.agent)));
    if (closed.length) setTimeout(() => {
      const left = (prompts.closed.get(p.id) ?? []).filter((x) => !closed.includes(x));
      if (left.length === (prompts.closed.get(p.id) ?? []).length) return;
      setClosed(p.id, left);
      render();
    }, CLOSED_MS);
    render();
  }
  const placed = new Set([...prompts.open.values(), ...prompts.closed.values()].flat().map((x) => x.id));
  for (const id of [...prompts.order.keys()]) if (!placed.has(id)) prompts.order.delete(id);
}

/** A read changed the prompts only if their set did: one kept for a missed read may come back in another place. */
const ids = (ps: AgentPrompt[]) => ps.map((x) => `${x.id}:${x.route?.at ?? ""}`).sort().join(" ");

/** The prompts that wait on the person: not optional offers, nor those the project's lead has. */
export function realPrompts(id: string): AgentPrompt[] {
  return (prompts.open.get(id) ?? []).filter(forPerson);
}

/** Whether the Inbox and a person's panel list the project's prompts: one waits on the person, or
 *  just closed and still holds its place. */
export function listsPrompts(id: string): boolean {
  return realPrompts(id).length > 0 || prompts.closed.has(id);
}

/** The kitchen names of the project's agents waiting on the person at a prompt. */
export function waitingAgents(p: Project): string[] {
  return realPrompts(p.id).map((x) => x.agent);
}

/** The kitchen names of the project's agents whose prompt the project's lead has. */
export function leadAgents(p: Project): string[] {
  return (prompts.open.get(p.id) ?? []).filter(withLead).map((x) => x.agent);
}

/** The kitchen names of the project's agents whose only open prompt is an optional tip. */
export function tipAgents(p: Project): string[] {
  const real = new Set(waitingAgents(p));
  return [...new Set((prompts.open.get(p.id) ?? []).filter((x) => x.optional && !real.has(x.agent)).map((x) => x.agent))];
}

/** Whether the project's agent `name` has an optional tip as its only open prompt: every view that
 *  draws an agent's state asks here, so none calls it blocked on the person while another doesn't. */
export function atTip(p: Project, name: string): boolean {
  return tipAgents(p).includes(name);
}

const roleOf = (p: Project, name: string): string => {
  const st = state.status.get(p.id);
  const roster = st && typeof st === "object" && "agents" in st ? st.agents : [];
  return roster.find((a) => a.name === name)?.role ?? "";
};

/** An agent's name as the thread shows it. */
export function shownName(p: Project, name: string): string {
  return agentName(p, { name, role: roleOf(p, name) }, agents.aliases[p.id]);
}

/** The shown names of `waitingAgents`, the Concierge first. */
export function waitingNames(p: Project): string[] {
  const role = (name: string) => roleOf(p, name);
  return waitingAgents(p)
    .sort((a, b) => Number(role(b) === "sous") - Number(role(a) === "sous"))
    .map((name) => shownName(p, name));
}

/** Press option `n` (1-based) of `ask`, if that same prompt is still on screen. */
export async function answerPrompt(p: Project, ask: AgentPrompt, n: number) {
  if (prompts.sending.has(ask.id)) return;
  prompts.sending.add(ask.id);
  bump(p.id);
  prompts.note.delete(p.id);
  render();
  try {
    const r = await call<"pressed" | "gone">("agent_answer", { id: p.id, cook: ask.agent, ask: ask.id, option: n });
    bump(p.id);
    if (r === "pressed") prompts.answered.set(ask.id, { at: Date.now(), project: p.id, agent: ask.agent });
    if (r === "gone") prompts.note.set(p.id, pressedTooLate(shownName(p, ask.agent)));
    const left = (prompts.open.get(p.id) ?? []).filter((x) => x.id !== ask.id);
    if (left.length) prompts.open.set(p.id, left);
    else prompts.open.delete(p.id);
  } catch (e) {
    const err = e as { kind?: string; message?: string };
    prompts.note.set(p.id, answerFailed(err?.kind, err?.message ?? String(e), shownName(p, ask.agent)));
  } finally {
    prompts.sending.delete(ask.id);
    render();
  }
}
