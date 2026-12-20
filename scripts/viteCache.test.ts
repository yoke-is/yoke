import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("Vite's pre-bundle cache", () => {
  it.each(["vite.config.ts", "vite.mobile.config.ts", "vite.web.config.ts"])(
    "%s keeps it in this checkout, not in node_modules that other worktrees may share",
    async (file) => {
      const config = await resolveConfig({ root, configFile: `${root}${file}`, logLevel: "silent" }, "serve");
      expect(relative(root, config.cacheDir)).toBe(".vite");
    },
  );
});
