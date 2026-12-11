import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      // A short auth deadline so the timeout test doesn't wait the real 5 s.
      miniflare: { bindings: { AUTH_TIMEOUT_MS: "300" } },
    }),
  ],
});
