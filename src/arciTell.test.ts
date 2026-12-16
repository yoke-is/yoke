import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bead } from "./boardLogic";

const state = { role: "host", projects: [{ id: "p", name: "Proj" }] };
const call = vi.fn();
const tellAboutTask = vi.fn();
vi.mock("./app", () => ({ state, call: (...a: unknown[]) => call(...a) }));
vi.mock("./attention", () => ({ tellAboutTask: (...a: unknown[]) => tellAboutTask(...a) }));

const bead = (over: Partial<Bead>): Bead => ({ id: "t", title: "Ship it", description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: "u1", closed_at: null, created_by: "cl-106", ...over });

const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });

beforeEach(() => {
  stored.clear();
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

describe("a guest", () => {
  const shipped = { at: 5, id: "t", title: "Ship it", to: "done", tell: { sam: "accountable", kim: "informed" } };
  const hostSends = (...changes: unknown[]) => call.mockImplementation(async (cmd: string) => (cmd === "room_task_changes" ? changes : null));
  beforeEach(() => {
    state.role = "guest";
    state.projects = [{ id: "room", name: "Proj" }];
    // Sam's and Kim's Yokes have looked before, when nothing had changed.
    for (const member of ["sam", "kim"]) stored.set(`yoke.told.room.${member}`, "0");
  });

  it("is told of a change that concerns them once, also after their Yoke restarts, and then of the next", async () => {
    hostSends(shipped);
    const { tellGuest } = await import("./arciTell");
    await tellGuest("room", "sam");
    await tellGuest("room", "sam");
    expect(tellAboutTask.mock.calls).toEqual([["room", "Done: Ship it · Proj", "You're Accountable for it."]]);
    vi.resetModules();
    const restarted = await import("./arciTell");
    await restarted.tellGuest("room", "sam");
    expect(tellAboutTask).toHaveBeenCalledTimes(1);
    hostSends(shipped, { at: 9, id: "u", title: "Test it", to: "blocked", tell: { sam: "informed" } });
    await restarted.tellGuest("room", "sam");
    expect(tellAboutTask.mock.calls.slice(1)).toEqual([["room", "Blocked: Test it · Proj", "You're on its Informed list."]]);
  });

  it("gets one notice for several changes, and none for those that concern only others", async () => {
    hostSends(shipped, { ...shipped, at: 6, title: "Not theirs", tell: { kim: "accountable" } }, { ...shipped, at: 7, title: "Test it", to: "blocked" });
    const { tellGuest } = await import("./arciTell");
    await tellGuest("room", "sam");
    expect(tellAboutTask.mock.calls).toEqual([["room", "2 tasks changed · Proj", "Done: Ship it; Blocked: Test it"]]);
    await tellGuest("room", "sam");
    await tellGuest("room", "lee");
    expect(tellAboutTask).toHaveBeenCalledTimes(1);
    // Kim signs in to the same browser, and is told of hers.
    await tellGuest("room", "kim");
    expect(tellAboutTask.mock.lastCall).toEqual(["room", "3 tasks changed · Proj", "Done: Ship it; Done: Not theirs; Blocked: Test it"]);
  });

  it("isn't told on a new Mac of what changed before its first look at the host's tasks", async () => {
    stored.clear();
    const { tellGuest } = await import("./arciTell");
    call.mockResolvedValue(null);
    await tellGuest("room", "sam");
    hostSends(shipped);
    await tellGuest("room", "sam");
    expect(tellAboutTask).not.toHaveBeenCalled();
    hostSends(shipped, { at: 9, id: "u", title: "Test it", to: "blocked", tell: { sam: "informed" } });
    await tellGuest("room", "sam");
    expect(tellAboutTask.mock.calls).toEqual([["room", "Blocked: Test it · Proj", "You're on its Informed list."]]);
  });

  it("is told of the first change there ever is", async () => {
    stored.clear();
    const { tellGuest } = await import("./arciTell");
    hostSends();
    await tellGuest("room", "sam");
    hostSends(shipped);
    await tellGuest("room", "sam");
    expect(tellAboutTask).toHaveBeenCalledTimes(1);
  });

  it("in a browser hears what changed after they were let in, though they were at another tab until now", async () => {
    stored.clear();
    let here = false;
    let sent: unknown[] = [{ ...shipped, at: 3, title: "Before they joined" }];
    // What src/web/tauri.ts answers: a browser holds changes back while the person is away.
    call.mockImplementation(async (_cmd: string, args: { first?: boolean }) => (here || args.first ? sent : null));
    const { tellGuest } = await import("./arciTell");
    await tellGuest("room", "sam");
    sent = [...sent, shipped];
    await tellGuest("room", "sam");
    expect(tellAboutTask).not.toHaveBeenCalled();
    here = true;
    await tellGuest("room", "sam");
    expect(tellAboutTask.mock.calls).toEqual([["room", "Done: Ship it · Proj", "You're Accountable for it."]]);
  });

  it("hears nothing while the changes can't be read, and is told once they can", async () => {
    call.mockRejectedValue({ kind: "failed", message: "not in a room" });
    const { tellGuest } = await import("./arciTell");
    await tellGuest("room", "sam");
    expect(tellAboutTask).not.toHaveBeenCalled();
    hostSends(shipped);
    await tellGuest("room", "sam");
    expect(tellAboutTask).toHaveBeenCalledTimes(1);
  });
});

it("a guest's own list, cut to fit, tells no one and reads nothing", async () => {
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
