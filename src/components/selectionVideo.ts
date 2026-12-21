// A screen video of the area dragged out in the selection viewer: the Mac records that part of
// the screen, with the microphone, until the person presses Stop here or the cap ends it. The
// file stays on the Mac; Show in Finder is how the person reaches it.
import { button, h } from "../dom";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
export interface PageRect { left: number; top: number; right: number; bottom: number }

/** The bar of the video recording now, if one is. */
let current: HTMLElement | null = null;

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

/** Start recording `rect` of the page. `say` shows a refusal. */
export async function startSelectionVideo(call: Call, rect: PageRect, say: (text: string) => void): Promise<void> {
  if (current) return;
  let cap: number;
  try {
    cap = await call<number>("screen_video_start", { rect });
  } catch (e) {
    say(startRefusal(e));
    return;
  }
  const began = Date.now();
  const time = h("span", { class: "screen-video-time" }, `0:00 of ${clockText(cap)}`);
  const stop = button("Stop", () => void end(), "btn primary screen-video-stop");
  const bar = h("div", { class: "screen-video-bar", role: "status" },
    h("span", { class: "screen-video-dot", "aria-hidden": "true" }),
    h("span", {}, "Recording the area you selected "), time, stop,
    h("p", { class: "muted screen-video-note" }, "The area stays where it was on screen if you move the window."));
  document.body.append(bar);
  current = bar;
  const tick = setInterval(() => {
    const seconds = (Date.now() - began) / 1000;
    time.textContent = `${clockText(seconds)} of ${clockText(cap)}`;
    if (seconds >= cap) void end();
  }, 500);
  // Ends once: the cap's timer stops here, and the Stop button is disabled.
  async function end() {
    clearInterval(tick);
    stop.disabled = true;
    stop.textContent = "Saving…";
    const close = button("Close", () => {
      bar.remove();
      if (current === bar) current = null;
    }, "btn screen-video-close");
    try {
      const path = await call<string | null>("screen_video_stop");
      if (path === null) {
        bar.replaceChildren(h("span", {}, "Everything was stopped, so the recording ended. Nothing was kept."), close);
      } else {
        const name = path.split("/").pop() ?? path;
        const show = button("Show in Finder", () => void call("reveal_file", { path }), "btn screen-video-show");
        bar.replaceChildren(h("span", {}, `Video saved: ${name}`), show, close);
      }
    } catch {
      bar.replaceChildren(h("span", {}, "Couldn't save the video."), close);
    }
  }
}
