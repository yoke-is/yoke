import { expect, it } from "vitest";
import { parentFolder } from "./workerSetupLogic";
it("goes up one folder and stops at the top", () => {
  expect(parentFolder("/Users/fake/Projects")).toBe("/Users/fake");
  expect(parentFolder("/Users")).toBe("/");
  expect(parentFolder("/")).toBeNull();
});
