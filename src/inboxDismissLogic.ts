/** Which dismissed Inbox items stay hidden. A dismissal keeps what the item asked then, so an item
 *  that asks something new shows again and a repeat of the same ask doesn't. */

/** A dismissal that is over, or with `ask`, one of whose reasons only those are left. */
export interface Over {
  key: string;
  at: number;
  ask?: string;
}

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
  /** The words it is listed by. */
  title: string;
  /** Those words are from a line only the host sees. */
  hostOnly?: boolean;
  /** The project it is in, as listed. */
  where: string;
  /** What the core's log calls it: never what someone wrote, which would outlive its message. */
  logged: string;
  /** Why it is off the list, when the person didn't dismiss it. */
  why?: string;
  /** Lists it again where something else than a dismissal took it off. */
  release?: () => Promise<void>;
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

/** The dismissals that are over: the item asks something new, or `ended` says it stopped waiting.
 *  A project's row stands for several reasons, each of which can stop on its own: `left` says which of
 *  the dismissed ones still hold, and the rest are taken off the dismissal, so one that returns is new.
 *  While others show the row its dismissal stays, for the reasons that are left. */
export function overNow(dismissed: Iterable<Dismissed>, waiting: readonly DismissItem[], ended: (key: string) => boolean, left: (d: Dismissed) => string = (d) => d.ask ?? ""): Over[] {
  const now = new Map<string, DismissItem[]>();
  for (const i of waiting) now.set(i.key, [...(now.get(i.key) ?? []), i]);
  return [...dismissed].flatMap((d): Over[] => {
    const over = { key: d.key, at: d.at };
    if (kindOf(d.key) === "project" && d.ask) {
      const ask = left(d);
      return ask === d.ask ? [] : ask ? [{ ...over, ask }] : [over];
    }
    const items = now.get(d.key);
    return (items ? items.some((i) => !hides(d, i)) : ended(d.key)) ? [over] : [];
  });
}
