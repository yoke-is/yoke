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
