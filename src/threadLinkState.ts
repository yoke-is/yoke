// Which threads' links take in nothing more, and why, as the Mac last said (`ThreadLink` in
// src-tauri/src/item_shares.rs). Apart from threadLinks.ts, which the Share dialog's publisher can't import.

/** Where a link stands once the Mac was sent its thread. */
export type ThreadLinkState = "current" | "later" | "private" | "too_large";

type Why = "private" | "too_large";
const stopped = new Map<string, Why>();
const watching = new Set<() => void>();

/** Notes where the link `key`, its project and item, stands. */
export function setStopped(key: string, stands: ThreadLinkState) {
  const before = stopped.get(key);
  if (stands === "private" || stands === "too_large") stopped.set(key, stands);
  else stopped.delete(key);
  if (stopped.get(key) !== before) for (const told of [...watching]) told();
}

export function keepStopped(live: (key: string) => boolean) {
  for (const key of stopped.keys()) if (!live(key)) stopped.delete(key);
}

/** Why the link to thread `id` takes in nothing more, if it doesn't: now, and as that changes. */
export const threadLinkStopped = (project: string, id: string) => ({
  now: (): Why | undefined => stopped.get(`${project}|${id}`),
  watch: (told: () => void) => {
    watching.add(told);
    return () => void watching.delete(told);
  },
});
