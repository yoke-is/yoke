// Direct messages in the window: each shared project's conversations, read now and then, and the
// one conversation open beside the project. The Rust side (dm.rs) keeps and counts them.
import { call, render, state } from "./app";
import { chat } from "./chat";
import { picturesOf, sameList, sameThread, withPictures, type DmList, type DmThread } from "./dmLogic";
import { plainSentence } from "./logic";
import { NO_NAME } from "./peopleMentionLogic";
import { SOON } from "./renderSoon";
import { isGuestIn, joinedIn } from "./role";
import { roomMembers } from "./room";
import { hidePanels, putSettingsBehind } from "./settingsFront";
import { spelled } from "./spelledName";
import { closeSupport } from "./supportDm";
import { rosterPhoto } from "./ownerRoster";

const POLL_MS = 5000;

/** Project id → its conversations as last read. */
export const dmLists = new Map<string, DmList>();

/** The conversation open in the side panel. */
let open: { project: string; with: string } | null = null;
/** The open conversation's messages as last read, and what the last read failed with. */
let thread: { key: string; got: DmThread | null; error: string | null } | null = null;

const keyOf = (o: { project: string; with: string }) => `${o.project}|${o.with}`;

export function dmOpen(project: string): string | null {
  return open?.project === project ? open.with : null;
}

/** The open conversation's messages, once read; an error says why they couldn't be. */
export function openThread(): { got: DmThread | null; error: string | null } | null {
  return open && thread?.key === keyOf(open) ? thread : null;
}

/** Conversations whose copy on this Mac was deleted this session, "project|with": each one's
 *  panel offers Undo, which dm.rs allows for a day. */
const deleted = new Set<string>();

export function dmDeleted(project: string, other: string): boolean {
  return deleted.has(keyOf({ project, with: other }));
}

export function openDm(project: string, other: string): void {
  // One conversation beside the view at a time: a Yoke team one would otherwise stay in front.
  closeSupport();
  open = { project, with: other };
  putSettingsBehind(project);
  hidePanels(project, "log", "person");
  void readThread();
  render();
}

/** Project `from` goes by `to` from now on: its open conversation goes on there. */
export function moveDms(from: string, to: string): void {
  for (const key of [...deleted]) if (key.startsWith(`${from}|`) && deleted.delete(key)) deleted.add(to + key.slice(from.length));
  if (open?.project !== from) return;
  const was = thread?.key === keyOf(open) ? thread : null;
  open = { ...open, project: to };
  thread = was && { ...was, key: keyOf(open) };
  void readThread();
}

export function closeDm(): void {
  open = null;
  thread = null;
  render();
}

async function readList(id: string): Promise<void> {
  try {
    const list = await call<DmList>("dm_conversations", { id });
    if (sameList(dmLists.get(id), list)) return;
    dmLists.set(id, list);
    render(SOON);
  } catch (e) {
    // "invalid" is lib.rs's answer for a project with no one to write to here: never shared,
    // not let in yet, or left or removed. Its list goes. Any other failure, such as a read of
    // this Mac's files that failed ("failed"), may pass, so the last list stays.
    if ((e as { kind?: string }).kind === "invalid" && dmLists.delete(id)) render(SOON);
  }
}

async function readThread(): Promise<void> {
  if (!open) return;
  const at = { ...open };
  const key = keyOf(at);
  // As held when asking: the conversation may be closed and reopened before the answer.
  const had = picturesOf(thread?.key === key ? thread.got : null);
  try {
    const read = await call<DmThread>("dm_conversation", { id: at.project, with: at.with, have: [...had.keys()] });
    if (!open || keyOf(open) !== key) return;
    const got = withPictures(read, had);
    const was = thread?.key === key ? thread.got : null;
    thread = { key, got, error: null };
    if (!was || !sameThread(was, got)) render();
  } catch (e) {
    if (!open || keyOf(open) !== key) return;
    thread = { key, got: thread?.key === key ? thread.got : null, error: plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't read this conversation." }) };
    render();
  }
}

/** Read every shared project's conversations now, and the open one; the rest of the window draws
 *  from what was last read. */
export async function refreshDms(): Promise<void> {
  // Every project, not only those whose room this window has read (none yet after launch): one
  // never shared answers "invalid" and lists nothing.
  const ids = new Set(state.projects.map((p) => p.id));
  for (const id of [...dmLists.keys()]) if (!ids.has(id)) dmLists.delete(id);
  await Promise.all([...ids].map(readList));
  await readThread();
}

let polling = false;

/** Read every few seconds; a slow read is never stacked on. These are reads of this Mac's own
 *  files, which Stop allows (stop.rs), so they go on while everything is stopped. */
export function startDmPolling(): void {
  const tick = () => {
    if (polling) return;
    polling = true;
    void refreshDms().finally(() => { polling = false; });
  };
  tick();
  setInterval(tick, POLL_MS);
}

/** Send `text` to the open conversation's other person. Resolves with an error sentence, or null. */
export async function sendDm(text: string): Promise<string | null> {
  if (!open) return null;
  const { project, with: to } = open;
  return sendDmTo(project, to, text);
}

/** Send `text` to `to` in `project`, open or not. Resolves with an error sentence, or null. */
export async function sendDmTo(project: string, to: string, text: string): Promise<string | null> {
  try {
    await call("dm_send", { id: project, to, text });
  } catch (e) {
    return plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't send that." });
  }
  await Promise.all([readThread(), readList(project)]);
  return null;
}

/** Send `picture` with `text` to `to`, whichever conversation is open. An error sentence, or null. */
export async function sendPictureDm(project: string, to: string, text: string, picture: string): Promise<string | null> {
  try {
    await call("dm_send", { id: project, to, text, picture });
  } catch (e) {
    return plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't send that." });
  }
  void Promise.all([readThread(), readList(project)]);
  return null;
}

export async function resendDm(message: string): Promise<string | null> {
  if (!open) return null;
  const { project, with: to } = open;
  try {
    await call("dm_resend", { id: project, to, message });
  } catch (e) {
    return plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't send that again." });
  }
  await readThread();
  return null;
}

/** Delete this Mac's copy of the open conversation; the other person keeps theirs. Resolves with
 *  an error sentence, or null. */
export async function forgetDm(): Promise<string | null> {
  if (!open) return null;
  const at = { ...open };
  try {
    await call("dm_forget", { id: at.project, with: at.with });
  } catch (e) {
    return plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't delete your copy." });
  }
  deleted.add(keyOf(at));
  await Promise.all([readThread(), readList(at.project)]);
  render();
  return null;
}

export const NOTHING_TO_UNDO = "There's nothing left to bring back for this conversation.";

/** Undo: bring back the open conversation's deleted copy. */
export async function unforgetDm(): Promise<string | null> {
  if (!open) return null;
  const at = { ...open };
  let back: boolean;
  try {
    back = await call<boolean>("dm_unforget", { id: at.project, with: at.with });
  } catch (e) {
    return plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't bring your copy back." });
  }
  if (!back) {
    // Past its day, or already back: the note and its Undo go.
    deleted.delete(keyOf(at));
    render();
    return NOTHING_TO_UNDO;
  }
  deleted.delete(keyOf(at));
  await Promise.all([readThread(), readList(at.project)]);
  render();
  return null;
}

/** This person has seen the open conversation up to `at` (a message's `when`); false when that
 *  couldn't be saved, so it is tried again. */
export async function markDmRead(at: number): Promise<boolean> {
  if (!open) return false;
  const { project, with: other } = open;
  try {
    await call("dm_read", { id: project, with: other, at });
  } catch {
    return false;
  }
  await readList(project);
  return true;
}

/** Where `member`'s photo is, as far as this window knows: the host knows everyone's, an invited person
 *  the host's, everyone's in a project on the server, and an Owner those on their list. */
export function dmPhoto(p: string, member: string): string | null {
  const room = isGuestIn(p) ? joinedIn(p) : undefined;
  if (room) return (room.host_id === member ? room.host?.photo : room.server?.people.find((x) => x.id === member)?.photo ?? rosterPhoto(p, member)) ?? null;
  const project = state.projects.find((x) => x.id === p);
  return (project && roomMembers(project)?.find((x) => x.id === member)?.photo) ?? null;
}

export const UNNAMED = "Someone in this project";

/** Who a member id is in project `p`, as this Mac knows them. */
export function dmName(p: string, member: string): string {
  const project = state.projects.find((x) => x.id === p);
  if (project && !isGuestIn(p)) {
    const m = roomMembers(project)?.find((x) => x.id === member);
    if (m?.name.trim()) return spelled(m.name.trim());
  }
  if (isGuestIn(p) && joinedIn(p)?.host_id === member) return spelled(joinedIn(p)?.host?.name.trim() ?? "") || "The owner";
  // The host sends the names of the people in a person's groups; an id or NO_NAME is no name.
  const now = isGuestIn(p) ? joinedIn(p)?.channels?.names?.[member]?.trim() : undefined;
  if (now && now !== member && now !== NO_NAME) return spelled(now);
  // An invited person knows the others by the names on their messages.
  const events = chat.threads.get(p) ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    const a = (events[i] as { author?: { id?: string; name?: string } }).author;
    if (a?.id === member && a.name?.trim()) return spelled(a.name.trim());
  }
  return UNNAMED;
}
