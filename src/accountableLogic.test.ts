import { describe, expect, it } from "vitest";
import { accountableChoices, accountableFor, accountablePeople, chosenOption, defaultLabel, PROJECT, sentChoices, sentDefaults, sentPicks } from "./accountableLogic";

const people = accountablePeople("DROdio", [
  { name: "Ana", admitted: true, role: "owner" },
  { name: "Ben", admitted: true },
  { name: "Cy", admitted: true, role: "viewer" },
  { name: "Dee", admitted: false, role: "owner" },
]);

describe("accountablePeople", () => {
  it("is the host and admitted Owners and Collaborators, never a Viewer or someone waiting", () => {
    expect(people).toEqual(["DROdio", "Ana", "Ben"]);
  });
});

describe("accountableFor", () => {
  const epic = { id: "e", created_by: "Ana" };
  const task = { id: "t", parent: "e", created_by: "fern" };
  const byId = new Map([["e", epic], ["t", task]]);

  it("an epic defaults to the person who created it", () => {
    expect(accountableFor(epic, byId, {}, people, "DROdio")).toEqual({ name: "Ana", from: "creator" });
  });

  it("a task inherits its epic's, chosen or default", () => {
    expect(accountableFor(task, byId, {}, people, "DROdio")).toEqual({ name: "Ana", from: "epic" });
    expect(accountableFor(task, byId, { e: "Ben" }, people, "DROdio")).toEqual({ name: "Ben", from: "epic" });
  });

  it("a task under an epic that falls back to the host says so", () => {
    const e2: { id: string; parent?: string; created_by?: string } = { id: "e2", created_by: "ops" };
    const t2 = { id: "t2", parent: "e2" };
    expect(accountableFor(t2, new Map([["e2", e2], ["t2", t2]]), {}, people, "DROdio")).toEqual({ name: "DROdio", from: "host" });
  });

  it("the host's choice on the task wins", () => {
    expect(accountableFor(task, byId, { t: "ben", e: "Ana" }, people, "DROdio")).toEqual({ name: "Ben", from: "chosen" });
  });

  it("a task made in chat by a person is theirs; one an agent made is the host's", () => {
    expect(accountableFor({ id: "x", created_by: "ben" }, byId, {}, people, "DROdio")).toEqual({ name: "Ben", from: "creator" });
    expect(accountableFor({ id: "y", created_by: "cl-106" }, byId, {}, people, "DROdio")).toEqual({ name: "DROdio", from: "host" });
  });

  describe("a task an agent filed from someone's chat message", () => {
    // Messages in the thread: who sent each. `host` is the host's own message.
    const sent: Record<string, { name: string; host: boolean }> = {
      "01ANA": { name: "Ana", host: false },
      "01HOST": { name: "", host: true },
      "01CY": { name: "Cy", host: false },
    };
    const by = (id: string) => sent[id] ?? null;
    const filed = (msg: string, over = {}) => ({ id: "f", created_by: "cl-106", description: `Asked in msg-${msg}. Make it blue.`, ...over });

    it("is that message's author's, saying so", () => {
      expect(accountableFor(filed("01ANA"), byId, {}, people, "DROdio", by)).toEqual({ name: "Ana", from: "message" });
      expect(defaultLabel({ name: "Ana", from: "message" })).toBe("Ana (asked in chat)");
    });

    it.each(["s-01ANA", "s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f"])("is that author's too when the message was read from the project's server, %s", (msg) => {
      const server = (id: string) => (id === msg ? { name: "Ana", host: false } : null);
      expect(accountableFor(filed(msg), byId, {}, people, "DROdio", server)).toEqual({ name: "Ana", from: "message" });
    });

    it("is the host's when the host sent it, still as the message's", () => {
      expect(accountableFor(filed("01HOST"), byId, {}, people, "DROdio", by)).toEqual({ name: "DROdio", from: "message" });
    });

    it("falls back when the author can't be Accountable or the message isn't in the thread", () => {
      expect(accountableFor(filed("01CY"), byId, {}, people, "DROdio", by)).toEqual({ name: "DROdio", from: "host" });
      expect(accountableFor(filed("01GONE"), byId, {}, people, "DROdio", by)).toEqual({ name: "DROdio", from: "host" });
    });

    it("gives way to a choice, an epic's real Accountable and a person who created it", () => {
      expect(accountableFor(filed("01ANA"), byId, { f: "Ben" }, people, "DROdio", by)).toEqual({ name: "Ben", from: "chosen" });
      expect(accountableFor(filed("01ANA", { parent: "e" }), byId, {}, people, "DROdio", by)).toEqual({ name: "Ana", from: "epic" });
      expect(accountableFor(filed("01HOST", { created_by: "Ben" }), byId, {}, people, "DROdio", by)).toEqual({ name: "Ben", from: "creator" });
    });

    it("takes the first cited message a person who can be Accountable wrote", () => {
      expect(accountableFor({ id: "g", description: "See msg-01GONE and msg-01CY, then msg-01ANA." }, byId, {}, people, "DROdio", by)).toEqual({ name: "Ana", from: "message" });
    });

    it("is used under an epic that only falls back to the host", () => {
      const e3 = { id: "e3", created_by: "ops" };
      const t3 = filed("01ANA", { id: "t3", parent: "e3" });
      expect(accountableFor(t3, new Map([["e3", e3], ["t3", t3]]), {}, people, "DROdio", by)).toEqual({ name: "Ana", from: "message" });
    });
  });

  it("an agent's name is never Accountable, even if saved, nor a Viewer's", () => {
    expect(accountableFor({ id: "y", created_by: "Cy" }, byId, { y: "cl-106" }, people, "DROdio")).toEqual({ name: "DROdio", from: "host" });
  });

  it("an epic loop ends at the host", () => {
    const a = { id: "a", parent: "b" };
    const b = { id: "b", parent: "a" };
    expect(accountableFor(a, new Map([["a", a], ["b", b]]), {}, people, "DROdio").name).toBe("DROdio");
  });

  it("a task with no other default falls back to the project's Accountable person, while they may be", () => {
    const t = { id: "t", created_by: "cl-106" };
    const e = { id: "e", created_by: "cl-106" };
    const inE = { id: "in-e", parent: "e", created_by: "Ben" };
    const byId = new Map([["t", t], ["e", e], ["in-e", inE]]);
    const members = [{ id: "a1", name: "Ana", admitted: true, role: "owner" }, { id: "b1", name: "Ben", admitted: true }];
    const identity = { members, hostId: "h1" };
    const picked = { [PROJECT]: { id: "a1", name: "Ana" } };
    expect(accountableFor(t, byId, picked, people, "DROdio", undefined, identity)).toEqual({ name: "Ana", id: "a1", from: "project" });
    // A guest's board, without the members, matches the pick by name.
    expect(accountableFor(t, byId, { [PROJECT]: "Ana" }, people, "DROdio")).toEqual({ name: "Ana", from: "project" });
    // An epic that only has the project's default leaves its task to its own creator.
    expect(accountableFor(inE, byId, picked, people, "DROdio", undefined, identity)).toEqual({ name: "Ben", id: "b1", from: "creator" });
    // The host picked, or a pick who is a Viewer now: the host, as before.
    expect(accountableFor(t, byId, { [PROJECT]: "DROdio" }, people, "DROdio")).toEqual({ name: "DROdio", from: "host" });
    const viewer = { members: [{ ...members[0], role: "viewer" }, members[1]], hostId: "h1" };
    expect(accountableFor(t, byId, picked, people, "DROdio", undefined, viewer)).toEqual({ name: "DROdio", id: "h1", from: "host" });
  });

  it("the default's label says where it comes from", () => {
    expect(defaultLabel({ name: "Ana", from: "epic" })).toBe("Ana (from the epic)");
    expect(defaultLabel({ name: "Ana", from: "project" })).toBe("Ana (Accountable for the project)");
    expect(defaultLabel({ name: "DROdio", from: "host" })).toBe("DROdio (project owner)");
  });
});

describe("sentDefaults", () => {
  it("keeps the host's defaults it can show and leaves out the rest", () => {
    expect(sentDefaults({
      a: { name: "Ana", from: "message" },
      b: { name: "Dan", from: "host" },
      c: { name: "Ana", from: "somewhere" },
      d: { name: " ", from: "epic" },
      e: "Ana",
      f: null,
    })).toEqual({ a: { name: "Ana", from: "message" }, b: { name: "Dan", from: "host" } });
    for (const sent of [undefined, null, [], "x"]) expect(sentDefaults(sent)).toEqual({});
  });
});

describe("two people who share a name", () => {
  const members = [
    { id: "s1", name: "Sam", admitted: true, role: "owner" },
    { id: "s2", name: "Sam", admitted: true },
    { id: "v", name: "Vi", admitted: true, role: "viewer" },
    { id: "w", name: "Wes", admitted: false },
  ];
  const choices = accountableChoices("DROdio", members);
  const sam = (id: string) => ({ id, name: "Sam" });

  it("are two choices, each by id, after the host by name", () => {
    expect(choices).toEqual(["DROdio", sam("s1"), sam("s2")]);
  });

  it("each picked by id is the one Accountable, and shows as that option", () => {
    const task = { id: "t", created_by: "fern" };
    const identity = { members, hostId: "h" };
    for (const id of ["s1", "s2"]) {
      const chosen = { t: sam(id) };
      expect(accountableFor(task, new Map(), chosen, accountablePeople("DROdio", members), "DROdio", undefined, identity)).toEqual({ ...sam(id), from: "chosen" });
      expect(chosenOption(chosen.t, choices, "DROdio")).toEqual(sam(id));
    }
  });

  it("a pick by their shared name, from before ids, shows as that name; the host's as the host", () => {
    expect(chosenOption("sam", choices, "DROdio")).toBe("Sam");
    expect(chosenOption("drodio", choices, "DROdio")).toBe("DROdio");
    expect(chosenOption(sam("gone"), choices, "DROdio")).toBeUndefined();
    expect(chosenOption("", choices, "DROdio")).toBeUndefined();
  });

  it("reach a guest as the host's Mac sends them, by id, or by name from a host before ids", () => {
    expect(sentChoices(["DROdio", sam("s1"), { id: "", name: "x" }, 4], ["ignored"])).toEqual(["DROdio", sam("s1")]);
    expect(sentChoices(undefined, ["DROdio", "Sam"])).toEqual(["DROdio", "Sam"]);
    expect(sentPicks({ a: "Sam", b: "DROdio", c: 3 }, { a: "s2", b: 5 })).toEqual({ a: sam("s2"), b: "DROdio" });
    expect(sentPicks({ a: "Sam" }, undefined)).toEqual({ a: "Sam" });
    expect(sentPicks(null, {})).toEqual({});
  });
});
