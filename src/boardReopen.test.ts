// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, stopBoard } from "./board";
import { beads } from "./boardTestFixtures";

const project = { id: "reopen", name: "Project", folder: "/reopen", kitchen: { host: "local", name: "project" } };
const other = { ...project, id: "other", folder: "/other" };
const task = (id: string, title: string) => ({ ...beads[0], id, title });
afterEach(() => stopBoard());

/** A `call` whose beads_list answers only when `give` is called. */
function slow() {
  const gives: ((list: unknown) => void)[] = [];
  const call = vi.fn((cmd: string) => (cmd === "beads_list" ? new Promise((r) => gives.push(r)) : Promise.resolve(null)));
  return { call, give: (list: unknown) => gives.shift()!(list) };
}

it("reopening a project's Board shows its last list at once, then the fresh one when bd answers", async () => {
  const first = slow();
  let el = boardView(project as never, first.call as never);
  expect(el.textContent).toContain("Loading tasks…");
  first.give([task("demo-1", "Old title")]);
  await vi.waitFor(() => expect(el.textContent).toContain("Old title"));
  stopBoard();

  const again = slow();
  el = boardView(project as never, again.call as never);
  expect(el.textContent).not.toContain("Loading tasks…");
  expect(el.textContent).toContain("Old title");
  // Marked as not yet confirmed until bd answers.
  expect(el.querySelector(".board-updating")?.textContent).toBe("Updating…");
  again.give([task("demo-1", "New title")]);
  await vi.waitFor(() => expect(el.textContent).toContain("New title"));
  expect(el.textContent).not.toContain("Old title");
  expect(el.querySelector(".board-updating")).toBeNull();
});

it("an unchanged list still clears the Updating… line", async () => {
  const first = slow();
  let el = boardView(project as never, first.call as never);
  first.give([task("demo-1", "Same")]);
  await vi.waitFor(() => expect(el.textContent).toContain("Same"));
  stopBoard();
  const again = slow();
  el = boardView(project as never, again.call as never);
  expect(el.querySelector(".board-updating")).not.toBeNull();
  again.give([task("demo-1", "Same")]);
  await vi.waitFor(() => expect(el.querySelector(".board-updating")).toBeNull());
});

it("a failed poll keeps the last list on screen with a line saying so, and the next open still shows it", async () => {
  const first = slow();
  const shown = boardView(project as never, first.call as never);
  first.give([task("demo-1", "Before the failure")]);
  await vi.waitFor(() => expect(shown.textContent).toContain("Before the failure"));
  stopBoard();
  const failing = vi.fn(async (cmd: string) => (cmd === "beads_list" ? Promise.reject({ kind: "timeout", message: "timed out: bd: timed out after 180s" }) : null));
  let el = boardView(project as never, failing as never);
  await vi.waitFor(() => expect(el.querySelector(".board-problem")?.textContent).toBe("Couldn't refresh the tasks just now. These are the last ones read; trying again."));
  expect(el.textContent).toContain("Before the failure");
  expect(el.textContent).not.toContain("Can't reach");
  stopBoard();
  el = boardView(project as never, slow().call as never);
  expect(el.textContent).toContain("Before the failure");
});

it("a failure the next read won't fix replaces the cards with why, and isn't kept for the next open", async () => {
  const first = slow();
  const shown = boardView(project as never, first.call as never);
  first.give([task("demo-1", "Before the failure")]);
  await vi.waitFor(() => expect(shown.textContent).toContain("Before the failure"));
  stopBoard();
  const failing = vi.fn(async (cmd: string) => (cmd === "beads_list" ? Promise.reject({ kind: "failed", message: "bd list: locked out" }) : null));
  let el = boardView(project as never, failing as never);
  await vi.waitFor(() => expect(el.textContent).toContain("bd list: locked out"));
  expect(el.textContent).not.toContain("Before the failure");
  stopBoard();
  el = boardView(project as never, slow().call as never);
  expect(el.textContent).toContain("Loading tasks…");
});

it("a first read that fails, with nothing to show yet, still says why", async () => {
  const failing = vi.fn(async (cmd: string) => (cmd === "beads_list" ? Promise.reject({ kind: "failed", message: "bd list: locked" }) : null));
  const el = boardView(other as never, failing as never);
  await vi.waitFor(() => expect(el.textContent).toContain("bd list: locked"));
});

it.each([
  ["another project", other],
  ["the same project in another folder", { ...project, folder: "/moved" }],
])("%s's Board still waits for its own list", async (_name, next) => {
  const first = slow();
  const shown = boardView(project as never, first.call as never);
  first.give([task("demo-1", "Reopen's task")]);
  await vi.waitFor(() => expect(shown.textContent).toContain("Reopen's task"));
  stopBoard();
  const el = boardView(next as never, slow().call as never);
  expect(el.textContent).toContain("Loading tasks…");
  expect(el.textContent).not.toContain("Reopen's task");
});

it("a guest's room board neither keeps nor reuses a list", async () => {
  const room = { ...project, id: "room", folder: "" };
  const first = slow();
  const shown = boardView(room as never, first.call as never, true);
  first.give([task("demo-1", "Host's task")]);
  await vi.waitFor(() => expect(shown.textContent).toContain("Host's task"));
  stopBoard();
  const el = boardView(room as never, slow().call as never, true);
  expect(el.textContent).toContain("Loading tasks…");
});
