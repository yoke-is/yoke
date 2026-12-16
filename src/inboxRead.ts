/** Each person's inbox read cursors (see `Cursor`), kept on this Mac apart for each person who
 *  signs in to it. */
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
  // A cursor saved in any other shape (an older time, a bare key) starts that project over.
  const ok = (v: unknown): v is Cursors[string] => !!v && typeof v === "object" && typeof (v as Cursors[string]).k === "string" && typeof (v as Cursors[string]).n === "number";
  return Object.fromEntries(Object.entries(mine).filter(([, v]) => ok(v))) as Cursors;
}

/** Set some projects' cursors and save them; returns the viewer's cursors after. */
export function saveCursors(viewer: Author, to: Cursors, store: Store | undefined = globalThis.localStorage): Cursors {
  const everyone = all(store);
  const mine = { ...readCursors(viewer, store) };
  let moved = false;
  for (const [p, key] of Object.entries(to)) {
    if (mine[p]?.k !== key.k || mine[p]?.n !== key.n) {
      mine[p] = key;
      moved = true;
    }
  }
  if (moved) store?.setItem(KEY, JSON.stringify({ ...everyone, [whose(viewer)]: mine }));
  return mine;
}
