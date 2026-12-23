// python3 scripts/check-ui.py --base origin/main -- node dev/sendShowsAtOnce.check.mjs
// A message shows in the chat the moment Send is pressed, however long handing it to the agent
// takes, in Chromium and in WebKit (the Mac app's engine). It says Sending… until it went, shows
// once and stays in place then, and goes back to the box when it couldn't be sent.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const HAND_OFF = 3000;
const words = 'Please water the garden';
const out = process.env.SEND_SHOTS ?? mkdtempSync(join(tmpdir(), 'send-shows-'));
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate((slow) => {
      const t = window.__TAURI_INTERNALS__;
      const invoke = t.invoke.bind(t);
      t.invoke = async (cmd, args, ...rest) => {
        if (cmd === 'chat_send') {
          await new Promise((r) => setTimeout(r, slow));
          if (window.__refuse) throw { kind: 'failed', message: 'the swarm is not open' };
        }
        return invoke(cmd, args, ...rest);
      };
    }, HAND_OFF);
    const box = page.locator('.composer-wrap .vc-text').first();
    const send = async (text, shows = text) => {
      await box.click();
      await page.keyboard.type(text);
      // Timed in the page, from the key to the first frame that has the message.
      await page.evaluate((text) => {
        window.__took = new Promise((done) => {
          let start = 0;
          addEventListener('keydown', () => (start = performance.now()), { capture: true, once: true });
          const look = () => {
            const there = [...document.querySelectorAll('.msg.me .bubble')].some((b) => b.textContent.includes(text));
            if (start && there) done(Math.round(performance.now() - start));
            else requestAnimationFrame(look);
          };
          look();
        });
      }, shows);
      await page.keyboard.press('Enter');
      return page.evaluate(() => window.__took);
    };
    const mine = page.locator('.msg.me', { hasText: words });
    const took = await send(`${words} with **plenty** of \`rain water\``, words);
    console.log(`${name}: shown ${took} ms after Enter, with a ${HAND_OFF} ms hand-off`);
    assert.ok(took < 1000, `${name}: the message showed ${took} ms after Enter`);
    await page.getByText('Sending…', { exact: true }).waitFor();
    assert.equal(await box.evaluate((el) => el.value), '');
    const bubble = mine.locator('.bubble');
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(out, `${name}-sending.png`) });
    const before = await bubble.boundingBox();
    assert.ok(before && before.y > 0 && before.y + before.height < 760, `${name}: the message is in view`);
    await page.locator('.msg.pending').waitFor({ state: 'detached', timeout: HAND_OFF + 5000 });
    assert.equal(await mine.count(), 1, `${name}: the sent message shows once`);
    await page.waitForTimeout(500);
    const after = await bubble.boundingBox();
    console.log(`${name}: the message's top went from ${before.y} to ${after.y}`);
    await page.screenshot({ path: join(out, `${name}-sent.png`) });
    assert.ok(Math.abs(after.y - before.y) <= 1 && Math.abs(after.x - before.x) <= 1 && Math.abs(after.width - before.width) <= 1 && Math.abs(after.height - before.height) <= 1, `${name}: the message changed from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);

    await page.evaluate(() => { window.__refuse = true; });
    await send('Feed the cat');
    await page.locator('.msg.pending').waitFor({ state: 'detached', timeout: HAND_OFF + 5000 });
    await page.waitForFunction(() => document.querySelector('.composer-wrap .vc-text').value === 'Feed the cat');
    assert.equal(await page.locator('.msg.me', { hasText: 'Feed the cat' }).count(), 0, `${name}: a message that didn't go isn't in the chat`);
    await page.getByText('the swarm is not open').first().waitFor();
  } finally {
    await browser.close();
  }
}
console.log('Screenshots:', out);
