import { mkdirSync, mkdtempSync, realpathSync, rmSync, watch as watchFiles, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger, createServer, resolveConfig } from "vite";
import { expect, it, vi } from "vitest";

const repo = fileURLToPath(new URL("..", import.meta.url));

it("a build beside the dev server doesn't reload the pages it has open", async () => {
  const { server: { watch }, build } = await resolveConfig({ root: repo, configFile: `${repo}vite.config.ts`, logLevel: "silent" }, "serve");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vite-watch-")));
  const write = (file: string) => writeFileSync(join(root, file), `<p>${Math.random()}</p>`);
  const built = ["dist/index.html", "dist-web/web.html", "dist-mobile/mobile.html", "relay/.wrangler/tmp/page.html"];
  for (const file of [...built, "relay/page.html"]) mkdirSync(dirname(join(root, file)), { recursive: true });
  const reloads: string[] = [];
  const customLogger = createLogger("silent");
  customLogger.info = (said) => {
    const file = /page reload (?:\x1b\[\d+m)*([^\s\x1b]+)/.exec(said)?.[1];
    if (file) reloads.push(file);
  };
  // The same page through Node's own watcher, which no setting of ours touches: when it is silent
  // too, the computer's file events are late, and the watch settings aren't at fault.
  let events = 0;
  const control = watchFiles(root, { recursive: true }, (_, file) => { if (file === join("relay", "page.html")) events++; });
  const server = await createServer({ root, configFile: false, customLogger, build: { outDir: build.outDir }, server: { watch, middlewareMode: true, ws: false } });
  try {
    // The watcher misses what changes before it is listening, so a page no build makes is heard of
    // first, and again after each round of builds.
    const heard = async () => {
      const [before, eventsBefore] = [reloads.length, events];
      try {
        await vi.waitFor(() => { write("relay/page.html"); expect(reloads.slice(before)).toContain("relay/page.html"); }, { timeout: 5000, interval: 100 });
      } catch (e) {
        if (events > eventsBefore) throw e;
        throw new Error("This computer's file-change events are late: Node's own watcher heard nothing in 5 s of writing a file either. This says nothing about vite.config.ts; run the test again once they arrive, or on another computer.", { cause: e });
      }
    };
    await heard();
    for (let round = 0; round < 3; round++) {
      built.forEach(write);
      await heard();
    }
    expect([...new Set(reloads)]).toEqual(["relay/page.html"]);
  } finally {
    control.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
