// The chat's Channels panel: General, which every project starts with, the channels the host
// added, and + to add one. An invited person has the ones they can read, as the host's app shares
// them (`state.joined.channels`), and can't change them.
import { call, render, state, type GuestView } from "../app";
import { button, h } from "../dom";
import { refusedWhilePreparing, type Project, type UiError } from "../logic";
import { GENERAL, ONLY_GENERAL, channelAgentsLine, channelGoneLine, channelOf, channelOldLine, channelPeopleLine, cleanChannelName, goneAgents, guestChannels, inChannel, readChannels, waitingByChannel, type Channel, type ChannelsView } from "../channelsLogic";
import { isGuestIn } from "../role";
import { dmLists, dmName, dmOpen, openDm } from "../dm";
import { dmRows } from "../dmLogic";

const views = new Map<string, ChannelsView>();
const chosen = new Map<string, string>();
/** Each channel's name as last read, by project, so one that is gone can still be named. */
const names = new Map<string, Map<string, string>>();
/** The channels what a project's message box holds was written in: noted as each piece is written,
 *  said or attached, never worked out later from the channel on screen. */
const written = new Map<string, string[]>();
/** Told before the chat shows another channel, or the person says where their words go: a send
 *  asked for but not started stops, so only a new press sends. */
let leaving: (project: string) => void = () => {};
export const onLeaving = (f: (project: string) => void) => void (leaving = f);
const loading = new Set<string>();
/** When each project's channels were last asked for, so a failed read is tried again at most every half minute. */
const asked = new Map<string, number>();
const RETRY_MS = 30_000;
/** The channel the host added last in each project, which Undo removes while nothing was sent in it. */
const added = new Map<string, string>();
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
let editing: { project: string; channel: string; part: Part; pick: Pick; error?: string } | null = null;
/** Each project's last change of a channel's agents or people, which Undo sets back. */
const changed = new Map<string, { channel: string; part: Part; before: string[] | null }>();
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
}

/** Keep the host's channels as just read. */
function take(project: string, view: ChannelsView | null) {
  if (!view) return;
  views.set(project, view);
  noteNames(project, view);
}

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

async function loadChannels(project: string) {
  loading.add(project);
  asked.set(project, Date.now());
  try {
    take(project, readChannels(await call<unknown>("channels_list", { id: project })));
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

/** The channel the message box's words are for, when Send has to wait for the person to choose
 *  where they go: that channel is gone, or the chat moved to another without them choosing it. */
export function waitingWords(project: string): { channel: string; gone: boolean } | null {
  const now = currentChannel(project);
  const all = written.get(project) ?? [];
  const channel = all.find((c) => channelGone(project, c)) ?? all.find((c) => c !== now) ?? now;
  const gone = channelGone(project, channel);
  return gone || channel !== now ? { channel, gone } : null;
}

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
}

/** Asks where words written for `was` go, with a button for each channel; `pick` gets the answer. */
export function whereLine(project: string, was: { channel: string; gone: boolean }, words: boolean, pick: (channel: string) => void): HTMLElement {
  const name = channelName(project, was.channel);
  const said = was.gone
    ? `${name} is gone, or you’re not in it any more. ${words ? "Your message is still here and hasn’t been sent. Choose where it goes:" : "Choose another channel:"}`
    : `You wrote this message for ${name}. Choose where it goes:`;
  const channels = (known(project) ?? ONLY_GENERAL).channels;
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
export function channelTurns<T extends { id: string; posted?: boolean }>(project: string, turns: readonly T[]): T[] {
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

/** Whether channel `id`, as last read, is for chosen people: what is said there is theirs alone. */
export function forChosenPeople(project: string, id: string): boolean {
  return !!views.get(project)?.channels.find((c) => c.id === id)?.people;
}

/** Record where a message just sent went, so the chat shows it there before the next read. */
export function placeSent(project: string, message: string, channel: string) {
  if (channel === GENERAL) return;
  if (isGuestIn(project)) {
    steered.set(project, { ...steered.get(project), [message]: channel });
    return;
  }
  const view = views.get(project);
  if (view) views.set(project, { ...view, placed: { ...view.placed, [message]: channel } });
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
  // The Agents or People form is for the channel that was on screen.
  if (editing?.project === project && editing.channel !== channel) editing = null;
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
    take(project, readChannels(r.view));
    added.set(project, r.channel.id);
    moveTo(project, r.channel.id);
    adding = null;
  } catch (e) {
    adding = { ...form, error: (e as UiError | null)?.message ?? "Couldn't add the channel." };
  }
  render();
}

async function undo(project: string, channel: string) {
  problems.delete(project);
  try {
    take(project, readChannels(await call<unknown>("channel_remove", { id: project, channel })));
    added.delete(project);
    if (currentChannel(project) === channel) moveTo(project, GENERAL);
  } catch (e) {
    problems.set(project, (e as UiError | null)?.message ?? "Couldn't remove the channel.");
  }
  render();
}

/** Make `channel` hold the agents, or be for the people, in `list` (every one when null). `undoing`
 *  sets back the last change, which then has no Undo of its own. */
async function setPart(project: string, channel: string, part: Part, list: string[] | null, undoing = false) {
  problems.delete(project);
  const now = views.get(project)?.channels.find((c) => c.id === channel)?.[part] ?? null;
  const same = (a: readonly string[] | null, b: readonly string[] | null) => (a === null || b === null ? a === b : a.length === b.length && a.every((x) => b.includes(x)));
  // Nothing to change: no log line, and the last real change keeps its Undo.
  if (!undoing && same(now, list)) {
    editing = null;
    render();
    return;
  }
  try {
    const r = await call<{ view: unknown; before?: string[] | null }>(part === "agents" ? "channel_agents" : "channel_people", { id: project, channel, ...(list ? { [part]: list } : {}) });
    take(project, readChannels(r.view));
    if (undoing) changed.delete(project);
    else changed.set(project, { channel, part, before: r.before ?? null });
    editing = null;
  } catch (e) {
    const why = (e as UiError | null)?.message ?? (part === "agents" ? "Couldn't change the channel's agents." : "Couldn't change who the channel is for.");
    if (editing && !undoing) editing = { ...editing, error: why };
    else problems.set(project, why);
  }
  render();
}

/** The panel, left of the thread. `turns` and `waiting` (ids of messages waiting on the person)
 *  mark each channel that holds one, so none of them is out of sight; `mentioned` (ids of
 *  messages that @-mention the person, not opened yet) gives each such channel a blue count. `cooks`
 *  are the agents a channel can hold, and `people` those admitted to the project's room, whom it
 *  can be for. An invited person only reads it: adding a channel and changing one are the host's. */
export function channelsPanel(p: Project, turns: readonly { id: string; posted?: boolean }[], waiting: ReadonlySet<string>, cooks: Cooks = [], people: People = [], mentioned: ReadonlySet<string> = new Set()): HTMLElement {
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
  const rows = view.channels.map((c) => {
    const n = c.id === current ? 0 : counts.get(c.id) ?? 0;
    // The open channel's own mentions are marked on the chat's rail instead.
    const m = c.id === current ? 0 : mentions.get(c.id) ?? 0;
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
    const undoable = added.get(p.id) === c.id && !used.has(c.id);
    const last = changed.get(p.id);
    const edit = (part: Part, label: string, some: boolean) => !invited && c.id === current && c.id !== GENERAL && some && editing?.project !== p.id ? button(label, () => {
      editing = { project: p.id, channel: c.id, part, pick: pickOf(c[part]) };
      if (adding?.project === p.id) adding = null;
      render();
    }, `link channel-${part}-edit`) : null;
    const actions = [
      undoable ? button("Undo", () => void undo(p.id, c.id), "link channel-undo") : null,
      last?.channel === c.id ? button("Undo change", () => void setPart(p.id, c.id, last.part, last.before, true), `link channel-${last.part}-undo`) : null,
      edit("agents", "Agents", roster && (cooks.length > 0 || !!c.agents)),
      edit("people", "People", people.length > 0),
    ].filter((x) => x !== null);
    // Under the row, so they never squeeze its name.
    const old = channelOldLine(c, people);
    const gone = roster ? channelGoneLine(c, cooks) : null;
    return h("li", {}, row, gone ? h("p", { class: "channel-note channel-gone" }, gone) : null, old ? h("p", { class: "channel-note channel-old" }, old) : null, actions.length ? h("div", { class: "channel-row-actions" }, ...actions) : null);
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
  );
}

/** This project's direct-message conversations, above its channels; each opens beside the chat. */
function dmSection(project: string): HTMLElement | null {
  const rows = dmRows(dmLists.get(project), dmOpen(project));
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
function picker(cls: string, legend: string, everyLabel: string, everyClass: string, each: string, items: readonly Item[], pick: Pick, note?: string): HTMLElement {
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
  return h("fieldset", { class: cls }, h("legend", {}, legend), h("label", { class: "channel-pick" }, every, everyLabel), ...picks,
    note ? h("p", { class: "channel-note" }, note) : null,
    old ? h("p", { class: "channel-note channel-old" }, OLD_YOKE) : null);
}

/** Said beside every choice of people: the room seals such a channel for its people alone. */
const ONLY_THEM = "From now on, only you and the people chosen can read what's said here.";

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
  const whom = adding && people.length ? picker("channel-people-choice", "People in it", "Everyone in the project", "channel-everyone", "channel-person", people, adding.people, ONLY_THEM) : null;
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
  const agents = (): Item[] => [...cooks.map((c) => ({ id: c.name, label: c.label })), ...goneAgents({ agents: channel?.agents }, cooks).map((a) => ({ id: a, label: a, gone: true }))];
  const form = h("form", { class: `channel-form channel-${now.part}-form` },
    now.part === "agents"
      ? picker("channel-agents-choice", `Agents in ${name}`, "Every agent", "channel-every", "channel-agent", agents(), now.pick)
      : picker("channel-people-choice", `People in ${name}`, "Everyone in the project", "channel-everyone", "channel-person", people, now.pick, ONLY_THEM),
    button("Save", save, `btn primary channel-${now.part}-save`),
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
