// Idle-cost benchmark: replays a real project thread in the dev mock and measures what the
// window spends while nobody touches it, so a performance fix is measured the same way each time.
//
//   node dev/benchThread.mjs <thread.jsonl> [--log] [--idle 30] [--profile out.cpuprofile] [--url URL]
//
// <thread.jsonl> is a project's thread file from ~/Library/Application Support/is.yoke.app/threads/.
// It is read locally and served only to the headless page; keep copies of it out of the repo.
// Without --url or YOKE_MOCK_URL (set by `python3 scripts/check-ui.py -- node dev/benchThread.mjs …`)
// the script starts its own Vite server on a free port and stops it after.
// --log opens the agent-to-agent chat log before measuring. Prints one JSON line:
//   openMs     time from page load to the thread (or log) on screen
//   redrawMs   one forced whole-window render, including the layout it causes
//   rows/nodes children and elements in the measured list; total: elements in the document
//   taskS/layoutS/styleS/scriptS  main-thread seconds spent over the idle window (CDP Performance)
import { chromium } from "playwright-core";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "vite";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const file = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.match(/^--(idle|profile|url)$/));
if (!file) throw new Error("usage: node dev/benchThread.mjs <thread.jsonl> [--log] [--idle 30] [--profile out.cpuprofile] [--url URL]");
const idle = Number(option("--idle", "30"));
const profile = option("--profile", null);
const log = flag("--log");

// The mock keeps the seeded project's thread in localStorage, which can't hold a long one such
// as a real 14.8 MB thread, so the page reads it from this route instead.
const events = `[${readFileSync(file, "utf8").trim().split("\n").filter(Boolean).join(",")}]`;
const given = option("--url", null) ?? process.env.YOKE_MOCK_URL?.replace(/\/dev\/mock\.html.*$/, "") ?? null;
const server = given ? null : await createServer({ server: { port: 0, strictPort: false }, logLevel: "error" });
if (server) await server.listen();
const base = given ?? `http://localhost:${server.httpServer.address().port}`;
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(120_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/__bench_thread", (r) => r.fulfill({ body: events, contentType: "application/json" }));
  await page.addInitScript(() => {
    const KEY = "yoke-mock-thread-01SEEDLOCAL";
    const x = new XMLHttpRequest();
    x.open("GET", "/__bench_thread", false);
    x.send();
    let value = x.responseText;
    const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
    Storage.prototype.getItem = function (k) { return k === KEY ? value : get.call(this, k); };
    Storage.prototype.setItem = function (k, v) { if (k === KEY) value = v; else set.call(this, k, v); };
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  const t0 = Date.now();
  await page.goto(`${base}/dev/mock.html?signedin=1&silent=1&update=none`);
  await page.locator(".thread .msg").first().waitFor({ state: "attached" });
  let list = ".thread";
  if (log) {
    await page.locator(".agent-log-toggle").click();
    await page.locator(".agent-chat-log details").first().waitFor({ state: "attached" });
    list = ".agent-chat-log";
  }
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r))));
  const openMs = Date.now() - t0;
  await page.waitForTimeout(2000);
  const shape = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const rows = sel === ".thread" ? el.querySelectorAll(".msg").length : el.children.length;
    return { rows, nodes: el.getElementsByTagName("*").length, total: document.getElementsByTagName("*").length };
  }, list);
  // The app module the page already loaded, so this render is the app's own.
  const redrawMs = await page.evaluate(async () => {
    const { render } = await import("/src/app.ts");
    const start = performance.now();
    render();
    void document.body.offsetHeight;
    return performance.now() - start;
  });
  if (profile) {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.start");
  }
  const a = await metrics();
  await page.waitForTimeout(idle * 1000);
  const b = await metrics();
  if (profile) writeFileSync(profile, JSON.stringify((await cdp.send("Profiler.stop")).profile));
  const d = (k) => +(b[k] - a[k]).toFixed(2);
  console.log(JSON.stringify({ log, openMs, redrawMs: +redrawMs.toFixed(1), ...shape, idleS: idle, taskS: d("TaskDuration"), layoutS: d("LayoutDuration"), styleS: d("RecalcStyleDuration"), scriptS: d("ScriptDuration"), layouts: d("LayoutCount"), errors: errors.slice(0, 3) }));
} finally {
  await browser.close();
  await server?.close();
}
