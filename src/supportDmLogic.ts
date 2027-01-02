// Messages with Yoke's customer success group, as yoke.is lists them (src-tauri/src/support_dm.rs):
// merging each page into what was read before, and what the Inbox shows as unread. No state here.

import { spelled } from "./spelledName";

export interface SupportMessage {
  id: number;
  from: "me" | "them";
  body: string;
  created_at: string;
}

export interface SupportConversation {
  id: number;
  /** "user" when this person wrote first; "member" when they answer as one of the group. */
  as: "user" | "member";
  /** The other person: a member by handle and name, a writer by name only. */
  with: { handle?: string; name: string };
  /** For a member: whether they stopped this writer's messages. */
  blocked?: boolean;
  messages: SupportMessage[];
}

export interface SupportPage {
  member: string | null;
  conversations: SupportConversation[];
  last: number;
  next: number | null;
}

export interface SupportMember {
  handle: string;
  name: string;
}

/** `known` with `page` laid over it: new messages appended once each, in id order, and each
 *  conversation's other fields as the page has them. Newest conversation first. */
export function mergePage(known: SupportConversation[], page: SupportConversation[]): SupportConversation[] {
  const byId = new Map(known.map((c) => [c.id, { ...c, messages: [...c.messages] }]));
  for (const c of page) {
    const had = byId.get(c.id);
    if (!had) {
      byId.set(c.id, { ...c, messages: [...c.messages].sort((a, b) => a.id - b.id) });
      continue;
    }
    const seen = new Set(had.messages.map((m) => m.id));
    const messages = [...had.messages, ...c.messages.filter((m) => !seen.has(m.id))].sort((a, b) => a.id - b.id);
    byId.set(c.id, { ...had, ...c, messages });
  }
  const newest = (c: SupportConversation) => c.messages.at(-1)?.id ?? 0;
  return [...byId.values()].sort((a, b) => newest(b) - newest(a));
}

export interface SupportInboxItem {
  conversation: number;
  who: string;
  text: string;
  at: number;
  unread: number;
}

/** Each conversation with messages from the other person after what this person read (`read`, the
 *  last message id read per conversation), newest first. What they wrote themselves counts as read. */
export function unreadSupport(convs: SupportConversation[], read: Record<string, number>): SupportInboxItem[] {
  return convs.flatMap((c) => {
    const mine = c.messages.filter((m) => m.from === "me").at(-1)?.id ?? 0;
    const after = Math.max(read[String(c.id)] ?? 0, mine);
    const fresh = c.messages.filter((m) => m.from === "them" && m.id > after);
    const last = fresh.at(-1);
    if (!last) return [];
    return [{ conversation: c.id, who: spelled(c.with.name), text: last.body, at: Date.parse(last.created_at) || 0, unread: fresh.length }];
  });
}

export interface BlockedPerson {
  conversation: number;
  who: string;
  /** The last thing they wrote; null once yoke.is has deleted their messages. */
  text: string | null;
}

/** The people this member of the group blocked, whether or not anything of theirs is unread or kept. */
export const blockedPeople = (convs: SupportConversation[]): BlockedPerson[] =>
  convs.filter((c) => c.blocked).map((c) => ({ conversation: c.id, who: spelled(c.with.name), text: c.messages.filter((m) => m.from === "them").at(-1)?.body ?? null }));

/** The member Help's "Send a DM to @DROdio" writes to: the one named DROdio, else no one, since the
 *  offer's words name DROdio. */
export const founderOf = (members: SupportMember[]): SupportMember | null =>
  members.find((m) => spelled(m.name) === "DROdio") ?? null;
