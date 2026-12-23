// Idle-cost benchmark: replays a real project thread in the dev mock and measures what the
// window spends while nobody touches it, so a performance fix is measured the same way each time.
//
//   node dev/benchThread.mjs <thread.jsonl> [--log] [--idle 30] [--profile out.cpuprofile] [--url URL] [--no-keep] [--no-batch]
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
//   draws5s    how many times the thread column was rebuilt in the first 5 s after navigation
//   longTasks  main-thread tasks over 50 ms from navigation to then, as "start+duration" ms
//   redrawP50Ms / buildP50Ms  median of 11 forced whole-window renders (with layout), and of
//              11 builds of the chat view alone; the rest of a redraw is style and layout
//   switchP50Ms  median of 5 switches into the thread's project from another, to the next frame
//   keptTurns  "kept/drawn": chat turns that are the same element before and after the measured
//              redraw. Read it before an A/B of keeping turns: a cache that misses gains nothing
// --drawn N presses Show earlier until at least N turns are drawn before measuring, to see how a
//   redraw grows with the turns it draws (with --no-keep, each redraw builds them all).
// --no-keep rebuilds every chat turn on each draw (keepTurns off), for a before/after in one build.
// --no-batch redraws for each background read at the next frame (SOON_BATCH 0, the mock's ?nobatch).
// --why [S] adds `why`: each render() call in the first S seconds (default 5) after page load, as
//   "ms[ soon] caller < its caller", to see which launch reads land in separate frames.
//   Uses a dev-only hook in render(); production builds don't have it.
//   drawsWithMessages  of draws5s, those with messages in them (each a full build without kept turns)
import { chromium } from "playwright-core";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "vite";
import { openAgentLog } from "./openAgentLog.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const file = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.match(/^--(idle|profile|url|drawn)$/) && !(args[i - 1] === "--why" && /^\d+$/.test(a)));
const why = flag("--why") ? Number(/^\d+$/.test(args[args.indexOf("--why") + 1] ?? "") ? args[args.indexOf("--why") + 1] : 5) : 0;
if (!file) throw new Error("usage: node dev/benchThread.mjs <thread.jsonl> [--log] [--idle 30] [--profile out.cpuprofile] [--url URL] [--why [S]] [--drawn N]");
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
    window.__draws = 0;
    window.__drawsWithMessages = 0;
    window.__longTasks = [];
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__longTasks.push(`${Math.round(e.startTime)}+${Math.round(e.duration)}`); }).observe({ type: "longtask", buffered: true });
    new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.classList?.contains("col") && m.target.classList?.contains("thread")) { window.__draws++; if (n.querySelector("[data-msg]")) window.__drawsWithMessages++; } })
      .observe(document, { childList: true, subtree: true });
  });
  if (why) await page.addInitScript((seconds) => {
    window.__why = [];
    // Frames: this hook, render(), then whoever called it.
    const frame = (line) => line?.trim().replace(/^at /, "").replace(/https?:\/\/[^/]+\//, "").replace(/\?[^:)]*/, "");
    window.__renderWhy = (soon) => {
      const t = performance.now();
      if (t > seconds * 1000) return;
      const stack = new Error().stack.split("\n").slice(3, 5).map(frame).filter(Boolean);
      window.__why.push(`${Math.round(t)}${soon ? " soon" : ""} ${stack.join(" < ")}`);
    };
  }, why);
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
  await page.goto(`${base}/dev/mock.html?signedin=1&silent=1&update=none${flag("--no-batch") ? "&nobatch" : ""}`);
  await page.locator(".thread .msg").first().waitFor({ state: "attached" });
  let list = ".thread";
  if (log) {
    await openAgentLog(page);
    await page.locator(".agent-chat-log details").first().waitFor({ state: "attached" });
    list = ".agent-chat-log";
  }
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r))));
  const openMs = Date.now() - t0;
  await page.waitForTimeout(Math.max(2000, 5000 - openMs, why * 1000 - openMs));
  const launch = await page.evaluate(() => ({ draws5s: window.__draws, drawsWithMessages: window.__drawsWithMessages, longTasks: window.__longTasks.slice(), ...(window.__why ? { why: window.__why.slice() } : {}) }));
  const drawn = Number(option("--drawn", "0"));
  for (let i = 0; drawn && i < 200 && (await page.locator(".thread .msg").count()) < drawn; i++) {
    const earlier = page.getByRole("button", { name: /^Show \d+ earlier/ }).first();
    if (!(await earlier.count())) {
      console.error(`--drawn ${drawn}: the thread has only ${await page.locator(".thread .msg").count()} turns`);
      break;
    }
    await earlier.click();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r))));
  }
  if (flag("--no-keep")) await page.evaluate(async () => { (await import("/src/components/chatView.ts")).keepTurns.on = false; });
  const shape = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const rows = sel === ".thread" ? el.querySelectorAll(".msg").length : el.children.length;
    return { rows, nodes: el.getElementsByTagName("*").length, total: document.getElementsByTagName("*").length };
  }, list);
  // The app module the page already loaded, so this render is the app's own.
  const redraw = await page.evaluate(async () => {
    const { render } = await import("/src/app.ts");
    const before = new Set(document.querySelectorAll(".thread .msg"));
    const start = performance.now();
    render();
    void document.body.offsetHeight;
    const ms = performance.now() - start;
    const after = [...document.querySelectorAll(".thread .msg")];
    return { ms, keptTurns: `${after.filter((m) => before.has(m)).length}/${after.length}` };
  });
  const split = log ? {} : await page.evaluate(async () => {
    const app = await import("/src/app.ts");
    const { chatView } = await import("/src/components/chatView.ts");
    const med = (f, n = 11) => { const a = []; for (let i = 0; i < n; i++) { const s = performance.now(); f(); a.push(performance.now() - s); } return +a.sort((x, y) => x - y)[n >> 1].toFixed(1); };
    const redrawP50Ms = med(() => { app.render(); void document.body.offsetHeight; });
    const p = app.selectedProject();
    const buildP50Ms = med(() => chatView(p));
    app.render();
    const other = app.state.projects.find((x) => x.id !== p.id);
    const switches = [];
    for (let i = 0; other && i < 5; i++) {
      app.select(other.id);
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
      const s = performance.now();
      app.select(p.id);
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
      switches.push(performance.now() - s);
    }
    return { redrawP50Ms, buildP50Ms, switchP50Ms: switches.length ? +switches.sort((x, y) => x - y)[2].toFixed(1) : null };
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
  console.log(JSON.stringify({ log, openMs, keep: !flag("--no-keep"), batch: !flag("--no-batch"), redrawMs: +redraw.ms.toFixed(1), keptTurns: redraw.keptTurns, ...split, ...launch, ...shape, idleS: idle, taskS: d("TaskDuration"), layoutS: d("LayoutDuration"), styleS: d("RecalcStyleDuration"), scriptS: d("ScriptDuration"), layouts: d("LayoutCount"), errors: errors.slice(0, 3) }));
} finally {
  await browser.close();
  await server?.close();
}
