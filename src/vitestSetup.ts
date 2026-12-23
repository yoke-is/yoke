// Runs in every test file, before the file's own code (vite.config.ts `setupFiles`).
import { afterAll, afterEach } from "vitest";
import { stopPoll } from "./components/previewPoll";
import { STILL } from "./scrollStill";
import { vi } from "vitest";

// Drawing an agent row starts a page-wide poll; a tick after a file's DOM is torn down throws
// 'document is not defined' and fails whichever run it lands in.
afterEach(stopPoll);

// The real module, but mocked: `vi.resetModules()` keeps a mock, so the pause set below outlives it.
vi.mock("./scrollStill", (real) => real());

// A redraw is on the page as soon as it is made; the tests of the pause before it set their own.
STILL.ms = 0;
// The real one: a file can end with its timers still faked.
const later = setTimeout;
const clear = clearTimeout;
/** The timers this file started, so the ones still waiting when it ends can be dropped. */
const started: ReturnType<typeof setTimeout>[] = [];
for (const name of ["setTimeout", "setInterval"] as const) {
  const real = globalThis[name] as unknown as (...args: unknown[]) => ReturnType<typeof setTimeout>;
  const kept = (...args: unknown[]) => {
    const timer = real(...args);
    started.push(timer);
    return timer;
  };
  // With what Node hangs on it, such as its promise form.
  globalThis[name] = Object.defineProperties(kept, Object.getOwnPropertyDescriptors(real)) as never;
}
// A redraw still waiting when the file ends is dropped once its thread is off the page, rather than
// looking for a DOM that has been torn down.
afterAll(async () => {
  if (typeof document !== "undefined") {
    document.body?.replaceChildren();
    await new Promise((done) => later(done, 20));
  }
  // One that fired after this would look for a page that is gone, and fail whichever run it landed in.
  started.forEach(clear);
});
