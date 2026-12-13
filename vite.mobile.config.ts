// Yoke for iPhone's page: its own entry (mobile.html) built to dist-mobile/, which the
// iOS app (src-tauri-ios) serves. It shares src/ with the desktop page.
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: { port: 1421, strictPort: true, host: process.env.TAURI_DEV_HOST || false },
  build: { target: "safari16", outDir: "dist-mobile", rollupOptions: { input: "mobile.html" } },
});
