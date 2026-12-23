// @vitest-environment happy-dom
// Run by src/vitestSetup.test.ts in a Vitest of its own: a file that ends with timers still waiting.
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";

const late = (name: string) => () => void ((globalThis as { __late?: string[] }).__late ??= []).push(name);

it("ends with timers waiting", async () => {
  await promisify(setTimeout)(1);
  setTimeout(late("timeout"), 60);
  setInterval(late("interval"), 60);
  vi.resetModules();
  vi.useFakeTimers();
  vi.useRealTimers();
  setTimeout(late("after fake timers"), 60);
  expect(typeof document).toBe("object");
});
