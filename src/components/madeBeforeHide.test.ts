// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

type Listed = { project: string; target: { kind: string; id: string } };
const message: Listed = { project: "p", target: { kind: "message", id: "01MADEBEFORE0000000000HIDE" } };
const task: Listed = { project: "p", target: { kind: "task", id: "yoke-mb1" } };
let held: Listed[] = [];
let refuse: string | null = null;
const call = vi.fn(async (cmd: string, args: { target?: Listed["target"] } = {}) => {
  if (cmd === "item_shares_made_before") return held;
  if (cmd === "item_share_revoke") {
    if (refuse) throw { kind: "failed", message: refuse };
    held = held.filter((l) => l.target.id !== args.target?.id);
  }
  return null;
});
vi.mock("../app", () => ({ call, render: vi.fn(), state: { projects: [{ id: "p", name: "Garden" }] } }));
vi.mock("../context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));

const settle = () => new Promise((r) => setTimeout(r));
const { madeBeforeBar, forgetMadeBefore } = await import("./madeBeforeHide");
const { resetClosedBanners } = await import("./bannerClose");
const rows = () => [...(madeBeforeBar()?.querySelectorAll(".made-before-row") ?? [])].map((r) => r.textContent);
const press = (row = 0) => [...madeBeforeBar()!.querySelectorAll(".made-before-row")][row].querySelector("button")!.click();

beforeEach(() => {
  forgetMadeBefore();
  resetClosedBanners();
  localStorage.clear();
  call.mockClear();
  held = [message, task];
  refuse = null;
});

it("lists each link made before Hide sensitive data with Revoke, and revokes only the one pressed", async () => {
  expect(madeBeforeBar()).toBeNull();
  await settle();
  expect(madeBeforeBar()!.textContent).toContain("These 2 links were made before Hide sensitive data and still show their original text");
  expect(rows()).toEqual(["Garden: message msg-01MADEBEFORE0000000000HIDERevoke", "Garden: task-mb1Revoke"]);
  // Listing revokes nothing.
  expect(call.mock.calls.map(([cmd]) => cmd)).toEqual(["item_shares_made_before"]);
  press(0);
  await settle();
  expect(call).toHaveBeenCalledWith("item_share_revoke", { id: "p", target: message.target });
  expect(rows()).toEqual(["Garden: task-mb1Revoke"]);
  expect(madeBeforeBar()!.textContent).toContain("This link was made before Hide sensitive data and still shows its original text");
  expect(madeBeforeBar()!.textContent).toContain("Revoked. That link no longer opens.");
});

it("keeps a link whose revoke failed, and says why", async () => {
  madeBeforeBar();
  await settle();
  refuse = "The relay couldn't be reached.";
  press(1);
  await settle();
  expect(rows()).toHaveLength(2);
  expect(madeBeforeBar()!.textContent).toContain("The relay couldn't be reached.");
});

it("stays closed once closed, until the list changes", async () => {
  madeBeforeBar();
  await settle();
  madeBeforeBar()!.querySelector<HTMLButtonElement>(".banner-close")!.click();
  expect(madeBeforeBar()).toBeNull();
  held = [message, task, { project: "p", target: { kind: "epic", id: "yoke-mb2" } }];
  const { rereadMadeBefore } = await import("./madeBeforeHide");
  await rereadMadeBefore();
  expect(rows()).toHaveLength(3);
});

it("shows nothing when there is none, or the list can't be read", async () => {
  held = [];
  madeBeforeBar();
  await settle();
  expect(madeBeforeBar()).toBeNull();
  forgetMadeBefore();
  call.mockRejectedValueOnce({ kind: "host_only", message: "Only the owner can do that." });
  madeBeforeBar();
  await settle();
  expect(madeBeforeBar()).toBeNull();
});

it("reads the list again once it is a minute old, which also retries a failed read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    call.mockRejectedValueOnce({ kind: "failed", message: "The links couldn't be read." });
    madeBeforeBar();
    await settle();
    expect(madeBeforeBar()).toBeNull();
    vi.setSystemTime(Date.now() + 60_000);
    madeBeforeBar();
    await settle();
    expect(rows()).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("runs a read asked for while one is under way once it ends", async () => {
  let answer!: (v: Listed[]) => void;
  call.mockImplementationOnce(() => new Promise((r) => (answer = r)));
  const { rereadMadeBefore } = await import("./madeBeforeHide");
  const first = rereadMadeBefore();
  void rereadMadeBefore();
  // The second read finds what the Mac holds after the first answered.
  held = [task];
  answer([message, task]);
  await first;
  await settle();
  expect(rows()).toEqual(["Garden: task-mb1Revoke"]);
});

it("leaves out links of a project no longer on the list", async () => {
  held = [message, { project: "gone", target: { kind: "task", id: "yoke-mb9" } }];
  madeBeforeBar();
  await settle();
  expect(madeBeforeBar()!.textContent).toContain("This link was made before");
  expect(rows()).toEqual(["Garden: message msg-01MADEBEFORE0000000000HIDERevoke"]);
});

it("tells two replies of one message apart", async () => {
  const id = "01MADEBEFORE0000000000HIDE";
  held = [0, 1].map((n) => ({ project: "p", target: { kind: "message", id: `${id}#${n}` } }));
  madeBeforeBar();
  await settle();
  expect(rows()).toEqual([`Garden: message msg-${id} reply 1Revoke`, `Garden: message msg-${id} reply 2Revoke`]);
});
