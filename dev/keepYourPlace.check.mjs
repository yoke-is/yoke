// Headless check: leave a view and come back, and it is as you left it: how far it was scrolled, the
// card that was open, and the words you hadn't sent, which a restart keeps too.
//   python3 scripts/check-ui.py --base origin/main --timeout 300 -- node dev/keepYourPlace.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2];
const tag = process.env.SHOT_TAG ?? 'after';
const url = `${process.env.YOKE_MOCK_URL}?calm&silent&update=none`;
const problems = [];

for (const engine of [chromium, webkit]) {
  const name = engine.name();
  const check = (what, got, want) => {
    console.log(`${name}: ${what}: ${JSON.stringify(got)}`);
    try { assert.deepEqual(got, want); } catch { problems.push(`${name}: ${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); }
  };
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 560 } });
    page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
    const load = async () => {
      await page.goto(url);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    };
    const go = (view) => page.evaluate(async (to) => {
      const app = await import('/src/app.ts');
      localStorage.setItem('yoke.ship', 'deploys');
      if (to === 'settings') app.setMode({ kind: 'settings' });
      else { app.setMode({ kind: 'view' }); app.setView(to); }
    }, view);
    const top = (box) => box.evaluate((el) => Math.round(el.scrollTop));
    await load();

    for (const [view, selector] of [['board', '.lane-cards'], ['memory', '.mem-timeline'], ['deploy', 'main.deploy-view'], ['settings', 'main.form-view']]) {
      await go(view);
      // The lane or list there that scrolls: not every lane is long enough to.
      const box = page.locator(selector).first();
      await box.waitFor();
      await page.waitForFunction((s) => [...document.querySelectorAll(s)].some((e) => e.scrollHeight - e.clientHeight > 40), selector);
      const at = await page.evaluate((s) => [...document.querySelectorAll(s)].findIndex((e) => e.scrollHeight - e.clientHeight > 40), selector);
      const scrolled = page.locator(selector).nth(at);
      await scrolled.hover();
      await page.mouse.wheel(0, 300);
      await page.waitForTimeout(700);
      const left = await top(scrolled);
      assert.ok(left > 30, `${name}: ${view} scrolled only to ${left}`);
      await go('chat');
      await page.locator('.vc-box .vc-text').waitFor();
      await go(view);
      await scrolled.waitFor();
      await page.waitForTimeout(1500);
      check(`${view} comes back at ${left}`, await top(scrolled), left);
      // Still the reader's to scroll: up from there, it goes and stays.
      await scrolled.hover();
      await page.mouse.wheel(0, -30);
      await page.waitForTimeout(700);
      check(`${view} then scrolls up`, await top(scrolled) < left, true);
    }

    await go('board');
    const card = page.locator('.card:not(.epic-card)').first();
    const words = page.locator('.drawer .task-compose .vc-text');
    const said = () => words.evaluate((box) => box.value);
    await card.click();
    await words.fill('Half a thought');
    await go('chat');
    await page.locator('.vc-box .vc-text').waitFor();
    await go('board');
    await page.waitForTimeout(1500);
    check('the card left open is open', await words.count(), 1);
    check('with its unsent words', await words.count() ? await said() : null, 'Half a thought');
    if (out) await page.screenshot({ path: `${out}/${name}-${tag}.png` });
    if (!await words.count()) await card.click();
    await page.locator('.drawer button.close').click();
    await card.click();
    check('words after closing the card', await said(), 'Half a thought');
    await load();
    await go('board');
    await card.click();
    check('words after a restart', await said(), 'Half a thought');
  } finally {
    await browser.close();
  }
}
assert.deepEqual(problems, []);
