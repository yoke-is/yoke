// ⌘K finds a past chat message in a long thread and opens the chat at it.
//
//   python3 scripts/check-ui.py -- node dev/paletteMessages.check.mjs [OUT_DIR]
//
// Seeds the mock's local project with 8,000 events (4,000 messages and their replies), the oldest
// holding the only "aurora" in the thread, so the message is far outside the drawn window. Types the
// query a key at a time, timing each search and redraw, screenshots the results, presses Enter, and
// checks that the message is drawn, highlighted and inside the chat's visible area.
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const out = process.argv[2] ?? "/tmp/palette-messages";
mkdirSync(out, { recursive: true });
const url = process.env.YOKE_MOCK_URL;
if (!url) throw new Error("run through scripts/check-ui.py, which sets YOKE_MOCK_URL");

const PAIRS = 4000;
const t0 = Date.UTC(2026, 10, 1);
const events = [];
for (let i = 0; i < PAIRS; i++) {
  const text = i === 0 ? "Can you check the aurora dashboard numbers before Friday?" : `Status ${i}: build ${i % 97} passed, deploy queued for review number ${i}`;
  events.push({ type: "sent", id: `m${i}`, at: t0 + i * 60_000, text, to: "01SEEDLOCAL", label: "AD" });
  events.push({ type: "reply", id: `m${i}`, at: t0 + i * 60_000 + 30_000, file: `r${i}`, seq: 0, is_final: true, text: `Done with item ${i}. Nothing else changed in this pass.` });
}
const body = JSON.stringify(events);

const browser = await chromium.launch({ headless: true });
let failed = false;
const check = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed = true; };
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/__palette_thread", (r) => r.fulfill({ body, contentType: "application/json" }));
  await page.addInitScript(() => {
    const KEY = "yoke-mock-thread-01SEEDLOCAL";
    const x = new XMLHttpRequest();
    x.open("GET", "/__palette_thread", false);
    x.send();
    let value = x.responseText;
    const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
    Storage.prototype.getItem = function (k) { return k === KEY ? value : get.call(this, k); };
    Storage.prototype.setItem = function (k, v) { if (k === KEY) value = v; else set.call(this, k, v); };
  });
  await page.goto(`${url}?signedin=1&silent=1&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator(".thread .msg").first().waitFor({ state: "attached" });
  check(await page.locator('[data-msg="m0"]').count() === 0, "the oldest message starts outside the drawn window");

  await page.keyboard.press("Meta+k");
  const input = page.locator('.command-palette [role="combobox"]');
  await input.waitFor();
  // Each key: the input event's search and redraw, timed in the page.
  const times = [];
  for (const ch of "aurora") {
    times.push(await page.evaluate((c) => {
      const el = document.querySelector('.command-palette [role="combobox"]');
      el.value += c;
      const s = performance.now();
      el.dispatchEvent(new Event("input"));
      void document.body.offsetHeight;
      return performance.now() - s;
    }, ch));
  }
  console.log(`per-key search+draw ms: ${times.map((t) => t.toFixed(1)).join(" ")} (first key builds the index)`);
  // Generous bounds for a loaded shared Mac: the point is per key, not per thread length.
  check(Math.max(...times.slice(1)) < 200, "every key after the first searches and draws in under 200 ms");
  const rows = page.locator('.command-results [aria-label="Messages"] .command-option');
  check(await rows.count() === 1, "one message matches");
  check(await rows.first().locator("mark").textContent() === "aurora", "the match is marked");
  await page.screenshot({ path: `${out}/palette-messages.png` });

  const jumpMs = await page.evaluate(() => new Promise((done) => {
    const s = performance.now();
    document.querySelector('.command-palette [role="combobox"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const wait = () => document.querySelector('.thread [data-msg="m0"]') ? requestAnimationFrame(() => done(performance.now() - s)) : requestAnimationFrame(wait);
    wait();
  }));
  console.log(`Enter to the message drawn: ${jumpMs.toFixed(0)} ms, ${await page.locator(".thread .msg").count()} messages drawn`);
  await page.waitForTimeout(400);
  const seen = await page.evaluate(() => {
    const m = document.querySelector('.thread [data-msg="m0"]');
    const box = m.getBoundingClientRect(), view = document.querySelector(".thread").getBoundingClientRect();
    return { shown: m.classList.contains("shown"), inside: box.top >= view.top && box.bottom <= view.bottom, palette: !!document.querySelector(".command-palette") };
  });
  check(jumpMs < 5000, "the message is drawn within 5 s of Enter (all 8,000 drawn took about a minute)");
  check(!seen.palette, "the palette closed");
  check(seen.shown, "the message is highlighted");
  check(seen.inside, "the message is inside the chat's visible area");
  await page.screenshot({ path: `${out}/palette-opened-message.png` });
  // Reading down to the end of that window isn't reaching the newest message: a redraw keeps it.
  const kept = await page.evaluate(async () => {
    const t = document.querySelector(".thread");
    t.scrollTop = t.scrollHeight;
    t.dispatchEvent(new Event("scroll"));
    (await import("/src/app.ts")).render();
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50)));
    return { m0: !!document.querySelector('.thread [data-msg="m0"]'), later: document.querySelector(".chat-later")?.textContent ?? null, drawn: document.querySelectorAll(".thread .msg").length };
  });
  console.log(`after scrolling to the window's end: ${JSON.stringify(kept)}`);
  check(kept.m0 && !!kept.later, "scrolling to the end of that window keeps it, with Show later below");
  // Show later adds a page below and leaves the reader where they were, not at its end.
  const stay = await page.evaluate(async () => {
    const t = document.querySelector(".thread");
    const before = t.scrollTop, fromEndBefore = t.scrollHeight - t.scrollTop - t.clientHeight, drawnBefore = document.querySelectorAll(".thread .msg").length;
    document.querySelector(".chat-later").click();
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 300)));
    return { before, after: t.scrollTop, fromEndBefore, fromEnd: t.scrollHeight - t.scrollTop - t.clientHeight, drawnBefore, drawn: document.querySelectorAll(".thread .msg").length };
  });
  console.log(`after Show later: ${JSON.stringify(stay)}`);
  check(stay.drawn > stay.drawnBefore && stay.fromEnd > stay.fromEndBefore, "Show later adds messages below");
  check(Math.abs(stay.after - stay.before) < 2, "Show later keeps the reader's place");
  check(!errors.length, `no page errors${errors.length ? `: ${errors.join("; ")}` : ""}`);
} finally {
  await browser.close();
}
console.log(`screenshots in ${out}`);
process.exit(failed ? 1 : 0);
