// Pure logic for agent rows, the live view and the sidebar status light.
// No DOM, no Tauri.

import type { Bead, Column } from "./boardLogic";
import { inBrackets, kitchenPlain } from "./kitchenWords";
import type { AgentState, Project } from "./logic";
import { waitingWhy } from "./promptLogic";

/** The sous's name everywhere in Yoke: what the human calls it, else "Concierge". */
export function conciergeName(p: Pick<Project, "chief">): string {
  return p.chief?.trim() || "Concierge";
}

/** An agent's shown name: the Concierge for the sous, else its Yoke name or kitchen name. */
export function agentName(p: Pick<Project, "chief">, a: { name: string; role?: string }, aliases: Record<string, string> | undefined): string {
  if (a.role === "sous") return conciergeName(p);
  // A researcher the lead hands questions to goes by its number (`researcher-2` is "researcher 2").
  const n = a.role === "researcher" ? /^researcher[-_](\d+)$/.exec(a.name)?.[1] : undefined;
  const shown = displayName(a.name, aliases);
  return n && shown === a.name ? `researcher ${n}` : shown;
}

/** A few words for an agent's state: "working", "idle", "blocked", "waiting to restart", "not taking tickets", "stopped" (the global stop suspended its kitchen), else kitchen's own word. */
export function stateWord(a: Pick<AgentState, "state" | "blocked"> & Partial<AgentState>): string {
  if (a.state === "stopped") return "stopped";
  const tone = agentTone(a);
  if (tone === "ok") return "working";
  if (tone === "idle") return "idle";
  if (notTakingTickets(a)) return "not taking tickets";
  if (restartsItself(a)) return "waiting to restart";
  return a.blocked ? "blocked" : a.state;
}

/** Status phrases the swarm runtime writes in its own vocabulary, and what Yoke says instead. */
const RUNTIME_PHRASES: [RegExp, string][] = [
  [/\brestart the cook(?![\w-])/gi, "restart the agent"],
  [/\bcook clocked out(?![\w-])/gi, "agent stopped"],
  [/\breleased by the sous(?![\w-])/gi, "released by the lead agent"],
];

/** `text` from the runtime, with its known status phrases in Yoke's words; anything else is unchanged. */
export function inYokeWords(text: string): string {
  const cased = (found: string, ours: string) => (/^[A-Z]/.test(found) ? ours[0].toUpperCase() + ours.slice(1) : ours);
  return RUNTIME_PHRASES.reduce((t, [phrase, ours]) => t.replace(phrase, (found) => cased(found, ours)), text);
}

/** The runtime's own words for why it holds an agent, for matching; empty when it doesn't say. */
export function blockReason(a: Pick<AgentState, "blocked">): string {
  const b = a.blocked;
  const reason = typeof b === "string" ? b : b && typeof b === "object" ? (b as { reason?: unknown }).reason : null;
  return typeof reason === "string" ? reason.trim() : "";
}

const BLOCK_KINDS = ["approval", "startup", "stopped", "unclaimed", "unconfirmed"] as const;
type BlockKind = (typeof BLOCK_KINDS)[number];

/** Why kitchen says it holds the agent, whatever words it gives. None from an older kitchen, which
 *  sends only the words, or for a kind Yoke doesn't know: then the words tell. */
function blockKind(a: Pick<AgentState, "blocked">): BlockKind | undefined {
  const kind = (a.blocked as { kind?: unknown } | null | undefined)?.kind;
  return BLOCK_KINDS.find((k) => k === kind);
}

const WHEN_TURN_ENDS = /Kitchen restarts it .*when the turn ends/is;

/** Whether kitchen's hold on the agent is the one that lasts until its turn ends. */
export const heldForTurn = (a: Pick<AgentState, "blocked">) => [undefined, "startup"].includes(blockKind(a)) && !!a.blocked && WHEN_TURN_ENDS.test(blockReason(a));

/** Whether kitchen holds the agent only until its turn ends, then restarts it: nobody has to act.
 *  Kitchen keeps the hold on one that exited in that turn, but doesn't restart it, nor any while stopped. */
export function restartsItself(a: Pick<AgentState, "state" | "blocked">): boolean {
  return a.state !== "exited" && a.state !== "stopped" && heldForTurn(a);
}

/**
 * Kitchen gave up handing the agent a ticket ("Claude stopped picking up
 * tickets; ticket requeued; restart the cook."). Kitchen reports it as
 * blocked. Its screen usually sits idle and done, though it can still show a prompt;
 * its queued work waits until it is restarted or released.
 */
export function notTakingTickets(a: Pick<AgentState, "blocked">): boolean {
  const kind = blockKind(a);
  return kind ? kind === "unclaimed" : !!a.blocked && /stopped picking up tickets/i.test(blockReason(a));
}

const STARTUP_WORDS = /startup check-in|waiting at a popup/i;

/** Whether kitchen holds the agent at a permission prompt. */
export function heldAtPrompt(a: Pick<AgentState, "blocked">): boolean {
  const kind = blockKind(a);
  return kind ? kind === "approval" : !!a.blocked && /needs approval/i.test(blockReason(a));
}

/** Whether kitchen holds the agent because it never came up. Kitchen gives the same kind to one it left
 *  running, such as one in the middle of a turn, so the words decide; `held_at_start` in
 *  `src-tauri/src/concierge_start.rs` goes by the same ones. */
export function heldAtStart(a: Pick<AgentState, "blocked">): boolean {
  const kind = blockKind(a);
  return (!kind || kind === "startup") && !!a.blocked && STARTUP_WORDS.test(blockReason(a));
}

/** Reasons the runtime gives for holding an agent, by kind, and what the row says instead: what is
 *  wrong and the one thing to do, in a few words. The runtime's own text stays in `heldDetails`. */
const HELD_PLAINLY: [BlockKind, RegExp, (m: RegExpExecArray | null) => string][] = [
  ["approval", /needs approval:\s*(.*)$/is, (m) => (m?.[1].trim() ? `Needs your OK: ${m[1].trim()}` : "Needs your OK on its live screen")],
  ["startup", WHEN_TURN_ENDS, () => "Can't take tickets yet: it restarts by itself when its turn ends"],
  ["startup", /hasn't seen it end/i, () => "Needs a restart to take tickets: its interrupted turn was never seen to end"],
  ["startup", /its folder .* no longer exists\. Recreate the folder/is, () => "Can't take tickets: its folder is gone. It restarts once the folder is back"],
  ["startup", STARTUP_WORDS, () => "Didn't finish starting: it may be waiting at a one-time prompt on its live screen"],
  ["unconfirmed", /could not confirm delivery of ticket/i, () => "A ticket may not have reached it: check its live screen"],
];

/** The row's second line for a held agent: what is wrong, in plain words when Yoke knows the
 *  reason, else kitchen's own. `tip`: its only open prompt is an optional tip of its tool. `lead`: the
 *  project's lead has its prompt. */
export function heldLine(a: Pick<AgentState, "blocked"> & Partial<AgentState>, tip = false, lead = false): string {
  if (!a.blocked) return "";
  const reason = inYokeWords(blockReason(a));
  if (notTakingTickets(a)) return `Not taking tickets: ${reason}`;
  if (tip) return "At an optional tip";
  if (lead) return "Waits on the lead's answer to its permission prompt";
  if (a.state === "exited" && heldForTurn(a)) return "Needs a restart to take tickets: it stopped running before its turn ended";
  const kind = blockKind(a);
  for (const [means, known, say] of HELD_PLAINLY) {
    if (kind && kind !== means) continue;
    const m = known.exec(reason);
    // A start fails in many ways, so its words still say which.
    if (m || (kind && kind !== "startup")) return say(m);
  }
  return reason ? `Blocked: ${reason}` : "";
}

/** The runtime's own words behind a plain `heldLine`, for whoever wants them; empty when the
 *  line already shows them. */
export function heldDetails(a: Pick<AgentState, "blocked"> & Partial<AgentState>, tip = false): string {
  const reason = inYokeWords(blockReason(a));
  const line = heldLine(a, tip);
  return reason && line && !line.includes(reason) ? reason : "";
}

/** Held for a turn that was never seen to end, so only a restart brings it back; `needs_restart` in
 *  `src-tauri/src/agent_restart.rs` goes by the same words. */
export function needsRestart(a: Pick<AgentState, "blocked">): boolean {
  return /hasn't seen it end/i.test(blockReason(a));
}

/** How a Restart from an agent's row ended, as `agent_restart` answers. */
export type RestartEnd = { state: "back" | "starting" | "down" | "stopped" | "unknown" } | { state: "held"; left: boolean; why: string | null; blocked: AgentState["blocked"] };

/** What to tell the person once a Restart is over; null when the agent is back, which its row shows. */
export function restartSays(shown: string, end: RestartEnd): string | null {
  switch (end.state) {
    case "back":
      return null;
    case "starting":
      return `${shown} is still starting. Its row shows when it's back.`;
    case "held": {
      const why = end.why ? `: ${inYokeWords(end.why)}` : "";
      if (end.left) return `${shown} wasn't restarted, and is as it was${why}.`;
      return why ? `${shown} was stopped and didn't start again${why}. Its conversation is kept.` : `${shown} didn't start again. ${heldLine({ blocked: end.blocked })}`.trim();
    }
    case "down":
      return `${shown} stopped, but it hasn't started again. Its conversation is kept.`;
    case "stopped":
      return `Everything was stopped before ${shown} was back.`;
    case "unknown":
      return `Yoke couldn't see whether ${shown} is back. Check its row in a minute.`;
  }
}

/** A ticket in progress or queued: retiring it now loses work. */
export function hasWork(a: Pick<AgentState, "state" | "active" | "queued">): boolean {
  return a.state === "busy" || !!a.active || (a.queued ?? 0) > 0;
}

/**
 * What Retire asks. An idle agent gets a plain question; one with work (a
 * ticket in progress or queued) is told what retiring it now loses.
 */
export function retireQuestion(name: string, a: Pick<AgentState, "state" | "active" | "queued">, tickets: Record<string, string> | undefined): string {
  if (!hasWork(a)) return `Retire ${name}? It will leave the swarm.`;
  const queued = a.queued ?? 0;
  const lost: string[] = [];
  if (a.active) lost.push(`its ticket in progress, “${tickets?.[a.active] || a.active}”, stops unfinished`);
  else if (a.state === "busy") lost.push("the work in progress stops unfinished");
  if (queued) lost.push(`${queued} queued ticket${queued === 1 ? "" : "s"} won't run`);
  lost.push("its working context ends");
  const list = lost.length > 2 ? `${lost.slice(0, -1).join("; ")}; and ${lost[lost.length - 1]}` : lost.join(" and ");
  return `Retire ${name} before it's done? ${list[0].toUpperCase()}${list.slice(1)}.`;
}

export type Tone = "ok" | "idle" | "blocked" | "problem";

/** Green working, gray idle or stopped, red blocked, orange for anything else kitchen reports (paused, gone, not taking tickets, restarting by itself once its turn ends). */
export function agentTone(a: Pick<AgentState, "state" | "blocked">): Tone {
  // Its kitchen is suspended by the global stop: at rest, like idle.
  if (a.state === "stopped") return "idle";
  if (a.blocked) return notTakingTickets(a) || restartsItself(a) ? "problem" : "blocked";
  if (a.state === "busy") return "ok";
  return a.state === "idle" ? "idle" : "problem";
}

export type KindKey = "claude" | "codex" | "gemini" | "antigravity" | "grok";

export interface Kind {
  key: KindKey;
  label: string;
  /** Two letters for Add agent's tiles. */
  mono: string;
}

export const KINDS: Record<KindKey, { label: string; mono: string }> = {
  claude: { label: "Claude Code", mono: "Cl" },
  codex: { label: "Codex", mono: "Cx" },
  gemini: { label: "Gemini", mono: "Ge" },
  antigravity: { label: "Antigravity", mono: "Ag" },
  grok: { label: "Grok", mono: "Gr" },
};

/** What runs an agent, from kitchen's `backend`; null when unknown. */
export function kindOf(backend: string | null | undefined): Kind | null {
  const b = (backend ?? "").trim().toLowerCase();
  const key = (Object.keys(KINDS) as KindKey[]).find((k) => b === k || b.startsWith(`${k}-`) || b.startsWith(`${k} `));
  return key ? { key, ...KINDS[key] } : null;
}

/** The name the human gave a cook in Yoke, else its kitchen name. */
export function displayName(cook: string, aliases: Record<string, string> | undefined): string {
  return aliases?.[cook]?.trim() || cook;
}

/** "Working on <ticket's first line>" (the ticket id until that's known); empty when idle. */
export function workingLine(a: AgentState, tickets: Record<string, string> | undefined): string {
  if (a.state !== "busy") return "";
  if (!a.active) return "Working";
  return `Working on ${tickets?.[a.active] || a.active}`;
}

/** A bead id the board knows, at the very start of a ticket ("yoke-131: …"); null otherwise. */
export function leadingBead(text: string | undefined, known: ReadonlySet<string>): string | null {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9_-]*-[A-Za-z0-9]+(?:\.[0-9]+)*)(?![A-Za-z0-9_-])(?!\.[A-Za-z0-9])/.exec(text ?? "");
  return m && known.has(m[1]) ? m[1] : null;
}

/**
 * The bead an agent is on: the one its active ticket starts with, else the
 * in-progress or blocked bead assigned to it by name (`claims`: `claimsOf`'s, assignee → bead id).
 */
export function taskBead(
  a: Pick<AgentState, "name" | "active" | "task">,
  tickets: Record<string, string> | undefined,
  known: ReadonlySet<string>,
  claims: ReadonlyMap<string, string> | undefined,
): string | null {
  const shared = a.task && known.has(a.task) ? a.task : null;
  return shared ?? (a.active ? leadingBead(tickets?.[a.active], known) : null) ?? claims?.get(a.name) ?? null;
}

/** The task an agent row shows, and the project it belongs to: the agent's own project's task,
 *  else, for another Mac's agent, its ticket's leading id among the panel's project's tasks, since
 *  that Mac's project often has no task list while its agents work the panel's; failing that, the
 *  task it claimed there (`claim`, `macClaim`'s), as this Mac's rows fall back to theirs. */
export function rowTask(
  own: string | null,
  ticket: string | undefined,
  project: string,
  panel: string | null,
  panelIds: ReadonlySet<string>,
  claim: string | null = null,
): { bead: string; project: string } | null {
  if (own) return { bead: own, project };
  if (!panel || panel === project) return null;
  const bead = leadingBead(ticket, panelIds) ?? claim;
  return bead ? { bead, project: panel } : null;
}

/** A Mac as Yoke saved it: its ssh host, and its name in Yoke. */
export interface MacNames {
  host: string;
  name: string;
}

/** The names that say a claim on a board several Macs share is `agent`'s on `mac`: its own after the
 *  Mac's, as in "imac-ph-1" (the host, or the last word of the host or the Mac's name), and its own
 *  alone when it already starts that way. All in lower case: a claim's name matches in any case. */
export function claimNames(agent: string, mac: MacNames): string[] {
  const own = agent.toLowerCase();
  const host = mac.host.replace(/^.*@/, "").split(".")[0].toLowerCase();
  const lastWord = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).at(-1);
  const prefixes = [...new Set([host, lastWord(host), lastWord(mac.name)])].filter((x): x is string => !!x).map((x) => `${x}-`);
  return [...prefixes.map((x) => x + own), ...(prefixes.some((x) => own.startsWith(x)) ? [own] : [])];
}

/** The other agents in a panel by Mac: `mac` null for one whose agents sign only their bare name,
 *  `agents` null for one whose agents can't be read. */
export type OtherAgents = readonly { mac: MacNames | null; agents: readonly string[] | null }[];

/** Whether another agent may have signed a claim `name` (in lower case): one in `others`, by its bare
 *  name or after its Mac's; a Mac that can't be read may have one called `agent` too. */
function othersSign(name: string, agent: string, others: OtherAgents): boolean {
  return others.some((o) => (o.agents ?? [agent]).some((x) => x.toLowerCase() === name || (!!o.mac && claimNames(x, o.mac).includes(name))));
}

/** The task another Mac's agent claimed on the panel's board, under a name only it can have signed. When it
 *  signed under several, the first in `claims` (`claimsOf`'s, so the one touched last) that isn't
 *  `blocked`, else the first. `unsure` when its only claims are under names another agent may have
 *  signed too, its bare name among them. `others` includes the agents beside it on its own Mac. */
export function macClaim(
  agent: string,
  mac: MacNames,
  claims: ReadonlyMap<string, string> | undefined,
  others: OtherAgents,
  blocked: (bead: string) => boolean = () => false,
): { bead: string | null; unsure: boolean } {
  const names = claimNames(agent, mac);
  const own = agent.toLowerCase();
  const signed = [...(claims ?? [])].map(([who, bead]) => ({ name: who.toLowerCase(), bead })).filter((c) => c.name === own || names.includes(c.name));
  const sure = signed.filter((c) => names.includes(c.name) && !othersSign(c.name, agent, others));
  const claim = sure.find((c) => !blocked(c.bead)) ?? sure[0];
  return { bead: claim?.bead ?? null, unsure: !claim && signed.length > 0 };
}

/** Why another Mac's agent's row lacks its task, or its task's priority and size; null when it lacks
 *  nothing. `listRead`: the task's list, or the open project's when no task is known, was read
 *  last time it was asked for; `ticketRead`: so was the agent's ticket, if it has one. `unsure`: from
 *  `macClaim`. */
export function taskGap(f: { busy: boolean; task: boolean; listRead: boolean; ticketRead: boolean; unsure?: boolean }): string | null {
  if (f.task) return f.listRead ? null : "Priority and size not read";
  if (!f.busy) return null;
  if (!f.listRead || !f.ticketRead) return "Task not read";
  return f.unsure ? "Can't tell which task" : "No task found in this project";
}

/** A guest's line for a busy agent: the Board's title for its task, never the host's ticket id. */
export function guestWorkingLine(a: Pick<AgentState, "state">, title: string | undefined): string {
  if (a.state !== "busy") return "";
  return title?.trim() || "Working";
}

/** Assignee → the bead they have: the in-progress one they touched last, else the blocked one, since
 *  a task that gets blocked stays its assignee's. The assignee whose bead was touched last first. */
export function claimsOf(beads: Pick<Bead, "id" | "status" | "assignee" | "updated_at">[]): Map<string, string> {
  const last = new Map<string, { id: string; at: number; blocked: boolean }>();
  for (const b of beads) {
    const blocked = b.status === "blocked";
    if ((b.status !== "in_progress" && !blocked) || !b.assignee) continue;
    const parsed = Date.parse(b.updated_at ?? "");
    const at = Number.isNaN(parsed) ? -Infinity : parsed;
    const seen = last.get(b.assignee);
    // Ties go to the id that sorts first as text, so the pill doesn't depend on list order;
    // a missing or unreadable time counts as oldest.
    const newer = !seen || (blocked !== seen.blocked ? seen.blocked : at > seen.at || (at === seen.at && b.id < seen.id));
    if (newer) last.set(b.assignee, { id: b.id, at, blocked });
  }
  const newestFirst = [...last].sort(([, a], [, b]) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at > b.at ? -1 : 1));
  return new Map(newestFirst.map(([who, b]) => [who, b.id]));
}

/** Changes when one agent's claims under several forms of its Mac's name (`macClaim`) change order: the
 *  claimants, newest first among those whose names end alike, as every form of one agent's does. */
export function claimOrder(claims: ReadonlyMap<string, string>): string {
  const end = (who: string) => who.slice(who.lastIndexOf("-") + 1).toLowerCase();
  return [...claims.keys()].sort((a, b) => (end(a) < end(b) ? -1 : end(a) > end(b) ? 1 : 0)).join("\n");
}

/** Busy agents' ticket ids that have no summary yet. */
export function unknownTickets(agents: AgentState[], tickets: Record<string, string> | undefined): string[] {
  return agents.filter((a) => a.state === "busy" && a.active && !tickets?.[a.active]).map((a) => a.active!);
}

/** "under a minute" · "4 min" · "1 h 5 min". */
export function duration(seconds: number): string {
  const m = Math.floor(Math.max(0, seconds) / 60);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

export interface HeaderFacts {
  busy: boolean;
  /** Ticket summary (or id) when working. */
  ticket: string | null;
  /** Seconds on the ticket, when kitchen said. */
  seconds: number | null;
  lastReport: string | null;
}

/** The live view's one plain-English line: "Working on X · 4 min · last did Y". */
export function liveHeader(f: HeaderFacts): string {
  const parts: string[] = [];
  if (f.busy) {
    parts.push(f.ticket ? `Working on ${f.ticket}` : "Working");
    if (f.seconds !== null) parts.push(duration(f.seconds));
  } else parts.push("Waiting for work");
  if (f.lastReport) parts.push(`last did ${lowerFirst(inYokeWords(f.lastReport))}`);
  return parts.join(" · ");
}

function lowerFirst(s: string): string {
  // Keep "I", acronyms and names as written.
  return /^[A-Z][a-z]/.test(s) && !/^I\b/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}

/** A status reading of seconds-on-ticket and when it was seen. */
export interface Clock {
  ticket: string | null;
  seconds: number;
  at: number;
}

/**
 * Seconds on the ticket now. A new reading (another ticket or another count,
 * from whichever refresh brought it) restarts the clock at `now`; the same
 * reading keeps counting from when it was first seen.
 */
export function tickClock(prev: Clock | null, ticket: string | null, seconds: number | null | undefined, now: number): Clock | null {
  if (typeof seconds !== "number") return null;
  if (prev && prev.ticket === ticket && prev.seconds === seconds) return prev;
  return { ticket, seconds, at: now };
}

export function clockSeconds(c: Clock, now: number): number {
  return c.seconds + (now - c.at) / 1000;
}

export interface Typed {
  sent: boolean;
  detail: string | null;
  kind: string | null;
}

export interface EnterOutcome {
  text: string;
  /** Offer Press Enter again. */
  retry: boolean;
}

/**
 * What to say, and whether to offer Press Enter, after an Enter failed (the one
 * after typing, or Press Enter's). A timeout may have landed, so offering
 * another would be blind; can't reach is worth a retry. Anything else is final:
 * kitchen refusing means the typed line isn't on screen, so Enter isn't safe.
 * Accepted risk: ssh exit 255 after the press ran can't be told apart from a
 * connect failure, so a retry may send a second Enter.
 */
export function enterFailed(kind: string | null, detail: string): EnterOutcome {
  if (kind === "timeout") return { text: `Enter may have gone through (${inBrackets(detail)}). Check the screen.`, retry: false };
  if (kind === "unreachable") return { text: `Enter didn't go through (${inBrackets(detail)}). Try again when it's back.`, retry: true };
  // Kitchen refusing --expect. Its exact wording is unverified: a whole-word
  // "expected", not "unexpected …" (a parse error) or an argument error (old kitchen).
  if (kind === "failed" && /\bexpected\b/i.test(detail) && !/argument/i.test(detail)) {
    return { text: "Enter wasn't pressed: the typed line isn't on the screen any more, so pressing Enter could hit something else. Check the screen.", retry: false };
  }
  return { text: `Enter didn't go through (${inBrackets(detail)}).`, retry: false };
}

/** After the live view typed a line: nothing when sent, else `enterFailed`'s rule. */
export function typedOutcome(cook: string, t: Typed): EnterOutcome {
  if (t.sent) return { text: "", retry: false };
  const o = enterFailed(t.kind, kitchenPlain(t.detail ?? "no detail", t.kind ?? undefined));
  return { text: `Typed into ${cook}. ${o.text}`, retry: o.retry };
}

/** Follow the bottom of the screen unless the reader scrolled up to read. */
export function shouldFollow(scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
  return scrollHeight - (scrollTop + clientHeight) < 24;
}

export type LightColor = "red" | "amber" | "green" | "gray";

/** What an agent's task bead says about it: its board column, and whether it's labelled needs-you. */
export interface TaskFacts {
  column?: Column | null;
  needsYou?: boolean;
  /** A question it asked in the thread, or a prompt on its screen, waits on the person's answer. */
  asked?: boolean;
  /** Its only open prompt is an optional tip of its tool, which kitchen reports as blocked. */
  tip?: boolean;
  /** The project's lead has its permission prompt. */
  lead?: boolean;
}

/** `agentTone`, but an agent kitchen holds only at an optional tip or at a prompt the lead has (`aside`) waits rather than is blocked on the person. */
export function heldTone(a: Pick<AgentState, "state" | "blocked">, aside: boolean): Tone {
  const tone = agentTone(a);
  return aside && tone === "blocked" ? "problem" : tone;
}

/** Held by kitchen in a way a prompt on its screen explains: blocked, or in the turn it restarts after. */
const heldInTurn = (a: Pick<AgentState, "state" | "blocked">) => agentTone(a) === "blocked" || restartsItself(a);
const tipHeld = (a: Pick<AgentState, "state" | "blocked">, task: TaskFacts) => !!task.tip && heldInTurn(a);
const ownColor = (a: Pick<AgentState, "state" | "blocked">, task: TaskFacts): LightColor => toneColor(heldTone(a, !!task.tip || !!task.lead));

/**
 * An agent's mark colour, as a project's square: red when kitchen holds it or its person must
 * act (its question in the thread waits on an answer, or its task needs you), amber when it
 * waits otherwise (its task is blocked, kitchen can't run it or restarts it once its turn ends, or it is held at an optional tip or a prompt the lead has), else green working and gray
 * idle. Stopped by the global stop: gray, whatever its task says.
 */
export function agentColor(a: Pick<AgentState, "state" | "blocked">, task: TaskFacts = {}): LightColor {
  if (a.state === "stopped") return "gray";
  const own = ownColor(a, task);
  if (own === "red" || task.needsYou || task.asked) return "red";
  if (own === "amber" || task.column === "blocked") return "amber";
  return own;
}

/** Why a row is red for its questions, in the row's own line: "Waiting on your answer · 3
 *  questions since Dec 20", or the time for one asked today. Empty when none waits. */
export function waitingOnYouLine(asked: readonly { at: number }[], now = Date.now()): string {
  if (!asked.length) return "";
  const first = new Date(Math.min(...asked.map((q) => q.at)));
  const today = first.toDateString() === new Date(now).toDateString();
  const since = today ? first.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : first.toLocaleDateString([], { month: "short", day: "numeric" });
  const count = asked.length === 1 ? "1 question" : `${asked.length} questions`;
  return `Waiting on your answer · ${count} since ${since}`;
}

/** The mark's tooltip words: the agent's state, and why its task colours it when that does. */
export function colorWhy(a: AgentState, task: TaskFacts = {}): string {
  const own = ownColor(a, task);
  const word = tipHeld(a, task) ? "at an optional tip" : task.lead && heldInTurn(a) ? "waiting on the lead's answer" : stateWord(a);
  if (own !== "red" && task.asked) return `${word}, waiting on your answer`;
  if (own !== "red" && task.needsYou) return `${word}, its task needs you`;
  if (own !== "red" && own !== "amber" && task.column === "blocked") return `${word}, its task is blocked`;
  return word;
}

/** The one colour each agent tone is drawn in, so an agent's mark and a project's square agree. */
export function toneColor(tone: Tone): LightColor {
  return ({ ok: "green", idle: "gray", blocked: "red", problem: "amber" } as const)[tone];
}

export interface Light {
  color: LightColor;
  /** Plain words for the tooltip and context. */
  why: string;
}

/** What a project's light knows besides its kitchen's agents. */
export interface LightFacts {
  /** Agents stopped at a choice on their screen that only the person can make, by shown name. */
  waiting?: string[];
  /** The same agents by kitchen name: held at their prompt, they wait on the person rather than being blocked. */
  waitingAgents?: string[];
  /** Agents whose only prompt is an optional tip, by kitchen name: held at the tip, not blocked. */
  tipAgents?: string[];
  /** Agents whose permission prompt the project's lead has, by kitchen name: held, but not on the person. */
  leadAgents?: string[];
  /** Tasks in the project's board's Blocked column. */
  blockedTasks?: number;
  /** Tasks within that total that are waiting on the person. */
  blockedForYou?: number;
  /** Open beads labelled `needs-you`: waiting on the project's person. Unknown until its beads are read. */
  needsYou?: number;
  /** Agents' messages in the project's thread that wait on the person's answer. */
  questions?: number;
  /** The project's own in-progress beads. Unknown until its beads are read. */
  inProgress?: number;
  /** The kitchen's name, and the other projects that share it: its agents can't be told apart by project. */
  kitchen?: string;
  sharedWith?: string[];
}

const tasks = (n: number, one: string, many: string) => (n === 1 ? `1 task ${one}` : `${n} tasks ${many}`);

/**
 * A project's light, red > amber > green > gray. Red: a person must act: something waits on
 * them (an agent at a prompt only they can answer, said first; a bead labelled needs-you; an
 * agent's question), its kitchen can't be reached, or an agent in its kitchen is blocked.
 * Amber: its board has tasks blocked on something else, such as another task, or an agent is held
 * at an optional tip of its tool, at a prompt the project's lead has, or until it restarts by itself.
 * Green: the project has tasks in progress. Gray: it has none. Before its beads are read (or
 * when it has none to read), green and gray follow its kitchen's agents instead. Null until
 * its kitchen has answered, unless something is already red or amber.
 */
export function statusLight(agents: (Pick<AgentState, "state" | "blocked"> & { name?: string })[] | null, unreachable: string | null, facts: LightFacts = {}): Light | null {
  if (unreachable) return { color: "red", why: `Can't reach ${unreachable}` };
  const waiting = facts.waiting?.length ? waitingWhy(facts.waiting) : null;
  // Someone waiting on the person makes it red. Their names lead unless blocked tasks or agents
  // have more to say.
  const light = (color: LightColor, why: string, more = false): Light =>
    !waiting ? { color, why } : more ? { color: "red", why: `${why}; ${waiting}` } : { color: "red", why: needsYou ? `${waiting}; ${needsYou}` : waiting };
  const otherBlocks = (facts.blockedTasks ?? 0) > (facts.blockedForYou ?? 0);
  const blockedTasks = facts.blockedTasks ? tasks(facts.blockedTasks, "is blocked", "are blocked") : null;
  // Any open bead counts, epics too, so these are items rather than tasks.
  const items = facts.needsYou ? (facts.needsYou === 1 ? "1 item needs you" : `${facts.needsYou} items need you`) : null;
  const asked = facts.questions ? (facts.questions === 1 ? "1 question waits on your answer" : `${facts.questions} questions wait on your answer`) : null;
  const needsYou = items && asked ? `${items}; ${asked}` : (items ?? asked);
  const blockedLead = blockedTasks && needsYou ? `${blockedTasks}; ${needsYou}` : blockedTasks;
  const known = facts.inProgress !== undefined;
  const inProgress = facts.inProgress ? tasks(facts.inProgress, "is in progress", "are in progress") : known ? "Nothing is in progress" : null;
  const lead = blockedLead ?? needsYou ?? inProgress;
  const beadColor: LightColor | null = needsYou ? "red" : otherBlocks ? "amber" : known ? (facts.inProgress ? "green" : "gray") : null;
  // Before the kitchen answers, only what's wrong is certain enough to show.
  if (!agents) return blockedLead ? light(needsYou ? "red" : "amber", blockedLead, true) : needsYou ? light("red", needsYou) : waiting ? light("red", waiting) : null;
  // A kitchen shared by several projects: say whose agents these are.
  const where = facts.sharedWith?.length ? ` in the ${facts.kitchen} swarm, which this project shares with ${andList(facts.sharedWith)}` : "";
  const count = (n: number, what: string) => `${n === 1 ? "1 agent is" : `${n} agents are`} ${what}${where}`;
  const held = new Set(facts.waitingAgents ?? []);
  const tipSet = new Set(facts.tipAgents ?? []);
  const stuck = agents.filter((a) => heldInTurn(a) && !held.has(a.name ?? ""));
  // An agent held only at an optional tip isn't blocked on the person, but it isn't working either.
  const tips = stuck.filter((a) => tipSet.has(a.name ?? "")).length;
  const leadSet = new Set(facts.leadAgents ?? []);
  const withLead = stuck.filter((a) => leadSet.has(a.name ?? "") && !tipSet.has(a.name ?? "")).length;
  const restarts = stuck.filter((a) => restartsItself(a) && !leadSet.has(a.name ?? "") && !tipSet.has(a.name ?? "")).length;
  const blocked = stuck.length - tips - withLead - restarts;
  const working = agents.filter((a) => agentTone(a) === "ok").length;
  const main = blocked ? count(blocked, "blocked") : working ? count(working, "working") : `No agent is working${where}`;
  const asides = [tips && `${tips === 1 ? "1 agent is" : `${tips} agents are`} at an optional tip`, withLead && `${withLead === 1 ? "1 agent waits" : `${withLead} agents wait`} on the lead's answer`, restarts && (restarts === 1 ? "1 agent restarts by itself when its turn ends" : `${restarts} agents restart by themselves when their turns end`)];
  const line = [main, ...asides.filter(Boolean)].join("; ");
  const agentColor = toneColor(blocked ? "blocked" : working ? "ok" : "idle");
  // A person's part or a blocked agent is red, an agent at a tip or about to restart amber; otherwise the beads decide.
  const color = needsYou || blocked ? "red" : tips || withLead || restarts ? "amber" : (beadColor ?? agentColor);
  return light(color, lead ? `${lead}; ${line[0].toLowerCase()}${line.slice(1)}` : line, !!blockedLead || blocked > 0);
}

function andList(xs: string[]): string {
  return xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** A project's cooks from its `kitchen status` (not the Concierge), by kitchen name and the name Yoke shows. */
export function cooksOf(st: unknown, aliases: Record<string, string> | undefined): { name: string; label: string; researcher?: boolean }[] {
  const agents = st && typeof st === "object" && "agents" in st ? (st as { agents: AgentState[] }).agents : [];
  return agents.filter((a) => a.role !== "sous").map((a) => ({ name: a.name, label: displayName(a.name, aliases), ...(a.role === "researcher" ? { researcher: true } : {}) }));
}
