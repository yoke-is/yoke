/** The People and agents directory: who to ask and what they can do, with each agent under the
 *  person it belongs to. Built from what Yoke already knows: the host, each project room's members
 *  and their roles, and each project's agents with their recorded owner. */
import type { AgentOwner } from "./ownerLogic";
import { stateWord } from "./agentLogic";

export interface DirMember {
  name: string;
  /** Where their photo is, when they have one. */
  photo?: string | null;
  admitted: boolean;
  /** owner, collaborator or viewer; a room saved before roles reads as collaborator. */
  role?: string;
}

export interface DirAgent {
  /** Its runtime name, which the agents panel keys its rows by. */
  name: string;
  /** As the agents panel shows it (the Concierge by its project's name for it); else `name`. */
  shown?: string;
  role: string;
  state: string;
  active?: string | null;
  model?: string | null;
  blocked?: unknown;
  paused?: string | null;
  owner?: AgentOwner | null;
  /** The task it's on, in words, when known; never a bare ticket id. */
  on?: string | null;
}

export interface DirProject {
  id: string;
  name: string;
  members: readonly DirMember[];
  agents: readonly DirAgent[];
  /** Its agents run on this Mac. */
  local: boolean;
  /** Another Mac's agents, listed as a project: no room of the host's, so no role there. */
  remote: boolean;
  /** The Mac its agents run on: "this Mac", or the other Mac's host name. */
  mac: string;
}

export interface PersonAgent {
  /** The runtime name, to open its row by. */
  key: string;
  name: string;
  project: string;
  projectName: string;
  /** What it does: its role ("eng", "reviewer"), or Concierge. */
  does: string;
  model: string | null;
  /** What it's doing in a word: Free only when idle; paused when its runtime stopped taking turns. */
  status: string;
  /** What it's on, when working. */
  on: string | null;
}

export interface Person {
  name: string;
  /** Where their photo is, when a room has one for them. */
  photo: string | null;
  you: boolean;
  /** A Mac's account, not a person signed in to Yoke: who added those agents before anyone signed
   *  in. Names that Mac ("this Mac", or the remote's name); null for a person. */
  mac: string | null;
  /** Where they are and what they may do there, one line per project. */
  roles: { project: string; projectName: string; role: string; can: string }[];
  agents: PersonAgent[];
}

/** What each room role may do, in the words the Share dialog uses. */
export const CAN: Record<string, string> = {
  host: "runs the project and its agents on this Mac, and approves what ships",
  owner: "invites people, steers agents and edits the Library",
  collaborator: "messages the agents and adds to the Library",
  viewer: "can look, not act",
};

/** How the People page names a role: whoever runs the project on their Mac is its Owner too. */
export const roleLabel = (role: string) => (role === "host" ? "Owner" : role[0].toUpperCase() + role.slice(1));

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** What an agent is doing in a word, as the agents panel says it; idle reads as free. */
function status(a: DirAgent): string {
  if (a.paused) return "paused";
  const word = stateWord(a);
  return word === "idle" ? "free" : word;
}

/**
 * Everyone in the host's projects, the host first, then by name; each with their roles and their
 * agents. An agent belongs to its recorded owner; it is the host's when that owner is the signed-in
 * host (`viewer`, their sign-in id), this Mac's own account on a local agent, or the host by name,
 * and when no owner is recorded (it runs on the host's Mac). An owner in none of the rooms still
 * gets an entry, so no agent is lost.
 */
export function directory(host: string, viewer: string | null, projects: readonly DirProject[]): Person[] {
  const people: Person[] = [];
  // The host's entry is theirs alone, and a Mac account's never merges with a person's: someone
  // else by the same name gets an entry of their own.
  const person = (name: string, you = false, mac: string | null = null): Person => {
    let p = people.find((q) => q.you === you && (q.mac === null || mac === null ? q.mac === mac : same(q.mac, mac)) && same(q.name, name));
    if (!p) people.push((p = { name: name.trim(), photo: null, you, mac, roles: [], agents: [] }));
    return p;
  };
  const me = person(host.trim() || "You", true);
  for (const p of projects) {
    if (p.remote) continue;
    me.roles.push({ project: p.id, projectName: p.name, role: "host", can: CAN.host });
    // Members are guests: the host is never one, so a member with the host's name is someone else.
    for (const m of p.members) {
      if (!m.admitted || !m.name.trim()) continue;
      const role = m.role && m.role in CAN ? m.role : "collaborator";
      const who = person(m.name);
      who.photo ??= m.photo ?? null;
      who.roles.push({ project: p.id, projectName: p.name, role, can: CAN[role] });
    }
  }
  for (const p of projects) {
    for (const a of p.agents) {
      const o = a.owner;
      const owner = o?.name?.trim();
      // As the agents panel decides (rowOwnerLine): by sign-in id when the owner has one; a Mac
      // account's name, or the host's name, only while nobody is signed in.
      const mine = !owner || (o?.user_id ? o.user_id === viewer : !viewer && ((!!o?.this_mac && p.local) || same(owner, me.name)));
      // Each Mac's account is its own: the same name on two Macs is two accounts.
      const to = mine ? me : person(owner!, false, o?.user_id ? null : p.mac);
      const now = status(a);
      to.agents.push({
        key: a.name,
        name: a.shown ?? a.name,
        project: p.id,
        projectName: p.name,
        does: a.role === "sous" ? "Concierge" : a.role,
        model: a.model ?? null,
        status: now,
        on: now === "working" ? a.on ?? null : null,
      });
    }
  }
  const [first, ...rest] = people;
  return [first, ...rest.sort((a, b) => a.name.localeCompare(b.name))];
}
