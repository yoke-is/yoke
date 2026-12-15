// Compare Board open-to-cards cost using a real, local-only `bd list --json --all
// --limit 0` dump. Never commit the dump or include its task text in benchmark output.
//
//   bd -C /path/to/project list --json --all --limit 0 > dev/beads.local.json
//   DELAY=1000 RUNS=5 node dev/boardBench.mjs [path/to/dump.json]
//
// DELAY is milliseconds spent serving each beads_list fixture fetch, standing in
// for bd latency. Each run uses a fresh browser context (cold Board cache), then
// returns to Chat and reopens Board (warm cache). Render-only forces layout after
// the app's own render. Open timings include two animation frames for paint.
// Prints a fixture fingerprint, raw samples and median/min/max milliseconds.
// Uses YOKE_MOCK_URL from check-ui.py when supplied; otherwise owns a free-port
// Vite server. Only the dev mock runs, never a native Yoke window.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const delayMs = Number(process.env.DELAY ?? 1000);
const runs = Number(process.env.RUNS ?? 5);
if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 60_000) throw new Error("DELAY must be 0–60000 milliseconds");
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("RUNS must be a positive integer");
if (process.argv.length > 3) throw new Error("usage: DELAY=1000 RUNS=5 node dev/boardBench.mjs [dump.json]");
const body = readFileSync(process.argv[2] ?? "dev/beads.local.json", "utf8");
const beads = JSON.parse(body);
if (!Array.isArray(beads) || !beads.some(b => b && b.issue_type !== "epic" && typeof b.id === "string")) {
  throw new Error("Expected a bd list --json array containing at least one task");
}
const fixtureSha256 = createHash("sha256").update(body).digest("hex");
const given = process.env.YOKE_MOCK_URL?.replace(/\/dev\/mock\.html.*$/, "");
let server, browser;
const samples = [];
try {
  if (!given) {
    server = await createServer({ server: { port: 0, strictPort: false }, logLevel: "error" });
    await server.listen();
  }
  const base = given ?? `http://localhost:${server.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  for (let run = 0; run < runs; run++) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(120_000);
      const errors = [];
      page.on("pageerror", error => errors.push(String(error)));
      let requests = 0;
      await page.route("**/dev/beads.local.json?*", async route => {
        requests++;
        await new Promise(resolve => setTimeout(resolve, delayMs));
        await route.fulfill({ body, contentType: "application/json" });
      });
      await page.goto(`${base}/dev/mock.html?signedin=1&silent=1&update=none`);
      await page.locator(".app-bar").waitFor();
      await page.evaluate(async () => (await import("/src/app.ts")).setView("chat"));
      const open = async () => {
        await page.evaluate(async () => {
          const app = await import("/src/app.ts");
          window.__boardBenchStart = performance.now();
          app.setView("board");
        });
        await page.locator(".board-view .card").first().waitFor({ state: "visible" });
        return page.evaluate(async () => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return performance.now() - window.__boardBenchStart;
        });
      };
      const firstOpenMs = await open();
      await page.evaluate(async () => (await import("/src/app.ts")).setView("chat"));
      const reopenMs = await open();
      const renderOnlyMs = await page.evaluate(async () => {
        const app = await import("/src/app.ts");
        const start = performance.now();
        app.render();
        void document.body.offsetHeight;
        return performance.now() - start;
      });
      const cards = await page.locator(".board-view .card").count();
      if (!requests) throw new Error("Board did not fetch the supplied fixture");
      if (errors.length) throw new Error(`Mock page failed: ${errors.join("; ")}`);
      samples.push({ run: run + 1, firstOpenMs, reopenMs, renderOnlyMs, cards, requests });
    } finally {
      await context.close();
    }
  }
  const summary = Object.fromEntries(["firstOpenMs", "reopenMs", "renderOnlyMs"].map(key => {
    const values = samples.map(sample => sample[key]).sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
    return [key, { median, min: values[0], max: values.at(-1) }];
  }));
  console.log(JSON.stringify({ fixtureSha256, beads: beads.length, delayMs, runs, viewport: [1440, 1000], samples, summary }));
} finally {
  await browser?.close();
  await server?.close();
}
