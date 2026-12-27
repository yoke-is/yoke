// Which thread is open beside the chat, and which ones were read.

let open: { project: string; root: string; /** The reply to bring into view. */ show?: string } | null = null;

export const openThread = (project: string) => (open?.project === project ? open : null);
/** The open thread is another project's: its chat is off the page while `project`'s is shown. */
export const threadElsewhere = (project: string) => !!open && open.project !== project;
export function setThread(project: string, root: string, show?: string) {
  open = { project, root, show };
}
export function dropThread(): boolean {
  const was = !!open;
  open = null;
  return was;
}

/** The open thread's chat is off the page: another view or screen is shown. */
let left = false;
export const setThreadLeft = (is: boolean) => { left = is; };
/** What opens the chat for something in the channel (Help's greeting, a request just sent) calls this
 *  before the chat is drawn: a thread left open there would cover it and take the message box. One
 *  open on screen stays. Going back to the chat by itself, or to its message box, brings the thread
 *  back, with the box in it. */
export function closeThreadLeft() {
  if (!left) return;
  dropThread();
  closeThreadList();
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
/** Close the list unless a thread of its own project is open, whichever project is on screen. */
export function closeThreadListAlone() {
  if (open?.project !== listed) listed = null;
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

/** The thread each project's message box writes in: absent for the channel itself. What the box holds
 *  is kept under the project's id; what it holds elsewhere there waits under `parked`. */
export const places = new Map<string, string>();
export const placeOf = (project: string) => places.get(project) ?? "";
export const parked = (project: string, place: string) => `${project}\0${place}`;
/** Where what belongs to the box in `place` is kept now. */
export const heldAt = (project: string, place: string) => (placeOf(project) === place ? project : parked(project, place));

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
  left = false;
  listed = null;
  pick = null;
  places.clear();
  cache.clear();
}
