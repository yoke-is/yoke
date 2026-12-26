// Headless check of steering a busy agent from the mock's composer with ⌥↩, and that in WebKit a
// typed two-word name reaches its own agent, not another person's that has its first word as a name.
//   python3 scripts/check-ui.py -- node dev/steer.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const safari = await webkit.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.composer-wrap .vc-text');
  await box.waitFor();
  assert.match(await box.evaluate((el) => el.placeholder), /⌥↩ to steer one mid-task$/);
  await page.locator('.composer-wrap').screenshot({ path: `${out}/1-placeholder.png` });
  await box.click();
  await box.fill('@mock use the v2 endpoint instead');
  await page.keyboard.press('Escape');
  await box.press('Alt+Enter');
  const note = page.locator('.working.steered').last();
  await note.waitFor();
  assert.equal(await note.textContent(), "Steered: typed into mock's current work");
  assert.equal(await box.evaluate((el) => el.value), '');
  await page.screenshot({ path: `${out}/2-steered.png` });
  await box.fill('@mock FAILPRESS keep going');
  await page.keyboard.press('Escape');
  await box.press('Alt+Enter');
  await page.locator('.working.slow.steered').waitFor();
  await page.screenshot({ path: `${out}/3-enter-failed.png` });
  await box.fill('a note for the Concierge');
  await box.press('Alt+Enter');
  await page.getByText("Steer goes to one of this project's agents").waitFor();
  assert.equal(await box.evaluate((el) => el.value), 'a note for the Concierge');
  await page.screenshot({ path: `${out}/4-refused.png` });
  await box.fill('@ops yes');
  await page.keyboard.press('Escape');
  await box.press('Alt+Enter');
  await page.getByText('ops is waiting on a question or is blocked').waitFor();
  assert.equal(await box.evaluate((el) => el.value), '@ops yes');
  await page.screenshot({ path: `${out}/5-blocked-refused.png` });
  // As a guest: an Owner is told the host approves requests first; a Collaborator, that only Owners can.
  for (const access of ['owner', 'collaborator']) {
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.searchParams.set('mode', 'guest');
    url.searchParams.set('access', access);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    const guestBox = page.locator('.composer-wrap .vc-text');
    await guestBox.waitFor();
    assert.doesNotMatch(await guestBox.evaluate((el) => el.placeholder), /steer/);
    await guestBox.fill('@mock use the v2 endpoint instead');
    await page.keyboard.press('Escape');
    await guestBox.press('Alt+Enter');
    await page.getByText(access === 'owner' ? 'DROdio approves each request to their agents first' : 'Only an Admin can steer').waitFor();
    assert.equal(await guestBox.evaluate((el) => el.value), '@mock use the v2 endpoint instead');
    await page.screenshot({ path: `${out}/6-guest-${access}.png` });
  }
  // WebKit types a no-break space after a word, so "Finch Helper" is written with one.
  const typed = await safari.newPage({ viewport: { width: 1280, height: 860 } });
  typed.on('pageerror', (e) => errors.push(e.message));
  await typed.addInitScript(() => localStorage.setItem('yoke-mock-agent-names', JSON.stringify({ '01SEEDLOCAL': { mock: 'Finch Helper' } })));
  await typed.goto(`${process.env.YOKE_MOCK_URL}?members=3&owneragent=1&relay=up&silent=1&update=none`);
  await typed.locator('.owner-agents-group').waitFor();
  await typed.locator('.composer-wrap .vc-text').click();
  await typed.keyboard.type('@Finch Helper check');
  await typed.keyboard.press('Enter');
  await typed.locator('.msg.me .bubble', { hasText: 'check' }).last().waitFor();
  const sent = await typed.evaluate(() => JSON.parse(localStorage.getItem('yoke-mock-thread-01SEEDLOCAL') ?? '[]').filter((e) => e.type === 'sent').at(-1)?.cook);
  assert.deepEqual({ sent, others: await typed.evaluate(() => window.mockOwnerAgentCalls) }, { sent: 'mock', others: [] });
  assert.deepEqual(errors, []);
  console.log('steer check passed');
} finally {
  await browser.close();
  await safari.close();
}
