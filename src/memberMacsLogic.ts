// Everyone's Macs in a shared project, as the agents panel lists them under each person (the Rust
// `member_macs`): each Mac's name, how many agents it has in each state, and what it is for.
import { countMarks, type MarkCounts } from "./agentCountsLogic";

/** One Mac and whose it is. */
export interface SharedMac {
  /** Its person's member id; absent for the host's. */
  member?: string;
  /** Its person's name; absent for the host's. */
  owner?: string;
  name: string;
  /** How many of its agents are in each state; absent while that isn't known. */
  agents?: { working: number; idle: number; blocked: number; other: number };
  /** What it does for the project: `ci`. */
  role?: string;
  /** Its person listed it by name: Yoke has no connection to it. */
  by_hand?: boolean;
  /** The project's own agents run on it. */
  here?: boolean;
}

/** One person's Macs. */
export interface MemberMacs {
  member: string;
  name: string;
  macs: SharedMac[];
}

/** What a person with no name in the room is called. */
const NO_NAME = "Someone who joined";

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The invited people's Macs by person, people in the order the host lists them, without `except`'s,
 *  the viewer's own member id. */
export function macsByMember(all: readonly SharedMac[], except?: string): MemberMacs[] {
  const by = new Map<string, MemberMacs>();
  for (const m of all) {
    if (!m.member || m.member === except) continue;
    const g = by.get(m.member) ?? { member: m.member, name: m.owner?.trim() || NO_NAME, macs: [] };
    g.macs.push(m);
    by.set(m.member, g);
  }
  return [...by.values()];
}

/** The host's Macs that need a row of their own: not the one the project's agents are listed under,
 *  nor one of the `shown`, which have rows already. */
export function otherHostMacs(all: readonly SharedMac[], shown: readonly string[] = []): SharedMac[] {
  return all.filter((m) => !m.member && !m.here && !shown.some((n) => same(n, m.name)));
}

/** What the host's Mac called `name` is for. */
export const roleOf = (all: readonly SharedMac[], name: string): string | undefined =>
  all.find((m) => !m.member && same(m.name, name))?.role;

/** A Mac's counts in the panel's colours. An agent held or paused there waits on its own person, so
 *  nobody else is told it needs them. */
export function sharedCounts(m: SharedMac): MarkCounts {
  const a = m.agents;
  return { green: a?.working ?? 0, gray: a?.idle ?? 0, amber: (a?.blocked ?? 0) + (a?.other ?? 0), red: 0, stopped: 0 };
}

/** The agents on the project's own Mac `m` that aren't among `project`'s, which are counted live: `m`'s
 *  count is a few minutes old, so an agent that changed state since is never counted below zero. */
export function otherAgentsOn(m: SharedMac | undefined, project: MarkCounts): MarkCounts {
  if (!m?.agents) return countMarks([]);
  const all = sharedCounts(m);
  // A shared count has no red: an agent that needs its person is among those waiting.
  return { green: Math.max(0, all.green - project.green), gray: Math.max(0, all.gray - project.gray), amber: Math.max(0, all.amber - project.amber - project.red), red: 0, stopped: 0 };
}

/** What a Mac's row says where its counts would be, when it has none to show. */
export function noCounts(m: SharedMac): string | null {
  if (m.agents) return Object.values(m.agents).some((n) => n > 0) ? null : "No agents";
  // A Mac listed for what it does says that instead.
  if (m.by_hand) return m.role ? null : "Yoke can't see its agents";
  return "Agents unknown";
}

/** A Mac's role in words, and what its tooltip says. */
export function roleWords(role: string | undefined): { label: string; title: string } | null {
  return role === "ci" ? { label: "Runs CI", title: "This Mac runs the project's CI: the automatic checks on each change" } : null;
}
