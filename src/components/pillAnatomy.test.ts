// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn(), setView: vi.fn(), refreshProject: vi.fn(), state: { projects: [] } }));
vi.mock("../board", () => ({ openBead: vi.fn() }));
import { chat, noteBeads, loadBeadIds } from "../chat";
import { call } from "../app";
import { beadChip } from "./beadChip";
import type { Bead } from "../boardLogic";
const bead = (labels: string[], priority: number | null = 1): Bead => ({ id: "yoke-one", title: "One", description: "", status: "open", issue_type: "task", priority, labels, assignee: null, parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
afterEach(() => { for (const value of Object.values(chat)) if (value instanceof Map) value.delete("anatomy"); });
it("shows priority and every supported size in the same badge, retaining navigation", () => {
  for (const size of ["XS", "S", "M", "L", "XL"]) {
    noteBeads("anatomy", [bead([`size:${size.toLowerCase()}`])]);
    const pill = beadChip("yoke-one", "anatomy");
    expect(pill.querySelector(".prio")?.textContent).toBe(`P1 · ${size}`);
    expect(pill.title).toContain(`Size ${size}`);
  }
});
it("redraws when only size changes and removes missing or unrecognized sizes", () => {
  expect(noteBeads("anatomy", [bead(["size:S"])] )).toBe(true);
  expect(noteBeads("anatomy", [bead(["size:S"])] )).toBe(false);
  expect(noteBeads("anatomy", [bead(["size:M"])] )).toBe(true);
  noteBeads("anatomy", [bead(["size:unknown"], null)]);
  expect(beadChip("yoke-one", "anatomy").querySelector(".prio")?.textContent).toBe("P–");
});
it("drops size with other stale bead facts after a failed refresh", async () => {
  noteBeads("anatomy", [bead(["size:XL"])]);
  expect(beadChip("yoke-one", "anatomy").textContent).toContain("XL");
  vi.mocked(call).mockRejectedValueOnce(new Error("offline"));
  await loadBeadIds("anatomy");
  expect(beadChip("yoke-one", "anatomy").querySelector(".prio")).toBeNull();
});
