// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { loadPanes, paneHandle } from "../components/panes";
import { startsAsk } from "./selection";
import { registerTextSelection } from "./textSelection";

vi.mock("./sendToAgent", () => ({ selectionSender: vi.fn() }));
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

it.each(["class='pane-handle'", "class='term-grip'", "data-resize-handle", "role='separator'"])("never starts Ask from a resize handle or its child: %s", (attributes) => {
  const host = document.createElement("div");
  host.innerHTML = `<div ${attributes}><span>Grip</span></div>`;
  for (const target of [host.firstElementChild!, host.querySelector("span")!]) {
    for (const altKey of [false, true]) expect(startsAsk(target, altKey)).toBe(false);
  }
});
