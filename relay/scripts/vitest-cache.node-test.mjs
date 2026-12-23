import assert from "node:assert/strict";
import { relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";

const relay = fileURLToPath(new URL("..", import.meta.url));

test("Vitest's cache is in this checkout, not in node_modules that other worktrees may share", async () => {
  const config = await resolveConfig({ root: relay, configFile: `${relay}vitest.config.ts`, logLevel: "silent" }, "serve");
  assert.equal(relative(relay, config.cacheDir), ".vite");
});
