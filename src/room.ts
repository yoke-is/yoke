// The host's Share this Project dialog: secret links per role, email invites, and the people in
// the project's room.

import type { SharedOwnerAgent } from "./ownerAgentsLogic";
import { listen } from "@tauri-apps/api/event";
import { tellAboutRequest } from "./attention";
import { approveLabel, approveTip, denyLabel, denyTip, heldNews, heldTo, heldSince, hireNote, hireStep, needsHost } from "./heldLogic";
import { call, render, state } from "./app";
import { replaceThread } from "./chat";
import { controlContext, withContext } from "./context";
import { button, focusKeyed, h } from "./dom";
import { onProjectReadable, projectReadable } from "./app";
import { isRemote, refusedWhilePreparing, withoutAgents, type Project, type UiError } from "./logic";
import { joinedLine, type Came } from "./joinNameLogic";
import { isGuestIn } from "./role";
import type { ChatEvent } from "./thread";
import { awaitsSignIn, signInAgain, signedIn, signedInPerson } from "./signin";
import { avatarRow, initials } from "./memberAvatarsLogic";
import { memberAvatar, photoAt } from "./photos";
import { ASKED_AGAIN, ASKED_AGAIN_CHECK, LINK_LASTS, ROLE_CARDS, alreadyMade, copiedNext, inviteMade, inviteRows, inviteState, inviteTitle, joinedNote, lastsChangeable, lastsFrom, lastsValue, lastsWords, linkFor, liveLinks, linkOn, personOutcome, revokedAllNote, waitingTitle, type InviteView, type LinkView, type RevokedAll } from "./shareLogic";
import { icon, iconButton } from "./components/icons";
import { placeArrivals } from "./components/channelsPanel";
import { beadLabel } from "./boardLogic";
import { used } from "./called";
import { browserStore } from "./mentionMarksLogic";
import { threadLinked } from "./threadLogic";
import { heldWords } from "./components/heldWords";
import { oldLinks } from "./components/oldLinks";
import { domainShare, domainsTitle } from "./components/domainShare";
import { ROLE_NAMES, roleName } from "./roleNames";
import { keyNotice } from "./components/roomKey";
import { deviceNote, removeWarning, type RoomKey } from "./roomKeyLogic";
import { spelled } from "./spelledName";
import { Check, Globe, History, Link, Trash2, UserPlus, Users, X } from "lucide";

/** A guest's role in the room, set by the invite they opened. `lead` is a Team lead: below an
 *  Owner, above a Collaborator. */
export type RoomRole = "owner" | "lead" | "collaborator" | "viewer";
export const ROLES: readonly { role: RoomRole; label: string }[] = [
  { role: "owner", label: ROLE_NAMES.owner },
  { role: "lead", label: ROLE_NAMES.lead },
  { role: "collaborator", label: ROLE_NAMES.collaborator },
  { role: "viewer", label: ROLE_NAMES.viewer },
];
/** A role's name. No role is a Collaborator's; one this window doesn't know yet reads as the
 *  relay names it, never as another role. */
export const roleLabel = (r: RoomRole | undefined) =>
  roleName(r ?? "collaborator");

export interface Member {
  id: string;
  name: string;
  /** Where their photo is, when they have one. */
  photo?: string | null;
  admitted: boolean;
  role?: RoomRole;
  /** Let in before and asking for the room key again, as the host's app recorded it. */
  asked_again?: boolean;
}
export interface Held {
  member: string;
  id: string;
  text: string;
  context?: string;
  cook?: string;
  /** The channel it was sent in; absent for General. */
  channel?: string;
  /** An Owner's ask to add an agent, held for the host's Approve in place of a message. */
  hire?: { name: string; backend: string; start?: { state: "starting" } | { state: "failed"; error: string }; no_room?: boolean; unchecked?: boolean; unasked?: boolean };
  /** An Owner's own agent, on their Mac, offered to the project again after the host removed it, which they approve first. */
  offer?: { name: string; runtime: string };
  /** When the host's app held it (ms); absent for one an older Yoke held. */
  held_at?: number;
  /** Why it waits though its agent would take it: that agent took its day's requests from other people. */
  capped?: string;
  /** The host's Approve that stands until the request can go: for a new agent, its turn to start. */
  approved?: unknown;
}

/** An Owner's new agent that was added; `unasked`: without the host's Approve. */
export interface AddedHire { member: string; id: string; name: string; at: number; unasked?: boolean; who?: string; left?: boolean }

/** Someone signed in who asked, from one of the project's shared items, to join it. */
export interface JoinRequest {
  member: string;
  name: string;
  email: string;
  photo?: string | null;
  /** `open` waits on the host; `invited` was answered with an invite they haven't used yet. */
  status: "open" | "invited";
  /** The host removed them before. */
  returning?: boolean;
  /** The shared item they asked from, when this Mac has its link. */
  item?: { kind: "message" | "task" | "epic"; id: string } | null;
}
export interface RoomView {
  online: boolean;
  /** The host is no longer in the room's organization: it stays offline until Yoke starts again. */
  cut_off?: boolean;
  /** The room is on Yoke's test server, so the host can move it to the live one. */
  movable?: boolean;
  /** It was moved here from Yoke's test server, whose secret links may still let people in. */
  moved?: boolean;
  members: Member[];
  /** How each member with no name came in, by id, as the relay tells the project's creator. */
  came?: Record<string, Came>;
  /** The members whose Yoke has said it can read private channels; null while the relay can't carry it. */
  channel_readers?: string[] | null;
  held: Held[];
  /** New agents added on the host's Approve just now, or unasked and not dismissed yet. */
  added?: AddedHire[];
  /** Owners' own agents: those the host approved, and those waiting for Approve. */
  owner_agents?: SharedOwnerAgent[];
  requests?: JoinRequest[];
  /** People a sharing domain let in whom the relay took out once their mailbox there lapsed. */
  left_domain?: { id: string; name: string; photo?: string | null; domain: string }[];
  /** Where its key change stands; absent while projects here don't change their key. */
  key?: RoomKey;
}

/** How long the window says that a new agent the host approved was added. */
const ADDED_SHOWN_MS = 60_000;
/** The projects already shared, kept across launches: opening Share only makes the room, and the
 *  first invite, link or domain shares the project. Withdrawn, those can be in no list. */
const SHARED = "yoke.shared";
/** Those noted since this launch, for a store that keeps nothing. */
const notedShared = new Set<string>();
/** Projects with an invite on its way: a read then can list it before it counts. */
const inviting = new Set<string>();
async function whileInviting<T>(id: string, send: () => Promise<T>): Promise<T> {
  inviting.add(id);
  try {
    return await send();
  } finally {
    inviting.delete(id);
  }
}
/** Whether it wasn't noted before. */
function noteShared(id: string): boolean {
  if (notedShared.has(id)) return false;
  notedShared.add(id);
  let ids: unknown;
  try {
    ids = JSON.parse(browserStore().getItem(SHARED) ?? "[]");
  } catch {
    // Unreadable: started again.
  }
  const known = Array.isArray(ids) ? ids : [];
  if (known.includes(id)) return false;
  try {
    browserStore().setItem(SHARED, JSON.stringify([...known, id]));
  } catch {
    // Never in the way of the invite; at worst it counts once more after a relaunch.
  }
  return true;
}
/** Someone can now get into project `id`. */
export function letIn(id: string) {
  if (noteShared(id)) used("project_shared");
}
/** Each project's room; null when it has none. */
const rooms = new Map<string, RoomView | null>();
/** Record a project's room. When it has none (closed, or sharing stopped in Settings), what was
 *  read of the old one goes too, and reads still out for it are discarded: a room made later
 *  starts empty. */
function setRoom(id: string, view: RoomView | null) {
  rooms.set(id, view);
  // Shared before this was kept. One moved here lists none of the invites made for it earlier.
  if (view?.members.length || view?.moved) noteShared(id);
  // Each Added line goes by itself.
  for (const a of view?.added ?? []) {
    const left = a.at + ADDED_SHOWN_MS - Date.now();
    if (left > 0) setTimeout(render, left + 50);
  }
  // Any change to the room may be someone joining, leaving or being removed, or an Owner making
  // or revoking a link: the invites are read again the next time Share draws (only it reads them).
  staleInvites.add(id);
  if (view) return tellOfRequests(id, view);
  edited(id);
  for (const m of [links, history, inviteErrors]) m.delete(id);
  uncopied.delete(id);
}
/** When this window opened: what was held before then is in the Inbox, and isn't news. */
const openedAt = Date.now();
/** The held requests the host was told of, by project, sender and message. */
const toldOf = new Set<string>();
/** Tell the host once of each request that came to wait for their Approve since this window opened. */
function tellOfRequests(id: string, view: RoomView) {
  for (const x of view.held) {
    const key = `${id} ${x.member} ${x.id}`;
    if (x.held_at === undefined || x.held_at < openedAt || toldOf.has(key)) continue;
    // A new agent that starts by itself asks nothing of the host, unless its start fails.
    if (x.hire?.unasked && !needsHost(x)) continue;
    toldOf.add(key);
    const from = view.members.find((m) => m.id === x.member);
    tellAboutRequest(id, heldNews(x, spelled(from?.name ?? "") || "Someone who joined"), !!from?.admitted);
  }
}
const notes = new Map<string, string>();
/** Who an invite that couldn't be emailed was for, and what it opened on. */
type Unsent = { email: string; role: RoomRole; bead?: string; canvas?: string };
/** An error whose note offers that invite as a link to copy. */
type Offering = UiError & { offer?: Unsent };
/** The invite each project's note offers as a link to copy. */
const unsent = new Map<string, Unsent>();
/** Set a project's note, with the invite it offers, if any: another note's offer goes with it. */
function say(id: string, note: string, offer?: Unsent) {
  notes.set(id, note);
  if (offer) unsent.set(id, offer);
  else unsent.delete(id);
}
type RoomAction = () => Promise<RoomView | null | void>;
const retries = new Map<string, RoomAction>();
const loading = new Set<string>();
/** Rooms that changed while they were being read: that read may have missed the change. */
const changedSince = new Set<string>();
/** Projects whose "Close room" was clicked once and awaits the second click. */
const closing = new Set<string>();
/** Projects with a saved room that can't be read or reopened, so none can be made. */
const unreadable = new Set<string>();
const failedReads = new Set<string>();
/** A read succeeded: drop the error an earlier failed read left. */
function readRecovered(id: string) {
  if (failedReads.delete(id)) { notes.delete(id); unreadable.delete(id); }
  dropReread(id);
}
function dropReread(id: string) {
  clearTimeout(rereads.get(id)?.timer);
  rereads.delete(id);
}

/** Per project, bumped when a sharing action settles the room: a read started before then that
 *  fails after sets no retry. */
const settled = new Map<string, number>();
/** The longest wait between two reads of a room that keeps failing. */
const REREAD_MAX_MS = 15 * 60 * 1000;
/** Per project whose last read failed, the one read waiting to try again, how long it waits, and
 *  who was signed in when the reads began failing. */
const rereads = new Map<string, { timer: ReturnType<typeof setTimeout> | undefined; wait: number; who: string | null }>();
/** Whether `id`'s failing room is still worth reading: still failing, still a project, and its
 *  person hasn't signed out since. */
const rereadable = (id: string, who: string | null) =>
  failedReads.has(id) && state.projects.some((p) => p.id === id) && (!who || signedInPerson()?.user_id === who);
/** With no room change to read it again, a room whose read failed is read again by itself:
 *  PEEK_RETRY_MS later, then twice as long each time it fails again, up to REREAD_MAX_MS. */
function rereadLater(id: string, readBy: string | null) {
  const was = rereads.get(id);
  if (was?.timer !== undefined) return;
  const who = was ? was.who : readBy;
  // A read that was out when its project was removed or its person signed out sets none.
  if (!rereadable(id, who)) return dropReread(id);
  const wait = was ? Math.min(was.wait * 2, REREAD_MAX_MS) : PEEK_RETRY_MS;
  const next = { timer: undefined as ReturnType<typeof setTimeout> | undefined, wait, who };
  rereads.set(id, next);
  next.timer = setTimeout(() => {
    next.timer = undefined;
    // An action may have read the room meanwhile: then a later failure starts over.
    if (rereadable(id, who)) void load(id, true);
    else dropReread(id);
  }, wait);
}
function readFailed(id: string, error: unknown) {
  failedReads.add(id);
  say(id, "Could not read this project's sharing state. Try again.");
  if ((error as UiError)?.kind === "unreadable_room") unreadable.add(id);
}

/** The Sign in step's title for sharing `p`. */
const sharing = (p: Project) => `share the ${p.name} project`;

/** `retry`: when the saved session turns out not to work, the Sign in step comes up and runs it
 *  once sign-in succeeds. A retried action passes none, so a second refusal shows its note. */
async function run(p: Project, f: RoomAction, retry?: () => void) {
  notes.delete(p.id);
  retries.delete(p.id);
  unreadable.delete(p.id);
  try {
    const v = await f();
    if (v !== undefined) setRoom(p.id, v);
  } catch (e) {
    if (retry && signInAgain(e, sharing(p), retry)) {
      render();
      return;
    }
    say(p.id, (e as UiError).message, (e as Offering).offer);
    if ((e as UiError).kind === "sharing_throttled") retries.set(p.id, f);
    if ((e as UiError).kind === "unreadable_room") unreadable.add(p.id);
    // Part of it may have happened (an admit whose message failed): show the room as it is.
    setRoom(p.id, await call<RoomView | null>("room_view", { id: p.id }).catch(() => rooms.get(p.id) ?? null));
  }
  // Only now that the room is known: earlier, a redraw would start a fresh read mid-action.
  failedReads.delete(p.id);
  dropReread(p.id);
  settled.set(p.id, (settled.get(p.id) ?? 0) + 1);
  render();
}

/** A sharing action that needs the person signed in: asks again once if the session stopped working. */
const runSignedIn = (p: Project, f: RoomAction) => run(p, f, () => void run(p, f));

/** `ifNew`: redraw only when the read found something new, as its caller redraws later anyway. */
async function load(id: string, ifNew = false) {
  if (loading.has(id)) return void changedSince.add(id);
  loading.add(id);
  const readBy = signedInPerson()?.user_id ?? null;
  const since = settled.get(id);
  const before = [JSON.stringify(rooms.get(id)), notes.get(id)];
  // A redraw between two reads may have shown the first one's error.
  let failed = false;
  try {
    // A change that came during a read is read too, whether that read worked or failed.
    do {
      changedSince.delete(id);
      try {
        setRoom(id, await call<RoomView | null>("room_view", { id }));
        readRecovered(id);
      } catch (e) {
        // Refused before it was sent: forget the room, so the redraw once the swarm is ready reads it.
        // No redraw here: an open Share reads an unknown room as it draws, and would be refused again.
        if (refusedWhilePreparing(e)) return void rooms.delete(id);
        readFailed(id, e);
        failed = true;
      }
    } while (changedSince.has(id));
  } finally {
    loading.delete(id);
  }
  if (failedReads.has(id) && settled.get(id) === since) rereadLater(id, readBy);
  if (!ifNew || failed || before[0] !== JSON.stringify(rooms.get(id)) || before[1] !== notes.get(id)) render();
}

/** Room changes so far, and per project the latest one whose chat is shown: a slower, older read
 *  never replaces a newer one. */
let changes = 0;
const chatShown = new Map<string, number>();

/** A guest's message or a room change: show the thread and room as they are now. */
export function watchRooms() {
  // Guests' canvas edits and Sends: only the canvas code takes them in, loaded with the first take.
  // A take that fails leaves the parts in Rust for the next one.
  const take = (id: string) => void import("./canvas/live").then((m) => m.hostTake(id, call)).catch(() => {});
  void (async () => {
    // Left in Rust until the project can be read: taken sooner, edits are lost and a guest's Send to
    // agents can be neither sent nor refused.
    await listen<string>("room-canvas", (e) => { if (projectReadable(e.payload)) take(e.payload); });
    // What came before that, or before this listened, a Send kept over a restart included.
    onProjectReadable(take);
  })();
  void listen<string>("room-changed", async (e) => {
    const id = e.payload;
    const change = ++changes;
    // The room first: a long chat takes seconds to read, and a request waiting on the host's
    // Approve can't wait for it, or be lost with it.
    const room = load(id, true);
    let events: ChatEvent[] | null;
    // Read afresh after a wait for the channels, so an older copy never replaces what a poll brought.
    do events = await call<ChatEvent[]>("chat_history", { id }).catch(() => null);
    while (events && await placeArrivals(id, events));
    if (events && change > (chatShown.get(id) ?? 0)) {
      chatShown.set(id, change);
      replaceThread(id, events);
    }
    render();
    await room;
  });
}

const act = (p: Project, act: string, args: Record<string, unknown> = {}) =>
  run(p, async () => {
    const v = await call<RoomView | null>("room_act", { id: p.id, act, ...args });
    // Its canvases stop being shared; a room opened later starts again from the files.
    if (act === "close") void import("./canvas/live").then((m) => m.hostClosed(p.id));
    return v;
  });

/** Projects whose last press on a key line failed, so the line shows the note it left. */
const keyFailed = new Set<string>();
/** What `p`'s key needs said, with its Try again or Stop sharing. */
function keyLine(p: Project, r: RoomView): HTMLElement | null {
  const press = (what: string) => async () => {
    keyFailed.delete(p.id);
    await act(p, what);
    if (notes.has(p.id)) keyFailed.add(p.id);
  };
  return keyNotice(p, r.key, { retry: press("retry_key"), stop: press("close"), render }, keyFailed.has(p.id) ? notes.get(p.id) : undefined);
}

/** The person whose Remove waits for a second press, by project. */
const removing = new Map<string, string>();
/** Remove for `m`. It changes the project's key, so when that leaves others without the project
 *  it names them and asks once more. */
function removeControl(p: Project, r: RoomView, m: Member, cls: string): HTMLElement {
  const go = () => (removing.delete(p.id), void act(p, "revoke", { member: m.id }));
  const warning = removeWarning(r.key, m.id, r.members);
  const purpose = controlContext(`Remove ${spelled(m.name)} from ${p.name}`, p);
  if (!warning || removing.get(p.id) !== m.id)
    return withContext(button("Remove", warning ? () => (removing.set(p.id, m.id), render()) : go, cls), purpose);
  return h(
    "div",
    { class: "room-remove-confirm" },
    h("p", {}, warning),
    withContext(button(`Remove ${spelled(m.name)}`, go, cls), purpose),
    button("Cancel", () => (removing.delete(p.id), render()), cls.replace(" danger", "")),
  );
}

/** Requests the host just dismissed, by project, for the note's Undo until the next answer. */
const dismissed = new Map<string, JoinRequest>();

/** Admit, Dismiss, or undo either, on `x`'s request to join `p`. */
const answer = (p: Project, x: JoinRequest, act: "admit" | "dismiss" | "reopen" | "uninvite") =>
  runSignedIn(p, () => whileInviting(p.id, async () => {
    dismissed.delete(p.id);
    await call("room_join_request", { id: p.id, member: x.member, act, name: p.name }).catch(orCopyLink({ email: x.email, role: "viewer" }));
    if (act === "dismiss") dismissed.set(p.id, x);
    if (act === "admit") {
      used("person_invited");
      letIn(p.id);
    }
    return call<RoomView | null>("room_view", { id: p.id });
  }));

/** The People rows for requests to join: open ones with Admit and Dismiss, answered ones with Undo. */
function requestRows(p: Project, r: RoomView): HTMLElement[] {
  const tag = (el: HTMLElement, purpose: string) => withContext(el, controlContext(purpose, p));
  return (r.requests ?? []).map((x) =>
    h(
      "div",
      { class: "share-person request" },
      memberAvatar(initials(x.name), x.name, photoAt(x.photo), null),
      h("span", { class: "share-person-name" }, spelled(x.name), h("span", { class: "share-person-email" }, x.email)),
      h("span", { class: "share-person-role" }, requestFrom(x)),
      x.returning ? h("span", { class: "share-person-role", title: "You removed them before" }, "Removed before") : null,
      ...(x.status === "open"
        ? [
            tag(button(`Admit ${spelled(x.name)}`, () => answer(p, x, "admit"), "link"), `Send ${spelled(x.name)} a Viewer invite; they're let in when they use it`),
            tag(button("Dismiss", () => answer(p, x, "dismiss"), "link"), `Dismiss ${spelled(x.name)}'s request to join`),
          ]
        : [
            h("span", { class: "share-person-role" }, "Invite sent"),
            tag(button("Undo", () => answer(p, x, "uninvite"), "link"), `Withdraw the invite to ${spelled(x.name)} and keep their request open`),
          ]),
    ),
  );
}

/** Where someone asked to join from: the shared item, by its kind and id. */
function requestFrom(x: JoinRequest): string {
  if (!x.item) return "Asked from a shared link";
  if (x.item.kind === "message") return threadLinked(x.item.id) === null ? `Asked from msg-${x.item.id}` : "Asked from a thread's link";
  return `Asked from ${beadLabel(x.item.id, x.item.kind === "epic")}`;
}

/** The role the next invite for each project gives, link or email; Collaborator until the host picks another. */
const inviteRoles = new Map<string, RoomRole>();

/** Project and member pairs whose held message led to a read of who has joined. A member id is
 *  the person's, so the same person can be held in two projects. */
const askedAbout = new Set<string>();

/** Each project's secret links, once read. */
const links = new Map<string, LinkView[]>();
/** Each project's invite history, from the same read: every invite made, newest first. */
const history = new Map<string, InviteView[]>();
const loadingInvites = new Set<string>();
/** Projects whose invites may have changed since they were last read: Share reads them again
 *  when it next draws, or, with a read out, once that read answers. */
const staleInvites = new Set<string>();
/** Why the last read of a project's invites failed. Until one succeeds the history shows only the
 *  live links last read, so they can still be copied and revoked, and says it couldn't check who
 *  joined. */
const inviteErrors = new Map<string, string>();
/** Projects whose Invite history is folded. It starts folded, then stays as the host leaves it. */
const historyClosed = new Set<string>();
/** Projects whose Invite history had its folded start. */
const historyStarted = new Set<string>();
/** Bumped by each create or revoke, so a read that started before one doesn't undo it. */
const linkEdits = new Map<string, number>();
const edited = (id: string) => linkEdits.set(id, (linkEdits.get(id) ?? 0) + 1);

/** The secret links and the invite history, from one read so the two agree. */
async function loadInvites(p: Project) {
  if (loadingInvites.has(p.id)) return void staleInvites.add(p.id);
  staleInvites.delete(p.id);
  loadingInvites.add(p.id);
  const at = linkEdits.get(p.id) ?? 0;
  try {
    const got = await call<{ links: LinkView[]; history: InviteView[] } | null>("room_invites", { id: p.id, name: p.name });
    if ((linkEdits.get(p.id) ?? 0) === at) {
      links.set(p.id, got?.links ?? []);
      history.set(p.id, got?.history ?? []);
      inviteErrors.delete(p.id);
      if (!inviting.has(p.id) && (got?.links.length || got?.history.length)) noteShared(p.id);
    }
  } catch (e) {
    if ((linkEdits.get(p.id) ?? 0) === at) (history.delete(p.id), inviteErrors.set(p.id, (e as UiError).message));
  } finally {
    loadingInvites.delete(p.id);
  }
  // An open Share draws again, and reads again if they changed while this read was out (unless
  // it failed: then it waits for Try again).
  render();
}

/** Try again after a failed read of the invites; "Trying…" until it answers. */
function tryAgain(p: Project): HTMLElement {
  const b = button(loadingInvites.has(p.id) ? "Trying…" : "Try again", () => (void loadInvites(p), render()), "link");
  b.disabled = loadingInvites.has(p.id);
  return b;
}

/** Every invite the project has made: who made it, its role, whether it is open, used, expired
 *  or revoked, and who joined through it. A secret link's row copies it, changes how long it
 *  lasts and revokes it. */
function inviteHistory(p: Project, members: readonly Member[], bead?: string, canvas?: string): HTMLElement | null {
  if (!historyStarted.has(p.id)) (historyStarted.add(p.id), historyClosed.add(p.id));
  const live = liveLinks(links.get(p.id)) ?? [];
  const all = inviteRows(history.get(p.id) ?? [], live);
  if (!all.length) return null;
  const nameOf = (id: string) => {
    const name = members.find((m) => m.id === id)?.name;
    return name === undefined ? undefined : spelled(name);
  };
  const foldKey = `share-history-${p.id}`;
  const row = (v: InviteView) => {
    // Named, and admitted or not, as the room is now: someone since removed isn't listed.
    const people = members.filter((m) => v.people.includes(m.id));
    const made = inviteMade(v, nameOf);
    const link = live.find((l) => l.id === v.id);
    const joined = joinedNote(link, people.length, inviteErrors.has(p.id));
    return h(
      "li",
      { class: `share-invite ${v.status}` },
      h("div", { class: "share-invite-head" }, h("span", { class: "share-invite-title" }, inviteTitle(v)), h("span", { class: "share-invite-state" }, inviteState(v, nameOf))),
      h(
        "div",
        { class: "share-invite-row" },
        h("span", { class: "share-invite-made" }, made),
        lastsChangeable(v) ? h("span", { class: "share-invite-acts" }, link ? copyControl(p, link, foldKey, bead, canvas) : null, changeLastsPicker(p, v, foldKey), revokeControl(p, v, foldKey)) : null,
      ),
      link && uncopied.get(p.id) === link.id ? h("input", { class: "share-url", readonly: "", value: linkOn(link.url, bead, canvas), "aria-label": inviteTitle(v) }) : null,
      people.length
        ? h("ul", { class: "share-invite-people" }, ...people.map((m) => h("li", {}, h("span", { class: "share-person-name" }, spelled(m.name)), h("span", { class: "share-person-role" }, personOutcome(m)))))
        : null,
      joined ? h("div", { class: "share-joined" }, joined) : null,
    );
  };
  // An expired one too: the relay may still let people in when this Mac's clock is ahead of its.
  const open = all.some((v) => v.status === "active" || v.status === "expired");
  const fold = h(
    "details",
    { class: "share-card share-history" },
    focusKeyed(h("summary", {}, icon(History), `Invite history (${all.length})`), foldKey),
    open ? withContext(button("Revoke all links", () => revokeAll(p), "link share-revoke-all"), controlContext("Revoke every open link to this project", p)) : null,
    h("ul", { class: "share-invites" }, ...all.map(row)),
  ) as HTMLDetailsElement;
  fold.open = !historyClosed.has(p.id);
  const keep = (open: boolean) => void (open ? historyClosed.delete(p.id) : historyClosed.add(p.id));
  // A press is kept at once, so a redraw before the toggle event lands doesn't undo it.
  fold.querySelector("summary")?.addEventListener("click", (e) => void (e.defaultPrevented || keep(!fold.open)));
  fold.addEventListener("toggle", () => keep(fold.open));
  return fold;
}

/** Copy a live link from its row; "Copied" for a moment after. */
function copyControl(p: Project, l: LinkView, foldKey: string, bead?: string, canvas?: string): HTMLElement {
  if (copied.get(p.id) === l.id) return h("span", { class: "share-copied", role: "status" }, icon(Check, 14), "Copied");
  return focusKeyed(iconButton(Link, `Copy ${roleLabel(l.role)} secret link`, () => copyLink(p, l, bead, canvas), "share-copy"), `share-copy-${l.id}`, foldKey);
}

function revokeControl(p: Project, v: InviteView, foldKey: string): HTMLElement {
  const b = iconButton(Trash2, `Revoke ${v.status === "expired" ? "expired " : ""}${inviteTitle(v)}`, () => revokeLink(p, v), "share-revoke");
  return withContext(focusKeyed(b, `share-revoke-${v.id}`, foldKey), controlContext(`Revoke this ${inviteTitle(v)}`, p));
}

/** How long each project's new secret links last, as the host last chose; Never until they do. */
const newLasts = new Map<string, number | null>();

const lastsOptions = (placeholder?: string) => [
  ...(placeholder ? [h("option", { value: "" }, placeholder)] : []),
  ...LINK_LASTS.map((l) => h("option", { value: lastsValue(l.ms) }, l.label)),
];

/** How long the next link made lasts. A live link keeps its own length. */
function lastsPicker(p: Project): HTMLElement {
  const pick = focusKeyed(h("select", { class: "share-lasts", "aria-label": "Secret link expiry" }, ...lastsOptions()) as HTMLSelectElement, `share-lasts-${p.id}`);
  pick.value = lastsValue(newLasts.get(p.id) ?? null);
  pick.addEventListener("change", () => (newLasts.set(p.id, lastsFrom(pick.value)), render()));
  return h("label", { class: "share-lasts-row" }, "Expiry ", pick);
}

/** In the history: make a secret link last a new length from now, renewing one that ran out. */
function changeLastsPicker(p: Project, v: InviteView, foldKey: string): HTMLElement {
  const verb = v.status === "expired" ? "Renew for" : "Change to";
  const pick = h("select", { class: "share-lasts", "aria-label": `${verb}: ${inviteTitle(v)}` }, ...lastsOptions(`${verb}…`)) as HTMLSelectElement;
  pick.addEventListener("change", () => {
    if (pick.value) changeLasts(p, v, lastsFrom(pick.value));
  });
  return focusKeyed(pick, `share-lasts-${v.id}`, foldKey);
}

function changeLasts(p: Project, v: InviteView, ms: number | null) {
  signedIn(sharing(p), () =>
    void runSignedIn(p, async () => {
      await call("room_link_lasts", { id: p.id, link: v.id, lasts: ms });
      edited(p.id);
      void loadInvites(p);
      const length = LINK_LASTS.find((l) => l.ms === ms)?.label.toLowerCase();
      say(p.id, ms === null ? `${inviteTitle(v)} now works until it's revoked.` : `${inviteTitle(v)} now works for ${length} from now.`);
    }),
  );
}

/** How long Copied shows after a copy. */
export const COPIED_MS = 2000;
/** The id of the link last copied since Share opened, per project: its line says what to do with it. */
const lastCopied = new Map<string, string>();
/** The id of the link just copied, per project, until COPIED_MS passes. */
const copied = new Map<string, string>();
const copiedTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** The id of the link the clipboard refused, per project: its row shows the link to select. */
const uncopied = new Map<string, string>();
const COPY_FAILED = "Couldn't copy. Select the link in Invite history and copy it.";
const INVITE_COPIED = "Invite link copied.";
function showCopied(p: Project, link: string) {
  const note = notes.get(p.id);
  // The clipboard holds this link now, not the invite the note is about.
  if (note?.endsWith(COPY_FAILED) || note?.startsWith(INVITE_COPIED)) notes.delete(p.id);
  uncopied.delete(p.id);
  copied.set(p.id, link);
  lastCopied.set(p.id, link);
  clearTimeout(copiedTimers.get(p.id));
  copiedTimers.set(
    p.id,
    setTimeout(() => {
      copied.delete(p.id);
      copiedTimers.delete(p.id);
      render();
    }, COPIED_MS),
  );
  render();
}
function copyFailed(p: Project, link: string, also = "") {
  // An earlier copy's Copied and its line would read as this one's.
  copied.delete(p.id);
  lastCopied.delete(p.id);
  uncopied.set(p.id, link);
  historyClosed.delete(p.id);
  say(p.id, `${also}${COPY_FAILED}`);
  render();
}

/** Write `text` now. A refused or missing clipboard rejects rather than throws. */
function writeNow(text: string): Promise<void> {
  try {
    return navigator.clipboard.writeText(text);
  } catch (e) {
    return Promise.reject(e);
  }
}

/** A clipboard write for text that isn't known yet. The app's webview (WebKit) refuses a write
 *  that starts after an await, such as the relay making the link, so the write starts now, in the
 *  click, and takes the text once it is known. `give` resolves true once the text is on the clipboard. */
function clipboardSlot() {
  let fill: ((text: string) => void) | undefined;
  let drop: ((e: unknown) => void) | undefined;
  let written: Promise<void> | null = null;
  let stale: ReturnType<typeof setTimeout> | undefined;
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    const text = new Promise<string>((resolve, reject) => ((fill = resolve), (drop = reject)));
    text.catch(() => {});
    try {
      written = navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
    } catch (e) {
      written = Promise.reject(e);
    }
    written.catch(() => {});
    // A slot never filled (sign-in abandoned) doesn't hold the clipboard.
    stale = setTimeout(() => drop?.(new Error("not copied")), 60_000);
  }
  return {
    give(text: string): Promise<boolean> {
      clearTimeout(stale);
      const slot = written;
      written = null;
      fill?.(text);
      // No slot, or one refused (or gone stale): a plain write. It comes after an await, so
      // WebKit usually refuses it too; it helps other browsers.
      return (slot ? slot.catch(() => writeNow(text)) : writeNow(text)).then(() => true, () => false);
    },
    fail(e: unknown) {
      clearTimeout(stale);
      drop?.(e);
      written = null;
    },
  };
}

/** Projects with a secret link being made. */
const makingLink = new Set<string>();

/** Make the role's secret link, or get the live one it has, and copy it. */
function createLink(p: Project, bead?: string, canvas?: string) {
  if (makingLink.has(p.id)) return;
  // As picked now: a change while the link is being made, or before Retry, is for the next one.
  const role = inviteRoles.get(p.id) ?? "collaborator";
  const lasts = newLasts.get(p.id) ?? null;
  const slot = clipboardSlot();
  signedIn(sharing(p), () =>
    void runSignedIn(p, async () => {
      makingLink.add(p.id);
      render();
      let l: LinkView;
      try {
        l = await call<LinkView>("room_link", { id: p.id, role, name: p.name, lasts });
      } catch (e) {
        slot.fail(e);
        throw e;
      } finally {
        makingLink.delete(p.id);
      }
      // One that was there already comes with no count of who joined.
      if (l.joined === null) noteShared(p.id);
      else letIn(p.id);
      const had = links.get(p.id)?.find((x) => x.id === l.id);
      edited(p.id);
      links.set(p.id, [...(links.get(p.id) ?? []).filter((x) => x.role !== role), had ? { ...l, joined: had.joined } : l]);
      void loadInvites(p);
      render();
      // The host's app counts who joined a link it just made (none), but not one already there.
      const already = newLasts.has(p.id) && (had || l.joined === null) && (lasts !== null || l.expires) ? alreadyMade(roleLabel(role), l) : "";
      if (!(await slot.give(linkOn(l.url, bead, canvas)))) return copyFailed(p, l.id, already && `${already} `);
      if (already) say(p.id, already);
      showCopied(p, l.id);
    }),
  );
}

/** Straight from the click, not after an await or a microtask: WebKit may refuse it then. */
function copyLink(p: Project, l: LinkView, bead?: string, canvas?: string) {
  writeNow(linkOn(l.url, bead, canvas)).then(
    () => showCopied(p, l.id),
    () => copyFailed(p, l.id),
  );
}

function revokeLink(p: Project, l: Pick<InviteView, "id" | "role">) {
  signedIn(sharing(p), () =>
    void runSignedIn(p, async () => {
      await call("room_link_revoke", { id: p.id, link: l.id });
      edited(p.id);
      links.set(p.id, (links.get(p.id) ?? []).filter((x) => x.id !== l.id));
      // Shown as revoked until the next read says when.
      history.set(p.id, (history.get(p.id) ?? []).map((v) => (v.id === l.id ? { ...v, status: "revoked", revoked_by: "host" } : v)));
      void loadInvites(p);
      say(p.id, `${roleLabel(l.role)} link revoked. No one else can join with it.`);
    }),
  );
}

/** Revoke every open secret link and invite at once. People already in stay. */
function revokeAll(p: Project) {
  signedIn(sharing(p), () =>
    void runSignedIn(p, async () => {
      // When one fails, `run` reads the room again, which reads the invites again: those that
      // closed before it show as revoked.
      const n = await call<RevokedAll>("room_links_revoke_all", { id: p.id });
      edited(p.id);
      links.set(p.id, []);
      void loadInvites(p);
      say(p.id, revokedAllNote(n));
    }),
  );
}

/** Who to invite as: every role with what it can do, for the link and the email alike. */
function roleChoice(p: Project): HTMLElement {
  const picked = inviteRoles.get(p.id) ?? "collaborator";
  return h("fieldset", { class: "share-roles" }, h("legend", {}, "They join as"), ...ROLE_CARDS.map(({ role, label, can }) => {
    const pick = h("input", { type: "radio", name: `share-role-${p.id}`, value: role }) as HTMLInputElement;
    pick.checked = role === picked;
    pick.addEventListener("change", () => {
      inviteRoles.set(p.id, role);
      // The person's own pick now, so the next open keeps it.
      sharedAs.delete(p.id);
      render();
    });
    return h("label", { class: "share-role" }, focusKeyed(pick, `share-role-${p.id}-${role}`), h("span", { class: "share-role-name" }, label), h("span", { class: "share-role-can" }, can));
  }));
}

/** Copy secret link, for the picked role, and what to do with the link once it is copied. */
function linkForm(p: Project, bead?: string, canvas?: string): HTMLElement {
  const role = inviteRoles.get(p.id) ?? "collaborator";
  const live = liveLinks(links.get(p.id));
  const l = linkFor(live, role);
  // Said whatever role is picked now: a pick made while the link was on its way is for the next one.
  const last = live?.find((x) => x.id === lastCopied.get(p.id));
  const making = makingLink.has(p.id);
  const done = !!l && copied.get(p.id) === l.id;
  // Both words stay focusable, so a keyboard user who pressed it is still on it after the redraw.
  const copy = button(making ? "Getting the link…" : done ? [icon(Check, 14), "Copied"] : [icon(Link, 14), "Copy secret link"], () => createLink(p, bead, canvas), `btn primary share-create${done ? " sent" : ""}`);
  copy.setAttribute("aria-disabled", String(making));
  return h(
    "div",
    { class: "share-link-form" },
    withContext(focusKeyed(copy, `share-create-${p.id}`), controlContext("Copy a secret link for the picked role", p)),
    last ? h("p", { class: "share-next", role: "status" }, copiedNext(last)) : null,
  );
}

/** Parts of Share the host opened (a project and a part): each starts folded. */
const unfolded = new Set<string>();
function fold(p: Project, part: string, ic: Parameters<typeof icon>[0], title: string, ...body: (Node | null)[]): HTMLElement {
  const key = `share-${part}-${p.id}`;
  const el = h("details", { class: `share-card share-fold share-${part}` }, focusKeyed(h("summary", {}, icon(ic), title), key), ...body) as HTMLDetailsElement;
  el.open = unfolded.has(key);
  const keep = (open: boolean) => void (open ? unfolded.add(key) : unfolded.delete(key));
  // A press is kept at once, so a redraw before the toggle event lands doesn't undo it.
  el.querySelector("summary")?.addEventListener("click", (e) => void (e.defaultPrevented || keep(!el.open)));
  el.addEventListener("toggle", () => keep(el.open));
  return el;
}

/** What the host has typed in each address box (per project and card), so a redraw keeps it. */
const emailDrafts = new Map<string, string>();
/** Invites made for an address this session, per project, newest last: emailed by Yoke, or made
 *  for the host to send (`copied` once its link is on the clipboard), each with its invite's id. The addresses are kept only here, not on the
 *  Mac or the relay. */
type Emailed = { email: string; role: RoomRole; how: "emailed" | "copied" | "made"; invite: string };
const sentLabel = (x: Emailed) => ({ emailed: "Emailed", copied: "Link copied", made: "Link made" })[x.how];
const emailed = new Map<string, Emailed[]>();
/** The invite whose Emailed line shows, per project, until the next one or until it is withdrawn. */
const lastEmailed = new Map<string, Emailed>();

/** Stop an emailed invite's link from working, and take its row away. It doesn't remove whoever
 *  already used it, so say that. */
function withdrawEmailed(p: Project, x: Emailed) {
  signedIn(sharing(p), () =>
    void runSignedIn(p, async () => {
      const used = await call<boolean>("room_link_revoke", { id: p.id, link: x.invite });
      edited(p.id);
      void loadInvites(p);
      emailed.set(p.id, (emailed.get(p.id) ?? []).filter((y) => y !== x));
      if (lastEmailed.get(p.id) === x) lastEmailed.delete(p.id);
      const invite = `The ${roleLabel(x.role)} invite to ${x.email}`;
      say(p.id, used ? `${invite} was already used. To take out whoever used it, use Remove under People.` : `${invite} no longer works.`);
    }),
  );
}

/** Rethrows a send's error, offering `x` as a link to copy when the invite couldn't be emailed. */
const orCopyLink = (x: Unsent) => (e: UiError): never => {
  throw e.kind === "invite_not_emailed" ? { ...e, offer: x } : e;
};

/** Make a new invite like the one that couldn't be emailed, and copy its link for the host to send. */
function copyUnsent(p: Project, x: Unsent) {
  // A second press while the first makes its invite would make another.
  if (unsent.get(p.id) !== x) return;
  const why = notes.get(p.id) ?? "";
  const slot = clipboardSlot();
  signedIn(sharing(p), () =>
    void runSignedIn(p, async () => {
      say(p.id, "Making an invite link…");
      render();
      const { bead, canvas } = x;
      let made: { id: string; link: string };
      try {
        made = await call<{ id: string; link: string }>("room_invite", { id: p.id, name: p.name, role: x.role, ...(bead ? { bead } : {}), ...(bead && canvas ? { canvas } : {}) });
      } catch (e) {
        slot.fail(e);
        // The offer stays, under the note `run` sets for this error, or, when it opens the Sign in
        // step instead, under the one before.
        say(p.id, why, x);
        throw { ...(e as UiError), offer: x };
      }
      letIn(p.id);
      edited(p.id);
      void loadInvites(p);
      const given = await slot.give(made.link);
      // A secret link copied before would read as this one.
      copied.delete(p.id);
      lastCopied.delete(p.id);
      emailed.set(p.id, [...(emailed.get(p.id) ?? []), { email: x.email, role: x.role, how: given ? "copied" : "made", invite: made.id }]);
      // The invite works once, so a refused copy shows it rather than losing it.
      say(p.id, given ? `${INVITE_COPIED} Send it only to ${x.email}: whoever opens it first can ask to join.` : `Couldn't copy the invite link. Select it here instead: ${made.link}`);
    }),
  );
}

/** Address boxes (per project and card) whose invite is on its way: their button reads Sending…. */
const sending = new Set<string>();
/** Address boxes whose invite the relay just emailed: their button reads Sent until COPIED_MS
 *  passes or the host starts typing the next address. */
const justSent = new Map<string, ReturnType<typeof setTimeout>>();
function clearSent(key: string) {
  clearTimeout(justSent.get(key));
  justSent.delete(key);
}

/** An address box and Email invite: Yoke emails the invite, or says it couldn't and offers a link. */
function emailInvite(p: Project, bead?: string, canvas?: string): HTMLElement {
  const key = `${p.id}\n${bead ?? ""}`;
  const to = h("input", { type: "email", class: "room-email", placeholder: "Email address", "aria-label": "Email address to invite" }) as HTMLInputElement;
  to.dataset.draft = key;
  to.value = emailDrafts.get(key) ?? "";
  // Sending… keeps the button focusable (aria-disabled, and the submit handler ignores a press),
  // so a keyboard user who pressed it is still on it after the redraw.
  const send = h("button", { type: "submit" });
  send.dataset.send = key;
  const paint = () => {
    const now = sending.has(key) ? "sending" : justSent.has(key) ? "sent" : "ready";
    send.className = `btn share-send${now === "sent" ? " sent" : ""}`;
    send.setAttribute("aria-disabled", String(now === "sending"));
    send.replaceChildren(...(now === "sending" ? ["Sending…"] : now === "sent" ? [icon(Check, 14), "Sent"] : ["Email invite"]));
  };
  paint();
  to.addEventListener("input", () => {
    emailDrafts.set(key, to.value);
    if (justSent.has(key)) {
      clearSent(key);
      paint();
    }
  });
  // The box or button this one replaces is still on screen while a redraw builds it: take its focus.
  const old = document.activeElement;
  if (old instanceof HTMLInputElement && old.dataset.draft === key) {
    queueMicrotask(() => to.isConnected && to.focus());
  } else if (old instanceof HTMLButtonElement && old.dataset.send === key) {
    queueMicrotask(() => send.isConnected && send.focus());
  }
  const form = h("form", { class: "room-email-form" }, to, " ", send);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (sending.has(key)) return;
    const email = to.value.trim();
    if (!email) return to.focus();
    const role = inviteRoles.get(p.id) ?? "collaborator";
    signedIn(sharing(p), () =>
      void runSignedIn(p, async () => {
        clearSent(key);
        sending.add(key);
        render();
        // The relay makes the invite before the mail goes out: read the history either way.
        let invite: string;
        try {
          invite = await whileInviting(p.id, () => call<string>("room_invite_email", { id: p.id, name: p.name, email, role, ...(bead ? { bead } : {}), ...(bead && canvas ? { canvas } : {}) }).catch(orCopyLink({ email, role, bead, canvas })));
          letIn(p.id);
        } finally {
          sending.delete(key);
          void loadInvites(p);
        }
        // Keep an address the host started typing while this one went, and don't say Sent beside it.
        const next = (emailDrafts.get(key) ?? "").trim();
        if (next === email) emailDrafts.delete(key);
        const sent: Emailed = { email, role, how: "emailed", invite };
        // A second invite to the same address gets its own row: the first one's link still works.
        emailed.set(p.id, [...(emailed.get(p.id) ?? []), sent]);
        lastEmailed.set(p.id, sent);
        if (next === email || !next) {
          justSent.set(
            key,
            setTimeout(() => {
              justSent.delete(key);
              render();
            }, COPIED_MS),
          );
        }
      }),
    );
  });
  return form;
}

/** The last invite Yoke emailed, which stays until the next one. */
function emailSent(p: Project): HTMLElement | null {
  const last = lastEmailed.get(p.id);
  if (!last) return null;
  const sent = h("span", { class: "share-sent", role: "status" }, icon(Check, 14), `Emailed to ${last.email}`);
  sent.title = "Whoever opens the link first can join.";
  return sent;
}

/** Check the relay at launch and hourly, and redraw when that changes what shows. While it
 *  doesn't answer, check again after `retry`, doubling each time up to the hourly check. */
export function watchRelay(every = 60 * 60 * 1000, retry = 30_000) {
  let wait = Math.min(retry, every);
  const check = async () => {
    const up = await call<boolean>("relay_up").catch(() => false);
    if (up !== state.relayUp) {
      state.relayUp = up;
      render();
    }
    setTimeout(check, up ? every : wait);
    wait = up ? Math.min(retry, every) : Math.min(wait * 2, every);
  };
  void check();
}

const creating = new Set<string>();
/** Make the room, counted in `creating` until it answers; Retry runs this again. */
async function createRoom(id: string) {
  creating.add(id);
  try {
    return await call<RoomView>("room_create", { id });
  } finally {
    creating.delete(id);
  }
}
/** Projects whose room `prepareInvite` is reading. */
const preparing = new Set<string>();
/** Share is on its way for `p`: its room is being read or made, or that waits on sign-in. */
const settingUp = (p: Project) => preparing.has(p.id) || creating.has(p.id) || awaitsSignIn(sharing(p));
/** What Share draws until the room is known: its cards, with nobody in it yet. */
const NOT_YET: RoomView = { online: true, members: [], held: [] };
/** The projects whose Share a button opened on a role of its own choosing (`shareAs`), each with the
 *  role the person had picked before, if any. */
const sharedAs = new Map<string, RoomRole | undefined>();
/** Open project `id`'s Share on `role`. With none, a role an earlier button chose gives way to the one
 *  the person picked before it, so it is never what the next person is invited as unasked. */
export function shareAs(id: string, role: RoomRole | null) {
  if (role) {
    if (!sharedAs.has(id)) sharedAs.set(id, inviteRoles.get(id));
    inviteRoles.set(id, role);
    return;
  }
  const before = sharedAs.get(id);
  if (!sharedAs.delete(id)) return;
  if (before) inviteRoles.set(id, before);
  else inviteRoles.delete(id);
}

/** The Invite people action resumes the same project after sign-in. */
export async function prepareInvite(p: Project) {
  copied.delete(p.id);
  lastCopied.delete(p.id);
  preparing.add(p.id);
  try {
    if (!rooms.has(p.id)) {
      const view = await call<RoomView | null>("room_view", { id: p.id });
      if (!rooms.has(p.id)) setRoom(p.id, view);
      readRecovered(p.id);
    }
  } catch (e) {
    preparing.delete(p.id);
    readFailed(p.id, e);
    render();
    return;
  }
  preparing.delete(p.id);
  // The host can do nothing in it, so there is nothing to refresh: read where it stands.
  if (rooms.get(p.id)?.key?.halt) return void load(p.id);
  if (rooms.get(p.id)) {
    // Opening the dialog reads who has joined, and with the room the invites, as they are now;
    // the cards keep showing the links last read until the new read answers. Opening again is
    // also a fresh try after a failed read. Its error goes without a draw here: a draw now would
    // start a read the refresh's answer then repeats; the refresh draws when it answers.
    inviteErrors.delete(p.id);
    void act(p, "refresh");
    return;
  }
  if (unreadable.has(p.id) || creating.has(p.id)) return;
  // A retry after signing in again goes through the same checks, so it never makes a second room.
  const create = (again: boolean) => {
    if (rooms.get(p.id) || unreadable.has(p.id) || creating.has(p.id)) return;
    void run(p, () => createRoom(p.id), again ? () => create(false) : undefined);
  };
  signedIn(sharing(p), () => create(true));
}

/** Projects whose move to the live server is under way. */
const moving = new Set<string>();

/** Move the project's room to Yoke's live server; its links are read again from there. */
function moveRoom(p: Project) {
  if (moving.has(p.id)) return;
  moving.add(p.id);
  render();
  void runSignedIn(p, () => call<RoomView>("room_move", { id: p.id })).finally(() => {
    moving.delete(p.id);
    staleInvites.add(p.id);
    render();
  });
}

/** Projects whose Move sharing to the live server waits for a second press, with the timer that ends it. */
const confirmingMove = new Map<string, ReturnType<typeof setTimeout>>();

/** Stop waiting for the second press. */
function unconfirm(id: string) {
  clearTimeout(confirmingMove.get(id));
  confirmingMove.delete(id);
}

/** What a move leaves where it is: people took it for the whole project moving. Another Mac's
 *  project, or one with its tasks or chat in another store, isn't all on this Mac. */
function whatStays(p: Project): string {
  const here = !isRemote(p.kitchen.host) && (p.task_tracker ?? "beads") === "beads" && (p.storage?.chat ?? "jsonl") === "jsonl";
  return `The project's tasks and chat stay ${here ? "on this Mac" : "where they are"}.`;
}

/** For a room on Yoke's test server: what moving it does, and the button that does it. */
function moveCard(p: Project): HTMLElement {
  return h(
    "div",
    { class: "room-note" },
    `This project is shared through Yoke's test server. Move sharing to Yoke's live server: everyone you let in keeps their access without a new link, and secret links you already sent still bring people in. ${whatStays(p)} `,
    moveControls(p),
  );
}

/** The button that moves `p`'s room to the live server, which asks once more since a move can't
 *  be undone. */
function moveControls(p: Project): HTMLElement {
  const busy = moving.has(p.id);
  // The second press stays offered only briefly, so a later visit never finds it armed.
  const ask = () => {
    unconfirm(p.id);
    confirmingMove.set(p.id, setTimeout(() => (confirmingMove.delete(p.id), render()), 10_000));
    render();
  };
  const go = () => (unconfirm(p.id), moveRoom(p));
  const controls = confirmingMove.has(p.id) && !busy
    ? h(
        "span",
        {},
        "Only sharing moves. It can't be moved back. ",
        withContext(button("Move sharing", go, "link"), controlContext("Move this project's sharing to Yoke's live server, keeping its members; its tasks and chat don't move", p)),
        " · ",
        button("Cancel", () => (unconfirm(p.id), render()), "link"),
      )
    : button(busy ? "Moving sharing to the live server…" : "Move sharing to the live server", ask, "link");
  if (controls instanceof HTMLButtonElement) controls.disabled = busy;
  return controls;
}

/** For a task that asks the host to move `p` to the live server: the Share card's move button,
 *  with what stays, which says so once the room has moved. Null while the room is unread (reading it), or for a
 *  room that was never on the test server. */
export function liveServerMove(p: Project): HTMLElement | null {
  const key = liveServerMoveKey(p);
  if (key === "unread" && !failedReads.has(p.id)) void load(p.id);
  if (key === "unread" || key === "none") return null;
  return key === "moved"
    ? h("span", { class: "muted" }, `Sharing moved to Yoke's live server. ${whatStays(p)}`)
    : h("span", {}, moveControls(p), " ", h("span", { class: "muted" }, whatStays(p)));
}

/** Where `p`'s move to the live server stands, so a view that draws `liveServerMove` can tell
 *  when to draw it again. */
export function liveServerMoveKey(p: Project): "unread" | "none" | "movable" | "confirming" | "moving" | "moved" {
  const r = rooms.get(p.id);
  if (r === undefined) return "unread";
  if (!r || !(r.movable || r.moved)) return "none";
  return moving.has(p.id) ? "moving" : confirmingMove.has(p.id) ? "confirming" : r.movable ? "movable" : "moved";
}

/** A project's room: invite, members, Hold and held messages. Opened from `bead`'s `canvas`,
 *  the invite link opens on that canvas of that card. */
export function roomFacts(p: Project, bead?: string, canvas?: string): HTMLElement {
  const known = rooms.get(p.id);
  const unread = known === undefined && !failedReads.has(p.id);
  if (unread) void load(p.id);
  const waiting = !known && (unread || settingUp(p));
  const r = waiting ? NOT_YET : known;
  const note = waiting ? undefined : notes.get(p.id);
  const tag = (el: HTMLElement, purpose: string) => withContext(el, controlContext(purpose, p));
  const retry = retries.get(p.id);
  const retryButton: HTMLButtonElement | null = retry ? button("Retry", () => signedIn("share this project", () => {
    if (!retry || retries.get(p.id) !== retry) return;
    retryButton!.disabled = true;
    void runSignedIn(p, retry);
  }), "link") : null;
  const retryControl = retryButton ? tag(retryButton, "Retry sharing this project") : null;
  const missed = unsent.get(p.id);
  const copyInvite = missed
    ? tag(button("Copy invite link", () => copyUnsent(p, missed), "link"), `Copy a new single-use ${roleLabel(missed.role)} invite link to send to ${missed.email} yourself`)
    : null;
  const noteAttrs: Record<string, string> = retry || copyInvite ? { class: "room-note", role: "alert" } : { class: "room-note" };
  if (!r) {
    const start = button("Invite someone to this project", () => void prepareInvite(p), "link");
    // A saved room that can't be read or reopened blocks a new one until it is forgotten.
    const forget = !unreadable.has(p.id)
      ? null
      : closing.has(p.id)
        ? h(
            "span",
            {},
            "Forget it? Links to items shared from this project stop working, and people who joined can't be removed from Yoke's server without it. ",
            button("Forget", () => {
              closing.delete(p.id);
              unreadable.delete(p.id);
              // A failed Forget keeps the saved room, so it offers Forget again.
              void act(p, "close").then(() => notes.has(p.id) && (unreadable.add(p.id), render()));
            }, "link"),
            " · ",
            button("Keep it", () => (closing.delete(p.id), render()), "link"),
          )
        : button("Forget saved sharing…", () => (closing.add(p.id), render()), "link");
    return h("div", { class: "room" }, tag(start, "Share this project so the people you invite can join it"), note ? h("div", noteAttrs, note, " ", retryControl, " ", forget) : null);
  }
  // Out of step, or the Keychain locked: nothing else here would work.
  if (r.key?.halt) return h("div", { class: "room" }, keyLine(p, r));
  // Share owns the refreshes: it reads the invites when it has none yet, or when they may have
  // changed (a failed read waits for Try again).
  if (!waiting && !r.cut_off && !loadingInvites.has(p.id) && !inviteErrors.has(p.id) && (staleInvites.has(p.id) || !links.has(p.id))) void loadInvites(p);
  // A held message from someone not listed yet: read who has joined, once per person.
  // Once listed, forget the ask: someone removed who writes again is read again.
  for (const m of r.members) askedAbout.delete(`${p.id} ${m.id}`);
  for (const x of r.held) {
    const asked = `${p.id} ${x.member}`;
    if (!r.members.some((m) => m.id === x.member) && !askedAbout.has(asked)) {
      askedAbout.add(asked);
      void act(p, "refresh");
    }
  }
  const linkError = inviteErrors.get(p.id);
  const nameOf = (id: string) => spelled(r.members.find((m) => m.id === id)?.name ?? "") || "Someone who joined";
  const admitted = (id: string) => !!r.members.find((m) => m.id === id)?.admitted;
  const section = (ic: Parameters<typeof icon>[0], title: string, ...body: (Node | string | null)[]) =>
    h("section", { class: "share-card" }, h("h3", {}, icon(ic), title), ...body);
  if (r.cut_off) {
    return h("div", { class: "room" }, "The people you invited can't reach this project: sharing doesn't recognize your signed-in account. Log in as whoever shared it and reopen Yoke; if that's you, use Report a problem.");
  }
  const domain = waiting ? null : domainShare(p);
  // Someone who joined again since is listed as a member, not as gone.
  const leftDomain = (r.left_domain ?? []).filter((x) => !r.members.some((m) => m.id === x.id));
  const root = h(
    "div",
    { class: "room share" },
    r.online ? null : h("div", { class: "room-note" }, "Connecting…"),
    keyLine(p, r),
    r.movable ? moveCard(p) : null,
    r.moved ? oldLinks(p) : null,
    section(
      UserPlus,
      "Invite people",
      roleChoice(p),
      linkForm(p, bead, canvas),
      linkError ? h("div", { class: "room-note", role: "alert" }, linkError, " ", tryAgain(p)) : null,
      h("div", { class: "share-email" }, h("span", { class: "share-or" }, "or"), emailInvite(p, bead, canvas), emailSent(p)),
    ),
    r.members.length || emailed.get(p.id)?.length || r.requests?.length || dismissed.has(p.id) || leftDomain.length
      ? section(
          Users,
          "People",
          ...requestRows(p, r),
          dismissedNote(p),
          ...r.members.map((m) =>
            h(
              "div",
              { class: "share-person" },
              memberAvatar(initials(m.name), m.name, photoAt(m.photo), null),
              h("span", { class: "share-person-name" }, spelled(m.name)),
              h("span", { class: "share-person-role" }, roleLabel(m.role)),
              r.came?.[m.id] ? h("span", { class: "share-person-came" }, joinedLine(r.came[m.id])) : null,
              !m.admitted && m.asked_again ? h("span", { class: "share-person-role", title: ASKED_AGAIN_CHECK }, ASKED_AGAIN) : null,
              deviceNote(r.key, m.id) ? h("span", { class: "share-person-role share-person-device" }, deviceNote(r.key, m.id)) : null,
              m.admitted ? null : tag(button(`Admit ${spelled(m.name)}`, () => act(p, "admit", { member: m.id }), "link"), `Admit ${spelled(m.name)} as ${roleLabel(m.role)}`),
              removeControl(p, r, m, "link"),
            ),
          ),
          ...leftDomain.map((x) =>
            h(
              "div",
              { class: "share-person left" },
              memberAvatar(initials(x.name), x.name, photoAt(x.photo), null),
              h("span", { class: "share-person-name" }, spelled(x.name)),
              h("span", { class: "share-person-role" }, `Left ${x.domain}`),
            ),
          ),
          ...(emailed.get(p.id) ?? []).map((x) =>
            h(
              "div",
              { class: "share-person invited" },
              h("span", { class: "share-person-name" }, x.email),
              h("span", { class: "share-person-role" }, roleLabel(x.role)),
              h("span", { class: "share-person-role" }, sentLabel(x)),
              iconButton(X, `Withdraw the ${roleLabel(x.role)} invite to ${x.email}`, () => withdrawEmailed(p, x), "share-withdraw"),
            ),
          ),
        )
      : null,
    fold(p, "settings", Link, `Link settings: new links ${lastsWords(newLasts.get(p.id) ?? null)}`, lastsPicker(p)),
    domain ? fold(p, "domains", Globe, domainsTitle(p), ...domain) : null,
    inviteHistory(p, r.members, bead, canvas),
    r.held.some(needsHost) ? h("div", { class: "room-note" }, "Messages from the people you invited wait for your Approve before any agent starts on them. They're in your Inbox too.") : null,
    ...r.held.map((x) => {
      const recipient = x.cook || x.hire || x.offer ? heldTo(x) : null;
      return h(
        "div",
        { class: "room-held" },
        h("b", {}, recipient ? `${nameOf(x.member)} → ${recipient}${x.hire || x.offer ? "" : ": "}` : `${nameOf(x.member)}: `),
        ...(x.hire || x.offer ? [] : heldWords(x.text, p.id, `share ${p.id} ${x.member} ${x.id}`)),
        // The host approves the destination and the accompanying context.
        x.context ? h("pre", { class: "room-context" }, x.context) : null,
        " ",
        ...(needsHost(x)
          ? [
              ...heldSinceParts(x),
              admitted(x.member) ? tag(button(approveLabel(x), () => act(p, "approve", { member: x.member, msg: x.id }), "link"), approveTip(x)) : "waiting for Admit",
              " · ",
            ]
          : []),
        hireStep(x) === "starting" ? null : tag(button(denyLabel(x), () => act(p, "discard", { member: x.member, msg: x.id }), "link"), denyTip(x, nameOf(x.member))),
        hireNote(x) ? h("p", { class: "room-hire-note", role: "status" }, hireNote(x)) : null,
        x.capped ? h("p", { class: "room-held-capped muted" }, x.capped) : null,
      );
    }),
    ...justAdded(r).map((a) => h("div", { class: "room-hire-added", role: "status" }, h("b", {}, `${nameOf(a.member)} → `), `Added ${a.name}.`)),
    note ? h("div", { ...noteAttrs, class: "room-note share-note" }, note, " ", copyInvite, copyInvite && retryControl ? " · " : null, retryControl) : null,
  );
  if (waiting) {
    root.setAttribute("aria-busy", "true");
    // The address box stays live: what's typed there is kept for when the room is ready.
    for (const c of root.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>("button, select, input[type=radio]")) c.disabled = true;
  }
  return root;
}

/** After Dismiss: who was dismissed, with Undo. */
function dismissedNote(p: Project): HTMLElement | null {
  const x = dismissed.get(p.id);
  if (!x) return null;
  return h("div", { class: "room-note" }, `Dismissed ${spelled(x.name)}'s request to join. `, button("Undo", () => answer(p, x, "reopen"), "link"));
}

/** When each project's header last tried to read its room and failed. */
const peekFailed = new Map<string, number>();
/** How long the header waits before reading a room again after a failed read. */
export const PEEK_RETRY_MS = 30_000;

/** The header's read of a room: after a failure the header is
 *  drawn again, and so read again, PEEK_RETRY_MS later; the failure is never kept as the room's
 *  error, which is Invite people's to show. */
const peeking = new Set<string>();
async function peek(id: string) {
  if (peeking.has(id) || loading.has(id) || failedReads.has(id) || Date.now() - (peekFailed.get(id) ?? -Infinity) < PEEK_RETRY_MS) return;
  // Its own in-flight set, so it never holds off Invite people's read or a room change's.
  peeking.add(id);
  try {
    const view = await call<RoomView | null>("room_view", { id });
    // A read that finished meanwhile is as new or newer: keep it.
    if (!rooms.has(id)) setRoom(id, view);
    peekFailed.delete(id);
  } catch (e) {
    // Refused before it was sent: the app redraws once the swarm is ready, and that reads again.
    if (refusedWhilePreparing(e)) return;
    peekFailed.set(id, Date.now());
    setTimeout(render, PEEK_RETRY_MS);
    return;
  } finally {
    peeking.delete(id);
  }
  render();
}

/** People the host hasn't let in yet; read like the header's avatars, so a sidebar light needs no
 *  open dialog. A guest's own Yoke has no say in who joins. */
export function waitingToJoin(p: Project): Member[] {
  if (isGuestIn(p.id)) return [];
  const r = rooms.get(p.id);
  if (r === undefined && state.relayUp) void peek(p.id);
  return r && !r.key?.halt ? r.members.filter((m) => !m.admitted) : [];
}

/** Who asked to join `p` from a shared item and waits on the host's answer. */
export function askingToJoin(p: Project): string[] {
  if (isGuestIn(p.id)) return [];
  return openRequests(p).map((x) => spelled(x.name));
}

/** The open requests to join `p`; none while the host can't answer one. */
const openRequests = (p: Project): JoinRequest[] => {
  const r = rooms.get(p.id);
  return isGuestIn(p.id) || !r || r.key?.halt ? [] : (r.requests ?? []).filter((x) => x.status === "open");
};

/** A card at the end of the host's chat for what the project's key needs, then one for each person
 *  waiting to join, with the Share dialog's actions, and for each open request to join from a
 *  shared item, with Admit and Dismiss. */
export function waitingCards(p: Project): HTMLElement[] {
  const r = isGuestIn(p.id) ? null : rooms.get(p.id);
  const key = r ? keyLine(p, r) : null;
  const asks = openRequests(p).map((x) =>
    h(
      "section",
      { class: "agent-prompt", "aria-label": `${spelled(x.name)} asked to join` },
      h("h3", {}, memberAvatar(initials(x.name), x.name, photoAt(x.photo), null), `${spelled(x.name)} asked to join`),
      h("p", { class: "question" }, `${x.email}. ${requestFrom(x)}. Admit sends them a Viewer invite. ${x.returning ? "You removed them before, so once they use it they wait for your Admit again." : "They're let in when they use it."}`),
      h(
        "div",
        { class: "options" },
        withContext(button(`Admit ${spelled(x.name)}`, () => answer(p, x, "admit"), "btn primary"), controlContext(`Send ${spelled(x.name)} a Viewer invite to ${p.name}`, p)),
        withContext(button("Dismiss", () => answer(p, x, "dismiss"), "btn"), controlContext(`Dismiss ${spelled(x.name)}'s request to join ${p.name}`, p)),
      ),
    ),
  );
  const keyCard = key ? [h("section", { class: "agent-prompt", "aria-label": `Sharing ${p.name}` }, h("h3", {}, "Sharing"), key)] : [];
  return [...keyCard, ...asks, ...waitingToJoin(p).map((m) =>
    h(
      "section",
      { class: "agent-prompt", "aria-label": waitingTitle(m) },
      h("h3", {}, memberAvatar(initials(m.name), m.name, photoAt(m.photo), null), waitingTitle(m)),
      // A Viewer can't send, so there are no messages to wait.
      h("p", { class: "question" }, `As ${roleLabel(m.role)}.${m.role === "viewer" ? "" : ` Their messages wait until you admit them.${withoutAgents(p) ? "" : " Then those to agents wait for your Approve, and those only to people go in the chat."}`}${m.asked_again ? ` ${ASKED_AGAIN_CHECK}` : ""}`),
      h(
        "div",
        { class: "options" },
        withContext(button(`Admit ${spelled(m.name)}`, () => act(p, "admit", { member: m.id }), "btn primary"), controlContext(`Let ${spelled(m.name)} send messages to the Concierge`, p)),
        removeControl(p, r!, m, "btn danger"),
      ),
    ),
  )];
}

/** A message from someone the host invited, waiting for the host's Approve before any agent gets it. */
export interface HeldRequest {
  project: Project;
  held: Held;
  /** Who sent it, as the room lists them. */
  who: string;
  /** Approve can go: they're let in. Until then it also waits for Admit. */
  admitted: boolean;
}

/** How long a held message has waited, then a separator; nothing for one an older Yoke held. */
function heldSinceParts(x: Held): (HTMLElement | string)[] {
  const since = heldSince(x);
  return since === null ? [] : [h("span", { class: "room-held-since", "data-held-at": String(x.held_at) }, since), " · "];
}

/** Whether a message sent in `channel` of `project` waits for the host. */
export const heldIn = (project: string, channel: string): boolean => !!rooms.get(project)?.held.some((x) => x.channel === channel);

/** Every message waiting for the host's Approve in `projects`, the host's own. */
export function heldRequests(projects: readonly Project[]): HeldRequest[] {
  return projects.flatMap((p) => {
    if (isGuestIn(p.id)) return [];
    const r = rooms.get(p.id);
    if (r === undefined && state.relayUp) void peek(p.id);
    if (!r || r.key?.halt) return [];
    return r.held.map((held) => {
      const m = r.members.find((x) => x.id === held.member);
      return { project: p, held, who: spelled(m?.name ?? "") || "Someone who joined", admitted: !!m?.admitted };
    });
  });
}

const justAdded = (r: RoomView): AddedHire[] => (r.added ?? []).filter((a) => a.at + ADDED_SHOWN_MS > Date.now());

/** The new agents added on the host's Approve in the last minute, and those that started without it
 *  until the host dismisses them, in `projects`. */
export function addedHires(projects: readonly Project[]): { project: Project; who: string; added: AddedHire }[] {
  return projects.flatMap((p) => {
    const r = isGuestIn(p.id) ? null : rooms.get(p.id);
    return r ? (r.added ?? []).filter((a) => a.unasked || a.at + ADDED_SHOWN_MS > Date.now()).map((added) => ({ project: p, who: r.members.find((m) => m.id === added.member)?.name || added.who || "Someone who joined", added })) : [];
  });
}

/** Approve or Deny a held message from outside Share. Resolves to why it failed, if it did. */
export function answerHeld(x: HeldRequest, approve: boolean): Promise<string | null> {
  return settle(x.project, approve ? "approve" : "discard", x.held);
}

/** Take an agent that started unasked off the Inbox. Resolves to why it failed, if it did. */
export function dismissAdded(p: Project, a: AddedHire): Promise<string | null> {
  return settle(p, "discard", a);
}

async function settle(p: Project, act: "approve" | "discard", x: { member: string; id: string }): Promise<string | null> {
  try {
    const v = await call<RoomView | null>("room_act", { id: p.id, act, member: x.member, msg: x.id });
    setRoom(p.id, v);
    render();
    return null;
  } catch (e) {
    // The room may have moved on meanwhile (sent, denied, or its sender left): read it again.
    void load(p.id);
    return (e as UiError)?.message || "That didn't go through. Try again.";
  }
}

/** The Owners' own agents in the host's project `p`, approved or waiting for Approve; none in a
 *  project the viewer joined, whose list comes with the host's agents. */
export function hostOwnerAgents(p: Project): SharedOwnerAgent[] {
  if (isGuestIn(p.id)) return [];
  const r = rooms.get(p.id);
  if (r === undefined && state.relayUp) void peek(p.id);
  return r?.owner_agents ?? [];
}

/** The host's Remove of an Owner's approved agent: it leaves the project's agents for everyone.
 *  Resolves to why it failed, if it did. */
export async function removeOwnerAgent(p: Project, a: SharedOwnerAgent): Promise<string | null> {
  try {
    setRoom(p.id, await call<RoomView | null>("room_act", { id: p.id, act: "remove_agent", member: a.member, agent: a.name }));
    render();
    return null;
  } catch (e) {
    void load(p.id);
    return (e as UiError)?.message || "That didn't go through. Try again.";
  }
}

/** The host's Stop of what the project's messages have an Owner's agent doing: it stays in the
 *  project. Resolves to why it failed, if it did. */
export async function stopOwnerAgent(p: Project, a: SharedOwnerAgent): Promise<string | null> {
  try {
    setRoom(p.id, await call<RoomView | null>("room_act", { id: p.id, act: "stop_agent", member: a.member, agent: a.name }));
    render();
    return null;
  } catch (e) {
    void load(p.id);
    return (e as UiError)?.message || "That didn't go through. Try again.";
  }
}

/** The people the host admitted to the project's room, as last read; none when it has no room. */
export function admittedMembers(p: Project): Member[] {
  if (isGuestIn(p.id)) return [];
  const r = rooms.get(p.id);
  if (r === undefined && state.relayUp) void peek(p.id);
  return r?.members.filter((m) => m.admitted) ?? [];
}

/** Whether member `id` can't read a private channel: their Yoke hasn't said it can. An older one,
 *  and one not opened since it was updated, says nothing. */
export function needsYokeUpdate(p: Project, id: string): boolean {
  const readers = rooms.get(p.id)?.channel_readers;
  return !!readers && !readers.includes(id);
}

/** Whether project `id` has a room this Mac has read: it is shared with someone. */
export function isShared(id: string): boolean {
  return !!rooms.get(id);
}

/** `isShared`, or not known yet: this Mac hasn't read project `id`'s room, and the relay answers. */
export function mayBeShared(id: string): boolean {
  const room = rooms.get(id);
  return room === undefined ? !!state.relayUp : !!room;
}

/** A member's circle as a button that opens their panel; its face moves in from `memberAvatar`, photo and all. */
function avatarButton(m: Member, pick: AvatarPick): HTMLElement {
  const face = memberAvatar(initials(m.name), m.name, photoAt(m.photo), null);
  const b = button([...face.childNodes], () => pick.open(m), "member-avatar member-avatar-open");
  b.setAttribute("title", `About ${spelled(m.name)}`);
  b.setAttribute("aria-label", spelled(m.name));
  b.setAttribute("aria-pressed", String(pick.pressed(m)));
  return b;
}

/** The room's people as the host's app last read them; null while unread or with no room. */
export function roomMembers(p: Project): Member[] | null {
  const r = rooms.get(p.id);
  if (r === undefined && state.relayUp) void peek(p.id);
  return r?.members ?? null;
}

/** What pressing a member's circle does: open their panel, and whether it is the one open now. */
export interface AvatarPick {
  open: (m: Member) => void;
  pressed: (m: Member) => boolean;
}

/** The project's members as small round avatars for its header, names on hover; nothing
 *  when it has no room or no one has been admitted yet. With `pick`, each circle is a button. */
export function memberAvatars(p: Project, pick?: AvatarPick): HTMLElement | null {
  const r = rooms.get(p.id);
  // Rooms need the relay: until it answers there is no one to show, and nothing to read yet.
  if (r === undefined && state.relayUp) void peek(p.id);
  const { shown, more: rest } = avatarRow(r?.members ?? []);
  const more = rest.map(spelled);
  if (!shown.length) return null;
  return h(
    "span",
    { class: "member-avatars", role: "group", "aria-label": "People in this project", title: [...shown.map((m) => spelled(m.name)), ...more].join(", ") },
    ...shown.map((m) => (pick ? avatarButton(m, pick) : memberAvatar(initials(m.name), m.name, photoAt(m.photo)))),
    more.length ? memberAvatar(`+${more.length}`, more.join(", "), null, `${more.length} more: ${more.join(", ")}`) : null,
  );
}
