import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

const run = promisify(execFile);

// Awaited, not run in step: a worker blocked for over a minute can't answer Vitest, which then fails the run.
it("tells the leads when a Mac's task list stops syncing, and stays quiet when it syncs", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  await run("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_tracker_sync_watch.py"], { cwd: root, timeout: 170_000 });
}, 180_000);
