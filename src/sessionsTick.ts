// Every minute, the core reads the agents' terminal sessions of the projects opted in from
// Settings and sends their new lines to Sparkle in batches. The window only keeps the clock;
// the core decides what is read and sent.

import { call } from "./app";
import type { SessionTick } from "./sessionsLogic";

export const SESSIONS_MS = 60_000;

/** Project id → the latest round's result. */
export const lastTick = new Map<string, SessionTick>();
let running = false;

export async function tickSessions() {
  if (running) return;
  running = true;
  try {
    const got = await call<Record<string, SessionTick>>("sessions_tick");
    lastTick.clear();
    for (const [id, t] of Object.entries(got)) lastTick.set(id, t);
  } catch {
    // The next round tries again; Settings shows the last round that worked.
  } finally {
    running = false;
  }
}

export function startSessionTicks() {
  void tickSessions();
  window.setInterval(() => void tickSessions(), SESSIONS_MS);
}
