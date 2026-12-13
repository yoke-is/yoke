// What the version label says about updates. Background checks speak only when an
// update is ready; a click on the version always gets an answer.

export type Outcome = { kind: "up-to-date" } | { kind: "ready"; version: string } | { kind: "error"; message: string };

export type UpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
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
      return { text: "Checking…", tone: "muted", restart: false };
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

/** The state when a click starts a check: "Checking…", unless a restart is under way. */
export function startCheck(current: UpdateState): UpdateState | null {
  return current.phase === "restarting" ? null : { phase: "checking" };
}

/** The state after a check finishes. A click that is still waiting keeps the answer visible
 *  even when a background check reports first. */
export function afterCheck(current: UpdateState, manual: boolean, outcome: Outcome): UpdateState {
  if (current.phase === "restarting") return current;
  const shown = manual || current.phase === "checking";
  return { phase: "done", manual: shown, outcome };
}

/** The version the update prompt offers: a ready update, unless the popup’s X set that version aside. */
export function promptFor(s: UpdateState, dismissed: string | null): string | null {
  return s.phase === "done" && s.outcome.kind === "ready" && s.outcome.version !== dismissed ? s.outcome.version : null;
}
