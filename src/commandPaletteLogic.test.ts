import { expect, it } from "vitest";
import { paletteMatches, type PaletteEntry } from "./commandPaletteLogic";
const entries: PaletteEntry[] = [
  { id: "p", label: "Café", detail: "Project · iMac", target: { kind: "project", project: "p" } },
  { id: "a", label: "AP", detail: "Café · working", target: { kind: "agent", project: "p", agent: "sous" } },
  { id: "t", label: "Repair navigation", detail: "task-abc · Café", keywords: "yoke-abc", target: { kind: "task", project: "p", task: "yoke-abc" } },
];
it("matches titles, display and canonical ids, project context and accented names", () => {
  expect(paletteMatches(entries, "repair cafe").map(e => e.id)).toEqual(["t"]);
  for (const query of ["task-abc", "yoke-abc"]) expect(paletteMatches(entries, query)[0].id).toBe("t");
  expect(paletteMatches(entries, "cafe")[0].id).toBe("p");
  expect(paletteMatches(entries, "missing")).toEqual([]);
});
it("groups all destinations and never truncates matching tasks", () => {
  expect(paletteMatches(entries, "").map(e => e.id)).toEqual(["p", "t", "a"]);
  const tasks = Array.from({ length: 120 }, (_, i) => ({ ...entries[2], id: String(i) }));
  expect(paletteMatches(tasks, "repair")).toHaveLength(120);
});
