// The line around the area a screen video records. It is drawn in Yoke's own page, which is
// recorded, so it sits just outside the area: on screen, and not in the video.
import { h } from "../dom";
import { onStop } from "../stopSignal";
import type { Area } from "./cameraBubbleLogic";
import "./recordingOutline.css";

/** How far outside the area the line reaches: 2 px of line and 1 px clear of the area, as an area
 *  can start partway through a pixel. */
export const OUTLINE_PX = 3;

/** The line comes back this long after the window last moved. */
const SETTLE_MS = 200;

interface Edges { left: number; top: number; right: number; bottom: number }

/** `rect` with room for the line inside a page `width` by `height`: a line past the window's edge
 *  couldn't be seen, and one inside the area would be in the video. */
export function withRoom(rect: Edges, width: number, height: number): Edges {
  return {
    left: Math.max(rect.left, OUTLINE_PX),
    top: Math.max(rect.top, OUTLINE_PX),
    right: Math.min(rect.right, width - OUTLINE_PX),
    bottom: Math.min(rect.bottom, height - OUTLINE_PX),
  };
}

/** How near the line a press counts as on it. */
const NEAR_PX = 6;

/** Whether the point is on the line around the area being recorded. The line itself takes no presses. */
export function onRecordingLine(x: number, y: number): boolean {
  const line = document.querySelector(".recording-outline:not([hidden])")?.getBoundingClientRect();
  if (!line) return false;
  const within = (by: number) => x >= line.left - by && x <= line.right + by && y >= line.top - by && y <= line.bottom + by;
  return within(NEAR_PX) && !within(-NEAR_PX);
}

export interface RecordingOutline {
  /** The page may be moving on the screen, which would carry the line into the area: hide it. */
  moving(): void;
  /** The area is at `area` of the page now. */
  place(area: Area): void;
  close(): void;
}

export function recordingOutline(area: Area): RecordingOutline {
  const el = h("div", { class: "recording-outline", "aria-hidden": "true" });
  let settle: ReturnType<typeof setTimeout> | undefined;
  const draw = (at: Area) => {
    el.style.left = `${at.left - OUTLINE_PX}px`;
    el.style.top = `${at.top - OUTLINE_PX}px`;
    el.style.width = `${at.width + 2 * OUTLINE_PX}px`;
    el.style.height = `${at.height + 2 * OUTLINE_PX}px`;
  };
  draw(area);
  document.body.append(el);
  const close = () => {
    clearTimeout(settle);
    unStop();
    el.remove();
  };
  // A Stop of everything ends the recording at once, though its file may take a while to finish.
  const unStop = onStop(close);
  return {
    moving() {
      clearTimeout(settle);
      el.hidden = true;
    },
    place(at) {
      clearTimeout(settle);
      draw(at);
      if (el.hidden) settle = setTimeout(() => { el.hidden = false; }, SETTLE_MS);
    },
    close,
  };
}
