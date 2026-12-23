// @vitest-environment happy-dom
// Run by src/vitestSetup.test.ts in a Vitest of its own: a file that ends with timers still waiting.
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";

const redraw = () => void document.createElement("p");

it("ends with timers waiting", async () => {
  await promisify(setTimeout)(1);
  setTimeout(redraw, 60);
  setInterval(redraw, 60);
  vi.resetModules();
  vi.useFakeTimers();
  vi.useRealTimers();
  setTimeout(redraw, 60);
  // Real failures, which must still fail the run.
  setTimeout(() => expect(1).toBe(2), 60);
  setTimeout(() => (0, eval)("neverDefined"), 60);
  expect(typeof document).toBe("object");
});
