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

/** What the host is asked before removing an Owner's agent. The host can't add it back: it runs
 *  on its person's Mac, and only they can offer it again. */
export function removeOwnerAgentQuestion(a: SharedOwnerAgent, project: string): { title: string; detail: string; yes: string } {
  const who = a.owner.trim();
  const where = who ? `${a.name} runs on ${who}'s Mac. Only ${who} can` : `${a.name} runs on the Mac of the person who offered it. Only they can`;
  return { title: `Remove ${a.name} from ${project}?`, detail: `${where} bring it back to this project. You can't add it again yourself.`, yes: "Remove" };
}
