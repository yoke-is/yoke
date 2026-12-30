import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

// Not the Sync form: it can take minutes on a busy Mac, and a worker blocked that long fails Vitest's own calls.
const part = (folder: string, file: string, at: number, parts: number, seconds: number) =>
  promisify(execFile)("python3", ["-B", "scripts/tests/run_part.py", folder, file, `${at}`, `${parts}`, `${seconds}`], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    maxBuffer: 16 << 20,
  });

// One after another its 134 tests, most of them starting real git, take five minutes on a busy Mac.
describe.concurrent("removes only retired generated artifacts and fails closed on uncertain ownership or live activity", () => {
  it.each([0, 1, 2, 3])("part %i of 4", async (at) => {
    const ran = await part("scripts/tests", "test_worktree_cleanup.py", at, 4, 350);
    // Linux skips the tests only a Mac can run, and says how many.
    expect(ran.stderr).toMatch(/^OK( \(skipped=\d+\))?$/m);
  }, 360_000);
});

describe("scripts/tests/run_part.py", () => {
  const folder = mkdtempSync(join(tmpdir(), "run-part-"));
  it("runs every test in exactly one part, and names what was running and what never started at its limit", async () => {
    writeFileSync(join(folder, "test_slow.py"), `import time, unittest
class Slow(unittest.TestCase):
    def test_a(self): pass
    def test_b(self): time.sleep(60)
    def test_c(self): pass
    def test_d(self): pass
    def test_e(self): pass
`);
    try {
      const odd = await part(folder, "test_slow.py", 0, 2, 60);
      expect(odd.stderr.match(/test_\w \(/g)).toEqual(["test_a (", "test_c (", "test_e ("]);
      const stopped = await part(folder, "test_slow.py", 1, 2, 3).catch((e: { code: number; stderr: string }) => e);
      expect(stopped).toMatchObject({ code: 1 });
      expect(stopped.stderr).toContain("STOPPED after 3 s. Running: test_slow.Slow.test_b. Not started (1): test_slow.Slow.test_d");
    } finally {
      rmSync(folder, { recursive: true });
    }
  }, 130_000);
});
