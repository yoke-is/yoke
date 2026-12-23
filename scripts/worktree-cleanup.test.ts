import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("removes only retired generated artifacts and fails closed on uncertain ownership or live activity", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  // Not the Sync form: it can take over a minute on a busy Mac, and a worker blocked that long fails Vitest's own calls.
  const ran = await promisify(execFile)("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_worktree_cleanup.py"], { cwd: root, timeout: 170_000 });
  expect(ran.stderr).toMatch(/^OK$/m);
}, 180_000);
