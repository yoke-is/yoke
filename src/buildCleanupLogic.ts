// What the daily cleanup of finished build output (`build_cleanup_state`,
// src-tauri/src/build_cleanup.rs) did on each Mac, as lines a person reads.

import { ago } from "./agoLogic";

export interface CleanupRun {
  /** Seconds since 1970. */
  at: number;
  project: string;
  host: string;
  outcome: "done" | "stopped" | "failed";
  cleared: { worktree: string; folder: string }[];
  free_before: number | null;
  free_after: number | null;
  /** A worktree whose removal started and whose end wasn't seen. */
  unconfirmed: string | null;
  /** A checkout was left alone, since a project whose tasks aren't in Beads uses it. */
  left_alone?: boolean;
}
export interface CleanupState {
  pause: "stopped" | "autonomy" | "unreadable_autonomy" | null;
  /** How many folders qualify. */
  folders: number;
  /** The projects in Beads whose folder is left alone, since one that isn't uses it too. */
  left_out?: string[];
  /** A run is under way. */
  running: boolean;
  runs: CleanupRun[];
}

const PAUSED = {
  stopped: "Paused while everything is stopped.",
  autonomy: "Off: Autonomy asks before high-risk actions.",
  unreadable_autonomy: "Paused: Autonomy settings can't be read.",
};

export const cleanupStatus = (s: CleanupState): string =>
  s.pause ? `${PAUSED[s.pause]}${s.running ? " The run under way is still ending." : ""}` : `On, once a day.${s.running ? " It is running now." : s.runs.length ? "" : s.folders ? " It hasn't run yet." : " It checks folders whose projects all keep their tasks in Beads, and there are none yet."}${s.left_out?.length ? ` Left alone: ${s.left_out.join(", ")}. A project whose tasks aren't in Beads uses the same folder.` : ""}`;

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

export function runLine(r: CleanupRun, nowMs: number): string {
  const n = r.cleared.length;
  const cleared = `cleared ${n} folder${n === 1 ? "" : "s"}`;
  const what = r.outcome === "failed"
    ? `${n ? `${cleared}, but ` : ""}couldn't check everything. Yoke tries again later.`
    : r.outcome === "stopped" ? (n ? `${cleared}, then stopped.` : "stopped before it cleared a folder.")
    : n ? `${cleared}.` : "nothing to clear.";
  // What the disk itself reports, so it can be less than the folders' size.
  const disk = n && r.free_before !== null && r.free_after !== null
    ? ` Free disk went from ${gb(r.free_before)} to ${gb(r.free_after)}.` : "";
  const unsure = r.unconfirmed ? ` Yoke couldn't confirm the removal in ${r.unconfirmed.split("/").pop()}.` : "";
  const alone = r.left_alone ? " A checkout was left alone: a project whose tasks aren't in Beads uses it." : "";
  return `${r.project} on ${r.host === "local" ? "this Mac" : r.host}, ${ago(nowMs - r.at * 1000)}: ${what}${disk}${unsure}${alone}`;
}
