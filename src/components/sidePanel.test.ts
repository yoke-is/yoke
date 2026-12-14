// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clampPanelWidth, resetSidePanels, sidePanel } from "./sidePanel";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
  resetSidePanels();
});
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

function mount(onClose = vi.fn()) {
  const host = document.createElement("div");
  host.getBoundingClientRect = () => ({ width: 1200 }) as DOMRect;
  const panel = sidePanel({ name: "test", label: "Test panel", kicker: "Group", title: "Preferences", onClose }, document.createTextNode("body"));
  panel.getBoundingClientRect = () => ({ width: Number.parseFloat(panel.style.getPropertyValue("--side-panel-w")) || 500 }) as DOMRect;
  host.append(panel);
  document.body.append(host);
  return { panel, onClose, edge: panel.querySelector<HTMLElement>(".side-panel-resize")! };
}
const escape = (target: EventTarget = document) => {
  const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
};

it("closes with the X at the top right and with Escape", () => {
  const { panel, onClose } = mount();
  expect(panel.querySelector(".side-panel-head h3")?.textContent).toBe("Preferences");
  panel.querySelector<HTMLButtonElement>('[aria-label="Close Test panel"]')!.click();
  expect(onClose).toHaveBeenCalledOnce();
  expect(escape().defaultPrevented).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(2);
});

it("leaves Escape to a field outside the panel and to a handler that already used it", () => {
  const { onClose } = mount();
  const field = document.createElement("textarea");
  document.body.append(field);
  escape(field);
  const used = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  used.preventDefault();
  document.dispatchEvent(used);
  expect(onClose).not.toHaveBeenCalled();
});

it("resizes from its inner edge by dragging and with the arrow keys, and remembers the width", () => {
  const { panel, edge } = mount();
  edge.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 700, bubbles: true }));
  window.dispatchEvent(new PointerEvent("pointermove", { clientX: 600 }));
  window.dispatchEvent(new PointerEvent("pointerup", {}));
  expect(panel.style.getPropertyValue("--side-panel-w")).toBe("600px");
  expect(edge.getAttribute("aria-valuenow")).toBe("600");
  expect(document.body.classList.contains("resizing")).toBe(false);
  edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(panel.style.getPropertyValue("--side-panel-w")).toBe("584px");
  expect(store.get("yoke.side-panel.test.main")).toBe("584");
  resetSidePanels();
  document.body.replaceChildren();
  expect(mount().panel.style.getPropertyValue("--side-panel-w")).toBe("584px");
});

it("keeps the width between its limits and leaves room beside it", () => {
  expect(clampPanelWidth(100, 1200)).toBe(280);
  expect(clampPanelWidth(2000, 1200)).toBe(900);
  expect(clampPanelWidth(2000, 600)).toBe(540);
  expect(clampPanelWidth(400, 0)).toBe(400);
});
