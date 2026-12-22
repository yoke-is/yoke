// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StreamView } from "./liveStreamLogic";

const calls: { cmd: string; args: Record<string, unknown> }[] = [];
let streams: StreamView[] = [];
let stopConfirms = true;
let ended: { project: string; reached_end: boolean } | null = null;
/** The next stream_state finds, as the Mac's read of the server does, that the server ended the
 *  streams: it drops them and writes the note only once that read has answered. */
let serverEndsOnRead = false;

vi.mock("./app", () => ({
  showNotice: vi.fn(),
  call: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (cmd === "item_share_members_apart") return false;
    if (cmd === "stream_state") {
      if (serverEndsOnRead) {
        await new Promise((done) => setTimeout(done, 0));
        serverEndsOnRead = false;
        streams = [];
        ended = { project: "p", reached_end: true };
      }
      return streams.map((s) => ({ ...s }));
    }
    if (cmd === "stream_ended") return ended && { ...ended };
    if (cmd === "stream_dismiss_ended") { ended = null; return null; }
    if (cmd === "stream_create") {
      const s: StreamView = { id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: args.visibility as "anyone", hide: true, state: "live", ends_at: new Date(2026, 11, 27, 15, 4).getTime(), viewers: null };
      streams.push(s);
      return { ...s };
    }
    if (cmd === "stream_stop") {
      const s = streams.find((x) => x.id === args.stream)!;
      if (stopConfirms) { streams = streams.filter((x) => x !== s); return null; }
      s.state = "stopping";
      s.url = null;
      return { ...s };
    }
    throw new Error(`unexpected ${cmd}`);
  }),
}));

beforeEach(async () => {
  calls.length = 0;
  streams = [];
  stopConfirms = true;
  ended = null;
  serverEndsOnRead = false;
  localStorage.clear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  const { observeStop } = await import("./stopSignal");
  observeStop(false);
});

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  for (const d of document.querySelectorAll("dialog")) if (d.open) d.close();
  document.body.replaceChildren();
});

const buttonIn = (root: Element, label: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;

it("creates a stream from the dialog, and the project's status then says Live with Stop", async () => {
  const { liveStreamStatus, openLiveStream } = await import("./liveStream");
  const { element: status, dispose } = liveStreamStatus("p");
  disposers.push(dispose);
  document.body.append(status);
  await vi.waitFor(() => expect(calls.some((c) => c.cmd === "stream_state")).toBe(true));
  expect(status.hidden).toBe(true);
  const dialog = (await openLiveStream("p", "Launch plan"))!;
  buttonIn(dialog, "Create link").click();
  await vi.waitFor(() => expect(calls.find((c) => c.cmd === "stream_create")?.args).toEqual({ id: "p", visibility: "anyone", hide: true }));
  await vi.waitFor(() => expect(status.textContent).toContain("Live"));
  expect(status.hidden).toBe(false);
  expect(buttonIn(status, "Stop")).toBeDefined();
  // The server ends it by itself 7 days on, and the dialog says when.
  await vi.waitFor(() => expect(dialog.textContent).toContain("Opens a read-only view of the whole project, live. Ends December 27 at 3:04 PM."));
});

it("stops from the status, which says Stopping… while the relay hasn't confirmed and clears once it has", async () => {
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "anyone", hide: true, state: "live", ends_at: null, viewers: null }];
  stopConfirms = false;
  const { liveStreamStatus, POLL_MS } = await import("./liveStream");
  const { element: status, dispose } = liveStreamStatus("p");
  disposers.push(dispose);
  document.body.append(status);
  await vi.waitFor(() => expect(buttonIn(status, "Stop")).toBeDefined());
  expect(buttonIn(status, "Stop").classList.contains("danger")).toBe(true);
  buttonIn(status, "Stop").click();
  await vi.waitFor(() => expect(status.textContent).toBe("Stopping…"));
  expect(calls.filter((c) => c.cmd === "stream_stop").map((c) => c.args)).toEqual([{ id: "p", stream: "s1" }]);
  // The Mac's retry confirms it later: the status reads its file again and finds no stream.
  vi.useFakeTimers();
  try {
    streams = [];
    await vi.advanceTimersByTimeAsync(POLL_MS);
  } finally {
    vi.useRealTimers();
  }
  await vi.waitFor(() => expect(status.hidden).toBe(true));
});

it("stops reading once disposed", async () => {
  streams = [{ id: "s1", project: "p", url: null, visibility: "anyone", hide: true, state: "stopping", ends_at: null, viewers: null }];
  const { liveStreamStatus, POLL_MS } = await import("./liveStream");
  const { element: status, dispose } = liveStreamStatus("p");
  disposers.push(dispose);
  document.body.append(status);
  await vi.waitFor(() => expect(status.textContent).toBe("Stopping…"));
  dispose();
  vi.useFakeTimers();
  try {
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const reads = calls.filter((c) => c.cmd === "stream_state").length;
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    window.dispatchEvent(new CustomEvent("yoke:live-streams", { detail: "p" }));
    expect(calls.filter((c) => c.cmd === "stream_state").length).toBe(reads);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps Stopping… and its poll when a read of the Mac's file fails", async () => {
  streams = [{ id: "s1", project: "p", url: null, visibility: "anyone", hide: true, state: "stopping", ends_at: null, viewers: null }];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const app = await import("./app");
  const { liveStreamStatus, POLL_MS } = await import("./liveStream");
  const { element: status, dispose } = liveStreamStatus("p");
  disposers.push(dispose);
  document.body.append(status);
  await vi.waitFor(() => expect(status.textContent).toBe("Stopping…"));
  vi.mocked(app.call).mockRejectedValueOnce(new Error("busy"));
  try {
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(status.textContent).toBe("Stopping…");
    streams = [];
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(status.hidden).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("reads again when its first read fails, and then learns of a stop the Mac is still trying", async () => {
  streams = [{ id: "s1", project: "p", url: null, visibility: "anyone", hide: true, state: "stopping", ends_at: null, viewers: null }];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const app = await import("./app");
  vi.mocked(app.call).mockRejectedValueOnce(new Error("busy"));
  const { liveStreamStatus, POLL_MS } = await import("./liveStream");
  const { element: status, dispose } = liveStreamStatus("p");
  disposers.push(dispose);
  document.body.append(status);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(status.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(status.textContent).toBe("Stopping…");
  } finally {
    vi.useRealTimers();
  }
});

it("says a paused stream is paused in the dialog, never that it is live", async () => {
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "anyone", hide: true, state: "paused", ends_at: new Date(2026, 11, 27, 15, 4).getTime(), viewers: 0 }];
  const { openLiveStream } = await import("./liveStream");
  const dialog = (await openLiveStream("p", "Launch plan"))!;
  await vi.waitFor(() => expect(dialog.textContent).toContain("Paused: viewers get nothing new. Yoke sets it live again once everything is resumed. Ends December 27 at 3:04 PM."));
  expect(dialog.textContent).not.toContain("whole project, live");
});

it("reads how many watch as often as the Mac asks its server, never more often than it can answer", async () => {
  const { VIEWERS_MS } = await import("./liveStream");
  // src-tauri/src/streams.rs READ_EVERY: polled faster, every second read would find the count fresh.
  expect(VIEWERS_MS).toBe(30_000);
});

it("says the live stream ended, and why, once the server ended it by itself, until the host dismisses it", async () => {
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "anyone", hide: true, state: "live", ends_at: null, viewers: 2 }];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { liveStreamStatus, VIEWERS_MS } = await import("./liveStream");
  const { element: status, dispose } = liveStreamStatus("p");
  disposers.push(dispose);
  document.body.append(status);
  try {
    await vi.waitFor(() => expect(status.textContent).toContain("Live · 2 watching"));
    // Its 7 days are up: the Mac's next read of the server drops it and notes why.
    streams = [];
    ended = { project: "p", reached_end: true };
    await vi.advanceTimersByTimeAsync(VIEWERS_MS);
  } finally {
    vi.useRealTimers();
  }
  await vi.waitFor(() => expect(status.textContent).toBe("The live stream endedIt ran for its 7 days.Dismiss"));
  expect(status.hidden).toBe(false);
  expect(status.textContent).not.toContain("Live ·");
  buttonIn(status, "Dismiss").click();
  await vi.waitFor(() => expect(status.hidden).toBe(true));
  expect(calls.filter((c) => c.cmd === "stream_dismiss_ended").map((c) => c.args)).toEqual([{ id: "p" }]);
});

it("says only that the live stream ended when the server ended it sooner, and nothing once a new one starts", async () => {
  ended = { project: "p", reached_end: false };
  const { liveStreamStatus, openLiveStream } = await import("./liveStream");
  const { element: status, dispose } = liveStreamStatus("p");
  disposers.push(dispose);
  document.body.append(status);
  await vi.waitFor(() => expect(status.textContent).toBe("The live stream endedDismiss"));
  const dialog = (await openLiveStream("p", "Launch plan"))!;
  // Starting a stream clears the Mac's note, as streams.rs does.
  ended = null;
  buttonIn(dialog, "Create link").click();
  await vi.waitFor(() => expect(status.textContent).toContain("Live"));
  expect(status.textContent).not.toContain("ended");
});

it("reads whether the stream ended only after the read that finds it ended has answered", async () => {
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "anyone", hide: true, state: "live", ends_at: null, viewers: 1 }];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { liveStreamStatus, VIEWERS_MS } = await import("./liveStream");
  const { element: status, dispose } = liveStreamStatus("p");
  disposers.push(dispose);
  document.body.append(status);
  try {
    await vi.waitFor(() => expect(status.textContent).toContain("Live · 1 watching"));
    serverEndsOnRead = true;
    await vi.advanceTimersByTimeAsync(VIEWERS_MS);
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    vi.useRealTimers();
  }
  await vi.waitFor(() => expect(status.textContent).toBe("The live stream endedIt ran for its 7 days.Dismiss"));
});
