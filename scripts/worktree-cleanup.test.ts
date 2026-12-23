import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("removes only retired generated artifacts and fails closed on uncertain ownership or live activity", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_worktree_cleanup.py"], { cwd: root, stdio: "pipe", timeout: 170_000 })).not.toThrow();
}, 180_000);
