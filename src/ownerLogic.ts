// Whose agent each one is: the owner Yoke recorded for it (src-tauri/src/owners.rs).

export interface AgentOwner {
  name: string;
  /** Stable sign-in identity; absent for an owner named from a Mac account. */
  user_id?: string | null;
  /** The name is this Mac's account, not a Yoke sign-in. */
  this_mac: boolean;
}

/** "DROdio's agent", marked "this Mac" when nobody was signed in; null when unknown. */
export function ownerLine(o: AgentOwner | null | undefined): string | null {
  const name = o?.name.trim();
  if (!o || !name) return null;
  return `${name}'s agent${o.this_mac ? " · this Mac" : ""}`;
}

/** The owner line's tooltip: where the name came from. */
export function ownerTitle(o: AgentOwner, guest = false): string {
  return o.this_mac
    ? `Owner: ${o.name.trim()}, named from ${guest ? "the host's Mac account" : "this Mac's account"} (nobody was signed in to Yoke)`
    : `Owner: ${o.name.trim()}, signed in to Yoke`;
}

/** Machine location comes from the project, independently of the owner's name source. */
const place = (host: string, guest: boolean) => host === "local" ? guest ? "the host's Mac" : "this Mac" : host;

/** A local agent's own owner is redundant on a host row, but never on a remote or guest row.
 *  Compare account ids, not display names: two people can share a name. */
export function rowOwnerLine(o: AgentOwner | null | undefined, host: string, viewer: string | null, guest = false): string | null {
  const name = o?.name.trim();
  if (!o || !name) return null;
  // A Mac-account name alone does not identify the person who later signs in.
  const own = o.user_id ? o.user_id === viewer : o.this_mac && !viewer;
  if (host === "local" && !guest && own) return null;
  return `${name}'s agent · ${place(host, guest)}`;
}

/** The live view always names a known owner, together with the agent's actual machine. */
export function liveOwnerLine(o: AgentOwner | null | undefined, host: string, guest = false): string | null {
  const name = o?.name.trim();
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
