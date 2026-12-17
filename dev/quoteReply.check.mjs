// python3 scripts/check-ui.py -- node dev/quoteReply.check.mjs
// Selecting words in a thread message shows a reply icon at their right end; clicking it quotes them in the composer.
import { chromium } from "playwright-core";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedThread } from "./threadFixture.mjs";

const out = process.env.YOKE_SCREENSHOTS ?? join(tmpdir(), "yoke-quote-reply");
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/dev/voice-events.json*", (route) => route.fulfill({ contentType: "application/javascript", body: "export default [];" }));
  await seedThread(page, []);
  await page.goto(process.env.YOKE_MOCK_URL + "?silent&voice&signedin=1&update=none");
  await page.waitForSelector("html[data-mock-ready]");
  await page.locator(".thread [data-msg]").first().waitFor({ state: "attached" });
  const words = page.locator(".thread .msg[data-msg] p").filter({ hasText: /^Answer 147, first paragraph/ });
  await words.waitFor();
  await words.scrollIntoViewIfNeeded();
  const box = await words.boundingBox();
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 5, y);
  await page.waitForTimeout(300);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.min(box.width - 2, 220), y, { steps: 12 });
  await page.waitForTimeout(100);
  await page.mouse.up();
  const chosen = await page.evaluate(() => window.getSelection().toString());
  assert(chosen.trim(), "something is selected");
  const icon = page.locator(".yk-quote-reply");
  await icon.waitFor();
  const at = await icon.boundingBox();
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? "after"}-selection.png`, clip: { x: Math.max(0, box.x - 40), y: Math.max(0, box.y - 60), width: 760, height: 180 } });
  assert(at.x >= box.x, "the icon sits toward the selection's right end");
  await icon.click();
  await icon.waitFor({ state: "detached" });
  const composer = page.locator(".composer-wrap .vc-text");
  await page.waitForFunction(() => document.querySelector(".composer-wrap .vc-text")?.value);
  const value = await composer.evaluate((el) => el.value);
  assert.equal(value, chosen.trim().split(/\r?\n/).map((l) => (l.trim() ? `> ${l.trimEnd()}` : ">")).join("\n") + "\n\n");
  assert.equal(await composer.evaluate((t) => [t.selectionStart, document.activeElement === t]).then(String), `${value.length},true`);
  await page.keyboard.type("Yes, ship it.");
  assert.equal(await composer.evaluate((el) => el.value), value + "Yes, ship it.");
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? "after"}-composer.png` });
  assert.deepEqual(errors, []);
  console.log("quote reply check passed:", out);
} finally { await browser.close(); }
