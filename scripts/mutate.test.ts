import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

// Not execFileSync: a worker blocked for a minute can't answer Vitest, which fails the run with every test passed.
const run = (file: string, timeout: number) =>
  promisify(execFile)("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts/tests", "-p", file], { cwd: root, timeout });

it("applies one mutation, names the red tests and always restores the file", async () => {
  await expect(run("test_mutate.py", 45_000)).resolves.toBeDefined();
}, 50_000);

it("runs a list of mutations under one build slot, away from the checkout", async () => {
  await expect(run("test_mutate_list.py", 170_000)).resolves.toBeDefined();
}, 180_000);
