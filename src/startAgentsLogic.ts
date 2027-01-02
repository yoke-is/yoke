/** Start agents: how a press ended, and the words and the main button for one that didn't work. The
 *  words go by the code alone; Kitchen's own text is only ever shown under Details. */

import { NO_SAFE_RESTART, versionSays } from "./kitchenRestartLogic";

/** What `start_agents` answers (`Started` in src-tauri/src/agents_start.rs). */
export type Pressed =
  | { state: "up" | "busy"; attempt: string | null }
  | { state: "refused"; code: string; text: string }
  | { state: "mismatch" | "unreachable" | "unknown" | "failed"; problem: string }
  | { state: "unsupported" | "stopped" };

/** What fixes the cause, when Yoke can do it or open the place for it. */
export type Fix = "sign_in" | "space" | "claude";

export const FIX_LABELS: Record<Fix, string> = {
  sign_in: "Sign in to Claude",
  space: "Free up space",
  claude: "Install Claude Code",
};

/** `version`: the agents are from another version than their Mac's Kitchen, so they may be running. */
export type StartProblem = { says: string; fix: Fix | null; details: string; version?: boolean };

/** Kitchen's codes and Yoke's own `disk_full` and `supervisor_older`; `mac` is "this Mac", or the other Mac's name. */
const REFUSALS: Record<string, { says: (mac: string) => string; fix?: Fix; version?: boolean }> = {
  disk_full: { says: (mac) => `The disk on ${mac} is almost full, so these agents couldn't save their work. Free up at least 1 GB, then try again.`, fix: "space" },
  stopped: { says: () => "These agents are on hold, so they can't start. Whoever put them on hold has to lift it first." },
  suspended: { says: () => "Something else paused these agents while they were starting. Try again when you want them back." },
  closed: { says: () => "These agents were closed for good, so there are none left to start." },
  nothing_saved: { says: () => "This project has no saved Concierge to bring back." },
  folder_missing: { says: (mac) => `The project's folder can't be opened on ${mac}. If it's on a disk that isn't connected, connect it, then try again.` },
  runtime_missing: { says: (mac) => `Claude Code isn't installed on ${mac}. Install it, then try again.`, fix: "claude" },
  conversation_missing: { says: () => "The Concierge's saved conversation can't be found. If it's on a disk that isn't connected, connect it, then try again." },
  conversation_unreadable: { says: () => "The Concierge's saved conversation can't be read. Check that its disk is connected and that you can open its files, then try again." },
  not_signed_in: { says: (mac) => `The Claude account these agents use is signed out on ${mac}. Sign in, then try again.`, fix: "sign_in" },
  binding_mismatch: { says: (mac) => `Claude is signed in to a different account on ${mac} than the one these agents used. Sign in to that one, then try again.`, fix: "sign_in" },
  binding_unknown: { says: () => "Yoke cannot confirm the account or finish a change for this saved conversation, so it did not guess. File a ticket from Help to finish recovery safely." },
  version_unsupported: { says: (mac) => versionSays(true, mac), version: true },
  supervisor_older: { says: (mac) => versionSays(false, mac), version: true },
  survivor_unknown: { says: () => "One of these agents is still running, and Yoke can't tell which. Starting them now could run it twice." },
  start_timed_out: { says: () => "The Concierge didn't come back within a minute, so Yoke undid the start. Try again." },
  lead_not_ready: { says: () => "The Concierge has not confirmed it can take work. Its saved conversation is kept. Try again when it is ready." },
  lead_blocked: { says: () => "The Concierge is back and waiting for attention. Answer its prompt in Agents, then try again to hand out waiting work." },
  lead_paused: { says: () => "The Concierge is back but paused. Resolve its pause in Agents, then try again to hand out waiting work." },
  repair_open: { says: () => "Fix with Claude is open for these agents. Say yes there when it asks to start them, or close it first." },
  still_exiting: { says: () => "These agents are still closing. Wait a minute, then try again." },
};

/** The same for a login someone added to Yoke, which the sign-in button doesn't reach. */
const SAVED_LOGIN = " If they use an account you added to Yoke, sign in from Settings → Accounts.";

/** What a press that didn't bring the agents back says; null once they are back. `host` is the other
 *  Mac they are on, or null: a fix acts on this Mac, so there it is only in the words. */
export function startProblem(r: Pressed, host: string | null): StartProblem | null {
  const mac = host ?? "this Mac";
  const say = (says: string, details = "", fix: Fix | null = null): StartProblem => ({ says, fix: host ? null : fix, details });
  switch (r.state) {
    case "up": return null;
    case "refused": {
      const known = Object.hasOwn(REFUSALS, r.code) ? REFUSALS[r.code] : null;
      if (!known) return say("Yoke couldn't start these agents. They are saved as they were.", r.text || r.code);
      return { ...say(known.says(mac) + (known.fix === "sign_in" && !host ? SAVED_LOGIN : ""), r.text, known.fix), version: known.version };
    }
    case "busy": return say("These agents are already being started from somewhere else. Give it a minute.");
    case "mismatch": return say(`Yoke can't be sure which agents on ${mac} are this project's, so it started none.`, r.problem);
    case "unsupported": return say(NO_SAFE_RESTART);
    case "stopped": return say("Everything is stopped. Resume first.");
    case "unreachable": return say(`Yoke couldn't reach ${mac}, so nothing was started. Check that it's on and connected, then try again.`, r.problem);
    case "unknown": return say(`The connection to ${mac} dropped while these agents were starting, so Yoke doesn't know yet if they did. Try again to check.`, r.problem);
    case "failed": return say("Yoke couldn't start these agents.", r.problem);
  }
}
