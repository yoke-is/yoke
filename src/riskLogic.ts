import { isEpic, type Bead } from "./boardLogic";

export const RISK_LEVELS = [
  { code: "low", name: "Low" },
  { code: "medium", name: "Medium" },
  { code: "high", name: "High" },
  { code: "very-high", name: "Very high" },
] as const;
export type RiskLevel = typeof RISK_LEVELS[number];

/** Epics derive their risk from open descendant tasks; their own labels may be stale. */
export function riskOf(bead: Bead, all: Bead[] = []): RiskLevel | null {
  const visited = new Set<string>();
  const rank = (b: Bead): number => {
    if (visited.has(b.id)) return -1;
    visited.add(b.id);
    if (isEpic(b)) {
      return Math.max(-1, ...all.filter((child) => child.parent === b.id && child.status !== "closed").map(rank));
    }
    return RISK_LEVELS.reduce((highest, level, i) => b.labels.includes(`risk:${level.code}`) ? i : highest, -1);
  };
  return RISK_LEVELS[rank(bead)] ?? null;
}
