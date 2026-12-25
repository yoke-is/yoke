// Headless check: messages from a room member that @-mention the host get blue marks on the chat's
// scroll rail, beside the red ones for messages waiting on an answer. Opening one from its mark clears
// it, and it stays cleared after a reload; reading the other on screen with Yoke in front clears it too.
// With another Ana in the project, the host's whole name written with a space still marks the message.
//   python3 scripts/check-ui.py -- node dev/mentionMarks.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Yoke starts in the back, so the mentions on screen stay unread until the check brings it to the front.
  await page.addInitScript(() => {
    window.__front = false;
    Document.prototype.hasFocus = () => window.__front;
  });
  const url = `${process.env.YOKE_MOCK_URL}?people&mentioned&relay=up&signedin=1&silent=1&update=none`;
  await page.goto(url);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.msg', { hasText: 'the launch date moved' }).first().waitFor();
  const marks = () => page.locator('.rail-answer').evaluateAll((els) => els.map((e) => ({ mention: e.classList.contains('mention'), label: e.getAttribute('aria-label'), colour: getComputedStyle(e, '::before').backgroundColor })));
  await page.waitForTimeout(300);
  const before = await marks();
  console.log('before', before);
  const blue = before.filter((m) => m.mention);
  assert.equal(blue.length, 2, 'one blue mark for each message that mentions the owner');
  assert.ok(blue.every((m) => m.label.startsWith('Mentions you: ')), 'blue marks say why');
  const mentionColour = await page.evaluate(() => {
    const probe = document.createElement('i');
    probe.style.background = 'var(--mention)';
    document.body.append(probe);
    const c = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return c;
  });
  assert.ok(!/rgba\(0, 0, 0, 0\)|transparent/.test(mentionColour), `--mention resolves to a colour (${mentionColour})`);
  assert.ok(blue.every((m) => m.colour === mentionColour), `blue marks use --mention (${mentionColour})`);
  const red = before.filter((m) => !m.mention).map((m) => m.colour);
  assert.ok(!red.includes(mentionColour), 'blue marks differ from red ones');
  assert.ok(!before.some((m) => m.label.includes('onboarding screens')), 'a message without a mention gets no mark');
  await page.locator('.thread-box').screenshot({ path: `${out}/mention-marks${tag}-before.png` });

  await page.locator('.rail-answer.mention').first().click();
  await page.waitForTimeout(500);
  const after = await marks();
  console.log('after', after);
  assert.equal(after.filter((m) => m.mention).length, 1, 'the opened mention loses its mark');
  assert.ok(after.some((m) => m.mention && m.label.includes('launch date')), 'the other mention keeps its mark');
  await page.locator('.thread-box').screenshot({ path: `${out}/mention-marks${tag}-after.png` });

  await page.reload();
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.msg', { hasText: 'the launch date moved' }).first().waitFor();
  await page.waitForTimeout(300);
  const reloaded = await marks();
  assert.equal(reloaded.filter((m) => m.mention).length, 1, 'an opened mention stays cleared after a reload');

  await page.evaluate(() => { window.__front = true; window.dispatchEvent(new Event('focus')); });
  await page.waitForFunction(() => !document.querySelector('.rail-answer.mention'), null, { timeout: 5000 });

  await page.evaluate(() => { window.__front = false; localStorage.clear(); });
  await page.goto(`${url}&namesakes`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.msg', { hasText: 'the launch date moved' }).first().waitFor();
  await page.evaluate(() => { window.__mentionNow('@Ana Ortiz can you book the room?'); });
  await page.waitForTimeout(5);
  await page.evaluate(() => { window.__mentionNow('@Ana Lee can you check the invoice?'); });
  await page.locator('.msg', { hasText: 'check the invoice' }).first().waitFor();
  await page.waitForTimeout(300);
  const shared = (await marks()).filter((m) => m.mention).map((m) => m.label);
  console.log('shared first name', shared);
  assert.equal(shared.length, 1, 'only the message that names the host by whole name is marked');
  assert.match(shared[0], /Ana Lee can you check the invoice/);
  await page.locator('.thread-box').screenshot({ path: `${out}/mention-marks${tag}-shared-name.png` });
  // Once answered, that thread is under Threads, and the one that names the other Ana isn't.
  await page.evaluate(async () => {
    const { call } = await import('/src/app.ts');
    const { chat } = await import('/src/chat.ts');
    for (const [id, events] of chat.threads) for (const e of events.filter((e) => e.type === 'sent' && /^@Ana (Lee|Ortiz) can you/.test(e.text))) {
      await call('chat_record', { id, event: { type: 'reply', id: e.id, at: Date.now(), file: `${e.id}.md`, seq: null, is_final: true, text: 'Noted.' } });
    }
  });
  await page.locator('.msg', { hasText: 'Ana Ortiz can you book' }).first().waitFor();
  await page.locator('.threads-row').click();
  await page.locator('.threads-item', { hasText: 'check the invoice' }).waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('.threads-item', { hasText: 'book the room' }).count(), 0, 'a thread that names the other Ana is not listed');
  await page.locator('.threads-list').screenshot({ path: `${out}/mention-marks${tag}-threads.png` });
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
