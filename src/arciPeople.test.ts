import { expect, it } from "vitest";
import { arciKey, resolveArci } from "./arciPeople";
import { accountableFor, memberForIdentity } from "./accountableLogic";

const ana = { id: "a", name: "Anika" };
const other = { id: "b", name: "Sam" };
const namesake = { id: "c", name: "Sam" };

it("finds a person by ID whatever their name is now, and a name only when it is one person's", () => {
  const choices = [ana, other, namesake, "fern"];
  expect(resolveArci({ id: "a", name: "Ana" }, choices)).toBe(ana);
  expect(resolveArci({ id: "gone", name: "Anika" }, choices)).toBeUndefined();
  expect(resolveArci(" FERN ", choices)).toBe("fern");
  expect(resolveArci("Sam", choices)).toBeUndefined();
  expect(resolveArci("Ana", choices, { a: ["Ana"] })).toBe(ana);
  expect(resolveArci("", choices)).toBeUndefined();
});

it("a name the host goes by is the host's, even when a member shares it", () => {
  const host = "Sam";
  expect(resolveArci("sam", [host, other, namesake], undefined, host)).toBe(host);
});

it("keys people by ID and everyone else by name", () => {
  expect(arciKey({ id: "a", name: "Ana" })).toBe(arciKey({ id: "a", name: "Anika" }));
  expect(arciKey("Fern ")).toBe(arciKey("fern"));
  expect(arciKey({ id: "fern", name: "x" })).not.toBe(arciKey("fern"));
});

it("a member is found by ID, or by a current or earlier name only one admitted member has had", () => {
  const members = [
    { id: "a", name: "Anika", admitted: true },
    { id: "b", name: "Sam", admitted: true },
    { id: "c", name: "Sam", admitted: true },
    { id: "d", name: "Dee", admitted: false },
  ];
  expect(memberForIdentity(members, "whoever", "a")?.id).toBe("a");
  expect(memberForIdentity(members, "Dee", "d")).toBeUndefined();
  expect(memberForIdentity(members, "ana", undefined, { a: ["Ana"] })?.id).toBe("a");
  expect(memberForIdentity(members, "Sam")).toBeUndefined();
  // A name is whoever has it now, though someone else had it before.
  expect(memberForIdentity(members, "Anika", undefined, { b: ["Anika"] })?.id).toBe("a");
  // An earlier name two people have had says neither.
  expect(memberForIdentity(members, "Ana", undefined, { a: ["Ana"], b: ["Ana"] })).toBeUndefined();
});

it("someone new who takes a name another member gave up is the one a pick of it means", () => {
  const members = [
    { id: "m1", name: "Samuel", admitted: true, role: "collaborator" },
    { id: "m3", name: "Sam", admitted: true, role: "collaborator" },
  ];
  const task = { id: "t", created_by: "Sam" };
  const of = (chosen: Record<string, string>) =>
    accountableFor(task, new Map([["t", task]]), chosen, ["Dan", "Samuel", "Sam"], "Dan", undefined, { members, priorNames: { m1: ["Sam"] } });
  expect(of({ t: "Sam" })).toEqual({ id: "m3", name: "Sam", from: "chosen" });
  expect(of({})).toEqual({ id: "m3", name: "Sam", from: "creator" });
});

it("a Viewer sharing a name doesn't keep the one who may be Accountable from being found", () => {
  const members = [
    { id: "a", name: "Ana", admitted: true, role: "collaborator" },
    { id: "v", name: "ana", admitted: true, role: "viewer" },
  ];
  const task = { id: "t", created_by: "Ana" };
  const picked = accountableFor(task, new Map([["t", task]]), {}, ["Dan", "Ana"], "Dan", undefined, { members });
  expect(picked).toEqual({ id: "a", name: "Ana", from: "creator" });
});

it("a pick of a name two members share still stands, naming no one in particular", () => {
  const members = [
    { id: "s1", name: "Sam", admitted: true, role: "collaborator" },
    { id: "s2", name: "Sam", admitted: true, role: "owner" },
  ];
  const task = { id: "t", created_by: "Dan" };
  const picked = accountableFor(task, new Map([["t", task]]), { t: "sam" }, ["Dan", "Sam"], "Dan", undefined, { members });
  expect(picked).toEqual({ name: "Sam", from: "chosen" });
});
