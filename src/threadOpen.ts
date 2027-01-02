// Which thread is open beside the chat, and which ones were read.
import { GENERAL } from "./channelsLogic";

let open: { project: string; root: string; /** The reply to bring into view. */ show?: string; /** Put the keyboard in it. */ focus?: boolean } | null = null;

export const openThread = (project: string) => (open?.project === project ? open : null);
export function setThread(project: string, root: string, show?: string) {
  open = { project, root, show };
}
export function dropThread(): boolean {
  const was = !!open;
  open = null;
  return was;
}

/** The project whose list of threads, or New chat page, is shown in place of its channel. */
let listed: string | null = null;
let writing: string | null = null;
export const threadsListed = (project: string) => listed === project;
export const newChatShown = (project: string) => writing === project;
export function listThreads(project: string) {
  open = null;
  writing = null;
  listed = project;
}
export function showNewChat(project: string) {
  open = null;
  listed = null;
  writing = project;
}
/** Back to the channel, from either page. */
export function closeThreadList() {
  listed = null;
  writing = null;
}

/** How the list of threads is shown, in every project: `all` or only the unread, and those that
 *  @-mention the viewer first or the newest reply first. The last pick is remembered. */
export interface ThreadsPick { all: boolean; mentions: boolean }
const PICK = "yoke.threads-list";
let pick: ThreadsPick | null = null;
export function threadsPick(): ThreadsPick {
  if (pick) return pick;
  let saved: Partial<ThreadsPick> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(PICK) ?? "null");
  } catch { /* Unreadable or no storage: as at first. */ }
  return (pick = { all: saved?.all === true, mentions: saved?.mentions === true });
}
export function pickThreads(change: Partial<ThreadsPick>) {
  pick = { ...threadsPick(), ...change };
  try {
    localStorage.setItem(PICK, JSON.stringify(pick));
  } catch { /* Kept for this session only. */ }
}

const pinKey = (project: string) => `yoke.threads-pinned.${project}`;
/** The threads the person pinned, by their first message, the newest pin first. Read each time, so
 *  another window's pins count. */
export function pinnedThreads(project: string): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(pinKey(project)) ?? "[]");
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}
export function pinThread(project: string, root: string, on: boolean) {
  const rest = pinnedThreads(project).filter((id) => id !== root);
  try {
    localStorage.setItem(pinKey(project), JSON.stringify((on ? [root, ...rest] : rest).slice(0, 500)));
  } catch { /* No storage: the button stays as it was. */ }
}

/** Where each project's message box writes: a thread, by its first message's id, or a channel
 *  (`channelSpot`). What the box holds is kept under the project's id; what it holds elsewhere there
 *  waits under `parked`. */
export const places = new Map<string, string>();
/** A channel as a place: no message id starts with #. */
export const channelSpot = (channel: string) => `#${channel}`;
export const spotOf = (project: string) => places.get(project) ?? channelSpot(GENERAL);
/** The thread the box writes in; empty in a channel. */
export const placeOf = (project: string) => (spotOf(project).startsWith("#") ? "" : spotOf(project));
export const parked = (project: string, spot: string) => `${project}\0${spot}`;
/** Where what belongs to the box in `spot` is kept now. */
export const heldAt = (project: string, spot: string) => (spotOf(project) === spot ? project : parked(project, spot));
/** The same, for the box in `thread`, or in `channel` with none. */
export const heldIn = (project: string, thread: string, channel: string) => heldAt(project, thread || channelSpot(channel));

/** `since`: what came before threads were first shown here counts as read. */
interface Read { since: number; at: Record<string, number> }
const KEEP = 500;
const cache = new Map<string, Read>();
const key = (project: string) => `yoke.threads-read.${project}`;
function readsOf(project: string): Read {
  let r = cache.get(project);
  if (r) return r;
  try {
    const saved = JSON.parse(localStorage.getItem(key(project)) ?? "null") as Read | null;
    if (saved && typeof saved.since === "number" && saved.at && typeof saved.at === "object") r = saved;
  } catch { /* Unreadable or no storage: start again. */ }
  if (!r) save(project, (r = { since: Date.now(), at: {} }));
  cache.set(project, r);
  return r;
}
function save(project: string, r: Read) {
  try {
    localStorage.setItem(key(project), JSON.stringify(r));
  } catch { /* Kept for this session only. */ }
}
export function threadUnread(project: string, root: string, last: number): boolean {
  const r = readsOf(project);
  return last > (r.at[root] ?? r.since);
}
export function markThreadRead(project: string, root: string, last: number) {
  if (!threadUnread(project, root, last)) return;
  const r = readsOf(project);
  r.at[root] = last;
  const ids = Object.keys(r.at);
  if (ids.length > KEEP) {
    ids.sort((a, b) => r.at[a] - r.at[b]);
    for (const id of ids.slice(0, ids.length - KEEP)) {
      r.since = Math.max(r.since, r.at[id]);
      delete r.at[id];
    }
  }
  save(project, r);
}

/** The threads each person chose to follow in a project, by the id of the message each hangs from. Only
 *  ids are kept: one whose messages are gone, or out of the person's sight, lists nothing. A thread they
 *  can see again is followed still, so nothing here is dropped for being absent. */
const followKey = (project: string) => `yoke.threads-followed.${project}`;
/** What this session keeps when storage refuses it. */
const unsaved = new Map<string, string>();
let readFollows: { project: string; raw: string | null; by: Record<string, string[]> } | null = null;
/** Read again each time, since another window of Yoke can have changed it. */
function followsOf(project: string): Record<string, string[]> {
  let raw = unsaved.get(project) ?? null;
  try {
    raw ??= localStorage.getItem(followKey(project));
  } catch { /* No storage. */ }
  if (readFollows?.project === project && readFollows.raw === raw) return readFollows.by;
  let by: Record<string, string[]> = {};
  try {
    const saved = JSON.parse(raw ?? "{}");
    if (saved && typeof saved === "object") by = Object.fromEntries(Object.entries(saved).filter((e): e is [string, string[]] => Array.isArray(e[1])));
  } catch { /* Unreadable: none. */ }
  readFollows = { project, raw, by };
  return by;
}
export const followedThreads = (project: string, person: string): ReadonlySet<string> => new Set(followsOf(project)[person]);
export function followThread(project: string, person: string, root: string, on: boolean) {
  const by = followsOf(project);
  const rest = (by[person] ?? []).filter((id) => id !== root);
  const raw = JSON.stringify({ ...by, [person]: on ? [...rest, root] : rest });
  try {
    localStorage.setItem(followKey(project), raw);
    unsaved.delete(project);
  } catch {
    unsaved.set(project, raw);
  }
}
export function resetThreads() {
  open = null;
  listed = null;
  writing = null;
  pick = null;
  places.clear();
  cache.clear();
  unsaved.clear();
  readFollows = null;
}
