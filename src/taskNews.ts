/** Task news for the Inbox: a task the host is Accountable for or Informed on became blocked or
 *  done. A banner or notice says so once and is easily missed, so each change also waits here
 *  until the host opens it, and leaves once it no longer holds. Kept on this Mac, but for a project
 *  that moved to its server, whose news only this window has. */
import type { Bead } from "./boardLogic";
import { taskState, type TaskChange } from "./arciNotice";
import { hasMoved, savable, withHeld } from "./movedProjects";

export interface TaskNews {
  project: string;
  id: string;
  title: string;
  to: TaskChange["to"];
  why: "accountable" | "informed";
  at: number;
}

const KEY = "yoke.inbox.tasks";
/** The most kept. News of a project since removed is never pruned by a read of its tasks, so past
 *  the cap it goes first, before the oldest news of projects still here. */
const MOST = 200;

type Store = Pick<Storage, "getItem" | "setItem">;

const ok = (v: unknown): v is TaskNews => {
  const n = v as TaskNews;
  return !!n && typeof n === "object" && typeof n.project === "string" && typeof n.id === "string" && typeof n.title === "string"
    && (n.to === "blocked" || n.to === "done") && (n.why === "accountable" || n.why === "informed") && typeof n.at === "number";
};

/** The news of moved projects, by the store it is kept out of. */
const held = new WeakMap<Store, TaskNews[]>();

/** The last text read and what it came to with what was held: the sidebar reads the news on every draw. */
let parsed: { raw: string | null; held: TaskNews[] | undefined; list: TaskNews[] } | null = null;

/** The news waiting, newest first. */
export function readTaskNews(store: Store | undefined = globalThis.localStorage): TaskNews[] {
  const raw = store?.getItem(KEY) ?? null;
  const more = store && held.get(store);
  if (parsed?.raw === raw && parsed.held === more) return parsed.list;
  const list = withHeld(savedIn(raw), more ?? []);
  list.sort((a, b) => b.at - a.at);
  parsed = { raw, held: more, list };
  return list;
}

function savedIn(raw: string | null): TaskNews[] {
  try {
    const got: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(got) ? got.filter(ok) : [];
  } catch {
    return [];
  }
}

function save(all: TaskNews[], store: Store | undefined, live?: ReadonlySet<string>): boolean {
  let list = all;
  if (list.length > MOST && live) {
    const room = Math.max(0, MOST - list.filter((n) => live.has(n.project)).length);
    let gone = 0;
    list = list.filter((n) => live.has(n.project) || gone++ < room);
  }
  list = list.slice(0, MOST);
  const before = readTaskNews(store);
  if (list.length === before.length && list.every((n, i) => n === before[i])) return false;
  put(list, store);
  return true;
}

function put(list: readonly TaskNews[], store: Store | undefined) {
  if (!store) return;
  held.set(store, list.filter((n) => hasMoved(n.project)));
  store.setItem(KEY, JSON.stringify(savable(list, savedIn(store.getItem(KEY)))));
}

/** Take the news of projects known to have moved out of the store, and put back that of any that hasn't. */
export function holdMovedNews(store: Store | undefined = globalThis.localStorage) {
  const all = readTaskNews(store);
  if (all.some((n) => hasMoved(n.project)) || (store && held.get(store)?.length)) put(all, store);
}

/** Keep what the host was just told in `project`; a task's newer change replaces its older one.
 *  `live` names the projects still in Yoke, whose news outlasts a removed project's at the cap.
 *  True when the news changed. */
export function addTaskNews(project: string, told: readonly { change: Pick<TaskChange, "id" | "title" | "to">; why: TaskNews["why"] }[], now: number, store: Store | undefined = globalThis.localStorage, live?: ReadonlySet<string>): boolean {
  if (!told.length) return false;
  const fresh = told.map(({ change, why }) => ({ project, id: change.id, title: change.title, to: change.to, why, at: now }));
  const replaced = new Set(fresh.map((n) => n.id));
  return save([...fresh, ...readTaskNews(store).filter((n) => n.project !== project || !replaced.has(n.id))], store, live);
}

/** Drop `project`'s news that no longer holds: its task is gone from `beads`, or isn't blocked or
 *  done any more. True when the news changed. */
export function pruneTaskNews(project: string, beads: readonly Bead[], store: Store | undefined = globalThis.localStorage): boolean {
  const byId = new Map(beads.map((b) => [b.id, b]));
  return save(readTaskNews(store).filter((n) => {
    if (n.project !== project) return true;
    const b = byId.get(n.id);
    return !!b && taskState(b, byId) === n.to;
  }), store);
}

/** The host has seen these: they leave the Inbox. All of them when `which` is left out. */
export function seenTaskNews(which?: readonly Pick<TaskNews, "project" | "id">[], store: Store | undefined = globalThis.localStorage): boolean {
  if (!which) return save([], store);
  const gone = new Set(which.map((n) => `${n.project}|${n.id}`));
  return save(readTaskNews(store).filter((n) => !gone.has(`${n.project}|${n.id}`)), store);
}
