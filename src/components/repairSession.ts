// Fix with Claude: whether it can be offered for a project's agents, which sessions are open, and
// what the window says of one. The session itself is a tab of the terminal drawer, or in Terminal.
import { listen } from "@tauri-apps/api/event";
import { call, render, showNotice, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { agentsUp } from "../kitchenRestartLogic";
import { isRemote, type Project, type UiError } from "../logic";
import { browserGuest } from "../platform";

/** An open session (`Shown` in src-tauri/src/repair_session.rs). */
export type RepairSession = { id: string; project: string; place: { drawer: { terminal: number } } | "terminal" };

let sessions: RepairSession[] = [];
/** The projects whose session has a tab in this window's drawer. */
export const repairTabs = new Set<string>();
/** Each project's offer, asked for once while its agents are down; undefined until it answers. */
const offers = new Map<string, boolean | undefined>();

export const repairOf = (p: Project): RepairSession | undefined => sessions.find((s) => s.project === p.id);

/** Whether Fix with Claude can run for `p`'s agents: undefined while Yoke checks the Claude Code on
 *  this Mac, which takes some seconds the first time. */
export function canFix(p: Project): boolean | undefined {
  if (browserGuest || isRemote(p.kitchen.host)) return false;
  if (!offers.has(p.id)) {
    offers.set(p.id, undefined);
    void call<boolean>("repair_offered", { id: p.id }).then((can) => can === true, () => false).then((can) => {
      // Asked for again, or its agents came back, meanwhile.
      if (!offers.has(p.id)) return;
      offers.set(p.id, can);
      render();
    });
  }
  return offers.get(p.id);
}

/** Ask again at the next draw: what it goes by may have changed. */
export const forgetOffer = (project: string) => void offers.delete(project);

export function openRepair(p: Project) {
  void import("./terminalDrawer").then((d) => d.openRepairTab(p));
}

/** Close `s`, and everything it started. */
export async function closeRepair(s: RepairSession) {
  try {
    await call("repair_close", { id: s.id });
  } catch (e) {
    showNotice(`Couldn't close Fix with Claude: ${(e as UiError).message ?? String(e)}`);
  }
}

/** The button that opens it, `main` when it is the one to press. */
export function fixButton(p: Project, place: string, main: boolean): HTMLButtonElement {
  return withContext(focusKeyed(button("Fix with Claude", () => openRepair(p), main ? "btn primary" : "btn"), `restart-claude:${place}:${p.id}`), controlContext(`Open Claude Code to find out why ${p.name}'s agents aren't running`, p));
}

const OPEN = "Fix with Claude is open. Yoke won't start these agents until you say yes there, or close it.";
const OPEN_IN_TERMINAL = "Fix with Claude is open in Terminal. Yoke won't start these agents until you say yes in Yoke, or close it.";
const BACK = "Your agents are running again.";
/** They run, but their Concierge can't take work yet: neither of the others would be true. */
const NOT_READY = "Fix with Claude is open. These agents are running, but their Concierge isn't ready.";

/** What the agents panel and the chat (`place`) say while a session is open for `p`; null otherwise.
 *  That the agents are back goes by their own status, never by what the session says. */
export function repairNote(p: Project, place: string): HTMLElement | null {
  const s = repairOf(p);
  if (!s) return null;
  const up = agentsUp(state.status.get(p.id));
  const back = up === "yes";
  const says = back ? BACK : up === "not_ready" ? NOT_READY : s.place === "terminal" ? OPEN_IN_TERMINAL : OPEN;
  const act = (label: string, main: boolean, run: () => void) =>
    withContext(focusKeyed(button(label, run, main ? "btn primary" : "btn"), `repair-${label}:${place}:${p.id}`), controlContext(`${label}: Fix with Claude for ${p.name}'s agents`, p));
  return h("div", { class: "note restart-off repair-open" },
    h("p", { role: "status" }, says),
    h("div", { class: "restart-acts" },
      s.place !== "terminal" && repairTabs.has(p.id) && !back ? act("Show it", true, () => openRepair(p)) : null,
      act(back ? "Close" : "Close it", back, () => void closeRepair(s))));
}

async function refresh() {
  sessions = (await call<RepairSession[]>("repair_sessions").catch(() => null)) ?? sessions;
  render();
}

export function watchRepairSessions() {
  void listen("repair-sessions", () => void refresh());
  void refresh();
}
