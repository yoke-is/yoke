// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

let announce = true;
const call = vi.fn(async (cmd: string): Promise<unknown> => {
  if (cmd === "autoscale_announced") announce = false;
  return cmd === "autoscale_announced" ? null : { enabled: true, announce, note: "", last: null, pending: null };
});
const showNotice = vi.fn();
vi.mock("../app", () => ({ call, render: vi.fn(), showNotice }));
vi.mock("../agents", () => ({ autoRetire: { kept: new Set<string>() } }));

const { staffingNote, forgetStaffingNote } = await import("./staffingNote");
const { autoscaleSection } = await import("../autoscale");
const settle = () => new Promise((r) => setTimeout(r));
const close = () => staffingNote()!.querySelector<HTMLButtonElement>('[aria-label="Close this notice"]')!.click();
/** A new window, as after a restart. */
const launch = async () => {
  forgetStaffingNote();
  staffingNote();
  await settle();
};

beforeEach(() => {
  announce = true;
  call.mockClear();
  showNotice.mockClear();
});

it("says staffing is on by default and links to its switch, until closed once", async () => {
  await launch();
  expect(staffingNote()!.textContent).toBe("Automatic staffing is now on by default, and this update turned it on. Yoke adds agents for ready work and retires idle agents it added. To turn it off, go to Settings → Automatic staffing.");
  const opened = vi.fn();
  window.addEventListener("yoke:open-settings", (e) => opened((e as CustomEvent).detail), { once: true });
  staffingNote()!.querySelector("a")!.click();
  expect(opened).toHaveBeenCalledWith("Automatic staffing");
  expect(staffingNote()).not.toBeNull();
  close();
  await settle();
  expect(call).toHaveBeenCalledWith("autoscale_announced");
  expect(staffingNote()).toBeNull();
  await launch();
  expect(staffingNote()).toBeNull();
});

it("shows nothing when none is owed", async () => {
  announce = false;
  await launch();
  expect(staffingNote()).toBeNull();
});

it("stays, and says so, when closing it couldn't be saved", async () => {
  await launch();
  call.mockRejectedValueOnce("disk full");
  close();
  await settle();
  expect(staffingNote()).not.toBeNull();
  expect(showNotice).toHaveBeenCalledWith("Yoke couldn't save that you closed the staffing note. Try again.");
});

it("goes once the switch is set in Settings, even when the read at launch lands later", async () => {
  await launch();
  expect(staffingNote()).not.toBeNull();
  forgetStaffingNote();
  let land!: (s: unknown) => void;
  call.mockReturnValueOnce(new Promise((r) => (land = r)));
  staffingNote();
  const box = autoscaleSection(call as never).querySelector("input")!;
  await settle();
  expect(staffingNote()).not.toBeNull();
  announce = false;
  box.checked = false;
  box.dispatchEvent(new Event("change"));
  await settle();
  expect(staffingNote()).toBeNull();
  land({ enabled: true, announce: true });
  await settle();
  expect(staffingNote()).toBeNull();
});

it("stays up while closing it is being saved, then no state read before that brings it back", async () => {
  await launch();
  let saved!: (v: null) => void;
  let land!: (s: unknown) => void;
  call.mockReturnValueOnce(new Promise((r) => (saved = r)));
  close();
  autoscaleSection(call as never);
  await settle();
  expect(staffingNote()).not.toBeNull();
  call.mockReturnValueOnce(new Promise((r) => (land = r)));
  autoscaleSection(call as never);
  saved(null);
  await settle();
  expect(staffingNote()).toBeNull();
  land({ enabled: true, announce: true });
  await settle();
  expect(staffingNote()).toBeNull();
});

it("asks again a minute after a read that failed", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    call.mockRejectedValueOnce("offline");
    await launch();
    staffingNote();
    await settle();
    expect(call).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 60_000);
    staffingNote();
    await settle();
    expect(staffingNote()).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
