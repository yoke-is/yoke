// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openSavedVideo } from "./savedVideo";
import { stopped } from "../stopSignal";
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}` }));
const path = "/data/screen-videos/Yoke-video-01ABC.mp4";
const saved = { path, early: false };
const call = vi.fn(async (cmd: string, _args?: Record<string, unknown>): Promise<unknown> => cmd === "screen_video_preview" ? path : null);
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name)!;
const caption = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
let view: ReturnType<typeof openSavedVideo>;
beforeEach(() => { call.mockClear(); call.mockImplementation(async (cmd) => cmd === "screen_video_preview" ? path : null); });
afterEach(() => { view?.close(); document.body.replaceChildren(); });

it("shows playable local video, the caption and each requested action without starting a share", async () => {
  view = openSavedVideo(call as never, saved);
  await flush();
  const video = document.querySelector("video")!;
  expect(video.controls).toBe(true);
  expect(video.autoplay).toBe(false);
  expect(video.src).toContain(encodeURIComponent(path));
  expect(caption().maxLength).toBe(2000);
  for (const name of ["Share", "Show in Finder", "Copy", "Close"]) expect(button(name)).toBeDefined();
  expect(call.mock.calls.map(([cmd]) => cmd)).toEqual(["screen_video_preview"]);
  button("Show in Finder").click(); await flush();
  expect(call).toHaveBeenLastCalledWith("screen_video_reveal", { path });
});

it("copies the file and exact caption once while the clipboard action is pending", async () => {
  let finish!: () => void;
  call.mockImplementation(async (cmd) => cmd === "screen_video_copy" ? new Promise<void>((done) => { finish = done; }) : path);
  view = openSavedVideo(call as never, saved); await flush();
  caption().value = 'A caption\nwith "quotes" and café';
  button("Copy").click(); button("Copy").click();
  expect(caption().disabled).toBe(true);
  expect(button("Share").disabled).toBe(true);
  expect(call.mock.calls.filter(([cmd]) => cmd === "screen_video_copy")).toEqual([["screen_video_copy", { path, caption: 'A caption\nwith "quotes" and café' }]]);
  finish(); await flush();
  expect(caption().disabled).toBe(false);
  expect(document.body.textContent).toContain("Video and caption copied.");
});

it.each(["Copy", "Show in Finder"])("keeps the file and caption available after a refused %s", async (name) => {
  call.mockImplementation(async (cmd) => { if (cmd !== "screen_video_preview") throw Error("private backend detail"); return path; });
  view = openSavedVideo(call as never, saved); await flush();
  caption().value = "Keep this caption";
  button(name).click(); await flush();
  expect(caption().value).toBe("Keep this caption");
  expect(button(name).disabled).toBe(false);
  expect(document.body.textContent).toContain("Couldn't");
  expect(document.body.textContent).not.toContain("private backend detail");
});

it("offers the project-link flow and native sharing without publishing on its own", async () => {
  const share = vi.fn(); view = openSavedVideo(call as never, saved, share); await flush();
  button("Share").click();
  caption().value = "The caption";
  button("Share via macOS").click(); await flush();
  expect(call).toHaveBeenLastCalledWith("screen_video_share", expect.objectContaining({ path, caption: "The caption" }));
  button("Create a project link").click(); await flush();
  expect(share).toHaveBeenCalledExactlyOnceWith(path);
});

it.each(["X", "LinkedIn", "YouTube", "TikTok"])("copies before opening the person's %s page", async (site) => {
  view = openSavedVideo(call as never, saved); await flush();
  caption().value = "A video caption";
  button("Share").click(); button(`Open ${site}`).click(); await flush();
  const actions = call.mock.calls.filter(([cmd]) => cmd !== "screen_video_preview");
  expect(actions.map(([cmd]) => cmd)).toEqual(["screen_video_copy", "open_url"]);
  expect(actions[0][1]).toEqual({ path, caption: "A video caption" });
  expect(document.body.textContent).toContain(`finish your post in ${site}`);
});

it.each([false, true])("closing during a clipboard handoff never opens a browser afterwards (failure: %s)", async (fail) => {
  let finish!: () => void, refuse!: (e: unknown) => void;
  call.mockImplementation(async (cmd) => cmd === "screen_video_copy" ? new Promise<void>((yes, no) => { finish = yes; refuse = no; }) : path);
  view = openSavedVideo(call as never, saved); await flush();
  button("Share").click(); button("Open X").click(); button("Close").click();
  if (fail) refuse(Error("not copied")); else finish();
  await flush();
  expect(document.querySelector("dialog")).toBeNull();
  expect(call.mock.calls.some(([cmd]) => cmd === "open_url")).toBe(false);
});

it("ignores a preview that arrives after Close and closes on global Stop", async () => {
  let finish!: (path: string) => void;
  call.mockImplementation(async () => new Promise<string>((done) => { finish = done; }));
  const dismissed = vi.fn();
  view = openSavedVideo(call as never, saved, undefined, dismissed);
  const video = view.el.querySelector("video")!;
  button("Close").click(); finish(path); await flush();
  expect(video.getAttribute("src")).toBeNull();
  expect(dismissed).toHaveBeenCalledTimes(1);
  call.mockImplementation(async () => path);
  view = openSavedVideo(call as never, saved); stopped();
  expect(document.querySelector("dialog")).toBeNull();
});

it("keeps every file action usable when the preview cannot load", async () => {
  call.mockRejectedValue(Error("decoder detail"));
  view = openSavedVideo(call as never, saved); await flush();
  expect(document.body.textContent).toContain("Couldn't load the preview");
  for (const name of ["Share", "Show in Finder", "Copy", "Close"]) expect(button(name).disabled).toBe(false);
});

it("Escape first closes sharing options, then closes the preview", () => {
  view = openSavedVideo(call as never, saved); button("Share").click();
  view.el.dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(view.el.open).toBe(true);
  expect(view.el.querySelector<HTMLElement>(".saved-video-targets")!.hidden).toBe(true);
  view.el.dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(document.querySelector("dialog")).toBeNull();
});

it.each([false, true])("a preview completion during Copy preserves the caption and action result (preview failure: %s)", async (fail) => {
  let preview!: (path: string) => void, refuse!: (e: unknown) => void, copied!: () => void;
  call.mockImplementation(async (cmd) => cmd === "screen_video_preview"
    ? new Promise<string>((yes, no) => { preview = yes; refuse = no; })
    : new Promise<void>((yes) => { copied = yes; }));
  view = openSavedVideo(call as never, saved);
  caption().value = "The draft stays here";
  button("Copy").click();
  if (fail) refuse(Error("preview unavailable")); else preview(path);
  await flush();
  expect(caption().value).toBe("The draft stays here");
  expect(caption().disabled).toBe(true);
  copied(); await flush();
  expect(caption().disabled).toBe(false);
  expect(document.body.textContent).toContain("Video and caption copied.");
});

it.each([false, true])("a project-link failure keeps the draft and closing cannot resurrect it (close first: %s)", async (closeFirst) => {
  let refuse!: (error: unknown) => void;
  const share = vi.fn(() => new Promise<void>((_yes, no) => { refuse = no; }));
  view = openSavedVideo(call as never, saved, share); await flush();
  caption().value = "My caption";
  button("Share").click(); button("Create a project link").click();
  expect(caption().disabled).toBe(true);
  expect(view.el.open).toBe(false);
  if (closeFirst) button("Close").click();
  refuse(Error("sharing failed")); await flush();
  if (closeFirst) expect(document.querySelector("dialog")).toBeNull();
  else {
    expect(view.el.open).toBe(true);
    expect(caption().value).toBe("My caption");
    expect(caption().disabled).toBe(false);
    expect(document.body.textContent).toContain("Couldn't open sharing");
  }
});
