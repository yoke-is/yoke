// ⌘K narrowed by is:thread, with:@name and the toggles, by keyboard and by mouse, in Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/paletteFilters.check.mjs [OUT_DIR]
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

assert.ok(process.env.YOKE_MOCK_URL, "Run this through scripts/check-ui.py.");
const out = process.argv[2] ?? "/tmp/palette-filters";
mkdirSync(out, { recursive: true });
const ID = "01SEEDLOCAL";
const quote = (id) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: "Owner", text: "Planning" })}\n[End quoted Yoke message]`;
const now = Date.now();
const kim = { id: "zz-kim", name: "Kimberly Test", role: "guest" };
const sent = (id, ago, text, more = {}) => ({ type: "sent", id, at: now - ago * 1000, text, to: ID, label: "AD", ...more });
const filler = Array.from({ length: 4000 }, (_, i) => [sent(`f${i}`, 90_000 - i * 2, `Older note ${i}`), { type: "reply", id: `f${i}`, at: now - (90_000 - i * 2) * 1000 + 500, file: `f${i}.md`, seq: null, is_final: true, text: `Noted ${i}` }]).flat();
const talk = [
  sent("plan", 500, "zebra launch plan: https://plow.co/plan"),
  { type: "reply", id: "plan", at: now - 490_000, file: "plan.md", seq: null, is_final: true, text: "zebra plan read, two things are left" },
  sent("kims", 400, "zebra copy looks good", { author: kim, context: quote("plan") }),
  sent("alone", 300, "zebra lunch on Friday?", { author: kim }),
];

async function run(engine, width) {
  const name = `${engine.name()}-${width}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 820 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    await page.addInitScript(([id, events]) => {
      const KEY = `yoke-mock-thread-${id}`;
      let value = JSON.stringify(events);
      const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
      Storage.prototype.getItem = function (k) { return k === KEY ? value : get.call(this, k); };
      Storage.prototype.setItem = function (k, v) { if (k === KEY) value = v; else set.call(this, k, v); };
    }, [ID, [...filler, ...talk]]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin&update=none&calm`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await page.evaluate(async () => { window.__chat = (await import("/src/chat.ts")).chat; });
    await page.waitForFunction((id) => window.__chat.threads.get(id)?.some((e) => e.id === "alone"), ID);
    await page.keyboard.press("Meta+k");
    const input = page.locator('.command-palette [role="combobox"]');
    const found = () => page.locator('.command-results [aria-label="Messages"] .command-snippet').allTextContents();
    const pressed = () => page.locator('.command-filter[aria-pressed="true"]').allTextContents();
    const expectFound = async (n, why) => assert.equal((await found()).length, n, `${name}: ${why}: ${JSON.stringify(await found())}`);
    const clear = page.getByRole("button", { name: "Clear", exact: true });

    await input.fill("zebra");
    await expectFound(4, "no filter");
    assert.equal(await clear.isVisible(), false, "no Clear without a filter");
    await page.screenshot({ path: `${out}/${name}-1-search.png` });
    await input.fill("zebra is:thread");
    await expectFound(3, "is:thread leaves out the message with no replies");
    assert.deepEqual(await pressed(), ["Threads only"]);
    await input.fill("zebra with:@kimb");
    await expectFound(3, "with: a name being typed keeps Kimberly's thread");
    await input.fill("zebra with:@nobody");
    assert.equal(await page.locator(".command-status").innerText(), "No matching messages.");

    // The mouse: the typing stays in the search box.
    await input.fill("zebra with:@kimberly-test");
    await page.getByRole("button", { name: "Has a link" }).click();
    await expectFound(1, "with: and Has a link together");
    assert.ok(await input.evaluate((x) => x === document.activeElement), "a press on a toggle keeps the search focused");
    await page.screenshot({ path: `${out}/${name}-2-filtered.png` });
    await clear.click();
    assert.equal(await input.inputValue(), "zebra");
    assert.deepEqual(await pressed(), []);
    await expectFound(4, "after Clear");

    // The keyboard: Tab to each, Space or Enter presses it, and the arrows go back to the results.
    const on = () => page.evaluate(() => document.activeElement.getAttribute("aria-label") ?? document.activeElement.textContent);
    const stops = [];
    await page.keyboard.press("Tab");
    await page.keyboard.press("Space");
    await expectFound(1, "From me by keyboard");
    assert.equal(await on(), "From me", "the pressed toggle keeps the focus");
    for (let i = 0; i < 7; i++) { stops.push(await on()); await page.keyboard.press("Tab"); }
    assert.deepEqual(stops, ["From me", "Includes me", "Has a link", "Threads only", "In Activity", "Clear", "Close command palette"]);
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    const ring = await clear.evaluate((x) => getComputedStyle(x).outlineStyle);
    assert.notEqual(ring, "none", "a focused button shows its ring");
    await page.keyboard.press("Enter");
    assert.equal(await on(), "Search commands", "Clear gives the keyboard back to the search");
    await expectFound(4, "after Clear by keyboard");
    const bar = page.locator(".command-filters");
    assert.ok((await bar.ariaSnapshot()).includes('group "Filter messages"'));

    // No words: every message a filter keeps, on a long chat, soon enough to type against.
    await input.fill("");
    const ms = [];
    for (const f of ["Threads only", "Includes me", "From me"]) ms.push(await page.evaluate((f) => {
      const b = [...document.querySelectorAll(".command-filter")].find((x) => x.textContent === f);
      const s = performance.now(); b.click(); void document.body.offsetHeight; return Math.round(performance.now() - s);
    }, f));
    console.log(`${name}: ms per toggle over 8,000 messages: ${ms.join(" ")}`);
    assert.ok(Math.max(...ms) < 1000, `slow: ${ms}`);
    assert.equal(await page.locator(".command-status").innerText(), "Showing the newest 50 matches.");
    const spill = await page.evaluate(() => { const p = document.querySelector(".command-palette").getBoundingClientRect(); return [...document.querySelectorAll(".command-filters button:not([hidden]), .command-hint")].filter((b) => { const r = b.getBoundingClientRect(); return r.left < p.left || r.right > p.right || r.height < 12; }).length; });
    assert.equal(spill, 0, "every button is inside the box");
    await page.screenshot({ path: `${out}/${name}-3-no-words.png` });

    // Enter opens the message found.
    await clear.click();
    await input.fill("two things is:thread");
    await expectFound(1, "the agent's reply");
    await page.keyboard.press("Enter");
    await page.locator('[data-msg="plan#0"]').first().waitFor();
    assert.deepEqual(errors, []);
    console.log(`ok ${name}`);
  } finally {
    await browser.close();
  }
}
await Promise.all([[chromium, 1280], [chromium, 420], [webkit, 1280]].map(([e, w]) => run(e, w)));
