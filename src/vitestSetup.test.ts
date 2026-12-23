import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";

it("keeps the pause before a redraw at zero after a module reset", async () => {
  vi.resetModules();
  expect((await import("./scrollStill")).STILL.ms).toBe(0);
});

it("drops the timers a test file leaves waiting when it ends", () => {
  // A Vitest of its own, as only the end of a file shows it.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")));
  const run = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "src/fixtures/leftoverTimers.config.ts"], { encoding: "utf8", env: { ...env, NO_COLOR: "1" } });
  expect(run.stdout + run.stderr).toMatch(/Tests +1 passed/);
  expect(run.stderr).not.toContain("fired after the file ended");
  expect(run.status).toBe(0);
}, 60_000);
