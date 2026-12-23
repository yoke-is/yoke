// @vitest-environment happy-dom
// Run by src/vitestSetup.test.ts in a Vitest of its own: a file that ends with timers still waiting.
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";

const redraw = () => void document.createElement("p");

it("ends with timers waiting", async () => {
  // A browser name missing while the page is still there: a real failure too.
  const { history } = globalThis;
  Reflect.deleteProperty(globalThis, "history");
  setTimeout(() => (0, eval)("history"), 1);
  await promisify(setTimeout)(10);
  Reflect.set(globalThis, "history", history);
  setTimeout(redraw, 60);
  setInterval(redraw, 60);
  vi.resetModules();
  vi.useFakeTimers();
  vi.useRealTimers();
  setTimeout(redraw, 60);
  // Real failures, which must still fail the run.
  setTimeout(() => expect(1).toBe(2), 60);
  setTimeout(() => (0, eval)("neverDefined"), 60);
  // The app's own global, there when the file ends and removed by another timer once the page is gone.
  Reflect.set(globalThis, "appConfig", {});
  setTimeout(() => Reflect.deleteProperty(globalThis, "appConfig"), 60);
  setTimeout(() => (0, eval)("appConfig"), 90);
  expect(typeof document).toBe("object");
});
