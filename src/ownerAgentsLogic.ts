// Owners' own agents, which run on their Macs, as the agents panel lists them under each person.
import { spelled } from "./spelledName";
import { mentionKey, type Mentionable } from "./thread";

/** One Owner's agent, as the host's app shares it (`SharedOwnerAgent` in src-tauri/src/room.rs). */
export interface SharedOwnerAgent {
  /** Its person's member id. */
  member: string;
  /** Its person's name; empty when the room has none for them. */
  owner: string;
  name: string;
  /** Which kind of agent it is: claude, codex, gemini, antigravity or grok. */
  runtime: string;
  /** Offered, and waiting for the host's Approve; only the host's own list has these. */
  waiting?: boolean;
}

/** One person and their agents. */
export interface OwnerAgentGroup {
  member: string;
  name: string;
  agents: SharedOwnerAgent[];
}

/** What a person with no name in the room is called, as their held messages call them. */
const NO_NAME = "Someone who joined";

/** The agents by person, people by name. Within a person, approved agents come before those
 *  waiting for Approve, each by name. */
export function ownerAgentGroups(list: readonly SharedOwnerAgent[]): OwnerAgentGroup[] {
  const groups = new Map<string, OwnerAgentGroup>();
  for (const a of list) {
    const g = groups.get(a.member) ?? { member: a.member, name: a.owner.trim() || NO_NAME, agents: [] };
    g.agents.push(a);
    groups.set(a.member, g);
  }
  const all = [...groups.values()];
  for (const g of all) g.agents.sort((x, y) => Number(!!x.waiting) - Number(!!y.waiting) || x.name.localeCompare(y.name));
  return all.sort((x, y) => x.name.localeCompare(y.name));
}

/** How an Owner's agent stands on their Mac, as their Yoke says: its node doesn't say yet
 *  whether one is working or idle. */
export type OwnerAgentLife = "running" | "ended";

/** The latest word on one agent (`Word` in src-tauri/src/owner_status.rs). `at` is when it came, in
 *  ms since the epoch. */
export interface OwnerWord {
  name: string;
  state: OwnerAgentLife;
  at: number;
}

/** One person's latest word on their own agents, as this window heard it (`Heard` in
 *  src-tauri/src/owner_status.rs): kept in memory only. */
export interface OwnerHeard {
  member: string;
  agents: OwnerWord[];
}

/** A person's word older than this says nothing any more. */
export const OWNER_SILENT_MS = 120_000;

/** The most agents one report names, as `MOST` in owner_status.rs. */
const MOST = 64;

/** The line under an Owner's agent, from its person's latest word on it in `heard`. It says the
 *  agent runs or ended, never that it is working or idle; with no word for two minutes, it says
 *  so. */
export function ownerAgentLine(a: SharedOwnerAgent, heard: readonly OwnerHeard[] = [], now = Date.now()): string {
  if (a.waiting) return "Waiting for your Approve in Share";
  const mac = `${spelled(a.owner) || NO_NAME}'s Mac`;
  const it = heard.find((h) => h.member === a.member)?.agents.find((x) => x.name.toLowerCase() === a.name.toLowerCase());
  if (!it) return `No word from ${mac} yet`;
  const age = now - it.at;
  if (age >= OWNER_SILENT_MS) return `No word from ${mac} for ${Math.floor(age / 60_000)} min`;
  return it.state === "running" ? `Running on ${mac}` : `Ended on ${mac}`;
}

/** The agents an opened report names, or null when it isn't a whole one. */
export function readOwnerReport(value: unknown): Omit<OwnerWord, "at">[] | null {
  const r = value as { v?: unknown; agents?: unknown } | null;
  if (!r || r.v !== 1 || !Array.isArray(r.agents) || r.agents.length > MOST) return null;
  const ok = r.agents.every((x) => x && typeof x.name === "string" && (x.state === "running" || x.state === "ended"));
  return ok ? r.agents.map((x) => ({ name: x.name, state: x.state })) : null;
}

/** Whether `listed` (the Owners' agents in the project) has `name` under `member`. */
const has = (listed: readonly SharedOwnerAgent[], member: string, name: string) =>
  listed.some((a) => a.member === member && !a.waiting && a.name.toLowerCase() === name.toLowerCase());

/** `before`, `member`'s latest words, with what their new report says at `at`: it adds to what they
 *  said of their other agents, which may run on another of their Macs. Only agents `listed` has
 *  under them are kept. */
export function withReport(before: readonly OwnerWord[], member: string, agents: readonly Omit<OwnerWord, "at">[], at: number, listed: readonly SharedOwnerAgent[]): OwnerWord[] {
  const said = new Set(agents.map((x) => x.name.toLowerCase()));
  return [...before.filter((x) => !said.has(x.name.toLowerCase())), ...agents.map((x) => ({ ...x, at }))].filter((x) => has(listed, member, x.name));
}

/** Each person's latest words, keeping only the agents `listed` has under that person: a report
 *  neither adds an agent nor speaks for another's. */
export function heardFrom(words: ReadonlyMap<string, readonly OwnerWord[]>, listed: readonly SharedOwnerAgent[]): OwnerHeard[] {
  const out: OwnerHeard[] = [];
  for (const [member, all] of words) {
    const agents = all.filter((x) => has(listed, member, x.name));
    if (agents.length) out.push({ member, agents });
  }
  return out.sort((x, y) => x.member.localeCompare(y.member));
}

/** An Owner's agent as an @name. A message to it goes to it alone, through its person's Mac. */
export interface OwnerAgentMention extends Mentionable {
  owned: SharedOwnerAgent;
}
export const isOwnerAgentMention = (m: Mentionable): m is OwnerAgentMention => "owned" in m;

/** Who an Owner's agent is, beside its name. */
export const whoseAgent = (a: SharedOwnerAgent): string => `${spelled(a.owner) || NO_NAME}'s agent`;

/** The @name of each agent in `list` that takes messages. Its person picked its name, so one that
 *  is `taken` (the project's own agents, its people and its groups) or that another Owner's agent
 *  has already goes by its person's name too: `finch-dana`. One with neither free has no @name. */
export function ownerAgentMentions(list: readonly SharedOwnerAgent[], taken: Iterable<string>): OwnerAgentMention[] {
  const used = new Set([...taken].map(mentionKey));
  return list.filter((a) => !a.waiting).flatMap((a) => {
    const person = a.owner.trim().split(/\s+/)[0].replace(/[^\p{L}\p{M}\p{N}]/gu, "");
    const handle = [a.name, ...(person ? [`${a.name}-${person.toLowerCase()}`] : [])].find((n) => !used.has(mentionKey(n)));
    if (!handle) return [];
    used.add(mentionKey(handle));
    return [{ handle, project: "", label: `${a.name} (${whoseAgent(a)})`, owned: a }];
  });
}

/** A message to one of this person's own agents, as this Mac holds it (`AskView` in
 *  src-tauri/src/guest/asks.rs). */
export interface AgentAsk {
  id: string;
  agent: string;
  text: string;
  /** Who wrote it. */
  name: string;
  at: number;
  /** It waits for this person's Approve; else it is under way. */
  waiting: boolean;
}

/** One of this Mac's own agents offered to a joined project, and how it stands
 *  (`OfferView` in src-tauri/src/guest.rs). */
export interface OwnerOffer {
  name: string;
  /** Which kind of agent it is: claude, codex, gemini, antigravity or grok. */
  runtime: string;
  /** False for one known only from the host's list: it takes no messages until they add it. An older
   *  Yoke doesn't say. */
  chosen?: boolean;
  state: "asking" | "waiting" | "approved" | "declined" | "refused" | "withdrawing" | "withdrawn" | "removed";
  /** Why the host's app turned it down, or a Withdraw didn't go through (`refused`). */
  error?: string;
  /** A `refused` Withdraw, not a refused offer: the host may still have the agent. */
  withdraw?: boolean;
}

/** Those in the project, or on their way, first; then the rest; each by name. */
export function sortedOffers(list: readonly OwnerOffer[]): OwnerOffer[] {
  const out = (o: OwnerOffer) => Number(!(["asking", "waiting", "approved", "withdrawing"].includes(o.state) || (o.state === "refused" && o.withdraw)));
  return [...list].sort((x, y) => out(x) - out(y) || x.name.localeCompare(y.name));
}

/** In the project, or on its way, by the host's list alone. */
const unclaimed = (o: OwnerOffer) => o.chosen === false && (o.state === "approved" || o.state === "waiting");

/** The line under one of the person's own offered agents: where it stands with the project. */
export function offerLine(o: OwnerOffer): string {
  if (o.state === "approved" && unclaimed(o)) return "In this project, but it can't take messages until you add it from this Mac.";
  switch (o.state) {
    case "asking": return "Offering it to the owner…";
    case "waiting": return "Waiting for the owner's Approve";
    case "approved": return "In this project. Yoke can't see what it's doing yet.";
    case "declined": return "The owner declined it";
    case "refused": return o.error?.trim() || "The owner's Yoke didn't take it";
    case "withdrawing": return "Withdrawing it: waiting for the owner's Yoke to take it out";
    case "withdrawn": return "You withdrew it from this project";
    case "removed": return "The owner removed it from this project";
  }
}

/** What the person can do with it: take it out while it's in or on its way, offer it again
 *  once it's out. Neither while a Withdraw waits for the host. A refused Withdraw leaves it in,
 *  so Withdraw tries again; a refused offer can be offered again, or withdrawn. One this Mac
 *  hasn't added can be added. */
export function offerActions(o: OwnerOffer): { add: boolean; withdraw: boolean; offerAgain: boolean } {
  const refusedWithdraw = o.state === "refused" && !!o.withdraw;
  return {
    add: unclaimed(o),
    withdraw: ["asking", "waiting", "approved", "refused"].includes(o.state),
    offerAgain: ["declined", "withdrawn", "removed"].includes(o.state) || (o.state === "refused" && !refusedWithdraw),
  };
}

/** What the host is asked before removing an Owner's agent. The host can't add it back: it runs
 *  on its person's Mac, and only they can offer it again. */
export function removeOwnerAgentQuestion(a: SharedOwnerAgent, project: string): { title: string; detail: string; yes: string } {
  const who = spelled(a.owner);
  const where = who ? `${a.name} runs on ${who}'s Mac. Only ${who} can` : `${a.name} runs on the Mac of the person who offered it. Only they can`;
  return { title: `Remove ${a.name} from ${project}?`, detail: `${where} bring it back to this project. You can't add it again yourself.`, yes: "Remove" };
}
