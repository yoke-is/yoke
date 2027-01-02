import { isKitchenText } from "./kitchenWords";

/** One project kitchen, as the stop left it. */
export interface KitchenStop {
  host: string;
  name: string;
  id?: string;
  /** Whether it ran when the stop first reached it; absent while its host never answered. */
  before?: "running" | "suspended";
  result: "pending" | "suspended" | "running" | "unreachable";
  problem?: string;
}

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
  /** Each project kitchen and where the stop left it. */
  kitchens?: KitchenStop[];
  /** Local cleanup is complete, every kitchen has answered and nothing is finishing: Resume may run. */
  settled?: boolean;
  /** Work that had begun and can't be called back, which Stop waits for. */
  finishing?: string[];
  /** A pass over the project kitchens has finished during this stop. */
  checked?: boolean;
  /** Why the project kitchens couldn't be found. */
  kitchens_problem?: string;
  /** Kitchens the last Resume couldn't reopen, with why. */
  not_reopened?: string[];
  /** When the oldest of those failed, in milliseconds since the epoch. */
  not_reopened_at?: number;
  /** Kitchens Yoke stopped and left suspended because no project uses them any more. */
  left_suspended?: string[];
  /** False when the stop couldn't be saved, so a relaunch won't stay stopped. */
  saved: boolean;
  /** Whether ⌃⌥⌘. works system-wide; false when macOS refused it. */
  global_key: boolean;
  /** While stopped: this Mac's node hasn't confirmed Stop, so its agents may still run. */
  node_unconfirmed?: boolean;
}

/** Settings' lines about stopping: how, what still runs, and whether macOS took the key. */
export function stopNote(s: StopState | null): string[] {
  const rest =
    "In Yoke's window ⌘. does the same. Emergency Stop… (⌘⇧.) in the Yoke menu asks you to confirm first; Stop Everything there stops immediately. Pressing it again changes nothing; Resume is on the red bar, which names anything still running. Your own terminals keep running.";
  if (s && !s.global_key) {
    return [
      `⌃⌥⌘. stops everything Yoke runs while Yoke is in front. ${rest}`,
      "macOS didn't give Yoke ⌃⌥⌘. for the whole Mac: another app may use it.",
    ];
  }
  return [`⌃⌥⌘. stops everything Yoke runs, from anywhere on this Mac. ${rest}`];
}

/** After a Resume: the kitchens it couldn't reopen, and the ones it left suspended because no
 *  project uses them any more. */
export function afterResume(s: StopState, now = Date.now()): string[] {
  const lines: string[] = [];
  const failed = (s.not_reopened ?? []).map(plainFailure);
  const when = s.not_reopened_at ? ` (${failedWhen(s.not_reopened_at, now)})` : "";
  if (failed.length) lines.push(`Resumed, but couldn't reopen${when}: ${failed.join("; ")}`);
  const left = s.left_suspended ?? [];
  if (left.length) lines.push(`No project uses ${left.join(", ")} any more, so ${left.length === 1 ? "it stays" : "they stay"} suspended.`);
  return lines;
}

/** A failed reopen, "yoke on imac: why". When the Mac couldn't be reached, ssh's own words
 *  ("can't reach imac: ssh: Could not resolve hostname imac.local") become "Yoke couldn't reach
 *  imac". */
function plainFailure(line: string): string {
  const m = /^(.* on (.+?)): can't reach /.exec(line);
  if (m) return `${m[1]}: Yoke couldn't reach ${m[2]}`;
  const named = /^(.*? on [^\s:]+): /.exec(line);
  return named && isKitchenText(line) ? `${named[1]}: its agents couldn't start again` : line;
}

/** When a saved failure happened, by the local calendar: "today at 3:06 PM", "yesterday at
 *  3:06 PM", or "Dec 12 at 3:06 PM" (with the year once it isn't this one). */
export function failedWhen(at: number, now: number): string {
  const then = new Date(at);
  const time = then.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const today = new Date(now);
  const days = Math.round((day(today) - day(then)) / 86_400_000);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `yesterday at ${time}`;
  const date = then.toLocaleDateString([], { month: "short", day: "numeric", ...(then.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
  return `${date} at ${time}`;
}

/** The bar's heading: everything only once nothing but the person's terminals still runs and
 *  every project kitchen has been checked and is suspended. */
export function stopTitle(s: StopState): string {
  const kitchens = s.settled !== false && s.checked !== false && !s.kitchens_problem && (s.kitchens ?? []).every((k) => k.result === "suspended");
  return kitchens && !s.node_unconfirmed && s.running.every((r) => r === "Terminals") ? "Everything is stopped" : "Not everything stopped";
}

/** The bar's line for this Mac's node while it hasn't taken Stop. Yoke asks again by itself. */
export function nodeUnconfirmed(s: StopState): string | null {
  return s.stopped && s.node_unconfirmed ? "Agents on this Mac's node may still run: it hasn't confirmed Stop yet. Yoke keeps asking." : null;
}

/** The bar's line for work that had begun before Stop, which Resume waits for. */
export function stopWaitsFor(s: StopState): string | null {
  return s.stopped && s.finishing?.length ? `Stop is waiting for ${listed(s.finishing)} to end. You can Resume after that.` : null;
}

/** One kitchen's line on the bar. */
export function kitchenLine(k: KitchenStop): string {
  const where = k.host === "local" ? k.name : `${k.name} on ${k.host}`;
  const why = k.problem && !isKitchenText(k.problem) ? ` (${k.problem})` : "";
  switch (k.result) {
    case "pending":
      return `${where}: stopping…`;
    case "suspended":
      return k.before === "suspended" ? `${where}: was already suspended, and stays so on Resume${why}` : `${where}: suspended${why}`;
    case "running":
      return `${where}: still running${why}`;
    case "unreachable":
      return `${where}: couldn't be reached${why}`;
  }
}

/** The bar's line about the kitchens as a whole, when they weren't all reached: why, or that
 *  none has been checked yet (after a saved stop Yoke couldn't read, or one from before). Null
 *  while a check runs or once one has. */
export function kitchensUnchecked(s: StopState): string | null {
  if (s.kitchens_problem) return `Agents may still run: ${isKitchenText(s.kitchens_problem) ? "Yoke couldn't check every project" : s.kitchens_problem}`;
  if (s.settled === false || s.checked !== false) return null;
  return "Agents may still run: their swarms haven't been stopped yet.";
}

/** A kitchen the stop didn't suspend can be asked again. */
export function canRetry(k: KitchenStop): boolean {
  return k.result === "running" || k.result === "unreachable";
}

/** Resume waits for Stop to finish. */
export function canResume(s: StopState): boolean {
  return s.settled !== false;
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
