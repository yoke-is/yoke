// The camera bubble of one screen video: over the recorded area from before the first frame until
// the recording ends. The recorded area stays put on the screen, so the bubble moves in the page
// when the window moves.
import type { RecordingOutline } from "./recordingOutline";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Camera, CameraOff } from "lucide";
import { h } from "../dom";
import { CAMERA_DENIED, type CameraBubble, cameraToggle, showCameraBubble } from "./cameraBubble";
import type { Area } from "./cameraBubbleLogic";
import { icon, iconButton } from "./icons";

type Point = { x: number; y: number };

/** How soon to ask again where the window is, when macOS didn't say. */
const RETRY_MS = 500;

/** Where the page's top left is on the screen, in points; null when it can't be read. */
async function pageAt(): Promise<Point | null> {
  try {
    const w = getCurrentWindow();
    const [at, scale] = await Promise.all([w.innerPosition(), w.scaleFactor()]);
    return at.toLogical(scale);
  } catch {
    return null;
  }
}

export interface RecordingCamera {
  /** Turns the camera on and off during the recording. */
  toggle: HTMLElement;
  /** The same as `toggle`, as one icon button that shows whether the camera is on. */
  press: HTMLButtonElement;
  /** Why the camera isn't in the video, when macOS refused it. */
  note: HTMLElement;
  /** Settles once the camera shows or won't, so the video doesn't open on an empty bubble. */
  ready: Promise<void>;
  /** The recording started with the page's top left at `from` on the screen: keep the bubble in
   *  its area as the window moves, and the outline around it. */
  follow(from: Point): Promise<void>;
  /** Stop was pressed or the video ended: from here the camera can only go off. */
  lock(): void;
  /** The recording ended: the camera goes off and stays off. */
  close(): void;
}

export function recordingCamera(area: Area, outline: RecordingOutline): RecordingCamera {
  let bubble: CameraBubble | null = null;
  let at = area;
  let closed = false;
  let unlisten: () => void = () => {};
  const note = h("p", { class: "screen-video-note", role: "status" });
  const { el: toggle, input } = cameraToggle((on) => {
    draw();
    if (on) void show();
  });
  const press = iconButton(Camera, "Camera bubble", () => input.click(), "bar-icon camera-press");
  /** The button says what the checkbox does. */
  function draw() {
    press.setAttribute("aria-pressed", String(input.checked));
    press.title = input.checked ? "Turn camera off" : "Turn camera on";
    press.replaceChildren(icon(input.checked ? Camera : CameraOff));
  }
  const check = (on: boolean) => {
    input.checked = on;
    draw();
  };

  async function show() {
    note.textContent = "";
    const mine = showCameraBubble(document.body, at, undefined, () => {
      if (bubble === mine) bubble = null;
      check(bubble !== null);
    });
    bubble = mine;
    check(mine !== null);
    if (await mine?.ready !== "refused") return;
    // Its message would be in the video: the bar says it instead.
    mine?.close();
    note.textContent = CAMERA_DENIED;
  }

  return {
    toggle,
    press,
    note,
    ready: show(),
    async follow(from) {
      let asked = 0;
      const find = async () => {
        const mine = ++asked;
        const now = await pageAt();
        if (closed || mine !== asked) return;
        if (!now) {
          // The outline stays hidden until its place is known, so ask again.
          setTimeout(() => { if (!closed && mine === asked) void find(); }, RETRY_MS);
          return;
        }
        at = { ...area, left: area.left + from.x - now.x, top: area.top + from.y - now.y };
        bubble?.place(at);
        outline.place(at);
      };
      const moved = () => {
        outline.moving();
        return find();
      };
      // A resize from the top or left edge moves the page too, with no move event.
      window.addEventListener("resize", moved);
      let off = () => {};
      unlisten = () => {
        window.removeEventListener("resize", moved);
        off();
      };
      try {
        off = await getCurrentWindow().onMoved(moved);
        if (closed) off();
        // It may have moved while the recording started.
        else await find();
      } catch {
        /* without move events the bubble stays where it is in the window */
      }
    },
    lock() {
      input.disabled = press.disabled = true;
    },
    close() {
      closed = true;
      unlisten();
      bubble?.close();
      input.disabled = press.disabled = true;
    },
  };
}
