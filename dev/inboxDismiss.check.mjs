// Headless check of dismissing Inbox items: for each kind listed, Dismiss shows on hover and on
// keyboard focus and nowhere else, hides the item at once, keeps it hidden through a reload, and
// Put back lists it again; the card has it as a link beside Discuss; a new Unblock note brings a
// dismissed task back, and the task itself never changes.
//   python3 scripts/check-ui.py -- node dev/inboxDismiss.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
const seen = new Set();
const errors = [];
const badge = (page) => page.evaluate(() => Number(document.querySelector('nav.side .inbox-badge')?.textContent ?? 0));
/** "Only you can do" may have been left closed. */
const openOnly = async (page) => {
  const only = page.locator(".inbox section[aria-label='Only you can do'] .needs-toggle[aria-expanded=false]");
  if (await only.count()) await only.click();
};
const openInbox = async (page) => {
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
  await page.locator('.inbox .inbox-dismiss, .inbox .inbox-empty').first().waitFor({ state: 'attached' });
  await page.waitForTimeout(1200);
  await openOnly(page);
};
/** The dropdown lists the dismissed ones too. */
const showDismissed = (page) => page.locator('.inbox-filter-dismissed').selectOption({ label: 'Unread and dismissed' });
const opacity = (b) => b.evaluate((el) => Number(getComputedStyle(el).opacity));
const keys = (page) => page.locator('.inbox .inbox-dismiss').evaluateAll((all) => all.map((b) => b.dataset.focusKey));
const byKey = (page, key) => page.locator(`.inbox .inbox-dismiss[data-focus-key=${JSON.stringify(key)}]`);
const kind = (key) => key.replace(/^inbox-dismiss /, '').split('|')[0];
/** Where Dismiss sits against the row it is on: inside it, at its right. */
const placed = (b) => b.evaluate((el) => {
  const row = el.closest('li, .agent-prompt').getBoundingClientRect();
  const me = el.getBoundingClientRect();
  return { inside: me.left >= row.left && me.right <= row.right + 0.5 && me.top >= row.top - 0.5 && me.bottom <= row.bottom + 0.5, right: row.right - me.right };
});

async function eachKind(query, width, wait) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (e) => errors.push(e.message));
  // The mock dates its direct messages from when it loads, so a reload would make them newer.
  if (query.startsWith('dms')) await page.clock.setFixedTime(new Date());
  await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
  await openInbox(page);
  if (wait) await page.locator(wait).first().waitFor({ state: 'attached', timeout: 20_000 });
  await openOnly(page);
  await page.mouse.move(2, 890);
  const listed = await keys(page);
  console.log(width, query, listed.map(kind).join(' '));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing overflows');
  await page.screenshot({ path: `${out}/${width}-${query.split('&')[0]}-rest.png`, fullPage: true });
  const done = new Set();
  for (const key of listed) {
    if (done.has(kind(key))) continue;
    done.add(kind(key));
    seen.add(kind(key));
    const b = byKey(page, key);
    const row = page.locator('.inbox li, .inbox .agent-prompt').filter({ has: page.locator(`.inbox-dismiss[data-focus-key=${JSON.stringify(key)}]`) }).last();
    assert.equal(await opacity(b), 0, `${key} is hidden at rest`);
    await row.hover();
    assert.equal(await opacity(b), 1, `${key} shows on hover`);
    const at = await placed(b);
    assert.ok(at.inside && at.right < 130, `${key} sits at its row's right: ${JSON.stringify(at)}`);
    if (width === 1280) await row.screenshot({ path: `${out}/row-${kind(key)}.png` });
    await page.mouse.move(2, 890);
    await b.focus();
    assert.equal(await opacity(b), 1, `${key} shows on focus`);
    const before = await badge(page);
    await page.keyboard.press('Enter');
    assert.equal(await badge(page), before - 1, `${key}: the badge drops by one at once`);
    assert.equal(await b.count(), 0, `${key} is gone`);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Undo', `${key}: focus moves to Undo`);
    const clear = await page.locator('.inbox-dismissed-note').evaluate((el) => el.getBoundingClientRect().top - document.querySelector('.inbox .inbox-filter').getBoundingClientRect().bottom);
    assert.ok(clear >= 0 || await page.locator('main').evaluate((el) => el.scrollTop > 0), `the note covers no filter: ${clear}`);
    if (done.size === 1) await page.screenshot({ path: `${out}/${width}-${query.split('&')[0]}-dismissed.png` });
    await page.keyboard.press('Enter');
    await b.waitFor({ state: 'attached' });
    assert.equal(await badge(page), before, `${key}: Undo puts it back`);
    await b.focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
  }
  const count = await badge(page);
  await page.reload();
  await openInbox(page);
  assert.equal(await page.locator('.inbox-dismissed').count(), 0, 'only unread items show by default');
  await showDismissed(page);
  // A prompt is read some seconds after a launch, and its project's row says something else until then.
  await page.waitForFunction((n) => document.querySelector('.inbox-dismissed .inbox-count')?.textContent === n, String(done.size), { timeout: 30_000 });
  await page.waitForFunction((n) => Number(document.querySelector('nav.side .inbox-badge')?.textContent ?? 0) === n, count);
  const after = await keys(page);
  for (const key of listed) if (!after.includes(key)) done.delete(kind(key));
  assert.deepEqual([...done], [], 'each dismissed item is still hidden after a reload');
  assert.equal(await badge(page), count, 'the badge too');
  await page.screenshot({ path: `${out}/${width}-${query.split('&')[0]}-list.png`, fullPage: true });
  while (await page.locator('.inbox-put-back').count()) await page.locator('.inbox-put-back').first().click();
  assert.deepEqual((await keys(page)).sort(), listed.sort(), 'Put back lists every one again');
  await context.close();
}

/** The card's link, and what brings a dismissed task back. */
async function cardAndReturn() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?needs=2&merge=49&silent=1`);
  await openInbox(page);
  const write = (text) => page.evaluate(async (text) => {
    const app = await import('/src/app.ts');
    await app.call('bead_write', { id: app.state.selected, bead: 'yoke-m1', write: { kind: 'comment', text } });
    // The minute between two reads of the notes is up.
    (await import('/src/components/mergeApprovals.ts')).rereadMergeAsks(app.state.selected);
    app.render();
  }, text);
  const task = () => page.evaluate(async () => {
    const app = await import('/src/app.ts');
    const { bead, comments } = await app.call('bead_show', { id: app.state.selected, bead: 'yoke-m1' });
    return JSON.stringify([bead, comments]);
  });
  const ask = (n) => `Unblock:\nThe blocker: Merging the voice composer is medium risk.\nProposed fix: Merge PR #${n}.\nWhat you can do: Approve merging PR #${n}.`;
  await write(ask(49));
  await page.locator('.merge-ask-why', { hasText: 'medium risk' }).waitFor();
  await page.locator('.merge-review').click();
  const actions = page.locator('.inbox-card .inbox-card-actions button');
  await page.getByRole('button', { name: 'Approve merge #49' }).waitFor();
  assert.deepEqual(await actions.allInnerTexts(), ['Approve merge #49', 'Discuss', 'Dismiss']);
  await page.locator('.inbox-card').screenshot({ path: `${out}/card.png` });
  const was = await task();
  const before = await badge(page);
  await actions.last().click();
  assert.equal(await badge(page), before - 1);
  assert.equal(await page.locator('.merge-ask').count(), 0);
  await page.waitForTimeout(300);
  assert.equal(await task(), was, 'the task is unchanged');
  await write(ask(49));
  await page.waitForTimeout(800);
  assert.equal(await page.locator('.merge-ask').count(), 0, 'the same ask again stays dismissed');
  // The badge counts it again with the Inbox closed.
  await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'view' }));
  await write(ask(50));
  await page.waitForFunction((n) => Number(document.querySelector('nav.side .inbox-badge')?.textContent) === n, before);
  await openInbox(page);
  assert.equal(await page.locator('.merge-ask').count(), 1, 'a new ask brings it back');
  await context.close();
}

/** Dismissing a row far down keeps Undo in sight, and Undo and Put back leave the keyboard on the list. */
async function farDown() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 300 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(`${process.env.YOKE_MOCK_URL}?asks&needs=8&merge=49&silent`);
  await openInbox(page);
  const last = page.locator('.inbox .inbox-dismiss').last();
  await last.waitFor({ state: 'attached' });
  const label = await last.getAttribute('aria-label');
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent);
  await last.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  const seen = await page.locator('.inbox-dismissed-note button').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, hit: document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2) === el, scrolled: [...document.querySelectorAll('*')].some((x) => x.scrollTop > 250) };
  });
  assert.ok(seen.scrolled && seen.top >= 0 && seen.bottom <= 300 && seen.hit, `Undo is in sight: ${JSON.stringify(seen)}`);
  const above = await page.locator('.inbox-dismissed-note').evaluate((el) => {
    const r = el.querySelector('button').getBoundingClientRect();
    const pane = el.closest('main').getBoundingClientRect();
    const note = el.getBoundingClientRect();
    return { gap: note.top - pane.top, left: Math.round(note.left - document.querySelector('.inbox h2').getBoundingClientRect().left), undo: r.top - pane.top };
  });
  assert.ok(above.gap <= 0 && above.left === 12 && above.undo < 40, `nothing shows above or beside the note: ${JSON.stringify(above)}`);
  await page.screenshot({ path: `${out}/far-down.png` });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.equal(await focused(), label, 'Undo moves to the row it put back');
  await page.keyboard.press('Enter');
  await showDismissed(page);
  await page.locator('.inbox-put-back').focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.equal(await focused(), label, 'Put back moves to the row');
  await page.keyboard.press('Enter');
  await page.locator('.inbox-search').fill('nothing says this');
  await page.locator('.inbox-dismissed-note button').focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.ok(await page.evaluate(() => document.activeElement?.matches('.inbox-search')), 'with the row out of the search, Undo moves to the search');
  await context.close();
}

/** Dismiss all empties the Inbox and its badge, one Undo brings everything back, and with a filter on
 *  only what it shows goes. */
async function dismissAll(width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?asks&needs=3&hands&silent`);
  await openInbox(page);
  const before = [await badge(page), await keys(page)];
  await page.screenshot({ path: `${out}/${width}-all-before.png` });
  await page.getByRole('button', { name: 'Dismiss all', exact: true }).click();
  assert.deepEqual([await badge(page), (await keys(page)).length], [0, 0], 'nothing is left');
  assert.match(await page.locator('.inbox-dismissed-note').innerText(), /^Dismissed \d+ items\. Undo$/);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Undo', 'the keyboard is on Undo');
  await page.screenshot({ path: `${out}/${width}-all-dismissed.png` });
  await showDismissed(page);
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.inbox-dismissed-row').count(), new Set(before[1]).size, 'each is listed once');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing overflows');
  await page.screenshot({ path: `${out}/${width}-all-list.png` });
  await page.locator('.inbox-dismissed-note button').click();
  await page.waitForTimeout(100);
  await openOnly(page);
  assert.deepEqual([await badge(page), await keys(page)], before, 'Undo brings all of it back');
  await page.locator('.inbox-filter-chip', { hasText: 'None' }).click();
  await page.getByRole('button', { name: 'Dismiss all shown', exact: true }).waitFor();
  const shown = new Set(await keys(page)).size;
  await page.getByRole('button', { name: 'Dismiss all shown', exact: true }).click();
  assert.equal(await badge(page), before[0] - shown, 'what the filter hides stays');
  await context.close();
}

/** With no pointer to hover, Dismiss always shows. */
async function touch() {
  const context = await browser.newContext({ viewport: { width: 760, height: 900 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(`${process.env.YOKE_MOCK_URL}?needs=2&asks`);
  await openInbox(page);
  assert.equal(await opacity(page.locator('.inbox .inbox-dismiss').first()), 1);
  await page.screenshot({ path: `${out}/touch.png` });
  await context.close();
}

try {
  const main = 'asks&needs=2&merge=49&hands&silent';
  await Promise.all([eachKind(main, 1280), eachKind('members=3&held=1&relay=up', 1280), eachKind('notpickedup', 1280), cardAndReturn(), farDown(), touch(), dismissAll(1280)]);
  await Promise.all([
    eachKind(main, 760),
    dismissAll(760),
    eachKind('prompt&silent', 1280, '.inbox .agent-prompt .inbox-dismiss'),
    eachKind('dms&signedin=1&silent&update=none&relay=up&people', 1280, '.inbox [data-focus-key^="inbox-dismiss dm|"]'),
  ]);
  for (const k of ['ask', 'dm', 'hands', 'project', 'prompt', 'request', 'task']) assert.ok(seen.has(k), `a ${k} was checked`);
  assert.deepEqual(errors, []);
  console.log('kinds seen:', [...seen].sort().join(' '));
  console.log('ok inbox dismiss');
} finally {
  await browser.close();
}
