import { expect, it } from "vitest";
import { taskTextRuns } from "./taskTextLogic";

it("recognizes only known beads, explicit PRs, uppercase identifiers and common source filenames", () => {
  expect(taskTextRuns("demo-2 demo-404 yoke-is/yoke#48 YOKE_CLERK_ISSUER clerk.json", new Set(["demo-2"])).filter((r) => r.kind !== "text")).toEqual([
    { kind: "bead", text: "demo-2" },
    { kind: "pr", text: "yoke-is/yoke#48", url: "https://github.com/yoke-is/yoke/pull/48" },
    { kind: "code", text: "YOKE_CLERK_ISSUER" },
    { kind: "code", text: "clerk.json" },
  ]);
});

it("leaves prose, unknown ids and URL contents intact without inventing references", () => {
  const text = "Visit https://example.com/clerk.json or yoke.is; ABC is ordinary, demo-404 is unknown.";
  const runs = taskTextRuns(text, new Set());
  expect(runs.every((r) => r.kind === "text")).toBe(true);
  expect(runs.map((r) => r.text).join("")).toBe(text);
});

it("does not mistake source paths for PRs and preserves punctuation after real PR URLs", () => {
  expect(taskTextRuns("src/foo.ts#12 docs/readme.md#2 some/dir/repo#5", new Set()).filter((r) => r.kind === "pr")).toEqual([]);
  const runs = taskTextRuns("(https://github.com/yoke-is/yoke/pull/48).", new Set());
  expect(runs).toEqual([{ kind: "text", text: "(" }, { kind: "pr", text: "yoke-is/yoke#48", url: "https://github.com/yoke-is/yoke/pull/48" }, { kind: "text", text: ")." }]);
});

it("recognizes explicit GitHub URLs even when the repository name looks like a filename", () => {
  expect(taskTextRuns("https://github.com/vercel/next.js/pull/5", new Set())).toEqual([{ kind: "pr", text: "vercel/next.js#5", url: "https://github.com/vercel/next.js/pull/5" }]);
});
