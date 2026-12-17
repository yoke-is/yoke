import { describe, expect, it } from "vitest";
import { arciKey, arciLabeller, resolveArci, type ArciEntry } from "./arciPeople";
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

describe("arciLabeller", () => {
  const role: Record<string, string> = { u1: "Owner", u2: "Collaborator", u3: "Collaborator", u4: "Collaborator" };
  const hint = (host: ArciEntry) => (e: ArciEntry) => e === host ? "project owner" : typeof e === "string" ? undefined : role[e.id];

  it("leaves a name no one else has alone", () => {
    const host = "Ada";
    const label = arciLabeller([host, { id: "u1", name: "Sam" }], hint(host));
    expect(label({ id: "u1", name: "Sam" })).toBe("Sam");
  });

  it("names the project owner who shares a member's name, with or without an id", () => {
    const host = "Sam";
    const label = arciLabeller([host, { id: "u1", name: "sam" }], hint(host));
    expect([label(host), label({ id: "u1", name: "sam" })]).toEqual(["Sam (project owner)", "sam (Owner)"]);
  });

  it("adds as much of the id's end as it takes when the role is shared too", () => {
    const a = { id: "user_aa1234", name: "Sam" }, b = { id: "user_bb1234", name: "Sam" };
    const label = arciLabeller([a, b], (e) => (typeof e === "string" ? undefined : "Collaborator"));
    expect([label(a), label(b)]).toEqual(["Sam (Collaborator, …a1234)", "Sam (Collaborator, …b1234)"]);
  });

  it("gives a name-only entry that several people share no hint it can't back", () => {
    const host = "Ada";
    const label = arciLabeller([host, { id: "u2", name: "Sam" }, { id: "u3", name: "Sam" }], hint(host));
    expect(label("Sam")).toBe("Sam");
  });
});

it("a name means whoever has it now, as the host's notifier reads it, even when someone else had it before", () => {
  const jo = { id: "j", name: "Jo" };
  const former = { id: "k", name: "Kim" };
  const members = [
    { id: "j", name: "Jo", admitted: true },
    { id: "k", name: "Kim", admitted: true },
  ];
  // Kim went by Jo before; Jo has the name now. An Informed entry saved as "Jo" is Jo.
  const prior = { k: ["Jo"] };
  expect(memberForIdentity(members, "Jo", undefined, prior)?.id).toBe("j");
  expect(resolveArci("Jo", [jo, former], prior)).toBe(jo);
  // A name nobody has now still means the one person who had it.
  expect(resolveArci("Jo", [former], prior)).toBe(former);
  expect(resolveArci("Jo", [former, { id: "l", name: "Lee" }], { k: ["Jo"], l: ["Jo"] })).toBeUndefined();
  // Someone who has left and had the name too makes it no one's, as on the host's Mac.
  const departed = { k: ["Jo"], gone: ["Jo"] };
  expect(memberForIdentity([{ id: "k", name: "Kim", admitted: true }], "Jo", undefined, departed)).toBeUndefined();
  expect(resolveArci("Jo", [former], departed)).toBeUndefined();
});
