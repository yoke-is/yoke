import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";

it("keeps the pause before a redraw at zero after a module reset", async () => {
  vi.resetModules();
  expect((await import("./scrollStill")).STILL.ms).toBe(0);
});

/** Runs a config of `src/fixtures/` in a Vitest of its own. */
function runFixture(config: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")));
  return spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", `src/fixtures/${config}`], { encoding: "utf8", env: { ...env, NO_COLOR: "1" } });
}

it("a file whose tests hold the thread past Vitest's wait for an answer doesn't fail the run", () => {
  const run = runFixture("blockedWorker.config.ts");
  expect(run.stdout).toMatch(/Tests +16 passed/);
  expect(run.stderr).not.toContain("Timeout calling");
  expect(run.status).toBe(0);
}, 60_000);

it("a timer left over from a finished file may find its page gone, and still fails the run for anything else", () => {
  // A Vitest of its own, as only the end of a file shows it.
  const run = runFixture("leftoverTimers.config.ts");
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
