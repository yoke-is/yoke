// The sidebar's project status lights: every project's agents, read every
// LIGHT_MS while the window is visible, and its beads (blocked, needs-you and in-progress tasks), read on the
// first look and every BEADS_EVERY rounds (the chat view's own refresh only covers
// the project on screen).

import { call, render, state, statusWriter, swarmPreparing } from "./app";
import { statusLight, type Light, type LightFacts } from "./agentLogic";
import { askedBy, waitingAgentAsks } from "./components/agentAsks";
import { chat, loadBeadIds, writableAgents } from "./chat";
import { openAsksIn } from "./taskAsks";
import { leadAgents, readPrompts, tipAgents, waitingAgents, waitingNames } from "./agentPrompts";
import { isRemote, isRemoteAgent, isUnreachable, withoutAgents, type KitchenStatus, type Project, type UiError } from "./logic";
import { lastSeenRemote, remoteProblem } from "./remoteStatus";
import { askingToJoin, waitingToJoin } from "./room";
import { spelled } from "./spelledName";
import { isGuestIn, viewerIn } from "./role";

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
    questions: openAsksIn(p.id, chat.threads.get(p.id) ?? [], viewerIn(p.id), writableAgents(p)).length,
    inProgress: chat.inProgress.get(p.id),
  });
}

/** `p`'s light without its tasks, questions and agents' prompts, which the Inbox lists one by one: red
 *  for a blocked agent, someone waiting to join or a Mac that can't be reached. */
export function lightBesidesInbox(p: Project): Light | null {
  return lightFrom(p, [], {});
}

function lightFrom(p: Project, prompted: string[], work: Pick<LightFacts, "blockedTasks" | "blockedForYou" | "needsYou" | "questions" | "inProgress">): Light | null {
  const facts = {
    ...work,
    waiting: [...prompted, ...waitingToJoin(p).map((m) => spelled(m.name)), ...askingToJoin(p)],
    waitingAgents: waitingAgents(p),
    tipAgents: tipAgents(p),
    leadAgents: leadAgents(p),
    kitchen: withoutAgents(p) ? "" : p.kitchen.name,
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
 *  (`active_seconds`) and `limits` move often, but only the live view and Settings show them, on their own. */
export function shownStatus(p: Project): string {
  const st = state.status.get(p.id);
  const seen = remoteProblem(p, st) ? Math.floor((lastSeenRemote(p) ?? 0) / 60000) : null;
  return JSON.stringify([st, seen], (k, v) => (k === "active_seconds" || k === "limits" ? undefined : v));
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
          const st = await call<KitchenStatus | UiError>("kitchen_status", { id: p.id });
          timeouts.delete(p.id);
          publish(st);
          if ("agents" in st) void readPrompts(p, st);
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

/** Whether project `id`'s tasks are set up, for the Inbox: opening a project reads only its own. Once
 *  they are, it isn't asked again: on another Mac each look is a connection. */
async function readSetup(id: string) {
  const was = state.beads.get(id);
  if (was === true) return;
  const now = await call<boolean>("has_beads", { id }).catch((e: UiError) => e);
  // Read again meanwhile, as setting them up does: that answer is the newer one.
  if (state.beads.get(id) !== was || JSON.stringify(now) === JSON.stringify(was)) return;
  state.beads.set(id, now);
  render();
}

const beadsAsked = new Set<string>();

/** Read every listed project's beads, or only those not read yet. One whose swarm is still being
 *  prepared would be refused, so it is left for the draw that follows once the swarm is ready. */
function readBeads(onlyNew: boolean) {
  for (const p of state.projects) {
    if (p.on_mac || (state.role === "guest" && isRemoteAgent(p)) || (onlyNew && beadsAsked.has(p.id)) || swarmPreparing(p.id)) continue;
    beadsAsked.add(p.id);
    void loadBeadIds(p.id);
    // Another Mac's own chat has no row in the Inbox.
    if (!isGuestIn(p.id) && !isRemoteAgent(p)) void readSetup(p.id);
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
