// The sidebar's project status lights: every project's agents, read every
// LIGHT_MS while the window is visible, and its beads (blocked, needs-you and in-progress tasks), read on the
// first look and every BEADS_EVERY rounds (the chat view's own refresh only covers
// the project on screen).

import { call, render, state, statusWriter, swarmPreparing } from "./app";
import { blockReason, statusLight, stuckAgents, type Light, type LightFacts } from "./agentLogic";
import { askedBy, waitingAgentAsks } from "./components/agentAsks";
import { chat, loadBeadIds, writableAgents } from "./chat";
import { waitingOnYou } from "./thread";
import { leadAgents, readPrompts, tipAgents, waitingAgents, waitingNames } from "./agentPrompts";
import { isRemote, isRemoteAgent, isUnreachable, type KitchenStatus, type Project, type UiError } from "./logic";
import { lastSeenRemote, remoteProblem } from "./remoteStatus";
import { askingToJoin, joinersUnread, waitingToJoin } from "./room";
import { viewerIn } from "./role";
import type { AgentState } from "./logic";
import { eventKey, waitingAsks } from "./thread";

export const LIGHT_MS = 15000;
/** Beads change more slowly than agents and cost a `bd list` each: read them every fourth time. */
export const BEADS_EVERY = 4;

/** Projects whose read is still out: a hung host skips only its own next read. */
const reading = new Set<string>();

/** Timeouts in a row before a slow Mac counts as unreachable (about 45 s of background reads). */
const SLOW_LIMIT = 3;
const timeouts = new Map<string, number>();

/** Who waits in joined project `p` for this person's Approve before their own agent starts, in a window
 *  with no Inbox to list it: the card is in that project's chat, which may not be the one on screen. */
const askingMyAgents = (p: Project): string[] => (state.role === "guest" ? [...new Set(waitingAgentAsks(p).map(askedBy))] : []);

export function lightOf(p: Project): Light | null {
  if (p.on_mac) return null;
  return lightFrom(p, [...waitingNames(p), ...askingMyAgents(p)], {
    blockedTasks: chat.blocked.get(p.id) ?? 0,
    blockedForYou: [...(chat.beadNeedsYou.get(p.id) ?? [])].filter((id) => chat.beadColumns.get(p.id)?.get(id) === "blocked" && chat.beadMarks.get(p.id)?.get(id)?.epic === false).length,
    needsYou: chat.needsYou.get(p.id) ?? 0,
    questions: waitingOnYou(chat.threads.get(p.id) ?? [], viewerIn(p.id), writableAgents(p)),
    inProgress: chat.inProgress.get(p.id),
  });
}

/** `p`'s light without its tasks, questions and agents' prompts, which the Inbox lists one by one: red
 *  for a blocked agent, someone waiting to join or a Mac that can't be reached. */
export function lightBesidesInbox(p: Project): Light | null {
  return lightFrom(p, [], {});
}

/** Whether `p`'s Mac can't be reached: one slow answer is a wait, not that. */
const unreachable = (p: Project, st: ReturnType<typeof state.status.get>) => !!st && typeof st === "object" && "kind" in st && isUnreachable(st) && !(st.kind === "timeout" && (timeouts.get(p.id) ?? 0) < SLOW_LIMIT);

/** Each thing that makes `p`'s Inbox row red, one by one: its words only count them, so one agent's
 *  block would read as another's. `whole` for a joined project, whose row stands for its tasks,
 *  questions and prompts too. Each starts with the kind of fact it is. */
export function redFacts(p: Project, whole: boolean): string[] {
  const st = state.status.get(p.id);
  const answered = !!st && typeof st === "object" && "agents" in st;
  // At an optional tip, or with the lead: held, but not on the person.
  const elsewhere = new Set([...tipAgents(p), ...leadAgents(p)]);
  return [
    ...(answered ? stuckAgents(st.agents, new Set(waitingAgents(p))).filter((a) => !elsewhere.has(a.name)).map((a) => `agent ${a.name} ${blockOf(a)}`) : []),
    ...(unreachable(p, st) ? [`unreachable ${p.kitchen.host}`] : []),
    ...waitingToJoin(p).map((m) => `joining ${m.id}`),
    ...askingToJoin(p).map((x) => `asking ${x.member}`),
    ...(whole ? [
      ...waitingAgents(p).map((name) => `prompt ${name}`),
      ...[...(chat.beadNeedsYou.get(p.id) ?? [])].map((id) => `task ${id}`),
      ...waitingAsks(chat.threads.get(p.id) ?? [], viewerIn(p.id), writableAgents(p)).map((e) => `question ${eventKey(e)}`),
    ] : []),
  ];
}

/** One block told from the next: not the runtime's other fields, which can change while it lasts. */
function blockOf(a: Pick<AgentState, "blocked">): string {
  const b = a.blocked && typeof a.blocked === "object" ? (a.blocked as { id?: unknown; since?: unknown }) : {};
  return JSON.stringify([b.id ?? null, b.since ?? null, blockReason(a)]);
}

/** The kinds of `redFacts` not read as yet, or not readable now: one missing there may still hold. */
export function unreadFacts(p: Project, whole: boolean): Set<string> {
  const st = state.status.get(p.id);
  const answered = !!st && typeof st === "object" && "agents" in st;
  return new Set([
    ...(answered ? [] : ["agent"]),
    ...(answered || unreachable(p, st) ? [] : ["unreachable"]),
    ...joinersUnread(p),
    ...(whole && !chat.beadNeedsYou.has(p.id) ? ["task"] : []),
    // Which questions wait turns on which agents can be asked, too.
    ...(whole && !(answered && chat.threads.has(p.id)) ? ["question"] : []),
  ]);
}

function lightFrom(p: Project, prompted: string[], work: Pick<LightFacts, "blockedTasks" | "blockedForYou" | "needsYou" | "questions" | "inProgress">): Light | null {
  const facts = {
    ...work,
    waiting: [...prompted, ...waitingToJoin(p).map((m) => m.name), ...askingToJoin(p).map((x) => x.name)],
    waitingAgents: waitingAgents(p),
    tipAgents: tipAgents(p),
    leadAgents: leadAgents(p),
    kitchen: p.kitchen.name,
    sharedWith: sharers(p),
  };
  const st = state.status.get(p.id);
  if (!st || st === "loading" || ("kind" in st && !isUnreachable(st))) return statusLight(null, null, facts);
  // A lone slow answer is a wait (amber); only repeated timeouts mean the person must act.
  // What the person must act on that is already known stays red through the wait.
  if ("kind" in st && st.kind === "timeout" && (timeouts.get(p.id) ?? 0) < SLOW_LIMIT) {
    const known = statusLight(null, null, facts);
    return known?.color === "red" ? known : { color: "amber", why: `${p.kitchen.host} is slow to answer` };
  }
  if ("kind" in st) return statusLight(null, p.kitchen.host);
  return statusLight(st.agents, null, facts);
}

/** The other listed projects run by the same kitchen, by name. */
function sharers(p: Project): string[] {
  if (!p.kitchen.name) return [];
  const names = state.projects.filter((x) => x.id !== p.id && !isRemoteAgent(x) && x.kitchen.host === p.kitchen.host && x.kitchen.name === p.kitchen.name).map((x) => x.name);
  return [...new Set(names)];
}

/** What a project's status read changes on screen. A redraw rebuilds the whole window, which is
 *  slow on a long thread, so a read that changes none of this draws nothing. The ticket clock
 *  (`active_seconds`) moves on every read but only the live view shows it, from its own reads. */
export function shownStatus(p: Project): string {
  const st = state.status.get(p.id);
  const seen = remoteProblem(p, st) ? Math.floor((lastSeenRemote(p) ?? 0) / 60000) : null;
  return JSON.stringify([st, seen], (k, v) => (k === "active_seconds" ? undefined : v));
}

async function readAll() {
  await Promise.allSettled(
    state.projects
      .filter((p) => !p.on_mac && !reading.has(p.id))
      .map(async (p) => {
        reading.add(p.id);
        const before = shownStatus(p);
        const publish = statusWriter(p.id);
        try {
          const st = await call<KitchenStatus>("kitchen_status", { id: p.id });
          timeouts.delete(p.id);
          publish(st);
          void readPrompts(p, st);
        } catch (e) {
          if ((e as UiError).kind === "timeout") timeouts.set(p.id, (timeouts.get(p.id) ?? 0) + 1);
          else timeouts.delete(p.id);
          // Remote failures must replace stale activity, including a stopped swarm.
          const had = state.status.get(p.id);
          if (isRemote(p.kitchen.host) || !had || had === "loading" || "kind" in had || isUnreachable(e as UiError)) publish(e as UiError);
        } finally {
          reading.delete(p.id);
        }
        if (shownStatus(p) !== before) render();
      }),
  );
}

const beadsAsked = new Set<string>();

/** Read every listed project's beads, or only those not read yet. One whose swarm is still being
 *  prepared would be refused, so it is left for the draw that follows once the swarm is ready. */
function readBeads(onlyNew: boolean) {
  for (const p of state.projects) {
    if (p.on_mac || (state.role === "guest" && isRemoteAgent(p)) || (onlyNew && beadsAsked.has(p.id)) || swarmPreparing(p.id)) continue;
    beadsAsked.add(p.id);
    void loadBeadIds(p.id);
  }
}

/** Read now when a project has no reading yet (first load, a new project). */
export function ensureLights() {
  if (state.projects.some((p) => !p.on_mac && !state.status.has(p.id) && !reading.has(p.id))) void readAll();
  readBeads(true);
}

export function startLights() {
  let round = 0;
  window.setInterval(() => {
    if (document.hidden) return;
    void readAll();
    if (++round % BEADS_EVERY === 0) readBeads(false);
  }, LIGHT_MS);
}
