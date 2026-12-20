// python3 scripts/check-ui.py -- node dev/quoteReply.check.mjs
// Selecting words in a thread message shows a reply icon at their right end, which follows a Shift+arrow
// extension and the thread's scrolling; clicking it quotes them in the composer.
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
  let box, y, chosen = "", got = "";
  // The thread redraws a few times as the page settles, and a redraw mid-drag drops the selection
  // being made (removed nodes collapse it), so a drag it swallowed is made again.
  for (let attempt = 0; attempt < 5 && !chosen.trim(); attempt++) {
    if (attempt) {
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.waitForTimeout(500);
      await words.scrollIntoViewIfNeeded();
    }
    box = await words.boundingBox();
    y = box.y + box.height / 2;
    await page.mouse.move(box.x + 5, y);
    await page.waitForTimeout(300);
    await page.mouse.down();
    await page.mouse.move(box.x + Math.min(box.width - 2, 220), y, { steps: 12 });
    await page.waitForTimeout(100);
    await page.mouse.up();
    // A redraw can also leave the selection running from the top of the page to the pointer.
    [chosen, got] = await words.evaluate((el) => {
      const s = getSelection();
      return [s.rangeCount && el.contains(s.getRangeAt(0).commonAncestorContainer) ? s.toString() : "", s.toString().slice(0, 80)];
    });
  }
  assert(chosen.trim(), `the drag selects the message's words, not ${JSON.stringify(got)}`);
  const icon = page.locator(".yk-quote-reply");
  await icon.waitFor();
  const at = await icon.boundingBox();
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? "after"}-selection.png`, clip: { x: Math.max(0, box.x - 40), y: Math.max(0, box.y - 60), width: 760, height: 180 } });
  assert(at.x >= box.x, "the icon sits toward the selection's right end");
  // Shift+arrow grows the selection from the keyboard: the icon follows to its new end.
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await page.waitForFunction((was) => window.getSelection().toString().length > was, chosen.length);
  await icon.waitFor();
  const lastLine = () => page.evaluate(() => { const r = [...window.getSelection().getRangeAt(0).getClientRects()].pop(); return { right: r.right, middle: (r.top + r.bottom) / 2 }; });
  const near = async () => {
    const [end, b] = [await lastLine(), await icon.boundingBox()];
    assert(Math.abs(b.x - (end.right + 4)) <= 2 && Math.abs(b.y + b.height / 2 - end.middle) <= 2, `icon ${JSON.stringify(b)} is beside the end ${JSON.stringify(end)}`);
  };
  await near();
  // Scrolling the thread moves the icon with the words instead of dismissing it.
  const before = await icon.boundingBox();
  await page.mouse.move(box.x + 100, y + 120);
  await page.mouse.wheel(0, -60);
  await page.waitForFunction((top) => Math.abs(document.querySelector(".yk-quote-reply").getBoundingClientRect().top - top) > 20, before.y);
  await near();
  await page.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? "after"}-scrolled.png`, clip: { x: Math.max(0, box.x - 40), y: Math.max(0, box.y - 60), width: 760, height: 260 } });
  // Once the end leaves the thread, the icon hides; back in view, it returns.
  const below = await page.evaluate(() => {
    const r = [...getSelection().getRangeAt(0).getClientRects()].pop();
    return document.querySelector(".thread").getBoundingClientRect().bottom - (r.top + r.bottom) / 2 + 30;
  });
  await page.mouse.wheel(0, -below);
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".yk-quote-reply")).visibility === "hidden");
  await page.mouse.wheel(0, below);
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".yk-quote-reply")).visibility === "visible");
  await near();
  chosen = await page.evaluate(() => window.getSelection().toString());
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
