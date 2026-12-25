/** What the person dismissed from their Inbox. The core keeps it, with who and when
 *  (src-tauri/src/inbox_dismissed.rs); this window shows a change at once and puts it back when it
 *  wasn't saved. Dismissing hides an item in the Inbox and changes nothing else. */
import { call, render, state } from "./app";
import { hides, kindOf, overNow, type DismissItem, type Dismissed, type Over } from "./inboxDismissLogic";

/** The Inbox, as a place to dismiss from; any other is a project's id. */
export const INBOX = "";

let saved = new Map<string, Dismissed>();
/** Changes on their way to the core, by item: what each one makes it. */
const sending = new Map<string, { to: Dismissed | null }>();
/** Dismissals being ended or cut down, so a redraw doesn't ask twice. */
const ending = new Set<string>();
/** One change goes at a time, so an Undo never lands before what it undoes. */
let last: Promise<void> = Promise.resolve();
let loaded = false;
let loading = false;
/** What was dismissed last, by one press, for the Undo offered right after. */
let latest: readonly DismissItem[] = [];
/** The last change that wasn't saved, and whether it has been on screen: one that fails once the
 *  person has left waits there. */
let failed: { items: readonly DismissItem[]; dismissed: boolean; seen: boolean } | null = null;
/** Whether what was dismissed couldn't be read. */
let unread = false;
/** Where that was pressed: the Inbox, or a project whose person panel lists checklist items. */
let place: string = INBOX;
/** Whether a panel has shown the notice since the last redraw began. */
let shown = false;

const RETRY_MS = 30_000;
const UNREAD = "What you dismissed couldn't be read, so everything is listed.";

const kept = (key: string) => (sending.has(key) ? sending.get(key)!.to : saved.get(key) ?? null);

/** Whether the Inbox leaves `item` out: the person dismissed it, and it asks nothing new. */
export const isDismissed = (item: DismissItem) => hides(kept(item.key), item);

/** Whether `item` was dismissed before `when`. */
export const dismissedBefore = (item: DismissItem, when: number) => isDismissed(item) && kept(item.key)!.at < when;

/** Whether any item of `kind` is dismissed. */
export const anyDismissed = (kind: string) => [...saved.keys(), ...sending.keys()].some((key) => kindOf(key) === kind && !!kept(key));

/** The notice as `at` shows it: its own, and in the Inbox also that nothing could be read. `back` is
 *  what its button puts back, `undo` when that is the last dismissal. Only what is still dismissed counts: an item can stop waiting, or ask
 *  something new, while the notice is up. */
export function dismissNotice(at: string): { problem: string; back: readonly DismissItem[]; undo: boolean } {
  if (place !== at) return { problem: at === INBOX && unread ? UNREAD : "", back: [], undo: false };
  shown = true;
  const off = (items: readonly DismissItem[]) => items.filter((i) => kept(i.key));
  if (failed) {
    failed.seen = true;
    const items = failed.dismissed ? failed.items : off(failed.items);
    if (items.length) return { problem: `${named(items)} ${items.length === 1 ? "wasn't" : "weren't"} ${failed.dismissed ? "dismissed" : "put back"}. Try again.`, back: failed.dismissed ? off(latest) : items, undo: failed.dismissed };
  }
  const back = off(latest);
  return { problem: unread && !back.length ? UNREAD : "", back, undo: true };
}

/** Before each redraw: the notice ends once the person leaves the Inbox, or the panel it is in. */
export function endDismissNotice(inInbox: boolean) {
  if (place === INBOX ? !inInbox : !shown) {
    latest = [];
    if (failed?.seen) failed = null;
    place = INBOX;
  }
  shown = false;
}

const take = (got: unknown) => {
  if (!Array.isArray(got)) throw new Error("Invalid dismissals");
  saved = new Map((got as Dismissed[]).map((d) => [d.key, d]));
};

/** Items by what the person reads them as: one by its words, several by how many. */
export const named = (items: readonly DismissItem[]) => (items.length === 1 ? `“${items[0].title}”` : `${items.length} items`);

function send(items: readonly DismissItem[], dismissed: boolean) {
  const rows = items.map(({ key, ask, logged }) => ({ key, ask: ask ?? null, title: logged }));
  const changes = rows.map((i) => ({ to: dismissed ? { ...i, at: Date.now() } : null }));
  rows.forEach((i, n) => sending.set(i.key, changes[n]));
  failed = null;
  last = last.then(async () => {
    try {
      take(await call<Dismissed[]>("inbox_dismiss", { items: rows, dismissed }));
      loaded = true;
      unread = false;
    } catch {
      // One changed again since is what that change makes it.
      const wrong = items.filter((i, n) => sending.get(i.key) === changes[n]);
      failed = wrong.length ? { items: wrong, dismissed, seen: false } : null;
      if (dismissed && latest === items) latest = [];
    }
    rows.forEach((i, n) => { if (sending.get(i.key) === changes[n]) sending.delete(i.key); });
    render();
  });
  render();
}

export function dismiss(items: readonly DismissItem[], at: string) {
  latest = items;
  place = at;
  shown = true;
  send(items, true);
}

/** List `items` again, whether a dismissal or something else took them off. */
export async function putBack(items: readonly DismissItem[]) {
  latest = latest.filter((i) => !items.some((x) => x.key === i.key));
  const mine = items.filter((i) => kept(i.key));
  if (mine.length) send(mine, false);
  await Promise.all(items.map((i) => i.release?.()));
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
      unread = false;
    } catch {
      if (!loaded) unread = true;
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
