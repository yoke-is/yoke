// Headless check of a new project's chat before its Concierge has answered: a slow start says it is
// getting ready, a failed start and a signed-out Claude say why after a minute, each with one press
// that fixes it, and none counts Yoke's tries. Where it can't be started again safely there is no button,
// and Hand it out stays on screen while its work waits for that.
//   python3 scripts/check-ui.py -- node dev/conciergeStart.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const id = '01MOCKNEW';
try {
  const errors = [];
  const open = async (concierge, age, scheme = 'light') => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: scheme })).newPage();
    page.setDefaultTimeout(Number(process.env.WAIT_MS ?? 20_000));
    page.on('pageerror', (e) => errors.push(e.message));
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.search = new URLSearchParams({ signedin: '1', silent: '1', update: 'none', concierge });
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(({ id, at }) => {
      // On its own, as a new person's first project.
      localStorage.setItem('yoke-mock-projects', JSON.stringify([{ id, name: 'Bakery site', folder: '/Users/me/Projects/bakery', kitchen: { host: 'local', name: 'bakery' } }]));
      localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify([
        { type: 'sent', id: '01FIRST', at, text: 'Make a one-page site for my bakery.', to: id, label: 'Concierge' },
        { type: 'asked_again', id: '01FIRST', at: at + 1000, resent: false, ticket: 't1', retry: 1, author: { role: 'notice', name: 'Yoke' } },
      ]));
    }, { id, at: Date.now() - age });
    await page.reload();
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.concierge-start, .restart-held').first().waitFor();
    await page.locator('[data-msg="01FIRST"]').waitFor();
    return page;
  };
  const says = (page) => page.locator('.concierge-start p').first();
  const uncounted = async (page) => assert.doesNotMatch(await page.locator('main.chat').innerText(), /of 13|retry \d|\d+ times/i);
  const shot = (page, name) => page.screenshot({ path: `${out}/${name}.png`, animations: 'disabled' });
  const up = (page) => page.locator('.concierge-start').waitFor({ state: 'detached' });

  const slow = await open('slow', 5_000);
  assert.match(await says(slow).innerText(), /is getting ready\..*Your message is saved/);
  assert.equal(await slow.locator('.concierge-start button').count(), 0);
  await uncounted(slow);
  await shot(slow, 'slow-start');

  for (const scheme of ['light', 'dark']) {
    const failed = await open('failed', 70_000, scheme);
    const start = failed.getByRole('button', { name: 'Start it again' });
    await start.waitFor();
    assert.match(await says(failed).innerText(), /didn't start\. Claude opened, but never said it was ready/);
    assert.equal(await failed.locator('.concierge-start button').count(), 1);
    await uncounted(failed);
    await shot(failed, `failed-start-${scheme}`);
    await start.click();
    await failed.getByText('is getting ready').waitFor();
    await up(failed);
  }

  const stuck = await open('stuck', 70_000);
  await stuck.getByText('file a ticket from Help').waitFor();
  assert.match(await says(stuck).innerText(), /didn't start\..*open its screen from Agents/);
  assert.equal(await stuck.locator('.concierge-start button').count(), 0);
  await uncounted(stuck);
  await shot(stuck, 'cant-start');

  const held = await open('held', 70_000);
  await held.locator('main.chat').getByRole('button', { name: 'Hand it out' }).waitFor();
  assert.equal(await held.locator('.concierge-start').count(), 0);
  await shot(held, 'hand-it-out');

  const out2 = await open('signedout', 70_000);
  const signIn = out2.getByRole('button', { name: 'Sign in to Claude' });
  await signIn.waitFor();
  assert.match(await says(out2).innerText(), /Claude isn't signed in on this Mac/);
  await uncounted(out2);
  await shot(out2, 'signed-out');
  await signIn.click();
  // Signed in, it starts by itself.
  await up(out2);

  assert.deepEqual(errors, []);
  console.log('PASS: slow start, failed start, one without a button, work not handed out and signed-out Claude');
} finally {
  await browser.close();
}
