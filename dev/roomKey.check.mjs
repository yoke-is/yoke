// Headless check: what Share and the host's chat show of a project's key: who needs to confirm a
// device and the Remove that names them, a change that stopped, and a room out of step, where
// Stop sharing is the only control.
//   SHOT_DIR=DIR python3 scripts/check-ui.py -- node dev/roomKey.check.mjs
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const out = process.env.SHOT_DIR ?? '.';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
const errors = [];
async function open(roomkey) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (e) => errors.push(e.message));
  const url = new URL(process.env.YOKE_MOCK_URL);
  for (const [k, v] of [['members', '3'], ['relay', 'up'], ['silent', '1'], ['update', 'none'], ['roomkey', roomkey]]) url.searchParams.set(k, v);
  await page.goto(url.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  return page;
}
async function share(page) {
  await page.locator('.side button.people-invite').click();
  const dialog = page.getByRole('dialog', { name: /^Share the .+ project$/ });
  await dialog.locator('.room').waitFor();
  return dialog;
}
const fits = async (el) => assert.ok(await el.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), 'nothing spills sideways');
try {
  for (const width of [1280, 760]) {
    const page = await open('devices');
    const dialog = await share(page);
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await dialog.getByText('Needs to confirm a device').count(), 2);
    assert.equal(await dialog.getByText('A device of theirs missed the new key').count(), 1);
    const bo = dialog.locator('.share-person', { hasText: 'Bo Chen' });
    await bo.getByRole('button', { name: 'Remove' }).click();
    await bo.getByText("Sam Ortiz and Priya Nair haven't confirmed a device yet and lose this project until they do.").waitFor();
    await fits(dialog);
    await bo.scrollIntoViewIfNeeded();
    await dialog.screenshot({ path: `${out}/room-key-remove-${width}.png` });
    await bo.getByRole('button', { name: 'Remove Bo Chen' }).click();
    await bo.waitFor({ state: 'detached' });
    await page.close();
  }
  {
    const page = await open('failed');
    const card = page.locator('.agent-prompt', { hasText: "Changing this project's key stopped: Yoke's server didn't answer." });
    await card.waitFor();
    await card.screenshot({ path: `${out}/room-key-failed-card.png` });
    const dialog = await share(page);
    await dialog.screenshot({ path: `${out}/room-key-failed-share.png` });
    await dialog.getByRole('button', { name: 'Try again' }).click();
    await dialog.locator('.room-key').waitFor({ state: 'detached' });
    await card.waitFor({ state: 'detached' });
    await page.close();
  }
  {
    const page = await open('outofstep');
    const card = page.locator('.agent-prompt', { hasText: 'Stop sharing, then share it again.' });
    await card.waitFor();
    assert.equal(await page.locator('.agent-prompt').count(), 1, 'no one waiting can be answered');
    await card.screenshot({ path: `${out}/room-key-out-card.png` });
    const dialog = await share(page);
    assert.deepEqual(await dialog.locator('.room button').allTextContents(), ['Stop sharing…']);
    await dialog.getByRole('button', { name: 'Stop sharing…' }).click();
    await dialog.getByText('Stop sharing for good?').waitFor();
    await dialog.screenshot({ path: `${out}/room-key-out-share.png` });
    await dialog.getByRole('button', { name: 'Stop sharing', exact: true }).click();
    await dialog.getByRole('button', { name: 'Invite someone to this project' }).waitFor();
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log('Room key: devices, Remove, a stopped change and out of step shown');
} finally {
  await browser.close();
}
