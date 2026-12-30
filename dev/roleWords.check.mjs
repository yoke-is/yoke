// Headless check: an invited person's facts and the host's Share dialog name roles, not "guest".
//   python3 scripts/check-ui.py --base origin/main -- node dev/roleWords.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { redrawn } from './redrawn.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest`);
  await page.locator('html[data-mock-ready]').waitFor();
  const details = page.locator('summary', { hasText: 'Project details' });
  if (await details.count()) await details.first().click();
  const facts = page.locator('.facts-box').first();
  await facts.waitFor();
  await redrawn(() => facts.screenshot({ path: `${out}/${tag}-invited-facts.png` }));
  const you = await facts.locator('dt:has-text("You") + dd').textContent();
  console.log(`${tag} You: ${you}`);
  if (tag === 'after') assert.doesNotMatch(you, /guest/i);

  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&signedin`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.side button.people-invite').click();
  const dialog = page.getByRole('dialog').first();
  await dialog.waitFor();
  await page.waitForTimeout(400);
  await redrawn(() => dialog.screenshot({ path: `${out}/${tag}-share.png` }));
  const text = (await dialog.textContent()) ?? '';
  console.log(`${tag} Share mentions guest: ${/guest/i.test(text)}`);
  if (tag === 'after') assert.doesNotMatch(text, /guest/i);
  assert.deepEqual(errors, []);
  console.log(`role words check (${tag}): ok`);
} finally {
  await browser.close();
}
