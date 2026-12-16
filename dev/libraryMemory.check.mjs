// Headless check of an explicitly marked Library upload and its Memory source link.
//   python3 scripts/check-ui.py -- node dev/libraryMemory.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo&update=none&signedin=1`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const side = page.locator('nav.side');
  await side.getByRole('button', { name: 'Library', exact: true }).click();
  const library = page.getByRole('main', { name: 'Library' });
  const paste = () => library.getByRole('button', { name: 'Paste content' }).click();
  const enter = async (title, text) => {
    await library.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
    await library.getByRole('textbox', { name: 'Content to add' }).fill(text);
  };
  await paste();
  await enter('Private draft', 'Ordinary uploads never go to Sparkle.');
  await library.getByRole('button', { name: 'Add to Library', exact: true }).click();
  await library.locator('.lib-item', { hasText: 'Private draft' }).waitFor();

  await paste();
  await enter('Release schedule', 'The release branch freezes on Tuesday.');
  const addAndFind = library.getByRole('button', { name: 'Add and find memories', exact: true });
  await addAndFind.waitFor();
  assert.match(await addAndFind.getAttribute('aria-describedby'), /library-memory/);
  await page.getByText(/Yoke sends the selected text to Sparkle/).waitFor();
  await page.screenshot({ path: `${out}/library-memory-upload.png` });
  await addAndFind.click();
  const result = library.getByRole('status').filter({ hasText: 'Found 1 memory from Release schedule.' });
  await result.waitFor();

  await library.getByRole('button', { name: 'Find memories in a text file' }).click();
  await library.locator('input[type=file][accept=".txt,.md"]').setInputFiles({
    name: 'Runbook.md', mimeType: 'text/markdown', buffer: Buffer.from('Update the runbook before each release.'),
  });
  const fileResult = library.getByRole('status').filter({ hasText: 'Found 1 memory from Runbook.md.' });
  await fileResult.waitFor();

  await fileResult.getByRole('button', { name: 'Open Memory' }).click();
  const timeline = page.getByRole('list', { name: 'Timeline' });
  const row = timeline.locator('.mem-row', { hasText: 'The release branch freezes on Tuesday.' });
  const source = row.getByRole('button', { name: 'Open Release schedule in the Library' });
  await source.waitFor();
  assert.equal(await timeline.getByText('Ordinary uploads never go to Sparkle.', { exact: true }).count(), 0);
  await row.getByRole('button', { name: 'The release branch freezes on Tuesday.' }).click();
  const detailLink = page.getByRole('complementary', { name: 'Thought detail' }).getByRole('button', { name: 'Open Release schedule in the Library' });
  await detailLink.waitFor();
  await page.screenshot({ path: `${out}/library-memory-source.png` });
  await detailLink.click();
  await library.locator('.lib-item.lib-focus', { hasText: 'Release schedule' }).waitFor();

  const schedule = library.locator('.lib-item', { hasText: 'Release schedule' });
  const scheduleId = await schedule.getAttribute('data-item');
  const find = schedule.getByRole('button', { name: 'Find memories in Release schedule' });
  const confirm = library.getByRole('group', { name: 'Find memories in Release schedule' }).getByRole('button', { name: 'Find memories', exact: true });
  const revised = 'The release branch freezes on Wednesday.';
  await find.click();
  // Another device might edit the item while the host is reading the disclosure.
  await page.evaluate(async ({ id, text }) => {
    const app = await import('/src/app.ts');
    const items = await app.call('library_list', { id: app.state.selected });
    const { file } = items.find((item) => item.id === id);
    await app.call('library_edit', { id: app.state.selected, item: id, change: { text, expected: { file } } });
  }, { id: scheduleId, text: revised });
  await confirm.click();
  await library.getByRole('alert').filter({ hasText: 'This item changed.' }).waitFor();
  await schedule.getByText(revised, { exact: true }).waitFor();
  await find.click();
  await confirm.click();
  await result.getByRole('button', { name: 'Open Memory' }).click();
  await timeline.locator('.mem-row', { hasText: revised }).getByRole('button', { name: 'Open Release schedule in the Library' }).waitFor();

  assert.deepEqual(errors, []);
  console.log('Library upload, Sparkle mock, source link, and re-confirmed edit: OK');
} finally {
  await browser.close();
}
