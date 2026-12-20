// The Board's Filter row: narrow the lanes to one size, priority or risk.

import { needsYou, sizeOf, type Bead, SIZES } from "./boardLogic";
import { RISK_LEVELS, riskOf, type RiskLevel } from "./riskLogic";

export type BoardFacets = { size: string | null; priority: number | null; risk: RiskLevel["code"] | null };

export const NO_FACETS: BoardFacets = { size: null, priority: null, risk: null };
export const SIZE_CODES = Object.keys(SIZES);
export const PRIORITY_VALUES = [0, 1, 2, 3, 4];

/** A saved choice, keeping only the values the Board knows. */
export function readBoardFacets(saved: unknown): BoardFacets {
  if (!saved || typeof saved !== "object") return { ...NO_FACETS };
  const { size, priority, risk } = saved as Record<string, unknown>;
  return {
    size: typeof size === "string" && SIZE_CODES.includes(size) ? size : null,
    priority: typeof priority === "number" && PRIORITY_VALUES.includes(priority) ? priority : null,
    risk: RISK_LEVELS.find((l) => l.code === risk)?.code ?? null,
  };
}

export function anyFacet(f: BoardFacets): boolean {
  return f.size !== null || f.priority !== null || f.risk !== null;
}

/** Whether a card stays with these filters: it has each one chosen. An epic's risk is its tasks'
 *  highest (`riskOf`). One waiting on its person stays whatever is chosen: a filter never hides what
 *  they must do. */
export function keptByFacets(b: Bead, f: BoardFacets, all: Bead[]): boolean {
  if (needsYou(b)) return true;
  if (f.size !== null && sizeOf(b)?.code !== f.size) return false;
  if (f.priority !== null && b.priority !== f.priority) return false;
  if (f.risk !== null && riskOf(b, all)?.code !== f.risk) return false;
  return true;
}

/** What a lane says the filters hold out of sight: "3 hidden by the filters". */
export function hiddenByFacetsText(n: number): string | null {
  return n ? `${n} hidden by the filters` : null;
}
