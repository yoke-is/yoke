// The chat's Channels panel: General, which every project starts with, the channels the host
// added, and + to add one. An invited person has the ones they can read, as the host's app shares
// them (`state.joined.channels`), and can't change them.
import { listen } from "@tauri-apps/api/event";
import { call, render, state, type GuestView } from "../app";
import { button, h } from "../dom";
import { refusedWhilePreparing, type Project, type UiError } from "../logic";
import { GENERAL, ONLY_GENERAL, channelAgentsLine, channelGoneLine, channelOf, channelOldLine, channelPeopleLine, cleanChannelName, goneAgents, guestChannels, inChannel, readChannels, waitingByChannel, type Channel, type ChannelsView } from "../channelsLogic";
import { isGuestIn } from "../role";
import { heldIn } from "../room";
import type { ChatEvent } from "../thread";
import { Settings, Lock, Hash } from "lucide";
import { icon } from "./icons";
import { parked } from "../threadOpen";
import { sidePanel } from "./sidePanel";
import { dmLists, dmName, dmOpen, openDm } from "../dm";
import { dmRows } from "../dmLogic";
import { putSettingsBehind, putSettingsInFront, settingsInFront } from "../settingsFront";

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
const loading = new Set<string>();
/** When each project's channels were last asked for, so a failed read is tried again at most every half minute. */
const asked = new Map<string, number>();
const RETRY_MS = 30_000;
/** Projects whose channels changed during the read under way: read them once more. */
const again = new Set<string>();
/** Each project's latest read, with the one `again` adds to it. */
const reading = new Map<string, Promise<void>>();
/** By project, the invited people's messages a read has looked for: one it didn't place is in General. */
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
/** The project whose add form is open, its draft, the agents and people chosen and why the last
 *  add was refused. */
let adding: { project: string; draft: string; agents: Pick; people: Pick; error?: string } | null = null;
/** What of a channel can be changed: the agents it holds, or the people it is for. */
type Part = "agents" | "people";
/** The channel whose agents or people are being changed, the choice and why the last change was refused. */
/** `opened`: the list the form last took from the channel (`rebase`). */
let editing: { project: string; channel: string; part: Part; pick: Pick; opened: string[] | null; error?: string } | null = null;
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
 *  Undo sets back. */
type Change = { channel: string; parts: { part: Part; before: string[] | null }[] };
const changed = new Map<string, Change>();
/** A project's agents (not the Concierge), as the agents panel names them. */
type Cooks = readonly { name: string; label: string }[];
/** The people admitted to the project's room, by member id and name; `old` when their Yoke can't read
 *  a private channel. */
type People = readonly { id: string; label: string; old?: boolean }[];

const chosenOf = (pick: Pick) => (pick.every ? null : pick.picked);
const pickOf = (list: readonly string[] | undefined): Pick => (list ? { every: false, picked: [...list] } : { ...EVERY });
/** Why the last Undo in a project was refused. */
const problems = new Map<string, string>();

/** The joined project's channels, worked out once per answer from the backend. */
let guest: { of: GuestView; shared: ReturnType<typeof guestChannels> } | null = null;
/** Where an invited Owner's steers went, until the host's app says so. */
const steered = new Map<string, Record<string, string>>();

function guestShared(project: string) {
  const of = state.joined;
  if (!of || of.room !== project) return null;
  if (guest?.of !== of) {
    guest = { of, shared: guestChannels(of) };
    noteNames(project, guest.shared?.view);
  }
  return guest.shared;
}

/** Whether the panel shows: not for an invited person whose host hasn't shared its channels, who
 *  has the whole thread. */
export const hasChannels = (project: string) => !isGuestIn(project) || guestShared(project) !== null;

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
  versions.set(project, (versions.get(project) ?? 0) + 1);
}

/** Keep the host's channels as just read. */
function take(project: string, view: ChannelsView | null) {
  if (!view) return;
  setView(project, view);
  noteNames(project, view);
  // Someone else removed the channel its Agents or People form is for.
  if (editing?.project === project && !view.channels.some((c) => c.id === editing!.channel)) editing = null;
  // Someone else may have changed the channel an open form is for, or one whose save goes on.
  const of = (channel: string) => view.channels.find((c) => c.id === channel);
  const form = editing?.project === project ? of(editing.channel) : undefined;
  if (editing && form) editing.opened = rebase(editing.pick, editing.opened, form[editing.part] ?? null);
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
  void listen<string>("channels-changed", ({ payload }) => {
    if (loading.has(payload)) again.add(payload);
    else if (views.has(payload)) void loadChannels(payload);
  });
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

/** The project's channels; General alone until they are read. */
export function channelsOf(project: string): ChannelsView {
  if (isGuestIn(project)) return known(project)!;
  const view = views.get(project);
  if (!view && !loading.has(project) && Date.now() - (asked.get(project) ?? -Infinity) >= RETRY_MS) void loadChannels(project);
  return view ?? ONLY_GENERAL;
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

/** The name of a channel, as last read once it is gone. */
export const channelName = (project: string, channel: string): string =>
  known(project)?.channels.find((c) => c.id === channel)?.name ?? names.get(project)?.get(channel) ?? "that channel";

/** Whether the project's channels were read and this Mac never saw more than one, so there is nothing
 *  to choose. One left of several isn't that: the sketch may be from the one that went. An invited
 *  person whose host shares none has the whole thread. */
function oneChannel(project: string): boolean {
  if (everSeveral(project)) return false;
  if (!isGuestIn(project)) return views.get(project)?.channels.length === 1;
  return state.joined?.room === project && (guestShared(project)?.view.channels.length ?? 1) === 1;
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
 *  channel or opened from the history: no channel has this id. */
export const UNPLACED = "";

/** Whether the message box holds such a sketch, and settling where it goes; told by the
 *  attachments, which own it, so a sketch taken out of the box stops being asked about. */
let unplaced: { attached(project: string): boolean; place(project: string): void } = { attached: () => false, place: () => {} };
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
    ? `${name} is gone, or you’re not in it any more. ${words ? "Your message is still here and hasn’t been sent. Choose where it goes:" : "Choose another channel:"}`
    : `You wrote this message for ${name}. Choose where it goes:`;
  const channels = (known(project) ?? ONLY_GENERAL).channels.filter((c) => only === undefined || c.id === only);
  return h("div", { class: "words-for", role: "group", "aria-label": "Choose a channel" },
    h("p", { class: "words-for-said", role: "status" }, said),
    h("div", { class: "words-for-channels" }, ...channels.map((c) => {
      const b = button(`#${c.name}`, () => pick(c.id), "btn words-for-channel");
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
    const joined = await call<GuestView | null>("guest_view");
    if (joined?.room === project && state.joined?.room === project) state.joined = joined;
  },
};

/** Whether channel `id`, as last read, is for chosen people: what is said there is theirs alone. */
export function forChosenPeople(project: string, id: string): boolean {
  return !!views.get(project)?.channels.find((c) => c.id === id)?.people;
}

/** Read a project's channels again when `events`, about to be shown, bring an invited person's
 *  message no read has looked for: until then it would show in General. The answer says whether
 *  they were read. */
export async function placeArrivals(project: string, events: readonly ChatEvent[]): Promise<boolean> {
  // Not read yet: the first read, still to start, has the message.
  if (isGuestIn(project) || !(views.has(project) || loading.has(project))) return false;
  const before = views.get(project);
  const seen = lookedFor.get(project) ?? new Set<string>();
  const fresh = events.flatMap((e) => (e.type === "sent" && e.author?.role === "guest" && !before?.placed[e.id] && !seen.has(e.id) ? [e.id] : []));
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

/** The person chose `channel`: the chat shows it, and what they are writing goes there. */
export function choose(project: string, channel: string) {
  if (channel !== currentChannel(project) || waitingWords(project)) leaving(project);
  chosen.set(project, channel);
  if (written.has(project)) written.set(project, [channel]);
  unplaced.place(project);
  // The Agents or People form is for the channel that was on screen.
  if (editing?.project === project && editing.channel !== channel) editing = null;
  if (settings?.project === project && settings.channel !== channel) shutSettings();
  render();
}

async function add(project: string) {
  if (!adding) return;
  const name = cleanChannelName(adding.draft);
  if (!name) {
    adding = { ...adding, error: "Give the channel a name." };
    render();
    return;
  }
  const form = adding;
  try {
    const agents = chosenOf(form.agents);
    const people = chosenOf(form.people);
    const r = await call<{ channel: Channel; view: unknown }>("channel_add", { id: project, name, ...(agents ? { agents } : {}), ...(people ? { people } : {}) });
    settle(project, readChannels(r.view));
    added.set(project, r.channel.id);
    moveTo(project, r.channel.id);
    adding = null;
  } catch (e) {
    adding = { ...form, error: (e as UiError | null)?.message ?? "Couldn't add the channel." };
  }
  render();
}

async function undo(project: string, channel: string) {
  if (inUse(channel)) return;
  goingOut.add(channel);
  problems.delete(project);
  render();
  try {
    settle(project, readChannels(await call<unknown>("channel_remove", { id: project, channel })));
    added.delete(project);
    if (currentChannel(project) === channel) moveTo(project, GENERAL);
  } catch (e) {
    problems.set(project, (e as UiError | null)?.message ?? "Couldn't remove the channel.");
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
  if (settings) delete settings.error;
  render();
  try {
    // From its server when the project moved to one: another Owner may have changed who is in it.
    const latest = readChannels(await call<unknown>("channels_latest", { id: project, channel: channel.id }));
    settle(project, latest);
    const now = latest?.channels.find((c) => c.id === channel.id);
    if (latest && !now) {
      if (currentChannel(project) === channel.id) moveTo(project, GENERAL);
      problems.set(project, `${channel.name} was already removed.`);
      return;
    }
    const left = readChannels(await call<unknown>("channel_remove", { id: project, channel: channel.id }));
    // As last read: someone else may have changed it since the button was drawn.
    const was = views.get(project)?.channels.find((c) => c.id === channel.id) ?? now ?? channel;
    keepRemoved(project, was);
    settle(project, left);
    if (added.get(project) === channel.id) added.delete(project);
    if (currentChannel(project) === channel.id) moveTo(project, GENERAL);
  } catch (e) {
    const why = (e as UiError | null)?.message ?? "Couldn't remove the channel.";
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
  if (!removed.get(project)?.includes(was)) return;
  problems.delete(project);
  forgetRemoved(project, was);
  render();
  try {
    const r = await call<{ channel: Channel; view: unknown }>("channel_add", { id: project, name: was.name, ...(was.agents ? { agents: was.agents } : {}), ...(was.people ? { people: was.people } : {}) });
    settle(project, readChannels(r.view));
    for (const [box, words] of written) if (box === project || box.startsWith(parked(project, ""))) written.set(box, words.map((c) => (c === was.id ? r.channel.id : c)));
    moveTo(project, r.channel.id);
  } catch (e) {
    keepRemoved(project, was);
    problems.set(project, (e as UiError | null)?.message ?? "Couldn't add the channel back.");
  }
  render();
}

/** Under the Channels list after a channel was removed from its settings. */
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
  if (heldIn(project, channel.id)) return h("p", { class: "channel-note channel-stays" }, `A message sent in ${channel.name} is waiting in your Inbox, so the channel stays for now.`);
  const going = goingOut.has(channel.id);
  const b = button(going ? "Removing…" : "Remove channel", () => void removeChannel(project, channel), "btn channel-remove");
  b.disabled = inUse(channel.id);
  return h("div", { class: "channel-remove-part" }, b, h("p", { class: "channel-note" }, "No message has arrived in it yet, so it can be removed."));
}

/** The same choice: both every one, or the same ids in any order. */
const same = (a: readonly string[] | null, b: readonly string[] | null) => (a === null || b === null ? a === b : a.length === b.length && a.every((x) => b.includes(x)));

/** Make `channel` hold the agents, or be for the people, in `list` (every one when null). `undoing`
 *  sets back the last change, which then has no Undo of its own. A change made into `into` joins the
 *  others of the same save, which offers them as one Undo once it has finished. */
async function setPart(project: string, channel: string, part: Part, list: string[] | null, undoing = false, shown = false, into?: Change): Promise<string | null> {
  // Its controls are off by now; Undo of the removal brings back the channel as last read.
  if (goingOut.has(channel)) return "The channel is being removed.";
  problems.delete(project);
  const now = views.get(project)?.channels.find((c) => c.id === channel)?.[part] ?? null;
  // Nothing to change: no log line, and the last real change keeps its Undo.
  if (!undoing && same(now, list)) {
    editing = null;
    render();
    return null;
  }
  change(channel, 1);
  render();
  try {
    const r = await call<{ view: unknown; before?: string[] | null }>(part === "agents" ? "channel_agents" : "channel_people", { id: project, channel, ...(list ? { [part]: list } : {}) }).finally(() => change(channel, -1));
    settle(project, readChannels(r.view));
    // Made private on the project's server, it stays so: there is no way back to offer.
    const stays = part === "people" && !r.before && !!list && moved(project);
    if (stays) changed.delete(project);
    else if (into) into.parts.push({ part, before: r.before ?? null });
    else if (!undoing) changed.set(project, { channel, parts: [{ part, before: r.before ?? null }] });
    editing = null;
  } catch (e) {
    const why = (e as UiError | null)?.message ?? (part === "agents" ? "Couldn't change the channel's agents." : "Couldn't change who the channel is for.");
    if (shown) return why;
    if (editing && !undoing) editing = { ...editing, error: why };
    else problems.set(project, why);
    render();
    return why;
  }
  render();
  return null;
}

/** Set back each part of the project's last change, the latest first. One that is refused keeps its
 *  Undo, with the parts before it. */
async function undoChange(project: string, last: Change) {
  for (let i = last.parts.length - 1; i >= 0; i--) {
    const { part, before } = last.parts[i];
    if (await setPart(project, last.channel, part, before, true)) {
      last.parts.splice(i + 1);
      render();
      return;
    }
  }
  if (changed.get(project) === last) changed.delete(project);
  render();
}

/** The panel, left of the thread. `turns` and `waiting` (ids of messages waiting on the person)
 *  mark each channel that holds one, so none of them is out of sight; `mentioned` (ids of
 *  messages that @-mention the person, not opened yet) gives each such channel a blue count. `cooks`
 *  are the agents a channel can hold, and `people` those admitted to the project's room, whom it
 *  can be for. An invited person only reads it: adding a channel and changing one are the host's. */
export function channelsPanel(p: Project, turns: readonly { id: string }[], waiting: ReadonlySet<string>, cooks: Cooks = [], people: People = [], mentioned: ReadonlySet<string> = new Set()): HTMLElement {
  const view = channelsOf(p.id);
  const invited = isGuestIn(p.id);
  if (invited) people = guestShared(p.id)?.people ?? [];
  const current = currentChannel(p.id);
  const counts = waitingByChannel(turns, view, waiting);
  const mentions = waitingByChannel(turns, view, mentioned);
  const used = new Set(Object.values(view.placed));
  // Until the project's agents are read, none of a channel's can be said to have left.
  const status = state.status.get(p.id);
  const roster = !!status && typeof status === "object" && "agents" in status;
  offered.set(p.id, { cooks, people });
  if (settings?.project === p.id && !view.channels.some((c) => c.id === settings!.channel)) shutSettings();
  const rows = view.channels.map((c) => {
    const n = c.id === current ? 0 : counts.get(c.id) ?? 0;
    // The open channel's too: with Yoke in the back, or scrolled away from them, they aren't read yet.
    const m = mentions.get(c.id) ?? 0;
    const only = channelAgentsLine(c, cooks);
    const whom = channelPeopleLine(c, people);
    const row = button(
      [h("span", { class: "channel-hash", "aria-hidden": "true" }, "#"), h("span", { class: "channel-name" }, c.name), whom ? h("span", { class: "channel-people" }, whom.short) : null, only ? h("span", { class: "channel-agents" }, only) : null, n ? h("span", { class: "channel-waiting", title: `${n} waiting on you` }, String(n)) : null, m ? channelMentions(m) : null],
      () => choose(p.id, c.id),
      c.id === current ? "channel-row current" : "channel-row",
    );
    row.dataset.channel = c.id;
    const titles = [whom ? (invited ? `Only ${whom.full} can read what's said here.` : `Meant for ${whom.full}. ${ONLY_THEM}`) : "", only ? `Only ${only} can be asked here.` : ""].filter(Boolean);
    if (titles.length) row.title = titles.join(" ");
    if (c.id === current) row.setAttribute("aria-current", "true");
    const undoable = added.get(p.id) === c.id && !used.has(c.id) && !heldIn(p.id, c.id) && !inUse(c.id);
    // Not during a settings save: Undo would mix its changes with the save's, which brings its own.
    const last = goingOut.has(c.id) || [...saving].some((s) => s.project === p.id) ? undefined : changed.get(p.id);
    const edit = (part: Part, label: string, some: boolean) => !invited && c.id === current && c.id !== GENERAL && some && editing?.project !== p.id ? button(label, () => {
      editing = { project: p.id, channel: c.id, part, pick: pickOf(c[part]), opened: c[part] ?? null };
      if (adding?.project === p.id) adding = null;
      render();
    }, `link channel-${part}-edit`) : null;
    const actions = [
      undoable ? button("Undo", () => void undo(p.id, c.id), "link channel-undo") : null,
      last?.channel === c.id ? button("Undo change", () => void undoChange(p.id, last), ["link", ...last.parts.map((x) => `channel-${x.part}-undo`)].join(" ")) : null,
      edit("agents", "Agents", roster && (cooks.length > 0 || !!c.agents)),
      edit("people", "People", people.length > 0),
    ].filter((x) => x !== null);
    const gear = !invited && c.id === current && c.id !== GENERAL ? button([icon(Settings)], () => openChannelSettings(p.id, c.id), "channel-settings") : null;
    if (gear) {
      gear.title = `${c.name} settings`;
      gear.setAttribute("aria-label", `${c.name} settings`);
      gear.setAttribute("aria-expanded", String(settings?.project === p.id && settings.channel === c.id));
    }
    // Under the row, so they never squeeze its name.
    const old = channelOldLine(c, people);
    const gone = roster ? channelGoneLine(c, cooks) : null;
    return h("li", {}, gear ? h("div", { class: "channel-row-line" }, row, gear) : row, gone ? h("p", { class: "channel-note channel-gone" }, gone) : null, old ? h("p", { class: "channel-note channel-old" }, old) : null, actions.length ? h("div", { class: "channel-row-actions" }, ...actions) : null);
  });
  const open = adding?.project === p.id;
  const form = open ? addForm(p, cooks, people) : null;
  const plus = button("+", () => {
    adding = open ? null : { project: p.id, draft: "", agents: { ...EVERY }, people: { ...EVERY } };
    if (editing?.project === p.id) editing = null;
    render();
  }, "channel-add");
  plus.title = "Add a channel";
  plus.setAttribute("aria-label", "Add a channel");
  plus.setAttribute("aria-expanded", String(open));
  return h("nav", { class: "channels", "aria-label": "Channels" },
    dmSection(p.id),
    h("div", { class: "channels-head" }, h("span", {}, "Channels"), invited ? null : plus),
    h("ul", {}, ...rows),
    form,
    editing?.project === p.id ? editForm(p, cooks, people) : null,
    problems.has(p.id) ? h("p", { class: "channel-error", role: "alert" }, problems.get(p.id)!) : null,
    ...(removed.get(p.id) ?? []).map((was) => removedLine(p.id, was)),
  );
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

const STAYS = "Once it's only for the people chosen, it can't be opened to everyone again.";

const OLD_YOKE = "Anyone marked “needs newest Yoke” can't read this channel until they open this project in the newest Yoke for Mac.";

function addForm(p: Project, cooks: Cooks, people: People): HTMLElement {
  const input = h("input", { type: "text", class: "channel-input", placeholder: "Channel name", maxlength: "40", "aria-label": "Channel name" }) as HTMLInputElement;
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
  const agents = adding && cooks.length ? picker("channel-agents-choice", "Agents in it", "Every agent", "channel-every", "channel-agent", cooks.map((c) => ({ id: c.name, label: c.label })), adding.agents) : null;
  const whom = adding && people.length ? picker("channel-people-choice", "People in it", "Everyone in the project", "channel-everyone", "channel-person", people, adding.people, moved(p.id) ? `${ONLY_THEM} ${STAYS}` : ONLY_THEM) : null;
  const form = h("form", { class: "channel-form" }, input, agents, whom, button("Add", () => void add(p.id), "btn primary"),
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

/** Change which agents the channel on screen holds, or who it is for. */
function editForm(p: Project, cooks: Cooks, people: People): HTMLElement | null {
  const now = editing;
  if (!now) return null;
  const channel = channelsOf(p.id).channels.find((c) => c.id === now.channel);
  const name = channel?.name ?? "this channel";
  const save = () => void setPart(p.id, now.channel, now.part, chosenOf(now.pick));
  const submit = button("Save", save, `btn primary channel-${now.part}-save`);
  submit.disabled = goingOut.has(now.channel);
  const agents = (): Item[] => [...cooks.map((c) => ({ id: c.name, label: c.label })), ...goneAgents({ agents: channel?.agents }, cooks).map((a) => ({ id: a, label: a, gone: true }))];
  const there = moved(p.id);
  const form = h("form", { class: `channel-form channel-${now.part}-form` },
    now.part === "agents"
      ? picker("channel-agents-choice", `Agents in ${name}`, "Every agent", "channel-every", "channel-agent", agents(), now.pick)
      : picker("channel-people-choice", `People in ${name}`, there && channel?.people ? null : "Everyone in the project", "channel-everyone", "channel-person", people, now.pick, there && !channel?.people ? `${ONLY_THEM} ${STAYS}` : ONLY_THEM),
    submit,
    button("Cancel", () => {
      editing = null;
      render();
    }, `btn channel-${now.part}-cancel`),
    now.error ? h("p", { class: "channel-error", role: "alert" }, now.error) : null);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    save();
  });
  return form;
}

/** Open the settings panel of `channel`, beside the chat and in front of any other side panel. Brought
 *  forward from behind one, they keep what was chosen there. */
export function openChannelSettings(project: string, channel: string) {
  const c = channelsOf(project).channels.find((x) => x.id === channel);
  if (!c) return;
  const behind = settings?.project === project && settings.channel === channel && !settingsInFront(project);
  if (!behind) settings = { project, channel, agents: pickOf(c.agents), people: pickOf(c.people), opened: { agents: c.agents ?? null, people: c.people ?? null } };
  putSettingsInFront(project);
  moveTo(project, channel);
  editing = null;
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

/** What a public and a private channel are, said beside the switch. */
export const PUBLIC_NOTE = "Everyone in the project can see this channel and read what's said here.";
export const PRIVATE_NOTE = "Only the people chosen here, and you, can see this channel. No one else is shown it.";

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
    h("p", { class: "channel-note" }, isPrivate ? (there && !channel.people ? `${PRIVATE_NOTE} ${STAYS}` : PRIVATE_NOTE) : PUBLIC_NOTE));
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
      const said = savedPeople ? `Saved who can see it, but not its agents: ${why}` : why;
      if (settings === now) now.error = said;
      else problems.set(p.id, `${channel.name}: ${said}`);
    };
    try {
      for (const part of parts) {
        const why = await setPart(p.id, now.channel, part, chosenOf(now[part]), false, true, change);
        if (why) return fail(why);
        if (part === "people") savedPeople = peopleChange;
      }
      if (settings === now) shutSettings();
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
    now.error ? h("p", { class: "channel-error", role: "alert" }, now.error) : null);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void save();
  });
  form.append(removePart(p.id, channel));
  if (goingOut.has(channel.id)) for (const b of form.querySelectorAll<HTMLButtonElement>(".channel-settings-actions button")) b.disabled = true;
  const panel = sidePanel({ name: "channel-settings", label: `${channel.name} settings`, kicker: "Channel settings", icon: channel.people ? Lock : Hash, title: channel.name, onClose: closeChannelSettings }, form);
  panel.classList.add("channel-settings-panel");
  return panel;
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
