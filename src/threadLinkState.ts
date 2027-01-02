// Which threads' links take in nothing more, and why, as the Mac last said (`ThreadLink` in
// src-tauri/src/item_shares.rs). Apart from threadLinks.ts, which the Share dialog's publisher can't import.

/** Where a link stands once the Mac was sent its thread. */
export type ThreadLinkState = "current" | "later" | "private" | "too_large";

const stopped = new Map<string, "private" | "too_large">();

/** Notes where the link `key`, its project and item, stands. */
export function setStopped(key: string, stands: ThreadLinkState) {
  if (stands === "private" || stands === "too_large") stopped.set(key, stands);
  else stopped.delete(key);
}

export function keepStopped(live: (key: string) => boolean) {
  for (const key of stopped.keys()) if (!live(key)) stopped.delete(key);
}

export const threadLinkStopped = (project: string, id: string) => stopped.get(`${project}|${id}`);
