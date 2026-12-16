import { beforeEach, expect, it, vi } from "vitest";
import type { Bead } from "./boardLogic";

const state = { role: "host", projects: [{ id: "p", name: "Proj" }] };
const call = vi.fn();
const tellAboutTask = vi.fn();
vi.mock("./app", () => ({ state, call: (...a: unknown[]) => call(...a) }));
vi.mock("./attention", () => ({ tellAboutTask: (...a: unknown[]) => tellAboutTask(...a) }));

const bead = (over: Partial<Bead>): Bead => ({ id: "t", title: "Ship it", description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: "u1", closed_at: null, created_by: "cl-106", ...over });

beforeEach(() => {
  call.mockReset();
  tellAboutTask.mockReset();
  state.role = "host";
  call.mockImplementation(async (cmd: string) => (cmd === "host_name" ? "DROdio" : cmd === "room_view" ? null : {}));
});

it("tells the host once when a task they're Accountable for finishes, however often the list is read", async () => {
  const { tellArci } = await import("./arciTell");
  const before = [bead({})];
  const after = [bead({ status: "closed", closed_at: "c1" })];
  await tellArci("p", before, after);
  await tellArci("p", before, after);
  expect(tellAboutTask).toHaveBeenCalledTimes(1);
  expect(tellAboutTask).toHaveBeenCalledWith("p", "Done: Ship it · Proj", "You're Accountable for it.");
});

it("several changes in one read make one notice, so none replaces another", async () => {
  const { tellArci } = await import("./arciTell");
  await tellArci("p", [bead({ id: "m1" }), bead({ id: "m2", title: "Test it" })], [bead({ id: "m1", status: "closed", closed_at: "x" }), bead({ id: "m2", title: "Test it", status: "blocked", updated_at: "u5" })]);
  expect(tellAboutTask).toHaveBeenCalledTimes(1);
  expect(tellAboutTask).toHaveBeenCalledWith("p", "2 tasks changed · Proj", "Done: Ship it; Blocked: Test it");
});

it("a task that leaves the list and comes back is told of again; until then it isn't", async () => {
  const { tellArci } = await import("./arciTell");
  const open = [bead({ id: "r1" })];
  const done = [bead({ id: "r1", status: "closed", closed_at: "c7" })];
  await tellArci("p", open, done);
  await tellArci("p", open, done);
  expect(tellAboutTask).toHaveBeenCalledTimes(1);
  await tellArci("p", done, []);
  await tellArci("p", open, done);
  expect(tellAboutTask).toHaveBeenCalledTimes(2);
});

it("says nothing when someone else is Accountable and the host isn't Informed", async () => {
  const { tellArci } = await import("./arciTell");
  call.mockImplementation(async (cmd: string) =>
    cmd === "host_name" ? "DROdio" : cmd === "room_view" ? { members: [{ name: "Ana", admitted: true, role: "owner" }] } : cmd === "accountable_list" ? { t2: "Ana" } : {});
  await tellArci("p", [bead({ id: "t2" })], [bead({ id: "t2", status: "blocked", updated_at: "u9" })]);
  expect(tellAboutTask).not.toHaveBeenCalled();
});

it("a guest's Mac tells no one and reads nothing", async () => {
  const { tellArci } = await import("./arciTell");
  state.role = "guest";
  await tellArci("p", [bead({ id: "t3" })], [bead({ id: "t3", status: "closed", closed_at: "c3" })]);
  expect(call).not.toHaveBeenCalled();
  expect(tellAboutTask).not.toHaveBeenCalled();
});

it("doesn't tell the host they're Accountable for a task filed from someone else's chat message", async () => {
  const { tellArci } = await import("./arciTell");
  call.mockImplementation(async (cmd: string) => (cmd === "host_name" ? "DROdio" : cmd === "room_view" ? { members: [{ name: "Ana", admitted: true, role: "owner" }] } : {}));
  const filed = (over: Partial<Bead>) => bead({ id: "f", title: "Asked for", description: "From msg-01ANA.", ...over });
  const ana = (id: string) => (id === "01ANA" ? { name: "Ana", host: false } : null);
  await tellArci("p", [filed({})], [filed({ status: "closed", closed_at: "c9" })], ana);
  expect(tellAboutTask).not.toHaveBeenCalled();
});
