// Headless check of the limit banner's agent list: which agents on the near-full account switch
// in place, which a new agent replaces, and which stay and why; and the step the person can take.
//   python3 scripts/check-ui.py -- node dev/limitAgents.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(60_000); // a busy Mac loads the page slowly
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.limit-chip').click();
    await page.locator('#limit-details').waitFor();
  };
  const lines = () => page.locator('.limit-agents li').allTextContents();

  await open('accounts&limit=93');
  await page.screenshot({ path: `${out}/1-usage-agents${tag}.png` });
  if (!tag || tag === '-after') {
    assert.deepEqual(await lines(), [
      'Replaced by a new agent with the same tickets: an agent.',
      'Stay: the Concierge, 3 agents (not confirmed as yours).',
    ]);
    await open('accounts&limit=93&solo');
    assert.equal(await page.locator('.limit-agents').count(), 0, 'no list without somewhere to move');
  }
  // The step, in light and dark: agents about to move, moving now, and with nowhere to go.
  for (const [name, query, step] of [
    ['2-about-to-move', 'accounts&limit=85', 'You don’t need to do anything. To move agents sooner, choose 80% in Settings → Usage limits.'],
    ['3-moving', 'accounts&limit=93', 'You don’t need to do anything. To give agents more room, add another Claude account in Settings → Accounts.'],
    ['4-no-room', 'accounts&limit=93&solo', 'Add another Claude account in Settings → Accounts, or wait for this account’s limit to reset.'],
  ]) {
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await open(query);
      await page.locator('.limit-bar').screenshot({ path: `${out}/${name}-${scheme}${tag}.png` });
    }
    if (tag && tag !== '-after') continue;
    const said = await page.locator('.limit-plan > span').nth(1).textContent();
    assert.match(said, /^What you can do · .* This account’s \S+ limit is nearly full too, and resets in 4d 1[45]h\.$/);
    assert.ok(said.startsWith(`What you can do · ${step} This account’s`), `${query}: ${said}`);
  }
  // Neither running nor paused agents move on their own: no plan, but still a step.
  await page.evaluate(() => { localStorage.setItem('yoke-mock-switch-at', '0'); localStorage.setItem('yoke-mock-move-paused', 'false'); });
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await open('accounts&limit=85');
    await page.locator('.limit-bar').screenshot({ path: `${out}/5-moves-off-${scheme}${tag}.png` });
  }
  if (!tag || tag === '-after') {
    const said = await page.locator('.limit-plan').allTextContents();
    assert.equal(said.length, 1, 'moves off: there is a step');
    assert.match(said[0], /^What you can do · Choose when Yoke moves agents in Settings → Usage limits, or wait for this account’s limit to reset\. This account’s \S+ limit is nearly full too, and resets in 4d 1[45]h\.$/);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
