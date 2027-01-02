// Headless check: the Agents panel's Latest pictures button opens a side panel with each agent's
// newest picture, which updates by itself; a picture opens large, its button opens the agent's live
// view, and a redraw keeps where the panel was scrolled. An invited Owner gets the same panel with
// no way to write to an agent; other invited people get no button.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/progressPictures.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true, ...(name === 'chromium' && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    for (const colorScheme of name === 'chromium' ? ['light', 'dark'] : ['light']) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 620 }, deviceScaleFactor: 2, colorScheme });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&pictures=1`);
      await page.locator('html[data-mock-ready]').waitFor();
      const button = page.locator('.panel-head .panel-pictures');
      await button.focus();
      await page.keyboard.press('Enter');
      const panel = page.locator('.side-panel[data-panel="pictures"]');
      await panel.locator('.picture').nth(1).waitFor();
      const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
      assert.equal(await focused(), 'Close the latest pictures');
      const words = () => panel.locator('.picture-words').allTextContents();
      assert.deepEqual(await words(), ['Settings, first layout', 'Empty Board with its first-task hint']);
      const fits = await panel.locator('.picture').evaluateAll((all) => all.map((li) => {
        const img = li.querySelector('img');
        const head = li.querySelector('.picture-head').getBoundingClientRect();
        return { drawn: img.naturalWidth, wide: img.getBoundingClientRect().width <= li.getBoundingClientRect().width, head: head.right <= li.getBoundingClientRect().right + 0.5 };
      }));
      assert.deepEqual(fits, [{ drawn: 960, wide: true, head: true }, { drawn: 960, wide: true, head: true }]);
      await page.screenshot({ path: `${out}/latest-pictures-${name}-${colorScheme}.png` });

      // Scrolled part way, the newer picture arrives by itself and the panel stays where it was.
      const body = panel.locator('.side-panel-body');
      const scrolled = () => panel.evaluate((el) => Math.max(...[el, ...el.querySelectorAll('*')].map((x) => x.scrollTop)));
      await body.hover();
      await page.mouse.wheel(0, 120);
      await page.waitForFunction(() => { const el = document.querySelector('.side-panel[data-panel="pictures"]'); return [el, ...el.querySelectorAll('*')].some((x) => x.scrollTop > 60); });
      await page.waitForTimeout(500);
      const before = await scrolled();
      await panel.getByText('Settings, layout 2').waitFor({ timeout: 20_000 });
      await page.waitForTimeout(300);
      assert.equal(await scrolled(), before);
      assert.equal((await words()).length, 2);

      // A redraw that changes the cards leaves a scroll under way running its full length.
      const run = await body.evaluate(async (el) => {
        const { render } = await import('/src/app.ts');
        const end = el.scrollHeight - el.clientHeight;
        const frame = () => new Promise(requestAnimationFrame);
        const real = Date.now;
        const go = async () => {
          el.scrollTop = 0;
          await frame();
          const frames = [];
          const card = el.querySelector('.picture');
          let midway = null;
          const from = performance.now();
          el.scrollBy({ top: end, behavior: 'smooth' });
          // To its end and two frames more, or 3 s for a scroll that stops short.
          for (let rest = 2; rest && performance.now() - from < 3000; ) {
            await frame();
            frames.push(el.scrollTop);
            if (midway === null && el.scrollTop > 1 && el.scrollTop < end - 1) { midway = el.scrollTop; Date.now = () => real() + 5 * 60_000; render(); }
            if (el.scrollTop >= end - 1) rest--;
          }
          Date.now = real;
          return { end, last: frames.at(-1), back: frames.some((y, i) => i && y < frames[i - 1] - 1), redrawn: !card.isConnected, midway };
        };
        // On a busy machine the whole scroll can fall between two frames: then it goes again.
        let run = await go();
        for (let n = 0; run.midway === null && n < 10; n++) run = await go();
        return run;
      });
      assert.ok(run.redrawn && run.midway !== null && !run.back && Math.abs(run.last - run.end) <= 1, JSON.stringify(run));

      await page.mouse.wheel(0, -500);
      await panel.locator('.picture-open').first().click();
      await page.locator('.image-scrim .viewer-name').getByText('app: Settings, layout').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.image-scrim').waitFor({ state: 'detached' });
      await panel.getByRole('button', { name: 'Write to app' }).click();
      await page.locator('.live-view').waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${out}/latest-pictures-write-${name}-${colorScheme}.png` });
      await page.keyboard.press('Escape');
      await panel.locator('.side-panel-close').focus();
      await page.keyboard.press('Enter');
      await panel.waitFor({ state: 'detached' });
      assert.equal(await focused(), 'Latest pictures from the agents');
      assert.deepEqual(errors, []);
      await page.close();
    }
    const empty = await browser.newPage({ viewport: { width: 1280, height: 620 } });
    await empty.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await empty.locator('html[data-mock-ready]').waitFor();
    await empty.locator('.panel-head .panel-pictures').click();
    await empty.getByText('No pictures yet.').waitFor();
    await empty.screenshot({ path: `${out}/latest-pictures-none-${name}.png` });
    await empty.close();
    for (const access of ['owner', 'collaborator', 'viewer']) {
      const invited = await browser.newPage({ viewport: { width: 1280, height: 620 }, deviceScaleFactor: 2 });
      const errors = [];
      invited.on('pageerror', (e) => errors.push(e.message));
      await invited.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&pictures=1&mode=guest&access=${access}`);
      await invited.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await invited.locator('.panel-head').first().waitFor();
      const button = invited.locator('.panel-head .panel-pictures');
      assert.equal(await button.count(), access === 'owner' ? 1 : 0, access);
      if (access === 'owner') {
        await button.click();
        const panel = invited.locator('.side-panel[data-panel="pictures"]');
        await panel.locator('.picture').nth(1).waitFor();
        assert.equal(await panel.locator('.picture').count(), 2);
        assert.equal(await panel.getByText('Write to').count(), 0);
        await invited.screenshot({ path: `${out}/latest-pictures-invited-owner-${name}.png` });
        await panel.locator('.picture-open').first().click();
        await invited.locator('.image-scrim .viewer-name').waitFor();
        await invited.keyboard.press('Escape');
        await invited.locator('.image-scrim').waitFor({ state: 'detached' });
        await panel.getByText('Settings, layout 2').waitFor({ timeout: 20_000 });
        await panel.locator('.picture-head button, .picture-head [role=button]').first().click();
        await invited.locator('.side-panel[data-panel="agent"], .side-panel:not([data-panel="pictures"])').first().waitFor();
      }
      assert.deepEqual(errors, []);
      await invited.close();
    }
    console.log('ok', name);
  } finally {
    await browser.close();
  }
}
