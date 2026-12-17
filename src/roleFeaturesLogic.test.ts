import { describe, expect, it } from "vitest";
import { featuresFor } from "./roleFeaturesLogic";

describe("featuresFor", () => {
  it("gives the host everything", () => {
    expect(featuresFor("host")).toEqual({ deploy: true, shipped: true, people: true, library: true, memory: true, invite: true, addAgents: true });
  });

  it("gives an Owner what the host has but Memory and adding agents, which only the host's Mac can do", () => {
    expect(featuresFor("owner")).toEqual({ deploy: true, shipped: true, people: true, library: true, memory: false, invite: true, addAgents: false });
  });

  it("gives Collaborators and Viewers Build and the Library only", () => {
    for (const access of ["collaborator", "viewer"] as const)
      expect(featuresFor(access)).toEqual({ deploy: false, shipped: false, people: false, library: true, memory: false, invite: false, addAgents: false });
  });
});
