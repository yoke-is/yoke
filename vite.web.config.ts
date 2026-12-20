import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { canvasFonts } from "./vite.config";
import { webBundleOrigins } from "./scripts/web-bundle-origin";

const browserBridge = fileURLToPath(new URL("./src/web/tauri.ts", import.meta.url));

export default defineConfig({
  // Its own pre-bundle cache, as vite.config.ts explains.
  cacheDir: ".vite",
  define: { "import.meta.env.YOKE_BROWSER": "true" },
  resolve: {
    alias: [
      { find: /^@tauri-apps\/api\/(core|event)$/, replacement: browserBridge },
      { find: "@tauri-apps/plugin-dialog", replacement: browserBridge },
    ],
  },
  plugins: [canvasFonts(), webBundleOrigins()],
  build: {
    target: "safari16",
    outDir: "dist-web",
    rollupOptions: { input: "web.html" },
  },
});
