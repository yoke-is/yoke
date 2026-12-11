/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import { configDefaults } from "vitest/config";

// Tauri expects a fixed dev port and serves the built files from dist/.
export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "safari16", outDir: "dist" },
  // relay/ is a Cloudflare Worker with its own package and test runner.
  test: { exclude: [...configDefaults.exclude, "relay/**"] },
});
