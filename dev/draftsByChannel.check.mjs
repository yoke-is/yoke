// python3 scripts/check-ui.py -- node dev/draftsByChannel.check.mjs [OUT_DIR]
// Unsent words stay with the channel or thread they were written in, in Chromium and WebKit: each of
// General, a private channel and a thread has its own, with the task and long paste beside them,
// after moving between them and after the window is loaded again, and General never gets the
// private channel's.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const LONG = Array.from({ length: 30 }, (_, i) => `Pasted line ${i + 1} of the private plan.`).join('\n');

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    const open = async () => {
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
      await page.locator('.channel-row[data-channel="c-design"]').waitFor();
      await page.locator('.composer-wrap .vc-text').waitFor();
    };
    const shot = (n) => (out ? page.screenshot({ path: `${out}/${n}-${name}.png` }) : null);
    const box = page.locator('.composer-wrap .vc-text');
    const go = async (channel) => {
      await page.locator(`.channel-row[data-channel="${channel}"]`).click();
      await page.locator(`.channel-row.current[data-channel="${channel}"]`).waitFor();
      await page.waitForTimeout(300);
    };
    /** What the message box shows: its words, its task and whether it holds a paste. */
    const holds = () => page.evaluate(() => {
      const wrap = document.querySelector('.composer-wrap:has(.vc-text)');
      return { words: wrap.querySelector('.vc-text').textContent, task: wrap.querySelector('.ref-strip .ref-chip')?.textContent ?? '', pastes: wrap.querySelectorAll('.paste-pill').length };
    });
    const line = page.locator('.thread .thread-bar').first();

    await page.goto(`${process.env.YOKE_MOCK_URL}?members=3&demochannels&calm&silent&relay=up&update=none`);
    await open();
    await page.evaluate(async (id) => {
      const { call } = await import('/src/app.ts');
      const at = Date.now() - 60_000;
      await call('chat_record', { id, event: { type: 'sent', id: 'ask1', at, to: id, label: 'Concierge', text: 'Can we ship it?' } });
      await call('chat_record', { id, event: { type: 'reply', id: 'ask1', at: at + 1, file: 'ask1-1.md', seq: null, is_final: true, text: 'Yes, today.' } });
    }, ID);

    await go('c-design');
    const task = await page.evaluate(async (id) => {
      const { state } = await import('/src/app.ts');
      const { referTo } = await import('/src/components/composer.ts');
      referTo(state.projects.find((p) => p.id === id), 'yoke-1');
      return 'yoke-1';
    }, ID);
    await box.click();
    await page.keyboard.type('Only design should read this');
    await box.evaluate((el, text) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      const e = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'clipboardData', { value: data });
      el.dispatchEvent(e);
    }, LONG);
    const design = await holds();
    assert.equal(design.words, 'Only design should read this');
    assert.ok(design.task.includes(task), `the task is beside the words: ${design.task}`);
    assert.equal(design.pastes, 1);

    await go('general');
    assert.deepEqual(await holds(), { words: '', task: '', pastes: 0 }, `${name}: General has none of the private channel's words`);
    await box.click();
    await page.keyboard.type('Hello everyone');
    await line.click();
    await page.locator('.thread-panel .vc-text').waitFor();
    await page.waitForTimeout(300);
    assert.equal((await holds()).words, '', 'the thread starts empty');
    await box.click();
    await page.keyboard.type('Only for this thread');
    await page.waitForTimeout(600);
    await shot('thread');

    await page.reload();
    await open();
    await page.waitForTimeout(300);
    assert.deepEqual(await holds(), { words: 'Hello everyone', task: '', pastes: 0 }, `${name}: General's words are there after a restart`);
    await shot('general');
    await go('c-design');
    assert.deepEqual(await holds(), design, `${name}: so are the private channel's, with their task and paste`);
    assert.equal(await page.locator('.words-for').count(), 0, 'and nothing asks where they go');
    await shot('design');
    await go('general');
    await line.click();
    await page.locator('.thread-panel .vc-text').waitFor();
    await page.waitForTimeout(300);
    assert.equal((await holds()).words, 'Only for this thread', `${name}: so are the thread's`);
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}
for (const engine of [chromium, webkit]) await run(engine);
