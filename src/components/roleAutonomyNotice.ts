// After an update, a host with invited people is told, once, how far agents go for them by role.
import { call, render, setMode } from "../app";
import type { RiskSettings } from "../autonomyLogic";
import { button, h } from "../dom";
import { focusSettingsSection } from "../settings";
import { closeX } from "./closeX";

export const ROLE_AUTONOMY_KEY = "yoke.role-autonomy.shown";
interface Told { yolo: boolean; agents: string[]; merges: boolean }
let pending: Told | null = null;
let marked = false;

function shownBefore(): boolean {
  // Without storage the card could come back every update, so it stays away.
  try { return localStorage.getItem(ROLE_AUTONOMY_KEY) !== null; } catch { return true; }
}

/** Called when What's new opens by itself at launch, i.e. right after an update. */
export async function tellRoleAutonomyAfterUpdate() {
  if (pending || shownBefore()) return;
  let settings: { risk_levels?: RiskSettings; risk_levels_error?: string | null; agents_held_from_yolo?: string[]; people_invited?: boolean };
  try { settings = await call("get_settings"); } catch { return; }
  if (!settings?.risk_levels || settings.risk_levels_error || shownBefore()) return;
  if (!settings.people_invited) return;
  const levels = settings.risk_levels;
  const told = {
    yolo: levels.autonomy === "yolo",
    agents: settings.agents_held_from_yolo ?? [],
    merges: levels.owner_merges !== false && (levels.ask_before_merging_at ?? "medium") !== "low" && levels.ask_before_acting_at !== "low",
  };
  if (!told.yolo && !told.agents.length && !told.merges) return;
  pending = told;
  render();
}

/** The card, unless something else (What's new, an update prompt) is in its place. Seen once, it never returns. */
export function roleAutonomyNotice(covered: boolean): HTMLElement | null {
  if (!pending || covered) return null;
  if (!marked) {
    marked = true;
    try { localStorage.setItem(ROLE_AUTONOMY_KEY, new Date().toISOString()); } catch { /* shownBefore() already refuses without storage */ }
  }
  const { yolo, agents, merges } = pending;
  const close = () => { pending = null; render(); };
  const lines = [
    yolo ? "At YOLO, Owners' requests go straight to your agents. Team leads' and Collaborators' wait for your Approve in your Inbox." : "",
    agents.length ? `Your own level is below YOLO, so other people's requests to agents you set to YOLO wait for you too: ${agents.join(", ")}.` : "",
    merges ? "A PR someone you invited asks for can merge without asking you, below the merge threshold for their role. You can turn that off under Fine-tune this level." : "",
  ].filter(Boolean);
  return h(
    "div",
    { class: "update-prompt autonomy-review", role: "region", "aria-label": "What agents do for people you invited" },
    closeX(close),
    h("p", {}, h("strong", {}, "What agents do for people you invited follows their role."), ` ${lines.join(" ")}`),
    h("div", { class: "actions" }, button("Open Autonomy settings", () => { close(); setMode({ kind: "settings" }); focusSettingsSection("Autonomy"); }, "btn primary")),
  );
}

/** Forget this window's card (isolated UI tests). */
export function resetRoleAutonomyNotice() { pending = null; marked = false; }
