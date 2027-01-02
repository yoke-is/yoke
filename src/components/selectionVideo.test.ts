// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clockText, startSelectionVideo, startRefusal } from "./selectionVideo";
import { stopped } from "../stopSignal";
import * as stopSignal from "../stopSignal";

const rect = { left: 40, top: 30, right: 340, bottom: 230 };
const bar = () => document.querySelector<HTMLElement>(".screen-video-bar, .saved-video-dialog");
const flush = () => new Promise((r) => setTimeout(r, 0));

let stopAnswer: () => Promise<{ path: string; early: boolean } | null>;
let startAnswer: () => Promise<{ cap: number; sound: boolean }>;
let recording: boolean | Promise<boolean>;
let revealAnswer: () => Promise<null>;
const call = vi.fn(async (cmd: string, _args?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "screen_video_start") return startAnswer();
  if (cmd === "screen_video_stop") return stopAnswer();
  if (cmd === "screen_video_recording") return recording;
  if (cmd === "screen_video_reveal") return revealAnswer();
  return null;
});
const say = vi.fn();
const calls = (cmd: string) => call.mock.calls.filter((c) => c[0] === cmd);

beforeEach(() => {
  stopAnswer = async () => ({ path: "/Users/me/Library/Application Support/is.yoke.app/screen-videos/Yoke-video-01ABC.mp4", early: false });
  startAnswer = async () => ({ cap: 600, sound: true });
  recording = true;
  revealAnswer = async () => null;
  call.mockClear();
  say.mockClear();
});
afterEach(async () => {
  vi.useRealTimers();
  // Each test ends with its bar stopped and closed, so the next can start a video.
  stopAnswer = async () => null;
  bar()?.querySelector<HTMLButtonElement>(".screen-video-stop")?.click();
  await flush();
  bar()?.querySelector<HTMLButtonElement>(".screen-video-close")?.click();
  expect(bar()).toBeNull();
});

it("Stop opens the saved video in Yoke with playback, caption and all four actions", async () => {
  await startSelectionVideo(call as never, rect, say);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  const panel = document.querySelector<HTMLDialogElement>('.saved-video-dialog');
  expect(panel?.open).toBe(true);
  expect(panel?.querySelector<HTMLVideoElement>("video")?.controls).toBe(true);
  expect(panel?.querySelector("textarea")).not.toBeNull();
  expect([...panel!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(expect.arrayContaining(["Share", "Show in Finder", "Copy", "Close"]));
  panel!.querySelector<HTMLButtonElement>(".screen-video-close")!.click();
});

it("keeps the recording outline outside a full-window video and opens its saved panel after Stop", async () => {
  const dragged = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  await startSelectionVideo(call as never, dragged, say);
  expect(calls("screen_video_start")).toEqual([["screen_video_start", { rect: {
    left: 3, top: 3, right: window.innerWidth - 3, bottom: window.innerHeight - 3,
  } }]]);
  const outline = document.querySelector<HTMLElement>(".recording-outline");
  expect(outline?.style.left).toBe("0px");
  expect(outline?.style.top).toBe("0px");
  expect(outline?.style.width).toBe(`${window.innerWidth}px`);
  expect(outline?.style.height).toBe(`${window.innerHeight}px`);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  expect(document.querySelector(".recording-outline")).toBeNull();
  await flush();
  expect(document.querySelector<HTMLDialogElement>(".saved-video-dialog")?.open).toBe(true);
});

it("records the selected area until Stop, then offers the saved video in Finder", async () => {
  await startSelectionVideo(call as never, rect, say);
  expect(calls("screen_video_start")).toEqual([["screen_video_start", { rect }]]);
  expect(bar()?.querySelector(".screen-video-time")?.textContent).toBe("0:00 of 10:00");
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  expect(calls("screen_video_stop")).toHaveLength(1);
  expect(bar()?.textContent).toContain("Video saved: Yoke-video-01ABC.mp4");
  bar()!.querySelector<HTMLButtonElement>(".screen-video-show")!.click();
  expect(calls("screen_video_reveal")).toEqual([["screen_video_reveal", { path: "/Users/me/Library/Application Support/is.yoke.app/screen-videos/Yoke-video-01ABC.mp4" }]]);
  expect(say).not.toHaveBeenCalled();
});

it("offers a project link only where allowed, and local sharing for every saved video", async () => {
  const share = vi.fn();
  await startSelectionVideo(call as never, rect, say, share);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  bar()!.querySelector<HTMLButtonElement>(".screen-video-share")!.click();
  [...bar()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Create a project link")!.click();
  await flush();
  expect(share).toHaveBeenCalledWith("/Users/me/Library/Application Support/is.yoke.app/screen-videos/Yoke-video-01ABC.mp4");
  await startSelectionVideo(call as never, rect, say);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  expect(bar()!.querySelector(".screen-video-share")).not.toBeNull();
  bar()!.querySelector<HTMLButtonElement>(".screen-video-share")!.click();
  expect([...bar()!.querySelectorAll("button")].some((b) => b.textContent === "Create a project link")).toBe(false);
});

it("does not open a preview if global Stop arrives while saving", async () => {
  let finish!: (saved: { path: string; early: boolean }) => void;
  stopAnswer = () => new Promise((done) => { finish = done; });
  await startSelectionVideo(call as never, rect, say);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  stopped();
  finish({ path: "/tmp/Yoke-video-late.mp4", early: false });
  await flush();
  expect(document.querySelector(".saved-video-dialog")).toBeNull();
  expect(bar()?.textContent).toContain("saved video is still on this Mac");
});

it("says Saving while the file is written, and Stop pressed twice stops once", async () => {
  let finish!: (saved: { path: string; early: boolean }) => void;
  stopAnswer = () => new Promise((r) => (finish = r));
  await startSelectionVideo(call as never, rect, say);
  const stop = bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!;
  stop.click();
  stop.click();
  expect(stop.textContent).toBe("Saving…");
  expect(stop.disabled).toBe(true);
  finish({ path: "/tmp/Yoke-video-2.mp4", early: false });
  await flush();
  expect(calls("screen_video_stop")).toHaveLength(1);
  expect(bar()?.textContent).toContain("Video saved: Yoke-video-2.mp4");
});

it("stops by itself at the cap", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ["setInterval", "clearInterval", "Date"] });
  await startSelectionVideo(call as never, rect, say);
  await vi.advanceTimersByTimeAsync(61_000);
  expect(bar()?.querySelector(".screen-video-time")?.textContent).toBe("1:01 of 10:00");
  await vi.advanceTimersByTimeAsync(538_000);
  expect(bar()?.querySelector(".screen-video-time")?.textContent).toBe("9:59 of 10:00");
  expect(calls("screen_video_stop")).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(calls("screen_video_stop")).toHaveLength(1);
  expect(bar()?.textContent).toContain("Video saved: Yoke-video-01ABC.mp4");
});

it("says nothing was kept when everything was stopped during the recording", async () => {
  stopAnswer = async () => null;
  await startSelectionVideo(call as never, rect, say);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  expect(bar()?.textContent).toContain("Everything was stopped, so the recording ended. Nothing was kept.");
  expect(bar()?.querySelector(".screen-video-show")).toBeNull();
});

it("says the video is starting while the Mac starts it", async () => {
  let started!: (answer: { cap: number; sound: boolean }) => void;
  startAnswer = () => new Promise((r) => (started = r));
  const starting = startSelectionVideo(call as never, rect, say);
  expect(bar()?.textContent).toBe("Starting the video…");
  await startSelectionVideo(call as never, rect, say);
  await flush();
  expect(calls("screen_video_start")).toHaveLength(1);
  started({ cap: 180, sound: true });
  await starting;
  expect(bar()?.textContent).toContain("Recording Yoke in the area you selected, with the microphone");
  expect(bar()?.textContent).toContain("Only Yoke's windows are recorded, not other apps or notifications.");
});

it("ends the bar when the Mac says the video ended without this Stop", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ["setInterval", "clearInterval", "Date"] });
  stopAnswer = async () => null;
  await startSelectionVideo(call as never, rect, say);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(calls("screen_video_stop")).toHaveLength(0);
  recording = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(calls("screen_video_stop")).toHaveLength(1);
  expect(bar()?.textContent).toContain("Nothing was kept.");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(calls("screen_video_stop")).toHaveLength(1);
});

it("ends once when the Mac's answer that it ended comes after Stop", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ["setInterval", "clearInterval", "Date"] });
  let answer!: (on: boolean) => void;
  recording = new Promise((r) => (answer = r));
  await startSelectionVideo(call as never, rect, say);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(calls("screen_video_recording")).toHaveLength(1);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  answer(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(calls("screen_video_stop")).toHaveLength(1);
});

it("says the video has no sound when Yoke may not use the microphone", async () => {
  startAnswer = async () => ({ cap: 180, sound: false });
  await startSelectionVideo(call as never, rect, say);
  expect(bar()?.textContent).toContain("Recording Yoke in the area you selected, without sound: Yoke doesn't have the Microphone permission");
  expect(bar()?.textContent).not.toContain("with the microphone");
});

it("says when macOS stopped the recording early", async () => {
  stopAnswer = async () => ({ path: "/tmp/Yoke-video-3.mp4", early: true });
  await startSelectionVideo(call as never, rect, say);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  expect(bar()?.textContent).toContain("macOS stopped the recording early. Video saved: Yoke-video-3.mp4");
});

it("starts the next video in place of a finished bar", async () => {
  await startSelectionVideo(call as never, rect, say);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  expect(bar()?.textContent).toContain("Video saved");
  await startSelectionVideo(call as never, rect, say);
  expect(calls("screen_video_start")).toHaveLength(2);
  expect(document.querySelectorAll(".screen-video-bar")).toHaveLength(1);
  expect(bar()?.querySelector(".screen-video-stop")).not.toBeNull();
});

it("says so when Finder can't show the video", async () => {
  revealAnswer = async () => { throw { kind: "forbidden", message: "host only" }; };
  await startSelectionVideo(call as never, rect, say);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  bar()!.querySelector<HTMLButtonElement>(".screen-video-show")!.click();
  await flush();
  expect(bar()?.textContent).toContain("Couldn't show the video in Finder.");
});

it("starts one video at a time", async () => {
  await startSelectionVideo(call as never, rect, say);
  await startSelectionVideo(call as never, rect, say);
  expect(calls("screen_video_start")).toHaveLength(1);
  expect(document.querySelectorAll(".screen-video-bar")).toHaveLength(1);
});

it.each(["screen_video_prepare", "screen_video_start"])("without Screen Recording (refused at %s), says why and to reopen Yoke, and opens its settings", async (at) => {
  const unobserve = vi.fn();
  const observe = vi.spyOn(stopSignal, "onStop").mockReturnValueOnce(unobserve);
  const real = call.getMockImplementation()!;
  call.mockImplementation(async (cmd) => {
    if (cmd === at) throw { kind: "screen-denied", message: "Yoke doesn't have Screen Recording." };
    return real(cmd);
  });
  await startSelectionVideo(call as never, rect, say);
  call.mockImplementation(real);
  observe.mockRestore();
  expect(unobserve).toHaveBeenCalledExactlyOnceWith();
  expect(bar()?.querySelector("span")?.textContent).toBe("Yoke needs Screen Recording to record a video. Turn it on for Yoke in System Settings, then reopen Yoke. If it's already on, just reopen Yoke.");
  expect([...bar()!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Open System Settings", "Close"]);
  // Nothing of a recording is left: no dot, clock, outline or camera, and not over everything.
  expect(document.querySelector(".screen-video-dot, .screen-video-time, .recording-outline, .camera-bubble, .live")).toBeNull();
  expect(say).not.toHaveBeenCalled();
  bar()!.querySelector<HTMLButtonElement>(".primary")!.click();
  expect(calls("screenshot_open_settings")).toHaveLength(1);
  // With the permission, the next press records in its place.
  await startSelectionVideo(call as never, rect, say);
  expect(document.querySelectorAll(".screen-video-bar")).toHaveLength(1);
  expect(bar()?.textContent).not.toContain("System Settings");
});

it("shows why a start was refused and draws no bar", async () => {
  call.mockImplementationOnce(async () => { throw { kind: "stopped", message: "Everything is stopped." }; });
  await startSelectionVideo(call as never, rect, say);
  expect(say).toHaveBeenCalledWith("Resume Yoke to record a video.");
  expect(bar()).toBeNull();
  expect(startRefusal({ kind: "invalid", message: "Screen videos need macOS 15 or later." })).toBe("Screen videos need macOS 15 or later.");
  expect(startRefusal({ kind: "stopped", message: "Everything is stopped." })).toBe("Resume Yoke to record a video.");
  expect(startRefusal({ kind: "failed", message: "Couldn't record the video: SCStreamErrorDomain -3801." })).toBe("Couldn't start the video. Try again.");
});

it("reads the clock as minutes and seconds", () => {
  expect([clockText(0), clockText(5.9), clockText(61), clockText(600)]).toEqual(["0:00", "0:05", "1:01", "10:00"]);
});
