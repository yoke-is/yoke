import { expect, it } from "vitest";
import { beadReferences, referenceTokens } from "./beadReferenceLogic";
import { mayNameBeads } from "./thread";

it.each(["bug", "feature", "chore"])("resolves %s aliases including child ids without trusting unknown or ambiguous suffixes", kind => {
  const text = `${kind}-xzzf.10`;
  expect(beadReferences(text, ["yoke-xzzf.10"])).toEqual([{ text, id: "yoke-xzzf.10", at: 0 }]);
  expect(beadReferences(text, ["yoke-xzzf.10", "demo-xzzf.10"])).toEqual([]);
  expect(beadReferences(`${kind}-missing /${text}/file ${text}.ts`, ["yoke-xzzf.10"])).toEqual([]);
  expect(mayNameBeads(`${kind}-123`, [])).toBe(false);
  expect(mayNameBeads(`${kind}-123`, [`${kind}-456`])).toBe(true);
});

it("reads a project's newer id set afresh, though the same text was read against an older one", () => {
  const text = "See task-xzzf and yoke-abcd.";
  const before = new Set(["yoke-xzzf", "yoke-abcd"]);
  expect(beadReferences(text, before).map(r => r.id)).toEqual(["yoke-xzzf", "yoke-abcd"]);
  expect(beadReferences(text, before).map(r => r.id)).toEqual(["yoke-xzzf", "yoke-abcd"]);
  const after = new Set(["demo-xzzf", "yoke-abcd"]);
  expect(beadReferences(text, after).map(r => r.id)).toEqual(["demo-xzzf", "yoke-abcd"]);
  expect(beadReferences(text, new Set(["yoke-xzzf", "demo-xzzf"])).map(r => r.id)).toEqual([]);
});

it("finds the same references in a long chat on every redraw", () => {
  const ids = new Set(Array.from({ length: 2000 }, (_, i) => `yoke-${i.toString(36)}x`));
  const lines = Array.from({ length: 6000 }, (_, i) => `Line ${i}: task-${(i % 2000).toString(36)}x and a path src/task-${i}.ts`);
  const first = lines.map(l => beadReferences(l, ids));
  const again = lines.map(l => beadReferences(l, ids));
  expect(again).toEqual(first);
  expect(first[5]).toEqual([{ text: "task-5x", id: "yoke-5x", at: 8 }]);
});

it("keeps a message on screen scanned once, however many redraws read it", () => {
  const screen = Array.from({ length: 300 }, (_, i) => `Message ${i} on screen about task-q1`);
  const first = screen.map(t => referenceTokens(t));
  // Many other messages read in between, as a long thread scrolls past.
  for (let i = 0; i < 4000; i++) referenceTokens(`earlier message ${i}`);
  for (const t of screen) referenceTokens(t);
  for (let i = 0; i < 1000; i++) referenceTokens(`later message ${i}`);
  screen.forEach((t, i) => expect(referenceTokens(t)).toBe(first[i]));
});

it("scans a very long message each time rather than keeping it", () => {
  const long = `task-q1 ${"x ".repeat(2500)}`;
  const kept = `task-q1 ${"y".repeat(3992)}`;
  expect(kept.length).toBe(4000);
  expect(referenceTokens(long)).not.toBe(referenceTokens(long));
  expect(referenceTokens(long)).toEqual(referenceTokens(long));
  expect(referenceTokens(kept)).toBe(referenceTokens(kept));
});
