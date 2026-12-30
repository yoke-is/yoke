// python3 scripts/check-ui.py -- node dev/personFace.check.mjs [OUT_DIR]
// Pressing a person's picture or their name on a message opens their side panel, in the channel and
// in an open thread, for the viewer's own messages and other people's, in Chromium and WebKit, as the
// project's owner and as someone invited. The keyboard has one stop for the two.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const now = Date.now() - 3_600_000;
const quote = (id) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: 'Owner', text: 'x' })}\n[End quoted Yoke message]`;
const priya = { role: 'guest', id: 'm1', name: 'Priya Nair' };
const ask = (id, min, text, more = {}) => ({ type: 'sent', id, at: now + min * 60_000, to: ID, label: 'AD', text, ...more });
const answer = (id, min, text) => ({ type: 'reply', id, at: now + min * 60_000, file: `${id}.md`, seq: null, is_final: true, text });
const events = [
  ask('mine', 1, 'Who can check the pricing copy?'),
  answer('mine', 2, 'Priya can, this afternoon.'),
  ask('hers', 3, "I'll take it after lunch.", { author: priya }),
  answer('hers', 4, 'Thanks, I noted it.'),
  ask('under', 5, 'Done. Two typos fixed.', { author: priya, context: quote('mine') }),
  answer('under', 6, 'Shipped.'),
];

async function run(engine, view) {
  const name = `${engine.name()}-${view}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    await page.addInitScript(([id, list]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(list)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&ownphoto&photos&update=none&members=3${view === 'guest' ? '&mode=guest' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="hers"]').waitFor({ state: 'attached' });
    const panel = page.locator('aside.person-panel');
    const row = (scope, id) => page.locator(`${scope} [data-msg="${id}"] > .who`);
    const openThread = async () => {
      if (await page.locator('.thread-list').count()) return;
      await page.locator('.thread .thread-bar[data-thread="mine"]').click();
      await page.locator('.thread-list [data-msg="under"]').waitFor();
    };
    const opens = async (scope, id) => {
      const who = row(scope, id);
      if (scope === '.thread-list') await openThread();
      const says = await who.locator('b').innerText();
      for (const part of ['.msg-face', 'b']) {
        // The panel takes the thread's place, so the thread is opened again for each press.
        if (scope === '.thread-list') await openThread();
        await who.locator(part).click();
        await panel.waitFor();
        assert.equal(await panel.locator('.side-panel-head h3').innerText(), says, `${name}: ${part} of ${id} in ${scope}`);
        if (out && part === '.msg-face') await page.screenshot({ path: `${out}/${name}-${scope.slice(1)}-${id}.png` });
        if (scope === '.thread') await who.locator(part).click();
        else await panel.locator('.side-panel-close').click();
        await panel.waitFor({ state: 'detached' });
      }
    };
    await opens('.thread', 'hers');
    await opens('.thread', 'mine');
    const stops = await row('.thread', 'hers').evaluate((el) => [...el.querySelectorAll(':scope > *')].filter((x) => x.tabIndex >= 0 && !x.matches('.who-tools')).length);
    assert.equal(stops, 1, `${name}: one Tab stop for the picture and the name`);
    await openThread();
    if (out) await page.screenshot({ path: `${out}/${name}-thread-open.png` });
    await opens('.thread-list', 'under');
    await opens('.thread-list', 'mine');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) await Promise.all(['host', 'guest'].map((view) => run(engine, view)));
console.log('person face check passed');
