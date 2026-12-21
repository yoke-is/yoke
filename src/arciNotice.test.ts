import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Bead } from "./boardLogic";
import { accountableFor, PROJECT } from "./accountableLogic";
import { changesBetween, hostHears, informedNote, noticeFor } from "./arciNotice";

const bead = (over: Partial<Bead>): Bead => ({ id: "t", title: "Task", description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: "u1", closed_at: null, ...over });

describe("changesBetween", () => {
  it("leaves out improvement notes (label retro): their changes are no one's news", () => {
    const before = [bead({ id: "a" }), bead({ id: "r", labels: ["retro"] }), bead({ id: "s", labels: ["retro"] })];
    const after = [
      bead({ id: "a", status: "closed", closed_at: "c1" }),
      bead({ id: "r", labels: ["retro"], status: "closed", closed_at: "c1" }),
      bead({ id: "s", labels: ["retro", "blocked"] }),
    ];
    expect(changesBetween(before, after).map((c) => c.id)).toEqual(["a"]);
  });

  it("finds tasks that became blocked or done, not ones already so, new ones or epics", () => {
    const before = [bead({ id: "a" }), bead({ id: "b" }), bead({ id: "c", status: "blocked" }), bead({ id: "e", issue_type: "epic" })];
    const after = [
      bead({ id: "a", status: "blocked", updated_at: "u2" }),
      bead({ id: "b", status: "closed", closed_at: "c1" }),
      bead({ id: "c", status: "blocked" }),
      bead({ id: "d", status: "closed" }),
      bead({ id: "e", issue_type: "epic", status: "closed" }),
    ];
    expect(changesBetween(before, after).map((c) => [c.id, c.to, c.key])).toEqual([["a", "blocked", "blocked|u2|"], ["b", "done", "done|c1|"]]);
  });

  it("blocked again by a reopened blocker is a new change; a late read of the same block isn't", () => {
    const dep = { depends_on_id: "x", type: "blocks" };
    const open = (u: string) => [bead({ id: "x", updated_at: u }), bead({ id: "t", dependencies: [dep] })];
    const shut = (u: string) => [bead({ id: "x", status: "closed", updated_at: u }), bead({ id: "t", dependencies: [dep] })];
    const first = changesBetween(shut("x1"), open("x2"));
    const again = changesBetween(shut("x3"), open("x4"));
    expect(first.map((c) => [c.id, c.to])).toEqual([["t", "blocked"]]);
    expect(again[0].key).not.toBe(first[0].key);
    expect(changesBetween(shut("x1"), open("x2"))[0].key).toBe(first[0].key);
  });

  it("only the open blockers are in the key: its epic or a closed dependency changing doesn't make the same block new", () => {
    const deps = [{ depends_on_id: "x", type: "blocks" }, { depends_on_id: "y", type: "blocks" }];
    const read = (epic: string, y: string) => [
      bead({ id: "e", issue_type: "epic", updated_at: epic }),
      bead({ id: "x", updated_at: "x1" }),
      bead({ id: "y", status: "closed", updated_at: y }),
      bead({ id: "t", parent: "e", dependencies: deps }),
    ];
    const was = [bead({ id: "x", status: "closed" }), bead({ id: "t", parent: "e", dependencies: deps })];
    expect(changesBetween(was, read("e1", "y1"))[0].key).toBe(changesBetween(was, read("e2", "y2"))[0].key);
  });

  it("a task with the blocked label counts as blocked", () => {
    expect(changesBetween([bead({})], [bead({ labels: ["blocked"] })]).map((c) => c.to)).toEqual(["blocked"]);
  });
});

it("what changed and who is Accountable are as the host's app has them, which tells the guests", () => {
  const shared = JSON.parse(readFileSync(new URL("../test-fixtures/task-changes.json", import.meta.url), "utf8")) as {
    before: Partial<Bead>[]; after: Partial<Bead>[]; changes: Record<string, string>;
    host: string; people: string[]; chosen: Record<string, string>; messages: Record<string, string>; tasks: Partial<Bead>[]; accountable: Record<string, string>;
    defaults: Record<string, { name: string; from: string }>;
    with_project: { project: string; accountable: Record<string, string>; defaults: Record<string, { name: string; from: string }> };
  };
  const changes = changesBetween(shared.before.map(bead), shared.after.map(bead));
  expect(Object.fromEntries(changes.map((c) => [c.id, c.to]))).toEqual(shared.changes);
  const tasks = shared.tasks.map(bead);
  const byId = new Map(tasks.map((b) => [b.id, b]));
  const author = (id: string) => (shared.messages[id] ? { name: shared.messages[id], host: shared.messages[id] === shared.host } : null);
  // As the host left it, then with a project's own Accountable person to fall back to.
  const cases = [
    shared,
    { ...shared.with_project, chosen: { ...shared.chosen, [PROJECT]: shared.with_project.project } },
  ];
  for (const { chosen, accountable, defaults: expected } of cases) {
    expect(Object.fromEntries(tasks.map((b) => [b.id, accountableFor(b, byId, chosen, shared.people, shared.host, author).name]))).toEqual(accountable);
    // A task's default, its own pick aside, where it turned on a cited message: the host's Mac sends these to guests.
    const defaults = tasks.flatMap((b) => {
      let cites = false;
      const asked = (id: string) => ((cites = true), author(id));
      const { name, from } = accountableFor(b, byId, { ...chosen, [b.id]: "" }, shared.people, shared.host, asked);
      return cites ? [[b.id, { name, from }]] : [];
    });
    expect(Object.fromEntries(defaults)).toEqual(expected);
  }
});

describe("hostHears", () => {
  const epic = bead({ id: "e", issue_type: "epic", created_by: "Ana" });
  const task = bead({ id: "t", parent: "e", created_by: "fern" });
  const byId = new Map([["e", epic], ["t", task]]);
  const members = [{ name: "Ana", admitted: true, role: "owner" }];

  it("the host hears when they're Accountable", () => {
    expect(hostHears(task, byId, { t: "DROdio" }, {}, "DROdio", members)).toBe("accountable");
  });

  it("a task an agent filed, with the project's Accountable person named, is theirs to hear about, not the host's", () => {
    const filed = bead({ id: "f", created_by: "fern" });
    const all = new Map([["f", filed]]);
    expect(hostHears(filed, all, {}, {}, "DROdio", members)).toBe("accountable");
    expect(hostHears(filed, all, { [PROJECT]: "Ana" }, {}, "DROdio", members)).toBeNull();
  });

  it("or on the Informed list, but not when someone else is Accountable and they aren't listed", () => {
    expect(hostHears(task, byId, {}, { t: { informed: ["drodio"] } }, "DROdio", members)).toBe("informed");
    expect(hostHears(task, byId, {}, { t: { consulted: ["DROdio"] } }, "DROdio", members)).toBeNull();
  });

  it("agrees with the task page on a task filed from someone's chat message", () => {
    const filed = bead({ id: "f", created_by: "cl-106", description: "From msg-01ANA." });
    const ana = (id: string) => (id === "01ANA" ? { name: "Ana", host: false } : null);
    const host = (id: string) => (id === "01ANA" ? { name: "", host: true } : null);
    // Ana asked for it, so she is Accountable and the host isn't told as such.
    expect(hostHears(filed, new Map([["f", filed]]), {}, {}, "DROdio", members, ana)).toBeNull();
    expect(hostHears(filed, new Map([["f", filed]]), {}, {}, "DROdio", members, host)).toBe("accountable");
  });

  it("with no host name, no one hears", () => {
    expect(hostHears(task, byId, {}, {}, " ", [])).toBeNull();
  });
});

it("the notice names the change by its typed id and why the host hears it, and several share one, a line each, blocked first", () => {
  const c = { id: "yoke-ab1", title: "Ship it", to: "done" as const, key: "k" };
  expect(noticeFor([])).toBeNull();
  expect(noticeFor([{ change: { ...c, to: "blocked" }, why: "informed" }])).toEqual({ title: "Blocked: task-ab1 Ship it", body: "You're on its Informed list." });
  expect(noticeFor([{ change: c, why: "asked" }])).toEqual({ title: "Done: task-ab1 Ship it", body: "You asked for it." });
  expect(noticeFor([
    { change: c, why: "accountable" },
    { change: { ...c, id: "yoke-cd2.1", title: "Test it", to: "blocked" }, why: "informed" },
    { change: { ...c, id: "yoke-ef3", title: "Tag it" }, why: "accountable" },
  ])).toEqual({ title: "3 tasks changed", body: "Blocked: task-cd2.1 Test it\nDone: task-ab1 Ship it\nDone: task-ef3 Tag it" });
});

it("a task changing doesn't tell its Accountable person again that they are", () => {
  const c = { id: "yoke-ab1", title: "Ship it", to: "done" as const, key: "k" };
  expect(noticeFor([{ change: c, why: "accountable" }])).toEqual({ title: "Done: task-ab1 Ship it", body: "" });
  expect(noticeFor([{ change: { ...c, to: "blocked" }, why: "accountable" }])).toEqual({ title: "Blocked: task-ab1 Ship it", body: "" });
});

describe("informedNote", () => {
  it("says the host is told only when they are Accountable or Informed", () => {
    expect(informedNote("DROdio", [], "DROdio", [])).toBe("You're told here when it's blocked or done.");
    expect(informedNote("DROdio", ["Ana"], "Ana", ["drodio", "fern"], undefined, ["fern"])).toBe("You're told here when it's blocked or done. Yoke tells fern in chat when it's blocked or done.");
  });

  it("says Yoke tells the project's agents, once each, under the name the list has", () => {
    expect(informedNote("DROdio", ["Ana"], "Ana", ["cl-106", "ana", "Wren", "CL-106"], undefined, ["CL-106", "Wren"])).toBe("Yoke tells cl-106 and Wren in chat when it's blocked or done.");
  });

  it("names once each the agents no longer in the project, and people who left, as not told", () => {
    expect(informedNote("DROdio", ["Ana"], "Ana", ["cl-106", "ana", "Ben", "CL-106"], undefined, ["fern"])).toBe("cl-106 and Ben aren't told.");
    expect(informedNote("DROdio", ["Ana"], "Ana", ["cl-106", "fern"], undefined, ["fern"])).toBe("Yoke tells fern in chat when it's blocked or done. cl-106 isn't told.");
  });

  it("knows an agent by its handle as well as its display name, and claims nothing of agents not yet read", () => {
    expect(informedNote("DROdio", [], "DROdio", ["cl-106"], undefined, ["cl-106", "Wren"])).toBe("You're told here when it's blocked or done. Yoke tells cl-106 in chat when it's blocked or done.");
    expect(informedNote("DROdio", [], "DROdio", ["cl-106", "Ben"], undefined, null)).toBe("You're told here when it's blocked or done.");
  });

  it("never counts a member picked by id, or an Accountable name, as an agent who is told", () => {
    expect(informedNote("DROdio", [], "fern", [{ id: "m9", name: "fern" }], undefined, ["fern"])).toBe("fern isn't told.");
  });

  it("says nothing when the guests it concerns are told, or there is no one", () => {
    expect(informedNote("DROdio", ["Ana", "Ben"], "Ana", [" ben"])).toBeNull();
    expect(informedNote("", [], "", [])).toBeNull();
  });
});

describe("being put on a list", () => {
  it("says who is consulting them, or keeping them informed, about which task or epic", async () => {
    const { addedLine } = await import("./arciNotice");
    expect(addedLine({ by: "DROdio", list: "consulted", id: "yoke-ab1", title: "Ship it" })).toBe("DROdio is consulting you about task-ab1 Ship it");
    expect(addedLine({ by: "DROdio", list: "informed", id: "yoke-ep2", title: "Launch", epic: true })).toBe("DROdio is keeping you informed about epic-ep2 Launch");
  });
});
