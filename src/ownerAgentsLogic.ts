// Owners' own agents, which run on their Macs, as the agents panel lists them under each person.
import { countMarks, type MarkCounts } from "./agentCountsLogic";
import { arciLabeller } from "./arciPeople";
import { spelled } from "./spelledName";
import { mentionKey, type Mentionable } from "./thread";

/** One Owner's agent, as the host's app shares it (`SharedOwnerAgent` in src-tauri/src/room.rs). */
export interface SharedOwnerAgent {
  /** Project-scoped device identity; never the Mac's hardware id. Absent on older clients. */
  mac?: { id: string; name: string };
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
  /** Whose agents these are. Two people of one name are told apart by the end of their id, as in
   *  the Accountable picker. */
  heading: string;
  agents: SharedOwnerAgent[];
}

/** What a person with no name in the room is called, as their held messages call them. */
const NO_NAME = "Someone who joined";

/** The agents by person, people by name. Within a person, approved agents come before those
 *  waiting for Approve, each by name. */
export function ownerAgentGroups(list: readonly SharedOwnerAgent[]): OwnerAgentGroup[] {
  const groups = new Map<string, OwnerAgentGroup>();
  for (const a of list) {
    const g = groups.get(a.member) ?? { member: a.member, name: a.owner.trim() || NO_NAME, heading: "", agents: [] };
    g.agents.push(a);
    groups.set(a.member, g);
  }
  const all = [...groups.values()];
  const people = all.map((g) => ({ id: g.member, name: g.name }));
  const label = arciLabeller(people, () => undefined);
  all.forEach((g, i) => {
    g.agents.sort((x, y) => Number(!!x.waiting) - Number(!!y.waiting) || x.name.localeCompare(y.name));
    const name = spelled(g.name);
    const apart = label(people[i]).slice(name.length);
    g.heading = `${g.name === NO_NAME ? "Agents of someone who joined" : `${name}'s agents`}${apart}`;
  });
  return all.sort((x, y) => x.name.localeCompare(y.name));
}

/** The counts over `list`: every agent in the project, so not one waiting for Approve. Its person's
 *  Yoke doesn't say yet what it is doing, so each counts as unknown, never as idle. */
export function ownerAgentCounts(list: readonly SharedOwnerAgent[]): MarkCounts {
  return { ...countMarks([]), unknown: list.filter((a) => !a.waiting).length };
}

/** The line under an Owner's agent. Its person's Yoke doesn't say yet what it is doing, so the
 *  line never claims it is working or idle. */
export function ownerAgentLine(a: SharedOwnerAgent): string {
  if (a.waiting) return "Waiting for your Approve in Share";
  return `On ${spelled(a.owner) || NO_NAME}'s Mac. Yoke can't see what it's doing yet.`;
}

/** An Owner's agent as an @name. A message to it goes to it alone, through its person's Mac. */
export interface OwnerAgentMention extends Mentionable {
  owned: SharedOwnerAgent;
}
export const isOwnerAgentMention = (m: Mentionable): m is OwnerAgentMention => "owned" in m;

/** Who an Owner's agent is, beside its name. */
export const whoseAgent = (a: SharedOwnerAgent): string => `${spelled(a.owner) || NO_NAME}'s agent`;

/** Whether `from` is how the thread names an Owner's agent called `alias`: "finch (Dana's agent)",
 *  as `say` in src-tauri/src/room/owner_asks.rs writes it. A Plow chat's line is stored the same
 *  way, and nothing else tells the two apart. */
export const fromOwnerAgent = (from: string | undefined, alias: string): boolean => !!from?.startsWith(`${alias} (`) && from.endsWith("'s agent)");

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
  mac?: { id: string; name: string };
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
