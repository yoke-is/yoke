// Reads how far each done task's pull requests have shipped, a few at a time, and keeps the answers.

import { connectionsRunning } from "./stopSignal";
import { shipping, shippedIn, type PrStage, type Shipping } from "./shipStageLogic";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** A stage that can still move is read again after this; In production is final. */
export const STAGE_MS = 5 * 60_000;
/** A failed read is tried again after this. */
const RETRY_MS = 60_000;

type Entry = { at: number; ttl: number; value: Promise<PrStage | null>; settled: boolean; known?: PrStage | null };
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

function read(call: Call, project: string, repo: string | null, number: number): Entry {
  const key = JSON.stringify([project, repo, number]);
  const old = entries.get(key);
  if (old && Date.now() - old.at < old.ttl) return old;
  const entry: Entry = { at: Date.now(), ttl: Infinity, value: Promise.resolve(null), settled: false, known: old?.known };
  entry.value = scheduled(() => call<PrStage>("pull_request_stage", { id: project, repo, number })).then((s) => {
    const stage = { state: s?.state ?? null, live: s?.live ?? null };
    entry.known = stage;
    entry.settled = true;
    entry.at = Date.now();
    entry.ttl = stage.live ? Infinity : stage.state ? STAGE_MS : RETRY_MS;
    return stage;
  }, (e) => {
    // Stopped or host-only: nothing was read, so the next draw may ask again.
    if (e?.kind === "stopped" || e?.kind === "host_only") entries.delete(key);
    else { entry.at = Date.now(); entry.ttl = RETRY_MS; }
    entry.settled = true;
    return null;
  });
  entries.set(key, entry);
  return entry;
}

/** The stage known now for a task closed with `closeReason`, and, when a read is due, a promise of
 *  the stage once it is done. Nothing is read while everything is stopped. */
export function taskShipping(call: Call, project: string, closeReason: string | null | undefined): { now: Shipping | null; next: Promise<Shipping | null> | null } {
  const refs = shippedIn(closeReason);
  if (!refs.length) return { now: null, next: null };
  const known = () => refs.map((r) => entries.get(JSON.stringify([project, r.repo, r.number]))?.known);
  const now = shipping(refs, known());
  if (!connectionsRunning()) return { now, next: null };
  const due = refs.map((r) => read(call, project, r.repo, r.number));
  if (due.every((e) => e.settled)) return { now, next: null };
  return { now, next: Promise.all(due.map((e) => e.value)).then(() => shipping(refs, known())) };
}

/** Forget every answer, for tests. */
export function forgetShipping(): void {
  entries.clear();
}
