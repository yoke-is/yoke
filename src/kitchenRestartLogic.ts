import type { AgentState, KitchenStatus, UiError } from "./logic";

/** What the window says about a project's agents while Yoke starts their kitchen again after it went
 *  down on its own (a Mac restart ends every kitchen): starting, or it couldn't; or that it stays
 *  down, with its agents saved or, once closed, with none. Kitchen's own error is only in `details`. */
export type Restart = { state: "starting" } | { state: "failed"; details: string } | { state: "off"; saved: boolean; details: string };

export function restartOf(st: KitchenStatus | UiError | "loading" | undefined): Restart | null {
  if (!st || st === "loading" || !("kind" in st)) return null;
  if (st.kind === "restarting") return { state: "starting" };
  if (st.kind === "restart_failed") return { state: "failed", details: st.details ?? st.message };
  if (st.kind === "not_running" || st.kind === "kitchen_closed") return { state: "off", saved: st.kind === "not_running", details: st.details ?? st.message };
  return null;
}

/** A project's Concierge whose process ended while its kitchen stayed up, as closing the terminal it
 *  ran in does: messages to it are refused. */
export const exitedConcierge = (a: AgentState): boolean => a.role === "sous" && a.state === "exited";

/** Whether a project's Concierge isn't running, from its status. */
export const conciergeOff = (st: KitchenStatus | UiError | "loading" | undefined): boolean =>
  restartOf(st)?.state === "off" || (!!st && st !== "loading" && !("kind" in st) && st.agents.some(exitedConcierge));

export const RESTART_STARTING = "This project's agents are starting again.";
export const RESTART_FAILED = "Yoke couldn't start this project's agents again.";
export const NOT_RUNNING = "This project's agents aren't running.";
/** Why there is no button to start them, where that Mac's Kitchen has no `resume-only`: `kitchen open
 *  --resume` can replace a saved agent with a new one. */
export const NO_SAFE_RESTART = "This version of Yoke can't restart them safely yet.";

/** Where asking that Mac failed; it is asked again. */
export const START_UNCHECKED = "Yoke couldn't check whether it can start them. It will check again in a few seconds.";

/** The same, for another Mac's agents as a project's panel lists them. */
export const macRestartSays = (r: Restart, host: string): string =>
  r.state === "starting" ? `Agents on ${host} are starting again.` : r.state === "off" ? `Agents on ${host} aren't running.` : `Yoke couldn't start the agents on ${host} again.`;
