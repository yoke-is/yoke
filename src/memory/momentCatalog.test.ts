import { expect, it } from "vitest";
import catalog from "./momentCatalog.json";

it("keeps the approved starter set enabled and the brainstorm available without activating it", () => {
  expect(catalog.version).toBe(1);
  expect(catalog.moments).toHaveLength(101);
  expect(catalog.moments.filter((m) => m.enabled).map((m) => m.name).sort()).toEqual([
    "approval_needed", "blocker", "bug_report", "coding_rule", "feature_request", "gotcha",
    "human_correction", "lesson_learned", "memory", "preference", "risky_action_flagged", "unverified_claim",
  ]);
  expect(new Set(catalog.moments.map((m) => m.name)).size).toBe(catalog.moments.length);
});

it("fits Sparkle's rubric limits and provides contrasting examples", () => {
  for (const m of catalog.moments) {
    expect(m.name).toMatch(/^[a-z][a-z0-9_]{0,39}$/);
    expect(m.label.length).toBeGreaterThan(0);
    expect(m.label.length).toBeLessThanOrEqual(60);
    for (const s of [m.fires_when, m.not_when]) {
      expect(s.length).toBeGreaterThan(0);
      expect([...s].length).toBeLessThanOrEqual(1000);
    }
    for (const lines of [m.examples, m.negatives]) {
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.length).toBeLessThanOrEqual(10);
      for (const line of lines) expect([...line].length).toBeLessThanOrEqual(300);
    }
    if (m.enabled) {
      expect(m.examples.length).toBeGreaterThanOrEqual(3);
      expect(m.negatives.length).toBeGreaterThanOrEqual(2);
      expect(m.confidence).toBeGreaterThanOrEqual(.8);
    }
    expect(["act", "settle"]).toContain(m.timing);
    expect(m.confidence).toBeGreaterThan(0);
    expect(m.confidence).toBeLessThanOrEqual(1);
  }
  for (const name of ["approval_needed", "risky_action_flagged"]) {
    expect(catalog.moments.find((m) => m.name === name)?.timing).toBe("act");
  }
});

it("uses self-contained rubrics and does not route active bug reports to a disabled kind", () => {
  for (const m of catalog.moments) {
    for (const rubric of [m.fires_when, m.not_when]) {
      expect(rubric).not.toMatch(/your existing|you had open|this is the one|the async-UI deferred-response one|redaction notice|keep this candidate|disabled|enabled/i);
    }
    if (m.enabled) for (const other of catalog.moments.filter((m) => !m.enabled)) {
      expect(m.not_when).not.toMatch(new RegExp(`\\b${other.name}\\b`));
    }
    for (const negative of m.negatives) expect(m.not_when).not.toContain(negative);
    expect(m.examples.some((line) => m.negatives.includes(line))).toBe(false);
  }
  const bug = catalog.moments.find((m) => m.name === "bug_report")!;
  expect(bug.examples).toContain("Search used to work before the update and now returns nothing.");
  expect(bug.negatives.join(" ")).not.toContain("Search used to work");
});
