import { describe, expect, it } from "vitest";
import { groupMentions, madeGroupMentions, offeredGroups } from "./groupMentionLogic";

describe("group mentions", () => {
  it("are @all, @all-people and @all-agents, except a handle an agent already has", () => {
    expect(groupMentions("p", []).map((m) => [m.handle, m.group])).toEqual([["all", "all"], ["all-people", "people"], ["all-agents", "agents"]]);
    expect(groupMentions("p", ["ALL"]).map((m) => m.handle)).toEqual(["all-people", "all-agents"]);
  });

  it("are the groups someone made too, by name, except one already taken and a channel for everyone", () => {
    const c = (id: string, name: string, people?: string[]) => ({ id, name, at: 1, ...(people ? { people } : {}) });
    const made = madeGroupMentions("p", [c("1", "Go to market", ["m1"]), c("2", "Bugs"), c("3", "Marble", ["m1"]), c("4", "go-to-market", ["m2"]), c("5", "Équipe", ["m1"])], ["marble"]);
    expect(made.map((m) => [m.handle, m.group, m.label])).toEqual([["go-to-market", "people", "Everyone in Go to market"], ["equipe", "people", "Everyone in Équipe"]]);
  });

  it("are offered only as far as they reach someone", () => {
    const all = groupMentions("p", []);
    const offered = (o: { people: boolean; agents: boolean }) => offeredGroups(all, o).map((m) => m.handle);
    expect(offered({ people: true, agents: true })).toEqual(["all", "all-people", "all-agents"]);
    expect(offered({ people: false, agents: true })).toEqual(["all-agents"]);
    expect(offered({ people: true, agents: false })).toEqual(["all-people"]);
    expect(offered({ people: false, agents: false })).toEqual([]);
  });
});
