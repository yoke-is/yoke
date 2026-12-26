// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const win = vi.hoisted(() => ({ at: { x: 200, y: 100 }, moved: null as null | (() => void), lost: false, slow: null as null | Promise<void> }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    innerPosition: async () => { if (win.lost) throw new Error("no answer"); const { x, y } = win.at; await win.slow; return { toLogical: (s: number) => ({ x: x / s, y: y / s }) }; },
    scaleFactor: async () => 2,
    onMoved: async (fn: () => void) => { win.moved = fn; return () => {}; },
  }),
}));

const { observeStop, stopped } = await import("../stopSignal");
const { startSelectionVideo } = await import("./selectionVideo");
const { withRoom } = await import("./recordingOutline");

const outline = () => document.querySelector<HTMLElement>(".recording-outline");
const at = () => { const s = outline()!.style; return [s.left, s.top, s.width, s.height]; };
const press = (what: string) => document.querySelector<HTMLButtonElement>(`.screen-video-${what}`)?.click();
const settled = () => vi.advanceTimersByTimeAsync(0);

let start: () => Promise<unknown>;
let save: () => Promise<unknown>;
let recording: boolean;
const call = vi.fn(async (cmd: string, _args?: unknown) =>
  cmd === "screen_video_start" ? start() : cmd === "screen_video_stop" ? save() : cmd === "screen_video_recording" ? recording : null);
const record = (rect = { left: 40, top: 30, right: 640, bottom: 430 }) => startSelectionVideo(call as never, rect, vi.fn());

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.setItem("yoke.cameraBubble", JSON.stringify({ on: false }));
  start = async () => ({ cap: 180, sound: true, x: 100, y: 50 });
  save = async () => ({ path: "/tmp/v.mp4", early: false });
  recording = true;
  win.at = { x: 200, y: 100 };
  win.moved = null;
  win.lost = false;
  win.slow = null;
  observeStop(false);
  call.mockClear();
});
afterEach(async () => {
  press("stop");
  await settled();
  press("close");
  vi.useRealTimers();
  expect(outline()).toBeNull();
});

it("outlines the area from before the recording starts until Stop, wholly outside it", async () => {
  let during: string[] | null = null;
  start = async () => { during = at(); return { cap: 180, sound: true, x: 100, y: 50 }; };
  await record();
  // 3 px out on every side: 2 of line, 1 clear of the recorded area.
  const box = ["37px", "27px", "606px", "406px"];
  expect(during).toEqual(box);
  await vi.advanceTimersByTimeAsync(5000);
  expect(at()).toEqual(box);
  expect(outline()!.hidden).toBe(false);
  let saved!: (v: unknown) => void;
  save = () => new Promise((r) => (saved = r));
  press("stop");
  expect(outline(), "gone while the file still saves").toBeNull();
  saved({ path: "/tmp/v.mp4", early: false });
});

it("goes when the recording ends by itself, and when it never starts", async () => {
  await record();
  expect(outline()).not.toBeNull();
  recording = false;
  await vi.advanceTimersByTimeAsync(1000);
  expect(outline()).toBeNull();
  press("close");
  let shown = false;
  start = async () => { shown = outline() !== null; throw { kind: "stopped" }; };
  await record();
  expect(shown).toBe(true);
  expect(outline()).toBeNull();
});

it("records a little inside the window's edges, so the line has room there", async () => {
  expect(withRoom({ left: -5, top: 0, right: 1100, bottom: 768 }, 1024, 768)).toEqual({ left: 3, top: 3, right: 1021, bottom: 765 });
  expect(withRoom({ left: 40, top: 30, right: 640, bottom: 430 }, 1024, 768)).toEqual({ left: 40, top: 30, right: 640, bottom: 430 });
  await record({ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight });
  const { rect } = call.mock.calls.find(([c]) => c === "screen_video_start")![1] as { rect: unknown };
  expect(rect).toEqual({ left: 3, top: 3, right: window.innerWidth - 3, bottom: window.innerHeight - 3 });
  expect(at().slice(0, 2)).toEqual(["0px", "0px"]);
});

it("stays around the same part of the screen when the window moves, hidden while it does", async () => {
  await record();
  await settled();
  expect(outline()!.hidden).toBe(false);
  win.at = { x: 260, y: 80 };
  win.moved!();
  expect(outline()!.hidden, "the page has carried it into the area").toBe(true);
  await settled();
  // The page went 30 right and 10 up, so the area is 30 left and 10 down in it.
  expect(at().slice(0, 2)).toEqual(["7px", "37px"]);
  await vi.advanceTimersByTimeAsync(150);
  win.moved!();
  await vi.advanceTimersByTimeAsync(150);
  expect(outline()!.hidden, "still moving").toBe(true);
  await vi.advanceTimersByTimeAsync(60);
  expect(outline()!.hidden).toBe(false);
});

it("comes back once the window's place can be read again, and not before", async () => {
  await record();
  await settled();
  win.at = { x: 260, y: 80 };
  win.lost = true;
  win.moved!();
  await vi.advanceTimersByTimeAsync(3000);
  expect(outline()!.hidden, "its old place may be inside the area").toBe(true);
  win.lost = false;
  await vi.advanceTimersByTimeAsync(1000);
  expect(outline()!.hidden).toBe(false);
  expect(at().slice(0, 2)).toEqual(["7px", "37px"]);
});

it("keeps to the window's last place when it moves again before its place is known", async () => {
  await record();
  await settled();
  let answer!: () => void;
  win.slow = new Promise((r) => (answer = r));
  win.at = { x: 300, y: 100 };
  win.moved!();
  win.slow = null;
  win.at = { x: 260, y: 80 };
  win.moved!();
  await settled();
  answer();
  await vi.advanceTimersByTimeAsync(150);
  expect(at().slice(0, 2), "the earlier move's answer came last").toEqual(["7px", "37px"]);
  // Moving again just before the line is due back, with macOS slow to say where to.
  win.slow = new Promise(() => {});
  win.moved!();
  await vi.advanceTimersByTimeAsync(1000);
  expect(outline()!.hidden).toBe(true);
});

it("goes at once when everything is stopped, though the file is still being saved", async () => {
  await record();
  expect(outline()).not.toBeNull();
  stopped();
  expect(outline()).toBeNull();
});
