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
