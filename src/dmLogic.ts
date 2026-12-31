/** Direct messages between two people in a shared project, as the window shows them. The Rust side
 *  (dm.rs) keeps, orders and counts them; this decides what each line and the Inbox say. */

/** One message as `dm_conversation` gives it. `when` is this Mac's clock: what `dm_read` takes. */
export interface DmMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  at: number;
  got?: number;
  /** A picture sent with the words, as a data URL; `dm_conversations` leaves it out, and
   *  `dm_conversation` does for the messages it is told the window has. */
  picture?: string;
  /** For one this person sent: the other person's app has it. */
  delivered: boolean;
  /** For one this person sent with a picture: the other person's app has the words, and hasn't said it has the picture. */
  picture_unconfirmed?: boolean;
  when: number;
}

export interface DmConversation {
  with: string;
  last: DmMessage;
  /** Messages from the other person newer than what this person last read. */
  unread: number;
}

/** `me` is null until the relay has named this person in the project. */
export interface DmList {
  me: string | null;
  conversations: DmConversation[];
}

export interface DmThread {
  me: string | null;
  messages: DmMessage[];
}

/** What the window says under one message: only this person's own say whether they arrived. */
export function deliveryOf(m: DmMessage, me: string | null): "Delivered" | "Delivered, but the picture isn't confirmed" | "Not delivered yet" | null {
  if (!me || m.from !== me) return null;
  if (!m.delivered) return "Not delivered yet";
  return m.picture_unconfirmed ? "Delivered, but the picture isn't confirmed" : "Delivered";
}

/** Before this person's first message to someone, the window says a sent one can't be recalled. */
export function firstSend(messages: readonly DmMessage[], me: string | null): boolean {
  return !messages.some((m) => m.from === me);
}

/** The `when` to mark read up to: the newest message from the other person, or null when there is
 *  none newer than `read` (what was last marked). */
export function readUpTo(messages: readonly DmMessage[], me: string | null, read = 0): number | null {
  let at = 0;
  for (const m of messages) if (m.from !== me && m.when > at) at = m.when;
  return at > read ? at : null;
}

/** Whether this person may write to `other`: a Viewer can only answer, and since they can't start
 *  one, any conversation they have was started by the other person. */
export function mayWrite(viewer: boolean, list: DmList | undefined, other: string): boolean {
  return !viewer || !!list?.conversations.some((c) => c.with === other);
}

export interface DmInboxItem {
  project: string;
  projectName: string;
  with: string;
  who: string;
  text: string;
  at: number;
  unread: number;
}

/** Each conversation with unread messages, newest first. */
export function unreadDms(
  lists: ReadonlyMap<string, DmList>,
  projects: readonly { id: string; name: string }[],
  name: (project: string, member: string) => string,
): DmInboxItem[] {
  const out: DmInboxItem[] = [];
  for (const p of projects) {
    for (const c of lists.get(p.id)?.conversations ?? []) {
      if (c.unread > 0) out.push({ project: p.id, projectName: p.name, with: c.with, who: name(p.id, c.with), text: c.last.text, at: c.last.when, unread: c.unread });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Whether two reads of a project's conversations differ in anything the window shows. */
export function sameList(a: DmList | undefined, b: DmList): boolean {
  return !!a && JSON.stringify(a) === JSON.stringify(b);
}

/** Message id → its picture, for each message of `t` with one. */
export function picturesOf(t: DmThread | null): Map<string, string> {
  return new Map((t?.messages ?? []).flatMap((m) => (m.picture ? [[m.id, m.picture] as const] : [])));
}

/** `t` with the pictures its read left out because the window had them. */
export function withPictures(t: DmThread, had: ReadonlyMap<string, string>): DmThread {
  return { ...t, messages: t.messages.map((m) => (!m.picture && had.has(m.id) ? { ...m, picture: had.get(m.id) } : m)) };
}

/** Whether two reads of a conversation show the same. A kept message's picture never changes, so
 *  only whether it has one is compared. */
export function sameThread(a: DmThread, b: DmThread): boolean {
  const plain = (t: DmThread) => JSON.stringify(t, (k, v) => (k === "picture" ? !!v : v));
  return plain(a) === plain(b);
}

/** The conversation a window with no Inbox opens: the newest with unread messages, else the
 *  newest; with how many conversations have unread messages. Null when there is none. */
export function guestDmPick(lists: ReadonlyMap<string, DmList>): { project: string; with: string; unread: number } | null {
  let best: { project: string; c: DmConversation } | null = null;
  let unread = 0;
  for (const [project, list] of lists) {
    for (const c of list.conversations) {
      if (c.unread > 0) unread++;
      const better = !best
        || (c.unread > 0 && best.c.unread === 0)
        || ((c.unread > 0) === (best.c.unread > 0) && c.last.when > best.c.last.when);
      if (better) best = { project, c };
    }
  }
  return best ? { project: best.project, with: best.c.with, unread } : null;
}

export interface DmRow {
  with: string;
  unread: number;
  current: boolean;
}

/** A project's conversations as rows above its channels: newest first, the open one marked. */
export function dmRows(list: DmList | undefined, open: string | null): DmRow[] {
  return [...(list?.conversations ?? [])]
    .sort((a, b) => b.last.when - a.last.when)
    .map((c) => ({ with: c.with, unread: c.unread, current: c.with === open }));
}
