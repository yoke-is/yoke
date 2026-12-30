// Vitest runs this before any test. npm test builds src/redact.wasm first, but a direct vitest run
// doesn't, and an old file fails tests that have nothing to do with what changed.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export default function redactBuilt() {
  const check = spawnSync(process.execPath, [fileURLToPath(new URL("build-redact.mjs", import.meta.url)), "--check"], { stdio: "inherit" });
  // Not thrown: vitest would print "No test files found" above the error.
  if (check.status !== 0) process.exit(1);
}
