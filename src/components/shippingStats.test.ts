// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn() }));
vi.mock("../chat", () => ({ messageAuthor: () => null }));
import { call, render } from "../app";
import { shippingSection, shippingView, WEEKS } from "./shippingStats";
import type { Bead } from "../boardLogic";
import type { Project } from "../logic";

afterEach(() => vi.clearAllMocks());
const now = new Date(2026, 11, 16, 12);
const bead = (b: Partial<Bead>): Bead => ({ id: "x", title: "", description: "", status: "closed", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: "2026-12-14T10:00:00", ...b });

it("draws a year of days for each person who may be Accountable, counting what shipped", () => {
  const beads = [
    bead({ id: "e", issue_type: "epic", status: "open", closed_at: null, created_by: "Sam" }),
    bead({ id: "a", close_reason: "Merged in #1" }),
    bead({ id: "b", close_reason: "Merged in #2" }),
    bead({ id: "c", parent: "e", close_reason: "Live on yoke.is via #3" }),
    bead({ id: "d", parent: "e", close_reason: "Lesson recorded" }),
  ];
  const view = shippingView("p", { beads, host: "Me", members: [{ name: "Sam", admitted: true }, { name: "Vi", admitted: true, role: "viewer" }], chosen: {} }, false, now);
  const rows = [...view.querySelectorAll("li[data-person]")];
  expect(rows.map((r) => r.getAttribute("data-person"))).toEqual(["Me", "Sam"]);
  expect(rows[0].querySelector(".ship-person")?.textContent).toBe("Me2 shipped in the last year");
  expect(rows[1].querySelector(".ship-person")?.textContent).toBe("Sam1 shipped in the last year");
  expect(rows[0].querySelectorAll(".ship-days > .ship-day")).toHaveLength(WEEKS * 7);
  const sunday = rows[0].querySelector('[data-day="2026-12-14"]')!;
  expect(sunday.getAttribute("data-count")).toBe("2");
  expect(sunday.className).toContain("ship-l4");
  expect(sunday.getAttribute("title")).toMatch(/^2 shipped on /);
  // Days after today are blank, never counted as nothing shipped.
  expect(rows[0].querySelector('[data-day="2026-12-17"]')).toBeNull();
  expect(rows[0].querySelectorAll(".ship-future")).toHaveLength(3);
  expect(view.textContent).not.toContain("Nothing shipped in the last year yet.");
});

it("says when nothing has shipped, and when the tasks couldn't be read", () => {
  const empty = shippingView("p", { beads: [], host: "Me", members: [], chosen: {} }, false, now);
  expect(empty.textContent).toContain("Nothing shipped in the last year yet.");
  expect(empty.textContent).toContain("0 shipped in the last year");
  expect(shippingView("p", undefined, true, now).querySelector('[role="alert"]')?.textContent).toContain("Couldn't read this project's tasks");
  expect(shippingView("p", undefined, false, now).querySelector('[role="status"]')?.textContent).toBe("Reading tasks…");
});

it("reads the tasks, the host and who is Accountable, then draws them", async () => {
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "beads_list") return [bead({ id: "a", close_reason: "Merged in #1" })];
    if (cmd === "host_name") return "Me";
    if (cmd === "room_view") return { members: [{ name: "Sam", admitted: true }] };
    if (cmd === "accountable_list") return { a: "Sam" };
    throw new Error(cmd);
  });
  const p = { id: "load-test", name: "Load" } as Project;
  expect(shippingSection(p).textContent).toContain("Reading tasks…");
  await vi.waitFor(() => expect(render).toHaveBeenCalled());
  expect(call).toHaveBeenCalledWith("beads_list", { id: "load-test", known: "" });
  const view = shippingSection(p);
  expect(view.querySelector('li[data-person="Sam"] .ship-person')?.textContent).toBe("Sam1 shipped in the last year");
});
