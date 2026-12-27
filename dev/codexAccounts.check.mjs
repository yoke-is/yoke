// Headless check that Add agent offers a saved Codex account only on a swarm that can run agents on it.
//   python3 scripts/check-ui.py -- node dev/codexAccounts.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  for (const [swarm, want] of [
    ['old', ['Codex work · 20% used (not yet usable by agents)', 'Codex old (not yet usable by agents)']],
    ['new', ['Codex work · 20% used', 'Codex old (sign in to it again to use it)']],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    await page.goto(`${process.env.YOKE_MOCK_URL}?accounts&codex=${swarm}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.bar-act', { hasText: 'Add agents' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add agents' });
    await dialog.locator('.where-here').click();
    await dialog.locator('.type-tile', { hasText: 'Codex' }).click();
    const pick = dialog.locator('select[name=account]');
    await pick.locator('option', { hasText: 'Codex old' }).waitFor({ state: 'attached' });
    const options = await pick.locator('option').evaluateAll((os) => os.map((o) => [o.textContent, o.disabled]));
    console.log(swarm, JSON.stringify(options));
    if (swarm === 'new') await pick.selectOption({ label: want[0] });
    await pick.evaluate((el) => { el.size = el.options.length; });
    await dialog.locator('form.hire').screenshot({ path: `${out}/codex-accounts-${swarm}-${tag}.png` });
    assert.deepEqual(options.slice(1).map(([t]) => t), want);
    assert.deepEqual(options.slice(1).map(([, off]) => off), swarm === 'new' ? [false, true] : [true, true]);
    await page.close();
  }
  console.log('ok');
} finally {
  await browser.close();
}
