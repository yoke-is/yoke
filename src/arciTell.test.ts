import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bead } from "./boardLogic";

const state = { role: "host", projects: [{ id: "p", name: "Proj" }] };
const call = vi.fn();
const tellAboutTask = vi.fn();
const bannerAboutTask = vi.fn();
const askAboutTask = vi.fn();
vi.mock("./components/taskAsks", () => ({ askAboutTask: (...a: unknown[]) => askAboutTask(...a) }));
vi.mock("./app", () => ({ state, call: (...a: unknown[]) => call(...a), render: vi.fn() }));
vi.mock("./attention", () => ({ tellAboutTask: (...a: unknown[]) => tellAboutTask(...a), bannerAboutTask: (...a: unknown[]) => bannerAboutTask(...a) }));

const bead = (over: Partial<Bead>): Bead => ({ id: "t", title: "Ship it", description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: "u1", closed_at: null, created_by: "cl-106", ...over });

const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });

beforeEach(() => {
  stored.clear();
  call.mockReset();
  tellAboutTask.mockReset();
  bannerAboutTask.mockReset();
  askAboutTask.mockReset();
  state.role = "host";
  call.mockImplementation(async (cmd: string) => (cmd === "host_name" ? "DROdio" : cmd === "room_view" ? null : {}));
});

it("tells the host once when a task they're Accountable for finishes, however often the list is read", async () => {
  const { tellArci } = await import("./arciTell");
  const before = [bead({})];
  const after = [bead({ status: "closed", closed_at: "c1" })];
  await tellArci("p", before, after);
  await tellArci("p", before, after);
  expect(bannerAboutTask).toHaveBeenCalledTimes(1);
  expect(bannerAboutTask).toHaveBeenCalledWith("p", "Done: task-t Ship it · Proj", "");
});

it("an improvement note (label retro) finishing is told to no one, while the task beside it is", async () => {
  const { tellArci } = await import("./arciTell");
  const note = { id: "r9", title: "Retro: a lesson", labels: ["retro"] };
  await tellArci("p", [bead(note), bead({ id: "s9" })], [bead({ ...note, status: "closed", closed_at: "c1" }), bead({ id: "s9", status: "closed", closed_at: "c1" })]);
  expect(bannerAboutTask.mock.calls).toEqual([["p", "Done: task-s9 Ship it · Proj", ""]]);
});

it("several changes in one read make one notice, so none replaces another", async () => {
  const { tellArci } = await import("./arciTell");
  await tellArci("p", [bead({ id: "m1" }), bead({ id: "m2", title: "Test it" })], [bead({ id: "m1", status: "closed", closed_at: "x" }), bead({ id: "m2", title: "Test it", status: "blocked", updated_at: "u5" })]);
  expect(bannerAboutTask).toHaveBeenCalledTimes(1);
  expect(bannerAboutTask).toHaveBeenCalledWith("p", "2 tasks changed · Proj", "Blocked: task-m2 Test it\nDone: task-m1 Ship it");
});

it("a task that leaves the list and comes back is told of again; until then it isn't", async () => {
  const { tellArci } = await import("./arciTell");
  const open = [bead({ id: "r1" })];
  const done = [bead({ id: "r1", status: "closed", closed_at: "c7" })];
  await tellArci("p", open, done);
  await tellArci("p", open, done);
  expect(bannerAboutTask).toHaveBeenCalledTimes(1);
  await tellArci("p", done, []);
  await tellArci("p", open, done);
  expect(bannerAboutTask).toHaveBeenCalledTimes(2);
});

it("says nothing when someone else is Accountable and the host isn't Informed", async () => {
  const { tellArci } = await import("./arciTell");
  call.mockImplementation(async (cmd: string) =>
    cmd === "host_name" ? "DROdio" : cmd === "room_view" ? { members: [{ name: "Ana", admitted: true, role: "owner" }] } : cmd === "accountable_list" ? { t2: "Ana" } : {});
  await tellArci("p", [bead({ id: "t2" })], [bead({ id: "t2", status: "blocked", updated_at: "u9" })]);
  expect(bannerAboutTask).not.toHaveBeenCalled();
});

it("keeps what the host was told for the Inbox until a read shows it no longer holds", async () => {
  const { noteTaskNews, tellArci } = await import("./arciTell");
  const { readTaskNews } = await import("./taskNews");
  const open = [bead({ id: "n1" }), bead({ id: "n2", title: "Test it" })];
  const changed = [bead({ id: "n1", status: "closed", closed_at: "c1" }), bead({ id: "n2", title: "Test it", status: "blocked", updated_at: "u5" })];
  noteTaskNews("p", changed);
  await tellArci("p", open, changed);
  expect(readTaskNews().map((n) => [n.id, n.title, n.to, n.why])).toEqual(
    expect.arrayContaining([["n1", "Ship it", "done", "accountable"], ["n2", "Test it", "blocked", "accountable"]]),
  );
  // Unblocked: that news no longer holds, and goes; the finished task's stays.
  noteTaskNews("p", [changed[0], bead({ id: "n2", title: "Test it", updated_at: "u6" })]);
  expect(readTaskNews().map((n) => n.id)).toEqual(["n1"]);
  // Gone from the list (deleted, or the project's tasks moved): it goes too.
  noteTaskNews("p", []);
  expect(readTaskNews()).toEqual([]);
});

it("drops news that stopped holding while Yoke was quit at the first read after a launch", async () => {
  const { noteTaskNews, tellArci } = await import("./arciTell");
  const blocked = [bead({ id: "q1", status: "blocked", updated_at: "u2" })];
  noteTaskNews("p", blocked);
  await tellArci("p", [bead({ id: "q1" })], blocked);
  vi.resetModules();
  const fresh = await import("./arciTell");
  const { readTaskNews } = await import("./taskNews");
  expect(readTaskNews().map((n) => n.id)).toEqual(["q1"]);
  fresh.noteTaskNews("p", [bead({ id: "q1", updated_at: "u3" })]);
  expect(readTaskNews()).toEqual([]);
});

it("doesn't keep news a newer read already showed untrue while this one waited", async () => {
  const { noteTaskNews, tellArci } = await import("./arciTell");
  const { readTaskNews } = await import("./taskNews");
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  call.mockImplementation(async (cmd: string) => {
    await held;
    return cmd === "host_name" ? "DROdio" : cmd === "room_view" ? null : {};
  });
  const blocked = [bead({ id: "w1", status: "blocked", updated_at: "u2" })];
  noteTaskNews("p", blocked);
  const telling = tellArci("p", [bead({ id: "w1" })], blocked);
  noteTaskNews("p", [bead({ id: "w1", updated_at: "u3" })]);
  release();
  await telling;
  expect(bannerAboutTask).toHaveBeenCalledTimes(1);
  expect(readTaskNews()).toEqual([]);
});

it("keeps nothing for the Inbox from a change that concerns someone else", async () => {
  const { tellArci } = await import("./arciTell");
  const { readTaskNews } = await import("./taskNews");
  call.mockImplementation(async (cmd: string) =>
    cmd === "host_name" ? "DROdio" : cmd === "room_view" ? { members: [{ name: "Ana", admitted: true, role: "owner" }] } : cmd === "accountable_list" ? { t3: "Ana" } : {});
  await tellArci("p", [bead({ id: "t3" })], [bead({ id: "t3", status: "closed", closed_at: "c2" })]);
  expect(readTaskNews()).toEqual([]);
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
    expect(tellAboutTask.mock.calls).toEqual([["room", "Done: task-t Ship it · Proj", ""]]);
    vi.resetModules();
    const restarted = await import("./arciTell");
    await restarted.tellGuest("room", "sam");
    expect(tellAboutTask).toHaveBeenCalledTimes(1);
    hostSends(shipped, { at: 9, id: "u", title: "Test it", to: "blocked", tell: { sam: "informed" } });
    await restarted.tellGuest("room", "sam");
    expect(tellAboutTask.mock.calls.slice(1)).toEqual([["room", "Blocked: task-u Test it · Proj", "You're on its Informed list."]]);
    // A guest has no Inbox to find it in later, so it is said in the window, not by banner alone.
    expect(bannerAboutTask).not.toHaveBeenCalled();
  });

  it("gets one notice for several changes, and none for those that concern only others", async () => {
    hostSends(shipped, { ...shipped, at: 6, title: "Not theirs", tell: { kim: "accountable" } }, { ...shipped, at: 7, title: "Test it", to: "blocked" });
    const { tellGuest } = await import("./arciTell");
    await tellGuest("room", "sam");
    expect(tellAboutTask.mock.calls).toEqual([["room", "2 tasks changed · Proj", "Blocked: task-t Test it\nDone: task-t Ship it"]]);
    await tellGuest("room", "sam");
    await tellGuest("room", "lee");
    expect(tellAboutTask).toHaveBeenCalledTimes(1);
    // Kim signs in to the same browser, and is told of hers.
    await tellGuest("room", "kim");
    expect(tellAboutTask.mock.lastCall).toEqual(["room", "3 tasks changed · Proj", "Blocked: task-t Test it\nDone: task-t Ship it\nDone: task-t Not theirs"]);
  });

  it("is told once of being put on a task's list, beside the changes, and not of others being put there", async () => {
    const consulted = { at: 6, id: "t", title: "Ship it", list: "consulted", by: "Dan", to: ["sam"] };
    const kims = { at: 7, id: "u", title: "Test it", list: "informed", by: "Dan", to: ["kim"] };
    hostSends(shipped, consulted, kims);
    const { tellGuest } = await import("./arciTell");
    await tellGuest("room", "sam");
    await tellGuest("room", "sam");
    expect(askAboutTask.mock.calls).toEqual([["room", [consulted]]]);
    // Not taken for a blocked or done change.
    expect(tellAboutTask.mock.calls).toEqual([["room", "Done: task-t Ship it · Proj", ""]]);
    await tellGuest("room", "kim");
    expect(askAboutTask.mock.lastCall).toEqual(["room", [kims]]);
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
    expect(tellAboutTask.mock.calls).toEqual([["room", "Blocked: task-u Test it · Proj", "You're on its Informed list."]]);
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
    expect(tellAboutTask.mock.calls).toEqual([["room", "Done: task-t Ship it · Proj", ""]]);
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
  expect(bannerAboutTask).not.toHaveBeenCalled();
});

it("doesn't tell the host they're Accountable for a task filed from someone else's chat message", async () => {
  const { tellArci } = await import("./arciTell");
  call.mockImplementation(async (cmd: string) => (cmd === "host_name" ? "DROdio" : cmd === "room_view" ? { members: [{ name: "Ana", admitted: true, role: "owner" }] } : {}));
  const filed = (over: Partial<Bead>) => bead({ id: "f", title: "Asked for", description: "From msg-01ANA.", ...over });
  const ana = (id: string) => (id === "01ANA" ? { name: "Ana", host: false } : null);
  await tellArci("p", [filed({})], [filed({ status: "closed", closed_at: "c9" })], ana);
  expect(bannerAboutTask).not.toHaveBeenCalled();
});
