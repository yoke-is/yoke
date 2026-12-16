import { describe, expect, it } from "vitest";
import { CAN, directory } from "./directoryLogic";

const owner = (name: string) => ({ name, this_mac: false, user_id: name.toLowerCase() });

describe("directory", () => {
  const projects = [
    {
      id: "p", name: "Yoke", local: true, remote: false,
      members: [
        { name: "Ana", admitted: true, role: "owner" },
        { name: "Ben", admitted: true },
        { name: "Cy", admitted: false, role: "viewer" },
        { name: "drodio", admitted: true, role: "owner" },
      ],
      agents: [
        { name: "AD", role: "sous", state: "idle", owner: owner("DROdio") },
        { name: "fern", role: "eng", state: "busy", active: "t-1", on: "Tidy the map", model: "opus", owner: owner("Ana") },
        { name: "cl-1", role: "reviewer", state: "idle" },
        { name: "wren", role: "eng", state: "idle", blocked: "permission prompt", owner: owner("Zed") },
      ],
    },
    { id: "q", name: "Site", local: true, remote: false, members: [{ name: "Ana", admitted: true, role: "viewer" }], agents: [{ name: "lark", role: "eng", state: "idle", paused: "limit", owner: owner("ana") }] },
  ];

  it("lists the host first, then everyone else by name; someone waiting to join isn't listed", () => {
    expect(directory("DROdio", null, projects).map((p) => [p.name, p.you])).toEqual([["DROdio", true], ["Ana", false], ["Ben", false], ["Zed", false]]);
  });

  it("says what each person may do in each project", () => {
    const [me, ana, ben] = directory("DROdio", null, projects);
    expect(me.roles.map((r) => [r.projectName, r.role])).toEqual([["Yoke", "host"], ["Site", "host"]]);
    expect(ana.roles.map((r) => [r.projectName, r.role, r.can])).toEqual([["Yoke", "owner", CAN.owner], ["Site", "viewer", CAN.viewer]]);
    // A room saved before roles reads as Collaborator.
    expect(ben.roles[0].role).toBe("collaborator");
  });

  it("puts each agent under its owner, with what it does and whether it's free; an unowned one is the host's", () => {
    const people = directory("DROdio", null, projects);
    const of = (name: string) => people.find((p) => p.name === name)!.agents.map((a) => [a.name, a.does, a.status, a.on]);
    expect(of("DROdio")).toEqual([["AD", "Concierge", "free", null], ["cl-1", "reviewer", "free", null]]);
    expect(of("Ana")).toEqual([["fern", "eng", "working", "Tidy the map"], ["lark", "eng", "paused", null]]);
    expect(of("Zed")).toEqual([["wren", "eng", "blocked", null]]);
    expect(people.find((p) => p.name === "Zed")!.roles).toEqual([]);
  });

  it("the host's own agents are theirs by sign-in or this Mac's account; another Mac's list gives no role", () => {
    const mac = { name: "drodio-mac", this_mac: true };
    const remote = { id: "r", name: "Pool House iMac", local: false, remote: true, members: [], agents: [
      { name: "ap", role: "eng", state: "idle", owner: { name: "D", user_id: "u1", this_mac: false } },
      { name: "aq", role: "eng", state: "idle", owner: { ...mac } },
    ] };
    const local = { id: "l", name: "Yoke", local: true, remote: false, members: [], agents: [{ name: "x", role: "eng", state: "idle", owner: mac }] };
    const [me, ...rest] = directory("DROdio", "u1", [local, remote]);
    expect(me.agents.map((a) => a.name)).toEqual(["x", "ap"]);
    expect(me.roles.map((r) => r.projectName)).toEqual(["Yoke"]);
    // On another Mac, its own account is that Mac's person, not the host.
    expect(rest.map((p) => [p.name, p.agents.map((a) => a.name)])).toEqual([["drodio-mac", ["aq"]]]);
  });

  it("only an idle agent is Free; a stopped one says so; rows keep the runtime name to open by", () => {
    const p = { id: "s", name: "S", local: true, remote: false, members: [], agents: [
      { name: "sous", shown: "AD", role: "sous", state: "idle", word: "idle" },
      { name: "a1", role: "eng", state: "stopped", word: "stopped" },
      { name: "a2", role: "eng", state: "idle", blocked: "x", word: "not taking tickets" },
    ] };
    expect(directory("H", null, [p])[0].agents.map((a) => [a.key, a.name, a.status])).toEqual([["sous", "AD", "free"], ["a1", "a1", "stopped"], ["a2", "a2", "not taking tickets"]]);
  });

  it("an owner signed in as someone else isn't the host, even with the host's name", () => {
    const p = { id: "s", name: "S", local: true, remote: false, members: [], agents: [{ name: "x", role: "eng", state: "idle", owner: { name: "DROdio", user_id: "u2", this_mac: false } }] };
    const people = directory("DROdio", "u1", [p]);
    expect(people[0].agents).toEqual([]);
    expect(people.map((p) => [p.name, p.you, p.agents.map((a) => a.name)])).toEqual([["DROdio", true, []], ["DROdio", false, ["x"]]]);
  });

  it("with no host name yet, the host is You", () => {
    expect(directory("", null, [])[0]).toEqual({ name: "You", you: true, roles: [], agents: [] });
  });
});
