// Chat state and actions: each project's thread, sending, and polling for replies.

import { urgentTasksRead } from "./urgent";
import { onlyThroughRead } from "./messageReads";
import { noteBlockStarts } from "./blockedFor";
import { call, refreshProject, render, state, type GuestView } from "./app";
import { noteTaskNews, tellArci } from "./arciTell";
import { pruneAsks } from "./mergeAskStore";
import { beadsRead, beadsReadAt } from "./beadsReads";
import { Arrival, SOON } from "./renderSoon";
import type { AgentRequestState } from "./agentRequestLogic";
import { agentActionError, requestActions } from "./agentRequestLogic";
import { threadPostError } from "./agentThreadLogic";
import { inBrackets, isKitchenText, kitchenPlain } from "./kitchenWords";
import { isUnreachable, logLeftOut, plainWords, refusedWhilePreparing, type Project, type UiError } from "./logic";
import { workOf } from "./workStateLogic";
import { sizeOf, beadMark, citedMessages, columnOf, lightCounts, needsYou, readBeadsAnswer, type Bead, type BeadMark, type BeadsAnswer, type Column } from "./boardLogic";
import { ONE_READING } from "./readingLogic";
import { claimOrder, claimsOf } from "./agentLogic";
import { eventLine, runBotExchange, type BotEvent, type BotSettings } from "./bots";
import { conciergeUp, continueHelp, GREETING, HELP, isBareHelp } from "./help";
import { openReport } from "./components/reportProblem";
import { bringIntoView, noteThread } from "./attention";
import { inlineImages } from "./chatImages";
import { newMessageId } from "./messageIdLogic";
import { hasCompactMemoryId, withMemoryKeys } from "./memoryIdLogic";
import type { SavedMemory } from "./memoryLogic";
import { agents } from "./agents";
import { conciergeName, cooksOf } from "./agentLogic";
import { steerRefusal } from "./steerLogic";
import { callOwner, isGuestIn, joinedIn, onServer, ownProjects, roleIn, viewerIn } from "./role";
import { ALL_AGENTS } from "./groupMentionLogic";
import { asShown, HOST, answeredCook, authoredMentions, mentionKey, eventKey, leadingMention, mergePolled, recipientMentions, saysSomething, takePolled, type Held, type Polled, roomConversationKeys, NO_BOTS, route, routes, routeOf, isBotRoute, turns, waitingSince, type Author, type ChatEvent, type Routes, type SwarmTarget, type Target, type Turn } from "./thread";
import { forgetList, keepList } from "./beadLists";
import { dropTaskAsks, noteNeeds } from "./taskAsks";
import { decodeReply } from "./replyLogic";
import { tookFrontText, tookHandoffs, type FrontText } from "./frontLine";
import { listen } from "@tauri-apps/api/event";
import { channelName, currentChannel, haveChannels, limitedChannel, placeArrivals, placeSent, sendingIn } from "./components/channelsPanel";
import { GENERAL, channelAgent } from "./channelsLogic";
import { sentAttachments } from "./attachLogic";
import type { OwnerAgentMention } from "./ownerAgentsLogic";
import { spelled } from "./spelledName";

/** A message on its way, as the chat shows it until the thread has it. `id` is the id it is sent
 *  under, or its group's when it goes to several agents. */
export interface Sending { id: string; at: number; text: string; context?: string; channel: string }

export const chat = {
  /** Each project's thread. A change always sets a new array, never edits one in place:
   *  the chat keeps drawn turns while the array is the same (chatView.ts). */
  threads: onlyThroughRead<string, ChatEvent[]>(),
  agentRequests: new Map<string, AgentRequestState[]>(),
  /** Why a thread or message couldn't be checked on the last poll, by project or message id. */
  pollError: new Map<string, string>(),
  /** The host's unanswered messages Yoke still asks about on its own, by project id; no entry until
   *  the project's first reply poll says. */
  stillAsking: new Map<string, ReadonlySet<string>>(),
  /** Those of `stillAsking` that wait for their agent's prompt to be answered. */
  atPrompt: new Map<string, ReadonlySet<string>>(),
  /** Those of `stillAsking` that their agent is at work on, so Yoke isn't asking now. */
  atWork: new Map<string, ReadonlySet<string>>(),
  /** Why a project's agent activity couldn't be read, until a read works, by project id. */
  activityError: new Map<string, string>(),
  sendError: new Map<string, string>(),
  /** The host's messages on their way: pressed Send, and not yet taken by the agent's swarm. */
  sending: new Map<string, Sending[]>(),
  bots: NO_BOTS as BotSettings,
  /** Bot exchanges still listening for replies, by message id. */
  live: new Set<string>(),
  /** Told of each new answer marked as room conversation, with its project's id. */
  onRoomConversation: null as ((project: string) => void) | null,
  /** Each project's bead ids, so replies can show them as chips. */
  beadIds: new Map<string, Set<string>>(),
  /** A reply verdict waits for its read; failure leaves absence unknown until a retry succeeds. */
  beadReadPending: new Set<string>(),
  /** By project, each message with a reply newer than the last read of the tasks, and its newest
   *  reply: whether it was filed isn't known yet. */
  beadsUnread: new Map<string, Map<string, ChatEvent>>(),
  /** Each project's beads' columns, for a chip's status dot. */
  beadColumns: new Map<string, Map<string, Column>>(),
  /** Each project's chat messages that its beads cite, with the citing beads' ids; no entry until
   *  the project's task list has been read. */
  filedFor: new Map<string, Map<string, string[]>>(),
  /** Each project's assignees and the bead each has, for an agent's task pill: one in progress, else a blocked one (`claimsOf`). */
  beadClaims: new Map<string, Map<string, string>>(),
  /** Each project's beads' Responsible owners (bd assignee), for an ask's work state. */
  beadOwners: new Map<string, Map<string, string>>(),
  /** Each project's cited messages with the tasks their work is: a filed task itself, a filed
   *  epic's tasks (and the epic, when it has none or is held itself), for an ask's work state. */
  workFor: new Map<string, Map<string, string[]>>(),
  /** How many tasks each project's board shows as blocked, for the Board icon's badge. */
  blocked: new Map<string, number>(),
  /** Each project's open beads labelled needs-you, and its in-progress tasks, for its status light. */
  needsYou: new Map<string, number>(),
  /** Each project's open beads labelled needs-you or one-reading, for an agent's mark. */
  beadNeedsYou: new Map<string, Set<string>>(),
  /** Each project's open beads labelled one-reading: agents are held off them. */
  beadHeld: new Map<string, Set<string>>(),
  /** Each project's bead priorities, for its pills' chiclets. */
  beadPriority: new Map<string, Map<string, number | null>>(),
  /** Each project's saved size codes, for its pills. */
  beadSizes: new Map<string, Map<string, string>>(),
  /** Each project's bead marks (a task's dot, an epic's icon), for its pills. */
  beadMarks: new Map<string, Map<string, BeadMark>>(),
  inProgress: new Map<string, number>(),
  /** Who this Mac's person is; `viewerIn` in role.ts says who they are in a given thread. */
  viewer: HOST as Author,
};

const POLL_MS = 4000;
/** How often an idle project's thread is checked for posted messages. */
const OUTBOX_MS = 15_000;
/** The backend stops polling for an answer after a day; so does this. */
const POLL_FOR_MS = 24 * 60 * 60 * 1000;
const STATUS_MS = 20_000;
const polling = new Set<string>();
/** Each thread's backend copy as of the cursor its last poll returned. */
const held = new Map<string, Held>();

/** Who sent message `id` in the project's thread, when a person did: a message or a steer. Lines
 *  to Plow agents don't count: the Concierge's own handoffs are recorded the same way. Null when
 *  it isn't there. */
export function messageAuthor(projectId: string, id: string): { name: string; host: boolean; id?: string } | null {
  const e = chat.threads.get(projectId)?.find((x) => x.id === id);
  if (!e || (e.type !== "sent" && e.type !== "steered")) return null;
  const author = e.author ?? HOST;
  if (author.role === "notice") return null;
  return { name: author.name, host: author.role === "host", ...(author.id ? { id: author.id } : {}) };
}

/** Each project's latest backend copy of its thread, before lines only shown are merged in. */
const savedCopies = new Map<string, ChatEvent[]>();

/** A project's thread as the backend saved it, in the order it saved it; undefined until read.
 *  Unlike the thread on screen it holds no line that was only shown, and nothing is merged into it. */
export function savedThread(id: string): readonly ChatEvent[] | undefined {
  return savedCopies.get(id);
}

/** A redraw this long freezes the window (clicks and scrolling wait), so it goes into Yoke's log. */
export const SLOW_DRAW_MS = 1000;
let slowDrawLogged = -Infinity;
/** Log a redraw of `ms` milliseconds when it was slow, with how many events the thread on screen
 *  holds and never their words; at most once a minute, so a busy Mac doesn't fill the log.
 *  `building`: how much of it went by before the window's parts were put on the page. A view that
 *  is already there, as the chat is, updates itself in that time.
 *  `hidden`: nobody could see the window, which macOS then slows down. */
export function noteDraw(ms: number, events: number, building: number, hidden: boolean, now = Date.now()) {
  if (ms < SLOW_DRAW_MS || now - slowDrawLogged < 60_000) return;
  slowDrawLogged = now;
  void call("log_ui", { line: `slow redraw: ${Math.round(ms)} ms, ${events} events in the thread on screen, ${Math.round(building)} ms building it, window ${hidden ? "hidden" : "showing"}` }).catch(() => {});
}

export function threadTurns(projectId: string): Turn[] {
  return turns(chat.threads.get(projectId) ?? []);
}

export async function loadBots() {
  try {
    const bots = (await call<{ bots: BotSettings }>("get_settings")).bots;
    if (JSON.stringify(bots) === JSON.stringify(chat.bots)) return;
    chat.bots = bots;
    render();
  } catch {
    /* no bots then; @grok points at Settings */
  }
}

/** Load the project's bead ids once, when it's first shown. */
export function ensureBeadIds(projectId: string) {
  if (chat.beadIds.has(projectId) || loadingBeads.has(projectId)) return;
  // Marked before loading: a failure isn't retried on every select (a poll
  // with new replies tries again).
  chat.beadIds.set(projectId, new Set());
  void loadBeadIds(projectId);
}

const loadingBeads = new Set<string>();

/** Asked for while a load ran (which may predate a new bead): load once more after. */
const beadsAgain = new Set<string>();

/** Projects whose thread grew soon after a read of their tasks for the same reason, which are read
 *  once more when POLL_MS has passed since that one: lines can be saved many times a second, and each
 *  read runs bd. */
const beadsDue = new Set<string>();
const grewAt = new Map<string, number>();

/** A thread grew by `lines`, which may name tasks filed since the last look. */
function readBeadsAfterGrowth(id: string, lines: ChatEvent[]) {
  const replies = lines.filter((e) => e.type === "reply");
  if (replies.length) chat.beadsUnread.set(id, new Map([...(chat.beadsUnread.get(id) ?? []), ...replies.map((e) => [e.id, e] as const)]));
  if (beadsDue.has(id)) return;
  const wait = (grewAt.get(id) ?? -Infinity) + POLL_MS - Date.now();
  const read = () => {
    beadsDue.delete(id);
    grewAt.set(id, Date.now());
    void loadBeadIds(id);
  };
  if (wait <= 0) return read();
  beadsDue.add(id);
  setTimeout(read, wait);
}

/** Each project's last list from bd and its version, so an unchanged one isn't sent again. */
const heldBeads = new Map<string, { version: string | null; beads: Bead[] }>();

/** A bead's title from the project's last task list; undefined until it's read. */
export function beadTitle(projectId: string, id: string): string | undefined {
  return heldBeads.get(projectId)?.beads.find((b) => b.id === id)?.title;
}

// An in-flight read of the old tracker must never repopulate the new Board.
const trackerRevision = new Map<string, number>();
export function resetTracker(p: Project) {
  trackerRevision.set(p.id, (trackerRevision.get(p.id) ?? 0) + 1);
  heldBeads.delete(p.id);
  forgetList(p);
  noted.delete(p.id);
  noteBeads(p.id, []);
  noted.delete(p.id);
  dropTaskAsks(p.id);
  // Which asks the new tracker's tasks cite, and who has which, isn't known until it is read.
  chat.filedFor.delete(p.id);
  chat.beadClaims.delete(p.id);
  void loadBeadIds(p.id);
}

/** A task's priority as the project's Board last read it: null for none, undefined when not read. */
export function beadPriority(projectId: string, id: string): number | null | undefined {
  return heldBeads.get(projectId)?.beads.find((b) => b.id === id)?.priority;
}

export async function loadBeadIds(projectId: string, needsVerdict = false) {
  if (state.projects.some((p) => p.id === projectId && p.on_mac)) return;
  if (needsVerdict) chat.beadReadPending.add(projectId);
  if (loadingBeads.has(projectId)) {
    beadsAgain.add(projectId);
    return;
  }
  loadingBeads.add(projectId);
  const revision = trackerRevision.get(projectId);
  const unread = [...(chat.beadsUnread.get(projectId) ?? [])];
  try {
    const known = heldBeads.get(projectId)?.version ?? null;
    const read = beadsRead();
    const came = await call<BeadsAnswer>("beads_list", { id: projectId, known: known ?? "" });
    const answer = readBeadsAnswer(came, known);
    if (revision !== trackerRevision.get(projectId)) return;
    noteBlockStarts(projectId, came);
    const beads = answer.beads ?? heldBeads.get(projectId)?.beads;
    if (!beads) throw new Error("The task list came back without its tasks.");
    heldBeads.set(projectId, { version: answer.version, beads });
    // The Board opens from this list instead of waiting on bd again (a guest's is the host's).
    const where = isGuestIn(projectId) ? undefined : state.projects.find((p) => p.id === projectId);
    if (where) keepList(where, beads);
    const changed = noteBeads(projectId, beads, read);
    if (where) urgentTasksRead(projectId);
    // Only this read can settle a reply's verdict; a queued successor may be fresher.
    const verdictReady = !beadsAgain.has(projectId) && chat.beadReadPending.delete(projectId);
    // Those whose newest reply came before the read; one that came during it waits for the next.
    const still = chat.beadsUnread.get(projectId);
    const settled = unread.filter(([message, reply]) => still?.get(message) === reply && still.delete(message));
    // A verdict is drawn beside its reply, in this project's chat alone.
    if (changed || verdictReady || settled.length) render(changed ? SOON : new Arrival(projectId));
  } catch (e) {
    if (revision !== trackerRevision.get(projectId)) return;
    heldBeads.delete(projectId);
    noted.delete(projectId);
    const where = state.projects.find((p) => p.id === projectId);
    // bd only slow or out of reach: what it last listed is still the Board's best start.
    const transient = !!e && typeof e === "object" && "kind" in e && isUnreachable(e as UiError);
    if (where && !transient) forgetList(where);
    // No beads (yet): replies show plain ids. What a bead is doing now (counts, columns,
    // needs-you, marks, priorities, who has which task) can't be read again, so pills and marks
    // go plain rather than show it stale. Which ids are beads and which asks they cite stay as
    // last read: dropping them would turn every filed ask into "Not filed yet".
    let had = forgetLightFacts(projectId);
    for (const m of [chat.beadClaims, chat.beadOwners, chat.beadColumns, chat.beadNeedsYou, chat.beadHeld, chat.beadMarks, chat.beadPriority, chat.beadSizes]) had = m.delete(projectId) || had;
    if (had) render();
  } finally {
    loadingBeads.delete(projectId);
    if (beadsAgain.delete(projectId)) void loadBeadIds(projectId);
  }
}

/** Take a fresh list of the project's beads; true if anything the chat shows of them changed
 *  (which ids are beads, their columns, the counts its status light reads, who has which
 *  task, which messages they cite). */
export function noteBeads(projectId: string, beads: Bead[], read = beadsRead()): boolean {
  // A list whose read started before the newest one taken is older than it: it tells nothing.
  if (read < (newestRead.get(projectId) ?? 0)) return false;
  newestRead.set(projectId, read);
  const needs = new Set(beads.filter(needsYou).map((b) => b.id));
  const began = beadsReadAt(read);
  const asksChanged = began !== undefined && noteNeeds(projectId, needs, beads.map((b) => b.id), began);
  // The very list read last time (an unchanged poll hands it back): nothing else to do.
  if (noted.get(projectId) === beads) return asksChanged;
  const before = noted.get(projectId);
  noted.set(projectId, beads);
  noteTaskNews(projectId, beads);
  pruneAsks(projectId, beads);
  if (before) void tellArci(projectId, before, beads, (id) => messageAuthor(projectId, id));
  const byId = new Map(beads.map((b) => [b.id, b]));
  const columns = new Map(beads.map((b) => [b.id, columnOf(b, byId)]));
  const counts = lightCounts(beads);
  const filed = citedMessages(beads);
  const old = chat.beadColumns.get(projectId);
  const oldFiled = chat.filedFor.get(projectId);
  const claims = claimsOf(beads);
  const oldClaims = chat.beadClaims.get(projectId);
  // Its column can't tell: a task waiting on another is in Blocked before its own status says so.
  const stuck = (list: readonly Bead[] = []) => list.filter((b) => b.assignee && b.status === "blocked").map((b) => b.id).sort().join();
  // A blank assignee is nobody, as on the Board.
  const owners = new Map(beads.flatMap((b) => (b.assignee?.trim() ? [[b.id, b.assignee.trim()] as const] : [])));
  const oldOwners = chat.beadOwners.get(projectId);
  const work = workOf(beads, filed, columns);
  const oldWork = chat.workFor.get(projectId);
  const oldNeeds = chat.beadNeedsYou.get(projectId);
  const held = new Set(beads.filter((b) => b.status !== "closed" && b.labels.includes(ONE_READING)).map((b) => b.id));
  const oldHeld = chat.beadHeld.get(projectId);
  const priority = new Map(beads.map((b) => [b.id, b.priority ?? null]));
  const oldPriority = chat.beadPriority.get(projectId);
  const sizes = new Map(beads.flatMap(b => { const size = sizeOf(b); return size ? [[b.id, size.code] as const] : []; }));
  const oldSizes = chat.beadSizes.get(projectId);
  const marks = new Map(beads.map((b) => [b.id, beadMark(b, beads, byId)]));
  const oldMarks = chat.beadMarks.get(projectId);
  const same =
    !lightFactsChange(projectId, counts) &&
    old?.size === columns.size &&
    [...columns].every(([id, c]) => old.get(id) === c) &&
    oldFiled?.size === filed.size &&
    [...filed].every(([m, ids]) => oldFiled.get(m)?.join() === ids.join()) &&
    oldClaims?.size === claims.size &&
    [...claims].every(([who, id]) => oldClaims.get(who) === id) &&
    claimOrder(oldClaims) === claimOrder(claims) &&
    stuck(before) === stuck(beads) &&
    oldOwners?.size === owners.size &&
    [...owners].every(([id, who]) => oldOwners.get(id) === who) &&
    oldWork?.size === work.size &&
    [...work].every(([m, ids]) => oldWork.get(m)?.join() === ids.join()) &&
    oldNeeds?.size === needs.size &&
    [...needs].every((id) => oldNeeds.has(id)) &&
    oldHeld?.size === held.size &&
    [...held].every((id) => oldHeld.has(id)) &&
    oldSizes?.size === sizes.size &&
    [...sizes].every(([id, size]) => oldSizes.get(id) === size) &&
    oldPriority?.size === priority.size &&
    [...priority].every(([id, p]) => oldPriority.get(id) === p) &&
    oldMarks?.size === marks.size &&
    [...marks].every(([id, m]) => JSON.stringify(oldMarks.get(id)) === JSON.stringify(m));
  chat.beadIds.set(projectId, new Set(byId.keys()));
  chat.beadColumns.set(projectId, columns);
  chat.filedFor.set(projectId, filed);
  chat.beadClaims.set(projectId, claims);
  chat.beadOwners.set(projectId, owners);
  chat.workFor.set(projectId, work);
  chat.beadNeedsYou.set(projectId, needs);
  chat.beadHeld.set(projectId, held);
  chat.beadPriority.set(projectId, priority);
  chat.beadSizes.set(projectId, sizes);
  chat.beadMarks.set(projectId, marks);
  chat.blocked.set(projectId, counts.blocked);
  chat.needsYou.set(projectId, counts.needsYou);
  chat.inProgress.set(projectId, counts.inProgress);
  return !same || asksChanged;
}

/** The list each project's facts were last taken from. */
const noted = new Map<string, Bead[]>();
/** That list: empty until one is read. */
export const notedBeads = (projectId: string): readonly Bead[] => noted.get(projectId) ?? [];
/** Whether bd itself says bead `id` is blocked, as a claim in `beadClaims` may be. */
export const isBlockedBead = (projectId: string, id: string) => notedBeads(projectId).find((b) => b.id === id)?.status === "blocked";
/** Project id → the number of the newest task-list read `noteBeads` took (see beadsRead). */
const newestRead = new Map<string, number>();

/** Drop the counts the project's status light reads; true if there were any. */
function forgetLightFacts(projectId: string): boolean {
  let had = false;
  for (const m of [chat.blocked, chat.needsYou, chat.inProgress]) had = m.delete(projectId) || had;
  return had;
}

/** Whether these counts differ from what the project's status light last read. */
export function lightFactsChange(projectId: string, c: { blocked: number; needsYou: number; inProgress: number }): boolean {
  return chat.blocked.get(projectId) !== c.blocked || chat.needsYou.get(projectId) !== c.needsYou || chat.inProgress.get(projectId) !== c.inProgress;
}

const COULDNT_LOAD = "couldn't load this thread: ";
const loadingThreads = new Set<string>();

/** Read each project's thread once. `early`: some of them, before every Mac's agents are checked; the
 *  rest of what a load reads waits for the call with them all. */
export async function loadThreads(projects: Project[], early = false) {
  if (!early) {
    void loadBots();
    if (state.selected) ensureBeadIds(state.selected);
  }
  await Promise.all(
    projects
      .filter((p) => !p.on_mac && !chat.threads.has(p.id) && !loadingThreads.has(p.id))
      .map(async (p) => {
        loadingThreads.add(p.id);
        haveChannels(p.id);
        try {
          // With its cursor, so the first poll reads only what came after it, not the whole
          // thread again; a joined room's thread (and an older backend) comes without one.
          const got = await call<ChatEvent[] | Polled>("chat_history", { id: p.id, cursor: true });
          const events = Array.isArray(got) ? got : got.events;
          if (!Array.isArray(got)) tookHandoffs(p.id, got.handoffs);
          if (!Array.isArray(got) && typeof got.cursor === "number") held.set(p.id, { cursor: got.cursor, events });
          baseline(p.id, events);
          savedCopies.set(p.id, events);
          chat.threads.set(p.id, events);
          noteThread(p.id, events, viewerIn(p.id));
          if (events.some(e => e.type === "agent_chat" && e.request_hash)) void poll(p.id);
          if (savedEarly.delete(p.id)) void readSaved(p.id);
        } catch (e) {
          chat.sendError.set(p.id, COULDNT_LOAD + (e as UiError).message);
        } finally {
          loadingThreads.delete(p.id);
        }
      }),
  );
  render(SOON);
}

let agentGroups: (p: Project) => readonly string[] = () => ALL_AGENTS;
/** How to find the group handles that reach every agent in a project, leaving out one a person
 *  answers to: the chat, which knows the project's people, says when it loads. */
export function agentGroupsFrom(f: (p: Project) => readonly string[]) {
  agentGroups = f;
}

let ownerAgents: (p: Project) => readonly OwnerAgentMention[] = () => [];
/** How to find the Owners' own agents a message in a project can go to, by @name: the chat, which
 *  knows every other name there, says when it loads. */
export function ownerAgentsFrom(f: (p: Project) => readonly OwnerAgentMention[]) {
  ownerAgents = f;
}

/** The Owner's own agent a message goes to, alone: the one it starts by naming or, from the host,
 *  the only one it @-mentions anywhere. Beside another agent's name it is only spoken of. */
export function ownerAgentFor(p: Project, recipientText: string): OwnerAgentMention | undefined {
  const owned = new Map(ownerAgents(p).map((m) => [mentionKey(m.handle), m]));
  if (!owned.size) return undefined;
  const lead = owned.get(mentionKey(leadingMention(recipientText)?.[1] ?? ""));
  if (lead || isGuestIn(p.id)) return lead;
  const others = new Set([...recipientMentions(p, ownProjects(), projectCooks).map((m) => m.handle), ...agentGroups(p), ...Object.keys(chat.bots.aliases), "help"].map(mentionKey));
  const named = authoredMentions(recipientText, (k) => owned.has(k) || others.has(k));
  if (named.some((k) => others.has(k))) return undefined;
  const hits = new Set(named.flatMap((k) => owned.get(k) ?? []));
  return hits.size === 1 ? [...hits][0] : undefined;
}

/** The most characters a message to an Owner's own agent can have (`MAX_ASK` in src-tauri/src/dm.rs). */
const MAX_OWNER_ASK = 20_000;

/** Why the message can't go to Owner's agent `to`, which gets words alone on another Mac. */
function ownerAgentRefusal(p: Project, to: OwnerAgentMention, text: string, recipientText: string, context: string | undefined, sketches: string[], inChannel: SaidIn): string | null {
  const at = `@${to.handle}`;
  if (!saysSomething(recipientText.replace(leadingMention(recipientText)?.[0] ?? "", ""))) return `Say something after ${at}.`;
  if (limitedChannel(p.id, saidIn(p, inChannel))) return `${at} runs on ${spelled(to.owned.owner) || "its person"}'s Mac, and this channel holds only some of the project's own agents. Write to it in another channel.`;
  if (context) return `${at} takes a message of its own, not a reply or a quote. Write to it in the channel without the quote.`;
  if (sketches.length || sentAttachments(text) || /!\[[^\]]*\]\(data:/.test(text)) return `${at} runs on another Mac and takes words only. Remove what's attached.`;
  // Characters as the host's app counts them, which refuses it only after a guest's box has let it go.
  if (text.length > MAX_OWNER_ASK && [...text].length > MAX_OWNER_ASK) return `That's too long for ${at}, which takes ${MAX_OWNER_ASK.toLocaleString("en-US")} characters at most. Shorten it and send it again.`;
  return null;
}

/** Send to an Owner's own agent. Its person's Yoke runs it or waits for their Approve, and every
 *  step comes back to the thread. */
async function sendToOwnerAgent(p: Project, to: OwnerAgentMention, text: string, inChannel: SaidIn): Promise<boolean> {
  chat.sendError.delete(p.id);
  const channel = channelFor(p, inChannel);
  try {
    await call("owner_agent_ask", { id: p.id, member: to.owned.member, agent: to.owned.name, text, ...(channel ? { channel } : {}) });
  } catch (e) {
    chat.sendError.set(p.id, (e as UiError)?.message || "That didn't go through. Try again.");
    render();
    return false;
  }
  // It went: what follows only shows it sooner than the next look would.
  if (isGuestIn(p.id)) await readJoined(p.id);
  else await poll(p.id).catch(() => {});
  render();
  return true;
}

/** Who `text` goes to from `p`'s thread. In a project this Mac joined that is one of its agents or
 *  its Concierge: this Mac's other projects and Plow chats aren't in it. */
const routeIn = (p: Project, text: string) =>
  isGuestIn(p.id) ? route(text, p, [p], NO_BOTS, projectCooks(p)) : route(text, p, ownProjects(), chat.bots, projectCooks(p));

/** Whether the host's message goes on with Help (sent as `continueHelp` words it) rather than to
 *  whoever it names: it leads with @help, or continues an open Help conversation and @-mentions
 *  no one. */
function goesToHelp(p: Project, text: string, recipientText: string, groups: readonly string[], inChannel: SaidIn): boolean {
  if (leadingMention(recipientText)?.[1].toLowerCase() === "help") return true;
  // Help is the Concierge's, whom a channel of chosen agents doesn't hold.
  if (limitedChannel(p.id, saidIn(p, inChannel))) return false;
  if (continueHelp(text, threadTurns(p.id)) === text) return false;
  const recipients = new Set([...recipientMentions(p, ownProjects(), projectCooks).map(({ handle }) => mentionKey(handle)), ...groups]);
  return !authoredMentions(recipientText, (k) => recipients.has(k)).some((k) => recipients.has(k));
}

/** The chosen Reply in `context` as it bears on who gets the message: none for one to an agent's own
 *  line, which goes where any message would. */
const routing = (context: string | undefined) => (decodeReply(context)?.source.startsWith("agent_chat|") ? undefined : context);

/** Who the host's message goes to, past Help: whoever it @-mentions, else the agent it speaks to by
 *  name or answers, else the Concierge. `context` carries a chosen Reply. Said in a channel that
 *  holds only some agents (`inChannel`), one of them takes the Concierge's place. */
function hostTargets(p: Project, text: string, recipientText: string, context: string | undefined, groups: readonly string[], inChannel: SaidIn, inThread: boolean, fresh = false): Routes {
  const reply = decodeReply(context);
  let answering = fresh ? undefined : answeredCook(threadTurns(p.id), p.id, viewerIn(p.id), reply, Date.now(), inThread);
  const only = limitedChannel(p.id, saidIn(p, inChannel));
  // Where the Concierge is, it answers what follows a researcher's words, a chosen Reply too.
  if (!only && projectCooks(p).some((c) => c.researcher && c.name === answering)) answering = undefined;
  // A chosen Reply to what the Concierge or an agent said goes to them, or is refused; never to another agent.
  const toThem = !!reply && !reply.source.startsWith("message|");
  if (only && !toThem) answering = channelAgent(only.agents, projectCooks(p), answering)?.name;
  // Where the Concierge isn't, a researcher is spoken to like any other agent.
  const cooks = only ? (q: Project) => projectCooks(q).map(({ name, label }) => ({ name, label })) : projectCooks;
  const targets = routes(recipientText, p, ownProjects(), chat.bots, cooks, groups, answering);
  if (!isBotRoute(targets)) return targets;
  // Plow keeps its leading-alias rule on the actual outgoing message, including attached text, so
  // that message decides between the bot and the swarm.
  return routeOf(routeIn(p, text));
}

/** Who an invited person's message goes to, and its words (as `continueHelp` has them when it goes
 *  on with Help): the agent it starts by naming, else the Concierge. Said in a channel that holds
 *  only some agents (`inChannel`), one of them takes the Concierge's place, as for the host. */
function guestTarget(p: Project, text: string, recipientText: string, context: string | undefined, help: boolean, inChannel: SaidIn, inThread: boolean, fresh = false): { target: Target; text: string } {
  const only = leadingMention(recipientText)?.[1].toLowerCase() !== "help" ? limitedChannel(p.id, saidIn(p, inChannel)) : null;
  if (help && !only) text = continueHelp(text, threadTurns(p.id));
  const target = routeIn(p, text);
  if (!only || target.kind !== "kitchen") return { target, text };
  const concierge = new Set(recipientMentions(p, [p]).map(({ handle }) => mentionKey(handle)));
  if (authoredMentions(recipientText, (k) => concierge.has(k)).some((k) => concierge.has(k))) return { target, text };
  const reply = decodeReply(context);
  const answered = fresh ? undefined : answeredCook(threadTurns(p.id), p.id, viewerIn(p.id), reply, Date.now(), inThread);
  const cooks = projectCooks(p);
  const toThem = !!reply && !reply.source.startsWith("message|");
  const cook = toThem ? cooks.find((c) => c.name === answered) : channelAgent(only.agents, cooks, answered);
  return { target: cook ? { kind: "cook", project: p.id, cook: cook.name, label: cook.label, body: text } : target, text };
}

/** The agent the composer writes to in the Concierge's place, in a channel that holds only some. */
export function composerAgent(p: Project): { name: string; label: string } | undefined {
  const only = limitedChannel(p.id);
  return only ? channelAgent(only.agents, projectCooks(p)) : undefined;
}

/** What the host's message to `cook` says once its leading @`cook` is taken off, as the agent gets it. */
function bodyFor(text: string, cook: string): string {
  const leading = leadingMention(text);
  return leading?.[1].toLowerCase() === cook.toLowerCase() ? text.slice(leading[0].length) : text;
}

/** Whether `context` quotes a researcher's findings on what `p`'s Concierge handed it. */
export function answersFindings(p: Project, context: string | undefined): boolean {
  const source = decodeReply(context)?.source;
  return !!source && (chat.threads.get(p.id) ?? []).some((e) => e.type === "reply" && !!e.from && source === `reply|${e.id}|${e.file}`);
}

/** Whether `context` quotes what one of `p`'s agents, not its Concierge, answered or found. */
export function answersAgent(p: Project, context: string | undefined): boolean {
  const reply = decodeReply(context);
  return !!reply?.source.startsWith("reply|") && (!!threadTurns(p.id).find((t) => t.id === reply.id)?.cook || answersFindings(p, context));
}

/** `p`'s Concierge by name, where the channel on screen reaches it. */
const conciergeHere = (p: Project): string[] => (onServer(p.id) || limitedChannel(p.id) ? [] : [conciergeName(p)]);

/**
 * Who a draft in `p`'s composer would reach if sent now, by the labels the thread will show, when
 * that isn't `p`'s Concierge alone (named too when an invited person's words answer an agent, or
 * anyone's a researcher's findings, and go to the Concierge instead): worked out as `sendMessage` does, from the same `text` (the
 * message as it will go, references and attachments included), `recipientText` (the words typed)
 * and `context` (a chosen Reply, or what a message written `inThread` answers there). Empty for the Concierge, Help, or a Plow bot.
 */
export function draftRecipients(p: Project, text: string, context?: string, recipientText = text, inThread = false): string[] {
  if (!saysSomething(text) || isBareHelp(text)) return [];
  const owned = ownerAgentFor(p, recipientText);
  // A bare @name, or one said where it can't go, is refused on send, so it reaches no one.
  if (owned) return ownerAgentRefusal(p, owned, text, recipientText, context, [], true) ? [] : [owned.label];
  if (isGuestIn(p.id)) {
    const { target: g } = guestTarget(p, text, recipientText, routing(context), true, true, inThread);
    // A bare @name is refused on send, so it reaches no one.
    if (g.kind === "cook") return saysSomething(g.body) ? [g.label] : [];
    // Nor does one to the Concierge from a channel that doesn't hold it.
    return g.kind === "kitchen" && answersAgent(p, context) ? conciergeHere(p) : [];
  }
  const groups = agentGroups(p);
  if (goesToHelp(p, text, recipientText, groups, true)) return [];
  const targets = hostTargets(p, text, recipientText, routing(context), groups, true, inThread);
  if (isBotRoute(targets)) return [];
  const sent = hostRecipients(text, targets);
  if ("bare" in sent) return [];
  const recipients = sent.to;
  const [only] = recipients;
  if (recipients.length === 1 && only.kind === "kitchen" && only.project === p.id) return answersFindings(p, context) ? conciergeHere(p) : [];
  return recipients.map((t) => t.label);
}

/** Exactly who of the swarm the host's message to `targets` is delivered to, in mention order:
 *  every Concierge and agent it names, less a front-desk agent whose Concierge is also asked.
 *  A bare @agent (`bare`, that agent) is refused, so it reaches no one. `sendMessage` sends to
 *  this list and the composer's line names it, so a send-side rule added here holds for both. */
function hostRecipients(text: string, targets: SwarmTarget[]): { to: SwarmTarget[] } | { bare: string } {
  const to = withoutFrontDesks(targets);
  const [only] = to;
  return to.length === 1 && only.kind === "cook" && !saysSomething(bodyFor(text, only.cook)) ? { bare: only.cook } : { to };
}

/**
 * Send in `p`'s thread, to whoever the text @-mentions (default: p's chief of
 * staff). `context` (a selection's block) goes ahead of the text. With `help` false, an open Help
 * conversation doesn't take the text. The composer passes its authored text before adding pasted
 * material and other context, so only the mentions the person wrote choose recipients. `sketches`:
 * the ids of the sketches attached, which the host's Library keeps once the message is sent.
 * `inChannel`: the channel it was said in (`true` for the one on screen), where it goes, and in a
 * channel holding only some agents to one of them when it names no one. A request from outside the
 * chat (`false`) stays the Concierge's, in General, which every agent is in. `inThread`: written in a
 * thread, so it stays with whoever `context`'s message was sent to. `fresh`: it starts something new,
 * so it answers no agent's question.
 */
export async function sendMessage(p: Project, text: string, context?: string, help = true, recipientText = text, sketches: string[] = [], inChannel: SaidIn = false, messageId?: string, inThread = false, fresh = false): Promise<boolean> {
  if (help && isBareHelp(text)) return startHelp(p);
  // Now, before anything is waited for: the chat can show another channel by then.
  inChannel = saidIn(p, inChannel);
  // `messageId` names a send to one recipient, so a retry of the same press reuses it.
  const send = (to: string, words: string, cook?: string, attached: string[] = []) => sendTo(p, to, words, context, cook, false, attached, false, inChannel, messageId);
  const owned = ownerAgentFor(p, recipientText);
  if (owned) {
    const why = ownerAgentRefusal(p, owned, text, recipientText, context, sketches, inChannel);
    if (!why) return sendToOwnerAgent(p, owned, text, inChannel);
    chat.sendError.set(p.id, why);
    render();
    return false;
  }
  if (isGuestIn(p.id)) {
    const { target: g, text: words } = guestTarget(p, text, recipientText, routing(context), help, inChannel, inThread, fresh);
    if (g.kind !== "cook") return send(p.id, words);
    if (saysSomething(g.body)) return send(p.id, words, g.cook);
    chat.sendError.set(p.id, `Say something after @${g.cook}.`);
    render();
    return false;
  }
  const helpText = help ? continueHelp(text, threadTurns(p.id)) : text;
  const groups = agentGroups(p);
  if (help && goesToHelp(p, text, recipientText, groups, inChannel)) return send(p.id, helpText, undefined, sketches);
  const select = () => hostTargets(p, text, recipientText, routing(context), groups, inChannel, inThread, fresh);
  let targets = select();
  if (isBotRoute(targets) && targets[0].kind === "setup") {
    // Maybe set up a moment ago: check Settings again before saying it isn't.
    await loadBots();
    targets = select();
  }
  if (isBotRoute(targets)) {
    const [t] = targets;
    chat.sendError.delete(p.id);
    if (t.kind === "setup") chat.sendError.set(p.id, `@${t.alias} isn't set up yet. Add its Plow chat with Add agents in the Agents panel.`);
    else if (!t.body) chat.sendError.set(p.id, `Say something after @${t.alias}.`);
    // Its lines are kept in General, for everyone in the project.
    else if (inChannel !== GENERAL) chat.sendError.set(p.id, `@${t.alias} answers in General, where everyone in the project reads it. To ask it, choose General first; this was written for ${channelName(p.id, inChannel)}.`);
    else if (context) chat.sendError.set(p.id, `A selection goes to a Concierge, not @${t.alias}. Ask @${t.alias} from the chat.`);
    else return sendBot(p, t.alias, t.body, text);
    render();
    return false;
  }
  const sent = hostRecipients(text, targets);
  if ("bare" in sent) {
    chat.sendError.set(p.id, `Say something after @${sent.bare}.`);
    render();
    return false;
  }
  if (sent.to.length > 1) return sendGroup(p, sent.to, text, context, sketches, inChannel);
  // Never empty: routes() names someone, and withoutFrontDesks drops a desk agent only beside its Concierge.
  const [r] = sent.to;
  return send(r.project, text, r.kind === "cook" ? r.cook : undefined, sketches);
}

/**
 * Steer: type the words after a leading @cook into that cook's live session now, so it takes
 * them into the work under way, rather than queueing them as a ticket behind it. The host, or an Owner guest through the host's app.
 */
export async function steerMessage(p: Project, text: string, context?: string): Promise<boolean> {
  const why = steerRefusal(roleIn(p.id), routeIn(p, text), context, joinedIn(p.id)?.access);
  if (typeof why === "string") {
    chat.sendError.set(p.id, callOwner(why, p.id));
    render();
    return false;
  }
  return sendTo(p, why.project, why.body.trim(), undefined, why.cook, true);
}

/** How long a first press of Interrupt stays asked: a later second press may be about other work. */
export const INTERRUPT_ASK_MS = 15_000;
/** Interrupt controls by the turn that offers them: asked at a time and awaiting the second press, or pressing. */
const interrupting = new Map<string, number | "pressing">();
export function interruptState(key: string, now = Date.now()): "confirm" | "pressing" | undefined {
  const s = interrupting.get(key);
  if (s === "pressing") return s;
  return s !== undefined && now - s < INTERRUPT_ASK_MS ? "confirm" : undefined;
}

/** The first press of Interrupt only asks: Escape can't be taken back. */
export function askInterrupt(key: string, ask: boolean) {
  if (interrupting.get(key) === "pressing") return;
  for (const [k, s] of interrupting) if (s !== "pressing" && !interruptState(k)) interrupting.delete(k);
  if (ask) {
    interrupting.set(key, Date.now());
    // Just after it runs out, so the ask shows as the plain button again, not a confirm that only asks.
    setTimeout(render, INTERRUPT_ASK_MS + 50);
  } else interrupting.delete(key);
  render();
}

/** Read `to`'s status again until `cook` isn't busy, which "Tell it to go on" waits for: Kitchen hears
 *  that Escape ended a turn a moment after the press. Gives up after a few, as it may be on other work. */
async function readUntilIdle(to: string, cook: string) {
  for (let i = 0; i < 5; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1000));
    await refreshProject(to, false);
    const st = state.status.get(to);
    if (!st || st === "loading" || "kind" in st || st.agents.find((a) => a.name === cook)?.state !== "busy") return;
  }
}

/** Press Escape on `cook` in project `to`'s swarm, ending its current turn; recorded in `p`'s thread. Host only.
 *  A second press that comes after the ask went stale asks again instead. */
export async function interruptCook(p: Project, to: string, cook: string, key: string): Promise<void> {
  const asked = interruptState(key);
  if (asked === "pressing") return;
  if (asked !== "confirm") return askInterrupt(key, true);
  interrupting.set(key, "pressing");
  chat.sendError.delete(p.id);
  render();
  try {
    const e = await call<ChatEvent>("chat_interrupt", { id: p.id, to, cook });
    showSaved(p.id, e);
    void readUntilIdle(to, cook);
  } catch (e) {
    chat.sendError.set(p.id, (e as UiError).message);
  } finally {
    interrupting.delete(key);
  }
  render();
}

/** Show line `e`, which a command just saved, unless a read of the thread already brought it. */
function showSaved(id: string, e: ChatEvent) {
  const current = chat.threads.get(id) ?? [];
  if (!current.some((item) => eventKey(item) === eventKey(e))) chat.threads.set(id, [...current, e]);
}

/** What "Tell it to go on" steers into an interrupted agent. */
export const GO_ON = "Go on with what you were doing.";

const goingOn = new Set<string>();

/** The way back from an interrupt: steer the agent to carry on where it stopped. One at a time per agent. */
export async function goOn(p: Project, to: string, cook: string): Promise<boolean> {
  const key = `${to}/${cook}`;
  if (goingOn.has(key)) return false;
  goingOn.add(key);
  try {
    return await sendTo(p, to, GO_ON, undefined, cook, true);
  } finally {
    goingOn.delete(key);
  }
}

/**
 * "@help" in `p`'s thread, as the user, and Help's greeting. With no Concierge to answer (a fresh install,
 * a guest, a kitchen that's down), the "Report a problem" dialog opens instead. Both lines are in General,
 * which the chat then shows at the greeting, whatever channel or thread it was asked from.
 */
export async function startHelp(p: Project | undefined): Promise<boolean> {
  if (!p || !conciergeUp(p, roleIn(p.id), state.status.get(p.id))) return (openReport(), true);
  const id = newMessageId();
  if (!(await record(p, { type: "bot", id, at: Date.now(), alias: "help", role: "me", from: "me", text: "@help" }))) return false;
  const saved = await record(p, helpLine(id, GREETING));
  if (state.selected === p.id && state.mode.kind === "view" && state.view === "chat") bringIntoView(p.id, `${id}#0`);
  return saved;
}

/** A line from Help in turn `id`. */
export const helpLine = (id: string, text: string): ChatEvent => ({ type: "bot", id, at: Date.now(), alias: "help", role: "bot", from: HELP, text });

/**
 * Save a bot line and show it. The human's own line shows only once saved (the
 * composer gets its text back otherwise); the bot's lines show regardless,
 * since they can't be asked for again.
 */
export async function record(p: Project, e: ChatEvent): Promise<boolean> {
  let saved = true;
  try {
    await call("chat_record", { id: p.id, event: e });
  } catch (err) {
    saved = false;
    chat.sendError.set(p.id, `couldn't save to the thread; what's shown stays until Yoke quits: ${(err as UiError).message}`);
  }
  const mine = e.type === "bot" && e.role === "me";
  if (saved) showSaved(p.id, e);
  else if (!mine) chat.threads.set(p.id, [...(chat.threads.get(p.id) ?? []), e]);
  noteThread(p.id, chat.threads.get(p.id) ?? [], viewerIn(p.id));
  render();
  return saved;
}

/** Put the viewer's `emoji` on the message at reply source `target`, or take it back (`on` false).
 *  Only recorded in the thread: no one is sent anything. Null when saved, else why not. */
export async function react(p: Project, target: string, emoji: string, on: boolean): Promise<string | null> {
  try {
    const e = await call<ChatEvent>("chat_react", { id: p.id, target, emoji, on });
    showSaved(p.id, e);
    render();
    return null;
  } catch (err) {
    return `Couldn't save your reaction: ${plainWords(call, err, { from: "Yoke", failed: "something went wrong." })}`;
  }
}

/** Send to a Plow-chat bot and record the exchange in `p`'s thread as it happens. */
async function sendBot(p: Project, alias: string, body: string, text: string): Promise<boolean> {
  const id = newMessageId();
  const line = (role: "me" | "bot" | "note", from: string, t: string): ChatEvent => ({ type: "bot", id, at: Date.now(), alias, role, from, text: t });
  if (!(await record(p, line("me", "me", text)))) return false;
  chat.live.add(id);
  render();
  const onEvent = (e: BotEvent) => {
    if (e.kind === "reply") {
      chat.live.delete(id);
      void record(p, line("bot", e.from, e.message.body));
      // A reply can name a newly filed display alias; confirm it against bd once.
      void loadBeadIds(p.id, true);
    } else if (!(e.kind === "sent" && !e.sent.outcome_unknown) && !(e.kind === "gave_up" && e.replies > 0)) {
      // Only lines worth keeping: a plain "sent" is the waiting indicator, and
      // "stopped listening" after replies says nothing new.
      void record(p, line("note", "", eventLine(e)));
    }
  };
  const deps = { call, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), now: Date.now };
  void runBotExchange(alias, body, deps, onEvent).finally(() => {
    chat.live.delete(id);
    render();
  });
  return true;
}

/** A ticket to the project's own Concierge, whatever the text @-mentions, in General: it comes
 *  from a Board task or a switch, not a channel. An `unwatched` one is
 *  Yoke's own setup message for a switch the host turned: a paused Concierge leaves no "Not
 *  picked up" note for it in Needs your answer, and it waits in the Concierge's queue. */
export function tellConcierge(p: Project, text: string, unwatched = false): Promise<boolean> {
  return sendTo(p, p.id, text, undefined, "sous", false, [], unwatched, false);
}

const cancelling = new Set<string>();

/** Whether message `id` is being cancelled right now. */
export const isCancelling = (id: string) => cancelling.has(id);

/** Cancel the human's unanswered message `t`: its Concierge is told to drop it. */
export async function cancelMessage(p: Project, t: { id: string }) {
  if (cancelling.has(t.id)) return;
  cancelling.add(t.id);
  render();
  chat.sendError.delete(p.id);
  try {
    replaceThread(p.id, await call<ChatEvent[]>("chat_cancel", { id: p.id, message: t.id }));
  } catch (e) {
    chat.sendError.set(p.id, `couldn't cancel: ${(e as UiError).message}`);
  } finally {
    cancelling.delete(t.id);
  }
  render();
}

/** Delete the human's message drawn for `group` before any agent replied: each send is
 *  cancelled and the message is gone from this Mac's thread. A moved project's server is asked to
 *  delete it too, and the thread says when it may still be there. */
export async function deleteMessage(p: Project, group: readonly Turn[]) {
  const first = group[0];
  if (!first || group.some((t) => cancelling.has(t.id))) return;
  for (const t of group) cancelling.add(t.id);
  render();
  chat.sendError.delete(p.id);
  try {
    replaceThread(p.id, await call<ChatEvent[]>("chat_cancel", { id: p.id, message: first.id, delete: true }));
  } catch (e) {
    chat.sendError.set(p.id, `couldn't delete: ${(e as UiError).message}`);
  } finally {
    for (const t of group) cancelling.delete(t.id);
  }
  render();
}

/** Change the words of the human's message `id`: its agents are told, and it shows as edited. Null
 *  once it is done, or why it wasn't. */
export async function editMessage(p: Project, id: string, words: string): Promise<string | null> {
  try {
    replaceThread(p.id, await call<ChatEvent[]>("chat_edit", { id: p.id, message: id, text: words }));
  } catch (e) {
    return `Couldn't save it: ${(e as UiError).message}`;
  }
  render();
  return null;
}

/** How often the window says the edit box is still open; the host's app lets go 3 minutes after the last. */
export const EDIT_HOLD_MS = 20_000;

/** The agents held still while the human edits a message (`edit_pause.rs`). */
export interface EditPause {
  /** Hold them, saying who is held each time that is known. */
  start: (held: (names: string[]) => void) => void;
  /** Tell them to go on. */
  end: () => Promise<void>;
}

/** The agents at work on the human's message `id`, to hold while they edit it. */
export function pauseForEdit(p: Project, id: string): EditPause {
  let timer: ReturnType<typeof setInterval> | undefined;
  let asked: Promise<void> = Promise.resolve();
  let ended = false;
  return {
    start(held) {
      // One at a time, so the last one is known to be over before they are told to go on.
      const ask = () => void (asked = asked.then(async () => {
        if (ended) return;
        try {
          const names = await call<string[]>("chat_edit_pause", { id: p.id, message: id });
          if (!ended) held(names ?? []);
        } catch { /* Nobody is held, or still is from before: the edit goes on without it. */ }
      }));
      ask();
      timer = setInterval(ask, EDIT_HOLD_MS);
    },
    async end() {
      if (ended) return;
      ended = true;
      clearInterval(timer);
      await asked;
      // One that fails is made good by the host's app once the hold runs out.
      await call("chat_edit_resume", { id: p.id, message: id }).catch(() => {});
    },
  };
}

interface AgentSnapshot extends Polled { agent_requests?: AgentRequestState[]; still_asking?: string[]; at_prompt?: string[]; at_work?: string[] }
const agentActions = new Set<string>();
export const agentRequestBusy = (project: string, id: string) => agentActions.has(`${project}/${id}`);

/** The server rechecks state and persists an intent before touching the recipient. */
export async function agentRequestAction(p: Project, id: string, action: "cancel" | "resend", confirm = false): Promise<string | null> {
  const request = chat.agentRequests.get(p.id)?.find(r => r.id === id);
  const key = `${p.id}/${id}`;
  if (!request || !requestActions(request, roleIn(p.id) === "host")[action] || agentActions.has(key)) return null;
  if (action === "resend" && !confirm) return null;
  agentActions.add(key);
  render();
  try {
    // Like a poll, the answer carries only the lines recorded after the cursor sent.
    const sent = held.get(p.id);
    const snapshot = await call<AgentSnapshot>("chat_agent_action", {id:p.id,message:id,action,confirm,...(sent ? {since: sent.cursor} : {})});
    chat.agentRequests.set(p.id, isGuestIn(p.id) ? [] : snapshot.agent_requests ?? []);
    const took = takePolled(held.get(p.id), sent, snapshot, chat.threads.get(p.id));
    if (took.held) held.set(p.id, took.held);
    else held.delete(p.id);
    if (took.copy) {
      tookBackendCopy(p.id, took.copy);
      const thread = mergePolled(took.copy, chat.threads.get(p.id) ?? []).thread;
      chat.threads.set(p.id, thread);
      noteThread(p.id, thread, viewerIn(p.id));
    }
    return null;
  } catch (error) {
    await poll(p.id);
    return callOwner(agentActionError(error), p.id);
  } finally {
    agentActions.delete(key);
    render();
  }
}

/** The host posts `text` into the project's agent thread; null once it went, else why it didn't. */
export async function agentThreadPost(project: string, text: string): Promise<{ why: string; went: boolean } | null> {
  try {
    const sent = held.get(project);
    const snapshot = await call<AgentSnapshot>("agent_thread_post", { id: project, text, ...(sent ? { since: sent.cursor } : {}) });
    const took = takePolled(held.get(project), sent, snapshot, chat.threads.get(project));
    if (took.held) held.set(project, took.held);
    else held.delete(project);
    if (took.copy) {
      tookBackendCopy(project, took.copy);
      const thread = mergePolled(took.copy, chat.threads.get(project) ?? []).thread;
      chat.threads.set(project, thread);
      noteThread(project, thread, viewerIn(project));
    }
    return null;
  } catch (error) {
    await poll(project);
    return threadPostError(error);
  } finally {
    render();
  }
}

/** Messages being asked again now, by id. */
const askingAgain = new Set<string>();
export const isAskingAgain = (id: string) => askingAgain.has(id);

/** Ask again for an answer to the host's message `t`. The core reminds its agent while it still has
 *  the message, and sends the words again only when it doesn't, so no second copy waits; either
 *  way the message's own line says it was asked again, and its wait starts over. */
export async function askAgain(p: Project, t: Turn) {
  if (askingAgain.has(t.id)) return;
  askingAgain.add(t.id);
  chat.sendError.delete(p.id);
  render();
  try {
    const [text, context] = await Promise.all([inlineImages(p.id, t.text), t.context === undefined ? undefined : inlineImages(p.id, t.context)]);
    const e = await call<ChatEvent>("chat_ask_again", { id: p.id, message: t.id, text, ...(context ? { context } : {}) });
    showSaved(p.id, e);
  } catch (e) {
    chat.sendError.set(p.id, `couldn't ask again: ${(e as UiError).message}`);
  } finally {
    askingAgain.delete(t.id);
    render();
  }
}

/** `p`'s cooks as its agents panel lists them (not the Concierge), for @-mentions. */
export function projectCooks(p: Project) {
  return cooksOf(state.status.get(p.id), agents.aliases[p.id]);
}

/** The agents the person can write to in `p`: a message starting with one's name goes to it. */
export const writableAgents = (p: Project): Set<string> => new Set(projectCooks(p).map((c) => c.name));

/** `text` with the compact ids of `p`'s saved memories spelled as their keys, so an agent can
 *  look them up; unchanged when the memories can't be read. */
async function withSavedKeys(p: Project, text: string): Promise<string> {
  if (!hasCompactMemoryId(text)) return text;
  try {
    const saved = await call<SavedMemory[]>("memories_list", { id: p.id });
    return withMemoryKeys(text, p.id, saved.map((m) => m.key));
  } catch {
    return text;
  }
}

/** Without a project's front-desk agent when its Concierge is also asked: the message reaches the
 *  desk once, through the Concierge. */
function withoutFrontDesks<T extends Target>(targets: T[]): T[] {
  const kitchens = new Set(targets.flatMap(t => (t.kind === "kitchen" ? [t.project] : [])));
  return targets.filter(t => t.kind !== "cook" || !kitchens.has(t.project) || agents.frontDesks[t.project] !== t.cook);
}

/** Shows the host's message in the chat now: handing it to an agent's swarm can take many seconds.
 *  Returns what takes it away again, once the thread has it or it didn't go. */
function showSending(p: Project, m: Sending): () => void {
  if (isGuestIn(p.id)) return () => {};
  chat.sending.set(p.id, [...(chat.sending.get(p.id) ?? []), m]);
  try {
    render();
  } catch (e) {
    // The message still goes: only showing it early failed.
    console.error("message box redraw before a send", e);
  }
  return () => {
    const left = (chat.sending.get(p.id) ?? []).filter((x) => x !== m);
    if (left.length) chat.sending.set(p.id, left);
    else chat.sending.delete(p.id);
  };
}

/** `p`'s messages still on their way: a poll can bring one into the thread before its send answers. */
export function stillSending(p: Project): Sending[] {
  const sending = chat.sending.get(p.id) ?? [];
  if (!sending.length) return sending;
  const latest = (chat.threads.get(p.id) ?? []).slice(-200);
  return sending.filter((m) => !latest.some((e) => e.type === "sent" && (e.id === m.id || e.group_id === m.id)));
}

async function sendGroup(p: Project, recipients: SwarmTarget[], text: string, context: string | undefined, sketches: string[], inChannel: SaidIn): Promise<boolean> {
  chat.sendError.delete(p.id);
  const channel = channelFor(p, inChannel);
  const groupId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const pressed = Date.now();
  // Each one's id is made now, so its wait counts the sends that go before it.
  const sends = recipients.map((recipient) => ({ recipient, id: newMessageId(pressed) }));
  const taken = showSending(p, { id: groupId, at: pressed, text, context, channel: channel ?? GENERAL });
  const message = await withSavedKeys(p, text);
  const failures: string[] = [];
  // Record the sends in mention order. Each has its own ticket and awaits its own reply.
  for (const { recipient, id } of sends) {
    const cook = recipient.kind === "cook" ? recipient.cook : undefined;
    try {
      await deliver(p, recipient.project, message, { context, cook, groupId, sketches, channel, message: id, taken });
    } catch (error) {
      const reason = (error as UiError | null)?.message;
      failures.push(`Couldn't send to ${recipient.label}${reason ? `: ${reason}` : "."}`);
    }
  }
  taken();
  if (failures.length) {
    chat.sendError.set(p.id, failures.join("\n"));
    render();
  }
  // A partially delivered draft has been sent. Restoring it would invite duplicate tickets.
  return failures.length < recipients.length;
}

/** Where a send was said: `true` in the channel on screen, a channel's id in that channel, `false`
 *  outside the chat (a Deploy or Board button), which is General. */
type SaidIn = boolean | string;
const saidIn = (p: Project, inChannel: SaidIn): string => (inChannel === true ? currentChannel(p.id) : inChannel || GENERAL);

/** The channel a send goes in, taken when the person presses Send; undefined for General. */
function channelFor(p: Project, inChannel: SaidIn): string | undefined {
  const c = saidIn(p, inChannel);
  if (c === GENERAL) return undefined;
  sendingIn(p.id, c);
  return c;
}

async function deliver(p: Project, to: string, text: string, options: { context?: string; cook?: string; steer?: boolean; groupId?: string; sketches?: string[]; unwatched?: boolean; channel?: string; message?: string; taken?: () => void }) {
  const { context, cook, steer, groupId, sketches, unwatched, channel, message, taken } = options;
  const e = await call<ChatEvent | null>("chat_send", { id: p.id, to, text, ...(context ? { context } : {}), ...(cook ? { cook } : {}), ...(steer ? { steer } : {}), ...(groupId ? { groupId } : {}), ...(sketches?.length ? { sketches } : {}), ...(unwatched ? { unwatched } : {}), ...(channel ? { channel } : {}), ...(message ? { message } : {}) });
  if (e && channel) placeSent(p.id, e.id, channel);
  // A guest's message waits in the room's outbox until the host has it.
  if (e) {
    // A poll may already have read the delivery before its command returned.
    const current = chat.threads.get(p.id) ?? [];
    if (!current.some((item) => item.type === e.type && item.id === e.id)) chat.threads.set(p.id, [...current, e]);
  } else {
    const joined = await call<GuestView | null>("guest_view", { id: p.id });
    if (joined?.room === p.id) state.joined = state.joined.map((v) => (v.room === p.id ? joined : v));
  }
  // Before the redraw, so the message is never shown twice.
  taken?.();
  render();
  // A busy lead's line says where the message waits, from a status read made after it was sent.
  if (to !== p.id || !isGuestIn(p.id)) refreshProject(to);
}

/** Send to the project's lead (its Concierge) always: an @-name in the words or the agent the chat
 *  last asked doesn't route it elsewhere. Said from an Inbox card, not in the channel the chat
 *  happens to show: in `channel`, the one its question was asked in, or General. */
export function sendToLead(p: Project, text: string, context?: string, channel: string | false = false): Promise<boolean> {
  return sendTo(p, p.id, text, context, undefined, false, [], false, channel);
}

async function sendTo(p: Project, to: string, text: string, context?: string, cook?: string, steer = false, sketches: string[] = [], unwatched = false, inChannel: SaidIn = true, message?: string): Promise<boolean> {
  chat.sendError.delete(p.id);
  const channel = channelFor(p, inChannel);
  // Without an id of its own, the thread's copy couldn't be told from this one.
  const taken = message ? showSending(p, { id: message, at: Date.now(), text, context, channel: channel ?? GENERAL }) : undefined;
  try {
    await deliver(p, to, await withSavedKeys(p, text), { context, cook, steer, sketches, unwatched, channel, message, taken });
    return true;
  } catch (e) {
    taken?.();
    chat.sendError.set(p.id, (e as UiError).message);
    render();
    return false;
  }
}

/** Marked answers already seen, by thread: kept apart from the shown thread, which a late,
 *  older snapshot can roll back. */
const roomCounted = new Map<string, Set<string>>();

/** Take a backend snapshot as a thread's history, if none was taken yet. */
function baseline(id: string, events: ChatEvent[]) {
  if (roomCounted.has(id)) return;
  roomCounted.set(id, roomConversationKeys(events, viewerIn(id)));
  if (chat.sendError.get(id)?.startsWith(COULDNT_LOAD)) chat.sendError.delete(id);
}

/** Keep a backend copy of `id`'s thread as the saved one, and count what's new in it. True when
 *  the saved copy changed, which the inbox reads even if the thread on screen didn't grow. */
function tookBackendCopy(id: string, events: ChatEvent[]): boolean {
  const was = savedCopies.get(id);
  savedCopies.set(id, events);
  countRoomConversations(id, events);
  // By key: each answer is parsed afresh, so the same line is never the same object twice.
  return !was || was.length !== events.length || (events.length > 0 && eventKey(was[was.length - 1]) !== eventKey(events[events.length - 1]));
}

/** Tell `onRoomConversation` of each marked answer new in `events`. The thread's first backend
 *  snapshot is history, never counted: what it shows before then may be only local lines. */
function countRoomConversations(id: string, events: ChatEvent[]) {
  const seen = roomCounted.get(id);
  if (!seen) return baseline(id, events);
  for (const key of roomConversationKeys(events, viewerIn(id))) {
    if (seen.has(key)) continue;
    seen.add(key);
    chat.onRoomConversation?.(id);
  }
}

/** Show the backend's copy of a thread, counting the room-conversation answers new in it. */
export function replaceThread(id: string, events: ChatEvent[]) {
  // No cursor came with it: the next poll reads the whole thread again.
  held.delete(id);
  const copy = asShown(events, chat.threads.get(id) ?? []);
  tookBackendCopy(id, copy);
  chat.threads.set(id, copy);
  noteThread(id, copy, viewerIn(id));
}

/** Read a joined project's channels again, after its messages: a message that came since the last
 *  read would show in General until the next one. */
export async function readJoined(id: string) {
  const joined = await call<GuestView | null>("guest_view", { id }).catch(() => null);
  if (joined?.room === id) state.joined = state.joined.map((v) => (v.room === id ? joined : v));
}

/** Drop a project's thread once this Mac has left it: joined again, it is read afresh. */
export function forgetThread(id: string) {
  for (const m of [chat.threads, savedCopies, held, roomCounted]) m.delete(id);
}

/** What a read that sent `sent`'s cursor brought, with the cursor it moves to held. */
function takeLines(id: string, sent: Held | undefined, got: Polled) {
  const took = takePolled(held.get(id), sent, got, chat.threads.get(id));
  if (took.held) held.set(id, took.held);
  else held.delete(id);
  return took;
}

/** Show the backend's copy of a thread. True when there is something new to draw. */
function showCopy(id: string, events: ChatEvent[]): boolean {
  const savedChanged = tookBackendCopy(id, events);
  // Lines recorded (or unsavable) while the read ran aren't in its snapshot: keep them.
  const before = new Set(chat.threads.get(id));
  const { thread, grew } = mergePolled(events, chat.threads.get(id) ?? []);
  placeSending(id, thread);
  chat.threads.set(id, thread);
  noteThread(id, thread, viewerIn(id));
  if (grew) readBeadsAfterGrowth(id, thread.filter((e) => !before.has(e)));
  // The inbox reads the saved copy, so it changing is reason to redraw even when the screen's didn't.
  return grew || savedChanged;
}

/** A message of the host's that a read brings before its send answers goes in the channel it was
 *  said in: until the answer, it would show in General. */
function placeSending(id: string, thread: ChatEvent[]) {
  const said = (chat.sending.get(id) ?? []).filter((m) => m.channel !== GENERAL);
  if (!said.length) return;
  for (const e of thread.slice(-200)) {
    const m = e.type === "sent" && said.find((x) => x.id === e.id || x.id === e.group_id);
    if (m) placeSent(id, e.id, m.channel);
  }
}

const readingSaved = new Set<string>();
/** Threads that lines were saved to while they were being read, or before they were first read. */
const savedMeanwhile = new Set<string>();
const savedEarly = new Set<string>();

/** Read what was just saved to a project's thread, and show it: only the thread's file is read,
 *  where a poll also asks the project's swarm and can take many seconds. A read that fails is left
 *  to the next poll. */
async function readSaved(id: string) {
  // A joined project's thread is its room's, which says when it changes (guest-changed).
  if (isGuestIn(id)) return;
  if (!chat.threads.has(id)) return void savedEarly.add(id);
  if (readingSaved.has(id)) return void savedMeanwhile.add(id);
  readingSaved.add(id);
  try {
    do {
      savedMeanwhile.delete(id);
      const sent = held.get(id);
      const got = await call<Polled>("chat_history", { id, cursor: true, ...(sent ? { since: sent.cursor } : {}) });
      await placeArrivals(id, got.events);
      if (!chat.threads.has(id)) return;
      const moved = tookHandoffs(id, got.handoffs);
      const { copy } = takeLines(id, sent, got);
      if ((copy && showCopy(id, copy)) || moved) render(new Arrival(id, true));
      // Another read moved the cursor on while this one ran, though not as far: read on from there.
      if (!copy && got.events.length && (held.get(id)?.cursor ?? -1) < (got.cursor ?? 0)) savedMeanwhile.add(id);
    } while (savedMeanwhile.has(id));
  } catch (e) {
    console.warn("couldn't read a thread's new lines; the next poll does", e);
  } finally {
    savedMeanwhile.delete(id);
    readingSaved.delete(id);
  }
}

/** Show each line as soon as it is saved. The poll goes on: it is what collects the replies, and it
 *  shows anything this misses. */
export function watchThreads() {
  void listen<string>("thread-changed", ({ payload }) => void readSaved(payload));
  void listen<FrontText>("front-line-text", ({ payload }) => {
    if (tookFrontText(payload)) render(new Arrival(payload.thread, true));
  });
}

/** `chat_poll` collects replies; `chat_outbox` reads the Concierge's outbox on its own call. Each
 *  sends the thread's cursor and gets back only the lines recorded after it. */
async function poll(id: string, cmd: "chat_poll" | "chat_outbox" = "chat_poll") {
  const key = `${cmd}:${id}`;
  if (polling.has(key)) return;
  polling.add(key);
  try {
    const sent = held.get(id);
    const polled = await call<AgentSnapshot>(cmd, sent ? { id, since: sent.cursor } : { id });
    await placeArrivals(id, polled.events);
    // A project's activity failure travels apart from its messages' errors, under its own key.
    const activityKey = `activity:${id}`;
    const activity = polled.errors.find(([m]) => m === activityKey)?.[1];
    const activityChanged = (chat.activityError.get(id) ?? "") !== (activity ?? "");
    if (activity) chat.activityError.set(id, activity);
    else chat.activityError.delete(id);
    const errors = polled.errors.filter(([m]) => m !== activityKey);
    const { agent_requests } = polled;
    const drawNews = () => render(new Arrival(id));
    const requests = isGuestIn(id) ? [] : agent_requests;
    const requestChanged = requests !== undefined && JSON.stringify(chat.agentRequests.get(id) ?? []) !== JSON.stringify(requests);
    if (requests) chat.agentRequests.set(id, requests);
    if (isGuestIn(id)) await readJoined(id);
    const took = takeLines(id, sent, polled);
    const events = took.copy;
    let errorsChanged = tookHandoffs(id, polled.handoffs) || activityChanged;
    // Only a reply poll knows whether a message's replies could be checked.
    if (cmd === "chat_poll") {
      const ids = new Set([id, ...turns(events ?? took.held?.events ?? chat.threads.get(id) ?? []).map((t) => t.id)]);
      const shown = () => JSON.stringify([...chat.pollError].filter(([m]) => ids.has(m)));
      const before = shown();
      for (const m of ids) chat.pollError.delete(m);
      for (const [m, why] of errors) {
        if (isKitchenText(why)) logLeftOut(call, "reply check", why);
        chat.pollError.set(m, inBrackets(kitchenPlain(why)));
      }
      errorsChanged ||= before !== shown();
      for (const [kept, now] of [[chat.stillAsking, polled.still_asking ?? []], [chat.atPrompt, polled.at_prompt ?? []], [chat.atWork, polled.at_work ?? []]] as const) {
        errorsChanged ||= JSON.stringify([...(kept.get(id) ?? [])]) !== JSON.stringify(now) || kept === chat.stillAsking && !kept.has(id);
        kept.set(id, new Set(now));
      }
    }
    // Nothing recorded since the last poll: the thread as shown stands.
    if (!events) {
      if (errorsChanged || requestChanged) drawNews();
      return;
    }
    if (showCopy(id, events) || errorsChanged || requestChanged) drawNews();
  } catch (e) {
    if (cmd !== "chat_poll") {
      // Refused, as while everything is stopped: a thread never read can still be, from this Mac's file.
      if (!chat.threads.has(id) && !refusedWhilePreparing(e)) void loadThreads(state.projects.filter((p) => p.id === id), true);
      return;
    }
    // What Yoke still asks about can't be read: the person is told, as when it asks about nothing.
    chat.stillAsking.set(id, new Set());
    chat.atPrompt.delete(id);
    chat.atWork.delete(id);
    for (const t of open(id)) chat.pollError.set(t.id, inBrackets((e as UiError).message));
    render(new Arrival(id));
  } finally {
    polling.delete(key);
  }
}

function open(id: string): Turn[] {
  return threadTurns(id).filter((t) => !t.answered && !t.cancelled && inWindow(t) && state.projects.some((p) => p.id === t.to));
}

/** Whether a message in project `id`'s thread is still being sent, however old: only a poll sends
 *  it, or says that it didn't go or may not have. */
function unsent(id: string): boolean {
  return threadTurns(id).some((t) => t.sending && !t.answered && !t.cancelled);
}

export function inWindow(t: Turn): boolean {
  return Date.now() - waitingSince(t) < POLL_FOR_MS;
}

/** Poll every thread with an open or unsent message, and every project's thread now and then for what
 *  its Concierge posts unasked; keep the answering kitchens' state fresh. */
export function startPolling() {
  setInterval(() => {
    for (const id of chat.threads.keys()) {
      if (open(id).length || unsent(id) || chat.pollError.has(id) || chat.agentRequests.get(id)?.some(r => r.can_poll)) void poll(id);
    }
  }, POLL_MS);
  setInterval(() => {
    for (const p of state.projects) if (!p.on_mac) void poll(p.id, "chat_outbox");
  }, OUTBOX_MS);
  setInterval(() => {
    const targets = new Set<string>();
    for (const id of chat.threads.keys()) for (const t of open(id)) targets.add(t.to);
    for (const id of targets) if (state.projects.some((p) => p.id === id)) refreshProject(id);
    // The board keeps its own beads fresh while shown; the chat's chips and the Board badge use these.
    if (state.selected && state.view === "chat" && !document.hidden) void loadBeadIds(state.selected);
  }, STATUS_MS);
}
