// Headless check: pressing an agent's pill in the chat opens that agent's side panel, with what it
// works on, its screen and its recent lines; the X and Escape close it.
//   python3 scripts/check-ui.py -- node dev/agentPanel.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.vc-text');
  await box.waitFor();
  await box.click();
  await page.keyboard.type('what is @app doing?');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  const pill = page.locator('.msg.me .bubble').filter({ hasText: 'doing?' }).last().locator('.agent-pill');
  await pill.waitFor();
  await page.waitForTimeout(500);
  await pill.click();
  const panel = page.locator('.side-panel[data-panel="agent"]');
  await panel.waitFor();
  await page.waitForTimeout(800);
  const seen = await panel.evaluate((el) => ({
    title: el.querySelector('h3')?.textContent,
    headings: [...el.querySelectorAll('h4')].map((x) => x.textContent),
    task: el.querySelector('.agent-panel-work [data-bead-id]')?.getAttribute('data-bead-id') ?? null,
    doing: el.querySelector('.agent-panel-doing')?.textContent,
    lines: el.querySelectorAll('.agent-panel-line').length,
  }));
  console.log(seen);
  assert.equal(seen.title, 'app');
  assert.deepEqual(seen.headings, ['Working on', 'Screen', 'Recent activity']);
  await page.screenshot({ path: `${out}/agent-panel${tag}.png` });
  await panel.locator('.side-panel-close').click();
  await panel.waitFor({ state: 'detached' });
  await pill.click();
  await panel.waitFor();
  await page.locator('.chat-thread, .chat').first().click({ position: { x: 5, y: 5 } }).catch(() => {});
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
