/** Setup's one question about autonomy: how much agents may do without asking. */
import { call } from "../app";
import { AUTONOMY_LEVELS, AUTONOMY_REVIEW_KEY, untouchedAutonomy, type AutonomyCode, type RiskSettings } from "../autonomyLogic";
import { h } from "../dom";

/** What each offered level means to someone who has never used Yoke. YOLO isn't here: Settings says
 *  what turning it on allows, beside its own Save. */
const CHOICES: [level: AutonomyCode, say: string, more: string][] = [
  ["intern", "Ask me before changing anything", "They look into things and suggest what to do, then wait for you."],
  ["teammate", "Do everyday work, and ask me before anything risky", "They also ask before adding a change people would notice, and before putting anything online."],
  ["senior", "Do most work without asking", "They ask only before the riskiest changes, and before putting anything online."],
];
const DEFAULT: AutonomyCode = "teammate";

/** The saved levels, only while they are the default nobody chose. */
async function untouched(): Promise<RiskSettings | null> {
  const s = await call<{ risk_levels?: RiskSettings; risk_levels_error?: string | null } | null>("get_settings");
  if (s?.risk_levels_error) throw { message: s.risk_levels_error };
  return s?.risk_levels && untouchedAutonomy(s.risk_levels) ? s.risk_levels : null;
}

/** The question, or null when a level was already chosen on this Mac or can't be read. */
export async function setupAutonomy() {
  if (!(await untouched().catch(() => null))) return null;
  let pick = DEFAULT;
  const where = h("p", { class: "note" });
  const draw = () => (where.textContent = `You can change this any time in Settings, under Autonomy, where this choice is called ${AUTONOMY_LEVELS.find((l) => l.code === pick)!.name}.`);
  const element = h("fieldset", { class: "setup-autonomy" },
    h("legend", {}, "How much may your agents do without asking you?"),
    ...CHOICES.map(([level, say, more]) => {
      const radio = h("input", { type: "radio", name: "setup-autonomy", value: level, ...(level === pick ? { checked: "" } : {}) });
      radio.addEventListener("change", () => { pick = level; draw(); });
      return h("label", {}, radio, h("span", {}, h("b", {}, say), h("span", { class: "note" }, more)));
    }),
    where);
  draw();
  return {
    element,
    /** Keep the answer. The default is left unsaved, as it is for someone who skips; so is any pick
     *  once `wanted` says no, or once a level was chosen elsewhere meanwhile. */
    async save(wanted: () => boolean) {
      const level = AUTONOMY_LEVELS.find((l) => l.code === pick)!;
      const now = pick === DEFAULT ? null : await untouched();
      if (!wanted()) return;
      if (pick !== DEFAULT) {
        if (!now) return;
        await call("set_risk_levels", { definitions: { ...now, autonomy: level.code, ask_before_merging_at: level.merge, ask_before_acting_at: level.act, automatic_deploys: level.deploy } });
      }
      // Asked and answered here, so an update doesn't ask again.
      try { localStorage.setItem(AUTONOMY_REVIEW_KEY, new Date().toISOString()); } catch { /* then an update may ask once more */ }
    },
  };
}
