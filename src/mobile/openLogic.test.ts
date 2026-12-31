import { describe, expect, it } from "vitest";
import type { Mirror } from "./controlLogic";
import { nextStep } from "./openLogic";

const to = { project: "p1", message: "m1" };
const mirror = (...ids: string[]): Mirror => ({ version: 1, projects: ids.map((id) => ({ id, name: id, agents: [] })), boards: {}, threads: {}, asks: [] });

describe("a tapped message link", () => {
  it("opens the project's chat as soon as the phone has the project, its Mac there or not", () => {
    for (const kind of ["connected", "away", "connecting", "offline"] as const) {
      expect(nextStep(to, { kind, mac: "imac" }, mirror("p2", "p1"))).toEqual({ kind: "open" });
    }
  });

  it("waits for a pairing, a sign-in or the Mac, and says which", () => {
    expect(nextStep(to, { kind: "unpaired" }, null)).toEqual({ kind: "wait", line: "To open that message, pair this phone with the Mac it's on." });
    expect(nextStep(to, { kind: "signed_out", mac: "imac" }, mirror("p1"))).toEqual({ kind: "wait", line: "That message opens here once this phone can reach imac." });
    expect(nextStep(to, { kind: "connected", mac: "imac" }, null)).toEqual({ kind: "wait", line: "That message opens here once imac answers." });
    // An old list from before the connection dropped may lack a project added since.
    expect(nextStep(to, { kind: "offline", mac: "imac" }, mirror("p2")).kind).toBe("wait");
  });

  it("says so when the Mac doesn't have the project", () => {
    expect(nextStep(to, { kind: "connected", mac: "imac" }, mirror("p2"))).toEqual({ kind: "missing", line: "That message is in a project that isn't in Yoke on imac." });
  });
});
