import { spelled } from "./spelledName";
/** Channels in a project's chat: which messages each one shows. Kept by `src-tauri/src/channels.rs`. */

/** The channel every project starts with. */
export const GENERAL = "general";

export interface Channel {
  id: string;
  name: string;
  at: number;
  /** The agents it holds, by kitchen name; absent for every agent. */
  agents?: string[];
  /** The room members it is for, by member id; absent for everyone in the project. */
  people?: string[];
  /** Of a public channel, the room members who joined it, by member id; absent when everyone in the
   *  project is in it. An invited person is told only of themselves. */
  joined?: string[];
}

/** What `channels_list` answers: General first, then the added channels, and where each placed message is. */
export interface ChannelsView {
  channels: Channel[];
  placed: Record<string, string>;
  /** The project moved to its server, where a private channel can't be opened to everyone again. */
  moved?: boolean;
  /** Message id → since when what comes for it is the host's alone (ms): who it was for isn't known. */
  host_only?: Record<string, number>;
  /** The names the host gave threads, by the message each hangs from. */
  threads?: Record<string, string>;
  /** The channels with earlier messages Yoke can't tell the people of, on the host's Mac. */
  unsure?: string[];
}

/** A project before its channels are read: General alone. */
export const ONLY_GENERAL: ChannelsView = { channels: [{ id: GENERAL, name: "General", at: 0 }], placed: {} };

/** `channels_list`'s answer, or null when it isn't one. */
export function readChannels(x: unknown): ChannelsView | null {
  const v = x as Partial<ChannelsView> | null;
  if (!v || !Array.isArray(v.channels) || typeof v.placed !== "object" || v.placed === null || Array.isArray(v.placed)) return null;
  const seen = new Set<string>();
  const channels = v.channels
    .filter((c): c is Channel => !!c && typeof c.id === "string" && typeof c.name === "string" && !seen.has(c.id) && !!seen.add(c.id))
    .map(({ agents, people, joined, ...c }) => ({
      ...c,
      ...(Array.isArray(agents) ? { agents: agents.filter((a): a is string => typeof a === "string") } : {}),
      ...(Array.isArray(people) ? { people: people.filter((a): a is string => typeof a === "string") } : {}),
      ...(Array.isArray(joined) ? { joined: joined.filter((a): a is string => typeof a === "string") } : {}),
    }));
  if (!channels.some((c) => c.id === GENERAL)) return null;
  const words = (map: object) => Object.fromEntries(Object.entries(map).filter((e): e is [string, string] => typeof e[1] === "string"));
  const threads = words(typeof v.threads === "object" && v.threads ? v.threads : {});
  const hosts = Object.entries(v.host_only ?? {}).filter((e): e is [string, number] => typeof e[1] === "number");
  return { channels, placed: words(v.placed), ...(v.moved === true ? { moved: true } : {}), ...(hosts.length ? { host_only: Object.fromEntries(hosts) } : {}), ...(Object.keys(threads).length ? { threads } : {}), ...(Array.isArray(v.unsure) ? { unsure: v.unsure } : {}) };
}

/** Why the host alone sees an answer to `message` that came at `at`; null when others may see it too. */
export function hostOnlyLine(view: ChannelsView, message: string, at: number): string | null {
  const since = view.host_only?.[message];
  return since !== undefined && at >= since ? "Only you can see this answer: an older Yoke didn't keep who its message was for." : null;
}

/** The channel a message is in: the one it was sent or posted in, or General when the file doesn't
 *  place it; a reply goes with the message it answers. */
export function channelOf(t: { id: string }, view: ChannelsView): string {
  const placed = view.placed[t.id];
  return placed && view.channels.some((c) => c.id === placed) ? placed : GENERAL;
}

/** The messages `channel` shows, in thread order. */
export function inChannel<T extends { id: string }>(turns: readonly T[], view: ChannelsView, channel: string): T[] {
  return turns.filter((t) => channelOf(t, view) === channel);
}

/** How a message names a channel: `#` and its name as one word, "#Design-review". */
export function channelTag(name: string): string {
  return `#${name.trim().replace(/\s+/g, "-")}`;
}

/** `text` cut into plain runs and names of `channels`, in order; `channel` is the named one's id.
 *  A longer name wins, so "#design-review" isn't read as "#design"; a name two channels share
 *  stays text, since it can't say which. */
export function splitChannelTags(text: string, channels: readonly Channel[]): { text: string; channel?: string }[] {
  const ids = new Map<string, string | null>();
  for (const c of channels) {
    const key = channelTag(c.name).toLowerCase();
    ids.set(key, ids.has(key) ? null : c.id);
  }
  const names = [...ids.keys()].sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const out: { text: string; channel?: string }[] = [];
  let last = 0;
  if (names.length) for (const m of text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_#&/-])(?:${names.join("|")})(?![\\p{L}\\p{N}_]|-[\\p{L}\\p{N}_])`, "giu"))) {
    const channel = ids.get(m[0].toLowerCase());
    if (!channel) continue;
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[0], channel });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** How many of `keys` (messages waiting on the person) each channel holds, so a channel not on
 *  screen still says it has one. */
export function waitingByChannel(turns: readonly { id: string }[], view: ChannelsView, keys: ReadonlySet<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of turns) {
    if (!keys.has(t.id)) continue;
    const c = channelOf(t, view);
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  return counts;
}

/** What a channel row says of who it holds: nothing for every agent, else the agents by the names
 *  Yoke shows (`label`), their kitchen names for ones no longer listed. */
export function channelAgentsLine(c: Channel, cooks: readonly { name: string; label: string }[]): string {
  if (!c.agents) return "";
  return c.agents.map((a) => cooks.find((k) => k.name === a)?.label ?? a).join(", ");
}

/** The agent a message naming no one goes to in a channel holding only `agents`: `answered`, whose
 *  question it answers, when the channel holds it, else the first one still in the project.
 *  Undefined when none is, so the send is refused with the reason. */
export function channelAgent<T extends { name: string }>(agents: readonly string[], cooks: readonly T[], answered?: string): T | undefined {
  const here = agents.flatMap((name) => cooks.find((k) => k.name === name) ?? []);
  return here.find((k) => k.name === answered) ?? here[0];
}

/** Who a channel row says it is for: nothing for everyone in the project, else the host and the
 *  people chosen, short ("+2", or "only you") and in full by name ("you, Bo and Cy"). Someone no longer in
 *  the room is counted, as "someone who left". */
export function channelPeopleLine(c: Channel, people: readonly { id: string; label: string }[]): { short: string; full: string } | null {
  if (!c.people) return null;
  const names = c.people.map((id) => people.find((p) => p.id === id)?.label ?? "someone who left");
  const all = ["you", ...names];
  const full = all.length < 2 ? all[0] : `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`;
  return { short: names.length ? `+${names.length}` : "only you", full };
}

/** Whether the member `me` joined public channel `c`; null for one no one joins or leaves: a private
 *  one, or one everyone in the project is in. */
export function joinedIn(c: Channel, me: string): boolean | null {
  return c.people || !c.joined ? null : c.joined.includes(me);
}

/** An invited person's channels as the panel draws them, or null when the host hasn't shared any.
 *  A private one is for the host and its other people, as its row says "+2"; `people`
 *  names them. A message still on its way is in the channel it was sent in. */
export function guestChannels(
  v: { member: string; host?: { name: string } | null; outbox: readonly { id: string; channel?: string }[]; channels?: (ChannelsView & { names: Record<string, string> }) | null },
): { view: ChannelsView; people: { id: string; label: string }[] } | null {
  const view = readChannels(v.channels);
  if (!view) return null;
  const channels = view.channels.map((c) => (c.people ? { ...c, people: [HOST_HERE, ...c.people.filter((id) => id !== v.member)] } : c));
  const placed = { ...view.placed };
  for (const m of v.outbox) if (m.channel) placed[m.id] = m.channel;
  const people = Object.entries(v.channels?.names ?? {}).map(([id, name]) => ({ id, label: spelled(name) }));
  return { view: { ...view, channels, placed }, people: [{ id: HOST_HERE, label: spelled(v.host?.name ?? "") || "the owner" }, ...people] };
}
/** The host among a channel's people, whom its own list leaves out. */
export const HOST_HERE = "host";

/** Who of a private channel's people can't read it, as a sentence; null when all can. */
export function channelOldLine(c: Partial<Channel>, people: readonly { id: string; label: string; old?: boolean }[]): string | null {
  const names = people.filter((p) => p.old && c.people?.includes(p.id)).map((p) => p.label);
  if (!names.length) return null;
  const who = names.length < 2 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${who} can't read this until they open this project in the newest Yoke for Mac.`;
}

/** The agents `c` holds that aren't among the project's `cooks` any more. */
export function goneAgents(c: Pick<Channel, "agents">, cooks: readonly { name: string }[]): string[] {
  return (c.agents ?? []).filter((a) => !cooks.some((k) => k.name === a));
}

/** The agents a channel holds that have left the project, as a sentence; null when none has. */
export function channelGoneLine(c: Channel, cooks: readonly { name: string }[]): string | null {
  const gone = goneAgents(c, cooks);
  if (!gone.length) return null;
  return gone.length < 2 ? `${gone[0]} isn't in this project any more.` : `${gone.slice(0, -1).join(", ")} and ${gone[gone.length - 1]} aren't in this project any more.`;
}

/** A name as `channels.rs` keeps it: its words, single-spaced, with no leading `#`. */
export function cleanChannelName(name: string): string {
  return name.trim().replace(/^#+/, "").split(/\s+/).filter(Boolean).join(" ");
}
