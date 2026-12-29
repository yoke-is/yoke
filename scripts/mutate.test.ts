import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("applies one mutation, names the red tests and always restores the file", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_mutate.py"], { cwd: root, stdio: "pipe", timeout: 45_000 })).not.toThrow();
}, 50_000);

it("runs a list of mutations under one build slot, away from the checkout", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  expect(() => execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", "test_mutate_list.py"], { cwd: root, stdio: "pipe", timeout: 170_000 })).not.toThrow();
}, 180_000);
