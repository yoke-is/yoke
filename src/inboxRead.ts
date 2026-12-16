/** Each person's inbox read cursors: project id → the key of the last event they've seen there.
 *  Kept on this Mac, apart for each person who signs in to it. */
import type { Author } from "./thread";
import type { Cursors } from "./inboxLogic";

const KEY = "yoke.inbox.read";

type Store = Pick<Storage, "getItem" | "setItem">;

const whose = (viewer: Author) => (viewer.role === "host" ? "host" : `guest:${viewer.id ?? ""}`);

function all(store: Store | undefined): Record<string, Cursors> {
  try {
    const v = JSON.parse(store?.getItem(KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function readCursors(viewer: Author, store: Store | undefined = globalThis.localStorage): Cursors {
  const mine = all(store)[whose(viewer)];
  if (!mine || typeof mine !== "object") return {};
  // Only keys: a cursor saved as anything else (an older time) starts that project over.
  return Object.fromEntries(Object.entries(mine).filter(([, v]) => typeof v === "string"));
}

/** Set some projects' cursors and save them; returns the viewer's cursors after. */
export function saveCursors(viewer: Author, to: Cursors, store: Store | undefined = globalThis.localStorage): Cursors {
  const everyone = all(store);
  const mine = { ...readCursors(viewer, store) };
  let moved = false;
  for (const [p, key] of Object.entries(to)) {
    if (mine[p] !== key) {
      mine[p] = key;
      moved = true;
    }
  }
  if (moved) store?.setItem(KEY, JSON.stringify({ ...everyone, [whose(viewer)]: mine }));
  return mine;
}
