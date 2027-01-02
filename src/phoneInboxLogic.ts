import { newMessageId } from "./messageIdLogic";

/** The paired phone's copy of the Mac's Inbox. Writes name only capabilities the Mac
 * published for that revision of an item; the phone cannot supply a command or target. */
export interface PhoneInboxItem {
  id: string;
  revision: string;
  project: string;
  section: string;
  title: string;
  body: string;
  /** Who it is from or what kind it is, beside its project: "Maple asks". */
  from?: string;
  /** What a row shows in place of the title, now that `from` says who: the question alone. */
  ask?: string;
  /** The line under it: what is recommended, or the start of a message. */
  line?: string;
  /** When it came (ms); none when the Mac doesn't know. */
  at?: number;
  /** Already dealt with, and listed only for its Undo. */
  settled?: true;
  /** The message it came from, for the project's chat on the phone. */
  chat?: { project: string; message: string };
  /** An open detail can outlive its unread row without appearing in the Inbox twice. */
  listed?: false;
  /** Reads held by paired phones; this metadata does not change action capabilities. */
  views?: string[];
  /** The Mac can reread this item after it leaves the unread list. */
  reopenable?: true;
  /** `quick`: the row shows all it answers, so it can be pressed there without opening the item. */
  actions: { id: string; label: string; text?: true; quick?: true }[];
}

export interface PhoneInboxAction {
  item: string;
  revision: string;
  action: string;
  text?: string;
  view?: string;
}

export interface PhoneInboxEntry extends Omit<PhoneInboxItem, "revision" | "actions"> {
  actions: { id: string; label: string; text?: true; quick?: true; run(text: string): Promise<void> }[];
  refresh?: () => PhoneInboxEntry | null;
  /** Local read policy can keep an unanswered task in the Inbox. */
  canMarkRead?: boolean;
  /** Source identities matter even when two saved messages have identical words. */
  version?: string;
  /** Local metadata for reopening this read after the Mac window reloads. */
  source?: unknown;
}

/** A phone's text detail names a picture instead of printing its encoded bytes. */
export const phoneInboxText = (text: string) => text.replace(/^\s*!\[([^\]\n]*)\]\((?:data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}|yoke-image:[A-Za-z0-9.]+)\)\s*$/gm, (_, alt: string) => `[Image: ${alt || "attached image"}]`);

/** Whether a row can show all of `text`, so an answer given there is to words the person could read. */
export const fitsRow = (text: string) => text.length <= 200 && !/\n|!\[|<img\b/i.test(text.trim());

/** Keeps callbacks on the Mac, never in the room. Rebuild before each action so a closed
 * question or changed recommendation cannot be answered from an old phone screen. */
export function phoneInbox(entries: () => PhoneInboxEntry[], saved: { remember?(entry: PhoneInboxEntry): void; restore?(id: string): PhoneInboxEntry | null; forget?(): void; release?(id: string): void } = {}) {
  const session = newMessageId();
  let nextRevision = 0;
  const revisions = new Map<string, { content: string; revision: string }>();
  const open = new Map<string, { entry: PhoneInboxEntry; until: number }>();
  const drop = (view: string) => {
    const lease = open.get(view);
    open.delete(view);
    if (lease && ![...open.values()].some((v) => v.entry.id === lease.entry.id)) saved.release?.(lease.entry.id);
  };
  const currentEntries = () => {
    for (const [view, lease] of open) if (lease.until <= Date.now()) drop(view);
    const listed = new Map(entries().map((entry) => [entry.id, entry]));
    const all = new Map(listed);
    for (const [view, lease] of open) {
      const saved = lease.entry;
      const live = listed.get(saved.id);
      const base = live ?? saved;
      let next = base.refresh?.() ?? (live ? base : null);
      if (!next) { drop(view); continue; }
      if (!next.refresh && base.refresh) next = { ...next, refresh: base.refresh };
      lease.entry = next;
      all.set(next.id, live ? next : { ...next, listed: false, actions: next.actions.filter((a) => ["read", "seen", "comment"].includes(a.id)) });
    }
    return [...all.values()];
  };
  const items = () => {
    const list = currentEntries();
    const viewsByItem = new Map<string, string[]>();
    for (const [view, lease] of open) {
      const views = viewsByItem.get(lease.entry.id) ?? [];
      views.push(view); viewsByItem.set(lease.entry.id, views);
    }
    const present = new Set(list.map((i) => i.id));
    for (const id of revisions.keys()) if (!present.has(id)) revisions.delete(id);
    return list.map(({ actions, refresh, version, source, canMarkRead: _canMarkRead, ...item }) => {
      const views = viewsByItem.get(item.id) ?? [];
      const published = { ...item, views, ...(refresh || source ? { reopenable: true as const } : {}), title: phoneInboxText(item.title), body: phoneInboxText(item.body), ...(item.ask === undefined ? {} : { ask: phoneInboxText(item.ask) }), ...(item.line === undefined ? {} : { line: phoneInboxText(item.line) }), actions: [...actions.map(({ run: _, ...action }) => action), { id: "open", label: "Open" }, { id: "close", label: "Close" }, { id: "keep", label: "Keep open" }] };
      const { views: _views, ...capability } = published;
      const content = JSON.stringify([version, capability]);
      let saved = revisions.get(item.id);
      if (saved?.content !== content) {
        saved = { content, revision: `${session}:${++nextRevision}` };
        revisions.set(item.id, saved);
      }
      return { ...published, revision: saved!.revision };
    });
  };
  const busy = new Set<string>();
  return {
    items,
    clear() { for (const view of open.keys()) drop(view); revisions.clear(); saved.forget?.(); },
    async act(request: PhoneInboxAction): Promise<void> {
      // Closing only releases this phone view; it never acts on the item's contents.
      if (request.action === "close") {
        if (request.view && open.get(request.view)?.entry.id === request.item) drop(request.view);
        return;
      }
      if (request.action === "keep") {
        const lease = request.view ? open.get(request.view) : null;
        if (lease?.entry.id !== request.item || lease.until <= Date.now()) throw new Error("This view expired. Open it again.");
        lease.until = Date.now() + 90_000;
        return;
      }
      if (request.action === "open") {
        if (!request.view || request.view.length > 128) throw new Error("Open this item again from the phone.");
        const live = currentEntries().find((i) => i.id === request.item);
        const restored = live ?? saved.restore?.(request.item);
        if (!restored || restored.id !== request.item) throw new Error("This item is no longer available on the Mac.");
        const entry = live ? restored : { ...restored, listed: false as const, refresh: restored.refresh ?? (() => saved.restore?.(request.item) ?? null), actions: restored.actions.filter((a) => ["read", "seen", "comment"].includes(a.id)) };
        const previous = open.get(request.view)?.entry.id;
        open.set(request.view, { entry, until: Date.now() + 90_000 });
        if (previous && previous !== entry.id && ![...open.values()].some((v) => v.entry.id === previous)) saved.release?.(previous);
        saved.remember?.(entry);
        const read = entry.actions.find((a) => a.id === "read");
        if (read) await read.run("");
        return;
      }
      const current = items().find((i) => i.id === request.item);
      if (!current || current.revision !== request.revision) throw new Error("This item changed on the Mac. Open its latest copy before acting.");
      const entry = currentEntries().find((i) => i.id === request.item);
      if (!entry) throw new Error("This item is no longer available.");
      const ownView = request.view && open.get(request.view)?.entry.id === entry.id;
      if (entry.listed === false && !ownView) throw new Error("This view is closed. Open an item from the Inbox again.");
      // A row swiped away names no view; one that names a view must still hold it.
      if (request.action === "seen" && !ownView && request.view) throw new Error("This view is closed. Open the item again.");
      const action = entry?.actions.find((a) => a.id === request.action);
      if (!action) throw new Error("That action is no longer available.");
      if (action.text && !request.text?.trim()) throw new Error("Write a comment first.");
      if (!action.text && request.text) throw new Error("This action doesn't take a comment.");
      if (busy.has(current.id)) throw new Error("An action on this item is still in progress.");
      busy.add(current.id);
      try {
        await action.run(request.text?.trim() ?? "");
        if (!["seen", "read"].includes(action.id)) revisions.delete(current.id);
      }
      finally { busy.delete(current.id); }
    },
  };
}
