// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ state: { selected: "q" }, select: vi.fn(), setMode: vi.fn(), setView: vi.fn() }));
vi.mock("../app", () => app);
const setOpen = vi.hoisted(() => vi.fn());
vi.mock("../agentOpen", () => ({ setOpen }));

const { openAgent } = await import("./directoryOpen");
const panes = await import("./panes");
const { openThread, setThread, setThreadLeft } = await import("../threadOpen");

it("opens the agents panel folded away, since the agent's row is in it", () => {
  localStorage.clear();
  panes.loadPanes();
  panes.setAgentsPanelCollapsed(true);
  setThread("p", "m1");
  setThreadLeft(true);
  openAgent("p", "lark");
  // The chat it goes to isn't covered by a thread left open there.
  expect(openThread("p")).toBeFalsy();
  expect(setOpen).toHaveBeenCalledWith("p", "lark", true);
  expect([app.select.mock.calls, app.setView.mock.calls]).toEqual([[["p"]], [["chat"]]]);
  expect(panes.agentsPanelCollapsed()).toBe(false);
  // And the window keeps it open.
  panes.loadPanes();
  expect(panes.agentsPanelCollapsed()).toBe(false);
});
