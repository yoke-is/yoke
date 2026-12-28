// Whose agent each one is: the owner Yoke recorded for it (src-tauri/src/owners.rs).
import { spelled } from "./spelledName";

export interface AgentOwner {
  name: string;
  /** Stable sign-in identity; absent for an owner named from a Mac account. */
  user_id?: string | null;
  /** The name is this Mac's account, not a Yoke sign-in. */
  this_mac: boolean;
  /** The signed-in person's id, when this is an earlier account of theirs, or nobody was signed in and
   *  they said the agent is theirs (`mark_earlier_accounts`
   *  in src-tauri/src/owners.rs says what proves it). */
  same_as?: string | null;
  /** In a joined project, whose agent the host's app says it is: "host", "you", a member's tag
   *  (`owner_tag` in src-tauri/src/seal.rs), or "other" for neither. Absent when it couldn't tell,
   *  or from an older Yoke. */
  whose?: string | null;
  /** The signed-in person's id, when only a matching name links this account to them, or nobody
   *  was signed in, and they haven't said whether its agents are theirs (src/components/ownerAsk.ts asks). */
  ask?: string | null;
  /** What the answer goes under, for an agent added while nobody was signed in. */
  ask_as?: string | null;
}

/** The signed-in person. */
export interface Viewer {
  user_id: string;
  /** Their name; empty for an account without one, which goes by its email. */
  name: string;
  email?: string;
}

/** Whether a signed-in owner is the viewer: the same account, or one the core says is an earlier
 *  account of theirs. A shown name or an email never decides it here. In someone else's project only
 *  the account says. */
export function isViewer(o: Pick<AgentOwner, "user_id" | "same_as">, viewer: Viewer | null, guest = false): boolean {
  if (!viewer) return false;
  return o.user_id === viewer.user_id || (!guest && o.same_as === viewer.user_id);
}

/** "DROdio's agent", marked "this Mac" when nobody was signed in; null when unknown. */
export function ownerLine(o: AgentOwner | null | undefined): string | null {
  const name = spelled(o?.name.trim() ?? "");
  if (!o || !name) return null;
  return `${name}'s agent${o.this_mac ? " · this Mac" : ""}`;
}

/** The owner line's tooltip: where the name came from. */
export function ownerTitle(o: AgentOwner, guest = false): string {
  return o.this_mac
    ? `${spelled(o.name.trim())}'s agent, named from ${guest ? "the owner's Mac account" : "this Mac's account"} (nobody was signed in to Yoke)`
    : `${spelled(o.name.trim())}'s agent, named from their Yoke sign-in`;
}

/** Machine location comes from the project, independently of the owner's name source. */
const place = (host: string, guest: boolean) => host === "local" ? guest ? "the owner's Mac" : "this Mac" : host;

/** A local agent's own owner is redundant on a host row, but never on a remote or guest row.
 *  Compare accounts (`isViewer`), not display names alone: two people can share a name. */
export function rowOwnerLine(o: AgentOwner | null | undefined, host: string, viewer: Viewer | null, guest = false): string | null {
  const name = spelled(o?.name.trim() ?? "");
  if (!o || !name) return null;
  // A Mac-account name alone does not identify the person who later signs in.
  const own = isViewer(o, viewer, guest) || (!o.user_id && o.this_mac && !viewer);
  if (host === "local" && !guest && own) return null;
  return `${name}'s agent · ${place(host, guest)}`;
}

/** The live view always names a known owner, together with the agent's actual machine. */
export function liveOwnerLine(o: AgentOwner | null | undefined, host: string, guest = false): string | null {
  const name = spelled(o?.name.trim() ?? "");
  return name ? `${name}'s agent on ${place(host, guest)}` : null;
}

/** An agent working on a bead, and whose agent it is. */
export interface Worker {
  agent: string;
  owner: AgentOwner | null | undefined;
}

/** Bead id → the agents on it, in the order given. `bead` names an agent's bead, if any. */
export function workersOf<A extends { owner?: AgentOwner | null }>(
  agents: readonly A[],
  name: (a: A) => string,
  bead: (a: A) => string | null,
): Map<string, Worker[]> {
  const out = new Map<string, Worker[]>();
  for (const a of agents) {
    const id = bead(a);
    if (!id) continue;
    out.set(id, [...(out.get(id) ?? []), { agent: name(a), owner: a.owner }]);
  }
  return out;
}

/** "app · DROdio's agent"; just the agent's name while its owner is unknown. */
export function workerLine(workers: readonly Worker[]): string {
  return workers.map((w) => [w.agent, ownerLine(w.owner)].filter(Boolean).join(" · ")).join(", ");
}

/** Whether the viewer owns agents of `o`: a guest by the host's word (`whose`), else by account (`isViewer`), or on the viewer's own Mac an owner
 *  named from this Mac's account, recorded while nobody was signed in: that is the person at this Mac,
 *  whichever Yoke account they sign in to now. A guest's view names the host's Mac account. */
function own(o: AgentOwner, viewer: Viewer | null, guest: boolean): boolean {
  if (guest && o.whose) return o.whose === "you";
  return o.user_id ? isViewer(o, viewer, guest) : o.this_mac && !guest;
}

/** One person's agents in the agents panel; `owner` is null for agents whose owner is unknown. */
export interface OwnerGroup<A> {
  key: string;
  owner: AgentOwner | null;
  /** The viewer's own agents, under every name they were recorded by (sign-in and Mac account). */
  you: boolean;
  agents: A[];
}

/** The viewer's own group; `ownerKey` never returns it, since its keys are prefixed. */
const YOU = "you";

/** Two people can share a name, so a signed-in owner is told apart by account id. A name alone
 *  doesn't say who signed in later, so an owner named from a Mac account stays a group of its own
 *  even when a signed-in owner has the same name, except in the viewer's own view (`own`) and where
 *  the host's app says whose the agents are (`whose`). */
function ownerKey(o: AgentOwner | null | undefined): string {
  const name = o?.name.trim();
  if (!o || !name) return "";
  if (o.whose && o.whose !== "other") return `whose:${o.whose}`;
  return o.user_id ? `id:${o.user_id}` : `${o.this_mac ? "mac" : "name"}:${name}`;
}

/** The agents split by whose they are, keeping their order within each person. The viewer's own
 *  are one group however their owner was recorded, and come first; then the lead's owner's, then
 *  the rest by name, and agents with no known owner last. A panel that has a single group shows no
 *  header. */
export function ownerGroups<A extends { role: string; owner?: AgentOwner | null }>(agents: readonly A[], viewer: Viewer | null, guest = false): OwnerGroup<A>[] {
  const keyOf = (o: AgentOwner | null | undefined) => (o && ownerKey(o) && own(o, viewer, guest) ? YOU : ownerKey(o));
  const groups = new Map<string, OwnerGroup<A>>();
  for (const a of agents) {
    const key = keyOf(a.owner);
    const g = groups.get(key) ?? { key, owner: key ? a.owner! : null, you: key === YOU, agents: [] };
    // A signed-in owner names the person better than a Mac account does.
    if (g.owner?.this_mac && a.owner && !a.owner.this_mac) g.owner = a.owner;
    g.agents.push(a);
    groups.set(key, g);
  }
  const lead = keyOf(agents.find((a) => a.role === "sous")?.owner);
  const rank = (g: OwnerGroup<A>) =>
    !g.key ? 3 : g.you ? 0 : g.key === lead ? 1 : 2;
  return [...groups.values()].sort((x, y) => rank(x) - rank(y) || (x.owner?.name.trim() ?? "").localeCompare(y.owner?.name.trim() ?? ""));
}

/** The viewer's own group goes first even while none of their agents is in the project, once the
 *  panel lists another person's: a person who joined finds their own name at the top, above the
 *  owner's agents. Only a viewer who is a person here gets one: signed in, or a guest in the room. */
export function withViewerFirst<A>(groups: OwnerGroup<A>[], known: boolean): OwnerGroup<A>[] {
  if (!known || groups.some((g) => g.you) || !groups.some((g) => g.key)) return groups;
  return [{ key: YOU, owner: null, you: true, agents: [] }, ...groups];
}
