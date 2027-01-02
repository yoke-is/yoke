// Headless check: words typed in the Library's add forms and in Deploy's note, and not added or saved,
// are there after a restart (the page loaded again), and an added one is not.
//   python3 scripts/check-ui.py --base origin/main --timeout 300 -- node dev/projectFormsKeepWords.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2];
const tag = process.env.SHOT_TAG ?? 'after';
const url = `${process.env.YOKE_MOCK_URL}?calm&silent&update=none&shipping=unknown`;
const problems = [];

for (const engine of [chromium, webkit]) {
  const name = engine.name();
  const check = (what, got, want) => {
    console.log(`${name}: ${what}: ${JSON.stringify(got)}`);
    try { assert.deepEqual(got, want); } catch { problems.push(`${name}: ${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); }
  };
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: 'light' });
    page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
    const load = async () => {
      await page.goto(url);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    };
    const view = async (v, ready) => {
      await page.evaluate(async (to) => { localStorage.setItem('yoke.ship', 'deploys'); (await import('/src/app.ts')).setView(to); }, v);
      await page.locator(ready).first().waitFor({ state: 'attached' });
    };
    const library = () => view('library', '.lib-adders');
    const deploy = () => view('deploy', '.deploy-note-text');
    const tab = (label) => page.locator('.lib-adders button', { hasText: label });
    const show = async (label) => { if (await tab(label).getAttribute('aria-expanded') !== 'true') await tab(label).click(); };
    const value = (of) => page.locator(of).inputValue();

    await load();
    await library();
    await show('Paste content');
    await page.locator('.lib-title').fill('Monday');
    await page.locator('.lib-paste').fill('Notes from Monday');
    await show('Add a URL');
    await page.locator('.lib-url').fill('https://example.com/plan');
    await deploy();
    await page.locator('.deploy-note-write summary').click();
    await page.locator('.deploy-note-text').fill('Ships by hand');

    await load();
    await library();
    check('the paste form open after a restart', await page.locator('.lib-paste').isVisible(), true);
    await show('Paste content');
    check('the buttons after a restart', [await tab('Paste content').innerText(), await tab('Add a URL').innerText()], ['Paste content', 'Add a URL · not added yet']);
    if (out) await page.screenshot({ path: `${out}/${name}-library-${tag}.png` });
    check('pasted words after a restart', [await value('.lib-title'), await value('.lib-paste')], ['Monday', 'Notes from Monday']);
    await show('Add a URL');
    check('web address after a restart', await value('.lib-url'), 'https://example.com/plan');
    await deploy();
    check('deployment note open after a restart', await page.locator('.deploy-note-text').isVisible(), true);
    check('deployment note after a restart', await value('.deploy-note-text'), 'Ships by hand');
    if (out) await page.screenshot({ path: `${out}/${name}-deploy-${tag}.png` });

    await library();
    await show('Paste content');
    await page.locator('.lib-paste').fill('Notes from Monday');
    await page.getByRole('button', { name: 'Add to Library', exact: true }).click();
    await page.locator('.lib-paste').waitFor({ state: 'detached' });
    await load();
    await library();
    await show('Paste content');
    check('added words after a restart', [await value('.lib-title'), await value('.lib-paste')], ['', '']);
  } finally {
    await browser.close();
  }
}
assert.deepEqual(problems, []);
