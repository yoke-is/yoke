/// <reference types="vitest/config" />
import { readdirSync, readFileSync, statSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join, relative, sep } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { configDefaults } from "vitest/config";
import type { Plugin as EsbuildPlugin } from "esbuild";
import { loadedTimeout } from "./scripts/vitest-slot.mjs";

/** Local runs only: the per-test timeout for the load when the run starts, which
 *  scripts/vitest-slot.mjs reports. CI runners are single-tenant and keep vitest's defaults. */
const loadTimeout = process.env.CI ? undefined : loadedTimeout(loadavg()[0], availableParallelism());

/** The canvas editor's fonts, which it would otherwise fetch from a CDN. */
const FONTS = "node_modules/@excalidraw/excalidraw/dist/prod/fonts";
/** Served under this path; `ASSET_PATH` in src/canvas/adapter.ts points here. */
const FONT_URL = "/excalidraw/fonts/";
/** Xiaolai, the Chinese/Japanese/Korean hand-drawn face, is 12 MB: such text falls back to a system font. */
const SKIP = new Set(["Xiaolai"]);

function fontFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return SKIP.has(name) ? [] : walk(path);
      return [relative(FONTS, path).split(sep).join("/")];
    });
  return walk(FONTS);
}

/** The editor falls back to esm.sh for any font it can't load locally: point that at the app too, so it never asks a CDN. */
// It is a template literal with a nested one: `https://esm.sh/${a ? `${a}@${b}` : "…"}/dist/prod/`.
const CDN_FALLBACK = /`https:\/\/esm\.sh\/\$\{[^`]*`[^`]*`[^`]*\}\/dist\/prod\/`/g;
// An absolute URL, since the editor uses it as a base: the app's own origin.
const LOCAL = `(window.location.origin + ${JSON.stringify(FONT_URL.replace(/fonts\/$/, ""))})`;
const isEditor = (id: string) => id.includes("@excalidraw/excalidraw/dist/");
/** Rewrites the fallback, and fails loudly if a new editor version spells it some other way. */
export function noCdn(code: string, file = "the canvas editor"): string {
  const out = code.replace(CDN_FALLBACK, LOCAL);
  if (out.includes("https://esm.sh/")) throw new Error(`${file} still fetches from esm.sh: update CDN_FALLBACK in vite.config.ts`);
  return out;
}

/** The same rewrite for Vite's dev pre-bundle, which esbuild builds. */
const noCdnPrebundle: EsbuildPlugin = {
  name: "yoke-canvas-no-cdn",
  setup(build) {
    build.onLoad({ filter: /@excalidraw[\\/]excalidraw[\\/]dist[\\/].*\.js$/ }, (args) => ({ contents: noCdn(readFileSync(args.path, "utf8"), args.path), loader: "js" }));
  },
};

export function canvasFonts(): Plugin {
  return {
    name: "yoke-canvas-fonts",
    configureServer(server) {
      const files = new Set(fontFiles());
      server.middlewares.use(FONT_URL, (req, res, next) => {
        const file = decodeURIComponent((req.url ?? "").split("?")[0].replace(/^\//, ""));
        if (!files.has(file)) return next();
        res.setHeader("Content-Type", "font/woff2");
        res.end(readFileSync(join(FONTS, file)));
      });
    },
    transform(code, id) {
      return isEditor(id) && code.includes("https://esm.sh/") ? noCdn(code, id) : null;
    },
    generateBundle(_, bundle) {
      for (const [name, chunk] of Object.entries(bundle)) {
        if (chunk.type === "chunk" && chunk.code.includes("esm.sh")) this.error(`${name} would fetch from esm.sh`);
      }
      for (const file of fontFiles()) {
        this.emitFile({ type: "asset", fileName: `${FONT_URL.slice(1)}${file}`, source: readFileSync(join(FONTS, file)) });
      }
    },
  };
}

/** Every checkout's dev server takes port 1420, so a dev build asks which checkout it serves (src-tauri/src/devserver.rs). */
function checkoutRoot(): Plugin {
  return {
    name: "yoke-checkout-root",
    configureServer(server) {
      server.middlewares.use("/__yoke/checkout", (_req, res) => res.end(server.config.root));
    },
  };
}

// Tauri expects a fixed dev port and serves the built files from dist/.
export default defineConfig({
  clearScreen: false,
  // Each checkout keeps its own pre-bundle cache. node_modules is often a link to one copy many
  // worktrees share, and in its default place (node_modules/.vite) another checkout's run
  // re-optimizes it mid-check, so this one's dev server answers 504 Outdated Optimize Dep.
  cacheDir: ".vite",
  server: {
    port: 1420,
    strictPort: true,
    // Vite reloads every open page when any HTML file changes, so a web, phone or relay build run
    // beside a browser check would reload the page under it. dist/ it leaves alone by itself.
    watch: { ignored: ["**/dist-web/**", "**/dist-mobile/**", "**/relay/.wrangler/**"] },
  },
  build: { target: "safari16", outDir: "dist" },
  plugins: [canvasFonts(), checkoutRoot()],
  optimizeDeps: { esbuildOptions: { plugins: [noCdnPrebundle] } },
  test: {
    // relay/ is a Cloudflare Worker with its own package and test runner.
    exclude: [...configDefaults.exclude, "relay/**"],
    // Locally many agents share one Mac, and vitest's default pool (one worker per core) times
    // many concurrent runs swamps it; 4 workers cost ~2 s of wall time per run. CI runners are
    // single-tenant, so they keep the default.
    maxWorkers: process.env.CI ? undefined : 4,
    // One machine-wide slot per run (scripts/slot.sh), so concurrent runs queue.
    globalSetup: ["scripts/vitest-slot.mjs"],
    setupFiles: ["src/vitestNoNetwork.ts", "src/vitestSetup.ts"],
    // A loaded shared Mac makes tests that pass alone miss vitest's 5 s default; the run says so.
    testTimeout: loadTimeout,
    hookTimeout: loadTimeout && Math.max(10000, loadTimeout),
    // Node 25 and later have their own `localStorage`, which hides happy-dom's (with no methods
    // without --localstorage-file): turned off, tests see the one they get on .nvmrc's Node 22.
    poolOptions: {
      forks: { execArgv: Number(process.versions.node.split(".")[0]) >= 25 ? ["--no-experimental-webstorage"] : [] },
    },
  },
});
