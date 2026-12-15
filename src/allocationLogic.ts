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

/** The badge beside a project's name: its share, 0% included. */
export function badgeText(share: number): string {
  return `${share}%`;
}

/** What a segment says: its share, and how many agents that is once the total is known. */
export function segmentText(share: number, total: number | null): string {
  const n = agentsFor(share, total);
  return n === null ? `${share}%` : `${share}% (${n} agent${n === 1 ? "" : "s"})`;
}

/** A typed share: a whole number from 0 to 100, or null for anything else. */
export function parseShare(text: string): number | null {
  const t = text.trim().replace(/%$/, "").trim();
  const n = t ? Number(t) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
}

/** Give project `id` exactly `share`; the rest of the 100 goes to the others in proportion to
 * what they had (equally when they had nothing), rounded so the total stays 100. */
export function setShare(ids: readonly string[], shares: Shares, id: string, share: number): Shares {
  if (!ids.includes(id) || ids.length < 2) return shares;
  const mine = Math.min(100, Math.max(0, Math.round(share)));
  const others = ids.filter((x) => x !== id);
  const had = others.reduce((n, x) => n + shares[x], 0);
  const left = 100 - mine;
  const exact = others.map((x) => (had ? (shares[x] * left) / had : left / others.length));
  const out: Shares = { ...shares, [id]: mine };
  others.forEach((x, i) => (out[x] = Math.floor(exact[i])));
  // Largest remainders first, then sidebar order, take the points rounding down left over.
  let spare = left - others.reduce((n, x) => n + out[x], 0);
  const order = others.map((x, i) => ({ x, r: exact[i] - Math.floor(exact[i]), i })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { x } of order) if (spare-- > 0) out[x] += 1;
  return out;
}

/** Where a segment's label goes: inside the segment when its text (`inner`, else `need`) fits, else under the bar. Labels
 * under the bar share one row, each as near its segment's centre as it can be without
 * overlapping the one before; a row that would run past the bar's end moves left as a whole,
 * and only labels that can't fit that way start a new row. `need` is each label's width in px. */
export type Placement = { inside: true } | { inside: false; left: number; row: number };
export function placeLabels(segments: readonly { share: number; need: number; inner?: number }[], bar: number, gap = 10, pad = 12): Placement[] {
  const out: Placement[] = [];
  let row: { i: number; left: number; need: number }[] = [];
  let rowIndex = 0;
  let start = 0;
  const flush = () => {
    for (const x of row) out[x.i] = { inside: false, left: x.left, row: rowIndex };
  };
  segments.forEach(({ share, need, inner }, i) => {
    const width = (share * bar) / 100;
    const ideal = Math.min(Math.max(0, start + width / 2 - need / 2), Math.max(0, bar - need));
    start += width;
    if (width >= (inner ?? need) + pad) return void (out[i] = { inside: true });
    const last = row.at(-1);
    const left = last ? Math.max(ideal, last.left + last.need + gap) : ideal;
    const over = left + need - bar;
    if (over <= 0) row.push({ i, left, need });
    else if (row.length && row[0].left - over >= 0) {
      for (const x of row) x.left -= over;
      row.push({ i, left: left - over, need });
    } else {
      flush();
      if (row.length) rowIndex += 1;
      row = [{ i, left: ideal, need }];
    }
  });
  flush();
  return out;
}
