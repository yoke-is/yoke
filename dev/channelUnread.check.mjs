// Headless check: a channel with messages the person hasn't seen has a bold name and a grey count,
// opening it clears that channel alone, and the project's count adds its channels up. For the host
// and for an invited person.
//   python3 scripts/check-ui.py -- node dev/channelUnread.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
const errors = [];
try {
  for (const [who, query] of [['host', 'members=3&relay=up'], ['guest', 'mode=guest&relay=up']]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
    await page.addInitScript(() => { Document.prototype.hasFocus = () => true; });
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&calm&update=none&demochannels&${query}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const row = (id) => page.locator(`.channel-row[data-channel="${id}"]`);
    await row('c-design').waitFor();
    const look = () => page.locator('.channel-row').evaluateAll((rows) => Object.fromEntries(rows.map((r) => [
      r.dataset.channel,
      `${r.querySelector('.channel-unread')?.textContent ?? 0} ${getComputedStyle(r.querySelector('.channel-name')).fontWeight}`,
    ])));
    const shows = async (want, why) => {
      const until = Date.now() + 8000;
      let now;
      do {
        now = await look();
        if (Object.entries(want).every(([id, v]) => now[id] === v)) return;
        await page.waitForTimeout(100);
      } while (Date.now() < until);
      assert.deepEqual(now, want, `${who}: ${why}`);
    };
    // The open channel is bold because it is open; the others are plain.
    await shows({ general: '0 600', 'c-launch': '0 400', 'c-design': '0 400' }, 'nothing is new to begin with');
    // Sam asks and an agent answers in each: two new lines there for the host, one for Sam himself.
    const project = await page.evaluate(async () => (await import('/src/app.ts')).state.selected);
    await page.evaluate(async (project) => {
      window.__agentMentions(project, 'The copy is ready to read.', 'c-launch');
      await new Promise((r) => setTimeout(r, 5));
      window.__agentMentions(project, 'The icon is ready to look at.', 'c-design');
      window.dispatchEvent(new Event('focus'));
    }, project);
    const n = who === 'host' ? 2 : 1;
    await shows({ general: '0 600', 'c-launch': `${n} 600`, 'c-design': `${n} 600` }, 'both channels stand out');
    assert.equal(await row('c-launch').locator('.channel-unread').getAttribute('aria-label'), n === 2 ? '2 new messages' : '1 new message');
    const cut = await page.locator('.channel-row.unread .channel-name').evaluateAll((names) => names.filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.textContent));
    assert.deepEqual(cut, [], `${who}: a name that stands out is shown whole beside its count`);
    const spilled = await row('c-launch').evaluate((el) => {
      const [name, count] = ['.channel-name', '.channel-unread'].map((c) => el.querySelector(c)), was = [name.textContent, count.textContent];
      [name.textContent, count.textContent] = ['a-channel-name-far-too-long-for-the-list', '99+'];
      const over = count.scrollWidth - count.clientWidth;
      [name.textContent, count.textContent] = was;
      return over;
    });
    assert.equal(spilled, 0, `${who}: beside a long name the count keeps its width`);
    const total = async () => {
      await openProjectMenu(page);
      return page.locator('ul.projects .proj').first().locator('.unread-badge').textContent({ timeout: 1500 }).catch(() => '0');
    };
    assert.equal(await total(), String(2 * n), `${who}: the project's count adds up its channels`);
    await page.keyboard.press('Escape');
    await page.screenshot({ path: `${out}/channel-unread-${who}.png` });
    await page.locator('nav.channels').screenshot({ path: `${out}/channel-unread-${who}-list.png` });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('nav.channels').screenshot({ path: `${out}/channel-unread-${who}-dark.png` });
    await page.emulateMedia({ colorScheme: 'light' });

    await row('c-launch').click();
    await shows({ general: '0 400', 'c-launch': '0 600', 'c-design': `${n} 600` }, 'opening launch clears launch alone');
    await page.locator('nav.channels').screenshot({ path: `${out}/channel-unread-${who}-opened.png` });
    await row('general').click();
    await shows({ general: '0 600', 'c-launch': '0 400', 'c-design': `${n} 600` }, 'design still waits, and launch stays read');
    assert.equal(await total(), String(n), `${who}: the project's count follows`);
    console.log(`${who}: launch and design stood out, and opening launch cleared only launch`);
    await context.close();
  }
  // Opening a mention from the Inbox clears the channel it is in, not the one that was open before.
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', (e) => errors.push(`mention: ${e.message}`));
  await page.addInitScript(() => { Document.prototype.hasFocus = () => true; });
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&calm&update=none&demochannels&people&relay=up&signedin=1`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.channel-row[data-channel="c-design"]').click();
  await page.locator('.channel-row[data-channel="c-design"].current').waitFor();
  await page.locator('nav.side > button', { hasText: 'Inbox' }).click();
  await page.locator('.channel-row').first().waitFor({ state: 'detached' });
  await page.evaluate(async () => {
    const project = (await import('/src/app.ts')).state.selected;
    window.__agentMentions(project, 'The icon is ready.', 'c-design');
    await new Promise((r) => setTimeout(r, 5));
    window.__agentMentions(project, '@Me the copy is ready for you.', 'c-launch');
  });
  await page.locator('.inbox-item', { hasText: 'the copy is ready for you' }).first().click({ timeout: 10_000 });
  await page.locator('.channel-row[data-channel="c-launch"].current').waitFor();
  const left = () => page.locator('.channel-row').evaluateAll((rows) => Object.fromEntries(rows.flatMap((r) => { const n = r.querySelector('.channel-unread'); return n ? [[r.dataset.channel, n.textContent]] : []; })));
  await page.waitForTimeout(1500);
  assert.deepEqual(await left(), { 'c-design': '2' }, 'the mention opened launch, so design still waits');
  await page.locator('.channel-row[data-channel="c-design"]').click();
  await page.locator('.channel-row.unread').waitFor({ state: 'detached', timeout: 3000 });
  console.log('mention: opening one in launch from the Inbox left design unread, and picking design cleared it');
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
