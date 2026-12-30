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

/** A box between two edges, as a panel and the view beside it report theirs. */
const box = (left: number, right: number) => ({ left, right, width: right - left }) as DOMRect;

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
  // One picked in a large window comes back as wide.
  store.set("yoke.side-panel.test.main", "2264");
  resetSidePanels();
  document.body.replaceChildren();
  expect(mount().panel.style.getPropertyValue("--side-panel-w")).toBe("2264px");
});

it("starts from the width on screen when this window draws less than the picked one", () => {
  store.set("yoke.side-panel.test.main", "2264");
  const { panel, edge } = mount();
  panel.getBoundingClientRect = () => box(216, 1200);
  edge.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 216, bubbles: true }));
  window.dispatchEvent(new PointerEvent("pointermove", { clientX: 236 }));
  window.dispatchEvent(new PointerEvent("pointerup", {}));
  expect(panel.style.getPropertyValue("--side-panel-w")).toBe("964px");
  edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(panel.style.getPropertyValue("--side-panel-w")).toBe("968px");
});

it("keeps the width between its limits and leaves the view beside it its minimum", () => {
  expect(clampPanelWidth(100, 1200)).toBe(280);
  expect(clampPanelWidth(3000, 2328)).toBe(2264);
  expect(clampPanelWidth(2000, 1000)).toBe(936);
  // Too narrow for both: they split the space.
  expect(clampPanelWidth(2000, 100)).toBe(50);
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
  panel.getBoundingClientRect = () => box(1000 - panelWidth(), 1000);
  // The view keeps 320px and the panel lies over the rest of it.
  main.getBoundingClientRect = () => box(232, Math.max(552, 1000 - panelWidth()));
  // An open thread has the agents panel between it and the chat.
  const agents = document.createElement("aside");
  agents.getBoundingClientRect = () => box(736, 1000);
  win.append(sidebar, main, agents, panel);
  document.body.append(win);
  const edge = panel.querySelector<HTMLElement>(".side-panel-resize")!;
  edge.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 600, bubbles: true }));
  window.dispatchEvent(new PointerEvent("pointermove", { clientX: 100 }));
  window.dispatchEvent(new PointerEvent("pointermove", { clientX: 0 }));
  window.dispatchEvent(new PointerEvent("pointerup", {}));
  expect(panel.style.getPropertyValue("--side-panel-w")).toBe("704px");
});

it("tells a screen reader the widest the edge can go beside this view, not the absolute limit", async () => {
  const win = document.createElement("div");
  const main = document.createElement("main");
  const panel = sidePanel({ name: "range", label: "Range", title: "Range", onClose: vi.fn() });
  const edge = panel.querySelector<HTMLElement>(".side-panel-resize")!;
  main.getBoundingClientRect = () => box(232, 580);
  panel.getBoundingClientRect = () => box(580, 1000);
  win.append(main, panel);
  document.body.append(win);
  await new Promise((r) => requestAnimationFrame(r));
  expect(edge.getAttribute("aria-valuemax")).toBe("704");
  // Its saved width is wider than the cap; the stylesheet draws it at the cap, and so says the edge.
  panel.getBoundingClientRect = () => box(296, 1000);
  main.getBoundingClientRect = () => box(232, 552);
  edge.dispatchEvent(new FocusEvent("focus"));
  expect(edge.getAttribute("aria-valuenow")).toBe("704");
  // The window grows: the range follows when the edge is reached again.
  main.getBoundingClientRect = () => box(232, 2140);
  panel.getBoundingClientRect = () => box(2140, 2560);
  edge.dispatchEvent(new FocusEvent("focus"));
  expect(edge.getAttribute("aria-valuemax")).toBe("2264");
  // So narrow that both split the space: the minimum can't exceed the maximum.
  main.getBoundingClientRect = () => box(0, 50);
  panel.getBoundingClientRect = () => box(50, 100);
  edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  expect(edge.getAttribute("aria-valuemax")).toBe("50");
  expect(edge.getAttribute("aria-valuemin")).toBe("50");
});

it("caps a saved width in the stylesheets with the same minimum for the view beside it", () => {
  const css = (name: string) => readFileSync(`${__dirname}/../${name}`, "utf8");
  expect(css("styles.css")).toContain(`.side-panel.thread-panel { max-width: max(calc((100vw - var(--side-w, 232px)) / 2), calc(100vw - var(--side-w, 232px) - ${VIEW_MIN}px));`);
  expect(css("memory.css")).toContain(`max-width: max(50%, calc(100% - ${VIEW_MIN}px));`);
});
