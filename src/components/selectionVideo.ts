// A screen video of the area dragged out in the selection viewer: the Mac records Yoke's
// own windows there, with the microphone, until the person presses Stop here or the cap ends it.
// Copy puts the file and caption on the clipboard; Share hands them to a chosen service or project.
import { button, h } from "../dom";
import { openSavedVideo } from "./savedVideo";
import { onStop } from "../stopSignal";
import { type RecordingCamera, recordingCamera } from "./recordingCamera";
import { type RecordingOutline, recordingOutline, withRoom } from "./recordingOutline";
import { needsScreen, screenSettingsButton } from "../screenAccess";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
export interface PageRect { left: number; top: number; right: number; bottom: number }

/** The recording view or saved preview, and whether capture is still starting or recording. */
let current: { live: boolean; dismiss: () => void } | null = null;

/** How often the bar asks whether the video still records: the cap, the global Stop or a failure
 *  can end it without this window's Stop. */
const POLL_MS = 1000;

/** The camera goes off this long after the video ends, however long the file takes to save: the
 *  recorder has stopped by then, and closing sooner would show the bubble leaving the video. */
const CAMERA_OFF_MS = 1000;

/** Height the bar needs at the bottom of the window. An area that reaches into it gets the bar at
 *  the top instead, off the camera bubble in its bottom-left corner. */
const BAR_ROOM = 140;

/** `seconds` as a clock reads: 0:05, 2:40. */
export function clockText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** What a refused start says. A refusal the backend wrote for people (kind `invalid`) is shown as
 *  it is; any other failure gets a plain line, never the raw error. */
export function startRefusal(e: unknown): string {
  const { kind, message } = (e ?? {}) as { kind?: string; message?: string };
  if (kind === "screen-denied") return needsScreen("record a video");
  if (kind === "stopped") return "Resume Yoke to record a video.";
  if (kind === "invalid" && message) return message;
  return "Couldn't start the video. Try again.";
}

/** Start recording the `dragged` part of the page. `say` shows a refusal. A finished bar gives way
 *  to the next video; one still starting or recording is left as it is. `share` opens Share for the
 *  saved file as a project link; local sharing is also available without it. */
export async function startSelectionVideo(call: Call, dragged: PageRect, say: (text: string) => void, share?: (path: string) => void | Promise<void>): Promise<void> {
  if (current?.live) return;
  const rect = withRoom(dragged, window.innerWidth, window.innerHeight);
  current?.dismiss();
  const top = rect.bottom > window.innerHeight - BAR_ROOM ? " at-top" : "";
  const bar = h("div", { class: `screen-video-bar live${top}`, role: "status" }, h("span", {}, "Starting the video…"));
  document.body.append(bar);
  const mine = { live: true, dismiss: () => bar.remove() };
  current = mine;
  let everythingStopped = false;
  const unobserve = onStop(() => { everythingStopped = true; });
  const close = button("Close", () => {
    bar.remove();
    if (current === mine) current = null;
  }, "btn screen-video-close");
  let camera: RecordingCamera | undefined;
  let outline: RecordingOutline | undefined;
  let cap: number;
  let sound: boolean;
  let at: { x: number; y: number };
  try {
    // macOS may ask for the microphone here: the camera stays off until that is answered.
    await call("screen_video_prepare");
    const area = { left: rect.left, top: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top };
    outline = recordingOutline(area);
    camera = recordingCamera(area, outline);
    await camera.ready;
    ({ cap, sound, ...at } = await call<{ cap: number; sound: boolean; x: number; y: number }>("screen_video_start", { rect }));
  } catch (e) {
    camera?.close();
    outline?.close();
    unobserve();
    if ((e as { kind?: string } | null)?.kind === "screen-denied") {
      // Stays until closed, unlike `say`: there is something to press.
      mine.live = false;
      bar.classList.remove("live");
      bar.replaceChildren(h("span", {}, startRefusal(e)), screenSettingsButton(call), close);
      return;
    }
    bar.remove();
    current = null;
    say(startRefusal(e));
    return;
  }
  const { toggle, press, note, follow, lock, close: cameraOff } = camera;
  void follow(at);
  const began = Date.now();
  const time = h("span", { class: "screen-video-time" }, `0:00 of ${clockText(cap)}`);
  const stop = button("Stop", () => void end(), "btn primary screen-video-stop");
  bar.replaceChildren(
    h("span", { class: "screen-video-dot", "aria-hidden": "true" }),
    h("span", {}, sound ? "Recording Yoke in the area you selected, with the microphone "
      : "Recording Yoke in the area you selected, without sound: Yoke doesn't have the Microphone permission "), time, press, toggle, stop,
    note,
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
    lock();
    outline?.close();
    clearInterval(tick);
    clearInterval(poll);
    stop.disabled = true;
    stop.textContent = "Saving…";
    const off = setTimeout(cameraOff, CAMERA_OFF_MS);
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
      clearTimeout(off);
      cameraOff();
      mine.live = false;
      bar.classList.remove("live");
    }
  }
}
