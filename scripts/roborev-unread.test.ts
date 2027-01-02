import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("asks roborev to review the Markdown and the settled conflicts its own review left out", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_roborev_unread.py"], { cwd: root, stdio: "pipe", timeout: 110_000 })).not.toThrow();
}, 120_000);
