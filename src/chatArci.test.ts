// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { projects: [{ id: "p", kitchen: { host: "local" } }], role: "host" } }));
vi.mock("./app", () => app);
const tellArci = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./arciTell", () => ({ tellArci }));

const { noteBeads } = await import("./chat");

const task = { id: "t-1", title: "A", description: "", status: "in_progress", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };

it("each new task list is compared with the last one, so the Accountable person can be told what changed", () => {
  const first = [task];
  noteBeads("p", first);
  expect(tellArci).not.toHaveBeenCalled();
  const second = [{ ...task, status: "closed" }];
  noteBeads("p", second);
  expect(tellArci).toHaveBeenCalledWith("p", first, second, expect.any(Function));
  noteBeads("p", second);
  expect(tellArci).toHaveBeenCalledTimes(1);
});
