// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";

const panes = await import("./panes");
const saved = () => JSON.parse(localStorage.getItem("yoke.panes.main") ?? "null");

beforeEach(() => {
  localStorage.clear();
  panes.loadPanes();
  panes.setSideCollapsed(false);
  panes.setAgentsPanelCollapsed(false);
});

it("keeps the agents panel folded away for this window, beside the sidebar's own fold", () => {
  expect(panes.agentsPanelCollapsed()).toBe(false);
  panes.setAgentsPanelCollapsed(true);
  expect(saved()).toEqual({ side: 232, panel: 264, panelCollapsed: true });
  // A new window session reads it back.
  panes.loadPanes();
  expect(panes.agentsPanelCollapsed()).toBe(true);
  // Both folds are kept, and opening one leaves the other.
  panes.setSideCollapsed(true);
  expect(saved()).toEqual({ side: 232, panel: 264, collapsed: true, panelCollapsed: true });
  panes.setAgentsPanelCollapsed(false);
  expect(saved()).toEqual({ side: 232, panel: 264, collapsed: true });
  panes.loadPanes();
  expect([panes.sideCollapsed(), panes.agentsPanelCollapsed()]).toEqual([true, false]);
});

it("keeps the fold when the sidebar is resized while the panel is folded away", () => {
  panes.setAgentsPanelCollapsed(true);
  const handle = panes.paneHandle("side");
  document.body.append(handle);
  handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(saved()).toEqual({ side: 248, panel: 264, panelCollapsed: true });
  panes.loadPanes();
  expect(panes.agentsPanelCollapsed()).toBe(true);
  handle.remove();
});

it("reads a damaged or older entry as open", () => {
  localStorage.setItem("yoke.panes.main", JSON.stringify({ side: 240, panel: 300 }));
  panes.loadPanes();
  expect(panes.agentsPanelCollapsed()).toBe(false);
  localStorage.setItem("yoke.panes.main", JSON.stringify({ panelCollapsed: "yes" }));
  panes.loadPanes();
  expect(panes.agentsPanelCollapsed()).toBe(false);
});

it("narrows the sidebar for a side panel in a small window, and gives its width back after", () => {
  const sidebar = () => document.documentElement.style.getPropertyValue("--side-w");
  const was = window.innerWidth;
  try {
    window.innerWidth = 760;
    panes.showPanel(false, true);
    // 320px for the view and 280px for the panel stay.
    expect(sidebar()).toBe("160px");
    panes.showPanel(false);
    expect(sidebar()).toBe("232px");
    window.innerWidth = 1280;
    panes.showPanel(false, true);
    expect(sidebar()).toBe("232px");
    expect(saved()).toEqual({ side: 232, panel: 264 });
  } finally {
    window.innerWidth = was;
    panes.showPanel(true);
  }
});

it("keeps the sidebar's chosen width when a small window has no room to widen it beside a side panel", () => {
  const was = window.innerWidth;
  const handle = panes.paneHandle("side");
  document.body.append(handle);
  const press = (key: string) => handle.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  const sidebar = () => document.documentElement.style.getPropertyValue("--side-w");
  try {
    window.innerWidth = 800;
    panes.showPanel(false, true);
    expect(sidebar()).toBe("200px");
    press("ArrowRight");
    expect(sidebar()).toBe("200px");
    expect(saved()).toEqual({ side: 232, panel: 264 });
    // Narrower fits, so it is kept.
    press("ArrowLeft");
    expect(sidebar()).toBe("184px");
    expect(saved()).toEqual({ side: 184, panel: 264 });
  } finally {
    window.innerWidth = was;
    panes.showPanel(true);
    handle.remove();
  }
});
