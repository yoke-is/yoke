// python3 scripts/check-ui.py --base origin/main -- node dev/discussionShowsAtOnce.check.mjs
// A message sent from a task's Discussion shows there at once, however long handing it to the agent
// takes, in Chromium and in WebKit (the Mac app's engine). It says Sending… until it went, shows
// once then, and leaves the list, its words and the reason in the box, when it couldn't be sent.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const HAND_OFF = 3000;
const out = process.env.DISCUSSION_SHOTS ?? mkdtempSync(join(tmpdir(), 'discussion-shows-'));
const check = async (name, engine) => {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?filed&silent=1&update=none`);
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
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    await page.locator('.board .card:not(.epic-card)', { hasText: 'Mock data for the board' }).first().click();
    const section = page.locator('.drawer .card-discussion');
    const box = section.locator('.discussion-box textarea');
    const send = async (words) => {
      await box.fill(words);
      // Timed in the page, from the press to the first frame that has the message.
      return page.evaluate((words) => new Promise((done) => {
        const start = performance.now();
        document.querySelector('.drawer .discussion-box button.post').click();
        const look = () => {
          if ([...document.querySelectorAll('.drawer .discussion-line .text')].some((t) => t.textContent.includes(words))) done(Math.round(performance.now() - start));
          else requestAnimationFrame(look);
        };
        look();
      }), words);
    };
    const line = (words) => section.locator('.discussion-line', { hasText: words });
    const words = 'Is the mock data ready?';
    const took = await send(words);
    console.log(`${name}: shown ${took} ms after Send, with a ${HAND_OFF} ms hand-off`);
    assert.ok(took < 1000, `${name}: the message showed ${took} ms after Send`);
    await line(words).getByRole('status').getByText('Sending…').waitFor();
    await line(words).scrollIntoViewIfNeeded();
    await page.locator('.drawer').screenshot({ path: join(out, `${name}-sending.png`) });
    await line(words).locator('.msg-pill').waitFor({ timeout: HAND_OFF + 5000 });
    assert.equal(await line(words).count(), 1, `${name}: the sent message shows once`);
    assert.equal(await line(words).getByText('Sending…').count(), 0);
    await page.waitForFunction(() => document.querySelector('.drawer .discussion-box textarea').value === '');
    await page.locator('.drawer').screenshot({ path: join(out, `${name}-sent.png`) });

    await page.evaluate(() => { window.__refuse = true; });
    await send('Feed the cat');
    await section.locator('.discussion-error').waitFor({ timeout: HAND_OFF + 5000 });
    assert.match(await section.locator('.discussion-error').textContent(), /the swarm is not open/);
    assert.equal(await line('Feed the cat').count(), 0, `${name}: a message that didn't go isn't in the list`);
    assert.equal(await box.inputValue(), 'Feed the cat');
  } finally {
    await browser.close();
  }
};
await Promise.all([check('chromium', chromium), check('webkit', webkit)]);
console.log('Screenshots:', out);
