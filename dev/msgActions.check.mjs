// Headless check of a chat message's actions: Copy, Reply, the Secret link when the host can make
// one, and the More menu.
//   python3 scripts/check-ui.py -- node dev/msgActions.check.mjs OUT_DIR [before]
// Run by hand, like the other dev/*.check.mjs; it is not part of npm test.
// With "before", only screenshots are taken (for comparing with the code before a change).
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { closeReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const before = process.argv[3] === 'before';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const box = page.locator('.composer-wrap .vc-text');
  await box.fill('Ship the onboarding copy today.');
  await box.press('Enter');
  await page.locator('main.chat .msg.me').last().waitFor();
  const rows = [['mine', 'main.chat .msg.me'], ['reply', '.thread-panel .msg:not(.progress):has(> .reply-body)']];
  /** An agent's answer is in its question's thread. */
  const reach = async (name) => { if (name === 'reply') await page.locator('main.chat .thread-bar').last().click(); };
  // Copy, then Reply, then the Secret link when there is one, then the ⋯ menu.
  const order = async (who, name, secret) => {
    const kids = await who.evaluate((el) => [...el.children].map((c) => c.className));
    const copy = kids.findIndex((c) => c.split(' ').includes('copy'));
    assert.notEqual(copy, -1, `${name}: has a Copy button`);
    assert.match(kids[copy + 1] ?? '', /message-reply/, `${name}: Reply sits right after Copy (${kids.join(' | ')})`);
    const expected = secret ? [/message-secret-link/, /msg-menu/] : [/msg-menu/];
    expected.forEach((re, i) => assert.match(kids[copy + 2 + i] ?? '', re, `${name}: then ${secret ? 'Secret link, then ⋯' : '⋯'} (${kids.join(' | ')})`));
  };
  for (const [name, sel] of rows) {
    await reach(name);
    const msg = page.locator(sel).last();
    await msg.scrollIntoViewIfNeeded();
    await msg.hover();
    const who = name === 'mine' ? msg.locator('.bubble') : msg.locator(':scope > .who');
    await page.waitForTimeout(200);
    // The sender's buttons sit on the bubble's top edge, so leave room around the message.
    const m = await msg.boundingBox();
    await page.screenshot({ path: `${out}/${name}-toolbar.png`, clip: { x: Math.max(0, m.x - 20), y: Math.max(0, m.y - 24), width: Math.min(m.width + 40, 1280 - Math.max(0, m.x - 20)), height: m.height + 44 } });
    if (!before) await order(who, name, true);
    await msg.locator('.msg-menu > summary').last().click();
    const items = msg.locator('.msg-menu[open] .items');
    await items.waitFor();
    const box = await items.boundingBox();
    await page.screenshot({ path: `${out}/${name}-menu.png`, clip: { x: Math.max(0, box.x - 220), y: Math.max(0, box.y - 70), width: Math.min(700, 1280 - Math.max(0, box.x - 220)), height: box.height + 110 } });
    if (!before) {
      const pill = items.locator('.message-menu-id .msg-pill');
      const lines = await pill.evaluate((el) => { const s = getComputedStyle(el); const lh = parseFloat(s.lineHeight) || 16; return (el.getBoundingClientRect().height - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom)) / lh; });
      assert.ok(lines < 1.6, `${name}: the msg-id pill is on one line (${lines.toFixed(2)} lines)`);
      const inside = await items.evaluate((el) => { const p = el.querySelector('.message-menu-id'); return p.scrollWidth <= p.clientWidth + 1; });
      assert.ok(inside, `${name}: the id row fits the menu`);
      assert.equal(await items.locator('.draft-label').textContent(), 'Draft in…');
      assert.equal(await items.getByText('About drafting').count(), 0, 'About drafting is gone');
      assert.equal(await items.locator('button.item .product-icon svg').count(), 2, 'Grok and Codex have icons');
      assert.equal(await items.locator('.message-reply').count(), 0, 'Reply left the menu');
    }
    await page.keyboard.press('Escape');
  }
  if (!before) {
    await closeReplies(page);

    // With no Secret link to offer (a publisher that can't share here), More follows Reply.
    await page.evaluate(async () => {
      const { registerSecretItemPublisher } = await import('/src/components/secretLinkButton.ts');
      registerSecretItemPublisher({ canShare: () => false, open() {} });
    });
    await page.locator('main.chat .message-secret-link').first().waitFor({ state: 'detached' });
    for (const [name, sel] of rows) {
      await reach(name);
      const msg = page.locator(sel).last();
      await msg.hover();
      await order(name === 'mine' ? msg.locator('.bubble') : msg.locator(':scope > .who'), `${name} without a Secret link`, false);
    }
  }
  assert.deepEqual(errors, []);
  console.log(before ? 'screenshots taken' : 'message actions check passed');
} finally {
  await browser.close();
}
