import { describe, expect, it } from "vitest";
import { CATEGORIES, choreReason, chunks, partition, prompt, readCommits, SYSTEM } from "./build-changelog.mjs";

const c = (o = {}) => ({ sha: "a".repeat(40), date: "2026-12-12T10:40:00-08:00", subject: "Board: drag cards (#42)", body: "", pr: 42, files: ["src/board.ts"], ...o });

describe("choreReason", () => {
  it("skips chores by subject and version bumps", () => {
    expect(choreReason(c({ subject: "chore: bump deps" }))).toBe("chore");
    expect(choreReason(c({ subject: "CI: cancel superseded runs" }))).toBe("chore");
    expect(choreReason(c({ subject: "docs(readme): typo" }))).toBe("chore");
    expect(choreReason(c({ subject: "Release 0.1.6 (#89)" }))).toBe("version bump");
  });
  it("skips commits that touch no product file", () => {
    expect(choreReason(c({ files: [".github/workflows/ci.yml", "README.md", "src/x.test.ts", "scripts/tests/a.sh"] }))).toBe("no product files");
  });
  it("keeps product changes, whatever the subject says", () => {
    expect(choreReason(c())).toBeNull();
    expect(choreReason(c({ subject: "Merge polled threads instead of overwriting lines" }))).toBeNull();
    expect(choreReason(c({ files: ["README.md", "src-tauri/src/lib.rs"] }))).toBeNull();
    expect(choreReason(c({ files: [] }))).toBeNull();
  });
});

describe("readCommits", () => {
  it("reads sha, date, subject, body, PR number and files from git log", () => {
    const log = "\x1e" + "b".repeat(40) + "\x1f2026-12-12T10:40:00-08:00\x1fBoard: drag cards (#42)\x1fLine one\nLine two\n\x1f\n\nsrc/board.ts\nsrc/board.test.ts\n" +
      "\x1e" + "c".repeat(40) + "\x1f2026-12-11T09:00:00-08:00\x1fFirst commit\x1f\x1f\n\nREADME.md\n";
    let args;
    const out = readCommits((a) => { args = a; return log; }, 10);
    expect(args).toContain("-n10");
    expect(out).toEqual([
      { sha: "b".repeat(40), date: "2026-12-12T10:40:00-08:00", subject: "Board: drag cards (#42)", body: "Line one\nLine two", pr: 42, files: ["src/board.ts", "src/board.test.ts"] },
      { sha: "c".repeat(40), date: "2026-12-11T09:00:00-08:00", subject: "First commit", body: "", pr: null, files: ["README.md"] },
    ]);
  });
});

describe("partition", () => {
  const batch = [c(), c({ sha: "b".repeat(40), pr: null })];
  it("turns the reply into entries and skips, keeping only known areas and types", () => {
    const text = `Here you go: [
      {"commit":"aaaaaaaaaa","title":" Drag cards ","summary":"Move cards.","bullets":["a","b","c","d","e",1],"changeType":"odd","categories":["board","nope","chat","voice","agents"]},
      {"commit":"bbbbbbbbbb","skip":true},
      {"commit":"cccccccccc","title":"stray"}
    ]`;
    const { entries, skipped } = partition(text, batch);
    expect(skipped).toEqual([{ sha: "b".repeat(40), reason: "not user-facing" }]);
    expect(entries).toEqual([{
      sha: "a".repeat(40), pr: 42, shippedAt: "2026-12-12T10:40:00-08:00", title: "Drag cards", summary: "Move cards.",
      bullets: ["a", "b", "c", "d"], changeType: "enhancement", categories: ["board", "chat", "voice"],
    }]);
  });
  it("leaves a commit the reply doesn't name for the next run, and counts a repeat once", () => {
    const { entries, skipped } = partition('[{"commit":"aaaaaaaaaa","title":"x","summary":"y"},{"commit":"aaaaaaaaaa","skip":true}]', batch);
    expect(entries.map((e) => e.sha)).toEqual(["a".repeat(40)]);
    expect(skipped).toEqual([]);
  });
  it("throws on a reply with no JSON array, so the batch is retried", () => {
    expect(() => partition("sorry", batch)).toThrow();
  });
});

describe("prompt and chunks", () => {
  it("gives the model short shas, subjects, bodies and files, and the areas yoke.is knows", () => {
    const p = prompt([c({ body: "x\n\ny" })]);
    expect(p).toContain("1. commit aaaaaaaaaa\nsubject: Board: drag cards (#42)\nbody: x y\nfiles: src/board.ts");
    for (const slug of CATEGORIES) expect(SYSTEM).toContain(`"${slug}"`);
    expect(SYSTEM).toMatch(/NO PII/);
  });
  it("splits entries and skips into posts of at most 100 items", () => {
    const parts = chunks(Array.from({ length: 150 }, (_, i) => ({ sha: String(i) })), [{ sha: "s" }]);
    expect(parts.map((p) => [p.entries.length, p.skipped.length])).toEqual([[100, 0], [50, 1]]);
  });
});
