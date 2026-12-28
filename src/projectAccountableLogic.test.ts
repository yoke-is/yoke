import { describe, expect, it } from "vitest";
import { accountableLine, changeArgs, choiceKey, currentKey, readProjectAccountable } from "./projectAccountableLogic";

describe("a project's Accountable person", () => {
  it("is the host by default, and says so", () => {
    const now = readProjectAccountable({ name: "Dan", chosen: false })!;
    expect(accountableLine(now)).toBe("Dan (project owner, by default)");
    expect(currentKey(now)).toBe(choiceKey("Dan"));
  });

  it("reads as its owner spells it, and is matched as recorded", () => {
    const now = readProjectAccountable({ name: "drodio", chosen: false })!;
    expect(accountableLine(now)).toBe("DROdio (project owner, by default)");
    expect(accountableLine({ ...now, chosen: true })).toBe("DROdio");
    expect(now.name).toBe("drodio");
  });

  it("is whoever was named, matched to their choice by member id", () => {
    const now = readProjectAccountable({ name: "Sam", id: "m1", chosen: true })!;
    expect(accountableLine(now)).toBe("Sam");
    expect(currentKey(now)).toBe(choiceKey({ id: "m1", name: "Sam" }));
    expect(currentKey(now)).not.toBe(choiceKey("Sam"));
  });

  it("is unknown when a host didn't send it", () => {
    for (const sent of [undefined, null, {}, { name: "" }, "Dan"]) expect(readProjectAccountable(sent)).toBeNull();
  });

  it("sends a member's id, and the host by name", () => {
    expect(changeArgs({ id: "m1", name: "Sam" })).toEqual({ name: "Sam", member: "m1" });
    expect(changeArgs("Dan")).toEqual({ name: "Dan", member: null });
  });
});
