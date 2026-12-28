import { hasMoved } from "../movedProjects";

/** What `sync_project_tasks` answers: the Board's issue count after the sync and, for a GitHub
 *  sync, what Beads reported moving each way. */
export type GithubSync = { pulled: number; created: number; updated: number; pushed: number; conflicts: number };
/** `noted` is bd's `Error:` line from a sync that still finished. */
export type SyncOutcome = { issues: number; github: GithubSync | null; noted?: string | null };

/** The last sync of a project, as the Board shows it beside its sync button until the next one. */
export type LastSync = { at: number; words: string; failed: boolean };

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The outcome of a sync that finished, in words. */
export function syncDoneWords(label: string, outcome: SyncOutcome): string {
  const noted = outcome.noted ? ` Beads also reported an error: ${outcome.noted}` : "";
  return syncedWords(label, outcome) + noted;
}

function syncedWords(label: string, outcome: SyncOutcome): string {
  const board = `${count(outcome.issues, "issue")} on this Board.`;
  const g = outcome.github;
  if (!g) return `${label} complete. ${board}`;
  const moved: string[] = [];
  if (g.pulled) {
    const kinds = [g.created ? `${g.created} new` : "", g.updated ? `${g.updated} updated` : ""].filter(Boolean);
    moved.push(`pulled ${count(g.pulled, "issue")}${kinds.length ? ` (${kinds.join(", ")})` : ""}`);
  }
  if (g.pushed) moved.push(`pushed ${count(g.pushed, "issue")}`);
  if (g.conflicts) moved.push(`resolved ${count(g.conflicts, "conflict")}`);
  return `Synced with GitHub: ${moved.length ? moved.join(", ") : "nothing to pull or push"}. ${board}`;
}

/** The line beside the sync button: when the last sync ran, and how it ended. */
export function lastSyncLine(last: LastSync, clock: (at: number) => string = syncClock): string {
  return `${clock(last.at)}: ${last.words}`;
}

/** The time of a sync from today, or its day and time when it was earlier: the line is kept
 *  across relaunches. */
export function syncClock(at: number, now = Date.now(), locale?: string): string {
  const when = new Date(at);
  const time = when.toLocaleTimeString(locale ?? [], { hour: "numeric", minute: "2-digit" });
  return when.toDateString() === new Date(now).toDateString()
    ? time
    : `${when.toLocaleDateString(locale ?? [], { month: "short", day: "numeric" })}, ${time}`;
}

const KEY = "yoke.boardSync.";

/** The last sync saved for `project`, so the line beside the button survives a relaunch. */
export function loadLastSync(project: string, storage: Storage | undefined = globalThis.localStorage): LastSync | null {
  try {
    const v = JSON.parse(storage?.getItem(KEY + project) ?? "null") as LastSync | null;
    return v && typeof v.at === "number" && typeof v.words === "string" ? { at: v.at, words: v.words, failed: !!v.failed } : null;
  } catch {
    return null;
  }
}

/** Not for a project that moved to its server: what Beads says of an error can quote a task. */
export function saveLastSync(project: string, last: LastSync, storage: Storage | undefined = globalThis.localStorage) {
  if (hasMoved(project)) return;
  try {
    storage?.setItem(KEY + project, JSON.stringify(last));
  } catch {
    // A full or refused store only loses the line after a relaunch.
  }
}

export function forgetLastSync(project: string, storage: Storage | undefined = globalThis.localStorage) {
  storage?.removeItem(KEY + project);
}
