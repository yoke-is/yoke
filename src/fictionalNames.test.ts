import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Names that must never appear in this public repo, not even as test data. Each is written in
// pieces so this file doesn't match itself. Use fictional names (Hooli, example.com) instead.
const FORBIDDEN = [["zi", "ght"]].map((parts) => parts.join(""));

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function git(args: string[]): string[] {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
  } catch (e) {
    // git grep exits 1 when nothing matches.
    if ((e as { status?: number }).status === 1) return [];
    throw e;
  }
}

/** Text files in the repo (tracked or new, relay/ and src-tauri/ included) whose path or content mentions `word`. */
function mentions(word: string): string[] {
  const named = git(["ls-files", "--cached", "--others", "--exclude-standard"]).filter((f) => f.toLowerCase().includes(word));
  const containing = git(["grep", "--untracked", "-I", "-i", "-l", "-F", "-e", word]);
  return [...new Set([...named, ...containing])];
}

describe("public test data", () => {
  it.each(FORBIDDEN)("never names %s", (word) => {
    expect(mentions(word)).toEqual([]);
  });
});
