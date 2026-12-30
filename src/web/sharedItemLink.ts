import { takeFragment } from "./guest";

export interface BrowserSharedItem {
  project: string;
  kind: "message" | "task" | "epic";
  id: string;
}

const SHARED_ITEM_AFTER_SIGN_IN = "yoke.web.pendingSharedItem";

export function keepSharedItem(session: Pick<Storage, "setItem">, item: BrowserSharedItem) {
  session.setItem(SHARED_ITEM_AFTER_SIGN_IN, sharedItemFragment(item));
}

/** The shared item someone opened before signing in, taken from the tab. */
export function takeKeptSharedItem(session: Pick<Storage, "getItem" | "removeItem">): BrowserSharedItem | null {
  const kept = session.getItem(SHARED_ITEM_AFTER_SIGN_IN);
  session.removeItem(SHARED_ITEM_AFTER_SIGN_IN);
  return parseSharedItem(kept);
}

export function parseSharedItem(fragment: string | null): BrowserSharedItem | null {
  if (!fragment || fragment.length > 256) return null;
  const params = new URLSearchParams(fragment);
  if (params.size !== 3) return null;
  const project = params.get("room");
  const kind = params.get("kind");
  const id = params.get("id");
  if (!project || !/^[a-f0-9]{32}$/.test(project) || !id || id.length > 128) return null;
  if (kind === "message" && /^[A-Za-z0-9_-]+(?:#[0-9]+)?$/.test(id)) return { project, kind, id };
  if ((kind === "task" || kind === "epic") && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(id)) return { project, kind, id };
  return null;
}

export function sharedItemFragment(item: BrowserSharedItem): string {
  return new URLSearchParams({ room: item.project, kind: item.kind, id: item.id }).toString();
}

export function takeStartupLinks(location: Pick<Location, "href" | "hash" | "pathname">, history: Pick<History, "replaceState">) {
  const fragment = location.hash.slice(1);
  const invite = takeFragment(location, history);
  return location.pathname === "/"
    ? { invite: null, sharedItem: parseSharedItem(fragment) }
    : { invite, sharedItem: null };
}
