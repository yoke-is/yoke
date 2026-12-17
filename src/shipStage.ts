// Reads how far each done task's pull requests have shipped, a few at a time, and keeps the answers.

import { connectionsRunning } from "./stopSignal";
import { shipping, shippedIn, type PrStage, type Shipping } from "./shipStageLogic";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** An open or merged pull request can still move on, so it is read again after this. In production
 *  and closed without merging are final. */
export const STAGE_MS = 5 * 60_000;
/** A read that failed waits this long, doubling each time it fails again, up to `RETRY_MAX_MS`. */
export const RETRY_MS = 60_000;
export const RETRY_MAX_MS = 30 * 60_000;

type Entry = { at: number; ttl: number; failures: number; value: Promise<unknown>; settled: boolean; known?: PrStage };
const entries = new Map<string, Entry>();
let active = 0;
const waiting: (() => void)[] = [];

/** Each read can ask GitHub several things, so only two run at once. */
function scheduled<T>(job: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = () => {
      active++;
      void Promise.resolve().then(job).then(resolve, reject).finally(() => {
        active--;
        waiting.shift()?.();
      });
    };
    if (active < 2) start(); else waiting.push(start);
  });
}

const keyOf = (project: string, repo: string | null, number: number) => JSON.stringify([project, repo, number]);

function read(call: Call, project: string, repo: string | null, number: number): Entry {
  const key = keyOf(project, repo, number);
  const old = entries.get(key);
  if (old && (!old.settled || Date.now() - old.at < old.ttl)) return old;
  const entry: Entry = { at: Date.now(), ttl: Infinity, failures: old?.failures ?? 0, value: Promise.resolve(), settled: false, known: old?.known };
  const failed = () => {
    // What was known stays shown: a failed read says nothing new about the pull request.
    entry.failures++;
    entry.ttl = Math.min(RETRY_MS * 2 ** (entry.failures - 1), RETRY_MAX_MS);
  };
  entry.value = scheduled(() => call<Partial<PrStage> | null>("pull_request_stage", { id: project, repo, number })).then((s) => {
    entry.at = Date.now();
    if (!s?.state) return failed();
    entry.known = { state: s.state, live: s.live ?? null };
    entry.failures = 0;
    entry.ttl = entry.known.live || entry.known.state === "closed" ? Infinity : STAGE_MS;
  }, (e) => {
    entry.at = Date.now();
    // Stopped or host-only: nothing was asked, so the next draw may ask again.
    if (e?.kind === "stopped" || e?.kind === "host_only") entry.ttl = 0;
    else failed();
  }).finally(() => (entry.settled = true));
  entries.set(key, entry);
  return entry;
}

/** The stage known now for a task closed with `closeReason`, and, when a read is due, a promise of
 *  the stage once it is done. Nothing is read while everything is stopped or the window is hidden. */
export function taskShipping(call: Call, project: string, closeReason: string | null | undefined): { now: Shipping | null; next: Promise<Shipping | null> | null } {
  const refs = shippedIn(closeReason);
  if (!refs.length) return { now: null, next: null };
  const known = () => refs.map((r) => entries.get(keyOf(project, r.repo, r.number))?.known);
  const now = shipping(refs, known());
  if (!connectionsRunning() || document.hidden) return { now, next: null };
  const due = refs.map((r) => read(call, project, r.repo, r.number));
  if (due.every((e) => e.settled)) return { now, next: null };
  return { now, next: Promise.all(due.map((e) => e.value)).then(() => shipping(refs, known())) };
}

/** Forget every answer, for tests. */
export function forgetShipping(): void {
  entries.clear();
}
