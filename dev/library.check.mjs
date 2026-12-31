// Headless check of the Library page in the mock: the three views, each way to add, remove and Undo.
//   python3 scripts/check-ui.py -- node dev/library.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
// A fake microphone, granted without a prompt, so Record audio makes a real recording.
const browser = await chromium.launch({ headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'], ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.locator('nav.side');
  const labels = await side.locator('.project-sections').getByRole('button').allTextContents();
  assert.ok(labels.indexOf('Library') >= 0 && labels.indexOf('Library') === labels.indexOf('Memory') - 1, `Library sits just above Memory: ${labels}`);
  await side.getByRole('button', { name: 'Library', exact: true }).click();
  const items = page.locator('main.library .lib-item');
  await items.first().waitFor();
  assert.equal(await items.count(), 5);
  await page.getByRole('button', { name: 'Normal', exact: true }).click();
  await page.screenshot({ path: `${out}/1-normal.png` });
  await page.getByRole('button', { name: 'Compact', exact: true }).click();
  assert.ok(await page.locator('.lib-items.compact').count());
  await page.screenshot({ path: `${out}/2-compact.png` });
  await page.getByRole('button', { name: 'Expanded', exact: true }).click();
  await page.locator('.lib-preview.image img').waitFor();
  await page.locator('.lib-preview.audio audio').waitFor();
  await page.screenshot({ path: `${out}/3-expanded.png` });

  await page.getByRole('button', { name: 'Paste content' }).click();
  await page.getByLabel('Title').fill('Meeting notes');
  await page.getByLabel('Content to add').fill('We agreed to ship the Library first.\nThen sharing.');
  await page.screenshot({ path: `${out}/4-paste.png` });
  await page.getByRole('button', { name: 'Add to Library' }).click();
  await page.locator('.lib-item', { hasText: 'Meeting notes' }).waitFor();

  await page.getByRole('button', { name: 'Add a URL' }).click();
  await page.getByLabel('Web address').fill('github.com/yoke-is/yoke');
  await page.keyboard.press('Enter');
  await page.locator('.lib-item', { hasText: 'github.com' }).waitFor();

  await page.locator('main.library input[type=file]').setInputFiles({ name: 'brief.md', mimeType: 'text/markdown', buffer: Buffer.from('# Brief\n\nThe Library keeps files on the owner\'s Mac.') });
  await page.locator('.lib-item', { hasText: 'brief.md' }).waitFor();

  await page.getByRole('button', { name: 'Record audio' }).click();
  await page.getByRole('button', { name: 'Start recording' }).click();
  await page.getByRole('timer').waitFor();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/5-recording.png` });
  // Stop stays in sight at the end of the page, and on the keyboard while the timer redraws.
  await page.setViewportSize({ width: 1280, height: 420 });
  assert.ok(await page.locator('main.library').evaluate((m) => (m.scrollTo(0, m.scrollHeight), m.scrollTop > 400)));
  assert.ok((await page.getByRole('button', { name: 'Stop recording' }).boundingBox()).y > 0, 'Stop recording stays in sight');
  await page.getByRole('button', { name: 'Stop recording' }).focus();
  await page.waitForTimeout(1200);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Save to Library' }).focus();
  await page.evaluate(() => { document.querySelector('main.library').scrollTo(0, 9999); const t = window.__TAURI_INTERNALS__, was = t.invoke; t.invoke = (c, ...a) => c === 'library_add' ? (t.invoke = was, Promise.reject(new Error('full'))) : was.call(t, c, ...a); });
  await page.keyboard.press('Enter');
  const failed = await page.locator('main.library').getByText("Couldn't add the recording").boundingBox();
  assert.ok(failed.y > 0 && failed.y + failed.height < 420, 'why a save failed stays in sight');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Save to Library', 'and Save has focus again');
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.getByRole('button', { name: 'Save to Library' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.lib-item[data-kind=audio]').length === 2);
  assert.equal(await items.count(), 9);
  await page.locator('main.library').evaluate((m) => m.scrollTo(0, 0));
  await page.screenshot({ path: `${out}/6-added.png` });

  // Two removals: Undo brings back each, the last first.
  await page.getByRole('button', { name: 'Remove Meeting notes' }).click();
  await page.getByText('Removed Meeting notes.').waitFor();
  await page.getByRole('button', { name: 'Remove brief.md' }).click();
  await page.getByText('Removed brief.md.').waitFor();
  assert.equal(await items.count(), 7);
  await page.locator('main.library').evaluate((m) => m.scrollTo(0, 0));
  await page.screenshot({ path: `${out}/6b-two-removed.png` });
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.locator('.lib-item', { hasText: 'brief.md' }).waitFor();
  await page.getByText('Removed Meeting notes.').waitFor();
  await page.screenshot({ path: `${out}/6c-one-undone.png` });
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.locator('.lib-item', { hasText: 'Meeting notes' }).waitFor();
  assert.equal(await items.count(), 9);
  assert.equal(await page.getByRole('button', { name: 'Undo' }).count(), 0);

  // Remove by keyboard: focus goes to the next item's Remove, or the one before for the last
  // item, never back to the page.
  const removeByKey = async (title) => {
    await page.getByRole('button', { name: `Remove ${title}`, exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.getByText(`Removed ${title}.`).waitFor();
    return page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? document.activeElement?.tagName);
  };
  const titles = await page.locator('main.library .lib-item .lib-name').allTextContents();
  assert.equal(await removeByKey(titles[0]), `Remove ${titles[1]}`);
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.locator('.lib-item', { hasText: titles[0] }).waitFor();
  const last = titles[titles.length - 1];
  assert.equal(await removeByKey(last), `Remove ${titles[titles.length - 2]}`);
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.locator('.lib-item', { hasText: last }).waitFor();

  // A recording stops when another project is picked, and waits in its own project for Save or Discard.
  const recordPanel = async () => {
    if ((await page.getByRole('button', { name: 'Record audio' }).getAttribute('aria-expanded')) !== 'true') await page.getByRole('button', { name: 'Record audio' }).click();
  };
  await recordPanel();
  await page.getByRole('button', { name: 'Start recording' }).click();
  await page.getByRole('timer').waitFor();
  await page.waitForTimeout(1200);
  const openProjects = () => openProjectMenu(page);
  await openProjects();
  await side.locator('button.proj', { hasText: 'Site' }).click();
  await page.waitForTimeout(500);
  assert.equal(await page.getByRole('button', { name: 'Save to Library' }).count(), 0, 'and never shows in the other');
  await openProjects();
  await side.locator('button.proj', { hasText: 'Yoke' }).click();
  await recordPanel();
  await page.waitForTimeout(500);
  assert.equal(await page.getByRole('timer').count(), 0, 'switching projects stops the recording');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await recordPanel();
  await page.getByRole('button', { name: 'Start recording' }).click();
  await page.getByRole('timer').waitFor();
  await page.waitForTimeout(1200);
  await side.getByRole('button', { name: 'Memory', exact: true }).click();
  await page.waitForTimeout(500);
  await side.getByRole('button', { name: 'Library', exact: true }).click();
  // Leaving the Library keeps an unsaved one too.
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await recordPanel();
  assert.ok(await page.getByRole('button', { name: 'Start recording' }).count());

  await page.getByLabel('Search the Library').fill('checklist');
  await page.waitForFunction(() => document.querySelectorAll('.lib-item').length === 1);
  await page.screenshot({ path: `${out}/7-search.png` });
  // The only item shown removed: focus goes to Undo.
  assert.equal(await removeByKey('Launch checklist'), 'Undo');
  await page.keyboard.press('Enter');
  await page.locator('.lib-item', { hasText: 'Launch checklist' }).waitFor();
  // Without a microphone API the error shows, and Record works again once there is one.
  await page.getByLabel('Search the Library').fill('');
  const devices = await page.evaluateHandle(() => navigator.mediaDevices);
  await page.evaluate(() => Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true }));
  await recordPanel();
  await page.getByRole('button', { name: 'Start recording' }).click();
  await page.getByRole('alert').filter({ hasText: 'microphone' }).waitFor();
  await page.evaluate((d) => Object.defineProperty(navigator, 'mediaDevices', { value: d, configurable: true }), devices);
  await page.getByRole('button', { name: 'Start recording' }).click();
  await page.getByRole('timer').waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Stop recording' }).click();
  // Setup takes the whole window, with no Stop in it: the recording ends and waits, as for another view.
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await recordPanel();
  await page.getByRole('button', { name: 'Start recording' }).click();
  await page.getByRole('timer').waitFor();
  await page.waitForTimeout(1200);
  await page.evaluate(async () => void (await import('/src/setup.ts')).startSetup());
  await page.getByRole('button', { name: 'Skip', exact: true }).click();
  await page.getByRole('button', { name: 'Save to Library' }).waitFor({ timeout: 5000 });

  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
