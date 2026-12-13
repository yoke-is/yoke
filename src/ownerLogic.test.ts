import { describe, expect, it } from "vitest";
import { ownerLine, ownerTitle, rowOwnerLine, workerLine, workersOf } from "./ownerLogic";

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

describe("row owner line", () => {
  it("keeps a Mac-account owner visible when a signed-in viewer's identity cannot be matched", () => {
    expect(rowOwnerLine({ name: "Dan Rodio", this_mac: true }, "local", "user_signed_in")).toBe("Dan Rodio's agent · this Mac");
  });
});

describe("who works on a bead", () => {
  const agents = [
    { name: "app", bead: "y-1", owner: { name: "DROdio", this_mac: false } },
    { name: "mock", bead: "y-1", owner: null },
    { name: "rev", bead: null, owner: { name: "DROdio", this_mac: false } },
    { name: "ops", bead: "y-2", owner: { name: "Bo", this_mac: true } },
  ];
  const workers = workersOf(agents, (a) => a.name.toUpperCase(), (a) => a.bead);

  it("maps each bead to the agents on it, by their shown names", () => {
    expect([...workers.keys()]).toEqual(["y-1", "y-2"]);
    expect(workers.get("y-1")!.map((w) => w.agent)).toEqual(["APP", "MOCK"]);
  });

  it("says whose agent each one is, and names an agent alone while its owner is unknown", () => {
    expect(workerLine(workers.get("y-1")!)).toBe("APP · DROdio's agent, MOCK");
    expect(workerLine(workers.get("y-2")!)).toBe("OPS · Bo's agent · this Mac");
  });
});
