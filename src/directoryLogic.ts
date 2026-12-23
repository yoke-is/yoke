/** The People and agents directory: who to ask and what they can do, with each agent under the
 *  person it belongs to. Built from what Yoke already knows: the host, each project room's members
 *  and their roles, and each project's agents with their recorded owner. */
import { isViewer, type AgentOwner, type Viewer } from "./ownerLogic";
import { stateWord } from "./agentLogic";

export interface DirMember {
  /** Stable sign-in identity, when the room has one. */
  id?: string | null;
  name: string;
  /** Where their photo is, when they have one. */
  photo?: string | null;
  /** The colour they chose, when they have. */
  ring?: string | null;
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
  /** Tells this person from another of the same name: their page's address in People. */
  key: string;
  /** Their account's id, when it is known. */
  id: string | null;
  name: string;
  /** Where their photo is, when a room has one for them. */
  photo: string | null;
  /** The colour they chose, when a room has one for them. */
  ring?: string | null;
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
  host: "runs the project from this Mac and approves what ships",
  owner: "invites people, sets the project's jobs and edits the Library",
  lead: "messages the agents and adds to the Library",
  collaborator: "messages the agents and adds to the Library",
  viewer: "can look, not act",
};

/** The host's line as an invited person reads it. */
const HOST_ELSEWHERE = "runs the project from their Mac and approves what ships";

/** The room as an invited person's Yoke sees it: who they are in it, and who runs it. */
export interface Joined {
  /** The viewer's member id. */
  member: string;
  /** The host's member id, once the relay has named it. */
  hostId: string | null;
  hostPhoto: string | null;
  hostRing?: string | null;
}

/** How the People page names a role: whoever runs the project on their Mac is its Owner too. */
export const roleLabel = (role: string) => (role === "host" ? "Owner" : role[0].toUpperCase() + role.slice(1));

const folded = (name: string) => name.trim().toLowerCase();

/** A person's key: the viewer, a sign-in account, or a name only (on a Mac's account when `mac`). */
export function personKey(who: { you?: boolean; id?: string | null; name: string; mac?: string | null }): string {
  if (who.you) return "you";
  if (who.id) return `id:${who.id}`;
  return `name:${JSON.stringify([folded(who.name), who.mac == null ? null : folded(who.mac)])}`;
}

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
 * and when no owner is recorded (it runs on the host's Mac). Room members supply the display name
 * and photo for their account, while the owners' records may carry an older name.
 *
 * With `joined`, the viewer is an invited person and `projects` is the one project they joined:
 * the host still comes first, not as "you", and the viewer is the member `joined.member`.
 */
export function directory(host: string, viewer: Viewer | null, projects: readonly DirProject[], joined?: Joined): Person[] {
  const people: Person[] = [];
  const add = (name: string, you: boolean, mac: string | null, id: string | null = null): Person => {
    const p = { key: personKey({ you, id, name, mac }), id, name: name.trim(), photo: null, you, mac, roles: [], agents: [] };
    people.push(p);
    return p;
  };
  const byId = new Map<string, Person>();
  const byName = new Map<string, Person | null>();
  const account = (id: string, name: string): Person => {
    let p = byId.get(id);
    if (!p) {
      p = add(name || "Unknown person", id === joined?.member, null, id);
      byId.set(id, p);
    }
    if (name) {
      const key = folded(name);
      const sameName = byName.get(key);
      byName.set(key, sameName === undefined || sameName === p ? p : null);
    }
    return p;
  };
  const withoutId = new Map<string, Person>();
  const legacy = (name: string, mac: string | null): Person => {
    const key = JSON.stringify([folded(name), mac === null ? null : folded(mac)]);
    let p = withoutId.get(key);
    if (!p) {
      p = add(name, false, mac);
      withoutId.set(key, p);
    }
    return p;
  };
  // The host: the viewer, unless the viewer joined someone else's project.
  const me = add(host.trim() || (joined ? "The project owner" : "You"), !joined, null, joined?.hostId ?? null);
  if (joined) {
    me.photo = joined.hostPhoto;
    me.ring = joined.hostRing;
    if (joined.hostId) byId.set(joined.hostId, me);
  }
  // The room's profile takes precedence over the name saved when an agent was added.
  for (const p of projects) {
    if (p.remote) continue;
    me.roles.push({ project: p.id, projectName: p.name, role: "host", can: joined ? HOST_ELSEWHERE : CAN.host });
    for (const m of p.members) {
      if (m.admitted && m.id && m.name.trim()) account(m.id, m.name).photo ??= m.photo ?? null;
    }
  }
  for (const p of projects) {
    for (const a of p.agents) {
      const o = a.owner;
      const owner = o?.name?.trim() ?? "";
      const id = o?.user_id;
      // As the agents panel decides (rowOwnerLine): by account when the owner has one; a Mac
      // account's name, or the host's name, only while nobody is signed in.
      // For an invited person: the host's account (by name until the relay names the host), no
      // owner recorded, or an owner with neither an account nor a Mac account (an older record)
      // under the host's name; a Mac account's name is its own, as above.
      const mine = joined
        ? id ? (joined.hostId ? id === joined.hostId : !!owner && folded(owner) === folded(me.name)) : !owner || (!o?.this_mac && folded(owner) === folded(me.name))
        : id ? isViewer({ name: owner, user_id: id }, viewer) : !owner || (!viewer && ((!!o?.this_mac && p.local) || folded(owner) === folded(me.name)));
      // Each Mac's account is its own: the same name on two Macs is two accounts.
      const to = mine ? me : id ? account(id, owner) : legacy(owner, p.mac);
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
  // Wait until all account names are known before placing people from old name-only records.
  for (const p of projects) {
    if (p.remote) continue;
    for (const m of p.members) {
      if (!m.admitted || !m.name.trim() || (joined?.hostId && m.id === joined.hostId)) continue;
      const role = m.role && m.role in CAN ? m.role : "collaborator";
      const who = m.id ? account(m.id, m.name) : byName.get(folded(m.name)) ?? legacy(m.name, null);
      who.photo ??= m.photo ?? null;
      who.ring ??= m.ring;
      who.roles.push({ project: p.id, projectName: p.name, role, can: CAN[role] });
    }
  }
  const [first, ...rest] = people;
  return [first, ...rest.sort((a, b) => a.name.localeCompare(b.name) || Number(a.mac !== null) - Number(b.mac !== null))];
}
