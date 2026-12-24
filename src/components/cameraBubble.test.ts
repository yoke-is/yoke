// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeStop, stopped } from "../stopSignal";
import { cameraBubblePrefs, setCameraBubbleOn, showCameraBubble } from "./cameraBubble";

const AREA = { left: 0, top: 0, width: 800, height: 600 };

function camera() {
  const track = { stop: vi.fn() };
  const stream = Object.assign(Object.create(MediaStream.prototype), { getTracks: () => [track] }) as MediaStream;
  let answer!: (s: MediaStream) => void;
  let refuse!: (e: Error) => void;
  const getUserMedia = vi.fn(() => new Promise<MediaStream>((res, rej) => ((answer = res), (refuse = rej))));
  return { track, stream, media: { getUserMedia } as unknown as MediaDevices, getUserMedia, grant: () => answer(stream), deny: () => refuse(new Error("NotAllowedError")) };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

let host: HTMLElement;
beforeEach(() => {
  localStorage.clear();
  observeStop(false);
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => host.remove());

describe("camera bubble", () => {
  it("shows a 160 px bubble bottom-left of the area and asks for the camera alone", async () => {
    const c = camera();
    const b = showCameraBubble(host, AREA, c.media)!;
    expect(host.querySelector(".camera-bubble")).toBe(b.el);
    expect([b.el.style.left, b.el.style.top, b.el.style.width, b.el.style.height]).toEqual(["16px", "424px", "160px", "160px"]);
    expect(c.getUserMedia).toHaveBeenCalledWith({ video: { width: 640, height: 640, facingMode: "user" }, audio: false });
    c.grant();
    await flush();
    expect(b.el.querySelector("video")!.srcObject).toBe(c.stream);
  });

  it("isn't shown, and doesn't ask for the camera, when turned off or while everything is stopped", () => {
    const c = camera();
    setCameraBubbleOn(false);
    expect(showCameraBubble(host, AREA, c.media)).toBeNull();
    setCameraBubbleOn(true);
    stopped();
    expect(showCameraBubble(host, AREA, c.media)).toBeNull();
    expect(c.getUserMedia).not.toHaveBeenCalled();
  });

  it("Off turns the camera off, removes the bubble and stays off", async () => {
    const c = camera();
    const b = showCameraBubble(host, AREA, c.media)!;
    c.grant();
    await flush();
    (b.el.querySelector("button.camera-bubble-off") as HTMLButtonElement).click();
    expect(c.track.stop).toHaveBeenCalled();
    expect(host.querySelector(".camera-bubble")).toBeNull();
    expect(cameraBubblePrefs().on).toBe(false);
  });

  it("Off turns the camera off even when the choice can't be saved", async () => {
    const c = camera();
    const b = showCameraBubble(host, AREA, c.media)!;
    c.grant();
    await flush();
    const full = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    try {
      expect(() => setCameraBubbleOn(false)).toThrow("quota");
      expect(full).toHaveBeenCalledTimes(1);
    } finally {
      full.mockRestore();
    }
    expect(c.track.stop).toHaveBeenCalled();
    expect(host.querySelector(".camera-bubble")).toBeNull();
    expect(b.el.querySelector("video")!.srcObject).toBeNull();
  });

  it("Stop turns the camera off", async () => {
    const c = camera();
    showCameraBubble(host, AREA, c.media);
    c.grant();
    await flush();
    stopped();
    expect(c.track.stop).toHaveBeenCalled();
    expect(host.querySelector(".camera-bubble")).toBeNull();
  });

  for (const [what, end] of [
    ["closed", (b: { close(): void }) => b.close()],
    ["turned off", () => setCameraBubbleOn(false)],
    ["stopped", () => stopped()],
  ] as const) {
    it(`a camera granted after the bubble was ${what} doesn't stay on`, async () => {
      const c = camera();
      const b = showCameraBubble(host, AREA, c.media)!;
      end(b);
      c.grant();
      await flush();
      expect(c.track.stop).toHaveBeenCalled();
      expect(b.el.querySelector("video")!.srcObject).toBeNull();
    });
  }

  it("says how to allow the camera when macOS refuses it", async () => {
    const c = camera();
    const b = showCameraBubble(host, AREA, c.media)!;
    c.deny();
    await flush();
    expect(b.el.classList.contains("failed")).toBe(true);
    expect(b.el.textContent).toContain("Yoke couldn't use the camera. Allow it in System Settings → Privacy & Security → Camera.");
  });

  it("resizes with the arrow keys, keeps its bottom-left corner, and remembers the size", () => {
    const b = showCameraBubble(host, AREA, camera().media)!;
    const handle = b.el.querySelector("button.camera-bubble-resize") as HTMLButtonElement;
    for (let i = 0; i < 3; i++) handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp" }));
    expect([b.el.style.left, b.el.style.top, b.el.style.width]).toEqual(["16px", "376px", "208px"]);
    expect(cameraBubblePrefs().size).toBe(208);
    b.close();
    const again = showCameraBubble(host, AREA, camera().media)!;
    expect(again.el.style.width).toBe("208px");
  });

  it("resizes by dragging its handle, saving the size when the drag ends", () => {
    const b = showCameraBubble(host, AREA, camera().media)!;
    const handle = b.el.querySelector("button.camera-bubble-resize") as HTMLButtonElement;
    handle.dispatchEvent(new PointerEvent("pointerdown", { clientX: 100, clientY: 100, pointerId: 1 }));
    handle.dispatchEvent(new PointerEvent("pointermove", { clientX: 160, clientY: 100, pointerId: 1 }));
    expect(b.el.style.width).toBe("220px");
    expect(cameraBubblePrefs().size).toBe(160);
    handle.dispatchEvent(new PointerEvent("pointerup", { clientX: 160, clientY: 100, pointerId: 1 }));
    expect(cameraBubblePrefs().size).toBe(220);
  });

  it("moves to the bottom-left of a new area", () => {
    const b = showCameraBubble(host, AREA, camera().media)!;
    b.place({ left: 200, top: 100, width: 400, height: 300 });
    expect([b.el.style.left, b.el.style.top]).toEqual(["216px", "224px"]);
  });
});
