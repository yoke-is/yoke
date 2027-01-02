// Headless check that an agent's live view offers its prompt's options as buttons, that 1, 2 and 3
// each press that option, and that a press on a prompt that has changed presses nothing and puts
// up the one there now, in the live view and in the chat.
//   python3 scripts/check-ui.py --base origin/main -- node dev/livePromptChoices.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const LATE = "Nothing was pressed: AD's question had changed or left its screen before the answer reached it.";
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const chat = page.locator('.agent-prompt');
  const live = page.locator('.live-view');
  const option = live.locator('.live-prompts .options button');
  const load = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await chat.first().waitFor();
  };
  const openLive = async () => {
    await page.evaluate(async () => {
      const [{ openLive }, { state }] = await Promise.all([import('/src/components/liveView.ts'), import('/src/app.ts')]);
      openLive(state.projects.find((p) => p.id === state.selected), 'sous');
    });
    await live.waitFor();
    await live.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  };
  const pressed = () => page.evaluate(() => window.__pressed);

  await load('prompt&calm');
  await openLive();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/live-choices-${tag}.png` });
  assert.equal(await option.count(), 3, 'the live view has a button for each option');
  const box = await live.boundingBox();
  for (const b of await option.all()) {
    const o = await b.boundingBox();
    assert.ok(o.x >= box.x && o.x + o.width <= box.x + box.width, 'each option fits in the view');
  }
  for (const n of [1, 2, 3]) {
    await load('prompt&calm');
    await openLive();
    const label = (await option.nth(n - 1).textContent()).replace(/^\d+\. /, '');
    await option.nth(n - 1).click();
    await live.locator('.live-prompt-note').waitFor();
    assert.equal(await live.locator('.live-prompt-note').textContent(), `Pressed \u201c${label}\u201d on AD's terminal.`);
    assert.equal(await option.count(), 0, 'an answered prompt leaves');
    assert.deepEqual(await pressed(), [n]);
  }
  await page.screenshot({ path: `${out}/live-pressed-${tag}.png` });

  // The agent moved on to another prompt before the press.
  await load('prompt&calm');
  await openLive();
  await option.first().waitFor();
  // Both at once, so no read of the screen comes between the change and the press.
  await page.evaluate(() => { window.__promptChanges(); document.querySelector('.live-prompts .options button').click(); });
  await live.locator('.live-prompt-note').waitFor();
  assert.equal(await live.locator('.live-prompt-note').textContent(), LATE);
  await live.locator('.question', { hasText: 'Do you want to make this edit?' }).waitFor({ timeout: 2000 });
  assert.deepEqual(await option.allTextContents(), ['1. Yes', '2. No']);
  assert.deepEqual(await pressed(), []);
  await live.locator('.screen', { hasText: 'src/login.ts' }).waitFor({ timeout: 1000 });
  await page.screenshot({ path: `${out}/live-stale-${tag}.png` });

  await load('prompt&calm');
  await page.evaluate(() => { window.__promptChanges(); document.querySelector('.agent-prompt .options button').click(); });
  await chat.locator('.question', { hasText: 'Do you want to make this edit?' }).waitFor({ timeout: 2000 });
  // In the chat it is the card's detail, not a line of its own.
  assert.equal(await page.locator('.prompt-note').count(), 0);
  assert.equal(await chat.first().getAttribute('title'), LATE);
  assert.deepEqual(await pressed(), []);

  // An optional tip that closed by itself takes its Not now away within one check.
  await load('prompt=offer&calm');
  await page.evaluate(() => window.__promptLeaves());
  await page.locator('.agent-offer').waitFor({ state: 'detached', timeout: 7000 });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
