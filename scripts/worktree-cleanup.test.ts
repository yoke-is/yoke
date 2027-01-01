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
    writeFileSync(join(folder, "test_slow.py"), `import subprocess, time, unittest
class Slow(unittest.TestCase):
    def test_a(self): pass
    def test_b(self): subprocess.run(["sleep", "600"])
    def test_c(self): pass
    def test_d(self): pass
    def test_e(self): pass
`);
    writeFileSync(join(folder, "test_fixture.py"), `import time, unittest
class A(unittest.TestCase):
    def test_a(self): pass
class B(unittest.TestCase):
    @classmethod
    def setUpClass(cls): time.sleep(600)
    def test_b(self): pass
`);
    try {
      const odd = await part(folder, "test_slow.py", 0, 2, 60);
      expect(odd.stderr.match(/test_\w \(/g)).toEqual(["test_a (", "test_c (", "test_e ("]);
      const [stopped, between] = await Promise.all(["test_slow.py 1 2", "test_fixture.py 0 1"].map((run) => {
        const [file, at, parts] = run.split(" ");
        return part(folder, file, Number(at), Number(parts), 3).catch((e: { signal: string; stderr: string }) => e);
      }));
      expect(stopped).toMatchObject({ signal: "SIGKILL" });
      expect(stopped.stderr).toContain("STOPPED after 3 s. Running: test_slow.Slow.test_b. Not started (1): test_slow.Slow.test_d");
      expect(between.stderr).toContain("STOPPED after 3 s. Running: none. Not started (1): test_fixture.B.test_b");
    } finally {
      rmSync(folder, { recursive: true });
    }
  }, 130_000);
});
