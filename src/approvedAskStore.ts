/** The tasks the person approved from the Inbox, kept on this Mac so each stays off the list until it
 *  asks something new or no longer waits. */
import { columnOf, type Bead } from "./boardLogic";

export interface ApprovedAsk {
  project: string;
  id: string;
  title: string;
  /** The Unblock note that was approved, as `askIn` words it. */
  ask: string;
  at: number;
}

const KEY = "yoke.inbox.approved";

type Store = Pick<Storage, "getItem" | "setItem">;

const ok = (v: unknown): v is ApprovedAsk => {
  const a = v as ApprovedAsk;
  return !!a && typeof a === "object" && typeof a.project === "string" && typeof a.id === "string" && typeof a.title === "string" && typeof a.ask === "string" && typeof a.at === "number";
};

/** The last text read and what it parsed to: the sidebar's count reads it on every draw. */
let parsed: { raw: string | null; list: ApprovedAsk[] } = { raw: null, list: [] };

export function approvedAsks(store: Store | undefined = globalThis.localStorage): ApprovedAsk[] {
  const raw = store?.getItem(KEY) ?? null;
  if (parsed.raw === raw) return parsed.list;
  let list: ApprovedAsk[] = [];
  try {
    const got: unknown = JSON.parse(raw ?? "[]");
    if (Array.isArray(got)) list = got.filter(ok);
  } catch {
    // Unreadable: nothing is known to be approved, so everything is listed.
  }
  parsed = { raw, list };
  return list;
}

function save(list: ApprovedAsk[], store: Store | undefined) {
  try {
    store?.setItem(KEY, JSON.stringify(list));
  } catch {
    // Storage is full: the task stays listed.
  }
}

const others = (a: Pick<ApprovedAsk, "project" | "id">, store: Store | undefined) => approvedAsks(store).filter((x) => x.project !== a.project || x.id !== a.id);

export function keepApproved(a: ApprovedAsk, store: Store | undefined = globalThis.localStorage) {
  save([...others(a, store), a], store);
}

export function dropApproved(a: Pick<ApprovedAsk, "project" | "id">, store: Store | undefined = globalThis.localStorage) {
  save(others(a, store), store);
}

/** Drop `project`'s approvals whose task is gone from `beads` or no longer waits. */
export function pruneApproved(project: string, beads: readonly Bead[], store: Store | undefined = globalThis.localStorage) {
  if (!approvedAsks(store).some((a) => a.project === project)) return;
  const byId = new Map(beads.map((b) => [b.id, b]));
  const left = approvedAsks(store).filter((a) => {
    const b = byId.get(a.id);
    return a.project !== project || (!!b && columnOf(b, byId) === "blocked");
  });
  if (left.length < approvedAsks(store).length) save(left, store);
}
