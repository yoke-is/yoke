// How a person splits the agents across projects, without DOM. Shares are whole
// percentages that always add up to 100; the order is the sidebar's.

export type Shares = Record<string, number>;

/** What's kept between launches: the split, and the last estimate of how many agents the Macs can run. */
export type Allocation = { shares: Shares; agents: number | null; macs?: number; hosts?: Record<string, number> };

/** An equal split; the first projects take the remainder, one point each. */
export function equalShares(ids: readonly string[]): Shares {
  const out: Shares = {};
  const base = ids.length ? Math.floor(100 / ids.length) : 0;
  ids.forEach((id, i) => (out[id] = base + (i < 100 - base * ids.length ? 1 : 0)));
  return out;
}

/** The first of these projects with the largest share. */
const largest = (ids: readonly string[], s: Shares) => ids.reduce((top, id) => (s[id] > s[top] ? id : top), ids[0]);

/** The saved split for these projects, in sidebar order. A project added since starts at 1%,
 * taken from room the saved split leaves unallocated, else from the largest share; a removed
 * project's share, and any room left after that, goes to the largest. No other share changes.
 * An equal split only when nothing usable was saved. */
export function sharesFor(ids: readonly string[], saved: Shares | undefined): Shares {
  const kept = ids.filter((id) => saved && Number.isInteger(saved[id]) && saved[id] >= 0);
  const total = kept.reduce((n, id) => n + saved![id], 0);
  if (!kept.length || total > 100) return equalShares(ids);
  const out: Shares = Object.fromEntries(kept.map((id) => [id, saved![id]]));
  let room = 100 - total;
  for (const id of ids) {
    if (id in out) continue;
    const from = largest(ids.filter((x) => x in out), out);
    if (room > 0) room--;
    else if (from !== undefined && out[from] > 0) out[from]--;
    else {
      out[id] = 0;
      continue;
    }
    out[id] = 1;
  }
  if (room > 0) out[largest(kept, out)] += room;
  return Object.fromEntries(ids.map((id) => [id, out[id]]));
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

/** The badge beside a project's name: its share, 0% included. */
export function badgeText(share: number): string {
  return `${share}%`;
}

/** A segment's words: its share and, once the total is known, about how many agents that is. */
export function shareText(share: number, total: number | null): { percent: string; agents: string } {
  const n = agentsFor(share, total);
  return { percent: `${share}%`, agents: n === null ? "" : ` (${n} agent${n === 1 ? "" : "s"})` };
}

/** A typed share: a whole number from 0 to 100, a trailing % allowed; null otherwise. */
export function parseShare(text: string): number | null {
  const t = text.trim().replace(/%$/, "").trim();
  const n = Number(t);
  return t && Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
}

/** Give project `id` exactly `percent`; the others split the rest in proportion to their
 * shares (equally when they had none), with the largest remainders taking the leftover points. */
export function setShare(ids: readonly string[], shares: Shares, id: string, percent: number): Shares {
  const others = ids.filter((x) => x !== id);
  if (!others.length || !ids.includes(id)) return shares;
  const rest = 100 - percent;
  const had = others.reduce((n, x) => n + shares[x], 0);
  const exact = others.map((x) => (had ? (shares[x] * rest) / had : rest / others.length));
  const out: Shares = { ...shares, [id]: percent };
  others.forEach((x, i) => (out[x] = Math.floor(exact[i])));
  let left = rest - others.reduce((n, x) => n + out[x], 0);
  const order = others.map((x, i) => ({ x, r: exact[i] - Math.floor(exact[i]) })).sort((a, b) => b.r - a.r);
  for (const { x } of order) if (left-- > 0) out[x] += 1;
  return out;
}

/** Where each name goes under the bar, all in percent of its width. Each label is centred under
 * its segment and kept inside the bar. One that would touch the label before it in a row slides
 * right a little if that clears it, and otherwise drops to the next row, so names of thin
 * neighbouring slices stack instead of overlapping. */
export function placeLabels(labels: readonly { center: number; width: number }[], gap = 1.5, slide = 3): { left: number; row: number }[] {
  const ends: number[] = [];
  return labels.map(({ center, width }) => {
    const ideal = Math.min(Math.max(center - width / 2, 0), Math.max(0, 100 - width));
    for (let row = 0; ; row++) {
      const from = row < ends.length ? ends[row] + gap : 0;
      const left = Math.max(ideal, from);
      // A fresh row always takes it, so this ends however the widths round.
      if (row >= ends.length || (left - ideal <= slide && left + width <= 100)) {
        ends[row] = left + width;
        return { left, row };
      }
    }
  });
}

/** capacity.rs::read lists every configured host (failed probes have null capacity),
 * and its aggregate capacity is the plain sum of those host capacities. */
export type CapacityAnswer = { capacity?: number; hosts?: { host?: string; capacity?: number | null }[] } | null | undefined;

/** Named host answers merge with their saved capacities, using the current roster.
 * Older answers without host identities use the aggregate fallback below.
 * The total and Mac count to keep after an estimate arrives, or null to keep what's saved:
 * when no Mac answered, the answer is malformed, or some Mac had no capacity and the rest add
 * up to no more than what's saved (a Mac that missed one probe shouldn't shrink every
 * Concierge's budget). A partial answer that's higher is taken, so one Mac that stays off
 * can't freeze the total; it keeps the larger Mac count. Partial is judged from the hosts'
 * capacities, the numbers that are summed. */
export function nextCapacity(last: { agents: number | null; macs?: number; hosts?: Record<string, number> }, r: CapacityAnswer): { agents: number; macs: number; hosts?: Record<string, number> } | null {
  const whole = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1;
  const hosts = r?.hosts ?? [];
  // Named hosts let a missed probe reuse only that Mac's estimate. The current
  // roster drops departed Macs, while successful probes replace older capacities.
  if ((last.hosts || last.agents === null || hosts.every(h => whole(h?.capacity)))
      && hosts.length && hosts.every(h => typeof h?.host === "string" && h.host.length > 0)
      && new Set(hosts.map(h => h.host)).size === hosts.length) {
    const known: Record<string, number> = Object.fromEntries(hosts.flatMap(h => {
      const capacity = whole(h.capacity) ? h.capacity : last.hosts?.[h.host!];
      return whole(capacity) ? [[h.host!, capacity]] : [];
    }));
    const values = Object.values(known);
    if (values.length) {
      const agents = values.reduce((sum, n) => sum + n, 0);
      const sameHosts = Object.keys(last.hosts ?? {}).length === values.length
        && Object.entries(known).every(([host, capacity]) => last.hosts?.[host] === capacity);
      return agents === last.agents && values.length === last.macs && sameHosts
        ? null : { agents, macs: values.length, hosts: known };
    }
  }
  const macs = hosts.filter((h) => whole(h?.capacity)).length;
  if (!macs || !whole(r?.capacity)) return null;
  const partial = macs < hosts.length && last.agents !== null;
  if (partial && r.capacity <= last.agents!) return null;
  const count = partial ? Math.max(macs, last.macs ?? 1) : macs;
  return last.agents === r.capacity && last.macs === count ? null : { agents: r.capacity, macs: count };
}
