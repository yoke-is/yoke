// How a person splits the agents across projects, without DOM. Shares are whole
// percentages that always add up to 100; the order is the sidebar's.

export type Shares = Record<string, number>;

/** What's kept between launches: the split, and the agent total the person typed, if any. */
export type Allocation = { shares: Shares; agents: number | null };

/** An equal split; the first projects take the remainder, one point each. */
export function equalShares(ids: readonly string[]): Shares {
  const out: Shares = {};
  const base = ids.length ? Math.floor(100 / ids.length) : 0;
  ids.forEach((id, i) => (out[id] = base + (i < 100 - base * ids.length ? 1 : 0)));
  return out;
}

/** The saved split for exactly these projects, or an equal split when a project was added or
 * removed since, or what was saved doesn't add up to 100. */
export function sharesFor(ids: readonly string[], saved: Shares | undefined): Shares {
  if (!saved) return equalShares(ids);
  const keys = Object.keys(saved);
  const same = keys.length === ids.length && ids.every((id) => Number.isInteger(saved[id]) && saved[id] >= 0);
  const total = ids.reduce((n, id) => n + (saved[id] ?? 0), 0);
  return same && total === 100 ? Object.fromEntries(ids.map((id) => [id, saved[id]])) : equalShares(ids);
}

/** Move the divider after project `index` to `at` percent along the bar. Only the two projects it
 * separates change; each keeps at least 0, so the total stays 100. */
export function moveDivider(ids: readonly string[], shares: Shares, index: number, at: number): Shares {
  if (index < 0 || index >= ids.length - 1) return shares;
  const before = ids.slice(0, index).reduce((n, id) => n + shares[id], 0);
  const pair = shares[ids[index]] + shares[ids[index + 1]];
  const left = Math.min(pair, Math.max(0, Math.round(at) - before));
  return { ...shares, [ids[index]]: left, [ids[index + 1]]: pair - left };
}

/** About how many of `total` agents a share is. */
export function agentsFor(share: number, total: number | null): number | null {
  return total === null ? null : Math.round((total * share) / 100);
}

/** The badge beside a project's name: its share, or Paused at 0%. */
export function badgeText(share: number): string {
  return share === 0 ? "Paused" : `${share}%`;
}

/** The line under a segment: how many agents, or what 0% means. */
export function segmentNote(share: number, total: number | null): string {
  if (share === 0) return "Paused";
  const n = agentsFor(share, total);
  return n === null ? "" : `about ${n} agent${n === 1 ? "" : "s"}`;
}

/** A typed agent total: a whole number from 1 to 500, or null to go back to the estimate. */
export function parseAgents(text: string): number | null | "invalid" {
  const t = text.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isInteger(n) && n >= 1 && n <= 500 ? n : "invalid";
}
