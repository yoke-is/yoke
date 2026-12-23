import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("tells the leads when a Mac's task list stops syncing, and stays quiet when it syncs", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_tracker_sync_watch.py"], { cwd: root, stdio: "pipe", timeout: 170_000 })).not.toThrow();
}, 180_000);
