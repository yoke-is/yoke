// The canvas editor must never ask a CDN for its fonts: the build rewrites its
// fallback to the app's own origin. This runs that rewrite on the editor as installed.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { noCdn } from "../../vite.config";

const dist = join(__dirname, "../../node_modules/@excalidraw/excalidraw/dist");

describe("the canvas editor's CDN fallback", () => {
  for (const build of ["prod", "dev"]) {
    it(`is rewritten in every ${build} file that has one`, () => {
      const files = readdirSync(join(dist, build)).filter((f) => f.endsWith(".js"));
      const withCdn = files.filter((f) => readFileSync(join(dist, build, f), "utf8").includes("https://esm.sh/"));
      expect(withCdn.length).toBeGreaterThan(0);
      for (const f of withCdn) {
        const out = noCdn(readFileSync(join(dist, build, f), "utf8"), f);
        expect(out).not.toContain("esm.sh");
        expect(out).toContain('(window.location.origin + "/excalidraw/")');
      }
    });
  }

  it("fails loudly on a fallback it doesn't recognise", () => {
    expect(() => noCdn("const u = 'https://esm.sh/other';", "x.js")).toThrow(/x\.js still fetches from esm\.sh/);
  });
});
