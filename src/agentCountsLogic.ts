// How many agents under a row of the agents panel show each mark colour: each Mac's row counts
// its agents, and a person's row counts all of theirs across their Macs, so the tree says what's
// happening even when only the heading is in view.

import type { LightColor } from "./agentLogic";

export type MarkCounts = Record<LightColor, number>;

/** The order the counts read in, and the words each colour's count stands for. */
const PARTS: readonly { color: LightColor; word: string; always: boolean }[] = [
  { color: "green", word: "working", always: true },
  { color: "gray", word: "idle", always: true },
  { color: "amber", word: "waiting", always: false },
  { color: "red", word: "need you", always: false },
];

const MARK = /(?:^|\s)mark-(red|amber|green|gray)(?:\s|$)/;

/** The mark colour an agent row is drawn in, from its class (`mark-green`), or null. */
export function markOf(className: string): LightColor | null {
  return (MARK.exec(className)?.[1] as LightColor | undefined) ?? null;
}

/** How many of `colors` are each colour; a row with no colour counts as none. */
export function countMarks(colors: readonly (LightColor | null)[]): MarkCounts {
  const c: MarkCounts = { green: 0, gray: 0, amber: 0, red: 0 };
  for (const color of colors) if (color) c[color]++;
  return c;
}

/** The counts to show: working and idle whenever there is an agent, waiting and needing you only
 *  when an agent is. None for no agents. */
export function countParts(c: MarkCounts): { color: LightColor; n: number; word: string }[] {
  if (!PARTS.some((p) => c[p.color] > 0)) return [];
  return PARTS.filter((p) => p.always || c[p.color] > 0).map((p) => ({ color: p.color, n: c[p.color], word: p.word }));
}

/** The counts in words, for the tooltip and screen readers: "2 working, 1 idle". */
export function countsLabel(c: MarkCounts): string {
  return countParts(c).map((p) => `${p.n} ${p.color === "red" && p.n === 1 ? "needs you" : p.word}`).join(", ");
}
