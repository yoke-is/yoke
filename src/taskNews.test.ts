import { expect, it } from "vitest";
import type { Bead } from "./boardLogic";
import { addTaskNews, pruneTaskNews, readTaskNews, seenTaskNews } from "./taskNews";

const bead = (over: Partial<Bead>): Bead => ({ id: "t", title: "Ship it", description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: "u1", closed_at: null, created_by: "x", ...over });
const store = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

it("lists news newest first, a task's newer change replacing its older one, per project", () => {
  const s = store();
  addTaskNews("p", [{ change: { id: "a", title: "Sign the build", to: "blocked" }, why: "accountable" }], 1, s);
  addTaskNews("q", [{ change: { id: "a", title: "Other project", to: "done" }, why: "informed" }], 2, s);
  addTaskNews("p", [{ change: { id: "a", title: "Sign the build", to: "done" }, why: "accountable" }], 3, s);
  expect(readTaskNews(s).map((n) => [n.project, n.id, n.to, n.at])).toEqual([["p", "a", "done", 3], ["q", "a", "done", 2]]);
});

it("drops news that no longer holds, only in the project read", () => {
  const s = store();
  addTaskNews("p", [
    { change: { id: "done", title: "D", to: "done" }, why: "accountable" },
    { change: { id: "reopened", title: "R", to: "done" }, why: "accountable" },
    { change: { id: "gone", title: "G", to: "blocked" }, why: "informed" },
  ], 1, s);
  addTaskNews("q", [{ change: { id: "gone", title: "Q", to: "blocked" }, why: "informed" }], 1, s);
  expect(pruneTaskNews("p", [bead({ id: "done", status: "closed" }), bead({ id: "reopened" })], s)).toBe(true);
  expect(readTaskNews(s).map((n) => `${n.project}/${n.id}`).sort()).toEqual(["p/done", "q/gone"]);
  expect(pruneTaskNews("p", [bead({ id: "done", status: "closed" })], s)).toBe(false);
});

it("seen news leaves, one at a time or all at once; stored text in another shape reads as none", () => {
  const s = store();
  addTaskNews("p", [{ change: { id: "a", title: "A", to: "done" }, why: "accountable" }, { change: { id: "b", title: "B", to: "done" }, why: "accountable" }], 1, s);
  seenTaskNews([{ project: "p", id: "a" }], s);
  expect(readTaskNews(s).map((n) => n.id)).toEqual(["b"]);
  seenTaskNews(undefined, s);
  expect(readTaskNews(s)).toEqual([]);
  s.setItem("yoke.inbox.tasks", "{not json");
  expect(readTaskNews(s)).toEqual([]);
  s.setItem("yoke.inbox.tasks", JSON.stringify([{ project: "p", id: "a" }]));
  expect(readTaskNews(s)).toEqual([]);
});

it("keeps at most the newest 200", () => {
  const s = store();
  for (let i = 0; i < 205; i++) addTaskNews("p", [{ change: { id: `t${i}`, title: "T", to: "done" }, why: "informed" }], i, s);
  const list = readTaskNews(s);
  expect(list).toHaveLength(200);
  expect([list[0].id, list.at(-1)!.id]).toEqual(["t204", "t5"]);
});
