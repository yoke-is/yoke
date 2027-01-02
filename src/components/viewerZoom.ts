// Zoom and pan for the picture in the image viewer. Zoomed, the viewer fills the window and its
// controls lie over the picture, which moves and grows by a transform alone.
import { Minus, Plus } from "lucide";
import { h } from "../dom";
import { iconButton } from "./icons";
import "./viewerZoom.css";

/** The most a picture grows, from the size that fits the window. */
const MAX = 8;
/** What one press of + or − multiplies the size by. */
const STEP = 1.5;
/** What a click grows a picture to. */
const DOUBLE = 2;
/** The most one wheel event counts for, in px: a mouse's notch sends far more than a trackpad does. */
const NOTCH = 40;
/** How far a press moves, in px, before it is a drag and not a click. */
const SLOP = 3;

/** Safari's trackpad pinch; Chromium sends a wheel event with Ctrl held instead. */
interface GestureEvent extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

/** `before` runs as a zoom, a drag or a scroll starts, to close what is open under the picture: it takes room from it. True when something was. */
export function zoomable(img: HTMLImageElement, dialog: HTMLElement, scrim: HTMLElement, before: () => boolean) {
  let scale = 1;
  /** The middle of the zoomed picture, in the window. */
  let x = 0;
  let y = 0;
  let drag: { id: number; px: number; py: number; x: number; y: number; moved: boolean } | null = null;
  /** The press under way did something else, a drag or closing Share, so its click doesn't zoom. */
  let spent = false;

  const zoomOut = iconButton(Minus, "Zoom out", () => step(1 / STEP), "viewer-zoom-step");
  const zoomIn = iconButton(Plus, "Zoom in", () => step(STEP), "viewer-zoom-step");
  const bar = h("div", { class: "viewer-zoom", role: "group", "aria-label": "Zoom" }, zoomIn, zoomOut);

  /** Where a zoomed picture is looked at: between the viewer's name row and its actions. */
  const stage = () => {
    const all = dialog.getBoundingClientRect();
    const top = dialog.querySelector(".viewer-head")!.getBoundingClientRect().bottom;
    const below = img.nextElementSibling!.getBoundingClientRect();
    return { left: all.left, right: all.right, top, bottom: below.height && below.top > top ? below.top : all.bottom };
  };

  /** `at`, moved so a picture larger than the stage covers it, and a smaller one is in its middle. */
  const within = (at: number, size: number, from: number, to: number) => {
    const spare = (size - (to - from)) / 2;
    const middle = (from + to) / 2;
    return spare <= 0 ? middle : Math.min(middle + spare, Math.max(middle - spare, at));
  };

  function draw() {
    const zoomed = scale > 1;
    dialog.classList.toggle("zoomed", zoomed);
    zoomOut.setAttribute("aria-disabled", String(!zoomed));
    zoomIn.setAttribute("aria-disabled", String(scale >= MAX));
    if (!zoomed) {
      img.style.transform = "";
      return;
    }
    const s = stage();
    const origin = dialog.getBoundingClientRect();
    const width = img.offsetWidth * scale;
    const height = img.offsetHeight * scale;
    x = within(x, width, s.left, s.right);
    y = within(y, height, s.top, s.bottom);
    img.style.transform = `translate(${x - width / 2 - origin.left}px, ${y - height / 2 - origin.top}px) scale(${scale})`;
  }

  /** Zoom to `to`, keeping what is under the point `px`, `py` there. */
  function zoom(to: number, px: number, py: number) {
    if (img.hidden || !img.offsetWidth) return;
    before();
    endDrag();
    const next = Math.min(MAX, to);
    const r = img.getBoundingClientRect();
    const by = next / scale;
    x = px + (r.left + r.width / 2 - px) * by;
    y = py + (r.top + r.height / 2 - py) * by;
    // Just over 1 is what multiplying back down leaves.
    scale = next < 1.01 ? 1 : next;
    draw();
  }

  /** A drag goes on from where it began, so one still held would undo a zoom. */
  function endDrag() {
    drag = null;
    dialog.classList.remove("panning");
  }

  function step(by: number) {
    before();
    const s = scale > 1 ? stage() : img.getBoundingClientRect();
    zoom(scale * by, (s.left + s.right) / 2, (s.top + s.bottom) / 2);
  }

  function reset() {
    // The viewer may have been taken off the page mid-drag, where the end of one never comes.
    endDrag();
    scale = 1;
    draw();
  }

  scrim.addEventListener("wheel", (e) => {
    if (img.hidden) return;
    const unit = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : 16;
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      zoom(scale * Math.exp(-Math.max(-NOTCH, Math.min(NOTCH, e.deltaY * unit)) / 100), e.clientX, e.clientY);
      return;
    }
    // Share's options scroll by themselves.
    if (scale <= 1 || (e.target instanceof Element && e.target.closest(".viewer-share-options"))) return;
    e.preventDefault();
    if (drag) return;
    before();
    x -= e.deltaX * unit;
    y -= e.deltaY * unit;
    draw();
  }, { passive: false });

  let pinchedFrom = 1;
  scrim.addEventListener("gesturestart", (e) => {
    if (img.hidden) return;
    e.preventDefault();
    pinchedFrom = scale;
  });
  scrim.addEventListener("gesturechange", (e) => {
    if (img.hidden) return;
    e.preventDefault();
    const g = e as GestureEvent;
    zoom(pinchedFrom * g.scale, g.clientX, g.clientY);
  });

  img.addEventListener("click", (e) => {
    // A double-click is one click here: its second would undo the first. That second one can also be
    // the end of a double-click on the small picture this opened from.
    if (spent || (e.detail && e.detail % 2 === 0) || before()) return;
    if (scale > 1) reset();
    else zoom(DOUBLE, e.clientX, e.clientY);
  });

  img.addEventListener("pointerdown", (e) => {
    if (drag) return;
    spent = false;
    if (scale <= 1 || e.button !== 0) return;
    spent = before();
    img.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, px: e.clientX, py: e.clientY, x, y, moved: false };
  });
  img.addEventListener("pointermove", (e) => {
    if (drag?.id !== e.pointerId || scale <= 1) return;
    const dx = e.clientX - drag.px;
    const dy = e.clientY - drag.py;
    if (!drag.moved && Math.hypot(dx, dy) < SLOP) return;
    drag.moved = spent = true;
    dialog.classList.add("panning");
    x = drag.x + dx;
    y = drag.y + dy;
    draw();
  });
  img.addEventListener("lostpointercapture", (e) => {
    if (drag?.id === e.pointerId) endDrag();
  });
  // The browser's own drag, of the picture as a file, would take the pointer.
  img.addEventListener("dragstart", (e) => { if (scale > 1) e.preventDefault(); });

  // The window changed size, or the viewer was taken off the page: put back, it starts at the full picture.
  if (typeof ResizeObserver !== "undefined") {
    const sizes = new ResizeObserver(() => {
      if (scale <= 1) return;
      if (img.isConnected) draw();
      else reset();
    });
    sizes.observe(img);
    sizes.observe(dialog);
  }

  draw();
  dialog.append(bar);
  return { buttons: [zoomIn, zoomOut], reset };
}
