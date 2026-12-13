import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("ends its own dev server after success, failure and timeout without touching a preexisting listener", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_check_ui.py"], { cwd: root, stdio: "pipe", timeout: 20_000 })).not.toThrow();
}, 25_000);
