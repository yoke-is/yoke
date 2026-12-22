// python3 scripts/check-ui.py [--base origin/main] -- node dev/mentionPressed.check.mjs OUT_DIR
// A person's @mention pill says whether their side panel is open, as their name pill does: pressed
// while the panel is open, from either pill, and not pressed once it closes, across the chat's
// redraws.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none&relay=up&people&dms&personpanel';

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => (new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort()));
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  const box = page.locator('.vc-text');
  await box.click();
  await box.pressSequentially('can you look at the welcome email with @Priya ');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  const bubble = page.locator('.msg .bubble', { hasText: 'look at the welcome email' }).last();
  const mention = bubble.locator('button.person-mention');
  await mention.waitFor({ timeout: 15_000 });
  const pressed = () => mention.getAttribute('aria-pressed');
  console.log(`${tag}: mention aria-pressed before opening: ${await pressed()}`);
  if (tag === 'before') process.exit(0);
  assert.equal(await pressed(), 'false');

  // Opened from Priya's name pill elsewhere in the chat: the mention says so too.
  const name = page.locator('.person-pill', { hasText: 'Priya Nair' }).first();
  await name.click();
  const panel = page.locator('aside.person-panel');
  await panel.waitFor();
  assert.equal(await panel.locator('.side-panel-head h3').innerText(), 'Priya Nair');
  assert.equal(await name.getAttribute('aria-pressed'), 'true');
  assert.equal(await pressed(), 'true');
  // Still so after the chat has drawn again.
  await page.waitForTimeout(6000);
  assert.equal(await pressed(), 'true');
  await page.screenshot({ path: join(output, `mention-pressed-${tag}.png`) });

  // Pressed again, the mention closes the panel, and neither pill is pressed.
  await mention.click();
  await panel.waitFor({ state: 'detached' });
  assert.equal(await pressed(), 'false');
  assert.equal(await name.getAttribute('aria-pressed'), 'false');
  await page.screenshot({ path: join(output, `mention-closed-${tag}.png`) });
  assert.deepEqual(errors, []);
  console.log('ok: the mention pill follows the panel');
} finally {
  await browser.close();
}
