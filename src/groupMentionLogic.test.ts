import { describe, expect, it } from "vitest";
import { groupMentions, offeredGroups } from "./groupMentionLogic";

describe("group mentions", () => {
  it("are @all, @all-people and @all-agents, except a handle an agent already has", () => {
    expect(groupMentions("p", []).map((m) => [m.handle, m.group])).toEqual([["all", "all"], ["all-people", "people"], ["all-agents", "agents"]]);
    expect(groupMentions("p", ["ALL"]).map((m) => m.handle)).toEqual(["all-people", "all-agents"]);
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
