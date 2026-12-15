import { describe, expect, it } from "vitest";
import { assigneeChoices } from "./assigneeLogic";

const member = (name: string, admitted = true) => ({ id: name, name, admitted });

describe("assigneeChoices", () => {
  it("offers Invite people while the host is the only person", () => {
    expect(assigneeChoices("DROdio", [], null, true)).toEqual({ people: ["DROdio"], invite: true });
    // A guest still waiting to be let in is not one of the people yet.
    expect(assigneeChoices("DROdio", [member("Sam", false)], null, true).invite).toBe(true);
  });

  it("lists the host, then everyone admitted to the room, once each", () => {
    expect(assigneeChoices("DROdio", [member("Sam"), member("drodio"), member("Ana"), member("Sam")], null, true)).toEqual({ people: ["DROdio", "Sam", "Ana"], invite: false });
  });

  it("keeps an assignee who isn't one of the people, so the picker shows what bd has", () => {
    expect(assigneeChoices("DROdio", [], "cl-106", true)).toEqual({ people: ["DROdio", "cl-106"], invite: true });
    expect(assigneeChoices("DROdio", [member("Sam")], "sam", false).people).toEqual(["DROdio", "Sam"]);
  });

  it("offers no invite where inviting isn't possible", () => {
    expect(assigneeChoices("DROdio", [], null, false).invite).toBe(false);
  });

  it("skips blank names", () => {
    expect(assigneeChoices("  ", [member(" ")], "  ", true)).toEqual({ people: [], invite: true });
  });
});
