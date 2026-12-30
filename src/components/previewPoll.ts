// The agent-preview poll's one interval, kept on the page rather than in agentPreview's module:
// tests load fresh copies of that module (vi.resetModules), and one copy's variable can't stop an
// interval another copy started. This file imports nothing, so the test setup can load it without
// pulling in the app.

const KEY = Symbol.for("yoke.agentPreview.poll");
const page = globalThis as { [KEY]?: () => void };

/** Starts `tick` every `ms` unless a poll already runs. */
export function startPoll(tick: () => void, ms: number) {
  if (page[KEY]) return;
  const w = window;
  const id = w.setInterval(tick, ms);
  page[KEY] = () => w.clearInterval(id);
}

/** A poll is running. */
export function polling(): boolean {
  return page[KEY] !== undefined;
}

/** Stops the running poll, if any. */
export function stopPoll() {
  const stop = page[KEY];
  delete page[KEY];
  stop?.();
}
