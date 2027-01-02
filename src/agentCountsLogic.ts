// How many agents under a row of the agents panel show each mark colour: each Mac's row counts
// its agents, and a person's row counts all of theirs across their Macs, so the tree says what's
// happening even when only the heading is in view.

import type { LightColor } from "./agentLogic";

/** How many agents show each colour, how many of the gray ones are stopped rather than idle, and how
 *  many more there are whose state Yoke doesn't know. */
export type MarkCounts = Record<LightColor, number> & { stopped: number; unknown?: number };

/** The order the counts read in, and the words each colour's count stands for. */
const PARTS: readonly { color: LightColor; word: string; always: boolean }[] = [
  { color: "green", word: "working", always: true },
  { color: "gray", word: "idle", always: true },
  { color: "amber", word: "waiting", always: false },
  { color: "red", word: "need you", always: false },
];

/** How many of `colors` are each colour. `stopped` is how many of them are stopped agents, which
 *  are drawn gray. */
export function countMarks(colors: readonly LightColor[], stopped = 0): MarkCounts {
  const c: MarkCounts = { green: 0, gray: 0, amber: 0, red: 0, stopped };
  for (const color of colors) c[color]++;
  return c;
}

/** Two sets of counts added together, as a person's row adds up their Macs'. */
export function addCounts(a: MarkCounts, b: MarkCounts): MarkCounts {
  const unknown = (a.unknown ?? 0) + (b.unknown ?? 0);
  return { green: a.green + b.green, gray: a.gray + b.gray, amber: a.amber + b.amber, red: a.red + b.red, stopped: a.stopped + b.stopped, ...(unknown ? { unknown } : {}) };
}

/** What the gray count is: idle agents, stopped ones (as everything is after a Stop), or both. */
function grayWord(c: MarkCounts): string {
  if (c.stopped <= 0) return "idle";
  return c.stopped >= c.gray ? "stopped" : "idle or stopped";
}

/** The counts to show: working and idle whenever there is an agent whose state is known, waiting,
 *  needing you and unknown only when an agent is. None for no agents. */
export function countParts(c: MarkCounts): { color: LightColor | "unknown"; n: number; word: string }[] {
  const known = PARTS.some((p) => c[p.color] > 0) ? PARTS.filter((p) => p.always || c[p.color] > 0) : [];
  return [
    ...known.map((p) => ({ color: p.color, n: c[p.color], word: p.color === "gray" ? grayWord(c) : p.word })),
    ...(c.unknown ? [{ color: "unknown" as const, n: c.unknown, word: "unknown" }] : []),
  ];
}

/** The counts in words, for the tooltip and screen readers: "2 working, 1 idle". */
export function countsLabel(c: MarkCounts): string {
  return countParts(c).map((p) => `${p.n} ${p.color === "red" && p.n === 1 ? "needs you" : p.word}`).join(", ");
}
