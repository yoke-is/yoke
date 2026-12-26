// Which thread is open beside the chat, and which ones were read.
import { GENERAL } from "./channelsLogic";

let open: { project: string; root: string; /** The reply to bring into view. */ show?: string } | null = null;

export const openThread = (project: string) => (open?.project === project ? open : null);
export function setThread(project: string, root: string, show?: string) {
  open = { project, root, show };
}
export function dropThread(): boolean {
  const was = !!open;
  open = null;
  return was;
}

/** The project whose list of threads is shown in place of its channel. */
let listed: string | null = null;
export const threadsListed = (project: string) => listed === project;
export function listThreads(project: string) {
  open = null;
  listed = project;
}
export function closeThreadList() {
  listed = null;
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
export function resetThreads() {
  open = null;
  listed = null;
  places.clear();
  cache.clear();
}
