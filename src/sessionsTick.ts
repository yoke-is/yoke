// The window supplies the clock; the core owns collection, consent and delivery.
import { call } from "./app";
import { memoryIdentity } from "./memoryIdentity";
import type { SessionTick } from "./sessionsLogic";

export const SESSIONS_MS = 60_000;
const lastTick = new Map<string, SessionTick>();
let identity = memoryIdentity();
let failure: string | null = null;
let running = false;

function current() {
  if (identity !== memoryIdentity()) {
    lastTick.clear();
    failure = null;
    identity = memoryIdentity();
  }
}
export function sessionTick(id: string) { current(); return lastTick.get(id); }
export function sessionError() { current(); return failure; }

export async function tickSessions() {
  current();
  if (running) return;
  const mine = identity;
  running = true;
  try {
    const got = await call<Record<string, SessionTick>>("sessions_tick");
    if (mine !== memoryIdentity()) return;
    lastTick.clear();
    failure = null;
    for (const [id, t] of Object.entries(got)) lastTick.set(id, t);
  } catch {
    if (mine !== memoryIdentity()) return;
    lastTick.clear();
    failure = "Couldn't read the latest session-sharing status. It will retry next minute.";
  } finally {
    running = false;
  }
}

export function startSessionTicks() {
  void tickSessions();
  window.setInterval(() => void tickSessions(), SESSIONS_MS);
}
