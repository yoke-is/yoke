// The page's polls that run while something is drawn (an agent's live line, the latest pictures),
// one interval each, kept on the page rather than in their modules: tests load fresh copies of a
// module (vi.resetModules), and one copy's variable can't stop an interval another copy started.
// This file imports nothing, so the test setup can load it without pulling in the app.

export type Poll = "preview" | "pictures" | "check-ins";

const KEY = Symbol.for("yoke.polls");
const page = globalThis as { [KEY]?: Map<Poll, () => void> };
const polls = () => (page[KEY] ??= new Map());

/** Starts `tick` every `ms` unless that poll already runs; says whether it started. */
export function startPoll(tick: () => void, ms: number, poll: Poll = "preview"): boolean {
  if (polls().has(poll)) return false;
  const w = window;
  const id = w.setInterval(tick, ms);
  polls().set(poll, () => w.clearInterval(id));
  return true;
}

/** That poll is running. */
export function polling(poll: Poll = "preview"): boolean {
  return polls().has(poll);
}

/** Stops that poll, if it runs. */
export function stopPoll(poll: Poll = "preview") {
  const stop = polls().get(poll);
  polls().delete(poll);
  stop?.();
}
