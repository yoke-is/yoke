// After an update, a host whose agents took everyone's requests at YOLO is told, once, whose wait now.
import { call, render, setMode } from "../app";
import type { RiskSettings } from "../autonomyLogic";
import { button, h } from "../dom";
import { focusSettingsSection } from "../settings";
import { closeX } from "./closeX";

export const ROLE_AUTONOMY_KEY = "yoke.role-autonomy.shown";
interface Told { yolo: boolean; agents: string[] }
let pending: Told | null = null;
let marked = false;

function shownBefore(): boolean {
  // Without storage the card could come back every update, so it stays away.
  try { return localStorage.getItem(ROLE_AUTONOMY_KEY) !== null; } catch { return true; }
}

/** Called when What's new opens by itself at launch, i.e. right after an update. */
export async function tellRoleAutonomyAfterUpdate() {
  if (pending || shownBefore()) return;
  let settings: { risk_levels?: RiskSettings; risk_levels_error?: string | null; agents_held_from_yolo?: string[] };
  try { settings = await call("get_settings"); } catch { return; }
  if (!settings?.risk_levels || settings.risk_levels_error || shownBefore()) return;
  const told = { yolo: settings.risk_levels.autonomy === "yolo", agents: settings.agents_held_from_yolo ?? [] };
  if (!told.yolo && !told.agents.length) return;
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
  const { yolo, agents } = pending;
  const close = () => { pending = null; render(); };
  const lines = [
    yolo ? "At YOLO, Owners' requests still go straight to your agents. Team leads' and Collaborators' now wait for your Approve in your Inbox." : "",
    agents.length ? `Your own level is below YOLO, so other people's requests to agents you set to YOLO now wait for you too: ${agents.join(", ")}.` : "",
  ].filter(Boolean);
  return h(
    "div",
    { class: "update-prompt autonomy-review", role: "region", "aria-label": "Requests that wait for you now" },
    closeX(close),
    h("p", {}, h("strong", {}, "More requests wait for you now."), ` ${lines.join(" ")}`),
    h("div", { class: "actions" }, button("Open Autonomy settings", () => { close(); setMode({ kind: "settings" }); focusSettingsSection("Autonomy"); }, "btn primary")),
  );
}

/** Forget this window's card (isolated UI tests). */
export function resetRoleAutonomyNotice() { pending = null; marked = false; }
