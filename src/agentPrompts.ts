// Agents stopped at a numbered choice on their screen, per project, read with
// each status light, and answering one from the thread.

import { call, inboxShown, render, state } from "./app";
import { used } from "./called";
import { agentName } from "./agentLogic";
import { agents } from "./agents";
import { answerFailed, answerPressed, forPerson, pressedTooLate, promptCandidates, withLead, type AgentPrompt, type PromptRead } from "./promptLogic";
import type { KitchenStatus, Project } from "./logic";
import { isGuestIn } from "./role";

export const prompts = {
  /** Each project's prompts, as last read. */
  open: new Map<string, AgentPrompt[]>(),
  /** Prompts whose answer is on its way, by id. */
  sending: new Set<string>(),
  /** What answering a project's last prompt said, when it wasn't simply pressed. */
  note: new Map<string, string>(),
  /** The kitchen names of the agents each project's note is about. */
  about: new Map<string, string[]>(),
  /** The projects whose note only says a press came too late. The chat and the Inbox keep that one as a
   *  detail of the agent's card, which shows what became of the question. */
  tooLate: new Set<string>(),
  /** The agent whose prompt a press just found gone, by project, and when. The note saying nothing
   *  was pressed stays until a read finds what that agent asks now, for `ANSWERED_MS` at most: a
   *  screen caught mid-redraw shows nothing yet. */
  late: new Map<string, { agent: string; at: number }>(),
  /** The answer last pressed in each project, for `ANSWERED_MS`: what the person sees it did. */
  pressed: new Map<string, { agent: string; text: string }>(),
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

/** Take `list` off the project's closed cards once they have stood for `CLOSED_MS`. */
function expireClosed(id: string, list: AgentPrompt[]) {
  setTimeout(() => {
    const now = prompts.closed.get(id) ?? [];
    const left = now.filter((x) => !list.includes(x));
    if (left.length === now.length) return;
    setClosed(id, left);
    render();
  }, CLOSED_MS);
}

/** Projects whose read is still out: a slow host skips its next read instead of stacking them. */
const reading = new Map<string, Promise<void>>();

function say(p: Project, agents: string[], text: string, tooLate: boolean) {
  if (tooLate) prompts.tooLate.add(p.id);
  else prompts.tooLate.delete(p.id);
  prompts.note.set(p.id, text);
  prompts.about.set(p.id, agents);
}

/** Read the prompts on the screens of `st`'s agents that may be at one. */
export async function readPrompts(p: Project, st: KitchenStatus) {
  if (isGuestIn(p.id) || reading.has(p.id)) return;
  const cooks = promptCandidates(st.agents);
  const mine = bump(p.id);
  let found: AgentPrompt[] = [];
  let unread: string[] = [];
  // One a lead was sent is looked for until it is over, though its agent has gone on: the app keeps it.
  if (cooks.length || prompts.open.get(p.id)?.some((x) => x.route)) {
    let over = () => {};
    reading.set(p.id, new Promise((r) => (over = r)));
    try {
      ({ prompts: found, unread } = await call<PromptRead>("agent_prompts", { id: p.id, cooks }));
    } catch {
      unread = cooks;
    } finally {
      reading.delete(p.id);
      over();
    }
  }
  if (seq.get(p.id) !== mine) return;
  const now = Date.now();
  const missed = prompts.late.get(p.id);
  const late = missed && now - missed.at <= ANSWERED_MS ? missed.agent : undefined;
  if (late === undefined || found.some((x) => x.agent === late)) prompts.late.delete(p.id);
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
  // One whose answer is on its way stays too, until the press says how it went, unless its agent
  // already asks something else.
  const asking = new Set(found.filter((x) => !x.optional).map((x) => x.agent));
  const waits = (x: AgentPrompt) => prompts.sending.has(x.id) && !asking.has(x.agent);
  const kept = was.filter((x) => !x.optional && (unread.includes(x.agent) || waits(x)));
  // Real asks that left the screen with no answer pressed here: answered in the terminal, or
  // the agent went on. An answer sent from here takes its card off before this read.
  const gone = was.filter((x) => !x.optional && !kept.includes(x) && !prompts.sending.has(x.id) && !found.some((f) => f.id === x.id));
  // One read that misses an ask may have caught a redraw: it stays up until the next read misses it
  // too, unless that agent's one screen already asks something else.
  const closed = gone.filter((x) => prompts.missed.has(x.id) || asking.has(x.agent));
  for (const x of found) prompts.missed.delete(x.id);
  for (const x of closed) prompts.missed.delete(x.id);
  for (const x of gone) if (!closed.includes(x)) prompts.missed.add(x.id);
  found = [...found, ...kept, ...gone.filter((x) => !closed.includes(x))];
  // An agent's next question takes the place of its last one, so the cards below stay below it.
  // One the lead had was never shown here, so its end isn't either, and it has no place until it is.
  const before = [...(prompts.closed.get(p.id) ?? []), ...closed.filter(forPerson)];
  for (const x of found) {
    if (withLead(x) || prompts.order.has(x.id)) continue;
    const last = [...before, ...was.filter((w) => prompts.sending.has(w.id))].find((b) => b.agent === x.agent);
    prompts.order.set(x.id, (last && prompts.order.get(last.id)) ?? ++firstSeen);
  }
  if (found.length) prompts.open.set(p.id, found);
  else prompts.open.delete(p.id);
  // A miss counts only toward the next read of a prompt still shown, in any project.
  const shown = new Set([...prompts.open.values()].flat().map((x) => x.id));
  for (const id of [...prompts.missed]) if (!shown.has(id)) prompts.missed.delete(id);
  if (ids(was) !== ids(found)) {
    // What the last answer said was about prompts that have moved on,
    // unless it says nothing was pressed and that agent's next question isn't read yet.
    if (late === undefined) prompts.note.delete(p.id);
    // One the lead has takes no closed card's place: the person doesn't see it.
    const open = new Set(found.filter((x) => !withLead(x)).map((x) => x.agent));
    setClosed(p.id, before.filter((x) => !open.has(x.agent)));
    if (closed.length) expireClosed(p.id, closed);
    render();
  }
  const placed = new Set([...prompts.open.values(), ...prompts.closed.values()].flat().map((x) => x.id));
  for (const id of [...prompts.order.keys()]) if (!placed.has(id)) prompts.order.delete(id);
}

/** Read a project's prompts now, after any read still out. */
export async function rereadPrompts(p: Project) {
  await reading.get(p.id);
  const st = state.status.get(p.id);
  if (st && typeof st === "object" && "agents" in st) await readPrompts(p, st);
}

/** Read again each project that shows a prompt, so one answered elsewhere soon leaves its card. */
export function rereadOpen() {
  for (const p of state.projects) if (prompts.open.has(p.id) && !reading.has(p.id)) void rereadPrompts(p);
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

/** Take `ask` off the project's open prompts: whether it was still there. */
function takeOff(id: string, ask: AgentPrompt): boolean {
  const was = prompts.open.get(id) ?? [];
  const left = was.filter((x) => x.id !== ask.id);
  if (left.length) prompts.open.set(id, left);
  else prompts.open.delete(id);
  return left.length < was.length;
}

/** Press option `n` (1-based) of `ask`, if that same prompt is still on screen. */
export async function answerPrompt(p: Project, ask: AgentPrompt, n: number) {
  if (prompts.sending.has(ask.id)) return;
  prompts.sending.add(ask.id);
  const inInbox = inboxShown();
  bump(p.id);
  prompts.note.delete(p.id);
  prompts.pressed.delete(p.id);
  prompts.late.delete(p.id);
  render();
  let late = false;
  try {
    const r = await call<"pressed" | "gone">("agent_answer", { id: p.id, cook: ask.agent, ask: ask.id, option: n });
    bump(p.id);
    if (r === "pressed") {
      if (inInbox) used("inbox_item_answered");
      prompts.answered.set(ask.id, { at: Date.now(), project: p.id, agent: ask.agent });
      const done = { agent: ask.agent, text: answerPressed(shownName(p, ask.agent), ask.options?.[n - 1] ?? String(n)) };
      prompts.pressed.set(p.id, done);
      setTimeout(() => {
        if (prompts.pressed.get(p.id) !== done) return;
        prompts.pressed.delete(p.id);
        render();
      }, ANSWERED_MS);
    }
    late = r === "gone";
    if (late) say(p, [ask.agent], pressedTooLate(shownName(p, ask.agent)), true);
    if (!late) takeOff(p.id, ask);
  } catch (e) {
    bump(p.id);
    const err = e as { kind?: string; message?: string };
    const name = shownName(p, ask.agent);
    const why = answerFailed(err?.kind, err?.message ?? String(e), name);
    late = why === pressedTooLate(name);
    say(p, [ask.agent], why, late);
  } finally {
    prompts.sending.delete(ask.id);
    if (late) {
      prompts.late.set(p.id, { agent: ask.agent, at: Date.now() });
      // It closes where it stands: the cards below don't move, and the note keeps a place in the Inbox.
      if (takeOff(p.id, ask) && !ask.optional) {
        setClosed(p.id, [...(prompts.closed.get(p.id) ?? []), ask]);
        expireClosed(p.id, [ask]);
      }
    }
    render();
    // Whatever that agent's screen asks now takes the old card's place at once.
    if (late) void rereadPrompts(p);
  }
}
