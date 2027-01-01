// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const win = vi.hoisted(() => ({ at: { x: 200, y: 100 }, scale: 2, moved: null as null | (() => void), off: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    innerPosition: async () => { const { x, y } = win.at; return { toLogical: (s: number) => ({ x: x / s, y: y / s }) }; },
    scaleFactor: async () => win.scale,
    onMoved: async (fn: () => void) => { win.moved = fn; return win.off; },
  }),
}));

const { observeStop, stopped } = await import("../stopSignal");
const { startSelectionVideo } = await import("./selectionVideo");

const rect = { left: 40, top: 30, right: 640, bottom: 430 };
const flush = () => new Promise((r) => setTimeout(r, 0));
const bar = () => document.querySelector<HTMLElement>(".screen-video-bar, .saved-video-dialog");
const bubble = () => document.querySelector<HTMLElement>(".camera-bubble");
const box = () => bar()!.querySelector<HTMLInputElement>(".camera-toggle input")!;
const press = () => bar()!.querySelector<HTMLButtonElement>(".camera-press")!;
/** Whether the icon button and the checkbox both say the camera is `on`. */
const says = () => [press().getAttribute("aria-pressed"), press().title, box().checked];
const ON = ["true", "Turn camera off", true];
const OFF = ["false", "Turn camera on", false];
const place = () => [bubble()!.style.left, bubble()!.style.top];
const pressStop = () => bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
const say = vi.fn();
const DENIED = "Yoke couldn't use the camera. Allow it in System Settings → Privacy & Security → Camera.";

let cameras: { stop: ReturnType<typeof vi.fn> }[];
/** What macOS answers a request for the camera. */
let answer: () => Promise<unknown>;
let save: () => Promise<unknown>;
let start: () => Promise<unknown>;
let prepare: () => Promise<unknown>;
let recording: boolean;
/** Whether the camera sends its first picture as soon as it is allowed. */
let pictures: boolean;
const firstPicture = () => bubble()?.querySelector("video")!.dispatchEvent(new Event("loadeddata"));
const grant = async () => {
  const track = { stop: vi.fn() };
  cameras.push(track);
  if (pictures) queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => queueMicrotask(firstPicture))));
  return Object.assign(Object.create(MediaStream.prototype), { getTracks: () => [track] });
};
const call = vi.fn(async (cmd: string) => cmd === "screen_video_prepare" ? prepare() : cmd === "screen_video_start" ? start() : cmd === "screen_video_stop" ? save() : cmd === "screen_video_recording" ? recording : null);
const starts = () => call.mock.calls.filter(([c]) => c === "screen_video_start").length;
const record = () => startSelectionVideo(call as never, rect, say);
/** Whether each camera that was turned on is off again. */
const allOff = () => cameras.length > 0 && cameras.every((t) => t.stop.mock.calls.length > 0);

beforeEach(() => {
  localStorage.clear();
  observeStop(false);
  cameras = [];
  answer = grant;
  save = async () => ({ path: "/tmp/v.mp4", early: false });
  start = async () => ({ cap: 180, sound: true, x: 100, y: 50 });
  prepare = async () => null;
  pictures = true;
  recording = true;
  win.at = { x: 200, y: 100 };
  win.moved = null;
  win.off.mockClear();
  call.mockClear();
  say.mockClear();
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { mediaDevices: { getUserMedia: vi.fn(() => answer()) } }));
});
afterEach(async () => {
  vi.useRealTimers();
  save = async () => null;
  bar()?.querySelector<HTMLButtonElement>(".screen-video-stop")?.click();
  await flush();
  bar()?.querySelector<HTMLButtonElement>(".screen-video-close")?.click();
  expect([bar(), bubble()]).toEqual([null, null]);
  vi.unstubAllGlobals();
});

it("shows the bubble in the recorded area until the recording ends, then turns the camera off", async () => {
  await record();
  expect(place()).toEqual(["56px", "254px"]);
  expect(box().checked).toBe(true);
  expect(allOff()).toBe(false);
  expect(bar()!.classList.contains("live")).toBe(true);
  pressStop();
  await flush();
  expect(bar()!.textContent).toContain("Video saved: v.mp4");
  expect(bubble()).toBeNull();
  expect(allOff()).toBe(true);
});

it("records only once the camera has answered", async () => {
  let let_in!: () => void;
  answer = () => new Promise((r) => (let_in = () => void grant().then(r)));
  const going = record();
  await flush();
  expect(bubble()).not.toBeNull();
  expect(starts()).toBe(0);
  let_in();
  await going;
  expect(starts()).toBe(1);
  expect(bubble()).not.toBeNull();
});

it("keeps the camera off until macOS has its answer about the microphone", async () => {
  let answered!: () => void;
  prepare = () => new Promise((r) => (answered = () => r(null)));
  const going = record();
  await flush();
  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  expect(bubble()).toBeNull();
  expect(starts()).toBe(0);
  answered();
  await going;
  expect(cameras).toHaveLength(1);
  expect(starts()).toBe(1);
});

it("never turns the camera on when the video is refused before it starts, as when everything was stopped during the microphone question", async () => {
  prepare = async () => { throw { kind: "stopped" }; };
  await record();
  expect(say).toHaveBeenCalledWith("Resume Yoke to record a video.");
  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  expect(starts()).toBe(0);
  expect(bar()).toBeNull();
});

it("can't turn the camera back on once Stop is pressed, while the file saves", async () => {
  let saved!: (v: unknown) => void;
  save = () => new Promise((r) => (saved = r));
  await record();
  box().click();
  expect(allOff()).toBe(true);
  pressStop();
  expect(box().disabled).toBe(true);
  box().click();
  await flush();
  expect(box().checked).toBe(false);
  expect(bubble()).toBeNull();
  expect(cameras).toHaveLength(1);
  saved({ path: "/tmp/v.mp4", early: false });
  await flush();
});

it("waits for the camera's first picture, but not for one that never comes", async () => {
  pictures = false;
  const going = record();
  await flush();
  expect(cameras).toHaveLength(1);
  expect(starts()).toBe(0);
  firstPicture();
  await going;
  expect(starts()).toBe(1);
  pressStop();
  await flush();

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const blank = record();
  await vi.advanceTimersByTimeAsync(2_900);
  expect(starts()).toBe(1);
  await vi.advanceTimersByTimeAsync(200);
  await blank;
  expect(starts()).toBe(2);
});

it("moves to the recorded area when the window moved while the recording started", async () => {
  start = async () => {
    win.at = { x: 260, y: 120 };
    return { cap: 180, sound: true, x: 100, y: 50 };
  };
  await record();
  await flush();
  expect(place()).toEqual(["26px", "244px"]);
});

it("records without the bubble when × is pressed while macOS still asks", async () => {
  let let_in!: () => void;
  answer = () => new Promise((r) => (let_in = () => void grant().then(r)));
  const going = record();
  await flush();
  bubble()!.querySelector<HTMLButtonElement>(".camera-bubble-off")!.click();
  await going;
  expect(starts()).toBe(1);
  expect(bubble()).toBeNull();
  expect(box().checked).toBe(false);
  let_in();
  await flush();
  expect(allOff()).toBe(true);
});

it("keeps the refusal out of the video and says it in the bar", async () => {
  answer = async () => { throw new Error("NotAllowedError"); };
  await record();
  expect(starts()).toBe(1);
  expect(bubble()).toBeNull();
  expect(bar()!.textContent).toContain(DENIED);
  expect(box().checked).toBe(false);
  // Allowed since: the checkbox tries again.
  answer = grant;
  box().click();
  await flush();
  expect(bubble()).not.toBeNull();
  expect(bar()!.textContent).not.toContain(DENIED);
});

it("doesn't ask for the camera when it is off, and Camera in the bar turns it on, off and on", async () => {
  localStorage.setItem("yoke.cameraBubble", JSON.stringify({ size: 160, on: false }));
  await record();
  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  expect(box().checked).toBe(false);
  box().click();
  await flush();
  expect(place()).toEqual(["56px", "254px"]);
  bubble()!.querySelector<HTMLButtonElement>(".camera-bubble-off")!.click();
  expect(box().checked).toBe(false);
  expect(allOff()).toBe(true);
  box().click();
  await flush();
  expect(bubble()).not.toBeNull();
  box().click();
  expect(bubble()).toBeNull();
  expect(allOff()).toBe(true);
});

it("turns the camera off and on with the icon in the bar, which always agrees with the checkbox", async () => {
  await record();
  expect(says()).toEqual(ON);
  press().click();
  expect(says()).toEqual(OFF);
  expect(bubble()).toBeNull();
  expect(allOff()).toBe(true);
  press().click();
  await flush();
  expect(says()).toEqual(ON);
  expect(bubble()).not.toBeNull();
  // Turned off from the checkbox, then from the bubble's own ×.
  box().click();
  expect(says()).toEqual(OFF);
  box().click();
  await flush();
  expect(says()).toEqual(ON);
  bubble()!.querySelector<HTMLButtonElement>(".camera-bubble-off")!.click();
  expect(says()).toEqual(OFF);
  // Refused by macOS: neither stays on.
  answer = async () => { throw new Error("NotAllowedError"); };
  press().click();
  await flush();
  expect(says()).toEqual(OFF);
  expect(bar()!.textContent).toContain(DENIED);
});

it("can't press the icon once Stop is pressed, while the file saves", async () => {
  let saved!: (v: unknown) => void;
  save = () => new Promise((r) => (saved = r));
  await record();
  press().click();
  pressStop();
  expect(press().disabled).toBe(true);
  press().click();
  await flush();
  expect(says()).toEqual(OFF);
  expect(cameras).toHaveLength(1);
  saved({ path: "/tmp/v.mp4", early: false });
  await flush();
});

it("turns the camera off when the start is refused", async () => {
  start = async () => { throw { kind: "screen-denied" }; };
  await record();
  expect(bar()?.textContent).toContain("Yoke needs Screen Recording");
  expect(bubble()).toBeNull();
  expect(allOff()).toBe(true);
});

it("turns the camera off when everything is stopped, when the Mac ended the video and when saving fails", async () => {
  await record();
  stopped();
  expect(bubble()).toBeNull();
  expect(allOff()).toBe(true);
  pressStop();
  await flush();

  observeStop(false);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  await record();
  recording = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(bubble()).toBeNull();
  expect(allOff()).toBe(true);
  vi.useRealTimers();

  recording = true;
  await record();
  save = async () => { throw new Error("disk full"); };
  pressStop();
  await flush();
  expect(bar()!.textContent).toContain("Couldn't save the video.");
  expect(document.querySelector(".screen-video-bar")!.classList.contains("live")).toBe(false);
  expect(allOff()).toBe(true);
});

it("turns the camera off a second after Stop however long the file takes to save, and it can't come back on", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  let saved!: (v: unknown) => void;
  save = () => new Promise((r) => (saved = r));
  await record();
  pressStop();
  await vi.advanceTimersByTimeAsync(900);
  expect(allOff()).toBe(false);
  await vi.advanceTimersByTimeAsync(200);
  expect(bubble()).toBeNull();
  expect(allOff()).toBe(true);
  box().click();
  await vi.advanceTimersByTimeAsync(0);
  expect([box().checked, box().disabled]).toEqual([false, true]);
  expect(bubble()).toBeNull();
  expect(cameras).toHaveLength(1);
  saved({ path: "/tmp/v.mp4", early: false });
  await vi.advanceTimersByTimeAsync(0);
});

it("stays in the recorded part of the screen when the window moves or is resized from its top left", async () => {
  await record();
  await flush();
  // 30 points right and 10 down, at 2 pixels a point.
  win.at = { x: 260, y: 120 };
  win.moved!();
  await flush();
  expect(place()).toEqual(["26px", "244px"]);
  win.at = { x: 200, y: 100 };
  window.dispatchEvent(new Event("resize"));
  await flush();
  expect(place()).toEqual(["56px", "254px"]);
  // Turned off and on since the move, it opens where the area is now.
  win.at = { x: 260, y: 120 };
  win.moved!();
  await flush();
  box().click();
  box().click();
  await flush();
  expect(place()).toEqual(["26px", "244px"]);
  pressStop();
  await flush();
  expect(win.off).toHaveBeenCalledOnce();
});

it("puts the bar at the top when the area reaches the bottom of the window", async () => {
  await startSelectionVideo(call as never, { ...rect, bottom: window.innerHeight }, say);
  expect(bar()!.classList.contains("at-top")).toBe(true);
  pressStop();
  await flush();
  await record();
  expect(bar()!.classList.contains("at-top")).toBe(false);
});
