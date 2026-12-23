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
/** What the page had by name when the file ended; none of it is there once the page is torn down. */
let page = new Set<string>();
const pageIsGone = (error: unknown) => {
  const name = error instanceof ReferenceError && /^(\w+) is not defined$/.exec(error.message)?.[1];
  return !!name && page.has(name) && !(name in globalThis);
};
// A timer can outlive its file. Looking for a page that is gone then isn't a failure; anything else
// it throws still is. Not told apart: a late assertion that itself reads the page.
for (const name of ["setTimeout", "setInterval"] as const) {
  const real = globalThis[name] as unknown as (...args: unknown[]) => unknown;
  const kept = (run: unknown, ...rest: unknown[]) =>
    real(typeof run !== "function" ? run : function (this: unknown, ...args: unknown[]) {
      try {
        return run.apply(this, args);
      } catch (error) {
        if (!pageIsGone(error)) throw error;
      }
    }, ...rest);
  // With what Node hangs on it, such as its promise form.
  globalThis[name] = Object.defineProperties(kept, Object.getOwnPropertyDescriptors(real)) as never;
}
// A redraw still waiting when the file ends is dropped once its thread is off the page, rather than
// looking for a DOM that has been torn down.
afterAll(async () => {
  if (typeof document === "undefined") return;
  page = new Set(Object.getOwnPropertyNames(globalThis));
  document.body?.replaceChildren();
  await new Promise((done) => later(done, 20));
});
