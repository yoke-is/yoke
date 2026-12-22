// Headless check of @mention pills in a sent message: a person's pill opens their page, and an
// agent's pill opens its live view.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/mentionPills.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?people&mentioned&relay=up&signedin=1&update=none&silent`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const box = page.locator('.vc-text');
  await box.click();
  await box.pressSequentially('@ranker please check the pricing copy with @Priya ');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  const bubble = page.locator('.msg .bubble', { hasText: 'please check the pricing copy' }).last();
  await bubble.waitFor();
  await page.screenshot({ path: `${out}/${tag}-1-mentions.png` });
  await bubble.screenshot({ path: `${out}/${tag}-2-bubble.png` });
  const agent = bubble.locator('button.agent-pill');
  const person = bubble.locator('button.person-mention');
  console.log(`${tag}: agent pills ${await agent.count()}, person pills ${await person.count()}; bubble: ${(await bubble.innerHTML()).length} chars`);
  if (tag === 'before') process.exit(0);
  assert.equal(await agent.count(), 1);
  assert.equal(await person.count(), 1);
  await agent.click();
  const panel = page.locator('.side-panel[data-panel="agent"]');
  await panel.waitFor();
  console.log('agent pill opened:', await panel.getAttribute('aria-label'));
  await page.screenshot({ path: `${out}/${tag}-3-agent-opened.png` });
  await page.keyboard.press('Escape');
  await page.locator('.msg .bubble', { hasText: 'please check the pricing copy' }).last().locator('button.person-mention').click();
  await page.locator('aside.person-panel').waitFor();
  console.log('person pill opened:', await page.locator('aside.person-panel .side-panel-head h3').innerText());
  await page.screenshot({ path: `${out}/${tag}-4-person-opened.png` });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
