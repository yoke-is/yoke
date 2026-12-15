// Headless check of a long paste in the mock: pill in the box, its dialog, sent as a pill, shown as text.
//   python3 scripts/check-ui.py -- node dev/pastePill.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const NOTES = [
  'Call notes, product review',
  '',
  'We walked through the onboarding flow end to end. The first screen asks for too much at once:',
  'people want to see the board before they connect anything. Two of the five testers stopped at',
  'the sign-in step and asked whether they could look around first.',
  '',
  'What worked:',
  '- The agents panel made it obvious who was doing what.',
  '- Pasting a screenshot into the chat felt natural.',
  '- Everyone found the Stop button without being told.',
  '',
  'What to change:',
  '- Let people browse a sample project before signing in.',
  '- Shorten the first message the Concierge sends; it reads like a manual.',
  '- Show progress on long tasks as a single line, not a stream of notes.',
  '',
  'Next steps: draft the sample project, rewrite the greeting, and test again on Friday.',
].join('\n');

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.composer-wrap textarea');
  await box.waitFor();
  await box.click();
  await box.fill('Can you turn these into tasks?');
  const paste = (text) => box.evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
  await paste(NOTES);
  const pill = page.locator('.composer-wrap .paste-pill');
  await pill.waitFor();
  assert.equal(await box.inputValue(), 'Can you turn these into tasks?', 'the paste stays out of the words');
  await page.locator('.composer-wrap').screenshot({ path: `${out}/1-composer-pill.png` });
  await page.screenshot({ path: `${out}/1b-composer-pill-window.png` });

  await pill.locator('.paste-open').click();
  const dialog = page.getByRole('dialog', { name: 'Pasted text #1' });
  await dialog.waitFor();
  assert.equal(await dialog.locator('.paste-body').textContent(), NOTES);
  await page.screenshot({ path: `${out}/2-dialog.png` });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });

  await page.locator('.vc-send').click();
  const sent = page.locator('.msg.me').filter({ hasText: 'Can you turn these into tasks?' }).last();
  await sent.locator('.paste-pill').waitFor();
  assert.equal(await sent.locator('.code-block').count(), 0, 'no raw fence in the thread');
  await sent.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/3-sent-pill.png` });

  await sent.locator('.paste-open').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Show as regular text' }).click();
  const plain = page.locator('.msg.me').filter({ hasText: 'Can you turn these into tasks?' }).last().locator('.paste-plain');
  await plain.waitFor();
  assert.equal(await plain.textContent(), NOTES);
  await plain.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/4-sent-as-text.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
