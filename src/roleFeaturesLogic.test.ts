import { describe, expect, it } from "vitest";
import { featuresFor, ON_SERVER } from "./roleFeaturesLogic";

describe("featuresFor", () => {
  it("offers People wherever it offers Invite people, which sits beside People in the sidebar", () => {
    for (const f of [...(["host", "owner", "collaborator", "viewer"] as const).map(featuresFor), ON_SERVER]) {
      if (f.invite) expect(f.people).toBe(true);
    }
  });

  it("gives the host everything", () => {
    expect(featuresFor("host")).toEqual({ deploy: true, shipped: true, people: true, library: true, memory: true, invite: true, addAgents: true });
  });

  it("gives an Owner everything the host has, Memory included", () => {
    expect(featuresFor("owner")).toEqual({ deploy: true, shipped: true, people: true, library: true, memory: true, invite: true, addAgents: true });
  });

  it("gives Collaborators and Viewers People and the Library beyond Build, with nothing to invite or add", () => {
    for (const access of ["collaborator", "viewer"] as const)
      expect(featuresFor(access)).toEqual({ deploy: false, shipped: false, people: true, library: true, memory: false, invite: false, addAgents: false });
  });
});
