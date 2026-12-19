// Headless look at Settings > Push to talk: Fn is the default key, a key chosen there is kept, and
// the chat composer names the chosen key.
//   python3 scripts/check-ui.py -- node dev/talkKey.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { openSettings } from './settings.mjs';

const out = process.argv[2] ?? tmpdir();
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async () => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?voice=1`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  };
  const caption = async () => {
    await page.evaluate(() => localStorage.setItem('yoke.voice.mode', 'ptt'));
    await open();
    const bar = page.locator('.vc', { hasText: /to talk/ }).first();
    await bar.waitFor();
    const hint = bar.locator('.vc-state');
    const button = bar.locator('.vc-modes button[data-mode="ptt"]');
    // The key is a pill in both, and Push is gone from the prompt bar.
    assert.equal(await hint.locator('kbd.talk-key').textContent(), await button.locator('kbd.talk-key').textContent());
    assert.doesNotMatch(await bar.locator('.vc-row').textContent(), /Push/);
    assert.equal(await button.textContent(), await hint.textContent());
    return hint.textContent();
  };
  const shootBar = (name) => page.locator('.vc', { hasText: /to talk/ }).first().screenshot({ path: `${out}/${name}` });

  await open();
  await page.evaluate(() => localStorage.removeItem('yoke.voice.talkKey'));
  assert.equal(await caption(), 'Fn to talk');
  await page.screenshot({ path: `${out}/1-composer-fn.png` });
  await shootBar('1b-prompt-bar-fn.png');

  await openSettings(page);
  await page.locator('nav.settings-nav').getByRole('button', { name: 'Push to talk' }).click();
  const section = page.locator('section[aria-label="Push to talk"]');
  const select = section.getByLabel('Key to hold');
  assert.equal(await select.inputValue(), 'Fn');
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: `${out}/2-setting-default-fn.png` });

  await select.selectOption('MetaLeft');
  assert.equal(await page.evaluate(() => localStorage.getItem('yoke.voice.talkKey')), 'MetaLeft');
  await section.screenshot({ path: `${out}/3-setting-left-command.png` });

  assert.equal(await caption(), 'left ⌘ to talk');
  await page.screenshot({ path: `${out}/4-composer-left-command.png` });
  await shootBar('4b-prompt-bar-left-command.png');
  await openSettings(page);
  await page.locator('nav.settings-nav').getByRole('button', { name: 'Push to talk' }).click();
  assert.equal(await page.locator('section[aria-label="Push to talk"]').getByLabel('Key to hold').inputValue(), 'MetaLeft', 'the choice stays picked');

  assert.deepEqual(errors, []);
  console.log('talk key check passed');
} finally {
  await browser.close();
}
