// Headless check: in a new project Build, Ship and Use each say what they are for with one way to start,
// the examples fill the message box and send nothing, and the words go once there is something to show.
//   python3 scripts/check-ui.py --timeout 240 -- node dev/emptyTabs.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const NEW = 'notasks&shipped=none&shipping=unknown&site=none&ci=none';

async function run(engine) {
  const name = engine.name(), browser = await engine.launch({ headless: true });
  try {
    const errors = [];
    const open = async (query, width = 1280, colorScheme = 'light') => {
      const page = await browser.newPage({ viewport: { width, height: 820 }, colorScheme });
      page.setDefaultTimeout(15_000);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&relay=up&${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      return page;
    };
    const tab = (page, label) => page.locator('.view-toggle').getByRole('button', { name: label }).click();
    const intro = (page) => page.locator('.empty-tab');
    const box = (page) => page.locator('.composer-wrap .vc-text').first().evaluate((el) => el.value);
    for (const [width, scheme] of [[1280, 'light'], [820, 'dark']]) {
      const page = await open(NEW, width, scheme);
      for (const [label, title] of [['Build', 'No tasks yet'], ['Ship', 'Nothing shipped from Yoke yet']]) {
        await tab(page, label);
        await intro(page).waitFor();
        assert.equal(await intro(page).locator('h2').textContent(), title);
        assert.equal(await intro(page).locator('.btn.primary').count(), 1, `${label}: one way to start`);
        const fits = await intro(page).evaluate((el) => { const m = el.closest('main'); return m.scrollWidth <= m.clientWidth; });
        assert.ok(fits, `${label}: no sideways scroll`);
        const [words, below] = await page.evaluate((sel) => ['.empty-tab h2', sel].map((s) => Math.round(document.querySelector(s).getBoundingClientRect().left)), label === 'Build' ? '.lane h3' : '.deploy-preview');
        assert.equal(words, below, `${label}: starts in the column of what is under it`);
        await page.screenshot({ path: `${out}/${name}-${width}-${label}.png` });
        // A redraw leaves the keyboard on the button.
        await intro(page).locator('.btn.primary').focus();
        await page.evaluate(() => import('/src/app.ts').then((a) => a.render()));
        assert.match(await page.evaluate(() => document.activeElement.textContent), /message box/);
        await page.keyboard.press('Enter');
        await page.locator('main.chat').waitFor();
        assert.match(await box(page), label === 'Build' ? /^Break the first version[^\n]*$/ : /Break the first version[^]*\n\nMake a simple web page/, `${label}: the example joins what is written`);
      }
      assert.equal(await page.locator('.msg.me').count(), 0, 'nothing was sent');
      await tab(page, 'Use');
      await intro(page).waitFor();
      await page.screenshot({ path: `${out}/${name}-${width}-Use.png` });
      await intro(page).getByRole('button', { name: 'Ship something first' }).click();
      await page.locator('.deploy-view .empty-tab').waitFor();
      await page.close();
    }
    // Opened, the other ways to say how it ships stay open through a redraw.
    const other = await open(NEW);
    await tab(other, 'Ship');
    await other.locator('.deploy-already > summary').click();
    await other.evaluate(() => new Promise((r) => setTimeout(r, 100)).then(() => import('/src/app.ts')).then((a) => a.render()));
    assert.ok(await other.locator('.deploy-already .deploy-document').isVisible());
    await other.close();
    // The relay couldn't say what it has up: Ship doesn't say nothing has shipped.
    const unread = await open(NEW.replace('site=none', 'site=unread'));
    await tab(unread, 'Ship');
    await unread.getByRole('heading', { name: /^Document how / }).waitFor();
    await unread.locator('.deploy-preview').waitFor();
    assert.equal(await intro(unread).count(), 0);
    await unread.screenshot({ path: `${out}/${name}-1280-Ship-unread.png` });
    await unread.close();
    // Something to deploy: Deploy preview is the way in.
    const ready = await open(NEW.replace('&site=none', ''));
    await tab(ready, 'Ship');
    await intro(ready).waitFor();
    assert.equal(await intro(ready).locator('.btn.primary').count(), 0);
    assert.ok(await ready.locator('.deploy-site').isEnabled());
    await ready.screenshot({ path: `${out}/${name}-1280-Ship-ready.png` });
    await ready.locator('.deploy-site').click();
    await intro(ready).waitFor({ state: 'detached' });
    await ready.close();
    // A project with tasks and products says none of it.
    const full = await open('');
    for (const [label, shown] of [['Build', '.card'], ['Ship', '.deploy-methods'], ['Use', '.shipped-open']]) {
      await tab(full, label);
      await full.locator(shown).first().waitFor();
      assert.equal(await intro(full).count(), 0, `${label}: no first words with something to show`);
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}
await Promise.all([run(chromium), run(webkit)]);
console.log('empty tabs check: ok');
