// The table `sign-ins.mjs` prints, from Analytics Engine's rows: one line per UTC day of the window.
// A day with rows shows its primary and alt counts, so "alt 0" means sign-ins came only through
// the primary instance that day. A day with no row at all says "no data": nothing was written, which
// can mean no sign-ins at all or a relay that wasn't counting (unbound, not deployed), so it is never
// shown as zero alt sign-ins.

/**
 * @param {{ day: string, instance: unknown, sign_ins: unknown }[]} rows
 * @param {number} days
 * @param {Date} today
 * @returns {{ lines: string[] } | { error: string }}
 */
export function signInsTable(rows, days, today, dataset = "the dataset") {
  const perDay = new Map();
  const unknown = new Set();
  for (const row of rows) {
    if (row.instance !== "primary" && row.instance !== "alt") {
      unknown.add(String(row.instance));
      continue;
    }
    // A count that isn't a number is refused, never printed as one.
    const count = typeof row.sign_ins === "number" || typeof row.sign_ins === "string" ? Number(row.sign_ins) : NaN;
    if (!Number.isFinite(count)) return { error: `a row for ${row.day} has a count that isn't a number: ${JSON.stringify(row.sign_ins)}` };
    const counts = perDay.get(row.day) ?? { primary: 0, alt: 0 };
    counts[row.instance] = Math.round(count);
    perDay.set(row.day, counts);
  }
  if (unknown.size) return { error: `rows for instances this table doesn't show: ${[...unknown].join(", ")}` };
  if (!rows.length) return { error: `no data points at all in ${dataset} for ${days} days: check the dataset name and that the relay was deployed with SIGN_INS bound` };
  const lines = ["day         primary  alt"];
  for (let i = days - 1; i >= 0; i--) {
    const day = dayStart(today, i).toISOString().slice(0, 10);
    const c = perDay.get(day);
    lines.push(c ? `${day}  ${String(c.primary).padStart(7)}  ${String(c.alt).padStart(3)}` : `${day}  no data`);
  }
  return { lines };
}

/** Midnight UTC, `back` days before `today`. */
export function dayStart(today, back) {
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - back));
}
