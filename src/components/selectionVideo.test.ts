// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clockText, startSelectionVideo, startRefusal } from "./selectionVideo";

const rect = { left: 40, top: 30, right: 340, bottom: 230 };
const bar = () => document.querySelector<HTMLElement>(".screen-video-bar");
const flush = () => new Promise((r) => setTimeout(r, 0));

let stopAnswer: () => Promise<string | null>;
const call = vi.fn(async (cmd: string, _args?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "screen_video_start") return 180;
  if (cmd === "screen_video_stop") return stopAnswer();
  return null;
});
const say = vi.fn();
const calls = (cmd: string) => call.mock.calls.filter((c) => c[0] === cmd);

beforeEach(() => {
  stopAnswer = async () => "/Users/me/Library/Application Support/is.yoke.app/screen-videos/Yoke-video-01ABC.mp4";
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

it("records the selected area until Stop, then offers the saved video in Finder", async () => {
  await startSelectionVideo(call as never, rect, say);
  expect(calls("screen_video_start")).toEqual([["screen_video_start", { rect }]]);
  expect(bar()?.querySelector(".screen-video-time")?.textContent).toBe("0:00 of 3:00");
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  expect(calls("screen_video_stop")).toHaveLength(1);
  expect(bar()?.textContent).toContain("Video saved: Yoke-video-01ABC.mp4");
  bar()!.querySelector<HTMLButtonElement>(".screen-video-show")!.click();
  expect(calls("reveal_file")).toEqual([["reveal_file", { path: "/Users/me/Library/Application Support/is.yoke.app/screen-videos/Yoke-video-01ABC.mp4" }]]);
  expect(say).not.toHaveBeenCalled();
});

it("says Saving while the file is written, and Stop pressed twice stops once", async () => {
  let finish!: (p: string) => void;
  stopAnswer = () => new Promise((r) => (finish = r));
  await startSelectionVideo(call as never, rect, say);
  const stop = bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!;
  stop.click();
  stop.click();
  expect(stop.textContent).toBe("Saving…");
  expect(stop.disabled).toBe(true);
  finish("/tmp/Yoke-video-2.mp4");
  await flush();
  expect(calls("screen_video_stop")).toHaveLength(1);
  expect(bar()?.textContent).toContain("Video saved: Yoke-video-2.mp4");
});

it("stops by itself at the cap", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ["setInterval", "clearInterval", "Date"] });
  await startSelectionVideo(call as never, rect, say);
  await vi.advanceTimersByTimeAsync(61_000);
  expect(bar()?.querySelector(".screen-video-time")?.textContent).toBe("1:01 of 3:00");
  expect(calls("screen_video_stop")).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(calls("screen_video_stop")).toHaveLength(1);
});

it("says nothing was kept when everything was stopped during the recording", async () => {
  stopAnswer = async () => null;
  await startSelectionVideo(call as never, rect, say);
  bar()!.querySelector<HTMLButtonElement>(".screen-video-stop")!.click();
  await flush();
  expect(bar()?.textContent).toContain("Everything was stopped, so the recording ended. Nothing was kept.");
  expect(bar()?.querySelector(".screen-video-show")).toBeNull();
});

it("starts one video at a time", async () => {
  await startSelectionVideo(call as never, rect, say);
  await startSelectionVideo(call as never, rect, say);
  expect(calls("screen_video_start")).toHaveLength(1);
  expect(document.querySelectorAll(".screen-video-bar")).toHaveLength(1);
});

it("shows why a start was refused and draws no bar", async () => {
  call.mockImplementationOnce(async () => { throw { kind: "screen-denied", message: "Yoke doesn't have Screen Recording." }; });
  await startSelectionVideo(call as never, rect, say);
  expect(say).toHaveBeenCalledWith("Yoke needs Screen Recording to record a video. Turn it on in System Settings, then try again.");
  expect(bar()).toBeNull();
  expect(startRefusal({ kind: "invalid", message: "Screen videos need macOS 15 or later." })).toBe("Screen videos need macOS 15 or later.");
  expect(startRefusal({ kind: "stopped", message: "Everything is stopped." })).toBe("Resume Yoke to record a video.");
  expect(startRefusal({ kind: "failed", message: "Couldn't record the video: SCStreamErrorDomain -3801." })).toBe("Couldn't start the video. Try again.");
});

it("reads the clock as minutes and seconds", () => {
  expect([clockText(0), clockText(5.9), clockText(61), clockText(180)]).toEqual(["0:00", "0:05", "1:01", "3:00"]);
});
