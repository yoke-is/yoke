// Auto-retire: an agent idle with nothing queued for `delayMs` is clocked out
// by the host app. Kitchen gives no idle-since time, so the clock starts when
// Yoke first sees the agent idle and starts over on any work it sees, and after
// any gap in its readings (asleep, host unreachable) long enough to hide work.
// The host app has the last look: an agent with a job still running, a task in progress or an open
// pull request is kept, and looked at again every so often. So is one with a person's follow-up that
// Yoke still has to send again, for up to a day, and a build agent while there is a task it
// could take and its Mac isn't short on memory.
// Only agents of projects that opted in are retired.
// A kept (pinned) agent and the Concierge are never retired, nor, while its project has Keep
// improving on, the agent named improver: it sits idle between lessons by design, and kitchen
// pauses the improve schedule once it is gone.

import { hasWork } from "./agentLogic";
import type { AgentState } from "./logic";

export interface AutoRetire {
  on: boolean;
  delayMs: number;
  /** `project:cook` → when it was first seen idle, last seen at all, how long it waits when that
   *  isn't `delayMs`, and when the host app last looked and found it waiting. */
  idleSince: Map<string, { since: number; seen: number; wait?: number; looked?: number }>;
  kept: Set<string>;
  /** The projects whose agents may be retired; null until `optIn` has read or first set them. */
  projects: Set<string> | null;
  /** Staffing owns these clocks and their audit trail; do not show the separate auto-retire timer. */
  staffed?: Set<string>;
}

export const DEFAULT_DELAY_MS = 2 * 60_000;
/** The least a reviewer, or an agent whose role is bare, is given. */
export const STANDBY_MS = 2 * 3600_000;
/** The default until version 2 of the saved settings, which any Keep saved along with the pin:
 *  read from an older save, it isn't a choice. */
const OLD_DEFAULT_MS = 2 * 3600_000;
/** One found waiting is looked at again this often: its job may have ended, or a read that failed work. */
const LOOK_AGAIN_MS = 10 * 60_000;
/** Readings further apart than this may have missed work: the clock starts over. */
export const GAP_MS = 5 * 60_000;
const SETTINGS = "yoke.autoRetire";
const KEPT = "yoke.kept";
const PROJECTS = "yoke.autoRetire.projects";
/** There while the host app may not have the Keep list as it is here. */
const KEPT_UNSENT = "yoke.kept.unsent";

export const clockKey = (project: string, cook: string) => `${project}:${cook}`;

/** The cook Keep improving keeps, by the exact name kitchen's improve check looks for. */
const IMPROVER = "improver";

/** Passed over like a kept agent: pinned, or the improver of a project that keeps improving. */
const spared = (s: AutoRetire, k: string, cook: string, improving: boolean) => s.kept.has(k) || (improving && cook === IMPROVER);

export function loadAutoRetire(store: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): AutoRetire {
  const s = JSON.parse(store?.getItem(SETTINGS) ?? "{}") as { on?: boolean; delayMs?: number; v?: number };
  const delayMs = s.v || s.delayMs !== OLD_DEFAULT_MS ? s.delayMs : undefined;
  const projects = store?.getItem(PROJECTS);
  return { on: s.on ?? true, delayMs: delayMs ?? DEFAULT_DELAY_MS, idleSince: new Map(), kept: new Set(JSON.parse(store?.getItem(KEPT) ?? "[]")), projects: projects ? new Set(JSON.parse(projects)) : null };
}

/** The projects that opted in. The first time, those are the ones already on this Mac, whose agents
 *  were being retired as the person set it; another Mac's agents, and any project added later, wait
 *  for the person to turn theirs on. */
export function optIn(s: AutoRetire, all: { id: string; kitchen: { host: string } }[], store: Pick<Storage, "setItem"> | undefined = globalThis.localStorage): Set<string> {
  if (!s.projects) {
    s.projects = new Set(all.filter((p) => p.kitchen.host === "local").map((p) => p.id));
    store?.setItem(PROJECTS, JSON.stringify([...s.projects]));
  }
  return s.projects;
}

/** Whether `project`'s idle agents are retired. */
export const retires = (s: AutoRetire, project: string) => s.on && !!s.projects?.has(project);

export function saveAutoRetire(s: AutoRetire, store: Pick<Storage, "setItem"> | undefined = globalThis.localStorage) {
  store?.setItem(SETTINGS, JSON.stringify({ on: s.on, delayMs: s.delayMs, v: 2 }));
  store?.setItem(KEPT, JSON.stringify([...s.kept]));
  if (s.projects) store?.setItem(PROJECTS, JSON.stringify([...s.projects]));
}

/** Whether the host app may still have an older Keep list, one from before a restart included. */
export const keptUnsent = (store: Pick<Storage, "getItem"> | undefined = globalThis.localStorage) => !!store?.getItem(KEPT_UNSENT);

export function setKeptUnsent(unsent: boolean, store: Pick<Storage, "setItem" | "removeItem"> | undefined = globalThis.localStorage) {
  if (unsent) store?.setItem(KEPT_UNSENT, "1");
  else store?.removeItem(KEPT_UNSENT);
}

/** How long the agent whose clock is `k` is left idle in all. */
export const waitOf = (s: AutoRetire, k: string) => s.idleSince.get(k)?.wait ?? s.delayMs;

/** Give the agent whose clock is `k` the long wait, from when it went idle. `looked`: when the
 *  host app found it waiting. */
export function standBy(s: AutoRetire, k: string, looked?: number) {
  const c = s.idleSince.get(k);
  if (!c) return;
  c.wait = Math.max(s.delayMs, STANDBY_MS);
  if (looked !== undefined) c.looked = looked;
}

/** Update the idle clocks from a status read; returns the cooks now due for retiring. */
export function observe(s: AutoRetire, project: string, list: AgentState[], now: number, improving = false): string[] {
  const due: string[] = [];
  const here = new Set(list.map((a) => clockKey(project, a.name)));
  // A cook that left takes its clock with it; one clocked in later under its name starts fresh.
  for (const k of s.idleSince.keys()) if (k.startsWith(`${project}:`) && !here.has(k)) s.idleSince.delete(k);
  for (const a of list) {
    const k = clockKey(project, a.name);
    // Working, queued, held or not plainly idle: the clock starts over.
    if (a.role === "sous" || hasWork(a) || a.blocked || a.state !== "idle") {
      s.idleSince.delete(k);
      continue;
    }
    const c = s.idleSince.get(k);
    // Off or kept, the clock stays full, so switching back on gives the whole delay.
    const keep = spared(s, k, a.name, improving);
    if (!c || now - c.seen > GAP_MS || !retires(s, project) || keep) s.idleSince.set(k, { since: now, seen: now });
    else c.seen = now;
    // A bare role says nothing of what the agent is for, so it may be a reviewer.
    if (a.role === "reviewer" || a.role === "bare") standBy(s, k);
    const { since, looked } = s.idleSince.get(k)!;
    // Found waiting, it is next looked at when that look is old, past the long wait too.
    const ready = looked === undefined ? now - since >= waitOf(s, k) : now - looked >= LOOK_AGAIN_MS;
    if (retires(s, project) && !keep && !s.staffed?.has(k) && ready) due.push(a.name);
  }
  return due;
}

/** A new delay starts every clock over, so a shorter one can't retire long-idle agents at once, unwarned. */
export function setDelay(s: AutoRetire, ms: number) {
  if (s.delayMs !== ms) s.idleSince.clear();
  s.delayMs = ms;
}

/** Ms left before `cook` is retired; null when it won't be (off, not opted in, kept, working, the Concierge,
 *  the improver while `improving`), or no time is known: found waiting, it goes at whichever look
 *  finds it done. */
export function retiresIn(s: AutoRetire, project: string, cook: string, now: number, improving = false): number | null {
  const k = clockKey(project, cook);
  const c = s.idleSince.get(k);
  // Not read lately: the next reading starts it over, so there's nothing true to count down.
  if (!retires(s, project) || !c || c.looked !== undefined || spared(s, k, cook, improving) || s.staffed?.has(k) || now - c.seen > GAP_MS) return null;
  return Math.max(0, waitOf(s, k) - (now - c.since));
}

/** Whether the host app found `cook` waiting on something and looks at it again every so often. */
export const foundWaiting = (s: AutoRetire, project: string, cook: string) => retires(s, project) && s.idleSince.get(clockKey(project, cook))?.looked !== undefined;

/** Time left before an auto-retire as the agents list shows it: "1.9" hrs, then "36" min in the
 *  last hour, then "36" sec in the last minute. Rounded down, except seconds round up so it never
 *  says 0 early. */
export function retireCount(ms: number): { n: string; unit: "h" | "min" | "sec" } {
  if (ms >= 3600_000) return { n: (Math.floor(ms / 360_000) / 10).toFixed(1), unit: "h" };
  if (ms >= 60_000) return { n: String(Math.floor(ms / 60_000)), unit: "min" };
  return { n: String(Math.max(1, Math.ceil(ms / 1000))), unit: "sec" };
}

/** What the hover line or the number in the ring (`ring`) says with `ms` left. */
export function retireText(ms: number, ring: boolean): string {
  const c = retireCount(ms);
  return ring ? c.n : `${c.n} ${c.unit} until retired`;
}

/** "1h 20m" · "9m" · "36s" in the last minute (rounded up, so it never says 0 early). */
export function shortTime(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.ceil(ms / 1000))}s`;
  const m = Math.ceil(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${m}m`;
}
