// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { h } from "../dom";
import { zoomable } from "./viewerZoom";

/** A 400×300 picture that fills a viewer of its size, which zoomed is 1600×1200. */
function open() {
  const img = h("img", {}) as HTMLImageElement;
  const share = h("div", { class: "viewer-share-options" });
  const dialog = h("div", { class: "image-dialog" }, h("div", { class: "viewer-head" }), img, h("div", {}), share);
  const scrim = h("div", { class: "image-scrim" }, dialog);
  document.body.replaceChildren(scrim);
  Object.defineProperties(img, { offsetWidth: { value: 400 }, offsetHeight: { value: 300 } });
  img.setPointerCapture = () => {};
  dialog.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  img.getBoundingClientRect = () => {
    const [, x, y, s] = /translate\((.+)px, (.+)px\) scale\((.+)\)/.exec(img.style.transform)?.map(Number) ?? [0, 0, 0, 1];
    return new DOMRect(x, y, 400 * s, 300 * s);
  };
  const before = vi.fn();
  const { reset } = zoomable(img, dialog, scrim, before);
  const at = () => { const r = img.getBoundingClientRect(); return [r.x, r.y, r.width]; };
  const wheel = (init: WheelEventInit, on: Element = img) => {
    // happy-dom's wheel event leaves out what it has as a mouse event.
    const e = Object.assign(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init }), { clientX: 200, clientY: 150, metaKey: !!init.metaKey });
    on.dispatchEvent(e);
    return e.defaultPrevented;
  };
  const pointer = (type: string, clientX: number, clientY: number) => img.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX, clientY }));
  /** Zoom to 4 times, in the middle. */
  const zoomIn = () => { wheel({ deltaY: -40, metaKey: true }); wheel({ deltaY: -40, metaKey: true }); wheel({ deltaY: -40, metaKey: true }); wheel({ deltaY: -18.63, metaKey: true }); before.mockClear(); };
  return { dialog, share, before, reset, at, wheel, pointer, zoomIn };
}
const near = (got: number[], want: number[]) => got.forEach((v, i) => expect(v).toBeCloseTo(want[i], 0));

describe("a zoomed picture", () => {
  afterEach(() => document.body.replaceChildren());

  it("moves with a two-finger scroll, as far as its edges, and keeps its size", () => {
    const v = open();
    v.zoomIn();
    near(v.at(), [-600, -450, 1600]);
    expect(v.wheel({ deltaX: 30, deltaY: 20 })).toBe(true);
    near(v.at(), [-630, -470, 1600]);
    expect(v.before).toHaveBeenCalled();
    v.wheel({ deltaX: -9000, deltaY: -9000 });
    near(v.at(), [0, 0, 1600]);
  });

  it("leaves a scroll alone when it shows whole, and over Share's options", () => {
    const v = open();
    expect(v.wheel({ deltaX: 30, deltaY: 20 })).toBe(false);
    near(v.at(), [0, 0, 400]);
    v.zoomIn();
    expect(v.wheel({ deltaY: 20 }, v.share)).toBe(false);
    near(v.at(), [-600, -450, 1600]);
  });

  it("goes by the drag alone while one is held, and is marked as dragged only until it ends", () => {
    const v = open();
    v.zoomIn();
    v.pointer("pointerdown", 200, 150);
    expect(v.dialog.classList.contains("panning")).toBe(false);
    v.pointer("pointermove", 220, 160);
    expect(v.dialog.classList.contains("panning")).toBe(true);
    expect(v.wheel({ deltaY: 20 })).toBe(true);
    near(v.at(), [-580, -440, 1600]);
    v.pointer("pointermove", 230, 170);
    near(v.at(), [-570, -430, 1600]);
    v.pointer("lostpointercapture", 230, 170);
    expect(v.dialog.classList.contains("panning")).toBe(false);
  });

  it("is dragged no more once it shows whole again, though the drag never ended", () => {
    const v = open();
    v.zoomIn();
    v.pointer("pointerdown", 200, 150);
    v.pointer("pointermove", 220, 160);
    v.reset();
    expect(v.dialog.classList.contains("panning")).toBe(false);
    near(v.at(), [0, 0, 400]);
  });
});
