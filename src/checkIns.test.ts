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
const room = vi.hoisted(() => ({ shared: true }));
vi.mock("./room", () => ({ mayBeShared: () => room.shared }));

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
  room.shared = true;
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
  // One of the person's own that they share with nobody, which doesn't use up its minute.
  app.state.selected = "p";
  room.shared = false;
  await quiet("not shared");
  room.shared = true;
  await use();
  expect(calls("check_in")).toEqual([{ id: "p" }]);
  app.call.mockClear();
  // Someone else's project is shared, whatever this Mac knows of its room.
  app.state.selected = "q";
  room.shared = false;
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

it("counts coming back to the window, a click that opens the project, and use of People itself", async () => {
  vi.setSystemTime(T + 9_000_000);
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls("check_in")).toEqual([{ id: "p" }]);
  // The click's own handler, which runs after the page's, opens the project.
  app.state.joined = joined();
  const open = document.body.appendChild(document.createElement("button"));
  open.addEventListener("click", () => { app.state.selected = "q"; });
  open.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(calls("check_in")).toEqual([{ id: "p" }, { id: "q" }]);
  open.remove();
  app.state.mode = { kind: "people" };
  await vi.advanceTimersByTimeAsync(60_000);
  await use();
  expect(calls("check_in")).toHaveLength(3);
  // A clock set back an hour doesn't hold the next one for that hour.
  vi.setSystemTime(T + 5_460_000);
  await use();
  expect(calls("check_in")).toHaveLength(4);
});

it("asks one at a time, and dates the answer from when it asked", async () => {
  app.state.mode = { kind: "people" };
  let answer!: (v: unknown) => void;
  app.call.mockReturnValue(new Promise((r) => (answer = r)));
  mod.checkIns("p");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(calls("check_ins")).toHaveLength(1);
  answer({ host: 1, people: {} });
  await vi.advanceTimersByTimeAsync(0);
  expect(mod.checkIns("p")).toMatchObject({ at: T });
});

it("doesn't ask while the window is hidden, and draws and asks at once when it is back", async () => {
  app.state.mode = { kind: "people" };
  app.call.mockResolvedValue({ host: 1, people: {} });
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    mod.checkIns("p");
    await vi.advanceTimersByTimeAsync(95_000);
    expect(calls("check_ins")).toHaveLength(1);
    app.render.mockClear();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(app.render).toHaveBeenCalled();
    expect(calls("check_ins")).toHaveLength(2);
  } finally { hidden.mockRestore(); }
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
