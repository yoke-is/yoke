// After an update, a host still on the autonomy default they never chose is asked, once, to look at it.
import { call, render, setMode } from "../app";
import { untouchedAutonomy, type RiskSettings } from "../autonomyLogic";
import { button, h } from "../dom";
import { focusSettingsSection } from "../settings";
import { closeX } from "./closeX";

export const AUTONOMY_REVIEW_KEY = "yoke.autonomy-review.shown";
let pending = false;
let marked = false;

function shownBefore(): boolean {
  // Without storage the card could come back every update, so it stays away.
  try { return localStorage.getItem(AUTONOMY_REVIEW_KEY) !== null; } catch { return true; }
}

/** Called when What's new opens by itself at launch, i.e. right after an update. */
export async function reviewAutonomyAfterUpdate() {
  if (pending || shownBefore()) return;
  let settings: { risk_levels?: RiskSettings; risk_levels_error?: string | null };
  try { settings = await call("get_settings"); } catch { return; }
  if (settings.risk_levels_error || !settings.risk_levels || !untouchedAutonomy(settings.risk_levels) || shownBefore()) return;
  pending = true;
  render();
}

/** The card, unless something else (What's new, an update prompt) is in its place. Seen once, it never returns. */
export function autonomyReviewCard(covered: boolean): HTMLElement | null {
  if (!pending || covered) return null;
  if (!marked) {
    marked = true;
    try { localStorage.setItem(AUTONOMY_REVIEW_KEY, new Date().toISOString()); } catch { /* shownBefore() already refuses without storage */ }
  }
  const close = () => { pending = false; render(); };
  return h(
    "div",
    { class: "update-prompt autonomy-review", role: "region", "aria-label": "Review your autonomy level" },
    closeX(close),
    h("p", {}, h("strong", {}, "Review your autonomy level."), " You're on Teammate, the default: agents ask before high-risk actions and before merging medium-risk work. Choose how much they should do on their own."),
    h("div", { class: "actions" }, button("Open Autonomy settings", () => { close(); setMode({ kind: "settings" }); focusSettingsSection("Autonomy"); }, "btn primary")),
  );
}

/** Forget this window's card (isolated UI tests). */
export function resetAutonomyReview() { pending = false; marked = false; }
