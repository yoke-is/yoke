import { expect, it, vi } from "vitest";

it("keeps the pause before a redraw at zero after a module reset", async () => {
  vi.resetModules();
  expect((await import("./scrollStill")).STILL.ms).toBe(0);
});
