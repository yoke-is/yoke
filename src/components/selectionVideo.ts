// A screen video of the area dragged out in the selection viewer: the Mac records Yoke's
// own windows there, with the microphone, until the person presses Stop here or the cap ends it.
// Copy puts the file and caption on the clipboard; Share hands them to a chosen service or project.
import { button, h } from "../dom";
import { openSavedVideo } from "./savedVideo";
import { onStop } from "../stopSignal";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
export interface PageRect { left: number; top: number; right: number; bottom: number }

/** The recording view or saved preview, and whether capture is still starting or recording. */
let current: { live: boolean; dismiss: () => void } | null = null;

/** How often the bar asks whether the video still records: the cap, the global Stop or a failure
 *  can end it without this window's Stop. */
const POLL_MS = 1000;

/** `seconds` as a clock reads: 0:05, 2:40. */
export function clockText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** What a refused start says. A refusal the backend wrote for people (kind `invalid`) is shown as
 *  it is; any other failure gets a plain line, never the raw error. */
export function startRefusal(e: unknown): string {
  const { kind, message } = (e ?? {}) as { kind?: string; message?: string };
  if (kind === "screen-denied") return "Yoke needs Screen Recording to record a video. Turn it on in System Settings, then try again.";
  if (kind === "stopped") return "Resume Yoke to record a video.";
  if (kind === "invalid" && message) return message;
  return "Couldn't start the video. Try again.";
}

/** Start recording `rect` of the page. `say` shows a refusal. A finished bar gives way to the
 *  next video; one still starting or recording is left as it is. `share` opens Share for the saved
 *  file as a project link; local sharing is also available without it. */
export async function startSelectionVideo(call: Call, rect: PageRect, say: (text: string) => void, share?: (path: string) => void | Promise<void>): Promise<void> {
  if (current?.live) return;
  current?.dismiss();
  const bar = h("div", { class: "screen-video-bar", role: "status" }, h("span", {}, "Starting the video…"));
  document.body.append(bar);
  const mine = { live: true, dismiss: () => bar.remove() };
  current = mine;
  let everythingStopped = false;
  const unobserve = onStop(() => { everythingStopped = true; });
  const close = button("Close", () => {
    bar.remove();
    if (current === mine) current = null;
  }, "btn screen-video-close");
  let cap: number;
  let sound: boolean;
  try {
    ({ cap, sound } = await call<{ cap: number; sound: boolean }>("screen_video_start", { rect }));
  } catch (e) {
    bar.remove();
    current = null;
    unobserve();
    say(startRefusal(e));
    return;
  }
  const began = Date.now();
  const time = h("span", { class: "screen-video-time" }, `0:00 of ${clockText(cap)}`);
  const stop = button("Stop", () => void end(), "btn primary screen-video-stop");
  bar.replaceChildren(
    h("span", { class: "screen-video-dot", "aria-hidden": "true" }),
    h("span", {}, sound ? "Recording Yoke in the area you selected, with the microphone "
      : "Recording Yoke in the area you selected, without sound: Yoke doesn't have the Microphone permission "), time, stop,
    h("p", { class: "muted screen-video-note" }, "Only Yoke's windows are recorded, not other apps or notifications. The area stays where it was on screen if you move the window."));
  let ended = false;
  const tick = setInterval(() => {
    const seconds = (Date.now() - began) / 1000;
    time.textContent = `${clockText(seconds)} of ${clockText(cap)}`;
    if (seconds >= cap) void end();
  }, 500);
  const poll = setInterval(() => {
    void call<boolean>("screen_video_recording").then((on) => { if (!on) void end(); }, () => {});
  }, POLL_MS);
  // Ends once, whichever comes first: Stop, the cap, or the backend saying it ended.
  async function end() {
    if (ended) return;
    ended = true;
    clearInterval(tick);
    clearInterval(poll);
    stop.disabled = true;
    stop.textContent = "Saving…";
    try {
      const saved = await call<{ path: string; early: boolean } | null>("screen_video_stop");
      if (saved === null) {
        bar.replaceChildren(h("span", {}, "Everything was stopped, so the recording ended. Nothing was kept."), close);
      } else if (everythingStopped) {
        bar.replaceChildren(h("span", {}, "Everything was stopped. The saved video is still on this Mac."), close);
      } else {
        bar.remove();
        const panel = openSavedVideo(call, saved, share, () => {
          if (current === mine) current = null;
        });
        mine.dismiss = panel.close;
      }
    } catch {
      bar.replaceChildren(h("span", {}, "Couldn't save the video."), close);
    } finally {
      unobserve();
      mine.live = false;
    }
  }
}
