import { describe, expect, it } from "vitest";
import { joinedLine, needsName, seenByOthers, usableName } from "./joinNameLogic";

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

  it("counts as seen by others only the project they joined and aren't shut out of, with someone else there", () => {
    const joined = { room: "r", removed: false };
    expect(seenByOthers(joined, "r", "u1")).toBe(true);
    // Their own project: it isn't the one they joined, and members see the Mac's name there.
    expect(seenByOthers(null, "mine", "u1")).toBe(false);
    expect(seenByOthers(joined, "mine", "u1")).toBe(false);
    for (const out of [{ removed: true }, { deleted: true }, { left_org: true }, { not_let_in: true }, { other_account: true }]) {
      expect(seenByOthers({ ...joined, ...out }, "r", "u1")).toBe(false);
    }
    expect(seenByOthers({ ...joined, server: { people: [{ id: "u1" }] } }, "r", "u1")).toBe(false);
    expect(seenByOthers({ ...joined, server: { people: [{ id: "u1" }, { id: "u2" }] } }, "r", "u1")).toBe(true);
  });

  it("counts a username, which others see when there is no name", () => {
    expect(needsName({ name: "", username: "sam" })).toBe(false);
    expect(needsName({ name: "", username: "\u200b" })).toBe(true);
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
  const at = new Date(new Date().getFullYear(), 11, 3, 15).getTime();
  it("names the way in and the day", () => {
    expect(joinedLine({ by: "link", at })).toBe("Joined by secret link on Dec 3");
    expect(joinedLine({ by: "reusable", at })).toBe("Joined by secret link on Dec 3");
    expect(joinedLine({ by: "address", at })).toBe("Joined by email invite on Dec 3");
    expect(joinedLine({ by: "domain", domain: "example.com", at })).toBe("Joined through example.com on Dec 3");
  });

  it("gives the year when it isn't this one", () => {
    const year = new Date().getFullYear() - 1;
    expect(joinedLine({ by: "address", at: new Date(year, 11, 3, 15).getTime() })).toBe(`Joined by email invite on Dec 3, ${year}`);
  });

  it("gives only the day when the way in wasn't recorded", () => {
    expect(joinedLine({ at })).toBe("Joined on Dec 3");
    expect(joinedLine({ by: "link", at: 0 }), "no day when the relay gave none").toBe("Joined by secret link");
    expect(joinedLine({ by: "domain", at })).toBe("Joined on Dec 3");
    expect(joinedLine({ by: "something new", at })).toBe("Joined on Dec 3");
  });
});
