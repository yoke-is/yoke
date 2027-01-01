// Run with: python3 scripts/check-ui.py -- node dev/staffingNote.check.mjs OUT_DIR
// The note that an update turned automatic staffing on: above the window, its link opens that
// Settings section, and once closed it stays closed after a reload.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
const out = process.argv[2];
assert.ok(out, 'Pass a directory for the screenshots.');
await mkdir(out, { recursive: true });
const open = async (page, query) => {
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin&silent&update=none${query}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => { window.__app = await import('/src/app.ts'); });
  await page.waitForFunction(() => window.__app.state.loaded);
};
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, colorScheme: 'light' });
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const note = page.getByRole('region', { name: 'Automatic staffing is on' });

  await open(page, '&staffingnote');
  await note.waitFor();
  await page.screenshot({ path: join(out, 'staffing-note.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 760, height: 820 });
  await page.screenshot({ path: join(out, 'staffing-note-narrow.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1280, height: 820 });

  await note.getByRole('link', { name: 'Settings → Automatic staffing' }).click();
  const heading = page.locator('#settings-automatic-staffing h2');
  await heading.waitFor();
  await page.waitForFunction((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }, await heading.elementHandle());
  await page.screenshot({ path: join(out, 'staffing-note-settings.png'), animations: 'disabled' });

  await note.getByRole('button', { name: 'Close this notice' }).click();
  await note.waitFor({ state: 'detached' });
  await open(page, '&staffingnote');
  await page.waitForTimeout(500);
  assert.equal(await note.count(), 0, 'closed once, it stays closed');
  assert.deepEqual(errors, []);
  console.log('staffing note check passed');
} finally {
  await browser.close();
}
