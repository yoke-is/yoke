// @vitest-environment happy-dom
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { boardView, openSharedBead, POLL_MS, stopBoard } from "./board";
import { forgetList, keepList } from "./beadLists";
import type { Bead } from "./boardLogic";
import type { Project } from "./logic";
import { beads, room } from "./boardTestFixtures";
import { BrowserStore } from "./web/store";
import { createGuestBridge } from "./web/tauri";

const proj: Project = { id: "p-shared", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
const task: Bead = { ...beads[0], id: "yoke-0cajl.5", title: "Publish and refresh encrypted item snapshots", status: "open" };
const epic: Bead = { ...beads[0], id: "yoke-0cajl", title: "Shared item links", issue_type: "epic", status: "open" };

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  stopBoard();
  forgetList(proj);
  vi.useRealTimers();
});

/** A host board whose first list of the project's tasks comes back after `ms`. */
function slowHost(ms: number) {
  const call = vi.fn((cmd: string, args?: { bead?: string; id?: string }) => {
    if (cmd === "beads_list") return new Promise((done) => setTimeout(() => done([task, epic]), ms));
    if (cmd === "bead_show") return Promise.resolve({ bead: [task, epic].find((b) => b.id === args?.bead) ?? task, comments: [] });
    return Promise.resolve(null);
  });
  const el = boardView(proj, call as never, false);
  document.body.append(el);
  return el;
}

const drawerTitle = (el: HTMLElement) => el.querySelector<HTMLInputElement>(".drawer .title-edit")?.value ?? null;

it.each([["task", task], ["epic", epic]] as const)("a shared %s opens once a slow first list arrives", async (kind, bead) => {
  const el = slowHost(15_000);
  const missing = vi.fn();
  openSharedBead("p-shared", bead.id, kind, missing);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(missing).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(drawerTitle(el)).toBe(bead.title));
  expect(missing).not.toHaveBeenCalled();
});

it("a task the loaded list doesn't hold is reported missing", async () => {
  slowHost(15_000);
  const missing = vi.fn();
  openSharedBead("p-shared", "yoke-gone", "task", missing);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(missing).toHaveBeenCalledTimes(1);
});

it("a guest's board still gives up when the host's snapshot never comes", async () => {
  const call = vi.fn((cmd: string) => Promise.resolve(cmd === "beads_list" ? [] : null));
  document.body.append(boardView(room, call as never, true));
  const missing = vi.fn();
  openSharedBead(room.id, task.id, "task", missing);
  await vi.advanceTimersByTimeAsync(9_000);
  expect(missing).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(missing).toHaveBeenCalledTimes(1);
});

const notSent = { kind: "not_ready", message: "This project hasn't sent its tasks to this Mac yet." };

it.each([["task", task], ["epic", epic]] as const)("a guest's shared %s opened before the host sends its tasks opens once they come", async (kind, bead) => {
  let sent = false;
  const call = vi.fn(async (cmd: string) => {
    if (cmd !== "beads_list") return null;
    if (!sent) throw notSent;
    return [task, epic];
  });
  const el = boardView(room, call as never, true);
  document.body.append(el);
  const missing = vi.fn();
  openSharedBead(room.id, bead.id, kind, missing);
  await vi.advanceTimersByTimeAsync(POLL_MS + 100);
  expect(call.mock.calls.filter(([cmd]) => cmd === "beads_list")).toHaveLength(2);
  expect(missing).not.toHaveBeenCalled();
  sent = true;
  await vi.advanceTimersByTimeAsync(POLL_MS);
  await vi.waitFor(() => expect(el.querySelector(".drawer")?.textContent).toContain(bead.title));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(missing).not.toHaveBeenCalled();
});

it("a guest's shared task is reported missing once, after 10 seconds, when the host never sends its tasks", async () => {
  const call = vi.fn(async (cmd: string) => { if (cmd === "beads_list") throw notSent; return null; });
  document.body.append(boardView(room, call as never, true));
  const missing = vi.fn();
  openSharedBead(room.id, task.id, "task", missing);
  await vi.advanceTimersByTimeAsync(9_000);
  expect(missing).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(missing).toHaveBeenCalledTimes(1);
});

it("a guest's read that fails for another reason reports the shared task missing", async () => {
  const call = vi.fn(async (cmd: string) => { if (cmd === "beads_list") throw { kind: "failed", message: "not this project" }; return null; });
  document.body.append(boardView(room, call as never, true));
  const missing = vi.fn();
  openSharedBead(room.id, task.id, "task", missing);
  await vi.advanceTimersByTimeAsync(100);
  expect(missing).toHaveBeenCalledTimes(1);
});

it("in the web app, a shared task opened before the host sends its tasks opens once they come", async () => {
  // The browser's own store and commands answer here, and its store needs real time.
  vi.useRealTimers();
  const relay = "https://yoke.is";
  const saved = { room: room.id, relay, key: "key", name: "Sam", member: "m", admitted: true, access: "viewer" };
  const store = await BrowserStore.open(new IDBFactory());
  await store.signIn({ sub: "sam", name: "Sam", signedIn: true });
  await store.write("sam", saved);
  const offline = async () => { throw new Error("offline"); };
  const bridge = createGuestBridge(store, { fetch: offline, token: async () => "test", socket: () => ({ close: () => {} }) as WebSocket, persist: async () => {}, changed: () => {}, stale: () => {}, now: () => 1000 }, () => "sam", relay, [relay]);
  try {
    const el = boardView(room, ((cmd: string, args: object) => bridge.invoke(cmd, args)) as never, true);
    document.body.append(el);
    const missing = vi.fn();
    openSharedBead(room.id, task.id, "task", missing);
    await vi.waitFor(() => expect(el.textContent).toContain("hasn't sent its task list to this browser yet"));
    expect(missing).not.toHaveBeenCalled();
    await store.write("sam", { ...saved, beads: { beads: [task, epic] } });
    // The Board reads again when the window comes forward.
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(el.querySelector(".drawer")?.textContent).toContain(task.title));
    expect(missing).not.toHaveBeenCalled();
  } finally { bridge.dispose(); store.db.close(); }
});

/** A host board opened from a cached list, whose fresh read waits until `answer` is called. */
function cachedHost(cached: Bead[]) {
  keepList(proj, cached);
  let answer: (list: Bead[]) => void = () => {};
  let fail: (e: unknown) => void = () => {};
  const call = vi.fn((cmd: string, args?: { bead?: string }) => {
    if (cmd === "beads_list") return new Promise((done, failed) => { answer = done; fail = failed; });
    if (cmd === "bead_show") return Promise.resolve({ bead: [task, epic].find((b) => b.id === args?.bead) ?? task, comments: [] });
    return Promise.resolve(null);
  });
  const el = boardView(proj, call as never, false);
  document.body.append(el);
  return { el, answer: (list: Bead[]) => answer(list), fail: (e: unknown) => fail(e) };
}

it("a shared task the cached list holds opens before bd's fresh read answers", async () => {
  const { el } = cachedHost([task, epic]);
  const missing = vi.fn();
  openSharedBead("p-shared", task.id, "task", missing);
  await vi.waitFor(() => expect(drawerTitle(el)).toBe(task.title));
  expect(missing).not.toHaveBeenCalled();
});

it("a shared task the cached list doesn't hold waits for the fresh read, which can hold it", async () => {
  const { el, answer } = cachedHost([epic]);
  const missing = vi.fn();
  openSharedBead("p-shared", task.id, "task", missing);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(missing).not.toHaveBeenCalled();
  expect(drawerTitle(el)).toBe(null);
  answer([task, epic]);
  await vi.waitFor(() => expect(drawerTitle(el)).toBe(task.title));
  expect(missing).not.toHaveBeenCalled();
});

it("a cached epic of the same id doesn't open for a shared task", async () => {
  const { el, answer } = cachedHost([{ ...epic, id: task.id }]);
  const missing = vi.fn();
  openSharedBead("p-shared", task.id, "task", missing);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(drawerTitle(el)).toBe(null);
  answer([task, epic]);
  await vi.waitFor(() => expect(drawerTitle(el)).toBe(task.title));
});

it("a host's first read that fails reports the shared task missing", async () => {
  const { fail } = cachedHost([epic]);
  const missing = vi.fn();
  openSharedBead("p-shared", task.id, "task", missing);
  await vi.advanceTimersByTimeAsync(100);
  expect(missing).not.toHaveBeenCalled();
  fail({ kind: "other", message: "bd failed" });
  await vi.waitFor(() => expect(missing).toHaveBeenCalledTimes(1));
});
