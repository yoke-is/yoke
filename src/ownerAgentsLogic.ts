// Owners' own agents, which run on their Macs, as the agents panel lists them under each person.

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

/** The line under an Owner's agent. Its person's Yoke doesn't say yet what it is doing, so the
 *  line never claims it is working or idle. */
export function ownerAgentLine(a: SharedOwnerAgent): string {
  if (a.waiting) return "Waiting for your Approve in Share";
  return `On ${a.owner.trim() || NO_NAME}'s Mac. Yoke can't see what it's doing yet.`;
}

/** One of this Mac's own agents offered to a joined project, and how it stands
 *  (`OfferView` in src-tauri/src/guest.rs). */
export interface OwnerOffer {
  name: string;
  /** Which kind of agent it is: claude, codex, gemini, antigravity or grok. */
  runtime: string;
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

/** The line under one of the person's own offered agents: where it stands with the project. */
export function offerLine(o: OwnerOffer): string {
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
 *  so Withdraw tries again; a refused offer can be offered again, or withdrawn. */
export function offerActions(o: OwnerOffer): { withdraw: boolean; offerAgain: boolean } {
  const refusedWithdraw = o.state === "refused" && !!o.withdraw;
  return {
    withdraw: ["asking", "waiting", "approved", "refused"].includes(o.state),
    offerAgain: ["declined", "withdrawn", "removed"].includes(o.state) || (o.state === "refused" && !refusedWithdraw),
  };
}

/** What the host is asked before removing an Owner's agent. The host can't add it back: it runs
 *  on its person's Mac, and only they can offer it again. */
export function removeOwnerAgentQuestion(a: SharedOwnerAgent, project: string): { title: string; detail: string; yes: string } {
  const who = a.owner.trim();
  const where = who ? `${a.name} runs on ${who}'s Mac. Only ${who} can` : `${a.name} runs on the Mac of the person who offered it. Only they can`;
  return { title: `Remove ${a.name} from ${project}?`, detail: `${where} bring it back to this project. You can't add it again yourself.`, yes: "Remove" };
}
