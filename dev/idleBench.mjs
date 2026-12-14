// How busy the window is while it sits idle: loads the dev mock in headless Chrome, waits,
// then reads Chrome's main-thread counters over an idle stretch. With --profile it also takes
// a CPU profile and says which callers of the whole-window redraw (`render` in app.ts) used
// the time, which is how a redraw that runs whether or not anything changed shows up.
//
//   python3 scripts/check-ui.py -- node dev/idleBench.mjs --thread ~/Library/Application\ Support/is.yoke.app/threads/ID.jsonl --project ID --idle 30 --runs 2
//
// check-ui.py starts the dev mock on a free port and passes it in YOKE_MOCK_URL; with a mock
// already running, give --port instead. A real board makes the board reads realistic: put a
// `bd list --json --all` dump in dev/beads.local.json (not in git) and delete it afterwards.
//
// --thread replays a real project thread (one ChatEvent per line) as the mock's first project,
// read in this process only: nothing is written or sent anywhere. Without it the thread is
// --messages synthetic question/answer pairs (default 2000). --project is the thread's own
// project id, rewritten to the mock's. --show-agent-chats turns on agent conversations.
// Results vary with machine load: compare runs taken back to back.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";

const { values: o } = parseArgs({
  options: {
    port: { type: "string", default: "1420" },
    thread: { type: "string" },
    project: { type: "string" },
    messages: { type: "string", default: "2000" },
    idle: { type: "string", default: "30" },
    runs: { type: "string", default: "1" },
    label: { type: "string", default: "" },
    profile: { type: "boolean", default: false },
    "show-agent-chats": { type: "boolean", default: false },
    chrome: { type: "string", default: process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
  },
});
const MOCK_ID = "01SEEDLOCAL";
const KEY = `yoke-mock-thread-${MOCK_ID}`;
const idleMs = Number(o.idle) * 1000;

function threadJson() {
  if (o.thread) {
    const lines = readFileSync(o.thread, "utf8").split("\n").filter(Boolean);
    const raw = `[${lines.join(",")}]`;
    return o.project ? raw.replaceAll(o.project, MOCK_ID) : raw;
  }
  const now = Date.now(), n = Number(o.messages), ev = [];
  for (let i = 0; i < n; i++) {
    const at = now - (n - i) * 120_000, id = `BENCH${String(i).padStart(6, "0")}`;
    ev.push({ type: "sent", id, at, text: `Question ${i}: please look at **item ${i}** and \`code ${i}\``, to: MOCK_ID, label: "AD" });
    ev.push({ type: "reply", id, at: at + 60_000, file: `${id}.md`, seq: null, is_final: true,
      text: `Answer ${i}.\n\n- a [link](https://example.com/${i})\n- another line\n\n| a | b |\n|---|---|\n| ${i} | ${i * 2} |\n\n\`\`\`ts\nconst x = ${i};\n\`\`\`` });
  }
  return JSON.stringify(ev);
}

/** Time under each caller of app.ts's render, from a CPU profile. */
function redrawsByCaller(profile) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const dt = new Map();
  profile.samples.forEach((s, i) => dt.set(s, (dt.get(s) ?? 0) + (profile.timeDeltas[i] ?? 0)));
  const name = (n) => `${n.callFrame.functionName || "(anonymous)"} ${n.callFrame.url.split("/").pop().split("?")[0]}:${n.callFrame.lineNumber + 1}`;
  const out = new Map();
  for (const [id, t] of dt) {
    // The outermost app.ts render on this stack, and whatever called it.
    let cur = id, caller = null;
    while (cur !== undefined) {
      const n = byId.get(cur);
      if (n.callFrame.functionName === "render" && /\/app\.ts/.test(n.callFrame.url)) caller = byId.get(parent.get(cur));
      cur = parent.get(cur);
    }
    if (caller) out.set(name(caller), (out.get(name(caller)) ?? 0) + t);
  }
  return Object.fromEntries([...out].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v / 1000)]));
}

async function run(thread) {
  const browser = await chromium.launch({ headless: true, executablePath: o.chrome });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    // The thread is served from memory: it is larger than localStorage allows.
    await ctx.addInitScript(({ key, thread, show }) => {
      let value = thread;
      const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
      Storage.prototype.getItem = function (k) { return k === key ? value : get.call(this, k); };
      Storage.prototype.setItem = function (k, v) { if (k === key) { value = v; return; } return set.call(this, k, v); };
      if (show) set.call(localStorage, "yoke.show-agent-chats.local-host", "true");
    }, { key: KEY, thread, show: o["show-agent-chats"] });
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Performance.enable");
    const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
    const t0 = Date.now();
    await page.goto(`${process.env.YOKE_MOCK_URL ?? `http://localhost:${o.port}/dev/mock.html`}?update=none`);
    await page.waitForSelector("main", { timeout: 120_000 });
    const loadMs = Date.now() - t0;
    await page.waitForTimeout(3000);
    if (o.profile) {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 500 });
      await cdp.send("Profiler.start");
    }
    const m0 = await metrics();
    await page.waitForTimeout(idleMs);
    const m1 = await metrics();
    const ms = (k) => Math.round((m1[k] - m0[k]) * 1000);
    const result = { label: o.label, idleSec: idleMs / 1000, loadMs, taskMs: ms("TaskDuration"), layoutMs: ms("LayoutDuration"), styleMs: ms("RecalcStyleDuration"), scriptMs: ms("ScriptDuration"), domNodes: await page.evaluate(() => document.getElementsByTagName("*").length) };
    if (o.profile) result.redrawMsByCaller = redrawsByCaller((await cdp.send("Profiler.stop")).profile);
    return result;
  } finally {
    await browser.close();
  }
}

const thread = threadJson();
for (let i = 0; i < Number(o.runs); i++) console.log(JSON.stringify(await run(thread)));
