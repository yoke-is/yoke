// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ state: { selected: "other", view: "chat", projects: [{ id: "room", name: "Proj" }] }, call: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn() }));
vi.mock("../app", () => app);
const front = vi.hoisted(() => ({ is: true }));
vi.mock("../attention", () => ({ inFront: () => front.is }));
const board = vi.hoisted(() => ({ landOn: vi.fn(), forgetLeftCard: vi.fn(), openBead: vi.fn(), boardTask: vi.fn(() => null) }));
vi.mock("../board", () => board);

const consulted = { at: 7, id: "yoke-ab1", title: "Ship it", list: "consulted" as const, by: "Dan", to: ["sam"] };
const informed = { at: 8, id: "yoke-ep2", title: "Launch", epic: true, list: "informed" as const, by: "Dan", to: ["sam"] };

beforeEach(() => {
  vi.resetModules();
  for (const f of [app.call, app.select, app.setMode, app.setView, board.landOn, board.openBead]) f.mockReset();
  app.call.mockResolvedValue(null);
  front.is = true;
  document.body.replaceChildren();
});

const rows = () => [...document.querySelectorAll(".task-asks .task-ask")].map((r) => r.querySelector(".task-ask-text")!.textContent);

it("says who is consulting them, and keeping them informed, about which task, until they act", async () => {
  const { askAboutTask } = await import("./taskAsks");
  askAboutTask("room", [consulted]);
  askAboutTask("room", [informed]);
  expect(rows()).toEqual(["Dan is keeping you informed about epic-ep2 Launch", "Dan is consulting you about task-ab1 Ship it"]);
  expect(document.querySelector(".task-asks")!.getAttribute("aria-label")).toBe("Asked to take part");
  // In front, the card is the news: no banner.
  expect(app.call).not.toHaveBeenCalled();
  // Told again of the same (a Yoke restarted), it's listed once.
  askAboutTask("room", [consulted]);
  expect(rows()).toEqual(["Dan is consulting you about task-ab1 Ship it", "Dan is keeping you informed about epic-ep2 Launch"]);
  document.querySelector<HTMLButtonElement>(".task-ask-dismiss")!.click();
  expect(document.querySelector(".task-asks")).toBeNull();
});

it("Chat opens the task's card on its project's Board and takes it off the card", async () => {
  const { askAboutTask } = await import("./taskAsks");
  askAboutTask("room", [consulted, informed]);
  const chat = document.querySelector<HTMLButtonElement>('.task-ask-chat[aria-label="Chat about task-ab1 Ship it"]')!;
  chat.click();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
  expect(app.select).toHaveBeenCalledWith("room");
  expect(board.landOn).toHaveBeenCalledWith("yoke-ab1", false);
  expect(app.setView).toHaveBeenCalledWith("board");
  expect(rows()).toEqual(["Dan is keeping you informed about epic-ep2 Launch"]);
});

it("in the background, a banner for each says so and opens the task's chat", async () => {
  front.is = false;
  const { askAboutTask } = await import("./taskAsks");
  askAboutTask("room", [consulted]);
  expect(app.call).toHaveBeenCalledWith("notify", { thread: "room", title: "Dan is consulting you about task-ab1 Ship it · Proj", body: "Click to open its chat.", task: "yoke-ab1" });
  // The card waits for them too, for when they're back.
  expect(rows()).toEqual(["Dan is consulting you about task-ab1 Ship it"]);
});

it("Chat puts the cursor in the task's chat box once its card is open, unless they're typing elsewhere", async () => {
  const { chatAboutTask } = await import("./taskAsks");
  const drawer = Object.assign(document.createElement("div"), { className: "drawer" });
  drawer.innerHTML = '<div class="task-compose"><textarea class="vc-text"></textarea></div>';
  document.body.append(drawer);
  const box = drawer.querySelector("textarea")!;
  Object.assign(app.state, { selected: "room", view: "board" });
  board.boardTask.mockReturnValue("yoke-ab1" as never);
  chatAboutTask("room", "yoke-ab1");
  expect(board.forgetLeftCard).toHaveBeenCalledWith("room");
  expect(board.forgetLeftCard.mock.invocationCallOrder[0]).toBeLessThan(app.setMode.mock.invocationCallOrder.at(-1)!);
  expect(document.activeElement).toBe(box);
  box.blur();
  const other = document.createElement("input");
  document.body.append(other);
  other.focus();
  chatAboutTask("room", "yoke-ab1");
  expect(document.activeElement).toBe(other);
  Object.assign(app.state, { selected: "other", view: "chat" });
  board.boardTask.mockReturnValue(null as never);
});
