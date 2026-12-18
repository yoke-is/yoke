// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VIEW_MIN, clampPanelWidth, closeSidePanel, resetSidePanels, sidePanel } from "./sidePanel";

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
it("closes with the X at the top right, and the newest panel closes on Escape's request", () => {
  const { panel, onClose } = mount();
  expect(panel.querySelector(".side-panel-head h3")?.textContent).toBe("Preferences");
  panel.querySelector<HTMLButtonElement>('[aria-label="Close Test panel"]')!.click();
  expect(onClose).toHaveBeenCalledOnce();
  expect(closeSidePanel()).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(2);
  document.body.replaceChildren();
  expect(closeSidePanel()).toBe(false);
});

it("leaves a newer panel under an inert ancestor open when Escape closes the visible panel", () => {
  const visible = mount();
  const covered = mount();
  covered.panel.parentElement!.setAttribute("inert", "");
  expect(closeSidePanel()).toBe(true);
  expect(visible.onClose).toHaveBeenCalledOnce();
  expect(covered.onClose).not.toHaveBeenCalled();
});

it("keeps resizing the panel on screen when a redraw replaces it mid-drag", () => {
  const { edge } = mount();
  edge.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 700, bubbles: true }));
  document.body.replaceChildren();
  const { panel: fresh } = mount();
  window.dispatchEvent(new PointerEvent("pointermove", { clientX: 600 }));
  window.dispatchEvent(new PointerEvent("pointerup", {}));
  expect(fresh.style.getPropertyValue("--side-panel-w")).toBe("600px");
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

it("keeps the width between its limits and leaves the view beside it its minimum", () => {
  expect(clampPanelWidth(100, 1200)).toBe(280);
  expect(clampPanelWidth(2000, 1400)).toBe(900);
  expect(clampPanelWidth(2000, 1000)).toBe(1000 - VIEW_MIN);
  // Too narrow for both: they split the space.
  expect(clampPanelWidth(2000, 500)).toBe(250);
  expect(clampPanelWidth(400, 0)).toBe(400);
});

it("measures against the view it sits beside, not the whole window with the sidebar", () => {
  // A 1000px window: a 232px sidebar, the main view, then the panel, as the chat log sits.
  const win = document.createElement("div");
  win.getBoundingClientRect = () => ({ width: 1000 }) as DOMRect;
  const sidebar = document.createElement("nav");
  sidebar.getBoundingClientRect = () => ({ width: 232 }) as DOMRect;
  const main = document.createElement("main");
  const panel = sidePanel({ name: "log", label: "Log", title: "Log", onClose: vi.fn() });
  const panelWidth = () => Number.parseFloat(panel.style.getPropertyValue("--side-panel-w")) || 420;
  panel.getBoundingClientRect = () => ({ width: panelWidth() }) as DOMRect;
  main.getBoundingClientRect = () => ({ width: 1000 - 232 - panelWidth() }) as DOMRect;
  win.append(sidebar, main, panel);
  document.body.append(win);
  const edge = panel.querySelector<HTMLElement>(".side-panel-resize")!;
  edge.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 600, bubbles: true }));
  window.dispatchEvent(new PointerEvent("pointermove", { clientX: 100 }));
  window.dispatchEvent(new PointerEvent("pointerup", {}));
  expect(panel.style.getPropertyValue("--side-panel-w")).toBe(`${768 - VIEW_MIN}px`);
  expect(1000 - 232 - panelWidth()).toBe(VIEW_MIN);
});

it("tells a screen reader the widest the edge can go beside this view, not the absolute limit", async () => {
  const win = document.createElement("div");
  const main = document.createElement("main");
  const panel = sidePanel({ name: "range", label: "Range", title: "Range", onClose: vi.fn() });
  const edge = panel.querySelector<HTMLElement>(".side-panel-resize")!;
  panel.getBoundingClientRect = () => ({ width: 420 }) as DOMRect;
  main.getBoundingClientRect = () => ({ width: 348 }) as DOMRect;
  win.append(main, panel);
  document.body.append(win);
  await new Promise((r) => requestAnimationFrame(r));
  expect(edge.getAttribute("aria-valuemax")).toBe(String(768 - VIEW_MIN));
  // Its saved width is wider than the cap; the stylesheet draws it at the cap, and so says the edge.
  panel.getBoundingClientRect = () => ({ width: 448 }) as DOMRect;
  main.getBoundingClientRect = () => ({ width: 320 }) as DOMRect;
  edge.dispatchEvent(new FocusEvent("focus"));
  expect(edge.getAttribute("aria-valuenow")).toBe("448");
  panel.getBoundingClientRect = () => ({ width: 420 }) as DOMRect;
  main.getBoundingClientRect = () => ({ width: 348 }) as DOMRect;
  // The window grows: the range follows when the edge is reached again.
  main.getBoundingClientRect = () => ({ width: 1100 }) as DOMRect;
  edge.dispatchEvent(new FocusEvent("focus"));
  expect(edge.getAttribute("aria-valuemax")).toBe("900");
  // So narrow that both split the space: the minimum can't exceed the maximum.
  main.getBoundingClientRect = () => ({ width: 80 }) as DOMRect;
  edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  expect(edge.getAttribute("aria-valuemax")).toBe("250");
  expect(edge.getAttribute("aria-valuemin")).toBe("250");
});

it("caps a saved width in the stylesheets with the same minimum for the view beside it", () => {
  const css = (name: string) => readFileSync(`${__dirname}/../${name}`, "utf8");
  expect(css("styles.css")).toContain(`.window > .side-panel { max-width: max(calc((100vw - var(--side-w, 232px)) / 2), calc(100vw - var(--side-w, 232px) - ${VIEW_MIN}px)); }`);
  expect(css("memory.css")).toContain(`max-width: max(50%, calc(100% - ${VIEW_MIN}px));`);
});
