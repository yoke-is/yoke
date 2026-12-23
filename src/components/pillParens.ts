// Typed-id pills already read as asides, so parentheses around one only add noise.

/** Drop the "(" and ")" that wrap a lone pill, keeping the surrounding prose spacing. `isPill`:
 *  which of the drawn runs are pills, when some aren't (bold text, code). */
export function unwrapPills<T>(runs: (T | string)[], isPill: (run: T | string) => boolean = (run) => typeof run !== "string"): (T | string)[] {
  const merged: (T | string)[] = [];
  for (const run of runs) {
    const last = merged.length - 1;
    if (typeof run === "string" && typeof merged[last] === "string") merged[last] = (merged[last] as string) + run;
    else merged.push(run);
  }
  for (let i = 1; i < merged.length - 1; i++) {
    const before = merged[i - 1];
    const after = merged[i + 1];
    if (!isPill(merged[i]) || typeof before !== "string" || typeof after !== "string") continue;
    const open = before.match(/(?<!\w)\(\s*$/);
    const close = after.match(/^\s*\)(?!\w)/);
    if (!open || !close) continue;
    merged[i - 1] = before.slice(0, open.index);
    merged[i + 1] = after.slice(close[0].length);
  }
  return merged.filter((run) => run !== "");
}
