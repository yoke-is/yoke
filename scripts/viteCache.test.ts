import { join } from "node:path";
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";

describe("Vite's pre-bundle cache", () => {
  it("lives in this checkout, not in node_modules that other worktrees may share", async () => {
    const root = process.cwd();
    const config = await resolveConfig({ root, configFile: join(root, "vite.config.ts"), logLevel: "silent" }, "serve");
    expect(config.cacheDir).toBe(join(root, ".vite"));
  });
});
