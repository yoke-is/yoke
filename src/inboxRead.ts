/** Each person's inbox read cursors: project id → the time of the last message they've seen there.
 *  Kept on this Mac, apart for each person who signs in to it. */
import type { Author } from "./thread";

const KEY = "yoke.inbox.read";

type Store = Pick<Storage, "getItem" | "setItem">;

const whose = (viewer: Author) => (viewer.role === "host" ? "host" : `guest:${viewer.id ?? ""}`);

export function readCursors(viewer: Author, store: Store | undefined = globalThis.localStorage): Record<string, number> {
  try {
    const all = JSON.parse(store?.getItem(KEY) ?? "{}") as Record<string, Record<string, number>>;
    const mine = all[whose(viewer)];
    return mine && typeof mine === "object" ? { ...mine } : {};
  } catch {
    return {};
  }
}

/** Move cursors forward (never back) and save them. */
export function advanceCursors(viewer: Author, to: Record<string, number>, store: Store | undefined = globalThis.localStorage): Record<string, number> {
  let all: Record<string, Record<string, number>> = {};
  try {
    all = JSON.parse(store?.getItem(KEY) ?? "{}") ?? {};
  } catch {
    all = {};
  }
  const mine = { ...(all[whose(viewer)] ?? {}) };
  let moved = false;
  for (const [p, at] of Object.entries(to)) {
    if (!(p in mine) || at > mine[p]) {
      mine[p] = at;
      moved = true;
    }
  }
  if (moved) store?.setItem(KEY, JSON.stringify({ ...all, [whose(viewer)]: mine }));
  return mine;
}
