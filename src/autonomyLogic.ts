export type RiskCode = "low" | "medium" | "high" | "very-high";
export const AUTONOMY_LEVELS = [
  { code: "intern", name: "Intern", description: "Research and propose a plan; ask before taking action or merging.", merge: "low", act: "low", deploy: false },
  { code: "apprentice", name: "Apprentice", description: "Handle low-risk work; ask before changing product behavior or merging it.", merge: "medium", act: "medium", deploy: false },
  { code: "teammate", name: "Teammate", description: "Choose reversible approaches; ask before high-risk actions and medium-risk merges.", merge: "medium", act: "high", deploy: false },
  { code: "senior", name: "Senior", description: "Handle reversible work and medium-risk merges; ask before high-risk merges and every deploy.", merge: "high", act: "very-high", deploy: false },
  { code: "yolo", name: "YOLO", description: "Merge and deploy reversible work automatically; always ask before unrecoverable loss or irreversible commitments.", merge: "very-high", act: "very-high", deploy: true },
] as const;
export type AutonomyCode = typeof AUTONOMY_LEVELS[number]["code"];
export interface RiskSettings {
  low: string; medium: string; high: string; very_high: string;
  ask_before_merging_at?: RiskCode;
  autonomy?: AutonomyCode | null;
  ask_before_acting_at?: RiskCode | null;
  automatic_deploys?: boolean | null;
}
export function autonomyState(saved: RiskSettings) {
  const legacy = { low: 0, medium: 2, high: 3, "very-high": 4 };
  const index = saved.autonomy ? AUTONOMY_LEVELS.findIndex(p => p.code === saved.autonomy) : legacy[saved.ask_before_merging_at ?? "medium"];
  const profile = AUTONOMY_LEVELS[index];
  return { index, merge: saved.ask_before_merging_at ?? "medium", act: saved.ask_before_acting_at ?? profile.act, deploy: saved.automatic_deploys ?? saved.autonomy === "yolo" };
}
export function autonomyOverrides(index: number, merge: RiskCode, act: RiskCode, deploy: boolean): string[] {
  const profile = AUTONOMY_LEVELS[index];
  const name = (code: RiskCode) => ({ low: "Low", medium: "Medium", high: "High", "very-high": "Very high" })[code];
  return [merge !== profile.merge ? `Merges: ask at ${name(merge)}` : "", act !== profile.act ? `Other actions: ask at ${name(act)}` : "", deploy !== profile.deploy ? `Automatic deploys: ${deploy ? "on" : "off"}` : ""].filter(Boolean);
}
/** True while the saved policy is still the default nobody chose: no profile picked and no override set. */
export function untouchedAutonomy(saved: RiskSettings): boolean {
  return !saved.autonomy && (saved.ask_before_merging_at ?? "medium") === "medium" && saved.ask_before_acting_at == null && saved.automatic_deploys == null;
}
