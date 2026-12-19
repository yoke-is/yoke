import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contract from "./fixtures/import-contract.json";
import { mockClerk, project } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => vi.restoreAllMocks());

type Json = unknown;

/** `value` with each "$import" replaced by the id the import was given. */
function fill(value: Json, run: string | undefined): Json {
  if (value === "$import") return run;
  if (Array.isArray(value)) return value.map((v) => fill(v, run));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, run)]));
  return value;
}

// The Mac's import tests replay this same file against their stand-in for the server
// (src-tauri/src/project_tasks/tests.rs), so the two can't drift apart unseen.
describe("the import contract the Mac's tests share", () => {
  it("is what the relay answers, step by step", async () => {
    const p = await project({ moved: false });
    let run: string | undefined;
    for (const step of contract.steps) {
      const got = await p.api(p.host, step.method, step.path, "body" in step ? (fill(step.body, run) as Record<string, unknown>) : undefined);
      if (!run && typeof got.body.import === "string") run = got.body.import;
      expect({ status: got.status, answer: got.body }, step.say).toEqual({ status: step.status, answer: fill(step.answer, run) });
    }
    expect(run).toMatch(/^[0-9a-f-]{36}$/);
  });
});
