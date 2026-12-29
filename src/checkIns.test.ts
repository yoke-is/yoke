// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(), render: vi.fn(),
  state: { role: "host", joined: [] as Record<string, unknown>[], projects: [{ id: "p" }, { id: "q" }], selected: "p" as string | null, mode: { kind: "view" } },
  selectedProject: () => app.state.projects.find((p) => p.id === app.state.selected),
}));
vi.mock("./app", () => app);
const front = vi.hoisted(() => ({ on: true }));
vi.mock("./attention", () => ({ inFront: () => front.on }));
const platform = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("./platform", () => platform);
vi.mock("./chat", () => ({ chat: {} }));

const T = 1_800_000_000_000;
const joined = (more: object = {}) => [{ room: "q", member: "me", access: "viewer", connected: true, host_online: true, admitted: true, removed: false, ...more }];
const calls = (cmd: string) => app.call.mock.calls.filter(([c]) => c === cmd).map(([, args]) => args);
const use = async (event = "click") => { document.body.dispatchEvent(new Event(event, { bubbles: true })); await vi.advanceTimersByTimeAsync(0); };
let mod: typeof import("./checkIns"), stop: typeof import("./stopSignal");

// One copy: the listeners it adds to the page stay for the file.
beforeEach(async () => {
  vi.useFakeTimers({ now: T });
  mod ??= await import("./checkIns");
  stop ??= await import("./stopSignal");
  stop.observeStop(false);
  app.call.mockReset().mockResolvedValue(null);
  Object.assign(app.state, { role: "host", joined: [], selected: "p", mode: { kind: "view" } });
  front.on = true;
});
afterEach(async () => {
  (await import("./components/previewPoll")).stopPoll("check-ins");
  vi.useRealTimers();
});

it("tells the host at most once a minute for each project, with nothing but which project", async () => {
  await use();
  expect(app.call).not.toHaveBeenCalled();
  mod.startCheckIns();
  await vi.advanceTimersByTimeAsync(300_000);
  // An open window nobody uses says nothing.
  expect(app.call).not.toHaveBeenCalled();
  await use();
  await use("keyup");
  expect(app.call.mock.calls).toEqual([["check_in", { id: "p" }]]);
  await vi.advanceTimersByTimeAsync(59_000);
  await use("wheel");
  expect(calls("check_in")).toHaveLength(1);
  // Another project has its own minute.
  app.state.joined = joined();
  app.state.selected = "q";
  await use();
  expect(calls("check_in")).toEqual([{ id: "p" }, { id: "q" }]);
  app.state.selected = "p";
  await vi.advanceTimersByTimeAsync(1000);
  await use("keyup");
  expect(calls("check_in")).toEqual([{ id: "p" }, { id: "q" }, { id: "p" }]);
});

it("says nothing from a window that isn't in front, isn't on the project, is stopped or can't reach its host", async () => {
  vi.setSystemTime(T + 3_600_000);
  const quiet = async (why: string) => { await use(); expect(app.call, why).not.toHaveBeenCalled(); };
  front.on = false;
  await quiet("behind another window");
  front.on = true;
  for (const kind of ["settings", "inbox", "add", "rename"]) {
    app.state.mode = { kind };
    await quiet(kind);
  }
  app.state.mode = { kind: "view" };
  app.state.selected = null;
  await quiet("no project");
  app.state.selected = "q";
  for (const more of [{ connected: false }, { host_online: false }, { admitted: false }, { removed: true }, { server: {} }]) {
    app.state.joined = joined(more);
    await quiet(JSON.stringify(more));
  }
  app.state.joined = joined();
  stop.observeStop(true);
  await quiet("stopped");
  stop.observeStop(false);
  await use();
  expect(calls("check_in")).toEqual([{ id: "q" }]);
});

it("goes again soon when it was refused before it was sent, and otherwise waits the minute", async () => {
  vi.setSystemTime(T + 5_400_000);
  app.call.mockRejectedValue({ kind: "room", message: "Waiting for the owner’s Library. Try again." });
  await use("touchend");
  await vi.advanceTimersByTimeAsync(4_999);
  await use();
  expect(calls("check_in")).toHaveLength(1);
  // It went, and no answer came.
  app.call.mockRejectedValue({ kind: "room", message: "The owner's Yoke has to be open and online to show its Library; try again." });
  await vi.advanceTimersByTimeAsync(1);
  await use();
  expect(calls("check_in")).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(59_999);
  await use();
  expect(calls("check_in")).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  await use();
  expect(calls("check_in")).toHaveLength(3);
});

it("checks in from the browser, where nothing reads whether everything is stopped", async () => {
  vi.setSystemTime(T + 7_200_000);
  stop.observeStop(true);
  app.state.role = "guest";
  app.state.selected = "q";
  app.state.joined = joined();
  await use();
  expect(app.call).not.toHaveBeenCalled();
  platform.browserGuest = true;
  try {
    await use();
    expect(calls("check_in")).toEqual([{ id: "q" }]);
  } finally { platform.browserGuest = false; }
});

it("reads the answers every 30 seconds while People is open, and no longer", async () => {
  app.state.mode = { kind: "people" };
  app.call.mockResolvedValue({ host: 4, people: { ana: 9 } });
  expect(mod.checkIns("p")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(mod.checkIns("p")).toEqual({ ages: { host: 4, people: { ana: 9 } }, at: T });
  expect(app.render).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(calls("check_ins")).toEqual([{ id: "p" }, { id: "p" }]);
  // A failed ask leaves the last answer, with its own time, to run out.
  app.call.mockRejectedValue({ kind: "room", message: "no answer" });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mod.checkIns("p")).toMatchObject({ at: T + 30_000 });
  app.state.mode = { kind: "view" };
  await vi.advanceTimersByTimeAsync(300_000);
  expect(calls("check_ins")).toHaveLength(3);
  // Opened again, what it read before isn't shown while it asks.
  app.state.mode = { kind: "people" };
  expect(mod.checkIns("p")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(mod.checkIns("p")).toBeNull();
});

it("knows nothing the moment the host can't be reached, and doesn't ask it", async () => {
  app.state.mode = { kind: "people" };
  app.state.selected = "q";
  app.state.joined = joined({ access: "owner" });
  app.call.mockResolvedValue({ host: 4, people: {} });
  mod.checkIns("q");
  await vi.advanceTimersByTimeAsync(0);
  expect(mod.checkIns("q")).toMatchObject({ ages: { host: 4 } });
  app.state.joined = joined({ access: "owner", host_online: false });
  expect(mod.checkIns("q")).toBeNull();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(calls("check_ins")).toHaveLength(1);
});
