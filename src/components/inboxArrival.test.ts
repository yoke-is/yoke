// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  state: { projects: [{ id: "a", name: "Yoke" }, { id: "b", name: "Atlas" }], mode: { kind: "inbox" } as { kind: string }, selected: "a" as string | null },
  inboxShown: () => app.state.mode.kind === "inbox",
  refreshProject: vi.fn(async () => {}),
  render: vi.fn(),
  setMode: vi.fn((mode: { kind: string }) => { app.state.mode = mode; }),
}));
vi.mock("../app", () => app);
import { arrivalBar, leaveInboxFor, onLeavingInbox } from "./inboxArrival";

/** One draw of the window, as main.ts asks. */
const draw = () => arrivalBar(app.state.projects.find((p) => p.id === app.state.selected) as never);
const land = (project: string) => {
  leaveInboxFor(project);
  app.state.mode = { kind: "view" };
  // Leaving the Inbox draws the old project before the new one is selected.
  draw();
  app.state.selected = project;
};
const press = (bar: HTMLElement | null, name: string) => [...bar!.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!.click();

beforeEach(() => {
  app.state.mode = { kind: "inbox" };
  app.state.selected = "a";
  draw();
  leaveInboxFor("a");
  document.body.innerHTML = '<div class="window"><main></main></div>';
  onLeavingInbox(() => () => {});
});

it("names the project an Inbox item took you to, and keeps naming it across draws", () => {
  land("b");
  expect(draw()?.querySelector("strong")?.textContent).toBe("Atlas");
  expect(draw()?.getAttribute("aria-label")).toBe("Now in Atlas");
});

it("says nothing when the item is in the project already open, or the project wasn't opened from the Inbox", () => {
  land("a");
  expect(draw()).toBeNull();
  app.state.mode = { kind: "view" };
  leaveInboxFor("b");
  app.state.selected = "b";
  expect(draw()).toBeNull();
});

it("goes once you leave the project, and doesn't come back with it", () => {
  land("b");
  expect(draw()).not.toBeNull();
  app.state.selected = "a";
  expect(draw()).toBeNull();
  app.state.selected = "b";
  expect(draw()).toBeNull();
});

it("closes", () => {
  land("b");
  press(draw(), "Close");
  expect(draw()).toBeNull();
});

it("Back to Inbox puts back the project, the Inbox's search and filter, and how far it was scrolled", () => {
  const restored = vi.fn();
  onLeavingInbox(() => restored);
  const main = document.querySelector("main")!;
  main.scrollTop = 340;
  land("b");
  const bar = draw();
  main.scrollTop = 0;
  press(bar, "Back to Inbox");
  expect([app.state.selected, app.state.mode.kind, main.scrollTop]).toEqual(["a", "inbox", 340]);
  expect(restored).toHaveBeenCalledTimes(1);
  expect(draw()).toBeNull();
});
