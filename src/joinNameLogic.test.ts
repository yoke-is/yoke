import { describe, expect, it } from "vitest";
import { needsName, usableName } from "./joinNameLogic";

describe("a joiner's name", () => {
  it("is missing when the account has none, only spaces, or only an address", () => {
    for (const name of ["", "   ", "sam@example.com", "Sam sam@example.com"]) {
      expect(needsName({ name }), JSON.stringify(name)).toBe(true);
    }
  });

  it("is there when the account has one", () => {
    expect(needsName({ name: "Sam Rivera" })).toBe(false);
    expect(needsName({ name: " Sam " })).toBe(false);
  });

  it("asks nothing of someone signed out: sign-in comes first", () => {
    expect(needsName(null)).toBe(false);
  });

  it("is shown tidied, and never as an address", () => {
    expect(usableName("  Sam   Rivera ")).toBe("Sam Rivera");
    expect(usableName("sam@example.com")).toBe("");
  });
});
