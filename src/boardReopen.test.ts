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
  again.give([task("demo-1", "New title")]);
  await vi.waitFor(() => expect(el.textContent).toContain("New title"));
  expect(el.textContent).not.toContain("Old title");
});

it("another project's Board still waits for its own list", async () => {
  const first = slow();
  boardView(project as never, first.call as never);
  first.give([task("demo-1", "Reopen's task")]);
  await vi.waitFor(() => expect(first.call).toHaveBeenCalled());
  stopBoard();
  const el = boardView(other as never, slow().call as never);
  expect(el.textContent).toContain("Loading tasks…");
  expect(el.textContent).not.toContain("Reopen's task");
});
