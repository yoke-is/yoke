// python3 scripts/check-ui.py -- node dev/chatFilters.check.mjs [OUT_DIR]
// Chat's filter control, in Chromium and WebKit: each of the six filters, alone and together, the count on
// the icon, the line in the bar, clearing them, the keyboard, and that neither a message gone to nor one
// just sent stays hidden.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const KEY = `yoke-mock-thread-${ID}`;
const ago = (minutes) => Date.now() - minutes * 60_000;
const lena = { id: 'm7', name: 'Lena Ortiz', role: 'guest' };
const marcus = { id: 'm8', name: 'Marcus Webb', role: 'guest' };
const sent = (id, minutes, text, author) => ({ type: 'sent', id, at: ago(minutes), to: ID, label: 'AD', text, ...(author ? { author } : {}) });
const answer = (id, minutes, text) => ({ type: 'reply', id, at: ago(minutes), file: `${id}.md`, seq: null, is_final: true, text });
const ASK = '<!-- yoke:needs-answer -->\n';
const events = [
  // First: a question asked before the person's own next message counts as answered by it.
  sent('own', 100, 'How long does a search take now?'), answer('own', 99, 'About 120 ms.'),
  sent('fresh', 90, 'Should pages older than a year drop below fresh ones?', lena), answer('fresh', 88, `${ASK}They can. Do you want that for every search, or only for news?`),
  sent('link', 80, 'The ranking notes are at https://example.com/ranking', marcus), answer('link', 78, 'Read them, thanks.'),
  sent('ten', 60, 'Which ten people should try the new order first?', lena), answer('ten', 58, `${ASK}I have a list of ten. Shall I invite them today?`),
  sent('photo', 50, 'The results page needs a new photo.', lena), answer('photo', 48, 'Added to the list.'),
  { type: 'posted', id: 'post', at: ago(40), file: 'post.md', text: `${ASK}The new order is ready. Ship it on Monday?` },
  sent('thanks', 30, 'Thanks, that works.', marcus),
  { type: 'agent_chat', id: 'line', at: ago(20), from: { name: 'app', project: ID }, to: { name: 'AP', project: ID }, text: `${ASK}Which month should the chart start at?`, activity: 'report' },
];

const READ = ago(79);

async function run(engine, width) {
  const name = `${width}-${engine.name()}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    const shot = (what) => (out ? page.screenshot({ path: `${out}/${what}-${name}.png` }) : null);
    await page.addInitScript(([key, events, id, since]) => {
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, JSON.stringify(events));
      localStorage.setItem(`yoke.threads-pinned.${id}`, JSON.stringify(['photo']));
      // Everything up to Marcus's message is read; the answers from then on aren't.
      localStorage.setItem(`yoke.threads-read.${id}`, JSON.stringify({ since, at: {} }));
    }, [KEY, events, ID, READ]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?calm&silent&update=none&relay=up&members=3`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

    const roots = ['own', 'fresh', 'link', 'ten', 'photo', 'post', 'thanks'];
    const shows = async (want, why) => {
      const now = () => page.evaluate((roots) => roots.filter((id) => document.querySelector(`.thread :is([data-msg="${id}"], [data-msg="${id}#0"])`)), roots);
      await page.waitForFunction(([roots, want]) => JSON.stringify(roots.filter((id) => document.querySelector(`.thread :is([data-msg="${id}"], [data-msg="${id}#0"])`))) === JSON.stringify(want), [roots, want], { timeout: 8000 }).catch(() => {});
      assert.deepEqual(await now(), want, why);
    };
    const opener = page.locator('.filter-open');
    const menu = page.getByRole('dialog', { name: 'Filters' });
    const row = (label) => menu.locator('.filter-row', { hasText: label });
    const words = page.locator('.chat-filtered');
    const count = page.locator('.filter-count');
    // Asked of the page in one go: an element found first can be replaced by a redraw before it is asked.
    const keyboardOn = (name) => page.waitForFunction((key) => document.activeElement?.dataset.focusKey === key, name ? `filter:chat:${name}` : 'filter:chat', { timeout: 3000 });

    await shows(roots, 'everything, unfiltered');
    assert.equal(await count.count(), 0);
    assert.equal(await words.count(), 0);
    assert.equal(await opener.getAttribute('aria-label'), 'Filter');
    await shot('none');

    await opener.click();
    await menu.waitFor();
    await keyboardOn('find');
    assert.deepEqual(await menu.locator('.filter-row .filter-name').allTextContents(), ['Needs your answer', 'From', 'Unread', 'Includes me', 'Has a link', 'Pinned']);
    const edges = await menu.boundingBox();
    assert.ok(edges.x >= 0 && edges.x + edges.width <= width && edges.y + edges.height <= 860, `the menu is whole: ${JSON.stringify(edges)}`);
    assert.ok(await menu.evaluate((el) => [...el.querySelectorAll('.filter-row')].every((r) => { const b = r.getBoundingClientRect(); return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); })), 'nothing covers it');

    // One filter at a time.
    const alone = { 'Needs your answer': ['fresh', 'ten', 'post'], 'Unread': ['link', 'ten', 'photo'], 'Includes me': ['own'], 'Has a link': ['link'], 'Pinned': ['photo'] };
    for (const [label, want] of Object.entries(alone)) {
      await row(label).click();
      await shows(want, label);
      assert.equal(await count.textContent(), '1');
      assert.equal(await words.textContent(), `Filtered: ${want.length} of 7 threads`);
      assert.equal(await menu.count(), 1, 'the menu stays open');
      await row(label).click();
      await shows(roots, `${label} off again`);
    }

    // What waits on the person outside any thread is there under every filter.
    await row('Pinned').click();
    await shows(['photo']);
    assert.equal(await page.getByRole('button', { name: 'Admit Wren Ito' }).count(), 1, 'someone asking to join still shows');
    assert.equal(await page.locator('.thread').getByText('Which month should the chart start at?').count(), 1, "an agent's question still shows");
    // And the line at the end says which hidden threads need them, and opens those.
    assert.match(await page.locator('.filter-hidden').textContent(), /^6 threads are hidden by filters\. 3 need your answer · Clear filters$/);
    await page.locator('.filter-owed').click();
    await menu.waitFor({ state: 'detached' });
    await shows(['fresh', 'ten', 'post'], 'the ones that need them');
    assert.equal(await page.locator('.filter-owed').count(), 0);
    assert.equal(await count.textContent(), '1');
    await opener.click();
    await row('Needs your answer').click();
    await shows(roots);
    await row('Pinned').click();
    await shows(['photo']);
    await row('Pinned').click();

    // Two at once, as drawn.
    await row('Needs your answer').click();
    await shows(['fresh', 'ten', 'post']);
    await row('From').click();
    await menu.getByRole('button', { name: 'Back from From to all filters' }).waitFor();
    assert.equal((await menu.locator('.filter-row .filter-name').allTextContents())[0], 'You');
    await shot('from');
    await page.keyboard.type('len');
    assert.deepEqual(await menu.locator('.filter-row .filter-name').allTextContents(), ['Lena Ortiz']);
    await page.keyboard.press('Enter');
    await shows(['fresh', 'ten'], "Lena's that need an answer");
    assert.equal(await count.textContent(), '2');
    assert.equal(await opener.getAttribute('aria-label'), 'Filter, 2 on');
    assert.equal(await words.textContent(), 'Filtered: 2 of 7 threads');
    assert.match(await menu.locator('.filter-head').first().textContent(), /2 filters on/);
    assert.match(await row('From').textContent(), /Lena Ortiz/);
    assert.match(await row('Needs your answer').textContent(), /3/);
    assert.match(await page.locator('.filter-hidden').textContent(), /^5 threads are hidden by filters\. 1 needs your answer · Clear filters$/);
    await shot('two');

    // A redraw leaves the menu, its words and the caret.
    await menu.locator('.filter-find').fill('lin');
    await page.evaluate(async () => { (await import('/src/app.ts')).render(); });
    assert.equal(await menu.locator('.filter-find').inputValue(), 'lin');
    await keyboardOn('find');
    assert.equal(await page.evaluate(() => document.activeElement.selectionStart), 3);
    assert.deepEqual(await menu.locator('.filter-row .filter-name').allTextContents(), ['Has a link']);
    await menu.locator('.filter-find').fill('');
    await page.keyboard.press('ArrowDown');
    await keyboardOn('needs');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    // Escape gives the button the keyboard.
    await keyboardOn();
    await shot('closed');

    // A thread open beside the chat stays listed though reading it took its unread mark.
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await shows(roots, 'cleared');
    await opener.click();
    await row('Unread').click();
    await shows(alone.Unread);
    await page.mouse.click(5, 855);
    await menu.waitFor({ state: 'detached' });
    await page.locator('.thread [data-focus-key$="|photo"]').click();
    await page.locator('.thread-panel [data-msg="photo"]').waitFor();
    await page.waitForTimeout(600);
    await shows(alone.Unread, 'the one being read stays');
    await page.locator('.thread-panel .side-panel-close').click();
    await shows(['link', 'ten'], 'and goes once it is closed');

    // Going to a message the filters hide takes them off.
    await page.evaluate(async (id) => { (await import('/src/components/chatView.ts')).showInChat(id, 'fresh'); }, ID);
    await shows(roots, 'the message asked for shows');
    assert.equal(await count.count(), 0);
    if (await page.locator('.thread-panel .side-panel-close').count()) await page.locator('.thread-panel .side-panel-close').click();

    // So does sending one.
    await opener.click();
    await row('Pinned').click();
    await shows(['photo']);
    await page.keyboard.press('Escape');
    const box = page.getByRole('textbox', { name: 'Message', exact: true });
    await box.fill('One more thing about the order.');
    await box.press('Enter');
    const mine = page.locator('.thread .msg', { hasText: 'One more thing about the order.' }).first();
    await mine.waitFor();
    await shows(roots, 'sending shows the channel');
    await page.waitForTimeout(500);
    const view = await page.locator('.thread').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    assert.ok(view < 40, `at its end, ${view}px from it`);

    // And sending one to the channel from New chat.
    await opener.click();
    await row('Pinned').click();
    await shows(['photo']);
    await page.keyboard.press('Escape');
    // From further up than the end, which the channel would otherwise come back to.
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await shows(roots);
    await page.locator('.thread').hover();
    await page.mouse.wheel(0, -2000);
    await page.waitForTimeout(700);
    await opener.click();
    await row('Pinned').click();
    await shows(['photo']);
    await page.keyboard.press('Escape');
    await page.locator('.new-chat').click();
    await page.locator('.new-chat-find').fill('General');
    await page.locator('.new-chat-option', { hasText: 'General' }).click();
    await page.locator('.new-chat-page textarea').fill('Sent from New chat.');
    await page.locator('.new-chat-actions button').click();
    await page.locator('.thread .msg', { hasText: 'Sent from New chat.' }).first().waitFor();
    await shows(roots, 'sending from New chat shows the channel');
    await page.waitForTimeout(500);
    const end = await page.locator('.thread').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    assert.ok(end < 40, `at its end after New chat, ${end}px from it`);
    assert.equal(await count.count(), 0);
    assert.deepEqual(errors, []);
    console.log(`ok ${name}`);
  } finally {
    await browser.close();
  }
}

/** Agents' posts fold in a busy chat, and never in a filtered one: they are what was asked for. */
async function folds(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const posts = Array.from({ length: 30 }, (_, i) => ({ type: 'posted', id: `post${i}`, at: ago(200 - i), file: `post${i}.md`, text: `Update ${i + 1}: the tests pass.` }));
    await page.addInitScript(([key, events]) => localStorage.setItem(key, JSON.stringify(events)), [KEY, [...posts, ...events]]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?calm&silent&update=none&relay=up&members=3`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread .chat-fold.of-posts').first().waitFor({ state: 'attached' });
    await page.locator('.filter-open').click();
    await page.locator('.filter-row', { hasText: 'From' }).click();
    await page.locator('.filter-row', { hasText: 'AD' }).click();
    await page.locator('.chat-filtered', { hasText: '31 of 37 threads' }).waitFor();
    assert.equal(await page.locator('.thread .chat-fold.of-posts').count(), 0);
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await page.locator('.chat-filtered').waitFor({ state: 'detached' });
    console.log(`ok folds ${engine.name()}`);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) await folds(engine);
for (const engine of [chromium, webkit]) for (const width of [1280, 760]) await run(engine, width);
