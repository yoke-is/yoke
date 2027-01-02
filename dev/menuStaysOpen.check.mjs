// Headless check, in Chromium and WebKit: a message's ⋯ menu stays open, filled in and focused
// while its agent's replies redraw the message, and Escape still closes it.
//   python3 scripts/check-ui.py -- node dev/menuStaysOpen.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?hooli=1&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    const asked = 'Check the release notes.';
    const box = page.locator('.composer-wrap .vc-text');
    await box.fill(asked);
    await box.press('Enter');
    const msg = page.locator('main.chat .msg.me', { hasText: asked }).last();
    await msg.hover();
    await msg.locator('.msg-menu > summary').last().click();
    await msg.locator('.msg-menu[open] .draft-label').waitFor();
    await msg.locator('.msg-menu[open] button.item', { hasText: 'Add to Library' }).focus();
    // What is painted in each frame until well after the final answer, which comes after 5 s.
    const seen = await page.evaluate(async (text) => {
      const { chat } = await import('/src/chat.ts');
      const nodes = new Set(), states = new Set();
      let finalAt = 0;
      while (!finalAt || performance.now() - finalAt < 1000) {
        await new Promise(requestAnimationFrame);
        const m = [...document.querySelectorAll('main.chat .msg.me')].filter((x) => x.textContent.includes(text)).at(-1);
        const menu = m.querySelector('.msg-menu');
        nodes.add(menu);
        states.add(`${menu.open ? 'open' : 'closed'}, ${menu.querySelector('.draft-label') ? 'filled in' : 'bare'}, focus on ${menu.contains(document.activeElement) ? document.activeElement.textContent : 'nothing in it'}`);
        if (!finalAt && [...chat.threads.values()].flat().some((e) => e.type === 'reply' && e.is_final && e.text.includes(text))) finalAt = performance.now();
      }
      return { drawn: nodes.size, states: [...states] };
    }, asked);
    console.log(name, seen);
    await msg.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/menu-stays-open-${name}${tag}.png` });
    assert.ok(seen.drawn > 1, 'the replies redrew the message');
    assert.deepEqual(seen.states, ['open, filled in, focus on Add to Library'], `${name}: the menu never closes, empties or loses focus`);
    assert.equal(await msg.locator('button.delete-message').isVisible(), false, 'Delete is gone once an agent replied');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    assert.equal(await msg.locator('.msg-menu[open]').count(), 0, 'Escape closes it');

    // The same in the message's thread, whose first message the channel shows too, opened there and
    // from the list of threads.
    for (const from of ['channel', 'list']) {
      if (from === 'list') {
        await page.locator('.threads-row').click();
        // Read by now, so it isn't under Unread, which the list opens on.
        await page.locator('.threads-picks').getByRole('button', { name: 'All', exact: true }).click();
      }
      await (from === 'list' ? page.locator('.threads-list .threads-item', { hasText: asked }) : page.locator('main.chat .thread-bar').last()).click();
      const inThread = page.locator('.thread-panel .msg.me', { hasText: asked });
      await inThread.hover();
      await inThread.locator('.msg-menu > summary').last().click();
      await inThread.locator('.msg-menu[open] .draft-label').waitFor();
      await inThread.locator('.msg-menu[open] button.item', { hasText: 'Add to Library' }).focus();
      const thread = await page.evaluate(async ([text, from]) => {
        const { chat } = await import('/src/chat.ts');
        const { render } = await import('/src/app.ts');
        const nodes = new Set(), states = new Set();
        const [id, events] = [...chat.threads].find(([, all]) => all.some((e) => e.type === 'sent' && e.text === text));
        const last = events.findLast((e) => e.type === 'reply' && e.text.includes(text));
        for (let n = 0; n < 4; n++) {
          chat.threads.set(id, [...chat.threads.get(id), { ...last, at: Date.now(), file: `more-${from}-${n}.md`, text: `One more thing, ${n}.` }]);
          render();
          for (let f = 0; f < 10; f++) {
            await new Promise(requestAnimationFrame);
            const menu = [...document.querySelectorAll('.thread-panel .msg.me')].find((x) => x.textContent.includes(text)).querySelector('.msg-menu');
            nodes.add(menu);
            states.add(`${menu.open ? 'open' : 'closed'}, ${menu.querySelector('.draft-label') ? 'filled in' : 'bare'}, focus on ${menu.contains(document.activeElement) ? document.activeElement.textContent : 'nothing in it'}`);
          }
        }
        return { drawn: nodes.size, states: [...states] };
      }, [asked, from]);
      console.log(name, `thread from the ${from}`, thread);
      await page.screenshot({ path: `${out}/menu-stays-open-thread-${from}-${name}${tag}.png` });
      assert.ok(thread.drawn > 1, 'the replies redrew the message in its thread');
      assert.deepEqual(thread.states, ['open, filled in, focus on Add to Library'], `${name}: nor in the thread opened from the ${from}`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
      assert.equal(await inThread.locator('.msg-menu[open]').count(), 0, 'Escape closes it there too');
      await page.locator('.thread-panel .side-panel-close').click();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
console.log('ok');
