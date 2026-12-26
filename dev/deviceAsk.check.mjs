// Headless check of a member's new device: the host types its code and admits it, and the joined
// Mac shows the code and waits for its own person's press.
//   python3 scripts/check-ui.py -- node dev/deviceAsk.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
try {
  for (const [size, width] of [['wide', 1280], ['narrow', 760]]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const open = async (query) => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&relay=up&update=none&${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    };
    await open('members=2&devices');
    await page.locator('.side button.people-invite').first().click();
    const dialog = page.locator('[role="dialog"][aria-label^="Share the "]');
    const rows = dialog.locator('.device-ask');
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    const [first, second] = [rows.nth(0), rows.nth(1)];
    const admit = first.locator('.device-ask-admit');
    assert.equal(await admit.isDisabled(), true, 'Admit waits for the code');
    // Another device's code is wrong for this row.
    await first.locator('.device-ask-code').pressSequentially('654321');
    await first.getByRole('alert').waitFor();
    assert.match(await first.innerText(), /The codes don't match/);
    assert.equal(await admit.isDisabled(), true);
    await dialog.screenshot({ path: `${out}/${size}-1-wrong.png` });
    await first.locator('.device-ask-code').fill('');
    await first.locator('.device-ask-code').pressSequentially('123 456');
    await first.locator('.device-ask-matched').waitFor();
    assert.equal(await admit.isDisabled(), false);
    assert.equal(await second.locator('.device-ask-admit').isDisabled(), true, 'only its own row');
    await dialog.screenshot({ path: `${out}/${size}-2-matched.png` });
    await admit.click();
    await page.waitForFunction(() => document.querySelectorAll('.device-ask').length === 1);

    await open('mode=guest&devices');
    const notice = page.locator('.device-notice');
    await notice.getByRole('button', { name: 'Ask the owner' }).click();
    await notice.locator('.device-code', { hasText: '123 456' }).waitFor();
    await page.screenshot({ path: `${out}/${size}-3-code.png` });
    await notice.getByRole('button', { name: 'The owner sees this code' }).click();
    await notice.getByText('once the owner presses Admit').waitFor();
    await page.screenshot({ path: `${out}/${size}-4-confirmed.png` });
    await page.evaluate(() => window.__deviceAdmitted());
    await notice.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('device ask: both sides, wide and narrow, passed');
} finally {
  await browser.close();
}
