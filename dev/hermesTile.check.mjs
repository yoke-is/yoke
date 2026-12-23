// Headless check of Add agents → Hermes: its tile, a form with no account, model or effort,
// setup help when it can't run, and no sideways scroll in a wide or a narrow window.
//   python3 scripts/check-ui.py -- node dev/hermesTile.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const errors = [];
const openHermes = async (width, query) => {
  const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}${query}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.bar-act', { hasText: 'Add agents' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add agents' });
  await dialog.locator('.where-here').click();
  await dialog.locator('.type-tile', { hasText: 'Hermes' }).click();
  return { page, dialog };
};
try {
  for (const width of [1100, 390]) {
    const { page, dialog } = await openHermes(width, '');
    const form = dialog.getByRole('form', { name: 'New Hermes agent' });
    assert.equal(await form.locator('select').count(), 0, 'nothing to pick but a name and folder');
    await page.screenshot({ path: `${out}/form-${width}.png` });
    const spill = await dialog.evaluate((d) => d.scrollWidth - d.clientWidth);
    assert.ok(spill <= 0, `the dialog scrolls sideways by ${spill}px at ${width}px`);
    await form.getByRole('button', { name: 'Add', exact: true }).click();
    await dialog.locator('.hire-status', { hasText: /^Added \w+\. It's starting up/ }).waitFor();
    await page.close();
  }
  for (const [mode, commands] of [
    ['missing', ['curl -fsSL https://hermesagent.com/install.sh | bash', 'hermes setup']],
    ['signedout', ['hermes setup']],
  ]) {
    const { page, dialog } = await openHermes(390, `?hire=${mode}`);
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    const status = dialog.locator('.hire-status');
    await status.getByText('then click Add again', { exact: false }).or(status.getByText('Then click Add again', { exact: false })).first().waitFor();
    const text = await status.textContent();
    for (const c of commands) assert.ok(text.includes(c), `${mode} names ${c}: ${text}`);
    await status.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/${mode}-390.png` });
    const spill = await dialog.evaluate((d) => d.scrollWidth - d.clientWidth);
    assert.ok(spill <= 0, `${mode}: the dialog scrolls sideways by ${spill}px`);
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log('hermes tile check: ok');
} finally {
  await browser.close();
}
