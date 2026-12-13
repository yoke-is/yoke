// Whose agent each one is: the owner Yoke recorded for it (src-tauri/src/owners.rs).

export interface AgentOwner {
  name: string;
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
export function ownerTitle(o: AgentOwner): string {
  return o.this_mac
    ? `Owner: ${o.name.trim()}, named from this Mac's account (nobody was signed in to Yoke)`
    : `Owner: ${o.name.trim()}, signed in to Yoke`;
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
