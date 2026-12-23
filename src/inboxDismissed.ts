/** What the person dismissed from their Inbox. The core keeps it, with who and when
 *  (src-tauri/src/inbox_dismissed.rs); this window shows a change at once and puts it back when it
 *  wasn't saved. Dismissing hides an item in the Inbox and changes nothing else. */
import { call, render, state } from "./app";
import { hides, kindOf, overNow, type DismissItem, type Dismissed, type Over } from "./inboxDismissLogic";

let saved = new Map<string, Dismissed>();
/** Changes on their way to the core, by item: what each one makes it. */
const sending = new Map<string, { to: Dismissed | null }>();
/** Dismissals being ended or cut down, so a redraw doesn't ask twice. */
const ending = new Set<string>();
/** One change goes at a time, so an Undo never lands before what it undoes. */
let last: Promise<void> = Promise.resolve();
let loaded = false;
let loading = false;
/** The item dismissed last, for the Undo offered right after. */
let latest: DismissItem | null = null;
let problem = "";

const RETRY_MS = 30_000;
const UNREAD = "What you dismissed couldn't be read, so everything is listed.";

const kept = (key: string) => (sending.has(key) ? sending.get(key)!.to : saved.get(key) ?? null);

/** Whether the Inbox leaves `item` out: the person dismissed it, and it asks nothing new. */
export const isDismissed = (item: DismissItem) => hides(kept(item.key), item);

/** Whether any item of `kind` is dismissed. */
export const anyDismissed = (kind: string) => [...saved.keys(), ...sending.keys()].some((key) => kindOf(key) === kind && !!kept(key));

export const dismissNotice = () => ({ latest, problem });

/** The Undo offered right after a dismissal ends once the person leaves the Inbox. */
export function endDismissNotice() {
  latest = null;
  if (loaded) problem = "";
}

const take = (got: unknown) => {
  if (!Array.isArray(got)) throw new Error("Invalid dismissals");
  saved = new Map((got as Dismissed[]).map((d) => [d.key, d]));
};

function send(item: DismissItem, dismissed: boolean) {
  const change = { to: dismissed ? { key: item.key, ask: item.ask ?? null, at: Date.now(), title: item.logged } : null };
  sending.set(item.key, change);
  problem = "";
  last = last.then(async () => {
    try {
      take(await call<Dismissed[]>("inbox_dismiss", { item: { key: item.key, ask: item.ask ?? null, title: item.logged }, dismissed }));
      loaded = true;
    } catch {
      problem = dismissed ? `“${item.title}” wasn't dismissed. Try again.` : `“${item.title}” wasn't put back. Try again.`;
      if (dismissed && latest?.key === item.key) latest = null;
    }
    if (sending.get(item.key) === change) sending.delete(item.key);
    render();
  });
  render();
}

export function dismiss(item: DismissItem) {
  latest = item;
  send(item, true);
}

export function putBack(item: DismissItem) {
  if (latest?.key === item.key) latest = null;
  send(item, false);
}

const asking = (o: Over) => `${o.at} ${o.key} ${o.ask ?? ""}`;

/** Forget each dismissal, or each part of one, that is over, so the same ask counts as new if it comes later. */
export function settleDismissed(waiting: readonly DismissItem[], ended: (key: string) => boolean, left: (d: Dismissed) => string) {
  const over = overNow([...saved.values()].filter((d) => !sending.has(d.key)), waiting, ended, left).filter((o) => !ending.has(asking(o)));
  if (!over.length) return;
  for (const o of over) ending.add(asking(o));
  last = last.then(async () => {
    try {
      take(await call<Dismissed[]>("inbox_dismissed_end", { over }));
      for (const o of over) ending.delete(asking(o));
      render();
    } catch {
      setTimeout(() => over.forEach((o) => ending.delete(asking(o))), RETRY_MS);
    }
  });
}

/** Read what was dismissed, again until it can be read. */
export async function loadDismissed() {
  if (loaded || loading || state.role !== "host") return;
  loading = true;
  // In line with the changes, so a slow read never replaces what a later one saved.
  last = last.then(async () => {
    try {
      take(await call<Dismissed[]>("inbox_dismissed"));
      loaded = true;
      problem = "";
    } catch {
      if (!loaded) problem = UNREAD;
    }
    loading = false;
    render();
  });
  await last;
}

export function startDismissed() {
  void loadDismissed();
  const again = setInterval(() => (loaded ? clearInterval(again) : void loadDismissed()), RETRY_MS);
}
