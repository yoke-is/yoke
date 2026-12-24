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
  admitted: boolean;
  /** In a joined project, the tag their agents carry as `whose` (`owner_tag` in src-tauri/src/seal.rs). */
  owner_tag?: string;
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
  name: string;
  /** Where their photo is, when a room has one for them. */
  photo: string | null;
  you: boolean;
  /** A Mac's account, not a person signed in to Yoke: who added those agents before anyone signed
   *  in. Names that Mac ("this Mac", or the remote's name); null for a person. */
  mac: string | null;
  /** Known to a guest only as an agent's owner: what the host's app said of them. "member" is one
   *  the member list at hand doesn't have; "unknown" is a name it couldn't, or an older Yoke didn't,
   *  say more of. Null for everyone else. */
  ownerOnly: "member" | "other" | "unknown" | null;
  /** Where they are and what they may do there, one line per project. */
  roles: { project: string; projectName: string; role: string; can: string }[];
  agents: PersonAgent[];
}

/** What each room role may do, in the words the Share dialog uses. */
export const CAN: Record<string, string> = {
  host: "manages the project and approves what ships",
  owner: "invites people, sets the project's jobs and edits the Library",
  lead: "messages the agents and adds to the Library",
  collaborator: "messages the agents and adds to the Library",
  viewer: "can look, not act",
};

/** The room as an invited person's Yoke sees it: who they are in it, and who runs it. */
export interface Joined {
  /** The viewer's member id. */
  member: string;
  /** The host's member id, once the relay has named it. */
  hostId: string | null;
  hostPhoto: string | null;
}

/** How the People page names a role: the project's host is its Owner too. One this window doesn't know
 *  yet reads as the server names it. */
export const roleLabel = (role: string) => (role === "host" ? "Owner" : role === "lead" ? "Team lead" : role[0].toUpperCase() + role.slice(1));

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
 * host (`viewer`) under any account of theirs (`isViewer`) or this Mac's own account, and when no
 * owner is recorded; a shared name never makes it so in the host's own window. Room members supply
 * the display name and photo for their account, while the owners' records may carry an older name.
 *
 * With `joined`, the viewer is an invited person and `projects` is the one project they joined:
 * the host still comes first, not as "you", and the viewer is the member `joined.member`. Whose
 * each agent is comes from the host's app (`whose`), and from the shown name only where it doesn't
 * say; a name never joins an agent to a member.
 */
export function directory(host: string, viewer: Viewer | null, projects: readonly DirProject[], joined?: Joined): Person[] {
  const people: Person[] = [];
  const add = (name: string, you: boolean, mac: string | null, id: string | null = null): Person => {
    const p = { key: personKey({ you, id, name, mac }), name: name.trim(), photo: null, you, mac, ownerOnly: null, roles: [], agents: [] };
    people.push(p);
    return p;
  };
  const byId = new Map<string, Person>();
  const account = (id: string, name: string): Person => {
    let p = byId.get(id);
    if (!p) {
      p = add(name || "Unknown person", id === joined?.member, null, id);
      byId.set(id, p);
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
  // An agent's signed-in owner a guest can't place among the members, by what is known of them.
  const owners = new Map<string, Person>();
  const ownerOnly = (name: string, kind: "member" | "other" | "unknown", tag = ""): Person => {
    const key = `owner:${JSON.stringify([kind, tag || folded(name)])}`;
    let p = owners.get(key);
    if (!p) {
      p = add(name, false, null);
      p.key = key;
      p.ownerOnly = kind;
      owners.set(key, p);
    }
    return p;
  };
  const tagged = new Map<string, string>();
  // The host: the viewer, unless the viewer joined someone else's project.
  const me = add(host.trim() || (joined ? "The project owner" : "You"), !joined, null, joined?.hostId ?? null);
  if (joined) {
    me.photo = joined.hostPhoto;
    if (joined.hostId) byId.set(joined.hostId, me);
  }
  // The room's profile takes precedence over the name saved when an agent was added.
  for (const p of projects) {
    if (p.remote) continue;
    me.roles.push({ project: p.id, projectName: p.name, role: "host", can: CAN.host });
    for (const m of p.members) {
      if (!m.admitted || !m.id || !m.name.trim()) continue;
      account(m.id, m.name).photo ??= m.photo ?? null;
      if (m.owner_tag) tagged.set(m.owner_tag, m.id);
    }
  }
  for (const p of projects) {
    for (const a of p.agents) {
      const o = a.owner;
      const owner = o?.name?.trim() ?? "";
      const id = o?.user_id;
      // As the agents panel groups them (`own` in ownerLogic.ts): by account when the owner has one.
      // An owner without one is this Mac's account, whose agents are the person's at this Mac.
      // An invited person goes by `whose`: the host's app takes the account id out before it sends
      // the agents (`shared_agents` in src-tauri/src/room.rs). Where it doesn't say, there is only the
      // name, and a Mac account stays its own entry: a guest can't tell whose it is.
      const whose = joined ? o?.whose ?? null : null;
      const mine = whose ? whose === "host" : joined
        ? id ? (joined.hostId ? id === joined.hostId : !!owner && folded(owner) === folded(me.name)) : !owner || (!o?.this_mac && folded(owner) === folded(me.name))
        : id ? isViewer(o!, viewer) : !owner || !!o?.this_mac;
      // Each Mac's account is its own: the same name on two Macs is two accounts.
      const member = whose === "you" ? joined!.member : whose ? tagged.get(whose) : id;
      const to = mine ? me
        : member ? account(member, owner)
        : !joined || o?.this_mac ? legacy(owner, p.mac)
        : whose === "other" ? ownerOnly(owner, "other")
        : whose ? ownerOnly(owner, "member", whose)
        : ownerOnly(owner, "unknown");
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
  for (const p of projects) {
    if (p.remote) continue;
    for (const m of p.members) {
      if (!m.admitted || !m.name.trim() || (joined?.hostId && m.id === joined.hostId)) continue;
      const role = m.role && m.role in CAN ? m.role : "collaborator";
      const who = m.id ? account(m.id, m.name) : legacy(m.name, null);
      who.photo ??= m.photo ?? null;
      who.roles.push({ project: p.id, projectName: p.name, role, can: CAN[role] });
    }
  }
  const [first, ...rest] = people;
  return [first, ...rest.sort((a, b) => a.name.localeCompare(b.name) || Number(a.mac !== null) - Number(b.mac !== null))];
}
