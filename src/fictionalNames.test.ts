import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Names that must never appear in this public repo, not even as test data. The list is shared with
// scripts/ci/forbidden-names.sh, which checks each commit a pull request brings, and holds each
// name in pieces so it never matches itself. Use fictional names (Hooli, example.com) instead.
const FORBIDDEN = readFileSync(`${ROOT}scripts/ci/forbidden-names.txt`, "utf8")
  .split("\n")
  .filter((l) => l.trim() && !l.startsWith("#"))
  .map((l) => l.replace(/\s+/g, "").toLowerCase());

function git(args: string[]): string[] {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).split("\n").filter(Boolean);
  } catch (e) {
    // git grep exits 1 when nothing matches. Any other failure is rethrown without git's own
    // message, which repeats the command line and so the name it searched for.
    const status = (e as { status?: number }).status;
    if (status === 1) return [];
    throw new Error(`git ${args[0]} failed (status ${status ?? "unknown"})`);
  }
}

/** Text files in the repo (tracked or new, relay/ and src-tauri/ included) whose path or content mentions `word`. */
function mentions(word: string): string[] {
  const named = git(["ls-files", "--cached", "--others", "--exclude-standard"]).filter((f) => f.toLowerCase().includes(word));
  const containing = git(["grep", "--untracked", "-I", "-i", "-l", "-F", "-e", word]);
  return [...new Set([...named, ...containing])];
}

describe("public test data", () => {
  it("reads the shared list", () => {
    expect(FORBIDDEN.length).toBeGreaterThan(0);
    expect(FORBIDDEN.every((w) => w.length > 3)).toBe(true);
  });

  // Titles and failure messages go into public CI logs, so they name the list entry by index and
  // mask the name in any path they list. The title check guards against going back to "%s".
  it.each(FORBIDDEN)("never names forbidden name #%#", (word) => {
    expect(expect.getState().currentTestName?.toLowerCase().includes(word)).toBe(false);
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const masked = mentions(word).map((f) => f.replace(new RegExp(escaped, "gi"), "<name>"));
    expect(masked).toEqual([]);
  });
});
