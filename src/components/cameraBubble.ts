// The round camera bubble shown bottom-left in the area a screen video records. It is drawn in
// Yoke's own page, so macOS records it with the rest of the area: no compositing afterwards.

import { button, h } from "../dom";
import { connectionsRunning, onStop } from "../stopSignal";
import { type Area, BUBBLE_STEP, type BubblePrefs, bubbleBox, clampSize, readPrefs, resized } from "./cameraBubbleLogic";

const KEY = "yoke.cameraBubble";
/** How long an allowed camera gets to send its first picture before it counts as on anyway. */
const FIRST_PICTURE_MS = 3000;
export const CAMERA_DENIED = "Yoke couldn't use the camera. Allow it in System Settings → Privacy & Security → Camera.";

export type CameraBubble = {
  el: HTMLElement;
  /** Settles once the camera's first picture shows, macOS refused it, or the bubble was closed first. */
  ready: Promise<"on" | "refused" | "closed">;
  /** Move it to the bottom-left of a new area (the recorded area changed or the window resized). */
  place(area: Area): void;
  /** Turn the camera off and take the bubble away. */
  close(): void;
};

const open = new Set<CameraBubble>();

export function cameraBubblePrefs(): BubblePrefs {
  return readPrefs(localStorage.getItem(KEY));
}

function save(p: BubblePrefs) {
  localStorage.setItem(KEY, JSON.stringify(p));
}

/** The person's choice to show the bubble in their recordings. Off closes any bubble showing,
 *  before saving, so the camera goes off even when the choice can't be saved. */
export function setCameraBubbleOn(on: boolean) {
  if (!on) for (const b of [...open]) b.close();
  save({ ...cameraBubblePrefs(), on });
}

/** The person's choice as a checkbox, "Camera". `changed` hears each change they make here. */
export function cameraToggle(changed: (on: boolean) => void = () => {}): { el: HTMLElement; input: HTMLInputElement } {
  const input = h("input", { type: "checkbox" });
  input.checked = cameraBubblePrefs().on;
  input.addEventListener("change", () => {
    const on = input.checked;
    try {
      setCameraBubbleOn(on);
    } catch {
      /* not remembered; it still holds for this recording */
    }
    changed(on);
  });
  return { el: h("label", { class: "camera-toggle", title: "Show yourself in a round bubble in the video" }, input, "Camera"), input };
}

/** Show the bubble over `area` of `host` (a positioned element), unless the person turned it off or
 *  everything is stopped. The camera stays on until `close`, the bubble's Off button or Stop;
 *  `gone` hears when any of them took the bubble away. */
export function showCameraBubble(host: HTMLElement, area: Area, media: MediaDevices | undefined = navigator.mediaDevices, gone: () => void = () => {}): CameraBubble | null {
  if (!cameraBubblePrefs().on || !connectionsRunning()) return null;
  let closed = false;
  let stream: MediaStream | null = null;
  let size = cameraBubblePrefs().size;
  let at = area;
  let settle!: (how: "on" | "refused" | "closed") => void;
  const ready = new Promise<"on" | "refused" | "closed">((r) => (settle = r));

  const video = h("video", { class: "camera-bubble-video", "aria-hidden": "true" });
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  const note = h("p", { class: "camera-bubble-note", role: "status" });
  const handle = button("", () => {}, "camera-bubble-resize");
  handle.setAttribute("aria-label", "Resize camera");
  handle.title = "Drag to resize. Arrow keys work too.";
  const off = button("×", () => setCameraBubbleOn(false), "camera-bubble-off");
  off.setAttribute("aria-label", "Turn camera off");
  off.title = "Turn camera off";
  const el = h("div", { class: "camera-bubble", role: "group", "aria-label": "Camera" }, video, note, handle, off);

  const draw = () => {
    const box = bubbleBox(at, size);
    el.style.left = `${box.left}px`;
    el.style.top = `${box.top}px`;
    el.style.width = el.style.height = `${box.size}px`;
  };
  const setSize = (n: number, keep: boolean) => {
    size = clampSize(n);
    draw();
    if (keep) save({ ...cameraBubblePrefs(), size });
  };

  handle.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    const start = { size, x: ev.clientX, y: ev.clientY };
    handle.setPointerCapture?.(ev.pointerId);
    const move = (e: PointerEvent) => setSize(resized(start.size, e.clientX - start.x, e.clientY - start.y), false);
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      setSize(size, true);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
  handle.addEventListener("keydown", (ev) => {
    const d = ev.key === "ArrowUp" || ev.key === "ArrowRight" ? BUBBLE_STEP : ev.key === "ArrowDown" || ev.key === "ArrowLeft" ? -BUBBLE_STEP : 0;
    if (!d) return;
    ev.preventDefault();
    setSize(size + d, true);
  });

  const stopTracks = (s: MediaStream | null) => s?.getTracks().forEach((t) => t.stop());
  const bubble: CameraBubble = {
    el,
    ready,
    place(a) {
      at = a;
      draw();
    },
    close() {
      if (closed) return;
      closed = true;
      open.delete(bubble);
      unStop();
      stopTracks(stream);
      stream = null;
      video.srcObject = null;
      el.remove();
      settle("closed");
      gone();
    },
  };
  const unStop = onStop(() => bubble.close());
  open.add(bubble);
  draw();
  host.append(el);

  if (!media?.getUserMedia) {
    el.classList.add("failed");
    note.textContent = CAMERA_DENIED;
    settle("refused");
  } else {
    media.getUserMedia({ video: { width: 640, height: 640, facingMode: "user" }, audio: false }).then(
      (got) => {
        // Closed, turned off or stopped while macOS asked: the camera doesn't stay on.
        if (closed) return stopTracks(got);
        stream = got;
        video.addEventListener("loadeddata", () => settle("on"), { once: true });
        setTimeout(() => settle("on"), FIRST_PICTURE_MS);
        video.srcObject = got;
      },
      () => {
        if (closed) return;
        el.classList.add("failed");
        note.textContent = CAMERA_DENIED;
        settle("refused");
      },
    );
  }
  return bubble;
}
