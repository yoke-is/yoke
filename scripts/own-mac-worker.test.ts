import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.runIf(process.platform === "darwin")("a job on our own CI Mac leaves nothing for the next one", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_own_mac_worker.py"], { cwd: root, stdio: "pipe", timeout: 110_000 })).not.toThrow();
}, 120_000);
