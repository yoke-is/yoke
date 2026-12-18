// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { boardView, stopBoard } from "./board";
import { placeInLine, workOrder, type Bead } from "./boardLogic";

const bead = (id: string, over: Partial<Bead> = {}): Bead => ({
  id, title: id, description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [],
  parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...over,
});

const epicA = bead("epic-a", { issue_type: "epic", rank: 1 });
const epicB = bead("epic-b", { issue_type: "epic", rank: 2 });
const tasks = [
  epicA,
  epicB,
  bead("p2-loose-old", { created_at: "2026-01-01T00:00:00Z" }),
  bead("p2-in-b", { parent: "epic-b", created_at: "2026-03-01T00:00:00Z" }),
  bead("p2-in-a-new", { parent: "epic-a", created_at: "2026-02-02T00:00:00Z" }),
  bead("p2-in-a-old", { parent: "epic-a", created_at: "2026-02-01T00:00:00Z" }),
  bead("p1-late", { priority: 1, created_at: "2026-06-01T00:00:00Z" }),
  bead("p2-undated", { parent: "epic-a" }),
  bead("taken", { priority: 0, assignee: "wren" }),
  bead("kept", { priority: 0, labels: ["needs-access"] }),
  bead("marked", { priority: 3, labels: ["blocked"] }),
];

it("numbers claimable tasks as the claim command orders them: priority, then epic order, then oldest", () => {
  const order = workOrder(tasks);
  expect([...order.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id)).toEqual([
    "p1-late",
    "p2-in-a-old",
    "p2-in-a-new",
    "p2-undated",
    "p2-in-b",
    "p2-loose-old",
    // bd ready ignores a blocked label, so the claim command still lines this one up.
    "marked",
  ]);
  // A task an agent already holds, or one kept from agents, has no place in the line.
  expect(order.has("taken")).toBe(false);
  expect(order.has("kept")).toBe(false);
  expect(order.has("epic-a")).toBe(false);
});

it("sorts by the same keys as the claim command's work order", () => {
  const rust = readFileSync("src-tauri/src/preamble.rs", "utf8");
  expect(rust).toContain(`sort_by(.metadata.rank // 1e9, .priority // 9, .created_at // "~")`);
  expect(rust).toContain(`sort_by(.priority // 9, ($at[.parent // ""] // 1e9), .created_at // "~")`);
});

it("says a place in line in words", () => {
  expect(placeInLine(1)).toBe("Next for an agent");
  expect([2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(placeInLine)).toEqual([
    "2nd in line for an agent", "3rd in line for an agent", "4th in line for an agent",
    "11th in line for an agent", "12th in line for an agent", "13th in line for an agent",
    "21st in line for an agent", "22nd in line for an agent", "23rd in line for an agent",
    "101st in line for an agent", "111th in line for an agent",
  ]);
});

afterEach(() => { stopBoard(); document.body.replaceChildren(); });

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const show = async (room: boolean) => {
  const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? tasks : null));
  const el = boardView(project as never, call as never, room);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-column="backlog"] .card')).not.toBeNull());
  return el;
};

it("shows a guest each claimable card's place in line, and how the line is ordered", async () => {
  const el = await show(true);
  const place = (id: string) => el.querySelector(`.card[data-bead="${id}"] .work-order`)?.textContent ?? null;
  expect(place("p1-late")).toBe("Next for an agent");
  expect(place("p2-in-b")).toBe("5th in line for an agent");
  expect(place("taken")).toBeNull();
  expect(place("kept")).toBeNull();
  // Its card sits in Blocked, so it says why rather than a place in line.
  expect(el.querySelector('.card[data-bead="marked"]')?.getAttribute("data-status")).toBe("blocked");
  expect(place("marked")).toBeNull();
  const note = el.querySelector('[data-column="backlog"] .lane-order-note')?.textContent ?? "";
  expect(note).toContain("share one line with the host's");
  expect(note).toContain("highest priority first, then by epic order, then the oldest");
});

it("leaves the host's board as it was", async () => {
  const el = await show(false);
  expect(el.querySelector(".work-order")).toBeNull();
  expect(el.querySelector(".lane-order-note")).toBeNull();
});
