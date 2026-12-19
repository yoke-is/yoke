// Headless check: quoted words show as one amber-barred quote in the composer and in the sent
// message, with the person's own words above and below it plain: words quoted from a selection,
// a whole message quoted in full, a quote typed straight in, and the words of a message replied to.
//   python3 scripts/check-ui.py -- node dev/quoteBlock.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  const box = page.locator('.vc-text');
  await box.waitFor();

  /** Write `above`, quote `quoted` as a selection quote does, then write `below`; shoot the composer and the sent message. */
  const quoteAndSend = async (name, above, quoted, below) => {
    await box.click();
    await page.keyboard.type(above);
    await page.evaluate(async (words) => {
      const [{ replyQuoting }, { selectedProject }] = await Promise.all([import('/src/components/composer.ts'), import('/src/app.ts')]);
      replyQuoting(selectedProject(), words);
    }, quoted);
    await page.keyboard.type(below);
    const quote = page.locator('.composer-wrap .vc-text .vc-quote');
    assert.equal(await quote.count(), 1, `${name}: one quote in the composer`);
    await page.locator('.composer-wrap').screenshot({ path: `${out}/${name}-composer${tag}.png` });
    const sent = page.locator('.msg.me').filter({ hasText: below });
    await page.locator('.vc-send').click();
    await sent.last().waitFor();
    assert.equal(await sent.last().locator('.md-quote').count(), 1, `${name}: one quote in the sent message`);
    const body = sent.last().locator('.md-quote').first().locator('xpath=..');
    const drawn = await body.evaluate((b) => [...b.children].map((e) => e.tagName.toLowerCase()).filter((t) => t === 'p' || t === 'blockquote'));
    console.log(name, drawn);
    assert.deepEqual(drawn, ['p', 'blockquote', 'p'], `${name}: own words, one quote, own words`);
    assert.equal(await sent.last().locator('.md-quote').evaluate((q) => getComputedStyle(q).borderLeftColor), 'rgb(255, 178, 0)');
    await sent.last().scrollIntoViewIfNeeded();
    await sent.last().screenshot({ path: `${out}/${name}-sent${tag}.png` });
  };

  await quoteAndSend('selection', 'Hello world.', "I can't approve held messages for you: only your own click counts.\nOnce you install 0.1.28, new ones won't be held.", 'Assuming this is fixed now that I’m on 1.28. Confirm.');
  await quoteAndSend('whole-message', 'About your last message:', 'Done: the release is out.\n\n- 0.1.28 is on the download page\n- the update reaches running apps within the hour\n\nNothing else is waiting on you.', 'Thanks, checking now.');

  // DROdio's own message, typed straight into the box with no blank lines around its quote line.
  const typed = "Hello world.\n> F. I can't approve held messages for you: only your own click counts. In Yoke, open the Inbox and press Approve on each message from Mark or Alex. Once you install 0.1.28, new ones won't be held.\nAssuming this is fixed now that I’m on 1.28. Confirm.";
  await page.evaluate((words) => {
    const box = document.querySelector('.composer-wrap .vc-text');
    box.value = words;
    box.selectionStart = box.selectionEnd = words.length;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }, typed);
  assert.equal(await page.locator('.composer-wrap .vc-text .vc-quote').count(), 1, 'typed: one quote in the composer');
  await page.locator('.composer-wrap').screenshot({ path: `${out}/typed-composer${tag}.png` });
  await page.locator('.vc-send').click();
  // Only this message names Mark and Alex, so the wait can't settle on an earlier one.
  const typedSent = page.locator('.msg.me').filter({ hasText: 'Mark or Alex' });
  await typedSent.waitFor();
  const typedDrawn = await typedSent.locator('.md-quote').locator('xpath=..').evaluate((b) => [...b.children].filter((e) => e.matches('p, blockquote')).map((e) => [e.tagName.toLowerCase(), e.textContent.trim()]));
  console.log('typed', typedDrawn.map(([t]) => t));
  assert.deepEqual(typedDrawn.map(([t]) => t), ['p', 'blockquote', 'p']);
  assert.equal(typedDrawn[0][1], 'Hello world.');
  assert.match(typedDrawn[1][1], /^F\. I can't approve held messages[\s\S]*new ones won't be held\.$/);
  assert.equal(typedDrawn[2][1], 'Assuming this is fixed now that I’m on 1.28. Confirm.');
  assert.equal(await typedSent.locator('.md-quote').evaluate((q) => getComputedStyle(q).borderLeftColor), 'rgb(255, 178, 0)');
  await typedSent.scrollIntoViewIfNeeded();
  await typedSent.screenshot({ path: `${out}/typed-sent${tag}.png` });

  // A reply to a whole message: its words carry the same bar above the composer.
  await page.evaluate(async () => {
    const [{ replyTo }, { selectedProject }] = await Promise.all([import('/src/components/composer.ts'), import('/src/app.ts')]);
    replyTo(selectedProject(), { id: '01MA79KS6M0HFWMTRPA1TZ2G52', source: 'posted|01MA79KS6M0HFWMTRPA1TZ2G52', from: 'Concierge', text: "I can't approve held messages for you: only your own click counts." });
  });
  const replied = page.locator('.composer-wrap .reply-quote-text');
  await replied.waitFor();
  assert.equal(await replied.evaluate((q) => getComputedStyle(q).borderLeftColor), 'rgb(255, 178, 0)');
  await page.locator('.composer-wrap').screenshot({ path: `${out}/reply-composer${tag}.png` });

  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
