import { expect, it, vi } from "vitest";

// Each holds the thread as a synchronous child process does, and together they outlast the wait.
it.each(Array.from({ length: 16 }, (_, i) => i))("blocks its worker, %i", (i) => {
  // Left on, as a file may leave them.
  if (i === 4) vi.useFakeTimers();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  expect(i).toBeLessThan(16);
});
