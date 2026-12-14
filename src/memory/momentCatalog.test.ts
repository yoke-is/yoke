import { expect, it } from "vitest";
import catalog from "./momentCatalog.json";

// Sparkle runs at most 25 live custom moments per organization (MaxLive), so only the
// starter set is switched on; the rest stay catalogued until Memory shows demand.
const STARTERS = [
  "memory", "coding_rule", "gotcha", "lesson_learned", "preference", "human_correction",
  "approval_needed", "risky_action_flagged", "unverified_claim", "blocker", "bug_report", "feature_request",
];

it("catalogs every candidate once and switches on only the starter set", () => {
  expect(catalog.version).toBe(1);
  expect(catalog.moments).toHaveLength(101);
  expect(new Set(catalog.moments.map((m) => m.name)).size).toBe(catalog.moments.length);
  expect(new Set(catalog.moments.map((m) => m.label)).size).toBe(catalog.moments.length);
  expect(catalog.moments.filter((m) => m.enabled).map((m) => m.name).sort()).toEqual([...STARTERS].sort());
  expect(catalog.moments.filter((m) => m.enabled).length).toBeLessThanOrEqual(25);
});

it("fits Sparkle's rubric limits and provides contrasting examples", () => {
  for (const m of catalog.moments) {
    expect(m.name).toMatch(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/);
    expect(m.name.length).toBeLessThanOrEqual(40);
    expect(["none", "question.open", "question.directed", "knowledge_gap", "reference", "request.find", "request.do", "decision", "work_item", "next_steps", "ideas_wanted"]).not.toContain(m.name);
    expect(m.label.length).toBeGreaterThan(0);
    expect([...m.label].length).toBeLessThanOrEqual(60);
    for (const s of [m.fires_when, m.not_when]) {
      expect(s.length).toBeGreaterThan(0);
      expect([...s].length).toBeLessThanOrEqual(1000);
    }
    for (const lines of [m.examples, m.negatives]) {
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.length).toBeLessThanOrEqual(10);
      for (const line of lines) expect([...line].length).toBeLessThanOrEqual(300);
    }
    expect(m.examples.length).toBeGreaterThanOrEqual(3);
    expect(m.negatives.length).toBeGreaterThanOrEqual(2);
    expect(["act", "settle"]).toContain(m.timing);
    expect(m.confidence).toBeGreaterThan(0);
    expect(m.confidence).toBeLessThanOrEqual(1);
  }
  for (const name of ["approval_needed", "risky_action_flagged", "secret_exposure_risk", "interruption_worthy"]) {
    expect(catalog.moments.find((m) => m.name === name)?.timing).toBe("act");
  }
});

it("keeps rubrics self-contained and examples distinct", () => {
  const positives = new Set<string>();
  const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  for (const m of catalog.moments) {
    for (const rubric of [m.fires_when, m.not_when]) {
      expect(rubric).not.toMatch(/your existing|you had open|this is the one|keep this candidate|the separate candidate|starter set/i);
    }
    for (const line of m.examples) {
      expect(positives.has(normalize(line))).toBe(false);
      positives.add(normalize(line));
      expect(m.negatives.map(normalize)).not.toContain(normalize(line));
    }
    for (const negative of m.negatives) {
      expect(normalize(m.not_when)).not.toContain(normalize(negative));
    }
  }
});

it("sets a higher bar for durable memory, authority changes, and allegations than cheap ideas", () => {
  const byName = new Map(catalog.moments.map((m) => [m.name, m]));
  for (const name of ["memory", "coding_rule", "convention", "architecture_decision", "source_of_truth", "asset_provenance", "owner_assignment", "preference", "preference_human", "preference_agent_behavior", "lesson_learned", "gotcha", "test_pattern"]) {
    expect(byName.get(name)!.confidence).toBeGreaterThanOrEqual(.8);
  }
  for (const name of ["permission_granted", "permission_denied", "trust_upgrade", "trust_downgrade", "agent_overreach", "agent_hallucination", "unverified_claim", "human_correction"]) {
    expect(byName.get(name)!.confidence).toBeGreaterThanOrEqual(.9);
  }
  for (const name of ["wild_idea", "feature_idea", "parking_lot", "analogy"]) {
    expect(byName.get(name)!.confidence).toBeLessThanOrEqual(.6);
  }
});
