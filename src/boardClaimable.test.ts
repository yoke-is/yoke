// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, stopBoard } from "./board";
import { buildBoard, claimableNow, type Bead } from "./boardLogic";

const bead = (id: string, over: Partial<Bead> = {}): Bead => ({
  id, title: id, description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [],
  parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...over,
});
const tasks = [
  bead("free"),
  bead("also-free", { labels: ["risk:low", "size:S"] }),
  bead("claimed", { assignee: "wren" }),
  bead("held", { status: "in_progress" }),
  bead("very-high", { labels: ["risk:very-high"] }),
  bead("retro", { labels: ["retro"] }),
  bead("access", { labels: ["needs-access"] }),
  bead("needs-you", { labels: ["needs-you"] }),
  bead("blocked", { status: "blocked" }),
  bead("waits", { dependencies: [{ issue_id: "waits", depends_on_id: "free", type: "blocks" }] as never }),
  bead("epic", { issue_type: "epic" }),
];
const byId = new Map(tasks.map((b) => [b.id, b]));

it("counts only what the claim command may take: open, unheld, unblocked tasks without a hold label", () => {
  const backlog = buildBoard(tasks, null).columns.backlog.map((b) => b.id);
  // Backlog still holds the claimed, held, very-high, retro and needs-access tasks...
  expect(backlog).toEqual(expect.arrayContaining(["free", "also-free", "claimed", "held", "very-high", "retro", "access"]));
  // ...while needs-you, blocked and waiting tasks sit in Blocked, and the epic in neither.
  expect(backlog).not.toEqual(expect.arrayContaining(["needs-you"]));
  expect(tasks.filter((b) => claimableNow(b, byId)).map((b) => b.id)).toEqual(["free", "also-free"]);
});

afterEach(() => { stopBoard(); document.body.replaceChildren(); });

it("shows how many Backlog tasks an agent may claim now beside the Backlog count", async () => {
  const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
  const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? tasks : null));
  const el = boardView(project as never, call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-column="backlog"] .card')).not.toBeNull());
  const lane = el.querySelector('[data-column="backlog"]')!;
  expect(lane.querySelector("h3 span")?.textContent).toBe("7");
  const claimable = lane.querySelector(".lane-claimable")!;
  expect(claimable.textContent).toBe("2 claimable now");
  expect(claimable.getAttribute("title")).toContain("not held, waiting on nothing");
  expect(el.querySelectorAll(".lane-claimable")).toHaveLength(1);
});
