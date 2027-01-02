// Headless check: what a press led to (showNotice) is in sight in a chat longer than the window, read at
// its newest messages, and in a status a screen reader reads out. It stays put through redraws and
// goes when closed. With a thread, or a panel dragged wide, over it, or the agents in a narrow window, a toast says it.
//   [ENGINE=webkit] python3 scripts/check-ui.py --base origin/main -- node dev/chatNotice.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const chat = Array.from({ length: 40 }, (_, i) => [
  { type: 'sent', id: `q${i}`, at: 1_000 + i * 10, to: '01SEEDLOCAL', label: 'Concierge', text: `Question ${i}` },
  { type: 'reply', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, seq: null, is_final: true, text: `Answer ${i}.\n\nIts second paragraph.` },
]).flat();
const browser = await (process.env.ENGINE === 'webkit' ? webkit.launch() : chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) }));
const errors = [];
async function open(query, width) {
  const page = await browser.newPage({ viewport: { width, height: 820 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((events) => localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify(events)), chat);
  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&silent=1&update=none&${query}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
  await page.locator('.thread [data-msg^="q39"]').first().waitFor();
  return page;
}
const fromEnd = (page) => page.locator('.thread').evaluate((t) => t.scrollHeight - t.clientHeight - t.scrollTop);
try {
  const page = await open('members=3&owneragent=1', 1280);
  await page.locator('.thread').evaluate((t) => { t.scrollTop = t.scrollHeight; });
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: 'Details for finch' }).click();
  await page.locator('.owner-agent-stop').click();
  const notice = page.locator('main.chat .notice');
  await notice.filter({ hasText: 'give finch nothing more to do for now' }).waitFor({ state: 'attached' });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/chat-notice-${tag}.png` });
  const box = await notice.evaluate((n) => {
    const r = n.getBoundingClientRect();
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return { top: r.top, bottom: r.bottom, thread: document.querySelector('.thread').getBoundingClientRect().bottom, write: document.querySelector('main.chat > .composer-wrap').getBoundingClientRect().top, onTop: n.contains(at) };
  });
  console.log(`${tag}: ${JSON.stringify(box)}`);
  assert.ok(box.onTop && box.top >= box.thread - 1 && box.bottom <= box.write + 1, 'the notice is in sight, between the messages and the message box');
  assert.ok(await fromEnd(page) <= 1, 'the newest message stays in view above it');
  const status = page.locator('main.chat').getByRole('status').filter({ hasText: 'give finch nothing more' });
  assert.equal(await status.count(), 1, 'in a status');

  // A redraw leaves the words alone, so they aren't read out again; new words go into the same status.
  const changes = await status.evaluate(async (el) => {
    const { render, showNotice } = await import('/src/app.ts');
    let n = 0;
    new MutationObserver((l) => { n += l.length; }).observe(el, { childList: true, characterData: true, subtree: true });
    const settle = () => new Promise((r) => setTimeout(r, 200));
    render(); await settle();
    const redraw = n;
    showNotice('Other words'); await settle();
    return { redraw, now: el.isConnected && el.textContent };
  });
  assert.deepEqual(changes, { redraw: 0, now: 'Other words' });
  await page.getByRole('button', { name: 'Close this notice' }).click();
  await notice.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.toast').count(), 0, 'said once');
  // A status that is already on the page is what gets read out when words arrive.
  assert.equal(await page.locator('main.chat > div > [role="status"].chat-notice-words').count(), 1);

  // A reader further up isn't moved when one comes.
  await page.locator('.thread').hover();
  await page.mouse.wheel(0, -900);
  await page.waitForTimeout(1_000);
  /** The first message in view, and how far down the view it is. */
  const place = () => page.evaluate(() => {
    const top = document.querySelector('.thread').getBoundingClientRect().top;
    const m = [...document.querySelectorAll('.thread [data-msg]')].find((x) => x.getBoundingClientRect().top >= top);
    return [m.dataset.msg, Math.round(m.getBoundingClientRect().top - top)];
  });
  const was = await place();
  assert.ok(await fromEnd(page) > 300, 'further up');
  await page.evaluate(async () => (await import('/src/app.ts')).showNotice('While reading further up'));
  await notice.waitFor();
  await page.waitForTimeout(500);
  assert.deepEqual(await place(), was);
  assert.equal(await page.locator('.toast').count(), 0);

  await page.locator('.thread .thread-bar').last().click();
  await page.locator('.thread-panel').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).showNotice('Under the thread'));
  await page.locator('.toast', { hasText: 'Under the thread' }).waitFor();
  assert.equal(await page.getByRole('status').filter({ hasText: 'Under the thread' }).count(), 1, 'read out once');
  await page.screenshot({ path: `${out}/chat-notice-thread-${tag}.png` });
  await page.close();

  // A panel beside the chat leaves the notice in sight; dragged to its widest, it lies over it.
  const beside = await open('signedin=1&people&dms', 1280);
  await beside.evaluate(async () => {
    const { state, render } = await import('/src/app.ts');
    (await import('/src/dm.ts')).openDm(state.selected, 'm0');
    render();
  });
  await beside.locator('.dm-panel').waitFor();
  await beside.evaluate(async () => (await import('/src/app.ts')).showNotice('Beside a panel'));
  await beside.locator('main.chat .notice', { hasText: 'Beside a panel' }).waitFor();
  assert.equal(await beside.locator('.toast').count(), 0, 'nothing covers it');
  await beside.evaluate(async () => {
    document.querySelector('.dm-panel').style.setProperty('--side-panel-w', '2000px');
    (await import('/src/app.ts')).showNotice('Under a wide panel');
  });
  await beside.locator('.toast', { hasText: 'Under a wide panel' }).waitFor();
  await beside.close();

  const narrow = await open('mode=guest', 600);
  await narrow.evaluate(async () => (await import('/src/app.ts')).showNotice('In the chat'));
  await narrow.locator('main.chat .notice', { hasText: 'In the chat' }).waitFor();
  await narrow.screenshot({ path: `${out}/chat-notice-narrow-${tag}.png` });
  assert.equal(await narrow.locator('.toast').count(), 0);
  await narrow.getByRole('button', { name: /agents/i }).first().click();
  await narrow.waitForFunction(() => document.querySelector('main').inert);
  await narrow.evaluate(async () => (await import('/src/app.ts')).showNotice('Under the agents'));
  await narrow.locator('.toast', { hasText: 'Under the agents' }).waitFor();
  await narrow.screenshot({ path: `${out}/chat-notice-covered-${tag}.png` });
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
