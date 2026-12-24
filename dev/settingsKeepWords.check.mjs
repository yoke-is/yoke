// Headless check: leave Settings with words typed and not saved, and they are there on return and after
// a restart, said to be unsaved; a key never is. An Ask window closed with words in it has them when it
// is opened on the same thing again.
//   python3 scripts/check-ui.py --base origin/main --timeout 300 -- node dev/settingsKeepWords.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2];
const tag = process.env.SHOT_TAG ?? 'after';
const url = `${process.env.YOKE_MOCK_URL}?calm&silent&update=none&grok&signedin=1`;
const BOXES = ['guidelines', 'instructions', 'risk-low', 'risk-medium', 'risk-high', 'risk-very_high', 'autonomy-instructions', 'plow_home', 'kitchen', 'builder_index_username', 'blog_name'];
const KEYS = ['builder_index_key', 'blog_key'];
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
    const settings = async () => {
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
      await page.waitForFunction(() => document.querySelector('.settings [name="instructions"]')?.value);
    };
    const chat = async () => {
      await page.evaluate(async () => { const app = await import('/src/app.ts'); app.setMode({ kind: 'view' }); app.setView('chat'); });
      await page.locator('.settings').waitFor({ state: 'detached' });
    };
    const box = (of) => page.locator(`.settings [name="${of}"]`);
    const part = (of) => page.locator(`.settings-content > section:has([name="${of}"])`);
    const held = (names) => page.evaluate((all) => Object.fromEntries(all.map((n) => [n, document.querySelector(`.settings [name="${n}"]`).value])), names);
    const want = Object.fromEntries(BOXES.map((n) => [n, `new ${n}`]));
    const none = Object.fromEntries(KEYS.map((n) => [n, '']));
    await load();
    await settings();
    await page.evaluate(() => { for (const d of document.querySelectorAll('.settings details')) d.open = true; });
    for (const n of BOXES) await box(n).fill(want[n]);
    for (const n of KEYS) await box(n).fill('a key');
    for (const how of ['coming back', 'a restart']) {
      if (how === 'coming back') await chat();
      else await load();
      await settings();
      check(`words after ${how}`, await held(BOXES), want);
      check(`keys after ${how}`, await held(KEYS), none);
      const notes = page.locator('.settings .unsaved:visible');
      // Every box but the blog's name, which is only an entry to add.
      check(`boxes said to be unsaved after ${how}`, await notes.count(), BOXES.length - 1);
    }
    if (out && await page.locator('.settings .unsaved:visible').count()) {
      await part('autonomy-instructions').screenshot({ path: `${out}/${name}-autonomy-${tag}.png` });
      await part('guidelines').screenshot({ path: `${out}/${name}-guidelines-${tag}.png` });
      await part('risk-low').screenshot({ path: `${out}/${name}-risks-${tag}.png` });
    }
    const guidelines = part('guidelines');
    await guidelines.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Saved guidelines.').waitFor();
    check('saved guidelines said to be unsaved', await guidelines.locator('.unsaved:visible').count(), 0);

    // Pressed from the cell just typed in: leaving a cell saves its row, and Discard mustn't.
    const table = page.locator('.settings-content > section', { has: page.locator('.replacements') });
    await table.getByRole('button', { name: 'Add replacement' }).click();
    await page.locator('.replacements tr:last-child input').first().pressSequentially('Yolk');
    const discard = table.getByRole('button', { name: 'Discard' });
    if (await discard.count()) await discard.click();
    await page.waitForTimeout(300);
    await chat();
    await settings();
    check('discarded replacements', await page.locator('.replacements input').evaluateAll((all) => all.filter((i) => i.value === 'Yolk').length), 0);

    const open = async () => {
      const host = page.locator('section.autonomy .help-ask-host').first();
      await host.hover();
      await host.locator('button.help-ask').click();
      await page.locator('.yk-pop .vc-text').waitFor();
    };
    await open();
    await page.locator('.yk-pop .vc-text').fill('And what does YOLO');
    await page.locator('.yk-pop-close').click();
    await page.locator('.yk-pop').waitFor({ state: 'detached' });
    await open();
    check('words in the Ask window opened again', await page.locator('.yk-pop .vc-text').evaluate((el) => el.value), 'And what does YOLO');
    if (out) await page.locator('.yk-pop').screenshot({ path: `${out}/${name}-ask-${tag}.png` });
  } finally {
    await browser.close();
  }
}
assert.deepEqual(problems, []);
