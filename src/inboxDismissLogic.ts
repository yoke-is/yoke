/** Which dismissed Inbox items stay hidden. A dismissal keeps what the item asked then, so an item
 *  that asks something new shows again and a repeat of the same ask doesn't. */

/** One Inbox item as dismissing sees it. */
export interface DismissItem {
  /** The same item each time it is listed, whichever section lists it. */
  key: string;
  /** What it asks, as a fingerprint, or several with spaces between when it asks several things: ""
   *  when it says nothing more than its key, and undefined until what it asks has been read. */
  ask?: string;
  /** When what it asks was written, when that is known. */
  askAt?: number;
  /** When it last began waiting, for an item that can stop and start again. */
  since?: number;
  /** For a project, whose reasons are read in parts: whether all of them have been. */
  whole?: boolean;
  /** The words it is listed by. */
  title: string;
  /** The project it is in, as listed. */
  where: string;
  /** What the core's log calls it: never what someone wrote, which would outlive its message. */
  logged: string;
}

/** A dismissal as the core keeps it (src-tauri/src/inbox_dismissed.rs). */
export interface Dismissed {
  key: string;
  ask: string | null;
  at: number;
  title: string;
}

/** A short stand-in for `text`, spacing aside: a change anywhere in it changes this. */
export function fingerprint(text: string): string {
  const said = text.replace(/\s+/g, " ").trim();
  if (!said) return "";
  // Two 32-bit hashes, since every draw of the badge makes these.
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < said.length; i++) {
    const c = said.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return [a, b, said.length].map((n) => (n >>> 0).toString(36)).join("-");
}

/** An item's key: its kind, then what tells it from others of that kind. */
export const itemKey = (kind: string, ...parts: (string | number)[]) => [kind, ...parts].join("|");

/** The kind a key was made for. */
export const kindOf = (key: string) => key.split("|", 1)[0];

/** Whether dismissal `d` still hides `item`. */
export function hides(d: Dismissed | null | undefined, item: DismissItem): boolean {
  if (!d) return false;
  if (item.since !== undefined && item.since > d.at) return false;
  // Not read yet, or it says nothing: nothing new is known to be asked.
  if (!item.ask) return true;
  // Dismissed before what it asked was read: only something written since is new.
  if (d.ask === null) return item.askAt === undefined || item.askAt <= d.at;
  // Fewer things asked than then is nothing new.
  const asked = new Set(d.ask.split(" "));
  return item.ask.split(" ").every((one) => asked.has(one));
}

/** Whether something that was asked when `d` was made no longer is. */
function cleared(d: Dismissed, item: DismissItem): boolean {
  const asked = new Set(item.ask?.split(" "));
  return !!d.ask && d.ask.split(" ").some((one) => !asked.has(one));
}

/** The dismissals that are over: the item asks something new, or `ended` says it stopped waiting.
 *  Why a project needs the person is put together from several reads, and after a launch an agent at a
 *  prompt reads as blocked at first: such a row shows while it asks more, and its dismissal ends
 *  once it stops, or once something dismissed cleared while it asks more. */
export function overNow(dismissed: Iterable<Dismissed>, waiting: readonly DismissItem[], ended: (key: string) => boolean): Dismissed[] {
  const now = new Map<string, DismissItem[]>();
  for (const i of waiting) now.set(i.key, [...(now.get(i.key) ?? []), i]);
  return [...dismissed].filter((d) => {
    const items = now.get(d.key);
    return items ? items.some((i) => !hides(d, i) && (kindOf(d.key) !== "project" || (!!i.whole && cleared(d, i)))) : ended(d.key);
  });
}
