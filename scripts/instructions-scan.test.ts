import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("gates instructions research on the vault key and publishes only review proposals", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_instructions_scan.py"], { cwd: root, stdio: "pipe", timeout: 45_000 })).not.toThrow();
});
