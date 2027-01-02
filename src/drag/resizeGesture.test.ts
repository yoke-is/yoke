// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { loadPanes, paneHandle } from "../components/panes";
import { startsAsk } from "./selection";
import { registerTextSelection } from "./textSelection";

vi.mock("../app", () => ({ selectedProject: () => ({ id: "p", name: "Demo" }), state: { mode: { kind: "view" }, view: "chat" } }));
const ask = vi.fn();
vi.mock("./popover", () => ({ openPopover: (...args: unknown[]) => ask(...args) }));

it("leaves every resize handle and its children to resizing, even with Option held", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const { installDragToChat } = await import("./gesture");
  installDragToChat();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  loadPanes();
  const side = paneHandle("side"), panel = paneHandle("panel");
  const handles = [side, panel, ...["term-grip", "task-panel-resize", "custom"].map((name) => {
    const handle = document.createElement("div");
    handle.className = name;
    if (name === "task-panel-resize") handle.dataset.resizeHandle = "";
    if (name === "custom") handle.setAttribute("role", "separator");
    return handle;
  })];
  try {
    for (const handle of handles) {
      const child = document.createElement("span");
      handle.append(child);
      document.body.append(handle);
      // A nested text-selection source must not turn a resize into a copy popup either.
      registerTextSelection(handle, () => "terminal output");
      for (const altKey of [false, true]) {
        for (const type of ["pointerdown", "mousedown"]) child.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, altKey, clientX: 100, clientY: 100 }));
        window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, altKey, clientX: 130, clientY: 140 }));
        expect(document.querySelector(".yk-box"), `${handle.className}, Option=${altKey}`).toBeNull();
        for (const type of ["pointerup", "mouseup"]) child.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, altKey, clientX: 130, clientY: 140 }));
        await Promise.resolve();
        expect(document.querySelector(".yk-copy")).toBeNull();
        expect(ask).not.toHaveBeenCalled();
        expect(writeText).not.toHaveBeenCalled();
      }
    }
    expect(document.documentElement.style.getPropertyValue("--side-w")).toBe("292px");
    expect(document.documentElement.style.getPropertyValue("--panel-w")).toBe("204px");
  } finally {
    window.dispatchEvent(new MouseEvent("pointerup"));
    document.body.replaceChildren();
  }
});

it("a drag on a screen video's camera bubble, its bar or the line around its area takes no picture", async () => {
  const { installDragToChat } = await import("./gesture");
  const { showCameraBubble } = await import("../components/cameraBubble");
  const { recordingOutline } = await import("../components/recordingOutline");
  const { observeStop } = await import("../stopSignal");
  // The bubble shows only while Yoke isn't stopped.
  observeStop(false);
  installDragToChat();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  const area = { left: 100, top: 100, width: 400, height: 300 };
  const line = recordingOutline(area);
  const bubble = showCameraBubble(document.body, area, { getUserMedia: () => new Promise(() => {}) } as unknown as MediaDevices)!;
  const bar = document.createElement("div");
  bar.className = "screen-video-bar";
  const page = document.createElement("main");
  document.body.append(bar, page);
  vi.spyOn(document.querySelector(".recording-outline")!, "getBoundingClientRect").mockReturnValue({ left: 97, top: 97, right: 503, bottom: 403 } as DOMRect);
  const boxes = (target: Element, x: number, y: number, altKey = false) => {
    target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, altKey, clientX: x, clientY: y }));
    window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, altKey, clientX: x + 40, clientY: y - 40 }));
    const drawn = document.querySelectorAll(".yk-box").length;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    return drawn;
  };
  try {
    const handle = bubble.el.querySelector(".camera-bubble-resize")!;
    for (const alt of [false, true]) for (const on of [handle, bubble.el, bar]) expect(boxes(on, 250, 250, alt), `${on.className}, Option=${alt}`).toBe(0);
    // Each side of the line, and a corner.
    for (const [x, y] of [[98, 250], [502, 250], [300, 98], [300, 402], [502, 402]]) expect(boxes(page, x, y), `${x}, ${y}`).toBe(0);
    // The rest of the page still takes pictures while a video records, inside the area and out of it.
    for (const [x, y] of [[300, 250], [700, 250]]) expect(boxes(page, x, y), `${x}, ${y}`).toBeGreaterThan(0);
    line.close();
    expect(boxes(page, 98, 250)).toBeGreaterThan(0);
  } finally {
    bubble.close();
    line.close();
    document.body.replaceChildren();
  }
});

it.each(["class='pane-handle'", "class='term-grip'", "data-resize-handle", "role='separator'"])("never starts Ask from a resize handle or its child: %s", (attributes) => {
  const host = document.createElement("div");
  host.innerHTML = `<div ${attributes}><span>Grip</span></div>`;
  for (const target of [host.firstElementChild!, host.querySelector("span")!]) {
    for (const altKey of [false, true]) expect(startsAsk(target, altKey)).toBe(false);
  }
});
