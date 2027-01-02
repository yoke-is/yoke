// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const role = vi.hoisted(() => ({ guest: false, owner: false, out: false }));
const call = vi.hoisted(() => vi.fn());
vi.mock("../role", () => ({ isGuestIn: () => role.guest, admittedOwner: () => (role.owner ? {} : null), guestShutOut: () => role.out }));
vi.mock("../app", () => ({ call, render: () => draw() }));
import { mergeQueueSection, queuedNumbers } from "./mergeQueue";
import type { MergeQueue } from "./mergeQueueLogic";

let id = "", n = 0;
const draw = () => document.body.replaceChildren(mergeQueueSection(id));
const view = (more: Partial<MergeQueue> = {}): MergeQueue => ({
  repository: "hooli/search", absent: false, failed: false, jump: null,
  queue: [127, 131, 129].map((number, i) => ({ number, title: `PR ${number}`, author: "sam", place: i + 1, state: "checking" })), ...more,
});
const waiting = (left_ms = 10_000) => view({ jump: { number: 129, by: "Andi", at: Date.now(), step: "waiting", left_ms } });
const buttons = () => [...document.querySelectorAll("button")].map(b => b.textContent);
const settle = () => vi.advanceTimersByTimeAsync(0);
const open = async (answer: MergeQueue | Error) => {
  call.mockImplementation(async () => { if (answer instanceof Error) throw answer; return answer; });
  draw();
  await settle();
};

beforeEach(() => { vi.useFakeTimers(); id = `p${++n}`; Object.assign(role, { guest: false, owner: false, out: false }); });
afterEach(() => { document.body.replaceChildren(); vi.advanceTimersByTime(1000); vi.useRealTimers(); call.mockReset(); });

it("offers Jump queue to the host and invited Owners, on every row but the first", async () => {
  await open(view());
  expect(buttons()).toEqual(["Jump queue", "Jump queue"]);
  expect(document.querySelector('[data-queued="127"] button')).toBeNull();
  expect(document.querySelector("a")!.getAttribute("href")).toBe("https://github.com/hooli/search/pull/127");
  expect([...queuedNumbers(id)]).toEqual([127, 131, 129]);
  Object.assign(role, { guest: true, owner: true });
  draw();
  expect(buttons()).toEqual(["Jump queue", "Jump queue"]);
});

it("shows everyone else the list alone, without a link when the repository isn't sent", async () => {
  role.guest = true;
  await open({ ...waiting(), repository: undefined });
  expect(document.querySelectorAll("li")).toHaveLength(3);
  expect(buttons()).toEqual([]);
  expect(document.querySelector("a")).toBeNull();
  expect(document.body.textContent).toContain("Moves to the front in 10 seconds.");
});

it("counts down with Undo, and takes the move back", async () => {
  await open(view());
  call.mockImplementation(async cmd => cmd === "merge_queue_undo" ? view() : waiting());
  document.querySelector<HTMLButtonElement>('[data-queued="129"] button')!.click();
  await settle();
  expect(call).toHaveBeenLastCalledWith("merge_queue_jump", { id, pr: 129 });
  expect(buttons()).toEqual(["Jump queue", "Undo"]);
  expect(document.querySelector<HTMLButtonElement>('[data-queued="131"] button')!.disabled).toBe(true);
  // The next look fails to answer: the count goes on.
  call.mockImplementation(cmd => cmd === "merge_queue_undo" ? Promise.resolve(view()) : new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(3000);
  expect(document.body.textContent).toContain("in 7 seconds");
  document.querySelector<HTMLButtonElement>('[data-queued="129"] button')!.click();
  await settle();
  expect(call).toHaveBeenLastCalledWith("merge_queue_undo", { id, pr: 129 });
  expect(buttons()).toEqual(["Jump queue", "Jump queue"]);
});

it("drops an answer from before the press, which doesn't know of it", async () => {
  await open(view());
  let late!: (v: MergeQueue) => void;
  call.mockImplementation(cmd => cmd === "merge_queue" ? new Promise(r => { late = r; }) : Promise.resolve(waiting()));
  await vi.advanceTimersByTimeAsync(6000);
  document.querySelector<HTMLButtonElement>('[data-queued="129"] button')!.click();
  await settle();
  late(view());
  await settle();
  expect(buttons()).toContain("Undo");
});

it("says why a press did nothing, and keeps the list when a later read fails", async () => {
  await open(view());
  call.mockImplementation(async () => { throw { message: "That pull request isn't in the merge queue any more." }; });
  document.querySelector<HTMLButtonElement>("button")!.click();
  await settle();
  expect(document.querySelector('[role="alert"]')!.textContent).toContain("isn't in the merge queue");
  await open(view({ failed: true }));
  await vi.advanceTimersByTimeAsync(6000);
  expect(document.body.textContent).toContain("This is how it was when last read.");
  expect(document.querySelectorAll("li")).toHaveLength(3);
});

it("draws nothing here without a merge queue, tells an invited person, and asks nothing once shut out", async () => {
  await open(view({ absent: true, queue: null }));
  expect(document.body.textContent).toBe("");
  role.guest = true;
  draw();
  expect(document.body.textContent).toContain("This project has no merge queue.");
  id = `p${++n}`;
  role.out = true;
  call.mockClear();
  draw();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(call).not.toHaveBeenCalled();
});

it("stops asking when the tab closes", async () => {
  await open(view());
  document.body.replaceChildren();
  await vi.advanceTimersByTimeAsync(1000);
  call.mockClear();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(call).not.toHaveBeenCalled();
});
