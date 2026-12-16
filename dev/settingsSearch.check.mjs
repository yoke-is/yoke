// Check Settings search in the mock and capture the sidebar before and after.
//   python3 scripts/check-ui.py --base origin/main -- node dev/settingsSearch.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? tmpdir();
const tag = process.env.SHOT_TAG ?? 'after';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1120, height: 760 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));

  const settings = page.getByRole('region', { name: 'Settings', exact: true });
  const nav = settings.getByRole('navigation', { name: 'Settings sections' });
  const autonomy = nav.getByRole('button', { name: 'Autonomy', exact: true });
  const updates = nav.getByRole('button', { name: 'Updates', exact: true });
  await autonomy.waitFor();
  await nav.getByRole('button', { name: 'Read aloud', exact: true }).waitFor();
  const screenshot = () => page.screenshot({ path: `${out}/settings-search-${tag}.png`, animations: 'disabled' });

  if (tag === 'before') {
    await screenshot();
  } else {
    const search = settings.getByRole('searchbox', { name: 'Search settings' });
    const clear = settings.getByRole('button', { name: 'Clear settings search' });
    const results = settings.getByRole('navigation', { name: 'Settings search results' });
    const searchBox = await search.boundingBox();
    const autonomyBox = await autonomy.boundingBox();
    assert.ok(searchBox && autonomyBox && searchBox.y + searchBox.height <= autonomyBox.y,
      'the search box sits above Autonomy');

    await page.keyboard.press('Meta+f');
    assert.ok(await search.evaluate(input => document.activeElement === input), 'Cmd-F focuses Settings search');
    await search.fill('gOoGlE NaTuRaL');
    const naturalVoice = results.getByRole('button', { name: /Use Google natural voice/i });
    await naturalVoice.waitFor();
    assert.equal(await updates.isVisible(), false, 'typing filters the unfiltered sections');
    await search.fill('prepared reply text');
    await naturalVoice.waitFor();
    await search.fill('cuts off every phone');
    await results.getByRole('button', { name: /Unpair all phones/i }).waitFor();
    await search.fill('moment noise');
    await results.getByRole('button', { name: /Moment noise/i }).waitFor();

    await search.fill('UpDaTeS');
    await results.getByRole('button', { name: /^Updates\b/i }).waitFor();
    await search.fill('downloads in the background');
    await results.getByRole('button', { name: /Check for updates automatically/i }).waitFor();

    await search.fill('merging');
    const mergeResult = results.getByRole('button', { name: /Ask before merging at/i });
    await mergeResult.waitFor();
    // The down arrow goes from the box into the results, the up arrow back.
    await search.press('ArrowDown');
    assert.ok(await results.getByRole('button').first().evaluate((b) => document.activeElement === b), 'ArrowDown reaches the first result');
    await page.keyboard.press('ArrowUp');
    assert.ok(await search.evaluate((input) => document.activeElement === input), 'ArrowUp from the first result returns to the box');
    // Escape clears the query and brings the sections back, without leaving Settings.
    await search.press('Escape');
    assert.equal(await search.inputValue(), '');
    await autonomy.waitFor();
    assert.equal(await settings.count(), 1, 'Escape in the box leaves Settings open');
    await search.fill('merging');
    await mergeResult.waitFor();
    await screenshot();

    await clear.click();
    await updates.click();
    await page.waitForFunction(() => document.querySelector('main.form-view')?.scrollTop > 100);
    await search.fill('ask before merging');
    const threshold = page.locator('select[aria-label="Ask before merging at"]');
    assert.equal(await threshold.isVisible(), false, 'the fine-tuning controls start closed');
    await mergeResult.click();
    await threshold.waitFor();
    assert.equal(await threshold.evaluate(select => select.closest('details')?.querySelector('summary')?.textContent),
      'Fine-tune this level');
    const highlight = page.locator('.settings-search-highlight');
    await highlight.waitFor();
    assert.ok(await highlight.evaluate(element => element.matches('select[aria-label="Ask before merging at"]') ||
      !!element.querySelector('select[aria-label="Ask before merging at"]')), 'the selected setting is highlighted');
    await page.waitForFunction(() => {
      const select = document.querySelector('select[aria-label="Ask before merging at"]');
      const view = select?.closest('main');
      if (!view) return false;
      const target = select.getBoundingClientRect();
      const viewport = view.getBoundingClientRect();
      return target.top >= viewport.top && target.bottom <= viewport.bottom;
    });
    await highlight.waitFor({ state: 'hidden' });

    await search.fill('downloads in the background');
    const updateResult = results.getByRole('button', { name: /Check for updates automatically/i });
    const updateCheckbox = settings.getByRole('checkbox', { name: 'Check for updates automatically' });
    const checked = await updateCheckbox.isChecked();
    await updateResult.click();
    assert.equal(await updateCheckbox.isChecked(), checked, 'choosing a result leaves its value alone');

    await search.focus();
    const oldCheckbox = await updateCheckbox.elementHandle();
    await updateCheckbox.evaluate(element => element.click());
    await page.waitForFunction(element => !element.isConnected, oldCheckbox);
    assert.ok(await search.evaluate(input => document.activeElement === input), 'a save redraw keeps focus in search');
    assert.equal(await search.inputValue(), 'downloads in the background');
    await updateResult.click();
    assert.ok(await updateCheckbox.evaluate(input => document.activeElement === input), 'the result now reveals the new control');

    await updateResult.focus();
    const replacedAgain = await updateCheckbox.elementHandle();
    await updateCheckbox.evaluate(element => element.click());
    await page.waitForFunction(element => !element.isConnected, replacedAgain);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(await updateResult.evaluate(element => document.activeElement === element), 'a rebuilt target keeps its result button focused');

    await search.fill('zzzz-no-setting');
    assert.equal(await results.getByRole('button').count(), 0);
    await page.getByText(/\bno (?:matches|matching settings|results|settings match|settings found)\b/i).waitFor();
    await clear.click();
    assert.equal(await search.inputValue(), '');
    await autonomy.waitFor();
    const listed = await nav.locator('button:visible:not([aria-label="Clear settings search"])').allTextContents();
    const sections = await page.locator('.settings-content > section:not([hidden]) > h2').allTextContents();
    assert.deepEqual(listed, sections, 'clearing restores every section in its usual order');

    // ⌘F is on the shortcut sheet.
    await page.keyboard.press('Meta+/');
    await page.getByText('Search Settings, while it is open').waitFor();
    await page.keyboard.press('Meta+/');

    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'view' }));
    await search.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.body.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true,
    }))), true, 'Settings leaves Cmd-F alone when closed');
  }

  assert.deepEqual(errors, []);
  console.log(`settings search: ${tag === 'before' ? 'before picture taken' : 'OK'}`);
} finally {
  await browser.close();
}
