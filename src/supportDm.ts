// Messages with Yoke's customer success group in the window: read now and then from yoke.is, the
// conversation open in the side panel, and Help's Send DM and an @mention of a member, which open it. The Rust side
// (support_dm.rs) makes each request with the person's own sign-in.
import { closeSelf, openSelf } from "./selfDm";
import { sendDmAt, startSendDm, TO_SELF, toTeam } from "./sendDm";
import { call, render } from "./app";
import { toast } from "./components/toast";
import { provideHelpOffer } from "./help";
import { provideSupportMention } from "./supportTeam";
import { plainSentence } from "./logic";
import { SOON } from "./renderSoon";
import { spelled } from "./spelledName";
import { blockedPeople, founderOf, mergePage, unreadSupport, type BlockedPerson, type SupportConversation, type SupportInboxItem, type SupportMember, type SupportPage } from "./supportDmLogic";

const POLL_MS = 30_000;
const READ_KEY = "yoke.support-dm.read";

let conversations: SupportConversation[] = [];
let last = 0;
/** This person's handle when they are in the group. */
let member: string | null = null;
/** Every handle this person has had: a team lookup from before they left the group can still list one. */
const handles = new Set<string>();
/** Whether this account's messages were read at all: until then `member` isn't known. */
let everRead = false;
/** The group as last looked up for Send DM. */
let team: SupportMember[] = [];
/** The account all of the above belongs to: undefined before the first read, null signed out. */
let owner: string | null | undefined;
/** Who is signed in now, by user id. */
let accountOf: () => string | null = () => null;
/** Why the last read failed, until a read works. */
let readError: string | null = null;

/** What the panel shows: a conversation, or a member being written to for the first time. */
export interface SupportOpen {
  conversation: number | null;
  to: { handle: string; name: string } | null;
  /** The words the box starts with, once. */
  prefill: string;
  /** Why the last read or send failed, shown in the panel. */
  error: string | null;
  sending: boolean;
  /** The conversation this one replaced, which yoke.is had deleted: the panel stays the same one. */
  replaced?: number;
  /** Picked in a message box: the caret goes to this one at the next draw. */
  toBox?: boolean;
}
let open: SupportOpen | null = null;

/** Each account keeps its own marks, so another one signing in on this Mac starts from its own. */
const readKey = () => `${READ_KEY}.${owner}`;

const reads = (): Record<string, number> => {
  if (!owner) return {};
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(readKey()) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};

export const supportReadError = (): string | null => readError;

const onKnown = new Set<(account: string) => void>();
/** Run `claim` when an account becomes known where none was: what was typed until then is its own,
 *  and never a later account's. */
export function whenKnown(claim: (account: string) => void): void {
  onKnown.add(claim);
}

/** Forget everything read for another account (or none) the moment the signed-in one changes:
 *  nothing of one person's messages stays on screen for the next, and the next reads its own from
 *  the start. */
function sameAccount(): string | null {
  const who = accountOf();
  if (who !== owner) {
    // Only another account's panel goes: one opened before the sign-in was known, or signed out, stays.
    if (owner) open = null;
    conversations = [];
    last = 0;
    member = null;
    handles.clear();
    everRead = false;
    team = [];
    readError = null;
    if (who && !owner) for (const claim of onKnown) claim(who);
    owner = who;
    // A new account reads its messages now, not at the next tick, and a Send DM that couldn't find
    // the team while no one was known looks again.
    if (who) {
      queueMicrotask(kick);
      const o = open;
      if (o && !o.to && o.conversation === null) queueMicrotask(() => { if (open === o) void writeToFounder(o.prefill); });
    }
  }
  return who;
}
export const supportMember = (): string | null => member;
/** The account the messages in memory belong to. */
export const supportAccount = (): string | null => owner ?? null;

/** What the panel shows, for the account signed in now. */
export function supportOpen(): SupportOpen | null {
  sameAccount();
  return open;
}

/** The open conversation, as last read. */
export function openConversation(): SupportConversation | null {
  const o = open;
  if (!o) return null;
  return conversations.find((c) => (o.conversation !== null ? c.id === o.conversation : o.to && c.as === "user" && c.with.handle === o.to.handle)) ?? null;
}

/** Conversations with messages from the other person this one hasn't read. */
export function unreadSupportMessages(): SupportInboxItem[] {
  sameAccount();
  return unreadSupport(conversations, reads());
}

/** The people this member of the group blocked; no one once they have left it, though what was read
 *  before is still in memory. */
export function blockedSupport(): BlockedPerson[] {
  sameAccount();
  return member ? blockedPeople(conversations) : [];
}

/** Mark conversation `id` read up to its newest message. */
export function markSupportRead(id: number): void {
  if (!owner) return;
  const c = conversations.find((x) => x.id === id);
  const newest = c?.messages.at(-1)?.id;
  if (!newest) return;
  const r = reads();
  if ((r[String(id)] ?? 0) >= newest) return;
  r[String(id)] = newest;
  globalThis.localStorage?.setItem(readKey(), JSON.stringify(r));
}

const failed = (e: unknown, words: string) => plainSentence(call, e, { from: "Yoke", failed: words });

/** Forget what people wrote to this person as one of the group, once they have left it. */
function leaveGroup(): void {
  const gone = conversations.filter((c) => c.as === "member");
  if (!gone.length) return;
  conversations = conversations.filter((c) => c.as !== "member");
  const shown = gone.find((c) => c.id === open?.conversation);
  if (!shown) return;
  open = null;
  toast(`You're no longer on the Yoke team, so your conversation with ${spelled(shown.with.name)} closed.`, { plain: true });
}

/** Read what came since the last read. Resolves with an error sentence, or null. */
export async function refreshSupport(): Promise<string | null> {
  const me = sameAccount();
  if (!me) return null;
  try {
    for (;;) {
      // The core reads only with `me`'s own token, and answers null when someone else is signed in
      // then: a switch away and back while this was out can't hand `me` another account's page.
      const page = await call<SupportPage | null>("support_dm_list", { expectedUser: me, after: last });
      // Signed out, or in as someone else, while the read was out: it isn't theirs.
      if (!page || sameAccount() !== me) return null;
      const joined = member === null && page.member !== null && last > 0;
      member = page.member;
      if (member) handles.add(member);
      everRead = true;
      conversations = mergePage(conversations, page.conversations);
      if (!member) leaveGroup();
      // Back in the group: what was forgotten on leaving comes only with a read from the start.
      if (joined) {
        last = 0;
        continue;
      }
      last = Math.max(last, page.last);
      if (page.next === null) break;
    }
  } catch (e) {
    if (sameAccount() !== me) return null;
    return (readError = failed(e, "Yoke couldn't read your messages from yoke.is."));
  }
  readError = null;
  const o = open;
  if (o && o.conversation === null && o.to) {
    const c = openConversation();
    if (c) o.conversation = c.id;
  }
  return null;
}

let polling = false;
/** A read now, when polling runs. */
let kick: () => void = () => {};

/** Whose messages these are: the signed-in person's user id, or null. */
export function setSupportAccount(account: () => string | null): void {
  accountOf = account;
}

/** Everything a read can change on screen. */
const readState = () => JSON.stringify([owner, member, readError, conversations, open?.conversation]);

/** Whether the open conversation has messages not marked read: one drawn while the window was in
 *  the background is marked at a later draw. */
const openUnread = () => open?.conversation != null && unreadSupport(conversations, reads()).some((i) => i.conversation === open?.conversation);

/** Read every half minute; a slow read is never stacked on, but one asked for meanwhile runs after it.
 *  Signed out, nothing leaves the Mac: the Rust side has no token to send. While everything is
 *  stopped, Stop refuses the read (stop.rs). */
export function startSupportPolling(account: () => string | null): void {
  setSupportAccount(account);
  let again = false;
  const tick = () => {
    if (polling) {
      again = true;
      return;
    }
    polling = true;
    // As this read starts: signing out and in, or a send, may have changed and drawn it since the last.
    const before = readState();
    void refreshSupport().then(() => {
      if (readState() !== before || openUnread()) render(SOON);
    }).finally(() => {
      polling = false;
      if (again) {
        again = false;
        tick();
      }
    });
  };
  kick = tick;
  tick();
  setInterval(tick, POLL_MS);
}

/** The Yoke team as Send DM last found it, without this person. */
export const supportTeammates = (): SupportMember[] => (sameAccount() ? team.filter((m) => !handles.has(m.handle)) : []);

/** Whether this person is the founder, whose Send DM opens their own notes. */
export const isFounder = (): boolean => !!sameAccount() && member !== null && founderOf(team)?.handle === member;

/** Open conversation `id`; the panel marks it read once it is on screen. */
export function openSupportConversation(id: number): void {
  closeSelf();
  sendDmAt(null);
  open = { conversation: id, to: null, prefill: "", error: null, sending: false };
}

/** Write to `to`: their conversation with this person, or a new one. */
export function openSupportTo(to: SupportMember, prefill: string): void {
  closeSelf();
  sendDmAt(null);
  const had = conversations.find((c) => c.as === "user" && c.with.handle === to.handle);
  open = { conversation: had?.id ?? null, to, prefill, error: null, sending: false };
}

export function closeSupport(): void {
  open = null;
  closeSelf();
  // Every project conversation opens through here too (openDm).
  sendDmAt(null);
}

/** The person's notes to themselves, in place of a Yoke team conversation. */
export function writeToSelf(): void {
  const me = sameAccount();
  if (!me) return;
  open = null;
  openSelf(me);
}

// Also while the sign-in can't be checked yet (launch, offline): it doesn't say they are signed out.
const SIGN_IN = "Yoke needs to know who is signed in to write to the Yoke team. Check that you're signed in, then try again.";

/** Help's Send DM: the founder, found in the group's list, or for the founder their notes to themselves. */
export async function writeToFounder(prefill: string): Promise<void> {
  const finding: SupportOpen = { conversation: null, to: null, prefill, error: null, sending: false };
  // Whose it is is settled first: a first look at the account must not see this panel as one
  // left from before the sign-in was known, and look for the team a second time.
  const me = sameAccount();
  open = finding;
  closeSelf();
  startSendDm(prefill);
  if (!me) {
    finding.error = SIGN_IN;
    render();
    return;
  }
  render();
  try {
    const found = await call<{ members: SupportMember[] }>("support_dm_team", { expectedUser: me });
    // Whether this person is on the team, the founder included, comes with their messages.
    const unread = everRead ? null : await refreshSupport();
    if (sameAccount() !== me) return;
    team = found.members;
    // Closed, or another conversation opened, while the list was on its way: that stays, and its To
    // now lists the team.
    if (open !== finding) return render();
    if (unread && !everRead) {
      finding.error = unread;
      return render();
    }
    const to = founderOf(supportTeammates());
    if (isFounder()) {
      sendDmAt(TO_SELF);
      writeToSelf();
    } else if (to) {
      // Why an earlier send failed, when its words came back while the team was looked up.
      const why = finding.error;
      openSupportTo(to, prefill);
      if (open) open.error = why;
      sendDmAt(toTeam(to.handle));
    } else finding.error = "No one on the Yoke team can take messages here yet. Create a ticket instead.";
  } catch (e) {
    if (open === finding) finding.error = failed(e, "Yoke couldn't reach the Yoke team.");
  }
  render();
}

/** A member picked after @: their conversation, with nothing written for them. One already open with
 *  them stays as it is, a send on its way included. */
function writeToMember(to: SupportMember): void {
  // Whose panel it is comes first, as for Send DM.
  sameAccount();
  const c = openConversation();
  const already = c ? c.as === "user" && c.with.handle === to.handle : open?.to?.handle === to.handle;
  if (!already) openSupportTo(to, "");
  // Left in the project's message box, the caret would send words meant for them into the project's chat.
  if (open) open.toBox = true;
  // Said before anything is written; the site would refuse the message too.
  if (open && to.handle === member) open.error = "That's you: Yoke can't send you a message from yourself.";
  render();
}

/** Send `text` in the open conversation. Resolves with an error sentence, or null once sent. */
export async function sendSupport(text: string): Promise<string | null> {
  // Whose panel it is comes first: one left from another account is gone, not sent from this one.
  const me = sameAccount();
  const o = open;
  if (!o || o.sending || (!o.to && o.conversation === null)) return null;
  if (!me) return (o.error = SIGN_IN);
  o.sending = true;
  o.error = null;
  const was = o.conversation;
  // Who to write to if yoke.is has deleted the conversation: a member, never someone who wrote to one.
  const c = openConversation();
  const to = c?.as === "user" && c.with.handle ? { handle: c.with.handle, name: c.with.name } : o.to;
  try {
    const sent = await call<{ conversation: number }>("support_dm_send", { expectedUser: me, to: to?.handle ?? null, conversation: was, message: text });
    if (was !== null && sent.conversation !== was && sameAccount() === me) {
      conversations = conversations.filter((x) => x.id !== was);
      // The panel may have been closed and opened again on it meanwhile.
      if (open?.conversation === was) Object.assign(open, { conversation: sent.conversation, to, replaced: was });
    }
    if (open === o) o.conversation = sent.conversation;
  } catch (e) {
    o.sending = false;
    return (o.error = failed(e, "Yoke couldn't send that."));
  }
  o.sending = false;
  o.prefill = "";
  // A read that fails here shows as any failed read does, until one works.
  await refreshSupport();
  return null;
}

/** As the member in the open conversation, stop or allow again the other person's messages. */
export async function blockSupport(on: boolean): Promise<string | null> {
  const me = sameAccount();
  const o = open;
  if (!o || !me || o.conversation === null) return null;
  try {
    await call("support_dm_block", { expectedUser: me, conversation: o.conversation, on });
  } catch (e) {
    return (o.error = failed(e, on ? "Yoke couldn't block them." : "Yoke couldn't unblock them."));
  }
  const c = conversations.find((x) => x.id === o.conversation);
  if (c) c.blocked = on;
  return null;
}

/** Help's greeting offers Send DM, and the @ menu the group's members, once this works. `clear` closes
 *  the panels that would stand in front of the conversation. */
export function offerSupportDm(clear: () => void): void {
  provideHelpOffer("dm", (_p, prefill) => {
    clear();
    void writeToFounder(prefill);
  });
  provideSupportMention((_p, to) => {
    clear();
    writeToMember(to);
  });
}
