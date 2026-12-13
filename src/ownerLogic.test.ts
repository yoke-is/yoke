import { describe, expect, it } from "vitest";
import { ownerLine, ownerTitle } from "./ownerLogic";

describe("owner line", () => {
  it("names the signed-in owner, and marks a name taken from this Mac", () => {
    expect(ownerLine({ name: "DROdio", this_mac: false })).toBe("DROdio's agent");
    expect(ownerLine({ name: " Dan Rodio ", this_mac: true })).toBe("Dan Rodio's agent · this Mac");
  });

  it("shows nothing until an owner is known", () => {
    expect(ownerLine(undefined)).toBeNull();
    expect(ownerLine(null)).toBeNull();
    expect(ownerLine({ name: "  ", this_mac: false })).toBeNull();
  });

  it("says in the tooltip where the name came from", () => {
    expect(ownerTitle({ name: "DROdio", this_mac: false })).toBe("Owner: DROdio, signed in to Yoke");
    expect(ownerTitle({ name: "Dan Rodio", this_mac: true })).toMatch(/this Mac's account/);
  });
});
