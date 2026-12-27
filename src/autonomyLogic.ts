export type RiskCode = "low" | "medium" | "high" | "very-high";
export const AUTONOMY_LEVELS = [
  { code: "intern", name: "Intern", description: "Research and propose a plan; ask before taking action or merging.", merge: "low", act: "low", deploy: false },
  { code: "apprentice", name: "Apprentice", description: "Handle low-risk work; ask before changing product behavior or merging it.", merge: "medium", act: "medium", deploy: false },
  { code: "teammate", name: "Teammate", description: "Choose reversible approaches; ask before high-risk actions and medium-risk merges.", merge: "medium", act: "high", deploy: false },
  { code: "senior", name: "Senior", description: "Handle reversible work and medium-risk merges; ask before high-risk merges and every deploy.", merge: "high", act: "very-high", deploy: false },
  { code: "yolo", name: "YOLO", description: "Merge and deploy reversible work automatically; always ask before unrecoverable loss or irreversible commitments.", merge: "very-high", act: "very-high", deploy: true },
] as const;
/** Put an autonomy slider at level `index`: its handle and the ink up to it (`.autonomy-slider`). */
export function slideTo(slider: HTMLInputElement, index: number) {
  slider.value = String(index);
  slider.style.setProperty("--at", String(index / (AUTONOMY_LEVELS.length - 1)));
}
export type AutonomyCode = typeof AUTONOMY_LEVELS[number]["code"];
export interface RiskSettings {
  low: string; medium: string; high: string; very_high: string;
  ask_before_merging_at?: RiskCode;
  autonomy?: AutonomyCode | null;
  ask_before_acting_at?: RiskCode | null;
  automatic_deploys?: boolean | null;
  /** At YOLO, whether a PR an Owner asked for merges under the threshold without asking the host; unset is yes. */
  owner_merges?: boolean | null;
  /** Whether other people in a project someone else runs can task this person's own agents without
   *  asking them; unset goes by the level, where only YOLO lets them. */
  others_task?: boolean | null;
}
export function autonomyState(saved: RiskSettings) {
  const legacy = { low: 0, medium: 2, high: 3, "very-high": 4 };
  const index = saved.autonomy ? AUTONOMY_LEVELS.findIndex(p => p.code === saved.autonomy) : legacy[saved.ask_before_merging_at ?? "medium"];
  const profile = AUTONOMY_LEVELS[index];
  return { index, merge: saved.ask_before_merging_at ?? "medium", act: saved.ask_before_acting_at ?? profile.act, deploy: saved.automatic_deploys ?? saved.autonomy === "yolo", owners: saved.autonomy === "yolo" && saved.owner_merges !== false, others: saved.others_task ?? saved.autonomy === "yolo" };
}
export function autonomyOverrides(index: number, merge: RiskCode, act: RiskCode, deploy: boolean, owners: boolean, others: boolean): string[] {
  const profile = AUTONOMY_LEVELS[index];
  const name = (code: RiskCode) => ({ low: "Low", medium: "Medium", high: "High", "very-high": "Very high" })[code];
  return [merge !== profile.merge ? `Merges: ask at ${name(merge)}` : "", act !== profile.act ? `Other actions: ask at ${name(act)}` : "", deploy !== profile.deploy ? `Automatic deploys: ${deploy ? "on" : "off"}` : "", profile.code === "yolo" && !owners ? "Merges Admins ask for: wait for you" : "", others !== (profile.code === "yolo") ? `Messages to your own agents: ${others ? "start at once" : "wait for you"}` : ""].filter(Boolean);
}
/** True while the saved policy is still the default nobody chose: no profile picked and no override set. */
export function untouchedAutonomy(saved: RiskSettings): boolean {
  return !saved.autonomy && (saved.ask_before_merging_at ?? "medium") === "medium" && saved.ask_before_acting_at == null && saved.automatic_deploys == null;
}
/** Set in localStorage once this Mac was asked about its autonomy level, so no update asks again. */
export const AUTONOMY_REVIEW_KEY = "yoke.autonomy-review.shown";
/** One autonomy level's agent instructions, as `get_settings` sends them. */
export interface LevelInstructions { level: AutonomyCode; text: string; default: string; custom: boolean }
export type InstructionDrafts = Partial<Record<AutonomyCode, string>>;
/** What the Autonomy section shows for `level`: an unsaved edit, else the saved (or default) text. */
export function shownInstructions(levels: LevelInstructions[], drafts: InstructionDrafts, level: AutonomyCode): string {
  return drafts[level] ?? levels.find(l => l.level === level)?.text ?? "";
}
/** What Save sends for `level`: null when nothing changed, "" to go back to the generated
 *  default (an edit that matches it), else the host's own wording. */
export function instructionsToSave(levels: LevelInstructions[], drafts: InstructionDrafts, level: AutonomyCode): string | null {
  const draft = drafts[level], saved = levels.find(l => l.level === level);
  if (draft === undefined || !saved) return null;
  if (draft.trim() === "" || draft.trim() === saved.default.trim()) return saved.custom ? "" : null;
  return draft.trim() === saved.text.trim() ? null : draft;
}
