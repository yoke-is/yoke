import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { canvasFonts } from "./vite.config";
import { webBundleOrigins } from "./scripts/web-bundle-origin";

const browserBridge = fileURLToPath(new URL("./src/web/tauri.ts", import.meta.url));

/** Unicode's notice and license, served beside the emoji names the bundle carries. */
function unicodeNotice(): Plugin {
  return {
    name: "yoke-unicode-notice",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "NOTICE-unicode.txt", source: readFileSync("NOTICE-unicode") });
      this.emitFile({ type: "asset", fileName: "LICENSES/Unicode-3.0.txt", source: readFileSync("LICENSES/Unicode-3.0.txt") });
    },
  };
}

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
  plugins: [canvasFonts(), webBundleOrigins(), unicodeNotice()],
  build: {
    target: "safari16",
    outDir: "dist-web",
    rollupOptions: { input: "web.html" },
  },
});
