import { describe, expect, it } from "vitest";
import { assigneeChoices } from "./assigneeLogic";

const member = (name: string, admitted = true) => ({ id: name, name, admitted });

describe("assigneeChoices", () => {
  it("offers Invite people while the host is the only person", () => {
    expect(assigneeChoices("Marlow", [], null, true)).toEqual({ people: ["Marlow"], agents: [], others: [], invite: true });
    // A guest still waiting to be let in is not one of the people yet.
    expect(assigneeChoices("Marlow", [member("Sam", false)], null, true).invite).toBe(true);
  });

  it("lists the host, then everyone admitted to the room, once each", () => {
    expect(assigneeChoices("Marlow", [member("Sam"), member("marlow"), member("Ana"), member("Sam")], null, true)).toEqual({ people: ["Marlow", "Sam", "Ana"], agents: [], others: [], invite: false });
  });

  it("keeps an assignee who isn't one of the people, so the picker shows what bd has", () => {
    expect(assigneeChoices("Marlow", [], "cl-106", true)).toEqual({ people: ["Marlow", "cl-106"], agents: [], others: [], invite: true });
    expect(assigneeChoices("Marlow", [member("Sam")], "sam", false).people).toEqual(["Marlow", "Sam"]);
  });

  it("offers no invite where inviting isn't possible", () => {
    expect(assigneeChoices("Marlow", [], null, false).invite).toBe(false);
  });

  it("skips blank names", () => {
    expect(assigneeChoices("  ", [member(" ")], "  ", true)).toEqual({ people: [], agents: [], others: [], invite: true });
  });
});

describe("assigneeChoices with agents", () => {
  it("lists the project's agents after the people, once each, never as a person", () => {
    expect(assigneeChoices("Marlow", [{ name: "Sam", admitted: true }], null, true, ["cl-106", "CL-106", "sam", "fern"]))
      .toEqual({ people: ["Marlow", "Sam"], agents: ["cl-106", "fern"], others: [], invite: false });
  });

  it("an agent already Responsible is picked from the agents, not added as a person", () => {
    expect(assigneeChoices("Marlow", [], "fern", false, ["fern"])).toEqual({ people: ["Marlow"], agents: ["fern"], others: [], invite: false });
  });

  it("someone bd names who is neither a person nor a running agent is listed apart", () => {
    expect(assigneeChoices("Marlow", [], "old-agent", false, ["fern"])).toEqual({ people: ["Marlow"], agents: ["fern"], others: ["old-agent"], invite: false });
  });
});
