import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("gives a disk image the window that shows the app beside Applications", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const run = spawnSync("python3", ["-B", "scripts/tests/test_dmg_window.py"], { cwd: root, encoding: "utf8", timeout: 110_000 });
  expect(run.status, run.stderr).toBe(0);
}, 120_000);
