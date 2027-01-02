// Search from Discuss's bar, across loaded chats, with redraws, Sketch and narrow guest windows.
// python3 scripts/check-ui.py --base origin/main -- node dev/chatSearchBar.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL && process.argv[2], 'Use check-ui.py and give an output directory.');
const out = process.argv[2];
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

for (const [engine, launcher] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await launcher.launch({ headless: true });
  try {
    for (const [name, width, colorScheme, guest] of [['wide', 1280, 'light', false], ['folded', 1280, 'dark', false], ['narrow', 760, 'dark', false], ['viewer', 760, 'light', true]]) {
      const page = await browser.newPage({ viewport: { width, height: 820 }, colorScheme, deviceScaleFactor: 2 });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript((folded) => {
        if (folded) localStorage.setItem('yoke.panes.main', JSON.stringify({ panelCollapsed: true }));
        const now = Date.now();
        const get = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          if (!key.startsWith('yoke-mock-thread-')) return get.call(this, key);
          const project = key.slice('yoke-mock-thread-'.length);
          return JSON.stringify([
            { type: 'sent', id: 'search-root', at: now - 1000, text: 'Review this plan', to: project, label: 'AD' },
            { type: 'reply', id: 'search-root', at: now, file: 'search-root.md', seq: null, is_final: true, text: 'River lantern handoff ready' },
          ]);
        };
      }, name === 'folded');
      const url = new URL(process.env.YOKE_MOCK_URL);
      url.search = new URLSearchParams({ silent: '1', signedin: '1', update: 'none', relay: 'up', ...(guest ? { mode: 'guest', access: 'viewer' } : {}) });
      await page.goto(url.href);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const bar = page.locator('main.chat > .build-bar');
      await bar.waitFor();
      await page.locator('[data-msg="search-root"]').first().waitFor();
      await page.screenshot({ path: join(out, `${engine}-${name}-${tag}.png`) });
      const launch = bar.getByRole('button', { name: 'Search chats', exact: true });
      assert.equal(await launch.count(), 1, `${engine} ${name}: the bar has chat search`);
      const fits = await launch.evaluate((b) => {
        const bar = b.closest('.build-bar'), r = b.getBoundingClientRect(), tabs = bar.querySelector('.sub-seg').getBoundingClientRect();
        const missed = [];
        for (let x = Math.ceil(r.left) + 1; x < r.right - 1; x++) if (!b.contains(document.elementFromPoint(x, r.top + r.height / 2))) missed.push(x);
        const controls = [b, ...[...bar.children].slice([...bar.children].indexOf(b) + 1).filter((el) => el.matches('.new-chat, .agents-panel-open'))];
        const gaps = controls.slice(1).map((el, i) => el.getBoundingClientRect().left - controls[i].getBoundingClientRect().right);
        return { fits: bar.scrollWidth <= bar.clientWidth, height: r.height, tabs: tabs.height, missed: missed.length, gaps };
      });
      assert.ok(fits.fits && fits.height === fits.tabs && fits.missed === 0, `${engine} ${name}: whole search fits and takes a press: ${JSON.stringify(fits)}`);
      assert.ok(fits.gaps.every((gap) => gap >= 0 && gap <= 14), `${engine} ${name}: right-end controls stay together`);
      if (name === 'folded') assert.ok(fits.gaps.length > 0, 'The folded Agents opener is beside search');
      await launch.click();
      const input = page.getByRole('combobox', { name: 'Search chats', exact: true });
      await input.fill('river lantern');
      await page.locator('.command-results [aria-label="Messages"] .command-option').first().waitFor();
      const groups = await page.locator('#command-results > [role="group"]').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
      assert.deepEqual(groups, ['Messages']);
      await input.evaluate((el) => el.setSelectionRange(6, 13));
      await page.evaluate(async () => (await import('/src/app.ts')).render());
      assert.deepEqual(await input.evaluate((el) => [el.value, el.selectionStart, el.selectionEnd, el === document.activeElement]), ['river lantern', 6, 13, true]);
      await page.screenshot({ path: join(out, `${engine}-${name}-results-${tag}.png`) });
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.activeElement?.classList.contains('chat-search'));
      if (!guest && name === 'wide') {
        await bar.getByRole('button', { name: 'Sketch', exact: true }).click();
        const sketch = page.locator('.inline-sketch');
        await sketch.locator('canvas').first().waitFor();
        await sketch.locator('.sketch-expand').click();
        await page.locator('.inline-sketch:not(.expanded)').waitFor();
        await launch.click();
        await input.fill('river lantern');
        await page.keyboard.press('Escape');
        assert.equal(await sketch.count(), 1, 'Closing search keeps the sketch');
        await bar.getByRole('button', { name: 'Chat', exact: true }).click();
      }
      await launch.focus();
      await page.keyboard.press('Enter');
      await input.fill('river lantern');
      if (guest) assert.equal(await page.getByRole('button', { name: 'In Activity', exact: true }).count(), 0);
      await page.keyboard.press('Enter');
      await page.locator('[data-msg="search-root#0"]').first().waitFor();
      assert.equal(await page.getByRole('dialog', { name: 'Search chats', exact: true }).count(), 0);
      // Catch up's way back takes room from the search, which then shows its magnifier and no cut-off word.
      if (name === 'narrow') {
        await page.getByRole('button', { name: 'Catch up', exact: true }).click();
        await page.locator('.catch-up-item', { hasText: 'River lantern handoff ready' }).click();
        await bar.locator('.catch-up-back').waitFor();
        const label = await launch.evaluate((b) => { const words = b.querySelector('span'), r = b.querySelector('.icon').getBoundingClientRect(); return { shown: words.clientWidth, whole: words.scrollWidth, icon: r.width }; });
        await page.screenshot({ path: join(out, `${engine}-catch-up-${tag}.png`) });
        assert.ok(label.icon === 14 && label.shown >= label.whole, `${engine}: no cut-off word in the search beside Catch up: ${JSON.stringify(label)}`);
      }
      assert.deepEqual(errors, [], `${engine} ${name}: browser errors`);
      console.log(`ok ${engine} ${name}`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
