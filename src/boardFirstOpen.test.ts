// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beads } from "./boardTestFixtures";

const project = { id: "first", name: "Project", folder: "/first", kitchen: { host: "local", name: "project" } };
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), state: { projects: [] as unknown[], role: "host", mode: { kind: "view" }, view: "chat", status: new Map(), beads: new Map() } }));
vi.mock("./app", () => app);
const task = (id: string, title: string) => ({ ...beads[0], id, title });

/** A `call` whose beads_list never answers: the Board's own read is still with bd. */
const waiting = vi.fn((cmd: string) => (cmd === "beads_list" ? new Promise(() => {}) : Promise.resolve(null)));

beforeEach(() => {
  vi.resetModules();
  app.state.projects = [project];
  app.state.role = "host";
});
afterEach(async () => (await import("./board")).stopBoard());

it("the first Board open shows the list the chat already read, marked as updating", async () => {
  const { loadBeadIds } = await import("./chat");
  const { boardView } = await import("./board");
  app.call.mockResolvedValue([task("demo-1", "Read by the chat")]);
  await loadBeadIds(project.id);
  const el = boardView(project as never, waiting as never);
  expect(el.textContent).not.toContain("Loading tasks…");
  expect(el.textContent).toContain("Read by the chat");
  expect(el.querySelector(".board-updating")?.textContent).toBe("Updating…");
});

it("a guest's read, or one that failed, isn't offered to the Board", async () => {
  const { loadBeadIds } = await import("./chat");
  const { boardView, stopBoard } = await import("./board");
  app.state.role = "guest";
  app.call.mockResolvedValue([task("demo-1", "Host's task")]);
  await loadBeadIds(project.id);
  expect(boardView(project as never, waiting as never).textContent).toContain("Loading tasks…");
  stopBoard();
  app.state.role = "host";
  await loadBeadIds(project.id);
  app.call.mockRejectedValue({ kind: "failed", message: "bd list: locked" });
  await loadBeadIds(project.id);
  expect(boardView(project as never, waiting as never).textContent).toContain("Loading tasks…");
});

it("a chat read that timed out keeps the list it last read for the Board", async () => {
  const { loadBeadIds } = await import("./chat");
  const { boardView } = await import("./board");
  app.call.mockResolvedValue([task("demo-1", "Read before bd slowed")]);
  await loadBeadIds(project.id);
  app.call.mockRejectedValue({ kind: "timeout", message: "timed out: /opt/homebrew/bin/bd: timed out after 120s" });
  await loadBeadIds(project.id);
  const el = boardView(project as never, waiting as never);
  expect(el.textContent).toContain("Read before bd slowed");
  expect(el.textContent).not.toContain("Loading tasks…");
});
