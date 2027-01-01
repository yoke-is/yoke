// Runs in every test file, before the file's own code (vite.config.ts `setupFiles`).
import { afterAll, afterEach } from "vitest";
import { stopPoll } from "./components/previewPoll";
import { STILL } from "./scrollStill";
import { vi } from "vitest";

// Drawing an agent row starts a page-wide poll; a tick after a file's DOM is torn down throws
// 'document is not defined' and fails whichever run it lands in.
afterEach(() => { stopPoll(); stopPoll("pictures"); });

// Vitest gives up on an answer after 60 s, and a file of synchronous tests (say, ones that run git) can
// hold its thread longer than that in all: the run then fails with every test passed. A turn of the
// event loop between tests lets the worker read the answers it has.
afterEach(() => new Promise<void>((done) => { afterMessages(() => done()); }));

// The real module, but mocked: `vi.resetModules()` keeps a mock, so the pause set below outlives it.
vi.mock("./scrollStill", (real) => real());

// A redraw is on the page as soon as it is made; the tests of the pause before it set their own.
STILL.ms = 0;
// The real one: a file can end with its timers still faked.
const later = setTimeout, afterMessages = setImmediate;
/** The names a browser page brings that a late redraw may look for. One missing here fails the run: add it. */
const PAGE_NAMES = new Set([
  "document", "window", "navigator", "location", "history", "localStorage", "sessionStorage",
  "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "getSelection", "matchMedia", "CSS",
  "Node", "NodeFilter", "Element", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "HTMLTextAreaElement",
  "HTMLSelectElement", "HTMLDetailsElement", "HTMLImageElement", "SVGElement", "Image", "DOMParser",
  "CustomEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "InputEvent", "FocusEvent",
  "MutationObserver", "ResizeObserver", "IntersectionObserver",
]);
/** Whether this file had a page and has ended. */
let ended = false;
const pageIsGone = (error: unknown) => {
  if (!ended || typeof document !== "undefined" || !(error instanceof ReferenceError)) return false;
  const name = /^(\w+) is not defined$/.exec(error.message)?.[1];
  return !!name && PAGE_NAMES.has(name);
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
  ended = true;
  document.body?.replaceChildren();
  await new Promise((done) => later(done, 20));
});

// Words left in one test's message box would be in the next one's: a module loaded again reads what
// the one before saved. The tests of saving them take the real module back with vi.unmock.
vi.mock("./boxDrafts", () => ({ onDisk: () => false, saveBox: () => false, savedBox: () => ({}), forgetBox: vi.fn(), dropBoxes: () => {} }));
