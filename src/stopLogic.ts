/** The global stop's state, as the Rust core reports it. */
export interface StopState {
  stopped: boolean;
  /** Milliseconds since the epoch. */
  at?: number;
  /** What stopped it: "key" (⌘. or ⌃⌥⌘.), "button", "menu", or "unreadable" when the saved stop
   *  couldn't be read. Only "unreadable" changes what the bar says. */
  by?: string;
  /** What keeps running while stopped. */
  running: string[];
  /** False when the stop couldn't be saved, so a relaunch won't stay stopped. */
  saved: boolean;
  /** Whether ⌃⌥⌘. works system-wide; false when macOS refused it. */
  global_key: boolean;
}

/** Settings' lines about stopping: how, what still runs, and whether macOS took the key. */
export function stopNote(s: StopState | null): string[] {
  const rest =
    "In Yoke's window ⌘. does the same, and so do Stop in the toolbar and Stop Everything in the Yoke menu. Pressing it again changes nothing; Resume is on the red bar, which names anything still running. Your own terminals keep running.";
  if (s && !s.global_key) {
    return [
      `⌃⌥⌘. stops everything Yoke runs while Yoke is in front. ${rest}`,
      "macOS didn't give Yoke ⌃⌥⌘. for the whole Mac: another app may use it.",
    ];
  }
  return [`⌃⌥⌘. stops everything Yoke runs, from anywhere on this Mac. ${rest}`];
}

/** The bar's heading: everything only once nothing but the person's terminals still runs. */
export function stopTitle(s: StopState): string {
  return s.running.every((r) => r === "Terminals") ? "Everything is stopped" : "Not everything stopped";
}

/** "since 9:41", in the person's own clock. */
export function stopSince(at: number | undefined): string {
  if (!at) return "";
  return `since ${new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

/** The bar's line: nothing new starts, and what still runs, named. */
export function stopLine(s: StopState): string {
  const why = s.by === "unreadable" ? "Yoke couldn't read its saved stop, so it stays stopped. " : "";
  const running = s.running.length ? ` Still running: ${listed(s.running)}.` : "";
  const unsaved = s.saved ? "" : " The stop couldn't be saved, so restarting Yoke won't keep it.";
  return `${why}Nothing new starts.${running}${unsaved}`;
}

function listed(xs: string[]): string {
  return xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** ⌘. stops everything. */
export function isStopKey(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  return e.key === "." && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
}

/** What a failed step says: a refusal while stopped names Resume, anything else is `otherwise`. */
export function failedWhileStopped(e: unknown, otherwise: string): string {
  const err = e as { kind?: unknown; message?: unknown } | null | undefined;
  return err && typeof err === "object" && err.kind === "stopped" && typeof err.message === "string" ? err.message : otherwise;
}
