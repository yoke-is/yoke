import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";

it("keeps the pause before a redraw at zero after a module reset", async () => {
  vi.resetModules();
  expect((await import("./scrollStill")).STILL.ms).toBe(0);
});

it("a timer left over from a finished file may find its page gone, and still fails the run for anything else", () => {
  // A Vitest of its own, as only the end of a file shows it.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")));
  const run = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "src/fixtures/leftoverTimers.config.ts"], { encoding: "utf8", env: { ...env, NO_COLOR: "1" } });
  expect(run.stdout).toMatch(/Tests +2 passed/);
  const errors = [...run.stderr.matchAll(/^(\w*Error: .*)$/gm)].map((m) => m[1]).sort();
  expect(errors).toEqual([
    "AssertionError: expected 1 to be 2 // Object.is equality",
    "ReferenceError: appConfig is not defined",
    "ReferenceError: document is not defined",
    "ReferenceError: history is not defined",
    "ReferenceError: matchMedia is not defined",
    "ReferenceError: neverDefined is not defined",
  ]);
  expect(run.status).toBe(1);
}, 60_000);
