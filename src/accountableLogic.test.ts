import { describe, expect, it } from "vitest";
import { accountableFor, accountablePeople, defaultLabel } from "./accountableLogic";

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

  it("an agent's name is never Accountable, even if saved, nor a Viewer's", () => {
    expect(accountableFor({ id: "y", created_by: "Cy" }, byId, { y: "cl-106" }, people, "DROdio")).toEqual({ name: "DROdio", from: "host" });
  });

  it("an epic loop ends at the host", () => {
    const a = { id: "a", parent: "b" };
    const b = { id: "b", parent: "a" };
    expect(accountableFor(a, new Map([["a", a], ["b", b]]), {}, people, "DROdio").name).toBe("DROdio");
  });

  it("the default's label says where it comes from", () => {
    expect(defaultLabel({ name: "Ana", from: "epic" })).toBe("Ana (from the epic)");
    expect(defaultLabel({ name: "DROdio", from: "host" })).toBe("DROdio (project host)");
  });
});
