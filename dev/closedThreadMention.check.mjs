// Headless check: an @-mention in a closed thread of the open channel is a notice in the window, and
// stays on the badge until its thread is opened; one in the open thread, or in a message of the
// channel itself, is neither. One in a thread left open for another view is unread until the thread
// is back. For the host and an invited person.
//   python3 scripts/check-ui.py -- node dev/closedThreadMention.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { record } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [who, query, me] of [['host', 'members=3', 'Me'], ['guest', 'mode=guest', 'Sam']]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(() => { Document.prototype.hasFocus = () => true; });
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}&demochannels&calm&silent&relay=up&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('[data-channel="general"].current').waitFor();
    await page.waitForTimeout(2500);
    const toasts = page.locator('.toast', { hasText: 'mentioned you' });
    // The mock shows the Dock badge in the tab's title.
    const badge = async () => Number(/^\((\d+)\)/.exec(await page.title())?.[1] ?? 0);
    const before = await badge();

    const id = await page.evaluate((text) => window.__agentMentions('01SEEDLOCAL', text), `@${me} folded in General`);
    await toasts.waitFor({ timeout: 15000 });
    assert.equal(await toasts.textContent(), `Dragon mentioned you in #General: @${me} folded in General`, who);
    assert.equal(await page.locator('.thread .msg', { hasText: 'folded in General' }).count(), 0, `${who}: the words aren't in the channel`);
    await page.screenshot({ path: `${out}/closed-thread-mention${tag}-${who}.png` });
    await toasts.waitFor({ state: 'detached' });
    assert.equal(await badge(), before + 1, `${who}: unread while its thread is closed`);

    await page.locator(`.thread-bar[data-thread="${id}"]`).click();
    await page.locator('.thread-panel .msg', { hasText: 'folded in General' }).waitFor();
    await page.waitForTimeout(500);
    assert.equal(await badge(), before, `${who}: read once its thread is open`);

    await record(page, { type: 'reply', id, at: Date.now(), file: `${id}-2.md`, seq: null, is_final: true, from: 'Dragon', text: `@${me} in the open thread` });
    await page.locator('.thread-panel .msg', { hasText: 'in the open thread' }).waitFor({ timeout: 15000 });
    await record(page, { type: 'sent', id: '01INCHANNEL', at: Date.now(), text: `@${me} in the channel itself`, to: '01SEEDLOCAL', label: 'AD', author: { id: 'm2', name: 'Bo Chen', role: 'guest' } });
    await page.locator('.thread .msg', { hasText: 'in the channel itself' }).first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(1000);
    assert.equal(await toasts.count(), 0, `${who}: a mention on screen has no notice`);
    assert.equal(await badge(), before, `${who}: a mention on screen is read`);

    // The thread stays open behind another view, where its words aren't on screen.
    await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    await record(page, { type: 'reply', id, at: Date.now(), file: `${id}-3.md`, seq: null, is_final: true, from: 'Dragon', text: `@${me} while on the Board` });
    await toasts.waitFor({ timeout: 15000 });
    assert.equal(await badge(), before + 1, `${who}: unread in a thread left open for the Board`);
    await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    await page.locator('.thread-panel .msg', { hasText: 'while on the Board' }).waitFor();
    await page.waitForTimeout(500);
    assert.equal(await badge(), before, `${who}: read once the thread is back`);
    assert.deepEqual(errors, []);
    console.log('ok', who);
    await page.close();
  }
} finally {
  await browser.close();
}
