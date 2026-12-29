// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUsage, type UsageView } from "./usage";

let core: UsageView;
let signedIn: boolean | null;
let read: number;
let covered: boolean;
let away: boolean;
let usage: ReturnType<typeof createUsage>;
const deps = {
  view: vi.fn(async () => ({ ...core })),
  /** As the core does: it adds up what it is told, and says when that makes ten minutes. */
  noted: vi.fn(async (seconds: number) => (read += seconds) >= 600),
  set: vi.fn(async (on: boolean) => void Object.assign(core, { on, ask: false })),
  opened: vi.fn(async (_signedIn: boolean | null) => {}),
  count: vi.fn(async (_feature: string) => {}),
  sent: vi.fn(async () => ({ lines: ["newer", "older"], more: false })),
  signedIn: () => signedIn,
  covered: () => covered,
  away: () => away,
  render: () => draw(),
};

/** The page, as shell.ts puts it together. */
function draw() {
  const { note, section } = usage.parts();
  document.body.querySelector("main")!.replaceChildren(...[note, section].filter((n) => !!n));
}

const note = () => document.querySelector<HTMLElement>(".usage-note");
const press = async (label: string, within: ParentNode = document) => {
  [...within.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  document.body.innerHTML = "<main></main>";
  core = { available: true, on: true, ask: true, sent: false };
  signedIn = true;
  read = 0;
  covered = away = false;
  usage = createUsage(deps);
});
afterEach(() => {
  usage.stop();
  vi.useRealTimers();
});

it("says nothing is used until the note is on screen, then what was already open", async () => {
  usage.shown("projects");
  usage.opened();
  await usage.start();
  expect(note()!.textContent).toContain("Yoke shares anonymous usage.");
  expect(deps.opened).not.toHaveBeenCalled();
  expect(deps.count).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(deps.noted.mock.calls).toEqual([[1]]);
  expect(deps.opened.mock.calls).toEqual([[true]]);
  expect(deps.count.mock.calls).toEqual([["projects"]]);
});

it("tells the core only of the time the note was in sight, until that is enough", async () => {
  await usage.start();
  await vi.advanceTimersByTimeAsync(300_000);
  // A dialog over it, then the app in the background, then the chat or the demo in its place.
  const dialog = document.body.appendChild(document.createElement("dialog"));
  dialog.setAttribute("open", "");
  await vi.advanceTimersByTimeAsync(600_000);
  dialog.remove();
  const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await vi.advanceTimersByTimeAsync(600_000);
  hidden.mockRestore();
  // The sign-in sheet, which the page can't see.
  covered = true;
  await vi.advanceTimersByTimeAsync(600_000);
  covered = false;
  note()!.remove();
  await vi.advanceTimersByTimeAsync(600_000);
  draw();
  // Pushed partly off the screen.
  const box = vi.spyOn(note()!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, window.innerHeight - 10, 390, 200));
  await vi.advanceTimersByTimeAsync(600_000);
  box.mockRestore();
  await vi.advanceTimersByTimeAsync(300_000);
  // Told after the first second, then every ten.
  expect(read).toBe(591);
  expect(new Set(deps.noted.mock.calls.slice(1).map(([s]) => s))).toEqual(new Set([10]));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(read).toBe(601);
  expect(deps.opened).toHaveBeenCalledTimes(1);
});

it("tells again of the time the core didn't take, and none of it twice", async () => {
  await usage.start();
  await vi.advanceTimersByTimeAsync(1000);
  deps.noted.mockRejectedValueOnce("busy");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(read).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).toBe(12);
  // The core takes three seconds to answer: they count for the next time.
  deps.noted.mockImplementationOnce(async (s) => {
    await new Promise((r) => setTimeout(r, 3000));
    return (read += s) >= 600;
  });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(deps.noted.mock.calls.map(([s]) => s)).toEqual([1, 10, 11, 10, 10]);
  expect(read).toBe(32);
});

it("OK keeps sharing and Turn off ends it, and either takes the note away", async () => {
  for (const [label, on] of [["OK", true], ["Turn off", false]] as const) {
    core = { available: true, on: true, ask: true, sent: false };
    usage = createUsage(deps);
    usage.opened();
    await usage.start();
    vi.clearAllMocks();
    await press(label, note()!);
    expect(deps.set.mock.calls).toEqual([[on]]);
    expect(note()).toBeNull();
    expect(document.querySelector<HTMLInputElement>("input")!.checked).toBe(on);
    expect(deps.opened).toHaveBeenCalledTimes(on ? 1 : 0);
    usage.stop();
  }
});

it("keeps the note up with why its answer couldn't be saved", async () => {
  await usage.start();
  deps.set.mockRejectedValueOnce("Off until you close Yoke, but that couldn't be saved. Try again.");
  // The core holds the off for this run.
  core = { ...core, on: false, ask: false };
  await press("Turn off", note()!);
  expect(note()!.querySelector("[role=alert]")!.textContent).toMatch(/^Off until/);
  expect([...note()!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Close", "Try again"]);
  await press("Try again", note()!);
  expect(deps.set.mock.calls).toEqual([[false], [false]]);
  expect(note()).toBeNull();
});

it("can still be tried again in Settings after Close on the note", async () => {
  await usage.start();
  deps.set.mockRejectedValueOnce("Sharing is off, but that couldn't be saved.");
  core = { ...core, on: false, ask: false, unsaved: true };
  await press("Turn off", note()!);
  await press("Close", note()!);
  expect(note()).toBeNull();
  const section = document.querySelector(".usage-settings")!;
  expect(section.querySelector("[role=alert]")).not.toBeNull();
  await press("Try again", section);
  expect(deps.set.mock.calls).toEqual([[false], [false]]);
  expect(section.querySelector("[role=alert]")).toBeNull();
});

it("asks again with both answers after Close on an OK that couldn't be saved", async () => {
  await usage.start();
  deps.set.mockRejectedValueOnce("That couldn't be saved. Try again.");
  await press("OK", note()!);
  await press("Close", note()!);
  expect(note()).toBeNull();
  expect(document.querySelector("[role=alert]")).toBeNull();
  usage.opened();
  await vi.advanceTimersByTimeAsync(0);
  draw();
  expect([...note()!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Turn off", "OK"]);
});

it("says so once an off that couldn't be saved was saved after all", async () => {
  await usage.start();
  deps.set.mockRejectedValueOnce("Sharing is off, but that couldn't be saved.");
  core = { ...core, on: false, ask: false, unsaved: true };
  await press("Turn off", note()!);
  usage.opened();
  await vi.advanceTimersByTimeAsync(0);
  expect(note()).not.toBeNull();
  core.unsaved = false;
  usage.opened();
  await vi.advanceTimersByTimeAsync(0);
  expect(note()).toBeNull();
  expect(document.querySelector("[role=alert]")).toBeNull();
  expect(document.querySelector("[role=status]")!.textContent).toMatch(/^Saved\. Yoke stopped/);
});

it("asks the core for nothing in the demo, and says the app was opened once it ends", async () => {
  core = { available: true, on: true, ask: false, sent: false };
  await usage.start();
  vi.clearAllMocks();
  away = true;
  usage.opened();
  usage.shown("waiting");
  await vi.advanceTimersByTimeAsync(5000);
  for (const f of [deps.view, deps.noted, deps.opened, deps.count, deps.set]) expect(f).not.toHaveBeenCalled();
  away = false;
  usage.opened();
  expect(deps.opened).toHaveBeenCalledTimes(1);
});

it("counts a tab once each time another was shown, and none while sharing is off", async () => {
  core = { available: true, on: true, ask: false, sent: false };
  await usage.start();
  for (const tab of ["projects", "projects", "waiting", "projects"] as const) usage.shown(tab);
  expect(deps.count.mock.calls).toEqual([["projects"], ["waiting"], ["projects"]]);
  const box = () => document.querySelector<HTMLInputElement>("input")!;
  box().click();
  await vi.advanceTimersByTimeAsync(0);
  usage.shown("settings");
  usage.opened();
  box().click();
  await vi.advanceTimersByTimeAsync(0);
  usage.shown("settings");
  expect(deps.count).toHaveBeenCalledTimes(3);
  expect(deps.set.mock.calls).toEqual([[false], [true]]);
  expect(deps.opened.mock.calls).toEqual([[true]]);
});

it("counts voice only once the note is up, and not while sharing is off", async () => {
  await usage.start();
  usage.voiceUsed();
  expect(deps.count).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  usage.voiceUsed();
  usage.voiceUsed();
  expect(deps.count.mock.calls).toEqual([["voice_used"], ["voice_used"]]);
  await press("Turn off", note()!);
  usage.voiceUsed();
  expect(deps.count).toHaveBeenCalledTimes(2);
});

it("tells the core each time the app comes back, and leaves out a sign-in it doesn't know", async () => {
  core = { available: true, on: true, ask: false, sent: false };
  await usage.start();
  expect(deps.opened).not.toHaveBeenCalled();
  signedIn = null;
  usage.opened();
  signedIn = false;
  usage.opened();
  expect(deps.opened.mock.calls).toEqual([[null], [false]]);
});

it("shows what was sent, newest first, once there is something", async () => {
  core = { available: true, on: true, ask: false, sent: false };
  await usage.start();
  expect(document.body.textContent).not.toContain("Show what was sent");
  core.sent = true;
  usage.opened();
  await vi.advanceTimersByTimeAsync(0);
  await press("Show what was sent");
  const dialog = document.querySelector("dialog")!;
  expect([...dialog.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["newer", "older"]);
  await press("Done", dialog);
  expect(document.querySelector("dialog")).toBeNull();
});

it("shows nothing and says nothing in a build that shares none, or outside the app", async () => {
  for (const view of [async () => ({ available: false, on: false, ask: false, sent: false }), async () => null as never]) {
    deps.view.mockImplementationOnce(view);
    usage = createUsage(deps);
    usage.shown("projects");
    usage.opened();
    await usage.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(usage.parts()).toEqual({});
  }
  for (const f of [deps.noted, deps.opened, deps.count, deps.set]) expect(f).not.toHaveBeenCalled();
});
