import { isEpic, type Bead } from "./boardLogic";

export const RISK_LEVELS = [
  { code: "low", name: "Low" },
  { code: "medium", name: "Medium" },
  { code: "high", name: "High" },
  { code: "very-high", name: "Very high" },
] as const;
export type RiskLevel = typeof RISK_LEVELS[number];

/** Where a project's agents ask first, and what each level means (`Line` in src-tauri/src/risk.rs). */
export interface RiskLine { asks_at: RiskLevel["code"]; asks_to_deploy: boolean; low: string; medium: string; high: string; very_high: string }

/** `sent` as a line; null for anything else, such as from a host whose Yoke doesn't send one. */
export function readRiskLine(sent: unknown): RiskLine | null {
  const line = sent as RiskLine | null;
  if (!line || typeof line !== "object" || !RISK_LEVELS.some((l) => l.code === line.asks_at) || typeof line.asks_to_deploy !== "boolean") return null;
  return [line.low, line.medium, line.high, line.very_high].every((text) => typeof text === "string") ? line : null;
}

export const riskMeaning = (line: RiskLine, risk: RiskLevel): string => line[risk.code === "very-high" ? "very_high" : risk.code];

/** Whether agents go ahead with a task at `risk`, or ask first. */
export function riskWords(line: RiskLine, risk: RiskLevel): "Safe to try" | "Asks first" {
  const at = (code: RiskLevel["code"]) => RISK_LEVELS.findIndex((l) => l.code === code);
  return at(risk.code) < at(line.asks_at) ? "Safe to try" : "Asks first";
}

/** What `line` means for the project's agents, `whom` being who they ask. */
export function riskLineText(line: RiskLine, whom: string): string {
  const name = RISK_LEVELS.find((l) => l.code === line.asks_at)!.name;
  const asks = line.asks_at === "low" ? `Agents ask ${whom} before starting work at any level.`
    : `Agents go ahead with work rated below ${name}, and ask ${whom} first from ${name} up.`;
  return `${asks} They always ask before ${line.asks_to_deploy ? "a deployment, whatever its risk, and before " : ""}anything that can't be undone.`;
}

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
