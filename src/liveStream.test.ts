// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StreamView } from "./liveStreamLogic";

const calls: { cmd: string; args: Record<string, unknown> }[] = [];
let streams: StreamView[] = [];
let stopConfirms = true;

vi.mock("./app", () => ({
  showNotice: vi.fn(),
  call: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (cmd === "item_share_members_apart") return false;
    if (cmd === "stream_state") return streams.map((s) => ({ ...s }));
    if (cmd === "stream_create") {
      const s: StreamView = { id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: args.visibility as "anyone", visibility_unconfirmed: false, hide: true, state: "live", ends_at: new Date(2026, 11, 27, 15, 4).getTime(), viewers: null };
      streams.push(s);
      return { ...s };
    }
    if (cmd === "stream_set_visibility") {
      const s = streams.find((x) => x.id === args.stream)!;
      s.visibility = args.visibility as "anyone";
      s.visibility_unconfirmed = false;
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

it("closes a paused stream's dialog on Resume, so it never keeps saying Paused", async () => {
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "anyone", visibility_unconfirmed: false, hide: true, state: "paused", ends_at: null, viewers: 0 }];
  const { openLiveStream } = await import("./liveStream");
  const { resumed } = await import("./stopSignal");
  const dialog = (await openLiveStream("p", "Launch plan"))!;
  await vi.waitFor(() => expect(dialog.textContent).toContain("Paused: viewers get nothing new."));
  expect(dialog.open).toBe(true);
  resumed();
  expect(dialog.open).toBe(false);
  expect(dialog.isConnected).toBe(false);
});

it("leaves a live stream's dialog open on Resume", async () => {
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "anyone", visibility_unconfirmed: false, hide: true, state: "live", ends_at: null, viewers: 0 }];
  const { openLiveStream } = await import("./liveStream");
  const { resumed } = await import("./stopSignal");
  const dialog = (await openLiveStream("p", "Launch plan"))!;
  resumed();
  expect(dialog.open).toBe(true);
});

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
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "anyone", visibility_unconfirmed: false, hide: true, state: "live", ends_at: null, viewers: null }];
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
  streams = [{ id: "s1", project: "p", url: null, visibility: "anyone", visibility_unconfirmed: false, hide: true, state: "stopping", ends_at: null, viewers: null }];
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
  streams = [{ id: "s1", project: "p", url: null, visibility: "anyone", visibility_unconfirmed: false, hide: true, state: "stopping", ends_at: null, viewers: null }];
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
  streams = [{ id: "s1", project: "p", url: null, visibility: "anyone", visibility_unconfirmed: false, hide: true, state: "stopping", ends_at: null, viewers: null }];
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
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "anyone", visibility_unconfirmed: false, hide: true, state: "paused", ends_at: new Date(2026, 11, 27, 15, 4).getTime(), viewers: 0 }];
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

it("opens on a change of who can watch the server never confirmed, and either choice is sent", async () => {
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "members", visibility_unconfirmed: true, hide: true, state: "live", ends_at: null, viewers: null }];
  const { openLiveStream } = await import("./liveStream");
  const dialog = (await openLiveStream("p", "Launch plan"))!;
  expect(dialog.textContent).toContain("Who can watch is unconfirmed. Choose it again or stop the live stream.");
  const select = dialog.querySelector("select")!;
  // Nothing reads as chosen, so choosing the earlier one is a change too.
  expect(select.selectedOptions[0].textContent).toBe("Choose who can watch");
  select.value = "members";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(calls.find((c) => c.cmd === "stream_set_visibility")?.args).toEqual({ id: "p", stream: "s1", visibility: "members" }));
  await vi.waitFor(() => expect(select.value).toBe("members"));
  expect(dialog.textContent).not.toMatch(/unconfirmed|Choose who can watch/);
  // The stream's link is the same one, and still opens.
  await vi.waitFor(() => expect(dialog.querySelector(".secret-share-status")!.textContent).toBe("Link updated."));
});

it("still says a stream is paused, and when it ends, while who can watch is unconfirmed", async () => {
  streams = [{ id: "s1", project: "p", url: "https://app.yoke.is/live/r/s1#t=token", visibility: "anyone", visibility_unconfirmed: true, hide: true, state: "paused", ends_at: new Date(2026, 11, 27, 15, 4).getTime(), viewers: null }];
  const { openLiveStream } = await import("./liveStream");
  const dialog = (await openLiveStream("p", "Launch plan"))!;
  expect(dialog.textContent).toContain("Paused: viewers get nothing new. Yoke sets it live again once everything is resumed. Ends December 27 at 3:04 PM.");
});
