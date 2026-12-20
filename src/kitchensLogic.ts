// The other Macs Settings lists, from the swarm overview (the Rust `KitchenCard`).

export interface KitchenCard {
  host: string;
  name: string;
  folder: string | null;
  projects: { id: string; name: string }[];
  concierge: boolean;
  reach: "ok" | "not_running" | "missing" | "unreachable" | "error";
  problem: string | null;
  sous: string | null;
  sous_blocked: boolean;
  cooks_busy: number;
  cooks_blocked: number;
  cooks_total: number;
  unread: number;
}

export interface MacLine {
  host: string;
  /** Why it can't be reached, in the app's words; null when it answers. */
  problem: string | null;
}

/** Each other Mac once, by name, with the first reason one of its swarms couldn't be reached. */
export function macsFrom(cards: KitchenCard[]): MacLine[] {
  const macs = new Map<string, MacLine>();
  for (const c of cards) {
    if (c.host === "local") continue;
    const mac = macs.get(c.host) ?? { host: c.host, problem: null };
    if (c.reach === "unreachable" && !mac.problem) mac.problem = c.problem ?? "";
    macs.set(c.host, mac);
  }
  return [...macs.values()].sort((a, b) => a.host.localeCompare(b.host));
}
