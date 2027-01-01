// Headless check of Settings → Macs, Macs paired with your account, in the mock: the person's Macs on Yoke's server, online or
// last seen, Pair this Mac followed to its row, and Unpair back; Remove on another Mac, after its
// confirm, and one the server refuses; then a list that can't be read.
//   python3 scripts/check-ui.py -- node dev/settingsYourMacs.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&signedin${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await openSettings(page);
    const section = page.locator('section.your-macs-section');
    await section.scrollIntoViewIfNeeded();
    return section;
  };
  const rows = (section) => section.locator('.your-macs li');

  const section = await open('');
  await rows(section).first().waitFor();
  assert.deepEqual(await rows(section).allTextContents(), ['StudioOnlineRemove', 'MacBook AirLast seen 3 h agoRemove']);
  assert.equal(await section.locator('.your-macs-unpair').count(), 0, 'no Unpair for another Mac');
  const sections = await page.locator('section > h2').allTextContents();
  assert.deepEqual(sections.filter((name) => /^((Your|Paired) )?Macs$/.test(name)), ['Macs'], 'one section about Macs');
  assert.deepEqual(await page.locator('.settings-macs > section > h3').allTextContents(), ['Agents and room on your Macs', 'Macs paired with your account', 'Other Macs that run agents']);
  assert.deepEqual(sections.filter((name, i) => sections.indexOf(name) !== i), [], 'no two sections share a name');
  await page.screenshot({ path: `${out}/your-macs-1-list.png` });
  // A link to a name one of these parts had as a section still opens at that part.
  for (const [name, part] of [['Your Macs', '.fleet'], ['Macs', '.settings-macs'], ['Paired Macs', '.your-macs-section']]) {
    await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('yoke:open-settings', { detail })), name);
    await page.waitForFunction((selector) => ((top) => top >= 0 && top < 160)(document.querySelector(selector).getBoundingClientRect().top)
      && document.querySelector(selector).contains(document.activeElement), part, { timeout: 5000 })
      .catch(() => assert.fail(`Settings → ${name} opens at ${part}`));
    assert.equal(await page.locator('.settings-nav [aria-current="location"]').textContent(), 'Macs');
    await page.screenshot({ path: `${out}/macs-link-${name.toLowerCase().replaceAll(' ', '-')}.png` });
  }

  await section.locator('.your-macs-pair').click();
  await section.locator('.your-macs-pair', { hasText: 'Confirm with Touch ID or your password' }).waitFor();
  await page.screenshot({ path: `${out}/your-macs-2-pairing.png` });
  await rows(section).filter({ hasText: 'This Mac' }).waitFor();
  assert.equal(await section.locator('.your-macs-pair').isVisible(), false, 'Pair goes once this Mac is paired');
  assert.match((await rows(section).allTextContents())[0], /^Ana's MacBook ProThis MacOnlineUnpair$/);
  await page.screenshot({ path: `${out}/your-macs-3-paired.png` });

  await section.locator('.your-macs-unpair').click();
  await section.locator('.your-macs-pair').waitFor();
  assert.equal(await rows(section).filter({ hasText: 'This Mac' }).count(), 0);

  await section.locator('button.your-macs-remove[aria-label="Remove MacBook Air"]').click();
  const confirm = page.locator('dialog.confirm-dialog');
  await confirm.waitFor();
  assert.equal(await confirm.locator('h2').textContent(), 'Remove MacBook Air?');
  await page.screenshot({ path: `${out}/your-macs-6-remove-confirm.png` });
  await confirm.locator('.confirm-dialog-yes').click();
  await rows(section).filter({ hasText: 'MacBook Air' }).waitFor({ state: 'detached' });
  assert.deepEqual(await rows(section).allTextContents(), ['StudioOnlineRemove']);

  const refused = await open('&noderevoke=fail');
  await refused.locator('button.your-macs-remove[aria-label="Remove Studio"]').click();
  await page.locator('dialog.confirm-dialog .confirm-dialog-yes').click();
  await refused.locator('.your-macs-error', { hasText: "couldn't remove that Mac" }).waitFor();
  await refused.locator('button.your-macs-remove[aria-label="Remove Studio"]:not([disabled])').waitFor();
  assert.deepEqual(await rows(refused).allTextContents(), ['StudioOnlineRemove', 'MacBook AirLast seen 3 h agoRemove']);
  await page.screenshot({ path: `${out}/your-macs-7-remove-refused.png` });

  const revoked = await open('&nodemacs=revoked');
  await rows(revoked).filter({ hasText: "no longer accepts this Mac's key" }).waitFor();
  assert.equal(await revoked.locator('.your-macs-pair').isVisible(), false, 'Unpair comes before Pair');
  await page.screenshot({ path: `${out}/your-macs-5-revoked.png` });
  await revoked.locator('.your-macs-unpair').click();
  await revoked.locator('.your-macs-pair').waitFor();

  const failed = await open('&nodemacs=fail');
  await failed.locator('.your-macs-note.error').waitFor();
  assert.equal(await rows(failed).count(), 0);
  assert.equal(await failed.locator('.your-macs-pair').isVisible(), false);
  await page.screenshot({ path: `${out}/your-macs-4-unreadable.png` });

  assert.deepEqual(errors, []);
  console.log('Paired Macs: ok');
} finally {
  await browser.close();
}
