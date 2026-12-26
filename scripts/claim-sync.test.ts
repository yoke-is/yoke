import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("confirms shared claims and recovers issue conflicts using two real trackers", async () => {
  const result = await promisify(execFile)("python3", ["-I", "scripts/tests/test_claim_sync.py"], { timeout: 600_000 });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
}, 610_000);
