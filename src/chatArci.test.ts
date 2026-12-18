// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { projects: [{ id: "p", kitchen: { host: "local" } }], role: "host" } }));
vi.mock("./app", () => app);
const tellArci = vi.hoisted(() => vi.fn(async () => {}));
const noteTaskNews = vi.hoisted(() => vi.fn());
vi.mock("./arciTell", () => ({ tellArci, noteTaskNews }));

const { chat, noteBeads } = await import("./chat");

const task = { id: "t-1", title: "A", description: "", status: "in_progress", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };

it("each new task list is compared with the last one, so the Accountable person can be told what changed", () => {
  const first = [task];
  noteBeads("p", first);
  expect(tellArci).not.toHaveBeenCalled();
  // The first list after a launch still clears Inbox news that stopped holding meanwhile.
  expect(noteTaskNews).toHaveBeenCalledWith("p", first);
  const second = [{ ...task, status: "closed" }];
  noteBeads("p", second);
  expect(tellArci).toHaveBeenCalledWith("p", first, second, expect.any(Function));
  noteBeads("p", second);
  expect(tellArci).toHaveBeenCalledTimes(1);
});

it("the notifier looks up who wrote a message in that project's own thread", () => {
  chat.threads.set("q", [{ type: "sent", id: "01ANA", at: 1, text: "please", to: "q", label: "Concierge", author: { id: "a", name: "Ana", role: "guest" } }]);
  chat.threads.set("other", [{ type: "sent", id: "01BEN", at: 1, text: "hi", to: "other", label: "Concierge", author: { id: "b", name: "Ben", role: "guest" } }]);
  noteBeads("q", [task]);
  noteBeads("q", [{ ...task, status: "closed" }]);
  const lookup = (tellArci.mock.calls.at(-1) as unknown[])[3] as (id: string) => unknown;
  expect(lookup("01ANA")).toEqual({ id: "a", name: "Ana", host: false });
  expect(lookup("01BEN")).toBeNull();
  expect(lookup("01NONE")).toBeNull();
});

it("a task list whose read started before the newest one is ignored when it lands last", async () => {
  const { beadsRead } = await import("./beadsReads");
  const older = beadsRead();
  const newer = beadsRead();
  const blocked = [{ ...task, id: "t-9", status: "blocked" }];
  const stale = [{ ...task, id: "t-9", status: "in_progress" }];
  noteBeads("r", blocked, newer);
  tellArci.mockClear();
  noteTaskNews.mockClear();
  // The older read lands after the newer one: it neither prunes the Inbox nor tells of a change.
  expect(noteBeads("r", stale, older)).toBe(false);
  expect(noteTaskNews).not.toHaveBeenCalled();
  expect(tellArci).not.toHaveBeenCalled();
  // A read started after it is taken as before.
  const later = [{ ...task, id: "t-9", status: "closed" }];
  noteBeads("r", later, beadsRead());
  expect(noteTaskNews).toHaveBeenCalledWith("r", later);
  expect(tellArci).toHaveBeenCalledWith("r", blocked, later, expect.any(Function));
});
