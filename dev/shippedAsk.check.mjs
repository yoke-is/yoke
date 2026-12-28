// Headless check: ?shipped has one ask of the host's in a release. The Inbox asks once whether it
// worked, without counting it; Works, Not yet and each Undo change the task, by mouse and keyboard.
//   python3 scripts/check-ui.py -- node dev/shippedAsk.check.mjs OUT_DIR   (ENGINE=webkit for WebKit)
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async (query) => {
    await page.goto(`${process.env.YOKE_MOCK_URL}?${query}&calm=1&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    await page.locator('main.inbox').waitFor();
  };
  const badge = () => page.evaluate(async () => (await import('/src/components/inboxView.ts')).inboxBadge());
  const task = () => page.evaluate(async () => (await import('/src/app.ts')).call('bead_show', { id: '01SEEDLOCAL', bead: 'yoke-7k2.9' }));
  const row = page.locator("section[aria-label='Shipped for you'] li");
  // WebKit gives a clicked button no focus, so there the keyboard presses it.
  const press = async (name) => {
    const button = row.getByRole('button', { name, exact: true });
    await (process.env.ENGINE === 'webkit' ? button.press('Enter') : button.click());
  };
  // A redraw replaces the row, which ends a picture being taken of it.
  const shot = async (to, tries = 5) => {
    try {
      await row.screenshot(to);
    } catch (e) {
      if (tries < 2 || !/not attached/.test(e.message)) throw e;
      await shot(to, tries - 1);
    }
  };
  const says = (words) => row.getByText(words).waitFor({ timeout: 10000 });

  await open('shipped');
  await says('Your ask is out. Did it work?');
  assert.equal(await row.count(), 1);
  // The project's list redraws every few seconds: the row must survive one.
  await page.waitForTimeout(4500);
  assert.equal(await row.count(), 1);
  const counted = await badge();
  await shot({ path: `${out}/shipped-row.png` });
  await page.locator('main.inbox').screenshot({ path: `${out}/shipped-inbox.png` });

  await press('Works');
  await says('Marked as working.');
  assert.equal(await badge(), counted, 'the sidebar number never counts it');
  assert.equal((await task()).comments.at(-1).text, "Works, now that it's out.");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Undo', 'the keyboard lands on Undo');
  await page.keyboard.press('Enter');
  await says('Your ask is out. Did it work?');

  await press('Not yet');
  await page.keyboard.type('It stops, but the words ');
  await page.waitForTimeout(4500);
  await page.keyboard.type('are lost');
  const note = row.getByRole('textbox', { name: "What's still wrong?" });
  assert.equal(await note.inputValue(), 'It stops, but the words are lost', 'a poll takes neither the words nor the caret');
  for (const width of [1280, 701, 700, 760]) {
    await page.setViewportSize({ width, height: 860 });
    const fit = await row.evaluate((li) => ({ over: li.scrollWidth - li.clientWidth, box: li.querySelector('textarea').getBoundingClientRect().width, ask: li.querySelector('.inbox-request-text').getBoundingClientRect().width }));
    assert.ok(fit.over <= 0 && fit.box >= 100 && fit.ask >= 150, `${width}px: ${JSON.stringify(fit)}`);
    await shot({ path: `${out}/shipped-note-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  for (const colorScheme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme });
    await page.locator(`html[data-theme=${colorScheme}]`).waitFor({ state: 'attached' });
    await shot({ path: `${out}/shipped-note-${colorScheme}.png` });
    const [typed, ink] = await note.evaluate((el) => {
      const probe = document.body.appendChild(Object.assign(document.createElement('i'), { style: 'color: var(--ink)' }));
      const colors = [el, probe].map((x) => getComputedStyle(x).color);
      probe.remove();
      return colors;
    });
    assert.equal(typed, ink, `typed words are ink in ${colorScheme}`);
  }
  await press('Reopen the task');
  await says('Reopened with your note.');
  let t = await task();
  assert.deepEqual([t.bead.status, t.bead.close_reason, t.comments.at(-1).text], ['open', null, "Not yet, now that it's out: It stops, but the words are lost"]);
  await shot({ path: `${out}/shipped-reopened.png` });
  await press('Undo');
  await says('Your ask is out. Did it work?');
  await page.waitForTimeout(4500);
  assert.match(await page.evaluate(() => document.activeElement?.className), /shipped-ask/, 'the keyboard stays on the row once its Undo is gone');
  t = await task();
  assert.deepEqual([t.bead.status, t.bead.close_reason], ['closed', 'Merged in #213 (c38c9287)']);

  // Pressing the ask marks it in the chat, or says at once where it was written when the chat leaves it out.
  for (const [from, says] of [['chat', null], ['card', 'You wrote that inside an Inbox card. The card is about: Blocked task 7k2.7: Pick a voice'], ['ask', 'You wrote that in the window for asking about something you selected. You had selected: yoke-7k2.7 Pick a voice']]) {
    await page.evaluate(async (from) => {
      const { encodeCardChat } = await import('/src/cardChatLogic.ts');
      const { contextBlock } = await import('/src/drag/selection.ts');
      const [key, id] = ['yoke-mock-thread-01SEEDLOCAL', '01MADK2QG7A1B2C3D4E5F6G7H8'];
      const context = { card: encodeCardChat({ card: 'task:01SEEDLOCAL:yoke-7k2.7', about: 'Blocked task 7k2.7: Pick a voice' }), ask: contextBlock([{ kind: 'region', text: 'door code zqxv' }, { kind: 'bead', id: 'yoke-7k2.7', title: 'Pick a voice' }], 'Board') }[from];
      const thread = JSON.parse(localStorage.getItem(key)).map((e) => (e.id === id && e.type === 'sent' ? { ...e, context } : e));
      if (from === 'ask') thread.push({ type: 'reply', id, at: Date.now(), file: 'f', seq: 1, is_final: true, text: 'Filed.' });
      localStorage.setItem(key, JSON.stringify(thread));
    }, from);
    await open('shipped');
    await row.locator('.shipped-ask').click();
    if (says) await page.getByText(says, { exact: true }).waitFor({ timeout: 2000 });
    else await page.locator('.shown[data-msg="01MADK2QG7A1B2C3D4E5F6G7H8"]').waitFor();
    assert.equal(await page.locator('.toast').count(), says ? 1 : 0);
    for (const colorScheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme });
      await page.locator(`html[data-theme=${colorScheme}]`).waitFor({ state: 'attached' });
      await page.screenshot({ path: `${out}/shipped-from-${from}-${colorScheme}.png` });
    }
  }

  // Without the flag there is no such section.
  await page.evaluate(() => localStorage.clear());
  await open('donestages');
  await page.waitForTimeout(2500);
  assert.equal(await row.count(), 0);
  assert.deepEqual(errors, []);
  console.log('ok shipped ask');
} finally {
  await browser.close();
}
