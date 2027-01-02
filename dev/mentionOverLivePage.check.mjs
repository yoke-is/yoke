// Headless check: the @ list and the emoji list that open from the channel's message box are over a
// live page loaded in the chat above it, and a press on a row there picks it. In Chromium and WebKit.
//   python3 scripts/check-ui.py --base origin/main -- node dev/mentionOverLivePage.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const ID = '01SEEDLOCAL';
// The mock frames pages of its own server only.
const url = `${new URL(process.env.YOKE_MOCK_URL).origin}/dev/live-page-fixture`;
const card = '```preview\n' + JSON.stringify({ id: 'landing', url, title: 'Landing page' }) + '\n```';
const events = [{ type: 'posted', id: 'p', at: Date.now() - 3_600_000, file: 'p.md', text: card }];

async function run(type, width, colorScheme) {
  const at = `${type.name()} at ${width}`;
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 760 }, colorScheme });
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<body style="background:#cde"><h1>Landing page</h1>' }));
    await page.addInitScript(([id, seeded]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(seeded)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread .page-tools').getByRole('button', { name: 'Load live page' }).press('Enter');
    await page.locator('.page-live-layer iframe').waitFor();
    const box = page.locator('.composer-wrap .vc-text');
    for (const [typed, list] of [['@', '.mentions'], [':sm', '.emoji-suggestions']]) {
      await box.fill('');
      await box.pressSequentially(typed);
      const row = page.locator(`.composer-wrap ${list} [role="option"]`);
      await row.first().waitFor();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${out}/${list.slice(1)}-${type.name()}-${width}-${tag}.png` });
      // Points of the list that are over the live page, and how many of them show the list.
      const { over, seen } = await page.evaluate((list) => {
        const el = document.querySelector(`.composer-wrap ${list}`);
        const [l, p] = [el, document.querySelector('.page-live-layer')].map((x) => x.getBoundingClientRect());
        let over = 0, seen = 0;
        for (let x = Math.max(l.left, p.left) + 6; x < Math.min(l.right, p.right) - 6; x += 12) {
          for (let y = Math.max(l.top, p.top) + 6; y < Math.min(l.bottom, p.bottom) - 6; y += 12) {
            over++;
            if (el.contains(document.elementFromPoint(x, y))) seen++;
          }
        }
        return { over, seen };
      }, list);
      console.log(`${at}: ${list} shows at ${seen} of ${over} points over the live page`);
      assert.ok(over > 20, `${at}: ${list} reaches the live page`);
      assert.equal(seen, over, `${at}: ${list} is over the live page`);
      await row.first().click({ timeout: 5_000 });
      assert.notEqual((await box.evaluate((el) => el.value)).trim(), typed, `${at}: the press picks a row`);
    }
  } finally {
    await browser.close();
  }
}

await Promise.all([chromium, webkit].map(async (type) => { await run(type, 1280, 'light'); await run(type, 760, 'dark'); }));
console.log('ok');
