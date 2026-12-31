// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { boardView, openSharedBead, stopBoard } from "./board";
import { forgetList, keepList } from "./beadLists";
import type { Bead } from "./boardLogic";
import type { Project } from "./logic";
import { beads, room } from "./boardTestFixtures";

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
