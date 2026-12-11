// What the version label says about updates. Automatic checks speak only when an
// update is ready; a click on the version always gets an answer.

export type Outcome = { kind: "up-to-date" } | { kind: "ready"; version: string } | { kind: "error"; message: string };

export type UpdateState =
  | { phase: "idle" }
  | { phase: "checking"; manual: boolean }
  | { phase: "done"; manual: boolean; outcome: Outcome }
  | { phase: "restarting" };

export interface UpdateNote {
  text: string | null;
  tone: "muted" | "ready" | "error";
  restart: boolean;
}

const quiet: UpdateNote = { text: null, tone: "muted", restart: false };

export function updateNote(s: UpdateState): UpdateNote {
  switch (s.phase) {
    case "idle":
      return quiet;
    case "checking":
      return s.manual ? { text: "Checking…", tone: "muted", restart: false } : quiet;
    case "restarting":
      return { text: "Restarting…", tone: "muted", restart: false };
    case "done": {
      const o = s.outcome;
      if (o.kind === "ready") return { text: `v${o.version} is ready`, tone: "ready", restart: true };
      if (!s.manual) return quiet;
      return o.kind === "up-to-date"
        ? { text: "Up to date", tone: "muted", restart: false }
        : { text: `Couldn't update: ${o.message}`, tone: "error", restart: false };
    }
  }
}

/** The state when a check starts: a click shows "Checking…"; a launch check stays quiet; and
 *  nothing starts once a restart is under way. */
export function startCheck(current: UpdateState, manual: boolean): UpdateState | null {
  if (current.phase === "restarting") return null;
  return manual || current.phase === "idle" ? { phase: "checking", manual } : current;
}

/** The state after a check finishes. A click that is still waiting keeps the answer visible
 *  even when an automatic check returns first. */
export function afterCheck(current: UpdateState, manual: boolean, outcome: Outcome): UpdateState {
  if (current.phase === "restarting") return current;
  const shown = manual || (current.phase === "checking" && current.manual);
  return { phase: "done", manual: shown, outcome };
}

/** Whether the timer stalled for several ticks, which means the Mac slept and has just woken. */
export function woke(now: number, lastTick: number, tick: number): boolean {
  return now - lastTick > 3 * tick;
}

/** Whether a background check is due: `every` has passed since the last check, or a wake. */
export function checkDue(now: number, lastCheck: number, lastTick: number, every: number, tick: number): boolean {
  return now - lastCheck >= every || woke(now, lastTick, tick);
}

/** The "last check" to record after the `failures`-th automatic check in a row fails (counted
 *  afresh from each wake), so the next one comes `retry` later rather than a whole interval:
 *  just after a wake, the network may not be back yet. From the fourth, the full interval, so
 *  a broken release isn't downloaded every few minutes. */
export function failedCheckBase(now: number, every: number, retry: number, failures: number): number {
  return failures > 3 ? now : now - every + Math.min(retry, every);
}

/** The version the update prompt offers: a ready update, unless "Later" set that version aside. */
export function promptFor(s: UpdateState, dismissed: string | null): string | null {
  return s.phase === "done" && s.outcome.kind === "ready" && s.outcome.version !== dismissed ? s.outcome.version : null;
}
