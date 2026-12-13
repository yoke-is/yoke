/** The global stop's state, as the Rust core reports it. */
export interface StopState {
  stopped: boolean;
  /** Milliseconds since the epoch. */
  at?: number;
  /** What stopped it: "key", "button", or "unreadable" when the saved stop couldn't be read. */
  by?: string;
  /** What keeps running while stopped. */
  running: string[];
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
  return `${why}Nothing new starts.${running}`;
}

function listed(xs: string[]): string {
  return xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** ⌘. stops everything. */
export function isStopKey(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  return e.key === "." && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
}
