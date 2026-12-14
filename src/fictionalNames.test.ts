import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// Names that must never appear in this public repo, not even as test data. Each is written in
// pieces so this file doesn't match itself. Use fictional names (Hooli, example.com) instead.
const FORBIDDEN = [["zi", "ght"]].map((parts) => parts.join(""));

/** Tracked text files (relay/ and src-tauri/ included) that mention `word`, case-insensitively. */
function mentions(word: string): string[] {
  try {
    return execFileSync("git", ["grep", "-I", "-i", "-l", "-F", "-e", word], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch (e) {
    // git grep exits 1 when nothing matches.
    if ((e as { status?: number }).status === 1) return [];
    throw e;
  }
}

describe("public test data", () => {
  it.each(FORBIDDEN)("never names %s", (word) => {
    expect(mentions(word)).toEqual([]);
  });
});
