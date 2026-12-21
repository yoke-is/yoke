/** The questions each person marked answered without writing back, by project: kept on this Mac
 *  apart for each person who signs in to it, so a restart keeps them. A mark only stops the
 *  question counting as waiting (see `waitingAsks`); nothing is sent to its agent. */
import type { Author } from "./thread";

const KEY = "yoke.answered";
/** Marks kept per project, newest last: older questions have long left the thread. */
const MAX = 200;

type Store = Pick<Storage, "getItem" | "setItem">;
type All = Record<string, Record<string, string[]>>;

const whose = (viewer: Author) => (viewer.role === "host" ? "host" : `guest:${viewer.id ?? ""}`);
const NONE: ReadonlySet<string> = new Set();

/** The last text read from each store and what it parsed to: a draw reads marks often, and parses
 *  only when the text changed. */
const parsed = new WeakMap<object, { raw: string | null; all: All; sets: Map<string, ReadonlySet<string>> }>();

function read(store: Store | undefined): { all: All; sets: Map<string, ReadonlySet<string>> } {
  if (!store) return { all: {}, sets: new Map() };
  const raw = store.getItem(KEY);
  const last = parsed.get(store);
  if (last && last.raw === raw) return last;
  let all: All = {};
  try {
    const got = JSON.parse(raw ?? "{}");
    if (got && typeof got === "object" && !Array.isArray(got)) all = got;
  } catch {
    all = {};
  }
  const next = { raw, all, sets: new Map<string, ReadonlySet<string>>() };
  parsed.set(store, next);
  return next;
}

/** The keys (`eventKey`, as the chat draws a question) `viewer` marked answered in `project`. The
 *  same set is given back while nothing changed, so a caller can cache on it. */
export function answeredIn(viewer: Author, project: string, store: Store | undefined = globalThis.localStorage): ReadonlySet<string> {
  const { all, sets } = read(store);
  const id = `${whose(viewer)}\0${project}`;
  const known = sets.get(id);
  if (known) return known;
  const keys = all[whose(viewer)]?.[project];
  const set = Array.isArray(keys) ? new Set(keys.filter((k): k is string => typeof k === "string")) : NONE;
  sets.set(id, set);
  return set;
}

/** Mark the question `key` in `project` answered for `viewer`, or take the mark off (`on` false). */
export function setAnswered(viewer: Author, project: string, key: string, on: boolean, store: Store | undefined = globalThis.localStorage): void {
  if (!store) return;
  const { all } = read(store);
  const mine = { ...(all[whose(viewer)] ?? {}) };
  const keys = [...answeredIn(viewer, project, store)].filter((k) => k !== key);
  if (on) keys.push(key);
  mine[project] = keys.slice(-MAX);
  try {
    store.setItem(KEY, JSON.stringify({ ...all, [whose(viewer)]: mine }));
  } catch {
    // Storage full or refused: the mark can't be kept, and the question keeps counting.
  }
}
