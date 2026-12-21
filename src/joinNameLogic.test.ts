import { describe, expect, it } from "vitest";
import { joinedLine, needsName, usableName } from "./joinNameLogic";

describe("a joiner's name", () => {
  it("is missing when the account has none, only spaces, or only an address", () => {
    for (const name of ["", "   ", "sam@example.com", "Sam sam@example.com", "\u200b", "\u2800 \u200d", "\u00ad"]) {
      expect(needsName({ name }), JSON.stringify(name)).toBe(true);
    }
  });

  it("is there when the account has one, in any script and of any length", () => {
    for (const name of ["Sam Rivera", "Q", "李", "Ólafur", "محمد", "O'Neil", "\u200bSam"]) expect(needsName({ name }), name).toBe(false);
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

describe("how someone with no name came in, for the project's creator", () => {
  const at = new Date(2026, 11, 3, 15).getTime();
  it("names the way in and the day", () => {
    expect(joinedLine({ by: "link", at })).toBe("Joined by secret link on Dec 3");
    expect(joinedLine({ by: "reusable", at })).toBe("Joined by secret link on Dec 3");
    expect(joinedLine({ by: "address", at })).toBe("Joined by email invite on Dec 3");
    expect(joinedLine({ by: "domain", domain: "example.com", at })).toBe("Joined through example.com on Dec 3");
  });

  it("gives only the day when the way in wasn't recorded", () => {
    expect(joinedLine({ at })).toBe("Joined on Dec 3");
    expect(joinedLine({ by: "domain", at })).toBe("Joined on Dec 3");
    expect(joinedLine({ by: "something new", at })).toBe("Joined on Dec 3");
  });
});
