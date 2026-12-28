import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contract from "./fixtures/import-contract.json";
import { mockClerk, project } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => vi.restoreAllMocks());

type Json = unknown;

/** `value` with "$import" replaced by the latest import's id and "$previous" by the one before. */
function fill(value: Json, runs: string[]): Json {
  if (value === "$import") return runs.at(-1);
  if (value === "$previous") return runs.at(-2);
  if (Array.isArray(value)) return value.map((v) => fill(v, runs));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, runs)]));
  return value;
}

// The Mac's import tests replay this same file against their stand-in for the server
// (src-tauri/src/project_tasks/tests.rs), so the two can't drift apart unseen.
describe("the import contract the Mac's tests share", () => {
  it("is what the relay answers, step by step", async () => {
    const p = await project({ moved: false });
    const runs: string[] = [];
    for (const step of contract.steps) {
      const got = await p.api(p.host, step.method, step.path, "body" in step ? (fill(step.body, runs) as Record<string, unknown>) : undefined);
      if ("starts" in step) runs.push(got.body.import);
      expect({ status: got.status, answer: got.body }, step.say).toEqual({ status: step.status, answer: fill(step.answer, runs) });
    }
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run).toMatch(/^[0-9a-f-]{36}$/);
    expect(runs[0]).not.toEqual(runs[1]);
  });
});
