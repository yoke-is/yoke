/** The merge approvals the Inbox last listed, kept on this Mac so that one whose project has since
 *  left Yoke is still shown, as unavailable, until the person marks it handled. Those of a project that
 *  moved to its server only this window has. */
import { columnOf, type Bead } from "./boardLogic";
import { hasMoved, savable, withHeld } from "./movedProjects";

export interface KeptAsk {
  project: string;
  id: string;
  title: string;
  /** `repo` is owner/name once GitHub's address for it is known, else as the agent wrote it. */
  prs: { repo: string | null; number: number }[];
  /** When the person marked it handled; Undo clears it. */
  handled?: number;
}

const KEY = "yoke.inbox.mergeAsks";
/** How long a handled one stays listed, for Undo. */
const UNDO_MS = 24 * 60 * 60_000;

type Store = Pick<Storage, "getItem" | "setItem">;

const ok = (v: unknown): v is KeptAsk => {
  const a = v as KeptAsk;
  return !!a && typeof a === "object" && typeof a.project === "string" && typeof a.id === "string" && typeof a.title === "string"
    && Array.isArray(a.prs) && a.prs.every((p) => !!p && typeof p.number === "number" && (p.repo === null || typeof p.repo === "string"))
    && (a.handled === undefined || typeof a.handled === "number");
};

/** The asks of moved projects, by the store they are kept out of. */
const held = new WeakMap<Store, KeptAsk[]>();

/** The last text read and what it came to with what was held: the sidebar's count reads it on every draw. */
let parsed: { raw: string | null; held: KeptAsk[] | undefined; list: KeptAsk[] } | null = null;

export function keptAsks(store: Store | undefined = globalThis.localStorage): KeptAsk[] {
  const raw = store?.getItem(KEY) ?? null;
  const more = store && held.get(store);
  if (parsed?.raw === raw && parsed.held === more) return parsed.list;
  const list = withHeld(savedIn(raw), more ?? []);
  parsed = { raw, held: more, list };
  return list;
}

function savedIn(raw: string | null): KeptAsk[] {
  try {
    const got: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(got) ? got.filter(ok) : [];
  } catch {
    return [];
  }
}

function save(list: KeptAsk[], store: Store | undefined) {
  if (JSON.stringify(list) !== JSON.stringify(keptAsks(store))) put(list, store);
}

function put(list: readonly KeptAsk[], store: Store | undefined) {
  if (!store) return;
  held.set(store, list.filter((a) => hasMoved(a.project)));
  try {
    store.setItem(KEY, JSON.stringify(savable(list, savedIn(store.getItem(KEY)))));
  } catch {
    // Storage is full: the Inbox still lists what it can read now.
  }
}

/** Take the asks of projects known to have moved out of the store, and put back those of any that hasn't. */
export function holdMovedAsks(store: Store | undefined = globalThis.localStorage) {
  const all = keptAsks(store);
  if (all.some((a) => hasMoved(a.project)) || (store && held.get(store)?.length)) put(all, store);
}

/** Keep `asks` as all that `project` is asking now. */
export function keepAsks(project: string, asks: readonly KeptAsk[], store: Store | undefined = globalThis.localStorage) {
  save([...keptAsks(store).filter((a) => a.project !== project), ...asks], store);
}

/** Drop `project`'s asks whose task is gone from `beads` or no longer waits. */
export function pruneAsks(project: string, beads: readonly Bead[], store: Store | undefined = globalThis.localStorage) {
  if (!keptAsks(store).some((a) => a.project === project)) return;
  const byId = new Map(beads.map((b) => [b.id, b]));
  save(keptAsks(store).filter((a) => {
    if (a.project !== project) return true;
    const b = byId.get(a.id);
    return !!b && columnOf(b, byId) === "blocked";
  }), store);
}

const past = (a: KeptAsk, now: number) => a.handled !== undefined && now - a.handled >= UNDO_MS;

/** Mark one handled, or not (Undo). Those past their Undo go. */
export function setAskHandled(ask: Pick<KeptAsk, "project" | "id">, handled: boolean, now: number, store: Store | undefined = globalThis.localStorage) {
  save(keptAsks(store).filter((a) => !past(a, now)).map((a) => {
    if (a.project !== ask.project || a.id !== ask.id) return a;
    const { handled: _, ...rest } = a;
    return handled ? { ...rest, handled: now } : rest;
  }), store);
}

/** The kept asks whose project isn't among `projects`, unhandled ones first; a handled one leaves
 *  a day after it was. */
export function orphanAsks(projects: readonly string[], now: number, store: Store | undefined = globalThis.localStorage): KeptAsk[] {
  const here = new Set(projects);
  return keptAsks(store)
    .filter((a) => !here.has(a.project) && !past(a, now))
    .sort((a, b) => Number(a.handled !== undefined) - Number(b.handled !== undefined));
}
