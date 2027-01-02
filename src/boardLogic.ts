// Pure board logic: beads → four status columns, each open epic in the one its tasks put it in. No DOM, no Tauri.

import { arciLabeller, arciPerson } from "./arciPeople";
import { beadReferences } from "./beadReferenceLogic";
import { MESSAGE_CITATION, MESSAGE_ID } from "./messageIdLogic";
import { spelled } from "./spelledName";
import { ONE_READING } from "./readingLogic";

export interface Dep {
  depends_on_id: string;
  type: string;
}

export interface Bead {
  id: string;
  title: string;
  description: string;
  status: string;
  issue_type: string;
  priority: number | null;
  assignee: string | null;
  labels: string[];
  parent: string | null;
  dependencies: Dep[];
  created_at: string | null;
  updated_at: string | null;
  closed_at: string | null;
  /** Who created it, as bd recorded them: a person or an agent. */
  created_by?: string | null;
  /** What the closer wrote when closing it: for shipped work, the pull request or release. */
  close_reason?: string | null;
  /** When bd stops hiding it from `bd ready` (`bd update ID --defer DATE`), as an RFC 3339 time.
   *  The Board redraws on each poll, so a date that passes shows within one. */
  defer_until?: string | null;
  /** An epic's rank, 1 first (bd `metadata.rank`); unset until ordered. */
  rank?: number | null;
  /** In a room's tasks, an in-progress task's newest comment time as the host's Mac read it; null
   *  when it has none, false when that Mac couldn't read them (an older Yoke sends null then too),
   *  and missing altogether from a host's Yoke that doesn't send them. */
  last_comment?: string | null | false;
}

export interface Comment {
  author: string;
  text: string;
  created_at: string | null;
}

export interface BeadDetail {
  bead: Bead;
  comments: Comment[];
}

export type Column = "backlog" | "blocked" | "in_progress" | "done";

export const COLUMNS: { key: Column; title: string }[] = [
  { key: "backlog", title: "Backlog" },
  { key: "blocked", title: "Blocked" },
  { key: "in_progress", title: "In progress" },
  { key: "done", title: "Done" },
];

const BLOCK_LABELS = ["blocked", "stalled"];

/** Ids of open beads that block `b` (closed blockers no longer count). */
export function openBlockers(b: Bead, byId: Map<string, Bead>): string[] {
  return b.dependencies
    .filter((d) => d.type === "blocks")
    .map((d) => d.depends_on_id)
    .filter((id) => {
      const blocker = byId.get(id);
      return blocker !== undefined && blocker.status !== "closed";
    });
}

/** Left = least done → right = most done. Closed wins; then any block; then status. */
export function columnOf(b: Bead, byId: Map<string, Bead>): Column {
  if (b.status === "closed") return "done";
  if (b.status === "blocked" || needsYou(b) || b.labels.some((l) => BLOCK_LABELS.includes(l)) || openBlockers(b, byId).length > 0) {
    return "blocked";
  }
  // A task nobody is Responsible for waits in Backlog, whatever bd's status says.
  if (b.status === "in_progress") return startRefusal(b) ? "backlog" : "in_progress";
  return "backlog";
}

/** Labels that keep a task out of the work order agents claim from: a lesson, the person's own
 *  step (asked of them now, or human-only), an access the agents lack, work whose merge waits on the host, two people's asks that
 *  wait for one agreed reading, a design question waiting for a person's decision, an idea people are thinking over, a support ticket, or a hold
 *  that puts the task in Blocked (`BLOCK_LABELS`, which `bd ready` doesn't weigh). The claim
 *  command's own list is `PULL_SKIPS` in
 *  src-tauri/src/preamble.rs; a test keeps the two the same. */
export const NOT_CLAIMABLE = ["retro", "needs-you", "human-only", "needs-access", "risk:very-high", "one-reading", "discussion", "yoke:idea", "ticket", ...BLOCK_LABELS];

/** Whether an agent's claim command may take `b` now: an open task nobody holds, waiting on no
 *  open task, carrying none of the labels above, under nothing held for one reading, without an
 *  open child (the work left is in its children) and not deferred past `now` (bd's ready list
 *  hides such a task until then). A task in progress with
 *  nobody on it isn't: the claim command reads only open ones. A deferral date the Board can't
 *  read doesn't hide the task. */
export function claimableNow(b: Bead, byId: Map<string, Bead>, now = Date.now()): boolean {
  return !isEpic(b) && b.status === "open" && !b.assignee?.trim()
    && !b.labels.some((l) => NOT_CLAIMABLE.includes(l)) && openBlockers(b, byId).length === 0
    && !ancestorWaits(b, byId) && !heldForOneReading(b, byId)
    && !hasOpenChild(b, byId)
    && !(Date.parse(b.defer_until ?? "") > now);
}

function hasOpenChild(b: Bead, byId: Map<string, Bead>): boolean {
  for (const c of byId.values()) if (c.parent === b.id && c.status !== "closed") return true;
  return false;
}

/** Whether a bead above `b` (an epic, or a task with child tasks) is labelled one-reading: two
 *  people's asks wait for one agreed reading, and the label may sit on the parent alone, so its
 *  tasks wait with it. */
function heldForOneReading(b: Bead, byId: Map<string, Bead>): boolean {
  const seen = new Set([b.id]);
  for (let up = b.parent ? byId.get(b.parent) : undefined; up && !seen.has(up.id); up = up.parent ? byId.get(up.parent) : undefined) {
    if (up.labels.includes("one-reading")) return true;
    seen.add(up.id);
  }
  return false;
}

/** The ids of tasks deferred past `now`, as one key: when it changes, a deferral has passed and
 *  the claimable count needs drawing again, though the tasks themselves didn't change. */
export function deferredKey(beads: readonly Bead[], now = Date.now()): string {
  return beads.filter((b) => Date.parse(b.defer_until ?? "") > now).map((b) => b.id).join(" ");
}

/** Whether an epic above `b` waits on something open (in bd, only another epic can block an
 *  epic): bd's ready list then leaves `b` out too. */
function ancestorWaits(b: Bead, byId: Map<string, Bead>): boolean {
  const seen = new Set([b.id]);
  for (let up = b.parent ? byId.get(b.parent) : undefined; up && !seen.has(up.id); up = up.parent ? byId.get(up.parent) : undefined) {
    if (openBlockers(up, byId).length > 0) return true;
    seen.add(up.id);
  }
  return false;
}

/** A chat message cited in a description: "msg" and its id, Yoke's or Plow's. An id alone may be
 *  a project's or a reply's. `WORK_ORDER` tests the same pattern. */
export const CITES_A_MESSAGE = /\bmsg[-_: ]+[\w-]{20}/;

/** Whether a person asked for `b`, as far as the tracker shows: it, or a bead above it, cites a
 *  message or carries the label the lead adds when someone asks for work already filed. Who wrote
 *  the message isn't read, so one an agent sent counts too. A closed parent isn't read, as the
 *  claim command's list has only the open ones. */
function asked(b: Bead, byId: Map<string, Bead>): boolean {
  const seen = new Set<string>();
  for (let at: Bead | undefined = b; at && at.status !== "closed" && !seen.has(at.id); at = byId.get(at.parent ?? "")) {
    if (CITES_A_MESSAGE.test(at.description) || at.labels.includes("asked")) return true;
    seen.add(at.id);
  }
  return false;
}

/** Each claimable task's place in the line agents claim from, 1 first. It is the claim command's
 *  sort (`WORK_ORDER` in src-tauri/src/preamble.rs): priority, then what people asked for, then
 *  its epic's place among open epics (a task outside an open epic after every epic's), then
 *  oldest first. */
export function workOrder(all: Bead[]): Map<string, number> {
  const byId = new Map(all.map((b) => [b.id, b]));
  // A task marked blocked by label is still in bd's ready list, but the Board shows it in Blocked
  // and leaves it out of the claimable count; the places number what the count counts.
  const epicAt = new Map(epicRankOrder(all).map((id, i) => [id, i]));
  const at = (b: Bead) => epicAt.get(b.parent ?? "") ?? Infinity;
  // jq compares strings by code point, so a missing date ("~") sorts after every real one.
  const age = (b: Bead) => b.created_at ?? "~";
  const line = all.filter((b) => claimableNow(b, byId) && columnOf(b, byId) === "backlog");
  const first = new Set(line.filter((b) => asked(b, byId)));
  line.sort((a, b) =>
    (a.priority ?? 9) - (b.priority ?? 9) || Number(first.has(b)) - Number(first.has(a)) || (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1)
    || (age(a) === age(b) ? 0 : age(a) < age(b) ? -1 : 1));
  return new Map(line.map((b, i) => [b.id, i + 1]));
}

/** `lane` with the numbered tasks in their order, in the slots numbered tasks already held: the
 *  others, kept from agents or waiting, stay where their priority put them. */
export function inLineOrder(lane: Bead[], order: ReadonlyMap<string, number>): Bead[] {
  const placed = lane.filter((b) => order.has(b.id)).sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  let next = 0;
  return lane.map((b) => (order.has(b.id) ? placed[next++] : b));
}

/** How a card says its place in that line. */
export function placeInLine(n: number): string {
  if (n === 1) return "Next for an agent";
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix} in line for an agent`;
}

/** Why a task may not go In progress: it needs someone Responsible (its assignee) first. An
 *  epic's status comes from its tasks. The same rule refuses the write in the backend. */
export function startRefusal(b: Pick<Bead, "issue_type" | "assignee">): string | null {
  return b.issue_type !== "epic" && !b.assignee?.trim() ? "Nobody is Responsible for this task yet. Pick who has it before it goes In progress." : null;
}

/** One-line reason a blocked card is blocked. */
export function blockedWhy(b: Bead, byId: Map<string, Bead>): string {
  if (!needsYou(b)) return heldWhy(b, byId);
  const blockers = openBlockers(b, byId);
  if (b.labels.includes(ONE_READING) && !b.labels.includes(NEEDS_YOU)) {
    return blockers.length ? `${ONE_READING_WHY}; waiting on ${blockers.join(", ")}` : ONE_READING_WHY;
  }
  return blockers.length ? `Needs you; waiting on ${blockers.join(", ")}` : "Needs you";
}

/** Why it's in Blocked, setting aside whether it waits on its person. */
function heldWhy(b: Bead, byId: Map<string, Bead>): string {
  const blockers = openBlockers(b, byId);
  if (blockers.length) return `Waiting on ${blockers.join(", ")}`;
  const label = b.labels.find((l) => BLOCK_LABELS.includes(l));
  if (label) return label === "stalled" ? "Stalled" : "Marked blocked";
  return "Blocked";
}

/** What a blocked task's details say about it: why it's blocked and how to get it moving. */
export interface UnblockPlan {
  /** The task is currently held in Blocked. */
  blocked: boolean;
  why: string;
  how: string;
  /** Open tasks it waits on, each a link to its card. */
  blockers: string[];
  /** The Unblock: comment asks the person to approve something. */
  approve: boolean;
  /** It asked for an approval, which a later comment gave. */
  approved?: true;
  blocker?: string;
  proposal?: string;
  /** The request contains internal terminology that may need explanation. */
  needsExplanation?: boolean;
  /** What it asks the person to do is a change Yoke makes itself, so it offers a button for it:
   *  moving the project's sharing to the live server. */
  appAction?: "move-live";
  /** What it asks is answered in the project's chat: which of two readings is meant. */
  inChat?: true;
}

/** An ask to move the project's sharing to the live server, as Share's button names it now or did
 *  before ("Move to the live server"). */
const MOVE_LIVE = /\bmove (?:it |(?:the |this )project |(?:(?:the |this )project's |its |the )?sharing )?to (?:the|yoke's) live server\b/i;
/** Words that make an ask conditional or its opposite: the move can't be undone, so no button then. */
const HOLD_OFF = /\b(?:don't|do not|not|never|until|unless)\b/i;

/** Agents write "Unblock: <what to do>" on a blocked task or one that needs the person; the latest one is its instructions,
 *  up to the first blank line, or all that follows when they ask for an approval. */
export const UNBLOCK = /^[ \t]*unblock[ \t]*:[ \t]*\n?((?:.+\n?)+)/im;
const NEEDS_YOU_FIELDS = /^The blocker:[ \t]*(\S[^\n]*)\nProposed fix:[ \t]*(\S[^\n]*)\nWhat you can do:[ \t]*(\S[\s\S]*)$/i;

/** What the Approve button posts; a later comment that says exactly this has approved. */
export const APPROVED = "Approved. Go ahead.";
/** What Undo of an approval posts; the request then waits for an answer again. */
export const WITHDRAWN = "Approval withdrawn. Don't go ahead.";

/** `commentsShown`: false for a guest, whose snapshot carries no comments and who can't comment. */
export function unblockPlan(b: Bead, byId: Map<string, Bead>, comments: Comment[], commentsShown = true, reading?: { card: boolean }, noAgents = false): UnblockPlan | null {
  const blocked = columnOf(b, byId) === "blocked";
  if (!blocked) return null;
  const blockers = openBlockers(b, byId);
  const why = heldWhy(b, byId);
  // A task that also needs its person for something else keeps that ask's own note and Approve.
  if (b.labels.includes(ONE_READING) && !b.labels.includes(NEEDS_YOU) && b.status !== "closed") {
    if (noAgents) {
      return {
        blocked, why, blockers, approve: false, inChat: true,
        blocker: "Two people asked for different things here, so it is held until one reading is agreed.",
        how: reading?.card ? "Answer the card in the chat." : "Agree on one reading in the project's chat.",
      };
    }
    return {
      blocked, why, blockers, approve: false, inChat: true,
      blocker: "Two people asked for different things here, so agents are held off it until one reading is agreed.",
      // Without the thread it says neither that the card is there nor that it isn't.
      proposal: reading === undefined ? "The Concierge posts both asks and its proposed reading in the project's chat."
        : reading.card ? "The Concierge's card in the chat shows both asks and its proposed reading." : "The agent's question couldn't be read.",
      how: reading === undefined ? "Answer it in the project's chat."
        : reading.card ? "Answer the card in the chat." : "Ask the Concierge to post both asks and its proposed reading again.",
    };
  }
  const texts = comments.map((c) => c.text.replace(/\r\n?/g, "\n"));
  let at = texts.length - 1;
  while (at >= 0 && !UNBLOCK.test(texts[at])) at--;
  if (at >= 0) {
    const block = UNBLOCK.exec(texts[at])!;
    const note = block[1].trim();
    const fields = NEEDS_YOU_FIELDS.exec(note);
    const action = fields?.[3].trim() ?? note;
    const prose = note.replace(/```[\s\S]*?```|`[^`]*`/g, "");
    const needsExplanation = /\borg_id\b|\bkid\b|\b(?:a|the|your) capture\b|\bcapture-/i.test(prose);
    // A one-click request starts with "approve". A later matching comment hides the
    // repeat action, but plain comment text cannot confirm who made the decision.
    const approved = texts.slice(at + 1).map((t) => t.trim()).filter((t) => t === APPROVED || t === WITHDRAWN).at(-1) === APPROVED;
    const asksApproval = /^approve(\s|$)/i.test(action);
    // Nobody approves words they weren't shown. A pasted picture keeps its name, without its data.
    const rest = asksApproval ? texts[at].slice(block.index + block[0].length).replace(/\]\(data:image\/[^)\]\s]*\)/g, "]").trim() : "";
    const asked = action.replace(/\s+/g, " ").replace(/’/g, "'");
    const movesLive = MOVE_LIVE.test(asked) && !HOLD_OFF.test(asked);
    return {
      blocked, why, how: rest ? `${action}\n\n${rest}` : action, blockers, approve: asksApproval && !approved,
      ...(asksApproval && approved ? { approved: true as const } : {}),
      // Agents write the three fields on any blocked task, not only one that needs the person.
      ...(fields ? { blocker: fields[1].trim(), proposal: fields[2].trim() } : {}),
      ...(needsExplanation ? { needsExplanation: true } : {}),
      ...(movesLive ? { appAction: "move-live" as const } : {}),
    };
  }
  const how = blockers.length
    ? `Finish ${blockers.join(", ")}, or remove an obsolete dependency.`
    : commentsShown
      ? `No unblock instructions yet.${noAgents ? "" : " Ask the Concierge in Comments."}`
      : "Comments stay on the project owner's Mac. Ask the project owner.";
  return { blocked, why, how, blockers, approve: false };
}

/** Each column's colour: a task card's status dot and an epic's strip share it. Blocked is
 *  amber: a task waiting on another task or a hold is waiting, not something a person must do.
 *  Amber is --warn-mark, the agent marks' shade, so the dot is 3:1 on the Board's surfaces. */
export const STATUS_COLOR: Record<Column, string> = {
  backlog: "var(--idle, #807e77)",
  blocked: "var(--warn-mark, #b05e00)",
  in_progress: "var(--ok, #2a8f52)",
  done: "var(--ink, #15140f)",
};

/**
 * A bead pill's dot: the four status colours an agent's mark and a project's square use. Red
 * when its person must act (open and labelled needs-you, which puts it in Blocked), amber
 * blocked otherwise, green in progress, gray not started. Done isn't one of the four: its dot is
 * the board's done colour.
 */
export function pillDot(column: Column, needsYou = false): string {
  if (column === "done") return STATUS_COLOR.done;
  return needsYou ? NEEDS_YOU_COLOR : STATUS_COLOR[column];
}

/** Red: its person must act, as an agent's mark and a project's square draw it. */
export const NEEDS_YOU_COLOR = "var(--bad, #a61b1b)";

/** A bead's mark, as its pills and cards draw it: a task's dot or an epic's layered icon. */
export interface BeadMark {
  epic: boolean;
  color: string;
  /** The status in words, for its tooltip. */
  words: string;
}

/** It's open and waits on a person: labelled needs-you, or one-reading (two people's asks that
 *  wait for one agreed reading). */
export function needsYou(b: Bead): boolean {
  return b.status !== "closed" && (b.labels.includes(NEEDS_YOU) || b.labels.includes(ONE_READING));
}

/**
 * The colour and words of any bead's mark. A task's follow its own column (pillDot). An epic's
 * follow its status from its tasks (epicColumn): red when it or an open task needs you, amber
 * when it or a task is blocked, green on track (it or a task is under way, or some are done),
 * gray not started, and the board's done colour once it's closed or all its tasks are, unless
 * it still needs you.
 */
export function beadMark(b: Bead, all: Bead[], byId: Map<string, Bead>): BeadMark {
  if (!isEpic(b)) {
    const column = columnOf(b, byId);
    const needs = needsYou(b);
    return { epic: false, color: pillDot(column, needs), words: pillWords(column, needs) };
  }
  const s = summarizeEpic(b, all, byId);
  const kids = all.filter((k) => k.parent === b.id);
  const mark = (color: string, words: string) => ({ epic: true, color, words: `Epic, ${words}` });
  const column = epicColumn(b, all, byId);
  if (column === "done") return mark(STATUS_COLOR.done, "done");
  // Something only its person can do outranks a wait, as on the project light.
  if (needsYou(b) || kids.some(needsYou)) return mark(NEEDS_YOU_COLOR, "needs you");
  if (column === "blocked") return mark(STATUS_COLOR.blocked, s.blocked ? `${s.blocked} blocked` : "blocked");
  if (column === "in_progress") return mark(STATUS_COLOR.in_progress, "on track");
  return mark(STATUS_COLOR.backlog, "not started");
}

/**
 * An epic's status comes from its tasks: Done once it's closed, or every task is and it doesn't
 * wait on its person; otherwise Blocked when it or any task is (Blocked wins); else In progress
 * once any task is under way or done; else Backlog, with no tasks or none started, whatever the
 * epic's own status says.
 */
export function epicColumn(epic: Bead, all: Bead[], byId: Map<string, Bead>): Column {
  const own = columnOf(epic, byId);
  const kids = all.filter((k) => k.parent === epic.id).map((k) => columnOf(k, byId));
  if (own === "done") return "done";
  if (needsYou(epic)) return "blocked";
  if (kids.length > 0 && kids.every((c) => c === "done")) return "done";
  if (own === "blocked" || kids.includes("blocked")) return "blocked";
  if (kids.includes("in_progress") || kids.includes("done")) return "in_progress";
  return "backlog";
}

/** The status any bead shows: an epic's from its tasks (epicColumn), a task's its own. */
export function statusColumn(b: Bead, all: Bead[], byId: Map<string, Bead>): Column {
  return isEpic(b) ? epicColumn(b, all, byId) : columnOf(b, byId);
}

/** The pill's tooltip words for its status. */
export function pillWords(column: Column, needsYou = false): string {
  return needsYou && column !== "done" ? `${columnTitle(column)}, needs you` : columnTitle(column);
}

/** One group per column, in board order: a bar per child task in that column. */
export interface StripGroup {
  column: Column;
  /** The column's tasks, one bar each; a bar opens its task. */
  tasks: { id: string; title: string; needsYou?: boolean }[];
}

export interface EpicSummary {
  epic: Bead;
  total: number;
  done: number;
  working: number;
  /** In Blocked, not counting the tasks waiting on their person. */
  blocked: number;
  /** In Blocked because they wait on their person. */
  needsYou: number;
  /** A mini board: every column, even an empty one, so the picture keeps its shape. */
  strip: StripGroup[];
  line: string;
  /** It holds an open P0 task: shown first and marked, its stored rank unchanged. */
  p0: boolean;
}

export function isEpic(b: Bead): boolean {
  return b.issue_type === "epic";
}

export function summarizeEpic(epic: Bead, all: Bead[], byId: Map<string, Bead>): EpicSummary {
  const kids = all.filter((b) => b.parent === epic.id);
  const cols = kids.map((k) => columnOf(k, byId));
  const tasks = (c: Column) => kids.filter((_, i) => cols[i] === c).map((k) => ({ id: k.id, title: k.title, ...(needsYou(k) ? { needsYou: true } : {}) }));
  const p0 = kids.some((k) => k.priority === 0 && k.status !== "closed");
  const count = (c: Column) => cols.filter((x) => x === c).length;
  const waiting = kids.filter((k, i) => cols[i] === "blocked" && needsYou(k)).length;
  const s = { total: cols.length, done: count("done"), working: count("in_progress"), blocked: count("blocked") - waiting, needsYou: waiting };
  return { epic, ...s, strip: COLUMNS.map(({ key }) => ({ column: key, tasks: tasks(key) })), line: epicLine(s), p0 };
}

/** "3 of 5 done, 1 blocked, 1 needs you" · "Not started" · "No tasks yet" · "All 4 done". */
export function epicLine(s: { total: number; done: number; working: number; blocked: number; needsYou?: number }): string {
  if (s.total === 0) return "No tasks yet";
  if (s.done === s.total) return `All ${s.total} done`;
  const waiting = s.needsYou ?? 0;
  const held = `${s.blocked ? `, ${s.blocked} blocked` : ""}${waiting ? `, ${waiting} ${waiting === 1 ? "needs" : "need"} you` : ""}`;
  if (s.done === 0 && s.working === 0) return `Not started${held}`;
  return `${s.done} of ${s.total} done${held}`;
}

export interface BoardModel {
  epics: EpicSummary[];
  columns: Record<Column, Bead[]>;
}

/** P0 first; within a priority, the longest waiting (oldest) first. */
function byPriorityThenAge(a: Bead, b: Bead): number {
  const pa = a.priority ?? 9;
  const pb = b.priority ?? 9;
  if (pa !== pb) return pa - pb;
  return (a.created_at ?? "\uffff").localeCompare(b.created_at ?? "\uffff");
}

/** Open epics in rank order, top first: what #N counts and what a rank write renumbers.
 *  The Concierge's work order (preamble) sorts epics the same way. */
export function epicRankOrder(all: Bead[]): string[] {
  return all
    .filter((b) => isEpic(b) && b.status !== "closed")
    .sort(byRankThenPriority)
    .map((b) => b.id);
}

/** Ranked epics first, 1 up; the rest after them by priority, then age. */
function byRankThenPriority(a: Bead, b: Bead): number {
  const ra = a.rank ?? Infinity;
  const rb = b.rank ?? Infinity;
  if (ra !== rb) return ra - rb;
  return byPriorityThenAge(a, b);
}

/** `ids` with `id` moved to index `to` (clamped); the others keep their order. */
export function moveTo(ids: string[], id: string, to: number): string[] {
  if (!ids.includes(id)) return ids;
  const rest = ids.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, to));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

export interface RankWrite {
  id: string;
  /** null clears it: the epic is unranked again. */
  rank: number | null;
}

/** The writes that make `order` the stored ranks 1..N: only epics whose rank changes. */
export function rankWrites(order: string[], now: Map<string, number | null>): RankWrite[] {
  return order.map((id, i) => ({ id, rank: i + 1 })).filter((w) => (now.get(w.id) ?? null) !== w.rank);
}

/** The writes that put back what `done` changed, from the ranks before it. */
export function undoRankWrites(done: RankWrite[], before: Map<string, number | null>): RankWrite[] {
  return done.map((w) => ({ id: w.id, rank: before.get(w.id) ?? null }));
}

function byRecentlyClosed(a: Bead, b: Bead): number {
  return (b.closed_at ?? b.updated_at ?? "").localeCompare(a.closed_at ?? a.updated_at ?? "");
}

/**
 * Open epics in rank order, and the columns: the tasks and each open epic, in the column its
 * tasks put it in (epicColumn), epics at the top in that order. A closed epic is in neither, so
 * it can't crowd Done. With a label, the columns hold only beads carrying it.
 */
export function buildBoard(all: Bead[], label: string | null = null): BoardModel {
  const byId = new Map(all.map((b) => [b.id, b]));
  const epics = all
    .filter((b) => isEpic(b) && b.status !== "closed")
    .sort(byRankThenPriority)
    .map((e) => summarizeEpic(e, all, byId));
  // An epic holding an open P0 shows first; each group keeps rank order.
  epics.sort((a, b) => Number(b.p0) - Number(a.p0));
  const columns: Record<Column, Bead[]> = { backlog: [], blocked: [], in_progress: [], done: [] };
  // Open epics come first in a lane, in rank order (an open P0's epic first).
  const place = new Map(epics.map((e, i) => [e.epic.id, i]));
  const epicsFirst = (tasks: (a: Bead, b: Bead) => number) => (a: Bead, b: Bead) => {
    const pa = place.get(a.id) ?? Infinity;
    const pb = place.get(b.id) ?? Infinity;
    if (pa !== Infinity || pb !== Infinity) return pa === pb ? 0 : pa < pb ? -1 : 1;
    return tasks(a, b);
  };
  for (const b of all) {
    if (isEpic(b) && !place.has(b.id)) continue;
    if (label !== null && !b.labels.includes(label)) continue;
    columns[statusColumn(b, all, byId)].push(b);
  }
  columns.backlog.sort(epicsFirst(byPriorityThenAge));
  columns.blocked.sort(epicsFirst(byPriorityThenAge));
  columns.in_progress.sort(epicsFirst(byPriorityThenAge));
  columns.done.sort(epicsFirst(byRecentlyClosed));
  return { epics, columns };
}

/** The label for a bead only its project's person can move: a login, a token, a decision. */
export const NEEDS_YOU = "needs-you";
/** Why a task held for one reading is in Blocked. */
export const ONE_READING_WHY = "Two people's asks need one reading";

/** What a project's status light reads from its beads: blocked and in-progress tasks as the
 *  board shows them, and open beads (epics too) labelled `needs-you`. */
export function lightCounts(all: Bead[]): { blocked: number; inProgress: number; needsYou: number } {
  const { columns } = buildBoard(all);
  const tasks = (c: Bead[]) => c.filter((b) => !isEpic(b)).length;
  return { blocked: tasks(columns.blocked), inProgress: tasks(columns.in_progress), needsYou: all.filter(needsYou).length };
}

/** Each priority's pill: filled in its colour, or outlined (Someday) when `color` is null. */
export const PRIORITIES = [
  { p: 0, name: "Urgent", color: "var(--bad, #a61b1b)" },
  { p: 1, name: "High", color: "#7c3aed" },
  { p: 2, name: "Medium", color: "#2563eb" },
  { p: 3, name: "Low", color: "#6f6d66" },
  { p: 4, name: "Someday", color: null },
] as const;

/** "P1": the code a priority chiclet shows; null for no (or an out-of-range) priority. */
export function priorityCode(p: number | null): string | null {
  return PRIORITIES.some((x) => x.p === p) ? `P${p}` : null;
}

/** "P1 High"; null for a bead with no (or an out-of-range) priority. */
export function priorityLabel(p: number | null): string | null {
  const known = PRIORITIES.find((x) => x.p === p);
  return known ? `P${known.p} ${known.name}` : null;
}

export const SIZES: Record<string, string> = { XS: "up to an hour", S: "up to a day", M: "up to a week", L: "up to a month", XL: "up to a quarter" };

/** The size an agent filed with a `size:` label, e.g. "M", with what it means; null if none. */
export function sizeOf(b: Bead): { code: string; meaning: string } | null {
  for (const l of b.labels) {
    const code = sizeCode(l);
    if (code) return { code, meaning: SIZES[code] };
  }
  return null;
}

/** "M" for a known `size:m` label; null for any other label. */
function sizeCode(label: string): string | null {
  const code = /^size:(\w+)$/i.exec(label)?.[1].toUpperCase();
  return code && SIZES[code] ? code : null;
}

/** Labels not already represented by the Size and Risk rows. */
export function plainLabels(b: Bead): string[] {
  const shown = b.labels.findIndex((l) => sizeCode(l) !== null);
  return b.labels.filter((label, i) => i !== shown && !/^risk:(low|medium|high|very-high)$/.test(label));
}

export interface LaneSummary {
  /** What the lane draws: its open epics, then its tasks up to the cap. */
  shown: Bead[];
  /** Tasks past the cap. */
  hidden: number;
  /** The header's count: tasks, as on the project light, with any epics named apart. */
  count: string;
}

/** One lane's cards, cap and count. `cap` limits tasks only; an open epic always shows. */
export function laneSummary(lane: Bead[], cap = Infinity): LaneSummary {
  const epics = lane.filter(isEpic);
  const tasks = lane.filter((b) => !isEpic(b));
  const shownTasks = tasks.slice(0, cap);
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return {
    // buildBoard already puts epics first; this keeps them out of the cap.
    shown: [...epics, ...shownTasks],
    hidden: tasks.length - shownTasks.length,
    count: epics.length ? `${plural(epics.length, "epic")}, ${plural(tasks.length, "task")}` : String(tasks.length),
  };
}

/** What `beads_list` answers when asked with `known`: the list with its version, or only the
 *  version when the caller already holds it. A plain array comes from an answer without
 *  versions (a guest's room snapshot). */
export type BeadsAnswer = Bead[] | { version: string; beads?: Bead[] | null };

/** The answer's version and list; the list is null only when it is the one held as `known`.
 *  An answer missing the list for any other version throws, so the caller asks again in full. */
export function readBeadsAnswer(answer: BeadsAnswer, known: string | null): { version: string | null; beads: Bead[] | null } {
  if (Array.isArray(answer)) return { version: null, beads: answer };
  if (answer.beads) return { version: answer.version, beads: answer.beads };
  if (known !== null && answer.version === known) return { version: known, beads: null };
  throw new Error("The task list came back without its tasks.");
}

/** Same board contents? Used to skip re-rendering on a poll that changed nothing. Walks the
 *  lists instead of serializing them: a poll every few seconds of a thousand-task list would
 *  otherwise make megabytes of garbage each time. */
export function sameBeads(a: Bead[] | undefined, b: Bead[]): boolean {
  return a !== undefined && sameJson(a, b);
}

/** Equal as JSON: a field set to undefined counts as absent, and field order doesn't matter. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    if (a.length !== other.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], other[i])) return false;
    return true;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  let fields = 0;
  for (const key in x) {
    if (!Object.hasOwn(x, key) || x[key] === undefined) continue;
    if (!Object.hasOwn(y, key) || !sameJson(x[key], y[key])) return false;
    fields++;
  }
  for (const key in y) if (Object.hasOwn(y, key) && y[key] !== undefined) fields--;
  return fields === 0;
}

/** bd's error when the folder has no beads database. */
export function isNoBeads(message: string): boolean {
  return /no beads database/i.test(message);
}

/**
 * Bead ids named in a chat reply, among the ids the board knows, in order of
 * first mention: the chat renders each as a chip that opens its card.
 */
export function beadIdsIn(text: string, known: Iterable<string>): string[] {
  return [...new Set(beadReferences(text, known).map(reference => reference.id))];
}

const ANY_MESSAGE = new RegExp(`\\b${MESSAGE_ID}\\b`, "g");
const FIRST_CITED = new RegExp(MESSAGE_CITATION);

/**
 * The chat messages beads cite, each mapped to the ids of the beads that cite it, in list order.
 * A Concierge that files an ask records the message's id in the bead's description ("Yoke msg
 * <id>"), so the chat can tie the ask to its beads even when the reply doesn't name them. Any
 * message-id-shaped token counts, with or without that prefix ("Yoke msg A and B" cites both);
 * the map is only ever read by real message ids.
 */
export function citedMessages(beads: Bead[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const b of beads) {
    for (const m of new Set((b.description ?? "").match(ANY_MESSAGE) ?? [])) {
      const ids = out.get(m);
      if (ids) ids.push(b.id);
      else out.set(m, [b.id]);
    }
  }
  return out;
}

/** The bead status a drop on each column sets. */
export const DROP_STATUS: Record<Column, string> = { backlog: "open", blocked: "blocked", in_progress: "in_progress", done: "closed" };

export function columnTitle(c: Column): string {
  return COLUMNS.find((x) => x.key === c)!.title;
}

const name = (b: Bead) => `${b.id} “${b.title || b.id}”`;

/** The Concierge's ticket for a card dropped on `to`: it tells whichever agent holds the bead. */
export function moveTicket(b: Bead, to: Column, reason = ""): string {
  const why = reason.trim() ? ` Reason: ${reason.trim()}` : "";
  const ask: Record<Column, string> = {
    backlog: "Tell whichever agent holds it to stop work on it.",
    blocked: `Tell whichever agent holds it to stop.${why}`,
    in_progress: "Start it, or have the agent that holds it resume.",
    done: "It's closed. Tell whichever agent holds it to stop.",
  };
  return `Moved ${name(b)} to ${columnTitle(to)} on the board. ${ask[to]}`;
}

/** The bead comment a move leaves. */
export function moveComment(to: Column, actor: string, reason = ""): string {
  return `Moved to ${columnTitle(to)} by ${actor}${reason.trim() ? `: ${reason.trim()}` : ""}`;
}

/** What dropping an epic card on a lane does. Its tasks decide Blocked and Done, so it moves
 *  only between Backlog and In progress: forward asks for its work to start, back stops it. */
export type EpicDrop =
  | { kind: "none" }
  | { kind: "refuse"; why: string }
  /** `tasks`: how many of its tasks wait in Backlog. */
  | { kind: "start"; tasks: number }
  /** Back to Backlog before any task started: the recorded start is taken back. */
  | { kind: "withdraw" }
  | { kind: "stop"; tasks: Bead[]; after: Column };

export function epicDrop(epic: Bead, to: Column, all: Bead[], byId: Map<string, Bead>): EpicDrop {
  const from = epicColumn(epic, all, byId);
  const started = epic.status === "in_progress";
  if (from === to) return to === "backlog" && started ? { kind: "withdraw" } : { kind: "none" };
  if (to === "blocked" || to === "done") return { kind: "refuse", why: `its tasks decide when it's ${columnTitle(to)}` };
  if (from === "blocked" || from === "done") return { kind: "refuse", why: `its tasks hold it in ${columnTitle(from)}` };
  const kids = all.filter((k) => k.parent === epic.id && !isEpic(k));
  if (to === "in_progress") {
    if (started) return { kind: "refuse", why: "it's already marked started, and it shows In progress once one of its tasks starts" };
    return { kind: "start", tasks: kids.filter((k) => columnOf(k, byId) === "backlog").length };
  }
  const tasks = kids.filter((k) => columnOf(k, byId) === "in_progress");
  if (!tasks.length) return { kind: "refuse", why: "none of its tasks is under way, so there's nothing to stop" };
  // Where it ends up once they stop; the stop also takes back the epic's own start.
  const stopped = new Set(tasks.map((t) => t.id));
  const rest = all.map((b) => (stopped.has(b.id) || b.id === epic.id ? { ...b, status: "open" } : b));
  const after = epicColumn({ ...epic, status: "open" }, rest, new Map(rest.map((b) => [b.id, b])));
  return { kind: "stop", tasks, after };
}

/** Whether two lists name the same tasks, in any order. */
export function sameTasks(a: Bead[], b: Bead[]): boolean {
  const ids = new Set(a.map((t) => t.id));
  return a.length === b.length && b.every((t) => ids.has(t.id));
}

const listed = (parts: string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);
const holder = (b: Bead) => (b.assignee?.trim() ? ` (${spelled(b.assignee.trim())})` : "");

/** The question asked before an epic goes back to Backlog: what stops, and where the epic ends up. */
export function epicStopQuestion(epic: Bead, tasks: Bead[], after: Column, noAgents = false): string {
  const one = tasks.length === 1;
  const names = listed(tasks.map((t) => `${beadLabel(t.id, false)} “${t.title || t.id}”${holder(t)}`));
  const stays = after === "backlog" ? "" : ` The epic stays ${columnTitle(after)}, since some of its tasks are done.`;
  return `Move ${beadLabel(epic.id, true)} back to Backlog? This stops work on ${tasks.length} ${one ? "task" : "tasks"}: ${names}. ${one ? "It goes" : "They go"} back to Backlog${noAgents ? "" : `, and the Concierge tells ${one ? "its agent" : "their agents"} to stop`}.${stays}`;
}

/** The Concierge's ticket when an epic is dragged to In progress. */
export function epicStartTicket(epic: Bead, tasks: number): string {
  return `Moved ${name(epic)} to In progress on the board. Start its work: ${tasks ? "pick up its tasks in Backlog." : "none of its tasks waits in Backlog, so plan what comes next."}`;
}

/** The Concierge's ticket when a start is taken back before any task started. */
export function epicWithdrawTicket(epic: Bead): string {
  return `Moved ${name(epic)} back to Backlog on the board before any of its tasks started. Don't start its work.`;
}

/** The Concierge's ticket when an epic is dragged back to Backlog, naming the tasks it stopped. */
export function epicStopTicket(epic: Bead, tasks: Bead[]): string {
  const one = tasks.length === 1;
  return `Moved ${name(epic)} back to Backlog on the board. Stop all work on it: ${listed(tasks.map((t) => `${name(t)}${holder(t)}`))} ${one ? "is" : "are"} back in Backlog. Tell ${one ? "its agent" : "their agents"} to stop.`;
}

/** The Concierge's ticket for a comment posted on a card. */
export function commentTicket(b: Bead, actor: string, text: string): string {
  return `${actor} commented on ${name(b)}:\n\n${text.trim()}\n\nPass it to whichever agent holds ${b.id}. Ask them to reply in a comment on that task in the project’s tracker.`;
}

/** A human-facing label; bd calls and stored bead identities keep the canonical id. */
export function beadLabel(id: string, epic?: boolean): string {
  if (epic === undefined) return id;
  const suffix = id.slice(id.lastIndexOf("-") + 1);
  return `${epic ? "epic" : "task"}-${suffix}`;
}

/** A comment bd took from this window, with how many like it the task listed when it was
 *  posted: it is bd's own once a read lists more than that. */
export interface Posted {
  comment: Comment;
  before: number;
}

const sameComment = (a: Comment, b: Comment) => a.author === b.author && a.text.trim() === b.text.trim();

export function posted(comment: Comment, listed: readonly Comment[]): Posted {
  return { comment, before: listed.filter((c) => sameComment(c, comment)).length };
}

/** The posted comments a read of the task doesn't list yet: a slow or failed read, or one that
 *  started before the write, would otherwise take a comment bd already holds off the task. */
export function unlisted(mine: readonly Posted[], listed: readonly Comment[]): Posted[] {
  return mine.filter((p) => listed.filter((c) => sameComment(c, p.comment)).length <= p.before);
}

/** One change of who is Accountable for a task, as the host's app logged it. */
export interface AccountableChange {
  at: number;
  by: string;
  before: string | null;
  after: string | null;
  /** The member id of `before` and of `after`, for a person kept by id. */
  before_id?: string;
  after_id?: string;
  /** The same person, who goes by another name now. */
  renamed?: boolean;
}

/** One change bd recorded to a task's status, priority, assignee or labels, or a claim of it, with
 *  who made it. A `label` change has the label taken off in `before` and the one put on in `after`;
 *  a `claim` has who claimed it in `after`. */
export interface FieldChange {
  at: string;
  by: string;
  field: string;
  before: string | null;
  after: string | null;
  /** What the closer wrote when the change closed it. */
  reason?: string;
}

/** A bd status as the task page names it: the Board column it moves a task to (`open` is
 *  Backlog, `closed` is Done), or its own words for one no column sets (`deferred`). */
function statusWords(s: string): string {
  const column = (Object.keys(DROP_STATUS) as Column[]).find((c) => DROP_STATUS[c] === s);
  return column ? columnTitle(column) : (s.charAt(0).toUpperCase() + s.slice(1)).replace(/_/g, " ");
}

/** What a field change says in the audit log, or null for a field it doesn't show. */
export function fieldChangeText(c: FieldChange): string | null {
  const was = (v: string | null, say: (v: string) => string) => (v === null ? "" : ` (was ${say(v)})`);
  switch (c.field) {
    case "status": {
      if (c.after === null) return null;
      const reason = c.reason?.trim().split("\n")[0] ?? "";
      const why = reason ? `: ${reason.length > 200 ? `${reason.slice(0, 199).trimEnd()}…` : reason}` : "";
      return `Status set to ${statusWords(c.after)}${was(c.before, statusWords)}${why}`;
    }
    case "priority":
      return c.after === null ? null : `Priority set to P${c.after}${was(c.before, (v) => `P${v}`)}`;
    case "assignee":
      return c.after === null ? `Unassigned${was(c.before, spelled)}` : `Assigned to ${spelled(c.after)}${was(c.before, spelled)}`;
    case "label":
      if (c.before !== null && c.after !== null) return `Label ${c.before} renamed to ${c.after}`;
      return c.after !== null ? `Label ${c.after} added` : c.before !== null ? `Label ${c.before} removed` : null;
    case "claim":
      return c.after === null ? null : `Claimed by ${spelled(c.after)}: In progress`;
    default:
      return null;
  }
}

/** A line of a task's audit log: what changed or what an agent noted, by whom and when. */
export interface AuditEntry {
  at: number;
  who: string;
  text: string;
  /** A recorded change (who is Accountable, a status, priority or assignee): plain text that
   *  holds people's names, not prose to render. */
  change?: true;
  /** How the epic or task was made: always the log's first line. */
  created?: true;
}

/** The line that starts an epic's or task's audit log: who made it, when, and the message that
 *  asked for it (the first message its description cites, as msg-<id> or "Yoke msg <id>"), or
 *  nothing when bd recorded neither who nor when. */
export function createdEntry(b: Pick<Bead, "issue_type" | "created_at" | "created_by" | "description">): AuditEntry | null {
  const at = Date.parse(b.created_at ?? "") || 0;
  if (!at && !b.created_by) return null;
  const made = `${b.issue_type === "epic" ? "Epic" : "Task"} created`;
  const msg = FIRST_CITED.exec(b.description ?? "");
  return { at, who: spelled(b.created_by ?? ""), text: msg ? `${made} from msg-${msg[1]}` : made, created: true };
}

/** What files a comment in the audit log: the preamble has agents start a status note, evidence
 *  or a handoff with it. */
const LOG_NOTE = /^\s*log[ \t]*:\s*/i;

/** A task's comments for its page. Only one marked "Log:" goes to the audit log, and not when it
 *  still asks something: a question mark, or "Unblock:" anywhere (agents write it mid-line too,
 *  where UNBLOCK doesn't look). All the rest stay in Comments. */
export function splitComments(all: readonly Comment[]): { comments: Comment[]; notes: Comment[] } {
  const isNote = (c: Comment) => LOG_NOTE.test(c.text) && !/unblock\s*:|\?/i.test(c.text);
  return {
    comments: all.filter((c) => !isNote(c)),
    notes: all.filter(isNote).map((c) => ({ ...c, text: c.text.replace(LOG_NOTE, "") })),
  };
}

/** A task's audit log, oldest first after the line saying how it was made: its log notes, each
 *  change of who is Accountable and each change bd recorded to its status, priority or assignee
 *  (`fields`), with any whose time is unknown last. When a change is between two
 *  people who share a name, each is told apart as the Accountable picker does: by `hint` (such as
 *  their role, from their member id), then the end of their id. */
export function auditLog(notes: readonly Comment[], changes: readonly AccountableChange[], hint: (id: string) => string | undefined = () => undefined, created: AuditEntry | null = null, fields: readonly FieldChange[] = []): AuditEntry[] {
  const accountable = (c: AccountableChange) => {
    const before = c.before === null ? null : arciPerson(c.before, c.before_id);
    const after = c.after === null ? null : arciPerson(c.after, c.after_id);
    const label = arciLabeller([before, after].filter((e) => e !== null), (e) => typeof e === "string" ? undefined : hint(e.id));
    const was = before === null ? "" : ` (was ${label(before)})`;
    return c.renamed ? `Changed their name from ${c.before}`
      : after ? `Made ${label(after)} Accountable${was}` : `Put Accountable back to the default${was}`;
  };
  const entries: AuditEntry[] = [
    ...notes.map((c) => ({ at: Date.parse(c.created_at ?? "") || 0, who: spelled(c.author), text: c.text })),
    ...changes.map((c) => ({ at: c.at, who: spelled(c.by), text: accountable(c), change: true as const })),
    ...fields.flatMap((c) => {
      const text = fieldChangeText(c);
      return text === null ? [] : [{ at: Date.parse(c.at) || 0, who: spelled(c.by), text, change: true as const }];
    }),
  ];
  const dated = entries.filter((e) => e.at).sort((a, b) => a.at - b.at);
  return [...(created ? [created] : []), ...dated, ...entries.filter((e) => !e.at)];
}
