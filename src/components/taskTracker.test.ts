// @vitest-environment happy-dom
import { beforeAll, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", view: "board", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map([["p", true]]), rooms: new Map() } };
vi.mock("../app", () => app);

const project = (task_tracker?: string) => ({ id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, task_tracker });
beforeAll(async () => {
  await import("./chatView");
  await import("./boardView");
}, 30_000);

/** The text and buttons of the two places that name a project's task tracker. */
async function places(task_tracker?: string) {
  const p = project(task_tracker);
  app.state.projects = [p];
  const board = (await import("./boardView")).boardView(p as never).querySelector(".board-tracker")!;
  const facts = (await import("./chatView")).chatView(p as never).querySelector(".project-facts")!;
  const tasks = [...facts.querySelectorAll("dt")].find((dt) => dt.textContent === "Tasks")!.nextElementSibling!;
  return [board, tasks].map((el) => ({ text: el.textContent!, buttons: [...el.querySelectorAll("button")].map((b) => b.textContent) }));
}

it("offers no way to connect Linear from the Board or Project details", async () => {
  for (const tracker of [undefined, "beads", "postgres"]) {
    for (const { text } of await places(tracker)) expect(text, tracker).not.toContain("Linear");
  }
});

it("keeps a Board already on Linear readable, synced and able to switch back", async () => {
  const [board, tasks] = await places("linear");
  expect(board.text).toContain("Tasks in Linear");
  expect(board.buttons).toEqual(["Manage Linear", "Linear sync"]);
  expect(tasks).toEqual({ text: "Linear · Manage Linear", buttons: ["Manage Linear"] });
});
