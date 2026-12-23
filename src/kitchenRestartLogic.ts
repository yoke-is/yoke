import type { KitchenStatus, UiError } from "./logic";

/** What the window says about a project's agents while Yoke starts their kitchen again after it went
 *  down on its own (a Mac restart ends every kitchen): starting, or it couldn't. Kitchen's own error
 *  is the failure's message, shown only in its details. */
export type Restart = { state: "starting" } | { state: "failed"; details: string };

export function restartOf(st: KitchenStatus | UiError | "loading" | undefined): Restart | null {
  if (!st || st === "loading" || !("kind" in st)) return null;
  if (st.kind === "restarting") return { state: "starting" };
  if (st.kind === "restart_failed") return { state: "failed", details: st.message };
  return null;
}

export const RESTART_STARTING = "This project's agents are starting again.";
export const RESTART_FAILED = "Yoke couldn't start this project's agents again.";

/** The same, for another Mac's agents as a project's panel lists them. */
export const macRestartSays = (r: Restart, host: string): string =>
  r.state === "starting" ? `Agents on ${host} are starting again.` : `Yoke couldn't start the agents on ${host} again.`;
