// The chat's Channels panel: General, which every project starts with, the channels the host
// added, and + to add one. An invited person has the ones they can read, as the host's app shares
// them (`GuestView.channels`), and can't change them, only join and leave the public ones; an
// invited Admin can add one, which the host's app does for them.
import { andList } from "../addAgent";
import { settingsUnderTask } from "../settingsFront";
import { listen } from "@tauri-apps/api/event";
import { call, render, state, type GuestView } from "../app";
import { button, focusKeyed, h } from "../dom";
import { refusedWhilePreparing, type Project, type UiError } from "../logic";
import { GENERAL, ONLY_GENERAL, channelAgentsLine, channelGoneLine, channelOf, channelOldLine, channelPeopleLine, cleanChannelName, goneAgents, guestChannels, inChannel, joinedIn, readChannels, waitingByChannel, type Channel, type ChannelsView } from "../channelsLogic";
import { askMembers } from "../ownerRoster";
import { browserGuest } from "../platform";
import { admittedOwner, isGuestIn, joinedIn as joinedProject, onServer as movedTo } from "../role";
import { admittedMembers, heldIn, needsYokeUpdate } from "../room";
import { spelled } from "../spelledName";
import type { ChatEvent } from "../thread";
import { decodeReply } from "../replyLogic";
import { HOST_ONLY } from "../imessageLogic";
import { Settings, Lock, Hash, Pin, SquarePen, Users } from "lucide";
import { closeThreadList, dropThread, heldAt, listThreads, newChatShown, openThread, setThread, threadsListed } from "../threadOpen";
import { icon, ThreadIcon } from "./icons";
import { sidePanel } from "./sidePanel";
import { dmLists, dmName, dmOpen, openDm } from "../dm";
import { dmRows } from "../dmLogic";
import { shutOut } from "../role";
import { putSettingsBehind, putSettingsInFront, settingsInFront } from "../settingsFront";
import { parked } from "../threadOpen";

const views = new Map<string, ChannelsView>();
/** How often each project's `views` was set: a read begun before the last time may be older. */
const versions = new Map<string, number>();
const chosen = new Map<string, string>();
/** Each channel's name as last read, by project, so one that is gone can still be named. */
const names = new Map<string, Map<string, string>>();
/** The channels what a project's message box holds was written in: noted as each piece is written,
 *  said or attached, never worked out later from the channel on screen. */
const written = new Map<string, string[]>();
/** For the message box, whose words in a thread are its own. */
export const swapWritten = (swap: (map: Map<string, string[]>) => void) => swap(written);
/** Told before the chat shows another channel, or the person says where their words go: a send
 *  asked for but not started stops, so only a new press sends. */
let leaving: (project: string) => void = () => {};
export const onLeaving = (f: (project: string) => void) => void (leaving = f);
/** Told once a channel is opened from its row, so the message box can take the caret. */
let opened: (project: string) => void = () => {};
export const onOpened = (f: (project: string) => void) => void (opened = f);
const loading = new Set<string>();
/** When each project's channels were last asked for, so a failed read is tried again at most every half minute. */
const asked = new Map<string, number>();
const RETRY_MS = 30_000;
/** Projects whose channels changed during the read under way: read them once more. */
const again = new Set<string>();
/** Each project's latest read, with the one `again` adds to it. */
const reading = new Map<string, Promise<void>>();
/** Per project, the messages the core places (`placeArrivals`) that a read has looked for: invited
 *  people's, and anyone's kept as a `bot` line, such as one to an Owner's own agent. */
const lookedFor = new Map<string, Set<string>>();
/** The channel the host added last in each project, which Undo removes while nothing was sent in it. */
const added = new Map<string, string>();
/** The channels removed from their settings in each project, which Undo adds back. */
const removed = new Map<string, Channel[]>();
const forgetRemoved = (project: string, was: Channel) => void removed.set(project, (removed.get(project) ?? []).filter((c) => c.id !== was.id));
const keepRemoved = (project: string, was: Channel) => {
  forgetRemoved(project, was);
  removed.get(project)!.push(was);
};
/** Each channel whose removal was sent, by id, as the newest read that had it, until the server answers
 *  with the one it removed or refuses. When that answer is lost, Undo adds back this one: an older
 *  copy could let back in someone taken out since. */
const lastSeen = new Map<string, Channel>();
const removedIn = (project: string) => (removed.get(project) ?? []).map((was) => lastSeen.get(was.id) ?? was);
/** The channels being removed now, by id. */
const goingOut = new Set<string>();
/** How many changes to its agents or people each channel has under way, by id. */
const changing = new Map<string, number>();
const change = (channel: string, by: 1 | -1) => {
  const n = (changing.get(channel) ?? 0) + by;
  if (n) changing.set(channel, n);
  else changing.delete(channel);
};
/** Take what a change made here answers. A read begun before it may answer after it, without the
 *  change, so the channels are read again. */
function settle(project: string, view: ChannelsView | null) {
  take(project, view);
  if (loading.has(project)) again.add(project);
}
/** Whether `channel` is being changed, saved or removed, so removing it has to wait. */
const inUse = (channel: string) => goingOut.has(channel) || changing.has(channel) || [...saving].some((s) => s.channel === channel);
/** A choice of every one, or only those ticked: the ticks are kept while every one is chosen. */
interface Pick {
  every: boolean;
  picked: string[];
}
const EVERY: Pick = { every: true, picked: [] };
/** The project whose add form is open, whether it adds a group (a channel for chosen people), its draft, the agents and people chosen and why the last
 *  add was refused. `sending` while its add is under way. */
let adding: { project: string; group: boolean; draft: string; agents: Pick; people: Pick; error?: string; sending?: boolean } | null = null;
/** What of a channel can be changed: the agents it holds, or the people it is for. */
type Part = "agents" | "people";
/** The channel whose settings panel is open, what is chosen there and why the last save was refused. */
/** `opened`: the channel's agents and people as the panel last took them from the channel (`rebase`). */
type Settings = { project: string; channel: string; agents: Pick; people: Pick; opened: Record<Part, string[] | null>; error?: string; saving?: boolean };
let settings: Settings | null = null;
/** Every way the settings close: whatever panel they covered shows again. */
function shutSettings() {
  if (settings) putSettingsBehind(settings.project);
  settings = null;
}
/** Settings whose save goes on, open or not: they follow the channel's changes until it ends. */
const saving = new Set<Settings>();
/** The agents and people the panel last drew for each project, which the settings panel offers. */
const offered = new Map<string, { cooks: Cooks; people: People }>();
/** Each project's last change of a channel's agents or people (both, from one settings save), which
 *  Undo sets back. `unsure`: the last of it may not have been made. */
type Change = { channel: string; parts: { part: Part; before: string[] | null }[]; unsure?: boolean };
const changed = new Map<string, Change>();
/** A project's agents (not the Concierge), as the agents panel names them. */
type Cooks = readonly { name: string; label: string }[];
/** The people admitted to the project's room, by member id and name; `old` when their Yoke can't read
 *  a private channel. */
type People = readonly { id: string; label: string; old?: boolean }[];
export const channelPeople = (p: Project): People => admittedMembers(p).map((m) => ({ id: m.id, label: spelled(m.name), old: needsYokeUpdate(p, m.id) }));

const chosenOf = (pick: Pick) => (pick.every ? null : pick.picked);
const pickOf = (list: readonly string[] | undefined): Pick => (list ? { every: false, picked: [...list] } : { ...EVERY });
/** Why the last Undo or move in a project was refused. */
const problems = new Map<string, string>();
/** Said once a removed private channel is back without some of its people, until another channel is chosen. */
const backWithout = new Map<string, string>();
/** Whether the project's server was asked for the change and may have made it: its answer was lost, and
 *  its channels couldn't be read after. */
const maybeMade = (e: unknown) => (e as UiError | null)?.kind === "maybe_made";
/** Each project's last thread moved to another channel, which Undo moves back to `before`, offered for a while. */
const movedThread = new Map<string, { message: string; to: string; before: string; show: () => void; at: number }>();
const UNDO_MS = 10 * 60_000;

/** Each joined project's channels, worked out once per answer from the backend. */
const guests = new Map<string, { of: GuestView; shared: ReturnType<typeof guestChannels> }>();
/** Where an invited Owner's steers went, until the host's app says so. */
const steered = new Map<string, Record<string, string>>();

function guestShared(project: string) {
  const of = joinedProject(project);
  if (!of) return null;
  let guest = guests.get(project);
  if (guest?.of !== of) {
    guests.set(project, (guest = { of, shared: guestChannels(of) }));
    noteNames(project, guest.shared?.view);
  }
  return guest.shared;
}

/** Whether the panel lists channels: not for an invited person whose host hasn't shared its
 *  channels, who has the whole thread (`missingChannels` says so). */
export const hasChannels = (project: string) => !isGuestIn(project) || guestShared(project) !== null;

/** The panel for someone let in whose channels haven't come: they are on their way, or the project's
 *  Mac runs a Yoke too old to share them. A project on the server has no Mac to wait for. */
export function missingChannels(project: string): HTMLElement | null {
  const v = joinedProject(project);
  if (!v || hasChannels(project)) return null;
  if (!v.admitted || v.server || shutOut(v) || v.not_let_in || v.other_account) return null;
  return h("nav", { class: "channels", "aria-label": "Channels" },
    h("div", { class: "channels-head" }, h("span", {}, "Channels")),
    h("p", { class: "channel-note" }, "The channel list hasn't arrived yet, so messages here aren't sorted by channel. If it doesn't come, the Mac that runs this project may need the newest Yoke."));
}

function noteNames(project: string, view: ChannelsView | undefined) {
  const known = names.get(project) ?? new Map<string, string>();
  for (const c of view?.channels ?? []) known.set(c.id, c.name);
  names.set(project, known);
  if ([...known.keys()].some((id) => id !== GENERAL)) try { localStorage.setItem(SEVERAL_KEY + project, "1"); } catch { /* known for this session */ }
}

/** Kept once a project has had a channel beside General, not which: it outlasts the channel and a
 *  restart, so a sketch from it is never taken for one drawn in General. A forgotten project leaves
 *  its mark, which says nothing about it. */
const SEVERAL_KEY = "yoke.severalChannels.";
function everSeveral(project: string): boolean {
  if ([...(names.get(project)?.keys() ?? [])].some((id) => id !== GENERAL)) return true;
  try { return localStorage.getItem(SEVERAL_KEY + project) !== null; } catch { return true; }
}

function setView(project: string, view: ChannelsView) {
  views.set(project, view);
  for (const c of view.channels) if (lastSeen.has(c.id)) lastSeen.set(c.id, c);
  versions.set(project, (versions.get(project) ?? 0) + 1);
}

/** Keep the host's channels as just read. */
function take(project: string, view: ChannelsView | null) {
  if (!view) return;
  setView(project, view);
  noteNames(project, view);
  // Someone else may have changed the channel an open form is for, or one whose save goes on.
  const of = (channel: string) => view.channels.find((c) => c.id === channel);
  for (const draft of new Set([settings, ...saving])) {
    const open = draft?.project === project ? of(draft.channel) : undefined;
    if (!draft || !open) continue;
    for (const part of ["agents", "people"] as const) draft.opened[part] = rebase(draft[part], draft.opened[part], open[part] ?? null);
  }
}

/** Bring a form's choice up to the channel's list, which went from `opened` to `there`, changed
 *  elsewhere or by a save, and give the list to remember instead of `opened`. Left as it was, the
 *  choice takes the new list; changed here, it keeps the people or agents added and taken out here,
 *  on top of the new list, so Save never sends back what someone else changed. A choice of everyone,
 *  or a list chosen where everyone was, is the form's own and stays. `pick` is changed in place: the
 *  boxes on screen write to it until the next redraw. */
function rebase(pick: Pick, opened: string[] | null, there: string[] | null): string[] | null {
  if (same(there, opened)) return opened;
  const mine = chosenOf(pick);
  if (same(mine, opened)) Object.assign(pick, pickOf(there ?? undefined));
  else if (opened !== null && there !== null) {
    // Behind "Every agent" the boxes keep their ticks, which follow the same way.
    const added = pick.picked.filter((x) => !opened.includes(x));
    const kept = there.filter((x) => pick.picked.includes(x) || !opened.includes(x));
    pick.picked = [...kept, ...added.filter((x) => !kept.includes(x))];
  }
  return there;
}

/** Read a project's channels again when someone else changes them on its server, or a message from
 *  there is in one. */
export function watchChannels() {
  const reread = ({ payload }: { payload: string }) => {
    if (loading.has(payload)) again.add(payload);
    else if (views.has(payload)) void loadChannels(payload);
  };
  void listen<string>("channels-changed", reread);
  // An invited Owner's new channel is added by this Mac's room, which says only that it changed.
  void listen<string>("room-changed", reread);
}

/** Whether the project moved to its server, where a private channel can't be opened to everyone again. */
const moved = (project: string) => views.get(project)?.moved === true;

/** What is known of the project's channels without asking for them. */
function known(project: string): ChannelsView | undefined {
  if (!isGuestIn(project)) return views.get(project);
  const view = guestShared(project)?.view ?? ONLY_GENERAL;
  const mine = steered.get(project);
  return mine ? { ...view, placed: { ...mine, ...view.placed } } : view;
}

/** The project's groups, as far as its channels were read: asking for them here would redraw a box
 *  being written in. */
export const groupsOf = (project: string): Channel[] => known(project)?.channels.filter((c) => c.people) ?? [];

/** The project's channels; General alone until they are read. */
export function channelsOf(project: string): ChannelsView {
  if (isGuestIn(project)) return known(project)!;
  const view = views.get(project);
  if (!view && !loading.has(project) && Date.now() - (asked.get(project) ?? -Infinity) >= RETRY_MS) void loadChannels(project);
  return view ?? ONLY_GENERAL;
}

/** Read the host's channels if they never were, so a message naming a group is known to name them in a
 *  project they haven't opened yet. */
export function haveChannels(project: string): void {
  if (!isGuestIn(project) && !views.has(project) && !loading.has(project)) void loadChannels(project);
}

function loadChannels(project: string): Promise<void> {
  const read = readSaved(project);
  reading.set(project, read);
  return read;
}

async function readSaved(project: string) {
  loading.add(project);
  asked.set(project, Date.now());
  const version = versions.get(project);
  try {
    const view = readChannels(await call<unknown>("channels_list", { id: project }));
    // Changed here while it was read, so it may lack that change.
    if (versions.get(project) === version) take(project, view);
    else again.add(project);
  } catch (e) {
    // Refused before the swarm is ready: the app draws once it is, and that draw reads again. Not
    // drawn now, or the draw would ask at once and be refused again.
    if (refusedWhilePreparing(e)) {
      asked.delete(project);
      return;
    }
    // General alone, as before channels; a draw after RETRY_MS asks again.
  } finally {
    loading.delete(project);
  }
  if (again.delete(project)) return loadChannels(project);
  // Drawn either way: a jump waiting for the read goes on now.
  render();
}

/** The channel on screen in the project's chat: the one chosen, even once it is gone. It never turns
 *  into General by itself, where everyone would read what was written for a few. */
export const currentChannel = (project: string): string => chosen.get(project) ?? GENERAL;

/** Whether `channel` is one the person can't write in any more, by what was read already. */
export const channelGone = (project: string, channel: string): boolean =>
  !(known(project) ?? ONLY_GENERAL).channels.some((c) => c.id === channel);

/** The name of the channel on screen, by what was read already: none for someone whose panel lists no channels. */
export const channelHere = (project: string): string | undefined =>
  hasChannels(project) ? (known(project) ?? ONLY_GENERAL).channels.find((c) => c.id === currentChannel(project))?.name : undefined;

/** What a channel gone before this launch is called: its name isn't kept. */
const NAMELESS = "that channel";

/** The name of a channel, as last read once it is gone. */
export const channelName = (project: string, channel: string): string =>
  known(project)?.channels.find((c) => c.id === channel)?.name ?? names.get(project)?.get(channel) ?? NAMELESS;

/** Whether the project's channels were read and this Mac never saw more than one, so there is nothing
 *  to choose. One left of several isn't that: the sketch may be from the one that went. An invited
 *  person whose host shares none has the whole thread. */
function oneChannel(project: string): boolean {
  if (everSeveral(project)) return false;
  if (!isGuestIn(project)) return views.get(project)?.channels.length === 1;
  return !!joinedProject(project) && (guestShared(project)?.view.channels.length ?? 1) === 1;
}

/** The channel the message box's words are for, when Send has to wait for the person to choose
 *  where they go: that channel is gone, or the chat moved to another without them choosing it. */
export function waitingWords(project: string): { channel: string; gone: boolean } | null {
  const now = currentChannel(project);
  const all = written.get(project) ?? [];
  const channel = all.find((c) => channelGone(project, c)) ?? all.find((c) => c !== now) ?? now;
  const gone = channelGone(project, channel);
  if (gone || channel !== now) return { channel, gone };
  return unplaced.attached(project) && !oneChannel(project) ? { channel: UNPLACED, gone: true } : null;
}

/** The channel Send asks about for a sketch whose own nobody knows, one kept before drafts had a
 *  channel or the history did: no channel has this id. */
export const UNPLACED = "";

/** Whether the message box holds such a sketch, and settling where it goes; told by the
 *  attachments, which own it, so a sketch taken out of the box stops being asked about. */
let unplaced: { attached(project: string): boolean; place(project: string, channel: string): void } = { attached: () => false, place: () => {} };
export const trackUnplaced = (t: typeof unplaced) => void (unplaced = t);

/** Something in the message box was written in `channel`. */
export function wroteIn(project: string, channel = currentChannel(project)) {
  const all = written.get(project) ?? [];
  if (!all.includes(channel)) written.set(project, [...all, channel]);
}

/** Whether what the message box holds is noted as written in some channel. */
export const isWritten = (project: string) => written.has(project);

/** The channels what the message box holds was written in. */
export const channelsWritten = (project: string): readonly string[] => written.get(project) ?? [];

/** The message box holds nothing: what is written next is for the channel on screen. */
export const boxEmptied = (project: string) => void written.delete(project);

/** Show `channel` where the person did something else than choose it for their words. */
function moveTo(project: string, channel: string) {
  closeThreadList();
  turnTo(project, channel);
}

/** Open the thread under `root` in `channel` beside the list of threads, which stays. `show`: the reply to bring into view. */
export function openListed(project: string, channel: string, root: string, show?: string) {
  turnTo(project, channel);
  setThread(project, root, show);
  render();
}

function turnTo(project: string, channel: string) {
  if (channel !== currentChannel(project)) leaving(project);
  chosen.set(project, channel);
  // Before the draw, so a panel the settings covered shows in it.
  if (settings?.project === project && settings.channel !== channel) shutSettings();
}

/** Asks where words written for `was` go, with a button for each channel, or for `only`, where they
 *  can go nowhere else (a thread's channel); `pick` gets the answer. */
export function whereLine(project: string, was: { channel: string; gone: boolean }, words: boolean, pick: (channel: string) => void, only?: string): HTMLElement {
  const name = channelName(project, was.channel);
  const said = was.channel === UNPLACED
    ? "Yoke doesn’t know which channel this sketch was drawn in. Choose where your message goes:"
    : was.gone
    ? `${name === NAMELESS ? "That channel" : name} is gone, or you’re not in it any more. ${words ? "Your message is still here and hasn’t been sent. Choose where it goes:" : "Choose another channel:"}`
    : `You wrote this message for ${name}. Choose where it goes:`;
  const channels = (known(project) ?? ONLY_GENERAL).channels.filter((c) => only === undefined || c.id === only);
  return h("div", { class: "words-for", role: "group", "aria-label": "Choose a channel" },
    h("p", { class: "words-for-said", role: "status" }, said),
    h("div", { class: "words-for-channels" }, ...channels.map((c) => {
      // Two channels can share a name when one is private.
      const b = button(c.people ? [icon(Lock), `#${c.name}`] : `#${c.name}`, () => pick(c.id), "btn words-for-channel");
      if (c.people) {
        b.title = "Private: only the people in it can read it.";
        b.setAttribute("aria-label", `#${c.name}, private`);
      }
      b.dataset.to = c.id;
      return b;
    })));
}

/** The channel (by default the one on screen) when it holds only some of the project's agents; null
 *  when it holds every one. */
export function limitedChannel(project: string, current = currentChannel(project)): { name: string; agents: string[] } | null {
  const c = known(project)?.channels.find((x) => x.id === current);
  return c?.agents ? { name: c.name, agents: c.agents } : null;
}

/** The messages the chat shows for the channel on screen. */
export function channelTurns<T extends { id: string }>(project: string, turns: readonly T[]): T[] {
  return inChannel(turns, channelsOf(project), currentChannel(project));
}

/** The thread's messages the person may read. An invited person's thread can be older than their
 *  channels: what was said in one they were since taken out of is left out, not taken as said in
 *  General. */
export function readableTurns<T extends { id: string }>(project: string, turns: readonly T[]): readonly T[] {
  if (!isGuestIn(project)) return turns;
  const { channels, placed } = channelsOf(project);
  const readable = new Set(channels.map((c) => c.id));
  return turns.filter((t) => !placed[t.id] || readable.has(placed[t.id]!));
}

/** The channel message `key` (a message id, or a reply's `id#n`) is in, reading the channels first
 *  when they weren't yet; null when they can't be read, or its channel is gone. */
export async function channelOfMessage(project: string, key: string): Promise<string | null> {
  if (!views.has(project)) await loadChannels(project);
  const view = views.get(project);
  const id = key.split("#")[0];
  if (!view || (view.placed[id] && channelGone(project, view.placed[id]))) return null;
  return channelOf({ id }, view);
}

/** What the notice of a mention asks of a project's channels (`noteThread`). */
export const mentionChannels = {
  of(project: string, id: string): string | undefined {
    const view = known(project);
    return view && id in view.placed ? channelOf({ id }, view) : undefined;
  },
  shown: (project: string): string | null => (hasChannels(project) ? currentChannel(project) : null),
  name: channelName,
  async refresh(project: string) {
    if (!isGuestIn(project)) {
      // A read already under way may have started before the message was placed.
      if (loading.has(project)) again.add(project);
      return loadChannels(project);
    }
    const joined = await call<GuestView | null>("guest_view", { id: project });
    if (joined?.room === project) state.joined = state.joined.map((v) => (v.room === project ? joined : v));
  },
};

/** Whether channel `id`, as last read, is for chosen people: what is said there is theirs alone. */
export function forChosenPeople(project: string, id: string): boolean {
  return !!views.get(project)?.channels.find((c) => c.id === id)?.people;
}

/** Read a project's channels again when `events`, about to be shown, bring an invited person's
 *  message, anyone's to an Owner's own agent, or an answer to a message in another channel (one
 *  moved since), that no read has looked for: until then it would show in the wrong one. The answer says whether they were read. */
export async function placeArrivals(project: string, events: readonly ChatEvent[]): Promise<boolean> {
  // Not read yet: the first read, still to start, has the message.
  if (isGuestIn(project) || !(views.has(project) || loading.has(project))) return false;
  const before = views.get(project);
  const seen = lookedFor.get(project) ?? new Set<string>();
  const placedByCore = (e: ChatEvent) => (e.type === "sent" ? e.author?.role === "guest" : e.type === "bot" && e.role === "me");
  const answers = (e: ChatEvent) => (e.type === "sent" ? decodeReply(e.context)?.id : e.type === "posted" ? e.answers : undefined);
  const apart = (e: ChatEvent) => { const of = answers(e); return !!of && before?.placed[of] !== before?.placed[e.id]; };
  const fresh = events.flatMap((e) => (((placedByCore(e) && !before?.placed[e.id]) || apart(e)) && !seen.has(e.id) ? [e.id] : []));
  if (!fresh.length) return false;
  if (loading.has(project)) {
    // The read under way may have started before the message was placed.
    again.add(project);
    await reading.get(project);
  } else await loadChannels(project);
  if (views.get(project) === before) return false;
  lookedFor.set(project, new Set([...seen, ...fresh]));
  return true;
}

/** Record where a message just sent went, so the chat shows it there before the next read. */
export function placeSent(project: string, message: string, channel: string) {
  if (channel === GENERAL) return;
  if (isGuestIn(project)) {
    steered.set(project, { ...steered.get(project), [message]: channel });
    return;
  }
  const view = views.get(project);
  if (view) setView(project, { ...view, placed: { ...view.placed, [message]: channel } });
  // Not read yet: the backend has it, so read it now rather than show the message in General.
  else if (!loading.has(project)) void loadChannels(project);
}

/** A send in `channel` started: Undo, which works only on an empty channel, goes. */
export function sendingIn(project: string, channel: string) {
  if (added.get(project) === channel) added.delete(project);
}

/** The jump already revealed, so a jump opens its channel once and the person can then leave it. */
let revealed: object | null = null;

/** Show the channel message `key` (a message id, or a reply's `id#n`) is in, once per `jump`, for
 *  a jump to it from elsewhere (the Inbox, a mention). False while the channels are being read:
 *  until then every message looks to be in General, so the jump waits for the read's render. A
 *  failed read doesn't hold it: the message shows in General. */
export function revealChannel(project: string, key: string, jump: object): boolean {
  if (revealed === jump) return true;
  if (!known(project)) {
    channelsOf(project);
    if (loading.has(project)) return false;
  }
  revealed = jump;
  moveTo(project, channelOf({ id: key.split("#")[0] }, channelsOf(project)));
  return true;
}

/** Show `channel` after something else the person did; what they were writing stays for its own. */
export function showChannel(project: string, channel: string) {
  moveTo(project, channel);
  render();
}

/** The person chose `channel`: the chat shows it, and the words kept under `words`, by default what
 *  the message box holds, go there. */
export function choose(project: string, channel: string, words = project) {
  if (channel !== currentChannel(project) || waitingWords(project)) leaving(project);
  closeThreadList();
  backWithout.delete(project);
  chosen.set(project, channel);
  if (written.has(words) || (words === project && unplaced.attached(project))) written.set(words, [channel]);
  if (words === project) unplaced.place(project, channel);
  if (settings?.project === project && settings.channel !== channel) shutSettings();
  render();
}

/** Whether the person may add a channel: the host, or an invited Admin through the host's app. Yoke on
 *  the web can't ask it for one yet, and a project on the server has no host's app to ask. */
const mayAdd = (project: string) => !isGuestIn(project) || (!browserGuest && !!admittedOwner(project) && !movedTo(project));

/** Whom an invited Admin can choose for a private channel: the others let in, as the host's app last
 *  listed them for the add form; null while it is asked, and why it couldn't be. */
let invitable: { project: string; people: People | null; error?: string } | null = null;

async function readInvitable(project: string) {
  const asking: NonNullable<typeof invitable> = { project, people: invitable?.project === project ? invitable.people : null };
  invitable = asking;
  try {
    const all = await askMembers(project, "list");
    const me = joinedProject(project)?.member;
    asking.people = all.filter((m) => m.admitted && m.id !== me).map((m) => ({ id: m.id, label: m.name }));
    // Someone chosen who has left since can't be in it, nor be unticked once out of the list.
    if (adding?.project === project) adding.people.picked = adding.people.picked.filter((id) => asking.people!.some((m) => m.id === id));
  } catch {
    // The last list read, and who was chosen from it, stay: the host's app checks them on Add.
    if (!asking.people) asking.error = "Couldn't read who is in this project, so a channel can only be for everyone right now.";
  }
  if (invitable === asking && adding?.project === project) render();
}

/** The host's channels as this invited person sees them now, rather than when the window next asks. */
async function rereadGuest(project: string) {
  const v = await call<GuestView | null>("guest_view", { id: project }).catch(() => null);
  if (v?.room === project) state.joined = state.joined.map((j) => (j.room === project ? v : j));
}

async function add(project: string) {
  if (!adding || adding.sending) return;
  const name = cleanChannelName(adding.draft);
  if (!name) {
    adding = { ...adding, error: `Give the ${adding.group ? "group" : "channel"} a name.` };
    render();
    return;
  }
  if (adding.group && !adding.people.picked.length) {
    adding = { ...adding, error: "Choose at least one person." };
    render();
    return;
  }
  const form = adding;
  form.sending = true;
  delete form.error;
  problems.delete(project);
  const from = currentChannel(project);
  // An invited Admin's add waits on the host's app: the person may close the form or go to another
  // channel meanwhile, and is left where they went.
  const show = (id: string) => {
    if (adding === form && currentChannel(project) === from) moveTo(project, id);
  };
  render();
  try {
    const agents = chosenOf(form.agents);
    const people = chosenOf(form.people);
    const wanted = { id: project, name, ...(agents ? { agents } : {}), ...(people ? { people } : {}) };
    if (isGuestIn(project)) {
      const made = await call<Channel>("guest_channel_add", wanted);
      await rereadGuest(project);
      added.set(project, made.id);
      // Not handed over yet, it shows in the list once it is.
      if (!channelGone(project, made.id)) show(made.id);
    } else {
      const r = await call<{ channel: Channel; view: unknown }>("channel_add", wanted);
      settle(project, readChannels(r.view));
      added.set(project, r.channel.id);
      show(r.channel.id);
    }
    if (adding === form) adding = null;
  } catch (e) {
    const why = (e as UiError | null)?.message ?? `Couldn't add the ${form.group ? "group" : "channel"}.`;
    form.sending = false;
    // It may be that someone chosen left.
    if (adding === form && isGuestIn(project)) void readInvitable(project);
    if (adding === form) form.error = why;
    else problems.set(project, why);
  }
  render();
}

/** The group already here with just `people` in it, and called `name` when one is given. */
export const groupWith = (project: string, people: readonly string[], name = ""): Channel | undefined =>
  groupsOf(project).find((c) => c.people!.length === people.length && people.every((id) => c.people!.includes(id)) && (!name || c.name.toLowerCase() === name.toLowerCase()));

/** Make a group called `name` of `people`, with every agent; its settings offer Undo while it is empty. */
export async function makeGroup(project: string, name: string, people: readonly string[]): Promise<Channel> {
  const r = await call<{ channel: Channel; view: unknown }>("channel_add", { id: project, name, people });
  settle(project, readChannels(r.view));
  added.set(project, r.channel.id);
  return r.channel;
}

/** Say why an Undo on `channel` was refused: in its settings, where it was pressed, while they're
 *  open, else under the Channels list. */
function refused(project: string, channel: string, why: string) {
  if (settings?.project === project && settings.channel === channel) settings.error = why;
  else problems.set(project, why);
}

function undoButton(project: string, channel: string): HTMLElement {
  const waiting = goingOut.has(channel);
  return busy(button(waiting ? "Removing…" : "Undo", () => void undo(project, channel), "link channel-undo"), waiting);
}

async function undo(project: string, channel: string) {
  if (inUse(channel)) return;
  goingOut.add(channel);
  problems.delete(project);
  delete settings?.error;
  render();
  try {
    if (isGuestIn(project)) {
      await call("guest_channel_remove", { id: project, channel });
      await rereadGuest(project);
    } else settle(project, readChannels(await call<unknown>("channel_remove", { id: project, channel })));
    if (added.get(project) === channel) added.delete(project);
    if (currentChannel(project) === channel) moveTo(project, GENERAL);
  } catch (e) {
    refused(project, channel, (e as UiError | null)?.message ?? "Couldn't remove it.");
  } finally {
    goingOut.delete(channel);
  }
  render();
}

/** Remove `channel` from its settings: the backend refuses once anything was sent in it. Not while who
 *  is in it is being changed, or Undo could let back in someone just taken out. */
async function removeChannel(project: string, channel: Channel) {
  if (inUse(channel.id)) return;
  goingOut.add(channel.id);
  problems.delete(project);
  backWithout.delete(project);
  if (settings) delete settings.error;
  render();
  try {
    // From its server when the project moved to one: another Owner may have changed who is in it.
    // Asked again when another read came meanwhile: either of the two may be the older one, and Undo
    // could then let back in someone taken out.
    let latest: ChannelsView | null = null;
    let version: number | undefined;
    for (let tries = 0; !tries || versions.get(project) !== version; tries++) {
      if (tries === 3) throw { kind: "changed", message: "The project's channels kept changing, so nothing was removed. Try again." };
      version = versions.get(project);
      latest = readChannels(await call<unknown>("channels_latest", { id: project, channel: channel.id }));
    }
    settle(project, latest);
    const now = latest?.channels.find((c) => c.id === channel.id);
    if (latest && !now) {
      if (currentChannel(project) === channel.id) moveTo(project, GENERAL);
      problems.set(project, `${channel.name} was already removed.`);
      return;
    }
    lastSeen.set(channel.id, now ?? channel);
    const answer = await call<{ removed: Channel }>("channel_remove", { id: project, channel: channel.id });
    // As it was when it was removed: someone else may have changed it since the button was drawn.
    keepRemoved(project, answer.removed);
    lastSeen.delete(channel.id);
    settle(project, readChannels(answer));
    if (added.get(project) === channel.id) added.delete(project);
    if (currentChannel(project) === channel.id) moveTo(project, GENERAL);
  } catch (e) {
    // Its Undo shows once a read finds the channel gone.
    if (maybeMade(e)) keepRemoved(project, lastSeen.get(channel.id) ?? channel);
    // Refused, unless an earlier try's answer was lost: that one's Undo still follows it.
    else if (!removed.get(project)?.some((c) => c.id === channel.id)) lastSeen.delete(channel.id);
    const why = (e as UiError | null)?.message ?? "Couldn't remove it.";
    if (settings?.project === project && settings.channel === channel.id) settings.error = why;
    else problems.set(project, `${channel.name}: ${why}`);
  } finally {
    goingOut.delete(channel.id);
    render();
  }
}

/** Undo of `removeChannel`: add it again as it was. It gets a new id, which the words written
 *  for it follow; a sketch drawn for it asks where it goes. */
async function putBack(project: string, was: Channel) {
  if (!removed.get(project)?.some((c) => c.id === was.id)) return;
  problems.delete(project);
  backWithout.delete(project);
  forgetRemoved(project, was);
  render();
  try {
    const r = await call<{ channel: Channel; view: unknown; left?: string[] }>("channel_add", { id: project, name: was.name, ...(was.agents ? { agents: was.agents } : {}), ...(was.people ? { people: was.people } : {}), back: was.joined ? { joined: was.joined } : {} });
    settle(project, readChannels(r.view));
    for (const [box, words] of written) if (box === project || box.startsWith(parked(project, ""))) written.set(box, words.map((c) => (c === was.id ? r.channel.id : c)));
    lastSeen.delete(was.id);
    if (r.left?.length) backWithout.set(project, `${was.name} is back without ${andList(r.left)}, who left the project.`);
    // Moving there closes another channel's settings, with what was chosen in them and not saved.
    if (settings?.project !== project) moveTo(project, r.channel.id);
  } catch (e) {
    keepRemoved(project, was);
    problems.set(project, (e as UiError | null)?.message ?? "Couldn't add it back.");
  }
  render();
}

/** Under the list it was in, Channels or Groups, after a channel was removed from its settings. */
function removedLine(project: string, was: Channel): HTMLElement | null {
  const there = channelsOf(project).channels.find((c) => c.id === was.id || c.name.toLowerCase() === was.name.toLowerCase());
  if (there) {
    // Itself, from a read begun before it was removed: the next read takes it out again. Another of
    // its name was added since, so there is nothing left to undo.
    if (there.id !== was.id) forgetRemoved(project, was);
    return null;
  }
  return !isGuestIn(project) ? h("p", { class: "channel-removed", role: "status" }, `Removed ${was.name}. `, button("Undo", () => void putBack(project, was), "link")) : null;
}

/** The end of a channel's settings: Remove while it has no message, delivered or waiting, else why it stays. */
function removePart(project: string, channel: Channel): HTMLElement {
  if (Object.values(channelsOf(project).placed).includes(channel.id)) return h("p", { class: "channel-note channel-stays" }, `Messages were sent in ${channel.name}, so it stays.`);
  if (heldIn(project, channel.id)) return h("p", { class: "channel-note channel-stays" }, `A message sent in ${channel.name} is waiting in your Inbox, so it stays for now.`);
  const going = goingOut.has(channel.id);
  const b = button(going ? "Removing…" : channel.people ? "Remove group" : "Remove channel", () => void removeChannel(project, channel), "btn channel-remove");
  b.disabled = inUse(channel.id);
  return h("div", { class: "channel-remove-part" }, b, h("p", { class: "channel-note" }, "No message is in it, so it can be removed."));
}

/** The name the host gave the thread under message `root`, as far as this person may see it. */
export const threadNamed = (project: string, root: string): string => known(project)?.threads?.[root] ?? "";

/** Name the thread under `root` (blank: as its answers name it). The name the host had given it before, which `undo` sets back. */
export async function renameThread(project: string, root: string, name: string, undo: boolean): Promise<string> {
  const r = await call<{ view: unknown; before?: string | null }>("thread_rename", { id: project, message: root, name, undo });
  take(project, readChannels(r.view));
  return r.before ?? "";
}

/** The channels the host can move message `id` to: open ones, from an open one, in a project this Mac keeps.
 *  None that has messages Yoke can't tell the people of. */
export function movableTo(project: string, id: string): Channel[] {
  const view = views.get(project);
  if (!view || view.moved) return [];
  const open = view.channels.filter((c) => !c.people && !view.unsure?.includes(c.id));
  const at = channelOf({ id }, view);
  return open.some((c) => c.id === at) ? open.filter((c) => c.id !== at) : [];
}

/** Move the thread under `message` to channel `to`; `undoes` when that puts it back. `show` brings it into view. */
export async function moveThread(project: string, message: string, to: string, show: () => void, undoes = false) {
  const last = movedThread.get(project);
  if (undoes && !movedThread.delete(project)) return; // pressed twice
  problems.delete(project);
  try {
    const r = await call<{ view: unknown; before: string }>("thread_move", { id: project, message, channel: to });
    take(project, readChannels(r.view));
    sendingIn(project, to);
    if (!undoes) movedThread.set(project, { message, to, before: r.before, show, at: Date.now() });
    // It can be back above what the chat draws. New chat, where someone may be writing, stays.
    else if (currentChannel(project) === to && !newChatShown(project)) show();
  } catch (e) {
    if (undoes && last) movedThread.set(project, last);
    problems.set(project, (e as UiError | null)?.message ?? "Couldn't move the message.");
  }
  render();
  // What was pressed is gone from the page; the line is below the channels, out of view in a small window.
  requestAnimationFrame(() => {
    const said = document.querySelector<HTMLElement>(".channels > .channel-error, .channels > .thread-moved");
    said?.scrollIntoView({ block: "nearest" });
    if (document.activeElement === document.body) (said?.querySelector("button") ?? document.querySelector<HTMLElement>(".channel-row.current, .new-chat[aria-current]"))?.focus();
  });
}

/** What the last move did, and its Undo. */
function movedLine(project: string): HTMLElement | null {
  const last = movedThread.get(project);
  if (!last || Date.now() - last.at > UNDO_MS) return null;
  return h("p", { class: "channel-note thread-moved" }, h("span", { role: "status" }, `Moved to #${channelName(project, last.to)}.`), " ",
    focusKeyed(button("Undo", () => void moveThread(project, last.message, last.before, last.show, true), "link thread-moved-undo"), `thread-moved:${project}`));
}

/** The same choice: both every one, or the same ids in any order. */
const same = (a: readonly string[] | null, b: readonly string[] | null) => (a === null || b === null ? a === b : a.length === b.length && a.every((x) => b.includes(x)));

/** Whether changing `part` from `before` to `list` made a channel private on the project's server, where
 *  it stays so: there is no way back to offer. */
const staysPrivate = (project: string, part: Part, before: string[] | null, list: string[] | null) => part === "people" && !before && !!list && moved(project);

/** Make `channel` hold the agents, or be for the people, in `list` (every one when null). A save's
 *  change goes `into` its others, which it offers as one Undo once it has finished, and a refusal is
 *  the save's to show. With no `into` it sets back the last change, which has no Undo of its own. */
async function setPart(project: string, channel: string, part: Part, list: string[] | null, into?: Change): Promise<string | null> {
  // Its controls are off by now; Undo of the removal brings back the channel as last read.
  if (goingOut.has(channel)) return "The channel is being removed.";
  problems.delete(project);
  const now = views.get(project)?.channels.find((c) => c.id === channel)?.[part] ?? null;
  // Nothing to change: no log line, and the last real change keeps its Undo.
  if (into && same(now, list)) return null;
  change(channel, 1);
  render();
  try {
    const r = await call<{ view: unknown; before?: string[] | null }>(part === "agents" ? "channel_agents" : "channel_people", { id: project, channel, ...(list ? { [part]: list } : {}) }).finally(() => change(channel, -1));
    settle(project, readChannels(r.view));
    if (staysPrivate(project, part, r.before ?? null, list)) changed.delete(project);
    else into?.parts.push({ part, before: r.before ?? null });
  } catch (e) {
    if (into && maybeMade(e)) into.unsure = true;
    if (maybeMade(e) && !staysPrivate(project, part, now, list)) into?.parts.push({ part, before: now });
    const why = (e as UiError | null)?.message ?? (part === "agents" ? "Couldn't change the channel's agents." : "Couldn't change who the channel is for.");
    if (into) return why;
    refused(project, channel, why);
    render();
    return why;
  }
  render();
  return null;
}

/** Set back each part of the project's last change, the latest first. One that is refused keeps its
 *  Undo, with the parts before it. */
async function undoChange(project: string, last: Change) {
  if (undoing.has(last)) return;
  undoing.add(last);
  delete settings?.error;
  try {
    for (let i = last.parts.length - 1; i >= 0; i--) {
      const { part, before } = last.parts[i];
      if (await setPart(project, last.channel, part, before)) {
        last.parts.splice(i + 1);
        return;
      }
    }
    if (changed.get(project) === last) changed.delete(project);
  } finally {
    undoing.delete(last);
    render();
  }
}
/** The changes being set back now. */
const undoing = new Set<Change>();

/** The joins and leaves the host's app hasn't answered yet, as `project/channel`. */
const joining = new Set<string>();

/** Join a public channel of a joined project (`join`), or leave it, which undoes it. The host's app
 *  does it; asked once at a time for a channel. */
async function setJoined(project: string, c: Channel, join: boolean) {
  const key = `${project}/${c.id}`;
  if (joining.has(key)) return;
  joining.add(key);
  problems.delete(project);
  render();
  try {
    await call("guest_channel_join", { id: project, channel: c.id, join });
    // Done either way: a view that can't be read now comes with the next change.
    const view = await call<GuestView | null>("guest_view", { id: project }).catch(() => null);
    if (view?.room === project) state.joined = state.joined.map((v) => (v.room === project ? view : v));
  } catch (e) {
    problems.set(project, `${c.name}: ${(e as UiError | null)?.message ?? (join ? "Couldn't join the channel." : "Couldn't leave the channel.")}`);
  } finally {
    joining.delete(key);
  }
  render();
}

/** Join, by the name of a public channel an invited person isn't in. */
function joinButton(project: string, c: Channel): HTMLElement {
  const waiting = joining.has(`${project}/${c.id}`);
  const b = button(waiting ? "Joining…" : "Join", () => void setJoined(project, c, true), "channel-join");
  b.setAttribute("aria-label", waiting ? `Joining ${c.name}` : `Join ${c.name}`);
  b.disabled = waiting;
  return b;
}

function leaveButton(project: string, c: Channel): HTMLElement {
  const waiting = joining.has(`${project}/${c.id}`);
  const b = button(waiting ? "Leaving…" : "Leave", () => void setJoined(project, c, false), "link channel-leave");
  b.setAttribute("aria-label", waiting ? `Leaving ${c.name}` : `Leave ${c.name}`);
  b.disabled = waiting;
  return b;
}

/** A pinned message: its words, the channel it is in and how its thread draws it (`show`). */
export interface PinnedMessage { id: string; channel: string; about: string; show: string; hostOnly: boolean }

/** The panel, left of the thread. `turns` and `waiting` (ids of messages waiting on the person)
 *  mark each channel that holds one, so none of them is out of sight; `mentioned` (ids of
 *  messages that @-mention the person, not opened yet) gives each such channel a blue count. `cooks`
 *  are the agents a channel can hold, and `people` those admitted to the project's room, whom it
 *  can be for. `unreadThreads` counts the threads they are in with new replies. An invited person
 *  joins and leaves the public ones, and an Admin can add a channel: adding a group and changing one are the host's.
 *  `newChat` opens New chat, for someone who can start one. `pins` are the messages they pinned. */
export function channelsPanel(p: Project, turns: readonly { id: string }[], waiting: ReadonlySet<string>, cooks: Cooks = [], people: People = [], mentioned: ReadonlySet<string> = new Set(), unreadThreads = 0, newChat?: () => void, pins: readonly PinnedMessage[] = []): HTMLElement {
  const view = channelsOf(p.id);
  const invited = isGuestIn(p.id);
  if (invited) people = guestShared(p.id)?.people ?? [];
  const listed = threadsListed(p.id);
  const writing = newChatShown(p.id);
  // Behind the list of threads or New chat, no channel is on screen.
  const current = listed || writing ? null : currentChannel(p.id);
  const counts = waitingByChannel(turns, view, waiting);
  const mentions = waitingByChannel(turns, view, mentioned);
  // Until the project's agents are read, none of a channel's can be said to have left.
  const status = state.status.get(p.id);
  const roster = !!status && typeof status === "object" && "agents" in status;
  offered.set(p.id, { cooks, people });
  if (settings?.project === p.id && !view.channels.some((c) => c.id === settings!.channel)) shutSettings();
  const draw = (c: Channel) => {
    const n = c.id === current ? 0 : counts.get(c.id) ?? 0;
    // The open channel's too: with Yoke in the back, or scrolled away from them, they aren't read yet.
    const m = mentions.get(c.id) ?? 0;
    const only = channelAgentsLine(c, cooks);
    const whom = channelPeopleLine(c, people);
    const row = button(
      [h("span", { class: "channel-hash", "aria-hidden": "true" }, c.people ? icon(Users, 13) : "#"), h("span", { class: "channel-name", "data-name": c.name }, c.name), whom ? h("span", { class: "channel-people" }, whom.short) : null, only ? h("span", { class: "channel-agents" }, only) : null, n ? h("span", { class: "channel-waiting", title: `${n} waiting on you` }, String(n)) : null, m ? channelMentions(m) : null],
      () => {
        // The message box is the open thread's while there is one: a click here is to write in the channel.
        dropThread();
        // The channel's own words go along. A reply being written in the thread stays with the thread.
        choose(p.id, c.id, heldAt(p.id, ""));
        opened(p.id);
      },
      c.id === current ? "channel-row current" : "channel-row",
    );
    row.dataset.channel = c.id;
    const titles = [whom ? (invited ? `Only ${whom.full} can read what's said here.` : `Meant for ${whom.full}. ${ONLY_THEM}`) : "", only ? `Only ${only} can be asked here.` : ""].filter(Boolean);
    if (titles.length) row.title = titles.join(" ");
    if (c.id === current) row.setAttribute("aria-current", "true");
    // The host's Undo is in the channel's settings, which an invited person has none of.
    const undoable = invited && mayAdd(p.id) && added.get(p.id) === c.id && !Object.values(view.placed).includes(c.id);
    const mine = invited ? joinedIn(c, joinedProject(p.id)?.member ?? "") : null;
    const leave = mine && c.id === current ? leaveButton(p.id, c) : null;
    const gear = !invited && c.id === current && c.id !== GENERAL ? button([icon(Settings)], () => openChannelSettings(p.id, c.id), "channel-settings") : null;
    if (gear) {
      gear.title = `${c.name} settings`;
      gear.setAttribute("aria-label", `${c.name} settings`);
      gear.setAttribute("aria-expanded", String(settings?.project === p.id && settings.channel === c.id));
    }
    const beside = gear ?? (mine === false ? joinButton(p.id, c) : null);
    // Under the row, so they never squeeze its name.
    const old = channelOldLine(c, people);
    const gone = roster ? channelGoneLine(c, cooks) : null;
    // The host's rows all keep the gear's place at their end, so opening one moves nothing.
    return h("li", {}, h("div", { class: invited ? "channel-row-line" : "channel-row-line with-gear" }, row, beside), gone ? h("p", { class: "channel-note channel-gone" }, gone) : null, old ? h("p", { class: "channel-note channel-old" }, old) : null, undoable || leave ? h("div", { class: "channel-row-actions" }, undoable ? undoButton(p.id, c.id) : null, leave) : null);
  };
  const others = invitable?.project === p.id ? invitable : null;
  const [groups, rest] = [view.channels.filter((c) => c.people), view.channels.filter((c) => !c.people)];
  const section = (group: boolean) => {
    const open = adding?.project === p.id && adding.group === group && mayAdd(p.id);
    // In words, under the list: a bare + beside General read as the way to write a message there.
    const plus = button([h("span", { class: "channel-add-sign", "aria-hidden": "true" }, "+"), group ? "New group" : "New channel"], () => {
      adding = open ? null : { project: p.id, group, draft: "", agents: { ...EVERY }, people: group ? { every: false, picked: [] } : { ...EVERY } };
      if (invited && !open) void readInvitable(p.id);
      render();
    }, group ? "group-add" : "channel-add");
    plus.setAttribute("aria-expanded", String(open));
    return [
      h("div", { class: "channels-head" }, h("span", {}, group ? "Groups" : "Channels")),
      h("ul", {}, ...(group ? groups : rest).map(draw)),
      // An invited Admin's channel for chosen people is one of the groups once added.
      mayAdd(p.id) && !(invited && group) ? plus : null,
      open ? addForm(p, cooks, invited ? others?.people ?? [] : people, !invited ? undefined : others?.error ?? (others?.people ? undefined : "Reading who is in this project…")) : null,
      ...removedIn(p.id).filter((was) => !!was.people === group).map((was) => removedLine(p.id, was)),
    ];
  };
  const compose = newChat ? focusKeyed(button([icon(SquarePen, 14), "New chat"], newChat, "new-chat"), `new-chat:${p.id}`) : null;
  if (writing) compose?.setAttribute("aria-current", "true");
  const nav = h("nav", { class: "channels", "aria-label": "Channels" },
    compose,
    threadsRow(p.id, listed, unreadThreads),
    pinSection(p.id, pins),
    invited && !groups.length ? null : h("section", { class: "group-list", "aria-label": "Groups" }, ...section(true)),
    dmSection(p.id),
    ...section(false),
    backWithout.has(p.id) ? h("p", { class: "channel-removed", role: "status" }, backWithout.get(p.id)!) : null,
    problems.has(p.id) ? h("p", { class: "channel-error", role: "alert" }, problems.get(p.id)!) : null,
    movedLine(p.id),
  );
  nav.addEventListener("wheel", turnSideways, { passive: false });
  return nav;
}

/** On one line the list scrolls only sideways and shows no scrollbar, so a mouse whose wheel only
 *  turns up and down moves it along. At either end the wheel is left alone. */
export function turnSideways(e: WheelEvent) {
  const list = e.currentTarget as HTMLElement;
  if (e.deltaX || !e.deltaY || e.ctrlKey || list.scrollWidth <= list.clientWidth || list.scrollHeight > list.clientHeight + 1) return;
  const from = list.scrollLeft;
  list.scrollLeft += e.deltaY * (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);
  if (list.scrollLeft !== from) e.preventDefault();
}

/** Take the open marks off the gear and the conversation's row in `view` unless `shown`, the panel
 *  that has the column on the right, is theirs: either can be open under another panel. */
export function markOnlyShown(view: HTMLElement, shown: string | undefined) {
  if (shown !== "channel-settings") view.querySelector(".channel-settings")?.setAttribute("aria-expanded", "false");
  if (shown !== "dm") for (const row of view.querySelectorAll(".dm-row[aria-current]")) {
    row.classList.remove("current");
    row.removeAttribute("aria-current");
  }
}

/** Above everything, the way to the threads the person is in, in every channel. */
function threadsRow(project: string, listed: boolean, unread: number): HTMLElement {
  const said = `${unread} ${unread === 1 ? "thread has" : "threads have"} new replies`;
  const row = focusKeyed(button(
    [icon(ThreadIcon, 14), h("span", { class: "threads-name" }, "Threads"), unread ? h("span", { class: "threads-unread", role: "img", title: said, "aria-label": said }, unread > 99 ? "99+" : String(unread)) : null],
    () => {
      listThreads(project);
      // None of this project's channels is on screen now, so neither are its settings.
      if (settings?.project === project) shutSettings();
      render();
    },
    listed ? "threads-row current" : "threads-row",
  ), `threads:${project}`);
  if (listed) row.setAttribute("aria-current", "true");
  return row;
}

/** The messages the person pinned, in every channel; each opens its thread. */
function pinSection(project: string, pins: readonly PinnedMessage[]): HTMLElement | null {
  // Until the channels are read, every message looks to be in General and would open there.
  if (!pins.length || (!known(project) && loading.has(project))) return null;
  return h("section", { class: "dm-list pin-list", "aria-label": "Pinned" },
    h("div", { class: "channels-head" }, h("span", {}, "Pinned")),
    h("ul", {}, ...pins.map((m) => {
      const current = openThread(project)?.root === m.id;
      const row = focusKeyed(button(
        [h("span", { class: "channel-hash", "aria-hidden": "true" }, icon(Pin, 13)), h("span", { class: "threads-name" }, m.about)],
        () => openListed(project, m.channel, m.id, m.show),
        current ? "channel-row pin-row current" : "channel-row pin-row",
      ), `pin:${project}|${m.id}`);
      row.title = `${m.about}\n#${channelName(project, m.channel)}`;
      if (m.hostOnly) row.setAttribute(HOST_ONLY, "");
      if (current) row.setAttribute("aria-current", "true");
      return h("li", {}, row);
    })));
}

/** This project's direct-message conversations, above its channels; each opens beside the chat. */
function dmSection(project: string): HTMLElement | null {
  const rows = dmRows(dmLists.get(project), settingsInFront(project) ? null : dmOpen(project));
  if (!rows.length) return null;
  return h("section", { class: "dm-list", "aria-label": "Direct messages" },
    h("div", { class: "channels-head" }, h("span", {}, "Direct messages")),
    h("ul", {}, ...rows.map((r) => {
      const name = dmName(project, r.with);
      const said = `${r.unread} unread`;
      const row = button(
        [h("span", { class: "dm-row-name" }, name), r.unread ? h("span", { class: "dm-row-unread", role: "img", title: said, "aria-label": said }, String(r.unread)) : null],
        () => openDm(project, r.with),
        r.current ? "dm-row current" : "dm-row",
      );
      row.dataset.with = r.with;
      if (r.current) row.setAttribute("aria-current", "true");
      return h("li", {}, row);
    })));
}

/** A channel's count of messages that @-mention the person, worded as the sidebar's project count. */
function channelMentions(n: number): HTMLElement {
  const said = `${n} ${n === 1 ? "message mentions" : "messages mention"} you, not opened yet`;
  return h("span", { class: "channel-mentions", title: said, "aria-label": said }, n > 1 ? `@${n > 99 ? "99+" : n}` : "@");
}

/** One to tick; `gone` for an agent no longer in the project, which only unticking changes. */
type Item = People[number] & { gone?: boolean };

/** Every one, or only those ticked: a fieldset under `legend`, its boxes classed `each`. */
function picker(cls: string, legend: string, everyLabel: string | null, everyClass: string, each: string, items: readonly Item[], pick: Pick, note?: string): HTMLElement {
  const every = h("input", { type: "checkbox", class: everyClass }) as HTMLInputElement;
  every.checked = pick.every;
  every.addEventListener("change", () => {
    pick.every = every.checked;
    render();
  });
  const picks = pick.every ? [] : items.map((c) => {
    const box = h("input", { type: "checkbox", class: each, value: c.id }) as HTMLInputElement;
    box.checked = pick.picked.includes(c.id);
    box.addEventListener("change", () => {
      pick.picked = box.checked ? [...pick.picked.filter((a) => a !== c.id), c.id] : pick.picked.filter((a) => a !== c.id);
    });
    return h("label", { class: "channel-pick" }, box, c.label, c.old ? h("span", { class: "channel-old" }, "needs newest Yoke") : null, c.gone ? h("span", { class: "channel-pick-gone" }, "not in the project") : null);
  });
  const old = picks.length > 0 && items.some((c) => c.old);
  return h("fieldset", { class: cls }, h("legend", {}, legend), everyLabel === null ? null : h("label", { class: "channel-pick" }, every, everyLabel), ...picks,
    note ? h("p", { class: "channel-note" }, note) : null,
    old ? h("p", { class: "channel-note channel-old" }, OLD_YOKE) : null);
}

/** Said beside every choice of people: the room seals such a channel for its people alone. */
const ONLY_THEM = "From now on, only you and the people chosen can read what's said here.";

const ONLY_THEM_AND_HOST = "Only you, the owner and the people chosen can read what's said here.";
/** Said when making a group. Its agents can be changed in its settings. */
const GROUP_NOTE = "Only you, the people chosen and the project's agents can read what's said here.";

const STAYS = "Once it's only for the people chosen, it can't be opened to everyone again.";

const OLD_YOKE = "Anyone marked “needs newest Yoke” can't read this channel until they open this project in the newest Yoke for Mac.";

const busy = (b: HTMLButtonElement, is: boolean) => ((b.disabled = is), b);


/** `note` stands where the people would, while they can't be chosen. */
function addForm(p: Project, cooks: Cooks, people: People, note?: string): HTMLElement {
  const group = !!adding?.group;
  const named = group ? "Group name" : "Channel name";
  const input = h("input", { type: "text", class: "channel-input", placeholder: named, maxlength: "40", "aria-label": named }) as HTMLInputElement;
  input.value = adding?.draft ?? "";
  input.addEventListener("input", () => {
    if (adding) adding.draft = input.value;
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      adding = null;
      render();
    }
  });
  const agents = adding && !group && cooks.length ? picker("channel-agents-choice", "Agents in it", "Every agent", "channel-every", "channel-agent", cooks.map((c) => ({ id: c.name, label: c.label })), adding.agents) : null;
  const whom = adding && (people.length || (!group && !adding.people.every)) ? picker("channel-people-choice", "People in it", group ? null : "Everyone in the project", "channel-everyone", "channel-person", people, adding.people, group ? (moved(p.id) ? `${GROUP_NOTE} ${STAYS}` : GROUP_NOTE) : isGuestIn(p.id) ? ONLY_THEM_AND_HOST : moved(p.id) ? `${ONLY_THEM} ${STAYS}` : ONLY_THEM)
    : note ? h("p", { class: "channel-note", role: "status" }, note)
    : group ? h("p", { class: "channel-note" }, "Invite people to the project first: a group is for some of them.") : null;
  const form = h("form", { class: "channel-form" }, input, agents, whom, busy(button(adding?.sending ? "Adding…" : "Add", () => void add(p.id), "btn primary"), !!adding?.sending),
    adding?.error ? h("p", { class: "channel-error", role: "alert" }, adding.error) : null);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void add(p.id);
  });
  queueMicrotask(() => {
    if (input.isConnected && document.activeElement?.tagName !== "INPUT") input.focus();
  });
  return form;
}

/** Open the settings panel of `channel`, beside the chat and in front of any other side panel. Brought
 *  forward from behind one, they keep what was chosen there. */
export function openChannelSettings(project: string, channel: string) {
  const c = channelsOf(project).channels.find((x) => x.id === channel);
  if (!c) return;
  const behind = settings?.project === project && settings.channel === channel && (!settingsInFront(project) || settingsUnderTask());
  if (!behind) settings = { project, channel, agents: pickOf(c.agents), people: pickOf(c.people), opened: { agents: c.agents ?? null, people: c.people ?? null } };
  putSettingsInFront(project);
  moveTo(project, channel);
  render();
}

export function closeChannelSettings() {
  shutSettings();
  render();
}

/** The chat is gone from the screen: its settings panel closes with it, and stays closed after. */
export function dropChannelSettings() {
  shutSettings();
}

/** Another project is on screen: the settings close, even while a panel in front of them shows there. */
export function keepChannelSettingsFor(selected: string) {
  if (settings && settings.project !== selected) shutSettings();
}

/** What a public and a private channel are, said beside the switch. */
export const PUBLIC_NOTE = "Everyone in the project can see this channel and read what's said here.";
export const PRIVATE_NOTE = "Only the people chosen here, and you, can see this channel. No one else is shown it.";
const UNSURE_NOTE = "Yoke can't tell who some earlier messages here were for. Any it hadn't shared yet go only to people who were in this channel each time it may have been private, or to no one.";

/** The open channel's settings, on the right of the chat: Public or Private first, who a private
 *  one is for, and which agents it holds. Changes go when Save is pressed. */
export function channelSettingsPanel(p: Project): HTMLElement | null {
  const now = settings;
  if (!now) return null;
  // The panel is for the channel it was opened on, while that channel is on screen: another
  // project, another channel (chosen, jumped to or just added) or the channel gone closes it. A
  // save under way goes on, and says how it went under the Channels list. The host's channel list
  // is only ever replaced by a newer read (views is set, never cleared), so a miss means it's gone.
  const channel = now.project === p.id && !isGuestIn(p.id) && chosen.get(p.id) === now.channel ? channelsOf(p.id).channels.find((c) => c.id === now.channel) : undefined;
  if (!channel) {
    shutSettings();
    return null;
  }
  if (settingsUnderTask()) return null;
  const { cooks, people } = offered.get(p.id) ?? { cooks: [], people: [] };
  const isPrivate = !now.people.every;
  const there = moved(p.id);
  const side = (kind: "public" | "private", label: string, glyph: typeof Hash, why: string | null) => {
    const b = button([icon(glyph), label], () => {
      now.people = kind === "public" ? { ...now.people, every: true } : { ...now.people, every: false };
      render();
    }, `channel-access-${kind}`);
    b.setAttribute("aria-pressed", String(kind === "private" ? isPrivate : !isPrivate));
    if (why) {
      b.setAttribute("disabled", "");
      b.title = why;
    }
    return b;
  };
  const access = h("fieldset", { class: "channel-access" },
    h("legend", {}, "Who can see it"),
    h("div", { class: "channel-access-switch", role: "group" }, side("public", "Public", Hash, there && channel.people ? STAYS : null), side("private", "Private", Lock, !people.length && !isPrivate ? "Invite people to the project first: a private channel is for some of them." : null)),
    h("p", { class: "channel-note" }, isPrivate ? (there && !channel.people ? `${PRIVATE_NOTE} ${STAYS}` : PRIVATE_NOTE) : PUBLIC_NOTE),
    views.get(p.id)?.unsure?.includes(channel.id) ? h("p", { class: "channel-note channel-unsure" }, UNSURE_NOTE) : null);
  const whom = isPrivate ? picker("channel-people-choice", "People in it", null, "channel-everyone", "channel-person", people, now.people) : null;
  const agentItems: Item[] = [...cooks.map((c) => ({ id: c.name, label: c.label })), ...goneAgents({ agents: channel.agents }, cooks).map((a) => ({ id: a, label: a, gone: true }))];
  const agents = agentItems.length || channel.agents ? picker("channel-agents-choice", "Agents in it", "Every agent", "channel-every", "channel-agent", agentItems, now.agents) : null;
  const save = async () => {
    if (now.saving || goingOut.has(now.channel)) return;
    now.saving = true;
    saving.add(now);
    delete now.error;
    render();
    const people = chosenOf(now.people);
    const parts: Part[] = ["people", "agents"];
    // Said only when who can see it really changed before the agents were refused.
    const peopleChange = !same(views.get(p.id)?.channels.find((c) => c.id === now.channel)?.people ?? null, people);
    let savedPeople = false;
    const change: Change = { channel: now.channel, parts: [] };
    // In the panel while it's open; under the Channels list once it has closed.
    const fail = (why: string) => {
      const said = !savedPeople ? why : change.unsure ? `Saved who can see it. Its agents may not be saved: ${why}` : `Saved who can see it, but not its agents: ${why}`;
      if (settings === now) now.error = said;
      else problems.set(p.id, `${channel.name}: ${said}`);
    };
    try {
      for (const part of parts) {
        const why = await setPart(p.id, now.channel, part, chosenOf(now[part]), change);
        if (why) return fail(why);
        if (part === "people") savedPeople = peopleChange;
      }
      if (settings === now) {
        // An Undo refused meanwhile was said in the panel.
        if (now.error) problems.set(p.id, `${channel.name}: ${now.error}`);
        shutSettings();
      }
    } catch (e) {
      console.warn("channel settings save failed", e);
      fail("Couldn't save the channel's settings.");
    } finally {
      // Even a save refused halfway offers Undo of the part it made.
      if (change.parts.length) changed.set(p.id, change);
      now.saving = false;
      saving.delete(now);
      render();
    }
  };
  const form = h("form", { class: "channel-settings-form" }, access, whom, agents,
    h("div", { class: "channel-settings-actions" }, saveButton(now.saving === true, () => void save()), cancelButton(now.saving === true)),
    now.error ? h("p", { class: "channel-error", role: "alert" }, now.error) : null,
    settingsUndo(p.id, now.channel));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void save();
  });
  form.append(removePart(p.id, channel));
  if (goingOut.has(channel.id)) for (const b of form.querySelectorAll<HTMLButtonElement>(".channel-settings-actions button")) b.disabled = true;
  const panel = sidePanel({ name: "channel-settings", label: `${channel.name} settings`, kicker: channel.people ? "Group settings" : "Channel settings", icon: channel.people ? Users : Hash, title: channel.name, onClose: closeChannelSettings }, form);
  panel.classList.add("channel-settings-panel");
  return panel;
}

/** Undo of what was last done to `channel`: its last change, or adding it while nothing is said in
 *  it. Not while it is being removed, nor during a settings save: Undo would mix its changes with the save's, which brings its own. */
function settingsUndo(project: string, channel: string): HTMLElement | null {
  if (goingOut.has(channel) || [...saving].some((s) => s.project === project)) return null;
  const last = changed.get(project);
  const undos = [
    last?.channel === channel ? button("Undo change", () => void undoChange(project, last), ["link", ...last.parts.map((x) => `channel-${x.part}-undo`)].join(" ")) : null,
    added.get(project) === channel && !Object.values(channelsOf(project).placed).includes(channel) && !heldIn(project, channel) && !inUse(channel) ? button("Undo adding it", () => void undo(project, channel), "link channel-undo") : null,
  ].filter((x) => x !== null);
  return undos.length ? h("div", { class: "channel-settings-undo" }, ...undos) : null;
}

function saveButton(saving: boolean, save: () => void): HTMLElement {
  const b = button(saving ? "Saving…" : "Save", save, "btn primary channel-settings-save");
  if (saving) b.setAttribute("disabled", "");
  return b;
}

/** Cancel waits while a save is under way: what has been sent can't be called back. */
function cancelButton(saving: boolean): HTMLElement {
  const b = button("Cancel", closeChannelSettings, "btn channel-settings-cancel");
  if (saving) b.setAttribute("disabled", "");
  return b;
}
