// Which functions make the window's garbage: loads the dev mock in headless Chrome, opens a
// view, lets it settle, then samples every allocation over an idle stretch, including objects
// the garbage collector has already freed, and ranks the call sites by MB per minute.
//
//   python3 scripts/check-ui.py --timeout 300 -- node dev/allocProfile.mjs --view board --seconds 120
//
// Use this, not RSS, to find a memory leak or churn. A webview's resident size moves in a GC
// sawtooth: a 90 s RSS delta on the live app read as an 8 MB/min leak that was ~1.3 MB/min
// over 2 h, and headless RSS swings ±300 MB under machine load even after a forced GC, so
// A/B runs on RSS come out as noise. Allocation rate by caller is steady enough to compare.
// On the installed app, read WebKit Malloc's allocated vs frag from `footprint -p PID` or
// `vmmap -summary PID` on its WebContent process, twice a few minutes apart (read-only).
//
// --realthread replays dev/thread.local.jsonl (a real threads/<id>.jsonl, not in git); real
// data matters, the default fixture is small. Results vary with machine load: compare runs
// taken back to back.
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";

const { values: o } = parseArgs({
  options: {
    view: { type: "string", default: "chat" },
    seconds: { type: "string", default: "120" },
    settle: { type: "string", default: "15" },
    top: { type: "string", default: "14" },
    realthread: { type: "boolean", default: false },
  },
});
const secs = Number(o.seconds);
const perMin = (bytes) => (bytes / 1e6 / (secs / 60)).toFixed(1);

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(120_000);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("HeapProfiler.enable");
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none${o.realthread ? "&realthread" : ""}`);
  await page.locator(".window").waitFor();
  await page.evaluate(async (v) => (await import("/src/app.ts")).setView(v), o.view);
  await page.waitForTimeout(Number(o.settle) * 1000);
  await cdp.send("HeapProfiler.startSampling", { samplingInterval: 16384, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  await page.waitForTimeout(secs * 1000);
  const { profile } = await cdp.send("HeapProfiler.stopSampling");

  // Self size per call site, keyed by the innermost three frames so a shared helper is split by caller.
  const bySite = new Map();
  let total = 0;
  const walk = (node, stack) => {
    const f = node.callFrame;
    const frame = `${f.functionName || "(anonymous)"} ${f.url.split("/").slice(-2).join("/").split("?")[0]}:${f.lineNumber + 1}`;
    const here = [...stack, frame];
    total += node.selfSize;
    if (node.selfSize) {
      const key = here.slice(-3).reverse().join(" < ");
      bySite.set(key, (bySite.get(key) ?? 0) + node.selfSize);
    }
    for (const child of node.children) walk(child, here);
  };
  walk(profile.head, []);
  console.log(`${o.view}: ${perMin(total)} MB/min allocated over ${secs} s`);
  for (const [site, bytes] of [...bySite].sort((a, b) => b[1] - a[1]).slice(0, Number(o.top))) console.log(perMin(bytes).padStart(7), site);
} finally {
  await browser.close();
}
